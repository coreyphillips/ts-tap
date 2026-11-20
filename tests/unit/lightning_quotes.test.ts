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
		// The HTLC that settled was the payment: the quote is spent.
		expect(() => book.reserve(peer, id, reservation('channel:3', 1n))).to.throw(
			'quote is spent'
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
			JSON.stringify({ ...good, spent: false }),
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

describe('a quote whose payment is over', () => {
	const alice = peer;
	const bob = otherPeer;
	type Listener = (message: lightning.PeerMessage) => void;
	interface Wallets {
		/** Alice gives the quotes, and pays Bob's invoices under them. */
		aliceBook: lightning.QuoteBook;
		/** Bob asks for them, one for each invoice he makes. */
		bobBook: lightning.QuoteBook;
		server: lightning.RfqServer;
		client: lightning.RfqClient;
		/** What Alice refused a request with. */
		errors: unknown[];
		close(): void;
	}
	/** Two wallets joined by their peer messages, on a clock that does not move. */
	const wallets = (): Wallets => {
		const now = (): bigint => 100n;
		const heard: Record<'alice' | 'bob', Listener[]> = { alice: [], bob: [] };
		const side = (
			from: Buffer,
			own: Listener[],
			other: Listener[]
		): lightning.RfqTransport => ({
			subscribe: (listener: Listener): (() => void) => {
				own.push(listener);
				return (): void => undefined;
			},
			send: (message: lightning.PeerMessage): void => {
				for (const listener of other) listener({ ...message, peer: from });
			}
		});
		const errors: unknown[] = [];
		const aliceBook = new lightning.QuoteBook(
			new lightning.MemoryLightningStore(),
			{ now }
		);
		const bobBook = new lightning.QuoteBook(
			new lightning.MemoryLightningStore(),
			{ now }
		);
		const server = new lightning.RfqServer(
			side(alice, heard.alice, heard.bob),
			aliceBook,
			{
				now,
				price: (): lightning.AssetQuotePrice => ({
					assetRate: { coefficient: 100_000_000_000n, scale: 0 },
					expiry: 190n
				}),
				onError: (error: unknown): void => {
					errors.push(error);
				}
			}
		);
		const client = new lightning.RfqClient(side(bob, heard.bob, heard.alice), {
			now
		});
		return {
			aliceBook,
			bobBook,
			server,
			client,
			errors,
			close: (): void => {
				server.close();
				client.close();
			}
		};
	};
	const invoiceQuote = (n: number): rfq.QuoteRequest => ({
		version: 1,
		id: Buffer.alloc(32, n),
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 10n
	});
	/** Bob asks Alice for the quote of invoice `n`, and keeps what she gives. */
	const asks = async (w: Wallets, n: number): Promise<string> => {
		const answer = await w.client.requestQuote(alice, invoiceQuote(n));
		if (answer.kind === 'accepted') w.bobBook.put(answer, 'peer');
		// What Alice refused with is reported after her answer left.
		await new Promise((resolve) => setImmediate(resolve));
		return answer.kind;
	};
	const offered = (n: number): string => `channel:OFFERED:${n}`;
	const received = (n: number): string => `channel:RECEIVED:${n}`;
	/** Alice pays invoice `n` with one HTLC, which settles on both sides. */
	const pays = (w: Wallets, n: number): void => {
		const quoteId = Buffer.alloc(32, n);
		w.aliceBook.reserve(bob, quoteId, reservation(offered(n), 10n));
		w.bobBook.reserve(alice, quoteId, reservation(received(n), 10n));
		w.aliceBook.resolve(bob, quoteId, offered(n), 'settled');
		w.bobBook.resolve(alice, quoteId, received(n), 'settled');
	};

	it('prices twenty invoices paid in a row between two wallets within the life of one quote', async () => {
		const w = wallets();
		for (let n = 1; n <= 20; n++) {
			expect(await asks(w, n), `invoice ${n}`).to.equal('accepted');
			pays(w, n);
		}
		expect(w.errors).to.deep.equal([]);
		// Each is spent on both sides, and is kept: the book has the room.
		for (const book of [w.aliceBook, w.bobBook]) {
			expect(book.list()).to.have.length(20);
			expect(book.list().every((quote) => quote.spent === true)).to.equal(true);
		}
		w.close();
	});

	it('still refuses the ninth quote while eight are unpaid, in flight or failed, and gives the place of one that was paid', async () => {
		const w = wallets();
		for (let n = 1; n <= 8; n++) expect(await asks(w, n)).to.equal('accepted');
		// An HTLC in flight under the first, and one that failed under the
		// second: neither invoice is paid, and both quotes still count.
		w.aliceBook.reserve(bob, Buffer.alloc(32, 1), reservation(offered(1), 10n));
		w.aliceBook.reserve(bob, Buffer.alloc(32, 2), reservation(offered(2), 10n));
		w.aliceBook.resolve(bob, Buffer.alloc(32, 2), offered(2), 'failed');
		expect(w.aliceBook.get(bob, Buffer.alloc(32, 2))!.spent).to.equal(
			undefined
		);
		expect(await asks(w, 9)).to.equal('rejected');
		expect(String(w.errors[0])).to.include('ERR_LIGHTNING_TOO_MANY_REQUESTS');
		expect(String(w.errors[0])).to.include(
			'as many quotes of this node as one peer may'
		);
		// The first is paid: one place is free, and one only.
		w.aliceBook.resolve(bob, Buffer.alloc(32, 1), offered(1), 'settled');
		expect(await asks(w, 10)).to.equal('accepted');
		expect(await asks(w, 11)).to.equal('rejected');
		// The invoice whose HTLC failed is paid by a second try, under the
		// quote it has.
		w.aliceBook.reserve(bob, Buffer.alloc(32, 2), reservation(offered(3), 10n));
		w.aliceBook.resolve(bob, Buffer.alloc(32, 2), offered(3), 'settled');
		expect(await asks(w, 12)).to.equal('accepted');
		expect(w.errors).to.have.length(2);
		w.close();
	});

	it('takes no second HTLC under a spent quote on either side, and knows the one that spent it', async () => {
		const w = wallets();
		expect(await asks(w, 1)).to.equal('accepted');
		pays(w, 1);
		const quoteId = Buffer.alloc(32, 1);
		for (const [book, other, circuit] of [
			[w.aliceBook, bob, offered(1)],
			[w.bobBook, alice, received(1)]
		] as const) {
			expect(() =>
				book.reserve(other, quoteId, reservation('channel:second', 1n))
			).to.throw('ERR_LIGHTNING_INVALID_STATE');
			expect(() =>
				book.reserve(other, quoteId, reservation('channel:second', 1n))
			).to.throw('quote is spent: the payment it priced is over');
			// Told of the HTLC that spent it again, the book answers as it did.
			expect(
				book.reserve(other, quoteId, reservation(circuit, 10n)).state
			).to.equal('settled');
			expect(book.resolve(other, quoteId, circuit, 'settled').state).to.equal(
				'settled'
			);
			expect(book.get(other, quoteId)!.reservations).to.have.length(1);
		}
		// Asked for the same quote again, Alice gives the answer she gave.
		// It is the quote that was spent, and stays so.
		await w.server.receive({
			peer: bob,
			type: rfq.RFQ_REQUEST_TYPE,
			payload: rfq.encodeRequest(invoiceQuote(1))
		});
		expect(w.aliceBook.get(bob, quoteId)!.spent).to.equal(true);
		expect(() =>
			w.aliceBook.reserve(bob, quoteId, reservation('channel:third', 1n))
		).to.throw('quote is spent');
		expect(w.errors).to.deep.equal([]);
		w.close();
	});

	it('ends a quote to pay an invoice with an HTLC that failed, and the quote of an invoice only once it is paid or cancelled', () => {
		const book = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
			now: (): bigint => 100n
		});
		// A quote to pay an invoice: the try that failed was the payment.
		const sell = Buffer.alloc(32, 0x11);
		book.put(quoted({ id: sell, sell: true }), 'peer');
		book.reserve(peer, sell, reservation('channel:1', 5n));
		book.resolve(peer, sell, 'channel:1', 'failed');
		expect(book.get(peer, sell)!.spent).to.equal(true);
		expect(() =>
			book.reserve(peer, sell, reservation('channel:2', 5n))
		).to.throw('quote is spent');
		// An HTLC that never entered the channel was no try: the quote stands.
		const kept = Buffer.alloc(32, 0x12);
		book.put(quoted({ id: kept, sell: true }), 'peer');
		book.reserve(peer, kept, reservation('channel:3', 5n));
		book.releaseUnadmitted(peer, kept, 'channel:3', '03'.repeat(32));
		expect(book.get(peer, kept)!.spent).to.equal(undefined);
		expect(
			book.reserve(peer, kept, reservation('channel:3', 5n)).state
		).to.equal('reserved');
		// The quote of an invoice outlives an HTLC that failed.
		const buy = Buffer.alloc(32, 0x13);
		book.put(quoted({ id: buy }), 'peer');
		book.reserve(peer, buy, reservation('channel:4', 10n));
		book.resolve(peer, buy, 'channel:4', 'failed');
		expect(book.get(peer, buy)!.spent).to.equal(undefined);
		book.reserve(peer, buy, reservation('channel:5', 10n));
		// Its invoice is cancelled: the quote is over, and the HTLC that was
		// in flight under it still ends as it ends.
		expect(book.spend(peer, buy)).to.equal(true);
		expect(book.spend(peer, buy)).to.equal(true);
		expect(book.get(peer, buy)!.spent).to.equal(true);
		expect(() =>
			book.reserve(peer, buy, reservation('channel:6', 1n))
		).to.throw('quote is spent');
		expect(book.resolve(peer, buy, 'channel:5', 'failed').state).to.equal(
			'failed'
		);
		// A quote the book does not hold is not one to end.
		expect(book.spend(peer, Buffer.alloc(32, 0x14))).to.equal(false);
	});

	it('keeps a spent quote only while the book has room for it', () => {
		const book = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
			now: (): bigint => 100n,
			maxQuotes: 3
		});
		for (let n = 1; n <= 3; n++)
			book.put(quoted({ id: Buffer.alloc(32, n) }), 'peer');
		const fourth = (): lightning.StoredQuote =>
			book.put(quoted({ id: Buffer.alloc(32, 4) }), 'peer');
		// Full of quotes that are live.
		expect(fourth).to.throw('quote store is full');
		// The first is spent by one HTLC while another is in flight under
		// it: it stays, for that one to end under.
		const first = Buffer.alloc(32, 1);
		book.reserve(peer, first, reservation('channel:1', 5n));
		book.reserve(peer, first, reservation('channel:2', 5n));
		book.resolve(peer, first, 'channel:1', 'settled');
		expect(fourth).to.throw('quote store is full');
		expect(book.list()).to.have.length(3);
		// With nothing in flight it makes room, and is then a quote the
		// book never held.
		book.resolve(peer, first, 'channel:2', 'settled');
		expect(fourth().id).to.equal(Buffer.alloc(32, 4).toString('hex'));
		expect(book.get(peer, first)).to.equal(undefined);
		expect(() =>
			book.reserve(peer, first, reservation('channel:3', 1n))
		).to.throw('ERR_LIGHTNING_QUOTE_NOT_FOUND');
		expect(book.list()).to.have.length(3);
	});
});

