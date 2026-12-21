// Thin client for Nosana's deployment manager REST API (the same API the
// Nosana dashboard uses). Plain fetch, no SDK.
//
// Contract notes, learned against the live API:
// - A deployment is created as DRAFT and must be started.
// - Credit-paid jobs need a timeout of at least 60 minutes.
// - A SIMPLE deployment's job ends at its timeout and the deployment flips to STOPPED.
// - Archiving requires the deployment to have fully reached STOPPED.
// - Credits are debited at the market's usd_reward_per_hour (no network fee on
//   top). An early stop refunds the unused credits, minus a short minimum.

export const DEAD_DEPLOYMENT_STATUSES = new Set(["STOPPING", "STOPPED", "ARCHIVED", "ERROR", "INSUFFICIENT_FUNDS"]);

export interface Market {
  address: string;
  slug: string;
  name: string;
  type: string;
  /** What Nosana debits per hour in credits (usd_reward_per_hour), in USD. */
  pricePerHourUsd: number;
  vram: string | null;
}

export interface CreatedDeployment {
  id: string;
  /** Stable public URL Nosana assigns to the deployment, when the job exposes a port. */
  url: string | null;
}

export interface JobTimes {
  jobId: string;
  /** Unix seconds; 0 while the job is still queued. */
  timeStart: number;
  /** Unix seconds; 0 while the job is still running. */
  timeEnd: number;
}

export class NosanaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class NosanaApi {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(method: string, path: string, body?: unknown, auth = true): Promise<any> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new NosanaApiError(`Nosana ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`, res.status);
    return text ? JSON.parse(text) : null;
  }

  /** Public market list (no key needed), with prices. */
  async markets(): Promise<Market[]> {
    const json = await this.call("GET", "/markets", undefined, false);
    const list: any[] = Array.isArray(json) ? json : (json?.markets ?? json?.data ?? []);
    return list
      .filter((m) => typeof m?.address === "string" && Number(m?.usd_reward_per_hour) > 0)
      .map((m) => ({
        address: m.address,
        slug: String(m.slug ?? m.address),
        name: String(m.name ?? m.slug ?? m.address),
        type: String(m.type ?? ""),
        pricePerHourUsd: Number(m.usd_reward_per_hour),
        vram: (Array.isArray(m.metadata) ? m.metadata.find((x: any) => x?.key === "vram")?.value : null) ?? null,
      }));
  }

  async createDeployment(input: { name: string; market: string; timeoutMinutes: number; jobDefinition: unknown }): Promise<CreatedDeployment> {
    const json = await this.call("POST", "/deployments/create", {
      name: input.name,
      market: input.market,
      timeout: input.timeoutMinutes,
      replicas: 1,
      strategy: "SIMPLE",
      job_definition: input.jobDefinition,
    });
    if (!json?.id) throw new NosanaApiError("Nosana did not return a deployment id", 502);
    const endpoints: any[] = Array.isArray(json.endpoints) ? json.endpoints : [];
    const url = typeof endpoints[0]?.url === "string" && endpoints[0].url.startsWith("https://") ? endpoints[0].url : null;
    return { id: String(json.id), url };
  }

  async startDeployment(id: string): Promise<void> {
    await this.call("POST", `/deployments/${id}/start`);
  }

  async stopDeployment(id: string): Promise<void> {
    await this.call("POST", `/deployments/${id}/stop`);
  }

  async archiveDeployment(id: string): Promise<void> {
    await this.call("POST", `/deployments/${id}/archive`);
  }

  async deploymentStatus(id: string): Promise<string> {
    const json = await this.call("GET", `/deployments/${id}`);
    return String(json?.status ?? "UNKNOWN");
  }

  /** The deployment's job and its on-chain start and end times, or null while no job exists yet. */
  async deploymentJob(id: string): Promise<JobTimes | null> {
    const json = await this.call("GET", `/deployments/${id}/jobs`);
    const list: any[] = Array.isArray(json) ? json : (json?.jobs ?? json?.data ?? []);
    const first = list[0];
    if (!first) return null;
    const jobId = typeof first === "string" ? first : (first.job ?? first.id ?? null);
    if (!jobId) return null;
    // The public job record carries both timestamps.
    try {
      const job = await this.call("GET", `/jobs/${jobId}`, undefined, false);
      return { jobId, timeStart: Number(job?.timeStart ?? 0) || 0, timeEnd: Number(job?.timeEnd ?? 0) || 0 };
    } catch {
      return { jobId, timeStart: Number(first?.time_start ?? 0) || 0, timeEnd: Number(first?.time_end ?? 0) || 0 };
    }
  }
}
