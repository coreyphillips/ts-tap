import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapfreighter,
	tapsend
} from 'ts-tap';
import { decodeNativeAssetFunding } from './lightning-channel';
import {
	finalizeNativeAssetSweep,
	nativeAssetInputKey
} from './lightning-recovery';

type ChannelSnapshot = ReturnType<native.channel.Channel['getFullState']>;
export interface NativeAssetRecoveryNode {
	getRawChannel(
		channelId: Buffer
	): Pick<native.channel.Channel, 'getFullState'> | null;
	getChannelMonitorState(
		channelId: Buffer
	): native.chain.IChainMonitorState | undefined;
	listChannels(): { channelId: Buffer }[];
}
export interface NativeAssetRecoveryOptions {
	node: NativeAssetRecoveryNode;
	chain: tapfreighter.TransferChain;
	freighter: tapfreighter.Freighter;
	stores: tapfreighter.FreighterStores;
	store: lightning.LightningStore;
	verifier: proof.VerifierContext;
	resolveOwnership(
		channelId: Buffer,
		assetId: Buffer,
		scriptKey: Buffer,
		anchorKey: Buffer
	): Promise<tapfreighter.Ownership | undefined>;
	fundingProofs?(channelId: Buffer): Promise<readonly Buffer[]>;
	/** Wallet-known internal keys for Bitcoin-only change added during fee funding. */
	noAssetAllocations?(
		transaction: proof.MsgTx
	): Promise<readonly tapsend.Allocation[]>;
	onError?(channelId: Buffer, error: Error): void;
}
export interface NativeAssetRecoveryReport {
	channelId: string;
	completed: string[];
	pending: string[];
	superseded: string[];
	errors: { txid?: string; message: string }[];
}
interface RecoveryChannel {
	version: 1;
	channelId: string;
	fundingKeys: string[];
}
interface RecoveryJob {
	version: 1;
	channelId: string;
	txid: string;
	transaction: string;
	kind: 'commitment' | 'sweep';
	customData: string;
	status: 'pending' | 'complete' | 'superseded';
	replacement?: string;
	outputs: string[];
	attempts: number;
	error?: string;
}
const prefix = 'native-recovery/v1/';
const pointString = (point: asset.OutPoint): string =>
	`${Buffer.from(point.hash).reverse().toString('hex')}:${point.index}`;
const fileKey = (p: proof.Proof): string =>
	nativeAssetInputKey({
		outPoint: proof.proofOutPoint(p),
		id: asset.assetId(p.asset),
		scriptKey: p.asset.scriptKey
	});
const txid = (tx: proof.MsgTx): string =>
	Buffer.from(proof.txid(tx)).reverse().toString('hex');
const outputs = (
	commitment: tapchannelmsg.Commitment
): tapchannelmsg.AssetOutput[] => [
	...commitment.localAssets,
	...commitment.remoteAssets,
	...[...commitment.incomingHtlcAssets.values()].flat(),
	...[...commitment.outgoingHtlcAssets.values()].flat()
];
const errorOf = (error: unknown): Error =>
	error instanceof Error ? error : new Error(String(error));

/** Durable native close recovery. Every import follows full proof verification. */
export class NativeAssetRecoveryService {
	private readonly running = new Map<
		string,
		Promise<NativeAssetRecoveryReport>
	>();
	private timer?: ReturnType<typeof setInterval>;
	private readonly confirmations = new Map<
		string,
		Set<(error: Error) => void>
	>();
	constructor(private readonly options: NativeAssetRecoveryOptions) {}
	private channelKey(id: string): string {
		return `${prefix}channel/${id}`;
	}
	private proofKey(id: string, key: string): string {
		return `${prefix}proof/${id}/${key}`;
	}
	private jobKey(id: string, hash: string): string {
		return `${prefix}job/${id}/${hash}`;
	}
	private read<T>(key: string): T | undefined {
		return this.options.store.transaction((tx) => {
			const value = tx.get(key);
			return value === undefined ? undefined : (JSON.parse(value) as T);
		});
	}
	private write(key: string, value: unknown): void {
		this.options.store.transaction((tx) => tx.put(key, JSON.stringify(value)));
	}
	private saveFile(id: string, file: proof.File): string {
		const key = fileKey(proof.fileLastProof(file));
		this.options.store.transaction((tx) =>
			tx.put(this.proofKey(id, key), proof.encodeFile(file).toString('hex'))
		);
		return key;
	}
	private loadFile(id: string, key: string): proof.File | undefined {
		const bytes = this.options.store.transaction((tx) =>
			tx.get(this.proofKey(id, key))
		);
		return bytes === undefined
			? undefined
			: proof.decodeFile(Buffer.from(bytes, 'hex'));
	}
	private state(id: Buffer): ChannelSnapshot | undefined {
		return this.options.node.getRawChannel(id)?.getFullState();
	}

