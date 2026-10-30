#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f docker/compose.yml)
"${compose[@]}" up -d --wait bitcoind electrs lnd
npm run build
npm run build --workspace=@ts-tap/beignet
node scripts/check-uri.cjs
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/run.ts --bootstrap
"${compose[@]}" up -d --build --wait tapd
cert_dir=$(mktemp -d)
trap 'rm -rf "$cert_dir"' EXIT
"${compose[@]}" cp tapd:/root/.tapd/tls.cert "$cert_dir/tapd.cert"
export NODE_EXTRA_CA_CERTS="$cert_dir/tapd.cert"
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/run.ts --configure-universe
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/run.ts
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/interop.cjs
