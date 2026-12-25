import { asset, proof, tapchannel, tapgarden, type lightning } from 'ts-tap';
import {
	readConversionParts,
	type ConversionParts
} from './lightning-conversion-exits';
import {
	readConversionFundingPart,
	type ConversionFundingPart
} from './lightning-conversion-funding';
import {
	candidateSerials,
	changeEntries,
	fundedUnits,
	groupOf,
	lastProofs,
	ownedKeys,
	withdrawalEntries
} from './lightning-conversion-owned';
import {
	restoredFundingLocator,
	RESTORED_FUNDING_TEXT
} from './lightning-dual-backup';
import {
	conversionCancelReleaseKey,
	conversionCancelReservation,
	conversionClosed,
	CONVERSION_CLOSED_TEXTS,
	conversionDigestKey,
	conversionEraKey,
	conversionJson,
	conversionReservation,
	conversionReverted,
	CONVERSION_REVERT_TEXTS,
	readConversionAttempt,
	readConversionDigest,
	readConversionEra,
	readConversionJson,
	requireLiveConversion,
	type ConversionDigestRow,
	type ConversionEraRow,
	type ConversionState
} from './lightning-dual-conversion-store';
import {
	fundingFiles,
	hex,
	ownedScript,
	point,
	unbytes,
	unhex
} from './lightning-dual-funding-data';
import {
	context,
	type WalletSpliceLock
} from './lightning-dual-splice-adoption';
import type {
	IAssetConversionExitReceipt,
	IAssetConversionFundingConfirmation
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';

/*
 * The conversion's lock members (#2151 T4a2, contract v1.2): the funding
 * at a block as the engine's lock coordinator hands it, the attempt's own
 * parts read by attempt id, the conversion's three lock modes beside the
 * splice's, the checks verify and confirm share, and confirm's and
 * retract's `digest/` and `era/` rows. The record stays `signed`: what
 * follows it lives in those two rows, never in a new attempt state.
 */

/** What the lock members refuse with, beside the splice's lock text and the restored-mode text. */
export const CONVERSION_LOCK_TEXTS = {
	differs: 'Asset conversion funding confirmation differs from the attempt',
	regtest: 'Asset conversion funding confirmation requires regtest',
	depth: 'Asset conversion funding is not confirmed at its depth',
	proofs: 'Asset conversion funding proofs differ from the frozen funding',
	otherBlock: 'Asset conversion funding was confirmed at another block',
	retracted: 'Asset conversion funding was retracted',
	conflicts: 'Asset conversion funding receipt conflicts with wallet inventory',
	quarantine: 'Asset conversion funding receipt quarantine failed',
	storage: 'Wallet needs atomic conversion receipt storage'
} as const;
/** The splice adoption's lock text, which every conversion lock mode refuses with too. */
export const CONVERSION_LOCK_DISAGREES =
	'Original device lock disagrees with the candidate or chain';

const L = CONVERSION_LOCK_TEXTS;
const no = (text: string): never =>
	refuse(BeignetLightningErrorCode.ConversionRefused, text);
/** `check`, or `text` for any throw inside it. */
const within = <T>(text: string, check: () => T): T => {
	try {
		return check();
	} catch {
		return no(text);
	}
};
/** `check`, or `text` for any throw or rejection inside it. */
const withinAsync = async <T>(
	text: string,
	check: () => Promise<T>
): Promise<T> => {
	try {
		return await check();
	} catch {
		return no(text);
	}
};
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const key = tapgarden.transitionAssetKey;

/**
 * The context copy (contract section 2): the splice's checks of the ids,
 * the outpoint and the height, with `currentLock` bound, and the
 * attempt's id copied, its peer's node key and the direction checked.
 */
export function conversionConfirmation(
	src: IAssetConversionFundingConfirmation
): IAssetConversionFundingConfirmation {
	const c = context(src);
	if (
		!Buffer.isBuffer(src.attempt) ||
		src.attempt.length !== 32 ||
		typeof src.peer !== 'string' ||
		!/^[0-9a-f]{66}$/.test(src.peer) ||
		(src.direction !== 'to-asset' && src.direction !== 'to-bitcoin')
	)
		throw Error('Invalid asset conversion context');
	return {
		...c,
		peer: src.peer,
		attempt: Buffer.from(src.attempt),
		direction: src.direction
	};
}

/** The conversion's lock modes (contract section 3, M1). */
export type ConversionLockMode = 'verify' | 'adopt' | 'reconcile';

/**
 * Whether `l` is this candidate's lock in `mode`. The splice's `lock` is
 * left as it is: its confirm checks `'verify'` while adopted, so its
 * `'verify'` refuses only a reconciliation. The conversion's modes are
 * exact, each refusing the others:
 * - `'verify'`: before the adoption, and not reconciled. It reads neither
 *   `localBlockHash` nor `peerFundingTxid`: verify is asked before this
 *   side's own lock, so its usual locks have neither (journals `[]` and
 *   `[peer]`).
 * - `'adopt'`: adopted on this block with the peer's lock on this
 *   candidate, and not reconciled: confirm imports only then.
 * - `'reconcile'`: adopted and reconciled, which is for good.
 */
export function conversionLockAgrees(
	c: IAssetConversionFundingConfirmation,
	l: WalletSpliceLock | undefined,
	mode: ConversionLockMode
): boolean {
	if (
		!l ||
		l.channelId !== c.channelId ||
		l.finalDigest !== c.finalDigest ||
		l.fundingTxid !== c.fundingTxid ||
		l.fundingOutputIndex !== c.fundingOutputIndex
	)
		return false;
	if (mode === 'verify') return !l.adopted && !l.needsReconciliation;
	if (mode === 'adopt')
		return (
			l.adopted &&
			!l.needsReconciliation &&
			l.peerFundingTxid === c.fundingTxid &&
			l.localBlockHash === c.blockHash
		);
	return l.adopted && l.needsReconciliation;
}

/**
 * The lock now, in `mode`, else the splice's lock text. An `undefined`
 * lock (a later observation, a peer lock or a stale sample moved on)
 * refuses, so the engine asks again.
 */
export function conversionLock(
	c: IAssetConversionFundingConfirmation,
	mode: ConversionLockMode
): void {
	if (!conversionLockAgrees(c, c.currentLock(), mode))
		no(CONVERSION_LOCK_DISAGREES);
}

/** The attempt as the lock members read it (contract section 2). */
export interface ConversionLockScope extends ConversionParts {
	/** The record's role. */
	giver: boolean;
	/** The candidate, as `final` keeps it. */
	tx: proof.MsgTx;
	/** The exits retain kept (T3b). */
	receipt: IAssetConversionExitReceipt;
	/** What sign answered (T4a1). */
	answered: ConversionFundingPart;
}

/** The only state the lock members read: an attempt that answered its funding signature. */
const LOCK_STATES: readonly ConversionState[] = ['signed'];

/**
 * What the reader below takes of a context: a confirmation's ids, or the
 * same fields rebuilt from a revert row (#2151 T4b3, S3). Widened by type
 * only: the reader reads nothing else.
 */
export type ConversionAttemptContext = Pick<
	IAssetConversionFundingConfirmation,
	| 'channelId'
	| 'peer'
	| 'attempt'
	| 'direction'
	| 'finalDigest'
	| 'fundingTxid'
	| 'fundingOutputIndex'
>;
/** The block the core checks a candidate in: its hash, display order, and its height. */
export type ConversionAnchorBlock = Pick<
	IAssetConversionFundingConfirmation,
	'blockHash' | 'blockHeight'
>;

/**
 * The third entry over the shared part reader: the record by `c.attempt`,
 * its channel, peer and direction the context's, `signed`, its final
 * digest and `final`'s candidate output the context's, and `exits` and
 * `funding` present and readable; any of these the differs text, an
 * abandoned record the existing abandoned text. The confirmation context
 * has no roles and no parent, so nothing else of the record is compared.
 * It takes no lock and reads no chain, so the late settle (#2151 T4b3)
 * scopes a revert row by it too.
 */
export function readConversionByAttempt(
	store: lightning.LightningStore,
	c: ConversionAttemptContext
): ConversionLockScope {
	const parts = readConversionParts(
		store,
		hex(c.attempt),
		(record) => {
			if (
				!record ||
				record.channelId !== c.channelId ||
				record.peer !== c.peer ||
				record.direction !== c.direction
			)
				return no(L.differs);
			return record;
		},
		LOCK_STATES,
		L.differs
	);
	return within(L.differs, () => {
		const receipt = readConversionJson<IAssetConversionExitReceipt>(
			parts.exits!
		);
		const answered = readConversionFundingPart(parts.funding!);
		const tx = proof.decodeTx(unbytes(parts.final.transaction));
		if (
			!receipt?.candidate ||
			!Array.isArray(receipt.withdrawals) ||
			parts.record.finalDigest !== c.finalDigest ||
			display(proof.txid(tx)) !== c.fundingTxid ||
			parts.final.fundingIndex !== c.fundingOutputIndex
		)
			throw Error('attempt');
		return {
			...parts,
			giver: parts.record.role === 'giver',
			tx,
			receipt,
			answered
		};
	});
}

/**
 * Verify's and confirm's scope (sections 4 and 5, step 1): the lock in
 * `mode`, regtest, not DF's restored mode, then the reader.
 */
const lockScope = (
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	c: IAssetConversionFundingConfirmation,
	mode: ConversionLockMode
): ConversionLockScope => {
	conversionLock(c, mode);
	if (wallet.network !== 'regtest') no(L.regtest);
	if (restoredFundingLocator(store, c.channelId)) no(RESTORED_FUNDING_TEXT);
	return readConversionByAttempt(store, c);
};

/** One file the checks expect, by output index and asset ID. */
export interface Expected {
	amount: bigint;
	/** The asset script key, 33 bytes in hex. */
	script: string;
	/** The anchor's internal key, when the funding names it. */
	internal?: string;
	/** The funding output's tapscript root. */
	root?: string;
	/** The issuance's group key, or none. */
	group?: string;
	/** What this side imports of it: none, the joint funding, or an owned output. */
	import?: 'joint' | 'change' | 'withdrawal';
}

/** What the shared checks give confirm: the records it imports, the joint records it spends, and the block check. */
export interface ConversionFundingChecked {
	/** Each record with its file re-anchored and verified at the context's block, and its `spentExternally`. */
	imports: { record: tapgarden.OwnedAssetRecord; file: Buffer }[];
	/** To bitcoin: the parent's joint records at its outpoint, as read. */
	spends: tapgarden.OwnedAssetRecord[];
	/** The candidate at the context's block at the binding's depth, else the depth text. */
	block(): Promise<void>;
}

/**
 * To bitcoin, at both sides: the parent's joint records present and
 * watch-only at the parent outpoint, one for each of the parent's
 * funding proofs there (as DSA:409-431), else the proofs text.
 */
const jointRecords = async (
	wallet: AssetLightningWallet,
	s: ConversionLockScope
): Promise<tapgarden.OwnedAssetRecord[]> => {
	const parent = s.record.parent;
	const at = parent.txid + ':' + parent.outputIndex;
	const held = (await wallet.stores.assets.listAssets()).filter(
		(r) => r.anchorOutPoint === at
	);
	return within(L.proofs, () => {
		const tips = lastProofs(unhex(s.parent!.fundingProofs)).filter(
			(p) => p.inclusionProof.outputIndex === parent.outputIndex
		);
		if (
			held.length !== tips.length ||
			tips.some(
				(p) =>
					!held.some(
						(r) =>
							r.watchOnly &&
							r.asset === hex(asset.encodeAsset(p.asset)) &&
							r.assetId === hex(asset.assetId(p.asset))
					)
			)
		)
			throw Error('joint');
		return held;
	});
};

/**
 * Every file the candidate carries this side checks (section 4 steps 3
 * and 4), keyed `index/assetId`, and those files. To an asset, at both
 * sides, the bundle `final` keeps: the funding output under the joint
 * script of both proposals' joint keys, initiator first (the plan's
 * order), with `final`'s root and each issuance's first-commitment units;
 * and, only when the giver's proposal has an asset change, one entry per
 * issuance whose remainder over the trade is positive, at that output with
 * its own keys. Only the giver checks those keys as its own: the taker has
 * none of them. To bitcoin, at the giver only, the withdrawal receipts
 * retain kept, one entry per output and issuance with their units summed,
 * at this side's withdrawal keys. The to-bitcoin taker checks no file: it
 * imports none, and a refusal would strand a confirmed candidate (Q6).
 */
const expectedFiles = async (
	wallet: AssetLightningWallet,
	s: ConversionLockScope
): Promise<{ expected: Map<string, Expected>; files: proof.File[] }> => {
	const expected = new Map<string, Expected>();
	const ours = async (
		records: readonly tapgarden.KeyRecord[]
	): Promise<boolean> => {
		for (const r of records)
			if (!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(r))))
				return false;
		return true;
	};
	if (!s.toAsset) {
		const { withdrawalScript, withdrawalAnchor } = s.local;
		const keys = ownedKeys(withdrawalScript!, withdrawalAnchor!);
		if (!(await ours([withdrawalScript!, withdrawalAnchor!])))
			throw Error('withdrawal keys');
		// The owned entries and their files by the builder the backup's row
		// shares (#2151 T7b, contract v1.2 section 2 and N4), so a restored
		// import checks exactly the files this confirm checks.
		const owned = withdrawalEntries(
			keys,
			s.parent!.fundingProofs,
			s.receipt.withdrawals
		);
		for (const e of owned.entries)
			expected.set(e.outputIndex + '/' + e.assetId, {
				amount: e.amount,
				script: e.script,
				internal: e.internal,
				group: e.group,
				import: 'withdrawal'
			});
		return {
			expected,
			files: owned.files.map((f) => proof.decodeFile(unhex(f)))
		};
	}
	const by = (owner: 'initiator' | 'acceptor'): string =>
		s.pair.find((p) => p.owner === owner)!.jointKey;
	const joint = tapchannel.jointFundingScript(
		unhex(by('initiator'), 32),
		unhex(by('acceptor'), 32)
	).scriptKey;
	const given = s.pair.find((p) => p.role === 'giver')!;
	// The candidate's outputs in serial order: the funding at serial 2, then
	// the proposals' outputs (the giver's only: the taker adds none).
	const serials = candidateSerials(s.pair);
	if (
		serials.length !== s.tx.txOut.length ||
		serials.indexOf(2n) !== s.final.fundingIndex
	)
		throw Error('outputs');
	const funded = fundedUnits(s.terms);
	for (const [id, amount] of funded)
		expected.set(s.final.fundingIndex + '/' + id, {
			amount,
			script: hex(joint),
			root: s.final.root,
			group: given.group,
			import: 'joint'
		});
	const change = given.outputs.find((o) => o.role === 'asset-change');
	if (change) {
		const at = serials.indexOf(BigInt(change.serial));
		const { changeScript, changeAnchor } = s.local;
		if (
			s.giver &&
			(hex(ownedScript(changeScript!)) !== change.script ||
				hex(tapgarden.keyFromRecord(changeAnchor!).pubKey) !== change.key ||
				!(await ours([changeScript!, changeAnchor!])))
		)
			throw Error('change keys');
		// The change's entries by the builder the backup's row shares (#2151
		// T7b, N4): checked at both sides, owned at the giver only.
		for (const e of changeEntries(given, funded, at))
			expected.set(e.outputIndex + '/' + e.assetId, {
				amount: e.amount,
				script: e.script,
				internal: e.internal,
				group: e.group,
				...(s.giver && { import: 'change' as const })
			});
	}
	const bundle = fundingFiles(unbytes(s.final.proofs));
	if (bundle.id !== s.attempt) throw Error('bundle');
	return { expected, files: bundle.files };
};

