// Generates a Solana keypair and saves it in solana-keygen format (64-byte JSON array).
// Usage: npx tsx scripts/keygen.ts <name>   -> .secrets/<name>.json
// Prints only the public address. Never prints the secret key.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { getBase58Decoder } from "@solana/kit";

const name = process.argv[2];
if (!name) throw new Error("usage: tsx scripts/keygen.ts <name>");
const file = `.secrets/${name}.json`;
if (existsSync(file)) throw new Error(`${file} already exists, refusing to overwrite`);

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
mkdirSync(".secrets", { recursive: true });
writeFileSync(file, JSON.stringify([...seed, ...pub]), { mode: 0o600 });
console.log(`${name}: ${getBase58Decoder().decode(pub)}`);
