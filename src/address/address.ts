import { bech32, bech32m } from 'bech32';
import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	EncodingErrorCode,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	partitionTlv,
	readU8Exact
} from '../encoding';
import type { TlvRecord } from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import {
	decodeTapscriptPreimage,
	encodeTapscriptPreimage
} from '../commitment/tapscript';
import type { TapscriptPreimage } from '../commitment/tapscript';
import { AddressErrorCode } from './errors';
import { isTapHrp } from './params';

export const AddressVersion = {
	V0: 0,
	V1: 1,
	/** Uses send manifests through an auth mailbox proof courier. */
	V2: 2
} as const;

export type AddressVersion =
	(typeof AddressVersion)[keyof typeof AddressVersion];

const LATEST_VERSION = AddressVersion.V2;

/** Proof courier scheme that V2 addresses must use. */
export const AUTH_MAILBOX_COURIER_SCHEME = 'authmailbox+universerpc';

/** TLV types of the address record stream. */
export const AddressTlvType = {
	Version: 0n,
	AssetVersion: 2n,
	AssetId: 4n,
	GroupKey: 5n,
	ScriptKey: 6n,
	InternalKey: 8n,
	TapscriptSibling: 9n,
	Amount: 10n,
	ProofCourierAddr: 12n
} as const;

export const KNOWN_ADDRESS_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(AddressTlvType)
);

/**
 * Taproot Asset addresses are far longer than BIP 173's 90 character limit.
 * Go decodes them with no limit at all; this bound only guards against
 * absurd inputs.
 */
export const MAX_ADDRESS_LENGTH = 1 << 16;

const ZERO_ID = Buffer.alloc(32);

/** A decoded Taproot Asset address (Go's address.Tap). */
export interface TapAddress {
	version: number;
	/** Network HRP, e.g. `tapbc` for mainnet. */
	hrp: string;
	assetVersion: number;
	/** 32 bytes. All zero for a V2 address that only names a group key. */
	assetId: Buffer;
	/** 33-byte compressed key. */
	groupKey?: Buffer;
	/** 33-byte compressed key. */
	scriptKey: Buffer;
	/** 33-byte compressed key. */
	internalKey: Buffer;
	tapscriptSibling?: TapscriptPreimage;
	amount: bigint;
	proofCourierAddr: string;
	/** Unknown odd records seen on decode, written back on encode. */
	unknownOddTypes: TlvRecord[];
}

const keyRecord = (type: bigint, key: Buffer): TlvRecord => ({
	type,
	value: expectLength(key, 33, 'key')
});

/** The TLV stream Go's Tap.Encode writes. */
export const encodeAddressRecords = (a: TapAddress): Buffer => {
	const records: TlvRecord[] = [
		{ type: AddressTlvType.Version, value: Buffer.from([a.version]) },
		{ type: AddressTlvType.AssetVersion, value: Buffer.from([a.assetVersion]) }
	];
	// An all-zero asset ID is the decode default, so it is left out.
	if (!expectLength(a.assetId, 32, 'asset ID').equals(ZERO_ID)) {
		records.push({ type: AddressTlvType.AssetId, value: a.assetId });
	}
	if (a.groupKey) records.push(keyRecord(AddressTlvType.GroupKey, a.groupKey));
	records.push(keyRecord(AddressTlvType.ScriptKey, a.scriptKey));
	records.push(keyRecord(AddressTlvType.InternalKey, a.internalKey));
	if (a.tapscriptSibling) {
		records.push({
			type: AddressTlvType.TapscriptSibling,
			value: encodeTapscriptPreimage(a.tapscriptSibling)
		});
	}
	records.push({
		type: AddressTlvType.Amount,
		value: new ByteWriter().writeBigSize(a.amount).toBuffer()
	});
	records.push({
		type: AddressTlvType.ProofCourierAddr,
		value: Buffer.from(a.proofCourierAddr, 'utf8')
	});
	for (const r of a.unknownOddTypes) {
		if (r.type % 2n === 0n) {
			throw new TapError(
				EncodingErrorCode.TlvUnknownEvenType,
				`type ${r.type}`
			);
		}
		if (KNOWN_ADDRESS_TYPES.has(r.type)) {
			throw new TapError(
				EncodingErrorCode.TlvDuplicateType,
				`type ${r.type} shadows a known record`
			);
		}
		records.push(r);
	}
	return encodeTlvStreamSorted(records);
};

/**
 * Go parses the courier address with url.ParseRequestURI, which accepts an
 * absolute URI or an absolute path. This checks the same shape without
 * depending on a URL implementation, and keeps the string verbatim.
 */
