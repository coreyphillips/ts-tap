import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { setup } from './native-payment-fixture';

describe('Private asset routing policy confirmation', function () {
	this.timeout(30000);
	it('publishes and persists the verified real SCID at first confirmation, preserving alias-only and public gates', async () => {
		const env = await setup();
		try {
			const state = env.alice
				.getRawChannel(env.channelId)!
				.getFullState() as native.channel.IChannelState;
			const updates: Buffer[] = [];
			const announcements: number[] = [];
			env.alice.on('message:outbound', (_peer, type, payload) => {
				if (type === native.message.MessageType.CHANNEL_UPDATE) {
					updates.push(payload);
					expect(
						env.stores[0].loadChannel(env.channelId.toString('hex'))!.state
							.shortChannelId
					).to.deep.equal(state.shortChannelId);
				}
				if (type === native.message.MessageType.ANNOUNCEMENT_SIGNATURES)
					announcements.push(type);
			});
			const publish = (txid: string, height = 859, txIndex = 1): void =>
				(
					env.alice as unknown as {
						onPrivateFundingPosition(
							id: Buffer,
							txid: string,
							height: number,
							index: number
						): void;
					}
				).onPrivateFundingPosition(env.channelId, txid, height, txIndex);
			const txid = Buffer.from(state.fundingTxid!).reverse().toString('hex');
			publish('ff'.repeat(32));
			expect(updates).to.have.length(0);
			publish(txid);
			const real = native.gossip.encodeShortChannelId({
				block: 859,
				txIndex: 1,
				outputIndex: state.fundingOutputIndex
			});
			expect(updates).to.have.length(1);
			expect(
				native.gossip.decodeChannelUpdateMessage(updates[0]).shortChannelId
			).to.deep.equal(real);
			expect(state.shortChannelId).to.deep.equal(real);
			expect(announcements).to.have.length(0);
			const oldType = state.channelType;
			const flags = native.features.FeatureFlags.empty();
			flags.setCompulsory(native.features.Feature.SCID_ALIAS);
			state.channelType = flags.toBuffer();
			publish(txid, 860);
			expect(updates).to.have.length(1);
			state.channelType = oldType;
			state.announceChannel = true;
			publish(txid, 860);
			expect(updates).to.have.length(1);
			state.announceChannel = false;
		} finally {
			env.close();
		}
	});
});
