import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	readU16Exact,
	readU8Exact,
	u8,
	type TlvRecord
} from '../encoding';
import { parseCompressedPubKey } from '../crypto';
import { decodeProof, encodeProof } from '../mssmt';
import { AssetErrorCode } from './errors';
import {
	AssetLeafType,
	EncodeType,
	MAX_ASSET_NAME_LENGTH,
	WitnessTlvType,
	type Asset,
	type Genesis,
	type OutPoint,
	type PrevId,
	type SplitCommitment,
	type SplitCommitmentRoot,
	type Witness
} from './types';

const MAX_U16 = 0xffff;
/** lnd's tlv.MaxRecordSize, which Go applies to split commitments. */
const MAX_RECORD_SIZE = 65535;

const KNOWN_ASSET_LEAF_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(AssetLeafType)
);

/** Reads a BigSize length then that many bytes, rejecting lengths over max. */
const readInlineVarBytes = (r: ByteReader, max: number): Buffer => {
	const len = r.readBigSize();
	if (len > BigInt(max)) {
		throw new TapError(AssetErrorCode.TooLarge, `bytes: too large: ${len}`);
	}
	return r.readBytes(Number(len));
};

/** Runs `fn` over a record value and requires it to consume every byte. */
const decodeExact = <T>(b: Buffer, fn: (r: ByteReader) => T): T => {
	const r = new ByteReader(b);
	const v = fn(r);
	if (!r.done) {
		throw new TapError(
			AssetErrorCode.InvalidRecord,
			`${r.remaining} unread bytes in record`
		);
	}
	return v;
};

const ZERO_KEY = Buffer.alloc(33);

/** 33-byte key where Go accepts all zeroes as an "empty" key. */
const parseKeyOrZero = (b: Buffer, what: string): Buffer =>
	b.equals(ZERO_KEY) ? Buffer.from(b) : parseCompressedPubKey(b, what);

// Outpoint inside TLV values: hash || big-endian index (not wire order).
const writeOutPoint = (w: ByteWriter, o: OutPoint): void => {
	w.writeBytes(expectLength(o.hash, 32, 'outpoint hash')).writeU32(o.index);
};

const readOutPoint = (r: ByteReader): OutPoint => ({
	hash: r.readBytes(32),
	index: r.readU32()
});

export const encodeGenesis = (g: Genesis): Buffer => {
	const w = new ByteWriter();
	writeOutPoint(w, g.firstPrevOut);
	w.writeVarBytes(Buffer.from(g.tag, 'utf8'));
	w.writeBytes(expectLength(g.metaHash, 32, 'meta hash'));
	w.writeU32(g.outputIndex);
	w.writeU8(g.type);
	return w.toBuffer();
};

export const readGenesis = (r: ByteReader): Genesis => {
	const firstPrevOut = readOutPoint(r);
	const rawTag = readInlineVarBytes(r, MAX_ASSET_NAME_LENGTH);
	const tag = rawTag.toString('utf8');
	// Malformed UTF-8 would come back re-encoded and change the asset ID.
	if (!Buffer.from(tag, 'utf8').equals(rawTag)) {
		throw new TapError(AssetErrorCode.InvalidRecord, 'tag is not valid UTF-8');
	}
	const metaHash = r.readBytes(32);
	const outputIndex = r.readU32();
	const type = r.readU8();
	return { firstPrevOut, tag, metaHash, outputIndex, type };
};

export const decodeGenesis = (b: Buffer): Genesis =>
	decodeExact(b, readGenesis);

export const encodePrevId = (p: PrevId): Buffer => {
	const w = new ByteWriter();
	writeOutPoint(w, p.outPoint);
	w.writeBytes(expectLength(p.id, 32, 'asset id'));
	w.writeBytes(expectLength(p.scriptKey, 33, 'prev id script key'));
	return w.toBuffer();
};

export const decodePrevId = (b: Buffer): PrevId =>
	decodeExact(b, (r) => ({
		outPoint: readOutPoint(r),
		id: r.readBytes(32),
		scriptKey: parseKeyOrZero(r.readBytes(33), 'prev id script key')
	}));

export const encodeTxWitness = (stack: readonly Buffer[]): Buffer => {
	const w = new ByteWriter().writeBigSize(stack.length);
	for (const item of stack) w.writeVarBytes(item);
	return w.toBuffer();
};

