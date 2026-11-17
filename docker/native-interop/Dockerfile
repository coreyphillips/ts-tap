FROM golang:1.27.3-alpine@sha256:fa3d596898d9f126af7c01d14ee7597bab3f39cccf392ef36b69fe77cd681f18 AS builder
RUN apk add --no-cache git make gcc musl-dev patch
ARG TAPD_COMMIT=0ab6c01c0885b7ffb850efd142b17a1eabe39439
RUN git clone https://github.com/lightninglabs/taproot-assets /src && cd /src && git checkout "$TAPD_COMMIT"
WORKDIR /src
ARG RPC_TAGS="signrpc walletrpc chainrpc invoicesrpc routerrpc peersrpc verrpc watchtowerrpc wtclientrpc"
ARG REPAIR_UPSTREAM=0
COPY repairs /repairs
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    if [ "$REPAIR_UPSTREAM" = 1 ]; then sh /repairs/apply.sh; fi
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -mod=mod -trimpath -tags="$RPC_TAGS" -o /out/tapd-integrated ./cmd/tapd-integrated && \
    CGO_ENABLED=0 go build -mod=mod -trimpath -tags="$RPC_TAGS" -o /out/tapcli ./cmd/tapcli && \
    CGO_ENABLED=0 go build -mod=mod -trimpath -tags="$RPC_TAGS" -o /out/lncli github.com/lightningnetwork/lnd/cmd/lncli
COPY client.go /src/native-interop-client/main.go
COPY proof-check.go /src/native-proof-check/main.go
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 go build -mod=mod -trimpath -o /out/native-interop-client ./native-interop-client && \
    CGO_ENABLED=0 go build -mod=mod -trimpath -o /out/native-proof-check ./native-proof-check
FROM alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f
RUN apk add --no-cache ca-certificates
COPY --from=builder /out/ /usr/local/bin/
COPY entrypoint.sh /usr/local/bin/native-interop-entrypoint
ENTRYPOINT ["native-interop-entrypoint"]
