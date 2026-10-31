import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { lightning, keys } from 'ts-tap';

export interface NativeAssetTowerFeeSponsorship {
	/** Selects bounded P2WPKH fee coins. Their entire value pays fees, with no change. Reservations must survive restart. */
	fundingProvider: Pick<
		native.node.IFundingProvider,
		'selectFeeBumpInputs' | 'releaseInputPledges' | 'pledgeTransactionInputs'
	> & {
		supportsFixedOutputFees?(): boolean;
		retireFixedOutputFeeAction?(feeActionId: string): Promise<void>;
		restoreFeeBumpInputs?(
			inputs: readonly {
				prevTx: Buffer;
				prevOutputIndex: number;
				sequence: number;
			}[]
		): Promise<native.channel.ISpliceWalletInput[]>;
	};
	feeRatePerVbyte: number;
	maxFeeSatoshis: bigint;
	/** Lifetime cap, including every unfinished sponsorship reservation. */
	maxTotalFeeSatoshis: bigint;
}

type Sweep = Omit<
	native.watchtower.IAuxiliaryJusticePackage['sweeps'][number],
	'feeSponsorship'
> & {
	feeSponsorship?: {
		type: 'all-anyonecanpay';
		prevoutScript: string;
		prevoutValue: string;
	};
};
interface FeeInput {
	previous: string;
	index: number;
	sequence: number;
}
interface Prepared {
	version: 2;
	template: string;
	parent: string;
	auxiliaryData: string;
	feeRate: number;
	reservedFee: string;
	/** Signed attempts and unfinished signing intents retain their fee coin leases. */
	intents: { transaction: string; inputs: FeeInput[] }[];
	transaction?: string;
	fee?: string;
}

interface FeeAction {
	version: 1;
	feeActionId: string;
	parent: string;
	parentTransaction?: string;
	index: number;
	resolution?: { height: number; blockHash: string; transaction: string };
	retired?: boolean;
	complete?: boolean;
}

