import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { createHash } from 'crypto';
import { mock } from 'node:test';
import { lightning, rfq } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningEvent,
	type AssetLightningHost,
	type AssetLightningHostOptions
} from '../src/lightning';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryForwardLegResolution,
	IAuxiliaryForwardRequest,
	IAuxiliaryHtlcResolved
} from '../src/lightning-engine';
import {
	AssetPayments,
	primaryNodePrice,
	type AssetForwardEnd,
	type AssetHtlcOutcome,
	type PrimaryAssetPrice,
	type PrimaryPricePolicy
} from '../src/lightning-payments';
import {
	codeOf,
	ENGINE_API,
	engineStatesItsOwnContract,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	innards,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type FakeHtlc,
	type FakeNode,
	type Started
} from './lightning-fakes';

/** Another peer: the negation of the generator point. */
const OTHER = Buffer.from('03' + KEY.subarray(1).toString('hex'), 'hex');

/** One asset unit for one satoshi, in units per BTC. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };

/**
 * A quote this node issued because `from` asked, as the rfq server keeps
 * it: to be paid `units` (`ReceivePayment`) or, for `sell`, to pay `msat`
 * with the asset (`PayInvoice`), at `rate`.
 */
const issued = (
	seed: number,
	options: {
		sell?: boolean;
		units?: bigint;
		msat?: bigint;
		rate?: rfq.FixedPoint;
		expiry?: bigint;
		from?: Buffer;
		now?: bigint;
	} = {}
): rfq.AcceptedQuote => {
	const id = Buffer.alloc(32, seed);
	const now = options.now ?? 1_000n;
	const expiry = options.expiry ?? now + 600n;
	const from = options.from ?? KEY;
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = { assetId: FUNDED_ASSET };
	const rate = options.rate ?? NOMINAL;
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: options.sell
			? rfq.TransferType.PayInvoice
			: rfq.TransferType.ReceivePayment,
		expiry,
		inAsset: options.sell ? bitcoin : asset,
		outAsset: options.sell ? asset : bitcoin,
		maxInAsset: options.sell
			? (options.msat ?? 25_000n)
			: (options.units ?? 25n),
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
	return new rfq.QuoteSession(from, request, now).receive(
		from,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry,
			signature: Buffer.alloc(64),
			inAssetRate: options.sell ? rfq.BTC_RATE : rate,
			outAssetRate: options.sell ? rate : rfq.BTC_RATE
		}),
		now
	) as rfq.AcceptedQuote;
};

describe('the quotes one peer may hold of a node', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());

	const payments = (limit?: number): AssetPayments =>
		new AssetPayments({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			chainParamsHrp: 'taprt',
			now: (): bigint => 1_000n,
			...(limit === undefined ? {} : { maxIssuedQuotesPerPeer: limit })
		});

	it('are as many as maxIssuedQuotesPerPeer says, and 8 without it', () => {
		const two = payments(2);
		two.quotes.put(issued(1), 'local');
		two.quotes.put(issued(2), 'local');
		expect(codeOf(() => two.quotes.put(issued(3), 'local'))).to.equal(
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		const eight = payments();
		for (let seed = 1; seed <= 8; seed++)
			eight.quotes.put(issued(seed), 'local');
		expect(codeOf(() => eight.quotes.put(issued(9), 'local'))).to.equal(
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		for (const bad of [0, 1.5, 65537])
			expect(
				codeOf(() => payments(bad)),
				String(bad)
			).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(
			codeOf(() =>
				createAssetLightningHost({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					maxIssuedQuotesPerPeer: 0
				})
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
	});
});

/** A request of the peer's: to be paid `units`, or to pay `msat` with the asset. */
const asking = (
	seed: number,
	options: {
		sell?: boolean;
		units?: bigint;
		msat?: bigint;
		expiry?: bigint;
		asset?: rfq.AssetSpecifier;
		id?: Buffer;
	} = {}
): rfq.QuoteRequest => {
	const bitcoin = { assetId: Buffer.alloc(32) };
	const asset = options.asset ?? { assetId: FUNDED_ASSET };
	return {
		version: 1,
		id: options.id ?? Buffer.alloc(32, seed),
		transferType: options.sell
			? rfq.TransferType.PayInvoice
			: rfq.TransferType.ReceivePayment,
		expiry: options.expiry ?? 1_000n + 3600n,
		inAsset: options.sell ? bitcoin : asset,
		outAsset: options.sell ? asset : bitcoin,
		maxInAsset: options.sell
			? (options.msat ?? 250_000_000n)
			: (options.units ?? 150n),
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
};

interface Primary extends Started {
	channel: FakeChannel;
	payments: AssetPayments;
	price: (
		request: rfq.QuoteRequest,
		peer?: Buffer
	) => lightning.AssetQuotePrice;
	/** Keeps a priced quote in the book, as the rfq server does once it is priced. */
	keep: (
		request: rfq.QuoteRequest,
		answer: lightning.AssetQuotePrice,
		peer?: Buffer
	) => lightning.StoredQuote;
}

/** The mid of the pricing tests: one unit a satoshi, at scale 3. */
const MID: rfq.FixedPoint = { coefficient: 100_000_000_000n, scale: 3 };

/**
 * A started node with an asset channel to the peer that holds `local`
 * units on the node's side and the rest of 300 on the peer's, priced as a
 * primary at the mid with a spread of 1%.
 */
const primary = (
	asset: Partial<PrimaryAssetPrice> = {},
	local = 200n
): Primary => {
	const started = startedService();
	const channel = fakeChannel(1, KEY.toString('hex'), 'NORMAL', local);
	started.node.channels.push(channel);
	const payments = innards(started.service)
		.payments as unknown as AssetPayments;
	const price = primaryNodePrice(payments, {
		assets: [
			{
				asset: { assetId: FUNDED_ASSET },
				rate: (): rfq.FixedPoint => MID,
				spreadPpm: 10_000,
				maxUnitsOut: 1_000n,
				maxUnitsIn: 1_000n,
				lifetimeSeconds: 600,
				...asset
			}
		],
		now: (): bigint => started.clock.now
	});
	const keep = (
		request: rfq.QuoteRequest,
		answer: lightning.AssetQuotePrice,
		peer: Buffer = KEY
	): lightning.StoredQuote => {
		const buy = request.transferType === rfq.TransferType.ReceivePayment;
		return payments.quotes.put(
			new rfq.QuoteSession(peer, request, started.clock.now).receive(
				peer,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept({
					version: 1,
					id: request.id,
					expiry: answer.expiry,
					signature: Buffer.alloc(64),
					inAssetRate: buy ? answer.assetRate : rfq.BTC_RATE,
					outAssetRate: buy ? rfq.BTC_RATE : answer.assetRate
				}),
				started.clock.now
			) as rfq.AcceptedQuote,
			'local'
		);
	};
	return {
		...started,
		channel,
		payments,
		price: (request, peer: Buffer = KEY): lightning.AssetQuotePrice =>
			price(peer, request) as lightning.AssetQuotePrice,
		keep
	};
};

/** A whole number of units, as a fixed-point amount. */
const whole = (amount: bigint): rfq.FixedPoint => ({
	coefficient: amount,
	scale: 0
});

describe('the price of a primary', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());

	it("pays out at the bid, with the largest carrier of the peer's asset channels in the face", () => {
		const node = primary();
		// A second channel with the peer, holding none of the asset on this
		// side, whose carrier is the larger: either may carry the forward.
		const other = fakeChannel(2, KEY.toString('hex'), 'NORMAL', 0n);
		other.info.dustLimitSatoshis = 600n;
		node.node.channels.push(other);
		const answer = node.price(asking(1, { units: 150n }));
		// The bid: the mid less 1%, rounded down.
		const bid = { coefficient: 99_000_000_000n, scale: 3 };
		const target = rfq.unitsToMilliSatoshi(whole(150n), bid) + 601_000n;
		const coefficient = (150n * 100_000_000_000n * 1_000n) / target;
		expect(answer.assetRate).to.deep.equal({ coefficient, scale: 3 });
		// The face covers the bid's value of the units and the carrier, and
		// a rate one step higher would not.
		const face = rfq.unitsToMilliSatoshi(whole(150n), answer.assetRate);
		expect(face >= target).to.equal(true);
		expect(
			rfq.unitsToMilliSatoshi(whole(150n), {
				coefficient: coefficient + 1n,
				scale: 3
			}) < target
		).to.equal(true);
		expect(face > 150_000n + 601_000n).to.equal(true);
		// The quote lives as long as the policy says, or as the request asks
		// when that is sooner.
		expect(answer.expiry).to.equal(1_600n);
		expect(
			node.price(asking(2, { units: 50n, expiry: 1_100n })).expiry
		).to.equal(1_100n);
	});

	it("takes in at the ask, with the payer's rounding folded into the rate", () => {
		// A dear unit: 1,000 a BTC, so one is worth 100,000 sat, far more
		// than a carrier. The payment is 250,000 sat.
		const node = primary({ rate: () => ({ coefficient: 1_000n, scale: 0 }) });
		const request = asking(1, { sell: true, msat: 250_000_000n });
		const answer = node.price(request);
		// The ask is 1,010 a BTC. At it, 2.525 units are worth the payment,
		// and a payer that rounds down would send 2.
		const ask = { coefficient: 1_010n, scale: 0 };
		expect(
			rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(250_000_000n, ask), 0)
				.coefficient
		).to.equal(2n);
		// So the rate is raised until the payer sends 3, which are worth the
		// payment at the ask.
		expect(answer.assetRate).to.deep.equal({ coefficient: 1_200n, scale: 0 });
		const sent = rfq.scaleFixedPoint(
			rfq.milliSatoshiToUnits(250_000_000n, answer.assetRate),
			0
		).coefficient;
		expect(sent).to.equal(3n);
		expect(rfq.unitsToMilliSatoshi(whole(sent), ask) >= 250_000_000n).to.equal(
			true
		);
		// What the book keeps reserves those units at the face.
		const kept = node.keep(request, answer);
		expect(
			lightning.quotePaymentUnits(
				rfq.decodeRequest(Buffer.from(kept.request, 'hex')),
				rfq.decodeAccept(Buffer.from(kept.accept, 'hex')),
				250_000_000n
			)
		).to.equal(3n);
	});

	it('refuses one unit, which a payer that rounds down would send none of, with a clear error', () => {
		const node = primary({
			rate: () => ({ coefficient: 100_000_000n, scale: 0 })
		});
		let refusal: unknown;
		try {
			node.price(asking(1, { units: 1n }));
		} catch (error) {
			refusal = error;
		}
		expect((refusal as { code?: string }).code).to.equal(
			'ERR_BEIGNET_LN_RATE_TOO_COARSE'
		);
		expect(String((refusal as Error).message)).to.contain('1 unit');
		// More units are priced.
		expect(
			node.price(asking(2, { units: 150n })).assetRate.coefficient > 0n
		).to.equal(true);
	});

	it('refuses an asset it has no price for, a peer without the units, and passes on a rate that throws', () => {
		const node = primary();
		expect(
			codeOf(() =>
				node.price(asking(1, { asset: { assetId: Buffer.alloc(32, 3) } }))
			)
		).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
		// The node's side holds 200.
		expect(codeOf(() => node.price(asking(2, { units: 201n })))).to.equal(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
		);
		// The peer's side holds 100, and paying 2,000,000 sat at about a
		// unit a satoshi takes some 2,020,000.
		expect(
			codeOf(() => node.price(asking(3, { sell: true, msat: 2_000_000_000n })))
		).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_INBOUND');
		// No channel with that peer at all.
		expect(codeOf(() => node.price(asking(4), OTHER))).to.equal(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
		);
		const broken = primary({
			rate: (): never => {
				throw new Error('the feed is down');
			}
		});
		expect(() => broken.price(asking(5))).to.throw('the feed is down');
	});

	it('counts the quotes it priced and the book does not hold yet, so requests that pass one by one do not all pass together', () => {
		const node = primary({ maxUnitsOut: 200n }, 300n);
		const first = asking(1, { units: 120n });
		const answer = node.price(first);
		// The rfq server has not stored the first yet.
		expect(codeOf(() => node.price(asking(2, { units: 120n })))).to.equal(
			'ERR_BEIGNET_LN_PRICE_BOUND'
		);
		// Once it is in the book it is counted from there, and once only.
		node.keep(first, answer);
		expect(codeOf(() => node.price(asking(3, { units: 81n })))).to.equal(
			'ERR_BEIGNET_LN_PRICE_BOUND'
		);
		node.price(asking(4, { units: 80n }));
		// A quote whose time is over commits the node to nothing.
		node.clock.now = 1_600n;
		expect(
			node.price(asking(5, { units: 120n, expiry: 5_000n })).expiry
		).to.equal(2_200n);
	});

	it('counts a quote past its expiry while it holds a reservation still reserved', () => {
		const node = primary({ maxUnitsOut: 200n }, 300n);
		const first = asking(1, { units: 120n });
		const answer = node.price(first);
		node.keep(first, answer);
		const face = rfq.unitsToMilliSatoshi(whole(120n), answer.assetRate);
		node.payments.quotes.reserve(KEY, first.id, {
			circuit: `forward:${'11'.repeat(32)}:0`,
			paymentHash: '22'.repeat(32),
			assetAmount: '120',
			milliSatoshi: face.toString()
		});
		node.clock.now = 1_700n;
		const later = (seed: number): rfq.QuoteRequest =>
			asking(seed, { units: 120n, expiry: 5_000n });
		expect(codeOf(() => node.price(later(2)))).to.equal(
			'ERR_BEIGNET_LN_PRICE_BOUND'
		);
		node.payments.quotes.releaseUnadmitted(
			KEY,
			first.id,
			`forward:${'11'.repeat(32)}:0`,
			'22'.repeat(32)
		);
		expect(node.price(later(3)).expiry).to.equal(2_300n);
	});

	it('limits each peer by what its channels hold, and bounds what it takes in', () => {
		const node = primary({ maxUnitsIn: 3n, rate: () => MID }, 100n);
		const first = asking(1, { units: 70n });
		node.keep(first, node.price(first));
		// The channel holds 40 more, but 70 of its 100 are promised already.
		expect(codeOf(() => node.price(asking(2, { units: 40n })))).to.equal(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
		);
		node.price(asking(3, { units: 30n }));
		// Paying 2,970 msat takes 3 units at the ask, which is the bound.
		node.price(asking(4, { sell: true, msat: 2_970n }));
		expect(
			codeOf(() => node.price(asking(5, { sell: true, msat: 1_000n })))
		).to.equal('ERR_BEIGNET_LN_PRICE_BOUND');
	});

	it("refuses a quote ID whose alias is already another quote's, in the book or being priced", () => {
		const node = primary();
		// A quote of another peer's, whose ID ends as the request's does.
		node.payments.quotes.put(issued(9, { from: OTHER }), 'local');
		const alias = Buffer.alloc(32, 9);
		alias.fill(1, 0, 24);
		expect(codeOf(() => node.price(asking(0, { id: alias })))).to.equal(
			'ERR_LIGHTNING_QUOTE_CONFLICT'
		);
		node.price(asking(10));
		const again = Buffer.alloc(32, 10);
		again.fill(2, 0, 24);
		expect(codeOf(() => node.price(asking(0, { id: again })))).to.equal(
			'ERR_LIGHTNING_QUOTE_CONFLICT'
		);
	});

	it("prices a quote to pay whose units the peer's asset channels hold on its side only together", () => {
		// Each channel holds 100 units on the peer's side.
		const node = primary({}, 200n);
		node.node.channels.push(
			fakeChannel(2, KEY.toString('hex'), 'NORMAL', 200n)
		);
		// Paying 150,000 msat takes 152 units at the ask: more than either
		// channel holds on the peer's side, less than both.
		const answer = node.price(asking(1, { sell: true, msat: 150_000n }));
		expect(
			rfq.scaleFixedPoint(
				rfq.milliSatoshiToUnits(150_000n, answer.assetRate),
				0
			).coefficient
		).to.equal(152n);
		// More than both hold is refused.
		expect(
			codeOf(() => node.price(asking(2, { sell: true, msat: 210_000n })))
		).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_INBOUND');
	});

	it('counts a quote to pay at the units its parts reserved where they pass what its fill comes to, against maxUnitsIn', () => {
		const node = primary({ maxUnitsIn: 160n }, 100n);
		// Paying 150,000 msat takes 152 units at the ask.
		const first = asking(1, { sell: true, msat: 150_000n });
		const answer = node.price(first);
		node.keep(first, answer);
		const rate = answer.assetRate;
		const units = (msat: bigint): bigint =>
			rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(msat, rate), 0).coefficient;
		expect(units(150_000n)).to.equal(152n);
		// Three parts of 50,000 msat, each with the 51 units a payer that
		// pays in parts sends where 50,000 msat come to 50: 153 in all.
		expect(units(50_000n)).to.equal(50n);
		expect(
			rfq.unitsToMilliSatoshi(whole(50n), rate) < 50_000n &&
				rfq.unitsToMilliSatoshi(whole(51n), rate) >= 50_000n
		).to.equal(true);
		for (const n of [1, 2, 3])
			node.payments.quotes.reserve(KEY, first.id, {
				circuit: `${'31'.repeat(32)}:RECEIVED:${n}`,
				paymentHash: '22'.repeat(32),
				assetAmount: '51',
				milliSatoshi: '50000'
			});
		// 8 more units pass the bound of 160 counted at 153, 7 do not.
		expect(
			codeOf(() => node.price(asking(2, { sell: true, msat: 7_000n })))
		).to.equal('ERR_BEIGNET_LN_PRICE_BOUND');
		expect(
			node.price(asking(3, { sell: true, msat: 6_000n })).assetRate
				.coefficient > 0n
		).to.equal(true);
	});

	it('refuses a policy it cannot price by', () => {
		const node = primary();
		const good: PrimaryAssetPrice = {
			asset: { assetId: FUNDED_ASSET },
			rate: (): rfq.FixedPoint => MID,
			spreadPpm: 0,
			maxUnitsOut: 0n,
			maxUnitsIn: 0n
		};
		for (const [why, assets] of [
			['missing assets', undefined],
			['a short asset ID', [{ ...good, asset: { assetId: Buffer.alloc(31) } }]],
			['no rate', [{ ...good, rate: undefined }]],
			['a spread of 100%', [{ ...good, spreadPpm: 1_000_000 }]],
			['a negative bound', [{ ...good, maxUnitsIn: -1n }]],
			['a lifetime over an hour', [{ ...good, lifetimeSeconds: 3601 }]],
			['one asset twice', [good, good]]
		] as const)
			expect(
				codeOf(() =>
					primaryNodePrice(node.payments, {
						assets: assets as unknown as PrimaryAssetPrice[]
					})
				),
				why
			).to.equal('ERR_BEIGNET_LN_INVALID');
	});
});

