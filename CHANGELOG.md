# Changelog

Notable changes to `ts-tap` and `@ts-tap/beignet`. Nothing has been
published yet; both packages are at 0.0.1 and marked private.

## Unreleased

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
