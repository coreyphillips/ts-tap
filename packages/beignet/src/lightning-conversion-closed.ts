import { proof, TapError, tapgarden } from 'ts-tap';
import {
	CONVERSION_LOCK_TEXTS,
	conversionFundingCore,
	quarantine,
	readConversionByAttempt,
	sameRecords,
	type ConversionAttemptContext,
	type ConversionFundingChecked,
	type ConversionLockScope
} from './lightning-conversion-lock';
import { signedContexts } from './lightning-conversion-reanchor';
import { REVERT_DEPTH, type RevertPass } from './lightning-conversion-revert';
import { restoredFundingLocator } from './lightning-dual-backup';
import {
	conversionCancelReservation,
	conversionClosedKey,
	CONVERSION_CLOSED_TEXTS,
	conversionDigestKey,
	conversionJson,
	conversionReservation,
	conversionReverted,
	readConversionAttempt,
	readConversionJson,
	requireLiveConversion
} from './lightning-dual-conversion-store';
import { hex, unhex } from './lightning-dual-funding-data';
import type { ConversionChannelInfo } from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * A released conversion whose channel closed on its candidate's own branch
 * before the lock (#240). The engine keeps that release, never confirms or
 * reverts it, and never adopts once it saw a close, so each side settles
 * its own part here, from `resume()`: cued by the listing, proven by its own
 * chain reads. A `closed/` row, staged first, ends the record; the
 * funding's records are the close's (`recoverOutput`). A moved block
 * quarantines the imports again, and a later pass imports at the next one.
 */

const L = CONVERSION_LOCK_TEXTS;
const C = CONVERSION_CLOSED_TEXTS;
const CODE = BeignetLightningErrorCode.ConversionRefused;
const CLOSED = conversionClosedKey('');
const no = (text: string, cause?: unknown): never => refuse(CODE, text, cause);
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());

/** The `closed/<finalDigest>` row: this side's own part as first made, and the block once settled there. */
export interface ConversionClosedRow {
	version: 1;
	/** The candidate's block, its height and 80-byte header in hex; absent while the settle is owed. */
	block?: { height: number; header: string };
	/** This side's own records on the candidate: the giver's change or withdrawals. */
	imports: tapgarden.OwnedAssetRecord[];
	/** To bitcoin: the parent's joint records, as read before the transition. */
	spends: tapgarden.OwnedAssetRecord[];
}

/** A `closed/` row, else the unreadable text: nothing is written over it. */
const readClosed = (raw: string): ConversionClosedRow => {
	let row: ConversionClosedRow | undefined;
	try {
		row = readConversionJson<ConversionClosedRow>(raw);
	} catch {
		row = undefined;
	}
	const b = row?.block;
	if (
		!row ||
		row.version !== 1 ||
		!Array.isArray(row.imports) ||
		!Array.isArray(row.spends) ||
		(b !== undefined &&
			!(
				Number.isSafeInteger(b?.height) &&
				b.height >= 1 &&
				/^[0-9a-f]{160}$/.test(b.header)
			))
	)
		throw Error(C.unreadable);
	return row;
};

/**
 * The cue: each attempt the listing names `funded` or `released` on a
 * channel it lists `CLOSED` or `FORCE_CLOSED`, which the engine lists so
 * only once it observed a close or requested an exit. A cue only: the pass
 * proves each attempt on the chain.
 */
export const closedConversionCue = (
	rows: readonly ConversionChannelInfo[]
): string[] =>
	rows.flatMap((row) => {
		const c = row.conversion;
		return (String(row.state) === 'CLOSED' ||
			String(row.state) === 'FORCE_CLOSED') &&
			(c?.state === 'funded' || c?.state === 'released') &&
			typeof c.attempt === 'string'
			? [c.attempt.toLowerCase()]
			: [];
	});

/**
 * The pass over every `closed/` row and the signed records `cued` names,
 * one at a time: a detach stops it between records. A settled row needs
 * only its header; the signed records are read only for an owed row or a
 * cued attempt with no settled row. A record's failure is said once per
 * process and it waits for the next pass. Never rejects.
 */
