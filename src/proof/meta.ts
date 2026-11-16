import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	parseRequestUri,
	partitionTlv,
	readU32Exact,
	readU8Exact,
	sha256,
	u32,
	u8,
	type TlvRecord
} from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import { ProofErrorCode } from './errors';

/** Meta reveal data types. Unknown types are carried as plain numbers. */
export const MetaType = {
	Opaque: 0,
	Json: 1
} as const;

export const META_DATA_MAX_SIZE_BYTES = 1024 * 1024;
export const METADATA_DEC_DISPLAY_KEY = 'decimal_display';
export const MAX_DEC_DISPLAY = 12;
export const MAX_NUM_CANONICAL_UNIVERSE_URLS = 16;
export const MAX_CANONICAL_UNIVERSE_URL_LENGTH = 255;

export const MetaRevealTlvType = {
	Encoding: 0n,
	Data: 2n,
	DecimalDisplay: 5n,
	UniverseCommitments: 7n,
	CanonicalUniverses: 9n,
	DelegationKey: 11n
} as const;

const KNOWN_META_REVEAL_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(MetaRevealTlvType)
);

/** The asset metadata a genesis proof reveals, hashed into the genesis. */
export interface MetaReveal {
	/** See {@link MetaType}. */
	type: number;
	data: Buffer;
	decimalDisplay?: number;
	universeCommitments: boolean;
	/** Canonical universe URLs, kept as the exact strings encoded. */
	canonicalUniverses?: string[];
	/** 33-byte compressed key. */
	delegationKey?: Buffer;
	unknownOddTypes: TlvRecord[];
}

const invalidMeta = (msg: string): TapError =>
	new TapError(ProofErrorCode.InvalidMetaReveal, msg);

const encodeUrls = (urls: readonly string[]): Buffer => {
	if (urls.length === 0) return Buffer.alloc(0);
	const w = new ByteWriter().writeBigSize(urls.length);
	for (const u of urls) w.writeVarBytes(Buffer.from(u, 'utf8'));
	return w.toBuffer();
};

const decodeUrls = (b: Buffer): string[] | undefined => {
	if (
		b.length >
		MAX_NUM_CANONICAL_UNIVERSE_URLS * MAX_CANONICAL_UNIVERSE_URL_LENGTH
	) {
		throw new TapError(ProofErrorCode.TooLarge, 'canonical universes record');
	}
	if (b.length === 0) return undefined;
	const r = new ByteReader(b);
	const n = r.readBigSize();
	if (n > BigInt(MAX_NUM_CANONICAL_UNIVERSE_URLS)) {
		throw new TapError(ProofErrorCode.TooLarge, `${n} canonical universe URLs`);
	}
	const urls: string[] = [];
	for (let i = 0n; i < n; i++) {
		const s = r
			.readVarBytes(MAX_CANONICAL_UNIVERSE_URL_LENGTH)
			.toString('utf8');
		// Go parses each URL with url.ParseRequestURI.
		if (!parseRequestUri(s)) {
			throw new TapError(ProofErrorCode.InvalidCanonicalUniverseUrl, s);
		}
		urls.push(s);
	}
	return urls;
};

export const encodeMetaReveal = (m: MetaReveal): Buffer => {
	const records: TlvRecord[] = [
		{ type: MetaRevealTlvType.Encoding, value: u8(m.type) },
		{ type: MetaRevealTlvType.Data, value: m.data }
	];
	if (m.universeCommitments) {
		records.push({ type: MetaRevealTlvType.UniverseCommitments, value: u8(1) });
	}
	if (m.decimalDisplay !== undefined) {
		records.push({
			type: MetaRevealTlvType.DecimalDisplay,
			value: u32(m.decimalDisplay)
		});
	}
	if (m.canonicalUniverses !== undefined) {
		records.push({
			type: MetaRevealTlvType.CanonicalUniverses,
			value: encodeUrls(m.canonicalUniverses)
		});
	}
	if (m.delegationKey !== undefined) {
		records.push({
			type: MetaRevealTlvType.DelegationKey,
			value: m.delegationKey
		});
	}
	return encodeTlvStreamSorted([...records, ...m.unknownOddTypes]);
};

