import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	partitionTlv,
	readU32Exact,
	u32,
	type TlvRecord
} from '../encoding';
import {
	decodeProof as decodeMssmtProof,
	encodeProof as encodeMssmtProof
} from '../mssmt/proof';
import type { Proof as MssmtProof } from '../mssmt/proof';
import {
	decodeAsset,
	decodeGenesis,
	decodeTxWitness,
	encodeAsset,
	encodeGenesis,
	encodeTxWitness
} from '../asset/codec';
import type { Asset, Genesis, OutPoint } from '../asset/types';
import { decodeAltLeaves, encodeAltLeaves } from '../asset/alt-leaf';
import {
	decodeGroupKeyReveal,
	encodeGroupKeyReveal,
	type GroupKeyReveal
} from '../asset/group-key';
import { ProofErrorCode } from './errors';
import {
	BLOCK_HEADER_SIZE,
	MAX_BLOCK_WEIGHT,
	decodeBlockHeader,
	decodeTx,
	encodeBlockHeader,
	encodeTx,
	txid,
	type BlockHeader,
	type MsgTx
} from './tx';
import {
	decodeTxMerkleProof,
	encodeTxMerkleProof,
	type TxMerkleProof
} from './merkle';
import {
	META_DATA_MAX_SIZE_BYTES,
	decodeMetaReveal,
	encodeMetaReveal,
	type MetaReveal
} from './meta';
import {
	MAX_RECORD_SIZE,
	MAX_TAPROOT_PROOF_SIZE_BYTES,
	decodeTaprootProof,
	decodeTaprootProofs,
	encodeTaprootProof,
	encodeTaprootProofs,
	type TaprootProof
} from './taproot';
import { FILE_MAX_SIZE_BYTES, decodeFile, encodeFile, type File } from './file';

/** "TAPP": the prefix of an encoded proof. */
export const PROOF_MAGIC_BYTES = Buffer.from([0x54, 0x41, 0x50, 0x50]);

export const TransitionVersion = {
	V0: 0,
	V1: 1
} as const;

export const ProofTlvType = {
	Version: 0n,
	PrevOut: 2n,
	BlockHeader: 4n,
	AnchorTx: 6n,
	TxMerkleProof: 8n,
	AssetLeaf: 10n,
	InclusionProof: 12n,
	ExclusionProofs: 13n,
	SplitRootProof: 15n,
	MetaReveal: 17n,
	AdditionalInputs: 19n,
	ChallengeWitness: 21n,
	BlockHeight: 22n,
	GenesisReveal: 23n,
	GroupKeyReveal: 25n,
	AltLeaves: 27n,
	RootLocatorProof: 29n
} as const;

/** Go's KnownProofTypes. */
export const KNOWN_PROOF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(ProofTlvType)
);

/** One state transition of an asset, as Go's proof.Proof. */
export interface Proof {
	/** See {@link TransitionVersion}. Unknown versions are carried through. */
	version: number;
	/** The outpoint the anchor transaction spends. */
	prevOut: OutPoint;
	blockHeader: BlockHeader;
	blockHeight: number;
	anchorTx: MsgTx;
	txMerkleProof: TxMerkleProof;
	asset: Asset;
	inclusionProof: TaprootProof;
	exclusionProofs: TaprootProof[];
	splitRootProof?: TaprootProof;
	/** Proves the split root's locator leaf under its split commitment root. */
	rootLocatorProof?: MssmtProof;
	metaReveal?: MetaReveal;
	additionalInputs: File[];
	/** Present (possibly empty) only when the proof carries the record. */
	challengeWitness?: Buffer[];
	genesisReveal?: Genesis;
	groupKeyReveal?: GroupKeyReveal;
	altLeaves: Asset[];
	unknownOddTypes: TlvRecord[];
}

const tooLarge = (what: string): TapError =>
	new TapError(ProofErrorCode.TooLarge, what);

const checkSize = (b: Buffer, max: number, what: string): Buffer => {
	if (b.length > max) throw tooLarge(what);
	return b;
};

const writeOutPoint = (o: OutPoint): Buffer =>
	new ByteWriter()
		.writeBytes(expectLength(o.hash, 32, 'prev out hash'))
		.writeU32(o.index)
		.toBuffer();

const readOutPoint = (b: Buffer): OutPoint => {
	expectLength(b, 36, 'prev out');
	return { hash: Buffer.from(b.subarray(0, 32)), index: b.readUInt32BE(32) };
};

