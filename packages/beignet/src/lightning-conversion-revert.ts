import { Transaction } from 'bitcoinjs-lib';
import { proof, TapError, tapgarden, type lightning } from 'ts-tap';
import {
	CONVERSION_CANCEL_TEXTS,
	readConversionCancelPart,
	type ConversionCancelPart
} from './lightning-conversion-cancel';
import type { ConversionBinding } from './lightning-conversion-exits';
import { quarantine, stagedPresent } from './lightning-conversion-lock';
import type { ConversionParentPart } from './lightning-conversion-plan';
import { storedConversionLocal } from './lightning-conversion-propose';
import {
	conversionCancelReleaseKey,
	conversionCancelReservation,
	conversionEraKey,
	conversionJson,
	conversionNamespace,
	conversionPartKey,
	conversionReservation,
	conversionRevertedKey,
	conversionRevertKey,
	CONVERSION_REVERT_TEXTS,
	readConversionAttempt,
	readConversionDigest,
	readConversionEra,
	readConversionJson,
	readConversionRevert,
	type ConversionAttemptRecord,
	type ConversionDigestRow,
	type ConversionRevertDigest,
	type ConversionRevertRow
} from './lightning-dual-conversion-store';
import { point, unbytes, unpack } from './lightning-dual-funding-data';
import type { IAssetConversionRevert } from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';

/*
 * The conversion's revert (#2151 T4b2, contract v1.2): what the host gives
 * back when a released conversion ends without adopting. The engine's tell
 * is answered from the store alone (section 3), since it comes before
 * `start()` and within 15 s, and a throw waits for the next process. The
 * wallet's half is a pass under the wallet lock (section 4): the asset store
 * by the `digest/` state, then the coins, then the end. Nothing here deletes
 * a part: the withdrawal receipts stay for the late settle (T4b3).
 */

const X = CONVERSION_REVERT_TEXTS;
const CODE = BeignetLightningErrorCode.ConversionRefused;
/** Where the revert's markers live: `reverted/` by final digest, `cancel-release/` by attempt. */
export const REVERTED = conversionNamespace + 'reverted/';
export const CANCEL_RELEASES = conversionNamespace + 'cancel-release/';
/**
 * The depth the revert itself counts as final (`SPLICE_CONFLICT_DEPTH`, the
 * survey's Q5): a kept cancel's freeze ends at the larger of this and the
 * binding's lock depth.
 */
export const REVERT_DEPTH = 6;
const MARKER = JSON.stringify({ version: 1 });

const id64 = (value: unknown): value is string =>
	typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const index = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;
const CAUSES: readonly string[] = ['conflict', 'parent-close', 'stuck'];

/** The revert's context as checked and copied (section 3 step 1). */
export type ConversionRevertContext = Omit<ConversionRevertRow, 'record'>;

/**
 * Section 3 step 1: every field the engine hands, copied, else the context
 * text. The engine builds each from its own rows (ACT:2987-3006), so this
 * refuses only what it never sends. The direction takes the members' one
 * spelling, as every other member's context check maps it.
 */
export function conversionRevertContext(
	src: IAssetConversionRevert
): ConversionRevertContext {
	const direction =
		(src?.direction as string) === 'to-plain' ? 'to-bitcoin' : src?.direction;
	if (
		!src ||
		typeof src !== 'object' ||
		!id64(src.channelId) ||
		typeof src.peer !== 'string' ||
		!/^[0-9a-f]{66}$/.test(src.peer) ||
		!Buffer.isBuffer(src.attempt) ||
		src.attempt.length !== 32 ||
		!CAUSES.includes(src.cause) ||
		(direction !== 'to-asset' && direction !== 'to-bitcoin') ||
		!id64(src.finalDigest) ||
		!id64(src.fundingTxid) ||
		!id64(src.conflictTxid) ||
		!index(src.fundingOutputIndex) ||
		!index(src.conflictHeight) ||
		!index(src.inputIndex) ||
		typeof src.localInput !== 'boolean'
	)
		throw Error('Invalid asset conversion context');
	return {
		version: 1,
		finalDigest: src.finalDigest,
		attempt: src.attempt.toString('hex'),
		channelId: src.channelId,
		peer: src.peer,
		cause: src.cause,
		direction,
		fundingTxid: src.fundingTxid,
		fundingOutputIndex: src.fundingOutputIndex,
		conflictTxid: src.conflictTxid,
		conflictHeight: src.conflictHeight,
		inputIndex: src.inputIndex,
		localInput: src.localInput
	};
}