export const decodeMetaReveal = (b: Buffer): MetaReveal => {
	const { known, unknown } = partitionTlv(
		decodeTlvStream(b),
		KNOWN_META_REVEAL_TYPES
	);
	const m: MetaReveal = {
		type: 0,
		data: Buffer.alloc(0),
		universeCommitments: false,
		unknownOddTypes: unknown
	};
	const t = known.get(MetaRevealTlvType.Encoding);
	if (t !== undefined) m.type = readU8Exact(t, 'meta type');
	const data = known.get(MetaRevealTlvType.Data);
	if (data !== undefined) {
		if (data.length > META_DATA_MAX_SIZE_BYTES) {
			throw new TapError(ProofErrorCode.TooLarge, 'meta data');
		}
		m.data = data;
	}
	const dd = known.get(MetaRevealTlvType.DecimalDisplay);
	if (dd !== undefined && dd.length > 0) {
		m.decimalDisplay = readU32Exact(dd, 'decimal display');
	}
	const uc = known.get(MetaRevealTlvType.UniverseCommitments);
	if (uc !== undefined)
		m.universeCommitments = readU8Exact(uc, 'universe commitments') === 1;
	const cu = known.get(MetaRevealTlvType.CanonicalUniverses);
	if (cu !== undefined) {
		const urls = decodeUrls(cu);
		if (urls !== undefined) m.canonicalUniverses = urls;
	}
	const dk = known.get(MetaRevealTlvType.DelegationKey);
	if (dk !== undefined && dk.length > 0) {
		if (dk.length > 33)
			throw new TapError(ProofErrorCode.TooLarge, 'delegation key');
		m.delegationKey = parseCompressedPubKey(dk, 'delegation key');
	}
	return m;
};

/** sha256 of the encoded reveal: the genesis meta hash. */
export const metaHash = (m: MetaReveal): Buffer => sha256(encodeMetaReveal(m));

const isValidJson = (b: Buffer): boolean => {
	try {
		JSON.parse(b.toString('utf8'));
		return true;
	} catch {
		return false;
	}
};

/** Go's MetaReveal.Validate. */
export const validateMetaReveal = (m: MetaReveal): void => {
	if (m.data.length > META_DATA_MAX_SIZE_BYTES)
		throw invalidMeta('meta data too large');
	if (m.type < 0 || m.type > 0xff) throw invalidMeta(`meta type ${m.type}`);
	// Go's field is a uint32; a fraction, NaN or negative would be mangled by
	// the u32 encoding instead of rejected.
	const dd = m.decimalDisplay;
	if (dd !== undefined && !(Number.isInteger(dd) && dd >= 0)) {
		throw invalidMeta(`decimal display ${dd}`);
	}
	if (dd !== undefined && dd > MAX_DEC_DISPLAY) {
		throw invalidMeta(`decimal display too large: ${dd}`);
	}
	if (m.canonicalUniverses !== undefined) {
		const urls = m.canonicalUniverses;
		if (urls.length === 0) throw invalidMeta('canonical universe URL invalid');
		if (urls.length > MAX_NUM_CANONICAL_UNIVERSE_URLS) {
			throw invalidMeta('too many canonical universe URLs');
		}
		for (const u of urls) {
			if (u.length > MAX_CANONICAL_UNIVERSE_URL_LENGTH) {
				throw invalidMeta('canonical universe URL too long');
			}
		}
	}
	if (m.universeCommitments && m.delegationKey === undefined) {
		throw invalidMeta(
			'universe commitments enabled but delegation key is unspecified'
		);
	}
	if (m.delegationKey !== undefined) {
		if (m.delegationKey.equals(Buffer.alloc(33)))
			throw invalidMeta('delegation key is empty');
		parseCompressedPubKey(m.delegationKey, 'delegation key');
	}
	if (m.type === MetaType.Json && !isValidJson(m.data)) {
		throw new TapError(ProofErrorCode.InvalidJson, 'invalid JSON');
	}
};

