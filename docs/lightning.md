# Native Lightning integration

The target is native Taproot Asset channels in Beignet. Beignet owns the
Lightning peer connections, Bitcoin channel state, keys and persistence.
ts-tap supplies asset proofs, virtual transactions, commitments and RFQ.
An external tapd/lnd process is used as an interoperability peer in tests.

This branch begins that integration. It does not yet open asset channels,
send asset payments or recover assets from a closed Lightning channel.
These operations must remain unavailable until the complete channel lifecycle
below is implemented and tested.

## Implemented

| Component | Behavior | Evidence |
| --- | --- | --- |
| `rfq` | V1 request, accept and reject codecs; asset ID/group selectors; bounds; exact amounts; quote IDs/SCID aliases | Unmodified pinned upstream fixtures and malformed-input tests |
| RFQ math | Asset units/BTC rates and millisatoshi conversions using `bigint`, including upstream truncation | Go comparison fixtures, overflow and scale bounds |
| `QuoteSession` | Binds a response to an authenticated peer and request ID; checks expiry, direction, rates, fill limits and fill-or-kill policy | Accept/reject and invalid-response tests |
| `lightning.RfqClient` | Concurrent quote requests, timeouts, cancellation, bounded pending state and replay history | Peer isolation, replay, expiry, shutdown and transport-failure tests |
| Asset HTLC records | Types 65536, 65538 and 65540; exact uint64 balances, RFQ IDs and candidates | Pinned Go bytes, count/size/overflow checks and extension preservation |
| Channel allocations | Incoming, outgoing and second-level HTLC roles; CSV/CLTV metadata; auxiliary leaves, P2TR scripts and output matching | Fifteen Go script/tree cases and virtual signing/VM validation |
| Beignet transport | Raw custom message registration, sending and authenticated reception on the companion branch | Real Noise connections, built-in protocol isolation, overlapping registrations and recovery gates |

The protocol pin remains
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`. The companion Beignet branch is
[`feature/taproot-assets-lightning`](https://github.com/coreyphillips/beignet/tree/feature/taproot-assets-lightning),
with initial transport commit
[`53caf0a6`](https://github.com/coreyphillips/beignet/commit/53caf0a6a1b7199eee55415673293d9e09e8147e).
Its base is `5a384a550e3c94859911cbd31ce0197aaed8f1c0`, Beignet 0.36.1.
The regular workspace dependency stays at 0.36.1 for the onchain adapter.

## Use the native RFQ transport

Build the companion Beignet checkout and instantiate its `LightningNode` using
the host application's usual keys, networking and storage. Connect the desired
peer before requesting a quote. The host supplies cryptographically random
bytes for each new quote ID.

```ts
import { lightning, rfq } from 'ts-tap';
import { BeignetRfqTransport } from '@ts-tap/beignet';

