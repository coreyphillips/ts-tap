#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"
case "${1:-standard}" in
  standard) scenario=lightning-native ;;
  watchtower) scenario=lightning-native-watchtower ;;
  interactive) scenario=lightning-native-interactive ;;
  *) printf '%s\n' 'Expected standard, watchtower, or interactive' >&2; exit 2 ;;
esac
# Only the local Bitcoin and Electrum services are needed. No external node is used.
docker compose -f docker/compose.yml up -d --wait bitcoind electrs
npm run build:all
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register "examples/${scenario}.ts"
