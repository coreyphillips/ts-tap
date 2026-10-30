import { U64_MAX } from '../encoding';
import { TapError } from '../errors';
import {
	hasAssetHtlcRecords,
	htlcFromCustomRecords,
	sumAssetBalances,
	type AssetBalance
} from '../lightning/htlc';
import { TapchannelErrorCode } from './errors';

export type CommitmentParty = 'local' | 'remote';
export type HtlcEntryType =
	| 'add'
	| 'settle'
	| 'fail'
	| 'malformed-fail'
	| 'fee-update';
export interface HtlcDescriptor {
	type: HtlcEntryType;
	htlcIndex: bigint;
	parentIndex?: bigint;
	amountMsat: bigint;
	timeout: number;
	paymentHash: Buffer;
	customRecords: ReadonlyMap<bigint, Buffer>;
	addHeight: { local: bigint; remote: bigint };
	removeHeight: { local: bigint; remote: bigint };
}
export interface HtlcView {
	local: readonly HtlcDescriptor[];
	remote: readonly HtlcDescriptor[];
	nextHeight: bigint;
	feePerKw: bigint;
}
export interface DecodedHtlc extends HtlcDescriptor {
	assetBalances: AssetBalance[];
}
export interface DecodedView {
	local: DecodedHtlc[];
	remote: DecodedHtlc[];
	feePerKw: bigint;
}
export interface ComputedView {
	localBalance: bigint;
	remoteBalance: bigint;
	assets: DecodedView;
	bitcoin: DecodedView;
}
const checked = (value: bigint): bigint => {
	if (typeof value !== 'bigint' || value < 0n || value > U64_MAX)
		throw new TapError(
			TapchannelErrorCode.InvalidAmount,
			'channel amount outside uint64'
		);
	return value;
};

/** Pure pinned ComputeView over Beignet's already height-assigned update logs. */
export const computeView = (
	localBalance: bigint,
	remoteBalance: bigint,
	party: CommitmentParty,
	view: HtlcView
): ComputedView => {
	checked(localBalance);
	checked(remoteBalance);
	checked(view.nextHeight);
	const result: ComputedView = {
		localBalance,
		remoteBalance,
		assets: { local: [], remote: [], feePerKw: view.feePerKw },
		bitcoin: { local: [], remote: [], feePerKw: view.feePerKw }
	};
	const index = (
		entries: readonly HtlcDescriptor[]
	): Map<bigint, HtlcDescriptor> => {
		const map = new Map<bigint, HtlcDescriptor>();
		for (const entry of entries) {
			checked(entry.htlcIndex);
			if (entry.type !== 'add') continue;
			if (map.has(entry.htlcIndex))
				throw new TapError(
					TapchannelErrorCode.InvalidHtlc,
					'duplicate HTLC index'
				);
			map.set(entry.htlcIndex, entry);
		}
		return map;
	};
	const local = index(view.local),
		remote = index(view.remote);
	const skipLocal = new Set<bigint>(),
		skipRemote = new Set<bigint>();
	const remove = (
		entries: readonly HtlcDescriptor[],
		parents: Map<bigint, HtlcDescriptor>,
		skip: Set<bigint>,
		incoming: boolean
	): void => {
		for (const entry of entries) {
			if (entry.type === 'add' || entry.type === 'fee-update') continue;
			if (
				!['settle', 'fail', 'malformed-fail'].includes(entry.type) ||
				entry.parentIndex === undefined
			)
				throw new TapError(TapchannelErrorCode.InvalidHtlc, 'invalid removal');
			const parent = parents.get(entry.parentIndex);
			if (!parent || skip.has(entry.parentIndex))
				throw new TapError(
					TapchannelErrorCode.InvalidHtlc,
					'missing or multiply removed HTLC'
				);
			skip.add(entry.parentIndex);
			if (!hasAssetHtlcRecords(parent.customRecords)) continue;
			const amount = sumAssetBalances(
				htlcFromCustomRecords(parent.customRecords).balances
			);
			if (entry.removeHeight[party] !== view.nextHeight) continue;
			const creditLocal = incoming === (entry.type === 'settle');
			if (creditLocal)
				result.localBalance = checked(result.localBalance + amount);
			else result.remoteBalance = checked(result.remoteBalance + amount);
		}
	};
	remove(view.local, remote, skipRemote, true);
	remove(view.remote, local, skipLocal, false);
	const add = (
		entries: readonly HtlcDescriptor[],
		skip: Set<bigint>,
		incoming: boolean
	): void => {
		for (const entry of entries) {
			if (entry.type !== 'add' || skip.has(entry.htlcIndex)) continue;
			const asset = hasAssetHtlcRecords(entry.customRecords);
			const balances = asset
				? htlcFromCustomRecords(entry.customRecords).balances
				: [];
			const decoded = { ...entry, assetBalances: balances };
			(asset ? result.assets : result.bitcoin)[
				incoming ? 'remote' : 'local'
			].push(decoded);
			if (!asset || entry.addHeight[party] !== view.nextHeight) continue;
			const amount = sumAssetBalances(balances);
			if (incoming)
				result.remoteBalance = checked(result.remoteBalance - amount);
			else result.localBalance = checked(result.localBalance - amount);
		}
	};
	add(view.local, skipLocal, false);
	add(view.remote, skipRemote, true);
	return result;
};

/** Reject HTLC asset substitution before sum-only channel allocation. */
export const validateViewAssetIds = (
	view: DecodedView,
	assetIds: readonly Buffer[],
	groupKey?: Buffer
): void => {
	const allowed = new Set(assetIds.map((id) => id.toString('hex')));
	if (groupKey) allowed.add(groupKey.subarray(1).toString('hex'));
	for (const entry of [...view.local, ...view.remote])
		for (const balance of entry.assetBalances)
			if (!allowed.has(balance.assetId.toString('hex')))
				throw new TapError(
					TapchannelErrorCode.AssetMismatch,
					'HTLC declares an asset not held by this channel'
				);
};
