import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import type { IAuxiliaryForwardRequest } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	fakeChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	quotingPeer,
	routesThrough,
	startedService,
	tick,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import {
	alias,
	bookAtPrimary,
	closePrimaries,
	HINT_SCID,
	issuedQuote,
	OTHER,
	OUT_ID,
	PAYEE,
	PEER_PAYEE,
	payerInvoice,
	peerPayQuote,
	profileChannelWith,
	profilePrimary,
	routedWallet,
	TEN_SAT,
	WALLET_KEY,
	type RouteHop
} from './lightning-profile-fixture';

const asset = { assetId: FUNDED_ASSET };
const FUNDED = FUNDED_ASSET.toString('hex');
/** A node the payer's crafted hint names before this wallet: seven times the generator point. */
const Z = Buffer.from(
	'025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc',
	'hex'
);
/** The primary's public channel to the payee in a graph. */
const PD = Buffer.from('0000700000020001', 'hex');
const T_ONE =
	'ERR_BEIGNET_LN_PAYMENT: No asset payment route within the fee limit';
const T_PARTS =
	'ERR_BEIGNET_LN_PAYMENT: no route carries the payment within the fee limit in 8 parts or fewer';

const payments = (made: Started): AssetPayments =>
	innards(made.service).payments as unknown as AssetPayments;

