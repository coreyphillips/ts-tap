import {
	asset as taprootAsset,
	encoding,
	lightning,
	mssmt,
	proof,
	rfq,
	type tapchannelmsg,
	TapError
} from 'doberge';
import {
	createAssetInvoice,
	native,
	requireAssetNode,
	refusedUnsent,
	sendAssetPayment,
	type CustomRecords,
	type HtlcDirection,
	type IAssetNode,
	type IAssetRoute,
	type IAssetRoutingHint,
	type IAuxiliaryChannelConfig,
	type IAuxiliaryChannelInfo,
	type IAuxiliaryForwardLegResolution,
	type IAuxiliaryForwardRequest,
	type IAuxiliaryForwardTerms,
	type IAuxiliaryHtlcResolved,
	type IAuxiliaryIncomingHtlc,
	type IAssetUpdateAmount,
	type IAuxiliaryPayment,
	type ICreateInvoiceResult,
	type IInvoice,
	type IPaymentInfo,
	type IProfileChannelInfo,
	type ITrackedOutput,
	type ConversionChannelInfo,
	type IAssetConversionTerms
} from './lightning-engine';
import { HELD } from './lightning-asset-era';
import type { AssetHoldAnswer, AssetHoldAsk } from './lightning-discovery';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { BeignetRfqTransport } from './lightning-transport';
import { AssetChannelProvider, decodeAssetFunding } from './lightning-channel';
import { carrierMsat } from './lightning-carrier';
import { SentPayments } from './lightning-sent';
import { isUnreadable } from './lightning-store';
import {
	readProfileChannel,
	type AssetProfileChannelView,
	type ProfileChannelRead
} from './lightning-profile-view';
import {
	CONVERSION_PRICES_NO_PAYMENT,
	CONVERSION_QUOTE_MAX_LIFETIME_SECONDS,
	CONVERSION_ROOM_MOST,
	conversionMarkerOf,
	conversionMarkerRecord,
	conversionRoomAsked,
	conversionRoomRecord,
	isConversionQuote,
	isConversionRequest,
	NO_CONVERSION_QUOTE
} from './lightning-conversion-quote';
import {
	conversionAmount,
	conversionHistoryFits
} from './lightning-conversion-propose';
import {
	amountRefused,
	amountText,
	CONVERSION_LIMIT_TEXTS
} from './lightning-conversion-limits';
import {
	CODE_OF_PAY_WORD,
	CODE_OF_RECEIVE_WORD,
	CONVERSION_REJECT_WORDS,
	PAYMENT_REJECT_WORDS,
	rejecting,
	rejectWordOf,
	waitOf,
	type RejectWord
} from './lightning-conversion-reasons';
import {
	belowReserve,
	CONVERSION_ENGINE_TEXTS,
	listingFacts,
	listingTerms
} from './lightning-conversion-start';
import {
	CONVERSION_TERMS_TEXTS,
	mostUnitsWithin,
	takerGives,
	unitsWorthMsat,
	type ConversionLedger
} from './lightning-conversion-terms';
import {
	conversionInProgress,
	type DualConversionHost
} from './lightning-dual-conversion';
import { coinsFor, type UnitCoin } from './lightning-unit-coins';

const { V1 } = mssmt.BranchVersion;
type Config = IAuxiliaryChannelConfig;
/**
 * A channel of the private splice profile as the payment planners take it:
 * the engine's info, its units summed from the ledger this wallet signed.
 */
export type PaymentProfileInfo = Omit<
	IProfileChannelInfo,
	'localAssetBalance' | 'remoteAssetBalance'
> & { localAssetBalance: bigint; remoteAssetBalance: bigint };
/** A channel a payment can take: an overlay channel, or one of the profile. */
export type PaymentChannelInfo = IAuxiliaryChannelInfo | PaymentProfileInfo;
type Info = PaymentChannelInfo;

/**
 * The most blocks the engine's pathfinding lets a route lock its first HTLC
 * for (`DEFAULT_MAX_CLTV_EXPIRY`): it finds no route past it. The one-hop
 * route over a channel of the profile keeps the same budget.
 */
const ROUTE_MAX_CLTV_EXPIRY = 2016;

/** The refusal of a channel opened with the older proof format (`oldFormat`). */
const OLD_CHANNEL =
	'the asset channel was opened with the older transition proof format and carries no more payments: update both sides, close it together and open a new one';

/** True when every asset funded into an overlay channel is the one `specifier` names. */
const holdsAsset = (
	{ fundedAssets }: tapchannelmsg.OpenChannel,
	specifier: rfq.AssetSpecifier
): boolean =>
	fundedAssets.length > 0 &&
	fundedAssets.every((output) =>
		specifier.assetId
			? output.assetId.equals(specifier.assetId)
			: output.proof.asset.groupKey?.groupPubKey.equals(specifier.groupKey) ===
				true
	);

/** The refusal of a channel of the profile whose ledger cannot be read. */
const PROFILE_UNREADABLE =
	'the asset ledger of this channel cannot be read, so nothing is sent or taken over it';

/**
 * Whether a payment may take a channel of the profile by `view`: one that
 * reads and is not held. A converted channel's view pays as any other's:
 * its rounds are checked over its era's funding and seed. A held era's
 * never pays, since the engine holds the channel on its funding, a hold no
 * `era/` head names included, and neither does a conversion era whose seed
 * was found to differ, which reads unreadable. Every reader of the view in
 * the payments and the service asks this, but the listing row, which shows
 * it, and `profileChannel`, which returns it.
 */
export const payableView = (
	view: AssetProfileChannelView | undefined
): view is AssetProfileChannelView =>
	// A converted view is payable, and a held one never.
	!!view && !view.unreadable && !view.held;

/**
 * The asset records an HTLC of the profile stands for: its allocations
 * under the quote its host record names, the form the overlay's HTLCs
 * carry and the quote book reads. No quote when `rfqId` is absent.
 */
const profileRecords = (
	allocations: readonly IAssetUpdateAmount[],
	rfqId?: Buffer
): CustomRecords =>
	lightning.htlcToCustomRecords({
		balances: allocations.map((item) => ({
			assetId: Buffer.from(item.assetId, 'hex'),
			amount: item.units
		})),
		...(rfqId ? { rfqId } : {})
	});

/**
 * The units and quote of an incoming forward leg of the private splice
 * profile, read from its form alone: allocations of 32-byte asset IDs, each
 * with units above 0, a host record of exactly 32 bytes that names the
 * quote, and `auxiliaryAmount` their sum. Refused otherwise, before any
 * quote is read.
 */
const profileLeg = (
	incoming: IAuxiliaryForwardRequest['incoming']
): { rfqId: Buffer; units: bigint; balances: lightning.AssetBalance[] } => {
	const allocations = incoming.allocations;
	const record = incoming.hostRecord;
	if (
		!Array.isArray(allocations) ||
		!allocations.length ||
		allocations.some(
			(item) =>
				!/^[0-9a-f]{64}$/.test(String(item?.assetId)) ||
				typeof item.units !== 'bigint' ||
				item.units <= 0n
		) ||
		!Buffer.isBuffer(record) ||
		record.length !== 32
	)
		fail('the incoming HTLC carries no units under a quote');
	const units = allocations!.reduce((sum, item) => sum + item.units, 0n);
	if (incoming.auxiliaryAmount !== units)
		fail(
			'the units the incoming HTLC carries are not those its allocations name'
		);
	return {
		rfqId: Buffer.from(record!),
		units,
		balances: allocations!.map((item) => ({
			assetId: Buffer.from(item.assetId, 'hex'),
			amount: item.units
		}))
	};
};

/** The Bitcoin an asset HTLC carries on the wire (`lightning-carrier.ts`). */
export { carrierMsat };

/** The Bitcoin of a channel as far as asset payments need it. */
export interface AssetChannelBitcoinSide {
	/** What one asset payment moves from the payer's side to the payee's. */
	carrierMsat: bigint;
	/**
	 * What this side can still add in HTLCs: its balance less its reserve
	 * and, when it funded the channel, the commitment fee, as the engine
	 * counts it for its own refusal. Absent when the engine does not say.
	 */
	spendableMsat?: bigint;
	/**
	 * The same for the peer, from the commitment this node holds: its
	 * balance less the reserve this node asks of it. A peer that funded the
	 * channel also pays the commitment fee out of that, which is not taken
	 * off here, so for such a peer this is an upper bound.
	 */
	peerSpendableMsat?: bigint;
}
/** Whole satoshis that are missing for one more payment. */
const missingFor = (carrier: bigint, spendable: bigint): bigint =>
	(carrier - spendable + 999n) / 1000n;

/** An asset HTLC reached its end. */
export interface AssetHtlcOutcome {
	/** `sent` for an HTLC this wallet offered, `received` for one it was offered. */
	direction: 'sent' | 'received';
	channelId: Buffer;
	peer: Buffer;
	paymentHash: Buffer;
	/** The HTLC's id in its channel: with `channelId`, which HTLC it was. */
	htlcId: bigint;
	assetAmount: bigint;
	outcome: 'settled' | 'failed';
	/** On a failed try that was recorded and never sent: nothing left the wallet. */
	neverSent?: true;
	/**
	 * On a failed HTLC received for an invoice made here whose preimage the
	 * node had revealed: the payer took it back on the chain all the same,
	 * so its units were not received. They are counted as lost, and no
	 * longer as received.
	 */
	lost?: true;
	/**
	 * For an HTLC received for an invoice made here, settled or lost: the
	 * units the invoice had received once this end was counted, summed over
	 * the HTLCs that settled it and were not lost.
	 */
	receivedAssetAmount?: bigint;
}

/**
 * The end of an asset HTLC the node reported that could not be applied to
 * what is on record here: it conflicts with a record, cannot be read, or is
 * an outcome this adapter does not know. It was taken all the same, so the
 * node does not hold it, and nothing was ended on it.
 */
export interface UnmatchedOutcome {
	channelId: string;
	direction: 'sent' | 'received';
	htlcId: string;
	paymentHash: string;
	/** The outcome as the node named it. */
	outcome: string;
	assetAmount: string;
	reason: string;
	at: string;
	/**
	 * Set for the end of a leg of a forward: the forward, by the HTLC it
	 * came in on, and the leg. `channelId` and `htlcId` are then the leg's
	 * own, or the incoming HTLC's for a leg that has none.
	 */
	forward?: { incomingChannelId: string; incomingHtlcId: string; leg: string };
}

/** A leg of a forward this node took on reached its end. */
export interface AssetForwardEnd {
	/** The forward, by the HTLC it came in on. */
	incomingChannelId: Buffer;
	incomingHtlcId: bigint;
	paymentHash: Buffer;
	leg: 'incoming' | 'outgoing';
	outcome: 'fulfilled' | 'failed' | 'never-offered';
	onChain: boolean;
	/** The channel of the leg, when it has one. */
	channelId?: Buffer;
	/**
	 * The quote that priced the leg: an asset leg's own, and for a bitcoin
	 * leg the quote of the other leg. Absent when the book holds neither.
	 */
	quoteId?: Buffer;
	/** The units an asset leg carried. */
	assetAmount?: bigint;
	/**
	 * For a bitcoin leg: what the other leg was reserved at, in
	 * millisatoshis. The face of its quote; for a part of a quote to be
	 * paid, what the part's units are worth at the quote's rate; and for a
	 * part of a quote to pay with the asset, what the part asked this node
	 * to forward.
	 */
	milliSatoshi?: bigint;
	/**
	 * A failed incoming leg whose preimage this node had revealed: the
	 * payer took the output back on the chain after the node had claimed
	 * it, so the node paid the outgoing leg and has nothing for it.
	 */
	loss?: true;
}

/** Where an asset HTLC is to leave: the channel, and its id there. */
export interface AssetPaymentCircuit {
	channelId: Buffer;
	htlcId: bigint;
	assetAmount: bigint;
	/** For a part of a payment in parts: which, of how many, and its figures. */
	part?: {
		/** From 0, in the order the parts are sent. */
		index: number;
		planned: number;
		/** What the part is worth to the payee. */
		valueMsat: bigint;
		/** What its route charges. */
		feeMsat: bigint;
	};
}

export interface AssetPaymentsOptions {
	store: lightning.LightningStore;
	chainParamsHrp: string;
	/**
	 * The split trees this wallet's transfers have, as its freighter says
	 * (`splitTree`): signalled to every peer, and with V1 ones a channel
	 * opened with V0 ones carries no more payments (`oldFormat`).
	 */
	splitTree: mssmt.BranchVersion;
	/**
	 * Answers a peer's quote request. Without one the wallet answers none,
	 * so no peer can be paid into and no invoice of a peer can name a quote
	 * of this wallet. `userNodePrice` is the policy of a wallet that only
	 * pays and is paid.
	 */
	price?: lightning.RfqServerOptions['price'];
	/** Seconds a settled, cancelled or expired invoice is kept. A day by default. */
	invoiceRetentionSeconds?: number;
	/**
	 * How many live quotes one peer may hold that this node issued at its
	 * request: `lightning.MAX_ISSUED_QUOTES_PER_PEER`, 8, by default. A
	 * primary whose wallets each hold a quote for every invoice they have
	 * open may want more.
	 */
	maxIssuedQuotesPerPeer?: number;
	now?: () => bigint;
	randomBytes?: (length: number) => Uint8Array;
	onError?: (error: unknown) => void;
	/** Told of a stored quote or invoice that does not read, by its key. See `AssetLightningHostOptions`. */
	onUnreadable?: (key: string, error: unknown) => void;
	/**
	 * Whether the wallet's service is running. While it is not, an HTLC for
	 * an invoice made here, and any HTLC that carries assets, is refused.
	 */
	ready?: () => boolean;
	/** Called after the engine reports the end of an asset HTLC, never inside it. */
	onHtlc?: (outcome: AssetHtlcOutcome) => void;
	/**
	 * Whether this node takes a new forward with an asset leg: a primary is
	 * started. A second ask about an HTLC is answered whatever this says.
	 */
	forwarding?: () => boolean;
	/**
	 * The price policy of the primary that is started, or `undefined` when
	 * none is. Read at each first ask about a forward of a part of a quote
	 * to be paid, for the mid its bound on parts is counted at.
	 */
	primaryPolicy?: () => PrimaryPricePolicy | undefined;
	/** Called after the engine reports the end of a leg of a forward, never inside it. */
	onForward?: (end: AssetForwardEnd) => void;
	/** Called when the engine reports an opening of this node at its point of no return. */
	onFundingSigned?: (context: { channelId: Buffer }) => void;
	/**
	 * The forwarding terms a peer states on its discovery message's terms
	 * page, read for the hint of an asset invoice over a channel of the
	 * private splice profile: `undefined` when it states none. A throw is
	 * said to `onError`, and the invoice names the last terms read.
	 */
	peerTerms?: (peer: Buffer) => Promise<AssetForwardingTerms | undefined>;
}

export interface AssetReceiveOptions {
	peer: Buffer;
	asset: rfq.AssetSpecifier;
	amount: bigint;
	description?: string;
	expirySeconds?: number;
	/** Seconds the quote is asked to last. The invoice never outlives it. */
	quoteLifetimeSeconds?: number;
	/** At least the engine's own minimum. */
	minFinalCltvExpiry?: number;
	/**
	 * Use this quote, already agreed with the peer, in place of asking for a
	 * new one. Refused with `ERR_LIGHTNING_QUOTE_NOT_FOUND` once it is gone.
	 */
	quoteId?: Buffer;
	/**
	 * `false` for an invoice paid by one HTLC: it offers no basic_mpp, for
	 * a peer that does not forward the parts of one payment under its
	 * quote. Left out, the invoice offers basic_mpp where the engine can
	 * collect its parts, unless one unit at the quote's rate is worth at
	 * least the carrier of the peer's channels.
	 */
	inParts?: boolean;
}

/** What a peer agreed to carry an invoice of this wallet for. */
export interface AssetReceiveQuote {
	quoteId: Buffer;
	peer: Buffer;
	assetAmount: bigint;
	/** The invoice amount the asset amount comes to at the rate. */
	milliSatoshi: bigint;
	/** Asset units per BTC. */
	rate: rfq.FixedPoint;
	expiresAt: bigint;
	/** False when the rate is the nominal one two user wallets use. */
	priced: boolean;
}

export interface AssetInvoiceResult extends ICreateInvoiceResult {
	assetAmount: bigint;
	milliSatoshi: bigint;
	quote: AssetReceiveQuote;
	/** Whether the invoice offers basic_mpp, as read from its string: a payer may pay it in parts. */
	inParts: boolean;
}

export interface AssetPayQuoteOptions {
	/** The channel to pay over: one HTLC, and every part, leaves on it. */
	channelId?: Buffer;
	/**
	 * The channels to choose from when no `channelId` names one, in the
	 * order a payment of one HTLC tries them: the payee's peer first, then
	 * the channel that holds the most.
	 */
	channelIds?: Buffer[];
	invoice: string;
	asset: rfq.AssetSpecifier;
	/** The amount to pay, for an invoice that names none. */
	amountMsat?: bigint;
	/** One percent of the amount plus one satoshi by default. */
	maxFeeMsat?: bigint;
	quoteLifetimeSeconds?: number;
}

/** What paying an invoice takes, before anything is sent. */
export interface AssetPayQuote {
	/**
	 * The quote of the first part, which names the payment: that of every
	 * part, unless the payment goes under a quote a channel.
	 */
	quoteId: Buffer;
	peer: Buffer;
	channelId: Buffer;
	paymentHash: Buffer;
	/** The asset units the payment takes at the rate. */
	assetAmount: bigint;
	/** What leaves the channel in Bitcoin terms, routing fee included. */
	milliSatoshi: bigint;
	feeMsat: bigint;
	/** Asset units per BTC: the rate of the first part's quote. */
	rate: rfq.FixedPoint;
	/** When the first of the parts' quotes ends. */
	expiresAt: bigint;
	/**
	 * False when the rate is the nominal one two user wallets use: for a
	 * payment under several quotes, when any of their rates is.
	 */
	priced: boolean;
	/**
	 * The HTLCs the payment goes out as, in the order they are sent: one
	 * for a payment of one HTLC, which leaves on `channelId`.
	 */
	parts: AssetPayQuotePart[];
	/** The bitcoin the parts carry, summed: it leaves with them, beside the fee. */
	carrierMsat: bigint;
}

/** A part of a payment as it is planned: its channel and what it is worth to the payee. */
export interface AssetPaymentPart {
	channelId: Buffer;
	valueMsat: bigint;
	/**
	 * The quote the part goes under, when it is not the payment's
	 * `quoteId`: a payment under a quote a channel has one for each channel.
	 */
	quoteId?: Buffer;
}

/** A part of a payment as its quote prices it. */
export interface AssetPayQuotePart extends AssetPaymentPart {
	/** What its route asks the first hop to carry. */
	routedMsat: bigint;
	assetAmount: bigint;
	/** The quote the part goes under: the payment's `quoteId` for every part of a payment in one quote. */
	quoteId: Buffer;
}

export interface AssetPayOptions extends Omit<
	AssetPayQuoteOptions,
	'quoteLifetimeSeconds' | 'channelId' | 'channelIds'
> {
	/** The channel of the payment's first HTLC. */
	channelId: Buffer;
	/**
	 * For a payment in parts, the parts its quote was given for, in the
	 * order they are sent. Left out, the payment is one HTLC over
	 * `channelId`.
	 */
	parts?: AssetPaymentPart[];
	/**
	 * For a part after the first of a payment in parts: called as
	 * `onHandover` is for the first, immediately before the part is sent.
	 * A throw stops the sending, with that part not sent.
	 */
	onPart?: (circuit: AssetPaymentCircuit) => void;
	/** A part after the first was written down and not sent: the record lets go of it. */
	onPartRefused?: (circuit: AssetPaymentCircuit) => void;
	/** A part after the first went into its channel without confirmed asset records. */
	onPartUnconfirmed?: (circuit: AssetPaymentCircuit) => void;
	/** The quote `quotePayment` returned. */
	quoteId: Buffer;
	/** Refused before any HTLC when the payment would take more. */
	maxAssetAmount: bigint;
	/**
	 * Called with the circuit the HTLC is to leave on, once everything that
	 * can refuse the payment here has passed and immediately before the
	 * engine is called: the place to write the payment down. A throw sends
	 * nothing.
	 */
	onHandover?: (circuit: AssetPaymentCircuit) => void;
	/**
	 * Called as the engine call ends, in the same step, with whether the
	 * engine took an HTLC into the channel.
	 */
	onAnswer?: (admitted: boolean) => void;
}

export interface AssetPaymentResult {
	payment: IPaymentInfo;
	/** The units of the HTLCs that left: every part sent, for a payment in parts. */
	assetAmount: bigint;
	quoteId: Buffer;
	/** For a payment in parts: how many parts were sent. */
	sent?: number;
	/** For a payment in parts that stopped short of its plan: why. */
	stopped?: unknown;
}

/**
 * The most HTLCs one payment goes out as. The engine offers 8 asset HTLCs
 * on one channel at once by default; each part costs the payer a carrier,
 * which the node that takes it keeps, and up to a unit of rounding.
 */
export const MAX_ASSET_PAYMENT_PARTS = 8;
/**
 * The engine's own bound on the asset HTLCs it offers on one channel at
 * once, by default (`maxHtlcs`), which the library cannot read: a host
 * that lowers it has a part past its bound refused before anything of the
 * part is recorded (`ERR_BEIGNET_LN_HTLC_LIMIT`).
 */
const ENGINE_OFFERED_HTLCS = 8;
/** The weight one more HTLC output adds to a commitment transaction. */
const HTLC_OUTPUT_WEIGHT = 172n;
/**
 * The most quotes one peer gives one `quotePayment` call: one for the
 * whole payment, and one more for its parts when a hop's base fee makes
 * them carry more than the first covers.
 */
const PEER_QUOTES_A_CALL = 2;
/**
 * The most quotes one channel is asked in one `quotePayment` call for the
 * parts it carries, under a quote a channel: one for each of the two
 * placings of the parts.
 */
const CHANNEL_QUOTES_A_CALL = 2;
/** The most code points of a peer's refusal `ERR_BEIGNET_LN_NO_QUOTE` says. */
const PEER_MESSAGE_LENGTH = 200;
/**
 * The seconds of its quote's life a payment in parts starts with at least,
 * so that its parts go out while the quote lasts: of the first of its
 * quotes to end, under quotes a channel. `quotePayment` keeps a first
 * placing of quotes a channel, once the second fails, only with as much
 * of its quotes left.
 */
export const PARTS_QUOTE_MARGIN_SECONDS = 20n;

/**
 * True for a character a peer's refusal is said without: a control, a
 * separator of lines or paragraphs, or a character that sets or turns the
 * direction of the text around it.
 */
const unsaid = (point: number): boolean =>
	point <= 0x1f ||
	(point >= 0x7f && point <= 0x9f) ||
	point === 0x061c ||
	point === 0x200e ||
	point === 0x200f ||
	(point >= 0x2028 && point <= 0x202e) ||
	(point >= 0x2066 && point <= 0x2069);

/**
 * The message of a peer's refusal as `ERR_BEIGNET_LN_NO_QUOTE` says it: its
 * bytes read as UTF-8, without controls, trimmed and cut to
 * `PEER_MESSAGE_LENGTH` code points.
 */
const peerMessageOf = (message: Uint8Array): string =>
	[
		...[...Buffer.from(message).toString('utf8')]
			.filter((character) => !unsaid(character.codePointAt(0)!))
			.join('')
			.trim()
	]
		.slice(0, PEER_MESSAGE_LENGTH)
		.join('');

/**
 * True for a peer's refusal of a quote for its size: a reject with the code
 * of a minimum fill not met, or of a fill-or-kill it cannot fill. A tapd
 * peer gives the first for a payment worth more than the largest channel of
 * the wallet with it holds, whatever its other channels hold.
 */
const refusedForSize = (error: unknown): boolean => {
	if (
		!(error instanceof TapError) ||
		error.code !== BeignetLightningErrorCode.NoQuote
	)
		return false;
	const code = error.details?.peerCode;
	return (
		code === rfq.RejectCode.MinFillNotMet ||
		code === rfq.RejectCode.FillOrKillNotViable
	);
};

/** What a quote covers: its accept's fill, or the request's maximum where the accept names none. */
const fillOf = (stored: lightning.StoredQuote): bigint =>
	rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).maxInAsset ||
	rfq.decodeRequest(Buffer.from(stored.request, 'hex')).maxInAsset;

/** A quote's asset units per BTC. */
const rateOf = (stored: lightning.StoredQuote): rfq.FixedPoint =>
	lightning.quoteAssetRate(
		rfq.decodeRequest(Buffer.from(stored.request, 'hex')),
		rfq.decodeAccept(Buffer.from(stored.accept, 'hex'))
	);

/** When a quote ends: its accept's expiry, or the request's when that is sooner. */
const expiryOf = (stored: lightning.StoredQuote): bigint => {
	const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
	const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
	return accept.expiry < request.expiry ? accept.expiry : request.expiry;
};

/** The rate of `rates` at which a millisatoshi costs the most units. */
const dearestOf = (rates: readonly rfq.FixedPoint[]): rfq.FixedPoint =>
	rates.reduce((dearest, rate) =>
		rfq.compareFixedPoint(rate, dearest) > 0 ? rate : dearest
	);

/** A channel a payment may leave on, as it stands when the payment is planned. */
interface SendChannel {
	info: Info;
	/** The units on this side that no HTLC under way has set aside. */
	free: bigint;
	/** The most parts it takes now: its free slots, and the carriers its bitcoin covers. */
	most: number;
	/** The bitcoin each HTLC over it carries. */
	carrier: bigint;
}

/** A part placed on a channel, with what it is worth to the payee. */
interface PlacedPart {
	channel: SendChannel;
	valueMsat: bigint;
}

/** A part with its route. */
interface RoutedPart extends PlacedPart {
	route: IAssetRoute;
	/** What the route asks the first hop to carry. */
	routed: bigint;
}

/** Parts with their routes, the quote each goes under and the units each carries. */
interface PricedParts {
	parts: RoutedPart[];
	quotes: lightning.StoredQuote[];
	units: bigint[];
	/** Whether each channel holds the units of its parts. */
	fits: boolean;
}

const sumOf = (values: readonly bigint[]): bigint =>
	values.reduce((total, value) => total + value, 0n);

/**
 * `count` parts of `total` over `channels`, the fullest first, or
 * `undefined` when they do not hold it. Each channel takes parts while it
 * has a slot and a carrier for one (any number with `unbounded`), each
 * part to the channel that gains the payment the most room by it, so a
 * channel takes a second part only when the route limit asks it. The
 * channel's free units are shared among its parts; each part carries at
 * most what its share is worth at `rate`, less `feeMsat` for its route,
 * and never more than `limit`. Without a rate only the limit bounds a
 * part. The values are as even as those bounds allow: every part at one
 * level, or at its bound where that is lower, and an odd millisatoshi to
 * the first parts.
 */
const placeParts = (
	channels: readonly SendChannel[],
	count: number,
	total: bigint,
	limit: bigint | undefined,
	rate: rfq.FixedPoint | undefined,
	feeMsat: bigint,
	unbounded = false
): PlacedPart[] | undefined => {
	const capOf = (units: bigint): bigint => {
		let cap = limit ?? total;
		if (rate) {
			const worth =
				units > 0n
					? rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate) -
						feeMsat
					: 0n;
			if (worth < cap) cap = worth;
		}
		return cap > 0n ? cap : 0n;
	};
	const capsOf = (channel: SendChannel, parts: number): bigint[] => {
		if (!parts) return [];
		const base = channel.free / BigInt(parts);
		const extra = channel.free % BigInt(parts);
		return Array.from({ length: parts }, (_, index) =>
			capOf(base + (BigInt(index) < extra ? 1n : 0n))
		);
	};
	const counts = channels.map(() => 0);
	for (let placed = 0; placed < count; placed++) {
		let best = -1;
		let gain = 0n;
		channels.forEach((channel, index) => {
			const parts = counts[index];
			if (parts >= (unbounded ? MAX_ASSET_PAYMENT_PARTS : channel.most)) return;
			if (rate && channel.free <= BigInt(parts)) return;
			const more =
				sumOf(capsOf(channel, parts + 1)) - sumOf(capsOf(channel, parts));
			if (best < 0 || more > gain || (more === gain && parts < counts[best])) {
				best = index;
				gain = more;
			}
		});
		if (best < 0) return undefined;
		counts[best] += 1;
	}
	const parts: { channel: SendChannel; cap: bigint }[] = [];
	channels.forEach((channel, index) => {
		for (const cap of capsOf(channel, counts[index]))
			parts.push({ channel, cap });
	});
	const filled = (level: bigint): bigint =>
		sumOf(parts.map((part) => (part.cap < level ? part.cap : level)));
	if (filled(total) < total) return undefined;
	// The highest level no part passes whose parts come to at most the total.
	let low = 0n;
	let high = total;
	while (low < high) {
		const middle = (low + high + 1n) / 2n;
		if (filled(middle) <= total) low = middle;
		else high = middle - 1n;
	}
	const values = parts.map((part) => (part.cap < low ? part.cap : low));
	let left = total - sumOf(values);
	for (let index = 0; index < parts.length && left > 0n; index++)
		if (values[index] < parts[index].cap) {
			values[index] += 1n;
			left -= 1n;
		}
	if (left > 0n || values.some((value) => value <= 0n)) return undefined;
	return parts.map((part, index) => ({
		channel: part.channel,
		valueMsat: values[index]
	}));
};

/** Refuses a payment that no route carries within its fee limit. */
const noRoute = (message: string, details?: object): never => {
	throw new TapError(BeignetLightningErrorCode.Payment, message, {
		details: { noRoute: true, ...details }
	});
};

/**
 * What `amount` units come back as once they were turned into the
 * millisatoshis an invoice carries and back, both at `rate` and both rounded
 * down as the protocol rounds: what a payer who reads the invoice's face
 * sends.
 */
export const unitsAfterRoundTrip = (
	amount: bigint,
	rate: rfq.FixedPoint
): bigint => {
	const face = rfq.unitsToMilliSatoshi({ coefficient: amount, scale: 0 }, rate);
	return face
		? rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(face, rate), 0).coefficient
		: 0n;
};

/**
 * The fewest units an HTLC may carry to settle an invoice for `amount` at
 * `rate`: the invoiced amount, less one unit where the round trip through
 * millisatoshis loses one, and never less than that.
 */
export const fewestInvoiceUnits = (
	amount: bigint,
	rate: rfq.FixedPoint
): bigint =>
	unitsAfterRoundTrip(amount, rate) >= amount ? amount : amount - 1n;

/**
 * Refuses a rate too coarse for `amount`: one under which the amount does
 * not survive the way to millisatoshis and back within one unit. An invoice
 * at such a rate has a face so small that far fewer units are worth it.
 *
 * Also one under which the face comes back as no unit at all, which is an
 * invoice for one unit at a rate with a remainder: a payer that turns the
 * face into units and rounds down, as the upstream implementation does,
 * would have nothing to send.
 */
export const requireFineRate = (amount: bigint, rate: rfq.FixedPoint): void => {
	const back = unitsAfterRoundTrip(amount, rate);
	if (back < amount - 1n)
		refuse(
			BeignetLightningErrorCode.RateTooCoarse,
			`the peer's rate is too coarse for ${amount} units: an invoice at it could be settled with fewer`
		);
	if (back === 0n)
		refuse(
			BeignetLightningErrorCode.RateTooCoarse,
			`the peer's rate does not bring ${amount} units back from millisatoshis as any unit: a payer that rounds down would send none`
		);
};

/** The record of an invoice, with where it stands. */
export interface AssetInvoiceStatus extends lightning.AssetInvoice {
	/**
	 * The units actually received for the invoice: the sum over the HTLCs
	 * that settled it, less those the payer took back on the chain after.
	 * `amount` is what was invoiced.
	 */
	received: bigint;
	/**
	 * `lost` once HTLCs that paid it were taken back on the chain and none
	 * that stays received is left: the node had revealed the preimage, and
	 * the units went back to the payer.
	 */
	status: 'open' | 'settled' | 'lost' | 'cancelled' | 'expired';
}

/** One asset unit for one satoshi, in asset units per BTC. */
export const NOMINAL_ASSET_RATE: rfq.FixedPoint = {
	coefficient: 100_000_000n,
	scale: 0
};

/** True when `rate` values one asset unit at exactly one satoshi. */
/**
 * Blocks added to the final expiry an invoice asks for, as lnd pays. A
 * payee whose chain is a block ahead of this wallet's refuses an HTLC whose
 * expiry is exactly its minimum (lnd answers
 * incorrect_or_unknown_payment_details), and a payment through a peer that
 * forwards takes a moment in which a block may come.
 */
export const FINAL_CLTV_PADDING = 3;

/**
 * The fewest blocks a node of this engine takes between the expiries of the
 * two legs of a forward with an asset leg (the engine's own
 * `ASSET_FORWARD_MIN_CLTV_DELTA`). The hint of an asset invoice never names
 * less, so that a primary forwards the payment.
 */
export const ASSET_FORWARD_MIN_CLTV_DELTA = 40;

/**
 * The terms the hint of an asset invoice names when the wallet holds no
 * forwarding policy of its peer for the channel: lnd's defaults, a base fee
 * of 1,000 msat, 1 ppm and a CLTV delta of 80. Lightning Labs peers (lnd
 * with tapd) keep them unless their operator changes them. A hint that names
 * less than the peer forwards at has the payer refused at the peer: a payer
 * that pays one HTLC learns the peer's terms from the refusal and tries
 * again, but one that splits the payment has every part refused at once,
 * and the payment fails. Naming these costs a payer little where the peer
 * asks less: a peer that forwards for less keeps the difference, at most
 * about a sat and a millionth of the amount a part, and a CLTV delta above
 * the peer's own only lengthens the payment's lock by those blocks.
 */
export const ASSET_HINT_DEFAULT_TERMS: Readonly<{
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}> = Object.freeze({
	feeBaseMsat: 1000,
	feeProportionalMillionths: 1,
	cltvExpiryDelta: 80
});

export const isNominalAssetRate = (rate: rfq.FixedPoint): boolean =>
	rfq.unitsToMilliSatoshi({ coefficient: 1n, scale: 0 }, rate) === 1000n &&
	rfq.unitsToMilliSatoshi({ coefficient: 1_000_000n, scale: 0 }, rate) ===
		1_000_000_000n;

const circuit = (channelId: Buffer, direction: string, id: bigint): string =>
	`${channelId.toString('hex')}:${direction}:${id}`;
