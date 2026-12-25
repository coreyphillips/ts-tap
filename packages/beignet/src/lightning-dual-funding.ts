import { Psbt, Transaction } from 'bitcoinjs-lib';
import { asset, lightning, proof, tapgarden, tapchannelmsg } from 'ts-tap';
import {
	scripts,
	type AssetOpenPair,
	type IAssetOpenContext,
	type IAssetOpenDescription,
	type IAssetOpenPlan,
	type IAssetOpenFunding,
	type IAssetOpenExitContext,
	type IAssetOpenExit,
	type IOpeningCandidate,
	type IAuxiliaryDualFunding,
	type IAssetOpeningPayout,
	type IAssetOpeningHtlcPayout,
	type WalletFundingHop
} from './lightning-engine';
import type {
	AssetLightningWallet,
	AssetLightningStartOptions
} from './lightning-service';
import {
	hex,
	unhex,
	bytes,
	unbytes,
	pack,
	unpack,
	normalized,
	point,
	reservation,
	stored,
	save,
	keep,
	checkedPair,
	publicRequest,
	descriptorHash,
	encodeFundingEvidence,
	fundingFiles,
	ownedScript,
	type DualFundingPolicy,
	type Proposal,
	type LocalPlan
} from './lightning-dual-funding-data';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import {
	claimEra,
	eraChildReceipt,
	openingAttempt,
	storeKeys,
	storeRows,
	type AssetEra,
	type ConversionEra
} from './lightning-asset-era';
import { createProposal } from './lightning-dual-proposal';
import {
	openingExitEvidence,
	signViews,
	verifyViews
} from './lightning-dual-exits';
import { PayoutWallet, type PayoutOwner } from './lightning-dual-payout';
import { lineageFunding } from './lightning-dual-payout-history';
import { readPayoutReceipt } from './lightning-dual-payout-receipt';
import {
	originalDualRecoveryLocator,
	restoredChannel,
	restoredFundingLocator,
	restoredOwner,
	restoredStore,
	RESTORED_FUNDING_TEXT,
	type ConversionRecoveryLocator,
	type DualRecoveryLocator,
	type RecoveryOwner
} from './lightning-dual-backup';
import {
	checkCurrent,
	localSplice,
	spliceContext
} from './lightning-dual-splice-proposal';
import {
	abandonWalletSplice,
	describeWalletSplice,
	prepareWalletSplice,
	proposeWalletSplice,
	type WalletSpliceBitcoin,
	type WalletSpliceContext,
	type WalletSplicePlan
} from './lightning-dual-splice';

import {
	loadWalletSpliceDepth,
	loadWalletSpliceExits,
	signWalletSpliceExits,
	verifyWalletSpliceExits,
	retainWalletSpliceExits,
	type WalletSpliceExitViews,
	type WalletSpliceAuxiliaryExits,
	type WalletSpliceExactCommitments,
	type WalletSpliceExitReceipt
} from './lightning-dual-splice-exits';

import {
	signLiveSpliceExits,
	signLiveSpliceHtlcs,
	verifyLiveSpliceExits,
	retainLiveSpliceExits
} from './lightning-dual-splice-live-exits';
import {
	verifyWalletSpliceFunding,
	confirmWalletSpliceFunding,
	retractWalletSpliceFunding,
	type WalletSpliceObservation
} from './lightning-dual-splice-adoption';
import { VerifiedFundingFiles } from './lightning-verified-files';
import {
	signWalletSpliceFunding,
	type SplicePrevouts
} from './lightning-dual-splice-signing';
import {
	checkWalletUpdate,
	signWalletUpdate,
	signWalletUpdateHtlcs,
	loadWalletUpdateReceipt,
	loadWalletPeerUpdateReceipt,
	verifyWalletUpdate,
	retainWalletUpdate,
	retainWalletPeerUpdate
} from './lightning-dual-update';
import type {
	UpdateRound,
	UpdateHtlcSigner,
	MemberEvidence,
	PeerMember,
	SignedMember
} from './lightning-dual-update-types';
export interface FinalOpeningFunding {
	fundingIndex: number;
	minimumDepth: number;
	transaction: string;
	root: string;
	proofs: string;
	proofDigest: string;
}
/**
 * A retained candidate branch as a splice claim matches it (#2151 T5b4a):
 * an in-era child's receipt or a conversion's `exits`, each keeping its
 * funding proofs in hex.
 */
interface SpliceBranch {
	fundingTxid: string;
	outputIndex: number;
	fundingProofs: string;
	localProofs: string;
	remoteProofs: string;
	localCommitment: string;
	remoteCommitment: string;
	localRecovery: { ownedOutputIndex?: number | null };
	remoteRecovery: { ownedOutputIndex?: number | null };
}
const acks = (p: AssetOpenPair<Buffer>): lightning.DualFundingConsent => ({
	initiator: p[0],
	acceptor: p[1]
});
const sortBySerial = (
	a: { serialId: bigint },
	b: { serialId: bigint }
): number => (a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0);

export class DualFundingWallet implements IAuxiliaryDualFunding {
	readonly version = 1;
	private readonly payouts: PayoutWallet;
	/**
	 * The splice fundings' proof files this wallet verified (#245), so an
	 * observation's verify and confirm re-check only what the chain can
	 * change. In memory only: a restart verifies each file once again. It
	 * reads the best chain through `wallet.chain`, which must be the chain
	 * of `wallet.freighter`, as `createBeignetAdapter` builds them.
	 */
	private readonly spliceFiles = new VerifiedFundingFiles();
	constructor(
		private readonly wallet: AssetLightningWallet,
		private readonly store: lightning.LightningStore,
		private readonly policy: DualFundingPolicy,
		private readonly options: AssetLightningStartOptions,
		declared?: boolean
	) {
		this.payouts = new PayoutWallet(wallet, store, options);
		this.sponsored = declared ?? policy.assetSplicePayments === true;
	}
	/**
	 * The payments opt-in, which the check, the members and the live splice
	 * exits all read: the engine then pays from a wallet coin each HTLC
	 * claim the carrier cannot pay, so an HTLC output keeps dust only. It is
	 * read once, as the host declared it to the engine: a policy changed
	 * later must not relax rounds the engine pays no coin-paid claim for.
	 */
	private readonly sponsored: boolean;
	/**
	 * Judges a round before either side records it: its units by issuance,
	 * its HTLC ids, its host records and each holder's view, as the round's
	 * members read them. Synchronous; a throw refuses it.
	 */
	checkAssetUpdate(round: UpdateRound): void {
		checkWalletUpdate(this.store, round, this.options.onError, this.sponsored);
	}
	signAssetUpdateViews(round: UpdateRound): Promise<Buffer> {
		return signWalletUpdate(
			this.wallet,
			this.store,
			round,
			undefined,
			this.sponsored,
			this.options.onError
		);
	}
	signAssetUpdateHtlcs(
		round: UpdateRound,
		joints: AssetOpenPair<Buffer>,
		signer: UpdateHtlcSigner
	): Promise<Buffer> {
		return signWalletUpdateHtlcs(
			this.wallet,
			this.store,
			round,
			joints,
			signer,
			undefined,
			this.sponsored,
			this.options.onError
		);
	}
	verifyAssetUpdateViews(
		round: UpdateRound,
		joints: AssetOpenPair<Buffer>,
		htlcs: AssetOpenPair<Buffer>
	): Promise<MemberEvidence[]> {
		return verifyWalletUpdate(
			this.store,
			round,
			joints,
			htlcs,
			undefined,
			this.sponsored,
			this.options.onError
		);
	}
	retainAssetUpdateViews(
		round: UpdateRound,
		members: readonly SignedMember[]
	): Promise<void> {
		return retainWalletUpdate(
			this.store,
			round,
			members,
			undefined,
			this.sponsored,
			this.options.onError
		);
	}
	retainAssetUpdatePeerViews(
		round: UpdateRound,
		members: readonly PeerMember[]
	): Promise<void> {
		return retainWalletPeerUpdate(
			this.store,
			round,
			members,
			undefined,
			this.sponsored,
			this.options.onError
		);
	}
	/**
	 * A store restored from a backup with any locator row (#2151 T7a): an
	 * opening's or a conversion era's, so a store restored for a channel
	 * opened plain and converted opens nothing either.
	 */
	private recoveryOnly(): boolean {
		return restoredStore(this.store);
	}

