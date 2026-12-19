// One-time setup: creates the USDC token account of the wallet that receives
// payments (PAY_TO). Without it, facilitators reject every payment with
// "recipient ATA missing". Costs about 0.002 SOL of rent, paid by the wallet
// in SIGNER_KEYPAIR (it needs a little SOL).
//
// Usage:
//   SIGNER_KEYPAIR=.secrets/service.json [PAY_TO=<address>] [SOLANA_NETWORK=mainnet] \
//     npx tsx scripts/setup-usdc-account.ts

import { readFileSync } from "node:fs";
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  address,
} from "@solana/kit";
import { getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { SOLANA_DEVNET, SOLANA_MAINNET } from "../src/config.js";
import { canReceiveUsdc, defaultRpcUrl, USDC_MINT, usdcAccountOf } from "../src/solana.js";

const network = (process.env.SOLANA_NETWORK ?? "mainnet") === "devnet" ? SOLANA_DEVNET : SOLANA_MAINNET;
const rpcUrl = process.env.SOLANA_RPC_URL ?? defaultRpcUrl(network);
const signer = await createKeyPairSignerFromBytes(
  new Uint8Array(JSON.parse(readFileSync(process.env.SIGNER_KEYPAIR ?? ".secrets/service.json", "utf8"))),
);
const owner = process.env.PAY_TO ?? signer.address;
const ata = await usdcAccountOf(owner, network);
console.log(`owner: ${owner}\nUSDC account: ${ata}`);

if (await canReceiveUsdc(owner, network, rpcUrl)) {
  console.log("Already exists. Nothing to do.");
  process.exit(0);
}

const rpc = createSolanaRpc(rpcUrl);
const { value: lamports } = await rpc.getBalance(signer.address).send();
if (lamports < 3_000_000n) {
  console.error(`${signer.address} has ${Number(lamports) / 1e9} SOL; send it at least 0.003 SOL first.`);
  process.exit(1);
}
const rpcSubscriptions = createSolanaRpcSubscriptions(rpcUrl.replace(/^http/, "ws"));
const { value: blockhash } = await rpc.getLatestBlockhash().send();
const instruction = await getCreateAssociatedTokenIdempotentInstructionAsync({
  payer: signer,
  owner: address(owner),
  mint: USDC_MINT[network],
  tokenProgram: TOKEN_PROGRAM_ADDRESS,
});
const message = pipe(
  createTransactionMessage({ version: 0 }),
  (m) => setTransactionMessageFeePayerSigner(signer, m),
  (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
  (m) => appendTransactionMessageInstruction(instruction, m),
);
const tx = await signTransactionMessageWithSigners(message);
await sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions })(tx as Parameters<ReturnType<typeof sendAndConfirmTransactionFactory>>[0], { commitment: "confirmed" });
console.log(`Created. tx: ${getSignatureFromTransaction(tx)}`);
