#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"
case "${1:-standard}" in
  standard) scenario=lightning-native ;;
  watchtower) scenario=lightning-native-watchtower ;;
  watchtower-timeout) scenario=lightning-native-watchtower; export NATIVE_TOWER_CHILD_RECOVERY=timeout ;;
  watchtower-success) scenario=lightning-native-watchtower; export NATIVE_TOWER_CHILD_RECOVERY=success ;;
  interactive) scenario=lightning-native-interactive ;;
  interactive-custody) scenario=lightning-native-interactive; export NATIVE_INTERACTIVE_CHILD_CUSTODY=1 ;;
  *) printf '%s\n' 'Expected standard, watchtower, watchtower-timeout, watchtower-success, interactive, or interactive-custody' >&2; exit 2 ;;
esac
# Only the local Bitcoin and Electrum services are needed. No external node is used.
docker compose -f docker/compose.yml up -d --wait bitcoind electrs
npm run build:all
TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register "examples/${scenario}.ts"
