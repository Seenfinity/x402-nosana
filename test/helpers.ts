import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import type { FacilitatorClient } from "@x402/core/server";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { SOLANA_MAINNET } from "../src/config.js";
import { DeploymentStore } from "../src/store.js";

export const PAY_TO = "HMmrjvLTSk7MYNwdqf8s6akS1rzJ3Wb99ibgrnmPAMSX";
export const PAYER = "DafU2aE3ySUCjX9iRYrXg6hjUh3cBjk5xiXSG2UPbVRp";
export const FEE_PAYER = "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww";

export const tempStore = () => new DeploymentStore(mkdtempSync(join(tmpdir(), "x402-nosana-test-")));

export interface FacilitatorCalls {
  verify: number;
  settle: number;
  log: string[];
}

export function fakeFacilitator(calls: FacilitatorCalls, opts: { verifyOk?: boolean; settleOk?: boolean } = {}): FacilitatorClient {
  return {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: "exact", network: SOLANA_MAINNET, extra: { feePayer: FEE_PAYER } }],
        extensions: [],
        signers: { "solana:*": [FEE_PAYER] },
      };
    },
    async verify() {
      calls.verify++;
      calls.log.push("verify");
      return opts.verifyOk === false ? { isValid: false, invalidReason: "insufficient_funds", payer: PAYER } : { isValid: true, payer: PAYER };
    },
    async settle(_payload, requirements) {
      calls.settle++;
      calls.log.push("settle");
      return opts.settleOk === false
        ? { success: false, errorReason: "transaction_failed", transaction: "", network: requirements.network }
        : { success: true, transaction: "5igPaymentTx", network: requirements.network, payer: PAYER };
    },
  } as FacilitatorClient;
}

/** Asks for the price, then retries with a payment header for the first offer. */
export async function payAndSend(app: { fetch: (r: Request) => Response | Promise<Response> }, makeRequest: (headers?: Record<string, string>) => Request) {
  const first = await app.fetch(makeRequest());
  assert.equal(first.status, 402, "expected a payment request first");
  const required = decodePaymentRequiredHeader(first.headers.get("payment-required")!);
  const header = encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: required.accepts[0],
    payload: { transaction: "AQAB" },
  });
  return { required, res: await app.fetch(makeRequest({ "payment-signature": header })) };
}