const { RECEIVED } = native.channel.HtlcDirection;
const HASH = createHash('sha256').update(Buffer.alloc(32, 0x77)).digest();
/** The channel a bitcoin HTLC comes in on, with a third node. */
const IN = Buffer.alloc(32, 0x31);
/** The quote B was given to be paid 150 units, at one unit a satoshi. */
const OUT_ID = Buffer.alloc(32, 0x51);
/** The quote A was given to pay 50,000 msat with 50 units. */
const PAY_ID = Buffer.alloc(32, 0x52);
const alias = (id: Buffer): Buffer => {
	const scid = Buffer.alloc(8);
	scid.writeBigUInt64BE(rfq.quoteIdToScid(id));
	return scid;
};
const carrying = (
	amount: bigint,
	rfqId = PAY_ID,
	assetId = FUNDED_ASSET
): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({
		balances: [{ assetId, amount }],
		rfqId
	}) as Map<bigint, Buffer>;

interface Forwarder {
	backend: ReturnType<typeof fakeBackend>;
	payments: AssetPayments;
	node: FakeNode;
	clock: { now: bigint };
	/**
	 * Whether a primary is started, and the price policy of the started
	 * primary that the payments object reads: none unless a test gives one.
	 */
	switch: { forwarding: boolean; policy?: PrimaryPricePolicy };
	ends: AssetForwardEnd[];
	/** The end of each asset HTLC, as the payments object says it. */
	htlcs: AssetHtlcOutcome[];
	errors: unknown[];
	/** P's channel with B, which holds 200 units on P's side. */
	out: FakeChannel;
	/** A's channel with P, which holds 100 units on A's side. */
	into: FakeChannel;
	/** A forward of a bitcoin HTLC that came in on IN, to B's quote. */
	btcIn: (more?: Partial<IAuxiliaryForwardRequest>) => IAuxiliaryForwardRequest;
	/** A forward of A's asset HTLC under its quote, out over an ordinary channel. */
	assetIn: (
		units?: bigint,
		more?: Partial<IAuxiliaryForwardRequest['incoming']>,
		request?: Partial<IAuxiliaryForwardRequest>
	) => IAuxiliaryForwardRequest;
	reservations: (id: Buffer, peer?: Buffer) => lightning.QuoteReservation[];
}

const made: AssetPayments[] = [];
/**
 * A primary P between wallet B (KEY) and wallet A (OTHER), with B's quote to
 * be paid and A's quote to pay in its book, and its hooks called directly.
 */
const forwarder = (): Forwarder => {
	const backend = fakeBackend();
	const clock = { now: 1_000n };
	const toggle: Forwarder['switch'] = { forwarding: true };
	const ends: AssetForwardEnd[] = [];
	const htlcs: AssetHtlcOutcome[] = [];
	const errors: unknown[] = [];
	const payments = new AssetPayments({
		store: lightningStore(backend, 'tap/ln/'),
		chainParamsHrp: 'taprt',
		now: (): bigint => clock.now,
		forwarding: (): boolean => toggle.forwarding,
		primaryPolicy: (): PrimaryPricePolicy | undefined => toggle.policy,
		onForward: (end): number => ends.push(end),
		onHtlc: (outcome): number => htlcs.push(outcome),
		onError: (error): number => errors.push(error)
	});
	made.push(payments);
	const node = fakeNode(
		[
			{ pubkey: KEY.toString('hex'), remoteInit: {} },
			{ pubkey: OTHER.toString('hex'), remoteInit: {} }
		],
		() => clock.now
	);
	node.hooks = payments.hooks as IAuxiliaryChannelConfig;
	const out = fakeChannel(1, KEY.toString('hex'), 'NORMAL', 200n);
	const into = fakeChannel(2, OTHER.toString('hex'), 'NORMAL', 200n);
	node.channels.push(out, into);
	payments.bind(node);
	payments.quotes.put(issued(0x51, { units: 150n }), 'local');
	payments.quotes.put(
		issued(0x52, { sell: true, msat: 50_000n, from: OTHER }),
		'local'
	);
	return {
		backend,
		payments,
		node,
		clock,
		switch: toggle,
		ends,
		htlcs,
		errors,
		out,
		into,
		btcIn: (more = {}): IAuxiliaryForwardRequest => ({
			paymentHash: HASH,
			incoming: {
				channelId: IN,
				peerPubkey: OTHER.toString('hex'),
				htlcId: 5n,
				wireAmountMsat: 151_000n,
				cltvExpiry: 600,
				customRecords: new Map(),
				auxiliaryChannel: false
			},
			shortChannelId: alias(OUT_ID),
			amountToForwardMsat: 150_000n,
			outgoingCltvExpiry: 500,
			...more
		}),
		assetIn: (
			units = 50n,
			more = {},
			request = {}
		): IAuxiliaryForwardRequest => ({
			paymentHash: HASH,
			incoming: {
				channelId: into.info.channelId,
				peerPubkey: OTHER.toString('hex'),
				htlcId: 7n,
				wireAmountMsat: 354_000n,
				cltvExpiry: 600,
				auxiliaryAmount: units,
				customRecords: carrying(units),
				auxiliaryChannel: true,
				...more
			},
			shortChannelId: Buffer.alloc(8, 0x61),
			amountToForwardMsat: 49_000n,
			outgoingCltvExpiry: 500,
			outgoing: {
				channelId: Buffer.alloc(32, 0x41),
				peerPubkey: KEY.toString('hex'),
				auxiliaryChannel: false
			},
			...request
		}),
		reservations: (id, peer = id.equals(PAY_ID) ? OTHER : KEY) =>
			payments.quotes.get(peer, id)?.reservations ?? []
	};
};
const ended = (
	leg: 'incoming' | 'outgoing',
	outcome: IAuxiliaryForwardLegResolution['outcome'],
	more: Partial<IAuxiliaryForwardLegResolution> = {}
): IAuxiliaryForwardLegResolution => ({
	paymentHash: HASH,
	incomingChannelId: IN,
	incomingHtlcId: 5n,
	leg,
	outcome,
	onChain: false,
	customRecords: new Map(),
	...more
});
const refusal = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		return `${(error as { code?: string }).code}: ${(error as Error).message}`;
	}
	return 'answered';
};
const B_HTLC = {
	customRecords: carrying(150n, OUT_ID),
	wireAmountMsat: 355_000n
};

