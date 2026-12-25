import { asset, lightning, proof, tapchannel, tapgarden } from 'ts-tap';
import {
	bytes,
	fundingFiles,
	hex,
	ownedScript,
	pack,
	point,
	unbytes,
	unhex
} from './lightning-dual-funding-data';
import type { AssetLightningWallet } from './lightning-service';
import {
	claimEra,
	eraSpliceHead,
	eraSpliceHeadKey,
	spliceEra,
	storeKeys,
	storeRows,
	type AssetEra
} from './lightning-asset-era';
import type {
	LocalSplice,
	SpliceProposal
} from './lightning-dual-splice-proposal';
import { loadWalletSpliceExits } from './lightning-dual-splice-exits';
import {
	readSpliceRecord,
	retainedOwnFiles,
	retainSplice,
	spliceEvidence,
	spliceKey,
	spliceNamespace,
	type ActiveSplice,
	type SpliceInventory
} from './lightning-dual-splice-store';
import { VerifiedFundingFiles } from './lightning-verified-files';

interface Identity {
	channelId: string;
	finalDigest: string;
	fundingTxid: string;
	fundingOutputIndex: number;
}
export interface WalletSpliceLock extends Identity {
	localBlockHash?: string;
	peerFundingTxid?: string;
	adopted: boolean;
	needsReconciliation: boolean;
}
export interface WalletSpliceObservation extends Identity {
	blockHash: string;
	blockHeight: number;
	currentLock(): WalletSpliceLock | undefined;
}
interface Adoption extends ActiveSplice {
	previousDigest?: string;
	owned: tapgarden.OwnedAssetRecord[];
}
/**
 * A fresh copy of an observation with its lock reader bound, its ids and
 * outpoint checked. Exported for the conversion's lock members (#2151
 * T4a2), which extend these checks.
 */
export function context(src: WalletSpliceObservation): WalletSpliceObservation {
	const c = { ...src, currentLock: src.currentLock.bind(src) };
	for (const field of [c.channelId, c.finalDigest, c.fundingTxid, c.blockHash])
		unhex(field, 32);
	if (
		!Number.isInteger(c.fundingOutputIndex) ||
		c.fundingOutputIndex < 0 ||
		c.fundingOutputIndex > 0xffffffff ||
		!Number.isSafeInteger(c.blockHeight) ||
		c.blockHeight < 1
	)
		throw Error('Invalid candidate outpoint or inclusion height');
	return c;
}
/**
 * The splice's lock rule. Exported unchanged (#2151 T4a2): the splice's
 * confirm runs `verified()` while adopted, so its `'verify'` refuses only
 * a reconciliation; the conversion checks its own exact modes beside it.
 */
export function lock(
	c: WalletSpliceObservation,
	mode: 'verify' | 'adopt' | 'retract'
): void {
	const l = c.currentLock();
	if (
		!l ||
		l.channelId !== c.channelId ||
		l.finalDigest !== c.finalDigest ||
		l.fundingTxid !== c.fundingTxid ||
		l.fundingOutputIndex !== c.fundingOutputIndex ||
		(mode === 'retract'
			? !l.adopted || !l.needsReconciliation
			: l.needsReconciliation) ||
		(mode === 'adopt' &&
			(!l.adopted ||
				l.peerFundingTxid !== c.fundingTxid ||
				l.localBlockHash !== c.blockHash))
	)
		throw Error('Original device lock disagrees with the candidate or chain');
}
function attemptFor(
	store: lightning.LightningStore,
	c: WalletSpliceObservation
): string {
	const pointer = spliceEvidence(
		store,
		'exits/' + c.channelId + '/' + c.finalDigest
	);
	if (!pointer) throw Error('Missing original-device exit receipt');
	return hex(unbytes(pointer));
}
/**
 * The splice head of the era a splice belongs to (#2151 T5b4b, contract
 * v1.2 section 2, row 5), relative to the splice namespace as `put` and
 * `active` read it: era 0's `active/<channelId>` for the opening, a
 * conversion era's own `eraSpliceHeadKey`, never era 0's, which on asset,
 * plain, asset still names era 0's child.
 */