const encodeInlineVarBytes = (b: Buffer): Buffer =>
	new ByteWriter().writeVarBytes(b).toBuffer();

const decodeInlineVarBytes = (b: Buffer, max: number, what: string): Buffer => {
	const r = new ByteReader(b);
	const len = r.readBigSize();
	if (len > BigInt(max)) throw tooLarge(what);
	const v = r.readBytes(Number(len));
	if (!r.done) {
		throw new TapError(
			ProofErrorCode.InvalidRecord,
			`${r.remaining} unread bytes in ${what}`
		);
	}
	return v;
};

const encodeAdditionalInputs = (files: readonly File[]): Buffer => {
	const w = new ByteWriter().writeBigSize(files.length);
	for (const f of files) w.writeVarBytes(encodeFile(f));
	return w.toBuffer();
};

const decodeAdditionalInputs = (b: Buffer): File[] => {
	checkSize(b, FILE_MAX_SIZE_BYTES, 'additional inputs');
	const r = new ByteReader(b);
	const n = r.readBigSize();
	if (n > 0xffffn) throw tooLarge(`${n} additional inputs`);
	const out: File[] = [];
	for (let i = 0n; i < n; i++) {
		const len = r.readBigSize();
		if (len > BigInt(FILE_MAX_SIZE_BYTES))
			throw tooLarge('additional input file');
		out.push(decodeFile(r.readBytes(Number(len))));
	}
	if (!r.done) {
		throw new TapError(
			ProofErrorCode.InvalidRecord,
			'trailing bytes in additional inputs'
		);
	}
	return out;
};

/** Encodes `p` as Go's Proof.Encode does: magic bytes then a TLV stream. */
export const encodeProof = (p: Proof): Buffer => {
	const records: TlvRecord[] = [
		{ type: ProofTlvType.Version, value: u32(p.version) },
		{ type: ProofTlvType.PrevOut, value: writeOutPoint(p.prevOut) },
		{ type: ProofTlvType.BlockHeader, value: encodeBlockHeader(p.blockHeader) },
		{ type: ProofTlvType.AnchorTx, value: encodeTx(p.anchorTx) },
		{
			type: ProofTlvType.TxMerkleProof,
			value: encodeTxMerkleProof(p.txMerkleProof)
		},
		{ type: ProofTlvType.AssetLeaf, value: encodeAsset(p.asset) },
		{
			type: ProofTlvType.InclusionProof,
			value: encodeTaprootProof(p.inclusionProof)
		}
	];
	if (p.exclusionProofs.length > 0) {
		records.push({
			type: ProofTlvType.ExclusionProofs,
			value: encodeTaprootProofs(p.exclusionProofs)
		});
	}
	if (p.splitRootProof !== undefined) {
		records.push({
			type: ProofTlvType.SplitRootProof,
			value: encodeTaprootProof(p.splitRootProof)
		});
	}
	if (p.metaReveal !== undefined) {
		records.push({
			type: ProofTlvType.MetaReveal,
			value: encodeMetaReveal(p.metaReveal)
		});
	}
	if (p.additionalInputs.length > 0) {
		records.push({
			type: ProofTlvType.AdditionalInputs,
			value: encodeAdditionalInputs(p.additionalInputs)
		});
	}
	if (p.challengeWitness !== undefined) {
		records.push({
			type: ProofTlvType.ChallengeWitness,
			value: encodeTxWitness(p.challengeWitness)
		});
	}
	records.push({ type: ProofTlvType.BlockHeight, value: u32(p.blockHeight) });
	if (p.genesisReveal !== undefined) {
		records.push({
			type: ProofTlvType.GenesisReveal,
			value: encodeGenesis(p.genesisReveal)
		});
	}
	if (p.groupKeyReveal !== undefined) {
		records.push({
			type: ProofTlvType.GroupKeyReveal,
			value: encodeGroupKeyReveal(p.groupKeyReveal)
		});
	}
	if (p.altLeaves.length > 0) {
		records.push({
			type: ProofTlvType.AltLeaves,
			value: encodeAltLeaves(p.altLeaves)
		});
	}
	if (p.rootLocatorProof !== undefined) {
		records.push({
			type: ProofTlvType.RootLocatorProof,
			value: encodeInlineVarBytes(encodeMssmtProof(p.rootLocatorProof))
		});
	}
	return Buffer.concat([
		PROOF_MAGIC_BYTES,
		encodeTlvStreamSorted([...records, ...p.unknownOddTypes])
	]);
};

