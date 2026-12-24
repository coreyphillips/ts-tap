import type { ISendTransaction, Wallet } from 'beignet';
import {
	EAddressType,
	EBoostType,
	ECoinSelectPreference,
	EFeeId,
	toBitcoinJsNetwork
} from 'beignet';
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
	WalletErrorCode,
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
import { BeignetLightningErrorCode } from './lightning-errors';
import { isWitnessProgram } from './witness';

initEccLib(ecc);
// Beignet 0.36.1 keeps its defaults in a module its root entry does not export.
const STAGED_SEND_DEFAULTS: Omit<
	ISendTransaction,
	'inputs' | 'outputs' | 'tags'
> = {
	changeAddress: '',
	fiatAmount: 0,
	fee: 0,
	satsPerByte: 1,
	selectedFeeId: EFeeId.none,
	message: '',
	label: '',
	rbf: false,
	boostType: EBoostType.cpfp,
	minFee: 1,
	max: false
};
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
/**
 * The refusals of a channel funding's selection over its confirmed coins
 * after which it selects again over every coin (TF1): too few coins, or a
 * fee past the caller's limit or the adapter's own. Any other throw stands.
 */
const SELECT_AGAIN: readonly string[] = [
	BeignetLightningErrorCode.FundingInputs,
	WalletErrorCode.FeeAboveLimit,
	BeignetErrorCode.Fee
];
const selectsAgain = (error: unknown): boolean =>
	error instanceof TapError && SELECT_AGAIN.includes(error.code);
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

// What an input spends, read from the previous output the PSBT carries for it.
const spentValue = (psbt: Psbt, i: number): number => {
	const { witnessUtxo, nonWitnessUtxo } = psbt.data.inputs[i];
	const value =
		witnessUtxo?.value ??
		(nonWitnessUtxo &&
			Transaction.fromBuffer(nonWitnessUtxo).outs[psbt.txInputs[i].index]
				?.value);
	if (value === undefined)
		throw new TapError(
			BeignetErrorCode.Funding,
			'fee input has no previous output value'
		);
	return value;
};

/**
 * 250 sat/vB is below tapd's 253 sat/kw floor, so a rate copied from tapd's
 * RPC in sat/kw is refused rather than paid as sat/vB.
 */
export const DEFAULT_MAX_FEE_RATE = 250;
/** 0.005 BTC. */
export const DEFAULT_MAX_FEE = 500_000;

/** What the adapter agrees to pay for one mint or transfer transaction. */
export interface FeeLimits {
	/** Highest fee rate, in sat/vB. {@link DEFAULT_MAX_FEE_RATE} by default. */
	maxFeeRate?: number;
	/** Highest absolute fee, in satoshis. {@link DEFAULT_MAX_FEE} by default. */
	maxFee?: number;
}

/** Witness bytes of a signed input, item count included, by what it spends. */
const KEY_SPEND_WITNESS = 1 + 1 + 64;
const P2WPKH_WITNESS = 1 + 1 + 73 + 1 + 33;
/** scriptSig bytes of a signed P2PKH input: a signature and a public key. */
const P2PKH_SCRIPT_SIG = 1 + 73 + 1 + 33;
/** scriptSig bytes of a P2SH-P2WPKH input: one push of the witness program. */
const NESTED_SCRIPT_SIG = 1 + 22;

/**
 * The virtual size the transaction will have once every input is signed,
 * from what each input spends. An ECDSA signature is counted at its longest,
 * so the estimate is never below the real size and at most a vbyte per
 * ECDSA input above it.
 */
