import { TapError } from '../errors';
import type { TlvRecord } from '../encoding';
import {
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	partitionTlv,
	readU8Exact,
	u8
} from '../encoding';
import {
	EMPTY_LEAF_NODE,
	Proof as MerkleProof,
	decodeProof,
	encodeProof
} from '../mssmt';
import {
	assetCommitmentKey,
	assetLeaf,
	tapCommitmentKey
} from '../asset/commitment';
import type { Asset } from '../asset/types';
import { AssetCommitment } from './asset-commitment';
import { CommitmentErrorCode } from './errors';
import { TapCommitment, validateTapCommitmentVersion } from './tap-commitment';

/** lnd's tlv.MaxRecordSize, which Go applies to every nested proof record. */
const MAX_RECORD_SIZE = 65535;

/** Commitment proof TLV types (Go `commitment/records.go`). */
export const CommitmentProofType = {
	AssetProof: 1n,
	TaprootAssetProof: 2n
} as const;

export const AssetProofType = {
	Version: 0n,
	AssetId: 2n,
	Proof: 4n
} as const;

export const TaprootAssetProofType = {
	Version: 0n,
	Proof: 2n
} as const;

const KNOWN_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(CommitmentProofType)
);
const KNOWN_ASSET_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(AssetProofType)
);
const KNOWN_TAPROOT_ASSET_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(TaprootAssetProofType)
);

/** Proves an asset leaf up to the root of its AssetCommitment. */
export interface AssetProof {
	/** Max version of the assets committed. */
	version: number;
	/** 32-byte tap commitment key shared by every asset in the commitment. */
	tapKey: Buffer;
	proof: MerkleProof;
	unknownOddTypes: TlvRecord[];
}

/** Proves an AssetCommitment leaf up to the root of the TapCommitment. */
export interface TaprootAssetProof {
	/** See {@link TapCommitmentVersion}. */
	version: number;
	proof: MerkleProof;
	unknownOddTypes: TlvRecord[];
}

/**
 * Proves that an asset is or is not in a TapCommitment. `assetProof` is
 * absent when the asset's whole AssetCommitment is absent, in which case
 * `taprootAssetProof` is an exclusion proof of that commitment.
 */
export interface CommitmentProof {
	assetProof?: AssetProof;
	taprootAssetProof: TaprootAssetProof;
	unknownOddTypes: TlvRecord[];
}

const checkRecordSize = (b: Buffer): Buffer => {
	if (b.length > MAX_RECORD_SIZE) {
		throw new TapError(CommitmentErrorCode.RecordTooLarge);
	}
	return b;
};

/**
 * A missing tree proof decodes, as in Go, to a proof with no nodes, which
 * every derive then rejects for its length.
 */
const decodeTreeProof = (b: Buffer | undefined): MerkleProof =>
	b === undefined ? new MerkleProof([]) : decodeProof(checkRecordSize(b));

export const encodeAssetProof = (p: AssetProof): Buffer =>
	encodeTlvStreamSorted([
		{ type: AssetProofType.Version, value: u8(p.version) },
		{
			type: AssetProofType.AssetId,
			value: expectLength(p.tapKey, 32, 'tap key')
		},
		{ type: AssetProofType.Proof, value: encodeProof(p.proof) },
		...p.unknownOddTypes
	]);

export const decodeAssetProof = (b: Buffer): AssetProof => {
	const { known, unknown } = partitionTlv(
		decodeTlvStream(checkRecordSize(b)),
		KNOWN_ASSET_PROOF_TYPES
	);
	const version = known.get(AssetProofType.Version);
	const tapKey = known.get(AssetProofType.AssetId);
	const proof = known.get(AssetProofType.Proof);
	return {
		version: version === undefined ? 0 : readU8Exact(version, 'version'),
		tapKey:
			tapKey === undefined
				? Buffer.alloc(32)
				: Buffer.from(expectLength(tapKey, 32, 'tap key')),
		proof: decodeTreeProof(proof),
		unknownOddTypes: unknown
	};
};

export const encodeTaprootAssetProof = (p: TaprootAssetProof): Buffer =>
	encodeTlvStreamSorted([
		{ type: TaprootAssetProofType.Version, value: u8(p.version) },
		{ type: TaprootAssetProofType.Proof, value: encodeProof(p.proof) },
		...p.unknownOddTypes
	]);

