import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { lightning, tapgarden } from 'ts-tap';
import { BeignetLightningStore } from '../src/lightning-store';
import {
	persistentFreighterStores,
	PersistentKeyIndexStore
} from '../src/persistent-stores';

describe('native asset durable stores', () => {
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
				(asset) => asset.reservedBy === 'first'
			)
		).to.equal(true);
		expect(await stores.assets.releaseAssets!('first', [a, b])).to.equal(true);
		await stores.assets.putAsset({ ...a, spent: true });
		await stores.assets.putAsset(a);
		expect(
			(await stores.assets.listAssets()).find(
				(asset) => asset.scriptKey === a.scriptKey
			)!.spent
		).to.equal(true);
	});
});
