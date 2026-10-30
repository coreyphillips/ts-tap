package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/lightninglabs/taproot-assets/proof"
)

func main() {
	for n := 0; n <= 12; n++ {
		leaves := make([]txscript.TapLeaf, n)
		for i := range leaves {
			leaves[i] = txscript.NewBaseTapLeaf([]byte{0x51, byte(i + 1)})
		}
		p, err := proof.CreateTapscriptProof(leaves)
		if err != nil {
			panic(err)
		}
		var encoded bytes.Buffer
		if err := p.Encode(&encoded); err != nil {
			panic(err)
		}
		row := map[string]interface{}{"count": n, "encoded": hex.EncodeToString(encoded.Bytes())}
		b, _ := json.Marshal(row)
		fmt.Println(string(b))
	}
}
