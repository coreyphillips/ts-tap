import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { lightning, rfq } from 'ts-tap';
import * as entry from '../src/lightning';
import type {
	AssetPaymentPart,
	AssetPayments
} from '../src/lightning-payments';
import {
	fakeChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	pricesOneChannel,
	quotingPeer,
	rejection,
	routesThrough,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type FakeQuoteAnswer,
	type FakeQuoteAnswering,
	type FakeRouteTerms,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
/** A second peer: the negation of the generator point. */
const OTHER = Buffer.from('03' + KEY.subarray(1).toString('hex'), 'hex');
const OTHER_PEER = OTHER.toString('hex');
const ROWS = 'tap/ln/tap/channel/v1/';
/** The payee behind the peer: its key is twice the generator point. */
const PAYEE_KEY = Buffer.from('00'.repeat(31) + '02', 'hex');
/** One unit a satoshi. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** 1,011,980 units a BTC: a primary's ask at a mid of 1,000,000 with a spread of 1%, raised for the payer's rounding. */
const ASK: rfq.FixedPoint = { coefficient: 1_011_980n, scale: 0 };
/** A unit worth 100 sat. */
const COARSE: rfq.FixedPoint = { coefficient: 1_000_000n, scale: 0 };
/** What a tapd v0.8.8 peer says when a request asks for more than one channel holds. */
const MIN_FILL: FakeQuoteAnswer = {
	reject: { code: 2, message: 'minimum fill not met' }
};
const { Feature, FeatureFlags } = native.features;

/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
const hexOf = (value: unknown): unknown =>
	Buffer.isBuffer(value) ? value.toString('hex') : value;

/** A part of a quote's row, as the store keeps it. */
interface QuotePartRow {
	channelId: string;
	valueMsat: string;
	quoteId?: string;
}
interface QuoteRow extends Record<string, unknown> {
	assetAmount: string;
	expiresAt: string;
	parts?: QuotePartRow[];
}
/** A part of a payment as its row keeps it. */
interface SentPartRow {
	channelId: string;
	htlcId: string;
	assetAmount: string;
	valueMsat: string;
	status: string;
}
interface SentRow extends Record<string, unknown> {
	parts?: SentPartRow[];
	planned?: number;
	stopped?: unknown;
}
type PaymentEvent = Extract<entry.AssetLightningEvent, { type: 'payment' }>;
interface Refusal {
	code?: string;
	message?: string;
	details?: Record<string, unknown>;
	cause?: unknown;
}

/** What one of the wallet's channels holds. */
interface ChannelTerms {
	/** The units on this wallet's side, of 300. */
	local: bigint;
	/** The channel's peer: this node's usual peer when left out. */
	peer?: string;
}

interface WorldOptions {
	channels: ChannelTerms[];
	amountMsat: bigint;
	/** The rate the peers price at: the ask when left out. */
	rate?: rfq.FixedPoint;
	/**
	 * How the peers answer. Left out, as a tapd v0.8.8 peer does, at `rate`;
	 * `'whole'`, a peer that prices any amount at `rate`, as a primary of this
	 * library prices a payment over the channels of its peer together; or an
	 * answer built on the tapd one.
	 */
	answer?: 'whole' | ((tapd: FakeQuoteAnswering) => FakeQuoteAnswering);
	/** Until when the peer holds a quote it gives, by the request and its place among those sent. */
	held?: (request: rfq.QuoteRequest, index: number) => bigint;
	route?: FakeRouteTerms;
}

interface World extends Started {
	channels: FakeChannel[];
	/** The quote requests the wallet sent, in the order sent. */
	asked: rfq.QuoteRequest[];
	/** The peer each request went to. */
	askedPeers: string[];
	/** What the peer answered each: `undefined` for an accept at `rate`. */
	answered: (FakeQuoteAnswer | undefined)[];
	invoice: string;
	preimage: Buffer;
	paymentHash: Buffer;
	/** The service's own payments object. */
	payer: AssetPayments;
	quote(): Promise<entry.AssetPaymentQuoteView>;
	pay(quoteId: Buffer, maxAssetAmount: bigint): Promise<entry.AssetPaymentView>;
	/** The wallet's row of the payment, as the store keeps it. */
	row(): SentRow | undefined;
	/** The wallet's row of a quote of the payment, as the store keeps it. */
	quoteRow(quoteId: Buffer): QuoteRow | undefined;
	/** The keys of every row of a quote of a payment. */
	quoteRows(): string[];
	/** The reservations under a quote of `peer`, as the wallet's book keeps them. */
	reservations(quoteId: Buffer, peer?: Buffer): string[][];
	payments(): PaymentEvent[];
}

/**
 * A wallet with asset channels to its peers, each holding `local` of 300
 * units on this side, whose peers answer quote requests as `answer` says
 * and whose node finds routes to a payee behind them on `route`'s terms, and
 * an invoice of that payee for `amountMsat` that offers basic_mpp and
 * carries a payment secret.
 */
const world = (options: WorldOptions): World => {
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
		(channel as { spendableMsat?: bigint }).spendableMsat = 90_000_000n;
		started.node.channels.push(channel);
		return channel;
	});
	const rate = options.rate ?? ASK;
	const tapd = pricesOneChannel(started, rate);
	const decide: FakeQuoteAnswering =
		options.answer === 'whole'
			? (): undefined => undefined
			: options.answer
				? options.answer(tapd)
				: tapd;
	const askedPeers: string[] = [];
	const answered: (FakeQuoteAnswer | undefined)[] = [];
	const asked: rfq.QuoteRequest[] = quotingPeer(
		started,
		() => rate,
		(request) =>
			options.held?.(request, asked.indexOf(request)) ?? request.expiry,
		(request, peer) => {
			askedPeers.push(peer);
			const answer = decide(request, peer);
			answered.push(answer);
			return answer;
		}
	);
	routesThrough(started, options.route);
	const preimage = Buffer.alloc(32, 0x5a);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	featureBits.setOptional(Feature.BASIC_MPP);
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat: options.amountMsat,
		timestamp: Number(started.clock.now),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 7),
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
		askedPeers,
		answered,
		invoice,
		preimage,
		paymentHash,
		payer: innards(started.service).payments as unknown as AssetPayments,
		quote: (): Promise<entry.AssetPaymentQuoteView> =>
			started.service.quotePayment({
				invoice,
				asset: { assetId: FUNDED_ASSET }
			}),
		pay: (
			quoteId: Buffer,
			maxAssetAmount: bigint
		): Promise<entry.AssetPaymentView> =>
			started.service.payInvoice({ quoteId, maxAssetAmount }),
		row: (): SentRow | undefined => {
			const raw = started.backend.rows.get(ROWS + 'sent/' + key);
			return raw === undefined ? undefined : JSON.parse(raw);
		},
		quoteRow: (quoteId: Buffer): QuoteRow | undefined => {
			const raw = started.backend.rows.get(
				ROWS + 'pay-quote/' + quoteId.toString('hex')
			);
			return raw === undefined ? undefined : JSON.parse(raw);
		},
		quoteRows: (): string[] =>
			[...started.backend.rows.keys()].filter((row) =>
				row.startsWith(ROWS + 'pay-quote/')
			),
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

