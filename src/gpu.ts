// Pay-per-hour GPU rentals on Nosana, with automatic refunds of unused time.
//
// The agent pays up front for N hours (settled BEFORE the deployment is
// created, so the payment is final). The gateway then creates a Nosana
// deployment with the agent's own job definition. A periodic sweep watches
// each deployment; when its job ends (timeout, crash, or a stop request), the
// gateway measures the time actually used from the on-chain job record and
// refunds the rest in USDC. A deployment that never starts is refunded in full.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "./config.js";
import { DEAD_DEPLOYMENT_STATUSES, type Market, type NosanaApi } from "./nosana-api.js";
import type { Refunder } from "./refunds.js";
import type { DeploymentRecord, DeploymentStore } from "./store.js";

const MARKET_CACHE_MS = 5 * 60_000;
const CREATE_STALE_MS = 5 * 60_000;
const MAX_JOB_DEFINITION_BYTES = 64_000;

/** What a payment settlement tells the handler (captured by a resource-server hook). */
export interface SettlementInfo {
  payer: string | null;
  transaction: string;
  amount: string; // USDC base units actually paid
}

export const usdToBaseUnits = (usd: number): bigint => BigInt(Math.ceil(Number((usd * 1e6).toFixed(3))));
export const baseUnitsToUsd = (units: bigint | string): string => (Number(BigInt(units)) / 1e6).toFixed(6);

export class GpuService {
  private marketCache: { at: number; markets: Market[] } | null = null;
  private sweeping = false;

  constructor(
    readonly config: Config,
    private readonly api: NosanaApi,
    private readonly store: DeploymentStore,
    private readonly refunder: Refunder | null,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.refunder !== null;
  }

  async markets(): Promise<Market[]> {
    if (this.marketCache && this.now() - this.marketCache.at < MARKET_CACHE_MS) return this.marketCache.markets;
    let markets = await this.api.markets();
    if (this.config.gpuMarkets.length > 0) {
      const allowed = new Set(this.config.gpuMarkets);
      markets = markets.filter((m) => allowed.has(m.slug) || allowed.has(m.address));
    }
    this.marketCache = { at: this.now(), markets };
    return markets;
  }

  async findMarket(idOrSlug: string): Promise<Market | undefined> {
    return (await this.markets()).find((m) => m.slug === idOrSlug || m.address === idOrSlug);
  }

  /** Total price for `hours` on `market`, in USDC base units (rounded up). */
  price(market: Market, hours: number): bigint {
    return usdToBaseUnits(market.pricePerHourUsd * hours);
  }

  /** Called after the payment settled. Creates and starts the Nosana deployment. */
  async rent(input: { market: Market; hours: number; jobDefinition: unknown; settlement: SettlementInfo }) {
    const token = randomBytes(24).toString("base64url");
    const record = this.store.put({
      id: randomUUID(),
      tokenHash: hashToken(token),
      state: "creating",
      market: input.market.address,
      marketName: input.market.name,
      hours: input.hours,
      paidAmount: input.settlement.amount,
      payer: input.settlement.payer,
      paymentTx: input.settlement.transaction,
      createdAt: new Date(this.now()).toISOString(),
      updatedAt: "",
    });

    try {
      const created = await this.api.createDeployment({
        name: `x402-${record.id.slice(0, 8)}`,
        market: input.market.address,
        timeoutMinutes: input.hours * 60,
        jobDefinition: input.jobDefinition,
      });
      this.store.update(record.id, { nosanaDeploymentId: created.id, url: created.url });
      await this.api.startDeployment(created.id);
      const started = this.store.update(record.id, { state: "starting" });
      return { ok: true as const, record: started, token };
    } catch (error) {
      const message = (error as Error).message;
      console.error(`[gpu] ${record.id}: deployment failed: ${message}`);
      const current = this.store.get(record.id)!;
      if (current.nosanaDeploymentId) await this.tryStop(current.nosanaDeploymentId);
      const failed = this.finalize(current, 0, `Nosana rejected the deployment: ${message.slice(0, 300)}`);
      try {
        await this.processRefund(failed);
      } catch (refundError) {
        console.error(`[gpu] ${record.id}: refund will be retried by the sweep: ${(refundError as Error).message}`);
      }
      return { ok: false as const, record: this.store.get(record.id)!, error: message };
    }
  }

  authorize(id: string, token: string | undefined): DeploymentRecord | null {
    const record = this.store.get(id);
    if (!record || !token) return null;
    const a = Buffer.from(record.tokenHash, "hex");
    const b = Buffer.from(hashToken(token), "hex");
    return a.length === b.length && timingSafeEqual(a, b) ? record : null;
  }

  async stop(record: DeploymentRecord): Promise<DeploymentRecord> {
    if (!["starting", "running"].includes(record.state) || !record.nosanaDeploymentId) return record;
    await this.api.stopDeployment(record.nosanaDeploymentId);
    return this.store.update(record.id, { state: "stopping" });
  }

