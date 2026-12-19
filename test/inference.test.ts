import { test } from "node:test";
import assert from "node:assert/strict";
import type { FacilitatorClient } from "@x402/core/server";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { createApp } from "../src/app.js";
import { loadConfig, SOLANA_MAINNET } from "../src/config.js";
import { tempStore } from "./helpers.js";

const PAY_TO = "HMmrjvLTSk7MYNwdqf8s6akS1rzJ3Wb99ibgrnmPAMSX";
const FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";
const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const config = loadConfig({
  PAY_TO,
  NOSANA_API_KEY: "test-nosana-key",
  NOSANA_INFERENCE_URL: "https://nosana.test/v1",
  INFERENCE_PRICE_USD: "0.01",
  INFERENCE_MAX_TOKENS: "4096",
});

type Calls = { verify: number; settle: number; upstream: { url: string; init: RequestInit }[] };

function fakeFacilitator(calls: Calls, opts: { verifyOk?: boolean; settleOk?: boolean } = {}): FacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: SOLANA_MAINNET, extra: { feePayer: FEE_PAYER } }],
        extensions: [],
        signers: { "solana:*": [FEE_PAYER] },
      };
    },
    async verify(payload) {
      calls.verify++;
      return opts.verifyOk === false
        ? { isValid: false, invalidReason: "insufficient_funds", payer: "payer" }
        : { isValid: true, payer: "DafU2aE3ySUCjX9iRYrXg6hjUh3cBjk5xiXSG2UPbVRp" };
    },
    async settle(payload, requirements) {
      calls.settle++;
      return opts.settleOk === false
        ? { success: false, errorReason: "transaction_failed", transaction: "", network: requirements.network }
        : { success: true, transaction: "5igTestSignature", network: requirements.network, payer: "DafU2aE3ySUCjX9iRYrXg6hjUh3cBjk5xiXSG2UPbVRp" };
    },
  } as FacilitatorClient;
}

function fakeNosana(calls: Calls, mode: "ok" | "error" | "down" = "ok"): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.upstream.push({ url, init: init ?? {} });
    if (mode === "down") throw new TypeError("fetch failed");
    if (mode === "error") return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
    return new Response(
      JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

function setup(facOpts: { verifyOk?: boolean; settleOk?: boolean } = {}, nosanaMode: "ok" | "error" | "down" = "ok") {
  const calls: Calls = { verify: 0, settle: 0, upstream: [] };
  const app = createApp(config, { facilitator: fakeFacilitator(calls, facOpts), fetch: fakeNosana(calls, nosanaMode), store: tempStore() });
  return { app, calls };
}

const chat = { model: "qwen/qwen3.8-27b", messages: [{ role: "user", content: "ping" }] };

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** Asks for the price, then builds a payment header for the first offer (the fake facilitator accepts it). */
async function paidRequest(app: ReturnType<typeof createApp>, body: unknown) {
  const first = await app.fetch(post(body));
  assert.equal(first.status, 402);
  const required = decodePaymentRequiredHeader(first.headers.get("payment-required")!);
  const header = encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: required.accepts[0],
    payload: { transaction: "AQAB" },
  });
  return app.fetch(post(body, { "payment-signature": header }));
}

test("GET /health answers for container health checks", async () => {
  const { app } = setup();
  const res = await app.fetch(new Request("http://gateway.test/health"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test("GET / describes the gateway for free", async () => {
  const { app } = setup();
  const res = await app.fetch(new Request("http://gateway.test/"));
  assert.equal(res.status, 200);
  const info = await res.json();
  assert.equal(info.payTo, PAY_TO);
  assert.equal(info.network, SOLANA_MAINNET);
});

test("unpaid request gets 402 with a USDC price on Solana mainnet", async () => {
  const { app, calls } = setup();
  const res = await app.fetch(post(chat));
  assert.equal(res.status, 402);
  const required = decodePaymentRequiredHeader(res.headers.get("payment-required")!);
  assert.equal(required.x402Version, 2);
  const offer = required.accepts[0];
  assert.equal(offer.scheme, "exact");
  assert.equal(offer.network, SOLANA_MAINNET);
  assert.equal(offer.payTo, PAY_TO);
  assert.equal(offer.asset, USDC_MAINNET);
  assert.equal(offer.amount, "10000"); // $0.01 in USDC base units (6 decimals)
  assert.equal(calls.upstream.length, 0, "Nosana must not be called before payment");
});

test("bad requests get a free 400 or 413, never a 402", async () => {
  const { app, calls } = setup();
  const cases: [unknown, number][] = [
    ["{not json", 400],
    [{ messages: [] }, 400],
    [{ ...chat, stream: true }, 400],
    [{ ...chat, max_tokens: 99999 }, 400],
    [{ ...chat, n: 2 }, 400],
    [{ ...chat, messages: [{ role: "user", content: "x".repeat(40_000) }] }, 413],
  ];
  for (const [body, status] of cases) {
    const res = await app.fetch(post(body));
    assert.equal(res.status, status, `body ${JSON.stringify(body).slice(0, 60)}`);
  }
  assert.equal(calls.verify + calls.settle + calls.upstream.length, 0);
});

test("paid request is forwarded to Nosana, settled once, and capped", async () => {
  const { app, calls } = setup();
  const res = await paidRequest(app, chat);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.choices[0].message.content, "pong");
  assert.equal(calls.verify, 1);
  assert.equal(calls.settle, 1);
  const receipt = decodePaymentResponseHeader(res.headers.get("payment-response")!);
  assert.equal(receipt.success, true);
  assert.equal(receipt.transaction, "5igTestSignature");

  assert.equal(calls.upstream.length, 1);
  const { url, init } = calls.upstream[0];
  assert.equal(url, "https://nosana.test/v1/chat/completions");
  assert.equal((init.headers as Record<string, string>).authorization, "Bearer test-nosana-key");
  const sent = JSON.parse(String(init.body));
  assert.equal(sent.max_tokens, 4096, "default output cap is applied");
  assert.equal(sent.stream, false);
});

test("if Nosana fails, the caller is not charged", async () => {
  for (const mode of ["error", "down"] as const) {
    const { app, calls } = setup({}, mode);
    const res = await paidRequest(app, chat);
    assert.equal(res.status, 502, mode);
    assert.equal(calls.verify, 1);
    assert.equal(calls.settle, 0, `${mode}: no settlement`);
  }
});

test("invalid payment is rejected before Nosana is called", async () => {
  const { app, calls } = setup({ verifyOk: false });
  const res = await paidRequest(app, chat);
  assert.equal(res.status, 402);
  assert.equal(calls.upstream.length, 0);
  assert.equal(calls.settle, 0);
});

test("if settlement fails, the response content is withheld", async () => {
  const { app, calls } = setup({ settleOk: false });
  const res = await paidRequest(app, chat);
  assert.notEqual(res.status, 200);
  const text = await res.text();
  assert.ok(!text.includes("pong"), "completion must not leak when payment did not settle");
  assert.equal(calls.settle, 1);
});
