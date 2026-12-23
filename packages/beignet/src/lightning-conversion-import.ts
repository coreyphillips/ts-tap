import { proof, TapError, tapgarden } from 'ts-tap';
import {
	CONVERSION_LOCK_TEXTS,
	matchedFiles,
	quarantine,
	sameRecords,
	takerImport,
	type ConversionAnchorBlock,
	type ConversionFundingChecked,
	type Expected
} from './lightning-conversion-lock';
import type { ConversionOutputRow } from './lightning-conversion-owned';
import { REVERT_DEPTH, type RevertPass } from './lightning-conversion-revert';
import {
	conversionOutputPrefix,
	readConversionOutputRow,
	restoredFundingLocator
} from './lightning-dual-backup';
import { conversionReservation } from './lightning-dual-conversion-store';
import { hex, point, unhex } from './lightning-dual-funding-data';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The restored import of a giver's owned conversion outputs (#2151 T7b,
 * contract v1.2 section 4). A conversion's giver imports its withdrawal
 * (to bitcoin) or its change (to an asset) at confirm, and the engine asks
 * confirm only until it has recorded the confirmation, so a primary
 * restored from a backup is never asked again for a conversion its engine
 * confirmed before the loss. This pass brings those outputs home from the
 * backup's owned rows, once the candidate is buried, by this host's own
 * chain reads. It runs from `resume()` after the late settle, on regtest
 * only, over the rows a restored store holds: the original device projects
 * them at each backup and never writes one.
 *
 * It never signs, publishes, releases a reservation or writes a conversion
 * row. Its writes are the asset store's, as confirm's and the late
 * settle's are, and one import row per owned row, under a scope no backup
 * carries, so a store restored again from the same backup imports again
 * into its own asset store.
 */

/** What the restored import refuses with, beside the lock's storage and quarantine texts. */
export const CONVERSION_IMPORT_TEXTS = {
	candidate: 'Restored conversion output differs from its candidate',
	store: 'Restored conversion output differs from the asset store',
	unreadable: 'Unreadable restored conversion import'
} as const;

const T = CONVERSION_IMPORT_TEXTS;
const L = CONVERSION_LOCK_TEXTS;
const CODE = BeignetLightningErrorCode.ConversionRefused;
const key = tapgarden.transitionAssetKey;
const no = (text: string, cause?: unknown): never => refuse(CODE, text, cause);
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const textOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

/**
 * The import row of an owned row (#2151 T7b, N3): keyed by channel and
 * final digest, as the owned row is, so one digest under two channels
 * imports both. Under the host's channel scope, which no backup carries
 * and no listing reads broadly.
 */
export const conversionImportPrefix = 'tap/channel/v1/conversion-import/';
export const conversionImportKey = (
	channelId: string,
	finalDigest: string
): string => conversionImportPrefix + channelId + '/' + finalDigest;

/**
 * What the pass wrote for an owned row (S3, M1): the import at a block,
 * with its 80-byte header, which each later pass checks, and the records
 * it built, which a moved block quarantines; or the row ended by a
 * spender of one of the candidate's inputs, buried, which each later pass
 * reads again.
 */
export type ConversionImportRow =
	| {
			version: 1;
			outcome: 'imported';
			channelId: string;
			blockHeight: number;
			/** The candidate's block header, 80 bytes in hex. */
			blockHeader: string;
			imports: tapgarden.OwnedAssetRecord[];
	  }
	| {
			version: 1;
			outcome: 'ended';
			channelId: string;
			/** The spender's txid, display order. */
			txid: string;
			height: number;
			/** The candidate's input it spent, `txid:vout`. */
			input: string;
	  };

/** The pass's own row, or a throw when it does not read: the owned row then waits, said. */
const readImport = (raw: string, channelId: string): ConversionImportRow => {
	let row: ConversionImportRow;
	try {
		row = JSON.parse(raw) as ConversionImportRow;
	} catch {
		throw Error(T.unreadable);
	}
	if (
		!row ||
		row.version !== 1 ||
		row.channelId !== channelId ||
		(row.outcome === 'imported'
			? !Number.isSafeInteger(row.blockHeight) ||
				row.blockHeight < 1 ||
				!/^[0-9a-f]{160}$/.test(row.blockHeader) ||
				!Array.isArray(row.imports) ||
				!row.imports.length
			: row.outcome !== 'ended' ||
				!/^[0-9a-f]{64}$/.test(row.txid) ||
				!Number.isSafeInteger(row.height) ||
				row.height < 1 ||
				typeof row.input !== 'string')
	)
		throw Error(T.unreadable);
	return row;
};

