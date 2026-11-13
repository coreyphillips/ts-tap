# Vendored test vectors

The files in this directory are verbatim copies of the BIP test vectors from
the Lightning Labs Taproot Assets reference implementation:

- Source: https://github.com/lightninglabs/taproot-assets
- Commit: `0ab6c01c0885b7ffb850efd142b17a1eabe39439` (main at the time of
  vendoring)

Original locations:

- `mssmt_tree_proofs.json`, `mssmt_tree_deletion.json`,
  `mssmt_tree_replacement.json`, `mssmt_tree_error_cases.json`:
  `mssmt/testdata/`
- `asset_tlv_encoding_generated.json`, `asset_tlv_encoding_error_cases.json`,
  `asset_burn_key_generated.json`, `asset.hex`: `asset/testdata/`
- `address_tlv_encoding_generated.json`,
  `address_tlv_encoding_error_cases.json`: `address/testdata/`
- `proof_tlv_encoding_generated.json`, `proof_tlv_encoding_regtest.json`,
  `proof_tlv_encoding_error_cases.json`, `proof.hex`, `proof-file.hex`,
  `ownership-proof.hex`, `proof-invalid-json-meta-reveal.hex`,
  `12-tx-block.hex`, `70-tx-block.hex`, `odd-block.hex`: `proof/testdata/`
- `vm_validation_generated.json`, `vm_validation_generated_error_cases.json`:
  `vm/testdata/`
- `psbt_encoding_generated.json`, `psbt_encoding_error_cases.json`,
  `packet.hex`: `tappsbt/testdata/` (that directory's `odd-block.hex` is the
  same file as the copy above, so it is not vendored twice)

The ten phase 1 files, and the first six proof files listed above, are
byte-identical to the copies rust-tap vendored from commit `d82c7b41`. The
proof testdata is also unchanged between the pinned commit and `v0.8.8`, and
so are the VM and vPSBT files. The two `psbt_encoding_*.json` files are
byte-identical to rust-tap's copies.

Two files come from elsewhere. `bip341/wallet-test-vectors.json` is BIP 341's
`bip-0341/wallet-test-vectors.json` from https://github.com/bitcoin/bips at
commit `e35a46ecf3031c21dc7f7fdb694986789a3a8144`.
`script_assets_taproot.json` is a subset of Bitcoin Core's taproot script
corpus (`unit_test_data/script_assets_test.json` in
https://github.com/bitcoin-core/qa-assets); `npm run fixtures:script-corpus`
regenerates it and names the commit and selection rule in the file.

Do NOT edit these files. They are the acceptance gate for wire-format
compatibility: bytes produced by this library must be identical to the
`expected` values, and decoding an `expected` value and re-encoding it must
round-trip byte-exactly. To update them, copy the files again from a newer
taproot-assets commit and change the commit above in the same change.
