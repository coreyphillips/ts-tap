import {
	isTapError,
	TapError,
	WalletErrorCode,
	type TapErrorCode
} from '../errors';
import type { TapNetwork } from '../address/params';
import { assetId as idOf } from '../asset/commitment';
import { decodeAsset, encodeAsset } from '../asset/codec';
import { formatOutPoint, parseOutPoint } from '../asset/genesis';
import {
	decodeGroupKeyReveal,
	encodeGroupKeyReveal,
	type GroupKeyReveal
} from '../asset/group-key';
import type { Asset, OutPoint } from '../asset/types';
import {
	TapCommitment,
	TapCommitmentVersion
} from '../commitment/tap-commitment';
import { networkActivationHeight } from '../proof/activation';
import {
	anchorOutputKey,
	createMintingProofs,
	placeholderBlock,
	type AnchorBlock,
	type AnchorOutput
} from '../proof/create';
import { decodeFile, encodeFile, FileVersion, newFile } from '../proof/file';
import { decodeTxMerkleProof, encodeTxMerkleProof } from '../proof/merkle';
import {
	decodeMetaReveal,
	encodeMetaReveal,
	type MetaReveal
} from '../proof/meta';
import type { Proof } from '../proof/proof';
import {
	decodeTapscriptPreimage,
	encodeTapscriptPreimage,
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../commitment/tapscript';
import {
	decodeBlockHeader,
	decodeTx,
	encodeBlockHeader,
	encodeTx,
	txid,
	type MsgTx
} from '../proof/tx';
import type { VerifierContext } from '../proof/verifier';
import { verifyFile } from '../proof/verify';
import { computeTaprootScript } from '../tapscript/tx';
import { exportAnchors } from './anchors';
import { TapgardenErrorCode } from './errors';
import { maxFeeRecord } from './fee';
import { storesLock, type FlowLock } from './lock';
import {
	anchorMerkleProof,
	buriedBlock,
	checkDepth,
	checkNetwork,
	DEFAULT_REORG_SAFE_DEPTH,
	defaultMinConfirmations
} from './reorg';
import {
	recordScriptKeyType,
	DUMMY_ANCHOR_VALUE,
	keyFromRecord,
	keyRecord,
	signGroupWitness,
	sproutAsset
} from './genesis';
import {
	BatchState,
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetGroupRecord,
	type AssetSigner,
	type ChainBridge,
	type KeyRing,
	type MintBatch,
	type MintStores,
	type OwnedAssetRecord,
	type SeedlingRecord,
	type WalletAnchor
} from './interface';
import {
	GroupKeyVersion,
	seedlingDecDisplay,
	tweakedScriptKey,
	validateSeedling
} from './seedling';
import { findAsset } from './query';
import type { Seedling } from './seedling';
import {
	batchView,
	fetchMeta,
	listBalances,
	listGroups,
	listUtxos,
	stamp,
	type AssetBalance,
	type BalanceOptions,
	type BatchQuery,
	type BatchView,
	type GroupBalance,
	type GroupView,
	type UtxoView
} from './views';

export interface MinterConfig {
	keyRing: KeyRing;
	signer: AssetSigner;
	wallet: WalletAnchor;
	chain: ChainBridge;
	stores: MintStores;
	/**
	 * Serializes work on one batch. By default only coordinators given this
	 * same `stores` object exclude each other. A host whose stores another
	 * object or process can also reach should pass a lock that covers them.
	 */
	lock?: FlowLock;
	/**
	 * The network the wallet is on. It sets the activation height and the
	 * confirmation depth, so the constructor throws UnknownNetwork without it.
	 */
	network: TapNetwork;
	/**
	 * Overrides the network's activation height, the block from which the
	 * stricter transfer proof rules apply. Only for a chain whose height is
	 * not in `proof.ACTIVATION_HEIGHTS`.
	 */
	activationHeight?: number;
	/**
	 * Confirmations the genesis transaction needs before proofs are built,
	 * stored and published. {@link defaultMinConfirmations} by default.
	 */
	minConfirmations?: number;
	/**
	 * repairProofs() re-checks batches whose block has fewer confirmations
	 * than this. {@link DEFAULT_REORG_SAFE_DEPTH} by default, and never less
	 * than minConfirmations.
	 */
	reorgSafeDepth?: number;
	/** Transition version of the minting proofs. V1 by default. */
	proofVersion?: number;
	/** V2 by default, as tapd's new mints. */
	tapCommitmentVersion?: number;
	/** {@link DUMMY_ANCHOR_VALUE} by default. */
	anchorValue?: bigint;
	/** Optional issuance proof publisher, retried until successful. */
	proofPublisher?: {
		deliverProof(
			locator: {
				assetId: string;
				scriptKey: string;
				anchorOutPoint: string;
				groupKey?: string;
			},
			file: Buffer
		): Promise<void>;
	};
}

export interface MintResult {
	batchId: string;
	state: BatchState;
	/** In seedling order. */
	assetIds: Buffer[];
	anchorOutPoint: OutPoint;
}

/** A finalized batch whose proofs repairProofs() rebuilt, or failed to. */
export interface BatchRepair {
	batchId: string;
	/** Set when the batch could not be repaired. Its stored proofs are unchanged. */
	error?: unknown;
}

/** Which batches {@link Minter.resume} carries on with. All of them by default. */
export interface ResumeBatchesOptions {
	/** Only batches with one of these IDs. An empty list resumes none. */
	ids?: readonly string[];
	/** Only batches this returns true for, called with each stored batch. */
	filter?: (batch: MintBatch) => boolean;
}

/** What resume() did with one batch. */
export interface BatchOutcome {
	batchId: string;
	/** The stored state once the attempt ended. */
	state: BatchState;
	/** The finalized batch. Absent when the attempt failed. */
	result?: MintResult;
	/** Why the batch stopped short of Finalized. */
	error?: unknown;
}

const hex = (b: Buffer): string => b.toString('hex');
const unhex = (s: string): Buffer => Buffer.from(s, 'hex');

const fail = (code: TapErrorCode, msg?: string): never => {
	throw new TapError(code, msg);
};

// The same rule the freighter applies to a send's fee rate.
const checkFeeRate = (feeRate: unknown): number =>
	typeof feeRate === 'number' && Number.isFinite(feeRate) && feeRate > 0
		? feeRate
		: fail(TapgardenErrorCode.InvalidFeeRate, `${feeRate} sat/vB`);

const checkMaxFee = (maxFee: unknown): string | undefined =>
	maxFee === undefined
		? undefined
		: (maxFeeRecord(maxFee) ??
			fail(TapgardenErrorCode.InvalidFeeRate, `maxFee of ${String(maxFee)}`));

const p2tr = (outputKey: Buffer): Buffer =>
	computeTaprootScript(outputKey.subarray(1));

// Hashing is what checks a preimage, and it refuses a leaf that is itself a
// Taproot Asset commitment. Decoding catches one too large to read back
// once the batch is frozen.
const checkSibling = (p: TapscriptPreimage): Buffer => {
	try {
		tapscriptPreimageTapHash(p);
		const enc = encodeTapscriptPreimage(p);
		decodeTapscriptPreimage(enc);
		return enc;
	} catch (e) {
		return fail(TapgardenErrorCode.InvalidTapscriptSibling, String(e));
	}
};

/** Options of {@link Minter.finalize}. */
export interface FinalizeOptions {
	/** sat/vB, not tapd's sat/kw. */
	feeRate: number;
	/**
	 * A tapscript leaf or branch the anchor output commits to next to the
	 * assets, tapd's batch sibling. Build one with `preimageFromLeaf` or
	 * `preimageFromBranch`.
	 */
	tapscriptSibling?: TapscriptPreimage;
	/**
	 * The most the genesis transaction may pay in miner fee, in sats. Funding
	 * above it throws WalletErrorCode.FeeAboveLimit before anything is signed,
	 * and so does a wallet that reports no fee. It is stored with the batch,
	 * so funding again after a restart keeps to it.
	 */
	maxFee?: bigint;
}

/** Lock key of the pending batch; batch IDs are hex and cannot clash. */
const PENDING = 'pending';

/** The key a seedling's asset is held at. */
const seedlingScriptKey = (s: SeedlingRecord): Buffer =>
	tweakedScriptKey(
		unhex(s.scriptKey.pubKey),
		s.scriptKeyTweak ? unhex(s.scriptKeyTweak) : undefined
	);

const batchSibling = (b: MintBatch): TapscriptPreimage | undefined =>
	b.tapscriptSibling
		? decodeTapscriptPreimage(unhex(b.tapscriptSibling))
		: undefined;

const isCancelled = (b: MintBatch): boolean =>
	b.state === BatchState.SeedlingCancelled ||
	b.state === BatchState.SproutCancelled;

/**
 * Mints assets, tapd's ChainPlanter and BatchCaretaker in one. Seedlings are
 * queued into a pending batch; finalizing it funds, signs and broadcasts the
 * genesis transaction, and confirmation turns it into verified proof files.
 * The batch is stored after every stage, and a new Minter over the same
 * stores picks it up where it stopped. Calls are serialized per batch
 * through the config's lock, which by default covers every Minter given
 * the same `stores` object.
 */
export class Minter {
	private readonly cfg: MinterConfig;
	private readonly lock: FlowLock;

	private readonly depth: number;
	private readonly safeDepth: number;

	constructor(cfg: MinterConfig) {
		checkNetwork(cfg.network);
		this.cfg = cfg;
		this.lock = cfg.lock ?? storesLock(cfg.stores);
		this.depth = checkDepth(
			cfg.minConfirmations ?? defaultMinConfirmations(cfg.network),
			'minConfirmations'
		);
		this.safeDepth = Math.max(
			this.depth,
			checkDepth(
				cfg.reorgSafeDepth ?? DEFAULT_REORG_SAFE_DEPTH,
				'reorgSafeDepth'
			)
		);
	}

	// Each call reads the batch and writes it back, so overlapping ones would
	// fund it twice.
	private locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
		return this.lock(`mint:${key}`, fn);
	}

	private get stores(): MintStores {
		return this.cfg.stores;
	}

	private async save(b: MintBatch): Promise<void> {
		stamp(b);
		await this.stores.batches.putBatch(b);
	}

	/** The batch still accepting seedlings, if any. */
	async pendingBatch(): Promise<MintBatch | undefined> {
		const all = await this.stores.batches.listBatches();
		return all.find((b) => b.state === BatchState.Pending);
	}

	async getBatch(id: string): Promise<MintBatch> {
		const b = await this.stores.batches.getBatch(id);
		if (!b) return fail(TapgardenErrorCode.BatchNotFound, id);
		return b;
	}

	/**
	 * Every stored batch matching `query`, whatever its state, cancelled ones
	 * included, oldest first. getBatch() returns the stored record.
	 */
	async listBatches(query: BatchQuery = {}): Promise<BatchView[]> {
		return (await this.stores.batches.listBatches())
			.filter((b) => !query.states || query.states.includes(b.state))
			.map(batchView)
			.sort((x, y) => (x.createdAt ?? 0) - (y.createdAt ?? 0));
	}

	/** Validates a seedling and adds it to the pending batch, starting one if needed. */
	queue(s: Seedling): Promise<{ batchId: string }> {
		return this.locked(PENDING, () => this.addSeedling(s));
	}

	private async addSeedling(s: Seedling): Promise<{ batchId: string }> {
		validateSeedling(s);
		const decimalDisplay = seedlingDecDisplay(s.meta);
		let batch = await this.pendingBatch();
		if (batch?.seedlings.some((x) => x.name === s.name)) {
			fail(TapgardenErrorCode.DuplicateSeedling, s.name);
		}
		let group: { type: number; decimalDisplay: number } | undefined;
		if (s.groupKey) {
			const g = await this.stores.assets.getGroup(hex(s.groupKey));
			if (!g) return fail(TapgardenErrorCode.UnknownGroup, hex(s.groupKey));
			group = { type: g.anchorType, decimalDisplay: g.decimalDisplay };
		}
		if (s.groupAnchor !== undefined) {
			const a = batch?.seedlings.find((x) => x.name === s.groupAnchor);
			if (!a?.groupInternalKey) {
				return fail(TapgardenErrorCode.UnknownGroupAnchor, s.groupAnchor);
			}
			group = a;
		}
		if (group && group.type !== s.type) {
			fail(TapgardenErrorCode.GroupTypeMismatch, `group is type ${group.type}`);
		}
		if (group && group.decimalDisplay !== decimalDisplay) {
			fail(
				TapgardenErrorCode.DecDisplayMismatch,
				`group has decimal display ${group.decimalDisplay}`
			);
		}
		const ring = this.cfg.keyRing;
		if (!batch) {
			const k = await ring.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
			// A stored batch with this fresh key means the key ring's index
			// counter went backwards. Saving would replace that batch.
			if (await this.stores.batches.getBatch(hex(k.pubKey)))
				fail(TapgardenErrorCode.KeyReused, `batch ${hex(k.pubKey)}`);
			batch = {
				id: hex(k.pubKey),
				state: BatchState.Pending,
				batchKey: keyRecord(k),
				seedlings: []
			};
		}
		const scriptKey =
			s.scriptKey?.rawKey ??
			(await ring.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY));
		const groupKey = s.newGroup
			? (s.groupInternalKey ??
				(await ring.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY)))
			: undefined;
		batch.seedlings.push({
			name: s.name,
			type: s.type,
			amount: s.amount.toString(),
			assetVersion: s.assetVersion ?? 0,
			...(s.meta ? { meta: hex(encodeMetaReveal(s.meta)) } : {}),
			decimalDisplay,
			...(groupKey
				? {
						groupInternalKey: keyRecord(groupKey),
						groupKeyVersion: s.groupKeyVersion ?? GroupKeyVersion.V0
					}
				: {}),
			...(s.groupTapscriptRoot
				? { groupTapscriptRoot: hex(s.groupTapscriptRoot) }
				: {}),
			...(s.groupKey ? { groupKey: hex(s.groupKey) } : {}),
			...(s.groupAnchor !== undefined ? { groupAnchor: s.groupAnchor } : {}),
			scriptKey: keyRecord(scriptKey),
			...(s.scriptKey?.tweak?.length
				? { scriptKeyTweak: hex(s.scriptKey.tweak) }
				: {})
		});
		await this.save(batch);
		return { batchId: batch.id };
	}

	/**
	 * Freezes the pending batch, then funds, signs and broadcasts its genesis
	 * transaction. A failure leaves the batch frozen, out of reach of queue(),
	 * and resume() mints it later. A caller that would rather queue its
	 * seedlings again should cancel() it first; listBatches() shows it.
	 *
	 * `feeRate` is in sat/vB, not tapd's sat/kw: 1 sat/vB is 250 sat/kw. A
	 * rate that is not finite and above zero throws InvalidFeeRate, and a
	 * sibling that cannot be hashed InvalidTapscriptSibling. Both leave the
	 * batch pending.
	 */
	async finalize(opts: FinalizeOptions): Promise<MintResult> {
		const { id } = await this.freeze(opts);
		return this.result(await this.advance(id, BatchState.Broadcast));
	}

	/**
	 * Closes the pending batch to new seedlings and stores its fee rate,
	 * sibling and fee ceiling, the first step of finalize(). Nothing is
	 * funded, signed or broadcast. advance() takes the batch on from here one
	 * stage at a time, so a host can stop at Committed, show batchFee() of
	 * the funded transaction, and then either advance() or cancel().
	 *
	 * resume() carries every frozen batch to the end. A host that holds a
	 * batch back for its user must leave it out with resume()'s `ids` or
	 * `filter`.
	 */
	freeze(opts: FinalizeOptions): Promise<MintBatch> {
		return this.locked(PENDING, () => this.freezePending(opts));
	}

	private async freezePending(opts: FinalizeOptions): Promise<MintBatch> {
		checkFeeRate(opts.feeRate);
		const maxFee = checkMaxFee(opts.maxFee);
		const sibling = opts.tapscriptSibling
			? checkSibling(opts.tapscriptSibling)
			: undefined;
		const batch = await this.pendingBatch();
		if (!batch || batch.seedlings.length === 0) {
			return fail(TapgardenErrorCode.EmptyBatch);
		}
		batch.state = BatchState.Frozen;
		batch.feeRate = opts.feeRate;
		if (maxFee !== undefined) batch.maxFee = maxFee;
		if (sibling) batch.tapscriptSibling = hex(sibling);
		await this.save(batch);
		return batch;
	}

	/** Waits for the genesis transaction to confirm, then builds and stores the proofs. */
	async waitForConfirmation(batchId: string): Promise<MintResult> {
		return this.result(await this.advance(batchId, BatchState.Finalized));
	}

	/**
	 * Abandons a batch whose genesis transaction is not yet signed, and
	 * releases its fee inputs. resume() never funds or broadcasts it. As in
	 * tapd, a batch with built assets becomes SproutCancelled and an earlier
	 * one SeedlingCancelled. Cancelling twice repeats only the release.
	 */
	cancel(batchId: string): Promise<MintBatch> {
		// The pending lock keeps a queue() that read the batch as Pending from
		// storing it again over the cancellation.
		return this.locked(batchId, () =>
			this.locked(PENDING, () => this.abandon(batchId))
		);
	}

	private async abandon(id: string): Promise<MintBatch> {
		const b = await this.getBatch(id);
		if (!isCancelled(b)) {
			// A stored signed transaction may have been broadcast even though
			// Broadcast was never stored.
			if (b.state >= BatchState.Broadcast || b.genesis?.signedTx) {
				fail(TapgardenErrorCode.NotCancellable, `${id} state ${b.state}`);
			}
			b.state = b.genesis
				? BatchState.SproutCancelled
				: BatchState.SeedlingCancelled;
			// Stored before the release, so a crash in between leaves a
			// cancelled batch whose release cancel() can repeat, never a live
			// one whose fee inputs another spend could take.
			await this.save(b);
		}
		await this.cfg.wallet.releaseFunding?.(`mint:${id}`);
		return b;
	}

	/**
	 * Carries every frozen batch that is neither finalized nor cancelled to
	 * the end, all at once, so no batch waits on another's confirmation. A
	 * batch stored after broadcast is never funded again: its stored
	 * transaction is broadcast again before the wait. Returns one outcome per
	 * batch in store order. A batch that fails carries its error and stored
	 * state there, and does not stop the others.
	 *
	 * A pending batch is never touched: it has no fee rate until it is
	 * frozen. A batch frozen or committed for a preview is carried on like
	 * any other, so a host that waits for its user names the batches to
	 * resume with `ids`, or leaves some out with `filter`.
	 */
	async resume(opts: ResumeBatchesOptions = {}): Promise<BatchOutcome[]> {
		const ids = opts.ids && new Set(opts.ids);
		const live = (await this.stores.batches.listBatches()).filter(
			(b) =>
				b.state >= BatchState.Frozen &&
				b.state < BatchState.Finalized &&
				(!ids || ids.has(b.id)) &&
				(!opts.filter || opts.filter(b))
		);
		const out = await Promise.all(
			live.map(async (b): Promise<BatchOutcome | undefined> => {
				try {
					const result = this.result(
						await this.advance(b.id, BatchState.Finalized)
					);
					return { batchId: b.id, state: result.state, result };
				} catch (error) {
					// cancel() may have run since the listing.
					if (isTapError(error, TapgardenErrorCode.BatchCancelled)) {
						return undefined;
					}
					const stored = await this.stores.batches
						.getBatch(b.id)
						.catch(() => undefined);
					return { batchId: b.id, state: (stored ?? b).state, error };
				}
			})
		);
		return out.filter((o): o is BatchOutcome => o !== undefined);
	}

	async listAssets(): Promise<OwnedAssetRecord[]> {
		return this.stores.assets.listAssets();
	}

	/**
	 * The balance of every asset ID held, or with `groupBy: 'groupKey'` of
	 * every group. Watch-only, spent and burnt records never count.
	 */
	listBalances(
		opts?: BalanceOptions & { groupBy?: 'assetId' }
	): Promise<AssetBalance[]>;
	listBalances(
		opts: BalanceOptions & { groupBy: 'groupKey' }
	): Promise<GroupBalance[]>;
	listBalances(opts?: BalanceOptions): Promise<AssetBalance[] | GroupBalance[]>;
	listBalances(
		opts: BalanceOptions = {}
	): Promise<AssetBalance[] | GroupBalance[]> {
		return listBalances(this.stores.assets, opts);
	}

	/** Every anchor output holding a spendable asset, with the assets in it. */
	listUtxos(): Promise<UtxoView[]> {
		return listUtxos(this.stores.assets);
	}

	/** Every group this wallet holds an asset of or can issue into. */
	listGroups(): Promise<GroupView[]> {
		return listGroups(this.stores.assets);
	}

	/**
	 * The meta reveal from the asset's issuance proof, undefined when it was
	 * minted without one. Throws ProofNotFound for an asset with no stored proof.
	 */
	fetchMeta(assetId: Buffer): Promise<MetaReveal | undefined> {
		return fetchMeta(this.stores, assetId);
	}

	/**
	 * The encoded proof file of an asset held at `scriptKey`. Without
	 * `anchorOutPoint` it is the file of the one unspent record, and
	 * AmbiguousProof is thrown when several records could be meant.
	 */
	async exportProof(
		assetId: Buffer,
		scriptKey: Buffer,
		anchorOutPoint?: string
	): Promise<Buffer> {
		const key = `${hex(assetId)}:${hex(scriptKey)}`;
		let op = anchorOutPoint;
		if (op === undefined) {
			const ops = await exportAnchors(
				this.stores.assets,
				hex(assetId),
				hex(scriptKey)
			);
			if (ops.length > 1) fail(TapgardenErrorCode.AmbiguousProof, key);
			op = ops[0] ?? fail(TapgardenErrorCode.ProofNotFound, key);
		}
		const f = await this.stores.proofs.getProofFile(
			hex(assetId),
			hex(scriptKey),
			op
		);
		return f ?? fail(TapgardenErrorCode.ProofNotFound, `${key}:${op}`);
	}

	/** What {@link verifyFile} needs, backed by the chain bridge and the asset store. */
	verifierContext(): VerifierContext {
		const { chain, stores, network } = this.cfg;
		const activationHeight =
			this.cfg.activationHeight ?? networkActivationHeight(network);
		return {
			headerVerifier: (h, height) => chain.verifyHeader(h, height),
			groupVerifier: async (groupKey): Promise<void> => {
				if (!(await stores.assets.getGroup(hex(groupKey)))) {
					throw new TapError(TapgardenErrorCode.UnknownGroup, hex(groupKey));
				}
			},
			chainLookup: chain,
			...(activationHeight !== undefined ? { activationHeight } : {})
		};
	}

	/**
	 * Carries a frozen batch forward until it reaches `target`, Finalized by
	 * default, and returns it as stored. A batch already at or past `target`
	 * is returned unchanged, and a cancelled one throws BatchCancelled.
	 *
	 * Each stage is stored before the next starts:
	 * - Committed: funded and the assets built. The fee is known, nothing is
	 *   signed by the wallet, and cancel() releases the fee inputs.
	 * - Broadcast: signed and sent. cancel() refuses from here on.
	 * - Confirmed, then Finalized: mined, then proofs built and stored.
	 *
	 * The batch is read under its lock, so a caller that waited carries on
	 * from what the one before it stored.
	 */
	advance(
		id: string,
		target: BatchState = BatchState.Finalized
	): Promise<MintBatch> {
		return this.locked(id, async () => {
			if (
				!Number.isInteger(target) ||
				target < BatchState.Frozen ||
				target > BatchState.Finalized
			)
				fail(TapgardenErrorCode.InvalidBatchState, `target ${target}`);
			const b = await this.getBatch(id);
			if (b.state === BatchState.Pending)
				fail(
					TapgardenErrorCode.InvalidBatchState,
					'a pending batch has no fee rate: freeze() it first'
				);
			await this.advanceTo(b, target);
			return b;
		});
	}

	private async advanceTo(b: MintBatch, target: BatchState): Promise<void> {
		if (isCancelled(b)) fail(TapgardenErrorCode.BatchCancelled, b.id);
		let sent = false;
		let refunded = false;
		while (b.state < target) {
			switch (b.state) {
				case BatchState.Frozen:
					await this.commit(b);
					break;
				case BatchState.Committed:
					try {
						await this.broadcast(b);
					} catch (error) {
						if (
							!isTapError(error, WalletErrorCode.FundingLost) ||
							b.genesis?.signedTx
						)
							throw error;
						await this.unfund(b);
						// A wallet that loses every funding it makes would loop.
						if (refunded) throw error;
						refunded = true;
						break;
					}
					sent = true;
					break;
				case BatchState.Broadcast:
					// The transaction may have left the mempool since a previous
					// call sent it, and nothing else sends it again.
					if (!sent) await this.publish(b);
					await this.confirm(b);
					break;
				case BatchState.Confirmed:
					await this.finalizeProofs(b);
					break;
				default:
					fail(TapgardenErrorCode.InvalidBatchState, `state ${b.state}`);
			}
		}
	}

	private async sprouts(
		b: MintBatch,
		genesisPoint: OutPoint,
		anchorOutputIndex: number
	): Promise<ReturnType<typeof sproutAsset>[]> {
		const out = [];
		// Groups this batch starts, by the name of their anchor seedling.
		const started = new Map<string, AssetGroupRecord>();
		for (const s of b.seedlings) {
			let group = s.groupKey
				? await this.stores.assets.getGroup(s.groupKey)
				: undefined;
			if (s.groupKey && !group)
				fail(TapgardenErrorCode.UnknownGroup, s.groupKey);
			if (s.groupAnchor !== undefined) {
				group =
					started.get(s.groupAnchor) ??
					fail(TapgardenErrorCode.UnknownGroupAnchor, s.groupAnchor);
			}
			const sprout = sproutAsset({
				name: s.name,
				type: s.type,
				amount: BigInt(s.amount),
				assetVersion: s.assetVersion,
				...(s.meta ? { meta: decodeMetaReveal(unhex(s.meta)) } : {}),
				decimalDisplay: s.decimalDisplay,
				genesisPoint,
				anchorOutputIndex,
				scriptKey: seedlingScriptKey(s),
				...(s.groupInternalKey
					? {
							newGroup: {
								key: keyFromRecord(s.groupInternalKey),
								version: s.groupKeyVersion ?? GroupKeyVersion.V0,
								...(s.groupTapscriptRoot
									? { tapscriptRoot: unhex(s.groupTapscriptRoot) }
									: {})
							}
						}
					: {}),
				...(group ? { group } : {})
			});
			if (sprout.newGroup) started.set(s.name, sprout.newGroup);
			out.push(sprout);
		}
		return out;
	}

	// Frozen -> Committed: fund, build the assets, sign and check every group
	// witness, then point the anchor output at the commitment. Nothing here is
	// signed by the wallet, so a failure leaves the batch frozen.
	private async commit(b: MintBatch): Promise<void> {
		const { wallet, signer, chain } = this.cfg;
		// Frozen has no authoritative funded PSBT, so a restart can safely
		// reclaim fee coins left by an interrupted funding attempt.
		await wallet.releaseFunding?.(`mint:${b.id}`);
		const maxFee = b.maxFee === undefined ? undefined : BigInt(b.maxFee);
		const funded = await wallet.fundGenesis({
			reservationId: `mint:${b.id}`,
			anchorValue: this.cfg.anchorValue ?? DUMMY_ANCHOR_VALUE,
			// A batch stored before freeze() checked the rate may hold anything.
			// Failing beats paying a rate the caller never chose.
			feeRate: checkFeeRate(b.feeRate),
			...(maxFee !== undefined ? { maxFee } : {})
		});
		// The wallet may not enforce the ceiling, so its report is checked
		// here, before the batch can reach the stage that signs.
		if (
			maxFee !== undefined &&
			(funded.fee === undefined || funded.fee > maxFee)
		) {
			await wallet.releaseFunding?.(`mint:${b.id}`);
			fail(
				WalletErrorCode.FeeAboveLimit,
				funded.fee === undefined
					? `the wallet reported no fee to hold to ${maxFee} sat`
					: `fee of ${funded.fee} sat is above the ${maxFee} sat limit`
			);
		}
		const sprouts = await this.sprouts(
			b,
			funded.genesisPoint,
			funded.anchorOutputIndex
		);
		const assets: Asset[] = [];
		for (const s of sprouts) {
			assets.push(
				s.signing
					? await signGroupWitness(s.asset, s.signing, signer, chain)
					: s.asset
			);
		}
		const version = this.cfg.tapCommitmentVersion ?? TapCommitmentVersion.V2;
		const sibling = batchSibling(b);
		const anchor: AnchorOutput = {
			outputIndex: funded.anchorOutputIndex,
			internalKey: unhex(b.batchKey.pubKey),
			commitment: TapCommitment.fromAssets(version, assets),
			...(sibling ? { tapscriptSibling: sibling } : {})
		};
		const psbt = await wallet.setAnchorScript(
			funded.psbt,
			funded.anchorOutputIndex,
			p2tr(anchorOutputKey(anchor))
		);
		b.genesis = {
			psbt,
			genesisPoint: formatOutPoint(funded.genesisPoint),
			anchorOutputIndex: funded.anchorOutputIndex,
			p2trOutputs: funded.p2trOutputs.map((o) => ({
				outputIndex: o.outputIndex,
				internalKey: hex(o.internalKey)
			})),
			tapCommitmentVersion: version,
			assets: assets.map((a) => hex(encodeAsset(a))),
			groupKeyReveals: sprouts.flatMap((s) =>
				s.reveal
					? [
							{
								assetId: hex(idOf(s.asset)),
								reveal: hex(encodeGroupKeyReveal(s.reveal))
							}
						]
					: []
			),
			newGroups: sprouts.flatMap((s) => (s.newGroup ? [s.newGroup] : [])),
			...(funded.fee !== undefined ? { fee: funded.fee.toString() } : {}),
			...(funded.vsize !== undefined ? { vsize: funded.vsize } : {})
		};
		b.state = BatchState.Committed;
		await this.save(b);
	}

	/**
	 * Takes a batch the wallet cannot sign back to Frozen, which releases the
	 * fee inputs and funds again. With no signed transaction stored, nothing
	 * can have been broadcast. The new genesis outpoint changes every asset
	 * ID, which no one has seen yet.
	 */
	private async unfund(b: MintBatch): Promise<void> {
		b.genesis = undefined;
		b.state = BatchState.Frozen;
		await this.save(b);
	}

	private genesisOf(b: MintBatch): NonNullable<MintBatch['genesis']> {
		if (!b.genesis) {
			return fail(TapgardenErrorCode.InvalidBatchState, 'batch not committed');
		}
		return b.genesis;
	}

	/** Every P2TR output of the genesis transaction, the anchor first. */
	private anchorOutputs(b: MintBatch): AnchorOutput[] {
		const g = this.genesisOf(b);
		const assets = g.assets.map((a) => decodeAsset(unhex(a)));
		const sibling = batchSibling(b);
		return [
			{
				outputIndex: g.anchorOutputIndex,
				internalKey: unhex(b.batchKey.pubKey),
				commitment: TapCommitment.fromAssets(g.tapCommitmentVersion, assets),
				...(sibling ? { tapscriptSibling: sibling } : {})
			},
			...g.p2trOutputs.map((o) => ({
				outputIndex: o.outputIndex,
				internalKey: unhex(o.internalKey)
			}))
		];
	}

	private checkGenesisTx(b: MintBatch, tx: MsgTx): void {
		const g = this.genesisOf(b);
		const point = parseOutPoint(g.genesisPoint);
		const first = tx.txIn[0]?.prevOut;
		if (
			!first ||
			first.index !== point.index ||
			!first.hash.equals(point.hash)
		) {
			fail(TapgardenErrorCode.InvalidGenesisTx, 'first input moved');
		}
		const want = p2tr(anchorOutputKey(this.anchorOutputs(b)[0]));
		const out = tx.txOut[g.anchorOutputIndex];
		if (!out || !out.pkScript.equals(want)) {
			fail(TapgardenErrorCode.InvalidGenesisTx, 'anchor output changed');
		}
	}

	// Committed -> Broadcast. The signed transaction is stored before it is
	// first broadcast, so a restart broadcasts the same one again.
	private async broadcast(b: MintBatch): Promise<void> {
		const g = this.genesisOf(b);
		if (!g.signedTx) {
			const tx = await this.cfg.wallet.signGenesis(g.psbt);
			this.checkGenesisTx(b, tx);
			// Once broadcast, a proof that cannot be built strands the batch
			// with no asset proven, so build them all now. A failure leaves
			// no signed transaction stored, so the batch can still be cancelled.
			await this.mintingProofs(b, tx);
			g.signedTx = hex(encodeTx(tx));
			await this.save(b);
		}
		await this.publish(b);
		b.state = BatchState.Broadcast;
		await this.save(b);
	}

	// A wallet that sees the new anchor could spend it before its proofs are
	// stored, so it is protected as soon as it is broadcast. A batch with a
	// signed transaction cannot be cancelled, so there is no abandon to undo.
	// A rejected broadcast may still have reached the network, so the anchor
	// is protected then too, and the broadcast error is the one reported.
	private async publish(b: MintBatch): Promise<void> {
		const tx = this.signedTx(b);
		const protect = async (): Promise<void> =>
			this.cfg.wallet.protectAnchor?.(
				formatOutPoint({
					hash: txid(tx),
					index: this.genesisOf(b).anchorOutputIndex
				})
			);
		try {
			await this.cfg.wallet.broadcast(tx);
		} catch (err) {
			await protect().catch(() => undefined);
			throw err;
		}
		await protect();
	}

	private signedTx(b: MintBatch): MsgTx {
		const g = this.genesisOf(b);
		if (!g.signedTx) {
			return fail(TapgardenErrorCode.InvalidBatchState, 'batch not signed');
		}
		return decodeTx(unhex(g.signedTx));
	}

	private async confirm(b: MintBatch): Promise<void> {
		const block = await buriedBlock(
			this.cfg.chain,
			this.signedTx(b),
			this.depth
		);
		b.block = {
			header: hex(encodeBlockHeader(block.header)),
			height: block.height,
			merkleProof: hex(encodeTxMerkleProof(anchorMerkleProof(block)))
		};
		// Released only now: a fee input spent elsewhere before confirmation
		// would make the stored transaction a double spend.
		await this.cfg.wallet.releaseFunding?.(`mint:${b.id}`);
		b.state = BatchState.Confirmed;
		await this.save(b);
	}

	/**
	 * Builds and verifies the minting proof file of every asset, and finds
	 * the seedling key each asset's script key came from. Without a block
	 * the proofs sit in a placeholder block and their chain checks are
	 * skipped.
	 */
	private async mintingProofs(
		b: MintBatch,
		anchorTx: MsgTx,
		block?: AnchorBlock
	): Promise<{ proof: Proof; file: Buffer; seedling: SeedlingRecord }[]> {
		const g = this.genesisOf(b);
		const assets = g.assets.map((a) => decodeAsset(unhex(a)));
		const metaReveals = new Map<string, MetaReveal>();
		b.seedlings.forEach((s, i) => {
			if (s.meta) {
				metaReveals.set(hex(idOf(assets[i])), decodeMetaReveal(unhex(s.meta)));
			}
		});
		const groupKeyReveals = new Map<string, GroupKeyReveal>(
			g.groupKeyReveals.map((r) => [
				r.assetId,
				decodeGroupKeyReveal(unhex(r.reveal))
			])
		);
		const proofs = createMintingProofs({
			block: block ?? placeholderBlock(anchorTx),
			anchorTx,
			outputs: this.anchorOutputs(b),
			outputIndex: g.anchorOutputIndex,
			metaReveals,
			groupKeyReveals,
			...(this.cfg.proofVersion !== undefined
				? { version: this.cfg.proofVersion }
				: {})
		});

		// Proofs come back in commitment order, which groups assets by tap
		// commitment key, so each asset finds its seedling by script key.
		const seedlingKeys = new Map(
			b.seedlings.map((s) => [hex(seedlingScriptKey(s)), s])
		);
		// A member of a group this batch starts carries no reveal, so its
		// group must be known before the groups are stored.
		const base = this.verifierContext();
		const started = new Set(g.newGroups.map((x) => x.groupKey));
		const ctx: VerifierContext = {
			...base,
			groupVerifier: (groupKey) =>
				started.has(hex(groupKey))
					? Promise.resolve()
					: base.groupVerifier(groupKey)
		};
		const out: { proof: Proof; file: Buffer; seedling: SeedlingRecord }[] = [];
		for (const proof of proofs) {
			const file = encodeFile(newFile(FileVersion.V0, [proof]));
			await verifyFile(
				decodeFile(file),
				ctx,
				block ? {} : { skipChainVerificationForFinalProof: true }
			);
			out.push({
				proof,
				file,
				seedling:
					seedlingKeys.get(hex(proof.asset.scriptKey)) ??
					fail(TapgardenErrorCode.MissingSeedling, hex(proof.asset.scriptKey))
			});
		}
		return out;
	}

	// Confirmed -> Finalized. Every proof file is verified before anything
	// is stored, and storing is idempotent, so a restart here repeats it.
	private async finalizeProofs(b: MintBatch): Promise<void> {
		const g = this.genesisOf(b);
		if (!b.block) {
			return fail(TapgardenErrorCode.InvalidBatchState, 'batch not confirmed');
		}
		// The stored block may have been reorged out since, or the chain may
		// have shortened below the configured depth. The signed tx is the
		// same, so wait for the block that holds it now.
		const buried =
			(await this.cfg.chain.currentHeight()) - b.block.height + 1 >= this.depth;
		const onChain = await this.cfg.chain
			.verifyHeader(decodeBlockHeader(unhex(b.block.header)), b.block.height)
			.then(
				() => true,
				() => false
			);
		if (!buried || !onChain) await this.confirm(b);
		const stored = b.block;
		const anchorTx = this.signedTx(b);
		const minted = await this.mintingProofs(b, anchorTx, {
			header: decodeBlockHeader(unhex(stored.header)),
			height: stored.height,
			txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
		});

		const anchorOutPoint = this.anchorOutPoint(b);
		for (const grp of g.newGroups) await this.stores.assets.putGroup(grp);
		for (const { proof, file, seedling } of minted) {
			const { scriptKey, scriptKeyTweak } = seedling;
			const a = proof.asset;
			const id = hex(idOf(a));
			await this.stores.proofs.putProofFile(
				id,
				hex(a.scriptKey),
				file,
				anchorOutPoint
			);
			const existing = await findAsset(
				this.stores.assets,
				id,
				hex(a.scriptKey),
				anchorOutPoint
			);
			await this.stores.assets.putAsset({
				...existing,
				assetId: id,
				scriptKey: hex(a.scriptKey),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: a.amount.toString(),
				...(a.groupKey ? { groupKey: hex(a.groupKey.groupPubKey) } : {}),
				anchorOutPoint,
				batchId: b.id,
				scriptKeyDescriptor: scriptKey,
				...(scriptKeyTweak ? { scriptKeyTweak } : {}),
				scriptKeyType: recordScriptKeyType(a, scriptKey, scriptKeyTweak),
				anchorKeyDescriptor: b.batchKey,
				asset: hex(encodeAsset(a))
			});
		}
		await this.cfg.wallet.protectAnchor?.(anchorOutPoint);
		await this.publishProofs(b, minted);
		b.state = BatchState.Finalized;
		await this.save(b);
	}

	private anchorOutPoint(b: MintBatch): string {
		return formatOutPoint({
			hash: txid(this.signedTx(b)),
			index: this.genesisOf(b).anchorOutputIndex
		});
	}

	private async publishProofs(
		b: MintBatch,
		minted: { proof: Proof; file: Buffer }[]
	): Promise<void> {
		if (!this.cfg.proofPublisher) return;
		const anchorOutPoint = this.anchorOutPoint(b);
		for (const { proof, file } of minted) {
			const a = proof.asset;
			await this.cfg.proofPublisher.deliverProof(
				{
					assetId: hex(idOf(a)),
					scriptKey: hex(a.scriptKey),
					anchorOutPoint,
					...(a.groupKey ? { groupKey: hex(a.groupKey.groupPubKey) } : {})
				},
				file
			);
		}
	}

	/**
	 * One pass of the reorg watcher, for hosts to run on each new block.
	 * Every finalized batch has its header checked against the best chain
	 * until the pass sees it there reorgSafeDepth deep. A batch whose block was
	 * replaced waits for the genesis transaction to reach minConfirmations
	 * again, then its proofs are rebuilt against the new block, verified,
	 * stored and published again. Returns the batches it rebuilt or failed
	 * on. A failed batch keeps its stored proofs and is retried next pass.
	 */
	async repairProofs(): Promise<BatchRepair[]> {
		const tip = await this.cfg.chain.currentHeight();
		const watched = (await this.stores.batches.listBatches()).filter(
			(b) => b.state === BatchState.Finalized && b.block && !b.buried
		);
		const out = await Promise.all(
			watched.map((b) =>
				this.checkBatch(b.id, tip).then(
					(changed) => (changed ? { batchId: b.id } : undefined),
					(error: unknown) => ({ batchId: b.id, error })
				)
			)
		);
		return out.filter((o): o is BatchRepair => o !== undefined);
	}

	/**
	 * Checks one finalized batch's block whatever its depth, for a host that
	 * was offline during a reorg, and rebuilds its proofs as repairProofs()
	 * does. Returns whether it rebuilt them.
	 */
	repairBatch(batchId: string): Promise<boolean> {
		return this.checkBatch(batchId);
	}

	/** With `tip`, a batch seen on the best chain reorgSafeDepth deep is marked buried. */
	private checkBatch(batchId: string, tip?: number): Promise<boolean> {
		return this.locked(batchId, async () => {
			const b = await this.getBatch(batchId);
			if (b.state !== BatchState.Finalized || !b.block)
				fail(TapgardenErrorCode.InvalidBatchState, `state ${b.state}`);
			const stored = b.block!;
			const onChain = await this.cfg.chain
				.verifyHeader(decodeBlockHeader(unhex(stored.header)), stored.height)
				.then(
					() => true,
					() => false
				);
			if (onChain) {
				// Never retired by age alone: an orphaned block's old height
				// says nothing about how deep the transaction is now.
				if (tip !== undefined && tip - stored.height + 1 >= this.safeDepth) {
					b.buried = true;
					await this.save(b);
				}
				return false;
			}
			const tx = this.signedTx(b);
			const block = await buriedBlock(this.cfg.chain, tx, this.depth);
			const minted = await this.mintingProofs(b, tx, block);
			const anchorOutPoint = this.anchorOutPoint(b);
			for (const { proof, file } of minted)
				await this.stores.proofs.putProofFile(
					hex(idOf(proof.asset)),
					hex(proof.asset.scriptKey),
					file,
					anchorOutPoint
				);
			// Published before the new block is saved: a publisher failure
			// leaves the stale block stored, so the next pass publishes again.
			await this.publishProofs(b, minted);
			b.block = {
				header: hex(encodeBlockHeader(block.header)),
				height: block.height,
				merkleProof: hex(encodeTxMerkleProof(anchorMerkleProof(block)))
			};
			delete b.buried;
			await this.save(b);
			return true;
		});
	}

	private result(b: MintBatch): MintResult {
		const g = this.genesisOf(b);
		const tx = g.signedTx ? decodeTx(unhex(g.signedTx)) : undefined;
		return {
			batchId: b.id,
			state: b.state,
			assetIds: g.assets.map((a) => idOf(decodeAsset(unhex(a)))),
			anchorOutPoint: {
				hash: tx ? txid(tx) : Buffer.alloc(32),
				index: g.anchorOutputIndex
			}
		};
	}
}
