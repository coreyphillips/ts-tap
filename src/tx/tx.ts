import { TapError } from '../errors';
import { ByteReader, ByteWriter, expectLength, sha256 } from '../encoding';
import type { OutPoint } from '../asset/types';
// InvalidTx keeps its proof code, which callers already match on. The errors
// file has no imports, so this does not pull the proof layer in.
// eslint-disable-next-line no-restricted-imports
import { ProofErrorCode } from '../proof/errors';

/** A transaction input. `prevOut.hash` is in wire byte order. */
export interface TxIn {
	prevOut: OutPoint;
	signatureScript: Buffer;
	/** Witness stack; empty when the input has none. */
	witness: Buffer[];
	sequence: number;
}

export interface TxOut {
	value: bigint;
	pkScript: Buffer;
}

/** A Bitcoin transaction, as btcd's wire.MsgTx. */
export interface MsgTx {
	/** Signed 32-bit version, as in btcd. */
	version: number;
	txIn: TxIn[];
	txOut: TxOut[];
	lockTime: number;
}

/** An 80-byte block header. Hashes are in wire byte order. */
export interface BlockHeader {
	version: number;
	prevBlock: Buffer;
	merkleRoot: Buffer;
	/** Unix seconds. */
	timestamp: number;
	bits: number;
	nonce: number;
}

export interface MsgBlock {
	header: BlockHeader;
	transactions: MsgTx[];
}

/** wire.MaxBlockHeaderPayload. */
export const BLOCK_HEADER_SIZE = 80;

/** blockchain.MaxBlockWeight, the limit Go applies to an anchor tx record. */
export const MAX_BLOCK_WEIGHT = 4_000_000;

// btcd's limits on the counts a transaction may claim, which bound memory
// before the bytes are read.
const MAX_WITNESS_ITEMS_PER_INPUT = 4_000_000;
const MAX_WITNESS_ITEM_SIZE = 4_000_000;
const MAX_MESSAGE_PAYLOAD = 32 * 1024 * 1024;

const invalidTx = (msg: string): TapError =>
	new TapError(ProofErrorCode.InvalidTx, msg);

/** Bitcoin CompactSize, little-endian. */
const writeVarInt = (w: ByteWriter, n: number): void => {
	if (n < 0xfd) {
		w.writeU8(n);
	} else if (n <= 0xffff) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16LE(n, 1);
		w.writeBytes(b);
	} else if (n <= 0xffffffff) {
		const b = Buffer.alloc(5);
		b[0] = 0xfe;
		b.writeUInt32LE(n, 1);
		w.writeBytes(b);
	} else {
		const b = Buffer.alloc(9);
		b[0] = 0xff;
		b.writeBigUInt64LE(BigInt(n), 1);
		w.writeBytes(b);
	}
};

/** Reads a canonical CompactSize, as btcd's wire.ReadVarInt. */
const readVarInt = (r: ByteReader): number => {
	const d = r.readU8();
	let v: number;
	let min: number;
	if (d < 0xfd) {
		return d;
	} else if (d === 0xfd) {
		v = r.readBytes(2).readUInt16LE(0);
		min = 0xfd;
	} else if (d === 0xfe) {
		v = r.readBytes(4).readUInt32LE(0);
		min = 0x10000;
	} else {
		const big = r.readBytes(8).readBigUInt64LE(0);
		if (big < 0x100000000n) throw invalidTx('non-canonical varint');
		if (big > BigInt(Number.MAX_SAFE_INTEGER))
			throw invalidTx('varint too large');
		return Number(big);
	}
	if (v < min) throw invalidTx('non-canonical varint');
	return v;
};

const writeVarBytes = (w: ByteWriter, b: Buffer): void => {
	writeVarInt(w, b.length);
	w.writeBytes(b);
};

const readVarBytes = (r: ByteReader, max: number, what: string): Buffer => {
	const n = readVarInt(r);
	if (n > max) throw invalidTx(`${what} too large: ${n}`);
	return r.readBytes(n);
};

const hasWitness = (tx: MsgTx): boolean =>
	tx.txIn.some((i) => i.witness.length > 0);

/**
 * Serializes `tx`. With `withWitness`, the segwit marker and witnesses are
 * written if any input has a witness, as btcd's MsgTx.Serialize does.
 */
export const encodeTx = (tx: MsgTx, withWitness = true): Buffer => {
	const w = new ByteWriter();
	const segwit = withWitness && hasWitness(tx);
	const v = Buffer.alloc(4);
	v.writeInt32LE(tx.version);
	w.writeBytes(v);
	if (segwit) w.writeU8(0).writeU8(1);
	writeVarInt(w, tx.txIn.length);
	for (const i of tx.txIn) {
		w.writeBytes(expectLength(i.prevOut.hash, 32, 'prev out hash'));
		w.writeU32LE(i.prevOut.index);
		writeVarBytes(w, i.signatureScript);
		w.writeU32LE(i.sequence);
	}
	writeVarInt(w, tx.txOut.length);
	for (const o of tx.txOut) {
		const b = Buffer.alloc(8);
		b.writeBigInt64LE(o.value);
		w.writeBytes(b);
		writeVarBytes(w, o.pkScript);
	}
	if (segwit) {
		for (const i of tx.txIn) {
			writeVarInt(w, i.witness.length);
			for (const item of i.witness) writeVarBytes(w, item);
		}
	}
	w.writeU32LE(tx.lockTime);
	return w.toBuffer();
};