/**
 * Where the outgoing asset leg of a forward is reserved: by the HTLC the
 * forward came in on, and touched only by the forward's ends and the
 * backstop of `reconcileReservations`.
 */
const forwardCircuit = (channelId: Buffer, htlcId: bigint): string =>
	`forward:${channelId.toString('hex')}:${htlcId}`;
/** A reservation the book holds, with its quote. */
interface HeldReservation {
	quote: lightning.StoredQuote;
	reservation: lightning.QuoteReservation;
}
/** What the book holds for the forward of one incoming HTLC, by leg. */
interface ForwardHeld {
	incoming?: HeldReservation;
	outgoing?: HeldReservation;
}
type ForwardReservation = Parameters<
	lightning.QuoteBook['reserveAll']
>[0][number];
const fail = (message: string): never => {
	throw new TapError(BeignetLightningErrorCode.Payment, message);
};
const peerKey = (peer: string): Buffer => Buffer.from(peer, 'hex');
// A primary does not know which wallet will pay. Bind the asset and whole
// units in the signed invoice, independently of the later payment quote.
// BOLT 11 metadata is returned unchanged in the final hop.
const DIRECT = Buffer.from('asset-direct-v1');
const directTerms = (asset: rfq.AssetSpecifier, amount: bigint): Buffer => {
	const units = Buffer.alloc(8);
	units.writeBigUInt64BE(amount);
	return Buffer.concat([DIRECT, asset.assetId ?? asset.groupKey!, units]);
};
const directAmount = (
	invoice: IInvoice,
	asset: rfq.AssetSpecifier
): bigint | undefined => {
	const metadata = invoice.metadata;
	if (!metadata?.subarray(0, DIRECT.length).equals(DIRECT)) return undefined;
	const amount = metadata.readBigUInt64BE(metadata.length - 8);
	if (!amount || !metadata.equals(directTerms(asset, amount)))
		return refuse(
			BeignetLightningErrorCode.BadInvoice,
			'the direct invoice names another asset or amount'
		);
	return amount;
};

/** The platform's own generator, so that no Node built-in is imported. */
const randomBytes = (length: number): Uint8Array =>
	globalThis.crypto.getRandomValues(new Uint8Array(length));
const { OFFERED, RECEIVED } = native.channel.HtlcDirection;
const { PENDING: HTLC_PENDING, COMMITTED: HTLC_COMMITTED } =
	native.channel.HtlcState;
/**
 * The payment hash of every invoice whose record was pruned, kept for good
 * with how the invoice ended. The engine keeps an invoice past its expiry,
 * looks at no expiry when an HTLC arrives and has no call that removes an
 * invoice, so a hash made here is never again called someone else's.
 */
const GONE_PREFIX = 'tap/channel/v1/invoice-gone/';
interface GoneRow {
	status: 'paid' | 'lost' | 'expired';
	received: string;
	at: string;
}
/**
 * An invoice that is being made, by the quote it is made under: written
 * before the engine is asked for the invoice, since only the engine's
 * answer gives the payment hash the record is kept under.
 */
const MAKING_PREFIX = 'tap/channel/v1/invoice-making/';
interface MakingRow {
	peer: string;
	quoteId: string;
	scid: string;
	asset: { assetId: string } | { groupKey: string };
	amount: string;
	milliSatoshi: string;
	expiresAt: string;
	rate: { coefficient: string; scale: number };
	directPeer?: true;
}
/** The short channel ID that an invoice made under a quote names as its hint. */
const hintOf = (quoteId: Buffer): Buffer => {
	const scid = Buffer.alloc(8);
	scid.writeBigUInt64BE(rfq.quoteIdToScid(quoteId));
	return scid;
};
/** What each HTLC brought an invoice made here, by payment hash. */
const RECEIVED_PREFIX = 'tap/channel/v1/received/';
/**
 * What each HTLC that paid an invoice made here and that the payer took
 * back on the chain had brought, by payment hash: counted as lost, and no
 * longer under `RECEIVED_PREFIX`.
 */
const LOST_PREFIX = 'tap/channel/v1/lost/';
const UNMATCHED_PREFIX = 'tap/channel/v1/unmatched/';
/** Whether an invoice offers basic_mpp: a payer may pay it in parts. */
const offersBasicMpp = (invoice: IInvoice): boolean =>
	invoice.featureBits?.hasFeature(native.features.Feature.BASIC_MPP) === true;
/**
 * Whether the invoice an HTLC pays offered basic_mpp, read from the
 * engine's record of it that comes with the HTLC. No record, a hold
 * invoice, which stays paid by one HTLC, and a string that does not read
 * or names another payment hash offered nothing.
 */
const offeredParts = (context: IAuxiliaryIncomingHtlc): boolean => {
	const record = context.invoice;
	if (!record || record.hold === true || typeof record.bolt11 !== 'string')
		return false;
	try {
		const invoice = native.invoice.decode(record.bolt11);
		return (
			invoice.paymentHash.equals(context.paymentHash) && offersBasicMpp(invoice)
		);
	} catch {
		return false;
	}
};
/** lnd's no-op record: lnd settles an HTLC that carries it without moving its bitcoin. */
const LND_NO_OP_RECORD = 65544n;
/** A row of units by HTLC (`<channel id>:<HTLC id>`), empty when absent. */
const readUnitsRow = (raw: string | undefined): Record<string, string> => {
	if (raw === undefined) return {};
	try {
		return JSON.parse(raw) as Record<string, string>;
	} catch {
		throw new TapError(
			lightning.LightningErrorCode.Storage,
			'invalid count of the units of an invoice'
		);
	}
};
const sumUnitsRow = (row: Record<string, string>): bigint =>
	Object.values(row).reduce((total, units) => total + BigInt(units), 0n);
/** How many unmatched outcomes are kept: the latest. */
export const MAX_UNMATCHED_OUTCOMES = 256;

/**
 * Whether an error met while an outcome is taken will be the same the next
 * time: a judgement of this library's own, or a row that does not parse.
 * Anything else can pass: an error of the store's or the node's own, and
 * the store's word that the node's storage refused a call.
 */
const willNotPass = (error: unknown): boolean =>
	error instanceof SyntaxError ||
	isUnreadable(error) ||
	(error instanceof TapError &&
		error.code !== lightning.LightningErrorCode.Storage);

/**
 * Quotes, invoices and payments on asset channels: the hooks the engine
 * calls for each asset HTLC, and the calls a wallet makes to be paid and to
 * pay.
 */
export class AssetPayments {
	/**
	 * The wallet's own record of the payments it made. Kept here, by the
	 * object the engine's hooks belong to, so the end of an HTLC is written
	 * down whether or not a wallet's service is running.
	 */
	readonly sent: SentPayments;
	private readonly paying = new Map<string, Promise<void>>();
	readonly quotes: lightning.QuoteBook;
	readonly invoices: lightning.AssetInvoiceBook;
	readonly provider: AssetChannelProvider;
	readonly hooks: Pick<
		Config,
		| 'provider'
		| 'initCustomRecords'
		| 'receiveInParts'
		| 'sendInParts'
		| 'valueIncomingHtlc'
		| 'onFundingSigned'
		| 'onHtlcResolved'
	>;
	private node?: IAssetNode;
	private transport?: BeignetRfqTransport;
	private client?: lightning.RfqClient;
	private server?: lightning.RfqServer;
	private maintenanceTimer?: ReturnType<typeof setInterval>;
	private readonly now: () => bigint;
	private readonly random: (length: number) => Uint8Array;
	private readonly retention: bigint;
	/** The quotes an invoice is being made under in a call that has not returned. */
	private readonly making = new Set<string>();
	/** The last terms each peer's terms page answered (`undefined`: none), by peer. */
	private readonly lastTerms = new Map<
		string,
		AssetForwardingTerms | undefined
	>();
	/**
	 * The view each profile info was completed from, kept with the info for
	 * the call that read it: one call reads each view once.
	 */
	private readonly profiles = new WeakMap<
		object,
		ProfileChannelRead | undefined
	>();

