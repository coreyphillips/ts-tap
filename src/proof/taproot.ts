import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStream,
	encodeTlvStreamSorted,
	partitionTlv,
	readU32Exact,
	readU8Exact,
	taggedHash,
	u32,
	u8,
	type TlvRecord
} from '../encoding';
import { parseCompressedPubKey, toXOnly, tweakPubKey } from '../crypto/keys';
import type { Asset } from '../asset/types';
import {
	decodeTapscriptPreimage,
	encodeTapscriptPreimage,
	tapBranchHash,
	tapscriptPreimageTapHash,
	TapscriptPreimageType,
	type TapscriptPreimage
} from '../commitment/tapscript';
import {
	CommitmentProofType,
	decodeCommitmentProof,
	deriveByAssetCommitmentExclusion,
	deriveByAssetExclusion,
	deriveByAssetInclusion,
	encodeCommitmentProof,
	type CommitmentProof
} from '../commitment/proof';
import {
	TapCommitment,
	TapCommitmentVersion
} from '../commitment/tap-commitment';
import { ProofErrorCode } from './errors';

/** lnd's tlv.MaxRecordSize. */
export const MAX_RECORD_SIZE = 65535;
/** Go's MaxTaprootProofSizeBytes. */
export const MAX_TAPROOT_PROOF_SIZE_BYTES = MAX_RECORD_SIZE;
/** Go's MaxNumTaprootProofs: MaxBlockBaseSize / P2TRSize. */
export const MAX_NUM_TAPROOT_PROOFS = Math.floor(1_000_000 / 43);

export const TaprootProofTlvType = {
	OutputIndex: 0n,
	InternalKey: 2n,
	CommitmentProof: 3n,
	TapscriptProof: 5n
} as const;

export const CommitmentProofTlvType = {
	AssetProof: CommitmentProofType.AssetProof,
	TaprootAssetProof: CommitmentProofType.TaprootAssetProof,
	TapSiblingPreimage: 5n,
	StxoProofs: 7n,
	SpenderProofs: 9n
} as const;

export const TapscriptProofTlvType = {
	TapPreimage1: 1n,
	TapPreimage2: 3n,
	Bip86: 4n
} as const;

const KNOWN_TAPROOT_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(TaprootProofTlvType)
);
const KNOWN_COMMITMENT_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(CommitmentProofTlvType)
);
const KNOWN_TAPSCRIPT_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(TapscriptProofTlvType)
);

/**
 * Go's proof.CommitmentProof: a commitment proof plus the tapscript sibling of
 * the commitment leaf and the proofs of the STXO and spender alt leaves,
 * keyed by the hex of their 33-byte serialized script keys.
 */
export interface TaprootCommitmentProof {
	proof: CommitmentProof;
	tapSiblingPreimage?: TapscriptPreimage;
	stxoProofs: Map<string, CommitmentProof>;
	spenderProofs: Map<string, CommitmentProof>;
	unknownOddTypes: TlvRecord[];
}

/** Proves an output holds no Taproot Asset commitment. */
export interface TapscriptProof {
	tapPreimage1?: TapscriptPreimage;
	tapPreimage2?: TapscriptPreimage;
	bip86: boolean;
	unknownOddTypes: TlvRecord[];
}

/** Ties an output of the anchor transaction to a commitment, or its absence. */
export interface TaprootProof {
	outputIndex: number;
	/** 33-byte compressed internal key. */
	internalKey: Buffer;
	commitmentProof?: TaprootCommitmentProof;
	tapscriptProof?: TapscriptProof;
	unknownOddTypes: TlvRecord[];
}

const tooLarge = (what: string): TapError =>
	new TapError(ProofErrorCode.TooLarge, what);

const decodeExact = <T>(
	b: Buffer,
	fn: (r: ByteReader) => T,
	what: string
): T => {
	const r = new ByteReader(b);
	const v = fn(r);
	if (!r.done) {
		throw new TapError(
			ProofErrorCode.InvalidRecord,
			`${r.remaining} unread bytes in ${what}`
		);
	}
	return v;
};

const isEmptyPreimage = (p: TapscriptPreimage | undefined): boolean =>
	p === undefined || p.preimage.length === 0;

const sortedKeys = (m: Map<string, unknown>): string[] => [...m.keys()].sort();

export const encodeCommitmentProofs = (
	m: Map<string, CommitmentProof>
): Buffer => {
	const w = new ByteWriter().writeBigSize(m.size);
	for (const k of sortedKeys(m)) {
		const key = Buffer.from(k, 'hex');
		if (key.length !== 33) {
			throw new TapError(
				ProofErrorCode.InvalidRecord,
				'proof key is not 33 bytes'
			);
		}
		w.writeBytes(key).writeVarBytes(
			encodeCommitmentProof(m.get(k) as CommitmentProof)
		);
	}
	return w.toBuffer();
};

