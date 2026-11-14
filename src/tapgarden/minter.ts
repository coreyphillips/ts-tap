import { isTapError, TapError, WalletErrorCode } from '../errors';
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
import { storesLock, type FlowLock } from './lock';
import {
	anchorMerkleProof,
	buriedBlock,
	checkDepth,
	DEFAULT_REORG_SAFE_DEPTH,
	defaultMinConfirmations
} from './reorg';
import {
	DEFAULT_CONFLICT_CHECK_INTERVAL,
	displayTxid,
	findConflict,
	sharedInputSpent,
	Wakers,
	watchVersions,
	type VersionsOutcome
} from './replace';
import {
	bip86ScriptKey,
	DUMMY_ANCHOR_VALUE,
	keyFromRecord,
	keyRecord,
	signGroupWitness,
	sproutAsset
} from './genesis';
import {
	BatchState,
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetSigner,
	type ChainBridge,
	type GenesisRecord,
	type KeyRecord,
	type KeyRing,
	type MintBatch,
	type MintStores,
	type OwnedAssetRecord,
	type WalletAnchor
} from './interface';
import {
	GroupKeyVersion,
	seedlingDecDisplay,
	validateSeedling
} from './seedling';
import { findAsset, queryAssets } from './query';
import type { Seedling } from './seedling';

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
	/** Network name, for its activation height and confirmation depth. */
	network?: string;
	/** Overrides the network's activation height. */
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
	/**
	 * Milliseconds between checks, while a genesis transaction waits to
	 * confirm, for a conflicting spend of its genesis point (which needs the
	 * chain's confirmedSpend) and for a version another coordinator stored.
	 * {@link DEFAULT_CONFLICT_CHECK_INTERVAL} by default.
	 */
	conflictCheckInterval?: number;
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

export interface AssetBalance {
	assetId: string;
	name: string;
	type: number;
	groupKey?: string;
	balance: bigint;
}

const hex = (b: Buffer): string => b.toString('hex');
const unhex = (s: string): Buffer => Buffer.from(s, 'hex');

const fail = (code: string, msg?: string): never => {
	throw new TapError(code, msg);
};

// The same rule the freighter applies to a send's fee rate.
const checkFeeRate = (feeRate: unknown): number =>
	typeof feeRate === 'number' && Number.isFinite(feeRate) && feeRate > 0
		? feeRate
		: fail(TapgardenErrorCode.InvalidFeeRate, `${feeRate} sat/vB`);

const p2tr = (outputKey: Buffer): Buffer =>
	computeTaprootScript(outputKey.subarray(1));