/** Reads one transaction, accepting both legacy and segwit serialization. */
export const readTx = (r: ByteReader): MsgTx => {
	const version = r.readBytes(4).readInt32LE(0);
	let count = readVarInt(r);
	let segwit = false;
	if (count === 0) {
		const flag = r.readU8();
		if (flag !== 0x01) throw invalidTx(`witness tx but flag byte is ${flag}`);
		segwit = true;
		count = readVarInt(r);
	}
	// The smallest input is 41 bytes and the smallest output 9.
	if (count > r.remaining / 41) throw invalidTx(`too many inputs: ${count}`);
	const txIn: TxIn[] = [];
	for (let k = 0; k < count; k++) {
		const hash = r.readBytes(32);
		const index = r.readU32LE();
		const signatureScript = readVarBytes(
			r,
			MAX_MESSAGE_PAYLOAD,
			'signature script'
		);
		const sequence = r.readU32LE();
		txIn.push({
			prevOut: { hash, index },
			signatureScript,
			witness: [],
			sequence
		});
	}
	const outCount = readVarInt(r);
	if (outCount > r.remaining / 9)
		throw invalidTx(`too many outputs: ${outCount}`);
	const txOut: TxOut[] = [];
	for (let k = 0; k < outCount; k++) {
		const value = r.readBytes(8).readBigInt64LE(0);
		const pkScript = readVarBytes(r, MAX_MESSAGE_PAYLOAD, 'pk script');
		txOut.push({ value, pkScript });
	}
	if (segwit) {
		for (const i of txIn) {
			const n = readVarInt(r);
			if (n > MAX_WITNESS_ITEMS_PER_INPUT || n > r.remaining) {
				throw invalidTx(`too many witness items: ${n}`);
			}
			for (let k = 0; k < n; k++) {
				i.witness.push(readVarBytes(r, MAX_WITNESS_ITEM_SIZE, 'witness item'));
			}
		}
		if (txIn.every((i) => i.witness.length === 0)) {
			throw invalidTx('witness flag set but tx has no witnesses');
		}
	}
	const lockTime = r.readU32LE();
	return { version, txIn, txOut, lockTime };
};

/** Decodes a transaction that must span all of `b`. */
export const decodeTx = (b: Buffer): MsgTx => {
	const r = new ByteReader(b);
	const tx = readTx(r);
	if (!r.done) throw invalidTx(`${r.remaining} trailing bytes after tx`);
	return tx;
};

const doubleSha256 = (b: Uint8Array): Buffer => sha256(sha256(b));

/** The txid in wire byte order (reverse of the usual display). */
export const txid = (tx: MsgTx): Buffer => doubleSha256(encodeTx(tx, false));

/**
 * The virtual size of a transaction in vB, as BIP 141: a quarter of its
 * weight, rounded up. Only a signed transaction has its final size.
 */
export const txVsize = (tx: MsgTx): number =>
	Math.ceil((encodeTx(tx, false).length * 3 + encodeTx(tx, true).length) / 4);

export const encodeBlockHeader = (h: BlockHeader): Buffer => {
	const b = Buffer.alloc(BLOCK_HEADER_SIZE);
	b.writeInt32LE(h.version, 0);
	expectLength(h.prevBlock, 32, 'prev block').copy(b, 4);
	expectLength(h.merkleRoot, 32, 'merkle root').copy(b, 36);
	b.writeUInt32LE(h.timestamp, 68);
	b.writeUInt32LE(h.bits, 72);
	b.writeUInt32LE(h.nonce, 76);
	return b;
};

export const readBlockHeader = (r: ByteReader): BlockHeader => {
	const b = r.readBytes(BLOCK_HEADER_SIZE);
	return {
		version: b.readInt32LE(0),
		prevBlock: Buffer.from(b.subarray(4, 36)),
		merkleRoot: Buffer.from(b.subarray(36, 68)),
		timestamp: b.readUInt32LE(68),
		bits: b.readUInt32LE(72),
		nonce: b.readUInt32LE(76)
	};
};

export const decodeBlockHeader = (b: Buffer): BlockHeader => {
	if (b.length !== BLOCK_HEADER_SIZE) {
		throw invalidTx(`block header must be 80 bytes, got ${b.length}`);
	}
	return readBlockHeader(new ByteReader(b));
};

/** The block hash in wire byte order. */
export const blockHash = (h: BlockHeader): Buffer =>
	doubleSha256(encodeBlockHeader(h));

/** Decodes a serialized block: header, tx count, transactions. */
export const decodeBlock = (b: Buffer): MsgBlock => {
	const r = new ByteReader(b);
	const header = readBlockHeader(r);
	const n = readVarInt(r);
	if (n > r.remaining / 10) throw invalidTx(`too many transactions: ${n}`);
	const transactions: MsgTx[] = [];
	for (let k = 0; k < n; k++) transactions.push(readTx(r));
	if (!r.done) throw invalidTx(`${r.remaining} trailing bytes after block`);
	return { header, transactions };
};

/** Whether any input of `tx` spends `prevOut`. */
export const txSpendsPrevOut = (tx: MsgTx, prevOut: OutPoint): boolean =>
	tx.txIn.some(
		(i) =>
			i.prevOut.index === prevOut.index && i.prevOut.hash.equals(prevOut.hash)
	);
