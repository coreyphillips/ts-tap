import { Transaction } from 'bitcoinjs-lib';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden
} from 'ts-tap';
import {
	fundingFiles,
	ownedScript,
	payoutValue,
	point,
	unhex,
	type LocalPlan
} from './lightning-dual-funding-data';
import {
	payoutReceiptBytes,
	payoutReceiptKey,
	readPayoutReceipt,
	verifyPayoutReceipt
} from './lightning-dual-payout-receipt';
import {
	confirmedPayoutHistories,
	lineageFunding
} from './lightning-dual-payout-history';
import { delayedAssetPayout } from './lightning-dual-revocation';
import type { DualRecoveryLocator } from './lightning-dual-backup';
import { recoverHtlcPayout } from './lightning-dual-htlc-payout';
import { copyUpdateData } from './lightning-dual-update';
import type {
	IAssetOpeningPayout,
	IAssetOpeningHtlcPayout,
	WalletFundingHop
} from './lightning-engine';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from './lightning-service';

export interface WalletPayoutFunding {
	fundingTxid: string;
	fundingOutputIndex: number;
	minimumDepth: number;
	proofAttempt: string;
}
export type PayoutOwner = Pick<
	LocalPlan,
	'channelId' | 'payout' | 'walletGeneration'
> & {
	proposal?: Pick<LocalPlan['proposal'], 'attempt'>;
	peerPayoutKey?: string;
};

export interface PendingPayout {
	fundingLineage?: readonly WalletFundingHop[];
	transaction: string;
	files: string[];
	script: tapgarden.KeyRecord;
	anchor: tapgarden.KeyRecord;
	confirmed?: { height: number; header: string };
}
const prefix = 'dual-opening/payout/';
const keyFor = (ctx: IAssetOpeningPayout): string =>
	prefix +
	ctx.candidate.channelId +
	'/' +
	ctx.parent.getId() +
	(ctx.walletGeneration === 5 ? '/' + ctx.outputIndex : '');
const decode = (raw: string): PendingPayout => JSON.parse(raw) as PendingPayout;
const delayLimit = 65535;
const settled = (): void => undefined;

/**
 * Where a payout's record is. The current payout of an HTLC outpoint is at
 * the base key, as every payout was before the engine could retire one, so
 * an unsponsored claim writes the row it always did. A payout of two inputs
 * or more that is not there is a retired one, under its txid; its row is
 * preferred, so a retired payout confirming while nothing is kept never
 * gets a second row. A one-input payout is at the base key always: another
 * one-input payout of the outpoint still reads as a conflict.
 */
const recordKey = (
	tx: lightning.LightningStoreTransaction,
	base: string,
	payout: Transaction
): string => {
	if (payout.ins.length < 2) return base;
	const retired = base + '/' + payout.getId();
	if (tx.get(retired) !== undefined) return retired;
	const kept = tx.get(base);
	return kept === undefined ||
		Transaction.fromHex(decode(kept).transaction).getId() === payout.getId()
		? base
		: retired;
};

/**
 * Whether `payout` is the recorded payout with other wallet signatures: the
 * same txid and HTLC input witness. The record holds the staged form until
 * its first receipt, and the engine has the wallet sign again if its own
 * write of a receipt failed, so the last signed form is the one it keeps.
 */
const resigned = (held: PendingPayout, payout: Transaction): boolean => {
	if (payout.ins.length < 2) return false;
	const staged = Transaction.fromHex(held.transaction);
	const [ours, theirs] = [staged.ins[0].witness, payout.ins[0].witness];
	return (
		staged.getId() === payout.getId() &&
		ours.length === theirs.length &&
		ours.every((item, n): boolean => item.equals(theirs[n]))
	);
};

/**
 * The record of `payout`: its bytes, and the anchor of each proof's last
 * transfer. The engine retains and later imports the payout with every
 * witness and compares bytes, so the record must name the same ones.
 */
const signedRecord = (
	held: PendingPayout,
	payout: Transaction
): PendingPayout => {
	const anchorTx = proof.decodeTx(payout.toBuffer());
	return {
		...held,
		transaction: payout.toHex(),
		files: held.files.map((raw): string => {
			const file = proof.decodeFile(Buffer.from(raw, 'base64'));
			proof.replaceLastProof(file, { ...proof.fileLastProof(file), anchorTx });
			return proof.encodeFile(file).toString('base64');
		})
	};
};

