import { encoding, lightning, rfq, TapError } from 'ts-tap';
import { HELD } from './lightning-asset-era';
import { carrierMsat } from './lightning-carrier';
import { conversionMarkerOf } from './lightning-conversion-quote';
import type {
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	OpeningRole
} from './lightning-engine';
import { payoutFloorSats } from './lightning-dual-funding-data';
import { BeignetLightningErrorCode } from './lightning-errors';
import type { AssetProfileChannelView } from './lightning-profile-view';

/*
 * The terms of a conversion (#2151 T1b), built alike on both hosts from
 * the quote both books hold and the engine's facts, so the taker's start
 * and the giver's rebuild give the same canonical bytes.
 */

/**
 * The weight the fee a conversion's taker pays is priced at: the shared
 * input, six wallet coins and four outputs, with room. The charge is flat:
 * the taker pays it whatever the funding weighs, and the giver keeps it
 * less the fee it pays.
 */
export const CONVERSION_FEE_WEIGHT = 3_000;
/**
 * The asset payments in a row a conversion to an asset keeps Bitcoin for
 * (TF2): the owner's number. Ten asset HTLCs, each sent once the last has
 * settled, and each settled one moving its carrier to the payee for good,
 * so the side that holds units keeps ten carriers above its reserve. Both
 * hosts build the terms alike, so after a release a change of this trade
 * rule needs a terms version or a negotiated bit.
 */
export const CONVERSION_PAYMENT_ROOM = 10;
/** The lock depth every conversion of this version names (the owner's call). */
export const CONVERSION_LOCK_DEPTH = 3;

/** What `conversionTermsOf` and the two members refuse with. */
export const CONVERSION_TERMS_TEXTS = {
	nothing: 'Asset conversion has nothing to trade',
	exceeds: 'Asset conversion exceeds its quote',
	balances: 'Asset conversion parent balances do not add up',
	reserve: "Asset conversion would breach the quote giver's reserve",
	several: 'Asset conversion of several issuances needs a later version',
	another: 'Asset conversion quote names another asset',
	ledger: "Asset conversion host ledger is not at the parent's state"
} as const;

const refuse = (text: string): never => {
	throw new TapError(BeignetLightningErrorCode.ConversionRefused, text);
};

/** The flat fee `B` in sats a conversion at `feeratePerKw` charges its taker. */
export const conversionFeeSats = (feeratePerKw: number): bigint =>
	(BigInt(feeratePerKw) * BigInt(CONVERSION_FEE_WEIGHT) + 999n) / 1000n;

/** A taproot commitment's weight with no HTLC output, as the engine prices it. */
const COMMITMENT_WEIGHT = 968;
/** The weight each untrimmed HTLC output adds to it. */
const HTLC_OUTPUT_WEIGHT = 172;
/** The two anchors' value in sats, which the opener pays. */
const ANCHORS_SATS = 660n;

type KeepFacts = Pick<
	IAssetConversionParentFacts,
	'dustLimitSats' | 'commitmentFeeratePerKw'
>;

/** The larger of the two sides' dust limits, in sats. */
const largerDust = (facts: KeepFacts): bigint =>
	[facts.dustLimitSats.opener, facts.dustLimitSats.acceptor]
		.map(BigInt)
		.reduce((a, b) => (a > b ? a : b));

/**
 * What the opener pays of a commitment with `htlcs` untrimmed HTLCs, in
 * sats: its fee and the two anchors, as the engine's final reserve check
 * prices a taproot commitment, the summed weight floored once.
 */
const openerCostSats = (feeratePerKw: number, htlcs: number): bigint =>
	BigInt(
		Math.floor(
			((COMMITMENT_WEIGHT + HTLC_OUTPUT_WEIGHT * htlcs) * feeratePerKw) / 1000
		)
	) + ANCHORS_SATS;

/** The revoked payout floor at a commitment feerate, in sats (#2151 T3a). */
const carrierFloorSats = (feeratePerKw: number): bigint =>
	BigInt(payoutFloorSats(Math.ceil(feeratePerKw / 250), true));