/** The key records an owned import carries, by what it imports. */
export type OwnedKeyRecords = (
	kind: 'change' | 'withdrawal'
) => Pick<
	tapgarden.OwnedAssetRecord,
	'scriptKeyDescriptor' | 'anchorKeyDescriptor'
>;

/**
 * Section 4 steps 3 to 5: the files re-anchored at the binding's depth,
 * each verified and matched to exactly one expected entry, with none left
 * over; each last proof spends the candidate (its outpoint and its
 * witness-less anchor transaction `final`'s) at the context's height and
 * block, with no sibling, the issuance's group or none, its amount and
 * keys, and the funding's root. The records this side imports carry
 * `spentExternally` read here, before anything is staged (N12). Any
 * difference is the proofs text.
 */
const importedFiles = (
	wallet: AssetLightningWallet,
	s: ConversionLockScope,
	c: ConversionAnchorBlock
): Promise<ConversionFundingChecked['imports']> =>
	withinAsync(L.proofs, async () => {
		const { expected, files } = await expectedFiles(wallet, s);
		await tapgarden.refreshChainInclusion(
			wallet.chain,
			{ files },
			s.binding.minimumDepth
		);
		return matchedFiles(wallet, s.tx, c, expected, files, (kind) =>
			kind === 'change'
				? {
						scriptKeyDescriptor: s.local.changeScript!,
						anchorKeyDescriptor: s.local.changeAnchor!
					}
				: {
						scriptKeyDescriptor: s.local.withdrawalScript!,
						anchorKeyDescriptor: s.local.withdrawalAnchor!
					}
		);
	});

