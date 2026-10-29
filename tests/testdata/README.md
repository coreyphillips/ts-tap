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

These ten files are byte-identical to the copies rust-tap vendored from
commit `d82c7b41`.

Do NOT edit these files. They are the acceptance gate for wire-format
compatibility: bytes produced by this library must be identical to the
`expected` values, and decoding an `expected` value and re-encoding it must
round-trip byte-exactly. To update them, copy the files again from a newer
taproot-assets commit and change the commit above in the same change.