export async function settleClosedConversions(
	io: RevertPass,
	cued: readonly string[],
	live: () => boolean
): Promise<void> {
	const attempts = new Set(cued);
	const todo: [string, ConversionAttemptContext | undefined][] = [];
	try {
		const rows = io.store.transaction((tx) => {
			const settled = new Set<string>();
			const owed = new Set<string>();
			for (const k of tx.keys(CLOSED)) {
				let block = false;
				try {
					block = !!readClosed(tx.get(k)!).block;
				} catch {
					// Read strictly, and said, by its record's turn below.
				}
				(block ? settled : owed).add(k.slice(CLOSED.length));
			}
			const pending = [...attempts].some((a) => {
				try {
					const d = readConversionAttempt(tx, a)?.finalDigest;
					return d !== undefined && !settled.has(d);
				} catch {
					return true;
				}
			});
			return { settled, owed, pending };
		});
		for (const digest of rows.settled) todo.push([digest, undefined]);
		if (rows.owed.size || rows.pending)
			for (const [digest, c] of signedContexts(io))
				if (
					!rows.settled.has(digest) &&
					(rows.owed.has(digest) || attempts.has(hex(c.attempt)))
				)
					todo.push([digest, c]);
	} catch (error) {
		io.once('closed', error);
		return;
	}
	for (const [digest, c] of todo) {
		if (!live()) return;
		try {
			await closedRecord(io, digest, c);
		} catch (error) {
			io.once('closed/' + digest, error);
		}
	}
}

/** One record, with its context unless its row is settled: every chain read outside the wallet lock, the writes under it. */
const closedRecord = async (
	io: RevertPass,
	digest: string,
	c: ConversionAttemptContext | undefined
): Promise<void> => {
	const { wallet, store } = io;
	const key = conversionClosedKey(digest);
	const first = store.transaction((tx) => ({
		raw: tx.get(key),
		// A confirm or a revert owns the outcome, never this pass.
		owned:
			tx.get(conversionDigestKey(digest)) !== undefined ||
			conversionReverted(tx, digest)
	}));
	if (first.owned) return;
	const row = first.raw === undefined ? undefined : readClosed(first.raw);
	if (row?.block) return closedAgain(io, key, first.raw!, row);
	if (!c) return;
	// Confirm's scope rules: it refuses both, so this pass does.
	if (
		wallet.network !== 'regtest' ||
		restoredFundingLocator(store, c.channelId)
	)
		return;
	const chain = wallet.chain;
	// The depth read below must answer now: a port without it waits on nothing.
	if (typeof chain.transactionStatus !== 'function') return;
	const s = readConversionByAttempt(store, c);
	// The late settle's depth read, which never waits; then the close on the
	// candidate's branch, its funding output spent, which the engine, having
	// seen it, never adopts over; then the block and the core there.
	const depth = Math.max(s.binding.minimumDepth, REVERT_DEPTH);
	const id = proof.txid(s.tx);
	const at = { hash: id, index: s.final.fundingIndex };
	const script = s.tx.txOut[at.index].pkScript;
	if ((await chain.transactionStatus(id, script)) !== 'confirmed') return;
	const height = await chain.txBlockHeight(id);
	if (!(height >= 1 && (await chain.currentHeight()) - height + 1 >= depth))
		return;
	if (await chain.isAnchorUnspent(at, script)) return;
	let b: proof.AnchorBlock;
	try {
		b = await tapgarden.buriedBlock(chain, s.tx, depth);
	} catch (error) {
		return no(L.depth, error);
	}
	if (b.height !== height) no(L.depth);
	const inBlock = {
		blockHash: display(proof.blockHash(b.header)),
		blockHeight: b.height
	};
	const checked = await conversionFundingCore(wallet, s, inBlock, b);
	// This side's own records only: the funding's are watch-only, the close's.
	const outputs = checked.imports.filter((i) => !i.record.watchOnly);
	const made = outputs.map((o) => o.record);
	if (row && !sameRecords(row.imports, made)) no(L.conflicts);
	await wallet.lock('wallet', () =>
		closedWrites(io, s, key, first.raw, outputs, made, checked.spends, b)
	);
};

