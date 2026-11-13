import { TapError } from '../errors';
import { ByteReader, EncodingErrorCode, sha256, taggedHash } from '../encoding';
import { CommitmentErrorCode } from './errors';

/** BIP 342 tapscript leaf version. */
export const BASE_LEAF_VERSION = 0xc0;

/** lnd's tlv.MaxRecordSize, which Go applies to tapscript preimage records. */
const MAX_RECORD_SIZE = 65535;

/** btcd's blockchain.MaxBlockWeight, the upper bound on a leaf script. */
const MAX_BLOCK_WEIGHT = 4_000_000;

const TAP_BRANCH_PREIMAGE_LEN = 64;

const TAPROOT_ASSETS_MARKER_TAG = 'taproot-assets';

/** sha256("taproot-assets"), the marker in V0 and V1 commitment leaves. */
export const TAPROOT_ASSETS_MARKER = sha256(
	Buffer.from(TAPROOT_ASSETS_MARKER_TAG, 'utf8')
);

/** sha256("taproot-assets:194243"), the tag that opens a V2 commitment leaf. */
export const V2_COMMITMENT_TAG = sha256(
	Buffer.from(`${TAPROOT_ASSETS_MARKER_TAG}:194243`, 'utf8')
);

/** Version byte, marker or tag, root hash and root sum. */
export const TAPROOT_ASSET_COMMITMENT_SCRIPT_SIZE = 1 + 32 + 32 + 8;

export const TapscriptPreimageType = {
	Leaf: 0,
	Branch: 1
} as const;

export type TapscriptPreimageType =
	(typeof TapscriptPreimageType)[keyof typeof TapscriptPreimageType];

/**
 * A tapscript sibling preimage: either an encoded leaf
 * (`leafVersion || compactSize(len) || script`) or a branch (the two 32-byte
 * child hashes). `type` is kept as a plain number so a decoded preimage with
 * an unknown type still round-trips; `tapHash` rejects it.
 */
export interface TapscriptPreimage {
	type: number;
	preimage: Buffer;
}

const compactSize = (n: number): Buffer => {
	if (n < 0xfd) return Buffer.from([n]);
	if (n <= 0xffff) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16LE(n, 1);
		return b;
	}
	const b = Buffer.alloc(5);
	b[0] = 0xfe;
	b.writeUInt32LE(n, 1);
	return b;
};

/** Reads a canonical Bitcoin CompactSize length prefixed byte string. */
const readCompactVarBytes = (r: ByteReader): Buffer => {
	const d = r.readU8();
	let len: number;
	if (d < 0xfd) {
		len = d;
	} else if (d === 0xfd) {
		len = r.readBytes(2).readUInt16LE(0);
		if (len < 0xfd) throw nonCanonical();
	} else if (d === 0xfe) {
		len = r.readBytes(4).readUInt32LE(0);
		if (len < 0x10000) throw nonCanonical();
	} else {
		const v = r.readBytes(8).readBigUInt64LE(0);
		if (v < 0x100000000n) throw nonCanonical();
		throw new TapError(EncodingErrorCode.InvalidLength, 'leaf script too long');
	}
	return r.readBytes(len);
};

const nonCanonical = (): TapError =>
	new TapError(
		EncodingErrorCode.NonMinimalCompactSize,
		'non-canonical compact size'
	);

/** BIP 341 leaf hash. */
export const tapLeafHash = (leafVersion: number, script: Uint8Array): Buffer =>
	taggedHash(
		'TapLeaf',
		Buffer.from([leafVersion]),
		compactSize(script.length),
		script
	);

/** BIP 341 branch hash; children are sorted before hashing. */
export const tapBranchHash = (a: Uint8Array, b: Uint8Array): Buffer =>
	Buffer.compare(Buffer.from(a), Buffer.from(b)) > 0
		? taggedHash('TapBranch', b, a)
		: taggedHash('TapBranch', a, b);

/** Whether `script` is a Taproot Asset commitment leaf script (any version). */
export const isTaprootAssetCommitmentScript = (script: Uint8Array): boolean => {
	if (script.length !== TAPROOT_ASSET_COMMITMENT_SCRIPT_SIZE) return false;
	const s = Buffer.from(script);
	if (s[0] === 0 || s[0] === 1) {
		return s.subarray(1, 33).equals(TAPROOT_ASSETS_MARKER);
	}
	return s.subarray(0, 32).equals(V2_COMMITMENT_TAG);
};

