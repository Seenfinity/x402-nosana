import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import type { HTTPRequestContext } from "@x402/core/http";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import type { Config } from "./config.js";
import { baseUnitsToUsd, bearer, GpuService, validateRent, view, type GpuRentRequest, type SettlementInfo } from "./gpu.js";
import { inferenceHandler, validateInference, type ChatRequest } from "./inference.js";
import { NosanaApi } from "./nosana-api.js";
import type { Refunder } from "./refunds.js";
import { DeploymentStore } from "./store.js";

export interface AppDeps {
  /** Injected in tests; defaults to the HTTP facilitator at config.facilitatorUrl. */
  facilitator?: FacilitatorClient;
  /** Injected in tests; used for every call to Nosana. */
  fetch?: typeof fetch;
  /** Sends refunds; GPU rentals are disabled without it. */
  refunder?: Refunder | null;
  /** Injected in tests; defaults to a store in config.stateDir. */
  store?: DeploymentStore;
  /** Injected in tests. */
  now?: () => number;
}

const SETTLEMENT_TTL_MS = 10 * 60_000;

export function createApp(config: Config, deps: AppDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const facilitator = deps.facilitator ?? new HTTPFacilitatorClient({ url: config.facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(config.network, new ExactSvmScheme());

  const nosana = new NosanaApi(config.nosanaApiUrl, config.nosanaApiKey, fetchImpl);
  const gpu = new GpuService(config, nosana, deps.store ?? new DeploymentStore(config.stateDir), deps.refunder ?? null, deps.now);

  // GPU payments settle BEFORE the handler runs ("upfront"), so the handler needs
  // to know who paid and how much. A settle hook hands that over, keyed by the
  // request's payment header.
  const settlements = new Map<string, SettlementInfo & { at: number }>();
  resourceServer.onAfterSettle(async (ctx) => {
    if (ctx.phase !== "before-handler") return;
    const header = (ctx.transportContext as { request?: HTTPRequestContext } | undefined)?.request?.paymentHeader;
    if (!header) return;
    settlements.set(header, {
      payer: ctx.result.payer ?? null,
      transaction: ctx.result.transaction,
      amount: String(ctx.requirements.amount),
      at: Date.now(),
    });
    for (const [key, value] of settlements) if (Date.now() - value.at > SETTLEMENT_TTL_MS) settlements.delete(key);
  });

  const app = new Hono<{ Variables: { gpuRent: GpuRentRequest; chatRequest: ChatRequest } }>();

  // Liveness probe for hosts and container health checks.
  app.get("/health", (c) => c.json({ ok: true }));

  // Free: what this gateway sells and how to pay.
  app.get("/", (c) =>
    c.json({
      name: "x402-nosana",
      description: "Pay-per-use access to Nosana inference and GPUs with x402 (USDC on Solana).",
      network: config.network,
      payTo: config.payTo,
      endpoints: {
        "POST /v1/chat/completions": {
          price: `$${config.inferencePriceUsd} per request`,
          maxTokens: config.inferenceMaxTokens,
          upstream: config.inferenceBaseUrl,
        },
        "POST /v1/gpu/deployments": gpu.enabled
          ? {
              price: "market price per hour x hours (see GET /v1/gpu/markets), paid up front",
              maxHours: config.gpuMaxHours,
              refunds: "Unused time is refunded in USDC when the job ends, per started minute.",
            }
          : "disabled",
      },
    }),
  );

  // Free: the models Nosana inference serves right now.
  app.get("/v1/models", async (c) => {
    try {
      const res = await fetchImpl(`${config.inferenceBaseUrl}/models`, {
        headers: { authorization: `Bearer ${config.nosanaApiKey}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return c.json({ error: "Could not list Nosana models." }, 502);
      return c.body(await res.text(), 200, { "content-type": "application/json" });
    } catch {
      return c.json({ error: "Could not list Nosana models." }, 502);
    }
  });

  // Free: GPU markets and their hourly prices.
  app.get("/v1/gpu/markets", async (c) => {
    try {
      const markets = await gpu.markets();
      return c.json({
        maxHours: config.gpuMaxHours,
        markets: markets.map((m) => ({
          slug: m.slug,
          address: m.address,
          name: m.name,
          type: m.type,
          vram: m.vram,
          pricePerHourUsd: baseUnitsToUsd(gpu.price(m, 1)),
        })),
      });
    } catch {
      return c.json({ error: "Could not load Nosana markets." }, 502);
    }
  });

  // Validation first (free 400s), then the x402 payment step, then Nosana.
  app.use("/v1/chat/completions", validateInference(config));
  app.post("/v1/gpu/deployments", validateRent(gpu));
  app.use(
    paymentMiddleware(
      {
        "POST /v1/chat/completions": {
          accepts: {
            scheme: "exact",
            price: `$${config.inferencePriceUsd}`,
            network: config.network,
            payTo: config.payTo,
            maxTimeoutSeconds: 60,
          },
          description: "One chat completion on Nosana inference",
          mimeType: "application/json",
        },
        "POST /v1/gpu/deployments": {
          accepts: {
            scheme: "exact",
            price: async (ctx) => {
              const market = await gpu.findMarket(String(ctx.adapter.getQueryParam?.("market") ?? ""));
              const hours = Number(ctx.adapter.getQueryParam?.("hours"));
              if (!market || !Number.isInteger(hours)) throw new Error("invalid GPU rental parameters");
              return `$${baseUnitsToUsd(gpu.price(market, hours))}`;
            },
            network: config.network,
            payTo: config.payTo,
            maxTimeoutSeconds: 60,
            // Settle before the deployment is created: the payment is final, and
            // anything that goes wrong afterwards is refunded automatically.
            extra: { paymentFlow: "upfront" },
          },
          description: "GPU rental on Nosana, paid per hour up front; unused time is refunded",
          mimeType: "application/json",
        },
      },
      resourceServer,
    ),
  );

  app.post("/v1/chat/completions", inferenceHandler(config, fetchImpl));

  app.post("/v1/gpu/deployments", async (c) => {
    const rent = c.get("gpuRent");
    const header = c.req.header("payment-signature") ?? c.req.header("x-payment") ?? "";
    let settlement: SettlementInfo | undefined = settlements.get(header);
    settlements.delete(header);
    if (!settlement) {
      // Should not happen: the payment settled but its details were not captured.
      console.error("[gpu] settlement details missing for a paid rental; refund will need to be sent by hand");
      settlement = { payer: null, transaction: "unknown", amount: gpu.price(rent.market, rent.hours).toString() };
    }
    const result = await gpu.rent({ ...rent, settlement });
    if (!result.ok) {
      return c.json({ error: "Nosana could not create the deployment. Your payment is being refunded.", deployment: view(result.record) }, 502);
    }
    return c.json(
      {
        ...view(result.record),
        token: result.token,
        note: "Keep the token: it is the only way to check or stop this deployment (Authorization: Bearer <token>).",
      },
      201,
    );
  });

  app.get("/v1/gpu/deployments/:id", (c) => {
    const record = gpu.authorize(c.req.param("id"), bearer(c));
    if (!record) return c.json({ error: "Not found." }, 404);
    return c.json(view(record));
  });

  app.post("/v1/gpu/deployments/:id/stop", async (c) => {
    const record = gpu.authorize(c.req.param("id"), bearer(c));
    if (!record) return c.json({ error: "Not found." }, 404);
    try {
      const stopped = await gpu.stop(record);
      return c.json({ ...view(stopped), note: "Stopping. Unused time is refunded once the job has ended." });
    } catch (error) {
      return c.json({ error: `Could not stop the deployment: ${(error as Error).message.slice(0, 200)}` }, 502);
    }
  });

  // For schedulers on scale-to-zero hosts: run one sweep on demand.
  app.post("/internal/sweep", async (c) => {
    if (!config.sweepSecret || c.req.header("x-sweep-secret") !== config.sweepSecret) return c.json({ error: "Not found." }, 404);
    await gpu.sweep();
    return c.json({ ok: true });
  });

  return Object.assign(app, { gpu });
}