describe('reservations taken together', () => {
	const sellId = Buffer.alloc(32, 7);
	let store: lightning.MemoryLightningStore;
	let book: lightning.QuoteBook;
	let now: bigint;
	beforeEach(() => {
		store = new lightning.MemoryLightningStore();
		now = 100n;
		book = new lightning.QuoteBook(store, { now: (): bigint => now });
		// Ten units at one unit a millisatoshi, and a payment of 3 msat at
		// one unit a millisatoshi: the two legs of a forward.
		book.put(quoted(), 'local');
		book.put(quoted({ id: sellId, sell: true, max: 3n }), 'local');
	});
	const held = (quoteId: Buffer): lightning.QuoteReservation[] =>
		book.get(peer, quoteId)!.reservations;

	it('keeps both reservations of a forward in one write, and gives back the same ones when asked again', () => {
		const both = [
			{ peer, id, reservation: reservation('forward:1', 10n) },
			{ peer, id: sellId, reservation: reservation('channel:1', 3n, 3n) }
		];
		const taken = book.reserveAll(both);
		expect(taken.map((r) => [r.circuit, r.amount, r.state])).to.deep.equal([
			['forward:1', '10', 'reserved'],
			['channel:1', '3', 'reserved']
		]);
		// A second ask about the same HTLC is answered as the first was.
		expect(book.reserveAll(both)).to.deep.equal(taken);
		expect(held(id)).to.have.length(1);
		expect(held(sellId)).to.have.length(1);
		expect(book.reserveAll([])).to.deep.equal([]);
	});

	it('keeps neither when one of them is refused', () => {
		const first = { peer, id, reservation: reservation('forward:1', 10n) };
		for (const [second, code] of [
			// More than the quote's fill.
			[
				{ peer, id: sellId, reservation: reservation('channel:1', 4n, 4n) },
				'ERR_LIGHTNING_QUOTE_EXHAUSTED'
			],
			// Units the quote does not price the payment at.
			[
				{ peer, id: sellId, reservation: reservation('channel:1', 2n, 3n) },
				'ERR_LIGHTNING_INVALID_AMOUNT'
			],
			// A quote the book does not hold.
			[
				{ peer: otherPeer, id: sellId, reservation: reservation('c:1', 3n) },
				'ERR_LIGHTNING_QUOTE_NOT_FOUND'
			],
			// A circuit no reservation may have, refused before the write.
			[
				{ peer, id: sellId, reservation: reservation('', 3n) },
				'ERR_LIGHTNING_INVALID_RECORD'
			]
		] as const) {
			expect(() => book.reserveAll([first, second]), code).to.throw(code);
			expect(held(id), code).to.deep.equal([]);
			expect(held(sellId), code).to.deep.equal([]);
		}
		// Two reservations of one quote count against its fill together.
		expect(() =>
			book.reserveAll([
				{ peer, id, reservation: reservation('forward:1', 6n) },
				{ peer, id, reservation: reservation('forward:2', 5n) }
			])
		).to.throw('ERR_LIGHTNING_QUOTE_EXHAUSTED');
		expect(held(id)).to.deep.equal([]);
	});

	it('refuses a spent or expired quote as reserve does, and a reservation once failed', () => {
		book.reserve(peer, sellId, reservation('channel:1', 3n, 3n));
		book.resolve(peer, sellId, 'channel:1', 'failed');
		// A quote to pay an invoice is spent by an HTLC that failed.
		expect(() =>
			book.reserveAll([
				{ peer, id, reservation: reservation('forward:1', 10n) },
				{ peer, id: sellId, reservation: reservation('channel:2', 3n, 3n) }
			])
		).to.throw('quote is spent');
		expect(() =>
			book.reserveAll([
				{ peer, id: sellId, reservation: reservation('channel:1', 3n, 3n) }
			])
		).to.throw('failed HTLC circuit cannot be reused');
		now = 190n;
		expect(() =>
			book.reserveAll([
				{ peer, id, reservation: reservation('forward:1', 10n) }
			])
		).to.throw('quote expired');
		expect(held(id)).to.deep.equal([]);
	});

	it('runs in a transaction of its own, never inside another', () => {
		expect(() =>
			store.transaction(() =>
				book.reserveAll([
					{ peer, id, reservation: reservation('forward:1', 10n) }
				])
			)
		).to.throw('ERR_LIGHTNING_STORAGE');
		expect(held(id)).to.deep.equal([]);
	});
});
