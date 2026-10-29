# ts-tap

A TypeScript implementation of the [Taproot Assets Protocol](https://github.com/lightninglabs/taproot-assets)
(TAP), modelled on [rust-tap](https://github.com/coreyphillips/rust-tap) and
built to be consumed by [beignet](https://github.com/coreyphillips/beignet).

> **Not ready for mainnet.** This is phase 2 of a multi-phase port. It has
> codecs, commitments and proof integrity checks, but no VM: it cannot mint,
> send or validate asset state transitions. Do not use it to hold or move real
> assets.

## Scope

Phase 1 covers the layers everything else builds on:

- `encoding`: BigSize, TLV streams and var bytes.
- `mssmt`: the Merkle-Sum Sparse Merkle Tree, as a full tree and a compacted
  tree over a pluggable store, with inclusion and exclusion proofs in
  compressed form.
- `asset`: genesis and asset ID, prev ID, script and group keys, witnesses,
  split commitments, the asset TLV codec (V0 and V1) and burn key derivation.
- `commitment`: the tapscript sibling preimage, which addresses need.
- `address`: the TAP address model and its bech32m codec (V0, V1 and V2).

Phase 2 adds commitments and proofs:

- `asset`: commitment keys and leaves, alt leaves, STXO and spender leaves,
  group key reveals (V0 and V1) and validation predicates.
- `commitment`: asset and tap commitments (V0, V1 and V2), commitment proofs
  and split commitments.
- `proof`: the anchor transaction, block header and transaction merkle proof,
  meta reveals, proofs and proof files. `verifyProofIntegrity` and
  `verifyFileIntegrity` run tapd's proof checks up to, but not including, the
  state transition and challenge witness checks, which need the VM.

The VM, vPSBTs, proof creation, on-chain flows, the universe and asset
channels are later phases.

## Status

| Layer      | Status       | Ground truth                                       |
| ---------- | ------------ | -------------------------------------------------- |
| encoding   | Done         | BOLT 1 BigSize vectors, unit tests                 |
| mssmt      | Done         | `mssmt_tree_*.json`, run on both trees             |
| asset      | Done         | `asset_tlv_encoding_*.json`, `asset.hex`, burn key |
| address    | Done         | `address_tlv_encoding_*.json`                      |
| commitment | Done         | unit tests, through the proof vectors              |
| proof      | No VM checks | `proof_tlv_encoding_*.json`, `*.hex` proofs/blocks |
| vm, vPSBT  | Not started  | `vm/testdata/`, `tappsbt/testdata/`                |
| on-chain   | Not started  |                                                    |
| universe   | Not started  |                                                    |
| channels   | Not started  |                                                    |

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
