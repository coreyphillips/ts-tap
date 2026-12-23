import { asset, proof, tapgarden, type lightning } from 'ts-tap';
import {
	closeFinal,
	closePartKey,
	importCloseAttempt,
	readCloseImport,
	readCloseKeys,
	retainedAs,
	type CloseAt,
	type CloseFinal,
	type CloseKeys
} from './lightning-close-store';
import {
	hex,
	ownedScript,
	point,
	unbytes
} from './lightning-dual-funding-data';
import type { AssetLightningWallet } from './lightning-service';

/*
 * The import of a confirmed cooperative close (#202 TC3): this side's units
 * come into the wallet as its own, and the joint records of the channel's
 * funding are marked spent, in one asset transition. Every chain read is
 * outside the wallet lock, since some can wait; the writes are inside it.
 */

/** How deep a close must be before its proofs move into the wallet, the depth the engine asks at. */
export const CLOSE_DEPTH = 6;

/** The confirmed close the engine names, as this host copied it. */
export interface ConfirmedClose {
	at: CloseAt;
	finalDigest: string;
	txid: string;
	/** As the chain holds it, its witnesses included. */
	transaction: Buffer;
}
/** What this device kept of that close. */
interface KeptClose {
	tx: proof.MsgTx;
	keys: CloseKeys;
	/** The funding output it spends. */
	outpoint: string;
	receipts: CloseFinal['receipts'];
}
interface CloseBlock {
	hash: string;
	height: number;
}

const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const plain = (tx: proof.MsgTx): Buffer => proof.encodeTx(tx, false);

/**
 * The close as it was retained, from the store alone. Undefined when this
 * very close is imported already.
 */
export function keptClose(
	store: lightning.LightningStore,
	close: ConfirmedClose
): KeptClose | undefined {
	const { at } = close;
	return store.transaction((tx) => {
		const done = readCloseImport(tx, at.channelId);
		if (done) {
			if (
				done.attempt !== at.attempt ||
				done.finalDigest !== close.finalDigest ||
				done.txid !== close.txid
			)
				throw Error('Another close of this channel was imported');
			return undefined;
		}
		const row = retainedAs(tx, at, close);
		const final = row && closeFinal(tx.get(closePartKey(at.attempt, 'final')));
		const keys = readCloseKeys(tx, at.channelId);
		if (!final || !keys)
			throw Error('No proofs of this close are kept on this device');
		let raw: proof.MsgTx | undefined;
		try {
			raw = proof.decodeTx(close.transaction);
		} catch {
			// Refused below.
		}
		if (!raw || !plain(raw).equals(unbytes(final.transaction)))
			throw Error('This transaction is not the close kept on this device');
		return {
			tx: raw,
			keys,
			outpoint: row.outpoint,
			receipts: final.receipts
		};
	});
}

/**
 * The block of the close, once this host's own chain has it deep enough. The
 * depth is read first by the calls that answer now: `buriedBlock` can wait
 * minutes for a transaction that is short of its depth.
 */
async function closeBlock(
	chain: AssetLightningWallet['chain'],
	tx: proof.MsgTx
): Promise<CloseBlock> {
	const shallow = `This close is not ${CLOSE_DEPTH} blocks deep yet`;
	if (typeof chain.transactionStatus !== 'function')
		throw Error('This chain does not say whether a close is confirmed');
	const id = proof.txid(tx);
	if ((await chain.transactionStatus(id, tx.txOut[0].pkScript)) !== 'confirmed')
		throw Error(shallow);
	const height = await chain.txBlockHeight(id);
	if (!(
		height >= 1 && (await chain.currentHeight()) - height + 1 >= CLOSE_DEPTH
	))
		throw Error(shallow);
	const block = await tapgarden.buriedBlock(chain, tx, CLOSE_DEPTH);
	if (
		block.height !== height ||
		!proof.verifyTxMerkleProof(
			tapgarden.anchorMerkleProof(block),
			tx,
			block.header.merkleRoot
		)
	)
		throw Error('The block of this close changed while it was read');
	return { hash: display(proof.blockHash(block.header)), height };
}

/**
 * This side's files, moved to the close's block and each verified whole,
 * with the record the wallet keeps of each. A file must prove exactly its
 * own receipt, at keys this wallet holds: anything else would import units
 * it cannot spend.
 */
