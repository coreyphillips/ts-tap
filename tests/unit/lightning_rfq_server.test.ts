import { expect } from 'chai';
import { lightning, rfq } from '../../src';
const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const request = (amount = 10n): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, 2),
	transferType: rfq.TransferType.ReceivePayment,
	expiry: 200n,
	inAsset: { assetId: Buffer.alloc(32, 3) },
	outAsset: { assetId: Buffer.alloc(32) },
	maxInAsset: amount
});
const message = (amount = 10n): lightning.PeerMessage => ({
	peer,
	type: rfq.RFQ_REQUEST_TYPE,
	payload: rfq.encodeRequest(request(amount))
});
const rejects = async (task: Promise<unknown>, text: string): Promise<void> => {
	let error: unknown;
	try {
		await task;
	} catch (e) {
		error = e;
	}
	expect(String(error)).to.include(text);
};
describe('durable native quote server', () => {
	it('persists a single price across uncertain delivery and restart', async () => {
		const store = new lightning.MemoryLightningStore(),
			quotes = new lightning.QuoteBook(store, { now: (): bigint => 100n });
		let calls = 0,
			failed = true;
		const sent: lightning.PeerMessage[] = [];
		const transport: lightning.RfqTransport = {
			subscribe: () => () => {},
			send: (msg) => {
				expect(quotes.get(peer, request().id)).not.to.equal(undefined);
				if (failed) throw new Error('socket lost');
				sent.push(msg);
			}
		};
		let server = new lightning.RfqServer(transport, quotes, {
			now: (): bigint => 100n,
			price: (): lightning.AssetQuotePrice => {
				calls++;
				return { assetRate: { coefficient: 1000n, scale: 0 }, expiry: 190n };
			}
		});
		await rejects(server.receive(message()), 'socket lost');
		server.close();
		failed = false;
		server = new lightning.RfqServer(
			transport,
			new lightning.QuoteBook(store, { now: (): bigint => 100n }),
			{
				now: (): bigint => 100n,
				price: (): lightning.AssetQuotePrice => {
					throw new Error('must not requote');
				}
			}
		);
		await server.receive(message());
		expect(calls).to.equal(1);
		expect(sent.length).to.equal(1);
		expect(sent[0].type).to.equal(rfq.RFQ_ACCEPT_TYPE);
		await rejects(server.receive(message(11n)), 'different quote terms');
		server.close();
	});
	it('coalesces identical requests and refuses changed or excessive pending requests', async () => {
		const sent: lightning.PeerMessage[] = [],
			quotes = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
				now: (): bigint => 100n
			});
		let resolve!: (price: lightning.AssetQuotePrice) => void,
			calls = 0;
		const server = new lightning.RfqServer(
			{
				subscribe: () => (): void => {},
				send: (msg): void => {
					sent.push(msg);
				}
			},
			quotes,
			{
				maxPending: 1,
				now: (): bigint => 100n,
				price: (): Promise<lightning.AssetQuotePrice> => {
					calls++;
					return new Promise((done) => {
						resolve = done;
					});
				}
			}
		);
		const first = server.receive(message()),
			duplicate = server.receive(message());
		await rejects(server.receive(message(11n)), 'changed');
		const next = request();
		next.id = Buffer.alloc(32, 8);
		await rejects(
			server.receive({ ...message(), payload: rfq.encodeRequest(next) }),
			'ERR_LIGHTNING_TOO_MANY_REQUESTS'
		);
		resolve({ assetRate: { coefficient: 1000n, scale: 0 }, expiry: 190n });
		await Promise.all([first, duplicate]);
		expect(calls).to.equal(1);
		expect(sent.length).to.equal(1);
		server.close();
	});
	it('stops late oracle results from publishing after close', async () => {
		let resolve!: (price: lightning.AssetQuotePrice) => void;
		const sent: lightning.PeerMessage[] = [],
			quotes = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
				now: (): bigint => 100n
			});
		const server = new lightning.RfqServer(
			{
				subscribe: () => (): void => {},
				send: (msg): void => {
					sent.push(msg);
				}
			},
			quotes,
			{
				now: (): bigint => 100n,
				price: (): Promise<lightning.AssetQuotePrice> =>
					new Promise((done) => {
						resolve = done;
					})
			}
		);
		const task = server.receive(message());
		await Promise.resolve();
		server.close();
		resolve({ assetRate: { coefficient: 1000n, scale: 0 }, expiry: 190n });
		await task;
		expect(sent).to.deep.equal([]);
		expect(quotes.get(peer, request().id)).to.equal(undefined);
	});
});

