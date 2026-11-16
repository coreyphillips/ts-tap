import { expect } from 'chai';
import { lightning, rfq } from '../../src';

const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const otherPeer = Buffer.from(
	'0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const id = Buffer.alloc(32, 1);
const assetId = Buffer.alloc(32, 2);
const accepted = (rate = 100_000_000_000n): rfq.AcceptedQuote => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 10n
	};
	const accept: rfq.QuoteAccept = {
		version: 1,
		id,
		expiry: 190n,
		signature: Buffer.alloc(64),
		inAssetRate: { coefficient: rate, scale: 0 },
		outAssetRate: rfq.BTC_RATE
	};
	const session = new rfq.QuoteSession(peer, request, 100n);
	return session.receive(
		peer,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept(accept),
		100n
	) as rfq.AcceptedQuote;
};
const reservation = (
	circuit: string,
	units: bigint,
	msat = units
): Omit<lightning.QuoteReservation, 'state' | 'amount'> => ({
	circuit,
	paymentHash: '03'.repeat(32),
	assetAmount: units.toString(),
	milliSatoshi: msat.toString()
});

describe('durable native Lightning quote book', () => {
	let store: lightning.MemoryLightningStore;
	let book: lightning.QuoteBook;
	let now: bigint;
	beforeEach(() => {
		store = new lightning.MemoryLightningStore();
		now = 100n;
		book = new lightning.QuoteBook(store, { now: (): bigint => now });
		book.put(accepted(), 'peer');
	});
	it('preserves reservations across reconstruction and exact request replay', () => {
		book.reserve(peer, id, reservation('channel:1', 6n));
		book = new lightning.QuoteBook(store, { now: (): bigint => now });
		book.put(accepted(), 'peer');
		expect(book.reserve(peer, id, reservation('channel:1', 6n)).state).to.equal(
			'reserved'
		);
		expect(() => book.reserve(peer, id, reservation('channel:2', 5n))).to.throw(
			'capacity'
		);
		expect(() => book.reserve(peer, id, reservation('channel:1', 5n))).to.throw(
			'reused'
		);
		expect(() => book.get(otherPeer, id)).not.to.throw();
		expect(book.get(otherPeer, id)).to.equal(undefined);
	});
	it('releases only failed reservations and never reuses a settled budget', () => {
		book.reserve(peer, id, reservation('channel:1', 6n));
		book.resolve(peer, id, 'channel:1', 'failed');
		expect(() => book.reserve(peer, id, reservation('channel:1', 6n))).to.throw(
			'failed'
		);
		book.reserve(peer, id, reservation('channel:2', 10n));
		book.resolve(peer, id, 'channel:2', 'settled');
		expect(() => book.resolve(peer, id, 'channel:2', 'failed')).to.throw(
			'terminal'
		);
		expect(() => book.reserve(peer, id, reservation('channel:3', 1n))).to.throw(
			'capacity'
		);
	});
	it('retains expired unresolved reservations for recovery', () => {
		book.reserve(peer, id, reservation('channel:1', 6n));
		now = 201n;
		expect(book.prune()).to.equal(0);
		expect(book.reserve(peer, id, reservation('channel:1', 6n)).state).to.equal(
			'reserved'
		);
		expect(() => book.reserve(peer, id, reservation('channel:2', 1n))).to.throw(
			'expired'
		);
		book.resolve(peer, id, 'channel:1', 'failed');
		expect(book.prune()).to.equal(1);
	});
	it('releases only an exact never-admitted reservation and allows its unused circuit to retry', () => {
		book.reserve(peer, id, reservation('unused:0', 6n));
		expect(() =>
			book.releaseUnadmitted(peer, id, 'unused:0', '09'.repeat(32))
		).to.throw('no longer matches');
		expect(book.get(peer, id)!.reservations).to.have.length(1);
		book.releaseUnadmitted(peer, id, 'unused:0', '03'.repeat(32));
		expect(book.get(peer, id)!.reservations).to.have.length(0);
		book.reserve(peer, id, {
			...reservation('unused:0', 10n),
			paymentHash: '04'.repeat(32)
		});
		book.resolve(peer, id, 'unused:0', 'settled');
		expect(() =>
			book.releaseUnadmitted(peer, id, 'unused:0', '04'.repeat(32))
		).to.throw('no longer matches');
	});
	it('retains an expired accept until its original request also expires', () => {
		now = 195n;
		expect(book.prune()).to.equal(0);
		now = 200n;
		expect(book.prune()).to.equal(1);
	});
	it('does not reverse a rounded buy conversion', () => {
		const other = new lightning.QuoteBook(
			new lightning.MemoryLightningStore(),
			{ now: (): bigint => now }
		);
		other.put(accepted(3n), 'peer');
		expect(
			other.reserve(peer, id, reservation('channel:1', 1n, 33_333_333_333n))
				.assetAmount
		).to.equal('1');
		expect(() =>
			other.reserve(peer, id, reservation('channel:2', 1n, 33_333_333_334n))
		).to.throw('price');
	});
	it('binds invoice valuation to the authenticated peer and actual asset', () => {
		const quote = book.get(peer, id)!;
		const params = {
			quote,
			peer,
			expectedAsset: { assetId },
			group: (): undefined => undefined,
			now,
			htlc: { rfqId: id, balances: [{ assetId, amount: 4n }] }
		};
		expect(lightning.valueAssetHtlc(params)).to.equal(4n);
		expect(() =>
			lightning.valueAssetHtlc({ ...params, peer: otherPeer })
		).to.throw('peer');
		expect(() =>
			lightning.valueAssetHtlc({
				...params,
				expectedAsset: { assetId: Buffer.alloc(32, 4) }
			})
		).to.throw('asset');
		expect(() =>
			lightning.valueAssetHtlc({
				...params,
				htlc: { balances: params.htlc.balances }
			})
		).to.throw('quote');
	});
	it('rolls back throwing or asynchronous transactions and invalidates escaped handles', () => {
		let escaped!: lightning.LightningStoreTransaction;
		expect(() =>
			store.transaction((tx) => {
				tx.put('x', 'bad');
				throw new Error('stop');
			})
		).to.throw('stop');
		expect(() =>
			store.transaction((tx) => {
				tx.put('x', 'bad');
				return Promise.resolve();
			})
		).to.throw('synchronous');
		store.transaction((tx) => {
			escaped = tx;
			expect(tx.get('x')).to.equal(undefined);
			tx.put('x', 'good');
		});
		expect(() => escaped.get('x')).to.throw('ended');
		expect(store.transaction((tx) => tx.get('x'))).to.equal('good');
	});
});

