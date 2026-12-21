import { test } from "node:test";
import assert from "node:assert/strict";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { PreparedRefund, Refunder, RefundStatus } from "../src/refunds.js";
import { fakeFacilitator, PAY_TO, PAYER, payAndSend, tempStore, type FacilitatorCalls } from "./helpers.js";

const MARKET_3060 = "7AtiXMSH6R1jjBxrcYjehCkkSF7zvYWte63gwEDBcGHq";

const baseEnv = {
  PAY_TO,
  NOSANA_API_KEY: "test-nosana-key",
  NOSANA_API_URL: "https://nosana-api.test",
  GPU_MAX_HOURS: "24",
  GPU_BOOT_TIMEOUT_MINUTES: "20",
};
const config = loadConfig(baseEnv);

/** In-memory Nosana deployment manager. Tests move deployments through their lifecycle. */
class FakeNosana {
  deployments = new Map<string, { status: string; job?: { id: string; timeStart: number; timeEnd: number }; body: any }>();
  calls: string[] = [];
  failCreate = false;
  private seq = 0;

  fetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? "GET";
    this.calls.push(`${method} ${path}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (path === "/markets") {
      return json([
        { address: MARKET_3060, slug: "nvidia-3060", name: "NVIDIA 3060", type: "PREMIUM", usd_reward_per_hour: 0.0436, network_fee_percentage: 10, metadata: [{ key: "vram", value: "8GB" }] },
        { address: "CA5pMpqkYFKtme7K31pNB1s62X2SdhEv1nN9RdxKCpuQ", slug: "nvidia-3090", name: "NVIDIA 3090", type: "PREMIUM", usd_reward_per_hour: 0.1745, network_fee_percentage: 10 },
        { address: "CPUxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", slug: "cpu-free", name: "No price", usd_reward_per_hour: 0 },
      ]);
    }
    if (path === "/deployments/create" && method === "POST") {
      if (this.failCreate) return json({ error: "invalid job definition" }, 400);
      const id = `dep${++this.seq}`;
      this.deployments.set(id, { status: "DRAFT", body: JSON.parse(String(init?.body)) });
      return json({ id, endpoints: [{ url: `https://${id}.node.k8s.prd.nos.ci` }] });
    }
    const m = path.match(/^\/deployments\/([^/]+)(?:\/(\w+))?$/);
    if (m) {
      const d = this.deployments.get(m[1]);
      if (!d) return json({ error: "not found" }, 404);
      if (m[2] === "start") d.status = "STARTING";
      else if (m[2] === "stop") d.status = "STOPPED";
      else if (m[2] === "archive") d.status = "ARCHIVED";
      else if (m[2] === "jobs") return json(d.job ? [{ job: d.job.id, time_start: d.job.timeStart }] : []);
      return json({ id: m[1], status: d.status });
    }
    const j = path.match(/^\/jobs\/([^/]+)$/);
    if (j) {
      const d = [...this.deployments.values()].find((x) => x.job?.id === j[1]);
      return json({ id: j[1], timeStart: d?.job?.timeStart ?? 0, timeEnd: d?.job?.timeEnd ?? 0 });
    }
    return json({ error: `unexpected ${method} ${path}` }, 500);
  }) as typeof fetch;

  startJob(depId: string, atSec: number) {
    const d = this.deployments.get(depId)!;
    d.status = "RUNNING";
    d.job = { id: `job-${depId}`, timeStart: atSec, timeEnd: 0 };
  }

  endJob(depId: string, atSec: number) {
    const d = this.deployments.get(depId)!;
    d.status = "STOPPED";
    d.job!.timeEnd = atSec;
  }
}

class FakeRefunder implements Refunder {
  readonly address = PAY_TO;
  sent: { to: string; amount: bigint; signature: string }[] = [];
  nextStatus: RefundStatus = "confirmed";
  private seq = 0;
  async prepare(to: string, amount: bigint): Promise<PreparedRefund> {
    const signature = `refundSig${++this.seq}`;
    return { signature, lastValidBlockHeight: 1000n, send: async () => void this.sent.push({ to, amount, signature }) };
  }
  async status(): Promise<RefundStatus> {
    return this.nextStatus;
  }
}

