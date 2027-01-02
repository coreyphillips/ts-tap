# Using Taproot Assets with Beignet

The package `@doberge/beignet` accepts Beignet `>=0.47.15 <0.48.0` and uses
the public APIs of `doberge`. Its tests run on 0.47.15, the minimum supported
version.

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

The command builds both packages, starts the isolated `doberge-regtest`
Compose project, funds regtest wallets, runs the Go URI comparison, and
executes the examples and interoperability assertions. The stack builds
tapd from `0ab6c01c0885b7ffb850efd142b17a1eabe39439`, the exact vector pin.
It uses Bitcoin Core 31.0, Electrs 0.10.10 and lnd v0.20.0-beta.

Asset channels have a run of their own, between two Beignet nodes:

```sh
BEIGNET_ENGINE_TARBALL=/path/to/beignet-x.y.z.tgz npm run regtest:lightning
```

It mints, opens a channel through the host object of
`@doberge/beignet/lightning`, pays in both directions, restarts both nodes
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
project `doberge-regtest-ln` with ports of its own (`TAP_BITCOIND_PORT`
18743, `TAP_ELECTRUM_PORT` 60701, `TAPD_REST_PORT` 18389, `TAPD_RPC_PORT`
10329), reuses a tapd image built for the default project, and removes its
volumes when the run passes.