export const decodeTxWitness = (b: Buffer): Buffer[] =>
	decodeExact(b, (r) => {
		const n = r.readBigSize();
		if (n > BigInt(MAX_U16)) {
			throw new TapError(AssetErrorCode.TooManyInputs, `${n} witness elements`);
		}
		const out: Buffer[] = [];
		for (let i = 0; i < Number(n); i++)
			out.push(readInlineVarBytes(r, MAX_U16));
		return out;
	});

export const encodeSplitCommitment = (sc: SplitCommitment): Buffer =>
	new ByteWriter()
		.writeVarBytes(encodeProof(sc.proof))
		.writeVarBytes(encodeAsset(sc.rootAsset))
		.toBuffer();

export const decodeSplitCommitment = (b: Buffer): SplitCommitment => {
	if (b.length > MAX_RECORD_SIZE) {
		throw new TapError(AssetErrorCode.TooLarge, 'split commitment record');
	}
	return decodeExact(b, (r) => {
		const proofBytes = readInlineVarBytes(r, b.length);
		const rootAssetBytes = readInlineVarBytes(r, b.length);
		const rootAsset = decodeAsset(rootAssetBytes);
		return { proof: decodeProof(proofBytes), rootAsset };
	});
};

/**
 * Encodes an asset witness as a TLV stream. `Segwit` leaves out the witness
 * stack but keeps the prev ID and split commitment.
 */
export const encodeWitness = (
	wit: Witness,
	encodeType: EncodeType = EncodeType.Normal
): Buffer => {
	const records: TlvRecord[] = [];
	if (wit.prevId) {
		records.push({
			type: WitnessTlvType.PrevId,
			value: encodePrevId(wit.prevId)
		});
	}
	if (wit.txWitness.length > 0 && encodeType === EncodeType.Normal) {
		records.push({
			type: WitnessTlvType.TxWitness,
			value: encodeTxWitness(wit.txWitness)
		});
	}
	if (wit.splitCommitment) {
		records.push({
			type: WitnessTlvType.SplitCommitment,
			value: encodeSplitCommitment(wit.splitCommitment)
		});
	}
	return encodeTlvStreamSorted(records);
};

/**
 * Decodes an asset witness. Like Go, which decodes witnesses with a plain
 * stream rather than a strict one, unknown types are skipped.
 */
export const decodeWitness = (b: Buffer): Witness => {
	const wit: Witness = { txWitness: [] };
	for (const rec of decodeTlvStream(b)) {
		switch (rec.type) {
			case WitnessTlvType.PrevId:
				wit.prevId = decodePrevId(rec.value);
				break;
			case WitnessTlvType.TxWitness:
				wit.txWitness = decodeTxWitness(rec.value);
				break;
			case WitnessTlvType.SplitCommitment:
				wit.splitCommitment = decodeSplitCommitment(rec.value);
				break;
		}
	}
	return wit;
};

export const encodePrevWitnesses = (
	witnesses: readonly Witness[],
	encodeType: EncodeType = EncodeType.Normal
): Buffer => {
	const w = new ByteWriter().writeBigSize(witnesses.length);
	for (const wit of witnesses) w.writeVarBytes(encodeWitness(wit, encodeType));
	return w.toBuffer();
};

export const decodePrevWitnesses = (b: Buffer): Witness[] =>
	decodeExact(b, (r) => {
		const n = r.readBigSize();
		if (n > BigInt(MAX_U16)) {
			throw new TapError(AssetErrorCode.TooManyInputs, `${n} witnesses`);
		}
		const out: Witness[] = [];
		for (let i = 0; i < Number(n); i++) {
			out.push(decodeWitness(readInlineVarBytes(r, MAX_U16)));
		}
		return out;
	});

export const encodeSplitCommitmentRoot = (n: SplitCommitmentRoot): Buffer =>
	new ByteWriter()
		.writeBytes(expectLength(n.hash, 32, 'split commitment root hash'))
		.writeU64(n.sum)
		.toBuffer();

export const decodeSplitCommitmentRoot = (b: Buffer): SplitCommitmentRoot => {
	expectLength(b, 40, 'split commitment root');
	return { hash: Buffer.from(b.subarray(0, 32)), sum: b.readBigUInt64BE(32) };
};

const bigSize = (v: bigint): Buffer =>
	new ByteWriter().writeBigSize(v).toBuffer();
const readBigSizeExact = (b: Buffer): bigint =>
	decodeExact(b, (r) => r.readBigSize());

