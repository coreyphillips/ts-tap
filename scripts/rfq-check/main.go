package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"

	"github.com/lightninglabs/taproot-assets/asset"
	"github.com/lightninglabs/taproot-assets/fn"
	"github.com/lightninglabs/taproot-assets/rfqmath"
	"github.com/lightninglabs/taproot-assets/rfqmsg"
	"github.com/lightningnetwork/lnd/lnwire"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "htlc" {
		htlcs()
		return
	}
	type input struct {
		Amount, Coefficient uint64
		Scale               uint8
	}
	inputs := []input{
		{0, 42000, 0}, {1, 42000, 0}, {1000, 42000, 0},
		{123456789, 4200000, 2}, {99999999999, 42000, 0},
		{100000000000, 42000, 0}, {9007199254740993, 100000000000, 0},
		{math.MaxUint64, 1, 0}, {1, 1, 9}, {1000, 1, 11},
		{1, 1, 18}, {250000, 1234567890123456789, 18},
		{math.MaxUint64, math.MaxUint64, 2},
	}
	rows := []map[string]interface{}{}
	for _, in := range inputs {
		rate := rfqmath.NewBigIntFixedPoint(in.Coefficient, in.Scale)
		units := rfqmath.MilliSatoshiToUnits(lnwire.MilliSatoshi(in.Amount), rate)
		msat, err := rfqmath.UnitsToMilliSatoshi(rfqmath.NewBigIntFixedPoint(in.Amount, 0), rate)
		row := map[string]interface{}{
			"amount": fmt.Sprint(in.Amount), "rate_coefficient": fmt.Sprint(in.Coefficient),
			"rate_scale": in.Scale, "units_coefficient": units.Coefficient.String(),
			"units_scale": units.Scale, "msat": fmt.Sprint(uint64(msat)),
			"overflow": err != nil,
		}
		rows = append(rows, row)
	}
	if err := json.NewEncoder(os.Stdout).Encode(rows); err != nil {
		panic(err)
	}
}

func htlcs() {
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