Regtest has no [activation heights](#networks) of its own. With
`REGTEST_ACTIVATION=1` both commands run with the rules mainnet has now: the
wallets make the newer proof format, and tapd is the released v0.8.9 image,
which takes no other from block 1 on
([`compose.activation.yml`](../docker/compose.activation.yml)). The stack has a
Compose project of its own, `doberge-regtest-activation` or
`doberge-regtest-ln-activation`. That image has no fix for the defect below, so
the receipt to a V2 address is left out. So is a V2 delivery made twice, which
its mailbox refuses once the recipient has read the first.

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
can cause it once, but against stock tapd every retry fails the same way.
The fix has not been proposed upstream, and there is no transport that avoids
the proxy. [#46](https://github.com/coreyphillips/doberge/issues/46) has the
background.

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
stack's tapd: each side verifies mints and ownership proofs of the other, V1, V2
and grouped sends go both ways, and so do units that [pay for their own
send](#what-pays-for-a-transfer). It is the last part of
`npm run regtest`. All examples import the public packages and are
independent of the unit-test fixtures. A failed assertion produces a nonzero
exit code.
The seven scenarios use a P2PKH wallet and a wrapped SegWit wallet, so signed
fee inputs also exercise changes to the transaction ID. The interoperability
wallet uses native SegWit, and the one whose units pay for themselves P2TR.
Adapter tests additionally cover P2TR fee inputs and change.

`npm run regtest:stop` stops only this Compose project and preserves its
volumes. A later run reuses the chain. Use fresh temporary seeds for examples;
do not put a real wallet seed into the regtest scripts.

## Construct an adapter

```ts
import { asset } from 'doberge';
import { createBeignetAdapter } from '@doberge/beignet';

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
their `network` from it. The address prefix (`hrp`), the activation heights
and the default confirmation depth all follow that network. `tap.network`
is the one it chose.

| `wallet.network` | `tapNetwork` option | `network`  | `hrp`   | Activation height | Split tree activation height |
| ---------------- | ------------------- | ---------- | ------- | ----------------- | ---------------------------- |
| `bitcoin`        | not needed          | `mainnet`  | `tapbc` | 971,750           | 978,493                      |
| `testnet`        | `testnet3`          | `testnet3` | `taptb` | 5,183,000         | 5,360,000                    |
| `testnet`        | `testnet4`          | `testnet4` | `taptb` | 157,000           | 164,500                      |
| `signet`         | not needed          | `signet`   | `taptb` | 326,200           | 331,000                      |
| `regtest`        | not needed          | `regtest`  | `taprt` | none              | none                         |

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

The split tree activation height is where an upgrade of the transition proof
format takes effect (`proof.SPLIT_TREE_ACTIVATION_HEIGHTS`), which tapd has
made since v0.8.9. From that block on upgraded wallets refuse a transfer in
the format from before it, and below it they take both. A wallet on a network
with such a height makes the new format at every height, as tapd does, so
what it sends is good whenever it confirms. The receiver needs this version
or tapd v0.8.9 at least: an earlier one waits, and completes the receive once
it is upgraded. What an earlier version of this library sends from that block
on is lost, its change included, so update before you send, and
[see what one left](#units-in-the-older-proof-format).

On regtest a wallet makes the older format and takes both.
`splitTreeActivationHeight` is the option for a regtest chain that should
make and require the newer one, for the minter and the freighter alike. An
asset Lightning host needs the same option
(`createAssetLightningHost({ store, hrp, splitTreeActivationHeight })`), and
`start` refuses a wallet and a host that differ. Two nodes open a channel,
and splice, convert or close together one of the private splice profile, only
when both have it or neither has.

A host that builds `Minter` and `Freighter` itself must give each a
`network`: one of `mainnet`, `testnet3`, `testnet4`, `signet`, `regtest` or
`simnet`. Both constructors throw `ERR_TAPGARDEN_UNKNOWN_NETWORK` for a
missing or unknown one. The freighter's `hrp` option overrides the prefix.

A Lightning channel that both sides can fund, and with it the switch of a
channel between bitcoin and an asset, runs on regtest and on mainnet alone
([channels on mainnet](#channels-on-mainnet)).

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

Every `feeRate` in doberge and the adapter is in sat/vB. tapd's RPC
`fee_rate` fields are in sat/kw, where 1 sat/vB is 250 sat/kw, so divide a
rate taken from tapd code by 250. `finalize` throws
`ERR_TAPGARDEN_INVALID_FEE_RATE` for a rate that is not finite and above
zero, and leaves the batch pending. `send` and `burn` throw
`ERR_TAPFREIGHTER_INVALID_REQUEST` for the same rates.

Beignet holds the fee of an ordinary send to half the amount sent. A mint or a
transfer moves few sats, so that is not asked of it, and the adapter applies
two limits of its own. Set them in the `createBeignetAdapter` options or the
`BeignetWallet` constructor.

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

### What pays for a transfer

The bitcoin that lies on units pays for sending them. A minted output holds
1,000 sats by default, and the sweep of a channel that was closed by force holds
all that was the wallet's there. What the spent outputs hold beyond the 1,000
sats of each new one pays the fee of a send, a burn or a consolidation:

- Where that is enough, the transaction spends nothing else. A wallet without a
  coin can send.
- Where it is not, a coin of the wallet pays what is missing: the smallest one
  that is enough, or the largest first where none is. Unconfirmed coins are
  taken only where the confirmed ones do not do. The wallet's coin preference
  has no part in it.
- A frozen coin is never taken, whoever froze it.
- What is left over comes back as an ordinary coin, in the last output. Where it
  would be dust (less than 294 sats on a native SegWit address), the fee takes
  it, and `fee` says so.
- Beignet's own list of transactions knows nothing of the units' outputs. It
  shows a transfer that took no coin as bitcoin received, or not at all where
  nothing is left over.

Below 2 sat/vB Beignet prices a transaction as one of 256 vbytes at least. So
does the adapter, as far as what is left over goes, but it takes no coin for it.

A transfer that is short of bitcoin fails with `ERR_BEIGNET_FUNDING`. In its
`details`, `missingSatoshis` is what one more coin, on an address of the wallet's
own type, has to hold for the same transfer to go through, and `keptSatoshis` is
what lies on frozen coins.

`previewTransfer(outputs, anchorSats, feeRate)` of a `BeignetWallet` says before
that what a transfer would take: its `fee`, what the wallet's `coins` bring to
it, and the `change`. It makes the same choice, with the same refusals, and
freezes nothing.

A transaction that is out cannot be replaced
([#48](https://github.com/coreyphillips/doberge/issues/48)), and one without
change has no output of the wallet's that a second one could spend to speed it
up.

### When the network refuses the fee

A server whose mempool is full takes nothing below a minimum of its own, which
can lie a little above an estimate. The adapter throws `ERR_WALLET_FEE_TOO_LOW`
then, and `details.id` is the ID of the transfer.

- `send`, `burn` and `consolidate` cancel the transfer before they throw. Its
  units and its coin are free, and it can be made again at a higher rate.
- One that was queued, or that `resume()` carries on, stays where it is. The
  next call sends it again, and `cancel(id)` takes it. A mint is sent again as
  well, but cannot be cancelled once it is signed.
- A server that refused a transaction can still hand it on later. The wallet
  keeps a cancelled transfer whole, with its proofs, and `reconcile()` looks
  for it until another transfer of its units is `reorgSafeDepth` deep. If it
  comes out, [it is finished like any other](#units-in-the-older-proof-format),
  and the other one can be cancelled.

So a payment that was refused can still go through. An app that makes it a
second time takes care not to pay twice:

- **Look at the first one before that:** `getParcel(id)`, with the ID from
  `details.id`. Once `reconcile()` has found it, it is no longer `Cancelled`. It
  is a transfer like any other then, and one that is made after that goes out
  beside it.
- **Cancel the first one before you send the second,** if it was queued. An app
  that sends the second while the first still stands has asked for two payments.
- A transfer that is made while the first is `Cancelled` spends one of its
  units, so that only one of the two can confirm. If the first is out by the
  time the second chooses its units, the second is cancelled and fails with
  `ERR_TAPFREIGHTER_RESERVATION_CONFLICT`. `details.by` is the ID of the first:
  that one pays already.
- A second one that you made before you cancelled the first, and that has other
  units, is cancelled when it should go out. It fails with the same code, and
  with the ID of the first in `details.by` if that one is out by then. Otherwise
  the ID is in `details.cancelled`: make the second again. An app that cancels
  the first before it makes the second is spared this. One that leaves out the
  kind of the first one's units (`selection.excludeScriptKeyTypes`) fails so
  too, until it takes that kind.
- Where other transfers have all the units of the first, the second fails with
  the same code, but without `details.by`. `send` takes it back then, and one in
  the queue stays there. A transfer that you show to your user before it is sent
  has units too, so cancel it before you make another.
- Once one of those others is out, a payment to anybody else goes through with
  other units. One to the same address goes through only with units that came
  back from that one. With others it fails, and so does another burn of the
  asset, until that one is `reorgSafeDepth` deep, about an hour on mainnet:
  until then the first could take its place. Tell your user that the first try
  may still go through, and to try again later.
- The wallet knows a second payment only by its address. A new address for the
  same payment counts as a payment to somebody else and does not wait, so wait
  yourself before you pay to one.
- A host that names the inputs of a transfer (`selection.inputs`) names one of
  the first one's among them. The wallet does not add one.

A transfer can also lose the coin that pays for it. It was out and left the
mempool, and another transaction has spent the coin since, or the coin came from
one that is gone itself. Each try to send it then fails with
`ERR_WALLET_INPUT_GONE`, again with `details.id`. Nothing cancels it by itself.
`cancel(id)` takes it as long as the chain shows its units as unspent, or once
another transfer has overtaken the one that its units came from, and
`reconcile()` looks for it as above.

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

`fee` is exact: what the inputs hold beyond the outputs. For a send or a burn
that is not what the wallet's own coins lose, since [the bitcoin on the units
pays first](#what-pays-for-a-transfer). `vsize` is exact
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
| `TransferWallet`               | Preserve asset inputs and outputs, pay from the anchors and then from coins, sign the Taproot root   |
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
default, is missing from the wallet's BTC balance, until a transfer of the
units pays its fee with it and gives the rest back. `tap.tapLockedSats()`
returns that total, read from the stored proofs, so a wallet can show it
beside the BTC balance. It counts only anchors holding a live asset. An
anchor left holding just a tombstone or a burn after a full send or burn
still holds wallet bitcoin, but is not counted. `tap.tapAnchorValues()`
gives the same anchor by anchor: a map from each anchor's outpoint
(`txid:index`, as `freighter.listUtxos()` names it) to the sats it holds,
and `tapLockedSats()` is its sum. An anchor holds what its output pays,
which is more than 1,000 sats where the output also carries the wallet's
Bitcoin, as the sweep of a channel closed by force does. Both count an anchor
whose units are [`refused`](#units-in-the-older-proof-format) too.

Three chain calls work around Beignet behaviour first met in 0.36.1, pass
the adapter's tests unchanged on 0.47.15, and are marked in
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
tracked in [#61](https://github.com/coreyphillips/doberge/issues/61).

A server that does not answer, or whose answer fails its check, says nothing
of a block. Whatever rests on that block stays as it is, units in the balance
included, and the next pass asks again. A call that needs the answer rejects,
and its error or one of its causes has the code
`ERR_TAPGARDEN_CHAIN_NO_ANSWER`, which `tapgarden.isNoAnswer(error)` looks
for. A `ChainBridge` of your own says it the same way: any other error of its
`verifyHeader` means that the block is not on the best chain.

An asset Lightning host gives its node to the wallet's chain when it starts.
Where that node proves blocks (`proveBlocks:v1` among the engine's surfaces),
it says from then on whether a block is real, and the server is no longer taken
at its word:

- A block counts once the node has proved it, with as many confirmations as
  the proof shows. A height that the server gives ends nothing: a payout, a
  send, a switch or a reservation is over for good once a block that is proved
  that deep says so.
- The server still has the word on whether an output is unspent. An import by
  hand takes nothing out of the wallet for it: it marks the anchor
  `spentExternally`, as `{ markSpentExternally: true }` does.
- Rules for proofs that begin at a height go by the time in the block's header
  as well.
- The blocks of a file are asked for together, after everything else in it was
  checked but its time locks, which go by blocks too. While one of them has no
  answer the file waits, until the next block or for a minute.
- A block with 144 more on it stays proved. It has a row in the host's store,
  under `tap/blocks/v1/`, and is not asked for again. The store keeps 10,000 of
  them. `assetLightningBackup` leaves them out, and a backup goes into a store
  that has them.

A `ChainBridge` of your own that has `provenBlocks` needs
`confirmed(transaction, depth)` and `spender(outPoint)` as well: from these the
host reads what is over for good. `start()` refuses one that lacks either with
`ERR_BEIGNET_LN_UNSUPPORTED`.

A flow waits for `minConfirmations` (1 on regtest, 6 elsewhere) before
proofs are built, stored, published and delivered, and a receive waits for
the same depth before it imports. Call `minter.repairProofs()` and
`freighter.repairProofs()` on each new block: any proof less than
`reorgSafeDepth` (6) deep whose block was replaced is moved to the block
holding the same transaction now, verified, stored, and published or
delivered again. Where blocks are proved, `freighter.repairProofs()` looks at
every proof of a file, however deep. `freighter.repairProof(locator)` and
`minter.repairBatch(id)` check one file or batch at any depth, for a host
that was offline during a reorg. A transaction that does not confirm again
is not handled, unless another send of the same units confirms in its place.
If the first one had spent other units as well, those stay marked as spent,
though they are not ([#218](https://github.com/coreyphillips/doberge/issues/218)).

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
([#49](https://github.com/coreyphillips/doberge/issues/49)). Until there is,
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
assets it moves, the parcels still in flight and those whose block is not
buried yet. A store that ignores a filter stays correct, because callers
filter again, but every send then reads every record. `getAsset` is optional
until the next breaking release.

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
bypasses the lock is not detected. The lock does not cover
`keyIndexes.reserveNext`, so the counter must be atomic in the database
itself. `store.keyValueStores` makes it atomic only within one backend
object.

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
the network, unless [the network refuses its
fee](#when-the-network-refuses-the-fee). Call `resume` or
`waitForConfirmation` for it once its dependencies are back.

A parcel driven with `queueSend` and `advance`, or one interrupted by a
process exit, stays queued whatever stage it stopped at. `resume` finishes
it, and `cancel(id)` abandons it instead, as long as it has not reached the
`Broadcast` stage. A cancelled parcel keeps its record with the `Cancelled`
state, and `advance` on it throws `ERR_TAPFREIGHTER_PARCEL_CANCELLED`. Cancelling
at or after `Broadcast` throws `ERR_TAPFREIGHTER_NOT_CANCELLABLE`, except for
[a send of an earlier version that is not
out](#units-in-the-older-proof-format), for one that [the network refuses for
its fee](#when-the-network-refuses-the-fee), and for the one of two sends of
the same units or fee coin that such a cancel leaves without a chance to
confirm. Cancelling twice is harmless, and repeats the releases if a crash
interrupted the first call. So does `reconcile()`.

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
startup and on each new block. Anchors held by an unfinished parcel are
skipped.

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

#### Units in the older proof format

A record's `refused` says why its units can be given to nobody. It has one
value, `'old-format'`: a transfer of them confirmed at or after an
[activation height](#networks) in the transition proof format from before it.
That is what a send, a burn or a channel of an earlier version leaves, its
change among it.

- `reconcile()` marks such a record, and so does a send that meets one, and
  goes on with the others. The mark goes when the proof verifies, as after a
  reorganisation.
- `listBalances()` leaves the units out. A send never picks them, and one that
  names them fails with `ERR_TAPFREIGHTER_INPUT_UNAVAILABLE`.
- `listUtxos()` still lists their output, with `refused` on each asset it is
  true of. The output is the wallet's and holds its bitcoin, which nothing
  here can spend yet. Keep the anchor protected.
- Good units in the same output have no mark and are in the balance, but
  cannot be sent yet: a transfer moves all that an output holds. A send that
  needs them fails with `ERR_TAPFREIGHTER_INPUT_UNAVAILABLE`, and a channel's
  funding does not count on them.
- A send or a burn of an earlier version whose transaction is not out is not
  sent any more once it would lose units. That holds for one never broadcast,
  and for one that left the mempool, which the wallet sees by its inputs being
  unspent. It fails with `ERR_VM_SPLIT_TREE_V1_REQUIRED`. `cancel(id)` takes it
  past `Broadcast` too and frees its units, and they can be sent again. Wait
  some blocks before you cancel: a chain server that has just started, or is a
  block behind, shows the inputs of a transaction that is out as unspent.
- Such a cancel is not final. If the transaction comes out after all,
  `reconcile()` puts the parcel back to `WaitTxConf`, and `resume()` follows it
  to its end. So an app that keeps a row of its own for each transfer keeps
  that of a cancelled one, and goes on with it when its state changes.
- It gives the fee coin free as well. If another send took the same units or
  the same coin in the meantime, only one of the two can confirm. Once it has,
  the other fails with `ERR_TAPFREIGHTER_PARCEL_OVERTAKEN`, with the id of the
  one that confirmed in `details.by`. `cancel(id)` takes it and frees what else
  it held, and an app can do that without asking.
- One whose transaction is out is followed to its end, not broadcast again, and
  what it left is marked. While the chain server does not answer, nothing is
  sent and nothing is cancelled.
- An app that hands a parcel's `signedTx` to the network itself passes over all
  this. Call `advance(id)` for it, which sends it again where that is right.

An app needs one line for it, such as: "These units were moved in a format
the network no longer accepts. They can no longer be sent."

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
old proof is imported. With `{ markSpentExternally: true }` as the fourth
argument the anchor is marked `spentExternally` instead, and `reconcile()`
brings its units back once the server lists it. A receive and the units of a
closed channel are imported this way, because the server may only be late to
list them. A proof that only an activation height refuses throws as any other
invalid one does. With `{ keepRefused: true }` it is stored with
[`refused`](#units-in-the-older-proof-format) on its record: use it to restore
the wallet's own records, so that one of them does not stop the rest.

MS-SMT trees remain synchronous because they are deterministic in-memory
computations rebuilt from stored assets and proofs. Database reads and writes
belong to the async stores at state-machine boundaries, not to each of the
256 tree levels. This also keeps proof verification and the pinned codecs
compatible with React Native.

## Asset channels

`@doberge/beignet/lightning` is a second entry of the adapter, for a host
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
  value given, untouched. `hrp` is the address prefix of the wallet's
  [network](#networks), and `start` refuses a wallet on a network of another.
  The channel provider in the attachment works from the moment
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
  and is said to `onError` once. A peer that takes asset channels but does
  not make the [transition proof format](#networks) of this wallet is
  `ERR_BEIGNET_LN_PEER_UNSUPPORTED` with a `reason` too, and with one word in
  `reasonCode`, for an app that says it in words of its own: `peer-outdated`
  when the other side has to be updated, and `peer-requires-proofs` when it
  requires proofs this library does not make in a channel yet, as tapd does
  from v0.8.9 on. `peerSupports()` is the same answer as a boolean. An open
  such a peer asks for is turned down at once and said to `onError`.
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
  `createInvoice()`, `invoices()`, `invoice()`, `quotePayment()`,
  `payInvoice()`, `payment()`, `paymentLimits()`, `unmatchedOutcomes()`,
  `forgetChannel()`,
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
reclaim (below), spends every coin it reserved. A mint keeps the wallet's
preference, and a transfer of units [takes a coin only where it is
short](#what-pays-for-a-transfer). When the native witness coins do not hold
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

It is the way out for an open of an earlier version too, whose funding would
make a channel [of the older proof
format](#channels-of-the-older-proof-format). From the split tree activation
height on, such a funding transaction is not published while all the anchors it
spends are unspent: `rebroadcastFunding()` fails with
`ERR_VM_SPLIT_TREE_V1_REQUIRED`, and `onError` hears it once from `resume()`.
Take the inputs back, and open the channel again once the open has ended. One
that is out is followed, and not published again.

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
at once. Units whose coin the chain server did not list yet when they were
imported show after the next `reconcile()`. A channel of the private splice
profile is `complete` once its cooperative close is imported, or once the
engine reads its force close recovered
([A cooperative close](#a-cooperative-close)).
`recovery.resume()` does not reject: what went wrong is in each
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
| `peer-outdated` | The channel is [of the older proof format](#channels-of-the-older-proof-format), both sides hold units, and the peer does not make the newer one yet. |
| `state` | The channel holds no signed commitment to close from, or its asset data does not read. |

`details.permanent` is `false` for `pending-htlcs`, which passes when the
HTLCs end, and for `peer-outdated`, which passes when the other side is
updated. For every other reason asking again brings the same
answer while the channel's balances and the fee are what they are, and the
way out is a force close. For a channel of the private splice profile, see
[its own reasons](#a-cooperative-close).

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
Pass the `quoteId` from `quotePayment` to `payInvoice`. For a direct
payment this ID belongs to one attempt. If the HTLC leaves and then fails,
ask for a fresh `quoteId` before retrying. Both attempts can use the same
negotiated quote in `quoteIds[0]`.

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
`ERR_BEIGNET_LN_OLD_CHANNEL` is a payment, or an invoice, that only a channel
[of the older proof format](#channels-of-the-older-proof-format) could carry.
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
`ERR_BEIGNET_LN_PAYMENT` with `details.noRoute` is a payee no route reaches
within the fee limit: `maxFeeMsat` of `quotePayment`, which the payment then
keeps to as well, or one percent of the amount and a satoshi without it.
`ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED` is a channel that
holds more than 1,000 ends of earlier asset HTLCs this wallet has not
taken: the count is in the error's `details` (`undeliveredOutcomes`) and,
while there are any, in the channel's entry of `channels()` under the same
name, so an application can warn before the node stops sending.
`ERR_BEIGNET_LN_HTLC_LIMIT` is a node that already has as many asset HTLCs
of its own open on the channel as it offers at once (eight unless the
engine was given another `maxHtlcs`, and never more on mainnet): nothing was
recorded or sent, the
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
  `failed` only on a failure the engine reports of that very try, or once the
  node has paid the invoice in bitcoin by a route of its own, since no invoice
  is paid twice. Nothing else ends it, and time does not. A payment in bitcoin
  is one whose engine record lacks the mark of a payment in units
  (`auxiliary`): while it is out, or when it has failed, it says nothing of
  the try.
- The engine forgets a payment a day after it ended. A pending record the
  engine has no record of, on a channel that holds no HTLC of it, stays
  `pending` and carries `engineHasNoRecord: true`: nothing can say any more
  how it ended, and it may have been paid. So does one whose try the engine
  has no record of, beside the failure of an earlier one: the daemon stopped
  as it was handed over.
- A record that has ended is kept for a week from the first `resume()` that
  finds it so, however long the payment was out. One that has not ended is
  kept.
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
This needs Beignet 0.45.1 or later, which settles, claims and sweeps an
HTLC so taken as on an ordinary channel. Only the adapter's peer range holds
a host to that engine for this: `assetLightningSupport()` checks the engine's
surfaces, and no surface names it.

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
- `invoice(paymentHash)` says where one of them stands, and also how one
  ended whose record has been pruned (`dropped: true`). `held: true` says
  that the end of an HTLC for it is still to come: one part of a payment can
  be lost while another arrives after it.

The engine keeps an invoice past its expiry, looks at no expiry when an HTLC
arrives, and has no call that removes an invoice. The hook's answer is
therefore all that keeps plain Bitcoin from settling an asset invoice at its
face, and a payment hash made here is never answered `undefined`:

- The record of an invoice is pruned once it has expired and
  `invoiceRetentionSeconds` have passed (a day unless the host is made with
  another number). Its payment hash then stays on record for good, with how
  the invoice ended (`paid`, `lost` or `expired`, and the units received),
  and every HTLC for it is refused with `ERR_BEIGNET_LN_INVOICE_EXPIRED`.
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
bitcoin backs up as version 2 too. On mainnet the backup of a host with
`dualFunding` also names its `network`.
`restoreAssetLightningBackup(store, backup, options)` writes them into a
store that
holds no Lightning rows but those an abandon or a revert the engine told
before the service started writes (an abandoned attempt, its release, a
revert and its marker) and the blocks that a node proved
([chain trust](#chain-trust)), which it keeps as they are, and refuses any
other.
It restores version 2 only with `options.assetConversion` set to true,
and refuses it whole otherwise ("the backup holds a converted channel:
restore it with the assetConversion option"); create the host that uses
the store with `dualFunding.assetConversion` on. A backup that names a
`network` is restored only with the same name in `options.network`, and
refused whole otherwise: its channels are on that network alone. An earlier
build refuses version 2 whole ("this is not a backup of asset channels"). A build before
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
confirming, until a reorganisation removes that spender. Where the asset
store holds outputs of such a candidate already, they leave the balance
for as long. The pass reads
the chain for every row not yet imported, and checks every imported or
ended row at every block, for good. Export the host backup after each
opening and after each conversion's release (status `released` or
later), and the asset wallet's records after each adoption: a backup from
before a release does not bring that conversion home. The limits that
remain:

- **Reservations:** a restored primary's conversion tags stay reserved
  ([#229](https://github.com/coreyphillips/doberge/issues/229)), so the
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
  ([#218](https://github.com/coreyphillips/doberge/issues/218)).

A backup carries no funding flows, so assets a funding had reserved come
back reserved with nothing to settle them. Call
`settleFundingReservations()` after a restore, and again later for what it
kept. The rules it settles by are given above, with the open they belong
to. Each report names the reservation, what it held, the `outcome`
(`released`, `moved` or `kept`) and, for `kept`, the `reason`. For `moved`,
`change` gives the units that went into the funding transaction and not
into the channel, and `changeRestored` says whether their outputs were
brought back.

`settleFundingReservations()` has run against a fake node only. Running it
against an engine with auxiliary channels is still to do. The backup and its
restore have run on regtest, the restores from version 2 backups among
them.

[lightning-limits.md](lightning-limits.md) lists in one place what asset
channels do and do not do, in sentences for an application's own
documentation.

### Channels on mainnet

A channel that both sides can fund, and with it the switch of a channel between
bitcoin and an asset, runs on regtest and on mainnet. Everywhere else a host
refuses its `dualFunding` option. **On mainnet it is early, and for small amounts
only**: no such channel had run there by 30 December 2026. It takes three things:

- **Beignet 0.47.15 or later.** It names `mainnetFinalWallets:v1` and
  `proveBlocks:v1` among its surfaces. With one that does not,
  `createAssetLightningHost` refuses `dualFunding` on mainnet
  (`ERR_BEIGNET_LN_UNSUPPORTED`), and the extension says `ENGINE_UNSUPPORTED`.
- **A wallet that was made for it.** Beignet makes one with this command, or by
  `BeignetNode.create()` with `assetConversion` and `acceptDeviceBoundChannels`
  set to `true`:

  ```sh
  beignet init --network mainnet --asset-conversion --accept-device-bound
  ```

  **Its channels live on that one disk.** The recovery words bring back the
  bitcoin on the chain. They bring back no channel and no units, also not units
  on the chain: those are in the wallet's database, and a copy of that holds them
  all. Such a copy mends the same wallet on the same disk. Never copy or move the
  folder to go on elsewhere, and never put an older one back while a channel is
  open. Never leave the wallet off for more than a few hours, and never while a
  payment is open. Keep a confirmed coin of 25,000 sats in it for the fees of a
  close. Beignet's page says
  [all that you accept with it](https://github.com/coreyphillips/beignet/blob/v0.47.15/src/cli/README.md#a-final-wallet-on-mainnet).

  No other mainnet wallet can hold an asset in such a channel, and none can be
  turned into one. With the extension it stays the bitcoin wallet that it is, and
  shows [what its primary offers](#a-wallet-that-can-hold-no-asset-yet).
- **A chain server that gives what it takes to check a block.** `failing` of
  `GET /info` says when one [does not](#when-the-chain-server-does-not-answer).

**The limits.** The wallet and its primary each check the amount and the asset of
a switch by themselves, so where one of them is of an older version, the stricter
side decides. The rest is the primary's to check.

| What is limited | How much | The code |
| --- | --- | --- |
| one switch to an asset | 1,000,000 sats at the most, its fee included | `SWITCH_ABOVE_LIMIT` |
| what the wallets hold in all asset channels of one primary together, of all its assets, with what the switches and quotes that are under way would add | 5,000,000 sats' worth | `PRIMARY_FULL` |
| which asset it can be | one without a group that was issued since 2 December 2026: its block has the height 978,493 or more, and a time from 1,796,229,686 on | `ASSET_NOT_TAKEN` |
| which wallets can switch to it | those that the operator of the primary has named | `WALLET_NOT_NAMED` |

They are about switches to an asset alone. A switch back to bitcoin, a payment
either way and the close of a channel are never refused for them, however much a
wallet has. No least amount is set: a switch to an asset takes what the channel
itself needs, and `SWITCH_BELOW_LIMIT` says what is missing of that. `GET /info`
names the numbers in `limits`, also before the wallet has a channel. A switch
trades all that the wallet has in the
channel but for what [it must keep](#switching-the-channel), so say the most
before anybody pays a larger sum in: with more in the channel a person has to pay
some out before it can switch.

Beignet has rules of its own there. A channel begins with bitcoin and is
switched: it opens none with an asset in it. One such channel holds 5,000,000
sats at the most, the parts of both sides together. Only a switch back to bitcoin
can leave more in it. And each side has at most eight payments open at once in a
channel that holds an asset: a higher `maxHtlcs` counts as eight.

A host that you make yourself has the limits that you give it, and otherwise
none. `dualFunding.assetConversion.limits` is
`{ leastSats, mostSats, issuedFrom: { height, time } }`, all whole numbers, with
`time` in seconds. The host then takes part in no other conversion to an asset,
as the wallet or as the primary: it refuses the quote, and terms that do not fit
before it signs anything. For the rest a primary's policy has `sellsTo` and
`sells` ([a primary](#a-primary)).

**To try it on regtest,** start a new wallet with Beignet's option
`mainnetRulesOnRegtest`. The extension goes by it: the proof rules of mainnet
from the first block on, blocks that the node proves, 6 confirmations for units
on chain, and the same limits, for an asset that was issued in block 1 or later.
Without the option none of this holds on regtest.

**If you ship an app with it:**

- **Once it is open on mainnet, it stays open.** A wallet whose channel holds
  units, or whose switch or close is under way, does not start without this
  module, and nobody watches its channel meanwhile. So no later release of your
  app can leave the module out, or go back to a version that refuses mainnet. To
  end new switches to an asset, the primary names no wallet
  (`POST /primary/wallets` with an empty list), or a release sets the most of one
  switch to 0. Both leave the way back, payments and closing as they are.
- **An update goes in this order:** Beignet first, this module after it. The
  other way round a wallet without units only has its assets refused until
  Beignet is there too, and one with units does not start until then.
- **Going back has conditions.** The module goes first, and only once the channel
  is in bitcoin again and no switch and no close is under way. Beignet goes last,
  and only once the channel is closed and the coins are in another wallet, since
  an older one does not open such a wallet at all. An app that ships both goes
  back in both at once, so for it the second condition holds.

### Opening with two contributors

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
`REGTEST_ACTIVATION=1` beside it runs the example in the newer proof format,
against tapd v0.8.9. The same holds for `LIGHTNING_REGTEST_ASSET_SPLICE=1` and
`LIGHTNING_REGTEST_ASSET_CLOSE=1`.

With [`splitTreeActivationHeight`](#networks) on the wallet and its host, such
a channel is made in the newer transition proof format: its opening, each
splice and conversion, and the close together. Both sides need the option and
this version of the library. Each reads in the other's `init` whether it makes
the newer format, before anything is chosen, reserved or signed. An opening or
a splice with a side that does not is refused with
`ERR_BEIGNET_LN_PEER_UNSUPPORTED`, whose `details.reasonCode` is
`peer-outdated`, or, when this wallet is the one without the option, with
`ERR_BEIGNET_LN_MODE_UNAVAILABLE`.
[A conversion](#why-a-conversion-is-refused-and-what-became-of-one) and
[a close together](#a-cooperative-close) name both cases in their
own `details.reason`. The channel stays as it is and can still be closed by
force, which can cost one [of the older format](#channels-of-the-older-proof-format)
its units.

An attempt that was begun before the option was turned on, and that nobody has
signed, ends and gives its coins back. One that both sides signed is finished
as it is, and is good when it confirms below that height. Change the option
only while no splice is under way: one that a single side has signed can then
be neither finished nor begun anew, and only a close by force is left.

### Converting a channel

A conversion (beignet#2151) turns a channel between bitcoin and an asset in
one splice. Its option, `dualFunding.assetConversion`, and the host's members
for it are described in the next section, "Recovering an unlocked splice",
from the paragraph that begins "Set `dualFunding.assetConversion`". A
conversion has run on regtest between three Beignet 0.47.15 nodes and Bitcoin
Core: a primary and a wallet, each with this library's host as its extension,
and a payer with no host. This library has no example of it yet. Such a run
takes these steps:

- **The nodes.** The primary and the wallet are fresh regtest wallets of
  generation 6: `beignet init --network regtest --asset-conversion`, or
  `finalTaprootWallet` and `assetConversion` in `BeignetNode`'s options.
  Each host is made with `fixedOutputFees` and a `dualFunding` policy with
  its `contribution` and `selectContribution` (see "Opening with two
  contributors"), a `selectSplice` for its splices,
  `assetSpliceRecovery: true`, `assetSplicePayments: true` and
  `assetConversion: {}` (an object; `true` is refused), and is handed to
  the node in `extensions`. The run also set `assetClose: true` for its
  cooperative closes. The primary's host is also made with `forwards`, and
  its service started with `forwarding` and a `primary` price for the asset
  (see "A primary"): it gives the conversion quotes. Both nodes then
  advertise bit 463.
- **The coins.** The primary funds each conversion from its own confirmed
  native witness coins, so it holds some beyond its fee coins and the coins
  its engine keeps for claims. With payments on, each node's engine keeps
  confirmed P2WPKH coins of at least the sponsor coin size
  (`host.sponsorStatus().coinSatoshis`) for its asset HTLC claims, the
  smallest first and as many as its channels' claims need. The run sent
  each node a few coins of about three times that size, so that its larger
  coins stayed free: a node whose coins are all kept so finds no input for
  its next opening (`ERR_BEIGNET_LN_FUNDING_INPUTS`, or for a plain final
  opening the engine's "SPONSOR_COINS_RESERVED: the wallet keeps ..."), and
  a primary none for its next conversion.
- **The channel.** To bitcoin, a channel of the private splice profile that
  holds units of one issuance: one opened as an asset, or one converted to
  an asset. A generation 6 node opens it with
  `lightningNode.openChannelV2(peer, { fundingSatoshis, dualFundedAssets: true })`,
  under the host's `contribution` and `selectContribution`, as the run did.
  The `dualFundedAssets` enrollment of "Opening with two contributors"
  makes a wallet of another kind, and a node refuses it beside
  `assetConversion` ("Asset conversion requires a separately enrolled final
  wallet"). To an asset, a channel opened as an asset and converted to
  bitcoin, or a plain final channel that both sides opened at the asset
  type's parameters: a dust limit of 354 sats and at most 83 accepted HTLCs.
  The engine refuses to convert a channel opened plain with any other
  parameters ("Asset conversion requires channel parameters that fit the
  asset type"). Before 0.47.9 a Beignet node opened plain final channels
  (`openChannelV2` with `finalTaproot: true`) at 483 HTLCs with no option
  for fewer. From Beignet 0.47.9 at both nodes nothing needs setting, and
  the run set nothing:
  a plain final channel between two nodes that both advertise bit 463
  opens at the asset type's parameters at both sides, accepts at most 83
  HTLCs in flight at each side, and can convert to an asset
  (beignet#2371). One opened before 0.47.9, or with a peer on an earlier
  version, keeps its parameters and cannot.
- **The conversion.** The wallet asks its primary for a quote
  (`quoteConversion`) and starts the conversion under it
  (`startConversion`). On Beignet 0.47.9 a fresh plain channel the wallet
  funded alone converts only once a payment over it has put the primary,
  its acceptor, at its channel reserve, a hundredth of the capacity and at
  least 546 sats: make that payment first, as the run did, or the quote is
  refused (`canConvert` says how much is missing). Mine the
  candidate to its lock depth, 3 blocks: both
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
  (`assetLightningBackup`, version 2 once a channel has converted to an
  asset or a primary has given a conversion, above)
  and the engine's backup; after each adoption, the asset wallet's
  records.
- **The way out.** Force close a converted channel through the node,
  `forceCloseChannel(channelId)` on `BeignetNode` or
  `beignet channel forceclose`, as the run did: each host then claims its
  own units by the era their funding belongs to. The service's
  `closeChannel({ channelId, force: true })` takes a channel of the private
  splice profile only on a host made with `assetClose`, and without it
  refuses with `ERR_BEIGNET_LN_UNKNOWN_CHANNEL`. The run made its
  cooperative closes with that option too (see "A cooperative close"), and
  the extension turns it on for every app (see "Closing the channel"). A channel held by a refused adoption (below)
  comes out the same way.

The run also took the wallet as the channel's opener and as its acceptor, a
channel opened as an asset to bitcoin and back, splices over converted
channels, a second conversion (asset, plain, asset), the primary's cancel,
reverts, reorganisations past an adoption, restarts at each step, force
closes, a breach, restores from version 2 backups and the cooperative close.
[lightning-limits.md](./lightning-limits.md#converting-a-channel)
lists what a conversion does and does not do, for an app to pass on.

### Recovering an unlocked splice

Use the matching engine's `--asset-splice-recovery` enrollment on each fresh
wallet and enable `dualFunding.assetSpliceRecovery` alongside the splice policy
in `createAssetLightningHost`. Each side commits its delayed asset balance to
both its ordinary key and a per-issuance revocation key. The wallet retains the
funding and exit proofs for each live funding outpoint.

A splice's funding proof bundle, which the host hands the engine, keeps in the
splice's receipts and stores once for all update rounds over that funding,
holds the funding output's proof files alone, one per issuance. A Taproot
Assets proof file carries the whole file of every input, so each output's file
of a splice repeats the funding's history: a splice of one issuance with an
asset change and a withdrawal kept three such files before, and keeps one now.
Each side keeps its own change and withdrawal files beside the
attempt, and the confirm imports the funding watch-only and those outputs as
its own, as before. The confirm no longer checks the peer's change and
withdrawal files: the final digest both hosts agree when the splice is
finalized binds every output's file, and the bundle stays local to each side,
so a peer on an earlier build still splices with this one. A splice finalized
before this version keeps its earlier bundle, every output's file, and is
confirmed, paid out and spliced from as before, as is an attempt planned
before it. Conversions keep every output's file.

From Beignet 0.47.9 an asset splice whose candidate would leave either side
below its channel reserve at the new capacity (for the opener, after the
commitment fee and anchors it pays) is refused once both contributions are
known and before anything is signed ("Asset splice requires both sides at their
channel reserve", beignet#2379). The side that refuses drops the attempt,
its host's `abandonSplice` releasing the wallet's inputs, the peer drops it
too, and the channel moves as before.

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
has no view. `held: true` (not the row's `engine: 'held'`) marks the view,
and until the channel is closed the row, of an era the engine holds the
channel on: a conversion whose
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
times ([the limits](./lightning-limits.md#converting-a-channel)).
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
engine converts for it (what that turns on is below). Apps may turn the option
on where such channels run, on regtest and
[on mainnet](#channels-on-mainnet), which has limits:
[the limits page](./lightning-limits.md#converting-a-channel)
says what a conversion does and does not do, and
[Converting a channel](#converting-a-channel) how it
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
units, or is refused before the ask when its balance cannot keep all that and
pay the fee. Above that it keeps the fee of one conversion back to bitcoin, at
the feerate of this one and at most a tenth of what it has left to trade, so
that a wallet that has spent its units can still go back. Payments may use
that as well. Where it would leave the taker no unit to buy, or the giver
below its reserve, all of it is traded.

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
the host's network and not restored from a backup, and the attempt is `signed` with
this context's channel, peer, direction, final digest and candidate output;
then that the candidate is buried at the binding's depth in the context's
block, with its merkle proof; then the proofs. To an asset, at both sides,
every file of the funding bundle, moved to that block, must match exactly
one expected output: the funding output under both sides' joint keys with
the first commitment's units and, when the quote giver's proposal has one,
the giver's asset change. To bitcoin both sides check the parent's joint
records, and the giver its withdrawal receipts at its own keys; the taker
checks no file, since it imports none. Verify writes nothing, and refuses
only a real fault, or the lock race below: the engine cannot revert a
confirmed candidate.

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
lock member's context while the member runs. Verify and confirm, and a
splice's `verifySpliceFunding` and `confirmSpliceFunding` as well, then
refuse at the lock check with a message that ends "Original device lock
disagrees with the candidate or chain". What a refused confirm wrote to the
asset store is quarantined, and the next ask at the same block writes it
again live. Where the chain only had no answer it stays as written, and the
next ask goes on from there. A conversion's verify and confirm say the refusal to `onError`
too, as they say every refusal (`ERR_BEIGNET_LN_CONVERSION_REFUSED`); a
splice's say nothing there. The newer observation asks a refused verify
again at once. From Beignet 0.47.8 the engine asks a refused confirm again
at once with a new context, at most five times for one observation, and
reports the refusal to the node's own `onError` only when it does not ask
again at once; the observation still running, or the next one, then asks,
as for any refusal. Before 0.47.8 it asked a confirm again at its next
chain check, up to a minute later. The refusal is benign: nothing is lost,
and the call lands at a later ask.

Retract comes when the adopted candidate leaves the chain, and again at
every start. It quarantines what confirm imported at that block, marks the
`digest/` row retracted (keeping whether confirm came) and the `era/` head
`reconciling`, and never deletes a part, a row or a record; the parent's
joint records and the giver's inputs stay spent. It refuses nothing for an
attempt it cannot find, nor in restored mode or for a wallet of another
network: a row its final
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
from `resume()` after the restored import, for a wallet of the host's network
alone, and never for a channel restored from a backup. A crash between its write and its row repeats the
same write at the next pass. Each later pass reads the row's block header,
for good, since nothing prunes the row; one that gets no answer changes
nothing ([chain trust](#chain-trust)). A host that runs `freighter.repairProofs()` at each block moves their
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
the start. (A primary in the extension below waits for its start first, ten
seconds at most.) An abandon releases the cancel's coins with the attempt's.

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
its cue (each attempt it names `funded`, `released` or, as one whose cancel
lost stays, `cancelled`, or `adopted` and held, on a channel it lists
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
conversion whose confirm stands in its `digest/` row is never taken. Of one
whose confirm was retracted, which holds its channel until that is closed,
the outputs are the re-anchor's: once the same chain reads prove its
candidate, the pass keeps that block in a `closed/` row, moves nothing and
says nothing. If the candidate's block leaves
the chain, the giver's imports are quarantined again and the row keeps the
end without a block; they come back once the candidate is buried in its
next block. As with the re-anchor, each later pass reads the row's block
header, and one that gets no answer changes nothing. The pass runs for a
wallet of the host's network alone, and never for a channel restored from a
backup, and a process that ends at any step is finished by the next pass from the row. A channel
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
generation 6, which the engine allows on regtest and
[on mainnet](#channels-on-mainnet), advertises bit 463,
the conversion's optional feature bit, in its init; a node of generation 5
advertises nothing new and converts nothing. Such a node opens and accepts
plain final channels with a peer of generation 6 that advertises the bit
too (from Beignet 0.47.9 at both ends, at the asset type's channel
parameters, so that they can convert to an asset: beignet#2371), offers
`startConversion` and answers a peer's conversion terms. Its
`cancelConversion` works, while `bumpConversion` refuses ("Asset conversion
host cannot bump a conversion"). It calls the lock members, and the quote
giver's timeout cancels a released candidate at each block; a timeout cancel
asked before `start()` with no kept answer is `NotReady`, which ends the
engine's automatic cancel for the rest of the process, so a daemon that sees
a block before the service starts runs without it, unless its host waits as
the extension's does. Every start tells the
abandons, the dropped attempts and the reverts the engine recorded, and the
engine broadcasts a released candidate again until it confirms, and sends
`splice_conflict` to its peers.

What an app then sees: the service's `quoteConversion`, `startConversion`
and `conversionStatus` reach real conversions; a channel's conversion is
listed in states beyond `pending` and `withdrawn`; the engine's
`CHANNEL_ERROR` texts come, and a channel it holds is listed `ERRORED`,
from Beignet 0.47.9 also one whose conversion's adoption it refused once
the funding was in a block (beignet#2375), with `htlcUsable: false` and
`conversion.held: true`, which `conversionStatus` and the service's
`channels()` row of an asset channel read as `held: true` with
`hold: 'refused'`, and whose way
out is a force close; payments, splices and the cooperative
close of a channel are refused while its conversion holds it quiet or its
candidate is released; and the init
carries bit 463. After an adoption the host's view and listing of the
channel follow its new type, and payments run over it (see the private
splice profile above), and so do splices. The restore also
takes a store
holding only the conversion rows an abandon or a revert wrote before the
service started (above). Apps may turn the option on where such channels
run, within
[its limits](./lightning-limits.md#converting-a-channel). With
Beignet 0.47.9 at both ends a plain final channel between two such nodes
opens ready to convert to an asset (see
[Converting a channel](#converting-a-channel)); one
opened before 0.47.9, or with a peer on an earlier version, cannot. Not
covered yet is how an app's existing Bitcoin wallet reaches a convertible
channel: nothing migrates an existing wallet.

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
([#234](https://github.com/coreyphillips/doberge/issues/234)). A backup is
the same with the prune as without it, and so is `conversionStatus`: one
small copy of a channel's last ended attempt stays until its next one is
agreed. Two things change where they show. A peer that reuses an attempt
ID after its record went is refused
for the quote the ID commits to, "Asset conversion quote was used", where
it was refused "Asset conversion attempt was abandoned". Once the quote
expires, the engine refuses the terms as expired before it asks the host,
as before. Only a host whose clock runs ahead of the engine's can refuse
them first, with "Asset conversion names no conversion quote of this
peer", once its book has let the quote go. A quote ID a taker reuses
after the old quote's use row went starts a conversion as a new quote,
counted toward the channel's 24 a day.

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
now. To bitcoin, `estimate.bitcoinMsat` is the worth of the units less the
fee. It is below 0 for a wallet without a unit, or with units worth less than
the fee: what they do not cover comes out of its own bitcoin in the channel.
The rate and the fee are firm, and the amounts are what a start trades as long
as the channel does not change: a payment changes them, and to an asset a new
commitment feerate can.
`receiveUnits` is how
many units the wallet can be paid over the channel right after a conversion
to an asset: those the primary brings of its own beside the ones it sells.
The wallet asks for as many as the primary offers, at no cost, and it is 0
when the primary brings none, or the channel is too small for units on both
sides. The start's own `trade.receiveUnits` is exact. Each quote the
primary gives counts toward its 24 a day for the channel and holds the
channel's one live quote until a start uses it or `expiresAt` passes, so
an ask before then is refused (`ERR_BEIGNET_LN_NO_QUOTE`). While it lives
it is also one of the 8 live quotes the primary gives this wallet,
conversion and payment quotes together; once the primary has recorded its
start, it is not. A balance that no rate makes worth trading is refused before the
ask ("Asset conversion has nothing to trade"), and one the quote's rate
makes worth nothing is refused after it, with that quote spent.
`startConversion({ channelId, quoteId, gives? })` starts the conversion
under a quote this wallet took, unused and unexpired, and converts the whole
balance at its rate and fee. It resolves once the engine has sent the
terms, with the attempt, the terms digest and the exact `trade` read from
the terms this side confirmed (`units`, and `bitcoinMsat`, which the fee is
in), or without `trade` when an abandon took them first.

`gives` is the amount a person confirmed, that is, what the wallet gives, as a
`bigint` from the `estimate` of the quote: to an asset sats, the fee included
and a part of a sat counted whole, `(estimate.bitcoinMsat + 999n) / 1000n`,
and to bitcoin units, `estimate.units`, which may be `0n`. The start then
converts for that amount or not at all. It is compared with the terms the
engine is about to send, so a payment that settled just before counts too.
When they give another amount the start is refused (`changed`) before anything
is sent, signed or spent. `details.gives` is then what a start gives now, in
the same unit, and the quote stays unused: show the person the new amount, and
start with it under the same quote while that lives. Without `gives` a start
converts whatever the channel holds by then.

`conversionStatus(channelId)` is undefined while the channel has had none,
and otherwise the engine's status of its newest
attempt (`engine`, unchanged) with this wallet's record beside it (`host`:
its state, role and quote). The engine names an attempt that ended early
only while it runs, and after that this wallet's record gives `engine`.
`host.trade` shows while the terms this side
confirmed are kept: the record keeps the quote's rate and, to bitcoin, the
units the taker sells beside them, so the trade stays after the book lets
the quote go; an abandon deletes the terms and the trade with them. A
record an earlier version wrote shows it only while the quote is kept too,
one to three minutes after the start, and to bitcoin only while the
channel's current ledger is at the parent's state: none once its conversion
confirmed, or while the channel is held. A `reason`
in either is the peer's text when the peer ended the attempt: data, never
to be trusted, unlike `reasonCode` (see the next section). Each call
refuses first a closed
service (`ERR_BEIGNET_LN_NOT_READY`) and a host without the option
(`ERR_BEIGNET_LN_UNSUPPORTED`). The quote and the start then refuse early,
in this order and in the engine's own words where it has them, what the
engine would refuse later: a channel the node does not list
(`ERR_BEIGNET_LN_UNKNOWN_CHANNEL`), with
`ERR_BEIGNET_LN_CONVERSION_REFUSED` any channel of a wallet restored with
asset channels ("A restored payout wallet cannot convert a channel") and
one that is no final channel ("Asset conversion requires a final channel,
not an ordinary one"), a peer not connected
(`ERR_BEIGNET_LN_PEER_OFFLINE`), for the start a quote it cannot start
(`ERR_BEIGNET_LN_QUOTE_EXPIRED`), then with
`ERR_BEIGNET_LN_CONVERSION_REFUSED` a conversion in progress, an HTLC, a
pending asset payment change, an asset update not delivered or a round in
progress, and to bitcoin a ledger the host cannot convert and histories at
the channel's funding output whose proofs would pass 4 MiB ("Asset
conversion proofs would exceed the 4 MiB limit"), and last a side below its
channel reserve ("Asset conversion requires both sides at their channel
reserve"). The engine's
own refusal of a start is `ERR_BEIGNET_LN_CONVERSION_REFUSED` with its
text, and its "Asset conversion host declined the terms" says this
wallet's reason instead when the decline was this start's. The reserve is a
hundredth of the capacity and at least 546 sats, for the opener after the
commitment fee and anchors it pays. From Beignet 0.47.9 both engines refuse
a start while either side is below it, and terms that would leave a side
below it, before anything is signed or funded. A fresh plain channel the
wallet funded alone holds nothing at its acceptor, so pay over it first. The two calls
count the opener's fee at the commitment feerate that the node lists for the
channel. A node whose wallet is not of generation 6
converts nothing, and the engine refuses every start there ("Asset conversion
is not offered by this node"). Apps may call it where generation 6 runs, on
regtest and [on mainnet](#channels-on-mainnet), within
[its limits](./lightning-limits.md#converting-a-channel).

### Why a conversion is refused, and what became of one

Every refusal of `quoteConversion` and `startConversion` names its reason in
`details.reason`, one word of the exported `ASSET_CONVERSION_REASONS`; the
message is for the log. A refusal by the engine that this library does not
know reads `failed`. A later version may add words: treat one your
application does not know as `failed`.

| Reason | What it means | What the person can do |
| --- | --- | --- |
| `below-reserve` | A side holds less bitcoin than the channel's reserve. `details.needs` names the `side`, `local` or `peer`, and the `satoshis` it lacks at least; it is absent when only the engine or the terms found it. | Pay over the channel when the peer lacks it, and be paid over it when this wallet does. |
| `nothing` | To an asset, this wallet has nothing above what the channel must keep (`needs` says how much it lacks at least). From `canConvert` also: the channel is already what was asked for. | Be paid over the channel first, unless it is already what was asked for. |
| `below-limit` | To an asset, this wallet would give less than the least that this host or its peer takes part in ([`limits`](#channels-on-mainnet)). `needs` says how much is missing, where this side finds it before it asks. | Be paid over the channel first. |
| `above-limit` | It would give more than the most. | Pay some of the bitcoin out first. The way back has no such limit. |
| `asset-not-taken` | The asset has a group, or was issued before those that this host or its peer takes. | Choose another asset. |
| `fee-short` | To bitcoin, the wallet's units and its bitcoin above the channel's reserve do not pay the fee. `needs` says how much the wallet lacks. | Be paid over the channel first, or ask at a lower feerate. |
| `busy` | A payment, an update, a splice, a funding that is not confirmed yet, live quotes, the day's quotes or what the primary trades in a day are in the way. | Wait, and ask again. With `details.wait` at `'day'` the channel had its quotes for the day, or the primary trades no more of that size today, so ask after midnight UTC. |
| `in-progress` | A conversion of the channel is running. | Wait for it. |
| `offline` | The peer is not connected. | Connect, and ask again. |
| `expired` | The quote is used or over, or does not fit the channel any more. | Ask for a new quote. |
| `no-price` | The primary gave no price: none is set, it is too old, it does not trade that way now, or no answer came. | Ask again later. |
| `feerate` | The feerate is not known, out of range, or below the node's floor. | Ask again, at a higher feerate. |
| `changed` | The wallet would give another amount than was confirmed (`gives` of `startConversion`), since the channel changed after the quote. | Look at the new amount, `details.gives`, and confirm that one: the same quote still starts. |
| `failed` | A step on this side failed, or the conversion's transaction was replaced or never confirmed. | Ask again, and report it when it stays. |
| `declined` | It was refused, or ended before both sides had agreed, and nothing says why. | Ask again, and ask the primary's operator when it stays. |
| `unfit` | The channel can never convert so: it is closed, too small or no final channel, its parameters do not fit, or it holds another asset or several issuances. | Use another channel. |
| `not-offered` | This node or its peer converts no channels. Nor does a wallet that was restored from a backup with asset channels in it. | Use a version or a peer that does. After such a restore, use a new wallet. |
| `proofs-too-big` | The proof files of the units pass the 4 MiB limit. | Close the channel, and open a new one with small proofs. |
| `peer-outdated` | The peer does not make the [newer transition proof format](#networks). | Ask the primary's operator to update. The channel stays as it is until then. |
| `outdated` | The peer makes the newer transition proof format, and this wallet does not. | Update this wallet. |
| `primary-short` | The primary holds too few units or too little bitcoin, or never trades so many units at once. | Ask its operator. |
| `primary-full` | The wallets of the primary hold as many units together as it sells them (`sells` of [its policy](#a-primary)). | Ask again later, or for less. |
| `not-named` | The primary sells units only to the wallets that its operator has named (`sellsTo` of its policy). | Ask its operator. |
| `held` | The node holds the channel (`hold` below). | Close it by force. After a `reorganization`, wait a few blocks first. |
| `records` | This wallet's records of the channel do not read, or do not fit it. | Ask again, and close it by force when it stays. |

`canConvert(channelId, target)` says beforehand whether a start could pass:
`{ ok: true }`, or `{ ok: false, reason, needs? }`. `target` is
`'to-asset'`, `'to-bitcoin'`, or the ID of the asset to convert to. It runs
the checks of the start itself, asks the primary nothing, and writes and
reserves nothing. `ok: true` means that nothing this wallet can see stands in
the way. What the primary asks, and whether it can pay, only its quote says.
To bitcoin it adds `spareSats`, what of the fee this wallet's bitcoin in the
channel can pay without any units. While the wallet holds units, what the
payment of the last ones takes with it is off already. Where that is less than
the fee (`ceil(feerate * 3000 / 1000)` sats at the feerate you would name),
tell the person before the last units are spent: without units the wallet can
go back to bitcoin only once it was paid again, or at a lower feerate. Two
things only a start says, and then each time: `unfit` for a plain channel opened
before Beignet 0.47.9, whose
parameters do not fit the asset type, and `not-offered` for a peer whose node
converts no channels.

`conversionStatus` says what became of the channel's newest attempt, the
same after a restart but for one hold and a peer's close, below:

- `reasonCode`: why it ended, one of the words above. Absent while it runs,
  beside `traded: 'everything'`, and for an attempt an earlier version of
  this library ended.
- `traded`: whether `nothing` was converted, or `everything`. Absent while
  it runs, and where it is not known: under a hold, also one of an earlier
  conversion, and where the node's record of it does not read. A conversion
  that is `stuck` itself converted `nothing`, and one that was `late`
  converted `everything` once the wallet has settled its part. Of a channel
  that was held for the conversion and closed, it is there once that is
  certain.
- `hold`, exactly while `held` is set: `reorganization` (the block of a
  finished conversion left the chain), `stuck` (that conversion can never
  confirm any more), `late` (one that counted as ended confirmed after all)
  or `refused` (the node did not take the channel up on a conversion that is
  in a block). A channel stays held until it is closed by force, after a
  `reorganization` also when the conversion confirms again; only a `refused`
  one can end by itself. Once the channel is closed it is not `held` any
  more, here and in `channels()`, and `close` says what came back. The node
  holds the channel, so the hold can be an earlier conversion's than the
  attempt it stands beside, and then no `close` comes.
  Beside an attempt that has ended it also reads `reorganization` while this
  wallet's records do not say which conversion it is: read it again after a
  few blocks.
  `channels()` lists an asset channel so held as `held: true` with the same
  `hold`, and nothing payable on it. A bitcoin channel has no row there.
  After an attempt that ended while the node was running, the node does not
  name the hold of an earlier conversion until it starts again: the status
  shows none and no event tells it, though the channel converts nothing and
  `channels()` still lists an asset channel as held.
- `close`, only where the channel closed before its conversion was done, or
  while it was held for it: `open` until it is certain which side of the
  conversion came back and, for `asset`, this wallet's units, if it held any,
  are in the wallet; then that side, `asset` or `bitcoin`. Neither says that
  the bitcoin is back: the closing transaction can still be unconfirmed, and
  after a force close the node sweeps the bitcoin only after the channel's
  delay. After a `reorganization` it is certain once the conversion is six
  blocks deep again and the close has spent its output. After a restart a
  peer's close shows only once the node has read it from the chain again.

  It can stay `open` for good. A wallet restored from a backup has no record
  of the conversion, so it cannot tell of a close on the new funding. After a
  `reorganization`, nothing tells of a peer that closes the channel as it was
  before the conversion while that is out of the chain. And after a force
  close `asset` can need the engine's word that the units are back: for a
  conversion to an asset after a `reorganization`, and where the channel
  closed as it was before a conversion to bitcoin. The engine does not give it
  while an output of the close stays unspent, such as a received HTLC the payer
  never times out.

`onEvent` gets a `conversion` event at each change of a conversion this
wallet agreed to, at both sides: its `channelId`, `attempt`, `direction` and
`state`, with `held` and `close` as `conversionStatus` gives them, and no
amounts. A change that came while the wallet was not running is told at its
next start. Each is stored as told before it is sent, so none comes twice;
an application that stopped in between reads `conversionStatus` when it
starts. A state that lasts only seconds can be left out, and the one after
it is told.

### A cooperative close

Set `dualFunding.assetClose` to true with `assetSpliceRecovery` and
`assetSplicePayments` to close channels of the private splice profile
cooperatively. It needs an engine that names `assetClose:v1`, among its
surfaces or as declared, as Beignet 0.47.1 and later do; the host refuses it
on any other engine, and without `assetSpliceRecovery`. It needs
`assetSplicePayments` too: the host takes the option without it, but the
service then neither lists these channels nor closes them, by force either.
It runs where such channels do. The extension turns it on by itself (see
[Closing the channel](#closing-the-channel)). Left out or `false`, nothing
changes. The option needs these from the engine:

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
held no units is `complete` as soon as the channel is closed, after a force
close only when no HTLC of the channel carries units: an HTLC's units can
still come to it, by a timeout or a preimage. Such a side waits for the engine
to read the close recovered, as below.

After a force close of such a channel, by either side, `recovery` is
`complete` once the engine reads the close recovered (`closeRecovered` in its
channel info): every output of this wallet's on the close, and every
second-level output of its own, spent 6 blocks deep, and each asset payout
imported. The engine stores it, so the row reads `complete` at once after a
restart. A `recovery` event says the change at the next `resume()`.

`forgetChannel(channelId)` drops the row of a channel of this profile once its
`recovery` is `complete` after a cooperative close, and after a force close
once the engine reads the close recovered, a side with no units included. It
refuses it before: while the channel is open, while its `recovery` is
`pending`, and after a force close the engine has not read recovered, since an
HTLC of the close or this wallet's bitcoin on it may still come back. It also
refuses it while the node holds ends of the channel's HTLCs this wallet has not
taken (`undeliveredOutcomes`). The row stays dropped after a restart, though the
engine still lists the channel. A wallet restored from a backup lists it again,
since a backup carries no such mark.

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
- `peer-outdated`: the peer does not make the [newer transition proof
  format](#networks), and this wallet does. It passes once the peer is
  updated. The other way round, a wallet that has to be updated itself, reads
  `state`.
- `ERR_BEIGNET_LN_RECOVERY`: the wallet was restored from a backup.
- `ERR_BEIGNET_KEY`: the Bitcoin wallet does not watch taproot addresses.

A close can begin without `closeChannel` too: by the daemon's own
`POST /channel/close`, or by the peer. The engine asks the host about these
first, and the host answers with the same checks, of the address that the engine
names. A refused close is not on this side's record. One of this node's own has
to be asked for again. A peer that asked keeps the close on its own record: it
sends no payment over the channel any more, still settles this wallet's, and is
told the reason if it runs Beignet 0.47.14 or later. This node asks the host
again 6 blocks later and on the next connection, and the close goes on once
nothing stands in its way.

`checkClose(channelId)` refuses in the same way, asks nobody and changes
nothing. It leaves out the wallet's own address, so it never says
`own-shutdown` or `ERR_BEIGNET_KEY`.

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
offers basic_mpp and carries a payment secret.

Direct invoices always take one HTLC. If every route query for the whole
amount fails to find a route within the fee limit, `quotePayment` rejects
with `ERR_BEIGNET_LN_PAYMENT` and `details.noRoute` set to `true`. It keeps
the quote named in the peer's route hint and asks for no replacement.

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
- **What the quote says.** `parts` counts the HTLCs. `channelIds` and
  `quoteIds` give each HTLC's channel and negotiated quote in send order.
  When a split uses one quote, every entry in `quoteIds` equals `quoteId`.
  `carrierMsat` counts all carriers, which leave with the payment beside
  the fee and outside `maxFeeMsat`. `assetAmount` counts all units,
  `milliSatoshi` is what the routes carry together and `feeMsat` is what
  they charge. Under a quote a channel, `quoteId` is
  the first part's quote, which names the payment, `assetRate` its rate,
  `expiresAt` the end of the first of the quotes to end, and `priced`
  false when any of their rates is the nominal one.
- **Refused with nothing sent** when the units, the slots or the bitcoin
  of the peer's channels fall short
  (`ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND`, with `details.partsNeeded` when
  it is the slots or the bitcoin), when the routes would take more than 8
  parts (`ERR_BEIGNET_LN_PAYMENT`, `partsNeeded: 9` and `noRoute: true`),
  when a part would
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

`service.peerAssetOffer(primaryPubkey, assetId)` asks what one of those
assets is called, how its amounts are shown and at what price the primary
trades it, before the wallet holds a unit. It answers `name`, `ticker`,
`decimalDisplay`, `bid`, `ask` and `receivedAt` (Unix seconds by the wallet's
clock), and leaves out what it does not know: all but the time for an asset
the primary does not offer by its ID.

- The primary sends the asset's genesis and metadata, and the wallet takes
  only what the asset ID proves and a proof of the asset can carry: a name is
  1 to 64 bytes of printable characters. The rest is left out and said to
  `onError`, and the price stays.
- The ID proves which name and metadata it was made from, not that they are
  true, nor that the asset was ever issued: anyone can use the name of
  another. Tell assets apart by ID. `name` and `ticker` come as they were
  written, so clean them before drawing them.
- `decimalDisplay` is 0 for an asset without decimals, and absent when its
  metadata did not come.
- `bid` is how many base units (not shifted by `decimalDisplay`) the primary
  gives for a bitcoin, and `ask` how many it takes for one: the rates its
  quotes start from, before a payment's size moves them. Only a quote holds a
  price.
- A description never changes: keep it, and ask with
  `{ skipDescription: true }` for a new price.

A primary reads the description from its own wallet's proofs and keeps what it
finds while the asset is offered. After a read that found nothing, or failed,
the next ask reads them again, at most once a minute for each asset. For an
asset its wallet does not hold yet, give the policy's entry a `description`:
the `genesis`, and the `meta` when it has any, as `freighter.lookupAsset`
answers them. A policy with a `description` that the asset ID does not commit
to is refused.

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
flight per peer). When that timer expires, the read yields one turn of the
event loop before timing out so a reply that arrived while synchronous work
held the thread is still delivered. A disconnect ends outstanding reads
for that peer with `ERR_BEIGNET_LN_PEER_OFFLINE`. A new connection can
request fresh terms immediately. List and offer slots become available as
the previous reads settle. With `dualFunding.assetSplicePayments` on, a
request of kind `2` (17 bytes) asks
for the primary's forwarding terms, and the reply carries its base fee and
proportional fee (u32 each) and CLTV delta (u16, at least 40), or nothing
when it states none. A wallet reads it before it makes an asset invoice whose
hint ends over a channel of the private splice profile, and waits at most two
seconds. `service.peerForwardingTerms(peer)` reads it for the app. A refused
read is said to `onError`, and the invoice names the last terms that peer
stated, or lnd's defaults; with channels of both kinds, each field of the hint
is the larger of the overlay channel's terms and the page's.

A request of kind `3` (50 bytes) asks about one asset: the header, the asset
ID, and a byte that is `1` when the wallet has the description already, else
`0`. The reply is the header and a TLV stream, each record optional: type 1
the genesis, 3 the metadata reveal (empty when it is over 65,000 bytes), 5 the
bid and 7 the ask, both encoded as a rate in a quote's accept. A reader
ignores an unknown odd type and refuses the reply for an unknown even one. A
read is allowed five seconds, and eight may wait at once beside those of the
list. A primary from before this page ignores the request, and the read times
out.

A request of kind `4` asks for a channel to hold an asset in, and
`service.askToHold(peer, ask)` sends it. It is the header and a TLV stream: type 1
the asset ID, 3 the 32 bytes of the wallet's act, 5 how many units it wants to be
able to receive (u64), 7 the ID of a channel between the two that it has no other
use for. Without type 3 it only asks, and nothing is opened. The reply is the header
and a TLV stream: type 1 a refusal, one word of capitals, and nothing beside it, or 3
the capacity in sats, 5 the units that can be received, 7 the ID of the channel once
it has one, 9 what a unit costs in msat, 11 the base fee in msat and 13 the
proportional fee in millionths of a payment into it (u64 each but the two IDs).
Unknown types are treated as on page 3, and the read has the same five seconds and
counts as one of the same eight. A primary without `hold` in its policy ignores the
request.

```ts
const ids = await service.listPeerAssetIds(primaryPubkey);
// Eight may wait at once: ask for more in turns.
const offers = await Promise.all(
	ids.slice(0, 8).map((assetId) =>
		service
			.peerAssetOffer(primaryPubkey, assetId)
			// A primary from before this page never answers: show the ID alone.
			.catch(() => ({ assetId }))
	)
);
const selectedId = await chooseAsset(offers);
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
  enough for the amounts. `peerAssetOffer` reads it too, and a throw leaves
  the price out there. `description`, when given, is what `peerAssetOffer`
  says of the asset. `spreadPpm` is what each side is off the mid.
  `maxUnitsOut` and `maxUnitsIn` bound what live quotes may commit the node
  to pay out and to take in, and 0 means that it does not trade that way. An
  application that lowers them by what a UTC day traded gives what they are
  as a day begins as `startOfDay: { out, in }`, so that a wallet is told when
  the next day helps. `lifetimeSeconds` is at most and by default 3600, and a
  quote for a conversion lives 600 at most.
  `start` refuses `forwarding` without `primary`, `primary` without
  `forwarding`, and both with `price`. `forwardingTerms` (whole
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
- A stored quote or invoice that does not parse ends every call that goes
  through all of them, with `ERR_LIGHTNING_STORAGE`, and so every price and
  the payments after it. With `onUnreadable(key, error)`, given to
  `createAssetLightningHost`, such a record is passed over there instead, and
  the callback has its key each time. What asks for that very record is
  refused either way. A node starts with one in any case: what its `bind` could
  not settle is said to `onError`, and is tried again each minute.
- The reject of a request to be paid has one of two words as its whole
  message where the wallet can ask for another amount: `rate-too-coarse`, and
  `channel-short` when the primary's side of that wallet's channels holds too
  few units beside the wallet's live quotes. The wallet's `quoteInvoice` then
  refuses with `ERR_BEIGNET_LN_RATE_TOO_COARSE` or
  `ERR_BEIGNET_LN_INSUFFICIENT_INBOUND`, and with `ERR_BEIGNET_LN_NO_QUOTE`
  for any other text. A missing price keeps the usual text. The reject of a
  request to pay says `channel-short` when the wallet's side of its channels
  holds fewer units than the payment takes, and `quotePayment` then refuses
  with `ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND`.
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
- With `dualFunding.assetConversion` on (within
  [its limits](./lightning-limits.md#converting-a-channel)), a
  started primary also gives conversion quotes (beignet#2151):
  an RFQ quote whose request carries the odd TLV 65,537 with the channel
  and the funding's
  feerate, for an asset ID of a policy entry by its ID or its group. To an
  asset (a buy quote) it is priced at the bid and fills the most units the
  channel's capacity buys; to bitcoin (a sell quote) at the ask and fills
  what every unit of the channel fetches; neither takes the payments'
  carrier adjustment, and each counts against `maxUnitsOut` or
  `maxUnitsIn` but never against what a peer's channels hold for payments.
  To a wallet without a unit the quote back to bitcoin is given whatever is
  left of `maxUnitsIn`, since nothing is bought on it: it fills 1 msat, so units
  that come before the start end it, unless all of them together are worth no
  more than that.
  A conversion quote a start used is spent: it no longer counts among the live
  quotes its peer may hold (`maxIssuedQuotesPerPeer`), and it still counts
  against `maxUnitsOut` or `maxUnitsIn` until it expires or its conversion is
  given up. The book keeps it until it expires.
  A channel has one live, unused conversion quote at a time and 24 in a UTC
  day (`ERR_BEIGNET_LN_PRICE_BOUND`), and one that is not open with the
  peer, has a conversion in progress or does not fit the direction is
  refused. Open is `NORMAL` for a bitcoin channel and `CHANNEL_READY` for
  an asset channel of the splice profile (an asset opening or a converted
  channel); a channel that is splicing, not at depth, held, closing or
  whose peer is away is not open. The taker trades its whole balance at
  the quote's rate when it starts: to an asset the most units its balance buys
  above its reserve, the room for ten asset payments and the fee of one
  conversion back, to bitcoin every unit it holds, which may be none (a giver
  short of the units' worth and its reserve brings the rest on chain, and one
  that opened the channel also brings one payment's share of the commitment
  fee), and it pays a flat fee of `ceil(feerate * 3000 / 1000)` sats, whatever
  the funding weighs; the primary pays the funding's fee from its own coin and
  keeps the rest of that fee. To an asset a giver that opened the channel
  keeps one payment's share of the commitment fee after the trade, and a giver
  is refused (`ERR_BEIGNET_LN_CONVERSION_REFUSED`, "Asset conversion would
  breach the quote giver's reserve") when its output, after the taker's first
  payment and while the taker's next payment is pending, could not pay the
  recovery of the units it would then hold. A conversion quote prices no
  payment: no forward, invoice or payment takes one (`ERR_BEIGNET_LN_PAYMENT`,
  "a conversion quote prices no payment", where one is named). A host without
  the option, a wallet, and an application's own `price` refuse every
  conversion request with `ERR_BEIGNET_LN_NO_QUOTE`, and the application's
  price is never asked.
- Before it gives a conversion quote, a primary checks that it can carry the
  conversion out, by the rules that fund it later: the units a start would
  sell now, their proofs, and its own coins for its part and the fee. The check
  reserves nothing, so a start can still be refused when they went elsewhere
  meanwhile. To an asset the quote counts on outputs of units that no other
  live quote counts on, and the start finds the same ones. The quote is
  counted toward the channel's 24 a day first, also when it is then refused;
  a channel that only has to wait for the quotes of others, one that is no
  final one, and every channel of a primary restored with asset channels, is
  refused before that. The
  reject of a conversion request says why in one word, its whole message:
  `primary-short` (too few units, too little bitcoin, or more than it ever
  trades at once), `no-price` (also for a limit of 0), `live-quote` (the
  channel's own, the eight of one wallet, those that fill `maxUnitsOut` or
  `maxUnitsIn`, or those that count on the units), `daily-limit` (the channel
  had its quotes, or only the next
  day has room for so many units) or `below-reserve`. To an asset it can also
  be one of the words for limits: `below-limit`, `above-limit`,
  `asset-not-taken`, `primary-full` or `not-named`. With any of these the quote
  was not counted, and nothing is in the way of the next ask. The asking wallet
  reads these ten and no other text; without one the reason is `declined`. The
  refusal itself, which says what is short, goes to the primary's `onError`.
  A peer learns whether the primary can carry out the conversion of that
  channel as it stands, at the feerate the peer names, and not what it lacks.
- Two functions of the policy can refuse a conversion to an asset, and nothing
  else. `sellsTo(peer)` says whether units are sold to the wallet with that
  node ID (`not-named`). `sells(sale, beside)` says whether one more sale may be
  quoted (`primary-full`): `sale` has the `channelId`, `assetId`, `units` and
  `quoteId`, and `beside` has the sales that are being quoted at the same
  moment. A throw of it says `no-price`. A start under the quote takes as many
  units as `sale` says, or more where the wallet was paid since, so a host that
  must hold to a number has to check the start as well, as the extension does.
  With either one left out, every wallet is sold to and every sale made.
- `hold(peer, ask)` of the policy answers a wallet that asks for a channel to hold
  an asset in, and opens it. Left out, no such ask is answered, as by a primary
  from before it. The library opens nothing by itself, and the extension has a
  `hold` of its own.
- The reject of a payment's quote, either way, says `primary-short`,
  `no-price`, `live-quote` or `daily-limit` in the same cases where one of
  the primary's limits is in the way. The wallet's call then fails with
  `ERR_BEIGNET_LN_NO_QUOTE` as for any reject, with the word in
  `details.peerMessage` and `details.wait` at `'day'` for the last.
- `conversionRoom: { sharePpm, maxUnits }` in an asset's entry lets a
  wallet be paid right after its conversion to the asset; left out, as by
  default, it can only send at first. The primary then brings units of its
  own to the conversion beside those it sells, `maxUnits` at most. With
  them the channel holds no more than what its whole capacity buys at the
  quote's rate and `sharePpm` millionths of that, nor more than `maxUnitsIn`
  as a day begins, under which it converts back. So where the wallet buys
  little they can be more than that share. They are what is left of one
  output of units where one fits, and that output comes back whole with the
  conversion to bitcoin: the history that every proof carries then grows by
  one proof a conversion and does not double. A request asks for them in the
  odd TLV 65,539 and the accept names them in the same one, so with an
  earlier version at either end the conversion runs without them.
  They stay the primary's: the wallet pays nothing for them, they count
  against no `maxUnitsOut`, and a conversion to bitcoin brings them home
  unpriced, though its quote counts them against `maxUnitsIn` with the
  channel's other units.
  [What the primary must hold for it](./lightning-limits.md#limits-still-open).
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

### Channels of the older proof format

A channel keeps the transition proof format it was opened with for as long as
it is open. One that an earlier version opened on a network with a [split tree
activation height](#networks) has `oldFormat: true` in `channels()`. An update
changes nothing in such a channel, and each stored commitment, a revoked one
too, stays claimable. But a commitment that splits its units leaves proofs
that no upgraded wallet takes, so:

- **It carries no more payments.** Quotes, payments and invoices use another
  channel, or fail with `ERR_BEIGNET_LN_OLD_CHANNEL`. A payment that still
  arrives for an invoice of before the update is taken.
- **Update both sides, then close it together.** The close is made in the
  newer format, and every unit comes back good. Until the other side is
  updated, `closeChannel()` refuses with `ERR_BEIGNET_LN_CLOSE`, reason
  `peer-outdated`. A close which that side asks for is not joined either:
  `onError` hears the same, and the channel stays as it is.
- **Ask for no close before both sides are updated**, from either side: one
  that the earlier version finishes loses the units of both. If one is under
  way and not finished, update both sides right after each other and keep both
  running until it is done. A Beignet node closes by force on its own when a
  close is not finished after ten blocks, whichever side asked for it. This
  wallet's own node does too, and asks nobody.
- **Do not leave such a channel lying.** A Beignet node also closes by force
  when its peer has been away for 2,016 blocks, about two weeks.
- **A force close loses the units of both sides**, unless one side holds them
  all. It gives back the bitcoin of both, but this wallet's comes in one
  output with its units, which nothing here can spend yet
  ([`refused`](#units-in-the-older-proof-format)). It is never refused, so
  say so before it.
- A channel with all its units on one side closes together with a peer of any
  version: nothing is split.

On regtest, a channel of the private splice profile that was made without
`splitTreeActivationHeight` reads `oldFormat` too once the option is on. When
its funding confirmed below that height, its next splice or conversion makes it
one of the newer format, and it carries payments again. It then closes together
only with a peer that makes the newer format, also with all its units on one
side. When its funding confirmed at or past that height, only a close by force
is left.

A close that both sides signed before the update, or a commitment that was
published before it, is not covered by any of this. The node sends such a
transaction again at each start until it confirms, as it did before, and the
units that it splits are lost.

A channel has `refused: 'old-format'` beside it when its own funding confirmed
at or after the height in the older format. Its units are lost however it
closes. Close it together for its bitcoin.

Do not go back to an earlier version while a channel opened with this one is
open on such a network: it cannot read it, and could not defend it. Nor while
a close of an older one is under way: the two sides would sign different
closes, and the channel would be closed by force.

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
- Bit 10 or 11 of that record says that a peer makes the newer [transition
  proof format](#networks), which this wallet says with bit 11 wherever it
  makes it. tapd sets it from v0.8.9 on, and from then on also requires STXO
  and spender proofs (bits 2 and 4) and opens channels only with a peer that
  makes the format. A channel with such a tapd has not been run with this
  library yet, so an open of either side is refused with
  `ERR_BEIGNET_LN_PEER_UNSUPPORTED`. An earlier tapd does not make the format,
  so on mainnet no asset channel with a tapd can be opened for now.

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

## The extension an app loads

`@doberge/beignet/extension` is the part every app has in common: the
extension a Beignet daemon loads to hold and use an asset over a Lightning
channel. An app writes a small loader, names it to the daemon
(`--extension`, see `docs/EXTENSIONS.md` in Beignet), and calls the routes.
The module makes the adapter and the Lightning host above, carries on
after a restart with what was under way, and looks after both at each
block. It is new and incomplete: a wallet gets a channel for an asset with it,
receives and sends units, and switches and closes that channel, and a primary
sells units, buys them back and forwards. Both send units that lie on chain to an
address.

The module runs on regtest, and on mainnet within
[limits](#channels-on-mainnet). The daemon has to run the Beignet installed
beside the module, so start it from the loader's own folder. Another version
is refused, and so is an engine without asset conversion. A daemon can
switch a channel only with a wallet made for it (see "Converting a channel").
What it does in any other wallet is [below](#a-wallet-that-can-hold-no-asset-yet).

A wallet can hold any number of assets, each in a channel of its own with its
primary, the node that converts for it, and its bitcoin in an ordinary channel
beside them. A channel gets units by a switch alone: an asset opening or
an asset splice that a peer asks for is refused. An ordinary channel can never
switch, and the module has nothing to do with it: no answer shows it. How a
channel with an asset ends is under "Closing the channel" below. This is the
smallest loader of a wallet:

```js
const { createAssetExtension } = require('@doberge/beignet/extension');

exports.beignetExtension = createAssetExtension({
	role: 'wallet',
	primaryPeer: () => process.env.ASSET_PRIMARY
});
```

and of a primary, whose app keeps the prices up to date:

```js
const { createAssetExtension } = require('@doberge/beignet/extension');

// By asset ID: { rate, time }.
const prices = {};

exports.beignetExtension = createAssetExtension({
	role: 'primary',
	price: (assetId) => prices[assetId]
});
```

A mistake in the options stops the daemon's start with a text that names
the option: a missing role, a name that is no option, an option of the
other role, or a value that does not fit. Nothing that is down stops it. A
chain server, a primary or a courier that does not answer is tried again
at the next block or within a minute, and `/info` lists what fails
meanwhile. `primaryPeer()` has 1.5 seconds to answer, after which the peer it
named last stands. A courier has 30, and longer to take a long proof.

**A record that does not read** stops no start either. It is passed over and
stays as it is, the log names its kind, and what goes by it alone is refused,
with `RECORDS_UNREADABLE` where nobody can say what it was. Every other asset,
channel and payment goes on, and so does the wallet's bitcoin. Three kinds are
about more than one thing:

- An act in the history. What is asked for by an ID and is not found is refused
  with `RECORDS_UNREADABLE` in the place of `NOT_FOUND` and `QUOTE_EXPIRED`, as
  it may be that act. No units are sent from the chain, since nobody can say that
  an address was never paid.
- A primary's count of what it sold today. It sells nothing until the day is over.
- The record of an output with units. Nobody can say which bitcoin of the wallet
  carries units then, so no asset is switched and none is sent from the chain.

For as long as a payment's quote or invoice or an act of the history does not
read, `failing` has the step `records`. It looks for no repair.

Three things no retry mends: a network the module or the host does not run
on, an engine that lacks something or is not the one beside the module, and the
asset channels of an app's own page ([below](#an-apps-own-page-for-assets)).
Without an asset channel the daemon then runs without its assets, and
`GET /extensions` and the routes say why. With one in its database it does not
start, and `START_FAILED` gives the same reason (`ASSET_PROVIDER_REQUIRED` from
`BeignetNode.create()`): nothing looks after any channel of the wallet until the
cause is put right.

|Option|Role|When left out|
|---|---|---|
|`role`|both|the daemon does not start|
|`primaryPeer()`|wallet|`/assets` refuses with `NO_PRIMARY`, and `/state` names it in `offers.reason`: it has no asset to choose then, and no bitcoin channel. A channel that holds an asset runs all the same|
|`reconnect(peer)`|wallet|the daemon has to dial its peers by itself, since the connection to the primary ends at each switch. `beignet` and `BeignetNode` do, unless `autoReconnect` is off. An app that connects its node itself, as on a phone, gives it: it is asked while a switch needs the primary, for ten minutes after, and while a close waits for it|
|`price(assetId)`|primary|no asset has a price, so nothing is quoted (see "What a primary trades" below)|
|`forwardingTerms`|primary|1,000 msat, 1 millionth and 40 blocks, the engine's defaults. A daemon with other routing options has to give them here too: wallets name these terms in their invoices. While they are known to be below what the daemon charges, nothing is quoted|
|`now()`|both|the system clock, in milliseconds|
|`lock`|both|a lock of this process, enough while no other program has the database open. One the app gives must come free: until it does, nothing is looked after, and `/info` does not say so. An app that changes asset records itself gives the lock that it works under ([below](#an-apps-own-page-for-assets))|
|`courier`|both|no address of this wallet's own, and no units to an address that names this courier; channels need none. `{ address, endpoint }` is a proof courier and its REST interface|
|`couriers`|both|units go to an address that names `courier`, and to no other. A list of more couriers, each like `courier`. An address names one of them where its host and port are the same. Two entries for one host need one endpoint|
|`fetch`|both|the global `fetch`. It reaches the couriers, for example through Tor. It has to follow no redirect: each request comes with `redirect: 'error'`, and an answer that says `redirected` is refused|
|`backup`|both|`/info` says that a backup is missing. `'app'` says that the app copies the wallet's database|

After a force close, a channel that got its units by a switch pays for its
claims from the wallet's other confirmed coins. No option here bounds what
that costs.

Every record is in the wallet's own database, in the rows the engine gives
the extension: `ln/` for the host, `t/` for the assets and their proofs,
and `app/1/` for the module. One copy of that database holds all of it. It
repairs the same wallet, and does not move it to another device.

The routes are under `/x/assets`. A `readonly` token can read, an `invoice`
token can receive, and the admin alone can send, swap, set up or switch a channel, and run a primary.
Units are decimal strings of whole base units, sats are numbers, and times
are milliseconds. Where an amount has a part of a sat, what leaves is rounded
up and what comes in is rounded down. What is not known is null, never 0, and
the `reason` beside it is a code. Every time in an answer has the wallet's own
time beside it, as `now`, for an app whose clock is another. An answer that the
daemon repeats for an idempotency key has the `now` of the first one, up to a
day ago.

- `GET /info`: `role`, `ready` and why not (`reason`), `network` with `open`
  (assets run on it: on any other no route answers), `limits` (below),
  `provesBlocks` (the node proves the blocks that a proof names, see [chain
  trust](#chain-trust)), whether this node and its `primary` can convert a
  channel (`converts`), whether the primary is connected, `backup`, and
  `failing`: each step that does not work now, with a code and since when.
  `limits` is null where nothing is limited. Else it has `switchSats`, the most
  of one switch to an asset, `heldSats` for all the asset channels of one primary
  together, and `mintedSince`, the first block of an asset that is taken, as
  `{ height, time }`. They are there before the wallet has a channel, so an app
  can say the most before anybody pays more in.
- `GET /state`: a row for each asset, and the channels beside them ([below](#what-the-wallet-holds)).
- `GET /assets`: the assets the primary offers, at most 100, each with its
  name and its price. It asks the primary now, so an app calls it as it opens its
  list: the rows of `/state` can be two minutes behind. `bid` is what the primary gives for one bitcoin and
  `ask` what it takes for one, in base units, as exact decimal numbers, and
  `priceAt` is when they came. A price is dropped after two minutes, and the
  asset stays. A primary that does not answer within four seconds gives way
  to the list it gave last since the daemon started. One that has no assets at
  all is refused with `PRIMARY_UNSUPPORTED`: it runs an older version, or has them
  switched off. Of a primary itself the list has no prices: `GET /primary` has the
  app's own.
- `GET /primary` and six `POST` routes under it are a primary's alone (see
  "What a primary trades" below).

An asset is named in the same way everywhere:
`{ assetId, shortId, name, ticker, decimals, source }`. The last four are
null until the asset's own genesis has said them, which the asset ID proves:
`source` is then `issuer`. `decimals` null is not 0: the amount can only be
shown in base units. What was learned is kept, also while the primary is away
and once it no longer offers the asset. Anyone can use the name of another, so
show the `shortId` beside it: the first and the last six characters of the ID.

**A route that acts names its asset,** as `assetId`, or as the `from` and `to` of
a switch or swap. One that is missing, that is no asset ID, or that the wallet neither
holds nor is offered is refused with `ASSET_UNKNOWN`. What is started by a quote
or asked about by its ID needs no asset beside it.

A refusal is a code with an HTTP status and one sentence, which the daemon
answers as `error.extension.code` and `error.message`.
`ASSET_EXTENSION_CODES` lists them all. What went wrong inside goes to the
daemon's log, with every long run of letters and digits taken out, and no
text of a peer's is in an answer. Events tell an app to refresh its view. They carry no amounts.

- Both roles emit `assets:status`, `assets:state` and `assets:error`. Both emit
  `assets:receive` and `assets:payment` with the asset ID, payment hash and phase,
  and `assets:onchain` with the asset ID, ID, quote ID and phase.
- A wallet emits `assets:hold` and `assets:switch` with the asset ID, ID, phase and
  confirmations. A switch also has `held`. Each change of `reason` sends an event.
  `assets:swap` carries `id`, `from`, `to`, `status`, `reason`, `assetId` and
  `assets`, the list of asset IDs involved.
- A primary also emits `assets:primary`.

An app can miss events while disconnected. On reconnect, read `/state` and
look up each operation still in progress.

### A wallet that can hold no asset yet

Only a wallet that was made for it can hold an asset in a channel. In any other
one, on mainnet and on regtest alike, the module shows what there is to choose,
so that an app can make the person such a wallet when they choose an asset:

- `GET /info` has `ready: false` and the `reason` `WALLET_UNSUPPORTED`. This is
  the one place to ask it. The rest of it is as ever.
- `GET /state` of a wallet has a row for each asset that its primary offers, with
  `stage: 'none'` and `WALLET_UNSUPPORTED` as the reason of `send` and `receive`.
  `GET /assets` has their prices. Both work as they do in every wallet, and the
  event `assets:state` comes when the list changes.
- Every other route refuses with `WALLET_UNSUPPORTED`, and of a primary all but
  `GET /info`.

The module has no part in the channels of such a wallet, also not in those of an
app's own page. It makes no key there and keeps nothing but the list and the
names, and the daemon starts with it, without it and with one that fails.

### An app's own page for assets

An app may have an extension of its own under the ID `assets`: a page that
mints, sends and receives units with this library, and keeps them in the same
rows. Page and module then work on the same units, and what the page made is
what a primary sells. Two things are theirs together:

- **One store.** `assetRows(context.storage)`, which the module exports, is the
  same object for the same `storage`. The page makes its stores of it
  (`store.keyValueStores(assetRows(context.storage))`). Over two of them both
  could give out the same key, or take the same coin.
- **One lock.** The `FlowLock` that the page's own calls take is the module's
  option `lock`.

What a send of the page has taken is not for sale from the moment it is
prepared, and what it mints is not before it has its blocks. Among the page's
other rows the module changes one thing, once: a key longer than 300 characters
that such a page has put under `T/` moves to `t/~/`, where `assetRows` looks for
it. Rows under `h/` are the page's own, and are neither read nor changed. A
backup of an older page can bring such keys back while the daemon runs: a page
that restores one calls `assetRows(context.storage)` again after it.

**Rows under `l/`** are asset channels of the page's own, which only the page can
look after. While there is one, and the module has no records under `ln/` yet, it
does not attach and says `OLDER_RECORDS`. Close those channels and remove the rows
first.

### What the wallet holds

`GET /state` answers `{ assets, bitcoinChannels, unknown, offers, now }`, for
both roles:

- `assets`: a row for each asset that the primary offers, in its order, and then
  one for each other that the wallet has a channel or units of. A primary has the
  same rows, with the channels of all its wallets in them.
- `bitcoinChannels`: the channels with the primary that hold bitcoin and can
  switch, and in which no switch is under way. One that is there for an asset that
  is [being set up](#holding-an-asset) stands in the row of that asset, and not
  here. The first is the one that the next
  switch takes, the one with the most of the wallet's bitcoin. Only a live quote
  for another asset has it take the one after.
- `unknown`: channels that hold or held an asset which no record names. There is
  money in them, so an app says that they are there.
- `offers`: what the rows know of the primary's list, null for a primary. `at` is
  when it came, and `reason` why it has not since: `NO_PRIMARY`;
  `PEER_UNREACHABLE`, away or silent; or `PRIMARY_UNSUPPORTED`, which is there and
  has no assets at all. Both are null until the first answer. The list is kept over
  a restart and is asked for again about every two minutes, so a row does not come
  and go with the connection. With `PRIMARY_UNSUPPORTED` only the rows of what the
  wallet holds are left.

This is a wallet that holds one asset and is offered another:

```json
{
	"assets": [
		{
			"assetId": "aa..01",
			"unit": { "assetId": "aa..01", "shortId": "aaaaaa...000001", "name": "Dollar", "ticker": "USD", "decimals": 2, "source": "issuer" },
			"offered": true,
			"stage": "ready",
			"reason": null,
			"progress": null,
			"balance": { "units": "3177", "inChannels": "3177", "arriving": "0", "onChain": "0", "sending": "0", "reason": null },
			"send": { "maxUnits": "3177", "reason": null },
			"receive": { "maxUnits": "46800", "reason": null },
			"onChain": null,
			"channels": [
				{
					"channelId": "c1..", "peer": "02..", "state": "open", "held": false, "closing": false,
					"sats": 6550, "units": "3177", "receivableUnits": "46800", "sendablePayments": 11,
					"arriving": null, "switch": null, "close": null
				}
			]
		},
		{
			"assetId": "bb..02",
			"unit": { "assetId": "bb..02", "shortId": "bbbbbb...000002", "name": "Gold", "ticker": "XAU", "decimals": 4, "source": "issuer" },
			"offered": true,
			"stage": "none",
			"reason": null,
			"progress": null,
			"balance": { "units": "0", "inChannels": "0", "arriving": "0", "onChain": "0", "sending": "0", "reason": null },
			"send": { "maxUnits": "0", "reason": "NO_CHANNEL" },
			"receive": { "maxUnits": "0", "reason": "NO_CHANNEL" },
			"onChain": null,
			"channels": []
		}
	],
	"bitcoinChannels": [],
	"unknown": [],
	"offers": { "at": 1796500000000, "reason": null },
	"now": 1796500042000
}
```

**A row.** `offered` is null while the primary has never said what it offers.
`stage` is how far the asset is:

|`stage`|What it says|
|---|---|
|`none`|it has no channel. Units of it can still lie on chain|
|`setting-up`|it gets [its first channel](#holding-an-asset), or one is being switched to it, with its `progress`|
|`ready`|its channel holds it. What passes by itself is no other stage: `send` and `receive` have the reason, as `PEER_UNREACHABLE` or `CHANNEL_SETTLING`|
|`closing`|its last channel is being switched back to bitcoin, or closes, with its `progress`|
|`wrong`|something that does not pass by itself. `reason` is `CHANNEL_HELD`, `CHANNEL_FAILED`, `SWITCH_FAILED` or `RECORDS_UNREADABLE`. An asset that could not be set up says so for a day, with [the reason](#what-holding-an-asset-is-refused-with), or until it is asked for again|

`progress` is `{ step, confirmations, needed, reason, since }`, with `asking`,
`opening`, `filling`, `switching`, `switching-back` or `closing` as its `step`.
`reason` is what it waits for beside its blocks. `confirmations` is null where there is none to count yet, and for a
channel that one side closed alone.

**Each unit is in one place**, and `balance.units` is the figure to show. It is
the sum of the next three:

- `inChannels`: this side's in channels that do not close, without those that
  payments under way carry. While a channel is being switched to the asset it has
  none yet.
- `arriving`: those on their way back from channels that close. The channel says
  the same of itself, as `{ units, since, reason }`. `since` is
  when this wallet first saw the close. A close that both sides signed gives
  them back with its 7th block. After a force close they are back with the first
  confirmation of the claim that pays them: about a block later where the other
  side closed, and after the channel's delay where this side did. If that block
  leaves the chain they are where they were before it, until the next one has
  them.
- `onChain`: those on chain. The row's own `onChain` says more of them, as
  `{ sendableUnits, sats, confirmations, reason }`, and is null where there are
  none. `sendableUnits` are those in a
  final block that no send, switch or claim holds: final is 6 confirmations, and
  1 on a regtest without mainnet's rules. `confirmations` is that of the
  youngest output that is not final, and null once all are. `sats` is the
  bitcoin on these outputs, which is not in the wallet's bitcoin balance. Once
  the transaction of a send is out, what it has left with the wallet is here in
  the place of what it has spent: the units that stay, 1,000 sats, and its own
  confirmations.

`balance.sending` is not in that sum: the units in
payments out, their fees with them, that are neither decided nor back. Where
the channel closes under a payment, the chain decides it, which takes 6 blocks
from its claim on. A claim that brings its units home before that has them in
`onChain` from its first confirmation, and no longer here. A payment that is
`uncertain` in the history is here for as long as its channel has it. The
units that [a send from the chain](#sending-units-on-chain) takes to an address
are here as well, from its start until it has its confirmations. Then they are
the receiver's. If it fails they are in `onChain` again.

`GET /history` is a list to read, and no figure to add to these: its rows are
written at moments of their own, so one can say `sending` for a while when the
units of its payment are back already.

What is not known is null, never 0, and `reason` says why: `RECORDS_UNREADABLE`,
`CHAIN_NO_ANSWER` where the node knows no block yet, and `CHANNEL_CLOSING` in
`arriving` for a channel that closed before its switch was done, until the chain
has taken one side of it. Say so when units have not come two weeks after
`since`: in [rare cases](lightning-limits.md#limits-still-open) they never do.

**`send` and `receive`** are the most that one payment carries now, as
`{ maxUnits, reason }`. Both can be below what the channel holds.

**A channel** is one of `channels`, with the live one first and those that close
after it, or one of the other two lists:

- `state` is `opening`, `open`, `waiting`, `closing` or `failed`. `held` says that
  it carries no payment because of a switch, and `switch` and `close` are what
  [these](#switching-the-channel) [two](#closing-the-channel) say of it while they
  are under way.
- `sats` is this side's bitcoin in it, and null where nobody knows. The daemon's
  `GET /balance` has the same bitcoin: that of a channel with bitcoin in
  `lightning`, and that of one with an asset in `assetChannelSats`. Count one or
  the other.
- `units` and `receivableUnits` are this side's units and the other side's. Of one
  that closes, `sats` and `units` say what it had, and `arriving` what has still to
  come of it. The balance has it in one place all the same.
- `sendablePayments` says how many more payments this side's bitcoin in the
  channel carries. Each takes a few hundred satoshis of it along, and one that
  comes in brings as much back. At 0, `send` says `CHANNEL_BITCOIN_SHORT`. A
  person who still has units then can be paid once, or switch back to bitcoin:
  that sells the units, and its fee comes out of them where they are worth it.
  Where the other side has too little, `receive` says
  `PEER_CHANNEL_BITCOIN_SHORT`.

The module makes one channel for an asset. Where there are two all the same, the
row adds their units up. A payment out can go over both, and one in comes over one
of them.

A channel that had units closes until they are in the wallet, and one without
until its bitcoin is out of it. One that closes before its switch is done, or while
it is held for one, closes until it is certain which side of the switch came
back. Then it leaves `/state`, and units that came back are in the wallet.
Bitcoin may not be: the closing transaction can still be unconfirmed, and after
a force close the bitcoin stays locked for the channel's delay. In rare cases
that is never certain, nor for a channel that was held for an earlier switch than
its newest: such a one stays in the list.

### When the chain server does not answer

A wallet goes by the chain server for new blocks and, where its node proves
them, for the headers by which it does. The step `blocks` of `failing` says
when a server does not give these, from the daemon's first start on, so an app
can say it before anybody opens a channel over such a server.

|Code|What it says|
|---|---|
|`CHAIN_NO_ANSWER`|the server does not answer, or gives too little to check a block. Some servers do not give the lists of headers that this takes|
|`CHAIN_SILENT`|the newest block that the wallet knows is more than a day old: the server stands still, or gives no new blocks. Not on regtest, where nobody mines by the clock|

Nothing is lost by either, and nothing is decided without the answer. The wallet
asks again at each block and once a minute. Meanwhile no switch to an asset
begins. A switch or a close that is under way waits, with the code as its
`reason` and since when, and so does what a channel closed by force pays out,
which the step `payouts` names as well. A close by one side alone has
`CHAIN_NO_ANSWER` too once the server has not shown its transaction for ten
minutes. An app that sees the same code for an hour offers to name another
server. Any other step that needed an answer of the
server and got none has `CHAIN_NO_ANSWER` too.

### Holding an asset

An asset gets its first channel in one act. A person chooses an asset, sees once
what it takes and agrees, and some blocks later it is there. There is nothing to
pay in and nothing to copy, and the app, the phone and both nodes can stop and
start again at any moment. What it takes is an ordinary channel with the primary
that has enough of the wallet's bitcoin in it.

- `POST /hold/quote { assetId, receiveUnits? }` says what it takes, and begins
  nothing: `{ quoteId, assetId, movesSats, feeSats, keepsSats, buysSats, receiveUnits,
  blocks, expiresAt, now }`. `movesSats` goes over from the ordinary channel into
  the new one. `feeSats` is what is gone in the end: the fee of the switch, which
  comes out of `movesSats`, and what the primary takes for the payment, which
  comes beside it. `keepsSats` stays the wallet's bitcoin in the new channel, and
  `buysSats` buys the first units. Add `movesSats` to what the wallet already
  has in this channel, then subtract `keepsSats` and the switch fee. The least
  `buysSats` can be is zero. `receiveUnits` is about what the
  wallet can be paid in it at once. An app that asks for so many of them gets a
  larger channel where that takes one. `blocks` is how many it takes at the least.
  A quote is good for ten minutes.
- `POST /hold { quoteId }` begins it, once for a quote however often it is asked
  for, and answers how it stands.
- `POST /hold/cancel { id }` ends setup during `asking` or `opening`. The answer
  has `phase: 'cancelled'`. The wallet stops showing `setting-up` and makes no
  payment. A channel the primary has opened can still be used later. Repeating
  the request returns the same act. Pass `{ assetId }` alone to refer to the
  most recent setup of that asset. Use the ID when retrying an earlier request.

While setup runs, the asset has `stage: 'setting-up'`. The `step` of its
`progress` says how far it has got.

|`step`|What happens|
|---|---|
|`asking`|the wallet asks its primary for a channel|
|`opening`|the primary has opened one with its own coins alone, and the channel waits for its blocks|
|`filling`|the wallet pays itself over the primary, out of its ordinary channel and into the new one|
|`switching`|the new channel is [switched](#switching-the-channel) to the asset|

One act is about one asset, and any number of them can run side by side, beside
the payments of the wallet too. A channel between the two that can switch already
is used in the place of a new one while the wallet has no more in it than about
what goes over. One with more in it is left alone, since a switch takes all.

**What was agreed to holds.** Before the wallet pays it asks the primary once
more, and looks at the fees of that moment. Up to a tenth more than the quote said
goes on without a word. Above that the act is over, with `HOLD_COSTS_MORE`.

**Nothing is opened or paid twice.** Each step is written down before it is done,
on both sides, and the same act always gets the same channel. Where a stop left an
opening that the wallet has not signed with the primary alone, the primary gives it
up and opens another one. The hash of the payment is written down before anything is
sent, and the payment is looked up before another one is made. An act that is over
early leaves the bitcoin in a channel of the wallet's: the new one is then in
`bitcoinChannels`, and serves the next act for any asset.

**What passes by itself is waited for,** with its code as the `reason` of
`progress`: a primary that is away or has too little for the moment, a price that is
missing, a channel that still settles. An act waits for two days at the most, and for
ten minutes where another payment holds the bitcoin that should go over. A payment
that is out is waited for however long that takes.

What `POST /hold` answers is `{ id, phase, assetId, movesSats, feeSats, keepsSats,
buysSats, receiveUnits, units, channelId, txid, confirmations, needed, reason, since, at, now
}`. `phase` is one of the four steps, `done`, `failed` or `cancelled`. `units` are the first
ones, null until the switch is agreed. `txid` is the transaction of the opening,
and then that of the switch. The act is one row of [the history](#the-history).

### What holding an asset is refused with

The quote and the start refuse with these, and an act that is over has one of them
as the `reason` of its asset. Those of [a switch](#what-a-switch-is-refused-with)
can come as well, and mean the same.

|Code|What an app can do|
|---|---|
|`ASSET_HELD`|nothing: the asset has a channel already|
|`HOLD_IN_PROGRESS`|show the one that is under way|
|`BITCOIN_CHANNEL_MISSING`|open an ordinary channel with the primary first|
|`BITCOIN_CHANNEL_SHORT`|be paid over the ordinary channel first. `needs` says how many sats are missing|
|`HOLD_CANNOT_CANCEL`|read the act again. Only a setup still in `asking` or `opening` can be cancelled|
|`HOLD_COSTS_MORE`|ask for a new quote: nothing was paid|
|`HOLD_FAILED`|ask for a new quote: the channel did not open, or the payment found no way three times|
|`PRIMARY_SHORT`|try later, and ask the primary's operator when it stays: it has too few units or coins|
|`PRIMARY_OUTDATED`|ask the primary's operator to update it: it answers, and does not know this question|

### Switching the channel

A switch trades all that the wallet has in one channel for the other unit, but
for the bitcoin the channel must keep. It takes one transaction on chain, and
the channel carries no payment until that has 3 confirmations. The wallet's other
channels go on meanwhile, and another one can switch at the same time. `from` and
`to` are `bitcoin` on one side and an asset ID on the other, and an amount is
`{ sats }` or `{ assetId, units }`.

To an asset, a switch takes the bitcoin channel with the most of the wallet's
bitcoin, and back to bitcoin the asset's own. An app that wants another one names
its `channelId`. An asset that has a channel gets no second one
(`SWITCH_NOTHING`), and one channel that was switched back is free for the next
asset.

A switch to an asset leaves the wallet some bitcoin in the channel: its
reserve, what ten payments take, and the fee of one switch back, at most a
tenth of what it trades. That stays the person's and comes home with the switch
back, or when the channel is closed. So a wallet that has spent every unit can
as a rule still switch back to bitcoin. Its bitcoin in the channel pays the fee
then, or the part of it that the last units do not cover. Where payments have
used that bitcoin or the fee has risen, it cannot: `SWITCH_FEE_SHORT` says so.

- `GET /switch?from=&to=` says whether a channel can switch now: `can`, and the
  `reason` when it cannot. `channelId` is the one that it would take, null where
  there is none. `needs` is the bitcoin that is missing at least,
  on the `side` of the `wallet` or the `primary`. It asks the primary
  nothing: whether that one has enough for the switch, and at what price,
  only the quote says. To an asset, `givesAbout` is what would leave the wallet
  now, the fee included, up to one unit's worth more than the quote will say.
  `mostSats` is the most of it that [the network](#channels-on-mainnet) lets one
  switch take, here and in the quote. It is null elsewhere, and on every way back.
- `POST /switch/quote { from, to, channelId?, satPerVbyte? }` says what the switch
  of `channelId` `gives` and
  `getsAbout`, with `feeSats` counted in. On the way back to bitcoin with
  units worth less than the fee, or none, `getsAbout` is 0 sats and
  `feeFromBalanceSats` what of the fee they do not cover. The wallet's bitcoin
  in the channel pays that part, and it is 0 for any other switch. `keepsSats`
  is the wallet's bitcoin that stays in the channel, and `receiveUnits` about
  what it can be paid right after a switch to an asset. `expiresAt` is two
  minutes away at most. A switch gives what its quote said, to the sat or the
  unit, or nothing: once a payment or a new fee rate of the channel has
  changed that, the quote starts nothing (`SWITCH_CHANGED`), and the next one
  comes after `expiresAt`.
- `POST /switch/start { quoteId }` starts it, once for a quote, and answers
  within ten seconds with the switch as it stands then.
- `GET /switch/status?id=` says how it stands, also long after its end. The
  `id` is the `quoteId`.

A switch is `{ id, channelId, phase, assetId, from, to, gives, gets, receiveUnits,
feeSats, feeFromBalanceSats, satPerVbyte, txid, confirmations, needed, held,
reason, since, at, now }`, the same in both answers and in the `switch` of a
channel in `/state`. `assetId` is the asset of it, whichever way it goes. Of a
switch that something else than this module began, what nobody knows is null.
`gives` and `gets` are exact, and null until both sides have agreed.
`satPerVbyte` is the rate of its transaction, which nobody can raise any more.
`since` says from when on `reason` is what it is.

|`phase`|What it says|
|---|---|
|`starting`|the primary was asked, and nothing is agreed yet|
|`agreeing`|both sides sign|
|`confirming`|the transaction is out, with `confirmations` of the `needed` blocks. Null: not read yet. It can have them all for a moment, until the wallet has taken over what came in. `reason` names [what the chain server does not give](#when-the-chain-server-does-not-answer), and is null while it does|
|`done`|the channel holds what it was switched to|
|`returned`|nothing was traded, and the channel is as it was. `reason` says why|
|`cancelling`|it is being taken back on chain. It ends as `returned`, or as `done` if the switch confirms first|
|`closed`|the channel closed before the switch was done, or while it was `held`. One side of the switch comes back on chain, and this does not say that it has|
|`stuck`|its transaction can never confirm any more. Force close the channel|
|`uncertain`|it is not known what became of it. With `held`, its block left the chain, or the channel is held for an earlier switch: it stays so until the channel is closed. Without, a record does not read now, and it ends by itself once that does|

`held` says that the channel carries no payment because of a switch. Beside
`confirming` and `cancelling` that can end by itself, once the wallet has taken
over what is on chain. Beside any other phase it stays, also when a switch that
a reorganization took back confirms again: force close the channel, after a
reorganization once a few blocks have passed. So an app shows such a switch as
a channel to close, and not as one to wait for. Once the channel has closed it
is not `held` any more, and the switch is `closed`.

- An app that lost an answer sends the same `quoteId` again, or reads the
  status: it is told how the switch stands, and nothing starts twice. With an
  idempotency key the daemon repeats its first answer for a day, so follow a
  switch by its status.
- `NOT_FOUND` means that no switch was started with that quote so far. It is
  final once the quote's `expiresAt` has come: until then a start can still be
  on its way. While the wallet looks whether one can begin, the status is
  `SWITCH_BUSY`.
- A refused start has `details.started: false` where nothing began. Without it
  nobody could tell at that moment, and the status says it later.
- The primary gives a channel one quote at a time. While one is live, the same
  ask gets the same quote, after a restart too, until a start has used it. Any
  other ask for that channel is `SWITCH_BUSY`, and `retryAt` says when the next can
  come. So a channel with a live quote to one asset gets none to another. A switch
  that names no `channelId` takes the next channel then, where there is one.
- Without `held`, a switch stays `uncertain` for good only where something else
  than this module has switched the channel since. It keeps no new switch from
  starting.
- `satPerVbyte` is above 0 and at most 250. Left out, it is 1.5 times the
  wallet's estimate for a fast transaction, since nobody can raise the fee once
  both sides have signed. Below the estimate for six blocks, and without an
  estimate of the last half hour, the quote is refused with `SWITCH_FEERATE`.
- The fee is the same for a small amount and for a large one, so it can be much of
  a small one. No amount is refused for it: show `feeSats` before the start.
- `warnings` stand in the way of nothing. `UNPAID_INVOICES` counts the
  invoices that wait for their payment and that nobody can pay after the switch:
  those in the asset, or those in bitcoin where no other channel of the wallet can
  take them in. `SWITCH_FEE_SHORT` comes from `GET /switch` on the way back
  alone: with no units left, the wallet's bitcoin in the channel would not pay
  the fee of the switch back by today's estimate, and `needs` says what it
  lacks. Show it before a person spends the last units. `CHAIN_NO_ANSWER` and
  `CHAIN_SILENT` come on the way back too: the switch can begin, and does not
  end before the chain server answers again.

### What a switch is refused with

`GET /switch` names these as its `reason`, and a quote and a start refuse with
them.

|Code|What an app can do|
|---|---|
|`INVALID_PARAMS`|mend the field the message names. One of `from` and `to` is `bitcoin`, and the other an asset|
|`ASSET_UNKNOWN`|name an asset of `/state`|
|`SWITCH_NOTHING`|nothing: the asset has a channel already, or the channel is empty|
|`SWITCH_FEE_SHORT`|name a lower `satPerVbyte`, or be paid over the channel first: neither the units nor the wallet's bitcoin in the channel pay the fee of the switch back. `needs` says what is missing. A person who wants to end the channel closes it together with the primary (below), and not by force|
|`SWITCH_BELOW_RESERVE`|one side of the channel has too little bitcoin. Pay over the channel first when it is the primary's, and be paid when it is the wallet's|
|`SWITCH_BELOW_LIMIT`|be paid over the channel first: the wallet has less bitcoin in it than what the channel must keep and the fee take, with one unit beside them. `needs` says what is missing. It is less while fees are lower. A quote can still be up to one unit's worth short, and is given once that much more is there|
|`SWITCH_ABOVE_LIMIT`|pay some of the bitcoin in the channel out first: one switch to an asset takes no more than `mostSats`, and a part of what is in the channel cannot be switched|
|`SWITCH_BUSY`|try again at `retryAt`. Where there is none, in a moment, or in some minutes: the primary may have quotes out to other wallets for all that it trades at a time|
|`PRIMARY_DAILY_LIMIT`|try again at `retryAt`, 00:00 UTC. A primary gives a channel 24 quotes a day, and trades no more in a day than its operator allows|
|`SWITCH_IN_PROGRESS`|show the switch that is under way|
|`QUOTE_EXPIRED`|ask for a new quote|
|`PEER_GAVE_NO_PRICE`, `PEER_UNREACHABLE`, `ASSETS_STARTING`, `SERVICE_DRAINING`|try again in a moment|
|`SWITCH_FEERATE`|name a higher `satPerVbyte`, or try later|
|`CHAIN_NO_ANSWER`, `CHAIN_SILENT`|name another chain server when it stays. A switch to an asset begins only while blocks come and can be checked, since it could not end otherwise. The way back is not refused for it|
|`SWITCH_CHANGED`|ask for a new quote at `retryAt`, and show the person its amount: the switch would give another one than the last quote said|
|`SWITCH_NOT_OFFERED`|use another primary: one whose node makes no switches says so only at the start. A wallet restored from a backup with an asset channel in it makes none with anybody, and only a new wallet helps|
|`SWITCH_UNFIT`|from one asset to another, switch to bitcoin first. Otherwise use another channel: one that was opened before Beignet 0.47.9 can say so only at the start|
|`SWITCH_PROOFS_TOO_BIG`|close the channel: the proofs of its units are too long to send|
|`PRIMARY_SHORT`|try later, and ask the primary's operator when it stays: it has too little, or never trades so much at a time|
|`PRIMARY_FULL`|try later: the wallets of the primary hold about as much together as they may. Paying, being paid and switching back go on|
|`WALLET_NOT_NAMED`|ask the primary's operator to name this wallet, by its node ID|
|`ASSET_NOT_TAKEN`|use another asset: this one has a group, or was issued too early|
|`PRIMARY_DECLINED`|ask for a new quote. The two sides did not agree, and nothing says which of them refused: the price can have ended meanwhile. Ask the primary's operator when it stays|
|`NO_PRIMARY`|name one: the wallet has no channel to switch without it|
|`NO_CHANNEL`|open a channel with the primary that can switch: there is none with bitcoin in it. Back to bitcoin: the asset has no channel|
|`CHANNEL_CLOSING`|nothing: what the channel has comes back on chain|
|`CHANNEL_HELD`|force close the channel, after a reorganization once a few blocks have passed. Only beside a switch that is `confirming` or `cancelling` can the hold end by itself|
|`SWITCH_RECORDS`|ask again, and force close the channel when it stays so|
|`SWITCH_FAILED`|ask for a new quote. A step failed, which the daemon's log names, or the transaction was taken back, by either side, or never confirmed|
|`RECORDS_UNREADABLE`, `WALLET_ERROR`|the daemon's log says more|

### Closing the channel

A channel that holds an asset ends in one of three ways. An app offers them in
this order:

1. **Switch it back to bitcoin** and close it as any bitcoin channel. No unit
   is left on chain then.
2. **Close it together** with the other side, with the two routes here. It is
   for a wallet that has spent its units and cannot pay the switch back
   (`SWITCH_FEE_SHORT`), and for one whose primary trades nothing now. It asks
   for no price, and a primary that was stopped takes part. Units that the
   wallet still has lie on chain afterwards, where they can only be
   [sent to an address](#sending-units-on-chain).
3. **Force close it** with the daemon's `POST /channel/forceclose`. That costs
   more, and locks what the side that closes has in it, bitcoin and units, for
   the channel's delay, 144 blocks as a rule. It is the person's choice: the
   module never does it by itself.

- `GET /close?channelId=` says whether the two sides can close the channel now:
  `can`, and the `reason` when they cannot. `gets` is what comes back:
  `{ sats, assetId, units, withUnitsSats }`, where `withUnitsSats` lies with the
  units and is not in `sats`. `feeSats` is what this side pays. The side that
  opened the channel pays all of it, by its node's own estimate: about that
  much for it, and 0 for the other side. Only a side with no units, and with too
  little bitcoin for an output of its own, leaves that rest to the fee.
- `POST /close { channelId }` asks for the close, once for a channel. From then
  on the channel takes no new payment, and nothing takes the close back.
  Payments that are under way end first. Refused with `details.started: false`,
  nothing has changed: the channel is as it was.

`warnings` stand in the way of nothing. `UNITS_ON_CHAIN`: the wallet still has
units there, so show the switch back first. `UNPAID_INVOICES` counts the invoices
in its asset that nobody can pay after this, and `PAYMENTS_UNDER_WAY` the payments
that
the close waits for. `CLOSE_FEE_SHORT`: the side that opened the channel cannot
pay today's fee. The close can then wait until fees are lower.

A close is `{ channelId, phase, assetId, units, sats, feeSats, txid,
confirmations, needed, reason, since, at, now }`, the same in both answers, in
the `close` of a channel in `/state` and in the history. `since` says from when on
`reason` is what it is.

|`phase`|What it says|
|---|---|
|`waiting`|asked for, and not signed by both sides. `reason` says what for: `PEER_UNREACHABLE`, `PAYMENTS_UNDER_WAY`, `CLOSE_FEE_SHORT` or `CLOSE_NOT_OFFERED`, or `RECORDS_UNREADABLE` where a record of the channel does not read. Null while the two agree on it|
|`confirming`|both have signed. `sats` and `feeSats` are exact from here on, `txid` is the transaction, and it has `confirmations` of the `needed` 7 blocks, its own and six above. Null: not read yet. The other side is not needed any more. `reason` names [what the chain server does not give](#when-the-chain-server-does-not-answer), and is null while it does|
|`forced`|one side closed the channel alone. What the wallet had there is on its way back. `sats` is all its bitcoin in the channel, before the fees of the closing transaction and of the claim. `reason` is as for `confirming`, or names what the closing transaction waits for beside its block (below)|
|`done`|all that comes back is the wallet's. A close that both signed is done with its 7th block, also for a side without units. After a force close, units have to be 6 blocks deep and bitcoin in a block. Final|

On mainnet, and on a regtest with its rules, the wallet pays more for the
transaction of a `forced` close while blocks are expensive, from other coins of
its own. Two codes say why it still has no block (`exit` in the daemon's
`GET /channels`):

|`reason` of `forced`|What an app can say|
|---|---|
|`EXIT_COIN_SHORT`|the wallet has no confirmed coin that could pay more: send it some bitcoin. It is the only one that a person has to act on|
|`EXIT_FEES_HIGH`|the close goes on by itself once blocks cost less|

The bitcoin of a `confirming` close is in the wallet's own balance from the
moment the wallet sees the transaction: do not add `sats` to it.

After a force close by either side, bitcoin that is too little to pay for its own
claim stays where it is: the close is `done` without it, and `sats` is 0. Should
the chain take another closing transaction within two days, the row follows it.

- The other side can begin a close too, or the daemon, and either side can force
  one. The wallet shows it all the same, from the moment it sees it. One that
  [this wallet refuses](#a-cooperative-close) is not shown: its
  channel stays as it is.
- While the other side is away, a `waiting` close goes on by itself once both
  are connected, after a restart of either too. It costs nothing to wait, but a
  payment that is under way keeps its deadline, at which the node closes the
  channel by force. Offer the force close when that has lasted a day, and at
  once for `CLOSE_FEE_SHORT` and `CLOSE_NOT_OFFERED`.
- The fee is fixed once both have signed. Where fees rise, a `confirming` close
  can stay without a block. The daemon sends its transaction again when it
  starts, and `POST /tx/boost { txid }` of the daemon has the wallet's bitcoin
  output pay for it, where that is 768 sats or more. Offer the force close when
  it has had no block for a day.
- A force close stays possible until the close is in a block.
- An app that lost an answer asks again: the channel closes once, and the
  answer says how it stands.
- A channel that closes before its switch is done, or while it is held for one,
  has no `close`. Its switch says what is known.
- The daemon's own `POST /channel/close` closes such a channel too. It refuses
  what [the host refuses](#a-cooperative-close), but it names no cost and none of
  the codes below. So an app asks here.
- Do not go back to an earlier version of this module while a close is
  `waiting` or `confirming`. Units that come back meanwhile are taken in once
  this version runs again.

`GET /close` names these as its `reason`, and `POST /close` refuses with them.

|Code|What an app can do|
|---|---|
|`PEER_UNREACHABLE`, `CHANNEL_SETTLING`, `ASSETS_STARTING`|try again once the other side is back, or in a moment|
|`SWITCH_IN_PROGRESS`|show the switch that is under way, and close after it|
|`CHANNEL_CLOSING`|show the `close` beside it|
|`CLOSE_NOT_OFFERED`|force close the channel. Either the other side's node does not do this before it is updated, or this wallet was restored from a backup|
|`CLOSE_FEE_SHORT`|force close the channel. Or be paid over it first, where this wallet opened it, and pay over it, where the other side did: the side that opened it has too little bitcoin in it for even the lowest fee|
|`CHANNEL_HELD`, `CHANNEL_FAILED`|force close the channel|
|`NO_CHANNEL`|nothing here: the channel holds no asset, and the daemon closes it, or nothing of it is left|
|`INVALID_PARAMS`|name the `channelId` that `/state` shows|
|`RECORDS_UNREADABLE`, `WALLET_ERROR`|force close the channel when it stays so. The daemon's log says more|

### Swapping between balances

A wallet can swap bitcoin for an asset, an asset for bitcoin, or one asset
for another. It pays its own invoice through its primary in one payment. The
payment goes out over the channel of the first balance and comes back over
the channel of the second. Both channels must be open with that primary.
Each side must fit a single channel. When several channels hold the same
asset, the quote uses the one with the most units available for that side.
The engine must advertise `sendPaymentToRoute:toItself` or the request
returns `ENGINE_UNSUPPORTED`.

1. Ask `POST /swap/quote` with `from`, `to` and exactly one amount. Each side
   is `'bitcoin'` or an asset ID, and they must differ. Set `gives` for a
   spending limit or `gets` for the amount to receive. Use whole sats as a
   number for bitcoin and whole base units as a decimal string for an asset.
   For example, `{ from: 'bitcoin', to: assetId, gets: '100' }` prices a swap
   for 100 units.
2. Show the returned `gives` and `gets` before submitting `POST /swap { quoteId }`.
   The quote also has `from`, `to`, `feeSats`, `rate`, `expiresAt` and `now`.
   The primary's forwarding fee, rounded up in `feeSats`, is already priced
   into the quote. Each asset payment also moves the bitcoin its HTLC carries.
   A spending limit can leave a remainder after rounding to whole units.
   `rate` is a decimal string in base units per bitcoin, or for two assets
   the destination units per source unit. A cross rate below one millionth
   gets extra decimal places to keep it visible. The quote lasts at most
   a minute and expires on restart.
3. Use `GET /swap?id=` with the quote ID to check progress. The response
   from either route includes `id`, `paymentHash`, the terms of the swap,
   `status` (`pending`, `done` or `failed`), `reason`, `message`, `since`, `at`
   and `now`. A slow payment can still settle. The wallet writes down its
   payment hash before sending. Repeating the start with the same quote ID
   or request key returns the same swap, even after a restart.

A quote can be refused with `INSUFFICIENT_OUTBOUND`, `INSUFFICIENT_INBOUND`
or `BITCOIN_CHANNEL_SHORT`. Look for `maxUnits`, `maxSats` and `needs` in
the details. Ask again after `QUOTE_EXPIRED` or `QUOTE_CHANGED`. When a swap
has failed, a new attempt requires a new quote and a new invoice.

|Reason|What happened|
|---|---|
|`SWAP_NOT_SENT`|The outgoing payment did not start.|
|`SWAP_DECLINED`|The primary could not trade at that price or amount.|
|`SWAP_REJECTED`|The wallet refused the incoming units.|
|`SWAP_FAILED`|The payment failed. Check the code in `message` when present.|
|`SWAP_TAKEN_UNPAID`|The outgoing payment settled and the incoming payment never arrived. Check the payment hash before taking further action.|
|`SWAP_LOST`|The outgoing payment settled and the incoming units went back on chain. This can change a previously completed swap.|

### Receiving units

- `POST /receive/quote { assetId, amountUnits }` says what an invoice for
  exactly these units asks for: `invoiceSats`, and `netUnits` and
  `openingFeeUnits`, which add up to `amountUnits`. The asset has to have a
  channel already, so for now `openingFeeUnits` is `'0'` and `opensChannel`
  is false. The most is the `receive.maxUnits` of its row: above it the quote is
  refused with `INSUFFICIENT_INBOUND`, and `details.maxUnits` has that figure.
- `POST /receive { quoteId, description? }` makes the invoice, `bolt11`. The
  same quote answers the same invoice again. After a stop in between it is
  `QUOTE_EXPIRED`: ask anew, nobody has seen the other invoice.
- `GET /receive?paymentHash=` says how it stands.

|`phase`|What it says|
|---|---|
|`waiting`|nothing has come for good yet. A payment that is held is still `waiting`, also past `expiresAt`|
|`paid`|`receivedUnits` came. Each part of a payment in parts raises it|
|`expired`|the time is over, and nothing is held for it|
|`lost`|the units were taken back on chain, which is possible when the channel is force closed while they come in. Final. Of a part taken back `receivedUnits` goes down. It stays `paid` while another part stays, and is `waiting` again while none does and another can still come|

A request can end early, and the wallet is not told: when the primary starts
again, for one. It takes no payment from then on, the payer gets the payment
back, and the row stays `waiting` until its time is over. So promise no more
than a new request if the payer says that it failed.

Both roles can send and receive units. The primary pays a wallet's asset
invoice directly over their shared asset channel, using the quote it gave
that wallet. In the other direction the primary sets the price of its
invoice. Any of its wallets with a matching channel can pay that invoice
with a payment quote from this primary. The primary includes the asset
and exact number of units in its signed BOLT 11 payment metadata. If a
new price would change those units, `/send/quote` returns `QUOTE_CHANGED`.
Ask the primary for a new invoice. Quoting the wrong asset returns
`BAD_INVOICE` and leaves any valid quote usable.

A direct payment needs one hop, has `feeUnits: '0'`, and still carries
bitcoin. Plain bitcoin cannot settle an asset invoice. Setup opens
channels with `announce: false`.

### Sending units

- `POST /send/quote { assetId, request, amountUnits? }` says what a payment in
  that asset takes. `request` is a Lightning invoice, alone, after `lightning:` or in a
  `bitcoin:` link. `amountUnits` and `feeUnits` add up to `totalUnits`, all
  that leaves in units, and `carrierSats` is the bitcoin that leaves this side
  of the channel with them. `sats` is what the invoice asks for. An invoice
  without an amount takes `amountUnits`, turned into whole sats at the
  primary's price: the answer says what they come to. The way there may cost
  one percent and a sat, or 10 sats where that is more: `feeUnits` says what
  it does cost.
- `POST /send { quoteId, maxUnits }` pays, once for a quote, and answers
  within ten seconds. `maxUnits` is the most that may leave.
- `GET /send?paymentHash=` says how the newest try of an invoice stands, with
  the `preimage` once it is paid.

|`phase`|What it says|
|---|---|
|`sending`|it is on its way, and may stay so for hours|
|`paid`|it arrived, and the figures are what left|
|`failed`|nothing left, or it came back. The invoice can be paid with a new quote|
|`uncertain`|it may have been paid, and nothing can tell: the node has no record of it. It is not paid again by itself, and becomes `paid` or `failed` only if the node can tell after all, as when the daemon's own route has paid the invoice in bitcoin: no units left then, and it is `failed`|

- An app that lost an answer asks `GET /send?paymentHash=` how the payment
  stands. Each direct quote has its own ID, even for the same invoice.
  Asking again leaves an old refusal or expiry in place.
  The same `quoteId` sent again pays nothing twice, but with the same
  `X-Idempotency-Key` the daemon repeats its first answer for a day.
- A quote starts nothing once its `expiresAt` has come or the daemon has
  restarted. It is good for 60 seconds at most, and never for longer in a later
  version: an app that finds no payment once they and a margin of its own are
  over may say that none was started.
- A refused `POST /send` means that nothing left the wallet. `NOT_FOUND` means
  that no payment of the invoice was started here, among the newest 2,000 rows
  of the history.
- An invoice is paid once. While it is `sending`, `paid` or `uncertain`, a
  quote and a start are refused with `ALREADY_PAID`, and `details.phase` says
  which, also when the daemon's own routes paid it. From a day after that only
  the start is refused.

### What a receive or a send is refused with

Beside these, each `reason` of an asset's row for `send` or `receive` refuses a
quote with its own code.

|Code|What an app can do|
|---|---|
|`INVALID_PARAMS`|mend the field the message names|
|`ASSET_UNKNOWN`|name an asset of `/state`|
|`NO_CHANNEL`|switch a channel to the asset first|
|`NOT_FOUND`|nothing was begun under that payment hash|
|`QUOTE_EXPIRED`|ask for a new quote|
|`QUOTE_CHANGED`|show a new quote if more than `maxUnits` would leave. When pricing a primary's direct invoice, ask for a new invoice|
|`RATE_TOO_COARSE`|choose another amount, or ask for an invoice for more: this one is worth less than a unit or a sat, or no whole number of units|
|`INSUFFICIENT_OUTBOUND`|pay less, or ask for an invoice for less: the payment and its fee take more units than the wallet has|
|`INSUFFICIENT_INBOUND`|ask for fewer units, or later: the primary's side of the channel holds too few beside the quotes and invoices the wallet has. `details.maxUnits` is the most there can be. A quote nobody used and an unpaid invoice hold their units for ten minutes|
|`PEER_GAVE_NO_PRICE`|try later: the primary has no price now. It also keeps no more than eight unused quotes of a wallet, so ask at the review and not at each key|
|`PRIMARY_LIMIT`|choose a smaller amount, or ask for an invoice for less: the primary never trades so many units at a time|
|`PRIMARY_DAILY_LIMIT`|try again at `details.retryAt`, the next 00:00 UTC, or choose a smaller amount: that would be more than the primary trades today|
|`PEER_UNREACHABLE`, `ASSETS_STARTING`, `SERVICE_DRAINING`|try again in a moment|
|`PAYMENT_UNSUPPORTED`|ask for a Lightning invoice: units in a channel pay no address and no offer. Units that lie on chain go to an address [by routes of their own](#sending-units-on-chain)|
|`BAD_INVOICE`, `INVOICE_EXPIRED`|ask for another invoice|
|`AMOUNT_REQUIRED`|send `amountUnits` with it|
|`ALREADY_PAID`|show the payment `details.phase` speaks of|
|`SPENDING_LIMIT`|the daemon's own limit refused it|
|`PAYMENT_NOT_ADMITTED`, `OUTCOMES_UNDELIVERED`|nothing was paid: try again in a moment|
|`NO_ROUTE`|nothing was paid: no way to the receiver was found that costs little enough. Another try soon seldom finds one|
|`OWN_INVOICE`|nothing was paid: the invoice is this wallet's own|
|`PAYMENT_NOT_SENT`|nothing was paid: the invoice cannot be paid now|
|`RECORDS_UNREADABLE`, `WALLET_ERROR`|the daemon's log says more|

### Sending units on chain

Units that lie on chain, as after the close of a channel, pay no invoice. They
can be sent to an address for the same asset, which another wallet gives, or the
person's own one elsewhere. Both roles can do it. It takes one transaction, and
once that has its confirmations the wallet hands a proof file to the proof server
that the address names. The receiver needs that file to use the units.

- `POST /onchain/send/quote { assetId, address, satsPerVbyte? }` says what the send
  takes, and begins nothing. The address has to be one for that asset
  (`ADDRESS_ASSET`). `units` is what the address asks for, `feeSats` what the
  miners get, and `alongSats` the bitcoin that goes with the units: 1,000 sats, or
  2,000 where no unit stays on the outputs that are spent. `totalSats` is the two
  together. The bitcoin that lies with the units on these outputs pays first:
  `freedSats` of it comes back to the wallet, or `fromBalanceSats` is what the
  wallet's balance has to add. That can be more than `totalSats`: 1,000 sats lie
  with the units that stay as well. Above 0 it takes a coin of the wallet, and what
  comes back of it has no block at first. A channel's way out can need a confirmed
  coin, so an app that keeps one looks at this before it starts the send.
  `courier` is the proof server. `expiresAt` is two minutes away, and a restart of
  the daemon ends a quote too.
- `POST /onchain/send { quoteId, maxFeeSats }` sends, once for a quote, and
  answers within ten seconds with the send as it stands then. `maxFeeSats` is the
  most that the miners may get.
- `GET /onchain/send?quoteId=` says how it stands, also long after its end.
- `GET /onchain/send/proof?quoteId=` gives the proof file, from `delivering` on, as
  `{ quoteId, assetId, scriptKey, outPoint, file }` with `file` in hex. A receiver
  who does not get it from the server can be given it in another way.

A send is `{ id, quoteId, phase, phaseAt, address, assetId, units, feeSats,
alongSats, totalSats, satsPerVbyte, txid, confirmations, needed, courier, reason,
since, at, updatedAt, now }`, the same in both answers. `phaseAt` is when it came
to its `phase`, and `since` says from when on `reason` is what it is.

|`phase`|What it says|
|---|---|
|`sending`|the wallet makes it, and nothing has left yet. With `CHAIN_NO_ANSWER` it ended on the way: the units are held until the chain server says that nothing of it is out|
|`confirming`|its transaction is out, or may be, with `confirmations` of the `needed` blocks. `SEND_FEE_LOW` and `SEND_INPUT_GONE` say that the network does not take it (below), and `CHAIN_NO_ANSWER` that the chain server gives no answer about it|
|`delivering`|it has its confirmations, and the units are the receiver's. The proof is on its way to its server. `COURIER_UNREACHABLE`: the server does not take it. The wallet tries again at each block and once a minute, for as long as it takes. `PROOF_MISSING`: another copy of this wallet has made the transaction, and the server has no proof of it|
|`done`|the server has the proof|
|`failed`|the address got nothing by it. `reason` says why: `SEND_STOPPED` where the daemon stopped before it was out, `SEND_INPUT_GONE` or `SEND_UNKNOWN` where something else has spent its units, or a code of the table below|
|`uncertain`|something that this copy of the wallet did not make has spent the units of the send (`SEND_UNKNOWN`). It goes on as `confirming` where that pays the address, and is `failed` once something else has 6 confirmations|

- **An address is paid once.** A second send to it is refused with `ALREADY_SENT`,
  however the address is written, also where the app has sent to it through the
  library itself. To pay again, ask for a new address. After `failed` the same one
  can be sent to, and that spends the same units. While the wallet cannot have
  these it is refused with `ONCHAIN_UNITS_SHORT`, until something else has had them
  for 6 blocks. A new address does not wait for them.
- **One send at a time waits for its confirmations.** Until it has them every
  other address is refused with `SEND_BUSY`, and `details` has the `quoteId`, the
  `phase` and the `reason` of the one in the way. `quoteId` is null for a transfer
  that the app has made through the library and that may be out.
- **A send that the network refuses** stays `confirming`. `SEND_FEE_LOW` says that
  its fee is below what the network takes now, and `SEND_INPUT_GONE` that a coin
  which pays for it was spent elsewhere. The wallet offers it again at each block
  and once a minute, and no other send goes out before it. The one way out is the
  same address again, for the first at a higher rate. The quote says in `replaces`
  which one it takes the place of. The send keeps its `id` and its row, `quoteId`
  is the new one, and either of them finds it. Both spend the same units, so the
  chain takes one of them at the most, and the row goes by that one, also where it
  is the first after all.
- **A send that is only slow** has no `reason`. `POST /tx/boost { txid }` of the
  daemon has the bitcoin that came back to the wallet pay for it, where that is
  768 sats or more, and the `txid` stays. Where it is less, nothing speeds it up.
- An app that lost an answer sends the same `quoteId` again, or asks how it
  stands: nothing goes out twice. `NOT_FOUND` means that no send was started with
  that quote so far, and is final once the quote's `expiresAt` has come. A refused
  `POST /onchain/send` means that nothing has left the wallet.
- A stop of the daemon takes nothing from either side. What had not gone out is
  taken back at the next start, and the send is `failed`. What is out, or may be,
  goes on with the same transaction.
- **Units go only to an address whose proof server the app names,** in `courier`
  or `couriers`. Any other is refused before anything is sent. For a first try the
  server is asked whether it is there for the quote, and again right before the
  send. The proof goes up beside everything else the wallet does, and after a
  broken line it goes on where it was.
- An app that copies the wallet's database makes a copy when a send comes to
  `confirming`, and one when it comes to `delivering`: the units that stay lie in
  a new place from then on. A wallet that is put back to a copy from before a send
  does not know of it, and would take the same address again. One that is put back
  to a copy from the middle of a send asks the chain what became of it. Where the
  chain server is behind, the send can say `failed` until the same address is sent
  to again: that is refused with `ALREADY_SENT`, and the row goes on.

|Code|What an app can do|
|---|---|
|`INVALID_PARAMS`|mend the field the message names. `satsPerVbyte` is 1 to 250|
|`ASSET_UNKNOWN`|name an asset of `/state`|
|`BAD_ADDRESS`|ask for the address again: it does not read. An address has small letters only|
|`ADDRESS_NETWORK`|ask for an address on this network|
|`ADDRESS_UNSUPPORTED`|ask for an address of version 1 with an exact amount and a universe as its proof server|
|`ADDRESS_ASSET`|say that the address is for another asset, or that the wallet has nothing of it on chain|
|`COURIER_UNKNOWN`|name the proof server in `details.host`: the app has to know it first|
|`COURIER_UNREACHABLE`|try again in a moment: the proof server does not answer|
|`ALREADY_SENT`|show the send to that address, whose phase `details.phase` has. To pay again, ask for a new one|
|`SEND_BUSY`|show the send that is in the way. Where the network refuses it, send that one again first|
|`ONCHAIN_UNITS_SHORT`|send less: `details.sendableUnits` is what can go now. Units need their confirmations first|
|`COINS_SHORT`|add bitcoin, or name a lower rate. `details.missingSats` is what one more coin has to hold, and `details.keptSats` what lies on coins that are held for something else|
|`SEND_FEERATE`|name a `satsPerVbyte` of `details.leastSatsPerVbyte` or more. Without one the wallet takes its estimate for six blocks, and needs one of the last half hour|
|`QUOTE_EXPIRED`|ask for a new quote: its time is over, or something else has taken its units|
|`QUOTE_CHANGED`|show a new quote: the fee would be above `maxFeeSats`|
|`CHAIN_NO_ANSWER`, `ASSETS_STARTING`|try again in a moment|
|`NOT_FOUND`|nothing was started with that quote|
|`PROOF_MISSING`|ask for the proof file once the send is `delivering`|
|`RECORDS_UNREADABLE`, `WALLET_ERROR`|the daemon's log says more|

### The history

`GET /history?unit=&before=&limit=` answers `{ rows, next, now }`: what the wallet
sent, received, swapped, set up, switched and closed in one unit, the one that began last first, at
most 100 rows, and 100 when `limit` is left out. `unit` is an asset ID, also of one
that the wallet has no more, or `bitcoin`, which has the switches of all assets and
their first channels: the daemon lists the wallet's payments in bitcoin itself. So
these are in two lists. Pass `next` as `before` for the rows after them. It is null at the end.

A swap appears once under each side, including `unit=bitcoin` when bitcoin
is one side. Use the same `id` to match the two views. A `kind: 'swap'` row
has the fields of `GET /swap`, with `status` for its progress, and adds
`updatedAt`, `assetId`, `unit` and `txid: null`. The page supplies `now`.

Each other row has `id`, `kind` (`send`, `receive`, `hold`, `switch`, `close` or
`onchain`), `phase`, `at`, `updatedAt`, `assetId`, `unit`, `units` and `txid`, and
but for `hold` and `onchain` its `sats`. A payment has a
`paymentHash`, `feeUnits` and a `description` too, and its `txid` is null. A
send has its `quoteId`. `units` is without the fee, and of a receive what came
and stayed once it is `paid`, else what was asked for. A switch has what its
status says beside them, and its `units` and `sats` are the two sides of the
trade, null until both nodes have agreed. The `id` of a close is its channel's,
and the row has what `GET /close` says of it. A `hold` is an asset's first channel,
with what `POST /hold` says of it. The switch in it has no row of its own. The
payment in it is one of the daemon's, in bitcoin. An `onchain` row is a send from
the chain, with what `GET /onchain/send` says of it. A row is there from the start of
what it is about, and is changed in place, also after that ended. It keeps its
place, so a page is the rows that began before `before`, as they stand now: new
ones are on the first page alone, and none is missed or comes twice. The newest
2,000 are kept, each one that is still open, and every first channel, swap, switch,
close and send from the chain.

### What a primary trades, and what that risks

A primary sells units and buys them back all day at the price its app gives
it, with nobody watching. A price that is old or wrong costs its operator
money, and each number here bounds how much. Whatever the module cannot tell
makes it offer less, never more.

`POST /primary/offers` takes `{ offers: [...] }`, the whole list, at most 20,
and answers what `GET /primary` answers. Any number of them can sell. What each
bounds is counted for its asset alone. A mistake refuses all of it and
names the field. The list is there again after a restart.

|Field of an offer|Bounds|What it is|
|---|---|---|
|`assetId`|64 hex characters, once in the list|the asset|
|`spreadPpm`|0 to 500,000|what it takes beside the price on each side, in millionths: 10,000 is 1%|
|`maxUnitsOut`, `maxUnitsIn`|0 to 2^64-1|the most units that all live quotes together may have it sell, and buy|
|`dailyUnits`|the same, once for both or as `{ out, in }`|the most it sells, and buys, on one UTC day. An offer without it is refused with `CAP_MISSING`|
|`room`|`{ sharePpm, maxUnits }`, 0 to 1,000,000 and as above|the units of its own that it brings to a wallet's switch. Left out: half (500,000), and `maxUnitsOut`|

**Whom it sells to.** `POST /primary/wallets` takes `{ wallets: [...] }`, the
whole list of node IDs, at most 1,000, and answers what `GET /primary` answers.
Units are sold in a switch to these wallets alone. `{ wallets: null }` takes the
list away: then every wallet can switch, but where [the network has
limits](#channels-on-mainnet) none can. The list is there again after a restart.
A wallet that is not on it can be paid, pay and switch back as any other, and a
switch that this node has signed goes on.

**A channel for a wallet that asks.** A wallet that units are sold to can ask for
[its first channel](#holding-an-asset) for an asset, and this node opens it with
its own coins, with nobody there. It has 300,000 sats, or as many as the units
take that the wallet wants to be paid, up to 5,000,000. None is opened that could
not switch now: for want of a price or of units, or where the offer, the day's cap,
the quotes that are out or the limit of all wallets together leave no room for all
that the channel buys. Nor is one where the coins that are left would pay for fewer
claims or for fewer channels of `coins.keep` than they do now. An act waits for the
coins: where one large coin is all there is, two acts get their channels one after
the other, the second once what the first left of the coin has a block.

One act of a wallet gets one channel, however often it asks. A new act for the same
asset gets the one of an older act in which the wallet has nothing yet, and at most
two of them wait for one wallet and asset. A channel that this node opened for an act,
and that the wallet has put nothing into for a day since it last asked, is closed
together with the wallet, once that has been connected for some minutes and has not
asked again. One that the operator opened stays. An opening that the wallet never
signed is given up after the day, without it. So what a wallet can cost by asking
alone is the fees of an opening and of a close, and the use of these coins for a day,
for each of these channels and each time that it asks anew. Without a list of
wallets, and on a network without limits, each wallet that is connected can ask.

**Where the network has limits,** the wallets hold at the most `held.mostSats` in
all the primary's asset channels together, of all its assets. `held.sats` is what
they hold now: the
units in each channel that are not the primary's own, or what a switch or a live
quote would sell there where that is more, at the last price of the app without
the spread. A channel that closes counts until the primary's own part of it is
home. A quote for a switch that would pass the limit is refused, and the wallet
reads `PRIMARY_FULL`. Payments and prices can take the wallets over it: then
nobody can switch to an asset until they are below it again. Where the app has no
price for an asset, each channel that holds it counts with all its bitcoin, so
that the other assets go on. When a channel's records do not read, `held.sats` is
null, and nobody can switch to an asset. That is also so for a moment after
a switch to an asset, until this node has its units on record.

**The price.** `price(assetId)` answers `{ rate, time }`, null for none, or a
promise of it. `rate` is a number, the asset's smallest units for one
bitcoin: 64,000,000,000 for a token with six decimals that trades at 64,000.
`time` is when that was read, by this machine's clock; one that lies ahead
does not count before then. The module asks every 30 seconds and waits 10 for
an answer. A quote is priced only on a price that is at most 120 seconds old,
by that clock and by one that nobody can set. Without one there is no quote
of any kind, for a switch or for a payment. The asset stays on the list, and
wallets can ask again. `time` is when the market was read, not when the app
answers: an old price that is given a new `time` at each ask counts for ever.
After a start of the daemon only `time` says how old a price is. One that the
app kept from before can then be older than that, by as much as the clock was
set back in between or `time` lay ahead, and is quoted for up to 120 seconds;
the daily cap bounds what it costs. So let the app read its prices anew at
each start.

**A quote** is good for as long as the wallet asked, ten minutes at most, and
only while the daemon that gave it runs. A stop ends it too, and so does a
clock that is set back by more than a second, by which a quote that is over
would be good again. So once the primary has started again, the requests that
wallets have out take no payment any more: the payer gets the payment back,
and the wallet has to make a new request. A payment that this node has taken
and a switch that it has signed go on.

The quote of a payment holds its units of the limit, and of what is left of
the day's cap, until it has traded or is over. The quote of a switch holds
them until it is over, also after the switch, which is in the day's count by
then: all that the channel's capacity buys for one to the asset, and every
unit in the channel for one back. One wallet can hold eight quotes and use
none. So the limits have to be large enough for as many wallets as should
trade within the same ten minutes, and the cap for twice that: for three that
switch, three times and six times what such a channel buys. `quoted` shows
what is held now. A wallet that finds no room is told whether less, some
minutes or the next day would help. No refusal names a number.

**What it can lose.**

- The move of the price. A quote lives for ten minutes at most, on a price that
  was up to two minutes old. So the operator can lose what the price moves in
  twelve minutes, less the spread, on `maxUnitsOut` units sold and
  `maxUnitsIn` bought at a time, and on `dailyUnits` a day each way.
- A price that its app got wrong: up to `dailyUnits` a day each way.
- Time. A payment that is on its way settles at the rate of its quote,
  however long its recipient holds it, and a switch that is signed trades at
  its rate whenever it confirms, unless the wallet closes the channel first.
- The use of its units. What `room` brings to a wallet stays in that channel
  until the wallet switches back or the channel closes, and nothing bounds
  the room of all channels together but the units there are.
- The fees of switches, of closing the channels that it opened, and of claims
  after a force close.

**What the day counts.** A payment counts when it settles, and a switch when
this node signs it, in the same write, so no restart loses or repeats one. A
switch that ends without a trade is taken out again. The limits for new
quotes fall as the day fills, and the quotes that are out count against
them. A day begins at 00:00 UTC, so one cap can be used just before that and
the next just after. A lower limit or cap is for new quotes: those given
before it can still trade. And a payer that sends more units than its quote
asks for passes the buying side by those units, which are its own loss.

The day is the one that this machine's clock shows, and a machine that has
just started may show a wrong one. Each date keeps its count, also when the
clock jumps over midnight and back, so no trade is lost from it and no date
gets a second cap. A wrong date can add its own cap to a day, once, and that
is then used up when the date comes.

**To stop offering an asset,** set its `maxUnitsOut` to 0 and keep the rest.
Wallets can then no longer be paid in it or switch to it, and can still pay
with it and switch back to bitcoin.

**`POST /primary/stop` is the emergency brake.** It refuses every new trade at
once and after a restart, also on quotes and invoices that are out, and a
switch that is agreed and not signed. It does not end a payment that this
node has taken or a switch it has signed: `underWay` has their units and
sats. A stop, an offer that is removed or an old price shuts the way back
too: a wallet that holds the asset can then only close its channel, together
with this node or by force, and its units come to lie on chain. So does, until
00:00 UTC, a cap that is full on the buying side.

A primary takes part in every close that a wallet asks for, also while it is
stopped: nothing is traded then, and each side gets what is its own. It begins
none by itself. Its operator can, with the same two routes.

`POST /primary/resume` lifts the stop. It may have been for a wrong price, so
no price from before counts: the app is asked for each one anew, and the
route answers once it has given them, or after ten seconds. Wallets can then
trade each asset whose `price.reason` is null. A price that comes later, as
after an asset is put on the list, is told by `assets:primary`.

**Units of its own in a switch.** A wallet that has just switched to an asset
can be paid at once only with units that the primary leaves in the channel.
They are not sold. With them the channel holds at most what its whole capacity
buys and `room`'s share of that, and `maxUnits` is the most that the primary
leaves in one channel. The way back counts every unit in the channel, so
`maxUnitsIn` and `dailyUnits.in` have to hold both: with half a channel of
room, one and a half times what the largest channel buys. With less, the
primary brings fewer. When a wallet switches back with
more units than the channel's bitcoin buys, the primary pays the rest from
its coins on chain
([what it must hold](./lightning-limits.md#limits-still-open)).

**How to stock it.** A switch takes one coin of units whole where one fits, and
the switch back returns the same coin. So the units belong on several coins,
each as large as the most that the largest channel holds: with half a channel
of room, one and a half times what it buys. Keep one for each wallet that
should hold the asset, and one or more to spare. While a quote for a switch
lives, ten minutes at most, no other wallet gets its coin, however large it is,
so as many wallets can ask for a switch at the same time as there are coins
that fit. The others are told to wait. A coin that is cut comes back smaller,
and coins that are joined come back with both histories, which is what ends a
primary's switches in the long run
([why](./lightning-limits.md#limits-still-open)).

`POST /primary/address` takes `{ assetId, units }` and answers `{ address }`,
a version 1 address on the `courier` of the options, for exactly those units:
one address for each coin. The asset need not be offered yet.

**Its bitcoin, in coins of the right size.** Each switch takes a bitcoin coin
of its own, and so do each wallet's way back and the claim of each payment.
What an operator pays in is one coin, which can do one of these at a time. The
module can split it, and does so only once it is asked to.

The host's `claimCoins()` asks the engine to keep small coins available for
claims while the wallet holds assets or has asset channels, including closing
channels. A primary's offers and requested channel count also count. It keeps
at least four coins and uses the recorded size of the small coins it made
even when fees change. Once assets are off and the last channel is over,
the host releases this reserve. A force-closed channel stops counting
when the engine reports that its outputs have been recovered.

`POST /primary/coins` takes `{ keep: { channels, sats } }`: for how many asset
channels there should be enough, 1 to 10, and how large they are, 100,000 to
1,000,000,000 sats. A wallet has one for each asset that it holds. It answers what
`GET /primary` answers. With
`{ keep: null }` nothing new is split. The coins serve all assets alike. These are
they, at `r` sat/vB:

|Coin|Sats|How many|Two channels of 200,000 sats, at 10 sat/vB|
|---|---|---|---|
|small, for the claims of payments|3 x (370 x r + 330)|2 for each channel, plus 2|6 of 12,090|
|for the way back of a channel|`sats` / 1.98, which is half of the channel and its reserve, or 750 x r where that is more, plus 1,546|1 for each channel|2 of 102,557|
|to stand by for a switch|3,000 x r, or a way back where that is less|1|1 of 30,000|
|the fee of the split|r x (78.5 + 31 for each coin)||3,580|

Together that is 311,234 sats in one payment. `r` is the rate at which the
engine pays for claims: one and a half times its estimate for six blocks, and
10 at the least.

`coins.keep` of `GET /primary` is null until this is asked for. Then it has
`channels` and `sats`, and:

- `enoughFor`: for how many of the channels there is enough. A person goes by
  this number.
- `needsSats`: what all of it takes in one payment at the rate of now, which is
  `satPerVbyte`. `missingSats`: what one more payment has to bring, 0 when
  nothing is missing. It is for a payment to an address of the kind that the
  daemon gives by itself, P2WPKH: one to a taproot address can need more. An app
  shows these two and computes neither. They move with the fees, so something
  can be missing a day later though nothing was spent. A payment counts as soon
  as the wallet sees it. While a wallet switches `missingSats` is null, since
  change comes back.
- `split`: the one under way, as `{ txid, feeSats, at, confirmations, needed }`.
  It is over with 6 confirmations, which is `needed`.
- `reason`: why nothing is split though something is missing. It is null too in
  the minute before a split begins.
- `lastDay`: how many `splits` there were in the last 24 hours, and their
  `feeSats`.

The module splits the largest free coin, when that makes enough for one more
channel, or for the first payments: four small coins and two larger ones. With
no other coin there, that takes one of 111,010 sats at 10 sat/vB. It makes what
is missing, and the last of the new coins takes the rest. A taproot coin pays
for no claim. Where a coin for one is all that is missing, a taproot coin is
made into one that does. The module never joins coins, so one payment can do
where several of the same sum do not. It takes no coin that is frozen, that
something else holds, that has no block yet or that has units on it. In 24
hours it makes three splits at the most, for 3% of the free bitcoin at the
most. A payment never waits for a split: one that would take a coin from the
claims waits instead.

|`reason`|What it means|
|---|---|
|`COINS_SHORT`|no coin is large enough: add `missingSats` in one payment|
|`COINS_UNCONFIRMED`|what came in has no block yet, and is split once it has one|
|`SPLIT_AFTER_SWITCH`|a wallet is switching, or has a quote for a switch. Each split waits for quotes an hour at the most|
|`SPLIT_AFTER_PAYMENT`|the claims of payments that are under way need the coin that would be split|
|`SPLIT_FEES_HIGH`|above 50 sat/vB only the small coins for the first payments are made, and above 200 nothing|
|`SPLIT_DAY_LIMIT`|the splits or the fees of the last 24 hours are at their limit|
|`PRIMARY_STOPPED`|nothing is split until the primary is resumed|
|`ASSETS_STARTING`, `RECORDS_UNREADABLE`|what the module goes by is not there yet, or does not read|

A split is one transaction. It is signed once at the rate of that moment,
written down before it is sent, and sent again until it has a block, also after
a restart. Nothing ever replaces it, and `{ keep: null }` does not end it. When
fees rise first, it confirms once they fall to what it pays. Nothing is lost
meanwhile, but the coin it splits cannot be used. The new coins lie at an
address of the wallet's change side. Until they have a block they are not
`free`, so `NO_FREE_COIN` or `SPARE_COINS_LOW` can come for some minutes,
though a switch can use them already.

An older version of this module leaves what a newer one has written. A split
that was sent confirms by itself. One that was not leaves its coin frozen,
which `coins.kept` counts, until the newer version runs again or the operator
lets it go with the daemon's `POST /utxo/unfreeze`. The newer version claims
such a coin again and sends the split, unless something else has taken it.

`GET /primary` says:

- `now`, this node's own time; `stopped`, since when; and `day`, the UTC day
  that `today` counts.
- For each asset that is offered, held or was traded today: its `unit`, as in
  `GET /assets`, known once units are here or an address was asked for; its
  `offer`; its last `price`, with the reason why nothing is quoted by it;
  `units`; what was `used` and is `left` of the day's cap each way; what
  quotes hold of that and of the limits now, `quoted`; and `underWay`, which
  is a part of it. `out` is what the primary sells and `in` what it buys, a
  wallet's way back.
- `units`: each unit is in one place. `inChannels` are this side's in channels
  that do not close. `coming` are sent here, or on their way back from a
  channel that closes, until they are in a block, or have 7 blocks after a
  close that both signed. Those of a payment that was under way when its channel
  closed are among them once it has ended this side's way. `onChain` is the
  rest, without what [a send from the chain](#sending-units-on-chain) takes, and
  `free` the part of it that a switch can take, by coin in `pieces`, the largest
  first. A coin with a second asset, or one whose history is
  missing, is not among them. `histories`
  says of each piece how much of what a switch can carry its history takes, in
  percent: from 50 on the coin goes only whole, and at 100 not at all.
  `quotedPieces` is how many of them live quotes count on. `switchable` is what
  one switch can take of them all, six at most. `total` is `inChannels`, `coming`
  and `onChain` together, all that this node has of the asset. `inUse` is no part of
  it: what the wallets hold of it in their channels, with what payments carry.
- `can`: the most that the asset trades in one go now, as `{ units, reason }` for
  `out` and for `in`. It is the least of what the offer, the day and the quotes that
  are out leave, and for `out` also of the free units and of what the network
  allows. Where it is `'0'`, the `reason` is the first of these that leaves nothing
  (below). One line for an asset, with its price, its `offer.spreadPpm`, its
  `units.inUse` and this, has nothing to add up.
- `channels`: those that hold the asset and do not close, one that
  switches back among them. A wallet has one for each asset that it holds. `peer`
  is its node ID, and `units` all that
  are in the channel, payments under way included, which is what its way back
  counts. `own` are this side's, and add up to `inChannels`. A channel whose
  units do not read is in no list, and `RECORDS_UNREADABLE` says so.
- `coins`: the bitcoin that is `free`; that is `kept` by a payment, a claim or
  a switch, or is of a kind they do not take; that is `unconfirmed`; and that
  lies `withUnits`, which no balance shows. `forSwitch` counts the free coins
  that pay for a switch alone, and `spare` those that the claims of payments
  need. `keep` is what `POST /primary/coins` asked for, and how that stands
  (above).
- `terms`: the forwarding terms that wallets are told, and what the daemon
  charges, once it has an ordinary channel to read that from.
- `held`: what the wallets hold in all asset channels together as `sats`, and the
  most of it as `mostSats`, null where nothing is limited. `named`: the list of the
  wallets that units are sold to (above), null without one.
- `warnings`: each has a `code`, what it is about, and `has` and `needs` in
  numbers.

|Warning|What it means|
|---|---|
|`PRICE_MISSING`, `PRICE_STALE`|nothing is quoted, since when|
|`UNITS_SHORT`|the next switch can take fewer units than the largest bitcoin channel buys, or the largest switch where [the network has limits](#channels-on-mainnet), and `room` brings beside them, so that its wallet can be paid less at first, or cannot switch|
|`HISTORY_LONG`|each coin that holds what the largest bitcoin channel buys has a history of 50 percent or more, so before long no wallet can switch to the asset: put newly issued units beside them|
|`LIMIT_LOW`|a limit or the cap is below what the largest channel needs, in or out. In is its way back, with the units that `room` brings|
|`CAP_NEAR`|four fifths of the cap are used, or less is left than the largest channel needs|
|`BITCOIN_SHORT`|the free coins do not pay for the way back of every channel, which takes a coin also where its wallet holds no units: add bitcoin. Or the eight largest, which is what one switch can take, do not pay for that of one channel: put small coins together|
|`NO_FREE_COIN`|no coin pays for a switch|
|`SPARE_COINS_LOW`|fewer than four spare coins beyond those that claims need, so payments may be refused|
|`ROUTING_TERMS_LOW`|`forwardingTerms` are below what the daemon charges: nothing is quoted|
|`OFFER_MISSING`|wallets hold an asset that the primary does not buy|
|`PRIMARY_FULL`|the wallets hold four fifths of what they may together, or more|
|`WALLET_NOT_NAMED`|no wallet is named, and none can switch to the asset before one is|
|`ASSET_NOT_TAKEN`|the asset of an offer has a group, or was issued too early for this network, so it is not sold. It is still bought back|
|`RECORDS_UNREADABLE`|a record does not read, and what it would say is left out|

The `reason` of `can` is the first of these that holds:

|`reason`|What it means|
|---|---|
|`OFFER_MISSING`|the offer names 0 for that way, or there is none|
|`PRIMARY_STOPPED`|everything is stopped until it is resumed|
|`PRICE_MISSING`, `PRICE_STALE`, `ROUTING_TERMS_LOW`|as above|
|`PRIMARY_DAILY_LIMIT`|the day's cap is used up|
|`QUOTES_OUT`|quotes that are out hold what is left. They end within ten minutes|
|`ASSET_NOT_TAKEN`, `UNITS_SHORT`, `WALLET_NOT_NAMED`|of `out` alone, as the last three are too. `UNITS_SHORT`: no free unit is left. The others as above|
|`SWITCH_ABOVE_LIMIT`|this version lets no switch to an asset begin on this network|
|`PRIMARY_FULL`|the wallets hold all that they may together|
|`RECORDS_UNREADABLE`, `ASSETS_STARTING`|`units` is null: what it goes by does not read, or is not there yet|

A 0 that the operator chose is no shortage. The event `assets:primary` comes
when a warning comes or goes, at a stop and its end, when a split begins or
ends, and when the `reason` of `coins.keep` is another. The module looks every
30 seconds.

## Scope

The implementation covers the on-chain lifecycle, and the asset channels
above on an engine that carries them. Routing other people's payments,
channel-only allocations, operating a universe server and federation
synchronization are separate projects
([#57](https://github.com/coreyphillips/doberge/issues/57)). The README lists
the [known limitations](../README.md#known-limitations) within the on-chain
scope. This code has not had the independent security review required for
real-value deployment.