function setup(opts: { refunder?: boolean; env?: Record<string, string> } = {}) {
  let nowMs = Date.parse("2026-12-19T12:00:00Z");
  const clock = { now: () => nowMs, advanceMinutes: (m: number) => (nowMs += m * 60_000), sec: () => Math.floor(nowMs / 1000) };
  const calls: FacilitatorCalls = { verify: 0, settle: 0, log: [] };
  const nosana = new FakeNosana();
  const refunder = new FakeRefunder();
  const app = createApp(opts.env ? loadConfig({ ...baseEnv, ...opts.env }) : config, {
    facilitator: fakeFacilitator(calls),
    fetch: nosana.fetch,
    refunder: opts.refunder === false ? null : refunder,
    store: tempStore(),
    now: clock.now,
  });
  return { app, calls, nosana, refunder, clock };
}

const jobDefinition = {
  version: "0.1",
  type: "container",
  ops: [{ type: "container/run", id: "llm", args: { image: "docker.io/ollama/ollama:0.12.0", gpu: true, expose: 11434 } }],
};

const rentRequest = (query: string, body: unknown = { job_definition: jobDefinition }) => (headers: Record<string, string> = {}) =>
  new Request(`http://gateway.test/v1/gpu/deployments?${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

async function rent(app: ReturnType<typeof setup>["app"], query = "market=nvidia-3060&hours=2") {
  const { required, res } = await payAndSend(app, rentRequest(query));
  assert.equal(res.status, 201, await res.clone().text());
  return { required, body: await res.json() };
}

test("GET /v1/gpu/markets lists priced markets at the price Nosana debits, no fee on top", async () => {
  const { app } = setup();
  const res = await app.fetch(new Request("http://gateway.test/v1/gpu/markets"));
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.maxHours, 24);
  assert.equal(data.markets.length, 2, "markets without a price are left out");
  const m3060 = data.markets.find((m: any) => m.slug === "nvidia-3060");
  assert.equal(m3060.pricePerHourUsd, "0.043600"); // usd_reward_per_hour; the 10% network fee is not added
  assert.equal(m3060.vram, "8GB");
});

test("GPU rentals are off without a refund wallet", async () => {
  const { app, calls } = setup({ refunder: false });
  const res = await app.fetch(rentRequest("market=nvidia-3060&hours=1")());
  assert.equal(res.status, 503);
  assert.equal(calls.verify + calls.settle, 0);
});

test("bad rental requests get a free 400, never a payment request", async () => {
  const { app, calls, nosana } = setup();
  const cases: [string, unknown][] = [
    ["hours=1", { job_definition: jobDefinition }],
    ["market=nvidia-3060&hours=0", { job_definition: jobDefinition }],
    ["market=nvidia-3060&hours=25", { job_definition: jobDefinition }],
    ["market=nvidia-3060&hours=1.5", { job_definition: jobDefinition }],
    ["market=nope&hours=1", { job_definition: jobDefinition }],
    ["market=nvidia-3060&hours=1", "{not json"],
    ["market=nvidia-3060&hours=1", { image: "x" }],
    ["market=nvidia-3060&hours=1", { job_definition: { ops: [] } }],
  ];
  for (const [query, body] of cases) {
    const res = await app.fetch(rentRequest(query, body)());
    assert.equal(res.status, 400, `${query} ${JSON.stringify(body).slice(0, 50)}`);
  }
  assert.equal(calls.verify + calls.settle, 0);
  assert.ok(!nosana.calls.some((c) => c.includes("/deployments")), "no deployment work before payment");
});

test("image allowlist, when set, blocks other images before payment", async () => {
  const restricted = loadConfig({ PAY_TO, NOSANA_API_KEY: "k", NOSANA_API_URL: "https://nosana-api.test", GPU_ALLOWED_IMAGES: "docker.io/ollama/" });
  const nosana = new FakeNosana();
  const calls: FacilitatorCalls = { verify: 0, settle: 0, log: [] };
  const app = createApp(restricted, { facilitator: fakeFacilitator(calls), fetch: nosana.fetch, refunder: new FakeRefunder(), store: tempStore() });
  const miner = { job_definition: { ops: [{ type: "container/run", id: "x", args: { image: "docker.io/someone/miner:latest" } }] } };
  assert.equal((await app.fetch(rentRequest("market=nvidia-3060&hours=1", miner)())).status, 400);
  assert.equal((await app.fetch(rentRequest("market=nvidia-3060&hours=1")())).status, 402, "allowed image proceeds to payment");
});

test("the price is hours x market price, settled up front", async () => {
  const { app } = setup();
  const res = await app.fetch(rentRequest("market=nvidia-3060&hours=2")());
  assert.equal(res.status, 402);
  const offer = decodePaymentRequiredHeader(res.headers.get("payment-required")!).accepts[0];
  assert.equal(offer.amount, "87200"); // 2 h x $0.0436 = $0.0872
  assert.equal(offer.payTo, PAY_TO);
  assert.equal((offer.extra as any).paymentFlow, "upfront");
});

test("a paid rental settles first, then creates and starts the Nosana deployment", async () => {
  const { app, calls, nosana } = setup();
  const { body } = await rent(app, "market=nvidia-3060&hours=2");
  assert.equal(calls.settle, 1);
  assert.deepEqual(calls.log, ["settle"], "upfront flow settles without a separate verify round");
  const createIdx = nosana.calls.indexOf("POST /deployments/create");
  assert.ok(createIdx >= 0);
  assert.ok(nosana.calls.includes("POST /deployments/dep1/start"));

  const created = nosana.deployments.get("dep1")!.body;
  assert.equal(created.market, MARKET_3060);
  assert.equal(created.timeout, 120, "timeout covers exactly the hours paid");
  assert.equal(created.strategy, "SIMPLE");
  assert.deepEqual(created.job_definition, jobDefinition);

  assert.equal(body.status, "starting");
  assert.equal(body.url, "https://dep1.node.k8s.prd.nos.ci");
  assert.equal(body.payment.paidUsd, "0.087200");
  assert.equal(body.payment.transaction, "5igPaymentTx");
  assert.ok(typeof body.token === "string" && body.token.length > 20);
});

test("status and stop need the deployment's token", async () => {
  const { app } = setup();
  const { body } = await rent(app);
  const get = (headers: Record<string, string>) => app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}`, { headers }));
  assert.equal((await get({})).status, 404);
  assert.equal((await get(auth("wrong-token"))).status, 404);
  const ok = await get(auth(body.token));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).id, body.id);
  const stopNoAuth = await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}/stop`, { method: "POST" }));
  assert.equal(stopNoAuth.status, 404);
});

test("unused time is refunded when the job ends early", async () => {
  const { app, nosana, refunder, clock } = setup();
  const { body } = await rent(app, "market=nvidia-3060&hours=2"); // paid 87200
  nosana.startJob("dep1", clock.sec());
  clock.advanceMinutes(1);
  await app.gpu.sweep();
  const running = await (await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}`, { headers: auth(body.token) }))).json();
  assert.equal(running.status, "running");

  clock.advanceMinutes(29);
  nosana.endJob("dep1", clock.sec()); // node went away after 30 minutes
  await app.gpu.sweep();

  // 30 of 120 minutes used: charged ceil(87200 * 30 / 120) = 21800, refund 65400.
  assert.equal(refunder.sent.length, 1);
  assert.equal(refunder.sent[0].to, PAYER);
  assert.equal(refunder.sent[0].amount, 65400n);

  const view = await (await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}`, { headers: auth(body.token) }))).json();
  assert.equal(view.status, "ended");
  assert.equal(view.payment.usedSeconds, 1800);
  assert.equal(view.payment.chargedUsd, "0.021800");
  assert.equal(view.payment.refund.usd, "0.065400");
  assert.equal(view.payment.refund.status, "sending");

  await app.gpu.sweep(); // confirms the refund on-chain and archives the deployment
  const done = await (await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}`, { headers: auth(body.token) }))).json();
  assert.equal(done.payment.refund.status, "sent");
  assert.equal(done.payment.refund.transaction, "refundSig1");
  assert.equal(nosana.deployments.get("dep1")!.status, "ARCHIVED");
  assert.equal(refunder.sent.length, 1, "never refunded twice");
});

