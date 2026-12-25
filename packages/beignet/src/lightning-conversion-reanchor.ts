import { proof, tapgarden } from 'ts-tap';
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
import { REVERT_DEPTH, type RevertPass } from './lightning-conversion-revert';
import { restoredFundingLocator } from './lightning-dual-backup';
import {
	conversionJson,
	conversionNamespace,
	conversionPartKey,
	conversionReservation,
	readConversionAttempt,
	readConversionDigest,
	readConversionFinal,
	readConversionJson,
	type ConversionDigestRow
} from './lightning-dual-conversion-store';
import { hex, unbytes, unhex } from './lightning-dual-funding-data';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The re-anchor of a retracted conversion's own outputs (#240). The engine
 * never confirms a retracted adoption again, so when its candidate is
 * mined in another block, the giver's outputs outside the channel's
 * funding (its asset change, or its withdrawals) come back here once the
 * candidate is buried at the late settle's depth: confirm's transition
 * repeated over them alone, their files rebuilt at the new block, which
 * lifts the quarantine in the same write. The funding's records stay
 * quarantined. A row keeps the block; a reorganisation of it quarantines
 * the outputs again and removes the row, so a later pass re-anchors.
 */

const L = CONVERSION_LOCK_TEXTS;
const CODE = BeignetLightningErrorCode.ConversionRefused;
const DIGESTS = conversionNamespace + 'digest/';
const ATTEMPTS = conversionNamespace + 'attempt/';
const key = tapgarden.transitionAssetKey;
const no = (text: string, cause?: unknown): never => refuse(CODE, text, cause);
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());

/** A re-anchor row this build cannot read, said; nothing is written over it. */
export const CONVERSION_REANCHOR_UNREADABLE =
	'Unreadable asset conversion re-anchor';

/** The pass's row for a retracted conversion it re-anchored, keyed by the final digest. */
export const conversionReanchorKey = (finalDigest: string): string =>
	conversionNamespace + 'reanchor/' + finalDigest;

/** The block the outputs were re-anchored at, its 80-byte header for each later check, and the records written. */
export interface ConversionReanchorRow {
	version: 1;
	blockHeight: number;
	/** The candidate's block header, 80 bytes in hex. */
	blockHeader: string;
	imports: tapgarden.OwnedAssetRecord[];
}

const readReanchor = (raw: string): ConversionReanchorRow => {
	let row: ConversionReanchorRow | undefined;
	try {
		row = readConversionJson<ConversionReanchorRow>(raw);
	} catch {
		row = undefined;
	}
	if (
		!row ||
		row.version !== 1 ||
		!Number.isSafeInteger(row.blockHeight) ||
		row.blockHeight < 1 ||
		!/^[0-9a-f]{160}$/.test(row.blockHeader) ||
		!Array.isArray(row.imports) ||
		!row.imports.length
	)
		throw Error(CONVERSION_REANCHOR_UNREADABLE);
	return row;
};

/**
 * Every `digest/` row in turn, one at a time: a detach stops it between
 * rows. A row's failure is said once per process and the row waits for
 * the next pass. Never rejects.
 */
export async function reanchorConversions(
	io: RevertPass,
	live: () => boolean
): Promise<void> {
	let digests: string[];
	try {
		digests = io.store.transaction((tx) =>
			tx.keys(DIGESTS).map((k) => k.slice(DIGESTS.length))
		);
	} catch (error) {
		io.once('reanchor', error);
		return;
	}
	let signed: Map<string, ConversionAttemptContext> | undefined;
	for (const digest of digests) {
		if (!live()) return;
		try {
			await reanchorRow(io, digest, () => (signed ??= signedContexts(io)));
		} catch (error) {
			io.once('reanchor/' + digest, error);
		}
	}
}

/**
 * The confirmation's ids of each signed record, by final digest, from the
 * record and its `final` part; a record or part that does not read is
 * passed over. The closed pass (`lightning-conversion-closed.ts`) reads
 * them too.
 */
export const signedContexts = (
	io: RevertPass
): Map<string, ConversionAttemptContext> =>
	io.store.transaction((tx) => {
		const out = new Map<string, ConversionAttemptContext>();
		for (const k of tx.keys(ATTEMPTS)) {
			const attempt = k.slice(ATTEMPTS.length);
			if (!/^[0-9a-f]{64}$/.test(attempt)) continue;
			try {
				const r = readConversionAttempt(tx, attempt);
				const raw = tx.get(conversionPartKey(attempt, 'final'));
				if (r?.state !== 'signed' || !r.finalDigest || raw === undefined)
					continue;
				const final = readConversionFinal(raw);
				const funding = proof.decodeTx(unbytes(final.transaction));
				out.set(r.finalDigest, {
					channelId: r.channelId,
					peer: r.peer,
					direction: r.direction,
					attempt: Buffer.from(attempt, 'hex'),
					finalDigest: r.finalDigest,
					fundingTxid: display(proof.txid(funding)),
					fundingOutputIndex: final.fundingIndex
				});
			} catch {
				// Names no candidate here.
			}
		}
		return out;
	});