/** An outpoint `txid:vout` as the chain port takes it. */
const outPointOf = (at: string): { hash: Buffer; index: number } => ({
	hash: Buffer.from(at.slice(0, 64), 'hex').reverse(),
	index: Number(at.slice(65))
});

/**
 * The pass over every owned row the store holds (section 4), one row at a
 * time: a detach stops it between rows. A row's failure is said once per
 * process by its kind, and the row waits for the next pass. Never rejects.
 */
export async function importConversionOutputs(
	io: RevertPass,
	live: () => boolean
): Promise<void> {
	let keys: string[];
	try {
		keys = io.store.transaction((tx) => tx.keys(conversionOutputPrefix));
	} catch (error) {
		io.once('import', error);
		return;
	}
	for (const at of keys) {
		if (!live()) return;
		const id = at.slice(conversionOutputPrefix.length);
		try {
			await importRow(io, at, id);
		} catch (error) {
			io.once('import/' + id + '/' + textOf(error), error);
		}
	}
}

/** One owned row (section 4, steps 0 to 6), every chain read outside the wallet lock. */
const importRow = async (
	io: RevertPass,
	at: string,
	id: string
): Promise<void> => {
	const { wallet, store } = io;
	const raw = store.transaction((tx) => tx.get(at));
	if (raw === undefined) return;
	// 0. The row by the strict reader, so nothing a damaged backup holds is
	// trusted (N8): one that does not read is said once and skipped. Then
	// the gate that refuses confirm on a restored channel (S4), before any
	// chain read: where it does not hold, the host's own confirm may write
	// this conversion, so the pass never does.
	const row = readConversionOutputRow(at, raw);
	const skip = (part: string, cause?: unknown): void =>
		io.once(
			'import/' + id + '/' + part,
			new TapError(CODE, T.candidate, {
				details: {
					channelId: row.channelId,
					finalDigest: row.finalDigest,
					part
				},
				...(cause !== undefined && { cause })
			})
		);
	if (!restoredFundingLocator(store, row.channelId)) return skip('restored');
	const doneKey = conversionImportKey(row.channelId, row.finalDigest);
	const doneRaw = store.transaction((tx) => tx.get(doneKey));
	const done =
		doneRaw === undefined ? undefined : readImport(doneRaw, row.channelId);
	const chain = wallet.chain;
	const tx = proof.decodeTx(unhex(row.candidate));
	const txid = proof.txid(tx);
	// The import's depth, the late settle's and the revert's: the larger of
	// the binding's and six, since a reorganisation shallower than six can
	// still move a candidate the engine adopted at its lock depth.
	const depth = Math.max(row.minimumDepth, REVERT_DEPTH);
	// 6. A row the pass already took: only its own check, and the next pass
	// reads the row from the start once that check clears it.
	if (done?.outcome === 'imported') return importedAgain(io, doneKey, done);
	if (done?.outcome === 'ended') {
		// M1, N3: an ending is not for good. A spender reorganised out, or
		// replaced, reopens the row. A read that throws keeps it ended.
		if (typeof chain.spender !== 'function') return skip('spender');
		let now: Awaited<ReturnType<NonNullable<typeof chain.spender>>>;
		try {
			now = await chain.spender(outPointOf(done.input));
		} catch (error) {
			return skip('spender', error);
		}
		if (
			now &&
			now.height >= 1 &&
			display(proof.txid(now.transaction)) === done.txid
		)
			return;
		store.transaction((t) => {
			if (t.get(doneKey) === doneRaw) t.remove(doneKey);
		});
		return;
	}
	// The reads below need answers that come now (S1, S2): a port without
	// them imports nothing rather than wait, and ends nothing.
	if (typeof chain.spender !== 'function') return skip('spender');
	if (typeof chain.transactionStatus !== 'function')
		return skip('transactionStatus');
	// 1. Ended? Any input of the candidate, the parent included, spent by
	// another transaction buried at the depth (M1, S1): the candidate can no
	// longer confirm while that spender stands, so the row is ended, with
	// the spender kept for step 6's re-read. A spender not yet buried, or
	// the candidate itself, ends nothing.
	const tip = await chain.currentHeight();
	for (const input of tx.txIn) {
		const spent = await chain.spender(input.prevOut);
		if (!spent || proof.txid(spent.transaction).equals(txid)) continue;
		if (spent.height >= 1 && tip - spent.height + 1 >= depth) {
			const ended: ConversionImportRow = {
				version: 1,
				outcome: 'ended',
				channelId: row.channelId,
				txid: display(proof.txid(spent.transaction)),
				height: spent.height,
				input: point(input.prevOut)
			};
			store.transaction((t) => {
				if (t.get(doneKey) === undefined) t.put(doneKey, JSON.stringify(ended));
			});
			return;
		}
	}
	// 2. Buried (S2): a status and a height from the history as it stands,
	// and the tip, past the depth; only then `buriedBlock`, which polls,
	// answering at once there, its height the depth read's; then the merkle
	// check of `included`. Short of any, the row waits and nothing is
	// written: a pending row costs these reads at each pass and never holds
	// the pass on a wait.
	const status = await chain.transactionStatus(
		txid,
		tx.txOut[row.expected[0].outputIndex].pkScript
	);
	if (status !== 'confirmed') return;
	const height = await chain.txBlockHeight(txid);
	if (!(height >= 1 && (await chain.currentHeight()) - height + 1 >= depth))
		return;
	let b: proof.AnchorBlock;
	try {
		b = await tapgarden.buriedBlock(chain, tx, depth);
		if (
			b.height !== height ||
			!proof.verifyTxMerkleProof(
				tapgarden.anchorMerkleProof(b),
				tx,
				b.header.merkleRoot
			)
		)
			return;
	} catch {
		return;
	}
	const c: ConversionAnchorBlock = {
		blockHash: display(proof.blockHash(b.header)),
		blockHeight: b.height
	};
	// 3. The keys, then the files, as confirm checks them. First the row's
	// key records are this wallet's (M4): a backup of another seed names
	// outputs this wallet cannot spend, which would show units it does not
	// hold. Then each file re-anchored at the depth, verified and matched to
	// exactly one entry by confirm's own checks, none left over, and the
	// records built as confirm builds its owned ones, with the row's keys.
	// Any difference is said, and the row is tried again at the next pass.
	const imports = await checkedImports(io, row, tx, c, depth);
	// 4. and 5. The asset store, then the import row, under the wallet lock.
	await wallet.lock('wallet', () => writeImport(io, row, doneKey, imports, b));
};

