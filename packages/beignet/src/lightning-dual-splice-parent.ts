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
import type { FinalOpeningFunding } from './lightning-dual-funding';
import type { AssetOpenPair, IAssetOpenExit } from './lightning-engine';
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
	unpack,
	type LocalPlan,
	type Proposal,
	type Side
} from './lightning-dual-funding-data';

function retained(store: lightning.LightningStore, key: string): Buffer {
	const value = stored<string>(store, key);
	if (value === undefined) throw Error('Missing admitted opening evidence');
	return unbytes(value);
}

export async function verifyExitShares(
	exit: IAssetOpenExit,
	participants: readonly Pick<Proposal, 'assets' | 'payoutKey'>[],
	snapshots: ReadonlyMap<string, proof.AssetSnapshot>,
	context: proof.VerifierContext,
	channelId?: string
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
				channelId && i === 0
					? delayedAssetPayout(
							{
								channelId,
								stateNumber: '0',
								fundingTxid: hex(Buffer.from(prevout.hash).reverse()),
								fundingOutputIndex: prevout.index,
								revocationPubkey: unhex(exit.payoutRevocationKey!, 33)
							},
							output.assetId,
							originalKey
						).scriptKey
					: originalKey;
			if (
				!previous ||
				!proof.txid(output.proof.anchorTx).equals(txid) ||
				agreed.get(id) !== output.amount ||
				output.proof.asset.amount !== output.amount ||
				!asset.assetId(output.proof.asset).equals(output.assetId) ||
				!output.proof.asset.scriptKey.equals(expectedKey)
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
	const attempt = retained(store, 'channel/' + query.channelId);
	const id = hex(attempt);
	const outpoint = {
		hash: Buffer.from(query.oldOutpoint.hash),
		index: query.oldOutpoint.index
	};
	const local = stored<LocalPlan>(store, 'local/' + id);
	if (
		attempt.length !== 32 ||
		!local ||
		(local.owner !== 'initiator' && local.owner !== 'acceptor') ||
		stored(store, 'abandoned/' + id)
	)
		throw Error('No admitted opening plan');
	const savedPair = unpack<AssetOpenPair<Proposal>>(
		retained(store, 'paired/' + id)
	);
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

	const final = unpack<FinalOpeningFunding>(retained(store, 'final/' + id));
	const exits = unpack<{ local: IAssetOpenExit; remote: IAssetOpenExit }>(
		retained(store, 'exits/' + id)
	);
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