/**
 * The msat a side keeps at capacity `capacitySats`: the reserve its own
 * engine keeps (`v2ReserveWeKeep`: a hundredth, at least 546 sats and the
 * larger dust limit) and, for the opener, the candidate's commitment fee
 * with one untrimmed HTLC and its two anchors, as the engine's final
 * reserve check prices a taproot commitment (TF2). One HTLC's weight lets
 * it send, or take, one payment at a time: a settled HTLC's weight comes
 * back to it.
 *
 * With `assetCarrier`, the side holds units on an asset candidate (#2151
 * T3a): its reserve is at least what the host's carrier rule asks of the
 * output that carries them, `payoutFloorSats` at the commitment feerate in
 * the revoked form, which is never below the delayed one. A smaller carrier
 * could not pay its own recovery, and the host would refuse to sign the
 * candidate's exits and every later round over it; the engine's own carrier
 * check asks only the dust limit. On top of that reserve, never inside its
 * max, it keeps the room for `CONVERSION_PAYMENT_ROOM` asset payments in a
 * row (TF2): that many carriers at the larger dust limit, each of which a
 * settled payment moves to the payee. So after the last of them the output
 * still pays its recovery, and the engine still admits each add.
 */
export const conversionKeepMsat = (
	opener: boolean,
	capacitySats: bigint,
	facts: KeepFacts,
	assetCarrier = false
): bigint => {
	const dust = largerDust(facts);
	let reserve = capacitySats / 100n;
	if (reserve < 546n) reserve = 546n;
	if (dust > reserve) reserve = dust;
	let room = 0n;
	if (assetCarrier) {
		const floor = carrierFloorSats(facts.commitmentFeeratePerKw);
		if (floor > reserve) reserve = floor;
		room = BigInt(CONVERSION_PAYMENT_ROOM) * (carrierMsat(dust) / 1000n);
	}
	const cost = opener ? openerCostSats(facts.commitmentFeeratePerKw, 1) : 0n;
	return 1000n * (reserve + room + cost);
};

/** What `units` whole units are worth at `rate`, in msat, as the protocol rounds. */
export const unitsWorthMsat = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);

/**
 * The most whole units worth no more than `limitMsat` at `rate`; 0 when
 * the limit is below 0. The worth rounds down, so the count starts at the
 * units the limit comes to and steps up, doubling, then halving.
 */
export const mostUnitsWithin = (
	limitMsat: bigint,
	rate: rfq.FixedPoint
): bigint => {
	if (limitMsat < 0n) return 0n;
	const within = (units: bigint): boolean => {
		try {
			return unitsWorthMsat(units, rate) <= limitMsat;
		} catch {
			// Worth more than any amount: past the limit.
			return false;
		}
	};
	let low = rfq.scaleFixedPoint(
		rfq.milliSatoshiToUnits(limitMsat, rate),
		0
	).coefficient;
	let step = 1n;
	let high = low + step;
	while (within(high)) {
		low = high;
		step *= 2n;
		high = low + step;
	}
	while (high - low > 1n) {
		const middle = (low + high) / 2n;
		if (within(middle)) low = middle;
		else high = middle;
	}
	return low;
};

/** The engine's terms digest of canonical bytes: its domain, then the bytes. */
export const conversionTermsDigest = (bytes: string): Buffer =>
	encoding.sha256(
		Buffer.concat([
			Buffer.from('beignet/asset-conversion/terms/v1\0', 'ascii'),
			Buffer.from(bytes, 'utf8')
		])
	);

/**
 * What a to-bitcoin build reads of this side's channel ledger: the current
 * era's (#2151 T5b4c), an opening's or a conversion's.
 */
export interface ConversionLedger {
	/** This side's view of the channel's ledger; undefined when the store holds no asset era. */
	view: AssetProfileChannelView | undefined;
	/**
	 * The current era's seed state number, from the same era read as the
	 * view: `0n` for an opening, or with no era. With no round past the
	 * seed the ledger is at the seed's state, which at a converted era's
	 * seed N >= 1 is N, never 0.
	 */
	seed: bigint;
}

/**
 * To bitcoin, this side's ledger as the build reads it, refused in the
 * build's order: at the parent's state with one funding (the round head's
 * state, else the era's seed), not held, and holding exactly `assetId`.
 * The proposal reads it again (#2151 T2a).
 */
