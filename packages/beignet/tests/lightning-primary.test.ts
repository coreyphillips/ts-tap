import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	AssetPayments,
	primaryNodePrice,
	type PrimaryAssetPrice
} from '../src/lightning-payments';
import {
	codeOf,
	fakeBackend,
	fakeChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	startedService,
	withAssetEngine,
	type FakeChannel,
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

const units = (amount: bigint): rfq.FixedPoint => ({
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
		const target = rfq.unitsToMilliSatoshi(units(150n), bid) + 601_000n;
		const coefficient = (150n * 100_000_000_000n * 1_000n) / target;
		expect(answer.assetRate).to.deep.equal({ coefficient, scale: 3 });
		// The face covers the bid's value of the units and the carrier, and
		// a rate one step higher would not.
		const face = rfq.unitsToMilliSatoshi(units(150n), answer.assetRate);
		expect(face >= target).to.equal(true);
		expect(
			rfq.unitsToMilliSatoshi(units(150n), {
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
		expect(rfq.unitsToMilliSatoshi(units(sent), ask) >= 250_000_000n).to.equal(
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
		const face = rfq.unitsToMilliSatoshi(units(120n), answer.assetRate);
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
			['no asset', []],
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