/** The fields a telling carries, which a repeat compares (M3). */
const TOLD = [
	'finalDigest',
	'attempt',
	'channelId',
	'peer',
	'cause',
	'direction',
	'fundingTxid',
	'fundingOutputIndex',
	'conflictTxid',
	'conflictHeight',
	'inputIndex',
	'localInput'
] as const;

/** A report of the revert, by its text, with what it names. */
const said = (
	text: string,
	c: Pick<ConversionRevertRow, 'finalDigest' | 'attempt'>,
	details: Record<string, unknown> = {},
	cause?: unknown
): TapError =>
	new TapError(CODE, text, {
		details: { finalDigest: c.finalDigest, attempt: c.attempt, ...details },
		...(cause !== undefined && { cause })
	});

/** What the member's transaction found: its reports, and whether the wallet's half is owed. */
export interface RevertTold {
	reports: unknown[];
	owed: boolean;
}

/**
 * Section 3 step 2, the member's one transaction. Synchronous, so it awaits
 * nothing before or inside it and answers before `start()`, within any
 * bound and while the wallet lock is held. Its reports are returned and
 * said by the caller after the commit (M3): a reporter that throws there
 * changes no answer, and one inside would abort the write.
 */
export function tellRevert(
	store: lightning.LightningStore,
	c: ConversionRevertContext
): RevertTold {
	return store.transaction((tx): RevertTold => {
		const key = conversionRevertKey(c.finalDigest);
		const owed = (): boolean =>
			tx.get(conversionRevertedKey(c.finalDigest)) !== undefined;
		const was = tx.get(key);
		if (was !== undefined) {
			// A repeat answers at once and the first row stands. It is
			// compared without the strict reader, inside a try, in the fields
			// a telling carries only: a row a later build wrote, or one this
			// build cannot read, must never make the member throw, since the
			// engine would then ask again at every start for good (F3).
			let same = false;
			try {
				const stored = JSON.parse(was) as Record<string, unknown> | null;
				same =
					!!stored &&
					typeof stored === 'object' &&
					TOLD.every((field) => stored[field] === c[field]);
			} catch {
				same = false;
			}
			return { reports: same ? [] : [said(X.telling, c)], owed: owed() };
		}
		// The record classes (N1). An abandoned one is that whatever its
		// fields: abandon already released its tags. One of another channel,
		// peer, direction or final digest writes nothing, and its answer is
		// final (the engine asks only until one resolves), so the host never
		// releases an attempt's coins on another context's word. A matching
		// record in a state other than `signed` is a fault, taken as missing.
		let record: ConversionAttemptRecord | undefined;
		let unreadable: unknown;
		try {
			record = readConversionAttempt(tx, c.attempt);
		} catch (error) {
			unreadable = error;
		}
		let kind: ConversionRevertRow['record'];
		if (unreadable !== undefined) kind = 'unreadable';
		else if (!record) kind = 'missing';
		else if (record.state === 'abandoned') kind = 'abandoned';
		else if (
			record.channelId !== c.channelId ||
			record.peer !== c.peer ||
			record.direction !== c.direction ||
			record.finalDigest !== c.finalDigest
		)
			return {
				reports: [said(X.differs, c, { channelId: record.channelId })],
				owed: false
			};
		else kind = record.state === 'signed' ? 'present' : 'missing';
		// The revert row is the end of the record's story: its state stays
		// `signed`, which every older build reads (F12), and nothing else of
		// the attempt is touched here.
		const row: ConversionRevertRow = { ...c, record: kind };
		tx.put(key, conversionJson(row));
		tx.put(conversionRevertedKey(c.finalDigest), MARKER);
		return {
			reports: unreadable === undefined ? [] : [unreadable],
			owed: true
		};
	});
}