const groupKey = Buffer.from(
	'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
	'hex'
);
/** A quote with any peer, ID, direction and price. */
const quoted = (
	options: {
		peer?: Buffer;
		id?: Buffer;
		sell?: boolean;
		rate?: bigint;
		max?: bigint;
		asset?: rfq.AssetSpecifier;
	} = {}
): rfq.AcceptedQuote => {
	const quoteId = options.id ?? id;
	const from = options.peer ?? peer;
	const asset = options.asset ?? { assetId };
	const bitcoin = { assetId: Buffer.alloc(32) };
	const rate = { coefficient: options.rate ?? 100_000_000_000n, scale: 0 };
	const request: rfq.QuoteRequest = {
		version: 1,
		id: quoteId,
		transferType: options.sell
			? rfq.TransferType.PayInvoice
			: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: options.sell ? bitcoin : asset,
		outAsset: options.sell ? asset : bitcoin,
		maxInAsset: options.max ?? 10n
	};
	return new rfq.QuoteSession(from, request, 100n).receive(
		from,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id: quoteId,
			expiry: 190n,
			signature: Buffer.alloc(64),
			inAssetRate: options.sell ? rfq.BTC_RATE : rate,
			outAssetRate: options.sell ? rate : rfq.BTC_RATE
		}),
		100n
	) as rfq.AcceptedQuote;
};
const storageKey = (from: Buffer, quoteId: Buffer): string =>
	`tap/quotes/${from.toString('hex')}/${quoteId.toString('hex')}`;