/**
 * Inside the wallet lock, the rows read again: the row staged once, then
 * confirm's transition over this side's own part (its records'
 * `spentExternally` as read lifts a quarantine), the tags, the block. Each
 * step repeats unchanged after a crash.
 */
const closedWrites = async (
	io: RevertPass,
	s: ConversionLockScope,
	key: string,
	raw: string | undefined,
	outputs: ConversionFundingChecked['imports'],
	made: tapgarden.OwnedAssetRecord[],
	spends: tapgarden.OwnedAssetRecord[],
	b: proof.AnchorBlock
): Promise<void> => {
	const { wallet, store } = io;
	const attempt = s.attempt;
	const digest = s.record.finalDigest!;
	// What the transition writes with, before the row ends the record, as
	// confirm checks it before its stage.
	if (
		(s.local.selected.length || spends.length) &&
		!wallet.stores.commitAssetTransition
	)
		no(L.storage);
	const staged = store.transaction((tx): ConversionClosedRow | undefined => {
		if (requireLiveConversion(tx, attempt)?.state !== 'signed') no(L.differs);
		if (
			tx.get(key) !== raw ||
			tx.get(conversionDigestKey(digest)) !== undefined ||
			conversionReverted(tx, digest)
		)
			return undefined;
		if (raw !== undefined) return readClosed(raw);
		const next: ConversionClosedRow = { version: 1, imports: made, spends };
		tx.put(key, conversionJson(next));
		return next;
	});
	if (!staged) return;
	// The to-asset taker has neither inputs nor outputs: no write.
	if (s.local.selected.length || staged.spends.length) {
		if (!wallet.stores.commitAssetTransition) no(L.storage);
		for (const at of new Set(outputs.map((o) => o.record.anchorOutPoint)))
			await wallet.anchor.protectAnchor?.(at);
		if (
			!(await wallet.stores.commitAssetTransition!({
				reservationId: conversionReservation(attempt),
				inputs: s.local.selected,
				jointInputs: staged.spends,
				outputs
			}))
		)
			no(L.conflicts);
	}
	// The candidate at the depth spent every coin and record either tag
	// holds, and no cancel can confirm over it: both go, with the units.
	await wallet.stores.assets.releaseAssets?.(conversionReservation(attempt));
	for (const tag of [
		conversionReservation(attempt),
		conversionCancelReservation(attempt)
	])
		await wallet.anchor.releaseFunding?.(tag);
	const block = {
		height: b.height,
		header: hex(proof.encodeBlockHeader(b.header))
	};
	const wrote = store.transaction((tx): boolean => {
		const now = tx.get(key);
		if (now === undefined || readClosed(now).block) return false;
		tx.put(key, conversionJson({ ...staged, block }));
		return true;
	});
	if (wrote)
		io.say(
			new TapError(CODE, C.closed, {
				details: {
					finalDigest: digest,
					attempt,
					channelId: s.record.channelId,
					blockHash: display(proof.blockHash(b.header)),
					blockHeight: b.height
				}
			})
		);
};

/**
 * A settled row: its block's header checked, a throw counting as moved.
 * Moved, then under the lock with the row read again, the imports
 * quarantined and the block dropped, in that order. The row stays, so the
 * record stays ended.
 */
const closedAgain = async (
	io: RevertPass,
	key: string,
	raw: string,
	row: ConversionClosedRow
): Promise<void> => {
	const { wallet, store } = io;
	try {
		await wallet.chain.verifyHeader(
			proof.decodeBlockHeader(unhex(row.block!.header)),
			row.block!.height
		);
		return;
	} catch {
		// The block left the active chain, or its header cannot be checked.
	}
	await wallet.lock('wallet', async () => {
		if (store.transaction((tx) => tx.get(key)) !== raw) return;
		await quarantine(wallet, row.imports);
		store.transaction((tx) => {
			if (tx.get(key) === raw)
				tx.put(key, conversionJson({ ...row, block: undefined }));
		});
	});
};