const required = (m: Map<bigint, Buffer>, t: bigint, what: string): Buffer => {
	const v = m.get(t);
	if (v === undefined) throw new TapError(ProofErrorCode.MissingRecord, what);
	return v;
};

/** Decodes a proof. Unknown even types are rejected, unknown odd types kept. */
export const decodeProof = (b: Buffer): Proof => {
	if (
		b.length < PROOF_MAGIC_BYTES.length ||
		!b.subarray(0, 4).equals(PROOF_MAGIC_BYTES)
	) {
		throw new TapError(
			ProofErrorCode.InvalidProofMagic,
			'invalid prefix magic bytes'
		);
	}
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b.subarray(4)),
		KNOWN_PROOF_TYPES
	);

	const header = required(known, ProofTlvType.BlockHeader, 'block header');
	if (header.length !== BLOCK_HEADER_SIZE) {
		throw new TapError(ProofErrorCode.InvalidRecord, 'block header length');
	}
	const p: Proof = {
		version: readU32Exact(
			required(known, ProofTlvType.Version, 'version'),
			'version'
		),
		prevOut: readOutPoint(required(known, ProofTlvType.PrevOut, 'prev out')),
		blockHeader: decodeBlockHeader(header),
		blockHeight: readU32Exact(
			required(known, ProofTlvType.BlockHeight, 'block height'),
			'block height'
		),
		anchorTx: decodeTx(
			checkSize(
				required(known, ProofTlvType.AnchorTx, 'anchor tx'),
				MAX_BLOCK_WEIGHT,
				'anchor tx'
			)
		),
		txMerkleProof: decodeTxMerkleProof(
			checkSize(
				required(known, ProofTlvType.TxMerkleProof, 'tx merkle proof'),
				MAX_RECORD_SIZE,
				'tx merkle proof'
			)
		),
		asset: decodeAsset(required(known, ProofTlvType.AssetLeaf, 'asset')),
		inclusionProof: decodeTaprootProof(
			checkSize(
				required(known, ProofTlvType.InclusionProof, 'inclusion proof'),
				MAX_TAPROOT_PROOF_SIZE_BYTES,
				'inclusion proof'
			)
		),
		exclusionProofs: [],
		additionalInputs: [],
		altLeaves: [],
		unknownOddTypes: unknown
	};
	const excl = known.get(ProofTlvType.ExclusionProofs);
	if (excl !== undefined) p.exclusionProofs = decodeTaprootProofs(excl);
	const splitRoot = known.get(ProofTlvType.SplitRootProof);
	if (splitRoot !== undefined) {
		p.splitRootProof = decodeTaprootProof(
			checkSize(splitRoot, MAX_TAPROOT_PROOF_SIZE_BYTES, 'split root proof')
		);
	}
	const meta = known.get(ProofTlvType.MetaReveal);
	if (meta !== undefined) {
		p.metaReveal = decodeMetaReveal(
			checkSize(meta, META_DATA_MAX_SIZE_BYTES, 'meta reveal')
		);
	}
	const inputs = known.get(ProofTlvType.AdditionalInputs);
	if (inputs !== undefined) p.additionalInputs = decodeAdditionalInputs(inputs);
	const challenge = known.get(ProofTlvType.ChallengeWitness);
	if (challenge !== undefined) p.challengeWitness = decodeTxWitness(challenge);
	const genesis = known.get(ProofTlvType.GenesisReveal);
	if (genesis !== undefined) p.genesisReveal = decodeGenesis(genesis);
	const groupKey = known.get(ProofTlvType.GroupKeyReveal);
	if (groupKey !== undefined) p.groupKeyReveal = decodeGroupKeyReveal(groupKey);
	const alt = known.get(ProofTlvType.AltLeaves);
	if (alt !== undefined) p.altLeaves = decodeAltLeaves(alt);
	const locator = known.get(ProofTlvType.RootLocatorProof);
	if (locator !== undefined) {
		checkSize(locator, MAX_RECORD_SIZE, 'root locator proof');
		p.rootLocatorProof = decodeMssmtProof(
			decodeInlineVarBytes(locator, locator.length, 'root locator proof')
		);
	}
	return p;
};

/** The outpoint of the anchor output that holds the asset. */
export const proofOutPoint = (p: Proof): OutPoint => ({
	hash: txid(p.anchorTx),
	index: p.inclusionProof.outputIndex
});

export const isUnknownTransitionVersion = (p: Proof): boolean =>
	p.version !== TransitionVersion.V0 && p.version !== TransitionVersion.V1;
