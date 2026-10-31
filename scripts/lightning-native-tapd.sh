#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"

# Each default profile keeps its own databases, including immutable channel types.
compose=(docker compose -f docker/native-interop/compose.yml)
if [[ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" == "1" ]]; then
 export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-native-interop-repaired}"
 compose+=(-f docker/native-interop/compose.repaired.yml)
 export NATIVE_INTEROP_CSV_DELAY=4
 echo 'Using explicitly repaired upstream peer with asymmetric CSV delays'
else
 export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-native-interop-upstream}"
fi
export BITCOIN_RPC_ENDPOINT="http://127.0.0.1:${NATIVE_INTEROP_BITCOIN_PORT:-19443}"
export ELECTRUM_PORT="${NATIVE_INTEROP_ELECTRUM_PORT:-61401}"
export LND_P2P_HOST=127.0.0.1
export LND_P2P_PORT="${NATIVE_INTEROP_P2P_PORT:-19735}"
export TS_NODE_PROJECT=examples/tsconfig.json
npm run build:all
"${compose[@]}" up -d --wait bitcoind electrs
node -r ts-node/register -e 'const h=require("./examples/helpers");h.bootstrapChain().then(()=>h.mine(1)).then(()=>console.log("Isolated chain initialized with a fresh tip"))'
"${compose[@]}" up -d --build --wait integrated
for proof_type in issuance transfer; do
	"${compose[@]}" exec -T integrated tapcli --network=regtest --rpcserver=127.0.0.1:10009 --tlscertpath=/data/lnd/tls.cert --no-macaroons universe federation config global --proof_type="$proof_type" --allow_insert=true --allow_export=true >/dev/null
done
export LND_PUBKEY
LND_PUBKEY="$("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest --no-macaroons getinfo | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).identity_pubkey));')"
export LND_FUNDING_ADDRESS
LND_FUNDING_ADDRESS="$("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest --no-macaroons newaddress p2wkh | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).address));')"
node -r ts-node/register -e 'const h=require("./examples/helpers");h.bitcoin("sendtoaddress",[process.env.LND_FUNDING_ADDRESS,1]).then(()=>h.mine(6))'
if [[ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" == "1" ]]; then
 # Fixed-output HTLCs accept fee inputs only. Provision bounded ordinary
 # P2WPKH denominations explicitly; the peer does not claim automatic splitting.
 fee_addresses=""
 for ((index=0; index<16; index++)); do
  fee_address="$("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest --no-macaroons newaddress p2wkh | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).address));')"
  fee_addresses+=" $fee_address"
 done
 LND_FEE_ADDRESSES="$fee_addresses" node -r ts-node/register -e 'const h=require("./examples/helpers");const outputs=Object.fromEntries(process.env.LND_FEE_ADDRESSES.trim().split(/\s+/).map(address=>[address,0.0002]));h.bitcoin("sendmany",["",outputs]).then(()=>h.mine(6))'
fi
if [[ "${NATIVE_INTEROP_BLINDED:-0}" == "1" ]]; then
 node -r ts-node/register examples/lightning-native-tapd-blinded.ts
elif [[ "${NATIVE_INTEROP_MATRIX:-0}" == "1" ]]; then
 node -r ts-node/register examples/lightning-native-tapd-matrix.ts
else
 node -r ts-node/register examples/lightning-native-tapd.ts
fi
