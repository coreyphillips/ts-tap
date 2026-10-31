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
	prepareNativeAssetChildRemedy,
	normalizeNativeAssetChildPayload,
	nativeAssetInputKey
} from './lightning-recovery';

type ChannelSnapshot = ReturnType<native.channel.Channel['getFullState']>;
function auxiliaryViews(
	state: ChannelSnapshot
): native.channel.IChannelAuxiliaryState[] {
	return [
		state.auxiliaryState,
		...[...(state.fundingEpochs?.values() ?? [])].map((x) => x.auxiliaryState),
		state.spliceInFlight?.auxiliaryState,
		...(state.v2PreviousAttempts ?? []).map((x) => x.auxiliaryState)
	].filter((value): value is native.channel.IChannelAuxiliaryState => !!value);
}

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
	/** One of several pre-signed tower remedies for the same breached outputs. */
	towerCandidate?: boolean;
	childCustody?: native.watchtower.IAuxiliaryJusticeChild[];
	custodyCommitmentNumber?: string;
	feeTemplate?: {
		commitmentNumber: string;
		childSource?: { commitmentTxid: string; authorityId: string };
		sweep: native.watchtower.IAuxiliaryJusticePackage['sweeps'][number];
	};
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
	/** Retain a tower's exact signed remedies for the normal verified import path. */
	registerJusticePackage(
		value: native.watchtower.IAuxiliaryJusticePackage
	): void {
		const p = native.watchtower.validateAuxiliaryJusticePackage(value);
		if (!this.read<RecoveryChannel>(this.channelKey(p.channelId)))
			throw new Error(
				'Register asset funding provenance before external justice recovery'
			);
		const add = (
			transaction: string,
			customData: string,
			kind: RecoveryJob['kind'],
			feeTemplate?: RecoveryJob['feeTemplate']
		): void => {
			const hash = bitcoin.Transaction.fromHex(transaction).getId();
			const key = this.jobKey(p.channelId, hash),
				previous = this.read<RecoveryJob>(key);
			if (previous) {
				if (previous.kind !== kind || previous.customData !== customData)
					throw new Error(
						'External justice recovery conflicts with persisted evidence'
					);
				if (feeTemplate) {
					if (
						previous.feeTemplate &&
						JSON.stringify(previous.feeTemplate) !== JSON.stringify(feeTemplate)
					)
						throw new Error('External fee sponsorship template changed');
					this.write(key, { ...previous, towerCandidate: true, feeTemplate });
				}
				return;
			}
			this.write(key, {
				version: 1,
				channelId: p.channelId,
				txid: hash,
				transaction,
				kind,
				customData,
				status: 'pending',
				outputs: [],
				attempts: 0,
				...(kind === 'sweep' ? { towerCandidate: true } : {}),
				...(feeTemplate ? { feeTemplate } : {})
			} satisfies RecoveryJob);
		};
		add(p.revokedTransaction, p.commitmentData, 'commitment');
		if (p.childCustody?.length) {
			const key = this.jobKey(
				p.channelId,
				bitcoin.Transaction.fromHex(p.revokedTransaction).getId()
			);
			const job = this.read<RecoveryJob>(key)!;
			if (
				job.childCustody &&
				JSON.stringify(job.childCustody) !== JSON.stringify(p.childCustody)
			)
				throw new Error('Retained child custody descriptors changed');
			this.write(key, {
				...job,
				childCustody: p.childCustody,
				custodyCommitmentNumber: p.commitmentNumber
			});
		}
		for (const sweep of p.sweeps)
			if (sweep.auxiliaryData)
				add(
					sweep.transaction,
					sweep.auxiliaryData,
					'sweep',
					sweep.feeSponsorship
						? { commitmentNumber: p.commitmentNumber, sweep }
						: undefined
				);
	}
	private async childRemedy(
		parent: RecoveryJob,
		authority: native.watchtower.IAuxiliaryJusticeChild,
		child: bitcoin.Transaction
	): Promise<
		native.watchtower.IAuxiliaryJusticePackage['sweeps'][number] | undefined
	> {
		if (parent.kind !== 'commitment' || !this.options.chain.getTransaction)
			throw new Error(
				'Child custody recovery requires its commitment and fee prevouts'
			);
		const commitment = bitcoin.Transaction.fromHex(parent.transaction);
		if (commitment.getId() !== parent.txid)
			throw new Error('Child custody commitment identity changed');
		if (child.weight() > 4_000_000)
			throw new Error('Child transaction exceeds consensus weight');
		const previous: proof.MsgTx['txOut'] = [];
		const cache = new Map<string, Promise<proof.MsgTx>>([
			[parent.txid, Promise.resolve(proof.decodeTx(commitment.toBuffer()))]
		]);
		for (let offset = 0; offset < child.ins.length; offset += 16) {
			previous.push(
				...(await Promise.all(
					child.ins.slice(offset, offset + 16).map(async (input) => {
						const hash = Buffer.from(input.hash).reverse().toString('hex');
						let pending = cache.get(hash);
						if (!pending) {
							pending = this.options.chain.getTransaction!(hash).then((raw) => {
								if (txid(raw) !== hash)
									throw new Error('Child custody fee prevout changed');
								return raw;
							});
							cache.set(hash, pending);
						}
						const output = (await pending).txOut[input.index];
						if (!output) throw new Error('Child custody fee prevout changed');
						return output;
					})
				))
			);
		}
		const scripts = previous.map((output) => output.pkScript),
			values = previous.map((output) => Number(output.value));
		if (
			!native.watchtower.matchAuxiliaryJusticeChild(
				commitment,
				authority,
				child,
				scripts,
				values
			)
		)
			return undefined;
		return native.watchtower.buildAuxiliaryChildRemedy(
			commitment,
			authority,
			child,
			scripts,
			prepareNativeAssetChildRemedy,
			values
		);
	}
	private async discoverCustodyChildren(
		id: string,
		hashes: readonly string[]
	): Promise<boolean> {
		const parents = this.options.store.transaction((tx) =>
			tx
				.keys(`${prefix}job/${id}/`)
				.map((key) => JSON.parse(tx.get(key)!) as RecoveryJob)
				.filter((job) => job.kind === 'commitment' && job.childCustody?.length)
		);
		if (!parents.length || !this.options.chain.getTransaction) return false;
		let changed = false;
		for (const hash of new Set(hashes)) {
			if (parents.some((parent) => parent.txid === hash)) continue;
			const raw = await this.options.chain.getTransaction(hash);
			if (txid(raw) !== hash)
				throw new Error('Observed child recovery transaction identity changed');
			const child = bitcoin.Transaction.fromBuffer(proof.encodeTx(raw));
			for (const parent of parents)
				for (const authority of parent.childCustody!) {
					if (
						!child.ins.some(
							(input) =>
								Buffer.from(input.hash).reverse().toString('hex') ===
									parent.txid && input.index === authority.sourceOutputIndex
						)
					)
						continue;
					const sweep = await this.childRemedy(parent, authority, child);
					if (!sweep?.auxiliaryData) continue;
					const resolution = tapchannelmsg.decodeContractResolution(
						Buffer.from(sweep.auxiliaryData, 'hex')
					);
					const childData = tapchannelmsg
						.encodeContractResolution({
							firstLevelSweepPackets: resolution.firstLevelSweepPackets,
							stxoLeaves: resolution.stxoLeaves,
							spenderLeaves: resolution.spenderLeaves
						})
						.toString('hex');
					const add = (
						transaction: string,
						customData: string,
						feeTemplate?: RecoveryJob['feeTemplate']
					): void => {
						const addedId = bitcoin.Transaction.fromHex(transaction).getId(),
							key = this.jobKey(id, addedId),
							previous = this.read<RecoveryJob>(key);
						if (previous) {
							if (
								previous.kind !== 'sweep' ||
								(!!feeTemplate &&
									!normalizeNativeAssetChildPayload(
										Buffer.from(previous.customData, 'hex'),
										child.getId()
									).equals(
										normalizeNativeAssetChildPayload(
											Buffer.from(customData, 'hex'),
											child.getId()
										)
									))
							)
								throw new Error(
									'Child custody recovery conflicts with retained provenance'
								);
							if (feeTemplate && !previous.feeTemplate) {
								this.write(key, {
									...previous,
									towerCandidate: true,
									feeTemplate: {
										...feeTemplate,
										sweep: {
											...feeTemplate.sweep,
											auxiliaryData: previous.customData
										}
									}
								});
								changed = true;
							}
							return;
						}
						this.write(key, {
							version: 1,
							channelId: id,
							txid: addedId,
							transaction,
							kind: 'sweep',
							customData,
							status: 'pending',
							outputs: [],
							attempts: 0,
							towerCandidate: true,
							...(feeTemplate ? { feeTemplate } : {})
						} satisfies RecoveryJob);
						changed = true;
					};
					add(child.toHex(), childData);
					add(sweep.transaction, sweep.auxiliaryData, {
						commitmentNumber: parent.custodyCommitmentNumber!,
						sweep,
						childSource: {
							commitmentTxid: parent.txid,
							authorityId: authority.id
						}
					});
				}
		}
		return changed;
	}

	private sponsorJobs(id: string): RecoveryJob[] {
		return this.options.store.transaction((store) =>
			store
				.keys(`${prefix}job/${id}/`)
				.map((key) => JSON.parse(store.get(key)!) as RecoveryJob)
				.filter(
					(job) =>
						job.towerCandidate === true &&
						!!job.feeTemplate?.sweep.feeSponsorship
				)
		);
	}
	/** Match only an authenticated fixed-output 0x81 template, never a generic RBF replacement. */
	private async sponsoredPayload(
		id: string,
		candidate: proof.MsgTx
	): Promise<Buffer | undefined> {
		const transaction = bitcoin.Transaction.fromBuffer(
			proof.encodeTx(candidate)
		);
		if (
			transaction.ins.length < 2 ||
			transaction.outs.length !== 1 ||
			transaction.weight() > 4_000_000
		)
			return undefined;
		const jobs = this.sponsorJobs(id);
		for (const job of jobs) {
			const record = job.feeTemplate;
			if (
				!job.towerCandidate ||
				!record?.sweep.feeSponsorship ||
				record.sweep.auxiliaryData !== job.customData
			)
				continue;
			const template = bitcoin.Transaction.fromHex(record.sweep.transaction);
			if (
				template.ins.length !== 1 ||
				template.outs.length !== 1 ||
				transaction.version !== template.version ||
				transaction.locktime !== template.locktime
			)
				continue;
			const original = template.ins[0];
			const assetIndex = transaction.ins.findIndex(
				(input) =>
					input.hash.equals(original.hash) && input.index === original.index
			);
			if (assetIndex < 0) continue;
			const actual = transaction.ins[assetIndex];
			if (
				!actual.hash.equals(original.hash) ||
				actual.index !== original.index ||
				actual.sequence !== original.sequence ||
				!actual.script.equals(original.script) ||
				actual.witness.length !== original.witness.length ||
				actual.witness.some(
					(item, index) => !item.equals(original.witness[index])
				) ||
				transaction.outs[0].value !== template.outs[0].value ||
				!transaction.outs[0].script.equals(template.outs[0].script)
			)
				continue;
			const parentId = Buffer.from(original.hash).reverse().toString('hex');
			const parent = this.read<RecoveryJob>(this.jobKey(id, parentId));
			if (!parent || (!record.childSource && parent.kind !== 'commitment'))
				throw new Error(
					'Sponsored recovery is missing its authenticated parent'
				);
			if (record.childSource) {
				const ancestor = this.read<RecoveryJob>(
					this.jobKey(id, record.childSource.commitmentTxid)
				);
				const authority = ancestor?.childCustody?.find(
					(entry) => entry.id === record.childSource!.authorityId
				);
				if (!ancestor || !authority)
					throw new Error(
						'Child recovery omitted its authenticated custody descriptor'
					);
				const checked = await this.childRemedy(
					ancestor,
					authority,
					bitcoin.Transaction.fromHex(parent.transaction)
				);
				if (
					!checked?.auxiliaryData ||
					checked.transaction !== record.sweep.transaction ||
					!normalizeNativeAssetChildPayload(
						Buffer.from(checked.auxiliaryData, 'hex'),
						parentId
					).equals(
						normalizeNativeAssetChildPayload(
							Buffer.from(record.sweep.auxiliaryData, 'hex'),
							parentId
						)
					)
				)
					throw new Error(
						'Child recovery template differs from its authenticated allocation'
					);
			} else {
				native.watchtower.validateAuxiliaryJusticePackage({
					version: 1,
					channelId: id,
					revokedTransaction: parent.transaction,
					commitmentNumber: record.commitmentNumber,
					commitmentData: parent.customData,
					sweeps: [record.sweep]
				});
			}
			if (!this.options.chain.getTransaction)
				throw new Error('Sponsored recovery requires Bitcoin fee prevouts');
			const seen = new Set([`${parentId}:${original.index}`]);
			for (const input of transaction.ins.filter(
				(_input, index) => index !== assetIndex
			)) {
				const parentHash = Buffer.from(input.hash).reverse().toString('hex'),
					outpoint = `${parentHash}:${input.index}`;
				if (seen.has(outpoint))
					throw new Error('Duplicate sponsored recovery input');
				seen.add(outpoint);
				const previous = await this.options.chain.getTransaction(parentHash);
				const output = previous.txOut[input.index];
				if (txid(previous) !== parentHash || !output)
					throw new Error(
						'Sponsored recovery fee prevout differs from its authenticated transaction'
					);
			}
			return Buffer.from(job.customData, 'hex');
		}
		return undefined;
	}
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

	/** Complete verified funding histories retained across every splice epoch. */
	fundingHistories(channelId: Buffer): proof.File[] {
		const id = channelId.toString('hex'),
			registration = this.read<RecoveryChannel>(this.channelKey(id));
		if (
			!registration ||
			registration.version !== 1 ||
			registration.channelId !== id
		)
			throw new Error('Asset funding recovery registration is missing');
		return registration.fundingKeys.map((key) => {
			const file = this.loadFile(id, key);
			if (!file) throw new Error('Asset funding history is missing');
			return file;
		});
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
		const decoded = files.map(proof.decodeFile),
			byKey = new Map(
				decoded.map((file) => [fileKey(proof.fileLastProof(file)), file])
			);
		const funding = auxiliaryViews(state)
			.map((aux) => decodeNativeAssetFunding(aux.channelData).channel)
			.find(
				(candidate) =>
					candidate.fundedAssets.length > 0 &&
					candidate.fundedAssets.every((output) =>
						byKey.has(fileKey(output.proof))
					)
			);
		if (!funding)
			throw new Error(
				'Funding histories do not match a retained native funding epoch'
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
			fundingKeys: [
				...new Set([
					...(this.read<RecoveryChannel>(this.channelKey(id))?.fundingKeys ??
						[]),
					...keys
				])
			]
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
		const id = channelId.toString('hex');
		let aux = state.auxiliaryState!;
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
			const views = auxiliaryViews(state);
			if (broadcast.spentOutpoint) {
				const spent = broadcast.spentOutpoint;
				const matching = views.find((value) => {
					const output = decodeNativeAssetFunding(value.channelData).channel
						.fundedAssets[0];
					if (!output) return false;
					const point = proof.proofOutPoint(output.proof);
					return (
						point.index === spent.outputIndex &&
						Buffer.from(point.hash).reverse().toString('hex') === spent.txid
					);
				});
				if (!matching)
					throw new Error(
						'Observed close spends an unknown asset funding epoch'
					);
				aux = matching;
			} else {
				const local =
					broadcast.commitmentType ===
					native.chain.CommitmentType.OUR_COMMITMENT;
				const matching = views.find((value) => {
					if (value.closeTransactions?.has(broadcast.txid)) return true;
					const data = (
						local ? value.localCommitments : value.remoteCommitments
					).get(broadcast.commitmentNumber);
					if (!data) return false;
					const first = outputs(
						tapchannelmsg.decodeCommitment(data.customData)
					)[0];
					return !!first && txid(first.proof.anchorTx) === broadcast.txid;
				});
				if (matching) aux = matching;
			}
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
		const supersede = async (
			output: native.chain.ITrackedOutput,
			selectedId: string
		): Promise<void> => {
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
				const old = proof.decodeTx(Buffer.from(previous.transaction, 'hex'));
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
						new Error('Asset sweep was superseded by a confirmed transaction')
					);
			}
		};
		changed =
			(await this.discoverCustodyChildren(
				id,
				(monitor?.trackedOutputs ?? []).flatMap((output) => [
					output.txid,
					...(output.resolutionTxid ? [output.resolutionTxid] : [])
				])
			)) || changed;
		let outputFailure: Error | undefined;
		for (const output of monitor?.trackedOutputs ?? []) {
			try {
				const evidence = output.receivedHtlcSpend;
				const confirmed =
					output.status === native.chain.OutputStatus.SPEND_CONFIRMED ||
					output.status === native.chain.OutputStatus.IRREVOCABLY_RESOLVED;
				const peerClaim =
					confirmed &&
					output.resolutionTxid &&
					evidence?.txid === output.resolutionTxid &&
					((output.outputType === native.chain.OutputType.OFFERED_HTLC &&
						!!evidence.preimage) ||
						(output.outputType === native.chain.OutputType.RECEIVED_HTLC &&
							!evidence.preimage));
				if (peerClaim) {
					if (
						!output.resolutionTxHex ||
						!output.witnessScript ||
						!output.paymentHash
					)
						throw new Error(
							'Confirmed counterparty HTLC claim has incomplete witness evidence'
						);
					const transaction = bitcoin.Transaction.fromHex(
						output.resolutionTxHex
					);
					if (transaction.getId() !== output.resolutionTxid)
						throw new Error(
							'Counterparty HTLC claim transaction identity differs'
						);
					const input = transaction.ins.find(
						(candidate) =>
							Buffer.from(candidate.hash).reverse().toString('hex') ===
								output.txid && candidate.index === output.outputIndex
					);
					if (!input)
						throw new Error('Counterparty HTLC claim spends another output');
					const witness = input.witness.map((item) => Buffer.from(item));
					if (witness.length && witness[witness.length - 1][0] === 0x50)
						witness.pop();
					if (witness.length < 2)
						throw new Error('Counterparty HTLC claim has no script witness');
					bitcoin.payments.p2tr({ output: output.witnessScript, witness });
					const preimage = witness
						.slice(0, -2)
						.find(
							(item) =>
								item.length === 32 &&
								bitcoin.crypto.sha256(item).equals(output.paymentHash!)
						);
					if (preimage?.toString('hex') !== evidence!.preimage)
						throw new Error('Counterparty HTLC preimage evidence differs');
					await supersede(output, output.resolutionTxid!);
					continue;
				}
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
				let towerArchive = false;
				if (attempt) {
					if (!attempt.auxiliaryData)
						throw new Error('Asset sweep attempt is missing its proof payload');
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
					if (
						output.auxiliarySweepAttempts &&
						!this.read<RecoveryJob>(this.jobKey(id, selectedId)) &&
						!this.sponsorJobs(id).some((job) => {
							const template = bitcoin.Transaction.fromHex(
								job.feeTemplate!.sweep.transaction
							);
							return (
								template.ins.length === 1 &&
								template.ins[0].index === output.outputIndex &&
								Buffer.from(template.ins[0].hash).reverse().toString('hex') ===
									output.txid
							);
						})
					)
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
					if (output.auxiliarySweepAttempts) {
						const archived = this.read<RecoveryJob>(
							this.jobKey(id, selectedId)
						);
						if (
							archived?.version === 1 &&
							archived.channelId === id &&
							archived.txid === selectedId &&
							archived.kind === 'sweep' &&
							archived.transaction ===
								proof.encodeTx(transaction).toString('hex')
						) {
							auxiliaryData = Buffer.from(archived.customData, 'hex');
							towerArchive = archived.towerCandidate === true;
						} else {
							const sponsored = await this.sponsoredPayload(id, transaction);
							if (!sponsored)
								throw new Error(
									'Confirmed asset sweep attempt has no retained proof payload'
								);
							auxiliaryData = sponsored;
							towerArchive = true;
						}
					}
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
				if (towerArchive) {
					const key = this.jobKey(id, selectedId),
						job = this.read<RecoveryJob>(key)!;
					if (!job.towerCandidate) {
						this.write(key, { ...job, towerCandidate: true });
						changed = true;
					}
				}
				if (
					output.resolutionTxid &&
					[
						native.chain.OutputStatus.SPEND_CONFIRMED,
						native.chain.OutputStatus.IRREVOCABLY_RESOLVED
					].includes(output.status)
				) {
					await supersede(output, selectedId);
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

	/** Refresh only chain inclusion evidence while preserving every asset transition. */
	refreshProofHistory(file: proof.File): Promise<proof.File> {
		return this.refreshHistory(file);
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
					await this.observe(channelId, state);
					// An opening transaction has no confirmed provenance yet.
					// Persist observed close work first, and require funding
					// histories only once there is actually a recovery job.
					if (!registration && !this.storedJobs(id, report).length)
						return report;
					registration = await this.ensureFunding(channelId, state);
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
			const confirmedTowers = new Set<string>();
			const competingInputs = new Map<string, string>();
			if (this.options.chain.findConfirmation) {
				for (const job of allJobs.filter((j) => j.towerCandidate)) {
					const transaction = proof.decodeTx(
						Buffer.from(job.transaction, 'hex')
					);
					const evidence =
						await this.options.chain.findConfirmation(transaction);
					if (!evidence) continue;
					await this.options.chain.verifyHeader(
						evidence.header,
						evidence.height
					);
					const merkle =
						evidence.txMerkleProof ??
						(evidence.transactions && evidence.txIndex !== undefined
							? proof.newTxMerkleProof(evidence.transactions, evidence.txIndex)
							: undefined);
					if (
						!merkle ||
						!proof.verifyTxMerkleProof(
							merkle,
							transaction,
							evidence.header.merkleRoot
						)
					)
						throw new Error('Invalid tower remedy confirmation');
					confirmedTowers.add(job.txid);
					if (job.status === 'superseded') {
						job.status = 'pending';
						delete job.replacement;
						this.write(this.jobKey(id, job.txid), job);
					}
					for (const input of transaction.txIn)
						competingInputs.set(pointString(input.prevOut), job.txid);
				}
				for (const job of allJobs.filter(
					(j) => j.towerCandidate && !confirmedTowers.has(j.txid)
				)) {
					const transaction = proof.decodeTx(
						Buffer.from(job.transaction, 'hex')
					);
					const replacement = transaction.txIn
						.map((i) => competingInputs.get(pointString(i.prevOut)))
						.find(Boolean);
					if (replacement) {
						job.status = 'superseded';
						job.replacement = replacement;
					} else if (job.status === 'superseded') {
						job.status = 'pending';
						delete job.replacement;
					}
					this.write(this.jobKey(id, job.txid), job);
				}
			}
			report.superseded.push(
				...allJobs
					.filter((job) => job.status === 'superseded')
					.map((job) => job.txid)
			);
			const jobs = allJobs.filter(
				(job) =>
					job.status !== 'superseded' &&
					(!job.towerCandidate ||
						!this.options.chain.findConfirmation ||
						confirmedTowers.has(job.txid))
			);
			report.pending.push(
				...allJobs
					.filter(
						(job) =>
							job.towerCandidate &&
							job.status === 'pending' &&
							!jobs.includes(job)
					)
					.map((job) => job.txid)
			);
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
