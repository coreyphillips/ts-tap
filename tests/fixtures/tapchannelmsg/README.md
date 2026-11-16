# Channel wire fixtures

All fixtures target taproot-assets commit
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`. `npm run fixtures:lightning`
rebuilds every file here; see [CONTRIBUTING.md](../../../CONTRIBUTING.md).

The `*-blob.hexdump` files are unchanged copies of
`tapchannelmsg/testdata/compat/v0.8` at that commit. Tests check their file
checksums before decoding them.

`fuzz/` holds the seed upstream kept from fuzzing its decoders
(`tapchannelmsg/testdata/fuzz/FuzzTapChannelTLVDecode`), in Go's own seed
format. `npm run fixtures:lightning -- tapchannelmsg --copied` fetches the
copied files alone, which needs no Go.

`records-go.json` is printed by
[`scripts/lightning-check/messages`](../../../scripts/lightning-check/messages)
with Go 1.27.3 and the pinned upstream module. It covers all four funding
messages, proof chunks, nested commitment leaves and signatures, shutdown,
and contract resolution with multiple concatenated virtual packets.
The generator uses the repository's original `tests/testdata/proof.hex` and
`packet.hex`, a deterministic public key, and integers beyond JavaScript's
safe number range. The asset output ID and amount are deliberately independent
of the proof: these are serialization vectors, not valid funding proposals.

The map fixtures use one key so Go's map iteration order cannot change the
output.