export const decodeTaprootAssetProof = (b: Buffer): TaprootAssetProof => {
	const { known, unknown } = partitionTlv(
		decodeTlvStream(checkRecordSize(b)),
		KNOWN_TAPROOT_ASSET_PROOF_TYPES
	);
	const version = known.get(TaprootAssetProofType.Version);
	const v = version === undefined ? 0 : readU8Exact(version, 'version');
	validateTapCommitmentVersion(v);
	return {
		version: v,
		proof: decodeTreeProof(known.get(TaprootAssetProofType.Proof)),
		unknownOddTypes: unknown
	};
};

/** Encodes a commitment proof as Go's `commitment.Proof` TLV stream. */
export const encodeCommitmentProof = (p: CommitmentProof): Buffer => {
	const records: TlvRecord[] = [];
	if (p.assetProof) {
		records.push({
			type: CommitmentProofType.AssetProof,
			value: encodeAssetProof(p.assetProof)
		});
	}
	records.push({
		type: CommitmentProofType.TaprootAssetProof,
		value: encodeTaprootAssetProof(p.taprootAssetProof)
	});
	return encodeTlvStreamSorted(records.concat(p.unknownOddTypes));
};

/**
 * Decodes a commitment proof. Unknown even types and tap commitment versions
 * above V2 are rejected; unknown odd types are kept for re-encoding.
 */
export const decodeCommitmentProof = (b: Buffer): CommitmentProof => {
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b),
		KNOWN_PROOF_TYPES
	);
	const assetProof = known.get(CommitmentProofType.AssetProof);
	const tapProof = known.get(CommitmentProofType.TaprootAssetProof);
	return {
		assetProof:
			assetProof === undefined ? undefined : decodeAssetProof(assetProof),
		taprootAssetProof:
			tapProof === undefined
				? { version: 0, proof: new MerkleProof([]), unknownOddTypes: [] }
				: decodeTaprootAssetProof(tapProof),
		unknownOddTypes: unknown
	};
};

const tapCommitmentFromAssetRoot = (
	p: CommitmentProof,
	assetProof: AssetProof,
	assetKey: Buffer,
	leaf: Parameters<MerkleProof['root']>[1]
): TapCommitment => {
	validateTapCommitmentVersion(p.taprootAssetProof.version);
	const ac = AssetCommitment.fromRoot(
		assetProof.version,
		assetProof.tapKey,
		assetProof.proof.root(assetKey, leaf)
	);
	return TapCommitment.fromRoot(
		p.taprootAssetProof.version,
		p.taprootAssetProof.proof.root(
			ac.tapCommitmentKey(),
			ac.tapCommitmentLeaf()
		)
	);
};

/**
 * The TapCommitment that contains `asset`, derived from an inclusion proof:
 * the asset proof leads to the asset commitment, and the taproot asset proof
 * from there to the tap commitment root.
 */
export const deriveByAssetInclusion = (
	p: CommitmentProof,
	asset: Asset
): TapCommitment => {
	if (!p.assetProof) throw new TapError(CommitmentErrorCode.MissingAssetProof);
	if (!p.assetProof.tapKey.equals(tapCommitmentKey(asset))) {
		throw new TapError(CommitmentErrorCode.TapKeyMismatch);
	}
	return tapCommitmentFromAssetRoot(
		p,
		p.assetProof,
		assetCommitmentKey(asset),
		assetLeaf(asset)
	);
};

/**
 * The TapCommitment that holds the asset commitment at `tapKey` but no asset
 * at `assetKey` within it.
 */
export const deriveByAssetExclusion = (
	p: CommitmentProof,
	assetKey: Buffer,
	tapKey: Buffer
): TapCommitment => {
	if (!p.assetProof) throw new TapError(CommitmentErrorCode.MissingAssetProof);
	if (!p.assetProof.tapKey.equals(tapKey)) {
		throw new TapError(CommitmentErrorCode.TapKeyMismatch);
	}
	return tapCommitmentFromAssetRoot(p, p.assetProof, assetKey, EMPTY_LEAF_NODE);
};

/** The TapCommitment that holds no asset commitment at `tapKey`. */
export const deriveByAssetCommitmentExclusion = (
	p: CommitmentProof,
	tapKey: Buffer
): TapCommitment => {
	if (p.assetProof) {
		throw new TapError(CommitmentErrorCode.InvalidAssetCommitmentExclusion);
	}
	validateTapCommitmentVersion(p.taprootAssetProof.version);
	return TapCommitment.fromRoot(
		p.taprootAssetProof.version,
		p.taprootAssetProof.proof.root(tapKey, EMPTY_LEAF_NODE)
	);
};
