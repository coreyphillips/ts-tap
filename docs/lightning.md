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

| Component | Responsibility |
| --- | --- |
| `NativeAssetLightning` | Coordinates native funding, confirmation, wallet ownership and recovery |
| `NativeAssetPayments` | Issues and accepts quotes, creates asset invoices, sends payments and forwards exchanges |
| `NativeAssetChannelProvider` | Builds asset-bearing Bitcoin outputs, signs virtual HTLC transactions and checks peer signatures |
| `FundingController` | Verifies peer funding proofs and persists negotiation before sending messages |
| `FundingWallet` | Selects and reserves assets, preserves change and passive assets, funds and signs the Bitcoin anchor |
| `NativeAssetRecoveryService` | Reconstructs confirmed histories and imports recovered assets after close or a reorganization |
| `BeignetLightningStore` | Synchronous transactional metadata in Beignet's storage backend |
| `persistentFreighterStores`, `PersistentKeyIndexStore` | Durable onchain records, atomic reservations and key allocation |

The funding handshake negotiates the native overlay channel type and STXO
features. Input ownership, full provenance, virtual transitions, output roots
and aggregate Bitcoin funding keys are verified before signing. The native
host retains authority to broadcast funding after its commitment persistence
and replication barriers have passed. Resume uses the retained signed anchor.

Asset balances use integer units separately from Bitcoin millisatoshis.
Commitments and HTLC signatures are persisted with Beignet's channel state.
Quote reservations use the exact peer and HTLC circuit; terminal settlement
notifications are replayed after a restart. Failed HTLCs return their reserved
quote capacity.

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
  fetchProvenance: async input =>
    proof.decodeFile(await lookupConfirmedProof(input)),
  acceptIncoming: async proposal =>
    trustedPeers.has(proposal.peer.toString('hex')),
  price: async (peer, request) => quotePolicy(peer, request),
  onError: error => reportError(error)
});

const node = new native.LightningNode({
  ...nodeConfiguration,
  storage,
  fundingProvider: new nativeWallet.WalletFundingProvider(wallet),
  auxiliaryChannels: adapter.lightning.hooks
});
adapter.lightning.bind(node);
await node.listen(listenPort);
adapter.lightning.watch();
```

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
`groupKey`. Unrelated assets cannot share its scalar balance. Passive assets
carried by the selected onchain inputs remain in onchain change.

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
  description: 'Asset payment'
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

Conversion follows upstream integer truncation. Final invoice valuation applies
bounded rounding tolerance to the remaining invoice value after summing the
accepted set's actual asset credits. Direct asset invoices preserve their
requested integer asset amount. Applications should account for integer units
and price precision when selecting invoice amounts. There is no automatic fallback from a failed asset payment to spending
ordinary Bitcoin liquidity.

## Close and recover

Use the native node's ordinary cooperative or force-close API. The auxiliary
provider supplies shutdown keys, asset leaves and recovery data. Native channel
snapshots retain the signed asset commitments, virtual HTLC signatures and
contract resolution payloads needed after a restart.

Recovery covers cooperative outputs, delayed balances, direct HTLC claims,
presigned HTLC second levels, their delayed children, and revoked commitments
and children. Bitcoin sweeps include the correct asset roots before signing.
Confirmed outputs are imported only after full proof verification. Orphaned
owned outputs are quarantined until their confirmation and proof are repaired.
Each sweep attempt retains its exact transaction and asset payload, so an older
confirmed fee-bump attempt can be recovered without trusting a later proposal.

The Beignet factory derives exclusion hints for known P2TR Bitcoin change using
public wallet address metadata and verifies the resulting BIP86 script. Custom
wallet integrations can supply `noAssetAllocations` for such fee change. Unknown
P2TR outputs fail proof finalization until their exclusion data is available.

The local native resolver handles asset justice transactions. The standard
external watchtower V1 blob cannot represent the additional asset leaves;
attempts to encode those channels in that format are refused. External asset
watchtower interoperability requires a compatible extended protocol.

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

The RFQ smoke command connects a native Beignet node to the pinned tapd peer;
without a configured price oracle it verifies the expected rejection. The
bundled standalone tapd and vanilla LND do not advertise the auxiliary asset
channel features, so the asset funding preflight refuses that peer. Full asset
channel interoperability with an integrated tapd/LND peer has not been verified.
The native Beignet lifecycle does not depend on that external deployment.

The public payment service currently accepts ordinary BOLT11 routes and direct
RFQ aliases. Blinded payment paths, asset splices, FFOR asset custody and dual-funded asset
opens are refused. Outgoing payments explicitly select an asset channel.
Operating a universe server, federation synchronization and npm publication are
separate work. The existing independent review requirement for real-value use
continues to apply.
