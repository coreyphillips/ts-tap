import { proof, TapError, tapgarden } from 'ts-tap';
import {
	CONVERSION_LOCK_TEXTS,
	conversionFundingCore,
	quarantine,
	readConversionByAttempt,
	sameRecords,
	takerImport,
	type ConversionAnchorBlock,
	type ConversionAttemptContext,
	type ConversionFundingChecked,
	type ConversionLockScope
} from './lightning-conversion-lock';
import { REVERT_DEPTH, type RevertPass } from './lightning-conversion-revert';
import { restoredFundingLocator } from './lightning-dual-backup';
import {
	conversionDigestKey,
	conversionJson,
	conversionNamespace,
	conversionReservation,
	conversionRevertKey,
	CONVERSION_REVERT_TEXTS,
	CONVERSION_SETTLE_TEXTS,
	readConversionRevert,
	readConversionSettle,
	requireLiveConversion,
	type ConversionRevertRow,
	type ConversionSettle
} from './lightning-dual-conversion-store';
import { hex } from './lightning-dual-funding-data';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The late settle (#2151 T4b3, contract v1.1): a `'conflict'` revert
 * releases the giver's coins and units on the engine's word, 6 deep, and a
 * reorganisation deeper than that can still confirm the candidate. The
 * engine then holds the channel and never adopts it, so no lock member
 * comes: the host imports what the conversion moved, at the trade's
 * figures, and takes the seller's asset inputs out of the balance itself.
 * The channel stays held, and no `era/` head is written. It runs from
 * `resume()`, cued by the listing's hold, proven by this host's own chain
 * reads, which can wait and so run outside the wallet lock; only the writes
 * take it.
 */

const L = CONVERSION_LOCK_TEXTS;
const X = CONVERSION_REVERT_TEXTS;
const S = CONVERSION_SETTLE_TEXTS;
const CODE = BeignetLightningErrorCode.ConversionRefused;
const REVERTS = conversionNamespace + 'revert/';
const key = tapgarden.transitionAssetKey;
const no = (text: string, cause?: unknown): never => refuse(CODE, text, cause);
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());

/** A report of the settle, by its text, with what it names. */
const said = (
	text: string,
	row: Pick<ConversionRevertRow, 'finalDigest' | 'attempt'>,
	details: Record<string, unknown> = {},
	cause?: unknown
): TapError =>
	new TapError(CODE, text, {
		details: { finalDigest: row.finalDigest, attempt: row.attempt, ...details },
		...(cause !== undefined && { cause })
	});

/** A settle staged at the block `c` names: its hash and its height. */
const atBlock = (s: ConversionSettle, c: ConversionAnchorBlock): boolean =>
	s.blockHash === c.blockHash && s.blockHeight === c.blockHeight;

/**
 * The context rebuilt from the revert row (S3): every field the engine told
 * there that the reader compares, the attempt's id as the bytes it reads.
 */
const contextOf = (row: ConversionRevertRow): ConversionAttemptContext => ({
	channelId: row.channelId,
	peer: row.peer,
	attempt: Buffer.from(row.attempt, 'hex'),
	direction: row.direction,
	finalDigest: row.finalDigest,
	fundingTxid: row.fundingTxid,
	fundingOutputIndex: row.fundingOutputIndex
});

/**
 * The settle pass over the revert rows of `held`, the channels `resume()`
 * cued (section 1), one row at a time: a detach stops it between rows, as
 * the revert pass. A row's failure is said once per process and the row
 * waits for the next pass. Never rejects.
 */
export async function settleConversions(
	io: RevertPass,
	held: readonly string[],
	live: () => boolean
): Promise<void> {
	const channels = new Set(held);
	if (!channels.size) return;
	let digests: string[];
	try {
		digests = io.store.transaction((tx) =>
			tx.keys(REVERTS).map((k) => k.slice(REVERTS.length))
		);
	} catch (error) {
		io.once('settle', error);
		return;
	}
	for (const digest of digests) {
		if (!live()) return;
		try {
			await settleRow(io, digest, channels);
		} catch (error) {
			io.once('settle/' + digest, error);
		}
	}
}