export class PayoutWallet {
	private timer?: ReturnType<typeof setInterval>;
	private running = false;
	private closed = false;
	private readonly confirmations = new Map<string, Promise<void>>();
	private readonly signing = new Map<string, Promise<Transaction | null>>();
	constructor(
		private readonly wallet: AssetLightningWallet,
		private readonly store: lightning.LightningStore,
		private readonly options: AssetLightningStartOptions
	) {
		this.timer = setInterval(() => {
			void this.check();
		}, 3000);
		this.timer.unref?.();
		void this.check();
	}
	close(): void {
		this.closed = true;
		clearInterval(this.timer);
	}

	/**
	 * `conversion` (#2151 T5b3): the claim is on a conversion era's funding,
	 * whose locator names that funding, not the channel's opening, so the
	 * HTLC payout skips its check of the engine's candidate against the
	 * locator; the funding wallet has checked the candidate by the era.
	 */
	async recoverHtlc(
		source: IAssetOpeningHtlcPayout,
		owner: DualRecoveryLocator,
		conversion = false
	): Promise<Transaction | null> {
		if (this.closed) throw Error('Asset payout wallet stopped');
		const ctx = copyUpdateData(source);
		const key =
			'htlc/' +
			owner.channelId +
			'/' +
			ctx.parent.getId() +
			'/' +
			ctx.outputIndex;
		const run = (): Promise<Transaction> =>
			recoverHtlcPayout(
				this.wallet,
				this.store,
				ctx,
				owner,
				() => !this.closed,
				conversion
			);
		// The on-chain outpoint can earn one durable payout. Each caller still validates
		// its own evidence and retries after an earlier failed attempt.
		const active = this.signing.get(key);
		const task = active ? active.then(run, run) : run();
		this.signing.set(key, task);
		try {
			return await task;
		} finally {
			if (this.signing.get(key) === task) this.signing.delete(key);
		}
	}

	/**
	 * The funding the record `outputRecoveryReceipt` answers for was built
	 * for (#2151 T5b2), read before its receipt gate, at the key that
	 * member reads: its lineage's tail, or undefined with no record, no
	 * lineage, or a payout or record that member itself refuses after the
	 * gate. Undefined is the opening's funding, so such a member keeps its
	 * answer and its text. A storage error is thrown.
	 */
	recordFunding(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): string | undefined {
		const lineage = this.recordLineage(
			channelId,
			parentTxid,
			outputIndex,
			payout
		);
		try {
			return lineageFunding(lineage);
		} catch {
			return undefined;
		}
	}
	/**
	 * That record's lineage as it is kept (#2151 T7a), whose first edge a
	 * restored gate picks an in-era child's row by: undefined as for
	 * `recordFunding`, and never checked here, so a reader takes an edge
	 * only from an array. A storage error is thrown.
	 */
	recordLineage(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): readonly WalletFundingHop[] | undefined {
		let base: string;
		try {
			base = payoutReceiptKey(channelId, parentTxid, outputIndex, payout);
		} catch {
			return undefined;
		}
		const raw = this.store.transaction((tx) =>
			tx.get(recordKey(tx, base, payout))
		);
		if (raw === undefined) return undefined;
		try {
			return decode(raw).fundingLineage;
		} catch {
			return undefined;
		}
	}

	outputRecoveryReceipt(
		channelId: string,
		parentTxid: string,
		outputIndex: number,
		payout: Transaction
	): Buffer | undefined {
		const base = payoutReceiptKey(channelId, parentTxid, outputIndex, payout);
		return this.store.transaction((tx): Buffer | undefined => {
			const key = recordKey(tx, base, payout);
			const raw = tx.get(key);
			if (!raw) return undefined;
			let held = decode(raw);
			if (held.transaction !== payout.toHex()) {
				// A sponsored payout is staged with its coins unsigned and is
				// published only once the engine keeps this answer.
				if (!resigned(held, payout))
					throw Error('Recovery receipt differs from the staged payout');
				held = signedRecord(held, payout);
				tx.put(key, JSON.stringify(held));
			}
			return payoutReceiptBytes(channelId, parentTxid, outputIndex, held);
		});
	}