test("a job that runs its full time gets no refund", async () => {
  const { app, nosana, refunder, clock } = setup();
  await rent(app, "market=nvidia-3060&hours=1");
  nosana.startJob("dep1", clock.sec());
  clock.advanceMinutes(60);
  nosana.endJob("dep1", clock.sec());
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 0);
});

test("a deployment no GPU picks up is stopped and fully refunded (no minimum)", async () => {
  const { app, nosana, refunder, clock } = setup();
  const { body } = await rent(app, "market=nvidia-3060&hours=3");
  clock.advanceMinutes(10);
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 0, "still within the boot window");
  clock.advanceMinutes(11);
  await app.gpu.sweep();
  assert.ok(nosana.calls.includes("POST /deployments/dep1/stop"));
  assert.equal(refunder.sent.length, 1);
  assert.equal(refunder.sent[0].amount, BigInt(Math.round(Number(body.payment.paidUsd) * 1e6)));
});

test("if Nosana rejects the deployment, the payment is refunded right away", async () => {
  const { app, nosana, refunder } = setup();
  nosana.failCreate = true;
  const { res } = await payAndSend(app, rentRequest("market=nvidia-3060&hours=1"));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.match(body.error, /refunded/);
  assert.equal(refunder.sent.length, 1);
  assert.equal(refunder.sent[0].amount, 43600n);
});

