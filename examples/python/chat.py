"""Example agent in Python: pays for one chat completion with USDC and prints the answer.

Setup:
    pip install -r requirements.txt

Usage:
    PAYER_KEYPAIR=path/to/payer.json GATEWAY_URL=http://localhost:8402 \
        python chat.py "What is Nosana?"

PAYER_KEYPAIR is a Solana keypair file (the 64-byte JSON array that
solana-keygen writes). The payer needs USDC on Solana and no SOL: the
facilitator pays the network fee.
"""

import base64
import json
import os
import sys

from solders.keypair import Keypair
from x402 import x402ClientSync
from x402.http.clients import x402_requests
from x402.mechanisms.svm import KeypairSigner
from x402.mechanisms.svm.exact import register_exact_svm_client

gateway = os.environ.get("GATEWAY_URL", "http://localhost:8402").rstrip("/")
keypair_path = os.environ.get("PAYER_KEYPAIR", ".secrets/payer.json")
model = os.environ.get("MODEL", "qwen/qwen3.8-27b")
prompt = " ".join(sys.argv[1:]) or "Say hello in five words."

with open(keypair_path) as f:
    keypair = Keypair.from_bytes(bytes(json.load(f)))
print(f"payer: {keypair.pubkey()}")

client = x402ClientSync()
register_exact_svm_client(client, KeypairSigner(keypair), rpc_url=os.environ.get("SOLANA_RPC_URL") or None)
session = x402_requests(client)

res = session.post(
    f"{gateway}/v1/chat/completions",
    json={"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": 512},
    timeout=180,
)

receipt_header = res.headers.get("payment-response")
if receipt_header:
    receipt = json.loads(base64.b64decode(receipt_header))
    reason = f"  reason: {receipt['errorReason']}" if receipt.get("errorReason") else ""
    print(f"paid: {'yes' if receipt.get('success') else 'no'}  tx: {receipt.get('transaction') or '-'}{reason}")

if not res.ok:
    print(f"HTTP {res.status_code}: {res.text[:800]}", file=sys.stderr)
    sys.exit(1)
print("\n" + res.json()["choices"][0]["message"]["content"])