const checkProofCourierAddr = (s: string): string => {
	// Go's url package rejects ASCII control characters anywhere in the URL.
	const hasCtl = [...s].some((ch) => {
		const c = ch.charCodeAt(0);
		return c < 0x20 || c === 0x7f;
	});
	if (hasCtl || !/^([a-zA-Z][a-zA-Z0-9+.-]*:|\/)/.test(s)) {
		throw new TapError(AddressErrorCode.InvalidProofCourierAddr, s);
	}
	return s;
};

/** Decodes the TLV stream Go's Tap.Decode reads. The HRP is supplied by the caller. */
export const decodeAddressRecords = (buf: Buffer, hrp: string): TapAddress => {
	const { known, unknown } = partitionTlv(
		decodeTlvStream(buf, (t) => KNOWN_ADDRESS_TYPES.has(t)),
		KNOWN_ADDRESS_TYPES
	);
	const get = (t: bigint): Buffer | undefined => known.get(t);

	const scriptKey = get(AddressTlvType.ScriptKey);
	const internalKey = get(AddressTlvType.InternalKey);
	const version = get(AddressTlvType.Version);
	const assetVersion = get(AddressTlvType.AssetVersion);
	const assetId = get(AddressTlvType.AssetId);
	const groupKey = get(AddressTlvType.GroupKey);
	const sibling = get(AddressTlvType.TapscriptSibling);
	const amount = get(AddressTlvType.Amount);
	const courier = get(AddressTlvType.ProofCourierAddr);

	const a: TapAddress = {
		version: version ? readU8Exact(version, 'address version') : 0,
		hrp,
		assetVersion: assetVersion ? readU8Exact(assetVersion, 'asset version') : 0,
		assetId: assetId
			? Buffer.from(expectLength(assetId, 32, 'asset ID'))
			: Buffer.alloc(32),
		scriptKey: Buffer.alloc(0),
		internalKey: Buffer.alloc(0),
		amount: 0n,
		proofCourierAddr: '',
		unknownOddTypes: unknown
	};
	if (groupKey) {
		expectLength(groupKey, 33, 'group key');
		// Go's group key decoder lets an all-zero key through.
		a.groupKey = groupKey.equals(Buffer.alloc(33))
			? Buffer.from(groupKey)
			: parseCompressedPubKey(groupKey, 'group key');
	}
	if (scriptKey) a.scriptKey = parseCompressedPubKey(scriptKey, 'script key');
	if (internalKey) {
		a.internalKey = parseCompressedPubKey(internalKey, 'internal key');
	}
	if (sibling) a.tapscriptSibling = decodeTapscriptPreimage(sibling);
	if (amount) {
		const r = new ByteReader(amount);
		a.amount = r.readBigSize();
		r.end();
	}
	if (courier)
		a.proofCourierAddr = checkProofCourierAddr(courier.toString('utf8'));

	if (!scriptKey) throw new TapError(AddressErrorCode.MissingScriptKey);
	if (!internalKey) throw new TapError(AddressErrorCode.MissingInternalKey);
	return a;
};

/** Encodes an address as a bech32m string. */
export const encodeAddress = (a: TapAddress): string => {
	if (!isTapHrp(a.hrp)) {
		throw new TapError(AddressErrorCode.UnsupportedHrp, a.hrp);
	}
	const words = bech32m.toWords(encodeAddressRecords(a));
	return bech32m.encode(a.hrp, words, MAX_ADDRESS_LENGTH);
};

/**
 * Decodes a bech32m Taproot Asset address. When `expectedHrp` is given, an
 * address for any other network is rejected.
 */
export const decodeAddress = (
	addr: string,
	expectedHrp?: string
): TapAddress => {
	const oneIndex = addr.lastIndexOf('1');
	if (oneIndex <= 0) throw new TapError(AddressErrorCode.InvalidBech32m);
	const hrp = addr.slice(0, oneIndex);
	if (!isTapHrp(hrp)) throw new TapError(AddressErrorCode.UnsupportedHrp, hrp);
	if (expectedHrp !== undefined && hrp !== expectedHrp) {
		throw new TapError(
			AddressErrorCode.MismatchedHrp,
			`${hrp} != ${expectedHrp}`
		);
	}

	// Go's bech32.DecodeNoLimit accepts either checksum constant.
	const res =
		bech32m.decodeUnsafe(addr, MAX_ADDRESS_LENGTH) ??
		bech32.decodeUnsafe(addr, MAX_ADDRESS_LENGTH);
	if (!res) throw new TapError(AddressErrorCode.InvalidBech32m);
	const data = bech32m.fromWordsUnsafe(res.words);
	if (!data) throw new TapError(AddressErrorCode.InvalidBech32m, 'bad padding');

	const a = decodeAddressRecords(Buffer.from(data), res.prefix);
	if (a.version > LATEST_VERSION) {
		throw new TapError(AddressErrorCode.UnknownVersion, `${a.version}`);
	}
	return a;
};
