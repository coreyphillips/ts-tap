import type { lightning, tapgarden } from 'ts-tap';
import { unbytes, unpack } from './lightning-dual-funding-data';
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

/** The plan's last part: the frozen funding as both hosts give it. */
export interface ConversionFinalPart {
	version: 1;
	/** Base64, as every bytes field of the part. */
	transaction: string;
	fundingIndex: number;
	/** To an asset only. */
	root?: string;
	/** To an asset the bundle; to bitcoin the core's codec bytes, for the receipts (T3). */
	proofs: string;
	proofDigest: string;
	layoutDigest: string;
	/**
	 * The sha256 of each authorization, initiator first (#2151 T3a): with
	 * this side's own, the engine's final digest needs the peer's, which no
	 * other part keeps. A part T2b's code wrote has none.
	 */
	authorizations?: [string, string];
}

/**
 * The `final` part in either form (#2151 T3a): plain JSON from T3a's
 * finalize on, or T2b's `base64(pack(...))`, which never starts with `{`,
 * so a part an earlier build wrote reads and answers as before. Every
 * later reader of `final` reads it here, never through `unpack` alone.
 * Kept here, beside `readConversionJson`, since #2151 T5b1: the era module
 * reads it, and the plan module, which imports the era module, re-exports it.
 */
export const readConversionFinal = (raw: string): ConversionFinalPart =>
	raw.startsWith('{')
		? readConversionJson<ConversionFinalPart>(raw)
		: unpack<ConversionFinalPart>(unbytes(raw));
/**
 * The attempt a conversion quote was used by: a quote starts one attempt
 * only. The row stays while the core book holds its quote; once the book
 * has let the quote go, the prune takes it (#2151 T7c), since every reader
 * but a verify in flight, which the prune spares, reads the book first.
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
 * The era module reads it first for the channel's current era (#2151
 * T5b1); the terms and start still read only whether it exists, as the
 * guard that keeps a converted channel from converting back until the
 * sites that convert read the era. Never deleted.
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
 * A conversion's revert (#2151 T4b2, contract v1.2 section 2), keyed by the
 * final digest: what the engine told, written once by
 * `revertConversionFunding`, then the pass's asset half and its end, each
 * once, and a late confirm's settle (T4b3). Never deleted, and its parts
 * are never deleted either: the settle reads both, the withdrawal receipts
 * above all.
 */
export const conversionRevertKey = (finalDigest: string): string =>
	conversionNamespace + 'revert/' + finalDigest;
/**
 * A revert's wallet half is owed (#2151 T4b2): the coins, the units and the
 * asset store's quarantine. Written with the revert row, and deleted only
 * in the transaction that writes the row's end. Its key differs from the
 * row's at its seventh character, so neither prefix lists the other.
 */
export const conversionRevertedKey = (finalDigest: string): string =>
	conversionNamespace + 'reverted/' + finalDigest;
/**
 * The giver's cancel tag is owed a release (#2151 T4b2, section 6), written
 * by confirm with its `digest/` and `era/` rows and taken by the release
 * after its commit, or by the revert pass when that release did not land.
 * `release/` is not a prefix of it.
 */
export const conversionCancelReleaseKey = (attempt: string): string =>
	conversionNamespace + 'cancel-release/' + attempt;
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
	/**
	 * The engine reverted this conversion after its confirm (#2151 T4b2, Q8):
	 * only a stuck revert meets a head that names its attempt. The reader
	 * does not check it, as a T4a2 build does not, so a later build's own
	 * mark reads here too, for the lock and the revert. The era module
	 * checks it strictly after this reader (#2151 T5b1).
	 */
	ended?: 'stuck';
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

/** What the revert says and refuses with (#2151 T4b2, contract v1.2 section 7), all `ConversionRefused` where thrown. */
export const CONVERSION_REVERT_TEXTS = {
	/** The members of section 5, thrown. */
	reverted: 'Asset conversion attempt was reverted',
	/** Reported only: a record of another context, over which nothing is written. */
	differs: 'Asset conversion revert differs from the attempt',
	/** Reported only: a repeat whose stored row does not read, or differs in a field it tells. */
	telling: 'Asset conversion revert differs from its first telling',
	/** Reported only: records an undone confirmation spent, which the core cannot give back. */
	stranded:
		'Asset conversion revert left asset inputs spent by an undone confirmation',
	/** The strict reader, in the pass only. */
	unreadable: 'Unreadable asset conversion revert'
} as const;