	constructor(private readonly options: AssetPaymentsOptions) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.random = options.randomBytes ?? randomBytes;
		const retention = options.invoiceRetentionSeconds ?? 86400;
		if (!Number.isSafeInteger(retention) || retention < 0)
			throw new TapError(
				BeignetLightningErrorCode.Invalid,
				'invoiceRetentionSeconds must be a whole number of seconds'
			);
		this.retention = BigInt(retention);
		const perPeer = options.maxIssuedQuotesPerPeer;
		if (
			perPeer !== undefined &&
			(!Number.isSafeInteger(perPeer) || perPeer < 1 || perPeer > 65536)
		)
			throw new TapError(
				BeignetLightningErrorCode.Invalid,
				'maxIssuedQuotesPerPeer must be a whole number from 1 to 65536'
			);
		this.sent = new SentPayments(options.store);
		this.quotes = new lightning.QuoteBook(options.store, {
			now: this.now,
			...(perPeer === undefined ? {} : { maxIssuedQuotesPerPeer: perPeer }),
			// A conversion quote is spent once a start used it (#251), and is
			// read after that while it lasts: the book keeps it until it
			// expires, as one not spent.
			keepSpent: isConversionQuote,
			onUnreadable: options.onUnreadable
		});
		this.invoices = new lightning.AssetInvoiceBook(
			options.store,
			undefined,
			options.onUnreadable
		);
		this.provider = new AssetChannelProvider(options.chainParamsHrp, {
			onCloseRefused: (error): void => options.onError?.(error),
			...(options.splitTree === V1 && {
				peerMakesV1: (id: Buffer): boolean => this.peerMakesV1(id)
			})
		});
		this.hooks = {
			provider: this.provider,
			initCustomRecords: lightning.nativeAssetFeatures(options.splitTree),
			// The engine collects the parts of an asset payment, each valued
			// here at what it declares (`valueIncoming`).
			receiveInParts: true,
			// Every asset HTLC this wallet sends takes the engine's path for
			// parts, a payment of one HTLC as a set of one; the wallet splits
			// a payment one HTLC cannot carry (`quotePayment`).
			sendInParts: true,
			valueIncomingHtlc: (context): bigint | undefined =>
				this.valueIncoming(context),
			// Idempotent: the engine may call it again after a restart. What
			// it means is put on record by the service, from the engine's own
			// state, so a call with no service running loses nothing: the
			// service reads the same state when it starts.
			onFundingSigned: (context): void => {
				try {
					this.options.onFundingSigned?.({
						channelId: Buffer.from(context.channelId)
					});
				} catch (error) {
					this.options.onError?.(error);
				}
			},
			onHtlcResolved: (context): void => this.htlcResolved(context)
		};
	}

	/**
	 * Takes the end of an asset HTLC from the engine, and writes it down
	 * before it returns: the engine keeps an outcome, and delivers it again,
	 * until this has returned, so a wallet whose service is not running
	 * loses nothing of it.
	 *
	 * The engine also stops sending over a channel that holds too many
	 * outcomes it could not hand over. So this throws only for what can
	 * pass, a store or a node that could not be asked. What would be the
	 * same the next time is written down as unmatched and taken: an outcome
	 * that conflicts with what is on record, records that cannot be read,
	 * and an outcome this adapter does not know, which ends nothing.
	 */
	private htlcResolved(given: IAuxiliaryHtlcResolved): void {
		const said: string = given.outcome;
		if (said === 'never-sent') return this.neverSent(given);
		if (said !== 'fulfilled' && said !== 'failed')
			return this.unmatched(
				given,
				`the outcome ${JSON.stringify(said)} is not one this wallet knows, so nothing is ended on it`
			);
		// The outcome of an HTLC of a channel of the profile carries its
		// allocations and no records: it is taken as the records they stand
		// for, under the quote of the reservation on its circuit and hash.
		const context =
			given.allocations !== undefined ? this.profileOutcome(given) : given;
		if (!context) return;
		const outcome = said === 'fulfilled' ? 'settled' : 'failed';
		if (
			outcome === 'failed' &&
			context.direction === RECEIVED &&
			context.preimageRevealed === true
		)
			return this.madeHere(context.paymentHash)
				? this.lostReceived(context)
				: this.lostIncoming(context);
		// The units first: after a stop in between the HTLC is still reserved,
		// which keeps the quote and the invoice until its end is told again.
		let received: bigint | undefined;
		if (context.direction === RECEIVED && outcome === 'settled')
			received = this.taking(context, () =>
				this.noteReceived(
					context.paymentHash,
					context.channelId,
					context.htlcId,
					context.auxiliaryAmount
				)
			);
		this.taking(context, () =>
			this.resolveReservation(
				context.peerPubkey,
				context.channelId,
				context.direction,
				context.htlcId,
				context.paymentHash,
				context.customRecords,
				outcome
			)
		);
		if (context.direction === OFFERED)
			this.taking(context, () =>
				this.sent.resolve(
					{
						paymentHash: context.paymentHash,
						channelId: context.channelId,
						htlcId: context.htlcId,
						outcome
					},
					this.node
				)
			);
		this.announce({
			direction: context.direction === OFFERED ? 'sent' : 'received',
			channelId: Buffer.from(context.channelId),
			peer: peerKey(context.peerPubkey),
			paymentHash: Buffer.from(context.paymentHash),
			htlcId: context.htlcId,
			assetAmount: context.auxiliaryAmount,
			outcome,
			...(received === undefined ? {} : { receivedAssetAmount: received })
		});
	}

	/**
	 * An outcome of a channel of the profile with the asset records its
	 * allocations stand for, under the quote of the one reservation on its
	 * circuit with its hash: the engine's outcome names no quote. With none
	 * there, the records name no quote and end nothing, as an overlay
	 * outcome without one. Two or more cannot be told apart: the outcome is
	 * written down as unmatched and nothing is ended. A store that cannot be
	 * read throws, so the engine delivers it again.
	 */
	private profileOutcome(
		context: IAuxiliaryHtlcResolved
	): IAuxiliaryHtlcResolved | undefined {
		const identity = circuit(
			context.channelId,
			context.direction,
			context.htlcId
		);
		const hash = context.paymentHash.toString('hex');
		const named = this.quotes
			.list()
			.filter((quote) =>
				quote.reservations.some(
					(reservation) =>
						reservation.circuit === identity && reservation.paymentHash === hash
				)
			);
		if (named.length > 1) {
			this.unmatched(
				context,
				'two quote reservations name this HTLC and its payment hash, so nothing is ended on it'
			);
			return undefined;
		}
		return {
			...context,
			customRecords: profileRecords(
				context.allocations!,
				named.length ? Buffer.from(named[0].id, 'hex') : undefined
			)
		};
	}

	/**
	 * Whether `paymentHash` is that of an invoice made here, kept or pruned.
	 * A record that cannot be read is taken as none, and the outcome is
	 * then taken as that of an HTLC of no invoice made here; a store that
	 * cannot be asked throws, so that the engine delivers it again.
	 */
	private madeHere(paymentHash: Buffer): boolean {
		try {
			return !!this.invoices.get(paymentHash) || this.gone(paymentHash);
		} catch (error) {
			if (!willNotPass(error)) throw error;
			return false;
		}
	}

	/**
	 * An HTLC received for an invoice made here that the payer took back on
	 * the chain after the node had revealed its preimage, a part of a
	 * payment or the whole. Its units leave the invoice's received row, if
	 * they were counted, for its lost row, in one write, so that they are
	 * counted once. Its reservation stays settled when it had settled, the
	 * quote's payment having happened, and ends failed while it is still
	 * reserved. Said through `onHtlc` with `lost`.
	 */
	private lostReceived(context: IAuxiliaryHtlcResolved): void {
		// The units first, as for one that settled.
		const received = this.taking(context, () =>
			this.noteLost(
				context.paymentHash,
				context.channelId,
				context.htlcId,
				context.auxiliaryAmount
			)
		);
		this.taking(context, () => this.lostReservation(context));
		this.announce({
			direction: 'received',
			channelId: Buffer.from(context.channelId),
			peer: peerKey(context.peerPubkey),
			paymentHash: Buffer.from(context.paymentHash),
			htlcId: context.htlcId,
			assetAmount: context.auxiliaryAmount,
			outcome: 'failed',
			lost: true,
			...(received === undefined ? {} : { receivedAssetAmount: received })
		});
	}

	/**
	 * A received HTLC of no invoice made here, such as a primary's incoming
	 * asset leg of a forward, that the payer took back on the chain after
	 * the node had revealed its preimage. Its reservation is left as for an
	 * invoice's HTLC (`lostReservation`): settled stays settled, with
	 * nothing written down as unmatched, and still reserved ends failed. No
	 * invoice changes, and nothing is counted as lost: the forward's own end
	 * comes through `onForwardLegResolved`. Said through `onHtlc` as failed.
	 */
	private lostIncoming(context: IAuxiliaryHtlcResolved): void {
		this.taking(context, () => this.lostReservation(context));
		this.announce({
			direction: 'received',
			channelId: Buffer.from(context.channelId),
			peer: peerKey(context.peerPubkey),
			paymentHash: Buffer.from(context.paymentHash),
			htlcId: context.htlcId,
			assetAmount: context.auxiliaryAmount,
			outcome: 'failed'
		});
	}

	/**
	 * The reservation of a received HTLC the payer took back on the chain
	 * after the node revealed its preimage: it stays settled when it had
	 * settled, the quote's payment having happened, and ends failed while
	 * it is still reserved. One that names another payment or other units
	 * conflicts, and is written down as unmatched by the caller.
	 */
	private lostReservation(context: IAuxiliaryHtlcResolved): void {
		const records = context.customRecords;
		if (!records) return;
		const htlc = lightning.htlcFromCustomRecords(records);
		if (!htlc.rfqId) return;
		const identity = circuit(context.channelId, RECEIVED, context.htlcId);
		const reservation = this.quotes
			.get(peerKey(context.peerPubkey), htlc.rfqId)
			?.reservations.find((candidate) => candidate.circuit === identity);
		if (!reservation) return;
		if (
			reservation.paymentHash !== context.paymentHash.toString('hex') ||
			reservation.assetAmount !==
				lightning.sumAssetBalances(htlc.balances).toString()
		)
			fail('HTLC outcome conflicts with its quote reservation');
		if (reservation.state === 'reserved')
			this.quotes.resolve(
				peerKey(context.peerPubkey),
				htlc.rfqId,
				identity,
				'failed'
			);
	}

	/**
	 * A try that was recorded and whose HTLC never entered its channel: the
	 * one certain failure, since nothing left the wallet. The try is the one
	 * prepared for this HTLC id on this channel under this payment hash. Its
	 * reservation is released, it ends failed, and the invoice can be paid
	 * again.
	 *
	 * The channel gives the id to its next HTLC. When that HTLC is of the
	 * same payment hash, a later try is in the channel under the id and the
	 * notice is of the try before it, delivered again: nothing is ended.
	 */
	private neverSent(context: IAuxiliaryHtlcResolved): void {
		if (context.direction !== OFFERED)
			return this.unmatched(
				context,
				'a payment that never left is one this wallet offered'
			);
		// The channel gives the id of a part that never left to the next
		// try. The engine keeps this notice with its record of the payment,
		// and a later try at the payment hash replaces that record in the
		// step in which it is given the id: a notice of an earlier try does
		// not outlive it. Until then no try written down here under the id
		// reached the channel, so the notice is true of whichever is on
		// record. One delivered again while the later try's HTLC is in the
		// channel is of the earlier try, and ends nothing.
		if (context.state !== undefined) {
			const there = context.state.htlcs?.get(`offered-${context.htlcId}`);
			if (there?.paymentHash?.equals(context.paymentHash)) return;
		} else {
			// A notice of a channel of the profile has no state: the node's
			// info lists what holds the id. A read that throws throws, and
			// the engine delivers the notice again.
			const info = this.node?.getAuxiliaryChannelInfo(context.channelId);
			if (
				info?.kind === 'profile' &&
				info.htlcs.some(
					(htlc) =>
						htlc.direction === 'offered' &&
						htlc.htlcId === context.htlcId &&
						htlc.paymentHash.equals(context.paymentHash)
				)
			)
				return;
		}
		const identity = circuit(context.channelId, OFFERED, context.htlcId);
		const hash = context.paymentHash.toString('hex');
		this.taking(context, () => {
			for (const quote of this.quotes.list())
				if (
					quote.reservations.some(
						(reservation) =>
							reservation.circuit === identity &&
							reservation.paymentHash === hash &&
							reservation.state === 'reserved'
					)
				)
					this.quotes.releaseUnadmitted(
						peerKey(quote.peer),
						Buffer.from(quote.id, 'hex'),
						identity,
						hash
					);
		});
		// A part of a payment in parts ends on its own entry, and is said
		// as any HTLC is; the payment ends once no part may settle.
		const applied = this.taking(context, () =>
			this.sent.resolve(
				{
					paymentHash: context.paymentHash,
					channelId: context.channelId,
					htlcId: context.htlcId,
					outcome: 'never-sent'
				},
				this.node
			)
		);
		if (!applied) return;
		this.announce({
			direction: 'sent',
			channelId: Buffer.from(context.channelId),
			peer: peerKey(context.peerPubkey),
			paymentHash: Buffer.from(context.paymentHash),
			htlcId: context.htlcId,
			assetAmount: BigInt(applied.assetAmount),
			outcome: 'failed',
			neverSent: true
		});
	}

	/**
	 * Runs one step of taking an outcome. A step that fails for a reason
	 * that will not pass is written down as unmatched, and the outcome is
	 * taken; any other failure is thrown, so the engine delivers again.
	 */
	private taking<T>(
		context: IAuxiliaryHtlcResolved,
		step: () => T
	): T | undefined {
		try {
			return step();
		} catch (error) {
			if (!willNotPass(error)) throw error;
			this.unmatched(
				context,
				error instanceof Error ? error.message : String(error)
			);
			return undefined;
		}
	}

	/** Writes an outcome down as taken and applied to nothing, and says so. */
	private unmatched(context: IAuxiliaryHtlcResolved, reason: string): void {
		const row: UnmatchedOutcome = {
			channelId: context.channelId.toString('hex'),
			direction: context.direction === OFFERED ? 'sent' : 'received',
			htlcId: context.htlcId.toString(),
			paymentHash: context.paymentHash.toString('hex'),
			outcome: String(context.outcome),
			assetAmount: (typeof context.auxiliaryAmount === 'bigint'
				? context.auxiliaryAmount
				: 0n
			).toString(),
			reason: reason.slice(0, 300),
			at: this.now().toString()
		};
		this.keepUnmatched(
			UNMATCHED_PREFIX +
				circuit(context.channelId, context.direction, context.htlcId),
			row,
			`the end of an asset HTLC was taken and applied to nothing: ${reason}`
		);
	}

	/** Keeps an unmatched row under `key`, the latest ones only, and says so. */
	private keepUnmatched(
		key: string,
		row: UnmatchedOutcome,
		said: string
	): void {
		this.options.store.transaction((tx) => {
			tx.put(key, JSON.stringify(row));
			const others = tx.keys(UNMATCHED_PREFIX).filter((kept) => kept !== key);
			const over = others.length + 1 - MAX_UNMATCHED_OUTCOMES;
			if (over <= 0) return;
			// The oldest go first.
			const dated = others.map((kept) => {
				let at = 0n;
				try {
					at = BigInt((JSON.parse(tx.get(kept)!) as UnmatchedOutcome).at);
				} catch {
					// A row that cannot be read is the first to go.
				}
				return { kept, at };
			});
			dated.sort((one, other) =>
				one.at < other.at ? -1 : one.at > other.at ? 1 : 0
			);
			for (const old of dated.slice(0, over)) tx.remove(old.kept);
		});
		try {
			this.options.onError?.(
				new TapError(BeignetLightningErrorCode.Payment, said)
			);
		} catch {
			// A reporter that fails is not the engine's to hear of.
		}
	}

	/** The outcomes taken and applied to nothing, oldest first. */
	unmatchedOutcomes(): UnmatchedOutcome[] {
		const rows = this.options.store.transaction((tx) =>
			tx.keys(UNMATCHED_PREFIX).flatMap((key): UnmatchedOutcome[] => {
				try {
					return [JSON.parse(tx.get(key)!) as UnmatchedOutcome];
				} catch {
					return [];
				}
			})
		);
		return rows.sort((one, other) =>
			BigInt(one.at) < BigInt(other.at)
				? -1
				: BigInt(one.at) > BigInt(other.at)
					? 1
					: 0
		);
	}

	/**
	 * Writes down the units an HTLC brought an invoice made here, under the
	 * HTLC's own circuit so that a second delivery counts nothing twice,
	 * and returns what the invoice has received with them. An HTLC already
	 * counted as lost is not counted again. `undefined` for an HTLC of no
	 * invoice kept here.
	 */
	private noteReceived(
		paymentHash: Buffer,
		channelId: Buffer,
		htlcId: bigint,
		units: bigint
	): bigint | undefined {
		if (typeof units !== 'bigint' || units <= 0n) return undefined;
		// Only for an invoice made here, and while its record is kept.
		if (!this.invoices.get(paymentHash)) return undefined;
		const hash = paymentHash.toString('hex');
		const entry = `${channelId.toString('hex')}:${htlcId}`;
		return this.options.store.transaction((tx) => {
			const row = readUnitsRow(tx.get(RECEIVED_PREFIX + hash));
			if (readUnitsRow(tx.get(LOST_PREFIX + hash))[entry] === undefined) {
				row[entry] = units.toString();
				tx.put(RECEIVED_PREFIX + hash, JSON.stringify(row));
			}
			return sumUnitsRow(row);
		});
	}

	/**
	 * Moves the units of an HTLC the payer took back on the chain from the
	 * received row of an invoice made here to its lost row, in one write,
	 * and returns what the invoice has received without them. The lost row
	 * is a key of its own, so that a library that reads only the received
	 * row finds nothing it does not know. `undefined` for an HTLC of no
	 * invoice kept here.
	 */
	private noteLost(
		paymentHash: Buffer,
		channelId: Buffer,
		htlcId: bigint,
		units: bigint
	): bigint | undefined {
		if (!this.invoices.get(paymentHash)) return undefined;
		const hash = paymentHash.toString('hex');
		const entry = `${channelId.toString('hex')}:${htlcId}`;
		return this.options.store.transaction((tx) => {
			const received = readUnitsRow(tx.get(RECEIVED_PREFIX + hash));
			const lost = readUnitsRow(tx.get(LOST_PREFIX + hash));
			const counted = received[entry];
			const brought =
				typeof units === 'bigint' && units > 0n ? units.toString() : counted;
			if (brought !== undefined) {
				lost[entry] = brought;
				tx.put(LOST_PREFIX + hash, JSON.stringify(lost));
			}
			if (counted !== undefined) {
				delete received[entry];
				if (Object.keys(received).length)
					tx.put(RECEIVED_PREFIX + hash, JSON.stringify(received));
				else tx.remove(RECEIVED_PREFIX + hash);
			}
			return sumUnitsRow(received);
		});
	}

	/** The units received for an invoice, summed over the HTLCs that settled it and were not lost. */
	receivedUnits(paymentHash: Buffer): bigint {
		const raw = this.options.store.transaction((tx) =>
			tx.get(RECEIVED_PREFIX + paymentHash.toString('hex'))
		);
		return sumUnitsRow(readUnitsRow(raw));
	}

	/** The units of the HTLCs that paid an invoice and that the payer took back on the chain. */
	lostUnits(paymentHash: Buffer): bigint {
		const raw = this.options.store.transaction((tx) =>
			tx.get(LOST_PREFIX + paymentHash.toString('hex'))
		);
		return sumUnitsRow(readUnitsRow(raw));
	}

	/** How an invoice ended whose record was pruned. */
	prunedInvoice(paymentHash: Buffer): GoneRow | undefined {
		const raw = this.options.store.transaction((tx) =>
			tx.get(GONE_PREFIX + paymentHash.toString('hex'))
		);
		return raw === undefined ? undefined : (JSON.parse(raw) as GoneRow);
	}

	private gone(paymentHash: Buffer): boolean {
		return this.options.store.transaction(
			(tx) => tx.get(GONE_PREFIX + paymentHash.toString('hex')) !== undefined
		);
	}

	/** The rows of the invoices being made, and the hints of those whose row does not read. */
	private makings(): { rows: MakingRow[]; unread: string[] } {
		const unread: string[] = [];
		const rows = this.options.store.transaction((tx) =>
			tx.keys(MAKING_PREFIX).flatMap((key) => {
				const row = this.passing(key, () => {
					const read = JSON.parse(tx.get(key)!) as MakingRow | null;
					if (!read?.scid) throw new SyntaxError('invalid making row');
					return read;
				});
				if (row) return row;
				const quoteId = Buffer.from(key.slice(MAKING_PREFIX.length), 'hex');
				unread.push(hintOf(quoteId).toString('hex'));
				return [];
			})
		);
		return { rows, unread };
	}

	/** What `read` gives of a record, or undefined where it does not read and the host goes on without it. */
	private passing<T>(key: string, read: () => T): T | undefined {
		try {
			return read();
		} catch (error) {
			if (!this.options.onUnreadable) throw error;
			this.options.onUnreadable(key, error);
			return undefined;
		}
	}

	/** Whether `bolt11` is the invoice `row` was written for: it names the quote's own hint. */
	private madeFor(
		row: Pick<MakingRow, 'scid'> & Partial<Pick<MakingRow, 'peer'>>,
		bolt11: string | undefined
	): boolean {
		if (typeof bolt11 !== 'string') return false;
		const hints = native.invoice.decode(bolt11).routingHints ?? [];
		return hints.some((path) =>
			path.some(
				(hop) =>
					Buffer.from(hop.shortChannelId).toString('hex') === row.scid &&
					(row.peer === undefined ||
						Buffer.from(hop.pubkey).toString('hex') === row.peer)
			)
		);
	}

	/** Writes the record a making row stands for, under the hash the engine gave. */
	private keep(row: MakingRow, paymentHash: Buffer): lightning.AssetInvoice {
		const invoice: lightning.AssetInvoice = {
			paymentHash: Buffer.from(paymentHash),
			asset:
				'assetId' in row.asset
					? { assetId: Buffer.from(row.asset.assetId, 'hex') }
					: { groupKey: Buffer.from(row.asset.groupKey, 'hex') },
			amount: BigInt(row.amount),
			milliSatoshi: BigInt(row.milliSatoshi),
			expiresAt: BigInt(row.expiresAt),
			...(row.directPeer ? { directPeer: true as const } : {}),
			quotes: [
				{
					peer: Buffer.from(row.peer, 'hex'),
					id: Buffer.from(row.quoteId, 'hex'),
					rate: {
						coefficient: BigInt(row.rate.coefficient),
						scale: row.rate.scale
					}
				}
			]
		};
		this.invoices.put(invoice);
		this.options.store.transaction((tx) =>
			tx.remove(MAKING_PREFIX + row.quoteId)
		);
		return invoice;
	}

	/**
	 * The record of an invoice the engine made for this wallet when the
	 * record itself was never written: the write failed, or the process
	 * stopped between the two. Found by the row written before the engine
	 * was asked. A throw refuses the HTLC: while an invoice is being made,
	 * a hash is not called someone else's unless that can be read. A BOLT
	 * 12 invoice of the engine is never one: the engine makes it for an
	 * offer, with an empty bolt11 that names no hint.
	 */
	private adopt(paymentHash: Buffer): lightning.AssetInvoice | undefined {
		const { rows, unread } = this.makings();
		if (!rows.length && !unread.length) return undefined;
		const kept = this.requireNode().getInvoice(paymentHash.toString('hex'));
		if (!kept || kept.bolt12 === true) return undefined;
		const row = rows.find((made) => this.madeFor(made, kept.bolt11));
		if (row) return this.keep(row, paymentHash);
		// The quote's ID is in the key too, so only its own invoice waits for it.
		if (unread.some((scid) => this.madeFor({ scid }, kept.bolt11)))
			refuse(
				BeignetLightningErrorCode.Payment,
				'the record of this asset invoice does not read'
			);
		return undefined;
	}

	/** Reports an HTLC's end after the engine's own transition has returned. */
	private announce(outcome: AssetHtlcOutcome): void {
		const listener = this.options.onHtlc;
		if (!listener) return;
		setImmediate(() => {
			try {
				listener(outcome);
			} catch (error) {
				this.options.onError?.(error);
			}
		});
	}

	/**
	 * What the engine is told about an HTLC that reached this node, on any
	 * channel. There are three answers. A value in millisatoshis accepts the
	 * HTLC at that value. A throw refuses it. `undefined` says it is none of
	 * this wallet's asset business: the engine treats such an HTLC over an
	 * ordinary channel as it would with no provider at all, and refuses one
	 * over an asset channel.
	 *
	 * An HTLC is this wallet's asset business when its payment hash is that
	 * of an invoice made here, or when it carries an asset record. An HTLC
	 * that is neither answers `undefined`, but for one over an asset channel
	 * that ends at this node and whose payment hash is that of an invoice
	 * the engine made, such as an ordinary invoice of the node's. For an
	 * invoice that is not a hold invoice, that one is taken at the bitcoin
	 * it carries on the wire, whatever amount its onion declares, whether
	 * the wallet's service is running or not, and the engine judges it
	 * against its onion and its invoice as over an ordinary channel. A part
	 * of a payment in parts waits on the asset channel until its set is
	 * complete, or, on a node that offers basic_mpp as Beignet does by
	 * default, until the engine fails the set back once its first part came
	 * in longer ago than the engine's MPP timeout (`mppTimeoutMs`, 60
	 * seconds by default), which it looks for every 30 seconds. For a hold
	 * invoice, one whose record's `hold` is truthy as the engine reads it,
	 * it is refused, since the engine would keep it on the asset channel
	 * while the invoice is held. The engine fails it back with
	 * incorrect_or_unknown_payment_details, which ends the payer's payment:
	 * a payer's lnd takes that failure as final and does not try again over
	 * an ordinary channel beside it. While the row of an invoice being
	 * made stands and no node is bound, it is refused: the engine's invoice
	 * of its hash cannot be read to tell the two apart. Such an HTLC with
	 * lnd's no-op record, which would move no bitcoin when it settles, is
	 * refused.
	 *
	 * An HTLC for an invoice made here is refused unless it carries the
	 * invoiced asset, under the quote the invoice names: Bitcoin never
	 * settles an asset invoice, at any amount and on any channel. What it
	 * must carry depends on what the invoice offered, read from the
	 * engine's record of it that comes with the HTLC. An invoice that
	 * offered basic_mpp may be paid in parts, which the engine collects
	 * into one set: each HTLC, a part or the whole, is valued at what its
	 * onion declares it delivers, and refused unless its units come to that
	 * at the invoice's rate, rounded down, so that it falls short by less
	 * than one unit. Any other is paid by one HTLC, which carries the
	 * amount the invoice comes to at the rate it fixed. An HTLC that carries
	 * assets is refused unless it pays such an invoice over a channel funded
	 * with them. Whatever cannot be decided, because a row cannot be read or
	 * the wallet's service is not running, is refused, but for a part valued
	 * here before whose reservation still stands.
	 */
	private valueIncoming(context: IAuxiliaryIncomingHtlc): bigint | undefined {
		// An HTLC of a channel of the private splice profile has no channel
		// state and carries its units in allocations.
		if (context.allocations !== undefined)
			return this.valueProfileIncoming(context);
		if (context.state === undefined)
			return refuse(
				BeignetLightningErrorCode.Payment,
				'an HTLC of the private splice profile carries its units in allocations'
			);
		const carries = lightning.hasAssetHtlcRecords(context.customRecords);
		// A read that cannot answer throws, and a throw refuses: an HTLC is
		// never called someone else's while the invoices cannot be read.
		let invoice = this.invoices.get(context.paymentHash);
		if (!invoice) {
			// The record went with its time, and the engine still has the
			// invoice: nothing settles it any more, Bitcoin least of all.
			// A hash made here is never answered "not mine".
			if (this.gone(context.paymentHash))
				refuse(
					BeignetLightningErrorCode.InvoiceExpired,
					'the asset invoice of this payment hash is past its time'
				);
			// An invoice the engine made whose record was never written.
			invoice = this.adopt(context.paymentHash);
		}
		if (!carries && !invoice) {
			// Bitcoin over an asset channel for an invoice the engine made
			// that was not made here and that is not a hold invoice, such as
			// an ordinary invoice of the node's: taken at what it carries on
			// the wire, whatever its onion declares, for the engine to judge
			// against the onion and its invoice as over an ordinary channel.
			// A part of a payment in parts waits on the channel until its
			// set is complete or the engine's MPP timeout fails it back.
			// The engine refuses an HTLC of an asset channel left unanswered.
			if (
				context.state.auxiliaryState !== undefined &&
				context.isFinalHop &&
				context.invoice
			) {
				// lnd settles an HTLC with its no-op record without moving
				// its bitcoin, where the engine would move it to this side.
				// Other records the peer adds change nothing.
				if (context.customRecords.has(LND_NO_OP_RECORD))
					refuse(
						BeignetLightningErrorCode.Payment,
						'an HTLC that would move no bitcoin when it settles is not taken over an asset channel'
					);
				// The engine keeps an HTLC of a hold invoice, one whose
				// record's `hold` is truthy, on its channel until the invoice
				// is settled or cancelled, so only one for an invoice that is
				// not a hold invoice is taken. The engine fails a refused one
				// back with incorrect_or_unknown_payment_details, which ends
				// the payer's payment: a payer's lnd does not try it again
				// over an ordinary channel beside this one.
				if (context.invoice.hold)
					refuse(
						BeignetLightningErrorCode.Payment,
						'an HTLC for a hold invoice is not taken over an asset channel'
					);
				return context.wireAmountMsat;
			}
			return undefined;
		}
		// A part valued before is valued again whatever the service does:
		// the engine collects a set anew after a restart as its channels
		// come back, which can be before the service has started.
		if (
			this.options.ready &&
			!this.options.ready() &&
			!this.valuedBefore(context)
		)
			refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		if (!carries)
			refuse(
				BeignetLightningErrorCode.Payment,
				'an asset invoice is paid with its asset, never with Bitcoin'
			);
		const htlc = lightning.htlcFromCustomRecords(context.customRecords);
		const units = lightning.sumAssetBalances(htlc.balances);
		if (!htlc.balances.length || !htlc.rfqId || units <= 0n)
			refuse(
				BeignetLightningErrorCode.Payment,
				'an asset HTLC carries an asset amount and the quote it is paid under'
			);
		if (!context.isFinalHop)
			refuse(
				BeignetLightningErrorCode.Payment,
				'this wallet forwards no asset payments'
			);
		const aux = context.state.auxiliaryState;
		const data = aux
			? decodeAssetFunding(aux.channelData)
			: refuse(
					BeignetLightningErrorCode.Payment,
					'asset records arrived over a channel that carries no assets'
				);
		// The units of an HTLC go under the ID of an asset the channel was
		// funded with or, as upstream's RFQ shaping writes them for a channel
		// of a group, under that group's key without its first byte: the
		// same two names the provider takes in `validateHtlc`.
		const declared = data.channel.groupKey?.subarray(1);
		if (
			htlc.balances.some(
				(balance) =>
					!declared?.equals(balance.assetId) &&
					!data.channel.fundedAssets.some((output) =>
						output.assetId.equals(balance.assetId)
					)
			)
		)
			refuse(
				BeignetLightningErrorCode.Payment,
				'the HTLC names an asset the channel was not funded with'
			);
		return this.valueAsset(
			context,
			invoice,
			htlc.rfqId!,
			units,
			context.customRecords,
			(id) =>
				data.channel.groupKey?.subarray(1).equals(id)
					? data.channel.groupKey
					: data.channel.fundedAssets.find((output) =>
							output.assetId.equals(id)
						)?.proof.asset.groupKey?.groupPubKey
		);
	}

	/**
	 * The checks an asset HTLC that ends here makes against its invoice,
	 * and its value by the core, the same over either kind of channel: the
	 * invoice names the peer and `rfqId`; an invoice that offered parts is
	 * paid at what each HTLC declares, any other by `units` the invoice's
	 * rate comes to; then the core reserves the units under the quote, on
	 * the HTLC's circuit, from `customRecords`. `group` names the group of
	 * an asset ID of the channel.
	 */
	private valueAsset(
		context: IAuxiliaryIncomingHtlc,
		invoice: lightning.AssetInvoice | undefined,
		rfqId: Buffer,
		units: bigint,
		customRecords: CustomRecords,
		group: (id: Buffer) => Buffer | undefined
	): bigint | undefined {
		// An invoice that offered basic_mpp may be paid in parts: each HTLC,
		// a part or the whole, is worth what its onion declares, as long as
		// its units come to that at the rate within one unit.
		let declaredMsat: bigint | undefined;
		if (context.isFinalHop && invoice && !invoice.directPeer) {
			const peer = peerKey(context.peerPubkey);
			const hint = invoice.quotes.find(
				(allowed) => allowed.peer.equals(peer) && allowed.id.equals(rfqId)
			);
			if (!hint)
				return refuse(
					BeignetLightningErrorCode.Payment,
					'the invoice does not name this peer and quote'
				);
			if (offeredParts(context)) {
				declaredMsat = context.hopPayload.amountToForwardMsat;
				if (typeof declaredMsat !== 'bigint' || declaredMsat <= 0n)
					refuse(
						BeignetLightningErrorCode.Payment,
						'the HTLC declares no amount: an HTLC that pays an invoice that offered parts is worth what it declares'
					);
			} else {
				// The invoiced amount, less the one unit a payer loses where
				// the way through millisatoshis rounds it down, and never less:
				// the face in millisatoshis says nothing about how few units
				// are enough. Such an invoice is paid with one HTLC, so one
				// carries it all, whatever its onion declares.
				if (units < fewestInvoiceUnits(invoice.amount, hint.rate))
					refuse(
						BeignetLightningErrorCode.Payment,
						'the HTLC carries less of the asset than the invoice asks for'
					);
			}
		}
		return lightning.valueIncomingAssetPayment(
			{
				peer: peerKey(context.peerPubkey),
				paymentHash: context.paymentHash,
				circuit: circuit(context.channelId, RECEIVED, context.htlcId),
				customRecords,
				wireMilliSatoshi: context.wireAmountMsat,
				declaredMilliSatoshi:
					declaredMsat ??
					context.hopPayload.amountToForwardMsat ??
					context.wireAmountMsat,
				...(declaredMsat === undefined
					? {}
					: { valueAtDeclared: true as const }),
				finalHop: context.isFinalHop,
				now: this.now(),
				group,
				acceptedHtlcs: context.acceptedHtlcs.map((shard) => ({
					circuit: circuit(shard.channelId, RECEIVED, shard.htlcId),
					milliSatoshi: shard.amountMsat
				}))
			},
			this.quotes,
			this.invoices
		);
	}

	/**
	 * Values an HTLC of a channel of the private splice profile as an
	 * overlay HTLC is valued, from its allocations and the quote its host
	 * record names: its form, the wallet ready, its asset IDs among the
	 * issuances of the channel's view, the invoice's checks, then the core
	 * with the asset records they stand for. Each refusal comes before any
	 * quote is read.
	 */
	private valueProfileIncoming(
		context: IAuxiliaryIncomingHtlc
	): bigint | undefined {
		if (!context.isFinalHop)
			refuse(
				BeignetLightningErrorCode.Payment,
				'this wallet forwards no asset payments'
			);
		const allocations = context.allocations!;
		const record = context.hostRecord;
		if (
			!allocations.length ||
			allocations.some((item) => item.units <= 0n) ||
			!record ||
			record.length !== 32
		)
			refuse(
				BeignetLightningErrorCode.Payment,
				'an asset HTLC carries an asset amount and the quote it is paid under'
			);
		let invoice = this.invoices.get(context.paymentHash);
		if (!invoice) {
			if (this.gone(context.paymentHash))
				refuse(
					BeignetLightningErrorCode.InvoiceExpired,
					'the asset invoice of this payment hash is past its time'
				);
			invoice = this.adopt(context.paymentHash);
		}
		if (
			this.options.ready &&
			!this.options.ready() &&
			!this.valuedBefore(context)
		)
			refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		// The issuances come from the ledger, not from what the engine lists
		// in flight, so the view is read with no HTLCs.
		const view = readProfileChannel(
			this.options.store,
			context.channelId,
			[],
			(error) => this.options.onError?.(error)
		)?.view;
		if (!payableView(view))
			return refuse(BeignetLightningErrorCode.Payment, PROFILE_UNREADABLE);
		const issuance = (id: string): boolean =>
			view.issuances.some((held) => held.toString('hex') === id);
		if (allocations.some((item) => !issuance(item.assetId)))
			refuse(
				BeignetLightningErrorCode.Payment,
				'the HTLC names an asset the channel was not funded with'
			);
		return this.valueAsset(
			context,
			invoice,
			record!,
			allocations.reduce((sum, item) => sum + item.units, 0n),
			profileRecords(allocations, record),
			(id) => (issuance(id.toString('hex')) ? view.groupKey : undefined)
		);
	}

	/**
	 * Whether an HTLC was valued here before and its reservation is still
	 * reserved: one on its circuit, for its payment hash and its units.
	 */
	private valuedBefore(context: IAuxiliaryIncomingHtlc): boolean {
		try {
			// Over a channel of the profile, the records its allocations and
			// host record stand for.
			const htlc = lightning.htlcFromCustomRecords(
				context.allocations !== undefined
					? profileRecords(context.allocations, context.hostRecord)
					: context.customRecords
			);
			if (!htlc.rfqId) return false;
			const identity = circuit(context.channelId, RECEIVED, context.htlcId);
			const hash = context.paymentHash.toString('hex');
			const units = lightning.sumAssetBalances(htlc.balances).toString();
			return (
				this.quotes
					.get(peerKey(context.peerPubkey), htlc.rfqId)
					?.reservations.some(
						(reservation) =>
							reservation.circuit === identity &&
							reservation.state === 'reserved' &&
							reservation.paymentHash === hash &&
							reservation.assetAmount === units
					) === true
			);
		} catch {
			// What cannot be read was not valued here.
			return false;
		}
	}

	/**
	 * What the engine is told about a forward with an asset leg, asked once
	 * for each incoming HTLC (`prepareForward` of the engine's contract).
	 * Every reservation is kept by the incoming HTLC: an incoming quote's on
	 * the HTLC's own circuit, which `htlcResolved` settles or fails as for a
	 * wallet's received HTLC, and an outgoing quote's on its `forward:`
	 * circuit, which only the forward's ends and the backstop touch. Both
	 * are taken in one write, once every check has passed.
	 *
	 * - Bitcoin in, asset out: the short channel id is a quote this node
	 *   gave to be paid. `undefined` when it is no quote of this node's, so
	 *   that the engine fails the HTLC with unknown_next_peer.
	 * - Asset in, bitcoin out: the incoming HTLC carries exactly the units
	 *   its quote to pay takes, worth the quote's face.
	 * - Asset in, asset out: both, each asset priced by its own quote.
	 *
	 * A second ask about an HTLC is answered from its reservations, the
	 * records rebuilt from the channel, whether or not a primary is started
	 * and whatever the quotes' expiry. Anything else throws, which refuses
	 * the forward, and the forward's own outgoing reservation is let go of
	 * first, since the engine tells nothing of a throw. Refused as well: a
	 * forward over an asset channel the onion names, which has no price.
	 */
	prepareForward(
		request: IAuxiliaryForwardRequest
	): IAuxiliaryForwardTerms | undefined {
		// The form of an incoming leg of the private splice profile, and a
		// leg of a kind this node does not know, are refused before the try:
		// its release would read every quote for a forward that reserved
		// nothing.
		const kind: unknown = request.incoming.kind;
		if (kind === 'profile') profileLeg(request.incoming);
		else if (kind !== undefined)
			fail(
				'this node forwards no payment over a channel of the private splice profile yet'
			);
		try {
			return this.forwardTerms(request);
		} catch (error) {
			try {
				const out = this.forwardHeld(
					request.incoming.channelId,
					request.incoming.htlcId
				).outgoing;
				if (out?.reservation.state === 'reserved')
					this.quotes.releaseUnadmitted(
						peerKey(out.quote.peer),
						Buffer.from(out.quote.id, 'hex'),
						out.reservation.circuit,
						out.reservation.paymentHash
					);
			} catch (release) {
				this.options.onError?.(release);
			}
			throw error;
		}
	}

	private forwardTerms(
		request: IAuxiliaryForwardRequest
	): IAuxiliaryForwardTerms | undefined {
		const incoming = request.incoming;
		const assetIn =
			incoming.auxiliaryChannel ||
			incoming.auxiliaryAmount !== undefined ||
			lightning.hasAssetHtlcRecords(incoming.customRecords);
		const named = request.outgoing;
		// No leg of it is an asset leg: not this node's business.
		if (!assetIn && named && !named.auxiliaryChannel) return undefined;
		if (named?.auxiliaryChannel)
			fail(
				'this node has no price for a forward over an asset channel the onion names'
			);
		let paid: lightning.StoredQuote | undefined;
		if (!named) {
			const quote = this.quotes.findByScid(
				request.shortChannelId.readBigUInt64BE()
			);
			// A conversion quote prices no payment: its alias is no quote's.
			if (!quote || quote.origin !== 'local' || isConversionQuote(quote)) {
				if (!assetIn) return undefined;
				fail('the short channel id is no quote of this node');
			}
			paid = quote;
		}
		const held = this.forwardHeld(incoming.channelId, incoming.htlcId);
		const again = !!(held.incoming || held.outgoing);
		if (!again && !this.options.forwarding?.())
			refuse(
				BeignetLightningErrorCode.NotReady,
				'this node takes no new forward: no primary is started'
			);
		const reservations: ForwardReservation[] = [];
		let incomingValueMsat: bigint | undefined;
		if (assetIn) {
			const leg = this.forwardIncoming(request, held.incoming, again);
			incomingValueMsat = leg.face;
			if (leg.reservation) reservations.push(leg.reservation);
		}
		let out: ReturnType<AssetPayments['forwardOutgoing']> | undefined;
		if (paid) {
			out = this.forwardOutgoing(request, paid, held.outgoing, again);
			if (out.reservation) reservations.push(out.reservation);
		}
		if (reservations.length) this.quotes.reserveAll(reservations);
		return {
			...(out
				? {
						outgoingChannel: {
							channelId: Buffer.from(out.channel.channelId),
							peerPubkey: out.channel.peerPubkey
						}
					}
				: {}),
			...(incomingValueMsat === undefined ? {} : { incomingValueMsat }),
			...(out ? { outgoingHtlc: out.htlc } : {})
		};
	}

	/** The reservations of the forward of one incoming HTLC, by leg. */
	private forwardHeld(channelId: Buffer, htlcId: bigint): ForwardHeld {
		const into = circuit(channelId, RECEIVED, htlcId);
		const out = forwardCircuit(channelId, htlcId);
		const held: ForwardHeld = {};
		for (const quote of this.quotes.list()) {
			if (quote.origin !== 'local') continue;
			for (const reservation of quote.reservations)
				if (reservation.circuit === out) held.outgoing = { quote, reservation };
				else if (reservation.circuit === into)
					held.incoming = { quote, reservation };
		}
		return held;
	}

	/**
	 * The incoming asset leg: an HTLC that carries units of its quote to
	 * pay's asset, under asset IDs its channel was funded with.
	 *
	 * One HTLC of the whole quote carries the units its face comes to, as
	 * the quote's rate rounds them down, under a quote that holds no other
	 * HTLC: it is worth the face, whose rate already holds the payer's
	 * rounding, and is reserved at the face. Any other is a part of a
	 * payment in parts: it is worth what its units come to at the quote's
	 * rate, never more than the face, and is refused unless that covers
	 * what it asks this node to forward. It is reserved at what it forwards,
	 * so that the parts fill the quote up to its face in what this node
	 * pays out, and the units each part brings are worth at least that at
	 * the ask: this node is ahead on every part it takes, its carrier
	 * besides. A quote takes at most `MAX_ASSET_PAYMENT_PARTS` parts that
	 * have not failed. A second ask is answered from the reservation alone,
	 * as the first was: the face for a reservation of the whole, and what
	 * the reserved units are worth, at most the face, for a part.
	 */
	private forwardIncoming(
		request: IAuxiliaryForwardRequest,
		held: HeldReservation | undefined,
		again: boolean
	): { face: bigint; reservation?: ForwardReservation } {
		const incoming = request.incoming;
		// A leg of the private splice profile carries its units in
		// allocations and its quote in the host record; the overlay's in
		// records.
		const profile = incoming.kind === 'profile';
		let leg: {
			rfqId: Buffer;
			units: bigint;
			balances: lightning.AssetBalance[];
		};
		if (profile) leg = profileLeg(incoming);
		else {
			const htlc = lightning.htlcFromCustomRecords(incoming.customRecords);
			leg = {
				rfqId: htlc.rfqId!,
				units: lightning.sumAssetBalances(htlc.balances),
				balances: htlc.balances
			};
			if (!htlc.rfqId || !htlc.balances.length || leg.units <= 0n)
				fail('the incoming HTLC carries no units under a quote');
			if (incoming.auxiliaryAmount !== leg.units)
				fail(
					'the units the incoming HTLC carries are not those its records name'
				);
		}
		const units = leg.units;
		const peer = peerKey(incoming.peerPubkey);
		const quote = this.quotes.get(peer, leg.rfqId);
		if (!quote || quote.origin !== 'local' || isConversionQuote(quote))
			return fail('the incoming HTLC names no quote this node gave its peer');
		const terms = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		if (terms.transferType !== rfq.TransferType.PayInvoice)
			fail('the quote of the incoming HTLC is not one to pay with the asset');
		const group = profile
			? this.profileLegGroup(incoming.channelId, leg.balances)
			: this.overlayLegGroup(incoming.channelId, leg.balances);
		if (
			!lightning.balancesMatchSpecifier(
				leg.balances,
				lightning.quoteAssetSpecifier(terms),
				group
			)
		)
			fail("the HTLC carries an asset other than its quote's");
		const face = accept.maxInAsset || terms.maxInAsset;
		const rate = lightning.quoteAssetRate(terms, accept);
		/** What `amount` units are worth to this node: at the quote's rate, at most the face. */
		const worth = (amount: bigint): bigint => {
			const value = rfq.unitsToMilliSatoshi(
				{ coefficient: amount, scale: 0 },
				rate
			);
			return value < face ? value : face;
		};
		let whole: bigint | undefined;
		try {
			whole = lightning.quotePaymentUnits(terms, accept, face);
		} catch {
			// A face that comes to no unit is paid by parts alone.
		}
		if (held) {
			if (held.quote.id !== quote.id || held.reservation.state !== 'reserved')
				fail('the incoming HTLC of this forward ended already');
			return {
				face:
					held.reservation.assetAmount === whole?.toString() &&
					held.reservation.milliSatoshi === face.toString()
						? face
						: worth(BigInt(held.reservation.assetAmount))
			};
		}
		if (again)
			fail(
				'a second ask about this HTLC finds no reservation of its incoming leg'
			);
		this.requireLiveQuote(quote, accept);
		const reserved = (milliSatoshi: bigint): ForwardReservation => ({
			peer,
			id: leg.rfqId,
			reservation: {
				circuit: circuit(incoming.channelId, RECEIVED, incoming.htlcId),
				paymentHash: request.paymentHash.toString('hex'),
				assetAmount: units.toString(),
				milliSatoshi: milliSatoshi.toString()
			}
		});
		const live = quote.reservations.filter(
			(reservation) => reservation.state !== 'failed'
		);
		if (units === whole && !live.length)
			return { face, reservation: reserved(face) };
		const value = worth(units);
		if (!value || value < request.amountToForwardMsat)
			fail(
				`the HTLC carries ${units} units, worth ${value} msat at its quote's rate, where the forward asks for ${request.amountToForwardMsat} msat`
			);
		if (live.length >= MAX_ASSET_PAYMENT_PARTS)
			fail(
				`the quote takes no more parts: it has taken ${live.length}, the most one payment is sent in`
			);
		return {
			face: value,
			reservation: reserved(request.amountToForwardMsat)
		};
	}

	/**
	 * The group of each asset ID an overlay leg names, from its channel's
	 * funding, once every ID is one the channel was funded with or, as
	 * valueIncoming reads them, the group's key without its first byte.
	 */
	private overlayLegGroup(
		channelId: Buffer,
		balances: readonly lightning.AssetBalance[]
	): (id: Buffer) => Buffer | undefined {
		const info = this.overlayInfo(channelId);
		if (!info) return fail('the incoming HTLC came in on no asset channel');
		const data = decodeAssetFunding(info.channelData);
		const declared = data.channel.groupKey?.subarray(1);
		if (
			balances.some(
				(balance) =>
					!declared?.equals(balance.assetId) &&
					!data.channel.fundedAssets.some((output) =>
						output.assetId.equals(balance.assetId)
					)
			)
		)
			fail('the HTLC names an asset its channel was not funded with');
		return (id) =>
			declared?.equals(id)
				? data.channel.groupKey
				: data.channel.fundedAssets.find((output) => output.assetId.equals(id))
						?.proof.asset.groupKey?.groupPubKey;
	}

	/**
	 * The group of each asset ID a leg of the private splice profile names:
	 * the group of the channel's view, once every ID is among the view's
	 * issuances. A channel of the profile names issuances only, so there is
	 * no group-key form of an ID. Its ledger must read.
	 */
	private profileLegGroup(
		channelId: Buffer,
		balances: readonly lightning.AssetBalance[]
	): (id: Buffer) => Buffer | undefined {
		const info = this.paymentInfo(channelId);
		if (info?.kind !== 'profile')
			return fail('the incoming HTLC came in on no asset channel');
		const view = this.profileReadOf(info)?.view;
		if (!payableView(view))
			return refuse(BeignetLightningErrorCode.Payment, PROFILE_UNREADABLE);
		if (
			balances.some(
				(balance) => !view.issuances.some((id) => id.equals(balance.assetId))
			)
		)
			fail('the HTLC names an asset its channel was not funded with');
		return () => view.groupKey;
	}

	/**
	 * The outgoing asset leg of a quote this node gave to be paid, over a
	 * usable asset channel with the quote's peer that holds its units and is
	 * not the incoming one, the fullest first, with records and a carrier as
	 * a payment of this node's has.
	 *
	 * A forward worth at least the quote's face pays the whole quote, and
	 * is reserved at the face. One worth less is a part of a payment in
	 * parts: its units are what it is worth at the quote's rate, rounded
	 * down, and it is reserved at what those are worth at the rate. On a
	 * first ask a part is taken only when it pays its own carrier at the
	 * mid and stays within the bound of the quote's price
	 * (`requirePartPays`), checked before anything is reserved. A second
	 * ask is answered from the reservation by the same rule, whatever the
	 * mid and the bound.
	 */
	private forwardOutgoing(
		request: IAuxiliaryForwardRequest,
		quote: lightning.StoredQuote,
		held: HeldReservation | undefined,
		again: boolean
	): {
		channel: Info;
		htlc: {
			customRecords: CustomRecords;
			wireAmountMsat: bigint;
			allocations?: IAssetUpdateAmount[];
			hostRecord?: Buffer;
		};
		reservation?: ForwardReservation;
	} {
		const terms = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		if (terms.transferType !== rfq.TransferType.ReceivePayment)
			fail(
				'the quote the short channel id names is not one to be paid in the asset'
			);
		const fill = accept.maxInAsset || terms.maxInAsset;
		const rate = lightning.quoteAssetRate(terms, accept);
		const face = rfq.unitsToMilliSatoshi({ coefficient: fill, scale: 0 }, rate);
		const whole = request.amountToForwardMsat >= face;
		const units = whole
			? fill
			: rfq.scaleFixedPoint(
					rfq.milliSatoshiToUnits(request.amountToForwardMsat, rate),
					0
				).coefficient;
		if (!units)
			fail('the forward is worth less than one unit at the rate of its quote');
		const worth = whole
			? face
			: rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
		if (held) {
			if (
				held.quote.id !== quote.id ||
				held.reservation.state !== 'reserved' ||
				held.reservation.assetAmount !== units.toString()
			)
				fail('the outgoing leg of this forward ended already');
		} else {
			if (again)
				fail(
					'a second ask about this HTLC finds no reservation of its outgoing leg'
				);
			this.requireLiveQuote(quote, accept);
		}
		const specifier = lightning.quoteAssetSpecifier(terms);
		const incoming = request.incoming;
		// The engine takes a plain final inbound (no kind, no raw `Channel`,
		// as it tells one) only toward the profile, so profile channels go
		// first for it. Without the opt-in the engine never asks about one.
		const plainFinal =
			!incoming.auxiliaryChannel &&
			incoming.kind === undefined &&
			!this.requireNode().getRawChannel(incoming.channelId);
		// A profile channel holds what its ledger leaves free of sends not
		// admitted yet, and carries an add only with one carrier of bitcoin.
		const holds = (info: Info): bigint =>
			info.kind === 'profile' ? this.freeUnits(info) : info.localAssetBalance;
		const channel = this.paymentChannels(quote.peer)
			.filter(
				(info) =>
					// The peer the engine sends the HTLC to is the info's.
					info.peerPubkey === quote.peer &&
					info.state === native.channel.ChannelState.NORMAL &&
					!info.channelId.equals(incoming.channelId) &&
					this.matches(info, specifier) &&
					holds(info) >= units &&
					(info.kind !== 'profile' ||
						info.localBalanceMsat >= carrierMsat(info.dustLimitSatoshis))
			)
			// A part goes over the channel whose carrier is the smallest,
			// the fullest of those, on a first ask and a second alike: a
			// second ask after a stop then takes no channel whose carrier
			// is larger than the one its first ask found the part pays.
			// The whole quote goes over the fullest channel, as before.
			.sort((a, b) => {
				if (plainFinal && (a.kind === 'profile') !== (b.kind === 'profile'))
					return a.kind === 'profile' ? -1 : 1;
				if (!whole) {
					const left = carrierMsat(a.dustLimitSatoshis);
					const right = carrierMsat(b.dustLimitSatoshis);
					if (left !== right) return left < right ? -1 : 1;
				}
				return holds(a) > holds(b) ? -1 : 1;
			})[0];
		if (!channel)
			return refuse(
				BeignetLightningErrorCode.InsufficientOutbound,
				"no asset channel with the quote's peer holds its units on this side"
			);
		if (!held && !whole)
			this.requirePartPays(request, quote, terms, units, fill, face, channel);
		const id = Buffer.from(quote.id, 'hex');
		return {
			channel,
			htlc: this.assetHtlc(channel, units, id),
			...(held
				? {}
				: {
						reservation: {
							peer: peerKey(quote.peer),
							id,
							reservation: {
								circuit: forwardCircuit(
									request.incoming.channelId,
									request.incoming.htlcId
								),
								paymentHash: request.paymentHash.toString('hex'),
								assetAmount: units.toString(),
								milliSatoshi: worth.toString()
							}
						}
					})
		};
	}

	/**
	 * Refuses, on a first ask, a part of a quote to be paid that does not
	 * pay its own way, before anything is reserved: what the part pays has
	 * to cover what its units are worth at the mid of the started primary's
	 * policy now and the carrier of the channel it goes out on, so that the
	 * node never pays out more than a part brought, whatever the payer and
	 * the receiver do; and the quote's price has to pay for one more part's
	 * carrier (`partBound`). With no primary started, no policy for the
	 * asset, or a mid that cannot be read or is not positive, no part is
	 * taken, only a forward of the whole quote. Each refusal is
	 * `ERR_BEIGNET_LN_PRICE_BOUND`.
	 */
	private requirePartPays(
		request: IAuxiliaryForwardRequest,
		quote: lightning.StoredQuote,
		terms: rfq.QuoteRequest,
		units: bigint,
		fill: bigint,
		face: bigint,
		channel: Info
	): void {
		const mid = this.partMid(terms);
		if (!mid)
			return refuse(
				BeignetLightningErrorCode.PriceBound,
				'this node forwards no part of a quote without a mid to price it at: no primary is started, its policy has no entry for the asset, or its mid cannot be read'
			);
		const carrier = carrierMsat(channel.dustLimitSatoshis);
		const worth = rfq.unitsToMilliSatoshi(
			{ coefficient: units, scale: 0 },
			mid
		);
		if (request.amountToForwardMsat - worth < carrier)
			refuse(
				BeignetLightningErrorCode.PriceBound,
				`the part pays less than its own carrier at the quote's price: ${request.amountToForwardMsat} msat for ${units} units worth ${worth} msat at the mid now and a carrier of ${carrier} msat`
			);
		const bound = this.partBound(quote, terms, mid, fill, face);
		const taken = quote.reservations.filter(
			(reservation) => reservation.state !== 'failed'
		).length;
		if (BigInt(taken) + 1n > bound)
			refuse(
				BeignetLightningErrorCode.PriceBound,
				`the quote's price pays for no further part's carrier: at the mid now it pays for ${bound} part${
					bound === 1n ? '' : 's'
				} in all`
			);
	}

	/**
	 * The mid a part of a quote to be paid is priced at: the current
	 * `rate()` of the started primary's policy for the quote's asset, found
	 * as the price finds it, groups included. `undefined` with no primary
	 * started, no entry for the asset, or a mid that throws or is not a
	 * positive rate.
	 */
	private partMid(terms: rfq.QuoteRequest): rfq.FixedPoint | undefined {
		const asset = lightning.quoteAssetSpecifier(terms);
		const entry = this.options
			.primaryPolicy?.()
			?.assets.find((candidate) => sameAsset(candidate.asset, asset));
		if (!entry) return undefined;
		try {
			const mid = entry.rate();
			rfq.requirePositiveRate(mid);
			return mid;
		} catch {
			// A mid that cannot be read prices no part.
			return undefined;
		}
	}

	/**
	 * How many parts of a quote to be paid this node forwards, each with a
	 * carrier of its own: as many as the quote's price pays the carriers
	 * of. The price holds one carrier and a margin over what the quote's
	 * units are worth at the mid (`primaryNodePrice`): each part past the
	 * first costs one more carrier out of that margin, counted at `mid`,
	 * and with the largest carrier of the peer's usable asset channels for
	 * the asset, as the price takes it. One with no such channel, or no
	 * margin left.
	 */
	private partBound(
		quote: lightning.StoredQuote,
		terms: rfq.QuoteRequest,
		mid: rfq.FixedPoint,
		fill: bigint,
		face: bigint
	): bigint {
		const asset = lightning.quoteAssetSpecifier(terms);
		const carrier = this.paymentChannels(quote.peer)
			.filter(
				(info) =>
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, asset)
			)
			.reduce((most, info) => {
				const own = carrierMsat(info.dustLimitSatoshis);
				return own > most ? own : most;
			}, 0n);
		if (!carrier) return 1n;
		const margin =
			face -
			carrier -
			rfq.unitsToMilliSatoshi({ coefficient: fill, scale: 0 }, mid);
		return margin > 0n ? 1n + margin / carrier : 1n;
	}

	/** Refuses a quote that takes no new HTLC: spent, or past its expiry. */
	private requireLiveQuote(
		quote: lightning.StoredQuote,
		accept: rfq.QuoteAccept
	): void {
		if (quote.spent)
			refuse(
				BeignetLightningErrorCode.QuoteExpired,
				'the quote was used: the payment it priced is over'
			);
		if (accept.expiry <= this.now())
			refuse(BeignetLightningErrorCode.QuoteExpired, 'the quote has expired');
	}

	/**
	 * Takes the end of a leg of a forward this node took on, and returns
	 * once it is applied: the engine tells it again until this returns.
	 * The outgoing asset leg ends on its reservation: fulfilled settles it
	 * and spends the quote, failed frees the quote for another try, never
	 * offered lets it go. The incoming reservation is left to the incoming
	 * HTLC's own end (`htlcResolved`). An end already applied, or one with
	 * nothing reserved, changes nothing. One that will not apply the next
	 * time either is written down as unmatched under a key of the forward's
	 * own and taken, so that the engine's bound on ends it holds never
	 * fills. Each end is said through `onForward`.
	 */
	onForwardLegResolved(resolution: IAuxiliaryForwardLegResolution): void {
		const said: string = resolution.outcome;
		const leg: string = resolution.leg;
		if (
			(leg !== 'incoming' && leg !== 'outgoing') ||
			!['fulfilled', 'failed', 'never-offered'].includes(said)
		)
			return this.unmatchedForward(
				resolution,
				`the end ${JSON.stringify(said)} of a leg ${JSON.stringify(leg)} is not one this node knows, so nothing is ended on it`
			);
		let held: ForwardHeld = {};
		this.forwardTaking(resolution, () => {
			held = this.forwardHeld(
				resolution.incomingChannelId,
				resolution.incomingHtlcId
			);
		});
		const out = held.outgoing;
		if (leg === 'outgoing' && out)
			this.forwardTaking(resolution, () => {
				const { quote, reservation } = out;
				// A leg of the profile names its units by allocations as well:
				// their sum is the HTLC's units and the reservation's.
				const given = resolution.allocations;
				if (
					reservation.paymentHash !== resolution.paymentHash.toString('hex') ||
					(typeof resolution.auxiliaryAmount === 'bigint' &&
						resolution.auxiliaryAmount.toString() !==
							reservation.assetAmount) ||
					(given !== undefined &&
						(!Array.isArray(given) ||
							given.some((item) => typeof item?.units !== 'bigint') ||
							given.reduce((sum, item) => sum + item.units, 0n) !==
								resolution.auxiliaryAmount ||
							resolution.auxiliaryAmount!.toString() !==
								reservation.assetAmount))
				)
					fail("the end conflicts with the forward's reservation");
				const peer = peerKey(quote.peer);
				const id = Buffer.from(quote.id, 'hex');
				if (said === 'never-offered') {
					if (reservation.state !== 'reserved')
						fail(
							`an outgoing leg never offered had ended ${reservation.state} before`
						);
					this.quotes.releaseUnadmitted(
						peer,
						id,
						reservation.circuit,
						reservation.paymentHash
					);
				} else {
					const state = said === 'fulfilled' ? 'settled' : 'failed';
					if (reservation.state !== state)
						this.quotes.resolve(peer, id, reservation.circuit, state);
				}
			});
		this.announceForward(resolution, held);
	}

	/** One step of taking a forward's end, as `taking` is for an HTLC's. */
	private forwardTaking(
		resolution: IAuxiliaryForwardLegResolution,
		step: () => void
	): void {
		try {
			step();
		} catch (error) {
			if (!willNotPass(error)) throw error;
			this.unmatchedForward(
				resolution,
				error instanceof Error ? error.message : String(error)
			);
		}
	}

	private unmatchedForward(
		resolution: IAuxiliaryForwardLegResolution,
		reason: string
	): void {
		const into = Buffer.from(resolution.incomingChannelId).toString('hex');
		const id = String(resolution.incomingHtlcId);
		const leg = String(resolution.leg);
		this.keepUnmatched(
			`${UNMATCHED_PREFIX}forward:${into}:${id}:${leg}`,
			{
				channelId: resolution.channelId
					? Buffer.from(resolution.channelId).toString('hex')
					: into,
				direction: leg === 'outgoing' ? 'sent' : 'received',
				htlcId:
					resolution.htlcId === undefined ? id : String(resolution.htlcId),
				paymentHash: Buffer.from(resolution.paymentHash).toString('hex'),
				outcome: String(resolution.outcome),
				assetAmount: (typeof resolution.auxiliaryAmount === 'bigint'
					? resolution.auxiliaryAmount
					: 0n
				).toString(),
				reason: reason.slice(0, 300),
				at: this.now().toString(),
				forward: { incomingChannelId: into, incomingHtlcId: id, leg }
			},
			`the end of a leg of a forward was taken and applied to nothing: ${reason}`
		);
	}

	/** Says a forward's end after the engine's own call has returned. */
	private announceForward(
		resolution: IAuxiliaryForwardLegResolution,
		held: ForwardHeld
	): void {
		const listener = this.options.onForward;
		if (!listener) return;
		const outgoing = resolution.leg === 'outgoing';
		const own = outgoing ? held.outgoing : held.incoming;
		const other = outgoing ? held.incoming : held.outgoing;
		const units =
			typeof resolution.auxiliaryAmount === 'bigint'
				? resolution.auxiliaryAmount
				: own && BigInt(own.reservation.assetAmount);
		let quoteId = (units === undefined ? other : own)?.quote.id;
		if (!quoteId && units !== undefined)
			try {
				quoteId = lightning
					.htlcFromCustomRecords(resolution.customRecords)
					.rfqId?.toString('hex');
			} catch {
				// Records that do not read name no quote.
			}
		const end: AssetForwardEnd = {
			incomingChannelId: Buffer.from(resolution.incomingChannelId),
			incomingHtlcId: resolution.incomingHtlcId,
			paymentHash: Buffer.from(resolution.paymentHash),
			leg: resolution.leg,
			outcome: resolution.outcome,
			onChain: resolution.onChain === true,
			...(resolution.channelId
				? { channelId: Buffer.from(resolution.channelId) }
				: {}),
			...(quoteId ? { quoteId: Buffer.from(quoteId, 'hex') } : {}),
			...(units !== undefined
				? { assetAmount: units }
				: other
					? { milliSatoshi: BigInt(other.reservation.milliSatoshi) }
					: {}),
			...(!outgoing &&
			resolution.outcome === 'failed' &&
			resolution.preimageRevealed === true
				? { loss: true as const }
				: {})
		};
		setImmediate(() => {
			try {
				listener(end);
			} catch (error) {
				this.options.onError?.(error);
			}
		});
	}

	/**
	 * Whether a forward is over as far as its quote goes: the quote has
	 * expired, and the incoming HTLC is gone from its channel, which is open
	 * and whose state is current. It covers an end the engine never told.
	 * An incoming channel of the private splice profile has no raw
	 * `Channel`: there its info must list no received HTLC of the id, with
	 * nothing of this side's still to be carried by a round, and its view
	 * must read. A read that throws keeps the forward. A forward from a
	 * plain final inbound has neither, and the engine's own row ends it.
	 */
	private forwardOver(
		quote: lightning.StoredQuote,
		channelId: Buffer,
		htlcId: bigint
	): boolean {
		if (rfq.decodeAccept(Buffer.from(quote.accept, 'hex')).expiry > this.now())
			return false;
		const raw = this.requireNode().getRawChannel(channelId);
		if (!raw) {
			try {
				const info = this.paymentInfo(channelId);
				const view = info && this.profileReadOf(info)?.view;
				return (
					info?.kind === 'profile' &&
					payableView(view) &&
					info.state === native.channel.ChannelState.NORMAL &&
					!info.outbox &&
					!info.undelivered &&
					!info.roundInProgress &&
					!info.htlcs.some(
						(htlc) => htlc.direction === 'received' && htlc.htlcId === htlcId
					)
				);
			} catch {
				// What cannot be read proves nothing over.
				return false;
			}
		}
		const state = raw.getFullState();
		if (
			!state ||
			state.state !== native.channel.ChannelState.NORMAL ||
			native.channel.isRecencyUnproven(state) ||
			native.channel.mustNotBroadcastCommitment(state)
		)
			return false;
		return ![
			...state.htlcs.values(),
			...(state.signedLocalRemovals ?? [])
		].some((entry) => entry.direction === RECEIVED && entry.id === htlcId);
	}

	/** The hooks go into the node's config before it is built; bind it once it is. */
	bind(node: unknown): void {
		if (this.node) fail('Asset payment service is already bound');
		const bound = requireAssetNode(node);
		this.node = bound;
		this.transport = new BeignetRfqTransport(bound);
		this.client = new lightning.RfqClient(this.transport, { now: this.now });
		if (this.options.price)
			this.server = new lightning.RfqServer(this.transport, this.quotes, {
				price: (
					peer,
					request
				): ReturnType<lightning.RfqServerOptions['price']> => {
					this.quotes.prune();
					return this.options.price!(peer, request);
				},
				rejectMessage: (error, request): string | undefined =>
					rejectWordOf(
						error,
						isConversionRequest(request)
							? CONVERSION_REJECT_WORDS
							: PAYMENT_REJECT_WORDS
					),
				now: this.now,
				onError: (error): void => this.options.onError?.(error)
			});
		const reconcile = (): void => {
			try {
				this.reconcileReservations();
			} catch (error) {
				this.options.onError?.(error);
			}
		};
		// Not all of it has to work before the node starts: a throw here keeps a
		// node with an asset channel from starting, over one row that does not
		// read. Each pass of the service tries the same again.
		reconcile();
		this.maintenanceTimer = setInterval(reconcile, 60_000);
		this.maintenanceTimer.unref?.();
	}

	/**
	 * Settles or releases quote reservations the engine can prove the outcome
	 * of, and prunes quotes and invoices that are over. A reservation whose
	 * outcome is not provable stays.
	 */
	reconcileReservations(): {
		failed: number;
		released: number;
		settled: number;
		retained: number;
		quotesPruned: number;
		invoicesPruned: number;
	} {
		const node = this.requireNode();
		const result = {
			failed: 0,
			released: 0,
			settled: 0,
			retained: 0,
			quotesPruned: 0,
			invoicesPruned: 0
		};
		for (const quote of this.quotes.list()) {
			for (const reservation of quote.reservations) {
				if (reservation.state !== 'reserved') continue;
				const forward = /^forward:([0-9a-f]{64}):(0|[1-9][0-9]*)$/.exec(
					reservation.circuit
				);
				if (forward) {
					if (
						this.forwardOver(
							quote,
							Buffer.from(forward[1], 'hex'),
							BigInt(forward[2])
						)
					) {
						this.quotes.releaseUnadmitted(
							peerKey(quote.peer),
							Buffer.from(quote.id, 'hex'),
							reservation.circuit,
							reservation.paymentHash
						);
						result.released++;
					} else result.retained++;
					continue;
				}
				const parts =
					/^([0-9a-f]{64}):(OFFERED|RECEIVED):(0|[1-9][0-9]*)$/.exec(
						reservation.circuit
					);
				if (!parts) {
					result.retained++;
					continue;
				}
				const channelId = Buffer.from(parts[1], 'hex');
				const direction = parts[2] as HtlcDirection;
				const id = BigInt(parts[3]);
				const answered = node.getAuxiliaryChannelInfo(channelId);
				// A channel of the profile: a send's reservation is written
				// before the engine records the part, so a stop between the
				// two leaves one that no outcome names. It is released while the
				// info's next id is still its id and no offered HTLC holds it.
				// An add the engine admitted has moved the next id past it or is
				// listed, so nothing in flight is released.
				if (answered?.kind === 'profile') {
					if (
						answered.peerPubkey === quote.peer &&
						direction === OFFERED &&
						answered.nextLocalHtlcId === id &&
						!answered.htlcs.some(
							(htlc) => htlc.direction === 'offered' && htlc.htlcId === id
						)
					) {
						this.quotes.releaseUnadmitted(
							peerKey(quote.peer),
							Buffer.from(quote.id, 'hex'),
							reservation.circuit,
							reservation.paymentHash
						);
						result.released++;
					} else result.retained++;
					continue;
				}
				const info = answered?.kind === undefined ? answered : undefined;
				const state = node.getRawChannel(channelId)?.getFullState();
				if (
					!info ||
					info.peerPubkey !== quote.peer ||
					!state?.auxiliaryState ||
					native.channel.isRecencyUnproven(state) ||
					native.channel.mustNotBroadcastCommitment(state)
				) {
					result.retained++;
					continue;
				}
				const terminal = state.auxiliaryState.resolvedHtlcs?.get(
					`${direction}:${id}`
				);
				if (terminal) {
					let matches = false;
					try {
						const htlc = lightning.htlcFromCustomRecords(
							terminal.customRecords ?? new Map()
						);
						matches =
							terminal.direction === direction &&
							terminal.htlcId === id &&
							terminal.paymentHash.toString('hex') ===
								reservation.paymentHash &&
							htlc.rfqId?.toString('hex') === quote.id &&
							terminal.auxiliaryAmount.toString() === reservation.assetAmount &&
							lightning.sumAssetBalances(htlc.balances).toString() ===
								reservation.assetAmount;
					} catch {
						// Evidence that does not read cannot release a reservation.
					}
					if (!matches) {
						result.retained++;
						continue;
					}
					const outcome =
						terminal.outcome === 'fulfilled' ? 'settled' : 'failed';
					this.quotes.resolve(
						peerKey(quote.peer),
						Buffer.from(quote.id, 'hex'),
						reservation.circuit,
						outcome
					);
					result[outcome]++;
					continue;
				}
				const entries = [
					...state.htlcs.values(),
					...(state.signedLocalRemovals ?? [])
				];
				const current = entries.find(
					(entry) => entry.direction === direction && entry.id === id
				);
				const resolved = this.resolvedChainOutput(
					channelId,
					direction,
					id,
					Buffer.from(reservation.paymentHash, 'hex')
				);
				if (current && resolved) {
					let matches = false;
					try {
						const terms = lightning.htlcFromCustomRecords(
							current.customRecords ?? new Map()
						);
						const preimage = resolved.receivedHtlcSpend!.preimage;
						matches =
							current.paymentHash.toString('hex') === reservation.paymentHash &&
							current.auxiliaryAmount?.toString() === reservation.assetAmount &&
							terms.rfqId?.toString('hex') === quote.id &&
							lightning.sumAssetBalances(terms.balances).toString() ===
								reservation.assetAmount &&
							(preimage === undefined ||
								(/^[0-9a-f]{64}$/.test(preimage) &&
									encoding
										.sha256(Buffer.from(preimage, 'hex'))
										.toString('hex') === reservation.paymentHash));
					} catch {
						// Chain evidence that is not bound to the quote cannot retire it.
					}
					if (matches) {
						const outcome = resolved.receivedHtlcSpend!.preimage
							? 'settled'
							: 'failed';
						this.quotes.resolve(
							peerKey(quote.peer),
							Buffer.from(quote.id, 'hex'),
							reservation.circuit,
							outcome
						);
						result[outcome]++;
						continue;
					}
				}
				if (
					!current &&
					direction === OFFERED &&
					state.localHtlcCounter === id
				) {
					this.quotes.releaseUnadmitted(
						peerKey(quote.peer),
						Buffer.from(quote.id, 'hex'),
						reservation.circuit,
						reservation.paymentHash
					);
					result.released++;
				} else result.retained++;
			}
		}
		const liveHashes = new Set<string>();
		let uncertain = false;
		for (const channel of node.listChannels()) {
			const state = node.getRawChannel(channel.channelId)?.getFullState();
			if (!state) {
				// A channel of the profile has no raw Channel: its info lists
				// the HTLCs in it. A listed channel with no info, or whose info
				// cannot be read, stays uncertain.
				let info: ReturnType<IAssetNode['getAuxiliaryChannelInfo']>;
				try {
					info = node.getAuxiliaryChannelInfo(channel.channelId);
				} catch {
					info = undefined;
				}
				if (info?.kind === 'profile') {
					for (const htlc of info.htlcs)
						liveHashes.add(htlc.paymentHash.toString('hex'));
					continue;
				}
				uncertain = true;
				continue;
			}
			if (
				native.channel.isRecencyUnproven(state) ||
				native.channel.mustNotBroadcastCommitment(state)
			) {
				uncertain = true;
				continue;
			}
			for (const htlc of [
				...state.htlcs.values(),
				...(state.signedLocalRemovals ?? []),
				...(state.auxiliaryState?.resolvedHtlcs?.values() ?? [])
			]) {
				const htlcId = 'id' in htlc ? htlc.id : htlc.htlcId;
				if (
					this.resolvedChainOutput(
						channel.channelId,
						htlc.direction,
						htlcId,
						htlc.paymentHash
					)
				)
					continue;
				liveHashes.add(htlc.paymentHash.toString('hex'));
			}
		}
		for (const quote of this.quotes.list())
			for (const reservation of quote.reservations)
				if (reservation.state === 'reserved')
					liveHashes.add(reservation.paymentHash);
		if (!uncertain) {
			const now = this.now();
			// The end of an invoice stays readable for a while, so a host that
			// polls sees it settle. The status is read before the store
			// transaction: the engine is not called from inside one.
			const retired = new Set(
				this.invoices
					.list()
					.filter(
						(invoice) =>
							!liveHashes.has(invoice.paymentHash.toString('hex')) &&
							invoice.expiresAt + this.retention <= now
					)
					.map((invoice) => invoice.paymentHash.toString('hex'))
			);
			if (retired.size) {
				// How each ended, read before the store transaction: the engine
				// is not called from inside one.
				const ends = [...retired].flatMap((hash) => {
					const paymentHash = Buffer.from(hash, 'hex');
					const counted = this.passing(RECEIVED_PREFIX + hash, () => ({
						received: this.receivedUnits(paymentHash),
						lost: this.lostUnits(paymentHash)
					}));
					if (!counted) return [];
					const { received } = counted;
					const lost = received === 0n && counted.lost > 0n;
					const payment = node.getPayment(paymentHash);
					const paid =
						received > 0n ||
						(payment?.direction === native.node.PaymentDirection.INCOMING &&
							payment.status === native.node.PaymentStatus.COMPLETED);
					return [
						{
							hash,
							row: JSON.stringify({
								status: lost ? 'lost' : paid ? 'paid' : 'expired',
								received: received.toString(),
								at: now.toString()
							} satisfies GoneRow)
						}
					];
				});
				// The record goes and its hash stays, in one write: no moment
				// has neither.
				result.invoicesPruned = this.options.store.transaction((tx) => {
					let pruned = 0;
					for (const { hash, row } of ends) {
						const key = 'lightning/invoice/' + hash;
						if (tx.get(key) === undefined) continue;
						tx.put(GONE_PREFIX + hash, row);
						tx.remove(key);
						// What was received for an invoice, and what was lost of
						// it, goes with its record.
						tx.remove(RECEIVED_PREFIX + hash);
						tx.remove(LOST_PREFIX + hash);
						pruned++;
					}
					return pruned;
				});
			}
		}
		// An invoice the engine has as cancelled is over, and so are the
		// quotes it names: no HTLC is taken under them any more.
		for (const invoice of this.invoices.list())
			if (node.getInvoice(invoice.paymentHash.toString('hex'))?.cancelledAt)
				for (const quote of invoice.quotes)
					this.quotes.spend(quote.peer, quote.id);
		this.settleMakings(node);
		result.quotesPruned = this.quotes.prune();
		return result;
	}

	/**
	 * Ends the rows of invoices that were being made when the record could
	 * not be written. The engine's invoice is found by the hint it names and
	 * its record written now. A row the engine has no invoice for is
	 * dropped: the engine was never asked, or made nothing. Without a list
	 * of the engine's invoices a row stays, and `valueIncoming` answers by
	 * it for each hash it is asked about.
	 */
	private settleMakings(node: IAssetNode): void {
		const rows = this.makings().rows.filter(
			(row) => !this.making.has(row.quoteId)
		);
		if (!rows.length || !node.listInvoices) return;
		const invoices = node.listInvoices();
		for (const row of rows) {
			const made = invoices.find((invoice) => {
				try {
					return this.madeFor(row, invoice.bolt11);
				} catch {
					return false;
				}
			});
			if (made) this.keep(row, Buffer.from(made.paymentHash, 'hex'));
			else
				this.options.store.transaction((tx) =>
					tx.remove(MAKING_PREFIX + row.quoteId)
				);
		}
	}

	private resolvedChainOutput(
		channelId: Buffer,
		direction: HtlcDirection,
		id: bigint,
		paymentHash: Buffer
	): ITrackedOutput | undefined {
		const monitor = this.requireNode().getChannelMonitorState(channelId);
		const broadcast = monitor?.commitmentBroadcast;
		if (
			!monitor ||
			!broadcast ||
			![
				native.chain.CommitmentType.OUR_COMMITMENT,
				native.chain.CommitmentType.THEIR_CURRENT_COMMITMENT
			].includes(broadcast.commitmentType)
		)
			return undefined;
		const matches = monitor.trackedOutputs.filter(
			(output) =>
				!output.isSecondLevelHtlc &&
				output.txid === broadcast.txid &&
				output.htlcId === id &&
				output.paymentHash?.equals(paymentHash) &&
				output.outputType ===
					(direction === OFFERED
						? native.chain.OutputType.OFFERED_HTLC
						: native.chain.OutputType.RECEIVED_HTLC) &&
				output.status === native.chain.OutputStatus.IRREVOCABLY_RESOLVED &&
				!!output.receivedHtlcSpend &&
				output.receivedHtlcSpend.txid === output.resolutionTxid
		);
		if (matches.length !== 1) return undefined;
		const preimage = matches[0].receivedHtlcSpend!.preimage;
		if (
			preimage !== undefined &&
			(!/^[0-9a-f]{64}$/.test(preimage) ||
				!encoding.sha256(Buffer.from(preimage, 'hex')).equals(paymentHash))
		)
			return undefined;
		return matches[0];
	}

	private requireNode(): IAssetNode {
		if (!this.node)
			throw new TapError(
				BeignetLightningErrorCode.NotReady,
				'the asset payment service has no Lightning node yet'
			);
		return this.node;
	}

	private requireClient(): lightning.RfqClient {
		this.requireNode();
		return this.client!;
	}

	/**
	 * A quote from the peer, or `ERR_BEIGNET_LN_NO_QUOTE` when it gives none:
	 * with the code and message of its reject in `details` when it refused,
	 * and with the cause when it gave no answer or one that could not be
	 * taken. A reject whose message is one of `words` has the code of that word.
	 */
	private async ask(
		client: lightning.RfqClient,
		peer: Buffer,
		request: Parameters<lightning.RfqClient['requestQuote']>[1],
		words?: ReadonlyMap<string, BeignetLightningErrorCode>
	): Promise<rfq.AcceptedQuote> {
		let response: Awaited<ReturnType<lightning.RfqClient['requestQuote']>>;
		try {
			response = await client.requestQuote(peer, request);
		} catch (error) {
			return refuse(
				BeignetLightningErrorCode.NoQuote,
				'the peer gave no price for the asset',
				error
			);
		}
		if (response.kind !== 'accepted') {
			const { code, message } = (response as rfq.RejectedQuote).reject;
			const peerMessage = peerMessageOf(message);
			throw new TapError(
				words?.get(peerMessage) ?? BeignetLightningErrorCode.NoQuote,
				'the peer refused to price the asset',
				{ details: { peerCode: code, peerMessage, ...waitOf(peerMessage) } }
			);
		}
		return response as rfq.AcceptedQuote;
	}

	/**
	 * A conversion quote of `peer` for `channelId`: a buy quote to an asset,
	 * a sell quote to bitcoin, at the funding feerate the conversion's flat
	 * fee is priced at. It asks for the most the peer fills, so the accept's
	 * fill is the peer's cap for the channel, and refuses an accept that
	 * names none (`ERR_BEIGNET_LN_NO_QUOTE`): the session would read that as
	 * the request's maximum. To an asset it also asks for as many units
	 * beside the sale as the peer offers, so that this wallet can be paid
	 * right after it. The quote is kept as the peer's, and its ID is the
	 * agreement's reference.
	 */
	async askConversionQuote(params: {
		peer: Buffer;
		channelId: Buffer;
		assetId: Buffer;
		toAsset: boolean;
		feeratePerKw: number;
		lifetimeSeconds?: number;
	}): Promise<lightning.StoredQuote> {
		const lifetime = params.lifetimeSeconds ?? 120;
		if (
			!Number.isSafeInteger(lifetime) ||
			lifetime < 30 ||
			lifetime > CONVERSION_QUOTE_MAX_LIFETIME_SECONDS
		)
			refuse(
				BeignetLightningErrorCode.Invalid,
				'a conversion quote lives from 30 to 600 seconds'
			);
		if (!Buffer.isBuffer(params.assetId) || params.assetId.length !== 32)
			refuse(
				BeignetLightningErrorCode.Invalid,
				'a conversion quote names an asset ID of 32 bytes'
			);
		const marker = conversionMarkerRecord({
			channelId: Buffer.from(params.channelId).toString('hex'),
			feeratePerKw: params.feeratePerKw
		});
		const client = this.requireClient();
		const bitcoin = { assetId: Buffer.alloc(32) };
		const asset = { assetId: Buffer.from(params.assetId) };
		const most = 0xffff_ffff_ffff_ffffn;
		const accepted = await this.ask(client, params.peer, {
			version: 1,
			id: rfq.generateQuoteId(this.random),
			transferType: params.toAsset
				? rfq.TransferType.ReceivePayment
				: rfq.TransferType.PayInvoice,
			expiry: this.now() + BigInt(lifetime),
			inAsset: params.toAsset ? asset : bitcoin,
			outAsset: params.toAsset ? bitcoin : asset,
			maxInAsset: most,
			executionPolicy: rfq.ExecutionPolicy.ImmediateOrCancel,
			unknownOddTypes: params.toAsset
				? [marker, conversionRoomRecord(CONVERSION_ROOM_MOST)]
				: [marker]
		});
		const fill = accepted.accept.maxInAsset;
		if (!fill || fill === most)
			refuse(
				BeignetLightningErrorCode.NoQuote,
				'the peer gave no conversion fill'
			);
		if (accepted.assetRate.coefficient <= 0n)
			refuse(
				BeignetLightningErrorCode.NoQuote,
				'the peer gave no conversion rate'
			);
		return this.quotes.put(accepted, 'peer');
	}

	/** Whether the peer of a channel is connected and signals that its split trees have V1 branches. */
	private peerMakesV1(channelId: Buffer): boolean {
		const node = this.requireNode();
		const peer = node.getAuxiliaryChannelInfo(channelId)?.peerPubkey;
		return (
			!!peer && lightning.peerSplitTree(node.getPeerCustomRecords(peer)) === V1
		);
	}

	/**
	 * Whether a channel has V0 split trees and this wallet makes V1 ones,
	 * which the network's proofs need from its split tree activation height
	 * on. An overlay channel keeps its trees until it closes, one of the
	 * profile until none of its fundings has them, after a splice or a
	 * conversion: what a force close splits cannot be proved, so it carries
	 * no more payments.
	 */
	oldFormat(info: Info): boolean {
		if (this.options.splitTree !== V1) return false;
		return info.kind === 'profile'
			? this.profileReadOf(info)?.older?.() === true
			: this.outdated(decodeAssetFunding(info.channelData).splitTree);
	}
	/** As `oldFormat`, from the split trees an overlay channel was opened with. */
	outdated(splitTree: mssmt.BranchVersion): boolean {
		return this.options.splitTree === V1 && splitTree !== V1;
	}

	/**
	 * Refuses with `ERR_BEIGNET_LN_OLD_CHANNEL` when the asset has a channel
	 * of the older format (`oldFormat`), among those `of` takes: asked where
	 * no other channel carries a payment, which is why.
	 */
	refuseOldFormat(
		specifier: rfq.AssetSpecifier,
		of: (info: Info) => boolean = (): boolean => true
	): void {
		const open = ['NORMAL', 'AWAITING_REESTABLISH'];
		if (
			this.options.splitTree === V1 &&
			this.paymentChannels().some(
				(info) =>
					open.includes(String(info.state)) &&
					of(info) &&
					this.oldFormat(info) &&
					this.holds(info, specifier)
			)
		)
			refuse(BeignetLightningErrorCode.OldChannel, OLD_CHANNEL);
	}

	/**
	 * True when every asset funded into the channel is the one `specifier`
	 * names, and the channel carries payments (`oldFormat`).
	 */
	matches(info: Info, specifier: rfq.AssetSpecifier): boolean {
		return this.holds(info, specifier) && !this.oldFormat(info);
	}
	private holds(info: Info, specifier: rfq.AssetSpecifier): boolean {
		// A channel of the profile carries an asset ID when that is its one
		// issuance, and a group when its proposals named it: as the overlay
		// reads its funded assets. One whose ledger cannot be read has no
		// issuances, and no planner picks it; nor one held (`payableView`),
		// whose issuances no payment takes.
		if (info.kind === 'profile') {
			const view = this.profileReadOf(info)?.view;
			if (!payableView(view) || !view.issuances.length) return false;
			return specifier.assetId
				? view.issuances.length === 1 &&
						view.issuances[0].equals(specifier.assetId)
				: !!specifier.groupKey &&
						view.groupKey?.equals(specifier.groupKey) === true;
		}
		return holdsAsset(decodeAssetFunding(info.channelData).channel, specifier);
	}

	/**
	 * Every overlay asset channel the node holds, in any state. A channel of
	 * the private splice profile is left out: its units are in no channel
	 * data, and no overlay reader can value it.
	 */
	listChannels(): IAuxiliaryChannelInfo[] {
		return this.requireNode()
			.listChannels()
			.map((info) => this.overlayInfo(info.channelId))
			.filter((info): info is IAuxiliaryChannelInfo => info !== undefined);
	}

	/**
	 * The info of an overlay asset channel, and undefined for any other: a
	 * channel of the private splice profile, and any kind a later engine
	 * names, read as no asset channel, as when the engine answers no info.
	 */
	overlayInfo(channelId: Buffer): IAuxiliaryChannelInfo | undefined {
		const info = this.requireNode().getAuxiliaryChannelInfo(channelId);
		return info?.kind === undefined ? info : undefined;
	}

	/**
	 * Every channel a payment can take, in any state: the overlay's, as
	 * `listChannels` gives them, and each channel of the private splice
	 * profile with its units from the ledger this wallet signed. With
	 * `peer`, that peer's channels only. Closes stay with `listChannels`.
	 */
	paymentChannels(peer?: string): Info[] {
		// Filtered by the listing's peer before any view is read: a forward
		// or a quote of one peer reads no other peer's ledgers.
		return this.requireNode()
			.listChannels()
			.filter((info) => peer === undefined || info.peerPubkey === peer)
			.map((info) => this.paymentInfo(info.channelId))
			.filter((info): info is Info => info !== undefined);
	}

	/**
	 * The info of a channel a payment can take: an overlay channel's as
	 * `overlayInfo` gives it, and a channel of the profile's completed from
	 * its view, so that the overlay's planners take it unchanged:
	 * `localAssetBalance` is the sum of its free units and
	 * `remoteAssetBalance` of the peer's. One whose ledger cannot be read,
	 * or whose opening the store does not hold, has both at 0, as has one
	 * whose view is held (`payableView`). Undefined for any other channel.
	 */
	paymentInfo(channelId: Buffer): Info | undefined {
		const info = this.requireNode().getAuxiliaryChannelInfo(channelId);
		if (info?.kind === undefined) return info;
		if ((info.kind as string) !== 'profile') return undefined;
		const read = this.readProfile(info);
		const readable = read && payableView(read.view) ? read.view : undefined;
		const sum = (rows: readonly { units: bigint }[] = []): bigint =>
			rows.reduce((total, row) => total + row.units, 0n);
		const completed: PaymentProfileInfo = {
			...info,
			localAssetBalance: sum(readable?.free),
			remoteAssetBalance: sum(readable?.peer)
		};
		this.profiles.set(completed, read);
		return completed;
	}

	/** The view of a channel of the profile, read from the store with the HTLCs its info lists. */
	private readProfile(
		info: Pick<IProfileChannelInfo, 'channelId' | 'htlcs'>
	): ProfileChannelRead | undefined {
		return readProfileChannel(
			this.options.store,
			info.channelId,
			info.htlcs ?? [],
			(error) => this.options.onError?.(error)
		);
	}

	/**
	 * The view a profile info was completed from (`paymentInfo`), read now
	 * for one that was not. Undefined for an overlay info, and when the
	 * store holds no opening of the channel.
	 */
	profileReadOf(info: Info): ProfileChannelRead | undefined {
		if (info.kind !== 'profile') return undefined;
		if (!this.profiles.has(info))
			this.profiles.set(info, this.readProfile(info));
		return this.profiles.get(info);
	}

	/**
	 * Refuses a call that names a channel of the profile whose ledger
	 * cannot be read, or whose opening the store does not hold, with
	 * `ERR_BEIGNET_LN_PAYMENT`, as one whose view is held (`payableView`).
	 * Any other channel passes.
	 */
	requireReadableChannel(channelId: Buffer): void {
		const info = this.paymentInfo(channelId);
		if (info) this.requireReadable(info);
	}

	/** Refuses a channel of the profile no payment may take (`payableView`), before anything is reserved. */
	private requireReadable(info: Info): void {
		if (info.kind !== 'profile') return;
		if (!payableView(this.profileReadOf(info)?.view))
			refuse(BeignetLightningErrorCode.Payment, PROFILE_UNREADABLE);
	}

	/**
	 * A route of an asset payment over `info`: the engine's for an overlay
	 * channel. Over a channel of the private splice profile, the one hop to
	 * the peer over the channel's alias, at no fee and within the
	 * pathfinding's CLTV budget; and to any other payee the engine's
	 * pathfinding over the node's graph and the invoice's hints, with the
	 * channel's alias as its only first hop.
	 */
	private routeOver(
		info: Info,
		destination: Buffer,
		amountMsat: bigint,
		maxFirstHopMsat: bigint,
		finalCltvExpiry: number,
		routingHints?: IAssetRoutingHint[][]
	): IAssetRoute | null {
		if (info.kind !== 'profile')
			return this.requireNode().queryAuxiliaryRoute(
				info.channelId,
				destination,
				amountMsat,
				maxFirstHopMsat,
				finalCltvExpiry,
				routingHints
			);
		if (!info.shortChannelId) return null;
		if (destination.toString('hex') === info.peerPubkey) {
			if (
				maxFirstHopMsat < amountMsat ||
				finalCltvExpiry > ROUTE_MAX_CLTV_EXPIRY
			)
				return null;
			// As the engine's pathfinding gives a route over one local channel.
			const hop = {
				pubkey: Buffer.from(destination),
				shortChannelId: Buffer.from(info.shortChannelId),
				amountToForwardMsat: amountMsat,
				outgoingCltvValue: finalCltvExpiry,
				cltvExpiryDelta: 0,
				feeBaseMsat: 0,
				feeProportionalMillionths: 0
			};
			return {
				hops: [hop],
				totalAmountMsat: amountMsat,
				totalCltvDelta: 0,
				totalFeeMsat: 0n
			} as IAssetRoute;
		}
		// The engine's route query needs a raw `Channel`, which a channel of
		// the profile has none of: its own pathfinding is asked as that query
		// asks it, over the node's graph and the invoice's hints, with the
		// channel's alias the one first hop it may take. A node that gives no
		// graph routes nothing past the peer.
		const node = this.requireNode();
		const graph = node.getGraph?.();
		if (!graph) return null;
		const route = native.gossip.findRoute(
			graph,
			Buffer.from(node.getNodeId(), 'hex'),
			destination,
			amountMsat,
			finalCltvExpiry,
			undefined,
			undefined,
			undefined,
			ROUTE_MAX_CLTV_EXPIRY,
			routingHints,
			undefined,
			[
				{
					shortChannelId: Buffer.from(info.shortChannelId),
					peer: Buffer.from(info.peerPubkey, 'hex'),
					outboundMsat: maxFirstHopMsat,
					htlcMinimumMsat: 1n
				}
			]
		);
		// A hint that names this node past its start can lead the route out
		// of it over another edge: only a route whose first hop is the peer
		// leaves over this channel.
		return route?.hops[0]?.pubkey.toString('hex') === info.peerPubkey
			? route
			: null;
	}

	/**
	 * What a route over a channel of the profile waits for while the node
	 * restores its graph cooperatively: the end of the restore, as the
	 * engine's own route queries finish it first, since a route found on
	 * part of the graph can be none, or dearer than the whole graph gives.
	 * Asks the node nothing when no channel of `channelIds` is of the
	 * profile. Undefined when there is nothing to wait for, so that the
	 * caller goes on in the same step, as it did before.
	 */
	private graphRestored(
		channelIds: readonly Buffer[]
	): Promise<boolean> | undefined {
		const node = this.requireNode();
		// The kind is the engine's info's: no ledger is read here, so an
		// unreadable one is reported where the payment reads it, once.
		if (
			channelIds.some(
				(id): boolean => node.getAuxiliaryChannelInfo(id)?.kind === 'profile'
			) &&
			node.isGraphRestoring?.() === true
		)
			return node.whenGraphRestored?.();
		return undefined;
	}

	/** The usable channel with `peer` for the asset that holds the most of it. */
	selectChannel(
		peer: Buffer,
		specifier: rfq.AssetSpecifier,
		incomingAmount = 0n
	): Info {
		const candidates = this.paymentChannels()
			.filter(
				(info) =>
					info.peerPubkey === peer.toString('hex') &&
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, specifier) &&
					info.remoteAssetBalance >= incomingAmount
			)
			.sort((a, b) => (a.localAssetBalance > b.localAssetBalance ? -1 : 1));
		if (!candidates.length)
			this.refuseOldFormat(
				specifier,
				(info) => info.peerPubkey === peer.toString('hex')
			);
		return (
			candidates[0] ??
			refuse(
				incomingAmount > 0n
					? BeignetLightningErrorCode.InsufficientInbound
					: BeignetLightningErrorCode.UnknownChannel,
				'no open asset channel with this peer can carry that much of the asset'
			)
		);
	}

	private resolveReservation(
		peer: string,
		channelId: Buffer,
		direction: string,
		id: bigint,
		paymentHash: Buffer,
		records: CustomRecords | undefined,
		outcome: 'settled' | 'failed',
		unadmitted = false
	): void {
		if (!records) return;
		const htlc = lightning.htlcFromCustomRecords(records);
		if (!htlc.rfqId) return;
		const quote = this.quotes.get(peerKey(peer), htlc.rfqId);
		const identity = circuit(channelId, direction, id);
		const reservation = quote?.reservations.find(
			(candidate) => candidate.circuit === identity
		);
		if (!reservation) return;
		if (
			reservation.paymentHash !== paymentHash.toString('hex') ||
			reservation.assetAmount !==
				lightning.sumAssetBalances(htlc.balances).toString()
		)
			fail('HTLC outcome conflicts with its quote reservation');
		if (unadmitted)
			this.quotes.releaseUnadmitted(
				peerKey(peer),
				htlc.rfqId,
				identity,
				reservation.paymentHash
			);
		else this.quotes.resolve(peerKey(peer), htlc.rfqId, identity, outcome);
	}

	/** The asset units an HTLC of `milliSatoshi` takes under `quote`. */
	private outgoingUnits(
		quote: lightning.StoredQuote,
		milliSatoshi: bigint
	): bigint {
		const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		const fullAmount = accept.maxInAsset || request.maxInAsset;
		// An invoice for the whole quote is paid with exactly the units it was
		// made for, whatever the conversion back from millisatoshis rounds to.
		return request.transferType === rfq.TransferType.ReceivePayment &&
			rfq.unitsToMilliSatoshi(
				{ coefficient: fullAmount, scale: 0 },
				lightning.quoteAssetRate(request, accept)
			) === milliSatoshi
			? fullAmount
			: lightning.quotePaymentUnits(request, accept, milliSatoshi);
	}

	/**
	 * The Bitcoin side of a channel the engine holds: what a payment
	 * carries, and what each side has to carry one with.
	 */
	bitcoinSide(
		info: Pick<Info, 'channelId' | 'dustLimitSatoshis'>
	): AssetChannelBitcoinSide {
		const carrier = carrierMsat(info.dustLimitSatoshis);
		const channel = this.node?.getRawChannel(info.channelId);
		if (!channel) return { carrierMsat: carrier };
		let spendable: bigint | undefined;
		try {
			const said = channel.getSpendableOutboundMsat?.();
			if (typeof said === 'bigint') spendable = said;
		} catch {
			// An engine that cannot say is asked nothing: it refuses itself.
		}
		const state = channel.getFullState();
		// The reserve the peer keeps is the one this node asked of it, and
		// never less than its own dust limit: the peer's own arithmetic.
		const asked = state.localConfig?.channelReserveSatoshis,
			dust = state.remoteConfig?.dustLimitSatoshis;
		const kept =
			typeof asked === 'bigint' && typeof dust === 'bigint'
				? (asked > dust ? asked : dust) * 1000n
				: undefined;
		const peer =
			kept === undefined || typeof state.remoteBalanceMsat !== 'bigint'
				? undefined
				: state.remoteBalanceMsat > kept
					? state.remoteBalanceMsat - kept
					: 0n;
		return {
			carrierMsat: carrier,
			...(spendable === undefined ? {} : { spendableMsat: spendable }),
			...(peer === undefined ? {} : { peerSpendableMsat: peer })
		};
	}

	/**
	 * Refuses when this side of the channel has too little Bitcoin to carry
	 * one more payment. The Bitcoin an HTLC carries comes out of the payer's
	 * side for good. The engine refuses an add its side cannot carry, and
	 * leaves the channel out of the routes it finds, and neither says why:
	 * asked first, and said.
	 */
	private requireCarrier(info: Info): AssetChannelBitcoinSide {
		const side = this.bitcoinSide(info);
		// The engine says nothing a side of a channel of the profile can
		// spend. Its bitcoin on the acknowledged root never understates what
		// admission takes, so a side below one carrier carries none.
		const spendable =
			info.kind === 'profile' && info.localBalanceMsat < side.carrierMsat
				? info.localBalanceMsat
				: side.spendableMsat;
		if (spendable !== undefined && side.carrierMsat > spendable) {
			const missing = missingFor(side.carrierMsat, spendable);
			throw new TapError(
				BeignetLightningErrorCode.CarrierUnfunded,
				`this side of the channel can send ${
					spendable / 1000n
				} sat of Bitcoin and a payment carries ${
					side.carrierMsat / 1000n
				}: ${missing} sat are missing`,
				{
					details: {
						channelId: info.channelId.toString('hex'),
						carrierSatoshis: side.carrierMsat / 1000n,
						spendableSatoshis: spendable / 1000n,
						missingSatoshis: missing
					}
				}
			);
		}
		return side;
	}

	private prepareOutgoing(
		info: Info,
		quote: lightning.StoredQuote,
		paymentHash: Buffer,
		milliSatoshi: bigint,
		maxAssetAmount?: bigint
	): {
		payment: IAuxiliaryPayment;
		assetAmount: bigint;
		reservation: lightning.QuoteReservation;
	} {
		const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		this.requireReadable(info);
		if (
			quote.peer !== info.peerPubkey ||
			!this.matches(info, lightning.quoteAssetSpecifier(request))
		)
			fail('Quote does not match the selected asset channel');
		const units = this.outgoingUnits(quote, milliSatoshi);
		// Checked before the reservation and before any HTLC exists.
		if (maxAssetAmount !== undefined && units > maxAssetAmount)
			refuse(
				BeignetLightningErrorCode.PriceBound,
				`the payment takes ${units} asset units, above the limit of ${maxAssetAmount}`
			);
		if (units > info.localAssetBalance)
			refuse(
				BeignetLightningErrorCode.InsufficientOutbound,
				'the channel holds fewer asset units than the payment takes'
			);
		const side = this.requireCarrier(info);
		const built = this.assetHtlc(info, units, Buffer.from(quote.id, 'hex'));
		const quotedMsat =
			request.transferType === rfq.TransferType.ReceivePayment
				? rfq.unitsToMilliSatoshi(
						{ coefficient: units, scale: 0 },
						lightning.quoteAssetRate(request, accept)
					)
				: milliSatoshi;
		const reservation = this.quotes.reserve(
			peerKey(info.peerPubkey),
			Buffer.from(quote.id, 'hex'),
			{
				circuit: circuit(info.channelId, OFFERED, info.nextLocalHtlcId),
				paymentHash: paymentHash.toString('hex'),
				assetAmount: units.toString(),
				milliSatoshi: quotedMsat.toString()
			}
		);
		const carrier = side.carrierMsat;
		return {
			assetAmount: units,
			reservation,
			payment: {
				expectedHtlcId: info.nextLocalHtlcId,
				channelId: info.channelId,
				wireAmountMsat: carrier,
				customRecords: built.customRecords,
				...(built.allocations
					? { allocations: built.allocations, hostRecord: built.hostRecord }
					: {})
			}
		};
	}

	/**
	 * An asset HTLC of `units` under a quote over `info`: its records, the
	 * units split over the channel's funded asset IDs in order, and its
	 * carrier. Over a channel of the profile, its allocations and host
	 * record instead (`profileHtlc`).
	 */
	private assetHtlc(
		info: Info,
		units: bigint,
		rfqId: Buffer
	): {
		customRecords: CustomRecords;
		wireAmountMsat: bigint;
		allocations?: IAssetUpdateAmount[];
		hostRecord?: Buffer;
	} {
		if (info.kind === 'profile') return this.profileHtlc(info, units, rfqId);
		let remaining = units;
		const balances: lightning.AssetBalance[] = [];
		const assets = [
			...decodeAssetFunding(info.channelData).channel.fundedAssets
		].sort((a, b) => Buffer.compare(a.assetId, b.assetId));
		for (const asset of assets) {
			const amount = remaining < asset.amount ? remaining : asset.amount;
			if (amount) balances.push({ assetId: asset.assetId, amount });
			remaining -= amount;
			if (!remaining) break;
		}
		if (remaining) fail('HTLC exceeds the funded asset amount');
		return {
			customRecords: lightning.htlcToCustomRecords({ balances, rfqId }),
			wireAmountMsat: carrierMsat(info.dustLimitSatoshis)
		};
	}

	/**
	 * An HTLC of `units` over a channel of the profile: its units allocated
	 * from the free units by issuance, in issuance order, the quote it goes
	 * under as its host record, no custom records, and its carrier. The
	 * units of the channel's reservations the engine has not taken yet are
	 * first taken from the issuances in that same order, so a second
	 * payment never allocates what the first did.
	 */
	private profileHtlc(
		info: PaymentProfileInfo,
		units: bigint,
		rfqId: Buffer
	): {
		customRecords: CustomRecords;
		wireAmountMsat: bigint;
		allocations: IAssetUpdateAmount[];
		hostRecord: Buffer;
	} {
		const view = this.profileReadOf(info)?.view;
		if (!payableView(view))
			return refuse(BeignetLightningErrorCode.Payment, PROFILE_UNREADABLE);
		let held = this.heldUnits(info);
		let remaining = units;
		const allocations: IAssetUpdateAmount[] = [];
		for (const item of view.free) {
			const taken = held < item.units ? held : item.units;
			held -= taken;
			const free = item.units - taken;
			const amount = remaining < free ? remaining : free;
			if (amount)
				allocations.push({
					assetId: item.assetId.toString('hex'),
					units: amount
				});
			remaining -= amount;
			if (!remaining) break;
		}
		if (remaining)
			refuse(
				BeignetLightningErrorCode.InsufficientOutbound,
				'the channel holds fewer asset units than the payment takes'
			);
		return {
			customRecords: new Map(),
			wireAmountMsat: carrierMsat(info.dustLimitSatoshis),
			allocations,
			hostRecord: Buffer.from(rfqId)
		};
	}

	private receiveQuoteOf(
		peer: Buffer,
		stored: lightning.StoredQuote,
		amount: bigint
	): AssetReceiveQuote {
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
		const rate = lightning.quoteAssetRate(request, accept);
		return {
			quoteId: Buffer.from(stored.id, 'hex'),
			peer: Buffer.from(peer),
			assetAmount: amount,
			milliSatoshi: rfq.unitsToMilliSatoshi(
				{ coefficient: amount, scale: 0 },
				rate
			),
			rate,
			expiresAt:
				accept.expiry < request.expiry ? accept.expiry : request.expiry,
			priced: !isNominalAssetRate(rate)
		};
	}

	private lifetimes(params: AssetReceiveOptions): {
		lifetime: number;
		quoteLifetime: number;
	} {
		const lifetime = params.expirySeconds ?? 600;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 86400)
			fail('Invalid asset invoice expiry');
		const quoteLifetime = params.quoteLifetimeSeconds ?? lifetime;
		if (
			!Number.isInteger(quoteLifetime) ||
			quoteLifetime < 1 ||
			quoteLifetime > 86400
		)
			fail('Invalid asset receive quote lifetime');
		const cltv = params.minFinalCltvExpiry ?? 0;
		if (!Number.isSafeInteger(cltv) || cltv < 0 || cltv > 0xffff)
			fail('Invalid asset invoice final CLTV delta');
		if (typeof params.amount !== 'bigint' || params.amount <= 0n)
			fail('Invalid asset invoice amount');
		return { lifetime, quoteLifetime };
	}

	/**
	 * Asks the peer what it will carry an invoice for `amount` at. The quote
	 * is kept, and `createInvoice` takes it by `quoteId`.
	 */
	async quoteInvoice(params: AssetReceiveOptions): Promise<AssetReceiveQuote> {
		const { quoteLifetime } = this.lifetimes(params);
		const client = this.requireClient();
		this.reconcileReservations();
		this.selectChannel(params.peer, params.asset, params.amount);
		const accepted = await this.ask(
			client,
			params.peer,
			{
				version: 1,
				id: rfq.generateQuoteId(this.random),
				transferType: rfq.TransferType.ReceivePayment,
				expiry: this.now() + BigInt(quoteLifetime),
				inAsset: params.asset,
				outAsset: { assetId: Buffer.alloc(32) },
				maxInAsset: params.amount,
				minInAsset: params.amount,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			},
			CODE_OF_RECEIVE_WORD
		);
		// Refused before the quote is kept: the peer names the rate, and one
		// too coarse for the amount would make an invoice far fewer units
		// could settle.
		requireFineRate(params.amount, accepted.assetRate);
		const stored = this.quotes.put(accepted, 'peer');
		const result = this.receiveQuoteOf(params.peer, stored, params.amount);
		if (!result.milliSatoshi || result.expiresAt <= this.now())
			fail('Asset quote has no payable value or has expired');
		return result;
	}

	/**
	 * Prices an invoice on a primary node itself for its own direct wallet peers
	 * at the primary's live ask rate, without sending an RFQ to the wallet.
	 */
	quoteDirectInvoice(params: AssetReceiveOptions): AssetReceiveQuote {
		const { quoteLifetime } = this.lifetimes(params);
		this.reconcileReservations();
		this.selectChannel(params.peer, params.asset, params.amount);
		const policy = this.options.primaryPolicy?.();
		const entry = policy?.assets.find((candidate) =>
			sameAsset(candidate.asset, params.asset)
		);
		if (!entry)
			refuse(
				BeignetLightningErrorCode.NoQuote,
				'primary has no price for this asset'
			);
		let rate: rfq.FixedPoint;
		try {
			rate = primaryRates(entry!).ask;
		} catch (error) {
			throw new TapError(
				BeignetLightningErrorCode.NoQuote,
				'primary has no live price for this asset',
				{ cause: error }
			);
		}
		requireFineRate(params.amount, rate);
		const milliSatoshi = rfq.unitsToMilliSatoshi(
			{ coefficient: params.amount, scale: 0 },
			rate
		);
		const expiresAt = this.now() + BigInt(quoteLifetime);
		if (!milliSatoshi || expiresAt <= this.now())
			refuse(
				BeignetLightningErrorCode.RateTooCoarse,
				'primary quote has no payable value'
			);
		return {
			quoteId: rfq.generateQuoteId(this.random),
			peer: Buffer.from(params.peer),
			assetAmount: params.amount,
			milliSatoshi,
			rate,
			expiresAt,
			priced: true
		};
	}

	/**
	 * An invoice for `amount` of the asset, payable through the peer's
	 * quote. It offers basic_mpp where the engine can collect its parts
	 * (`asksInParts`), and `inParts` in the result says whether it does.
	 */
	async createInvoice(
		params: AssetReceiveOptions,
		direct?: {
			quoteId: Buffer;
			milliSatoshi: bigint;
			rate: rfq.FixedPoint;
			expiresAt: bigint;
		}
	): Promise<AssetInvoiceResult> {
		if (params.inParts !== undefined && typeof params.inParts !== 'boolean')
			refuse(
				BeignetLightningErrorCode.Invalid,
				'inParts of an asset invoice is true or false'
			);
		const { lifetime } = this.lifetimes(params);
		const node = this.requireNode();
		// An invoice the peer has no Bitcoin left to pay through is not
		// made: its payment could only fail, and for no reason the payer is
		// told. Looked at before a price is asked for.
		const through = this.paymentChannels()
			.filter(
				(info) =>
					info.peerPubkey === params.peer.toString('hex') &&
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, params.asset) &&
					info.remoteAssetBalance >= params.amount
			)
			.map((info) => {
				const side = this.bitcoinSide(info);
				// Over a channel of the profile, the peer's bitcoin on the
				// acknowledged root: below one carrier it carries no add.
				return {
					info,
					side,
					peer:
						info.kind === 'profile'
							? info.remoteBalanceMsat
							: side.peerSpendableMsat
				};
			});
		const short = through.filter(
			({ side, peer }) => peer !== undefined && side.carrierMsat > peer
		);
		if (through.length && short.length === through.length) {
			const { info, side, peer } = short[0];
			const missing = missingFor(side.carrierMsat, peer!);
			throw new TapError(
				BeignetLightningErrorCode.PeerCarrierUnfunded,
				`the peer's side of the channel can send ${
					peer! / 1000n
				} sat of Bitcoin and a payment carries ${
					side.carrierMsat / 1000n
				}: ${missing} sat are missing on its side`,
				{
					details: {
						channelId: info.channelId.toString('hex'),
						carrierSatoshis: side.carrierMsat / 1000n,
						spendableSatoshis: peer! / 1000n,
						missingSatoshis: missing
					}
				}
			);
		}
		let quote: AssetReceiveQuote;
		if (direct) {
			// A primary sets its price itself. Any wallet with a matching channel
			// may pay the invoice under a quote this primary gives to that wallet.
			this.selectChannel(params.peer, params.asset, params.amount);
			quote = {
				...direct,
				peer: params.peer,
				assetAmount: params.amount,
				priced: true
			};
		} else if (params.quoteId) {
			const stored = this.quotes.get(params.peer, params.quoteId);
			if (stored && isConversionQuote(stored))
				fail(CONVERSION_PRICES_NO_PAYMENT);
			const request =
				stored && rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
			if (
				!stored ||
				!request ||
				stored.spent ||
				stored.origin !== 'peer' ||
				request.transferType !== rfq.TransferType.ReceivePayment
			)
				throw new TapError(
					BeignetLightningErrorCode.QuoteExpired,
					'the receive quote is gone: ask for a new one'
				);
			if (
				request.maxInAsset !== params.amount ||
				!this.matches(
					this.selectChannel(params.peer, params.asset, params.amount),
					lightning.quoteAssetSpecifier(request)
				)
			)
				fail('the receive quote was made for another amount or asset');
			quote = this.receiveQuoteOf(params.peer, stored, params.amount);
			requireFineRate(params.amount, quote.rate);
		} else quote = await this.quoteInvoice(params);
		const page = direct ? undefined : await this.pageTerms(params);
		const expiry = Math.min(lifetime, Number(quote.expiresAt - this.now()));
		if (!quote.milliSatoshi || expiry < 1)
			throw new TapError(
				BeignetLightningErrorCode.QuoteExpired,
				'the receive quote has expired: ask for a new one'
			);
		const scid = hintOf(quote.quoteId);
		// Written before the engine is asked: from the moment the engine has
		// the invoice, an HTLC for its hash finds either this row or the
		// record, and Bitcoin never settles it. The engine gives the hash, so
		// the record itself cannot be first.
		const row: MakingRow = {
			...(direct ? { directPeer: true as const } : {}),
			peer: params.peer.toString('hex'),
			quoteId: quote.quoteId.toString('hex'),
			scid: scid.toString('hex'),
			asset: params.asset.assetId
				? { assetId: params.asset.assetId.toString('hex') }
				: { groupKey: params.asset.groupKey!.toString('hex') },
			amount: params.amount.toString(),
			milliSatoshi: quote.milliSatoshi.toString(),
			expiresAt: (this.now() + BigInt(expiry)).toString(),
			rate: {
				coefficient: quote.rate.coefficient.toString(),
				scale: quote.rate.scale
			}
		};
		this.options.store.transaction((tx) =>
			tx.put(MAKING_PREFIX + row.quoteId, JSON.stringify(row))
		);
		this.making.add(row.quoteId);
		try {
			return this.finishInvoice(node, params, quote, row, scid, expiry, page);
		} finally {
			this.making.delete(row.quoteId);
		}
	}

	private finishInvoice(
		node: IAssetNode,
		params: AssetReceiveOptions,
		quote: AssetReceiveQuote,
		row: MakingRow,
		scid: Buffer,
		expiry: number,
		page?: AssetForwardingTerms
	): AssetInvoiceResult {
		const invoice = createAssetInvoice(node, {
			amountMsat: quote.milliSatoshi,
			...(row.directPeer
				? { paymentMetadata: directTerms(params.asset, params.amount) }
				: {}),
			description: params.description ?? `Asset payment of ${params.amount}`,
			expiry,
			minFinalCltvExpiry: Math.max(
				params.minFinalCltvExpiry ?? 0,
				native.invoice.DEFAULT_MIN_FINAL_CLTV_EXPIRY
			),
			routingHints: [
				[
					{
						pubkey: params.peer,
						shortChannelId: scid,
						...this.hintTerms(node, params, page)
					}
				]
			],
			...(!row.directPeer && this.asksInParts(params, quote.rate)
				? {}
				: { inParts: false })
		});
		// The row above stays if this write fails, and stands in for it.
		this.keep(row, invoice.paymentHash);
		let inParts = false;
		try {
			inParts = offersBasicMpp(native.invoice.decode(invoice.bolt11));
		} catch {
			// A string that does not read is said to offer nothing.
		}
		return {
			...invoice,
			assetAmount: params.amount,
			milliSatoshi: quote.milliSatoshi,
			quote,
			inParts
		};
	}

	/**
	 * Whether the engine is let offer basic_mpp on an invoice for `params`
	 * at `rate`: not when the caller passed `inParts: false`, and not when
	 * one unit at the rate is worth at least the carrier of the peer's
	 * asset channels for the asset, the smallest of them since a part may
	 * come over any. Below that, each part brings the wallet a carrier
	 * worth more than the part can come short of what it declares, which is
	 * less than a unit, so the wallet loses no value however a payer splits.
	 * Without such a channel, the smallest carrier there is.
	 */
	private asksInParts(
		params: AssetReceiveOptions,
		rate: rfq.FixedPoint
	): boolean {
		if (params.inParts === false) return false;
		const carriers = this.paymentChannels()
			.filter(
				(info) =>
					info.peerPubkey === params.peer.toString('hex') &&
					this.matches(info, params.asset)
			)
			.map((info) => carrierMsat(info.dustLimitSatoshis));
		const carrier = carriers.length
			? carriers.reduce((least, own) => (own < least ? own : least))
			: carrierMsat(0n);
		return (
			rfq.unitsToMilliSatoshi({ coefficient: 1n, scale: 0 }, rate) < carrier
		);
	}

	/**
	 * The channels the hint of an invoice for `params` ends over: the
	 * peer's usable channels for the asset whose peer side holds the
	 * amount, the fullest first.
	 */
	private hintChannels(params: AssetReceiveOptions): Info[] {
		return this.paymentChannels(params.peer.toString('hex'))
			.filter(
				(info) =>
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, params.asset) &&
					info.remoteAssetBalance >= params.amount
			)
			.sort((a, b) => (a.remoteAssetBalance > b.remoteAssetBalance ? -1 : 1));
	}

	/**
	 * The peer's terms page, read once for an invoice whose hint ends over a
	 * channel of the private splice profile, where the peer's node sends no
	 * channel_update of its own: `undefined` for any other invoice, and when
	 * the peer states none. A refused read is said to `onError`, and the
	 * last answer read from the peer stands in: the peer, having the
	 * payments pair on such a channel, answers the page, so a refusal is a
	 * slow or broken link.
	 */
	private async pageTerms(
		params: AssetReceiveOptions
	): Promise<AssetForwardingTerms | undefined> {
		const read = this.options.peerTerms;
		if (
			!read ||
			!this.hintChannels(params).some((info) => info.kind === 'profile')
		)
			return undefined;
		const peer = params.peer.toString('hex');
		try {
			const terms = await read(params.peer);
			this.lastTerms.set(peer, terms);
			return terms;
		} catch (error) {
			this.options.onError?.(error);
			return this.lastTerms.get(peer);
		}
	}

	/**
	 * The terms the peer forwards to this wallet at, for the hint of an
	 * invoice. Over an overlay channel, those of the peer's own
	 * channel_update for the channel the payment comes in by, the latest the
	 * engine kept for it, as tapd puts a channel's inbound policy into the
	 * hint of its asset invoices. Over a channel of the private splice
	 * profile, the terms its page states (`page`). A payer that took a lower
	 * CLTV delta from the hint than the peer's node keeps is refused with
	 * incorrect_cltv_expiry at the peer, and its node then has to learn the
	 * peer's terms from that refusal and try again; a payer that splits the
	 * payment has every part refused at once, and fails. Without such terms,
	 * or with ones that are not whole numbers, lnd's defaults
	 * (`ASSET_HINT_DEFAULT_TERMS`), which Lightning Labs peers keep. With
	 * channels of both kinds, the peer may forward over either, so each
	 * field is the larger of the two. The delta is never below 40
	 * (`ASSET_FORWARD_MIN_CLTV_DELTA`), whatever the peer's policy says: a
	 * node of this engine that forwards to the invoice refuses less.
	 */
	private hintTerms(
		node: IAssetNode,
		params: AssetReceiveOptions,
		page?: AssetForwardingTerms
	): AssetForwardingTerms {
		const through = this.hintChannels(params);
		const overlay = through.find((info) => info.kind !== 'profile');
		const state = overlay
			? (node.getRawChannel(overlay.channelId)?.getFullState() as
					{ remoteForwardingPolicy?: AssetForwardingTerms | null } | undefined)
			: undefined;
		const policy = state?.remoteForwardingPolicy;
		const whole = (
			terms?: AssetForwardingTerms | null
		): AssetForwardingTerms =>
			terms &&
			Number.isInteger(terms.feeBaseMsat) &&
			Number.isInteger(terms.feeProportionalMillionths) &&
			Number.isInteger(terms.cltvExpiryDelta)
				? terms
				: ASSET_HINT_DEFAULT_TERMS;
		const kinds = [
			...(overlay || !through.length ? [whole(policy)] : []),
			...(through.some((info) => info.kind === 'profile') ? [whole(page)] : [])
		];
		const most = (field: keyof AssetForwardingTerms): number =>
			Math.max(...kinds.map((terms) => terms[field]));
		return {
			feeBaseMsat: most('feeBaseMsat'),
			feeProportionalMillionths: most('feeProportionalMillionths'),
			cltvExpiryDelta: Math.max(
				most('cltvExpiryDelta'),
				ASSET_FORWARD_MIN_CLTV_DELTA
			)
		};
	}

	/** Every asset invoice still on record, with where it stands. */
	listInvoices(): AssetInvoiceStatus[] {
		return this.invoices
			.list()
			.flatMap(
				(invoice) =>
					this.passing(
						RECEIVED_PREFIX + invoice.paymentHash.toString('hex'),
						() => this.statusOf(invoice)
					) ?? []
			);
	}

	/** Where the asset invoice of a payment hash stands, while it is on record. */
	invoiceStatus(paymentHash: Buffer): AssetInvoiceStatus | undefined {
		const invoice = this.invoices.get(paymentHash);
		return invoice && this.statusOf(invoice);
	}

	/**
	 * Whether the end of an HTLC that pays an invoice is still to come. Its
	 * reservation ends last, after its units are written down.
	 */
	holdsFor(
		{ paymentHash, quotes, directPeer }: lightning.AssetInvoice,
		batch: { direct?: Set<string> }
	): boolean {
		const hash = paymentHash.toString('hex');
		// The primary does not know which peer or quote will pay its invoice.
		// Read the active reservations once per synchronous history refresh.
		if (directPeer) {
			if (!batch.direct) {
				const held = new Set<string>();
				for (const quote of this.quotes.list()) {
					if (quote.origin !== 'local') continue;
					for (const item of quote.reservations)
						if (item.state === 'reserved') held.add(item.paymentHash);
				}
				batch.direct = held;
			}
			return batch.direct.has(hash);
		}
		return quotes.some(({ peer, id }) =>
			this.quotes
				.get(peer, id)
				?.reservations.some(
					(each) => each.paymentHash === hash && each.state === 'reserved'
				)
		);
	}

	/**
	 * Pin direct invoices to the payee's shared channels. The primary marks
	 * its invoices in payment metadata. A wallet names its ReceivePayment
	 * quote from this primary in its route hint.
	 */
	directPeerForInvoice(
		invoice: IInvoice,
		asset: rfq.AssetSpecifier
	): string | undefined {
		const node = this.requireNode();
		const destination = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
		if (!destination) return undefined;
		const payee = destination.toString('hex');
		if (directAmount(invoice, asset) !== undefined) return payee;
		for (const path of invoice.routingHints ?? []) {
			if (
				path.length !== 1 ||
				path[0].pubkey.toString('hex') !== node.getNodeId()
			)
				continue;
			const saved = this.quotes.findByScid(
				path[0].shortChannelId.readBigUInt64BE()
			);
			if (!saved || isConversionQuote(saved)) continue;
			if (
				saved.peer === payee &&
				saved.origin === 'local' &&
				rfq.decodeRequest(Buffer.from(saved.request, 'hex')).transferType ===
					rfq.TransferType.ReceivePayment
			)
				return payee;
		}
		return undefined;
	}

	private statusOf(invoice: lightning.AssetInvoice): AssetInvoiceStatus {
		const node = this.requireNode();
		const hash = invoice.paymentHash;
		const received = this.receivedUnits(hash);
		const lost = this.lostUnits(hash);
		const kept = node.getInvoice(hash.toString('hex'));
		// The wallet's own record of what an HTLC brought counts first: the
		// engine forgets a payment a day after it ended. An invoice whose
		// HTLCs the payer took back, with none left received, is lost,
		// whatever the engine says of its settling.
		const settled =
			received > 0n ||
			(lost === 0n &&
				(!!kept?.settledAt ||
					node.getPayment(hash)?.status ===
						native.node.PaymentStatus.COMPLETED));
		const cancelled = !!kept?.cancelledAt;
		return {
			...invoice,
			received,
			status: settled
				? 'settled'
				: lost > 0n
					? 'lost'
					: cancelled
						? 'cancelled'
						: invoice.expiresAt <= this.now()
							? 'expired'
							: 'open'
		};
	}

	/** Reads an invoice and refuses what an asset payment cannot honour. */
	readInvoice(
		params: Pick<AssetPayQuoteOptions, 'invoice' | 'amountMsat' | 'maxFeeMsat'>
	): {
		invoice: IInvoice;
		amountMsat: bigint;
		fee: bigint;
		destination: Buffer;
	} {
		const node = this.requireNode();
		let invoice: IInvoice;
		try {
			invoice = native.invoice.decode(params.invoice);
		} catch (error) {
			throw new TapError(
				BeignetLightningErrorCode.BadInvoice,
				'the invoice does not decode',
				{ cause: error }
			);
		}
		if (invoice.network !== node.getNodeInfo().network)
			refuse(
				BeignetLightningErrorCode.BadInvoice,
				'the invoice belongs to another network'
			);
		if (BigInt(invoice.timestamp + (invoice.expiry ?? 3600)) <= this.now())
			refuse(
				BeignetLightningErrorCode.InvoiceExpired,
				'the invoice has expired'
			);
		if (invoice.blindedPaths?.length)
			refuse(
				BeignetLightningErrorCode.BadInvoice,
				'an invoice with blinded paths cannot be paid with an asset'
			);
		for (const bit of invoice.featureBits?.listSetBits() ?? [])
			if (
				bit % 2 === 0 &&
				![
					native.features.Feature.TLV_ONION,
					native.features.Feature.PAYMENT_SECRET,
					native.features.Feature.BASIC_MPP
				].includes(bit)
			)
				refuse(
					BeignetLightningErrorCode.BadInvoice,
					'the invoice requires a payment feature an asset payment lacks'
				);
		const amountMsat = invoice.amountMsat ?? params.amountMsat;
		const destination = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
		if (!destination)
			return refuse(
				BeignetLightningErrorCode.BadInvoice,
				'the invoice names no payee'
			);
		if (typeof amountMsat !== 'bigint' || amountMsat <= 0n)
			return refuse(
				BeignetLightningErrorCode.AmountRequired,
				'the invoice names no amount, so one has to be given'
			);
		if (
			invoice.amountMsat !== undefined &&
			params.amountMsat !== undefined &&
			params.amountMsat !== invoice.amountMsat
		)
			fail('The invoice names its own amount');
		const fee = params.maxFeeMsat ?? amountMsat / 100n + 1000n;
		if (typeof fee !== 'bigint' || fee < 0n)
			fail('Payment fee limit cannot be negative');
		return { invoice, amountMsat, fee, destination };
	}

	/** The route of a payment and the quote of this wallet its invoice names. */
	private plan(params: AssetPayQuoteOptions & { channelId: Buffer }): {
		invoice: IInvoice;
		amountMsat: bigint;
		route: IAssetRoute;
		routed: bigint;
		selected: Info;
		direct?: lightning.StoredQuote;
	} {
		const node = this.requireNode();
		const { invoice, amountMsat, fee, destination } = this.readInvoice(params);
		const selected = this.paymentInfo(params.channelId);
		if (selected) this.requireReadable(selected);
		if (!selected || !this.matches(selected, params.asset)) {
			this.refuseOldFormat(params.asset, (info) =>
				info.channelId.equals(params.channelId)
			);
			return refuse(
				BeignetLightningErrorCode.UnknownChannel,
				'no asset channel with this ID carries the payment asset'
			);
		}
		this.requireCarrier(selected);
		const route = this.routeOver(
			selected,
			destination,
			amountMsat,
			amountMsat + fee,
			(invoice.minFinalCltvExpiry ?? 18) + FINAL_CLTV_PADDING,
			invoice.routingHints
		);
		if (!route || !route.hops.length || route.totalFeeMsat > fee)
			return noRoute('No asset payment route within the fee limit');
		const routed = route.hops[0].amountToForwardMsat;
		// A peer's asset invoice names the quote this wallet gave it. Paying
		// the peer directly uses that quote, and no other.
		const directQuotes = new Map<string, lightning.StoredQuote>();
		if (destination.toString('hex') === selected.peerPubkey) {
			for (const path of invoice.routingHints ?? []) {
				if (
					path.length !== 1 ||
					path[0].pubkey.toString('hex') !== node.getNodeId()
				)
					continue;
				const saved = this.quotes.findByScid(
					path[0].shortChannelId.readBigUInt64BE()
				);
				// A conversion quote's alias names no quote of a payment.
				if (!saved || isConversionQuote(saved)) continue;
				if (
					saved.peer !== selected.peerPubkey ||
					saved.origin !== 'local' ||
					rfq.decodeRequest(Buffer.from(saved.request, 'hex')).transferType !==
						rfq.TransferType.ReceivePayment
				)
					fail('Invoice quote does not belong to the selected asset peer');
				directQuotes.set(saved.id, saved);
			}
		}
		if (directQuotes.size > 1)
			fail('Invoice contains ambiguous direct asset quotes');
		const direct = [...directQuotes.values()][0];
		if (
			direct &&
			!sameAsset(
				lightning.quoteAssetSpecifier(
					rfq.decodeRequest(Buffer.from(direct.request, 'hex'))
				),
				params.asset
			)
		)
			return refuse(
				BeignetLightningErrorCode.BadInvoice,
				'the direct invoice names another asset'
			);
		if (
			(direct || directAmount(invoice, params.asset) !== undefined) &&
			(route.hops.length !== 1 || routed !== amountMsat)
		)
			fail('Direct asset invoice requires a direct peer route');
		// The quote this wallet gave for an invoice is spent by the payment
		// that settled under it, and by nothing else on this side.
		if (direct?.spent)
			throw new TapError(
				BeignetLightningErrorCode.AlreadyPaid,
				'the invoice was paid: the quote it names is spent'
			);
		return { invoice, amountMsat, route, routed, selected, direct };
	}

	private payQuoteOf(
		plan: ReturnType<AssetPayments['plan']>,
		stored: lightning.StoredQuote
	): AssetPayQuote {
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
		const rate = lightning.quoteAssetRate(request, accept);
		const hops = plan.route.hops;
		// One HTLC past the peer of a channel of the profile carries its
		// quote's whole (payOnce): a quote this call gave for a dearer route
		// over another channel is stated at that whole.
		const fill = fillOf(stored);
		const assetAmount = this.outgoingUnits(
			stored,
			plan.selected.kind === 'profile' && hops.length > 1 && plan.routed < fill
				? fill
				: plan.routed
		);
		return {
			quoteId: Buffer.from(stored.id, 'hex'),
			peer: peerKey(stored.peer),
			channelId: Buffer.from(plan.selected.channelId),
			paymentHash: Buffer.from(plan.invoice.paymentHash),
			assetAmount,
			milliSatoshi: plan.routed,
			feeMsat: plan.route.totalFeeMsat,
			rate,
			expiresAt:
				accept.expiry < request.expiry ? accept.expiry : request.expiry,
			priced: !isNominalAssetRate(rate),
			parts: [
				{
					channelId: Buffer.from(plan.selected.channelId),
					valueMsat: hops[hops.length - 1].amountToForwardMsat,
					routedMsat: plan.routed,
					assetAmount,
					quoteId: Buffer.from(stored.id, 'hex')
				}
			],
			carrierMsat: carrierMsat(plan.selected.dustLimitSatoshis)
		};
	}

	/**
	 * What a payment in parts takes, each part under its quote in `quotes`
	 * and with the units it carries: named by the first part's quote, at its
	 * rate, until the first of the quotes ends.
	 */
	private partsQuoteOf(
		quotes: readonly lightning.StoredQuote[],
		invoice: IInvoice,
		parts: readonly RoutedPart[],
		units: readonly bigint[]
	): AssetPayQuote {
		const first = quotes[0];
		const rate = rateOf(first);
		return {
			quoteId: Buffer.from(first.id, 'hex'),
			peer: peerKey(first.peer),
			channelId: Buffer.from(parts[0].channel.info.channelId),
			paymentHash: Buffer.from(invoice.paymentHash),
			assetAmount: sumOf(units),
			milliSatoshi: sumOf(parts.map((part) => part.routed)),
			feeMsat: sumOf(parts.map((part) => part.route.totalFeeMsat)),
			rate,
			expiresAt: quotes
				.map(expiryOf)
				.reduce((earliest, expiry) => (expiry < earliest ? expiry : earliest)),
			priced: quotes.every((stored) => !isNominalAssetRate(rateOf(stored))),
			parts: parts.map((part, index) => ({
				channelId: Buffer.from(part.channel.info.channelId),
				valueMsat: part.valueMsat,
				routedMsat: part.routed,
				assetAmount: units[index],
				quoteId: Buffer.from(quotes[index].id, 'hex')
			})),
			carrierMsat: sumOf(parts.map((part) => part.channel.carrier))
		};
	}

	/** The units each of `parts` carries under `stored`: as one HTLC does, or as a part. */
	private unitsOf(
		stored: lightning.StoredQuote,
		parts: readonly { routed: bigint }[]
	): bigint[] {
		if (parts.length === 1)
			return [this.outgoingUnits(stored, parts[0].routed)];
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
		return parts.map((part) =>
			lightning.quotePartUnits(request, accept, part.routed)
		);
	}

	/**
	 * The units each of `parts` carries under its own quote in `quotes`. A
	 * payment under one quote carries them as `unitsOf` says. Under several,
	 * a part alone under its quote whose route carries that quote's fill
	 * carries what one HTLC of the quote does, rounded down, which a primary
	 * of this library takes as the whole of the quote; every other part the
	 * fewest units worth what its route carries at its quote's rate.
	 */
	private unitsUnder(
		quotes: readonly lightning.StoredQuote[],
		parts: readonly { routed: bigint }[]
	): bigint[] {
		if (quotes.every((stored) => stored.id === quotes[0].id))
			return this.unitsOf(quotes[0], parts);
		return parts.map((part, index) => {
			const stored = quotes[index];
			const alone =
				quotes.filter((other) => other.id === stored.id).length === 1;
			if (alone && part.routed === fillOf(stored)) {
				try {
					return this.outgoingUnits(stored, part.routed);
				} catch {
					// Worth no unit whole: carried as a part, the fewest worth it.
				}
			}
			return lightning.quotePartUnits(
				rfq.decodeRequest(Buffer.from(stored.request, 'hex')),
				rfq.decodeAccept(Buffer.from(stored.accept, 'hex')),
				part.routed
			);
		});
	}

	/**
	 * Refuses a split whose parts are too small for it: a part that carries
	 * as many units as one HTLC of the whole payment would at the rate of the
	 * first part's quote makes the payer pay more for the split than it is
	 * worth; and a part under a quote of several parts that carries as many
	 * as one HTLC of the quote's fill would is taken by a primary of this
	 * library as the whole of the quote, which leaves the quote's other
	 * parts refused.
	 */
	private requireSplittable(
		quotes: readonly lightning.StoredQuote[],
		parts: readonly { routed: bigint }[],
		units: readonly bigint[]
	): void {
		if (parts.length < 2) return;
		/** What one HTLC of `milliSatoshi` carries under `stored`: none when it is worth no unit. */
		const oneOf = (
			stored: lightning.StoredQuote,
			milliSatoshi: bigint
		): bigint => {
			try {
				return this.outgoingUnits(stored, milliSatoshi);
			} catch {
				return 0n;
			}
		};
		const whole = oneOf(quotes[0], sumOf(parts.map((part) => part.routed)));
		if (units.some((count) => count >= whole))
			fail(
				'the payment is too small to split: a part would carry as many units as the whole'
			);
		for (const stored of new Set(quotes)) {
			const under = units.filter((_, index) => quotes[index].id === stored.id);
			if (
				under.length > 1 &&
				under.some((count) => count >= oneOf(stored, fillOf(stored)))
			)
				fail(
					'the payment is too small to split: a part would carry as many units as the whole of its quote'
				);
		}
	}

	/**
	 * The units of a channel on this side that no HTLC under way has set
	 * aside: its balance, less what reservations hold for HTLCs that are not
	 * in the channel yet.
	 */
	freeUnits(info: Info): bigint {
		const held = this.heldUnits(info);
		return info.localAssetBalance > held ? info.localAssetBalance - held : 0n;
	}

	/** The units of the channel's reservations whose HTLC the engine has not taken yet. */
	private heldUnits(info: Info): bigint {
		const scope = `${info.channelId.toString('hex')}:${OFFERED}:`;
		let held = 0n;
		for (const quote of this.quotes.list())
			for (const reservation of quote.reservations)
				if (
					reservation.state === 'reserved' &&
					reservation.circuit.startsWith(scope) &&
					BigInt(reservation.circuit.slice(scope.length)) >=
						info.nextLocalHtlcId
				)
					held += BigInt(reservation.assetAmount);
		return held;
	}

	/**
	 * How many more HTLCs a channel takes from this side now: the peer's
	 * `max_accepted_htlcs` and the engine's default bound on the asset
	 * HTLCs it offers at once, whichever is lower, less those it offered
	 * that are pending or committed, as the engine counts them: one settled
	 * or failed that waits for the peer's final revoke takes no slot. One
	 * when the channel's state does not say.
	 */
	private freeSlots(info: Info): number {
		// Over a channel of the profile, the engine's own bound against every
		// HTLC this node offered that its info lists, ledger and outbox, as
		// the engine counts them. The peer's max_accepted_htlcs is not read
		// (no raw Channel): admission refuses past it, nothing reserved.
		if (info.kind === 'profile')
			return Math.max(
				0,
				ENGINE_OFFERED_HTLCS -
					info.htlcs.filter((htlc) => htlc.direction === 'offered').length
			);
		const state = this.node?.getRawChannel(info.channelId)?.getFullState();
		const accepted = state?.remoteConfig?.maxAcceptedHtlcs;
		if (!state || typeof accepted !== 'number') return 1;
		let offered = 0;
		for (const htlc of state.htlcs.values())
			if (
				htlc.direction === OFFERED &&
				(htlc.state === HTLC_PENDING || htlc.state === HTLC_COMMITTED)
			)
				offered += 1;
		return Math.max(0, Math.min(ENGINE_OFFERED_HTLCS, accepted) - offered);
	}

	/**
	 * The feerate in sat per kw the engine builds a channel's commitments
	 * at, as it reads it when it says what this side can spend: the rate
	 * committed by the side that opened the channel (this side's config when
	 * this node opened it, the peer's when the peer did), or the rate an
	 * update of the fee stages when that is higher. Undefined when the
	 * channel's state does not say. Dual funding's `commitmentFeeratePerkw`
	 * is not it: the engine leaves it at 0 on a channel opened the first way.
	 */
	private commitmentFeerate(info: Info): number | undefined {
		const state = this.node?.getRawChannel(info.channelId)?.getFullState() as
			| {
					role?: unknown;
					localConfig?: { feeratePerKw?: unknown };
					remoteConfig?: { feeratePerKw?: unknown };
					pendingFeeratePerKw?: unknown;
			  }
			| undefined;
		const readable = (value: unknown): value is number =>
			typeof value === 'number' && Number.isFinite(value) && value >= 0;
		const committed =
			state?.role === native.channel.ChannelRole.OPENER
				? state.localConfig?.feeratePerKw
				: state?.role === native.channel.ChannelRole.ACCEPTOR
					? state.remoteConfig?.feeratePerKw
					: undefined;
		if (!readable(committed)) return undefined;
		const pending = state?.pendingFeeratePerKw;
		return readable(pending) && pending > committed ? pending : committed;
	}

	/**
	 * How many HTLCs this side's bitcoin carries at once over a channel:
	 * each takes its carrier, and each past the first the commitment fee
	 * its output adds, 172 weight units at twice the channel's commitment
	 * feerate, as the engine sets it aside on the side that opened the
	 * channel, counted here whichever side did. One when that feerate or
	 * what this side can spend cannot be read and it covers one carrier,
	 * none when it does not.
	 */
	private carriersOf(info: Info): number {
		const side = this.bitcoinSide(info);
		// The engine gives no spendable bitcoin for a channel of the
		// profile: one part, or none when its side holds less than one
		// carrier, which can carry no add whatever the reserve and fee.
		if (info.kind === 'profile')
			return info.localBalanceMsat < side.carrierMsat ? 0 : 1;
		if (side.spendableMsat === undefined) return 1;
		if (side.spendableMsat < side.carrierMsat) return 0;
		const feerate = this.commitmentFeerate(info);
		if (feerate === undefined) return 1;
		const further =
			side.carrierMsat + 2n * HTLC_OUTPUT_WEIGHT * BigInt(Math.ceil(feerate));
		const more = (side.spendableMsat - side.carrierMsat) / further;
		return more >= BigInt(MAX_ASSET_PAYMENT_PARTS)
			? MAX_ASSET_PAYMENT_PARTS
			: 1 + Number(more);
	}

	/**
	 * The units a payment can take of a channel now: its free units, when
	 * it has a slot and a carrier for one more HTLC, and none otherwise.
	 */
	sendableUnits(info: Info): bigint {
		const channel = this.sendChannel(info);
		return channel.most > 0 ? channel.free : 0n;
	}

	/** A channel as a payment in parts sees it now. */
	private sendChannel(info: Info): SendChannel {
		return {
			info,
			free: this.freeUnits(info),
			most: Math.min(
				this.freeSlots(info),
				this.carriersOf(info),
				MAX_ASSET_PAYMENT_PARTS
			),
			carrier: carrierMsat(info.dustLimitSatoshis)
		};
	}

	/**
	 * Refuses a payment in parts the channels of its peer cannot carry, with
	 * the fewest parts it would take were slots and carriers no bound.
	 */
	private refuseParts(
		channels: readonly SendChannel[],
		fewest: number,
		total: bigint,
		limit: bigint | undefined,
		rate: rfq.FixedPoint | undefined,
		feeMsat: bigint
	): never {
		for (let count = fewest; count <= MAX_ASSET_PAYMENT_PARTS; count++)
			if (placeParts(channels, count, total, limit, rate, feeMsat, true))
				throw new TapError(
					BeignetLightningErrorCode.InsufficientOutbound,
					`the payment takes ${count} parts, and the asset channels of its peer have the slots or the bitcoin for fewer`,
					{ details: { partsNeeded: count } }
				);
		return refuse(
			BeignetLightningErrorCode.InsufficientOutbound,
			`the asset channels of the peer hold fewer units than the payment takes in ${MAX_ASSET_PAYMENT_PARTS} parts or fewer`
		);
	}

	/**
	 * What paying `invoice` takes, with nothing sent: its quote, and the
	 * HTLCs it goes out as.
	 *
	 * First one HTLC, over each channel in the order given, whatever its
	 * peer, each priced by a quote of its own peer: for an invoice of the
	 * channel's peer that names a quote this wallet gave it, that quote and
	 * no other. Failing that, and only when a channel lacked the units or a
	 * route for the whole, or its peer refused the whole for its size, the
	 * payment goes in parts over the asset channels of one peer: the first,
	 * in the order of the units its channels with a slot and a carrier hold
	 * together, whose channels carry it at the rate of its own quotes, or the
	 * channel `channelId` names. Only an invoice
	 * that offers basic_mpp with a payment secret is split, and never the
	 * peer's own invoice under this wallet's quote. The parts are the
	 * fewest, at most `MAX_ASSET_PAYMENT_PARTS`, whose routes carry them
	 * within their shares of the fee limit and whose channels hold their
	 * units at the quote's rate, as evenly as the channels allow, each with
	 * a carrier of its own. Each part carries the fewest units worth what
	 * its route carries: the payer bears the rounding, under a unit a part.
	 *
	 * A quote is asked after the routes it prices, for what they carry
	 * together. A quote a peer gave in the call serves that peer again when
	 * it covers what the routes carry, and no peer gives a call more than
	 * `PEER_QUOTES_A_CALL`: where one more would be needed, the channel or
	 * the peer is passed over. A peer that refuses is asked again for its
	 * next channel, and a split passes over a peer whose last answer in the
	 * call was no answer, or a refusal other than one for its size.
	 *
	 * A refusal for its size is a reject for a minimum fill not met or for a
	 * fill-or-kill the peer cannot fill, as a tapd peer refuses a quote worth
	 * more than the largest channel of the wallet with it holds, whatever its
	 * other channels hold. A split through a peer that refused the whole, or
	 * the split's own quote, so goes under a quote a channel: each channel
	 * the parts use is asked one quote for what its parts' routes carry, in
	 * the order of the parts and before anything is sent, and its parts go
	 * under it. They are placed at the rate of a quote the peer gave in the
	 * call or, with none, over every channel of the peer, one part each where
	 * the route limit allows, never in fewer than two; with none, parts that
	 * the route limit makes more than the channels are raised to the next
	 * multiple of the channels, as many on each, where that is at most
	 * `MAX_ASSET_PAYMENT_PARTS`, the slots and carriers take them and each
	 * part has a route within its share of the fee limit, and otherwise stay
	 * as placed. Each quote is for what its channel's parts carry, which a
	 * peer that prices up to the wallet's largest channel with it prices when
	 * that is within the largest channel; parts spread evenly are within it
	 * whenever the payment, shared evenly over the channels, is. They are
	 * placed once more, at the dearest of those quotes' rates, when a channel
	 * does not hold its parts' units at its own quote's rate, or when that
	 * takes fewer parts: a channel whose quote covers its new parts keeps it,
	 * and any other is asked once more, no channel more than two. A refusal
	 * of a quote a channel in the first placing ends the split over the peer.
	 * When the second placing cannot be made, one of its quotes is refused or
	 * its channels do not hold its units, the first stands where its channels
	 * hold its units and its quotes have `PARTS_QUOTE_MARGIN_SECONDS` left;
	 * with less, the call is refused with `ERR_BEIGNET_LN_QUOTE_EXPIRED`. A
	 * part alone under its quote whose route carries that quote's fill
	 * carries what one HTLC of the quote does, rounded down.
	 *
	 * Refused with nothing sent, and with `details.partsNeeded` when slots or
	 * bitcoin fall short; a payment whose routes take more than 8 parts is
	 * refused with `ERR_BEIGNET_LN_PAYMENT`. Under quotes a channel, parts
	 * that the slots and bitcoin cannot take with no rate known are refused
	 * with the peer's refusal for its size, and quotes that come to more
	 * units than the channels hold, whose slots and bitcoin take the parts at
	 * the quotes' rate, with `ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND` and no
	 * `partsNeeded`.
	 */
	async quotePayment(params: AssetPayQuoteOptions): Promise<AssetPayQuote> {
		const client = this.requireClient();
		this.reconcileReservations();
		const ids = params.channelId
			? [params.channelId]
			: (params.channelIds ?? []);
		if (!ids.length)
			return refuse(
				BeignetLightningErrorCode.InsufficientOutbound,
				'no open asset channel carries this asset'
			);
		const restoring = this.graphRestored(ids);
		if (restoring) await restoring;
		const {
			invoice,
			amountMsat: total,
			fee: feeLimit,
			destination
		} = this.readInvoice(params);
		/** The quotes each peer gave in this call: the last one, and how many. */
		const given = new Map<
			string,
			{ quote: lightning.StoredQuote; count: number }
		>();
		/**
		 * The peers whose last answer in this call was a refusal, or no
		 * answer, other than one for its size.
		 */
		const refused = new Set<string>();
		/**
		 * The peers whose last answer in this call was a refusal for its size,
		 * each with that refusal.
		 */
		const rejected = new Map<string, unknown>();
		/** A new quote of `peer` for `milliSatoshi`, its answer kept in `refused` and `rejected`. */
		const askFor = async (
			peer: string,
			milliSatoshi: bigint
		): Promise<lightning.StoredQuote> => {
			const lifetime = params.quoteLifetimeSeconds ?? 60;
			if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 3600)
				fail('Invalid quote lifetime');
			let response: rfq.AcceptedQuote;
			try {
				response = await this.ask(
					client,
					peerKey(peer),
					{
						version: 1,
						id: rfq.generateQuoteId(this.random),
						transferType: rfq.TransferType.PayInvoice,
						expiry: this.now() + BigInt(lifetime),
						inAsset: { assetId: Buffer.alloc(32) },
						outAsset: params.asset,
						maxInAsset: milliSatoshi,
						minOutAsset: milliSatoshi,
						executionPolicy: rfq.ExecutionPolicy.FillOrKill
					},
					CODE_OF_PAY_WORD
				);
			} catch (error) {
				if (refusedForSize(error)) {
					rejected.set(peer, error);
					refused.delete(peer);
				} else {
					refused.add(peer);
					rejected.delete(peer);
				}
				throw error;
			}
			refused.delete(peer);
			rejected.delete(peer);
			return this.quotes.put(response, 'peer');
		};
		/**
		 * A quote of `peer` for at least `milliSatoshi`: the last it gave in
		 * this call when that covers it, or a new one.
		 */
		const quoteOf = async (
			peer: string,
			milliSatoshi: bigint
		): Promise<lightning.StoredQuote> => {
			const known = given.get(peer);
			if (known && fillOf(known.quote) >= milliSatoshi) return known.quote;
			if (known && known.count >= PEER_QUOTES_A_CALL)
				fail(
					`the payment would take more than ${PEER_QUOTES_A_CALL} quotes of the peer: ask for its price again`
				);
			const quote = await askFor(peer, milliSatoshi);
			given.set(peer, { quote, count: (known?.count ?? 0) + 1 });
			return quote;
		};
		/** How many quotes each channel was asked in this call for its parts. */
		const channelAsks = new Map<string, number>();
		/**
		 * A new quote of `peer` for the parts of `channel`, whose routes carry
		 * `milliSatoshi` together: never one it gave in the call, and never
		 * counted with them.
		 */
		const channelQuoteOf = async (
			peer: string,
			channel: SendChannel,
			milliSatoshi: bigint
		): Promise<lightning.StoredQuote> => {
			const key = channel.info.channelId.toString('hex');
			const count = channelAsks.get(key) ?? 0;
			if (count >= CHANNEL_QUOTES_A_CALL)
				fail(
					`the payment would take more than ${CHANNEL_QUOTES_A_CALL} quotes of the peer for one channel: ask for its price again`
				);
			channelAsks.set(key, count + 1);
			return askFor(peer, milliSatoshi);
		};
		// One HTLC, over each channel in turn, priced by the channel's peer.
		let failure: unknown;
		let direct = directAmount(invoice, params.asset) !== undefined;
		/** A channel lacked the units or a route for the whole payment. */
		let short = false;
		/** The route of the whole payment over each channel tried: null for none. */
		const whole = new Map<string, IAssetRoute | null>();
		for (const id of ids) {
			try {
				const plan = this.plan({ ...params, channelId: id });
				whole.set(id.toString('hex'), plan.route);
				let stored: lightning.StoredQuote;
				if (plan.direct) {
					direct = true;
					const request = rfq.decodeRequest(
						Buffer.from(plan.direct.request, 'hex')
					);
					const result = new rfq.QuoteSession(
						peerKey(plan.direct.peer),
						request,
						this.now()
					).receive(
						peerKey(plan.direct.peer),
						rfq.RFQ_ACCEPT_TYPE,
						Buffer.from(plan.direct.accept, 'hex'),
						this.now()
					);
					if (result.kind !== 'accepted')
						throw new TapError(
							BeignetLightningErrorCode.InvoiceExpired,
							'the quote this invoice names has expired'
						);
					stored = plan.direct;
				} else stored = await quoteOf(plan.selected.peerPubkey, plan.routed);
				const one = this.payQuoteOf(plan, stored);
				const units = directAmount(plan.invoice, params.asset);
				if (units !== undefined && one.assetAmount !== units)
					refuse(
						BeignetLightningErrorCode.PriceBound,
						'the price changed, ask for a new direct invoice'
					);
				if (one.assetAmount > plan.selected.localAssetBalance) {
					short = true;
					refuse(
						BeignetLightningErrorCode.InsufficientOutbound,
						'the channel holds fewer asset units than the payment takes'
					);
				}
				return one;
			} catch (error) {
				if ((error as TapError | undefined)?.details?.noRoute) {
					short = true;
					whole.set(id.toString('hex'), null);
				}
				// A peer that prices no more than one channel holds: a split
				// through it goes under a quote a channel.
				if (refusedForSize(error)) short = true;
				failure = error;
			}
		}
		// In parts, over the channels of one peer.
		const inParts =
			this.hooks.sendInParts === true &&
			offersBasicMpp(invoice) &&
			!!invoice.paymentSecret?.length;
		if (direct || !inParts || !short) throw failure;
		// With no route for the whole, plan can fail before reading the
		// peer's hint. A split would replace the quote the invoice names.
		if (this.directPeerForInvoice(invoice, params.asset)) throw failure;
		const usable = ids
			.map((id) => this.paymentInfo(id))
			.filter(
				(info): info is Info =>
					!!info &&
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, params.asset)
			)
			.map((info) => this.sendChannel(info))
			.filter((channel) => channel.free > 0n && channel.most > 0);
		const held = new Map<string, bigint>();
		for (const channel of usable)
			held.set(
				channel.info.peerPubkey,
				(held.get(channel.info.peerPubkey) ?? 0n) + channel.free
			);
		const cltv = (invoice.minFinalCltvExpiry ?? 18) + FINAL_CLTV_PADDING;
		/** A route of `value` over `channel` within its share of the fee limit. */
		const routeOf = (
			channel: SendChannel,
			value: bigint
		): IAssetRoute | undefined => {
			const share = (feeLimit * value) / total;
			const route = this.routeOver(
				channel.info,
				destination,
				value,
				value + share,
				cltv,
				invoice.routingHints
			);
			return route && route.hops.length && route.totalFeeMsat <= share
				? route
				: undefined;
		};
		/** The payment placed in the fewest parts from `from`, at most `MAX_ASSET_PAYMENT_PARTS`. */
		const placeFrom = (
			own: readonly SendChannel[],
			from: number,
			limit: bigint | undefined,
			rate: rfq.FixedPoint | undefined,
			feeMsat: bigint
		): PlacedPart[] | undefined => {
			for (let count = from; count <= MAX_ASSET_PAYMENT_PARTS; count++) {
				const placed = placeParts(own, count, total, limit, rate, feeMsat);
				if (placed) return placed;
			}
			return undefined;
		};
		/** `placed` with their routes, or none when a part has none within its share of the fee limit. */
		const routesOf = (
			placed: readonly PlacedPart[]
		): RoutedPart[] | undefined => {
			const parts: RoutedPart[] = [];
			for (const part of placed) {
				const found = routeOf(part.channel, part.valueMsat);
				if (!found) return undefined;
				parts.push({
					...part,
					route: found,
					routed: found.hops[0].amountToForwardMsat
				});
			}
			return parts;
		};
		/** `placed` with their routes: refused when a part has none within its share of the fee limit. */
		const routed = (placed: readonly PlacedPart[]): RoutedPart[] =>
			routesOf(placed) ??
			noRoute(
				'No asset payment route within the fee limit for a part of the payment'
			);
		/**
		 * `placed`, placed with no rate, with their routes: in the next
		 * multiple of the channels it uses when it has more parts than those
		 * channels, so that each channel carries an even share of the payment
		 * and is asked a quote for no more. Placed as `placeParts` places that
		 * many, where they come to at most `MAX_ASSET_PAYMENT_PARTS`, the
		 * slots, carriers and route limit put as many on each channel, and
		 * each part has a route within its share of the fee limit. Otherwise
		 * as placed, refused as `routed` refuses.
		 */
		const evenly = (
			own: readonly SendChannel[],
			placed: readonly PlacedPart[],
			limit: bigint | undefined,
			feeMsat: bigint
		): RoutedPart[] => {
			const used = new Set(placed.map((part) => part.channel));
			const each = Math.ceil(placed.length / used.size);
			const count = each * used.size;
			const spread =
				count === placed.length || count > MAX_ASSET_PAYMENT_PARTS
					? undefined
					: placeParts(own, count, total, limit, undefined, feeMsat);
			const even =
				spread &&
				[...used].every(
					(channel) =>
						spread.filter((part) => part.channel === channel).length === each
				)
					? routesOf(spread)
					: undefined;
			return even ?? routed(placed);
		};
		/** True when each channel of `own` holds the units of its parts. */
		const fitsIn = (
			own: readonly SendChannel[],
			parts: readonly RoutedPart[],
			units: readonly bigint[]
		): boolean =>
			own.every(
				(channel) =>
					sumOf(units.filter((_, index) => parts[index].channel === channel)) <=
					channel.free
			);
		/**
		 * The channels `parts` use, in the order of their first parts, each
		 * with what the routes of its parts carry together.
		 */
		const carriedBy = (
			parts: readonly RoutedPart[]
		): Map<SendChannel, bigint> => {
			const carried = new Map<SendChannel, bigint>();
			for (const part of parts)
				carried.set(
					part.channel,
					(carried.get(part.channel) ?? 0n) + part.routed
				);
			return carried;
		};
		/** `parts` under the quote of each one's channel in `quotes`. */
		const pricedBy = (
			own: readonly SendChannel[],
			parts: RoutedPart[],
			quotes: ReadonlyMap<SendChannel, lightning.StoredQuote>
		): PricedParts => {
			const each = parts.map((part) => quotes.get(part.channel)!);
			const units = this.unitsUnder(each, parts);
			return { parts, quotes: each, units, fits: fitsIn(own, parts, units) };
		};
		/**
		 * The payment in parts over the channels of `peer`, under a quote a
		 * channel: for a peer that prices no more than one channel holds, as a
		 * tapd peer does, whose refusal for its size is `forSize`. Each channel
		 * the parts use is asked a quote for what its parts' routes carry, in
		 * the order of the parts, before anything is sent; a refusal in the
		 * first placing ends the split. Placed first at the rate of a quote the
		 * peer gave in the call, or without one over every channel of the peer,
		 * one part each where the route limit allows and as many on each where
		 * it takes more (`evenly`); without one and with nothing placed,
		 * `forSize` stands. Placed once more, at the dearest of those quotes'
		 * rates, when a channel does not hold its parts' units at its own
		 * quote's rate, or when that takes fewer parts: a channel whose quote
		 * covers its new parts keeps it, and any other is asked once more. When
		 * that cannot be placed, is refused or does not fit, the first placing
		 * stands where its channels hold its units and its quotes have
		 * `PARTS_QUOTE_MARGIN_SECONDS` left (`ERR_BEIGNET_LN_QUOTE_EXPIRED`
		 * with less). What does not fit otherwise is refused by `refuseAt`.
		 */
		const splitByChannel = async (
			peer: string,
			own: readonly SendChannel[],
			fewest: number,
			limit: bigint | undefined,
			feeMsat: bigint,
			forSize: unknown
		): Promise<AssetPayQuote> => {
			const known = given.get(peer)?.quote;
			const rate = known ? rateOf(known) : undefined;
			const from = Math.max(
				2,
				fewest,
				rate ? 2 : Math.min(own.length, MAX_ASSET_PAYMENT_PARTS)
			);
			/**
			 * Refuses quotes a channel whose units the channels do not hold,
			 * the parts placed from `start` at `at`: when the channels' slots
			 * and carriers take the payment at that rate, the quotes came to
			 * more units than the rates they were placed at said, and more
			 * slots or bitcoin would not help; otherwise as any split its
			 * channels cannot carry.
			 */
			const refuseAt = (start: number, at: rfq.FixedPoint): never => {
				if (placeFrom(own, start, limit, at, feeMsat))
					return refuse(
						BeignetLightningErrorCode.InsufficientOutbound,
						'the quotes of the peer came to more units than its asset channels hold: ask for its price again'
					);
				return this.refuseParts(own, start, total, limit, at, feeMsat);
			};
			const placed = placeFrom(own, from, limit, rate, feeMsat);
			if (!placed) {
				// With no rate only the slots, the carriers and the route limit
				// bound the parts, which says nothing of the units the payment
				// takes: the peer's refusal for its size stands.
				if (!rate) throw forSize;
				return refuseAt(from, rate);
			}
			const parts = rate ? routed(placed) : evenly(own, placed, limit, feeMsat);
			const quotes = new Map<SendChannel, lightning.StoredQuote>();
			for (const [channel, carried] of carriedBy(parts))
				quotes.set(channel, await channelQuoteOf(peer, channel, carried));
			const first = pricedBy(own, parts, quotes);
			const done = (taken: PricedParts): AssetPayQuote => {
				this.requireSplittable(taken.quotes, taken.parts, taken.units);
				return this.partsQuoteOf(
					taken.quotes,
					invoice,
					taken.parts,
					taken.units
				);
			};
			const dearest = dearestOf([...quotes.values()].map(rateOf));
			const again = placeFrom(
				own,
				Math.max(2, fewest),
				limit,
				dearest,
				feeMsat
			);
			if (first.fits && !(again && again.length < parts.length))
				return done(first);
			let second: PricedParts | undefined;
			let refusal: unknown;
			if (again) {
				try {
					const moved = routed(again);
					const kept = new Map<SendChannel, lightning.StoredQuote>();
					for (const [channel, carried] of carriedBy(moved)) {
						const before = quotes.get(channel);
						kept.set(
							channel,
							before && fillOf(before) >= carried
								? before
								: await channelQuoteOf(peer, channel, carried)
						);
					}
					second = pricedBy(own, moved, kept);
				} catch (error) {
					refusal = error;
				}
			}
			if (second?.fits) return done(second);
			if (first.fits) {
				// The first placing, kept only while its quotes leave a payment
				// in parts the time it starts with.
				const ends = first.quotes
					.map(expiryOf)
					.reduce((earliest, expiry) =>
						expiry < earliest ? expiry : earliest
					);
				if (ends - this.now() < PARTS_QUOTE_MARGIN_SECONDS)
					return refuse(
						BeignetLightningErrorCode.QuoteExpired,
						`the quotes of the peer for the parts have under ${PARTS_QUOTE_MARGIN_SECONDS} seconds left, too little to send the parts under: ask for a new quote`
					);
				return done(first);
			}
			if (refusal !== undefined) throw refusal;
			return refuseAt(
				Math.max(2, fewest),
				second ? dearestOf(second.quotes.map(rateOf)) : dearest
			);
		};
		/** The payment in parts over the channels of `peer`, at the rates of its own quotes. */
		const splitOver = async (peer: string): Promise<AssetPayQuote> => {
			const own = usable
				.filter((channel) => channel.info.peerPubkey === peer)
				.sort((a, b) => (a.free > b.free ? -1 : a.free < b.free ? 1 : 0));
			const fullest = own[0];
			let route = whole.get(fullest.info.channelId.toString('hex'));
			if (route === undefined) route = routeOf(fullest, total) ?? null;
			/** The most one part carries, when the routes bound it. */
			let limit: bigint | undefined;
			let feeMsat = route?.totalFeeMsat ?? 0n;
			let fewest = 1;
			if (!route) {
				// The fewest parts whose routes carry them: a part is capped at
				// what the first route found carries.
				for (let count = 2; count <= MAX_ASSET_PAYMENT_PARTS; count++) {
					const value = (total + BigInt(count) - 1n) / BigInt(count);
					const found = routeOf(fullest, value);
					if (found) {
						limit = value;
						feeMsat = found.totalFeeMsat;
						fewest = count;
						break;
					}
				}
				if (limit === undefined)
					return noRoute(
						`no route carries the payment within the fee limit in ${MAX_ASSET_PAYMENT_PARTS} parts or fewer`,
						{ partsNeeded: MAX_ASSET_PAYMENT_PARTS + 1 }
					);
			}
			// A peer that refused the whole for its size prices a channel at a
			// time.
			if (rejected.has(peer))
				return splitByChannel(
					peer,
					own,
					fewest,
					limit,
					feeMsat,
					rejected.get(peer)
				);
			// Placed at the rate of a quote of this peer once it gave one, and
			// never at another peer's.
			let quote = given.get(peer)?.quote;
			let rate = quote ? rateOf(quote) : undefined;
			for (;;) {
				const placed = placeFrom(own, fewest, limit, rate, feeMsat);
				if (!placed)
					return this.refuseParts(own, fewest, total, limit, rate, feeMsat);
				const parts = routed(placed);
				const carried = sumOf(parts.map((part) => part.routed));
				const priced = quote;
				let current: lightning.StoredQuote;
				try {
					current = await quoteOf(peer, carried);
				} catch (error) {
					// Refused for its size: the peer prices no more than one
					// channel holds, and is asked a quote a channel.
					if (!refusedForSize(error)) throw error;
					return splitByChannel(peer, own, fewest, limit, feeMsat, error);
				}
				quote = current;
				const under = parts.map(() => current);
				const units = this.unitsOf(current, parts);
				this.requireSplittable(under, parts, units);
				if (fitsIn(own, parts, units))
					return this.partsQuoteOf(under, invoice, parts, units);
				if (priced?.id === current.id)
					return this.refuseParts(own, fewest, total, limit, rate, feeMsat);
				// Placed again at the rate of the quote that prices them.
				rate = rateOf(current);
			}
		};
		// The peers in the order of what their channels hold together, the
		// first the one `paymentLimits()` names; the first refusal is said.
		const peers = [...held.keys()].sort((a, b) =>
			held.get(a)! > held.get(b)! ? -1 : held.get(a)! < held.get(b)! ? 1 : 0
		);
		let refusal: unknown;
		for (const peer of peers) {
			if (refused.has(peer)) continue;
			try {
				return await splitOver(peer);
			} catch (error) {
				if (refusal === undefined) refusal = error;
			}
		}
		throw refusal ?? failure;
	}

	/**
	 * Pays `invoice` under the quote `quotePayment` returned, and each part
	 * of a payment in parts that names a quote of its own under that one.
	 * One payment per payment hash runs at a time.
	 * `ERR_BEIGNET_LN_QUOTE_EXPIRED` means a quote is gone and a new one is
	 * needed; nothing was sent.
	 */
	async payInvoice(params: AssetPayOptions): Promise<AssetPaymentResult> {
		if (
			typeof params.maxAssetAmount !== 'bigint' ||
			params.maxAssetAmount <= 0n
		)
			throw new TapError(
				BeignetLightningErrorCode.Invalid,
				'maxAssetAmount must be a positive bigint'
			);
		const key = this.readInvoice(params).invoice.paymentHash.toString('hex');
		const previous = this.paying.get(key);
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.paying.set(key, barrier);
		try {
			if (previous) await previous;
			// Awaited only while a restore runs: otherwise the payment is
			// handed to the engine in the step of this call, as before.
			const restoring = this.graphRestored(
				params.parts?.map((part): Buffer => part.channelId) ?? [
					params.channelId
				]
			);
			if (restoring) await restoring;
			return this.payOnce(params);
		} finally {
			release();
			if (this.paying.get(key) === barrier) this.paying.delete(key);
		}
	}

	private payOnce(params: AssetPayOptions): AssetPaymentResult {
		const node = this.requireNode();
		this.reconcileReservations();
		if (params.parts && params.parts.length > 1)
			return this.payParts(params, params.parts);
		return this.sendOne(node, this.plan(params), params);
	}

	/** The same quote, carrier and admission checks for a payment and the first leg of a swap. */
	private sendOne(
		node: IAssetNode,
		plan: {
			invoice: Pick<
				IInvoice,
				'paymentHash' | 'minFinalCltvExpiry' | 'paymentSecret' | 'metadata'
			>;
			amountMsat: bigint;
			route: IAssetRoute;
			routed: bigint;
			selected: Info;
			direct?: lightning.StoredQuote;
		},
		params: Pick<
			AssetPayOptions,
			'channelId' | 'quoteId' | 'onHandover' | 'onAnswer'
		> & { maxAssetAmount?: bigint },
		toItself = false
	): AssetPaymentResult {
		const stored = this.quotes.get(
			peerKey(plan.selected.peerPubkey),
			params.quoteId
		);
		if (!stored)
			throw new TapError(
				BeignetLightningErrorCode.QuoteExpired,
				'the payment quote is gone: ask for a new one'
			);
		if (isConversionQuote(stored)) fail(CONVERSION_PRICES_NO_PAYMENT);
		if (stored.spent)
			throw new TapError(
				BeignetLightningErrorCode.QuoteExpired,
				'the payment quote was used: ask for a new one'
			);
		if (plan.direct ? plan.direct.id !== stored.id : stored.origin !== 'peer')
			fail('the quote is not the one this invoice is paid under');
		// One HTLC past the peer of a channel of the profile carries the
		// quote's whole, which its primary values at the quote's face: a
		// route found again that carries less pays the primary the rest.
		const fill = fillOf(stored);
		const prepared = this.prepareOutgoing(
			plan.selected,
			stored,
			plan.invoice.paymentHash,
			plan.selected.kind === 'profile' &&
				plan.route.hops.length > 1 &&
				plan.routed < fill
				? fill
				: plan.routed,
			params.maxAssetAmount
		);
		const current = plan.selected;
		/** The HTLC id the records were made for, as it was then. */
		const expected = prepared.payment.expectedHtlcId!;
		// Over a channel of the profile the records are its allocations
		// under the quote its host record names.
		const records = prepared.payment.allocations
			? profileRecords(
					prepared.payment.allocations,
					prepared.payment.hostRecord
				)
			: prepared.payment.customRecords;
		const release = (): void =>
			this.resolveReservation(
				current.peerPubkey,
				current.channelId,
				OFFERED,
				expected,
				plan.invoice.paymentHash,
				records,
				'failed',
				true
			);
		/** True when the engine did not take the HTLC, so the reservation is free. */
		const unadmitted = (): boolean =>
			node.getAuxiliaryChannelInfo(params.channelId)?.nextLocalHtlcId ===
			expected;
		try {
			params.onHandover?.({
				channelId: Buffer.from(current.channelId),
				htlcId: expected,
				assetAmount: prepared.assetAmount
			});
		} catch (error) {
			// Not written down, so not sent.
			release();
			throw error;
		}
		try {
			const payment = sendAssetPayment(node, {
				route: plan.route,
				paymentHash: plan.invoice.paymentHash,
				finalCltvExpiry: plan.invoice.minFinalCltvExpiry ?? 18,
				paymentSecret: plan.invoice.paymentSecret,
				paymentMetadata: plan.invoice.metadata,
				totalMsat: plan.amountMsat,
				assetPayment: prepared.payment,
				...(toItself ? { toItself: true } : {})
			});
			if (
				payment.status === native.node.PaymentStatus.FAILED &&
				(payment.metadata?._auxiliaryAdmissionRejected === 'true' ||
					unadmitted())
			)
				release();
			return {
				payment,
				assetAmount: prepared.assetAmount,
				quoteId: Buffer.from(stored.id, 'hex')
			};
		} catch (error) {
			if (
				refusedUnsent(error) ||
				(error as { auxiliaryAdmissionRejected?: boolean })
					?.auxiliaryAdmissionRejected === true ||
				unadmitted()
			)
				release();
			throw error;
		} finally {
			params.onAnswer?.(!unadmitted());
		}
	}

	/**
	 * Requests a PayInvoice RFQ from `peer` to sell `asset` for `milliSatoshi`
	 * (e.g. for Hop 1 of a swap over `toItself`), storing the peer quote in the
	 * QuoteBook so `sendToItself` can reserve and settle it.
	 */
	async quotePayForAmount(params: {
		peer: Buffer;
		asset: rfq.AssetSpecifier;
		milliSatoshi: bigint;
		quoteLifetimeSeconds?: number;
	}): Promise<{
		quoteId: Buffer;
		rate: rfq.FixedPoint;
		assetAmount: bigint;
		milliSatoshi: bigint;
		expiresAt: bigint;
	}> {
		const client = this.requireClient();
		this.reconcileReservations();
		const lifetime = params.quoteLifetimeSeconds ?? 60;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 3600)
			fail('Invalid quote lifetime');
		if (typeof params.milliSatoshi !== 'bigint' || params.milliSatoshi <= 0n)
			fail('Invalid quote amount');
		const response = await this.ask(
			client,
			params.peer,
			{
				version: 1,
				id: rfq.generateQuoteId(this.random),
				transferType: rfq.TransferType.PayInvoice,
				expiry: this.now() + BigInt(lifetime),
				inAsset: { assetId: Buffer.alloc(32) },
				outAsset: params.asset,
				maxInAsset: params.milliSatoshi,
				minOutAsset: params.milliSatoshi,
				executionPolicy: rfq.ExecutionPolicy.FillOrKill
			},
			CODE_OF_PAY_WORD
		);
		const stored = this.quotes.put(response, 'peer');
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
		const rate = lightning.quoteAssetRate(request, accept);
		const assetAmount = this.outgoingUnits(stored, params.milliSatoshi);
		return {
			quoteId: Buffer.from(stored.id, 'hex'),
			rate,
			assetAmount,
			milliSatoshi: params.milliSatoshi,
			expiresAt: accept.expiry < request.expiry ? accept.expiry : request.expiry
		};
	}

	/**
	 * Sends an outbound asset HTLC on a circular route to this node's own
	 * invoice (`toItself: true`), reserving its quote in the QuoteBook and
	 * releasing the reservation immediately if admission fails before send.
	 */
	sendToItself(params: {
		channelId: Buffer;
		quoteId: Buffer;
		route: IAssetRoute;
		paymentHash: Buffer;
		finalCltvExpiry: number;
		paymentSecret?: Buffer;
		totalMsat: bigint;
		maxAssetAmount?: bigint;
	}): AssetPaymentResult {
		const node = this.requireNode();
		this.reconcileReservations();
		const selected = this.paymentInfo(params.channelId);
		if (selected) this.requireReadable(selected);
		if (!selected || selected.state !== native.channel.ChannelState.NORMAL)
			return refuse(
				BeignetLightningErrorCode.UnknownChannel,
				'no open asset channel with this ID'
			);
		const { route, paymentHash, finalCltvExpiry, paymentSecret, totalMsat } =
			params;
		if (
			route.hops.length !== 2 ||
			route.hops[0].pubkey.toString('hex') !== selected.peerPubkey ||
			route.hops[1].pubkey.toString('hex') !== node.getNodeId()
		)
			fail('a swap pays this node through the peer of the selected channel');
		return this.sendOne(
			node,
			{
				selected,
				route,
				invoice: {
					paymentHash,
					minFinalCltvExpiry: finalCltvExpiry,
					paymentSecret
				},
				amountMsat: totalMsat,
				routed: route.hops[0].amountToForwardMsat
			},
			params,
			true
		);
	}

	/**
	 * Sends a payment in parts under the quotes its parts were planned
	 * under: each part under its own, or under the payment's when it names
	 * none. Everything is checked before the first part is sent: each quote,
	 * held, unspent, unexpired and of the peer of every channel its parts
	 * use; each part's route again, within its share of the fee limit; what
	 * the routes of each quote's parts carry together against that quote;
	 * the units of all the parts against `maxAssetAmount`; and each
	 * channel's units, slots and carriers. Then each part in turn, in one
	 * synchronous step: its channel read again, its units reserved under its
	 * quote on the HTLC id it is to take, the part written down
	 * (`onHandover` for the first, `onPart` for each later one) and sent,
	 * declaring the payment's total. A part is never sent again. A part
	 * refused stops the sending, with its reservation let go of; one whose
	 * call threw after its HTLC entered the channel stays, with its
	 * reservation, and stops the sending too. Either way the parts already
	 * out fail by the payee's timeout. The first part's refusal throws as
	 * one HTLC's does; a later one's resolves with `stopped`.
	 */
	private payParts(
		params: AssetPayOptions,
		parts: readonly AssetPaymentPart[]
	): AssetPaymentResult {
		const node = this.requireNode();
		const {
			invoice,
			amountMsat: total,
			fee: feeLimit,
			destination
		} = this.readInvoice(params);
		const paymentHash = invoice.paymentHash;
		const hash = paymentHash.toString('hex');
		if (!offersBasicMpp(invoice) || !invoice.paymentSecret?.length)
			fail('the invoice offers no payment in parts');
		if (sumOf(parts.map((part) => part.valueMsat)) !== total)
			fail('the parts do not come to the amount of the payment');
		const first = this.paymentInfo(parts[0].channelId);
		/** Each quote of the parts, by its ID, checked once. */
		const held = new Map<string, lightning.StoredQuote>();
		/** The quote of each part: its own, or the payment's. */
		const quotes = parts.map((part) => {
			const id = part.quoteId ?? params.quoteId;
			const known = held.get(id.toString('hex'));
			if (known) return known;
			const stored = first
				? this.quotes.get(peerKey(first.peerPubkey), id)
				: undefined;
			if (!stored)
				throw new TapError(
					BeignetLightningErrorCode.QuoteExpired,
					'the payment quote is gone: ask for a new one'
				);
			if (isConversionQuote(stored)) fail(CONVERSION_PRICES_NO_PAYMENT);
			if (stored.spent)
				throw new TapError(
					BeignetLightningErrorCode.QuoteExpired,
					'the payment quote was used: ask for a new one'
				);
			if (stored.origin !== 'peer')
				fail('the quote is not the one this invoice is paid under');
			const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
			if (accept.expiry <= this.now())
				throw new TapError(
					BeignetLightningErrorCode.QuoteExpired,
					'the payment quote has expired: ask for a new one'
				);
			held.set(id.toString('hex'), stored);
			return stored;
		});
		const specifierOf = (stored: lightning.StoredQuote): rfq.AssetSpecifier =>
			lightning.quoteAssetSpecifier(
				rfq.decodeRequest(Buffer.from(stored.request, 'hex'))
			);
		const asset = (stored: lightning.StoredQuote): string => {
			const specifier = specifierOf(stored);
			return specifier.assetId
				? 'asset ' + specifier.assetId.toString('hex')
				: 'group ' + specifier.groupKey!.toString('hex');
		};
		if (quotes.some((stored) => asset(stored) !== asset(quotes[0])))
			fail('the quotes of the parts are not for one asset');
		const cltv = (invoice.minFinalCltvExpiry ?? 18) + FINAL_CLTV_PADDING;
		const planned = parts.map((part, index) => {
			const stored = quotes[index];
			const info = this.paymentInfo(part.channelId);
			if (info) this.requireReadable(info);
			if (
				!info ||
				info.state !== native.channel.ChannelState.NORMAL ||
				info.peerPubkey !== stored.peer ||
				!this.matches(info, specifierOf(stored))
			) {
				this.refuseOldFormat(specifierOf(stored), (each) =>
					each.channelId.equals(part.channelId)
				);
				return refuse(
					BeignetLightningErrorCode.UnknownChannel,
					"a channel of the payment is no longer an open asset channel of the quote's peer for the asset"
				);
			}
			const share = (feeLimit * part.valueMsat) / total;
			const route = this.routeOver(
				info,
				destination,
				part.valueMsat,
				part.valueMsat + share,
				cltv,
				invoice.routingHints
			);
			if (!route || !route.hops.length || route.totalFeeMsat > share)
				return noRoute(
					'No asset payment route within the fee limit for a part of the payment'
				);
			return {
				info,
				valueMsat: part.valueMsat,
				route,
				routed: route.hops[0].amountToForwardMsat
			};
		});
		for (const stored of held.values()) {
			const fill = fillOf(stored);
			const carried = sumOf(
				planned
					.filter((_, index) => quotes[index] === stored)
					.map((part) => part.routed)
			);
			if (carried > fill)
				fail(
					`the routes of the parts now carry ${carried} msat, more than the ${fill} msat the quote covers: ask for a new quote`
				);
		}
		const units = this.unitsUnder(quotes, planned);
		const wanted = sumOf(units);
		if (wanted > params.maxAssetAmount)
			refuse(
				BeignetLightningErrorCode.PriceBound,
				`the payment takes ${wanted} asset units, above the limit of ${params.maxAssetAmount}`
			);
		const channels = new Map<
			string,
			{ info: Info; parts: number; units: bigint }
		>();
		planned.forEach((part, index) => {
			const key = part.info.channelId.toString('hex');
			const entry = channels.get(key) ?? {
				info: part.info,
				parts: 0,
				units: 0n
			};
			entry.parts += 1;
			entry.units += units[index];
			channels.set(key, entry);
		});
		for (const { info, parts: count, units: needed } of channels.values()) {
			if (needed > this.freeUnits(info))
				refuse(
					BeignetLightningErrorCode.InsufficientOutbound,
					'a channel of the payment holds fewer asset units than its parts take'
				);
			if (count > this.freeSlots(info))
				refuse(
					BeignetLightningErrorCode.InsufficientOutbound,
					`a channel of the payment takes fewer than the ${count} HTLCs its parts need now`
				);
			const side = this.requireCarrier(info);
			if (count > this.carriersOf(info))
				throw new TapError(
					BeignetLightningErrorCode.CarrierUnfunded,
					`this side of a channel of the payment has too little bitcoin to carry its ${count} parts, each with a carrier of ${
						side.carrierMsat / 1000n
					} sat`,
					{
						details: {
							channelId: info.channelId.toString('hex'),
							carrierSatoshis: side.carrierMsat / 1000n,
							...(side.spendableMsat === undefined
								? {}
								: { spendableSatoshis: side.spendableMsat / 1000n })
						}
					}
				);
		}
		const peer = peerKey(quotes[0].peer);
		const settle = (step: () => void): void => {
			try {
				step();
			} catch (error) {
				this.options.onError?.(error);
			}
		};
		let payment: IPaymentInfo | undefined;
		let assetAmount = 0n;
		let sent = 0;
		let stopped: unknown;
		for (let index = 0; index < planned.length; index++) {
			const part = planned[index];
			const info = this.paymentInfo(part.info.channelId);
			if (!info) {
				const gone = new TapError(
					BeignetLightningErrorCode.UnknownChannel,
					'a channel of the payment is gone'
				);
				if (index === 0) throw gone;
				stopped = gone;
				break;
			}
			/** The HTLC id the part's records are made for, as it is now. */
			const expected = info.nextLocalHtlcId;
			const identity = circuit(info.channelId, OFFERED, expected);
			/** The quote the part goes under, which its records name. */
			const quoteId = Buffer.from(quotes[index].id, 'hex');
			const built = this.assetHtlc(info, units[index], quoteId);
			const handed: AssetPaymentCircuit = {
				channelId: Buffer.from(info.channelId),
				htlcId: expected,
				assetAmount: units[index],
				part: {
					index,
					planned: planned.length,
					valueMsat: part.valueMsat,
					feeMsat: part.route.totalFeeMsat
				}
			};
			try {
				this.quotes.reserve(peer, quoteId, {
					circuit: identity,
					paymentHash: hash,
					assetAmount: units[index].toString(),
					milliSatoshi: part.routed.toString()
				});
			} catch (error) {
				if (index === 0) throw error;
				stopped = error;
				break;
			}
			const release = (): void =>
				settle(() =>
					this.quotes.releaseUnadmitted(peer, quoteId, identity, hash)
				);
			try {
				if (index === 0) params.onHandover?.(handed);
				else params.onPart?.(handed);
			} catch (error) {
				// Not written down, so not sent.
				release();
				if (index === 0) throw error;
				stopped = error;
				break;
			}
			const unadmitted = (): boolean =>
				node.getAuxiliaryChannelInfo(info.channelId)?.nextLocalHtlcId ===
				expected;
			let refused: unknown;
			try {
				const answer = sendAssetPayment(node, {
					route: part.route,
					paymentHash,
					finalCltvExpiry: invoice.minFinalCltvExpiry ?? 18,
					paymentSecret: invoice.paymentSecret,
					totalMsat: total,
					assetPayment: {
						expectedHtlcId: expected,
						channelId: info.channelId,
						wireAmountMsat: built.wireAmountMsat,
						customRecords: built.customRecords,
						...(built.allocations
							? { allocations: built.allocations, hostRecord: built.hostRecord }
							: {})
					}
				});
				if (
					answer.status === native.node.PaymentStatus.FAILED &&
					(answer.metadata?._auxiliaryAdmissionRejected === 'true' ||
						unadmitted())
				)
					refused = new TapError(
						BeignetLightningErrorCode.HtlcNotAdmitted,
						`the channel did not take the HTLC, and nothing of it was sent: ${
							answer.failureReason ?? 'refused'
						}`,
						{
							details: {
								channelId: info.channelId.toString('hex'),
								reason: answer.failureReason ?? 'refused'
							}
						}
					);
				else {
					payment = answer;
					sent += 1;
					assetAmount += units[index];
				}
			} catch (error) {
				if (
					refusedUnsent(error) ||
					(error as { auxiliaryAdmissionRejected?: boolean })
						?.auxiliaryAdmissionRejected === true ||
					unadmitted()
				)
					refused = error;
				else {
					// The HTLC entered its channel: the part stays, with its
					// reservation, and nothing more is sent.
					if (index === 0) throw error;
					if (
						(error as { code?: unknown })?.code ===
						BeignetLightningErrorCode.RecordsUnconfirmed
					)
						settle(() => params.onPartUnconfirmed?.(handed));
					sent += 1;
					assetAmount += units[index];
					stopped = error;
					break;
				}
			} finally {
				if (index === 0) params.onAnswer?.(!unadmitted());
			}
			if (refused !== undefined) {
				release();
				if (index === 0) throw refused;
				settle(() => params.onPartRefused?.(handed));
				stopped = refused;
				break;
			}
		}
		return {
			payment: payment!,
			assetAmount,
			quoteId: Buffer.from(params.quoteId),
			sent,
			...(stopped === undefined ? {} : { stopped })
		};
	}

	close(): void {
		if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
		this.maintenanceTimer = undefined;
		this.server?.close();
		this.client?.close();
		this.transport?.close();
		this.node = undefined;
	}
}

