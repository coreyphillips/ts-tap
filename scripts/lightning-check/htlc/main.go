// Prints tests/fixtures/lightning-htlc-go.json: the custom records tapd
// puts on an asset HTLC at the pin in go.mod, for an HTLC with no asset
// records, one with a quote ID only, and one with two balances, a quote ID
// and two available quote IDs. Run by `npm run fixtures:lightning`.
package main

import (
	"encoding/hex"
	"encoding/json"
	"math"
	"os"

	"github.com/lightninglabs/taproot-assets/asset"
	"github.com/lightninglabs/taproot-assets/fn"
	"github.com/lightninglabs/taproot-assets/rfqmsg"
)

func main() {
	var a, b asset.ID
	var quote, first, second rfqmsg.ID
	for i := range a {
		a[i] = 0x11
		b[i] = 0x22
		quote[i] = 0x33
		first[i] = 0x44
		second[i] = 0x55
	}
	items := []struct {
		name string
		h    *rfqmsg.Htlc
	}{
		{"empty", rfqmsg.NewHtlc(nil, fn.None[rfqmsg.ID](), fn.None[[]rfqmsg.ID]())},
		{"rfq-only", rfqmsg.NewHtlc(nil, fn.Some(quote), fn.None[[]rfqmsg.ID]())},
		{"full", rfqmsg.NewHtlc([]*rfqmsg.AssetBalance{rfqmsg.NewAssetBalance(a, 1), rfqmsg.NewAssetBalance(b, math.MaxUint64-1)}, fn.Some(quote), fn.Some([]rfqmsg.ID{first, second}))},
	}
	rows := []map[string]string{}
	for _, item := range items {
		rows = append(rows, map[string]string{"name": item.name, "hex": hex.EncodeToString(item.h.Bytes())})
	}
	if err := json.NewEncoder(os.Stdout).Encode(rows); err != nil {
		panic(err)
	}
}
