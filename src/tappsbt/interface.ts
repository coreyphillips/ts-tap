import { TapHrp, type TapAddress } from '../address';
import type {
	RawKeyDescriptor,
	ScriptKey,
	TweakedScriptKey
} from '../asset/script-key';
import type { Asset, PrevId } from '../asset/types';
import type { TapscriptPreimage } from '../commitment/tapscript';
import { parseCompressedPubKey } from '../crypto/keys';
import { TapError } from '../errors';
import type { Proof } from '../proof/proof';
import { TappsbtErrorCode } from './errors';

// Taproot Assets custom PSBT key types, tappsbt/interface.go.
export const PsbtKeyTypeGlobal = {
	TapIsVirtualTx: 0x70,
	TapChainParamsHrp: 0x71,
	TapPsbtVersion: 0x72
} as const;

export const PsbtKeyTypeInput = {
	TapPrevId: 0x70,
	TapAnchorValue: 0x71,
	TapAnchorPkScript: 0x72,
	TapAnchorSigHashType: 0x73,
	TapAnchorInternalKey: 0x74,
	TapAnchorMerkleRoot: 0x75,
	TapAnchorOutputBip32Derivation: 0x76,
	TapAnchorOutputTaprootBip32Derivation: 0x77,
	TapAnchorTapscriptSibling: 0x78,
	TapAsset: 0x79,
	TapAssetProof: 0x7a
} as const;

export const PsbtKeyTypeOutput = {
	TapType: 0x70,
	TapIsInteractive: 0x71,
	TapAnchorOutputIndex: 0x72,
	TapAnchorOutputInternalKey: 0x73,
	TapAnchorOutputBip32Derivation: 0x74,
	TapAnchorOutputTaprootBip32Derivation: 0x75,
	TapAsset: 0x76,
	TapSplitAsset: 0x77,
	TapAnchorTapscriptSibling: 0x78,
	TapAssetVersion: 0x79,
	TapProofDeliveryAddress: 0x7a,
	TapAssetProofSuffix: 0x7b,
	TapAssetLockTime: 0x7c,
	TapAssetRelativeLockTime: 0x7d,
	TapAltLeaves: 0x7e,
	TapAddress: 0x7f
} as const;

export const VPacketVersion = {
	/** All inputs and outputs use V0 or V1 tap commitments. */
	V0: 0,
	/** Outputs require V2 tap commitments. */
	V1: 1
} as const;

export const VOutputType = {
	Simple: 0,
	SplitRoot: 1
} as const;

/** BIP 174 BIP 32 derivation, as btcd's psbt.Bip32Derivation. */
export interface Bip32Derivation {
	/** 33-byte compressed key. */
	pubKey: Buffer;
	masterKeyFingerprint: number;
	bip32Path: number[];
}

/** BIP 371 taproot BIP 32 derivation, as btcd's psbt.TaprootBip32Derivation. */
export interface TaprootBip32Derivation {
	/** 32-byte x-only key. */
	xOnlyPubKey: Buffer;
	leafHashes: Buffer[];
	masterKeyFingerprint: number;
	bip32Path: number[];
}

/** lnd's keychain.KeyDescriptor. */
export type KeyDescriptor = RawKeyDescriptor;

export type { TweakedScriptKey };

/** Decoded keys always have even y. */
export type VOutputScriptKey = ScriptKey;

/** The BTC level output an input asset is anchored in. */
export interface Anchor {
	value: bigint;
	pkScript: Buffer;
	sigHashType: number;
	/** 33-byte compressed key. */
	internalKey?: Buffer;
	merkleRoot: Buffer;
	tapscriptSibling: Buffer;
	bip32Derivation: Bip32Derivation[];
	trBip32Derivation: TaprootBip32Derivation[];
}

/** An anchor with every field empty, as Go's zero tappsbt.Anchor. */
export const emptyAnchor = (): Anchor => ({
	value: 0n,
	pkScript: Buffer.alloc(0),
	sigHashType: 0,
	merkleRoot: Buffer.alloc(0),
	tapscriptSibling: Buffer.alloc(0),
	bip32Derivation: [],
	trBip32Derivation: []
});

/**
 * A virtual input. The first five fields are the standard PSBT input fields
 * Go's VInput carries in its embedded psbt.PInput.
 */
/**
 * A standard BIP 174 input field a virtual input carries without using it,
 * such as a witness UTXO or a leaf script. Go keeps these in its embedded
 * psbt.PInput and re-encodes them.
 */
