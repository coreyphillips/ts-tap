import type { Asset } from '../asset';
import type { TlvRecord } from '../encoding';
import type { Proof } from '../proof';
import type { VPacket } from '../tappsbt';

export const CHANNEL_MESSAGE_UPSTREAM_COMMIT =
	'0ab6c01c0885b7ffb850efd142b17a1eabe39439';
export const ChannelMessageType = {
	TxAssetInputProof: 53140,
	TxAssetOutputProof: 53141,
	AssetFundingCreated: 53142,
	AssetFundingAck: 53143
} as const;
export const ChannelRecordType = {
	HtlcAmounts: 65536n,
	HtlcSigs: 65537n,
	HtlcRfqId: 65538n,
	BtcKeyShutdown: 65539n,
	AssetKeyShutdown: 65540n,
	ScriptKeysShutdown: 65541n,
	ProofDeliveryAddrShutdown: 65542n
} as const;
export const MAX_CHANNEL_OUTPUTS = 2048;
export const MAX_CHANNEL_HTLCS = 966;
export const MAX_CHANNEL_RECORD_SIZE = 65535;
export const MAX_CHANNEL_WIRE_PAYLOAD = 65533;
export const MAX_CHANNEL_PROOF_SIZE = 128 * 1024 * 1024;
export const MAX_CHANNEL_VPACKETS = 1000;

export interface ExtensibleRecord {
	unknownRecords?: TlvRecord[];
}
export interface ProofChunk extends ExtensibleRecord {
	digest: Buffer;
	chunk: Buffer;
	last: boolean;
}
export interface TxAssetInputProof extends ExtensibleRecord {
	pendingChannelId: Buffer;
	assetId: Buffer;
	amount: bigint;
	proofChunk: ProofChunk;
}
export interface TxAssetOutputProof extends ExtensibleRecord {
	pendingChannelId: Buffer;
	asset: Asset;
	last: boolean;
}
export interface AssetFundingCreated extends ExtensibleRecord {
	pendingChannelId: Buffer;
	fundingOutputs: AssetOutput[];
}
export interface AssetFundingAck extends ExtensibleRecord {
	pendingChannelId: Buffer;
	accept: boolean;
}
export type FundingMessage =
	| {
			type: typeof ChannelMessageType.TxAssetInputProof;
			message: TxAssetInputProof;
	  }
	| {
			type: typeof ChannelMessageType.TxAssetOutputProof;
			message: TxAssetOutputProof;
	  }
	| {
			type: typeof ChannelMessageType.AssetFundingCreated;
			message: AssetFundingCreated;
	  }
	| {
			type: typeof ChannelMessageType.AssetFundingAck;
			message: AssetFundingAck;
	  };
export interface AssetOutput extends ExtensibleRecord {
	assetId: Buffer;
	amount: bigint;
	proof: Proof;
}
export interface OpenChannel extends ExtensibleRecord {
	fundedAssets: AssetOutput[];
	decimalDisplay: number;
	groupKey?: Buffer;
}
export interface TapLeaf {
	leafVersion: number;
	script: Buffer;
}
export interface HtlcAuxLeaf extends ExtensibleRecord {
	auxLeaf?: TapLeaf;
	secondLevelLeaf?: TapLeaf;
}
export interface AuxLeaves extends ExtensibleRecord {
	localAuxLeaf?: TapLeaf;
	remoteAuxLeaf?: TapLeaf;
	outgoingHtlcLeaves: Map<bigint, HtlcAuxLeaf>;
	incomingHtlcLeaves: Map<bigint, HtlcAuxLeaf>;
}
export interface Commitment extends ExtensibleRecord {
	localAssets: AssetOutput[];
	remoteAssets: AssetOutput[];
	outgoingHtlcAssets: Map<bigint, AssetOutput[]>;
	incomingHtlcAssets: Map<bigint, AssetOutput[]>;
	auxLeaves: AuxLeaves;
	/** Absent legacy flags stay absent on re-encode. */
	stxo?: boolean;
	spender?: boolean;
}
export interface AssetSig extends ExtensibleRecord {
	assetId: Buffer;
	signature: Buffer;
	sigHashType: number;
}
export interface CommitSig extends ExtensibleRecord {
	htlcPartialSigs: AssetSig[][];
}
export interface AuxShutdownMsg extends ExtensibleRecord {
	btcInternalKey: Buffer;
	assetInternalKey: Buffer;
	/** Lowercase hex asset IDs mapped to compressed script public keys. */
	scriptKeys: Map<string, Buffer>;
	/** Raw URI bytes, preserving the protocol representation. */
	proofDeliveryAddress?: Buffer;
}
export interface TapscriptSigDesc extends ExtensibleRecord {
	tapTweak: Buffer;
	controlBlock: Buffer;
}
export interface ContractResolution extends ExtensibleRecord {
	firstLevelSweepPackets: VPacket[];
	secondLevelSweepPackets?: VPacket[];
	secondLevelSigDesc?: TapscriptSigDesc;
	stxoLeaves?: boolean;
	spenderLeaves?: boolean;
}
