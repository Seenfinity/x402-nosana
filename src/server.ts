import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { canReceiveUsdc } from "./solana.js";

const config = loadConfig();
const app = createApp(config);

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`x402-nosana listening on :${info.port} (${config.network}, payTo ${config.payTo})`);
});

// Payments fail with "recipient ATA missing" until PAY_TO has a USDC account.
canReceiveUsdc(config.payTo, config.network, process.env.SOLANA_RPC_URL || undefined)
  .then((ok) => {
    if (!ok) {
      console.warn(
        `WARNING: ${config.payTo} has no USDC token account yet, so every payment will be rejected. ` +
          "Run scripts/setup-usdc-account.ts once (needs ~0.002 SOL).",
      );
    }
  })
  .catch((error) => console.warn(`Could not check the USDC account of PAY_TO: ${(error as Error).message}`));
