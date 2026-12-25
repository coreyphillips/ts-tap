import * as ecc from '@bitcoinerlab/secp256k1';
import { Transaction } from 'bitcoinjs-lib';
import { lightning, proof, tapchannelmsg, tapgarden } from 'ts-tap';
import {
	scripts,
	type AssetOpenPair,
	type IAssetOpenExit,
	type IOpeningView
} from './lightning-engine';
import type { AssetLightningWallet } from './lightning-service';
import { spliceEra, storeRows } from './lightning-asset-era';
import { checkDelayedExit } from './lightning-dual-splice-parent';
import type { FinalOpeningFunding } from './lightning-dual-funding';
import {
	bytes,
	hex,
	pack,
	stored,
	unbytes,
	unhex,
	unpack
} from './lightning-dual-funding-data';
import {
	openingExitEvidence,
	signViews,
	verifyViews,
	type ExitParticipant,
	type WalletExitInputs
} from './lightning-dual-exits';
import { loadWalletSpliceParent } from './lightning-dual-splice-generation';
import {
	spliceExitsAt,
	spliceReceiptBytes
} from './lightning-dual-splice-store';
import {
	checkCurrent,
	localSplice,
	retainSplice,
	spliceContext,
	spliceEvidence,
	spliceKey,
	type SpliceProposal,
	type WalletSpliceContext
} from './lightning-dual-splice-proposal';