export interface PsbtInputField {
	type: number;
	/** Key bytes after the type byte; empty for a keyless field. */
	keyData: Buffer;
	value: Buffer;
}

export interface VInput {
	sighashType: number;
	bip32Derivation: Bip32Derivation[];
	taprootBip32Derivation: TaprootBip32Derivation[];
	taprootInternalKey: Buffer;
	taprootMerkleRoot: Buffer;
	prevId: PrevId;
	anchor: Anchor;
	asset?: Asset;
	proof?: Proof;
	/** Standard fields the fields above do not model, in no particular order. */
	psbtFields?: PsbtInputField[];
}

export interface VOutput {
	amount: bigint;
	assetVersion: number;
	/** See {@link VOutputType}. */
	type: number;
	interactive: boolean;
	anchorOutputIndex: number;
	/** 33-byte compressed key. */
	anchorOutputInternalKey?: Buffer;
	anchorOutputBip32Derivation: Bip32Derivation[];
	anchorOutputTaprootBip32Derivation: TaprootBip32Derivation[];
	anchorOutputTapscriptSibling?: TapscriptPreimage;
	asset?: Asset;
	splitAsset?: Asset;
	scriptKey: VOutputScriptKey;
	relativeLockTime: bigint;
	lockTime: bigint;
	/** Kept verbatim; Go checks it with url.ParseRequestURI. */
	proofDeliveryAddress?: string;
	proofSuffix?: Proof;
	altLeaves: Asset[];
	address?: TapAddress;
}

export interface VPacket {
	inputs: VInput[];
	outputs: VOutput[];
	/** Taproot Asset HRP of the chain params, e.g. `tapbc`. */
	chainParamsHrp: string;
	/** See {@link VPacketVersion}. */
	version: number;
}

// HD coin types of Go's address.ChainParams, by HRP. The testnets and regtest
// share coin type 1.
const HD_COIN_TYPE: Record<string, number> = {
	[TapHrp.mainnet]: 0,
	[TapHrp.testnet3]: 1,
	[TapHrp.regtest]: 1,
	[TapHrp.simnet]: 115
};

/**
 * Checks a chain params HRP as Go's address.Net does: an exact match, so
 * upper case HRPs are rejected.
 */
export const checkChainParamsHrp = (hrp: string): string => {
	if (hrp === '') throw new TapError(TappsbtErrorCode.MissingHrp);
	if (!Object.prototype.hasOwnProperty.call(HD_COIN_TYPE, hrp)) {
		throw new TapError(TappsbtErrorCode.InvalidHrp, hrp);
	}
	return hrp;
};

export const hdCoinType = (hrp: string): number =>
	HD_COIN_TYPE[checkChainParamsHrp(hrp)];

/** keychain.BIP0043Purpose. */
export const BIP0043_PURPOSE = 1017;
const HARDENED = 0x80000000;

/** Go's Bip32DerivationFromKeyDesc. */
export const bip32DerivationFromKeyDesc = (
	keyDesc: KeyDescriptor,
	coinType: number
): [Bip32Derivation, TaprootBip32Derivation] => {
	const path = [
		BIP0043_PURPOSE + HARDENED,
		(coinType + HARDENED) >>> 0,
		(keyDesc.family + HARDENED) >>> 0,
		0,
		keyDesc.index
	];
	return [
		{ pubKey: keyDesc.pubKey, masterKeyFingerprint: 0, bip32Path: path },
		{
			xOnlyPubKey: keyDesc.pubKey.subarray(1),
			leafHashes: [],
			masterKeyFingerprint: 0,
			bip32Path: [...path]
		}
	];
};

/** Go's KeyDescFromBip32Derivation: m/1017'/coin_type'/family'/0/index. */
export const keyDescFromBip32Derivation = (
	d: Bip32Derivation
): KeyDescriptor => {
	const pubKey = parseCompressedPubKey(d.pubKey, 'bip32 derivation key');
	const path = d.bip32Path;
	if (path.length !== 5) {
		throw new TapError(
			TappsbtErrorCode.InvalidDerivation,
			`invalid bip32 derivation path length: ${path.length}`
		);
	}
	if (path[0] !== BIP0043_PURPOSE + HARDENED) {
		throw new TapError(TappsbtErrorCode.InvalidDerivation, 'invalid purpose');
	}
	if (path[2] < HARDENED) {
		throw new TapError(
			TappsbtErrorCode.InvalidDerivation,
			'key family must be hardened'
		);
	}
	return { pubKey, family: path[2] - HARDENED, index: path[4] };
};