/** Lock key of the pending batch; batch IDs are hex and cannot clash. */
const PENDING = 'pending';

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
	private readonly wakers = new Wakers();

	constructor(cfg: MinterConfig) {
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

	/** Every stored batch, whatever its state, cancelled ones included. */
	async listBatches(): Promise<MintBatch[]> {
		return this.stores.batches.listBatches();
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
		if (s.groupKey) {
			const g = await this.stores.assets.getGroup(hex(s.groupKey));
			if (!g) return fail(TapgardenErrorCode.UnknownGroup, hex(s.groupKey));
			if (g.anchorType !== s.type) {
				fail(
					TapgardenErrorCode.GroupTypeMismatch,
					`group is type ${g.anchorType}`
				);
			}
			if (g.decimalDisplay !== decimalDisplay) {
				fail(
					TapgardenErrorCode.DecDisplayMismatch,
					`group has decimal display ${g.decimalDisplay}`
				);
			}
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
		const scriptKey = await ring.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
		const groupKey = s.newGroup
			? await ring.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY)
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
			...(s.groupKey ? { groupKey: hex(s.groupKey) } : {}),
			scriptKey: keyRecord(scriptKey)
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
	 * rate that is not finite and above zero throws InvalidFeeRate and leaves
	 * the batch pending.
	 */
	async finalize(opts: { feeRate: number }): Promise<MintResult> {
		const id = await this.locked(PENDING, () => this.freeze(opts.feeRate));
		return this.result(await this.advance(id, BatchState.Broadcast));
	}

	private async freeze(feeRate: number): Promise<string> {
		checkFeeRate(feeRate);
		const batch = await this.pendingBatch();
		if (!batch || batch.seedlings.length === 0) {
			return fail(TapgardenErrorCode.EmptyBatch);
		}
		batch.state = BatchState.Frozen;
		batch.feeRate = feeRate;
		await this.save(batch);
		return batch.id;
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
			this.locked(PENDING, () => this.drop(batchId))
		);
	}

	/**
	 * Gives up on a batch. One whose genesis transaction is not yet signed is
	 * cancelled, as by cancel(). A signed one is abandoned only once a
	 * transaction that is none of its versions has spent the genesis point
	 * and is minConfirmations deep, which needs the chain's confirmedSpend:
	 * until then a version could still confirm, and NotCancellable is thrown.
	 * An abandoned batch's fee inputs are released. A batch waiting to confirm
	 * is abandoned on its own when such a spend appears. Abandoning twice
	 * repeats only the release.
	 */
	abandon(batchId: string): Promise<MintBatch> {
		return this.locked(batchId, async () => {
			const b = await this.getBatch(batchId);
			if (
				b.state !== BatchState.Abandoned &&
				b.state < BatchState.Broadcast &&
				!b.genesis?.signedTx
			)
				return this.locked(PENDING, () => this.drop(batchId));
			if (b.state !== BatchState.Abandoned) {
				if (b.state >= BatchState.Confirmed && !isCancelled(b))
					fail(
						TapgardenErrorCode.NotCancellable,
						`${batchId} state ${b.state}`
					);
				if (isCancelled(b)) return this.drop(batchId);
				const conflict = await findConflict(
					this.cfg.chain,
					this.versions(b).map((v) => decodeTx(unhex(v.signedTx))),
					this.depth
				);
				if (!conflict)
					fail(
						TapgardenErrorCode.NotCancellable,
						`${batchId} has no confirmed conflicting spend`
					);
				return this.giveUp(b, conflict!);
			}
			return this.release(b);
		});
	}

	/** Stores the batch abandoned before releasing, as drop() does. */
	private async giveUp(b: MintBatch, conflict: string): Promise<MintBatch> {
		b.state = BatchState.Abandoned;
		b.conflict = displayTxid(conflict);
		await this.save(b);
		this.wakers.wake(b.id);
		return this.release(b);
	}

	/**
	 * Releases an abandoned batch's fee inputs, and takes out of balances the
	 * records stored before a reorg undid their version.
	 */
	private async release(b: MintBatch): Promise<MintBatch> {
		await this.hideRecords(b, this.versions(b));
		await this.cfg.wallet.releaseFunding?.(`mint:${b.id}`);
		return b;
	}

	/**
	 * Marks spentExternally the records at these versions' anchors, which
	 * exist only when a reorg undid that version's confirmation partway
	 * through finalizing. Not spent, because the store never clears spent
	 * and the version may confirm again, when finalizing clears the mark.
	 */
	private async hideRecords(
		b: MintBatch,
		versions: readonly { signedTx: string }[]
	): Promise<void> {
		const g = this.genesisOf(b);
		for (const v of versions)
			for (const a of await queryAssets(this.stores.assets, {
				anchorOutPoint: formatOutPoint({
					hash: txid(decodeTx(unhex(v.signedTx))),
					index: g.anchorOutputIndex
				}),
				unspentOnly: true
			}))
				if (!a.spentExternally)
					await this.stores.assets.putAsset({ ...a, spentExternally: true });
	}

	/**
	 * Replaces a broadcast genesis transaction with one paying `feeRate`, above
	 * the batch's current rate, and broadcasts it. Allowed only while the batch
	 * waits at Broadcast, and only with the wallet's bumpGenesis. The genesis
	 * point is the first input of every version and the anchor output stays
	 * where it was, so the asset IDs do not change; a replacement that moves
	 * either throws GenesisChanged and nothing is stored. Every version is
	 * kept, and whichever confirms is the one the proofs are built from.
	 */
	bumpFee(batchId: string, feeRate: number): Promise<MintResult> {
		return this.locked(batchId, async () => {
			checkFeeRate(feeRate);
			const b = await this.getBatch(batchId);
			if (b.state !== BatchState.Broadcast)
				fail(TapgardenErrorCode.NotBumpable, `${batchId} state ${b.state}`);
			if (feeRate <= (b.feeRate ?? 0))
				fail(
					TapgardenErrorCode.InvalidFeeRate,
					`${feeRate} sat/vB does not exceed ${b.feeRate} sat/vB`
				);
			const bump =
				this.cfg.wallet.bumpGenesis?.bind(this.cfg.wallet) ??
				fail(TapgardenErrorCode.NotBumpable, 'wallet has no bumpGenesis');
			const g = this.genesisOf(b);
			const before = this.signedTx(b);
			const funded = await bump({
				psbt: g.psbt,
				feeRate,
				reservationId: `mint:${b.id}`
			});
			if (
				formatOutPoint(funded.genesisPoint) !== g.genesisPoint ||
				funded.anchorOutputIndex !== g.anchorOutputIndex
			)
				fail(
					TapgardenErrorCode.GenesisChanged,
					'replacement moved the genesis point or anchor output'
				);
			const next: MintBatch = {
				...b,
				genesis: {
					...g,
					psbt: funded.psbt,
					p2trOutputs: funded.p2trOutputs.map((o) => ({
						outputIndex: o.outputIndex,
						internalKey: hex(o.internalKey)
					})),
					signedTx: undefined
				}
			};
			const tx = await this.cfg.wallet.signGenesis(funded.psbt);
			try {
				this.checkGenesisTx(next, tx);
			} catch (error) {
				throw new TapError(
					TapgardenErrorCode.GenesisChanged,
					(error as Error).message
				);
			}
			if (
				tx.txOut[g.anchorOutputIndex].value !==
				before.txOut[g.anchorOutputIndex].value
			)
				fail(TapgardenErrorCode.GenesisChanged, 'anchor output value changed');
			if (txid(tx).equals(txid(before)))
				fail(TapgardenErrorCode.InvalidGenesisTx, 'replacement is the same');
			await this.mintingProofs(next, tx);
			g.replaced = [
				...(g.replaced ?? []),
				{ psbt: g.psbt, p2trOutputs: g.p2trOutputs, signedTx: g.signedTx! }
			];
			g.psbt = next.genesis!.psbt;
			g.p2trOutputs = next.genesis!.p2trOutputs;
			g.signedTx = hex(encodeTx(tx));
			b.feeRate = feeRate;
			// Stored before it is broadcast, so a restart knows every version
			// that may be on the network.
			await this.save(b);
			this.wakers.wake(b.id);
			await this.publish(b);
			return this.result(b);
		});
	}

	/** Every broadcast version of the genesis transaction, the current one last. */
	private versions(b: MintBatch): NonNullable<GenesisRecord['replaced']> {
		const g = this.genesisOf(b);
		return [
			...(g.replaced ?? []),
			...(g.signedTx
				? [{ psbt: g.psbt, p2trOutputs: g.p2trOutputs, signedTx: g.signedTx }]
				: [])
		];
	}

	private async drop(id: string): Promise<MintBatch> {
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
	 */
	async resume(): Promise<BatchOutcome[]> {
		const live = (await this.stores.batches.listBatches()).filter(
			(b) => b.state >= BatchState.Frozen && b.state < BatchState.Finalized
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

	/** The balance of every asset ID held. */
	async listBalances(): Promise<AssetBalance[]> {
		const by = new Map<string, AssetBalance>();
		for (const a of await queryAssets(this.stores.assets, {
			unspentOnly: true
		})) {
			if (a.spent || a.spentExternally || a.watchOnly) continue;
			const cur = by.get(a.assetId);
			if (cur) {
				cur.balance += BigInt(a.amount);
				continue;
			}
			by.set(a.assetId, {
				assetId: a.assetId,
				name: a.name,
				type: a.type,
				...(a.groupKey ? { groupKey: a.groupKey } : {}),
				balance: BigInt(a.amount)
			});
		}
		return [...by.values()];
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
			this.cfg.activationHeight ??
			(network ? networkActivationHeight(network) : undefined);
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

	// The batch is read under its lock, so a caller that waited carries on
	// from what the one before it stored. The wait for confirmation runs
	// outside the lock, so bumpFee() and abandon() can reach a waiting batch.
	private async advance(id: string, target: BatchState): Promise<MintBatch> {
		let rebroadcast = true;
		for (;;) {
			const b = await this.locked(id, async () => {
				const stored = await this.getBatch(id);
				await this.advanceTo(stored, target, rebroadcast);
				return stored;
			});
			if (b.state !== BatchState.Broadcast || target <= BatchState.Broadcast)
				return b;
			rebroadcast = false;
			const outcome = await this.watch(b);
			await this.locked(id, () => this.settle(id, outcome));
		}
	}

	private async watch(b: MintBatch): Promise<VersionsOutcome> {
		const sleep = this.wakers.sleep(b.id);
		try {
			return await watchVersions(
				this.cfg.chain,
				this.versions(b).map((v) => decodeTx(unhex(v.signedTx))),
				this.depth,
				{
					interval:
						this.cfg.conflictCheckInterval ?? DEFAULT_CONFLICT_CHECK_INTERVAL,
					woken: sleep.woken,
					// Another coordinator's bump or settlement wakes no wait here.
					stale: async () => {
						const now = await this.stores.batches.getBatch(b.id);
						return (
							now?.state !== b.state ||
							now.genesis?.signedTx !== b.genesis?.signedTx
						);
					}
				}
			);
		} finally {
			sleep.dispose();
		}
	}

	/**
	 * Applies what a wait found, to the batch as stored now. A bump made
	 * since may have added the version that confirmed or "conflicted".
	 */
	private async settle(id: string, outcome: VersionsOutcome): Promise<void> {
		const b = await this.getBatch(id);
		if (b.state !== BatchState.Broadcast || outcome.kind === 'woken') return;
		const versions = this.versions(b);
		if (outcome.kind === 'conflict') {
			// Checked again against every version stored now: an input only
			// the watched versions shared does not stop a later one confirming.
			const conflict = await findConflict(
				this.cfg.chain,
				versions.map((v) => decodeTx(unhex(v.signedTx))),
				this.depth
			);
			if (conflict) await this.giveUp(b, conflict);
			return;
		}
		const match = versions.find(
			(v) => hex(txid(decodeTx(unhex(v.signedTx)))) === outcome.txid
		);
		if (!match) return;
		const g = this.genesisOf(b);
		const rest = versions.filter((v) => v !== match);
		if (rest.length) g.replaced = rest;
		else delete g.replaced;
		g.psbt = match.psbt;
		g.p2trOutputs = match.p2trOutputs;
		g.signedTx = match.signedTx;
		await this.record(b, outcome.block);
	}

	private async advanceTo(
		b: MintBatch,
		target: BatchState,
		rebroadcast = true
	): Promise<void> {
		if (isCancelled(b)) fail(TapgardenErrorCode.BatchCancelled, b.id);
		if (b.state === BatchState.Abandoned)
			fail(TapgardenErrorCode.BatchAbandoned, b.id);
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
					if (!sent && rebroadcast)
						await this.publish(b, (error) => this.rejected(b, error));
					// advance() waits outside the lock.
					return;
				case BatchState.Confirmed:
					if (!(await this.finalizeProofs(b))) return;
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
		for (const s of b.seedlings) {
			const group = s.groupKey
				? await this.stores.assets.getGroup(s.groupKey)
				: undefined;
			if (s.groupKey && !group)
				fail(TapgardenErrorCode.UnknownGroup, s.groupKey);
			out.push(
				sproutAsset({
					name: s.name,
					type: s.type,
					amount: BigInt(s.amount),
					assetVersion: s.assetVersion,
					...(s.meta ? { meta: decodeMetaReveal(unhex(s.meta)) } : {}),
					decimalDisplay: s.decimalDisplay,
					genesisPoint,
					anchorOutputIndex,
					scriptKey: unhex(s.scriptKey.pubKey),
					...(s.groupInternalKey
						? {
								newGroup: {
									key: keyFromRecord(s.groupInternalKey),
									version: s.groupKeyVersion ?? GroupKeyVersion.V0
								}
						  }
						: {}),
					...(group ? { group } : {})
				})
			);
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
		const funded = await wallet.fundGenesis({
			reservationId: `mint:${b.id}`,
			anchorValue: this.cfg.anchorValue ?? DUMMY_ANCHOR_VALUE,
			// A batch stored before freeze() checked the rate may hold anything.
			// Failing beats paying a rate the caller never chose.
			feeRate: checkFeeRate(b.feeRate)
		});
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
		const anchor: AnchorOutput = {
			outputIndex: funded.anchorOutputIndex,
			internalKey: unhex(b.batchKey.pubKey),
			commitment: TapCommitment.fromAssets(version, assets)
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
			newGroups: sprouts.flatMap((s) => (s.newGroup ? [s.newGroup] : []))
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
		return [
			{
				outputIndex: g.anchorOutputIndex,
				internalKey: unhex(b.batchKey.pubKey),
				commitment: TapCommitment.fromAssets(g.tapCommitmentVersion, assets)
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
		// A stored signed transaction may already be on the network: a
		// previous call can have sent it and failed to store Broadcast.
		const resent = Boolean(g.signedTx);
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
		if (resent) await this.publish(b, (error) => this.rejected(b, error));
		else await this.publish(b);
		b.state = BatchState.Broadcast;
		await this.save(b);
	}

	/**
	 * Decides a rejected broadcast of a transaction that may already be on
	 * the network. It is left to the wait once bumped, or once a confirmed
	 * spend of an input every version shares explains it: a version may have
	 * confirmed, and the wait recognises that and conflicts alike.
	 */
	private async rejected(b: MintBatch, error: unknown): Promise<void> {
		if (this.genesisOf(b).replaced?.length) return;
		const spent = await sharedInputSpent(
			this.cfg.chain,
			this.versions(b).map((v) => decodeTx(unhex(v.signedTx)))
		).catch(() => false);
		if (!spent) throw error;
	}

	// A wallet that sees the new anchor could spend it before its proofs are
	// stored, so it is protected as soon as it is broadcast. A batch with a
	// signed transaction cannot be cancelled, so there is no abandon to undo.
	// A rejected broadcast may still have reached the network, so the anchor
	// is protected then too, and the broadcast error is the one reported
	// unless `rejected` returns. After an accepted broadcast, a failure to
	// protect is always thrown.
	private async publish(
		b: MintBatch,
		rejected = (error: unknown): Promise<void> => Promise.reject(error)
	): Promise<void> {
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
			return rejected(err);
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

	private async record(b: MintBatch, block: AnchorBlock): Promise<void> {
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
	): Promise<{ proof: Proof; file: Buffer; scriptKey: KeyRecord }[]> {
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
			b.seedlings.map((s) => [
				hex(bip86ScriptKey(unhex(s.scriptKey.pubKey))),
				s.scriptKey
			])
		);
		const ctx = this.verifierContext();
		const out: { proof: Proof; file: Buffer; scriptKey: KeyRecord }[] = [];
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
				scriptKey:
					seedlingKeys.get(hex(proof.asset.scriptKey)) ??
					fail(TapgardenErrorCode.MissingSeedling, hex(proof.asset.scriptKey))
			});
		}
		return out;
	}

	// Confirmed -> Finalized. Every proof file is verified before anything
	// is stored, and storing is idempotent, so a restart here repeats it.
	private async finalizeProofs(b: MintBatch): Promise<boolean> {
		const g = this.genesisOf(b);
		if (!b.block) {
			return fail(TapgardenErrorCode.InvalidBatchState, 'batch not confirmed');
		}
		// The stored block may have been reorged out since, or the chain may
		// have shortened below the configured depth. Any version may confirm
		// in its place, so the batch goes back to Broadcast and advance()
		// waits on all of them again, outside the lock.
		const buried =
			(await this.cfg.chain.currentHeight()) - b.block.height + 1 >= this.depth;
		const onChain = await this.cfg.chain
			.verifyHeader(decodeBlockHeader(unhex(b.block.header)), b.block.height)
			.then(
				() => true,
				() => false
			);
		if (!buried || !onChain) {
			b.state = BatchState.Broadcast;
			delete b.block;
			await this.save(b);
			return false;
		}
		const stored = b.block;
		const anchorTx = this.signedTx(b);
		const minted = await this.mintingProofs(b, anchorTx, {
			header: decodeBlockHeader(unhex(stored.header)),
			height: stored.height,
			txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
		});

		const anchorOutPoint = this.anchorOutPoint(b);
		await this.hideRecords(b, g.replaced ?? []);
		for (const grp of g.newGroups) await this.stores.assets.putGroup(grp);
		for (const { proof, file, scriptKey } of minted) {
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
				spentExternally: undefined,
				assetId: id,
				scriptKey: hex(a.scriptKey),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: a.amount.toString(),
				...(a.groupKey ? { groupKey: hex(a.groupKey.groupPubKey) } : {}),
				anchorOutPoint,
				batchId: b.id,
				scriptKeyDescriptor: scriptKey,
				anchorKeyDescriptor: b.batchKey,
				asset: hex(encodeAsset(a))
			});
		}
		await this.cfg.wallet.protectAnchor?.(anchorOutPoint);
		await this.publishProofs(b, minted);
		b.state = BatchState.Finalized;
		await this.save(b);
		return true;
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