describe('a forward with an asset leg', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => {
		for (const payments of made.splice(0)) payments.close();
	});

	it('answers bitcoin in and asset out with the channel and the HTLC, and reserves the quote at its face under the incoming HTLC', () => {
		const p = forwarder();
		const answer = p.payments.prepareForward(p.btcIn())!;
		expect(Object.keys(answer).sort()).to.deep.equal([
			'outgoingChannel',
			'outgoingHtlc'
		]);
		expect(answer).to.deep.equal({
			outgoingChannel: {
				channelId: p.out.info.channelId,
				peerPubkey: KEY.toString('hex')
			},
			outgoingHtlc: B_HTLC
		});
		expect(p.reservations(OUT_ID)).to.deep.equal([
			{
				circuit: `forward:${IN.toString('hex')}:5`,
				paymentHash: HASH.toString('hex'),
				assetAmount: '150',
				milliSatoshi: '150000',
				amount: '150',
				state: 'reserved'
			}
		]);
	});

	it('F1: reads an incoming leg that names no kind but came in over a channel the engine answers a profile info for as one over no asset channel, and reserves nothing', () => {
		const p = forwarder();
		const node = p.node as unknown as {
			getAuxiliaryChannelInfo(id: Buffer): unknown;
		};
		const read = node.getAuxiliaryChannelInfo.bind(node);
		// The overlay's reader of the incoming channel is a defence: the
		// engine names the kind of every profile HTLC, which is refused first.
		node.getAuxiliaryChannelInfo = (id: Buffer): unknown =>
			id.equals(p.into.info.channelId)
				? { ...p.into.info, kind: 'profile', channelData: Buffer.alloc(0) }
				: read(id);
		expect(refusal(() => p.payments.prepareForward(p.assetIn()))).to.equal(
			'ERR_BEIGNET_LN_PAYMENT: ERR_BEIGNET_LN_PAYMENT: the incoming HTLC came in on no asset channel'
		);
		expect(p.reservations(PAY_ID)).to.deep.equal([]);
	});

	it('answers asset in and bitcoin out with what the incoming HTLC is worth, reserved on its own circuit', () => {
		const p = forwarder();
		const answer = p.payments.prepareForward(p.assetIn())!;
		expect(answer).to.deep.equal({ incomingValueMsat: 50_000n });
		expect(Object.keys(answer)).to.deep.equal(['incomingValueMsat']);
		expect(
			p.reservations(PAY_ID).map((r) => [r.circuit, r.assetAmount, r.state])
		).to.deep.equal([
			[`${p.into.info.channelId.toString('hex')}:RECEIVED:7`, '50', 'reserved']
		]);
	});

	it('answers asset in and asset out with both, each asset priced by its own quote', () => {
		const p = forwarder();
		const { outgoing: _named, ...request } = p.assetIn(
			50n,
			{},
			{
				shortChannelId: alias(OUT_ID),
				amountToForwardMsat: 150_000n
			}
		);
		const answer = p.payments.prepareForward(request)!;
		expect(Object.keys(answer).sort()).to.deep.equal([
			'incomingValueMsat',
			'outgoingChannel',
			'outgoingHtlc'
		]);
		expect(answer.incomingValueMsat).to.equal(50_000n);
		expect(answer.outgoingHtlc).to.deep.equal(B_HTLC);
		expect(p.reservations(PAY_ID)).to.have.length(1);
		expect(p.reservations(OUT_ID)[0].circuit).to.equal(
			`forward:${p.into.info.channelId.toString('hex')}:7`
		);
	});

	it('answers undefined for a short channel id that is no quote of its own on bitcoin in, and refuses one on asset in', () => {
		const p = forwarder();
		expect(
			p.payments.prepareForward(
				p.btcIn({ shortChannelId: Buffer.alloc(8, 0x62) })
			)
		).to.equal(undefined);
		// A quote another node gave this one is not this node's to forward on.
		p.payments.quotes.put(issued(0x53, { from: OTHER }), 'peer');
		expect(
			p.payments.prepareForward(
				p.btcIn({ shortChannelId: alias(Buffer.alloc(32, 0x53)) })
			)
		).to.equal(undefined);
		// Bitcoin in over an ordinary channel the onion names is no asset forward.
		expect(
			p.payments.prepareForward(
				p.btcIn({
					outgoing: {
						channelId: Buffer.alloc(32, 0x41),
						peerPubkey: KEY.toString('hex'),
						auxiliaryChannel: false
					}
				})
			)
		).to.equal(undefined);
		const { outgoing: _named, ...unknown } = p.assetIn();
		expect(refusal(() => p.payments.prepareForward(unknown))).to.contain(
			'no quote of this node'
		);
		expect(p.reservations(PAY_ID)).to.deep.equal([]);
	});

	it('refuses a forward that does not match its quote', () => {
		const named = {
			outgoing: {
				channelId: Buffer.alloc(32, 1),
				peerPubkey: KEY.toString('hex'),
				auxiliaryChannel: true
			}
		};
		const cases: [
			string,
			(p: Forwarder) => IAuxiliaryForwardRequest,
			string
		][] = [
			[
				'a named asset channel, bitcoin in',
				(p): IAuxiliaryForwardRequest => p.btcIn(named),
				'names'
			],
			[
				'a named asset channel, asset in',
				(p): IAuxiliaryForwardRequest => p.assetIn(50n, {}, named),
				'names'
			],
			[
				// 49 units are worth 49,000 msat at the quote's rate.
				'too few units for what the forward asks',
				(p): IAuxiliaryForwardRequest =>
					p.assetIn(49n, {}, { amountToForwardMsat: 49_001n }),
				'ERR_'
			],
			[
				// Valued at no more than the quote's face of 50,000 msat.
				'more units than the quote takes, forwarding more than its face',
				(p): IAuxiliaryForwardRequest =>
					p.assetIn(51n, {}, { amountToForwardMsat: 50_001n }),
				'ERR_'
			],
			[
				'units the records do not name',
				(p): IAuxiliaryForwardRequest =>
					p.assetIn(50n, { auxiliaryAmount: 51n }),
				'records'
			],
			[
				'an asset the channel was not funded with',
				(p): IAuxiliaryForwardRequest =>
					p.assetIn(50n, {
						customRecords: carrying(50n, PAY_ID, Buffer.alloc(32, 3))
					}),
				'not funded'
			],
			[
				"another node's quote, asset in",
				(p): IAuxiliaryForwardRequest => {
					p.payments.quotes.put(
						issued(0x54, { sell: true, msat: 50_000n, from: OTHER }),
						'peer'
					);
					return p.assetIn(50n, {
						customRecords: carrying(50n, Buffer.alloc(32, 0x54))
					});
				},
				'no quote this node gave'
			],
			[
				'a quote to be paid as the incoming quote',
				(p): IAuxiliaryForwardRequest => {
					p.payments.quotes.put(issued(0x55, { from: OTHER }), 'local');
					return p.assetIn(50n, {
						customRecords: carrying(50n, Buffer.alloc(32, 0x55))
					});
				},
				'not one to pay'
			],
			[
				'a quote to pay as the outgoing one',
				(p): IAuxiliaryForwardRequest =>
					p.btcIn({ shortChannelId: alias(PAY_ID) }),
				'not one to be paid'
			],
			[
				'an expired quote',
				(p): IAuxiliaryForwardRequest => {
					p.clock.now = 1_600n;
					return p.btcIn();
				},
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			],
			[
				'a spent quote',
				(p): IAuxiliaryForwardRequest => {
					p.payments.quotes.spend(KEY, OUT_ID);
					return p.btcIn();
				},
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			],
			[
				'a spent quote, asset in',
				(p): IAuxiliaryForwardRequest => {
					p.payments.quotes.spend(OTHER, PAY_ID);
					return p.assetIn();
				},
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			],
			[
				'a channel that holds too few units',
				(p): IAuxiliaryForwardRequest => {
					p.out.info.localAssetBalance = 149n;
					return p.btcIn();
				},
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
			]
		];
		for (const [why, request, said] of cases) {
			const p = forwarder();
			expect(
				refusal(() => p.payments.prepareForward(request(p))),
				why
			).to.contain(said);
			expect(p.reservations(OUT_ID), why).to.deep.equal([]);
			expect(p.reservations(PAY_ID), why).to.deep.equal([]);
		}
	});

	it('takes no new forward before a primary is started, and answers a second ask from the reservations, also before start and past expiry', () => {
		const p = forwarder();
		p.switch.forwarding = false;
		expect(refusal(() => p.payments.prepareForward(p.btcIn()))).to.contain(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		// Not this node's: said so whether or not a primary is started.
		expect(
			p.payments.prepareForward(
				p.btcIn({ shortChannelId: Buffer.alloc(8, 0x62) })
			)
		).to.equal(undefined);
		p.switch.forwarding = true;
		const { outgoing: _named, ...both } = p.assetIn(
			50n,
			{},
			{
				shortChannelId: alias(OUT_ID),
				amountToForwardMsat: 150_000n
			}
		);
		const first = p.payments.prepareForward(both);
		// The node stopped before it kept the answer, and asks again after
		// the quotes expired, with no primary started.
		p.switch.forwarding = false;
		p.clock.now = 1_700n;
		expect(p.payments.prepareForward(both)).to.deep.equal(first);
		expect(p.reservations(OUT_ID)).to.have.length(1);
		expect(p.reservations(PAY_ID)).to.have.length(1);
	});

	it('lets go of the outgoing reservation before it refuses a second ask', () => {
		const p = forwarder();
		p.payments.prepareForward(p.btcIn());
		// The channel no longer holds the quote's units when the node asks again.
		p.out.info.localAssetBalance = 10n;
		expect(refusal(() => p.payments.prepareForward(p.btcIn()))).to.contain(
			'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
		);
		expect(p.reservations(OUT_ID)).to.deep.equal([]);
		expect(p.payments.quotes.get(KEY, OUT_ID)!.spent).to.equal(undefined);
	});

	it('takes both reservations or neither: a second HTLC on one quote is refused, and the other quote stays free', () => {
		const p = forwarder();
		p.payments.prepareForward(p.btcIn());
		const { outgoing: _named, ...both } = p.assetIn(
			50n,
			{},
			{
				shortChannelId: alias(OUT_ID),
				amountToForwardMsat: 150_000n
			}
		);
		expect(refusal(() => p.payments.prepareForward(both))).to.contain(
			'ERR_LIGHTNING_QUOTE_EXHAUSTED'
		);
		expect(p.reservations(PAY_ID)).to.deep.equal([]);
		expect(p.reservations(OUT_ID)).to.have.length(1);
		// The first forward's reservation is not this one's to let go of.
		expect(p.reservations(OUT_ID)[0].circuit).to.equal(
			`forward:${IN.toString('hex')}:5`
		);
	});

	it('ends the outgoing asset leg on its reservation: fulfilled settles, failed frees the quote, never offered releases', async () => {
		const settled = forwarder();
		settled.payments.prepareForward(settled.btcIn());
		settled.payments.onForwardLegResolved(
			ended('outgoing', 'fulfilled', {
				channelId: settled.out.info.channelId,
				htlcId: 0n,
				auxiliaryAmount: 150n,
				customRecords: carrying(150n, OUT_ID)
			})
		);
		settled.payments.onForwardLegResolved(ended('incoming', 'fulfilled'));
		expect(settled.reservations(OUT_ID)[0].state).to.equal('settled');
		expect(settled.payments.quotes.get(KEY, OUT_ID)!.spent).to.equal(true);
		await tick();
		expect(settled.ends).to.deep.equal([
			{
				incomingChannelId: IN,
				incomingHtlcId: 5n,
				paymentHash: HASH,
				leg: 'outgoing',
				outcome: 'fulfilled',
				onChain: false,
				channelId: settled.out.info.channelId,
				quoteId: OUT_ID,
				assetAmount: 150n
			},
			{
				incomingChannelId: IN,
				incomingHtlcId: 5n,
				paymentHash: HASH,
				leg: 'incoming',
				outcome: 'fulfilled',
				onChain: false,
				quoteId: OUT_ID,
				milliSatoshi: 150_000n
			}
		]);
		const failed = forwarder();
		failed.payments.prepareForward(failed.btcIn());
		failed.payments.onForwardLegResolved(
			ended('outgoing', 'failed', { auxiliaryAmount: 150n })
		);
		expect(failed.reservations(OUT_ID)[0].state).to.equal('failed');
		// The quote of an invoice takes another try once one failed.
		expect(failed.payments.quotes.get(KEY, OUT_ID)!.spent).to.equal(undefined);
		expect(
			failed.payments.prepareForward(
				failed.btcIn({
					incoming: { ...failed.btcIn().incoming, htlcId: 6n }
				})
			)
		).to.not.equal(undefined);
		const never = forwarder();
		never.payments.prepareForward(never.btcIn());
		never.payments.onForwardLegResolved(ended('outgoing', 'never-offered'));
		expect(never.reservations(OUT_ID)).to.deep.equal([]);
		expect(never.payments.quotes.get(KEY, OUT_ID)!.spent).to.equal(undefined);
		await tick();
		expect(never.ends[0]).to.include({
			outcome: 'never-offered',
			assetAmount: 150n
		});
		expect(never.payments.unmatchedOutcomes()).to.deep.equal([]);
	});

	it('takes an end it took already, or one with nothing reserved, as done, and records one that conflicts under a key of the forward', async () => {
		const p = forwarder();
		p.payments.prepareForward(p.btcIn());
		const fulfilled = ended('outgoing', 'fulfilled', { auxiliaryAmount: 150n });
		p.payments.onForwardLegResolved(fulfilled);
		p.payments.onForwardLegResolved(fulfilled);
		// A forward this node holds nothing for.
		p.payments.onForwardLegResolved({
			...ended('outgoing', 'failed'),
			incomingHtlcId: 9n
		});
		expect(p.payments.unmatchedOutcomes()).to.deep.equal([]);
		// Never offered after it was fulfilled cannot be applied, and will
		// not apply the next time either: taken, and written down.
		expect(() =>
			p.payments.onForwardLegResolved(ended('outgoing', 'never-offered'))
		).to.not.throw();
		expect(
			p.payments.unmatchedOutcomes().map((row) => row.outcome)
		).to.deep.equal(['never-offered']);
		// An end this node does not know, under the same key: the latest stays.
		p.payments.onForwardLegResolved({
			...ended('outgoing', 'failed'),
			outcome: 'lost' as never
		});
		const rows = p.payments.unmatchedOutcomes();
		expect(rows).to.have.length(1);
		expect(rows[0]).to.include({
			channelId: IN.toString('hex'),
			direction: 'sent',
			paymentHash: HASH.toString('hex'),
			outcome: 'lost'
		});
		expect(rows[0].forward).to.deep.equal({
			incomingChannelId: IN.toString('hex'),
			incomingHtlcId: '5',
			leg: 'outgoing'
		});
		expect(p.reservations(OUT_ID)[0].state).to.equal('settled');
		// A store that fails can pass: thrown, so that the engine tells the
		// end again.
		p.backend.broken = 'transaction';
		expect(() =>
			p.payments.onForwardLegResolved(ended('outgoing', 'failed'))
		).to.throw('ERR_LIGHTNING_STORAGE');
		p.backend.broken = undefined;
		await tick();
	});

	it('reports a failed incoming leg whose preimage was revealed as a loss', async () => {
		const p = forwarder();
		const { outgoing: _named, ...both } = p.assetIn(
			50n,
			{},
			{
				shortChannelId: alias(OUT_ID),
				amountToForwardMsat: 150_000n
			}
		);
		p.payments.prepareForward(both);
		const incoming = {
			incomingChannelId: p.into.info.channelId,
			incomingHtlcId: 7n,
			channelId: p.into.info.channelId,
			htlcId: 7n,
			auxiliaryAmount: 50n,
			customRecords: carrying(50n)
		};
		p.payments.onForwardLegResolved(ended('incoming', 'fulfilled', incoming));
		p.payments.onForwardLegResolved(
			ended('incoming', 'failed', {
				...incoming,
				onChain: true,
				preimageRevealed: true
			})
		);
		await tick();
		expect(p.ends.map((end) => [end.outcome, end.loss])).to.deep.equal([
			['fulfilled', undefined],
			['failed', true]
		]);
		expect(p.ends[1]).to.include({ assetAmount: 50n, onChain: true });
		expect(p.ends[1].quoteId).to.deep.equal(PAY_ID);
	});

	/** The incoming asset leg of `p.assetIn()`, as the engine tells its end. */
	const incomingLeg = (
		p: Forwarder
	): Omit<IAuxiliaryHtlcResolved, 'outcome'> => ({
		htlcId: 7n,
		direction: RECEIVED,
		paymentHash: HASH,
		auxiliaryAmount: 50n,
		customRecords: carrying(50n),
		state: p.into.state as never,
		peerPubkey: OTHER.toString('hex'),
		channelId: p.into.info.channelId
	});

	it('takes an incoming leg the payer took back on the chain as no invoice of its own: it writes no row of the payment hash, leaves the settled reservation settled with nothing unmatched and no error, and says no loss of an invoice', async () => {
		const p = forwarder();
		p.payments.prepareForward(p.assetIn());
		const leg = incomingLeg(p);
		p.payments.hooks.onHtlcResolved!({ ...leg, outcome: 'fulfilled' });
		p.payments.hooks.onHtlcResolved!({
			...leg,
			outcome: 'failed',
			preimageRevealed: true
		});
		await tick();
		expect(p.payments.listInvoices()).to.deep.equal([]);
		expect(
			[...p.backend.rows.keys()].filter((key) =>
				key.includes(HASH.toString('hex'))
			)
		).to.deep.equal([]);
		// Unmatched rows are kept by circuit: none at all is written, and
		// nothing is said to onError.
		expect(p.payments.unmatchedOutcomes()).to.deep.equal([]);
		expect(p.errors).to.deep.equal([]);
		expect(
			p.reservations(PAY_ID).map((reservation) => reservation.state)
		).to.deep.equal(['settled']);
		expect(
			p.htlcs.map((outcome) => [outcome.outcome, outcome.lost])
		).to.deep.equal([
			['settled', undefined],
			['failed', undefined]
		]);
	});

	it('ends the reservation of an incoming leg the payer took back on the chain failed while it was still reserved, with nothing unmatched, no error and no invoice', async () => {
		const p = forwarder();
		p.payments.prepareForward(p.assetIn());
		p.payments.hooks.onHtlcResolved!({
			...incomingLeg(p),
			outcome: 'failed',
			preimageRevealed: true
		});
		await tick();
		expect(
			p.reservations(PAY_ID).map((reservation) => reservation.state)
		).to.deep.equal(['failed']);
		expect(p.payments.unmatchedOutcomes()).to.deep.equal([]);
		expect(p.errors).to.deep.equal([]);
		expect(p.payments.listInvoices()).to.deep.equal([]);
		expect(
			p.htlcs.map((outcome) => [outcome.outcome, outcome.lost])
		).to.deep.equal([['failed', undefined]]);
	});

	it("leaves the incoming reservation to the incoming HTLC's own end", () => {
		const p = forwarder();
		p.payments.prepareForward(p.assetIn());
		// A forward never offered fails its incoming HTLC back in the engine.
		p.payments.onForwardLegResolved({
			...ended('outgoing', 'never-offered'),
			incomingChannelId: p.into.info.channelId,
			incomingHtlcId: 7n
		});
		expect(p.reservations(PAY_ID)[0].state).to.equal('reserved');
		p.payments.hooks.onHtlcResolved!({
			htlcId: 7n,
			direction: RECEIVED,
			paymentHash: HASH,
			auxiliaryAmount: 50n,
			customRecords: carrying(50n),
			outcome: 'failed',
			state: p.into.state as never,
			peerPubkey: OTHER.toString('hex'),
			channelId: p.into.info.channelId
		});
		expect(p.reservations(PAY_ID)[0].state).to.equal('failed');
		expect(p.payments.quotes.get(OTHER, PAY_ID)!.spent).to.equal(true);
	});

	it('lets go of a forward once its quote expired and the incoming HTLC is gone from an open incoming channel', () => {
		const p = forwarder();
		// The bitcoin channel the HTLC came in on, with the HTLC in it.
		const bitcoin = fakeChannel(0x31, OTHER.toString('hex'), 'NORMAL', 0n);
		const htlcs = bitcoin.state.htlcs as Map<string, FakeHtlc>;
		htlcs.set('received-5', {
			id: 5n,
			direction: RECEIVED,
			paymentHash: HASH,
			amountMsat: 151_000n,
			customRecords: new Map()
		});
		p.node.channels.push(bitcoin);
		p.payments.prepareForward(p.btcIn());
		expect(p.payments.reconcileReservations().released).to.equal(0);
		p.clock.now = 1_600n;
		expect(p.payments.reconcileReservations().released).to.equal(0);
		expect(p.reservations(OUT_ID)).to.have.length(1);
		htlcs.delete('received-5');
		bitcoin.state.state = 'SHUTTING_DOWN';
		expect(p.payments.reconcileReservations().released).to.equal(0);
		bitcoin.state.state = 'NORMAL';
		expect(p.payments.reconcileReservations().released).to.equal(1);
		expect(p.reservations(OUT_ID)).to.deep.equal([]);
	});
});