test("stopping early refunds the rest", async () => {
  const { app, nosana, refunder, clock } = setup();
  const { body } = await rent(app, "market=nvidia-3060&hours=4"); // paid 174400
  nosana.startJob("dep1", clock.sec());
  clock.advanceMinutes(10);
  const res = await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}/stop`, { method: "POST", headers: auth(body.token) }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "stopping");

  // Nosana reports STOPPING for a while before the job's end time is recorded.
  const stoppedAt = clock.sec();
  nosana.deployments.get("dep1")!.status = "STOPPING";
  clock.advanceMinutes(3);
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 0, "wait for the real end time while STOPPING");

  nosana.endJob("dep1", stoppedAt);
  await app.gpu.sweep();
  // 10 minutes used, billed the 15-minute minimum: charged ceil(174400 * 15 / 240) = 10900, refund 163500.
  assert.equal(refunder.sent[0].amount, 163500n);
});

test("a very short run is billed the 15-minute minimum (as on mainnet: 70 s used)", async () => {
  const { app, nosana, refunder, clock } = setup();
  const { body } = await rent(app, "market=nvidia-3060&hours=1"); // paid 43600
  nosana.startJob("dep1", clock.sec());
  nosana.endJob("dep1", clock.sec() + 70);
  clock.advanceMinutes(2);
  await app.gpu.sweep();
  // charged ceil(43600 * 15 / 60) = 10900, refund 32700.
  assert.equal(refunder.sent.length, 1);
  assert.equal(refunder.sent[0].amount, 32700n);
  const view = await (await app.fetch(new Request(`http://gateway.test/v1/gpu/deployments/${body.id}`, { headers: auth(body.token) }))).json();
  assert.equal(view.payment.usedSeconds, 70);
  assert.equal(view.payment.chargedUsd, "0.010900");
});

test("the minimum is configurable (0 turns it off)", async () => {
  const { app, nosana, refunder, clock } = setup({ env: { GPU_MIN_BILLED_MINUTES: "0" } });
  await rent(app, "market=nvidia-3060&hours=1");
  nosana.startJob("dep1", clock.sec());
  nosana.endJob("dep1", clock.sec() + 70);
  clock.advanceMinutes(2);
  await app.gpu.sweep();
  // no minimum: 2 started minutes, charged ceil(43600 * 2 / 60) = 1454, refund 42146.
  assert.equal(refunder.sent[0].amount, 42146n);
});

test("a refund that never landed is rebuilt, one that is still pending is not", async () => {
  const { app, nosana, refunder, clock } = setup();
  await rent(app, "market=nvidia-3060&hours=2");
  nosana.startJob("dep1", clock.sec());
  clock.advanceMinutes(30);
  nosana.endJob("dep1", clock.sec());
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 1);

  refunder.nextStatus = "pending";
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 1, "pending: wait, do not send again");

  refunder.nextStatus = "expired";
  await app.gpu.sweep();
  assert.equal(refunder.sent.length, 2, "expired: the old transaction can never land, send a new one");
  assert.equal(refunder.sent[1].amount, refunder.sent[0].amount);
});
