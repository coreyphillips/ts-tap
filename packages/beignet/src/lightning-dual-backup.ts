import { keys, lightning, proof, tapgarden } from 'ts-tap';
import {
	backupEra,
	claimEra,
	conversionRootEra,
	conversionRoots,
	openingChannels,
	type AssetEra,
	type ConversionEra
} from './lightning-asset-era';
import {
	hex,
	ownedScript,
	point,
	unbytes
} from './lightning-dual-funding-data';
import type { WalletFundingHop } from './lightning-engine';

export const dualRecoveryPrefix = 'tap/recovery/v1/dual-opening/';
/**
 * The backup's conversion locators (#2151 T7a, contract v1.1 section 1.1
 * and S1): `<channelId>/<finalDigest>`, one row per conversion to an asset
 * of the channel, both 64 lowercase hex. It sits under the recovery
 * scopes beside the opening's locators and shares no prefix with the
 * conversion's own rows, which a backup never carries: such a row could
 * sign, publish or settle something that is no longer true.
 */
export const conversionRecoveryPrefix = 'tap/recovery/v1/conversion-locator/';
const openingPrefix = 'dual-opening/v1/';
/** The marker a restore writes, which no backup carries. */
const RESTORED = 'tap/channel/v1/restored';

/** What a channel funding member refuses with in restored mode. */
export const RESTORED_FUNDING_TEXT =
	'A restored payout locator cannot confirm or adopt channel funding';
/**
 * Restored mode for `channelId` inside `tx` (#2151 T7a, contract v1.1
 * section 3.1): the restore's marker, and a locator row of the channel
 * from a backup, its opening's or any of its conversion eras'. A channel
 * opened plain and converted holds conversion rows only, and is as
 * restored as one opened with an asset. Only the rows' presence is read:
 * each claim reads the rows themselves through `restoredOwner`.
 */
export const restoredChannel = (
	tx: lightning.LightningStoreTransaction,
	channelId: string
): boolean =>
	tx.get(RESTORED) !== undefined &&
	(tx.get(dualRecoveryPrefix + channelId) !== undefined ||
		tx.keys(conversionRecoveryPrefix + channelId + '/').length !== 0);
/**
 * Restored mode for `channelId`: a restored wallet that holds a payout
 * locator of the channel from a backup, and confirms or adopts no channel
 * funding (the splice members, and the conversion's verify and confirm
 * from #2151 T4a2).
 */
export const restoredFundingLocator = (
	store: lightning.LightningStore,
	channelId: string
): boolean => store.transaction((tx) => restoredChannel(tx, channelId));
/**
 * A store restored from a backup with any locator row (#2151 T7a,
 * contract v1.1 section 3.1): recovery only. It opens no channel and
 * converts none, whichever kind of locator it holds. A store restored from
 * a backup with no locator row (every channel plain at the backup) is not
 * one, and opens and converts as before.
 */
export const restoredStore = (store: lightning.LightningStore): boolean =>
	store.transaction(
		(tx) =>
			tx.get(RESTORED) !== undefined &&
			(tx.keys(dualRecoveryPrefix).length !== 0 ||
				tx.keys(conversionRecoveryPrefix).length !== 0)
	);
export interface DualRecoveryLocator {
	version: 1;
	channelId: string;
	openingOutpoint: string;
	payout: tapgarden.KeyRecord;
	walletGeneration?: 5;
	peerPayoutKey?: string;
}
/**
 * A conversion era's locator as the backup carries it (#2151 T7a,
 * contract v1.1 section 1.1): the opening locator's form at generation 5,
 * its `openingOutpoint` the era's own funding, and three fields a restored
 * claim needs that a record would give the original device: the row's
 * kind, which is the import's conversion flag; the conversion's final
 * digest, which names the row; and this side's role as the channel's
 * opener, which the candidate rule binds the engine's context to.
 */
export interface ConversionRecoveryLocator extends DualRecoveryLocator {
	walletGeneration: 5;
	peerPayoutKey: string;
	kind: 'conversion';
	finalDigest: string;
	isOpener: boolean;
}
/**
 * The owner of a claim and its conversion flag, from one read (#2151 T7a,
 * contract v1.1 section 3.3, Q9): the flag goes beside the owner, never
 * on an object identity a new caller could miss.
 */
export interface RecoveryOwner {
	owner: DualRecoveryLocator;
	conversion: boolean;
}