import type {
	UpdateHolder,
	UpdateRound,
	Device
} from './lightning-dual-update-types';
type Holder = 'local' | 'remote';
type Branch = 'parent' | 'candidate';
type Holders<T> = { local: T; remote: T };
type Branches<T> = { parent: T; candidate: T };
interface FundingReference {
	fundingTxHex: string;
	fundingOutputIndex: number;
	localFundingPubkey: string;
	remoteFundingPubkey: string;
	localFundingKeyIndex: number;
}
export interface SpliceHolderView extends IOpeningView {
	htlcOutputs?: UpdateHolder['htlcOutputs'];
	outputMap: IOpeningView['outputMap'] & {
		htlcs?: readonly number[];
		htlcOriginalIndices?: readonly number[];
	};
	point: Buffer;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	/** The original jointly signed opening has no unresolved HTLCs. */
	htlcs: readonly unknown[];
}
export interface WalletSpliceExitViews {
	terms?: UpdateRound['terms'];
	originalInitiator?: boolean;
	finalDigest: Buffer;
	layoutDigest: Buffer;
	paymentBasepoints: AssetOpenPair<Buffer>;
	fundingFeeratePerkw: number;
	parent: Holders<SpliceHolderView> & {
		funding: FundingReference;
		fundingRoot?: Buffer;
	};
	candidate: Holders<SpliceHolderView> & {
		funding: FundingReference;
		fundingRoot?: Buffer;
	};
}
export interface SerializedExit extends IAssetOpenExit {
	htlcs?: {
		id: string;
		offeredBy: Device;
		output: NonNullable<IAssetOpenExit['toLocal']>;
		secondLevel: NonNullable<IAssetOpenExit['toLocal']>;
	}[];
	htlcSignatures?: string;
}
export interface Recovery {
	point: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
	toLocal: NonNullable<IAssetOpenExit['toLocal']> | null;
	toRemote: NonNullable<IAssetOpenExit['toRemote']> | null;
	ownedOutputIndex: number | null;
	htlcs: {
		id: string;
		offeredBy: Device;
		amountMsat: string;
		paymentHash: string;
		cltvExpiry: number;
		outputIndex: number | null;
		outputLeaf: NonNullable<IAssetOpenExit['toLocal']> | null;
		secondLevelLeaf: NonNullable<IAssetOpenExit['toLocal']> | null;
	}[];
}
interface RetainedBranch {
	minimumDepth: number;
	fundingTxid: string;
	outputIndex: number;
	fundingRoot: string;
	fundingProofs: string;
	localCommitment: string;
	localProofs: string;
	remoteCommitment: string;
	remoteProofs: string;
	funding: FundingReference;
	localRecovery: Recovery;
	remoteRecovery: Recovery;
}
export interface WalletSpliceExitReceipt extends Branches<RetainedBranch> {
	priorDigest?: string;
	minimumDepth: number;
	channelId: string;
	finalDigest: string;
	stateNumber: string;
}
const branches: readonly Branch[] = ['parent', 'candidate'];
const holders: readonly Holder[] = ['local', 'remote'];
function read<T>(
	store: lightning.LightningStore,
	key: string,
	opening = false
): T {
	const saved = opening
		? stored<string>(store, key)
		: spliceEvidence(store, key);
	if (saved === undefined)
		throw Error('Incomplete retained asset splice evidence');
	return unpack<T>(unbytes(saved));
}
function copyView(v: SpliceHolderView): SpliceHolderView {
	if (
		!ecc.isPoint(v.point) ||
		v.point.length !== 33 ||
		typeof v.localBalanceMsat !== 'bigint' ||
		v.localBalanceMsat < 0n ||
		typeof v.remoteBalanceMsat !== 'bigint' ||
		v.remoteBalanceMsat < 0n ||
		!Array.isArray(v.htlcs) ||
		v.htlcs.length ||
		!Number.isInteger(v.toSelfDelay) ||
		v.toSelfDelay < 1 ||
		v.toSelfDelay > 65535 ||
		!ecc.isPoint(v.keys.revocationPubkey) ||
		!ecc.isPoint(v.keys.localDelayedPubkey)
	)
		throw Error('Invalid original commitment holder state or HTLCs');
	const tx = Transaction.fromBuffer(v.tx.toBuffer());
	if (
		tx.ins.length !== 1 ||
		tx.ins[0].script.length ||
		tx.hasWitnesses() ||
		tx.version !== 2
	)
		throw Error('Expected the unsigned commitment from the local engine');
	const {
		toLocal,
		toRemote,
		anchorLocal,
		anchorRemote,
		htlcs,
		htlcOriginalIndices,
		...unknown
	} = v.outputMap;
	if (
		Object.keys(unknown).length ||
		[htlcs, htlcOriginalIndices].some(
			(a) => a !== undefined && (!Array.isArray(a) || a.length !== 0)
		)
	)
		throw Error('Unexpected commitment output map or live HTLCs');
	const outputMap = { toLocal, toRemote, anchorLocal, anchorRemote };
	const indices = Object.values(outputMap).filter(
		(x): x is number => x !== undefined
	);
	if (
		indices.some(
			(i) => !Number.isSafeInteger(i) || i < 0 || i >= tx.outs.length
		) ||
		new Set(indices).size !== indices.length ||
		indices.length !== tx.outs.length
	)
		throw Error('Unknown or duplicate commitment output');
	return {
		tx,
		outputMap,
		keys: {
			revocationPubkey: Buffer.from(v.keys.revocationPubkey),
			localDelayedPubkey: Buffer.from(v.keys.localDelayedPubkey)
		},
		toSelfDelay: v.toSelfDelay,
		point: Buffer.from(v.point),
		localBalanceMsat: v.localBalanceMsat,
		remoteBalanceMsat: v.remoteBalanceMsat,
		htlcs: []
	};
}
function snapshot(v: WalletSpliceExitViews): WalletSpliceExitViews {
	if (
		v.finalDigest.length !== 32 ||
		v.layoutDigest.length !== 32 ||
		v.paymentBasepoints.length !== 2 ||
		!v.paymentBasepoints.every((k) => k.length === 33 && ecc.isPoint(k)) ||
		!Number.isSafeInteger(v.fundingFeeratePerkw) ||
		v.fundingFeeratePerkw < 1
	)
		throw Error('Invalid splice exit terms');
	const branch = (name: Branch) => ({
		funding: { ...v[name].funding },
		local: copyView(v[name].local),
		remote: copyView(v[name].remote)
	});
	return {
		parent: branch('parent'),
		candidate: branch('candidate'),
		finalDigest: Buffer.from(v.finalDigest),
		layoutDigest: Buffer.from(v.layoutDigest),
		fundingFeeratePerkw: v.fundingFeeratePerkw,
		paymentBasepoints: [
			Buffer.from(v.paymentBasepoints[0]),
			Buffer.from(v.paymentBasepoints[1])
		]
	};
}
function transcript(v: WalletSpliceExitViews): Buffer {
	const branch = (name: Branch) => [
		v[name].funding,
		...holders.map((side) => {
			const h = v[name][side];
			return [
				h.tx.toHex(),
				h.outputMap,
				hex(h.keys.revocationPubkey),
				hex(h.keys.localDelayedPubkey),
				h.toSelfDelay,
				hex(h.point),
				String(h.localBalanceMsat),
				String(h.remoteBalanceMsat)
			];
		})
	];
	return pack([
		hex(v.finalDigest),
		hex(v.layoutDigest),
		v.paymentBasepoints.map(hex),
		v.fundingFeeratePerkw,
		branch('parent'),
		branch('candidate')
	]);
}