export const decodeCommitmentProofs = (
	b: Buffer
): Map<string, CommitmentProof> =>
	decodeExact(
		b,
		(r) => {
			const n = r.readBigSize();
			if (n > BigInt(MAX_NUM_TAPROOT_PROOFS))
				throw tooLarge('too many commitment proofs');
			const out = new Map<string, CommitmentProof>();
			for (let i = 0n; i < n; i++) {
				const key = r.readBytes(33).toString('hex');
				const len = r.readBigSize();
				if (len > BigInt(MAX_TAPROOT_PROOF_SIZE_BYTES))
					throw tooLarge('commitment proof');
				out.set(key, decodeCommitmentProof(r.readBytes(Number(len))));
			}
			return out;
		},
		'commitment proofs'
	);

export const encodeTaprootCommitmentProof = (
	p: TaprootCommitmentProof
): Buffer => {
	const records = decodeTlvStream(encodeCommitmentProof(p.proof));
	if (p.tapSiblingPreimage !== undefined) {
		records.push({
			type: CommitmentProofTlvType.TapSiblingPreimage,
			value: encodeTapscriptPreimage(p.tapSiblingPreimage)
		});
	}
	if (p.stxoProofs.size > 0) {
		records.push({
			type: CommitmentProofTlvType.StxoProofs,
			value: encodeCommitmentProofs(p.stxoProofs)
		});
	}
	if (p.spenderProofs.size > 0) {
		records.push({
			type: CommitmentProofTlvType.SpenderProofs,
			value: encodeCommitmentProofs(p.spenderProofs)
		});
	}
	return encodeTlvStreamSorted([...records, ...p.unknownOddTypes]);
};

export const decodeTaprootCommitmentProof = (
	b: Buffer
): TaprootCommitmentProof => {
	if (b.length > MAX_RECORD_SIZE) throw tooLarge('commitment proof');
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b),
		KNOWN_COMMITMENT_PROOF_TYPES
	);
	const inner: TlvRecord[] = [];
	for (const t of [
		CommitmentProofTlvType.AssetProof,
		CommitmentProofTlvType.TaprootAssetProof
	]) {
		const v = known.get(t);
		if (v !== undefined) inner.push({ type: t, value: v });
	}
	const out: TaprootCommitmentProof = {
		proof: decodeCommitmentProof(encodeTlvStream(inner)),
		stxoProofs: new Map(),
		spenderProofs: new Map(),
		unknownOddTypes: unknown
	};
	const sib = known.get(CommitmentProofTlvType.TapSiblingPreimage);
	if (sib !== undefined) out.tapSiblingPreimage = decodeTapscriptPreimage(sib);
	const stxo = known.get(CommitmentProofTlvType.StxoProofs);
	if (stxo !== undefined) out.stxoProofs = decodeCommitmentProofs(stxo);
	const spender = known.get(CommitmentProofTlvType.SpenderProofs);
	if (spender !== undefined)
		out.spenderProofs = decodeCommitmentProofs(spender);
	return out;
};

export const encodeTapscriptProof = (p: TapscriptProof): Buffer => {
	const records: TlvRecord[] = [];
	if (p.tapPreimage1 !== undefined && !isEmptyPreimage(p.tapPreimage1)) {
		records.push({
			type: TapscriptProofTlvType.TapPreimage1,
			value: encodeTapscriptPreimage(p.tapPreimage1)
		});
	}
	if (p.tapPreimage2 !== undefined && !isEmptyPreimage(p.tapPreimage2)) {
		records.push({
			type: TapscriptProofTlvType.TapPreimage2,
			value: encodeTapscriptPreimage(p.tapPreimage2)
		});
	}
	records.push({
		type: TapscriptProofTlvType.Bip86,
		value: u8(p.bip86 ? 1 : 0)
	});
	return encodeTlvStreamSorted([...records, ...p.unknownOddTypes]);
};

export const decodeTapscriptProof = (b: Buffer): TapscriptProof => {
	if (b.length > MAX_RECORD_SIZE * 2) throw tooLarge('tapscript proof');
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b),
		KNOWN_TAPSCRIPT_PROOF_TYPES
	);
	const out: TapscriptProof = { bip86: false, unknownOddTypes: unknown };
	const p1 = known.get(TapscriptProofTlvType.TapPreimage1);
	if (p1 !== undefined) out.tapPreimage1 = decodeTapscriptPreimage(p1);
	const p2 = known.get(TapscriptProofTlvType.TapPreimage2);
	if (p2 !== undefined) out.tapPreimage2 = decodeTapscriptPreimage(p2);
	const bip86 = known.get(TapscriptProofTlvType.Bip86);
	if (bip86 !== undefined) out.bip86 = readU8Exact(bip86, 'bip86') === 1;
	return out;
};