/**
 * One revert row (sections 1 and 2): the rows the pass takes, then the
 * checks in their order, every chain read outside the wallet lock, then
 * the writes under it (section 4). A skip writes nothing.
 */
const settleRow = async (
	io: RevertPass,
	digest: string,
	channels: ReadonlySet<string>
): Promise<void> => {
	const { wallet, store } = io;
	const raw = store.transaction((tx) => tx.get(conversionRevertKey(digest)));
	if (raw === undefined) return;
	// A row of a channel the listing did not cue costs this one parse; one
	// that does not parse is read strictly below, and said.
	let channel: unknown;
	try {
		channel = (JSON.parse(raw) as { channelId?: unknown } | null)?.channelId;
	} catch {
		channel = undefined;
	}
	if (typeof channel === 'string' && !channels.has(channel)) return;
	const row = store.transaction((tx) => readConversionRevert(tx, digest));
	if (!row || !channels.has(row.channelId)) return;
	// Only a conflict revert can confirm late and be watched for it (fact 1).
	// The gate is T4b2's `assets`, which says its pass has seen the row, and
	// not `done` (S2): the settle touches no coin, its quarantine and the
	// pass's `releaseAssets(tag)` commute (the one keeps `reservedBy`, the
	// other `spentExternally`), and `done` never comes while a cancel part
	// this build cannot read keeps both tags.
	if (row.cause !== 'conflict' || !row.assets) return;
	if (readConversionSettle(row)?.status === 'settled') return;
	const skip = (part: string, cause?: unknown): void =>
		io.once(
			'settle/' + digest + '/' + part,
			said(X.differs, row, { part }, cause)
		);
	const chain = wallet.chain;
	// The depth read below needs a read that answers now: a port without
	// one settles nothing rather than wait.
	if (typeof chain.transactionStatus !== 'function')
		return skip('transactionStatus');
	// Confirm's scope rules (N6): it refuses both, so the settle does.
	if (wallet.network !== 'regtest') return skip('regtest');
	if (restoredFundingLocator(store, row.channelId)) return skip('restored');
	// 1. The scope by `readConversionByAttempt` over the row's own context
	// (S3), never the parts by hand: it ties the row to the record (its
	// channel, peer, direction and final digest) and to `final` (the
	// candidate's txid and output), requires `signed`, and reads every part
	// the core reads. So the depth read, the block and the files all come
	// from the one transaction `final` keeps. No lock, no chain.
	let s: ConversionLockScope;
	let depth: number;
	try {
		s = readConversionByAttempt(store, contextOf(row));
		// The depth the revert itself counted as final (Q5), over a lock depth
		// that is a whole number of at least 1, which the core's file moves
		// wait for too.
		const lock = s.binding.minimumDepth;
		if (!Number.isSafeInteger(lock) || lock < 1)
			throw Error('Unreadable binding depth');
		depth = Math.max(lock, REVERT_DEPTH);
	} catch (error) {
		return skip('record', error);
	}
	// 2. The depth read, which never waits: a status and a height from the
	// history as it stands, and the tip. `buriedBlock` and the files' moves
	// call `waitForConfirmation`, which polls for up to 600 s, so they come
	// only past the depth, and outside the wallet lock, which sign, the
	// cancel and abandon wait on within 15 s. A height of 0 is no depth.
	// Short of it, nothing is written or said: the next pass reads again.
	const id = proof.txid(s.tx);
	const status = await chain.transactionStatus(
		id,
		s.tx.txOut[s.final.fundingIndex].pkScript
	);
	if (status !== 'confirmed') return;
	const height = await chain.txBlockHeight(id);
	if (!(height >= 1 && (await chain.currentHeight()) - height + 1 >= depth))
		return;
	// 3. A settle staged at another height is the per-block rule's, in the
	// lock (step 3 there): nothing is written for it before that rule lets
	// it be re-staged, and no file of it is written before then.
	// 4. The block, past the depth, so `buriedBlock` answers at its first
	// poll; a reorganisation since the depth read can make it wait, but no
	// lock is held here and `resume()` does not await this pass. Its height
	// is the depth read's, else the depth text.
	let b: proof.AnchorBlock;
	try {
		b = await tapgarden.buriedBlock(chain, s.tx, depth);
	} catch (error) {
		return no(L.depth, error);
	}
	if (b.height !== height) no(L.depth);
	const c: ConversionAnchorBlock = {
		blockHash: display(proof.blockHash(b.header)),
		blockHeight: b.height
	};
	// 5. The core at that block (section 3): the inclusion check, to
	// bitcoin the joint records, then the files re-anchored there. No lock
	// check: there is no engine lock for a reverted candidate.
	const checked = await conversionFundingCore(wallet, s, c, b);
	await wallet.lock('wallet', () => settleWrites(io, row, s, c, checked));
};

