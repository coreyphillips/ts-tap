import type { lightning } from 'ts-tap';
import {
	stored,
	keep,
	hex,
	unbytes,
	unpack
} from './lightning-dual-funding-data';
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
