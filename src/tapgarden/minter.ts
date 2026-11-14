import { isTapError, TapError, WalletErrorCode } from '../errors';
import {
	abortable,
	emitter,
	isAbortError,
	silentLogger,
	throwIfAborted,
	type AbortSignalLike,
	type Logger
} from '../flow';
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
	type KeyRecord,
	type KeyRing,
	type MintBatch,
	type MintEvent,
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
	/** Optional issuance proof publisher, retried until successful. */
	proofPublisher?: {
		deliverProof(
			locator: {
				assetId: string;
				scriptKey: string;
				anchorOutPoint: string;
				groupKey?: string;
			},
			file: Buffer,
			address?: undefined,
			signal?: AbortSignalLike
		): Promise<void>;
	};
	/**
	 * Told of every batch state change once it is stored, and of every
	 * stage that fails. A listener that throws is reported to `logger`.
	 */
	onEvent?(event: MintEvent): void;
	/** Silent by default. */
	logger?: Logger;
}

/** Lets a caller stop a wait. Aborting rejects with ERR_ABORTED and leaves the flow resumable. */
export interface FlowOptions {
	signal?: AbortSignalLike;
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
	private readonly log: Logger;
	private readonly emit: (event: MintEvent) => void;

	constructor(cfg: MinterConfig) {
		this.cfg = cfg;
		this.lock = cfg.lock ?? storesLock(cfg.stores);
		this.log = cfg.logger ?? silentLogger;
		this.emit = emitter(
			cfg.onEvent && ((event: MintEvent): void => cfg.onEvent!(event)),
			this.log
		);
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

	/** Stores `b` at `to` and reports the move. A failed write leaves `b.state` as stored. */
	private async move(b: MintBatch, to: BatchState): Promise<void> {
		const from = b.state;
		b.state = to;
		try {
			await this.save(b);
		} catch (error) {
			b.state = from;
			throw error;
		}
		if (from !== to) this.emit({ flow: 'mint', id: b.id, from, to });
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
		const created = !batch;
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
		if (created)
			this.emit({ flow: 'mint', id: batch.id, to: BatchState.Pending });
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
		batch.feeRate = feeRate;
		await this.move(batch, BatchState.Frozen);
		return batch.id;
	}

	/**
	 * Waits for the genesis transaction to confirm, then builds and stores
	 * the proofs. Aborting `signal` rejects with ERR_ABORTED and leaves the
	 * batch for resume().
	 */
	async waitForConfirmation(
		batchId: string,
		options: FlowOptions = {}
	): Promise<MintResult> {
		return this.result(
			await this.advance(batchId, BatchState.Finalized, options.signal)
		);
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
			// Stored before the release, so a crash in between leaves a
			// cancelled batch whose release cancel() can repeat, never a live
			// one whose fee inputs another spend could take.
			await this.move(
				b,
				b.genesis ? BatchState.SproutCancelled : BatchState.SeedlingCancelled
			);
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
	 * state there, and does not stop the others. Aborting `signal` stops every
	 * wait, and each batch reports ERR_ABORTED.
	 */
	async resume(options: FlowOptions = {}): Promise<BatchOutcome[]> {
		const live = (await this.stores.batches.listBatches()).filter(
			(b) => b.state >= BatchState.Frozen && b.state < BatchState.Finalized
		);
		const out = await Promise.all(
			live.map(async (b): Promise<BatchOutcome | undefined> => {
				try {
					const result = this.result(
						await this.advance(b.id, BatchState.Finalized, options.signal)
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
	// from what the one before it stored.
	private advance(
		id: string,
		target: BatchState,
		signal?: AbortSignalLike
	): Promise<MintBatch> {
		// abortable() also covers the wait for the lock, as in Freighter.advance().
		return abortable(
			this.locked(id, async () => {
				throwIfAborted(signal);
				const b = await this.getBatch(id);
				await this.advanceTo(b, target, signal);
				return b;
			}),
			signal
		);
	}

	private async advanceTo(
		b: MintBatch,
		target: BatchState,
		signal?: AbortSignalLike
	): Promise<void> {
		if (isCancelled(b)) fail(TapgardenErrorCode.BatchCancelled, b.id);
		let sent = false;
		let refunded = false;
		while (b.state < target) {
			const from = b.state;
			try {
				throwIfAborted(signal);
				await this.stage(b, signal, sent, refunded);
			} catch (error) {
				if (!isAbortError(error))
					this.emit({ flow: 'mint', id: b.id, from, to: b.state, error });
				throw error;
			}
			if (from === BatchState.Committed) {
				// Back at Frozen means the wallet lost the funding.
				if (b.state === BatchState.Frozen) refunded = true;
				else sent = true;
			}
		}
	}

	/** Runs one stage of advanceTo. */
	private async stage(
		b: MintBatch,
		signal: AbortSignalLike | undefined,
		sent: boolean,
		refunded: boolean
	): Promise<void> {
		switch (b.state) {
			case BatchState.Frozen:
				await this.commit(b, signal);
				break;
			case BatchState.Committed:
				try {
					await this.broadcast(b, signal);
				} catch (error) {
					if (
						!isTapError(error, WalletErrorCode.FundingLost) ||
						b.genesis?.signedTx
					)
						throw error;
					this.log.warn(`mint ${b.id}: wallet lost its funding`, error);
					await this.unfund(b);
					// A wallet that loses every funding it makes would loop.
					if (refunded) throw error;
				}
				break;
			case BatchState.Broadcast:
				// The transaction may have left the mempool since a previous
				// call sent it, and nothing else sends it again.
				if (!sent) await this.publish(b);
				await this.confirm(b, signal);
				break;
			case BatchState.Confirmed:
				await this.finalizeProofs(b, signal);
				break;
			default:
				fail(TapgardenErrorCode.InvalidBatchState, `state ${b.state}`);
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
	private async commit(b: MintBatch, signal?: AbortSignalLike): Promise<void> {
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
			// The VM run on the witness reads the chain tip.
			assets.push(
				s.signing
					? await abortable(
							signGroupWitness(s.asset, s.signing, signer, chain),
							signal
					  )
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
		await this.move(b, BatchState.Committed);
	}

	/**
	 * Takes a batch the wallet cannot sign back to Frozen, which releases the
	 * fee inputs and funds again. With no signed transaction stored, nothing
	 * can have been broadcast. The new genesis outpoint changes every asset
	 * ID, which no one has seen yet.
	 */
	private async unfund(b: MintBatch): Promise<void> {
		b.genesis = undefined;
		await this.move(b, BatchState.Frozen);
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
	private async broadcast(
		b: MintBatch,
		signal?: AbortSignalLike
	): Promise<void> {
		const g = this.genesisOf(b);
		if (!g.signedTx) {
			const tx = await this.cfg.wallet.signGenesis(g.psbt);
			this.checkGenesisTx(b, tx);
			// Once broadcast, a proof that cannot be built strands the batch
			// with no asset proven, so build them all now. A failure leaves
			// no signed transaction stored, so the batch can still be cancelled.
			// An abort here stops before the store and broadcast below.
			await abortable(this.mintingProofs(b, tx), signal);
			g.signedTx = hex(encodeTx(tx));
			await this.save(b);
		}
		await this.publish(b);
		await this.move(b, BatchState.Broadcast);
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

	private async confirm(b: MintBatch, signal?: AbortSignalLike): Promise<void> {
		const block = await buriedBlock(
			this.cfg.chain,
			this.signedTx(b),
			this.depth,
			signal
		);
		b.block = {
			header: hex(encodeBlockHeader(block.header)),
			height: block.height,
			merkleProof: hex(encodeTxMerkleProof(anchorMerkleProof(block)))
		};
		// Released only now: a fee input spent elsewhere before confirmation
		// would make the stored transaction a double spend.
		await this.cfg.wallet.releaseFunding?.(`mint:${b.id}`);
		await this.move(b, BatchState.Confirmed);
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
	private async finalizeProofs(
		b: MintBatch,
		signal?: AbortSignalLike
	): Promise<void> {
		const g = this.genesisOf(b);
		if (!b.block) {
			return fail(TapgardenErrorCode.InvalidBatchState, 'batch not confirmed');
		}
		// The stored block may have been reorged out since, or the chain may
		// have shortened below the configured depth. The signed tx is the
		// same, so wait for the block that holds it now.
		const buried =
			(await abortable(this.cfg.chain.currentHeight(), signal)) -
				b.block.height +
				1 >=
			this.depth;
		const onChain = await abortable(
			this.cfg.chain
				.verifyHeader(decodeBlockHeader(unhex(b.block.header)), b.block.height)
				.then(
					() => true,
					() => false
				),
			signal
		);
		if (!buried || !onChain) await this.confirm(b, signal);
		const stored = b.block;
		const anchorTx = this.signedTx(b);
		// Verifying the files reads the chain again. mintingProofs() stores
		// nothing, so leaving it running after an abort is harmless.
		const minted = await abortable(
			this.mintingProofs(b, anchorTx, {
				header: decodeBlockHeader(unhex(stored.header)),
				height: stored.height,
				txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
			}),
			signal
		);

		const anchorOutPoint = this.anchorOutPoint(b);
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
		await this.publishProofs(b, minted, signal);
		await this.move(b, BatchState.Finalized);
	}

	private anchorOutPoint(b: MintBatch): string {
		return formatOutPoint({
			hash: txid(this.signedTx(b)),
			index: this.genesisOf(b).anchorOutputIndex
		});
	}

	private async publishProofs(
		b: MintBatch,
		minted: { proof: Proof; file: Buffer }[],
		signal?: AbortSignalLike
	): Promise<void> {
		if (!this.cfg.proofPublisher) return;
		const anchorOutPoint = this.anchorOutPoint(b);
		for (const { proof, file } of minted) {
			const a = proof.asset;
			await abortable(
				this.cfg.proofPublisher.deliverProof(
					{
						assetId: hex(idOf(a)),
						scriptKey: hex(a.scriptKey),
						anchorOutPoint,
						...(a.groupKey ? { groupKey: hex(a.groupKey.groupPubKey) } : {})
					},
					file,
					undefined,
					signal
				),
				signal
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