const estimateVsize = (psbt: Psbt): number => {
	const base = (
		psbt.data.globalMap.unsignedTx as unknown as { toBuffer(): Buffer }
	).toBuffer().length;
	let scriptSigs = 0;
	let witnesses = 0;
	psbt.data.inputs.forEach((input, i) => {
		const script =
			input.witnessUtxo?.script ??
			(input.nonWitnessUtxo &&
				Transaction.fromBuffer(input.nonWitnessUtxo).outs[
					psbt.txInputs[i].index
				]?.script);
		if (script?.length === 34 && script[0] === 0x51)
			witnesses += KEY_SPEND_WITNESS;
		else if (script?.length === 22 && script[0] === 0)
			witnesses += P2WPKH_WITNESS;
		else if (script?.length === 23 && script[0] === 0xa9) {
			scriptSigs += NESTED_SCRIPT_SIG;
			witnesses += P2WPKH_WITNESS;
		} else {
			scriptSigs += P2PKH_SCRIPT_SIG;
			// An input without a witness still has an item count.
			witnesses += 1;
		}
	});
	// The marker and flag bytes come with the first witness.
	return Math.ceil(((base + scriptSigs) * 4 + 2 + witnesses) / 4);
};

const positive = (value: number, name: string): number => {
	if (typeof value !== 'number' || !(value > 0))
		throw new TapError(BeignetErrorCode.Fee, `${name} must be positive`);
	return value;
};

