import { lightning, rfq, TapError } from 'ts-tap';
import { HELD } from './lightning-asset-era';
import {
	CONVERSION_FEERATE_MAX_PER_KW,
	CONVERSION_FEERATE_MIN_PER_KW,
	conversionMarkerOf
} from './lightning-conversion-quote';
import {
	CONVERSION_PROPOSE_TEXTS,
	conversionProofsFit
} from './lightning-conversion-propose';
import {
	CONVERSION_TERMS_TEXTS,
	conversionFeeSats,
	conversionKeepMsat,
	conversionTermsDigest,
	conversionTermsOf,
	unitsWorthMsat,
	type ConversionLedger
} from './lightning-conversion-terms';
import {
	conversionInProgress,
	type DualConversionHost
} from './lightning-dual-conversion';
import {
	conversionTermsKey,
	readConversionAttempt,
	type ConversionAttemptRecord,
	type ConversionState
} from './lightning-dual-conversion-store';
import type {
	ConversionChannelInfo,
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetNode,
	IConversionStartResult,
	IConversionStatus,
	OpeningRole
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetPayments } from './lightning-payments';

/*
 * The conversion API of the quote's taker (#2151 T1b-app): a quote, a
 * start and a status over T1b's agreement. The up-front refusals are a
 * convenience in the engine's own words: the engine and the terms members
 * refuse the same starts later whatever an app does first.
 */

/** A conversion's direction as the wallet names it. */
export type AssetConversionDirection = 'to-asset' | 'to-bitcoin';

/** A conversion's trade, as its taker makes it. */
export interface AssetConversionTrade {
	/** The asset ID the trade moves. */
	assetId: Buffer;
	/** The units the taker buys (to an asset) or sells (to bitcoin). */
	units: bigint;
	/**
	 * What the taker pays (to an asset) or is paid (to bitcoin) in msat:
	 * the units' worth at `rate`, with the flat fee added or taken off.
	 */
	bitcoinMsat: bigint;
	/** The flat fee in sats, within `bitcoinMsat`. */
	feeSats: bigint;
	/** The quote's rate, in units per BTC. */
	rate: rfq.FixedPoint;
}

/** A conversion quote this wallet took (`quoteConversion`). */
export interface AssetConversionQuoteView {
	/** The quote's ID: what `startConversion` names it by. */
	quoteId: Buffer;
	/** The peer that gave it, the channel's. */
	peer: Buffer;
	channelId: Buffer;
	direction: AssetConversionDirection;
	assetId: Buffer;
	/** Firm until `expiresAt`, in units per BTC. */
	rate: rfq.FixedPoint;
	/** The funding's feerate the fee is priced at, in sat/kw. */
	feeratePerKw: number;
	/**
	 * The flat fee in sats: `ceil(feeratePerKw * 3000 / 1000)`, whatever the
	 * funding weighs.
	 */
	feeSats: bigint;
	/** Unix seconds: a start after it is refused. */
	expiresAt: bigint;
	/**
	 * The trade a start would make at the listing's balances now. Only an
	 * estimate: a start converts the whole balance at the facts the engine
	 * reads then.
	 */
	estimate: { units: bigint; bitcoinMsat: bigint };
}

/** A conversion the engine started (`startConversion`). */
export interface AssetConversionStart {
	/** The engine's attempt ID. */
	attempt: Buffer;
	/** The engine's digest of the terms both sides confirm. */
	termsDigest: Buffer;
	direction: AssetConversionDirection;
	quoteId: Buffer;
	/** The exact trade, from the terms this side confirmed; absent once an abandon took them. */
	trade?: AssetConversionTrade;
}