/** Permit only the public payout locator. A backup cannot carry signing transcripts. */
export function readDualRecoveryLocator(
	channelId: string,
	value: string
): DualRecoveryLocator {
	if (value.length > 512) throw Error('Invalid dual funding recovery locator');
	const record: DualRecoveryLocator = JSON.parse(value);
	const payout = record?.payout;
	if (
		!record ||
		Object.keys(record).length !== (record.walletGeneration === 5 ? 6 : 4) ||
		record.version !== 1 ||
		record.channelId !== channelId ||
		!/^[a-f0-9]{64}$/.test(channelId) ||
		typeof record.openingOutpoint !== 'string' ||
		!/^([a-f0-9]{64}):(0|[1-9][0-9]{0,9})$/.test(record.openingOutpoint) ||
		Number(record.openingOutpoint.slice(65)) > 0xffffffff ||
		!payout ||
		Object.keys(payout).length !== 3 ||
		typeof payout.pubKey !== 'string' ||
		!/^0[23][0-9a-f]{64}$/.test(payout.pubKey) ||
		payout.family !== 212 ||
		!Number.isSafeInteger(payout.index) ||
		payout.index < 0 ||
		payout.index >= 0x80000000
	)
		throw Error('Invalid dual funding recovery locator');
	ownedScript(payout);
	if (record.walletGeneration === 5) {
		if (
			typeof record.peerPayoutKey !== 'string' ||
			!/^02[a-f0-9]{64}$/.test(record.peerPayoutKey) ||
			record.peerPayoutKey === hex(ownedScript(payout))
		)
			throw Error('Invalid peer payout locator');
		keys.parseCompressedPubKey(Buffer.from(record.peerPayoutKey, 'hex'));
	}
	return record;
}

/**
 * The strict reader of a conversion locator row (#2151 T7a, contract v1.1
 * section 1.1 and N12), its channel and final digest taken from its key.
 * A row is public data only: a payout key record, a peer's payout key, a
 * funding outpoint, a digest and a role, never a signing transcript. So
 * the value is at most 1024 bytes, an object of exactly nine keys, of
 * kind `conversion`, naming the key's digest, with a boolean role, at
 * generation 5; the six fields it shares with an opening locator then pass
 * every check of the opening's reader unchanged, its own 512-byte bound
 * among them. Every malformed value, JSON that does not parse and a value
 * that is not an object included, throws this reader's one text, which
 * is never an app's: the restore and the backup say their own.
 */
export function readConversionRecoveryLocator(
	channelId: string,
	finalDigest: string,
	value: string
): ConversionRecoveryLocator {
	const invalid = (): never => {
		throw Error('Invalid conversion payout locator');
	};
	if (typeof value !== 'string' || value.length > 1024) invalid();
	let record: unknown;
	try {
		record = JSON.parse(value);
	} catch {
		return invalid();
	}
	if (!record || typeof record !== 'object' || Array.isArray(record))
		return invalid();
	const row = record as Record<string, unknown>;
	if (
		Object.keys(row).length !== 9 ||
		row.kind !== 'conversion' ||
		!/^[a-f0-9]{64}$/.test(finalDigest) ||
		row.finalDigest !== finalDigest ||
		typeof row.isOpener !== 'boolean' ||
		row.walletGeneration !== 5
	)
		invalid();
	const { kind: _kind, finalDigest: _digest, isOpener: _role, ...rest } = row;
	try {
		readDualRecoveryLocator(channelId, JSON.stringify(rest));
	} catch {
		invalid();
	}
	return row as unknown as ConversionRecoveryLocator;
}

/** A record of the opening, refused when this device holds none. */
function recorded<T>(value: T | undefined): T {
	if (value === undefined) throw Error('Missing original asset channel record');
	return value;
}

/**
 * A conversion era's locator (#2151 T5b2), in the opening locator's form:
 * this side's payout and its peer's payout key, in the channel opener's
 * order, and as `openingOutpoint` the era's own funding, not the
 * channel's opening. Every payout file of the era holds a proof at that
 * outpoint, since its funding history ends there, so a restored receipt
 * descends from it with no walk across the conversion's plain parent,
 * which a channel opened plain never showed this host. A part that does
 * not read gives no locator, so the claim's gate keeps its text.
 */