/** Durable fee sponsorship for a validated, independently signed tower template. */
export class AssetTowerSponsor {
	private readonly running = new Map<
		string,
		{ template: string; payload?: string; promise: Promise<Buffer | undefined> }
	>();
	private readonly pending = new Map<string, Prepared>();
	constructor(
		private readonly options: NativeAssetTowerFeeSponsorship,
		private readonly store: lightning.LightningStore,
		private readonly prefix: string,
		private readonly closed: () => boolean
	) {
		if (
			typeof options.fundingProvider.selectFeeBumpInputs !== 'function' ||
			(options.fundingProvider.supportsFixedOutputFees?.() === true &&
				typeof options.fundingProvider.retireFixedOutputFeeAction !==
					'function') ||
			typeof options.fundingProvider.pledgeTransactionInputs !== 'function' ||
			typeof options.fundingProvider.restoreFeeBumpInputs !== 'function' ||
			(options.fundingProvider.releaseInputPledges !== undefined &&
				typeof options.fundingProvider.releaseInputPledges !== 'function') ||
			!Number.isFinite(options.feeRatePerVbyte) ||
			options.feeRatePerVbyte <= 0 ||
			options.feeRatePerVbyte > 10000 ||
			typeof options.maxFeeSatoshis !== 'bigint' ||
			options.maxFeeSatoshis < 1n ||
			typeof options.maxTotalFeeSatoshis !== 'bigint' ||
			options.maxTotalFeeSatoshis < options.maxFeeSatoshis
		)
			throw new Error('Invalid asset tower fee sponsorship policy');
		if (
			store.transaction((tx) => tx.keys(prefix + 'action/').length) &&
			typeof options.fundingProvider.retireFixedOutputFeeAction !== 'function'
		)
			throw new Error('Retained tower fee actions require retirement support');
	}
	private actionKey(key: string): string {
		return this.prefix + 'action/' + key.slice(this.prefix.length);
	}
	private matchesActionSpend(
		action: FeeAction,
		transaction: bitcoin.Transaction
	): boolean {
		const parent = action.parentTransaction
			? bitcoin.Transaction.fromHex(action.parentTransaction)
			: undefined;
		return transaction.ins.some(
			(input) =>
				(Buffer.from(input.hash).reverse().toString('hex') === action.parent &&
					input.index === action.index) ||
				(!!parent &&
					transaction.getId() !== action.parent &&
					parent.ins.some(
						(source) =>
							source.hash.equals(input.hash) && source.index === input.index
					))
		);
	}
	private candidateActions(
		tx: lightning.LightningStoreTransaction,
		transaction: bitcoin.Transaction
	): string[] {
		const found = new Set<string>();
		for (const input of transaction.ins) {
			const point =
				Buffer.from(input.hash).reverse().toString('hex') + '/' + input.index;
			const direct = this.prefix + 'action/' + point;
			if (tx.get(direct)) found.add(direct);
			for (const key of tx.keys(this.prefix + 'funding/' + point + '/'))
				found.add(tx.get(key)!);
		}
		return [...found];
	}
	private readAction(raw: string, key: string): FeeAction {
		const action = JSON.parse(raw) as FeeAction;
		if (
			action.version !== 1 ||
			!/^asset-tower:[0-9a-f]{64}$/.test(action.feeActionId) ||
			!/^[0-9a-f]{64}$/.test(action.parent) ||
			!Number.isSafeInteger(action.index) ||
			action.index < 0 ||
			action.index > 0xffffffff ||
			(action.retired !== undefined && typeof action.retired !== 'boolean') ||
			(action.complete !== undefined && typeof action.complete !== 'boolean') ||
			(action.retired && !action.resolution) ||
			(action.complete && !action.retired)
		)
			throw new Error('Corrupt tower fee action');
		const preparedKey = this.prefix + action.parent + '/' + action.index;
		if (
			key !== this.actionKey(preparedKey) ||
			action.feeActionId !==
				'asset-tower:' +
					bitcoin.crypto.sha256(Buffer.from(preparedKey)).toString('hex')
		)
			throw new Error('Tower fee action identity changed');
		if (action.parentTransaction) {
			const parent = bitcoin.Transaction.fromHex(action.parentTransaction);
			if (parent.getId() !== action.parent || parent.ins.length !== 1)
				throw new Error('Corrupt tower action funding source');
		}
		if (action.resolution) {
			const resolution = action.resolution;
			if (
				!Number.isSafeInteger(resolution.height) ||
				resolution.height < 0 ||
				!/^[0-9a-f]{64}$/i.test(resolution.blockHash) ||
				!this.matchesActionSpend(
					action,
					bitcoin.Transaction.fromHex(resolution.transaction)
				)
			)
				throw new Error('Corrupt tower fee resolution');
		}
		return action;
	}
	private preparedKeys(tx: lightning.LightningStoreTransaction): string[] {
		return tx
			.keys(this.prefix)
			.filter(
				(key) =>
					!key.startsWith(this.prefix + 'action/') &&
					!key.startsWith(this.prefix + 'funding/')
			);
	}
	hasSourceSpend(transaction: bitcoin.Transaction): boolean {
		return this.store.transaction((tx) =>
			this.candidateActions(tx, transaction).some((key) => {
				const action = this.readAction(tx.get(key)!, key);
				return !action.complete && this.matchesActionSpend(action, transaction);
			})
		);
	}
	/** Only the confirmed block scanner supplies candidates, never mempool observations. */
	noteConfirmedSpend(
		transaction: bitcoin.Transaction,
		height: number,
		blockHash: string
	): void {
		this.store.transaction((tx) => {
			for (const key of this.candidateActions(tx, transaction)) {
				const action = this.readAction(tx.get(key)!, key);
				if (action.complete || !this.matchesActionSpend(action, transaction))
					continue;
				action.resolution = {
					height,
					blockHash,
					transaction: transaction.toHex()
				};
				tx.put(key, JSON.stringify(action));
			}
		});
	}
	/** Revalidate canonical inclusion and depth before the durable retirement barrier. */
	async retireFinalized(
		verify: (
			resolution: NonNullable<FeeAction['resolution']>
		) => Promise<boolean>
	): Promise<void> {
		const entries = this.store.transaction((tx) =>
			tx.keys(this.prefix + 'action/')
		);
		for (const key of entries) {
			if (this.closed()) return;
			const action = this.store.transaction((tx) =>
				this.readAction(tx.get(key)!, key)
			);
			if (
				action.complete ||
				!action.resolution ||
				this.running.has(this.prefix + action.parent + '/' + action.index)
			)
				continue;
			if (!(await verify(action.resolution))) continue;
			if (this.closed()) return;
			this.store.transaction((tx) =>
				tx.put(key, JSON.stringify({ ...action, retired: true }))
			);
			await this.options.fundingProvider.retireFixedOutputFeeAction!(
				action.feeActionId
			);
			this.store.transaction((tx) =>
				tx.put(
					key,
					JSON.stringify({ ...action, retired: true, complete: true })
				)
			);
		}
	}
	private read(raw: string): Prepared {
		const record = JSON.parse(raw) as Prepared;
		if (
			record.version !== 2 ||
			!/^[0-9a-f]{64}$/.test(record.parent) ||
			!/^[1-9][0-9]*$/.test(record.reservedFee) ||
			!Number.isFinite(record.feeRate) ||
			record.feeRate <= 0 ||
			!Array.isArray(record.intents) ||
			record.intents.length > 4 ||
			!record.template ||
			!record.auxiliaryData ||
			(record.transaction && !record.fee)
		)
			throw new Error('Corrupt tower fee sponsorship journal');
		bitcoin.Transaction.fromHex(record.template);
		return record;
	}
	async renew(): Promise<void> {
		const records = this.store.transaction((tx) =>
			this.preparedKeys(tx)
				.filter((key) => {
					const action = tx.get(this.actionKey(key));
					return (
						!action || !this.readAction(action, this.actionKey(key)).retired
					);
				})
				.map((key) => this.read(tx.get(key)!))
		);
		const seen = new Set<string>();
		for (const record of records)
			for (const raw of [
				...record.intents.map((intent) => intent.transaction),
				...(record.transaction ? [record.transaction] : [])
			]) {
				if (this.closed()) return;
				if (!seen.has(raw)) {
					seen.add(raw);
					await this.options.fundingProvider.pledgeTransactionInputs!(raw);
				}
			}
	}
	prepare(
		parent: bitcoin.Transaction,
		sweep: Sweep,
		available: () => Promise<boolean>
	): Promise<Buffer | undefined> {
		const template = bitcoin.Transaction.fromHex(sweep.transaction);
		const key = this.prefix + parent.getId() + '/' + template.ins[0].index;
		const existing = this.running.get(key);
		if (existing) {
			if (
				existing.template !== sweep.transaction ||
				existing.payload !== sweep.auxiliaryData
			)
				return Promise.reject(
					new Error('Conflicting concurrent tower sponsorship')
				);
			return existing.promise;
		}
		const promise = this.run(key, parent, sweep, available).finally(() => {
			this.running.delete(key);
			this.store.transaction((tx) => {
				const raw = tx.get(key);
				if (raw) {
					const value = this.read(raw);
					if (
						!value.transaction &&
						!value.intents.length &&
						!tx.get(this.actionKey(key))
					)
						tx.remove(key);
				}
			});
		});
		this.running.set(key, {
			template: sweep.transaction,
			payload: sweep.auxiliaryData,
			promise
		});
		return promise;
	}
	private build(
		record: Prepared,
		sweep: Sweep,
		walletInputs: native.channel.ISpliceWalletInput[],
		beforeSigning?: (transaction: bitcoin.Transaction) => void
	): {
		tx: bitcoin.Transaction;
		txid: string;
		auxiliaryData: Buffer;
		feeSatoshis: bigint;
	} {
		const tx = bitcoin.Transaction.fromHex(record.template);
		const signature = tx.ins[0]?.witness[0];
		if (
			sweep.feeSponsorship?.type !== 'all-anyonecanpay' ||
			tx.ins.length !== 1 ||
			tx.outs.length !== 1 ||
			signature?.length !== 65 ||
			signature[64] !== 0x81 ||
			BigInt(sweep.feeSponsorship.prevoutValue) !== BigInt(tx.outs[0].value)
		)
			throw new Error(
				'Tower sponsorship requires a fixed-output ALL|ANYONECANPAY template'
			);
		if (!walletInputs.length || walletInputs.length > 64)
			throw new Error('Invalid tower fee input count');
		const outpoints = new Set([
			`${tx.ins[0].hash.toString('hex')}:${tx.ins[0].index}`
		]);
		const previous = walletInputs.map((input) => {
			const transaction = bitcoin.Transaction.fromBuffer(input.prevTx);
			const output = transaction.outs[input.prevOutputIndex];
			const point = `${transaction.getHash().toString('hex')}:${
				input.prevOutputIndex
			}`;
			if (
				!output ||
				input.value <= 0n ||
				input.value > BigInt(Number.MAX_SAFE_INTEGER) ||
				BigInt(output.value) !== input.value ||
				output.script.length !== 22 ||
				output.script[0] !== 0 ||
				output.script[1] !== 20 ||
				outpoints.has(point) ||
				!Number.isInteger(input.sequence) ||
				input.sequence < 0 ||
				input.sequence > 0xffffffff
			)
				throw new Error('Invalid tower P2WPKH fee input');
			outpoints.add(point);
			tx.addInput(transaction.getHash(), input.prevOutputIndex, input.sequence);
			return output;
		});
		const fee = walletInputs.reduce((sum, input) => sum + input.value, 0n);
		if (fee > BigInt(record.reservedFee))
			throw new Error('Tower fee inputs exceed the no-change fee budget');
		walletInputs.forEach((_input, index) =>
			tx.setWitness(index + 1, [Buffer.alloc(73), Buffer.alloc(33)])
		);
		if (fee < BigInt(Math.ceil(tx.virtualSize() * record.feeRate)))
			throw new Error('Insufficient no-change tower fee inputs');
		beforeSigning?.(tx);
		const allocation = tx.getId();
		walletInputs.forEach((input, index) => {
			const existing = tx.ins.map((entry) =>
				entry.witness.map((item) => Buffer.from(item))
			);
			const witness = input.signWitness(tx, index + 1, input.value);
			if (
				tx.getId() !== allocation ||
				tx.ins.some(
					(entry, offset) =>
						existing[offset].length !== entry.witness.length ||
						existing[offset].some(
							(item, position) => !item.equals(entry.witness[position])
						)
				)
			)
				throw new Error('Tower fee signer changed the signed allocation');
			if (
				witness.length !== 2 ||
				witness[1].length !== 33 ||
				!bitcoin.crypto
					.hash160(witness[1])
					.equals(previous[index].script.subarray(2))
			)
				throw new Error('Invalid tower fee witness');
			const decoded = bitcoin.script.signature.decode(witness[0]);
			const script = bitcoin.payments.p2pkh({ pubkey: witness[1] }).output!;
			const digest = tx.hashForWitnessV0(
				index + 1,
				script,
				Number(input.value),
				bitcoin.Transaction.SIGHASH_ALL
			);
			if (
				decoded.hashType !== bitcoin.Transaction.SIGHASH_ALL ||
				!keys.ecc.verify(digest, witness[1], decoded.signature)
			)
				throw new Error('Invalid tower fee signature');
			tx.setWitness(index + 1, witness);
		});
		if (fee < BigInt(Math.ceil(tx.virtualSize() * record.feeRate)))
			throw new Error('Tower fee witness exceeds its funded budget');
		return {
			tx,
			txid: tx.getId(),
			auxiliaryData: Buffer.from(record.auxiliaryData, 'hex'),
			feeSatoshis: fee
		};
	}
	private restore(record: Prepared, sweep: Sweep): Buffer {
		const transaction = bitcoin.Transaction.fromHex(record.transaction!);
		const intent = record.intents[record.intents.length - 1];
		if (!intent || transaction.ins.length !== intent.inputs.length + 1)
			throw new Error('Corrupt funded tower fee inputs');
		const inputs = intent.inputs.map(
			(input, offset): native.channel.ISpliceWalletInput => {
				const previous = bitcoin.Transaction.fromHex(input.previous);
				return {
					prevTx: previous.toBuffer(),
					prevOutputIndex: input.index,
					value: BigInt(previous.outs[input.index].value),
					sequence: input.sequence,
					confirmed: true,
					signWitness: () =>
						transaction.ins[offset + 1].witness.map((item) => Buffer.from(item))
				};
			}
		);
		const checked = this.build(record, sweep, inputs);
		if (
			checked.tx.toHex() !== record.transaction ||
			checked.feeSatoshis.toString() !== record.fee ||
			checked.feeSatoshis > BigInt(record.reservedFee)
		)
			throw new Error('Corrupt funded tower remedy');
		return checked.tx.toBuffer();
	}
	private async run(
		key: string,
		parent: bitcoin.Transaction,
		sweep: Sweep,
		available: () => Promise<boolean>
	): Promise<Buffer | undefined> {
		if (
			sweep.feeSponsorship?.type !== 'all-anyonecanpay' ||
			!sweep.auxiliaryData
		)
			throw new Error('Tower remedy is not sponsor-ready');
		let record =
			this.pending.get(key) ??
			this.store.transaction((tx) => {
				const raw = tx.get(key);
				if (raw) return this.read(raw);
				const entries = this.preparedKeys(tx);
				if (entries.length >= 10000)
					throw new Error('Asset tower sponsorship journal is full');
				const charged = entries.reduce(
					(total, entry) =>
						total + BigInt(this.read(tx.get(entry)!).reservedFee),
					0n
				);
				if (
					charged + this.options.maxFeeSatoshis >
					this.options.maxTotalFeeSatoshis
				)
					throw new Error('Asset tower sponsorship budget exhausted');
				const value: Prepared = {
					version: 2,
					template: sweep.transaction,
					parent: parent.getId(),
					auxiliaryData: sweep.auxiliaryData!,
					feeRate: this.options.feeRatePerVbyte,
					reservedFee: this.options.maxFeeSatoshis.toString(),
					intents: []
				};
				tx.put(key, JSON.stringify(value));
				return value;
			});
		if (
			record.parent !== parent.getId() ||
			record.template !== sweep.transaction ||
			record.auxiliaryData !== sweep.auxiliaryData
		)
			throw new Error('Conflicting sponsored tower remedy');
		const automatic =
			this.options.fundingProvider.supportsFixedOutputFees?.() === true;
		const feeActionId =
			'asset-tower:' + bitcoin.crypto.sha256(Buffer.from(key)).toString('hex');
		const retired = this.store.transaction((tx) => {
			const actionKey = this.actionKey(key),
				raw = tx.get(actionKey);
			if (raw || automatic) {
				if (parent.ins.length !== 1)
					throw new Error('Tower action requires an exact funding source');
				for (const input of parent.ins)
					tx.put(
						this.prefix +
							'funding/' +
							Buffer.from(input.hash).reverse().toString('hex') +
							'/' +
							input.index +
							'/' +
							parent.getId() +
							'/' +
							bitcoin.Transaction.fromHex(record.template).ins[0].index,
						actionKey
					);
			}
			if (raw) {
				const action = this.readAction(raw, actionKey);
				if (action.feeActionId !== feeActionId)
					throw new Error('Tower fee action identity changed');
				if (!action.parentTransaction)
					tx.put(
						actionKey,
						JSON.stringify({ ...action, parentTransaction: parent.toHex() })
					);
				return !!action.retired;
			}
			if (automatic)
				tx.put(
					actionKey,
					JSON.stringify({
						version: 1,
						feeActionId,
						parent: parent.getId(),
						parentTransaction: parent.toHex(),
						index: bitcoin.Transaction.fromHex(record.template).ins[0].index
					} satisfies FeeAction)
				);
			return false;
		});
		if (retired) return undefined;
		if (record.transaction) {
			const raw = this.restore(record, sweep);
			this.store.transaction((tx) => tx.put(key, JSON.stringify(record)));
			this.pending.delete(key);
			await this.options.fundingProvider.pledgeTransactionInputs!(
				record.transaction
			);
			return this.closed() || !(await available()) ? undefined : raw;
		}
		if (this.closed() || !(await available())) return undefined;
		const intent = record.intents[record.intents.length - 1];
		if (intent)
			await this.options.fundingProvider.pledgeTransactionInputs!(
				intent.transaction
			);
		const selected: {
			inputs: native.channel.ISpliceWalletInput[];
			maxFeeSatoshis?: bigint;
		} = intent
			? {
					inputs: await this.options.fundingProvider.restoreFeeBumpInputs!(
						intent.inputs.map((input) => ({
							prevTx: Buffer.from(input.previous, 'hex'),
							prevOutputIndex: input.index,
							sequence: input.sequence
						}))
					)
			  }
			: await this.options.fundingProvider.selectFeeBumpInputs!(
					BigInt(
						Math.ceil(
							record.feeRate *
								(bitcoin.Transaction.fromHex(record.template).virtualSize() +
									69)
						)
					),
					Math.ceil(record.feeRate * 250),
					automatic
						? {
								fixedOutputs: true,
								feeActionId,
								maxFeeSatoshis: BigInt(record.reservedFee)
						  }
						: undefined
			  );
		if (
			intent &&
			(selected.inputs.length !== intent.inputs.length ||
				selected.inputs.some(
					(input, index) =>
						input.prevTx.toString('hex') !== intent.inputs[index].previous ||
						input.prevOutputIndex !== intent.inputs[index].index ||
						input.sequence !== intent.inputs[index].sequence
				))
		)
			throw new Error('Restored tower fee inputs changed');
		let signed = !!intent;
		try {
			if (
				automatic &&
				!intent &&
				(typeof selected.maxFeeSatoshis !== 'bigint' ||
					selected.maxFeeSatoshis < 1n)
			)
				throw new Error('Fixed-output fee provider omitted its action budget');
			if (selected.maxFeeSatoshis !== undefined) {
				if (
					typeof selected.maxFeeSatoshis !== 'bigint' ||
					selected.maxFeeSatoshis < 1n
				)
					throw new Error('Invalid provider fee budget');
				if (selected.maxFeeSatoshis < BigInt(record.reservedFee))
					record = {
						...record,
						reservedFee: selected.maxFeeSatoshis.toString()
					};
			}
			if (this.closed() || !(await available())) return undefined;
			const result = this.build(
				record,
				sweep,
				selected.inputs,
				(transaction) => {
					const total = selected.inputs.reduce(
						(sum, input) => sum + input.value,
						BigInt(sweep.feeSponsorship!.prevoutValue)
					);
					const fee =
						total -
						transaction.outs.reduce(
							(sum, output) => sum + BigInt(output.value),
							0n
						);
					if (fee > BigInt(record.reservedFee))
						throw new Error('Tower remedy exceeds its fee budget');
					if (intent) {
						if (transaction.toHex() !== intent.transaction)
							throw new Error('Restored tower signing intent changed');
					} else {
						record = {
							...record,
							intents: [
								...record.intents,
								{
									transaction: transaction.toHex(),
									inputs: selected.inputs.map((input) => ({
										previous: input.prevTx.toString('hex'),
										index: input.prevOutputIndex,
										sequence: input.sequence
									}))
								}
							]
						};
						this.store.transaction((tx) => tx.put(key, JSON.stringify(record)));
					}
					// An interrupted signing callback can have disclosed a fee signature.
					signed = true;
				}
			);
			record = {
				...record,
				transaction: result.tx.toHex(),
				fee: result.feeSatoshis.toString(),
				reservedFee: result.feeSatoshis.toString()
			};
			this.pending.set(key, record);
			this.store.transaction((tx) => tx.put(key, JSON.stringify(record)));
			this.pending.delete(key);
			await this.options.fundingProvider.pledgeTransactionInputs!(
				record.transaction!
			);
			return this.closed() || !(await available())
				? undefined
				: result.tx.toBuffer();
		} finally {
			if (!signed)
				await this.options.fundingProvider.releaseInputPledges?.(
					selected.inputs.map((input) => ({
						txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
						vout: input.prevOutputIndex
					}))
				);
		}
	}
}