/**
 * The file checks of section 4 steps 4 and 5, over files already
 * re-anchored, and the records they import: confirm's, and the restored
 * import's (#2151 T7b, contract v1.2 section 4 step 3), which must check
 * every file exactly as confirm does and build the records exactly as
 * confirm builds its owned ones, so one function serves both. Each file is
 * verified and matched to exactly one entry of `expected` by its output
 * and issuance: the candidate's outpoint and witness-less transaction, the
 * block `c` names by height and hash, the amount, script key, group, no
 * sibling, and the internal key and root where the entry names them. None
 * may be left over. An owned entry's record carries `owned`'s key records
 * for its kind, and `spentExternally` as the chain reads its output now. A
 * difference throws, which each caller takes as its own text. It mutates
 * `expected`.
 */
export const matchedFiles = async (
	wallet: AssetLightningWallet,
	tx: proof.MsgTx,
	c: ConversionAnchorBlock,
	expected: Map<string, Expected>,
	files: readonly proof.File[],
	owned: OwnedKeyRecords
): Promise<ConversionFundingChecked['imports']> => {
	const out: ConversionFundingChecked['imports'] = [];
	for (const file of files) {
		const snap = await proof.verifyFile(
			file,
			wallet.freighter.verifierContext()
		);
		const tip = proof.fileLastProof(file),
			a = snap.asset,
			id = hex(asset.assetId(a)),
			index = snap.outPoint.index,
			at = index + '/' + id;
		const match = expected.get(at);
		if (
			!match ||
			!snap.outPoint.hash.equals(proof.txid(tx)) ||
			!proof.encodeTx(tip.anchorTx, false).equals(proof.encodeTx(tx, false)) ||
			tip.blockHeight !== c.blockHeight ||
			display(proof.blockHash(tip.blockHeader)) !== c.blockHash ||
			match.amount !== a.amount ||
			match.script !== hex(a.scriptKey) ||
			groupOf(a) !== match.group ||
			snap.tapscriptSibling ||
			(match.internal !== undefined &&
				hex(snap.internalKey) !== match.internal) ||
			(match.root !== undefined &&
				hex(snap.scriptRoot.tapscriptRoot()) !== match.root)
		)
			throw Error('file');
		expected.delete(at);
		if (!match.import) continue;
		const keys = match.import === 'joint' ? undefined : owned(match.import);
		const unspent = await wallet.chain.isAnchorUnspent(
			snap.outPoint,
			tx.txOut[index].pkScript
		);
		out.push({
			// The file as re-anchored and verified here, never the stored
			// bytes, which name T0's placeholder block (S1).
			file: proof.encodeFile(file),
			record: {
				assetId: id,
				scriptKey: hex(a.scriptKey),
				anchorOutPoint: point(snap.outPoint),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: String(a.amount),
				asset: hex(asset.encodeAsset(a)),
				...(a.groupKey && { groupKey: hex(a.groupKey.groupPubKey) }),
				watchOnly: !keys,
				spentExternally: !unspent,
				...keys
			}
		});
	}
	if (expected.size) throw Error('missing');
	return out;
};

