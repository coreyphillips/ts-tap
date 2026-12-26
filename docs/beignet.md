# Using Taproot Assets with Beignet

The private workspace package `@ts-tap/beignet` accepts Beignet
`>=0.45.1 <0.48.0` and uses the public APIs of `ts-tap`. CI builds and
tests the adapter on 0.45.1, the minimum supported version. On Node 24 it
also runs the adapter tests on 0.47.1 to exercise the newer Lightning
features. The tests have also passed on 0.46.0 and 0.47.0.

Private keys remain in Beignet's process, behind the adapter's signer.
The core library's `src/` imports no Node built-ins, and the adapter loads
none beyond those Beignet's own entry point loads. It never touches the wallet's
staged send, so a send the user is composing survives a mint or transfer.

## Run the examples

Install a supported Node version and Docker with Compose, then run:

```sh
npm ci
npm run regtest
```

The command builds both packages, starts the isolated `ts-tap-regtest`
Compose project, funds regtest wallets, runs the Go URI comparison, and
executes the examples and interoperability assertions. The stack builds
tapd from `0ab6c01c0885b7ffb850efd142b17a1eabe39439`, the exact vector pin.
It uses Bitcoin Core 31.0, Electrs 0.10.10 and lnd v0.20.0-beta.

Asset channels have a run of their own, between two Beignet nodes:

```sh
BEIGNET_ENGINE_TARBALL=/path/to/beignet-x.y.z.tgz npm run regtest:lightning
```

It mints, opens a channel through the host object of
`@ts-tap/beignet/lightning`, pays in both directions, restarts both nodes
in the middle, closes cooperatively, force closes a second channel with an
HTLC in flight, has tapd verify the proof of every unit after each close,
punishes a revoked commitment on a third channel, force closes a fourth
whose HTLC in flight the payee claims on chain by the preimage, and
punishes a revoked commitment that has an HTLC output, the HTLC output
included, and checks that this output was taken by the revocation key
within a few blocks. After the force close of the second channel it sends
the swept units on and checks that the Bitcoin of the swept outputs is
back in the Bitcoin wallets. A fifth channel, opened with little Bitcoin
on the peer's side, is paid over until that side has none left to carry a
payment, which is refused for that, and one payment the other way makes it
possible again. A last one is force closed by the payee with two HTLCs in
flight, one it claims through its second-level transaction and one the
payer takes back after its expiry; at its end each node's Bitcoin wallet
can spend what it could with the channel open, less the coins of its fee
pool and the fees paid, with nothing else holding a coin back
(`examples/lightning-regtest.ts`). The engine is the tarball named in
`BEIGNET_ENGINE_TARBALL`, installed into a scratch directory and never
into the repository; without the variable the installed engine is used,
and the run stops at the capability check, before any container starts,
when that engine has no asset channels. The stack runs under the Compose
project `ts-tap-regtest-ln` with ports of its own (`TAP_BITCOIND_PORT`
18743, `TAP_ELECTRUM_PORT` 60701, `TAPD_REST_PORT` 18389, `TAPD_RPC_PORT`
10329), reuses a tapd image built for the default project, and removes its
volumes when the run passes.

tapd has a WebSocket routing defect, at the pinned commit and on upstream
`main`. Its REST proxy is not told that mailbox receipt is bidirectional, so
it closes the request after the initial message, before the client can
answer the authentication challenge. The image applies
[`tapd-mailbox-websocket.patch`](../docker/tapd-mailbox-websocket.patch)
to register that one streaming route. It does not change asset rules,
cryptography, RPC messages or proof encodings. V2 interop evidence therefore
uses the pinned protocol with this explicit transport fix.

