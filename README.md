# ts-tap

A TypeScript implementation of the [Taproot Assets Protocol](https://github.com/lightninglabs/taproot-assets)
(TAP), modelled on [rust-tap](https://github.com/coreyphillips/rust-tap) and
built to be consumed by [beignet](https://github.com/coreyphillips/beignet).

> **Not ready for mainnet.** This is phase 1 of a multi-phase port. It has
> codecs and data structures only: it cannot mint, send, verify proofs or
> validate asset transfers. Do not use it to hold or move real assets.

## Scope

Phase 1 covers the layers everything else builds on:

- `encoding`: BigSize, TLV streams and var bytes.
- `mssmt`: the Merkle-Sum Sparse Merkle Tree, as a full tree and a compacted
  tree over a pluggable store, with inclusion and exclusion proofs in
  compressed form.
- `asset`: genesis and asset ID, prev ID, script and group keys, witnesses,
  split commitments, the asset TLV codec (V0 and V1) and burn key derivation.
- `commitment`: the tapscript sibling preimage only, which addresses need.
- `address`: the TAP address model and its bech32m codec (V0, V1 and V2).

Commitments, proofs, the VM, vPSBTs, on-chain flows, the universe and asset
channels are later phases.

## Status

| Layer      | Status          | Ground truth                                       |
| ---------- | --------------- | -------------------------------------------------- |
| encoding   | Done            | BOLT 1 BigSize vectors, unit tests                 |
| mssmt      | Done            | `mssmt_tree_*.json`, run on both trees             |
| asset      | Done            | `asset_tlv_encoding_*.json`, `asset.hex`, burn key |
| address    | Done            | `address_tlv_encoding_*.json`                      |
| commitment | Sibling only    | covered through the address vectors                |
| proof      | Not started     | `proof/testdata/` (phase 2)                        |
| vm, vPSBT  | Not started     | `vm/testdata/`, `tappsbt/testdata/`                |
| on-chain   | Not started     |                                                    |
| universe   | Not started     |                                                    |
| channels   | Not started     |                                                    |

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