function checkReference(
	f: FundingReference,
	saved: FinalOpeningFunding
): Transaction {
	const tx = Transaction.fromBuffer(unbytes(saved.transaction));
	if (
		f.fundingTxHex !== tx.toHex() ||
		tx.hasWitnesses() ||
		f.fundingOutputIndex !== saved.fundingIndex ||
		!Number.isSafeInteger(f.localFundingKeyIndex) ||
		f.localFundingKeyIndex < 0 ||
		f.localFundingKeyIndex > 0x7fffffff
	)
		throw Error('Splice exit references another funding transaction or index');
	const keys = [
		unhex(f.localFundingPubkey, 33),
		unhex(f.remoteFundingPubkey, 33)
	];
	const output = tx.outs[f.fundingOutputIndex];
	if (
		!output ||
		keys[0].subarray(1).equals(keys[1].subarray(1)) ||
		!scripts()
			.createTaprootFundingScript(
				keys[0],
				keys[1],
				undefined,
				unhex(saved.root, 32)
			)
			.p2trOutput.equals(output.script)
	)
		throw Error('Splice exit funding keys do not open its retained root');
	return tx;
}
async function exitContext(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	source: WalletSpliceContext,
	views: WalletSpliceExitViews
) {
	const ctx = spliceContext(source),
		v = snapshot(views);
	checkCurrent(store, ctx);
	const prefix = spliceKey(ctx.attempt),
		local = localSplice(store, ctx);
	if (!local) throw Error('Missing approved splice proposal');
	const origin = await loadWalletSpliceParent(wallet, store, ctx);
	const opening = origin.participants;
	const funding = {
		parent: origin.parentFunding,
		candidate: read<FinalOpeningFunding & { layoutDigest: string }>(
			store,
			prefix + 'final'
		)
	};
	const originalExits = origin.parentExits;
	const binding = read<{
		engineLayout: string;
		pair: AssetOpenPair<SpliceProposal>;
	}>(store, prefix + 'binding');
	if (
		binding.engineLayout !== hex(v.layoutDigest) ||
		funding.candidate.layoutDigest !== binding.engineLayout
	)
		throw Error('Splice exit layout differs from the completed funding proofs');
	for (const b of branches) {
		const tx = checkReference(v[b].funding, funding[b]);
		if (
			b === 'parent' &&
			(!tx.getHash().equals(ctx.oldOutpoint.hash) ||
				funding[b].fundingIndex !== ctx.oldOutpoint.index)
		)
			throw Error('Wrong parent commitment funding');
		for (const side of holders) {
			const input = v[b][side].tx.ins[0];
			if (
				!input.hash.equals(tx.getHash()) ||
				input.index !== funding[b].fundingIndex
			)
				throw Error('Commitment template spends another funding output');
		}
		if (v[b].local.tx.getHash().equals(v[b].remote.tx.getHash()))
			throw Error('Indistinguishable holder commitment templates');
	}
	// A conversion era's record member at its seed of 0, no splice of the
	// era adopted (#2151 T5b4b, contract v1.2 section 2): its stored exits'
	// delayed keys, which the loader cannot check (no conversion part keeps
	// a holder's revocation key), checked here at the seed under each holder
	// view's revocation key, the local exit's under the local view's and the
	// remote's under the remote's. An adopted child's exits are its own
	// splice's, which SG's head path checks with their stored keys.
	const era = spliceEra(store, ctx.channelId);
	if (era?.kind === 'conversion' && !('adoptedDigest' in origin)) {
		const mine = origin.localOwner === 'initiator' ? 0 : 1;
		for (const side of holders)
			checkDelayedExit(
				originalExits[side],
				opening[side === 'local' ? mine : 1 - mine].payoutKey,
				ctx.channelId,
				String(era.seed.stateNumber),
				ctx.oldOutpoint,
				v.parent[side].keys.revocationPubkey
			);
	}
	const reversed = local.proposal.owner !== origin.localOwner;
	const participants = binding.pair.map((p, i): ExitParticipant => {
		const previous = opening[reversed ? 1 - i : i];
		const amounts = new Map(
			previous.assets.map((a) => [a.id, BigInt(a.units)])
		);
		for (const d of p.deltas)
			amounts.set(d.id, (amounts.get(d.id) ?? 0n) + BigInt(d.delta));
		return {
			jointKey: p.jointKey,
			payoutKey: previous.payoutKey,
			assets: [...amounts]
				.filter(([, n]) => n !== 0n)
				.map(([id, n]) => ({ id, units: String(n) }))
		};
	});
	const pair: AssetOpenPair<ExitParticipant> = [
		participants[0],
		participants[1]
	];
	const candidate: WalletExitInputs = {
		opening: {
			walletGeneration: ctx.walletGeneration,
			channelId: unhex(ctx.channelId, 32),
			isInitiator: local.proposal.owner === 'initiator',
			open: {
				paymentBasepoint: v.paymentBasepoints[0],
				fundingFeeratePerkw: v.fundingFeeratePerkw
			},
			accept: { paymentBasepoint: v.paymentBasepoints[1] }
		},
		funding: {
			transaction: unbytes(funding.candidate.transaction),
			fundingProofs: unbytes(funding.candidate.proofs)
		},
		candidate: { fundingOutputIndex: funding.candidate.fundingIndex },
		local: v.candidate.local,
		remote: v.candidate.remote
	};
	checkCurrent(store, ctx);
	retainSplice(store, prefix + 'exit-binding', transcript(v));
	return { ctx, v, local, pair, prefix, candidate, originalExits, funding };
}
export async function signWalletSpliceExits(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews
): Promise<Buffer> {
	const c = await exitContext(wallet, store, ctx, views);
	return wallet.lock('wallet', async () => {
		checkCurrent(store, c.ctx);
		const existing = spliceEvidence(store, c.prefix + 'exit-shares');
		if (existing) return unbytes(existing);
		const signed = await signViews(c.candidate, c.pair, (sigHash) =>
			wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(c.local.joint),
				sigHash
			})
		);
		checkCurrent(store, c.ctx);
		retainSplice(store, c.prefix + 'exit-shares', signed);
		return signed;
	});
}

