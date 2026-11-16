import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	readU64Exact,
	u64,
	U64_MAX,
	type TlvRecord
} from '../encoding';
import { TapError, type TapErrorCode } from '../errors';
import { LightningErrorCode } from './errors';

/** rfqmsg/records.go at the repository's tapd pin. */
export const HtlcRecordType = {
	Amounts: 65536n,
	RfqId: 65538n,
	AvailableRfqIds: 65540n
} as const;
export const MAX_ASSET_BALANCES = 2048;
export const MAX_PAYMENT_QUOTES = 50;
export const MAX_LIGHTNING_RECORD_SIZE = 65535;

export interface AssetBalance {
	assetId: Buffer;
	amount: bigint;
	/** Preserve extensions when forwarding a decoded balance. */
	unknownRecords?: TlvRecord[];
}

/** Asset metadata carried in update_add_htlc, not final-hop onion records. */
export interface AssetHtlc {
	balances: AssetBalance[];
	rfqId?: Buffer;
	/** Local quote candidates for traffic shaping; the selected ID is rfqId. */
	availableRfqIds?: Buffer[];
	unknownRecords?: TlvRecord[];
}

const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};

const amount = (value: bigint): bigint => {
	if (typeof value !== 'bigint' || value < 0n || value > U64_MAX)
		fail(LightningErrorCode.InvalidAmount, 'expected a uint64 asset amount');
	return value;
};

const bounded = (value: Buffer): Buffer => {
	if (value.length > MAX_LIGHTNING_RECORD_SIZE)
		fail(
			LightningErrorCode.RecordTooLarge,
			'Lightning record exceeds 65535 bytes'
		);
	return value;
};

const extensions = (
	records: readonly TlvRecord[] | undefined,
	known: readonly bigint[]
): TlvRecord[] =>
	(records ?? []).map((record) => {
		if (known.includes(record.type))
			fail(
				LightningErrorCode.InvalidRecord,
				'extension shadows a known record'
			);
		return { type: record.type, value: bounded(record.value) };
	});

export const encodeAssetBalance = (balance: AssetBalance): Buffer =>
	bounded(
		encodeTlvStreamSorted([
			{ type: 0n, value: expectLength(balance.assetId, 32, 'asset ID') },
			{ type: 1n, value: u64(amount(balance.amount)) },
			...extensions(balance.unknownRecords, [0n, 1n])
		])
	);

export const decodeAssetBalance = (bytes: Buffer): AssetBalance => {
	const records = decodeTlvStream(bounded(bytes));
	const byType = new Map(records.map((record) => [record.type, record.value]));
	if (!byType.has(0n) || !byType.has(1n))
		fail(
			LightningErrorCode.InvalidRecord,
			'asset balance requires ID and amount'
		);
	return {
		assetId: expectLength(byType.get(0n)!, 32, 'asset ID'),
		amount: readU64Exact(byType.get(1n)!, 'asset amount'),
		unknownRecords: records.filter(
			(record) => record.type !== 0n && record.type !== 1n
		)
	};
};

/** Exact sum. Overflow is rejected before values can reach channel accounting. */
export const sumAssetBalances = (balances: readonly AssetBalance[]): bigint => {
	let total = 0n;
	for (const balance of balances) {
		total += amount(balance.amount);
		if (total > U64_MAX)
			fail(
				LightningErrorCode.InvalidAmount,
				'asset balance sum overflows uint64'
			);
	}
	return total;
};

/** The value of record 65536: BigSize count and length-prefixed balances. */
export const encodeAssetBalances = (
	balances: readonly AssetBalance[]
): Buffer => {
	if (balances.length > MAX_ASSET_BALANCES)
		fail(LightningErrorCode.RecordTooLarge, 'too many asset balances');
	sumAssetBalances(balances);
	const writer = new ByteWriter().writeBigSize(balances.length);
	for (const balance of balances)
		writer.writeVarBytes(encodeAssetBalance(balance));
	return bounded(writer.toBuffer());
};

