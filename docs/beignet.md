# Using Taproot Assets with Beignet

The adapter lives in the private workspace package `@ts-tap/beignet`. It
pins the native asset channel branch of Beignet, based on 0.36.1, and uses
the public APIs of `ts-tap`. Private keys remain in
Beignet's process, behind the adapter's signer. Nothing under the core
library's `src/` imports Node built-ins.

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

The pinned tapd has a WebSocket routing defect: its proxy is not told that
mailbox receipt is bidirectional, so it closes the request after the initial
message, before the client can answer the authentication challenge. The
image applies [`tapd-mailbox-websocket.patch`](../docker/tapd-mailbox-websocket.patch)
to register that one streaming route. It does not change asset rules,
cryptography, RPC messages or proof encodings. V2 interop evidence therefore
uses the pinned protocol with this explicit transport fix. A separately
hosted tapd needs this fix or an equivalent working bidirectional transport.

Only loopback ports are published: Bitcoin RPC 18443, Electrum 60401,
tapd REST 18089 and tapd gRPC 10029. The script trusts the test server's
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
7. Rebuilding mint and send adapters after broadcast and completing the same
   transactions from the saved stores.

[`interop.cjs`](../examples/interop.cjs) checks interoperability with the
stack's tapd. All examples import the public packages and are independent
of the unit-test fixtures. A failed assertion produces a nonzero exit code.
The seven scenarios use a P2PKH wallet and a wrapped SegWit wallet, so signed
fee inputs also exercise changes to the transaction ID. The interoperability
wallet uses native SegWit. Adapter tests additionally cover P2TR fee inputs
and change.

`npm run regtest:stop` stops only this Compose project and preserves its
volumes. A later run reuses the chain. Use fresh temporary seeds for examples;
do not put a real wallet seed into the regtest scripts.

## Construct an adapter

```ts
import { asset, tapfreighter } from 'ts-tap';
import { createBeignetAdapter, MemoryKeyIndexStore } from '@ts-tap/beignet';

const stores = tapfreighter.memoryFreighterStores();
const keyIndexes = new MemoryKeyIndexStore();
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

For transfers, configure `courier(uri)` and optionally `proofPublisher`.
[`connectAdapter`](../examples/helpers.ts) is a complete runnable example:
it supplies `UniverseRpcCourier`, injected `fetch`, a WebSocket mailbox
transport and Beignet's cryptography. The courier URI in an address identifies
tapd's gRPC endpoint; the explicit REST `endpoint` maps that service to its
HTTP gateway. The local Docker endpoint mapping is only for the example.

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

V0/V1 receipt watches the predicted script. V2 receipt uses the authenticated
mailbox to discover the anchor and per-asset script key. Use an
`authmailbox+universerpc` courier and the mailbox configuration in the helper
for V2. `hashmail` delivery is intentionally unsupported and fails with a
stable `TapError` code. A decodable address is not evidence that its courier
can be used.

## Interface mapping

| Core capability                | Beignet implementation                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `KeyRing`, `AssetSigner`       | BIP32 derivation and Schnorr signing through `BeignetKeys`                                           |
| `WalletAnchor`                 | `buildPsbt`, fixed anchor-script replacement, signing and `broadcastTransaction`                     |
| `TransferWallet`               | Preserve asset inputs and outputs, add Beignet fee inputs/change, sign the committed Taproot root    |
| `ChainBridge`, `TransferChain` | Electrum transaction history, unspent anchors, block headers, merkle proofs and confirmation polling |
| Anchor protection              | Tagged `freezeUtxoIfUnfrozen` and `unfreezeUtxoIfTagged`                                             |
| Mailbox signer and ECDH        | Host key lookup, raw challenge signatures and ECDH within the adapter                                |
| ECIES AEAD                     | Beignet ChaCha20-Poly1305 with the core HChaCha20 derivation for XChaCha20                           |
| Storage                        | Explicit async stores supplied by the host, with in-memory defaults                                  |

The adapter can fund foreign-anchor templates and sign their Taproot tweaks
using existing public Beignet and bitcoinjs APIs. These onchain operations do not need a modified Beignet wallet. Native
Lightning channels use the companion branch described below. Adapter tests
exercise real Beignet Wallet instances, including ordinary coin selection
excluding protected anchors and rejection of forged previous-output values.

## Key paths and recovery

TAP keys use `m/2121017'/coin_type'/account'/family'/0/index`, with family 212 for the
asset keys. The separate hardened purpose avoids Beignet Lightning's
`m/1017'` namespace without reserving or changing a Lightning channel index.
The virtual packet carries the protocol's logical family/index descriptor;
the adapter maps that descriptor to its own physical derivation path.

