import type { lightning, tapgarden } from 'ts-tap';
import type { IAssetConversionContext } from './lightning-engine';

/**
 * Where the conversion's rows live, beside `spliceNamespace`. A new
 * namespace needs no migration; an incompatible change takes
 * `dual-conversion/v2/` with one at host creation.
 */
export const conversionNamespace = 'dual-conversion/v1/';

/**
 * An attempt's states, each from the one before, and `abandoned` from any
 * of them or from none. Later members advance an attempt along this list;
 * the pass at a start finds the records it settles by it. `signed` means
 * answered (#2151 T4a1): sign writes it before it answers the engine,
 * whether with the giver's witnesses or with the taker's `[]`, and it stays
 * the last attempt state, since a build that reads one it does not know
 * refuses the row.
 */
export const CONVERSION_STATES = [
	'verified',
	'proposed',
	'prepared',
	'retained',
	'signed',
	'abandoned'
] as const;
export type ConversionState = (typeof CONVERSION_STATES)[number];

/** What this host keeps of an attempt, keyed by its id. */
export interface ConversionAttemptRecord {
	version: 1;
	attempt: string;
	channelId: string;
	peer: string;
	isInitiator: boolean;
	isOpener: boolean;
	direction: lightning.ConversionDirection;
	parent: IAssetConversionContext['parent'];
	state: ConversionState;
	/** The first reason an abandon gave, at most 256 characters: a peer's text, data only. */
	reason?: string;
	/** From `verified` on: the agreement's quote id, 64 hex. */
	reference?: string;
	/**
	 * From `verified` on: the engine's terms digest, 64 hex, as its start
	 * result names it. Never the layout digest a later step agrees on.
	 */
	termsDigest?: string;
	/** From `verified` on: whether this side gave the quote or took it. */
	role?: 'giver' | 'taker';
	/**
	 * From `verified` on, in a record this version writes: the quote's rate
	 * in units per BTC, so the trade reads while the terms last, after the
	 * book let the quote go.
	 */
	rate?: { coefficient: string; scale: number };
	/**
	 * To bitcoin, in a record this version writes: the units the taker
	 * sells, from this side's ledger at verify, which later rounds move on.
	 */
	takerUnits?: string;
	/**
	 * From `retained` on (#2151 T3b): the engine's final digest, 64 hex,
	 * which the exits were retained under and the funding signature binds.
	 */
	finalDigest?: string;
}

/** The attempt record; its parts live under the same key and a slash. */
export const conversionAttemptKey = (attempt: string): string =>
	conversionNamespace + 'attempt/' + attempt;
/** An attempt's proposal and what this side keeps of it, from `proposed` on. */
export const conversionLocalKey = (attempt: string): string =>
	conversionAttemptKey(attempt) + '/local';
/** The releases owed for an abandoned attempt. */
export const conversionReleaseKey = (attempt: string): string =>
	conversionNamespace + 'release/' + attempt;
/** An attempt's terms as both sides confirmed them: the canonical bytes. */
export const conversionTermsKey = (attempt: string): string =>
	conversionAttemptKey(attempt) + '/terms';
/**
 * A part an attempt's later steps write once, from `prepared` on (#2151
 * T2b): `paired` and `binding` with the state, to bitcoin the enrolled
 * `parent` (T3a), then the plan's `consent`, `auth` and `final`, then the
 * exits' `exit-share` and `exit-evidence` (T3a), then `exits`, the receipt
 * retain keeps with the record `retained` (T3b), then `funding`, what sign
 * answered, kept with the record `signed` (T4a1). The one exception is
 * `cancel` (T4b1), the giver's last cancel answer with the record still
 * `signed`: a re-ask proves the engine never recorded it, so a re-sign
 * removes it before it writes the next. An abandon deletes them with every
 * other part.
 */
export const conversionPartKey = (
	attempt: string,
	part:
		| 'paired'
		| 'binding'
		| 'parent'
		| 'consent'
		| 'auth'
		| 'final'
		| 'exit-share'
		| 'exit-evidence'
		| 'exits'
		| 'funding'
		| 'cancel'
): string => conversionAttemptKey(attempt) + '/' + part;
/**
 * A part that holds proofs (`final`, `parent`, `exits`), as written (#2151 T3a):
 * plain JSON, read back by `readConversionJson`. Never `pack`'s form, whose
 * 4 MiB bound a parent bundle as hex or the codec bytes as base64 would
 * pass, though the engine admits 4 MiB of either's bytes.
 */
export const conversionJson = (value: unknown): string => JSON.stringify(value);
/** A part `conversionJson` wrote, with the canonical check `unpack` makes. */
export function readConversionJson<T>(raw: string): T {
	const value = JSON.parse(raw) as T;
	if (JSON.stringify(value) !== raw)
		throw Error('Noncanonical asset conversion part');
	return value;
}
/**
 * The attempt a conversion quote was used by, kept for good: a quote
 * starts one attempt only.
 */
export const conversionQuoteUseKey = (peer: string, quoteId: string): string =>
	conversionNamespace + 'quote/' + peer + '/' + quoteId;