/**
 * The price policy of a wallet that pays and is paid and exchanges nothing:
 * it answers a peer's request to be paid in an asset over a channel the two
 * share, at the nominal rate of one unit for one satoshi, and refuses every
 * other request. The rate only gives an invoice its face value. Nobody
 * converts at it, since the wallet forwards no payments.
 */
/**
 * How long a quote lives that this wallet gave because a peer asked: an
 * hour, the life of an invoice of this entry. The peer's invoice cannot
 * outlive the quote it names, and a peer holds few of them at a time
 * (`lightning.MAX_ISSUED_QUOTES_PER_PEER`).
 */
export const PEER_QUOTE_LIFETIME_SECONDS = 3600;

export const userNodePrice =
	(
		payments: Pick<AssetPayments, 'selectChannel'>,
		options: { now?: () => bigint; lifetimeSeconds?: number } = {}
	): lightning.RfqServerOptions['price'] =>
	(peer, request) => {
		if (request.transferType !== rfq.TransferType.ReceivePayment)
			throw new TapError(
				lightning.LightningErrorCode.InvalidState,
				'this wallet sells no assets for Bitcoin'
			);
		// Throws unless a usable channel with the peer carries the asset.
		const channel = payments.selectChannel(
			peer,
			lightning.quoteAssetSpecifier(request)
		);
		if (request.maxInAsset > channel.localAssetBalance)
			throw new TapError(
				lightning.LightningErrorCode.InvalidAmount,
				'the channel holds fewer units than the peer asks to be paid'
			);
		const now = (
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)))
		)();
		const limit =
			now + BigInt(options.lifetimeSeconds ?? PEER_QUOTE_LIFETIME_SECONDS);
		return {
			assetRate: NOMINAL_ASSET_RATE,
			expiry: request.expiry < limit ? request.expiry : limit
		};
	};