/** A channel's conversion (`conversionStatus`): the engine's, with this wallet's record beside it. */
export interface AssetConversionStatusView {
	channelId: Buffer;
	state: IConversionStatus['state'];
	attempt?: Buffer;
	direction?: AssetConversionDirection;
	/** The peer's text when the peer ended it: data, never to be trusted. */
	reason?: string;
	/** The conversion holds the channel. */
	held?: true;
	/** In display order. */
	candidateTxid?: string;
	/** The engine's status of the newest attempt, unchanged. */
	engine: IConversionStatus;
	/** This wallet's record of the attempt, when it agreed to its terms. */
	host?: {
		state: ConversionState;
		role: 'giver' | 'taker';
		quoteId: Buffer;
		/** The first reason an abandon gave, perhaps the peer's text: data only. */
		reason?: string;
		/**
		 * While the terms this side confirmed are kept (an abandon deletes
		 * them): the record keeps the quote's rate and, to bitcoin, the
		 * taker's units beside them. A record an earlier version wrote has
		 * neither, and shows the trade only while the book still holds the
		 * quote (one to three minutes after the start) and, to bitcoin,
		 * while the ledger is at the parent's state.
		 */
		trade?: AssetConversionTrade;
	};
}

/** What the API refuses with in its own words. */
export const CONVERSION_START_TEXTS = {
	unsupported: 'Asset conversion requires dualFunding.assetConversion',
	channelId: 'a conversion names its channel by a 32-byte ID',
	quoteId: 'a conversion names its quote by a 32-byte ID',
	feeRate: 'feeRate must give a conversion feerate from 253 to 100000 sat/kw',
	assetId: 'a conversion quote names an asset ID of 32 bytes',
	asset: 'a conversion to an asset names the asset ID it buys',
	/** The words of the ask's own refusal, given before the channel is read. */
	lifetime: 'a conversion quote lives from 30 to 600 seconds',
	unknownChannel: 'no channel of this node has this channel ID',
	quote: 'the conversion quote is used or expired: ask for a new one',
	engine: 'this engine starts no asset conversion'
} as const;

/**
 * The engine's own words the early refusals use, so an app reads the same
 * text early or late, and the decline a start's own reason replaces.
 */
export const CONVERSION_ENGINE_TEXTS = {
	peer: 'Asset conversion requires a connected peer',
	held: 'A conversion of this channel is in progress',
	htlc: 'Asset conversion requires a channel with no HTLC',
	outbox: 'Asset conversion requires no pending asset payment change',
	undelivered: 'Asset conversion requires every asset update delivered',
	round: 'Asset conversion requires no asset update round in progress',
	declined: 'Asset conversion host declined the terms'
} as const;

/** What the three calls read, from the service that runs them. */
export interface ConversionStartContext {
	node: IAssetNode;
	store: lightning.LightningStore;
	payments: Pick<AssetPayments, 'quotes' | 'askConversionQuote'>;
	conversions: DualConversionHost;
	now: () => bigint;
	connected: (peer: Buffer) => boolean;
	onError?: (error: unknown) => void;
}

const T = CONVERSION_START_TEXTS;
const E = CONVERSION_ENGINE_TEXTS;
const X = CONVERSION_TERMS_TEXTS;
const Code = BeignetLightningErrorCode;
const hex = (bytes: Buffer): string => bytes.toString('hex');
const other = (role: OpeningRole): OpeningRole =>
	role === 'opener' ? 'acceptor' : 'opener';
const spelled = (direction: string): AssetConversionDirection =>
	direction === 'to-asset' ? 'to-asset' : 'to-bitcoin';
/**
 * The dust limit the estimate takes for both sides: the engine's default.
 * On a channel with a larger one each of the keep's ten carriers is larger
 * at the start (TF2), so the estimate shows a few more units than it takes.
 */
const ESTIMATE_DUST = '354';

const report = (c: ConversionStartContext, error: unknown): void => {
	try {
		c.onError?.(error);
	} catch {
		// A reporter that fails changes no answer.
	}
};

/** The text a refusal or fault carries, without the code a TapError puts before it. */
const textOf = (error: unknown): string => {
	if (!(error instanceof Error)) return String(error);
	const coded = error instanceof TapError ? error.code + ': ' : undefined;
	return coded && error.message.startsWith(coded)
		? error.message.slice(coded.length)
		: error.message;
};