Back up the wallet seed, this derivation path, the next key indexes, asset
records and proofs. A seed alone does not reconstruct off-chain asset provenance. Do not
restore an old key-index counter over a newer wallet. `reserveNext` must be
atomic and durable before it returns. Use the same `KeyIndexStore` when
rebuilding an adapter.

## Persistence and restart

The examples rebuild adapters from the same in-memory stores. This proves
state-machine restart behavior but does not persist data across an operating
system process exit. Applications need durable implementations of
`FreighterStores` and `KeyIndexStore` for that guarantee.

Records contain JSON-safe strings and numbers, with byte fields encoded as
hex and asset amounts as decimal strings. Proof files are binary. Store each
record atomically. Asset and proof identities include the anchor outpoint,
so multiple receipts at one reusable script key cannot overwrite each other.
Asset upserts must preserve existing spent state and retain an existing
reservation while the asset remains unspent, even when a receipt is replayed.
Implement the asset store's `reserveAssets` as one atomic compare-and-set over
all expected records. Reject spent or watch-only assets and reservations
owned by another parcel. A per-record loop is not an atomic reservation.

Use one active writer for each wallet's flow stores. A signed anchor is
stored before broadcast. Retrying after a network failure rebroadcasts the
same transaction rather than funding another one. Keep failed or timed-out
parcels and call `resume` after restoring their dependencies. Proof delivery
occurs after confirmation and can be retried independently of the Bitcoin
transaction.

The Beignet adapter reserves Bitcoin fee inputs with tagged freezes under
the wallet's public send lock. Mint and send flows supply a stable operation
ID, retain reservations across restart and uncertain broadcasts, and release
their own tags after a successful or already-known broadcast. A retry that
has not persisted a funded transaction can reclaim its previous reservation.
Persist Beignet's coin-control state together with the flow stores; an
in-memory Beignet wallet cannot preserve these reservations across process
exit. Applications calling `fundGenesis` or `fundTransfer` directly must
supply a stable `reservationId` and manage `releaseFunding` at the same safe
boundaries. Ordinary Beignet sends skip reserved fee coins as well as protected
asset anchors.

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

## Native Lightning services

Use `createNativeBeignetAdapter` with a durable `BeignetLightningStore`, a full
proof resolver, an explicit incoming-channel policy and a price policy. It
supplies persistent onchain stores and key indexes when they are omitted.
Install `adapter.lightning.hooks` in the native node's `auxiliaryChannels`
configuration before constructing the node, then call
`adapter.lightning.bind(node)` before accepting peer messages. `watch()` and
`resume()` reconcile durable funding, payments and recovery; `close()` stops the
adapter services without replacing the native node's own shutdown API.

New native channels negotiate fixed-output HTLC signatures and require the
native funding provider's durable `fixedOutputFees` configuration. The provider
prepares bounded P2WPKH fee coins from ordinary Bitcoin funds and retains exact
preparation transactions and reservations across restart. Configure explicit
fee caps and keep its storage with the native channel database. The complete
setup is shown in [Native Lightning integration](lightning.md).

Opening a new channel to an upstream peer using standard peer HTLC signatures
requires an explicit `allowLegacyHtlcSignatures(peerPubkey)` policy. Existing
channels preserve their recorded mode; native peers that mutually support
fixed outputs cannot downgrade through that policy.

The public services are:

| API                                              | Use                                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `lightning.openChannel`, `confirmChannel`        | Single-funder asset channels, with preserved change and passive assets                                            |
| `lightning.payments.createInvoice`, `payInvoice` | Ordinary and blinded BOLT11, direct RFQ aliases, Bitcoin exchange routes and multipart asset settlement           |
| `lightning.payments.createOffer`                 | Durable fixed-quote BOLT12 offers; use native `requestInvoice` and pass the signed BOLT12 invoice to `payInvoice` |
| `lightning.interactive`                          | Opt-in native dual funding, splice deposits, owned withdrawals, replacement and restart recovery                  |
| `lightning.offline`                              | Opt-in quote-backed offline voucher custody, invoice exposure, drain and final onchain accounting                 |
| `lightning.watchtower`                           | Encrypted external native backups with explicit acknowledgement health                                            |

A grouped channel may contain up to three asset IDs only when their proofs
verify the same group key. Scalar channel balances never combine unrelated
assets. Payment asset units, quoted invoice value and Bitcoin carrier liquidity
are separate. The payment service checks the full multipart set's actual
quoted credits, preserves quote reservations through restart, and handles final
claim or timeout receipts after force close. `hold` and `paymentHash` invoice
options use the native hold settlement and cancellation APIs.

Fixed-output HTLC recovery accepts replaced or reordered fee inputs only after
the native monitor authenticates and durably archives the exact transaction
and asset payload. The adapter verifies the full history through any later
CSV sweep; unrelated unknown replacements remain refused.

