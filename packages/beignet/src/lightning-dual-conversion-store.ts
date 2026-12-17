import type { lightning } from 'ts-tap';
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
 * the pass at a start finds the records it settles by it.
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
}

/** The attempt record; its parts live under the same key and a slash. */
export const conversionAttemptKey = (attempt: string): string =>
	conversionNamespace + 'attempt/' + attempt;
/** The releases owed for an abandoned attempt. */
export const conversionReleaseKey = (attempt: string): string =>
	conversionNamespace + 'release/' + attempt;
/**
 * The one tag an attempt's coins and assets are reserved under, as an
 * opening reserves under `dual-open/`.
 */
export const conversionReservation = (attempt: string): string =>
	'dual-conversion/' + attempt;

const id64 = (value: unknown): boolean =>
	typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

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
		!CONVERSION_STATES.includes(record.state as ConversionState)
	)
		throw Error('Unreadable asset conversion record');
	return record as ConversionAttemptRecord;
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
