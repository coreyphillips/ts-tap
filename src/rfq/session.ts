import { TapError } from '../errors';
import { parseCompressedPubKey } from '../crypto/keys';
import {
	decodeAccept,
	decodeReject,
	decodeRequest,
	encodeRequest,
	quoteIdToScid
} from './codec';
import {
	ExecutionPolicy,
	RFQ_ACCEPT_TYPE,
	RFQ_REJECT_TYPE,
	TransferType
} from './interface';
import type {
	AssetSpecifier,
	QuoteAccept,
	QuoteReject,
	QuoteRequest
} from './interface';
import {
	BTC_RATE,
	checkAmount,
	compareFixedPoint,
	milliSatoshiToUnits,
	requirePositiveRate,
	unitsToMilliSatoshi
} from './math';
import type { FixedPoint } from './math';
import { RfqErrorCode } from './errors';

const isBitcoin = (asset: AssetSpecifier): boolean =>
	asset.assetId !== undefined && asset.assetId.equals(Buffer.alloc(32));

const constraint = (message: string): never => {
	throw new TapError(RfqErrorCode.Constraint, message);
};

const fresh = (expiry: bigint, now: bigint): void => {
	checkAmount(now);
	if (expiry <= now || expiry > (1n << 63n) - 1n) {
		throw new TapError(
			RfqErrorCode.Expired,
			'quote is expired or has invalid expiry'
		);
	}
};

/**
 * Validates the currently supported asset/BTC buy and sell requests.
 * The codecs also preserve the unspecified transfer type in historical fixtures.
 */
export const validateQuoteRequest = (
	request: QuoteRequest,
	now: bigint
): void => {
	// Exercise all wire bounds and public key validation for constructed messages.
	encodeRequest(request);
	fresh(request.expiry, now);
	const buy = request.transferType === TransferType.ReceivePayment;
	const sell = request.transferType === TransferType.PayInvoice;
	if (!buy && !sell) constraint('unsupported transfer type');
	if (
		buy
			? isBitcoin(request.inAsset) || !isBitcoin(request.outAsset)
			: !isBitcoin(request.inAsset) || isBitcoin(request.outAsset)
	) {
		constraint('RFQ requires the supported asset/BTC direction');
	}
	if (request.maxInAsset === 0n) constraint('maximum amount must be positive');
	const minimum = buy ? request.minInAsset : request.minOutAsset;
	if (minimum !== undefined && minimum > request.maxInAsset)
		constraint('minimum exceeds maximum');
	if (
		(buy && request.minOutAsset !== undefined) ||
		(sell && request.minInAsset !== undefined)
	) {
		constraint('minimum amount is on the unsupported side');
	}
	if (request.assetRateLimit !== undefined)
		requirePositiveRate(request.assetRateLimit);
	if (request.inAssetRateHint !== undefined)
		requirePositiveRate(request.inAssetRateHint);
	if (request.outAssetRateHint !== undefined)
		requirePositiveRate(request.outAssetRateHint);
	if (
		request.executionPolicy !== undefined &&
		request.executionPolicy !== ExecutionPolicy.ImmediateOrCancel &&
		request.executionPolicy !== ExecutionPolicy.FillOrKill
	) {
		constraint('unknown execution policy');
	}
};

const transportable = (
	amount: bigint,
	rate: FixedPoint,
	buy: boolean
): boolean => {
	try {
		return buy
			? unitsToMilliSatoshi({ coefficient: amount, scale: 0 }, rate) > 0n
			: milliSatoshiToUnits(amount, rate).coefficient > 0n;
	} catch (error) {
		if (error instanceof TapError && error.code === RfqErrorCode.Overflow)
			return false;
		throw error;
	}
};

export interface AcceptedQuote {
	kind: 'accepted';
	peer: Buffer;
	request: QuoteRequest;
	accept: QuoteAccept;
	assetRate: FixedPoint;
	/** Asset units for a buy, millisatoshis for a sell. */
	maxAmount: bigint;
	scid: bigint;
	/**
	 * The expiry the peer answered with. `accept.expiry` is this or the
	 * expiry asked for, whichever is sooner.
	 */
	peerExpiry?: bigint;
}

export interface RejectedQuote {
	kind: 'rejected';
	peer: Buffer;
	reject: QuoteReject;
}