/** The `digest/` state the revert's asset half found (#2151 T4b2). */
export type ConversionRevertDigest =
	| 'none'
	| 'staged'
	| 'confirmed'
	| 'retracted-from-none'
	| 'retracted-from-staged'
	| 'retracted-from-confirmed';
const REVERT_DIGESTS: readonly ConversionRevertDigest[] = [
	'none',
	'staged',
	'confirmed',
	'retracted-from-none',
	'retracted-from-staged',
	'retracted-from-confirmed'
];

/**
 * The `revert/<finalDigest>` row (#2151 T4b2, contract v1.2 section 2), in
 * plain JSON with the canonical check: the context the engine told, and the
 * class the attempt's record had then. The pass adds `assets` once, when
 * its asset half completes, and `done` once, at the end.
 */
export interface ConversionRevertRow {
	version: 1;
	finalDigest: string;
	/** The attempt's id, hex. */
	attempt: string;
	channelId: string;
	peer: string;
	cause: 'conflict' | 'parent-close' | 'stuck';
	direction: lightning.ConversionDirection;
	/** The candidate, display order. */
	fundingTxid: string;
	fundingOutputIndex: number;
	/** The transaction that ended the conversion, display order. */
	conflictTxid: string;
	conflictHeight: number;
	inputIndex: number;
	localInput: boolean;
	/** What the member found under the attempt's id (N1). */
	record: 'present' | 'missing' | 'unreadable' | 'abandoned';
	/** The asset half (S2), written once: the tip then, the `digest/` state found, and outpoints. */
	assets?: {
		at: number;
		digest: ConversionRevertDigest;
		unsuspended: string[];
		quarantined: string[];
		stranded: string[];
	};
	/**
	 * The coin half and the end: the tip then, the tags released, the stored
	 * cancel's inputs that its rules kept frozen until this end, and that
	 * cancel's txid whenever its rules ended the freeze. Its presence says
	 * the rules ran, not that a pass sent it: a spend of one of its inputs
	 * buried at the depth ends the freeze with no send at all.
	 */
	done?: { at: number; released: string[]; kept: string[]; broadcast?: string };
	/**
	 * The late settle (#2151 T4b3), read only by `readConversionSettle`:
	 * `readConversionRevert` does not check it, so a T4b2 build reads the
	 * row, and its later writes keep it by their spread.
	 */
	settle?: ConversionSettle;
}

/**
 * A late confirm's settle on its revert row (#2151 T4b3, contract v1.1
 * section 5): `staged` before the asset store's writes, `settled` after
 * them, each written once with the rest of the row as read again.
 */
export interface ConversionSettle {
	status: 'staged' | 'settled';
	/** The block the candidate was buried in, display order. */
	blockHash: string;
	blockHeight: number;
	/** Each record the settle imports, exactly as it hands it to the asset store. */
	imports: tapgarden.OwnedAssetRecord[];
	/** To bitcoin: the parent's joint records, as read before the transition. */
	spends: tapgarden.OwnedAssetRecord[];
	/** To an asset at the giver: the records at its selected anchors it quarantines. */
	quarantined: tapgarden.OwnedAssetRecord[];
}

/** What the late settle says (#2151 T4b3, contract v1.1 section 7), all `ConversionRefused`. */
export const CONVERSION_SETTLE_TEXTS = {
	/** The settle's own reader, in the pass only. */
	unreadable: 'Unreadable asset conversion settle',
	/** Reported only, once, after the settle's last commit. */
	settled:
		'Asset conversion candidate confirmed after its revert, and its outcome is imported'
} as const;

/**
 * A revert row's `settle`, or undefined when it has none (#2151 T4b3,
 * section 5). Strict when present: a settle this build cannot read throws,
 * and the pass imports and quarantines nothing over it. Its records read
 * as a `digest/` row's do.
 */
