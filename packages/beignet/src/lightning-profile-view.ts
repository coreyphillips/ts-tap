import { Transaction } from 'bitcoinjs-lib';
import { asset, type lightning, proof, tapgarden } from 'ts-tap';
import {
	hex,
	stored,
	unbytes,
	unpack,
	type Proposal
} from './lightning-dual-funding-data';
import { spliceEvidence } from './lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from './lightning-dual-update';
import {
	liveFundings,
	openingOf,
	type Balance,
	type UpdateLedger
} from './lightning-dual-update-state';
import type {
	IAssetUpdateAmount,
	IProfileChannelHtlc
} from './lightning-engine';

/** Units of one asset ID. */
export interface AssetProfileUnits {
	assetId: Buffer;
	units: bigint;
}

/**
 * The ledger of a channel of the private splice profile, as this wallet
 * signed it: every live funding's balances and HTLCs at the wallet's last
 * secured round, and what this side can send and receive by issuance.
 */
export interface AssetProfileChannelView {
	channelId: Buffer;
	/** This side opened the channel. */
	initiator: boolean;
	/** The last round this device secured. Absent before the first. */
	head?: { stateNumber: bigint; digest: Buffer };
	/**
	 * Each funding a round covers, the root first: the opening or the
	 * active splice's, then each splice whose transaction is signed and not
	 * yet confirmed. A splice still being built is not among them.
	 */
	fundings: {
		outpoint: string;
		/** Units outside HTLCs, by asset ID. */
		balances: { assetId: Buffer; local: bigint; peer: bigint }[];
		htlcs: {
			id: bigint;
			offeredBy: 'local' | 'peer';
			paymentHash: Buffer;
			allocations: AssetProfileUnits[];
		}[];
		/** The next HTLC id of each side. */
		next: { local: bigint; peer: bigint };
	}[];
	/** The issuances every live funding holds, sorted. */
	issuances: Buffer[];
	/** The group of the channel's assets, 33 bytes. */
	groupKey?: Buffer;
	/**
	 * By issuance, the least units this side holds across the fundings,
	 * less its offered HTLCs not yet in a round it secured.
	 */
	free: AssetProfileUnits[];
	/** By issuance, the least units the peer holds across the fundings. */
	peer: AssetProfileUnits[];
	/** This side's pending adds take more than it holds of an issuance: that one reads 0. */
	overcommitted?: true;
	/** The ledger could not be read: no units are given. */
	unreadable?: true;
}

const agreementKey = (channelId: string, height: bigint): string =>
	`update/${channelId}/${height}/agreement`;

/**
 * The last round this device secured over `channelId`, by point reads
 * only. A round's agreement is written once at each height from 1, at its
 * sign and before its receipt is retained, so the highest agreed height is
 * found by doubling, then bisecting, with heights compared as numbers. The
 * namespace holds every round's records, which a scan would read and
 * decrypt whole. The head is that height when its receipt is retained,
 * else the one below it.
 */
export const profileUpdateHead = (
	store: lightning.LightningStore,
	channelId: string
): { stateNumber: bigint; digest: string } | undefined => {
	const agreed = new Map<bigint, string | undefined>();
	const agreement = (height: bigint): string | undefined => {
		if (!agreed.has(height))
			agreed.set(
				height,
				spliceEvidence(store, agreementKey(channelId, height))
			);
		return agreed.get(height);
	};
	if (agreement(1n) === undefined) return undefined;
	let low = 1n;
	let high = 2n;
	while (agreement(high) !== undefined) {
		low = high;
		high *= 2n;
	}
	while (high - low > 1n) {
		const middle = (low + high) / 2n;
		if (agreement(middle) === undefined) high = middle;
		else low = middle;
	}
	const at = (height: bigint): { stateNumber: bigint; digest: string } => ({
		stateNumber: height,
		digest: hex(unbytes(agreement(height)!))
	});
	const top = at(low);
	if (
		spliceEvidence(
			store,
			`update/${channelId}/${low}/${top.digest}/retained`
		) !== undefined
	)
		return top;
	return low > 1n ? at(low - 1n) : undefined;
};

/**
 * The least units by issuance across `fundings`, over the issuances every
 * one of them holds: a round moves no other, and a pending splice can add
 * or drop one. This side's `pending` adds come off its free units, and an
 * issuance they overdraw reads 0 with `overcommitted`.
 */
export const profileLeast = (
	fundings: AssetProfileChannelView['fundings'],
	pending: readonly { allocations?: readonly IAssetUpdateAmount[] }[]
): Pick<
	AssetProfileChannelView,
	'issuances' | 'free' | 'peer' | 'overcommitted'
> => {
	const ids = fundings.length
		? fundings
				.map((f) => f.balances.map((b) => hex(b.assetId)))
				.reduce((all, held) => all.filter((id) => held.includes(id)))
				.sort()
		: [];
	const least = (id: string, side: 'local' | 'peer'): bigint =>
		fundings
			.map((f) => f.balances.find((b) => hex(b.assetId) === id)![side])
			.reduce((low, units) => (units < low ? units : low));
	let overcommitted = false;
	const free = ids.map((id): AssetProfileUnits => {
		let units = least(id, 'local');
		for (const htlc of pending)
			for (const item of htlc.allocations ?? [])
				if (item.assetId.toLowerCase() === id) units -= item.units;
		if (units < 0n) {
			overcommitted = true;
			units = 0n;
		}
		return { assetId: Buffer.from(id, 'hex'), units };
	});
	return {
		issuances: ids.map((id) => Buffer.from(id, 'hex')),
		free,
		peer: ids.map((id) => ({
			assetId: Buffer.from(id, 'hex'),
			units: least(id, 'peer')
		})),
		...(overcommitted ? { overcommitted: true as const } : {})
	};
};