const headKey = (era: AssetEra): string =>
	era.kind === 'opening'
		? 'active/' + era.channelId
		: eraSpliceHeadKey(era.channelId, era.finalDigest).slice(
				spliceNamespace.length
			);
/**
 * The era a splice's candidate belongs to, by the claim era's walk from
 * the candidate's receipt back to its era's root (#2151 T5b4b), with no
 * hold read: the retract must run under one.
 */
const walkedEra = (
	store: lightning.LightningStore,
	c: WalletSpliceObservation
): AssetEra | undefined =>
	claimEra(
		storeRows(store),
		storeKeys(store),
		c.channelId,
		c.fundingTxid + ':' + c.fundingOutputIndex
	);
/**
 * The check shared by the adoption's verify and adopt. The current era
 * comes through `spliceEra` for its holds only (#2151 T5b4b, contract v1.2
 * section 1): a held era refuses with the held text, as era 0's always
 * did, a hold no head names included, while a seed mismatch does not
 * refuse here, since this finishes a splice already signed and on chain,
 * which refusing would strand. The receipt is loaded first, and the era
 * the candidate's receipts walk back to must be that current era (its
 * kind, and a conversion era's final digest), so a splice of another era
 * never adopts into this one's head. The candidate's files are verified
 * through `cache`, the host's verified-file cache (#245): a file verified
 * before in this process is checked again only where the chain can change.
 */