async function importedFiles(
	wallet: AssetLightningWallet,
	kept: KeptClose,
	block: CloseBlock
): Promise<{ record: tapgarden.OwnedAssetRecord; file: Buffer }[]> {
	const { tx, keys, receipts } = kept;
	if (!receipts.length) return [];
	for (const key of [keys.script, keys.anchor])
		if (!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(key))))
			throw Error('This wallet does not hold the keys of this close');
	const files = receipts.map((r) => proof.decodeFile(unbytes(r.file)));
	await tapgarden.refreshChainInclusion(wallet.chain, { files }, CLOSE_DEPTH);
	const script = ownedScript(keys.script);
	const internal = tapgarden.keyFromRecord(keys.anchor).pubKey;
	const out: { record: tapgarden.OwnedAssetRecord; file: Buffer }[] = [];
	for (const [i, file] of files.entries()) {
		const snap = await proof.verifyFile(
			file,
			wallet.freighter.verifierContext()
		);
		const last = proof.fileLastProof(file);
		const a = snap.asset;
		const assetId = hex(asset.assetId(a));
		if (
			!plain(last.anchorTx).equals(plain(tx)) ||
			last.blockHeight !== block.height ||
			display(proof.blockHash(last.blockHeader)) !== block.hash ||
			snap.outPoint.index !== receipts[i].outputIndex ||
			assetId !== receipts[i].assetId ||
			!a.scriptKey.equals(script) ||
			!snap.internalKey.equals(internal) ||
			snap.tapscriptSibling
		)
			throw Error('The proofs kept of this close do not match it');
		const unspent = await wallet.chain.isAnchorUnspent(
			snap.outPoint,
			tx.txOut[snap.outPoint.index].pkScript
		);
		out.push({
			file: proof.encodeFile(file),
			record: {
				assetId,
				scriptKey: hex(a.scriptKey),
				anchorOutPoint: point(snap.outPoint),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: String(a.amount),
				asset: hex(asset.encodeAsset(a)),
				...(a.groupKey && { groupKey: hex(a.groupKey.groupPubKey) }),
				watchOnly: false,
				spentExternally: !unspent,
				scriptKeyDescriptor: keys.script,
				anchorKeyDescriptor: keys.anchor
			}
		});
	}
	return out;
}

/**
 * The joint records of the funding this close spent: watched, never owned.
 * A transition refuses a spendable record left at a spent anchor, and one
 * this wallet owns there would be stranded.
 */
async function jointRecords(
	wallet: AssetLightningWallet,
	outpoint: string,
	issuances: readonly string[]
): Promise<tapgarden.OwnedAssetRecord[]> {
	const held = (await wallet.stores.assets.listAssets()).filter(
		(r) => r.anchorOutPoint === outpoint
	);
	if (
		!held.length ||
		held.some((r) => !r.watchOnly || r.spent || r.reservedBy !== undefined) ||
		issuances.some((id) => !held.some((r) => r.assetId === id))
	)
		throw Error("The wallet's records of this channel's funding do not match");
	return held;
}

/**
 * Imports `close`, whose proofs this device kept. Resolves whether this call
 * wrote the import. `attached` says whether the service that asked still
 * runs. A crash between the transition and the row is repaired by the next
 * call: the transition gives the same writes again, and never unspends.
 */
export async function importClose(input: {
	wallet: AssetLightningWallet;
	store: lightning.LightningStore;
	close: ConfirmedClose;
	kept: KeptClose;
	attached: () => boolean;
}): Promise<boolean> {
	const { wallet, store, close, kept, attached } = input;
	const { at } = close;
	const block = await closeBlock(wallet.chain, kept.tx);
	const outputs = await importedFiles(wallet, kept, block);
	return wallet.lock('wallet', async () => {
		if (!keptClose(store, close)) return false;
		const jointInputs = await jointRecords(
			wallet,
			kept.outpoint,
			outputs.map((o) => o.record.assetId)
		);
		if (!wallet.stores.commitAssetTransition)
			throw Error('This wallet cannot import a close: its stores commit none');
		for (const outpoint of new Set(outputs.map((o) => o.record.anchorOutPoint)))
			await wallet.anchor.protectAnchor?.(outpoint);
		// The last await before the write: a stopped wallet is not written to.
		if (!attached())
			throw Error('The wallet stopped before this close was imported');
		if (
			!(await wallet.stores.commitAssetTransition({
				reservationId: 'asset-close/' + at.attempt,
				inputs: [],
				jointInputs,
				outputs
			}))
		)
			throw Error('The wallet refused the import of this close');
		// Only once the units are the wallet's: the row ends the engine's ask.
		store.transaction((tx) =>
			importCloseAttempt(tx, at, {
				finalDigest: close.finalDigest,
				txid: close.txid,
				blockHash: block.hash,
				blockHeight: block.height
			})
		);
		return true;
	});
}
