import { expect } from 'chai';
import { isTapError, lightning, rfq, type TapError } from '../../src';
const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const assetId = Buffer.alloc(32, 2),
	id = Buffer.alloc(32, 3),
	hash = Buffer.alloc(32, 4);
const accepted = (rate = 100_000_000_000n): rfq.AcceptedQuote => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 100n
	};
	return new rfq.QuoteSession(peer, request, 100n).receive(
		peer,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry: 200n,
			signature: Buffer.alloc(64),
			inAssetRate: { coefficient: rate, scale: 0 },
			outAssetRate: rfq.BTC_RATE
		}),
		100n
	) as rfq.AcceptedQuote;
};
interface Setup {
	quotes: lightning.QuoteBook;
	invoices: lightning.AssetInvoiceBook;
	context: lightning.IncomingAssetValue;
}
describe('native asset invoice settlement policy', () => {
	const setup = (rate = 100_000_000_000n, minimumParts?: number): Setup => {
		const store = new lightning.MemoryLightningStore(),
			quotes = new lightning.QuoteBook(store, { now: (): bigint => 100n }),
			invoices = new lightning.AssetInvoiceBook(store);
		const quote = accepted(rate);
		quotes.put(quote, 'peer');
		const value = rfq.unitsToMilliSatoshi(
			{ coefficient: 10n, scale: 0 },
			quote.assetRate
		);
		invoices.put({
			paymentHash: hash,
			asset: { assetId },
			amount: 10n,
			milliSatoshi: value,
			expiresAt: 200n,
			minimumParts,
			quotes: [{ peer, id, rate: quote.assetRate }]
		});
		const context: lightning.IncomingAssetValue = {
			peer,
			paymentHash: hash,
			circuit: 'channel:RECEIVED:0',
			customRecords: lightning.htlcToCustomRecords({
				balances: [{ assetId, amount: 10n }],
				rfqId: id
			}),
			declaredMilliSatoshi: value,
			wireMilliSatoshi: 354_000n,
			finalHop: true,
			now: 100n,
			group: () => undefined
		};
		return { quotes, invoices, context };
	};
	it('requires assets for an asset invoice and refuses assets for an ordinary invoice', () => {
		const { quotes, invoices, context } = setup();
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, customRecords: new Map() },
				quotes,
				invoices
			)
		).to.throw('requires an asset');
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, paymentHash: Buffer.alloc(32, 9) },
				quotes,
				invoices
			)
		).to.throw('Bitcoin invoice');
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...context,
					customRecords: new Map(),
					paymentHash: Buffer.alloc(32, 9)
				},
				quotes,
				invoices
			)
		).to.equal(354_000n);
	});
	it('prices the asset value independently from the Bitcoin carrier and persists a circuit', () => {
		const { quotes, invoices, context } = setup();
		expect(
			lightning.valueIncomingAssetPayment(context, quotes, invoices)
		).to.equal(10n);
		expect(quotes.get(peer, id)!.reservations[0].amount).to.equal('10');
		expect(
			lightning.valueIncomingAssetPayment(
				{ ...context, now: 201n },
				quotes,
				invoices
			)
		).to.equal(10n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, circuit: 'channel:RECEIVED:1', now: 201n },
				quotes,
				invoices
			)
		).to.throw('expired');
	});
	it('tops up only the invoice set shortfall and ignores arbitrary declared shard amounts', () => {
		const { quotes, invoices, context } = setup(3n);
		expect(
			lightning.valueIncomingAssetPayment(
				{ ...context, declaredMilliSatoshi: context.declaredMilliSatoshi + 1n },
				quotes,
				invoices
			)
		).to.equal(context.declaredMilliSatoshi);
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...context,
					declaredMilliSatoshi: context.declaredMilliSatoshi + 33_333_333_335n
				},
				quotes,
				invoices
			)
		).to.equal(context.declaredMilliSatoshi);
	});
	it('preserves compulsory part counts and never tops up the first shard into a complete invoice', () => {
		const { quotes, invoices, context } = setup(100_000_000_000n, 2);
		expect(invoices.get(hash)!.minimumParts).to.equal(2);
		expect(() =>
			lightning.valueIncomingAssetPayment(context, quotes, invoices)
		).to.throw('requires more accepted parts');
		expect(quotes.get(peer, id)!.reservations).to.have.length(0);
		const first = lightning.valueIncomingAssetPayment(
			{
				...context,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 9n }]
				})
			},
			quotes,
			invoices
		);
		expect(first).to.equal(9n);
		const second = lightning.valueIncomingAssetPayment(
			{
				...context,
				circuit: 'channel:RECEIVED:1',
				acceptedHtlcs: [{ circuit: context.circuit, milliSatoshi: first }],
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 1n }]
				})
			},
			quotes,
			invoices
		);
		expect(first + second).to.equal(10n);
		expect(() => setup(100_000_000_000n, 1)).to.throw('part count');
	});
	it('accumulates actual credits and applies the bounded tolerance once near the full target', () => {
		const { quotes, invoices, context } = setup(3n);
		const acceptedHtlcs: { circuit: string; milliSatoshi: bigint }[] = [];
		for (let index = 0; index < 3; index++) {
			const circuit = `channel:RECEIVED:${index}`;
			const credit = lightning.valueIncomingAssetPayment(
				{
					...context,
					circuit,
					acceptedHtlcs,
					customRecords: lightning.htlcToCustomRecords({
						rfqId: id,
						balances: [{ assetId, amount: 3n }]
					})
				},
				quotes,
				invoices
			);
			expect(credit).to.equal(index < 2 ? 100_000_000_000n : 133_333_333_333n);
			acceptedHtlcs.push({ circuit, milliSatoshi: credit });
		}
		expect(
			acceptedHtlcs.reduce((sum, shard) => sum + shard.milliSatoshi, 0n)
		).to.equal(context.declaredMilliSatoshi);
		const extra = lightning.valueIncomingAssetPayment(
			{
				...context,
				circuit: 'channel:RECEIVED:3',
				acceptedHtlcs,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: id,
					balances: [{ assetId, amount: 3n }]
				})
			},
			quotes,
			invoices
		);
		expect(extra).to.equal(100_000_000_000n);
	});
	it('never counts canceled reservations, duplicate circuits, or a replayed current shard as prior credit', () => {
		const { quotes, invoices, context } = setup(3n);
		quotes.reserve(peer, id, {
			circuit: 'canceled',
			paymentHash: hash.toString('hex'),
			assetAmount: '9',
			milliSatoshi: '300000000000'
		});
		quotes.resolve(peer, id, 'canceled', 'failed');
		const small = {
			...context,
			customRecords: lightning.htlcToCustomRecords({
				rfqId: id,
				balances: [{ assetId, amount: 1n }]
			})
		};
		expect(
			lightning.valueIncomingAssetPayment(small, quotes, invoices)
		).to.equal(33_333_333_333n);
		expect(
			lightning.valueIncomingAssetPayment(
				{
					...small,
					acceptedHtlcs: [
						{ circuit: small.circuit, milliSatoshi: 300_000_000_000n }
					]
				},
				quotes,
				invoices
			)
		).to.equal(33_333_333_333n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...small,
					acceptedHtlcs: [
						{ circuit: 'other', milliSatoshi: 100_000_000_000n },
						{ circuit: 'other', milliSatoshi: 100_000_000_000n }
					]
				},
				quotes,
				invoices
			)
		).to.throw('duplicate accepted');
	});
	it('preserves overpayment and rejects zero-credit and overflowing shard sets', () => {
		const { quotes, invoices, context } = setup(3n);
		const larger = {
			...context,
			customRecords: lightning.htlcToCustomRecords({
				rfqId: id,
				balances: [{ assetId, amount: 11n }]
			})
		};
		expect(
			lightning.valueIncomingAssetPayment(larger, quotes, invoices)
		).to.equal(366_666_666_666n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...larger,
					acceptedHtlcs: [{ circuit: 'old', milliSatoshi: 0xffffffffffffffffn }]
				},
				quotes,
				invoices
			)
		).to.throw();
		const dust = setup(200_000_000_000n);
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{
					...dust.context,
					customRecords: lightning.htlcToCustomRecords({
						rfqId: id,
						balances: [{ assetId, amount: 1n }]
					})
				},
				dust.quotes,
				dust.invoices
			)
		).to.throw('no creditable');
	});
	it('requires a locally issued exchange quote before forwarding asset value', () => {
		const { quotes, invoices, context } = setup();
		expect(() =>
			lightning.valueIncomingAssetPayment(
				{ ...context, finalHop: false },
				quotes,
				invoices
			)
		).to.throw('locally issued');
	});
	it('negotiates pinned auxiliary features and rejects missing dependencies', () => {
		expect(
			lightning.negotiateAssetFeatures(lightning.nativeAssetFeatures())
		).to.deep.equal({
			stxo: true,
			spender: true,
			negotiatedChannelConfig: true
		});
		expect(
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0xaa])]])
			)
		).to.deep.equal({
			stxo: true,
			spender: true,
			negotiatedChannelConfig: true
		});
		expect(() => lightning.negotiateAssetFeatures(new Map())).to.throw(
			'features'
		);
		expect(() =>
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0x61])]])
			)
		).to.throw('required');
		expect(() =>
			lightning.negotiateAssetFeatures(
				new Map([[65545n, Buffer.from([0, 1, 0x60])]])
			)
		).to.throw('requires STXO');
	});
});

