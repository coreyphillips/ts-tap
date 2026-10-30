import type { Wallet } from 'beignet';
import { toBitcoinJsNetwork } from 'beignet';
import {
	Psbt,
	Transaction,
	address,
	payments,
	initEccLib
} from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	TapError,
	proof,
	tapgarden,
	tapfreighter,
	tapsend,
	tappsbt
} from 'ts-tap';
import {
	BeignetKeys,
	BeignetErrorCode,
	tapKeyPath,
	tweakedKey,
	unwrap
} from './keys';

initEccLib(ecc);
const TAG = 'ts-tap-anchor';
const sat = (n: bigint): number => {
	if (n < 0n || n > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new TapError(
			BeignetErrorCode.Funding,
			'satoshi value is out of range'
		);
	}
	return Number(n);
};
const outpoint = (value: string): { txid: string; vout: number } => {
	const [txid, index] = value.split(':');
	const vout = Number(index);
	if (!/^[0-9a-f]{64}$/i.test(txid) || !Number.isInteger(vout) || vout < 0) {
		throw new TapError(BeignetErrorCode.Funding, 'invalid anchor outpoint');
	}
	return { txid, vout };
};

/** Adds inputs through buildPsbt, preserving the foreign anchor template. */
type AnchorWallet = tapgarden.WalletAnchor & tapfreighter.TransferWallet;
export class BeignetWallet implements AnchorWallet {
	private readonly network;
	constructor(
		private readonly wallet: Wallet,
		private readonly keys: BeignetKeys
	) {
		this.network = toBitcoinJsNetwork(wallet.network);
	}
	async fundGenesis(
		req: tapgarden.FundGenesisRequest
	): Promise<tapgarden.FundedGenesis> {
		const key = await this.keys.deriveNextKey(
			tapgarden.TAPROOT_ASSETS_KEY_FAMILY
		);
		const placeholder = payments.p2tr({
			internalPubkey: key.pubKey.subarray(1),
			network: this.network
		});
		const psbt = await this.fundOutputs(
			[{ pkScript: placeholder.output!, value: req.anchorValue }],
			req.feeRate
		);
		if (!psbt.txOutputs[0].script.equals(placeholder.output!)) {
			throw new TapError(
				BeignetErrorCode.Funding,
				'wallet reordered anchor output'
			);
		}
		return {
			psbt: psbt.toBase64(),
			genesisPoint: {
				hash: Buffer.from(psbt.txInputs[0].hash),
				index: psbt.txInputs[0].index
			},
			anchorOutputIndex: 0,
			p2trOutputs: this.p2trOutputs(psbt, 1)
		};
	}
	private async fundOutputs(
		outputs: proof.TxOut[],
		feeRate: number,
		anchorValue = 0,
		extraFee = 0
	): Promise<Psbt> {
		// Beignet rejects fees above half the send amount. Fund a larger
		// temporary output, then return the excess to wallet change before signing.
		const total = outputs.reduce((sum, output) => sum + sat(output.value), 0);
		const padding = Math.max(0, Math.ceil(feeRate * 2000) - total);
		const funded = unwrap(
			await this.wallet.buildPsbt({
				txs: outputs.map((o, i) => ({
					address: address.fromOutputScript(o.pkScript, this.network),
					amount: sat(o.value) + (i === 0 ? padding : 0)
				})),
				satsPerByte: feeRate,
				shuffleOutputs: false
			})
		);
		const original = Psbt.fromBase64(funded.psbtBase64, {
			network: this.network
		});
		const psbt = new Psbt({ network: this.network });
		psbt.setVersion(original.version);
		psbt.setLocktime(original.locktime);
		original.txInputs.forEach((input, i) =>
			psbt.addInput({ ...input, ...original.data.inputs[i] })
		);
		const changeIndex =
			original.txOutputs.length > outputs.length
				? original.txOutputs.length - 1
				: -1;
		let refund = padding + anchorValue - extraFee;
		original.txOutputs.forEach((o, i) => {
			if (i < outputs.length && !o.script.equals(outputs[i].pkScript))
				throw new TapError(
					BeignetErrorCode.Funding,
					'wallet reordered fixed outputs'
				);
			const value =
				i < outputs.length
					? sat(outputs[i].value)
					: o.value + (i === changeIndex ? refund : 0);
			if (value < 330)
				throw new TapError(
					BeignetErrorCode.Funding,
					'insufficient wallet change for the anchor fee'
				);
			psbt.addOutput({ script: o.script, value, ...original.data.outputs[i] });
		});
		if (changeIndex < 0) {
			refund -= Math.ceil(44 * feeRate);
			if (refund < 0)
				throw new TapError(
					BeignetErrorCode.Funding,
					'insufficient funds for additional anchor fees'
				);
			if (refund >= 546) {
				const change = unwrap(await this.wallet.getChangeAddress());
				const script = address.toOutputScript(change.address, this.network);
				if (script.length === 34 && script[0] === 0x51) {
					const root = unwrap(await this.wallet.getBip32Interface());
					psbt.addOutput({
						script,
						value: refund,
						tapInternalKey: root.derivePath(change.path).publicKey.subarray(1)
					});
				} else psbt.addOutput({ script, value: refund });
			}
		}
		return psbt;
	}
	private p2trOutputs(
		psbt: Psbt,
		first: number
	): tapgarden.GenesisP2trOutput[] {
		const outputs: tapgarden.GenesisP2trOutput[] = [];
		psbt.txOutputs.forEach((o, i) => {
			if (i < first || o.script.length !== 34 || o.script[0] !== 0x51) return;
			const internal = psbt.data.outputs[i].tapInternalKey;
			if (!internal)
				throw new TapError(
					BeignetErrorCode.Funding,
					'P2TR change has no internal key'
				);
			outputs.push({
				outputIndex: i,
				internalKey: Buffer.concat([Buffer.from([2]), internal])
			});
		});
		return outputs;
	}
	async setAnchorScript(
		base64: string,
		index: number,
		pkScript: Buffer
	): Promise<string> {
		const old = Psbt.fromBase64(base64, { network: this.network });
		const rebuilt = new Psbt({ network: this.network });
		rebuilt.setVersion(old.version);
		rebuilt.setLocktime(old.locktime);
		old.txInputs.forEach((input, i) =>
			rebuilt.addInput({ ...input, ...old.data.inputs[i] })
		);
		old.txOutputs.forEach((output, i) =>
			rebuilt.addOutput({
				script: i === index ? pkScript : output.script,
				value: output.value,
				...old.data.outputs[i]
			})
		);
		return rebuilt.toBase64();
	}
	async fundTransfer(
		template: tapsend.AnchorTemplate,
		feeRate: number
	): Promise<{ psbt: string; template: tapsend.AnchorTemplate }> {
		if (!Number.isFinite(feeRate) || feeRate <= 0)
			throw new TapError(BeignetErrorCode.Funding, 'fee rate must be positive');
		for (const input of template.inputs)
			await this.protectAnchor(
				`${Buffer.from(input.prevOut.hash).reverse().toString('hex')}:${
					input.prevOut.index
				}`
			);
		const anchorValue = template.inputs.reduce(
			(sum, i) => sum + i.anchor.value,
			0n
		);
		const walletPsbt = await this.fundOutputs(
			template.tx.txOut,
			feeRate,
			sat(anchorValue),
			Math.ceil(60 * template.inputs.length * feeRate)
		);
		const combined = new Psbt({ network: this.network });
		combined.setVersion(template.tx.version);
		combined.setLocktime(template.tx.lockTime);
		const root = unwrap(await this.wallet.getBip32Interface());
		for (let i = 0; i < template.inputs.length; i++) {
			const { prevOut, anchor } = template.inputs[i];
			if (!anchor.internalKey || anchor.bip32Derivation.length !== 1)
				throw new TapError(
					BeignetErrorCode.Key,
					'anchor has no owned key derivation'
				);
			const desc = tappsbt.keyDescFromBip32Derivation(
				anchor.bip32Derivation[0]
			);
			const path = tapKeyPath(
				this.keys.coinType,
				desc.family,
				desc.index,
				this.keys.account
			);
			if (!root.derivePath(path).publicKey.equals(anchor.internalKey))
				throw new TapError(
					BeignetErrorCode.Key,
					'anchor key does not belong to this wallet'
				);
			combined.addInput({
				hash: prevOut.hash,
				index: prevOut.index,
				sequence: template.tx.txIn[i].sequence,
				witnessUtxo: { script: anchor.pkScript, value: sat(anchor.value) },
				tapInternalKey: anchor.internalKey.subarray(1),
				tapMerkleRoot: anchor.merkleRoot,
				tapBip32Derivation: [
					{
						pubkey: anchor.internalKey.subarray(1),
						masterFingerprint: root.fingerprint,
						path,
						leafHashes: []
					}
				]
			});
		}
		walletPsbt.txInputs.forEach((input, i) =>
			combined.addInput({ ...input, ...walletPsbt.data.inputs[i] })
		);
		walletPsbt.txOutputs.forEach((output, i) =>
			combined.addOutput({
				script: output.script,
				value: output.value,
				...walletPsbt.data.outputs[i]
			})
		);
		const tx = this.unsigned(combined);
		const outputs = [...template.outputs];
		for (let i = outputs.length; i < tx.txOut.length; i++) {
			const key = combined.data.outputs[i].tapInternalKey;
			outputs.push({
				internalKey: key ? Buffer.concat([Buffer.from([2]), key]) : undefined,
				bip32Derivation: [],
				trBip32Derivation: []
			});
		}
		this.p2trOutputs(combined, template.outputs.length);
		return {
			psbt: combined.toBase64(),
			template: { ...template, tx, outputs }
		};
	}
	private unsigned(psbt: Psbt): proof.MsgTx {
		return {
			version: psbt.version,
			lockTime: psbt.locktime,
			txIn: psbt.txInputs.map((i) => ({
				prevOut: { hash: Buffer.from(i.hash), index: i.index },
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: i.sequence ?? 0xffffffff
			})),
			txOut: psbt.txOutputs.map((o) => ({
				pkScript: o.script,
				value: BigInt(o.value)
			}))
		};
	}
	async signGenesis(psbt: string): Promise<proof.MsgTx> {
		return this.signTransfer(psbt);
	}
	async signTransfer(base64: string): Promise<proof.MsgTx> {
		const psbt = Psbt.fromBase64(base64, { network: this.network });
		const root = unwrap(await this.wallet.getBip32Interface());
		for (let i = 0; i < psbt.inputCount; i++) {
			const txInput = psbt.txInputs[i];
			const input = psbt.data.inputs[i];
			const displayId = Buffer.from(txInput.hash).reverse().toString('hex');
			const details = unwrap(
				await this.wallet.fetchTransactionDetails(displayId)
			);
			const previous = Transaction.fromHex(details.hex);
			const spent = previous.outs[txInput.index];
			if (
				previous.getId() !== displayId ||
				!spent ||
				(input.witnessUtxo &&
					(!spent.script.equals(input.witnessUtxo.script) ||
						spent.value !== input.witnessUtxo.value))
			)
				throw new TapError(
					BeignetErrorCode.Funding,
					'PSBT previous output does not match chain'
				);
			if (input.tapInternalKey) {
				const derivation = input.tapBip32Derivation?.find((d) =>
					root.derivePath(d.path).publicKey.subarray(1).equals(d.pubkey)
				);
				if (!derivation)
					throw new TapError(
						BeignetErrorCode.Key,
						'no owned taproot derivation'
					);
				const derived = root.derivePath(derivation.path);
				const signingKey = tweakedKey(derived, input.tapMerkleRoot);
				const expected = payments.p2tr({
					pubkey: signingKey.publicKey.subarray(1),
					network: this.network
				}).output!;
				if (!spent.script.equals(expected))
					throw new TapError(
						BeignetErrorCode.Key,
						'taproot tweak does not match previous output'
					);
				psbt.signInput(i, signingKey);
			} else {
				const derivation = input.bip32Derivation?.find((d) =>
					root.derivePath(d.path).publicKey.equals(d.pubkey)
				);
				if (!derivation)
					throw new TapError(BeignetErrorCode.Key, 'no owned input derivation');
				psbt.signInput(i, root.derivePath(derivation.path));
			}
		}
		psbt.finalizeAllInputs();
		return proof.decodeTx(psbt.extractTransaction().toBuffer());
	}
	async broadcast(tx: proof.MsgTx): Promise<void> {
		const result = await this.wallet.broadcastTransaction(
			proof.encodeTx(tx).toString('hex')
		);
		if (result.isErr()) {
			// Treat a known identical transaction as a successful rebroadcast only.
			const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
			const known = await this.wallet.fetchTransactionDetails(id);
			if (
				known.isErr() ||
				!proof
					.txid(proof.decodeTx(Buffer.from(known.value.hex, 'hex')))
					.equals(proof.txid(tx))
			)
				unwrap(result);
		}
	}
	async protectAnchor(anchorOutPoint: string): Promise<void> {
		const point = outpoint(anchorOutPoint);
		// Custom TAP paths are not ordinarily part of Beignet's address scan.
		if (
			this.wallet
				.listUtxos()
				.some((u) => u.tx_hash === point.txid && u.tx_pos === point.vout)
		)
			unwrap(await this.wallet.freezeUtxoIfUnfrozen({ ...point, tag: TAG }));
	}
	async releaseAnchor(anchorOutPoint: string): Promise<void> {
		unwrap(
			await this.wallet.unfreezeUtxoIfTagged({
				...outpoint(anchorOutPoint),
				tag: TAG
			})
		);
	}
}
