import { TapError } from '../errors';
import {
	expectLength,
	readU8Exact,
	readU64Exact,
	u8,
	u64
} from '../encoding/bytes';
import {
	decodeTlvStream,
	encodeTlvStreamSorted,
	partitionTlv
} from '../encoding/tlv';
import type { TlvRecord } from '../encoding/tlv';
import { parseCompressedPubKey } from '../crypto/keys';
import { RfqErrorCode } from './errors';
import {
	MAX_ORACLE_METADATA,
	MAX_RFQ_PAYLOAD,
	RFQ_MESSAGE_VERSION
} from './interface';
import type {
	AssetSpecifier,
	QuoteAccept,
	QuoteReject,
	QuoteRequest
} from './interface';
import { validateFixedPoint } from './math';
import type { FixedPoint } from './math';

const REQUEST_TYPES = new Set([
	0n,
	2n,
	4n,
	6n,
	9n,
	11n,
	13n,
	15n,
	16n,
	19n,
	21n,
	23n,
	25n,
	27n,
	29n,
	31n
]);
const ACCEPT_TYPES = new Set([0n, 2n, 4n, 6n, 8n, 10n, 11n]);
const REJECT_TYPES = new Set([0n, 2n, 5n]);

const invalid = (message: string): never => {
	throw new TapError(RfqErrorCode.InvalidMessage, message);
};

const checkSize = (payload: Buffer): Buffer => {
	if (payload.length > MAX_RFQ_PAYLOAD)
		invalid('RFQ payload exceeds BOLT 8 limit');
	return payload;
};

const version = (value: number): number => {
	if (value !== RFQ_MESSAGE_VERSION) {
		throw new TapError(RfqErrorCode.UnsupportedVersion, `version ${value}`);
	}
	return value;
};

const required = (records: Map<bigint, Buffer>, type: bigint): Buffer => {
	const value = records.get(type);
	if (!value) invalid(`missing required TLV ${type}`);
	return value!;
};

const optional = <T>(
	records: Map<bigint, Buffer>,
	type: bigint,
	decode: (value: Buffer) => T
): T | undefined => {
	const value = records.get(type);
	return value === undefined ? undefined : decode(value);
};

const record = (type: bigint, value: Buffer): TlvRecord => ({ type, value });
const id = (value: Buffer): Buffer => expectLength(value, 32, 'RFQ ID');

export const encodeFixedPoint = (value: FixedPoint): Buffer => {
	validateFixedPoint(value);
	let hex = value.coefficient.toString(16);
	if (hex.length % 2 !== 0) hex = `0${hex}`;
	const bytes =
		value.coefficient === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
	return checkSize(Buffer.concat([u8(value.scale), bytes]));
};

export const decodeFixedPoint = (value: Buffer): FixedPoint => {
	checkSize(value);
	if (value.length < 1) invalid('fixed-point value requires a scale');
	return {
		scale: value[0],
		coefficient:
			value.length === 1 ? 0n : BigInt(`0x${value.subarray(1).toString('hex')}`)
	};
};

const assetRecord = (
	asset: AssetSpecifier,
	idType: bigint,
	groupType: bigint
): TlvRecord => {
	if ((asset.assetId === undefined) === (asset.groupKey === undefined)) {
		invalid('exactly one asset ID or group key is required');
	}
	return asset.assetId !== undefined
		? record(idType, expectLength(asset.assetId, 32, 'asset ID'))
		: record(
				groupType,
				parseCompressedPubKey(asset.groupKey!, 'RFQ group key')
		  );
};

const readAsset = (
	records: Map<bigint, Buffer>,
	idType: bigint,
	groupType: bigint
): AssetSpecifier => {
	const assetId = records.get(idType);
	const groupKey = records.get(groupType);
	if ((assetId === undefined) === (groupKey === undefined)) {
		invalid('exactly one asset ID or group key is required');
	}
	return assetId !== undefined
		? { assetId: Buffer.from(expectLength(assetId, 32, 'asset ID')) }
		: { groupKey: parseCompressedPubKey(groupKey!, 'RFQ group key') };
};

const withUnknown = (
	records: TlvRecord[],
	unknown: readonly TlvRecord[] | undefined,
	known: ReadonlySet<bigint>
): Buffer => {
	for (const extra of unknown ?? []) {
		if (extra.type % 2n === 0n || known.has(extra.type)) {
			invalid('extensions must be unknown odd TLV types');
		}
		records.push(extra);
	}
	return checkSize(encodeTlvStreamSorted(records));
};

