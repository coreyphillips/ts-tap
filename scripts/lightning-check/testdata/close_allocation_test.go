// Prints the cases of tests/fixtures/tapchannel-close-layout.json: the
// cooperative close allocations tapd builds and sorts for four balance and
// dust limit pairs. It calls createCloseAlloc, which tapd does not export, so
// `npm run fixtures:lightning` copies this file into the tapchannel package
// of a taproot-assets checkout at the pin and runs it there as a test. Go skips this
// directory when it builds the generator module. Only public keys are used.
package tapchannel

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/lightninglabs/taproot-assets/tapchannelmsg"
	"github.com/lightninglabs/taproot-assets/tapsend"
)

func TestExportCloseAllocation(t *testing.T) {
	key := func(n byte) *btcec.PublicKey {
		_, pub := btcec.PrivKeyFromBytes(bytes.Repeat([]byte{n}, 32))
		return pub
	}
	local := tapchannelmsg.NewAuxShutdownMsg(key(11), key(12), nil, nil)
	remote := tapchannelmsg.NewAuxShutdownMsg(key(14), key(15), nil, nil)
	rows := []map[string]interface{}{}
	for _, localValue := range []btcutil.Amount{1400, 355} {
		for _, localDust := range []btcutil.Amount{354, 400} {
			allocs := []*tapsend.Allocation{}
			for idx, msg := range []*tapchannelmsg.AuxShutdownMsg{local, remote} {
				isLocal := idx == 0
				alloc, err := createCloseAlloc(isLocal, isLocal, 500, *msg)
				if err != nil { t.Fatal(err) }
				btcValue, dust := btcutil.Amount(1400), btcutil.Amount(354)
				if isLocal { btcValue, dust = localValue, localDust }
				remainder := btcValue - alloc.BtcAmount
				if remainder <= dust { alloc.BtcAmount = btcValue } else {
					allocs = append(allocs, &tapsend.Allocation{
						Type: tapsend.AllocationTypeNoAssets,
						BtcAmount: remainder,
						InternalKey: msg.BtcInternalKey.Val,
						SortTaprootKeyBytes: txscript.ComputeTaprootKeyNoScript(msg.BtcInternalKey.Val).SerializeCompressed()[1:],
					})
				}
				allocs = append(allocs, alloc)
			}
			tapsend.InPlaceAllocationSort(allocs)
			outputs := []map[string]interface{}{}
			for index, alloc := range allocs {
				outputs = append(outputs, map[string]interface{}{
					"index": index, "type": alloc.Type, "bitcoinValue": fmt.Sprint(int64(alloc.BtcAmount)),
					"internalKey": hex.EncodeToString(alloc.InternalKey.SerializeCompressed()),
					"sortKey": hex.EncodeToString(alloc.SortTaprootKeyBytes),
				})
			}
			rows = append(rows, map[string]interface{}{"localValue":fmt.Sprint(int64(localValue)),"localDust":fmt.Sprint(int64(localDust)),"outputs":outputs})
		}
	}
	encoded, err := json.Marshal(rows)
	if err != nil { t.Fatal(err) }
	fmt.Println("close-vectors:" + string(encoded))
}
