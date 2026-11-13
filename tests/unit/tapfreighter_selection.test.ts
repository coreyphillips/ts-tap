import { expect } from 'chai';
import {
	consolidationOrder,
	orderCandidates,
	SelectionStrategy,
	type SelectionRecord
} from '../../src/tapfreighter';

const utxo = (
	name: string,
	amount: number,
	passive: number,
	spentExternally = false
): SelectionRecord & { name: string; passive: number } => ({
	name,
	passive,
	assetId: 'aa'.repeat(32),
	scriptKey: '02' + 'bb'.repeat(32),
	anchorOutPoint: `${name.repeat(64)}:0`,
	amount: String(amount),
	...(spentExternally ? { spentExternally } : {})
});
// Amounts and the other assets on each anchor.
const SET = [
	utxo('a', 100, 0),
	utxo('b', 250, 2),
	utxo('c', 400, 1),
	utxo('d', 900, 1),
	utxo('e', 400, 1),
	utxo('f', 2000, 0, true)
];
type U = (typeof SET)[number];

const order = (
	records: readonly U[],
	need: bigint,
	s: SelectionStrategy
): string[] =>
	orderCandidates(records, need, s, (r) => r.passive).map((r) => r.name);
/** Takes records in order until `need` is covered, as the freighter does. */
const take = (
	records: readonly U[],
	need: bigint,
	s: SelectionStrategy
): string[] => {
	const out: string[] = [];
	let total = 0n;
	for (const r of orderCandidates(records, need, s, (x) => x.passive)) {
		if (total >= need) break;
		out.push(r.name);
		total += BigInt(r.amount);
	}
	return out;
};
const shuffles = (xs: readonly U[]): U[][] => {
	const out: U[][] = [[...xs].reverse()];
	let seed = 7;
	for (let n = 0; n < 20; n++) {
		const ys = [...xs];
		for (let i = ys.length - 1; i > 0; i--) {
			seed = (seed * 1103515245 + 12345) % 2 ** 31;
			const j = seed % (i + 1);
			[ys[i], ys[j]] = [ys[j], ys[i]];
		}
		out.push(ys);
	}
	return out;
};

describe('tapfreighter coin selection order', () => {
	it('smallest sufficient takes the smallest single UTXO that covers the amount', () => {
		expect(order(SET, 300n, SelectionStrategy.SmallestSufficient)).deep.equal([
			'c',
			'e',
			'd',
			'b',
			'a',
			'f'
		]);
		expect(take(SET, 300n, SelectionStrategy.SmallestSufficient)).deep.equal([
			'c'
		]);
		// No single UTXO covers 1200, so it falls back to largest first.
		expect(take(SET, 1200n, SelectionStrategy.SmallestSufficient)).deep.equal([
			'd',
			'c'
		]);
	});

	it('largest first takes the fewest inputs', () => {
		expect(order(SET, 300n, SelectionStrategy.LargestFirst)).deep.equal([
			'd',
			'c',
			'e',
			'b',
			'a',
			'f'
		]);
		expect(take(SET, 300n, SelectionStrategy.LargestFirst)).deep.equal(['d']);
		expect(take(SET, 1200n, SelectionStrategy.LargestFirst)).deep.equal([
			'd',
			'c'
		]);
	});

	it('fewest passive prefers anchors that hold nothing else', () => {
		expect(order(SET, 300n, SelectionStrategy.FewestPassive)).deep.equal([
			'a',
			'c',
			'e',
			'd',
			'b',
			'f'
		]);
		expect(take(SET, 300n, SelectionStrategy.FewestPassive)).deep.equal([
			'a',
			'c'
		]);
		expect(take(SET, 50n, SelectionStrategy.FewestPassive)).deep.equal(['a']);
	});

	it('tries an externally spent anchor last under every strategy', () => {
		for (const s of Object.values(SelectionStrategy))
			expect(order(SET, 1500n, s).at(-1), s).equal('f');
	});

	it('consolidates the smallest UTXOs first', () => {
		expect(consolidationOrder(SET).map((r) => r.name)).deep.equal([
			'a',
			'b',
			'c',
			'e',
			'd',
			'f'
		]);
	});

	it('orders the same whatever order the store lists records in', () => {
		for (const s of Object.values(SelectionStrategy))
			for (const need of [50n, 300n, 1200n]) {
				const expected = order(SET, need, s);
				for (const listed of shuffles(SET))
					expect(order(listed, need, s), `${s} ${need}`).deep.equal(expected);
			}
		const expected = consolidationOrder(SET);
		for (const listed of shuffles(SET))
			expect(consolidationOrder(listed)).deep.equal(expected);
	});
});
