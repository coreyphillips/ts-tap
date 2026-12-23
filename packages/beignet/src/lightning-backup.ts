import {
	conversionOutputPrefix,
	conversionOutputRows,
	conversionRecoveryLocators,
	conversionRecoveryPrefix,
	dualRecoveryLocators,
	dualRecoveryPrefix,
	readConversionOutputRow,
	readConversionRecoveryLocator,
	readDualRecoveryLocator
} from './lightning-dual-backup';
import type { lightning } from 'ts-tap';
import {
	conversionNamespace,
	readConversionAttempt
} from './lightning-dual-conversion-store';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/**
 * The rows of a Lightning store that a backup may carry, as the store
 * names them. Version 2 holds a converted channel's era locators (#2151
 * T7a), or a giver's owned conversion outputs (#2151 T7b), which an
 * earlier build does not restore; a backup with neither is version 1, as
 * before.
 */
export interface AssetLightningBackup {
	version: 1 | 2;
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
	dualRecoveryPrefix,
	// Last, so a version 1 backup's rows keep their order (#2151 T7a): a
	// store restored from version 2 backs up its era locators again.
	conversionRecoveryPrefix,
	// After the era locators (#2151 T7b), so a store restored from version 2
	// backs up its owned outputs again, in the order its source wrote them.
	conversionOutputPrefix
];
/** The scopes of version 2 alone (#2151 T7a, T7b): an earlier build restores neither. */
const VERSION_2: readonly string[] = [
	conversionRecoveryPrefix,
	conversionOutputPrefix
];
/** The scopes a version 1 backup may carry: every one but version 2's. */
const CARRIED_V1 = CARRIED.filter((scope) => !VERSION_2.includes(scope));
/** Whether a row is one only version 2 carries: an era locator or an owned output. */
const version2Row = (row: { key: string }): boolean =>
	VERSION_2.some((scope) => row.key.startsWith(scope));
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
 * hold them before a restore runs into it. Keeping them is no worse than
 * without them: they name attempts of this process's engine, and their
 * passes release only those attempts' tags. Clearing them, or refusing the
 * restore, would lose releases the engine never asks for again.
 *
 * Every other key is a store in use, not one being restored: a part, a
 * `quote/`, `quota/`, `digest/`, `era/` or `cancel-release/` row, or a
 * record in another state or one that does not read come only from a
 * process that ran a conversion with a wallet attached. A backup of
 * version 2 keeps this rule (#2151 T7a): its era locators are not under
 * the conversion's namespace, and it carries none of the conversion's rows.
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

/** The restore's refusal, by its text. */
const invalid = (message: string): never =>
	refuse(BeignetLightningErrorCode.Invalid, message);

/**
 * A locator row's channel and funding, or undefined for a row of another
 * scope (#2151 T7a, contract v1.1 section 2 and S5): the opening's read by
 * its reader, a conversion row by the strict one, its channel and final
 * digest its key's. A row that does not read refuses with the restore's
 * text, at the restore and at a version 2 backup alike, so no backup is
 * one its own restore refuses.
 */
const locatorAt = (row: {
	key: string;
	value: string;
}): { channelId: string; outpoint: string } | undefined => {
	if (row.key.startsWith(dualRecoveryPrefix)) {
		const channelId = row.key.slice(dualRecoveryPrefix.length);
		try {
			return {
				channelId,
				outpoint: readDualRecoveryLocator(channelId, row.value).openingOutpoint
			};
		} catch {
			return invalid('the backup holds an invalid dual funding payout locator');
		}
	}
	if (!row.key.startsWith(conversionRecoveryPrefix)) return undefined;
	const named = /^([a-f0-9]{64})\/([a-f0-9]{64})$/.exec(
		row.key.slice(conversionRecoveryPrefix.length)
	);
	try {
		return {
			channelId: named![1],
			outpoint: readConversionRecoveryLocator(named![1], named![2], row.value)
				.openingOutpoint
		};
	} catch {
		return invalid('the backup holds an invalid conversion payout locator');
	}
};
/**
 * An owned output row's channel, or undefined for a row of another scope
 * (#2151 T7b, contract v1.2 section 3): read by the strict reader, its
 * channel and final digest its key's. A row that does not read refuses
 * with the restore's text, at the restore and at a backup alike.
 */
const ownedAt = (row: { key: string; value: string }): string | undefined => {
	if (!row.key.startsWith(conversionOutputPrefix)) return undefined;
	try {
		return readConversionOutputRow(row.key, row.value).channelId;
	} catch {
		return invalid('the backup holds an invalid conversion output row');
	}
};
/**
 * Every owned output beside a locator of its channel (#2151 T7b): a
 * giver's channel always has its opening's row or an era's, since a
 * conversion to bitcoin spends an asset era and a conversion to an asset
 * makes one, so an owned row of no channel is no backup this build wrote.
 * Checked after every row has read, beside the one-funding rule.
 */
const ownedOfChannels = (
	owned: readonly string[],
	locators: readonly { channelId: string }[]
): void => {
	const channels = new Set(locators.map((l) => l.channelId));
	for (const channelId of owned)
		if (!channels.has(channelId))
			invalid('the backup holds a conversion output of no channel');
};
/**
 * One funding, one locator (#2151 T7a): no two locator rows of a channel,
 * an opening's and a conversion's or two conversions', name one funding,
 * since a restored claim on it would then read either era's owner. Checked
 * after every row has read, so a version 1 backup that holds a row twice
 * keeps its own text.
 */
const oneFunding = (
	locators: readonly { channelId: string; outpoint: string }[]
): void => {
	const seen = new Set<string>();
	for (const { channelId, outpoint } of locators) {
		if (seen.has(channelId + ' ' + outpoint))
			invalid('the backup holds two payout locators of one funding');
		seen.add(channelId + ' ' + outpoint);
	}
};

/**
 * Exactly the rows of `store` that are safe to carry in a backup: the
 * carried scopes, then the opening locators the store's openings project,
 * then the era locators its conversions to an asset project, sorted by
 * key (#2151 T7a), then the owned outputs its giver conversions project,
 * sorted by key (#2151 T7b). A projected row equal to a carried one is
 * dropped, and one that differs refuses. The version follows the content:
 * 2 with any era locator or owned output, carried or projected, else 1
 * with exactly the rows a version 1 backup always held, so a store with
 * no conversion that gave it an output and none to an asset backs up as
 * before, byte for byte, and an earlier build restores it. A primary's
 * store whose one conversion is one it gave to bitcoin is version 2.
 */
export const assetLightningBackup = (
	store: lightning.LightningStore
): AssetLightningBackup =>
	store.transaction((tx) => {
		const projected = (row: { key: string; value: string }): boolean => {
			const prior = tx.get(row.key);
			if (prior !== undefined && prior !== row.value)
				throw Error('Conflicting dual funding recovery locators');
			return prior === undefined;
		};
		const rows = [
			...CARRIED.flatMap((scope) =>
				tx.keys(scope).map((key) => ({ key, value: tx.get(key)! }))
			),
			...dualRecoveryLocators(tx).filter(projected),
			...conversionRecoveryLocators(tx).filter(projected),
			...conversionOutputRows(tx).filter(projected)
		];
		if (!rows.some(version2Row)) return { version: 1, rows };
		// The restore's own checks, so a store fault shows at the backup,
		// never first on the day of the restore: each owned row through its
		// strict reader, and beside a locator of its channel (#2151 T7b).
		const locators = rows.flatMap((row) => locatorAt(row) ?? []);
		oneFunding(locators);
		ownedOfChannels(
			rows.flatMap((row) => ownedAt(row) ?? []),
			locators
		);
		return { version: 2, rows };
	});

/**
 * Writes the rows of a backup into `store`, which must hold no Lightning
 * rows but the conversion rows an abandon or a revert the engine told
 * before the service started writes, and resolves to how many it wrote.
 * All of them are written, or none, and those conversion rows stay as
 * they are.
 *
 * A version 2 backup holds a converted channel's era locators (#2151
 * T7a), or a giver's owned conversion outputs (#2151 T7b), and restores
 * only with `assetConversion`, the host that claims and imports them being
 * created with `dualFunding.assetConversion` on. Version 1 restores as
 * before, with the option or without it.
 *
 * The store is then one to bring assets home with, and nothing more: it
 * knows the channels and holds no state to run one. Each channel is listed
 * by `channels()` as not held by the engine.
 */
export const restoreAssetLightningBackup = (
	store: lightning.LightningStore,
	backup: AssetLightningBackup,
	options: { now?: () => bigint; assetConversion?: boolean } = {}
): number => {
	// In this order (#2151 T7a, contract v1.1 N8): the shape and the
	// version, the option, then each row. So a version 2 backup without the
	// option is refused with the option's text whatever its rows hold, and a
	// version 1 backup is checked as before, with the option or without it.
	if (
		!backup ||
		(backup.version !== 1 && backup.version !== 2) ||
		!Array.isArray(backup.rows) ||
		backup.rows.length > MAX_ROWS
	)
		invalid('this is not a backup of asset channels');
	if (backup.version === 2 && options.assetConversion !== true)
		invalid(
			'the backup holds a converted channel: restore it with the assetConversion option'
		);
	// Version 1 never held an era locator or an owned output: one there is
	// no backup's row.
	const scopes = backup.version === 2 ? CARRIED : CARRIED_V1;
	const seen = new Set<string>();
	const locators: { channelId: string; outpoint: string }[] = [];
	const owned: string[] = [];
	for (const row of backup.rows) {
		if (
			!row ||
			typeof row.key !== 'string' ||
			typeof row.value !== 'string' ||
			!/^[\x21-\x7e]+$/.test(row.key) ||
			!scopes.some(
				(scope) => row.key.startsWith(scope) && row.key.length > scope.length
			)
		)
			invalid('the backup holds a row that a backup may not carry');
		const locator = locatorAt(row);
		if (locator) locators.push(locator);
		const output = ownedAt(row);
		if (output) owned.push(output);
		if (seen.has(row.key)) invalid('the backup holds a row twice');
		seen.add(row.key);
	}
	oneFunding(locators);
	ownedOfChannels(owned, locators);
	// The version follows the content: a version 2 with neither an era
	// locator nor an owned output is no backup this build wrote.
	if (backup.version === 2 && !backup.rows.some(version2Row))
		invalid('this is not a backup of asset channels');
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