// node is a LightningNode from the companion Beignet branch.
const transport = new BeignetRfqTransport(node);
const quotes = new lightning.RfqClient(transport);
try {
	const quote = await quotes.requestQuote(peerPublicKey, {
		version: 1,
		id: rfq.generateQuoteId(randomBytes),
		transferType: rfq.TransferType.ReceivePayment,
		expiry: BigInt(Math.floor(Date.now() / 1000)) + 60n,
		inAsset: { assetId },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 100n
	});
	// Inspect quote.kind and the validated terms. This does not send a payment.
} finally {
	quotes.close();
	transport.close();
}
```

Unmodified Beignet 0.36.1 fails at construction with
`ERR_LIGHTNING_UNSUPPORTED_HOST`. Its `sendCustomMessage` API uses Beignet's
own envelope, so it cannot carry TAP RFQ message types. The companion API
registers and transports 52884, 52885 and 52886 directly. It does not enable
or advertise asset channel support.

Each client defaults to 64 pending requests and 4096 remembered peer/ID pairs.
Completed, cancelled and failed request IDs remain reserved until their
requested expiry, preventing old responses from pricing a different request.
When the history is full, new requests fail until entries expire. Both limits
are configurable and bounded. Use fresh quote IDs after process restarts:
this in-memory client does not replace a durable quote store. A cancelled
request may still produce a peer response. Close clients before closing their
shared transport.

The pinned accept signature is a reserved 64-byte field. Upstream does not
sign or verify it; authentication comes from the Lightning connection.
Accepted terms must be persisted and checked against channel liquidity by the
future channel integration before any HTLC is offered.

The fixed-point codec preserves the full uint8 scale field. Live rates and
conversion arithmetic currently reject scales above 18 because the pinned
Go implementation casts powers of ten through int64. Sell requests put their
minimum payment amount, in millisatoshis, in the wire field `minOutAsset`.
The API documents this upstream naming quirk. No floating-point amounts are
used.

HTLC metadata belongs in `update_add_htlc` custom records. Final-hop keysend
onion records are a separate mechanism. The codec bounds records to 65535
bytes; the eventual Beignet HTLC encoder must also enforce the smaller budget
left after the message's fixed fields. Sum overflow is rejected. Unknown
custom records are preserved. The development-only upstream no-op HTLC mode
is not implemented.

## Run the interoperability smoke test

Start the ordinary stack with `npm run regtest`. In a separate Beignet checkout,
check out the companion branch, install its dependencies and run `npm run build`.
Then, from ts-tap:

```sh
BEIGNET_NATIVE_ROOT=/absolute/path/to/beignet npm run regtest:lightning-rfq
```

The driver starts a temporary loopback TCP relay to the stack's existing lnd
peer port. A fresh native Beignet node establishes a Noise connection and
sends a valid RFQ request to tapd. The default stack has no price oracle, so
the test asserts tapd's exact `PriceOracleUnavailable` rejection and its
message. It closes the node and removes the relay. It neither changes the
running stack's configuration nor opens a channel or broadcasts a transaction.

This smoke test proves native RFQ transport interoperability. It does not
prove successful pricing, payment settlement or asset channel interoperability.

## Remaining work and completion criteria

The current Beignet channel implementation constructs Bitcoin-only funding
roots, commitment outputs and second-level HTLC transactions. Its channel
state and close/sweep paths need coordinated extensions. Adding custom records
alone would leave assets unprotected when channels update or close.

1. **Channel wire and funding.** Port `tapchannelmsg` funding messages and
   bounded proof chunking. Preserve asset HTLC records and auxiliary signatures
   through Beignet's message codecs. Negotiate the asset channel capabilities,
   verify funding input provenance/ownership, isolate fee coins and include the
   asset commitment in the funding Taproot root and MuSig2 signatures.
2. **Commitment state and signing.** Inject auxiliary leaves for local, remote,
   HTLC and second-level outputs. Keep BTC millisatoshis and asset amounts
   separate. Build, sign and VM-check virtual packets for both commitment views,
   validate peer signatures, and persist proofs, balances, nonces and update
   records atomically with Beignet's commitment/revocation transitions.
3. **Payments, invoices and liquidity.** Add durable RFQ storage, quote policies,
   selection and traffic shaping. Implement native asset invoice creation,
   payment submission, invoice validation, settlement, failures/timeouts and
   multipart accounting, with asset ID/group and amount/rate bounds at every
   boundary. Derive public balances from durable channel state.
4. **Close and recovery.** Support cooperative and unilateral close, HTLC
   success/timeout claims, revoked commitments, fee bumping, reorgs and restart.
   Produce valid asset proof suffixes for every exit path and import recovered
   outputs into the existing onchain freighter. Backups must include the asset
   state and provenance needed to recover those outputs.
5. **End-to-end acceptance.** Open a native Beignet asset channel with tapd,
   pay and receive in both directions, exercise grouping/reissuance tranches,
   and verify resulting balances and proofs. Restart at each funding/payment/
   revocation/close boundary and prove there is no duplicate spend, reuse of a
   signing nonce or loss of enforceable asset state. Test cooperative close,
   force close, HTLC claims and breach recovery against the pinned peer.

Feature completeness means all five items pass with native Beignet channels,
alongside the existing onchain regression suite. The mainnet restriction and
independent review requirement remain in place.

## Fixture provenance

The generators under `scripts/rfq-check` and `scripts/channel-allocation-check`
run inside the pinned upstream module using Go 1.27.3. RFQ wire fixtures are
copied without modification from upstream's `rfqmsg/testdata/compat/v0.8` and
their SHA-256 hashes are checked in tests. Generated reference outputs live in
`tests/fixtures/rfq/math-go.json`, `tests/fixtures/lightning-htlc-go.json` and
`tests/fixtures/channel-allocation-go.json`. Existing onchain vectors are
unchanged.
