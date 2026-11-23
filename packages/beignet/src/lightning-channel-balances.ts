import { tapchannelmsg, type lightning } from 'ts-tap';
import {
	native,
	type IAuxiliaryChannelInfo,
	type IChannelState
} from './lightning-engine';

type ChannelAssetBalance = lightning.AssetBalance & {
	local?: bigint;
	remote?: bigint;
};

export interface StoredChannelAsset {
	assetId: string;
	amount: string;
	local?: string;
	remote?: string;
}

/** The opening funder owns every issuance before the channel can transfer units. */
export const fundingBalances = (
	assets: readonly lightning.AssetBalance[],
	local: bigint,
	remote: bigint,
	openingInitiator?: boolean
): ChannelAssetBalance[] =>
	assets.map(({ assetId, amount }) => {
		const funded = { assetId: Buffer.from(assetId), amount };
		if (assets.length === 1) return { ...funded, local, remote };
		if (openingInitiator === undefined) return funded;
		return {
			...funded,
			local: openingInitiator ? amount : 0n,
			remote: openingInitiator ? 0n : amount
		};
	});

const sumById = (
	outputs: readonly tapchannelmsg.AssetOutput[]
): Map<string, bigint> => {
	const sums = new Map<string, bigint>();
	for (const output of outputs) {
		const id = output.assetId.toString('hex');
		sums.set(id, (sums.get(id) ?? 0n) + output.amount);
	}
	return sums;
};

/** Attach only the breakdown of the signed local view the engine currently describes. */
export const liveBalances = (
	assets: readonly lightning.AssetBalance[],
	info: IAuxiliaryChannelInfo,
	state: IChannelState | undefined
): ChannelAssetBalance[] => {
	const funded = fundingBalances(
		assets,
		info.localAssetBalance,
		info.remoteAssetBalance
	);
	if (funded.length === 1 || !state || !(state.htlcs instanceof Map))
		return funded;
	const commitments = state.auxiliaryState?.localCommitments;
	if (
		!(commitments instanceof Map) ||
		typeof state.localCommitmentNumber !== 'bigint'
	)
		return funded;
	const data = commitments.get(state.localCommitmentNumber)?.customData;
	if (!Buffer.isBuffer(data)) return funded;
	let view: tapchannelmsg.Commitment;
	try {
		view = tapchannelmsg.decodeCommitment(data);
	} catch {
		return funded;
	}
	if (
		tapchannelmsg.outputSum(view.localAssets) !== info.localAssetBalance ||
		tapchannelmsg.outputSum(view.remoteAssets) !== info.remoteAssetBalance
	)
		return funded;
	const { OFFERED, RECEIVED } = native.channel.HtlcDirection;
	const { PENDING, COMMITTED } = native.channel.HtlcState;
	const held: tapchannelmsg.AssetOutput[] = [];
	const signed = new Map<string, bigint>();
	for (const [direction, htlcs] of [
		[OFFERED, view.outgoingHtlcAssets],
		[RECEIVED, view.incomingHtlcAssets]
	] as const) {
		for (const [id, outputs] of htlcs) {
			signed.set(`${direction}:${id}`, tapchannelmsg.outputSum(outputs));
			held.push(...outputs);
		}
	}
	for (const htlc of state.htlcs.values()) {
		if (
			(htlc.auxiliaryAmount ?? 0n) === 0n ||
			(htlc.state !== PENDING && htlc.state !== COMMITTED)
		)
			continue;
		const key = `${htlc.direction}:${htlc.id}`;
		if (signed.get(key) !== htlc.auxiliaryAmount) return funded;
		signed.delete(key);
	}
	if (signed.size) return funded;
	const totals = sumById([...view.localAssets, ...view.remoteAssets, ...held]);
	if (
		totals.size !== funded.length ||
		funded.some(
			(item) => totals.get(item.assetId.toString('hex')) !== item.amount
		)
	)
		return funded;
	const local = sumById(view.localAssets);
	const remote = sumById(view.remoteAssets);
	return funded.map((item) => {
		const id = item.assetId.toString('hex');
		return {
			...item,
			local: local.get(id) ?? 0n,
			remote: remote.get(id) ?? 0n
		};
	});
};

/** Older rows keep only the aggregate balances. */
export const storedBalances = (
	assets: readonly StoredChannelAsset[],
	local: bigint,
	remote: bigint
): ChannelAssetBalance[] => {
	const funded = fundingBalances(
		assets.map((item) => ({
			assetId: Buffer.from(item.assetId, 'hex'),
			amount: BigInt(item.amount)
		})),
		local,
		remote
	);
	if (funded.length === 1) return funded;
	const balances: ChannelAssetBalance[] = [];
	let localSum = 0n;
	let remoteSum = 0n;
	for (const [index, item] of assets.entries()) {
		if (
			typeof item.local !== 'string' ||
			typeof item.remote !== 'string' ||
			!/^\d+$/.test(item.local) ||
			!/^\d+$/.test(item.remote)
		)
			return funded;
		const ours = BigInt(item.local);
		const theirs = BigInt(item.remote);
		if (ours + theirs > funded[index].amount) return funded;
		localSum += ours;
		remoteSum += theirs;
		balances.push({ ...funded[index], local: ours, remote: theirs });
	}
	return localSum === local && remoteSum === remote ? balances : funded;
};