/**
 * The core's inclusion check (#2151 T4b3, section 3): `b` is the context's
 * block, at its height and hash, and holds the candidate by its merkle
 * proof. It can throw, as `anchorMerkleProof` does for a block with
 * neither a merkle proof nor its transactions: each caller takes any throw
 * as the depth text, as T4a2's block check always has.
 */
const included = (
	s: ConversionLockScope,
	c: ConversionAnchorBlock,
	b: proof.AnchorBlock
): boolean =>
	b.height === c.blockHeight &&
	display(proof.blockHash(b.header)) === c.blockHash &&
	proof.verifyTxMerkleProof(
		tapgarden.anchorMerkleProof(b),
		s.tx,
		b.header.merkleRoot
	);

/** The core's two reads: to bitcoin the parent's joint records, then, to an asset or at the giver, the files. */
const fundingReads = async (
	wallet: AssetLightningWallet,
	s: ConversionLockScope,
	c: ConversionAnchorBlock
): Promise<Pick<ConversionFundingChecked, 'imports' | 'spends'>> => {
	const spends = s.toAsset ? [] : await jointRecords(wallet, s);
	const imports = s.toAsset || s.giver ? await importedFiles(wallet, s, c) : [];
	return { imports, spends };
};

/**
 * The lock-free core of the shared checks (#2151 T4b3, section 3): the
 * inclusion check of `b` as the block `c` names, any throw the depth text,
 * then the core's two reads at that block. It reads no lock: the late
 * settle has none to read, since the engine holds no lock for a reverted
 * candidate, and verify and confirm check theirs around it. It waits for
 * nothing but what the files' moves read; the caller owns the block.
 */
