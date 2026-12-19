// Sends USDC refunds from the gateway's wallet back to the agent that paid.
//
// A refund is signed first and its signature saved before it is sent, so a
// crash can never cause a double refund: on retry, the saved signature is
// checked on-chain, and a new transaction is only built once the old one can
// no longer land (its blockhash has expired).

import {
  address,
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signature as toSignature,
  type KeyPairSigner,
} from "@solana/kit";
import {
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import type { Network } from "./config.js";
import { defaultRpcUrl, USDC_MINT, usdcAccountOf } from "./solana.js";

export type RefundStatus = "confirmed" | "failed" | "pending" | "expired";

export interface PreparedRefund {
  signature: string;
  lastValidBlockHeight: bigint;
  send(): Promise<void>;
}

export interface Refunder {
  /** Wallet refunds are paid from (must be the PAY_TO wallet). */
  readonly address: string;
  prepare(to: string, amount: bigint): Promise<PreparedRefund>;
  status(signature: string, lastValidBlockHeight: bigint): Promise<RefundStatus>;
}

const USDC_DECIMALS = 6;

export class SolanaRefunder implements Refunder {
  private readonly rpc;

  constructor(
    private readonly signer: KeyPairSigner,
    private readonly network: Network,
    rpcUrl?: string,
  ) {
    this.rpc = createSolanaRpc(rpcUrl || defaultRpcUrl(network));
  }

  get address(): string {
    return this.signer.address;
  }

  async prepare(to: string, amount: bigint): Promise<PreparedRefund> {
    const mint = USDC_MINT[this.network];
    const source = await usdcAccountOf(this.signer.address, this.network);
    const destination = await usdcAccountOf(to, this.network);
    const { value: latest } = await this.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    // The payer's USDC account normally exists (they paid from it); creating it is then a no-op.
    const createAta = await getCreateAssociatedTokenIdempotentInstructionAsync({
      payer: this.signer,
      owner: address(to),
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const transfer = getTransferCheckedInstruction({
      source,
      mint,
      destination,
      authority: this.signer,
      amount,
      decimals: USDC_DECIMALS,
    });
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(this.signer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      (m) => appendTransactionMessageInstructions([createAta, transfer], m),
    );
    const tx = await signTransactionMessageWithSigners(message);
    const wire = getBase64EncodedWireTransaction(tx);
    return {
      signature: getSignatureFromTransaction(tx),
      lastValidBlockHeight: latest.lastValidBlockHeight,
      send: async () => {
        await this.rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
      },
    };
  }

  async status(sig: string, lastValidBlockHeight: bigint): Promise<RefundStatus> {
    const { value } = await this.rpc.getSignatureStatuses([toSignature(sig)], { searchTransactionHistory: true }).send();
    const s = value[0];
    if (s) {
      if (s.err) return "failed";
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") return "confirmed";
      return "pending";
    }
    const height = await this.rpc.getBlockHeight({ commitment: "confirmed" }).send();
    return height > lastValidBlockHeight ? "expired" : "pending";
  }
}
