FROM golang:1.27.3-alpine AS builder
RUN apk add --no-cache git make gcc musl-dev
ARG TAPD_COMMIT=0ab6c01c0885b7ffb850efd142b17a1eabe39439
RUN git clone https://github.com/lightninglabs/taproot-assets /src && cd /src && git checkout "$TAPD_COMMIT"
COPY tapd-mailbox-websocket.patch /tmp/tapd-mailbox-websocket.patch
RUN cd /src && git apply --check /tmp/tapd-mailbox-websocket.patch && git apply /tmp/tapd-mailbox-websocket.patch && make release-install
FROM alpine:3.22
RUN apk add --no-cache ca-certificates
COPY --from=builder /go/bin/tapd /usr/local/bin/tapd
COPY --from=builder /go/bin/tapcli /usr/local/bin/tapcli
ENTRYPOINT ["tapd"]
