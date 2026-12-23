import * as ecc from '@bitcoinerlab/secp256k1';
import { delayedAssetPayout } from './lightning-dual-revocation';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tappsbt,
	tapsend
} from 'ts-tap';
import type { AssetLightningWallet } from './lightning-service';
import { spliceEra, type ConversionEra } from './lightning-asset-era';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import type { IAssetOpenExit } from './lightning-engine';
import {
	checkedPair,
	fundingFiles,
	hex,
	ownedScript,
	pack,
	point,
	stored,
	unbytes,
	unhex,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';

function retained(store: lightning.LightningStore, key: string): Buffer {
	return unbytes(admitted(stored<string>(store, key)));
}
/** An admitted opening record, refused when this device holds none. */
function admitted<T>(value: T | undefined): T {
	if (value === undefined) throw Error('Missing admitted opening evidence');
	return value;
}

/**
 * The delayed payout script key of a revocable `to_local` asset output
 * (#2151 T5b4b, contract v1.2 section 2, factored out of
 * `verifyExitShares`): the holder's payout key under the remedy the
 * engine derives from the channel, the state, the commitment's funding
 * outpoint and the holder's revocation key at that state. The opening's
 * exits keep their revocation key and are checked at state 0 as before;
 * a conversion's seed keeps none (`exit-evidence`'s exits and the `exits`
 * receipt's recoveries keep only the point), so its exits are checked
 * here at the seed's N by the exit members, under the holder view's key.
 */
export const delayedExitKey = (
	channelId: string,
	stateNumber: string,
	prevout: { hash: Buffer; index: number },
	revocationPubkey: Buffer,
	assetId: Buffer,
	payoutKey: Buffer
): Buffer =>
	delayedAssetPayout(
		{
			channelId,
			stateNumber,
			fundingTxid: hex(Buffer.from(prevout.hash).reverse()),
			fundingOutputIndex: prevout.index,
			revocationPubkey
		},
		assetId,
		payoutKey
	).scriptKey;

/**
 * The delayed-key check of a conversion seed's stored exit (#2151 T5b4b,
 * contract v1.2 section 2), run by the exit members that hold the
 * holder's view: each unit on the holder's own `to_local` must be locked
 * to the holder's payout key under the remedy of `revocationPubkey` at
 * the seed's state, over the seed's funding `outpoint`. A seed member whose
 * stored `to_local` is locked to any other key, though its commitments
 * agree with its proofs, would have this side sign a splice whose parent
 * the engine binds over a payout it cannot claim or punish.
 */
export function checkDelayedExit(
	exit: Pick<IAssetOpenExit, 'proofs'>,
	payoutKey: string,
	channelId: string,
	stateNumber: string,
	outpoint: asset.OutPoint,
	revocationPubkey: Buffer
): void {
	const commitment = tapchannelmsg.decodeCommitment(unhex(exit.proofs));
	for (const output of commitment.localAssets)
		if (
			!output.proof.asset.scriptKey.equals(
				delayedExitKey(
					channelId,
					stateNumber,
					outpoint,
					revocationPubkey,
					output.assetId,
					unhex(payoutKey, 33)
				)
			)
		)
			throw Error(
				'Signed opening exit differs from the agreed owner and issuance'
			);
}

/**
 * Checks a stored exit against the agreed owners and issuances, and
 * answers its commitment transaction. `ownKeys: 'deferred'` (#2151 T5b4b)
 * leaves the holder's own outputs' delayed script keys to the exit members
 * (`checkDelayedExit`), for a conversion's seed, which keeps no revocation
 * key; every other check runs as for the opening.
 */
export async function verifyExitShares(
	exit: IAssetOpenExit,
	participants: readonly Pick<Proposal, 'assets' | 'payoutKey'>[],
	snapshots: ReadonlyMap<string, proof.AssetSnapshot>,
	context: proof.VerifierContext,
	channelId?: string,
	ownKeys: 'checked' | 'deferred' = 'checked'
): Promise<proof.MsgTx> {
	const commitment = tapchannelmsg.decodeCommitment(unhex(exit.proofs));
	if (
		!commitment.stxo ||
		!commitment.spender ||
		commitment.outgoingHtlcAssets.size ||
		commitment.incomingHtlcAssets.size ||
		commitment.auxLeaves.incomingHtlcLeaves.size ||
		commitment.auxLeaves.outgoingHtlcLeaves.size
	)
		throw Error('Expected secured opening commitments without HTLCs');
	const outputs = [commitment.localAssets, commitment.remoteAssets];
	const commitmentTx = (commitment.localAssets[0] ?? commitment.remoteAssets[0])
		?.proof.anchorTx;
	if (!commitmentTx || commitmentTx.txIn.length !== 1)
		throw Error('Incomplete original commitment transaction');
	const txid = proof.txid(commitmentTx);
	for (const [i, p] of participants.entries()) {
		const agreed = new Map(p.assets.map((a) => [a.id, BigInt(a.units)]));
		const leaf =
			i === 0
				? commitment.auxLeaves.localAuxLeaf
				: commitment.auxLeaves.remoteAuxLeaf;
		const saved = i === 0 ? exit.toLocal : exit.toRemote;
		if (
			Boolean(leaf) !== Boolean(saved) ||
			(agreed.size > 0 && !leaf) ||
			(leaf &&
				saved &&
				(hex(leaf.script) !== saved.script ||
					leaf.leafVersion !== saved.leafVersion))
		)
			throw Error('Stored payout differs from the signed opening exit');
		for (const output of outputs[i]) {
			const id = hex(output.assetId);
			const previous = snapshots.get(id);
			const originalKey = unhex(p.payoutKey, 33);
			const prevout = commitmentTx.txIn[0].prevOut;
			const expectedKey =
				ownKeys === 'deferred' && i === 0
					? undefined
					: channelId && i === 0
						? delayedExitKey(
								channelId,
								'0',
								prevout,
								unhex(exit.payoutRevocationKey!, 33),
								output.assetId,
								originalKey
							)
						: originalKey;
			if (
				!previous ||
				!proof.txid(output.proof.anchorTx).equals(txid) ||
				agreed.get(id) !== output.amount ||
				output.proof.asset.amount !== output.amount ||
				!asset.assetId(output.proof.asset).equals(output.assetId) ||
				(expectedKey !== undefined &&
					!output.proof.asset.scriptKey.equals(expectedKey))
			)
				throw Error(
					'Signed opening exit differs from the agreed owner and issuance'
				);
			await proof.verifyProof(output.proof, previous, context, {
				skipChainVerification: true
			});
			agreed.delete(id);
		}
		if (agreed.size)
			throw Error('Signed opening exit omits an agreed allocation');
	}
	return commitmentTx;
}

/** Read the original confirmed joint input and its signed, state-zero allocations from this wallet. */
export async function loadOpeningSpliceParent(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	query: {
		channelId: string;
		peer: string;
		oldOutpoint: asset.OutPoint;
		stateNumber: bigint;
	}
): Promise<{
	parent: lightning.DualFundingSplice;
	localOwner: Side;
	localJointKey: tapgarden.KeyRecord;
	minimumDepth: number;
	groupKey?: Buffer;
}> {
	if (wallet.network !== 'regtest' || query.stateNumber !== 0n)
		throw Error('Expected the original regtest opening state');
	// The opening's loader alone: a conversion era is refused with the
	// no-opening text, and SG dispatches it to `loadConversionSpliceParent`.
	const read = spliceEra(store, query.channelId);
	const era = admitted(read?.kind === 'opening' ? read : undefined);
	const id = era.attempt,
		attempt = unhex(id);
	const outpoint = {
		hash: Buffer.from(query.oldOutpoint.hash),
		index: query.oldOutpoint.index
	};
	const local = era.local();
	if (
		attempt.length !== 32 ||
		!local ||
		(local.owner !== 'initiator' && local.owner !== 'acceptor') ||
		stored(store, 'abandoned/' + id)
	)
		throw Error('No admitted opening plan');
	const savedPair = admitted(era.participants());
	if (!Array.isArray(savedPair) || savedPair.length !== 2)
		throw Error('Expected two agreed opening proposals');
	const ctx = {
		channelId: unhex(query.channelId, 32),
		peer: query.peer,
		attempt,
		isInitiator: local.owner === 'initiator'
	};
	const pair = checkedPair(
		ctx,
		[pack(savedPair[0]), pack(savedPair[1])],
		local
	);
	const localIndex = ctx.isInitiator ? 0 : 1;
	const ownKey = ownedScript(local.joint).subarray(1);
	const layout = retained(store, 'layout/' + id);
	if (
		hex(ownKey) !== pair[localIndex].jointKey ||
		hex(ownedScript(local.payout)) !== pair[localIndex].payoutKey ||
		!ecc.verifySchnorr(layout, ownKey, retained(store, 'consent/' + id)) ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(local.joint)))
	)
		throw Error('Opening consent or key is not held by this wallet');

	const final = admitted(era.funding());
	const exits = admitted(era.exits());
	const tx = proof.decodeTx(unbytes(final.transaction));
	const prev = tx.txOut[final.fundingIndex];
	if (
		!prev ||
		!proof.txid(tx).equals(outpoint.hash) ||
		final.fundingIndex !== outpoint.index ||
		!Number.isSafeInteger(final.minimumDepth) ||
		final.minimumDepth < 1
	)
		throw Error('Requested parent differs from the original opening outpoint');
	const oldFundingRoot = unhex(final.root, 32);
	const keys = pair.map((p) => unhex(p.jointKey, 32));
	const joint = tapchannel.jointFundingScript(keys[0], keys[1]).scriptKey;
	const group = pair[0].group;
	const committed = fundingFiles(unbytes(final.proofs));
	const tips = committed.files
		.map(proof.fileLastProof)
		.filter((tip) => tip.inclusionProof.outputIndex === outpoint.index);
	if (committed.id !== id || !tips.length || tips.length > 3)
		throw Error('Missing original funding proofs');
	const context = wallet.freighter.verifierContext();
	const snapshots = new Map<string, proof.AssetSnapshot>();
	const histories: proof.File[] = [];
	const balances: lightning.SpliceBalance[] = [];
	const location = point(outpoint);
	const records = (await wallet.stores.assets.listAssets()).filter(
		(r) => r.anchorOutPoint === location
	);
	if (records.length !== tips.length)
		throw Error('Incomplete confirmed opening inventory');
	for (const tip of tips) {
		const assetId = asset.assetId(tip.asset);
		const key = hex(assetId);
		const record = records.find((r) => r.assetId === key);
		const raw = await wallet.stores.proofs.getProofFile(
			key,
			hex(joint),
			location
		);
		if (
			!raw ||
			!record ||
			!record.watchOnly ||
			record.spent ||
			record.spentExternally ||
			record.scriptKey !== hex(joint) ||
			record.groupKey !== group ||
			snapshots.has(key)
		)
			throw Error('Missing live watch-only funding record and history');
		const file = proof.decodeFile(raw);
		const latest = await proof.verifyFile(file, context);
		const a = latest.asset;
		const shares = pair.map((p) =>
			BigInt(p.assets.find((v) => v.id === key)?.units ?? '0')
		);
		const encoded = hex(asset.encodeAsset(a));
		if (
			!latest.outPoint.hash.equals(outpoint.hash) ||
			latest.outPoint.index !== outpoint.index ||
			!assetId.equals(asset.assetId(a)) ||
			a.genesis.type !== asset.AssetType.Normal ||
			!a.scriptKey.equals(joint) ||
			(a.groupKey && hex(a.groupKey.groupPubKey)) !== group ||
			shares[0] + shares[1] !== a.amount ||
			record.amount !== String(a.amount) ||
			record.asset !== encoded ||
			hex(asset.encodeAsset(tip.asset)) !== encoded ||
			latest.tapscriptSibling ||
			!latest.scriptRoot.tapscriptRoot().equals(oldFundingRoot)
		)
			throw Error('Confirmed funding proof differs from the admitted opening');
		snapshots.set(key, latest);
		histories.push(file);
		balances.push({
			assetId,
			initiator: shares[0],
			acceptor: shares[1],
			encumbered: 0n,
			initiatorDelta: 0n,
			acceptorDelta: 0n
		});
	}
	const jointInputs = tappsbt.fromProofs(
		histories.map(proof.fileLastProof),
		'taprt',
		tappsbt.VPacketVersion.V1
	);
	const localOrder = [pair[localIndex], pair[1 - localIndex]];
	const localCommitment = await verifyExitShares(
		exits.local,
		localOrder,
		snapshots,
		context,
		local.walletGeneration === 5 ? query.channelId : undefined
	);
	tapsend.validateAnchorInputs(
		{
			tx: localCommitment,
			inputs: [{ prevOut: outpoint, anchor: jointInputs.inputs[0].anchor }],
			outputs: []
		},
		[jointInputs]
	);
	await verifyExitShares(
		exits.remote,
		[...localOrder].reverse(),
		snapshots,
		context,
		local.walletGeneration === 5 ? query.channelId : undefined
	);
	const confirmed = proof.fileLastProof(histories[0]);
	await wallet.chain.verifyHeader(confirmed.blockHeader, confirmed.blockHeight);
	if (
		(await wallet.chain.currentHeight()) - confirmed.blockHeight + 1 <
		final.minimumDepth
	)
		throw Error('Original funding has insufficient confirmations');
	if (!(await wallet.chain.isAnchorUnspent(outpoint, prev.pkScript)))
		throw Error('The original funding is already spent');
	return {
		parent: {
			oldOutpoint: outpoint,
			oldFundingRoot,
			initiatorKey: keys[0],
			acceptorKey: keys[1],
			balances,
			histories
		},
		localOwner: local.owner,
		localJointKey: local.joint,
		minimumDepth: final.minimumDepth,
		groupKey: group ? unhex(group, 33) : undefined
	};
}

