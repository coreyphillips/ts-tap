import {
	dualRecoveryLocators,
	dualRecoveryPrefix,
	readDualRecoveryLocator
} from './lightning-dual-backup';
import type { lightning } from 'ts-tap';
import {
	conversionNamespace,
	readConversionAttempt
} from './lightning-dual-conversion-store';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/** The rows of a Lightning store that a backup may carry, as the store names them. */
export interface AssetLightningBackup {
	version: 1;
	rows: { key: string; value: string }[];
}

/**
 * What a backup carries: which channels there were, the keys their payouts
 * go to, the proofs of what funded them, the record of each close seen, and
 * what brings the asset change of a signed funding transaction back into
 * the on-chain records, which signs and opens nothing.
 * Nothing else is carried. A funding flow, a quote, an invoice or a payment
 * record restored from an old backup could sign, publish or settle
 * something that is no longer true.
 */
const CARRIED: readonly string[] = [
	'tap/channel/v1/channel/',
	'tap/channel/v1/destination/',
	'tap/channel/v1/destinations/',
	'tap/channel/v1/last/',
	'tap/channel/v1/funding-change/',
	'tap/recovery/v1/channel/',
	'tap/recovery/v1/proof/',
	'tap/recovery/v1/job/',
	dualRecoveryPrefix
];
const RESTORED = 'tap/channel/v1/restored';
const MAX_ROWS = 100_000;

/** The kinds of conversion row a pre-start answer writes, each by one 64-hex id. */
const ANSWERED = /^(attempt|release|revert|reverted)\/([0-9a-f]{64})$/;
/**
 * Whether `key` is a row an abandon or a revert the engine told before the
 * service started writes (#2151 T4b4, contract v1.2 section 2), which stays
 * after their passes ran: an attempt's record in state `abandoned`, its
 * `release/` marker, and a `revert/` row with its `reverted/` marker. With
 * bit 463 on, the engine tells both from its constructor, so a store can
 * hold them before a restore runs into it.
 *
 * Every other key is a store in use, not one being restored: a part, a
 * `quote/`, `quota/`, `digest/`, `era/` or `cancel-release/` row, or a
 * record in another state or one that does not read come only from a
 * process that ran a conversion with a wallet attached. Keeping these rows
 * is no worse than without them: they name attempts of this process's
 * engine, and their passes release only those attempts' tags. Clearing them,
 * or refusing the restore, would lose releases the engine never asks for
 * again. A backup of version 2 (T7) replaces this rule.
 */
const answeredBeforeStart = (
	tx: lightning.LightningStoreTransaction,
	key: string
): boolean => {
	if (!key.startsWith(conversionNamespace)) return false;
	const kind = ANSWERED.exec(key.slice(conversionNamespace.length));
	if (!kind) return false;
	if (kind[1] !== 'attempt') return true;
	try {
		return readConversionAttempt(tx, kind[2])?.state === 'abandoned';
	} catch {
		return false;
	}
};

/** Exactly the rows of `store` that are safe to carry in a backup. */
export const assetLightningBackup = (
	store: lightning.LightningStore
): AssetLightningBackup =>
	store.transaction((tx) => ({
		version: 1,
		rows: [
			...CARRIED.flatMap((scope) =>
				tx.keys(scope).map((key) => ({ key, value: tx.get(key)! }))
			),
			...dualRecoveryLocators(tx).filter((row) => {
				const prior = tx.get(row.key);
				if (prior !== undefined && prior !== row.value)
					throw Error('Conflicting dual funding recovery locators');
				return prior === undefined;
			})
		]
	}));

/**
 * Writes the rows of a backup into `store`, which must hold no Lightning
 * rows but the conversion rows an abandon or a revert the engine told
 * before the service started writes, and resolves to how many it wrote.
 * All of them are written, or none, and those conversion rows stay as
 * they are.
 *
 * The store is then one to bring assets home with, and nothing more: it
 * knows the channels and holds no state to run one. Each channel is listed
 * by `channels()` as not held by the engine.
 */
export const restoreAssetLightningBackup = (
	store: lightning.LightningStore,
	backup: AssetLightningBackup,
	options: { now?: () => bigint } = {}
): number => {
	const invalid = (message: string): never =>
		refuse(BeignetLightningErrorCode.Invalid, message);
	if (
		!backup ||
		backup.version !== 1 ||
		!Array.isArray(backup.rows) ||
		backup.rows.length > MAX_ROWS
	)
		invalid('this is not a backup of asset channels');
	const seen = new Set<string>();
	for (const row of backup.rows) {
		if (
			!row ||
			typeof row.key !== 'string' ||
			typeof row.value !== 'string' ||
			!/^[\x21-\x7e]+$/.test(row.key) ||
			!CARRIED.some(
				(scope) => row.key.startsWith(scope) && row.key.length > scope.length
			)
		)
			invalid('the backup holds a row that a backup may not carry');
		if (row.key.startsWith(dualRecoveryPrefix)) {
			try {
				readDualRecoveryLocator(
					row.key.slice(dualRecoveryPrefix.length),
					row.value
				);
			} catch {
				invalid('the backup holds an invalid dual funding payout locator');
			}
		}
		if (seen.has(row.key)) invalid('the backup holds a row twice');
		seen.add(row.key);
	}
	const at = (
		options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)))
	)();
	return store.transaction((tx) => {
		if (tx.keys('').some((key) => !answeredBeforeStart(tx, key)))
			invalid(
				'the store already holds Lightning rows: a backup goes into an empty one'
			);
		for (const row of backup.rows) tx.put(row.key, row.value);
		tx.put(RESTORED, JSON.stringify({ version: 1, at: at.toString() }));
		return backup.rows.length;
	});
};
