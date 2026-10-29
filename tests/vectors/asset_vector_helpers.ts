import {
	AssetErrorCode,
	parseOutPoint,
	type Asset,
	type PrevId,
	type Witness
} from '../../src/asset';
import { TapError } from '../../src/errors';
import { decodeProof } from '../../src/mssmt';
import { parseCompressedPubKey } from '../../src/crypto';

const HEX_COMPRESSED_PUBKEY_LEN = 66;

/* eslint-disable @typescript-eslint/no-explicit-any */

const bytes32 = (s: string): Buffer => {
	const b = Buffer.from(s, 'hex');
	if (b.length !== 32) throw new Error(`expected 32 bytes: ${s}`);
	return b;
};

/** Mirrors Go's TestPrevID.ToPrevID: any empty field means no prev ID. */
export const prevIdFromVector = (v: any): PrevId | undefined => {
	if (!v || !v.out_point || !v.asset_id || !v.script_key) return undefined;
	const scriptKey = Buffer.from(v.script_key, 'hex');
	if (scriptKey.length !== 33) throw new Error('expected 33 bytes');
	return {
		outPoint: parseOutPoint(v.out_point),
		id: bytes32(v.asset_id),
		scriptKey
	};
};

const witnessFromVector = (v: any): Witness => {
	const w: Witness = { txWitness: [] };
	const prevId = prevIdFromVector(v.prev_id);
	if (prevId) w.prevId = prevId;
	for (const item of v.tx_witness ?? [])
		w.txWitness.push(Buffer.from(item, 'hex'));
	if (v.split_commitment) {
		w.splitCommitment = {
			proof: decodeProof(Buffer.from(v.split_commitment.proof, 'hex')),
			rootAsset: assetFromVector(v.split_commitment.root_asset)
		};
	}
	return w;
};

/**
 * Converts Go's TestAsset JSON into an asset, raising the same validation
 * failures as Go's TestAsset.ToAsset, in the same order, as coded errors.
 */
export const assetFromVector = (v: any): Asset => {
	if (!v.genesis_first_prev_out || !v.genesis_meta_hash) {
		throw new TapError(AssetErrorCode.MissingGenesisFields);
	}
	if (!v.script_key) throw new TapError(AssetErrorCode.MissingScriptKey);
	if (v.script_key.length !== HEX_COMPRESSED_PUBKEY_LEN) {
		throw new TapError(AssetErrorCode.InvalidScriptKeyLength);
	}
	if (v.group_key) {
		if (!v.group_key.group_key)
			throw new TapError(AssetErrorCode.MissingGroupKey);
		if (v.group_key.group_key.length !== HEX_COMPRESSED_PUBKEY_LEN) {
			throw new TapError(AssetErrorCode.InvalidGroupKeyLength);
		}
	}
	const unknown = Object.entries(v.unknown_odd_types ?? {})
		.map(([t, b64]) => ({
			type: BigInt(t),
			value: Buffer.from(b64 as string, 'base64')
		}))
		.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
	const a: Asset = {
		version: v.version ?? 0,
		genesis: {
			firstPrevOut: parseOutPoint(v.genesis_first_prev_out),
			tag: v.genesis_tag ?? '',
			metaHash: bytes32(v.genesis_meta_hash),
			outputIndex: v.genesis_output_index ?? 0,
			type: v.genesis_type ?? 0
		},
		amount: BigInt(v.amount ?? 0),
		lockTime: BigInt(v.lock_time ?? 0),
		relativeLockTime: BigInt(v.relative_lock_time ?? 0),
		prevWitnesses: (v.prev_witnesses ?? []).map(witnessFromVector),
		scriptVersion: v.script_version ?? 0,
		scriptKey: parseCompressedPubKey(
			Buffer.from(v.script_key, 'hex'),
			'script key'
		),
		unknownOddTypes: unknown
	};
	if (v.split_commitment_root) {
		a.splitCommitmentRoot = {
			hash: bytes32(v.split_commitment_root.hash),
			sum: BigInt(v.split_commitment_root.sum)
		};
	}
	if (v.group_key) {
		a.groupKey = {
			groupPubKey: parseCompressedPubKey(
				Buffer.from(v.group_key.group_key, 'hex'),
				'group key'
			)
		};
	}
	return a;
};