/** A transport that hands a message to every subscriber, as a peer loop does. */
class Wire implements lightning.RfqTransport {
	listeners = new Set<(message: lightning.PeerMessage) => void>();
	sent: lightning.PeerMessage[] = [];
	send(sentMessage: lightning.PeerMessage): void {
		this.sent.push(sentMessage);
	}
	subscribe(listener: (message: lightning.PeerMessage) => void): () => void {
		this.listeners.add(listener);
		return (): void => {
			this.listeners.delete(listener);
		};
	}
	emit(emitted: lightning.PeerMessage): void {
		for (const listener of this.listeners) listener(emitted);
	}
}
const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};
const sellRequest = (): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, 5),
	transferType: rfq.TransferType.PayInvoice,
	expiry: 200n,
	inAsset: { assetId: Buffer.alloc(32) },
	outAsset: { assetId: Buffer.alloc(32, 3) },
	maxInAsset: 1_000_000n
});
const price = { assetRate: { coefficient: 1000n, scale: 0 }, expiry: 190n };

describe('quote server over a peer transport', () => {
	let wire: Wire;
	let quotes: lightning.QuoteBook;
	beforeEach(() => {
		wire = new Wire();
		quotes = new lightning.QuoteBook(new lightning.MemoryLightningStore(), {
			now: (): bigint => 100n
		});
	});
	const server = (
		options: Partial<lightning.RfqServerOptions> = {}
	): lightning.RfqServer =>
		new lightning.RfqServer(wire, quotes, {
			now: () => 100n,
			price: () => price,
			...options
		});

	it('refuses a pending limit out of range', () => {
		for (const maxPending of [0, 1.5, 4097])
			expect(() => server({ maxPending })).to.throw(
				'ERR_LIGHTNING_INVALID_RECORD'
			);
		expect(wire.listeners.size).to.equal(0);
	});

	it('answers a request the transport delivers and ignores other message types', async () => {
		const running = server();
		wire.emit({ ...message(), type: rfq.RFQ_ACCEPT_TYPE });
		wire.emit({ ...message(), type: 53140 });
		await settle();
		expect(wire.sent).to.deep.equal([]);
		wire.emit(message());
		await settle();
		expect(wire.sent.length).to.equal(1);
		expect(wire.sent[0].type).to.equal(rfq.RFQ_ACCEPT_TYPE);
		expect(wire.sent[0].peer.equals(peer)).to.equal(true);
		const accept = rfq.decodeAccept(wire.sent[0].payload);
		expect(accept.id.equals(request().id)).to.equal(true);
		expect(accept.expiry).to.equal(190n);
		// A buy: the peer receives assets, so the asset rate is the in rate.
		expect(accept.inAssetRate).to.deep.equal(price.assetRate);
		expect(accept.outAssetRate).to.deep.equal(rfq.BTC_RATE);
		const stored = quotes.get(peer, request().id)!;
		expect(stored.origin).to.equal('local');
		expect(stored.accept).to.equal(wire.sent[0].payload.toString('hex'));
		// The same request again gets the same bytes, with no new price.
		wire.emit(message());
		await settle();
		expect(wire.sent.length).to.equal(2);
		expect(wire.sent[1].payload.equals(wire.sent[0].payload)).to.equal(true);
		running.close();
		running.close();
		expect(wire.listeners.size).to.equal(0);
	});

	it('quotes a sale with the asset rate on the out side and its own maximum', async () => {
		const running = server({
			price: (from, asked) => {
				expect(from.equals(peer)).to.equal(true);
				expect(asked.transferType).to.equal(rfq.TransferType.PayInvoice);
				return { ...price, maxInAsset: 500_000n };
			}
		});
		await running.receive({
			peer,
			type: rfq.RFQ_REQUEST_TYPE,
			payload: rfq.encodeRequest(sellRequest())
		});
		const accept = rfq.decodeAccept(wire.sent[0].payload);
		expect(accept.inAssetRate).to.deep.equal(rfq.BTC_RATE);
		expect(accept.outAssetRate).to.deep.equal(price.assetRate);
		expect(accept.maxInAsset).to.equal(500_000n);
		const stored = quotes.get(peer, sellRequest().id)!;
		expect(stored.origin).to.equal('local');
		expect(
			rfq.decodeRequest(Buffer.from(stored.request, 'hex')).transferType
		).to.equal(rfq.TransferType.PayInvoice);
		running.close();
	});

	it('rejects the request when the price fails, and stores nothing', async () => {
		const reported: unknown[] = [];
		const running = server({
			price: () => {
				throw new Error('oracle offline');
			},
			onError: (error, from) => {
				reported.push(error, from);
				throw new Error("a failing reporter is not the peer loop's problem");
			}
		});
		wire.emit(message());
		await settle();
		expect(String(reported[0])).to.include('oracle offline');
		expect((reported[1] as Buffer).equals(peer)).to.equal(true);
		expect(wire.sent.length).to.equal(1);
		expect(wire.sent[0].type).to.equal(rfq.RFQ_REJECT_TYPE);
		const reject = rfq.decodeReject(wire.sent[0].payload);
		expect(reject.id.equals(request().id)).to.equal(true);
		expect(reject.code).to.equal(rfq.RejectCode.PriceOracleUnavailable);
		expect(quotes.get(peer, request().id)).to.equal(undefined);
		// The slot is free again: the same request is priced anew.
		await rejects(running.receive(message()), 'oracle offline');
		expect(wire.sent.length).to.equal(2);
		running.close();
	});

	it('rejects the request when the price is outside what was asked', async () => {
		// An accept that outlives the request is not one the peer may hold.
		const running = server({ price: () => ({ ...price, expiry: 201n }) });
		await rejects(running.receive(message()), 'ERR_RFQ');
		expect(wire.sent.map((sentMessage) => sentMessage.type)).to.deep.equal([
			rfq.RFQ_REJECT_TYPE
		]);
		expect(quotes.list()).to.deep.equal([]);
		running.close();
	});

	it('refuses a request that is malformed, expired, mistyped or after close', async () => {
		const running = server();
		await rejects(
			running.receive({ ...message(), type: rfq.RFQ_ACCEPT_TYPE }),
			'ERR_LIGHTNING_INVALID_RECORD'
		);
		await rejects(
			running.receive({ ...message(), payload: Buffer.from([1, 2, 3]) }),
			'ERR_'
		);
		await rejects(
			running.receive({ ...message(), peer: Buffer.alloc(33) }),
			'ERR_'
		);
		const late = server({ now: () => 200n });
		await rejects(late.receive(message()), 'ERR_RFQ_EXPIRED');
		late.close();
		expect(wire.sent).to.deep.equal([]);
		running.close();
		await rejects(running.receive(message()), 'ERR_LIGHTNING_TRANSPORT_CLOSED');
		// A closed server no longer listens.
		wire.emit(message());
		await settle();
		expect(wire.sent).to.deep.equal([]);
	});

	it('refuses an ID a peer already holds a quote under from the other side', async () => {
		// The peer issued this quote to us. It cannot ask us to issue the same ID.
		const theirs = new rfq.QuoteSession(peer, request(), 100n).receive(
			peer,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({
				version: 1,
				id: request().id,
				expiry: 190n,
				signature: Buffer.alloc(64),
				inAssetRate: price.assetRate,
				outAssetRate: rfq.BTC_RATE
			}),
			100n
		) as rfq.AcceptedQuote;
		quotes.put(theirs, 'peer');
		const running = server();
		await rejects(running.receive(message()), 'ERR_LIGHTNING_QUOTE_CONFLICT');
		expect(wire.sent).to.deep.equal([]);
		expect(quotes.get(peer, request().id)!.origin).to.equal('peer');
		running.close();
	});

	it('reads the wall clock when none is given', async () => {
		const live = new lightning.RfqServer(wire, quotes, {
			price: (): lightning.AssetQuotePrice => price
		});
		// The request expired at 200 seconds after the epoch.
		await rejects(live.receive(message()), 'ERR_RFQ_EXPIRED');
		live.close();
	});
});
