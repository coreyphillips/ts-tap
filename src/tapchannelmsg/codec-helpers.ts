import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	u8,
	u32,
	u64,
	U64_MAX,
	type TlvRecord
} from '../encoding';
import { TapError, type TapErrorCode } from '../errors';
import { TapchannelmsgErrorCode } from './errors';
import type { ExtensibleRecord } from './interface';
import { MAX_CHANNEL_PROOF_SIZE } from './interface';

export const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};
export const bound = (bytes: Buffer, limit: number, what: string): Buffer => {
	if (bytes.length > limit)
		fail(
			TapchannelmsgErrorCode.LimitExceeded,
			`${what} exceeds ${limit} bytes`
		);
	return bytes;
};
export const field = (type: bigint | number, value: Buffer): TlvRecord => ({
	type: BigInt(type),
	value
});
export const uint64 = (value: bigint): Buffer => {
	if (typeof value !== 'bigint' || value < 0n || value > U64_MAX)
		fail(TapchannelmsgErrorCode.InvalidAmount, 'expected uint64');
	return u64(value);
};
export const uint32 = (value: number): Buffer => {
	if (!Number.isInteger(value) || value < 0 || value > 0xffffffff)
		fail(TapchannelmsgErrorCode.InvalidRecord, 'expected uint32');
	return u32(value);
};
export const boolean = (value: boolean): Buffer => {
	if (typeof value !== 'boolean')
		fail(TapchannelmsgErrorCode.InvalidRecord, 'expected boolean');
	return u8(value ? 1 : 0);
};
export const readBoolean = (value: Buffer): boolean => {
	if (value.length !== 1 || value[0] > 1)
		fail(TapchannelmsgErrorCode.InvalidRecord, 'expected canonical boolean');
	return value[0] === 1;
};
export const encodeRecords = (
	owner: ExtensibleRecord,
	records: TlvRecord[],
	known: readonly number[] | readonly bigint[]
): Buffer => {
	const knownSet = new Set(known.map(BigInt));
	for (const extra of owner.unknownRecords ?? []) {
		if (knownSet.has(extra.type))
			fail(
				TapchannelmsgErrorCode.InvalidRecord,
				'extension shadows a known field'
			);
		records.push(extra);
	}
	return bound(
		encodeTlvStreamSorted(records),
		MAX_CHANNEL_PROOF_SIZE,
		'channel blob'
	);
};
export const decodeRecords = (
	bytes: Buffer,
	known: readonly number[] | readonly bigint[]
): { fields: Map<bigint, Buffer>; unknownRecords: TlvRecord[] } => {
	const knownSet = new Set(known.map(BigInt));
	const rows = decodeTlvStream(
		bound(bytes, MAX_CHANNEL_PROOF_SIZE, 'channel blob')
	);
	return {
		fields: new Map(
			rows.filter((r) => knownSet.has(r.type)).map((r) => [r.type, r.value])
		),
		unknownRecords: rows.filter((r) => !knownSet.has(r.type))
	};
};
export const required = (
	fields: Map<bigint, Buffer>,
	type: number | bigint
): Buffer => {
	const bytes = fields.get(BigInt(type));
	if (bytes === undefined)
		fail(TapchannelmsgErrorCode.InvalidRecord, `missing channel field ${type}`);
	return bytes!;
};
export const optional = <T>(
	fields: Map<bigint, Buffer>,
	type: number | bigint,
	decode: (bytes: Buffer) => T
): T | undefined => {
	const value = fields.get(BigInt(type));
	return value === undefined ? undefined : decode(value);
};
export const readCount = (
	reader: ByteReader,
	maximum: number,
	what: string
): number => {
	const count = reader.readBigSize();
	if (count > BigInt(maximum))
		fail(TapchannelmsgErrorCode.LimitExceeded, `too many ${what}`);
	return Number(count);
};
export const encodeList = <T>(
	values: readonly T[],
	maximum: number,
	encode: (value: T) => Buffer,
	valueLimit: number
): Buffer => {
	if (values.length > maximum)
		fail(TapchannelmsgErrorCode.LimitExceeded, 'too many list entries');
	const writer = new ByteWriter().writeBigSize(values.length);
	for (const value of values)
		writer.writeVarBytes(bound(encode(value), valueLimit, 'list entry'));
	return bound(writer.toBuffer(), MAX_CHANNEL_PROOF_SIZE, 'list');
};
export const decodeList = <T>(
	bytes: Buffer,
	maximum: number,
	decode: (value: Buffer) => T,
	valueLimit: number
): T[] => {
	const reader = new ByteReader(bound(bytes, MAX_CHANNEL_PROOF_SIZE, 'list'));
	const count = readCount(reader, maximum, 'list entries');
	const result: T[] = [];
	for (let i = 0; i < count; i++)
		result.push(decode(reader.readVarBytes(valueLimit)));
	reader.end();
	return result;
};
export const encodeMap = <T>(
	values: ReadonlyMap<bigint, T>,
	maximum: number,
	encode: (value: T) => Buffer,
	valueLimit: number
): Buffer => {
	if (values.size > maximum)
		fail(TapchannelmsgErrorCode.LimitExceeded, 'too many map entries');
	const writer = new ByteWriter().writeBigSize(values.size);
	for (const [key, value] of values) {
		uint64(key);
		writer
			.writeBigSize(key)
			.writeVarBytes(bound(encode(value), valueLimit, 'map entry'));
	}
	return bound(writer.toBuffer(), MAX_CHANNEL_PROOF_SIZE, 'map');
};
export const decodeMap = <T>(
	bytes: Buffer,
	maximum: number,
	decode: (value: Buffer) => T,
	valueLimit: number
): Map<bigint, T> => {
	const reader = new ByteReader(bound(bytes, MAX_CHANNEL_PROOF_SIZE, 'map'));
	const count = readCount(reader, maximum, 'map entries');
	const result = new Map<bigint, T>();
	for (let i = 0; i < count; i++) {
		const key = reader.readBigSize();
		if (result.has(key))
			fail(TapchannelmsgErrorCode.DuplicateIndex, 'duplicate HTLC index');
		result.set(key, decode(reader.readVarBytes(valueLimit)));
	}
	reader.end();
	return result;
};
export const wrapRecord = (value: Buffer): Buffer =>
	encodeTlvStreamSorted([field(0, value)]);
export const unwrapRecord = (bytes: Buffer): Buffer =>
	required(decodeRecords(bytes, [0]).fields, 0);