export const encodeTaprootProof = (p: TaprootProof): Buffer => {
	const records: TlvRecord[] = [
		{ type: TaprootProofTlvType.OutputIndex, value: u32(p.outputIndex) },
		{ type: TaprootProofTlvType.InternalKey, value: p.internalKey }
	];
	if (p.commitmentProof !== undefined) {
		records.push({
			type: TaprootProofTlvType.CommitmentProof,
			value: encodeTaprootCommitmentProof(p.commitmentProof)
		});
	} else if (p.tapscriptProof !== undefined) {
		records.push({
			type: TaprootProofTlvType.TapscriptProof,
			value: encodeTapscriptProof(p.tapscriptProof)
		});
	}
	return encodeTlvStreamSorted([...records, ...p.unknownOddTypes]);
};

export const decodeTaprootProof = (b: Buffer): TaprootProof => {
	if (b.length > MAX_TAPROOT_PROOF_SIZE_BYTES) throw tooLarge('taproot proof');
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b),
		KNOWN_TAPROOT_PROOF_TYPES
	);
	const idx = known.get(TaprootProofTlvType.OutputIndex);
	const key = known.get(TaprootProofTlvType.InternalKey);
	if (idx === undefined || key === undefined) {
		throw new TapError(
			ProofErrorCode.MissingRecord,
			'taproot proof output index or internal key'
		);
	}
	const out: TaprootProof = {
		outputIndex: readU32Exact(idx, 'output index'),
		internalKey: parseCompressedPubKey(key, 'internal key'),
		unknownOddTypes: unknown
	};
	const cp = known.get(TaprootProofTlvType.CommitmentProof);
	if (cp !== undefined) out.commitmentProof = decodeTaprootCommitmentProof(cp);
	const tp = known.get(TaprootProofTlvType.TapscriptProof);
	if (tp !== undefined) out.tapscriptProof = decodeTapscriptProof(tp);
	return out;
};

/** Exclusion proofs: a BigSize count, then each proof as inline var bytes. */
export const encodeTaprootProofs = (
	proofs: readonly TaprootProof[]
): Buffer => {
	const w = new ByteWriter().writeBigSize(proofs.length);
	for (const p of proofs) w.writeVarBytes(encodeTaprootProof(p));
	return w.toBuffer();
};

export const decodeTaprootProofs = (b: Buffer): TaprootProof[] =>
	decodeExact(
		b,
		(r) => {
			const n = r.readBigSize();
			if (n > BigInt(MAX_NUM_TAPROOT_PROOFS)) {
				throw new TapError(
					ProofErrorCode.InvalidRecord,
					'too many taproot proofs'
				);
			}
			const out: TaprootProof[] = [];
			for (let i = 0n; i < n; i++) {
				const len = r.readBigSize();
				if (len > BigInt(MAX_TAPROOT_PROOF_SIZE_BYTES))
					throw tooLarge('taproot proof');
				out.push(decodeTaprootProof(r.readBytes(Number(len))));
			}
			return out;
		},
		'taproot proofs'
	);

/**
 * BIP 341 output key of `internalKey` committing to `merkleRoot`, or a BIP 86
 * key when `merkleRoot` is empty. Returned in Go's ToSerialized form: the
 * x-only key with a 0x02 prefix.
 */
export const taprootOutputKey = (
	internalKey: Buffer,
	merkleRoot: Buffer
): Buffer => {
	const x = toXOnly(internalKey);
	const tweak = taggedHash('TapTweak', x, merkleRoot);
	const q = tweakPubKey(x, tweak);
	return Buffer.concat([Buffer.from([0x02]), q.subarray(1)]);
};

/** Output keys a commitment proof may derive, each with its commitment. */
export type ProofCommitmentKeys = Map<string, TapCommitment>;

const siblingHash = (p: TapscriptPreimage | undefined): Buffer | undefined =>
	p === undefined ? undefined : tapscriptPreimageTapHash(p);

const downgradeDerived = (c: TapCommitment): TapCommitment =>
	TapCommitment.fromRoot(TapCommitmentVersion.V0, c.rootNode());