export const conversionLedgerAt = (
	ledger: ConversionLedger | undefined,
	stateNumber: string,
	assetId: Buffer
): AssetProfileChannelView => {
	const x = CONVERSION_TERMS_TEXTS;
	const view = ledger?.view;
	if (
		!view ||
		view.unreadable ||
		view.fundings.length !== 1 ||
		(view.head?.stateNumber ?? ledger!.seed) !== BigInt(stateNumber)
	)
		return refuse(x.ledger);
	// Held after the ledger check and before the issuances (#2151 T5b4c):
	// the engine holds the channel on this era's funding, and a conversion
	// over it would sell units a reorganisation may yet take back.
	if (view.held) refuse(HELD);
	if (view.issuances.length > 1) refuse(x.several);
	if (view.issuances.length !== 1 || !view.issuances[0].equals(assetId))
		refuse(x.another);
	return view;
};

const other = (role: OpeningRole): OpeningRole =>
	role === 'opener' ? 'acceptor' : 'opener';
/** `{ opener, acceptor }` from a value for the giver and one for the taker. */
const byRole = <T>(
	giver: OpeningRole,
	given: T,
	taken: T
): { opener: T; acceptor: T } =>
	giver === 'opener'
		? { opener: given, acceptor: taken }
		: { opener: taken, acceptor: given };

/**
 * The terms of the conversion `quote` prices, over the parent `facts`
 * give: one function, run by the taker's start, by both sides' verify and
 * by an app's estimate, so equal inputs give equal bytes. Pure: the
 * to-bitcoin ledger is read by the caller. Throws a refusal with its text,
 * in this order: the balances add up; to bitcoin, the ledger is at the
 * parent's state, the channel is not held, and it holds exactly the
 * quote's asset; there is something to trade, within the quote's
 * fill; to an asset, the giver keeps its reserve, and its output could pay
 * the recovery of the units the taker's first payment brings it.
 *
 * The giver is this side when the quote is `'local'` (this book issued
 * it) and the peer when it is `'peer'`. To an asset the taker pays its
 * whole balance less what it keeps, its units' carrier and the room for
 * its asset payments included, and the flat fee for the most units that
 * buys, at the quote's rate, and the giver funds the fee from its own
 * coin. To bitcoin the taker sells every unit it holds at the rate, less
 * the fee, and the giver brings on chain only what its balance cannot pay
 * of the units' worth and its own keep; its own units come home unpriced.
 */