	async registerFunding(
		channelId: Buffer,
		files: readonly Buffer[]
	): Promise<void> {
		const id = channelId.toString('hex');
		if (channelId.length !== 32) throw new Error('Invalid recovery channel ID');
		const state = this.state(channelId);
		if (!state?.auxiliaryState)
			throw new Error('Native asset channel is unavailable');
		const funding = decodeNativeAssetFunding(
			state.auxiliaryState.channelData
		).channel;
		if (!funding.fundedAssets.length)
			throw new Error('Confirmed asset funding outputs are not available');
		const decoded = files.map(proof.decodeFile);
		const byKey = new Map(
			decoded.map((file) => [fileKey(proof.fileLastProof(file)), file])
		);
		const keys: string[] = [];
		for (const output of funding.fundedAssets) {
			const key = fileKey(output.proof),
				file = byKey.get(key);
			if (!file)
				throw new Error(
					'Funding history must match the exact asset ID, outpoint and script key'
				);
			await proof.verifyFile(file, this.options.verifier);
			this.saveFile(id, file);
			keys.push(key);
		}
		this.write(this.channelKey(id), {
			version: 1,
			channelId: id,
			fundingKeys: keys
		} as RecoveryChannel);
	}

	private async ensureFunding(
		channelId: Buffer,
		state: ChannelSnapshot
	): Promise<RecoveryChannel> {
		const id = channelId.toString('hex');
		const existing = this.read<RecoveryChannel>(this.channelKey(id));
		if (existing) {
			if (
				existing.version !== 1 ||
				existing.channelId !== id ||
				!Array.isArray(existing.fundingKeys)
			)
				throw new Error('Invalid durable recovery registration');
			return existing;
		}
		const supplied = await this.options.fundingProofs?.(channelId);
		if (supplied) {
			await this.registerFunding(channelId, supplied);
			return this.read<RecoveryChannel>(this.channelKey(id))!;
		}
		const funding = decodeNativeAssetFunding(
			state.auxiliaryState!.channelData
		).channel;
		const files: Buffer[] = [];
		for (const output of funding.fundedAssets) {
			const point = proof.proofOutPoint(output.proof);
			const bytes = await this.options.stores.proofs.getProofFile(
				output.assetId.toString('hex'),
				output.proof.asset.scriptKey.toString('hex'),
				pointString(point)
			);
			if (!bytes)
				throw new Error(
					'Complete native channel funding history is unavailable'
				);
			files.push(bytes);
		}
		await this.registerFunding(channelId, files);
		return this.read<RecoveryChannel>(this.channelKey(id))!;
	}

