#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"

# This project has separate ports and volumes from the regular regtest stack.
compose=(docker compose -f docker/native-interop/compose.yml)
if [[ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" == "1" ]]; then
 compose+=(-f docker/native-interop/compose.repaired.yml)
 export NATIVE_INTEROP_CSV_DELAY=4
 echo 'Using explicitly repaired upstream peer with asymmetric CSV delays'
fi
export BITCOIN_RPC_ENDPOINT=http://127.0.0.1:19443
export ELECTRUM_PORT=61401
export LND_P2P_HOST=127.0.0.1
export LND_P2P_PORT=19735
export TS_NODE_PROJECT=examples/tsconfig.json
npm run build:all
"${compose[@]}" up -d --wait bitcoind electrs
node -r ts-node/register -e 'require("./examples/helpers").bootstrapChain().then(()=>console.log("Isolated chain initialized"))'
"${compose[@]}" up -d --build --wait integrated
for proof_type in issuance transfer; do
	"${compose[@]}" exec -T integrated tapcli --network=regtest --rpcserver=127.0.0.1:10009 --tlscertpath=/data/lnd/tls.cert --no-macaroons universe federation config global --proof_type="$proof_type" --allow_insert=true --allow_export=true >/dev/null
done
export LND_PUBKEY
LND_PUBKEY="$("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest --no-macaroons getinfo | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).identity_pubkey));')"
export LND_FUNDING_ADDRESS
LND_FUNDING_ADDRESS="$("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest --no-macaroons newaddress p2wkh | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).address));')"
node -r ts-node/register -e 'const h=require("./examples/helpers");h.bitcoin("sendtoaddress",[process.env.LND_FUNDING_ADDRESS,1]).then(()=>h.mine(6))'
if [[ "${NATIVE_INTEROP_BLINDED:-0}" == "1" ]]; then
 node -r ts-node/register examples/lightning-native-tapd-blinded.ts
elif [[ "${NATIVE_INTEROP_MATRIX:-0}" == "1" ]]; then
 node -r ts-node/register examples/lightning-native-tapd-matrix.ts
else
 node -r ts-node/register examples/lightning-native-tapd.ts
fi
