import { Transaction } from 'bitcoinjs-lib';
import { lightning, tapchannelmsg } from 'ts-tap';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import { spliceEra } from './lightning-asset-era';
import { seedRequests } from './lightning-conversion-exits';
import { checkDelayedExit } from './lightning-dual-splice-parent';
import {
	bytes,
	hex,
	pack,
	unhex,
	unbytes
} from './lightning-dual-funding-data';
import {
	checkCurrent,
	localSplice,
	loadSecuredSpliceInventory,
	spliceContext,
	type WalletSpliceContext,
	type SpliceProposal
} from './lightning-dual-splice-proposal';
import {
	retainSplice,
	spliceEvidence,
	spliceKey,
	spliceReceiptBytes,
	readSpliceRecord,
	type SpliceInventory
} from './lightning-dual-splice-store';
import type {
	WalletSpliceExitViews,
	WalletSpliceExitReceipt,
	WalletSpliceAuxiliaryExits,
	WalletSpliceExactCommitments,
	SerializedExit,
	Recovery
} from './lightning-dual-splice-exits';
import {
	signWalletUpdate,
	signWalletUpdateHtlcs,
	verifyWalletUpdate,
	retainWalletUpdate,
	updateFingerprint,
	copyUpdateData,
	type SeedUpdateReceipt,
	type SpliceUpdateScope,
	type UpdateReceipt
} from './lightning-dual-update';
import {
	updateKey,
	rebasedLedger,
	htlcRow,
	type FundingInventory
} from './lightning-dual-update-state';
import type {
	Device,
	HolderEvidence,
	UpdateHtlcSigner,
	UpdateHolder,
	UpdateRound
} from './lightning-dual-update-types';
import type { AssetLightningWallet } from './lightning-service';
import type { AssetOpenPair } from './lightning-engine';
type Side = 'local' | 'remote';
type Branch = 'parent' | 'candidate';
const sides = ['local', 'remote'] as const;
const branches = ['parent', 'candidate'] as const;
function serialLeaf(l: HolderEvidence['toLocal']) {
	return l && { script: hex(l.script), leafVersion: l.leafVersion };
}
/**
 * A secured parent's exit as the live exits answer it. A conversion era's
 * seed view has no HTLC signatures (#2151 T5b4b), so its answer leaves
 * them absent, which the engine requires of a parent the conversion
 * created: any value, the empty string included, is refused there.
 */
