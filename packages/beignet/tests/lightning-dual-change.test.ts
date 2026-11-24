import assert from 'node:assert/strict';
import { lightning, proof, tapgarden } from '../../../src';
import {
	fixture,
	acknowledge
} from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	keep,
	ownedScript,
	pack,
	save,
	type LocalPlan
} from '../src/lightning-dual-funding-data';
import type { AssetLightningWallet } from '../src/lightning-service';

describe('replaying a dual-funded opening confirmation', () => {
	it('keeps verified change out of wallet balances while its Bitcoin output is spent', async () => {
		const { env, owners, keys, request, verification } = await fixture();
		const id = hex(request.attemptId),
			changeScript = tapgarden.keyRecord(await owners[0].deriveNextKey(212)),
			changeAnchor = tapgarden.keyRecord(await owners[0].deriveNextKey(212));
		const outputs = request.outputs.map((o) =>
			o.role === 'asset-change' && o.owner === 'initiator'
				? {
						...o,
						scriptKey: ownedScript(changeScript),
						internalKey: tapgarden.keyFromRecord(changeAnchor).pubKey
					}
				: o
		);
		const prepared = await lightning.prepareDualFunding(
				{ ...request, outputs },
				verification
			),
			consent = acknowledge(prepared.layoutDigest);
		const signatures = await Promise.all(
			lightning.authorizeDualFunding(prepared, consent).map(async (spend) => {
				const i = spend.owner === 'initiator' ? 0 : 1;
				return {
					...spend,
					signature: await owners[i].signVirtualTx({
						key: keys[i],
						sigHash: spend.sigHash
					})
				};
			})
		);
		const final = lightning.completeDualFunding(prepared, consent, signatures);
		await env.wallet.broadcast(final.transaction);
		const block = await env.chain.waitForConfirmation(final.transaction);
		const files = final.prove(block).map((r) => r.provenance),
			raw = encodeFundingEvidence(id, files),
			tx = proof.encodeTx(final.transaction);
		const store = new lightning.MemoryLightningStore();
		save(store, 'local/' + id, {
			channelId: id,
			owner: 'initiator',
			changeAnchor,
			changeScript,
			selected: []
		} as Partial<LocalPlan>);
		keep(
			store,
			'final/' + id,
			pack({
				transaction: bytes(tx),
				fundingIndex: 1,
				minimumDepth: 1,
				root: hex(final.fundingRoot),
				proofs: bytes(raw),
				proofDigest: hex(final.finalDigest)
			})
		);
		let isUnspent = false;
		keep(store, 'channel/' + id, request.attemptId);
		const current = tapgarden.memoryMintStores();
		const wallet = {
			chain: Object.assign(env.chain, {
				isAnchorUnspent: async () => isUnspent
			}),
			anchor: {},
			stores: {
				...current,
				commitAssetTransition: async (action: tapgarden.AssetTransition) => {
					for (const output of action.outputs)
						await current.assets.putAsset(output.record);
					return true;
				}
			},
			freighter: { verifierContext: () => verification.context }
		} as unknown as AssetLightningWallet;
		const service = new DualFundingWallet(
			wallet,
			store,
			{
				contribution: () => undefined,
				selectContribution: async () => {
					throw Error('Unexpected contribution');
				}
			},
			{
				fetchProvenance: async () => {
					throw Error('Missing input history');
				}
			}
		);
		const candidate = {
			channelId: id,
			fundingTxHex: hex(tx),
			fundingOutputIndex: 1,
			isInitiator: true,
			minimumDepth: 1,
			inputs: []
		};
		try {
			await service.confirmFunding(candidate, raw);
			let [change] = (await current.assets.listAssets()).filter(
				(r) => !r.watchOnly
			);
			assert.equal(change.spentExternally, true);
			isUnspent = true;
			await service.confirmFunding(candidate, raw);
			[change] = (await current.assets.listAssets()).filter(
				(r) => !r.watchOnly
			);
			assert.equal(change.spentExternally, false);
			await assert.rejects(
				service.confirmFunding({ ...candidate, fundingOutputIndex: 2 }, raw)
			);
			await assert.rejects(
				service.retractFunding({ ...candidate, channelId: 'de'.repeat(32) })
			);
			await service.retractFunding(candidate);
			[change] = (await current.assets.listAssets()).filter(
				(r) => !r.watchOnly
			);
			assert.equal(change.spentExternally, true);
		} finally {
			service.close();
		}
	});
});
