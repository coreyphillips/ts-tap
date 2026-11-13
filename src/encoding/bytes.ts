import { TapError } from '../errors';
import { EncodingErrorCode } from './errors';
import { bigSizeLength, decodeBigSize, encodeBigSize } from './bigsize';

export const U64_MAX = (1n << 64n) - 1n;

// Node's writeUInt* would store 1.5 as 1 and NaN as 0, and throws its own
// RangeError for out-of-range values.
const checkUint = (v: number, max: number, name: string): void => {
	if (!Number.isInteger(v) || v < 0 || v > max) {
		throw new TapError(
			EncodingErrorCode.IntegerOverflow,
			`${v} is not a ${name}`
		);
	}
};

const checkU64 = (v: bigint): void => {
	if (v < 0n || v > U64_MAX) {
		throw new TapError(
			EncodingErrorCode.IntegerOverflow,
			`${v} is not a uint64`
		);
	}
};

/** Sequential big-endian reader over a buffer. Every read is bounds checked. */
export class ByteReader {
	readonly buf: Buffer;
	offset: number;

	constructor(buf: Buffer, offset = 0) {
		this.buf = buf;
		this.offset = offset;
	}

	get remaining(): number {
		return this.buf.length - this.offset;
	}

	get done(): boolean {
		return this.offset >= this.buf.length;
	}

	private need(n: number): void {
		if (n < 0 || this.remaining < n) {
			throw new TapError(
				EncodingErrorCode.Truncated,
				`need ${n} bytes, have ${this.remaining}`
			);
		}
	}

	readU8(): number {
		this.need(1);
		return this.buf[this.offset++];
	}

	readU16(): number {
		this.need(2);
		const v = this.buf.readUInt16BE(this.offset);
		this.offset += 2;
		return v;
	}

	readU32(): number {
		this.need(4);
		const v = this.buf.readUInt32BE(this.offset);
		this.offset += 4;
		return v;
	}

	readU32LE(): number {
		this.need(4);
		const v = this.buf.readUInt32LE(this.offset);
		this.offset += 4;
		return v;
	}

	readU64(): bigint {
		this.need(8);
		const v = this.buf.readBigUInt64BE(this.offset);
		this.offset += 8;
		return v;
	}

	readBytes(n: number): Buffer {
		this.need(n);
		const v = Buffer.from(this.buf.subarray(this.offset, this.offset + n));
		this.offset += n;
		return v;
	}

	readRest(): Buffer {
		return this.readBytes(this.remaining);
	}

	readBigSize(): bigint {
		const { value, size } = decodeBigSize(this.buf, this.offset);
		this.offset += size;
		return value;
	}

	/** Reads a BigSize length followed by that many bytes. */
	readVarBytes(max?: number): Buffer {
		const len = this.readBigSize();
		if (max !== undefined && len > BigInt(max)) {
			throw new TapError(
				EncodingErrorCode.InvalidLength,
				`var bytes length ${len} exceeds ${max}`
			);
		}
		if (len > BigInt(this.remaining)) {
			throw new TapError(
				EncodingErrorCode.Truncated,
				`var bytes length ${len}, have ${this.remaining}`
			);
		}
		return this.readBytes(Number(len));
	}

	/** Throws if any bytes are left. */
	end(): void {
		if (!this.done) {
			throw new TapError(
				EncodingErrorCode.TrailingBytes,
				`${this.remaining} trailing bytes`
			);
		}
	}
}

/** Accumulates big-endian encoded values. */
export class ByteWriter {
	private readonly parts: Buffer[] = [];

	writeU8(v: number): this {
		checkUint(v, 0xff, 'uint8');
		const b = Buffer.alloc(1);
		b.writeUInt8(v);
		this.parts.push(b);
		return this;
	}

	writeU16(v: number): this {
		checkUint(v, 0xffff, 'uint16');
		const b = Buffer.alloc(2);
		b.writeUInt16BE(v);
		this.parts.push(b);
		return this;
	}

	writeU32(v: number): this {
		checkUint(v, 0xffffffff, 'uint32');
		const b = Buffer.alloc(4);
		b.writeUInt32BE(v);
		this.parts.push(b);
		return this;
	}

	writeU32LE(v: number): this {
		checkUint(v, 0xffffffff, 'uint32');
		const b = Buffer.alloc(4);
		b.writeUInt32LE(v);
		this.parts.push(b);
		return this;
	}

	writeU64(v: bigint): this {
		checkU64(v);
		const b = Buffer.alloc(8);
		b.writeBigUInt64BE(v);
		this.parts.push(b);
		return this;
	}

	writeBytes(b: Uint8Array): this {
		this.parts.push(Buffer.from(b));
		return this;
	}

	writeBigSize(v: bigint | number): this {
		this.parts.push(encodeBigSize(v));
		return this;
	}

	/** Writes a BigSize length followed by the bytes. */
	writeVarBytes(b: Uint8Array): this {
		this.writeBigSize(b.length);
		return this.writeBytes(b);
	}

	toBuffer(): Buffer {
		return Buffer.concat(this.parts);
	}
}

export const u8 = (v: number): Buffer => new ByteWriter().writeU8(v).toBuffer();
export const u16 = (v: number): Buffer =>
	new ByteWriter().writeU16(v).toBuffer();
export const u32 = (v: number): Buffer =>
	new ByteWriter().writeU32(v).toBuffer();
export const u64 = (v: bigint): Buffer =>
	new ByteWriter().writeU64(v).toBuffer();
export const varBytes = (b: Uint8Array): Buffer =>
	new ByteWriter().writeVarBytes(b).toBuffer();
export const varBytesLength = (b: Uint8Array): number =>
	bigSizeLength(b.length) + b.length;

/** Decodes a fixed-size value, rejecting any other length. */
export const expectLength = (b: Buffer, n: number, what: string): Buffer => {
	if (b.length !== n) {
		throw new TapError(
			EncodingErrorCode.InvalidLength,
			`${what}: expected ${n} bytes, got ${b.length}`
		);
	}
	return b;
};

export const readU8Exact = (b: Buffer, what: string): number =>
	expectLength(b, 1, what)[0];
export const readU16Exact = (b: Buffer, what: string): number =>
	expectLength(b, 2, what).readUInt16BE(0);
export const readU32Exact = (b: Buffer, what: string): number =>
	expectLength(b, 4, what).readUInt32BE(0);
export const readU64Exact = (b: Buffer, what: string): bigint =>
	expectLength(b, 8, what).readBigUInt64BE(0);