const channelIdOf = (value: unknown): Buffer =>
	Buffer.isBuffer(value) && value.length === 32
		? Buffer.from(value)
		: refuse(Code.Invalid, T.channelId);

const rowOf = (
	c: ConversionStartContext,
	channelId: Buffer
): ConversionChannelInfo | undefined =>
	(c.node.listChannels() as ConversionChannelInfo[]).find((row) =>
		row.channelId.equals(channelId)
	);

/** The channel's row, refused unless the node lists it and its peer is connected. */
const channelOf = (
	c: ConversionStartContext,
	channelId: Buffer
): { row: ConversionChannelInfo; peer: Buffer; toAsset: boolean } => {
	const row = rowOf(c, channelId);
	if (!row) return refuse(Code.UnknownChannel, T.unknownChannel);
	const peer = Buffer.from(row.peerPubkey, 'hex');
	if (!c.connected(peer)) refuse(Code.PeerOffline, E.peer);
	// The engine converts an asset channel to bitcoin and any other to an asset.
	return { row, peer, toAsset: row.auxiliary !== true };
};

/**
 * The asset ID of a quote this side may start for the channel: of the
 * conversion kind, of the channel's peer, for this channel and direction,
 * taken here (`'peer'`), unused, unspent and unexpired; else one refusal
 * for all. A quote is spent here by its start's verify, which also writes
 * its use row, or by a refusal after its ask (#251).
 */
const startableQuote = (
	c: ConversionStartContext,
	peer: Buffer,
	quoteId: Buffer,
	channelId: string,
	toAsset: boolean
): Buffer => {
	let asset: Buffer | undefined;
	try {
		const stored = c.payments.quotes.get(peer, quoteId);
		if (stored?.origin === 'peer') {
			const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
			const buys = request.transferType === rfq.TransferType.ReceivePayment;
			// A request without the conversion marker throws here: a payment
			// quote starts nothing.
			if (
				!stored.spent &&
				conversionMarkerOf(request).channelId === channelId &&
				buys === toAsset &&
				!c.conversions.quoteUsed(hex(peer), stored.id) &&
				rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).expiry > c.now()
			)
				asset = buys ? request.inAsset.assetId : request.outAsset.assetId;
		}
	} catch {
		// A quote or a use row that does not read starts nothing.
		asset = undefined;
	}
	return asset ?? refuse(Code.QuoteExpired, T.quote);
};

/**
 * The engine's own preconditions, refused early in its words: no
 * conversion holding the channel, no HTLC, and on a channel of the
 * profile no pending asset change, undelivered update or round in
 * progress. To bitcoin, the ledger the builder reads, whose one issuance
 * must be `assetId` when given: the ledger and the asset it holds.
 */
const preconditions = (
	c: ConversionStartContext,
	row: ConversionChannelInfo,
	toAsset: boolean,
	assetId?: Buffer
): { ledger: ConversionLedger; assetId: Buffer } | undefined => {
	const R = Code.ConversionRefused;
	if (conversionInProgress(row.conversion)) refuse(R, E.held);
	const info = c.node.getAuxiliaryChannelInfo(row.channelId);
	const profile = info?.kind === 'profile' ? info : undefined;
	if ((row.htlcCount ?? 0) > 0 || (profile?.htlcs?.length ?? 0) > 0)
		refuse(R, E.htlc);
	if ((profile?.outbox ?? 0) > 0) refuse(R, E.outbox);
	if ((profile?.undelivered ?? 0) > 0) refuse(R, E.undelivered);
	if (profile?.roundInProgress) refuse(R, E.round);
	if (toAsset) return undefined;
	// The builder's checks in its order, but the parent's state, which
	// only the engine's facts give: the current era's ledger (#2151 T5b4c),
	// then a held one refused, as the builder refuses it.
	const ledger = c.conversions.conversionLedger(hex(row.channelId));
	const view = ledger.view;
	if (!view || view.unreadable || view.fundings.length !== 1)
		return refuse(R, X.ledger);
	if (view.held) refuse(R, HELD);
	if (view.issuances.length > 1) refuse(R, X.several);
	if (
		view.issuances.length !== 1 ||
		(assetId && !view.issuances[0].equals(assetId))
	)
		refuse(R, X.another);
	return { ledger, assetId: Buffer.from(view.issuances[0]) };
};

