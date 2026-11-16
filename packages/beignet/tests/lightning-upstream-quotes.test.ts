import { expect } from 'chai';
import { encoding, lightning, rfq } from 'ts-tap';
import {
	FUNDED_ASSET,
	GROUP,
	GROUPED,
	KEY,
	fakeChannel,
	payable,
	quotingPeer,
	startedService,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const BITCOIN = Buffer.alloc(32);
/** The record types of a request, in the order they are on the wire. */
const types = (request: rfq.QuoteRequest): number[] =>
	encoding
		.decodeTlvStream(rfq.encodeRequest(request))
		.map((row) => Number(row.type));

/**
 * What this wallet asks a peer for a price with, and what it takes for an
 * answer, held against the peer messages of the upstream implementation at
 * the pin (`rfqmsg` of taproot-assets).
 */
describe('a quote asked of a peer that runs the upstream implementation', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	/** An hour on: an upstream peer answers with the expiry of its own price. */
	const anHourOn = (request: rfq.QuoteRequest): bigint =>
		request.expiry + 3600n;
	const ready = (
		grouped: boolean
	): Started & { channel: FakeChannel; asked: rfq.QuoteRequest[] } => {
		const started = startedService([
			{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
		]);
		const channel = fakeChannel(
			1,
			PEER,
			'NORMAL',
			50n,
			grouped ? { proof: GROUPED, groupKey: GROUP } : {}
		);
		started.node.channels.push(channel);
		return Object.assign(started, {
			channel,
			asked: quotingPeer(started, undefined, anHourOn)
		});
	};

	for (const grouped of [false, true])
		it(`asks for a price to be paid at with the records upstream takes, naming ${
			grouped ? 'the group' : 'the asset ID'
		}, and takes an answer held longer than was asked`, async () => {
			const made = ready(grouped);
			const asset = grouped ? { groupKey: GROUP } : { assetId: FUNDED_ASSET };
			const before = made.clock.now;
			const quote = await made.service.quoteInvoice({ asset, amount: 40n });
			const [request] = made.asked;
			// A buy request: units come in, bitcoin goes out, for exactly
			// this amount or not at all.
			expect(request).to.deep.include({
				version: 1,
				transferType: rfq.TransferType.ReceivePayment,
				maxInAsset: 40n,
				minInAsset: 40n,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			});
			expect(rfq.isQuoteIdAlias(request.id)).to.equal(true);
			expect(request.expiry > before).to.equal(true);
			expect(request.inAsset).to.deep.equal(asset);
			expect(request.outAsset).to.deep.equal({ assetId: BITCOIN });
			// No rate hint, no rate limit, no oracle metadata.
			expect(types(request)).to.deep.equal([
				0,
				2,
				4,
				6,
				grouped ? 11 : 9,
				13,
				16,
				23,
				31
			]);
			// The peer holds its price an hour longer. The quote is taken,
			// and is good until the expiry asked for and no longer.
			expect(quote.expiresAt).to.equal(request.expiry);
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId
			});
			expect(invoice.assetAmount).to.equal(40n);
			expect(invoice.expiresAt <= request.expiry).to.equal(true);
		});

	it('asks for a price to pay at with the records upstream takes, and takes an answer held longer than was asked', async () => {
		const made = ready(true);
		const invoice = payable(made).invoice;
		// `payable` set the route; the peer answers the quote request.
		made.asked = quotingPeer(made, undefined, anHourOn);
		const quoted = await made.service.quotePayment({
			invoice,
			asset: { groupKey: GROUP }
		});
		const [request] = made.asked;
		// A sell request: bitcoin comes in at the peer, units go out, for
		// exactly what the payment needs in millisatoshis or not at all.
		expect(request).to.deep.include({
			version: 1,
			transferType: rfq.TransferType.PayInvoice,
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		});
		expect(request.inAsset).to.deep.equal({ assetId: BITCOIN });
		expect(request.outAsset).to.deep.equal({ groupKey: GROUP });
		expect(request.maxInAsset > 0n).to.equal(true);
		expect(request.minOutAsset).to.equal(request.maxInAsset);
		expect(request.minInAsset).to.equal(undefined);
		expect(types(request)).to.deep.equal([0, 2, 4, 6, 9, 15, 16, 25, 31]);
		expect(quoted.expiresAt).to.equal(request.expiry);
		expect(
			await made.service.payInvoice({
				quoteId: quoted.quoteId,
				maxAssetAmount: quoted.assetAmount
			})
		).to.deep.include({ status: 'pending' });
	});
});