function priorExit(r: SeedUpdateReceipt, side: Side): SerializedExit {
	const src = side === 'local' ? r.localProofs : r.remoteProofs,
		c = tapchannelmsg.decodeCommitment(unhex(src));
	const htlcs = r.ledger.htlcs
		.filter((h) => h.allocations.length)
		.map((h) => {
			const outgoing = (h.offeredBy === 'local') === (side === 'local');
			const a = (
				outgoing
					? c.auxLeaves.outgoingHtlcLeaves
					: c.auxLeaves.incomingHtlcLeaves
			).get(BigInt(h.id));
			if (!a?.auxLeaf || !a.secondLevelLeaf)
				throw Error('Missing secured HTLC output or second-level proof');
			return {
				id: h.id,
				offeredBy: h.offeredBy,
				output: serialLeaf(a.auxLeaf)!,
				secondLevel: serialLeaf(a.secondLevelLeaf)!
			};
		});
	return {
		toLocal: serialLeaf(c.auxLeaves.localAuxLeaf),
		toRemote: serialLeaf(c.auxLeaves.remoteAuxLeaf),
		proofs: src,
		htlcs,
		htlcSignatures:
			side === 'local' ? r.localHtlcSignatures : r.remoteHtlcSignatures
	};
}
function serialized(e: HolderEvidence): SerializedExit {
	return {
		toLocal: serialLeaf(e.toLocal),
		toRemote: serialLeaf(e.toRemote),
		htlcs: e.htlcs.map((h) => ({
			id: String(h.id),
			offeredBy: h.offeredBy,
			output: serialLeaf(h.output)!,
			secondLevel: serialLeaf(h.secondLevel)!
		})),
		proofs: hex(e.proofs),
		htlcSignatures: hex(e.htlcSignatures)
	};
}
function previousTemplate(r: SeedUpdateReceipt, side: Side, v: UpdateHolder) {
	const exact = Transaction.fromHex(
		side === 'local' ? r.localCommitment : r.remoteCommitment
	);
	exact.setWitness(0, []);
	const e = priorExit(r, side),
		c = tapchannelmsg.decodeCommitment(unhex(e.proofs)),
		all = [
			...c.localAssets,
			...c.remoteAssets,
			...[...c.outgoingHtlcAssets.values()].flat(),
			...[...c.incomingHtlcAssets.values()].flat()
		];
	const tx = Transaction.fromHex(v.tx.toHex());
	const sameHtlcs = (rows: ReturnType<typeof htlcRow>[]) =>
		rows
			.map((h) => JSON.stringify(h))
			.sort()
			.join('|');
	if (
		!all.length ||
		(side === 'local' ? r.localTemplateTxid : r.remoteTemplateTxid) !==
			tx.getId() ||
		(side === 'local' ? r.localPoint : r.remotePoint) !== hex(v.point) ||
		String(v.localBalanceMsat) !== r.localBalanceMsat ||
		String(v.remoteBalanceMsat) !== r.remoteBalanceMsat ||
		sameHtlcs(v.htlcs.map(htlcRow)) !== sameHtlcs(r.ledger.htlcs)
	)
		throw Error('Parent holder metadata differs from the irrevocable update');
	const anchor = all[0].proof.anchorTx;
	if (tx.outs.length !== anchor.txOut.length || tx.hasWitnesses())
		throw Error('Changed secured parent outputs');
	tx.outs.forEach((o, i) => {
		if (BigInt(o.value) !== anchor.txOut[i].value)
			throw Error('Changed secured payout amount');
		o.script = Buffer.from(anchor.txOut[i].pkScript);
	});
	if (tx.toHex() !== exact.toHex())
		throw Error(
			'Parent Bitcoin template is not the irrevocable holder transaction'
		);
	return e;
}
function context(
	store: lightning.LightningStore,
	source: WalletSpliceContext,
	offered: WalletSpliceExitViews
) {
	const ctx = spliceContext(source),
		v = copyUpdateData(offered),
		admitted = checkCurrent(store, ctx),
		// checkCurrent read the era's plan above, so a row missing below is
		// a store fault: refused as one, never read as a value.
		era = spliceEra(store, ctx.channelId),
		parent = loadSecuredSpliceInventory(store, ctx, era);
	if (
		!v.terms ||
		v.originalInitiator !== (admitted === 'initiator') ||
		v.layoutDigest.length !== 32 ||
		v.finalDigest.length !== 32
	)
		throw Error('Missing live splice update terms or holder roles');
	const loc = localSplice(store, ctx),
		prefix = spliceKey(ctx.attempt);
	if (!loc) throw Error('Missing local splice plan');
	const binding = readSpliceRecord<{
		engineLayout: string;
		pair: [SpliceProposal, SpliceProposal];
	}>(store, prefix + 'binding');
	const final = readSpliceRecord<
			FinalOpeningFunding & { layoutDigest: string }
		>(store, prefix + 'final'),
		inv = readSpliceRecord<SpliceInventory>(store, prefix + 'inventory');
	if (
		binding.engineLayout !== hex(v.layoutDigest) ||
		final.layoutDigest !== binding.engineLayout ||
		!v.parent.fundingRoot?.equals(unhex(parent.fundingRoot)) ||
		!v.candidate.fundingRoot?.equals(unhex(final.root))
	)
		throw Error('Splice holder funding root or secured layout changed');
	const old = era?.local(),
		ps = era?.participants();
	if (era === undefined || old === undefined || ps === undefined)
		throw Error('Missing original asset channel record');
	const me = old.owner === 'initiator' ? 0 : 1,
		n = loc.proposal.owner === 'initiator' ? 0 : 1;
	const tx = Transaction.fromBuffer(unbytes(final.transaction)),
		outpoint = tx.getId() + ':' + final.fundingIndex;
	const ref = v.candidate.funding;
	if (
		!updateFingerprint(copyUpdateData(v.parent.funding)).equals(
			updateFingerprint(copyUpdateData(parent.funding))
		)
	)
		throw Error('Secured parent funding keys or locator changed');
	for (const side of sides) {
		const prior = v.parent[side],
			candidate = v.candidate[side];
		if (
			!prior.point.equals(candidate.point) ||
			candidate.localBalanceMsat !==
				prior.localBalanceMsat +
					BigInt(binding.pair[n].relativeSatoshis) * 1000n ||
			candidate.remoteBalanceMsat !==
				prior.remoteBalanceMsat +
					BigInt(binding.pair[1 - n].relativeSatoshis) * 1000n
		)
			throw Error(
				'Candidate holder changed the secured point or Bitcoin balance deltas'
			);
	}

	if (
		ref.fundingTxHex !== tx.toHex() ||
		ref.fundingOutputIndex !== final.fundingIndex ||
		Transaction.fromHex(v.parent.funding.fundingTxHex).getId() +
			':' +
			v.parent.funding.fundingOutputIndex !==
			parent.outpoint
	)
		throw Error(
			'Splice holder references a different Bitcoin funding transaction'
		);
	const f: FundingInventory = {
		outpoint,
		final,
		localKey: loc.joint,
		keys: [inv.keys[n], inv.keys[1 - n]],
		payouts: [ps[me].payoutKey, ps[1 - me].payoutKey],
		balances: inv.balances.map((b) => ({
			id: b.assetId,
			local: n ? b.acceptor : b.initiator,
			peer: n ? b.initiator : b.acceptor
		})),
		parent: {
			outpoint: parent.outpoint,
			changes: binding.pair.flatMap((p) =>
				p.deltas.map((d) => ({
					id: d.id,
					delta: d.delta,
					owner: (p.owner === loc.proposal.owner ? 'local' : 'peer') as Device
				}))
			)
		}
	};
	const current = () => {
			checkCurrent(store, ctx);
		},
		scope: SpliceUpdateScope = {
			prefix: prefix + 'live-exits/',
			funding: f,
			ledger: rebasedLedger(parent.ledger, f),
			current
		};
	const round: UpdateRound = {
		...(ctx.walletGeneration === 5 && { walletGeneration: 5 }),
		channelId: ctx.channelId,
		stateNumber: ctx.stateNumber,
		digest: Buffer.from(v.finalDigest),
		localIsInitiator: n === 0,
		changes: [],
		terms: v.terms,
		members: [
			{
				outpoint,
				funding: ref,
				fundingRoot: unhex(final.root),
				fundingProofs: unbytes(final.proofs),
				local: v.candidate.local as UpdateHolder,
				remote: v.candidate.remote as UpdateHolder
			}
		]
	};
	// At a conversion era's seed with no era head the parent is the seed
	// view (#2151 T5b4b, contract v1.2 section 2), which no part keeps a
	// template of: both are rebuilt here from the splice's own parent views
	// by `seedRequests`, which checks each view's keys and delay against the
	// terms at its point and its outputs against their leafless trees, so a
	// view of another to_local tree refuses before any share, never passing
	// on a txid copied from the view itself. Then each stored exit's
	// delayed keys, which no conversion part can check (none keeps a
	// holder's revocation key), are checked at the seed's N under the
	// holder view's revocation key: the only host check of the seed
	// member's own payouts here, since the live exits never load SG.
	if (
		era.kind === 'conversion' &&
		ctx.stateNumber === era.seed.stateNumber &&
		parent.outpoint === era.funding()?.outpoint
	) {
		const parts = era.seedParts();
		if (!parts) throw Error('Missing original asset channel record');
		const rebuilt = seedRequests(
			parts,
			{
				channelId: ctx.channelId,
				isInitiator: era.isInitiator,
				isOpener: era.isOpener,
				stateNumber: String(era.seed.stateNumber)
			},
			{
				finalDigest: v.finalDigest,
				terms: v.terms,
				funding: v.parent.funding,
				local: v.parent.local as UpdateHolder,
				remote: v.parent.remote as UpdateHolder
			}
		);
		parent.localTemplateTxid = rebuilt.local.tx.getId();
		parent.remoteTemplateTxid = rebuilt.remote.tx.getId();
		for (const side of sides)
			checkDelayedExit(
				{ proofs: side === 'local' ? parent.localProofs : parent.remoteProofs },
				ps[side === 'local' ? me : 1 - me].payoutKey,
				ctx.channelId,
				String(era.seed.stateNumber),
				ctx.oldOutpoint,
				v.parent[side].keys.revocationPubkey
			);
	}
	const prior = {
		local: previousTemplate(parent, 'local', v.parent.local as UpdateHolder),
		remote: previousTemplate(parent, 'remote', v.parent.remote as UpdateHolder)
	};
	retainSplice(store, prefix + 'live-exit-binding', updateFingerprint(v));
	return { ctx, v, parent, round, scope, prior, prefix, final };
}
/**
 * A live splice's exits sign a round of no changes over the parent's
 * ledger, so each HTLC it carries is judged as the host's rounds judge it:
 * with `sponsored`, the payments opt-in, its claim takes a wallet coin.
 */