/** What a pass gives each marker: the wallet, the store, and a reporter that says a key once per process. */
export interface RevertPass {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	/** Says `error` once in this process for `key` (S1): a later pass of the same key says nothing. */
	once(key: string, error: unknown): void;
	/** Says `error`, for a report its own write makes happen once. */
	say(error: unknown): void;
}

/**
 * The tip, read once a marker's pass needs it and kept for the rest of it.
 * A read that answers now: the pass never waits on the chain (M1, R2).
 */
const tipOnce = (wallet: AssetLightningWallet): (() => Promise<number>) => {
	let tip: Promise<number> | undefined;
	return () => (tip ??= wallet.chain.currentHeight());
};

/**
 * The attempt's record as the pass reads it for its role: only when the
 * member found one and it still names the row's channel and peer. A
 * record the member found missing or unreadable gives no role (N7).
 */
const recordFor = (
	tx: lightning.LightningStoreTransaction,
	row: ConversionRevertRow
): ConversionAttemptRecord | undefined => {
	if (row.record !== 'present' && row.record !== 'abandoned') return undefined;
	try {
		const record = readConversionAttempt(tx, row.attempt);
		return record?.channelId === row.channelId && record.peer === row.peer
			? record
			: undefined;
	} catch {
		return undefined;
	}
};

const stateOf = (d: ConversionDigestRow | undefined): ConversionRevertDigest =>
	!d
		? 'none'
		: d.status === 'retracted'
			? `retracted-from-${d.from ?? 'none'}`
			: d.status;

/** Distinct outpoints of `records`, in their first order. */
const outpointsOf = (
	records: readonly Pick<tapgarden.OwnedAssetRecord, 'anchorOutPoint'>[]
): string[] => [...new Set(records.map((r) => r.anchorOutPoint))];

/**
 * To bitcoin, the parent output the joint records sit at, from the
 * `parent` part's own funding transaction (N3, as T4b1's R6 reads it): its
 * output at the record's parent index, the record's parent txid checked
 * against it. With no record, the part's own funding output. Undefined
 * when the part is missing or does not read.
 */
const parentOutput = (
	raw: string | undefined,
	record: ConversionAttemptRecord | undefined
):
	| { at: string; outPoint: { hash: Buffer; index: number }; script: Buffer }
	| undefined => {
	if (raw === undefined) return undefined;
	try {
		const part = readConversionJson<ConversionParentPart>(raw);
		const funding = Transaction.fromHex(part.funding.fundingTxHex);
		if (record && funding.getId() !== record.parent.txid) return undefined;
		const n = record
			? record.parent.outputIndex
			: part.funding.fundingOutputIndex;
		const out = funding.outs[n];
		if (!index(n) || !out) return undefined;
		return {
			at: funding.getId() + ':' + n,
			outPoint: { hash: funding.getHash(), index: n },
			script: Buffer.from(out.script)
		};
	} catch {
		return undefined;
	}
};

/**
 * Step 1, the asset store by the `digest/` state, never by the cause: only
 * `'stuck'` can meet a row (fact 4), and the row says what confirm and
 * retract wrote. The quarantine is T4a2's, idempotent; the un-suspend
 * writes the pre-image and cannot un-spend (MEM:53-61). It ends with one
 * transaction that writes `assets` and, after a confirm, the era head's
 * `ended`: a row with `assets` skips this step for good (S2, R6), so the
 * mark must land with it. Its reports come after that commit.
 */