/** Wire codec only. Call validateQuoteRequest before acting on an incoming request. */
export const encodeRequest = (request: QuoteRequest): Buffer => {
	const records = [
		record(0n, u8(version(request.version))),
		record(2n, id(request.id)),
		record(4n, u8(request.transferType)),
		record(6n, u64(request.expiry)),
		assetRecord(request.inAsset, 9n, 11n),
		assetRecord(request.outAsset, 13n, 15n),
		record(16n, u64(request.maxInAsset))
	];
	const add = <T>(
		type: bigint,
		value: T | undefined,
		encode: (v: T) => Buffer
	): void => {
		if (value !== undefined) records.push(record(type, encode(value)));
	};
	add(19n, request.inAssetRateHint, encodeFixedPoint);
	add(21n, request.outAssetRateHint, encodeFixedPoint);
	add(23n, request.minInAsset, u64);
	add(25n, request.minOutAsset, u64);
	if (request.oracleMetadata !== undefined) {
		if (request.oracleMetadata.length > MAX_ORACLE_METADATA)
			invalid('oracle metadata exceeds limit');
		records.push(record(27n, request.oracleMetadata));
	}
	add(29n, request.assetRateLimit, encodeFixedPoint);
	add(31n, request.executionPolicy, u8);
	return withUnknown(records, request.unknownOddTypes, REQUEST_TYPES);
};

export const decodeRequest = (payload: Buffer): QuoteRequest => {
	const { known: records, unknown } = partitionTlv(
		decodeTlvStream(checkSize(payload)),
		REQUEST_TYPES
	);
	const metadata = records.get(27n);
	if (metadata && metadata.length > MAX_ORACLE_METADATA)
		invalid('oracle metadata exceeds limit');
	return {
		version: version(readU8Exact(required(records, 0n), 'version')),
		id: Buffer.from(id(required(records, 2n))),
		transferType: readU8Exact(required(records, 4n), 'transfer type'),
		expiry: readU64Exact(required(records, 6n), 'expiry'),
		inAsset: readAsset(records, 9n, 11n),
		outAsset: readAsset(records, 13n, 15n),
		maxInAsset: readU64Exact(required(records, 16n), 'max in asset'),
		inAssetRateHint: optional(records, 19n, decodeFixedPoint),
		outAssetRateHint: optional(records, 21n, decodeFixedPoint),
		minInAsset: optional(records, 23n, (b) => readU64Exact(b, 'min in asset')),
		minOutAsset: optional(records, 25n, (b) =>
			readU64Exact(b, 'min out asset')
		),
		oracleMetadata: metadata && Buffer.from(metadata),
		assetRateLimit: optional(records, 29n, decodeFixedPoint),
		executionPolicy: optional(records, 31n, (b) =>
			readU8Exact(b, 'execution policy')
		),
		unknownOddTypes: unknown
	};
};

export const encodeAccept = (accept: QuoteAccept): Buffer => {
	const records = [
		record(0n, u8(version(accept.version))),
		record(2n, id(accept.id)),
		record(4n, u64(accept.expiry)),
		record(6n, expectLength(accept.signature, 64, 'quote signature')),
		record(8n, encodeFixedPoint(accept.inAssetRate)),
		record(10n, encodeFixedPoint(accept.outAssetRate))
	];
	if (accept.maxInAsset !== undefined)
		records.push(record(11n, u64(accept.maxInAsset)));
	return withUnknown(records, accept.unknownOddTypes, ACCEPT_TYPES);
};

export const decodeAccept = (payload: Buffer): QuoteAccept => {
	const { known: records, unknown } = partitionTlv(
		decodeTlvStream(checkSize(payload)),
		ACCEPT_TYPES
	);
	return {
		version: version(readU8Exact(required(records, 0n), 'version')),
		id: Buffer.from(id(required(records, 2n))),
		expiry: readU64Exact(required(records, 4n), 'expiry'),
		signature: Buffer.from(
			expectLength(required(records, 6n), 64, 'quote signature')
		),
		inAssetRate: decodeFixedPoint(required(records, 8n)),
		outAssetRate: decodeFixedPoint(required(records, 10n)),
		maxInAsset: optional(records, 11n, (b) => readU64Exact(b, 'max in asset')),
		unknownOddTypes: unknown
	};
};

export const encodeReject = (reject: QuoteReject): Buffer =>
	withUnknown(
		[
			record(0n, u8(version(reject.version))),
			record(2n, id(reject.id)),
			record(5n, Buffer.concat([u8(reject.code), reject.message]))
		],
		reject.unknownOddTypes,
		REJECT_TYPES
	);

export const decodeReject = (payload: Buffer): QuoteReject => {
	const { known: records, unknown } = partitionTlv(
		decodeTlvStream(checkSize(payload)),
		REJECT_TYPES
	);
	const error = required(records, 5n);
	if (error.length === 0) invalid('reject error requires a code');
	return {
		version: version(readU8Exact(required(records, 0n), 'version')),
		id: Buffer.from(id(required(records, 2n))),
		code: error[0],
		message: Buffer.from(error.subarray(1)),
		unknownOddTypes: unknown
	};
};

/** RFQ aliases are the last eight ID bytes interpreted in network byte order. */
export const quoteIdToScid = (quoteId: Buffer): bigint =>
	id(quoteId).readBigUInt64BE(24);
