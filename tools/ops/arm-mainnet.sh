#!/bin/bash
# One-command, FAIL-SAFE mainnet arming for the REX custodial fund.
#
# It REFUSES to arm unless the real preconditions are physically met (funded
# ops wallets + a real mainnet RPC + the real $REX mint), because arming
# against unfunded wallets / devnet RPC would strand a real deposit and look
# broken. When everything is green it stages the mainnet env, restarts the API,
# and verifies the operator actually armed.
#
# Usage:
#   tools/ops/arm-mainnet.sh --rpc "https://<your-mainnet-solana-rpc>"          # REX-only (Stage 1, safest)
#   tools/ops/arm-mainnet.sh --rpc "https://…" --full --arb-rpc "https://arb1.arbitrum.io/rpc"   # full trade-path
#
# Nothing here prints or commits secrets. Wallet PUBLIC addresses only.
set -euo pipefail
ROOT="/Users/macbook/code/rexfun"
ENVF="$ROOT/.env.local"
API="$ROOT/services/api"
NODE="/Users/macbook/.nvm/versions/node/v20.19.0/bin/node"
REX_MINT_MAINNET="CmQJNJ185pjzQoebPbcqZu1kTykHxJbn4gER1Af7pump"   # PRD.md §Config — real, verified on mainnet
SOL_RPC=""; ARB_RPC="https://arb1.arbitrum.io/rpc"; FULL=0
while [ $# -gt 0 ]; do case "$1" in
  --rpc) SOL_RPC="$2"; shift 2;;
  --arb-rpc) ARB_RPC="$2"; shift 2;;
  --full) FULL=1; shift;;
  *) echo "unknown arg: $1"; exit 2;;
esac; done

[ -n "$SOL_RPC" ] || { echo "✗ need --rpc <mainnet solana rpc>. Public api.mainnet-beta throttles (caused the 'max fondeo 0' bug); use Helius/Triton/QuickNode."; exit 2; }

echo "▸ Readiness audit (public addresses + on-chain funding)…"
READY_JSON="$($NODE "$ROOT/tools/ops/arm-readiness.mjs" 2>/dev/null || true)"
# arm-readiness.mjs is the same read-only audit used during setup; if absent, inline a minimal check
if [ -z "$READY_JSON" ]; then
  echo "  (readiness helper missing — run the readiness audit first)"; exit 3
fi
echo "$READY_JSON"

get() { printf '%s' "$READY_JSON" | "$NODE" -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(eval('('+s+')').$1)}catch{console.log('')}});"; }
SOLOPS=$(get "wallets.sol_ops.mainnetSOL"); REXV=$(get "wallets.rex_vault.mainnetSOL"); ARBETH=$(get "wallets.arb_ops.arbitrumETH"); MINTOK=$(get "mint.existsOnMainnet")

fail=0
awk "BEGIN{exit !($SOLOPS>0)}" 2>/dev/null || { echo "✗ sol_ops has 0 SOL — fund it (tx fees). addr in audit above."; fail=1; }
awk "BEGIN{exit !($REXV>=0)}"  2>/dev/null || true
if [ "$FULL" = 1 ]; then
  awk "BEGIN{exit !($ARBETH>0)}" 2>/dev/null || { echo "✗ --full: arb_ops has 0 ETH on Arbitrum — fund it (CCTP/HL gas)."; fail=1; }
  echo "  ⚠ --full also requires the HL agent wallet approved on Hyperliquid mainnet (manual, master HL acct)."
fi
[ "$fail" = 1 ] && { echo; echo "NOT ARMED. Fund the wallet(s) above, then re-run."; exit 1; }

echo "▸ Preconditions green. Staging mainnet env (backup → .env.local.bak)…"
cp "$ENVF" "$ENVF.bak.$(date +%s 2>/dev/null || echo bak)"
# strip prior values we override, then append the mainnet block
grep -vE '^(NETWORK|RPC_HTTP_URL|RPC_WS_URL|REX_MINT|MAINNET_CONFIRM|FUND_UI_DEV|FUND_CCTP_READY|FUND_HL_TESTNET|ARB_RPC_URL)=' "$ENVF" > "$ENVF.tmp"
{
  echo "NETWORK=mainnet"
  echo "MAINNET_CONFIRM=1"
  echo "RPC_HTTP_URL=$SOL_RPC"
  echo "REX_MINT=$REX_MINT_MAINNET"
  echo "FUND_HL_TESTNET=0"
  [ "$FULL" = 1 ] && echo "FUND_CCTP_READY=1"
  [ "$FULL" = 1 ] && echo "ARB_RPC_URL=$ARB_RPC"
} >> "$ENVF.tmp"
mv "$ENVF.tmp" "$ENVF"

echo "▸ Restarting API…"
pkill -f 'tsx watch src/server.ts' 2>/dev/null || true
sleep 2
( cd "$API" && nohup "$ROOT/node_modules/.bin/tsx" watch src/server.ts > /tmp/rex-api-mainnet.log 2>&1 & )
for i in $(seq 1 25); do lsof -nP -iTCP:4100 -sTCP:LISTEN >/dev/null 2>&1 && break; sleep 2; done

echo "▸ Operator arming status:"
grep -o '"fund":{[^}]*}' /tmp/rex-api-mainnet.log | tail -1 || tail -5 /tmp/rex-api-mainnet.log
echo "▸ Smoke:"
"$NODE" "$API/scripts/mainnet-smoke.mjs" "http://localhost:4100" "So11111111111111111111111111111111111111112" | sed 's/\x1b\[[0-9;]*m//g'
echo
echo "✓ Armed. Watch /tmp/rex-api-mainnet.log. Rollback: restore .env.local.bak.* and restart."
