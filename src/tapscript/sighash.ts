import { TapError } from '../errors';
import { sha256, taggedHash } from '../encoding';
import type { MsgTx, TxOut } from '../proof/tx';
import { ScriptErrorCode } from './script-errors';

export const SigHashType = {
	Default: 0x00,
	All: 0x01,
	None: 0x02,
	Single: 0x03,
	AnyOneCanPay: 0x80
} as const;

/** The leaf version of BIP 342 tapscript. */
export const TAPSCRIPT_LEAF_VERSION = 0xc0;

/** The code separator position signed when none has run. */
export const NO_CODE_SEPARATOR = 0xffffffff;

export interface TaprootSigHashOptions {
	/** The annex, with its 0x50 prefix, when the witness carries one. */
	annex?: Buffer;
	/** Set for a script path spend: the BIP 341 hash of the leaf. */
	leafHash?: Buffer;
	/** Opcode position of the last executed OP_CODESEPARATOR. */
	codeSepPos?: number;
}

/** Bitcoin CompactSize. */
export const compactSize = (n: number): Buffer => {
	if (n < 0xfd) return Buffer.from([n]);
	if (n <= 0xffff) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16LE(n, 1);
		return b;
	}
	if (n <= 0xffffffff) {
		const b = Buffer.alloc(5);
		b[0] = 0xfe;
		b.writeUInt32LE(n, 1);
		return b;
	}
	const b = Buffer.alloc(9);
	b[0] = 0xff;
	b.writeBigUInt64LE(BigInt(n), 1);
	return b;
};

const u32le = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32LE(n >>> 0);
	return b;
};

const i32le = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeInt32LE(n | 0);
	return b;
};

const u64le = (n: bigint): Buffer => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64LE(n);
	return b;
};

const serializeTxOut = (o: TxOut): Buffer =>
	Buffer.concat([u64le(o.value), compactSize(o.pkScript.length), o.pkScript]);

/** BIP 341 TapLeaf hash of a script. */
export const tapLeafHash = (
	script: Buffer,
	leafVersion = TAPSCRIPT_LEAF_VERSION
): Buffer =>
	taggedHash(
		'TapLeaf',
		Buffer.from([leafVersion]),
		compactSize(script.length),
		script
	);

/** BIP 341 TapBranch hash; the children are sorted first. */
export const tapBranchHash = (a: Buffer, b: Buffer): Buffer =>
	Buffer.compare(a, b) < 0
		? taggedHash('TapBranch', a, b)
		: taggedHash('TapBranch', b, a);

/** Whether `hashType` is one of the six BIP 341 types. */
export const isValidTaprootSigHash = (hashType: number): boolean =>
	hashType === SigHashType.Default ||
	hashType === SigHashType.All ||
	hashType === SigHashType.None ||
	hashType === SigHashType.Single ||
	hashType === (SigHashType.AnyOneCanPay | SigHashType.All) ||
	hashType === (SigHashType.AnyOneCanPay | SigHashType.None) ||
	hashType === (SigHashType.AnyOneCanPay | SigHashType.Single);

/**
 * The BIP 341 signature message hash for input `inputIndex`. `prevOuts` holds
 * the output each input spends, in input order.
 */
export const taprootSigHash = (
	tx: MsgTx,
	prevOuts: TxOut[],
	inputIndex: number,
	hashType: number,
	opts: TaprootSigHashOptions = {}
): Buffer => {
	if (!isValidTaprootSigHash(hashType)) {
		throw new TapError(
			ScriptErrorCode.InvalidSigHashType,
			`invalid taproot sighash type: ${hashType}`
		);
	}
	if (inputIndex < 0 || inputIndex >= tx.txIn.length) {
		throw new TapError(
			ScriptErrorCode.InvalidIndex,
			`input index ${inputIndex} out of range`
		);
	}
	if (prevOuts.length !== tx.txIn.length) {
		throw new TapError(
			ScriptErrorCode.PrevOutMismatch,
			`${prevOuts.length} prevouts for ${tx.txIn.length} inputs`
		);
	}

	const anyoneCanPay = (hashType & SigHashType.AnyOneCanPay) !== 0;
	const outType = hashType & 0x03;
	const isNone = outType === SigHashType.None;
	const isSingle = outType === SigHashType.Single;

	const parts: Buffer[] = [
		Buffer.from([0x00, hashType]),
		i32le(tx.version),
		u32le(tx.lockTime)
	];

	if (!anyoneCanPay) {
		parts.push(
			sha256(
				...tx.txIn.map((i) =>
					Buffer.concat([i.prevOut.hash, u32le(i.prevOut.index)])
				)
			),
			sha256(...prevOuts.map((o) => u64le(o.value))),
			sha256(
				...prevOuts.map((o) =>
					Buffer.concat([compactSize(o.pkScript.length), o.pkScript])
				)
			),
			sha256(...tx.txIn.map((i) => u32le(i.sequence)))
		);
	}
	if (!isNone && !isSingle) {
		parts.push(sha256(...tx.txOut.map(serializeTxOut)));
	}

	const extFlag = opts.leafHash ? 1 : 0;
	parts.push(Buffer.from([extFlag * 2 + (opts.annex ? 1 : 0)]));

	if (anyoneCanPay) {
		const txIn = tx.txIn[inputIndex];
		const prev = prevOuts[inputIndex];
		parts.push(
			txIn.prevOut.hash,
			u32le(txIn.prevOut.index),
			u64le(prev.value),
			compactSize(prev.pkScript.length),
			prev.pkScript,
			u32le(txIn.sequence)
		);
	} else {
		parts.push(u32le(inputIndex));
	}

	if (opts.annex) {
		parts.push(sha256(compactSize(opts.annex.length), opts.annex));
	}

	if (isSingle) {
		if (inputIndex >= tx.txOut.length) {
			throw new TapError(
				ScriptErrorCode.InvalidSigHashSingleIndex,
				`SIGHASH_SINGLE input ${inputIndex} has no matching output`
			);
		}
		parts.push(sha256(serializeTxOut(tx.txOut[inputIndex])));
	}

	if (opts.leafHash) {
		parts.push(
			opts.leafHash,
			Buffer.from([0x00]),
			u32le(opts.codeSepPos ?? NO_CODE_SEPARATOR)
		);
	}

	return taggedHash('TapSighash', ...parts);
};