  /** One pass over every open deployment: track jobs, finalize ended ones, send and confirm refunds. */
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const record of this.store.open()) {
        try {
          await this.sweepOne(record);
        } catch (error) {
          console.error(`[gpu] sweep ${record.id}: ${(error as Error).message}`);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  private async sweepOne(record: DeploymentRecord): Promise<void> {
    const nowMs = this.now();
    const ageMs = nowMs - Date.parse(record.createdAt);

    if (record.state === "creating") {
      // Paid but the gateway stopped before Nosana confirmed: nothing ran, refund in full.
      if (ageMs > CREATE_STALE_MS) {
        if (record.nosanaDeploymentId) await this.tryStop(record.nosanaDeploymentId);
        record = this.finalize(record, 0, "The deployment was not created in time.");
      } else return;
    }

    if (record.state === "starting" || record.state === "running" || record.state === "stopping") {
      const depId = record.nosanaDeploymentId!;
      const status = await this.api.deploymentStatus(depId);
      const job = await this.api.deploymentJob(depId);
      if (job) {
        record = this.store.update(record.id, {
          jobId: job.jobId,
          jobStart: job.timeStart || undefined,
          jobEnd: job.timeEnd || undefined,
          ...(record.state === "starting" && job.timeStart > 0 ? { state: "running" as const } : {}),
        });
      }
      const started = !!job && job.timeStart > 0;
      // STOPPING is transitional: wait for STOPPED (or the job's end time) so usage
      // is measured from the real on-chain end, not from when we happened to look.
      const ended = (DEAD_DEPLOYMENT_STATUSES.has(status) && status !== "STOPPING") || (!!job && job.timeEnd > 0);

      if (!ended && !started && ageMs > this.config.gpuBootTimeoutMinutes * 60_000) {
        await this.tryStop(depId);
        record = this.finalize(record, 0, `No GPU picked up the job within ${this.config.gpuBootTimeoutMinutes} minutes.`);
      } else if (ended) {
        const endSec = job && job.timeEnd > 0 ? job.timeEnd : Math.floor(nowMs / 1000);
        const used = started ? Math.max(0, endSec - job!.timeStart) : 0;
        record = this.finalize(record, used, started ? undefined : `The deployment ended before its job started (${status}).`);
      } else {
        return; // still starting or running
      }
    }

    await this.processRefund(record);
    await this.tryArchive(record);
  }

  /**
   * Records usage and the refund owed. Charges per started minute, at least
   * GPU_MIN_BILLED_MINUTES once the job has started, never more than was paid.
   */
  private finalize(record: DeploymentRecord, usedSeconds: number, error?: string): DeploymentRecord {
    const paid = BigInt(record.paidAmount);
    const totalMinutes = BigInt(record.hours * 60);
    const started = usedSeconds > 0;
    const billed = started ? Math.max(Math.ceil(usedSeconds / 60), this.config.gpuMinBilledMinutes) : 0;
    const usedMinutes = BigInt(Math.min(billed, record.hours * 60));
    const charged = (paid * usedMinutes + totalMinutes - 1n) / totalMinutes; // ceil
    const refund = paid - charged;
    const minRefund = usdToBaseUnits(this.config.refundMinUsd);
    return this.store.update(record.id, {
      state: started ? "ended" : "failed",
      usedSeconds,
      chargedAmount: charged.toString(),
      ...(error ? { error } : {}),
      refund: {
        amount: refund.toString(),
        status: refund <= 0n || refund < minRefund ? "skipped" : record.payer ? "pending" : "manual",
        ...(record.payer ? {} : { note: "Payer address unknown; refund must be sent by hand." }),
        updatedAt: new Date(this.now()).toISOString(),
      },
    });
  }

  /** Sends a pending refund, or confirms one in flight (re-sending only once the old one can no longer land). */
  private async processRefund(record: DeploymentRecord): Promise<void> {
    const refund = record.refund;
    if (!refund || !this.refunder || !record.payer) return;
    const stamp = () => new Date(this.now()).toISOString();

    if (refund.status === "sending" && refund.signature) {
      const status = await this.refunder.status(refund.signature, BigInt(refund.lastValidBlockHeight ?? "0"));
      if (status === "confirmed") {
        this.store.update(record.id, { refund: { ...refund, status: "sent", updatedAt: stamp() } });
        console.log(`[gpu] ${record.id}: refund confirmed ${refund.signature}`);
        return;
      }
      if (status === "pending") return;
      // failed or expired: build a fresh transaction below
    } else if (refund.status !== "pending") {
      return;
    }

    const prepared = await this.refunder.prepare(record.payer, BigInt(refund.amount));
    // Persist the signature BEFORE sending, so a crash can never double-refund.
    this.store.update(record.id, {
      refund: {
        ...refund,
        status: "sending",
        signature: prepared.signature,
        lastValidBlockHeight: prepared.lastValidBlockHeight.toString(),
        updatedAt: stamp(),
      },
    });
    try {
      await prepared.send();
      console.log(`[gpu] ${record.id}: refund of ${baseUnitsToUsd(refund.amount)} USDC sent ${prepared.signature}`);
    } catch (error) {
      console.error(`[gpu] ${record.id}: refund send failed, will retry: ${(error as Error).message}`);
    }
  }

  private async tryStop(depId: string): Promise<void> {
    try {
      await this.api.stopDeployment(depId);
    } catch (error) {
      console.error(`[gpu] stop ${depId}: ${(error as Error).message}`);
    }
  }

  /** Archives finished deployments so they do not pile up in the operator's Nosana account. */
  private async tryArchive(record: DeploymentRecord): Promise<void> {
    if (!record.nosanaDeploymentId || record.archived) return;
    if (record.state !== "ended" && record.state !== "failed") return;
    try {
      const status = await this.api.deploymentStatus(record.nosanaDeploymentId);
      if (status === "ARCHIVED") {
        this.store.update(record.id, { archived: true });
      } else if (status === "STOPPED") {
        await this.api.archiveDeployment(record.nosanaDeploymentId);
        this.store.update(record.id, { archived: true });
      } else if (!DEAD_DEPLOYMENT_STATUSES.has(status)) {
        await this.tryStop(record.nosanaDeploymentId);
      }
    } catch (error) {
      console.error(`[gpu] archive ${record.nosanaDeploymentId}: ${(error as Error).message}`);
    }
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Public view of a deployment (never the token hash). */
export function view(record: DeploymentRecord) {
  return {
    id: record.id,
    status: record.state,
    market: { address: record.market, name: record.marketName },
    hours: record.hours,
    url: record.url ?? null,
    nosana: { deploymentId: record.nosanaDeploymentId ?? null, jobId: record.jobId ?? null },
    startedAt: record.jobStart ? new Date(record.jobStart * 1000).toISOString() : null,
    endedAt: record.jobEnd ? new Date(record.jobEnd * 1000).toISOString() : null,
    payment: {
      paidUsd: baseUnitsToUsd(record.paidAmount),
      transaction: record.paymentTx,
      usedSeconds: record.usedSeconds ?? null,
      chargedUsd: record.chargedAmount ? baseUnitsToUsd(record.chargedAmount) : null,
      refund: record.refund
        ? { usd: baseUnitsToUsd(record.refund.amount), status: record.refund.status, transaction: record.refund.signature ?? null }
        : null,
    },
    error: record.error ?? null,
  };
}

// ── Request validation (free, before any payment) ─────────────────────────

export interface GpuRentRequest {
  market: Market;
  hours: number;
  jobDefinition: Record<string, unknown>;
}

function imagesOf(jobDefinition: Record<string, unknown>): string[] {
  const ops = Array.isArray(jobDefinition.ops) ? jobDefinition.ops : [];
  return ops.map((op: any) => op?.args?.image).filter((x: unknown): x is string => typeof x === "string");
}

export function validateRent(gpu: GpuService): MiddlewareHandler {
  return async (c, next) => {
    if (!gpu.enabled) return c.json({ error: "GPU rentals are disabled on this gateway (no refund wallet configured)." }, 503);
    const marketId = c.req.query("market");
    const hours = Number(c.req.query("hours"));
    if (!marketId) return c.json({ error: 'Query parameter "market" is required (slug or address, see GET /v1/gpu/markets).' }, 400);
    if (!Number.isInteger(hours) || hours < 1 || hours > gpu.config.gpuMaxHours) {
      return c.json({ error: `Query parameter "hours" must be a whole number from 1 to ${gpu.config.gpuMaxHours}.` }, 400);
    }
    let market: Market | undefined;
    try {
      market = await gpu.findMarket(marketId);
    } catch {
      return c.json({ error: "Could not load Nosana markets. Try again shortly." }, 503);
    }
    if (!market) return c.json({ error: `Unknown market "${marketId}". See GET /v1/gpu/markets.` }, 400);

    const text = await c.req.text();
    if (Buffer.byteLength(text) > MAX_JOB_DEFINITION_BYTES) return c.json({ error: "Request body is too large." }, 413);
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      return c.json({ error: "Body must be valid JSON." }, 400);
    }
    const jobDefinition = body?.job_definition;
    if (!jobDefinition || typeof jobDefinition !== "object" || Array.isArray(jobDefinition)) {
      return c.json({ error: '"job_definition" (a Nosana job definition object) is required.' }, 400);
    }
    if (!Array.isArray(jobDefinition.ops) || jobDefinition.ops.length === 0) {
      return c.json({ error: '"job_definition.ops" must be a non-empty array.' }, 400);
    }
    const allowed = gpu.config.gpuAllowedImages;
    if (allowed.length > 0) {
      const blocked = imagesOf(jobDefinition).filter((img) => !allowed.some((prefix) => img.startsWith(prefix)));
      if (blocked.length > 0) return c.json({ error: `Image not allowed on this gateway: ${blocked.join(", ")}` }, 400);
    }
    c.set("gpuRent", { market, hours, jobDefinition } satisfies GpuRentRequest);
    return next();
  };
}

export function bearer(c: Context): string | undefined {
  const header = c.req.header("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;
}
