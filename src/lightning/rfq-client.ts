import { parseCompressedPubKey } from '../crypto/keys';
import { TapError } from '../errors';
import {
	decodeAccept,
	decodeReject,
	QuoteSession,
	RFQ_ACCEPT_TYPE,
	RFQ_REJECT_TYPE,
	RFQ_REQUEST_TYPE,
	type QuoteRequest,
	type QuoteResult
} from '../rfq';
import { LightningErrorCode } from './errors';

export interface PeerMessage {
	/** Identity authenticated by the Lightning connection. */
	peer: Buffer;
	type: number;
	payload: Buffer;
}

/** Raw Lightning messages. No envelope and no final-hop onion encoding. */
export interface RfqTransport {
	send(message: PeerMessage): void | Promise<void>;
	subscribe(listener: (message: PeerMessage) => void): () => void;
}

export interface RfqClientOptions {
	/** UNIX time in seconds. Inject the same clock used by the host's quote store. */
	now?: () => bigint;
	/** Local wait cap, also limited by the request expiry. Default 30 seconds. */
	timeoutMs?: number;
	maxPending?: number;
	/** Remember peer/ID pairs until expiry to reject replay across requests. */
	maxTrackedRequests?: number;
}

interface PendingQuote {
	session: QuoteSession;
	resolve: (result: QuoteResult) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
}

const requestKey = (peer: Buffer, id: Buffer): string =>
	`${peer.toString('hex')}:${id.toString('hex')}`;

/**
 * Bounded outgoing quote negotiation over the host's authenticated peer transport.
 * It has no asset custody and does not submit a payment. Persist accepted terms
 * and check liquidity in the channel integration before creating an HTLC.
 */
export class RfqClient {
	private readonly pending = new Map<string, PendingQuote>();
	private readonly usedIds = new Map<string, bigint>();
	private readonly unsubscribe: () => void;
	private readonly now: () => bigint;
	private readonly timeoutMs: number;
	private readonly maxPending: number;
	private readonly maxTrackedRequests: number;
	private closed = false;

	constructor(
		private readonly transport: RfqTransport,
		options: RfqClientOptions = {}
	) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.timeoutMs = options.timeoutMs ?? 30_000;
		this.maxPending = options.maxPending ?? 64;
		this.maxTrackedRequests = options.maxTrackedRequests ?? 4096;
		if (
			!Number.isSafeInteger(this.timeoutMs) ||
			this.timeoutMs < 1 ||
			this.timeoutMs > 0x7fffffff ||
			!Number.isSafeInteger(this.maxPending) ||
			this.maxPending < 1 ||
			this.maxPending > 2048 ||
			!Number.isSafeInteger(this.maxTrackedRequests) ||
			this.maxTrackedRequests < this.maxPending ||
			this.maxTrackedRequests > 65536
		)
			throw new TapError(
				LightningErrorCode.InvalidRecord,
				'invalid RFQ client bounds'
			);
		this.unsubscribe = transport.subscribe((message) => this.receive(message));
	}

	get pendingCount(): number {
		return this.pending.size;
	}

	async requestQuote(
		peer: Buffer,
		request: QuoteRequest
	): Promise<QuoteResult> {
		if (this.closed) throw new TapError(LightningErrorCode.TransportClosed);
		const peerKey = parseCompressedPubKey(peer, 'RFQ peer');
		const now = this.now();
		const session = new QuoteSession(peerKey, request, now);
		const key = requestKey(peerKey, request.id);
		for (const [used, expiry] of this.usedIds) {
			if (expiry <= now && !this.pending.has(used)) this.usedIds.delete(used);
		}
		if (this.usedIds.has(key))
			throw new TapError(LightningErrorCode.DuplicateRequest);
		if (
			this.pending.size >= this.maxPending ||
			this.usedIds.size >= this.maxTrackedRequests
		)
			throw new TapError(LightningErrorCode.TooManyRequests);
		// Responses identify only peer and ID, so reuse could apply old prices to
		// different assets. Retain IDs even after cancellation or uncertain sends.
		this.usedIds.set(key, request.expiry);
		const expiryMs = (request.expiry - now) * 1000n;
		const wait = Number(
			expiryMs < BigInt(this.timeoutMs) ? expiryMs : BigInt(this.timeoutMs)
		);
		return new Promise<QuoteResult>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.fail(key, new TapError(LightningErrorCode.Timeout));
			}, wait);
			const pending = { session, resolve, reject, timer };
			this.pending.set(key, pending);
			// Install the pending record first: a transport may deliver synchronously.
			try {
				const sent = this.transport.send({
					peer: peerKey,
					type: RFQ_REQUEST_TYPE,
					payload: session.payload
				});
				Promise.resolve(sent).catch((error: unknown) =>
					this.fail(key, error, pending)
				);
			} catch (error) {
				this.fail(key, error, pending);
			}
		});
	}

	/** Cancellation ends the local wait; the peer may still return its quote. */
	cancel(peer: Buffer, id: Buffer): boolean {
		return this.fail(
			requestKey(peer, id),
			new TapError(LightningErrorCode.Cancelled)
		);
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.unsubscribe();
		} finally {
			for (const key of this.pending.keys())
				this.fail(key, new TapError(LightningErrorCode.TransportClosed));
			this.usedIds.clear();
		}
	}

	private fail(key: string, error: unknown, expected?: PendingQuote): boolean {
		const pending = this.pending.get(key);
		if (!pending || (expected !== undefined && pending !== expected))
			return false;
		this.pending.delete(key);
		clearTimeout(pending.timer);
		pending.reject(error);
		return true;
	}

	private receive(message: PeerMessage): void {
		if (
			this.closed ||
			![RFQ_ACCEPT_TYPE, RFQ_REJECT_TYPE].includes(message.type)
		)
			return;
		let key: string;
		try {
			const peer = parseCompressedPubKey(message.peer, 'RFQ peer');
			const response =
				message.type === RFQ_ACCEPT_TYPE
					? decodeAccept(message.payload)
					: decodeReject(message.payload);
			key = requestKey(peer, response.id);
		} catch {
			// Malformed/unrelated messages cannot identify a pending request. Keep
			// its timeout active; never let remote input throw into the peer loop.
			return;
		}
		const pending = this.pending.get(key);
		if (!pending) return;
		try {
			const result = pending.session.receive(
				message.peer,
				message.type,
				message.payload,
				this.now()
			);
			this.pending.delete(key);
			clearTimeout(pending.timer);
			pending.resolve(result);
		} catch (error) {
			this.fail(key, error);
		}
	}
}