/** How many conversion quotes a giver gave for a channel on one UTC day. */
export const conversionQuotaKey = (channelId: string): string =>
	conversionNamespace + 'quota/' + channelId;
/**
 * A converted channel's era head (#2151 T4a2): the newest conversion this
 * host confirmed on the channel, which `confirmConversionFunding` writes in
 * both directions and a retraction of that conversion marks `reconciling`.
 * The terms and start read only whether it exists, as the guard that keeps
 * a converted channel from converting back before the era reader knows
 * conversions (T5b). Never deleted.
 */
export const conversionEraKey = (channelId: string): string =>
	conversionNamespace + 'era/' + channelId;
/**
 * A conversion's funding at its confirming block (#2151 T4a2), keyed by the
 * final digest: what confirm staged, imported and confirmed there, and a
 * retraction's mark, which keeps whether confirm came. Written for one
 * block only and never deleted.
 */
export const conversionDigestKey = (finalDigest: string): string =>
	conversionNamespace + 'digest/' + finalDigest;
/**
 * The one tag an attempt's coins and assets are reserved under, as an
 * opening reserves under `dual-open/`.
 */
export const conversionReservation = (attempt: string): string =>
	'dual-conversion/' + attempt;
/**
 * The tag a conversion cancel's added wallet coins are reserved under
 * (#2151 T4b1), beside the attempt's own, which keeps only its proposal's
 * coins. Its prefix is not `dual-conversion/`, so a prefix scan of the
 * conversion's tag never takes it.
 */
export const conversionCancelReservation = (attempt: string): string =>
	'dual-conversion-cancel/' + attempt;

const id64 = (value: unknown): boolean =>
	typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const decimal = (value: unknown, positive = false): boolean =>
	typeof value === 'string' &&
	(positive ? /^[1-9][0-9]*$/ : /^(0|[1-9][0-9]*)$/).test(value);

/**
 * The attempt's record, or undefined when there is none. A row this build
 * cannot read throws, so nothing is released or written over it.
 */
export function readConversionAttempt(
	tx: lightning.LightningStoreTransaction,
	attempt: string
): ConversionAttemptRecord | undefined {
	const raw = tx.get(conversionAttemptKey(attempt));
	if (raw === undefined) return undefined;
	let record: Partial<ConversionAttemptRecord> | null;
	try {
		record = JSON.parse(raw) as Partial<ConversionAttemptRecord> | null;
	} catch {
		record = null;
	}
	if (
		!record ||
		record.version !== 1 ||
		record.attempt !== attempt ||
		!id64(record.attempt) ||
		!id64(record.channelId) ||
		!CONVERSION_STATES.includes(record.state as ConversionState) ||
		(record.reference !== undefined && !id64(record.reference)) ||
		(record.termsDigest !== undefined && !id64(record.termsDigest)) ||
		(record.role !== undefined &&
			record.role !== 'giver' &&
			record.role !== 'taker') ||
		(record.rate !== undefined &&
			(!record.rate ||
				typeof record.rate !== 'object' ||
				!decimal(record.rate.coefficient, true) ||
				!Number.isSafeInteger(record.rate.scale) ||
				record.rate.scale < 0 ||
				record.rate.scale > 255)) ||
		(record.takerUnits !== undefined && !decimal(record.takerUnits)) ||
		(record.finalDigest !== undefined && !id64(record.finalDigest))
	)
		throw Error('Unreadable asset conversion record');
	return record as ConversionAttemptRecord;
}

/** A row of this namespace as JSON (`parse` reads it), or a throw that names `what`. */
const readRow = <T>(
	tx: lightning.LightningStoreTransaction,
	key: string,
	what: string,
	valid: (row: Partial<T>) => boolean,
	parse: (raw: string) => unknown = JSON.parse
): T | undefined => {
	const raw = tx.get(key);
	if (raw === undefined) return undefined;
	let row: Partial<T> | null;
	try {
		row = parse(raw) as Partial<T> | null;
	} catch {
		row = null;
	}
	if (!row || typeof row !== 'object' || !valid(row))
		throw Error('Unreadable asset conversion ' + what);
	return row as T;
};

/**
 * The attempt a conversion quote started, or undefined while it is
 * unused. A row that does not read throws, so the quote is never taken
 * for an unused one.
 */
export function readConversionQuoteUse(
	tx: lightning.LightningStoreTransaction,
	peer: string,
	quoteId: string
): { version: 1; attempt: string } | undefined {
	return readRow<{ version: 1; attempt: string }>(
		tx,
		conversionQuoteUseKey(peer, quoteId),
		'quote use',
		(row) => row.version === 1 && id64(row.attempt)
	);
}

/**
 * A channel's count of conversion quotes on `day`, the UTC day number.
 * A row that does not read throws, so no quote is given over it.
 */
