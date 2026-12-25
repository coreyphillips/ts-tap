#!/usr/bin/env bash
# Gate 1: two Beignet nodes carry Taproot Asset channels on Bitcoin regtest.
#
#   BEIGNET_ENGINE_TARBALL=/path/to/beignet-x.y.z.tgz npm run regtest:lightning
#
# The engine is taken from the tarball named in BEIGNET_ENGINE_TARBALL, which
# is installed into a scratch directory and never into this repository.
# Without it the installed engine is used, and the run stops at the
# capability check when that engine has no asset channels.
#
# The stack runs under its own compose project and ports, so it never
# touches the volumes of the default project or anyone else's containers.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-regtest-ln}"
case "$COMPOSE_PROJECT_NAME" in
	docker | ts-tap-regtest)
		echo "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME is not this run's to use" >&2
		exit 2
		;;
esac
export TAP_BITCOIND_PORT="${TAP_BITCOIND_PORT:-18743}"
export TAP_ELECTRUM_PORT="${TAP_ELECTRUM_PORT:-60701}"
export TAPD_REST_PORT="${TAPD_REST_PORT:-18389}"
export TAPD_RPC_PORT="${TAPD_RPC_PORT:-10329}"
compose=(docker compose -f docker/compose.yml)
scratch=
up=
finish() {
	status=$?
	[ -n "$scratch" ] && rm -rf "$scratch"
	if [ "$status" -ne 0 ] && [ -n "$up" ]; then
		echo "regtest:lightning failed. The stack is left running for inspection:" >&2
		echo "  COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME ${compose[*]} logs" >&2
		echo "Stop it with: COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME ${compose[*]} down -v" >&2
	fi
}
trap finish EXIT
scratch=$(mktemp -d)

. scripts/regtest-engine.sh

npm run build:all
# Before any container is started: an engine without asset channels ends
# the run here, with what it lacks.
example=examples/lightning-regtest.ts
if [ "${LIGHTNING_REGTEST_DUAL_FUNDING:-0}" = 1 ] || [ "${LIGHTNING_REGTEST_ASSET_SPLICE:-0}" = 1 ] || [ "${LIGHTNING_REGTEST_ASSET_RECOVERY:-0}" = 1 ]; then
	example=examples/lightning-dual-funding-regtest.ts
fi
if [ "${LIGHTNING_REGTEST_ASSET_BREACH:-0}" = 1 ]; then
	example=examples/lightning-splice-breach.ts
fi
if [ "${LIGHTNING_REGTEST_ASSET_CLOSE:-0}" = 1 ]; then
	example=examples/lightning-asset-close-regtest.ts
fi
"${run[@]}" "$example" --check

up=1
"${compose[@]}" up -d --wait bitcoind electrs lnd
"${run[@]}" examples/run.ts --bootstrap
# The tapd image takes most of a run to compile. One built for the default
# project is reused under this project's name.
if docker image inspect ts-tap-regtest-tapd:latest > /dev/null 2>&1; then
	docker tag ts-tap-regtest-tapd:latest "$COMPOSE_PROJECT_NAME-tapd:latest"
	tapd_build=--no-build
else
	tapd_build=--build
fi
"${compose[@]}" up -d "$tapd_build" --wait tapd
"${compose[@]}" cp tapd:/root/.tapd/tls.cert "$scratch/tapd.cert"
export NODE_EXTRA_CA_CERTS="$scratch/tapd.cert"
"${run[@]}" "$example"
"${compose[@]}" down -v
up=