/**
 * To bitcoin, N1 after the ledger checks: the withdrawal's proofs carry
 * the histories of the records at the listing row's funding outpoint, and
 * past 4 MiB the engine refuses them only once the funding is built.
 */
const proofsFit = async (
	c: ConversionStartContext,
	row: ConversionChannelInfo
): Promise<void> => {
	const sizes = row.fundingTxid
		? await c.conversions.parentHistoryBytes(
				row.fundingTxid + ':' + (row.fundingOutputIndex ?? 0)
			)
		: [];
	if (!conversionProofsFit('to-bitcoin', sizes))
		refuse(Code.ConversionRefused, CONVERSION_PROPOSE_TEXTS.proofs);
};

/**
 * The trade `terms` make at `rate`, as its taker makes it: to an asset the
 * units the terms give the taker, to bitcoin `taken` when the record kept
 * them, else the units the taker holds in this side's ledger at the
 * parent's state (the terms carry their sum with the giver's). Undefined
 * when that ledger has moved on.
 */
const tradeOf = (
	terms: IAssetConversionTerms,
	rate: rfq.FixedPoint,
	isOpener: boolean,
	ledger?: ConversionLedger,
	taken?: bigint
): AssetConversionTrade | undefined => {
	const taker = other(terms.giver);
	const feeSats = BigInt(terms.fees.budgets[terms.giver]);
	const assetId = Buffer.from(terms.units.issuances[0].assetId, 'hex');
	let units: bigint;
	let bitcoinMsat: bigint;
	if (terms.direction === 'to-asset') {
		const split = terms.firstCommitment.units?.[0];
		if (!split) throw Error('Asset conversion terms give no units');
		units = BigInt(split[taker]);
		bitcoinMsat = unitsWorthMsat(units, rate) + 1000n * feeSats;
	} else if (taken !== undefined) {
		units = taken;
		bitcoinMsat = unitsWorthMsat(units, rate) - 1000n * feeSats;
	} else {
		const view = ledger?.view;
		// A held view prices nothing, as one the build would refuse; with no
		// round past the era's seed the ledger is at the seed (#2151 T5b4c).
		if (
			!view ||
			view.unreadable ||
			view.held ||
			view.fundings.length !== 1 ||
			(view.head?.stateNumber ?? ledger!.seed) !==
				BigInt(terms.parent.stateNumber)
		)
			return undefined;
		const held = view.fundings[0].balances.find((b) =>
			b.assetId.equals(assetId)
		);
		const mine: OpeningRole = isOpener ? 'opener' : 'acceptor';
		units = (taker === mine ? held?.local : held?.peer) ?? 0n;
		bitcoinMsat = unitsWorthMsat(units, rate) - 1000n * feeSats;
	}
	return {
		assetId,
		units,
		bitcoinMsat,
		feeSats,
		rate: { coefficient: rate.coefficient, scale: rate.scale }
	};
};

const rateOf = (stored: lightning.StoredQuote): rfq.FixedPoint =>
	lightning.quoteAssetRate(
		rfq.decodeRequest(Buffer.from(stored.request, 'hex')),
		rfq.decodeAccept(Buffer.from(stored.accept, 'hex'))
	);

/**
 * The trade of a recorded attempt, from the terms its verify wrote and the
 * rate (and, to bitcoin, the taker's units) it kept with them: undefined
 * once an abandon took the terms, a throw when they are not the record's.
 * A record written before it kept them reads the quote's rate while the
 * book holds the quote, and the ledger while it is at the parent's state.
 */