export function conversionTermsOf(
	ctx: Pick<
		IAssetConversionTermsContext,
		'channelId' | 'parent' | 'direction' | 'isOpener'
	>,
	facts: IAssetConversionParentFacts,
	quote: lightning.StoredQuote,
	ledger?: ConversionLedger
): IAssetConversionTerms {
	const x = CONVERSION_TERMS_TEXTS;
	const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
	const { feeratePerKw } = conversionMarkerOf(request);
	const assetId =
		request.transferType === rfq.TransferType.ReceivePayment
			? request.inAsset.assetId
			: request.outAsset.assetId;
	if (!assetId) return refuse(x.another);
	const asset = assetId.toString('hex');
	const rate = lightning.quoteAssetRate(request, accept);
	const fill = accept.maxInAsset ?? 0n;
	const mine: OpeningRole = ctx.isOpener ? 'opener' : 'acceptor';
	const g: OpeningRole = quote.origin === 'local' ? mine : other(mine);
	const t = other(g);
	const fee = conversionFeeSats(feeratePerKw);
	const parent = BigInt(facts.parentValueSats);
	const balance = {
		opener: BigInt(facts.balanceMsat.opener),
		acceptor: BigInt(facts.balanceMsat.acceptor)
	};
	const keep = (
		role: OpeningRole,
		capacity: bigint,
		assetCarrier = false
	): bigint =>
		conversionKeepMsat(role === 'opener', capacity, facts, assetCarrier);
	if (balance.opener + balance.acceptor !== 1000n * parent) refuse(x.balances);
	const toAsset = ctx.direction === 'to-asset';
	let contributions = { opener: 0n, acceptor: 0n };
	let issuance: bigint;
	let firstUnits: IAssetConversionTerms['firstCommitment']['units'];
	let after: { opener: bigint; acceptor: bigint };
	if (toAsset) {
		// The most units the taker's balance buys above its keep and the fee.
		// Its keep holds the carrier of the units it buys and the room for
		// its asset payments; the giver holds none on the candidate and keeps
		// its plain reserve below, and the floor its first payment needs.
		const units = mostUnitsWithin(
			balance[t] - keep(t, parent, true) - 1000n * fee,
			rate
		);
		if (units < 1n) refuse(x.nothing);
		if (units > fill) refuse(x.exceeds);
		const paid = unitsWorthMsat(units, rate) + 1000n * fee;
		after = byRole(g, balance[g] + paid, balance[t] - paid);
		if (after[g] < keep(g, parent)) refuse(x.reserve);
		// Once the taker's first payment settles the giver's output carries
		// units, and must pay their recovery (TF2). The worst moment for a
		// giver that opened the channel is the taker's next payment pending,
		// its fee priced with that HTLC; for one that accepted it, the first
		// settle. Each later payment only raises the output. The floor is the
		// revoked form's, as the keep's.
		const F = facts.commitmentFeeratePerKw;
		if (
			after[g] +
				carrierMsat(largerDust(facts)) -
				(g === 'opener' ? 1000n * openerCostSats(F, 1) : 0n) <
			1000n * carrierFloorSats(F)
		)
			refuse(x.reserve);
		issuance = units;
		const split = byRole(g, '0', String(units));
		firstUnits = [
			{ assetId: asset, opener: split.opener, acceptor: split.acceptor }
		];
	} else {
		const view = conversionLedgerAt(ledger, ctx.parent.stateNumber, assetId);
		const held = view.fundings[0].balances.find((b) =>
			b.assetId.equals(assetId)
		);
		const local = held?.local ?? 0n;
		const peer = held?.peer ?? 0n;
		const taken = g === mine ? peer : local;
		const given = g === mine ? local : peer;
		const worth = taken > 0n ? unitsWorthMsat(taken, rate) : 0n;
		const paid = worth - 1000n * fee;
		if (taken < 1n || paid < 1000n) refuse(x.nothing);
		if (worth > fill) refuse(x.exceeds);
		// The least the giver brings so that it keeps its reserve at the
		// capacity its bringing makes, and when it opened the channel the
		// commitment fee with one HTLC, so the taker can pay it at once
		// (TF2). What a bringing of `sats` still needs grows with `sats`, by
		// a hundredth at most, so stepping up to it from 0 reaches the least
		// that needs no more in a few steps.
		const needs = (sats: bigint): bigint => {
			const missing = keep(g, parent + sats) - (balance[g] - paid);
			return missing > 0n ? (missing + 999n) / 1000n : 0n;
		};
		let bring = 0n;
		for (let need = needs(bring); need > bring; need = needs(bring))
			bring = need;
		contributions = byRole(g, bring, 0n);
		after = byRole(g, balance[g] - paid + 1000n * bring, balance[t] + paid);
		issuance = taken + given;
		firstUnits = undefined;
	}
	const budgets = byRole(g, String(fee), '0');
	return {
		version: 1,
		channelId: ctx.channelId,
		parent: {
			txid: ctx.parent.txid,
			outputIndex: ctx.parent.outputIndex,
			stateNumber: ctx.parent.stateNumber
		},
		direction: ctx.direction,
		targetType: facts.targetType,
		giver: g,
		candidate: {
			dustLimitSats: {
				opener: facts.dustLimitSats.opener,
				acceptor: facts.dustLimitSats.acceptor
			},
			maxAcceptedHtlcs: {
				opener: facts.maxAcceptedHtlcs.opener,
				acceptor: facts.maxAcceptedHtlcs.acceptor
			}
		},
		contributions: {
			opener: String(contributions.opener),
			acceptor: String(contributions.acceptor)
		},
		units: {
			holder: g,
			issuances: [{ assetId: asset, amount: String(issuance) }]
		},
		firstCommitment: {
			commitmentFeeratePerKw: facts.commitmentFeeratePerKw,
			balanceMsat: {
				opener: String(after.opener),
				acceptor: String(after.acceptor)
			},
			...(firstUnits ? { units: firstUnits } : {})
		},
		fees: {
			fundingPayer: g,
			budgets: { opener: budgets.opener, acceptor: budgets.acceptor },
			feeratePerKw,
			...(toAsset ? {} : { withdrawalPayer: g })
		},
		agreement: {
			reference: quote.id,
			expiresAt: Number(accept.expiry)
		},
		lockDepth: CONVERSION_LOCK_DEPTH
	};
}
