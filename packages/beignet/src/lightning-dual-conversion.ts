import { lightning, rfq, TapError, tapgarden, type asset } from 'ts-tap';
import {
	conversionMarkerOf,
	CONVERSION_QUOTES_PER_DAY,
	isConversionQuote
} from './lightning-conversion-quote';
import {
	CONVERSION_PROPOSE_TEXTS,
	conversionProofsFit,
	giverCoin,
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
import { ownedScript, pack, type Side } from './lightning-dual-funding-data';
import {
	conversionAttemptKey,
	conversionEraKey,
	conversionLocalKey,
	conversionNamespace,
	conversionQuotaKey,
	conversionQuoteUseKey,
	conversionReleaseKey,
	conversionReservation,
	conversionTermsKey,
	readConversionAttempt,
	readConversionQuota,
	readConversionQuoteUse,
	requireLiveConversion,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import { selectAssets } from './lightning-dual-proposal';
import type {
	ConversionChannelInfo,
	IAssetConversionContext,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	IAssetNode,
	IConversionStatus
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { profileChannelView } from './lightning-profile-view';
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
/** The engine's own text when it ends an attempt at a restart. */
export const CONVERSION_RESTART_REASON = 'Asset conversion ended by a restart';
/**
 * The states the first attach after a bind abandons: an attempt before
 * its funding signatures, which no member of this bind can be running yet
 * (T3 adds `retained`). `signed` and `abandoned` are never touched.
 */
const RESTART_ENDS: readonly ConversionAttemptRecord['state'][] = [
	'verified',
	'proposed',
	'prepared'
];

/**
 * Abandon's write: the record abandoned with `reason`, every part deleted
 * and the releases owed, in the caller's transaction. The record stays
 * for good: a part a pending member call would write after this reads it
 * and is refused.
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
	 * before this returns and before the pass lists its markers.
	 */
	attach(
		wallet: AssetLightningWallet,
		onError?: (error: unknown) => void
	): Promise<void> {
		const session = {};
		this.session = session;
		this.wallet = wallet;
		const report = (error: unknown): void => (onError ?? this.onError)?.(error);
		if (this.fresh) {
			// Cleared first, so a fault leaves no later attach of this bind
			// able to abandon an attempt it runs: the dead ones wait for the
			// next bind.
			this.fresh = false;
			this.endedByRestart(report);
		}
		return (async (): Promise<void> => {
			try {
				const owed = this.store.transaction((tx) =>
					tx.keys(RELEASES).map((key) => key.slice(RELEASES.length))
				);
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
		})();
	}

	/** The service closed: an abandon is answered from the store alone again. */
	detach(): void {
		this.session = undefined;
		this.wallet = undefined;
	}

	/**
	 * Gives the members the quote book and the node, once the host's
	 * payments exist. Until then, and until a wallet is attached, a terms
	 * member declines `NotReady`.
	 */
	link(link: ConversionLink): void {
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
	 * and its quote marked used, in one transaction. The first check that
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
		let check = 1;
		try {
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
		}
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

	/** This side's ledger of `channelId` and whether it was converted, for a to-bitcoin build. */
	conversionLedger(channelId: string): ConversionLedger {
		const id = Buffer.from(channelId, 'hex');
		const info = this.linked?.node()?.getAuxiliaryChannelInfo(id);
		return {
			view: profileChannelView(
				this.store,
				id,
				info?.kind === 'profile' ? info.htlcs : [],
				this.onError
			),
			converted: this.store.transaction(
				(tx) => tx.get(conversionEraKey(channelId)) !== undefined
			)
		};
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
	 * Both releases, then the marker, under the wallet lock: the lock a
	 * member that reserves under the tag takes before it reads the
	 * tombstone, so a reservation comes wholly before these or not at all.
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