describe('quote book guards', () => {
	let store: lightning.MemoryLightningStore;
	let book: lightning.QuoteBook;
	beforeEach(() => {
		store = new lightning.MemoryLightningStore();
		book = new lightning.QuoteBook(store, { now: (): bigint => 100n });
		book.put(quoted(), 'peer');
	});

	it('refuses limits out of range, an unknown origin and a quote over the limit', () => {
		for (const options of [
			{ maxQuotes: 0 },
			{ maxQuotes: 65537 },
			{ maxReservationsPerQuote: 1.5 }
		])
			expect(() => new lightning.QuoteBook(store, options)).to.throw(
				'ERR_LIGHTNING_STORAGE'
			);
		expect(() =>
			book.put(quoted(), 'neither' as lightning.QuoteOrigin)
		).to.throw('ERR_LIGHTNING_STORAGE');
		const small = new lightning.QuoteBook(store, {
			now: (): bigint => 100n,
			maxQuotes: 1
		});
		// The stored quote is returned as it is, and a second one has no room.
		expect(small.put(quoted(), 'peer').id).to.equal(id.toString('hex'));
		expect(() =>
			small.put(quoted({ id: Buffer.alloc(32, 9) }), 'peer')
		).to.throw('ERR_LIGHTNING_TOO_MANY_REQUESTS');
		expect(() => book.put(quoted(), 'local')).to.throw(
			'ERR_LIGHTNING_QUOTE_CONFLICT'
		);
		expect(() => book.put(quoted({ rate: 5n }), 'peer')).to.throw(
			'ERR_LIGHTNING_QUOTE_CONFLICT'
		);
	});

	it('bounds the quotes one peer holds that were issued at its request, and never refuses an asked-for quote because of them', () => {
		const now = 100n;
		const fresh = new lightning.MemoryLightningStore();
		const bounded = new lightning.QuoteBook(fresh, {
			now: (): bigint => now,
			maxQuotes: 10
		});
		expect(lightning.MAX_ISSUED_QUOTES_PER_PEER).to.equal(8);
		// The peer picks the IDs and asks as often as it likes.
		for (let i = 0; i < 8; i++)
			bounded.put(quoted({ id: Buffer.alloc(32, 0x20 + i) }), 'local');
		expect(() =>
			bounded.put(quoted({ id: Buffer.alloc(32, 0x40) }), 'local')
		).to.throw('ERR_LIGHTNING_TOO_MANY_REQUESTS');
		// Asked again for one it holds, it is given the same one.
		expect(
			bounded.put(quoted({ id: Buffer.alloc(32, 0x20) }), 'local').id
		).to.equal(Buffer.alloc(32, 0x20).toString('hex'));
		// The quotes this node asked that peer for have the book's whole
		// room to themselves, issued ones or not.
		for (let i = 0; i < 10; i++)
			bounded.put(quoted({ id: Buffer.alloc(32, 0x60 + i) }), 'peer');
		expect(() =>
			bounded.put(quoted({ id: Buffer.alloc(32, 0x80) }), 'peer')
		).to.throw('quote store is full');
		expect(bounded.list()).to.have.length(18);
		// A smaller bound of the caller's is kept to.
		const two = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
			now: (): bigint => now,
			maxIssuedQuotesPerPeer: 2
		});
		two.put(quoted({ id: Buffer.alloc(32, 1) }), 'local');
		two.put(quoted({ id: Buffer.alloc(32, 2) }), 'local');
		expect(() =>
			two.put(quoted({ id: Buffer.alloc(32, 3) }), 'local')
		).to.throw('as many quotes of this node as one peer may');
		expect(
			() => new lightning.QuoteBook(fresh, { maxIssuedQuotesPerPeer: 0 })
		).to.throw('ERR_LIGHTNING_STORAGE');
	});

	it('uses the wall clock when none is given', () => {
		const live = new lightning.QuoteBook(new lightning.MemoryLightningStore());
		// The quote expired long before today, so it cannot be stored.
		expect(() => live.put(quoted(), 'peer')).to.throw('ERR_RFQ_EXPIRED');
		expect(live.list()).to.deep.equal([]);
	});

	it('lists quotes and finds one by the SCID alias of its ID', () => {
		const scid = rfq.quoteIdToScid(id);
		expect(book.list().map((quote) => quote.id)).to.deep.equal([
			id.toString('hex')
		]);
		expect(book.findByScid(scid)!.peer).to.equal(peer.toString('hex'));
		expect(book.findByScid(scid, otherPeer)).to.equal(undefined);
		expect(book.findByScid(scid + 1n)).to.equal(undefined);
		// Two peers may hold the same ID, so the alias alone names two quotes.
		book.put(quoted({ peer: otherPeer }), 'peer');
		expect(() => book.findByScid(scid)).to.throw(
			'ERR_LIGHTNING_QUOTE_CONFLICT'
		);
		expect(book.findByScid(scid, otherPeer)!.peer).to.equal(
			otherPeer.toString('hex')
		);
		expect(() => book.findByScid(-1n)).to.throw('ERR_RFQ_OVERFLOW');
	});

	it('reads a corrupt stored quote as a storage error', () => {
		const good = book.get(peer, id)!;
		const corrupt = (value: string): void =>
			store.transaction((tx) => tx.put(storageKey(peer, id), value));
		const reserved = {
			circuit: 'channel:1',
			paymentHash: '03'.repeat(32),
			amount: '1',
			assetAmount: '1',
			milliSatoshi: '1',
			state: 'reserved'
		};
		for (const value of [
			'{',
			JSON.stringify({ ...good, version: 2 }),
			JSON.stringify({ ...good, origin: 'neither' }),
			JSON.stringify({ ...good, reservations: {} }),
			JSON.stringify({ ...good, id: '00'.repeat(32) }),
			JSON.stringify({
				...good,
				reservations: [{ ...reserved, state: 'lost' }]
			}),
			JSON.stringify({ ...good, reservations: [{ ...reserved, circuit: '' }] }),
			JSON.stringify({
				...good,
				reservations: [{ ...reserved, paymentHash: 'zz' }]
			})
		]) {
			corrupt(value);
			expect(() => book.get(peer, id), value.slice(0, 40)).to.throw(
				'ERR_LIGHTNING_STORAGE'
			);
		}
		// An accept for another ID than the request it is stored with.
		const other = quoted({ id: Buffer.alloc(32, 9) });
		corrupt(
			JSON.stringify({
				...good,
				accept: rfq.encodeAccept(other.accept).toString('hex')
			})
		);
		expect(() => book.get(peer, id)).to.throw('ERR_LIGHTNING_STORAGE');
		corrupt(
			JSON.stringify({
				...good,
				reservations: [{ ...reserved, amount: '-1' }]
			})
		);
		expect(() => book.list()).to.throw('ERR_RFQ_OVERFLOW');
	});

	it('checks a reservation before it is stored', () => {
		for (const bad of [
			reservation('', 1n),
			reservation('c'.repeat(257), 1n),
			{ ...reservation('channel:1', 1n), paymentHash: 'AB'.repeat(32) }
		])
			expect(() => book.reserve(peer, id, bad)).to.throw(
				'ERR_LIGHTNING_INVALID_RECORD'
			);
		expect(() => book.reserve(peer, id, reservation('channel:1', 0n))).to.throw(
			'ERR_LIGHTNING_INVALID_AMOUNT'
		);
		expect(() =>
			book.reserve(peer, id, reservation('channel:1', 1n, 0n))
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
		expect(() =>
			book.reserve(peer, Buffer.alloc(32, 9), reservation('channel:1', 1n))
		).to.throw('ERR_LIGHTNING_QUOTE_NOT_FOUND');
		expect(() =>
			book.reserve(peer, id, {
				...reservation('channel:1', 1n),
				paymentHash: '04'.repeat(32),
				assetAmount: (1n << 64n).toString()
			})
		).to.throw('ERR_RFQ_OVERFLOW');
		const one = new lightning.QuoteBook(store, {
			now: (): bigint => 100n,
			maxReservationsPerQuote: 1
		});
		one.reserve(peer, id, reservation('channel:1', 1n));
		expect(() => one.reserve(peer, id, reservation('channel:2', 1n))).to.throw(
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		// The same circuit with another payment hash is a reuse, not a replay.
		expect(() =>
			one.reserve(peer, id, {
				...reservation('channel:1', 1n),
				paymentHash: '04'.repeat(32)
			})
		).to.throw('ERR_LIGHTNING_QUOTE_CONFLICT');
	});

	it('budgets a sell quote in millisatoshis and prices it with the sender rounding', () => {
		const sellId = Buffer.alloc(32, 7);
		// Three units per BTC: one unit needs 33_333_333_334 msat.
		const sell = quoted({
			id: sellId,
			sell: true,
			rate: 3n,
			max: 100_000_000_000n
		});
		book.put(sell, 'local');
		expect(
			lightning.quoteAssetSpecifier(sell.request).assetId!.equals(assetId)
		).to.equal(true);
		expect(lightning.quoteAssetRate(sell.request, sell.accept)).to.deep.equal({
			coefficient: 3n,
			scale: 0
		});
		expect(
			lightning.quotePaymentUnits(sell.request, sell.accept, 33_333_333_334n)
		).to.equal(1n);
		expect(() =>
			lightning.quotePaymentUnits(sell.request, sell.accept, 33_333_333_333n)
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
		const held = book.reserve(
			peer,
			sellId,
			reservation('channel:1', 1n, 33_333_333_334n)
		);
		expect(held.amount).to.equal('33333333334');
		expect(() =>
			book.reserve(peer, sellId, reservation('channel:2', 2n, 33_333_333_334n))
		).to.throw('ERR_LIGHTNING_INVALID_AMOUNT');
		expect(() =>
			book.reserve(peer, sellId, reservation('channel:2', 2n, 66_666_666_667n))
		).to.throw('ERR_LIGHTNING_QUOTE_EXHAUSTED');
		expect(
			book.reserve(peer, sellId, reservation('channel:2', 1n, 33_333_333_334n))
				.state
		).to.equal('reserved');
	});

	it('resolves and releases only a reservation it holds', () => {
		expect(() => book.resolve(peer, id, 'channel:1', 'settled')).to.throw(
			'ERR_LIGHTNING_QUOTE_NOT_FOUND'
		);
		expect(() =>
			book.resolve(peer, Buffer.alloc(32, 9), 'channel:1', 'settled')
		).to.throw('ERR_LIGHTNING_QUOTE_NOT_FOUND');
		// Releasing a circuit that was never reserved changes nothing.
		book.releaseUnadmitted(peer, id, 'channel:1', '03'.repeat(32));
		book.reserve(peer, id, reservation('channel:1', 1n));
		expect(book.resolve(peer, id, 'channel:1', 'settled').state).to.equal(
			'settled'
		);
		// Settling again is a replay and keeps the outcome.
		expect(book.resolve(peer, id, 'channel:1', 'settled').state).to.equal(
			'settled'
		);
	});

	it('values an HTLC of a grouped asset by the group of each asset ID', () => {
		const groupId = Buffer.alloc(32, 6);
		const grouped = quoted({ id: groupId, asset: { groupKey } });
		book.put(grouped, 'peer');
		const quote = book.get(peer, groupId)!;
		const member = Buffer.alloc(32, 0x21);
		const params = {
			quote,
			peer,
			expectedAsset: { groupKey },
			group: (candidate: Buffer): Buffer | undefined =>
				candidate.equals(member) ? groupKey : undefined,
			now: 100n,
			htlc: { rfqId: groupId, balances: [{ assetId: member, amount: 4n }] }
		};
		expect(lightning.valueAssetHtlc(params)).to.equal(4n);
		expect(
			lightning.balancesMatchSpecifier([], { groupKey }, params.group)
		).to.equal(false);
		// An asset ID outside the group, and one the resolver does not know.
		expect(() =>
			lightning.valueAssetHtlc({
				...params,
				htlc: {
					rfqId: groupId,
					balances: [{ assetId: Buffer.alloc(32, 0x22), amount: 4n }]
				}
			})
		).to.throw('ERR_LIGHTNING_ASSET_MISMATCH');
		expect(() => lightning.valueAssetHtlc({ ...params, now: 190n })).to.throw(
			'ERR_LIGHTNING_INVALID_INVOICE'
		);
		expect(() =>
			lightning.valueAssetHtlc({
				...params,
				htlc: { rfqId: Buffer.alloc(32, 5), balances: params.htlc.balances }
			})
		).to.throw('ERR_LIGHTNING_INVALID_INVOICE');
	});

	it('gives no value to an HTLC worth less than a millisatoshi', () => {
		const dustId = Buffer.alloc(32, 8);
		// 200_000_000_000 units per BTC: one unit is half a millisatoshi.
		book.put(quoted({ id: dustId, rate: 200_000_000_000n }), 'peer');
		expect(() =>
			lightning.valueAssetHtlc({
				quote: book.get(peer, dustId)!,
				peer,
				expectedAsset: { assetId },
				group: () => undefined,
				now: 100n,
				htlc: { rfqId: dustId, balances: [{ assetId, amount: 1n }] }
			})
		).to.throw('ERR_LIGHTNING_INVALID_INVOICE');
	});

	it('refuses a second transaction inside the first', () => {
		expect(() =>
			store.transaction(() => store.transaction(() => undefined))
		).to.throw('ERR_LIGHTNING_STORAGE');
	});
});
