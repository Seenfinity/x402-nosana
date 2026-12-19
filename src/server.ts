import { readFileSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { SolanaRefunder, type Refunder } from "./refunds.js";
import { canReceiveUsdc } from "./solana.js";

const config = loadConfig();
const rpcUrl = process.env.SOLANA_RPC_URL || undefined;

// Refunds are paid from the PAY_TO wallet, so its keypair is required for GPU rentals.
let refunder: Refunder | null = null;
if (config.refundKeypairPath) {
  const bytes = new Uint8Array(JSON.parse(readFileSync(config.refundKeypairPath, "utf8")));
  const signer = await createKeyPairSignerFromBytes(bytes);
  if (signer.address !== config.payTo) {
    throw new Error(`REFUND_KEYPAIR is ${signer.address} but PAY_TO is ${config.payTo}: refunds must come from the wallet that receives payments.`);
  }
  refunder = new SolanaRefunder(signer, config.network, rpcUrl);
} else {
  console.warn("REFUND_KEYPAIR is not set: GPU rentals are disabled (inference still works).");
}

const app = createApp(config, { refunder });

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`x402-nosana listening on :${info.port} (${config.network}, payTo ${config.payTo})`);
});

if (refunder && config.sweepIntervalSeconds > 0) {
  const tick = () => app.gpu.sweep().catch((error) => console.error(`[gpu] sweep failed: ${(error as Error).message}`));
  setInterval(tick, config.sweepIntervalSeconds * 1000);
  tick();
}

// Payments fail with "recipient ATA missing" until PAY_TO has a USDC account.
canReceiveUsdc(config.payTo, config.network, rpcUrl)
  .then((ok) => {
    if (!ok) {
      console.warn(
        `WARNING: ${config.payTo} has no USDC token account yet, so every payment will be rejected. ` +
          "Run scripts/setup-usdc-account.ts once (needs ~0.002 SOL).",
      );
    }
  })
  .catch((error) => console.warn(`Could not check the USDC account of PAY_TO: ${(error as Error).message}`));
