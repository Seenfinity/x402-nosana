// Example agent: pays for one chat completion with USDC and prints the answer.
//
// Usage:
//   PAYER_KEYPAIR=.secrets/payer.json GATEWAY_URL=http://localhost:8402 \
//     npx tsx scripts/chat.ts "What is Nosana?"
//
// The payer needs USDC on Solana. It needs no SOL: the facilitator pays the
// network fee.

import { readFileSync } from "node:fs";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { toClientSvmSigner } from "@x402/svm";
import { registerExactSvmScheme } from "@x402/svm/exact/client";

const gateway = (process.env.GATEWAY_URL ?? "http://localhost:8402").replace(/\/+$/, "");
const keypairPath = process.env.PAYER_KEYPAIR ?? ".secrets/payer.json";
const model = process.env.MODEL ?? "qwen/qwen3.8-27b";
const prompt = process.argv.slice(2).join(" ") || "Say hello in five words.";

const bytes = new Uint8Array(JSON.parse(readFileSync(keypairPath, "utf8")));
const keypair = await createKeyPairSignerFromBytes(bytes);
console.log(`payer: ${keypair.address}`);

const client = new x402Client();
registerExactSvmScheme(client, {
  signer: toClientSvmSigner(keypair),
  ...(process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : {}),
});
const payingFetch = wrapFetchWithPayment(fetch, client);

const res = await payingFetch(`${gateway}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 512 }),
});

const receiptHeader = res.headers.get("payment-response");
if (receiptHeader) {
  const receipt = decodePaymentResponseHeader(receiptHeader);
  console.log(`paid: ${receipt.success ? "yes" : "no"}  tx: ${receipt.transaction || "-"}${receipt.errorReason ? `  reason: ${receipt.errorReason}` : ""}`);
}
const body = await res.text();
if (!res.ok) {
  console.error(`HTTP ${res.status}: ${body.slice(0, 800)}`);
  process.exit(1);
}
const data = JSON.parse(body);
console.log(`\n${data.choices?.[0]?.message?.content ?? body}`);