	async restoreOutputReceipt(
		owner: DualRecoveryLocator,
		parentTxid: string,
		outputIndex: number,
		transaction: Transaction,
		raw: Buffer,
		conversion = false
	): Promise<void> {
		const payout = Transaction.fromBuffer(transaction.toBuffer());
		const base = payoutReceiptKey(
			owner.channelId,
			parentTxid,
			outputIndex,
			payout
		);
		const receipt = Buffer.from(raw);
		const held = readPayoutReceipt(
			owner,
			parentTxid,
			outputIndex,
			payout,
			receipt
		);
		const same = (saved: PendingPayout): boolean =>
			payoutReceiptBytes(
				owner.channelId,
				parentTxid,
				outputIndex,
				saved
			).equals(receipt);
		// A record of this payout with other wallet signatures, or none yet
		// (a store from before its first receipt), is the same claim.
		const conflicts = (saved: PendingPayout): boolean =>
			!same(saved) && !resigned(saved, payout);
		const [key, prior] = this.store.transaction(
			(tx): [string, string | undefined] => {
				const at = recordKey(tx, base, payout);
				return [at, tx.get(at)];
			}
		);
		if (prior) {
			const saved = decode(prior);
			if (conflicts(saved))
				throw Error('Conflicting terminal payout recovery receipt');
			if (saved.confirmed && same(saved)) {
				await this.confirm(key);
				if (
					!this.closed &&
					this.store.transaction((tx) => decode(tx.get(key)!).confirmed)
				)
					return;
			}
		}
		await verifyPayoutReceipt(this.wallet, owner, payout, held, conversion);
		if (this.closed) throw Error('Asset payout wallet stopped');
		// Read again: a payout kept at the base key meanwhile moves this one
		// under its txid, and is no conflict.
		const at = this.store.transaction((tx): string => {
			const k = recordKey(tx, base, payout);
			const old = tx.get(k);
			if (old && conflicts(decode(old)))
				throw Error('Conflicting terminal payout recovery receipt');
			if (!old || !same(decode(old))) tx.put(k, JSON.stringify(held));
			return k;
		});
		await this.confirm(at);
		if (
			!this.store.transaction(
				(tx): PendingPayout['confirmed'] => decode(tx.get(at)!).confirmed
			)
		)
			throw Error(
				'Terminal payout did not finish importing on the accepted chain'
			);
	}

	/**
	 * The engine's coin for an HTLC claim is gone, and its next claim names
	 * new coins: the outpoint's kept payout retires. Its record moves under
	 * its txid rather than going: that payout may still confirm, and its
	 * import needs the record.
	 */
	async retireHtlcPayout(
		channelId: string,
		parentTxid: string,
		outputIndex: number
	): Promise<void> {
		if (this.closed) throw Error('Asset payout wallet stopped');
		if (
			!/^[0-9a-f]{64}$/.test(channelId) ||
			!/^[0-9a-f]{64}$/.test(parentTxid) ||
			!Number.isSafeInteger(outputIndex) ||
			outputIndex < 0 ||
			outputIndex > 0xffffffff
		)
			throw Error('Invalid HTLC payout outpoint');
		const base = prefix + channelId + '/' + parentTxid + '/' + outputIndex;
		const signing = 'htlc/' + channelId + '/' + parentTxid + '/' + outputIndex;
		// A payout still being stored, or a confirmation that read the row and
		// writes it back after its chain reads, would put the old payout at the
		// base key after the move. The move runs in the turn of the last look.
		for (
			let busy = this.signing.get(signing) ?? this.confirmations.get(base);
			busy;
			busy = this.signing.get(signing) ?? this.confirmations.get(base)
		)
			await busy.then(settled, settled);
		if (this.closed) throw Error('Asset payout wallet stopped');
		this.store.transaction((tx): void => {
			const raw = tx.get(base);
			if (raw === undefined) return;
			const retired =
				base + '/' + Transaction.fromHex(decode(raw).transaction).getId();
			const prior = tx.get(retired);
			if (prior !== undefined && prior !== raw)
				throw Error('Conflicting retired HTLC payout');
			tx.put(retired, raw);
			tx.remove(base);
		});
	}

