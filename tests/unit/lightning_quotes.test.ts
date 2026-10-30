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
const reservation = (circuit: string, units: bigint, msat = units) => ({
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
		book = new lightning.QuoteBook(store, { now: () => now });
		book.put(accepted(), 'peer');
	});
	it('preserves reservations across reconstruction and exact request replay', () => {
		book.reserve(peer, id, reservation('channel:1', 6n));
		book = new lightning.QuoteBook(store, { now: () => now });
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
			{ now: () => now }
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
			group: () => undefined,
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
