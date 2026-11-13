import type { OwnedAssetRecord } from '../tapgarden/interface';

/** How a send or burn picks among the asset UTXOs that could pay it. */
export const SelectionStrategy = {
	/**
	 * The smallest single UTXO that covers the amount, for one input and the
	 * least change. When none does, largest first. The default.
	 */
	SmallestSufficient: 'smallest-sufficient',
	/** The largest UTXOs first, for the fewest inputs. */
	LargestFirst: 'largest-first',
	/**
	 * Anchors that hold the fewest other assets first, ties broken as
	 * SmallestSufficient. Every other asset on a spent anchor is re-anchored
	 * as a passive asset, which costs fee and grows its proof.
	 */
	FewestPassive: 'fewest-passive'
} as const;
export type SelectionStrategy =
	(typeof SelectionStrategy)[keyof typeof SelectionStrategy];

export type SelectionRecord = Pick<
	OwnedAssetRecord,
	'assetId' | 'scriptKey' | 'anchorOutPoint' | 'amount' | 'spentExternally'
>;

const identity = (a: SelectionRecord): string =>
	`${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
const compare = <T extends bigint | number | string>(x: T, y: T): number =>
	x < y ? -1 : x > y ? 1 : 0;

export const isSelectionStrategy = (s: unknown): s is SelectionStrategy =>
	Object.values(SelectionStrategy).includes(s as SelectionStrategy);

/**
 * The order in which selection tries `records` to pay `need`, taking each
 * usable one until the amount is covered. It depends only on the records'
 * contents, never on the order a store lists them in. Records marked
 * spentExternally come last under every strategy, so their anchors are
 * checked again only when the rest fall short. `passive` counts the other
 * assets on a record's anchor and is read only by FewestPassive.
 */
export const orderCandidates = <T extends SelectionRecord>(
	records: readonly T[],
	need: bigint,
	strategy: SelectionStrategy = SelectionStrategy.SmallestSufficient,
	passive: (a: T) => number = () => 0
): T[] => {
	const amount = (a: T): bigint => BigInt(a.amount);
	const largestFirst = (a: T, b: T): number =>
		compare(amount(b), amount(a)) || compare(identity(a), identity(b));
	const smallestSufficient = (a: T, b: T): number => {
		const sa = amount(a) >= need,
			sb = amount(b) >= need;
		if (sa && sb)
			return compare(amount(a), amount(b)) || compare(identity(a), identity(b));
		if (sa !== sb) return sa ? -1 : 1;
		return largestFirst(a, b);
	};
	return [...records].sort(
		(a, b) =>
			Number(!!a.spentExternally) - Number(!!b.spentExternally) ||
			(strategy === SelectionStrategy.FewestPassive
				? passive(a) - passive(b)
				: 0) ||
			(strategy === SelectionStrategy.LargestFirst
				? largestFirst(a, b)
				: smallestSufficient(a, b))
	);
};

/**
 * Consolidation merges the smallest UTXOs first, where the dust a wallet
 * accumulates sits.
 */
export const consolidationOrder = <T extends SelectionRecord>(
	records: readonly T[]
): T[] =>
	[...records].sort(
		(a, b) =>
			Number(!!a.spentExternally) - Number(!!b.spentExternally) ||
			compare(BigInt(a.amount), BigInt(b.amount)) ||
			compare(identity(a), identity(b))
	);