export async function revertAssets(
	io: RevertPass,
	row: ConversionRevertRow,
	tip: () => Promise<number>
): Promise<void> {
	const { wallet, store } = io;
	const read = store.transaction((tx) => ({
		// Strict: a later build's status throws, so nothing is quarantined or
		// written back over a row this build cannot read, and the step is
		// tried again at the next pass while step 2 still runs.
		digest: readConversionDigest(tx, row.finalDigest),
		record: recordFor(tx, row),
		local: ((): tapgarden.OwnedAssetRecord[] => {
			// The anchors this side selected, for the stranded list only: a
			// plan that does not read (a record this host lost) lists none.
			try {
				const { selected } = storedConversionLocal(tx, row.attempt);
				return Array.isArray(selected) ? selected : [];
			} catch {
				return [];
			}
		})(),
		parent: tx.get(conversionPartKey(row.attempt, 'parent'))
	}));
	const d = read.digest;
	const state = stateOf(d);
	const at = await tip();
	const reports: TapError[] = [];
	let quarantined: tapgarden.OwnedAssetRecord[] = [];
	const unsuspended: string[] = [];
	const stranded: string[] = [];
	const fromConfirmed =
		d?.status === 'confirmed' ||
		(d?.status === 'retracted' && d.from === 'confirmed');
	// None, or retracted from none: confirm wrote nothing, so nothing is due.
	if (d && state !== 'retracted-from-none') {
		// The imports retract would quarantine: from a confirmed row all of
		// them, from a staged one only those step 4 wrote, by retract's own
		// rule and its all-or-none refusal. A record this host cannot find
		// gives no role, and its staged row is taken as the taker's.
		quarantined = fromConfirmed
			? d.imports
			: await stagedPresent(
					wallet,
					d,
					row.direction === 'to-bitcoin' || read.record?.role === 'giver'
				);
		await quarantine(wallet, quarantined);
		if (row.direction === 'to-bitcoin' && d.spends.length) {
			// The parent's joint records come back only while the parent reads
			// unspent: a parent spent, or one this chain cannot prove unspent,
			// keeps them spent, since its close is the engine's
			// (`recoverOutput`). The write is each record exactly as `digest/`
			// stored it before the transition, the pre-image, which lifts the
			// quarantine and keeps `spent` as the store has it.
			const parent = parentOutput(read.parent, read.record);
			if (!parent)
				reports.push(
					said(X.stranded, row, {
						part: 'parent',
						outpoints: outpointsOf(d.spends)
					})
				);
			else if (
				await wallet.chain.isAnchorUnspent(parent.outPoint, parent.script)
			) {
				const back = d.spends.filter((r) => r.anchorOutPoint === parent.at);
				for (const record of back) await wallet.stores.assets.putAsset(record);
				unsuspended.push(...outpointsOf(back));
			}
		}
		if (
			row.direction === 'to-asset' &&
			(fromConfirmed || quarantined.length > 0)
		) {
			// The stranded case (Q2, ts-tap #218): a `selected` anchor that
			// confirm's transition spent cannot come back in this version, as
			// the core never clears `spent`. It is listed and said once, and
			// never imported again (its identity is its outpoint). Its units
			// stay on chain under the giver's keys with their proof files,
			// out of every balance (FRT:992-1008, WAL:1100-1104): a core
			// un-spend is comfort, not safety. One still reserved and unspent
			// is left to step 2's release by the tag. Only a row whose step 4
			// wrote can have one, since the transition writes its outputs and
			// spends its inputs in one write: an anchor that step 2 released
			// at an earlier pass, and an ordinary send spent since, is not.
			const held = new Map(
				(await wallet.stores.assets.listAssets()).map((r) => [
					tapgarden.transitionAssetKey(r),
					r
				])
			);
			for (const s of read.local)
				if (held.get(tapgarden.transitionAssetKey(s))?.spent)
					stranded.push(s.anchorOutPoint);
			if (stranded.length)
				reports.push(
					said(X.stranded, row, { outpoints: [...new Set(stranded)] })
				);
		}
	}
	const assets: NonNullable<ConversionRevertRow['assets']> = {
		at,
		digest: state,
		unsuspended,
		quarantined: outpointsOf(quarantined),
		stranded: [...new Set(stranded)]
	};
	const wrote = store.transaction((tx): boolean => {
		const now = readConversionRevert(tx, row.finalDigest);
		if (!now) throw Error(X.unreadable);
		if (now.assets) return false;
		// The era head after a stuck revert (Q8, N13), read only for a
		// confirmed row (S1): only confirm's step 6 writes a head that names
		// an attempt, and a head this build cannot read must not hold the
		// step for any other row. T4a2's reader ignores the field, and
		// retract's mark spreads the head, so it survives (LCL:846-850).
		if (fromConfirmed) {
			const head = readConversionEra(tx, row.channelId);
			if (head?.attempt === row.attempt)
				tx.put(
					conversionEraKey(row.channelId),
					conversionJson({ ...head, ended: 'stuck' })
				);
		}
		tx.put(
			conversionRevertKey(row.finalDigest),
			conversionJson({ ...now, assets })
		);
		return true;
	});
	if (wrote) for (const report of reports) io.say(report);
}

