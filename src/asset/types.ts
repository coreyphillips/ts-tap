import type { TlvRecord } from '../encoding';
import type { Proof } from '../mssmt';
import type { TweakedScriptKey } from './script-key';

/** Asset serialization version. V1 leaves the witness out of commitments. */
export const AssetVersion = {
	V0: 0,
	V1: 1
} as const;

/** Asset type: fungible or a one-of-one collectible. */
export const AssetType = {
	Normal: 0,
	Collectible: 1
} as const;

/** The only script version defined so far. */
export const ScriptVersionV0 = 0;

/** Maximum byte length of an asset tag. */
export const MAX_ASSET_NAME_LENGTH = 64;

/** Asset leaf TLV types. */
export const AssetLeafType = {
	Version: 0n,
	Genesis: 2n,
	Type: 4n,
	Amount: 6n,
	LockTime: 7n,
	RelativeLockTime: 9n,
	PrevWitness: 11n,
	SplitCommitmentRoot: 13n,
	ScriptVersion: 14n,
	ScriptKey: 16n,
	GroupKey: 17n
} as const;

/** Asset witness TLV types. */
export const WitnessTlvType = {
	PrevId: 1n,
	TxWitness: 3n,
	SplitCommitment: 5n
} as const;

/**
 * A Bitcoin outpoint. `hash` is in wire (internal) byte order, the reverse of
 * the txid as usually displayed.
 */
export interface OutPoint {
	hash: Buffer;
	index: number;
}

export interface Genesis {
	firstPrevOut: OutPoint;
	tag: string;
	/** 32 bytes. */
	metaHash: Buffer;
	outputIndex: number;
	/** See {@link AssetType}. */
	type: number;
}

/** Reference to the asset input an asset witness spends. */
export interface PrevId {
	outPoint: OutPoint;
	/** 32-byte asset ID. */
	id: Buffer;
	/** 33-byte serialized script key. All zeroes is allowed. */
	scriptKey: Buffer;
}

/** Root of a split commitment tree: an MS-SMT node's hash and sum. */
export interface SplitCommitmentRoot {
	hash: Buffer;
	sum: bigint;
}

export interface SplitCommitment {
	proof: Proof;
	rootAsset: Asset;
}

export interface Witness {
	prevId?: PrevId;
	/** Witness stack elements; empty when there is none. */
	txWitness: Buffer[];
	splitCommitment?: SplitCommitment;
}

export interface GroupKey {
	/** 33-byte compressed tweaked group key. */
	groupPubKey: Buffer;
	/*
	 * How the group key was derived, when known, as on Go's GroupKey. None of
	 * it is encoded; the group witness stays in the genesis prevWitnesses.
	 */
	/** Group key reveal version, 0 or 1. */
	version?: number;
	/** 33-byte key the reveal tweaks into the group key. */
	rawKey?: Buffer;
	/** Empty or 32 bytes. */
	tapscriptRoot?: Buffer;
	/** 32-byte root of a V1 group's custom script subtree. */
	customSubtreeRoot?: Buffer;
}

export interface Asset {
	/** See {@link AssetVersion}. Unknown versions are carried through. */
	version: number;
	genesis: Genesis;
	amount: bigint;
	lockTime: bigint;
	relativeLockTime: bigint;
	prevWitnesses: Witness[];
	splitCommitmentRoot?: SplitCommitmentRoot;
	scriptVersion: number;
	/** 33-byte compressed script key. */
	scriptKey: Buffer;
	/** The script key's derivation, when known. Never encoded. */
	tweakedScriptKey?: TweakedScriptKey;
	groupKey?: GroupKey;
	/** Unknown odd TLV records, in type order, kept for re-encoding. */
	unknownOddTypes: TlvRecord[];
}

/** Whether the witness stack is encoded (normal) or left out (segwit). */
export const EncodeType = {
	Normal: 0,
	Segwit: 1
} as const;

export type EncodeType = (typeof EncodeType)[keyof typeof EncodeType];
