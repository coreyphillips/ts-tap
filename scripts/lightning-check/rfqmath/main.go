// Prints tests/fixtures/rfq/math-go.json: both directions of tapd's
// rfqmath conversions between millisatoshis and asset units at the pin in
// go.mod, with truncation, decimal scales, amounts beyond JavaScript's safe
// integers and uint64 overflow. Run by `npm run fixtures:lightning`.
package main

import (
	"encoding/json"
	"fmt"
	"math"
	"os"

	"github.com/lightninglabs/taproot-assets/rfqmath"
	"github.com/lightningnetwork/lnd/lnwire"
)

func main() {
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
