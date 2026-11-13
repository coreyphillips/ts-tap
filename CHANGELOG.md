# Changelog

Notable changes to `ts-tap` and `@ts-tap/beignet`. Nothing has been
published yet; both packages are at 0.0.1 and marked private.

## Unreleased

- Packet transfers through the Freighter: `sendPackets` funds, signs and
  anchors vPSBT templates that pay raw script keys, one template per asset
  ID, all in one anchor transaction with change and passive assets.
  `fundPackets` stops before signing, and `anchorSignedPackets` anchors
  packets signed elsewhere. `burn({ groupKey, note })` burns across the
  tranches of a group, and sends and transfers take a `label`.
  `BurnView.assetId` is now optional.
- Mint options from tapd: a seedling can join a group another seedling of
  the same batch starts (`groupAnchor`), choose a new group's internal key
  (`groupInternalKey`) and tapscript root (`groupTapscriptRoot`), and choose
  its script key (`scriptKey`). `minter.finalize({ tapscriptSibling })`
  commits the anchor output to a tapscript leaf or branch next to the assets.
- Query calls for history: `freighter.listTransfers`, `listReceives`,
  `listAddresses`, `listBurns`, and on both coordinators `listUtxos`,
  `listGroups`, `fetchMeta` and `listBalances({ groupBy: 'groupKey',
  includeReserved })`. `minter.listBatches(query)` now returns `BatchView`
  rather than the stored record. Parcels, batches and receives record
  `createdAt` and `updatedAt`, and a send that fails and is cancelled keeps
  its `error`.
- `store.runStoreConformance` checks a host's stores against the store
  contract, and `store.keyValueStores` is a durable reference store over any
  atomic key-value backend. `KeyIndexStore` moved into ts-tap's `store`
  module; `@ts-tap/beignet` still exports it. See [docs/stores.md](docs/stores.md).
- On-chain asset lifecycle: minting, sending, receiving, burning, proof
  import and export, ownership proofs and proof delivery through universe
  and mailbox couriers. See [Status](README.md#status).
- Reorg safety: proofs wait for `minConfirmations` before they are built
  and delivered, and `repairProofs()` moves stored, published and
  delivered proofs to the replacement block after a reorg.
- `@ts-tap/beignet`, an adapter for Beignet wallets. `ts-tap` and `beignet`
  are peer dependencies.
- V2 receipt against a tapd without bidirectional mailbox streaming fails
  with `ERR_MAILBOX_NOT_BIDIRECTIONAL`. A `MailboxStream` must now reject
  with `ERR_MAILBOX_CLOSED` once its socket closes, and the Beignet
  WebSocket transport does.
- Store queries: `listAssets`, `listParcels` and `listReceives` take an
  optional filter, and the asset store gains an optional `getAsset`. A send
  no longer lists every asset, parcel and receive. `FreighterStores` drops
  the `anchors` and `mailboxes` stores, which nothing read. Completed sends
  drop their selection and funding data, and their proof files once buried;
  `freighter.pruneCompleted()` drops the files sooner.