const recordedTrade = (
	c: ConversionStartContext,
	record: ConversionAttemptRecord,
	termsDigest: string | undefined
): AssetConversionTrade | undefined => {
	const bytes = c.store.transaction((tx) =>
		tx.get(conversionTermsKey(record.attempt))
	);
	if (bytes === undefined || !record.reference) return undefined;
	const terms = JSON.parse(bytes) as IAssetConversionTerms;
	if (
		hex(conversionTermsDigest(bytes)) !== termsDigest ||
		terms?.agreement?.reference !== record.reference
	)
		throw Error(
			'Asset conversion terms on record are not those of the attempt'
		);
	let rate: rfq.FixedPoint | undefined = record.rate && {
		coefficient: BigInt(record.rate.coefficient),
		scale: record.rate.scale
	};
	if (!rate) {
		const stored = c.payments.quotes.get(
			Buffer.from(record.peer, 'hex'),
			Buffer.from(record.reference, 'hex')
		);
		if (!stored) return undefined;
		rate = rateOf(stored);
	}
	if (terms.direction === 'to-asset')
		return tradeOf(terms, rate, record.isOpener);
	return record.takerUnits !== undefined
		? tradeOf(
				terms,
				rate,
				record.isOpener,
				undefined,
				BigInt(record.takerUnits)
			)
		: tradeOf(
				terms,
				rate,
				record.isOpener,
				c.conversions.conversionLedger(record.channelId)
			);
};

/** The facts the estimate takes from the listing row, by opening role. */
const listingFacts = (
	row: ConversionChannelInfo
): IAssetConversionParentFacts => {
	const local = String(row.localBalanceMsat);
	const remote = String(row.remoteBalanceMsat);
	return {
		targetType: '',
		dustLimitSats: { opener: ESTIMATE_DUST, acceptor: ESTIMATE_DUST },
		maxAcceptedHtlcs: { opener: 483, acceptor: 483 },
		commitmentFeeratePerKw: row.feeratePerKw ?? CONVERSION_FEERATE_MIN_PER_KW,
		parentValueSats: String(row.fundingSatoshis),
		balanceMsat:
			row.isOpener === true
				? { opener: local, acceptor: remote }
				: { opener: remote, acceptor: local }
	};
};

/**
 * Asks the channel's peer for a conversion quote, after the early
 * refusals, and gives it with an estimate of its trade.
 */
export async function quoteConversion(
	c: ConversionStartContext,
	params: {
		channelId: Buffer;
		asset?: Buffer;
		feeRate: number;
		lifetimeSeconds?: number;
	}
): Promise<AssetConversionQuoteView> {
	const channelId = channelIdOf(params?.channelId);
	const feeRate = params.feeRate;
	const feeratePerKw =
		typeof feeRate === 'number' && Number.isFinite(feeRate)
			? Math.ceil(250 * feeRate)
			: 0;
	if (
		feeratePerKw < CONVERSION_FEERATE_MIN_PER_KW ||
		feeratePerKw > CONVERSION_FEERATE_MAX_PER_KW
	)
		refuse(Code.Invalid, T.feeRate);
	const asked = params.asset;
	if (asked !== undefined && !(Buffer.isBuffer(asked) && asked.length === 32))
		refuse(Code.Invalid, T.assetId);
	const lifetime = params.lifetimeSeconds;
	if (
		lifetime !== undefined &&
		!(Number.isSafeInteger(lifetime) && lifetime >= 30 && lifetime <= 600)
	)
		refuse(Code.Invalid, T.lifetime);
	const { row, peer, toAsset } = channelOf(c, channelId);
	// The one argument the direction decides, before the engine's
	// preconditions.
	if (toAsset && asked === undefined) refuse(Code.Invalid, T.asset);
	const bitcoin = preconditions(c, row, toAsset, asked);
	if (bitcoin) await proofsFit(c, row);
	const assetId = bitcoin?.assetId ?? asked;
	if (!assetId) return refuse(Code.Invalid, T.asset);
	// What no rate makes worth trading is the builder's "nothing to trade"
	// whatever the peer answers, so it is refused before the ask, which
	// would spend a quote of the giver's day and hold the channel's one
	// live quote: to bitcoin no unit of the asset on this side, to an asset
	// a balance short of this side's keep, its units' carrier (#2151 T3a)
	// and the room for its asset payments (TF2) included as the builder
	// keeps them, and the fee. Balances that do not add up are left to the
	// builder, which refuses them first.
	const parentSats = BigInt(row.fundingSatoshis);
	const localMsat = BigInt(row.localBalanceMsat);
	if (localMsat + BigInt(row.remoteBalanceMsat) === 1000n * parentSats) {
		const held = bitcoin?.ledger.view?.fundings[0].balances.find((b) =>
			b.assetId.equals(assetId)
		);
		if (
			bitcoin
				? (held?.local ?? 0n) < 1n
				: localMsat -
						conversionKeepMsat(
							row.isOpener === true,
							parentSats,
							listingFacts(row),
							true
						) -
						1000n * conversionFeeSats(feeratePerKw) <
					0n
		)
			refuse(Code.ConversionRefused, X.nothing);
	}
	const stored = await c.payments.askConversionQuote({
		peer,
		channelId,
		assetId,
		toAsset,
		feeratePerKw,
		lifetimeSeconds: params.lifetimeSeconds
	});
	try {
		return quoteView(
			{ channelId, row, peer, toAsset, assetId, bitcoin, feeratePerKw },
			stored
		);
	} catch (error) {
		// A quote refused after the ask is never given: it is over, and
		// spent in this side's book, so no start takes it (#251). A fault
		// there is said, and the refusal stands.
		try {
			c.payments.quotes.spend(peer, Buffer.from(stored.id, 'hex'));
		} catch (fault) {
			report(c, fault);
		}
		throw error;
	}
}

