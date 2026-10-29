import { TapError } from '../errors';
import { EncodingErrorCode } from './errors';

const U64_MAX = (1n << 64n) - 1n;

/** Number of bytes `encodeBigSize(v)` produces. */
export const bigSizeLength = (v: bigint | number): number => {
	const n = BigInt(v);
	if (n < 0xfdn) return 1;
	if (n <= 0xffffn) return 3;
	if (n <= 0xffffffffn) return 5;
	return 9;
};

/** BOLT 1 BigSize: a big-endian varint with a one byte discriminant. */
export const encodeBigSize = (v: bigint | number): Buffer => {
	const n = BigInt(v);
	if (n < 0n || n > U64_MAX) {
		throw new TapError(
			EncodingErrorCode.IntegerOverflow,
			`${n} is not a uint64`
		);
	}
	if (n < 0xfdn) return Buffer.from([Number(n)]);
	if (n <= 0xffffn) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16BE(Number(n), 1);
		return b;
	}
	if (n <= 0xffffffffn) {
		const b = Buffer.alloc(5);
		b[0] = 0xfe;
		b.writeUInt32BE(Number(n), 1);
		return b;
	}
	const b = Buffer.alloc(9);
	b[0] = 0xff;
	b.writeBigUInt64BE(n, 1);
	return b;
};

/**
 * Decodes a BigSize at `offset`. Rejects truncated input and any value that
 * was not encoded in its shortest form.
 */
export const decodeBigSize = (
	buf: Uint8Array,
	offset = 0
): { value: bigint; size: number } => {
	const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
	const truncated = (): TapError =>
		new TapError(EncodingErrorCode.Truncated, 'bigsize');
	if (offset >= b.length) throw truncated();
	const d = b[offset];
	const nonMinimal = (): TapError =>
		new TapError(
			EncodingErrorCode.NonMinimalBigSize,
			'decoded bigsize is not canonical'
		);
	if (d < 0xfd) return { value: BigInt(d), size: 1 };
	if (d === 0xfd) {
		if (b.length - offset < 3) throw truncated();
		const v = b.readUInt16BE(offset + 1);
		if (v < 0xfd) throw nonMinimal();
		return { value: BigInt(v), size: 3 };
	}
	if (d === 0xfe) {
		if (b.length - offset < 5) throw truncated();
		const v = b.readUInt32BE(offset + 1);
		if (v < 0x10000) throw nonMinimal();
		return { value: BigInt(v), size: 5 };
	}
	if (b.length - offset < 9) throw truncated();
	const v = b.readBigUInt64BE(offset + 1);
	if (v < 0x100000000n) throw nonMinimal();
	return { value: v, size: 9 };
};
