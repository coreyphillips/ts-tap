import { expect } from 'chai';
import {
	FUNDED_ASSET,
	payable,
	rejection,
	startedService,
	withAssetEngine
} from './lightning-fakes';

describe("a quote while the channel's peer is away", () => {
	let restore: () => void;
	before(() => {
		restore = withAssetEngine();
	});
	after(() => restore());
	const asset = { assetId: FUNDED_ASSET };

	it('is refused as a peer that is not connected, for a payment and for an invoice', async () => {
		const made = startedService();
		const { channel, invoice } = payable(made, 25n);
		const info = channel.info as unknown as {
			state: string;
			channelId: Buffer;
			remoteAssetBalance: bigint;
		};
		info.remoteAssetBalance = 100n;
		// The peer goes away. The engine keeps the channel, as it was or as
		// one that waits for the peer to come back.
		made.node.peers = [];
		for (const state of ['NORMAL', 'AWAITING_REESTABLISH']) {
			info.state = state;
			expect(
				await rejection(
					made.service.quotePayment({
						invoice,
						asset,
						channelId: info.channelId
					})
				),
				state
			).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
			expect(
				await rejection(made.service.quotePayment({ invoice, asset })),
				state
			).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
			expect(
				await rejection(made.service.quoteInvoice({ asset, amount: 1n })),
				state
			).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
		}
	});

	it('is still refused for what it lacks when no channel waits for a peer', async () => {
		const made = startedService();
		const { invoice } = payable(made, 25n);
		made.node.peers = [];
		// No channel of this other asset: the refusal is not about a peer.
		const other = { assetId: Buffer.alloc(32, 0xee) };
		expect(
			await rejection(made.service.quotePayment({ invoice, asset: other }))
		).to.not.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
		expect(
			await rejection(made.service.quoteInvoice({ asset: other, amount: 1n }))
		).to.not.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
	});
});
