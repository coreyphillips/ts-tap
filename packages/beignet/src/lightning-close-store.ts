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
	const prefix = attemptsOf(at.channelId);
	const dead: string[] = [];
	let retained = 0;
	for (const key of tx.keys(prefix)) {
		const attempt = key.slice(prefix.length);
		if (readCloseAttempt(tx, at.channelId, attempt)!.retained) retained++;
		else dead.push(attempt);
	}
	if (retained >= MAX_RETAINED_CLOSES)
		throw Error('This channel has too many unfinished closes');
	for (const attempt of dead) removeAttempt(tx, at.channelId, attempt);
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
