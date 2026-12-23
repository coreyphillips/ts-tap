import { keys, lightning, proof, tapgarden } from 'ts-tap';
import {
	backupEra,
	claimEra,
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

export const dualRecoveryPrefix = 'tap/recovery/v1/dual-opening/';
const openingPrefix = 'dual-opening/v1/';

/** What a channel funding member refuses with in restored mode. */
export const RESTORED_FUNDING_TEXT =
	'A restored payout locator cannot confirm or adopt channel funding';
/**
 * Restored mode for `channelId`: a restored wallet that holds the
 * channel's payout locator from a backup, and confirms or adopts no
 * channel funding (the splice members, and the conversion's verify and
 * confirm from #2151 T4a2).
 */
export const restoredFundingLocator = (
	store: lightning.LightningStore,
	channelId: string
): boolean =>
	store.transaction(
		(tx) =>
			tx.get('tap/channel/v1/restored') !== undefined &&
			tx.get(dualRecoveryPrefix + channelId) !== undefined
	);
export interface DualRecoveryLocator {
	version: 1;
	channelId: string;
	openingOutpoint: string;
	payout: tapgarden.KeyRecord;
	walletGeneration?: 5;
	peerPayoutKey?: string;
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
