# ts-tap

A TypeScript implementation of the [Taproot Assets Protocol](https://github.com/lightninglabs/taproot-assets)
(TAP), modelled on [rust-tap](https://github.com/coreyphillips/rust-tap) and
built to be consumed by [beignet](https://github.com/coreyphillips/beignet).

> **Not ready for mainnet.** ts-tap verifies Taproot Assets proofs and can
> run a mint against wallet, signer and chain interfaces the host supplies.
> It cannot send, receive or burn, and it has no couriers or beignet adapter
> yet. Do not use it to hold or move real assets.

## Status

What `main` can and cannot do. The remaining work is tracked in
[#13](https://github.com/coreyphillips/ts-tap/issues/13), and every change for
it updates this section.

| Layer             | Status            | Ground truth                                         |
| ----------------- | ----------------- | ---------------------------------------------------- |
| encoding          | Done              | BOLT 1 BigSize vectors, unit tests                   |
| mssmt             | Done, in memory   | `mssmt_tree_*.json`, run on both trees               |
| asset             | Done              | `asset_tlv_encoding_*.json`, `asset.hex`, burn key   |
| address           | Done              | `address_tlv_encoding_*.json`, creation unit tests   |
| commitment        | Done              | unit tests, through the proof vectors                |
| proof             | Verify and create | `proof_tlv_encoding_*.json`, `*.hex`, creation tests |
| tapscript         | Done              | VM vectors, interpreter unit tests                   |
| vm                | Done              | `vm_validation_generated*.json`                      |
| tappsbt           | Done              | `psbt_encoding_*.json`, `packet.hex`, constructors   |
| tapsend           | Partial           | `tapsend.test.ts`, fake wallet and chain             |
| tapgarden (mint)  | Done, in memory   | `tapgarden_mint.test.ts`, fake wallet and chain      |
| stores            | Mint only         | in-memory batch, asset and proof stores              |
| flows             | Mint only         | resumable `Minter`, stop and resume at every stage   |
| couriers          | Not started       |                                                      |
| beignet adapter   | Not started       |                                                      |
| regtest, examples | Not started       |                                                      |

### Done

- `encoding`: BigSize, TLV streams and var bytes, and a URI parser that
  follows Go's `url.ParseRequestURI` for courier addresses and canonical
  universe URLs.
- `mssmt`: the Merkle-Sum Sparse Merkle Tree, as a full tree and a compacted
  tree over a pluggable store, with inclusion and exclusion proofs in
  compressed form.
- `asset`: genesis and asset ID, prev ID, script and group keys, witnesses,
  split commitments, the asset TLV codec (V0 and V1), commitment keys and
  leaves, alt leaves, STXO and spender leaves, group key reveals (V0 and V1),
  validation predicates, deep copies (`copyAsset`) and burn key derivation
  (`deriveBurnKey`).
- `commitment`: the tapscript sibling preimage, asset and tap commitments (V0,
  V1 and V2), commitment proofs and split commitments.
- `address`: the TAP address model, its bech32m codec (V0, V1 and V2), address
  creation with Go's checks, and the anchor output a V0 or V1 address expects.
- `proof`: the anchor transaction, block header and transaction merkle proof,
  meta reveals, proofs and proof files.
  - `verifyProofIntegrity` and `verifyFileIntegrity` run tapd's proof checks
    up to the state transition.
  - `verifyProof` and `verifyFile` add step 8, the state transition and
    challenge witness checks.
  - `createMintingProofs` and `createTransitionProof` build minting and
    transfer proofs from anchor transactions built elsewhere. Proofs are V1 by
    default, with STXO, spender, exclusion and root locator proofs.
- `tapscript`: the virtual transaction, its BIP 341 sighash for key and script
  spends, and a taproot witness verifier: key path, and script path with a
  BIP 342 interpreter under btcd's standard verify flags.
- `vm`: tapd's Taproot Asset VM (`Engine`), with split, witness and lock time
  checks, and `validateWitnesses` for a transfer being signed.
- `tappsbt`: the vPSBT model and its BIP 174 codec, byte-exact with tapd. It
  keeps btcd's standard PSBT input fields (`VInput.psbtFields`). The
  constructors `fromAddresses`, `fromProofs`, `forInteractiveSend`,
  `addOutput` and `ownershipProofPacket` build packets.
- `tapsend`: builds a transfer in memory. `prepareOutputAssets` (full-value
  sends, splits with change or a tombstone), `signVirtualTransaction` through
  the injected `AssetSigner` (BIP 86 key spend, key spend with a merkle root,
  script spend) with a VM check, `createOutputCommitments` (STXO alt leaves by
  default, `noSTXOProofs`, `spenderLeaves`), the anchor template
  (`prepareAnchoringTemplate`, `updateTaprootOutputKeys`), the `Assert*` and
  `Validate*` checks, `createProofSuffix` and `createProofSuffixCustom` (an
  injected exclusion proof creator), `validateSplitRootLocators` and
  `prepareBurnPacket`. `createPassiveAssets` and `createPassivePacket` carry
  the other assets of a spent anchor to the change anchor or a new one, and
  prune its tombstones and burns. Tests cover merged inputs, two addresses in
  one anchor, passive carry-over and every `TapsendErrorCode`. The key
  interfaces live in `keychain`.
- `tapgarden`: minting, as tapd's planter and caretaker.
  - Seedlings (normal or collectible, meta, decimal display, a new group or a
    reissuance) are validated as tapd validates them.
  - `Minter` queues seedlings, funds and broadcasts the genesis transaction,
    signs and VM-checks group witnesses (V0 and V1 reveals), then builds,
    verifies and stores a proof file per asset. It stores the batch after
    every `BatchState` stage and resumes from the stores.
  - The `KeyRing`, `AssetSigner`, `WalletAnchor` and `ChainBridge` interfaces
    keep private keys and coins with the host. Batch, asset and proof stores
    ship in memory.

### Not done

- tapsend: allocations (`DistributeCoins`, `AssignOutputCommitments`,
  `NonAssetExclusionProofs`, `AllocationsFromTemplate`) and the funding of a
  packet from chosen inputs (`createFundedPacketWithInputs`) are not ported.
- Stores: `TreeStore` and the MS-SMT trees are synchronous, with only an
  in-memory store. The mint rebuilds its commitment trees from stored assets.
  There are no mailbox, pending-anchor or send-parcel stores.
- Flows: there is no send, receive or burn flow, and no proof file import.
  Mints are not published to a universe.
- Couriers: there is no `universerpc` or `authmailbox+universerpc` courier and
  no ECIES for the V2 send fragment. Addresses naming any courier, `hashmail`
  included, decode and validate, but nothing delivers or fetches proofs.
- URI parsing: the `parseRequestUri` cases have not been run against Go's
  `url.ParseRequestURI`, so agreement with Go is unconfirmed.
- beignet: there is no adapter, regtest stack, runnable example or
  walkthrough, so no mint has run against beignet or been checked by tapd
  ([#15](https://github.com/coreyphillips/ts-tap/issues/15)). beignet cannot yet sign a key-path spend whose output key
  commits to a tapscript root, which every asset anchor spend needs.
- Out of scope: asset channels, RFQ, and running a universe server.

## Test vectors

Every layer is held byte-exact to the BIP test vectors in
lightninglabs/taproot-assets. They are vendored verbatim in
[`tests/testdata`](tests/testdata/README.md), pinned to commit
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`, and a test checks each file's
SHA-256 so an edited vector fails the suite. Each vector file has its own
test under `tests/vectors/`.

## Errors

Codecs throw `TapError`. Branch on its `code`, which is stable, and not on its
message, which is not.

## Runtime

Runtime dependencies are a subset of beignet's, at beignet's versions. There
are no native addons and nothing under `src/` imports a Node built-in module,
so the library runs on React Native as well as Node. `tests/unit/runtime.test.ts`
and an eslint rule enforce both.

## Development

```sh
npm ci
npm run build
npm run lint
npm run tsc:check
npm test
```

Node `^22.23.4 || ^24.22.1 || >=26.12.1`.

## License

MIT
