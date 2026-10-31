import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { asset, lightning, tapgarden } from 'ts-tap';
import { BeignetLightningStore } from '../src/lightning-store';
import {
	persistentFreighterStores,
	PersistentKeyIndexStore
} from '../src/persistent-stores';

describe('native asset durable stores', () => {
	for (const kind of ['memory', 'persistent'] as const)
		it(`${kind} atomically commits every co-anchor asset and preserves later ownership state on replay`, async () => {
			const stores =
				kind === 'memory'
					? tapgarden.memoryMintStores()
					: persistentFreighterStores(new lightning.MemoryLightningStore());
			const a: tapgarden.OwnedAssetRecord = {
				assetId: 'aa',
				scriptKey: 'bb',
				anchorOutPoint: 'cc:0',
				name: 'joint',
				amount: '5',
				type: 0,
				asset: 'abcd',
				watchOnly: false
			};
			const b = { ...a, scriptKey: 'dd', asset: 'bcde' };
			for (const input of [a, b]) await stores.assets.putAsset(input);
			expect(await stores.assets.reserveAssets!('open', [a, b])).to.equal(true);
			const descriptor = { pubKey: '02aa', family: 212, index: 1 };
			const outputs = [a, b].map((input, i) => ({
				record: {
					...input,
					anchorOutPoint: 'ee:0',
					scriptKey: i ? 'ff' : 'ee',
					scriptKeyDescriptor: descriptor,
					anchorKeyDescriptor: descriptor
				},
				file: Buffer.from([i + 1])
			}));
			const transition = { reservationId: 'open', inputs: [a, b], outputs };
			expect(
				await stores.commitAssetTransition!({ ...transition, inputs: [a] })
			).to.equal(false);
			expect(
				await stores.commitAssetTransition!({
					...transition,
					reservationId: 'other'
				})
			).to.equal(false);
			expect(
				await stores.commitAssetTransition!({
					...transition,
					inputs: [a, { ...b, asset: 'changed' }]
				})
			).to.equal(false);
			expect(
				(await stores.assets.listAssets()).every(
					(r) => !r.spent && r.reservedBy === 'open'
				)
			).to.equal(true);
			expect(await stores.commitAssetTransition!(transition)).to.equal(true);
			for (const output of outputs)
				expect(
					await stores.proofs.getProofFile(
						output.record.assetId,
						output.record.scriptKey,
						output.record.anchorOutPoint
					)
				).to.deep.equal(output.file);
			expect(
				(await stores.assets.listAssets())
					.filter((r) => r.anchorOutPoint === 'cc:0')
					.every((r) => r.spent && !r.reservedBy)
			).to.equal(true);
			expect(
				await stores.assets.reserveAssets!(
					'next',
					outputs.map((o) => o.record)
				)
			).to.equal(true);
			expect(
				await stores.commitAssetTransition!({
					...transition,
					outputs: outputs.map((o) => ({
						...o,
						record: {
							...o.record,
							scriptKeyDescriptor: undefined,
							anchorKeyDescriptor: undefined,
							watchOnly: true
						}
					}))
				})
			).to.equal(true);
			for (const output of (await stores.assets.listAssets()).filter(
				(r) => r.anchorOutPoint === 'ee:0'
			)) {
				expect(output.reservedBy).to.equal('next');
				expect(output.watchOnly).to.equal(false);
				expect(output.scriptKeyDescriptor).to.deep.equal(descriptor);
				expect(output.anchorKeyDescriptor).to.deep.equal(descriptor);
			}
		});
	for (const kind of ['memory', 'persistent'] as const)
		it(`${kind} spends verified prunable co-anchor records while refusing live or inconsistent omissions`, async () => {
			const stores =
				kind === 'memory'
					? tapgarden.memoryMintStores()
					: persistentFreighterStores(new lightning.MemoryLightningStore());
			const previous: asset.PrevId = {
				outPoint: { hash: Buffer.alloc(32, 1), index: 0 },
				id: Buffer.alloc(32, 2),
				scriptKey: Buffer.from(asset.NUMS_KEY)
			};
			const tombstone: asset.Asset = {
				version: 0,
				genesis: {
					firstPrevOut: previous.outPoint,
					tag: 'Pruned co-anchor',
					metaHash: Buffer.alloc(32),
					outputIndex: 0,
					type: 0
				},
				amount: 0n,
				lockTime: 0n,
				relativeLockTime: 0n,
				prevWitnesses: [{ prevId: previous, txWitness: [] }],
				scriptVersion: 0,
				scriptKey: Buffer.from(asset.NUMS_KEY),
				unknownOddTypes: []
			};
			const record = (value: asset.Asset): tapgarden.OwnedAssetRecord => ({
				assetId: asset.assetId(value).toString('hex'),
				scriptKey: value.scriptKey.toString('hex'),
				anchorOutPoint: 'cc:0',
				name: value.genesis.tag,
				type: value.genesis.type,
				amount: value.amount.toString(),
				asset: asset.encodeAsset(value).toString('hex'),
				watchOnly: true
			});
			const input: tapgarden.OwnedAssetRecord = {
				assetId: 'aa',
				scriptKey: 'bb',
				anchorOutPoint: 'cc:0',
				name: 'Active',
				type: 0,
				amount: '5',
				asset: 'abcd',
				watchOnly: false
			};
			const burned = record({
				...tombstone,
				amount: 7n,
				scriptKey: asset.deriveBurnKey(previous)
			});
			await stores.assets.putAsset(input);
			await stores.assets.putAsset(burned);
			await stores.assets.putAsset(record({ ...tombstone, amount: 1n }));
			await stores.assets.reserveAssets!('open', [input]);
			const transition = {
				reservationId: 'open',
				inputs: [input],
				outputs: [
					{
						record: { ...input, anchorOutPoint: 'dd:0' },
						file: Buffer.from([1])
					}
				]
			};
			expect(await stores.commitAssetTransition!(transition)).to.equal(false);
			await stores.assets.putAsset(record(tombstone));
			await stores.assets.putAsset({ ...burned, amount: '8' });
			expect(await stores.commitAssetTransition!(transition)).to.equal(false);
			await stores.assets.putAsset(burned);
			expect(await stores.commitAssetTransition!(transition)).to.equal(true);
			expect(
				(await stores.assets.listAssets())
					.filter((r) => r.anchorOutPoint === 'cc:0')
					.every((r) => r.spent && !r.reservedBy)
			).to.equal(true);
			expect(await stores.commitAssetTransition!(transition)).to.equal(true);
		});
	it('rolls back both spend visibility and all proof records if a transition write fails', async () => {
		const backend = new lightning.MemoryLightningStore();
		let fail = false;
		const stores = persistentFreighterStores({
			transaction: (operation) =>
				backend.transaction((tx) =>
					operation({
						...tx,
						put: (key, value) => {
							if (fail && key.startsWith('wallet/proof/'))
								throw new Error('proof disk failure');
							tx.put(key, value);
						}
					})
				)
		});
		const input: tapgarden.OwnedAssetRecord = {
			assetId: 'aa',
			scriptKey: 'bb',
			anchorOutPoint: 'cc:0',
			name: 'atomic',
			amount: '5',
			type: 0,
			asset: 'abcd'
		};
		await stores.assets.putAsset(input);
		await stores.assets.reserveAssets!('open', [input]);
		const output = { ...input, anchorOutPoint: 'dd:0' };
		fail = true;
		let caught = false;
		try {
			await stores.commitAssetTransition!({
				reservationId: 'open',
				inputs: [input],
				outputs: [{ record: output, file: Buffer.from([1]) }]
			});
		} catch (error) {
			caught = String(error).includes('proof disk failure');
		}
		expect(caught).to.equal(true);
		expect(await stores.assets.listAssets()).to.deep.equal([
			{ ...input, reservedBy: 'open' }
		]);
		expect(
			await stores.proofs.getProofFile(
				output.assetId,
				output.scriptKey,
				output.anchorOutPoint
			)
		).to.equal(undefined);
	});
	it('restores metadata and key indexes from the same Beignet backend', async () => {
		const backend = new native.storage.MemoryStorage();
		let store = new BeignetLightningStore(backend);
		store.transaction((tx) => tx.put('quote', 'persisted'));
		expect(await new PersistentKeyIndexStore(store).reserveNext(212)).to.equal(
			0
		);
		store = new BeignetLightningStore(backend);
		expect(store.transaction((tx) => tx.get('quote'))).to.equal('persisted');
		expect(await new PersistentKeyIndexStore(store).reserveNext(212)).to.equal(
			1
		);
		let escaped!: lightning.LightningStoreTransaction;
		store.transaction((tx) => {
			escaped = tx;
			tx.remove('quote');
		});
		expect(() => escaped.put('bad', 'late')).to.throw('ended');
		expect(store.transaction((tx) => tx.get('quote'))).to.equal(undefined);
	});
	it('rolls back both metadata and manifest on any failed transaction', () => {
		const backend = new native.storage.MemoryStorage(),
			store = new BeignetLightningStore(backend);
		expect(() =>
			store.transaction((tx) => {
				tx.put('partial', 'value');
				throw new Error('power loss');
			})
		).to.throw('power loss');
		expect(store.transaction((tx) => tx.keys(''))).to.deep.equal([]);
		expect(() =>
			store.transaction((tx) => {
				tx.put('async', 'bad');
				return Promise.resolve();
			})
		).to.throw('synchronous');
		expect(
			new BeignetLightningStore(backend).transaction((tx) => tx.keys(''))
		).to.deep.equal([]);
	});
	it('atomically protects shared anchor assets across wallet reconstruction', async () => {
		const backend = new native.storage.MemoryStorage();
		let stores = persistentFreighterStores(new BeignetLightningStore(backend));
		const a: tapgarden.OwnedAssetRecord = {
			assetId: 'aa',
			scriptKey: 'bb',
			anchorOutPoint: 'cc:0',
			name: 'test',
			amount: '5',
			type: 0,
			asset: 'abcd'
		};
		const b = { ...a, scriptKey: 'dd' };
		await stores.assets.putAsset(a);
		await stores.assets.putAsset(b);
		expect(await stores.assets.reserveAssets!('first', [a, b])).to.equal(true);
		stores = persistentFreighterStores(new BeignetLightningStore(backend));
		expect(await stores.assets.reserveAssets!('second', [a, b])).to.equal(
			false
		);
		expect(await stores.assets.releaseAssets!('second', [a, b])).to.equal(
			false
		);
		expect(
			await stores.assets.releaseAssets!('first', [
				a,
				{ ...b, asset: 'changed' }
			])
		).to.equal(false);
		expect(
			(await stores.assets.listAssets()).every(
				(record) => record.reservedBy === 'first'
			)
		).to.equal(true);
		expect(await stores.assets.releaseAssets!('first', [a, b])).to.equal(true);
		await stores.assets.putAsset({ ...a, spent: true });
		await stores.assets.putAsset(a);
		expect(
			(await stores.assets.listAssets()).find(
				(record) => record.scriptKey === a.scriptKey
			)!.spent
		).to.equal(true);
	});
});