/** The mid of the tests of parts: 400,000 units a BTC, a unit worth 250 sat. */
const PART_MID: rfq.FixedPoint = { coefficient: 400_000n, scale: 0 };
/**
 * The rate a primary at that mid and a spread of 1% gives a quote to be
 * paid 200 units, over a channel whose carrier is 355 sat: the face,
 * 50,860,172 msat, is the bid's worth of the units and one carrier.
 */
const PART_RATE: rfq.FixedPoint = { coefficient: 393_235n, scale: 0 };
/** B's quote to be paid 200 units at that rate. */
const PART_ID = Buffer.alloc(32, 0x56);
/** Half the face of that quote, which comes to 99 units. */
const HALF = 25_430_086n;
/** A primary's policy for the asset at the mid `rate` gives, with a spread of 1%. */
const partPolicy = (
	rate: () => rfq.FixedPoint = (): rfq.FixedPoint => PART_MID,
	assetId: Buffer = FUNDED_ASSET
): PrimaryPricePolicy => ({
	assets: [
		{
			asset: { assetId },
			rate,
			spreadPpm: 10_000,
			maxUnitsOut: 1_000n,
			maxUnitsIn: 1_000n
		}
	]
});
/** Keeps B's quote of 200 units at that rate in the book of `payments`. */
const keepPartQuote = (payments: AssetPayments): void => {
	payments.quotes.put(issued(0x56, { units: 200n, rate: PART_RATE }), 'local');
};
/** A bitcoin HTLC to B's quote of 200 units worth `msat`: the HTLC `htlcId` of the channel IN. */
const partOf = (htlcId: bigint, msat: bigint): IAuxiliaryForwardRequest => ({
	paymentHash: HASH,
	incoming: {
		channelId: IN,
		peerPubkey: OTHER.toString('hex'),
		htlcId,
		wireAmountMsat: msat + 1_000n,
		cltvExpiry: 600,
		customRecords: new Map(),
		auxiliaryChannel: false
	},
	shortChannelId: alias(PART_ID),
	amountToForwardMsat: msat,
	outgoingCltvExpiry: 500
});
/** The units `msat` come to at the quote's rate, rounded down. */
const partUnits = (msat: bigint): bigint =>
	rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(msat, PART_RATE), 0).coefficient;
