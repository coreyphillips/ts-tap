import { proof, type lightning } from 'ts-tap';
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
const OWN = 'own/';
/**
 * The row of one of this side's own change or withdrawal files of the
 * splice at `prefix` (its `spliceKey`), as its finalize keeps it beside a
 * version 2 bundle (#245): `own/<outputIndex>/<assetId>`, the file's bytes.
 */
export const spliceOwnKey = (
	prefix: string,
	outputIndex: number,
	assetId: string
): string => prefix + OWN + outputIndex + '/' + assetId;
/**
 * The own files the splice at `prefix` kept (#245), each with its row's
 * `<outputIndex>/<assetId>` and the file's bytes as the row holds them, in
 * key order.
 */
export function retainedOwnFiles(
	store: lightning.LightningStore,
	prefix: string
): { key: string; file: proof.File; bytes: Buffer }[] {
	const at = spliceNamespace + prefix + OWN;
	return store
		.transaction((tx) =>
			tx.keys(at).map((key) => ({
				key: key.slice(at.length),
				raw: JSON.parse(tx.get(key)!) as string
			}))
		)
		.map(({ key, raw }) => {
			const bytes = unbytes(raw);
			return { key, file: proof.decodeFile(bytes), bytes };
		});
}

export function readSpliceRecord<T>(
	store: lightning.LightningStore,
	key: string
): T {
	const raw = spliceEvidence(store, key);
	if (!raw) throw Error('Missing durable splice record');
	return unpack<T>(unbytes(raw));
}
/**
 * A splice receipt's row bytes (#245): its JSON, the bytes `pack` gives up
 * to 4 MiB, without the one-object bound. A receipt keeps both branches'
 * funding proofs in hex, each bounded where it is made (the bundle by its
 * encoder, the exits by their verified rows), so the two together can pass
 * 4 MiB. Both retain paths write the receipt through it.
 */
export const spliceReceiptBytes = (receipt: WalletSpliceExitReceipt): Buffer =>
	Buffer.from(JSON.stringify(receipt));
/**
 * A splice receipt row read back, without the one-object bound: a row that
 * is not the codec's own bytes of what it holds is refused with `unpack`'s
 * text. Every receipt reader reads through it.
 */
export function readSpliceReceipt(raw: Buffer): WalletSpliceExitReceipt {
	const receipt = JSON.parse(raw.toString('utf8')) as WalletSpliceExitReceipt;
	if (!spliceReceiptBytes(receipt).equals(raw))
		throw Error('Noncanonical asset opening object');
	return receipt;
}
/**
 * The receipt the splice at `prefix` (its `spliceKey`) retained, through
 * the codec, as the rounds' inventories and the generation read it: a
 * missing row is refused with `readSpliceRecord`'s text.
 */
export function retainedSpliceReceipt(
	store: lightning.LightningStore,
	prefix: string
): WalletSpliceExitReceipt {
	const raw = spliceEvidence(store, prefix + 'exits');
	if (!raw) throw Error('Missing durable splice record');
	return readSpliceReceipt(unbytes(raw));
}

/**
 * The splice receipt `finalDigest` names on `channelId`, read through
 * `rows` (#2151 T5b2): its pointer `exits/<channelId>/<digest>`, the
 * attempt the pointer names, and that attempt's retained `exits`, with the
 * receipt's identity checked. It is the one parse of a splice receipt
 * by its final digest, through the receipt codec (#245):
 * `loadWalletSpliceExits` runs it over a store, a row a transaction, and
 * the claim era over the rows of the transaction it already runs in, the
 * recovery locator's or the backup's, where a store reader would open a
 * second transaction, which the store does not nest. Each refusal is the
 * text the splice loader always gave, but the codec's canonical check,
 * which refuses with `unpack`'s "Noncanonical asset opening object".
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
	const result = readSpliceReceipt(unbytes(source));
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
