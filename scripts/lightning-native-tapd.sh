#!/usr/bin/env bash
set -euo pipefail

project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$project_root"

# The regular regtest stack stays running unchanged. This relay exposes its
# existing encrypted Lightning peer port on one temporary loopback-only port.
compose=(docker compose -f docker/compose.yml)
export LND_PUBKEY
LND_PUBKEY="$("${compose[@]}" exec -T lnd lncli --network=regtest getinfo | node -e 'let data="";process.stdin.on("data",chunk=>data+=chunk);process.stdin.on("end",()=>process.stdout.write(JSON.parse(data).identity_pubkey));')"
relay_name="ts-tap-native-interop-relay-$$"
interop_cert_dir=$(mktemp -d)
cleanup() {
	docker rm -f "$relay_name" >/dev/null 2>&1 || true
	rm -rf "$interop_cert_dir"
}
trap cleanup EXIT INT TERM
"${compose[@]}" cp tapd:/root/.tapd/tls.cert "$interop_cert_dir/tapd.cert"
docker run --rm -d --name "$relay_name" --label ts-tap.native-interop=true \
	--network ts-tap-regtest_default --publish 127.0.0.1::19735 \
	node:22-alpine node -e 'const net=require("net");net.createServer(client=>{const remote=net.connect(9735,"lnd");client.on("error",()=>remote.destroy());remote.on("error",()=>client.destroy());client.pipe(remote).pipe(client);}).listen(19735,"0.0.0.0",()=>console.log("ready"));' >/dev/null
for attempt in {1..30}; do
	if [[ "$(docker logs "$relay_name" 2>&1)" == *ready* ]]; then break; fi
	if [[ "$attempt" == 30 ]]; then printf '%s\n' 'Native interoperability relay failed to start' >&2; exit 1; fi
	sleep 0.1
done
binding="$(docker port "$relay_name" 19735/tcp)"
export LND_P2P_HOST=127.0.0.1
export LND_P2P_PORT="${binding##*:}"
npm run build:all
NODE_EXTRA_CA_CERTS="$interop_cert_dir/tapd.cert" TS_NODE_PROJECT=examples/tsconfig.json node -r ts-node/register examples/lightning-native-tapd.ts