Receiving to a V2 address does not work through a courier running stock
tapd. There, receipt fails with `ERR_MAILBOX_NOT_BIDIRECTIONAL`: the stream
closed before authentication without a server error. A dropped connection
can cause it once, but against stock tapd every retry fails the same way. The fix has not been proposed upstream yet, and
there is no transport that avoids the proxy. Both are tracked in
[#46](https://github.com/coreyphillips/ts-tap/issues/46).

Only loopback ports are published: Bitcoin RPC 18443, Electrum 60401,
tapd REST 18089 and tapd gRPC 10029. `TAP_BITCOIND_PORT`,
`TAP_ELECTRUM_PORT`, `TAPD_REST_PORT` and `TAPD_RPC_PORT` override them, for
the stack and the examples alike. With a different `COMPOSE_PROJECT_NAME` as
well, a second stack runs beside the first. The script trusts the test server's
own TLS certificate through `NODE_EXTRA_CA_CERTS`. No global TLS check is
disabled. Credentials in the Compose file are only for this local regtest.

The examples in [`run.ts`](../examples/run.ts) assert:

1. A normal mint with JSON metadata and decimal display, a collectible,
   balances, and tapd verification of the minted proof.
2. A new asset group and reissuance into that group.
3. An address created by wallet A, a send from B, and verified receipt by A.
4. A partial transfer with change, then a second transfer spending that change.
5. A burn that reduces the spendable balance and produces valid proofs.
6. Proof export and verified import into a fresh wallet instance.
7. A separate process that broadcasts a mint and a send and exits, then
   completing both from its SQLite stores reopened in the main process.

[`interop.cjs`](../examples/interop.cjs) checks interoperability with the
stack's tapd. CI runs this stack nightly and on pull requests that change
`src/`, the adapter, the examples or the regtest stack. All examples import
the public packages and are independent of the unit-test fixtures. A failed assertion produces a nonzero exit code.
The seven scenarios use a P2PKH wallet and a wrapped SegWit wallet, so signed
fee inputs also exercise changes to the transaction ID. The interoperability
wallet uses native SegWit. Adapter tests additionally cover P2TR fee inputs
and change.

`npm run regtest:stop` stops only this Compose project and preserves its
volumes. A later run reuses the chain. Use fresh temporary seeds for examples;
do not put a real wallet seed into the regtest scripts.

## Construct an adapter

```ts
import { asset } from 'ts-tap';
import { createBeignetAdapter } from '@ts-tap/beignet';

// The host's durable FreighterStores and KeyIndexStore for this wallet and
// network. See "Persistence and restart".
const { stores, keyIndexes } = await openTapStores(wallet);
const tap = createBeignetAdapter(wallet, { stores, keyIndexes });

await tap.minter.queue({
	name: 'App credits',
	type: asset.AssetType.Normal,
	amount: 1000n
});
const pending = await tap.minter.finalize({ feeRate: 1 });
await tap.minter.waitForConfirmation(pending.batchId);
```

The `wallet` is a connected, funded Beignet `Wallet`. On regtest, a miner
must produce a block between broadcasting and waiting for confirmation.
Amounts are `bigint` in base asset units, not floating-point decimal amounts.

`stores` and `keyIndexes` travel together. Parcel and batch ids are derived
keys, so a counter that starts again at zero over old stores would repeat
them. The adapter therefore throws `ERR_BEIGNET_KEY` when `stores` is given
without `keyIndexes`. If a counter goes backwards anyway, the freighter and
minter refuse with `ERR_TAPFREIGHTER_KEY_REUSED` or `ERR_TAPGARDEN_KEY_REUSED`
instead of replacing the stored parcel, batch or address.

`createBeignetAdapter(wallet)` with no options, like
`tapfreighter.memoryFreighterStores()` with `MemoryKeyIndexStore`, keeps
everything in memory. Use it only for tests and throwaway wallets: after a
restart it has forgotten its assets and reuses keys.

### Networks

The adapter reads `wallet.network` and gives the minter and the freighter
their `network` from it. The address prefix (`hrp`), the activation height
and the default confirmation depth all follow that network. `tap.network`
is the one it chose.

| `wallet.network` | `tapNetwork` option | `network`  | `hrp`   | Activation height |
| ---------------- | ------------------- | ---------- | ------- | ----------------- |
| `bitcoin`        | not needed          | `mainnet`  | `tapbc` | 971,750           |
| `testnet`        | `testnet3`          | `testnet3` | `taptb` | 5,183,000         |
| `testnet`        | `testnet4`          | `testnet4` | `taptb` | 157,000           |
| `signet`         | not needed          | `signet`   | `taptb` | 326,200           |
| `regtest`        | not needed          | `regtest`  | `taprt` | none              |

Beignet has a single `testnet`, which is testnet3 or testnet4 depending on
the Electrum server the wallet is pointed at. The two have different
activation heights, and a wallet on the wrong one accepts transfer proofs
that tapd rejects. The adapter does not guess: with a `testnet` wallet,
`createBeignetAdapter` throws `ERR_BEIGNET_NETWORK` unless `tapNetwork` says
which. On any other wallet `tapNetwork` may be left out, and it throws the
same code if it names a network the wallet is not on.

The activation height is where tapd's stricter transfer proof rules start
(`proof.ACTIVATION_HEIGHTS`). Regtest has none, so the rules are off there.
The `activationHeight` option overrides the network's height for both the
minter and the freighter. It is for a chain whose height is not in that
table, such as a regtest chain that should apply the rules, and does not
replace `tapNetwork`.

A host that builds `Minter` and `Freighter` itself must give each a
`network`: one of `mainnet`, `testnet3`, `testnet4`, `signet`, `regtest` or
`simnet`. Both constructors throw `ERR_TAPGARDEN_UNKNOWN_NETWORK` for a
missing or unknown one. The freighter's `hrp` option overrides the prefix.

For transfers, configure `courier(uri)` and optionally `proofPublisher`.
[`connectAdapter`](../examples/helpers.ts) is a complete runnable example:
it supplies `UniverseRpcCourier`, injected `fetch`, a WebSocket mailbox
transport and Beignet's cryptography.

### Courier endpoints: gRPC versus REST

The courier URI in an address, such as `universerpc://universe.example:10029`,
names tapd's gRPC listener (`--rpclisten`). `UniverseRpcCourier` speaks REST,
which tapd serves on a separate listener (`--restlisten`, 8089 by default).
tapd does not serve both on one port, and the address does not say where its
REST listener is. The application has to supply that mapping.

Give `UniverseRpcCourier` either a fixed `endpoint` or a `resolveEndpoint`
function. The resolver receives the URI and its host and port, so the
`universerpc` and `authmailbox+universerpc` URIs of one server can share an
entry. `endpoint` wins if both are set.

```ts
const restEndpoints = new Map([
	['universe.example:10029', 'https://universe.example:8089']
]);
const tap = createBeignetAdapter(wallet, {
	stores,
	keyIndexes,
	courier: (uri) =>
		new courier.UniverseRpcCourier(uri, {
			fetch,
			resolveEndpoint: (_uri, host) => restEndpoints.get(host)
		})
});
```

Without either option, or when the resolver returns `undefined`, the
constructor throws `ERR_COURIER_ENDPOINT`. The library never sends REST to the
URI's own host and port unless the application maps it there. The freighter
builds every address's courier before it stores a send. It builds them again
whenever it advances a stored send whose transaction it has not sent, so
`resume()` after a configuration change checks the new mapping. A send to an
unmapped courier fails up front with that code instead of after the anchor
confirms, when the assets have already moved. A mapping is not checked
for reachability; an endpoint that is wrong or down still fails at delivery,
where the parcel keeps retrying. The local Docker mapping in the helper is
only for the example.

```ts
const recipient = await receiver.freighter.createAddress({
	genesis,
	amount: 250n,
	version: 1,
	proofCourierAddr: 'universerpc://tapd:10029'
});
const parcel = await sender.freighter.send({
	addresses: [recipient],
	feeRate: 1
});
// After the anchor confirms:
await sender.freighter.waitForConfirmation(parcel.id);
await receiver.freighter.receive(recipient);
```

### Receiving an asset the wallet has never held

An address commits to the asset's whole genesis, not only to its ID, so
`createAddress` needs more than a wallet is usually told. `lookupAsset`
turns an asset ID or a group key into what `createAddress` takes:

```ts
const known = await tap.freighter.lookupAsset({
	assetId: Buffer.from(assetIdHex, 'hex'), // or { groupKey }
	proofCourierAddr: 'universerpc://tapd:10029'
});
const recipient = await tap.freighter.createAddress({
	genesis: known.genesis,
	groupKey: known.groupKey,
	amount: 250n,
	proofCourierAddr: 'universerpc://tapd:10029'
});
```

The wallet's own proofs are read first, so an asset it already holds needs
no network and no `proofCourierAddr`. Otherwise the universe is asked for
the asset's issuance proof, as tapd does when `tapcli addrs new` names an
asset it does not know. The proof is verified in full before the call
returns: its block header against the wallet's own chain source, its merkle
and commitment proofs, and the genesis, metadata and group key it reveals.
A universe can withhold an asset, but it cannot describe one that was never
issued, rename one or move its decimal point.

The result also carries what a wallet shows: `name` (the genesis tag),
`type`, `groupKey`, `meta`, `decimalDisplay`, the units `issued` and where.
`decimalDisplay` is `proof.displayDecimals(meta)`: the record tapd writes,
else the `decimal_display` field of JSON metadata, else 0. It never throws,
and gives 0 for a value outside 0 to 12. `proof.metaJson(meta)` returns
JSON metadata as an object. Fields other than `decimal_display`, such as a
`ticker` or `description`, are the issuer's own convention. The asset ID
commits to them, but nothing checks what they say, so show them as the
issuer's claims.

A group key looks up the issuance that created the group. That is enough
for a V2 address, which names only the group. A V0 or V1 address names one
asset, so look that asset up by its ID.

Each universe request of a lookup is made once. The delivery backoff of
`retry` does not apply, because someone is waiting for the answer: a
failure is thrown at once. `ERR_COURIER_PROOF_NOT_FOUND` means the universe
does not list the asset. An issuance that is in a universe but not yet
mined, or whose block the wallet's chain source has not seen, fails
verification, so look it up again later. Nothing is stored by a lookup;
keep the result if the application wants to show the asset again offline.

V0/V1 receipt watches the predicted script. V2 receipt uses the authenticated
mailbox to discover the anchor and per-asset script key. Use an
`authmailbox+universerpc` courier and the mailbox configuration in the helper
for V2. That courier must run the patched tapd described in
[Run the examples](#run-the-examples). `hashmail` delivery is intentionally unsupported and fails with a
stable `TapError` code. A decodable address is not evidence that its courier
can be used.

## Fees

Every `feeRate` in ts-tap and the adapter is in sat/vB. tapd's RPC
`fee_rate` fields are in sat/kw, where 1 sat/vB is 250 sat/kw, so divide a
rate taken from tapd code by 250. `finalize` throws
`ERR_TAPGARDEN_INVALID_FEE_RATE` for a rate that is not finite and above
zero, and leaves the batch pending. `send` and `burn` throw
`ERR_TAPFREIGHTER_INVALID_REQUEST` for the same rates.

The adapter funds a padded temporary output and returns the excess to change
before signing. That skips Beignet's own check that a fee is at most half
the amount sent, so the adapter applies two limits of its own. Set them in
the `createBeignetAdapter` options or the `BeignetWallet` constructor.

| Option       | Default     | Refuses                                     |
| ------------ | ----------- | ------------------------------------------- |
| `maxFeeRate` | 250 sat/vB  | A requested fee rate above it               |
| `maxFee`     | 500,000 sat | A funded transaction whose fee is above it  |

The default rate limit is below tapd's 253 sat/kw floor, so any rate tapd
would accept in sat/kw is refused rather than paid as sat/vB. Raise it if
the host must pay more in a fee spike. The adapter throws `ERR_BEIGNET_FEE`
for either limit, and for a rate that is not finite and above zero. It does
so before signing, and a refused attempt holds no fee inputs.

A send the adapter refuses is cancelled, as any send that fails before
broadcast is. A refused mint stays frozen with the rate it was given. Cancel
it and queue its seedlings again, or raise the limit and call `resume`.

### A ceiling for one transaction

`finalize`, `freeze`, `send`, `burn`, `consolidate` and their `queue` forms
take `maxFee`, a bigint of sats: the most that one anchor transaction may
pay. It is stored with the batch or parcel, so funding again after a restart
keeps to it. The adapter checks it before it reserves a coin, and the flow
checks the fee the wallet reports before the transaction is signed. Either
throws `ERR_WALLET_FEE_ABOVE_LIMIT`, as does a wallet that reports no fee
for a transaction with a ceiling. `send` and `burn` cancel the parcel, and a
mint stays frozen until it is cancelled, as above. The adapter's own
`maxFee` limit still applies, so the lower of the two decides.

### Showing the fee before paying it

A flow can stop after funding, so a host can show its user the exact fee
and let them back out.

```ts
// A mint: funded, nothing signed.
const { batchId } = await tap.minter.queue(seedling);
await tap.minter.freeze({ feeRate, maxFee });
const batch = await tap.minter.advance(batchId, tapgarden.BatchState.Committed);
const { fee, vsize } = tapgarden.batchFee(batch)!;
// Then either:
await tap.minter.advance(batchId, tapgarden.BatchState.Broadcast);
await tap.minter.cancel(batchId); // releases the fee inputs

// A send or burn: funded and signed, not broadcast.
const { id } = await tap.freighter.queueSend({ addresses, feeRate, maxFee });
const parcel = await tap.freighter.advance(
  id,
  tapfreighter.SendState.StorePreBroadcast
);
const paid = tapfreighter.parcelFee(parcel)!;
// Then either:
await tap.freighter.advance(id, tapfreighter.SendState.WaitTxConf);
await tap.freighter.cancel(id); // releases the assets and the fee inputs
```

`fee` is exact: what the inputs hold beyond the outputs. `vsize` is exact
once `signed` is true, which a send prepared this way is. A mint is signed
and broadcast in one stage, so its `vsize` at Committed is the adapter's
estimate, which counts each ECDSA signature at its longest and is at most a
vbyte per fee input above the signed size.

`resume()` carries every unfinished batch and parcel to the end, including
one held like this, so it would broadcast a transaction the user has not
agreed to. A host that prepares transactions ahead of a decision keeps the
IDs the user confirmed and calls `resume({ ids })` with those, or passes a
`filter`. A batch still pending is never resumed, because it has no fee
rate until it is frozen.

## Interface mapping

| Core capability                | Beignet implementation                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `KeyRing`, `AssetSigner`       | BIP32 derivation and Schnorr signing through `BeignetKeys`                                           |
| `WalletAnchor`                 | Coin selection and `createUnsignedPsbt` from explicit data, anchor-script replacement, signing       |
| `TransferWallet`               | Preserve asset inputs and outputs, add Beignet fee inputs/change, sign the committed Taproot root    |
| `ChainBridge`, `TransferChain` | Electrum transaction history, unspent anchors, block headers, merkle proofs and confirmation polling |
| Anchor protection              | Anchors are outside Beignet's address scan; a tagged freeze covers one it does list; see below       |
| Mailbox signer and ECDH        | Host key lookup, raw challenge signatures and ECDH within the adapter                                |
| ECIES AEAD                     | `@noble/ciphers` ChaCha20-Poly1305, loaded on first use, with the core HChaCha20 derivation          |
| Storage                        | Explicit async stores supplied by the host, with in-memory defaults                                  |

The adapter can fund foreign-anchor templates and sign their Taproot tweaks
using existing public Beignet and bitcoinjs APIs. It therefore does not need
an upstream Beignet release or patch for these operations. Adapter tests
exercise real Beignet Wallet instances, including rejection of forged
previous-output values. They also add an anchor to the wallet's UTXO list
by hand and check that ordinary coin selection skips it once frozen.

### Asset anchors and the BTC balance

Asset anchors pay to keys on the TAP derivation path below. Beignet's address
scan does not cover that path, so the wallet does not list anchors as UTXOs.
That is what keeps ordinary Beignet sends from spending them; the freeze
only applies to an anchor that does appear in the wallet's UTXO list. The
same gap means the bitcoin held in anchors, 1,000 sats per mint output by
default, is missing from the wallet's BTC balance. `tap.tapLockedSats()`
returns that total, read from the stored proofs, so a wallet can show it
beside the BTC balance. It counts only anchors holding a live asset. An
anchor left holding just a tombstone or a burn after a full send or burn
still holds wallet bitcoin, but is not counted. `tap.tapAnchorValues()`
gives the same anchor by anchor: a map from each anchor's outpoint
(`txid:index`, as `freighter.listUtxos()` names it) to the sats it holds,
and `tapLockedSats()` is its sum. An anchor holds what its output pays,
which is more than 1,000 sats where the output also carries the wallet's
Bitcoin, as the sweep of a channel closed by force does.

Three chain calls work around Beignet behaviour first met in 0.36.1, pass
the adapter's tests unchanged on 0.45.1 and 0.46.0, and are marked in
`packages/beignet/src/chain.ts`: the tip height comes from
`subscribeToHeader()`, which registers a header subscription; script hash
queries pass placeholder address rows; and the merkle response is accepted in
both its declared shape and the `{ error, data }` envelope Electrum returns.

## Chain trust

`BeignetChain` gets the chain from the wallet's Electrum server. It checks
each anchor's merkle path against the block header, and compares a proof's
header with the header the server returns at that height. It does not
check proof of work or that headers link to each other. The server is
therefore trusted for:

- which block is on the best chain at each height, and the tip height;
- whether an anchor output is still unspent;
- confirmations, and relaying broadcast transactions.

A dishonest server can delay or hide confirmations, report an anchor as
spent so that it leaves the balance until `reconcile()` sees it unspent, and,
together with a sender, make the wallet accept a proof anchored in a
fabricated header. Connect to a server you run or trust. Header checks are
tracked in [#61](https://github.com/coreyphillips/ts-tap/issues/61).

A flow waits for `minConfirmations` (1 on regtest, 6 elsewhere) before
proofs are built, stored, published and delivered, and a receive waits for
the same depth before it imports. Call `minter.repairProofs()` and
`freighter.repairProofs()` on each new block: any proof less than
`reorgSafeDepth` (6) deep whose block was replaced is moved to the block
holding the same transaction now, verified, stored, and published or
delivered again. `freighter.repairProof(locator)` and
`minter.repairBatch(id)` check one file or batch at any depth, for a host
that was offline during a reorg. A transaction that does not confirm again
is not handled.

An asset channel's funding keeps copies of its inputs' proofs with its
flow, on both sides, where the repair does not look. When the funding
confirms, an input whose block was replaced is moved to the block that
holds it now, in those copies and in the proof store, so the channel
confirms; an input whose transaction is in no block fails the confirmation
with `ERR_TAPGARDEN_ANCHOR_LEFT_CHAIN` and nothing is stored. An open
passes over an input whose block was replaced until the repair moves it.

## Key paths and recovery

TAP keys use `m/2121017'/coin_type'/account'/family'/0/index`, with family 212 for the
asset keys. The separate hardened purpose avoids Beignet Lightning's
`m/1017'` namespace without reserving or changing a Lightning channel index.
The virtual packet carries the protocol's logical family/index descriptor;
the adapter maps that descriptor to its own physical derivation path.

A seed alone recovers nothing asset-related. The proofs that make an output
an asset exist only off chain, and nothing scans the TAP key path to find
anchors again. The path is this adapter's own: tapd and lnd derive asset
keys under `m/1017'`, so a seed restored into either does not find these
keys, and a tapd seed restored here does not find tapd's.

There is no backup or restore API yet
([#49](https://github.com/coreyphillips/ts-tap/issues/49)). Until there is,
the host must copy the key index counters, every store record and every
proof file, and restore them together with the seed. Do not restore an old
key-index counter over a newer wallet. `reserveNext` must be atomic and
durable before it returns. Use the same `KeyIndexStore` when rebuilding an
adapter.

## Persistence and restart

A store is correct when it passes `store.runStoreConformance`. That suite,
not the prose below, defines the contract. [stores.md](stores.md) shows how
to run it against your own store, and describes the reference durable store
`store.keyValueStores`, its key layout and what it writes atomically. Wallet
B in the examples keeps its stores in a SQLite file, and example 7 completes
a mint and a send that another process broadcast before it exited.

Records contain JSON-safe strings and numbers, with byte fields encoded as
hex and asset amounts as decimal strings. Proof files are binary. Store each
record atomically. Asset and proof identities include the anchor outpoint,
so multiple receipts at one reusable script key cannot overwrite each other.
Asset upserts must preserve existing spent state and retain an existing
reservation while the asset remains unspent, even when a receipt is replayed.
Implement the asset store's `reserveAssets` as one atomic compare-and-set over
all expected records. Reject spent or watch-only assets and reservations
owned by another parcel. A per-record loop is not an atomic reservation.
Implement `releaseAssets(parcelId)` atomically as well. It clears the
reservation on every record that parcel holds, and it is the only call that
may clear the reservation of an unspent record.

Index what the filters of `listAssets`, `listParcels` and `listReceives`
match on, and implement `getAsset`: a send then reads only the records of the
assets it moves and the parcels still in flight. A store that ignores a
filter stays correct, because callers filter again, but every send then reads
every record. `getAsset` is optional until the next breaking release.

A send drops its packets, funding and input copies when it completes, and
its proof files once its block is buried (the proof store keeps them).
`freighter.pruneCompleted()` drops the files of every completed send without
waiting, and slims sends stored before this behaviour. It reads every parcel,
so run it as maintenance, not per send.

The minter and freighter run every step that reads a batch or parcel and
writes it back, and the freighter's coin selection, under a lock. By
default that lock lives in the process and is shared by every `Minter` and
`Freighter` given the same `stores` object. Two adapters built over one
`stores` object therefore exclude each other, and that is all the default
enforces.

Two store objects over one database, or two processes over it, each get
their own lock. Both can then fund the same batch or select the same coins.
A host in that position passes `lock` to `createBeignetAdapter`, or to each
`Minter` and `Freighter`, with one that covers every writer, such as a
database advisory lock. It is called as `lock(scope, fn)`. Calls with the
same scope must run one at a time. Calls with different scopes must not wait
on each other, because a call holding one scope may take another. The
stores do not compare and set batch or parcel state, so a writer that
bypasses the lock is not detected
([#42](https://github.com/coreyphillips/ts-tap/issues/42)). The lock does
not cover `keyIndexes.reserveNext`, so the counter must be atomic in the
database itself. `store.keyValueStores` makes it atomic only within one
backend object.

A signed anchor is stored before broadcast. Retrying after a network failure
rebroadcasts the same transaction rather than funding another one. A wait
for confirmation started by `resume` or a later `waitForConfirmation` call
broadcasts it again first, in case it left the mempool. Proof delivery
occurs after confirmation and can be retried independently of the Bitcoin
transaction.

Every output proof of a send, and every minting proof of a batch, is built
and verified before its transaction is broadcast. Proofs that cannot be
built, such as when the funded template describes a P2TR output with the
wrong internal key, fail the send or mint while it can still be cancelled.

A `send` or `burn` that fails before broadcast is cancelled before the error
reaches the caller. Its asset reservation and fee inputs are released, and
`resume` never sends it, so sending again cannot pay twice. A failure at or
after broadcast keeps the parcel, because its transaction may already be on
the network. Call `resume` or `waitForConfirmation` for it once its
dependencies are back.

A parcel driven with `queueSend` and `advance`, or one interrupted by a
process exit, stays queued whatever stage it stopped at. `resume` finishes
it, and `cancel(id)` abandons it instead, as long as it has not reached the
`Broadcast` stage. A cancelled parcel keeps its record with the `Cancelled`
state, and `advance` on it throws `ERR_TAPFREIGHTER_PARCEL_CANCELLED`. Cancelling
at or after `Broadcast` throws `ERR_TAPFREIGHTER_NOT_CANCELLABLE`. Cancelling twice
is harmless, and repeats the releases if a crash interrupted the first call.

`freighter.resume()` and `minter.resume()` advance every unfinished parcel or
batch at the same time, so one confirmation wait does not hold up another.
Each returns one outcome per item, in store order, with its id and stored
state. One that failed carries the error in `error` and does not stop the
others, so check every outcome rather than relying on a rejection. Both take
`{ ids, filter }` to resume only some: see
[showing the fee before paying it](#showing-the-fee-before-paying-it).
`freighter.resumeReceives()` does the same for receives that located their
transfer but have not imported it. A receive still waiting for its payment is
not resumed; call `receive(address)` for it.

Coin selection checks each candidate anchor against the chain before it
counts. An anchor spent by a transaction these stores never recorded, such
as one from another copy of the wallet, is skipped. Its records are marked
`spentExternally`, so they leave `listBalances()`. A send fails with
`ERR_TAPFREIGHTER_INSUFFICIENT_BALANCE` only when the unspent anchors cannot
cover it, and with `ERR_TAPFREIGHTER_RESERVATION_CONFLICT` when they could but
another unfinished send holds some of them. `freighter.reconcile()` runs the same check over every unspent
owned anchor and returns the records it changed, for hosts to run at
startup. Anchors held by an unfinished parcel are skipped.

The mark is not `spent`, because the spending transaction may be evicted
from the mempool. `reconcile()` clears it when the anchor is unspent again.
A send that the other anchors cannot cover checks the marked ones again and
clears the mark on any that are live. Neither clears the mark on a record
whose stored proof names a block that is not in the active chain at its
height, as a host's quarantine after a reorganisation leaves one: it stays
out of the balance, a send skips it (one that names it as an input fails
with `ERR_TAPFREIGHTER_INPUT_UNAVAILABLE`), and `reconcile()` does not read
its anchor, until its proof is moved to the block that holds its anchor
transaction now (`freighter.repairProofs()` at each block moves it). A
header the chain cannot return counts as off the chain: the mark stays
until a later check reads it.

A mint batch whose `finalize` fails stays frozen, and the next `queue` starts
a new batch. `resume` still mints the frozen one, so queuing the same
seedlings again would mint them twice. `minter.listBatches()` shows every
batch and its state. `minter.cancel(batchId)` abandons a batch and releases
its fee inputs, as long as its genesis transaction has not been signed.
Otherwise it throws `ERR_TAPGARDEN_NOT_CANCELLABLE`. Waiting on a cancelled
batch throws `ERR_TAPGARDEN_BATCH_CANCELLED`, and `resume` skips it.

The Beignet adapter reserves Bitcoin fee inputs with tagged freezes under
the wallet's public send lock. Mint and send flows supply a stable operation
ID, retain reservations across restart and broadcast, and release their own
tags once the transaction confirms. A retry that
has not persisted a funded transaction can reclaim its previous reservation.
If a reserved fee coin is lost before the transaction is signed, because it
was spent elsewhere or a restored wallet forgot its freeze, signing throws
`ERR_WALLET_FUNDING_LOST`. The flow then drops the funded transaction and
funds the send or batch again. A batch funded again gets new asset IDs.
Persist Beignet's coin-control state together with the flow stores; an
in-memory Beignet wallet cannot preserve these reservations across process
exit. Applications calling `fundGenesis` or `fundTransfer` directly must
supply a stable `reservationId` and manage `releaseFunding` at the same safe
boundaries. Ordinary Beignet sends skip reserved fee coins. They do not see
asset anchors at all; see
[asset anchors](#asset-anchors-and-the-btc-balance).

Waiting receives and confirmed sends use separate operation locks, so a
background receive can run while another transfer is funded. Coin selection
and reservations remain coordinated across operations sharing the stores.

Proof imports are verified before mutation. Importing a valid proof without
ownership information is watch-only; it must not inflate spendable balances.
To recover spendable assets, supply the matching script and anchor key
descriptors. For V2 assets, also restore the record's `scriptKeyTweak` as a
`Buffer` in the ownership argument. Reissuance into an unknown group requires
the public group-anchor proof files as `importProof`'s third argument, or a
configured `groupProofResolver`.

Imports check the final anchor against the chain's current unspent outputs.
A valid proof for an already-spent anchor is retained as historical evidence
with `spent: true` and excluded from spendable balances. Sending also checks
selected anchors before funding. Never clear spent state merely because an
old proof is imported.

MS-SMT trees remain synchronous because they are deterministic in-memory
computations rebuilt from stored assets and proofs. Database reads and writes
belong to the async stores at state-machine boundaries, not to each of the
256 tree levels. This also keeps proof verification and the pinned codecs
compatible with React Native.

## Asset channels

`@ts-tap/beignet/lightning` is a second entry of the adapter, for a host
that runs Beignet's own Lightning node and extends it. The on-chain entry
does not load it, and it is the only part of the adapter that imports a
Beignet subpath (`beignet/lightning`, from one module).

- `assetLightningSupport()` returns
  `{ supported, engineVersion, apiVersion, missing }` from what the
  installed engine states of itself: the frozen
  `channel.AUXILIARY_CHANNELS_API`, `{ version, surfaces }`. It answers
  supported only for version 1 or later, the first whose engine can close
  and defend an asset channel on chain, with every surface the adapter
  uses stated, and with the node methods, script builders and feature bit
  present. Nothing is concluded from the shape of a function. It never
  throws. On an engine that states no contract, which is every release up
  to 0.42.0, `supported` is false and `createAssetLightningHost` refuses
  with `ERR_BEIGNET_LN_UNSUPPORTED`. The same holds for an engine whose
  surfaces do not name `createInvoice:assetInvoice`, the asset invoice
  every invoice of the wallet is made as.
- `lightningStore(backend, prefix)` is the library's Lightning store over an
  extension's rows in the node's database: `backend` has the shape of the
  engine's `IExtensionStorage`. Every key is written under `prefix`, a
  transaction is one transaction of the backend, and one opened inside
  another is refused.
- `createAssetLightningHost({ store, hrp, fixedOutputFees })` needs no wallet
  and no node. It returns
  `{ attachment, fixedOutputFeeStatus, start, service, close }`.
  `attachment` is `{ auxiliaryChannels, fixedOutputFees, bind(node) }`, what
  the engine is handed when the extension attaches; `fixedOutputFees` is the
  value given, untouched. The channel provider in it works from the moment
  the node is bound, so a channel stays enforceable whether or not the
  wallet's service runs. The hooks that need the wallet refuse until `start`
  has run: a peer's channel is turned down and its quote request refused.
- The engine opens an asset channel in one of two forms of HTLC signatures:
  its own fixed HTLC outputs, when it and the peer both offer them, and
  otherwise the form tapd signs, which it asks the wallet to allow peer by
  peer. An engine offers the first when its wallet keeps a pool of fee
  coins, which Beignet does from 0.43.0 once `fixedOutputFees` is given
  and the wallet has taken the policy. No tapd knows it. So two wallets on
  such engines open a channel between them with nothing more given. With
  any other peer, a node that runs lnd with tapd among them, a wallet
  opens and accepts an asset channel only when
  `allowLegacyHtlcSignatures(peerPubkey)`, given to
  `createAssetLightningHost`, answers `true` for that peer. Without it the
  engine is handed no answer: for such a peer `peerSupports()` is false
  and `openChannel()` refuses with `ERR_BEIGNET_LN_MODE_UNAVAILABLE`. A
  throw of the answer is a `false`.
- `peerRefusal(peer)` says why no channel can be opened with a peer, and
  is `undefined` when one can. Its `code` tells whose refusal it is:
  `ERR_BEIGNET_LN_PEER_OFFLINE`, `ERR_BEIGNET_LN_PEER_UNSUPPORTED` when
  the peer's own asset features are missing or not ones this wallet takes,
  and `ERR_BEIGNET_LN_MODE_UNAVAILABLE` when the refusal is this node's
  own: its engine and the peer agree no HTLC mode, or its own
  advertisement is off. That one carries the engine's words in `reason`
  (and in the `details.reason` of the error `openChannel()` rejects with),
  and is said to `onError` once. `peerSupports()` is the same answer as a
  boolean.
- `quotePayment()` and `quoteInvoice()` refuse with
  `ERR_BEIGNET_LN_PEER_OFFLINE` when a channel could carry the amount and
  its peer is not connected, and with their insufficient balance codes only
  when no channel could. `payInvoice()` and `createInvoice()` refuse with
  it too when the peer went away after the quote was given: nothing is
  written or sent, and the quote stays usable for when the peer is back.
- A channel that is reconnecting is waited for: its peer is connected and
  the channel awaits its reestablish, marked by the engine to return to
  the open state. The engine makes it usable without the wallet doing
  anything. `quotePayment()` waits up to 5 seconds while no channel of
  the asset (or the one `channelId` names) can send and one that holds
  units to send is reconnecting, and `payInvoice()` while a channel its
  quote sends over is reconnecting, reading the engine's channels and
  peers every 100 ms. Each goes on as soon as the channel is usable, and
  asks, writes and sends nothing meanwhile. Still reconnecting after 5
  seconds, they refuse with `ERR_BEIGNET_LN_CHANNEL_SETTLING`, and the
  quote stays usable. `quotePayment()` refuses an invoice paid during its
  wait with `ERR_BEIGNET_LN_ALREADY_PAID`, and `payInvoice()` refuses
  before its wait what needs no channel: a `maxAssetAmount` that is not a
  positive bigint, a quote that is gone or, for a payment in parts, has
  under 20 seconds left, an invoice paid or being paid, and, only when it
  is to wait, a `maxAssetAmount` below the quote's units. A payment that
  does not wait has the units its route takes when it is paid held to
  `maxAssetAmount`. The wait covers a connected peer's reestablish only: from
  the dial until the peer's init the engine does not list the peer, so a
  payment over its channel is refused at once with
  `ERR_BEIGNET_LN_PEER_OFFLINE`. `quoteInvoice()` and `createInvoice()`
  do not wait.
- `fixedOutputFeeStatus(forFeeSatoshis?)` of the host object is the
  engine's read of its fee coin pool, which pays the fees of a channel's
  fixed outputs, handed through unchanged: `available: true` with `budget`,
  `feeCoins`, `actions`, `splits`, `preparation` and, after a refused
  selection, `lastRefusal`; or `available: false` with the `error` when
  the engine refused the fee policy it was given. Nothing is made by
  asking. It is `undefined` before the node is bound, on an engine without
  the read (it is not among the surfaces asked of an engine) and on a node
  with no fee policy. An engine that refused its policy opens and accepts
  no asset channel: `openChannel()` refuses with
  `ERR_BEIGNET_LN_FEE_POLICY_REFUSED` before anything is written, reserved
  or funded, with the engine's refusal as its `cause`.
- `start(adapter, options)` takes what `createBeignetAdapter` returned and
  returns the service: `channels()`, `peerSupports()`, `peerRefusal()`,
  `quoteFunding()`,
  `openChannel()`, `cancelChannel()`, `closeChannel()`, `resume()`,
  `recovery.resume()`, `rebroadcastFunding()`, `quoteInvoice()`,
  `createInvoice()`, `invoices()`, `quotePayment()`, `payInvoice()`,
  `payment()`, `paymentLimits()`, `unmatchedOutcomes()`, `forgetChannel()`,
  `settleFundingReservations()`, `reclaimFundingInputs()` and `close()`. It funds channels through
  the adapter's own `Freighter`, stores and lock, so a send and a channel
  open never select the same assets. Each call refuses with one of the
  `ERR_BEIGNET_LN_*` codes of [error-codes.md](error-codes.md).
- `resume()` is one look and leaves no timer running. Between two calls
  nothing here confirms a funding or carries a close on: an open whose
  funding has confirmed stays `confirmed: false` until the next call. Run
  it when the node comes up and on each new block.

A channel is opened under a pending channel ID the host chooses, and the
same ID carries the same open on after a restart.

An open has one point of no return: the engine holding the peer's signature
on the first commitment, which is the moment the engine may publish the
funding transaction. `signed` on a `channels()` entry means exactly that the
open is past this point. It does not mean that this wallet signed the
funding transaction. The wallet signs earlier, and that binds nothing: no
Bitcoin-level witness of the funding transaction leaves the process before
the peer has committed. The proofs the peer is offered carry the transaction
without its witnesses, as tapd's do, every input of a funding transaction
must be a witness spend so its ID cannot change, and a peer that offers
proofs with witnesses in them before a commitment is refused. The signed
transaction stays with this wallet, which publishes it once the peer's
signature is stored; the engine is shown it without a witness.

Before that point an open that fails, or that `cancelChannel` gives up, is
ended and its inputs released, whatever was signed here. `resume()` does the
same for an open the engine dropped before the peer signed, as the engine
does when the peer disconnects. After that point nothing is released and the
open is never listed as failed or cancelled: `resume()` carries it on,
publishes the same bytes again while the engine holds the channel, and
`channels()` lists it with `signed`, `committed` and `confirmed`. With no
channel in the engine nothing is published from here, since a funding that
confirmed without its channel could not be spent: such an open is listed
with `engine: 'missing'` and stays reserved. Each entry also says whether
the engine holds the channel (`engine` is `held`, `absent` or `missing`),
and names the reservation its funding inputs still sit under in the on-chain
records until the funding confirms (`fundingReservation`).

`openChannel()` answers at the point of no return and not before: the peer
has signed, the engine keeps the channel from then on, and the flow is
stored as `committed`. That write is what makes an open one that a restart
carries on, so an open that was answered is not lost to a crash. A process
that stops earlier leaves a flow that `resume()` finds. It is carried on or
ended with a reason, and `channels()` lists it either way:

| The flow is at | The engine | What `resume()` does |
| --- | --- | --- |
| `awaiting-ack` | holds nothing yet | Waits for the peer. The proofs are sent again once it is connected. When the terms run out, 30 minutes after the open began, the open is ended and its inputs released. |
| `accepted` | holds nothing | Carried on: with the peer connected, the engine is asked for the channel again, with the inputs already selected. |
| `negotiated`, `funding-created` | holds the open | Carried on: the funding is signed and shown to the engine if it was not. |
| `negotiated`, `funding-created` | holds nothing | Ended with "the engine dropped the channel open before the peer signed", and its inputs released. The engine keeps an open in memory alone until the peer signs, so this is what a restart finds. No witness of the funding left the wallet. |
| `committed`, `broadcasting`, `broadcast` | holds the channel | Carried on: the same funding bytes are published again, and its confirmation is followed. |
| `committed`, `broadcasting`, `broadcast` | holds nothing | Nothing is published and nothing released. Said once to `onError`, and listed with `engine: 'missing'`. |
| `rejected`, `failed` | | Ended: what it set aside goes back, unless the peer had signed. |
| `active` | | Nothing: the channel is open. |

An open that a peer began sets nothing of this wallet aside. It is ended,
said once in a `channel` event with the reason, and taken off the list when
it is over with nothing to close on chain:

- the engine no longer holds its channel, or holds it as failed (`ERRORED`,
  as after the peer answered that it does not know the channel), and the
  funding transaction is in neither the mempool nor the chain. The chain is
  asked through `transactionStatus(txid, pkScript)` of the on-chain
  adapter's chain, and a chain source that gives no answer ends nothing;
- the engine says that it removed the channel (`channel:voided`). It says so
  once and keeps no record of it, so a service that was not running then
  learns the same from the chain at its next `resume()`;
- the engine dropped the open before the peer named a funding transaction;
- its terms ran out before the peer opened the channel;
- the same peer proposes a channel from the same inputs again, as a peer
  does that lost its first request.

`engine: 'missing'` is kept for a channel this wallet funded and the peer
signed for, and for a channel a peer funded whose funding confirmed. An
open a peer began whose funding has not confirmed, with no channel in the
engine, reads `engine: 'absent'` until one of the above ends it.

`openChannel` takes `maxFee`, in satoshis, and refuses with
`ERR_BEIGNET_LN_FEE_BOUND` before anything is signed when the funding
transaction would cost more. `cancelChannel` resolves to true when nothing
is left of the open: an `openChannel` still running under the ID stops at
its next step and rejects with `ERR_BEIGNET_LN_CANCELLED`, the ID is spent,
and the entry reads `cancelled`. It resolves to false, and changes nothing,
once the open is past its point of no return. It also resolves to false
while the engine holds the funding transaction and waits for the peer's
signature, unless the engine can be made to drop the open first
(`abandonAuxiliaryOpen` on the node): an engine that still holds the
transaction would publish it the moment the peer signs. Such an open can
be given up once the engine has dropped it.

An open that ended (`phase` is `cancelled`, `rejected` or `failed`) names
why in `reasonCode`, one of the frozen list `ASSET_OPEN_ENDED_REASONS`
(type `AssetOpenEndedReason`), so that a host can give each one a sentence
of its own; `error` keeps the library's words, for a log. An open that is
not over has no `reasonCode`. The set is closed:

- `CANCELLED`: this wallet gave the open up (`cancelChannel`).
- `PEER_REFUSED`: the peer turned the channel down when it was proposed.
- `POLICY_REFUSED`: this wallet's own policy turned it down
  (`acceptIncoming`, `validateAcceptedChannel`).
- `PEER_ENDED`: the peer ended its side of an open it had agreed to.
- `TERMS_EXPIRED`: the terms ran out before anything bound the open.
- `INTERRUPTED_BEFORE_SIGNED`: the engine lost an open of this wallet's
  before the peer signed, as a restart makes it.
- `ENGINE_DROPPED`: the engine dropped an open the peer began before the
  peer funded it.
- `NEVER_FUNDED`: the funding of an open the peer began never reached the
  chain.
- `FUNDING_INVALID`: a funding message of the peer did not pass this
  wallet's checks.
- `FUNDING_FAILED`: this wallet's own step of the open failed: a fee above
  `maxFee`, inputs the node cannot be shown, a fee policy the engine
  refused, or a failure before the peer was asked.
- `FUNDING_CONFLICT`: a signed funding was proven unable to confirm (see
  below).

Each but the last ends the open before its point of no return, with
nothing signed that anybody could publish and what it set aside released.

An open this wallet began ends as `PEER_ENDED` when the peer's node
answers it with an error before the peer signed: on the engine's report of
that error (`node:error`), or, when nothing heard it, on the next
`resume()` that finds the channel failed in the engine. What it set aside
is released, an `openChannel` still waiting rejects with
`ERR_BEIGNET_LN_FUNDING_REJECTED`, and the channel is not asked of the peer
again. An open whose peer agreed and then says nothing more stays listed
as opening until its terms run out, at most 30 minutes after it was asked
for, and then ends as `TERMS_EXPIRED`.

The engine is shown the funding transaction without a witness, with the
script each input spends, and keeps and publishes nothing of it. This
wallet publishes the transaction itself once the engine reports the
peer's `funding_signed` as verified (the provider hook `onFundingSigned`,
which the engine may call again after a restart; nothing is done twice).
There is no other form. Every input of the funding transaction must spend
a native witness output (P2WPKH, P2WSH or P2TR), and the wallet's PSBT must
say so with a `witnessUtxo` on each input: the engine is never handed a
signed transaction. A funding with a legacy coin, with a coin wrapped in a
script hash, or with no readable PSBT for exactly its inputs is refused
with `ERR_BEIGNET_LN_FUNDING_INPUTS` before anything is signed or offered
to the peer, and what the open had set aside is released.

A wallet may hold coins of other kinds beside them, and no open fails
because it does. The funding wallet asks for native witness coins only
(`nativeWitnessOnly` in the limits of `fundTransfer`), for the channel's
sats and for the fee, so a coin of a legacy or script-hash address is never
picked. A channel's funding selects those coins largest first, whatever the
wallet's `coinSelectPreference` says: from the confirmed coins, and from
every coin only when the confirmed ones do not pay it within its fee limit.
So an open spends few coins and leaves the wallet's small coins where they
are while a larger confirmed coin pays. A change below 330 sats that those
coins would leave goes to the fee. A retry of the funding, or its
reclaim (below), spends every coin it reserved. Ordinary sends and mints
keep the wallet's preference. When the native witness coins do not hold
what the funding needs, the open is refused with
`ERR_BEIGNET_LN_FUNDING_INPUTS` and the error's `details` say it in
numbers, each a bigint of sats:

```ts
{
	eligibleSatoshis, // on coins that can fund a channel (P2WPKH, P2TR)
	neededSatoshis, // the funding's outputs and about its fee
	otherSatoshis // on coins of other address types, which cannot
}
```

A Beignet wallet of address type `p2pkh` or `p2sh` can therefore fund an
asset channel only with native witness coins it also holds.

`advertisement()` on the service says whether the node advertises asset
channels to its peers, and why not when it does not: a node whose feature
set lacks something the overlay depends on advertises none of it, and no
peer opens an asset channel with it.

Past its point of no return an open ends in one way only: on the proof
that its funding transaction cannot confirm.
That proof is one thing only: an input of the funding transaction spent by
another transaction that is buried `confirmationDepth` blocks deep, six
unless `start` is given another depth. `resume()` looks for it on every
call, through the adapter chain's `spender(outPoint)`. A conflict in the
mempool, or in a block not that deep yet, changes nothing. Once the proof
holds, the reservation is released, the flow ends, the channel is listed
with `phase: 'failed'` and the reason in `error`, and a channel event says
so once. `forgetChannel(pendingChannelId)` then drops it from the list, as
it does an open that was cancelled or turned down.

`reclaimFundingInputs({ pendingChannelId, feeRate })` is the way out for an
open whose funding transaction will not confirm. It publishes a transaction
that spends Bitcoin inputs of the funding transaction back to the wallet at
the fee rate given, so that the two conflict, and it releases nothing by
itself. Whichever is buried decides. Once the conflicting spend is
`confirmationDepth` deep, `resume()` holds the proof above and ends the
open. If the funding transaction confirms instead, the open carries on as
if the call had never been made. The call is refused with
`ERR_BEIGNET_LN_FUNDING` while the funding transaction is confirmed, for an
open that is not signed (which `cancelChannel` gives up) and for one that
ended. A node that already has the funding transaction takes the spend only
as a replacement, so the fee rate must then be above the funding's own. It
is also the way out for an open that `cancelChannel` cannot give up because
the engine holds its funding transaction.

The spend is made of the coins the funding set aside and of nothing else.
When they do not hold the fee at `feeRate`, `reclaimFundingInputs` refuses
with `ERR_BEIGNET_LN_FUNDING_INPUTS` and the same `details` as an open:
`eligibleSatoshis` is what those coins hold, `neededSatoshis` about what
the spend needs at that rate, and `otherSatoshis` is zero. Nothing is
published and nothing is released.

A reservation that a restore brings back with no flow is settled by
`settleFundingReservations()`, by the chain alone:

- With no funding transaction on record for the open, it is released when
  nothing spent its anchors.
- With a signed funding transaction on record, it is released only on the
  same proof that ends a flow: an anchor spent by another transaction,
  buried `confirmationDepth` deep. While nothing has spent the anchors it
  is `kept`, because the funding can still confirm.
- When the funding transaction on record spent the anchors and is buried,
  it is `moved`: the inputs are marked spent, and the outputs of the
  funding transaction that are the wallet's, the change among them, are
  stored with their proofs in the same write. `changeRestored` says whether
  that could be done.

The funding transaction is on record through the channel as it was last
seen, or through a row the service writes when the funding is signed and
before the transaction can leave: the virtual packets and the anchor
template it was built from (`lightning.FundingChangeRecord`). That row
signs, opens and publishes nothing, so `assetLightningBackup` carries it,
and `lightning.FundingWallet.restoreTransition` rebuilds and verifies the
proofs from it and the confirmed transaction. A backup made before the
funding was signed has no such row: `moved` then reports
`changeRestored: false` with the units in `change`.

A close pays its Bitcoin to a taproot key of the Bitcoin wallet itself, so
the wallet finds the coins in its own scan, and its assets to keys of the
asset key ring: `recovery.resume()` brings those back once the close and
its sweeps confirm. A channel's `recovery` is `pending` from the moment a
close is asked for or seen until everything of the wallet's is back, then
`complete`; a closed channel that held nothing of the wallet's is `complete`
at once. `recovery.resume()` does not reject: what went wrong is in each
report's `errors`, and a job that failed is tried again on the next call.
A sweep that its own time lock keeps out of the next block, as the sweep
of this wallet's side of a commitment it published is kept for the
channel's delay, is neither waited for nor an error: the report lists it
in `pending` and in `waiting`, with the height from which it can be in a
block, and the channel's entry of `channels()` reads that height as
`recoveryWaitsUntil`. Recovery takes it up again from the block before. A
lock it cannot place, one in seconds or on an output the chain does not
say is in a block, is waited for as before.

The wallet lays out the whole transaction of a cooperative close itself,
from the two amounts and the two shutdown messages. It reads nothing of the
output indexes or of the outputs the engine hands it. Every output is
taproot: the Bitcoin of each side goes to the BIP 86 script of the key in
that side's shutdown, its units to an output of their own that holds 1000
satoshis of its amount. A side without units has an output if and only if
its amount is at or above its dust limit and at or above 330 satoshis, the
rule of an ordinary close with the least a taproot output may hold as its
floor. A side with units keeps its whole amount on the asset output when
what is left after the 1000 satoshis is at or under its dust limit, or
under 330 satoshis: that split is upstream's. What the wallet names in its
shutdown is made from the keys stored with the channel before it was
opened and from nothing else: asked again, in the same process or after a
restart, it names the same script and the same records, and the script the
engine offers is not used.

A close the wallet does not build is refused with `ERR_BEIGNET_LN_CLOSE`,
which `onError` hears once for each channel and reason. `details.reason`
says which:

| Reason | What it means |
| --- | --- |
| `peer-shutdown` | The peer's shutdown names this wallet's close script or one of its keys, or a script that is not the taproot script of the peer's own key. As a shutdown arrives this is answered as an invalid shutdown, and the engine fails the channel. |
| `own-shutdown` | The channel's state names another shutdown for this wallet than the one the channel was opened with. |
| `payout` | The amounts are not the channel's two balances less the fee for one side, the units of the last signed commitment are not the channel's, or the transaction would not pay this wallet its amount to its own script. |
| `anchor-unfunded` | A side that holds units would be left with under 330 satoshis, so its units have no output to ride. `details.side` and `details.satoshis` say which and how much. |
| `pending-htlcs` | The last signed commitment still carries units in HTLCs. |
| `state` | The channel holds no signed commitment to close from, or its asset data does not read. |

`details.permanent` is `false` for `pending-htlcs` alone, which passes
when the HTLCs end. For every other reason asking again brings the same
answer while the channel's balances and the fee are what they are, and the
way out is a force close. For a channel of the private splice profile, see
[its own reasons](#a-cooperative-close-on-regtest).

A channel can be reported closed twice: by the commitment the wallet
published, and by the cooperative transaction that confirmed instead. Each
is a job of its own. The one whose transaction confirms ends the wait for
the other, which the report lists under `superseded` and which is not
taken up again. The same holds for a sweep the engine built twice for one
output: while a sweep waits for its confirmation, the service reads the
engine's record of the output again every `sweepRecheckMs` (2 seconds
unless the option says otherwise), so the wait for the one that cannot
confirm ends when the other has spent the output, and not when the wait
for a confirmation runs out. The same transaction reported twice is one job. A
cooperative close the wallet holds no asset record for, as after the
node's row was restored from an older copy, makes no job: the report's
`errors` say it with `code: 'ERR_BEIGNET_LN_CLOSE_UNKNOWN'`, and `onError`
hears it with `details.txid` and `details.channelId`. See
[what is not covered](./lightning-limits.md#a-close-with-no-record).

The wallet prices as one that only pays and is paid, unless it is started
as a primary ([A primary](#a-primary)). It answers a peer's
request to be paid over a channel the two share at one unit a satoshi, sells
no asset for Bitcoin and forwards nothing. A quote it gives a peer lives an
hour (`PEER_QUOTE_LIFETIME_SECONDS`), however long the peer asks for, and
one peer holds at most eight live ones that nothing was paid under
(`lightning.MAX_ISSUED_QUOTES_PER_PEER`, or the host's
`maxIssuedQuotesPerPeer`): the ninth request is turned down
until one is over. A quote is spent by the payment made under it: from then
on it does not count among the eight and takes no second HTLC.
[lightning-limits.md](lightning-limits.md) has what that means in practice.
The quotes the wallet
asks a peer for, in `quoteInvoice` and `quotePayment`, are counted apart and
are never refused because of quotes a peer asked for. Paying is two steps:
`quotePayment` shows what an invoice takes, and `payInvoice({ quoteId,
maxAssetAmount })` refuses before anything is sent when it would take more.

A payment has a record of the wallet's own, read with `payment(hash)`. It
reads `pending`, `complete` or `failed`, and an end does not change again.
`payInvoice` rejects only while nothing has left the wallet, with one of the
codes in `ASSET_PAYMENT_REFUSALS`. Among them, `ERR_BEIGNET_LN_SPENDING_LIMIT`
is the wallet's own spending limits refusing the payment,
`ERR_BEIGNET_LN_SERVICE_DRAINING` a node that is shutting down or draining
and takes no new payments (the engine's `reason`, `SPENDING_LIMIT_EXCEEDED`
or `SERVICE_DRAINING`, is in the error's `details` of both), and
`ERR_BEIGNET_LN_UNSUPPORTED` an engine that does not state how it takes the
asset side of a payment: it is handed nothing.
`ERR_BEIGNET_LN_PEER_OFFLINE` is the channel's peer not connected when the
payment is asked for, which can be well after the quote was given: nothing
is recorded or sent, and the same quote pays once the peer is back.
`ERR_BEIGNET_LN_CHANNEL_SETTLING` is a channel of the quote still
reconnecting after `payInvoice` waited 5 seconds for it, its peer connected
and the channel awaiting its reestablish: nothing is recorded or sent, and
the same quote pays once the channel is usable.
`ERR_BEIGNET_LN_CARRIER_UNFUNDED` is this side of the channel without the
Bitcoin a payment carries, though it has the units: every asset payment
moves a few hundred satoshis to the payee's side for good. Its `details`
say how many satoshis are missing, and the channel's entry of `channels()`
says how many payments the side's Bitcoin still carries
(`sendablePayments`) and how many the peer's does (`receivablePayments`).
`createInvoice` refuses an invoice the peer has no Bitcoin left to pay
through with `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED`. See
[the Bitcoin a payment carries](./lightning-limits.md#the-bitcoin-a-payment-carries).
`ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED` is the node refusing to send the
payment as an asset payment: an invoice of the node's own, a payment given
up while a part of it is still out, one that would mix asset HTLCs with
HTLCs that carry no units, or a blinded path that starts at the node. A
payment in parts is not among them: the wallet sends each part itself
([a payment sent in parts](#a-payment-sent-in-parts)).
`ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED` is a channel that
holds more than 1,000 ends of earlier asset HTLCs this wallet has not
taken: the count is in the error's `details` (`undeliveredOutcomes`) and,
while there are any, in the channel's entry of `channels()` under the same
name, so an application can warn before the node stops sending.
`ERR_BEIGNET_LN_HTLC_LIMIT` is a node that already has as many asset HTLCs
of its own open on the channel as it offers at once (eight unless the
engine was given another `maxHtlcs`): nothing was recorded or sent, the
error's `details` give `maxHtlcs` and `pendingHtlcs` when the node states
them, and the same quote pays once one of the others has ended. See
[how many payments can be under way on a channel](./lightning-limits.md#how-many-payments-can-be-under-way-on-a-channel).
`ERR_BEIGNET_LN_HTLC_NOT_ADMITTED` is the channel refusing the HTLC at its
add: the peer accepts no more HTLCs or no more value in flight, or the HTLC
would leave a side below its reserve. Nothing of it was sent, though the
engine may have recorded the payment as failed in the same step; the
error's `details` give `channelId` and the engine's `reason`, and the same
quote pays once the channel takes it.
Once the engine has the
payment it resolves, with `pending` while the end is not known, and the end
arrives as an event. There is one rejection after that point, and it is not
in the list: `ERR_BEIGNET_LN_RECORDS_UNCONFIRMED`. What went out is read
back from the engine in the same step, while the HTLC is in its channel,
and an HTLC that is there without the asset records it was sent with, or
with other ones, is not taken as sent. Only that is evidence: an HTLC that
has already ended is listed without its records, and a payment the engine
no longer remembers is not listed at all, and neither is held against the
payment. The engine holds a payment under the hash all
the same, so the record stays, carries `assetRecordsUnconfirmed: true`, and
ends as the engine reports; its units are not known to have left. Only
the call's own HTLC is read back: the other parts of a payment in parts
carry records of their own. A payment goes over the asset channels of one
peer, in parts when one channel does not carry it, and is received over
one channel: `paymentLimits()` gives, for each asset, the most one payment
can send, what the best peer's channels hold together, each with a slot
and a carrier for one more HTLC (`sendPeer`, and its fullest channel in
`sendChannelId`), and the most it can receive, over the best single
channel. A channel that is reconnecting is in neither figure:
`pendingSend` and `pendingReceive` give what such channels would add to
`maxSend` and `maxReceive` once usable, counted the same way, and are 0n
when they would add nothing. An application that reads `maxSend` 0 and
`pendingSend` above 0 can ask for the quote, which waits for the channel.
An asset whose channels are all reconnecting has an entry with no
`sendPeer`, `sendChannelId` or `receiveChannelId`.

Each call of `payInvoice` is one try, and the record stands for the latest:

- The record is written in the one write that precedes the engine call, and
  already says that the try was handed over, which try it is (`attempt`,
  from 1), and the circuit it leaves on (`channelId` and `htlcId`). If that
  write fails, nothing is sent.
- The end of an HTLC is written to the record by the host object itself, in
  the engine's resolution hook and before the hook returns, whether or not
  a service is running. The engine delivers an outcome again until the hook
  has returned, so none is lost to a wallet that was closed.
- An outcome is applied only to the try it belongs to: the end of the HTLC
  an earlier try went out as changes nothing of a later one.
- A try that was recorded and whose HTLC never entered the channel, because
  the node stopped between the two, is the one certain failure: nothing
  left the wallet. The engine reports it when it is restored, with the
  outcome `never-sent` and the HTLC id the try was prepared for. The record
  then ends `failed` with `neverSent: true`, what the try had reserved is
  released, and the invoice can be paid again. The channel gives that id
  to its next HTLC, so a notice that arrives a second time, when a later
  try of the same invoice is in the channel under the id, ends nothing.
- The hook throws only for what can pass, a store or a node that could not
  be asked, and the engine then delivers again. What would be the same the
  next time is taken and written down as unmatched, and ends nothing: an
  outcome that conflicts with what is on record, records that cannot be
  read, and an outcome this adapter does not know. `unmatchedOutcomes()`
  lists the latest 256, and each is said to the host's `onError`.
- A record becomes `complete` only with the preimage (`preimage`), or on
  the engine's report that the HTLC of the try was fulfilled. It becomes
  `failed` only on a failure the engine reports of that very try. Nothing
  else ends it, and time does not.
- The engine forgets a payment a day after it ended. A pending record the
  engine has no record of, on a channel that holds no HTLC of it, stays
  `pending` and carries `engineHasNoRecord: true`: nothing can say any more
  how it ended, and it may have been paid.
- An invoice is tried again only once the failure of the try before is on
  record from the engine. While a record is pending, for whatever reason,
  `quotePayment` and `payInvoice` refuse with `ERR_BEIGNET_LN_ALREADY_PAID`,
  so an invoice is never handed to the engine a second time from a record
  whose end is not known.

An incoming HTLC is the wallet's asset business when its payment hash is
that of an invoice made here or when it carries an asset record. Such an
HTLC is accepted only when it pays the invoice with the invoiced asset,
under the quote the invoice names, in the amount the invoice comes to (for
a payment in parts, the amount each part declares), over a channel funded
with that asset. Bitcoin never settles an asset invoice, at any amount and
on any channel, and an asset HTLC that is to be forwarded is refused. The
engine's hook has three answers: a value in millisatoshis accepts, a throw
refuses, and `undefined` says the HTLC is none of the wallet's asset
business. The engine treats an HTLC so answered over an ordinary channel
as it would with no provider, and refuses one over an asset channel. While
its rows cannot be read the hook refuses every HTLC, and while the service
is not running it refuses the ones that are its business, but for a part
it valued before whose reservation still stands.

An ordinary payment may come over an asset channel as well. An HTLC
without asset records that ends at this node over an asset channel, for
an invoice the engine made that was not made here and that is not a hold
invoice (an ordinary invoice of the node's), is answered with the bitcoin
it carries on the wire, whatever amount its onion declares, whether the
service is running or not, and the engine judges it against its onion and
its invoice as on an ordinary channel: the amount, the payment secret, a
payment in parts. A part of a payment in parts waits on the asset channel
until its set is complete, or, on a node that offers basic_mpp as Beignet
does by default, until the engine fails the set back once its first part
came in longer ago than the engine's MPP timeout (`mppTimeoutMs`, 60
seconds by default), which it looks for every 30 seconds. Such an HTLC
for a hold invoice of the node's, which would keep
it on the asset channel while held, is refused with
`ERR_BEIGNET_LN_PAYMENT`, and that ends the payer's payment: the engine
fails the HTLC back with `incorrect_or_unknown_payment_details`, which a
payer's lnd takes as final, so lnd does not try the payment again over an
ordinary channel beside the asset channel. While the row written before
the engine is asked for an asset invoice is left over (see below) and no
node is bound yet, such an HTLC is refused with
`ERR_BEIGNET_LN_NOT_READY`, as is any HTLC whose payment hash has no
record here: the engine's invoice of the hash cannot be read to tell it
from that asset invoice. Such an HTLC that carries lnd's no-op record
(type 65544), which would move no bitcoin when it settles, is refused
with `ERR_BEIGNET_LN_PAYMENT`; other records the peer adds change
nothing. An HTLC without asset records over an asset channel for a
payment hash the engine has no invoice of, a keysend among them, is
answered `undefined`, and the engine refuses it.

The bitcoin of an HTLC so taken joins the wallet's side of the asset
channel when it settles. The engine's `getBalance()` counts it in
`auxiliaryBalanceMsat`, the bitcoin on the node's side of its asset
channels, and not in `localBalanceMsat`. While the HTLC is in flight it
takes one of the channel's HTLC slots, as an asset HTLC does. The bitcoin
it brings leaves the channel as the carriers of the wallet's own asset
payments over it, or at a close, since the engine offers only asset HTLCs
there. It comes out of the peer's bitcoin on that channel, which is what
carries asset payments to the wallet, so each such payment leaves the
peer fewer carriers: `receivablePayments` of the channel's entry in
`channels()` falls, and once the peer's side of each of its channels that
could take an invoice's units is short of a carrier, `createInvoice`
refuses with `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED`. `maxReceive` of
`paymentLimits()` counts the peer's units only and does not fall with it.
This needs Beignet 0.45.1, the first engine of the adapter's range, which
settles, claims and sweeps an HTLC so taken as on an ordinary channel.
Only the adapter's peer range holds a host to that engine for this:
`assetLightningSupport()` checks the engine's surfaces, and no surface
names it.

`createInvoice` asks the engine for an asset invoice (`assetInvoice`)
whose one routing hint is its quote's: the peer, the quote's alias as the
short channel id, and the peer's terms for the channel. The engine adds no
hint of the wallet's ordinary channels to such an invoice. The invoice
names one way in, through the peer that gave the quote, whatever other
channels the wallet holds. It offers basic_mpp where the engine can
collect its parts, so that a payer may split the payment (see "An invoice
paid in parts" below), and otherwise a payer pays it with one HTLC. The
engine refuses an asset invoice before it
keeps anything of it, and `createInvoice` then rejects with
`ERR_BEIGNET_LN_UNSUPPORTED` when the node makes no asset invoice (the
engine's `ASSET_INVOICE_UNSUPPORTED`), and with `ERR_BEIGNET_LN_PAYMENT`
for any other refusal, such as a hint the node does not take
(`ASSET_INVOICE_INVALID`). The engine's error is the `cause`, the option it
names is in `details.option`, and the quote stays usable.

The hint's terms are the peer's own for the channel the payment comes in
by: those of the latest channel_update the peer sent for it, which the
engine keeps with the channel, as tapd names a channel's inbound policy in
the hint of its asset invoices. Where the wallet holds none, the hint names
lnd's defaults (`ASSET_HINT_DEFAULT_TERMS`): a base fee of 1,000 msat,
1 ppm and a CLTV delta of 80, the terms Lightning Labs peers keep unless
their operator changes them. A payer that takes less from the hint than the
peer forwards at is refused at the peer: one that pays with one HTLC learns
the peer's terms from the refusal and tries again, but one that splits the
payment has every part refused at once, and the payment fails. A peer that
forwards for less than the hint names keeps the difference, at most about a
sat and a millionth of the amount a part, and a CLTV delta above the peer's
own only lengthens the payment's lock by those blocks. The delta is never
under 40 (`ASSET_FORWARD_MIN_CLTV_DELTA`), whatever the peer's terms say.

An invoice is for an amount of the asset, and its face in millisatoshis is
that amount at the rate the peer gave. The peer names the rate, so the
wallet holds it to the amount:

- `quoteInvoice` refuses with `ERR_BEIGNET_LN_RATE_TOO_COARSE` a rate under
  which the amount does not come back within one unit once it was turned
  into millisatoshis and back. At such a rate the face is worth far fewer
  units than were invoiced. It refuses in the same way an invoice for one
  unit whose face comes back as no unit at all: a payer that turns the
  face into units and rounds down, as the upstream implementation does,
  would have nothing to send. Nothing of the peer's answer is kept.
- An invoice that offered no basic_mpp is paid by one HTLC. That HTLC
  settles it only when it carries the invoiced amount, or one unit less
  where the rate rounds a payer who reads the face down by one, whatever
  its onion declares. It is never less, whatever the face comes to. Such an
  HTLC is answered with the invoice's whole face, never with less: the
  engine settles a payment once the values reach the total its onion
  declares, and one valued below that would wait for parts that never
  come.
- An invoice that offered basic_mpp values each HTLC, a part or the whole,
  at what its onion declares, as "An invoice paid in parts" says.
- `invoices()` gives `assetAmount`, the amount invoiced, and
  `receivedAssetAmount`, the units actually received: the sum over the
  HTLCs that settled the invoice, written down by the host object when the
  engine reports each one settled, less those the payer took back on the
  chain after. The `invoice` event carries both, once for each HTLC. A paid
  invoice keeps reading `paid` after the engine has forgotten the payment.

The engine keeps an invoice past its expiry, looks at no expiry when an HTLC
arrives, and has no call that removes an invoice. The hook's answer is
therefore all that keeps plain Bitcoin from settling an asset invoice at its
face, and a payment hash made here is never answered `undefined`:

- The record of an invoice is pruned once it has expired and
  `invoiceRetentionSeconds` have passed (a day unless the host is made with
  another number). Its payment hash then stays on record for good, with how
  the invoice ended (`paid` or `expired`, and the units received), and every
  HTLC for it is refused with `ERR_BEIGNET_LN_INVOICE_EXPIRED`.
- The engine makes the invoice and gives its payment hash, so the record
  cannot be written first. A row naming the quote is written before the
  engine is asked instead. If the record's own write then fails, or the
  process stops in between, that row stands in: an HTLC for an invoice of
  the engine that names the quote's hint is treated as the asset invoice it
  is, its record is written then, and `resume()` writes it without waiting
  for an HTLC. `createInvoice` rejects in that case, and the invoice it
  could not report can still only be paid with its asset. A BOLT 12
  invoice of the engine, made for an offer, is never taken for one: the
  engine keeps it with an empty bolt11, which names no hint.

`assetLightningBackup(store)` returns the rows a backup may carry: which
channels there were, the keys their payouts go to, the proofs of what
funded them, the record of each close seen, and what rebuilds the asset
change of a signed funding transaction. It leaves out funding flows,
quotes, invoices and payment records. A channel converted to an asset
(beignet#2151) adds one row for each of its asset eras: the era's own
funding, this side's payout key, its peer's payout key and this side's
role as the channel's opener. A primary's backup also carries the outputs
a conversion gave it, from the conversion's final digest on (`retained`):
one row for each conversion it gave, with the candidate, its depth, the
inputs it spends, this side's keys, the units expected at its withdrawal
(to bitcoin) or its change (to an asset) and their proof files. The
backup grows by those files, up to the engine's 4 MiB for each such
conversion, and keeps them for good. Such a backup is version 2. A backup
with neither kind of row is version 1, as before, and an earlier build
restores it. A primary's store whose only conversion is one it gave to
bitcoin backs up as version 2 too.
`restoreAssetLightningBackup(store, backup, options)` writes them into a
store that
holds no Lightning rows but those an abandon or a revert the engine told
before the service started writes (an abandoned attempt, its release, a
revert and its marker), which it keeps as they are, and refuses any other.
It restores version 2 only with `options.assetConversion` set to true,
and refuses it whole otherwise ("the backup holds a converted channel:
restore it with the assetConversion option"); create the host that uses
the store with `dualFunding.assetConversion` on. An earlier build refuses
version 2 whole ("this is not a backup of asset channels"). A build before
this one, run over a store restored from version 2, does not see its era
rows: it claims nothing of a converted era, and does not hold a channel
opened plain as restored, so do not run one there.
A wallet restored this way
knows its channels and lists them as not held by the engine. It can finish
bringing home the assets of a cooperative close that was on record when the
backup was made. It cannot run, close or sign for a channel, and it cannot
by itself bring home the assets of a channel that was still open when the
backup was made, or of a force close: the balance at the close and the
state the sweeps are signed from are in the node's database on the machine
that held the channel, and in no backup. With the original enrolled wallet
and signer, and the channel repaired by `beignet restore asset-channel`
(below), it claims a force close of the channel, and of a converted one
each asset era's outputs, its HTLCs and the receipts the engine keeps:
at the conversion's state, above it, on the candidate before its lock, and
over the era's own splices. Export the host backup after each opening and
after each conversion's release: a backup taken before a conversion's
release brings nothing of that era home. A restored channel only
recovers: force close a converted era to bring its units home. A store
restored with any payout row neither opens nor converts a channel ("A
restored payout wallet cannot open a channel", "A restored payout wallet
cannot convert a channel"); one restored with none, every channel plain
when the backup was made, opens and converts as before. A restored primary
brings home the outputs a conversion gave it, its withdrawal to bitcoin or
its change to an asset, once the candidate is buried at the larger of the
conversion's depth and six blocks: `resume()` runs the import with the
asset store as it is. With the asset store behind, the import takes the
giver's inputs still there out of the balance, as spent outside the
wallet; with an intact one it adds nothing; with an empty one it writes
the outputs alone. It brings home nothing a backup of another seed names,
and nothing whose candidate an input's other spender, buried, keeps from
confirming, until a reorganisation removes that spender. The pass reads
the chain for every row not yet imported, and checks every imported or
ended row at every block, for good. Export the host backup after each
opening and after each conversion's release (status `released` or
later), and the asset wallet's records after each adoption: a backup from
before a release does not bring that conversion home. The limits that
remain:

- **Reservations:** a restored primary's conversion tags stay reserved
  ([#229](https://github.com/coreyphillips/ts-tap/issues/229)), so the
  coins and units a conversion held reserved at the loss stay reserved.
- **Key counters:** a key store restored from before a conversion can
  hand out again any of the four keys a conversion derives at family 212:
  the joint key, the payout key, and the giver's script and anchor keys.
  Back up the key counters with the asset store (above).
- **Restored confirm:** a restored wallet does not answer a conversion's
  confirm, so an adoption the original device had locked parks there.
  Force close the channel: the restored host claims the converted era's
  outputs by the era's row in a version 2 backup taken after the release.
- **Inputs after a deep reorganisation:** inputs the import took out stay
  out of the balance if the candidate then never confirms after all, as on
  the original device
  ([#218](https://github.com/coreyphillips/ts-tap/issues/218)).
- **Outputs after a deep reorganisation:** an asset wallet exported after
  a conversion's confirm already holds that conversion's outputs. If a
  reorganisation deeper than the conversion's lock depth then ends it,
  those outputs stay in the balance
  ([#232](https://github.com/coreyphillips/ts-tap/issues/232)).

A backup carries no funding flows, so assets a funding had reserved come
back reserved with nothing to settle them. Call
`settleFundingReservations()` after a restore, and again later for what it
kept. The rules it settles by are given above, with the open they belong
to. Each report names the reservation, what it held, the `outcome`
(`released`, `moved` or `kept`) and, for `kept`, the `reason`. For `moved`,
`change` gives the units that went into the funding transaction and not
into the channel, and `changeRestored` says whether their outputs were
brought back.

This entry has run against a fake node only. Running it against an engine
with auxiliary channels is still to do.

[lightning-limits.md](lightning-limits.md) lists in one place what asset
channels do and do not do, in sentences for an application's own
documentation.

### Opening with two contributors on regtest

Both wallets enable `finalTaprootWallet` and `dualFundedAssets` on a fresh
regtest node. Each extension supplies its own `dualFunding` policy to
`createAssetLightningHost`. The engine must advertise `dualFunding:v1`.
The policy runs after the host's wallet service starts.

`contribution(peerPubkey, isInitiator, openerSats)` returns the satoshis that
this wallet will put into a channel with that peer. Returning `undefined`
declines the opening. The opener's policy returns the amount requested in
`lightningNode.openChannelV2(peer, { fundingSatoshis, dualFundedAssets: true })`.
The responder's policy sets its share independently.

`selectContribution({ role, peerPubkey, attemptId, bitcoinContributionSats })`
returns `{ assets, maximumFeeSats, groupKey? }`. Each entry in `assets` has
a 32-byte `assetId` and a positive `amount` in asset units. Both sides
contribute assets to the joint output. An opening can include up to three
fungible issuances of the same authenticated group. The wallet selects its
own confirmed inputs and derives its change and payout keys. Its fee budget
is in satoshis and covers its own share of the Bitcoin transaction fee.

The wallets exchange complete input histories and agree on the layout before
signing the virtual transfers. Each then verifies both state-zero exits and
keeps its proofs before releasing Bitcoin input witnesses. After confirmation
the wallet records its change with its spend keys. A unilateral close pays
each owner through its own confirmed asset sweep. The durable extension store
and the original signing wallet are required for this flow.

The two-wallet example runs each holder's unilateral close and spends the
resulting wallet assets. Set `LIGHTNING_REGTEST_DUAL_FUNDING=1` when running
the private Lightning regtest suite with the matching engine tarball.

### Converting a channel on regtest

A conversion (beignet#2151) turns a channel between bitcoin and an asset in
one splice. Its option, `dualFunding.assetConversion`, and the host's members
for it are described in the next section. A conversion has run on
regtest between three Beignet 0.47.8 nodes and Bitcoin Core: a primary and a
wallet, each with this library's host as its extension, and a payer with no
host. This library has no example of it yet. Such a run takes these steps:

- **The nodes.** The primary and the wallet are fresh regtest wallets of
  generation 6: `beignet init --network regtest --asset-conversion`, or
  `finalTaprootWallet` and `assetConversion` in `BeignetNode`'s options.
  Each host is made with `fixedOutputFees` and a `dualFunding` policy that
  sets `assetSpliceRecovery`, `assetSplicePayments`, `assetConversion` and
  `assetClose`, with a `selectSplice` for its splices, and is handed to the
  node in `extensions`. The primary's host is also made with `forwards`, and
  its service started with `forwarding` and a `primary` price for the asset
  (see "A primary"): it gives the conversion quotes. Both nodes then
  advertise bit 463.
- **The coins.** The primary funds each conversion from its own confirmed
  native witness coins, so it holds some beyond its fee coins. With payments
  on, each node's engine also keeps confirmed P2WPKH coins of at least the
  sponsor coin size (`host.sponsorStatus()`) for its asset HTLC claims, the
  smallest first and as many as its channels' claims need. The run sent
  each node a few coins of about three times that size, so that its larger
  coins stayed free: a node whose coins are all kept so finds no input for
  its next opening (`ERR_BEIGNET_LN_FUNDING_INPUTS`).
- **The channel.** To bitcoin, a channel of the private splice profile that
  holds units of one issuance: one opened as an asset (above), or one
  converted to an asset. To an asset, a plain final channel that both sides
  opened at the asset type's parameters: a dust limit of 354 sats and at
  most 83 accepted HTLCs. The engine refuses to convert any other plain
  channel ("Asset conversion requires channel parameters that fit the asset
  type"). A Beignet node opens plain final channels (`openChannelV2` with
  `finalTaproot: true`) at 483 HTLCs and has no option for fewer, so the run
  set both nodes' parameters for new channels before each such open. An app
  cannot do that yet, so its way to an asset today is a channel opened as an
  asset, converted to bitcoin and back.
- **The conversion.** The wallet asks its primary for a quote
  (`quoteConversion`) and starts the conversion under it
  (`startConversion`). Mine the candidate to its lock depth, 3 blocks: both
  hosts confirm it at the adoption, and
  `conversionStatus(channelId).engine.state` reads `adopted`. A channel
  converted to an asset then lists with `kind: 'profile'` and
  `converted: true`; one converted to bitcoin is a plain channel again, with
  no asset view.
- **Payments.** Over a channel converted to an asset the wallet pays and is
  paid through the primary as over any channel of the profile: the run paid
  the payer's invoice with the wallet's units, and the payer paid the
  wallet's asset invoice.
- **Backups.** After each conversion's release, export the host backup
  (`assetLightningBackup`, version 2 once a channel has converted, above)
  and the engine's backup; after each adoption, the asset wallet's
  records.
- **The way out.** With `assetClose` on, `closeChannel({ channelId })`
  closes a converted channel cooperatively, and
  `closeChannel({ channelId, force: true })` closes it by force.

The run also took the wallet as the channel's opener and as its acceptor, a
channel opened as an asset to bitcoin and back, splices over converted
channels, a second conversion (asset, plain, asset), the primary's cancel,
reverts, reorganisations past an adoption, restarts at each step, force
closes, a breach, restores from version 2 backups and the cooperative close.
[lightning-limits.md](./lightning-limits.md#converting-a-channel-on-regtest)
lists what a conversion does and does not do, for an app to pass on.

### Recovering an unlocked splice on regtest

Use the matching engine's `--asset-splice-recovery` enrollment on each fresh
wallet and enable `dualFunding.assetSpliceRecovery` alongside the splice policy
in `createAssetLightningHost`. Each side commits its delayed asset balance to
both its ordinary key and a per-issuance revocation key. The wallet retains the
funding and exit proofs for each live funding outpoint.

A splice's funding proof bundle, which the host hands the engine and keeps in
each receipt and update round, holds the funding output's proof files alone,
one per issuance. A Taproot Assets proof file carries the whole file of every
input, so each output's file of a splice repeats the funding's history: a
splice of one issuance with an asset change and a withdrawal kept three such
files before, and keeps one now. Each side keeps its own change and withdrawal files beside the
attempt, and the confirm imports the funding watch-only and those outputs as
its own, as before. The confirm no longer checks the peer's change and
withdrawal files: the final digest both hosts agree when the splice is
finalized binds every output's file, and the bundle stays local to each side,
so a peer on an earlier build still splices with this one. A splice finalized
before this version keeps its earlier bundle, every output's file, and is
confirmed, paid out and spliced from as before, as is an attempt planned
before it. Conversions keep every output's file.

After the channel opens, and after each conversion's release, save the
output of `assetLightningBackup` and an
engine backup. Use `node.backupAssetChannelFrame(channelId, filePath)` to
export an encrypted channel recovery frame, or `node.backup(filePath)` to
save the full SQLite database with its authentication file. Keep the original
enrolled wallet and signer. With the daemon stopped, repair its channel records
using `beignet restore asset-channel <channelId> <backupFile>` and either format.
Pass the extension backup to `restoreAssetLightningBackup` in the recovered
host store, with `assetConversion: true` for a version 2 backup, and create
the host with `dualFunding.assetConversion` on. The public payout locator and the original signing wallet let the
host recover the confirmed balance and HTLC outputs while its peer is offline.
The engine retains the host's proof receipt with the authorized Bitcoin sweep.
The host verifies the receipt against the accepted chain, the issuance and its
own keys before importing a payout.

An engine that pays an HTLC claim from its fee wallet hands `recoverHtlc` the
coins as `feeInputs`, as Beignet 0.47.0 and later do. The host keeps the coins
and the wallet's P2WPKH change as given and commits the units to output 0. It
keeps one payout per HTLC output. When the engine's coin for a claim is gone,
it calls `retireHtlcPayout`: the host keeps that payout's record and receipt
under its transaction id and builds the next claim with the new coins. A
retired payout that confirms is still imported.

Set `dualFunding.assetSplicePayments` with `assetSpliceRecovery` to declare
routed asset payments on the private splice profile to an engine whose
surfaces list `assetSplicePayments:v1`, as Beignet 0.47.0 and later do. The
host refuses the option on any other engine. The host then judges each update
round with `checkAssetUpdate` before either side records it: each HTLC's units
by issuance against what its offerer holds, the HTLC ids in order, and each
host record, empty or a 32-byte quote id. A host record of any other length is
refused, so a later record format needs a new payments version. A malformed
fail returns the units to the offerer, as a fail does. The engine then
advertises feature bit 465, pays HTLC claims from its fee wallet, and takes
only fee changes through `startAssetSpliceUpdate` on those channels. This
version receives over those channels from their peer and pays their peer, or
pays a payee past its primary that the invoice's hints or the wallet's graph
reach through it: the route leaves over the channel's alias and goes on by the
engine's pathfinding through the invoice's hints and the wallet's graph, and
its fee is the primary's and any later hop's, within the payment's fee limit.
Its channel list and payment limits show them
with `kind: 'profile'` and their units from the ledger the wallet signed
(`profileChannel` reads it), and a payment takes at most one part over each
such channel, none when this side holds less bitcoin than one carrier. Such an
HTLC carries only a carrier of a few hundred satoshis, so its claim on the
chain takes a wallet coin (the engine's sponsor coins). Such a row shows the
asset's decimal display only when the opening, or on a converted channel the
quote giver's proofs, carries the issuance's meta (0 otherwise), reads
`CHANNEL_READY` while the channel takes no add, never
`AWAITING_REESTABLISH`, and leaves the list once the engine stops answering
for the channel. A channel whose peer is away adds nothing to
`pendingSend` or `pendingReceive`. This version also forwards over those
channels as a primary, by its quotes, mixed with the overlay both ways, prices
its quotes over them, and states its forwarding terms to its wallets.

A converted channel's view (`profileChannel`) and listing row read the
channel's current era: after a conversion to an asset that this host
confirmed, the conversion's, with `converted: true` on
`AssetProfileChannelView` and on the row. Its funding is the conversion's
candidate, with that output's satoshis, its group the quote giver's, its
decimal display from the giver's proofs, and its units by issuance those of
the conversion's first state, then of the last round this device secured
over it. Payments run over a converted channel as over any channel of the
profile: its update rounds are checked over the conversion's funding, the
first above the conversion's state binding the engine's digest of that
state, and every payment reader takes it. The engine carries the channel's
next HTLC ids across the conversion. Beignet 0.47.8 names them in the
confirm's context (beignet#2279), but this version reads them from no
context, so each side's id is learned from its first add in the era,
whose id the engine has already checked: the view's `next` reads 0 for a
side that has not added in the era. Once both sides have added, every round
checks the engine's digest of the conversion's state against the one the
host computes from its own rows. A mismatch refuses that round, and every
later round over that era, for good ("Asset conversion seed differs from
the engine's first round", said once to `onError` with both digests), and
the view reads `unreadable`: payments over the channel stop, and a force
close is the way out. The rounds accepted before it stay accepted, since
they moved only units the engine checked. A channel converted to bitcoin
has no view. `held: true` (not the row's `engine: 'held'`) marks the view
and row of an era the engine holds the channel on: a conversion whose
adoption a reorganisation retracted, the era a stuck conversion started
from, which is current again, and the three holds that leave no `era/`
head to read, which the host finds among the channel's conversion records:
a retraction before this host's confirm, a stuck revert before it, and a
late settle. No payment takes a held channel, and its payment balances are
0. Until the settle pass writes a late settle, and while a late
confirmation is only in the mempool, only the engine's own hold refuses
this side's updates, splices and the cooperative close over such a
channel. Splices over a converted channel work: at its seed, after rounds
above it, and after an earlier splice of the same era, each over the era's
own funding, its seed or its adopted child. A splice that spends asset
change of an earlier transaction beside the channel's funding about doubles
the funding's proof files, so a channel can splice that way only a few
times ([the limits](./lightning-limits.md#converting-a-channel-on-regtest)).
A held channel refuses splices
with "Funding reorganization is awaiting reconciliation", whether the hold
is on an opening or on a converted era, with or without a head, and a
channel whose seed was found to differ refuses them with "Asset conversion
seed differs from the engine's first round", while a splice of it already
on chain is still checked and adopted. A splice at a converted channel's
seed binds the seed's digest, which the host does not see there, and the
first round above the seed checks it against the digest the engine names
there. Claims read the era their funding belongs to, and a wallet
restored from a backup claims each converted era's outputs by the era's
own row. A converted era's splice children are
listed, paid and claimed by the era they belong to: each converted era
keeps its own splice head, and the opening's stays as it was. Payments over
a converted channel revoke the parent's state. If a reorganisation deeper
than the conversion's lock depth later undoes its adoption, and an input of
its candidate is double-spent, the engine opens no exit (its stuck case),
and the host shows the channel with no asset view.

A converted asset channel converts back to bitcoin: at its seed, after
rounds above it, and after a splice of the same era, from the era's own
funding at the era's state, its seed or its adopted child. Its quote, start
and terms read the converted era's ledger. A held channel refuses the
conversion with "Funding reorganization is awaiting reconciliation", and a
channel whose seed was found to differ refuses it too. At a converted
channel's seed the conversion binds the engine's digest of the seed, which
the host does not see there: both engines put their own in the layout the
two hosts agree to before either signs, and the host checks every field of
that digest from its own rows but the next HTLC ids (beignet#2279), which
no HTLC can use before the conversion ends the era. A channel converted to
bitcoin converts to an asset again (asset, plain, asset) as any plain
channel does, each era over its own rows.

The first state of a converted channel is the conversion's seed. Once a
payment passes a converted channel's seed, a build before this one cannot
claim that channel's force-close outputs above the seed: do not downgrade
past this version while such a channel is open. The ledger's new `seed`
field is optional, and an older build's view reads the receipts as before.

A converted channel's force-close outputs, and those of its conversion's
candidate before the lock or never adopted, are claimed by the era their
funding belongs to, including while the channel is held. The engine names
the funding a commitment spends in every claim, and the host finds the era
by it: the opening for the opening's own funding, the conversion whose
candidate output it is, among the channel's conversion records in whatever
end they reached, and for a splice candidate the era its receipts' parents
lead to, the opening's or a conversion's, never by the channel's current
era. Each claim then takes that era's payout keys, its
retained exits and its lock depth, and the receipt the engine asks for before
it publishes a claim is answered by the funding the claim was built for. A
claim whose funding lineage does not end at the funding it claims is
refused. Above the conversion's first state, a commitment's outputs are
claimed by that round's receipt, as the opening's rounds are: this side's
own commitment by the round it secured, and the peer's also by the copy
this device kept before signing it, which the peer can publish first. Its
HTLCs are claimed by the conversion's payout keys, and the engine's
opening candidate is checked against the conversion's channel and this
side's role as the channel's opener in place of the opening's funding.

A payment past the primary over those channels, and what this version leaves
as it is:

- One HTLC carries the units its quote stated, which the primary values at
  the quote's face: when the route found again at the pay is cheaper, the
  primary keeps the rest. A route that is now dearer is refused before
  anything is reserved, with `ERR_BEIGNET_LN_PRICE_BOUND` when it takes more
  units than `maxAssetAmount`, and otherwise with `ERR_BEIGNET_LN_PAYMENT`
  naming `ERR_LIGHTNING_QUOTE_EXHAUSTED`: ask for a new quote. Over an overlay
  channel one HTLC still carries the units of the route found at the pay,
  which a primary can refuse when that route got cheaper.
- While the node restores its graph cooperatively after its start, a quote
  or a payment over those channels waits for the restore to end, as the
  engine's own route queries do.
- The engine's record of routes that failed is not read: a payment the app
  sends again finds the same route, and fails on the same hop until the
  graph or the invoice changes.
- A payee that the invoice's hints do not reach, and whose path is not in
  the wallet's graph, has no route, as over the overlay. When no path exists
  at all, a payment that could go in parts is refused with the parts text,
  which names the fee limit, as over the overlay.
- A forward with an asset leg needs 40 blocks between its expiries, whatever
  the primary's policy on the outgoing channel says: a primary whose policy
  states a smaller CLTV delta refuses every routed asset part, as over the
  overlay. A Beignet primary forwards at a delta of 40 by default, and the
  terms page of a primary of this library states at least 40.
- `maxSend` is the units, unchanged; the amount they buy is the invoice's,
  less the route's fee the quote states. An app sizing an invoice that names
  no amount quotes once at the units' worth, then again less the stated
  fee.

Run `LIGHTNING_REGTEST_ASSET_RECOVERY=1 npm run regtest:lightning` with the
matching engine tarball to exercise each closer against either funding output.
The wallets restore both engine formats with host backups taken before and
after the signed splice. Add `LIGHTNING_REGTEST_ASSET_RECOVERY_HTLCS=1`
to exercise a carried HTLC's timeout and preimage success through the
fee-sponsored child, the CSV payout and a later wallet spend.

Add `LIGHTNING_REGTEST_ASSET_BREACH=1` as well to have one wallet publish a
commitment it has already revoked. The run reads that commitment from the
cheating wallet's own storage before the round that revokes it. It covers the
state holding an asset HTLC and a plain HTLC, on the splice output at one
confirmation and on the original output after a reorg drops the splice, and
the opening commitment on the original output while the splice is still in
the mempool. Each wallet takes the cheating role at least once, and the
defending wallet is offline in two of the five cases. The defending wallet's
own node spends every output of the published commitment well inside its
delay: the cheater's balance through the revocation leaf, each HTLC output
through revocation, and its own balance. It imports every unit of the channel,
checks each proof with `tapd` and spends the units on. Set
`LIGHTNING_REGTEST_ASSET_BREACH_CASES=A,C` to run only some of the cases.

Before a wallet signs the peer's new commitment in an update, the host keeps
that commitment through `retainAssetUpdatePeerViews`. The peer can publish it
before returning its own signatures, so the wallet can still claim its
balance and HTLC outputs from it.

Set `dualFunding.assetConversion` with `assetSpliceRecovery` to declare the
conversion surface (beignet#2151) to an engine whose surfaces list
`assetConversion:v1`, as Beignet 0.47.0 and later do; the host refuses it on
any other engine, and `false` leaves it off. Its `feerateMarginPerKw`, 250
sat/kw by default and at most 100,000, is how far below this node's own fee
estimate a conversion's feerate may be. This version implements
`abandonConversion`, which it writes to its store at once, before `start()`
too, and whose releases it makes under the wallet lock, at `start()` when it
was not running, and the agreement: `conversionTerms`, which builds the
terms of a start from a conversion quote (see "A primary"), and
`verifyConversionTerms`, which confirms them at either side only when they
are the terms that quote, the engine's facts and this wallet's own ledger
build, and records the attempt with its terms and its quote used in one
write. A quote starts one attempt, and only its taker may start it. A
declined verify writes nothing, and says why to `onError` with
`ERR_BEIGNET_LN_CONVERSION_REFUSED`; the engine's end of that attempt then
writes nothing either. It also implements `proposeConversion`, each side's
half of the funding; `describeConversion`, the layout both sides describe
alike from the two halves, the terms and the engine's facts (to bitcoin
from this wallet's own ledger at the parent's state, for a channel opened
at wallet generation 5 only); and `prepareConversion`, the funding plan over
that layout, which verifies the histories with the start's
`fetchProvenance` and `groupProofResolver`, signs only what this side
proposed while the giver's units are still reserved, and gives its consent,
authorizations and unsigned transaction once each, the same again if asked
again. The engine converts a channel only for a host with every conversion
member, and with the option on this version hands it all fifteen, so the
engine converts for it (what that turns on is below). The option is regtest
only, and apps may turn it on there:
[the limits page](./lightning-limits.md#converting-a-channel-on-regtest)
says what a conversion does and does not do, and
[Converting a channel on regtest](#converting-a-channel-on-regtest) how it
ran.

Over that frozen funding this version also implements the conversion's
exits: `signConversionExits`, `verifyConversionExits` and
`retainConversionExits`, each checked first against the attempt's own parts
(its final digest, both fundings, the terms and both holders' views) and
each answering once, the same again if asked again. To an asset both sides
sign the candidate's first commitment at the channel's state with the fresh
joint keys of their proposals and revocable payouts, and verify both
shares into the leaves and proofs the engine builds the candidate's
commitments from; to bitcoin nothing new is signed, since the candidate is
plain and the withdrawal was signed when the funding was authorized, and
the evidence is the parent's own exits at that state. Retain checks the four
commitments the engine signed against those views and keeps both branches as
the engine retains them; to bitcoin the buyer also keeps a receipt for each
movement of units into its withdrawal, from the frozen funding's proofs and
at the withdrawal keys of its own proposal, and the seller keeps none. On an
engine that does not name the plain parent's minimum depth in its views
(Beignet 0.47.7 and earlier; 0.47.8 names it, beignet#2270, and the host
keeps the depth it names), the host assumes 3, the depth every released
Beignet accepted with; another depth makes the engine refuse the receipt
before any funding signature, and the attempt ends. The shares, the
evidence, the exits and the receipts stay under the attempt until it ends,
and an abandon deletes them, since its candidate can never confirm. To an
asset the taker keeps enough on the candidate for its units' recovery fee:
the output that carries them must leave 330 sats after that fee at the
commitment feerate. The taker also keeps bitcoin for ten asset payments in
a row, each once the last has settled: ten carriers of `max(354, dust + 1)`
sats, `dust` the larger of the channel's two dust limits, and, for the side
that opened the channel, one payment's share of the commitment fee. Each
payment the taker sends moves one carrier to the payee for good, and each
one it receives brings one back; payments sent before the last has settled
need more, so fewer of them fit at once. So a small channel trades fewer
units, or is refused before the ask when its balance cannot keep all that
and pay the fee. The estimate takes the engine's default dust limit, so on
a channel with a larger one it shows a few more units than the start
takes.

Over the retained exits this version also implements the conversion's
funding signature, `signConversionFunding`. It checks
the engine's candidate against the attempt's own parts first: the frozen
transaction byte for byte, this side's inputs in their order, every input's
previous output (the shared input's from the parent funding the exits
kept) and the agreement's expiry. The quote giver then signs only its own
inputs of the candidate, inside the wallet lock and while its coins and
units are still reserved and its inputs unspent: to an asset its asset
anchors and its wallet coins, to bitcoin its wallet coins, never the shared
input, which the engine signs; it checks every witness before it answers.
The taker brings no input and answers `[]`, without the wallet lock. Each
side records the attempt `signed`, with what it answered, before it
answers, so `signed` means answered, `[]` included. An answer asked for
again is given again; an abandon deletes it with every other part and
releases the giver's coins and units; and the first start after the node
binds leaves a `signed` attempt as it is, since the engine may already hold
its answer.

Over the signed attempt this version also implements the conversion's three
lock members, `verifyConversionFunding`, `confirmConversionFunding` and
`retractConversionFunding`. Verify is asked at each
observation of the released candidate at its lock depth, before this side
locks it. It checks that the lock is before the adoption, the wallet is on
regtest and not restored from a backup, and the attempt is `signed` with
this context's channel, peer, direction, final digest and candidate output;
then that the candidate is buried at the binding's depth in the context's
block, with its merkle proof; then the proofs. To an asset, at both sides,
every file of the funding bundle, moved to that block, must match exactly
one expected output: the funding output under both sides' joint keys with
the first commitment's units and, when the quote giver's proposal has one,
the giver's asset change. To bitcoin both sides check the parent's joint
records, and the giver its withdrawal receipts at its own keys; the taker
checks no file, since it imports none. Verify writes nothing, and refuses
only a real fault: the engine cannot revert a confirmed candidate.

Confirm comes at the adoption block, inside the wallet lock at both sides.
Under the adopted lock it runs verify's checks, stages a `digest/` row for
the final digest, writes the asset store, checks the block and the lock
again, and then confirms the row with the channel's `era/` head (its index,
the attempt, the type and the candidate funding). To an asset the giver
spends its selected units and imports the funding watch-only and its change
as its own, and the taker imports the funding watch-only; to bitcoin both
mark the parent's joint records spent, and the giver imports its withdrawal
as its own. Every file it imports is the one moved to the block. A repeat at
the same block answers at once, and one after a crash at any step finishes
the same rows. Confirm keeps the giver's coin freeze, since a reorganised
candidate is broadcast again and needs its inputs; only the coins a cancel
added (below) are released, after its commit, since the candidate at its
lock depth spends every reserved coin a cancel would.

A newer chain observation, at the same block or a later one, can end a
confirm's context while the confirm runs. Confirm, and a splice's
`confirmSpliceFunding` as well, then refuse at the lock check with a message
that ends "Original device lock disagrees with the candidate or chain".
What the refused call wrote to the asset store is quarantined, and the next
ask at the same block writes it again live. A conversion's confirm says the
refusal to `onError` too, as it says every refusal
(`ERR_BEIGNET_LN_CONVERSION_REFUSED`); a splice's says nothing there. From
Beignet 0.47.8 the engine asks again at once with a new context, at most
five times for one observation, and reports the refusal to the node's own
`onError` only when it does not ask again at once; its next observation then
asks, as for any refusal. Before 0.47.8 it asked again at its next chain
check, up to a minute later. The refusal is benign: nothing is lost, and the
confirm lands at a later ask.

Retract comes when the adopted candidate leaves the chain, and again at
every start. It quarantines what confirm imported at that block, marks the
`digest/` row retracted (keeping whether confirm came) and the `era/` head
`reconciling`, and never deletes a part, a row or a record; the parent's
joint records and the giver's inputs stay spent. It refuses nothing for an
attempt it cannot find, nor in restored mode or off regtest: a row its final
digest already has at that block still takes that row's step, and with no
row it writes the mark alone.

The engine never confirms a retracted adoption again: the channel is held
for good, and its units come home by its force close. When the candidate is
mined again in another block, the giver's own outputs outside the channel's
funding, its asset change to an asset or its withdrawals to bitcoin, are
confirmed under its keys, so the host brings them back itself: once the
candidate is buried at the larger of the conversion's lock depth and six
blocks, by its own chain reads, each file is rebuilt at the new block by
confirm's checks, and confirm's transition is repeated over those outputs
alone, which lifts their quarantine in the same write. The funding's own
records stay quarantined, and the taker, which imports no output of its
own, writes nothing. A `reanchor/` row keeps the block. If that block
leaves the chain too, the outputs are quarantined again and the row
removed, and they come back at the candidate's next block. The pass runs
from `resume()` after the restored import, on regtest, never for a channel
restored from a backup. A crash between its write and its row repeats the
same write at the next pass. Each later pass reads the row's block header,
for good, since nothing prunes the row; a header read that fails counts as
moved, so the outputs leave the balance until the next pass brings them
back. A host that runs `freighter.repairProofs()` at each block moves their
files once the candidate has the freighter's `minConfirmations`, and a
`reconcile()` then lifts their marks before this pass does; the funding's
watch-only records keep theirs. Outputs that the confirm never wrote,
because its process ended before the transition, are not brought back, and
to an asset the giver's selected inputs then stay reserved under the
conversion and in its balance, though the candidate spent them. A candidate
that is never mined again is read at each block.

Over the signed attempt this version also implements the conversion's
cancel, `signConversionCancel`, and the wallet member it
chooses coins through, `walletCoins` on `BeignetWallet`: every coin of the
wallet's last scan with its script, value and height, and the reservation
that freezes it (`'other'` for any other freeze). Only the quote giver is
asked, by the operator's cancel or its timeout at a block, while the
candidate is released and not confirmed. The giver signs a cancel that
spends all of its reserved coins back to the wallet in one output to its
own taproot key, with version 2, locktime 0 and no BIP 68 lock. It never
spends an asset anchor, whose units a bitcoin-only spend would burn, nor
the shared input, and it never broadcasts: the engine records the answer
and then broadcasts it. Its fee, priced at the largest weight the signed
cancel can have, beats the candidate's whole fee and feerate, a recorded
bump child's, and the engine's target. When the reserved coins fall short,
in either direction, it adds confirmed, unspent native witness coins of the
wallet (P2WPKH or P2TR), largest first and at most eight, never an asset
anchor or a frozen coin, and freezes them before it signs; they stay frozen
until the conversion's confirm or its revert (below) releases them. A
giver should keep a confirmed native witness coin apart from its
conversions and its claim fee coins: without one, a cancel its
reserved coins cannot pay is refused, and the channel stays released until
the candidate confirms or a force close. The cancel does not beat a wallet
spend of the candidate's own bitcoin change, which the engine does not
count, so the host refuses the cancel while one exists, except an answer
replayed from the store before `start()`: spend nothing of the candidate
until the conversion ends. The adapter's `FeeLimits` do not bound the
cancel; the engine caps its target, and the candidate's fee must be paid to
get out. The answer is kept before it is returned, and given again while it
still meets the engine's ask and its added coins are still frozen and
unspent; otherwise it is signed again, since the engine never broadcasts an
answer it did not record. Before `start()` only a kept answer is given: a
timeout cancel asked then with none is `NotReady`, which ends the engine's
automatic cancel for the process, while the operator's cancel works after
the start. An abandon releases the cancel's coins with the attempt's.

This version also implements the conversion's revert,
`revertConversionFunding`, the fifteenth member, and hands it to the engine
with the option on, answered before `start()` too, as abandon is. With it the
host is complete, and the engine converts for it and advertises bit 463
(below). The engine tells a revert when a released conversion ends without
adopting, by a conflict of one of its inputs, a close of its parent, or a
stuck verdict after a reconcile, and tells it again at every start until an
answer resolves, before `start()` too. The host answers from its store alone
and at once: a `revert/` row of what the engine told, with a `reverted/`
marker, in one transaction, or nothing for a record of another channel,
peer, direction or final digest, an answer that is final. The wallet's part
follows under the wallet lock, one marker at a time: at the start, at each
`resume()` (so at each block) and right after the answer. Every chain read
there answers at once; it never waits for a confirmation.

The asset store is given back by the conversion's `digest/` state, whatever
the cause. With no row, or one retracted before anything was staged, nothing
is due there. A staged, confirmed or retracted row has what retract
quarantines quarantined (all that confirm imported, or what of a staged row
the store holds) and, to bitcoin at both sides, the parent's joint records
written back as they were before the transition while the parent output
reads unspent; a parent spent, or one the chain cannot prove unspent, keeps
them spent, since that close is the engine's to recover. After a confirm the
`era/` head is marked `ended: 'stuck'`. To an asset, the quote giver's
selected anchors that a confirm's transition spent cannot come back in this
version, since the store never clears `spent`: they are listed in the revert
row and said once to `onError` (`ERR_BEIGNET_LN_CONVERSION_REFUSED`, "Asset
conversion revert left asset inputs spent by an undone confirmation"), and
their units stay on chain under the giver's keys with their proof files
kept, out of every balance, until a core un-spend (#218). A reverted attempt
keeps every part, its withdrawal receipts above all, for the settle of a late
confirmation that follows.

The giver's units come back at the first pass, and its coins at once unless
a cancel it signed may still confirm. When another conflict ended the
conversion, the stored cancel is broadcast at each pass, at its stored fee,
which is at least the candidate's whole fee, until it, or a spend of one of
its inputs, is buried at the larger of the conversion's lock depth and six
blocks; then the coins of both tags come back. Nothing is sent over a spend
of one of its inputs by another of the wallet's transactions, and the coins
stay frozen until that spend is buried at that depth. After a confirm, the
cancel's added coins were already released at the confirm. Once a revert row
is on disk the attempt's funding signature, verify, confirm and cancel
refuse ("Asset conversion attempt was reverted"), and an abandon of it writes
nothing.

A conflict revert's candidate can still confirm: a reorganisation deeper
than the six blocks the revert counted can bring it back. The engine then
holds the channel and never adopts the candidate, so the host settles it
itself, past the larger of the conversion's lock depth and six blocks. To
bitcoin the quote giver's withdrawals are imported; to an asset the funding
and the giver's change; and the giver's spent asset inputs leave the
balance: to bitcoin the parent's joint records at both sides, and to an
asset every record at the giver's selected anchors, which the revert had
released, is quarantined, as the freighter marks a spent anchor. A selected
record a wallet send spent after the release is said once with its
outpoint, and the freighter finds that send's outputs spent. The channel
stays held, with no balance coming back to it, and the units the conversion
moved to the taker's side stay in the held channel. No `era/` head is
written, and no coin is released or frozen but by the anchor protection
every import takes (an imported anchor the Bitcoin wallet lists is frozen
under its tag, as at a confirm). The settle is said once to `onError`
("Asset conversion candidate confirmed after its revert, and its outcome is
imported").

The settle runs from `resume()`, with the option on, after the revert's
pass: the listing's hold is its cue (each channel the engine lists with its
conversion held, or as `ERRORED`, since a newer attempt can hide the hold),
and the host's own chain reads are its proof. An app's start runs
`resume()`, so no other trigger is needed. Unlike the revert's, these chain
reads can wait for a confirmation; they run outside the wallet lock, and
`resume()` does not wait for them. A settle staged at a block that a later
reorganisation removes is followed to the candidate's new block when the
records it makes there are the same, and its files are written again there;
otherwise it is said once and left. A candidate whose parent closed, or a
stuck one, that confirms after a reorganisation deeper than six blocks is
not settled in this version.

One end is never told: an adopted, reconciled conversion whose parent output
a commitment spends six deep with no input conflict writes neither of the
engine's end rows (beignet#2278), so its reservations stay held: the giver's
coins and, without a confirm, its units and the cancel's coins.

Another end is never told: a released conversion whose candidate confirms
and whose channel is then closed on the candidate's own branch before the
lock. The engine keeps that release, never confirms or reverts it, and once
it has seen the close it never adopts, so each host settles its own part
itself. The pass runs from `resume()` after the re-anchor: the listing is
its cue (each attempt it names `funded` or `released` on a channel it lists
`CLOSED` or `FORCE_CLOSED`), and the host's own chain reads are its proof:
the candidate buried at the larger of its lock depth and six blocks, and
its funding output spent. Confirm's transition is then repeated over this
side's own part, with each file rebuilt at the candidate's block: to an
asset the quote giver's selected records leave the balance as spent and
its asset change comes in; to bitcoin the parent's joint records are marked
spent at both sides and the giver's withdrawals come in. The attempt's
units and the coins of both its tags are released, and a `closed/` row ends
the record at either side; the taker to an asset writes nothing else. The
row is staged before the asset store's write, and from then on confirm,
verify and the cancel refuse ("Asset conversion attempt ended by a close of
its candidate"); the end is said to `onError` with the same text, once at
each block it settles at, and a `closed/` row this build cannot read is
said once ("Unreadable asset conversion close") and never written over. The
funding's records are the close's, claimed by the era as above. A
conversion with a `digest/` row is never taken: a confirm ran, and a
retraction's outputs are the re-anchor's. If the candidate's block leaves
the chain, the giver's imports are quarantined again and the row keeps the
end without a block; they come back once the candidate is buried in its
next block. As with the re-anchor, each later pass reads the row's block
header, and a header read that fails counts as moved. The pass runs on
regtest only and never for a channel restored from a backup, and a process
that ends at any step is finished by the next pass from the row. A channel
the engine lists `ERRORED`, as a hold or a data loss does, is not cued. The
pass takes the depth as final, as the revert does: after a reorganisation
deeper than it the record stays ended, the giver's selected records stay
spent and its coins are no longer frozen, so a wallet send can end the
candidate. The funding output also reads spent while a close is only in the
mempool; if that close never confirms, the record stays ended, and the
engine, which could then adopt, is refused verify, so the channel can only
be closed again.

With the option on, the host hands the engine all fifteen of its conversion
members, and the engine converts channels for it. A node whose wallet is of
generation 6, which the engine allows on regtest only, advertises bit 463,
the conversion's optional feature bit, in its init; a node of generation 5
advertises nothing new and converts nothing. Such a node opens and accepts
plain final channels with a peer of generation 6 that advertises the bit
too, offers `startConversion` and answers a peer's conversion terms. Its
`cancelConversion` works, while `bumpConversion` refuses ("Asset conversion
host cannot bump a conversion"). It calls the lock members, and the quote
giver's timeout cancels a released candidate at each block; a timeout cancel
asked before `start()` with no kept answer is `NotReady`, which ends the
engine's automatic cancel for the rest of the process, so a daemon that sees
a block before the service starts runs without it. Every start tells the
abandons, the dropped attempts and the reverts the engine recorded, and the
engine broadcasts a released candidate again until it confirms, and sends
`splice_conflict` to its peers.

What an app then sees: the service's `quoteConversion`, `startConversion`
and `conversionStatus` reach real conversions; a channel's conversion is
listed in states beyond `pending` and `withdrawn`; the engine's
`CHANNEL_ERROR` texts come, and a channel it holds is listed `ERRORED`;
payments, splices and the cooperative close of a channel are refused while
its conversion holds it quiet or its candidate is released; and the init
carries bit 463. After an adoption the host's view and listing of the
channel follow its new type, and payments run over it (see the private
splice profile above), and so do splices. The restore also
takes a store
holding only the conversion rows an abandon or a revert wrote before the
service started (above). The option is regtest only, and apps may turn it
on there, within
[its limits](./lightning-limits.md#converting-a-channel-on-regtest). Not
covered yet is how an app's Bitcoin wallet reaches a convertible channel: a
plain final channel opened just in time at the asset type's parameters (see
[Converting a channel on regtest](#converting-a-channel-on-regtest)), a
migration of existing wallets, and final wallets on mainnet.

A conversion's quote giver funds it from its own wallet: always at least one
native witness coin (P2WPKH or P2TR), chosen as a channel's funding chooses
them (largest first, from the confirmed coins first), the contribution and,
to bitcoin, the withdrawal's sats, and the whole funding fee at the agreed
feerate, within the flat fee the taker pays; its change goes to the
wallet's own taproot key, and a change below the dust floor goes to the
fee. When its coins do not fit,
or the fee would pass that budget, the giver refuses
(`ERR_BEIGNET_LN_CONVERSION_REFUSED`), as it refuses histories whose proofs
would pass the engine's 4 MiB; the taker adds nothing. The giver's units and
coins are reserved under the attempt while it lives, so its conversions
freeze spendable native witness coins. A funding takes small coins only
when the larger confirmed coins do not pay, so a primary that must keep
claim fee coins (`requireFeeCoinsToSettle`) keeps a large confirmed coin,
or keeps the fee coins frozen or apart. Attempts a process left before
their funding signatures are abandoned, and their coins
and units released, at the first start after the node binds; a service
closed and started again, or a host closed and bound again, on the same
node keeps its attempts. A downgrade to a build without this keeps the
reservations of an attempt the engine never recorded until this build
starts again, and a downgrade to a build before `retainConversionExits`
keeps those of an attempt it retained the same way.

The host prunes what an ended conversion leaves that nothing reads again,
at the first start after the node binds and at each `resume()`. An attempt
that ended before its funding signatures leaves a small record of its end,
which goes once the releases it owed are done and no other conversion row
names it. A quote's use row, which keeps the quote to one attempt, goes
once the quote book has let the quote go, whatever became of its attempt.
Neither goes while a call of that attempt, or a verify of that quote, is
still running in the process. What stays: a giver keeps one small quota
row for each channel it ever quoted, and a released conversion keeps its
record and its parts for good, since its claims, its backup rows and its
holds read them, so a primary's work at each payment round, splice and
listing still grows with every conversion it ever ran, across its channels
([#234](https://github.com/coreyphillips/ts-tap/issues/234)). A backup is
the same with the prune as without it. Three things change where they
show. A peer that reuses an attempt ID after its record went is refused
for the quote the ID commits to, "Asset conversion quote was used", where
it was refused "Asset conversion attempt was abandoned". Once the quote
expires, the engine refuses the terms as expired before it asks the host,
as before. Only a host whose clock runs ahead of the engine's can refuse
them first, with "Asset conversion names no conversion quote of this
peer", once its book has let the quote go. A quote ID a taker reuses
after the old quote's use row went starts a conversion as a new quote,
counted toward the channel's 24 a day. And `conversionStatus` keeps the
host's block of the attempt each channel lists; after a restart, an older
attempt whose record went shows none.

With the option on, the service has the calls of the conversion's taker,
the wallet that asks its primary for a conversion quote and starts it.
`quoteConversion({ channelId, asset?, feeRate, lifetimeSeconds? })` asks
the channel's peer for one: to an asset over a plain channel, `asset`
naming the asset ID to buy, and to bitcoin over a channel of the private
splice profile, for the asset its ledger holds. `feeRate` is in sat/vB, as
an open takes it, and prices the fee at `ceil(250 * feeRate)` sat/kw, from
253 to 100,000; the quote lives `lifetimeSeconds`, 120 by default and 30
to 600. It gives the quote's ID, its rate, the flat fee `feeSats` (the
taker pays it whatever the funding weighs), `expiresAt` and an `estimate`
of the units and the msat the trade moves at the balances the node lists
now: the rate and the fee are firm, the amount is not. For a taker that
opened the channel the estimate can be a few units high: the node lists no
commitment feerate, so it prices that side's share of the commitment fee at
253 sat/kw, where the start takes the channel's own. Each quote the
primary gives counts toward its 24 a day for the channel and holds the
channel's one live quote until a start uses it or `expiresAt` passes, so
an ask before then is refused (`ERR_BEIGNET_LN_NO_QUOTE`). While it lives
it is also one of the 8 live quotes the primary gives this wallet,
conversion and payment quotes together; once the primary has recorded its
start, it is not. A balance that no rate makes worth trading is refused before the
ask ("Asset conversion has nothing to trade"), and one the quote's rate
makes worth nothing is refused after it, with that quote spent.
`startConversion({ channelId, quoteId })` starts the conversion under a
quote this wallet took, unused and unexpired, and converts the whole
balance at its rate and fee. It resolves once the engine has sent the
terms, with the attempt, the terms digest and the exact `trade` read from
the terms this side confirmed (`units`, and `bitcoinMsat`, which the fee is
in), or without `trade` when an abandon took them first.
`conversionStatus(channelId)` is undefined while the node lists no
conversion of the channel, and otherwise the engine's status of its newest
attempt (`engine`, unchanged) with this wallet's record beside it (`host`:
its state, role and quote). `host.trade` shows while the terms this side
confirmed are kept: the record keeps the quote's rate and, to bitcoin, the
units the taker sells beside them, so the trade stays after the book lets
the quote go; an abandon deletes the terms and the trade with them. A
record an earlier version wrote shows it only while the quote is kept too,
one to three minutes after the start, and to bitcoin only while the
channel's current ledger is at the parent's state: none once its conversion
confirmed, or while the channel is held. A `reason`
in either is the peer's text when the peer ended the attempt: data, never
to be trusted. Each call refuses first a closed
service (`ERR_BEIGNET_LN_NOT_READY`) and a host without the option
(`ERR_BEIGNET_LN_UNSUPPORTED`). The quote and the start then refuse early,
in this order and in the engine's own words where it has them, what the
engine would refuse later: a channel the node does not list
(`ERR_BEIGNET_LN_UNKNOWN_CHANNEL`), a peer not connected
(`ERR_BEIGNET_LN_PEER_OFFLINE`), for the start a quote it cannot start
(`ERR_BEIGNET_LN_QUOTE_EXPIRED`), then with
`ERR_BEIGNET_LN_CONVERSION_REFUSED` a conversion in progress, an HTLC, a
pending asset payment change, an asset update not delivered or a round in
progress, and to bitcoin a ledger the host cannot convert and histories at
the channel's funding output whose proofs would pass 4 MiB ("Asset
conversion proofs would exceed the 4 MiB limit"). The engine's
own refusal of a start is `ERR_BEIGNET_LN_CONVERSION_REFUSED` with its
text, and its "Asset conversion host declined the terms" says this
wallet's reason instead when the decline was this start's. A node whose
wallet is not of generation 6 converts nothing, and the engine refuses every
start there ("Asset conversion is not offered by this node"). It is regtest
only, as generation 6 is, and apps may call it there, within
[its limits](./lightning-limits.md#converting-a-channel-on-regtest).

### A cooperative close on regtest

Set `dualFunding.assetClose` to true with `assetSpliceRecovery` and
`assetSplicePayments` to close channels of the private splice profile
cooperatively. It needs an engine that names `assetClose:v1`, among its
surfaces or as declared, as Beignet 0.47.1 and later do; the host refuses it
on any other engine, and without `assetSpliceRecovery`. It needs
`assetSplicePayments` too: the host takes the option without it, but the
service then neither lists these channels nor closes them, by force either.
It is regtest only, and apps may turn it on there. Left out or `false`,
nothing changes. The option needs these from the engine:

| Option | Needs | The engine names |
| --- | --- | --- |
| `selectSplice` | a dual funding policy | `assetSplice:v1` |
| `assetSpliceRecovery` | `selectSplice` | `assetSpliceRecovery:v1` |
| `assetSplicePayments` | `assetSpliceRecovery` | `assetSplicePayments:v1` |
| `assetConversion` | `assetSpliceRecovery` | `assetConversion:v1` |
| `assetClose` | `assetSpliceRecovery`, and `assetSplicePayments` for the service's close | `assetClose:v1`, as a surface or as declared |

With the option on, `closeChannel({ channelId })` closes such a channel, and
the peer can start a close too. Each side's units go to its own taproot output
of 330 satoshis, and its bitcoin to its own address, for this wallet a taproot
address. Bitcoin too little for an output of its own stays with the units. The
channel's opener pays the fee. When the other side holds units
and less than 330 satoshis, the opener also lifts its output to 330.

A channel's `recovery` is `pending` from the moment a close is asked for or
seen. Once the close is 6 blocks deep the wallet brings its units back by
itself, and `recovery` is `complete`; no call of `recovery.resume()` is
needed. The row's `assets` keep the last figures of the channel. A side that
held no units is `complete` as soon as the channel is closed.

`closeChannel` refuses a close this wallet could never finish before it asks
the engine, and the channel stays open:

- `ERR_BEIGNET_LN_CLOSE` with the reason `state`: a close of the channel was
  already imported, the channel has too many unfinished closes, or its ledger
  cannot be used. `details.permanent` is `false` when this can pass, as while
  a reorganisation is reconciled.
- `own-shutdown`: the wallet has no key for the taproot address the close
  would pay.
- `anchor-unfunded`: the channel's opener cannot pay for a close even at the
  lowest feerate.
- `ERR_BEIGNET_LN_RECOVERY`: the wallet was restored from a backup.
- `ERR_BEIGNET_KEY`: the Bitcoin wallet does not watch taproot addresses.

`closeChannel({ channelId, force: true })` makes none of these checks. It is
the way out when a cooperative close cannot finish.

`LIGHTNING_REGTEST_ASSET_CLOSE=1 npm run regtest:lightning` runs
`examples/lightning-asset-close-regtest.ts`: two wallets open a channel of
the profile, close it cooperatively with both wallets' bitcoin paid to
taproot addresses of their own, bring their units home 6 blocks above the
close, have tapd verify and read each holder's proof at the close, and spend
the units.

Keep the option on until every close is imported. See
[what a close of this profile does not cover](./lightning-limits.md#a-close-of-the-private-splice-profile).

### An invoice paid in parts

A payer may split a payment whenever the invoice lets it. A payment that
comes through a primary then reaches the wallet as one asset HTLC for each
part, under one payment hash. Every host sets `receiveInParts: true` in
the engine's configuration, so the engine collects such HTLCs from the
quote's peer into one set, has the wallet value each, and settles them
together once the values reach the total the payer declared. The engine
needs `receiveInParts` among its surfaces, as Beignet 0.45.0 names it:
`assetLightningSupport()` asks for it, and on an engine that does not name
it `createAssetLightningHost` refuses with `ERR_BEIGNET_LN_UNSUPPORTED`.

- **What an invoice offers.** The engine offers basic_mpp on an asset
  invoice only where it can collect the parts: no hold invoice, a hint
  that ends at one peer, and that peer's asset channels holding two HTLCs
  at once toward the wallet. `createInvoice` lets it (`assetInvoice: {}`)
  unless the caller passes `inParts: false`, for a peer that does not
  forward the parts of one payment under its quote, or one unit at the
  quote's rate is worth at least the carrier of the peer's asset channels
  (the smallest, since a part may come over any): there a part could come
  short of what it declares by more than the carrier it brings. In both
  cases it asks with `assetInvoice: { inParts: false }`. `inParts` of the
  invoice's view says whether the string the engine returned offers
  basic_mpp. An `inParts` that is neither `true` nor `false` is refused
  with `ERR_BEIGNET_LN_INVALID` before anything is kept, and nothing new is
  stored for it.
- **What each part is worth.** Each HTLC that pays an invoice that offered
  basic_mpp, a part or the whole, is valued at what its onion declares it
  delivers. It is refused when it declares nothing, and unless its units
  are at least what that amount comes to at the invoice's rate, rounded
  down. So a part falls
  short of what it declares by less than one unit, which the wallet
  carries and the carrier the part brings is worth more than, and no part
  takes an allowance meant for another: the set completes only once the
  declared amounts reach the payer's total. The parts reserve against the
  quote's fill, and one past it is refused
  (`ERR_LIGHTNING_QUOTE_EXHAUSTED`). A part asked about again, after a
  restart or in another order, gets the same value and its one
  reservation; one whose reservation still stands is valued while the
  service is not running, since the engine collects a set anew as its
  channels come back.
- **What is said.** Each HTLC that settles comes to `onEvent` as an
  `invoice` event with `status: 'paid'` and the `receivedAssetAmount` of
  that moment, so a payment in three parts is said three times, rising.
  `receivedAssetAmount` can end under `assetAmount` by up to one unit for
  each HTLC that paid the invoice: each part rounds down on its own, and
  the face itself can come back as a unit less.
- **A part lost on the chain.** The engine never gives up a set it
  committed: each part is settled in its channel or claimed on the chain.
  A part the payer takes back on the chain after the node revealed its
  preimage, or a single HTLC lost the same way, is reported failed with
  `preimageRevealed`. Its units leave the invoice's received row for a lost
  row of the invoice (`tap/channel/v1/lost/`), its reservation stays
  settled when it had settled, and an `invoice` event says
  `status: 'lost'` with the lowered `receivedAssetAmount`. The invoice
  reads `paid` while units stay received, and `lost`, never `open` again,
  once none does. A primary's incoming leg lost that way is the forward's
  (`loss: true` on its `forward` event) and changes no invoice: no invoice
  row or event is written, its reservation stays settled when it had
  settled and ends failed while still reserved, and nothing is written
  down as unmatched or said to `onError`.
- **Going back.** Nothing new is stored but the lost row. A library before
  this change sets no `receiveInParts`, so the engine fails back the parts
  of an invoice that offered basic_mpp: a host goes back only once such
  invoices have expired. On a primary, an older library refuses a second
  ask about a part and releases it, so the part fails back, and matches a
  part's end by its circuit. An older library writes a lost HTLC down as
  unmatched and keeps counting its units as received. It knows nothing of
  the lost rows (`tap/channel/v1/lost/<hash>`): its prune leaves them, and
  this library prunes only the rows of invoices it still holds a record
  of, so they stay in the store for good. It reads an invoice whose every
  HTLC was lost as paid with nothing received, since the engine's record
  of the payment says it settled.

### A payment sent in parts

Every host sets `sendInParts: true` in its attachment, and
`assetLightningSupport()` asks for `sendInParts` among the engine's
surfaces, as Beignet 0.45.0 names it: every asset HTLC the wallet sends
takes the engine's path for parts, a payment of one HTLC as a set of one.
A payment of one HTLC keeps its call, its record and its event; a
channel's refusal at the add now rejects with
`ERR_BEIGNET_LN_HTLC_NOT_ADMITTED`.

`quotePayment` splits a payment only when one HTLC cannot carry it over
any channel: none holds the units it takes at the rate of its peer's
quote, no route carries it whole within the fee limit, or the peer
refuses to price it whole for its size (below). And only when the invoice
offers basic_mpp and carries a payment secret, and is not an invoice of
the peer's own that names a quote this wallet gave it; otherwise one HTLC
is refused as before.

- **One peer.** First one HTLC, over every channel in the order the wallet
  tries them, whatever its peer, as before: the payee's channels first,
  then the channel that holds the most, each priced by a quote of its own
  peer. Failing that, the parts go over the asset channels of one peer:
  the first, in the order of what its channels with a slot and a carrier
  hold together (the first is the peer `paymentLimits()` names), whose
  channels carry the payment at the rates of its own quotes, never at
  another peer's. A `channelId` given to `quotePayment` pins one HTLC and
  every part to that channel.
- **The fewest parts, at most 8** (`MAX_ASSET_PAYMENT_PARTS`). A channel
  takes a part while it has a slot, the peer's `max_accepted_htlcs` and the
  engine's default of 8 asset HTLCs it offers at once less those it offered
  that are pending or committed, as the engine counts them (one settled or
  failed that waits for the peer's final revoke takes no slot), and while
  its bitcoin covers one more carrier and the commitment fee each HTLC
  past the first adds, 172 weight units at twice the feerate of the
  channel's commitments as the engine keeps it:
  the rate the side that opened the channel committed to, or a higher one
  an update of the fee stages, counted whichever side opened it. A channel
  whose feerate cannot be read takes one part. A route that carries no
  more than some amount caps each part: the parts are then the fewest
  whose routes carry them, and each part pays at most its share of the
  fee limit.
- **As even as the channels allow.** Each part's value is as near the
  payment over the number of parts as its channel's units permit, the rest
  spread over the others, an odd millisatoshi to the first part. A part
  goes on each channel, the fullest first, and a channel takes a second
  only when a route's limit asks it. No small last part is left: behind
  the same primary such a part could be refused.
- **One quote, or one a channel.** A quote is asked after the routes it
  prices, for what they carry together, of the peer whose channels they
  leave on. A quote a peer gave in the call serves that peer again when
  it covers what the routes carry: the quote of the whole payment prices
  its parts unless a hop charges a base fee, and otherwise a second quote
  is asked for the parts and the first lapses unspent. No peer gives a
  call more than two such quotes: where a third would be needed, that
  channel or that peer is passed over, its refusal
  `ERR_BEIGNET_LN_PAYMENT`. A peer that refuses is asked again for its
  next channel, as before, so a call asks it once for each of its
  channels a route leaves on, and a split passes over a peer whose last
  answer in the call was no answer, or a refusal other than one for its
  size.

  A refusal for its size is a reject with code 2, a minimum fill not met,
  or code 4, a fill-or-kill the peer cannot fill. A tapd peer (v0.8.8)
  prices a payment only up to what the wallet's largest single channel
  with it holds at the quote's rate, whatever the wallet's other channels
  with it hold, and refuses a quote for more with code 2. A split through
  a peer that refused the whole for its size, or that so refuses the
  split's own quote for its parts, goes under a quote a channel. Each
  channel the parts use is asked one quote for what the routes of its
  parts carry together, in the order of the parts, and its parts go under
  it. All are asked before anything is sent. The parts are placed first
  at the rate of a quote the peer gave in the call or, with none, over
  every channel of the peer, one part each where the route limit allows,
  never in fewer than two. With no rate, parts that the route limit makes
  more than the channels are raised to the next multiple of the channels,
  as many on each, where that is at most 8 parts, the channels' slots and
  carriers take them and each part has a route within its share of the
  fee limit, and otherwise stay as placed. Each quote is for what its
  channel's parts carry, which a peer that prices up to the wallet's
  largest channel with it prices when that is within the largest channel;
  parts spread evenly are within it whenever the payment, shared evenly
  over the channels, is. The parts are placed once more, at the dearest
  of those quotes' rates, when a channel does not hold its parts' units
  at its own quote's rate, or when that takes fewer parts: a channel
  whose quote covers its new parts keeps it, and any other is asked once
  more. There is no third, so no channel is asked more than two quotes a
  call. A refusal in the first placing ends the split over the peer, and
  the quotes it had given lapse unspent. When the second placing cannot
  be made, one of its quotes is refused, or its channels do not hold its
  units, the first is returned where its own channels hold its units and
  its quotes have at least 20 seconds left, the time a payment in parts
  starts with; with less, `quotePayment` rejects with
  `ERR_BEIGNET_LN_QUOTE_EXPIRED`. A primary of this library prices a
  payment over the peer's channels together and refuses with code 1, so a
  split through it goes under one quote, as before.
- **The payer bears the rounding.** Each part carries the fewest units
  worth at least what its route asks the first hop to carry, at the
  quote's rate (`lightning.quotePartUnits`): under a unit a part more than
  one HTLC of the whole would carry. A quote to pay takes any units at or
  above what its millisatoshis come to at the rate, rounded down. Under a
  quote a channel, a part alone under its quote whose route carries the
  quote's fill carries what one HTLC of the quote does, rounded down: a
  primary of this library takes it as the whole of its quote, and a tapd
  peer within its allowance of one unit.
- **What the quote says.** `parts`, 1 for one HTLC; `channelIds`, each
  part's channel in the order they are sent; `quoteIds`, each part's
  quote in that order, `quoteId` for every part of a payment in one
  quote; `carrierMsat`, their carriers together, which leave with the
  payment beside the fee and outside `maxFeeMsat`; `assetAmount`, the
  units of every part; `milliSatoshi`, what the routes carry together;
  and `feeMsat`, what they charge. Under a quote a channel, `quoteId` is
  the first part's quote, which names the payment, `assetRate` its rate,
  `expiresAt` the end of the first of the quotes to end, and `priced`
  false when any of their rates is the nominal one.
- **Refused with nothing sent** when the units, the slots or the bitcoin
  of the peer's channels fall short
  (`ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND`, with `details.partsNeeded` when
  it is the slots or the bitcoin), when the routes would take more than 8
  parts (`ERR_BEIGNET_LN_PAYMENT`, `partsNeeded: 9`), when a part would
  carry as many units as one HTLC of the whole, and when a part under a
  quote of several parts would carry as many as one HTLC of that quote's
  fill, which a primary would take as the whole of its quote. A quote a
  channel the peer refuses rejects with its refusal,
  `ERR_BEIGNET_LN_NO_QUOTE` with `details.peerCode` and
  `details.peerMessage`. Under quotes a channel with no rate known, parts
  that the slots and the bitcoin of the peer's channels cannot take reject
  with the peer's refusal for its size: with no rate the wallet cannot
  tell whether more slots or bitcoin would carry the payment. Quotes a
  channel that come to more units than the channels hold, where their
  slots and bitcoin take the parts at the quotes' rate, as when the peer's
  price moved between the two placings, are refused with
  `ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND`, "the quotes of the peer came to
  more units than its asset channels hold: ask for its price again",
  without `partsNeeded`. Where no peer's channels carry the parts, the
  refusal is that of the first peer tried.

`payInvoice` starts a payment in parts only with at least 20 seconds left
of its quote, or of the first of its quotes to end; otherwise
`ERR_BEIGNET_LN_QUOTE_EXPIRED`, and the payment is quoted again.
Everything is checked before the first part is sent: each of its quotes,
held, unspent and unexpired (`ERR_BEIGNET_LN_QUOTE_EXPIRED` otherwise),
each part's route again, what the routes of each quote's parts carry
against that quote, the units of every part against `maxAssetAmount`,
and each channel's units, slots and carriers. Then each part in turn, in
one synchronous step: its units reserved under its quote on the HTLC id
it is to take, the part written into the record, and the part sent with
its quote's ID in its records, declaring the payment's total. The first
part is written as a payment of one HTLC is, with the check that the
invoice is not paid or being paid; each later part is written into that
record.

- **One try.** A part is never sent again. A part refused before it
  entered its channel, by its reservation, or because the quote was spent
  has its reservation let go of and its entry removed, and no further part
  is sent: the parts already out fail by the payee's timeout. A part whose
  call fails after its HTLC entered the channel stays, with its
  reservation, and the sending stops too. `payInvoice` rejects only when
  the first part is refused; otherwise it resolves `pending`, with
  `parts` under `planned` and why it stopped in the record's `stopped`.
- **The record.** One record a payment hash: `channelId` and `htlcId` are
  the first part's, `assetAmount` the units of every part sent, and
  `parts` lists each part with its channel, HTLC id, units, value and
  status. The payment completes at the first part that settles, with the
  preimage, and fails once no part is pending and none settled. Each
  part's end is written on its own entry whatever the payment's status: a
  complete payment keeps the figures it completed with. The engine's
  failed record does not end it while a part may still settle, since a
  cancel or a part's expiry fails the engine's record whole. A part the
  engine never sent fails on its own entry and lets go of its reservation,
  and the payment reads `neverSent` only when no part was sent. A record
  without `parts` reads and ends as before.
- **What is said.** `payment(hash)` has `parts`, the HTLCs the try went out
  as, and `planned`. One `payment` event a payment, with `parts`, on the
  end of the part that ended it; each HTLC's end is still told on its own.

What may refuse a part that the payer cannot see:

- The engine's own bound on the asset HTLCs it offers on one channel at
  once (`maxHtlcs`) cannot be read: a host that lowers it under 8 has a
  part past it refused before anything of the part is recorded, with
  `ERR_BEIGNET_LN_HTLC_LIMIT`. For the first part `payInvoice` rejects
  with nothing sent; for a later part the sending stops, and the payment
  resolves with the parts already out.
- A daemon's per-payment spending limit judges the parts together at its
  gate, so a later part can be refused there.
- A second quote can be refused by the primary's `maxUnitsIn` or by its
  8 live quotes a peer, the first quote counting until it expires. Quotes
  a channel are asked only of a peer that refused one for its size, which
  a primary of this library never does; a tapd peer holds each to its own
  cap, which the parts under it stay within.
- Over channels of the private splice profile each part pays the primary's
  base fee out of its share of the fee limit, and `maxSend` counts units:
  the amount they buy is less the route's fee, which `quotePayment` states
  as `feeMsat`. A channel whose free units are worth less than the
  primary's base fee over its share of the fee limit carries no part of it.
- A part bound for another wallet behind the same primary, asset in and
  asset out, also has to pay its own carrier at the primary's mid on its
  outgoing leg (see [a primary](#a-primary)). The wallet splits into the
  fewest parts and cannot see that rule: a part the primary refuses ends
  the payment, as any refused part does.
- A payer that rounds each part's units down, as another implementation's
  sender may, has every part refused by a primary of this library.
- On a channel the peer opened, the commitment fee each further HTLC adds
  is the peer's to pay, and the engine keeps room in the peer's balance
  for one more HTLC only. A second part over such a channel (a split a
  route's limit asks for) can be refused at its add when the peer's
  balance does not cover that fee; the sending then stops with the first
  part out.

Going back to a library without parts: stop paying with assets, wait until
no asset channel lists an `offered` HTLC and every payment record with
`parts` has ended (a primary: until no forward with an asset leg is in
flight), then go back. Before that an older library would end a record on
its first part alone, pay a quote's row that lists parts as one HTLC, and,
as a primary, refuse every part.

Going back to a library without quotes a channel: stop paying with
assets, and wait until no payment in parts is pending and the pay quotes
have expired (a pay quote lasts a minute by default). An older library
reading a quote's row whose parts name quotes a channel sends nothing: it
puts every part under the first quote, which covers one channel's parts,
and refuses, before any part is sent, routes that carry more than the
quote covers (`ERR_BEIGNET_LN_PAYMENT`).

### A primary

A primary is a node that converts between bitcoin and an asset for the
wallets behind it: a wallet that holds the asset in a channel with the
primary is paid by a payer who pays bitcoin, pays a bitcoin invoice with
its units, or pays another wallet of the primary in the asset. Each
conversion is priced by a quote the wallet asked the primary for, and the
primary forwards the payment against that quote.

```ts
const host = createAssetLightningHost({
	store,
	hrp,
	fixedOutputFees,
	forwards: true
});
// Once the engine has bound its node:
const service = host.start(adapter, {
	fetchProvenance,
	forwarding: true,
	primary: {
		assets: [
			{
				asset: { assetId },
				// The application's mid, in units per BTC, read at each quote.
				rate: () => ({ coefficient: 100_000_000n, scale: 0 }),
				spreadPpm: 5_000,
				maxUnitsOut: 1_000_000n,
				maxUnitsIn: 1_000_000n,
				lifetimeSeconds: 600
			}
		]
	}
});
```

A connected wallet can call `service.listPeerAssetIds(primaryPubkey)`
before opening a channel. The primary replies privately with the explicit
asset IDs in its current price policy. Group keys and the Bitcoin sentinel
are omitted. An ordinary wallet or a primary configured with `assets: []`
replies with an empty list. An offline peer raises
`ERR_BEIGNET_LN_PEER_OFFLINE`. A peer that ignores discovery times out.

To change the offers on a running primary, assign a new array to
`primary.assets`. Discovery and new quotes use that list. If the
replacement fails validation, the host reports the error through
`onError` when provided and offers no assets until a valid replacement.

To receive units over a funded channel, pass the selected ID and the same
primary to `quoteInvoice`. The RFQ supplies the rate, amount and expiry.
`createInvoice` uses the accepted quote to build the invoice route hint.
If the primary has withdrawn the ID by the time it receives the RFQ, the
quote request fails with `ERR_BEIGNET_LN_NO_QUOTE`. The wallet can ask
for the list again. Discovery carries no channel ID, funding outpoint or
balance. With the payments option, its terms page carries the primary's
forwarding terms.

The host uses two private, optional Lightning message types. A request
(`54991`) contains page kind `1` in one byte and a fresh 16-byte token.
A reply (`54993`) echoes the header followed by up to 2,047 ascending
32-byte IDs. After a full page the wallet sends another request with the
last ID appended as an exclusive cursor. A shorter page ends the read.
The wallet accepts each reply only from the requested peer with the
matching token. It allows five seconds for a read, up to eight concurrent
reads and up to 65,536 IDs per read (the terms page: two seconds, one read in
flight per peer). A failed read returns an error. With
`dualFunding.assetSplicePayments` on, a request of kind `2` (17 bytes) asks
for the primary's forwarding terms, and the reply carries its base fee and
proportional fee (u32 each) and CLTV delta (u16, at least 40), or nothing
when it states none. A wallet reads it before it makes an asset invoice whose
hint ends over a channel of the private splice profile, and waits at most two
seconds. `service.peerForwardingTerms(peer)` reads it for the app. A refused
read is said to `onError`, and the invoice names the last terms that peer
stated, or lnd's defaults; with channels of both kinds, each field of the hint
is the larger of the overlay channel's terms and the page's.

```ts
const ids = await service.listPeerAssetIds(primaryPubkey);
const selectedId = await chooseAsset(ids);
if (selectedId) {
	const quote = await service.quoteInvoice({
		peer: primaryPubkey,
		asset: { assetId: selectedId },
		amount: units
	});
	const invoice = await service.createInvoice({ quoteId: quote.quoteId });
	showInvoice(invoice.bolt11);
}
```

- `forwards: true` puts the engine's `prepareForward` and
  `onForwardLegResolved` on the attachment. It needs `fixedOutputFees`,
  since the engine refuses a forward with an asset leg without a fee coin
  pool, and an engine whose `AUXILIARY_CHANNELS_API.surfaces` names
  `prepareForward`: otherwise `createAssetLightningHost` refuses with
  `ERR_BEIGNET_LN_INVALID` or `ERR_BEIGNET_LN_UNSUPPORTED`. From Beignet
  0.44.0 the engine takes such a forward only while the fee coins ready
  pay to claim it with every other spend that has a deadline
  (`getFixedOutputFeeStatus().reserve`), so a primary that has just
  started refuses forwards with an asset leg until its first coins are
  made and confirmed, which it does on each block. A host made without it
  hands the engine no forward hook, and `start` refuses `forwarding` and
  `primary` as before. With `dualFunding.assetSplicePayments` on, a host
  made with `forwards` also tells the engine `requireFeeCoinsToSettle`,
  fixed when the host is made and whether or not a primary is started: it
  settles no payment that ends at it while the sponsor coins of a channel
  of the profile, or the fee coins of a fixed-mode overlay channel, are
  short. A host meant to receive as a wallet is made without `forwards`.
  `host.sponsorStatus()` hands through the engine's read of those sponsor
  coins (needed, ready, shortfall, coin size, rate), undefined before bind
  and on an engine without the read. The engine takes a new HTLC of the
  profile that such a host settles or forwards only while `ready` covers
  `needed` and that HTLC's own coins: 2, and its channel's anchor child's
  (4 in all at 10 sat/vB on a channel with no other HTLC). `shortfall`
  stays 0 below that, and reads 0 with no coin at all, so warn while
  `ready - needed` is below what one HTLC takes.
- `primary` is the price policy (`primaryNodePrice`), per asset ID or
  group key. `rate()` is the application's mid; a throw refuses the
  request, and both rates keep its scale, so give it at a scale fine
  enough for the amounts. `spreadPpm` is what each side is off the mid.
  `maxUnitsOut` and `maxUnitsIn` bound what live quotes may commit the node
  to pay out and to take in, and `lifetimeSeconds` is at most and by
  default 3600. `start` refuses `forwarding` without `primary`, `primary`
  without `forwarding`, and both with `price`. `forwardingTerms` (whole
  fees from 0 to 4,294,967,295 and a CLTV delta from 1 to 65,535, else
  `ERR_BEIGNET_LN_INVALID`) states the node's own `forwarding` config on the
  terms page, at which every channel of the private splice profile forwards;
  left out, wallets name lnd's defaults. `forwardingTerms` is read once at
  start, unlike `assets`: a change takes a new `start`. With the payments
  option, `start` compares it with the node's own policy of each ordinary or
  overlay channel that keeps no override, and says through `onError` each
  field it states below the node's, as wallets' invoices over the profile
  would then be refused there; it never refuses.
- A quote to be paid in the asset (bitcoin in, units out) is priced at the
  bid, lowered so that the invoice's face also covers the carrier the node
  pays with the units. One the wallet asking would refuse as too coarse,
  such as one unit, is refused with `ERR_BEIGNET_LN_RATE_TOO_COARSE`. A
  quote to pay with the asset (units in, bitcoin out) is priced at the ask,
  raised so that the units a payer who rounds down sends are worth the
  payment; the peer's asset channels count together for the units it
  takes, since a payment in parts may come over each of them. A quote
  counts its full fill against the bounds while it is live or while a
  forward holds it, a quote to pay the units its parts reserved where
  they pass what its fill comes to, and each peer's quotes against what
  its channels hold. `maxIssuedQuotesPerPeer`, given to
  `createAssetLightningHost`, is how many live quotes one peer may hold, 8
  by default.
- Each forward is checked against its quote (the asset, the units, the
  rate, the expiry, the peer) and reserved by its incoming HTLC before
  anything is offered. An expired or used quote, a second payment on one
  quote, the wrong asset, units worth less than what the forward asks, a
  part worth less than one unit and a forward over an asset channel the
  onion names are refused. The engine asks again about an HTLC only after a stop, and is
  answered from its reservation, whether or not a primary is started.
- A quote to pay with the asset takes one HTLC of the whole as before:
  the units its face comes to, rounded down, under a quote that holds no
  other HTLC, valued and reserved at the face. Any other HTLC under it is
  a part of a payment a wallet sent in parts: it is valued at what its
  units are worth at the quote's rate, never more than the face, refused
  unless that covers what it asks the node to forward (the engine also
  refuses it below that and the node's fee), and reserved at what it
  forwards, so the parts fill the quote up to its face in what the node
  pays out. A part's units are worth at least what it forwards at the
  ask, and its carrier comes in besides: the primary is ahead on every
  part it takes. A quote takes at most 8 parts that have not failed, and
  refuses the next with `ERR_BEIGNET_LN_PAYMENT`.
- A forward worth at least the face of a quote to be paid pays the whole
  quote. One worth less is a part of a payment a payer split: it carries
  the units its amount comes to at the quote's rate, rounded down, and a
  carrier of its own, over a usable channel with the quote's peer that
  holds them (the one whose carrier is the smallest, the fullest of those,
  so a second ask after a stop takes no larger carrier than its first
  found it pays), and is reserved at what those units are
  worth at the rate, within the quote's fill. A part goes only when it
  pays its own way at the policy's mid now: what it pays covers what its
  units are worth at the mid and the carrier of the channel it goes out
  on. So the primary never pays out more than a part brought, at the mid,
  whoever sends and receives it, and a part has to be a large share of
  the payment: at least about `face * carrier / (carrier + margin)`, the
  margin being the face, less one carrier, less what the quote's units
  are worth at the mid. Each part past the first costs one more carrier
  out of that margin, so beside it at most `1 + floor(margin / carrier)`
  parts of a quote that have not failed go out, with the largest carrier
  of the peer's usable asset channels for the asset. A part that pays
  less, or one past that bound, is refused with
  `ERR_BEIGNET_LN_PRICE_BOUND` before anything is reserved, a failed part
  frees its place, and a forward of the whole quote is never refused by
  either. With no primary started, no policy for the asset, or a mid that
  cannot be read, no part goes, only a forward of the whole quote. At a
  mid of 1,000,000 units a BTC, a spread of 1% and a carrier of 355 sat, a
  quote of 500 units has a face of about 50,860 sat and a margin of about
  505 sat: two parts at most, and every part from 20,955 sat (206 units)
  pays its own way, a smaller one only where it pays nearly a unit more
  than its units are worth.
- With `dualFunding.assetConversion` on (regtest only, within
  [its limits](./lightning-limits.md#converting-a-channel-on-regtest)), a
  started primary also gives conversion quotes (beignet#2151):
  an RFQ quote whose request carries the odd TLV 65,537 with the channel
  and the funding's
  feerate, for an asset ID of a policy entry by its ID or its group. To an
  asset (a buy quote) it is priced at the bid and fills the most units the
  channel's capacity buys; to bitcoin (a sell quote) at the ask and fills
  what every unit of the channel fetches; neither takes the payments'
  carrier adjustment, and each counts against `maxUnitsOut` or
  `maxUnitsIn` but never against what a peer's channels hold for payments.
  A conversion quote a start used is spent: it no longer counts among the
  live quotes its peer may hold (`maxIssuedQuotesPerPeer`), and it still
  counts against `maxUnitsOut` or `maxUnitsIn`, and is kept, until it
  expires.
  A channel has one live, unused conversion quote at a time and 24 in a UTC
  day (`ERR_BEIGNET_LN_PRICE_BOUND`), and one that is not open with the
  peer, has a conversion in progress or does not fit the direction is
  refused. Open is `NORMAL` for a bitcoin channel and `CHANNEL_READY` for
  an asset channel of the splice profile (an asset opening or a converted
  channel); a channel that is splicing, not at depth, held, closing or
  whose peer is away is not open. The taker trades its whole balance at
  the quote's rate when it starts: to an asset the most units its balance
  buys above its reserve and the room for ten asset payments, to bitcoin
  every unit it holds (a giver short of the units' worth and its reserve
  brings the rest on chain, and one that opened the channel also brings
  one payment's share of the commitment fee), and it pays a flat fee of
  `ceil(feerate * 3000 / 1000)` sats, whatever the funding weighs; the
  primary pays the funding's fee from its own coin and keeps the rest of
  that fee. To an asset a giver that opened the channel keeps one payment's
  share of the commitment fee after the trade, and a giver is refused
  (`ERR_BEIGNET_LN_CONVERSION_REFUSED`, "Asset conversion would breach the
  quote giver's reserve") when its output, after the taker's first payment
  and while the taker's next payment is pending, could not pay the recovery
  of the units it would then hold. A conversion quote prices no payment:
  no forward, invoice or payment takes one (`ERR_BEIGNET_LN_PAYMENT`, "a
  conversion quote prices no payment", where one is named). A host without
  the option, a wallet, and an application's own `price` refuse every
  conversion request with `ERR_BEIGNET_LN_NO_QUOTE`, and the application's
  price is never asked.
- The fee and the CLTV delta of a forward are the node's own channel
  policy (`setChannelPolicy`) for its asset channels, and a forward with
  an asset leg needs a delta of at least 40 blocks: the hint of a wallet's
  asset invoice names at least 40 (`ASSET_FORWARD_MIN_CLTV_DELTA`),
  whatever its peer's policy says. A wallet names the policy in its hint
  once it holds the channel_update the primary's node sends it for the
  channel, and lnd's defaults (`ASSET_HINT_DEFAULT_TERMS`) while it holds
  none, so a payer then pays a primary that forwards for less a little more
  than it asks.
- The end of each leg comes to `onEvent` as `{ type: 'forward', ... }`:
  the forward by its incoming HTLC, the leg, its quote, and its units or,
  for a bitcoin leg, what the other leg was reserved at (`milliSatoshi`):
  the quote's face; for a part of a quote to be paid, what the part's
  units are worth at the quote's rate; and for a part of a quote to pay
  with the asset, what the part asked the node to forward, not the face.
  `loss: true` marks an incoming leg
  the payer took back on the chain after the node had paid the outgoing
  one.

### Grouped assets

A channel can hold one fungible asset ID, grouped or ungrouped, or two or
three distinct fungible IDs issued into the same authenticated group.

- For each issuance, pass an `{ assetId, amount }` entry in `assets` to
  `quoteFunding` or `openChannel`. The wallet reads group membership from
  its asset records. An optional `groupKey` must match every issuance.
  A collectible, duplicate ID, ungrouped mixture or unsupported number of
  IDs is refused before the open derives keys or reserves inputs. Assets
  that share an anchor count as one Bitcoin input in the fee estimate.
- The accepting wallet verifies the funding for every ID before calling
  `acceptIncoming` with the assets and their group key. A mixed channel
  has one Bitcoin funding outpoint and a separate funding script key for
  each ID.
- `channels()` lists the amount funded per ID and the aggregate local and
  remote balances. When the current signed local commitment matches both
  totals and the outstanding asset HTLCs, `assets[].local` and
  `assets[].remote` give each side's units by ID, excluding units held
  in HTLCs. A missing field means the split is unknown. A recorded zero
  means the side holds no units of that ID. A closed or missing channel
  can report the split from its last observation. Older mixed-channel
  records can contain only the totals.
- `paymentLimits()` names a grouped channel by its group key. Use
  `asset: { groupKey }` to quote or invoice over a mixed channel. The
  payment can draw on several issuances within one HTLC. A quote or
  invoice naming a specific `assetId` requires a channel funded only
  with that ID. A grouped single-ID channel supports either name. A
  group invoice accepts a payment identified by its member IDs or by the
  group key without its first byte. An exact-ID invoice accepts only units
  identified by that asset ID.
- **What the side that accepts needs.** It verifies every funding input
  before `acceptIncoming` is asked. It needs the input's complete history,
  which it asks `fetchProvenance(proof)` for, as for any asset. For a
  grouped asset it also needs the group shown to be real. That is so by
  itself when the input's history begins with the issuance that created
  the group, whose first proof reveals the group key, and when the
  wallet's own records hold the group or any asset of it. It is not so for
  a later issuance into a group this wallet has never held: then
  `groupProofResolver(groupKey)` is asked for the first issuance of the
  group, as an encoded proof file, which is verified in full and must
  reveal that very group key before the group is believed. The resolver is
  asked again when a kept group proof no longer verifies after a reorg.
  Without it, or when it fails, the channel is not accepted and `onError`
  hears `ERR_BEIGNET_LN_GROUP_PROOF`.
- **What the side that funds needs.** Nothing more: it holds what it funds
  with, so its own records vouch for the group.
- **What the host passes.** At `start`: `fetchProvenance`, and
  `groupProofResolver: (groupKey) => courier.receiveGroupProof(groupKey)`
  with the wallet's universe proof courier, the same function
  `createBeignetAdapter` takes as `groupProofResolver` for a receive on
  chain. The group key is 33 bytes as hex.
- **Closing.** A cooperative close and a force close bring the units back
  as units of their asset ID, with their group key, under proofs like any
  other. `npm run regtest:lightning` force closes a channel of a grouped
  asset with an HTLC in flight and has tapd verify the proofs.

### Channels with the upstream implementation

A peer that runs lnd with tapd signs HTLCs another way than a Beignet peer:
it does not advertise fixed HTLC outputs. The engine refuses an asset
channel with such a peer unless the wallet allows it, and the host is where
the wallet says so:

```ts
const host = createAssetLightningHost({
	store,
	hrp,
	allowLegacyHtlcSignatures: (peerPubkey) => trusted.has(peerPubkey)
});
```

- The engine asks only about a peer that does not advertise fixed HTLC
  outputs. A peer that does is never in the legacy mode, whatever this
  returns, and a channel keeps the mode it was opened in.
- The upstream implementation signs both sides' second-level HTLCs with
  one CSV delay, so a channel in the legacy mode has the same delay on
  both sides. The host picks this per peer from what the peer advertises:
  it asks the engine for the peer's mode (`getAuxiliaryHtlcMode`) and gives
  a peer in the legacy mode the symmetric policy, every other peer the
  engine's own rule. `legacyCsvDelay` (`minimumDelay`, `maximumDelay`,
  `preferredDelay`) bounds that delay; the engine never lets it be shorter
  than its configured one.
- Without `allowLegacyHtlcSignatures` the engine is handed neither hook,
  and every channel is one with fixed HTLC outputs.
- A peer says in its init (record 65545) how it derives a channel's first
  commitment: bit 6 or 7 for the negotiated channel configs, which is how
  this wallet derives it. tapd on taproot-assets main sets bit 7.
  Lightning Terminal v0.17.11 (taproot-assets v0.8.8 with lnd v0.21.8)
  sets neither, yet derives it from the negotiated configs; tapd built on
  lnd v0.21.3 or older sets neither and derives it from zeroed configs.
  Nothing a peer sends tells those two apart, so a peer that sets neither
  takes no asset channel (`ERR_BEIGNET_LN_PEER_UNSUPPORTED`) unless
  `assumeNegotiatedChannelConfig(peerPubkey)`, given to
  `createAssetLightningHost`, answers `true` for it. The service asks it
  each time it reads the peer's features, for an open of either side. A
  throw is a `false`, and is said to `onError`.

`npm run regtest:lightning:upstream` runs `examples/lightning-upstream.ts`
against the peer `docker/native-interop` builds at the pinned tapd commit
(with `NATIVE_INTEROP_REPAIR_UPSTREAM=1`, the peer with the patches of
`docker/native-interop/repairs`, which advertises fixed HTLC outputs). It
takes the engine from `BEIGNET_ENGINE_TARBALL` as the run between two
Beignet nodes does, and stops at the capability check with an engine that
has no asset channels. Its images are pinned by digest. On Beignet 0.43.0
as published it passes whole against the unmodified peer at taproot-assets
`0ab6c01c`: open, a payment each way, both restarted, a cooperative close
and a force close, every unit accounted for. The other profiles
`docker/native-interop/README.md` describes are not carried over.

`NATIVE_INTEROP_PEER=litd` runs the same example against Lightning
Terminal v0.17.11 as published (lnd v0.21.8-beta, taproot-assets v0.8.8),
with `assumeNegotiatedChannelConfig` for its key: it sets neither bit 6 nor
bit 7. On Beignet 0.43.0 as published it passed whole twice, each on a
fresh stack. After the wallet's force close litd swept its own share by
itself in both runs. tapd refused every fee bump lnd made of that sweep
before broadcast, v0.8.8 in its porter's proof check and the peer at
`0ab6c01c` in its aux sweeper; where the first sweep did not confirm, a
later one took the share.

What such a peer needs beyond a Beignet peer:

- Its graph has to hold the channel, with this node's policy on it, before
  it can make an invoice over the channel: tapd at the pinned commit answers
  `edge not found` until then, after asking this node for a quote it keeps,
  or panics on a missing policy. A host that lets such a peer invoice right
  after the open waits for the edge.
- It prices a quote this wallet gives against its own oracle and refuses
  one further off than its tolerance (5% unless set). A wallet that prices
  as `userNodePrice` does, one unit to the sat, is refused by a peer whose
  oracle is further from that: such a peer cannot make an invoice that
  names this wallet as its channel peer.

`prepareUpstreamCommitmentImport`, in `lightning-upstream-recovery.ts`,
makes a confirmed commitment of such a channel ready for the upstream
node's own transfer call. It is not exported from the package yet: what it
refuses is tested, and the path that ends in a request has run against no
engine build. It refuses with `ERR_BEIGNET_LN_UPSTREAM_IMPORT_STATE` when
the channel as the engine holds it does not have the commitment, with
`ERR_BEIGNET_LN_UPSTREAM_IMPORT_HISTORY` when the histories given are not
those of the channel's funding assets, and with
`ERR_BEIGNET_LN_UPSTREAM_IMPORT_COMMITMENT` when the confirmed transaction
is not the commitment those records rebuild.

## Scope

The implementation covers the on-chain lifecycle, and the asset channels
above on an engine that carries them. Routing other people's payments,
channel-only allocations, operating a universe server, federation synchronization and npm
publication are separate projects
([#57](https://github.com/coreyphillips/ts-tap/issues/57)). The README lists
the [known limitations](../README.md#known-limitations) within the on-chain
scope. This code has not had the independent security review required for
real-value deployment.
