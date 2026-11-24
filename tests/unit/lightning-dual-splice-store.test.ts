import assert from 'node:assert/strict';
import { asset, store, tapgarden } from '../../src';

for (const stores of [
	() => tapgarden.memoryMintStores(),
	() => store.keyValueStores(store.memoryKeyValueBackend()).stores
]) {
	it('atomically retires the complete watched joint input and quarantines exact generation outputs', async () => {
		const s = stores(),
			record = (id: string, anchor: string): tapgarden.OwnedAssetRecord => ({
				assetId: id.repeat(64),
				scriptKey: '02' + '35'.repeat(32),
				anchorOutPoint: anchor + ':0',
				amount: '2',
				asset: 'aa' + id.repeat(2),
				name: 'units',
				type: asset.AssetType.Normal,
				watchOnly: true
			});
		const a = record('a', '00'.repeat(32)),
			b = record('b', '00'.repeat(32)),
			c = record('a', '11'.repeat(32)),
			d = record('b', '11'.repeat(32));
		for (const r of [a, b]) await s.assets.putAsset(r);
		const outputs = [c, d].map((r) => ({ record: r, file: Buffer.of(1) }));
		const commit = (jointInputs: tapgarden.OwnedAssetRecord[]) =>
			s.commitAssetTransition!({
				reservationId: 'joint',
				inputs: [],
				jointInputs,
				outputs
			});
		assert.equal(await commit([a]), false);
		assert.equal(await commit([{ ...a, watchOnly: false }, b]), false);
		assert.equal((await s.assets.listAssets()).length, 2);
		assert.equal(await commit([a, b]), true);
		assert.equal(await commit([a, b]), true);
		const present = await s.assets.listAssets();
		assert(
			present
				.filter((r) => r.anchorOutPoint === a.anchorOutPoint)
				.every((r) => r.spentExternally)
		);
		assert.equal(
			await s.suspendAssetOutputs!([c, { ...d, amount: '3' }]),
			false
		);
		assert(
			(await s.assets.listAssets())
				.filter((r) => r.anchorOutPoint === c.anchorOutPoint)
				.every((r) => !r.spentExternally)
		);
		assert(await s.suspendAssetOutputs!([c, d]));
		assert(await s.suspendAssetOutputs!([c, d]));
		assert((await s.assets.listAssets()).every((r) => r.spentExternally));
	});
}