	private async observe(
		channelId: Buffer,
		state: ChannelSnapshot
	): Promise<boolean> {
		let changed = false;
		const id = channelId.toString('hex'),
			aux = state.auxiliaryState!;
		const add = (
			kind: RecoveryJob['kind'],
			transaction: proof.MsgTx,
			customData: Buffer
		): void => {
			const hash = txid(transaction),
				key = this.jobKey(id, hash),
				existing = this.read<RecoveryJob>(key);
			if (existing) {
				if (existing.kind !== kind)
					throw new Error('Recovery transaction changed kind');
				if (existing.status === 'superseded') {
					existing.status = 'pending';
					delete existing.replacement;
					this.write(key, existing);
					changed = true;
				}
				return;
			}
			changed = true;
			this.write(key, {
				version: 1,
				channelId: id,
				txid: hash,
				transaction: proof.encodeTx(transaction).toString('hex'),
				kind,
				customData: customData.toString('hex'),
				status: 'pending',
				outputs: [],
				attempts: 0
			} as RecoveryJob);
		};
		const monitor = this.options.node.getChannelMonitorState(channelId),
			broadcast = monitor?.commitmentBroadcast;
		if (broadcast) {
			if (
				broadcast.commitmentType ===
				native.chain.CommitmentType.COOPERATIVE_CLOSE
			) {
				const data = aux.closeTransactions?.get(broadcast.txid);
				if (data) {
					const commitment = tapchannelmsg.decodeCommitment(data),
						first = outputs(commitment)[0];
					if (!first) throw new Error('Cooperative asset close has no outputs');
					const transaction = broadcast.cooperativeTxHex
						? proof.decodeTx(Buffer.from(broadcast.cooperativeTxHex, 'hex'))
						: first.proof.anchorTx;
					if (txid(transaction) !== broadcast.txid)
						throw new Error('Cooperative asset close transaction ID differs');
					add('commitment', transaction, data);
				}
			} else {
				const local =
					broadcast.commitmentType ===
					native.chain.CommitmentType.OUR_COMMITMENT;
				const view = (local ? aux.localCommitments : aux.remoteCommitments).get(
					broadcast.commitmentNumber
				);
				if (!view)
					throw new Error(
						'Observed native commitment has no persisted asset view'
					);
				const first = outputs(
					tapchannelmsg.decodeCommitment(view.customData)
				)[0];
				if (!first)
					throw new Error('Observed native asset commitment has no outputs');
				const transaction = broadcast.revokedTxHex
					? proof.decodeTx(Buffer.from(broadcast.revokedTxHex, 'hex'))
					: first.proof.anchorTx;
				if (txid(transaction) !== broadcast.txid)
					throw new Error(
						'Observed commitment differs from persisted asset view'
					);
				add('commitment', transaction, view.customData);
			}
		}
		// Fee negotiation may persist several candidate views. Only the fully
		// signed close is an authorized transaction we should wait to confirm.
		if (state.lastCooperativeCloseTxHex) {
			const transaction = proof.decodeTx(
				Buffer.from(state.lastCooperativeCloseTxHex, 'hex')
			);
			const data = aux.closeTransactions?.get(txid(transaction));
			if (!data)
				throw new Error(
					'Signed cooperative close is missing its asset proof view'
				);
			add('commitment', transaction, data);
		}
		let outputFailure: Error | undefined;
		for (const output of monitor?.trackedOutputs ?? []) {
			try {
				const confirmedAttempt = output.resolutionTxid
					? output.auxiliarySweepAttempts?.[output.resolutionTxid]
					: undefined;
				const raw = confirmedAttempt?.transaction ?? output.sweepTxHex;
				let auxiliaryData =
					confirmedAttempt?.auxiliaryData ?? output.auxiliaryData;
				if (!raw || !auxiliaryData) continue;
				let transaction = proof.decodeTx(Buffer.from(raw, 'hex'));
				const selectedId = output.resolutionTxid ?? txid(transaction);
				const attempt = output.auxiliarySweepAttempts?.[selectedId];
				if (attempt) {
					transaction = proof.decodeTx(Buffer.from(attempt.transaction, 'hex'));
					auxiliaryData = attempt.auxiliaryData;
					if (txid(transaction) !== selectedId)
						throw new Error(
							'Archived asset sweep transaction identity differs'
						);
				} else if (
					output.resolutionTxid &&
					output.resolutionTxid !== txid(transaction)
				) {
					if (output.auxiliarySweepAttempts)
						throw new Error(
							'Confirmed asset sweep attempt has no retained proof payload'
						);
					if (!this.options.chain.getTransaction)
						throw new Error(
							'Confirmed replacement recovery requires transaction lookup'
						);
					transaction = await this.options.chain.getTransaction(
						output.resolutionTxid
					);
					if (txid(transaction) !== output.resolutionTxid)
						throw new Error(
							'Confirmed resolution transaction ID differs from returned bytes'
						);
				}
				if (
					!transaction.txIn.some(
						(input) =>
							input.prevOut.index === output.outputIndex &&
							Buffer.from(input.prevOut.hash).reverse().toString('hex') ===
								output.txid
					)
				)
					throw new Error(
						'Selected sweep does not spend the tracked asset output'
					);
				add('sweep', transaction, auxiliaryData);
				if (
					output.resolutionTxid &&
					[
						native.chain.OutputStatus.SPEND_CONFIRMED,
						native.chain.OutputStatus.IRREVOCABLY_RESOLVED
					].includes(output.status)
				) {
					const keys = this.options.store.transaction((tx) =>
						tx.keys(`${prefix}job/${id}/`)
					);
					for (const key of keys) {
						const previous = this.read<RecoveryJob>(key);
						if (
							!previous ||
							previous.kind !== 'sweep' ||
							previous.txid === selectedId ||
							previous.status === 'superseded' ||
							previous.channelId !== id
						)
							continue;
						const old = proof.decodeTx(
							Buffer.from(previous.transaction, 'hex')
						);
						if (
							!old.txIn.some(
								(input) =>
									input.prevOut.index === output.outputIndex &&
									Buffer.from(input.prevOut.hash).reverse().toString('hex') ===
										output.txid
							)
						)
							continue;
						await this.quarantine(previous);
						previous.status = 'superseded';
						previous.replacement = selectedId;
						this.write(key, previous);
						changed = true;
						for (const reject of this.confirmations.get(previous.txid) ?? [])
							reject(
								new Error(
									'Asset sweep was superseded by a confirmed transaction'
								)
							);
					}
				}
			} catch (error) {
				outputFailure ??= errorOf(error);
			}
		}
		if (outputFailure) throw outputFailure;
		return changed;
	}