/** Step 3: the keys, then the files; any difference the candidate text. */
const checkedImports = async (
	io: RevertPass,
	row: ConversionOutputRow,
	tx: proof.MsgTx,
	c: ConversionAnchorBlock,
	depth: number
): Promise<ConversionFundingChecked['imports']> => {
	const { wallet } = io;
	try {
		for (const r of [row.script, row.anchor])
			if (!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(r))))
				throw Error('keys');
		const files = row.files.map((f) => proof.decodeFile(unhex(f)));
		await tapgarden.refreshChainInclusion(wallet.chain, { files }, depth);
		const expected = new Map<string, Expected>(
			row.expected.map((e) => [
				e.outputIndex + '/' + e.assetId,
				{
					amount: BigInt(e.amount),
					script: e.script,
					internal: e.internal,
					group: e.group,
					import: row.kind
				}
			])
		);
		return await matchedFiles(wallet, tx, c, expected, files, () => ({
			scriptKeyDescriptor: row.script,
			anchorKeyDescriptor: row.anchor
		}));
	} catch (error) {
		return no(T.candidate, error);
	}
};

/**
 * Steps 4 and 5, inside the wallet lock: no chain read, only the stores.
 * The asset store is read again here, and the import row: a pass that
 * wrote it while this one read the chain leaves nothing to do.
 */
