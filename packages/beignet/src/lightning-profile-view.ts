import { Transaction } from 'bitcoinjs-lib';
import { asset, type lightning, proof, tapgarden } from 'ts-tap';
import { hex, unbytes } from './lightning-dual-funding-data';
import {
	headlessHold,
	readAssetEra,
	seedMismatched,
	storeKeys,
	storeRows,
	type AssetEra,
	type ConversionEra,
	type OpeningEra
} from './lightning-asset-era';
import { spliceEvidence } from './lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from './lightning-dual-update';
import {
	conversionChildren,
	enrolledEra,
	liveFundings,
	participantBalances,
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
	/**
	 * The channel's current era is a conversion's: its funding, group and
	 * units are that conversion's, and payments take them as any channel's
	 * (#2151 T5b3).
	 */
	converted?: true;
	/**
	 * The engine holds the channel on this era's funding: a retraction of
	 * its conversion waits for reconciliation, a later conversion over it is
	 * stuck, or a conversion it started from holds it with no head that
	 * names it (#2151 T5b3). No payment takes its units.
	 */
	held?: true;
}

const agreementKey = (channelId: string, height: bigint): string =>
	`update/${channelId}/${height}/agreement`;

/**
 * The last round this device secured over `channelId` in an era whose
 * first round is at `from`, by point reads only. A round's agreement is
 * written once at each height from `from`, at its sign and before its
 * receipt is retained, so the highest agreed height is found by doubling,
 * then bisecting, with heights compared as numbers. The namespace holds
 * every round's records, which a scan would read and decrypt whole. The
 * head is that height when its receipt is retained, else the one below it,
 * and never a height below `from` (#2151 T5b1): heights continue across
 * eras, so the rows below an era's seed are an earlier era's rounds, whose
 * receipts name another funding. A conversion era's search starts at its
 * seed plus 1, and the opening's at 1. With `ceiling` (#2151 T5b3), the
 * seed of a stuck conversion over the era, no height above it is read as
 * agreed: those rounds would be the stuck era's. A defence only, since no
 * real flow writes a round above it (`readAssetEra`'s stuck era).
 */
