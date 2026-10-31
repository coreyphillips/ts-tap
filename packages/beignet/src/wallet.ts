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
const FEE_TAG = 'ts-tap-fee:';
const FUNDING_KEY = Buffer.concat([
	Buffer.from([0xfc, 6]),
	Buffer.from('ts-tap'),
	Buffer.from([0])
]);
interface FundingReservation {
	id: string;
	coins: string[];
}
const fundingTag = (id?: string): string => {
	if (!id || id.length > 512)
		throw new TapError(
			BeignetErrorCode.Funding,
			'a stable funding reservation id is required'
		);
	return FEE_TAG + id;
};
const inputPoint = (input: { hash: Buffer; index: number }): string =>
	`${Buffer.from(input.hash).reverse().toString('hex')}:${input.index}`;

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
	/** Reconstruct only wallet-owned BIP86 change exclusions using public keys. */
	noAssetAllocations(transaction: proof.MsgTx): tapsend.Allocation[] {
		const known = new Map<string, Buffer>();
		const wanted = new Set(
			transaction.txOut.map((output) => output.pkScript.toString('hex'))
		);
		const data = this.wallet.data;
		for (const addresses of [
			...Object.values(data.addresses),
			...Object.values(data.changeAddresses)
		]) {
			for (const record of Object.values(addresses)) {
				const recordedScript = address.toOutputScript(
					record.address,
					this.network
				);
				if (
					recordedScript.length !== 34 ||
					recordedScript[0] !== 0x51 ||
					!wanted.has(recordedScript.toString('hex'))
				)
					continue;
				const publicNode = this.wallet.derivePublicNode(record.path);
				if (publicNode.isErr()) continue;
				const internal = Buffer.from(publicNode.value.publicKey),
					script = payments.p2tr({
						internalPubkey: internal.subarray(1),
						network: this.network
					}).output!;
				if (recordedScript.equals(script))
					known.set(script.toString('hex'), internal);
			}
		}
		return transaction.txOut.flatMap((output, outputIndex) => {
			const internalKey = known.get(output.pkScript.toString('hex'));
			return internalKey
				? [
						{
							type: tapsend.AllocationType.NoAssets,
							amount: 0n,
							outputIndex,
							internalKey,
							sortTaprootKeyBytes: Buffer.from(output.pkScript.subarray(2)),
							btcAmount: output.value
						}
				  ]
				: [];
		});
	}
	async fundGenesis(
		req: tapgarden.FundGenesisRequest
	): Promise<tapgarden.FundedGenesis> {
		return this.fundingAttempt(req.reservationId, async () => {
			const key = await this.keys.deriveNextKey(
				tapgarden.TAPROOT_ASSETS_KEY_FAMILY
			);
			const placeholder = payments.p2tr({
				internalPubkey: key.pubKey.subarray(1),
				network: this.network
			});
			const psbt = await this.fundOutputs(
				[{ pkScript: placeholder.output!, value: req.anchorValue }],
				req.feeRate,
				0,
				0,
				req.reservationId!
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
		});
	}
	private async fundOutputs(
		outputs: proof.TxOut[],
		feeRate: number,
		anchorValue = 0,
		extraFee: number,
		reservationId: string
	): Promise<Psbt> {
		return this.wallet.withSendLock(async (locked) => {
			// Beignet rejects fees above half the send amount. Fund a larger
			// temporary output, then return the excess to wallet change before signing.
			const total = outputs.reduce((sum, output) => sum + sat(output.value), 0);
			const padding = Math.max(0, Math.ceil(feeRate * 2000) - total);
			const txs = outputs.map((o, i) => ({
				address: address.fromOutputScript(o.pkScript, this.network),
				amount: sat(o.value) + (i === 0 ? padding : 0)
			}));
			const tag = fundingTag(reservationId);
			const owned = this.wallet
				.listFrozenUtxos()
				.filter((u) => u.freezeTag === tag);
			let original: Psbt;
			if (owned.length) {
				const coins = new Set(owned.map((u) => `${u.tx_hash}:${u.tx_pos}`));
				const inputs = this.wallet
					.listUtxos()
					.filter((u) => coins.has(`${u.tx_hash}:${u.tx_pos}`));
				if (inputs.length !== coins.size)
					throw new TapError(
						BeignetErrorCode.Funding,
						'reserved fee input is no longer available'
					);
				const change = unwrap(await this.wallet.getChangeAddress());
				const targets = txs.map((o, index) => ({
					address: o.address,
					value: o.amount,
					index
				}));
				const selection = unwrap(
					this.wallet.transaction.autoCoinSelect({
						inputs,
						outputs: targets,
						changeAddress: change.address,
						satsPerByte: feeRate,
						coinSelectPreference: this.wallet.coinSelectPreference
					})
				);
				unwrap(await this.wallet.transaction.resetSendTransaction());
				original = unwrap(
					await this.wallet.transaction.createUnsignedPsbt({
						transactionData: {
							...this.wallet.transaction.data,
							inputs: selection.inputs,
							outputs: targets,
							fee: selection.fee,
							satsPerByte: feeRate,
							changeAddress: change.address
						},
						shuffleOutputs: false,
						spendFrozen: true
					})
				);
			} else {
				const funded = unwrap(
					await locked.buildPsbt({
						txs,
						satsPerByte: feeRate,
						shuffleOutputs: false
					})
				);
				original = Psbt.fromBase64(funded.psbtBase64, {
					network: this.network
				});
			}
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
			const refund = padding + anchorValue - extraFee;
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
				psbt.addOutput({
					script: o.script,
					value,
					...original.data.outputs[i]
				});
			});
			if (changeIndex < 0) {
				if (refund < 0)
					throw new TapError(
						BeignetErrorCode.Funding,
						'insufficient funds for additional anchor fees'
					);
				// Charge for a new output only when there is enough refundable value
				// to create it. An exact-funding transaction needs no extra output fee.
				const changeValue = refund - Math.ceil(44 * feeRate);
				if (changeValue >= 546) {
					const change = unwrap(await this.wallet.getChangeAddress());
					const script = address.toOutputScript(change.address, this.network);
					if (script.length === 34 && script[0] === 0x51) {
						const root = unwrap(await this.wallet.getBip32Interface());
						psbt.addOutput({
							script,
							value: changeValue,
							tapInternalKey: root.derivePath(change.path).publicKey.subarray(1)
						});
					} else psbt.addOutput({ script, value: changeValue });
				}
			}
			const reservation: FundingReservation = {
				id: reservationId,
				coins: psbt.txInputs.map(inputPoint)
			};
			for (const coin of reservation.coins) {
				const claim = unwrap(
					await this.wallet.freezeUtxoIfUnfrozen({ ...outpoint(coin), tag })
				);
				if (!claim.created && !this.ownsFeeCoin(coin, tag))
					throw new TapError(
						BeignetErrorCode.Funding,
						'fee input is reserved by another owner'
					);
			}
			psbt.addUnknownKeyValToGlobal({
				key: FUNDING_KEY,
				value: Buffer.from(JSON.stringify(reservation))
			});
			this.checkFunding(psbt);
			return psbt;
		});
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
		for (const item of old.data.globalMap.unknownKeyVals ?? [])
			rebuilt.addUnknownKeyValToGlobal(item);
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
		feeRate: number,
		reservationId?: string
	): Promise<{ psbt: string; template: tapsend.AnchorTemplate }> {
		return this.fundingAttempt(reservationId, async () => {
			if (!Number.isFinite(feeRate) || feeRate <= 0)
				throw new TapError(
					BeignetErrorCode.Funding,
					'fee rate must be positive'
				);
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
				Math.ceil(60 * template.inputs.length * feeRate),
				reservationId!
			);
			const combined = new Psbt({ network: this.network });
			for (const item of walletPsbt.data.globalMap.unknownKeyVals ?? [])
				combined.addUnknownKeyValToGlobal(item);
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
		});
	}

	async fundInteractiveContribution(
		request: tapfreighter.InteractiveBitcoinContribution
	): Promise<{ psbt: string; changeOutputs: proof.TxOut[] }> {
		const change = unwrap(await this.wallet.getChangeAddress());
		const script = address.toOutputScript(change.address, this.network);
		const expense =
			request.contributionSats +
			request.assetOutputs.reduce((sum, out) => sum + out.value, 0n);
		const extraFee = BigInt(
			Math.ceil(
				request.feeRate *
					(43 * request.assetOutputs.length +
						(request.initiator && request.splice ? 70 : 0) +
						12)
			)
		);
		const padded = expense + extraFee > 546n ? expense + extraFee : 546n;
		const tx: proof.MsgTx = {
			version: 2,
			lockTime: 0,
			txIn: request.inputs.map((input) => ({
				prevOut: input.prevOut,
				signatureScript: Buffer.alloc(0),
				sequence: 0xfffffffd,
				witness: []
			})),
			txOut: [{ pkScript: script, value: padded }]
		};
		const template: tapsend.AnchorTemplate = {
			tx,
			inputs: request.inputs,
			outputs: [{ bip32Derivation: [], trBip32Derivation: [] }]
		};
		const funded = await this.fundTransfer(
			template,
			request.feeRate,
			request.reservationId
		);
		const psbt = Psbt.fromBase64(funded.psbt, { network: this.network });
		const outputs = psbt.txOutputs.slice(1).map((output) => ({
			pkScript: Buffer.from(output.script),
			value: BigInt(output.value)
		}));
		const refund = padded - expense - extraFee;
		if (refund > 0n) {
			if (outputs.length) outputs[0].value += refund;
			else outputs.push({ pkScript: script, value: refund });
		}
		return {
			psbt: funded.psbt,
			changeOutputs: outputs.filter((output) => output.value >= 546n)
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
		const original = Psbt.fromBase64(base64, { network: this.network });
		const signed = await this.signSelectedInputs(
			base64,
			Array.from({ length: original.inputCount }, (_, index) => index)
		);
		return proof.decodeTx(signed.extractTransaction().toBuffer());
	}
	private async signSelectedInputs(
		base64: string,
		inputIndices: readonly number[]
	): Promise<Psbt> {
		const psbt = Psbt.fromBase64(base64, { network: this.network });
		this.checkFunding(psbt);
		const selected = new Set(inputIndices);
		if (
			selected.size !== inputIndices.length ||
			inputIndices.some(
				(index) =>
					!Number.isInteger(index) || index < 0 || index >= psbt.inputCount
			)
		)
			throw new TapError(
				BeignetErrorCode.Funding,
				'Invalid interactive signing input indexes'
			);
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
			if (!selected.has(i)) continue;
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
		this.checkFunding(psbt);
		for (const index of inputIndices) psbt.finalizeInput(index);
		return psbt;
	}
	async signTransferInputs(
		base64: string,
		inputIndices: readonly number[]
	): Promise<Map<number, Buffer[]>> {
		const psbt = await this.signSelectedInputs(base64, inputIndices);
		const witnesses = new Map<number, Buffer[]>();
		for (const index of inputIndices) {
			if (psbt.data.inputs[index].finalScriptSig?.length)
				throw new TapError(
					BeignetErrorCode.Funding,
					'Interactive funding requires witness-only Bitcoin inputs'
				);
			const raw = psbt.data.inputs[index].finalScriptWitness;
			if (!raw || (raw[0] !== 1 && raw[0] !== 2))
				throw new TapError(
					BeignetErrorCode.Funding,
					'Unexpected interactive Bitcoin witness'
				);
			const stack: Buffer[] = [];
			let offset = 1;
			for (let i = 0; i < raw[0]; i++) {
				const length = raw[offset++];
				if (
					length === undefined ||
					length >= 253 ||
					offset + length > raw.length
				)
					throw new TapError(
						BeignetErrorCode.Funding,
						'Malformed interactive Bitcoin witness'
					);
				stack.push(Buffer.from(raw.subarray(offset, offset + length)));
				offset += length;
			}
			if (offset !== raw.length)
				throw new TapError(
					BeignetErrorCode.Funding,
					'Trailing interactive Bitcoin witness bytes'
				);
			witnesses.set(index, stack);
		}
		return witnesses;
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
		await this.recordSpentInputs(tx);
	}
	async recordConfirmedTransaction(tx: proof.MsgTx): Promise<void> {
		await this.recordSpentInputs(tx);
		// Native funding is broadcast outside this adapter. Discover its
		// Bitcoin change before later HTLC children need wallet fee inputs.
		if (!this.wallet.remainOffline) unwrap(await this.wallet.refreshWallet({}));
	}
	private async recordSpentInputs(tx: proof.MsgTx): Promise<void> {
		unwrap(
			await this.wallet.removeSpentUtxos(proof.encodeTx(tx).toString('hex'))
		);
		unwrap(await this.wallet.saveWalletData('utxos', this.wallet.listUtxos()));
	}
	private ownsFeeCoin(coin: string, tag: string): boolean {
		const rows = this.wallet
			.listFrozenUtxos()
			.filter((u) => `${u.tx_hash}:${u.tx_pos}` === coin);
		return rows.length > 0 && rows.every((u) => u.freezeTag === tag);
	}
	private checkFunding(psbt: Psbt): void {
		const record = psbt.data.globalMap.unknownKeyVals?.find((v) =>
			v.key.equals(FUNDING_KEY)
		);
		if (!record)
			throw new TapError(
				BeignetErrorCode.Funding,
				'PSBT has no funding reservation'
			);
		const reservation = JSON.parse(
			record.value.toString()
		) as FundingReservation;
		const tag = fundingTag(reservation.id);
		const inputs = new Set(psbt.txInputs.map(inputPoint));
		if (
			!Array.isArray(reservation.coins) ||
			!reservation.coins.length ||
			reservation.coins.some(
				(coin) => !inputs.has(coin) || !this.ownsFeeCoin(coin, tag)
			)
		)
			throw new TapError(
				BeignetErrorCode.Funding,
				'fee input reservation is no longer owned'
			);
	}
	private async fundingAttempt<T>(
		id: string | undefined,
		run: () => Promise<T>
	): Promise<T> {
		fundingTag(id);
		try {
			return await run();
		} catch (error) {
			await this.releaseFunding(id!);
			throw error;
		}
	}
	async releaseFunding(reservationId: string): Promise<void> {
		const tag = fundingTag(reservationId);
		for (const coin of this.wallet
			.listFrozenUtxos()
			.filter((u) => u.freezeTag === tag)) {
			unwrap(
				await this.wallet.unfreezeUtxoIfTagged({
					txid: coin.tx_hash,
					vout: coin.tx_pos,
					tag
				})
			);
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