	private async confirmation(
		transaction: proof.MsgTx
	): Promise<proof.AnchorBlock> {
		const hash = txid(transaction),
			pending =
				this.confirmations.get(hash) ?? new Set<(error: Error) => void>();
		this.confirmations.set(hash, pending);
		let cancel!: (error: Error) => void;
		const cancelled = new Promise<never>((_resolve, reject) => {
			cancel = reject;
			pending.add(cancel);
		});
		let block: proof.AnchorBlock;
		try {
			block = await Promise.race([
				this.options.chain.waitForConfirmation(transaction),
				cancelled
			]);
		} finally {
			pending.delete(cancel);
			if (!pending.size) this.confirmations.delete(hash);
		}
		await this.options.chain.verifyHeader(block.header, block.height);
		const merkle =
			block.txMerkleProof ??
			(block.transactions && block.txIndex !== undefined
				? proof.newTxMerkleProof(block.transactions, block.txIndex)
				: undefined);
		if (
			!merkle ||
			!proof.verifyTxMerkleProof(merkle, transaction, block.header.merkleRoot)
		)
			throw new Error(
				'Recovery confirmation has an invalid transaction merkle proof'
			);
		return { ...block, txMerkleProof: merkle };
	}

	private async refreshHistory(file: proof.File): Promise<proof.File> {
		const refreshed: proof.Proof[] = [];
		for (let i = 0; i < file.proofs.length; i++) {
			const p = proof.fileProofAt(file, i);
			try {
				await this.options.chain.verifyHeader(p.blockHeader, p.blockHeight);
			} catch {
				const block = await this.confirmation(p.anchorTx);
				p.blockHeader = block.header;
				p.blockHeight = block.height;
				p.txMerkleProof = block.txMerkleProof!;
			}
			p.additionalInputs = await Promise.all(
				p.additionalInputs.map((input) => this.refreshHistory(input))
			);
			refreshed.push(p);
		}
		const result = proof.newFile(file.version, refreshed);
		await proof.verifyFile(result, this.options.verifier);
		return result;
	}

	private async histories(
		id: string,
		keys: readonly string[]
	): Promise<Map<string, proof.File>> {
		const histories = new Map<string, proof.File>();
		for (const key of keys) {
			const file = this.loadFile(id, key);
			if (!file)
				throw new Error(`Required native asset history is missing: ${key}`);
			const refreshed = await this.refreshHistory(file);
			histories.set(key, refreshed);
			this.saveFile(id, refreshed);
		}
		return histories;
	}