describe('an asset HTLC valued at the amount its onion declares', () => {
	/**
	 * Units a BTC at which a 10-unit invoice has a face of 101,368,474 msat:
	 * a unit is worth some 10,137 sat.
	 */
	const RATE = 9_865n;
	const records = (units: bigint): Map<bigint, Buffer> =>
		lightning.htlcToCustomRecords({
			balances: [{ assetId, amount: units }],
			rfqId: id
		});
	/**
	 * A quote of the peer at RATE for up to 100 units and an invoice of 10
	 * under it, pinned at `hint` units a BTC when given; the context values
	 * at the declared amount.
	 */
	const setup = (
		change: { hint?: bigint; minimumParts?: number } = {}
	): Setup & { face: bigint } => {
		const store = new lightning.MemoryLightningStore(),
			quotes = new lightning.QuoteBook(store, { now: (): bigint => 100n }),
			invoices = new lightning.AssetInvoiceBook(store);
		const quote = accepted(RATE);
		quotes.put(quote, 'peer');
		const pinned =
			change.hint === undefined
				? quote.assetRate
				: { coefficient: change.hint, scale: 0 };
		const face = rfq.unitsToMilliSatoshi(
			{ coefficient: 10n, scale: 0 },
			pinned
		);
		invoices.put({
			paymentHash: hash,
			asset: { assetId },
			amount: 10n,
			milliSatoshi: face,
			expiresAt: 200n,
			minimumParts: change.minimumParts,
			quotes: [{ peer, id, rate: pinned }]
		});
		const context: lightning.IncomingAssetValue = {
			peer,
			paymentHash: hash,
			circuit: 'channel:RECEIVED:0',
			customRecords: records(10n),
			declaredMilliSatoshi: face,
			wireMilliSatoshi: 354_000n,
			finalHop: true,
			now: 100n,
			group: () => undefined,
			valueAtDeclared: true
		};
		return { quotes, invoices, context, face };
	};
	/** What an HTLC of `units` on `circuit` that declares `declared` is valued at. */
	const value = (
		all: Setup,
		units: bigint,
		declared: bigint,
		circuit = 'channel:RECEIVED:0',
		more: Partial<lightning.IncomingAssetValue> = {}
	): bigint =>
		lightning.valueIncomingAssetPayment(
			{
				...all.context,
				customRecords: records(units),
				declaredMilliSatoshi: declared,
				circuit,
				...more
			},
			all.quotes,
			all.invoices
		);
	const held = (all: Setup): (string | undefined)[][] =>
		all.quotes
			.get(peer, id)!
			.reservations.map((reservation) => [
				reservation.circuit,
				reservation.assetAmount,
				reservation.milliSatoshi,
				reservation.state
			]);

	it('values an HTLC at its declared amount, the whole or a part, and reserves its units at the rate as without the option', () => {
		const all = setup();
		expect(all.face).to.equal(101_368_474n);
		expect(value(all, 10n, all.face, 'c:0')).to.equal(all.face);
		// A part declaring more than its units are worth at the rate, by less
		// than a unit.
		expect(value(all, 3n, 40_547_389n, 'c:1')).to.equal(40_547_389n);
		// One declaring less than its units are worth: what it declares.
		expect(value(all, 2n, 20_000_000n, 'c:2')).to.equal(20_000_000n);
		expect(held(all)).to.deep.equal([
			['c:0', '10', '101368474', 'reserved'],
			['c:1', '3', '30410542', 'reserved'],
			['c:2', '2', '20273694', 'reserved']
		]);
	});

	it('refuses an HTLC whose units are fewer than its declared amount comes to at the rate, rounded down, and a declared amount of nothing, and reserves nothing', () => {
		const all = setup();
		expect(() => value(all, 3n, 40_547_390n)).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		expect(() => value(all, 2n, 30_410_543n)).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		// At this rate the face comes back as 9.99999996 units, 9 rounded
		// down: 8 do not cover it.
		expect(() => value(all, 8n, all.face)).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		let nothing: unknown;
		try {
			value(all, 10n, 0n);
		} catch (error) {
			nothing = error;
		}
		expect(isTapError(nothing)).to.equal(true);
		expect(all.quotes.get(peer, id)!.reservations).to.deep.equal([]);
	});

	it('takes 9 units that declare the face of a 10-unit invoice where the face comes back as 9 units rounded down, as the check of one HTLC without the option does', () => {
		const all = setup();
		expect(value(all, 9n, all.face, 'c:9')).to.equal(all.face);
		expect(held(all)).to.deep.equal([['c:9', '9', '91231626', 'reserved']]);
	});

	it("takes the rate units are credited at, the higher of the quote's and the invoice's pinned one, for the units a declared amount needs", () => {
		// The invoice pinned twice the quote's units a BTC: a unit is worth
		// half, and 30,410,542 msat need 5 units where at the quote's rate 3
		// would do.
		const pinned = setup({ hint: 19_730n });
		expect(() => value(pinned, 4n, 30_410_542n)).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		expect(value(pinned, 5n, 30_410_542n, 'c:1')).to.equal(30_410_542n);
		expect(value(setup(), 3n, 30_410_542n)).to.equal(30_410_542n);
	});

	it('ignores the parts accepted before it and the parts an invoice compels', () => {
		const all = setup();
		// Without the option the set allowance would top this part up to
		// the face.
		expect(
			value(all, 2n, 20_273_694n, 'c:0', {
				acceptedHtlcs: [
					{ circuit: 'a', milliSatoshi: 40_547_389n },
					{ circuit: 'b', milliSatoshi: 30_410_542n }
				]
			})
		).to.equal(20_273_694n);
		const compelled = setup({ minimumParts: 2 });
		expect(value(compelled, 10n, compelled.face)).to.equal(compelled.face);
	});

	it('never lets parts of 3, 2 and 2 units reach a 10-unit invoice: what each declares is worth no more than its units cover', () => {
		const all = setup();
		const most = [
			value(all, 3n, 40_547_389n, 'p:0'),
			value(all, 2n, 30_410_542n, 'p:1'),
			value(all, 2n, 30_410_542n, 'p:2')
		];
		const total = most.reduce((sum, credit) => sum + credit, 0n);
		expect(total).to.equal(101_368_473n);
		expect(total < all.face).to.equal(true);
		// A millisatoshi more on any part is a unit more than it carries.
		expect(() => value(all, 3n, 40_547_390n, 'p:3')).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		expect(() => value(all, 2n, 30_410_543n, 'p:4')).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
	});

	it('gives an HTLC asked again the same value and its one reservation, also past the expiry of the quote', () => {
		const all = setup();
		expect(value(all, 3n, 40_547_389n, 'c:1')).to.equal(40_547_389n);
		expect(value(all, 3n, 40_547_389n, 'c:1')).to.equal(40_547_389n);
		expect(value(all, 3n, 40_547_389n, 'c:1', { now: 201n })).to.equal(
			40_547_389n
		);
		expect(() => value(all, 3n, 40_547_389n, 'c:2', { now: 201n })).to.throw(
			'expired'
		);
		expect(held(all)).to.deep.equal([['c:1', '3', '30410542', 'reserved']]);
	});

	it('prices parts of 3, 2 and 2 units without the option as today: the set allowance tops the third up to the face', () => {
		const all = setup();
		const { valueAtDeclared: _on, ...plain } = all.context;
		const before: { circuit: string; milliSatoshi: bigint }[] = [];
		const credits = [3n, 2n, 2n].map((units, index) => {
			const circuit = `p:${index}`;
			const credit = lightning.valueIncomingAssetPayment(
				{
					...plain,
					circuit,
					customRecords: records(units),
					acceptedHtlcs: [...before]
				},
				all.quotes,
				all.invoices
			);
			before.push({ circuit, milliSatoshi: credit });
			return credit;
		});
		expect(credits).to.deep.equal([30_410_542n, 20_273_694n, 50_684_238n]);
		expect(credits.reduce((sum, credit) => sum + credit, 0n)).to.equal(
			all.face
		);
	});
});

