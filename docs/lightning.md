# Native Lightning integration

Asset channels run inside Beignet's native Lightning node. Beignet owns peer
connections, Bitcoin commitments, channel keys, revocations, persistence and
chain monitoring. ts-tap supplies asset funding proofs, virtual commitments,
asset signatures, RFQs and recovery proofs. A separate tapd/lnd backend is not
required for a native Beignet channel.

Use the companion [Beignet asset channel branch](https://github.com/coreyphillips/beignet/tree/feature/taproot-assets-lightning).
The workspace lockfile pins the tested branch commit, and `npm ci` builds
that dependency from source. The ordinary Beignet release does not expose the
required auxiliary channel hooks. Protocol codecs and cryptographic fixtures target Taproot Assets
commit `0ab6c01c0885b7ffb850efd142b17a1eabe39439`.

## Components

| Component                                                    | Responsibility                                                                                       |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `NativeAssetLightning`                                       | Coordinates native funding, confirmation, wallet ownership and recovery                              |
| `NativeAssetPayments`                                        | Issues and accepts quotes, creates asset invoices, sends payments and forwards exchanges             |
| `NativeAssetChannelProvider`                                 | Builds asset-bearing Bitcoin outputs, signs virtual HTLC transactions and checks peer signatures     |
| `FundingController`                                          | Verifies peer funding proofs and persists negotiation before sending messages                        |
| `FundingWallet`                                              | Selects and reserves assets, preserves change and passive assets, funds and signs the Bitcoin anchor |
| `NativeAssetInteractiveFunding`                              | Negotiates native dual funding, splices, withdrawals and retained replacement attempts               |
| `NativeAssetOfflineReceive`                                  | Reserves quoted asset custody for signed offline voucher epochs                                      |
| `NativeAssetWatchtowerClient`, `NativeAssetWatchtowerServer` | Persist encrypted native remedies and broadcast signed breach sweeps while the wallet is offline     |
| `NativeAssetRecoveryService`                                 | Reconstructs confirmed histories and imports recovered assets after close or a reorganization        |
| `BeignetLightningStore`                                      | Synchronous transactional metadata in Beignet's storage backend                                      |
| `persistentFreighterStores`, `PersistentKeyIndexStore`       | Durable onchain records, atomic reservations and key allocation                                      |

The funding handshake negotiates the native overlay channel type and STXO
features. Input ownership, full provenance, virtual transitions, output roots
and aggregate Bitcoin funding keys are verified before signing. The native
host retains authority to broadcast funding after its commitment persistence
and replication barriers have passed. Resume uses the retained signed anchor.

Asset balances use integer units separately from Bitcoin millisatoshis.
Commitments and HTLC signatures are persisted with Beignet's channel state.
Quote reservations use the exact peer and HTLC circuit; terminal settlement
notifications are replayed after a restart. Failed HTLCs return their reserved
quote capacity. Exact confirmed chain receipts also retire reservations after
a force close. A closing channel keeps its held invoices pending until their
actual claim or timeout becomes irrevocable.

## Configure a wallet and node

Keep one writer for each wallet and storage namespace. Use a persistent native
storage backend and include its metadata in backups. The memory implementations
are intended for tests. Key indexes, onchain assets and proofs, funding state,
quotes, invoices, native channel snapshots and recovery records all need to
survive a process restart.

```typescript
import { proof } from 'ts-tap';
import { node as native, wallet as nativeWallet } from 'beignet/lightning';
import {
	BeignetLightningStore,
	createNativeBeignetAdapter
} from '@ts-tap/beignet';

// wallet, storage and nodeConfiguration belong to the Beignet application.
// lookupConfirmedProof resolves a full proof file from a trusted local cache
// or the application's proof courier. Verification is still mandatory.
const adapter = createNativeBeignetAdapter(wallet, {
	lightningStore: new BeignetLightningStore(storage),
	fetchProvenance: async (input) =>
		proof.decodeFile(await lookupConfirmedProof(input)),
	acceptIncoming: async (proposal) =>
		trustedPeers.has(proposal.peer.toString('hex')),
	price: async (peer, request) => quotePolicy(peer, request),
	validateAcceptedChannel: (negotiated) => validatePeerParameters(negotiated),
	onError: (error) => reportError(error)
});

const node = new native.LightningNode({
	...nodeConfiguration,
	storage,
	fundingProvider: new nativeWallet.WalletFundingProvider(wallet, {
		fixedOutputFees: {
			storage,
			maxFeeSatoshis: 10_000n,
			maxTotalFeeSatoshis: 1_000_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4
		}
	}),
	auxiliaryChannels: adapter.lightning.hooks
});
adapter.lightning.bind(node);
await node.listen(listenPort);
adapter.lightning.watch();
```

New native asset channels negotiate fixed-output HTLC signatures through
feature 450/451. Both peer signatures bind every Bitcoin output, including
after revocation. The mode is part of the immutable channel type and survives
restart and splicing. Opening requires a durable bounded fee provider. It
prepares owned P2WPKH fee coins from ordinary Bitcoin funds, records each
preparation before publication, and appends fee inputs without adding change
to an HTLC transaction. The configured caps bound fee spending and preparation.
Persist the provider's storage and wallet reservations together with the node.

Standard upstream peers use the existing peer HTLC signature mode. New
channels with such peers require an explicit peer-scoped compatibility policy:

```typescript
allowLegacyHtlcSignatures: (peer) => upstreamPeerKeys.has(peer);
```

Mutually supported native fixed-output channels cannot downgrade through this
policy. Existing channels retain their recorded mode. The upstream mode has
the proof-exclusion limitation described in the interoperability notes;
output binding on the local broadcaster alone does not remove that peer
protocol limitation.

For the pinned integrated tapd/LND peer, configure an explicit opening policy:

```typescript
openingCsvPolicy: (peer) =>
	upstreamPeerKeys.has(peer) ? { mode: 'symmetric' } : undefined;
```

Its current virtual second-level signer uses the wrong delay for asymmetric
channel parameters. This policy chooses the local delay before opening and
rejects mismatched acceptance before funding preparation or signatures. Incoming
opens can mirror the peer only within the configured protection floor and maximum
(default 2016 blocks). `minimumDelay` cannot reduce the node's configured delay;
`preferredDelay` selects the outgoing request. The effective policy persists
across restart and cannot silently alter an existing channel. This policy does
not authorize legacy signatures. Ordinary native channels still support unequal
delays when no compatibility policy is selected. The live upstream examples use
144 blocks on each side.

The incoming policy runs only after the proposed asset transitions and input
ownership have been verified. Omit it to refuse incoming funding proposals.
A price policy is also explicit: the library does not invent exchange rates or
liquidity commitments. Rates are integer fixed-point asset units per BTC.
Grouped inputs must have their group anchors available to the verifier.

For a custom wallet or chain backend, construct `NativeAssetLightning` with a
`FreighterConfig`, `LightningStore` and provenance resolver directly. Install
its `hooks` before constructing the native node, then call `bind` before peers
start exchanging messages.

## Fund a channel

```typescript
const opened = await adapter.lightning.openChannel({
	peer: remoteNodePublicKey,
	assets: [{ assetId, amount: 750n }],
	fundingSatoshis: 1_000_000n,
	pushMsat: 250_000_000n,
	feeRate: 2
});
await adapter.lightning.confirmChannel(opened.pendingChannelId);
```

A channel containing several asset IDs must declare their shared authenticated
`groupKey`. Unrelated assets cannot share its scalar balance. A
self-contained verified group-anchor history establishes a fresh group. A
reissuance history without that anchor needs `groupProofResolver`; the
controller retains verified anchors and checks them again after restart.
Passive assets carried by the selected onchain inputs remain in onchain change.

`pushMsat` transfers Bitcoin carrier liquidity to the counterparty. Asset
ownership initially belongs to the funder. Provide enough Bitcoin liquidity on
both sides for reserves, commitment fees and HTLC carriers when payments need
to flow in both directions.

Pass a stable `pendingChannelId` when the application needs to retry the same
open after an interruption. Funding state exposes the exact stage and inputs
through `fundingWallet.get(id)`. Cancellation is permitted only before a signed
anchor is durably retained. An exposed signed anchor keeps its reservations
until its onchain outcome is known.

`resume()` replays durable custom funding messages and registers confirmed
funding histories for recovery. `watch()` runs this reconciliation periodically.
Normal native peer reconnect and channel reestablishment remain necessary.

## Receive and pay

```typescript
const invoice = await adapter.lightning.payments.createInvoice({
	peer: exchangePeer,
	asset: { assetId },
	amount: 25n,
	description: 'Asset payment',
	useBlindedPaths: true
});

const payment = await adapter.lightning.payments.payInvoice({
	invoice: bitcoinOrAssetInvoice,
	channelId: opened.channelId,
	asset: { assetId },
	maxFeeMsat: 10_000n
});
```

Asset invoices authorize a specific quoted peer, asset and quote ID. Ordinary
Bitcoin HTLCs cannot settle them. A direct asset payment reuses the invoice's
original accepted quote; an exchange payment obtains a quote for the routed
Bitcoin amount. Native onion processing, payment secrets and multipart
accounting remain in Beignet. The asset layer validates each shard's value,
quote capacity and asset identity before admitting it.

For a blinded receive invoice, `peer` is the RFQ exchange and introduction
node. A Bitcoin payer routes to that exchange, which forwards assets over its
channel to the recipient. The RFQ alias stays inside the exchange's encrypted
hop; the invoice does not expose clear route hints. Use a separate exchange
when the payer does not support introducing its own blinded payment.

Conversion follows upstream integer truncation. Final invoice valuation applies
bounded rounding tolerance to the remaining invoice value after summing the
accepted set's actual asset credits. Direct asset invoices preserve their
requested integer asset amount. Applications should account for integer units
and price precision when selecting invoice amounts. There is no automatic fallback from a failed asset payment to spending
ordinary Bitcoin liquidity.

BOLT11 supports ordinary route hints and BOLT 4 blinded paths. The native
invoice path uses the deployed repeated tag-20 encoding and still accepts the
older tag-25 form. Pinned LND's compulsory BOLT11 feature 262 is accepted only
when the signed invoice contains valid blinded paths. Required feature 262 and
optional feature 263 use the complete aggregate CLTV from canonical tag-20
payinfo, without adding a second final-hop allowance. BOLT12 payinfo uses the
same aggregate rule in both native and asset payers. The encrypted final-hop
payload uses the current height baseline, while the actual HTLC includes the
recipient delay, as specified by [BOLT4](https://github.com/lightning/bolts/blob/master/04-onion-routing.md#requirements).
Receive routing policies are validated before requesting a quote, and quoted
path capacity is checked before publishing an invoice or offer. The relay and
final delays must fit the constructed path's 2016-block bound. Payment secrets
bind blinded path IDs to the exact invoice;
required path features, fees, expiry, quotes and asset identities are checked
before reserving funds. The Bitcoin HTLC carrier is independent of its quoted
asset value. The default carrier is at least 354 satoshis and exceeds the
channel's dust threshold.

`createOffer` issues a BOLT12 offer backed by a durable asset quote. Its invoice
policy persists each issued invoice's asset authorization before exposing the
signed invoice. The payer obtains an invoice through the native node's
`requestInvoice` API, encodes that signed invoice with
`offer.encodeBolt12Invoice`, and passes it to `payments.payInvoice`. This path
checks the BOLT12 signature, chain and blinded paths. An offer shares its fixed
quote budget across issued invoices; it is not an unlimited price commitment.
Restore the asset service before accepting offer requests after restart.
Native BOLT12 offer and invoice support is separate from LND's deployed BOLT11
blinded-path encoding; the upstream peer matrix does not claim BOLT12 support.

For compulsory BOLT12 MPP, create the offer with `requireMpp: true` and,
optionally, `blindedPathCount` and `maximumPartAmountMsat`. At least two
separately blinded paths are required by the
[BOLT12 invoice rules](https://github.com/lightning/bolts/blob/master/12-offer-encoding.md#invoices).
Pay its shards through `payInvoice`
with an explicit `partAmountMsat` for each call and the same signed invoice.
The service chooses distinct advertised paths, checks that the remaining
value can fit the remaining usable paths, and journals each path with its
native HTLC before sending. Failed paths are excluded while the payment is
being completed. Both the path assignments and asset quote reservations
survive restart. A compulsory asset invoice also preserves its minimum part
count, so rounding tolerance cannot settle its first shard by itself. Tests
cover a failed and refunded shard followed by completion on a third path. Optional MPP also remains available; an invoice
that does not advertise MPP cannot be split.

Use `quoteLifetimeSeconds` when the peer's quote lifetime differs from the
invoice's `expirySeconds`. The pinned peer's mock oracle returns a one-hour
quote, so the live example requests a longer quote lifetime while retaining a
shorter invoice validity. Quotes extending beyond the requested authorization
remain rejected.

For a hold invoice, pass `hold: true` and optionally a known `paymentHash` to
`createInvoice`. Use the native node's `settleHeldHtlc` or `cancelHoldInvoice`
when its application condition resolves. Force close transfers responsibility
to the chain monitor; it does not release the quote or report settlement.
A generated hold preimage remains private through restart and close until
`settleHeldHtlc` durably authorizes disclosure. That authorization survives
restart when settlement must finish on chain. For an accepted hold on a
closed channel, `settleHeldHtlc` can return `false` because no offchain fulfill
was sent, while the onchain claim is authorized. Cancellation then refuses.
Final chain receipts record the actual received value, including partial
multipart outcomes, before retiring the hold.

## Native dual funding and splices

Configure `interactiveFunding: { accept }` on the adapter and
`nativeTaprootFunding: true` on both native nodes. This extension requires
feature pair 446/447. It is separate from the pinned tapd funding protocol.
The incoming policy receives the peer's verified core request and returns its
local assets, Bitcoin contribution, fee rate and optional withdrawals, or
`false`.

Use `adapter.lightning.interactive.open` for an asset deposit from each side,
or `.splice` to change an existing channel's funding. Each request specifies
the complete resulting `fundingSatoshis`; `bitcoinContribution` is the local
contribution for an open and a signed local delta for a splice. The
`createWithdrawal(assetId, amount, bitcoinValue)` helper derives owned script
and anchor descriptors so confirmed withdrawals remain spendable.

Participants sign only their owned virtual inputs. Shared funding collateral,
locked HTLC units, each participant's change and withdrawals remain conserved.
Readiness is withheld until native preparation completes, and source state is
rechecked after asynchronous work. Signed Bitcoin attempts remain reserved
through cancellation requests, replacement transactions and restart. Unsigned
cancellation is durable and retransmitted if its peer message was lost.
`confirm(sessionId)` verifies and imports the winning funding transaction and
local outputs; `resume()` also drives the facade's retained operations. The
default finality depth is the native irrevocability depth, currently 100 blocks.

## Offline asset receive custody

Enable `offlineReceive: {}` for a receiving wallet and an explicit
`offlineReceive: { settlePolicy: { enabled: true } }` for its settlement peer.
Both nodes must advertise native FFOR receive and concurrent receive;
`ffor: { concurrent: { enabled: true } }` enables the concurrent native profile. Asset custody
additionally negotiates feature pair 448/449. It uses the existing concurrent
version-2 voucher protocol, with signed asset terms in TLV 19.

```typescript
const custody = adapter.lightning.offline!;
const epoch = await custody.start({
	channelId,
	amounts: [25n, 25n],
	settlementDeadline: currentHeight + 200,
	voucherExpiry: currentHeight + 1400,
	carrierMsat: 10_000_000n
});
// Wait for this epoch's native ffor:state event to report ACTIVE.
const voucher = custody.invoice(channelId, 1);
```

Voucher amounts are integer asset units. Their signed quote determines the
invoice's millisatoshi value; `carrierMsat` supplies separate Bitcoin
collateral and can provide a larger unilateral sweep budget. A custodian must
have both the quoted asset units and the required Bitcoin liquidity. Quote
budgets are reserved durably on both peers before custody is signed. Ordinary
Bitcoin payers can settle the voucher while the receiving wallet is offline.

Signed custody archives retain the exact asset identity, per-slot amount,
custom records and quote terms through restart. Reconnect and the native
`closeFforEpoch` drain receipts into the channel balances. An unused version-2
voucher retains its claim until the protocol or a final onchain timeout
resolves it. The tests verify both claim paths, local second-level CSV sweeps
and unused-voucher refunds using full mint-to-recovery asset histories.

## Asset watchtowers

Set `watchtowers` to authenticated native tower public keys to enable the
facade's backup client. Run `NativeAssetWatchtowerServer` on a separate node
with a durable `LightningStore`, an explicit synchronous `acceptClient` policy,
and a Bitcoin chain backend. These custom messages use authenticated BOLT 8
connections and a separate asset protocol, not the standard LND V1 tower blob.

The client stores encrypted remedies before completing the native revocation
handoff. A tower acknowledges only after its store commits. Check
`watchtower.getHealth()` before relying on remote coverage; a pending backup
is not an acknowledged backup. Servers replay their scan cursor after restart,
rescan historical blocks for new backups or reorganizations, and can receive
mempool transactions through `observe`. The wallet retains the matching signed
asset payloads for full proof recovery after a tower broadcast.

The default, destination-bound packages contain signed transactions and asset
proofs, with no revocation private keys. They include aggregate and independent
first-level remedies and
preselected fee variants. Low-value asset outputs also have independently signed
`ALL|ANYONECANPAY` templates. A tower can append P2WPKH Bitcoin fee inputs
while the signature binds the complete output set and asset proof payload.
The transaction has no fee change output: the entire selected fee-coin value
pays the fee. A capable provider prepares bounded P2WPKH fee coins from ordinary
wallet funds. Dedicated small-coin providers also remain supported; selection
refuses oversized coins before signing. An appended unknown Taproot
output invalidates the signature, preventing exclusion-proof loss.
Enable this explicitly on the server:

```ts
feeSponsorship: {
  fundingProvider: new nativeWallet.WalletFundingProvider(towerWallet, {
    fixedOutputFees: {
      storage: towerStorage,
      maxFeeSatoshis: 2_000n,
      maxTotalFeeSatoshis: 100_000n,
      maxPreparationFeeSatoshis: 5_000n
    }
  }),
  feeRatePerVbyte: 2,
  maxFeeSatoshis: 2_000n,
  maxTotalFeeSatoshis: 100_000n
}
```

The tower gives each breach output a stable fee action ID across retries and
restarts, and passes its stricter action cap to a capable provider. A fee-coin
preparation awaiting confirmation remains pending and schedules another scan
of the retained breach. The provider separately bounds preparation fees.

Automatic preparation requires canonical `blockHash` lookup and a provider with
`retireFixedOutputFeeAction`. The tower retains the action before preparing a
coin. Only a freshly verified source spend, or a conflicting spend of the
breached commitment's funding input, at `IRREVOCABLE_DEPTH` (100 blocks after confirmation)
authorizes retirement. A mempool sighting, an unavailable outpoint or a cached
restart observation does not. The retirement decision commits before releasing
that action's unused fee tags, and cleanup retries across restart with fresh
chain checks. The provider's lifetime accounting keeps each action's full
effective cap plus exact preparation fees charged, including incomplete or
retired actions; releasing unused coins does not replenish the lifetime budget.

The provider must restore and renew its own fee-input reservations. The server
persists its signing intent before requesting wallet signatures and retains the
exact signed transaction before publication. Restart restores an interrupted
signer using the same reserved inputs, or reuses a completed signed attempt.
The per-remedy and lifetime budgets include incomplete reservations. Backups
that require sponsorship use version 3 updates and acknowledgements. A server
without this capability refuses them, and a legacy acknowledgement cannot mark
them protected, including the earlier version 2 sponsorship protocol. Removing
sponsorship while such backups remain also refuses startup. Ordinary remedies
keep their existing signature mode.

The default destination-bound mode covers first-level outputs. It cannot follow
an HTLC child with a changed anchor txid: the final asset signature binds that
Bitcoin outpoint even under `ANYONECANPAY`. The online native resolver can
recover those children without an external custodian.

For offline child recovery, explicitly enable `allowRevokedChildCustody: true`
on both channel peers and on the tower server. The adapter forwards this option
to its native channel hooks and backup client. Channel type 452, advertised by
feature 453, also requires the fixed-output HTLC mode 450. It is a separately
negotiated native extension. The option permits this mode when both peers
advertise it; a peer without the feature may still open an ordinary asset
channel. Inspect the selected channel type and child acknowledgements before
relying on this coverage. Existing channels retain their original mode.

**This option delegates custody of the revoked commitment's asset-bearing
children, including their Bitcoin and assets.** After that exact state is
revoked, the encrypted backup includes a scoped scalar. It lets the tower spend
those child outputs and sign their asset transfers. The helper targets the
wallet's retained destination, but a custodian holding the scalar has broader
spending authority over those outputs. This mode is not noncustodial.

The delegated key uses an independent basepoint bound to the exact completed
commitment txid. Disclosure, even combined with the peer's state secret, does
not reveal reusable channel keys or authority over another commitment or funding
epoch. Bitcoin-only HTLC children retain ordinary channel keys and are excluded
from the delegation. The original first-level asset transition is pre-signed;
its reusable revocation key is never handed to the tower.

Custody backups require version 4 updates and acknowledgements. Versions 1 and
3 cannot acknowledge child coverage. `getHealth()` reports
`scopedCustodyPending` and `scopedCustodyAcknowledged` separately. A server must
explicitly opt in, support bounded fixed-output fee preparation and expose
`chain.getTransaction(txid)` for authenticated parent and fee-prevout lookups.
Removing the custody capability while such backups remain refuses startup.

The tower authenticates the original HTLC input, signatures, branch and complete
fixed output set before retaining a child. Reordered or replaced consensus-valid fee inputs are supported, including
Taproot inputs; changed allocations are refused. Only the tower's own fee
selection is restricted to bounded P2WPKH inputs. It requires an accepted
child UTXO before funding a remedy, then persists ancestry, exact asset payloads,
signing intent and signed bytes before publication. Retained candidates replay
their exact signed bytes. Equivalent, authenticated owner or fee witnesses may
change without changing a txid; this does not replace the retained remedy or
its asset signatures. Ancestry and prepared-candidate caches are bounded and
give the freshly confirmed child priority. Evicted variants can be reconstructed
from the retained authority and canonical chain, including after a reorg.
Compaction preserves the family's fee-input pledge ledger and lifetime charge,
so observing more variants neither loses recovery authority nor grants another
fee budget. A descriptor supplies one bounded fee-action family across child
fee variants. Moving from commitment to child is intermediate and does
not retire that family's fee reservations. Fresh canonical terminal-spend or
conflicting ancestor evidence must be 100 blocks past confirmation before
retirement. Wallet recovery verifies complete asset histories through both
Bitcoin transactions and quarantines stale proofs after a reorg.

Standard LND watchtower V1 blobs cannot encode either asset recovery mode.

## Close and recover

Use the native node's ordinary cooperative or force-close API. The auxiliary
provider supplies shutdown keys, asset leaves and recovery data. Native channel
snapshots retain the signed asset commitments, virtual HTLC signatures and
contract resolution payloads needed after a restart. Cooperative close uses
the pinned upstream layout: separate 1,000-satoshi asset anchors and Bitcoin
payouts, with small Bitcoin remainders folded into the asset anchor.

Recovery covers cooperative outputs, delayed balances, direct HTLC claims,
presigned HTLC second levels, their delayed children, and revoked commitments
and children. Bitcoin sweeps include the correct asset roots before signing.
Confirmed outputs are imported only after full proof verification. Orphaned
owned outputs are quarantined until their confirmation and proof are repaired.
Each sweep attempt retains its exact transaction and asset payload, so an older
confirmed fee-bump attempt can be recovered without trusting a later proposal.

For fixed-output HTLCs, an observed transaction may replace fee inputs or move
the original HTLC input. The native monitor authenticates its signatures,
original outpoint and unchanged output set, then archives the exact transaction
and asset payload before adapter recovery. Restarts use that archived pair;
arbitrary unknown replacement transactions do not inherit another attempt's
proof payload.

The Beignet factory derives exclusion hints for known P2TR Bitcoin change using
public wallet address metadata and verifies the resulting BIP86 script. Custom
wallet integrations can supply `noAssetAllocations` for such fee change. Unknown
P2TR outputs fail proof finalization until their exclusion data is available.

The local native resolver handles asset justice transactions. Standard
external watchtower V1 encoding is refused for auxiliary asset channels; use
the native extension described above within its stated coverage.

Call `adapter.lightning.close()` when tearing down the service, and stop the
native node through its own lifecycle API. Restore the same storage and key
material when constructing their replacements.

## Verification and current boundaries

The suites include pinned Go wire vectors, real virtual signatures and proof
chains, native funding gates, two-way settlement, durable quote replay,
cooperative close, force close, HTLC and justice sweeps, and reorganization
recovery. Native payment tests use actual Lightning nodes and SQLite storage.
The live chain suite mints 5,000 units, opens channels over encrypted peer
connections, pays in both directions, restarts SQLite-backed nodes, cooperatively
closes one channel, force closes another and imports verified delayed sweep
proofs. Its final wallet balances conserve all 5,000 units.

```sh
npm test
npm run test:beignet
npm run tsc:check:tests
npm run tsc:check:beignet
npm run regtest:lightning
npm run regtest:lightning-rfq
```

The RFQ smoke command connects to the standalone tapd stack. That deployment
and vanilla LND do not advertise the integrated auxiliary channel features;
funding preflight refuses them. The optional integrated stack in
[`docker/native-interop`](../docker/native-interop/README.md) builds the pinned
TAP source with its matching LND fork.

```sh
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

The integrated peer matrix has verified native-funded and upstream-funded
channels, grouped assets, bidirectional asset payments, both-node restart,
cooperative close, force close and proof recovery. Native-funded three-ID
channels preserve their common authenticated group. Small payments below the
upstream carrier threshold can use its explicit `SendToRoute` path with an
invoice's existing quote. For exchange payments, the high-level SendPayment RPC
can negotiate its own quote and shape the carrier automatically. The live test
settles five asset units for 5000 millisatoshis through a native exchange. Native
admission recognizes upstream's own-channel group-key placeholder, checks its
quote and invoice scope, and still allocates only authenticated funded asset IDs
in commitments and recovery proofs. Foreign-group placeholders are rejected.

The exact upstream pin has three recorded limitations: asymmetric CSV delays
produce an invalid virtual HTLC signature, a zero-asset commitment owner can
lose an exclusion proof during offered-HTLC timeout import, and partial grouped
funding can construct passive change proofs with an internal key that differs
from the funded Bitcoin output. The unmodified matrix uses equal delays,
retains asset balances on both sides for the timeout case, and funds the whole
group in that case. A separately tested repair profile covers the asymmetric,
zero-balance and passive-change cases. Native verification remains strict in
both profiles.

The additional unmodified RPC-workaround matrix self-transfers the selected
issuances into exact owned anchors before partial grouped funding. Its existing
wallet transfer journal handles confirmation and proof storage. The live case
funds 450 units and retains 75 separately, without passive funding packets. Its
receive-only owner has no Bitcoin or asset main output, so the zero-owner timeout
does not need the affected Bitcoin-only exclusion. The full profile also covers
small high-level payments, MPP, refunds and both close paths, conserving all 900
units. These preparation and funding constraints are explicit, and do not change
upstream's general proof-construction behavior.

For a zero-asset owner that retains a Bitcoin payout,
`prepareUpstreamCommitmentImport` builds a standard `PublishAndLogTransfer`
request for the exact confirmed commitment. It requires durable channel state,
complete verified funding histories and the confirmed Bitcoin transaction/block.
It verifies the funding signature, every asset allocation and all exclusion
proofs, including the Bitcoin-only CSV tree. The request preserves the confirmed
transaction and sets `skip_anchor_tx_broadcast`; it uses no private signing key
and claims no synthetic output ownership.

The upstream operator can submit that request through its authenticated existing
asset-wallet RPC. Check `ListTransfers` for the exact transaction before retries;
the pure preparation helper does not make submission atomic. A stored transfer is
an intermediate state, so wait for normal HTLC resolution and complete proof
recovery. The live commitment-recovery command imports a zero-asset owner's
commitment with a 40000-sat Bitcoin balance before upstream's own import attempt,
restarts the integrated daemon while the HTLC remains unresolved, verifies the
same persisted transfer without duplicate submission, and recovers all 900 units
through its normal sweeper. This is explicit verified RPC assistance that prevents
the faulty import path, not a change to the unmodified daemon or proof verification.

The repaired peer also negotiates fixed-output mode 450/451 and preserves it
through its channel database and static backups. Live matrices cover both
commitment owners resolving held HTLCs, each conserving all 900 grouped units.
Its sweeper uses provisioned small P2WPKH fee inputs with explicit fee caps.
It does not automatically prepare fee denominations.

Unmodified LND can pay a native blinded asset invoice when a separate native
exchange is the introduction node. The three-node run verifies payment in both
directions and recovers all 1000 asset units. For an upstream asset merchant,
`blindAssetInvoiceWithSigner` converts a private ordinary RFQ invoice to encrypted
paths and calls an authorized identity signer. It preserves the original invoice
hash, amount, expiry and payment address, and verifies the returned signature.
The merchant must save the returned payer-facing invoice; the upstream database
keeps its original private record. The existing SignMessage RPC workflow passes
settlement after restart and both close paths with all 2000 units recovered.
Direct upstream self-introduction and one-call blinded asset AddInvoice remain
outside those unmodified workflows.

The repaired blinded asset lifecycle settles invoices in both directions,
restores private RFQ hints after an upstream restart, reestablishes both nodes,
and conserves all 2000 units through cooperative and force-close recovery.
Direct payer introduction is supported for one two-node blinded path. This
coverage uses explicit upstream patches; the unmodified invoice and routing
APIs retain the boundaries documented in the integration guide.

Standard peer `0x83` HTLC signatures also permit a malicious commitment owner
to append an unknown Taproot output, preventing complete asset exclusion proofs.
Local output-bound broadcasts and fixed-output tower remedies stop third-party
mutations of those transactions, but cannot revoke the peer's standard
authorization. This affects native channels using that standard signature too.
New native and repaired-peer channels use mutually negotiated `0x81` signatures
to bind every HTLC output, closing that mutation path. Restored legacy channels
retain their original mode.
The [source-backed interoperability notes](../docker/native-interop/README.md)
separate this protocol risk from the verified lifecycle cases and repair profile.

| Capability                                            | Native Beignet                                                                                                        | Pinned integrated peer evidence                                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Asset funding, ordinary RFQ payments and close proofs | Implemented                                                                                                           | Live bidirectional and grouped matrix                                                                                                 |
| Blinded BOLT11 invoices                               | Native asset invoices, required feature 262 and optional feature 263 and multipart restart tests                      | Unmodified separate-exchange payments in both directions and merchant-signed asset invoice restart; repaired direct self-introduction |
| Signed BOLT12 asset invoices and offers               | Implemented, including compulsory MPP                                                                                 | Not asserted by the upstream peer matrix                                                                                              |
| Dual funding, splices and owned withdrawals           | Native extension 446/447                                                                                              | Not an upstream extension                                                                                                             |
| Offline asset voucher custody                         | Native extension 448/449                                                                                              | Not an upstream extension                                                                                                             |
| External asset watchtower                             | Destination-bound first-level packages; explicit scoped child custody with channel mode 452/453 and version 4 backups | Standard V1 format has no asset recovery                                                                                              |

Outgoing payments explicitly select an asset channel. Operating a universe
server, federation synchronization and npm publication remain separate work.
The existing independent review requirement for real-value use continues to
apply.