export type WalletSpliceAuxiliaryExits = Branches<Holders<SerializedExit>>;
export type WalletSpliceExactCommitments = Branches<Holders<Transaction>>;
export async function verifyWalletSpliceExits(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	shares: AssetOpenPair<Buffer>
): Promise<WalletSpliceAuxiliaryExits> {
	if (shares.length !== 2) throw Error('Expected shares from both holders');
	const raw: AssetOpenPair<Buffer> = [
		Buffer.from(shares[0]),
		Buffer.from(shares[1])
	];
	const c = await exitContext(wallet, store, ctx, views);
	if (
		spliceEvidence(store, c.prefix + 'exit-shares') !==
		bytes(raw[c.local.proposal.owner === 'initiator' ? 0 : 1])
	)
		throw Error(
			'Local candidate commitment shares differ from approved evidence'
		);
	const candidate = verifyViews(c.candidate, c.pair, raw);
	const result = { parent: c.originalExits, candidate };
	checkCurrent(store, c.ctx);
	for (const b of branches)
		for (const side of holders)
			retainSplice(
				store,
				c.prefix + 'verified/' + b + '/' + side,
				pack(result[b][side])
			);
	return {
		parent: openingExitEvidence(result.parent),
		candidate: openingExitEvidence(result.candidate)
	};
}
function checkedCommitment(
	side: Holder,
	source: Transaction,
	v: SpliceHolderView,
	exit: IAssetOpenExit,
	funding: Transaction,
	index: number
): Recovery {
	const c = tapchannelmsg.decodeCommitment(unhex(exit.proofs));
	const assets = [...c.localAssets, ...c.remoteAssets];
	if (
		!c.stxo ||
		!c.spender ||
		!assets.length ||
		c.incomingHtlcAssets.size ||
		c.outgoingHtlcAssets.size ||
		c.auxLeaves.incomingHtlcLeaves.size ||
		c.auxLeaves.outgoingHtlcLeaves.size
	)
		throw Error('Unexpected splice commitment proof or open HTLCs');
	const template = assets[0].proof.anchorTx,
		prev = template.txIn[0]?.prevOut;
	const expected = Transaction.fromBuffer(v.tx.toBuffer());
	if (
		template.txIn.length !== 1 ||
		!prev?.hash.equals(funding.getHash()) ||
		prev.index !== index ||
		template.txOut.length !== expected.outs.length ||
		!assets.every((a) =>
			proof.encodeTx(a.proof.anchorTx).equals(proof.encodeTx(template))
		)
	)
		throw Error('Splice exit proofs span different transactions');
	template.txOut.forEach((out, i) => {
		if (BigInt(expected.outs[i].value) !== out.value)
			throw Error('Splice exit carrier amount changed');
		expected.outs[i].script = Buffer.from(out.pkScript);
	});
	const actual = Transaction.fromBuffer(source.toBuffer());
	const witness = actual.ins[0]?.witness;
	if (!witness) throw Error('Incomplete Bitcoin commitment');
	actual.setWitness(0, []);
	if (!actual.toBuffer().equals(expected.toBuffer()))
		throw Error('Splice exit differs from the exact reconstructed transaction');
	const prevout = funding.outs[index];
	if (
		side === 'local'
			? witness.length !== 1 ||
				witness[0].length !== 64 ||
				!ecc.verifySchnorr(
					actual.hashForWitnessV1(0, [prevout.script], [prevout.value], 0),
					prevout.script.subarray(2),
					witness[0]
				)
			: witness.length !== 0
	)
		throw Error('Incorrect Bitcoin commitment witness');
	// This device's own balance output on the holder's commitment: its
	// to_local on its own, its to_remote on its peer's.
	const ownedIndex =
		side === 'local' ? v.outputMap.toLocal : v.outputMap.toRemote;
	const checkedLeaves = (
		saved: IAssetOpenExit['toLocal'],
		leaf: tapchannelmsg.TapLeaf | undefined
	): void => {
		if (
			saved?.script !== (leaf && hex(leaf.script)) ||
			saved?.leafVersion !== leaf?.leafVersion
		)
			throw Error('Auxiliary payout leaf differs from its exit proof');
	};
	checkedLeaves(exit.toLocal, c.auxLeaves.localAuxLeaf);
	checkedLeaves(exit.toRemote, c.auxLeaves.remoteAuxLeaf);
	if (
		c.localAssets.some(
			(a) => a.proof.inclusionProof.outputIndex !== v.outputMap.toLocal
		) ||
		c.remoteAssets.some(
			(a) => a.proof.inclusionProof.outputIndex !== v.outputMap.toRemote
		)
	)
		throw Error('Commitment payout ownership differs from the retained proofs');
	return {
		point: hex(v.point),
		localBalanceMsat: String(v.localBalanceMsat),
		remoteBalanceMsat: String(v.remoteBalanceMsat),
		toLocal: exit.toLocal ?? null,
		toRemote: exit.toRemote ?? null,
		// From the map whether or not this device holds units (#211): the
		// engine's retain compares the field with the map of the commitment
		// it rebuilds for every holder, and fills it so in its own update
		// batch. Null only when the map has no such output, its balance
		// trimmed. Units this device holds are all at it, by the check above.
		ownedOutputIndex: ownedIndex ?? null,
		htlcs: []
	};
}
export async function retainWalletSpliceExits(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	ctx: WalletSpliceContext,
	views: WalletSpliceExitViews,
	exact: WalletSpliceExactCommitments
): Promise<WalletSpliceExitReceipt> {
	const copy = (b: Branch) => ({
		local: Transaction.fromBuffer(exact[b].local.toBuffer()),
		remote: Transaction.fromBuffer(exact[b].remote.toBuffer())
	});
	const actual = { parent: copy('parent'), candidate: copy('candidate') };
	const c = await exitContext(wallet, store, ctx, views);
	const branch = (b: Branch): RetainedBranch => {
		const f = c.funding[b],
			ref = c.v[b].funding,
			funding = Transaction.fromHex(ref.fundingTxHex);
		const proofs = (side: Holder) =>
			read<IAssetOpenExit>(store, c.prefix + 'verified/' + b + '/' + side);
		const local = proofs('local'),
			remote = proofs('remote');
		return {
			minimumDepth: f.minimumDepth,
			fundingTxid: funding.getId(),
			outputIndex: f.fundingIndex,
			fundingRoot: f.root,
			fundingProofs: hex(unbytes(f.proofs)),
			localCommitment: actual[b].local.toHex(),
			localProofs: local.proofs,
			remoteCommitment: actual[b].remote.toHex(),
			remoteProofs: remote.proofs,
			funding: ref,
			localRecovery: checkedCommitment(
				'local',
				actual[b].local,
				c.v[b].local,
				local,
				funding,
				f.fundingIndex
			),
			remoteRecovery: checkedCommitment(
				'remote',
				actual[b].remote,
				c.v[b].remote,
				remote,
				funding,
				f.fundingIndex
			)
		};
	};
	const receipt = {
		channelId: c.ctx.channelId,
		minimumDepth: c.funding.candidate.minimumDepth,
		finalDigest: hex(c.v.finalDigest),
		stateNumber: String(c.ctx.stateNumber),
		parent: branch('parent'),
		candidate: branch('candidate')
	};
	checkCurrent(store, c.ctx);
	retainSplice(store, c.prefix + 'exits', spliceReceiptBytes(receipt));
	retainSplice(
		store,
		c.prefix + 'exit-depths',
		pack({
			parent: c.funding.parent.minimumDepth,
			candidate: c.funding.candidate.minimumDepth
		})
	);
	retainSplice(
		store,
		'exits/' + receipt.channelId + '/' + receipt.finalDigest,
		c.ctx.attempt
	);
	return receipt;
}
/**
 * A retained splice receipt by its final digest, over the store, a row a
 * transaction: `spliceExitsAt`'s parse (#2151 T5b2), so this loader and
 * the claim era's scan of a channel's receipts read a receipt alike.
 */
