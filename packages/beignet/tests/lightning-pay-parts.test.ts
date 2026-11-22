import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { lightning, rfq } from 'ts-tap';
import * as entry from '../src/lightning';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	fakeChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	quotingPeer,
	rejection,
	routesThrough,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type FakeRouteQuery,
	type FakeRouteTerms,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
/** A second peer: the negation of the generator point. */
const OTHER = Buffer.from('03' + KEY.subarray(1).toString('hex'), 'hex');
const ROWS = 'tap/ln/tap/channel/v1/';
/** The private key of the generator point, this node's own key and its peer's. */
const ONE = Buffer.from('00'.repeat(31) + '01', 'hex');
/** The payee behind the peer: its key is twice the generator point. */
const PAYEE_KEY = Buffer.from('00'.repeat(31) + '02', 'hex');
/** One unit a satoshi. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** 1,011,980 units a BTC: a primary's ask at a mid of 1,000,000 with a spread of 1%, raised for the payer's rounding. */
const ASK: rfq.FixedPoint = { coefficient: 1_011_980n, scale: 0 };
/** The carrier of an HTLC over a fake channel, whose dust limit is 354 sat. */
const CARRIER = 355_000n;
const { Feature, FeatureFlags } = native.features;
const { FAILED } = native.node.PaymentStatus;
const { OFFERED } = native.channel.HtlcDirection;

/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
const hexOf = (value: unknown): unknown =>
	Buffer.isBuffer(value) ? value.toString('hex') : value;

/** A quote of a payment, with what a payment in parts adds to it. */
type PartsQuote = entry.AssetPaymentQuoteView & {
	parts?: number;
	channelIds?: Buffer[];
	carrierMsat?: bigint;
};
/** A payment, with what a payment in parts adds to it. */
type PartsView = entry.AssetPaymentView & { parts?: number; planned?: number };
type PaymentEvent = Extract<entry.AssetLightningEvent, { type: 'payment' }> & {
	parts?: number;
};
/** A part of a payment as its row keeps it. */
interface PartRow {
	channelId: string;
	htlcId: string;
	assetAmount: string;
	valueMsat: string;
	status: string;
	neverSent?: true;
	failure?: string;
	recordsUnconfirmed?: true;
}
interface SentRowWithParts extends Record<string, unknown> {
	parts?: PartRow[];
	planned?: number;
	stopped?: unknown;
}

/** What one of the wallet's channels holds, and what its engine says of it. */
interface ChannelTerms {
	/** The units on this wallet's side, of 300. */
	local: bigint;
	/** The channel's peer: this node's usual peer when left out. */
	peer?: string;
	/** What the engine says this side can still add in HTLCs; ample when left out. */
	spendableMsat?: bigint;
	/** The channel's commitment feerate in sat per kw; `null` when it cannot be read. */
	feeratePerKw?: number | null;
}

interface World extends Started {
	channels: FakeChannel[];
	/** The quotes the wallet asked its peers for. */
	asked: rfq.QuoteRequest[];
	/** The routes it asked the node for. */
	routed: FakeRouteQuery[];
	invoice: string;
	preimage: Buffer;
	paymentHash: Buffer;
	amountMsat: bigint;
	quote(channelId?: Buffer): Promise<PartsQuote>;
	pay(quoteId: Buffer, maxAssetAmount: bigint): Promise<PartsView>;
	/** The wallet's row of the payment, as the store keeps it. */
	row(): SentRowWithParts | undefined;
	/** The wallet's row of a quote of the payment, as the store keeps it. */
	quoteRow(quoteId: Buffer): Record<string, unknown> | undefined;
	/** The reservations under a quote of `peer`, as the wallet's book keeps them. */
	reservations(quoteId: Buffer, peer?: Buffer): string[][];
	payments(): PaymentEvent[];
}

/**
 * A wallet with asset channels to its peers, each holding `local` of 300
 * units on this side, whose peers quote at `rate` and whose node finds routes
 * to a payee behind them on `route`'s terms, and an invoice of that payee
 * for `amountMsat` that offers basic_mpp and carries a payment secret unless
 * told otherwise.
 */