	private async check(): Promise<void> {
		if (this.closed || this.running) return;
		this.running = true;
		try {
			const keys = this.store.transaction((tx) => tx.keys(prefix));
			for (const key of keys) {
				if (this.closed) return;
				try {
					await this.confirm(key);
				} catch (error) {
					if (!this.closed) this.options.onError?.(error);
				}
			}
		} catch (error) {
			if (!this.closed) this.options.onError?.(error);
		} finally {
			this.running = false;
		}
	}
	private async markReceipt(
		p: proof.Proof,
		unavailable: boolean
	): Promise<void> {
		await this.wallet.lock('wallet', async () => {
			const row = await tapgarden.findAsset(
				this.wallet.stores.assets,
				asset.assetId(p.asset).toString('hex'),
				p.asset.scriptKey.toString('hex'),
				point(proof.proofOutPoint(p))
			);
			if (!this.closed && row && !!row.spentExternally !== unavailable)
				await this.wallet.stores.assets.putAsset({
					...row,
					spentExternally: unavailable
				});
		});
	}
	private async confirm(key: string): Promise<void> {
		const active = this.confirmations.get(key);
		if (active) return active;
		const task = this.confirmStored(key);
		this.confirmations.set(key, task);
		try {
			await task;
		} finally {
			this.confirmations.delete(key);
		}
	}
	private async confirmStored(key: string): Promise<void> {
		const raw = this.store.transaction((tx) => tx.get(key));
		if (!raw) return;
		const held = decode(raw);
		const files = held.files.map((buf) =>
			proof.decodeFile(Buffer.from(buf, 'base64'))
		);
		if (held.confirmed) {
			const header = proof.decodeBlockHeader(
				Buffer.from(held.confirmed.header, 'hex')
			);
			try {
				await this.wallet.chain.verifyHeader(header, held.confirmed.height);
				return;
			} catch {
				// A replacement proof can restore ownership once its actual anchor verifies.
				for (const f of files)
					await this.markReceipt(proof.fileLastProof(f), true);
				if (this.closed) return;
				delete held.confirmed;
				this.store.transaction((tx) => tx.put(key, JSON.stringify(held)));
			}
		}
		const sweep = proof.decodeTx(Buffer.from(held.transaction, 'hex'));
		const state = await this.wallet.chain.transactionStatus?.(
			proof.txid(sweep),
			sweep.txOut[0].pkScript
		);
		if (this.closed || (state && state !== 'confirmed')) return;
		await tapgarden.refreshChainInclusion(this.wallet.chain, { files }, 1);
		const verifier = this.wallet.freighter.verifierContext();
		for (const f of files) await proof.verifyFile(f, verifier);
		if (this.closed) return;
		for (const f of files) {
			const last = proof.fileLastProof(f);
			await this.wallet.anchor.protectAnchor?.(
				point(proof.proofOutPoint(last))
			);
			if (this.closed) return;
			const imported = await this.wallet.freighter.importProof(
				proof.encodeFile(f),
				{
					scriptKey: tapgarden.keyFromRecord(held.script),
					anchorKey: tapgarden.keyFromRecord(held.anchor)
				}
			);
			if (this.closed) return;
			if (
				imported.spentExternally &&
				(await this.wallet.chain.isAnchorUnspent(
					proof.proofOutPoint(last),
					sweep.txOut[0].pkScript
				))
			)
				await this.markReceipt(last, false);
		}
		const last = proof.fileLastProof(files[0]);
		if (!this.closed)
			this.store.transaction((tx) =>
				tx.put(
					key,
					JSON.stringify({
						...held,
						confirmed: {
							height: last.blockHeight,
							header: proof.encodeBlockHeader(last.blockHeader).toString('hex')
						}
					})
				)
			);
	}