export function readConversionQuota(
	tx: lightning.LightningStoreTransaction,
	channelId: string
): { version: 1; day: number; count: number } | undefined {
	return readRow<{ version: 1; day: number; count: number }>(
		tx,
		conversionQuotaKey(channelId),
		'quota',
		(row) =>
			row.version === 1 &&
			Number.isSafeInteger(row.day) &&
			(row.day as number) >= 0 &&
			Number.isSafeInteger(row.count) &&
			(row.count as number) >= 0
	);
}

/**
 * The `digest/<finalDigest>` row (#2151 T4a2), in plain JSON with the
 * canonical check: `staged` before confirm's asset-store write, `confirmed`
 * with the era head, `retracted` by a retraction, which keeps `from`.
 */
export interface ConversionDigestRow {
	version: 1;
	status: 'staged' | 'confirmed' | 'retracted';
	/** A retracted row only: its status before, `none` for a block nothing was staged at. */
	from?: 'confirmed' | 'staged' | 'none';
	/** The confirming block, display order. */
	blockHash: string;
	blockHeight: number;
	/** Each record confirm imports, exactly as it hands it to the asset store. */
	imports: tapgarden.OwnedAssetRecord[];
	/** To bitcoin: the parent's joint records, as read before the transition. */
	spends: tapgarden.OwnedAssetRecord[];
}
/** The `era/<channelId>` head (#2151 T4a2), in plain JSON with the canonical check. */
export interface ConversionEraRow {
	version: 1;
	/** 1 for a channel's first conversion this host confirmed, then the previous head's plus 1. */
	index: number;
	attempt: string;
	finalDigest: string;
	direction: lightning.ConversionDirection;
	/** The engine record's type and channel type. */
	type: 'asset' | 'plain';
	channelType: string;
	/** The candidate funding: the record's. */
	funding: { txid: string; outputIndex: number };
	/** The parent's state number N, the era's seed. */
	stateNumber: string;
	blockHash: string;
	blockHeight: number;
	previous?: { index: number; attempt: string; finalDigest: string };
	/** A retraction of this conversion left it held on a funding off the chain. */
	reconciling?: true;
}

const height = (value: unknown): boolean =>
	Number.isSafeInteger(value) && (value as number) >= 1;
const records = (value: unknown): boolean =>
	Array.isArray(value) &&
	value.every(
		(r) =>
			!!r &&
			typeof r === 'object' &&
			['assetId', 'scriptKey', 'anchorOutPoint', 'amount', 'asset'].every(
				(k) => typeof (r as Record<string, unknown>)[k] === 'string'
			)
	);

/**
 * A final digest's `digest/` row, or undefined when there is none. Strict:
 * a row this build cannot read (another version, an unknown status or
 * `from`) throws, so nothing is imported, quarantined or marked over it.
 */
export function readConversionDigest(
	tx: lightning.LightningStoreTransaction,
	finalDigest: string
): ConversionDigestRow | undefined {
	return readRow<ConversionDigestRow>(
		tx,
		conversionDigestKey(finalDigest),
		'digest',
		(row) =>
			row.version === 1 &&
			(row.status === 'staged' ||
				row.status === 'confirmed' ||
				row.status === 'retracted') &&
			(row.status === 'retracted'
				? row.from === 'confirmed' ||
					row.from === 'staged' ||
					row.from === 'none'
				: row.from === undefined) &&
			id64(row.blockHash) &&
			height(row.blockHeight) &&
			records(row.imports) &&
			records(row.spends),
		readConversionJson
	);
}

/** A channel's `era/` head, or undefined when there is none; a row that does not read throws. */
export function readConversionEra(
	tx: lightning.LightningStoreTransaction,
	channelId: string
): ConversionEraRow | undefined {
	return readRow<ConversionEraRow>(
		tx,
		conversionEraKey(channelId),
		'era',
		(row) =>
			row.version === 1 &&
			height(row.index) &&
			id64(row.attempt) &&
			id64(row.finalDigest) &&
			(row.direction === 'to-asset' || row.direction === 'to-bitcoin') &&
			(row.type === 'asset' || row.type === 'plain') &&
			typeof row.channelType === 'string' &&
			/^([0-9a-f]{2})*$/.test(row.channelType) &&
			!!row.funding &&
			id64(row.funding.txid) &&
			Number.isSafeInteger(row.funding.outputIndex) &&
			row.funding.outputIndex >= 0 &&
			decimal(row.stateNumber) &&
			id64(row.blockHash) &&
			height(row.blockHeight) &&
			(row.previous === undefined ||
				(!!row.previous &&
					height(row.previous.index) &&
					id64(row.previous.attempt) &&
					id64(row.previous.finalDigest))) &&
			(row.reconciling === undefined || row.reconciling === true),
		readConversionJson
	);
}

/**
 * The tombstone rule: every member that writes a part calls this inside
 * the transaction that writes it, so no part lands after an abandon.
 */
export function requireLiveConversion(
	tx: lightning.LightningStoreTransaction,
	attempt: string
): ConversionAttemptRecord | undefined {
	const record = readConversionAttempt(tx, attempt);
	if (record?.state === 'abandoned')
		throw Error('Asset conversion attempt was abandoned');
	return record;
}