/**
 * A payment worth more than either of two channels and less than both, the
 * case a tapd peer refuses to price whole: 50,001,000 msat, 506 units at the
 * ask, over channels that hold 300 and 290 units on this side.
 */
const pastOne = (more: Partial<WorldOptions> = {}): World =>
	world({
		channels: [{ local: 300n }, { local: 290n }],
		amountMsat: 50_001_000n,
		...more
	});

/** The circuit an HTLC this wallet offers leaves on, as a reservation names it. */
const offered = (channel: FakeChannel, htlcId: bigint): string =>
	`${channel.info.channelId.toString('hex')}:OFFERED:${htlcId}`;
const idOf = (channel: FakeChannel): string =>
	channel.info.channelId.toString('hex');
/** What the engine was asked to send in call `index`. */
const sent = (
	made: World,
	index: number
): {
	value: bigint;
	routed: bigint;
	total: bigint;
	channelId: string;
	expectedHtlcId: bigint;
	units: bigint;
	rfqId: string;
} => {
	const [route, , , , total, , , , options] = made.node.sends[index] as [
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
		channelId: options.assetPayment.channelId.toString('hex'),
		expectedHtlcId: options.assetPayment.expectedHtlcId,
		units: lightning.sumAssetBalances(htlc.balances),
		rfqId: htlc.rfqId!.toString('hex')
	};
};
/** Each send's channel, HTLC id, units and quote. */
const sends = (made: World): [string, bigint, bigint, string][] =>
	made.node.sends.map((_, index) => {
		const part = sent(made, index);
		return [part.channelId, part.expectedHtlcId, part.units, part.rfqId];
	});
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
const refusal = async (promise: Promise<unknown>): Promise<Refusal> => {
	try {
		await promise;
	} catch (error) {
		return error as Refusal;
	}
	return {};
};
/** The requests' amounts, in the order sent. */
const amounts = (made: World): bigint[] =>
	made.asked.map((request) => request.maxInAsset);
/** How many requests each peer was sent, in the order first asked. */
const askedOf = (made: World): [string, number][] =>
	[...new Set(made.askedPeers)].map((peer) => [
		peer,
		made.askedPeers.filter((asked) => asked === peer).length
	]);
/**
 * The send of every quote request to `peer` throws, as a connection that
 * closed does: the peer gives no answer. Returns the requests it was sent.
 */
const unanswered = (made: World, peer: string): rfq.QuoteRequest[] => {
	const lost: rfq.QuoteRequest[] = [];
	const send = made.node.sendRawCustomMessage as (
		to: string,
		type: number,
		payload: Buffer
	) => void;
	made.node.sendRawCustomMessage = (
		to: string,
		type: number,
		payload: Buffer
	): void => {
		if (to !== peer || type !== rfq.RFQ_REQUEST_TYPE)
			return send(to, type, payload);
		lost.push(rfq.decodeRequest(payload));
		throw new Error('the connection to the peer closed');
	};
	return lost;
};
/** The wallet's own view of `channel`, as its payments read it. */
const infoOf = (
	made: World,
	channel: FakeChannel
): ReturnType<AssetPayments['listChannels']>[number] =>
	made.payer
		.listChannels()
		.find((info) => info.channelId.equals(channel.info.channelId))!;
/** Leaves `channel` the bitcoin of one carrier: it takes one HTLC at a time. */
const oneCarrier = (made: World, channel: FakeChannel): void => {
	(channel as { spendableMsat?: bigint }).spendableMsat =
		made.payer.bitcoinSide(infoOf(made, channel)).carrierMsat;
};

/**
 * Payments in parts through a peer that prices a payment only up to what
 * the wallet's largest channel with it holds, as a tapd v0.8.8 peer does,
 * made for real: the service, the payments and the quote book are the
 * library's own, and the engine is the fake node, which sends each part over
 * the channel it is given, as the engine does for a host that sets
 * `sendInParts`.
 */