export function signLiveSpliceExits(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	sponsored = false
): Promise<Buffer> {
	const c = context(store, ctx, views);
	return signWalletUpdate(wallet, store, c.round, c.scope, sponsored);
}
export function signLiveSpliceHtlcs(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	joints: AssetOpenPair<Buffer>,
	signer: UpdateHtlcSigner,
	sponsored = false
): Promise<Buffer> {
	const c = context(store, ctx, views);
	return signWalletUpdateHtlcs(
		wallet,
		store,
		c.round,
		joints,
		signer,
		c.scope,
		sponsored
	);
}
export async function verifyLiveSpliceExits(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	joints: AssetOpenPair<Buffer>,
	children?: AssetOpenPair<Buffer>,
	sponsored = false
): Promise<WalletSpliceAuxiliaryExits> {
	if (!children) throw Error('Missing candidate HTLC share exchange');
	const c = context(store, ctx, views),
		[e] = await verifyWalletUpdate(
			store,
			c.round,
			joints,
			children,
			c.scope,
			sponsored
		);
	c.scope.current();
	const accepted = {
		parent: c.prior,
		candidate: { local: serialized(e.local), remote: serialized(e.remote) }
	};
	for (const b of branches)
		for (const side of sides)
			retainSplice(
				store,
				c.prefix + 'verified/' + b + '/' + side,
				pack(accepted[b][side])
			);
	return accepted;
}
function recovery(v: UpdateHolder, e: SerializedExit, side: Side): Recovery {
	const c = tapchannelmsg.decodeCommitment(unhex(e.proofs)),
		p = side === 'local' ? c.localAssets : c.remoteAssets;
	// This device's own balance output on the holder's commitment, and
	// every unit it holds there at that output.
	const i = side === 'local' ? v.outputMap.toLocal : v.outputMap.toRemote;
	if (p.some((a) => a.proof.inclusionProof.outputIndex !== i))
		throw Error('Unmatched updated payout coordinates');
	return {
		point: hex(v.point),
		localBalanceMsat: String(v.localBalanceMsat),
		remoteBalanceMsat: String(v.remoteBalanceMsat),
		// From the map whether or not this device holds units (#211), as the
		// engine fills it in its own update batch and compares it at retain;
		// null only when the map has no such output, its balance trimmed.
		ownedOutputIndex: i ?? null,
		toLocal: e.toLocal ?? null,
		toRemote: e.toRemote ?? null,
		htlcs: v.htlcs.map((h) => {
			const out = v.htlcOutputs.find(
				(o) => o.htlc.id === h.id && o.htlc.offeredBy === h.offeredBy
			);
			const leaf = e.htlcs?.find(
				(x) => x.id === String(h.id) && x.offeredBy === h.offeredBy
			);
			if (h.allocations.length && (!out || !leaf))
				throw Error('Missing enforceable HTLC recovery coordinates');
			return {
				id: String(h.id),
				offeredBy: h.offeredBy,
				amountMsat: String(h.amountMsat),
				paymentHash: hex(h.paymentHash),
				cltvExpiry: h.cltvExpiry,
				outputIndex: out?.outputIndex ?? null,
				outputLeaf: leaf?.output ?? null,
				secondLevelLeaf: leaf?.secondLevel ?? null
			};
		})
	};
}
export async function retainLiveSpliceExits(
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	exact: WalletSpliceExactCommitments,
	sponsored = false
): Promise<WalletSpliceExitReceipt> {
	const c = context(store, ctx, views),
		signed = copyUpdateData(exact),
		body = (k: string): AssetOpenPair<Buffer> => {
			const v = readSpliceRecord<[string, string]>(store, c.scope.prefix + k);
			return [unbytes(v[0]), unbytes(v[1])];
		};
	if (
		signed.parent.local.toHex() !== c.parent.localCommitment ||
		signed.parent.remote.toHex() !== c.parent.remoteCommitment
	)
		throw Error(
			'Updated parent exits differ from irrevocable signed commitments'
		);
	const [e] = await verifyWalletUpdate(
		store,
		c.round,
		body('joints'),
		body('partials'),
		c.scope,
		sponsored
	);
	await retainWalletUpdate(
		store,
		c.round,
		[
			{
				outpoint: e.outpoint,
				...signed.candidate,
				localEvidence: e.local,
				remoteEvidence: e.remote
			}
		],
		c.scope,
		sponsored
	);
	c.scope.current();
	const candidate = readSpliceRecord<{ members: UpdateReceipt[] }>(
		store,
		c.scope.prefix + 'retained'
	).members[0];
	const branch = (b: Branch, r: SeedUpdateReceipt) => {
		const view = c.v[b],
			local = readSpliceRecord<SerializedExit>(
				store,
				c.prefix + 'verified/' + b + '/local'
			),
			remote = readSpliceRecord<SerializedExit>(
				store,
				c.prefix + 'verified/' + b + '/remote'
			);
		if (
			local.proofs !== r.localProofs ||
			remote.proofs !== r.remoteProofs ||
			local.htlcSignatures !== r.localHtlcSignatures ||
			remote.htlcSignatures !== r.remoteHtlcSignatures
		)
			throw Error(
				'Splice exit evidence differs from the authenticated holder record'
			);
		return {
			minimumDepth: r.minimumDepth,
			funding: view.funding,
			fundingTxid: Transaction.fromHex(view.funding.fundingTxHex).getId(),
			outputIndex: view.funding.fundingOutputIndex,
			fundingRoot: r.fundingRoot,
			fundingProofs: hex(unbytes(r.fundingProofs)),
			localCommitment: r.localCommitment,
			remoteCommitment: r.remoteCommitment,
			localProofs: r.localProofs,
			remoteProofs: r.remoteProofs,
			localRecovery: recovery(view.local as UpdateHolder, local, 'local'),
			remoteRecovery: recovery(view.remote as UpdateHolder, remote, 'remote')
		};
	};
	const receipt = {
		minimumDepth: c.final.minimumDepth,
		channelId: c.ctx.channelId,
		stateNumber: String(c.ctx.stateNumber),
		finalDigest: hex(c.v.finalDigest),
		priorDigest: hex(c.ctx.priorDigest!),
		parent: branch('parent', c.parent),
		candidate: branch('candidate', candidate)
	};
	retainSplice(store, c.prefix + 'live-release', updateFingerprint(receipt));
	retainSplice(store, c.prefix + 'exits', spliceReceiptBytes(receipt));
	retainSplice(
		store,
		c.prefix + 'exit-depths',
		pack({ parent: c.parent.minimumDepth, candidate: c.final.minimumDepth })
	);
	retainSplice(
		store,
		'exits/' + receipt.channelId + '/' + receipt.finalDigest,
		c.ctx.attempt
	);
	retainSplice(
		store,
		updateKey({
			channelId: ctx.channelId,
			stateNumber: ctx.stateNumber,
			digest: c.ctx.priorDigest!
		}) +
			'splice/' +
			candidate.outpoint,
		pack(candidate)
	);
	return receipt;
}
export function checkLiveSpliceExits(
	store: lightning.LightningStore,
	attempt: Buffer,
	receipt: WalletSpliceExitReceipt
) {
	const prefix = spliceKey(attempt),
		prior = receipt.priorDigest;
	if (
		!prior ||
		spliceEvidence(store, prefix + 'live-release') !==
			bytes(updateFingerprint(receipt))
	)
		throw Error('Secured splice release differs from its retained proof set');
	const f = readSpliceRecord<FinalOpeningFunding>(store, prefix + 'final');
	if (
		f.root !== receipt.candidate.fundingRoot ||
		hex(unbytes(f.proofs)) !== receipt.candidate.fundingProofs ||
		f.minimumDepth !== receipt.minimumDepth
	)
		throw Error('Secured splice candidate funding changed');
}