/**
 * What an asset is called and how its amounts are shown: the genesis its ID
 * commits to, and the metadata that genesis commits to. What
 * `freighter.lookupAsset` answers is one.
 */
export interface AssetDescription {
	genesis: taprootAsset.Genesis;
	/** Left out for an asset without metadata, or when it is not known. */
	meta?: proof.MetaReveal;
}

/** What a primary quotes one asset at, and how much of it its live quotes may commit it to. */
export interface PrimaryAssetPrice {
	/** The asset, by its ID or its group key, as a request names it. */
	asset: rfq.AssetSpecifier;
	/**
	 * What `service.peerAssetOffer` tells a wallet about the asset, which its
	 * ID must commit to. Left out, the primary reads the proofs its own
	 * wallet holds and keeps what it finds while the asset is offered. After
	 * a read that found nothing, or failed, the next ask reads them again, at
	 * most once a minute for each asset.
	 */
	description?: AssetDescription;
	/**
	 * The mid in asset units per BTC, read at each quote and each time a
	 * wallet asks for the offer. Both rates are given at its scale, so give
	 * it at a scale fine enough for the amounts. A throw refuses the request,
	 * and leaves the price out of the offer.
	 */
	rate: () => rfq.FixedPoint;
	/** What each side is off the mid, in millionths: the bid below it, the ask above. */
	spreadPpm: number;
	/**
	 * The most units the node's live quotes to be paid in the asset
	 * (`ReceivePayment`: bitcoin in, units out) may commit it to pay out.
	 */
	maxUnitsOut: bigint;
	/**
	 * The most units the node's live quotes to pay with the asset
	 * (`PayInvoice`: units in, bitcoin out) may commit it to take in.
	 */
	maxUnitsIn: bigint;
	/**
	 * What `maxUnitsOut` and `maxUnitsIn` are as a UTC day begins, for an
	 * application that lowers them by what the day traded. A wallet that asks
	 * for more than is left, and no more than this, is told that the next day
	 * has room for it.
	 */
	startOfDay?: { out: bigint; in: bigint };
	/** Seconds a quote lives, at most and by default 3600, and one for a conversion 600 at most. A request's own expiry stands when it is sooner. */
	lifetimeSeconds?: number;
	/**
	 * The units of its own the node brings to a wallet's conversion to the
	 * asset beside those it sells, so that the wallet can be paid right after
	 * it; left out, none. For one channel at most `maxUnits`, and as many as
	 * the wallet asks for. The channel then holds no more than the units its
	 * whole capacity buys at the quote's rate and `sharePpm` millionths of
	 * those, nor more than `maxUnitsIn` as a day begins, under which it
	 * converts back: a wallet that buys few units can be brought more than that
	 * share. They are the rest of one coin where one fits, so that the same
	 * coin comes back; none on a channel too small for units on both sides.
	 * They stay the node's, so they count toward no `maxUnitsOut`.
	 */
	conversionRoom?: { sharePpm: number; maxUnits: bigint };
}