/** One `digest/` row: every chain read outside the wallet lock, the writes under it. */
const reanchorRow = async (
	io: RevertPass,
	digest: string,
	signed: () => Map<string, ConversionAttemptContext>
): Promise<void> => {
	const { wallet, store } = io;
	const row = store.transaction((tx) => readConversionDigest(tx, digest));
	if (row?.status !== 'retracted') return;
	// The outputs this host imported outside the channel's funding: the
	// giver's. The funding's own records are watch-only.
	const owned = row.imports.filter((r) => !r.watchOnly);
	if (!owned.length) return;
	const doneKey = conversionReanchorKey(digest);
	const doneRaw = store.transaction((tx) => tx.get(doneKey));
	if (doneRaw !== undefined) return reanchoredAgain(io, doneKey, doneRaw);
	const c = signed().get(digest);
	if (!c) return;
	if (restoredFundingLocator(store, c.channelId)) return;
	const chain = wallet.chain;
	// The depth read below must answer now: a port without it waits on nothing.
	if (typeof chain.transactionStatus !== 'function') return;
	const s = readConversionByAttempt(store, c);
	// Only records the store holds as imported: a crash before confirm's
	// transition left nothing to bring back.
	const held = new Map(
		(await wallet.stores.assets.listAssets()).map((r) => [key(r), r])
	);
	if (owned.some((r) => held.get(key(r))?.asset !== r.asset)) return;
	// The late settle's depth read (its step 2), which never waits, then the
	// block, past the depth, and the core at it: the inclusion check, to
	// bitcoin the parent's joint records, then the files re-anchored there.
	const depth = Math.max(s.binding.minimumDepth, REVERT_DEPTH);
	const id = proof.txid(s.tx);
	const status = await chain.transactionStatus(
		id,
		s.tx.txOut[s.final.fundingIndex].pkScript
	);
	if (status !== 'confirmed') return;
	const height = await chain.txBlockHeight(id);
	if (!(height >= 1 && (await chain.currentHeight()) - height + 1 >= depth))
		return;
	let b: proof.AnchorBlock;
	try {
		b = await tapgarden.buriedBlock(chain, s.tx, depth);
	} catch (error) {
		return no(L.depth, error);
	}
	if (b.height !== height) no(L.depth);
	const checked = await conversionFundingCore(
		wallet,
		s,
		{ blockHash: display(proof.blockHash(b.header)), blockHeight: b.height },
		b
	);
	const outputs = checked.imports.filter((i) => !i.record.watchOnly);
	if (
		!sameRecords(
			owned,
			outputs.map((o) => o.record)
		)
	)
		no(L.conflicts);
	await wallet.lock('wallet', () =>
		reanchorWrites(io, digest, s, row, outputs, b)
	);
};

/**
 * Inside the wallet lock, the rows read again: confirm's transition
 * repeated over the owned outputs, with their files at the new block and
 * `spentExternally` as the core read it, so the quarantine is lifted in the
 * store's one write; then the row. A crash between them repeats the same
 * transition at the next pass.
 */
const reanchorWrites = async (
	io: RevertPass,
	digest: string,
	s: ConversionLockScope,
	first: ConversionDigestRow,
	outputs: ConversionFundingChecked['imports'],
	b: proof.AnchorBlock
): Promise<void> => {
	const { wallet, store } = io;
	const doneKey = conversionReanchorKey(digest);
	const now = store.transaction((tx) => ({
		row: readConversionDigest(tx, digest),
		done: tx.get(doneKey)
	}));
	if (now.row?.status !== 'retracted' || now.done !== undefined) return;
	if (!wallet.stores.commitAssetTransition) no(L.storage);
	for (const at of new Set(outputs.map((o) => o.record.anchorOutPoint)))
		await wallet.anchor.protectAnchor?.(at);
	if (
		!(await wallet.stores.commitAssetTransition!({
			reservationId: conversionReservation(s.attempt),
			inputs: s.local.selected,
			jointInputs: first.spends,
			outputs
		}))
	)
		no(L.conflicts);
	const done: ConversionReanchorRow = {
		version: 1,
		blockHeight: b.height,
		blockHeader: hex(proof.encodeBlockHeader(b.header)),
		imports: outputs.map((o) => o.record)
	};
	store.transaction((tx) => {
		if (tx.get(doneKey) === undefined) tx.put(doneKey, conversionJson(done));
	});
};

/**
 * A re-anchored row: its block's header checked outside the wallet lock, a
 * throw counting as moved. Moved, then under the lock with the row read
 * again, the outputs quarantined and the row removed, in that order, so a
 * crash between them quarantines again; a later pass re-anchors at the
 * candidate's next block.
 */
const reanchoredAgain = async (
	io: RevertPass,
	doneKey: string,
	raw: string
): Promise<void> => {
	const { wallet, store } = io;
	const done = readReanchor(raw);
	try {
		await wallet.chain.verifyHeader(
			proof.decodeBlockHeader(unhex(done.blockHeader)),
			done.blockHeight
		);
		return;
	} catch {
		// The block left the active chain, or its header cannot be checked.
	}
	await wallet.lock('wallet', async () => {
		if (store.transaction((tx) => tx.get(doneKey)) !== raw) return;
		await quarantine(wallet, done.imports);
		store.transaction((tx) => {
			if (tx.get(doneKey) === raw) tx.remove(doneKey);
		});
	});
};
