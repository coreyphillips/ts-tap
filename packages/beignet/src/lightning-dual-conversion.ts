import type { Transaction } from 'bitcoinjs-lib';
import {
	isTapError,
	lightning,
	proof,
	rfq,
	TapError,
	tapgarden,
	WalletErrorCode,
	type asset
} from 'ts-tap';
import { eraNames } from './lightning-asset-era';
import {
	CONVERSION_EXIT_TEXTS,
	EXIT_STATES,
	exactCommitments,
	exactHex,
	exitEvidence,
	exitReceipt,
	exitScope,
	exitShare,
	shareDigests,
	withdrawalReceipts,
	type ConversionExactCommitments,
	type ExitEvidencePart
} from './lightning-conversion-exits';
import {
	cancelFromStore,
	conversionCancel,
	conversionCancelContext
} from './lightning-conversion-cancel';
import {
	answeredFunding,
	checkedStacks,
	CONVERSION_FUNDING_TEXTS,
	frozenFunding,
	fundingPart,
	fundingPsbt,
	fundingScope
} from './lightning-conversion-funding';
import { importConversionOutputs } from './lightning-conversion-import';
import {
	confirmConversionLock,
	retractConversionLock,
	verifyConversionLock
} from './lightning-conversion-lock';
import {
	cancelReleaseMarker,
	CANCEL_RELEASES,
	conversionRevertContext,
	REVERTED,
	revertMarker,
	tellRevert,
	type ConversionRevertContext,
	type RevertPass
} from './lightning-conversion-revert';
import { reanchorConversions } from './lightning-conversion-reanchor';
import { settleClosedConversions } from './lightning-conversion-closed';
import { settleConversions } from './lightning-conversion-settle';
import { restoredStore } from './lightning-dual-backup';
import {
	conversionMarkerOf,
	CONVERSION_QUOTES_PER_DAY,
	isConversionQuote
} from './lightning-conversion-quote';
import {
	CONVERSION_PLAN_TEXTS,
	conversionLayout,
	conversionParentPart,
	conversionPlan,
	conversionUnitsHeld,
	loadConversionParent,
	type ConversionLayout
} from './lightning-conversion-plan';
import {
	CONVERSION_PROPOSE_TEXTS,
	conversionProofsFit,
	giverCoin,
	storedConversionLocal,
	storedConversionProposal,
	type ConversionLocalPlan,
	type ConversionProposal
} from './lightning-conversion-propose';
import {
	conversionLedgerAt,
	conversionTermsDigest,
	conversionTermsOf,
	type ConversionLedger
} from './lightning-conversion-terms';
import {
	bytes as base64,
	hex,
	ownedScript,
	pack,
	unbytes,
	unpack,
	type Side
} from './lightning-dual-funding-data';
import {
	conversionAttemptKey,
	conversionCancelReleaseKey,
	conversionCancelReservation,
	conversionDigestKey,
	conversionJson,
	conversionLocalKey,
	conversionNamespace,
	conversionPartKey,
	conversionQuotaKey,
	conversionQuoteUseKey,
	conversionReleaseKey,
	conversionReservation,
	conversionReverted,
	conversionRevertedKey,
	CONVERSION_REVERT_TEXTS,
	conversionTermsKey,
	readConversionAttempt,
	readConversionJson,
	readConversionQuota,
	readConversionQuoteUse,
	requireLiveConversion,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import { selectAssets } from './lightning-dual-proposal';
import type {
	AssetOpenPair,
	ConversionChannelInfo,
	IAssetConversionBitcoin,
	IAssetConversionCancel,
	IAssetConversionCancelSigned,
	IAssetConversionContext,
	IAssetConversionDescription,
	IAssetConversionExitEvidence,
	IAssetConversionExitReceipt,
	IAssetConversionFundingConfirmation,
	IAssetConversionHostExitViews,
	IAssetConversionPlan,
	IAssetConversionRevert,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	IAssetNode,
	IConversionStatus
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { profileRead } from './lightning-profile-view';
import type { AssetLightningWallet } from './lightning-service';

/**
 * The margin a host declares when its policy names none, in sat/kw: 1
 * sat/vB, the unit fee estimates are quoted in. The engine's floor is
 * `max(253, estimate - margin)` at each side, so two nodes whose estimates
 * are one sat/vB apart still agree, while a feerate further below this
 * side's own view is refused.
 */
export const DEFAULT_CONVERSION_MARGIN_PER_KW = 250;

/**
 * The engine's context names a plain candidate `to-plain`; its later
 * contexts and the core's request say `to-bitcoin`. Records and the
 * request take this one spelling.
 */
export const conversionDirection = (
	direction: string
): lightning.ConversionDirection => {
	if (direction === 'to-plain' || direction === 'to-bitcoin')
		return 'to-bitcoin';
	if (direction === 'to-asset') return 'to-asset';
	throw Error('Unknown asset conversion direction');
};

/**
 * This attempt's splice role of the side the terms name by its opening
 * role. The engine orders the roles by `initiator === opener`, so the
 * opener initiates exactly when this side's two roles agree.
 */
export const spliceRole = (
	ctx: Pick<IAssetConversionContext, 'isOpener' | 'isInitiator'>,
	role: 'opener' | 'acceptor'
): Side =>
	(role === 'opener') === (ctx.isOpener === ctx.isInitiator)
		? 'initiator'
		: 'acceptor';

/**
 * The parent as the core's `OutPoint`: the context's txid is in display
 * order, `hash` in wire order.
 */
export const parentOutPoint = (
	ctx: Pick<IAssetConversionContext, 'parent'>
): asset.OutPoint => ({
	hash: Buffer.from(ctx.parent.txid, 'hex').reverse(),
	index: ctx.parent.outputIndex
});

/**
 * Whether a listing row's conversion holds its channel: an attempt a live
 * process keeps pending, one released or funded, or one the engine says
 * holds the channel. The giver's price and the taker's early refusals
 * read it alike.
 */
export const conversionInProgress = (
	status: IConversionStatus | undefined
): boolean =>
	!!status &&
	((status.state === 'pending' && !status.orphan) ||
		status.state === 'released' ||
		status.state === 'funded' ||
		status.held === true);

/** What an abandon keeps of its reason, which may be a peer's text. */
const MAX_REASON = 256;
const RELEASES = conversionNamespace + 'release/';
const ATTEMPTS = conversionNamespace + 'attempt/';
/** The quote use rows, each `<peer>/<quoteId>`, and the revert rows (#2151 T7c). */
const QUOTE_USES = conversionNamespace + 'quote/';
const USE = /^[0-9a-f]{66}\/[0-9a-f]{64}$/;
const REVERTS = conversionNamespace + 'revert/';
/** The engine's own text when it ends an attempt at a restart. */
export const CONVERSION_RESTART_REASON = 'Asset conversion ended by a restart';
/**
 * The states the first attach after a bind abandons: an attempt before
 * its funding signatures, which no member of this bind can be running yet.
 * `signed` and `abandoned` are never touched.
 *
 * `signed` means answered (#2151 T4a1): sign writes it before it answers
 * anything, and the engine may hold that answer, the giver's witnesses or
 * the taker's `[]`, and sends its `tx_signatures` only after it. A signed
 * attempt whose candidate was never released gets its abandon from the
 * engine's told pass, which repeats until answered; one released can
 * confirm, so nothing here may release its coins or delete its parts.
 *
 * `retained` is among them (#2151 T3b, section 7). A record a crash left
 * there, after retain's write and before the engine's own exits write,
 * has no drop in the engine, so only the sweep's one tell reaches it, and
 * a lost tell would keep the giver's coins and units reserved for good.
 * Ending it is safe under the condition T4a carries: its
 * `signConversionFunding` writes `signed`, in its tombstone-checking
 * transaction, before it answers anything, the taker's `[]` included, and
 * the engine asks every side's host before it signs the shared input and
 * sends no `tx_signatures` before that answer. So no `retained` record at
 * the first attach belongs to an attempt any of whose funding signatures
 * left: the step never releases a coin, nor deletes a part, of a
 * candidate that can confirm.
 */
const RESTART_ENDS: readonly ConversionAttemptRecord['state'][] = [
	'verified',
	'proposed',
	'prepared',
	'retained'
];

/**
 * Abandon's write: the record abandoned with `reason`, every part deleted
 * and the releases owed, in the caller's transaction. The record stays
 * until its releases are done and nothing names it (#2151 T7c): a part a
 * pending member call would write after this reads it and is refused.
 */
const abandonInTransaction = (
	tx: lightning.LightningStoreTransaction,
	record: Omit<ConversionAttemptRecord, 'state'>,
	reason: string
): void => {
	const abandoned: ConversionAttemptRecord = {
		...record,
		state: 'abandoned',
		reason: String(reason).slice(0, MAX_REASON)
	};
	tx.put(conversionAttemptKey(record.attempt), JSON.stringify(abandoned));
	// The candidate was dropped and can never confirm, so nothing the
	// attempt retained is needed again.
	for (const key of tx.keys(conversionAttemptKey(record.attempt) + '/'))
		tx.remove(key);
	tx.put(conversionReleaseKey(record.attempt), JSON.stringify({ version: 1 }));
};
/**
 * How many declined attempts are remembered, so that the tell which
 * follows each writes nothing. A channel runs one attempt at a time and
 * the tell follows its end at once; a restart, which empties the set,
 * leaves no verify pending.
 */
const DECLINED_KEPT = 1_024;

/** What the two terms members refuse with, beside the builder's texts. */
export const CONVERSION_VERIFY_TEXTS = {
	digest: 'Asset conversion terms digest differs from the terms',
	abandoned: 'Asset conversion attempt was abandoned',
	recorded: 'Asset conversion attempt is already recorded',
	noQuote: 'Asset conversion names no conversion quote of this peer',
	otherQuote: 'Asset conversion quote names another channel or direction',
	used: 'Asset conversion quote was used',
	expired: 'Asset conversion agreement has expired',
	takerOnly: 'Asset conversion quote is started only by its taker',
	differ: 'Asset conversion terms differ from the quote',
	tooFew: 'Asset conversion giver holds too few units to sell'
} as const;

/**
 * What a start gives the members that verify histories (#2151 T2b): its
 * `fetchProvenance` and, for a grouped asset, its group proof resolver.
 */
export interface ConversionVerification {
	fetchProvenance: lightning.FundingVerification['fetchProvenance'];
	groupProofResolver?: (groupKey: string) => Promise<Buffer>;
}

/** What the members read beside the store, linked once the host's payments exist. */
export interface ConversionLink {
	/** The book both kinds of quote are kept in. */
	quotes: lightning.QuoteBook;
	/** The bound node; undefined before the engine binds one. */
	node: () => IAssetNode | undefined;
	now?: () => bigint;
}

/** The conversion quote a call names, read once. */
interface NamedQuote {
	stored: lightning.StoredQuote;
	request: rfq.QuoteRequest;
}

/**
 * A store restored from a backup with any locator row converts no channel
 * (#2151 T7a, contract v1.1 section 3.4, Q5), as it opens none: it holds
 * no era state to run one, and a conversion there would sign funding from
 * a key store that may be behind. The two terms members are the ones every
 * conversion passes at both sides, so each refuses here first; a start
 * then fails with this text through the engine's decline.
 */
const restoredConversion = (store: lightning.LightningStore): void => {
	if (restoredStore(store))
		refuse(
			BeignetLightningErrorCode.Recovery,
			'A restored payout wallet cannot convert a channel'
		);
};

const validContext = (ctx: IAssetConversionContext): boolean => {
	try {
		conversionDirection(ctx.direction);
	} catch {
		return false;
	}
	return (
		typeof ctx.channelId === 'string' &&
		/^[0-9a-f]{64}$/.test(ctx.channelId) &&
		Buffer.isBuffer(ctx.attempt) &&
		ctx.attempt.length === 32 &&
		typeof ctx.peer === 'string' &&
		/^[0-9a-f]{66}$/.test(ctx.peer)
	);
};

/**
 * The conversion surface of the wallet host (#2151). It answers from its
 * store before a start too: after a restart the engine tells an attempt's
 * end from its constructor, before any wallet is attached. Later members
 * join this class in the PR that implements and tests each.
 */
export class DualConversionHost {
	private wallet: AssetLightningWallet | undefined;
	/** The attach the running pass belongs to: a detach ends it. */
	private session: object | undefined;
	private linked: ConversionLink | undefined;
	/** Attempts whose verify declined, oldest first: their tells write nothing. */
	private readonly declined = new Set<string>();
	/** By channel, the last decline text of a terms member: a start's own reason. */
	private readonly kept = new Map<string, string>();
	/** The group of each asset ID the wallet's records carried at the last read, null for none. */
	private readonly groups = new Map<string, string | null>();
	/** A node was bound and no attach has run since: the next one ends what a restart left. */
	private fresh = false;
	/** The verification options of the attached start: prepare needs them. */
	private verification: ConversionVerification | undefined;
	/**
	 * By attempt, how many cancel calls with a wallet are in flight
	 * (#2151 T4b1, section 5 rule 4): a call whose engine flight timed out
	 * at 15 s can still hold the wallet lock, about to replace or release
	 * the stored answer a store-only answer would hand out.
	 */
	private readonly cancelling = new Map<string, number>();
	/** The attached start's reporter, which the revert's pass says to (#2151 T4b2). */
	private passReport: ((error: unknown) => void) | undefined;
	/**
	 * What the revert's pass said in this process, by marker and kind (S1):
	 * a pass runs at every block, and a failure or a refusal is said once.
	 */
	private readonly revertSaid = new Set<string>();
	/** The settle pass running (#2151 T4b3, N5): one at a time in the process. */
	private settling: Promise<void> | undefined;
	/** What the settle pass said in this process, by row and kind. */
	private readonly settleSaid = new Set<string>();
	/** The restored import running (#2151 T7b): one at a time in the process. */
	private importing: Promise<void> | undefined;
	/** What the restored import said in this process, by row and kind. */
	private readonly importSaid = new Set<string>();
	/** The re-anchor running (#240): one at a time in the process. */
	private reanchoring: Promise<void> | undefined;
	/** What the re-anchor said in this process, by row. */
	private readonly reanchorSaid = new Set<string>();
	/** The closed pass running (#240): one at a time in the process. */
	private closing: Promise<void> | undefined;
	/** What the closed pass said in this process, by row. */
	private readonly closedSaid = new Set<string>();
	/**
	 * The registry (#2151 T7c, section 3): by attempt, and by the use key a
	 * verify's quote has, the calls in flight of the eight members that run
	 * before a release, from entry to settlement (the host's own promise,
	 * which outlives the engine's 15 s). The prune spares what it names. Per
	 * attempt, so a call that never settles keeps only its own rows; on the
	 * host, not the session, so a re-bind keeps the old bind's stray calls.
	 */
	private readonly flights = new Map<string, number>();
	/** What the prune said in this process, by kind (#2151 T7c). */
	private readonly pruneSaid = new Set<string>();

	constructor(
		private readonly store: lightning.LightningStore,
		readonly policy: { readonly feerateMarginPerKw: number },
		private readonly onError?: (error: unknown) => void
	) {}

	/**
	 * Records the attempt as abandoned, deletes its parts and owes its
	 * releases, all in the call before its first await: the engine's tell
	 * then lands on disk while the wallet lock is held, and before any
	 * start. Only the releases wait for the lock.
	 */
	async abandonConversion(
		ctx: IAssetConversionContext,
		reason: string
	): Promise<void> {
		if (!validContext(ctx)) throw Error('Invalid asset conversion context');
		const attempt = ctx.attempt.toString('hex');
		const owed = this.store.transaction((tx) => {
			const record = readConversionAttempt(tx, attempt);
			if (
				record &&
				(record.channelId !== ctx.channelId || record.peer !== ctx.peer)
			)
				throw Error('Cannot abandon another conversion attempt');
			// A verify that declined wrote nothing, and owes nothing: its
			// tell writes nothing either, so a peer's starts cost no disk.
			if (!record && this.declined.delete(attempt)) return false;
			// After a revert (#2151 T4b2, N8) the engine never names the id
			// (EXT:698), and abandon's write would delete `exits`, the
			// withdrawal receipts the late settle reads: nothing is written.
			if (
				record?.state === 'signed' &&
				record.finalDigest !== undefined &&
				conversionReverted(tx, record.finalDigest)
			)
				return false;
			// A repeat keeps the first reason, and any release still owed.
			if (record?.state !== 'abandoned')
				abandonInTransaction(
					tx,
					record ?? {
						version: 1,
						attempt,
						channelId: ctx.channelId,
						peer: ctx.peer,
						isInitiator: ctx.isInitiator,
						isOpener: ctx.isOpener,
						direction: conversionDirection(ctx.direction),
						parent: ctx.parent
					},
					reason
				);
			return tx.get(conversionReleaseKey(attempt)) !== undefined;
		});
		const wallet = this.wallet;
		if (owed && wallet) await this.release(wallet, attempt);
	}

	/**
	 * The host bound a node: the next attach abandons every attempt a
	 * process before this bind left short of its funding signatures. Not
	 * called when the host is handed the node it already has.
	 */
	bound(): void {
		this.fresh = true;
	}

	/**
	 * Takes the wallet of a start and makes the releases earlier abandons
	 * owe, one marker at a time. Resolves when that pass ends, and never
	 * rejects: a failure goes to `onError` and its marker waits for the next
	 * attach or abandon. It runs at every start, and a node stays bound
	 * across a service's close and the next start, so the step that ends
	 * what a restart left runs only at the first attach after `bound()`,
	 * before this returns and before the pass lists its markers. The start's
	 * `verification` options are kept for prepare, which verifies histories.
	 */
	attach(
		wallet: AssetLightningWallet,
		onError?: (error: unknown) => void,
		verification?: ConversionVerification
	): Promise<void> {
		const session = {};
		this.session = session;
		this.wallet = wallet;
		this.verification = verification;
		const report = (error: unknown): void => (onError ?? this.onError)?.(error);
		this.passReport = report;
		if (this.fresh) {
			// Cleared first, so a fault leaves no later attach of this bind
			// able to abandon an attempt it runs: the dead ones wait for the
			// next bind.
			this.fresh = false;
			this.endedByRestart(report);
			// The prune (#2151 T7c, section 3), in the same turn, after the
			// step and before the pass lists its markers: the step's own
			// tombstones carry their markers from the step's transaction,
			// so rule 2 spares them until a later run. A fault in it is said
			// and never costs the step, whose transaction has committed.
			this.prune();
		}
		return (async (): Promise<void> => {
			let listed = false;
			try {
				const owed = this.store.transaction((tx) =>
					tx.keys(RELEASES).map((key) => key.slice(RELEASES.length))
				);
				listed = true;
				for (const attempt of owed) {
					// A detach lets the marker in hand finish and takes no new one.
					if (this.session !== session) return;
					try {
						await this.release(wallet, attempt);
					} catch (error) {
						report(error);
					}
				}
			} catch (error) {
				report(error);
			}
			// Then the reverts' wallet half (#2151 T4b2, section 4), after the
			// abandons' releases. A store this pass could not list was said
			// once: the reverts wait for the next attach or resume().
			if (listed) await this.reverts(wallet, session);
		})();
	}

	/** The service closed: an abandon is answered from the store alone again. */
	detach(): void {
		this.session = undefined;
		this.wallet = undefined;
		this.verification = undefined;
		this.passReport = undefined;
	}

	/**
	 * Gives the members the quote book and the node, once the host's
	 * payments exist. Until then, and until a wallet is attached, a terms
	 * member declines `NotReady`. The book keeps its quotes in this host's
	 * store: a verify spends its quote in the transaction of its use row.
	 */
	link(link: ConversionLink): void {
		if (link.quotes.store !== this.store)
			throw Error("A conversion host's quote book must use the host's store");
		this.linked = link;
	}

	/**
	 * The initiator's terms of a conversion under the quote
	 * `request.reference` names: a conversion quote of `ctx.peer` for this
	 * channel and direction, unused and unexpired, built by
	 * `conversionTermsOf`. Writes nothing. A throw declines the start, and
	 * its text is kept for the channel (`takeKept`).
	 */
	async conversionTerms(
		ctx: Omit<IAssetConversionTermsContext, 'attempt'>,
		request: { reference: Buffer }
	): Promise<IAssetConversionTerms> {
		try {
			// A restored store only recovers (#2151 T7a, contract v1.1 section
			// 3.4): first, inside the try, so the start keeps this text as it
			// keeps each decline.
			restoredConversion(this.store);
			const { quotes } = this.ready();
			const reference =
				Buffer.isBuffer(request?.reference) && request.reference.length === 32
					? request.reference.toString('hex')
					: '';
			const named = this.namedQuote(quotes, ctx, reference);
			return conversionTermsOf(
				ctx,
				ctx.facts,
				named.stored,
				this.ledgerFor(ctx)
			);
		} catch (error) {
			this.kept.set(String(ctx?.channelId), textOf(error));
			throw error;
		}
	}

	/**
	 * Confirms terms at either side: true only when every check passes, in
	 * order, and the attempt is then recorded `verified` with its terms
	 * and its quote marked used, and spent in the book (#251), in one
	 * transaction: a used quote no longer counts toward its peer's live
	 * quotes, and the book keeps it until it expires. The first check that
	 * fails declines: its text goes to `onError` (`ConversionRefused`) and
	 * is kept for the channel, nothing is written, and, but for a record of
	 * the attempt, the attempt's tell will write nothing either. A store
	 * fault in that last transaction rejects instead.
	 *
	 * The checks: a node, a wallet and a sound context; the digest is the
	 * terms'; no record of the attempt; the terms' reference names a
	 * conversion quote of `ctx.peer` for this channel and direction, unused,
	 * unexpired, and, where this side took it, only while this side starts;
	 * the terms are the ones the quote, the facts and this side's ledger
	 * build; and a giver to an asset holds the units it sells (a snapshot:
	 * a later step reserves them).
	 */
	async verifyConversionTerms(
		ctx: IAssetConversionTermsContext,
		terms: IAssetConversionTerms,
		digest: Buffer
	): Promise<boolean> {
		const x = CONVERSION_VERIFY_TEXTS;
		const attempt = Buffer.isBuffer(ctx?.attempt)
			? ctx.attempt.toString('hex')
			: '';
		// Counted from its entry with the quote it names (#2151 T7c): its
		// only await, the giver's asset read to an asset, lies between
		// check 3, after which it writes over an absent record, and check
		// 7, which reads the use row with no look at the book.
		const landed = this.flight(
			attempt,
			conversionQuoteUseKey(
				String(ctx?.peer),
				String(terms?.agreement?.reference)
			)
		);
		let check = 1;
		try {
			// Check 1's first step (#2151 T7a): a restored store converts no
			// channel, at either side, so it declines with this text.
			restoredConversion(this.store);
			const { quotes, wallet } = this.ready();
			if (!validContext(ctx) || !ctx.facts || typeof ctx.facts !== 'object')
				throw Error('Invalid asset conversion context');
			check = 2;
			const bytes = JSON.stringify(terms);
			// A second line behind the engine's own hash of the bytes.
			if (
				!Buffer.isBuffer(digest) ||
				!conversionTermsDigest(bytes).equals(digest)
			)
				refuse(BeignetLightningErrorCode.ConversionRefused, x.digest);
			check = 3;
			const recorded = this.store.transaction((tx) =>
				recordedText(tx, attempt)
			);
			if (recorded)
				refuse(BeignetLightningErrorCode.ConversionRefused, recorded);
			check = 4;
			const named = this.namedQuote(
				quotes,
				ctx,
				String(terms?.agreement?.reference)
			);
			const giver = named.stored.origin === 'local';
			// A quote is its taker's price until its taker starts it: the
			// giver cannot choose the moment.
			if (!giver && !ctx.isInitiator)
				refuse(BeignetLightningErrorCode.ConversionRefused, x.takerOnly);
			check = 5;
			const ledger = this.ledgerFor(ctx);
			const built = JSON.stringify(
				conversionTermsOf(ctx, ctx.facts, named.stored, ledger)
			);
			if (built !== bytes)
				refuse(BeignetLightningErrorCode.ConversionRefused, x.differ);
			// What the trade reads later, kept on the record: the book lets
			// the quote go within minutes, and to bitcoin the ledger moves on.
			const rate = lightning.quoteAssetRate(
				named.request,
				rfq.decodeAccept(Buffer.from(named.stored.accept, 'hex'))
			);
			const takerUnits =
				ledger &&
				takenUnits(
					ledger,
					terms.units.issuances[0].assetId,
					terms.giver === (ctx.isOpener ? 'opener' : 'acceptor')
				);
			check = 6;
			if (giver && ctx.direction === 'to-asset') {
				const issuance = terms.units.issuances[0];
				const records = await this.readAssets(wallet);
				const group = records.find(
					(r) => r.assetId === issuance.assetId
				)?.groupKey;
				try {
					selectAssets(
						records,
						[
							{
								assetId: Buffer.from(issuance.assetId, 'hex'),
								amount: BigInt(issuance.amount)
							}
						],
						group === undefined ? undefined : Buffer.from(group, 'hex'),
						conversionReservation(attempt)
					);
				} catch {
					refuse(BeignetLightningErrorCode.ConversionRefused, x.tooFew);
				}
			}
			check = 7;
			const declined = this.store.transaction(
				(tx): { text: string; feeds: boolean } | undefined => {
					// An abandon may have landed while this waited for the
					// wallet's assets: its tombstone stands.
					const again = recordedText(tx, attempt);
					if (again) return { text: again, feeds: false };
					if (readConversionQuoteUse(tx, ctx.peer, named.stored.id))
						return { text: x.used, feeds: true };
					const record: ConversionAttemptRecord = {
						version: 1,
						attempt,
						channelId: ctx.channelId,
						peer: ctx.peer,
						isInitiator: ctx.isInitiator,
						isOpener: ctx.isOpener,
						direction: conversionDirection(ctx.direction),
						parent: ctx.parent,
						state: 'verified',
						reference: named.stored.id,
						termsDigest: digest.toString('hex'),
						role: giver ? 'giver' : 'taker',
						rate: {
							coefficient: String(rate.coefficient),
							scale: rate.scale
						},
						...(takerUnits !== undefined && {
							takerUnits: String(takerUnits)
						})
					};
					tx.put(conversionAttemptKey(attempt), JSON.stringify(record));
					tx.put(conversionTermsKey(attempt), bytes);
					tx.put(
						conversionQuoteUseKey(ctx.peer, named.stored.id),
						JSON.stringify({ version: 1, attempt })
					);
					// Over with its use, at either side (#251). A quote the book
					// let go since check 4 has nothing to spend.
					quotes.spendIn(
						tx,
						Buffer.from(ctx.peer, 'hex'),
						Buffer.from(named.stored.id, 'hex')
					);
					return undefined;
				}
			);
			if (!declined) return true;
			this.decline(ctx, attempt, declined.text, declined.feeds);
			return false;
		} catch (error) {
			if (check === 7) throw error;
			// A record of the attempt keeps its own end: its tell must reach it.
			this.decline(ctx, attempt, error, check !== 3);
			return false;
		} finally {
			landed();
		}
	}

	/**
	 * This side's half of a verified conversion (#2151 T2a), asked once per
	 * attempt by the engine: the giver's units, coins and fee, the taker's
	 * nothing, each with fresh keys. In order: a sound context, a wallet and
	 * a node; the record of this attempt, its context and terms, under the
	 * state rule (`proposed` answers its stored proposal again and reserves
	 * nothing); to bitcoin the ledger and N1 again; the keys. The giver
	 * then reads the record under the same rule inside the wallet lock,
	 * reserves its units and coins under the attempt's tag and writes the
	 * proposal and the `proposed` record, all in that one lock hold, so an
	 * abandon or an overlapping call comes wholly before or after it; a
	 * failure there releases the tag only when this call reserved. The
	 * taker writes its empty proposal alone. Every refusal but `NotReady`
	 * is `ConversionRefused`, said to `onError` with its cause.
	 */
	async proposeConversion(
		ctx: IAssetConversionContext,
		terms: IAssetConversionTerms
	): Promise<Buffer> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		const { wallet } = this.ready();
		const x = CONVERSION_PROPOSE_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const attempt = ctx.attempt.toString('hex');
		const landed = this.flight(attempt);
		try {
			const owner: Side = ctx.isInitiator ? 'initiator' : 'acceptor';
			const direction = conversionDirection(ctx.direction);
			const read = this.store.transaction(
				(tx): { replay: Buffer } | { record: ConversionAttemptRecord } => {
					const record = readConversionAttempt(tx, attempt);
					if (
						!record ||
						record.channelId !== ctx.channelId ||
						record.peer !== ctx.peer ||
						record.isInitiator !== ctx.isInitiator ||
						record.isOpener !== ctx.isOpener ||
						record.direction !== direction ||
						!sameParent(record.parent, ctx.parent)
					)
						refuse(code, x.context);
					const replay = proposalState(tx, record!);
					if (replay) return { replay };
					const sent = JSON.stringify(terms);
					if (
						tx.get(conversionTermsKey(attempt)) !== sent ||
						conversionTermsDigest(sent).toString('hex') !==
							record!.termsDigest ||
						(spliceRole(ctx, terms.giver) === owner) !==
							(record!.role === 'giver')
					)
						refuse(code, x.terms);
					return { record: record! };
				}
			);
			if ('replay' in read) return read.replay;
			const { record } = read;
			const giver = record.role === 'giver';
			const toAsset = direction === 'to-asset';
			if (!toAsset) {
				const issuance = Buffer.from(terms.units.issuances[0].assetId, 'hex');
				conversionLedgerAt(
					this.conversionLedger(ctx.channelId),
					ctx.parent.stateNumber,
					issuance
				);
				// N1 at both sides, before any key or reservation.
				const parent = ctx.parent.txid + ':' + ctx.parent.outputIndex;
				if (
					!conversionProofsFit(
						'to-bitcoin',
						await this.historyBytesAt(wallet, parent)
					)
				)
					refuse(code, x.proofs);
			}
			const next = async (): Promise<tapgarden.KeyRecord> =>
				tapgarden.keyRecord(await wallet.keys.deriveNextKey(212));
			const joint = await next();
			const payout = toAsset ? await next() : undefined;
			const script = giver ? await next() : undefined;
			const anchor = giver ? await next() : undefined;
			const proposal = (
				half: Pick<ConversionProposal, 'group' | 'inputs' | 'outputs'>
			): ConversionProposal => ({
				version: 1,
				attempt,
				channelId: ctx.channelId,
				termsDigest: record.termsDigest!,
				owner,
				role: giver ? 'giver' : 'taker',
				jointKey: ownedScript(joint).subarray(1).toString('hex'),
				...(payout && { payoutKey: ownedScript(payout).toString('hex') }),
				...(half.group !== undefined && { group: half.group }),
				inputs: half.inputs,
				outputs: half.outputs
			});
			const plan = (
				made: ConversionProposal,
				rest: Pick<
					ConversionLocalPlan,
					'changeKey' | 'selected' | 'psbt' | 'fee'
				>
			): ConversionLocalPlan => ({
				version: 1,
				attempt,
				channelId: ctx.channelId,
				peer: ctx.peer,
				owner,
				role: made.role,
				direction,
				proposal: made,
				joint,
				...(payout && { payout }),
				...(script &&
					anchor &&
					(toAsset
						? { changeScript: script, changeAnchor: anchor }
						: { withdrawalScript: script, withdrawalAnchor: anchor })),
				...(rest.changeKey !== undefined && { changeKey: rest.changeKey }),
				selected: rest.selected,
				...(rest.psbt !== undefined && { psbt: rest.psbt }),
				...(rest.fee !== undefined && { fee: rest.fee })
			});
			// The taker adds no coin and no output, and reserves nothing.
			if (!giver)
				return this.store.transaction((tx) =>
					writeProposed(
						tx,
						attempt,
						plan(proposal({ inputs: [], outputs: [] }), { selected: [] })
					)
				);
			return await wallet.lock('wallet', async () => {
				// The state rule again, inside the hold that reserves: an
				// overlapping call that proposed first is answered from its
				// record, and one past the proposal refuses, before either
				// reserves anything.
				const again = this.store.transaction((tx) => {
					const now = readConversionAttempt(tx, attempt);
					return now ? proposalState(tx, now) : refuse(code, x.context);
				});
				if (again) return again;
				const tag = conversionReservation(attempt);
				const held = { reserved: false };
				try {
					const coin = await giverCoin({
						wallet,
						listAssets: () => this.readAssets(wallet),
						direction,
						owner,
						tag,
						terms,
						script: script!,
						anchor: anchor!,
						held
					});
					const made = proposal(coin);
					return this.store.transaction((tx) =>
						writeProposed(
							tx,
							attempt,
							plan(made, {
								changeKey: coin.changeKey,
								selected: coin.selected,
								psbt: coin.psbt,
								fee: String(coin.fee)
							})
						)
					);
				} catch (error) {
					// Only what this call reserved: an overlapping call's
					// reservations under the same tag are that call's. Each
					// release is tried and this call's own refusal is thrown:
					// what a failed release leaves held waits for the
					// attempt's abandon, whose marker releases by the tag.
					if (held.reserved)
						for (const release of [
							(): Promise<void> | undefined =>
								wallet.anchor.releaseFunding?.(tag),
							(): Promise<void> | undefined =>
								wallet.stores.assets.releaseAssets?.(tag)
						])
							try {
								await release();
							} catch (failure) {
								try {
									this.onError?.(failure);
								} catch {
									// A reporter that fails changes no answer.
								}
							}
					throw error;
				}
			});
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * The layout both proposals describe (#2151 T2b), the same at both
	 * hosts: a pure function of the pair, the stored terms, record and
	 * local plan, the engine's facts and, to bitcoin, this host's own
	 * parent at N. Writes nothing; refuses an abandoned attempt. Every
	 * refusal but `NotReady` is `ConversionRefused`, said to `onError`.
	 */
	async describeConversion(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin
	): Promise<IAssetConversionDescription> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		const { wallet } = this.ready();
		const landed = this.flight(ctx.attempt.toString('hex'));
		try {
			const { layout } = await this.layout(
				wallet,
				ctx,
				proposals,
				bitcoin,
				Buffer.alloc(32)
			);
			return layout.description;
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * The plan over the layout the engine checked and hashed (#2151 T2b):
	 * describe's request with T0's terms digest the engine's layout digest
	 * (never the record's terms digest), T0's plan over it, then in one
	 * transaction the pair and the binding written and the attempt
	 * `prepared`. Its consent, authorize and finalize each answer once,
	 * under the wallet lock and after the tombstone read, from the part
	 * they write. Needs the start's verification options, else `NotReady`.
	 */
	async prepareConversion(
		ctx: IAssetConversionContext,
		proposals: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin,
		layoutDigest: Buffer
	): Promise<IAssetConversionPlan> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		const { wallet } = this.ready();
		const verification =
			this.verification ??
			refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		const code = BeignetLightningErrorCode.ConversionRefused;
		const attempt = ctx.attempt.toString('hex');
		const landed = this.flight(attempt);
		try {
			if (!Buffer.isBuffer(layoutDigest) || layoutDigest.length !== 32)
				refuse(code, CONVERSION_PLAN_TEXTS.layoutDigest);
			const digest = Buffer.from(layoutDigest);
			const { local, layout } = await this.layout(
				wallet,
				ctx,
				proposals,
				bitcoin,
				digest,
				true
			);
			const plan = await lightning.prepareConversionFunding(layout.request, {
				context: wallet.freighter.verifierContext(),
				fetchProvenance: verification.fetchProvenance,
				resolveGroupProof: verification.groupProofResolver
					? async (key): Promise<proof.File> =>
							proof.decodeFile(await verification.groupProofResolver!(hex(key)))
					: undefined,
				isAnchorUnspent: wallet.chain.isAnchorUnspent.bind(wallet.chain)
			});
			this.store.transaction((tx) => {
				const record =
					requireLiveConversion(tx, attempt) ??
					refuse(code, CONVERSION_PROPOSE_TEXTS.context);
				if (record.state !== 'proposed')
					refuse(code, CONVERSION_PROPOSE_TEXTS.past);
				tx.put(
					conversionPartKey(attempt, 'paired'),
					base64(pack(proposals.map((raw) => base64(Buffer.from(raw)))))
				);
				tx.put(
					conversionPartKey(attempt, 'binding'),
					base64(
						pack({
							version: 1,
							layoutDigest: hex(digest),
							planDigest: hex(plan.layoutDigest),
							minimumDepth: bitcoin.minimumDepth,
							lockTime: bitcoin.lockTime,
							fundingKeys: bitcoin.fundingKeys.map((key) => hex(key)),
							fundingIndex: layout.request.outputs.findIndex(
								(o) => o.role === 'funding'
							)
						})
					)
				);
				// To bitcoin, the parent this host enrolled at N, which the exit
				// members read as a part and never load again (#2151 T3a).
				if (layout.parent)
					tx.put(
						conversionPartKey(attempt, 'parent'),
						conversionJson(conversionParentPart(layout.parent))
					);
				tx.put(
					conversionAttemptKey(attempt),
					JSON.stringify({ ...record, state: 'prepared' })
				);
			});
			const made = conversionPlan({
				wallet,
				store: this.store,
				attempt,
				direction: conversionDirection(ctx.direction),
				owner: ctx.isInitiator ? 'initiator' : 'acceptor',
				local,
				plan,
				layoutDigest: digest,
				...(layout.parent && { parent: layout.parent }),
				outpoint: parentOutPoint(ctx)
			});
			// Each call's refusal is said to onError as a member's is.
			const guarded = <T>(call: () => Promise<T>): Promise<T> =>
				call().catch((error: unknown) => this.refused(error));
			return {
				digest: made.digest,
				consent: () => guarded(() => made.consent()),
				authorize: (consents) => guarded(() => made.authorize(consents)),
				finalize: (consents, authorizations) =>
					guarded(() => made.finalize(consents, authorizations))
			};
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * This side's share of the conversion's exits (#2151 T3a), once per
	 * attempt, inside the wallet lock since it signs with the attempt's fresh
	 * joint key: the exit scope, then a stored `exit-share` answers byte for
	 * byte; else the share (to an asset both candidate holders' joint
	 * commitment digests at N, to bitcoin an acknowledgment that signs
	 * nothing), then in one transaction the tombstone read, the state still
	 * an exit state and the part put unless one is there, the first then
	 * standing and answered. Every refusal but `NotReady` is
	 * `ConversionRefused`, said to `onError` with its cause.
	 */
	async signConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews
	): Promise<Buffer> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		const { wallet } = this.ready();
		const landed = this.flight(ctx.attempt.toString('hex'));
		try {
			return await wallet.lock('wallet', async () => {
				const scope = exitScope(this.store, ctx, views);
				const key = conversionPartKey(scope.attempt, 'exit-share');
				const kept = this.store.transaction((tx) => tx.get(key));
				if (kept !== undefined) return unbytes(kept);
				const share = await exitShare(scope, ctx, (sigHash) =>
					wallet.keys.signVirtualTx({
						key: tapgarden.keyFromRecord(scope.local.joint),
						sigHash
					})
				);
				const first = this.store.transaction((tx) => {
					exitWritable(tx, scope.attempt);
					const was = tx.get(key);
					if (was === undefined) tx.put(key, base64(share));
					return was;
				});
				return first === undefined ? share : unbytes(first);
			});
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * Both exit shares checked, and the evidence the engine builds the
	 * candidate's commitments from (#2151 T3a). No wallet lock: it uses no
	 * key and reserves nothing. The exit scope; two shares, ours byte-equal
	 * to the `exit-share` part; a stored `exit-evidence` answers only a call
	 * whose two shares hash to the digests it keeps (N3); else the evidence,
	 * then in one transaction as sign's the part, where a part already there
	 * answers only the same two shares (N10). The answer is always the
	 * part's evidence as unpacked, so a replay is the same object.
	 */
	async verifyConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		shares: AssetOpenPair<Buffer>
	): Promise<IAssetConversionExitEvidence> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		this.ready();
		const x = CONVERSION_EXIT_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const landed = this.flight(ctx.attempt.toString('hex'));
		try {
			const scope = exitScope(this.store, ctx, views);
			if (
				!Array.isArray(shares) ||
				shares.length !== 2 ||
				!shares.every((share) => Buffer.isBuffer(share))
			)
				refuse(code, x.share);
			const pair: [Buffer, Buffer] = [
				Buffer.from(shares[0]),
				Buffer.from(shares[1])
			];
			const digests = shareDigests(pair);
			const shareKey = conversionPartKey(scope.attempt, 'exit-share');
			const key = conversionPartKey(scope.attempt, 'exit-evidence');
			const read = this.store.transaction((tx) => ({
				own: tx.get(shareKey),
				kept: tx.get(key)
			}));
			const own = read.own === undefined ? undefined : unbytes(read.own);
			if (!own?.equals(pair[ctx.isInitiator ? 0 : 1])) refuse(code, x.local);
			// A stored part is bound to the two shares it was made from.
			const answer = (raw: string): IAssetConversionExitEvidence => {
				const part = unpack<ExitEvidencePart>(unbytes(raw));
				if (part.shares[0] !== digests[0] || part.shares[1] !== digests[1])
					refuse(code, x.share);
				return part.evidence;
			};
			if (read.kept !== undefined) return answer(read.kept);
			const raw = base64(
				pack({
					shares: digests,
					evidence: exitEvidence(scope, ctx, pair, own!)
				} satisfies ExitEvidencePart)
			);
			const first = this.store.transaction((tx) => {
				exitWritable(tx, scope.attempt);
				const was = tx.get(key);
				if (was === undefined) tx.put(key, raw);
				return was;
			});
			return answer(first ?? raw);
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * Both branches of the conversion's exits as the engine retains them,
	 * and to bitcoin the buyer's withdrawal receipts (#2151 T3b, contract
	 * v1.2 sections 5 and 6). No wallet lock: it uses no key and reserves
	 * nothing. The exit scope; the `exit-evidence` part, without which no
	 * share was verified (N3); a stored `exits` part answers only an
	 * `exact` with its commitments; else `exact` checked, then the receipt
	 * built from the views, `exact`, the evidence and the parts, never from
	 * the engine's store; then in one transaction the tombstone read and,
	 * from `prepared`, the part put with the record `retained` and its final
	 * digest, while a later state answers the part already there. The
	 * answer is always the part's parse, so a replay is byte for byte.
	 */
	async retainConversionExits(
		ctx: IAssetConversionContext,
		views: IAssetConversionHostExitViews,
		exact: ConversionExactCommitments
	): Promise<IAssetConversionExitReceipt> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		this.ready();
		const x = CONVERSION_EXIT_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const landed = this.flight(ctx.attempt.toString('hex'));
		try {
			const scope = exitScope(this.store, ctx, views);
			const key = conversionPartKey(scope.attempt, 'exits');
			const read = this.store.transaction((tx) => ({
				evidence: tx.get(conversionPartKey(scope.attempt, 'exit-evidence')),
				kept: tx.get(key)
			}));
			// Nothing is retained before both shares were verified (N3).
			if (read.evidence === undefined) refuse(code, x.frozen);
			const given = exactHex(exact);
			// A stored receipt answers only the commitments it was made from.
			const answer = (raw: string): IAssetConversionExitReceipt => {
				const receipt = readConversionJson<IAssetConversionExitReceipt>(raw);
				for (const b of ['parent', 'candidate'] as const)
					if (
						receipt[b].localCommitment !== given[b].local ||
						receipt[b].remoteCommitment !== given[b].remote
					)
						refuse(code, x.exact);
				return receipt;
			};
			if (read.kept !== undefined) return answer(read.kept);
			const evidence = unpack<ExitEvidencePart>(
				unbytes(read.evidence!)
			).evidence;
			const commitments = exactCommitments(scope, exact, evidence);
			const raw = conversionJson(
				exitReceipt(
					scope,
					ctx,
					commitments,
					evidence,
					scope.toAsset ? [] : withdrawalReceipts(scope, ctx)
				)
			);
			const first = this.store.transaction((tx) => {
				const record =
					requireLiveConversion(tx, scope.attempt) ??
					refuse(code, CONVERSION_PROPOSE_TEXTS.context);
				const was = tx.get(key);
				// A retain that wrote first stands, and is answered.
				if (was !== undefined && EXIT_STATES.includes(record.state)) return was;
				if (record.state !== 'prepared') refuse(code, x.frozen);
				tx.put(key, raw);
				tx.put(
					conversionAttemptKey(scope.attempt),
					JSON.stringify({
						...record,
						state: 'retained',
						finalDigest: hex(scope.views.finalDigest)
					})
				);
				return undefined;
			});
			return answer(first ?? raw);
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * This side's witnesses of the conversion's candidate funding (#2151
	 * T4a1, contract v1.1 section 3), once per attempt: the giver's for its
	 * own coins and anchors, the taker's `[]`. The giver runs inside the
	 * wallet lock, its tombstone read in the scope there; the taker takes
	 * none (S3). In order: the scope (the record `retained`, or `signed`
	 * for a replay, and the final digest its own); the frozen funding; a
	 * replay answers the stored part; the agreement unexpired; at the giver
	 * its coins and units still reserved and its inputs unspent, one
	 * signing of its own inputs over a PSBT built from the frozen candidate
	 * and every stack checked; then one transaction writes the record
	 * `signed` with the part, and only then does it answer. Every refusal
	 * but `NotReady` is `ConversionRefused`, said to `onError`.
	 */
	async signConversionFunding(
		ctx: IAssetConversionContext,
		finalDigest: Buffer,
		unsigned: Transaction,
		indices: number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]> {
		if (!validContext(ctx))
			return this.refused(Error('Invalid asset conversion context'));
		const { wallet } = this.ready();
		const landed = this.flight(ctx.attempt.toString('hex'));
		try {
			const attempt = ctx.attempt.toString('hex');
			// The taker's lockless path (S3): it signs and reserves nothing,
			// and is asked only after the giver's tx_signatures, within the
			// engine's 15 s, so a wallet lock held elsewhere would fail it.
			// Its one write is atomic against abandon's, whichever lands first.
			const role = this.store.transaction(
				(tx) => readConversionAttempt(tx, attempt)?.role
			);
			const answer = (): Promise<Buffer[][]> =>
				this.fundingAnswer(
					wallet,
					ctx,
					finalDigest,
					unsigned,
					indices,
					prevouts
				);
			return role === 'taker'
				? await answer()
				: await wallet.lock('wallet', answer);
		} catch (error) {
			return this.refused(error);
		} finally {
			landed();
		}
	}

	/**
	 * The released candidate at the lock depth (#2151 T4a2, contract v1.2
	 * section 4), asked before this side's own lock and again after every
	 * restart: the lock before the adoption, regtest, not restored, the
	 * attempt `signed` and the context its, the candidate buried in the
	 * context's block, then its proofs. To an asset, at both sides, the
	 * funding bundle against the funding output and the giver's change;
	 * to bitcoin the parent's joint records, and at the giver its
	 * withdrawal receipts. It writes nothing, and refuses only a fault: a
	 * refusal of a confirmed candidate strands the channel. Every refusal
	 * but `NotReady` is `ConversionRefused`, said to `onError`.
	 */
	async verifyConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void> {
		const { wallet } = this.ready();
		try {
			await verifyConversionLock(wallet, this.store, ctx);
		} catch (error) {
			return this.refused(error);
		}
	}

	/**
	 * The conversion's outcome at the adoption block (#2151 T4a2, section
	 * 5), asked until `conversion-confirmed` is on disk, inside the wallet
	 * lock: verify's checks under the adopted lock, then `digest/` staged,
	 * the asset store written, the block checked again, and `digest/`
	 * confirmed with the `era/` head. To an asset the giver spends its
	 * selected units and imports the funding watch-only and its change; the
	 * taker imports the funding watch-only. To bitcoin both mark the
	 * parent's joint records spent and the giver imports its withdrawal.
	 * The record stays `signed`, and only the giver's cancel tag is released,
	 * after the commit (#2151 T4b2, section 6): a release that fails is said,
	 * and the revert's pass makes it.
	 */
	async confirmConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void> {
		const { wallet } = this.ready();
		try {
			await confirmConversionLock(wallet, this.store, ctx, (error) =>
				this.say(error)
			);
		} catch (error) {
			return this.refused(error);
		}
	}

	/**
	 * The adopted candidate left the chain (#2151 T4a2, section 6), asked at
	 * every start and observation for good, inside the wallet lock: what
	 * confirm imported at that block is quarantined and `digest/` marked
	 * retracted (and the `era/` head `reconciling`), keeping whether confirm
	 * came. Nothing is deleted or undone. A record it cannot find gets the
	 * mark only.
	 */
	async retractConversionFunding(
		ctx: IAssetConversionFundingConfirmation
	): Promise<void> {
		const { wallet } = this.ready();
		try {
			await retractConversionLock(wallet, this.store, ctx);
		} catch (error) {
			return this.refused(error);
		}
	}

	/**
	 * The giver's cancel of its released candidate (#2151 T4b1, contract
	 * v1.2): a bitcoin-only transaction spending its reserved coins, and
	 * confirmed wallet coins only when they fall short, back to its own
	 * wallet, signed and kept as the attempt's `cancel` part before it
	 * answers, never broadcast. Inside the wallet lock, since it freezes and
	 * signs. A re-ask replays the stored answer while it still meets the
	 * context, and otherwise signs again. Before a start it answers only a
	 * stored cancel, from the store, while no call of the attempt is in
	 * flight, and is `NotReady` otherwise. Every refusal but `NotReady` is
	 * `ConversionRefused`, said to `onError`.
	 */
	async signConversionCancel(
		ctx: IAssetConversionCancel
	): Promise<IAssetConversionCancelSigned> {
		const wallet = this.linked?.node() ? this.wallet : undefined;
		if (!wallet) return this.cancelBeforeStart(ctx);
		let c: ReturnType<typeof conversionCancelContext>;
		try {
			c = conversionCancelContext(ctx);
		} catch (error) {
			return this.refused(error);
		}
		// Marked before the wallet lock is awaited, so a store-only answer
		// never hands out a part this call may still replace or release.
		const attempt = c.attempt;
		this.cancelling.set(attempt, (this.cancelling.get(attempt) ?? 0) + 1);
		try {
			return await wallet.lock('wallet', () =>
				conversionCancel(wallet, this.store, c, (error) => {
					try {
						this.onError?.(error);
					} catch {
						// A reporter that fails changes no answer.
					}
				})
			);
		} catch (error) {
			return this.refused(error);
		} finally {
			const left = (this.cancelling.get(attempt) ?? 1) - 1;
			if (left > 0) this.cancelling.set(attempt, left);
			else this.cancelling.delete(attempt);
		}
	}

	/**
	 * A released conversion ended without adopting (#2151 T4b2, contract
	 * v1.2 section 3), told by the engine for a conflict, a parent close or
	 * a stuck verdict, and again at every start until an answer resolves,
	 * before `start()` too. Store only: no wallet call, no lock and no await
	 * before its one transaction, which writes the `revert/` row with the
	 * record's class and the `reverted/` marker, or nothing for a repeat or
	 * a record of another context. Each report comes after the commit. With
	 * a wallet attached and the marker owed, it starts the wallet's half and
	 * does not await it. Handed to the engine with the opt-in (T4b4), as
	 * abandon is: not behind the service's start.
	 */
	async revertConversionFunding(ctx: IAssetConversionRevert): Promise<void> {
		let c: ConversionRevertContext;
		try {
			c = conversionRevertContext(ctx);
		} catch (error) {
			return this.refused(error);
		}
		const told = tellRevert(this.store, c);
		for (const report of told.reports) this.say(report);
		const wallet = this.wallet;
		if (told.owed && wallet)
			void this.reverts(wallet, this.session, c.finalDigest);
	}

	/**
	 * The reverts' wallet half for every marker still owed (#2151 T4b2,
	 * section 4), as `resume()` asks it at each block: never rejects, does
	 * nothing with no wallet attached, and takes the wallet lock only when a
	 * marker is listed, once per marker.
	 */
	revertPass(): Promise<void> {
		const wallet = this.wallet;
		return wallet ? this.reverts(wallet, this.session) : Promise.resolve();
	}

	/**
	 * The late settle (#2151 T4b3, contract v1.1) of a conflict revert whose
	 * candidate confirmed past the larger of its lock depth and six blocks,
	 * over the channels `held` names (hex ids), as `resume()` cues them from
	 * the listing: each `revert/` row of theirs, proven by this host's own
	 * chain reads and settled under the wallet lock, one row at a time. One
	 * pass at a time in the process (N5): a call while one runs starts none
	 * and returns that one. Never rejects, and does nothing with no wallet
	 * attached or no channel named. A detach stops it between rows.
	 */
	settlePass(held: readonly string[]): Promise<void> {
		if (this.settling) return this.settling;
		const wallet = this.wallet;
		if (!wallet || !held.length) return Promise.resolve();
		const session = this.session;
		const io = this.passIo(wallet, this.settleSaid);
		const run = settleConversions(io, held, () => this.session === session)
			.catch((error: unknown) => io.once('settle', error))
			.finally(() => {
				this.settling = undefined;
			});
		this.settling = run;
		return run;
	}

	/**
	 * The restored import (#2151 T7b, contract v1.2 section 4) of the owned
	 * conversion outputs a backup gave this store, as `resume()` asks it
	 * after the late settle: each row's withdrawal or change brought home
	 * once its candidate is buried, by this host's own chain reads, the
	 * asset store written under the wallet lock, one row at a time. A
	 * restored primary's engine never asks confirm again for a conversion it
	 * recorded confirmed before the loss, so nothing else brings those
	 * outputs home. One pass at a time in the process: a call while one runs
	 * starts none and returns that one. Never rejects, and does nothing with
	 * no wallet attached, or off regtest, where no conversion runs. A detach
	 * stops it between rows. Only a restored store holds such rows: the
	 * original device projects them at each backup and writes none.
	 */
	importPass(): Promise<void> {
		if (this.importing) return this.importing;
		const wallet = this.wallet;
		if (!wallet || wallet.network !== 'regtest') return Promise.resolve();
		const session = this.session;
		const io = this.passIo(wallet, this.importSaid);
		const run = importConversionOutputs(io, () => this.session === session)
			.catch((error: unknown) => io.once('import', error))
			.finally(() => {
				this.importing = undefined;
			});
		this.importing = run;
		return run;
	}

	/**
	 * The re-anchor (#240) of a retracted conversion's own outputs, as
	 * `resume()` asks it after the restored import: the giver's change or
	 * withdrawals that the retraction quarantined, brought back at the
	 * candidate's new block once it is buried there, by this host's own chain
	 * reads, and quarantined again if that block leaves the chain. One pass
	 * at a time in the process. Never rejects, and does nothing with no
	 * wallet attached, or off regtest. A detach stops it between rows.
	 */
	reanchorPass(): Promise<void> {
		if (this.reanchoring) return this.reanchoring;
		const wallet = this.wallet;
		if (!wallet || wallet.network !== 'regtest') return Promise.resolve();
		const session = this.session;
		const io = this.passIo(wallet, this.reanchorSaid);
		const run = reanchorConversions(io, () => this.session === session)
			.catch((error: unknown) => io.once('reanchor', error))
			.finally(() => {
				this.reanchoring = undefined;
			});
		this.reanchoring = run;
		return run;
	}

	/**
	 * The settle (#240) of a released conversion whose channel closed on its
	 * candidate before the lock, as `resume()` asks it after the re-anchor,
	 * for the attempts `cued` and every `closed/` row. One pass at a time in
	 * the process. Never rejects, and does nothing with no wallet attached,
	 * or off regtest. A detach stops it between records.
	 */
	closedPass(cued: readonly string[]): Promise<void> {
		if (this.closing) return this.closing;
		const wallet = this.wallet;
		if (!wallet || wallet.network !== 'regtest') return Promise.resolve();
		const session = this.session;
		const io = this.passIo(wallet, this.closedSaid);
		const run = settleClosedConversions(
			io,
			cued,
			() => this.session === session
		)
			.catch((error: unknown) => io.once('closed', error))
			.finally(() => {
				this.closing = undefined;
			});
		this.closing = run;
		return run;
	}

	/**
	 * The prune at each block (#2151 T7c, section 3), which `resume()` runs
	 * in a `finally` right after the book's own prune: synchronous, store
	 * only, and it never throws. It waits on no pass beside it: the revert
	 * and settle passes read a record only by a revert row's or a cancel
	 * marker's attempt, which the leaf rule spares, and the import reads no
	 * tombstone or use row.
	 */
	prunePass(): Promise<void> {
		this.prune();
		return Promise.resolve();
	}

	/**
	 * The raw lengths of the proof files of every asset record at
	 * `outpoint` (`txid:index`, display order), as N1 reads them: a record
	 * without one counts nothing, and fails the parent's own load later.
	 */
	async parentHistoryBytes(outpoint: string): Promise<number[]> {
		return this.historyBytesAt(this.ready().wallet, outpoint);
	}

	/** Forgets the text kept for `channelId`, before a start of it. */
	clearKept(channelId: string): void {
		this.kept.delete(channelId);
	}

	/** The last decline text of a terms member for `channelId`, taken once. */
	takeKept(channelId: string): string | undefined {
		const text = this.kept.get(channelId);
		this.kept.delete(channelId);
		return text;
	}

	/**
	 * The node's listing row of `channelId`, as the giver's price reads
	 * it; `NotReady` before the node is linked.
	 */
	channelRow(channelId: string): ConversionChannelInfo | undefined {
		const node = this.linked?.node();
		if (!node)
			return refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		return (node.listChannels() as ConversionChannelInfo[]).find(
			(row) => row.channelId.toString('hex') === channelId
		);
	}

	/**
	 * This side's ledger of `channelId` for a to-bitcoin build, and its
	 * era's seed (#2151 T5b4c, contract v1.2 section 1): the current era's,
	 * an opening's or a conversion's, read once with its own hold and any
	 * no head names, never the opening's of a converted channel. The current
	 * era's ledger is the one its units are in: a converted channel converts
	 * to bitcoin from its era's funding, at its era's state, and the
	 * opening's ledger was spent by the conversion that made the era. A held
	 * view reads `held`, which every to-bitcoin reader refuses; one whose
	 * seed differs from the engine's, or whose `era/` head does not read,
	 * reads unreadable. The seed is from the same read as the view, `0n` for
	 * an opening or with no era: with no round past it, the ledger is at the
	 * seed's state.
	 */
	conversionLedger(channelId: string): ConversionLedger {
		const id = Buffer.from(channelId, 'hex');
		const info = this.linked?.node()?.getAuxiliaryChannelInfo(id);
		const { read, era } = profileRead(
			this.store,
			id,
			info?.kind === 'profile' ? info.htlcs : [],
			this.onError
		);
		return { view: read?.view, seed: era?.seed.stateNumber ?? 0n };
	}

	/** The wallet's asset records; `NotReady` while no wallet is attached. */
	listAssets(): Promise<tapgarden.OwnedAssetRecord[]> {
		return this.readAssets(this.ready().wallet);
	}

	/**
	 * The group the wallet's records carried for `assetId` at its last
	 * read: a group key in hex, null for none, undefined when not read.
	 */
	knownGroup(assetId: string): string | null | undefined {
		return this.groups.get(assetId);
	}

	/** Whether a quote was used by an attempt. A use row that does not read throws. */
	quoteUsed(peer: string, quoteId: string): boolean {
		return this.store.transaction(
			(tx) => readConversionQuoteUse(tx, peer, quoteId) !== undefined
		);
	}

	/**
	 * Counts one more conversion quote of `channelId` on the UTC day of
	 * `now`, in one transaction, or refuses it with `PriceBound` when the
	 * day has had its quotes already.
	 */
	countQuote(channelId: string, now: bigint): void {
		const day = Number(now / 86_400n);
		this.store.transaction((tx) => {
			const row = readConversionQuota(tx, channelId);
			const count = row?.day === day ? row.count : 0;
			if (count >= CONVERSION_QUOTES_PER_DAY)
				refuse(
					BeignetLightningErrorCode.PriceBound,
					'the channel has had its conversion quotes for the day'
				);
			tx.put(
				conversionQuotaKey(channelId),
				JSON.stringify({ version: 1, day, count: count + 1 })
			);
		});
	}

	/** The book, the node and the wallet, or `NotReady`. */
	private ready(): {
		quotes: lightning.QuoteBook;
		wallet: AssetLightningWallet;
	} {
		const linked = this.linked;
		if (!linked?.node() || !this.wallet)
			return refuse(
				BeignetLightningErrorCode.NotReady,
				'asset channels have not started on this wallet'
			);
		return { quotes: linked.quotes, wallet: this.wallet };
	}

	private now(): bigint {
		return this.linked?.now?.() ?? BigInt(Math.floor(Date.now() / 1000));
	}

	private async readAssets(
		wallet: AssetLightningWallet
	): Promise<tapgarden.OwnedAssetRecord[]> {
		const records = await wallet.stores.assets.listAssets();
		for (const record of records)
			this.groups.set(record.assetId, record.groupKey ?? null);
		return records;
	}

	private async historyBytesAt(
		wallet: AssetLightningWallet,
		outpoint: string
	): Promise<number[]> {
		const sizes: number[] = [];
		for (const record of await this.readAssets(wallet))
			if (record.anchorOutPoint === outpoint)
				sizes.push(
					(
						await wallet.stores.proofs.getProofFile(
							record.assetId,
							record.scriptKey,
							record.anchorOutPoint
						)
					)?.length ?? 0
				);
		return sizes;
	}

	/**
	 * Section 5 rule 4, before `start()` (F27): a stored cancel that meets
	 * this context, from the store alone, with no wallet read and so no
	 * change-spend check; else `NotReady`. Synchronous from the in-flight
	 * check to its return, so no call of the attempt can begin between.
	 */
	private cancelBeforeStart(
		ctx: IAssetConversionCancel
	): IAssetConversionCancelSigned {
		try {
			const c = conversionCancelContext(ctx);
			if (!this.cancelling.has(c.attempt))
				return cancelFromStore(this.store, c);
		} catch {
			// Any step that does not pass is the start's to answer.
		}
		return refuse(
			BeignetLightningErrorCode.NotReady,
			'asset channels have not started on this wallet'
		);
	}

	/** Says `error` to `onError`: a reporter that fails changes no answer. */
	private say(error: unknown): void {
		try {
			this.onError?.(error);
		} catch {
			// A reporter that fails changes no answer.
		}
	}

	/**
	 * The revert's pass (#2151 T4b2, section 4): one wallet lock per marker,
	 * each `reverted/` marker (or only `only`'s), then each `cancel-release/`
	 * marker, listed first and read again inside its lock. The member's pass
	 * and attach's can overlap: the lock orders them, and the second finds
	 * the marker gone or takes its next step. A detach stops it between
	 * markers, as abandon's pass. A marker's failure is said once per
	 * process, and the marker waits. Never rejects.
	 */
	private async reverts(
		wallet: AssetLightningWallet,
		session: object | undefined,
		only?: string
	): Promise<void> {
		const io = this.passIo(wallet, this.revertSaid);
		const once = io.once;
		try {
			const listed = this.store.transaction((tx) => ({
				reverted:
					only === undefined
						? tx.keys(REVERTED).map((key) => key.slice(REVERTED.length))
						: [only],
				releases:
					only === undefined
						? tx
								.keys(CANCEL_RELEASES)
								.map((key) => key.slice(CANCEL_RELEASES.length))
						: []
			}));
			for (const digest of listed.reverted) {
				if (this.session !== session) return;
				try {
					await wallet.lock('wallet', () => revertMarker(io, digest));
				} catch (error) {
					once(digest, error);
				}
			}
			for (const attempt of listed.releases) {
				if (this.session !== session) return;
				try {
					await wallet.lock('wallet', () => cancelReleaseMarker(io, attempt));
				} catch (error) {
					once('cancel-release/' + attempt, error);
				}
			}
		} catch (error) {
			once('pass', error);
		}
	}

	/**
	 * What a pass gives its steps (#2151 T4b2, and the settle's of T4b3):
	 * the wallet, the store, and the attached start's reporter, which says a
	 * key once per process by `said`, each failure as `ConversionRefused`,
	 * and never lets a reporter that fails change an answer.
	 */
	private passIo(wallet: AssetLightningWallet, said: Set<string>): RevertPass {
		const report = this.passReport ?? this.onError;
		return {
			wallet,
			store: this.store,
			once: (key, error): void => {
				if (said.has(key)) return;
				said.add(key);
				try {
					report?.(
						error instanceof TapError
							? error
							: new TapError(
									BeignetLightningErrorCode.ConversionRefused,
									textOf(error),
									{ cause: error }
								)
					);
				} catch {
					// A reporter that fails changes no answer.
				}
			},
			say: (error): void => {
				try {
					report?.(error);
				} catch {
					// A reporter that fails changes no answer.
				}
			}
		};
	}

	/** A member's refusal: `ConversionRefused` with its cause, said to `onError`, then thrown. */
	private refused(error: unknown): never {
		const refusal =
			error instanceof TapError &&
			error.code === BeignetLightningErrorCode.ConversionRefused
				? error
				: new TapError(
						BeignetLightningErrorCode.ConversionRefused,
						textOf(error),
						{ cause: error }
					);
		try {
			this.onError?.(refusal);
		} catch {
			// A reporter that fails changes no answer.
		}
		throw refusal;
	}

	/** Sign's steps 1 to 8, the giver's inside the wallet lock. */
	private async fundingAnswer(
		wallet: AssetLightningWallet,
		ctx: IAssetConversionContext,
		finalDigest: Buffer,
		unsigned: Transaction,
		indices: number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]> {
		const F = CONVERSION_FUNDING_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const s = fundingScope(this.store, ctx, finalDigest);
		const f = frozenFunding(
			s,
			ctx,
			parentOutPoint(ctx),
			unsigned,
			indices,
			prevouts
		);
		// After the scope and before the replay (#2151 T4b2, section 5): the
		// engine never asks once a revert row is on disk, a defence.
		if (
			this.store.transaction((tx) => conversionReverted(tx, hex(finalDigest)))
		)
			refuse(code, CONVERSION_REVERT_TEXTS.reverted);
		// Before the expiry (N4): an answer given is given again.
		if (s.answered) return answeredFunding(s.answered, f, finalDigest);
		if (BigInt(s.terms.agreement.expiresAt) <= this.now())
			refuse(code, CONVERSION_VERIFY_TEXTS.expired);
		let stacks: Buffer[][] = [];
		if (s.giver) {
			// A wallet that can never sign this PSBT says FundingLost.
			const lost = (error: unknown): never => {
				if (isTapError(error, WalletErrorCode.FundingLost))
					refuse(code, F.reservation);
				throw error;
			};
			try {
				await wallet.anchor.checkReservedSpliceBitcoin?.(s.local.psbt!);
			} catch (error) {
				lost(error);
			}
			await conversionUnitsHeld(
				wallet,
				s.attempt,
				s.local.selected,
				F.reservation
			);
			for (const n of f.own)
				if (!(await wallet.chain.isAnchorUnspent(f.tx.ins[n], f.scripts[n])))
					refuse(code, F.reservation);
			const psbt = fundingPsbt(s, f).toBase64();
			let signed: Map<number, Buffer[]>;
			try {
				signed = await wallet.anchor.signTransferInputs!(psbt, f.own);
			} catch (error) {
				return lost(error);
			}
			stacks = checkedStacks(f, signed);
		}
		const part = fundingPart(finalDigest, f, stacks);
		// T3's M1: `signed` is written before any answer, the taker's `[]`
		// included, in the transaction that reads the tombstone. The engine
		// signs the shared input only after every side's host answered, and
		// sends no tx_signatures before that, so a record still `retained`
		// at a restart has no funding signature out and the step may end it.
		this.store.transaction((tx) => {
			const record =
				requireLiveConversion(tx, s.attempt) ??
				refuse(code, CONVERSION_PROPOSE_TEXTS.context);
			if (record.state !== 'retained') refuse(code, F.retained);
			tx.put(
				conversionAttemptKey(s.attempt),
				JSON.stringify({ ...record, state: 'signed' })
			);
			tx.put(conversionPartKey(s.attempt, 'funding'), conversionJson(part));
		});
		return stacks;
	}

	/**
	 * Describe's and prepare's read and layout: in one transaction the
	 * record, which must be this context's and live (and, to prepare,
	 * `proposed`), its terms part and its local plan; then the layout.
	 */
	private async layout(
		wallet: AssetLightningWallet,
		ctx: IAssetConversionContext,
		raws: AssetOpenPair<Buffer>,
		bitcoin: IAssetConversionBitcoin,
		termsDigest: Buffer,
		preparing = false
	): Promise<{ local: ConversionLocalPlan; layout: ConversionLayout }> {
		const x = CONVERSION_PROPOSE_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const attempt = ctx.attempt.toString('hex');
		const direction = conversionDirection(ctx.direction);
		const read = this.store.transaction((tx) => {
			const record = readConversionAttempt(tx, attempt);
			if (
				!record ||
				record.channelId !== ctx.channelId ||
				record.peer !== ctx.peer ||
				record.isInitiator !== ctx.isInitiator ||
				record.isOpener !== ctx.isOpener ||
				record.direction !== direction ||
				!sameParent(record.parent, ctx.parent)
			)
				return refuse(code, x.context);
			if (record.state === 'abandoned') refuse(code, x.abandoned);
			const local = storedConversionLocal(tx, attempt);
			if (!Array.isArray(local.selected))
				throw Error('Unreadable asset conversion local plan');
			const terms = tx.get(conversionTermsKey(attempt));
			if (
				terms === undefined ||
				conversionTermsDigest(terms).toString('hex') !== record.termsDigest
			)
				refuse(code, x.terms);
			if (preparing && record.state !== 'proposed') refuse(code, x.past);
			return {
				record,
				local,
				terms: JSON.parse(terms!) as IAssetConversionTerms
			};
		});
		const { record, local, terms } = read;
		const issuance = terms.units.issuances[0];
		const layout = await conversionLayout({
			ctx,
			raws,
			bitcoin,
			record,
			terms,
			local,
			giver: spliceRole(ctx, terms.giver),
			termsDigest,
			parent: () =>
				loadConversionParent(
					wallet,
					this.store,
					ctx,
					issuance,
					bitcoin.parent.root
				)
		});
		return { local, layout };
	}

	/** To bitcoin, the ledger the build reads; to an asset, none. */
	private ledgerFor(
		ctx: Pick<IAssetConversionContext, 'channelId' | 'direction'>
	): ConversionLedger | undefined {
		return ctx.direction === 'to-asset'
			? undefined
			: this.conversionLedger(ctx.channelId);
	}

	/**
	 * The conversion quote of `ctx.peer` that `reference` names, for this
	 * channel and direction, unused and unexpired, or a refusal.
	 */
	private namedQuote(
		quotes: lightning.QuoteBook,
		ctx: Pick<IAssetConversionContext, 'channelId' | 'peer' | 'direction'>,
		reference: string
	): NamedQuote {
		const x = CONVERSION_VERIFY_TEXTS;
		const code = BeignetLightningErrorCode.ConversionRefused;
		const stored = /^[0-9a-f]{64}$/.test(reference)
			? quotes.get(Buffer.from(ctx.peer, 'hex'), Buffer.from(reference, 'hex'))
			: undefined;
		if (!stored || !isConversionQuote(stored)) return refuse(code, x.noQuote);
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const marker = conversionMarkerOf(request);
		if (
			marker.channelId !== ctx.channelId ||
			(request.transferType === rfq.TransferType.ReceivePayment) !==
				(ctx.direction === 'to-asset')
		)
			refuse(code, x.otherQuote);
		if (this.quoteUsed(ctx.peer, stored.id)) refuse(code, x.used);
		if (
			rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).expiry <= this.now()
		)
			refuse(code, x.expired);
		return { stored, request };
	}

	/** Says a decline, keeps its text for the channel and, when it may, its attempt. */
	private decline(
		ctx: Pick<IAssetConversionContext, 'channelId'>,
		attempt: string,
		error: unknown,
		feeds: boolean
	): void {
		const text = textOf(error);
		if (feeds && attempt) {
			this.declined.delete(attempt);
			this.declined.add(attempt);
			for (const oldest of this.declined) {
				if (this.declined.size <= DECLINED_KEPT) break;
				this.declined.delete(oldest);
			}
		}
		this.kept.set(String(ctx?.channelId), text);
		try {
			this.onError?.(
				error instanceof TapError &&
					error.code === BeignetLightningErrorCode.ConversionRefused
					? error
					: new TapError(BeignetLightningErrorCode.ConversionRefused, text, {
							cause: error
						})
			);
		} catch {
			// A reporter that fails changes no answer.
		}
	}

	/**
	 * Counts a member call under `keys` until the returned call, in its
	 * `finally` (#2151 T7c). `verifyConversionExits`,
	 * `retainConversionExits` and the taker's `signConversionFunding` make
	 * their last tombstone-checking write before any await, so no prune runs
	 * while they are in flight: counting them costs nothing.
	 */
	private flight(...keys: string[]): () => void {
		for (const key of keys)
			this.flights.set(key, (this.flights.get(key) ?? 0) + 1);
		return (): void => {
			for (const key of keys) {
				const left = (this.flights.get(key) ?? 1) - 1;
				if (left > 0) this.flights.set(key, left);
				else this.flights.delete(key);
			}
		};
	}

	/**
	 * The prune (#2151 T7c, contract v1.2 sections 1 to 3): the tombstones
	 * (R1) and quote use rows (R3) that no call, tell, pass, claim,
	 * projection, backup or restore reads again, removed for good.
	 * Synchronous, so two runs never overlap. No wallet lock and no chain
	 * read: it frees no coin, each member that reserves reads its record
	 * inside the lock and refuses an absent one, and a release reads its
	 * marker again there. A fault is said once a process by kind; its rows
	 * wait. Its reads (the use rows' keys, the listing, the book), each its
	 * own transaction, come with no await before the writing one, which
	 * walks the records and reads the markers, leaf rows and registry
	 * itself, so it is atomic against each member's tombstone-checking write.
	 *
	 * Its cost: at most two read transactions and the writing one, the
	 * `quote/` keys and `revert/` rows read once, every record parsed once.
	 * The core's reference store copies its whole map at each transaction,
	 * and a first run over an older store removes its backlog in one. While
	 * a stored book quote does not parse, the book's prune and `list()`
	 * throw: no use row goes until it reads again, while tombstones still go.
	 */
	private prune(): void {
		const linked = this.linked;
		const node = linked?.node();
		const wallet = this.wallet;
		// With no node there is no listing, so rule 5 spares every tombstone.
		if (!linked || !node || !this.session || !wallet) return;
		const { once } = this.passIo(wallet, this.pruneSaid);
		try {
			const uses = this.store.transaction((tx) =>
				tx
					.keys(QUOTE_USES)
					.filter((key) => USE.test(key.slice(QUOTE_USES.length)))
			);
			// Rule 5: each row's attempt, whose host block status reads, and
			// each channel whose row does not read yet, which then names its
			// newest attempt. A listing that throws spares every tombstone.
			let listed: { named: Set<string>; blind: Set<string> } | undefined;
			try {
				const named = new Set<string>();
				const blind = new Set<string>();
				for (const row of node.listChannels() as ConversionChannelInfo[]) {
					if (row.conversion?.state === 'unreadable')
						blind.add(row.channelId.toString('hex'));
					if (row.conversion?.attempt !== undefined)
						named.add(String(row.conversion.attempt).toLowerCase());
				}
				listed = { named, blind };
			} catch (error) {
				once('listing', error);
			}
			// R3 rule 1: the book once; one that does not list keeps them all.
			let booked: Set<string> | undefined;
			if (uses.length)
				try {
					booked = new Set(
						linked.quotes
							.list()
							.map((quote) => conversionQuoteUseKey(quote.peer, quote.id))
					);
				} catch (error) {
					once('book', error);
				}
			this.store.transaction((tx) => {
				const reverts = revertsByAttempt(tx);
				for (const key of tx.keys(ATTEMPTS)) {
					const attempt = key.slice(ATTEMPTS.length);
					// Records only: their parts live under the same key and a slash.
					if (!/^[0-9a-f]{64}$/.test(attempt)) continue;
					let record: ConversionAttemptRecord | undefined;
					try {
						record = readConversionAttempt(tx, attempt);
					} catch {
						// Rule 1: a record that does not read is never removed.
						continue;
					}
					if (
						// Rule 1: a tombstone, and only one.
						record?.state === 'abandoned' &&
						// Rule 2: its releases are done; the marker goes only
						// once they resolved, inside the wallet lock.
						tx.get(conversionReleaseKey(attempt)) === undefined &&
						// Rule 3: a leaf.
						!leafNamed(tx, record, reverts) &&
						// Rule 4: no counted call of it in flight. A verify
						// past check 3 would write a new record over none.
						!this.flights.has(attempt) &&
						// Rule 5: no listing row names it or blinds its channel.
						listed !== undefined &&
						!listed.named.has(attempt) &&
						!listed.blind.has(record.channelId)
					)
						tx.remove(key);
				}
				// R3: a use row goes once the book let its quote go, whatever
				// became of its attempt: every reader but verify's check 7
				// reads the book first, and rule 2 keeps the one a verify in
				// flight names, which may be past check 4. Read again here.
				if (booked)
					for (const key of uses)
						if (
							!booked.has(key) &&
							!this.flights.has(key) &&
							tx.get(key) !== undefined
						)
							tx.remove(key);
			});
		} catch (error) {
			once('prune', error);
		}
	}

	/**
	 * The first attach's step: in one transaction, every readable record
	 * in a state `RESTART_ENDS` names takes abandon's write with the
	 * engine's restart text, so the pass that follows releases each. Its
	 * reservations were made by a process before this bind, whose engine
	 * withdraws its own record at the restart. An unreadable record is said
	 * and left; a fault is said, and the records wait for the next bind.
	 */
	private endedByRestart(report: (error: unknown) => void): void {
		const unreadable: unknown[] = [];
		try {
			this.store.transaction((tx) => {
				for (const key of tx.keys(ATTEMPTS)) {
					const attempt = key.slice(ATTEMPTS.length);
					// Records only: their parts live under the same key and a slash.
					if (!/^[0-9a-f]{64}$/.test(attempt)) continue;
					let record: ConversionAttemptRecord | undefined;
					try {
						record = readConversionAttempt(tx, attempt);
					} catch (error) {
						unreadable.push(error);
						continue;
					}
					if (record && RESTART_ENDS.includes(record.state))
						abandonInTransaction(tx, record, CONVERSION_RESTART_REASON);
				}
			});
		} catch (error) {
			unreadable.push(error);
		}
		for (const error of unreadable)
			try {
				report(error);
			} catch {
				// A reporter that fails stops no start.
			}
	}

	/**
	 * The releases (the attempt's coins, its cancel's added coins and its
	 * units), then the marker, under the wallet lock: the lock a member
	 * that reserves under either tag takes before it reads the tombstone,
	 * so a reservation comes wholly before these or not at all.
	 */
	private release(
		wallet: AssetLightningWallet,
		attempt: string
	): Promise<void> {
		const tag = conversionReservation(attempt);
		return wallet.lock('wallet', async () => {
			// Another call may have made these releases while this one waited.
			if (
				this.store.transaction(
					(tx) => tx.get(conversionReleaseKey(attempt)) === undefined
				)
			)
				return;
			await wallet.anchor.releaseFunding?.(tag);
			// The cancel's added coins (#2151 T4b1): a defence, since the
			// engine never abandons a released attempt and the first attach
			// ends none with a cancel part, but a cancel tag must never
			// outlive its record's parts, which an abandon deletes.
			await wallet.anchor.releaseFunding?.(
				conversionCancelReservation(attempt)
			);
			await wallet.stores.assets.releaseAssets?.(tag);
			this.store.transaction((tx) => tx.remove(conversionReleaseKey(attempt)));
		});
	}
}

/** The text a refusal or fault carries, without the code a TapError puts before it. */
const textOf = (error: unknown): string => {
	if (!(error instanceof Error)) return String(error);
	const coded = error instanceof TapError ? error.code + ': ' : undefined;
	return coded && error.message.startsWith(coded)
		? error.message.slice(coded.length)
		: error.message;
};

/** To bitcoin, the units the taker holds in this side's ledger, as verify's build read them. */
const takenUnits = (
	ledger: ConversionLedger,
	assetId: string,
	giverHere: boolean
): bigint => {
	const held = ledger.view?.fundings[0]?.balances.find(
		(b) => b.assetId.toString('hex') === assetId
	);
	return (giverHere ? held?.peer : held?.local) ?? 0n;
};

const sameParent = (
	a: IAssetConversionContext['parent'] | undefined,
	b: IAssetConversionContext['parent']
): boolean =>
	!!a &&
	a.txid === b.txid &&
	a.outputIndex === b.outputIndex &&
	a.stateNumber === b.stateNumber &&
	a.type === b.type &&
	a.channelType === b.channelType;

/**
 * The proposal's state rule: an abandoned attempt refuses, a proposed one
 * gives its stored proposal's bytes (a replay, which reserves nothing),
 * any other state but `verified` refuses; undefined for `verified`.
 */
const proposalState = (
	tx: lightning.LightningStoreTransaction,
	record: ConversionAttemptRecord
): Buffer | undefined => {
	const x = CONVERSION_PROPOSE_TEXTS;
	const code = BeignetLightningErrorCode.ConversionRefused;
	if (record.state === 'abandoned') refuse(code, x.abandoned);
	if (record.state === 'proposed')
		return storedConversionProposal(tx, record.attempt);
	if (record.state !== 'verified') refuse(code, x.past);
	return undefined;
};

/**
 * The proposal's last write: the tombstone rule, the state rule again
 * (an overlapping taker call that wrote first is answered from its
 * record), then the plan and the `proposed` record together.
 */
const writeProposed = (
	tx: lightning.LightningStoreTransaction,
	attempt: string,
	local: ConversionLocalPlan
): Buffer => {
	const record =
		requireLiveConversion(tx, attempt) ??
		refuse(
			BeignetLightningErrorCode.ConversionRefused,
			CONVERSION_PROPOSE_TEXTS.context
		);
	const replay = proposalState(tx, record);
	if (replay) return replay;
	tx.put(conversionLocalKey(attempt), pack(local).toString('base64'));
	tx.put(
		conversionAttemptKey(attempt),
		JSON.stringify({ ...record, state: 'proposed' })
	);
	return pack(local.proposal);
};

/**
 * An exit part's write (#2151 T3a): the tombstone read in the writing
 * transaction, and the attempt still in an exit state, so no part lands
 * after an abandon.
 */
const exitWritable = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): void => {
	const code = BeignetLightningErrorCode.ConversionRefused;
	const record =
		requireLiveConversion(tx, attempt) ??
		refuse(code, CONVERSION_PROPOSE_TEXTS.context);
	if (!EXIT_STATES.includes(record.state))
		refuse(code, CONVERSION_EXIT_TEXTS.frozen);
};

/**
 * The attempts the `revert/` rows name (#2151 T7c, R1 rule 3), read as
 * `revertOwed` reads them: each row parsed for its `attempt`. The revert's
 * class takes an abandoned record whatever its fields, so its row can sit
 * at a digest the tombstone does not carry, and the revert pass and the
 * settle read the record by that attempt. A row whose attempt does not
 * read gives undefined, which spares every tombstone of the run.
 */
const revertsByAttempt = (
	tx: lightning.LightningStoreTransaction
): Set<string> | undefined => {
	const named = new Set<string>();
	for (const key of tx.keys(REVERTS)) {
		let row: { attempt?: unknown } | null;
		try {
			row = JSON.parse(tx.get(key)!) as { attempt?: unknown } | null;
		} catch {
			return undefined;
		}
		if (typeof row?.attempt !== 'string') return undefined;
		named.add(row.attempt);
	}
	return named;
};

/**
 * The leaf rule (#2151 T7c, R1 rule 3): whether another conversion row
 * names this tombstone. None does in a real flow, since a revert, a cancel
 * marker and an era come only for a released attempt, which is `signed`
 * here; but the revert pass, the settle and the era read a record by
 * attempt, so a fault path keeps its tombstone. The era rows are read
 * through the era module, their one reader.
 */
const leafNamed = (
	tx: lightning.LightningStoreTransaction,
	record: ConversionAttemptRecord,
	reverts: Set<string> | undefined
): boolean => {
	const { attempt, finalDigest: at } = record;
	return (
		tx.get(conversionCancelReleaseKey(attempt)) !== undefined ||
		!reverts ||
		reverts.has(attempt) ||
		(!!at &&
			(tx.get(conversionDigestKey(at)) !== undefined ||
				tx.get(conversionRevertedKey(at)) !== undefined)) ||
		eraNames((key) => tx.get(key), record)
	);
};

/** Why an attempt with a record cannot be verified again, or undefined with none. */
const recordedText = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): string | undefined => {
	const record = readConversionAttempt(tx, attempt);
	if (!record) return undefined;
	return record.state === 'abandoned'
		? CONVERSION_VERIFY_TEXTS.abandoned
		: CONVERSION_VERIFY_TEXTS.recorded;
};