/**
 * A converted era's parent at the record funding (#2151 T5b4b, contract
 * v1.2 section 2, row 3): what `loadOpeningSpliceParent` reads of the
 * opening, from the conversion's own parts and the watch-only joint rows
 * its confirm imported, for every member that loads a parent with no era
 * head (propose, describe and prepare, the contribution, the funding
 * signature and the state 0 exits), at every state: above the seed SG
 * overlays the round's secured state on it, as it does for the opening.
 * Prepare signs the old joint input over this parent with `localJointKey`,
 * so each check is the opening loader's, with its text:
 * 1. regtest; the era a `ConversionEra`; the state at or above the seed;
 * 2. this side's plan: the opener role at generation 5 on this channel and
 *    peer, its fresh joint key held by this wallet, and its proposal's
 *    joint and payout keys the plan's own, the joint one as the tweaked
 *    output key the proposal names (`ownedScript(joint)`), never the key
 *    record's raw pubkey;
 * 3. the conversion's `consent` part, this side's signature of the plan's
 *    digest under that key, stands in for the opening's `consent/` and
 *    `layout/` rows: the plan this wallet agreed to is the one funded;
 * 4. `final`: the requested outpoint is its funding output, the binding's
 *    depth at least 1, the root its own;
 * 5. `final`'s bundle is this attempt's, with 1 to 3 tips at the funding;
 * 6. the joint rows at the funding, one per tip, each live and watch-only
 *    at the pair's joint script, of the giver's group, verifying at the
 *    outpoint, a normal asset holding both sides' seed units, with no
 *    sibling and the era's root: the joint output still holds exactly the
 *    agreed units;
 * 7. both seed exits as `verifyExitShares` checks them, but for the
 *    holder's own delayed keys, which no conversion part can check here
 *    (it keeps no holder's revocation key): the exit members check those
 *    under the holder's view. `exit-evidence`'s exits must be the `exits`
 *    receipt's candidate's, and the local commitment the anchor check runs
 *    over is that receipt's, as SG's head path takes an adopted child's;
 * 8. the funding's header verified, its depth reached, and unspent;
 * 9. the parent in the channel opener's frame, which DS swaps to the
 *    splice's roles.
 * The seed's exits are checked at the seed, never at the context's state:
 * above the seed they are the record funding's first commitments still.
 */
