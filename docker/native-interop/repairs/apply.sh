#!/bin/sh
set -eu
# Never modify the shared Go module cache or the default upstream checkout.
go mod download github.com/lightningnetwork/lnd
upstream_lnd_dir="$(go list -m -f '{{.Dir}}' github.com/lightningnetwork/lnd)"
cp -R "$upstream_lnd_dir" /src/native-interop-lnd
chmod -R u+w /src/native-interop-lnd
patch -p1 -d /src/native-interop-lnd < /repairs/lnd.patch
go mod edit -replace github.com/lightningnetwork/lnd=/src/native-interop-lnd
patch -p1 < /repairs/taproot-assets.patch
CGO_ENABLED=0 go test -tags="$RPC_TAGS" ./tapchannel -run '^TestNativeInteropCommitmentExclusionDelay$' -count=1
