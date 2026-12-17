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
	type IAssetOpeningHtlcPayout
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
import { claimEra, openingAttempt, storeRows } from './lightning-asset-era';
import { createProposal } from './lightning-dual-proposal';
import {
	openingExitEvidence,
	signViews,
	verifyViews
} from './lightning-dual-exits';
import { PayoutWallet } from './lightning-dual-payout';
import {
	dualRecoveryPrefix,
	originalDualRecoveryLocator,
	type DualRecoveryLocator,
	readDualRecoveryLocator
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
			this.sponsored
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
			this.sponsored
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
			this.sponsored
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
			this.sponsored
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
			this.sponsored
		);
	}
	private recoveryOnly(): boolean {
		return this.store.transaction(
			(tx) =>
				tx.get('tap/channel/v1/restored') !== undefined &&
				tx.keys(dualRecoveryPrefix).length !== 0
		);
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
		const restored = this.store.transaction(
			(tx) =>
				tx.get('tap/channel/v1/restored') !== undefined &&
				tx.get(dualRecoveryPrefix + channelId) !== undefined
		);
		if (restored)
			refuse(
				BeignetLightningErrorCode.Recovery,
				'A restored payout locator cannot confirm or adopt channel funding'
			);
	}
	async verifySpliceFunding(ctx: WalletSpliceObservation): Promise<void> {
		this.requireFundingLifecycle(ctx.channelId);
		return verifyWalletSpliceFunding(this.wallet, this.store, ctx);
	}
	async confirmSpliceFunding(ctx: WalletSpliceObservation): Promise<void> {
		this.requireFundingLifecycle(ctx.channelId);
		return confirmWalletSpliceFunding(this.wallet, this.store, ctx);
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
	private recoveryOwner(channelId: string): DualRecoveryLocator {
		const owner = this.store.transaction((tx) => {
			const restored =
				tx.get('tap/channel/v1/restored') !== undefined &&
				tx.get(dualRecoveryPrefix + channelId);
			return restored
				? readDualRecoveryLocator(channelId, restored)
				: originalDualRecoveryLocator(tx, channelId);
		});
		if (!owner || owner.walletGeneration !== 5)
			throw Error('Missing an enrolled terminal payout locator');
		return owner;
	}
	outputRecoveryReceipt(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): Buffer | undefined {
		this.recoveryOwner(channelId);
		return this.payouts.outputRecoveryReceipt(
			channelId,
			parentTxid,
			outputIndex,
			payout
		);
	}
	async restoreOutputReceipt(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction,
		receipt: Buffer
	): Promise<void> {
		return this.payouts.restoreOutputReceipt(
			this.recoveryOwner(channelId),
			parentTxid,
			outputIndex,
			payout,
			receipt
		);
	}
	async recoverHtlc(ctx: IAssetOpeningHtlcPayout): Promise<Transaction | null> {
		const owner = this.recoveryOwner(ctx.candidate.channelId);
		return this.payouts.recoverHtlc(ctx, owner);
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

	recoverOutput(ctx: IAssetOpeningPayout): Promise<Transaction | null> {
		const restored = this.store.transaction((tx) =>
			tx.get('tap/channel/v1/restored') === undefined
				? undefined
				: tx.get(dualRecoveryPrefix + ctx.candidate.channelId)
		);
		if (restored !== undefined)
			return this.payouts.recoverConfirmed(
				ctx,
				readDualRecoveryLocator(ctx.candidate.channelId, restored)
			);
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
		if (ctx.update) {
			if (ctx.splice || (ctx.holder !== 'local' && ctx.holder !== 'remote'))
				throw Error('Ambiguous updated payout holder');
			const { roundDigest, stateNumber, fundingTxid, fundingOutputIndex } =
				ctx.update;
			// The era of the claimed commitment, which a later era need not
			// share; here both are the opening.
			const channelId = ctx.candidate.channelId,
				era = claimEra(storeRows(this.store), channelId);
			if (!era) throw Error('Missing original update payout device');
			const id = era.attempt,
				owner = payoutOwner(id);
			this.checkedCandidate(id, ctx.candidate);
			if (owner.walletGeneration !== 4 && owner.walletGeneration !== 5)
				throw Error('Updated payout requires the enrolled original wallet');
			const mine = ctx.holder === 'local';
			const fundingPoint = fundingTxid + ':' + fundingOutputIndex;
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
			// As above: the claimed commitment's era.
			const era = claimEra(storeRows(this.store), channelId);
			if (!era) throw Error('Missing original splice payout owner');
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
		return this.payouts.recover(ctx, payoutOwner(id));
	}
	close(): void {
		this.payouts.close();
	}
}