export async function conversionFundingCore(
	wallet: AssetLightningWallet,
	s: ConversionLockScope,
	c: ConversionAnchorBlock,
	b: proof.AnchorBlock
): Promise<Pick<ConversionFundingChecked, 'imports' | 'spends'>> {
	if (!within(L.depth, () => included(s, c, b))) no(L.depth);
	return fundingReads(wallet, s, c);
}

/**
 * The checks verify and confirm share (section 4 steps 2 to 5): the
 * candidate buried at the binding's depth in the context's block, with its
 * merkle proof; to bitcoin the parent's joint records; the files; then the
 * lock in `mode` again, which for verify is its step 6. Confirm runs them
 * under `'adopt'` only (M1), and checks the lock once more before its stage
 * commit: the turn in which its `await` of this function resumes may run
 * another observation first. Its block check is `buriedBlock` then the
 * core's inclusion check under one `catch` (#2151 T4b3, section 3).
 */
export async function conversionFundingChecks(
	wallet: AssetLightningWallet,
	s: ConversionLockScope,
	c: IAssetConversionFundingConfirmation,
	mode: ConversionLockMode
): Promise<ConversionFundingChecked> {
	const block = async (): Promise<void> => {
		let buried = false;
		try {
			buried = included(
				s,
				c,
				await tapgarden.buriedBlock(wallet.chain, s.tx, s.binding.minimumDepth)
			);
		} catch {
			buried = false;
		}
		if (!buried) no(L.depth);
	};
	await block();
	const { imports, spends } = await fundingReads(wallet, s, c);
	conversionLock(c, mode);
	return { imports, spends, block };
}

/**
 * verifyConversionFunding (section 4): the scope, then the shared checks,
 * whose last lock check is step 6. It writes nothing.
 */
export async function verifyConversionLock(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: IAssetConversionFundingConfirmation
): Promise<void> {
	const c = conversionConfirmation(source);
	const s = lockScope(wallet, store, c, 'verify');
	afterRevert(store, c);
	await conversionFundingChecks(wallet, s, c, 'verify');
}