	private async importFile(
		channelId: Buffer,
		file: proof.File
	): Promise<string> {
		const p = proof.fileLastProof(file),
			id = asset.assetId(p.asset);
		const ownership = await this.options.resolveOwnership(
			channelId,
			id,
			p.asset.scriptKey,
			p.inclusionProof.internalKey
		);
		const key = this.saveFile(channelId.toString('hex'), file);
		await this.options.freighter.importProof(proof.encodeFile(file), ownership);
		return key;
	}

	private async quarantine(job: RecoveryJob): Promise<void> {
		const records = await this.options.stores.assets.listAssets();
		for (const key of job.outputs) {
			const file = this.loadFile(job.channelId, key);
			if (!file) continue;
			const p = proof.fileLastProof(file),
				point = pointString(proof.proofOutPoint(p));
			const row = records.find(
				(record) =>
					record.anchorOutPoint === point &&
					record.assetId === asset.assetId(p.asset).toString('hex') &&
					record.scriptKey === p.asset.scriptKey.toString('hex')
			);
			if (row && !row.spent && !row.watchOnly)
				await this.options.stores.assets.putAsset({ ...row, watchOnly: true });
		}
	}

	private async process(
		job: RecoveryJob,
		registration: RecoveryChannel
	): Promise<void> {
		const channelId = Buffer.from(job.channelId, 'hex');
		if (job.status === 'complete') {
			try {
				for (const key of job.outputs) {
					const file = this.loadFile(job.channelId, key);
					if (!file) throw new Error('Recovered proof history is missing');
					await proof.verifyFile(file, this.options.verifier);
				}
				return;
			} catch {
				await this.quarantine(job);
				job.status = 'pending';
			}
		}
		if (job.outputs.length) await this.quarantine(job);
		job.attempts++;
		delete job.error;
		this.write(this.jobKey(job.channelId, job.txid), job);
		const transaction = proof.decodeTx(Buffer.from(job.transaction, 'hex'));
		const block = await this.confirmation(transaction);
		if (
			this.read<RecoveryJob>(this.jobKey(job.channelId, job.txid))?.status ===
			'superseded'
		)
			throw new Error('Asset sweep was superseded');
		const auxiliaryData = Buffer.from(job.customData, 'hex');
		const resolution =
			job.kind === 'sweep'
				? tapchannelmsg.decodeContractResolution(auxiliaryData)
				: undefined;
		const requiredKeys = resolution
			? resolution.firstLevelSweepPackets.flatMap((packet) =>
					packet.inputs.map((input) => nativeAssetInputKey(input.prevId))
			  )
			: registration.fundingKeys;
		const histories = await this.histories(job.channelId, [
			...new Set(requiredKeys)
		]);
		const completed: proof.File[] = [];
		if (job.kind === 'commitment') {
			const commitment = tapchannel.reanchorCommitment(
				tapchannelmsg.decodeCommitment(Buffer.from(job.customData, 'hex')),
				transaction,
				block
			);
			const fundingKeys = new Set(registration.fundingKeys);
			for (const output of outputs(commitment)) {
				const witness = output.proof.asset.prevWitnesses[0];
				const previous =
					witness?.splitCommitment?.rootAsset.prevWitnesses[0]?.prevId ??
					witness?.prevId;
				const key = previous ? nativeAssetInputKey(previous) : undefined;
				const history =
					key && fundingKeys.has(key) ? histories.get(key) : undefined;
				if (!history)
					throw new Error('Close output does not match an exact funding input');
				const file = proof.decodeFile(proof.encodeFile(history));
				proof.appendProof(file, output.proof);
				await proof.verifyFile(file, this.options.verifier);
				completed.push(file);
			}
		} else {
			const storedResolution = resolution!;
			let parent:
				| {
						transaction: bitcoin.Transaction;
						block: proof.AnchorBlock;
						noAssetAllocations?: readonly tapsend.Allocation[];
				  }
				| undefined;
			if (storedResolution.secondLevelSweepPackets?.length) {
				const parentTx =
					storedResolution.secondLevelSweepPackets[0].inputs[0].proof?.anchorTx;
				if (!parentTx)
					throw new Error(
						'Child recovery is missing the signed parent transaction'
					);
				parent = {
					transaction: bitcoin.Transaction.fromBuffer(proof.encodeTx(parentTx)),
					block: await this.confirmation(parentTx),
					noAssetAllocations: await this.options.noAssetAllocations?.(parentTx)
				};
			}
			const finalized = await finalizeNativeAssetSweep({
				auxiliaryData,
				transaction: bitcoin.Transaction.fromBuffer(
					proof.encodeTx(transaction)
				),
				block,
				inputFiles: histories,
				verifier: this.options.verifier,
				secondLevelParent: parent,
				noAssetAllocations: await this.options.noAssetAllocations?.(transaction)
			});
			completed.push(...finalized.map((result) => result.file));
		}
		if (
			this.read<RecoveryJob>(this.jobKey(job.channelId, job.txid))?.status ===
			'superseded'
		)
			throw new Error('Asset sweep was superseded');
		job.outputs = completed.map((file) => this.saveFile(job.channelId, file));
		this.write(this.jobKey(job.channelId, job.txid), job);
		for (const file of completed) await this.importFile(channelId, file);
		if (
			this.read<RecoveryJob>(this.jobKey(job.channelId, job.txid))?.status ===
			'superseded'
		) {
			await this.quarantine(job);
			throw new Error('Asset sweep was superseded');
		}
		job.status = 'complete';
		delete job.error;
		this.write(this.jobKey(job.channelId, job.txid), job);
	}

