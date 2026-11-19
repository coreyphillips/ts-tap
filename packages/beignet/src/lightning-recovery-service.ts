import * as bitcoin from 'bitcoinjs-lib';
import {
	native,
	type IAssetChannel,
	type IChainMonitorState,
	type IChannelAuxiliaryState,
	type ITrackedOutput
} from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapfreighter,
	tapsend,
	TapError
} from 'ts-tap';
import { decodeAssetFunding } from './lightning-channel';
import {
	finalizeAssetSweep,
	assetInputKey,
	commitmentView
} from './lightning-recovery';

type ChannelSnapshot = ReturnType<IAssetChannel['getFullState']>;
/** The asset state of the channel's one funding output. */
function auxiliaryViews(state: ChannelSnapshot): IChannelAuxiliaryState[] {
	return state.auxiliaryState ? [state.auxiliaryState] : [];
}

/**
 * Who spent an HTLC output of a current commitment, read from the spend's
 * witness: the payment's preimage, when the spend reveals it. The engine
 * records this as `receivedHtlcSpend` only for an output whose script it
 * keeps and whose witness ends with that script. It keeps no script for an
 * asset channel's HTLC outputs, which are taproot, and their script-path
 * witness ends with the control block. On a current commitment the wallet
 * spends an HTLC it offered only by the timeout, without the preimage, and
 * one it received only with the preimage, so the preimage tells the
 * wallet's spend from the peer's. The spend is confirmed, so the chain has
 * checked its witness against the output; a script, when there is one, is
 * checked here too.
 */
function htlcSpendFromWitness(
	output: ITrackedOutput,
	broadcast: IChainMonitorState['commitmentBroadcast'] | undefined
): ITrackedOutput['receivedHtlcSpend'] {
	const { OUR_COMMITMENT, THEIR_CURRENT_COMMITMENT } =
		native.chain.CommitmentType;
	if (
		!broadcast ||
		(broadcast.commitmentType !== OUR_COMMITMENT &&
			broadcast.commitmentType !== THEIR_CURRENT_COMMITMENT) ||
		output.txid !== broadcast.txid ||
		(output.outputType !== native.chain.OutputType.OFFERED_HTLC &&
			output.outputType !== native.chain.OutputType.RECEIVED_HTLC) ||
		!output.resolutionTxid ||
		!output.resolutionTxHex ||
		!output.paymentHash
	)
		return undefined;
	try {
		const transaction = bitcoin.Transaction.fromHex(output.resolutionTxHex);
		if (transaction.getId() !== output.resolutionTxid) return undefined;
		const input = transaction.ins.find(
			(candidate) =>
				Buffer.from(candidate.hash).reverse().toString('hex') === output.txid &&
				candidate.index === output.outputIndex
		);
		if (!input) return undefined;
		const witness = input.witness.map((item) => Buffer.from(item));
		if (witness.length && witness[witness.length - 1][0] === 0x50)
			witness.pop();
		// A script path: a stack, the leaf and its control block.
		if (witness.length < 3) return undefined;
		if (output.witnessScript)
			bitcoin.payments.p2tr({ output: output.witnessScript, witness });
		const preimage = witness
			.slice(0, -2)
			.find(
				(item) =>
					item.length === 32 &&
					bitcoin.crypto.sha256(item).equals(output.paymentHash!)
			);
		return {
			txid: output.resolutionTxid,
			...(preimage ? { preimage: preimage.toString('hex') } : {})
		};
	} catch {
		return undefined;
	}
}

/**
 * Whether the spend of an output of the wallet's own commitment is the
 * peer's penalty, which the chain allows once the wallet has revoked that
 * commitment: a wallet restored from an old copy of its data can publish
 * one. The engine records the spend as confirmed and nothing more. The
 * internal key of an HTLC output and of a second-level output is the
 * revocation key, which only the peer can sign for, so a key-path spend of
 * one is the peer's. The to_local output's internal key is unspendable, and
 * the wallet spends it only by the leaf that checks its delay, so a spend by
 * a leaf without `OP_CHECKSEQUENCEVERIFY` is the peer's.
 */