	/**
	 * A restored locator needs the original engine's scoped sweep signer and
	 * a mined exit. With `conversion` (#2151 T7a), `owner` is a conversion
	 * era's row, whose outpoint is the era's own funding, never the engine's
	 * candidate (the channel's opening): the funding wallet ran the row's
	 * candidate rule in place of the outpoint check, and the descent from
	 * the row's outpoint takes the first-edge rule, as the era's HTLC claims
	 * and imports do. The candidate's own output is checked still.
	 */
	async recoverConfirmed(
		ctx: IAssetOpeningPayout,
		owner: DualRecoveryLocator,
		conversion = false
	): Promise<Transaction | null> {
		const opening = Transaction.fromHex(ctx.candidate.fundingTxHex);
		const member = ctx.update ?? ctx.splice;
		if (
			this.wallet.network !== 'regtest' ||
			(ctx.update && ctx.splice) ||
			(ctx.holder !== 'local' && ctx.holder !== 'remote') ||
			!opening.outs[ctx.candidate.fundingOutputIndex] ||
			(!conversion &&
				opening.getId() + ':' + ctx.candidate.fundingOutputIndex !==
					owner.openingOutpoint) ||
			!(await this.wallet.keys.isLocalKey(
				tapgarden.keyFromRecord(owner.payout)
			))
		)
			throw Error('Unrecognized recovery opening or payout locator');
		return this.recover(
			ctx,
			owner,
			{
				fundingTxid: member?.fundingTxid ?? opening.getId(),
				fundingOutputIndex:
					member?.fundingOutputIndex ?? ctx.candidate.fundingOutputIndex,
				minimumDepth: 1,
				proofAttempt: fundingFiles(ctx.fundingProofs).id
			},
			owner.openingOutpoint,
			conversion
		);
	}

	async recover(
		ctx: IAssetOpeningPayout,
		local: PayoutOwner,
		selected?: WalletPayoutFunding,
		restoredOpening?: string,
		conversion = false
	): Promise<Transaction | null> {
		ctx = {
			...ctx,
			candidate: { ...ctx.candidate },
			...(ctx.fundingLineage && {
				fundingLineage: copyUpdateData(ctx.fundingLineage)
			}),
			parent: Transaction.fromBuffer(ctx.parent.toBuffer()),
			...(ctx.virtualPayout && {
				virtualPayout: {
					...ctx.virtualPayout,
					revocationPubkey: Buffer.from(ctx.virtualPayout.revocationPubkey)
				}
			}),
			...(ctx.splice && { splice: { ...ctx.splice } }),
			...(ctx.update && { update: { ...ctx.update } }),
			fundingProofs: Buffer.from(ctx.fundingProofs ?? []),
			exitProofs: Buffer.from(ctx.exitProofs ?? [])
		};
		const { parent, candidate } = ctx;
		if (!restoredOpening && !!(ctx.splice || ctx.update) !== !!selected)
			throw Error('Missing authenticated splice funding selection');
		const source = selected
			? { ...selected }
			: {
					fundingTxid: Transaction.fromHex(candidate.fundingTxHex).getId(),
					fundingOutputIndex: candidate.fundingOutputIndex,
					minimumDepth: candidate.minimumDepth,
					proofAttempt: local.proposal?.attempt ?? ''
				};
		const scope = ctx.virtualPayout;
		const gen5 = local.walletGeneration === 5;
		const member = ctx.update ?? ctx.splice;
		if (
			(ctx.update && ctx.splice) ||
			candidate.channelId !== local.channelId ||
			(ctx.holder !== 'local' && ctx.holder !== 'remote') ||
			gen5 !== (ctx.walletGeneration === 5) ||
			gen5 !== !!scope ||
			(ctx.revocation &&
				(!gen5 ||
					ctx.holder !== 'remote' ||
					ctx.delay !== 0 ||
					typeof ctx.revocation.signVirtual !== 'function' ||
					!local.peerPayoutKey)) ||
			(scope &&
				(scope.channelId !== local.channelId ||
					scope.fundingTxid !== source.fundingTxid ||
					scope.fundingOutputIndex !== source.fundingOutputIndex ||
					scope.stateNumber !== (member?.stateNumber ?? '0')))
		)
			throw Error('Invalid virtual payout authorization or funding scope');
		if (
			parent.ins.length !== 1 ||
			!parent.ins[0].hash.equals(
				Buffer.from(source.fundingTxid, 'hex').reverse()
			) ||
			parent.ins[0].index !== source.fundingOutputIndex ||
			(ctx.splice &&
				(ctx.splice.fundingTxid !== source.fundingTxid ||
					ctx.splice.fundingOutputIndex !== source.fundingOutputIndex))
		)
			throw Error('Payout parent must spend the recorded funding outpoint');
		if (
			this.closed ||
			!Number.isSafeInteger(source.minimumDepth) ||
			source.minimumDepth < 1 ||
			!Number.isInteger(ctx.delay) ||
			ctx.delay < (ctx.revocation ? 0 : 1) ||
			ctx.delay > delayLimit ||
			!Number.isFinite(ctx.feeRate) ||
			ctx.feeRate <= 0 ||
			!parent.outs[ctx.outputIndex]
		)
			throw Error('Invalid payout output, delay or fee rate');
		const key = keyFor(ctx);
		const verified =
			restoredOpening || gen5
				? await this.verifyPayout(
						ctx,
						local,
						source,
						restoredOpening,
						conversion
					)
				: undefined;
		const held = this.store.transaction((tx) => tx.get(key));
		if (held) {
			const tx = Transaction.fromHex(decode(held).transaction);
			if (
				tx.ins.length !== 1 ||
				tx.ins[0].index !== ctx.outputIndex ||
				tx.ins[0].sequence !== ctx.delay ||
				!tx.ins[0].hash.equals(parent.getHash())
			)
				throw Error('Stored payout differs from its authorized outpoint');
			return tx;
		}
		const active = this.signing.get(key);
		if (active) return active;
		const task = this.build(ctx, local, key, source, verified);
		this.signing.set(key, task);
		try {
			return await task;
		} finally {
			this.signing.delete(key);
		}
	}