export type QuoteResult = AcceptedQuote | RejectedQuote;

/**
 * One outgoing request over an authenticated peer connection. This checks RFQ
 * terms, not channel liquidity or settlement. The pinned protocol's reserved
 * signature field is not an authentication mechanism. The caller must bind the
 * peer argument to its authenticated Lightning transport and persist accepted
 * terms before using them for an HTLC.
 */
export class QuoteSession {
	private readonly peerKey: Buffer;
	private readonly requestBytes: Buffer;
	private completed = false;

	constructor(peer: Buffer, request: QuoteRequest, now: bigint) {
		this.peerKey = parseCompressedPubKey(peer, 'RFQ peer');
		validateQuoteRequest(request, now);
		this.requestBytes = encodeRequest(request);
	}

	get isComplete(): boolean {
		return this.completed;
	}

	/** A defensive copy suitable for transmission with RFQ_REQUEST_TYPE. */
	get payload(): Buffer {
		return Buffer.from(this.requestBytes);
	}

	receive(
		peer: Buffer,
		type: number,
		payload: Buffer,
		now: bigint
	): QuoteResult {
		if (this.completed) throw new TapError(RfqErrorCode.SessionComplete);
		if (!this.peerKey.equals(parseCompressedPubKey(peer, 'RFQ peer'))) {
			throw new TapError(RfqErrorCode.PeerMismatch);
		}
		const request = decodeRequest(this.requestBytes);
		fresh(request.expiry, now);
		if (type !== RFQ_ACCEPT_TYPE && type !== RFQ_REJECT_TYPE) {
			throw new TapError(
				RfqErrorCode.InvalidMessage,
				'expected accept or reject'
			);
		}
		const response =
			type === RFQ_ACCEPT_TYPE ? decodeAccept(payload) : decodeReject(payload);
		if (!response.id.equals(request.id))
			throw new TapError(RfqErrorCode.SessionMismatch);
		if (type === RFQ_REJECT_TYPE) {
			this.completed = true;
			return {
				kind: 'rejected',
				peer: Buffer.from(this.peerKey),
				reject: response as QuoteReject
			};
		}
		const answered = response as QuoteAccept;
		fresh(answered.expiry, now);
		// The peer answers with the expiry of its own price. The pinned
		// upstream does not bound that by the request: the expiry a request
		// carries is that of its rate hint there, and without a hint nothing
		// reads it but the check that it lies ahead. A quote is used no
		// longer than was asked for, however long the peer holds it.
		const accept: QuoteAccept =
			answered.expiry > request.expiry
				? { ...answered, expiry: request.expiry }
				: answered;
		requirePositiveRate(accept.inAssetRate);
		requirePositiveRate(accept.outAssetRate);
		const buy = request.transferType === TransferType.ReceivePayment;
		const rate = buy ? accept.inAssetRate : accept.outAssetRate;
		const btcRate = buy ? accept.outAssetRate : accept.inAssetRate;
		if (compareFixedPoint(btcRate, BTC_RATE) !== 0)
			constraint('unexpected BTC wire rate');
		if (
			request.assetRateLimit !== undefined &&
			compareFixedPoint(rate, request.assetRateLimit) === (buy ? -1 : 1)
		) {
			constraint('accepted rate violates the limit');
		}
		const fill =
			accept.maxInAsset === undefined || accept.maxInAsset === 0n
				? request.maxInAsset
				: accept.maxInAsset;
		if (fill > request.maxInAsset) constraint('fill exceeds the maximum');
		const minimum = buy ? request.minInAsset : request.minOutAsset;
		if (
			minimum !== undefined &&
			minimum > 0n &&
			(fill < minimum || !transportable(minimum, rate, buy))
		) {
			constraint('minimum fill is not satisfiable');
		}
		if (
			request.executionPolicy === ExecutionPolicy.FillOrKill &&
			(fill !== request.maxInAsset ||
				!transportable(request.maxInAsset, rate, buy))
		) {
			constraint('fill-or-kill request cannot be filled');
		}
		this.completed = true;
		return {
			kind: 'accepted',
			peer: Buffer.from(this.peerKey),
			request,
			accept,
			assetRate: { ...rate },
			maxAmount: fill,
			scid: quoteIdToScid(request.id),
			peerExpiry: answered.expiry
		};
	}
}