/**
 * The terms a node forwards at, as BOLT 7's channel_update sizes them: a
 * base fee and a proportional fee (u32 each), and a CLTV delta (u16).
 */
export interface AssetForwardingTerms {
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}

/** The units that a wallet's conversion to an asset would take. */
export interface PrimarySale {
	/** The channel's ID, hex. */
	channelId: string;
	/** Of the asset, hex. */
	assetId: string;
	units: bigint;
}

/** How a primary prices: the assets it converts, each with its own terms. */
export interface PrimaryPricePolicy {
	assets: readonly PrimaryAssetPrice[];
	now?: () => bigint;
	/**
	 * Whether a wallet, by its node ID, is one that this node sells units to.
	 * Asked for each quote of a conversion to an asset. Left out, all are.
	 */
	sellsTo?: (peer: Buffer) => boolean;
	/**
	 * Whether this node makes one more sale by a conversion, asked before it is
	 * quoted: as long as the quote `quoteId` lives, a start may take the units.
	 * `beside` are the sales that are being quoted at this moment, which
	 * `service.quotes()` does not have yet. A throw refuses it for the want of
	 * a price. Left out, it makes every one that the bounds of its asset leave
	 * room for.
	 */
	sells?: (
		sale: PrimarySale & { quoteId: string },
		beside: readonly PrimarySale[]
	) => boolean;
	/**
	 * Answers a wallet that asks for a channel to hold an asset in, and opens
	 * it. A throw answers nothing. Left out, no such ask is answered.
	 */
	hold?: (
		peer: Buffer,
		ask: AssetHoldAsk
	) => AssetHoldAnswer | Promise<AssetHoldAnswer>;
	/**
	 * The node's default forwarding terms, its `forwarding` config, at
	 * which every channel of the private splice profile forwards. Stated to
	 * its wallets on the terms page of its discovery message, for the hints
	 * of their asset invoices over those channels; left out, they name
	 * lnd's defaults. Read once at start.
	 */
	forwardingTerms?: AssetForwardingTerms;
}

