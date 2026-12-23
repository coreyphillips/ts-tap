import type { lightning, tapgarden } from 'ts-tap';
import { bytes, unbytes } from './lightning-dual-funding-data';

/**
 * Where a cooperative close's rows live (#202 TC2), beside the splice's and
 * the conversion's. A backup carries none of them.
 */
export const closeNamespace = 'dual-close/v1/';

/** How many retained closes a channel keeps before it proposes no other. */
export const MAX_RETAINED_CLOSES = 16;

/**
 * This side's keys for its asset output, one set per channel and not per
 * attempt: a peer sets the rate of attempts, and would otherwise make the
 * wallet derive keys and write rows without end. At most one close of a
 * channel confirms, so no output reuses a script.
 */
export interface CloseKeys {
	version: 1;
	peer: string;
	consent: tapgarden.KeyRecord;
	anchor: tapgarden.KeyRecord;
	script: tapgarden.KeyRecord;
}
/** An attempt this side proposed: what it closes, in which role. */
export interface CloseAttempt {
	version: 1;
	peer: string;
	isInitiator: boolean;
	/** `txid:index`, the txid in display order. */
	outpoint: string;
	stateNumber: string;
	priorDigest?: string;
	/** From the retain on: the engine's final digest and the closing txid. */
	retained?: { finalDigest: string; txid: string };
}
/** The frozen close as finalize gives it, with this side's own proofs. */
export interface CloseFinal {
	version: 1;
	/** Base64: the closing transaction, unsigned. */
	transaction: string;
	/** Display order. */
	txid: string;
	proofDigest: string;
	layoutDigest: string;
	/** This side's outputs only, one per issuance, `file` its history in base64. */
	receipts: { outputIndex: number; assetId: string; file: string }[];
}
/** The close of a channel this wallet imported: the only one there will be. */
export interface CloseImport {
	version: 1;
	peer: string;
	attempt: string;
	finalDigest: string;
	/** Display order. */
	txid: string;
	blockHash: string;
	blockHeight: number;
}
/** The attempt a row or a part belongs to. */
export interface CloseAt {
	channelId: string;
	attempt: string;
	peer: string;
}
export type ClosePart = 'consent' | 'auth' | 'final';

export const closeKeysKey = (channelId: string): string =>
	closeNamespace + 'keys/' + channelId;
const attemptsOf = (channelId: string): string =>
	closeNamespace + 'attempt/' + channelId + '/';
export const closeAttemptKey = (channelId: string, attempt: string): string =>
	attemptsOf(channelId) + attempt;
const partsOf = (attempt: string): string =>
	closeNamespace + 'part/' + attempt + '/';
export const closePartKey = (attempt: string, part: ClosePart): string =>
	partsOf(attempt) + part;
const imports = closeNamespace + 'import/';
export const closeImportKey = (channelId: string): string =>
	imports + channelId;

type Tx = lightning.LightningStoreTransaction;

const isHex = (value: unknown, length: number): boolean =>
	typeof value === 'string' &&
	value.length === length * 2 &&
	/^[0-9a-f]*$/.test(value);
const isIndex = (value: unknown): boolean =>
	Number.isSafeInteger(value) && (value as number) >= 0;
const isKey = (value: unknown): boolean => {
	const k = value as Partial<tapgarden.KeyRecord> | null | undefined;
	return (
		!!k &&
		typeof k === 'object' &&
		isHex(k.pubKey, 33) &&
		isIndex(k.family) &&
		isIndex(k.index)
	);
};
const isBase64 = (value: unknown): boolean =>
	typeof value === 'string' &&
	value.length > 0 &&
	bytes(Buffer.from(value, 'base64')) === value;

const unreadable = (): never => {
	throw Error('Unreadable asset close record');
};
/** A row in the one form its writer gives it, or a throw: never a value taken from a row out of form. */
function readRow<T extends { version: 1 }>(
	raw: string | undefined,
	valid: (row: Partial<T>) => boolean
): T | undefined {
	if (raw === undefined) return undefined;
	let row: Partial<T> | null;
	try {
		row = JSON.parse(raw) as Partial<T> | null;
	} catch {
		return unreadable();
	}
	if (
		!row ||
		typeof row !== 'object' ||
		row.version !== 1 ||
		!valid(row) ||
		JSON.stringify(row) !== raw
	)
		return unreadable();
	return row as T;
}

