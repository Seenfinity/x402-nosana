import { Hono } from "hono";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { HTTPFacilitatorClient, type FacilitatorClient } from "@x402/core/server";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import type { Config } from "./config.js";
import { inferenceHandler, validateInference } from "./inference.js";

export interface AppDeps {
  /** Injected in tests; defaults to the HTTP facilitator at config.facilitatorUrl. */
  facilitator?: FacilitatorClient;
  /** Injected in tests; used for every call to Nosana. */
  fetch?: typeof fetch;
}

export function createApp(config: Config, deps: AppDeps = {}) {
  const fetchImpl = deps.fetch ?? fetch;
  const facilitator = deps.facilitator ?? new HTTPFacilitatorClient({ url: config.facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(config.network, new ExactSvmScheme());

  const app = new Hono();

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

  // Paid: validation first (free 400s), then the x402 payment step, then Nosana.
  app.use("/v1/chat/completions", validateInference(config));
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
      },
      resourceServer,
    ),
  );
  app.post("/v1/chat/completions", inferenceHandler(config, fetchImpl));

  return app;
}
