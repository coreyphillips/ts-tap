#!/bin/sh
set -eu
# Never modify the shared Go module cache or the default upstream checkout.
go mod download github.com/lightningnetwork/lnd
upstream_lnd_dir="$(go list -m -f '{{.Dir}}' github.com/lightningnetwork/lnd)"
cp -R "$upstream_lnd_dir" /src/native-interop-lnd
chmod -R u+w /src/native-interop-lnd
patch -p1 -d /src/native-interop-lnd < /repairs/lnd.patch
patch -p1 -d /src/native-interop-lnd < /repairs/lnd-blinded.patch
go mod edit -replace github.com/lightningnetwork/lnd=/src/native-interop-lnd
patch -p1 < /repairs/taproot-assets.patch
CGO_ENABLED=0 go test -tags="$RPC_TAGS" ./tapchannel -run '^TestNativeInteropCommitmentExclusionDelay$' -count=1
CGO_ENABLED=0 go test -tags="$RPC_TAGS" \
    github.com/lightningnetwork/lnd/funding \
    github.com/lightningnetwork/lnd/lnwallet \
    github.com/lightningnetwork/lnd/channeldb \
    github.com/lightningnetwork/lnd/chanbackup \
    github.com/lightningnetwork/lnd/chanacceptor \
    github.com/lightningnetwork/lnd/contractcourt \
    github.com/lightningnetwork/lnd/sweep \
    github.com/lightningnetwork/lnd/lnrpc/invoicesrpc \
    github.com/lightningnetwork/lnd/lnrpc/routerrpc \
    -run '^TestNativeInterop' -count=1
