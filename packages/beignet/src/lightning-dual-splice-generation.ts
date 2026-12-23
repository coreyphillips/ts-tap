import * as ecc from '@bitcoinerlab/secp256k1';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapgarden,
	tappsbt,
	tapsend
} from 'ts-tap';
import {
	hex,
	ownedScript,
	point,
	unbytes,
	unhex
} from './lightning-dual-funding-data';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import type { AssetLightningWallet } from './lightning-service';
import type { AssetOpenPair, IAssetOpenExit } from './lightning-engine';
import {
	eraSpliceHead,
	spliceEra,
	storeRows,
	type EraParticipant
} from './lightning-asset-era';
import { loadSecuredSpliceInventory } from './lightning-dual-splice-proposal';
import type {
	LocalSplice,
	WalletSpliceContext
} from './lightning-dual-splice-proposal';
import {
	loadConversionSpliceParent,
	loadOpeningSpliceParent,
	verifyExitShares
} from './lightning-dual-splice-parent';
import {
	readSpliceRecord,
	spliceEvidence,
	spliceKey,
	type ActiveSplice,
	type SpliceInventory
} from './lightning-dual-splice-store';
async function loadConfirmedSpliceFunding(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
) {
	// checkCurrent read the era's plan before this, so a row missing here
	// is a store fault: refused as one, never read as a value.
	const opened = <T>(value: T | undefined): T => {
		if (value === undefined)
			throw Error('Missing original asset channel record');
		return value;
	};
	const era = opened(spliceEra(store, ctx.channelId));
	const original: AssetOpenPair<EraParticipant> = opened(era.participants());
	// The era's own splice head: era 0's `active/` row for the opening, the
	// era's own key for a conversion era (#2151 T5b4b), never another era's.
	const adopted =
		era.kind === 'opening'
			? spliceEvidence(store, 'active/' + ctx.channelId)
				? readSpliceRecord<ActiveSplice>(store, 'active/' + ctx.channelId)
				: undefined
			: eraSpliceHead(storeRows(store), era);
	if (!adopted) {
		// No splice of the era adopted: its own funding. The opening's loader
		// reads its state 0, whatever the context's; a conversion era's reads
		// its seed's exits at the seed, at every state (#2151 T5b4b), and the
		// secured state above the seed is overlaid on either below.
		if (era.kind === 'conversion') {
			const origin = await loadConversionSpliceParent(wallet, store, ctx);
			return {
				...origin,
				participants: original,
				parentExits: opened(era.exits())
			};
		}
		const origin = await loadOpeningSpliceParent(wallet, store, {
			...ctx,
			stateNumber: 0n
		});
		return {
			...origin,
			participants: original,
			parentFunding: opened(era.funding()),
			parentExits: opened(era.exits())
		};
	}
	const head = adopted;
	if (
		head.reconciling ||
		head.outpoint !== point(ctx.oldOutpoint) ||
		BigInt(head.stateNumber) > ctx.stateNumber
	)
		throw Error(
			'Splice parent is no longer the original device active funding'
		);
	const prefix = spliceKey(unhex(head.attempt, 32)),
		inv = readSpliceRecord<SpliceInventory>(store, prefix + 'inventory'),
		local = readSpliceRecord<LocalSplice>(store, prefix + 'local'),
		final = readSpliceRecord<FinalOpeningFunding>(store, prefix + 'final');
	const role = local.proposal.owner,
		me = role === 'initiator' ? 0 : 1;
	const admitted = era.local();
	if (
		!admitted ||
		admitted.walletGeneration !== ctx.walletGeneration ||
		admitted.channelId !== ctx.channelId ||
		admitted.peer !== ctx.peer ||
		local.peer !== ctx.peer ||
		local.proposal.channelId !== ctx.channelId ||
		local.proposal.attempt !== head.attempt ||
		inv.keys[me] !== hex(ownedScript(local.joint).subarray(1)) ||
		!(await wallet.keys.isLocalKey(tapgarden.keyFromRecord(local.joint)))
	)
		throw Error('Adopted funding does not belong to this original wallet');
	const consent = spliceEvidence(store, prefix + 'consent');
	const binding = readSpliceRecord<{ walletLayout: string }>(
		store,
		prefix + 'binding'
	);
	if (
		!consent ||
		!ecc.verifySchnorr(
			unhex(binding.walletLayout, 32),
			unhex(inv.keys[me], 32),
			unbytes(consent)
		)
	)
		throw Error('Missing candidate layout consent');
	const keys = inv.keys.map((k) => unhex(k, 32)),
		joint = tapchannel.jointFundingScript(keys[0], keys[1]).scriptKey;
	const records = (await wallet.stores.assets.listAssets()).filter(
		(r) => r.anchorOutPoint === head.outpoint
	);
	if (records.length !== inv.balances.length)
		throw Error('Incomplete adopted funding inventory');
	const histories: proof.File[] = [],
		snapshots = new Map<string, proof.AssetSnapshot>();
	const verifier = wallet.freighter.verifierContext(),
		tx = proof.decodeTx(unbytes(final.transaction)),
		root = unhex(final.root, 32);
	if (
		!proof.txid(tx).equals(ctx.oldOutpoint.hash) ||
		ctx.oldOutpoint.index !== final.fundingIndex
	)
		throw Error('Adopted parent transaction differs');
	for (const b of inv.balances) {
		const record = records.find(
			(r) => r.assetId === b.assetId && r.scriptKey === hex(joint)
		);
		const raw = await wallet.stores.proofs.getProofFile(
			b.assetId,
			hex(joint),
			head.outpoint
		);
		if (
			!record ||
			!record.watchOnly ||
			record.spent ||
			record.spentExternally ||
			!raw ||
			snapshots.has(b.assetId)
		)
			throw Error('Missing live adopted joint receipt');
		const file = proof.decodeFile(raw),
			snap = await proof.verifyFile(file, verifier),
			a = snap.asset;
		if (
			point(snap.outPoint) !== head.outpoint ||
			hex(asset.assetId(a)) !== b.assetId ||
			!a.scriptKey.equals(joint) ||
			a.amount !==
				BigInt(b.initiator) + BigInt(b.acceptor) + BigInt(b.encumbered ?? 0) ||
			record.amount !== String(a.amount) ||
			record.asset !== hex(asset.encodeAsset(a)) ||
			(a.groupKey && hex(a.groupKey.groupPubKey)) !== inv.groupKey ||
			snap.tapscriptSibling ||
			!snap.scriptRoot.tapscriptRoot().equals(root) ||
			hex(Buffer.from(snap.anchorBlockHash).reverse()) !== head.blockHash ||
			snap.anchorBlockHeight !== head.blockHeight
		)
			throw Error(
				'Adopted joint receipt disagrees with the authorized candidate inventory'
			);
		histories.push(file);
		snapshots.set(b.assetId, snap);
	}
	const reversed = admitted.owner !== role;
	const participants = (['initiator', 'acceptor'] as const).map((side, i) => ({
		...original[reversed ? 1 - i : i],
		jointKey: inv.keys[i],
		assets: inv.balances
			.filter((b) => BigInt(b[side]) > 0n)
			.map((b) => ({ id: b.assetId, units: b[side] }))
	}));
	const parentExits = {
		local: readSpliceRecord<IAssetOpenExit>(
			store,
			prefix + 'verified/candidate/local'
		),
		remote: readSpliceRecord<IAssetOpenExit>(
			store,
			prefix + 'verified/candidate/remote'
		)
	};
	const localOrder = [participants[me], participants[1 - me]];
	const localTx =
		BigInt(head.stateNumber) === 0n
			? await verifyInitialExits()
			: proof.decodeTx(
					unhex(
						readSpliceRecord<{ candidate: { localCommitment: string } }>(
							store,
							prefix + 'exits'
						).candidate.localCommitment
					)
				);
	async function verifyInitialExits() {
		const checked = await verifyExitShares(
			parentExits.local,
			localOrder,
			snapshots,
			verifier,
			ctx.walletGeneration === 5 ? ctx.channelId : undefined
		);
		await verifyExitShares(
			parentExits.remote,
			[...localOrder].reverse(),
			snapshots,
			verifier,
			ctx.walletGeneration === 5 ? ctx.channelId : undefined
		);

		return checked;
	}
	const packet = tappsbt.fromProofs(
		histories.map(proof.fileLastProof),
		'taprt',
		tappsbt.VPacketVersion.V1
	);
	tapsend.validateAnchorInputs(
		{
			tx: localTx,
			inputs: [{ prevOut: ctx.oldOutpoint, anchor: packet.inputs[0].anchor }],
			outputs: []
		},
		[packet]
	);
	if (
		(await wallet.chain.currentHeight()) - head.blockHeight + 1 <
			final.minimumDepth ||
		!(await wallet.chain.isAnchorUnspent(
			ctx.oldOutpoint,
			tx.txOut[final.fundingIndex].pkScript
		))
	)
		throw Error('Adopted funding is not buried and unspent');
	const current =
		era.kind === 'opening'
			? readSpliceRecord<ActiveSplice>(store, 'active/' + ctx.channelId)
			: opened(eraSpliceHead(storeRows(store), era));
	if (
		current.reconciling ||
		current.finalDigest !== head.finalDigest ||
		current.blockHash !== head.blockHash
	)
		throw Error('Splice parent changed during verification');
	return {
		localOwner: role,
		localJointKey: local.joint,
		groupKey: inv.groupKey ? unhex(inv.groupKey, 33) : undefined,
		minimumDepth: final.minimumDepth,
		/** The adopted splice this parent is, by its final digest: its receipt's key (#2151 T3a). */
		adoptedDigest: head.finalDigest,
		parent: {
			oldOutpoint: ctx.oldOutpoint,
			oldFundingRoot: root,
			initiatorKey: keys[0],
			acceptorKey: keys[1],
			histories,
			balances: inv.balances.map((b) => ({
				assetId: unhex(b.assetId, 32),
				initiator: BigInt(b.initiator),
				acceptor: BigInt(b.acceptor),
				encumbered: BigInt(b.encumbered ?? 0),
				initiatorDelta: 0n,
				acceptorDelta: 0n
			}))
		} as lightning.DualFundingSplice,
		parentExits,
		parentFunding: final,
		participants: [
			participants[0],
			participants[1]
		] as AssetOpenPair<EraParticipant>
	};
}

