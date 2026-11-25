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
	type LocalPlan
} from './lightning-dual-funding-data';
import type { IAssetOpeningPayout } from './lightning-engine';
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
interface PendingPayout {
	transaction: string;
	files: string[];
	script: tapgarden.KeyRecord;
	anchor: tapgarden.KeyRecord;
	confirmed?: { height: number; header: string };
}
const prefix = 'dual-opening/payout/';
const keyFor = (ctx: IAssetOpeningPayout) =>
	prefix + ctx.candidate.channelId + '/' + ctx.parent.getId();
const decode = (raw: string) => JSON.parse(raw) as PendingPayout;
const delayLimit = 65535;

export class PayoutWallet {
	private timer?: ReturnType<typeof setInterval>;
	private running = false;
	private closed = false;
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

	async recover(
		ctx: IAssetOpeningPayout,
		local: LocalPlan,
		selected?: WalletPayoutFunding
	): Promise<Transaction | null> {
		ctx = {
			...ctx,
			candidate: { ...ctx.candidate },
			parent: ctx.parent.clone(),
			fundingProofs: Buffer.from(ctx.fundingProofs ?? []),
			exitProofs: Buffer.from(ctx.exitProofs ?? [])
		};
		const { parent, candidate } = ctx;
		if (!!(ctx.splice || ctx.update) !== !!selected)
			throw Error('Missing authenticated splice funding selection');
		const source = selected
			? { ...selected }
			: {
					fundingTxid: Transaction.fromHex(candidate.fundingTxHex).getId(),
					fundingOutputIndex: candidate.fundingOutputIndex,
					minimumDepth: candidate.minimumDepth,
					proofAttempt: local.proposal?.attempt
				};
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
			ctx.delay < 1 ||
			ctx.delay > delayLimit ||
			!Number.isFinite(ctx.feeRate) ||
			ctx.feeRate <= 0 ||
			!parent.outs[ctx.outputIndex]
		)
			throw Error('Invalid payout output, delay or fee rate');
		const key = keyFor(ctx);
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
		const task = this.build(ctx, local, key, source);
		this.signing.set(key, task);
		try {
			return await task;
		} finally {
			this.signing.delete(key);
		}
	}

	private async build(
		ctx: IAssetOpeningPayout,
		local: LocalPlan,
		key: string,
		source: WalletPayoutFunding
	): Promise<Transaction | null> {
		const { candidate, parent, outputIndex, feeRate, delay } = ctx;
		const { id, files } = fundingFiles(ctx.fundingProofs);
		if (id !== source.proofAttempt || candidate.channelId !== local.channelId)
			throw Error('Payout does not belong to the local opening');
		const parentTx = proof.decodeTx(parent.toBuffer());
		const block = await tapgarden.buriedBlock(this.wallet.chain, parentTx, 1);
		const verified = tapchannel.reanchorCommitment(
			tapchannelmsg.decodeCommitment(ctx.exitProofs),
			parentTx,
			block
		);
		const selected = (
			ctx.holder === 'local' ? verified.localAssets : verified.remoteAssets
		).filter((o) => o.proof.inclusionProof.outputIndex === outputIndex);
		if (
			!selected.length ||
			!verified.stxo ||
			!verified.spender ||
			new Set(selected.map((o) => o.assetId.toString('hex'))).size !==
				selected.length
		)
			throw Error('Expected one signed payout per local issuance');
		await tapgarden.refreshChainInclusion(
			this.wallet.chain,
			{ files },
			source.minimumDepth
		);
		const histories = new Map<string, proof.File>();
		const payoutKey = ownedScript(local.payout);
		for (const out of selected) {
			if (!out.proof.asset.scriptKey.equals(payoutKey))
				throw Error('Payout asset key belongs to a different wallet');
			const history = files.find((f) => {
				const p = proof.fileLastProof(f),
					op = proof.proofOutPoint(p);
				return (
					op.hash.equals(parent.ins[0].hash) &&
					op.index === source.fundingOutputIndex &&
					asset.assetId(p.asset).equals(out.assetId)
				);
			});
			if (!history) throw Error('Missing funding history for payout');
			proof.appendProof(history, out.proof);
			await proof.verifyFile(history, this.wallet.freighter.verifierContext());
			histories.set(out.assetId.toString('hex'), history);
		}
		const tx = new Transaction();
		tx.version = 2;
		tx.addInput(parent.getHash(), outputIndex, delay);
		const original = parent.outs[outputIndex].value;
		const value = payoutValue(original, feeRate);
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
			const request = tapchannel.virtualSigningRequest(packet, 0, payoutKey);
			const signature = await this.wallet.keys.signVirtualTx({
				key: tapgarden.keyFromRecord(local.payout),
				sigHash: request.sigHash
			});
			tapchannel.setPacketWitnesses(packet, [
				[tapchannel.signatureWitness(request, signature)]
			]);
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
