#!/usr/bin/env bash
# A Beignet node and the upstream implementation, lnd and tapd in one
# process built at the pinned commit, carry Taproot Asset channels on
# Bitcoin regtest.
#
#   BEIGNET_ENGINE_TARBALL=/path/to/beignet-x.y.z.tgz npm run regtest:lightning:upstream
#
# NATIVE_INTEROP_REPAIR_UPSTREAM=1 runs against the peer with the patches of
# docker/native-interop/repairs applied, which advertises fixed HTLC
# outputs. NATIVE_INTEROP_PEER=litd runs against Lightning Terminal
# v0.17.11 as published, which checks macaroons. Each profile has a compose
# project and volumes of its own.
set -euo pipefail
cd "$(dirname "$0")/.."
compose=(docker compose -f docker/native-interop/compose.yml)
peer="${NATIVE_INTEROP_PEER:-tapd}"
case "$peer" in
	tapd | litd) ;;
	*)
		echo "NATIVE_INTEROP_PEER is tapd or litd, not $peer" >&2
		exit 2
		;;
esac
# lncli and tapcli as the peer lets them in.
lnd_auth=--no-macaroons
tapd_auth=--no-macaroons
if [ "$peer" = litd ]; then
	if [ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" = 1 ]; then
		echo "The repairs are to tapd-integrated, and litd is run as published" >&2
		exit 2
	fi
	export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-native-interop-litd}"
	compose+=(-f docker/native-interop/compose.litd.yml)
	lnd_auth=--macaroonpath=/data/lnd/data/chain/bitcoin/regtest/admin.macaroon
	tapd_auth=--macaroonpath=/data/tapd/data/regtest/admin.macaroon
elif [ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" = 1 ]; then
	export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-native-interop-repaired}"
	compose+=(-f docker/native-interop/compose.repaired.yml)
	export NATIVE_INTEROP_CSV_DELAY="${NATIVE_INTEROP_CSV_DELAY:-4}"
else
	export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-ts-tap-native-interop-upstream}"
fi
case "$COMPOSE_PROJECT_NAME" in
	docker | ts-tap-regtest | ts-tap-regtest-ln)
		echo "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME is not this run's to use" >&2
		exit 2
		;;
esac
export NATIVE_INTEROP_BITCOIN_PORT="${NATIVE_INTEROP_BITCOIN_PORT:-19443}"
export NATIVE_INTEROP_ELECTRUM_PORT="${NATIVE_INTEROP_ELECTRUM_PORT:-61401}"
export NATIVE_INTEROP_P2P_PORT="${NATIVE_INTEROP_P2P_PORT:-19735}"
export TAP_BITCOIND_PORT="$NATIVE_INTEROP_BITCOIN_PORT"
export TAP_ELECTRUM_PORT="$NATIVE_INTEROP_ELECTRUM_PORT"
export LND_P2P_HOST=127.0.0.1
export LND_P2P_PORT="$NATIVE_INTEROP_P2P_PORT"
scratch=
up=
finish() {
	status=$?
	[ -n "$scratch" ] && rm -rf "$scratch"
	if [ "$status" -ne 0 ] && [ -n "$up" ]; then
		echo "regtest:lightning:upstream failed. The stack is left running for inspection:" >&2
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
"${run[@]}" examples/lightning-upstream.ts --check

up=1
"${compose[@]}" up -d --wait bitcoind electrs
# lnd needs a chain with a fresh tip before it starts.
"${run[@]}" examples/lightning-upstream.ts --bootstrap
"${compose[@]}" up -d --build --wait integrated
field() {
	node -e 'let d="";process.stdin.on("data",(c)=>(d+=c)).on("end",()=>process.stdout.write(String(JSON.parse(d)[process.argv[1]])))' "$1"
}
lncli=("${compose[@]}" exec -T integrated lncli --lnddir=/data/lnd --network=regtest "$lnd_auth")
for proof_type in issuance transfer; do
	"${compose[@]}" exec -T integrated tapcli --network=regtest --rpcserver=127.0.0.1:10009 \
		--tlscertpath=/data/lnd/tls.cert "$tapd_auth" universe federation config global \
		--proof_type="$proof_type" --allow_insert=true --allow_export=true > /dev/null
done
LND_PUBKEY="$("${lncli[@]}" getinfo | field identity_pubkey)"
LND_FUNDING_ADDRESS="$("${lncli[@]}" newaddress p2wkh | field address)"
export LND_PUBKEY LND_FUNDING_ADDRESS
if [ "${NATIVE_INTEROP_REPAIR_UPSTREAM:-0}" = 1 ]; then
	# Fixed HTLC outputs take their fees from coins set aside for them. The
	# peer splits none of its own, so it is given sixteen small ones.
	LND_FEE_ADDRESSES=
	for _ in $(seq 16); do
		LND_FEE_ADDRESSES+=" $("${lncli[@]}" newaddress p2wkh | field address)"
	done
	export LND_FEE_ADDRESSES
fi
"${run[@]}" examples/lightning-upstream.ts
"${compose[@]}" down -v
up=