	private async verifyPayout(
		ctx: IAssetOpeningPayout,
		local: PayoutOwner,
		source: WalletPayoutFunding,
		restoredOpening?: string,
		conversion = false
	) {
		const { candidate, parent, outputIndex } = ctx;
		const { id: attempt, files } = fundingFiles(ctx.fundingProofs);
		if (
			attempt !== source.proofAttempt ||
			candidate.channelId !== local.channelId
		)
			throw Error('Payout does not belong to the local opening');
		const parentTx = proof.decodeTx(parent.toBuffer());
		const block = await tapgarden.buriedBlock(this.wallet.chain, parentTx, 1);
		const verified = tapchannel.reanchorCommitment(
			tapchannelmsg.decodeCommitment(ctx.exitProofs),
			parentTx,
			block
		);
		const selected = (
			ctx.holder === 'local' || ctx.revocation
				? verified.localAssets
				: verified.remoteAssets
		).filter((o) => o.proof.inclusionProof.outputIndex === outputIndex);
		if (
			!selected.length ||
			!verified.stxo ||
			!verified.spender ||
			new Set(selected.map((o) => o.assetId.toString('hex'))).size !==
				selected.length
		)
			throw Error('Expected one signed payout per local issuance');
		const payoutKey = ctx.revocation
			? unhex(local.peerPayoutKey!, 33)
			: ownedScript(local.payout);
		const delayed = new Map<string, ReturnType<typeof delayedAssetPayout>>();
		for (const out of selected) {
			const id = out.assetId.toString('hex');
			const branch =
				ctx.virtualPayout && (ctx.revocation || ctx.holder === 'local')
					? delayedAssetPayout(ctx.virtualPayout, out.assetId, payoutKey)
					: undefined;
			if (branch) delayed.set(id, branch);
			if (
				!asset.assetId(out.proof.asset).equals(out.assetId) ||
				!out.proof.asset.scriptKey.equals(branch?.scriptKey ?? payoutKey)
			)
				throw Error('Payout asset key belongs to a different wallet');
		}
		const histories = await confirmedPayoutHistories(
			this.wallet,
			files,
			parent.ins[0],
			selected,
			// A confirmed close already spends the funding. An adoption threshold
			// must not postpone an immediate on-chain remedy.
			ctx.walletGeneration === 5 ? 1 : source.minimumDepth,
			!!(restoredOpening || ctx.virtualPayout),
			restoredOpening,
			ctx.fundingLineage,
			conversion
		);
		return { selected, histories, payoutKey, delayed };
	}

