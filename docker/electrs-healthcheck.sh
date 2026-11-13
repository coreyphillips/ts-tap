#!/usr/bin/env bash
# Healthy once Electrum serves bitcoind's current tip. The image has bash but
# no curl or nc, so both requests go over bash's /dev/tcp.
set -euo pipefail

exec 3<>/dev/tcp/bitcoind/18443
body='{"jsonrpc":"1.0","id":"health","method":"getblockcount","params":[]}'
printf 'POST / HTTP/1.0\r\nHost: bitcoind\r\nAuthorization: Basic %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s' \
	"$(printf 'taptest:taptest' | base64)" "${#body}" "$body" >&3
tip=$(timeout 3 cat <&3 | grep -o '"result":[0-9]*' | cut -d: -f2)

exec 4<>/dev/tcp/127.0.0.1/60401
printf '{"id":1,"method":"blockchain.headers.subscribe","params":[]}\n' >&4
read -r -t 3 reply <&4
height=$(printf '%s' "$reply" | grep -o '"height":[0-9]*' | cut -d: -f2)

[ -n "$tip" ] && [ "$height" = "$tip" ]