	private storedJobs(
		id: string,
		report: NativeAssetRecoveryReport
	): RecoveryJob[] {
		const jobs: RecoveryJob[] = [];
		const scope = `${prefix}job/${id}/`;
		for (const key of this.options.store.transaction((tx) => tx.keys(scope))) {
			const hash = key.slice(scope.length);
			try {
				const job = this.read<RecoveryJob>(key);
				if (
					!job ||
					job.version !== 1 ||
					job.channelId !== id ||
					job.txid !== hash ||
					!/^[0-9a-f]{64}$/.test(hash) ||
					!['commitment', 'sweep'].includes(job.kind) ||
					!['pending', 'complete', 'superseded'].includes(job.status) ||
					!Number.isSafeInteger(job.attempts) ||
					job.attempts < 0 ||
					!Array.isArray(job.outputs) ||
					job.outputs.some((output) => typeof output !== 'string') ||
					typeof job.transaction !== 'string' ||
					!/^(?:[0-9a-f]{2})+$/.test(job.transaction) ||
					typeof job.customData !== 'string' ||
					!/^(?:[0-9a-f]{2})+$/.test(job.customData)
				)
					throw new Error('Invalid stored native recovery job');
				if (txid(proof.decodeTx(Buffer.from(job.transaction, 'hex'))) !== hash)
					throw new Error('Stored recovery transaction identity differs');
				if (job.kind === 'commitment')
					tapchannelmsg.decodeCommitment(Buffer.from(job.customData, 'hex'));
				else
					tapchannelmsg.decodeContractResolution(
						Buffer.from(job.customData, 'hex')
					);
				jobs.push(job);
			} catch (error) {
				const failure = errorOf(error);
				report.errors.push({ txid: hash, message: failure.message });
				this.options.onError?.(Buffer.from(id, 'hex'), failure);
			}
		}
		return jobs;
	}