/**
 * The least part of B's quote that pays its own carrier at the mid: 82
 * units, worth 20,500,000 msat there, and a carrier of 355,000 msat. Every
 * part from it pays its own way at these figures.
 */
const LEAST_PART = 20_855_000n;
/**
 * A part worth 25 units at the quote's rate, less a millisatoshi: it
 * comes to 24 units and pays nearly a unit more than they are worth, so
 * it pays its own carrier at the mid, though it is far under `LEAST_PART`.
 */
const SLIM = rfq.unitsToMilliSatoshi(whole(25n), PART_RATE) - 1n;
/** A part of one unit, worth a unit at the quote's rate and a millisatoshi. */
const TINY = rfq.unitsToMilliSatoshi(whole(1n), PART_RATE) + 1n;

describe('a forward of a part of a quote to be paid', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => {
		for (const payments of made.splice(0)) payments.close();
	});

	it('is of a quote a primary prices at the mid of these tests, whose face leaves the price of one more carrier: a bound of two parts', () => {
		const p = forwarder();
		// The quote of 150 units commits nothing once spent.
		p.payments.quotes.spend(KEY, OUT_ID);
		const answer = primaryNodePrice(p.payments, partPolicy())(
			KEY,
			asking(0x56, { units: 200n })
		) as lightning.AssetQuotePrice;
		expect(answer.assetRate).to.deep.equal(PART_RATE);
		const face = rfq.unitsToMilliSatoshi(whole(200n), PART_RATE);
		expect(face).to.equal(50_860_172n);
		// The face, less one carrier, less what the units are worth at the
		// mid: 505,172 msat, one carrier and a part of another.
		expect(
			face - 355_000n - rfq.unitsToMilliSatoshi(whole(200n), PART_MID)
		).to.equal(505_172n);
	});

	it('forwards a part with the units its amount comes to at the rate, rounded down, and its own carrier, reserved under its incoming HTLC at their worth', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		expect(partUnits(HALF)).to.equal(99n);
		expect(p.payments.prepareForward(partOf(5n, HALF))).to.deep.equal({
			outgoingChannel: {
				channelId: p.out.info.channelId,
				peerPubkey: KEY.toString('hex')
			},
			outgoingHtlc: {
				customRecords: carrying(99n, PART_ID),
				wireAmountMsat: 355_000n
			}
		});
		expect(p.reservations(PART_ID)).to.deep.equal([
			{
				circuit: `forward:${IN.toString('hex')}:5`,
				paymentHash: HASH.toString('hex'),
				assetAmount: '99',
				milliSatoshi: rfq.unitsToMilliSatoshi(whole(99n), PART_RATE).toString(),
				amount: '99',
				state: 'reserved'
			}
		]);
		expect(p.reservations(PART_ID)[0].milliSatoshi).to.equal('25175785');
		// A part worth less than a unit is refused, and reserves nothing.
		expect(partUnits(250n)).to.equal(0n);
		expect(
			refusal(() => p.payments.prepareForward(partOf(6n, 250n)))
		).to.not.equal('answered');
		expect(p.reservations(PART_ID)).to.have.length(1);
	});

	it("forwards a part over a usable channel with the quote's peer that holds its units, though not the quote's, the fullest first", () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		p.out.info.localAssetBalance = 120n;
		const fuller = fakeChannel(3, KEY.toString('hex'), 'NORMAL', 150n);
		p.node.channels.push(fuller);
		expect(
			p.payments.prepareForward(partOf(5n, HALF))!.outgoingChannel
		).to.deep.equal({
			channelId: fuller.info.channelId,
			peerPubkey: KEY.toString('hex')
		});
		// The fuller one no longer holds a part's units.
		fuller.info.localAssetBalance = 50n;
		expect(
			p.payments.prepareForward(partOf(6n, HALF))!.outgoingChannel
		).to.deep.equal({
			channelId: p.out.info.channelId,
			peerPubkey: KEY.toString('hex')
		});
	});

	it('forwards two parts within the bound, refuses a third that pays its own carrier with ERR_BEIGNET_LN_PRICE_BOUND before anything is reserved, and takes it once a part failed', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		// Each part comes to 24 units and pays its own carrier at the mid.
		expect(partUnits(SLIM)).to.equal(24n);
		expect(SLIM - rfq.unitsToMilliSatoshi(whole(24n), PART_MID)).to.equal(
			357_520n
		);
		p.payments.prepareForward(partOf(5n, SLIM));
		p.payments.prepareForward(partOf(6n, SLIM));
		// The third pays its own carrier too, and the three fit in the
		// quote's 200 units: only the bound refuses it.
		expect(
			refusal(() => p.payments.prepareForward(partOf(7n, SLIM)))
		).to.contain(
			"ERR_BEIGNET_LN_PRICE_BOUND: the quote's price pays for no further part's carrier: at the mid now it pays for 2 parts in all"
		);
		expect(
			p
				.reservations(PART_ID)
				.map((reservation) => [
					reservation.circuit,
					reservation.assetAmount,
					reservation.state
				])
		).to.deep.equal([
			[`forward:${IN.toString('hex')}:5`, '24', 'reserved'],
			[`forward:${IN.toString('hex')}:6`, '24', 'reserved']
		]);
		// The first part's outgoing leg failed: its place is free.
		p.payments.onForwardLegResolved(
			ended('outgoing', 'failed', { auxiliaryAmount: 24n })
		);
		expect(
			p.payments.prepareForward(partOf(7n, SLIM))!.outgoingHtlc
		).to.deep.equal({
			customRecords: carrying(24n, PART_ID),
			wireAmountMsat: 355_000n
		});
		expect(
			p
				.reservations(PART_ID)
				.map((reservation) => [reservation.assetAmount, reservation.state])
		).to.deep.equal([
			['24', 'failed'],
			['24', 'reserved'],
			['24', 'reserved']
		]);
	});

	it('sends a part over the channel with the smallest carrier, the fullest of those, so a second ask after a stop takes no channel whose carrier the part was not found to pay', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		const first = p.payments.prepareForward(partOf(5n, HALF))!;
		expect(first.outgoingHtlc!.wireAmountMsat).to.equal(355_000n);
		// A fuller channel with the same peer, whose carrier is larger,
		// comes up before the engine kept the first answer.
		const fuller = fakeChannel(3, KEY.toString('hex'), 'NORMAL', 1_000n);
		fuller.info.dustLimitSatoshis = 1_000n;
		p.node.channels.push(fuller);
		const again = p.payments.prepareForward(partOf(5n, HALF))!;
		expect(again.outgoingHtlc!.wireAmountMsat).to.equal(355_000n);
		expect(again.outgoingChannel!.channelId).to.deep.equal(
			first.outgoingChannel!.channelId
		);
		expect(
			HALF - rfq.unitsToMilliSatoshi(whole(99n), PART_MID) >=
				again.outgoingHtlc!.wireAmountMsat
		).to.equal(true);
		// With both channels up from the start, a first ask takes the
		// smaller carrier as well, and the part pays it.
		const q = forwarder();
		keepPartQuote(q.payments);
		q.switch.policy = partPolicy();
		const big = fakeChannel(3, KEY.toString('hex'), 'NORMAL', 1_000n);
		big.info.dustLimitSatoshis = 1_000n;
		q.node.channels.push(big);
		expect(
			q.payments.prepareForward(partOf(5n, HALF))!.outgoingHtlc!.wireAmountMsat
		).to.equal(355_000n);
	});

	it('forwards a part that pays its own carrier at the mid and refuses one a millisatoshi short with ERR_BEIGNET_LN_PRICE_BOUND, reserving nothing for it, and reads the mid at each first ask', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		let mid = PART_MID;
		p.switch.policy = partPolicy(() => mid);
		expect(partUnits(LEAST_PART)).to.equal(82n);
		expect(partUnits(LEAST_PART - 1n)).to.equal(82n);
		expect(
			refusal(() => p.payments.prepareForward(partOf(5n, LEAST_PART - 1n)))
		).to.contain(
			"ERR_BEIGNET_LN_PRICE_BOUND: the part pays less than its own carrier at the quote's price: 20854999 msat for 82 units worth 20500000 msat at the mid now and a carrier of 355000 msat"
		);
		expect(p.reservations(PART_ID)).to.deep.equal([]);
		expect(
			p.payments.prepareForward(partOf(6n, LEAST_PART))!.outgoingHtlc
		).to.deep.equal({
			customRecords: carrying(82n, PART_ID),
			wireAmountMsat: 355_000n
		});
		// At a mid that moved, half the face no longer pays its own carrier:
		// its 99 units are worth 25,384,615 msat there.
		mid = { coefficient: 390_000n, scale: 0 };
		expect(
			refusal(() => p.payments.prepareForward(partOf(7n, HALF)))
		).to.contain(
			"ERR_BEIGNET_LN_PRICE_BOUND: the part pays less than its own carrier at the quote's price: 25430086 msat for 99 units worth 25384615 msat"
		);
		mid = PART_MID;
		expect(p.payments.prepareForward(partOf(7n, HALF))).to.not.equal(undefined);
		expect(
			p.reservations(PART_ID).map((reservation) => reservation.assetAmount)
		).to.deep.equal(['82', '99']);
	});

	it('never takes on a part that pays less than its units at the mid and the carrier it sends out, however small, nor parts that do so together', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		expect(partUnits(TINY)).to.equal(1n);
		for (const id of [5n, 6n])
			expect(
				refusal(() => p.payments.prepareForward(partOf(id, TINY)))
			).to.contain(
				"ERR_BEIGNET_LN_PRICE_BOUND: the part pays less than its own carrier at the quote's price"
			);
		expect(p.reservations(PART_ID)).to.deep.equal([]);
		// Whatever the parts, what the node sends out for those it takes,
		// their units at the mid and their carriers, is never more than
		// they paid.
		for (const amounts of [
			[TINY, TINY],
			[LEAST_PART - 1n, LEAST_PART - 1n],
			[SLIM, SLIM, SLIM],
			[LEAST_PART, HALF, LEAST_PART],
			[HALF, HALF]
		]) {
			const q = forwarder();
			keepPartQuote(q.payments);
			q.switch.policy = partPolicy();
			let paid = 0n;
			let given = 0n;
			amounts.forEach((amount, index) => {
				let terms: ReturnType<AssetPayments['prepareForward']>;
				try {
					terms = q.payments.prepareForward(partOf(BigInt(5 + index), amount));
				} catch (error) {
					expect((error as { code?: string }).code).to.equal(
						'ERR_BEIGNET_LN_PRICE_BOUND'
					);
					return;
				}
				const units = lightning.sumAssetBalances(
					lightning.htlcFromCustomRecords(terms!.outgoingHtlc!.customRecords)
						.balances
				);
				paid += amount;
				given +=
					terms!.outgoingHtlc!.wireAmountMsat +
					rfq.unitsToMilliSatoshi(whole(units), PART_MID);
			});
			expect(
				given <= paid,
				`paid ${paid} msat, sends out ${given} msat`
			).to.equal(true);
		}
	});

	it('answers a second ask about a part from its reservation alone, with no primary started and past the expiry of the quote, and takes no new part', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		const first = p.payments.prepareForward(partOf(5n, HALF));
		const second = p.payments.prepareForward(partOf(6n, HALF));
		// The node stopped before it kept the answers, and asks again with
		// no primary started, after the quote expired.
		p.switch.forwarding = false;
		p.switch.policy = undefined;
		p.clock.now = 1_700n;
		expect(p.payments.prepareForward(partOf(6n, HALF))).to.deep.equal(second);
		expect(p.payments.prepareForward(partOf(5n, HALF))).to.deep.equal(first);
		expect(
			p.reservations(PART_ID).map((reservation) => reservation.state)
		).to.deep.equal(['reserved', 'reserved']);
		expect(
			refusal(() => p.payments.prepareForward(partOf(7n, 600_000n)))
		).to.contain('ERR_BEIGNET_LN_NOT_READY');
	});

	it('takes no part with no primary started, with no policy for the asset, or with a mid that throws or is not positive, and reserves nothing, while a forward of the whole quote goes as today', () => {
		for (const [why, policy] of [
			['no primary started', undefined],
			['no policy for the asset', partPolicy(undefined, Buffer.alloc(32, 3))],
			[
				'a mid that throws',
				partPolicy((): rfq.FixedPoint => {
					throw new Error('no mid');
				})
			],
			['a mid of 0', partPolicy(() => ({ coefficient: 0n, scale: 0 }))]
		] as const) {
			const p = forwarder();
			keepPartQuote(p.payments);
			p.switch.policy = policy;
			for (const [id, amount] of [
				[5n, TINY],
				[6n, HALF]
			])
				expect(
					refusal(() => p.payments.prepareForward(partOf(id, amount))),
					why
				).to.contain(
					'ERR_BEIGNET_LN_PRICE_BOUND: this node forwards no part of a quote without a mid to price it at'
				);
			expect(p.reservations(PART_ID), why).to.deep.equal([]);
			expect(
				p.payments.prepareForward(partOf(7n, 50_860_172n))!.outgoingHtlc,
				why
			).to.deep.equal({
				customRecords: carrying(200n, PART_ID),
				wireAmountMsat: 355_000n
			});
		}
	});

	it('counts a bound of one part at a mid at which the margin is gone, beside parts that each pay their own carrier, and reads the mid at each first ask', () => {
		// At this mid the quote's units are worth more than its face less a
		// carrier.
		const thin: rfq.FixedPoint = { coefficient: 395_216n, scale: 0 };
		expect(
			50_860_172n - 355_000n - rfq.unitsToMilliSatoshi(whole(200n), thin)
		).to.equal(-100_066n);
		// A part worth 101 units at the rate, less a millisatoshi, comes to
		// 100 units and pays its own carrier even there.
		const wide = rfq.unitsToMilliSatoshi(whole(101n), PART_RATE) - 1n;
		expect(partUnits(wide)).to.equal(100n);
		expect(wide - rfq.unitsToMilliSatoshi(whole(100n), thin)).to.equal(
			381_767n
		);
		const p = forwarder();
		keepPartQuote(p.payments);
		let mid = thin;
		p.switch.policy = partPolicy(() => mid);
		p.payments.prepareForward(partOf(5n, wide));
		// The second pays its own carrier and fills the quote exactly: only
		// the bound refuses it.
		expect(
			refusal(() => p.payments.prepareForward(partOf(6n, wide)))
		).to.contain(
			"ERR_BEIGNET_LN_PRICE_BOUND: the quote's price pays for no further part's carrier: at the mid now it pays for 1 part in all"
		);
		expect(p.reservations(PART_ID)).to.have.length(1);
		// Back at the mid the quote was priced at, a second part goes.
		mid = PART_MID;
		expect(p.payments.prepareForward(partOf(6n, wide))).to.not.equal(undefined);
		expect(
			p.reservations(PART_ID).map((reservation) => reservation.assetAmount)
		).to.deep.equal(['100', '100']);
	});

	it("refuses a part when no usable channel with the quote's peer is left, a carrier of 0, for want of a channel or by the bound but never by a division, and reserves nothing", () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		p.out.info.state = 'SHUTTING_DOWN';
		expect(
			refusal(() => p.payments.prepareForward(partOf(5n, HALF)))
		).to.contain('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
		expect(p.reservations(PART_ID)).to.deep.equal([]);
		// A part reserved while the channel took HTLCs, and then it is gone.
		p.out.info.state = 'NORMAL';
		p.payments.prepareForward(partOf(5n, HALF));
		p.out.info.state = 'SHUTTING_DOWN';
		expect(refusal(() => p.payments.prepareForward(partOf(6n, HALF)))).to.match(
			/^ERR_BEIGNET_LN_(PRICE_BOUND|INSUFFICIENT_OUTBOUND): /
		);
		expect(p.reservations(PART_ID)).to.have.length(1);
	});

	it('never refuses a forward worth the whole face by the bound: beside a part it is the fill that refuses it, and once the part failed it goes as today', () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		p.payments.prepareForward(partOf(5n, HALF));
		const full = partOf(6n, 50_860_172n);
		expect(refusal(() => p.payments.prepareForward(full))).to.contain(
			'ERR_LIGHTNING_QUOTE_EXHAUSTED'
		);
		p.payments.onForwardLegResolved(
			ended('outgoing', 'failed', { auxiliaryAmount: 99n })
		);
		expect(p.payments.prepareForward(full)!.outgoingHtlc).to.deep.equal({
			customRecords: carrying(200n, PART_ID),
			wireAmountMsat: 355_000n
		});
		expect(
			p
				.reservations(PART_ID)
				.map((reservation) => [
					reservation.assetAmount,
					reservation.milliSatoshi,
					reservation.state
				])
		).to.deep.equal([
			['99', '25175785', 'failed'],
			['200', '50860172', 'reserved']
		]);
	});

	it("says the end of a part's bitcoin leg with what the part was reserved at, its units' worth at the quote's rate, not the quote's face", async () => {
		const p = forwarder();
		keepPartQuote(p.payments);
		p.switch.policy = partPolicy();
		p.payments.prepareForward(partOf(5n, HALF));
		p.payments.onForwardLegResolved(ended('incoming', 'fulfilled'));
		await tick();
		await tick();
		expect(
			p.ends.map((end) => [end.leg, end.outcome, end.milliSatoshi])
		).to.deep.equal([
			['incoming', 'fulfilled', rfq.unitsToMilliSatoshi(whole(99n), PART_RATE)]
		]);
		expect(p.ends[0].milliSatoshi).to.equal(25_175_785n);
		expect(p.ends[0].quoteId).to.deep.equal(PART_ID);
	});
});

