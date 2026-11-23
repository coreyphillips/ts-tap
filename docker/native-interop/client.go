// The regtest client uses the exact RPC definitions pinned with the daemon.
package main

import (
	"context"
	"encoding/hex"
	"flag"
	"fmt"
	"github.com/lightninglabs/taproot-assets/taprpc"
	"github.com/lightninglabs/taproot-assets/taprpc/assetwalletrpc"
	tchrpc "github.com/lightninglabs/taproot-assets/taprpc/tapchannelrpc"
	"github.com/lightninglabs/taproot-assets/taprpc/universerpc"
	"github.com/lightningnetwork/lnd/lnrpc"
	"github.com/lightningnetwork/lnd/lnrpc/routerrpc"
	"github.com/lightningnetwork/lnd/lnrpc/signrpc"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
	"io"
	"os"
	"time"
)

func output(message proto.Message) error {
	data, err := (protojson.MarshalOptions{UseProtoNames: true}).Marshal(message)
	if err != nil {
		return err
	}
	fmt.Println(string(data))
	return nil
}

func run() error {
	// A daemon that checks macaroons, Lightning Terminal for one, is sent
	// the macaroon at this path on every call. None is sent without it.
	macaroonPath := flag.String("macaroon", os.Getenv("NATIVE_INTEROP_MACAROON"),
		"macaroon file sent on every call (default $NATIVE_INTEROP_MACAROON)")
	flag.Parse()
	if flag.NArg() != 1 {
		return fmt.Errorf("expected RPC method")
	}
	method := flag.Arg(0)
	tls, err := credentials.NewClientTLSFromFile("/data/lnd/tls.cert", "localhost")
	if err != nil {
		return err
	}
	conn, err := grpc.NewClient("127.0.0.1:10009", grpc.WithTransportCredentials(tls))
	if err != nil {
		return err
	}
	defer conn.Close()
	data, err := io.ReadAll(io.LimitReader(os.Stdin, 1048576))
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	if *macaroonPath != "" {
		macaroon, err := os.ReadFile(*macaroonPath)
		if err != nil {
			return err
		}
		ctx = metadata.AppendToOutgoingContext(ctx, "macaroon",
			hex.EncodeToString(macaroon))
	}
	client := tchrpc.NewTaprootAssetChannelsClient(conn)
	switch method {
	case "track-payment":
		var request routerrpc.TrackPaymentRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		stream, err := routerrpc.NewRouterClient(conn).TrackPaymentV2(ctx, &request)
		if err != nil {
			return err
		}
		result, err := stream.Recv()
		if err != nil {
			return err
		}
		return output(result)
	case "publish-and-log":
		var request assetwalletrpc.PublishAndLogRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := assetwalletrpc.NewAssetWalletClient(conn).PublishAndLogTransfer(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "list-transfers":
		var request taprpc.ListTransfersRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).ListTransfers(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "send-payment":
		var request routerrpc.SendPaymentRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		stream, err := routerrpc.NewRouterClient(conn).SendPaymentV2(ctx, &request)
		if err != nil {
			return err
		}
		for {
			result, err := stream.Recv()
			if err != nil {
				return err
			}
			if result.Status == lnrpc.Payment_SUCCEEDED || result.Status == lnrpc.Payment_FAILED {
				return output(result)
			}
		}
	case "sign-message":
		var request signrpc.SignMessageReq
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := signrpc.NewSignerClient(conn).SignMessage(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "assets":
		var request taprpc.ListAssetRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).ListAssets(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "send-asset":
		var request taprpc.SendAssetRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).SendAsset(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "new-address":
		var request taprpc.NewAddrRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).NewAddr(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "fund-virtual":
		var request assetwalletrpc.FundVirtualPsbtRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := assetwalletrpc.NewAssetWalletClient(conn).FundVirtualPsbt(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "sign-virtual":
		var request assetwalletrpc.SignVirtualPsbtRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := assetwalletrpc.NewAssetWalletClient(conn).SignVirtualPsbt(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "anchor-virtual":
		var request assetwalletrpc.AnchorVirtualPsbtsRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := assetwalletrpc.NewAssetWalletClient(conn).AnchorVirtualPsbts(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "close-channel":
		var request lnrpc.CloseChannelRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		stream, err := lnrpc.NewLightningClient(conn).CloseChannel(ctx, &request)
		if err != nil {
			return err
		}
		result, err := stream.Recv()
		if err != nil {
			return err
		}
		return output(result)
	case "closed-channels":
		var request lnrpc.ClosedChannelsRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := lnrpc.NewLightningClient(conn).ClosedChannels(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "lookup-invoice":
		var request lnrpc.PaymentHash
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := lnrpc.NewLightningClient(conn).LookupInvoice(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "send-route":
		var request routerrpc.SendToRouteRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := routerrpc.NewRouterClient(conn).SendToRouteV2(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "channels":
		var request lnrpc.ListChannelsRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := lnrpc.NewLightningClient(conn).ListChannels(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "channel-info":
		var request lnrpc.ChanInfoRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := lnrpc.NewLightningClient(conn).GetChanInfo(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "fund":
		var request tchrpc.FundChannelRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := client.FundChannel(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "export-proof":
		var request taprpc.ExportProofRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).ExportProof(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "verify-proof":
		var request taprpc.ProofFile
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).VerifyProof(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "query-proof":
		var request universerpc.UniverseKey
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := universerpc.NewUniverseClient(conn).QueryProof(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "insert-proof":
		var request universerpc.AssetProof
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := universerpc.NewUniverseClient(conn).InsertProof(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "balance":
		var request taprpc.ListBalancesRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := taprpc.NewTaprootAssetsClient(conn).ListBalances(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "invoice":
		var request tchrpc.AddInvoiceRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		result, err := client.AddInvoice(ctx, &request)
		if err != nil {
			return err
		}
		return output(result)
	case "pay":
		var request tchrpc.SendPaymentRequest
		if err := protojson.Unmarshal(data, &request); err != nil {
			return err
		}
		stream, err := client.SendPayment(ctx, &request)
		if err != nil {
			return err
		}
		for {
			result, err := stream.Recv()
			if err == io.EOF {
				return nil
			}
			if err != nil {
				return err
			}
			if err := output(result); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("unknown method %q", method)
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