/** What step 2 ends with: the cancel's inputs its rules kept, and its txid when they kept it. */
interface CoinsEnd {
	kept: string[];
	broadcast?: string;
	/** Said once, with the release. */
	report?: TapError;
}

/**
 * Step 2, the coins (S1): the record's role is not needed, only the
 * `binding` and `cancel` parts, each by its own reader (S1, S3). It runs
 * whatever step 1 did. The units go back at every pass: `releaseAssets`
 * touches only records still reserved under the tag, so at the giver it
 * releases them at the first pass whatever the cancel's state, and after a
 * confirm it finds none (the transition cleared them). No per-coin release
 * is needed (N6): the cancel spends every coin frozen under the
 * conversion's tag, so keeping the cancel's coins is keeping both tags.
 * Undefined while the freeze is kept: the marker waits for the next pass.
 */
export async function revertCoins(
	io: RevertPass,
	row: ConversionRevertRow,
	tip: () => Promise<number>
): Promise<CoinsEnd | undefined> {
	const { wallet, store } = io;
	await wallet.stores.assets.releaseAssets?.(
		conversionReservation(row.attempt)
	);
	const read = store.transaction((tx) => ({
		cancel: tx.get(conversionPartKey(row.attempt, 'cancel')),
		binding: tx.get(conversionPartKey(row.attempt, 'binding'))
	}));
	// No part means no answer the engine holds while the store holds the
	// attempt: a part is written before every answer. A store that lost the
	// attempt may not have it, so that release is said.
	if (read.cancel === undefined)
		return {
			kept: [],
			...(row.record !== 'present' && {
				report: said(X.differs, row, { part: 'cancel', record: row.record })
			})
		};
	let part: ConversionCancelPart;
	try {
		part = readConversionCancelPart(read.cancel);
		if (part.finalDigest !== row.finalDigest) throw Error('cancel');
	} catch (error) {
		// A cancel that may still confirm (S1): both tags stay, and a later
		// build reads it. Said as the cancel says an unreadable part.
		io.once(
			row.finalDigest + '/cancel',
			said(CONVERSION_CANCEL_TEXTS.differs, row, { part: 'cancel' }, error)
		);
		return undefined;
	}
	// The conflict is the stored cancel: it won, and its inputs are spent by
	// a transaction that pays this wallet.
	if (part.txid === row.conflictTxid) return { kept: [] };
	// Another conflict ended the conversion (Q3), so the stored cancel may
	// still be valid: the engine may have sent it, and it stays valid while
	// its inputs are unspent (ACS:275).
	let depth = REVERT_DEPTH;
	try {
		const binding = unpack<ConversionBinding>(unbytes(read.binding!));
		if (!index(binding.minimumDepth)) throw Error('binding');
		depth = Math.max(binding.minimumDepth, REVERT_DEPTH);
	} catch {
		// Without a readable binding (a record the member could not find,
		// whose cancel part still reads), the revert's own finality, said
		// once; the pass does not fail on it (R7).
		io.once(
			row.finalDigest + '/binding',
			said(X.differs, row, { part: 'binding', depth })
		);
	}
	return keptCancel(io, row, part, depth, tip);
}