/** The records an asset encodes to, unknown odd types included, unsorted. */
const assetRecords = (a: Asset, encodeType: EncodeType): TlvRecord[] => {
	const records: TlvRecord[] = [
		{ type: AssetLeafType.Version, value: u8(a.version) },
		{ type: AssetLeafType.Genesis, value: encodeGenesis(a.genesis) },
		{ type: AssetLeafType.Type, value: u8(a.genesis.type) },
		{ type: AssetLeafType.Amount, value: bigSize(a.amount) }
	];
	if (a.lockTime > 0n) {
		records.push({ type: AssetLeafType.LockTime, value: bigSize(a.lockTime) });
	}
	if (a.relativeLockTime > 0n) {
		records.push({
			type: AssetLeafType.RelativeLockTime,
			value: bigSize(a.relativeLockTime)
		});
	}
	if (a.prevWitnesses.length > 0) {
		records.push({
			type: AssetLeafType.PrevWitness,
			value: encodePrevWitnesses(a.prevWitnesses, encodeType)
		});
	}
	if (a.splitCommitmentRoot) {
		records.push({
			type: AssetLeafType.SplitCommitmentRoot,
			value: encodeSplitCommitmentRoot(a.splitCommitmentRoot)
		});
	}
	const sv = Buffer.alloc(2);
	sv.writeUInt16BE(a.scriptVersion);
	records.push({ type: AssetLeafType.ScriptVersion, value: sv });
	records.push({
		type: AssetLeafType.ScriptKey,
		value: expectLength(a.scriptKey, 33, 'script key')
	});
	if (a.groupKey) {
		records.push({
			type: AssetLeafType.GroupKey,
			value: expectLength(a.groupKey.groupPubKey, 33, 'group key')
		});
	}
	return records.concat(a.unknownOddTypes);
};

/** Encodes an asset as a TLV stream, the form used in proofs. */
export const encodeAsset = (a: Asset): Buffer =>
	encodeTlvStreamSorted(assetRecords(a, EncodeType.Normal));

/**
 * Encodes an asset without witness stacks. A V1 asset is committed to in
 * this form, so a re-signed transfer doesn't change the commitment.
 */
export const encodeAssetNoWitness = (a: Asset): Buffer =>
	encodeTlvStreamSorted(assetRecords(a, EncodeType.Segwit));

/**
 * Decodes an asset TLV stream. Unknown even types are rejected and unknown
 * odd types are kept so the asset re-encodes to the same bytes.
 */
export const decodeAsset = (b: Buffer): Asset => {
	const a: Partial<Asset> = {
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [],
		scriptVersion: 0,
		unknownOddTypes: []
	};
	let genesis: Genesis | undefined;
	let type: number | undefined;
	for (const rec of decodeTlvStream(b, (t) => KNOWN_ASSET_LEAF_TYPES.has(t))) {
		const v = rec.value;
		switch (rec.type) {
			case AssetLeafType.Version:
				a.version = readU8Exact(v, 'version');
				break;
			case AssetLeafType.Genesis:
				genesis = decodeGenesis(v);
				break;
			case AssetLeafType.Type:
				type = readU8Exact(v, 'type');
				break;
			case AssetLeafType.Amount:
				a.amount = readBigSizeExact(v);
				break;
			case AssetLeafType.LockTime:
				a.lockTime = readBigSizeExact(v);
				break;
			case AssetLeafType.RelativeLockTime:
				a.relativeLockTime = readBigSizeExact(v);
				break;
			case AssetLeafType.PrevWitness:
				a.prevWitnesses = decodePrevWitnesses(v);
				break;
			case AssetLeafType.SplitCommitmentRoot:
				a.splitCommitmentRoot = decodeSplitCommitmentRoot(v);
				break;
			case AssetLeafType.ScriptVersion:
				a.scriptVersion = readU16Exact(v, 'script version');
				break;
			case AssetLeafType.ScriptKey:
				a.scriptKey = parseKeyOrZero(
					expectLength(v, 33, 'script key'),
					'script key'
				);
				break;
			case AssetLeafType.GroupKey:
				a.groupKey = {
					groupPubKey: parseKeyOrZero(
						expectLength(v, 33, 'group key'),
						'group key'
					)
				};
				break;
			default:
				a.unknownOddTypes!.push(rec);
		}
	}
	const missing = (what: string): TapError =>
		new TapError(AssetErrorCode.MissingRecord, what);
	if (a.version === undefined) throw missing('version');
	if (!genesis) throw missing('genesis');
	if (a.amount === undefined) throw missing('amount');
	if (!a.scriptKey) throw missing('script key');
	// Go's asset embeds Genesis, so the type record overwrites the type the
	// genesis record carried.
	if (type !== undefined) genesis.type = type;
	return { ...(a as Asset), genesis };
};