/**
 * Section 4, inside the wallet lock: no chain read here, only the store,
 * which every write checks again in its own step. A crash between any two
 * steps is repaired by the next pass: a staged settle runs again with its
 * stored lists, and every asset-store write is idempotent.
 */
const settleWrites = async (
	io: RevertPass,
	first: ConversionRevertRow,
	s: ConversionLockScope,
	c: ConversionAnchorBlock,
	checked: Pick<ConversionFundingChecked, 'imports' | 'spends'>
): Promise<void> => {
	const { wallet, store } = io;
	const digest = first.finalDigest;
	const attempt = s.attempt;
	// 1. The row read again: another pass may have settled it while this one
	// read the chain. A `digest/` row means a confirm ran for this candidate,
	// which a conflict revert never meets (fact 3): settling over it would
	// import twice, so it stops here, said, with nothing written.
	const read = store.transaction((tx) => {
		const row = readConversionRevert(tx, digest);
		if (!row) throw Error(X.unreadable);
		return {
			row,
			settle: readConversionSettle(row),
			confirmed: tx.get(conversionDigestKey(digest)) !== undefined
		};
	});
	if (read.settle?.status === 'settled') return;
	if (read.confirmed)
		return io.once(
			'settle/' + digest + '/digest',
			said(X.differs, read.row, { part: 'digest' })
		);
	// 2. What the direction and role write with, as confirm checks it.
	if (
		s.toAsset
			? s.giver && !wallet.stores.suspendAssetOutputs
			: !wallet.stores.commitAssetTransition
	)
		no(L.storage);
	// 3. The per-block rule and its re-stage (N4). A settle staged at this
	// block goes on. One staged at another block is off the best chain: this
	// pass's block is the best chain's at the depth read's height, from a
	// header `buriedBlock` checked. It is followed to this block only when
	// the records this pass made compare equal to the staged ones: a record's
	// identity is its asset and outpoint, the same at any block, so the
	// follow imports nothing twice, and its files are written again,
	// re-anchored here. Records that differ are said, and nothing is done.
	const made = checked.imports.map((i) => i.record);
	if (
		read.settle &&
		!atBlock(read.settle, c) &&
		!sameRecords(read.settle.imports, made)
	)
		return io.once(
			'settle/' + digest + '/block',
			said(X.differs, read.row, {
				part: 'block',
				blockHash: read.settle.blockHash,
				blockHeight: read.settle.blockHeight
			})
		);
	// To an asset, the giver's selected anchors (N2, Q7): the revert released
	// them, and the candidate spent them, so a transition would refuse them,
	// and reserving them again races any parcel. They are quarantined by
	// anchor, as the freighter marks a spent anchor (`markSpentExternally`):
	// every record the store holds unspent and not watch-only at each
	// selected outpoint, not only propose's copies, so a record propose
	// skipped there leaves the balance too. A selected record the store
	// holds spent is a wallet send after the release that this confirmation
	// evicted: said once, its outputs the freighter's to find spent.
	let quarantined: tapgarden.OwnedAssetRecord[] = [];
	let evicted: string[] = [];
	if (!read.settle && s.toAsset && s.giver) {
		const anchors = new Set(s.local.selected.map((r) => r.anchorOutPoint));
		const held = await wallet.stores.assets.listAssets();
		quarantined = held.filter(
			(r) => anchors.has(r.anchorOutPoint) && !r.spent && !r.watchOnly
		);
		const now = new Map(held.map((r) => [key(r), r]));
		evicted = [
			...new Set(
				s.local.selected
					.filter((r) => now.get(key(r))?.spent)
					.map((r) => r.anchorOutPoint)
			)
		];
	}
	// 4. Staged once, in one transaction with confirm's own checks of the
	// record, and kept on a repeat. A re-stage keeps the staged lists and
	// moves the block. Each write puts back the row read again, with only
	// `settle` replaced, so T4b2's fields and a later build's stay.
	const staged = store.transaction((tx): ConversionSettle => {
		const record = requireLiveConversion(tx, attempt);
		if (record?.state !== 'signed') no(L.differs);
		const now = readConversionRevert(tx, digest);
		if (!now) throw Error(X.unreadable);
		const was = readConversionSettle(now);
		if (was && atBlock(was, c)) return was;
		const next: ConversionSettle = was
			? { ...was, blockHash: c.blockHash, blockHeight: c.blockHeight }
			: {
					status: 'staged',
					blockHash: c.blockHash,
					blockHeight: c.blockHeight,
					imports: made,
					spends: checked.spends,
					quarantined
				};
		tx.put(
			conversionRevertKey(digest),
			conversionJson({ ...now, settle: next })
		);
		return next;
	});
	// The repeat compare (N3), as confirm's: the records this pass made must
	// be the staged ones by `sameRecords`, which never reads
	// `spentExternally`. `spends` and `quarantined` are not compared: the
	// transition marks the joint records `spentExternally`, so a compare
	// would refuse every repeat. Every write below uses the staged lists.
	if (staged.status !== 'staged' || !sameRecords(staged.imports, made))
		no(L.conflicts);
	if (evicted.length)
		io.once(
			'settle/' + digest + '/selected',
			said(X.differs, first, { part: 'selected', outpoints: evicted })
		);
	// 5. The asset store, by direction and role (Q7), with this run's
	// re-anchored files, under the attempt's own reservation. No coin call
	// but `protectAnchor` (N7): the revert released the coins, and the
	// candidate spent the giver's.
	const files = new Map(checked.imports.map((i) => [key(i.record), i.file]));
	const outputs = staged.imports.map((record) => ({
		record,
		file: files.get(key(record))!
	}));
	for (const at of new Set(outputs.map((o) => o.record.anchorOutPoint)))
		await wallet.anchor.protectAnchor?.(at);
	if (!s.toAsset) {
		// To bitcoin, at both sides, the parent's joint records leave in one
		// transition; the giver's withdrawals come in with it, owned. It
		// spends no selected input: to bitcoin there is none.
		if (
			!(await wallet.stores.commitAssetTransition!({
				reservationId: conversionReservation(attempt),
				inputs: [],
				jointInputs: staged.spends,
				outputs
			}))
		)
			no(L.conflicts);
	} else {
		if (s.giver) await quarantine(wallet, staged.quarantined);
		await takerImport(wallet, outputs);
	}
	// 6. Settled, with the rest of the row as read again. The channel stays
	// held, and no `era/` head is written: the engine never adopts a
	// reverted candidate. Said once, after the commit, by a reporter that
	// cannot change it.
	const wrote = store.transaction((tx): boolean => {
		const now = readConversionRevert(tx, digest);
		if (!now) throw Error(X.unreadable);
		if (readConversionSettle(now)?.status === 'settled') return false;
		tx.put(
			conversionRevertKey(digest),
			conversionJson({ ...now, settle: { ...staged, status: 'settled' } })
		);
		return true;
	});
	if (wrote)
		io.say(
			said(S.settled, first, {
				channelId: first.channelId,
				blockHash: c.blockHash,
				blockHeight: c.blockHeight
			})
		);
};
