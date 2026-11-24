import assert from 'node:assert/strict';
import { proof } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { bytes, hex, pack, save } from '../src/lightning-dual-funding-data';
import { loadOpeningSpliceParent } from '../src/lightning-dual-splice-parent';
import { openingFixture } from './lightning-dual-splice-fixture';

describe('confirmed opening as the parent of an asset splice', function () {
	this.timeout(30000);
	let opened: Awaited<ReturnType<typeof openingFixture>>;
	before(async () => {
		opened = await openingFixture();
	});
	for (const i of [0, 1])
		it(`reads the funding history and original shares on the ${i === 0 ? 'initiator' : 'acceptor'} device`, async () => {
			const d = await opened.device(i);
			await d.importConfirmed();
			const loaded = await loadOpeningSpliceParent(d.wallet, d.store, d.query);
			assert.equal(loaded.localOwner, d.local.owner);
			assert.deepEqual(loaded.localJointKey, d.local.joint);
			assert.deepEqual(loaded.groupKey, opened.group);
			assert.deepEqual(loaded.parent.oldOutpoint, opened.oldOutpoint);
			assert.deepEqual(loaded.parent.oldFundingRoot, opened.result.fundingRoot);
			assert.deepEqual(loaded.parent.initiatorKey, opened.request.initiatorKey);
			assert.deepEqual(loaded.parent.acceptorKey, opened.request.acceptorKey);
			assert.deepEqual(
				[...loaded.parent.balances].sort((a, b) =>
					Buffer.compare(a.assetId, b.assetId)
				),
				[
					{
						assetId: opened.idA,
						initiator: 410n,
						acceptor: 0n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					},
					{
						assetId: opened.idB,
						initiator: 0n,
						acceptor: 250n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					}
				].sort((a, b) => Buffer.compare(a.assetId, b.assetId))
			);
			assert.deepEqual(
				loaded.parent.histories.map((f) => hex(proof.encodeFile(f))).sort(),
				opened.receipts
					.filter((r) => r.outputIndex === 0)
					.map((r) => hex(proof.encodeFile(r.provenance)))
					.sort()
			);
		});
	it('requires the confirmed proofs and matching watch-only funding records', async () => {
		const d = await opened.device(0);
		const read = () => loadOpeningSpliceParent(d.wallet, d.store, d.query);
		await assert.rejects(read());
		await d.importConfirmed();
		await read();
		const rec = (await d.stores.assets.listAssets())[0];
		await d.stores.assets.putAsset({ ...rec, spentExternally: true });
		await assert.rejects(read());
		await d.stores.assets.putAsset(rec);
		const wrong = opened.receipts.find((r) => r.outputIndex !== 0)!;
		await d.stores.proofs.putProofFile(
			rec.assetId,
			rec.scriptKey,
			proof.encodeFile(wrong.provenance),
			rec.anchorOutPoint
		);
		await assert.rejects(read());
	});
	it('refuses a different peer, later state, replacement outpoint, spent parent or missing depth', async () => {
		const d = await opened.device(1);
		await d.importConfirmed();
		for (const change of [
			{ peer: hex(pub(55)) },
			{ channelId: '35'.repeat(32) },
			{ stateNumber: 1n },
			{ oldOutpoint: { ...opened.oldOutpoint, index: 1 } },
			{ oldOutpoint: { hash: Buffer.alloc(32, 42), index: 0 } }
		])
			await assert.rejects(
				loadOpeningSpliceParent(d.wallet, d.store, { ...d.query, ...change })
			);
		d.flags.unspent = false;
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
		d.flags.unspent = true;
		d.wallet.chain.currentHeight = async () => 0;
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
	});
	it('requires the original device to control the retained joint key locator', async () => {
		const initiator = await opened.device(0);
		const acceptor = await opened.device(1);
		await initiator.importConfirmed();
		await assert.rejects(
			loadOpeningSpliceParent(
				{ ...initiator.wallet, keys: acceptor.wallet.keys },
				initiator.store,
				initiator.query
			)
		);
	});
	it('compares the agreed owner allocation to both retained signed exits even when local and paired proposals match', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		const split = opened.pair.map((p) => ({ ...p, assets: [...p.assets] }));
		split[0].assets = [{ id: hex(opened.idA), units: '409' }];
		split[1].assets.push({ id: hex(opened.idA), units: '1' });
		save(d.store, 'local/' + opened.attempt, {
			...d.local,
			proposal: split[0]
		});
		save(d.store, 'paired/' + opened.attempt, bytes(pack(split)));
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
	});
	it('checks the local owner, group and original joint descriptor against the retained proposal', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		for (const change of [
			{ owner: 'acceptor' },
			{ joint: { ...d.local.joint, pubKey: hex(pub(56)) } },
			{ proposal: { ...d.local.proposal, group: hex(pub(57)) } },
			{
				proposal: {
					...d.local.proposal,
					assets: [{ id: hex(opened.idA), units: '409' }]
				}
			}
		]) {
			save(d.store, 'local/' + opened.attempt, { ...d.local, ...change });
			await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
		}
	});
});
