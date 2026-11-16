import { parseCompressedPubKey } from '../crypto/keys';
import { TapError } from '../errors';
import {
	BTC_RATE,
	decodeRequest,
	encodeAccept,
	encodeReject,
	encodeRequest,
	QuoteSession,
	RejectCode,
	RfqErrorCode,
	RFQ_REQUEST_TYPE,
	RFQ_ACCEPT_TYPE,
	RFQ_REJECT_TYPE,
	TransferType,
	validateQuoteRequest,
	type FixedPoint,
	type QuoteRequest
} from '../rfq';
import { LightningErrorCode as E } from './errors';
import { MAX_ISSUED_QUOTES_PER_PEER, type QuoteBook } from './quotes';
import type { PeerMessage, RfqTransport } from './rfq-client';

export interface AssetQuotePrice {
	assetRate: FixedPoint;
	expiry: bigint;
	maxInAsset?: bigint;
}
export interface RfqServerOptions {
	/** Application-owned price and liquidity policy. Prices are asset units/BTC. */
	price(
		peer: Buffer,
		request: QuoteRequest
	): AssetQuotePrice | Promise<AssetQuotePrice>;
	now?: () => bigint;
	maxPending?: number;
	onError?: (error: unknown, peer: Buffer) => void;
}

/** Publishes accepted quotes only after their terms are durably recorded. */
export class RfqServer {
	private readonly pending = new Map<
		string,
		{ request: string; task: Promise<void> }
	>();
	private readonly unsubscribe: () => void;
	private readonly now: () => bigint;
	private readonly maximum: number;
	private closed = false;
	constructor(
		private readonly transport: RfqTransport,
		private readonly quotes: QuoteBook,
		private readonly options: RfqServerOptions
	) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.maximum = options.maxPending ?? 64;
		if (
			!Number.isInteger(this.maximum) ||
			this.maximum < 1 ||
			this.maximum > 4096
		)
			throw new TapError(E.InvalidRecord, 'invalid quote server capacity');
		this.unsubscribe = transport.subscribe((message) => {
			if (message.type !== RFQ_REQUEST_TYPE || this.closed) return;
			void this.receive(message).catch((error) => {
				try {
					options.onError?.(error, message.peer);
				} catch {
					/* Error reporting cannot disrupt the peer transport. */
				}
			});
		});
	}
	async receive(message: PeerMessage): Promise<void> {
		if (this.closed) throw new TapError(E.TransportClosed);
		if (message.type !== RFQ_REQUEST_TYPE)
			throw new TapError(E.InvalidRecord, 'expected quote request');
		const peer = parseCompressedPubKey(message.peer);
		const request = decodeRequest(Buffer.from(message.payload));
		validateQuoteRequest(request, this.now());
		const identity = `${peer.toString('hex')}:${request.id.toString('hex')}`;
		const saved = this.quotes.get(peer, request.id);
		if (saved) {
			if (
				saved.origin !== 'local' ||
				saved.request !== encodeRequest(request).toString('hex')
			)
				throw new TapError(
					E.QuoteConflict,
					'request ID was reused with different quote terms'
				);
			await this.transport.send({
				peer,
				type: RFQ_ACCEPT_TYPE,
				payload: Buffer.from(saved.accept, 'hex')
			});
			return;
		}
		const pending = this.pending.get(identity);
		if (pending) {
			if (pending.request !== encodeRequest(request).toString('hex'))
				throw new TapError(E.QuoteConflict, 'pending quote request changed');
			return pending.task;
		}
		if (this.pending.size >= this.maximum)
			throw new TapError(E.TooManyRequests);
		// One peer's requests in flight are bounded as its quotes are.
		const scope = `${peer.toString('hex')}:`;
		let inFlight = 0;
		for (const other of this.pending.keys())
			if (other.startsWith(scope)) inFlight++;
		if (inFlight >= MAX_ISSUED_QUOTES_PER_PEER)
			throw new TapError(
				E.TooManyRequests,
				'too many quote requests of one peer are being priced'
			);
		// Enter the map before invoking the application's possibly synchronous oracle.
		const task = Promise.resolve().then(async () => {
			try {
				const price = await this.options.price(
					Buffer.from(peer),
					decodeRequest(encodeRequest(request))
				);
				if (this.closed) return;
				// What this wallet answers, it holds no longer than was asked
				// of it. A requester takes a longer answer from any peer, as
				// upstream gives one, but this side makes no such promise.
				if (price.expiry > request.expiry)
					throw new TapError(
						RfqErrorCode.Constraint,
						'the price outlives the request'
					);
				const buy = request.transferType === TransferType.ReceivePayment;
				const accept = {
					version: request.version,
					id: request.id,
					signature: Buffer.alloc(64),
					expiry: price.expiry,
					maxInAsset: price.maxInAsset,
					inAssetRate: buy ? price.assetRate : BTC_RATE,
					outAssetRate: buy ? BTC_RATE : price.assetRate
				};
				const bytes = encodeAccept(accept);
				const result = new QuoteSession(peer, request, this.now()).receive(
					peer,
					RFQ_ACCEPT_TYPE,
					bytes,
					this.now()
				);
				if (result.kind !== 'accepted') throw new TapError(E.InvalidState);
				this.quotes.put(result, 'local');
				await this.transport.send({
					peer,
					type: RFQ_ACCEPT_TYPE,
					payload: bytes
				});
			} catch (error) {
				// A failed or uncertain accept send keeps its durable price for replay.
				if (!this.closed && !this.quotes.get(peer, request.id)) {
					await this.transport.send({
						peer,
						type: RFQ_REJECT_TYPE,
						payload: encodeReject({
							version: request.version,
							id: request.id,
							code: RejectCode.PriceOracleUnavailable,
							message: Buffer.from('Quote is unavailable')
						})
					});
				}
				throw error;
			} finally {
				this.pending.delete(identity);
			}
		});
		this.pending.set(identity, {
			request: encodeRequest(request).toString('hex'),
			task
		});
		return task;
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.unsubscribe();
	}
}
