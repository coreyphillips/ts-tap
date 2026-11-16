import { expect } from 'chai';
import { lightning, rfq, TapError } from '../../src';

/** Stands for whatever code the host's transport fails with. */
const DISCONNECTED = 'ERR_WALLET_FUNDING_LOST';

const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const otherPeer = Buffer.from(
	'0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const request = (id = 1): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, id),
	transferType: rfq.TransferType.ReceivePayment,
	expiry: 200n,
	inAsset: { assetId: Buffer.alloc(32, 2) },
	outAsset: { assetId: Buffer.alloc(32) },
	maxInAsset: 1000n
});
const response = (id = 1, expiry = 199n): lightning.PeerMessage => ({
	peer,
	type: rfq.RFQ_ACCEPT_TYPE,
	payload: rfq.encodeAccept({
		version: 1,
		id: Buffer.alloc(32, id),
		expiry,
		signature: Buffer.alloc(64),
		inAssetRate: { coefficient: 42000n, scale: 0 },
		outAssetRate: rfq.BTC_RATE
	})
});
class Transport implements lightning.RfqTransport {
	listeners = new Set<(message: lightning.PeerMessage) => void>();
	sent: lightning.PeerMessage[] = [];
	onSend?: (message: lightning.PeerMessage) => void | Promise<void>;
	send(message: lightning.PeerMessage): void | Promise<void> {
		this.sent.push(message);
		return this.onSend?.(message);
	}
	subscribe(listener: (message: lightning.PeerMessage) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	emit(message: lightning.PeerMessage): void {
		for (const listener of this.listeners) listener(message);
	}
}
const rejected = async (
	promise: Promise<unknown>,
	code: string
): Promise<void> => {
	try {
		await promise;
		expect.fail('expected rejection');
	} catch (error) {
		expect(error).to.be.instanceOf(TapError);
		expect((error as TapError).code).to.equal(code);
	}
};

describe('native Lightning RFQ client', () => {
	let transport: Transport;
	let client: lightning.RfqClient;
	let now: bigint;
	beforeEach(() => {
		now = 100n;
		transport = new Transport();
		client = new lightning.RfqClient(transport, {
			now: (): bigint => now,
			timeoutMs: 1000,
			maxPending: 2
		});
	});
	afterEach(() => {
		client.close();
	});

	it('registers before sending, allowing immediate authenticated responses', async () => {
		transport.onSend = (): void | Promise<void> => transport.emit(response());
		const result = await client.requestQuote(peer, request());
		expect(result.kind).to.equal('accepted');
		expect(client.pendingCount).to.equal(0);
		expect(transport.sent[0].type).to.equal(52884);
		expect(transport.sent[0].payload).to.deep.equal(
			rfq.encodeRequest(request())
		);
	});

	it('routes concurrent quotes by authenticated peer and request ID', async () => {
		const first = client.requestQuote(peer, request());
		const second = client.requestQuote(otherPeer, request());
		transport.emit({ ...response(), peer: otherPeer });
		expect((await second).peer).to.deep.equal(otherPeer);
		expect(client.pendingCount).to.equal(1);
		transport.emit(response());
		expect((await first).peer).to.deep.equal(peer);
	});

	it('ignores malformed and unrelated messages without ending a live quote', async () => {
		const pending = client.requestQuote(peer, request());
		transport.emit({ ...response(), payload: Buffer.from([0xff]) });
		transport.emit(response(9));
		transport.emit({ ...response(), peer: otherPeer });
		transport.emit({ ...response(), type: 123 });
		expect(client.pendingCount).to.equal(1);
		transport.emit(response());
		expect((await pending).kind).to.equal('accepted');
	});

	it('returns peer rejection and rejects invalid accepted terms', async () => {
		const pending = client.requestQuote(peer, request());
		transport.emit({
			peer,
			type: rfq.RFQ_REJECT_TYPE,
			payload: rfq.encodeReject({
				version: 1,
				id: request().id,
				code: 1,
				message: Buffer.from('oracle unavailable')
			})
		});
		expect((await pending).kind).to.equal('rejected');
		const bad = rejected(
			client.requestQuote(peer, request(2)),
			rfq.RfqErrorCode.Constraint
		);
		const accepted = rfq.decodeAccept(response(2).payload);
		accepted.maxInAsset = 1001n;
		transport.emit({ ...response(2), payload: rfq.encodeAccept(accepted) });
		await bad;
	});

	it('bounds pending requests and rejects duplicate active IDs', async () => {
		const first = rejected(
			client.requestQuote(peer, request()),
			lightning.LightningErrorCode.Cancelled
		);
		await rejected(
			client.requestQuote(peer, request()),
			lightning.LightningErrorCode.DuplicateRequest
		);
		const second = rejected(
			client.requestQuote(peer, request(2)),
			lightning.LightningErrorCode.Cancelled
		);
		await rejected(
			client.requestQuote(peer, request(3)),
			lightning.LightningErrorCode.TooManyRequests
		);
		expect(transport.sent.length).to.equal(2);
		expect(client.cancel(peer, request().id)).to.equal(true);
		expect(client.cancel(peer, request().id)).to.equal(false);
		client.cancel(peer, request(2).id);
		await Promise.all([first, second]);
	});

	it('clears waits on timeout, shutdown, and transport failure', async () => {
		const timed = new lightning.RfqClient(transport, {
			now: (): bigint => 100n,
			timeoutMs: 5
		});
		await rejected(
			timed.requestQuote(peer, request()),
			lightning.LightningErrorCode.Timeout
		);
		expect(timed.pendingCount).to.equal(0);
		timed.close();
		transport.onSend = (): void | Promise<void> => {
			throw new TapError(DISCONNECTED);
		};
		await rejected(client.requestQuote(peer, request()), DISCONNECTED);
		transport.onSend = undefined;
		const closing = rejected(
			client.requestQuote(peer, request(2)),
			lightning.LightningErrorCode.TransportClosed
		);
		client.close();
		client.close();
		await closing;
		expect(transport.listeners.size).to.equal(0);
		await rejected(
			client.requestQuote(peer, request()),
			lightning.LightningErrorCode.TransportClosed
		);
	});

	it('does not let a late send failure cancel a newer wait', async () => {
		let rejectSend!: (error: Error) => void;
		transport.onSend = (): void | Promise<void> =>
			new Promise<void>((_resolve, reject) => {
				rejectSend = reject;
			});
		const old = rejected(
			client.requestQuote(peer, request()),
			lightning.LightningErrorCode.Cancelled
		);
		client.cancel(peer, request().id);
		await old;
		transport.onSend = undefined;
		now = 201n;
		const next = client.requestQuote(peer, { ...request(), expiry: 301n });
		rejectSend(new Error('late transport failure'));
		await Promise.resolve();
		expect(client.pendingCount).to.equal(1);
		transport.emit(response(1, 300n));
		expect((await next).kind).to.equal('accepted');
	});

	it('rejects replayed IDs after success, cancellation, and uncertain send failure', async () => {
		transport.onSend = (): void | Promise<void> => transport.emit(response());
		await client.requestQuote(peer, request());
		await rejected(
			client.requestQuote(peer, {
				...request(),
				inAsset: { assetId: Buffer.alloc(32, 3) }
			}),
			lightning.LightningErrorCode.DuplicateRequest
		);
		transport.onSend = undefined;
		const cancelled = rejected(
			client.requestQuote(peer, request(2)),
			lightning.LightningErrorCode.Cancelled
		);
		client.cancel(peer, request(2).id);
		await cancelled;
		await rejected(
			client.requestQuote(peer, request(2)),
			lightning.LightningErrorCode.DuplicateRequest
		);
		transport.onSend = (): void | Promise<void> =>
			Promise.reject(new TapError(DISCONNECTED));
		await rejected(client.requestQuote(peer, request(3)), DISCONNECTED);
		await rejected(
			client.requestQuote(peer, request(3)),
			lightning.LightningErrorCode.DuplicateRequest
		);
	});

	it('bounds replay history and prunes only expired IDs', async () => {
		client.close();
		client = new lightning.RfqClient(transport, {
			now: (): bigint => now,
			maxPending: 1,
			maxTrackedRequests: 1
		});
		transport.onSend = (): void | Promise<void> => transport.emit(response());
		await client.requestQuote(peer, request());
		await rejected(
			client.requestQuote(peer, request(2)),
			lightning.LightningErrorCode.TooManyRequests
		);
		now = 201n;
		transport.onSend = (): void | Promise<void> =>
			transport.emit(response(2, 300n));
		expect(
			(await client.requestQuote(peer, { ...request(2), expiry: 301n })).kind
		).to.equal('accepted');
	});
});

describe('RFQ client bounds', () => {
	it('refuses a timeout or a limit out of range', () => {
		const transport = new Transport();
		for (const options of [
			{ timeoutMs: 0 },
			{ timeoutMs: 0x80000000 },
			{ timeoutMs: 1.5 },
			{ maxPending: 0 },
			{ maxPending: 2049 },
			{ maxPending: 8, maxTrackedRequests: 7 },
			{ maxTrackedRequests: 65537 }
		])
			expect(
				() => new lightning.RfqClient(transport, options),
				JSON.stringify(options)
			).to.throw('ERR_LIGHTNING_INVALID_RECORD');
		expect(transport.listeners.size).to.equal(0);
	});

	it('reads the wall clock and its default wait when none is given', async () => {
		const transport = new Transport();
		const client = new lightning.RfqClient(transport);
		// The request expired at 200 seconds after the epoch.
		await rejected(client.requestQuote(peer, request()), 'ERR_RFQ_EXPIRED');
		expect(client.pendingCount).to.equal(0);
		expect(transport.sent).to.deep.equal([]);
		client.close();
		client.close();
		await rejected(
			client.requestQuote(peer, request()),
			'ERR_LIGHTNING_TRANSPORT_CLOSED'
		);
	});
});