/**
 * Section 5 of #2151 T4b2: once a revert row is on disk for the digest,
 * verify and confirm refuse after their scope and before any chain read or
 * write. The engine never asks them after a revert: a defence, since a
 * confirm after a stuck revert would import what the revert's pass
 * quarantines. A `closed/` row (#240) refuses the same way: the engine
 * never adopts once it observed the close, and a confirm then would import
 * what the closed pass settled.
 */
const afterRevert = (
	store: lightning.LightningStore,
	c: IAssetConversionFundingConfirmation
): void => {
	if (store.transaction((tx) => conversionReverted(tx, c.finalDigest)))
		no(CONVERSION_REVERT_TEXTS.reverted);
	if (store.transaction((tx) => conversionClosed(tx, c.finalDigest)))
		no(CONVERSION_CLOSED_TEXTS.closed);
};

/** A row names the context's block: its hash and its height. */
const atBlock = (
	row: Pick<ConversionDigestRow, 'blockHash' | 'blockHeight'>,
	c: IAssetConversionFundingConfirmation
): boolean =>
	row.blockHash === c.blockHash && row.blockHeight === c.blockHeight;

/**
 * Two record sets the same by identity, asset bytes, amount and watch-only:
 * confirm's repeat compare, and the late settle's (#2151 T4b3). It never
 * reads `spentExternally`, which the chain sets.
 */
export const sameRecords = (
	stored: readonly tapgarden.OwnedAssetRecord[],
	made: readonly tapgarden.OwnedAssetRecord[]
): boolean =>
	stored.length === made.length &&
	made.every((m) =>
		stored.some(
			(r) =>
				key(r) === key(m) &&
				r.asset === m.asset &&
				r.amount === m.amount &&
				r.watchOnly === m.watchOnly
		)
	);

/**
 * Quarantines `records`, else the quarantine text. An empty set is no
 * quarantine: both stores answer `suspendAssetOutputs([])` with false (S9).
 * Idempotent, so the revert's asset half (#2151 T4b2) calls it too.
 */
export const quarantine = async (
	wallet: AssetLightningWallet,
	records: readonly tapgarden.OwnedAssetRecord[]
): Promise<void> => {
	if (!records.length) return;
	if (!wallet.stores.suspendAssetOutputs) no(L.storage);
	if (!(await wallet.stores.suspendAssetOutputs!(records))) no(L.quarantine);
};

/**
 * What a staged row's quarantine takes (section 6 step 3), retract's and the
 * revert's (#2151 T4b2) alike: only the records step 4 wrote, which a crash
 * may have stopped. The giver's and the to-bitcoin taker's step 4 is one
 * transition, so it wrote all or none, and a part of the set refuses; the
 * to-asset taker writes record by record. `oneWrite` is false for a record
 * this host cannot find, whose row is taken as the taker's, quarantining
 * what is there.
 */
export const stagedPresent = async (
	wallet: AssetLightningWallet,
	row: ConversionDigestRow,
	oneWrite: boolean
): Promise<tapgarden.OwnedAssetRecord[]> => {
	const held = await wallet.stores.assets.listAssets();
	const present = row.imports.filter((e) =>
		held.some((r) => key(r) === key(e) && r.asset === e.asset)
	);
	if (oneWrite && present.length && present.length !== row.imports.length)
		no(L.quarantine);
	return present;
};

/**
 * The to-asset taker's import (fact 8): it has no input, which a
 * transition refuses, so each funding record is written as its file, then
 * the whole record, on every run. A present record with other asset bytes
 * refuses before anything is written; `putAsset`'s upsert keeps `spent`.
 * The late settle (#2151 T4b3) imports the to-asset giver's records this
 * way too: its released inputs cannot be a transition's.
 */
export const takerImport = async (
	wallet: AssetLightningWallet,
	outputs: readonly { record: tapgarden.OwnedAssetRecord; file: Buffer }[]
): Promise<void> => {
	const held = await wallet.stores.assets.listAssets();
	for (const { record } of outputs)
		if (held.some((r) => key(r) === key(record) && r.asset !== record.asset))
			no(L.proofs);
	for (const { record, file } of outputs) {
		await wallet.stores.proofs.putProofFile(
			record.assetId,
			record.scriptKey,
			file,
			record.anchorOutPoint
		);
		await wallet.stores.assets.putAsset({ ...record });
	}
};

