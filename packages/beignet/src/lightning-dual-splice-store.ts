import type { lightning } from 'ts-tap';
import type { EraRows } from './lightning-asset-era';
import {
	stored,
	keep,
	hex,
	unbytes,
	unhex,
	unpack
} from './lightning-dual-funding-data';
import type { WalletSpliceExitReceipt } from './lightning-dual-splice-exits';
export const spliceNamespace = 'dual-splice/v1/';
export const spliceEvidence = (
	store: lightning.LightningStore,
	key: string
): string | undefined => stored<string>(store, key, spliceNamespace);
export const retainSplice = (
	store: lightning.LightningStore,
	key: string,
	raw: Buffer
): void => keep(store, key, raw, spliceNamespace);
export const spliceKey = (attempt: Buffer): string =>
	'splice/' + hex(attempt) + '/';

export function readSpliceRecord<T>(
	store: lightning.LightningStore,
	key: string
): T {
	const raw = spliceEvidence(store, key);
	if (!raw) throw Error('Missing durable splice record');
	return unpack<T>(unbytes(raw));
}

/**
 * The splice receipt `finalDigest` names on `channelId`, read through
 * `rows` (#2151 T5b2): its pointer `exits/<channelId>/<digest>`, the
 * attempt the pointer names, and that attempt's retained `exits`, with the
 * receipt's identity checked. It is the one parse of a splice receipt:
 * `loadWalletSpliceExits` runs it over a store, a row a transaction, and
 * the claim era over the rows of the transaction it already runs in, the
 * recovery locator's or the backup's, where a store reader would open a
 * second transaction, which the store does not nest. Each refusal is the
 * text the splice loader always gave.
 */
export function spliceExitsAt(
	rows: EraRows,
	channelId: string,
	finalDigest: string
): WalletSpliceExitReceipt {
	unhex(channelId, 32);
	unhex(finalDigest, 32);
	const evidence = (key: string): string | undefined => {
		const raw = rows(spliceNamespace + key);
		return raw === undefined ? undefined : (JSON.parse(raw) as string);
	};
	const pointer = evidence('exits/' + channelId + '/' + finalDigest);
	if (!pointer) throw Error('No retained splice commitments');
	const source = evidence(spliceKey(unbytes(pointer)) + 'exits');
	if (!source) throw Error('Missing retained splice commitments');
	const result = JSON.parse(
		unbytes(source).toString('utf8')
	) as WalletSpliceExitReceipt;
	if (
		result.channelId !== channelId ||
		result.finalDigest !== finalDigest ||
		!Number.isSafeInteger(result.minimumDepth) ||
		result.minimumDepth < 1 ||
		result.minimumDepth > 6 ||
		result.minimumDepth !== result.candidate.minimumDepth
	)
		throw Error('Retained splice exit identity differs');
	return result;
}
export interface SpliceInventory {
	groupKey?: string;
	keys: readonly [string, string];
	balances: {
		assetId: string;
		initiator: string;
		acceptor: string;
		encumbered?: string;
	}[];
}
export interface ActiveSplice {
	finalDigest: string;
	attempt: string;
	outpoint: string;
	stateNumber: string;
	blockHash: string;
	blockHeight: number;
	reconciling: boolean;
}