const world = (options: {
	channels: ChannelTerms[];
	amountMsat: bigint;
	rate?: rfq.FixedPoint;
	route?: FakeRouteTerms;
	mpp?: boolean;
	secret?: boolean;
}): World => {
	const peers = [
		...new Set([PEER, ...options.channels.map((terms) => terms.peer ?? PEER)])
	];
	const started = startedService(
		peers.map((pubkey) => ({ pubkey, remoteInit: {} }))
	);
	const channels = options.channels.map((terms, index) => {
		const channel = fakeChannel(
			index + 1,
			terms.peer ?? PEER,
			'NORMAL',
			terms.local
		);
		(channel as { spendableMsat?: bigint }).spendableMsat =
			terms.spendableMsat ?? 90_000_000n;
		if (terms.feeratePerKw === null)
			delete channel.state.commitmentFeeratePerkw;
		else channel.state.commitmentFeeratePerkw = terms.feeratePerKw ?? 0;
		started.node.channels.push(channel);
		return channel;
	});
	const asked = quotingPeer(started, () => options.rate ?? NOMINAL);
	const routed = routesThrough(started, options.route);
	const preimage = Buffer.alloc(32, 0x5a);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	if (options.secret !== false)
		featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	if (options.mpp !== false) featureBits.setOptional(Feature.BASIC_MPP);
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat: options.amountMsat,
		timestamp: Number(started.clock.now),
		paymentHash,
		...(options.secret === false ? {} : { paymentSecret: Buffer.alloc(32, 7) }),
		description: 'paid in parts',
		expiry: 3600,
		minFinalCltvExpiry: 18,
		featureBits,
		privateKey: PAYEE_KEY
	});
	const key = paymentHash.toString('hex');
	return Object.assign(started, {
		channels,
		asked,
		routed,
		invoice,
		preimage,
		paymentHash,
		amountMsat: options.amountMsat,
		quote: (channelId?: Buffer): Promise<PartsQuote> =>
			started.service.quotePayment({
				invoice,
				asset: { assetId: FUNDED_ASSET },
				...(channelId ? { channelId } : {})
			}) as Promise<PartsQuote>,
		pay: (quoteId: Buffer, maxAssetAmount: bigint): Promise<PartsView> =>
			started.service.payInvoice({
				quoteId,
				maxAssetAmount
			}) as Promise<PartsView>,
		row: (): SentRowWithParts | undefined => {
			const raw = started.backend.rows.get(ROWS + 'sent/' + key);
			return raw === undefined ? undefined : JSON.parse(raw);
		},
		quoteRow: (quoteId: Buffer): Record<string, unknown> | undefined => {
			const raw = started.backend.rows.get(
				ROWS + 'pay-quote/' + quoteId.toString('hex')
			);
			return raw === undefined ? undefined : JSON.parse(raw);
		},
		reservations: (quoteId: Buffer, peer: Buffer = KEY): string[][] =>
			(
				new lightning.QuoteBook(started.store, {
					now: (): bigint => started.clock.now
				}).get(peer, quoteId)?.reservations ?? []
			).map((reservation) => [
				reservation.circuit,
				reservation.assetAmount,
				reservation.milliSatoshi,
				reservation.state
			]),
		payments: (): PaymentEvent[] =>
			started.events.filter(
				(event): event is PaymentEvent => event.type === 'payment'
			)
	});
};

/** The circuit an HTLC this wallet offers leaves on, as a reservation names it. */
const offered = (channel: FakeChannel, htlcId: bigint): string =>
	`${channel.info.channelId.toString('hex')}:OFFERED:${htlcId}`;