For interactive funding, pass `interactiveFunding: { accept }` to the factory
and `nativeTaprootFunding: true` to both nodes. This negotiates native feature
pair 446/447. Its `createWithdrawal` helper records both script and anchor key
descriptors so the returned assets can be spent. A signed attempt is retained
through replacement and reorganization; unsigned cancellation is replayed if
its message was lost.

Compulsory BOLT12 MPP is available through `payments.createOffer` with
`requireMpp: true` and the explicit `partAmountMsat` payment API. Distinct
advertised paths, remaining capacity and signed invoice bindings are checked
before dispatch, and native circuit journals preserve path assignments across
restart. Optional MPP and failed-shard refunds use the same durable asset quote
accounting.

Native BOLT12 offers are separate from LND's deployed BOLT11 blinded invoices.
The BOLT11 payer recognizes compulsory feature 262 only with valid signed
blinded paths. Required feature 262 and optional feature 263 share canonical aggregate CLTV
handling. The [isolated upstream matrix](../docker/native-interop/README.md)
verifies a native asset payer paying a blinded upstream Bitcoin invoice and an
unmodified LND payer paying a native blinded asset invoice through a separate
native exchange. `blindAssetInvoiceWithSigner` also builds a merchant-signed
blinded asset invoice from the normal private upstream invoice using its existing
identity signer RPC. The merchant retains the public wrapper; the upstream
invoice database and settlement authorization remain unchanged. The isolated
workflow verifies settlement after restart and complete close recovery, and
documents the remaining direct asset RPC limits. Native offer
support does not imply BOLT12 interoperability with the pinned upstream peer.

The unmodified RPC-workaround profile also verifies high-level small asset
payments with automatic carrier shaping and exact owned-anchor preparation for
partial grouped funding. The group-key amount placeholder is accepted only for
its authenticated channel group; committed outputs retain real funded asset IDs.
The profile's receive-only timeout owner has no main Bitcoin output. These
constraints and the general upstream proof limitations are listed in the
interoperability guide. When the zero-asset owner also retains Bitcoin,
`prepareUpstreamCommitmentImport` verifies its exact confirmed commitment and
complete histories, then returns the existing upstream asset-wallet transfer RPC
request. Authorized submission avoids the faulty upstream import while preserving
its ordinary persistent transfer and sweep flow. The live case conserves all 900
units. Match existing transfers before retrying and wait for final proof recovery;
the helper prepares a request without submitting it or asserting settlement.

For offline receive, pass `offlineReceive: {}` for a receiving wallet or
`offlineReceive: { settlePolicy: { enabled: true } }` for a settlement peer.
Both native nodes need concurrent FFOR support and asset feature pair 448/449.
The service reserves an accepted fixed quote on each side before locking
integer asset vouchers. `carrierMsat` can reserve additional Bitcoin collateral
for unilateral recovery. Native state and signed custody archives preserve
unused and settled voucher obligations across restart.

For an external tower, configure authenticated `watchtowers` and run a separate
`NativeAssetWatchtowerServer` with an explicit synchronous client policy and
Bitcoin chain access. Its protocol is a native extension. Acknowledgement means
the encrypted backup committed to the tower store. Default packages carry signed
first-level remedies and asset proof data, with no revocation private keys.
Low-value asset outputs can use independently signed
`ALL|ANYONECANPAY` templates with an explicit server `feeSponsorship`
provider, per-remedy fee cap and lifetime budget. A provider configured with
`fixedOutputFees` can prepare bounded P2WPKH fee coins automatically. Dedicated
small-coin providers also remain supported. Fee coins are appended as inputs;
their whole value pays the fee, with no change output. Oversized coins are
refused before signing. The signature binds every output, preventing unknown
Taproot outputs from invalidating asset exclusions. Signing intents, completed
transactions and fee reservations survive restart. Preparation uses a stable
breach-output identity and retries after confirmation, without changing the
signed output set. A backup that needs sponsorship requires a version 3
acknowledgement from a capable
tower; legacy acknowledgements, including version 2, do not satisfy it.

Automatic preparation also requires canonical block hashes and action retirement
support. The tower retires only after fresh evidence that the remedy source,
or the breached commitment's funding input, was spent at least 100 blocks ago. It saves
the retirement before releasing only that action's unused fee tags and retries
cleanup after restart. The native node uses the same finality threshold for its
HTLC actions. Lifetime accounting keeps the full effective action cap and exact
preparation fees charged, including incomplete and retired actions.

Default destination-bound packages cover first-level outputs. Offline recovery
of revoked HTLC children is a separate, explicit custody option:
`allowRevokedChildCustody: true` on both channel peers, the backup client and
server. The facade forwards its option to the native hooks and client. Native
channel type 452/453 requires fixed-output mode 450. The option permits this
mode when both peers advertise it; inspect the selected channel type before
relying on child protection. A version 4 acknowledgement
is required; prior acknowledgements cannot claim child protection.