/** The longest a quote of a primary lives: an hour, as a user wallet's. */
export const PRIMARY_QUOTE_MAX_LIFETIME_SECONDS = 3600;

const PPM = 1_000_000n;
const smaller = (a: bigint, b: bigint): bigint => (a < b ? a : b);
/**
 * The engine's listing state of an open asset channel of the splice
 * profile. A string, compared with the state widened: ChannelState has
 * this member from Beignet 0.46.3 only.
 */
const CHANNEL_READY = 'CHANNEL_READY';
/**
 * Whether a conversion quote's listing row is open, by its kind. A plain
 * final channel is NORMAL once its updates run. An asset channel of the
 * splice profile (an asset opening, or a converted era with an asset
 * record) has no direct update status, so the engine lists it
 * CHANNEL_READY at most, never NORMAL. An overlay asset channel lists
 * NORMAL, and its quote is then refused for its ledger, as before. Every
 * other state, of either kind, is not open.
 */
const conversionRowOpen = (row: ConversionChannelInfo): boolean =>
	row.state === native.channel.ChannelState.NORMAL ||
	(row.auxiliary === true && String(row.state) === CHANNEL_READY);
const ceilDiv = (dividend: bigint, divisor: bigint): bigint =>
	(dividend + divisor - 1n) / divisor;
/** Whether two specifiers name one asset in the same way. */
const sameAsset = (
	one: rfq.AssetSpecifier,
	other: rfq.AssetSpecifier
): boolean =>
	one.assetId !== undefined
		? other.assetId?.equals(one.assetId) === true
		: other.groupKey?.equals(one.groupKey) === true;

/** Whether `assetId` commits to `description`: a wallet drops one it does not. */
const describes = (
	description: AssetDescription,
	assetId: Buffer | undefined
): boolean => {
	try {
		const { genesis, meta } = description;
		return (
			taprootAsset.genesisId(genesis).equals(assetId!) &&
			(meta === undefined || proof.metaHash(meta).equals(genesis.metaHash))
		);
	} catch {
		return false;
	}
};

const checkPrimaryPolicy = (policy: PrimaryPricePolicy): void => {
	const bad = (message: string): never =>
		refuse(BeignetLightningErrorCode.Invalid, message);
	const terms = policy?.forwardingTerms;
	const whole = (value: unknown, least: number, most: number): boolean =>
		Number.isSafeInteger(value) &&
		(value as number) >= least &&
		(value as number) <= most;
	if (
		terms !== undefined &&
		!(
			whole(terms?.feeBaseMsat, 0, 0xffff_ffff) &&
			whole(terms?.feeProportionalMillionths, 0, 0xffff_ffff) &&
			whole(terms?.cltvExpiryDelta, 1, 0xffff)
		)
	)
		bad(
			'forwardingTerms must give whole fees from 0 to 4,294,967,295 and a CLTV delta from 1 to 65,535'
		);
	const assets = policy?.assets;
	if (!Array.isArray(assets))
		bad('a primary price policy requires an array of assets');
	const seen = new Set<string>();
	assets.forEach((entry, index) => {
		const asset = entry?.asset;
		if (
			!asset ||
			(asset.assetId === undefined) === (asset.groupKey === undefined) ||
			(asset.assetId !== undefined &&
				(!Buffer.isBuffer(asset.assetId) || asset.assetId.length !== 32)) ||
			(asset.groupKey !== undefined &&
				(!Buffer.isBuffer(asset.groupKey) || asset.groupKey.length !== 33))
		)
			bad(
				`asset ${index} is neither an asset ID of 32 bytes nor a group key of 33`
			);
		if (
			entry.description !== undefined &&
			!describes(entry.description, asset.assetId)
		)
			bad(
				`the description of asset ${index} is not one its asset ID commits to`
			);
		if (typeof entry.rate !== 'function') bad(`asset ${index} has no rate`);
		if (
			!Number.isSafeInteger(entry.spreadPpm) ||
			entry.spreadPpm < 0 ||
			entry.spreadPpm >= 1_000_000
		)
			bad(
				`the spread of asset ${index} is not a whole number of millionths below a million`
			);
		for (const bound of [entry.maxUnitsOut, entry.maxUnitsIn])
			if (typeof bound !== 'bigint' || bound < 0n)
				bad(`the bounds of asset ${index} are not units`);
		const lifetime =
			entry.lifetimeSeconds ?? PRIMARY_QUOTE_MAX_LIFETIME_SECONDS;
		if (
			!Number.isSafeInteger(lifetime) ||
			lifetime < 1 ||
			lifetime > PRIMARY_QUOTE_MAX_LIFETIME_SECONDS
		)
			bad(`the lifetime of asset ${index} is not from 1 to 3600 seconds`);
		const room = entry.conversionRoom;
		if (
			room !== undefined &&
			!(
				whole(room?.sharePpm, 0, 1_000_000) &&
				typeof room.maxUnits === 'bigint' &&
				room.maxUnits >= 0n
			)
		)
			bad(
				`the conversion room of asset ${index} is not a share from 0 to 1,000,000 millionths and a cap in units`
			);
		// The lengths distinguish an asset ID from a group key.
		const key = (asset.assetId ?? asset.groupKey!).toString('hex');
		if (seen.has(key)) bad(`asset ${index} is priced twice`);
		seen.add(key);
	});
};