export async function loadConversionSpliceParent(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	query: {
		channelId: string;
		peer: string;
		oldOutpoint: asset.OutPoint;
		stateNumber: bigint;
	}
): Promise<{
	parent: lightning.DualFundingSplice;
	localOwner: Side;
	localJointKey: tapgarden.KeyRecord;
	minimumDepth: number;
	groupKey?: Buffer;
	parentFunding: FinalOpeningFunding;
}> {
	// 1. The era and the state.
	if (wallet.network !== 'regtest')
		throw Error('Expected the original regtest opening state');
	const read = spliceEra(store, query.channelId);
	const era: ConversionEra = admitted(
		read?.kind === 'conversion' ? read : undefined
	);
	if (query.stateNumber < era.seed.stateNumber)
		throw Error('Expected the original regtest opening state');
	const outpoint = {
		hash: Buffer.from(query.oldOutpoint.hash),
		index: query.oldOutpoint.index
	};
	// 2. This side's plan and keys, in place of the opening's `checkedPair`.
	const local = era.local();
	if (
		!local ||
		(local.owner !== 'initiator' && local.owner !== 'acceptor') ||
		local.walletGeneration !== 5 ||
		local.channelId !== query.channelId ||
		local.peer !== query.peer
	)
		throw Error('No admitted opening plan');
	const pair = admitted(era.participants());
	const mine = local.owner === 'initiator' ? 0 : 1;
	const ownKey = ownedScript(local.joint).subarray(1);
	// 3. The conversion's consent, in place of the opening's rows.
	const consent = era.consent();
	if (
		hex(ownKey) !== pair[mine].jointKey ||
		hex(ownedScript(local.payout)) !== pair[mine].payoutKey ||
		!consent ||
		!ecc.verifySchnorr(consent.digest, ownKey, consent.signature) ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(local.joint)))
	)
		throw Error('Opening consent or key is not held by this wallet');
	// 4. `final`, read through the two-form reader by the era.
	const funding = admitted(era.funding());
	const part = admitted(era.finalProofs());
	const depth = era.depth();
	const tx = proof.decodeTx(unbytes(funding.stripped));
	const prev = tx.txOut[part.fundingIndex];
	if (
		!prev ||
		point(outpoint) !== funding.outpoint ||
		!Number.isSafeInteger(depth) ||
		depth! < 1
	)
		throw Error('Requested parent differs from the original opening outpoint');
	const minimumDepth = depth!;
	const oldFundingRoot = unhex(funding.eraRoot, 32);
	// 5. The bundle is this attempt's.
	const committed = fundingFiles(unbytes(part.proofs));
	const tips = committed.files
		.map(proof.fileLastProof)
		.filter((tip) => tip.inclusionProof.outputIndex === outpoint.index);
	if (committed.id !== era.attempt || !tips.length || tips.length > 3)
		throw Error('Missing original funding proofs');
	// 6. The watch-only joint rows the confirm imported.
	const keys = pair.map((p) => unhex(p.jointKey, 32));
	const joint = tapchannel.jointFundingScript(keys[0], keys[1]).scriptKey;
	const group = pair[0].group;
	const context = wallet.freighter.verifierContext();
	const snapshots = new Map<string, proof.AssetSnapshot>();
	const histories: proof.File[] = [];
	const balances: lightning.SpliceBalance[] = [];
	const location = point(outpoint);
	const records = (await wallet.stores.assets.listAssets()).filter(
		(r) => r.anchorOutPoint === location
	);
	if (records.length !== tips.length)
		throw Error('Incomplete confirmed opening inventory');
	for (const tip of tips) {
		const assetId = asset.assetId(tip.asset);
		const key = hex(assetId);
		const record = records.find((r) => r.assetId === key);
		const raw = await wallet.stores.proofs.getProofFile(
			key,
			hex(joint),
			location
		);
		if (
			!raw ||
			!record ||
			!record.watchOnly ||
			record.spent ||
			record.spentExternally ||
			record.scriptKey !== hex(joint) ||
			record.groupKey !== group ||
			snapshots.has(key)
		)
			throw Error('Missing live watch-only funding record and history');
		const file = proof.decodeFile(raw);
		const latest = await proof.verifyFile(file, context);
		const a = latest.asset;
		const shares = pair.map((p) =>
			BigInt(p.assets.find((v) => v.id === key)?.units ?? '0')
		);
		const encoded = hex(asset.encodeAsset(a));
		if (
			!latest.outPoint.hash.equals(outpoint.hash) ||
			latest.outPoint.index !== outpoint.index ||
			!assetId.equals(asset.assetId(a)) ||
			a.genesis.type !== asset.AssetType.Normal ||
			!a.scriptKey.equals(joint) ||
			(a.groupKey && hex(a.groupKey.groupPubKey)) !== group ||
			shares[0] + shares[1] !== a.amount ||
			record.amount !== String(a.amount) ||
			record.asset !== encoded ||
			hex(asset.encodeAsset(tip.asset)) !== encoded ||
			latest.tapscriptSibling ||
			!latest.scriptRoot.tapscriptRoot().equals(oldFundingRoot)
		)
			throw Error('Confirmed funding proof differs from the admitted opening');
		snapshots.set(key, latest);
		histories.push(file);
		balances.push({
			assetId,
			initiator: shares[0],
			acceptor: shares[1],
			encumbered: 0n,
			initiatorDelta: 0n,
			acceptorDelta: 0n
		});
	}
	// 7. The seed's exits: `exit-evidence`'s, which must be the receipt's.
	const exits = admitted(era.exits());
	const b = admitted(era.receipt()).candidate;
	const leaf = (l: IAssetOpenExit['toLocal'] | null | undefined): string =>
		JSON.stringify(l ? { script: l.script, leafVersion: l.leafVersion } : null);
	if (
		exits.local.proofs !== b.localProofs ||
		exits.remote.proofs !== b.remoteProofs ||
		leaf(exits.local.toLocal) !== leaf(b.localRecovery.toLocal) ||
		leaf(exits.local.toRemote) !== leaf(b.localRecovery.toRemote) ||
		leaf(exits.remote.toLocal) !== leaf(b.remoteRecovery.toLocal) ||
		leaf(exits.remote.toRemote) !== leaf(b.remoteRecovery.toRemote)
	)
		throw Error('Stored payout differs from the signed opening exit');
	// Each side's agreed allocations: its units at the seed, a side with
	// none holding no allocation, as the opening's proposals list theirs.
	const held = (p: (typeof pair)[number]): (typeof pair)[number] => ({
		...p,
		assets: p.assets.filter((a) => BigInt(a.units) > 0n)
	});
	const localOrder = [held(pair[mine]), held(pair[1 - mine])];
	await verifyExitShares(
		exits.local,
		localOrder,
		snapshots,
		context,
		query.channelId,
		'deferred'
	);
	await verifyExitShares(
		exits.remote,
		[...localOrder].reverse(),
		snapshots,
		context,
		query.channelId,
		'deferred'
	);
	const jointInputs = tappsbt.fromProofs(
		histories.map(proof.fileLastProof),
		'taprt',
		tappsbt.VPacketVersion.V1
	);
	tapsend.validateAnchorInputs(
		{
			tx: proof.decodeTx(unhex(b.localCommitment)),
			inputs: [{ prevOut: outpoint, anchor: jointInputs.inputs[0].anchor }],
			outputs: []
		},
		[jointInputs]
	);
	// 8. Confirmed to its depth and unspent.
	const confirmed = proof.fileLastProof(histories[0]);
	await wallet.chain.verifyHeader(confirmed.blockHeader, confirmed.blockHeight);
	if (
		(await wallet.chain.currentHeight()) - confirmed.blockHeight + 1 <
		minimumDepth
	)
		throw Error('Original funding has insufficient confirmations');
	if (!(await wallet.chain.isAnchorUnspent(outpoint, prev.pkScript)))
		throw Error('The original funding is already spent');
	// 9. In the channel opener's frame, as `participants()` orders the pair.
	return {
		parent: {
			oldOutpoint: outpoint,
			oldFundingRoot,
			initiatorKey: keys[0],
			acceptorKey: keys[1],
			balances,
			histories
		},
		localOwner: local.owner,
		localJointKey: local.joint,
		minimumDepth,
		groupKey: group ? unhex(group, 33) : undefined,
		parentFunding: {
			fundingIndex: part.fundingIndex,
			minimumDepth,
			transaction: funding.stripped,
			root: funding.eraRoot,
			proofs: part.proofs,
			proofDigest: part.proofDigest
		}
	};
}
