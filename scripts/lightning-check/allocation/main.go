// Prints tests/fixtures/channel-allocation-go.json: the final output script
// and auxiliary leaf of a channel allocation as tapd's tapsend computes them
// at the pin in go.mod, for each commitment version and zero to five
// Bitcoin-only leaves. Run by `npm run fixtures:lightning`.
package main

import (
	"encoding/hex"
	"encoding/json"
	"os"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/lightninglabs/taproot-assets/commitment"
	"github.com/lightninglabs/taproot-assets/mssmt"
	"github.com/lightninglabs/taproot-assets/tapsend"
)

func main() {
	keyBytes, _ := hex.DecodeString("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")
	key, err := btcec.ParsePubKey(keyBytes)
	if err != nil {
		panic(err)
	}
	var hash mssmt.NodeHash
	for i := range hash {
		hash[i] = byte(i)
	}
	rows := []map[string]interface{}{}
	for version := 0; version <= 2; version++ {
		root := mssmt.NewComputedBranch(hash, 100)
		c, err := commitment.NewTapCommitmentWithRoot(commitment.TapCommitmentVersion(version), root)
		if err != nil {
			panic(err)
		}
		for _, count := range []int{0, 1, 2, 3, 5} {
			leaves := make([]txscript.TapLeaf, count)
			for i := range leaves {
				leaves[i] = txscript.NewBaseTapLeaf([]byte{0x51, byte(i + 1)})
			}
			a := tapsend.Allocation{
				Type:             tapsend.CommitAllocationHtlcIncoming,
				InternalKey:      key,
				OutputCommitment: c,
				NonAssetLeaves:   leaves,
				BtcAmount:        1000,
				SortCLTV:         500,
				HtlcIndex:        9007199254740993,
			}
			script, err := a.FinalPkScript()
			if err != nil {
				panic(err)
			}
			leaf, err := a.AuxLeaf()
			if err != nil {
				panic(err)
			}
			matches, err := a.MatchesOutput(script, 1000, 500, 9007199254740993)
			if err != nil || !matches {
				panic("output did not match")
			}
			rows = append(rows, map[string]interface{}{
				"version":        version,
				"leafCount":      count,
				"pkScript":       hex.EncodeToString(script),
				"auxLeafScript":  hex.EncodeToString(leaf.Script),
				"auxLeafVersion": leaf.LeafVersion,
			})
		}
	}
	anchor := tapsend.Allocation{
		Type:                tapsend.AllocationTypeNoAssets,
		SortTaprootKeyBytes: schnorr.SerializePubKey(key),
	}
	anchorScript, err := anchor.FinalPkScript()
	if err != nil {
		panic(err)
	}
	result := map[string]interface{}{
		"tapdCommit":       "0ab6c01c0885b7ffb850efd142b17a1eabe39439",
		"internalKey":      hex.EncodeToString(keyBytes),
		"rootHash":         hex.EncodeToString(hash[:]),
		"rootSum":          "100",
		"noAssetsPkScript": hex.EncodeToString(anchorScript),
		"cases":            rows,
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(result); err != nil {
		panic(err)
	}
}
