// Prints tests/fixtures/tapchannelmsg/records-go.json: the channel records
// and funding messages as tapd's Go code encodes them at the pin in go.mod.
// Run by `npm run fixtures:channel`, which sets TS_TAP_TESTDATA to this
// repository's tests/testdata directory.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/txscript/v2"
	"github.com/lightninglabs/taproot-assets/asset"
	"github.com/lightninglabs/taproot-assets/proof"
	cmsg "github.com/lightninglabs/taproot-assets/tapchannelmsg"
	"github.com/lightninglabs/taproot-assets/tappsbt"
	fn "github.com/lightningnetwork/lnd/fn/v2"
	"github.com/lightningnetwork/lnd/funding"
	"github.com/lightningnetwork/lnd/input"
	"github.com/lightningnetwork/lnd/lnwallet"
	"github.com/lightningnetwork/lnd/lnwire"
)

type encoder interface{ Encode(io.Writer) error }
type row struct {
	Name string `json:"name"`
	Hex  string `json:"hex"`
}

func main() {
	load := func(name string) []byte {
		text, err := os.ReadFile(filepath.Join(os.Getenv("TS_TAP_TESTDATA"), name))
		if err != nil {
			panic(err)
		}
		data, err := hex.DecodeString(strings.TrimSpace(string(text)))
		if err != nil {
			panic(err)
		}
		return data
	}
	p, err := proof.Decode(load("proof.hex"))
	if err != nil {
		panic(err)
	}
	pkt, err := tappsbt.NewFromRawBytes(bytes.NewReader(load("packet.hex")), false)
	if err != nil {
		panic(err)
	}
	_, key := btcec.PrivKeyFromBytes([]byte{1})
	var pid funding.PendingChanID
	copy(pid[:], bytes.Repeat([]byte{0x33}, 32))
	var id asset.ID
	copy(id[:], bytes.Repeat([]byte{0x11}, 32))
	out := cmsg.NewAssetOutput(id, 9007199254740993, *p)
	leaf := txscript.NewBaseTapLeaf([]byte{0x51, 0x52, 0x53})
	largeLeaf := txscript.NewBaseTapLeaf(bytes.Repeat([]byte{0x51}, 300))
	htlcLeaf := input.HtlcAuxLeaf{AuxTapLeaf: fn.Some(leaf), SecondLevelLeaf: fn.Some(largeLeaf)}
	leafMap := input.HtlcAuxLeaves{9007199254740993: htlcLeaf}
	leaves := lnwallet.CommitAuxLeaves{LocalAuxLeaf: fn.Some(leaf), RemoteAuxLeaf: fn.Some(largeLeaf), OutgoingHtlcLeaves: leafMap, IncomingHtlcLeaves: leafMap}
	aux := cmsg.NewAuxLeaves(leaves.LocalAuxLeaf, leaves.RemoteAuxLeaf, leafMap, leafMap)
	sig, err := lnwire.NewSigFromSchnorrRawSignature(bytes.Repeat([]byte{0x44}, 64))
	if err != nil {
		panic(err)
	}
	assetSig := cmsg.NewAssetSig(id, sig, txscript.SigHashAll)
	desc := cmsg.NewTapscriptSigDesc(bytes.Repeat([]byte{0x55}, 32), bytes.Repeat([]byte{0x66}, 33))
	resolution := cmsg.NewContractResolution([]*tappsbt.VPacket{pkt, pkt}, []*tappsbt.VPacket{pkt}, fn.Some(desc), true, true)
	address, err := url.Parse("universerpc://127.0.0.1:10029")
	if err != nil {
		panic(err)
	}
	proofBytes, err := p.Bytes()
	if err != nil {
		panic(err)
	}
	chunk := cmsg.NewProofChunk(sha256.Sum256(proofBytes), proofBytes, true)
	rows := []row{}
	add := func(name string, v encoder) {
		var b bytes.Buffer
		if err := v.Encode(&b); err != nil {
			panic(err)
		}
		rows = append(rows, row{name, hex.EncodeToString(b.Bytes())})
	}
	add("proof-chunk", &chunk)
	add("asset-output", out)
	add("asset-output-list", &cmsg.AssetOutputListRecord{Outputs: []*cmsg.AssetOutput{out}})
	add("open-channel", cmsg.NewOpenChannel([]*cmsg.AssetOutput{out}, 8, key))
	add("tap-leaf", &cmsg.TapLeafRecord{Leaf: largeLeaf})
	htlc := cmsg.NewHtlcAuxLeaf(htlcLeaf)
	add("htlc-aux-leaf", &htlc)
	mapped := cmsg.NewHtlcAuxLeafMapRecord(leafMap)
	add("htlc-aux-map", &mapped)
	add("aux-leaves", &aux)
	add("commitment", cmsg.NewCommitment([]*cmsg.AssetOutput{out}, nil, map[input.HtlcIndex][]*cmsg.AssetOutput{9007199254740993: {out}}, nil, leaves, true, true))
	add("asset-signature", assetSig)
	add("asset-signature-list", &cmsg.AssetSigListRecord{Sigs: []*cmsg.AssetSig{assetSig}})
	add("commit-signature", cmsg.NewCommitSig([][]*cmsg.AssetSig{{assetSig}, {assetSig}}))
	add("shutdown", cmsg.NewAuxShutdownMsg(key, key, cmsg.ScriptKeyMap{id: *key}, address))
	add("tapscript-sig-desc", &desc)
	add("contract-resolution", &resolution)
	wireMessages := []struct {
		name    string
		message lnwire.Message
	}{
		{"tx-asset-input-proof", cmsg.NewTxAssetInputProof(pid, id, 9007199254740993, chunk)},
		{"tx-asset-output-proof", cmsg.NewTxAssetOutputProof(pid, p.Asset, true)},
		{"asset-funding-created", cmsg.NewAssetFundingCreated(pid, []*cmsg.AssetOutput{out})},
		{"asset-funding-ack", cmsg.NewAssetFundingAck(pid, true)},
	}
	for _, value := range wireMessages {
		var b bytes.Buffer
		if err := value.message.Encode(&b, 0); err != nil {
			panic(err)
		}
		rows = append(rows, row{value.name, hex.EncodeToString(b.Bytes())})
	}
	if err := json.NewEncoder(os.Stdout).Encode(rows); err != nil {
		panic(err)
	}
}