function conversionLocator(
	era: ConversionEra,
	channelId: string
): DualRecoveryLocator | undefined {
	const local = era.local(),
		paired = era.participants(),
		funding = era.funding();
	if (!local || !paired || !funding) return undefined;
	const mine = local.owner === 'initiator' ? 0 : 1;
	// This side's own payout key as its proposal named it, as for the opening.
	if (paired[mine].payoutKey !== hex(ownedScript(local.payout)))
		throw Error('Incomplete dual funding recovery evidence');
	const { pubKey, family, index } = local.payout;
	return readDualRecoveryLocator(
		channelId,
		JSON.stringify({
			version: 1,
			channelId,
			walletGeneration: 5,
			peerPayoutKey: paired[1 - mine].payoutKey,
			openingOutpoint: funding.outpoint,
			payout: { pubKey, family, index }
		})
	);
}

/**
 * The channel's recovery locator. With `claimed`, the locator of the era
 * a claim on that funding belongs to (#2151 T5b2), which the receipt
 * members and an HTLC claim read; without one, which is the backup's
 * call, the opening's, as before claims found their era by funding.
 * `kind` (#2151 T5b4b) hears the era's kind beside the locator, from the
 * same one read in this transaction, so the import of a confirmed claim
 * takes its conversion flag from the very era its locator names.
 */
export function originalDualRecoveryLocator(
	tx: lightning.LightningStoreTransaction,
	channelId: string,
	claimed?: string,
	kind?: (era: AssetEra['kind']) => void
): DualRecoveryLocator | undefined {
	// Read inside this transaction and used only in it. The locator stands
	// on whole records: a row missing is refused, never read as a value.
	const rows = (key: string): string | undefined => tx.get(key);
	const era =
		claimed === undefined
			? backupEra(rows, channelId)
			: claimEra(rows, (prefix) => tx.keys(prefix), channelId, claimed);
	if (era === undefined) return undefined;
	kind?.(era.kind);
	if (era.kind === 'conversion') return conversionLocator(era, channelId);
	const attempt = era.attempt;
	const local = recorded(era.local());
	if (local.walletGeneration !== 4 && local.walletGeneration !== 5)
		return undefined;
	if (
		local.channelId !== channelId ||
		local.proposal.attempt !== attempt ||
		!tx.get(openingPrefix + 'exits/' + attempt) ||
		hex(ownedScript(local.payout)) !== local.proposal.payoutKey
	)
		throw Error('Incomplete dual funding recovery evidence');
	const funding = recorded(era.funding());
	const transaction = proof.decodeTx(unbytes(funding.transaction));
	if (!transaction.txOut[funding.fundingIndex])
		throw Error('Missing opening funding output');
	const { pubKey, family, index } = local.payout;
	const paired =
		local.walletGeneration === 5 ? recorded(era.participants()) : undefined;
	const value = JSON.stringify({
		version: 1,
		channelId,
		...(paired && {
			walletGeneration: 5,
			peerPayoutKey: paired[local.owner === 'initiator' ? 1 : 0].payoutKey
		}),
		openingOutpoint: point({
			hash: proof.txid(transaction),
			index: funding.fundingIndex
		}),
		payout: { pubKey, family, index }
	});
	return readDualRecoveryLocator(channelId, value);
}

/**
 * The conversion locator rows a backup projects (#2151 T7a, contract v1.1
 * section 1.2, S5 and N6): one per conversion to an asset of every
 * channel, a channel opened plain included, from exactly the roots a
 * claim reads (`conversionRoots`, with the claims' root rule), so a held,
 * stuck, reverted-late or never-adopted era keeps its row: the head is
 * never read. A to-bitcoin root gives no row: its branch is the engine's.
 * Sorted by key.
 *
 * Never a backup that silently drops an era: a record that does not read
 * refuses it ("Unreadable asset conversion record"), since such a record
 * names no channel a later check could see; a to-asset record whose
 * `final` does not read refuses it, as does one whose plan or pair does
 * not read, with the opening's texts; two records on one output, and a
 * record that makes no era, refuse it with the claims' text. Each row is
 * built in the opening locator's form by `conversionLocator`, and its
 * three fields added after its six, in that order.
 */
