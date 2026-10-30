#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"
# Only the local Bitcoin and Electrum services are needed. No external node is used.
docker compose -f docker/compose.yml up -d --wait bitcoind electrs
npm run build:all
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/lightning-native.ts
