# x402-nosana

Pay-per-use access to [Nosana](https://nosana.com) inference and GPUs with [x402](https://x402.org): an agent pays in USDC on Solana for each call. It needs no Nosana account and no API key.

The gateway is a standalone service that sits in front of Nosana's existing API. It does not change Nosana; whoever runs it sets their own Nosana API key, wallet and prices.

> Status: MVP in progress. Inference works; GPU deployments with automatic refunds are next.

## How it works

1. The agent calls an endpoint, for example `POST /v1/chat/completions`.
2. The gateway answers `402 Payment Required` with the price in USDC.
3. The agent signs a USDC transfer and repeats the call with the payment attached.
4. The gateway has an x402 facilitator verify the payment, then forwards the call to Nosana.
5. The payment settles only if Nosana answers successfully. If Nosana fails, the agent is not charged.

The agent needs USDC but no SOL: the facilitator pays the Solana network fee.

## Endpoints

| Endpoint | Price | What it does |
|---|---|---|
| `GET /` | free | Describes the gateway: network, wallet, prices |
| `GET /v1/models` | free | Models served by Nosana inference |
| `POST /v1/chat/completions` | `INFERENCE_PRICE_USD` per request | One chat completion on Nosana inference (OpenAI format, no streaming yet) |

Requests that are malformed or too large get a free `400` or `413`, never a payment request.

## Run it

```bash
npm install
cp .env.example .env    # set PAY_TO and NOSANA_API_KEY
npm start
```

The wallet in `PAY_TO` needs a USDC token account before it can receive payments. Create it once (costs about 0.002 SOL):

```bash
SIGNER_KEYPAIR=path/to/keypair.json npx tsx scripts/setup-usdc-account.ts
```

## Pay from an agent

`scripts/chat.ts` is a complete example client built on `@x402/fetch`:

```bash
PAYER_KEYPAIR=path/to/payer.json GATEWAY_URL=http://localhost:8402 \
  npx tsx scripts/chat.ts "What is Nosana?"
```

## Configuration

See [.env.example](.env.example). Everything an operator changes (Nosana key, wallet, facilitator, prices, limits) is an environment variable.

## Tests

```bash
npm test
```

## License

[Apache 2.0](LICENSE)
