import { keys, lightning, proof, tapgarden } from 'ts-tap';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	hex,
	ownedScript,
	point,
	unbytes,
	unpack,
	type LocalPlan,
	type Proposal
} from './lightning-dual-funding-data';

export const dualRecoveryPrefix = 'tap/recovery/v1/dual-opening/';
const openingPrefix = 'dual-opening/v1/';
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

export function originalDualRecoveryLocator(
	tx: lightning.LightningStoreTransaction,
	channelId: string
): DualRecoveryLocator | undefined {
	const pointer = tx.get(openingPrefix + 'channel/' + channelId);
	if (pointer === undefined) return undefined;
	const attempt = hex(unbytes(JSON.parse(pointer)));
	const local: LocalPlan = JSON.parse(
		tx.get(openingPrefix + 'local/' + attempt)!
	);
	if (local.walletGeneration !== 4 && local.walletGeneration !== 5)
		return undefined;
	if (
		local.channelId !== channelId ||
		local.proposal.attempt !== attempt ||
		!tx.get(openingPrefix + 'exits/' + attempt) ||
		hex(ownedScript(local.payout)) !== local.proposal.payoutKey
	)
		throw Error('Incomplete dual funding recovery evidence');
	const funding = unpack<FinalOpeningFunding>(
		unbytes(JSON.parse(tx.get(openingPrefix + 'final/' + attempt)!))
	);
	const transaction = proof.decodeTx(unbytes(funding.transaction));
	if (!transaction.txOut[funding.fundingIndex])
		throw Error('Missing opening funding output');
	const { pubKey, family, index } = local.payout;
	const paired =
		local.walletGeneration === 5
			? unpack<[Proposal, Proposal]>(
					unbytes(JSON.parse(tx.get(openingPrefix + 'paired/' + attempt)!))
				)
			: undefined;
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
	const prefix = openingPrefix + 'channel/';
	return tx.keys(prefix).flatMap((key) => {
		const channelId = key.slice(prefix.length);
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