export async function loadWalletSpliceParent(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext
) {
	const origin = await loadConfirmedSpliceFunding(wallet, store, ctx);
	const secured = ctx.priorDigest
		? loadSecuredSpliceInventory(store, ctx)
		: undefined;
	if (!secured) return { ...origin, secured };
	if (
		secured.fundingRoot !== hex(origin.parent.oldFundingRoot) ||
		secured.fundingProofs !== origin.parentFunding.proofs
	)
		throw Error('Secured state covers a different funding history');
	const mine = origin.localOwner === 'initiator';
	const amounts = secured.ledger.balances.map((b) => {
		const previous = origin.parent.balances.find(
			(x) => hex(x.assetId) === b.id
		);
		const encumbered = secured.ledger.htlcs.reduce(
			(n, h) =>
				n + BigInt(h.allocations.find((a) => a.assetId === b.id)?.units ?? 0),
			0n
		);
		if (
			!previous ||
			BigInt(b.local) + BigInt(b.peer) + encumbered !==
				previous.initiator + previous.acceptor + previous.encumbered
		)
			throw Error('Secured commitment does not conserve the funded issuance');
		return {
			...previous,
			initiator: BigInt(mine ? b.local : b.peer),
			acceptor: BigInt(mine ? b.peer : b.local),
			encumbered
		};
	});
	if (amounts.length !== origin.parent.balances.length)
		throw Error('Missing secured funding issuance');
	const participants = origin.participants.map((p, i) => ({
		...p,
		assets: amounts
			.filter((b) => (i ? b.acceptor : b.initiator) > 0n)
			.map((b) => ({
				id: hex(b.assetId),
				units: String(i ? b.acceptor : b.initiator)
			}))
	}));
	return {
		...origin,
		parent: { ...origin.parent, balances: amounts },
		participants: [
			participants[0],
			participants[1]
		] as AssetOpenPair<EraParticipant>,
		secured
	};
}
