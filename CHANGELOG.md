# Changelog

Notable changes to `ts-tap` and `@ts-tap/beignet`. Nothing has been
published yet; both packages are at 0.0.1 and marked private.

## Unreleased

- Events, logging and cancellation. `MinterConfig` and `FreighterConfig`
  take `onEvent`, told of every stored state change of a batch, parcel or
  receive, and a `logger`, silent by default. The waits take an
  `AbortSignal` and reject with `ERR_ABORTED`, leaving the flow for
  `resume()`. `freighter.watchReceives()` watches every registered address.
  `ChainBridge`, `TransferChain`, `Courier`, `CourierFetch` and
  `MailboxTransport` take an optional signal; `logger` moved to
  `CourierHttpOptions` and also warns before each courier retry and for each
  rejected mailbox message.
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