describe('a payment in parts through a peer that prices one channel a quote', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	describe('quotes a channel', () => {
		it("pays a payment worth more than either channel and less than both: refused the whole once a channel for its size, it asks one quote a channel for that channel's part, and sends each part under its own quote", async () => {
			// The second channel's quote is held 10 seconds less than asked.
			const made = pastOne({
				held: (request, index) =>
					index === 3 ? request.expiry - 10n : request.expiry
			});
			// The peer prices no more than the 300 units of the larger channel
			// are worth at the ask: 29,644,854 msat.
			const tapd = pricesOneChannel(made, ASK);
			const asking = (milliSatoshi: bigint): rfq.QuoteRequest => ({
				version: 1,
				id: Buffer.alloc(32, 0x71),
				transferType: rfq.TransferType.PayInvoice,
				expiry: made.clock.now + 60n,
				inAsset: { assetId: Buffer.alloc(32) },
				outAsset: { assetId: FUNDED_ASSET },
				maxInAsset: milliSatoshi,
				minOutAsset: milliSatoshi,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			});
			expect(tapd(asking(29_644_854n), PEER)).to.deep.equal({ rate: ASK });
			expect(tapd(asking(29_644_855n), PEER)).to.deep.equal(MIN_FILL);
			const quote = await made.quote();
			// One ask for the whole a channel, each refused for its size, then
			// one a channel for that channel's part, each within its units.
			expect(
				made.asked.map((request) => [
					request.transferType,
					request.maxInAsset,
					request.minOutAsset,
					request.executionPolicy,
					request.expiry
				])
			).to.deep.equal(
				[50_001_000n, 50_001_000n, 25_000_500n, 25_000_500n].map((msat) => [
					rfq.TransferType.PayInvoice,
					msat,
					msat,
					rfq.ExecutionPolicy.FillOrKill,
					made.clock.now + 60n
				])
			);
			expect(made.answered).to.deep.equal([
				MIN_FILL,
				MIN_FILL,
				{ rate: ASK },
				{ rate: ASK }
			]);
			made.channels.forEach((channel, index) =>
				expect(
					made.asked[2 + index].maxInAsset <=
						rfq.unitsToMilliSatoshi(
							{ coefficient: channel.info.localAssetBalance, scale: 0 },
							ASK
						)
				).to.equal(true)
			);
			expect(
				new Set(made.asked.map((request) => request.id.toString('hex'))).size
			).to.equal(4);
			const [first, second] = made.asked.slice(2).map((request) => request.id);
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 506n,
				milliSatoshi: 50_001_000n,
				feeMsat: 0n,
				assetRate: ASK,
				priced: true,
				expiresAt: made.clock.now + 50n
			});
			expect(hexOf(quote.quoteId)).to.equal(hexOf(first));
			expect(hexOf(quote.peer)).to.equal(PEER);
			expect(hexOf(quote.channelId)).to.equal(idOf(made.channels[0]));
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[first, second].map(hexOf)
			);
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				made.channels.map(idOf)
			);
			// The row: keyed by the first part's quote, until the earlier
			// expiry, naming the quote of the part that goes under another.
			expect(made.quoteRow(quote.quoteId)).to.deep.include({
				assetAmount: '506',
				expiresAt: (made.clock.now + 50n).toString()
			});
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal([
				{ channelId: idOf(made.channels[0]), valueMsat: '25000500' },
				{
					channelId: idOf(made.channels[1]),
					valueMsat: '25000500',
					quoteId: second.toString('hex')
				}
			]);
			expect(made.quoteRows()).to.have.length(1);
			const view = await made.pay(quote.quoteId, 506n);
			expect(view).to.deep.include({
				status: 'pending',
				assetAmount: 506n,
				attempt: 1,
				parts: 2,
				planned: 2
			});
			// Each part's records name its own quote, with the units one HTLC
			// of that quote carries: 25,000,500 msat come to 253.01 units.
			expect(made.node.sends).to.have.length(2);
			made.channels.forEach((channel, index) =>
				expect(sent(made, index)).to.deep.include({
					value: 25_000_500n,
					routed: 25_000_500n,
					total: 50_001_000n,
					channelId: idOf(channel),
					expectedHtlcId: 0n,
					units: 253n,
					rfqId: [first, second][index].toString('hex')
				})
			);
			expect(made.reservations(first)).to.deep.equal([
				[offered(made.channels[0], 0n), '253', '25000500', 'reserved']
			]);
			expect(made.reservations(second)).to.deep.equal([
				[offered(made.channels[1], 0n), '253', '25000500', 'reserved']
			]);
			expect(made.row()).to.deep.include({
				status: 'pending',
				assetAmount: '506',
				planned: 2
			});
			expect(
				made
					.row()!
					.parts!.map((part) => [
						part.channelId,
						part.htlcId,
						part.assetAmount,
						part.valueMsat,
						part.status
					])
			).to.deep.equal(
				made.channels.map((channel) => [
					idOf(channel),
					'0',
					'253',
					'25000500',
					'pending'
				])
			);
			// The first part that settles completes the payment, with one
			// event; the end of each HTLC goes by its own quote.
			made.node.endHtlc(made.channels[0], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			made.node.endHtlc(made.channels[1], 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.payments()).to.have.length(1);
			expect(made.payments()[0]).to.deep.include({
				status: 'complete',
				assetAmount: 506n,
				parts: 2
			});
			expect(made.reservations(first).map((held) => held[3])).to.deep.equal([
				'settled'
			]);
			expect(made.reservations(second).map((held) => held[3])).to.deep.equal([
				'settled'
			]);
			expect(made.errors).to.deep.equal([]);
		});

		it("gives a part alone under its quote and routing the quote's fill what one HTLC of the quote carries, rounded down, and each of two parts under one quote the fewest units worth what it routes", async () => {
			// No route carries more than 13,000,000 msat: three parts of
			// 12,000,000, two of them over the larger channel. The smaller
			// channel has the bitcoin of one carrier, so the parts cannot go
			// two a channel, and the three are kept as placed.
			const made = world({
				channels: [{ local: 300n }, { local: 290n }],
				amountMsat: 36_000_000n,
				route: { limitMsat: 13_000_000n }
			});
			oneCarrier(made, made.channels[1]);
			const quote = await made.quote();
			// No route carries the whole, so nothing was asked for it: the
			// split's one quote for its parts, refused for its size, then one a
			// channel, for the parts each channel carries.
			expect(amounts(made)).to.deep.equal([
				36_000_000n,
				24_000_000n,
				12_000_000n
			]);
			expect(made.answered[0]).to.deep.equal(MIN_FILL);
			const [, larger, smaller] = made.asked.map((request) => request.id);
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				[made.channels[0], made.channels[0], made.channels[1]].map(idOf)
			);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[larger, larger, smaller].map(hexOf)
			);
			// 12,000,000 msat come to 121.44 units at the ask: 121 are worth
			// 11,956,758 msat, 122 are worth 12,055,574.
			expect(quote).to.deep.include({
				parts: 3,
				assetAmount: 365n,
				milliSatoshi: 36_000_000n
			});
			await made.pay(quote.quoteId, 365n);
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 122n, larger.toString('hex')],
				[idOf(made.channels[0]), 1n, 122n, larger.toString('hex')],
				[idOf(made.channels[1]), 0n, 121n, smaller.toString('hex')]
			]);
			expect(made.reservations(larger)).to.deep.equal([
				[offered(made.channels[0], 0n), '122', '12000000', 'reserved'],
				[offered(made.channels[0], 1n), '122', '12000000', 'reserved']
			]);
			expect(made.reservations(smaller)).to.deep.equal([
				[offered(made.channels[1], 0n), '121', '12000000', 'reserved']
			]);
		});

		it("spreads the parts evenly over the channels when no rate is known and the route limit takes more parts than there are channels: three parts over two become four, two a channel, and each channel's quote is for its half", async () => {
			// No route carries more than 17,000,000 msat, so the payment of
			// 50,001,000 takes three parts at least. Two of three on the larger
			// channel would ask it for 33,334,000 msat, more than its 300 units
			// are worth at the ask (29,644,854), which the peer refuses for its
			// size. Two a channel ask each 25,000,500, which the peer prices.
			const made = pastOne({ route: { limitMsat: 17_000_000n } });
			const quote = await made.quote();
			// No route carries the whole, so nothing was asked for it: the
			// split's one quote for its parts, refused for its size, then one a
			// channel, each for its two parts.
			expect(amounts(made)).to.deep.equal([
				50_001_000n,
				25_000_500n,
				25_000_500n
			]);
			expect(made.answered).to.deep.equal([
				MIN_FILL,
				{ rate: ASK },
				{ rate: ASK }
			]);
			const [, larger, smaller] = made.asked.map((request) => request.id);
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				[
					made.channels[0],
					made.channels[0],
					made.channels[1],
					made.channels[1]
				].map(idOf)
			);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[larger, larger, smaller, smaller].map(hexOf)
			);
			// 12,500,250 msat come to 126.50 units at the ask: 127 a part.
			expect(quote).to.deep.include({
				parts: 4,
				assetAmount: 508n,
				milliSatoshi: 50_001_000n
			});
			expect(await made.pay(quote.quoteId, 508n)).to.deep.include({
				status: 'pending',
				parts: 4,
				planned: 4
			});
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 127n, larger.toString('hex')],
				[idOf(made.channels[0]), 1n, 127n, larger.toString('hex')],
				[idOf(made.channels[1]), 0n, 127n, smaller.toString('hex')],
				[idOf(made.channels[1]), 1n, 127n, smaller.toString('hex')]
			]);
			made.node.sends.forEach((_, index) =>
				expect(sent(made, index)).to.deep.include({
					value: 12_500_250n,
					routed: 12_500_250n
				})
			);
		});

		it('keeps the parts as placed when spreading them evenly would take more than 8: seven parts over three channels, three on the fullest, are not made nine', async () => {
			// 300, 290 and 280 units, and a payment worth 700 at one unit a
			// satoshi. No route carries more than 110,000 msat, so it takes
			// seven parts of 100,000; three a channel would be nine.
			const made = world({
				channels: [{ local: 300n }, { local: 290n }, { local: 280n }],
				amountMsat: 700_000n,
				rate: NOMINAL,
				route: { limitMsat: 110_000n }
			});
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([
				700_000n,
				300_000n,
				200_000n,
				200_000n
			]);
			expect(quote).to.deep.include({ parts: 7, assetAmount: 700n });
			const [, fullest, second, third] = made.asked.map(
				(request) => request.id
			);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[fullest, fullest, fullest, second, second, third, third].map(hexOf)
			);
			await made.pay(quote.quoteId, 700n);
			expect(made.node.sends).to.have.length(7);
		});

		it('keeps the parts as placed, and pays them, when spreading them evenly would leave a part with no route within its share of the fee limit: three parts whose shares cover a base fee of 100,000 msat are not made four whose shares would not', async () => {
			// No route carries more than 13,000,000 msat, and each charges a
			// base fee of 100,000. The fee limit of the 36,000,000 msat is
			// 361,000: a share of 120,333 for each of three parts of
			// 12,000,000, which covers the fee, and of 90,250 for each of four
			// of 9,000,000, which does not.
			const made = world({
				channels: [{ local: 300n }, { local: 290n }],
				amountMsat: 36_000_000n,
				route: { limitMsat: 13_000_000n, feeBaseMsat: 100_000n }
			});
			const quote = await made.quote();
			// The split's one quote for what its three parts carry, refused for
			// its size, then one a channel for what each channel's parts carry.
			expect(amounts(made)).to.deep.equal([
				36_300_000n,
				24_200_000n,
				12_100_000n
			]);
			expect(made.answered).to.deep.equal([
				MIN_FILL,
				{ rate: ASK },
				{ rate: ASK }
			]);
			const [, larger, smaller] = made.asked.map((request) => request.id);
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				[made.channels[0], made.channels[0], made.channels[1]].map(idOf)
			);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[larger, larger, smaller].map(hexOf)
			);
			// 12,100,000 msat come to 122.45 units at the ask.
			expect(quote).to.deep.include({
				parts: 3,
				assetAmount: 368n,
				milliSatoshi: 36_300_000n,
				feeMsat: 300_000n
			});
			await made.pay(quote.quoteId, 368n);
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 123n, larger.toString('hex')],
				[idOf(made.channels[0]), 1n, 123n, larger.toString('hex')],
				[idOf(made.channels[1]), 0n, 122n, smaller.toString('hex')]
			]);
		});

		it('places the parts again, once, at the dearest rate of the quotes a channel when a channel does not hold its part: the larger channel is asked once more, the smaller keeps its quote, and it is paid', async () => {
			// 240 and 60 units, and a payment worth 270, at one unit a satoshi.
			const made = world({
				channels: [{ local: 240n }, { local: 60n }],
				amountMsat: 270_000n,
				rate: NOMINAL
			});
			const quote = await made.quote();
			// The whole once a channel; with no rate known, even parts, of
			// which the smaller channel does not hold its 135 units; placed
			// again at the rate, the larger channel asked for what it now
			// carries, and no channel asked more than twice.
			expect(amounts(made)).to.deep.equal([
				270_000n,
				270_000n,
				135_000n,
				135_000n,
				210_000n
			]);
			expect(made.answered).to.deep.equal([
				MIN_FILL,
				MIN_FILL,
				{ rate: NOMINAL },
				{ rate: NOMINAL },
				{ rate: NOMINAL }
			]);
			const [, , lapsed, small, large] = made.asked.map(
				(request) => request.id
			);
			expect(hexOf(quote.quoteId)).to.equal(hexOf(large));
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[large, small].map(hexOf)
			);
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 270n,
				milliSatoshi: 270_000n
			});
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal([
				{ channelId: idOf(made.channels[0]), valueMsat: '210000' },
				{
					channelId: idOf(made.channels[1]),
					valueMsat: '60000',
					quoteId: small.toString('hex')
				}
			]);
			await made.pay(quote.quoteId, 270n);
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 210n, large.toString('hex')],
				[idOf(made.channels[1]), 0n, 60n, small.toString('hex')]
			]);
			expect(made.reservations(large)).to.deep.equal([
				[offered(made.channels[0], 0n), '210', '210000', 'reserved']
			]);
			expect(made.reservations(small)).to.deep.equal([
				[offered(made.channels[1], 0n), '60', '60000', 'reserved']
			]);
			// The larger channel's first quote lapses unspent.
			expect(made.reservations(lapsed)).to.deep.equal([]);
		});

		it("places the parts again at the dearest of the first round's rates where the quotes a channel differ, and gives the first part's rate, priced only when every quote is", async () => {
			// The smaller channel's first quote is at 1.1 units a satoshi, the
			// larger channel's quotes at one: placed again at 1.1, the smaller
			// channel's 60 units carry 54,545 msat, the larger the rest.
			const DEAR: rfq.FixedPoint = { coefficient: 110_000_000n, scale: 0 };
			let index = 0;
			const made = world({
				channels: [{ local: 240n }, { local: 60n }],
				amountMsat: 270_000n,
				rate: NOMINAL,
				answer:
					(tapd) =>
					(request, peer): FakeQuoteAnswer | undefined =>
						index++ === 3 ? { rate: DEAR } : tapd(request, peer)
			});
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([
				270_000n,
				270_000n,
				135_000n,
				135_000n,
				215_455n
			]);
			const [, , , small, large] = made.asked.map((request) => request.id);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[large, small].map(hexOf)
			);
			// 215 units for 215,455 msat at one unit a satoshi, and 60 for
			// 54,545 at 1.1, the fewest worth it.
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 275n,
				milliSatoshi: 270_000n,
				assetRate: NOMINAL,
				priced: false
			});
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal([
				{ channelId: idOf(made.channels[0]), valueMsat: '215455' },
				{
					channelId: idOf(made.channels[1]),
					valueMsat: '54545',
					quoteId: small.toString('hex')
				}
			]);
			await made.pay(quote.quoteId, 275n);
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 215n, large.toString('hex')],
				[idOf(made.channels[1]), 0n, 60n, small.toString('hex')]
			]);
		});

		it('spreads a payment worth more than two channels hold over three when no rate is known, one quote a channel, and pays it in three parts with no second placing', async () => {
			const made = world({
				channels: [{ local: 300n }, { local: 290n }, { local: 280n }],
				amountMsat: 630_000n,
				rate: NOMINAL
			});
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([
				630_000n,
				630_000n,
				630_000n,
				210_000n,
				210_000n,
				210_000n
			]);
			const quotes = made.asked.slice(3).map((request) => request.id);
			expect(quote).to.deep.include({ parts: 3, assetAmount: 630n });
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(quotes.map(hexOf));
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				made.channels.map(idOf)
			);
			await made.pay(quote.quoteId, 630n);
			expect(sends(made)).to.deep.equal(
				made.channels.map((channel, index) => [
					idOf(channel),
					0n,
					210n,
					quotes[index].toString('hex')
				])
			);
		});

		it('keeps the parts of the first placing when the second, in fewer parts at the dearest rate, has an ask refused, and pays them', async () => {
			// Three channels and a payment worth 450 units: three parts of 150
			// fit, and at the rate two parts of 225 would; the peer refuses
			// the first ask for 225.
			const made = world({
				channels: [{ local: 300n }, { local: 290n }, { local: 280n }],
				amountMsat: 450_000n,
				rate: NOMINAL,
				answer:
					(tapd) =>
					(request, peer): FakeQuoteAnswer | undefined =>
						request.maxInAsset === 225_000n
							? { reject: { code: 1, message: 'price oracle unavailable' } }
							: tapd(request, peer)
			});
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([
				450_000n,
				450_000n,
				450_000n,
				150_000n,
				150_000n,
				150_000n,
				225_000n
			]);
			const quotes = made.asked.slice(3, 6).map((request) => request.id);
			expect(quote).to.deep.include({ parts: 3, assetAmount: 450n });
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(quotes.map(hexOf));
			await made.pay(quote.quoteId, 450n);
			expect(sends(made)).to.deep.equal(
				made.channels.map((channel, index) => [
					idOf(channel),
					0n,
					150n,
					quotes[index].toString('hex')
				])
			);
		});

		it('keeps the first placing when an ask of the second is refused only while the quotes of the first have the 20 seconds left that a payment in parts starts with: otherwise ERR_BEIGNET_LN_QUOTE_EXPIRED, nothing sent', async () => {
			/**
			 * Three channels and a payment worth 450 units: three parts of 150
			 * fit, and at the rate two of 225 would. The peer takes `seconds`
			 * to answer each ask for 225, and refuses the second.
			 */
			const slow = (seconds: bigint): World => {
				let late = 0;
				const made: World = world({
					channels: [{ local: 300n }, { local: 290n }, { local: 280n }],
					amountMsat: 450_000n,
					rate: NOMINAL,
					answer:
						(tapd) =>
						(request, peer): FakeQuoteAnswer | undefined => {
							if (request.maxInAsset !== 225_000n) return tapd(request, peer);
							made.clock.now += seconds;
							return ++late === 2
								? { reject: { code: 1, message: 'price oracle unavailable' } }
								: tapd(request, peer);
						}
				});
				return made;
			};
			// 25 seconds an ask: the first placing's quotes, asked for a
			// minute, have 10 seconds left.
			const late = slow(25n);
			const refused = await refusal(late.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			expect(amounts(late)).to.deep.equal([
				450_000n,
				450_000n,
				450_000n,
				150_000n,
				150_000n,
				150_000n,
				225_000n,
				225_000n
			]);
			expect(late.node.sends).to.deep.equal([]);
			expect(late.quoteRows()).to.deep.equal([]);
			expect(late.row()).to.equal(undefined);
			// 20 seconds an ask: 20 seconds left, and the first placing is
			// kept and paid.
			const timely = slow(20n);
			const quote = await timely.quote();
			expect(quote.expiresAt - timely.clock.now).to.equal(20n);
			expect(quote).to.deep.include({ parts: 3, assetAmount: 450n });
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				timely.asked.slice(3, 6).map((request) => hexOf(request.id))
			);
			expect(await timely.pay(quote.quoteId, 450n)).to.deep.include({
				status: 'pending',
				parts: 3
			});
		});

		it('refuses with ERR_BEIGNET_LN_PAYMENT, nothing sent, a split in which a part under a quote of several parts would carry as many units as one HTLC of that quote', async () => {
			// A unit is worth 100 sat and each channel holds 4: the whole, 4.2
			// units' worth, is refused for its size. No route carries more
			// than 120,000 msat, so each channel takes two parts of 105,000
			// under a quote of 210,000: 2 units each, as many as one HTLC of
			// 210,000 carries, though one HTLC of the whole would carry 4.
			const made = world({
				channels: [{ local: 4n }, { local: 4n }],
				amountMsat: 420_000n,
				rate: COARSE,
				route: { limitMsat: 120_000n }
			});
			const refused = await refusal(made.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_PAYMENT');
			expect(amounts(made)).to.deep.equal([420_000n, 210_000n, 210_000n]);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.quoteRows()).to.deep.equal([]);
		});

		it('quotes a channel at a time only after a refusal for its size: a peer that refuses the whole with code 1 is passed over by the split as before, and one that refuses it with code 4 is split one quote a channel', async () => {
			/** The other peer refuses what its larger channel does not hold with `code`; this node's usual peer prices the whole. */
			const twoPeers = (code: number, message: string): World =>
				world({
					channels: [
						{ local: 200n, peer: OTHER_PEER },
						{ local: 160n },
						{ local: 150n, peer: OTHER_PEER },
						{ local: 140n }
					],
					amountMsat: 290_000n,
					rate: NOMINAL,
					answer:
						(tapd) =>
						(request, peer): FakeQuoteAnswer | undefined => {
							if (peer !== OTHER_PEER) return undefined;
							const answer = tapd(request, peer);
							return answer && 'reject' in answer
								? { reject: { code, message } }
								: answer;
						}
				});
			const passed = twoPeers(1, 'price oracle unavailable');
			const over = await passed.quote();
			expect(hexOf(over.peer)).to.equal(PEER);
			expect(over).to.deep.include({ parts: 2, assetAmount: 290n });
			expect(askedOf(passed)).to.deep.equal([
				[OTHER_PEER, 2],
				[PEER, 1]
			]);
			const split = twoPeers(4, 'fill-or-kill not viable');
			const quote = await split.quote();
			expect(hexOf(quote.peer)).to.equal(OTHER_PEER);
			expect(askedOf(split)).to.deep.equal([
				[OTHER_PEER, 4],
				[PEER, 1]
			]);
			expect(amounts(split)).to.deep.equal([
				290_000n,
				290_000n,
				290_000n,
				145_000n,
				145_000n
			]);
			expect(quote).to.deep.include({ parts: 2, assetAmount: 290n });
			expect(quote.channelIds.map(hexOf)).to.deep.equal(
				[split.channels[0], split.channels[2]].map(idOf)
			);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				split.asked.slice(3).map((request) => hexOf(request.id))
			);
			await split.pay(quote.quoteId, 290n);
			expect(sends(split)).to.deep.equal(
				[split.channels[0], split.channels[2]].map((channel, index) => [
					idOf(channel),
					0n,
					145n,
					split.asked[3 + index].id.toString('hex')
				])
			);
		});

		it('tries one HTLC over every channel of every peer before any split: a peer that refuses the whole for its size does not keep another peer from carrying it in one', async () => {
			const made = world({
				channels: [
					{ local: 300n, peer: OTHER_PEER },
					{ local: 290n, peer: OTHER_PEER },
					{ local: 280n }
				],
				amountMsat: 270_000n,
				rate: NOMINAL,
				answer:
					() =>
					(_request, peer): FakeQuoteAnswer | undefined =>
						peer === OTHER_PEER ? MIN_FILL : undefined
			});
			const quote = await made.quote();
			expect(askedOf(made)).to.deep.equal([
				[OTHER_PEER, 2],
				[PEER, 1]
			]);
			expect(made.answered).to.deep.equal([MIN_FILL, MIN_FILL, undefined]);
			expect(hexOf(quote.peer)).to.equal(PEER);
			expect(quote).to.deep.include({ parts: 1, assetAmount: 270n });
			expect(hexOf(quote.channelId)).to.equal(idOf(made.channels[2]));
		});

		it("splits a peer that gave a quote for the whole and then refused the split's own quote for its size one quote a channel, at the rate it gave, and puts no part under the quote of the whole", async () => {
			// A base fee of 1,000 msat a route: the parts carry 1,000 msat more
			// than the whole, so the split asks a quote of its own for them.
			let index = 0;
			const made = pastOne({
				route: { feeBaseMsat: 1_000n },
				answer: () => (): FakeQuoteAnswer | undefined =>
					index++ === 1 ? MIN_FILL : undefined
			});
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([
				50_002_000n,
				50_003_000n,
				25_001_500n,
				25_001_500n
			]);
			expect(made.answered).to.deep.equal([
				undefined,
				MIN_FILL,
				undefined,
				undefined
			]);
			const [whole, , first, second] = made.asked.map((request) => request.id);
			expect(quote.parts).to.equal(2);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[first, second].map(hexOf)
			);
			await made.pay(quote.quoteId, quote.assetAmount);
			expect(sends(made).map((part) => part[3])).to.deep.equal(
				[first, second].map(hexOf)
			);
			made.channels.forEach((_, part) =>
				expect(sent(made, part).routed).to.equal(
					made.asked[2 + part].maxInAsset
				)
			);
			// The quote of the whole lapses unspent.
			expect(made.reservations(whole)).to.deep.equal([]);
		});
	});

	describe('the quote', () => {
		it('names the quote of each part: for a payment in one quote, the quote of every part, with no part of its row naming one, and one for one HTLC', async () => {
			const made = world({
				channels: [{ local: 160n }, { local: 140n }],
				amountMsat: 250_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const quote = await made.quote();
			expect(made.asked).to.have.length(1);
			expect(quote.parts).to.equal(2);
			expect(quote.quoteIds.map(hexOf)).to.deep.equal(
				[quote.quoteId, quote.quoteId].map(hexOf)
			);
			expect(
				made.quoteRow(quote.quoteId)!.parts!.map((part) => part.quoteId)
			).to.deep.equal([undefined, undefined]);
			const priced = await made.payer.quotePayment({
				channelIds: made.channels.map((channel) => channel.info.channelId),
				invoice: made.invoice,
				asset: { assetId: FUNDED_ASSET }
			});
			expect(priced.parts.map((part) => hexOf(part.quoteId))).to.deep.equal(
				[priced.quoteId, priced.quoteId].map(hexOf)
			);
			const one = world({
				channels: [{ local: 300n }],
				amountMsat: 250_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const single = await one.quote();
			expect(single.parts).to.equal(1);
			expect(single.quoteIds.map(hexOf)).to.deep.equal([hexOf(single.quoteId)]);
			const alone = await one.payer.quotePayment({
				channelIds: [one.channels[0].info.channelId],
				invoice: one.invoice,
				asset: { assetId: FUNDED_ASSET }
			});
			expect(alone.parts.map((part) => hexOf(part.quoteId))).to.deep.equal([
				hexOf(alone.quoteId)
			]);
		});

		it("rejects with the peer's refusal of a quote a channel, ERR_BEIGNET_LN_NO_QUOTE with its code and message, with nothing sent, reserved or written", async () => {
			let channelQuotes = 0;
			const made = pastOne({
				answer:
					(tapd) =>
					(request, peer): FakeQuoteAnswer | undefined =>
						request.maxInAsset === 25_000_500n && ++channelQuotes === 2
							? { reject: { code: 4, message: 'fill-or-kill not viable' } }
							: tapd(request, peer)
			});
			const refused = await refusal(made.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect(refused.details).to.deep.include({
				peerCode: 4,
				peerMessage: 'fill-or-kill not viable'
			});
			expect(amounts(made)).to.deep.equal([
				50_001_000n,
				50_001_000n,
				25_000_500n,
				25_000_500n
			]);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.quoteRows()).to.deep.equal([]);
			expect(made.row()).to.equal(undefined);
			// The first channel's quote lapses with nothing reserved under it.
			expect(made.payer.quotes.get(KEY, made.asked[2].id)).to.deep.include({
				reservations: []
			});
		});

		it("rejects with the peer's refusal for its size, ERR_BEIGNET_LN_NO_QUOTE with its code and message and no partsNeeded, when no rate is known and the slots and the bitcoin of the peer's channels cannot take the parts", async () => {
			// One channel of 300 units with the bitcoin of one carrier, and a
			// payment worth 306: it takes one HTLC, which the peer refuses for
			// its size, and two parts could not take 306 units from 300.
			const made = world({
				channels: [{ local: 300n }],
				amountMsat: 306_000n,
				rate: NOMINAL
			});
			oneCarrier(made, made.channels[0]);
			expect(made.payer.sendableUnits(infoOf(made, made.channels[0]))).to.equal(
				300n
			);
			const refused = await refusal(made.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect(refused.details).to.deep.equal({
				peerCode: 2,
				peerMessage: 'minimum fill not met'
			});
			expect(amounts(made)).to.deep.equal([306_000n]);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.quoteRows()).to.deep.equal([]);
		});

		it('refuses with ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND and no partsNeeded when the quotes of the second placing, dearer than the first, come to more units than the channels hold, though the channels have the slots and the bitcoin for the parts', async () => {
			// 240, 60 and 240 units, and a payment worth 470 at one unit a
			// satoshi. The first placing, a third a channel, gives the 60-unit
			// channel 157 units; placed again at the rate, in two parts of
			// 235,000 msat, the peer prices each 3% dearer: 242 units, of 240.
			const DEARER: rfq.FixedPoint = { coefficient: 103_000_000n, scale: 0 };
			const made = world({
				channels: [{ local: 240n }, { local: 60n }, { local: 240n }],
				amountMsat: 470_000n,
				rate: NOMINAL,
				answer:
					(tapd) =>
					(request, peer): FakeQuoteAnswer | undefined =>
						request.maxInAsset === 235_000n
							? { rate: DEARER }
							: tapd(request, peer)
			});
			const refused = await refusal(made.quote());
			expect(amounts(made)).to.deep.equal([
				470_000n,
				470_000n,
				470_000n,
				156_667n,
				156_667n,
				156_666n,
				235_000n,
				235_000n
			]);
			expect(refused.code).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(refused.message).to.equal(
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: the quotes of the peer came to more units than its asset channels hold: ask for its price again'
			);
			expect(refused.details?.partsNeeded).to.equal(undefined);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.quoteRows()).to.deep.equal([]);
		});

		it("ends the split over a peer whose quote a channel is an accept short of fill-or-kill: ERR_BEIGNET_LN_NO_QUOTE with the session's refusal as its cause and no peer code, nothing sent", async () => {
			const made = world({
				channels: [{ local: 300n }, { local: 290n }],
				amountMsat: 500_000n,
				rate: NOMINAL,
				answer:
					(tapd) =>
					(request, peer): FakeQuoteAnswer | undefined =>
						request.maxInAsset === 250_000n
							? { rate: NOMINAL, fill: 249_000n }
							: tapd(request, peer)
			});
			const refused = await refusal(made.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect(refused.details?.peerCode).to.equal(undefined);
			expect((refused.cause as { code?: string }).code).to.match(/^ERR_RFQ_/);
			expect(amounts(made)).to.deep.equal([500_000n, 500_000n, 250_000n]);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.quoteRows()).to.deep.equal([]);
		});

		it('passes over a peer that gives no answer, as before: asked once for each of its channels and not again for the split, which goes over the next peer; alone, it is refused with that refusal, which keeps its cause', async () => {
			const alone = world({
				channels: [{ local: 300n }, { local: 290n }],
				amountMsat: 500_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const lost = unanswered(alone, PEER);
			const refused = await refusal(alone.quote());
			expect(refused.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect((refused.cause as Error).message).to.equal(
				'the connection to the peer closed'
			);
			expect(refused.details?.peerCode).to.equal(undefined);
			expect(lost).to.have.length(2);
			expect(alone.node.sends).to.deep.equal([]);
			const made = world({
				channels: [
					{ local: 300n, peer: OTHER_PEER },
					{ local: 290n, peer: OTHER_PEER },
					{ local: 280n },
					{ local: 270n }
				],
				amountMsat: 500_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const silent = unanswered(made, OTHER_PEER);
			const quote = await made.quote();
			expect(hexOf(quote.peer)).to.equal(PEER);
			expect(quote).to.deep.include({ parts: 2, assetAmount: 500n });
			expect(silent).to.have.length(2);
			expect(made.asked).to.have.length(1);
		});

		it('asks one quote for a split through a peer that prices the whole, as a primary of this library does, and sends every part under it, as before', async () => {
			const made = pastOne({ answer: 'whole' });
			const quote = await made.quote();
			expect(amounts(made)).to.deep.equal([50_001_000n]);
			expect(hexOf(quote.quoteId)).to.equal(hexOf(made.asked[0].id));
			expect(quote).to.deep.include({
				parts: 2,
				assetAmount: 508n,
				milliSatoshi: 50_001_000n
			});
			expect(made.quoteRow(quote.quoteId)!.parts).to.deep.equal(
				made.channels.map((channel) => ({
					channelId: idOf(channel),
					valueMsat: '25000500'
				}))
			);
			await made.pay(quote.quoteId, 508n);
			expect(sends(made)).to.deep.equal(
				made.channels.map((channel) => [
					idOf(channel),
					0n,
					254n,
					quote.quoteId.toString('hex')
				])
			);
			expect(made.reservations(quote.quoteId)).to.deep.equal(
				made.channels.map((channel) => [
					offered(channel, 0n),
					'254',
					'25000500',
					'reserved'
				])
			);
		});

		it("says a peer's refusal in the details of ERR_BEIGNET_LN_NO_QUOTE: its code, and its message decoded, without control characters, trimmed and cut to 200 code points; a timeout keeps its cause and has no code", async () => {
			/** The details of the refusal of a payment one HTLC carries, by a peer that rejects it with `code` and `message`. */
			const refusedWith = async (
				code: number,
				message: string
			): Promise<Record<string, unknown> | undefined> => {
				const made = world({
					channels: [{ local: 300n }],
					amountMsat: 100_000n,
					rate: NOMINAL,
					answer: () => (): FakeQuoteAnswer => ({ reject: { code, message } })
				});
				const refused = await refusal(made.quote());
				expect(made.asked).to.have.length(1);
				expect(refused.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
				return refused.details;
			};
			// Controls, the separators of lines and paragraphs, and the controls
			// and marks of direction.
			const controls =
				'\u0000\u0007\u001b\u001f\u007f\u0080\u0085\u009f‪‫‬‭‮⁦⁧⁨⁩' +
				'\u2028\u2029\u200e\u200f\u061c';
			expect(
				await refusedWith(
					1,
					`  ${controls}price\t${controls} oracle\u0000 unavailable\r\n${controls}  `
				)
			).to.deep.include({
				peerCode: 1,
				peerMessage: 'price oracle unavailable'
			});
			// 150 letters and 100 characters outside the basic plane, each two
			// UTF-16 units: the first 200 code points are kept.
			const face = String.fromCodePoint(0x1f600);
			const long = await refusedWith(
				5,
				'\u0001'.repeat(10) + 'x'.repeat(150) + '‮' + face.repeat(100)
			);
			expect(long).to.deep.include({ peerCode: 5 });
			const cut = long!.peerMessage as string;
			expect([...cut]).to.have.length(200);
			expect(cut).to.equal('x'.repeat(150) + face.repeat(50));
			// A peer that does not answer a quote asked to last a second.
			const quiet = world({
				channels: [{ local: 300n }],
				amountMsat: 100_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const waited: rfq.QuoteRequest[] = [];
			quiet.node.sendRawCustomMessage = (
				_peer: string,
				type: number,
				payload: Buffer
			): void => {
				if (type === rfq.RFQ_REQUEST_TYPE)
					waited.push(rfq.decodeRequest(payload));
			};
			const timedOut = await refusal(
				quiet.payer.quotePayment({
					channelIds: [quiet.channels[0].info.channelId],
					invoice: quiet.invoice,
					asset: { assetId: FUNDED_ASSET },
					quoteLifetimeSeconds: 1
				})
			);
			expect(timedOut.code).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect((timedOut.cause as { code?: string }).code).to.equal(
				'ERR_LIGHTNING_TIMEOUT'
			);
			expect(timedOut.details?.peerCode).to.equal(undefined);
			expect(waited).to.have.length(1);
		});
	});

	describe('the send', () => {
		it('starts a payment under quotes a channel only with at least 20 seconds left of the one that ends first: otherwise ERR_BEIGNET_LN_QUOTE_EXPIRED, nothing sent', async () => {
			// The second channel's quote is held 30 seconds, the first's 60.
			const held = (request: rfq.QuoteRequest, index: number): bigint =>
				index === 3 ? request.expiry - 30n : request.expiry;
			const made = pastOne({ held });
			const quote = await made.quote();
			expect(quote.expiresAt).to.equal(made.clock.now + 30n);
			// The first has 45 seconds left, the second 15.
			made.clock.now += 15n;
			expect(await rejection(made.pay(quote.quoteId, 506n))).to.equal(
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.row()).to.equal(undefined);
			for (const request of made.asked.slice(2))
				expect(made.reservations(request.id)).to.deep.equal([]);
			// With 20 seconds left of the second it goes.
			const again = pastOne({ held });
			const later = await again.quote();
			again.clock.now += 10n;
			expect(await again.pay(later.quoteId, 506n)).to.deep.include({
				status: 'pending',
				parts: 2
			});
		});

		it('refuses with ERR_BEIGNET_LN_PRICE_BOUND, nothing sent, a payment whose parts take more units under its quotes together than maxAssetAmount', async () => {
			const made = pastOne();
			const quote = await made.quote();
			expect(quote.assetAmount).to.equal(506n);
			expect(await rejection(made.pay(quote.quoteId, 505n))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.row()).to.equal(undefined);
			for (const quoteId of quote.quoteIds)
				expect(made.reservations(quoteId)).to.deep.equal([]);
			expect(await made.pay(quote.quoteId, 506n)).to.deep.include({
				status: 'pending',
				parts: 2
			});
		});

		it("stops at a later part refused at its add: the first part stays reserved under its quote, the refused part's reservation under its own is let go of, and payInvoice resolves pending", async () => {
			const made = pastOne();
			const quote = await made.quote();
			const [first, second] = quote.quoteIds;
			answerSend(made, 2, 'not-admitted');
			const view = await made.pay(quote.quoteId, 506n);
			expect(view).to.deep.include({ status: 'pending', parts: 1, planned: 2 });
			expect(made.node.sends).to.have.length(2);
			const row = made.row()!;
			expect(row).to.have.property('stopped');
			expect(row.parts!.map((part) => part.channelId)).to.deep.equal([
				idOf(made.channels[0])
			]);
			expect(made.reservations(first)).to.deep.equal([
				[offered(made.channels[0], 0n), '253', '25000500', 'reserved']
			]);
			expect(made.reservations(second)).to.deep.equal([]);
		});

		it('refuses with ERR_BEIGNET_LN_QUOTE_EXPIRED, nothing sent, a payment the quote of one of whose parts is spent or gone', async () => {
			for (const why of ['spent', 'gone'] as const) {
				const made = pastOne();
				const quote = await made.quote();
				const later = quote.quoteIds[1];
				const kept = `tap/ln/tap/quotes/${PEER}/${later.toString('hex')}`;
				expect(made.backend.rows.has(kept), why).to.equal(true);
				if (why === 'spent') made.payer.quotes.spend(KEY, later);
				else made.backend.rows.delete(kept);
				expect(await rejection(made.pay(quote.quoteId, 506n)), why).to.equal(
					'ERR_BEIGNET_LN_QUOTE_EXPIRED'
				);
				expect(made.node.sends, why).to.deep.equal([]);
				expect(made.row(), why).to.equal(undefined);
				expect(made.reservations(quote.quoteId), why).to.deep.equal([]);
			}
		});

		it('pays a row of a payment in parts whose parts name no quote, as a library before this one wrote it, under its one quote', async () => {
			const made = world({
				channels: [{ local: 160n }, { local: 140n }],
				amountMsat: 250_000n,
				rate: NOMINAL,
				answer: 'whole'
			});
			const quote = await made.quote();
			const key = ROWS + 'pay-quote/' + quote.quoteId.toString('hex');
			const row = JSON.parse(made.backend.rows.get(key)!) as QuoteRow;
			made.backend.rows.set(
				key,
				JSON.stringify({
					...row,
					parts: row.parts!.map(({ channelId, valueMsat }) => ({
						channelId,
						valueMsat
					}))
				})
			);
			const view = await made.pay(quote.quoteId, 250n);
			expect(view).to.deep.include({ status: 'pending', parts: 2, planned: 2 });
			expect(sends(made)).to.deep.equal(
				made.channels.map((channel) => [
					idOf(channel),
					0n,
					125n,
					quote.quoteId.toString('hex')
				])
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

		it('sends each part under the quote it names, checking each quote before the first part is sent: one spent refuses with ERR_BEIGNET_LN_QUOTE_EXPIRED, and one its parts carry more than refuses with ERR_BEIGNET_LN_PAYMENT, nothing sent', async () => {
			const made = pastOne();
			/** A quote of the peer to pay 25,000,500 msat at the ask, in the wallet's book. */
			const book = (seed: number): Buffer => {
				const id = Buffer.alloc(32, seed);
				const expiry = made.clock.now + 60n;
				const request: rfq.QuoteRequest = {
					version: 1,
					id,
					transferType: rfq.TransferType.PayInvoice,
					expiry,
					inAsset: { assetId: Buffer.alloc(32) },
					outAsset: { assetId: FUNDED_ASSET },
					maxInAsset: 25_000_500n,
					minOutAsset: 25_000_500n,
					executionPolicy: rfq.ExecutionPolicy.FillOrKill
				};
				made.payer.quotes.put(
					new rfq.QuoteSession(KEY, request, made.clock.now).receive(
						KEY,
						rfq.RFQ_ACCEPT_TYPE,
						rfq.encodeAccept({
							version: 1,
							id,
							expiry,
							signature: Buffer.alloc(64),
							inAssetRate: rfq.BTC_RATE,
							outAssetRate: ASK
						}),
						made.clock.now
					) as rfq.AcceptedQuote,
					'peer'
				);
				return id;
			};
			const [a, b, c] = [0x61, 0x62, 0x63].map(book);
			const [one, two] = made.channels.map((channel) => channel.info.channelId);
			const pay = (
				parts: AssetPaymentPart[]
			): ReturnType<AssetPayments['payInvoice']> =>
				made.payer.payInvoice({
					invoice: made.invoice,
					asset: { assetId: FUNDED_ASSET },
					channelId: one,
					parts,
					quoteId: a,
					maxAssetAmount: 506n
				});
			// Every part under the first quote, as a library before this one
			// sends a row of quotes a channel: more than it covers.
			expect(
				await rejection(
					pay([
						{ channelId: one, valueMsat: 25_000_500n },
						{ channelId: two, valueMsat: 25_000_500n }
					])
				)
			).to.equal('ERR_BEIGNET_LN_PAYMENT');
			made.payer.quotes.spend(KEY, b);
			expect(
				await rejection(
					pay([
						{ channelId: one, valueMsat: 25_000_500n, quoteId: a },
						{ channelId: two, valueMsat: 25_000_500n, quoteId: b }
					])
				)
			).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			expect(made.node.sends).to.deep.equal([]);
			expect(made.reservations(a)).to.deep.equal([]);
			const result = await pay([
				{ channelId: one, valueMsat: 25_000_500n, quoteId: a },
				{ channelId: two, valueMsat: 25_000_500n, quoteId: c }
			]);
			expect(hexOf(result.quoteId)).to.equal(hexOf(a));
			expect(result).to.deep.include({ assetAmount: 506n, sent: 2 });
			expect(sends(made)).to.deep.equal([
				[idOf(made.channels[0]), 0n, 253n, a.toString('hex')],
				[idOf(made.channels[1]), 0n, 253n, c.toString('hex')]
			]);
			expect(made.reservations(a)).to.deep.equal([
				[offered(made.channels[0], 0n), '253', '25000500', 'reserved']
			]);
			expect(made.reservations(c)).to.deep.equal([
				[offered(made.channels[1], 0n), '253', '25000500', 'reserved']
			]);
		});

		it('sends each part under quotes a channel within what a tapd peer allows under its own quote, over routes that charge a fee: what it asks the peer to carry within the quote, its units and one more worth what the peer forwards, and its units at least what it carries comes to', async () => {
			const made = pastOne({
				route: { feeBaseMsat: 1_000n, feeProportionalMillionths: 1_000n }
			});
			const quote = await made.quote();
			expect(quote.parts).to.equal(2);
			expect(new Set(quote.quoteIds.map(hexOf)).size).to.equal(2);
			await made.pay(quote.quoteId, quote.assetAmount);
			expect(made.node.sends).to.have.length(2);
			let units = 0n;
			made.channels.forEach((_, index) => {
				const part = sent(made, index);
				const request = made.asked.find(
					(asked) => asked.id.toString('hex') === part.rfqId
				)!;
				// The peer's checks: the units and one more cover what it
				// forwards, and what it carries under the quote is within it.
				expect(
					rfq.unitsToMilliSatoshi(
						{ coefficient: part.units + 1n, scale: 0 },
						ASK
					) >= part.value
				).to.equal(true);
				expect(part.routed <= request.maxInAsset).to.equal(true);
				// The wallet's own book: at least what the millisatoshis it
				// carries come to, rounded down.
				expect(
					part.units >=
						rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(part.routed, ASK), 0)
							.coefficient
				).to.equal(true);
				units += part.units;
			});
			expect(units).to.equal(quote.assetAmount);
		});
	});
});