export const decodeAssetBalances = (bytes: Buffer): AssetBalance[] => {
	const reader = new ByteReader(bounded(bytes));
	const count = reader.readBigSize();
	if (count > BigInt(MAX_ASSET_BALANCES))
		fail(LightningErrorCode.RecordTooLarge, 'too many asset balances');
	const balances: AssetBalance[] = [];
	for (let i = 0n; i < count; i++)
		balances.push(
			decodeAssetBalance(reader.readVarBytes(MAX_LIGHTNING_RECORD_SIZE))
		);
	reader.end();
	sumAssetBalances(balances);
	return balances;
};

const encodeRfqIds = (ids: readonly Buffer[]): Buffer => {
	if (ids.length > MAX_PAYMENT_QUOTES)
		fail(LightningErrorCode.RecordTooLarge, 'too many RFQ IDs');
	const writer = new ByteWriter().writeBigSize(ids.length);
	for (const id of ids) writer.writeBytes(expectLength(id, 32, 'RFQ ID'));
	return writer.toBuffer();
};

const decodeRfqIds = (bytes: Buffer): Buffer[] => {
	const reader = new ByteReader(bytes);
	const count = reader.readBigSize();
	if (count > BigInt(MAX_PAYMENT_QUOTES))
		fail(LightningErrorCode.RecordTooLarge, 'too many RFQ IDs');
	const ids: Buffer[] = [];
	for (let i = 0n; i < count; i++) ids.push(reader.readBytes(32));
	reader.end();
	return ids;
};

export const htlcToCustomRecords = (htlc: AssetHtlc): Map<bigint, Buffer> => {
	const records = extensions(
		htlc.unknownRecords,
		Object.values(HtlcRecordType)
	);
	if (htlc.balances.length)
		records.push({
			type: HtlcRecordType.Amounts,
			value: encodeAssetBalances(htlc.balances)
		});
	if (htlc.rfqId !== undefined)
		records.push({
			type: HtlcRecordType.RfqId,
			value: expectLength(htlc.rfqId, 32, 'RFQ ID')
		});
	if (htlc.availableRfqIds !== undefined)
		records.push({
			type: HtlcRecordType.AvailableRfqIds,
			value: encodeRfqIds(htlc.availableRfqIds)
		});
	for (const record of records) {
		if (record.type < 65536n)
			fail(
				LightningErrorCode.InvalidRecord,
				'HTLC custom types must be at least 65536'
			);
	}
	// Validate ordering, duplicate extension types, and the transport size before
	// constructing a Map, which would otherwise hide duplicate records.
	const encoded = bounded(encodeTlvStreamSorted(records));
	return new Map(
		decodeTlvStream(encoded).map((record) => [record.type, record.value])
	);
};

export const htlcFromCustomRecords = (
	records: ReadonlyMap<bigint, Buffer>
): AssetHtlc => {
	const htlc: AssetHtlc = { balances: [], unknownRecords: [] };
	const encoded = bounded(
		encodeTlvStreamSorted(
			[...records].map(([type, value]) => ({ type, value }))
		)
	);
	for (const record of decodeTlvStream(encoded)) {
		if (record.type < 65536n)
			fail(
				LightningErrorCode.InvalidRecord,
				'HTLC custom types must be at least 65536'
			);
		switch (record.type) {
			case HtlcRecordType.Amounts:
				htlc.balances = decodeAssetBalances(record.value);
				break;
			case HtlcRecordType.RfqId:
				htlc.rfqId = expectLength(record.value, 32, 'RFQ ID');
				break;
			case HtlcRecordType.AvailableRfqIds:
				htlc.availableRfqIds = decodeRfqIds(record.value);
				break;
			default:
				htlc.unknownRecords!.push(record);
		}
	}
	return htlc;
};

export const encodeHtlc = (htlc: AssetHtlc): Buffer =>
	encodeTlvStreamSorted(
		[...htlcToCustomRecords(htlc)].map(([type, value]) => ({ type, value }))
	);

export const decodeHtlc = (bytes: Buffer): AssetHtlc =>
	htlcFromCustomRecords(
		new Map(
			decodeTlvStream(bounded(bytes)).map((record) => [
				record.type,
				record.value
			])
		)
	);

export const hasAssetHtlcRecords = (
	records: ReadonlyMap<bigint, Buffer>
): boolean => Object.values(HtlcRecordType).some((type) => records.has(type));
