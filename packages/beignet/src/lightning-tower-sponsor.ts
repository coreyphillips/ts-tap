import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { lightning, keys } from 'ts-tap';
import { normalizeNativeAssetChildPayload } from './lightning-recovery';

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
	family?: string;
	familyBudget?: string;
}

export interface NativeAssetTowerChildAncestry {
	commitmentTransaction: bitcoin.Transaction;
	authority: native.watchtower.IAuxiliaryJusticeChild;
	prevoutScripts: readonly Buffer[];
	prevoutValues?: readonly number[];
	/** Trusted block-scanner evidence, rechecked before retaining canonical priority. */
	confirmation?: {
		height: number;
		blockHash: string;
		isCurrent: () => Promise<boolean>;
	};
}
interface ChildParent {
	transaction: string;
	prevoutScripts: string[];
	prevoutValues?: number[];
	confirmation?: { height: number; blockHash: string };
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
	child?: {
		commitmentTransaction: string;
		authority: native.watchtower.IAuxiliaryJusticeChild;
		parents: ChildParent[];
		budget: string;
		/** Cumulative signature exposure survives eviction of reconstructible variants. */
		feeInputs?: FeeInput[];
	};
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
		const child = /^child\/([0-9a-f]{64})\/[0-9a-f]{64}\/0$/.exec(
			key.slice(this.prefix.length)
		);
		if (child) return this.prefix + 'action/child/' + child[1];
		return this.prefix + 'action/' + key.slice(this.prefix.length);
	}
	private familyKey(id: string): string {
		return this.prefix + 'child/' + id;
	}
	private authenticateChild(
		parent: bitcoin.Transaction,
		ancestry: NativeAssetTowerChildAncestry
	): void {
		if (
			this.options.fundingProvider.supportsFixedOutputFees?.() !== true ||
			!native.watchtower.matchAuxiliaryJusticeChild(
				ancestry.commitmentTransaction,
				ancestry.authority,
				parent,
				ancestry.prevoutScripts,
				ancestry.prevoutValues
			)
		)
			throw new Error('Unauthenticated tower child sponsorship');
	}
	private indexAction(
		tx: lightning.LightningStoreTransaction,
		action: FeeAction,
		key: string
	): void {
		const sources: { hash: Buffer; index: number }[] = [];
		if (action.child) {
			const commitment = bitcoin.Transaction.fromHex(
				action.child.commitmentTransaction
			);
			sources.push(...commitment.ins, {
				hash: commitment.getHash(),
				index: action.child.authority.sourceOutputIndex
			});
			for (const parent of action.child.parents)
				sources.push({
					hash: bitcoin.Transaction.fromHex(parent.transaction).getHash(),
					index: 0
				});
		} else if (action.parentTransaction)
			sources.push(
				...bitcoin.Transaction.fromHex(action.parentTransaction).ins
			);
		for (const input of sources)
			tx.put(
				this.prefix +
					'funding/' +
					Buffer.from(input.hash).reverse().toString('hex') +
					'/' +
					input.index +
					'/' +
					bitcoin.crypto.sha256(Buffer.from(key)).toString('hex'),
				key
			);
	}
	private async confirmation(
		ancestry?: NativeAssetTowerChildAncestry
	): Promise<ChildParent['confirmation']> {
		const evidence = ancestry?.confirmation;
		if (!evidence) return undefined;
		if (
			!Number.isSafeInteger(evidence.height) ||
			evidence.height < 1 ||
			!/^[0-9a-f]{64}$/i.test(evidence.blockHash)
		)
			throw new Error('Invalid tower child confirmation');
		if (this.closed() || !(await evidence.isCurrent()))
			throw new Error('Tower child confirmation is no longer canonical');
		return { height: evidence.height, blockHash: evidence.blockHash };
	}
	private retainChild(
		tx: lightning.LightningStoreTransaction,
		key: string,
		action: FeeAction,
		parent: bitcoin.Transaction,
		ancestry: NativeAssetTowerChildAncestry,
		confirmation?: ChildParent['confirmation']
	): void {
		if (
			!action.child ||
			action.child.authority.id !== ancestry.authority.id ||
			bitcoin.Transaction.fromHex(
				action.child.commitmentTransaction
			).getId() !== ancestry.commitmentTransaction.getId()
		)
			throw new Error('Tower child family identity changed');
		if (confirmation) {
			for (const entry of action.child.parents) delete entry.confirmation;
			// A newly canonical child excludes every conflicting ancestor or
			// sibling-child resolution. A terminal spend of this child remains valid.
			if (
				action.resolution &&
				!bitcoin.Transaction.fromHex(action.resolution.transaction).ins.some(
					(input) => input.hash.equals(parent.getHash()) && input.index === 0
				)
			)
				delete action.resolution;
		}
		const existing = action.child.parents.find(
			(entry) =>
				bitcoin.Transaction.fromHex(entry.transaction).getId() ===
				parent.getId()
		);
		const value: ChildParent = {
			transaction: parent.toHex(),
			prevoutScripts: ancestry.prevoutScripts.map((script) =>
				script.toString('hex')
			),
			...(ancestry.prevoutValues
				? { prevoutValues: [...ancestry.prevoutValues] }
				: {}),
			...(confirmation ?? existing?.confirmation
				? { confirmation: confirmation ?? existing!.confirmation }
				: {})
		};
		if (existing) Object.assign(existing, value);
		else {
			if (action.child.parents.length >= 32) {
				const resolution = action.resolution
					? bitcoin.Transaction.fromHex(action.resolution.transaction)
					: undefined;
				const index = action.child.parents.findIndex(
					(entry) =>
						!entry.confirmation &&
						!resolution?.ins.some(
							(input) =>
								input.hash.equals(
									bitcoin.Transaction.fromHex(entry.transaction).getHash()
								) && input.index === 0
						)
				);
				if (index < 0) throw new Error('Tower canonical child cache is full');
				const removed = action.child.parents.splice(index, 1)[0];
				tx.remove(
					this.prefix +
						'funding/' +
						bitcoin.Transaction.fromHex(removed.transaction).getId() +
						'/0/' +
						bitcoin.crypto.sha256(Buffer.from(key)).toString('hex')
				);
			}
			action.child.parents.push(value);
		}
	}
	/** Retain authenticated intermediate movements even when their child output is already spent. */
	async observeChildParent(
		parent: bitcoin.Transaction,
		ancestry: NativeAssetTowerChildAncestry
	): Promise<void> {
		this.authenticateChild(parent, ancestry);
		const confirmation = await this.confirmation(ancestry);
		if (this.closed()) return;
		const key = this.prefix + 'action/child/' + ancestry.authority.id;
		this.store.transaction((tx) => {
			const raw = tx.get(key);
			if (!raw) return;
			const action = this.readAction(raw, key);
			if (action.retired) return;
			this.retainChild(tx, key, action, parent, ancestry, confirmation);
			this.indexAction(tx, action, key);
			tx.put(key, JSON.stringify(action));
		});
	}
	private matchesActionSpend(
		action: FeeAction,
		transaction: bitcoin.Transaction
	): boolean {
		if (action.child) {
			const commitment = bitcoin.Transaction.fromHex(
				action.child.commitmentTransaction
			);
			if (transaction.getId() === commitment.getId()) return false;
			if (
				transaction.ins.some((input) =>
					commitment.ins.some(
						(source) =>
							source.hash.equals(input.hash) && source.index === input.index
					)
				)
			)
				return true;
			if (
				transaction.ins.some(
					(input) =>
						input.hash.equals(commitment.getHash()) &&
						input.index === action.child!.authority.sourceOutputIndex
				)
			) {
				const expected = bitcoin.Transaction.fromHex(
					action.child.authority.childTemplate
				).outs[0];
				// A canonical fixed-output child is intermediate, including a fee variant not yet indexed.
				return (
					transaction.outs.length !== 1 ||
					transaction.outs[0].value !== expected.value ||
					!transaction.outs[0].script.equals(expected.script)
				);
			}
			return action.child.parents.some((parent) => {
				const hash = bitcoin.Transaction.fromHex(parent.transaction).getHash();
				return transaction.ins.some(
					(input) => input.hash.equals(hash) && input.index === 0
				);
			});
		}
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
		const preparedKey = action.child
			? this.familyKey(action.child.authority.id)
			: this.prefix + action.parent + '/' + action.index;
		if (
			key !==
				(action.child
					? this.prefix + 'action/child/' + action.child.authority.id
					: this.actionKey(preparedKey)) ||
			action.feeActionId !==
				'asset-tower:' +
					bitcoin.crypto.sha256(Buffer.from(preparedKey)).toString('hex')
		)
			throw new Error('Tower fee action identity changed');
		if (action.parentTransaction) {
			const parent = bitcoin.Transaction.fromHex(action.parentTransaction);
			if (
				parent.getId() !== action.parent ||
				(!action.child && parent.ins.length !== 1)
			)
				throw new Error('Corrupt tower action funding source');
		}
		if (action.child) {
			const child = action.child,
				commitment = bitcoin.Transaction.fromHex(child.commitmentTransaction);
			native.watchtower.validateAuxiliaryJusticeChild(
				commitment,
				child.authority
			);
			if (
				commitment.ins.length !== 1 ||
				action.index !== 0 ||
				!/^[1-9][0-9]*$/.test(child.budget) ||
				!Array.isArray(child.parents) ||
				!child.parents.length ||
				child.parents.length > 32
			)
				throw new Error('Corrupt tower child family');
			const seen = new Set<string>();
			let confirmed = 0;
			for (const entry of child.parents) {
				if (
					entry.confirmation &&
					(++confirmed > 1 ||
						!Number.isSafeInteger(entry.confirmation.height) ||
						entry.confirmation.height < 1 ||
						!/^[0-9a-f]{64}$/i.test(entry.confirmation.blockHash))
				)
					throw new Error('Corrupt tower child confirmation');
				const parent = bitcoin.Transaction.fromHex(entry.transaction);
				if (
					seen.has(parent.getId()) ||
					!native.watchtower.matchAuxiliaryJusticeChild(
						commitment,
						child.authority,
						parent,
						entry.prevoutScripts.map((script) => Buffer.from(script, 'hex')),
						entry.prevoutValues
					)
				)
					throw new Error('Corrupt tower child ancestry');
				seen.add(parent.getId());
			}
			const exposed = new Map<string, FeeInput>();
			for (const input of child.feeInputs ?? [])
				this.mergeFeeInput(exposed, input);
			if (this.feeInputValue(exposed) > BigInt(child.budget))
				throw new Error('Tower child fee exposure exceeds its budget');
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
	private mergeFeeInput(found: Map<string, FeeInput>, input: FeeInput): void {
		const parent = bitcoin.Transaction.fromHex(input.previous),
			output = parent.outs[input.index];
		if (
			!output ||
			output.value <= 0 ||
			output.script.length !== 22 ||
			output.script[0] !== 0 ||
			output.script[1] !== 20 ||
			!Number.isInteger(input.sequence) ||
			input.sequence < 0 ||
			input.sequence > 0xffffffff
		)
			throw new Error('Corrupt tower child fee input');
		const point = parent.getId() + ':' + input.index,
			existing = found.get(point);
		if (existing && existing.sequence !== input.sequence)
			throw new Error('Tower child family fee input changed');
		if (!existing) found.set(point, input);
	}
	private feeInputValue(inputs: Map<string, FeeInput>): bigint {
		return [...inputs.values()].reduce(
			(sum, input) =>
				sum +
				BigInt(
					bitcoin.Transaction.fromHex(input.previous).outs[input.index].value
				),
			0n
		);
	}
	private familyInputs(
		tx: lightning.LightningStoreTransaction,
		family: string
	): Map<string, FeeInput> {
		const found = new Map<string, FeeInput>();
		const actionKey = this.prefix + 'action/child/' + family,
			raw = tx.get(actionKey);
		if (raw)
			for (const input of this.readAction(raw, actionKey).child?.feeInputs ??
				[])
				this.mergeFeeInput(found, input);
		for (const key of this.preparedKeys(tx)) {
			const record = this.read(tx.get(key)!);
			if (record.family !== family) continue;
			for (const intent of record.intents)
				for (const input of intent.inputs) this.mergeFeeInput(found, input);
		}
		return found;
	}
	private compactFamily(
		tx: lightning.LightningStoreTransaction,
		family: string,
		canonical: boolean
	): void {
		const entries = this.preparedKeys(tx),
			members = entries.filter(
				(key) => this.read(tx.get(key)!).family === family
			);
		if (members.length < 32 && entries.length < 10000) return;
		const actionKey = this.prefix + 'action/child/' + family,
			raw = tx.get(actionKey);
		if (!raw) throw new Error('Asset tower sponsorship journal is full');
		const action = this.readAction(raw, actionKey);
		const protectedParents = new Set(
			canonical
				? []
				: action
						.child!.parents.filter((entry) => entry.confirmation)
						.map((entry) =>
							bitcoin.Transaction.fromHex(entry.transaction).getId()
						)
		);
		const evicted = members.find(
			(key) =>
				!this.pending.has(key) &&
				!protectedParents.has(this.read(tx.get(key)!).parent)
		);
		if (!evicted) throw new Error('Tower canonical child cache is full');
		// Preserve every possibly disclosed fee signature's input before removing
		// an old template. Authority plus authenticated ancestry can reconstruct it.
		const inputs = this.familyInputs(tx, family);
		if (this.feeInputValue(inputs) > BigInt(action.child!.budget))
			throw new Error('Tower child fee exposure exceeds its budget');
		action.child!.feeInputs = [...inputs.values()];
		tx.put(actionKey, JSON.stringify(action));
		tx.remove(evicted);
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
			const initial = this.store.transaction((tx) => tx.get(key)!);
			const action = this.readAction(initial, key);
			if (action.complete || !action.resolution || this.running.has(key))
				continue;
			if (!(await verify(action.resolution))) continue;
			if (this.closed()) return;
			const retained = this.store.transaction((tx) => {
				if (tx.get(key) !== initial || this.running.has(key)) return false;
				tx.put(key, JSON.stringify({ ...action, retired: true }));
				return true;
			});
			if (!retained) continue;
			await this.options.fundingProvider.retireFixedOutputFeeAction!(
				action.feeActionId
			);
			this.store.transaction((tx) => {
				const latest = this.readAction(tx.get(key)!, key);
				if (!latest.retired || latest.feeActionId !== action.feeActionId)
					throw new Error('Tower fee retirement changed during cleanup');
				tx.put(key, JSON.stringify({ ...latest, complete: true }));
			});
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
			(record.transaction && !record.fee) ||
			(record.family !== undefined &&
				(!/^[0-9a-f]{64}$/.test(record.family) ||
					!record.familyBudget ||
					!/^[1-9][0-9]*$/.test(record.familyBudget) ||
					BigInt(record.reservedFee) > BigInt(record.familyBudget)))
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
		const exposures = this.store.transaction((tx) =>
			tx
				.keys(this.prefix + 'action/child/')
				.map((key) => this.readAction(tx.get(key)!, key))
				.filter((action) => !action.retired)
				.map((action) => action.child!.feeInputs ?? [])
		);
		for (const inputs of exposures) {
			if (this.closed()) return;
			if (!inputs.length) continue;
			const reservation = new bitcoin.Transaction();
			for (const input of inputs)
				reservation.addInput(
					bitcoin.Transaction.fromHex(input.previous).getHash(),
					input.index,
					input.sequence
				);
			await this.options.fundingProvider.pledgeTransactionInputs!(
				reservation.toHex()
			);
		}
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
		available: () => Promise<boolean>,
		ancestry?: NativeAssetTowerChildAncestry
	): Promise<Buffer | undefined> {
		if (ancestry) this.authenticateChild(parent, ancestry);
		const template = bitcoin.Transaction.fromHex(sweep.transaction);
		if (
			ancestry &&
			(template.ins.length !== 1 ||
				template.ins[0].index !== 0 ||
				!template.ins[0].hash.equals(parent.getHash()))
		)
			throw new Error('Tower child remedy changed its source');
		if (ancestry) {
			const source = parent.outs[0],
				signature = template.ins[0].witness[0];
			if (
				template.ins[0].witness.length !== 1 ||
				signature?.length !== 65 ||
				signature[64] !== 0x81 ||
				sweep.feeSponsorship?.prevoutScript !== source.script.toString('hex') ||
				sweep.feeSponsorship.prevoutValue !== String(source.value) ||
				!keys.ecc.verifySchnorr(
					template.hashForWitnessV1(0, [source.script], [source.value], 0x81),
					source.script.subarray(2),
					signature.subarray(0, 64)
				)
			)
				throw new Error('Invalid tower child remedy authorization');
		}
		const key =
			(ancestry ? this.familyKey(ancestry.authority.id) + '/' : this.prefix) +
			parent.getId() +
			'/' +
			template.ins[0].index;
		const runningKey = this.actionKey(key);
		const existing = this.running.get(runningKey);
		if (existing) {
			if (
				existing.template !== sweep.transaction ||
				existing.payload !== sweep.auxiliaryData
			)
				return ancestry
					? existing.promise
							.catch(() => undefined)
							.then(() => this.prepare(parent, sweep, available, ancestry))
					: Promise.reject(
							new Error('Conflicting concurrent tower sponsorship')
					  );
			return existing.promise;
		}
		const promise = this.run(key, parent, sweep, available, ancestry).finally(
			() => {
				this.running.delete(runningKey);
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
			}
		);
		this.running.set(runningKey, {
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
		available: () => Promise<boolean>,
		ancestry?: NativeAssetTowerChildAncestry
	): Promise<Buffer | undefined> {
		if (
			sweep.feeSponsorship?.type !== 'all-anyonecanpay' ||
			!sweep.auxiliaryData
		)
			throw new Error('Tower remedy is not sponsor-ready');
		const confirmation = await this.confirmation(ancestry);
		if (this.closed()) return undefined;
		let record =
			this.pending.get(key) ??
			this.store.transaction((tx) => {
				const raw = tx.get(key);
				if (raw) return this.read(raw);
				if (ancestry)
					this.compactFamily(tx, ancestry.authority.id, !!confirmation);
				const entries = this.preparedKeys(tx);
				if (entries.length >= 10000)
					throw new Error('Asset tower sponsorship journal is full');
				const families = new Map<string, bigint>();
				let charged = 0n;
				for (const entry of entries) {
					const prior = this.read(tx.get(entry)!);
					if (prior.family)
						families.set(prior.family, BigInt(prior.familyBudget!));
					else charged += BigInt(prior.reservedFee);
				}
				// A global-cache eviction can replace this family's last Prepared row.
				// Its original lifetime charge survives independently in the action.
				if (ancestry && !families.has(ancestry.authority.id)) {
					const actionKey =
						this.prefix + 'action/child/' + ancestry.authority.id;
					const actionRaw = tx.get(actionKey);
					if (actionRaw)
						families.set(
							ancestry.authority.id,
							BigInt(this.readAction(actionRaw, actionKey).child!.budget)
						);
				}
				for (const budget of families.values()) charged += budget;
				const familyBudget = ancestry
					? families.get(ancestry.authority.id)
					: undefined;
				if (
					charged +
						(familyBudget === undefined ? this.options.maxFeeSatoshis : 0n) >
					this.options.maxTotalFeeSatoshis
				)
					throw new Error('Asset tower sponsorship budget exhausted');
				const value: Prepared = {
					version: 2,
					template: sweep.transaction,
					parent: parent.getId(),
					auxiliaryData: sweep.auxiliaryData!,
					feeRate: this.options.feeRatePerVbyte,
					reservedFee: (familyBudget ?? this.options.maxFeeSatoshis).toString(),
					...(ancestry
						? {
								family: ancestry.authority.id,
								familyBudget: (
									familyBudget ?? this.options.maxFeeSatoshis
								).toString()
						  }
						: {}),
					intents: []
				};
				tx.put(key, JSON.stringify(value));
				return value;
			});
		if (record.parent !== parent.getId())
			throw new Error('Conflicting sponsored tower remedy');
		if (
			record.template !== sweep.transaction ||
			record.auxiliaryData !== sweep.auxiliaryData
		) {
			const cached = bitcoin.Transaction.fromHex(record.template),
				signature = cached.ins[0]?.witness[0];
			if (
				!ancestry ||
				!normalizeNativeAssetChildPayload(
					Buffer.from(record.auxiliaryData, 'hex'),
					parent.getId()
				).equals(
					normalizeNativeAssetChildPayload(
						Buffer.from(sweep.auxiliaryData!, 'hex'),
						parent.getId()
					)
				) ||
				cached.getId() !==
					bitcoin.Transaction.fromHex(sweep.transaction).getId() ||
				cached.ins[0].witness.length !== 1 ||
				signature?.length !== 65 ||
				signature[64] !== 0x81 ||
				!keys.ecc.verifySchnorr(
					cached.hashForWitnessV1(
						0,
						[parent.outs[0].script],
						[parent.outs[0].value],
						0x81
					),
					parent.outs[0].script.subarray(2),
					signature.subarray(0, 64)
				)
			)
				throw new Error('Conflicting sponsored tower remedy');
			// The child txid and authorized allocation are unchanged. Preserve the
			// exact durable signed template and asset payload across witness variants.
			sweep = {
				...sweep,
				transaction: record.template,
				auxiliaryData: record.auxiliaryData
			};
		}
		const automatic =
			this.options.fundingProvider.supportsFixedOutputFees?.() === true;
		const feeActionId =
			'asset-tower:' +
			bitcoin.crypto
				.sha256(
					Buffer.from(ancestry ? this.familyKey(ancestry.authority.id) : key)
				)
				.toString('hex');
		const retired = this.store.transaction((tx) => {
			const actionKey = this.actionKey(key),
				raw = tx.get(actionKey);
			if ((raw || automatic) && !ancestry) {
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
				if (ancestry && !action.retired) {
					if (action.child?.budget !== record.familyBudget)
						throw new Error('Tower child family fee budget changed');
					this.retainChild(
						tx,
						actionKey,
						action,
						parent,
						ancestry,
						confirmation
					);
					this.indexAction(tx, action, actionKey);
					tx.put(actionKey, JSON.stringify(action));
				}
				if (!action.parentTransaction)
					tx.put(
						actionKey,
						JSON.stringify({ ...action, parentTransaction: parent.toHex() })
					);
				return !!action.retired;
			}
			if (automatic) {
				const action: FeeAction = {
					version: 1,
					feeActionId,
					parent: parent.getId(),
					parentTransaction: parent.toHex(),
					index: bitcoin.Transaction.fromHex(record.template).ins[0].index,
					...(ancestry
						? {
								child: {
									commitmentTransaction: ancestry.commitmentTransaction.toHex(),
									authority: ancestry.authority,
									budget: record.familyBudget!,
									parents: [
										{
											transaction: parent.toHex(),
											...(confirmation ? { confirmation } : {}),
											prevoutScripts: ancestry.prevoutScripts.map((script) =>
												script.toString('hex')
											),
											...(ancestry.prevoutValues
												? { prevoutValues: [...ancestry.prevoutValues] }
												: {})
										}
									]
								}
						  }
						: {})
				};
				this.readAction(JSON.stringify(action), actionKey);
				this.indexAction(tx, action, actionKey);
				tx.put(actionKey, JSON.stringify(action));
			}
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
		const familyInputs = ancestry
			? this.store.transaction((tx) =>
					this.familyInputs(tx, ancestry.authority.id)
			  )
			: new Map<string, FeeInput>();
		const replacementInputs = [...familyInputs.values()].map((input) => ({
			txid: bitcoin.Transaction.fromHex(input.previous).getId(),
			vout: input.index,
			sequence: input.sequence
		}));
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
								maxFeeSatoshis: BigInt(record.reservedFee),
								...(replacementInputs.length
									? { replacementInputs, confirmedOnly: true }
									: {})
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
					if (ancestry) {
						const inputs = this.store.transaction((tx) =>
							this.familyInputs(tx, ancestry.authority.id)
						);
						for (const input of selected.inputs)
							this.mergeFeeInput(inputs, {
								previous: input.prevTx.toString('hex'),
								index: input.prevOutputIndex,
								sequence: input.sequence
							});
						const charged = this.feeInputValue(inputs);
						if (charged > BigInt(record.familyBudget!))
							throw new Error(
								'Tower child variants exceed the shared fee budget'
							);
					}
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
					selected.inputs
						.filter(
							(input) =>
								!familyInputs.has(
									bitcoin.Transaction.fromBuffer(input.prevTx).getId() +
										':' +
										input.prevOutputIndex
								)
						)
						.map((input) => ({
							txid: bitcoin.Transaction.fromBuffer(input.prevTx).getId(),
							vout: input.prevOutputIndex
						}))
				);
		}
	}
}