/** What a call throws, as its code and message. */
const refusal = async (
	run: () => unknown
): Promise<{ code?: string; message?: string }> => {
	try {
		await run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};

/** The quote reservations of every quote, as they stand. */
const reservations = (
	made: Started
): {
	quote: string;
	circuit: string;
	assetAmount: string;
	milliSatoshi: string;
	state: string;
}[] =>
	new lightning.QuoteBook(made.store, { now: (): bigint => made.clock.now })
		.list()
		.flatMap((quote) =>
			quote.reservations.map((reservation) => ({
				quote: quote.id,
				circuit: reservation.circuit,
				assetAmount: reservation.assetAmount,
				milliSatoshi: reservation.milliSatoshi,
				state: reservation.state
			}))
		);

interface Sent {
	route: {
		hops: RouteHop[];
		totalAmountMsat?: bigint;
		totalCltvDelta?: number;
		totalFeeMsat: bigint;
	};
	paymentHash: Buffer;
	finalCltvExpiry: number;
	paymentSecret?: Buffer;
	totalMsat?: bigint;
	assetPayment: {
		expectedHtlcId?: bigint;
		channelId: Buffer;
		wireAmountMsat: bigint;
		customRecords: Map<bigint, Buffer>;
		allocations?: { assetId: string; units: bigint }[];
		hostRecord?: Buffer;
	};
}

/** Every call of `sendPaymentToRoute` the fake node was given, by its parts. */
const sent = (made: Started): Sent[] =>
	made.node.sends.map((args) => ({
		route: args[0] as Sent['route'],
		paymentHash: args[1] as Buffer,
		finalCltvExpiry: args[2] as number,
		paymentSecret: args[3] as Buffer | undefined,
		totalMsat: args[4] as bigint | undefined,
		assetPayment: (args[8] as { assetPayment: Sent['assetPayment'] })
			.assetPayment
	}));

/** A public channel of a gossip graph, updated both ways at the same terms. */
interface PublicChannel {
	a: Buffer;
	b: Buffer;
	scid: Buffer;
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}

/** A gossip graph that holds `channels`. */
const graphOf = (
	channels: readonly PublicChannel[]
): native.gossip.NetworkGraph => {
	const graph = new native.gossip.NetworkGraph();
	for (const channel of channels) {
		const [nodeId1, nodeId2] =
			Buffer.compare(channel.a, channel.b) < 0
				? [channel.a, channel.b]
				: [channel.b, channel.a];
		const update = (
			channelFlags: number
		): native.gossip.IChannelUpdateMessage => ({
			signature: Buffer.alloc(64),
			chainHash: Buffer.alloc(32),
			shortChannelId: channel.scid,
			timestamp: Math.floor(Date.now() / 1000),
			messageFlags: 1,
			channelFlags,
			cltvExpiryDelta: channel.cltvExpiryDelta,
			htlcMinimumMsat: 1n,
			feeBaseMsat: channel.feeBaseMsat,
			feeProportionalMillionths: channel.feeProportionalMillionths,
			htlcMaximumMsat: 10_000_000_000n
		});
		graph.restoreChannel({
			shortChannelId: channel.scid,
			nodeId1,
			nodeId2,
			features: Buffer.alloc(0),
			announcement: {} as native.gossip.IChannelAnnouncementMessage,
			update1: update(0),
			update2: update(1)
		});
	}
	return graph;
};

/** The primary's public channel to the payee at `feeBaseMsat`, 10 ppm and a delta of 44. */
const primaryToPayee = (feeBaseMsat: number): PublicChannel => ({
	a: KEY,
	b: PAYEE,
	scid: PD,
	feeBaseMsat,
	feeProportionalMillionths: 10,
	cltvExpiryDelta: 44
});

describe('a wallet pays past its primary over channels of the private splice profile', function () {
	this.timeout(60_000);
	let undo: () => void;
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		closePrimaries();
		undo();
	});

	it("RT1: pays a payee past the primary in one HTLC by the invoice's hint: the route leaves over the profile alias and goes on by the hint, quoted by the primary for the routed amount, and the engine's route query is never asked", async () => {
		const { made, channels } = routedWallet();
		const asked = routesThrough(made);
		const quotes = quotingPeer(made, () => TEN_SAT);
		const paying = payerInvoice(made, 1_500_000n, 0x11);
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		expect({
			channelId: quote.channelId,
			parts: quote.parts,
			milliSatoshi: quote.milliSatoshi,
			feeMsat: quote.feeMsat,
			assetAmount: quote.assetAmount
		}).to.deep.equal({
			channelId: channels[0].info.channelId,
			parts: 1,
			milliSatoshi: 1_502_150n,
			feeMsat: 2_150n,
			assetAmount: 150n
		});
		// One quote of the primary, to pay what the first hop carries.
		expect(
			quotes.map((request) => ({
				transferType: request.transferType,
				maxInAsset: request.maxInAsset,
				minOutAsset: request.minOutAsset
			}))
		).to.deep.equal([
			{
				transferType: rfq.TransferType.PayInvoice,
				maxInAsset: 1_502_150n,
				minOutAsset: 1_502_150n
			}
		]);
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [only, ...more] = sent(made);
		expect(more).to.deep.equal([]);
		expect(only.route).to.deep.equal({
			hops: [
				{
					pubkey: KEY,
					shortChannelId: Buffer.alloc(8, 0x77),
					amountToForwardMsat: 1_502_150n,
					outgoingCltvValue: 18 + 3 + 50,
					cltvExpiryDelta: 0,
					feeBaseMsat: 2000,
					feeProportionalMillionths: 100
				},
				{
					pubkey: PAYEE,
					shortChannelId: HINT_SCID,
					amountToForwardMsat: 1_500_000n,
					outgoingCltvValue: 18 + 3,
					cltvExpiryDelta: 50,
					feeBaseMsat: 0,
					feeProportionalMillionths: 0
				}
			],
			totalAmountMsat: 1_502_150n,
			totalCltvDelta: 50,
			totalFeeMsat: 2_150n
		});
		expect({
			paymentHash: only.paymentHash,
			finalCltvExpiry: only.finalCltvExpiry,
			paymentSecret: only.paymentSecret,
			totalMsat: only.totalMsat
		}).to.deep.equal({
			paymentHash: paying.paymentHash,
			finalCltvExpiry: 18,
			paymentSecret: Buffer.alloc(32, 9),
			totalMsat: 1_500_000n
		});
		expect(only.assetPayment).to.deep.equal({
			expectedHtlcId: 0n,
			channelId: channels[0].info.channelId,
			wireAmountMsat: 355_000n,
			customRecords: new Map(),
			allocations: [{ assetId: FUNDED, units: 150n }],
			hostRecord: quote.quoteId
		});
		expect(reservations(made)).to.deep.equal([
			{
				quote: quote.quoteId.toString('hex'),
				circuit: `${channels[0].info.channelId.toString('hex')}:OFFERED:0`,
				assetAmount: '150',
				milliSatoshi: '1502150',
				state: 'reserved'
			}
		]);
		expect(asked).to.deep.equal([]);
	});

	it("RT2: refuses a payee past the primary with today's texts, before a quote is asked or anything reserved: no hint and no graph path, no graph, a fee limit one below the fee, a CLTV past 2,016, no alias, one HTLC without basic_mpp, and a hint that names this wallet past its start", async () => {
		const check = async (
			made: Started,
			run: () => unknown,
			message: string
		): Promise<void> => {
			const before = made.node.sends.length;
			expect(await refusal(run)).to.include({
				code: 'ERR_BEIGNET_LN_PAYMENT',
				message
			});
			expect(made.node.sends.length).to.equal(before);
			expect(reservations(made)).to.deep.equal([]);
		};
		const { made, channels } = routedWallet();
		const asked = routesThrough(made);
		const quotes = quotingPeer(made, () => TEN_SAT);
		// No hint, and the graph holds no path to the payee.
		await check(
			made,
			() =>
				made.service.quotePayment({
					invoice: payerInvoice(made, 1_000_000n, 0x21, { hints: [] }).invoice,
					asset
				}),
			T_PARTS
		);
		// One HTLC, no basic_mpp: the one-HTLC text.
		await check(
			made,
			() =>
				made.service.quotePayment({
					invoice: payerInvoice(made, 1_000_000n, 0x22, {
						hints: [],
						mpp: false
					}).invoice,
					asset
				}),
			T_ONE
		);
		// A fee limit one below the fee of 2,150.
		await check(
			made,
			() =>
				payments(made).quotePayment({
					invoice: payerInvoice(made, 1_500_000n, 0x23, { mpp: false }).invoice,
					asset,
					channelId: channels[0].info.channelId,
					maxFeeMsat: 2_149n
				}),
			T_ONE
		);
		// The final CLTV and its padding, 1,967, and the hint's delta of 50
		// come to 2,017 blocks.
		await check(
			made,
			() =>
				made.service.quotePayment({
					invoice: payerInvoice(made, 1_000_000n, 0x24, {
						minFinalCltvExpiry: 1964
					}).invoice,
					asset
				}),
			T_PARTS
		);
		// A hint that names this wallet past its start, straight to the payee.
		const terms = {
			feeBaseMsat: 2000,
			feeProportionalMillionths: 100,
			cltvExpiryDelta: 50
		};
		await check(
			made,
			() =>
				made.service.quotePayment({
					invoice: payerInvoice(made, 1_000_000n, 0x25, {
						hints: [
							[
								{ pubkey: Z, shortChannelId: Buffer.alloc(8, 0x61), ...terms },
								{
									pubkey: WALLET_KEY,
									shortChannelId: Buffer.alloc(8, 0x62),
									...terms
								}
							]
						]
					}).invoice,
					asset
				}),
			T_PARTS
		);
		expect(quotes).to.deep.equal([]);
		expect(asked).to.deep.equal([]);

		// A node that gives no graph, with the hint.
		const bare = routedWallet().made;
		delete bare.node.getGraph;
		const bareQuotes = quotingPeer(bare, () => TEN_SAT);
		await check(
			bare,
			() =>
				bare.service.quotePayment({
					invoice: payerInvoice(bare, 1_000_000n, 0x26).invoice,
					asset
				}),
			T_PARTS
		);
		expect(bareQuotes).to.deep.equal([]);

		// A channel the engine gives no alias, with the hint.
		const nameless = routedWallet([250n]).made;
		const listing = nameless.node.getAuxiliaryChannelInfo as (
			id: Buffer
		) => unknown;
		nameless.node.getAuxiliaryChannelInfo = (id: Buffer): unknown => {
			const info = listing(id) as Record<string, unknown> | undefined;
			if (!info) return info;
			const { shortChannelId: _alias, ...rest } = info;
			return rest;
		};
		const namelessQuotes = quotingPeer(nameless, () => TEN_SAT);
		await check(
			nameless,
			() =>
				nameless.service.quotePayment({
					invoice: payerInvoice(nameless, 1_000_000n, 0x27).invoice,
					asset
				}),
			T_PARTS
		);
		expect(namelessQuotes).to.deep.equal([]);
	});

	it('RT2: takes a fee limit at the fee, and a route of 2,016 blocks', async () => {
		const { made, channels } = routedWallet();
		quotingPeer(made, () => TEN_SAT);
		const quote = await payments(made).quotePayment({
			invoice: payerInvoice(made, 1_500_000n, 0x28, { mpp: false }).invoice,
			asset,
			channelId: channels[0].info.channelId,
			maxFeeMsat: 2_150n
		});
		expect(quote.feeMsat).to.equal(2_150n);
		const late = await made.service.quotePayment({
			invoice: payerInvoice(made, 1_000_000n, 0x29, {
				minFinalCltvExpiry: 1963
			}).invoice,
			asset
		});
		expect(late.feeMsat).to.equal(2_100n);
	});

	it("RT2b: waits out a running restore of the node's graph before routing past the primary, in the quote and in the payment, and routes over the restored graph", async () => {
		const { made, channels } = routedWallet([250n]);
		const quotes = quotingPeer(made, () => TEN_SAT);
		const whole = graphOf([primaryToPayee(1_500)]);
		const part = new native.gossip.NetworkGraph();
		let graph = part;
		made.node.getGraph = (): native.gossip.NetworkGraph => graph;
		/** A restore that runs until `end()`, and gives the whole graph then. */
		const restore = (): (() => void) => {
			let finish!: (whole: boolean) => void;
			const done = new Promise<boolean>((resolve) => {
				finish = resolve;
			});
			let running = true;
			graph = part;
			made.node.isGraphRestoring = (): boolean => running;
			made.node.whenGraphRestored = (): Promise<boolean> => done;
			return (): void => {
				running = false;
				graph = whole;
				finish(true);
			};
		};
		const paying = payerInvoice(made, 1_000_000n, 0x31, { hints: [] });
		let end = restore();
		const quoting = made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		for (let i = 0; i < 10; i++) await tick();
		expect(quotes).to.deep.equal([]);
		end();
		const quote = await quoting;
		expect({
			channelId: quote.channelId,
			milliSatoshi: quote.milliSatoshi,
			feeMsat: quote.feeMsat
		}).to.deep.equal({
			channelId: channels[0].info.channelId,
			milliSatoshi: 1_001_510n,
			feeMsat: 1_510n
		});
		end = restore();
		const paid = made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		for (let i = 0; i < 10; i++) await tick();
		expect(made.node.sends).to.deep.equal([]);
		end();
		await paid;
		expect(
			sent(made).map((one) => one.route.hops[1].shortChannelId)
		).to.deep.equal([PD]);
	});

	it("RT3: pays in parts over two profile channels, one part each under one quote of the primary, each part routed for its own value within its share of the fee limit, with the payment's total and secret, its channel's allocations, and the route the quote priced", async () => {
		const { made, channels } = routedWallet();
		const quotes = quotingPeer(made, () => TEN_SAT);
		const paying = payerInvoice(made, 3_000_000n, 0x41);
		const ids = channels.map((channel) => channel.info.channelId);
		const quote = await payments(made).quotePayment({
			invoice: paying.invoice,
			asset,
			channelIds: ids
		});
		expect(quotes.map((request) => request.maxInAsset)).to.deep.equal([
			3_002_300n,
			3_004_299n
		]);
		expect({
			milliSatoshi: quote.milliSatoshi,
			feeMsat: quote.feeMsat,
			assetAmount: quote.assetAmount
		}).to.deep.equal({
			milliSatoshi: 3_004_299n,
			feeMsat: 4_299n,
			assetAmount: 301n
		});
		expect(quote.parts).to.deep.equal([
			{
				channelId: ids[0],
				valueMsat: 1_502_300n,
				routedMsat: 1_504_450n,
				assetAmount: 151n,
				quoteId: quote.quoteId
			},
			{
				channelId: ids[1],
				valueMsat: 1_497_700n,
				routedMsat: 1_499_849n,
				assetAmount: 150n,
				quoteId: quote.quoteId
			}
		]);
		await payments(made).payInvoice({
			invoice: paying.invoice,
			asset,
			channelId: quote.channelId,
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount,
			parts: quote.parts.map((part) => ({
				channelId: part.channelId,
				valueMsat: part.valueMsat
			}))
		});
		const parts = sent(made);
		expect(
			parts.map((part) =>
				part.route.hops.map((hop) => ({
					pubkey: hop.pubkey,
					shortChannelId: hop.shortChannelId,
					amountToForwardMsat: hop.amountToForwardMsat,
					outgoingCltvValue: hop.outgoingCltvValue
				}))
			)
		).to.deep.equal([
			[
				{
					pubkey: KEY,
					shortChannelId: Buffer.alloc(8, 0x77),
					amountToForwardMsat: 1_504_450n,
					outgoingCltvValue: 71
				},
				{
					pubkey: PAYEE,
					shortChannelId: HINT_SCID,
					amountToForwardMsat: 1_502_300n,
					outgoingCltvValue: 21
				}
			],
			[
				{
					pubkey: KEY,
					shortChannelId: Buffer.alloc(8, 0x78),
					amountToForwardMsat: 1_499_849n,
					outgoingCltvValue: 71
				},
				{
					pubkey: PAYEE,
					shortChannelId: HINT_SCID,
					amountToForwardMsat: 1_497_700n,
					outgoingCltvValue: 21
				}
			]
		]);
		expect(parts.map((part) => part.route.totalFeeMsat)).to.deep.equal([
			2_150n,
			2_149n
		]);
		// The pay-time routes are the ones the quote priced.
		expect(
			parts.map((part) => part.route.hops[0].amountToForwardMsat)
		).to.deep.equal(quote.parts.map((part) => part.routedMsat));
		for (const part of parts)
			expect({
				paymentSecret: part.paymentSecret,
				totalMsat: part.totalMsat
			}).to.deep.equal({
				paymentSecret: Buffer.alloc(32, 9),
				totalMsat: 3_000_000n
			});
		expect(parts.map((part) => part.assetPayment)).to.deep.equal([
			{
				expectedHtlcId: 0n,
				channelId: ids[0],
				wireAmountMsat: 355_000n,
				customRecords: new Map(),
				allocations: [{ assetId: FUNDED, units: 151n }],
				hostRecord: quote.quoteId
			},
			{
				expectedHtlcId: 0n,
				channelId: ids[1],
				wireAmountMsat: 355_000n,
				customRecords: new Map(),
				allocations: [{ assetId: FUNDED, units: 150n }],
				hostRecord: quote.quoteId
			}
		]);
	});

	it("RT4: send max past the primary: the largest invoice the wallet quotes takes all of maxSend in one part a channel and pays, leaving no free units; one unit's worth more is refused with today's parts text", async () => {
		const { made } = routedWallet();
		quotingPeer(made, () => TEN_SAT);
		const limit = made.service.paymentLimits()[0];
		expect(limit.maxSend).to.equal(400n);
		let seed = 0;
		const quoteFor = (
			amountMsat: bigint
		): ReturnType<typeof made.service.quotePayment> =>
			made.service.quotePayment({
				invoice: payerInvoice(made, amountMsat, 0x50 + (seed++ % 150)).invoice,
				asset
			});
		// The largest amount quoted, by bisection between a quoted and a
		// refused one.
		let low = 1_000_000n;
		let high = 4_000_000n;
		while (high - low > 1n) {
			const middle = (low + high) / 2n;
			if ((await refusal(() => quoteFor(middle))).code === undefined)
				low = middle;
			else high = middle;
		}
		expect(low).to.equal(3_995_202n);
		expect(await refusal(() => quoteFor(low + 10_000n))).to.include({
			code: 'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND',
			message:
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: the asset channels of the peer hold fewer units than the payment takes in 8 parts or fewer'
		});
		const largest = await quoteFor(low);
		expect({
			parts: largest.parts,
			assetAmount: largest.assetAmount
		}).to.deep.equal({ parts: 2, assetAmount: 400n });
		made.node.sends.length = 0;
		await made.service.payInvoice({
			quoteId: largest.quoteId,
			maxAssetAmount: largest.assetAmount
		});
		const units = sent(made).map((part) =>
			part.assetPayment.allocations!.reduce((sum, item) => sum + item.units, 0n)
		);
		expect(units.reduce((sum, value) => sum + value, 0n)).to.equal(400n);
		expect(units).to.have.length(2);
		expect(made.service.paymentLimits()[0].maxSend).to.equal(0n);
	});

	it("RT5: pays the primary's other profile wallet by its asset invoice: the route leaves over this wallet's alias and goes on by the payee's quote alias, and the primary answers profile in, profile out over its channel to the payee, valued at the quote's face", async () => {
		const { made, channels } = routedWallet([250n]);
		quotingPeer(made, () => TEN_SAT);
		// B's asset invoice: the primary, the alias of its quote to B, and the
		// terms page's fee and delta.
		const paying = payerInvoice(made, 150_000n, 0x61, {
			hints: [
				[
					{
						pubkey: KEY,
						shortChannelId: alias(OUT_ID),
						feeBaseMsat: 1000,
						feeProportionalMillionths: 1,
						cltvExpiryDelta: 80
					}
				]
			],
			mpp: false,
			minFinalCltvExpiry: 40
		});
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		expect({
			milliSatoshi: quote.milliSatoshi,
			feeMsat: quote.feeMsat,
			assetAmount: quote.assetAmount
		}).to.deep.equal({
			milliSatoshi: 151_000n,
			feeMsat: 1_000n,
			assetAmount: 15n
		});
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [only] = sent(made);
		expect(
			only.route.hops.map((hop) => ({
				pubkey: hop.pubkey,
				shortChannelId: hop.shortChannelId,
				amountToForwardMsat: hop.amountToForwardMsat,
				outgoingCltvValue: hop.outgoingCltvValue
			}))
		).to.deep.equal([
			{
				pubkey: KEY,
				shortChannelId: channels[0].info.channelId.subarray(0, 8),
				amountToForwardMsat: 151_000n,
				outgoingCltvValue: 123
			},
			{
				pubkey: PAYEE,
				shortChannelId: alias(OUT_ID),
				amountToForwardMsat: 150_000n,
				outgoingCltvValue: 43
			}
		]);
		// The primary: this wallet is its A, over `fromA`.
		const p = profilePrimary();
		p.clock.now = made.clock.now;
		bookAtPrimary(p, made, quote.quoteId);
		const request: IAuxiliaryForwardRequest = {
			paymentHash: paying.paymentHash,
			incoming: {
				channelId: p.fromA.info.channelId,
				peerPubkey: OTHER.toString('hex'),
				htlcId: 3n,
				wireAmountMsat: only.assetPayment.wireAmountMsat,
				cltvExpiry: 100 + only.route.hops[0].outgoingCltvValue,
				auxiliaryAmount: 15n,
				customRecords: new Map(),
				auxiliaryChannel: true,
				kind: 'profile',
				allocations: only.assetPayment.allocations,
				hostRecord: only.assetPayment.hostRecord
			},
			shortChannelId: only.route.hops[1].shortChannelId,
			amountToForwardMsat: only.route.hops[1].amountToForwardMsat,
			outgoingCltvExpiry: 100 + only.route.hops[1].outgoingCltvValue
		};
		expect(p.payments.prepareForward(request)).to.deep.equal({
			outgoingChannel: {
				channelId: p.toB.info.channelId,
				peerPubkey: KEY.toString('hex')
			},
			incomingValueMsat: 151_000n,
			outgoingHtlc: {
				customRecords: new Map(),
				wireAmountMsat: 355_000n,
				allocations: [{ assetId: FUNDED, units: 150n }],
				hostRecord: OUT_ID
			}
		});
		expect(
			p
				.reservations(quote.quoteId, OTHER)
				.map((reservation) => [
					reservation.circuit,
					reservation.assetAmount,
					reservation.milliSatoshi,
					reservation.state
				])
		).to.deep.equal([
			[
				`${p.fromA.info.channelId.toString('hex')}:RECEIVED:3`,
				'15',
				'151000',
				'reserved'
			]
		]);
	});

	it("RT6: pays past the primary in parts over an overlay and a profile channel of it, each part in its kind's form: the profile part routed by the engine's pathfinding over the alias with allocations, the overlay part by the engine's route query with records", async () => {
		const { made, channels } = routedWallet([250n]);
		const overlay = fakeChannel(0x24, KEY.toString('hex'), 'NORMAL', 150n);
		made.node.channels.push(overlay);
		const asked = routesThrough(made, {
			feeBaseMsat: 2000n,
			feeProportionalMillionths: 100n
		});
		quotingPeer(made, () => TEN_SAT);
		const quote = await made.service.quotePayment({
			invoice: payerInvoice(made, 3_000_000n, 0x71).invoice,
			asset
		});
		expect(quote.channelIds).to.deep.equal([
			channels[0].info.channelId,
			overlay.info.channelId
		]);
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [profile, other] = sent(made);
		expect(profile.assetPayment.channelId).to.deep.equal(
			channels[0].info.channelId
		);
		expect(profile.assetPayment.customRecords).to.deep.equal(new Map());
		expect(profile.assetPayment.allocations).to.deep.equal([
			{ assetId: FUNDED, units: 151n }
		]);
		expect(profile.route.hops.map((hop) => hop.shortChannelId)).to.deep.equal([
			Buffer.alloc(8, 0x77),
			HINT_SCID
		]);
		expect(other.assetPayment.channelId).to.deep.equal(overlay.info.channelId);
		expect(other.assetPayment).to.not.have.property('allocations');
		expect(
			lightning.sumAssetBalances(
				lightning.htlcFromCustomRecords(other.assetPayment.customRecords)
					.balances
			)
		).to.equal(150n);
		expect(other.route.hops.map((hop) => hop.shortChannelId)).to.deep.equal([
			Buffer.alloc(8, 0x24),
			Buffer.alloc(8, 0xee)
		]);
		// The engine's route query is asked for the overlay channel only.
		expect(asked.length).to.be.above(0);
		expect(
			asked.every((query) => query.channelId.equals(overlay.info.channelId))
		).to.equal(true);
	});

	it("RT7: routes a payee with no hint through the wallet's graph, past a public channel of the primary, and leaves over the alias even with the wallet's own public channels to the payee and to the primary in the graph", async () => {
		for (const own of [false, true]) {
			const { made, channels } = routedWallet([250n]);
			quotingPeer(made, () => TEN_SAT);
			const graph = graphOf([
				primaryToPayee(1_500),
				...(own
					? [
							{
								a: WALLET_KEY,
								b: PAYEE,
								scid: Buffer.from('0000710000030001', 'hex'),
								feeBaseMsat: 0,
								feeProportionalMillionths: 0,
								cltvExpiryDelta: 40
							},
							{
								a: WALLET_KEY,
								b: KEY,
								scid: Buffer.from('0000720000040001', 'hex'),
								feeBaseMsat: 0,
								feeProportionalMillionths: 0,
								cltvExpiryDelta: 40
							}
						]
					: [])
			]);
			made.node.getGraph = (): native.gossip.NetworkGraph => graph;
			const quote = await made.service.quotePayment({
				invoice: payerInvoice(made, 1_000_000n, 0x81, { hints: [] }).invoice,
				asset
			});
			expect(quote.feeMsat, String(own)).to.equal(1_510n);
			await made.service.payInvoice({
				quoteId: quote.quoteId,
				maxAssetAmount: quote.assetAmount
			});
			expect(
				sent(made)[0].route.hops.map((hop) => ({
					pubkey: hop.pubkey,
					shortChannelId: hop.shortChannelId,
					amountToForwardMsat: hop.amountToForwardMsat,
					outgoingCltvValue: hop.outgoingCltvValue
				})),
				String(own)
			).to.deep.equal([
				{
					pubkey: KEY,
					shortChannelId: channels[0].info.channelId.subarray(0, 8),
					amountToForwardMsat: 1_001_510n,
					outgoingCltvValue: 18 + 3 + 44
				},
				{
					pubkey: PAYEE,
					shortChannelId: PD,
					amountToForwardMsat: 1_000_000n,
					outgoingCltvValue: 18 + 3
				}
			]);
		}
	});

	it('RT8: a routed part keeps its reservation while it is out, settles it when fulfilled, frees it when failed past the primary, and lets it go when the engine never took it', async () => {
		const { made, channels } = routedWallet([250n]);
		quotingPeer(made, () => TEN_SAT);
		const channel = channels[0];
		const circuit = (id: number): string =>
			`${channel.info.channelId.toString('hex')}:OFFERED:${id}`;
		const pay = async (
			seed: number
		): Promise<{ quoteId: string; preimage: Buffer; paymentHash: Buffer }> => {
			const paying = payerInvoice(made, 1_000_000n, seed);
			const quote = await made.service.quotePayment({
				invoice: paying.invoice,
				asset
			});
			await made.service.payInvoice({
				quoteId: quote.quoteId,
				maxAssetAmount: quote.assetAmount
			});
			return { quoteId: quote.quoteId.toString('hex'), ...paying };
		};
		const stateOf = (quoteId: string): string[] =>
			reservations(made)
				.filter((reservation) => reservation.quote === quoteId)
				.map((reservation) => `${reservation.circuit} ${reservation.state}`);
		// Held at the payee: reserved until its end.
		const fulfilled = await pay(0x91);
		expect(sent(made)[0].route.hops).to.have.length(2);
		made.clock.now += 30n;
		for (let i = 0; i < 5; i++) await tick();
		expect(stateOf(fulfilled.quoteId)).to.deep.equal([
			`${circuit(0)} reserved`
		]);
		made.node.endHtlc(channel, 0n, 'fulfilled', {
			preimage: fulfilled.preimage
		});
		for (let i = 0; i < 5; i++) await tick();
		expect(stateOf(fulfilled.quoteId)).to.deep.equal([`${circuit(0)} settled`]);
		expect(made.service.payment(fulfilled.paymentHash)?.status).to.equal(
			'complete'
		);
		// Failed past the primary, as the payee's unknown payment details.
		const failed = await pay(0x92);
		made.node.endHtlc(channel, 1n, 'failed', {
			failureReason: 'incorrect_or_unknown_payment_details'
		});
		for (let i = 0; i < 5; i++) await tick();
		expect(stateOf(failed.quoteId)).to.deep.equal([`${circuit(1)} failed`]);
		expect(made.service.payment(failed.paymentHash)?.status).to.equal('failed');
		// Never taken: refused at the add.
		made.node.answer = 'not-admitted';
		const paying = payerInvoice(made, 1_000_000n, 0x93);
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		expect(
			(
				await refusal(() =>
					made.service.payInvoice({
						quoteId: quote.quoteId,
						maxAssetAmount: quote.assetAmount
					})
				)
			).code
		).to.equal('ERR_BEIGNET_LN_HTLC_NOT_ADMITTED');
		// Let go of: the reservation is gone, and the quote holds nothing.
		expect(made.node.sends).to.have.length(3);
		expect(stateOf(quote.quoteId.toString('hex'))).to.deep.equal([]);
	});

	it("RT9: pays the peer itself as before, in S5's one hop over the alias, and reads no graph", async () => {
		const { made, channels } = routedWallet([100n]);
		made.node.getGraph = (): never => {
			throw new Error('the graph was read');
		};
		quotingPeer(made);
		const { Feature, FeatureFlags } = native.features;
		const featureBits = FeatureFlags.empty();
		featureBits.setCompulsory(Feature.TLV_ONION);
		featureBits.setCompulsory(Feature.PAYMENT_SECRET);
		const direct = native.invoice.encode({
			network: native.invoice.Network.REGTEST,
			amountMsat: 25_000n,
			timestamp: Number(made.clock.now),
			paymentHash: Buffer.alloc(32, 0xa1),
			paymentSecret: Buffer.alloc(32, 7),
			description: 'direct',
			expiry: 3600,
			minFinalCltvExpiry: 18,
			featureBits,
			privateKey: PEER_PAYEE
		});
		const own = payments(made);
		const channelId = channels[0].info.channelId;
		const quote = await own.quotePayment({ invoice: direct, asset, channelId });
		await own.payInvoice({
			invoice: direct,
			asset,
			channelId,
			quoteId: quote.quoteId,
			maxAssetAmount: 25n
		});
		const [only] = sent(made);
		expect(only.route).to.deep.equal({
			hops: [
				{
					pubkey: KEY,
					shortChannelId: channelId.subarray(0, 8),
					amountToForwardMsat: 25_000n,
					outgoingCltvValue: 18 + 3,
					cltvExpiryDelta: 0,
					feeBaseMsat: 0,
					feeProportionalMillionths: 0
				}
			],
			totalAmountMsat: 25_000n,
			totalCltvDelta: 0,
			totalFeeMsat: 0n
		});
		expect(only.assetPayment.allocations).to.deep.equal([
			{ assetId: FUNDED, units: 25n }
		]);
	});

	it("RT10: one HTLC past the primary carries the units its quote stated when the route found again at pay is cheaper; a dearer one is refused with today's texts before anything is reserved; a payment to the peer under a quote that covers more carries its route's units, as before", async () => {
		/** A wallet quoted over a graph whose public channel of the primary charges `atQuote`, paid when it charges `atPay`. */
		const run = async (
			atQuote: number,
			atPay: number,
			seed: number
		): Promise<{
			made: Started;
			quote: { quoteId: Buffer; assetAmount: bigint; milliSatoshi: bigint };
			paid: { code?: string; message?: string };
		}> => {
			const { made } = routedWallet([250n]);
			quotingPeer(made, () => TEN_SAT);
			let graph = graphOf([primaryToPayee(atQuote)]);
			made.node.getGraph = (): native.gossip.NetworkGraph => graph;
			const quote = await made.service.quotePayment({
				invoice: payerInvoice(made, 1_000_000n, seed, { hints: [] }).invoice,
				asset
			});
			graph = graphOf([primaryToPayee(atPay)]);
			const paid = await refusal(() =>
				made.service.payInvoice({
					quoteId: quote.quoteId,
					maxAssetAmount: quote.assetAmount
				})
			);
			return { made, quote, paid };
		};
		// Cheaper: the quote's 101 units, reserved at its fill.
		const cheaper = await run(10_500, 1_500, 0xb1);
		expect({
			milliSatoshi: cheaper.quote.milliSatoshi,
			assetAmount: cheaper.quote.assetAmount
		}).to.deep.equal({ milliSatoshi: 1_010_510n, assetAmount: 101n });
		expect(cheaper.paid).to.deep.equal({});
		const [only] = sent(cheaper.made);
		expect(only.route.hops[0].amountToForwardMsat).to.equal(1_001_510n);
		expect(only.assetPayment.allocations).to.deep.equal([
			{ assetId: FUNDED, units: 101n }
		]);
		expect(
			reservations(cheaper.made).map((reservation) => [
				reservation.assetAmount,
				reservation.milliSatoshi,
				reservation.state
			])
		).to.deep.equal([['101', '1010510', 'reserved']]);
		// Dearer by more units than the quote stated.
		const dearer = await run(1_500, 10_500, 0xb2);
		expect(dearer.quote.assetAmount).to.equal(100n);
		expect(dearer.paid).to.include({
			code: 'ERR_BEIGNET_LN_PRICE_BOUND',
			message:
				'ERR_BEIGNET_LN_PRICE_BOUND: the payment takes 101 asset units, above the limit of 100'
		});
		expect(dearer.made.node.sends).to.deep.equal([]);
		expect(reservations(dearer.made)).to.deep.equal([]);
		// Dearer within the units, past the quote's fill.
		const fuller = await run(1_500, 1_900, 0xb3);
		expect(fuller.paid).to.include({
			code: 'ERR_BEIGNET_LN_PAYMENT',
			message:
				'ERR_BEIGNET_LN_PAYMENT: the payment was not sent: ERR_LIGHTNING_QUOTE_EXHAUSTED: HTLCs exceed accepted quote capacity'
		});
		expect(fuller.made.node.sends).to.deep.equal([]);
		expect(reservations(fuller.made)).to.deep.equal([]);
		// The peer itself, under a quote of 30,000 msat for 25,000.
		const { made, channels } = routedWallet([100n]);
		const { Feature, FeatureFlags } = native.features;
		const featureBits = FeatureFlags.empty();
		featureBits.setCompulsory(Feature.TLV_ONION);
		featureBits.setCompulsory(Feature.PAYMENT_SECRET);
		const direct = native.invoice.encode({
			network: native.invoice.Network.REGTEST,
			amountMsat: 25_000n,
			timestamp: Number(made.clock.now),
			paymentHash: Buffer.alloc(32, 0xb4),
			paymentSecret: Buffer.alloc(32, 7),
			description: 'direct',
			expiry: 3600,
			minFinalCltvExpiry: 18,
			featureBits,
			privateKey: PEER_PAYEE
		});
		const channelId = channels[0].info.channelId;
		await payments(made).payInvoice({
			invoice: direct,
			asset,
			channelId,
			quoteId: peerPayQuote(made, asset, 30_000n, 0xb5),
			maxAssetAmount: 30n
		});
		const [peer] = sent(made);
		expect(peer.route.hops.map((hop) => hop.amountToForwardMsat)).to.deep.equal(
			[25_000n]
		);
		expect(peer.assetPayment.allocations).to.deep.equal([
			{ assetId: FUNDED, units: 25n }
		]);
		expect(
			reservations(made).map((reservation) => reservation.milliSatoshi)
		).to.deep.equal(['25000']);
	});
	it("RT10: over an overlay channel, one HTLC whose route got cheaper after the quote carries the cheaper route's units, as before", async () => {
		const made = startedService();
		const overlay = fakeChannel(0x24, KEY.toString('hex'), 'NORMAL', 250n);
		made.node.channels.push(overlay);
		const terms = { feeBaseMsat: 10_500n, feeProportionalMillionths: 10n };
		routesThrough(made, terms);
		quotingPeer(made, () => TEN_SAT);
		const quote = await made.service.quotePayment({
			invoice: payerInvoice(made, 1_000_000n, 0xb6).invoice,
			asset
		});
		expect({
			milliSatoshi: quote.milliSatoshi,
			assetAmount: quote.assetAmount
		}).to.deep.equal({ milliSatoshi: 1_010_510n, assetAmount: 101n });
		terms.feeBaseMsat = 1_500n;
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [only] = sent(made);
		expect(only.route.hops[0].amountToForwardMsat).to.equal(1_001_510n);
		expect(
			lightning.sumAssetBalances(
				lightning.htlcFromCustomRecords(only.assetPayment.customRecords)
					.balances
			)
		).to.equal(100n);
		expect(
			reservations(made).map((reservation) => [
				reservation.assetAmount,
				reservation.milliSatoshi
			])
		).to.deep.equal([['100', '1001510']]);
	});
	it('RT11: a quote the call gave for a dearer route over an overlay channel of the primary, taken on for a profile channel whose route needs less, is stated at the units its one HTLC carries: what the wallet pays at that bound is what it was quoted', async () => {
		const { made } = routedWallet([500n]);
		made.node.getGraph = (): native.gossip.NetworkGraph =>
			graphOf([primaryToPayee(1_500)]);
		// The overlay holds more, so it is tried first, and is a unit short
		// for its route, which (as after mission control ranked the cheap
		// path down) costs 20,500 msat base.
		const overlay = fakeChannel(0x24, KEY.toString('hex'), 'NORMAL', 501n);
		made.node.channels.push(overlay);
		routesThrough(made, {
			feeBaseMsat: 20_500n,
			feeProportionalMillionths: 10n
		});
		quotingPeer(made, () => TEN_SAT);
		const quote = await made.service.quotePayment({
			invoice: payerInvoice(made, 5_000_000n, 0xc1, { hints: [] }).invoice,
			asset
		});
		expect(
			await refusal(() =>
				made.service.payInvoice({
					quoteId: quote.quoteId,
					maxAssetAmount: quote.assetAmount
				})
			)
		).to.deep.equal({});
		const units = sent(made).map((one) =>
			one.assetPayment.allocations
				? one.assetPayment.allocations.reduce(
						(sum, item) => sum + item.units,
						0n
					)
				: lightning.sumAssetBalances(
						lightning.htlcFromCustomRecords(one.assetPayment.customRecords)
							.balances
					)
		);
		expect(units.reduce((sum, value) => sum + value, 0n)).to.equal(
			quote.assetAmount
		);
	});
	it("RT11: an overlay channel that takes on the call's quote for a profile channel's dearer route is stated at its own route's units, as before, and one HTLC over it pays them", async () => {
		const { made } = routedWallet([251n]);
		made.node.getGraph = (): native.gossip.NetworkGraph =>
			graphOf([primaryToPayee(20_500)]);
		// The profile channel holds more, so it is tried first, and is a
		// unit short for its route; the overlay's route is cheaper.
		const overlay = fakeChannel(0x24, KEY.toString('hex'), 'NORMAL', 250n);
		made.node.channels.push(overlay);
		routesThrough(made, {
			feeBaseMsat: 1_500n,
			feeProportionalMillionths: 10n
		});
		const quotes = quotingPeer(made, () => TEN_SAT);
		const quote = await made.service.quotePayment({
			invoice: payerInvoice(made, 2_500_000n, 0xc2, { hints: [] }).invoice,
			asset
		});
		expect(quotes.map((request) => request.maxInAsset)).to.deep.equal([
			2_520_525n
		]);
		expect({
			channelId: quote.channelId,
			parts: quote.parts,
			milliSatoshi: quote.milliSatoshi,
			assetAmount: quote.assetAmount
		}).to.deep.equal({
			channelId: overlay.info.channelId,
			parts: 1,
			milliSatoshi: 2_501_525n,
			assetAmount: 250n
		});
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [only] = sent(made);
		expect(
			lightning.sumAssetBalances(
				lightning.htlcFromCustomRecords(only.assetPayment.customRecords)
					.balances
			)
		).to.equal(250n);
	});

	it("RT11: the peer's asset invoice that names this wallet's quote is stated at that quote's units over the one hop to the peer, a unit worth less than a millisatoshi included", async () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40_000n, peer: 60n }]
		});
		// 30,000 units to be paid 25,000 msat: 120,000,000,000 units a BTC.
		const given = issuedQuote(0xc3, {
			units: 30_000n,
			rate: { coefficient: 120_000_000_000n, scale: 0 }
		});
		payments(made).quotes.put(given, 'local');
		const { Feature, FeatureFlags } = native.features;
		const featureBits = FeatureFlags.empty();
		featureBits.setCompulsory(Feature.TLV_ONION);
		featureBits.setCompulsory(Feature.PAYMENT_SECRET);
		const invoice = native.invoice.encode({
			network: native.invoice.Network.REGTEST,
			amountMsat: 25_000n,
			timestamp: Number(made.clock.now),
			paymentHash: Buffer.alloc(32, 0xc4),
			paymentSecret: Buffer.alloc(32, 7),
			description: 'the peer asks for units',
			expiry: 3600,
			minFinalCltvExpiry: 18,
			featureBits,
			routingHints: [
				[
					{
						pubkey: KEY,
						shortChannelId: alias(Buffer.alloc(32, 0xc3)),
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 40
					}
				]
			],
			privateKey: PEER_PAYEE
		});
		const quote = await payments(made).quotePayment({
			invoice,
			asset,
			channelId: channel.info.channelId
		});
		expect({
			quoteId: quote.quoteId,
			milliSatoshi: quote.milliSatoshi,
			assetAmount: quote.assetAmount
		}).to.deep.equal({
			quoteId: Buffer.alloc(32, 0xc3),
			milliSatoshi: 25_000n,
			assetAmount: 30_000n
		});
	});
});