/** The paired proposals of an opening attempt, as the opening kept them. */
const proposalsOf = (
	store: lightning.LightningStore,
	attempt: string
): [Proposal, Proposal] => {
	const raw = stored<string>(store, 'paired/' + attempt);
	if (!raw) throw Error('Missing original asset channel record');
	return unpack<[Proposal, Proposal]>(unbytes(raw));
};

const unitsOf = (
	balances: readonly Balance[]
): AssetProfileChannelView['fundings'][number]['balances'] =>
	balances.map((b) => ({
		assetId: Buffer.from(b.id, 'hex'),
		local: BigInt(b.local),
		peer: BigInt(b.peer)
	}));

/** The view with what the wallet's own lists read besides: the root funding's satoshis. */
export interface ProfileChannelRead {
	view: AssetProfileChannelView;
	rootSatoshis?: bigint;
}

/**
 * The view of `channelId` read from the store, with `htlcs` the engine's
 * info lists for it: synchronous, store reads only, and never a throw.
 * Undefined when the store holds no opening of the channel. A read that
 * fails (a reorganisation being reconciled, a funding with no receipt at
 * the head, a store fault) gives `unreadable`, with the fundings read so
 * far, and the fault goes to `onError`.
 */
export const readProfileChannel = (
	store: lightning.LightningStore,
	channelId: Buffer,
	htlcs: readonly IProfileChannelHtlc[],
	onError?: (error: unknown) => void
): ProfileChannelRead | undefined => {
	const id = hex(channelId);
	const view: AssetProfileChannelView = {
		channelId: Buffer.from(channelId),
		initiator: false,
		fundings: [],
		issuances: [],
		free: [],
		peer: []
	};
	let rootSatoshis: bigint | undefined;
	try {
		if (stored<string>(store, 'channel/' + id) === undefined) return undefined;
		const opening = openingOf(store, id);
		view.initiator = opening.local.owner === 'initiator';
		const { live, candidates } = liveFundings(store, id, opening);
		// Both proposals name the same group, checked when they were paired.
		const group = proposalsOf(store, opening.attempt)[0].group;
		if (group) view.groupKey = Buffer.from(group, 'hex');
		const head = profileUpdateHead(store, id);
		if (head)
			view.head = {
				stateNumber: head.stateNumber,
				digest: Buffer.from(head.digest, 'hex')
			};
		let next: bigint | undefined;
		for (const outpoint of live) {
			const funding = candidates.get(outpoint)!;
			const ledger: UpdateLedger = head
				? loadWalletUpdateReceipt(
						store,
						id,
						head.digest,
						String(head.stateNumber),
						outpoint
					).ledger
				: {
						balances: funding.balances,
						htlcs: [],
						next: { local: '0', peer: '0' }
					};
			if (rootSatoshis === undefined) {
				const tx = Transaction.fromBuffer(unbytes(funding.final.transaction));
				rootSatoshis = BigInt(tx.outs[funding.final.fundingIndex].value);
			}
			next ??= BigInt(ledger.next.local);
			view.fundings.push({
				outpoint,
				balances: unitsOf(ledger.balances),
				htlcs: ledger.htlcs.map((h) => ({
					id: BigInt(h.id),
					offeredBy: h.offeredBy,
					paymentHash: Buffer.from(h.paymentHash, 'hex'),
					allocations: h.allocations.map((a) => ({
						assetId: Buffer.from(a.assetId, 'hex'),
						units: BigInt(a.units)
					}))
				})),
				next: {
					local: BigInt(ledger.next.local),
					peer: BigInt(ledger.next.peer)
				}
			});
		}
		// This side's adds the engine lists after the state the wallet
		// secured: an add already in a secured round is in its balances.
		const pending = htlcs.filter(
			(htlc) => htlc.direction === 'offered' && htlc.htlcId >= (next ?? 0n)
		);
		Object.assign(view, profileLeast(view.fundings, pending));
		return { view, ...(rootSatoshis === undefined ? {} : { rootSatoshis }) };
	} catch (error) {
		try {
			onError?.(error);
		} catch {
			// A reporter that fails changes nothing of the view.
		}
		view.unreadable = true;
		return { view };
	}
};

/**
 * The view of a channel of the private splice profile (`readProfileChannel`),
 * or undefined when the store holds no opening of it.
 */
export const profileChannelView = (
	store: lightning.LightningStore,
	channelId: Buffer,
	htlcs: readonly IProfileChannelHtlc[],
	onError?: (error: unknown) => void
): AssetProfileChannelView | undefined =>
	readProfileChannel(store, channelId, htlcs, onError)?.view;

/**
 * The decimal display of an issuance of the channel, from the meta its
 * first proof reveals, where a proposal of the opening carries that proof
 * file. Undefined when none does or it cannot be read: the dual opening
 * keeps no decimal display of its own.
 */
export const profileDecimalDisplay = (
	store: lightning.LightningStore,
	channelId: Buffer,
	issuance: Buffer
): number | undefined => {
	try {
		const pointer = stored<string>(store, 'channel/' + hex(channelId));
		if (pointer === undefined) return undefined;
		for (const proposal of proposalsOf(store, hex(unbytes(pointer))))
			for (const input of proposal.inputs)
				for (const held of input.assets) {
					const first = proof.fileProofAt(
						proof.decodeFile(unbytes(held.history)),
						0
					);
					if (first.metaReveal && asset.assetId(first.asset).equals(issuance))
						return tapgarden.seedlingDecDisplay(first.metaReveal);
				}
	} catch {
		// What cannot be read shows no decimals.
	}
	return undefined;
};