	recover(channelId: Buffer): Promise<NativeAssetRecoveryReport> {
		const id = channelId.toString('hex'),
			running = this.running.get(id);
		if (running) {
			const state = this.state(channelId);
			if (!state?.auxiliaryState) return running;
			return this.observe(channelId, state).then((changed) =>
				changed ? running.then(() => this.recover(channelId)) : running
			);
		}
		const operation = this.recoverOne(channelId).finally(() =>
			this.running.delete(id)
		);
		this.running.set(id, operation);
		return operation;
	}
	private async recoverOne(
		channelId: Buffer
	): Promise<NativeAssetRecoveryReport> {
		const id = channelId.toString('hex'),
			report: NativeAssetRecoveryReport = {
				channelId: id,
				completed: [],
				pending: [],
				superseded: [],
				errors: []
			};
		try {
			const state = this.state(channelId);
			let registration = this.read<RecoveryChannel>(this.channelKey(id));
			if (
				state?.auxiliaryState &&
				decodeNativeAssetFunding(state.auxiliaryState.channelData).channel
					.fundedAssets.length
			) {
				try {
					registration = await this.ensureFunding(channelId, state);
					await this.observe(channelId, state);
				} catch (error) {
					const failure = errorOf(error);
					report.errors.push({ message: failure.message });
					this.options.onError?.(channelId, failure);
				}
			}
			if (!registration) return report;
			if (
				registration.version !== 1 ||
				registration.channelId !== id ||
				!Array.isArray(registration.fundingKeys) ||
				!registration.fundingKeys.length ||
				registration.fundingKeys.some((key) => typeof key !== 'string') ||
				new Set(registration.fundingKeys).size !==
					registration.fundingKeys.length
			)
				throw new Error('Invalid durable recovery registration');
			const allJobs = this.storedJobs(id, report);
			report.superseded.push(
				...allJobs
					.filter((job) => job.status === 'superseded')
					.map((job) => job.txid)
			);
			const jobs = allJobs.filter((job) => job.status !== 'superseded');
			const byId = new Map(jobs.map((job) => [job.txid, job]));
			const processing = new Map<string, Promise<void>>();
			const run = (job: RecoveryJob): Promise<void> => {
				const existing = processing.get(job.txid);
				if (existing) return existing;
				const task = Promise.resolve().then(async (): Promise<void> => {
					try {
						if (job.kind === 'sweep') {
							const resolution = tapchannelmsg.decodeContractResolution(
								Buffer.from(job.customData, 'hex')
							);
							const parents = new Set(
								resolution.firstLevelSweepPackets.flatMap((packet) =>
									packet.inputs.map((input) =>
										Buffer.from(input.prevId.outPoint.hash)
											.reverse()
											.toString('hex')
									)
								)
							);
							await Promise.all(
								[...parents].map((parent) => {
									const dependency = byId.get(parent);
									return dependency && dependency.kind === 'commitment'
										? run(dependency)
										: Promise.resolve();
								})
							);
						}
						await this.process(job, registration!);
						report.completed.push(job.txid);
					} catch (error) {
						if (
							this.read<RecoveryJob>(this.jobKey(id, job.txid))?.status ===
							'superseded'
						) {
							report.superseded.push(job.txid);
							return;
						}
						const failure = errorOf(error);
						job.status = 'pending';
						job.error = failure.message;
						this.write(this.jobKey(id, job.txid), job);
						report.pending.push(job.txid);
						report.errors.push({ txid: job.txid, message: failure.message });
						this.options.onError?.(channelId, failure);
					}
				});
				processing.set(job.txid, task);
				return task;
			};
			await Promise.all(jobs.map(run));
		} catch (error) {
			const failure = errorOf(error);
			report.errors.push({ message: failure.message });
			this.options.onError?.(channelId, failure);
		}
		return report;
	}
	async resume(channelId?: Buffer): Promise<NativeAssetRecoveryReport[]> {
		if (channelId) return [await this.recover(channelId)];
		const ids = new Set(
			this.options.node
				.listChannels()
				.map((channel) => channel.channelId.toString('hex'))
		);
		for (const key of this.options.store.transaction((tx) =>
			tx.keys(`${prefix}channel/`)
		))
			ids.add(key.slice(`${prefix}channel/`.length));
		return Promise.all(
			[...ids].map((id) => this.recover(Buffer.from(id, 'hex')))
		);
	}
	watch(intervalMs = 10000): void {
		if (!Number.isInteger(intervalMs) || intervalMs < 100)
			throw new Error('Invalid recovery polling interval');
		this.stop();
		const tick = (): void => {
			void this.resume().catch(
				(error) => this.options.onError?.(Buffer.alloc(0), errorOf(error))
			);
		};
		this.timer = setInterval(tick, intervalMs);
		this.timer.unref?.();
		tick();
	}
	stop(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}