function penaltyOfOwnCommitment(
	output: ITrackedOutput,
	broadcast: IChainMonitorState['commitmentBroadcast'] | undefined
): boolean {
	if (
		broadcast?.commitmentType !== native.chain.CommitmentType.OUR_COMMITMENT ||
		!output.resolutionTxid ||
		!output.resolutionTxHex ||
		output.auxiliarySweepAttempts?.[output.resolutionTxid]
	)
		return false;
	try {
		const transaction = bitcoin.Transaction.fromHex(output.resolutionTxHex);
		if (transaction.getId() !== output.resolutionTxid) return false;
		const input = transaction.ins.find(
			(candidate) =>
				Buffer.from(candidate.hash).reverse().toString('hex') === output.txid &&
				candidate.index === output.outputIndex
		);
		if (!input) return false;
		const witness = input.witness.map((item) => Buffer.from(item));
		if (witness.length && witness[witness.length - 1][0] === 0x50)
			witness.pop();
		if (output.outputType === native.chain.OutputType.TO_LOCAL) {
			if (output.txid !== broadcast.txid || witness.length < 3) return false;
			const leaf = bitcoin.script.decompile(witness[witness.length - 2]);
			return !!leaf && !leaf.includes(bitcoin.opcodes.OP_CHECKSEQUENCEVERIFY);
		}
		return (
			witness.length === 1 &&
			(output.outputType === native.chain.OutputType.OFFERED_HTLC ||
				output.outputType === native.chain.OutputType.RECEIVED_HTLC ||
				output.isSecondLevelHtlc === true)
		);
	} catch {
		return false;
	}
}

export interface AssetRecoveryNode {
	getRawChannel(
		channelId: Buffer
	): Pick<IAssetChannel, 'getFullState'> | null | undefined;
	getChannelMonitorState(channelId: Buffer): IChainMonitorState | undefined;
	listChannels(): { channelId: Buffer }[];
}
export interface AssetRecoveryOptions {
	node: AssetRecoveryNode;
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
	/** A transaction by its ID, to follow a sweep that was replaced. */
	getTransaction?(txid: string): Promise<proof.MsgTx>;
	/** Wallet-known internal keys for Bitcoin-only change added during fee funding. */
	noAssetAllocations?(
		transaction: proof.MsgTx
	): Promise<readonly tapsend.Allocation[]>;
	onError?(channelId: Buffer, error: Error): void;
	/**
	 * How often, in milliseconds, the wait for a sweep's confirmation asks
	 * the engine whether another transaction spent the output: 2000 when
	 * not given.
	 */
	sweepRecheckMs?: number;
}
export interface AssetRecoveryReport {
	channelId: string;
	completed: string[];
	pending: string[];
	superseded: string[];
	/** `code` is the error's own when it has one. */
	errors: { txid?: string; code?: string; message: string }[];
	/**
	 * The transactions on record that cannot be in a block before a known
	 * height, by their own time locks, with that height: a sweep whose
	 * relative lock has not passed yet. Each is in `pending` too. Recovery
	 * does not wait for their confirmation and counts them as no error, and
	 * takes each up again from the block before its height.
	 */
	waiting?: { txid: string; height: number }[];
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
	/** The height before which the transaction cannot be in a block, while that is past the next block. */
	waitingUntil?: number;
}
const prefix = 'tap/recovery/v1/';
/** BIP 68: a sequence with this bit sets no relative lock. */
const SEQUENCE_LOCK_DISABLED = 0x80000000;
/** BIP 68: a relative lock with this bit counts seconds, not blocks. */
const SEQUENCE_LOCK_SECONDS = 0x00400000;
const SEQUENCE_LOCK_MASK = 0x0000ffff;
/** A lock time below this is a height, at or above it a time. */
const LOCKTIME_THRESHOLD = 500_000_000;
const pointString = (point: asset.OutPoint): string =>
	`${Buffer.from(point.hash).reverse().toString('hex')}:${point.index}`;
