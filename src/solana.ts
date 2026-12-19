// Small Solana helpers shared by the server and the scripts.

import { address, createSolanaRpc, type Address } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { SOLANA_DEVNET, SOLANA_MAINNET, type Network } from "./config.js";

export const USDC_MINT: Record<Network, Address> = {
  [SOLANA_MAINNET]: address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  [SOLANA_DEVNET]: address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"),
};

export function defaultRpcUrl(network: Network): string {
  return network === SOLANA_MAINNET ? "https://api.mainnet-beta.solana.com" : "https://api.devnet.solana.com";
}

/** The USDC token account that payments to `owner` land in. */
export async function usdcAccountOf(owner: string, network: Network): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({
    owner: address(owner),
    mint: USDC_MINT[network],
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return ata;
}

/** True when `owner` can receive USDC (its token account exists). */
export async function canReceiveUsdc(owner: string, network: Network, rpcUrl = defaultRpcUrl(network)): Promise<boolean> {
  const rpc = createSolanaRpc(rpcUrl);
  const ata = await usdcAccountOf(owner, network);
  const { value } = await rpc.getAccountInfo(ata, { encoding: "base64" }).send();
  return value !== null;
}