export const readCloseKeys = (
	tx: Tx,
	channelId: string
): CloseKeys | undefined =>
	readRow<CloseKeys>(
		tx.get(closeKeysKey(channelId)),
		(row) =>
			isHex(row.peer, 33) &&
			isKey(row.consent) &&
			isKey(row.anchor) &&
			isKey(row.script)
	);

export const readCloseAttempt = (
	tx: Tx,
	channelId: string,
	attempt: string
): CloseAttempt | undefined =>
	readRow<CloseAttempt>(
		tx.get(closeAttemptKey(channelId, attempt)),
		(row) =>
			isHex(row.peer, 33) &&
			typeof row.isInitiator === 'boolean' &&
			typeof row.outpoint === 'string' &&
			/^[0-9a-f]{64}:(0|[1-9][0-9]*)$/.test(row.outpoint) &&
			typeof row.stateNumber === 'string' &&
			/^(0|[1-9][0-9]*)$/.test(row.stateNumber) &&
			(row.priorDigest === undefined || isHex(row.priorDigest, 32)) &&
			(row.retained === undefined ||
				(!!row.retained &&
					isHex(row.retained.finalDigest, 32) &&
					isHex(row.retained.txid, 32)))
	);

export const readCloseImport = (
	tx: Tx,
	channelId: string
): CloseImport | undefined =>
	readRow<CloseImport>(
		tx.get(closeImportKey(channelId)),
		(row) =>
			isHex(row.peer, 33) &&
			isHex(row.attempt, 32) &&
			isHex(row.finalDigest, 32) &&
			isHex(row.txid, 32) &&
			isHex(row.blockHash, 32) &&
			isIndex(row.blockHeight)
	);
/** The channels with an imported close, by ID: what a listing asks. */
export const importedChannels = (
	store: lightning.LightningStore
): ReadonlySet<string> =>
	new Set(
		store.transaction((tx) =>
			tx.keys(imports).map((key) => key.slice(imports.length))
		)
	);

/** A part `once` kept as bytes: this side's consent or its authorization. */
export const closeBytes = (raw: string): Buffer =>
	isBase64(raw) ? unbytes(raw) : unreadable();

/** The `final` part. It has no size limit: a close's proofs must never be cut by one. */
export const closeFinal = (raw: string | undefined): CloseFinal | undefined =>
	readRow<CloseFinal>(
		raw,
		(row) =>
			isBase64(row.transaction) &&
			isHex(row.txid, 32) &&
			isHex(row.proofDigest, 32) &&
			isHex(row.layoutDigest, 32) &&
			Array.isArray(row.receipts) &&
			row.receipts.every(
				(r) =>
					!!r &&
					isIndex(r.outputIndex) &&
					isHex(r.assetId, 32) &&
					isBase64(r.file)
			)
	);

/**
 * The live check: every write of a part, and the retain, runs it in its own
 * transaction, so a member that finishes after its abandon writes nothing.
 */
export function requireLiveClose(tx: Tx, at: CloseAt): CloseAttempt {
	const row = readCloseAttempt(tx, at.channelId, at.attempt);
	if (!row || row.peer !== at.peer)
		throw Error('This asset close attempt has ended');
	return row;
}

/** Keeps a part once: a repeat gives the bytes kept first. */
export function keepClosePart(
	tx: Tx,
	at: CloseAt,
	part: ClosePart,
	raw: string
): string {
	requireLiveClose(tx, at);
	const key = closePartKey(at.attempt, part);
	const kept = tx.get(key);
	if (kept !== undefined) return kept;
	tx.put(key, raw);
	return raw;
}

const putAttempt = (tx: Tx, at: CloseAt, row: CloseAttempt): void =>
	tx.put(closeAttemptKey(at.channelId, at.attempt), JSON.stringify(row));

const removeAttempt = (tx: Tx, channelId: string, attempt: string): void => {
	for (const key of tx.keys(partsOf(attempt))) tx.remove(key);
	tx.remove(closeAttemptKey(channelId, attempt));
};