/** The view of a conversion quote `quoteConversion` took, with its estimate; a throw refuses it. */
const quoteView = (
	asked: {
		channelId: Buffer;
		row: ConversionChannelInfo;
		peer: Buffer;
		toAsset: boolean;
		assetId: Buffer;
		bitcoin: ReturnType<typeof preconditions>;
		feeratePerKw: number;
	},
	stored: lightning.StoredQuote
): AssetConversionQuoteView => {
	const { channelId, row, peer, toAsset, assetId, bitcoin, feeratePerKw } =
		asked;
	const rate = rateOf(stored);
	// The builder over the listing: the parent's state is the ledger's own,
	// so the estimate reads the ledger the start would.
	const isOpener = row.isOpener === true;
	const terms = conversionTermsOf(
		{
			channelId: hex(channelId),
			parent: {
				txid: row.fundingTxid ?? '00'.repeat(32),
				outputIndex: row.fundingOutputIndex ?? 0,
				// To bitcoin the state the build compares with: the round
				// head's, else the era's seed (#2151 T5b4c); to an asset 0.
				stateNumber: bitcoin
					? String(
							bitcoin.ledger.view?.head?.stateNumber ?? bitcoin.ledger.seed
						)
					: '0',
				type: toAsset ? 'plain' : 'asset',
				channelType: ''
			},
			direction: toAsset ? 'to-asset' : 'to-plain',
			isOpener
		},
		listingFacts(row),
		stored,
		bitcoin?.ledger
	);
	// The ledger read above is at its own head, so a trade always reads.
	const trade =
		tradeOf(terms, rate, isOpener, bitcoin?.ledger) ??
		refuse(Code.ConversionRefused, X.ledger);
	return {
		quoteId: Buffer.from(stored.id, 'hex'),
		peer,
		channelId,
		direction: toAsset ? 'to-asset' : 'to-bitcoin',
		assetId: Buffer.from(assetId),
		rate: { coefficient: rate.coefficient, scale: rate.scale },
		feeratePerKw,
		feeSats: conversionFeeSats(feeratePerKw),
		expiresAt: rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).expiry,
		estimate: { units: trade.units, bitcoinMsat: trade.bitcoinMsat }
	};
};

/**
 * Starts a conversion under a quote this side took, after the early
 * refusals: the node's start, with any text a terms member kept during
 * it in place of the engine's decline, then the trade the terms on record
 * give.
 */