// Go's deriveCommitmentKeys: the key of the commitment as derived, plus that
// of its V0/V1 form, since the version a V2 commitment was anchored with is
// not on the wire.
const deriveCommitmentKeys = (
	c: TapCommitment,
	internalKey: Buffer,
	sibling: TapscriptPreimage | undefined,
	downgrade: boolean
): ProofCommitmentKeys => {
	const hash = siblingHash(sibling);
	const keys: ProofCommitmentKeys = new Map();
	keys.set(
		taprootOutputKey(internalKey, c.tapscriptRoot(hash)).toString('hex'),
		c
	);
	if (downgrade) {
		const d = downgradeDerived(c);
		keys.set(
			taprootOutputKey(internalKey, d.tapscriptRoot(hash)).toString('hex'),
			d
		);
	}
	return keys;
};

const invalidCommitmentProof = (): TapError =>
	new TapError(
		ProofErrorCode.InvalidTaprootProof,
		'invalid Taproot Asset commitment proof'
	);

/**
 * The output keys an inclusion proof derives for `asset`. A split asset is
 * committed without its split commitment witness, so that is stripped first.
 */
export const taprootProofDeriveByAssetInclusion = (
	p: TaprootProof,
	asset: Asset,
	downgrade = true
): ProofCommitmentKeys => {
	if (p.commitmentProof === undefined || p.tapscriptProof !== undefined) {
		throw invalidCommitmentProof();
	}
	let a = asset;
	if (
		a.prevWitnesses.length > 0 &&
		a.prevWitnesses[0].splitCommitment !== undefined
	) {
		const [first, ...rest] = a.prevWitnesses;
		a = {
			...a,
			prevWitnesses: [{ ...first, splitCommitment: undefined }, ...rest]
		};
	}
	const c = deriveByAssetInclusion(p.commitmentProof.proof, a);
	return deriveCommitmentKeys(
		c,
		p.internalKey,
		p.commitmentProof.tapSiblingPreimage,
		downgrade
	);
};

/** The output keys an exclusion proof derives for an asset's keys. */
export const taprootProofDeriveByAssetExclusion = (
	p: TaprootProof,
	assetCommitmentKey: Buffer,
	tapCommitmentKey: Buffer
): ProofCommitmentKeys => {
	if (p.commitmentProof === undefined || p.tapscriptProof !== undefined) {
		throw invalidCommitmentProof();
	}
	const cp = p.commitmentProof.proof;
	const c =
		cp.assetProof === undefined
			? deriveByAssetCommitmentExclusion(cp, tapCommitmentKey)
			: deriveByAssetExclusion(cp, assetCommitmentKey, tapCommitmentKey);
	return deriveCommitmentKeys(
		c,
		p.internalKey,
		p.commitmentProof.tapSiblingPreimage,
		true
	);
};

/** The output key a tapscript proof derives, as Go's DeriveTaprootKeys. */
export const tapscriptProofDeriveTaprootKey = (
	p: TapscriptProof,
	internalKey: Buffer
): Buffer => {
	const p1 = p.tapPreimage1;
	const p2 = p.tapPreimage2;
	const has1 = !isEmptyPreimage(p1);
	const has2 = !isEmptyPreimage(p2);
	let root: Buffer;
	if (has1 && has2) {
		const t1 = (p1 as TapscriptPreimage).type;
		const t2 = (p2 as TapscriptPreimage).type;
		const ok =
			(t1 === TapscriptPreimageType.Leaf &&
				t2 === TapscriptPreimageType.Leaf) ||
			(t1 === TapscriptPreimageType.Branch &&
				t2 === TapscriptPreimageType.Branch) ||
			(t1 === TapscriptPreimageType.Leaf &&
				t2 === TapscriptPreimageType.Branch);
		if (!ok) throw invalidTapscriptProof();
		root = tapBranchHash(
			tapscriptPreimageTapHash(p1 as TapscriptPreimage),
			tapscriptPreimageTapHash(p2 as TapscriptPreimage)
		);
	} else if (
		has1 &&
		!has2 &&
		(p1 as TapscriptPreimage).type === TapscriptPreimageType.Leaf
	) {
		root = tapscriptPreimageTapHash(p1 as TapscriptPreimage);
	} else if (p.bip86) {
		root = Buffer.alloc(0);
	} else {
		throw invalidTapscriptProof();
	}
	return taprootOutputKey(internalKey, root);
};

const invalidTapscriptProof = (): TapError =>
	new TapError(
		ProofErrorCode.InvalidTaprootProof,
		'invalid tapscript pre-images'
	);

/** The output key of a taproot proof that carries a tapscript proof. */
export const taprootProofDeriveByTapscriptProof = (p: TaprootProof): Buffer => {
	if (p.commitmentProof !== undefined || p.tapscriptProof === undefined) {
		throw new TapError(
			ProofErrorCode.InvalidTaprootProof,
			'invalid tapscript proof'
		);
	}
	return tapscriptProofDeriveTaprootKey(p.tapscriptProof, p.internalKey);
};