export function readConversionSettle(
	row: Pick<ConversionRevertRow, 'settle'>
): ConversionSettle | undefined {
	const s = row.settle as Partial<ConversionSettle> | null | undefined;
	if (s === undefined) return undefined;
	if (
		!s ||
		typeof s !== 'object' ||
		(s.status !== 'staged' && s.status !== 'settled') ||
		!id64(s.blockHash) ||
		!height(s.blockHeight) ||
		!records(s.imports) ||
		!records(s.spends) ||
		!records(s.quarantined)
	)
		throw Error(CONVERSION_SETTLE_TEXTS.unreadable);
	return s as ConversionSettle;
}

const outpoints = (value: unknown): boolean =>
	Array.isArray(value) &&
	value.every((v) => typeof v === 'string' && /^[0-9a-f]{64}:\d+$/.test(v));
const index = (value: unknown): boolean =>
	Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * A final digest's revert row, or undefined when there is none (#2151 T4b2).
 * Strict in the fields it knows, and blind to others as `readRow` is, so a
 * later build's own field (T4b3's settle) reads here. A row that does not
 * read throws, and the pass writes nothing over it. The member never uses
 * this reader: its repeat compares the raw row (M3).
 */
export function readConversionRevert(
	tx: lightning.LightningStoreTransaction,
	finalDigest: string
): ConversionRevertRow | undefined {
	return readRow<ConversionRevertRow>(
		tx,
		conversionRevertKey(finalDigest),
		'revert',
		(row) =>
			row.version === 1 &&
			row.finalDigest === finalDigest &&
			id64(row.finalDigest) &&
			id64(row.attempt) &&
			id64(row.channelId) &&
			typeof row.peer === 'string' &&
			/^[0-9a-f]{66}$/.test(row.peer) &&
			(row.cause === 'conflict' ||
				row.cause === 'parent-close' ||
				row.cause === 'stuck') &&
			(row.direction === 'to-asset' || row.direction === 'to-bitcoin') &&
			id64(row.fundingTxid) &&
			index(row.fundingOutputIndex) &&
			id64(row.conflictTxid) &&
			index(row.conflictHeight) &&
			index(row.inputIndex) &&
			typeof row.localInput === 'boolean' &&
			(row.record === 'present' ||
				row.record === 'missing' ||
				row.record === 'unreadable' ||
				row.record === 'abandoned') &&
			(row.assets === undefined ||
				(!!row.assets &&
					index(row.assets.at) &&
					REVERT_DIGESTS.includes(row.assets.digest) &&
					outpoints(row.assets.unsuspended) &&
					outpoints(row.assets.quarantined) &&
					outpoints(row.assets.stranded))) &&
			(row.done === undefined ||
				(!!row.done &&
					index(row.done.at) &&
					Array.isArray(row.done.released) &&
					row.done.released.every((tag) => typeof tag === 'string') &&
					outpoints(row.done.kept) &&
					(row.done.broadcast === undefined || id64(row.done.broadcast)))),
		readConversionJson
	);
}

/**
 * Whether a revert row is on disk for `finalDigest` (#2151 T4b2, section 5):
 * the members that follow a revert refuse once one exists, readable or not.
 */
export const conversionReverted = (
	tx: lightning.LightningStoreTransaction,
	finalDigest: string
): boolean => tx.get(conversionRevertKey(finalDigest)) !== undefined;

/**
 * A released conversion ended by a close of its candidate before the lock
 * (#240), keyed by the final digest: this side's part as the closed pass
 * settled it. Never deleted: confirm, verify and the cancel refuse it.
 */
export const conversionClosedKey = (finalDigest: string): string =>
	conversionNamespace + 'closed/' + finalDigest;
/** What the closed pass (#240) refuses with and says, all `ConversionRefused`. */
export const CONVERSION_CLOSED_TEXTS = {
	closed: 'Asset conversion attempt ended by a close of its candidate',
	unreadable: 'Unreadable asset conversion close'
} as const;
/** Whether a `closed/` row is on disk for `finalDigest` (#240), readable or not. */
export const conversionClosed = (
	tx: lightning.LightningStoreTransaction,
	finalDigest: string
): boolean => tx.get(conversionClosedKey(finalDigest)) !== undefined;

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