export function conversionRecoveryLocators(
	tx: lightning.LightningStoreTransaction
): { key: string; value: string }[] {
	// Read inside this transaction and used only in it, as the locator's.
	const rows = (key: string): string | undefined => tx.get(key);
	const { roots, unread } = conversionRoots(rows, (prefix) => tx.keys(prefix));
	if (unread) throw Error('Unreadable asset conversion record');
	const out: { key: string; value: string }[] = [];
	for (const { record, final } of roots) {
		if (record.direction !== 'to-asset') continue;
		if (final === undefined)
			throw Error('Incomplete dual funding recovery evidence');
		const channelId = record.channelId;
		const era = conversionRootEra(
			rows,
			roots.filter((r) => r.record.channelId === channelId),
			channelId,
			final
		)!.era!;
		// The opening's texts for a part that does not read: the claims'
		// own locator gives none there, so that their gate keeps its text.
		recorded(era.local());
		recorded(era.participants());
		out.push({
			key: conversionRecoveryPrefix + channelId + '/' + era.finalDigest,
			value: JSON.stringify({
				...conversionLocator(era, channelId),
				kind: 'conversion',
				finalDigest: era.finalDigest,
				isOpener: era.isOpener
			})
		});
	}
	return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * The owner of a restored claim of `channelId` on `funding` (#2151 T7a,
 * contract v1.1 section 3.2, S8), read inside `tx` from the backup's rows:
 * 1. the conversion row whose `openingOutpoint` is `funding`, the era's own
 *    funding: the seed, every round, and the candidate before its lock;
 * 2. else the conversion row whose `openingOutpoint` is the funding of
 *    `lineage`'s first edge, which for an in-era child is the era's record
 *    edge into the era's own funding (the engine starts every lineage of a
 *    conversion era's claims with that edge);
 * 3. else the opening row, with no flag: today's answer, byte for byte, for
 *    every claim of an opening era, its children included, whose lineages
 *    start at the opening and never at a conversion era's funding (the
 *    eras' fundings are disjoint), and a backup from before a conversion's
 *    release, which holds no row for that era, keeps today's answer there;
 * 4. else undefined, and each site keeps its text for no locator.
 * With `opening`, the opening row's outpoint, which the candidate rule
 * binds a conversion era's claim to on a channel opened with an asset.
 *
 * The pick binds nothing on its own: for a balance claim the row's payout
 * key binds the payout, for every claim and import the descent from the
 * row's outpoint binds the funding, and the row's payout must be this
 * wallet's, so a wrong row refuses or pays this wallet, never another.
 * A conversion row that does not read is skipped (it answers no claim),
 * and the first edge is read only from an array, so an opening era's claim
 * never throws on a corrupt conversion row or on a claim's shape. The
 * opening row is read as before: one that does not read throws, and a
 * storage error throws.
 */
export function restoredOwner(
	tx: lightning.LightningStoreTransaction,
	channelId: string,
	funding: string | undefined,
	lineage: unknown
): (RecoveryOwner & { opening?: string }) | undefined {
	const raw = tx.get(dualRecoveryPrefix + channelId);
	const opening =
		raw === undefined ? undefined : readDualRecoveryLocator(channelId, raw);
	const at = conversionRecoveryPrefix + channelId + '/';
	const rows = tx.keys(at).flatMap((key): ConversionRecoveryLocator[] => {
		const value = tx.get(key)!;
		try {
			return [
				readConversionRecoveryLocator(channelId, key.slice(at.length), value)
			];
		} catch {
			return [];
		}
	});
	const hop = (Array.isArray(lineage) ? lineage[0] : undefined) as
		Partial<WalletFundingHop> | undefined;
	const edge =
		hop && typeof hop === 'object'
			? hop.fundingTxid + ':' + hop.fundingOutputIndex
			: undefined;
	const era =
		rows.find((r) => funding !== undefined && r.openingOutpoint === funding) ??
		rows.find((r) => edge !== undefined && r.openingOutpoint === edge);
	if (era)
		return {
			owner: era,
			conversion: true,
			...(opening && { opening: opening.openingOutpoint })
		};
	return (
		opening && {
			owner: opening,
			conversion: false,
			opening: opening.openingOutpoint
		}
	);
}

/** Project verified openings, including those created before locator backups existed. */
export function dualRecoveryLocators(
	tx: lightning.LightningStoreTransaction
): { key: string; value: string }[] {
	return openingChannels(tx).flatMap((channelId) => {
		const locator = originalDualRecoveryLocator(tx, channelId);
		return locator
			? [
					{
						key: dualRecoveryPrefix + channelId,
						value: JSON.stringify(locator)
					}
				]
			: [];
	});
}
