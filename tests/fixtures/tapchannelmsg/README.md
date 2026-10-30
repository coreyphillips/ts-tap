# Channel wire fixtures

All fixtures target taproot-assets commit
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`.

The three `*-blob.hexdump` files are unchanged copies of
`tapchannelmsg/testdata/compat/v0.8` at that commit. Tests check their file
checksums before decoding them.

`records-go.json` was produced by `scripts/channel-message-check/main.go`
using Go 1.27.3 and the pinned upstream module. It covers all four funding
messages, proof chunks, nested commitment leaves and signatures, shutdown,
and contract resolution with multiple concatenated virtual packets.
The generator uses the repository's original `tests/testdata/proof.hex` and
`packet.hex`, a deterministic public key, and integers beyond JavaScript's
safe number range. The asset output ID and amount are deliberately independent
of the proof: these are serialization vectors, not valid funding proposals.

To regenerate, check out that upstream commit, set `TS_TAP_TESTDATA` to this
repository's `tests/testdata` directory, then run the generator in the upstream
module:

```sh
go run /path/to/ts-tap/scripts/channel-message-check/main.go > records-go.json
```

Format the resulting JSON with two-space indentation. The map fixtures use
one key so Go's map iteration order cannot change the output.