/** Builds a leaf preimage, rejecting leaves Go would not accept as a sibling. */
export const preimageFromLeaf = (
	script: Uint8Array,
	leafVersion = BASE_LEAF_VERSION
): TapscriptPreimage => {
	if (leafVersion !== BASE_LEAF_VERSION) {
		throw new TapError(
			CommitmentErrorCode.InvalidTapLeaf,
			`tapleaf version ${leafVersion} not supported`
		);
	}
	if (script.length === 0) {
		throw new TapError(
			CommitmentErrorCode.InvalidTapLeaf,
			'tapleaf script is empty'
		);
	}
	if (script.length >= MAX_BLOCK_WEIGHT) {
		throw new TapError(
			CommitmentErrorCode.InvalidTapLeaf,
			'tapleaf script too large'
		);
	}
	if (isTaprootAssetCommitmentScript(script)) {
		throw new TapError(CommitmentErrorCode.PreimageIsTapCommitment);
	}
	return {
		type: TapscriptPreimageType.Leaf,
		preimage: Buffer.concat([
			Buffer.from([leafVersion]),
			compactSize(script.length),
			Buffer.from(script)
		])
	};
};

/** Builds a branch preimage from the tap hashes of its two children. */
export const preimageFromBranch = (
	left: Uint8Array,
	right: Uint8Array
): TapscriptPreimage => {
	if (left.length !== 32 || right.length !== 32) {
		throw new TapError(CommitmentErrorCode.InvalidTapscriptPreimageLen);
	}
	return {
		type: TapscriptPreimageType.Branch,
		preimage: Buffer.concat([Buffer.from(left), Buffer.from(right)])
	};
};

/** Splits a leaf preimage into its version and script. */
export const leafFromPreimage = (
	p: TapscriptPreimage
): { leafVersion: number; script: Buffer } => {
	if (p.type !== TapscriptPreimageType.Leaf) {
		throw new TapError(CommitmentErrorCode.InvalidTapscriptPreimageType);
	}
	if (p.preimage.length < 2) {
		throw new TapError(CommitmentErrorCode.InvalidTapscriptPreimageLen);
	}
	const r = new ByteReader(p.preimage, 1);
	// Go reads the script with wire.ReadVarBytes and ignores anything after
	// it, so trailing bytes do not change the leaf hash here either.
	const script = readCompactVarBytes(r);
	if (isTaprootAssetCommitmentScript(script)) {
		throw new TapError(CommitmentErrorCode.PreimageIsTapCommitment);
	}
	return { leafVersion: p.preimage[0], script };
};

/** The tap hash this sibling contributes to the tapscript tree. */
export const tapscriptPreimageTapHash = (p: TapscriptPreimage): Buffer => {
	if (p.preimage.length === 0) {
		throw new TapError(
			CommitmentErrorCode.InvalidTapscriptPreimageLen,
			'invalid empty tapscript preimage'
		);
	}
	switch (p.type) {
		case TapscriptPreimageType.Leaf: {
			const { leafVersion, script } = leafFromPreimage(p);
			return tapLeafHash(leafVersion, script);
		}
		case TapscriptPreimageType.Branch:
			if (p.preimage.length !== TAP_BRANCH_PREIMAGE_LEN) {
				throw new TapError(CommitmentErrorCode.InvalidTapscriptPreimageLen);
			}
			return tapBranchHash(p.preimage.subarray(0, 32), p.preimage.subarray(32));
		default:
			throw new TapError(
				CommitmentErrorCode.InvalidTapscriptPreimageType,
				`type ${p.type}`
			);
	}
};

/** TLV value encoding: one type byte followed by the raw preimage. */
export const encodeTapscriptPreimage = (p: TapscriptPreimage): Buffer =>
	Buffer.concat([Buffer.from([p.type]), p.preimage]);

/**
 * Decodes a TLV value written by `encodeTapscriptPreimage`. Like Go, this does
 * not validate the preimage; call `tapscriptPreimageTapHash` for that.
 */
export const decodeTapscriptPreimage = (b: Buffer): TapscriptPreimage => {
	if (b.length > MAX_RECORD_SIZE) {
		throw new TapError(CommitmentErrorCode.RecordTooLarge);
	}
	if (b.length === 0) {
		throw new TapError(CommitmentErrorCode.InvalidTapscriptPreimageLen);
	}
	return { type: b[0], preimage: Buffer.from(b.subarray(1)) };
};