export function loadWalletSpliceExits(
	store: lightning.LightningStore,
	channelId: string,
	finalDigest: string
): WalletSpliceExitReceipt {
	return spliceExitsAt(storeRows(store), channelId, finalDigest);
}

/** Rebuild the four retained Bitcoin commitments from the original verified virtual shares before funding release. */
export function checkWalletSpliceExitBinding(
	store: lightning.LightningStore,
	attempt: Buffer,
	receipt: WalletSpliceExitReceipt
): void {
	type SavedView = [
		string,
		IOpeningView['outputMap'],
		string,
		string,
		number,
		string,
		string,
		string
	];
	type SavedBranch = [FundingReference, SavedView, SavedView];
	const prefix = spliceKey(attempt);
	const binding = read<
		[string, string, string[], number, SavedBranch, SavedBranch]
	>(store, prefix + 'exit-binding');
	const final = read<FinalOpeningFunding & { layoutDigest: string }>(
		store,
		prefix + 'final'
	);
	if (
		binding[0] !== receipt.finalDigest ||
		binding[1] !== final.layoutDigest ||
		receipt.candidate.fundingProofs !== hex(unbytes(final.proofs)) ||
		receipt.candidate.fundingRoot !== final.root ||
		receipt.candidate.minimumDepth !== final.minimumDepth
	)
		throw Error('Splice funding binding changed');
	for (const [b, name] of branches.entries()) {
		const [ref, ...views] = binding[b === 0 ? 4 : 5];
		const branch = receipt[name],
			tx = Transaction.fromHex(ref.fundingTxHex);
		if (
			!pack(ref).equals(pack(branch.funding)) ||
			tx.getId() !== branch.fundingTxid ||
			ref.fundingOutputIndex !== branch.outputIndex
		)
			throw Error('Splice commitment reference changed');
		for (const [i, holder] of holders.entries()) {
			const [raw, outputMap, rev, delayed, toSelfDelay, point, local, remote] =
				views[i];
			const view = copyView({
				tx: Transaction.fromHex(raw),
				outputMap,
				keys: {
					revocationPubkey: unhex(rev, 33),
					localDelayedPubkey: unhex(delayed, 33)
				},
				toSelfDelay,
				point: unhex(point, 33),
				localBalanceMsat: BigInt(local),
				remoteBalanceMsat: BigInt(remote),
				htlcs: []
			});
			const exit = read<IAssetOpenExit>(
					store,
					prefix + 'verified/' + name + '/' + holder
				),
				isLocal = holder === 'local';
			const recovered = checkedCommitment(
				holder,
				Transaction.fromHex(
					isLocal ? branch.localCommitment : branch.remoteCommitment
				),
				view,
				exit,
				tx,
				ref.fundingOutputIndex
			);
			if (
				(isLocal ? branch.localProofs : branch.remoteProofs) !== exit.proofs ||
				!pack(isLocal ? branch.localRecovery : branch.remoteRecovery).equals(
					pack(recovered)
				)
			)
				throw Error('Splice commitment recovery evidence changed');
		}
	}
}
export function loadWalletSpliceDepth(
	store: lightning.LightningStore,
	channelId: string,
	finalDigest: string,
	generation: Branch
): number {
	const receipt = loadWalletSpliceExits(store, channelId, finalDigest);
	const attempt = unbytes(
		spliceEvidence(
			store,
			'exits/' + receipt.channelId + '/' + receipt.finalDigest
		)!
	);
	const depths = read<Branches<number>>(
		store,
		spliceKey(attempt) + 'exit-depths'
	);
	const depth = depths[generation];
	if (!Number.isSafeInteger(depth) || depth < 1)
		throw Error('Unknown splice funding depth');
	return depth;
}