/**
 * Section 4's kept cancel, at each pass in this order (M1, R1, R3): the
 * cancel buried, an input spent by another transaction, otherwise the
 * stored cancel sent. Every read answers now: a depth is
 * `currentHeight() - height + 1` from a height of at least 1, a height of
 * 0 (`spender`'s while unconfirmed) gives none, and no `buriedBlock` or
 * `waitForConfirmation` is called. The latter polls for up to 600 s, under
 * the wallet lock that sign, the cancel and abandon wait on within 15 s; no
 * proof is built from this depth, so the history's height is its test.
 */
const keptCancel = async (
	io: RevertPass,
	row: ConversionRevertRow,
	part: ConversionCancelPart,
	depth: number,
	tip: () => Promise<number>
): Promise<CoinsEnd | undefined> => {
	const { wallet } = io;
	const chain = wallet.chain;
	const tx = Transaction.fromHex(part.transaction);
	// The cancel's own txid in wire order; `part.txid` is display order.
	const hash = tx.getHash();
	const output = Buffer.from(part.output, 'hex');
	const kept = tx.ins.map((input) => point(input));
	const end = (report?: TapError): CoinsEnd => ({
		kept,
		broadcast: part.txid,
		...(report && { report })
	});
	const now = await tip();
	const deep = (height: number): boolean =>
		height >= 1 && now - height + 1 >= depth;
	const spender =
		typeof chain.spender === 'function' ? chain.spender.bind(chain) : undefined;
	const status =
		typeof chain.transactionStatus === 'function'
			? chain.transactionStatus.bind(chain)
			: undefined;
	// Each input, in wire order with its `scripts` entry: unspent, or its
	// spender when the port can name one.
	const reads: {
		unspent: boolean;
		spend?: { transaction: proof.MsgTx; height: number };
		cancel: boolean;
	}[] = [];
	for (const [n, input] of tx.ins.entries()) {
		const at = { hash: Buffer.from(input.hash), index: input.index };
		const unspent = await chain.isAnchorUnspent(
			at,
			Buffer.from(part.scripts[n], 'hex')
		);
		const spend = !unspent && spender ? await spender(at) : undefined;
		reads.push({
			unspent,
			...(spend && { spend }),
			cancel: !!spend && proof.txid(spend.transaction).equals(hash)
		});
	}
	// 1. The cancel buried: its height from a spender that is the cancel, at
	// a height of at least 1, else from its status confirmed and its block.
	// The cancel pays the wallet, so its confirmation is the freeze's end.
	let height = reads.find((r) => r.cancel && r.spend!.height >= 1)?.spend!
		.height;
	const seen =
		height === undefined && status ? await status(hash, output) : undefined;
	if (seen === 'confirmed') height = await chain.txBlockHeight(hash);
	if (height !== undefined && deep(height)) return end();
	// 2. An input spent by another transaction: nothing is sent over it. Only
	// this wallet signs these coins, so that spender is this wallet's own
	// send, which a winning cancel would evict: the tags stay until it is
	// buried at the depth, a mempool spend or one at height 0 included.
	const foreign = reads.filter((r) => !r.unspent && r.spend && !r.cancel);
	if (foreign.length)
		return foreign.some((r) => deep(r.spend!.height)) ? end() : undefined;
	if (reads.some((r) => !r.unspent && !r.spend)) {
		// Read spent with no spender named: the unspent listing and the
		// history can disagree for a moment, so nothing is sent and the
		// marker waits (R3). A port that cannot name a spender ends the
		// freeze only where nothing can be read: with the cancel absent, or
		// with no status read at all; said, since a send in between could
		// meet a cancel this host cannot see.
		if (spender) return undefined;
		if (status)
			return seen === 'absent'
				? end(said(X.differs, row, { part: 'spender' }))
				: undefined;
		return end(said(X.differs, row, { part: 'reads' }));
	}
	// 3. Every input unspent or spent by the cancel: the stored cancel is
	// sent at each pass, since nothing else sends it again (the engine
	// dropped it at the revert, ACT:2050-2061, :2823-2830, CM:2408-2424) and
	// a mempool can drop it. Its stored fee was accepted when it was
	// signed. A known identical transaction counts as sent; a refusal is
	// said once per process and the marker waits.
	try {
		await wallet.anchor.broadcast(
			proof.decodeTx(Buffer.from(part.transaction, 'hex'))
		);
	} catch (error) {
		io.once(row.finalDigest + '/broadcast', error);
	}
	return undefined;
};