/**
 * What `entry` prices at now, before a payment's size moves it: the bid,
 * the mid less the spread, rounded down, and the ask, the mid and the
 * spread, rounded up. Throws when its mid throws or is not a positive rate.
 */
export const primaryRates = (
	entry: PrimaryAssetPrice
): { bid: rfq.FixedPoint; ask: rfq.FixedPoint } => {
	const mid = entry.rate();
	rfq.requirePositiveRate(mid);
	const { coefficient, scale } = mid;
	const spread = BigInt(entry.spreadPpm);
	return {
		bid: { coefficient: (coefficient * (PPM - spread)) / PPM, scale },
		ask: { coefficient: ceilDiv(coefficient * (PPM + spread), PPM), scale }
	};
};

/** Keeps discovery, forwards and new quotes on the same validated asset list. */
export const livePrimaryPolicy = (
	configured: PrimaryPricePolicy,
	now?: () => bigint,
	onError?: (error: unknown) => void
): PrimaryPricePolicy => {
	// primaryNodePrice checks this initial list before the service starts.
	let previous = configured.assets;
	let offered = previous;
	// Copied once, at start: the node's forwarding config is fixed for its
	// life, so a later change to the application's object reaches no page.
	const terms = configured.forwardingTerms;
	return {
		now: configured.now ?? now,
		sellsTo: (peer) => configured.sellsTo?.(peer) ?? true,
		sells: (...sale) => configured.sells?.(...sale) ?? true,
		hold: configured.hold?.bind(configured),
		...(terms === undefined
			? {}
			: {
					forwardingTerms: Object.freeze({
						feeBaseMsat: terms?.feeBaseMsat,
						feeProportionalMillionths: terms?.feeProportionalMillionths,
						cltvExpiryDelta: terms?.cltvExpiryDelta
					} as AssetForwardingTerms)
				}),
		get assets(): readonly PrimaryAssetPrice[] {
			const assets = configured.assets;
			if (assets !== previous) {
				previous = assets;
				try {
					checkPrimaryPolicy({ assets });
					offered = assets;
				} catch (error) {
					offered = [];
					onError?.(error);
				}
			}
			return offered;
		}
	};
};

/** The most that a channel may hold with units of this node's own, however many a conversion of it sells. `fill` is what its whole capacity buys. */
const channelMostOf = (entry: PrimaryAssetPrice, fill: bigint): bigint =>
	smaller(
		// A quote back to bitcoin counts every unit in the channel.
		entry.startOfDay?.in ?? entry.maxUnitsIn,
		fill + (fill * BigInt(entry.conversionRoom?.sharePpm ?? 0)) / PPM
	);
/**
 * From how many units to how many a conversion of a channel to an asset takes
 * from this node in all, as `conversionAmount` has it: the `sale`, and beside
 * it the node's own, up to the `asked`.
 */
export const conversionRange = (
	entry: PrimaryAssetPrice,
	fill: bigint,
	sale: bigint,
	asked: bigint
): { sale: bigint; least: bigint; most: bigint } => {
	const room = entry.conversionRoom;
	const most =
		asked && room?.sharePpm
			? [sale + room.maxUnits, sale + asked].reduce(
					smaller,
					channelMostOf(entry, fill)
				)
			: sale;
	const top = most < sale ? sale : most;
	return { sale, least: smaller(sale + fill / 4n, top), most: top };
};

/** A quote priced here that the book does not hold yet. */
interface PricedQuote {
	peer: string;
	scid: bigint;
	asset: rfq.AssetSpecifier;
	/** `ReceivePayment`: units out. Else `PayInvoice`: units in. */
	buy: boolean;
	units: bigint;
	expiry: bigint;
	/** A conversion quote's channel: no payment of its peer counts it. */
	conversion?: string;
	/** A conversion quote's to an asset: what the start would sell by it now. */
	sale?: PrimarySale;
	/** A conversion quote's to an asset: the coins of units it counts on. */
	coins?: readonly string[];
}

/** How often a quote looks for coins of units before it gives up, where sends keep taking them. */
const QUOTE_LOOKS = 3;

/**
 * The units a quote this node gave commits it to at `now`: its full fill
 * while it is unexpired and unspent, or while it holds a reservation still
 * reserved, and none after that. `over` says of a quote that a conversion
 * began under it was given up.
 */
export const quotedUnits = (
	quote: lightning.StoredQuote,
	now: bigint,
	over: (peer: string, quoteId: string) => boolean
): bigint => {
	const terms = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
	// A conversion quote a start used is spent, and still commits the
	// node until it expires, as before its spend (#251), or until that
	// conversion is given up.
	if (
		(accept.expiry <= now ||
			(quote.spent &&
				(!isConversionRequest(terms) || over(quote.peer, quote.id)))) &&
		!quote.reservations.some((r) => r.state === 'reserved')
	)
		return 0n;
	const fill = accept.maxInAsset || terms.maxInAsset;
	if (terms.transferType === rfq.TransferType.ReceivePayment) return fill;
	let units = 0n;
	try {
		units = lightning.quotePaymentUnits(terms, accept, fill);
	} catch {
		// A fill that comes to no unit commits the node to none.
	}
	// The parts of a payment in parts each bring up to a unit more than
	// they come to: their units, where those pass.
	const parts = quote.reservations
		.filter((reservation) => reservation.state !== 'failed')
		.reduce((sum, reservation) => sum + BigInt(reservation.assetAmount), 0n);
	return parts > units ? parts : units;
};

/**
 * The terms a start of the quote `price` makes would build now, over the
 * listing row; undefined where they do not build, which the asking wallet
 * finds by the same rule.
 */
const quotedTerms = (
	row: ConversionChannelInfo,
	peer: string,
	request: rfq.QuoteRequest,
	price: lightning.AssetQuotePrice,
	ledger: ConversionLedger | undefined
): IAssetConversionTerms | undefined => {
	const [inAssetRate, outAssetRate] =
		request.transferType === rfq.TransferType.ReceivePayment
			? [price.assetRate, rfq.BTC_RATE]
			: [rfq.BTC_RATE, price.assetRate];
	const { expiry, maxInAsset, unknownOddTypes } = price;
	const accept = rfq.encodeAccept({
		version: request.version,
		id: request.id,
		signature: Buffer.alloc(64),
		expiry,
		maxInAsset,
		inAssetRate,
		outAssetRate,
		unknownOddTypes
	});
	try {
		return listingTerms(
			row,
			{
				version: 1,
				peer,
				id: request.id.toString('hex'),
				origin: 'local',
				request: rfq.encodeRequest(request).toString('hex'),
				accept: accept.toString('hex'),
				createdAt: '0',
				reservations: []
			},
			ledger
		);
	} catch {
		return undefined;
	}
};

/**
 * The price policy of a primary: a node that converts between bitcoin and
 * an asset for the wallets behind it, at a rate the application supplies.
 * It answers both requests of a peer that shares an asset channel with it.
 *
 * - **To be paid** (`ReceivePayment`: the node pays the peer U units for
 *   bitcoin that comes in) at the bid, the mid less the spread, rounded
 *   down. The rate is lowered further so that the invoice's face also
 *   covers the carrier the node pays with the units: the largest of the
 *   peer's usable asset channels, since any may carry the forward. A
 *   request is refused when the wallet asking would refuse the rate (one
 *   unit, for instance), when no channel with the peer holds U on this
 *   side, when the peer's live quotes and U pass what those channels hold,
 *   and when all live quotes of the asset and U pass `maxUnitsOut`. The
 *   reject says each in a word (`PAYMENT_REJECT_WORDS`).
 * - **To pay** (`PayInvoice`: the peer pays R millisatoshis through the
 *   node with units) at the ask, the mid and the spread, rounded up. The
 *   payer sends the units R comes to at the rate, rounded down, and the
 *   forward is valued at R, so the rate is raised until those units are
 *   worth R at the ask. The incoming carrier is the node's to keep. The
 *   payer may send the payment in parts, over several of its channels with
 *   the node, each part with the fewest units worth what it forwards at the
 *   ask: the node takes each part at what its units are worth, up to R in
 *   all. A request is refused when the peer's channels hold fewer than
 *   those units on its side together, and when all live quotes of the
 *   asset and those units pass `maxUnitsIn`; the reject says these in a word
 *   too. The node's bitcoin is the engine's to refuse at the add.
 *
 * A quote counts its full fill while it is unexpired and unspent, or while
 * it holds a reservation still reserved, and a quote to pay its parts'
 * units where they pass what its fill comes to: counted from the book, and from
 * the quotes priced here that the book does not hold yet, since the rfq
 * server stores a quote only once its price is answered. It does so before
 * the loop turns, or refuses the quote for good. A request whose
 * quote ID gives a short channel id that another quote already has is
 * refused, so that no peer can make a wallet's alias ambiguous.
 */
export const primaryNodePrice = (
	payments: Pick<AssetPayments, 'listChannels' | 'matches' | 'quotes'> &
		Partial<Pick<AssetPayments, 'paymentChannels'>>,
	policy: PrimaryPricePolicy,
	conversions?: DualConversionHost
): lightning.RfqServerOptions['price'] => {
	checkPrimaryPolicy(policy);
	/** Refuses, and the reject says why in `word`. */
	const told = (
		word: RejectWord,
		code: BeignetLightningErrorCode,
		text: string
	): never => {
		throw rejecting(word, new TapError(code, text));
	};
	const clock =
		policy.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
	/** By peer and quote ID: dropped once the book holds one, or has refused it. */
	const priced = new Map<string, PricedQuote>();
	const answered = (key: string): void => {
		const quoted = priced.get(key);
		setImmediate(() => {
			if (priced.get(key) === quoted) priced.delete(key);
		});
	};
	/** The book as it is now, the priced quotes it holds or whose time is over dropped. */
	const current = (now: bigint): lightning.StoredQuote[] => {
		const book = payments.quotes.list();
		const held = new Set(book.map((quote) => `${quote.peer}:${quote.id}`));
		for (const [key, quote] of priced)
			if (held.has(key) || quote.expiry <= now) priced.delete(key);
		return book;
	};
	/** The request's short channel id, refused when another quote has it. */
	const ownAlias = (
		book: readonly lightning.StoredQuote[],
		request: rfq.QuoteRequest
	): bigint => {
		const scid = rfq.quoteIdToScid(request.id);
		if (
			book.some(
				(quote) => rfq.quoteIdToScid(Buffer.from(quote.id, 'hex')) === scid
			) ||
			[...priced.values()].some((quote) => quote.scid === scid)
		)
			throw new TapError(
				lightning.LightningErrorCode.QuoteConflict,
				'the short channel id of this quote ID is already that of another quote'
			);
		return scid;
	};
	/**
	 * The group of a conversion quote's asset ID, hex: as the wallet's
	 * records carried it at their last read, else, to bitcoin, as its
	 * channel's ledger names it. Null for none, undefined when unknown.
	 */
	const conversionGroup = (
		assetId: Buffer,
		terms: rfq.QuoteRequest
	): string | null | undefined => {
		const known = conversions?.knownGroup(assetId.toString('hex'));
		if (known !== undefined) return known;
		if (!conversions || terms.transferType !== rfq.TransferType.PayInvoice)
			return undefined;
		try {
			const view = conversions.conversionLedger(
				conversionMarkerOf(terms).channelId
			).view;
			if (view && !view.unreadable)
				return view.groupKey ? view.groupKey.toString('hex') : null;
		} catch {
			// Unknown: counted, as below.
		}
		return undefined;
	};
	/**
	 * Whether a quote of the book counts against `entry`. A conversion
	 * quote names an asset ID: an entry for its group counts it unless the
	 * ID has an entry of its own, and so does any group entry while its
	 * group is unknown, so that no bound is passed unseen.
	 */
	const countsFor = (
		entry: PrimaryAssetPrice,
		terms: rfq.QuoteRequest
	): boolean => {
		const asset = lightning.quoteAssetSpecifier(terms);
		if (sameAsset(entry.asset, asset)) return true;
		const id = asset.assetId;
		const group = entry.asset.groupKey;
		if (!isConversionRequest(terms) || !id || !group) return false;
		if (policy.assets.some((other) => other.asset.assetId?.equals(id)))
			return false;
		const of = conversionGroup(id, terms);
		return of === undefined || of === group.toString('hex');
	};
	/**
	 * What live quotes of `entry`'s asset and side commit the node to, in
	 * units. With `onlyPeer`, that peer's payment quotes only: what its
	 * channels hold for payments, which no conversion quote draws on.
	 */
	const committed = (
		book: readonly lightning.StoredQuote[],
		now: bigint,
		entry: PrimaryAssetPrice,
		buy: boolean,
		onlyPeer?: string
	): bigint => {
		let total = 0n;
		for (const quote of book) {
			if (quote.origin !== 'local' || (onlyPeer && quote.peer !== onlyPeer))
				continue;
			const terms = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
			if (
				(terms.transferType === rfq.TransferType.ReceivePayment) !== buy ||
				(onlyPeer && isConversionRequest(terms)) ||
				!countsFor(entry, terms)
			)
				continue;
			total += quotedUnits(
				quote,
				now,
				(peer, id) => !!conversions?.quoteOver(peer, id)
			);
		}
		for (const quote of priced.values())
			if (
				quote.buy === buy &&
				sameAsset(quote.asset, entry.asset) &&
				(!onlyPeer || (quote.peer === onlyPeer && !quote.conversion))
			)
				total += quote.units;
		return total;
	};
	/**
	 * Refuses units that pass the entry's limit beside those of the live
	 * quotes. The word says what helps: nothing now, another amount or
	 * channel, the next day, or the end of those quotes.
	 */
	const requireLimit = (
		book: readonly lightning.StoredQuote[],
		now: bigint,
		entry: PrimaryAssetPrice,
		buy: boolean,
		units: bigint
	): void => {
		const limit = buy ? entry.maxUnitsOut : entry.maxUnitsIn;
		if (committed(book, now, entry, buy) + units <= limit) return;
		const most = entry.startOfDay?.[buy ? 'out' : 'in'] ?? limit;
		throw rejecting(
			most === 0n
				? 'no-price'
				: units > most
					? 'primary-short'
					: units > limit
						? 'daily-limit'
						: 'live-quote',
			new TapError(
				BeignetLightningErrorCode.PriceBound,
				buy
					? 'live quotes would commit this node to pay out more of the asset than maxUnitsOut'
					: 'live quotes would commit this node to take in more of the asset than maxUnitsIn'
			)
		);
	};
	/**
	 * A conversion quote for the channel its request names, with
	 * `conversions`: refused before any await for what the request and the
	 * channel's row show, then priced by the policy's entry for the asset ID
	 * or its group, with the book, the priced map and the clock read afresh
	 * after the wallet's records. To an asset only to the wallets that the
	 * policy sells to, within the host's limits, and as far as the policy
	 * makes one more sale. To an asset at the bid, to bitcoin at the
	 * ask, without the payments' carrier adjustment, since no HTLC carries a
	 * conversion; its fill the cap no payment of the channel passes. One
	 * live, unused conversion quote per channel, and
	 * `CONVERSION_QUOTES_PER_DAY` a UTC day. Last, and so at most as often as
	 * the day has quotes, the node's own units and coins are held against the
	 * conversion: one it could not fund now is not quoted, and frees the
	 * channel's slot. To an asset the quote counts on coins of units that no
	 * other live quote does (`noteCoins`), and a request that asks for units
	 * beside the sale is told how many the node brings, by the entry's
	 * `conversionRoom`: the rest of a whole coin, where one fits.
	 *
	 * What a peer can act on travels in the reject as one word
	 * (`CONVERSION_REJECT_WORDS`); the refusal itself is for the node's log.
	 */
	const conversionPrice = async (
		host: DualConversionHost,
		peer: Buffer,
		request: rfq.QuoteRequest
	): Promise<lightning.AssetQuotePrice> => {
		const refused = BeignetLightningErrorCode.ConversionRefused;
		const peerHex = peer.toString('hex');
		const marker = conversionMarkerOf(request);
		const toAsset = request.transferType === rfq.TransferType.ReceivePayment;
		const assetId = lightning.quoteAssetSpecifier(request).assetId;
		// Refused before any quote or quota slot is spent: the terms name
		// one issuance by its ID.
		if (!assetId)
			return refuse(
				BeignetLightningErrorCode.Invalid,
				'a conversion quote names an asset ID, not a group key'
			);
		// Shaped as the taker's ask sends it, so that this server's own
		// session takes the accept: any other shape would spend a quota
		// slot and hold the channel's live slot for a quote never kept.
		if (
			request.maxInAsset !== 0xffff_ffff_ffff_ffffn ||
			request.executionPolicy !== rfq.ExecutionPolicy.ImmediateOrCancel ||
			request.minInAsset !== undefined ||
			request.minOutAsset !== undefined ||
			request.assetRateLimit !== undefined
		)
			return refuse(
				BeignetLightningErrorCode.Invalid,
				'a conversion request asks the most, immediate or cancel, with no minimum or rate limit'
			);
		const asked = conversionRoomAsked(request);
		const row = host.channelRow(marker.channelId);
		if (!row || row.peerPubkey !== peerHex || !conversionRowOpen(row))
			return refuse(
				BeignetLightningErrorCode.UnknownChannel,
				'the conversion quote names no open channel with the peer'
			);
		host.requireConvertible(row.channelId);
		if (toAsset && policy.sellsTo?.(peer) === false)
			told(
				'not-named',
				refused,
				'this node sells no units to a wallet that its operator has not named'
			);
		// Before anything is promised: neither side could take the other's half.
		const format = host.peerFormat(peerHex);
		if (format)
			told(
				// As the wallet that asks reads it, whose own side is the other here.
				format.reason === 'outdated' ? 'peer-outdated' : 'outdated',
				refused,
				format.text
			);
		if ((row.auxiliary === true) === toAsset)
			refuse(
				refused,
				toAsset
					? 'an asset channel converts to bitcoin, not to an asset'
					: 'a bitcoin channel converts to an asset, not to bitcoin'
			);
		if (conversionInProgress(row.conversion))
			refuse(refused, 'A conversion of this channel is in progress');
		/** To bitcoin, every unit of the asset the channel holds. */
		let held = 0n;
		/** The wallet's own of them now: with none, the switch buys none. */
		let theirs = 0n;
		let viewGroup: string | undefined;
		// The current era's ledger: a converted channel's units are its
		// era's. A held one prices nothing, after the read check and before
		// the issuances, as the build refuses it.
		const ledger = toAsset
			? undefined
			: host.conversionLedger(marker.channelId);
		if (ledger) {
			const { view } = ledger;
			if (!view || view.unreadable)
				return refuse(
					refused,
					'the asset ledger of the channel cannot be read'
				);
			if (view.held) refuse(refused, HELD);
			if (view.issuances.length > 1)
				refuse(refused, CONVERSION_TERMS_TEXTS.several);
			if (view.issuances.length !== 1 || !view.issuances[0].equals(assetId))
				refuse(refused, CONVERSION_TERMS_TEXTS.another);
			const root = view.fundings[0];
			for (const balance of root?.balances ?? [])
				if (balance.assetId.equals(assetId)) {
					held += balance.local + balance.peer;
					theirs += balance.peer;
				}
			for (const htlc of root?.htlcs ?? [])
				for (const item of htlc.allocations)
					if (item.assetId.equals(assetId)) held += item.units;
			viewGroup = view.groupKey?.toString('hex');
		}
		// Neither engine starts it: refused before a quota slot is spent.
		if (belowReserve(row))
			told('below-reserve', refused, CONVERSION_ENGINE_TEXTS.reserve);
		// The awaits before the quote is counted: the giver's records give the
		// asset's group, and their proofs its issuance. To an asset it gives
		// units it holds; to bitcoin the units may be the wallet's own, so the
		// channel's group stands in, and any issuance goes back.
		const records = await host.listAssets();
		if (toAsset && !(await host.takes(records, assetId)))
			told('asset-not-taken', refused, CONVERSION_LIMIT_TEXTS.asset);
		const group =
			records.find((record) => record.assetId === assetId.toString('hex'))
				?.groupKey ?? (toAsset ? undefined : viewGroup);
		const entry =
			policy.assets.find((candidate) =>
				candidate.asset.assetId?.equals(assetId)
			) ??
			(group === undefined
				? undefined
				: policy.assets.find(
						(candidate) => candidate.asset.groupKey?.toString('hex') === group
					));
		if (!entry)
			return told(
				'no-price',
				BeignetLightningErrorCode.NoQuote,
				'this node gives no price for that asset'
			);
		// From here no await until the quote is counted: what an await may
		// have changed is read now.
		const now = clock();
		const book = current(now);
		const scid = ownAlias(book, request);
		const channelOf = (quote: lightning.StoredQuote): string | undefined => {
			try {
				return conversionMarkerOf(
					rfq.decodeRequest(Buffer.from(quote.request, 'hex'))
				).channelId;
			} catch {
				return undefined;
			}
		};
		if (
			book.some(
				(quote) =>
					quote.origin === 'local' &&
					isConversionQuote(quote) &&
					channelOf(quote) === marker.channelId &&
					rfq.decodeAccept(Buffer.from(quote.accept, 'hex')).expiry > now &&
					!host.quoteUsed(quote.peer, quote.id)
			) ||
			[...priced.values()].some(
				(quote) => quote.conversion === marker.channelId
			)
		)
			told(
				'live-quote',
				BeignetLightningErrorCode.PriceBound,
				'the channel has a live conversion quote'
			);
		let mid: rfq.FixedPoint;
		try {
			mid = entry.rate();
			rfq.requirePositiveRate(mid);
		} catch (error) {
			throw rejecting('no-price', error);
		}
		const spread = BigInt(entry.spreadPpm);
		const rate: rfq.FixedPoint = {
			coefficient: toAsset
				? (mid.coefficient * (PPM - spread)) / PPM
				: ceilDiv(mid.coefficient * (PPM + spread), PPM),
			scale: mid.scale
		};
		// The fill as the builder computes it: to an asset the units the
		// channel's whole capacity buys, to bitcoin what all its units fetch.
		// From a wallet without a unit it buys none: the quote is good for the
		// least that an accept can name, so that none can be sold on it either,
		// and holds nothing of what the node buys.
		let fill = 0n;
		let units = 0n;
		if (rate.coefficient > 0n) {
			if (toAsset)
				units = fill = mostUnitsWithin(1000n * row.fundingSatoshis, rate);
			else if (!theirs) fill = held && 1n;
			else {
				fill = unitsWorthMsat(held, rate);
				units = rfq.scaleFixedPoint(
					rfq.milliSatoshiToUnits(fill, rate),
					0
				).coefficient;
			}
		}
		if (!fill)
			refuse(
				BeignetLightningErrorCode.RateTooCoarse,
				'at this rate the channel converts no unit'
			);
		if (units) requireLimit(book, now, entry, toAsset, units);
		payments.quotes.requirePlace(peer);
		const lifetime = Math.min(
			entry.lifetimeSeconds ?? PRIMARY_QUOTE_MAX_LIFETIME_SECONDS,
			CONVERSION_QUOTE_MAX_LIFETIME_SECONDS
		);
		const expiry = smaller(request.expiry, now + BigInt(lifetime));
		const price = (room = 0n): lightning.AssetQuotePrice => ({
			assetRate: rate,
			expiry,
			maxInAsset: fill,
			...(room > 0n && { unknownOddTypes: [conversionRoomRecord(room)] })
		});
		const termsWith = (room?: bigint): IAssetConversionTerms | undefined =>
			quotedTerms(row, peerHex, request, price(room), ledger);
		const soldBy = (terms: IAssetConversionTerms | undefined): bigint =>
			BigInt(terms?.units.issuances[0].amount ?? 0n);
		const soldWith = (room?: bigint): bigint => soldBy(termsWith(room));
		/** To an asset, what a start would agree to now. */
		const agreed = toAsset ? termsWith() : undefined;
		const { limits } = host.policy;
		const outside =
			limits &&
			agreed &&
			amountRefused(limits, takerGives(listingFacts(row), agreed));
		if (outside) told(outside, refused, amountText(outside));
		/** To an asset, what the start sells now. None where its terms do not build. */
		const sale = soldBy(agreed);
		const sold: PrimarySale | undefined = sale
			? {
					channelId: marker.channelId,
					assetId: assetId.toString('hex'),
					units: sale
				}
			: undefined;
		if (sold) {
			const beside = [...priced.values()].flatMap((quote) => quote.sale ?? []);
			let sells: boolean | undefined;
			try {
				sells = policy.sells?.(
					{ ...sold, quoteId: request.id.toString('hex') },
					beside
				);
			} catch (error) {
				throw rejecting('no-price', error);
			}
			if (sells === false)
				told(
					'primary-full',
					BeignetLightningErrorCode.PriceBound,
					'the wallets of this node hold as many units together as it sells them'
				);
		}
		const channelMost = channelMostOf(entry, fill);
		const range = conversionRange(
			entry,
			fill,
			sale,
			sale && asked && entry.conversionRoom?.sharePpm && soldWith(1n) > sale
				? asked
				: 0n
		);
		/** The coins that other live quotes count on, those that are being priced among them. */
		const elsewhere = (): Set<string> => {
			const coins = host.quotedCoins(current(now), now, marker.channelId);
			for (const quote of priced.values())
				if (quote.conversion !== marker.channelId)
					for (const coin of quote.coins ?? []) coins.add(coin);
			return coins;
		};
		/** What the start would take of `coins` beside the other quotes, refused where only those are in the way. */
		const take = (
			coins: readonly UnitCoin[],
			others = elsewhere()
		): { coins: UnitCoin[]; amount: bigint } | undefined => {
			const left = coins.filter(({ outpoint }) => !others.has(outpoint));
			const amount = conversionAmount(left, range);
			if (amount === undefined && conversionAmount(coins, range) !== undefined)
				told(
					'live-quote',
					BeignetLightningErrorCode.PriceBound,
					'live quotes hold the units that this conversion would take'
				);
			const taken = amount && coinsFor(left, amount, conversionHistoryFits);
			return taken ? { coins: taken, amount } : undefined;
		};
		// Before it is counted, so that a wallet that waits for another's quote
		// spends none of its own of the day.
		const found = sale > 0n && take(host.unitCoins(records, assetId));
		// Counted in its own transaction before the quote is priced: a
		// store fault leaves no quote in the map, only a count.
		host.countQuote(marker.channelId, now);
		const quoted: PricedQuote = {
			peer: peerHex,
			scid,
			asset: entry.asset,
			buy: toAsset,
			units,
			expiry,
			conversion: marker.channelId,
			sale: sold
		};
		const slot = `${peerHex}:${request.id.toString('hex')}`;
		priced.set(slot, quoted);
		const covers = (...of: Parameters<typeof host.covers>): Promise<void> =>
			host.covers(...of).catch((error: unknown) => {
				throw rejecting('primary-short', error);
			});
		try {
			// To bitcoin, without terms, or with too few units: no coin to choose.
			if (!found) {
				const terms = termsWith();
				if (terms) await covers(records, terms);
				return price();
			}
			for (let look = 0; look < QUOTE_LOOKS; look++) {
				const stock = await host.unitStock(assetId);
				const others = elsewhere();
				const taken = take(stock.coins, others);
				const room = taken ? taken.amount - sale : 0n;
				const coins = (taken?.coins ?? []).map(({ outpoint }) => outpoint);
				// From here on no other quote counts on them.
				quoted.coins = coins;
				await covers(stock.records, termsWith(room)!, others);
				// It waited for the wallet's sends: one may have spent them.
				const left = (await host.unitStock(assetId)).coins;
				if (
					// None where a proof did not read just now: it would count on no coin.
					taken &&
					coins.every((coin) => left.some((each) => each.outpoint === coin))
				) {
					host.noteCoins(
						marker.channelId,
						peerHex,
						request.id.toString('hex'),
						coins,
						room ? channelMost : undefined
					);
					return price(room);
				}
			}
			return told(
				'live-quote',
				BeignetLightningErrorCode.PriceBound,
				'the units that this conversion would take were spent while it was priced'
			);
		} catch (error) {
			priced.delete(slot);
			throw error;
		}
	};
	return (peer, request) => {
		const peerHex = peer.toString('hex');
		const key = `${peerHex}:${request.id.toString('hex')}`;
		if (isConversionRequest(request))
			return conversions
				? conversionPrice(conversions, peer, request).finally(() =>
						answered(key)
					)
				: refuse(BeignetLightningErrorCode.NoQuote, NO_CONVERSION_QUOTE);
		const now = clock();
		const asset = lightning.quoteAssetSpecifier(request);
		const entry = policy.assets.find((candidate) =>
			sameAsset(candidate.asset, asset)
		);
		if (!entry)
			return refuse(
				BeignetLightningErrorCode.NoQuote,
				'this node gives no price for that asset'
			);
		const book = current(now);
		const scid = ownAlias(book, request);
		const buy = request.transferType === rfq.TransferType.ReceivePayment;
		const rates = primaryRates(entry);
		const { scale } = rates.bid;
		/** A BTC in millisatoshis, at the mid's scale. */
		const btc = rfq.MILLI_SATOSHIS_PER_BTC * 10n ** BigInt(scale);
		// Channels of the private splice profile count by their ledgers'
		// free and peer units; a caller of the older shape prices the overlay.
		const channels = (
			payments.paymentChannels?.(peerHex) ?? payments.listChannels()
		).filter(
			(info) =>
				info.peerPubkey === peerHex &&
				info.state === native.channel.ChannelState.NORMAL &&
				payments.matches(info, asset)
		);
		/** With no channel that takes a payment, fewer units would not do. */
		const short = (code: BeignetLightningErrorCode, text: string): never =>
			channels.length ? told('channel-short', code, text) : refuse(code, text);
		let rate: rfq.FixedPoint;
		let units: bigint;
		if (buy) {
			units = request.maxInAsset;
			if (!channels.some((info) => info.localAssetBalance >= units))
				short(
					BeignetLightningErrorCode.InsufficientOutbound,
					'no asset channel with the peer holds that many units on this side'
				);
			const bid = rates.bid.coefficient;
			const carrier = channels.reduce((most, info) => {
				const own = carrierMsat(info.dustLimitSatoshis);
				return own > most ? own : most;
			}, 0n);
			const target =
				(bid
					? rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rates.bid)
					: 0n) + carrier;
			const coefficient = bid ? (units * btc) / target : 0n;
			if (!coefficient)
				refuse(
					BeignetLightningErrorCode.RateTooCoarse,
					`the bid comes to no rate at scale ${scale}`
				);
			rate = { coefficient, scale };
			// The wallet that asked checks this of the rate, and refuses a
			// quote that fails it: refused here, with the reason.
			const back = unitsAfterRoundTrip(units, rate);
			if (back === 0n || back < units - 1n)
				told(
					'rate-too-coarse',
					BeignetLightningErrorCode.RateTooCoarse,
					`at this node's rate an invoice for ${units} unit${
						units === 1n ? '' : 's'
					} has a face that a payer who rounds down turns into ${back}, so the wallet that asked would refuse the quote: ask to be paid more units`
				);
			const holds = channels.reduce(
				(sum, info) => sum + info.localAssetBalance,
				0n
			);
			if (committed(book, now, entry, buy, peerHex) + units > holds)
				told(
					'channel-short',
					BeignetLightningErrorCode.InsufficientOutbound,
					"the peer's live quotes and this one pass what its channels hold on this side"
				);
			requireLimit(book, now, entry, buy, units);
		} else {
			const milliSatoshi = request.maxInAsset;
			const need = ceilDiv(milliSatoshi * rates.ask.coefficient, btc);
			rate = { coefficient: ceilDiv(need * btc, milliSatoshi), scale };
			units = rfq.scaleFixedPoint(
				rfq.milliSatoshiToUnits(milliSatoshi, rate),
				0
			).coefficient;
			// A payment in parts may come in over every asset channel of the
			// peer: their units on its side count together.
			if (
				channels.reduce((sum, info) => sum + info.remoteAssetBalance, 0n) <
				units
			)
				short(
					BeignetLightningErrorCode.InsufficientInbound,
					"the peer's asset channels hold fewer units on its side than the payment takes"
				);
			requireLimit(book, now, entry, buy, units);
		}
		const limit =
			now + BigInt(entry.lifetimeSeconds ?? PRIMARY_QUOTE_MAX_LIFETIME_SECONDS);
		const expiry = request.expiry < limit ? request.expiry : limit;
		priced.set(key, {
			peer: peerHex,
			scid,
			asset: entry.asset,
			buy,
			units,
			expiry
		});
		answered(key);
		return { assetRate: rate, expiry };
	};
};

const TERM_FIELDS = [
	'feeBaseMsat',
	'feeProportionalMillionths',
	'cltvExpiryDelta'
] as const;

/**
 * The node's own forwarding policy, as far as its channels show it: its
 * answer for any raw `Channel` that keeps no override (`source: 'default'`),
 * the highest where several answer, since a lease only lowers its fees.
 * Undefined when the node has no such read or no such channel.
 */
export const chargedForwardingTerms = (
	node: Pick<IAssetNode, 'listChannels' | 'getRawChannel' | 'getChannelPolicy'>
): AssetForwardingTerms | undefined => {
	let most: AssetForwardingTerms | undefined;
	for (const { channelId } of node.listChannels()) {
		if (!node.getRawChannel(channelId)) continue;
		const policy = node.getChannelPolicy?.(channelId);
		if (policy?.source !== 'default') continue;
		most ??= {
			feeBaseMsat: 0,
			feeProportionalMillionths: 0,
			cltvExpiryDelta: 0
		};
		for (const field of TERM_FIELDS)
			if (Number.isSafeInteger(policy[field]))
				most[field] = Math.max(most[field], policy[field]);
	}
	return most;
};

/**
 * What the terms a primary states fall short of its node's own by
 * (`chargedForwardingTerms`), one text for each field below it. The terms
 * are `stated`, or lnd's defaults when the primary states none. Empty when
 * the node's own are not known.
 */
export const forwardingTermsBelow = (
	node: Pick<IAssetNode, 'listChannels' | 'getRawChannel' | 'getChannelPolicy'>,
	stated: AssetForwardingTerms | undefined
): string[] => {
	const terms = stated ?? ASSET_HINT_DEFAULT_TERMS;
	const charged = chargedForwardingTerms(node);
	if (!charged) return [];
	return TERM_FIELDS.filter((field) => terms[field] < charged[field]).map(
		(field) =>
			`the forwarding terms this primary states are below the node's: ${field} ${terms[field]} under ${charged[field]}; its wallets' asset invoices over the profile would be refused`
	);
};