	contribution(
		peer: string,
		initiator: boolean,
		sats: bigint
	): bigint | undefined {
		return this.recoveryOnly()
			? undefined
			: this.policy.contribution(peer, initiator, sats);
	}
	async propose(ctx: IAssetOpenContext): Promise<Buffer> {
		if (this.recoveryOnly())
			refuse(
				BeignetLightningErrorCode.Recovery,
				'A restored payout wallet cannot open a channel'
			);
		return createProposal(this.wallet, this.store, this.policy, ctx);
	}
	signSpliceExits(
		ctx: WalletSpliceContext,
		views: WalletSpliceExitViews
	): Promise<Buffer> {
		return ctx.stateNumber === 0n
			? signWalletSpliceExits(this.wallet, this.store, ctx, views)
			: signLiveSpliceExits(
					this.wallet,
					this.store,
					ctx,
					views,
					this.sponsored
				);
	}
	signSpliceExitHtlcs(
		ctx: WalletSpliceContext,
		views: WalletSpliceExitViews,
		joints: AssetOpenPair<Buffer>,
		signer: UpdateHtlcSigner
	): Promise<Buffer> {
		return signLiveSpliceHtlcs(
			this.wallet,
			this.store,
			ctx,
			views,
			joints,
			signer,
			this.sponsored
		);
	}
	verifySpliceExits(
		ctx: WalletSpliceContext,
		views: WalletSpliceExitViews,
		shares: AssetOpenPair<Buffer>,
		children?: AssetOpenPair<Buffer>
	): Promise<WalletSpliceAuxiliaryExits> {
		return ctx.stateNumber === 0n
			? verifyWalletSpliceExits(this.wallet, this.store, ctx, views, shares)
			: verifyLiveSpliceExits(
					this.store,
					ctx,
					views,
					shares,
					children,
					this.sponsored
				);
	}
	retainSpliceExits(
		ctx: WalletSpliceContext,
		views: WalletSpliceExitViews,
		exact: WalletSpliceExactCommitments
	): Promise<WalletSpliceExitReceipt> {
		return ctx.stateNumber === 0n
			? retainWalletSpliceExits(this.wallet, this.store, ctx, views, exact)
			: retainLiveSpliceExits(this.store, ctx, views, exact, this.sponsored);
	}
	signSpliceFunding(
		ctx: WalletSpliceContext,
		finalDigest: Buffer,
		tx: Transaction,
		indices: readonly number[],
		prevouts: SplicePrevouts
	): Promise<Buffer[][]> {
		return signWalletSpliceFunding(
			this.wallet,
			this.store,
			ctx,
			finalDigest,
			tx,
			indices,
			prevouts
		);
	}
	private requireFundingLifecycle(channelId: string): void {
		if (restoredFundingLocator(this.store, channelId))
			refuse(BeignetLightningErrorCode.Recovery, RESTORED_FUNDING_TEXT);
	}
	async verifySpliceFunding(ctx: WalletSpliceObservation): Promise<void> {
		this.requireFundingLifecycle(ctx.channelId);
		return verifyWalletSpliceFunding(
			this.wallet,
			this.store,
			ctx,
			this.spliceFiles
		);
	}
	async confirmSpliceFunding(ctx: WalletSpliceObservation): Promise<void> {
		this.requireFundingLifecycle(ctx.channelId);
		return confirmWalletSpliceFunding(
			this.wallet,
			this.store,
			ctx,
			this.spliceFiles
		);
	}
	async retractSpliceFunding(ctx: WalletSpliceObservation): Promise<void> {
		this.requireFundingLifecycle(ctx.channelId);
		return retractWalletSpliceFunding(this.wallet, this.store, ctx);
	}
	spliceContribution(source: WalletSpliceContext): bigint {
		const ctx = spliceContext(source);
		checkCurrent(this.store, ctx);
		const local = localSplice(this.store, ctx);
		if (!local) throw Error('Missing approved local splice contribution');
		return BigInt(local.proposal.relativeSatoshis);
	}
	abandonSplice(ctx: WalletSpliceContext): Promise<void> {
		return abandonWalletSplice(this.wallet, this.store, ctx);
	}
	proposeSplice(ctx: WalletSpliceContext): Promise<Buffer> {
		return proposeWalletSplice(
			this.wallet,
			this.store,
			this.policy.selectSplice,
			ctx
		);
	}
	describeSplice(
		ctx: WalletSpliceContext,
		pair: AssetOpenPair<Buffer>,
		bitcoin: WalletSpliceBitcoin
	): ReturnType<typeof describeWalletSplice> {
		return describeWalletSplice(this.wallet, this.store, ctx, pair, bitcoin);
	}
	prepareSplice(
		ctx: WalletSpliceContext,
		pair: AssetOpenPair<Buffer>,
		bitcoin: WalletSpliceBitcoin,
		digest: Buffer
	): Promise<WalletSplicePlan> {
		if (!this.policy.selectSplice)
			throw Error('No private regtest splice policy');
		return prepareWalletSplice(
			this.wallet,
			this.store,
			this.options,
			ctx,
			pair,
			bitcoin,
			digest
		);
	}
	private local(id: string): LocalPlan {
		const local = stored<LocalPlan>(this.store, 'local/' + id);
		if (!local) throw Error('Missing local dual opening proposal');
		return local;
	}
	private async reuse(
		id: string,
		action: () => Promise<Buffer>
	): Promise<Buffer> {
		const previous = stored<string>(this.store, id);
		if (previous !== undefined) return unbytes(previous);
		const result = await action();
		keep(this.store, id, result);
		return result;
	}
	private input(
		ctx: IAssetOpenContext,
		raws: AssetOpenPair<Buffer>,
		digest: Buffer
	): {
		id: string;
		local: LocalPlan;
		pair: AssetOpenPair<Proposal>;
		req: lightning.DualFundingRequest;
	} {
		const id = hex(ctx.attempt),
			local = this.local(id),
			pair = checkedPair(ctx, raws, local);
		if (local.walletGeneration !== ctx.walletGeneration)
			throw Error('Opening profile differs from its original admission');
		const key = normalized(
			scripts().createTaprootFundingScript(
				ctx.open.fundingPubkey,
				ctx.accept.fundingPubkey,
				undefined,
				Buffer.alloc(32)
			).internalKey
		);
		const req = publicRequest(ctx, pair, key, digest);
		const amount = (ctx.isInitiator ? ctx.open : ctx.accept).fundingSatoshis;
		const ownIn = req.inputs
			.filter((i) => i.owner === local.owner)
			.reduce((n, i) => n + i.prevTx.txOut[i.outputIndex].value, 0n);
		const ownChange = req.outputs
			.filter((o) => o.role !== 'funding' && o.owner === local.owner)
			.reduce((n, o) => n + o.value, 0n);
		const fee = ownIn - amount - ownChange;
		if (fee < 0n || fee > BigInt(local.maxFee))
			throw Error('Local opening funding fee differs from the approved budget');
		return { id, local, pair, req };
	}
	async describe(
		ctx: IAssetOpenContext,
		raws: AssetOpenPair<Buffer>
	): Promise<IAssetOpenDescription> {
		const { req } = this.input(ctx, raws, Buffer.alloc(32));
		return {
			inputs: req.inputs
				.map((i) => ({
					serialId: i.serialId,
					txid: proof.txid(i.prevTx),
					vout: i.outputIndex,
					sequence: i.sequence,
					prevTx: proof.encodeTx(i.prevTx)
				}))
				.sort(sortBySerial),
			outputs: req.outputs
				.map((o) => ({
					serialId: o.serialId,
					kind:
						o.role === 'funding' ? ('funding' as const) : ('change' as const),
					valueSats: o.value,
					descriptorHash: descriptorHash(o)
				}))
				.sort(sortBySerial)
		};
	}
	async prepare(
		ctx: IAssetOpenContext,
		raws: AssetOpenPair<Buffer>,
		digest: Buffer
	): Promise<IAssetOpenPlan> {
		const { id, local, pair, req } = this.input(ctx, raws, digest);
		const wallet = this.wallet;
		const p = await lightning.prepareDualFunding(req, {
			context: wallet.freighter.verifierContext(),
			fetchProvenance: this.options.fetchProvenance,
			resolveGroupProof: this.options.groupProofResolver
				? async (k): Promise<proof.File> =>
						proof.decodeFile(await this.options.groupProofResolver!(hex(k)))
				: undefined,
			isAnchorUnspent: wallet.chain.isAnchorUnspent.bind(wallet.chain)
		});
		keep(this.store, 'paired/' + id, pack(pair));
		keep(this.store, 'layout/' + id, p.layoutDigest);
		const sign = (input: lightning.DualFundingSpend): Promise<Buffer> => {
			const r = local.selected.find(
				(coin) =>
					coin.assetId === hex(input.assetId) &&
					coin.scriptKey === hex(input.scriptKey) &&
					coin.anchorOutPoint === point(input.outpoint)
			);
			if (!r?.scriptKeyDescriptor)
				throw Error('No owned signing key at the requested asset outpoint');
			return wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(r.scriptKeyDescriptor),
				sigHash: input.sigHash,
				tapscriptRoot: r.scriptKeyTweak ? unhex(r.scriptKeyTweak) : undefined
			});
		};
		return {
			digest: p.layoutDigest,
			consent: () =>
				this.reuse('consent/' + id, () =>
					wallet.keys.signVirtualTx({
						key: tapgarden.keyFromRecord(local.joint),
						sigHash: p.layoutDigest
					})
				),
			authorize: async (consents): Promise<Buffer> => {
				const inputs = lightning
					.authorizeDualFunding(p, acks(consents))
					.filter((i) => i.owner === local.owner);
				return this.reuse('auth/' + id, async () =>
					pack(await Promise.all(inputs.map(async (i) => hex(await sign(i)))))
				);
			},
			finalize: async (
				consents,
				authorizations
			): Promise<IAssetOpenFunding> => {
				const inputs = lightning.authorizeDualFunding(p, acks(consents)),
					arrays = authorizations.map((a) => unpack<string[]>(a)),
					cursor = [0, 0];
				const witnesses = inputs.map((i) => {
					const side = i.owner === 'initiator' ? 0 : 1;
					return { ...i, signature: unhex(arrays[side][cursor[side]++], 64) };
				});
				if (
					arrays.some(
						(list, i) => !Array.isArray(list) || list.length !== cursor[i]
					)
				)
					throw Error('Unexpected opening input signatures');
				const result = lightning.completeDualFunding(
						p,
						acks(consents),
						witnesses
					),
					fundingProofs = encodeFundingEvidence(
						id,
						result.prove().map((r) => r.provenance)
					);
				const tx = proof.encodeTx(result.transaction),
					out = {
						transaction: bytes(tx),
						fundingIndex: [...req.outputs]
							.sort(sortBySerial)
							.findIndex((output) => output.role === 'funding'),
						minimumDepth: ctx.accept.minimumDepth,
						root: hex(result.fundingRoot),
						proofs: bytes(fundingProofs),
						proofDigest: hex(result.finalDigest)
					} satisfies FinalOpeningFunding;
				keep(this.store, 'final/' + id, pack(out));
				return {
					transaction: tx,
					fundingRoot: result.fundingRoot,
					proofDigest: result.finalDigest,
					fundingProofs
				};
			}
		};
	}
	private final(id: string): FinalOpeningFunding {
		const raw = stored<string>(this.store, 'final/' + id);
		if (!raw) throw Error('Missing complete dual funding proofs');
		return unpack<FinalOpeningFunding>(unbytes(raw));
	}
	private checkedCandidate(
		id: string,
		c: IOpeningCandidate
	): FinalOpeningFunding {
		const local = this.local(id),
			f = this.final(id);
		if (
			local.channelId !== c.channelId ||
			c.isInitiator !== (local.owner === 'initiator') ||
			f.fundingIndex !== c.fundingOutputIndex ||
			f.minimumDepth !== c.minimumDepth ||
			f.transaction !== bytes(unhex(c.fundingTxHex))
		)
			throw Error('Unexpected dual funding candidate');
		return f;
	}

	private exitInfo(ctx: IAssetOpenExitContext): {
		id: string;
		pair: AssetOpenPair<Proposal>;
		local: LocalPlan;
	} {
		const id = hex(ctx.opening.attempt),
			raw = stored<string>(this.store, 'paired/' + id),
			local = this.local(id),
			f = this.checkedCandidate(id, ctx.candidate);
		if (
			!raw ||
			local.walletGeneration !== ctx.opening.walletGeneration ||
			f.proofs !== bytes(ctx.funding.fundingProofs) ||
			f.transaction !== bytes(ctx.funding.transaction) ||
			f.root !== hex(ctx.funding.fundingRoot) ||
			f.proofDigest !== hex(ctx.funding.proofDigest) ||
			ctx.candidate.fundingTxHex !== hex(ctx.funding.transaction)
		)
			throw Error('Exit does not spend the agreed funding transaction');
		return {
			id,
			pair: unpack<AssetOpenPair<Proposal>>(unbytes(raw)),
			local
		};
	}
	async signExits(ctx: IAssetOpenExitContext): Promise<Buffer> {
		const { id, pair, local } = this.exitInfo(ctx);
		return this.reuse('exitshares/' + id, () =>
			signViews(ctx, pair, (sigHash) =>
				this.wallet.keys.signVirtualTx({
					key: tapgarden.keyFromRecord(local.joint),
					sigHash
				})
			)
		);
	}
	async verifyExits(
		ctx: IAssetOpenExitContext,
		sigs: AssetOpenPair<Buffer>
	): Promise<{ local: IAssetOpenExit; remote: IAssetOpenExit }> {
		const { id, pair } = this.exitInfo(ctx);
		const result = verifyViews(ctx, pair, sigs);
		keep(this.store, 'exits/' + id, pack(result));
		keep(this.store, 'channel/' + ctx.candidate.channelId, unhex(id, 32));
		return openingExitEvidence(result);
	}
	async signFunding(
		c: IOpeningCandidate,
		raw: Buffer,
		tx: Transaction,
		indices: readonly number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]> {
		const { id } = fundingFiles(raw),
			local = this.local(id),
			f = this.checkedCandidate(id, c);
		if (
			!stored(this.store, 'exits/' + id) ||
			local.channelId !== c.channelId ||
			f.proofs !== bytes(raw) ||
			c.fundingTxHex !== tx.toHex() ||
			bytes(tx.toBuffer()) !== f.transaction
		)
			throw Error(
				'Missing verified state-zero commitments for these funding inputs'
			);
		const source = Psbt.fromBase64(local.psbt),
			psbt = new Psbt();
		psbt.setVersion(tx.version);
		psbt.setLocktime(tx.locktime);
		for (const k of source.data.globalMap.unknownKeyVals ?? [])
			psbt.addUnknownKeyValToGlobal(k);
		const own: number[] = [];
		if (
			c.inputs.length !== tx.ins.length ||
			prevouts.scripts.length !== tx.ins.length ||
			prevouts.values.length !== tx.ins.length
		)
			throw Error('Missing exact prevouts for funding');
		tx.ins.forEach((input, index) => {
			const prev = Transaction.fromHex(c.inputs[index].prevTxHex),
				out = prev.outs[input.index];
			if (
				!out ||
				!prev.getHash().equals(input.hash) ||
				!prevouts.scripts[index].equals(out.script) ||
				prevouts.values[index] !== BigInt(out.value)
			)
				throw Error('Incorrect Bitcoin funding prevout');
			const i = source.txInputs.findIndex(
				(s) => s.hash.equals(input.hash) && s.index === input.index
			);
			const isOwned = i >= 0;
			if (c.inputs[index].isLocal !== isOwned)
				throw Error('Bitcoin funding ownership changed');
			if (i >= 0) own.push(index);
			psbt.addInput({
				hash: input.hash,
				index: input.index,
				sequence: input.sequence,
				...(i >= 0 ? source.data.inputs[i] : { witnessUtxo: out })
			});
		});
		if (
			own.length !== source.inputCount ||
			indices.length !== own.length ||
			own.some((i, j) => indices[j] !== i)
		)
			throw Error('Requested funding indices do not match local inputs');
		tx.outs.forEach((o) => psbt.addOutput(o));
		return this.wallet.lock('wallet', async () => {
			if (stored(this.store, 'abandoned/' + id))
				throw Error('Dual opening was abandoned');
			const rawWitnesses = await this.reuse(
				'funding-witnesses/' + id,
				async () => {
					if (
						!(await this.wallet.stores.assets.reserveAssets!(
							reservation(id),
							local.selected,
							Date.now()
						))
					)
						throw Error('Local funding assets are no longer available');
					const signed = await this.wallet.anchor.signTransferInputs!(
						psbt.toBase64(),
						own
					);
					return pack(
						own.map((i) => {
							const witness = signed.get(i);
							if (!witness?.length)
								throw Error('Wallet omitted local funding witness');
							return witness.map(hex);
						})
					);
				}
			);
			return unpack<string[][]>(rawWitnesses).map((stack) =>
				stack.map((w) => unhex(w))
			);
		});
	}
	async abandon(ctx: IAssetOpenContext): Promise<void> {
		const id = hex(ctx.attempt);
		await this.wallet.lock('wallet', async () => {
			const local = stored<LocalPlan>(this.store, 'local/' + id);
			if (
				local &&
				(local.peer !== ctx.peer ||
					local.channelId !== hex(ctx.channelId) ||
					local.owner !== (ctx.isInitiator ? 'initiator' : 'acceptor'))
			)
				throw Error('Cannot retire another opening attempt');
			if (stored(this.store, 'funding-witnesses/' + id))
				throw Error('Funding witnesses are already committed');
			save(this.store, 'abandoned/' + id, true);
			await this.wallet.anchor.releaseFunding?.(reservation(id));
			await this.wallet.stores.assets.releaseAssets?.(reservation(id));
		});
	}
	async confirmFunding(c: IOpeningCandidate, raw: Buffer): Promise<void> {
		this.requireFundingLifecycle(c.channelId);
		const { id, files } = fundingFiles(raw),
			local = this.local(id),
			f = this.checkedCandidate(id, c);
		if (
			f.proofs !== bytes(raw) ||
			local.channelId !== c.channelId ||
			f.transaction !== bytes(unhex(c.fundingTxHex)) ||
			c.minimumDepth < 1
		)
			throw Error('Unrecognized funding confirmation');
		await tapgarden.buriedBlock(
			this.wallet.chain,
			proof.decodeTx(unhex(c.fundingTxHex)),
			c.minimumDepth
		);
		await tapgarden.refreshChainInclusion(
			this.wallet.chain,
			{ files },
			c.minimumDepth
		);
		const outputs: { record: tapgarden.OwnedAssetRecord; file: Buffer }[] = [];
		for (const file of files) {
			await proof.verifyFile(file, this.wallet.freighter.verifierContext());
			const p = proof.fileLastProof(file),
				a = p.asset;
			const owned = a.scriptKey.equals(ownedScript(local.changeScript)),
				funding = p.inclusionProof.outputIndex === c.fundingOutputIndex;
			if (!owned && !funding) continue;
			if (
				owned &&
				!p.inclusionProof.internalKey
					.subarray(1)
					.equals(
						tapgarden.keyFromRecord(local.changeAnchor).pubKey.subarray(1)
					)
			)
				throw Error('Asset change anchor is not locally owned');
			const outpoint = proof.proofOutPoint(p);
			const loc = point(outpoint);
			const unspent = await this.wallet.chain.isAnchorUnspent(
				outpoint,
				p.anchorTx.txOut[outpoint.index].pkScript
			);
			outputs.push({
				file: proof.encodeFile(file),
				record: {
					assetId: hex(asset.assetId(a)),
					scriptKey: hex(a.scriptKey),
					anchorOutPoint: loc,
					name: a.genesis.tag,
					type: a.genesis.type,
					amount: a.amount.toString(),
					asset: hex(asset.encodeAsset(a)),
					...(a.groupKey ? { groupKey: hex(a.groupKey.groupPubKey) } : {}),
					watchOnly: !owned,
					spentExternally: !unspent,
					...(owned
						? {
								scriptKeyDescriptor: local.changeScript,
								anchorKeyDescriptor: local.changeAnchor
							}
						: {})
				}
			});
			if (owned) await this.wallet.anchor.protectAnchor?.(loc);
		}
		if (
			!(await this.wallet.stores.commitAssetTransition!({
				inputs: local.selected,
				reservationId: reservation(id),
				outputs
			}))
		)
			throw Error('Funding transition conflicts with wallet records');
		await this.wallet.anchor.releaseFunding?.(reservation(id));
	}
	async retractFunding(c: IOpeningCandidate): Promise<void> {
		this.requireFundingLifecycle(c.channelId);
		// Retracting is the opening's own step in every era: the candidate
		// is the opening's funding, so this reads the opening by name, not
		// the channel's current era.
		const attempt = openingAttempt(storeRows(this.store), c.channelId);
		if (!attempt) throw Error('No admitted dual funding for this channel');
		this.checkedCandidate(attempt, c);
		const hash = Transaction.fromHex(c.fundingTxHex).getId();
		for (const r of await this.wallet.stores.assets.listAssets())
			if (r.anchorOutPoint.startsWith(hash + ':') && !r.spentExternally)
				await this.wallet.stores.assets.putAsset({
					...r,
					spentExternally: true
				});
	}
	/**
	 * The locator of the era a claim on `funding` belongs to (#2151 T5b2),
	 * or with no funding the opening's, which is today's for a payout that
	 * names none, with its conversion flag beside it, both from one read
	 * (#2151 T7a, contract v1.1 section 3.3). On the original device the
	 * locator and the flag are the era's that the claim's funding names
	 * (`originalDualRecoveryLocator` and its `kind`). In restored mode,
	 * read in the same transaction as the pick, they are the backup row
	 * `restoredOwner` picks by the funding and `lineage`'s first edge, the
	 * flag that row's kind, and `restored` names the opening row's funding
	 * the candidate rule binds to. A pick of no row keeps today's text.
	 */
	private recoveryOwner(
		channelId: string,
		funding?: string,
		lineage?: unknown
	): RecoveryOwner & { restored?: { opening?: string } } {
		const pick = this.store.transaction(
			(
				tx
			): (RecoveryOwner & { restored?: { opening?: string } }) | undefined => {
				if (restoredChannel(tx, channelId)) {
					const row = restoredOwner(tx, channelId, funding, lineage);
					return (
						row && {
							owner: row.owner,
							conversion: row.conversion,
							restored: { opening: row.opening }
						}
					);
				}
				let conversion = false;
				const owner = originalDualRecoveryLocator(
					tx,
					channelId,
					funding,
					(kind) => {
						conversion = kind === 'conversion';
					}
				);
				return owner && { owner, conversion };
			}
		);
		if (!pick || pick.owner.walletGeneration !== 5)
			throw Error('Missing an enrolled terminal payout locator');
		return pick;
	}
	/**
	 * The candidate rule of a restored conversion row (#2151 T7a, contract
	 * v1.1 section 3.3 and S4), in place of the original device's, which
	 * reads the conversion's record that no backup carries: the engine names
	 * the channel's opening candidate in every era's claim, so it must name
	 * the row's channel, with `isInitiator` this side's opener role as the
	 * row keeps it, and, on a channel opened with an asset, whose opening row
	 * the backup holds, the opening's funding. A restored claim's text.
	 */
	private restoredCandidate(
		c: IOpeningCandidate,
		owner: DualRecoveryLocator,
		opening: string | undefined
	): void {
		const row = owner as ConversionRecoveryLocator;
		if (
			c.channelId !== row.channelId ||
			c.isInitiator !== row.isOpener ||
			(opening !== undefined &&
				Transaction.fromHex(c.fundingTxHex).getId() +
					':' +
					c.fundingOutputIndex !==
					opening)
		)
			throw Error('Unrecognized recovery opening or payout locator');
	}
	/**
	 * The engine asks this before it publishes any generation 5 claim, and
	 * names no funding. The payout record it answers for does: its lineage
	 * ends at the funding the claim was built for (#2151 T5b2), so the gate
	 * is that era's locator, a conversion era's included, which a channel
	 * opened plain has no opening for. A record with no lineage is the
	 * opening's own, and none at all keeps today's answer and text.
	 */
	outputRecoveryReceipt(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): Buffer | undefined {
		// In restored mode the record's lineage picks the row too: its tail
		// is its claim's funding, its first edge an in-era child's era.
		this.recoveryOwner(
			channelId,
			this.payouts.recordFunding(channelId, parentTxid, outputIndex, payout),
			this.payouts.recordLineage(channelId, parentTxid, outputIndex, payout)
		);
		return this.payouts.outputRecoveryReceipt(
			channelId,
			parentTxid,
			outputIndex,
			payout
		);
	}
	/**
	 * A restore's receipt names its funding as a record does, by its
	 * lineage's tail, read as the restore parses it (which reads only the
	 * channel of a locator) before anything verifies it, and in restored
	 * mode by its lineage's first edge too (#2151 T7a). A receipt that does
	 * not parse takes the opening's locator here, and the restore refuses
	 * it as before.
	 */
	async restoreOutputReceipt(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction,
		receipt: Buffer
	): Promise<void> {
		let lineage: readonly WalletFundingHop[] | undefined;
		try {
			lineage = readPayoutReceipt(
				{ channelId } as DualRecoveryLocator,
				parentTxid,
				outputIndex,
				payout,
				receipt
			).fundingLineage;
		} catch {
			lineage = undefined;
		}
		return this.restoreOutput(
			this.recoveryOwner(channelId, lineageFunding(lineage), lineage),
			parentTxid,
			outputIndex,
			payout,
			receipt
		);
	}
	/**
	 * The import of a confirmed claim's receipt under `owner` (#2151
	 * T5b4b, contract v1.2 section 4). On the original device, for a
	 * conversion era's locator, the descent check takes the conversion
	 * flag, HP's first-edge rule: the lineage's first edge is the era's
	 * record edge into the era's own funding, which the locator names, and
	 * an in-era child's issuance its splice brought in from a wallet coin
	 * has no history at that funding to answer for it. The flag comes from
	 * the locator's own read (`recoveryOwner`), so it never names another
	 * era than the locator: on a restored device a conversion row's kind
	 * (#2151 T7a), and never an opening row's.
	 */
	private restoreOutput(
		{ owner, conversion }: RecoveryOwner,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction,
		receipt: Buffer
	): Promise<void> {
		return this.payouts.restoreOutputReceipt(
			owner,
			parentTxid,
			outputIndex,
			payout,
			receipt,
			conversion
		);
	}
	/**
	 * An HTLC claim's era is its commitment's funding, `virtualPayout`'s,
	 * which the claim holds equal to the commitment's input. A conversion
	 * era's HTLCs come with its rounds (#2151 T5b3): its locator names the
	 * era's own funding as `openingOutpoint`, which the engine's candidate,
	 * the channel's opening, never is, so the HTLC payout's check of the
	 * candidate against the locator is skipped for that era alone, and the
	 * era's own candidate rule takes its place: the opening's candidate
	 * where this device holds one, the channel and this side's opener role
	 * on either shape. An opening's claim keeps that check. In restored mode
	 * (#2151 T7a) no era is read: the backup's row picked by the claim's
	 * funding and lineage is the owner, and a conversion row's candidate
	 * rule is the row's own, its flag the row's kind.
	 */
	async recoverHtlc(ctx: IAssetOpeningHtlcPayout): Promise<Transaction | null> {
		const scope = ctx.virtualPayout;
		const { owner, conversion, restored } = this.recoveryOwner(
			ctx.candidate.channelId,
			scope && scope.fundingTxid + ':' + scope.fundingOutputIndex,
			ctx.fundingLineage
		);
		const era =
			scope && !restored
				? claimEra(
						storeRows(this.store),
						storeKeys(this.store),
						ctx.candidate.channelId,
						scope.fundingTxid + ':' + scope.fundingOutputIndex
					)
				: undefined;
		if (era?.kind === 'conversion')
			this.conversionCandidate(ctx.candidate, era);
		if (restored && conversion)
			this.restoredCandidate(ctx.candidate, owner, restored.opening);
		// The pair's flag: on the original device it is the era's kind over
		// the same funding, which `era` read again for its candidate rule.
		return this.payouts.recoverHtlc(ctx, owner, conversion);
	}
	/**
	 * The engine's coin for an HTLC claim is gone: the outpoint's kept payout
	 * retires, and the next claim names new coins. No locator check: a channel
	 * without one kept no payout, so this changes nothing there.
	 */
	async retireHtlcPayout(
		channelId: string,
		parentTxid: string,
		outputIndex: number
	): Promise<void> {
		return this.payouts.retireHtlcPayout(channelId, parentTxid, outputIndex);
	}

	/**
	 * A conversion era's owner of its claims (#2151 T5b2): this side's
	 * payout from the conversion's plan, generation 5, its peer's payout key
	 * by the channel opener's order, as the era gives the pair, and the
	 * conversion's attempt. `missing` is the branch's text for an era whose
	 * plan or pair does not read.
	 */
	private conversionOwner(
		ctx: IAssetOpeningPayout,
		era: ConversionEra,
		missing: string
	): PayoutOwner {
		const local = era.local(),
			pair = era.participants();
		if (!local || !pair) throw Error(missing);
		if (ctx.walletGeneration !== 5)
			throw Error('Payout profile differs from the admitted channel');
		return {
			channelId: local.channelId,
			payout: local.payout,
			walletGeneration: 5,
			proposal: { attempt: era.attempt },
			peerPayoutKey: pair[local.owner === 'initiator' ? 1 : 0].payoutKey
		};
	}
	/**
	 * The engine names the channel's opening candidate in every era's claim
	 * (#2151 T5b2): it is checked against the opening when this device has
	 * one, never against the conversion's attempt, whose rows are not an
	 * opening's, and on either shape it must name the conversion's channel
	 * and this side's role as the channel's opener.
	 */
	private conversionCandidate(c: IOpeningCandidate, era: ConversionEra): void {
		const opening = openingAttempt(storeRows(this.store), c.channelId);
		if (opening !== undefined) this.checkedCandidate(opening, c);
		if (c.channelId !== era.channelId || c.isInitiator !== era.isOpener)
			throw Error('Unexpected dual funding candidate');
	}
	/**
	 * (ii) A commitment on a conversion era's funding (#2151 T5b2, contract
	 * v1.2 section 2, row 11), with the era's owner and candidate rule:
	 * - above the seed (#2151 T5b3, contract v1.2 section 6): a round's, read
	 *   as era 0's update branch reads one (`roundPayout`), the secured
	 *   receipt for holder local, and for holder remote the secured receipt
	 *   or else the peer's copy kept before this device signed it, which the
	 *   peer can publish first. Every payment a round makes is claimable;
	 * - at the seed: the update branch's checks over the conversion's
	 *   `exits` receipt, whose candidate is the seed's one member. State N
	 *   and the receipt's commitment name one commitment, so the round
	 *   digest the engine names is not read. The depth is the binding's,
	 *   which the receipt's candidate carries;
	 * - below the seed, or a state that does not read: no commitment of the
	 *   era, refused before any receipt is read.
	 */
	private recoverSeed(
		ctx: IAssetOpeningPayout,
		era: ConversionEra
	): Promise<Transaction | null> {
		const { stateNumber, fundingTxid, fundingOutputIndex } = ctx.update!;
		const owner = this.conversionOwner(
			ctx,
			era,
			'Missing original update payout device'
		);
		this.conversionCandidate(ctx.candidate, era);
		const height = /^(0|[1-9][0-9]*)$/.test(stateNumber)
			? BigInt(stateNumber)
			: undefined;
		if (height === undefined || height < era.seed.stateNumber)
			throw Error('Missing updated holder recovery evidence');
		if (height > era.seed.stateNumber)
			return this.roundPayout(
				ctx,
				owner,
				era.channelId,
				fundingTxid + ':' + fundingOutputIndex
			);
		const exits = era.receipt();
		if (!exits || stateNumber !== String(era.seed.stateNumber))
			throw Error('Missing updated holder recovery evidence');
		const b = exits.candidate,
			mine = ctx.holder === 'local';
		// The funding, this holder's proofs and commitment, and the funding
		// proofs, which the conversion's receipt keeps in hex, never in the
		// update receipt's base64.
		if (
			b.fundingTxid !== fundingTxid ||
			b.outputIndex !== fundingOutputIndex ||
			!ctx.exitProofs.equals(unhex(mine ? b.localProofs : b.remoteProofs)) ||
			!ctx.fundingProofs.equals(unhex(b.fundingProofs)) ||
			ctx.parent.getId() !==
				Transaction.fromHex(
					mine ? b.localCommitment : b.remoteCommitment
				).getId()
		)
			throw Error('Observed updated payout differs from the retained holder');
		const c = tapchannelmsg.decodeCommitment(ctx.exitProofs),
			payouts = mine || ctx.revocation ? c.localAssets : c.remoteAssets;
		if (
			!payouts.length ||
			payouts.some(
				(p) => p.proof.inclusionProof.outputIndex !== ctx.outputIndex
			)
		)
			throw Error('Updated output has no matching local payout');
		return this.payouts.recover(ctx, owner, {
			fundingTxid,
			fundingOutputIndex,
			minimumDepth: b.minimumDepth,
			proofAttempt: fundingFiles(ctx.fundingProofs).id
		});
	}
	/**
	 * A splice branch's claim on a conversion era (#2151 T5b2, contract v1.2
	 * section 2, row 12; #2151 T5b4a, contract v1.2 section 3), with the
	 * era's owner and candidate rule, which stay before the dispatch: a
	 * child's claim whose engine candidate names the other opener role, or
	 * another opening, is refused there whatever its digest. The digest is
	 * dispatched before any receipt is read:
	 * - (a) the conversion's own digest, (i): a commitment on the
	 *   conversion's candidate before its lock, or never adopted, checked
	 *   over the conversion's `exits` receipt and its `binding` depth, never
	 *   SX's splice loaders, at the conversion's own state. Only the
	 *   candidate generation is a conversion's (its parent is the plain
	 *   branch, or the asset era's own);
	 * - (b) (iii), an in-era child at its splice's own state: a receipt of
	 *   the channel that reads, whose candidate is the claimed funding, which
	 *   is not the era's record funding. By the claim era's walk that is the
	 *   receipt the walk started from. Its candidate branch is matched as an
	 *   era 0 splice's is, with SX's depth, and no conversion `exits` part is
	 *   read;
	 * - (c) anything else, the era's record funding included: refused with
	 *   the match's text, no SX loader called, so a digest that names no
	 *   receipt keeps the text it always had.
	 */
	private recoverCandidate(
		ctx: IAssetOpeningPayout,
		era: ConversionEra
	): Promise<Transaction | null> {
		const {
			generation,
			finalDigest,
			stateNumber,
			fundingTxid,
			fundingOutputIndex
		} = ctx.splice!;
		this.conversionCandidate(ctx.candidate, era);
		const owner = this.conversionOwner(
			ctx,
			era,
			'Missing original splice payout owner'
		);
		const local = ctx.holder === 'local';
		const differs = (): never => {
			throw Error(
				'Observed splice payout differs from its retained funding and holder proofs'
			);
		};
		// The match of a retained candidate branch at its receipt's state, as
		// era 0's splice branch runs it: the funding, the owned output index
		// unless a revocation, this holder's proofs and commitment, and the
		// funding proofs in the receipt's own encoding (hex).
		const matches = (b: SpliceBranch, state: string): boolean =>
			generation === 'candidate' &&
			stateNumber === state &&
			b.fundingTxid === fundingTxid &&
			b.outputIndex === fundingOutputIndex &&
			(!!ctx.revocation ||
				(local ? b.localRecovery : b.remoteRecovery).ownedOutputIndex ===
					ctx.outputIndex) &&
			(local ? b.localProofs : b.remoteProofs) === hex(ctx.exitProofs) &&
			Transaction.fromHex(
				local ? b.localCommitment : b.remoteCommitment
			).getId() === ctx.parent.getId() &&
			b.fundingProofs === hex(ctx.fundingProofs);
		// (a) The conversion's own digest.
		if (finalDigest === era.finalDigest) {
			const exits = era.receipt(),
				depth = era.depth();
			if (!exits || depth === undefined)
				throw Error('No retained splice commitments');
			if (!matches(exits.candidate, exits.stateNumber)) return differs();
			return this.payouts.recover(ctx, owner, {
				fundingTxid,
				fundingOutputIndex,
				minimumDepth: depth,
				proofAttempt: fundingFiles(ctx.fundingProofs).id
			});
		}
		// (b) The walk's roots are the eras' own fundings, so the record
		// funding is never a child's: tested against it, never against the
		// era's live funding, which an adopted child is. Only the digest's
		// pointer and receipt are read, never an SX loader, until it matches.
		const funding = fundingTxid + ':' + fundingOutputIndex;
		const child =
			funding === era.funding()?.outpoint
				? undefined
				: eraChildReceipt(
						storeRows(this.store),
						storeKeys(this.store),
						era.channelId,
						finalDigest,
						funding
					);
		// (c), and a child below the era's seed, which no splice of the era
		// makes: the walk rules it out, and one comparison keeps it out.
		if (
			!child ||
			!/^(0|[1-9][0-9]*)$/.test(child.stateNumber) ||
			BigInt(child.stateNumber) < era.seed.stateNumber ||
			!matches(child.candidate, child.stateNumber)
		)
			return differs();
		return this.payouts.recover(ctx, owner, {
			fundingTxid,
			fundingOutputIndex,
			minimumDepth: loadWalletSpliceDepth(
				this.store,
				era.channelId,
				finalDigest,
				'candidate'
			),
			proofAttempt: fundingFiles(ctx.fundingProofs).id
		});
	}

	/**
	 * A commitment of a round over `fundingPoint`: era 0's update branch,
	 * and a conversion era's above its seed (#2151 T5b3), with the era's
	 * owner. The peer can publish its commitment once it has our signature,
	 * before this device secures the round, so holder remote's side may come
	 * from the pending copy. The receipt names this holder's proofs and
	 * commitment, and the funding's proofs in base64 and depth as the
	 * round's funding kept them.
	 */
	private roundPayout(
		ctx: IAssetOpeningPayout,
		owner: PayoutOwner,
		channelId: string,
		fundingPoint: string
	): Promise<Transaction | null> {
		const { roundDigest, stateNumber, fundingTxid, fundingOutputIndex } =
			ctx.update!;
		const mine = ctx.holder === 'local';
		// The peer can publish its commitment once it has our signature, before
		// this device secures the round, so its side may come from the pending copy.
		const m = mine
			? loadWalletUpdateReceipt(
					this.store,
					channelId,
					roundDigest,
					stateNumber,
					fundingPoint
				)
			: undefined;
		const peer = mine
			? undefined
			: loadWalletPeerUpdateReceipt(
					this.store,
					channelId,
					roundDigest,
					stateNumber,
					fundingPoint
				);
		const exitProofs = m ? m.localProofs : peer!.remoteProofs,
			commitment = m ? m.localCommitment : peer!.remoteCommitment,
			receipt = m ?? peer!;
		if (
			!ctx.exitProofs.equals(unhex(exitProofs)) ||
			!ctx.fundingProofs.equals(unbytes(receipt.fundingProofs)) ||
			ctx.parent.getId() !== Transaction.fromHex(commitment).getId()
		)
			throw Error('Observed updated payout differs from the retained holder');
		const c = tapchannelmsg.decodeCommitment(ctx.exitProofs),
			payouts = mine || ctx.revocation ? c.localAssets : c.remoteAssets;
		if (
			!payouts.length ||
			payouts.some(
				(p) =>
					p.proof.inclusionProof.outputIndex !== ctx.outputIndex ||
					(owner.walletGeneration !== 5 &&
						!p.proof.asset.scriptKey.equals(ownedScript(owner.payout)))
			)
		)
			throw Error('Updated output has no matching local payout');
		return this.payouts.recover(ctx, owner, {
			fundingTxid,
			fundingOutputIndex,
			minimumDepth: receipt.minimumDepth,
			proofAttempt: fundingFiles(ctx.fundingProofs).id
		});
	}

	recoverOutput(ctx: IAssetOpeningPayout): Promise<Transaction | null> {
		// Restored mode (#2151 T7a, contract v1.1 section 3.3): the backup's
		// row the claim's funding and lineage pick, in one transaction with
		// the mode's own read. The claim's funding is its member's, else at
		// state 0 its candidate's; one that does not parse picks by the
		// lineage only, and the payout wallet refuses it as before.
		const member = ctx.update ?? ctx.splice;
		const restored = this.store.transaction((tx) => {
			const channelId = ctx.candidate.channelId;
			if (!restoredChannel(tx, channelId)) return undefined;
			let funding: string | undefined;
			try {
				funding = member
					? member.fundingTxid + ':' + member.fundingOutputIndex
					: Transaction.fromHex(ctx.candidate.fundingTxHex).getId() +
						':' +
						ctx.candidate.fundingOutputIndex;
			} catch {
				funding = undefined;
			}
			return {
				funding,
				pick: restoredOwner(tx, channelId, funding, ctx.fundingLineage)
			};
		});
		if (restored?.pick) {
			const { owner, conversion, opening } = restored.pick;
			if (conversion) {
				// The original device's lineage refusal (S3): a conversion era's
				// claim names a lineage that ends at its own funding, so the
				// stored record's tail is the claim's, and the receipt gate's pick
				// of that record is the claim's row.
				let tail: string | undefined;
				try {
					tail = lineageFunding(ctx.fundingLineage);
				} catch {
					tail = '';
				}
				if (tail === undefined || tail !== restored.funding)
					throw Error('Invalid virtual payout authorization or funding scope');
				this.restoredCandidate(ctx.candidate, owner, opening);
			}
			return this.payouts.recoverConfirmed(ctx, owner, conversion);
		}
		// No row of a restored channel answers: the original device's path,
		// which on a restored store, holding no record of an opening or a
		// conversion to claim from, keeps today's texts ("Missing original
		// update payout device", "Missing original splice payout owner").
		const payoutOwner = (id: string) => {
			const owner = this.local(id);
			if ((owner.walletGeneration === 5) !== (ctx.walletGeneration === 5))
				throw Error('Payout profile differs from the admitted channel');
			if (owner.walletGeneration !== 5) return owner;
			const pair = unpack<AssetOpenPair<Proposal>>(
				unbytes(stored<string>(this.store, 'paired/' + id)!)
			);
			return {
				...owner,
				peerPayoutKey: pair[owner.owner === 'initiator' ? 1 : 0].payoutKey
			};
		};
		// The payout record's lineage tail names the era its receipt gate
		// reads (#2151 T5b2), so a claim whose lineage ends anywhere but at
		// the funding it claims is refused, and on a conversion era, whose
		// lineage starts at the conversion's parent, one with none. It sits
		// after the restored branch, which claims by the backup's locator,
		// and after the era is found, so a funding that names no era keeps
		// its own text.
		const lineageEnds = (era: AssetEra['kind'], funding: string): void => {
			if (ctx.walletGeneration !== 5) return;
			let tail: string | undefined;
			try {
				tail = lineageFunding(ctx.fundingLineage);
			} catch {
				tail = '';
			}
			if (tail === undefined ? era === 'conversion' : tail !== funding)
				throw Error('Invalid virtual payout authorization or funding scope');
		};
		if (ctx.update) {
			if (ctx.splice || (ctx.holder !== 'local' && ctx.holder !== 'remote'))
				throw Error('Ambiguous updated payout holder');
			const { fundingTxid, fundingOutputIndex } = ctx.update;
			const fundingPoint = fundingTxid + ':' + fundingOutputIndex;
			// The era of the claimed commitment's funding, which a later era
			// need not share: the opening, or a conversion's, at its seed or
			// above it.
			const channelId = ctx.candidate.channelId,
				era = claimEra(
					storeRows(this.store),
					storeKeys(this.store),
					channelId,
					fundingPoint
				);
			if (!era) throw Error('Missing original update payout device');
			lineageEnds(era.kind, fundingPoint);
			if (era.kind === 'conversion') return this.recoverSeed(ctx, era);
			const id = era.attempt,
				owner = payoutOwner(id);
			this.checkedCandidate(id, ctx.candidate);
			if (owner.walletGeneration !== 4 && owner.walletGeneration !== 5)
				throw Error('Updated payout requires the enrolled original wallet');
			return this.roundPayout(ctx, owner, channelId, fundingPoint);
		}
		if (ctx.splice) {
			const {
				generation,
				finalDigest,
				stateNumber,
				fundingTxid,
				fundingOutputIndex
			} = ctx.splice;
			if (
				(generation !== 'parent' && generation !== 'candidate') ||
				(ctx.holder !== 'local' && ctx.holder !== 'remote')
			)
				throw Error('Invalid retained splice payout selection');
			const channelId = ctx.candidate.channelId;
			const fundingPoint = fundingTxid + ':' + fundingOutputIndex;
			// As above: the claimed commitment's era, the opening's for an era
			// 0 splice's candidate or parent, a conversion's for its candidate
			// before the lock or never adopted, and for its own splice children
			// (#2151 T5b4a), which the claim era walks back to that era.
			const era = claimEra(
				storeRows(this.store),
				storeKeys(this.store),
				channelId,
				fundingPoint
			);
			if (!era) throw Error('Missing original splice payout owner');
			lineageEnds(era.kind, fundingPoint);
			if (era.kind === 'conversion') return this.recoverCandidate(ctx, era);
			const openingId = era.attempt;
			this.checkedCandidate(openingId, ctx.candidate);
			const owner = payoutOwner(openingId);
			if (owner.walletGeneration !== 4 && owner.walletGeneration !== 5)
				throw Error('Splice payout requires its enrolled wallet');
			const receipt = loadWalletSpliceExits(this.store, channelId, finalDigest);
			const b = receipt[generation];
			const local = ctx.holder === 'local';
			if (
				receipt.stateNumber !== stateNumber ||
				b.fundingTxid !== fundingTxid ||
				b.outputIndex !== fundingOutputIndex ||
				(!ctx.revocation &&
					(local ? b.localRecovery : b.remoteRecovery).ownedOutputIndex !==
						ctx.outputIndex) ||
				(local ? b.localProofs : b.remoteProofs) !== hex(ctx.exitProofs) ||
				Transaction.fromHex(
					local ? b.localCommitment : b.remoteCommitment
				).getId() !== ctx.parent.getId() ||
				b.fundingProofs !== hex(ctx.fundingProofs)
			)
				throw Error(
					'Observed splice payout differs from its retained funding and holder proofs'
				);
			return this.payouts.recover(ctx, owner, {
				fundingTxid,
				fundingOutputIndex,
				minimumDepth: loadWalletSpliceDepth(
					this.store,
					channelId,
					finalDigest,
					generation
				),
				proofAttempt: fundingFiles(ctx.fundingProofs).id
			});
		}
		const { id } = fundingFiles(ctx.fundingProofs);
		const f = this.final(id),
			exits = stored<string>(this.store, 'exits/' + id);
		if (
			!exits ||
			f.proofs !== bytes(ctx.fundingProofs) ||
			unpack<{ local: IAssetOpenExit; remote: IAssetOpenExit }>(unbytes(exits))[
				ctx.holder
			].proofs !== hex(ctx.exitProofs)
		)
			throw Error('Unexpected payout commitment');
		// The opening's own commitment at state 0 spends the opening's
		// funding, with no lineage: one that ends elsewhere is refused as
		// above, so every record a claim writes ends at its funding.
		lineageEnds(
			'opening',
			Transaction.fromHex(ctx.candidate.fundingTxHex).getId() +
				':' +
				ctx.candidate.fundingOutputIndex
		);
		return this.payouts.recover(ctx, payoutOwner(id));
	}
	close(): void {
		this.payouts.close();
	}
}
