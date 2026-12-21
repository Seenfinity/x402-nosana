<div align="center">

# x402-nosana

**Pay-per-use access to Nosana inference and GPUs, paid in USDC on Solana with x402.**

No Nosana account. No API key. No sign-up. An agent pays for exactly what it uses.

**[Live gateway](https://x402-nosana-293551533150.us-central1.run.app)** · **[Website](https://x402-nosana.vercel.app)** · **[Tested on mainnet](#tested-on-solana-mainnet)**

[![CI](https://github.com/Seenfinity/x402-nosana/actions/workflows/ci.yml/badge.svg)](https://github.com/Seenfinity/x402-nosana/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![x402](https://img.shields.io/badge/x402-v2-black.svg)](https://x402.org)
[![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF.svg)](https://solana.com)
[![Payments: USDC](https://img.shields.io/badge/payments-USDC-2775CA.svg)](https://www.circle.com/usdc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6.svg)](https://www.typescriptlang.org)

</div>

---

## Overview

[Nosana](https://nosana.com) runs AI workloads on a decentralized GPU network. Using it today requires an account and an API key. **x402-nosana** removes that step for autonomous agents: it is a standalone payment gateway that sits in front of Nosana's existing API and charges per use with the [x402](https://x402.org) protocol (HTTP `402 Payment Required`).

It sells two things:

- **Inference:** one chat completion on Nosana inference, paid per request.
- **GPUs:** a Nosana GPU running the agent's own container, paid per hour up front, with unused time refunded automatically.

Who it serves:

- **Agents:** call an endpoint, pay the quoted price in USDC, get the result. Any x402 client works.
- **Operators:** run one service with your own Nosana API key, wallet and prices. Nosana itself is not modified.

## Features

| | |
|---|---|
| **Pay per use** | Each call is priced and paid on its own. No balances, subscriptions or accounts. |
| **Automatic refunds** | GPU time is measured from Nosana's on-chain job record. Unused minutes go back to the payer in USDC. |
| **No charge on failure** | An inference request settles only after Nosana answers. A GPU that never starts is refunded in full. |
| **No free results** | If an inference payment fails to settle, the response is withheld. |
| **Free validation** | Malformed or oversized requests get a free `400` or `413` before any payment is requested. |
| **Gasless for agents** | The facilitator pays the Solana network fee. Agents only need USDC. |
| **Open like Nosana** | GPU rentals accept any Nosana job definition. Operators can optionally restrict markets and images. |
| **OpenAI-compatible** | Inference uses the standard `/v1/chat/completions` format, so existing tooling works. |
| **Operator-configured** | Keys, wallet, facilitator, prices and limits are environment variables. No code changes. |

## How it works

### Inference: pay per request

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant G as x402-nosana
    participant F as x402 facilitator
    participant N as Nosana inference

    A->>G: POST /v1/chat/completions
    G-->>A: 402 Payment Required (price in USDC)
    A->>G: Same request + PAYMENT-SIGNATURE header
    G->>F: Verify payment
    F-->>G: Valid
    G->>N: Forward request (operator's API key)
    N-->>G: Result
    G->>F: Settle payment (only if Nosana succeeded)
    G-->>A: Result + PAYMENT-RESPONSE receipt
```

### GPUs: pay per hour, refund what is not used

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant G as x402-nosana
    participant F as x402 facilitator
    participant N as Nosana

    A->>G: POST /v1/gpu/deployments?market=nvidia-3060&hours=4
    G-->>A: 402 Payment Required (4 h x market price)
    A->>G: Same request + PAYMENT-SIGNATURE header
    G->>F: Settle payment up front
    G->>N: Create and start the deployment (agent's job definition)
    G-->>A: 201: deployment id, URL and access token
    loop Every minute
        G->>N: Check the job's on-chain start and end times
    end
    N-->>G: Job ended (timeout, crash or stop request)
    G->>A: Refund unused minutes in USDC
```

Payments use the x402 `exact` scheme on Solana: the agent signs a USDC `TransferChecked` to the operator's wallet, and the facilitator verifies it, signs as fee payer and submits it on-chain.

## Tested on Solana mainnet

End-to-end run on 21 December 2026 with real USDC, the PayAI facilitator and a live Nosana account. Every step below can be checked on-chain.

| Step | Result | Proof |
|---|---|---|
| Paid chat completion (`qwen/qwen3.8-27b`) | $0.01 settled, answer returned by Nosana | [payment](https://solscan.io/tx/JkjvoKn6RmngHCkTJHoKRtP589zPzKW2dbU3AK61Hd7W4rng2SUPVLKVeAqSJvKLUWKxa21TAAxGue2U7MJtTNM) |
| Rent an NVIDIA 3060 for 1 hour | $0.04796 settled up front, deployment created and started | [payment](https://solscan.io/tx/5qWEioxWDQcsrL3WLY4yf5RnGfTYHRbx4zHZQX5Y82yMZodvzrc7kzpBLAnie6pMvNx92T4Txj5dhDvuHss8nxch) |
| GPU running | Job started in about 30 s, Ollama answered on the deployment URL in about 45 s | [job record](https://dashboard.k8s.prd.nos.ci/api/jobs/DvyA8ZK6WAo8B6yk9doRFWtZbcEpvkKHBjRgAUoWquDD) |
| Stop after 70 s | 2 minutes charged ($0.001599) | |
| Automatic refund | $0.046361 back to the payer, with no manual step | [refund](https://solscan.io/tx/xnPMdZCQpRfiCtZpmmEXH2MtC5NCCxPY9diBMefsCCXLGsrY7zgz9WY8pSmjrxJ1mZ9R2snLqJvLdkgLFFLzhVz) |
| Clean-up | Nosana deployment stopped and archived by the gateway | |

Balances matched to the micro-USDC afterwards: payer 0.988401, operator 0.011599.

**What the run changed.** Nosana debited $0.044 in credits for the hour, with no network fee on top, and refunded all but about $0.010 after the early stop. The gateway now charges exactly `usd_reward_per_hour` and bills at least 15 minutes once a job has started (`GPU_MIN_BILLED_MINUTES`). At today's pricing the same rental costs $0.0436 up front, and $0.0109 after a stop at 70 s.

## Quick start

**Requirements:** Node.js 20+, a Nosana API key with credits, and a Solana wallet to receive payments.

```bash
git clone https://github.com/Seenfinity/x402-nosana.git
cd x402-nosana
npm install
cp .env.example .env        # set PAY_TO, NOSANA_API_KEY and REFUND_KEYPAIR
npm start                   # listens on :8402
```

The receiving wallet needs a USDC token account before it can accept payments (one time, about 0.002 SOL of rent):

```bash
SIGNER_KEYPAIR=path/to/keypair.json npx tsx scripts/setup-usdc-account.ts
```

The server checks this on startup and warns if the account is missing.

GPU rentals also need `REFUND_KEYPAIR`: the keypair of the `PAY_TO` wallet, which sends refunds. Keep a little SOL in it for refund network fees. Without it, inference still works and GPU rentals are disabled.

### With Docker

```bash
docker build -t x402-nosana .
docker run -d -p 8402:8402 --env-file .env \
  -e STATE_DIR=/data -v x402-nosana-data:/data \
  -e REFUND_KEYPAIR=/run/secrets/refund.json \
  -v /path/to/refund-keypair.json:/run/secrets/refund.json:ro \
  x402-nosana
```

The image runs as a non-root user, keeps rental records in the `/data` volume and has a built-in health check on `GET /health`.

## Paying from an agent

Any x402 v2 client can pay. With the official TypeScript SDK:

```ts
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { toClientSvmSigner } from "@x402/svm";
import { registerExactSvmScheme } from "@x402/svm/exact/client";

// keypair: a @solana/kit KeyPairSigner holding USDC
const client = new x402Client();
registerExactSvmScheme(client, { signer: toClientSvmSigner(keypair) });
const payingFetch = wrapFetchWithPayment(fetch, client);

const res = await payingFetch("https://your-gateway/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    model: "qwen/qwen3.8-27b",
    messages: [{ role: "user", content: "What is Nosana?" }],
  }),
});
```

Complete, runnable clients are included in TypeScript and Python:

```bash
# One paid chat completion
PAYER_KEYPAIR=path/to/payer.json npx tsx scripts/chat.ts "What is Nosana?"

# Rent a GPU for one hour running Ollama (examples/ollama.json)
PAYER_KEYPAIR=path/to/payer.json npx tsx scripts/rent-gpu.ts --market nvidia-3060 --hours 1

# Check on it, or stop it early (unused time is refunded)
npx tsx scripts/rent-gpu.ts --status <id> --token <token>
npx tsx scripts/rent-gpu.ts --stop <id> --token <token>
```

```bash
# Python (official x402 SDK)
pip install -r examples/python/requirements.txt
PAYER_KEYPAIR=path/to/payer.json python examples/python/chat.py "What is Nosana?"
```

Set `GATEWAY_URL` to point the clients at a deployed gateway (default `http://localhost:8402`).

## API reference

| Method | Path | Price | Description |
|---|---|---|---|
| `GET` | `/` | Free | Gateway description: network, receiving wallet, prices |
| `GET` | `/health` | Free | Liveness probe |
| `GET` | `/v1/models` | Free | Models currently served by Nosana inference |
| `POST` | `/v1/chat/completions` | `INFERENCE_PRICE_USD` | One chat completion on Nosana inference |
| `GET` | `/v1/gpu/markets` | Free | GPU markets and their hourly prices |
| `POST` | `/v1/gpu/deployments` | hours x hourly price | Rent a GPU running the agent's job definition |
| `GET` | `/v1/gpu/deployments/:id` | Free (token) | Status, usage and refund of a rental |
| `POST` | `/v1/gpu/deployments/:id/stop` | Free (token) | Stop a rental early; unused time is refunded |

### `POST /v1/chat/completions`

Standard OpenAI chat completion request. Current limits:

- `stream` is not supported yet.
- `n` must be `1`.
- `max_tokens` is capped at `INFERENCE_MAX_TOKENS` and defaults to it.
- The request body is capped at `INFERENCE_MAX_BODY_BYTES`.

### `POST /v1/gpu/deployments?market=<slug or address>&hours=<1..GPU_MAX_HOURS>`

The body carries a standard [Nosana job definition](https://docs.nosana.com):

```json
{ "job_definition": { "version": "0.1", "type": "container", "ops": [ ... ] } }
```

See [`examples/ollama.json`](examples/ollama.json) for a complete one. The gateway creates a Nosana deployment with a timeout of exactly the hours paid. The `201` response includes:

- `id` and `token`: the token is shown once and is required for status and stop (`Authorization: Bearer <token>`).
- `url`: the deployment's public URL, when the job exposes a port.
- `payment`: amount paid, settlement transaction and, later, usage and refund.

**Refund rules**

- Time is measured from the job's on-chain start to its end, rounded up to the minute.
- Once a job has started, at least `GPU_MIN_BILLED_MINUTES` (15) are billed, because Nosana also keeps a short minimum on early stops.
- The agent pays for the minutes billed and gets the rest back in USDC.
- A job that never starts within `GPU_BOOT_TIMEOUT_MINUTES` is stopped and refunded in full.
- If Nosana rejects the deployment, the payment is refunded right away.
- Refunds below `REFUND_MIN_USD` are not sent.

### Payment requests

Without a payment, paid endpoints answer `402` with a base64-encoded `PAYMENT-REQUIRED` header. Decoded:

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://your-gateway/v1/chat/completions",
    "description": "One chat completion on Nosana inference",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "amount": "10000",
      "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "payTo": "<operator wallet>",
      "maxTimeoutSeconds": 60,
      "extra": {
        "feePayer": "<facilitator fee payer>",
        "transactionVersions": [0, 1]
      }
    }
  ]
}
```

`amount` is in USDC base units (6 decimals): `10000` is $0.01. GPU rentals add `"paymentFlow": "upfront"` to `extra`: the payment settles before the deployment is created.

### Status codes

| Code | Meaning | Charged |
|---|---|---|
| `200` / `201` | Success. The `PAYMENT-RESPONSE` header carries the settlement receipt. | Yes |
| `400` / `413` | Invalid or oversized request. | No |
| `402` | Payment missing, invalid or not settled. | No |
| `404` | Unknown rental, or wrong token. | No |
| `502` | Nosana or the facilitator failed. Inference: not charged. GPUs: refunded in full. | No |
| `503` | GPU rentals are disabled on this gateway. | No |

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Default | Description |
|---|---|---|
| `PAY_TO` | *required* | Solana wallet that receives USDC payments |
| `NOSANA_API_KEY` | *required* | Nosana API key used to serve requests |
| `SOLANA_NETWORK` | `mainnet` | `mainnet` or `devnet` |
| `FACILITATOR_URL` | `https://facilitator.payai.network` | x402 facilitator that verifies and settles payments |
| `SOLANA_RPC_URL` | public RPC | Optional private RPC endpoint |
| `PORT` | `8402` | HTTP port |
| **Inference** | | |
| `NOSANA_INFERENCE_URL` | `https://inference.nosana.com/v1` | Nosana OpenAI-compatible inference API |
| `INFERENCE_PRICE_USD` | `0.01` | Flat price per inference request |
| `INFERENCE_MAX_TOKENS` | `4096` | Highest `max_tokens` a request may ask for |
| `INFERENCE_MAX_BODY_BYTES` | `32000` | Largest accepted request body |
| **GPUs** | | |
| `REFUND_KEYPAIR` | *none* | Keypair file of the `PAY_TO` wallet. GPU rentals are off without it. |
| `NOSANA_API_URL` | `https://dashboard.k8s.prd.nos.ci/api` | Nosana deployment manager API |
| `GPU_MAX_HOURS` | `24` | Longest rental one payment can buy |
| `GPU_MARKETS` | all | Optional market allowlist (slugs or addresses) |
| `GPU_ALLOWED_IMAGES` | any | Optional image allowlist (prefixes) |
| `GPU_BOOT_TIMEOUT_MINUTES` | `20` | Stop and fully refund a job that has not started by then |
| `GPU_MIN_BILLED_MINUTES` | `15` | Shortest time billed once a job has started (`0` = bill only the minutes used) |
| `REFUND_MIN_USD` | `0.001` | Smallest refund worth sending |
| `STATE_DIR` | `./data` | Where rental records are kept; must persist across restarts |
| `SWEEP_INTERVAL_SECONDS` | `60` | How often rentals are checked and refunds sent (`0` = off) |
| `SWEEP_SECRET` | *none* | Enables `POST /internal/sweep` for external schedulers |

### Pricing

**Inference.** The price is flat per request and paid up front, so the limits keep the worst case covered. At Nosana's rates for `qwen/qwen3.8-27b` ($0.20 per million input tokens, $2.00 per million output tokens), a maximum-size request (32 KB of input and 4,096 output tokens) costs about $0.0098, under the default price of $0.01.

**GPUs.** The hourly price is exactly what Nosana debits in credits for the market (`usd_reward_per_hour`), read live from Nosana (for example $0.0436 per hour on an NVIDIA 3060). There is no markup.

### Hosting

The gateway is a single Node.js process. GPU refunds need two things from the host:

- **Persistent storage.** `STATE_DIR` must survive restarts.
- **Regular sweeps.** Either the built-in timer runs, or a scheduler calls `POST /internal/sweep` (with `x-sweep-secret`) on hosts that scale to zero.

## Security

- **Secrets stay with the operator.** The Nosana API key and wallet keys are read from the environment and never returned to callers.
- **Payment comes first.** Inference: the payment is verified before Nosana is called. GPUs: it is settled before a deployment is created.
- **Refunds are crash-safe.** Each refund is signed and its signature stored before it is sent. A retry checks that signature on-chain and builds a new transaction only once the old one can no longer land. A crash can never cause a double refund.
- **Rentals are private.** Status and stop require a per-rental token. Only its SHA-256 hash is stored.
- **The refund wallet is a hot wallet.** `REFUND_KEYPAIR` signs on the server. Sweep earnings to cold storage regularly, and keep only what refunds need.
- **Limits are enforced before payment.** Token, body and hour limits, and the optional market and image allowlists, are checked before a payment is requested.

## Development

```bash
npm test            # test suite (Node test runner, no network)
npm run typecheck   # TypeScript strict mode
npm run dev         # server with reload
```

The tests use an in-memory facilitator, a simulated Nosana API and a controllable clock, so they run offline in under a second. They cover:

- **Payments:** the 402 offer, verify and settle, invalid payments, failed settlement and Nosana outages (never charged).
- **Limits:** request validation, body and token caps, hour limits and allowlists, all checked before payment.
- **GPU rentals:** pricing, the deployment lifecycle and access tokens.
- **Refunds:** early end, early stop, boot timeout, Nosana rejection, the 15-minute minimum, and crash-safe resends that never pay twice.

CI runs typecheck, tests and build on Node 22 and 24, and checks that the Docker image starts and answers `/health`. The full flow is also tested on mainnet: see [Tested on Solana mainnet](#tested-on-solana-mainnet).

### Project layout

```
src/
  app.ts          routes and the x402 payment middleware
  config.ts       environment configuration
  inference.ts    inference request validation and proxy
  gpu.ts          GPU rentals: pricing, deployment, usage, refunds
  nosana-api.ts   Nosana deployment manager client
  refunds.ts      crash-safe USDC refunds
  store.ts        persistent rental records
  solana.ts       USDC account helpers
  server.ts       entry point and refund sweep timer
scripts/
  chat.ts                 example agent: paid chat completion
  rent-gpu.ts             example agent: rent, check and stop a GPU
  setup-usdc-account.ts   creates the receiving wallet's USDC account
  keygen.ts               generates a Solana keypair
examples/
  ollama.json     Nosana job definition: Ollama serving a model
  python/         example agent in Python
site/             project website (static, deployed on Vercel)
test/             test suite
Dockerfile        production image (non-root, health check, /data volume)
```

## Roadmap

**Shipped**
- [x] x402 payments on Solana: USDC, gasless for agents, verified and settled by a public facilitator
- [x] Pay-per-request inference on Nosana, OpenAI-compatible
- [x] Pay-per-hour GPU rentals on any Nosana market, any container, up to 24 hours
- [x] Automatic, crash-safe refunds of unused GPU time
- [x] Tested end to end on Solana mainnet with real x402 payments and refunds
- [x] Agent examples in TypeScript and Python
- [x] Docker image, CI and a public demo deployment

**Next**
- **Agent integrations**
  - [ ] MCP server for Claude Code, Cursor and Codex: check GPU prices, rent, follow and stop rentals, with per-session spend limits
  - [ ] Discovery listings, so agents find the gateway and its prices on their own
- **Billing**
  - [ ] Pay per token for inference: agents pay only for the tokens actually used
  - [ ] Streaming responses
  - [ ] NOS and SOL payments alongside USDC, priced live
  - [ ] Extend a running GPU rental by paying for more hours
- **Operations**
  - [ ] Database storage and multiple instances for high availability
  - [ ] Managed key custody for the refund wallet
  - [ ] Alerts for low SOL, low Nosana credits and failed refunds, plus a public status page
  - [ ] Operator dashboard: revenue, active rentals and refunds

## License

Licensed under the [Apache License 2.0](LICENSE).

Built by [Seenfinity](https://github.com/Seenfinity) at [Voight](https://voight.xyz).