/** 1,011,980 units a BTC: a primary's ask at a mid of 1,000,000 with a spread of 1%, raised for the payer's rounding. */
const ASK: rfq.FixedPoint = { coefficient: 1_011_980n, scale: 0 };
/** A's quote to pay 50,001,000 msat at the ask: one HTLC of it carries 506 units. */
const PARTS_ID = Buffer.alloc(32, 0x57);
const PARTS_FACE = 50_001_000n;
/** What `units` are worth at the ask, rounded down as the protocol rounds. */
const atAsk = (units: bigint): bigint =>
	rfq.unitsToMilliSatoshi(whole(units), ASK);
/** The fewest units worth at least `msat` at the ask: what a payer that pays in parts sends. */
const fewestAtAsk = (msat: bigint): bigint => {
	let units = rfq.scaleFixedPoint(
		rfq.milliSatoshiToUnits(msat, ASK),
		0
	).coefficient;
	while (atAsk(units) < msat) units++;
	return units;
};

describe('a forward of the parts of a quote to pay with the asset', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
	});
	after(() => undo());
	afterEach(() => {
		for (const payments of made.splice(0)) payments.close();
	});

	/** A forwarder with A's quote to pay 50,001,000 msat at the ask in its book. */
	const parted = (): Forwarder => {
		const p = forwarder();
		p.payments.quotes.put(
			issued(0x57, { sell: true, msat: PARTS_FACE, rate: ASK, from: OTHER }),
			'local'
		);
		return p;
	};
	/** A's HTLC `htlcId` under that quote, carrying `units`, whose onion forwards `msat` over an ordinary channel. */
	const partIn = (
		p: Forwarder,
		htlcId: bigint,
		units: bigint,
		msat: bigint
	): IAuxiliaryForwardRequest =>
		p.assetIn(
			units,
			{ htlcId, customRecords: carrying(units, PARTS_ID) },
			{ amountToForwardMsat: msat }
		);
	const held = (p: Forwarder): string[][] =>
		p
			.reservations(PARTS_ID, OTHER)
			.map((r) => [r.circuit, r.assetAmount, r.milliSatoshi, r.state]);
	const into = (p: Forwarder, htlcId: bigint): string =>
		`${p.into.info.channelId.toString('hex')}:RECEIVED:${htlcId}`;
	/** The engine tells the end of A's HTLC `htlcId` that carried `units`. */
	const incomingEnds = (
		p: Forwarder,
		htlcId: bigint,
		units: bigint,
		outcome: 'fulfilled' | 'failed'
	): void =>
		p.payments.hooks.onHtlcResolved!({
			htlcId,
			direction: RECEIVED,
			paymentHash: HASH,
			auxiliaryAmount: units,
			customRecords: carrying(units, PARTS_ID),
			outcome,
			state: p.into.state as never,
			peerPubkey: OTHER.toString('hex'),
			channelId: p.into.info.channelId
		});

	it('is of a quote whose half comes to 253 units rounded down, worth 6 msat less, so a payer sends 254 for it', () => {
		expect(
			rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(PARTS_FACE / 2n, ASK), 0)
				.coefficient
		).to.equal(253n);
		expect(atAsk(253n)).to.equal(25_000_494n);
		expect(fewestAtAsk(PARTS_FACE / 2n)).to.equal(254n);
		expect(atAsk(254n)).to.equal(25_099_310n);
		expect(
			rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(PARTS_FACE, ASK), 0)
				.coefficient
		).to.equal(506n);
	});

	it('takes one HTLC of the whole quote as today: the units the face comes to, valued and reserved at the face', () => {
		const p = parted();
		expect(
			p.payments.prepareForward(partIn(p, 7n, 506n, 50_000_000n))
		).to.deep.equal({ incomingValueMsat: PARTS_FACE });
		expect(held(p)).to.deep.equal([
			[into(p, 7n), '506', '50001000', 'reserved']
		]);
	});

	it('takes two parts that fill the quote, each valued at what its units are worth at the ask and reserved at what it forwards on its own circuit, and refuses a third past the fill, reserving nothing for it', () => {
		const p = parted();
		for (const htlcId of [7n, 8n])
			expect(
				p.payments.prepareForward(partIn(p, htlcId, 254n, PARTS_FACE / 2n))
			).to.deep.equal({ incomingValueMsat: 25_099_310n });
		expect(held(p)).to.deep.equal([
			[into(p, 7n), '254', '25000500', 'reserved'],
			[into(p, 8n), '254', '25000500', 'reserved']
		]);
		// One unit, worth 98,816 msat, forwarding 98,000: past the fill.
		expect(atAsk(1n)).to.equal(98_816n);
		expect(
			refusal(() => p.payments.prepareForward(partIn(p, 9n, 1n, 98_000n)))
		).to.contain('ERR_LIGHTNING_QUOTE_EXHAUSTED');
		// Beside a whole HTLC it is the fill that refuses a part too.
		const q = parted();
		q.payments.prepareForward(partIn(q, 7n, 506n, 50_000_000n));
		expect(
			refusal(() => q.payments.prepareForward(partIn(q, 8n, 1n, 98_000n)))
		).to.contain('ERR_LIGHTNING_QUOTE_EXHAUSTED');
		expect(held(p)).to.have.length(2);
		expect(held(q)).to.have.length(1);
	});

	it('refuses a part whose units at the ask do not cover what it forwards, reserving nothing, and takes one whose units cover it exactly', () => {
		const p = parted();
		expect(
			refusal(() =>
				p.payments.prepareForward(partIn(p, 7n, 253n, PARTS_FACE / 2n))
			)
		).to.not.equal('answered');
		expect(held(p)).to.deep.equal([]);
		expect(
			p.payments.prepareForward(partIn(p, 8n, 253n, 25_000_494n))
		).to.deep.equal({ incomingValueMsat: 25_000_494n });
		expect(held(p)).to.deep.equal([
			[into(p, 8n), '253', '25000494', 'reserved']
		]);
	});

	it('refuses a late part once a part failed, which spent the quote, while the other part reserved still settles', () => {
		const p = parted();
		const units = fewestAtAsk(10_000_000n);
		expect(units).to.equal(102n);
		for (const htlcId of [7n, 8n])
			p.payments.prepareForward(partIn(p, htlcId, units, 10_000_000n));
		incomingEnds(p, 7n, units, 'failed');
		expect(p.payments.quotes.get(OTHER, PARTS_ID)!.spent).to.equal(true);
		expect(
			refusal(() =>
				p.payments.prepareForward(partIn(p, 9n, units, 10_000_000n))
			)
		).to.contain('ERR_BEIGNET_LN_QUOTE_EXPIRED');
		incomingEnds(p, 8n, units, 'fulfilled');
		expect(held(p).map((row) => row[3])).to.deep.equal(['failed', 'settled']);
		expect(p.errors).to.deep.equal([]);
	});

	it('answers a second ask about a part, and about the whole, from the reservation alone, as the first ask did, with no primary started and past the expiry of the quote', () => {
		const entire = parted();
		const first = entire.payments.prepareForward(
			partIn(entire, 7n, 506n, 50_000_000n)
		);
		entire.switch.forwarding = false;
		entire.clock.now = 1_700n;
		expect(
			entire.payments.prepareForward(partIn(entire, 7n, 506n, 50_000_000n))
		).to.deep.equal(first);
		expect(held(entire)).to.have.length(1);
		const p = parted();
		const part = p.payments.prepareForward(
			partIn(p, 7n, 254n, PARTS_FACE / 2n)
		);
		expect(part).to.deep.equal({ incomingValueMsat: 25_099_310n });
		p.switch.forwarding = false;
		p.clock.now = 1_700n;
		expect(
			p.payments.prepareForward(partIn(p, 7n, 254n, PARTS_FACE / 2n))
		).to.deep.equal(part);
		expect(held(p)).to.deep.equal([
			[into(p, 7n), '254', '25000500', 'reserved']
		]);
		// No new part is taken meanwhile.
		expect(
			refusal(() =>
				p.payments.prepareForward(partIn(p, 8n, 254n, PARTS_FACE / 2n))
			)
		).to.not.equal('answered');
		expect(held(p)).to.have.length(1);
	});

	it('takes at most 8 parts that have not failed under one quote, and refuses the ninth with ERR_BEIGNET_LN_PAYMENT, reserving nothing for it', () => {
		const p = parted();
		const units = fewestAtAsk(5_000_000n);
		expect(units).to.equal(51n);
		for (let htlcId = 10n; htlcId < 18n; htlcId++)
			expect(
				p.payments.prepareForward(partIn(p, htlcId, units, 5_000_000n))
			).to.deep.equal({ incomingValueMsat: atAsk(51n) });
		// Within the fill: 45,000,000 msat of 50,001,000 with a ninth.
		expect(
			refusal(() =>
				p.payments.prepareForward(partIn(p, 18n, units, 5_000_000n))
			)
		).to.contain('ERR_BEIGNET_LN_PAYMENT:');
		expect(held(p)).to.have.length(8);
	});

	it('takes two HTLCs of one payment from one peer, over two channels, each the whole of its own quote with its units rounded down: each valued and reserved at its fill, and each quote spent with its one reservation settled once its HTLC settled', () => {
		const p = forwarder();
		const second = fakeChannel(3, OTHER.toString('hex'), 'NORMAL', 200n);
		p.node.channels.push(second);
		const channels = [p.into, second];
		// A's two quotes to pay 25,000,500 msat at the ask, one a channel:
		// what one HTLC of each carries is 253 units, rounded down.
		const fill = PARTS_FACE / 2n;
		const ids = [0x5a, 0x5b].map((seed) => {
			p.payments.quotes.put(
				issued(seed, { sell: true, msat: fill, rate: ASK, from: OTHER }),
				'local'
			);
			return Buffer.alloc(32, seed);
		});
		expect(
			rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(fill, ASK), 0).coefficient
		).to.equal(253n);
		channels.forEach((channel, index) =>
			expect(
				p.payments.prepareForward(
					p.assetIn(
						253n,
						{
							channelId: channel.info.channelId,
							htlcId: 7n + BigInt(index),
							customRecords: carrying(253n, ids[index])
						},
						{ amountToForwardMsat: 25_000_000n }
					)
				)
			).to.deep.equal({ incomingValueMsat: fill })
		);
		const book = (id: Buffer): string[][] =>
			p
				.reservations(id, OTHER)
				.map((r) => [r.circuit, r.assetAmount, r.milliSatoshi, r.state]);
		ids.forEach((id, index) =>
			expect(book(id)).to.deep.equal([
				[
					`${channels[index].info.channelId.toString('hex')}:RECEIVED:${7 + index}`,
					'253',
					'25000500',
					'reserved'
				]
			])
		);
		channels.forEach((channel, index) =>
			p.payments.hooks.onHtlcResolved!({
				htlcId: 7n + BigInt(index),
				direction: RECEIVED,
				paymentHash: HASH,
				auxiliaryAmount: 253n,
				customRecords: carrying(253n, ids[index]),
				outcome: 'fulfilled',
				state: channel.state as never,
				peerPubkey: OTHER.toString('hex'),
				channelId: channel.info.channelId
			})
		);
		for (const id of ids) {
			expect(p.payments.quotes.get(OTHER, id)!.spent).to.equal(true);
			expect(book(id).map((row) => row[3])).to.deep.equal(['settled']);
		}
		expect(p.errors).to.deep.equal([]);
	});
});