const groupKey = Buffer.from(
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
	'hex'
);
const rate = { coefficient: 100_000_000_000n, scale: 0 };
const invoice = (
	change: Partial<lightning.AssetInvoice> = {}
): lightning.AssetInvoice => ({
	paymentHash: hash,
	asset: { assetId },
	amount: 10n,
	milliSatoshi: 10n,
	expiresAt: 200n,
	quotes: [{ peer, id, rate }],
	...change
});
/** A quote this node issued to a peer that pays an invoice with assets. */
const sold = (unitsPerBtc = 100_000_000_000n): rfq.AcceptedQuote => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: rfq.TransferType.PayInvoice,
		expiry: 200n,
		inAsset: { assetId: Buffer.alloc(32) },
		outAsset: { assetId },
		maxInAsset: 100_000_000_000n
	};
	return new rfq.QuoteSession(peer, request, 100n).receive(
		peer,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id,
			expiry: 200n,
			signature: Buffer.alloc(64),
			inAssetRate: rfq.BTC_RATE,
			outAssetRate: { coefficient: unitsPerBtc, scale: 0 }
		}),
		100n
	) as rfq.AcceptedQuote;
};
const forwarded = (
	quote: rfq.AcceptedQuote,
	origin: lightning.QuoteOrigin,
	units = 10n
): {
	quotes: lightning.QuoteBook;
	invoices: lightning.AssetInvoiceBook;
	context: lightning.IncomingAssetValue;
} => {
	const store = new lightning.MemoryLightningStore();
	const quotes = new lightning.QuoteBook(store, { now: (): bigint => 100n });
	quotes.put(quote, origin);
	return {
		quotes,
		invoices: new lightning.AssetInvoiceBook(store),
		context: {
			peer,
			paymentHash: hash,
			circuit: 'channel:RECEIVED:0',
			customRecords: lightning.htlcToCustomRecords({
				balances: [{ assetId, amount: units }],
				rfqId: id
			}),
			declaredMilliSatoshi: 0n,
			wireMilliSatoshi: 354_000n,
			finalHop: false,
			now: 100n,
			group: () => undefined
		}
	};
};