/**
 * confirmConversionFunding (section 5), inside the wallet lock at both
 * sides, since both write the asset store. The write order is the
 * splice's: the `digest/` row staged, then the asset store, then the block
 * and the lock checked again, then the row confirmed with the `era/` head.
 * A crash between any two is repaired by the engine's repeat at the same
 * block: a staged row is run again with its own imports, a confirmed one
 * answers at once.
 *
 * The conversion's own freeze is never released here (Q1): the giver's
 * coin freeze is kept for good once confirmed. Its coins are the
 * candidate's inputs, which the engine broadcasts again after a
 * reorganisation, so a wallet send that took one would conflict the
 * candidate out. Keeping it costs nothing a wallet reads: Beignet keeps a
 * freeze entry after its coin's spend, only an unfreeze removes one, and
 * its balance counts only live coins. The bound is one frozen entry per
 * giver coin input per conversion, in the Beignet wallet's data, which
 * nothing prunes. Only the giver's cancel tag is released, after step 6
 * (#2151 T4b2, section 6); the revert releases the rest on a revert.
 */
export async function confirmConversionLock(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: IAssetConversionFundingConfirmation,
	report: (error: unknown) => void = (): void => undefined
): Promise<void> {
	const c = conversionConfirmation(source);
	const attempt = hex(c.attempt);
	await wallet.lock('wallet', async () => {
		// 1. The scope, then the per-block rule before any chain read (N6).
		// A revert row refuses between them (#2151 T4b2, section 5).
		const s = lockScope(wallet, store, c, 'adopt');
		afterRevert(store, c);
		const row = store.transaction((tx) =>
			readConversionDigest(tx, c.finalDigest)
		);
		if (row && !atBlock(row, c)) no(L.otherBlock);
		if (row?.status === 'retracted') no(L.retracted);
		if (row?.status === 'confirmed') return;
		if (
			!wallet.stores.commitAssetTransition ||
			!wallet.stores.suspendAssetOutputs
		)
			no(L.storage);
		// 2. The shared checks, ending with a lock check.
		const checked = await conversionFundingChecks(wallet, s, c, 'adopt');
		const made = checked.imports.map((i) => i.record);
		// 3. Staged once, and kept on a repeat, which must have made the same
		// records: step 4 writes the staged ones. The lock right before the
		// commit, with no turn between them.
		conversionLock(c, 'adopt');
		const staged = store.transaction((tx): ConversionDigestRow => {
			const record = requireLiveConversion(tx, attempt);
			if (record?.state !== 'signed') no(L.differs);
			const was = readConversionDigest(tx, c.finalDigest);
			if (was) return was;
			const next: ConversionDigestRow = {
				version: 1,
				status: 'staged',
				blockHash: c.blockHash,
				blockHeight: c.blockHeight,
				imports: made,
				spends: checked.spends
			};
			tx.put(conversionDigestKey(c.finalDigest), conversionJson(next));
			return next;
		});
		if (
			staged.status !== 'staged' ||
			!atBlock(staged, c) ||
			!sameRecords(staged.imports, made)
		)
			no(L.conflicts);
		// 4. The asset store: the staged records with this run's re-anchored
		// files, under the attempt's own reservation in every transition (S8).
		const files = new Map(checked.imports.map((i) => [key(i.record), i.file]));
		const outputs = staged.imports.map((record) => ({
			record,
			file: files.get(key(record))!
		}));
		for (const at of new Set(outputs.map((o) => o.record.anchorOutPoint)))
			await wallet.anchor.protectAnchor?.(at);
		if (s.toAsset && !s.giver) await takerImport(wallet, outputs);
		else if (
			!(await wallet.stores.commitAssetTransition!({
				reservationId: conversionReservation(attempt),
				inputs: s.local.selected,
				jointInputs: staged.spends,
				outputs
			}))
		)
			no(L.conflicts);
		// 5. The block and the lock again. A failure quarantines what step 4
		// wrote, then refuses with its own text, as the splice's adoption
		// does: the depth text for the block, the lock text for the lock.
		// The repeat's records carry `spentExternally` as staged, so they
		// overwrite the quarantine and come back live. Nothing awaits
		// between this lock check and step 6's commit.
		try {
			await checked.block();
			conversionLock(c, 'adopt');
		} catch (error) {
			await quarantine(wallet, staged.imports);
			throw error;
		}
		// 6. Confirmed, with the era head, last: an era names only a
		// conversion whose outcome the asset store holds.
		store.transaction((tx) => {
			requireLiveConversion(tx, attempt);
			const head = readConversionEra(tx, c.channelId);
			const era: ConversionEraRow = {
				version: 1,
				index: head ? head.index + 1 : 1,
				attempt,
				finalDigest: c.finalDigest,
				direction: c.direction,
				type: s.toAsset ? 'asset' : 'plain',
				// The engine record's channel type (SQL:5766-5770): to an asset
				// its asset type, to bitcoin the plain candidate's, each the
				// terms' target type.
				channelType: s.terms.targetType,
				funding: { txid: c.fundingTxid, outputIndex: c.fundingOutputIndex },
				stateNumber: s.record.parent.stateNumber,
				blockHash: c.blockHash,
				blockHeight: c.blockHeight,
				...(head && {
					previous: {
						index: head.index,
						attempt: head.attempt,
						finalDigest: head.finalDigest
					}
				})
			};
			tx.put(
				conversionDigestKey(c.finalDigest),
				conversionJson({ ...staged, status: 'confirmed' })
			);
			tx.put(conversionEraKey(c.channelId), conversionJson(era));
			// The giver's cancel tag is owed its release from this commit on
			// (#2151 T4b2, section 6), so a release lost to a crash or a
			// failure below is the revert pass's to make. The taker never
			// holds a cancel tag: the engine asks no cancel of it.
			if (s.giver)
				tx.put(
					conversionCancelReleaseKey(attempt),
					JSON.stringify({ version: 1 })
				);
		});
		// 7. The giver's cancel tag released, after the commit and still in
		// the lock. The candidate at its lock depth spends every reserved
		// coin a cancel would spend, so its added coins, unspent wallet
		// coins, come back, and the engine stops its own cancel rebroadcast
		// at our lock. Only the cancel tag: the conversion's own freeze is
		// kept for good (Q1). A wallet without releaseFunding froze nothing
		// under the tag (T4b1's capability check), so its marker goes alone.
		// A release that fails is said, and the pass makes it: the answer
		// stands, since the commit above is the confirm.
		if (s.giver)
			try {
				await wallet.anchor.releaseFunding?.(
					conversionCancelReservation(attempt)
				);
				store.transaction((tx) =>
					tx.remove(conversionCancelReleaseKey(attempt))
				);
			} catch (error) {
				report(error);
			}
	});
}

