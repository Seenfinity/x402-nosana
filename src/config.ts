// All runtime settings come from the environment, so the operator (you today,
// Nosana later) changes keys, wallets and prices without touching code.

export const SOLANA_MAINNET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const SOLANA_DEVNET = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

export type Network = typeof SOLANA_MAINNET | typeof SOLANA_DEVNET;

export interface Config {
  port: number;
  /** CAIP-2 id of the Solana cluster payments settle on. */
  network: Network;
  /** Solana address that receives the USDC payments. */
  payTo: string;
  /** x402 facilitator that verifies and settles payments. */
  facilitatorUrl: string;
  /** Nosana API key: used for inference and for GPU deployments. */
  nosanaApiKey: string;
  /** Nosana OpenAI-compatible inference API. */
  inferenceBaseUrl: string;
  /** Flat price per inference request, in USD (paid in USDC). */
  inferencePriceUsd: number;
  /** Highest max_tokens a paid request may ask for; also the default. */
  inferenceMaxTokens: number;
  /** Largest request body accepted for inference, in bytes. Bounds input cost. */
  inferenceMaxBodyBytes: number;
  /** Nosana deployment manager API. */
  nosanaApiUrl: string;
  /** Longest GPU rental one payment can buy, in hours. */
  gpuMaxHours: number;
  /** Optional market allowlist (slugs or addresses). Empty = every Nosana market. */
  gpuMarkets: string[];
  /** Optional image allowlist (prefixes). Empty = any image, like Nosana itself. */
  gpuAllowedImages: string[];
  /** A deployment whose job has not started after this long is stopped and fully refunded. */
  gpuBootTimeoutMinutes: number;
  /** Shortest time billed once a job has started, in minutes (Nosana keeps a minimum too). */
  gpuMinBilledMinutes: number;
  /** Path to the keypair of the PAY_TO wallet, used to send refunds. GPU rentals are off without it. */
  refundKeypairPath: string | null;
  /** Refunds smaller than this (USD) are not sent; the network fee would exceed them. */
  refundMinUsd: number;
  /** Where deployment records are kept. */
  stateDir: string;
  /** How often the gateway checks deployments and sends refunds. 0 disables the timer. */
  sweepIntervalSeconds: number;
  /** Optional secret for POST /internal/sweep (for schedulers on scale-to-zero hosts). */
  sweepSecret: string | null;
}

function list(env: NodeJS.ProcessEnv, name: string): string[] {
  return (env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function nonNegative(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number >= 0, got "${raw}"`);
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cluster = (env.SOLANA_NETWORK ?? "mainnet").trim();
  const network =
    cluster === "mainnet" ? SOLANA_MAINNET : cluster === "devnet" ? SOLANA_DEVNET : null;
  if (!network) throw new Error(`SOLANA_NETWORK must be "mainnet" or "devnet", got "${cluster}"`);

  return {
    port: positiveNumber(env, "PORT", 8402),
    network,
    payTo: required(env, "PAY_TO"),
    facilitatorUrl: (env.FACILITATOR_URL ?? "https://facilitator.payai.network").trim().replace(/\/+$/, ""),
    nosanaApiKey: required(env, "NOSANA_API_KEY"),
    inferenceBaseUrl: (env.NOSANA_INFERENCE_URL ?? "https://inference.nosana.com/v1").trim().replace(/\/+$/, ""),
    inferencePriceUsd: positiveNumber(env, "INFERENCE_PRICE_USD", 0.01),
    inferenceMaxTokens: Math.floor(positiveNumber(env, "INFERENCE_MAX_TOKENS", 4096)),
    // Defaults keep the worst case under the price: 32 KB of input (about 8K
    // tokens at $0.20/M) plus 4,096 output tokens (at $2/M) is about $0.0098.
    inferenceMaxBodyBytes: Math.floor(positiveNumber(env, "INFERENCE_MAX_BODY_BYTES", 32_000)),
    nosanaApiUrl: (env.NOSANA_API_URL ?? "https://dashboard.k8s.prd.nos.ci/api").trim().replace(/\/+$/, ""),
    gpuMaxHours: Math.floor(positiveNumber(env, "GPU_MAX_HOURS", 24)),
    gpuMarkets: list(env, "GPU_MARKETS"),
    gpuAllowedImages: list(env, "GPU_ALLOWED_IMAGES"),
    gpuBootTimeoutMinutes: positiveNumber(env, "GPU_BOOT_TIMEOUT_MINUTES", 20),
    gpuMinBilledMinutes: Math.floor(nonNegative(env, "GPU_MIN_BILLED_MINUTES", 15)),
    refundKeypairPath: env.REFUND_KEYPAIR?.trim() || null,
    refundMinUsd: nonNegative(env, "REFUND_MIN_USD", 0.001),
    stateDir: (env.STATE_DIR ?? "./data").trim(),
    sweepIntervalSeconds: nonNegative(env, "SWEEP_INTERVAL_SECONDS", 60),
    sweepSecret: env.SWEEP_SECRET?.trim() || null,
  };
}