describe('asset invoice book', () => {
	let store: lightning.MemoryLightningStore;
	let book: lightning.AssetInvoiceBook;
	beforeEach(() => {
		store = new lightning.MemoryLightningStore();
		book = new lightning.AssetInvoiceBook(store);
	});

	it('refuses a capacity out of range and an invoice over it', () => {
		for (const maximum of [0, 1.5, 65537])
			expect(() => new lightning.AssetInvoiceBook(store, maximum)).to.throw(
				'ERR_LIGHTNING_STORAGE'
			);
		const one = new lightning.AssetInvoiceBook(store, 1);
		one.put(invoice());
		// The same terms again are a replay, other terms are not.
		one.put(invoice());
		expect(() => one.put(invoice({ amount: 11n }))).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
		expect(() =>
			one.put(invoice({ paymentHash: Buffer.alloc(32, 5) }))
		).to.throw('ERR_LIGHTNING_TOO_MANY_REQUESTS');
	});

	it('refuses invalid invoice terms', () => {
		for (const change of [
			{ paymentHash: Buffer.alloc(31) },
			{ amount: 0n },
			{ milliSatoshi: 0n },
			{ quotes: [] },
			{ quotes: Array.from({ length: 51 }, () => ({ peer, id, rate })) },
			{ minimumParts: 1.5 },
			{ minimumParts: 65 },
			{ minimumParts: 11 },
			{ minimumParts: 3, milliSatoshi: 2n },
			{ asset: { assetId: Buffer.alloc(31) } },
			{ quotes: [{ peer, id: Buffer.alloc(31), rate }] },
			{ quotes: [{ peer, id, rate: { coefficient: 0n, scale: 0 } }] }
		] as Partial<lightning.AssetInvoice>[])
			expect(() => book.put(invoice(change)), Object.keys(change)[0]).to.throw(
				'ERR_LIGHTNING_INVALID_INVOICE'
			);
		expect(() => book.put(invoice({ amount: 1n << 64n }))).to.throw(
			'ERR_RFQ_OVERFLOW'
		);
		expect(() => book.get(Buffer.alloc(31))).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
	});

	it('keeps an invoice for a group and for parts, and lists, prunes and removes', () => {
		book.put(invoice({ asset: { groupKey }, minimumParts: 2 }));
		book.put(invoice({ paymentHash: Buffer.alloc(32, 5) }));
		const stored = book.get(hash)!;
		expect(stored.asset.groupKey!.equals(groupKey)).to.equal(true);
		expect(stored.minimumParts).to.equal(2);
		expect(stored.quotes[0].rate).to.deep.equal(rate);
		expect(book.list().length).to.equal(2);
		expect(book.get(Buffer.alloc(32, 6))).to.equal(undefined);
		expect(() =>
			book.prune((() => Promise.resolve(true)) as unknown as () => boolean)
		).to.throw('ERR_LIGHTNING_INVALID_STATE');
		expect(book.list().length).to.equal(2);
		expect(book.prune((one) => one.paymentHash.equals(hash))).to.equal(1);
		expect(book.get(hash)).to.equal(undefined);
		book.remove(Buffer.alloc(32, 5));
		expect(book.list()).to.deep.equal([]);
	});

	it('reads a corrupt stored invoice as a storage error that keeps its cause', () => {
		book.put(invoice());
		const key = `lightning/invoice/${hash.toString('hex')}`;
		const good = store.transaction((tx) => tx.get(key))!;
		for (const [value, cause] of [
			['{', 'SyntaxError'],
			[JSON.stringify({ ...JSON.parse(good), version: 2 }), 'unknown schema'],
			[JSON.stringify({ ...JSON.parse(good), quotes: {} }), 'unknown schema'],
			[
				JSON.stringify({ ...JSON.parse(good), paymentHash: 'zz' }),
				'unknown schema'
			],
			[good.replace('{', '{ '), 'canonical form'],
			[JSON.stringify({ ...JSON.parse(good), amount: '0' }), 'invalid asset']
		]) {
			store.transaction((tx) => tx.put(key, value));
			let failure: unknown;
			try {
				book.get(hash);
			} catch (error) {
				failure = error;
			}
			expect(isTapError(failure, 'ERR_LIGHTNING_STORAGE'), value).to.equal(
				true
			);
			expect(String((failure as TapError).cause)).to.include(cause);
		}
		expect(() => book.list()).to.throw('ERR_LIGHTNING_STORAGE');
	});
});