/** Adds inputs through buildPsbt, preserving the foreign anchor template. */
type AnchorWallet = tapgarden.WalletAnchor & tapfreighter.TransferWallet;
export class BeignetWallet implements AnchorWallet {
	private readonly network;
	private readonly maxFeeRate: number;
	private readonly maxFee: number;
	constructor(
		private readonly wallet: Wallet,
		private readonly keys: BeignetKeys,
		limits: FeeLimits = {}
	) {
		this.network = toBitcoinJsNetwork(wallet.network);
		this.maxFeeRate = positive(
			limits.maxFeeRate ?? DEFAULT_MAX_FEE_RATE,
			'maxFeeRate'
		);
		this.maxFee = positive(limits.maxFee ?? DEFAULT_MAX_FEE, 'maxFee');
	}
	/**
	 * The internal key of one of the Bitcoin wallet's own taproot addresses.
	 * A channel close pays its Bitcoin to this key, so the wallet finds the
	 * coins in its own scan with no asset key involved. Refused when the
	 * wallet does not watch taproot addresses.
	 */
	async taprootInternalKey(): Promise<Buffer> {
		if (!this.wallet.addressTypesToMonitor.includes(EAddressType.p2tr))
			throw new TapError(
				BeignetErrorCode.Key,
				'the Bitcoin wallet does not watch taproot addresses'
			);
		const own = unwrap(await this.wallet.getChangeAddress(EAddressType.p2tr));
		const key = Buffer.from(own.publicKey, 'hex');
		const script =
			key.length === 33
				? payments.p2tr({
						internalPubkey: key.subarray(1),
						network: this.network
					}).output
				: undefined;
		if (
			!script ||
			!address.toOutputScript(own.address, this.network).equals(script)
		)
			throw new TapError(
				BeignetErrorCode.Key,
				'the wallet taproot address does not match its public key'
			);
		return key;
	}
	/**
	 * The wallet's own taproot outputs of a transaction, as outputs that
	 * carry no assets. Built from public keys only.
	 */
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
	/** Runs before fundingAttempt, so a refused rate leaves any reservation as it was. */
	private checkFeeRate(feeRate: number): void {
		if (
			typeof feeRate !== 'number' ||
			!Number.isFinite(feeRate) ||
			feeRate <= 0
		)
			throw new TapError(
				BeignetErrorCode.Fee,
				`fee rate ${feeRate} is not a positive sat/vB value`
			);
		if (feeRate > this.maxFeeRate)
			throw new TapError(
				BeignetErrorCode.Fee,
				`fee rate ${feeRate} sat/vB is above the ${this.maxFeeRate} sat/vB limit`
			);
	}
	async fundGenesis(
		req: tapgarden.FundGenesisRequest
	): Promise<tapgarden.FundedGenesis> {
		this.checkFeeRate(req.feeRate);
		return this.fundingAttempt(req.reservationId, async () => {
			const key = await this.keys.deriveNextKey(
				tapgarden.TAPROOT_ASSETS_KEY_FAMILY
			);
			const placeholder = payments.p2tr({
				internalPubkey: key.pubKey.subarray(1),
				network: this.network
			});
			const { psbt, fee } = await this.fundOutputs(
				[{ pkScript: placeholder.output!, value: req.anchorValue }],
				req.feeRate,
				0,
				0,
				req.reservationId!,
				req.maxFee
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
				p2trOutputs: this.p2trOutputs(psbt, 1),
				fee: BigInt(fee),
				vsize: estimateVsize(psbt)
			};
		});
	}
	private async fundOutputs(
		outputs: proof.TxOut[],
		feeRate: number,
		anchorValue = 0,
		extraFee: number,
		reservationId: string,
		maxFee?: bigint,
		/** Set for a channel's funding and for its reclaim: native witness coins only. */
		channel?: 'funding' | 'reclaim'
	): Promise<{ psbt: Psbt; fee: number }> {
		const nativeWitnessOnly = channel !== undefined;
		// The lock still matters: it keeps an ordinary send from selecting the
		// same coins before they are frozen below.
		return this.wallet.withSendLock(async () => {
			// Beignet rejects fees above half the send amount. Fund a larger
			// temporary output, then return the excess to wallet change before
			// signing. That bypasses Beignet's check, so maxFee replaces it below.
			const total = outputs.reduce((sum, output) => sum + sat(output.value), 0);
			const padding = Math.max(
				0,
				Math.ceil(feeRate * 2000) - total,
				// A channel's funding also pads by the anchors' extra fee beyond
				// their value (TF1), so a largest-first pick never leaves a
				// negative refund while other coins would pay it.
				channel === 'funding' ? extraFee - anchorValue : 0
			);
			const txs = outputs.map((o, i) => ({
				address: address.fromOutputScript(o.pkScript, this.network),
				amount: sat(o.value) + (i === 0 ? padding : 0)
			}));
			const tag = fundingTag(reservationId);
			const key = (u: { tx_hash: string; tx_pos: number }): string =>
				`${u.tx_hash}:${u.tx_pos}`;
			const frozen = this.wallet.listFrozenUtxos();
			const reserved = new Set(
				frozen.filter((u) => u.freezeTag === tag).map(key)
			);
			const blocked = new Set(frozen.map(key));
			// A retry reuses its own reserved coins, and only those.
			const spendable = this.wallet
				.listUtxos()
				.filter((u) =>
					reserved.size ? reserved.has(key(u)) : !blocked.has(key(u))
				);
			// The funding of a channel takes native witness coins only, and
			// leaves every other kind where it is.
			const native = (u: { address: string }): boolean =>
				isWitnessProgram(address.toOutputScript(u.address, this.network));
			const inputs = nativeWitnessOnly ? spendable.filter(native) : spendable;
			/** Said when those coins do not suffice, with what the caller needs for a sentence. */
			const short = (cause?: unknown): TapError => {
				const held = (coins: { value: number }[]): bigint =>
					BigInt(coins.reduce((sum, u) => sum + u.value, 0));
				const eligibleSatoshis = held(inputs);
				const otherSatoshis = held(spendable.filter((u) => !native(u)));
				// The outputs, and the fee of a transaction that spends every
				// such coin to them and to one change output.
				const neededSatoshis = BigInt(
					txs.reduce((sum, o) => sum + o.amount, 0) +
						Math.ceil(
							(11 + 68 * Math.max(1, inputs.length) + 43 * (txs.length + 1)) *
								feeRate
						)
				);
				return new TapError(
					BeignetLightningErrorCode.FundingInputs,
					(channel === 'reclaim'
						? `the coins set aside for the funding hold ${eligibleSatoshis} sats, and spending them back at this fee rate needs about ${neededSatoshis}`
						: `the wallet holds ${eligibleSatoshis} sats on coins that can fund a channel (native witness: P2WPKH, P2TR), and this funding needs about ${neededSatoshis}`) +
						(otherSatoshis > 0n
							? `; ${otherSatoshis} more sats are on coins of other address types, which cannot be used`
							: ''),
					{
						details: { eligibleSatoshis, neededSatoshis, otherSatoshis },
						...(cause === undefined ? {} : { cause })
					}
				);
			};
			if (nativeWitnessOnly && !inputs.length) throw short();
			if (reserved.size && spendable.length !== reserved.size)
				throw new TapError(
					BeignetErrorCode.Funding,
					'reserved fee input is no longer available'
				);
			if (!inputs.length)
				throw new TapError(
					BeignetErrorCode.Funding,
					'wallet has no spendable fee input'
				);
			const changeTo = unwrap(await this.wallet.getChangeAddress());
			const targets = txs.map((o, index) => ({
				address: o.address,
				value: o.amount,
				index
			}));
			/**
			 * One selection over `coins` in `preference`'s order, built and held
			 * to both fee limits. Nothing is frozen yet, so a refusal here
			 * leaves no reservation behind.
			 */
			const fund = async (
				coins: typeof inputs,
				preference: ECoinSelectPreference
			): Promise<{ psbt: Psbt; fee: number }> => {
				const picked = this.wallet.transaction.autoCoinSelect({
					inputs: coins,
					outputs: targets,
					changeAddress: changeTo.address,
					satsPerByte: feeRate,
					coinSelectPreference: preference
				});
				if (nativeWitnessOnly && picked.isErr()) throw short(picked.error);
				const selection = unwrap(picked);
				// Built from explicit data rather than through buildPsbt, which resets
				// the wallet's one shared staged send and so wipes a send the host is
				// still composing.
				const original = unwrap(
					await this.wallet.transaction.createUnsignedPsbt({
						transactionData: {
							...STAGED_SEND_DEFAULTS,
							tags: [],
							inputs: selection.inputs,
							outputs: targets,
							// Selection prices at the raw rate, so a fractional rate gives a
							// fractional fee and change that is not a whole satoshi.
							fee: Math.ceil(selection.fee),
							satsPerByte: feeRate,
							changeAddress: changeTo.address
						},
						shuffleOutputs: false,
						// Unreserved coins are checked again for a freeze made meanwhile.
						spendFrozen: reserved.size > 0
					})
				);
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
					// A channel's funding never leaves a negative refund (its
					// padding), so a change below 330 sat here is one a pick of
					// the fewest coins left small, not a shortfall: the fee takes
					// it, and no other coin is spent for it.
					if (
						value < 330 &&
						value >= 0 &&
						i === changeIndex &&
						channel === 'funding'
					)
						return;
					if (value < 330)
						throw nativeWitnessOnly
							? short()
							: new TapError(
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
						throw nativeWitnessOnly
							? short()
							: new TapError(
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
								tapInternalKey: root
									.derivePath(change.path)
									.publicKey.subarray(1)
							});
						} else psbt.addOutput({ script, value: changeValue });
					}
				}
				// anchorValue counts the asset inputs, which are not in this PSBT.
				const fee =
					psbt.txInputs.reduce((sum, _, i) => sum + spentValue(psbt, i), 0) +
					anchorValue -
					psbt.txOutputs.reduce((sum, o) => sum + o.value, 0);
				if (fee > this.maxFee)
					throw new TapError(
						BeignetErrorCode.Fee,
						`fee of ${fee} sat is above the ${this.maxFee} sat limit`
					);
				// The caller's own ceiling for this transaction. Nothing is frozen
				// yet, so refusing here leaves no reservation behind.
				if (maxFee !== undefined && BigInt(fee) > maxFee)
					throw new TapError(
						WalletErrorCode.FeeAboveLimit,
						`fee of ${fee} sat is above the ${maxFee} sat limit`
					);
				return { psbt, fee };
			};
			// Which coins (TF1, G-A). A channel's fresh funding takes the fewest
			// that pay, largest first, whatever the wallet prefers: from the
			// confirmed coins (a listed height above 0), and from every coin
			// only when those are too few or pay only past a fee limit. Both
			// passes select from the one read above. A retry or a reclaim
			// spends every coin it reserved. Anything else, an ordinary
			// retry included, keeps the wallet's preference.
			let funded: { psbt: Psbt; fee: number } | undefined;
			if (channel === 'funding' && !reserved.size) {
				const confirmed = inputs.filter((u) => u.height > 0);
				if (confirmed.length)
					try {
						funded = await fund(confirmed, ECoinSelectPreference.large);
					} catch (error) {
						if (!selectsAgain(error)) throw error;
					}
				funded ??= await fund(inputs, ECoinSelectPreference.large);
			} else
				funded = await fund(
					inputs,
					channel !== undefined && reserved.size > 0
						? ECoinSelectPreference.consolidate
						: this.wallet.coinSelectPreference
				);
			const { psbt, fee } = funded;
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
			return { psbt, fee };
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
		reservationId?: string,
		limits: tapfreighter.FundingLimits = {}
	): Promise<tapfreighter.FundedTransfer> {
		this.checkFeeRate(feeRate);
		return this.fundingAttempt(reservationId, async () => {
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
			const { psbt: walletPsbt, fee } = await this.fundOutputs(
				template.tx.txOut,
				feeRate,
				sat(anchorValue),
				Math.ceil(60 * template.inputs.length * feeRate),
				reservationId!,
				limits.maxFee,
				limits.nativeWitnessOnly === true ? 'funding' : undefined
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
				template: { ...template, tx, outputs },
				fee: BigInt(fee),
				vsize: estimateVsize(combined)
			};
		});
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
	/**
	 * Every coin of the Bitcoin wallet's last scan, frozen or not (#2151
	 * T4b1): its outpoint (display order), output script, value and height,
	 * 0 while unconfirmed. `frozen` is the reservation id when every frozen
	 * entry of the coin carries one funding tag, as `ownsFeeCoin` reads a
	 * reservation's coin, and `'other'` for any other frozen entry: an
	 * anchor's protection, another freezer's tag, or two reservations. A
	 * conversion cancel chooses the coins it adds from this, so it reads
	 * the heights and freezes no other member lists. The scan is the last
	 * one: a coin spent since may still be listed, which the caller checks
	 * on the chain before it spends one.
	 */
	async walletCoins(): Promise<
		{
			txid: string;
			vout: number;
			script: Buffer;
			value: bigint;
			height: number;
			frozen?: string;
		}[]
	> {
		const frozen = this.wallet.listFrozenUtxos();
		return this.wallet.listUtxos().map((u) => {
			const rows = frozen.filter(
				(f) => f.tx_hash === u.tx_hash && f.tx_pos === u.tx_pos
			);
			const tag = rows[0]?.freezeTag;
			const owner = !rows.length
				? undefined
				: typeof tag === 'string' &&
					  tag.length > FEE_TAG.length &&
					  tag.startsWith(FEE_TAG) &&
					  rows.every((f) => f.freezeTag === tag)
					? tag.slice(FEE_TAG.length)
					: 'other';
			return {
				txid: u.tx_hash,
				vout: u.tx_pos,
				script: address.toOutputScript(u.address, this.network),
				value: BigInt(u.value),
				height: u.height,
				...(owner !== undefined && { frozen: owner })
			};
		});
	}
	/** Reserve exact local Bitcoin inputs and retain their wallet derivations for a splice PSBT. */
	checkReservedSpliceBitcoin(base64: string): void {
		this.checkFunding(Psbt.fromBase64(base64, { network: this.network }));
	}
	async reserveSpliceBitcoin(
		reservationId: string,
		inputs: readonly {
			hash: Buffer;
			index: number;
			script: Buffer;
			value: bigint;
		}[]
	): Promise<string> {
		if (!inputs.length || inputs.length > 251)
			throw Error('Invalid local splice Bitcoin input count');
		const wanted = inputs.map((i) => ({
			hash: Buffer.from(i.hash),
			index: i.index,
			script: Buffer.from(i.script),
			value: i.value
		}));
		const coins = wanted.map(inputPoint);
		if (new Set(coins).size !== coins.length)
			throw Error('Duplicate local splice Bitcoin input');
		return this.fundingAttempt(reservationId, () =>
			this.wallet.withSendLock(async () => {
				const tag = fundingTag(reservationId);
				const root = unwrap(await this.wallet.getBip32Interface());
				const psbt = new Psbt({ network: this.network });
				for (const [n, input] of wanted.entries()) {
					const txid = Buffer.from(input.hash).reverse().toString('hex');
					const own = this.wallet
						.listUtxos()
						.find((u) => u.tx_hash === txid && u.tx_pos === input.index);
					if (
						!own ||
						BigInt(own.value) !== input.value ||
						!address
							.toOutputScript(own.address, this.network)
							.equals(input.script)
					)
						throw Error(
							'Splice Bitcoin input differs from the local wallet UTXO'
						);
					const pub = root.derivePath(own.path).publicKey;
					if (pub.toString('hex') !== own.publicKey)
						throw Error('Splice Bitcoin input has no matching local key');
					const bip86 = payments
						.p2tr({ internalPubkey: pub.subarray(1), network: this.network })
						.output!.equals(input.script);
					if (
						!bip86 &&
						!payments
							.p2wpkh({ pubkey: pub, network: this.network })
							.output!.equals(input.script)
					)
						throw Error('Splice requires an owned native witness input');
					psbt.addInput({
						hash: input.hash,
						index: input.index,
						sequence: 0xfffffffd,
						witnessUtxo: { script: input.script, value: sat(input.value) },
						...(bip86
							? {
									tapInternalKey: pub.subarray(1),
									tapBip32Derivation: [
										{
											path: own.path,
											masterFingerprint: root.fingerprint,
											pubkey: pub.subarray(1),
											leafHashes: []
										}
									]
								}
							: {
									bip32Derivation: [
										{
											path: own.path,
											masterFingerprint: root.fingerprint,
											pubkey: pub
										}
									]
								})
					});
					const claim = unwrap(
						await this.wallet.freezeUtxoIfUnfrozen({
							txid,
							vout: input.index,
							tag
						})
					);
					if (!claim.created && !this.ownsFeeCoin(coins[n], tag))
						throw Error('Splice Bitcoin input was reserved elsewhere');
				}
				psbt.addUnknownKeyValToGlobal({
					key: FUNDING_KEY,
					value: Buffer.from(JSON.stringify({ id: reservationId, coins }))
				});
				this.checkFunding(psbt);
				return psbt.toBase64();
			})
		);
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
	// A PSBT that fails here can never be signed, so the flows fund again.
	private checkFunding(psbt: Psbt): void {
		const record = psbt.data.globalMap.unknownKeyVals?.find((v) =>
			v.key.equals(FUNDING_KEY)
		);
		if (!record)
			throw new TapError(
				WalletErrorCode.FundingLost,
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
				WalletErrorCode.FundingLost,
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
	/**
	 * A transaction that spends Bitcoin reserved under `reservationId` back
	 * to this wallet at `feeRate`, signed and not broadcast. It conflicts
	 * with whatever else spends those coins, which is its use: the way out
	 * for a funding transaction that will not confirm. The coins stay
	 * reserved. Only those coins are spent: when they do not hold the fee
	 * at `feeRate`, the refusal is `ERR_BEIGNET_LN_FUNDING_INPUTS` with the
	 * same `details` as a funding they do not suffice for.
	 */
	async reclaimFunding(
		reservationId: string,
		feeRate: number
	): Promise<{ transaction: proof.MsgTx; fee: bigint }> {
		this.checkFeeRate(feeRate);
		const tag = fundingTag(reservationId);
		if (!this.wallet.listFrozenUtxos().some((u) => u.freezeTag === tag))
			throw new TapError(
				BeignetErrorCode.Funding,
				'no Bitcoin input of this wallet is reserved under that reservation'
			);
		const to = unwrap(await this.wallet.getChangeAddress());
		const { psbt, fee } = await this.fundOutputs(
			[
				{
					pkScript: address.toOutputScript(to.address, this.network),
					value: 1000n
				}
			],
			feeRate,
			0,
			0,
			reservationId,
			undefined,
			// The coins of a channel's funding are native witness coins, and
			// nothing else is reached for when they do not hold the fee.
			'reclaim'
		);
		return {
			transaction: await this.signTransfer(psbt.toBase64()),
			fee: BigInt(fee)
		};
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
	/**
	 * Anchors pay to keys on the TAP derivation path, which Beignet's address
	 * scan does not cover, so the wallet normally never lists them and cannot
	 * spend them. The freeze only matters for a wallet that does see one.
	 */
	async protectAnchor(anchorOutPoint: string): Promise<void> {
		const point = outpoint(anchorOutPoint);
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