describe('a host that forwards', () => {
	let undo: () => void;
	before(() => {
		undo = withAssetEngine();
		ENGINE_API.surfaces.push('prepareForward');
	});
	after(() => {
		ENGINE_API.surfaces.splice(
			ENGINE_API.surfaces.indexOf('prepareForward'),
			1
		);
		undo();
	});
	const fetchProvenance = async (): Promise<never> => {
		throw new Error('not reached in this test');
	};
	const policy: PrimaryPricePolicy = {
		assets: [
			{
				asset: { assetId: FUNDED_ASSET },
				rate: (): rfq.FixedPoint => MID,
				spreadPpm: 10_000,
				maxUnitsOut: 1_000n,
				maxUnitsIn: 1_000n
			}
		]
	};
	const hosted = (
		more: Partial<AssetLightningHostOptions> = {}
	): {
		host: AssetLightningHost<unknown>;
		node: FakeNode;
		clock: { now: bigint };
	} => {
		const clock = { now: 1_000n };
		const host = createAssetLightningHost<unknown>({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			fixedOutputFees: { budgetSatoshis: 10_000n },
			forwards: true,
			now: (): bigint => clock.now,
			...more
		});
		const node = fakeNode(
			[{ pubkey: KEY.toString('hex'), remoteInit: {} }],
			() => clock.now
		);
		node.hooks = host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig;
		node.channels.push(fakeChannel(1, KEY.toString('hex'), 'NORMAL', 200n));
		host.attachment.bind(node);
		return { host, node, clock };
	};
	/** A bitcoin HTLC to B's quote, the HTLC `htlcId` of the channel IN. */
	const toQuote = (htlcId: bigint): IAuxiliaryForwardRequest => ({
		paymentHash: HASH,
		incoming: {
			channelId: IN,
			peerPubkey: OTHER.toString('hex'),
			htlcId,
			wireAmountMsat: 151_000n,
			cltvExpiry: 600,
			customRecords: new Map(),
			auxiliaryChannel: false
		},
		shortChannelId: alias(OUT_ID),
		amountToForwardMsat: 150_000n,
		outgoingCltvExpiry: 500
	});

	describe('peer asset discovery', () => {
		const requestType = 54991;
		const responseType = 54993;
		const primaryPeer = OTHER.toString('hex');
		const walletPeer = KEY.toString('hex');
		type Message = { type: number; payload: Buffer };
		let wallet: Started;
		let provider: ReturnType<typeof hosted>;
		let requests: Message[];
		let replies: Message[];

		beforeEach(() => {
			provider = hosted();
			wallet = startedService([{ pubkey: primaryPeer, remoteInit: {} }]);
			requests = [];
			replies = [];
			const relay =
				(to: FakeNode, from: string, sent: Message[]) =>
				(peer: string, type: number, payload: Buffer): void => {
					expect(peer).to.equal(from === walletPeer ? primaryPeer : walletPeer);
					sent.push({ type, payload });
					to.emit('raw-custom-message', { peerPubkey: from, type, payload });
				};
			wallet.node.sendRawCustomMessage = relay(
				provider.node,
				walletPeer,
				requests
			);
			provider.node.sendRawCustomMessage = relay(
				wallet.node,
				primaryPeer,
				replies
			);
		});
		afterEach(() => {
			wallet.host.close();
			provider.host.close();
		});

		const startPrimary = (
			assets: readonly PrimaryAssetPrice[]
		): Started['service'] =>
			provider.host.start(fakeWallet(), {
				fetchProvenance,
				forwarding: true,
				primary: { assets }
			});
		const list = (): Promise<Buffer[]> =>
			wallet.service.listPeerAssetIds(OTHER);
		const respond = (peerPubkey: string, payload: Buffer): void =>
			wallet.node.emit('raw-custom-message', {
				peerPubkey,
				type: responseType,
				payload
			});

		it('returns only the explicit asset IDs in the primary policy over the peer connection', async () => {
			const ids = [Buffer.alloc(32, 0x1a), Buffer.alloc(32, 0x2b)];
			const price = policy.assets[0];
			startPrimary([
				{ ...price, asset: { assetId: ids[1] } },
				{ ...price, asset: { groupKey: KEY } },
				{ ...price, asset: { assetId: Buffer.alloc(32) } },
				{ ...price, asset: { assetId: ids[0] } }
			]);
			// The wallet has no channel and the primary's channel holds a different asset.
			expect(wallet.node.channels).to.be.empty;
			const listed = await list();
			expect(listed).to.deep.equal(ids);
			expect(requests).to.have.length(1);
			const request = requests[0];
			expect(request.type).to.equal(requestType);
			expect(request.payload).to.have.length(17);
			expect(request.payload[0]).to.equal(1);
			expect(replies).to.deep.equal([
				{
					type: responseType,
					payload: Buffer.concat([request.payload, ...listed])
				}
			]);
		});

		it('answers with an empty list for a primary with no configured assets and for an ordinary wallet', async () => {
			const empty = startPrimary([]);
			expect(await list()).to.deep.equal([]);
			empty.close();
			provider.host.start(fakeWallet(), { fetchProvenance });
			expect(await list()).to.deep.equal([]);
			expect(replies).to.have.length(2);
			for (const [index, reply] of replies.entries())
				expect(reply).to.deep.equal({
					type: responseType,
					payload: requests[index].payload
				});
		});

		for (const count of [2047, 2048]) {
			it(`returns all ${count} configured IDs across a full first reply`, async () => {
				const ids = Array.from({ length: count }, (_, index) => {
					const id = Buffer.alloc(32);
					id.writeUInt32BE(index + 1, 28);
					return id;
				});
				startPrimary(
					ids
						.map((assetId) => ({ ...policy.assets[0], asset: { assetId } }))
						.reverse()
				);
				expect(await list()).to.deep.equal(ids);
				expect(requests).to.have.length(2);
				expect(requests[1].payload).to.have.length(49);
				expect(requests[1].payload.subarray(17)).to.deep.equal(ids[2046]);
				expect(replies.map((reply) => reply.payload.length)).to.deep.equal([
					17 + 2047 * 32,
					17 + (count - 2047) * 32
				]);
			});
		}

		it('refuses a new quote for a withdrawn asset previously returned to its wallet', async () => {
			const service = startPrimary(policy.assets);
			const [assetId] = await list();
			expect(assetId).to.deep.equal(FUNDED_ASSET);
			wallet.node.channels.push(fakeChannel(1, primaryPeer, 'NORMAL', 0n));
			service.close();
			startPrimary([]);
			expect(
				await rejection(
					wallet.service.quoteInvoice({
						peer: OTHER,
						asset: { assetId },
						amount: 5n
					})
				)
			).to.equal('ERR_BEIGNET_LN_NO_QUOTE');
			expect(
				replies.some((reply) => reply.type === rfq.RFQ_REJECT_TYPE)
			).to.equal(true);
			expect(await list()).to.deep.equal([]);
			expect(wallet.node.invoiceCalls).to.be.empty;
		});

		it('reads a replacement offer list for discovery and pricing on the running primary', async () => {
			const configured: PrimaryPricePolicy = { assets: policy.assets };
			provider.host.start(fakeWallet(), {
				fetchProvenance,
				forwarding: true,
				primary: configured
			});
			const [assetId] = await list();
			expect(assetId).to.deep.equal(FUNDED_ASSET);
			wallet.node.channels.push(fakeChannel(1, primaryPeer, 'NORMAL', 0n));

			configured.assets = [];
			const afterWithdrawal = await list();
			const quoteError = await rejection(
				wallet.service.quoteInvoice({
					peer: OTHER,
					asset: { assetId },
					amount: 5n
				})
			);
			expect({ ids: afterWithdrawal, quoteError }).to.deep.equal({
				ids: [],
				quoteError: 'ERR_BEIGNET_LN_NO_QUOTE'
			});

			configured.assets = policy.assets;
			expect(await list()).to.deep.equal([assetId]);
		});

		it('refuses to offer or price assets under an invalid replacement and resumes with a valid policy', async () => {
			const configured: PrimaryPricePolicy = { assets: policy.assets };
			provider.host.start(fakeWallet(), {
				fetchProvenance,
				forwarding: true,
				primary: configured
			});
			wallet.node.channels.push(fakeChannel(1, primaryPeer, 'NORMAL', 0n));
			const [assetId] = await list();
			const params = { peer: OTHER, asset: { assetId }, amount: 5n };

			// A negative inbound bound is invalid even when this quote would send units out.
			configured.assets = [{ ...policy.assets[0], maxUnitsIn: -1n }];
			const offered = await list();
			const rejected = await rejection(wallet.service.quoteInvoice(params));
			expect({ offered, rejected }).to.deep.equal({
				offered: [],
				rejected: 'ERR_BEIGNET_LN_NO_QUOTE'
			});

			configured.assets = [...policy.assets];
			expect(await list()).to.deep.equal([assetId]);
			const quote = await wallet.service.quoteInvoice(params);
			expect(quote.assetAmount).to.equal(params.amount);
		});

		it('accepts only a reply from the requested peer carrying its current token', async () => {
			const seen: Buffer[] = [];
			wallet.node.sendRawCustomMessage = (
				_peer: string,
				_type: number,
				payload: Buffer
			): void => {
				seen.push(payload);
			};
			const first = list();
			const token = seen[0];
			const wrong = Buffer.from(token);
			wrong[1] ^= 0xff;
			respond(walletPeer, token);
			respond(primaryPeer, wrong);
			respond(primaryPeer, Buffer.concat([token, FUNDED_ASSET]));
			expect(await first).to.deep.equal([FUNDED_ASSET]);
			const next = list();
			expect(seen[1]).not.to.deep.equal(token);
			respond(primaryPeer, token);
			respond(primaryPeer, Buffer.concat([seen[1], FUNDED_ASSET]));
			expect(await next).to.deep.equal([FUNDED_ASSET]);
		});

		it('rejects a matching reply containing a partial ID, the bitcoin sentinel or duplicate IDs', async () => {
			let header: Buffer;
			wallet.node.sendRawCustomMessage = (
				_peer: string,
				_type: number,
				payload: Buffer
			): void => {
				header = payload;
			};
			for (const invalid of [
				Buffer.alloc(31),
				Buffer.alloc(32),
				Buffer.concat([FUNDED_ASSET, FUNDED_ASSET])
			]) {
				const result = rejection(list());
				respond(primaryPeer, Buffer.concat([header!, invalid]));
				expect(await result).to.be.a('string');
			}
		});

		it('times out when the connected peer does not implement discovery', async () => {
			wallet.node.sendRawCustomMessage = (): void => undefined;
			mock.timers.enable({ apis: ['setTimeout'] });
			try {
				const pending = rejection(list());
				mock.timers.tick(60_000);
				expect(await pending).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			} finally {
				mock.timers.reset();
			}
		});

		it('rejects an offline peer before sending and releases an outstanding request on close', async () => {
			wallet.node.peers = [];
			expect(await rejection(list())).to.equal('ERR_BEIGNET_LN_PEER_OFFLINE');
			expect(requests).to.be.empty;
			wallet.node.peers.push({ pubkey: primaryPeer, remoteInit: {} });
			wallet.node.sendRawCustomMessage = (): void => undefined;
			const pending = rejection(list());
			wallet.service.close();
			expect(await pending).to.be.a('string');
		});
	});

	it('hands the engine the forward hooks only when made to forward, with a fee coin pool and an engine that names prepareForward', () => {
		const plain = createAssetLightningHost({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt',
			fixedOutputFees: {}
		});
		const hooks = plain.attachment.auxiliaryChannels as unknown as Record<
			string,
			unknown
		>;
		expect('prepareForward' in hooks).to.equal(false);
		expect('onForwardLegResolved' in hooks).to.equal(false);
		expect(codeOf(() => hosted({ fixedOutputFees: undefined }))).to.equal(
			'ERR_BEIGNET_LN_INVALID'
		);
		const { host } = hosted();
		expect(typeof host.attachment.auxiliaryChannels.prepareForward).to.equal(
			'function'
		);
		expect(
			typeof host.attachment.auxiliaryChannels.onForwardLegResolved
		).to.equal('function');
	});

	it('makes no host that forwards on an engine whose surfaces do not name prepareForward', function (this: Mocha.Context): void {
		if (engineStatesItsOwnContract()) this.skip();
		ENGINE_API.surfaces.splice(
			ENGINE_API.surfaces.indexOf('prepareForward'),
			1
		);
		try {
			expect(codeOf(() => hosted())).to.equal('ERR_BEIGNET_LN_UNSUPPORTED');
		} finally {
			ENGINE_API.surfaces.push('prepareForward');
		}
	});

	it('starts a primary only with forwarding and its policy, and takes new forwards only while one runs', () => {
		const plain = createAssetLightningHost({
			store: lightningStore(fakeBackend(), 'tap/ln/'),
			hrp: 'taprt'
		});
		plain.attachment.bind(fakeNode([], () => 1_000n));
		expect(
			codeOf(() =>
				plain.start(fakeWallet(), {
					fetchProvenance,
					forwarding: true,
					primary: policy
				})
			)
		).to.equal('ERR_BEIGNET_LN_INVALID');
		const { host, clock } = hosted();
		const wallet = fakeWallet();
		for (const options of [
			{ forwarding: true },
			{ primary: policy },
			{
				forwarding: true,
				primary: policy,
				price: (): lightning.AssetQuotePrice => ({
					assetRate: NOMINAL,
					expiry: 2_000n
				})
			}
		])
			expect(
				codeOf(() => host.start(wallet, { fetchProvenance, ...options })),
				JSON.stringify(Object.keys(options))
			).to.equal('ERR_BEIGNET_LN_INVALID');
		expect(host.service()).to.equal(undefined);
		const service = host.start(wallet, {
			fetchProvenance,
			forwarding: true,
			primary: policy,
			now: (): bigint => clock.now
		});
		const payments = innards(service).payments as unknown as AssetPayments;
		const { price } = (
			payments as unknown as {
				options: { price: lightning.RfqServerOptions['price'] };
			}
		).options;
		// It prices by its policy: at the bid, less than the mid.
		const answer = price(KEY, asking(1)) as lightning.AssetQuotePrice;
		expect(answer.assetRate.coefficient < MID.coefficient).to.equal(true);
		payments.quotes.put(issued(0x51, { units: 150n }), 'local');
		const hooks = host.attachment.auxiliaryChannels;
		expect(hooks.prepareForward!(toQuote(5n))).to.have.keys([
			'outgoingChannel',
			'outgoingHtlc'
		]);
		service.close();
		// A second ask is answered once the primary stopped; a new forward
		// is not taken.
		expect(hooks.prepareForward!(toQuote(5n))).to.have.keys([
			'outgoingChannel',
			'outgoingHtlc'
		]);
		expect(codeOf(() => hooks.prepareForward!(toQuote(6n)))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		// Started again as a wallet that only pays and is paid, it takes none.
		const plainly = host.start(wallet, { fetchProvenance });
		expect(codeOf(() => hooks.prepareForward!(toQuote(7n)))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		plainly.close();
		host.close();
	});

	it("hands the started primary's policy to the forward of a part, and none once it stopped: a part is then answered again from its reservation, and a new one is not taken", () => {
		const { host, clock } = hosted();
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			forwarding: true,
			primary: partPolicy(),
			now: (): bigint => clock.now
		});
		const payments = innards(service).payments as unknown as AssetPayments;
		keepPartQuote(payments);
		const hooks = host.attachment.auxiliaryChannels;
		const first = hooks.prepareForward!(partOf(5n, HALF));
		expect(first).to.have.keys(['outgoingChannel', 'outgoingHtlc']);
		expect(hooks.prepareForward!(partOf(6n, HALF))).to.have.keys([
			'outgoingChannel',
			'outgoingHtlc'
		]);
		expect(codeOf(() => hooks.prepareForward!(partOf(7n, 600_000n)))).to.equal(
			'ERR_BEIGNET_LN_PRICE_BOUND'
		);
		service.close();
		expect(hooks.prepareForward!(partOf(5n, HALF))).to.deep.equal(first);
		expect(codeOf(() => hooks.prepareForward!(partOf(7n, 600_000n)))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		host.close();
	});

	it("says the end of each leg of a forward to the host's onEvent", async () => {
		const { host, clock } = hosted();
		const events: AssetLightningEvent[] = [];
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			forwarding: true,
			primary: policy,
			now: (): bigint => clock.now,
			onEvent: (event): number => events.push(event)
		});
		host.attachment.auxiliaryChannels.onForwardLegResolved!(
			ended('outgoing', 'failed')
		);
		await tick();
		await tick();
		expect(events).to.deep.equal([
			{
				type: 'forward',
				incomingChannelId: IN,
				incomingHtlcId: 5n,
				paymentHash: HASH,
				leg: 'outgoing',
				outcome: 'failed',
				onChain: false
			}
		]);
		service.close();
		host.close();
	});
});