/** What the engine was asked to send in call `index`. */
const sent = (
	made: World,
	index: number
): {
	value: bigint;
	routed: bigint;
	total: bigint;
	secret: Buffer | undefined;
	channelId: string;
	expectedHtlcId: bigint;
	wireAmountMsat: bigint;
	units: bigint;
	rfqId: string;
} => {
	const [route, , , secret, total, , , , options] = made.node.sends[index] as [
		{ hops: { amountToForwardMsat: bigint }[] },
		Buffer,
		number,
		Buffer | undefined,
		bigint,
		unknown,
		unknown,
		unknown,
		{
			assetPayment: {
				expectedHtlcId: bigint;
				channelId: Buffer;
				wireAmountMsat: bigint;
				customRecords: Map<bigint, Buffer>;
			};
		}
	];
	const htlc = lightning.htlcFromCustomRecords(
		options.assetPayment.customRecords
	);
	return {
		value: route.hops[route.hops.length - 1].amountToForwardMsat,
		routed: route.hops[0].amountToForwardMsat,
		total,
		secret,
		channelId: options.assetPayment.channelId.toString('hex'),
		expectedHtlcId: options.assetPayment.expectedHtlcId,
		wireAmountMsat: options.assetPayment.wireAmountMsat,
		units: lightning.sumAssetBalances(htlc.balances),
		rfqId: htlc.rfqId!.toString('hex')
	};
};
/** Makes the engine answer the send numbered `call`, from 1, with `answer`. */
const answerSend = (
	made: World,
	call: number,
	answer: 'not-admitted' | 'lose'
): void => {
	const send = made.node.sendPaymentToRoute as (...args: unknown[]) => unknown;
	let calls = 0;
	made.node.sendPaymentToRoute = (...args: unknown[]): unknown => {
		calls += 1;
		if (calls !== call) return send(...args);
		made.node.answer = answer;
		try {
			return send(...args);
		} finally {
			made.node.answer = 'take';
		}
	};
};
/** The engine never put the HTLC in its channel, and says so when it is restored. */
const neverSent = (made: World, channel: FakeChannel, htlcId: bigint): void => {
	(channel.state.htlcs as Map<string, unknown>).delete(`offered-${htlcId}`);
	(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
		.onHtlcResolved!({
		htlcId,
		direction: OFFERED,
		paymentHash: made.paymentHash,
		auxiliaryAmount: 0n,
		outcome: 'never-sent',
		state: channel.state as never,
		peerPubkey: channel.info.peerPubkey,
		channelId: channel.info.channelId
	});
};
const refusal = async (
	promise: Promise<unknown>
): Promise<{ code?: string; details?: Record<string, unknown> }> => {
	try {
		await promise;
	} catch (error) {
		return error as { code?: string; details?: Record<string, unknown> };
	}
	return {};
};

/**
 * Payments in parts made for real: the service, the payments and the quote
 * book are the library's own, and the engine is the fake node, which sends
 * each part over the channel it is given, joins the parts of a payment in
 * one record, completes it at the first part that settles and fails it when
 * the last part out ends without paying, as the engine does for a host that
 * sets `sendInParts`.
 */
describe('a payment sent in parts over the asset channels of one peer', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	/** Two channels of 160 and 140 units, and an invoice of 250 units at one unit a satoshi. */
	const twoChannels = (
		more: Partial<Parameters<typeof world>[0]> = {}
	): World =>
		world({
			channels: [{ local: 160n }, { local: 140n }],
			amountMsat: 250_000n,
			...more
		});

	describe('the opt-in', () => {
		it('is set by the host: the engine runs every asset HTLC the host sends as a part, a payment of one HTLC as a set of one', () => {
			const made = twoChannels();
			expect(
				(made.host.attachment.auxiliaryChannels as { sendInParts?: unknown })
					.sendInParts
			).to.equal(true);
		});

		it('sends a payment one HTLC carries as one HTLC, with the call, the row and the event of today, and says it is one part', async () => {
			const made = world({
				channels: [{ local: 300n }, { local: 100n }],
				amountMsat: 250_000n
			});
			const quote = await made.quote();
			expect(quote).to.deep.include({
				parts: 1,
				assetAmount: 250n,
				milliSatoshi: 250_000n,
				carrierMsat: CARRIER
			});
			expect(quote.channelIds!.map(hexOf)).to.deep.equal([
				hexOf(made.channels[0].info.channelId)
			]);
			const view = await made.pay(quote.quoteId, 250n);
			expect(view).to.deep.include({
				status: 'pending',
				assetAmount: 250n,
				attempt: 1,
				htlcId: 0n,
				parts: 1,
				planned: 1
			});
			expect(made.node.sends).to.have.length(1);
			expect(sent(made, 0)).to.deep.include({
				value: 250_000n,
				total: 250_000n,
				units: 250n,
				expectedHtlcId: 0n,
				wireAmountMsat: CARRIER,
				channelId: made.channels[0].info.channelId.toString('hex')
			});
			// Today's row: no parts in it.
			expect(made.row()).to.not.have.property('parts');
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.payments()).to.have.length(1);
			expect(made.payments()[0]).to.deep.include({
				status: 'complete',
				assetAmount: 250n,
				parts: 1
			});
		});

		it('rejects one HTLC the channel refuses at its add with ERR_BEIGNET_LN_HTLC_NOT_ADMITTED, keeps nothing, and sends nothing more', async () => {
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n
			});
			const quote = await made.quote();
			made.node.answer = 'not-admitted';
			const refused = await refusal(made.pay(quote.quoteId, 250n));
			expect(refused.code).to.equal('ERR_BEIGNET_LN_HTLC_NOT_ADMITTED');
			expect(refused.details).to.deep.include({
				channelId: made.channels[0].info.channelId.toString('hex')
			});
			expect(made.node.sends).to.have.length(1);
			expect(made.row()).to.equal(undefined);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.reservations(quote.quoteId)).to.deep.equal([]);
			expect(made.payments()).to.deep.equal([]);
		});
	});

	describe('when a payment is split', () => {
		it('splits only when one HTLC cannot carry it, the invoice offers basic_mpp and carries a payment secret: otherwise one HTLC is refused as today', async () => {
			for (const terms of [{ mpp: false }, { secret: false }]) {
				const made = twoChannels(terms);
				const refused = await refusal(made.quote());
				expect(refused.code, JSON.stringify(terms)).to.equal(
					'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
				);
				expect(made.node.sends).to.deep.equal([]);
				expect(
					[...made.backend.rows.keys()].filter((key) =>
						key.startsWith(ROWS + 'pay-quote/')
					)
				).to.deep.equal([]);
			}
		});

		it('does not split a direct payment of the peer under a quote this wallet gave it', async () => {
			const made = twoChannels();
			const payments = innards(made.service)
				.payments as unknown as AssetPayments;
			const quoteId = Buffer.alloc(32, 0x44);
			const request: rfq.QuoteRequest = {
				version: 1,
				id: quoteId,
				transferType: rfq.TransferType.ReceivePayment,
				expiry: made.clock.now + 3600n,
				inAsset: { assetId: FUNDED_ASSET },
				outAsset: { assetId: Buffer.alloc(32) },
				maxInAsset: 250n,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			};
			payments.quotes.put(
				new rfq.QuoteSession(KEY, request, made.clock.now).receive(
					KEY,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({
						version: 1,
						id: quoteId,
						expiry: made.clock.now + 3600n,
						signature: Buffer.alloc(64),
						inAssetRate: NOMINAL,
						outAssetRate: rfq.BTC_RATE
					}),
					made.clock.now
				) as rfq.AcceptedQuote,
				'local'
			);
			const scid = Buffer.alloc(8);
			scid.writeBigUInt64BE(rfq.quoteIdToScid(quoteId));
			const featureBits = FeatureFlags.empty();
			featureBits.setCompulsory(Feature.TLV_ONION);
			featureBits.setCompulsory(Feature.PAYMENT_SECRET);
			featureBits.setOptional(Feature.BASIC_MPP);
			const preimage = Buffer.alloc(32, 0x45);
			const invoice = native.invoice.encode({
				network: native.invoice.Network.REGTEST,
				amountMsat: 250_000n,
				timestamp: Number(made.clock.now),
				paymentHash: createHash('sha256').update(preimage).digest(),
				paymentSecret: Buffer.alloc(32, 7),
				description: 'the peer',
				expiry: 3600,
				minFinalCltvExpiry: 18,
				featureBits,
				routingHints: [
					[
						{
							pubkey: KEY,
							shortChannelId: scid,
							feeBaseMsat: 0,
							feeProportionalMillionths: 0,
							cltvExpiryDelta: 40
						}
					]
				],
				privateKey: ONE
			});
			expect(
				await rejection(
					made.service.quotePayment({
						invoice,
						asset: { assetId: FUNDED_ASSET }
					})
				)
			).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			// No peer was asked: the quote is the wallet's own.
			expect(made.asked).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);
		});

		it('splits a payment no channel holds the units of over two channels of the peer, as evenly as they allow, under the one quote of the whole payment', async () => {
			const made = twoChannels();
			const quote = await made.quote();
			// One quote, for the whole: no hop charges a base fee.
			expect(made.asked).to.have.length(1);
			expect(made.asked[0].maxInAsset).to.equal(250_000n);
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 250n,
				milliSatoshi: 250_000n,
				feeMsat: 0n,
				carrierMsat: 2n * CARRIER
			});
			expect(quote.quoteId.equals(made.asked[0].id)).to.equal(true);
			expect(quote.channelIds!.map(hexOf)).to.deep.equal(
				made.channels.map((channel) => hexOf(channel.info.channelId))
			);
			expect(hexOf(quote.channelId)).to.equal(
				hexOf(made.channels[0].info.channelId)
			);
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal(
				made.channels.map((channel) => ({
					channelId: channel.info.channelId.toString('hex'),
					valueMsat: '125000'
				}))
			);
			const view = await made.pay(quote.quoteId, 250n);
			expect(view).to.deep.include({
				status: 'pending',
				assetAmount: 250n,
				attempt: 1,
				htlcId: 0n,
				parts: 2,
				planned: 2
			});
			expect(hexOf(view.channelId)).to.equal(
				hexOf(made.channels[0].info.channelId)
			);
			// Each part its own call over its own channel, declaring the
			// payment's total above its value, with the secret, its own
			// carrier and the units it is worth at the quote's rate.
			expect(made.node.sends).to.have.length(2);
			made.channels.forEach((channel, index) =>
				expect(sent(made, index)).to.deep.include({
					value: 125_000n,
					routed: 125_000n,
					total: 250_000n,
					channelId: channel.info.channelId.toString('hex'),
					expectedHtlcId: 0n,
					wireAmountMsat: CARRIER,
					units: 125n,
					rfqId: quote.quoteId.toString('hex')
				})
			);
			expect(sent(made, 0).secret!.equals(Buffer.alloc(32, 7))).to.equal(true);
			expect(made.row()).to.deep.include({
				channelId: made.channels[0].info.channelId.toString('hex'),
				htlcId: '0',
				assetAmount: '250',
				status: 'pending',
				planned: 2
			});
			expect(made.row()!.parts).to.deep.equal(
				made.channels.map((channel) => ({
					channelId: channel.info.channelId.toString('hex'),
					htlcId: '0',
					assetAmount: '125',
					valueMsat: '125000',
					status: 'pending'
				}))
			);
			expect(made.reservations(quote.quoteId)).to.deep.equal(
				made.channels.map((channel) => [
					offered(channel, 0n),
					'125',
					'125000',
					'reserved'
				])
			);
		});

		it('places parts as evenly as the channels allow: a channel that holds less than half takes what it holds, the other the rest', async () => {
			const made = world({
				channels: [{ local: 200n }, { local: 100n }],
				amountMsat: 250_000n
			});
			const quote = await made.quote();
			expect(quote).to.deep.include({ parts: 2, assetAmount: 250n });
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal([
				{
					channelId: made.channels[0].info.channelId.toString('hex'),
					valueMsat: '150000'
				},
				{
					channelId: made.channels[1].info.channelId.toString('hex'),
					valueMsat: '100000'
				}
			]);
			// The parts carry different records: the read-back of each looks
			// at its own HTLC only, and neither is taken as unconfirmed.
			const view = await made.pay(quote.quoteId, 250n);
			expect(view).to.deep.include({ status: 'pending', parts: 2 });
			expect(view).to.not.have.property('assetRecordsUnconfirmed');
			expect([sent(made, 0).units, sent(made, 1).units]).to.deep.equal([
				150n,
				100n
			]);
			expect(made.row()).to.not.have.property('recordsUnconfirmed');
			expect(made.row()!.parts!.map((part) => part.status)).to.deep.equal([
				'pending',
				'pending'
			]);
			expect(made.errors).to.deep.equal([]);
		});

		it("pays the worked figures at a primary's ask: 50,001,000 msat over channels of 300 and 290 units go as two parts of 25,000,500 msat with 254 units each, the payer bearing the rounding", async () => {
			const made = world({
				channels: [{ local: 300n }, { local: 290n }],
				amountMsat: 50_001_000n,
				rate: ASK
			});
			const quote = await made.quote();
			expect(made.asked).to.have.length(1);
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 508n,
				milliSatoshi: 50_001_000n,
				assetRate: ASK
			});
			// Above the payer's bound by a unit: refused, nothing sent.
			expect(await rejection(made.pay(quote.quoteId, 507n))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.row()).to.equal(undefined);
			expect(made.reservations(quote.quoteId)).to.deep.equal([]);
			await made.pay(quote.quoteId, 508n);
			expect([0, 1].map((index) => sent(made, index).units)).to.deep.equal([
				254n,
				254n
			]);
			expect([0, 1].map((index) => sent(made, index).value)).to.deep.equal([
				25_000_500n,
				25_000_500n
			]);
			// Each part's units are worth at least its routed amount at the rate.
			for (const index of [0, 1])
				expect(
					rfq.unitsToMilliSatoshi(
						{ coefficient: sent(made, index).units, scale: 0 },
						ASK
					) >= sent(made, index).routed
				).to.equal(true);
		});

		it('splits over the first peer in the order of what its channels hold together, not the peer of the fullest channel', async () => {
			const made = world({
				channels: [
					{ local: 170n },
					{ local: 30n },
					{ local: 150n, peer: OTHER.toString('hex') },
					{ local: 140n, peer: OTHER.toString('hex') }
				],
				amountMsat: 250_000n
			});
			const quote = await made.quote();
			expect(hexOf(quote.peer)).to.equal(OTHER.toString('hex'));
			expect(quote.channelIds!.map(hexOf)).to.deep.equal([
				hexOf(made.channels[2].info.channelId),
				hexOf(made.channels[3].info.channelId)
			]);
			await made.pay(quote.quoteId, 250n);
			expect(
				made.node.sends.map((_, index) => sent(made, index).channelId)
			).to.deep.equal([
				made.channels[2].info.channelId.toString('hex'),
				made.channels[3].info.channelId.toString('hex')
			]);
			expect(made.reservations(quote.quoteId, OTHER)).to.have.length(2);
		});

		it("splits by a route's limit over one channel, the fewest parts whose routes carry them, with the HTLC ids in order", async () => {
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			const quote = await made.quote();
			expect(made.routed[0].amountMsat).to.equal(250_000n);
			expect(
				made.routed.some((query) => query.amountMsat === 125_000n)
			).to.equal(true);
			expect(made.routed.length).to.be.at.most(8);
			expect(
				made.routed.every((query) =>
					query.channelId.equals(made.channels[0].info.channelId)
				)
			).to.equal(true);
			expect(made.asked).to.have.length(1);
			expect(made.asked[0].maxInAsset).to.equal(250_000n);
			expect(quote).to.deep.include({ parts: 2, assetAmount: 250n });
			await made.pay(quote.quoteId, 250n);
			expect(
				made.node.sends.map((_, index) => [
					sent(made, index).value,
					sent(made, index).expectedHtlcId
				])
			).to.deep.equal([
				[125_000n, 0n],
				[125_000n, 1n]
			]);
			expect(made.reservations(quote.quoteId)).to.deep.equal([
				[offered(made.channels[0], 0n), '125', '125000', 'reserved'],
				[offered(made.channels[0], 1n), '125', '125000', 'reserved']
			]);
		});

		it('pins every part to the channel the caller names', async () => {
			const made = world({
				channels: [{ local: 300n }, { local: 280n }],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			const quote = await made.quote(made.channels[1].info.channelId);
			expect(quote.channelIds!.map(hexOf)).to.deep.equal([
				hexOf(made.channels[1].info.channelId),
				hexOf(made.channels[1].info.channelId)
			]);
			await made.pay(quote.quoteId, 250n);
			expect(
				made.node.sends.map((_, index) => sent(made, index).channelId)
			).to.deep.equal([
				made.channels[1].info.channelId.toString('hex'),
				made.channels[1].info.channelId.toString('hex')
			]);
		});

		it('refuses with ERR_BEIGNET_LN_PAYMENT, nothing sent, a payment whose routes would take more than 8 parts', async () => {
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n,
				route: { limitMsat: 30_000n }
			});
			expect(await rejection(made.quote())).to.equal('ERR_BEIGNET_LN_PAYMENT');
			expect(made.node.sends).to.deep.equal([]);
			expect(entry.MAX_ASSET_PAYMENT_PARTS).to.equal(8);
		});

		it('takes a part only where the channel has a slot: a peer that accepts one HTLC at a time leaves a split over one channel refused with partsNeeded', async () => {
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			(
				made.channels[0].state.remoteConfig as { maxAcceptedHtlcs: number }
			).maxAcceptedHtlcs = 1;
			const refused = await refusal(made.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(refused.details).to.deep.include({ partsNeeded: 2 });
			expect(made.node.sends).to.deep.equal([]);
		});

		it('takes k parts on a channel only when its spendable bitcoin covers k carriers and the commitment fee of each HTLC past the first, and one part where the feerate cannot be read', async () => {
			// At 1,000 sat per kw a further HTLC adds 172 weight units at twice
			// the rate: 344 sat. Two parts take 2 carriers and that.
			const enough = 2n * CARRIER + 344_000n;
			const short = world({
				channels: [
					{ local: 300n, spendableMsat: enough - 1n, feeratePerKw: 1_000 }
				],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			const refused = await refusal(short.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(refused.details).to.deep.include({ partsNeeded: 2 });
			expect(short.node.sends).to.deep.equal([]);
			const just = world({
				channels: [{ local: 300n, spendableMsat: enough, feeratePerKw: 1_000 }],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			expect(await just.quote()).to.deep.include({ parts: 2 });
			const unread = world({
				channels: [{ local: 300n, feeratePerKw: null }],
				amountMsat: 250_000n,
				route: { limitMsat: 150_000n }
			});
			expect((await refusal(unread.quote())).code).to.equal(
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
			);
		});
	});

	describe('the quote', () => {
		it('is asked again, once, for the parts when a hop charges a base fee, and prices them at its own rate', async () => {
			const made = twoChannels({ route: { feeBaseMsat: 1_000n } });
			const quote = await made.quote();
			// The whole was quoted at 251,000 msat; two parts route 252,000.
			expect(made.asked.map((request) => request.maxInAsset)).to.deep.equal([
				251_000n,
				252_000n
			]);
			expect(quote.quoteId.equals(made.asked[1].id)).to.equal(true);
			expect(quote).to.deep.include({
				parts: 2,
				milliSatoshi: 252_000n,
				feeMsat: 2_000n,
				assetAmount: 252n
			});
			await made.pay(quote.quoteId, 252n);
			expect(
				made.node.sends.map((_, index) => [
					sent(made, index).value,
					sent(made, index).routed,
					sent(made, index).units
				])
			).to.deep.equal([
				[125_000n, 126_000n, 126n],
				[125_000n, 126_000n, 126n]
			]);
		});

		it('is not asked again when the hops charge only in proportion', async () => {
			const made = twoChannels({
				route: { feeProportionalMillionths: 4_000n }
			});
			const quote = await made.quote();
			expect(made.asked).to.have.length(1);
			expect(made.asked[0].maxInAsset).to.equal(251_000n);
			expect(quote).to.deep.include({
				parts: 2,
				milliSatoshi: 251_000n,
				feeMsat: 1_000n,
				assetAmount: 252n
			});
		});

		it('starts a split only with at least 20 seconds of the quote left: otherwise ERR_BEIGNET_LN_QUOTE_EXPIRED, nothing sent', async () => {
			const made = twoChannels();
			const quote = await made.quote();
			expect(quote.expiresAt).to.equal(made.clock.now + 60n);
			made.clock.now += 41n;
			expect(await rejection(made.pay(quote.quoteId, 250n))).to.equal(
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.row()).to.equal(undefined);
			const again = await made.quote();
			made.clock.now += 40n;
			expect(await made.pay(again.quoteId, 250n)).to.deep.include({
				status: 'pending',
				parts: 2
			});
			expect(made.node.sends).to.have.length(2);
		});

		it('is checked whole before the first part is sent: the bound, a channel that no longer holds its part, a route that costs more, and a channel without a carrier refuse with nothing sent', async () => {
			const cases: [string, (made: World) => void, bigint][] = [
				['the bound', (): void => undefined, 249n],
				[
					'the units of a channel',
					(made): void => {
						made.channels[1].info.localAssetBalance = 120n;
					},
					250n
				],
				[
					'a route that costs more',
					(made): void => {
						routesThrough(made, { feeBaseMsat: 1_000n });
					},
					260n
				],
				[
					'a carrier',
					(made): void => {
						(made.channels[1] as { spendableMsat?: bigint }).spendableMsat =
							CARRIER - 1n;
					},
					250n
				]
			];
			for (const [why, change, bound] of cases) {
				const made = twoChannels();
				const quote = await made.quote();
				change(made);
				const code = (await refusal(made.pay(quote.quoteId, bound))).code;
				expect(entry.ASSET_PAYMENT_REFUSALS, why).to.include(code);
				expect(made.node.sends, why).to.deep.equal([]);
				expect(made.row(), why).to.equal(undefined);
				expect(made.reservations(quote.quoteId), why).to.deep.equal([]);
			}
		});
	});

	describe('the send', () => {
		/** Three channels of 120, 110 and 100 units, and an invoice of 300 units: three parts of 100. */
		const threeParts = async (): Promise<{
			made: World;
			quote: PartsQuote;
		}> => {
			const made = world({
				channels: [{ local: 120n }, { local: 110n }, { local: 100n }],
				amountMsat: 300_000n
			});
			const quote = await made.quote();
			expect(quote).to.deep.include({ parts: 3, assetAmount: 300n });
			return { made, quote };
		};

		it('writes each part into the row before its own call, part 1 as the try and each later part into it', async () => {
			const made = twoChannels();
			const quote = await made.quote();
			const send = made.node.sendPaymentToRoute as (
				...args: unknown[]
			) => unknown;
			const before: (PartRow[] | undefined)[] = [];
			made.node.sendPaymentToRoute = (...args: unknown[]): unknown => {
				before.push(made.row()?.parts?.map((part) => ({ ...part })));
				return send(...args);
			};
			await made.pay(quote.quoteId, 250n);
			expect(
				before.map((parts) => parts?.map((part) => part.channelId))
			).to.deep.equal([
				[made.channels[0].info.channelId.toString('hex')],
				made.channels.map((channel) => channel.info.channelId.toString('hex'))
			]);
			expect(made.row()).to.deep.include({ attempt: 1, planned: 2 });
		});

		it('rejects when part 1 is refused at its add, with nothing kept and no further part sent', async () => {
			const { made, quote } = await threeParts();
			answerSend(made, 1, 'not-admitted');
			expect(await rejection(made.pay(quote.quoteId, 300n))).to.equal(
				'ERR_BEIGNET_LN_HTLC_NOT_ADMITTED'
			);
			expect(made.node.sends).to.have.length(1);
			expect(made.row()).to.equal(undefined);
			expect(made.reservations(quote.quoteId)).to.deep.equal([]);
		});

		it('sends no part again: part 2 refused at its add stops the sending, payInvoice resolves pending, and the row fails once part 1 fails', async () => {
			const { made, quote } = await threeParts();
			answerSend(made, 2, 'not-admitted');
			const view = await made.pay(quote.quoteId, 300n);
			expect(view).to.deep.include({ status: 'pending', parts: 1, planned: 3 });
			// No part 3, and part 2 again never.
			expect(made.node.sends).to.have.length(2);
			const row = made.row()!;
			expect(row).to.have.property('stopped');
			expect(row.planned).to.equal(3);
			expect(row.parts!.map((part) => part.channelId)).to.deep.equal([
				made.channels[0].info.channelId.toString('hex')
			]);
			// Part 2's reservation was let go of; part 1's stands.
			expect(made.reservations(quote.quoteId)).to.deep.equal([
				[offered(made.channels[0], 0n), '100', '100000', 'reserved']
			]);
			made.node.endHtlc(made.channels[0], 0n, 'failed', {
				failureReason: 'mpp timeout'
			});
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'failed'
			});
			expect(made.payments()).to.have.length(1);
			expect(made.payments()[0]).to.deep.include({ status: 'failed' });
		});

		it('keeps a part whose call threw after its HTLC entered the channel, stops the sending, and resolves pending', async () => {
			const { made, quote } = await threeParts();
			answerSend(made, 2, 'lose');
			const view = await made.pay(quote.quoteId, 300n);
			expect(view).to.deep.include({ status: 'pending', parts: 2, planned: 3 });
			expect(made.node.sends).to.have.length(2);
			const row = made.row()!;
			expect(row).to.have.property('stopped');
			expect(
				row.parts!.map((part) => [part.channelId, part.status])
			).to.deep.equal([
				[made.channels[0].info.channelId.toString('hex'), 'pending'],
				[made.channels[1].info.channelId.toString('hex'), 'pending']
			]);
			expect(made.reservations(quote.quoteId)).to.deep.equal([
				[offered(made.channels[0], 0n), '100', '100000', 'reserved'],
				[offered(made.channels[1], 0n), '100', '100000', 'reserved']
			]);
		});
	});

	describe('the end of a payment in parts', () => {
		/** Two parts of 125 units sent, over the two channels. */
		const outInTwo = async (): Promise<{ made: World; quote: PartsQuote }> => {
			const made = twoChannels();
			const quote = await made.quote();
			await made.pay(quote.quoteId, 250n);
			expect(made.node.sends).to.have.length(2);
			return { made, quote };
		};

		it("completes at the first part that settles, with the preimage and one event, and writes the later part's end into its entry with no second event", async () => {
			const { made } = await outInTwo();
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			const view = made.service.payment(made.paymentHash) as PartsView;
			expect(view).to.deep.include({
				status: 'complete',
				assetAmount: 250n,
				parts: 2,
				planned: 2
			});
			expect(view.preimage!.equals(made.preimage)).to.equal(true);
			expect(made.payments()).to.have.length(1);
			expect(made.payments()[0]).to.deep.include({
				status: 'complete',
				assetAmount: 250n,
				parts: 2,
				attempt: 1
			});
			made.node.endHtlc(made.channels[1], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.row()!.parts!.map((part) => part.status)).to.deep.equal([
				'complete',
				'complete'
			]);
			expect(made.service.payment(made.paymentHash)).to.deep.equal(view);
			expect(made.payments()).to.have.length(1);
		});

		it('notes on its entry a part that failed after the payment completed, and keeps the figures it completed with', async () => {
			const { made } = await outInTwo();
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			made.node.endHtlc(made.channels[1], 0n, 'failed');
			await settle();
			expect(made.row()).to.deep.include({
				status: 'complete',
				assetAmount: '250'
			});
			expect(made.row()!.parts!.map((part) => part.status)).to.deep.equal([
				'complete',
				'failed'
			]);
			expect(made.payments()).to.have.length(1);
		});

		it('fails only when no part can still settle: a failed part leaves it pending while the other is out, and the last one fails it, with one event', async () => {
			const { made, quote } = await outInTwo();
			made.node.endHtlc(made.channels[0], 0n, 'failed');
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending'
			});
			expect(made.row()!.parts!.map((part) => part.status)).to.deep.equal([
				'failed',
				'pending'
			]);
			expect(made.payments()).to.deep.equal([]);
			made.node.endHtlc(made.channels[1], 0n, 'failed', {
				failureReason: 'mpp timeout'
			});
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'failed',
				parts: 2
			});
			expect(made.payments()).to.have.length(1);
			expect(made.payments()[0]).to.deep.include({
				status: 'failed',
				parts: 2
			});
			expect(made.reservations(quote.quoteId).map((r) => r[3])).to.deep.equal([
				'failed',
				'failed'
			]);
		});

		it("does not end the row on the engine's failed record while a part may still settle, and completes it when one does", async () => {
			const { made } = await outInTwo();
			// A cancel fails the engine's record whole while both parts are out.
			(
				made.node.payments.get(made.paymentHash.toString('hex')) as {
					status: unknown;
					failureReason?: string;
				}
			).status = FAILED;
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending'
			});
			expect(made.payments()).to.deep.equal([]);
			made.node.endHtlc(made.channels[1], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'complete'
			});
			expect(made.payments()).to.have.length(1);
		});

		it('fails a part the engine never sent on its own entry, letting go of its reservation, and says the payment never sent only when no part was', async () => {
			const { made, quote } = await outInTwo();
			neverSent(made, made.channels[1], 0n);
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending'
			});
			const parts = made.row()!.parts!;
			expect(parts[1]).to.deep.include({ status: 'failed', neverSent: true });
			expect(parts[0]).to.deep.include({ status: 'pending' });
			expect(made.row()).to.not.have.property('neverSent');
			expect(
				made.reservations(quote.quoteId).filter((r) => r[3] === 'reserved')
			).to.deep.equal([
				[offered(made.channels[0], 0n), '125', '125000', 'reserved']
			]);
			neverSent(made, made.channels[0], 0n);
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'failed',
				neverSent: true
			});
		});

		it("fails as never sent a pending part that is not in its channel and that the engine's listing leaves out while it names another part, and the other part may still settle", async () => {
			const { made } = await outInTwo();
			// Restored: part 2 was recorded and never added, and left the record.
			(made.channels[1].state.htlcs as Map<string, unknown>).delete(
				'offered-0'
			);
			const listing = made.node.getAuxiliaryPaymentHtlcs as (
				hash: Buffer
			) => { channelId: Buffer }[];
			made.node.getAuxiliaryPaymentHtlcs = (hash: Buffer): unknown[] =>
				listing(hash).filter(
					(item) => !item.channelId.equals(made.channels[1].info.channelId)
				);
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending'
			});
			expect(
				made.row()!.parts!.map((part) => [part.status, part.neverSent])
			).to.deep.equal([
				['pending', undefined],
				['failed', true]
			]);
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'complete'
			});
		});

		it('reads and ends a row of one HTLC without parts as today, and the end of another HTLC changes nothing of it', async () => {
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n
			});
			const quote = await made.quote();
			await made.pay(quote.quoteId, 250n);
			const row = made.row()!;
			expect(row).to.not.have.property('parts');
			// A row as a library before parts wrote it.
			const { planned: _planned, ...old } = row;
			made.backend.rows.set(
				ROWS + 'sent/' + made.paymentHash.toString('hex'),
				JSON.stringify(old)
			);
			(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
				.onHtlcResolved!({
				htlcId: 5n,
				direction: OFFERED,
				paymentHash: made.paymentHash,
				auxiliaryAmount: 250n,
				outcome: 'failed',
				state: made.channels[0].state as never,
				peerPubkey: PEER,
				channelId: made.channels[0].info.channelId
			});
			await settle();
			expect(made.row()).to.deep.include({ status: 'pending' });
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.row()).to.deep.include({
				status: 'complete',
				preimage: made.preimage.toString('hex')
			});
			expect(made.payments()).to.have.length(1);
		});
	});

	describe('what the wallet says of its sending', () => {
		it("gives the most one payment can send as one peer's channels with a slot and a carrier hold together, with that peer and its first channel", () => {
			const made = world({
				channels: [
					{ local: 160n },
					{ local: 140n },
					{ local: 200n, peer: OTHER.toString('hex') }
				],
				amountMsat: 250_000n
			});
			const limit = (): Record<string, unknown> =>
				made.service.paymentLimits()[0] as unknown as Record<string, unknown>;
			expect(limit()).to.deep.include({ maxSend: 300n });
			expect(hexOf(limit().sendPeer)).to.equal(PEER);
			expect(hexOf(limit().sendChannelId)).to.equal(
				made.channels[0].info.channelId.toString('hex')
			);
			// A channel with no bitcoin left to carry a payment counts for nothing.
			(made.channels[1] as { spendableMsat?: bigint }).spendableMsat =
				CARRIER - 1n;
			expect(limit()).to.deep.include({ maxSend: 200n });
			expect(hexOf(limit().sendPeer)).to.equal(OTHER.toString('hex'));
			expect(hexOf(limit().sendChannelId)).to.equal(
				made.channels[2].info.channelId.toString('hex')
			);
		});
	});
});