const writeImport = async (
	io: RevertPass,
	row: ConversionOutputRow,
	doneKey: string,
	imports: ConversionFundingChecked['imports'],
	b: proof.AnchorBlock
): Promise<void> => {
	const { wallet, store } = io;
	if (store.transaction((tx) => tx.get(doneKey)) !== undefined) return;
	const toBitcoin = row.kind === 'withdrawal';
	// S4: what the write takes, as confirm and the settle refuse without it;
	// then each output's anchor protected, as both protect theirs.
	if (
		!wallet.stores.suspendAssetOutputs ||
		(toBitcoin && !wallet.stores.commitAssetTransition)
	)
		no(L.storage);
	for (const at of new Set(imports.map((i) => i.record.anchorOutPoint)))
		await wallet.anchor.protectAnchor?.(at);
	const made = imports.map((i) => i.record);
	const held = await wallet.stores.assets.listAssets();
	const now = new Map(held.map((r) => [key(r), r]));
	// Other bytes at a built record's key: an asset store this import does
	// not describe, which nothing here overwrites.
	if (made.some((m) => now.has(key(m)) && now.get(key(m))!.asset !== m.asset))
		no(T.store);
	// What the write takes out: to bitcoin every record at the parent, which
	// the candidate spends whole; to an asset every record the wallet owns at
	// an input's anchor, which the candidate spends.
	const parent = row.parent.txid + ':' + row.parent.outputIndex;
	const anchors = new Set(row.inputs.map((i) => i.anchorOutPoint));
	const out = toBitcoin
		? held.filter((r) => r.anchorOutPoint === parent)
		: held.filter((r) => anchors.has(r.anchorOutPoint) && !r.watchOnly);
	// Already present (M3): an intact store, or one a pass wrote before a
	// crash. Every built record held with its key, bytes, amount and
	// watch-only flag, each either spent or live as the chain reads it with
	// its file as built here; and nothing the write takes out still live. A
	// quarantine, the original retract's or step 6's, leaves a record that
	// differs in `spentExternally` and its file, so the write runs and puts
	// both back at this block.
	let present = out.every((r) => r.spent || r.spentExternally);
	for (const { record: m, file } of imports) {
		if (!present) break;
		const r = now.get(key(m));
		if (!r || r.amount !== m.amount || r.watchOnly !== m.watchOnly)
			present = false;
		else if (!r.spent)
			present =
				!!r.spentExternally === !!m.spentExternally &&
				!!(
					await wallet.stores.proofs.getProofFile(
						m.assetId,
						m.scriptKey,
						m.anchorOutPoint
					)
				)?.equals(file);
	}
	if (!present) {
		// M2: the late settle's writes, which need no reservation. The inputs
		// always leave before the outputs come, so a store holding every
		// output never holds a live input of this import.
		if (toBitcoin) {
			if (out.some((r) => !r.watchOnly || r.spent)) no(T.store);
			if (!out.length) await takerImport(wallet, imports);
			else if (
				!(await wallet.stores.commitAssetTransition!({
					reservationId: conversionReservation(row.attempt),
					inputs: [],
					jointInputs: out,
					outputs: imports
				}))
			)
				no(T.store);
		} else {
			await quarantine(
				wallet,
				out.filter((r) => !r.spent)
			);
			await takerImport(wallet, imports);
		}
	}
	// 5. Done (S3): the block's header, for step 6, and the records, for its
	// quarantine.
	const done: ConversionImportRow = {
		version: 1,
		outcome: 'imported',
		channelId: row.channelId,
		blockHeight: b.height,
		blockHeader: hex(proof.encodeBlockHeader(b.header)),
		imports: made
	};
	store.transaction((tx) => {
		if (tx.get(doneKey) === undefined) tx.put(doneKey, JSON.stringify(done));
	});
};

/**
 * Step 6 for an imported row (S3, M3): its block's header checked outside
 * the wallet lock, a throw counting as moved, as the payout wallet checks
 * a confirmed sweep's. Moved, then under the lock with the row read again,
 * its records quarantined and the row removed, in that order, so a crash
 * between them quarantines again; the next pass imports at the
 * candidate's new block, its writes putting the records back live. A
 * quarantine that fails is said, and the row kept for the next pass.
 */
const importedAgain = async (
	io: RevertPass,
	doneKey: string,
	done: Extract<ConversionImportRow, { outcome: 'imported' }>
): Promise<void> => {
	const { wallet, store } = io;
	try {
		await wallet.chain.verifyHeader(
			proof.decodeBlockHeader(unhex(done.blockHeader)),
			done.blockHeight
		);
		return;
	} catch {
		// The block left the best chain, or the header cannot be checked.
	}
	await wallet.lock('wallet', async () => {
		const raw = store.transaction((tx) => tx.get(doneKey));
		if (raw === undefined) return;
		const now = readImport(raw, done.channelId);
		if (
			now.outcome !== 'imported' ||
			now.blockHeader !== done.blockHeader ||
			!sameRecords(now.imports, done.imports)
		)
			return;
		await quarantine(wallet, now.imports);
		store.transaction((tx) => {
			if (tx.get(doneKey) === raw) tx.remove(doneKey);
		});
	});
};
