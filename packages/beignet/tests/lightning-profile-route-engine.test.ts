import * as native from 'beignet/lightning';
import { expect } from 'chai';
import type { IAuxiliaryForwardRequest } from '../src/lightning-engine';
import {
	FUNDED_ASSET,
	KEY,
	quotingPeer,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import {
	alias,
	bookAtPrimary,
	closePrimaries,
	engineReads,
	HINT_SCID,
	HINT_TERMS,
	onionAt,
	OTHER,
	OUT_ID,
	PAYEE,
	payerInvoice,
	profilePrimary,
	routedEngineMissing,
	routedWallet,
	TEN_SAT,
	type EngineReads,
	type ProfilePrimary,
	type RouteHop
} from './lightning-profile-fixture';

const asset = { assetId: FUNDED_ASSET };
const FUNDED = FUNDED_ASSET.toString('hex');
/** The primary's public channel to the payee in a graph. */
const PD = Buffer.from('0000700000020001', 'hex');

/** The routed HTLC a wallet handed the engine, by its parts. */
interface Sent {
	route: { hops: RouteHop[] };
	paymentHash: Buffer;
	paymentSecret: Buffer;
	totalMsat: bigint;
	assetPayment: {
		channelId: Buffer;
		wireAmountMsat: bigint;
		allocations: { assetId: string; units: bigint }[];
		hostRecord: Buffer;
	};
}
const sent = (made: Started): Sent[] =>
	made.node.sends.map((args) => ({
		route: args[0] as Sent['route'],
		paymentHash: args[1] as Buffer,
		paymentSecret: args[3] as Buffer,
		totalMsat: args[4] as bigint,
		assetPayment: (args[8] as { assetPayment: Sent['assetPayment'] })
			.assetPayment
	}));

/**
 * The forward a primary's engine asks its host about for `htlc`, which
 * came in on `inChannelId` as `htlcId`: its onion peeled at the primary by
 * the engine's own builder and reader, its incoming leg built by the
 * engine's own builder, out over an ordinary channel to the payee unless
 * the onion names a quote's alias.
 */
const forwardOf = (
	engine: EngineReads,
	p: ProfilePrimary,
	htlc: Sent,
	inChannelId: Buffer,
	htlcId: bigint,
	ordinaryOut = true
): IAuxiliaryForwardRequest => {
	const onion = onionAt(
		htlc.route,
		htlc.paymentHash,
		htlc.paymentSecret,
		htlc.totalMsat
	)!;
	const payment = htlc.assetPayment;
	return {
		paymentHash: htlc.paymentHash,
		incoming: engine.incomingOf(p, {
			channelId: inChannelId,
			peerPubkey: OTHER.toString('hex'),
			htlcId,
			wireAmountMsat: payment.wireAmountMsat,
			cltvExpiry: 100 + htlc.route.hops[0].outgoingCltvValue,
			auxiliaryAmount: payment.allocations.reduce(
				(sum, item) => sum + item.units,
				0n
			),
			customRecords: new Map(),
			auxiliaryChannel: true,
			kind: 'profile',
			allocations: payment.allocations,
			hostRecord: payment.hostRecord
		}),
		shortChannelId: onion.primary.shortChannelId!,
		amountToForwardMsat: onion.primary.amountToForwardMsat,
		outgoingCltvExpiry: onion.primary.outgoingCltvValue,
		...(ordinaryOut
			? {
					outgoing: {
						channelId: Buffer.alloc(32, 0x41),
						peerPubkey: PAYEE.toString('hex'),
						auxiliaryChannel: false
					}
				}
			: {})
	};
};

/** The engine for this run, or the test pending with what it lacks in its title. */
const engineFor = (context: Mocha.Context): EngineReads | undefined => {
	const missing = routedEngineMissing();
	const engine = engineReads();
	if (!missing && engine) return engine;
	context.test!.title += ` (pending: this engine lacks ${missing ?? 'the reader of forward terms'})`;
	context.skip();
	return undefined;
};

describe("a wallet's payment past its primary over the profile, through the engine's own onion and forward readers", function () {
	this.timeout(60_000);
	let undo: () => void;
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		closePrimaries();
		undo();
	});

	it("E5: the routed HTLC's onion is peeled at the primary, its leg built by the engine and answered by the primary at the quote's face, which is the amount out and the hint's fee exactly; a quote one msat short is answered below that, which the engine's fee rule refuses; and a route that got cheaper after the quote is still paid in full", async function () {
		const engine = engineFor(this);
		if (!engine) return;
		const { made } = routedWallet();
		quotingPeer(made, () => TEN_SAT);
		const paying = payerInvoice(made, 1_500_000n, 0x11);
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const [htlc] = sent(made);
		const onion = onionAt(
			htlc.route,
			htlc.paymentHash,
			htlc.paymentSecret,
			htlc.totalMsat
		)!;
		expect(onion).to.deep.equal({
			primary: {
				amountToForwardMsat: 1_500_000n,
				outgoingCltvValue: 100 + 21,
				shortChannelId: HINT_SCID
			},
			payee: {
				amountToForwardMsat: 1_500_000n,
				outgoingCltvValue: 100 + 21,
				paymentSecret: Buffer.alloc(32, 9),
				totalMsat: 1_500_000n
			}
		});
		const answer = (
			p: ProfilePrimary,
			of: Sent = htlc
		): Record<string, unknown> => {
			const request = forwardOf(engine, p, of, p.fromA.info.channelId, 3n);
			const read = engine.readTerms(p, p.payments.prepareForward(request), {
				named: request.outgoing!.channelId,
				incomingAsset: true,
				outgoingAsset: false
			});
			expect(read.refused).to.equal(undefined);
			return read;
		};
		const fee = engine.required(HINT_TERMS, 1_500_000n);
		expect(fee).to.equal(2_150n);
		const p = profilePrimary();
		p.clock.now = made.clock.now;
		bookAtPrimary(p, made, quote.quoteId);
		expect(answer(p)).to.deep.equal({
			outChannelId: Buffer.alloc(32, 0x41),
			incomingValueMsat: 1_500_000n + fee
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
				'150',
				'1502150',
				'reserved'
			]
		]);
		// The primary's quote one msat short: it answers one below the
		// amount out and the fee.
		const short = profilePrimary();
		short.clock.now = made.clock.now;
		bookAtPrimary(short, made, quote.quoteId, (asked) => ({
			...asked,
			maxInAsset: asked.maxInAsset - 1n,
			minOutAsset: asked.maxInAsset - 1n
		}));
		const below = answer(short).incomingValueMsat as bigint;
		expect(below).to.equal(1_500_000n + fee - 1n);
		expect(below < 1_500_000n + fee).to.equal(true);

		// RT10's cheaper route: quoted at 10,500 msat base, paid at 1,500.
		const cheaper = routedWallet([250n]).made;
		quotingPeer(cheaper, () => TEN_SAT);
		const graphAt = (feeBaseMsat: number): native.gossip.NetworkGraph => {
			const graph = new native.gossip.NetworkGraph();
			const [nodeId1, nodeId2] =
				Buffer.compare(KEY, PAYEE) < 0 ? [KEY, PAYEE] : [PAYEE, KEY];
			const update = (
				channelFlags: number
			): native.gossip.IChannelUpdateMessage => ({
				signature: Buffer.alloc(64),
				chainHash: Buffer.alloc(32),
				shortChannelId: PD,
				timestamp: Math.floor(Date.now() / 1000),
				messageFlags: 1,
				channelFlags,
				cltvExpiryDelta: 44,
				htlcMinimumMsat: 1n,
				feeBaseMsat,
				feeProportionalMillionths: 10,
				htlcMaximumMsat: 10_000_000_000n
			});
			graph.restoreChannel({
				shortChannelId: PD,
				nodeId1,
				nodeId2,
				features: Buffer.alloc(0),
				announcement: {} as native.gossip.IChannelAnnouncementMessage,
				update1: update(0),
				update2: update(1)
			});
			return graph;
		};
		let graph = graphAt(10_500);
		cheaper.node.getGraph = (): native.gossip.NetworkGraph => graph;
		const later = await cheaper.service.quotePayment({
			invoice: payerInvoice(cheaper, 1_000_000n, 0x12, { hints: [] }).invoice,
			asset
		});
		graph = graphAt(1_500);
		await cheaper.service.payInvoice({
			quoteId: later.quoteId,
			maxAssetAmount: later.assetAmount
		});
		const atPrimary = profilePrimary();
		atPrimary.clock.now = cheaper.clock.now;
		bookAtPrimary(atPrimary, cheaper, later.quoteId);
		const [routed] = sent(cheaper);
		expect(routed.route.hops[0].amountToForwardMsat).to.equal(1_001_510n);
		const value = answer(atPrimary, routed).incomingValueMsat as bigint;
		const asked =
			1_000_000n +
			engine.required(
				{
					feeBaseMsat: 1_500,
					feeProportionalMillionths: 10,
					cltvExpiryDelta: 44
				},
				1_000_000n
			);
		expect(asked).to.equal(1_001_510n);
		expect(value).to.equal(1_010_510n);
		expect(value >= asked).to.equal(true);
	});

	it("E6: the primary takes both routed parts of one quote over two profile channels of the wallet, each worth the amount out and its fee, reserved under that quote; and it forwards a payment to its other profile wallet by that wallet's quote, as the engine reads the answer", async function () {
		const engine = engineFor(this);
		if (!engine) return;
		const { made, channels } = routedWallet();
		quotingPeer(made, () => TEN_SAT);
		const paying = payerInvoice(made, 2_600_000n, 0x21);
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		expect(quote.parts).to.equal(2);
		await made.service.payInvoice({
			quoteId: quote.quoteId,
			maxAssetAmount: quote.assetAmount
		});
		const p = profilePrimary();
		p.clock.now = made.clock.now;
		const second = p.addProfile(0x79, OTHER, [
			{ assetId: FUNDED_ASSET, local: 100n, peer: 150n }
		]);
		bookAtPrimary(p, made, quote.quoteId);
		const inOf = new Map([
			[channels[0].info.channelId.toString('hex'), p.fromA.info.channelId],
			[channels[1].info.channelId.toString('hex'), second.info.channelId]
		]);
		const parts = sent(made);
		expect(parts).to.have.length(2);
		let id = 1n;
		for (const part of parts) {
			const request = forwardOf(
				engine,
				p,
				part,
				inOf.get(part.assetPayment.channelId.toString('hex'))!,
				id++
			);
			const read = engine.readTerms(p, p.payments.prepareForward(request), {
				named: request.outgoing!.channelId,
				incomingAsset: true,
				outgoingAsset: false
			});
			expect(read.refused).to.equal(undefined);
			expect(part.assetPayment.allocations).to.deep.equal([
				{ assetId: FUNDED, units: 131n }
			]);
			expect(request.amountToForwardMsat).to.equal(1_300_000n);
			expect(read.incomingValueMsat).to.equal(1_310_000n);
			expect(
				(read.incomingValueMsat as bigint) >=
					request.amountToForwardMsat +
						engine.required(HINT_TERMS, request.amountToForwardMsat)
			).to.equal(true);
		}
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
				`${p.fromA.info.channelId.toString('hex')}:RECEIVED:1`,
				'131',
				'1300000',
				'reserved'
			],
			[
				`${second.info.channelId.toString('hex')}:RECEIVED:2`,
				'131',
				'1300000',
				'reserved'
			]
		]);

		// The primary's other profile wallet, B, by its asset invoice.
		const payer = routedWallet([250n]).made;
		quotingPeer(payer, () => TEN_SAT);
		const terms = {
			feeBaseMsat: 1000,
			feeProportionalMillionths: 1,
			cltvExpiryDelta: 80
		};
		const toB = payerInvoice(payer, 150_000n, 0x22, {
			hints: [[{ pubkey: KEY, shortChannelId: alias(OUT_ID), ...terms }]],
			mpp: false,
			minFinalCltvExpiry: 40
		});
		const paid = await payer.service.quotePayment({
			invoice: toB.invoice,
			asset
		});
		await payer.service.payInvoice({
			quoteId: paid.quoteId,
			maxAssetAmount: paid.assetAmount
		});
		const b = profilePrimary();
		b.clock.now = payer.clock.now;
		bookAtPrimary(b, payer, paid.quoteId);
		const [htlc] = sent(payer);
		const request = forwardOf(
			engine,
			b,
			htlc,
			b.fromA.info.channelId,
			4n,
			false
		);
		expect(request.shortChannelId).to.deep.equal(alias(OUT_ID));
		const read = engine.readTerms(b, b.payments.prepareForward(request), {
			incomingAsset: true,
			outgoingAsset: true
		});
		expect(read.refused).to.equal(undefined);
		expect(read.outChannelId).to.deep.equal(b.toB.info.channelId);
		expect(read.outgoingHtlc).to.deep.equal({
			wireAmountMsat: 355_000n,
			allocations: [{ assetId: FUNDED, units: 150n }],
			hostRecord: OUT_ID
		});
		expect(read.incomingValueMsat).to.equal(151_000n);
		expect(
			(read.incomingValueMsat as bigint) >=
				150_000n + engine.required(terms, 150_000n)
		).to.equal(true);
	});
});