describe('asset HTLC valuation guards', () => {
	const setup = (
		change: Partial<lightning.AssetInvoice> = {}
	): ReturnType<typeof forwarded> => {
		const all = forwarded(accepted(), 'peer');
		all.invoices.put(invoice(change));
		all.context.finalHop = true;
		return all;
	};
	const value = (
		all: ReturnType<typeof forwarded>,
		change: Partial<lightning.IncomingAssetValue> = {}
	): bigint =>
		lightning.valueIncomingAssetPayment(
			{ ...all.context, ...change },
			all.quotes,
			all.invoices
		);
	const records = (htlc: Partial<lightning.AssetHtlc>): Map<bigint, Buffer> =>
		lightning.htlcToCustomRecords({
			balances: [{ assetId, amount: 10n }],
			rfqId: id,
			...htlc
		});

	it('refuses an asset HTLC with no quote, an unknown quote or other assets', () => {
		const all = setup();
		expect(() =>
			value(all, { customRecords: records({ rfqId: undefined }) })
		).to.throw('ERR_LIGHTNING_INVALID_INVOICE');
		expect(() =>
			value(all, { customRecords: records({ rfqId: Buffer.alloc(32, 9) }) })
		).to.throw('ERR_LIGHTNING_QUOTE_NOT_FOUND');
		expect(() =>
			value(all, {
				customRecords: records({
					balances: [{ assetId: Buffer.alloc(32, 9), amount: 10n }]
				})
			})
		).to.throw('ERR_LIGHTNING_ASSET_MISMATCH');
		// A Bitcoin HTLC that names a quote is not a Bitcoin payment either.
		expect(() =>
			value(all, {
				paymentHash: Buffer.alloc(32, 9),
				customRecords: records({ balances: [] })
			})
		).to.throw('ERR_LIGHTNING_INVALID_INVOICE');
		expect(all.quotes.get(peer, id)!.reservations).to.deep.equal([]);
	});

	it('refuses an invoice that expired, names another asset or another quote', () => {
		expect(() => value(setup({ expiresAt: 100n }))).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
		expect(() =>
			value(setup({ asset: { assetId: Buffer.alloc(32, 9) } }))
		).to.throw('ERR_LIGHTNING_INVALID_INVOICE');
		expect(() =>
			value(setup({ quotes: [{ peer, id: Buffer.alloc(32, 9), rate }] }))
		).to.throw('does not authorize');
	});

	it('credits at the worse of the invoice rate and the quote rate', () => {
		// The invoice was written at twice as many units per BTC as the quote,
		// so a unit is worth half and ten units are worth five millisatoshis.
		const all = setup({
			quotes: [{ peer, id, rate: { coefficient: 200_000_000_000n, scale: 0 } }],
			milliSatoshi: 5n
		});
		expect(value(all)).to.equal(5n);
		// A better invoice rate than the quote does not raise the credit.
		const generous = setup({
			quotes: [{ peer, id, rate: { coefficient: 50_000_000_000n, scale: 0 } }]
		});
		expect(value(generous)).to.equal(10n);
	});

	it('bounds and checks the shards already accepted', () => {
		const all = setup();
		expect(() =>
			value(all, {
				acceptedHtlcs: Array.from({ length: 65536 }, (_, index) => ({
					circuit: `c${index}`,
					milliSatoshi: 1n
				}))
			})
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
		expect(() =>
			value(all, { acceptedHtlcs: [{ circuit: '', milliSatoshi: 1n }] })
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
		expect(() =>
			value(all, { acceptedHtlcs: [{ circuit: 'old', milliSatoshi: 0n }] })
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
	});

	it('forwards only against a quote this node issued to pay an invoice', () => {
		// A quote a peer issued to this node.
		expect(() => value(forwarded(accepted(), 'peer'))).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
		expect(() => value(forwarded(sold(), 'peer'))).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
		// A quote this node issued so the peer can receive assets: it prices
		// what this node sends, so an HTLC from that peer cannot use it.
		const wrongWay = forwarded(accepted(), 'local');
		expect(() => value(wrongWay)).to.throw(
			'forwarding requires a locally issued quote to pay an invoice'
		);
		expect(wrongWay.quotes.get(peer, id)!.reservations).to.deep.equal([]);
		// The quote for the direction of the HTLC.
		const all = forwarded(sold(), 'local');
		expect(value(all)).to.equal(10n);
		const [held] = all.quotes.get(peer, id)!.reservations;
		expect(held).to.include({
			circuit: 'channel:RECEIVED:0',
			amount: '10',
			assetAmount: '10',
			milliSatoshi: '10',
			state: 'reserved'
		});
		// The same HTLC again is a replay and reserves nothing more.
		expect(value(all)).to.equal(10n);
		expect(all.quotes.get(peer, id)!.reservations.length).to.equal(1);
	});

	it('reserves the smallest payment that buys the forwarded units', () => {
		// Three units per BTC: one unit is credited 33_333_333_333 msat, and
		// the payer needs one more millisatoshi to be sold a whole unit.
		const all = forwarded(sold(3n), 'local', 1n);
		expect(value(all)).to.equal(33_333_333_333n);
		expect(all.quotes.get(peer, id)!.reservations[0]).to.include({
			assetAmount: '1',
			milliSatoshi: '33333333334',
			amount: '33333333334'
		});
		// Two units are over what the quote covers.
		expect(() => value(forwarded(sold(3n), 'local', 4n))).to.throw(
			'ERR_LIGHTNING_QUOTE_EXHAUSTED'
		);
	});

	it('reads the asset channel features of a peer', () => {
		const features = (...bytes: number[]): Map<bigint, Buffer> =>
			new Map([[lightning.AUXILIARY_FEATURES_RECORD, Buffer.from(bytes)]]);
		// Optional STXO alone, with the negotiated channel parameters.
		expect(
			lightning.negotiateAssetFeatures(features(0, 1, 0x88))
		).to.deep.equal({
			stxo: true,
			spender: false,
			negotiatedChannelConfig: true
		});
		expect(() =>
			lightning.negotiateAssetFeatures(features(0, 1, 0x0c))
		).to.throw('ERR_LIGHTNING_UNSUPPORTED_HOST');
		for (const bytes of [[0], [0, 2, 0x68], Array(259).fill(0)])
			expect(() =>
				lightning.negotiateAssetFeatures(features(...bytes))
			).to.throw('ERR_LIGHTNING_INVALID_RECORD');
	});

	it('takes a peer that signals neither way of deriving the first commitment only when told it uses the negotiated configs', () => {
		const features = (...bytes: number[]): Map<bigint, Buffer> =>
			new Map([[lightning.AUXILIARY_FEATURES_RECORD, Buffer.from(bytes)]]);
		const assumed = { assumeNegotiatedChannelConfig: true };
		// Lightning Terminal v0.17.11 sends bits 1, 3 and 5, and neither 6 nor 7.
		const litd = features(0, 1, 0x2a);
		expect(() => lightning.negotiateAssetFeatures(litd)).to.throw(
			'legacy initial asset commitment parameters'
		);
		expect(() =>
			lightning.negotiateAssetFeatures(litd, {
				assumeNegotiatedChannelConfig: false
			})
		).to.throw('ERR_LIGHTNING_UNSUPPORTED_HOST');
		expect(lightning.negotiateAssetFeatures(litd, assumed)).to.deep.equal({
			stxo: true,
			spender: true,
			negotiatedChannelConfig: true
		});
		// Nothing else is assumed: bits it does not set are not taken, and a
		// required bit this side lacks or a spender without STXO still ends it.
		expect(
			lightning.negotiateAssetFeatures(features(0, 1, 0x02), assumed)
		).to.deep.equal({
			stxo: false,
			spender: false,
			negotiatedChannelConfig: true
		});
		expect(() =>
			lightning.negotiateAssetFeatures(features(0, 1, 0x01), assumed)
		).to.throw('unsupported required asset feature 0');
		expect(() =>
			lightning.negotiateAssetFeatures(features(0, 1, 0x20), assumed)
		).to.throw('spender feature requires STXO');
		expect(() => lightning.negotiateAssetFeatures(new Map(), assumed)).to.throw(
			'ERR_LIGHTNING_INVALID_RECORD'
		);
	});
});