This delegates both Bitcoin and asset signing authority over one exact revoked
commitment's asset-bearing children. The tower receives an independent scoped
scalar after revocation. Its standard helper pays the retained wallet
destination, but possession of that scalar permits other spends of those
outputs. It is custodial, while the default first-level mode remains
destination-bound. The scalar cannot reveal reusable channel keys or authority
for another commitment, even in collaboration with the peer. Bitcoin-only HTLC
children are excluded.

The custody server requires a bounded fixed-output fee provider and authenticated
`chain.getTransaction(txid)` lookups. It validates the original HTLC signatures,
fixed outputs and fee prevouts, and follows accepted children with reordered or
replaced fee inputs across restart. Retained remedies replay exact signed bytes;
valid witness-only variants preserve their allocation and original asset payload.
Bounded caches prioritize freshly confirmed children. Evicted variants remain
reconstructible from the authority and chain, while a durable fee-input ledger
preserves pledges and lifetime charges. One bounded action family covers fee
variants. Intermediate commitment-to-child
spends do not release its fees; terminal or conflicting ancestor evidence must
reach 100 blocks after confirmation. Full proof recovery imports the actual
observed child and remedy, with reorg verification. Standard LND watchtower V1
blobs cannot encode either asset recovery mode.

See [Native Lightning integration](lightning.md) for configuration, API examples,
integer quote rules, finality and the exact coverage of each extension.

## Native and upstream verification

```sh
npm run regtest:lightning
npm run regtest:lightning-rfq
npm run regtest:lightning:tapd
npm run regtest:lightning:tapd:matrix
npm run regtest:lightning:tapd:blinded
npm run regtest:lightning:tapd:merchant-blinded
npm run regtest:lightning:tapd:rpc-workarounds
npm run regtest:lightning:tapd:commitment-recovery
# Optional peer repairs, separate from the unmodified-pin results:
npm run regtest:lightning:tapd:repaired
npm run regtest:lightning:tapd:owner-close
npm run regtest:lightning:tapd:asset-blinded
npm run regtest:lightning:watchtower
npm run regtest:lightning:watchtower:timeout
npm run regtest:lightning:watchtower:success
npm run regtest:lightning:interactive
npm run regtest:lightning:interactive:custody
```

The first native lifecycle uses real Bitcoin/Electrum, encrypted peer
connections and SQLite restart. The watchtower example keeps the wallet offline,
restarts the external tower, funds a low-value asset remedy, retries its exact
signed transaction after another SQLite restart, and verifies complete recovered
asset histories. Unit and adapter tests additionally cover blinded
BOLT11, signed BOLT12, multipart restarts, hold claim/timeout finality, offline
custody claims and unused-voucher refunds.

The separate [integrated peer stack](../docker/native-interop/README.md) uses
pinned TAP with its matching LND fork. Its verified common-protocol cases include
both funding directions, bidirectional RFQs and payments, grouped assets,
reestablishment and cooperative/force-close proof recovery. Standalone tapd
plus vanilla LND does not offer those auxiliary channel hooks.

Keep unmodified-pin results separate from the optional repaired-peer profile.
The pin has an asymmetric CSV signature bug, a zero-asset-side timeout
exclusion-proof bug, and a passive change proof mismatch during partial
grouped funding. Default interoperability uses equal CSV delays and keeps
asset balances on both sides of the affected timeout scenario. The repair
profile applies explicit reviewed patches for those upstream cases. Native
interactive funding, FFOR asset custody and external asset tower protocols are
separately negotiated extensions, not claims of tapd support.

## Scope

The implementation covers the onchain lifecycle and integrates asset funding,
commitments, payments and close recovery with Beignet's native Lightning node.
`createNativeBeignetAdapter` adds durable stores and a coordinated Lightning
service to the existing wallet adapter. See [Native Lightning integration](lightning.md)
for the companion branch, configuration, public APIs and verification bounds.
Operating a universe server, federation synchronization and npm publication
remain separate work. This code has not had the independent security review
required for real-value deployment.

Interactive P2TR funding and owned-input signing are covered by the native
tests. Beignet's default `WalletFundingProvider` currently selects P2WPKH
coins for later HTLC fee attachment. A wallet holding only P2TR Bitcoin coins
must supply a fee provider that supports those inputs. Asset-anchor
protection remains enforced for either funding script type.

Standard peer HTLC signatures retain a malicious-owner output-mutation risk:
an undisclosed Taproot output can prevent complete asset proof recovery.
Native output-bound broadcasts protect honest transactions, and fixed-output
tower remedies protect their own output set. Neither removes the peer's
standard `0x83` authorization. The [interoperability notes](../docker/native-interop/README.md)
explain the source-backed limitation and regression separately from verified
lifecycle coverage.
