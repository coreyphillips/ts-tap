# ts-tap

A TypeScript implementation of the [Taproot Assets Protocol](https://github.com/lightninglabs/taproot-assets)
(TAP), modelled on [rust-tap](https://github.com/coreyphillips/rust-tap) and
built to be consumed by [beignet](https://github.com/coreyphillips/beignet).

> **Not ready for mainnet.** ts-tap verifies Taproot Assets proofs. It can
> also build the proofs for a mint or a transfer, but only once the asset
> transactions have been built and signed elsewhere. It cannot build, sign or
> fund those transactions, and it has no wallet flows, couriers or beignet
> adapter. So it cannot mint, send, receive or burn on its own. Do not use it
> to hold or move real assets.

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
| tappsbt           | Codec only        | `psbt_encoding_*.json`, `packet.hex`                 |
| tapsend           | Not started       |                                                      |
| stores            | Not started       |                                                      |
| flows             | Not started       |                                                      |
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
  checks.
- `tappsbt`: the vPSBT model and its BIP 174 codec, byte-exact with tapd. It
  keeps btcd's standard PSBT input fields (`VInput.psbtFields`).

### Not done

- Packets and signing: there are no vPacket constructors (Go's
  `FromAddresses`, `FromProofs`, `ForInteractiveSend`, `AddOutput` and
  `OwnershipProofPacket`), no `tapsend` and no signer interface. Nothing
  prepares output assets, signs a virtual transaction, builds output
  commitments or the anchor transaction, allocates outputs or carries passive
  assets.
- Proofs: `CreateProofSuffix` is not ported. A V1 proof needs the STXO alt
  leaves merged into the output commitment by hand. Group witnesses are not
  built, and there are no tests for grouped mints, reissuance or passive
  assets.
- VM: `Engine.execute()` runs only inside proof verification. Go's
  `vm.ValidateWitnesses` is not ported.
- Burns: only the burn key is derived. Nothing builds a burn.
- Stores: `TreeStore` and the MS-SMT trees are synchronous, with only an
  in-memory store. There are no asset, proof, batch, mailbox, pending-anchor
  or send-parcel stores.
- Flows: there is no mint, send, receive or burn flow, and no proof file
  import or export.
- Couriers: there is no `universerpc` or `authmailbox+universerpc` courier and
  no ECIES for the V2 send fragment. Addresses naming any courier, `hashmail`
  included, decode and validate, but nothing delivers or fetches proofs.
- URI parsing: the `parseRequestUri` cases have not been run against Go's
  `url.ParseRequestURI`, so agreement with Go is unconfirmed.
- beignet: there is no adapter, regtest stack, runnable example or
  walkthrough. beignet cannot yet sign a key-path spend whose output key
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
