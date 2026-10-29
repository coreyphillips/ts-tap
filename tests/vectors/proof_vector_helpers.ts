import { parseOutPoint, type Genesis } from '../../src/asset';
import type { TlvRecord } from '../../src/encoding';
import { parseCompressedPubKey } from '../../src/crypto';
import { decodeProof as decodeMssmtProof } from '../../src/mssmt';
import {
	decodeTapscriptPreimage,
	type TapscriptPreimage
} from '../../src/commitment/tapscript';
import type { CommitmentProof } from '../../src/commitment/proof';
import type { GroupKeyReveal } from '../../src/asset/group-key';
import { decodeTx, type BlockHeader } from '../../src/proof/tx';
import type { TxMerkleProof } from '../../src/proof/merkle';
import type { MetaReveal } from '../../src/proof/meta';
import type {
	TaprootCommitmentProof,
	TaprootProof,
	TapscriptProof
} from '../../src/proof/taproot';
import { decodeFile } from '../../src/proof/file';
import type { Proof } from '../../src/proof/proof';
import { assetFromVector } from './asset_vector_helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const hexBytes = (s: string): Buffer => Buffer.from(s, 'hex');

/** Go's chainhash string form is byte reversed. */
const chainHash = (s: string): Buffer => {
	const b = hexBytes(s);
	if (b.length !== 32) throw new Error(`expected 32 bytes: ${s}`);
	return b.reverse();
};

/** tlv.TypeMap marshals as an object of base64 values keyed by type. */
const unknownOddTypes = (m: any): TlvRecord[] =>
	Object.entries(m ?? {})
		.map(([t, b64]) => ({
			type: BigInt(t),
			value: Buffer.from(b64 as string, 'base64')
		}))
		.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));

/** Go's commitment.ParseTapscriptSibling: empty means none. */
const tapscriptSibling = (
	s: string | undefined
): TapscriptPreimage | undefined =>
	s ? decodeTapscriptPreimage(hexBytes(s)) : undefined;

const blockHeaderFromVector = (v: any): BlockHeader => ({
	version: v.version,
	prevBlock: chainHash(v.prev_block),
	merkleRoot: chainHash(v.merkle_root),
	timestamp: v.timestamp,
	bits: v.bits,
	nonce: v.nonce
});

const txMerkleProofFromVector = (v: any): TxMerkleProof => ({
	nodes: (v.nodes ?? []).map(chainHash),
	bits: v.bits ?? []
});

/** Mirrors Go's commitment.TestProof.ToProof. */
export const commitmentProofFromVector = (v: any): CommitmentProof => {
	const p: CommitmentProof = {
		taprootAssetProof: {
			version: v.taproot_asset_proof.version,
			proof: decodeMssmtProof(hexBytes(v.taproot_asset_proof.proof)),
			unknownOddTypes: unknownOddTypes(v.taproot_asset_proof.unknown_odd_types)
		},
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	if (v.asset_proof) {
		p.assetProof = {
			version: v.asset_proof.version,
			tapKey: hexBytes(v.asset_proof.tap_key),
			proof: decodeMssmtProof(hexBytes(v.asset_proof.proof)),
			unknownOddTypes: unknownOddTypes(v.asset_proof.unknown_odd_types)
		};
	}
	return p;
};

const proofMap = (m: any): Map<string, CommitmentProof> =>
	new Map(
		Object.entries(m ?? {})
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => [k, commitmentProofFromVector(v)])
	);

const taprootCommitmentProofFromVector = (v: any): TaprootCommitmentProof => {
	const p: TaprootCommitmentProof = {
		proof: commitmentProofFromVector(v.proof),
		stxoProofs: proofMap(v.stxo_proofs),
		spenderProofs: proofMap(v.spender_proofs),
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	const sibling = tapscriptSibling(v.tapscript_sibling);
	if (sibling) p.tapSiblingPreimage = sibling;
	return p;
};

const tapscriptProofFromVector = (v: any): TapscriptProof => {
	const p: TapscriptProof = {
		bip86: v.bip86 ?? false,
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	const p1 = tapscriptSibling(v.tap_preimage_1);
	if (p1) p.tapPreimage1 = p1;
	const p2 = tapscriptSibling(v.tap_preimage_2);
	if (p2) p.tapPreimage2 = p2;
	return p;
};

export const taprootProofFromVector = (v: any): TaprootProof => {
	const p: TaprootProof = {
		outputIndex: v.output_index,
		internalKey: parseCompressedPubKey(
			hexBytes(v.internal_key),
			'internal key'
		),
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	if (v.commitment_proof)
		p.commitmentProof = taprootCommitmentProofFromVector(v.commitment_proof);
	if (v.tapscript_proof)
		p.tapscriptProof = tapscriptProofFromVector(v.tapscript_proof);
	return p;
};

const metaRevealFromVector = (v: any): MetaReveal => {
	const m: MetaReveal = {
		type: v.type,
		data: hexBytes(v.data ?? ''),
		universeCommitments: v.universe_commitments === true,
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	if (v.decimal_display !== null && v.decimal_display !== undefined) {
		m.decimalDisplay = v.decimal_display;
	}
	if (v.canonical_universes && v.canonical_universes.length > 0) {
		m.canonicalUniverses = v.canonical_universes;
	}
	if (v.delegation_key) {
		m.delegationKey = parseCompressedPubKey(
			hexBytes(v.delegation_key),
			'delegation key'
		);
	}
	return m;
};

const genesisRevealFromVector = (v: any): Genesis => ({
	firstPrevOut: parseOutPoint(v.first_prev_out),
	tag: v.tag,
	metaHash: hexBytes(v.meta_hash),
	outputIndex: v.output_index,
	type: v.type
});

/** Go's TestGroupKeyReveal.ToGroupKeyReveal always builds a V0 reveal. */
const groupKeyRevealFromVector = (v: any): GroupKeyReveal => ({
	version: 0,
	rawKey: parseCompressedPubKey(hexBytes(v.raw_key), 'raw key'),
	tapscriptRoot: hexBytes(v.tapscript_root ?? '')
});

/** Mirrors Go's TestProof.ToProof (proof/mock.go). */
export const proofFromVector = (v: any): Proof => {
	const p: Proof = {
		version: v.version,
		prevOut: parseOutPoint(v.prev_out),
		blockHeader: blockHeaderFromVector(v.block_header),
		blockHeight: v.block_height,
		anchorTx: decodeTx(hexBytes(v.anchor_tx)),
		txMerkleProof: txMerkleProofFromVector(v.tx_merkle_proof),
		asset: assetFromVector(v.asset),
		inclusionProof: taprootProofFromVector(v.inclusion_proof),
		exclusionProofs: (v.exclusion_proofs ?? []).map(taprootProofFromVector),
		additionalInputs: (v.additional_inputs ?? []).map((h: string) =>
			decodeFile(hexBytes(h))
		),
		altLeaves: (v.alt_leaves ?? []).map(assetFromVector),
		unknownOddTypes: unknownOddTypes(v.unknown_odd_types)
	};
	if (v.split_root_proof)
		p.splitRootProof = taprootProofFromVector(v.split_root_proof);
	if (v.meta_reveal) p.metaReveal = metaRevealFromVector(v.meta_reveal);
	if (v.challenge_witness && v.challenge_witness.length > 0) {
		p.challengeWitness = v.challenge_witness.map(hexBytes);
	}
	if (v.genesis_reveal)
		p.genesisReveal = genesisRevealFromVector(v.genesis_reveal);
	if (v.group_key_reveal)
		p.groupKeyReveal = groupKeyRevealFromVector(v.group_key_reveal);
	return p;
};