export const profileUpdateHead = (
	store: lightning.LightningStore,
	channelId: string,
	from: bigint,
	ceiling?: bigint
): { stateNumber: bigint; digest: string } | undefined => {
	const agreed = new Map<bigint, string | undefined>();
	const agreement = (height: bigint): string | undefined => {
		if (ceiling !== undefined && height > ceiling) return undefined;
		if (!agreed.has(height))
			agreed.set(
				height,
				spliceEvidence(store, agreementKey(channelId, height))
			);
		return agreed.get(height);
	};
	if (agreement(from) === undefined) return undefined;
	let low = from;
	let high = from * 2n;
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
	return low > from ? at(low - 1n) : undefined;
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

/** A funding the view reads, root first: its outpoint, its balances at the era's first state, and its satoshis. */
interface ViewFunding {
	outpoint: string;
	balances: Balance[];
	satoshis(): bigint;
}

/**
 * An opening's fundings as a round covers them: the root (the active
 * splice's head or the opening) and each pending splice candidate, read
 * as before #2151 T5b1, with this side's role and the group set on `view`
 * as they read, so a fault after them keeps them.
 */
const openingFundings = (
	store: lightning.LightningStore,
	id: string,
	era: OpeningEra,
	view: AssetProfileChannelView
): ViewFunding[] => {
	const enrolled = enrolledEra(era);
	view.initiator = enrolled.local.owner === 'initiator';
	const { live, candidates } = liveFundings(store, id, enrolled);
	// Both proposals name the same group, checked when they were paired.
	// liveFundings read them; a pair missing is refused as it refused.
	const pair = era.participants();
	if (pair === undefined) throw Error('Missing original asset channel record');
	const group = pair[0].group;
	if (group) view.groupKey = Buffer.from(group, 'hex');
	return live.map((outpoint): ViewFunding => {
		const funding = candidates.get(outpoint)!;
		return {
			outpoint,
			balances: funding.balances,
			satoshis: (): bigint => {
				const tx = Transaction.fromBuffer(unbytes(funding.final.transaction));
				return BigInt(tx.outs[funding.final.fundingIndex].value);
			}
		};
	});
};

/**
 * A conversion era's fundings (#2151 T5b1, contract v1.2 S3; #2151 T5b4a,
 * contract v1.2 section 2): the era's own funding as the base, from
 * `funding()`, with its seed's units from `participants()`, this side's
 * first, then the era's own splice children by `conversionChildren`, the
 * one reader `liveFundings` shares: the root from the era's own splice
 * head, the pending children and each child's first-state units, its
 * inventory's. Only the base is built apart, so a conversion era whose
 * `binding` does not read still lists its seed units. It reads the era's
 * own head and children, never era 0's `active/` head, which still stands
 * after a conversion of an opening with a splice and would give an earlier
 * era's funding as this one's root, and it calls neither `enrolledEra` nor
 * `liveFundings`. `initiator` is the opener role, as `local().owner` gives
 * it, and the group is the giver's, the one proposal that names it.
 */
const conversionFundings = (
	store: lightning.LightningStore,
	id: string,
	era: ConversionEra,
	view: AssetProfileChannelView
): ViewFunding[] => {
	const local = era.local();
	if (!local)
		throw Error(
			'Update requires the original enrolled device and channel role'
		);
	view.initiator = local.owner === 'initiator';
	const pair = era.participants();
	const funding = era.funding();
	if (pair === undefined || funding === undefined)
		throw Error('Missing original asset channel record');
	const group = pair[0].group;
	if (group) view.groupKey = Buffer.from(group, 'hex');
	const mine = view.initiator ? 0 : 1;
	const base: ViewFunding = {
		outpoint: funding.outpoint,
		balances: participantBalances([pair[mine], pair[1 - mine]]),
		satoshis: (): bigint => funding.valueSats
	};
	const { root, children, pending } = conversionChildren(
		store,
		id,
		era,
		local,
		funding.outpoint
	);
	return [...new Set([root, ...pending])].map((outpoint): ViewFunding => {
		if (outpoint === base.outpoint) return base;
		const child = children.get(outpoint);
		if (!child) throw Error('Missing original asset channel record');
		return {
			outpoint,
			balances: child.balances,
			satoshis: (): bigint => {
				const tx = Transaction.fromBuffer(unbytes(child.final.transaction));
				return BigInt(tx.outs[child.final.fundingIndex].value);
			}
		};
	});
};

/**
 * The view of `channelId` read from the store, with `htlcs` the engine's
 * info lists for it, beside the era that read gave (#2151 T5b4c, contract
 * v1.2 section 1): synchronous, store reads only, and never a throw. The
 * read is undefined when the store holds no asset era of the channel. A
 * read that fails (a reorganisation being reconciled, a funding with no
 * receipt at the head, a store fault) gives `unreadable`, with the fundings
 * read so far, and the fault goes to `onError`. A conversion era whose
 * seed mismatch row stands (#2151 T5b3) reads `unreadable` with no report,
 * which the round that found the mismatch made once. The era is always the
 * channel's current one, a conversion's included (#2151 T5b1), held by its
 * head's hold or by one no head names. `era` is the era that one read gave,
 * undefined with none or when reading it threw: the conversion's ledger
 * takes its seed from it, so the seed and the view come from the same
 * `era/` read and never from two that a write between them could split.
 * Internal: the public read is `readProfileChannel`.
 */
export const profileRead = (
	store: lightning.LightningStore,
	channelId: Buffer,
	htlcs: readonly IProfileChannelHtlc[],
	onError?: (error: unknown) => void
): { read: ProfileChannelRead | undefined; era: AssetEra | undefined } => {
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
	let era: AssetEra | undefined;
	try {
		// One era for the whole read: its rows are read once, for the plan,
		// the fundings and the group alike.
		const current = readAssetEra(storeRows(store), id);
		if (current === undefined) return { read: undefined, era: undefined };
		era = current;
		// The flags first, so a view that fails after them still says them.
		// The current era's hold is its head's, or one no head names, which
		// the scan finds (#2151 T5b3): until the settle pass writes a late
		// settle, and at a mempool sighting, only the engine's hold refuses.
		if (current.kind === 'conversion') view.converted = true;
		if (
			current.hold !== undefined ||
			headlessHold(storeRows(store), storeKeys(store), id)
		)
			view.held = true;
		// A conversion era whose seed was found to differ pays nothing for
		// good: the view reads unreadable, so no planner offers it, with no
		// report, which the round that found it made once.
		if (
			current.kind === 'conversion' &&
			seedMismatched(storeRows(store), current)
		) {
			view.unreadable = true;
			return { read: { view }, era };
		}
		const fundings =
			current.kind === 'opening'
				? openingFundings(store, id, current, view)
				: conversionFundings(store, id, current, view);
		const head = profileUpdateHead(
			store,
			id,
			current.seed.stateNumber + 1n,
			current.ceiling
		);
		if (head)
			view.head = {
				stateNumber: head.stateNumber,
				digest: Buffer.from(head.digest, 'hex')
			};
		let next: bigint | undefined;
		for (const funding of fundings) {
			const outpoint = funding.outpoint;
			// With no round past the era's seed, its first state's units. A
			// conversion's seed continues the old ledger's HTLC ids, which no
			// host context gives (beignet#2279): a side's first add in the
			// era sets its `next`, which reads 0 until then, so every offered
			// HTLC the engine lists for a side that has not added is pending.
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
			rootSatoshis ??= funding.satoshis();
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
		return {
			read: { view, ...(rootSatoshis === undefined ? {} : { rootSatoshis }) },
			era
		};
	} catch (error) {
		try {
			onError?.(error);
		} catch {
			// A reporter that fails changes nothing of the view.
		}
		view.unreadable = true;
		return { read: { view }, era };
	}
};

/**
 * The view of `channelId` (`profileRead`'s read): the channel's current
 * era, read with its own hold and any no head names. No reader names
 * another era (#2151 T5b4c): the conversion's ledger, the one reader that
 * read the opening's, reads the current era's since a converted channel
 * converts to bitcoin.
 */
export const readProfileChannel = (
	store: lightning.LightningStore,
	channelId: Buffer,
	htlcs: readonly IProfileChannelHtlc[],
	onError?: (error: unknown) => void
): ProfileChannelRead | undefined =>
	profileRead(store, channelId, htlcs, onError).read;

/**
 * The view of a channel of the private splice profile (`readProfileChannel`),
 * or undefined when the store holds no asset era of it.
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
 * first proof reveals, where a proposal of the current era carries that
 * proof file: the opening's either side, a conversion's giver (#2151
 * T5b1). Undefined when none does or it cannot be read: neither keeps a
 * decimal display of its own.
 */
export const profileDecimalDisplay = (
	store: lightning.LightningStore,
	channelId: Buffer,
	issuance: Buffer
): number | undefined => {
	try {
		const era = readAssetEra(storeRows(store), hex(channelId));
		if (era === undefined) return undefined;
		const files = era.issuanceFiles();
		if (files === undefined)
			throw Error('Missing original asset channel record');
		for (const history of files) {
			const first = proof.fileProofAt(proof.decodeFile(unbytes(history)), 0);
			if (first.metaReveal && asset.assetId(first.asset).equals(issuance))
				return tapgarden.seedlingDecDisplay(first.metaReveal);
		}
	} catch {
		// What cannot be read shows no decimals.
	}
	return undefined;
};
