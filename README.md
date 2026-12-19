<div align="center">

# x402-nosana

**Pay-per-use access to Nosana inference and GPUs, paid in USDC on Solana with x402.**

No Nosana account. No API key. No sign-up. An agent pays for exactly what it calls.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![x402](https://img.shields.io/badge/x402-v2-black.svg)](https://x402.org)
[![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF.svg)](https://solana.com)
[![Payments: USDC](https://img.shields.io/badge/payments-USDC-2775CA.svg)](https://www.circle.com/usdc)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6.svg)](https://www.typescriptlang.org)

</div>

---

## Overview

[Nosana](https://nosana.com) runs AI workloads on a decentralized GPU network. Using it today requires an account and an API key. **x402-nosana** removes that step for autonomous agents: it is a standalone payment gateway that sits in front of Nosana's existing API and charges per request using the [x402](https://x402.org) protocol (HTTP `402 Payment Required`).

- **For agents:** call an endpoint, pay the quoted price in USDC, get the result. Any x402 client works.
- **For operators:** run one service with your own Nosana API key, wallet and prices. Nosana itself is not modified.

## Features

| | |
|---|---|
| **Pay per request** | Each call is priced and paid on its own. No balances, subscriptions or accounts. |
| **No charge on failure** | Payment settles only after Nosana answers successfully. If Nosana fails, nothing is charged. |
| **No free results** | If settlement fails, the response is withheld. |
| **Free validation** | Malformed or oversized requests get a free `400` or `413` before any payment is requested. |
| **Gasless for agents** | The facilitator pays the Solana network fee. Agents only need USDC. |
| **OpenAI-compatible** | Inference uses the standard `/v1/chat/completions` format, so existing tooling works. |
| **Operator-configured** | Keys, wallet, facilitator, prices and limits are environment variables. No code changes. |

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Agent
    participant G as x402-nosana
    participant F as x402 facilitator
    participant N as Nosana API

    A->>G: POST /v1/chat/completions
    G-->>A: 402 Payment Required (price in USDC)
    A->>A: Sign USDC transfer
    A->>G: Same request + PAYMENT-SIGNATURE header
    G->>F: Verify payment
    F-->>G: Valid
    G->>N: Forward request (operator's API key)
    N-->>G: Result
    G->>F: Settle payment (only if Nosana succeeded)
    F-->>G: Transaction signature
    G-->>A: Result + PAYMENT-RESPONSE receipt
```

Payments use the x402 `exact` scheme on Solana: the agent signs a USDC `TransferChecked` to the operator's wallet, and the facilitator verifies it, signs as fee payer and submits it on-chain.

## Quick start

**Requirements:** Node.js 20+, a Nosana API key, and a Solana wallet to receive payments.

```bash
git clone https://github.com/Seenfinity/x402-nosana.git
cd x402-nosana
npm install
cp .env.example .env        # set PAY_TO and NOSANA_API_KEY
npm start                   # listens on :8402
```

The receiving wallet needs a USDC token account before it can accept payments (one time, about 0.002 SOL of rent):

```bash
SIGNER_KEYPAIR=path/to/keypair.json npx tsx scripts/setup-usdc-account.ts
```

The server checks this on startup and warns if the account is missing.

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

A complete runnable client is in [`scripts/chat.ts`](scripts/chat.ts):

```bash
PAYER_KEYPAIR=path/to/payer.json GATEWAY_URL=http://localhost:8402 \
  npx tsx scripts/chat.ts "What is Nosana?"
```

## API reference

| Method | Path | Price | Description |
|---|---|---|---|
| `GET` | `/` | Free | Gateway description: network, receiving wallet, prices |
| `GET` | `/v1/models` | Free | Models currently served by Nosana inference |
| `POST` | `/v1/chat/completions` | `INFERENCE_PRICE_USD` | One chat completion on Nosana inference |

### `POST /v1/chat/completions`

Standard OpenAI chat completion request. Current limits:

- `stream` is not supported yet.
- `n` must be `1`.
- `max_tokens` is capped at `INFERENCE_MAX_TOKENS` and defaults to it.
- The request body is capped at `INFERENCE_MAX_BODY_BYTES`.

Without a payment, the gateway answers `402` with a base64-encoded `PAYMENT-REQUIRED` header. Decoded:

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

`amount` is in USDC base units (6 decimals): `10000` is $0.01.

### Status codes

| Code | Meaning | Charged |
|---|---|---|
| `200` | Success. The `PAYMENT-RESPONSE` header carries the settlement receipt. | Yes |
| `400` / `413` | Invalid or oversized request. | No |
| `402` | Payment missing, invalid or not settled. | No |
| `502` | Nosana or the facilitator failed. | No |

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Default | Description |
|---|---|---|
| `PAY_TO` | *required* | Solana wallet that receives USDC payments |
| `NOSANA_API_KEY` | *required* | Nosana API key used to serve requests |
| `SOLANA_NETWORK` | `mainnet` | `mainnet` or `devnet` |
| `FACILITATOR_URL` | `https://facilitator.payai.network` | x402 facilitator that verifies and settles payments |
| `NOSANA_INFERENCE_URL` | `https://inference.nosana.com/v1` | Nosana OpenAI-compatible inference API |
| `INFERENCE_PRICE_USD` | `0.01` | Flat price per inference request |
| `INFERENCE_MAX_TOKENS` | `4096` | Highest `max_tokens` a request may ask for |
| `INFERENCE_MAX_BODY_BYTES` | `32000` | Largest accepted request body |
| `SOLANA_RPC_URL` | public RPC | Optional private RPC endpoint |
| `PORT` | `8402` | HTTP port |

### Pricing

The price is flat per request and paid up front, so the limits keep the worst case covered. At Nosana's rates for `qwen/qwen3.8-27b` ($0.20 per million input tokens, $2.00 per million output tokens), a maximum-size request (32 KB of input and 4,096 output tokens) costs about $0.0098, under the default price of $0.01.

## Security

- **Secrets stay with the operator.** The Nosana API key and wallet keys are read from the environment and never returned to callers.
- **The facilitator verifies before any work is done.** Nosana is only called after the payment is verified.
- **Settlement is tied to delivery.** Settlement happens only after a successful upstream response, and the response is withheld if settlement fails.
- **Limits are enforced before payment.** Token and body limits are checked before a payment is requested.

## Development

```bash
npm test            # test suite (Node test runner, no network)
npm run typecheck   # TypeScript strict mode
npm run dev         # server with reload
```

The tests use an in-memory facilitator and a mocked Nosana API, so they run offline.

### Project layout

```
src/
  app.ts          routes and the x402 payment middleware
  config.ts       environment configuration
  inference.ts    request validation and the Nosana inference proxy
  solana.ts       USDC account helpers
  server.ts       entry point
scripts/
  chat.ts                 example paying agent
  setup-usdc-account.ts   creates the receiving wallet's USDC account
  keygen.ts               generates a Solana keypair
test/                     test suite
```

## Roadmap

- [x] Pay-per-request inference on Nosana
- [ ] GPU deployments paid per hour, with automatic refunds of unused time
- [ ] Streaming responses
- [ ] Additional payment tokens (NOS, SOL)
- [ ] Usage-based billing (pay for the tokens actually used)

## License

Licensed under the [Apache License 2.0](LICENSE).

Built by [Seenfinity](https://github.com/Seenfinity) at [Voight](https://voight.xyz).