async function verified(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	c: WalletSpliceObservation,
	cache: VerifiedFundingFiles
) {
	lock(c, 'verify');
	if (wallet.network !== 'regtest')
		throw Error('Splice confirmation requires regtest');
	const era = spliceEra(store, c.channelId, { mismatch: false });
	const admission = era?.local();
	if (
		!era ||
		!admission ||
		(admission.walletGeneration !== 4 && admission.walletGeneration !== 5)
	)
		throw Error('Missing original generation four wallet admission');
	const receipt = loadWalletSpliceExits(store, c.channelId, c.finalDigest);
	const branch = receipt.candidate,
		attempt = attemptFor(store, c),
		prefix = spliceKey(unhex(attempt, 32));
	if (
		branch.fundingTxid !== c.fundingTxid ||
		branch.outputIndex !== c.fundingOutputIndex
	)
		throw Error('Observed funding differs from retained candidate');
	const walked = walkedEra(store, c);
	if (
		!walked ||
		walked.kind !== era.kind ||
		(walked.kind === 'conversion' &&
			era.kind === 'conversion' &&
			walked.finalDigest !== era.finalDigest)
	)
		throw Error('Missing original generation four wallet admission');
	const tx = proof.decodeTx(unhex(branch.funding.fundingTxHex));
	const checkBlock = async (): Promise<proof.AnchorBlock> => {
		const b = await tapgarden.buriedBlock(
			wallet.chain,
			tx,
			receipt.minimumDepth
		);
		if (
			b.height !== c.blockHeight ||
			hex(Buffer.from(proof.blockHash(b.header)).reverse()) !== c.blockHash ||
			!proof.verifyTxMerkleProof(
				tapgarden.anchorMerkleProof(b),
				tx,
				b.header.merkleRoot
			)
		)
			throw Error(
				'Candidate proof is not included in the accepted funding block'
			);
		return b;
	};
	const block = await checkBlock();
	const inventory = readSpliceRecord<SpliceInventory>(
			store,
			prefix + 'inventory'
		),
		local = readSpliceRecord<LocalSplice>(store, prefix + 'local');
	const { pair } = readSpliceRecord<{ pair: SpliceProposal[] }>(
		store,
		prefix + 'binding'
	);
	const me = local.proposal.owner === 'initiator' ? 0 : 1;
	if (
		pair.length !== 2 ||
		!pack(pair[me]).equals(pack(local.proposal)) ||
		inventory.keys[me] !== hex(ownedScript(local.joint).subarray(1)) ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(local.joint)))
	)
		throw Error('Candidate consent key is not on this original device');
	const joint = tapchannel.jointFundingScript(
		unhex(inventory.keys[0], 32),
		unhex(inventory.keys[1], 32)
	).scriptKey;
	const outputs = [
		{
			serial: 2n,
			issuer: undefined as SpliceProposal | undefined,
			output: undefined as SpliceProposal['outputs'][number] | undefined
		},
		...pair.flatMap((p) =>
			p.outputs.map((o) => ({ serial: BigInt(o.serial), issuer: p, output: o }))
		)
	].sort((a, b) => (a.serial < b.serial ? -1 : 1));
	const expected = new Map<
		string,
		{
			amount: bigint;
			script: string;
			internal?: string;
			mine: boolean;
			kind: 'funding' | 'withdrawal' | 'asset-change';
		}
	>();
	for (const [i, { issuer, output }] of outputs.entries()) {
		if (!issuer || !output) {
			if (i !== branch.outputIndex) throw Error('Funding output order changed');
			for (const b of inventory.balances)
				expected.set(i + '/' + b.assetId, {
					amount:
						BigInt(b.initiator) +
						BigInt(b.acceptor) +
						BigInt(b.encumbered ?? 0),
					script: hex(joint),
					mine: false,
					kind: 'funding'
				});
			continue;
		}
		if (output.role === 'bitcoin') continue;
		const amounts = new Map<string, bigint>();
		if (output.role === 'withdrawal')
			for (const a of output.amounts ?? []) amounts.set(a.id, BigInt(a.amount));
		else {
			for (const input of issuer.inputs)
				for (const a of input.assets) {
					const coin = proof.decodeProof(unbytes(a.proof)).asset,
						key = hex(asset.assetId(coin));
					amounts.set(key, (amounts.get(key) ?? 0n) + coin.amount);
				}
			for (const a of issuer.deltas)
				amounts.set(a.id, (amounts.get(a.id) ?? 0n) - BigInt(a.delta));
			for (const o of issuer.outputs)
				if (o.role === 'withdrawal')
					for (const a of o.amounts ?? [])
						amounts.set(a.id, (amounts.get(a.id) ?? 0n) - BigInt(a.amount));
		}
		for (const [id, amount] of amounts)
			if (amount > 0n)
				expected.set(i + '/' + id, {
					amount,
					script: output.script,
					internal: output.key,
					mine: issuer.owner === local.proposal.owner,
					kind: output.role
				});
	}
	const bundle = fundingFiles(unhex(branch.fundingProofs));
	if (bundle.id !== attempt) throw Error('Foreign candidate funding receipt');
	// A version 2 bundle (#245) holds the funding output's files alone, and
	// this side's own change and withdrawal files are its rows beside the
	// attempt. The peer's are not looked for: the final digest both sides
	// agreed at finalize binds their hashes. Version 1 reads as before.
	const own = bundle.version === 2 ? retainedOwnFiles(store, prefix) : [];
	if (bundle.version === 2)
		for (const [key, match] of expected)
			if (!match.mine && match.kind !== 'funding') expected.delete(key);
	const files = [
		...bundle.files.map((file, i) => ({ file, bytes: bundle.fileBytes[i] })),
		...own.map(({ file, bytes }) => ({ file, bytes }))
	];
	// Each file was made before the candidate was mined, so each tip names
	// the placeholder block: it moves to the block just proved, as a refresh
	// moves it, and a file verified before is then found by its bytes.
	const checked = await cache.check(
		wallet.chain,
		wallet.freighter.verifierContext(),
		files,
		receipt.minimumDepth,
		{ tx, block }
	);
	const records: { record: tapgarden.OwnedAssetRecord; file: Buffer }[] = [];
	for (const [n, file] of checked.files.entries()) {
		const snap = await checked.snapshot(n);
		const tip = proof.fileLastProof(file),
			a = snap.asset,
			id = hex(asset.assetId(a)),
			index = snap.outPoint.index,
			key = index + '/' + id;
		const match = expected.get(key);
		// Version 2: each bundle file the funding's, each row its own key's.
		const row =
			n < bundle.files.length ? undefined : own[n - bundle.files.length];
		if (
			!match ||
			(bundle.version === 2 &&
				(row
					? row.key !== key || match.kind === 'funding'
					: match.kind !== 'funding')) ||
			!snap.outPoint.hash.equals(proof.txid(tx)) ||
			!proof.encodeTx(tip.anchorTx, false).equals(proof.encodeTx(tx, false)) ||
			tip.blockHeight !== c.blockHeight ||
			hex(Buffer.from(proof.blockHash(tip.blockHeader)).reverse()) !==
				c.blockHash ||
			match.amount !== a.amount ||
			match.script !== hex(a.scriptKey) ||
			(a.groupKey && hex(a.groupKey.groupPubKey)) !== inventory.groupKey ||
			snap.tapscriptSibling ||
			(match.internal && hex(snap.internalKey) !== match.internal) ||
			(match.kind === 'funding' &&
				hex(snap.scriptRoot.tapscriptRoot()) !== branch.fundingRoot)
		)
			throw Error(
				'Funding, withdrawal or change receipt differs from the signed splice'
			);
		expected.delete(key);
		if (!match.mine && match.kind !== 'funding') continue;
		const change = match.kind === 'asset-change',
			script = change ? local.changeScript : local.withdrawalScript,
			anchor = change ? local.changeAnchor : local.withdrawalAnchor;
		if (
			match.mine &&
			(hex(ownedScript(script)) !== match.script ||
				hex(tapgarden.keyFromRecord(anchor).pubKey) !== match.internal ||
				!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(script))) ||
				!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(anchor))))
		)
			throw Error('Splice recipient keys are not locally owned');
		const unspent = await wallet.chain.isAnchorUnspent(
			snap.outPoint,
			tx.txOut[index].pkScript
		);
		records.push({
			file: proof.encodeFile(file),
			record: {
				assetId: id,
				scriptKey: hex(a.scriptKey),
				anchorOutPoint: point(snap.outPoint),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: String(a.amount),
				asset: hex(asset.encodeAsset(a)),
				groupKey: inventory.groupKey,
				watchOnly: !match.mine,
				spentExternally: !unspent,
				...(match.mine
					? { scriptKeyDescriptor: script, anchorKeyDescriptor: anchor }
					: {})
			}
		});
	}
	if (expected.size) throw Error('Incomplete splice receipts');
	await checkBlock();
	lock(c, 'verify');
	return {
		local,
		records,
		receipt,
		attempt,
		prefix,
		checkBlock,
		head: headKey(era),
		era
	};
}
function admittedGeneration(
	c: WalletSpliceObservation,
	checked: Awaited<ReturnType<typeof verified>>,
	prior: Adoption
): void {
	lock(c, 'adopt');
	if (
		prior.reconciling ||
		prior.finalDigest !== c.finalDigest ||
		prior.attempt !== checked.attempt ||
		prior.blockHash !== c.blockHash ||
		prior.blockHeight !== c.blockHeight ||
		prior.outpoint !== c.fundingTxid + ':' + c.fundingOutputIndex ||
		prior.stateNumber !== checked.receipt.stateNumber ||
		prior.owned.length !== checked.records.length ||
		!checked.records.every(({ record }) =>
			prior.owned.some(
				(old) =>
					old.assetId === record.assetId &&
					old.asset === record.asset &&
					old.scriptKey === record.scriptKey &&
					old.anchorOutPoint === record.anchorOutPoint &&
					old.watchOnly === record.watchOnly
			)
		)
	)
		throw Error('Historical funding does not match the admitted generation');
}
export async function verifyWalletSpliceFunding(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceObservation,
	cache = new VerifiedFundingFiles()
): Promise<void> {
	const c = context(source),
		checked = await verified(wallet, store, c, cache);
	if (
		checked.records.some((o) => o.record.watchOnly && o.record.spentExternally)
	) {
		const key = 'adoption/' + c.finalDigest;
		if (!spliceEvidence(store, key))
			throw Error('Candidate funding has already been spent');
		admittedGeneration(c, checked, readSpliceRecord<Adoption>(store, key));
	}
}
/** The era's splice head: era 0's `active/` row, or a conversion era's own (#2151 T5b4b). */
function active(
	store: lightning.LightningStore,
	era: AssetEra
): ActiveSplice | undefined {
	if (era.kind === 'conversion') return eraSpliceHead(storeRows(store), era);
	return spliceEvidence(store, 'active/' + era.channelId)
		? readSpliceRecord<ActiveSplice>(store, 'active/' + era.channelId)
		: undefined;
}
function put(
	store: lightning.LightningStore,
	key: string,
	value: unknown
): void {
	store.transaction((tx) =>
		tx.put(spliceNamespace + key, JSON.stringify(bytes(pack(value))))
	);
}
export async function confirmWalletSpliceFunding(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceObservation,
	cache = new VerifiedFundingFiles()
): Promise<void> {
	const c = context(source);
	await wallet.lock('wallet', async () => {
		lock(c, 'adopt');
		if (
			!wallet.stores.commitAssetTransition ||
			!wallet.stores.suspendAssetOutputs
		)
			throw Error('Wallet needs atomic splice receipt storage');
		const verifiedFunding = await verified(wallet, store, c, cache);
		const { records, local, prefix, receipt, attempt } = verifiedFunding;
		const parentOutpoint =
			receipt.parent.fundingTxid + ':' + receipt.parent.outputIndex;
		// The head of the era the walk found the candidate's in, which is the
		// current era: era 0's row is written for an opening alone.
		const prior = active(store, verifiedFunding.era);
		const historyKey = 'adoption/' + c.finalDigest;
		const recorded = spliceEvidence(store, historyKey)
			? readSpliceRecord<Adoption>(store, historyKey)
			: undefined;
		if (prior?.reconciling || recorded?.reconciling)
			throw Error('Splice needs reconciliation before adoption');
		if (recorded && !prior) throw Error('Missing adopted channel head');
		if (recorded) admittedGeneration(c, verifiedFunding, recorded);
		if (recorded && prior?.finalDigest !== c.finalDigest) {
			await wallet.anchor?.releaseFunding?.(prefix);
			return;
		}
		if (
			!recorded &&
			records.some((o) => o.record.watchOnly && o.record.spentExternally)
		)
			throw Error('Cannot adopt an already spent candidate');
		if (
			prior &&
			prior.finalDigest !== c.finalDigest &&
			prior.outpoint !== parentOutpoint
		)
			throw Error('Another splice already adopted this parent');
		if (
			prior?.finalDigest === c.finalDigest &&
			(prior.blockHash !== c.blockHash || prior.blockHeight !== c.blockHeight)
		)
			throw Error('The adopted splice block changed');
		const holdings = (await wallet.stores.assets.listAssets()).filter(
			(r) => r.anchorOutPoint === parentOutpoint
		);
		const tips = fundingFiles(unhex(receipt.parent.fundingProofs))
			.files.map(proof.fileLastProof)
			.filter(
				(p) => p.inclusionProof.outputIndex === receipt.parent.outputIndex
			);
		if (
			holdings.length !== tips.length ||
			tips.some(
				(p) =>
					!holdings.some(
						(r) =>
							r.watchOnly &&
							r.asset === hex(asset.encodeAsset(p.asset)) &&
							r.assetId === hex(asset.assetId(p.asset))
					)
			)
		)
			throw Error(
				'Previous joint wallet inventory does not match the retained parent'
			);
		for (const { record } of records)
			if (!record.watchOnly)
				await wallet.anchor.protectAnchor?.(record.anchorOutPoint);
		lock(c, 'adopt');
		const entry: Adoption = {
			finalDigest: c.finalDigest,
			attempt,
			outpoint: c.fundingTxid + ':' + c.fundingOutputIndex,
			stateNumber: receipt.stateNumber,
			blockHash: c.blockHash,
			blockHeight: c.blockHeight,
			reconciling: false,
			previousDigest:
				recorded?.previousDigest ??
				(prior?.finalDigest !== c.finalDigest ? prior?.finalDigest : undefined),
			owned: records.map((o) => o.record)
		};
		retainSplice(
			store,
			prefix + 'adoption-intent',
			pack([
				c.channelId,
				c.finalDigest,
				c.fundingTxid,
				c.fundingOutputIndex,
				c.blockHeight,
				c.blockHash
			])
		);
		if (!spliceEvidence(store, prefix + 'staged-adoption'))
			retainSplice(store, prefix + 'staged-adoption', pack(entry));
		if (
			!(await wallet.stores.commitAssetTransition({
				reservationId: prefix,
				inputs: local.selected,
				jointInputs: holdings,
				outputs: records
			}))
		)
			throw Error('Accepted splice receipt conflicts with wallet inventory');
		try {
			await verifiedFunding.checkBlock();
			lock(c, 'adopt');
		} catch (error) {
			if (!(await wallet.stores.suspendAssetOutputs(entry.owned)))
				throw Error('Splice receipt quarantine failed');
			throw error;
		}
		store.transaction((tx) => {
			tx.put(spliceNamespace + historyKey, JSON.stringify(bytes(pack(entry))));
			const { owned: _owned, previousDigest: _previous, ...head } = entry;
			tx.put(
				spliceNamespace + verifiedFunding.head,
				JSON.stringify(bytes(pack(head)))
			);
		});
		await wallet.anchor?.releaseFunding?.(prefix);
	});
}
export async function retractWalletSpliceFunding(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceObservation
): Promise<void> {
	const c = context(source);
	await wallet.lock('wallet', async () => {
		lock(c, 'retract');
		// The era by the walk alone, never through `spliceEra`: a retract
		// runs under a hold (#2151 T5b4b, contract v1.2 section 1), and its
		// mark at that era's own head is the hold every later round and
		// splice of the era refuses on until the engine reconciles.
		const era = walkedEra(store, c);
		if (!era) {
			// A retract with no receipt pointer keeps the text it gave
			// before the walk.
			attemptFor(store, c);
			throw Error('Missing adopted channel head');
		}
		const current = active(store, era);
		const key = 'adoption/' + c.finalDigest;
		const recorded = spliceEvidence(store, key);
		const pending = !recorded;
		const attempt = attemptFor(store, c);
		const known = readSpliceRecord<Adoption>(
			store,
			pending ? spliceKey(unhex(attempt, 32)) + 'staged-adoption' : key
		);
		if (
			known.finalDigest !== c.finalDigest ||
			known.blockHash !== c.blockHash ||
			known.blockHeight !== c.blockHeight ||
			known.outpoint !== c.fundingTxid + ':' + c.fundingOutputIndex
		)
			throw Error('Retraction does not name this adopted funding block');
		if (
			pending &&
			current &&
			current.finalDigest !== known.finalDigest &&
			current.finalDigest !== known.previousDigest
		)
			throw Error('Interrupted candidate is not the current channel successor');
		const head = pending ? known : current;
		if (!head) throw Error('Missing adopted channel head');
		const affected: Adoption[] = [];
		let next: string | undefined = head.finalDigest;
		const seen = new Set<string>();
		while (next && !seen.has(next)) {
			seen.add(next);
			const row: Adoption =
				next === known.finalDigest
					? known
					: readSpliceRecord<Adoption>(store, 'adoption/' + next);
			affected.push(row);
			if (next === c.finalDigest) break;
			next = row.previousDigest;
		}
		if (affected.at(-1)?.finalDigest !== c.finalDigest)
			throw Error(
				'Retracted generation is not an ancestor of the current wallet'
			);
		const {
			finalDigest,
			attempt: headAttempt,
			outpoint,
			stateNumber,
			blockHash,
			blockHeight
		} = head;
		// Rewritten reconciling, never deleted: an era with no head would
		// take the funding the child spent as its live one.
		put(store, headKey(era), {
			finalDigest,
			attempt: headAttempt,
			outpoint,
			stateNumber,
			blockHash,
			blockHeight,
			reconciling: true
		});
		let expected = affected.flatMap((a) => a.owned);
		if (pending) {
			const held = await wallet.stores.assets.listAssets();
			const present = expected.filter((e) =>
				held.some(
					(r) =>
						r.anchorOutPoint === e.anchorOutPoint &&
						r.scriptKey === e.scriptKey &&
						r.assetId === e.assetId
				)
			);
			if (present.length && present.length !== expected.length)
				throw Error('Incomplete interrupted wallet transition');
			expected = present;
		}
		if (
			expected.length &&
			!(await wallet.stores.suspendAssetOutputs?.(expected))
		)
			throw Error('Could not quarantine reorged splice outputs');
		store.transaction((tx) => {
			for (const row of affected)
				tx.put(
					spliceNamespace + 'adoption/' + row.finalDigest,
					JSON.stringify(
						bytes(
							pack({
								...row,
								owned: pending ? expected : row.owned,
								reconciling: true
							})
						)
					)
				);
		});
	});
}
