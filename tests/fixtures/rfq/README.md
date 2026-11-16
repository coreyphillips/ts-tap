# RFQ wire fixtures

All fixtures target taproot-assets commit
`0ab6c01c0885b7ffb850efd142b17a1eabe39439`. `npm run fixtures:lightning`
rebuilds every file here; see [CONTRIBUTING.md](../../../CONTRIBUTING.md).

`request.hex`, `accept.hex`, `reject.hex` and `htlc.hex` are copied byte for
byte from `rfqmsg/testdata/compat/v0.8` at that commit. Tests check their
file checksums before decoding them. `htlc.hex` is the custom records of an
HTLC, and its test is with the HTLC records.

`fuzz/` holds the seeds upstream kept from fuzzing its decoders
(`rfqmsg/testdata/fuzz/FuzzRfqTLVDecode`), in Go's own seed format: a byte
that picks the decoder and the input. Each is an input a decoder must
refuse without harm, and the tests give each to the decoder it was found in.

`npm run fixtures:lightning -- rfq --copied` fetches the copied files alone,
which needs no Go.

The upstream generator is `rfqmsg/compat_fixtures_test.go`. The request fixture
has the unspecified transfer type and is a codec fixture, not a valid live
quote request. The accept's signature bytes are opaque: the pinned upstream
does not implement quote signing or signature verification.

`math-go.json` is printed by
[`scripts/lightning-check/rfqmath`](../../../scripts/lightning-check/rfqmath)
with Go 1.27.3 and the pinned upstream module. It covers both conversion
directions, truncation, decimal scales, amounts beyond JavaScript's safe
integer range and overflow.
