import assert from 'node:assert/strict';
import { lightning } from '../../../src';
import {
	assetLightningBackup,
	restoreAssetLightningBackup
} from '../src/lightning-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import type { IAssetOpenContext } from '../src/lightning-engine';
import { point } from '../src/lightning-dual-funding-data';
import { openingFixture } from './lightning-dual-splice-fixture';

describe('a backup of an enrolled dual-funded asset channel', function () {
	this.timeout(30000);

	it('declines new dual openings from a recovery-only host before consulting its live funding policy', async () => {
		const opening = await openingFixture();
		const device = await opening.device(0, 5);
		const restored = new lightning.MemoryLightningStore();
		const backup = assetLightningBackup(device.store);
		restoreAssetLightningBackup(restored, backup);
		const touched = (): never => {
			throw Error('Live funding policy was consulted');
		};
		const provider = new DualFundingWallet(
			device.wallet,
			restored,
			{
				assetSpliceRecovery: true,
				selectSplice: touched,
				contribution: touched,
				selectContribution: touched
			},
			{ fetchProvenance: touched }
		);
		const ctx = {
			walletGeneration: 5,
			isInitiator: true,
			peer: device.local.peer,
			channelId: Buffer.alloc(32, 18),
			attempt: Buffer.alloc(32, 19),
			open: { fundingSatoshis: 400000n }
		} as IAssetOpenContext;
		try {
			assert.equal(provider.contribution(ctx.peer, true, 400000n), undefined);
			await assert.rejects(
				async () => provider.propose(ctx),
				/restored.*open/i
			);
			assert.deepEqual(assetLightningBackup(restored), backup);
			assert.deepEqual(
				restored.transaction((tx) => tx.keys('dual-opening/')),
				[]
			);
		} finally {
			provider.close();
		}
	});

	it('carries the opening outpoint and wallet payout locator while excluding live signing state', async () => {
		const opening = await openingFixture();
		const device = await opening.device(0, 4);
		const backup = assetLightningBackup(device.store);
		const key = 'tap/recovery/v1/dual-opening/' + device.local.channelId;
		assert.deepEqual(
			backup.rows.map((row) => row.key),
			[key]
		);
		const record = JSON.parse(backup.rows[0].value);
		assert.deepEqual(record, {
			version: 1,
			channelId: device.local.channelId,
			openingOutpoint: point(opening.oldOutpoint),
			payout: device.local.payout
		});
		const restored = new lightning.MemoryLightningStore();
		assert.equal(restoreAssetLightningBackup(restored, backup), 1);
		assert.deepEqual(assetLightningBackup(restored), backup);
		for (const changed of [
			{ ...record, joint: device.local.joint },
			{ ...record, channelId: 'ff'.repeat(32) },
			{ ...record, openingOutpoint: 'ff' },
			{ ...record, payout: { ...record.payout, index: -1 } }
		]) {
			const empty = new lightning.MemoryLightningStore();
			assert.throws(() =>
				restoreAssetLightningBackup(empty, {
					version: 1,
					rows: [{ key, value: JSON.stringify(changed) }]
				})
			);
			assert.deepEqual(
				empty.transaction((tx) => tx.keys('')),
				[]
			);
		}
		const historical = await opening.device(0);
		assert.deepEqual(assetLightningBackup(historical.store).rows, []);
	});
});