/** Go's DecodeMetaJSON: the data must be a JSON object. */
export const decodeMetaJson = (b: Buffer): Record<string, unknown> => {
	if (b.length > META_DATA_MAX_SIZE_BYTES) {
		throw new TapError(ProofErrorCode.InvalidJson, 'meta data too large');
	}
	let v: unknown;
	try {
		v = JSON.parse(b.toString('utf8'));
	} catch (e) {
		throw new TapError(ProofErrorCode.InvalidJson, (e as Error).message);
	}
	// json.Unmarshal into a map accepts null and rejects every non-object.
	if (v === null) return {};
	if (typeof v !== 'object' || Array.isArray(v)) {
		throw new TapError(ProofErrorCode.InvalidJson, 'JSON is not an object');
	}
	return v as Record<string, unknown>;
};

/**
 * The decimal display of an asset, as Go's GetDecDisplay: the record if set,
 * otherwise the `decimal_display` field of JSON metadata.
 */
export const getDecDisplay = (m: MetaReveal | undefined): number => {
	if (m === undefined) return 0;
	if (m.decimalDisplay !== undefined) return m.decimalDisplay;
	if (m.type !== MetaType.Json) {
		throw new TapError(ProofErrorCode.MetaNotJson, 'metadata is not JSON');
	}
	const json = decodeMetaJson(m.data);
	if (!(METADATA_DEC_DISPLAY_KEY in json)) {
		throw new TapError(
			ProofErrorCode.MetaDecDisplayMissing,
			'decimal display field missing'
		);
	}
	const v = json[METADATA_DEC_DISPLAY_KEY];
	if (typeof v !== 'number') {
		throw new TapError(
			ProofErrorCode.InvalidDecDisplay,
			'decimal display is not a number'
		);
	}
	if (v < 0 || v > MAX_DEC_DISPLAY || Math.round(v) !== v) {
		throw new TapError(
			ProofErrorCode.InvalidDecDisplay,
			`decimal display ${v}`
		);
	}
	return v;
};

/**
 * The decimal display to show an asset with: the record if set, otherwise
 * the `decimal_display` field of JSON metadata, otherwise 0. It never
 * throws, because a proof still verifies when its metadata carries a value
 * no wallet should scale by. tapd's DecDisplayOption gives the same answer
 * for every value it accepts. Where it fails (a JSON value that is negative,
 * fractional or above 12) and for a record above 12, this gives 0, which
 * shows the asset in its base units.
 */
export const displayDecimals = (m: MetaReveal | undefined): number => {
	let v: number;
	try {
		v = getDecDisplay(m);
	} catch {
		return 0;
	}
	return Number.isInteger(v) && v >= 0 && v <= MAX_DEC_DISPLAY ? v : 0;
};

/**
 * The metadata as a JSON object, or undefined when it is not JSON or not an
 * object. tapd reads only `decimal_display` from it. Every other field, such
 * as a `ticker` or `description`, is the issuer's own convention: the asset
 * ID commits to it, but nothing checks what it says.
 */
export const metaJson = (
	m: MetaReveal | undefined
): Record<string, unknown> | undefined => {
	if (m?.type !== MetaType.Json) return undefined;
	try {
		return decodeMetaJson(m.data);
	} catch {
		return undefined;
	}
};

/** How tapd shows an asset to a user. */
export interface AssetDisplay {
	/** The asset's name: its genesis tag, which the asset ID commits to. */
	name: string;
	/** Decimal places to show an amount with, see {@link displayDecimals}. */
	decimalDisplay: number;
}

/**
 * The name and decimal display of an asset from its genesis and meta reveal.
 * tapd keeps no name in the metadata: an asset's name is its genesis tag.
 */
export const assetDisplay = (
	genesis: { tag: string },
	meta: MetaReveal | undefined
): AssetDisplay => ({
	name: genesis.tag,
	decimalDisplay: displayDecimals(meta)
});