/**
 * retractConversionFunding (section 6), inside the wallet lock with the
 * `digest/` row read inside it. It quarantines and marks, and never
 * deletes: the record and every part, the era head and the row stay, the
 * parent's joint records stay spent and the giver's inputs stay spent
 * (T4b's). The reader is skipped for a record it cannot find (missing or
 * abandoned), in restored mode and off regtest, but the row never is: a
 * retraction is asked again forever, so it refuses nothing for a record it
 * cannot find, and a row a restored host holds still takes its own step.
 */
export async function retractConversionLock(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: IAssetConversionFundingConfirmation
): Promise<void> {
	const c = conversionConfirmation(source);
	const attempt = hex(c.attempt);
	await wallet.lock('wallet', async () => {
		// The lock, read once. Defined, it must be reconciled. Undefined, the
		// retraction goes on (M2): once the sample that wrote `reconcile` is
		// past its tip, the engine answers undefined for every later retract
		// context of the entry in the process. That is safe: a `reconcile`
		// is permanent, retract is asked only for an adopted and reconciled
		// entry, such an entry never retires, and its block is the adoption
		// block, which the row's per-block rule still binds. So no lock check
		// comes before the commits either.
		const l = c.currentLock();
		if (l !== undefined && !conversionLockAgrees(c, l, 'reconcile'))
			no(CONVERSION_LOCK_DISAGREES);
		const row = store.transaction((tx) =>
			readConversionDigest(tx, c.finalDigest)
		);
		const record = store.transaction((tx) =>
			readConversionAttempt(tx, attempt)
		);
		if (
			record &&
			record.state !== 'abandoned' &&
			wallet.network === 'regtest' &&
			!restoredFundingLocator(store, c.channelId)
		)
			readConversionByAttempt(store, c);
		const mark = (next: ConversionDigestRow): void =>
			store.transaction((tx) => {
				tx.put(conversionDigestKey(c.finalDigest), conversionJson(next));
				// Only a confirmed row's step marks the era head, so only it
				// reads one: a head this build cannot read never makes a
				// mark-only or staged retraction throw, asked again for good.
				const head =
					next.from === 'confirmed'
						? readConversionEra(tx, c.channelId)
						: undefined;
				if (head?.attempt === attempt)
					tx.put(
						conversionEraKey(c.channelId),
						conversionJson({ ...head, reconciling: true })
					);
			});
		if (row && !atBlock(row, c)) no(L.otherBlock);
		if (row?.status === 'retracted') return;
		// Suspend first, then mark: a crash between them leaves a row whose
		// repeat suspends again, never a mark over live records.
		if (row?.status === 'confirmed') {
			await quarantine(wallet, row.imports);
			mark({ ...row, status: 'retracted', from: 'confirmed' });
			return;
		}
		if (row?.status === 'staged') {
			// Only the records step 4 wrote: a crash may have stopped it. A
			// record this host cannot find gives no role.
			await quarantine(
				wallet,
				await stagedPresent(
					wallet,
					row,
					c.direction === 'to-bitcoin' || record?.role === 'giver'
				)
			);
			mark({ ...row, status: 'retracted', from: 'staged' });
			return;
		}
		mark({
			version: 1,
			status: 'retracted',
			from: 'none',
			blockHash: c.blockHash,
			blockHeight: c.blockHeight,
			imports: [],
			spends: []
		});
	});
}
