import assert from 'assert/strict';
import * as native from 'beignet/lightning';
import { asset, lightning, tapchannelmsg as cmsg } from 'ts-tap';
import { fixture, hash } from './native-channel-fixture';
import { pair } from './native-asset-pair-fixture';
import { setup } from './native-payment-fixture';
import { decodeNativeAssetFunding } from '../src/lightning-channel';

describe('Upstream grouped HTLC amount placeholder', () => {
	it('admits only the funded group and commits real asset identities through restart', async () => {
		const f = await fixture(true, true);
		const p = pair(f);
		const groupKey = f.fundingProof.asset.groupKey!.groupPubKey;
		const records = (id: Buffer): Map<bigint, Buffer> =>
			lightning.htlcToCustomRecords({
				balances: [{ assetId: id, amount: 75n }]
			});
		const preimage = hash('group placeholder payment');
		const rejected = p.alice.addHtlc(
			p.id,
			354000n,
			hash(preimage),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			records(hash('foreign group'))
		);
		assert.equal(rejected.ok, false);
		assert.equal(p.aliceChannel.getFullState().htlcs.size, 0);
		const sent = p.alice.addHtlc(
			p.id,
			354000n,
			hash(preimage),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			records(groupKey.subarray(1))
		);
		assert(sent.ok, sent.error);
		assert.deepEqual(p.errors, []);
		const state = p.aliceChannel.getFullState();
		const encoded = state.auxiliaryState!.localCommitments.get(
			state.localCommitmentNumber
		)!;
		const commitment = cmsg.decodeCommitment(encoded.customData);
		assert.equal(
			cmsg.outputSum(commitment.outgoingHtlcAssets.get(0n) ?? []),
			75n
		);
		for (const output of [
			...commitment.localAssets,
			...commitment.remoteAssets,
			...[...commitment.outgoingHtlcAssets.values()].flat()
		]) {
			assert(output.assetId.equals(asset.assetId(f.fundingProof.asset)));
			assert(!output.assetId.equals(groupKey.subarray(1)));
		}
		const restored = new native.channel.Channel(
			native.storage.deserializeChannelState(
				p.aliceStore.rows.get(p.id.toString('hex'))!
			),
			p.aliceChannel.getSigner()!,
			p.aliceProvider
		);
		const pending = [...restored.getFullState().htlcs.values()][0];
		assert.equal(
			p.aliceProvider.getHtlcAmount(restored.getFullState(), pending),
			75n
		);
		assert(p.bob.fulfillHtlc(p.id, 0n, preimage).ok);
		assert.equal(
			p.bobChannel.getFullState().auxiliaryState!.localBalance,
			175n
		);
		assert.deepEqual(p.errors, []);
	});

	for (const groupInvoice of [true, false])
		it(`${groupInvoice ? 'values' : 'rejects'} a group placeholder against ${
			groupInvoice ? 'group' : 'asset-specific'
		} invoice authorization`, async () => {
			const env = await setup(100_000_000n, undefined, undefined, true);
			try {
				const state = env.bob.getRawChannel(env.channelId)!.getFullState();
				const groupKey = decodeNativeAssetFunding(
					state.auxiliaryState!.channelData
				).channel.groupKey!;
				const invoice = await env.services[1].createInvoice({
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: groupInvoice ? { groupKey } : { assetId: env.assetId },
					amount: 25n
				});
				const evaluate = (id: Buffer): bigint =>
					env.services[1].hooks.valueIncomingHtlc!({
						state,
						peerPubkey: env.alice.getNodeId(),
						channelId: env.channelId,
						paymentHash: invoice.paymentHash,
						htlcId: 0n,
						isFinalHop: true,
						customRecords: lightning.htlcToCustomRecords({
							balances: [{ assetId: id, amount: 25n }],
							rfqId: invoice.quote.accept.id
						}),
						wireAmountMsat: 354000n,
						hopPayload: {
							amountToForwardMsat: 25000n,
							outgoingCltvValue: 600000
						},
						acceptedHtlcs: []
					});
				assert.throws(() => evaluate(hash('unrelated group')));
				if (groupInvoice) assert.equal(evaluate(groupKey.subarray(1)), 25000n);
				else assert.throws(() => evaluate(groupKey.subarray(1)));
			} finally {
				env.close();
			}
		});
});