const fileKey = (p: proof.Proof): string =>
	assetInputKey({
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
/** An error as a report lists it. */
const listed = (
	failure: Error,
	hash?: string
): AssetRecoveryReport['errors'][number] => ({
	...(hash === undefined ? {} : { txid: hash }),
	...(failure instanceof TapError ? { code: failure.code } : {}),
	message: failure.message
});

/** Durable close recovery. Every import follows full proof verification. */
export class AssetRecoveryService {
	private readonly running = new Map<string, Promise<AssetRecoveryReport>>();
	private timer?: ReturnType<typeof setInterval>;
	/** Channels a wait found new work for while a pass was under way. */
	private readonly again = new Set<string>();
	private readonly confirmations = new Map<
		string,
		Set<(error: Error) => void>
	>();
	constructor(private readonly options: AssetRecoveryOptions) {}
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
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Asset funding recovery registration is missing'
			);
		return registration.fundingKeys.map((key) => {
			const file = this.loadFile(id, key);
			if (!file)
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					'Asset funding history is missing'
				);
			return file;
		});
	}
	async registerFunding(
		channelId: Buffer,
		files: readonly Buffer[]
	): Promise<void> {
		const id = channelId.toString('hex');
		if (channelId.length !== 32)
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Invalid recovery channel ID'
			);
		const state = this.state(channelId);
		if (!state?.auxiliaryState)
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Asset channel is unavailable'
			);
		const decoded = files.map(proof.decodeFile),
			byKey = new Map(
				decoded.map((file) => [fileKey(proof.fileLastProof(file)), file])
			);
		const funding = auxiliaryViews(state)
			.map((aux) => decodeAssetFunding(aux.channelData).channel)
			.find(
				(candidate) =>
					candidate.fundedAssets.length > 0 &&
					candidate.fundedAssets.every((output) =>
						byKey.has(fileKey(output.proof))
					)
			);
		if (!funding)
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Funding histories do not match a retained funding epoch'
			);
		const keys: string[] = [];
		for (const output of funding.fundedAssets) {
			const key = fileKey(output.proof),
				file = byKey.get(key);
			if (!file)
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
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
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					'Invalid durable recovery registration'
				);
			return existing;
		}
		const supplied = await this.options.fundingProofs?.(channelId);
		if (supplied) {
			await this.registerFunding(channelId, supplied);
			return this.read<RecoveryChannel>(this.channelKey(id))!;
		}
		const funding = decodeAssetFunding(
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
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					'Complete channel funding history is unavailable'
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
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Recovery transaction changed kind'
					);
				if (existing.status === 'superseded') {
					// A close that lost to another spend of the funding, which
					// is confirmed and proven, stays ended however often it
					// is reported again.
					if (
						kind === 'commitment' &&
						existing.replacement &&
						this.read<RecoveryJob>(this.jobKey(id, existing.replacement))
							?.status === 'complete'
					)
						return;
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
		let unknownClose: TapError | undefined;
		if (broadcast) {
			const views = auxiliaryViews(state);
			if (broadcast.spentOutpoint) {
				const spent = broadcast.spentOutpoint;
				const matching = views.find((value) => {
					const output = decodeAssetFunding(value.channelData).channel
						.fundedAssets[0];
					if (!output) return false;
					const point = proof.proofOutPoint(output.proof);
					return (
						point.index === spent.outputIndex &&
						Buffer.from(point.hash).reverse().toString('hex') === spent.txid
					);
				});
				if (!matching)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Observed close spends an unknown asset funding epoch'
					);
				aux = matching;
			} else {
				const local =
					broadcast.commitmentType ===
					native.chain.CommitmentType.OUR_COMMITMENT;
				const matching = views.find((value) => {
					if (value.closeTransactions?.has(broadcast.txid)) return true;
					const data = commitmentView(
						value,
						local ? 'local' : 'remote',
						broadcast.commitmentNumber
					);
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
					if (!first)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Cooperative asset close has no outputs'
						);
					const transaction = broadcast.cooperativeTxHex
						? proof.decodeTx(Buffer.from(broadcast.cooperativeTxHex, 'hex'))
						: first.proof.anchorTx;
					if (txid(transaction) !== broadcast.txid)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Cooperative asset close transaction ID differs'
						);
					add('commitment', transaction, data);
				} else if (!this.read<RecoveryJob>(this.jobKey(id, broadcast.txid)))
					// Closed by a transaction this wallet has no asset record
					// for: said, with the code a host can show, once whatever
					// else was observed is on record.
					unknownClose = new TapError(
						BeignetLightningErrorCode.CloseUnknown,
						`the channel was closed by ${broadcast.txid}, a cooperative close this wallet holds no asset record for: its units cannot be proven from what is stored`,
						{ details: { channelId: id, txid: broadcast.txid } }
					);
			} else {
				const local =
					broadcast.commitmentType ===
					native.chain.CommitmentType.OUR_COMMITMENT;
				const view = commitmentView(
					aux,
					local ? 'local' : 'remote',
					broadcast.commitmentNumber
				);
				if (!view)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Observed commitment has no persisted asset view'
					);
				const first = outputs(
					tapchannelmsg.decodeCommitment(view.customData)
				)[0];
				if (!first)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Observed asset commitment has no outputs'
					);
				const transaction = broadcast.revokedTxHex
					? proof.decodeTx(Buffer.from(broadcast.revokedTxHex, 'hex'))
					: first.proof.anchorTx;
				if (txid(transaction) !== broadcast.txid)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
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
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					'Signed cooperative close is missing its asset proof view'
				);
			add('commitment', transaction, data);
		}
		const supersede = async (
			output: ITrackedOutput,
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
		let outputFailure: Error | undefined;
		for (const output of monitor?.trackedOutputs ?? []) {
			try {
				const evidence =
					output.receivedHtlcSpend ?? htlcSpendFromWitness(output, broadcast);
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
					if (!output.resolutionTxHex || !output.paymentHash)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Confirmed counterparty HTLC claim has incomplete witness evidence'
						);
					const transaction = bitcoin.Transaction.fromHex(
						output.resolutionTxHex
					);
					if (transaction.getId() !== output.resolutionTxid)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Counterparty HTLC claim transaction identity differs'
						);
					const input = transaction.ins.find(
						(candidate) =>
							Buffer.from(candidate.hash).reverse().toString('hex') ===
								output.txid && candidate.index === output.outputIndex
					);
					if (!input)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Counterparty HTLC claim spends another output'
						);
					const witness = input.witness.map((item) => Buffer.from(item));
					if (witness.length && witness[witness.length - 1][0] === 0x50)
						witness.pop();
					if (witness.length < 2)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Counterparty HTLC claim has no script witness'
						);
					// The engine keeps no script for an asset channel's HTLC
					// outputs. The spend is confirmed, so the chain has
					// checked its witness against the output.
					if (output.witnessScript)
						bitcoin.payments.p2tr({ output: output.witnessScript, witness });
					const preimage = witness
						.slice(0, -2)
						.find(
							(item) =>
								item.length === 32 &&
								bitcoin.crypto.sha256(item).equals(output.paymentHash!)
						);
					if (preimage?.toString('hex') !== evidence!.preimage)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Counterparty HTLC preimage evidence differs'
						);
					await supersede(output, output.resolutionTxid!);
					continue;
				}
				if (confirmed && penaltyOfOwnCommitment(output, broadcast)) {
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
				if (attempt) {
					if (!attempt.auxiliaryData)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Asset sweep attempt is missing its proof payload'
						);
					transaction = proof.decodeTx(Buffer.from(attempt.transaction, 'hex'));
					auxiliaryData = attempt.auxiliaryData;
					if (txid(transaction) !== selectedId)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Archived asset sweep transaction identity differs'
						);
				} else if (
					output.resolutionTxid &&
					output.resolutionTxid !== txid(transaction)
				) {
					// A confirmed spend that is none of the attempts the engine kept.
					// With attempts on record, only one whose proof payload was
					// stored here can be completed.
					const archived = this.read<RecoveryJob>(this.jobKey(id, selectedId));
					if (output.auxiliarySweepAttempts && !archived)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Confirmed asset sweep attempt has no retained proof payload'
						);
					if (!this.options.getTransaction)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Confirmed replacement recovery requires transaction lookup'
						);
					transaction = await this.options.getTransaction(
						output.resolutionTxid
					);
					if (txid(transaction) !== output.resolutionTxid)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Confirmed resolution transaction ID differs from returned bytes'
						);
					if (output.auxiliarySweepAttempts) {
						if (
							archived?.version !== 1 ||
							archived.channelId !== id ||
							archived.txid !== selectedId ||
							archived.kind !== 'sweep' ||
							archived.transaction !==
								proof.encodeTx(transaction).toString('hex')
						)
							throw new TapError(
								BeignetLightningErrorCode.Recovery,
								'Confirmed asset sweep attempt has no retained proof payload'
							);
						auxiliaryData = Buffer.from(archived.customData, 'hex');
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
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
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
					await supersede(output, selectedId);
				}
			} catch (error) {
				outputFailure ??= errorOf(error);
			}
		}
		if (outputFailure) throw outputFailure;
		if (unknownClose) throw unknownClose;
		return changed;
	}

	/**
	 * A confirmed transaction that spends the funding of a channel ends
	 * every other one that spends it: the commitment this wallet published
	 * when the cooperative close confirmed instead, or the reverse. Their
	 * jobs, and the sweeps of their outputs, would wait for a confirmation
	 * that cannot come.
	 */
	private supersedeConflicting(
		job: RecoveryJob,
		transaction: proof.MsgTx
	): void {
		const point = (input: proof.MsgTx['txIn'][number]): string =>
			`${Buffer.from(input.prevOut.hash).reverse().toString('hex')}:${
				input.prevOut.index
			}`;
		const spent = new Set(transaction.txIn.map(point));
		const scope = `${prefix}job/${job.channelId}/`;
		const others: { key: string; job: RecoveryJob; tx: proof.MsgTx }[] = [];
		for (const key of this.options.store.transaction((tx) => tx.keys(scope)))
			try {
				const other = this.read<RecoveryJob>(key);
				if (other && other.txid !== job.txid && other.status === 'pending')
					others.push({
						key,
						job: other,
						tx: proof.decodeTx(Buffer.from(other.transaction, 'hex'))
					});
			} catch {
				// A record that does not read back is said by the report.
			}
		const ended = new Set<string>();
		const end = (other: (typeof others)[number]): void => {
			other.job.status = 'superseded';
			other.job.replacement = job.txid;
			this.write(other.key, other.job);
			ended.add(other.job.txid);
			for (const reject of this.confirmations.get(other.job.txid) ?? [])
				reject(
					new Error('Asset close was superseded by a confirmed transaction')
				);
		};
		for (const other of others)
			if (
				other.job.kind === 'commitment' &&
				other.tx.txIn.some((input) => spent.has(point(input)))
			)
				end(other);
		for (const other of others)
			if (
				other.job.kind === 'sweep' &&
				other.tx.txIn.some((input) => ended.has(point(input).split(':')[0]))
			)
				end(other);
	}

	/**
	 * The wait for the confirmation of a job's transaction. The wait for a
	 * sweep is looked at again while it lasts: an engine can build the sweep
	 * of one output more than once, and the one on record here may be the
	 * one that lost. The engine's word that another transaction spent the
	 * output ends the wait at once, where the wait alone would last until
	 * the chain gives up on a transaction that cannot confirm.
	 */
	private async awaited(
		job: RecoveryJob,
		channelId: Buffer,
		transaction: proof.MsgTx
	): Promise<proof.AnchorBlock> {
		if (job.kind !== 'sweep') return this.confirmation(transaction);
		let looking = false;
		const timer = setInterval(() => {
			const state = looking ? undefined : this.state(channelId);
			if (!state?.auxiliaryState) return;
			looking = true;
			this.observe(channelId, state)
				.then((changed) => {
					if (changed) this.again.add(job.channelId);
				})
				// What an observation cannot read is said by the pass itself.
				.catch(() => undefined)
				.finally(() => {
					looking = false;
				});
		}, this.options.sweepRecheckMs ?? 2000);
		timer.unref?.();
		try {
			return await this.confirmation(transaction);
		} finally {
			clearInterval(timer);
		}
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
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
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
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					`Required asset history is missing: ${key}`
				);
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

	/**
	 * The height from which a transaction can be in a block, by its own
	 * time locks, where that is past the next block: its lock time, when
	 * that is a height and an input does not opt out of it, and for each
	 * input whose sequence sets a relative lock in blocks, the height of the
	 * block that holds what it spends and that many blocks more. Undefined
	 * when the next block can hold it as far as can be told: a lock in
	 * seconds, and an output whose block the chain does not give, count for
	 * nothing, and nothing does while the chain cannot give its height.
	 */
	private async validFrom(
		transaction: proof.MsgTx
	): Promise<number | undefined> {
		const chain = this.options.chain;
		let tip: number;
		try {
			tip = await chain.currentHeight();
		} catch {
			return undefined;
		}
		if (!Number.isSafeInteger(tip)) return undefined;
		let from = 0;
		if (
			transaction.lockTime > 0 &&
			transaction.lockTime < LOCKTIME_THRESHOLD &&
			transaction.txIn.some((input) => input.sequence >>> 0 !== 0xffffffff)
		)
			from = transaction.lockTime + 1;
		if (transaction.version >= 2) {
			const heights = new Map<string, number | undefined>();
			for (const input of transaction.txIn) {
				const sequence = input.sequence >>> 0;
				const blocks = sequence & SEQUENCE_LOCK_MASK;
				if (
					sequence & SEQUENCE_LOCK_DISABLED ||
					sequence & SEQUENCE_LOCK_SECONDS ||
					!blocks
				)
					continue;
				const parent = Buffer.from(input.prevOut.hash);
				const key = parent.toString('hex');
				if (!heights.has(key)) {
					let height: number | undefined;
					try {
						height = await chain.txBlockHeight(parent);
					} catch {
						// Not in a block, or the chain cannot say: no height.
						height = undefined;
					}
					heights.set(
						key,
						Number.isSafeInteger(height) && height! > 0 ? height : undefined
					);
				}
				const at = heights.get(key);
				if (at !== undefined) from = Math.max(from, at + blocks);
			}
		}
		return from > tip + 1 ? from : undefined;
	}

	/**
	 * Brings back what a job's transaction carries once it confirmed.
	 * Resolves to a height, with nothing waited for, when the transaction
	 * cannot be in a block before it.
	 */
	private async process(
		job: RecoveryJob,
		registration: RecoveryChannel
	): Promise<number | undefined> {
		const channelId = Buffer.from(job.channelId, 'hex');
		if (job.status === 'complete') {
			try {
				for (const key of job.outputs) {
					const file = this.loadFile(job.channelId, key);
					if (!file)
						throw new TapError(
							BeignetLightningErrorCode.Recovery,
							'Recovered proof history is missing'
						);
					await proof.verifyFile(file, this.options.verifier);
				}
				if (job.kind === 'commitment')
					this.supersedeConflicting(
						job,
						proof.decodeTx(Buffer.from(job.transaction, 'hex'))
					);
				return undefined;
			} catch {
				await this.quarantine(job);
				job.status = 'pending';
			}
		}
		const transaction = proof.decodeTx(Buffer.from(job.transaction, 'hex'));
		// A sweep its own time lock keeps out of the next block cannot
		// confirm before that height: it is not waited for, and is no error.
		const until =
			job.kind === 'sweep' ? await this.validFrom(transaction) : undefined;
		if (until !== undefined) {
			if (job.waitingUntil !== until || job.error !== undefined) {
				job.waitingUntil = until;
				delete job.error;
				this.write(this.jobKey(job.channelId, job.txid), job);
			}
			return until;
		}
		if (job.outputs.length) await this.quarantine(job);
		job.attempts++;
		delete job.error;
		delete job.waitingUntil;
		this.write(this.jobKey(job.channelId, job.txid), job);
		const block = await this.awaited(job, channelId, transaction);
		if (job.kind === 'commitment') this.supersedeConflicting(job, transaction);
		if (
			this.read<RecoveryJob>(this.jobKey(job.channelId, job.txid))?.status ===
			'superseded'
		)
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Asset sweep was superseded'
			);
		const auxiliaryData = Buffer.from(job.customData, 'hex');
		const resolution =
			job.kind === 'sweep'
				? tapchannelmsg.decodeContractResolution(auxiliaryData)
				: undefined;
		const requiredKeys = resolution
			? resolution.firstLevelSweepPackets.flatMap((packet) =>
					packet.inputs.map((input) => assetInputKey(input.prevId))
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
				const key = previous ? assetInputKey(previous) : undefined;
				const history =
					key && fundingKeys.has(key) ? histories.get(key) : undefined;
				if (!history)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Close output does not match an exact funding input'
					);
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
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Child recovery is missing the signed parent transaction'
					);
				parent = {
					transaction: bitcoin.Transaction.fromBuffer(proof.encodeTx(parentTx)),
					block: await this.confirmation(parentTx),
					noAssetAllocations: await this.options.noAssetAllocations?.(parentTx)
				};
			}
			const finalized = await finalizeAssetSweep({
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
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Asset sweep was superseded'
			);
		job.outputs = completed.map((file) => this.saveFile(job.channelId, file));
		this.write(this.jobKey(job.channelId, job.txid), job);
		for (const file of completed) await this.importFile(channelId, file);
		if (
			this.read<RecoveryJob>(this.jobKey(job.channelId, job.txid))?.status ===
			'superseded'
		) {
			await this.quarantine(job);
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Asset sweep was superseded'
			);
		}
		job.status = 'complete';
		delete job.error;
		this.write(this.jobKey(job.channelId, job.txid), job);
		return undefined;
	}

	private storedJobs(id: string, report: AssetRecoveryReport): RecoveryJob[] {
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
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Invalid stored recovery job'
					);
				if (txid(proof.decodeTx(Buffer.from(job.transaction, 'hex'))) !== hash)
					throw new TapError(
						BeignetLightningErrorCode.Recovery,
						'Stored recovery transaction identity differs'
					);
				if (job.kind === 'commitment')
					tapchannelmsg.decodeCommitment(Buffer.from(job.customData, 'hex'));
				else
					tapchannelmsg.decodeContractResolution(
						Buffer.from(job.customData, 'hex')
					);
				jobs.push(job);
			} catch (error) {
				const failure = errorOf(error);
				report.errors.push(listed(failure, hash));
				this.options.onError?.(Buffer.from(id, 'hex'), failure);
			}
		}
		return jobs;
	}

	recover(channelId: Buffer): Promise<AssetRecoveryReport> {
		const id = channelId.toString('hex'),
			running = this.running.get(id);
		if (running) {
			const state = this.state(channelId);
			if (!state?.auxiliaryState) return running;
			return this.observe(channelId, state).then((changed) =>
				changed ? running.then(() => this.recover(channelId)) : running
			);
		}
		// A pass during which a wait found other work on record is followed
		// by one that does that work.
		const pass = (): Promise<AssetRecoveryReport> =>
			this.recoverOne(channelId).then((report) =>
				this.again.delete(id) ? pass() : report
			);
		this.again.delete(id);
		const operation = pass().finally(() => this.running.delete(id));
		this.running.set(id, operation);
		return operation;
	}
	private async recoverOne(channelId: Buffer): Promise<AssetRecoveryReport> {
		const id = channelId.toString('hex'),
			report: AssetRecoveryReport = {
				channelId: id,
				completed: [],
				pending: [],
				superseded: [],
				errors: [],
				waiting: []
			};
		try {
			const state = this.state(channelId);
			let registration = this.read<RecoveryChannel>(this.channelKey(id));
			if (
				state?.auxiliaryState &&
				decodeAssetFunding(state.auxiliaryState.channelData).channel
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
					report.errors.push(listed(failure));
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
				throw new TapError(
					BeignetLightningErrorCode.Recovery,
					'Invalid durable recovery registration'
				);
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
						const until = await this.process(job, registration!);
						if (until !== undefined) {
							report.pending.push(job.txid);
							report.waiting!.push({ txid: job.txid, height: until });
							return;
						}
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
						report.errors.push(listed(failure, job.txid));
						this.options.onError?.(channelId, failure);
					}
				});
				processing.set(job.txid, task);
				return task;
			};
			await Promise.all(jobs.map(run));
		} catch (error) {
			const failure = errorOf(error);
			report.errors.push(listed(failure));
			this.options.onError?.(channelId, failure);
		}
		return report;
	}
	/**
	 * Where the assets of each closed channel stand, by hex channel ID:
	 * `pending` while a close or sweep is still to confirm and be proven, or
	 * an asset output of a commitment is yet to be swept, and `complete` once
	 * every transaction on record is proven. A channel with no close on
	 * record is absent. A record that does not read back counts as pending.
	 */
	statuses(): Map<string, 'pending' | 'complete'> {
		const statuses = new Map<string, 'pending' | 'complete'>();
		const jobs = `${prefix}job/`,
			channels = `${prefix}channel/`;
		const keys = this.options.store.transaction((tx) => ({
			jobs: tx.keys(jobs),
			channels: tx.keys(channels)
		}));
		for (const key of keys.jobs) {
			const id = key.slice(jobs.length).split('/')[0];
			if (statuses.get(id) === 'pending') continue;
			let status: RecoveryJob['status'] | undefined;
			try {
				status = this.read<RecoveryJob>(key)?.status;
			} catch {
				status = 'pending';
			}
			if (status === 'pending' || status === 'complete')
				statuses.set(id, status);
		}
		for (const key of keys.channels) {
			const id = key.slice(channels.length);
			if (statuses.get(id) === 'pending' || !/^[0-9a-f]{64}$/.test(id))
				continue;
			const monitor = this.options.node.getChannelMonitorState(
				Buffer.from(id, 'hex')
			);
			if (
				(monitor?.commitmentBroadcast && !statuses.has(id)) ||
				monitor?.trackedOutputs.some(
					(output) =>
						output.auxiliaryData !== undefined &&
						output.status !== native.chain.OutputStatus.SPEND_CONFIRMED &&
						output.status !== native.chain.OutputStatus.IRREVOCABLY_RESOLVED
				)
			)
				statuses.set(id, 'pending');
		}
		return statuses;
	}
	/**
	 * The height each closed channel's recovery waits for, by hex channel
	 * ID: the lowest from which a transaction of it still pending can be in
	 * a block, where its own time lock keeps it out of the blocks before.
	 */
	waits(): Map<string, number> {
		const waits = new Map<string, number>();
		const jobs = `${prefix}job/`;
		for (const key of this.options.store.transaction((tx) => tx.keys(jobs))) {
			let job: RecoveryJob | undefined;
			try {
				job = this.read<RecoveryJob>(key);
			} catch {
				continue;
			}
			const until = job?.waitingUntil;
			if (job?.status !== 'pending' || !Number.isSafeInteger(until)) continue;
			const id = key.slice(jobs.length).split('/')[0];
			waits.set(id, Math.min(waits.get(id) ?? until!, until!));
		}
		return waits;
	}
	async resume(channelId?: Buffer): Promise<AssetRecoveryReport[]> {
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
			throw new TapError(
				BeignetLightningErrorCode.Recovery,
				'Invalid recovery polling interval'
			);
		this.stop();
		const tick = (): void => {
			void this.resume().catch((error) =>
				this.options.onError?.(Buffer.alloc(0), errorOf(error))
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