	private async build(
		ctx: IAssetOpeningPayout,
		local: PayoutOwner,
		key: string,
		source: WalletPayoutFunding,
		verified?: Awaited<ReturnType<PayoutWallet['verifyPayout']>>
	): Promise<Transaction | null> {
		const { parent, outputIndex, feeRate, delay } = ctx;
		const { selected, histories, payoutKey, delayed } =
			verified ?? (await this.verifyPayout(ctx, local, source));
		if (
			verified &&
			!(await this.wallet.chain.isAnchorUnspent(
				{ hash: parent.getHash(), index: outputIndex },
				parent.outs[outputIndex].script
			))
		)
			throw Error('Restored payout output is already spent');
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(parent.getHash(), outputIndex, delay);
		const original = parent.outs[outputIndex].value;
		const value = payoutValue(original, feeRate, !!ctx.revocation);
		if (value === null) return null;
		const destinationScript = tapgarden.keyRecord(
			await this.wallet.keys.deriveNextKey(212)
		);
		const destinationAnchor = tapgarden.keyRecord(
			await this.wallet.keys.deriveNextKey(212)
		);
		const prepared = tapchannel.prepareAssetSweep({
			proofs: selected.map((o) => o.proof),
			chainParamsHrp: 'taprt',
			internalKey: tapgarden.keyFromRecord(destinationAnchor).pubKey,
			genScriptKey: () => ({ pubKey: ownedScript(destinationScript) }),
			outputIndex: 0,
			bitcoinValue: BigInt(value),
			lockTime: 0n,
			relativeLockTime: 0n,
			stxo: true,
			spender: true
		});
		for (const packet of prepared.packets) {
			if (packet.inputs.length !== 1) throw Error('Ambiguous payout input');
			const assetId = packet.inputs[0].prevId.id.toString('hex');
			const branch = delayed.get(assetId);
			const index = ctx.revocation ? 1 : 0;
			const leaf = branch?.tree.leaves[index];
			const signingKey = ctx.revocation ? branch!.remedy : payoutKey;
			const request = tapchannel.virtualSigningRequest(
				packet,
				0,
				signingKey,
				0,
				leaf?.script
			);
			const signature = ctx.revocation
				? ctx.revocation.signVirtual(assetId, request.sigHash)
				: await this.wallet.keys.signVirtualTx({
						key: tapgarden.keyFromRecord(local.payout),
						sigHash: request.sigHash
					});
			const stack = [tapchannel.signatureWitness(request, signature)];
			if (branch && leaf)
				stack.push(leaf.script, branch.tree.controlBlocks[index]);
			tapchannel.setPacketWitnesses(packet, [stack]);
		}
		const committed = tapchannel.commitAssetSweep(prepared);
		tx.addOutput(committed.pkScript, value);
		if (this.closed) throw Error('Asset payout wallet stopped');
		tx.setWitness(0, ctx.signSweep(tx, [parent]));
		if (
			!tx.ins[0].witness.length ||
			original - value < Math.ceil(tx.virtualSize() * feeRate)
		)
			throw Error('Asset payout fee or signature is insufficient');
		const signed = proof.decodeTx(tx.toBuffer());
		const suffixes = tapchannel.finalizeAssetSweep(
			committed,
			signed,
			proof.placeholderBlock(signed)
		);
		const pending: PendingPayout = {
			...(ctx.fundingLineage?.length && { fundingLineage: ctx.fundingLineage }),
			transaction: tx.toHex(),
			script: destinationScript,
			anchor: destinationAnchor,
			files: suffixes.map((p) => {
				const history = histories.get(asset.assetId(p.asset).toString('hex'));
				if (!history) throw Error('Missing payout history');
				proof.appendProof(history, p);
				return proof.encodeFile(history).toString('base64');
			})
		};
		this.store.transaction((store) => store.put(key, JSON.stringify(pending)));
		return tx;
	}
}
