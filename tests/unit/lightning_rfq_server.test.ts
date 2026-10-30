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
			quotes = new lightning.QuoteBook(store, { now: () => 100n });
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
			now: () => 100n,
			price: () => {
				calls++;
				return { assetRate: { coefficient: 1000n, scale: 0 }, expiry: 190n };
			}
		});
		await rejects(server.receive(message()), 'socket lost');
		server.close();
		failed = false;
		server = new lightning.RfqServer(
			transport,
			new lightning.QuoteBook(store, { now: () => 100n }),
			{
				now: () => 100n,
				price: () => {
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
				now: () => 100n
			});
		let resolve!: (price: lightning.AssetQuotePrice) => void,
			calls = 0;
		const server = new lightning.RfqServer(
			{
				subscribe: () => () => {},
				send: (msg) => {
					sent.push(msg);
				}
			},
			quotes,
			{
				maxPending: 1,
				now: () => 100n,
				price: () => {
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
				now: () => 100n
			});
		const server = new lightning.RfqServer(
			{
				subscribe: () => () => {},
				send: (msg) => {
					sent.push(msg);
				}
			},
			quotes,
			{
				now: () => 100n,
				price: () =>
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
