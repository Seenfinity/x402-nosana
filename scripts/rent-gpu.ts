// Example agent: rents a Nosana GPU for N hours, paying with USDC, then
// follows the deployment. Unused time is refunded automatically.
//
// Usage:
//   PAYER_KEYPAIR=.secrets/payer.json GATEWAY_URL=http://localhost:8402 \
//     npx tsx scripts/rent-gpu.ts --market nvidia-3060 --hours 1 --job examples/ollama.json
//
// Then, with the id and token it prints:
//   npx tsx scripts/rent-gpu.ts --status <id> --token <token>
//   npx tsx scripts/rent-gpu.ts --stop <id> --token <token>

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { toClientSvmSigner } from "@x402/svm";
import { registerExactSvmScheme } from "@x402/svm/exact/client";

const { values } = parseArgs({
  options: {
    market: { type: "string", default: "nvidia-3060" },
    hours: { type: "string", default: "1" },
    job: { type: "string", default: "examples/ollama.json" },
    status: { type: "string" },
    stop: { type: "string" },
    token: { type: "string" },
  },
});
const gateway = (process.env.GATEWAY_URL ?? "http://localhost:8402").replace(/\/+$/, "");

if (values.status || values.stop) {
  const id = values.status ?? values.stop;
  const res = await fetch(`${gateway}/v1/gpu/deployments/${id}${values.stop ? "/stop" : ""}`, {
    method: values.stop ? "POST" : "GET",
    headers: { authorization: `Bearer ${values.token ?? ""}` },
  });
  console.log(`HTTP ${res.status}`);
  console.log(JSON.stringify(await res.json(), null, 2));
  process.exit(res.ok ? 0 : 1);
}

const keypair = await createKeyPairSignerFromBytes(
  new Uint8Array(JSON.parse(readFileSync(process.env.PAYER_KEYPAIR ?? ".secrets/payer.json", "utf8"))),
);
console.log(`payer: ${keypair.address}`);
const client = new x402Client();
registerExactSvmScheme(client, {
  signer: toClientSvmSigner(keypair),
  ...(process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : {}),
});
const payingFetch = wrapFetchWithPayment(fetch, client);

const jobDefinition = JSON.parse(readFileSync(values.job!, "utf8"));
const res = await payingFetch(`${gateway}/v1/gpu/deployments?market=${encodeURIComponent(values.market!)}&hours=${values.hours}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ job_definition: jobDefinition }),
});

const receiptHeader = res.headers.get("payment-response");
if (receiptHeader) {
  const receipt = decodePaymentResponseHeader(receiptHeader);
  console.log(`paid: ${receipt.success ? "yes" : "no"}  tx: ${receipt.transaction || "-"}${receipt.errorReason ? `  reason: ${receipt.errorReason}` : ""}`);
}
console.log(`HTTP ${res.status}`);
console.log(JSON.stringify(await res.json(), null, 2));
process.exit(res.ok ? 0 : 1);
