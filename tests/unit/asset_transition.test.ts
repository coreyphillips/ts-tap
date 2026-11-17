import { expect } from 'chai';
import { AssetType, NUMS_KEY, decodeAsset, encodeAsset } from '../../src/asset';
import { keyValueStores, memoryKeyValueBackend } from '../../src/store';
import type { KeyValueBackend, KeyValueWrite } from '../../src/store';
import {
	memoryMintStores,
	prepareAssetTransition,
	transitionAssetKey,
	type AssetTransition,
	type MintStores,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import { newEnv } from './tapgarden_fixtures';

const anchor = `${'11'.repeat(32)}:0`;
const next = `${'22'.repeat(32)}:1`;
const record = (
	name: string,
	change: Partial<OwnedAssetRecord> = {}
): OwnedAssetRecord => ({
	assetId: Buffer.from(name.padEnd(32, '.')).toString('hex'),
	scriptKey: '02' + Buffer.from(name.padEnd(32, '-')).toString('hex'),
	name,
	type: AssetType.Normal,
	amount: '10',
	anchorOutPoint: anchor,
	asset: Buffer.from(name).toString('hex'),
	...change
});
const file = (name: string): Buffer => Buffer.from(`proof file of ${name}`);
const owner = 'funding:one';

interface Harness {
	stores: MintStores;
	/** How many times the backend was written, where there is one. */
	writes: () => number;
	/** Makes the next backend write fail, where there is one. */
	failNextWrite?: () => void;
}
const harnesses: [string, () => Harness][] = [
	['memory', (): Harness => ({ stores: memoryMintStores(), writes: () => 0 })],
	[
		'key-value',
		(): Harness => {
			const inner = memoryKeyValueBackend();
			let count = 0;
			let failing = false;
			const backend: KeyValueBackend = {
				get: (key) => inner.get(key),
				keys: (prefix) => inner.keys(prefix),
				write: async (writes: readonly KeyValueWrite[]) => {
					count++;
					if (failing) {
						failing = false;
						throw new Error('disk full');
					}
					await inner.write(writes);
				}
			};
			return {
				stores: keyValueStores(backend).stores,
				writes: () => count,
				failNextWrite: (): void => {
					failing = true;
				}
			};
		}
	]
];

for (const [name, open] of harnesses)
	describe(`commitAssetTransition, ${name} stores`, () => {
		let h: Harness;
		let stores: MintStores;
		const a = record('active');
		const p = record('passive');
		const moved = record('active', { anchorOutPoint: next, amount: '7' });
		const kept = record('passive', { anchorOutPoint: next });
		const transition = (
			change: Partial<AssetTransition> = {}
		): AssetTransition => ({
			reservationId: owner,
			inputs: [a, p],
			outputs: [
				{ record: moved, file: file('moved') },
				{ record: kept, file: file('kept') }
			],
			...change
		});
		const snapshot = async (): Promise<string> =>
			JSON.stringify(
				(await stores.assets.listAssets()).sort((x, y) =>
					transitionAssetKey(x) < transitionAssetKey(y) ? -1 : 1
				)
			);
		beforeEach(async () => {
			h = open();
			stores = h.stores;
			await stores.assets.putAsset(a);
			await stores.assets.putAsset(p);
			expect(await stores.assets.reserveAssets!(owner, [a, p], 5)).to.equal(
				true
			);
		});

		it('spends the inputs and stores the outputs with their proof files at once', async () => {
			const before = h.writes();
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			// One backend write carries records, index entries and proof files.
			if (name === 'key-value') expect(h.writes() - before).to.equal(1);
			const all = await stores.assets.listAssets();
			expect(all.length).to.equal(4);
			for (const input of all.filter((r) => r.anchorOutPoint === anchor)) {
				expect(input.spent).to.equal(true);
				expect(input.reservedBy).to.equal(undefined);
				expect(input.reservedAt).to.equal(undefined);
			}
			const unspent = await stores.assets.listAssets({ unspentOnly: true });
			expect(unspent.map((r) => r.amount).sort()).to.deep.equal(['10', '7']);
			expect(
				(await stores.assets.listAssets({ anchorOutPoint: next })).length
			).to.equal(2);
			expect(
				await stores.proofs.getProofFile(
					moved.assetId,
					moved.scriptKey,
					moved.anchorOutPoint
				)
			).to.deep.equal(file('moved'));
			// The reservation index is empty: releasing finds nothing to change.
			const stored = await snapshot();
			await stores.assets.releaseAssets!(owner);
			expect(await snapshot()).to.equal(stored);
		});

		it('takes the same transition again and changes nothing', async () => {
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			const stored = await snapshot();
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			expect(await snapshot()).to.equal(stored);
			// An output replayed after it was spent in turn stays spent.
			await stores.assets.putAsset({ ...moved, spent: true });
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			expect(
				(await stores.assets.listAssets({ anchorOutPoint: next })).find(
					(r) => r.assetId === moved.assetId
				)!.spent
			).to.equal(true);
		});

		it('refuses a partial input set and writes nothing', async () => {
			const stored = await snapshot();
			// The passive asset shares the anchor and is left out.
			expect(
				await stores.commitAssetTransition!(transition({ inputs: [a] }))
			).to.equal(false);
			for (const bad of [
				transition({ reservationId: '' }),
				transition({ reservationId: 'funding:other' }),
				transition({ inputs: [] }),
				transition({ inputs: [a, a] }),
				transition({ inputs: [a, { ...p, asset: 'ff' }] }),
				transition({ inputs: [a, { ...p, amount: '11' }] }),
				transition({ inputs: [a, record('unknown')] }),
				transition({
					outputs: [{ record: moved, file: Buffer.alloc(0) }]
				}),
				transition({
					outputs: [
						{ record: moved, file: file('moved') },
						{ record: moved, file: file('moved') }
					]
				}),
				transition({ outputs: [{ record: a, file: file('a') }] })
			])
				expect(await stores.commitAssetTransition!(bad)).to.equal(false);
			expect(await snapshot()).to.equal(stored);
			expect(
				await stores.proofs.getProofFile(
					moved.assetId,
					moved.scriptKey,
					moved.anchorOutPoint
				)
			).to.equal(undefined);
		});

		it('refuses inputs that are watch-only, unreserved or only partly spent', async () => {
			await stores.assets.releaseAssets!(owner);
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			await stores.assets.reserveAssets!(owner, [a, p]);
			// One input spent by something else: not this transition's doing.
			await stores.assets.putAsset({ ...p, spent: true });
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			await stores.assets.putAsset({ ...a, spent: true });
			// Both spent, but the outputs were never stored.
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			const w = record('watched', { watchOnly: true, anchorOutPoint: next });
			await stores.assets.putAsset(w);
			expect(
				await stores.commitAssetTransition!(
					transition({ reservationId: owner, inputs: [w], outputs: [] })
				)
			).to.equal(false);
		});

		it('takes an input marked spent over its own reservation as unspent, and stores the outputs', async () => {
			// As a proof import marked it on finding the anchor spent by this
			// very transition, before the transition was stored.
			await stores.assets.putAsset({
				...p,
				spent: true,
				reservedBy: owner,
				reservedAt: 5
			});
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			for (const input of (await stores.assets.listAssets()).filter(
				(r) => r.anchorOutPoint === anchor
			)) {
				expect(input.spent).to.equal(true);
				expect(input.reservedBy).to.equal(undefined);
				expect(input.reservedAt).to.equal(undefined);
			}
			expect(
				(await stores.assets.listAssets({ unspentOnly: true }))
					.map((r) => r.amount)
					.sort()
			).to.deep.equal(['10', '7']);
			const stored = await snapshot();
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			expect(await snapshot()).to.equal(stored);
		});

		it('refuses an input spent by anything else: under another reservation, or under none', async () => {
			await stores.assets.putAsset({
				...p,
				spent: true,
				reservedBy: 'funding:other'
			});
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			// Not even as a repeat, with every input spent so and the outputs
			// stored.
			await stores.assets.putAsset({
				...a,
				spent: true,
				reservedBy: 'funding:other'
			});
			await stores.assets.putAsset(moved);
			await stores.assets.putAsset(kept);
			const stored = await snapshot();
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			expect(await snapshot()).to.equal(stored);
			// Spent under no reservation, beside an input still reserved.
			const fresh = open().stores;
			await fresh.assets.putAsset(a);
			await fresh.assets.putAsset(p);
			expect(await fresh.assets.reserveAssets!(owner, [a])).to.equal(true);
			await fresh.assets.putAsset({ ...p, spent: true });
			expect(await fresh.commitAssetTransition!(transition())).to.equal(false);
		});

		it('refuses an output that would replace a different asset', async () => {
			await stores.assets.putAsset({ ...moved, asset: 'ee' });
			const stored = await snapshot();
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			expect(await snapshot()).to.equal(stored);
		});

		it('keeps the keys and the reservation of an output it already holds', async () => {
			const descriptor = {
				family: 9,
				index: 4,
				pubKey: '02' + '33'.repeat(32)
			};
			await stores.assets.putAsset({
				...moved,
				scriptKeyDescriptor: descriptor,
				scriptKeyTweak: 'aa',
				watchOnly: false
			});
			await stores.assets.reserveAssets!('send:later', [
				{ ...moved, scriptKeyDescriptor: descriptor, scriptKeyTweak: 'aa' }
			]);
			expect(
				await stores.commitAssetTransition!(
					transition({
						outputs: [
							{ record: { ...moved, watchOnly: true }, file: file('moved') },
							{ record: kept, file: file('kept') }
						]
					})
				)
			).to.equal(true);
			const held = (
				await stores.assets.listAssets({ anchorOutPoint: next })
			).find((r) => r.assetId === moved.assetId)!;
			expect(held.scriptKeyDescriptor).to.deep.equal(descriptor);
			expect(held.scriptKeyTweak).to.equal('aa');
			expect(held.watchOnly).to.equal(false);
			expect(held.reservedBy).to.equal('send:later');
		});

		it('spends a tombstone at the anchor with the inputs, and nothing else left out', async () => {
			// A real asset made unspendable: zero units under the NUMS key.
			const env = newEnv();
			await env.minter.queue({
				name: 'real',
				type: AssetType.Normal,
				amount: 5n
			});
			const batch = await env.minter.finalize({ feeRate: 1 });
			await env.minter.waitForConfirmation(batch.batchId);
			const [real] = await env.minter.listAssets();
			const dead = decodeAsset(Buffer.from(real.asset, 'hex'));
			dead.amount = 0n;
			dead.scriptKey = NUMS_KEY;
			const tombstone: OwnedAssetRecord = {
				...real,
				scriptKey: NUMS_KEY.toString('hex'),
				amount: '0',
				anchorOutPoint: anchor,
				asset: encodeAsset(dead).toString('hex'),
				scriptKeyDescriptor: undefined
			};
			await stores.assets.putAsset(tombstone);
			// The same record with bytes that are not its asset is not prunable.
			const forged = record('forged', { scriptKey: NUMS_KEY.toString('hex') });
			await stores.assets.putAsset(forged);
			expect(await stores.commitAssetTransition!(transition())).to.equal(false);
			await stores.assets.putAsset({ ...forged, spent: true });
			expect(await stores.commitAssetTransition!(transition())).to.equal(true);
			expect(
				(await stores.assets.listAssets({ anchorOutPoint: anchor })).every(
					(r) => r.spent
				)
			).to.equal(true);
		});

		if (name === 'key-value')
			it('leaves the store as it was when the one write fails', async () => {
				const stored = await snapshot();
				h.failNextWrite!();
				let failure: unknown;
				try {
					await stores.commitAssetTransition!(transition());
				} catch (error) {
					failure = error;
				}
				expect(String(failure)).to.include('disk full');
				expect(await snapshot()).to.equal(stored);
				expect(
					await stores.proofs.getProofFile(
						kept.assetId,
						kept.scriptKey,
						kept.anchorOutPoint
					)
				).to.equal(undefined);
				// The mutex was released, and the same transition now goes through.
				expect(await stores.commitAssetTransition!(transition())).to.equal(
					true
				);
			});
	});

describe('prepareAssetTransition', () => {
	it('returns every record to write, with what was stored before', () => {
		const a = record('active', { reservedBy: owner, reservedAt: 5 });
		const moved = record('active', { anchorOutPoint: next });
		const writes = prepareAssetTransition(
			{
				reservationId: owner,
				inputs: [a],
				outputs: [{ record: moved, file: file('moved') }]
			},
			[a]
		)!;
		expect(writes.length).to.equal(2);
		expect(writes[0].before).to.equal(a);
		expect(writes[0].after).to.deep.equal({ ...record('active'), spent: true });
		expect(writes[1].before).to.equal(undefined);
		expect(writes[1].after).to.deep.equal(moved);
		// The caller's records are not changed.
		expect(a.reservedBy).to.equal(owner);
	});
});
