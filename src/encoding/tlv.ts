import { TapError } from '../errors';
import { EncodingErrorCode } from './errors';
import { ByteReader, ByteWriter } from './bytes';

/** lnd's tlv.MaxRecordSize. */
export const MAX_RECORD_SIZE = 65535;

/** One TLV record with its value still encoded. */
export interface TlvRecord {
	type: bigint;
	value: Buffer;
}

/**
 * Encodes records as a TLV stream. Records must already be in strictly
 * increasing type order: sorting here would hide a caller bug that changes
 * the bytes a commitment is computed over.
 */
export const encodeTlvStream = (records: readonly TlvRecord[]): Buffer => {
	const w = new ByteWriter();
	let prev: bigint | undefined;
	for (const r of records) {
		checkOrder(prev, r.type);
		prev = r.type;
		w.writeBigSize(r.type);
		w.writeVarBytes(r.value);
	}
	return w.toBuffer();
};

/** Sorts records by type, then encodes them. */
export const encodeTlvStreamSorted = (records: readonly TlvRecord[]): Buffer =>
	encodeTlvStream(
		[...records].sort((a, b) =>
			a.type < b.type ? -1 : a.type > b.type ? 1 : 0
		)
	);

const checkOrder = (prev: bigint | undefined, type: bigint): void => {
	if (prev === undefined) return;
	if (type === prev) {
		throw new TapError(EncodingErrorCode.TlvDuplicateType, `type ${type}`);
	}
	if (type < prev) {
		throw new TapError(
			EncodingErrorCode.TlvTypeOutOfOrder,
			`type ${type} after ${prev}`
		);
	}
};

/**
 * Decodes a TLV stream.
 *
 * Types must be strictly increasing. When `isKnown` is given, an even type it
 * does not accept is rejected (it's ok to be odd); unknown odd types are
 * returned like any other record so the caller can carry them through a
 * re-encode.
 */
export const decodeTlvStream = (
	buf: Buffer,
	isKnown?: (type: bigint) => boolean
): TlvRecord[] => {
	const r = new ByteReader(buf);
	const out: TlvRecord[] = [];
	let prev: bigint | undefined;
	while (!r.done) {
		const type = r.readBigSize();
		checkOrder(prev, type);
		prev = type;
		const value = r.readVarBytes();
		if (isKnown && type % 2n === 0n && !isKnown(type)) {
			throw new TapError(EncodingErrorCode.TlvUnknownEvenType, `type ${type}`);
		}
		out.push({ type, value });
	}
	return out;
};

/**
 * Splits decoded records into known ones keyed by type and the unknown odd
 * ones, which must be preserved on re-encode.
 */
export const partitionTlv = (
	records: readonly TlvRecord[],
	known: ReadonlySet<bigint>
): { known: Map<bigint, Buffer>; unknown: TlvRecord[] } => {
	const k = new Map<bigint, Buffer>();
	const unknown: TlvRecord[] = [];
	for (const rec of records) {
		if (known.has(rec.type)) {
			k.set(rec.type, rec.value);
		} else if (rec.type % 2n === 0n) {
			throw new TapError(
				EncodingErrorCode.TlvUnknownEvenType,
				`type ${rec.type}`
			);
		} else {
			unknown.push(rec);
		}
	}
	return { known: k, unknown };
};