export async function startConversion(
	c: ConversionStartContext,
	params: { channelId: Buffer; quoteId: Buffer }
): Promise<AssetConversionStart> {
	const channelId = channelIdOf(params?.channelId);
	const quoteId = params.quoteId;
	if (!Buffer.isBuffer(quoteId) || quoteId.length !== 32)
		refuse(Code.Invalid, T.quoteId);
	const { row, peer, toAsset } = channelOf(c, channelId);
	const channel = hex(channelId);
	const assetId = startableQuote(c, peer, quoteId, channel, toAsset);
	if (preconditions(c, row, toAsset, assetId)) await proofsFit(c, row);
	if (typeof c.node.startConversion !== 'function')
		refuse(Code.Unsupported, T.engine);
	// Only a text a member keeps during this start replaces the engine's
	// decline: an earlier one, at either side, is not this start's reason.
	c.conversions.clearKept(channel);
	let started: IConversionStartResult | undefined;
	let failure: { error: unknown } | undefined;
	try {
		started = await c.node.startConversion!(Buffer.from(channelId), {
			reference: Buffer.from(quoteId)
		});
	} catch (error) {
		failure = { error };
	}
	const kept = c.conversions.takeKept(channel);
	if (failure) {
		const text = textOf(failure.error);
		throw new TapError(
			Code.ConversionRefused,
			text === E.declined && kept !== undefined ? kept : text,
			{ cause: failure.error }
		);
	}
	const attempt = String(started!.attempt);
	const result: AssetConversionStart = {
		attempt: Buffer.from(attempt, 'hex'),
		termsDigest: Buffer.from(String(started!.termsDigest), 'hex'),
		direction: spelled(started!.direction),
		quoteId: Buffer.from(quoteId)
	};
	// Read once the start resolved: its verify wrote the terms before they
	// were sent. The conversion runs whatever this read finds.
	try {
		const record = c.store.transaction((tx) =>
			readConversionAttempt(tx, attempt)
		);
		if (record && record.reference !== hex(quoteId))
			throw Error('Asset conversion attempt on record names another quote');
		const trade =
			record && recordedTrade(c, record, String(started!.termsDigest));
		if (trade) result.trade = trade;
	} catch (error) {
		report(c, error);
	}
	return result;
}

/**
 * The channel's conversion: undefined while the engine's row has none;
 * else the engine's status, with this wallet's record of the attempt when
 * it agreed to its terms.
 */
export function conversionStatus(
	c: ConversionStartContext,
	channelId: Buffer
): AssetConversionStatusView | undefined {
	const id = channelIdOf(channelId);
	const engine = rowOf(c, id)?.conversion;
	if (!engine) return undefined;
	const view: AssetConversionStatusView = {
		channelId: id,
		state: engine.state,
		...(engine.attempt !== undefined && {
			attempt: Buffer.from(engine.attempt, 'hex')
		}),
		...(engine.direction !== undefined && {
			direction: spelled(engine.direction)
		}),
		...(engine.reason !== undefined && { reason: engine.reason }),
		...(engine.held && { held: true as const }),
		...(engine.candidateTxid !== undefined && {
			candidateTxid: engine.candidateTxid
		}),
		engine: { ...engine }
	};
	if (engine.attempt === undefined) return view;
	let record: ConversionAttemptRecord | undefined;
	try {
		record = c.store.transaction((tx) =>
			readConversionAttempt(tx, engine.attempt!)
		);
	} catch (error) {
		report(c, error);
		return view;
	}
	// A tombstone names no quote: no terms of it were agreed here.
	if (
		!record ||
		record.channelId !== hex(id) ||
		!record.role ||
		!record.reference
	)
		return view;
	let trade: AssetConversionTrade | undefined;
	try {
		trade = recordedTrade(c, record, record.termsDigest);
	} catch (error) {
		report(c, error);
	}
	view.host = {
		state: record.state,
		role: record.role,
		quoteId: Buffer.from(record.reference, 'hex'),
		...(record.reason !== undefined && { reason: record.reason }),
		...(trade && { trade })
	};
	return view;
}