/** The channel's attempts, by whether each is retained. */
function closeAttempts(
	tx: Tx,
	channelId: string
): Record<'live' | 'retained', string[]> {
	const prefix = attemptsOf(channelId);
	const found = { live: [] as string[], retained: [] as string[] };
	for (const key of tx.keys(prefix)) {
		const attempt = key.slice(prefix.length);
		const row = readCloseAttempt(tx, channelId, attempt)!;
		found[row.retained ? 'retained' : 'live'].push(attempt);
	}
	return found;
}

/** The refusals of a new close that stay: `canClose` calls them permanent. */
export const CLOSE_IMPORTED = 'A close of this channel was already imported';
export const TOO_MANY_CLOSES = 'This channel has too many unfinished closes';

/** A channel closes once: with a close imported, no other is proposed. */
export function requireNoImport(tx: Tx, channelId: string): void {
	if (readCloseImport(tx, channelId)) throw Error(CLOSE_IMPORTED);
}
/** Whether a new attempt could start, and the attempts it would sweep. */
export function requireCloseStart(tx: Tx, channelId: string): string[] {
	const { live, retained } = closeAttempts(tx, channelId);
	if (retained.length >= MAX_RETAINED_CLOSES) throw Error(TOO_MANY_CLOSES);
	return live;
}

/**
 * Writes a new attempt's row and, in the same transaction, deletes every
 * other attempt of the channel that is not retained: the engine keeps one
 * session a channel, so each of those is dead. A retained close is kept
 * until one is imported: its proofs are this side's only claim on its units.
 */
export function startCloseAttempt(
	tx: Tx,
	at: CloseAt,
	row: CloseAttempt
): void {
	for (const attempt of requireCloseStart(tx, at.channelId))
		removeAttempt(tx, at.channelId, attempt);
	putAttempt(tx, at, row);
}

/** Marks an attempt retained, once `final` holds the transaction `txid` names. */
export function retainCloseAttempt(
	tx: Tx,
	at: CloseAt,
	retained: { finalDigest: string; txid: string }
): void {
	const row = requireLiveClose(tx, at);
	if (row.retained) {
		if (
			row.retained.finalDigest !== retained.finalDigest ||
			row.retained.txid !== retained.txid
		)
			throw Error('Asset close was retained as another');
		return;
	}
	const final = closeFinal(tx.get(closePartKey(at.attempt, 'final')));
	if (!final || final.txid !== retained.txid)
		throw Error('Asset close has no proofs of this transaction');
	putAttempt(tx, at, { ...row, retained });
}

/**
 * Drops an attempt that ended with its parts. One this host never saw writes
 * nothing. A retained close is kept until one is imported: its proofs are
 * this side's only claim on its units.
 */
export function abandonCloseAttempt(tx: Tx, at: CloseAt): void {
	const row = readCloseAttempt(tx, at.channelId, at.attempt);
	if (!row) return;
	if (row.peer !== at.peer)
		throw Error('Cannot abandon another asset close attempt');
	if (!row.retained) removeAttempt(tx, at.channelId, at.attempt);
}

/** The attempt whose close is retained as exactly this one, or nothing. */
export function retainedAs(
	tx: Tx,
	at: CloseAt,
	close: { finalDigest: string; txid: string }
): CloseAttempt | undefined {
	const row = readCloseAttempt(tx, at.channelId, at.attempt);
	return row &&
		row.peer === at.peer &&
		row.retained?.finalDigest === close.finalDigest &&
		row.retained.txid === close.txid
		? row
		: undefined;
}

/**
 * Writes the import and, in the same transaction, deletes every other
 * attempt of the channel, retained or not: they all spend the output this
 * close spent. The imported attempt stays whole with its proofs, for a
 * reorganisation deeper than the import waited for.
 */
export function importCloseAttempt(
	tx: Tx,
	at: CloseAt,
	row: Omit<CloseImport, 'version' | 'peer' | 'attempt'>
): void {
	const { live, retained } = closeAttempts(tx, at.channelId);
	for (const attempt of [...live, ...retained])
		if (attempt !== at.attempt) removeAttempt(tx, at.channelId, attempt);
	const written: CloseImport = {
		version: 1,
		peer: at.peer,
		attempt: at.attempt,
		finalDigest: row.finalDigest,
		txid: row.txid,
		blockHash: row.blockHash,
		blockHeight: row.blockHeight
	};
	tx.put(closeImportKey(at.channelId), JSON.stringify(written));
}
