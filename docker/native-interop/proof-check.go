// Offline proof root checks against the exact pinned upstream implementation.
package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/lightninglabs/taproot-assets/proof"
)

func main() {
	raw, err := io.ReadAll(io.LimitReader(os.Stdin, 2*1024*1024))
	if err != nil {
		panic(err)
	}
	encoded, err := hex.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil {
		panic(err)
	}
	var candidate proof.Proof
	if err := candidate.Decode(bytes.NewReader(encoded)); err != nil {
		panic(err)
	}
	_, err = candidate.VerifyProofs()
	result := map[string]any{"valid": err == nil}
	if err != nil {
		result["error"] = err.Error()
	}
	output, err := json.Marshal(result)
	if err != nil {
		panic(err)
	}
	fmt.Println(string(output))
}