/**
 * One `reverted/` marker's pass, inside the wallet lock (section 4). The
 * marker is read again here, as `release` does, since another pass may have
 * ended it while this one waited. Step 1 runs unless the row has `assets`,
 * and a failure there is said once and tried again at the next pass, while
 * step 2 still runs now (S1). The end is one transaction: `done`, the
 * marker and any `cancel-release/` marker, and only once both steps are
 * done. A crash between any two steps is repaired by the next pass, since
 * every release and write back here is idempotent.
 */
export async function revertMarker(
	io: RevertPass,
	finalDigest: string
): Promise<void> {
	const { wallet, store } = io;
	if (
		store.transaction(
			(tx) => tx.get(conversionRevertedKey(finalDigest)) === undefined
		)
	)
		return;
	const row = store.transaction((tx) => readConversionRevert(tx, finalDigest));
	if (!row) throw Error(X.unreadable);
	const tip = tipOnce(wallet);
	if (!row.assets)
		try {
			await revertAssets(io, row, tip);
		} catch (error) {
			io.once(finalDigest + '/assets', error);
		}
	const end = await revertCoins(io, row, tip);
	if (!end) return;
	const tags = [
		conversionReservation(row.attempt),
		conversionCancelReservation(row.attempt)
	];
	for (const tag of tags) await wallet.anchor.releaseFunding?.(tag);
	if (end.report) io.once(finalDigest + '/released', end.report);
	const at = await tip();
	store.transaction((tx) => {
		const now = readConversionRevert(tx, finalDigest);
		if (!now) throw Error(X.unreadable);
		// `done` only once both steps are done: without `assets` the marker
		// waits, and step 1 runs again at the next pass.
		if (!now.assets) return;
		tx.put(
			conversionRevertKey(finalDigest),
			conversionJson({
				...now,
				done: {
					at,
					released: tags,
					kept: end.kept,
					...(end.broadcast !== undefined && { broadcast: end.broadcast })
				}
			})
		);
		tx.remove(conversionRevertedKey(finalDigest));
		tx.remove(conversionCancelReleaseKey(row.attempt));
	});
}

/**
 * Whether `attempt` has a revert still owed: a `reverted/` marker whose row
 * names it, or, with a record that reads, one at its final digest. Its
 * cancel tag is then that pass's to release, at its end.
 */
const revertOwed = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): boolean => {
	for (const key of tx.keys(REVERTED)) {
		try {
			const raw = tx.get(conversionRevertKey(key.slice(REVERTED.length)));
			if (
				(JSON.parse(raw ?? 'null') as { attempt?: unknown } | null)?.attempt ===
				attempt
			)
				return true;
		} catch {
			// A row that does not parse is matched by the record below.
		}
	}
	try {
		const digest = readConversionAttempt(tx, attempt)?.finalDigest;
		return (
			digest !== undefined &&
			tx.get(conversionRevertedKey(digest)) !== undefined
		);
	} catch {
		return false;
	}
};

/**
 * One `cancel-release/` marker, inside the wallet lock (section 6): a
 * confirm's release of the giver's cancel tag that did not land. With a
 * revert owed for the attempt it is left to that pass, which keeps the
 * tag while a stored cancel may still confirm and deletes this marker at
 * its end.
 */
export async function cancelReleaseMarker(
	io: RevertPass,
	attempt: string
): Promise<void> {
	const { wallet, store } = io;
	const owed = store.transaction((tx) =>
		tx.get(conversionCancelReleaseKey(attempt)) === undefined
			? undefined
			: !revertOwed(tx, attempt)
	);
	if (!owed) return;
	await wallet.anchor.releaseFunding?.(conversionCancelReservation(attempt));
	store.transaction((tx) => tx.remove(conversionCancelReleaseKey(attempt)));
}
