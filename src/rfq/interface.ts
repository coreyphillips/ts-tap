import type { TlvRecord } from '../encoding/tlv';
import type { FixedPoint } from './math';

export const RFQ_UPSTREAM_COMMIT = '0ab6c01c0885b7ffb850efd142b17a1eabe39439';
export const RFQ_MESSAGE_VERSION = 1;
export const RFQ_REQUEST_TYPE = 52884;
export const RFQ_ACCEPT_TYPE = 52885;
export const RFQ_REJECT_TYPE = 52886;
export const MAX_RFQ_PAYLOAD = 65_533;
export const MAX_ORACLE_METADATA = 32_768;

export enum TransferType {
	Unspecified = 0,
	PayInvoice = 1,
	ReceivePayment = 2
}

export enum ExecutionPolicy {
	ImmediateOrCancel = 0,
	FillOrKill = 1
}

export enum RejectCode {
	Unspecified = 0,
	PriceOracleUnavailable = 1,
	MinFillNotMet = 2,
	PriceBoundMiss = 3,
	FillOrKillNotViable = 4,
	FillExceedsMax = 5
}

/** An all-zero asset ID represents BTC. Group keys use compressed encoding. */
export type AssetSpecifier =
	{ assetId: Buffer; groupKey?: never } | { groupKey: Buffer; assetId?: never };

interface MessageBase {
	version: number;
	id: Buffer;
	unknownOddTypes?: TlvRecord[];
}

/** Wire-level request. Amount direction is from the requester's perspective. */
export interface QuoteRequest extends MessageBase {
	transferType: TransferType;
	expiry: bigint;
	inAsset: AssetSpecifier;
	outAsset: AssetSpecifier;
	/** Buy: asset units. Sell: payment millisatoshis, as in pinned upstream. */
	maxInAsset: bigint;
	inAssetRateHint?: FixedPoint;
	outAssetRateHint?: FixedPoint;
	minInAsset?: bigint;
	/** Sell requests put PaymentMinAmt (millisatoshis) in this wire field. */
	minOutAsset?: bigint;
	oracleMetadata?: Buffer;
	assetRateLimit?: FixedPoint;
	executionPolicy?: ExecutionPolicy;
}

export interface QuoteAccept extends MessageBase {
	/**
	 * Until when the peer holds the price. The pinned upstream sends the
	 * expiry of its own price here, which may be later than the request's.
	 */
	expiry: bigint;
	/** Opaque reserved field. The pinned upstream does not sign or verify it. */
	signature: Buffer;
	inAssetRate: FixedPoint;
	outAssetRate: FixedPoint;
	/** Zero or absent means the full request maximum, as in upstream. */
	maxInAsset?: bigint;
}

export interface QuoteReject extends MessageBase {
	code: number;
	/** Raw bytes preserve Go strings that are not valid UTF-8. */
	message: Buffer;
}
