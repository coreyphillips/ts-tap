import {
	decodeTapscriptPreimage,
	tapscriptPreimageTapHash
} from '../../src/commitment';
import { parseCompressedPubKey, parseXOnlyPubKey } from '../../src/crypto';
import { TapError } from '../../src/errors';
import {
	checkChainParamsHrp,
	keyDescFromBip32Derivation,
	TappsbtErrorCode,
	type Anchor,
	type Bip32Derivation,
	type TaprootBip32Derivation,
	type VInput,
	type VOutput,
	type VPacket
} from '../../src/tappsbt';
import { toAddress } from './address_vector';
import { assetFromVector, prevIdFromVector } from './asset_vector_helpers';
import { proofFromVector } from './proof_vector_helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const hexBytes = (s: string | undefined | null): Buffer =>
	Buffer.from(s ?? '', 'hex');

// Go's test.ParsePubKey: an empty string is no key.
const optPubKey = (s: string | undefined | null): Buffer | undefined =>
	s ? parseCompressedPubKey(hexBytes(s)) : undefined;

const bip32FromVector = (v: any): Bip32Derivation => ({
	pubKey: hexBytes(v.pub_key),
	masterKeyFingerprint: v.fingerprint,
	bip32Path: v.bip32_path
});

// Go's ToTrBip32Derivation pre-sizes LeafHashes and then appends, so a vector
// with leaf hashes would gain empty ones in front. No vector has any.
const trBip32FromVector = (v: any): TaprootBip32Derivation => ({
	xOnlyPubKey: hexBytes(v.pub_key),
	leafHashes: (v.leaf_hashes ?? []).map(hexBytes),
	masterKeyFingerprint: v.fingerprint,
	bip32Path: v.bip32_path
});

const anchorFromVector = (v: any): Anchor => {
	const a: Anchor = {
		value: BigInt(v.value),
		pkScript: hexBytes(v.pk_script),
		sigHashType: v.sig_hash_type,
		merkleRoot: hexBytes(v.merkle_root),
		tapscriptSibling: hexBytes(v.tapscript_sibling),
		bip32Derivation: (v.bip32_derivation ?? []).map(bip32FromVector),
		trBip32Derivation: (v.tr_bip32_derivation ?? []).map(trBip32FromVector)
	};
	const internalKey = optPubKey(v.internal_key);
	if (internalKey) a.internalKey = internalKey;
	return a;
};

/** Mirrors Go's TestVInput.ToVInput. */
export const vInputFromVector = (v: any): VInput => {
	const prevId = prevIdFromVector(v.prev_id);
	if (!prevId) throw new Error('vector input has no prev id');
	const vi: VInput = {
		sighashType: 0,
		bip32Derivation: (v.bip32_derivation ?? []).map(bip32FromVector),
		taprootBip32Derivation: (v.tr_bip32_derivation ?? []).map(
			trBip32FromVector
		),
		taprootInternalKey: hexBytes(v.tr_internal_key),
		taprootMerkleRoot: hexBytes(v.tr_merkle_root),
		prevId,
		anchor: anchorFromVector(v.anchor)
	};
	if (v.asset) vi.asset = assetFromVector(v.asset);
	if (v.proof) vi.proof = proofFromVector(v.proof);
	// Decoding attaches the input derivation to the asset, as Go's
	// deserializeScriptKey does.
	if (vi.asset && vi.taprootInternalKey.length > 0 && vi.bip32Derivation[0]) {
		vi.asset.tweakedScriptKey = {
			rawKey: keyDescFromBip32Derivation(vi.bip32Derivation[0]),
			tweak: vi.taprootMerkleRoot
		};
	}
	return vi;
};

const HEX_TAPROOT_PK_SCRIPT_LEN = 68;

/** Mirrors Go's TestVOutput.ToVOutput. */
export const vOutputFromVector = (v: any): VOutput => {
	if (!v.pk_script) {
		throw new TapError(
			TappsbtErrorCode.InvalidOutputScript,
			'missing output pk script'
		);
	}
	if (v.pk_script.length !== HEX_TAPROOT_PK_SCRIPT_LEN) {
		throw new TapError(
			TappsbtErrorCode.InvalidOutputScript,
			'invalid output pk script length'
		);
	}
	const xOnly = parseXOnlyPubKey(hexBytes(v.pk_script.slice(4)));
	const o: VOutput = {
		amount: BigInt(v.amount),
		type: v.type,
		interactive: v.interactive,
		assetVersion: v.asset_version,
		anchorOutputIndex: v.anchor_output_index,
		anchorOutputBip32Derivation: (v.anchor_output_bip32_derivation ?? []).map(
			bip32FromVector
		),
		anchorOutputTaprootBip32Derivation: (
			v.anchor_output_tr_bip32_derivation ?? []
		).map(trBip32FromVector),
		scriptKey: { pubKey: Buffer.concat([Buffer.from([0x02]), xOnly]) },
		relativeLockTime: BigInt(v.relative_lock_time),
		lockTime: BigInt(v.lock_time),
		altLeaves: (v.alt_leaves ?? []).map(assetFromVector)
	};
	const internalKey = optPubKey(v.anchor_output_internal_key);
	if (internalKey) o.anchorOutputInternalKey = internalKey;
	if (v.anchor_output_tapscript_sibling) {
		const sibling = decodeTapscriptPreimage(
			hexBytes(v.anchor_output_tapscript_sibling)
		);
		tapscriptPreimageTapHash(sibling);
		o.anchorOutputTapscriptSibling = sibling;
	}
	if (v.asset) o.asset = assetFromVector(v.asset);
	if (v.split_asset) o.splitAsset = assetFromVector(v.split_asset);
	if (v.proof_delivery_address) {
		o.proofDeliveryAddress = v.proof_delivery_address;
	}
	if (v.proof_suffix) o.proofSuffix = proofFromVector(v.proof_suffix);
	if ((v.bip32_derivation ?? []).length > 0 && v.tr_internal_key) {
		o.scriptKey.tweakedScriptKey = {
			rawKey: keyDescFromBip32Derivation(
				bip32FromVector(v.bip32_derivation[0])
			),
			tweak: hexBytes(v.tr_merkle_root)
		};
	}
	// Decoding attaches the output derivation to the asset with the same key.
	if (
		o.asset?.scriptKey.subarray(1).equals(xOnly) &&
		o.scriptKey.tweakedScriptKey
	)
		o.asset.tweakedScriptKey = o.scriptKey.tweakedScriptKey;
	if (v.address) o.address = toAddress(v.address);
	return o;
};

/**
 * Mirrors Go's TestVPacket.ToVPacket, which checks the chain params HRP
 * before anything else.
 */
export const vPacketFromVector = (v: any): VPacket => {
	const hrp: string = v.chain_params_hrp ?? '';
	if (hrp === '') throw new TapError(TappsbtErrorCode.MissingHrp);
	return {
		version: v.version ?? 0,
		chainParamsHrp: checkChainParamsHrp(hrp),
		inputs: (v.inputs ?? []).map(vInputFromVector),
		outputs: (v.outputs ?? []).map(vOutputFromVector)
	};
};
