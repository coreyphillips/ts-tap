import {
	deriveUniqueScriptKey,
	uniqueScriptKeyTweak
} from '../courier/fragment';
import { taprootOutputKey } from '../proof/taproot';
import { isTapError, TapError, WalletErrorCode } from '../errors';
import {
	abortable,
	emitter,
	isAbortError,
	silentLogger,
	sleep,
	throwIfAborted,
	type AbortSignalLike,
	type Logger
} from '../flow';
import {
	AddressVersion,
	addressPkScript,
	decodeAddress,
	encodeAddress,
	newAddress,
	type TapAddress
} from '../address';
import {
	decodeAsset,
	decodeGenesis,
	encodeAsset,
	encodeGenesis
} from '../asset/codec';
import { assetId } from '../asset/commitment';
import { formatOutPoint, parseOutPoint } from '../asset/genesis';
import { isBurn, isUnSpendable } from '../asset/predicates';
import { TapCommitment } from '../commitment/tap-commitment';
import { fromPsbtKeyDescriptor, toPsbtKeyDescriptor } from '../keychain';
import { networkActivationHeight } from '../proof/activation';
import { placeholderBlock, type AnchorBlock } from '../proof/create';
import {
	appendProof,
	decodeFile,
	encodeFile,
	fileLastProof,
	fileProofAt,
	newFile,
	type File
} from '../proof/file';
import { decodeTxMerkleProof, encodeTxMerkleProof } from '../proof/merkle';
import { encodeProof, proofOutPoint, type Proof } from '../proof/proof';
import {
	decodeBlockHeader,
	decodeTx,
	encodeBlockHeader,
	encodeTx,
	txid,
	type MsgTx
} from '../proof/tx';
import { checkOwnershipChallenge, verifyFile } from '../proof/verify';
import type { VerifierContext } from '../proof/verifier';
import { exportAnchors } from '../tapgarden/anchors';
import { storesLock, type FlowLock } from '../tapgarden/lock';
import {
	anchorMerkleProof,
	buriedBlock,
	checkDepth,
	DEFAULT_REORG_SAFE_DEPTH,
	defaultMinConfirmations,
	ReorgRepair
} from '../tapgarden/reorg';
import { bip86ScriptKey, keyFromRecord, keyRecord } from '../tapgarden/genesis';
import {
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetStore,
	type OwnedAssetRecord
} from '../tapgarden/interface';
import type { AssetBalance } from '../tapgarden/minter';
import { findAsset, queryAssets } from '../tapgarden/query';
import {
	decodePacket,
	encodePacket,
	forInteractiveSend,
	fromAddresses,
	keyDescFromBip32Derivation,
	ownershipProofPacket,
	type TweakedScriptKey,
	type VOutput,
	type VPacket
} from '../tappsbt';
import {
	anchorOutPointKey,
	createFundedPacketWithInputs,
	createOutputCommitments,
	createPassiveAssets,
	createProofSuffix,
	isPrunable,
	prepareAnchoringTemplate,
	prepareBurnPacket,
	prepareOutputAssets,
	signVirtualTransaction,
	updateTaprootOutputKeys,
	validateAnchorInputs,
	validateAnchorOutputs,
	validateSplitRootLocators,
	type AnchorTemplate
} from '../tapsend';
import { TapfreighterErrorCode as E } from './errors';
import { parcelMatches, receiveMatches } from './query';
import {
	ReceiveState,
	SendState,
	type BurnRequest,
	type CreateAddressRequest,
	type FlowCourier,
	type FreighterConfig,
	type Ownership,
	type OwnershipProofRequest,
	type ParcelFilter,
	type ParcelOutcome,
	type ProofLocator,
	type ProofRepair,
	type ReceiveEvent,
	type ReceiveFilter,
	type ReceiveOutcome,
	type ReceiveRecord,
	type SendEvent,
	type SendParcel,
	type SendRequest,
	type WaitOptions,
	type WatchOptions
} from './interface';

const hex = (b: Buffer): string => b.toString('hex');
const unhex = (s: string): Buffer => Buffer.from(s, 'hex');
const fail = (code: string, detail?: string): never => {
	throw new TapError(code, detail);
};
const recordKey = (
	a: Pick<OwnedAssetRecord, 'assetId' | 'scriptKey' | 'anchorOutPoint'>
): string => `${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
const serialize = (value: unknown): string =>
	JSON.stringify(value, (_key, v) => {
		if (typeof v === 'bigint') return { $bigint: v.toString() };
		if (v && v.type === 'Buffer' && Array.isArray(v.data))
			return { $buffer: Buffer.from(v.data).toString('hex') };
		return v;
	});
const deserialize = <T>(value: string): T =>
	JSON.parse(value, (_key, v) => {
		if (v && typeof v.$bigint === 'string') return BigInt(v.$bigint);
		if (v && typeof v.$buffer === 'string')
			return Buffer.from(v.$buffer, 'hex');
		return v;
	}) as T;
/**
 * Drops what a completed send no longer needs: the selection, funding and
 * input copies, and with `files` the proof files the proof store also holds.
 */
const compact = (p: SendParcel, files: boolean): void => {
	if (p.inputs)
		p.inputLocators = p.inputs.map((a) => ({
			assetId: a.assetId,
			scriptKey: a.scriptKey,
			anchorOutPoint: a.anchorOutPoint,
			...(a.groupKey ? { groupKey: a.groupKey } : {})
		}));
	delete p.inputs;
	delete p.packets;
	delete p.unsignedPackets;
	delete p.prunedAssets;
	delete p.template;
	delete p.psbt;
	if (files) for (const f of p.proofs ?? []) delete f.file;
};
const locatorOf = (p: Proof): ProofLocator => ({
	assetId: hex(assetId(p.asset)),
	scriptKey: hex(p.asset.scriptKey),
	anchorOutPoint: formatOutPoint(proofOutPoint(p)),
	...(p.asset.groupKey ? { groupKey: hex(p.asset.groupKey.groupPubKey) } : {})
});

type ReservingAssetStore = AssetStore &
	Required<Pick<AssetStore, 'reserveAssets' | 'releaseAssets'>>;

/**
 * Resumable on-chain sends and receives. Selection, proof storage and each
 * parcel are serialized through the config's lock, which by default covers
 * every Freighter given the same `stores` object. Production stores must
 * durably persist a write before resolving.
 */
export class Freighter {
	private readonly lock: FlowLock;
	private readonly depth: number;
	private readonly safeDepth: number;
	private readonly log: Logger;
	private readonly emit: (event: SendEvent | ReceiveEvent) => void;
	constructor(private readonly cfg: FreighterConfig) {
		this.lock = cfg.lock ?? storesLock(cfg.stores);
		this.log = cfg.logger ?? silentLogger;
		this.emit = emitter(
			cfg.onEvent &&
				((event: SendEvent | ReceiveEvent): void => cfg.onEvent!(event)),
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
	private locked<T>(fn: () => Promise<T>, scope = 'wallet'): Promise<T> {
		return this.lock(scope, fn);
	}
	private get stores(): FreighterConfig['stores'] {
		return this.cfg.stores;
	}
	private get hrp(): string {
		return this.cfg.hrp ?? 'taprt';
	}
	private save(p: SendParcel): Promise<void> {
		return this.stores.parcels.putParcel(p);
	}
	/** Stores `p` at `to` and reports the move. A failed write leaves `p.state` as stored. */
	private async move(p: SendParcel, to: SendState): Promise<void> {
		const from = p.state;
		p.state = to;
		try {
			await this.save(p);
		} catch (error) {
			p.state = from;
			throw error;
		}
		if (from !== to) this.emit({ flow: 'send', id: p.id, from, to });
	}
	/** As move(), for a receive. */
	private async moveReceive(r: ReceiveRecord, to: ReceiveState): Promise<void> {
		const from = r.state;
		r.state = to;
		try {
			await this.stores.receives.putReceive(r);
		} catch (error) {
			r.state = from;
			throw error;
		}
		if (from !== to) this.emit({ flow: 'receive', id: r.id, from, to });
	}
	private async parcelsWhere(filter: ParcelFilter): Promise<SendParcel[]> {
		return (await this.stores.parcels.listParcels(filter)).filter((p) =>
			parcelMatches(p, filter)
		);
	}
	private async receivesWhere(filter: ReceiveFilter): Promise<ReceiveRecord[]> {
		return (await this.stores.receives.listReceives(filter)).filter((r) =>
			receiveMatches(r, filter)
		);
	}
	private asset(l: ProofLocator): Promise<OwnedAssetRecord | undefined> {
		return findAsset(
			this.stores.assets,
			l.assetId,
			l.scriptKey,
			l.anchorOutPoint
		);
	}
	/**
	 * A parcel id is a fresh key, so finding it already stored means the key
	 * ring's index counter went backwards. Saving would replace that parcel.
	 */
	private async newParcelId(): Promise<string> {
		const id = hex(
			(await this.cfg.keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY)).pubKey
		);
		if (await this.stores.parcels.getParcel(id))
			fail(E.KeyReused, `parcel ${id}`);
		return id;
	}
	private courier(uri: string): FlowCourier {
		if (uri.toLowerCase().startsWith('hashmail:'))
			return fail(E.UnsupportedCourier, 'hashmail delivery is not supported');
		return this.cfg.courier?.(uri) ?? fail(E.CourierRequired, uri);
	}
	verifierContext(): VerifierContext {
		const activationHeight =
			this.cfg.activationHeight ??
			(this.cfg.network
				? networkActivationHeight(this.cfg.network)
				: undefined);
		return {
			headerVerifier: (h, height) => this.cfg.chain.verifyHeader(h, height),
			chainLookup: this.cfg.chain,
			groupVerifier: async (key): Promise<void> => {
				if (
					!(await this.stores.assets.getGroup(hex(key))) &&
					!(await queryAssets(this.stores.assets, { groupKey: hex(key) }))
						.length
				)
					fail(E.InvalidProof, 'unknown asset group');
			},
			...(activationHeight !== undefined ? { activationHeight } : {})
		};
	}
	private async verifyFiles(
		files: File[],
		supporting: File[] = [],
		resolveGroup?: (groupKey: string) => Promise<Buffer>
	): Promise<File[]> {
		const base = this.verifierContext();
		const groups = new Set<string>();
		const groupFiles: File[] = [];
		const learn = async (file: File): Promise<void> => {
			const first = fileProofAt(file, 0);
			if (!first.groupKeyReveal || !first.asset.groupKey) return;
			const prefix = newFile(file.version, [first]);
			await verifyFile(prefix, base);
			groups.add(hex(first.asset.groupKey.groupPubKey));
			groupFiles.push(prefix);
		};
		for (const file of [...files, ...supporting]) await learn(file);
		for (const file of files) {
			const key = fileLastProof(file).asset.groupKey?.groupPubKey;
			if (!key || groups.has(hex(key))) continue;
			try {
				await base.groupVerifier(key);
				continue;
			} catch {
				/* Fetch independently verified group provenance. */
			}
			const resolver = resolveGroup ?? this.cfg.groupProofResolver;
			if (!resolver) fail(E.InvalidProof, 'group anchor proof is required');
			const groupFile = decodeFile(await resolver!(hex(key)));
			await learn(groupFile);
			if (!groups.has(hex(key)))
				fail(E.InvalidProof, 'group proof does not reveal requested group');
		}
		const ctx: VerifierContext = {
			...base,
			groupVerifier: async (key): Promise<void> => {
				if (!groups.has(hex(key))) await base.groupVerifier(key);
			}
		};
		for (const file of files) await verifyFile(file, ctx);
		return groupFiles;
	}

	async getParcel(id: string): Promise<SendParcel> {
		return (
			(await this.stores.parcels.getParcel(id)) ?? fail(E.ParcelNotFound, id)
		);
	}
	async createAddress(req: CreateAddressRequest): Promise<TapAddress> {
		const scriptKey = await this.cfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const anchorKey = await this.cfg.keyRing.deriveNextKey(
			TAPROOT_ASSETS_KEY_FAMILY
		);
		const address = newAddress({
			...req,
			hrp: req.hrp ?? this.hrp,
			scriptKey:
				req.version === AddressVersion.V2
					? scriptKey.pubKey
					: Buffer.concat([
							Buffer.from([2]),
							bip86ScriptKey(scriptKey.pubKey).subarray(1)
					  ]),
			internalKey: anchorKey.pubKey
		});
		const encoded = encodeAddress(address);
		if (await this.stores.receives.getReceive(encoded))
			fail(E.KeyReused, `address ${encoded}`);
		await this.stores.receives.putReceive({
			id: encoded,
			address: encoded,
			genesis: hex(encodeGenesis(req.genesis)),
			scriptKey: keyRecord(scriptKey),
			anchorKey: keyRecord(anchorKey),
			state: ReceiveState.Registered
		});
		this.emit({ flow: 'receive', id: encoded, to: ReceiveState.Registered });
		return address;
	}
	/** Enqueues a send without signing or broadcasting it. */
	queueSend(req: SendRequest): Promise<SendParcel> {
		return this.locked(async () => {
			if (
				req.addresses.length === 0 ||
				!Number.isFinite(req.feeRate) ||
				req.feeRate <= 0
			)
				fail(E.InvalidRequest);
			if (
				new Set(req.addresses.map(encodeAddress)).size !== req.addresses.length
			)
				fail(E.InvalidRequest, 'duplicate receive address');
			if (req.amounts && req.amounts.length !== req.addresses.length)
				fail(E.InvalidRequest, 'one amount per address is required');
			for (const [index, a] of req.addresses.entries()) {
				const amount = req.amounts?.[index] ?? a.amount;
				if (
					(a.amount !== 0n && amount !== a.amount) ||
					(a.amount === 0n && a.version !== AddressVersion.V2)
				)
					fail(
						E.InvalidRequest,
						'amount override requires a variable-amount V2 address'
					);
				if (a.hrp !== this.hrp || amount <= 0n || amount > 0xffffffffffffffffn)
					fail(E.InvalidRequest, 'address network or amount');
				this.courier(a.proofCourierAddr);
			}
			const p: SendParcel = {
				id: await this.newParcelId(),
				state: SendState.StartHandleAddrParcel,
				addresses: req.addresses.map(encodeAddress),
				...(req.amounts ? { amounts: req.amounts.map(String) } : {}),
				feeRate: req.feeRate
			};
			return this.enqueue(p);
		});
	}
	/**
	 * A write that stores the parcel and then rejects leaves the caller no id
	 * to cancel, so resume() would run a send the caller saw fail.
	 */
	private enqueue(p: SendParcel): Promise<SendParcel> {
		return this.locked(async () => {
			try {
				await this.save(p);
			} catch (error) {
				await this.save({ ...p, state: SendState.Cancelled });
				this.emit({ flow: 'send', id: p.id, to: SendState.Cancelled });
				throw error;
			}
			this.emit({ flow: 'send', id: p.id, to: p.state });
			return p;
		}, `send:${p.id}`);
	}
	/**
	 * Sends through broadcast. Call waitForConfirmation to finish proof
	 * delivery. A send that fails before Broadcast is cancelled before it throws.
	 */
	async send(req: SendRequest): Promise<SendParcel> {
		return this.dispatch((await this.queueSend(req)).id);
	}
	async queueBurn(req: BurnRequest): Promise<SendParcel> {
		return this.locked(async () => {
			if (
				req.assetId.length !== 32 ||
				req.amount <= 0n ||
				!Number.isFinite(req.feeRate) ||
				req.feeRate <= 0
			)
				fail(E.InvalidRequest);
			const p: SendParcel = {
				id: await this.newParcelId(),
				state: SendState.StartHandleAddrParcel,
				addresses: [],
				feeRate: req.feeRate,
				burn: { assetId: hex(req.assetId), amount: req.amount.toString() }
			};
			return this.enqueue(p);
		});
	}
	/** Burns through broadcast, cancelling a burn that fails before Broadcast. */
	async burn(req: BurnRequest): Promise<SendParcel> {
		return this.dispatch((await this.queueBurn(req)).id);
	}
	/**
	 * The caller who sees the error will likely send again, so a parcel left
	 * queued would let resume() pay twice. Failing and cancelling share one
	 * lock so nothing advances the parcel in between.
	 */
	private dispatch(id: string): Promise<SendParcel> {
		return this.locked(async () => {
			try {
				return await this.step(id, SendState.WaitTxConf);
			} catch (error) {
				const p = await this.abandon(id, false);
				if (p.state === SendState.Cancelled)
					this.log.warn(`send ${id} failed and was cancelled`, error);
				throw error;
			}
		}, `send:${id}`);
	}
	/**
	 * Abandons a parcel that has not reached Broadcast. resume() skips it,
	 * and its assets and fee inputs are released for other sends. Cancelling
	 * a cancelled parcel repeats only the idempotent releases.
	 */
	cancel(id: string): Promise<SendParcel> {
		return this.locked(() => this.abandon(id, true), `send:${id}`);
	}
	/**
	 * Waits for the anchor transaction to confirm, then stores and delivers
	 * the proofs. Aborting `signal` rejects with ERR_ABORTED and leaves the
	 * parcel for resume().
	 */
	waitForConfirmation(
		id: string,
		options: WaitOptions = {}
	): Promise<SendParcel> {
		return this.advance(id, SendState.Complete, options);
	}
	/**
	 * Advances every parcel that is neither complete nor cancelled, all at
	 * once, so no parcel waits on another's confirmation. Returns one outcome
	 * per parcel in store order. A parcel that fails carries its error and
	 * stored state there, and does not stop the others. Aborting `signal`
	 * stops every wait, and each parcel reports ERR_ABORTED.
	 */
	async resume(options: WaitOptions = {}): Promise<ParcelOutcome[]> {
		const live = await this.parcelsWhere({ activeOnly: true });
		const out = await Promise.all(
			live.map(async (p): Promise<ParcelOutcome | undefined> => {
				try {
					const parcel = await this.advance(p.id, SendState.Complete, options);
					return { id: p.id, state: parcel.state, parcel };
				} catch (error) {
					// cancel() may have run since the listing.
					if (isTapError(error, E.ParcelCancelled)) return undefined;
					const stored = await this.stores.parcels
						.getParcel(p.id)
						.catch(() => undefined);
					return { id: p.id, state: (stored ?? p).state, error };
				}
			})
		);
		return out.filter((o): o is ParcelOutcome => o !== undefined);
	}
	/**
	 * Finishes every receive that located its transfer but has not imported
	 * it, from the address stored with it, all at once. Returns one outcome
	 * per receive in store order, as resume() does. A Registered receive is
	 * left alone: it waits for a payment that may never come, so the host
	 * starts it with receive().
	 */
	async resumeReceives(options: WaitOptions = {}): Promise<ReceiveOutcome[]> {
		const started = (await this.stores.receives.listReceives()).filter(
			(r) =>
				r.state > ReceiveState.Registered && r.state < ReceiveState.Complete
		);
		return Promise.all(
			started.map(async (r): Promise<ReceiveOutcome> => {
				try {
					const receive = await this.receive(
						decodeAddress(r.address),
						ReceiveState.Complete,
						options
					);
					return { id: r.id, state: receive.state, receive };
				} catch (error) {
					const stored = await this.stores.receives
						.getReceive(r.id)
						.catch(() => undefined);
					return { id: r.id, state: (stored ?? r).state, error };
				}
			})
		);
	}
	advance(
		id: string,
		target: SendState = SendState.Complete,
		options: WaitOptions = {}
	): Promise<SendParcel> {
		// abortable() also covers the wait for the lock. A call aborted while
		// queued still runs once the lock frees, and step() then stops at once.
		return abortable(
			this.locked(() => this.step(id, target, options.signal), `send:${id}`),
			options.signal
		);
	}
	/** Runs under the parcel's send lock. */
	private async step(
		id: string,
		target: SendState,
		signal?: AbortSignalLike
	): Promise<SendParcel> {
		throwIfAborted(signal);
		const p = await this.getParcel(id);
		if (p.state === SendState.Cancelled) fail(E.ParcelCancelled, id);
		const done = { sent: false, refunded: false };
		while (p.state < target) {
			const from = p.state;
			try {
				throwIfAborted(signal);
				await this.stage(p, done, signal);
			} catch (error) {
				if (!isAbortError(error))
					this.emit({ flow: 'send', id, from, to: p.state, error });
				throw error;
			}
		}
		return p;
	}
	/** Runs one stage of step(). */
	private async stage(
		p: SendParcel,
		done: { sent: boolean; refunded: boolean },
		signal?: AbortSignalLike
	): Promise<void> {
		switch (p.state) {
			case SendState.StartHandleAddrParcel:
				await this.move(p, SendState.VirtualCommitmentSelect);
				break;
			case SendState.VirtualCommitmentSelect:
				await this.locked(() => this.select(p, signal));
				break;
			case SendState.VirtualSign:
				await this.signVirtual(p, signal);
				break;
			case SendState.AnchorSign:
				try {
					await this.signAnchor(p);
				} catch (error) {
					if (
						!isTapError(error, WalletErrorCode.FundingLost) ||
						p.signedTx ||
						!p.unsignedPackets
					)
						throw error;
					this.log.warn(`send ${p.id}: wallet lost its funding`, error);
					await this.unfund(p);
					// A wallet that loses every funding it makes would loop.
					if (done.refunded) throw error;
					done.refunded = true;
				}
				break;
			case SendState.VerifyPreBroadcast:
				this.checkAnchor(p);
				// Once broadcast, a proof that cannot be built strands the
				// spent inputs with no output proven, so build them all now.
				// outputProofs() stores nothing, so it can be left running.
				await abortable(this.outputProofs(p), signal);
				await this.move(p, SendState.StorePreBroadcast);
				break;
			case SendState.StorePreBroadcast:
				if (!p.signedTx) fail(E.InvalidState);
				await this.move(p, SendState.Broadcast);
				break;
			case SendState.Broadcast:
				await this.broadcast(p);
				done.sent = true;
				await this.move(p, SendState.WaitTxConf);
				break;
			case SendState.WaitTxConf:
				// The transaction may have left the mempool since a
				// previous call sent it, and nothing else sends it again.
				if (!done.sent) await this.broadcast(p);
				await this.confirm(p, signal);
				break;
			case SendState.StorePostAnchorTxConf:
				await this.locked(() => this.storeProofs(p, signal));
				break;
			case SendState.TransferProofs:
				await this.deliver(p, signal);
				break;
			default:
				fail(E.InvalidState, `${p.state}`);
		}
	}
	/**
	 * Runs under the parcel's send lock. The stored state decides, not one a
	 * failed stage left in memory: broadcast only ever runs once Broadcast is
	 * stored. With strict unset, a parcel at or past Broadcast is kept.
	 */
	private async abandon(id: string, strict: boolean): Promise<SendParcel> {
		const p = await this.getParcel(id);
		if (p.state !== SendState.Cancelled) {
			if (p.state >= SendState.Broadcast)
				return strict ? fail(E.NotCancellable, `${id} state ${p.state}`) : p;
			// Cancelled is stored before anything is released. A crash in
			// between leaves a cancelled parcel whose releases cancel() can
			// repeat, never a live parcel whose coins another send could take.
			await this.move(p, SendState.Cancelled);
		}
		await this.locked(() => this.reservations().releaseAssets(id));
		await this.cfg.wallet.releaseFunding?.(`send:${id}`);
		return p;
	}
	/** A send must be able to release whatever it reserves. */
	private reservations(): ReservingAssetStore {
		const store = this.stores.assets;
		if (!store.reserveAssets || !store.releaseAssets)
			fail(
				E.InvalidState,
				'transfer asset store must implement atomic reserveAssets and releaseAssets'
			);
		return store as ReservingAssetStore;
	}
	private async proofFile(
		a: OwnedAssetRecord,
		signal?: AbortSignalLike
	): Promise<File> {
		const bytes = await this.stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			a.anchorOutPoint
		);
		if (!bytes) return fail(E.ProofNotFound, recordKey(a));
		const f = decodeFile(bytes);
		await abortable(this.verifyFiles([f]), signal);
		if (recordKey(locatorOf(fileLastProof(f))) !== recordKey(a))
			fail(E.InvalidProof, 'proof locator mismatch');
		return f;
	}
	private derivation(a: OwnedAssetRecord): TweakedScriptKey {
		if (!a.scriptKeyDescriptor) return fail(E.MissingDerivation, recordKey(a));
		return {
			rawKey: toPsbtKeyDescriptor(keyFromRecord(a.scriptKeyDescriptor)),
			tweak: a.scriptKeyTweak ? unhex(a.scriptKeyTweak) : Buffer.alloc(0)
		};
	}
	/** Anchors of parcels short of Complete, whose own transaction may spend them. */
	private async heldAnchors(except?: string): Promise<Set<string>> {
		return new Set(
			(await this.parcelsWhere({ activeOnly: true }))
				.filter((x) => x.id !== except)
				.flatMap((x) => (x.inputs ?? []).map((a) => a.anchorOutPoint))
		);
	}
	private anchorUnspent(
		proof: Proof,
		signal?: AbortSignalLike
	): Promise<boolean> {
		const outPoint = proofOutPoint(proof);
		return abortable(
			this.cfg.chain.isAnchorUnspent(
				outPoint,
				proof.anchorTx.txOut[outPoint.index].pkScript
			),
			signal
		);
	}
	/**
	 * Sets or clears spentExternally on the anchor's unspent records. Returns
	 * the records it changed. Callers must hold the wallet lock and have
	 * checked the anchor is not held.
	 */
	private async markSpentExternally(
		anchorOutPoint: string,
		spent: boolean
	): Promise<OwnedAssetRecord[]> {
		const changed: OwnedAssetRecord[] = [];
		const at = await queryAssets(this.stores.assets, {
			anchorOutPoint,
			unspentOnly: true
		});
		for (const a of at) {
			if (!!a.spentExternally === spent) continue;
			const next = { ...a, spentExternally: spent || undefined };
			await this.stores.assets.putAsset(next);
			changed.push(next);
		}
		return changed;
	}
	/**
	 * Checks the anchor of every unspent owned record against the chain. Marks
	 * the records on a spent anchor spentExternally, and clears the mark when
	 * the anchor is unspent again, as after its spend leaves the mempool.
	 * Anchors held by a parcel short of Complete are left alone. Hosts can run
	 * this at startup. Returns the records it changed.
	 */
	reconcile(): Promise<OwnedAssetRecord[]> {
		return this.locked(async () => {
			const all = await queryAssets(this.stores.assets, { unspentOnly: true });
			const skip = await this.heldAnchors();
			const changed: OwnedAssetRecord[] = [];
			for (const a of all) {
				if (a.watchOnly || skip.has(a.anchorOutPoint)) continue;
				skip.add(a.anchorOutPoint);
				const unspent = await this.anchorUnspent(
					fileLastProof(await this.proofFile(a))
				);
				changed.push(
					...(await this.markSpentExternally(a.anchorOutPoint, !unspent))
				);
			}
			return changed;
		});
	}
	private async select(p: SendParcel, signal?: AbortSignalLike): Promise<void> {
		const addrs = p.addresses.map((a) => decodeAddress(a));
		const needs = new Map<string, bigint>();
		if (p.burn) needs.set(p.burn.assetId, BigInt(p.burn.amount));
		for (const [index, a] of addrs.entries()) {
			const k =
				a.groupKey && a.assetId.equals(Buffer.alloc(32))
					? `group:${hex(a.groupKey)}`
					: hex(a.assetId);
			needs.set(
				k,
				(needs.get(k) ?? 0n) + (p.amounts ? BigInt(p.amounts[index]) : a.amount)
			);
		}
		const candidates = new Map<string, OwnedAssetRecord>();
		for (const id of needs.keys())
			for (const a of await queryAssets(
				this.stores.assets,
				id.startsWith('group:')
					? { groupKey: id.slice(6), unspentOnly: true }
					: { assetId: id, unspentOnly: true }
			))
				candidates.set(recordKey(a), a);
		const reserved = await this.heldAnchors(p.id);
		const eligible = [...candidates.values()]
			.filter(
				(a) =>
					!reserved.has(a.anchorOutPoint) &&
					!a.spent &&
					!a.watchOnly &&
					(!a.reservedBy || a.reservedBy === p.id) &&
					!isPrunable(decodeAsset(unhex(a.asset)))
			)
			// An anchor marked spentExternally is checked again only when the
			// others fall short, in case its spend has left the mempool.
			.sort(
				(a, b) => Number(!!a.spentExternally) - Number(!!b.spentExternally)
			);
		// Each candidate's anchor is checked before it counts, so one spent
		// outside this wallet is skipped and marked instead of failing the send.
		const live = new Map<string, boolean>();
		const proofs = new Map<string, Proof>();
		const usable = async (a: OwnedAssetRecord): Promise<boolean> => {
			const op = a.anchorOutPoint;
			if (live.get(op) === false) return false;
			const proof = fileLastProof(await this.proofFile(a, signal));
			if (!live.has(op)) {
				const unspent = await this.anchorUnspent(proof, signal);
				live.set(op, unspent);
				await this.markSpentExternally(op, !unspent);
				if (!unspent) return false;
			}
			proofs.set(recordKey(a), proof);
			return true;
		};
		const selected: OwnedAssetRecord[] = [];
		for (const [id, need] of needs) {
			let total = 0n;
			for (const a of eligible) {
				if (
					id.startsWith('group:')
						? a.groupKey !== id.slice(6)
						: a.assetId !== id
				)
					continue;
				if (selected.some((s) => recordKey(s) === recordKey(a))) continue;
				if (!(await usable(a))) continue;
				selected.push(a);
				total += BigInt(a.amount);
				if (total >= need) break;
			}
			if (total < need) fail(E.InsufficientBalance, id);
		}
		const chosen = selected.map((a) => ({
			proof: proofs.get(recordKey(a))!,
			scriptKey: this.derivation(a),
			...(a.anchorKeyDescriptor
				? { anchorKey: keyFromRecord(a.anchorKeyDescriptor) }
				: {})
		}));
		let template: VPacket;
		if (p.burn) {
			const key = await this.cfg.keyRing.deriveNextKey(
				TAPROOT_ASSETS_KEY_FAMILY
			);
			template = forInteractiveSend(
				unhex(p.burn.assetId),
				BigInt(p.burn.amount),
				{ pubKey: bip86ScriptKey(key.pubKey) },
				0n,
				0n,
				0,
				toPsbtKeyDescriptor(key),
				chosen[0].proof.asset.version,
				this.hrp
			);
		} else {
			template = fromAddresses(addrs, 1);
			if (p.amounts)
				for (const out of template.outputs) {
					if (out.address) {
						const index = p.addresses.indexOf(encodeAddress(out.address));
						out.amount = BigInt(p.amounts[index]);
					}
				}
		}
		const active = await createFundedPacketWithInputs(
			template,
			chosen,
			this.cfg.keyRing
		);
		for (const pkt of active) {
			if (p.burn) prepareBurnPacket(pkt);
			else prepareOutputAssets(pkt);
		}
		const anchorIds = new Set(selected.map((a) => a.anchorOutPoint));
		// Spent records stay: a tombstone or burn is still in its anchor's
		// commitment.
		const anchored: OwnedAssetRecord[] = [];
		for (const op of anchorIds)
			anchored.push(
				...(await queryAssets(this.stores.assets, { anchorOutPoint: op }))
			);
		for (const a of anchored)
			if (a.reservedBy && a.reservedBy !== p.id)
				fail(E.InsufficientBalance, 'anchor already reserved');
		const commitments = new Map<string, TapCommitment>();
		for (const op of anchorIds) {
			const at = anchored.filter((a) => a.anchorOutPoint === op);
			const c = TapCommitment.fromAssets(
				2,
				at.map((a) => decodeAsset(unhex(a.asset)))
			);
			const proof = chosen.find(
				(x) => formatOutPoint(proofOutPoint(x.proof)) === op
			)!.proof;
			c.mergeAltLeaves(proof.altLeaves);
			commitments.set(anchorOutPointKey(parseOutPoint(op)), c);
		}
		const passive = await createPassiveAssets(
			this.cfg.keyRing,
			active,
			commitments,
			async (asset, op) => {
				const a = anchored.find(
					(r) =>
						r.anchorOutPoint === formatOutPoint(op) &&
						r.assetId === hex(assetId(asset)) &&
						r.scriptKey === hex(asset.scriptKey)
				);
				if (!a) return fail(E.ProofNotFound, 'passive asset');
				const proof = fileLastProof(await this.proofFile(a, signal));
				return {
					proof,
					...(isPrunable(proof.asset) ? {} : { scriptKey: this.derivation(a) })
				};
			}
		);
		p.packets = [...active, ...passive.packets].map((pkt) =>
			hex(encodePacket(pkt))
		);
		p.inputs = anchored;
		p.prunedAssets = [...passive.prunedAssets].map(([anchor, assets]) => ({
			anchor,
			assets: assets.map((a) => hex(encodeAsset(a)))
		}));
		// Persist the complete selection before reserving it. A restart at this
		// stage reuses the same packets, so it never selects different coins.
		await this.move(p, SendState.VirtualSign);
	}
	private packets(p: SendParcel): VPacket[] {
		return (p.packets ?? fail(E.InvalidState)).map((x) =>
			decodePacket(unhex(x))
		);
	}
	private async reserve(
		p: SendParcel,
		signal?: AbortSignalLike
	): Promise<void> {
		const checked = new Set<string>();
		for (const packet of this.packets(p))
			for (const input of packet.inputs) {
				const key = formatOutPoint(input.prevId.outPoint);
				if (checked.has(key)) continue;
				if (
					!(await abortable(
						this.cfg.chain.isAnchorUnspent(
							input.prevId.outPoint,
							input.anchor.pkScript
						),
						signal
					))
				)
					fail(E.AnchorSpent, key);
				checked.add(key);
			}
		if (
			!(await this.reservations().reserveAssets(
				p.id,
				(p.inputs ?? []).filter((a) => !isPrunable(decodeAsset(unhex(a.asset))))
			))
		)
			fail(
				E.InsufficientBalance,
				'selected assets changed or were reserved by another send'
			);
	}
	private async signVirtual(
		p: SendParcel,
		signal?: AbortSignalLike
	): Promise<void> {
		// This persisted stage has no authoritative funded PSBT. Reclaim any
		// fee reservation left by a failed attempt before funding again.
		await this.cfg.wallet.releaseFunding?.(`send:${p.id}`);
		await this.reserve(p, signal);
		const packets = this.packets(p);
		for (const pkt of packets)
			await signVirtualTransaction(pkt, this.cfg.signer);
		const commitments = createOutputCommitments(packets, {
			spenderLeaves: true
		});
		const template = prepareAnchoringTemplate(packets);
		for (const pkt of packets)
			updateTaprootOutputKeys(template, pkt, commitments);
		validateSplitRootLocators(packets);
		validateAnchorInputs(
			template,
			packets,
			new Map(
				(p.prunedAssets ?? []).map((x) => [
					x.anchor,
					x.assets.map((a) => decodeAsset(unhex(a)))
				])
			)
		);
		validateAnchorOutputs(template, packets);
		// Keep an independent snapshot: a wallet may update its template in place.
		const fixedTx = decodeTx(encodeTx(template.tx));
		const funded = await this.cfg.wallet.fundTransfer(
			template,
			p.feeRate,
			`send:${p.id}`
		);
		if (
			fixedTx.version !== funded.template.tx.version ||
			fixedTx.lockTime !== funded.template.tx.lockTime
		)
			fail(E.InvalidAnchor, 'funding changed transaction version or lock time');
		// A funding wallet cannot silently move the asset outputs or inputs.
		for (let i = 0; i < fixedTx.txOut.length; i++) {
			const before = fixedTx.txOut[i],
				after = funded.template.tx.txOut[i];
			if (
				!after ||
				after.value !== before.value ||
				!after.pkScript.equals(before.pkScript)
			)
				fail(E.InvalidAnchor, 'funding changed an asset output');
		}
		for (let i = 0; i < fixedTx.txIn.length; i++)
			if (
				!funded.template.tx.txIn[i] ||
				fixedTx.txIn[i].sequence !== funded.template.tx.txIn[i].sequence ||
				formatOutPoint(fixedTx.txIn[i].prevOut) !==
					formatOutPoint(funded.template.tx.txIn[i].prevOut)
			)
				fail(E.InvalidAnchor, 'funding changed an asset input');
		// This stage adds alt leaves to the packets, so it cannot run again on
		// the ones it stores.
		p.unsignedPackets = p.packets;
		p.packets = packets.map((pkt) => hex(encodePacket(pkt)));
		p.template = serialize(funded.template);
		p.psbt = funded.psbt;
		await this.move(p, SendState.AnchorSign);
	}
	/**
	 * Takes a parcel the wallet cannot sign back to VirtualSign, which
	 * releases the fee inputs and funds again. With no signed transaction
	 * stored, nothing can have been broadcast.
	 */
	private async unfund(p: SendParcel): Promise<void> {
		p.packets = p.unsignedPackets;
		p.unsignedPackets = undefined;
		p.psbt = undefined;
		p.template = undefined;
		await this.move(p, SendState.VirtualSign);
	}
	private async signAnchor(p: SendParcel): Promise<void> {
		if (!p.signedTx)
			p.signedTx = hex(
				encodeTx(
					await this.cfg.wallet.signTransfer(p.psbt ?? fail(E.InvalidState))
				)
			);
		p.unsignedPackets = undefined;
		await this.move(p, SendState.VerifyPreBroadcast);
	}
	private checkAnchor(p: SendParcel): void {
		const template = deserialize<AnchorTemplate>(
			p.template ?? fail(E.InvalidState)
		);
		const final = decodeTx(unhex(p.signedTx ?? fail(E.InvalidState)));
		const before = template.tx;
		const packets = this.packets(p);
		const anchors = new Set(
			packets.flatMap((packet) =>
				packet.inputs.map((input) => formatOutPoint(input.prevId.outPoint))
			)
		);
		if (
			final.version !== before.version ||
			final.lockTime !== before.lockTime ||
			final.txIn.length !== before.txIn.length ||
			final.txOut.length !== before.txOut.length
		)
			fail(E.InvalidAnchor, 'signed transaction changed funded transaction');
		for (let i = 0; i < before.txIn.length; i++) {
			const original = before.txIn[i],
				signed = final.txIn[i];
			const key = formatOutPoint(original.prevOut);
			if (
				key !== formatOutPoint(signed.prevOut) ||
				original.sequence !== signed.sequence ||
				(original.signatureScript.length > 0 &&
					!signed.signatureScript.equals(original.signatureScript)) ||
				(anchors.has(key) && signed.signatureScript.length > 0)
			)
				fail(E.InvalidAnchor, 'signed transaction changed funded input');
		}
		for (let i = 0; i < before.txOut.length; i++) {
			const original = before.txOut[i],
				signed = final.txOut[i];
			if (
				original.value !== signed.value ||
				!original.pkScript.equals(signed.pkScript)
			)
				fail(E.InvalidAnchor, 'signed transaction changed funded output');
		}
		// Fee inputs can gain a scriptSig during P2PKH or nested-SegWit
		// finalization. The proof uses the resulting final transaction ID.
		validateAnchorOutputs({ ...template, tx: final }, packets);
	}
	/**
	 * Broadcasts, then protects every anchor the wallet will own: those with
	 * its anchor key (change, passive, tombstone and burn) and those paying
	 * its own receive addresses. A wallet that sees them could otherwise
	 * spend one before the proofs are stored. Only a parcel stored at
	 * Broadcast or later gets here, and cancel() refuses those, so there is
	 * no abandon that would need to release them.
	 *
	 * A rejected broadcast may still have reached the network, so the
	 * anchors are protected then too. That attempt can fail for a wallet that
	 * never saw the transaction, and the broadcast error is the one reported.
	 */
	private async broadcast(p: SendParcel): Promise<void> {
		const tx = decodeTx(unhex(p.signedTx ?? fail(E.InvalidState)));
		try {
			await this.cfg.wallet.broadcast(tx);
		} catch (err) {
			await this.protect(p, tx).catch(() => undefined);
			throw err;
		}
		await this.protect(p, tx);
	}
	private async protect(p: SendParcel, tx: MsgTx): Promise<void> {
		if (!this.cfg.wallet.protectAnchor) return;
		const owned = new Set<string>();
		for (const pkt of this.packets(p))
			for (const o of pkt.outputs) {
				const key = o.anchorOutputInternalKey?.subarray(1);
				if (
					o.anchorOutputBip32Derivation.length > 0 ||
					(key &&
						(await this.receivesWhere({ internalKey: hex(key) })).length > 0)
				)
					owned.add(
						formatOutPoint({ hash: txid(tx), index: o.anchorOutputIndex })
					);
			}
		for (const op of owned) await this.cfg.wallet.protectAnchor(op);
	}
	private async confirm(
		p: SendParcel,
		signal?: AbortSignalLike
	): Promise<void> {
		const block = await buriedBlock(
			this.cfg.chain,
			decodeTx(unhex(p.signedTx ?? fail(E.InvalidState))),
			this.depth,
			signal
		);
		p.block = {
			header: hex(encodeBlockHeader(block.header)),
			height: block.height,
			merkleProof: hex(encodeTxMerkleProof(anchorMerkleProof(block)))
		};
		// Released only now: a fee input spent elsewhere before confirmation
		// would make the stored transaction a double spend.
		await this.cfg.wallet.releaseFunding?.(`send:${p.id}`);
		await this.move(p, SendState.StorePostAnchorTxConf);
	}
	/**
	 * Builds and verifies the proof file of every virtual output. Without a
	 * block the proofs sit in a placeholder block, and the chain and time
	 * lock checks of each file's last proof are skipped.
	 */
	private async outputProofs(
		p: SendParcel,
		block?: AnchorBlock
	): Promise<{ output: VOutput; proof: Proof; file: File }[]> {
		const packets = this.packets(p);
		const commitments = createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const template = deserialize<AnchorTemplate>(
			p.template ?? fail(E.InvalidState)
		);
		const finalTx = decodeTx(unhex(p.signedTx ?? fail(E.InvalidState)));
		const ctx = this.verifierContext();
		const out: { output: VOutput; proof: Proof; file: File }[] = [];
		for (const pkt of packets) {
			const files: File[] = [];
			for (const input of pkt.inputs) {
				const a =
					p.inputs?.find(
						(r) =>
							r.anchorOutPoint === formatOutPoint(input.prevId.outPoint) &&
							r.assetId === hex(input.prevId.id) &&
							r.scriptKey === hex(input.prevId.scriptKey)
					) ?? fail(E.ProofNotFound);
				files.push(await this.proofFile(a));
			}
			for (let outIndex = 0; outIndex < pkt.outputs.length; outIndex++) {
				const proof = createProofSuffix({
					finalTx,
					template,
					block: block ?? placeholderBlock(finalTx),
					vPkt: pkt,
					outputCommitments: commitments,
					outIndex,
					additionalInputs: files.slice(1),
					allPackets: packets
				});
				const file = decodeFile(encodeFile(files[0]));
				appendProof(file, proof);
				await verifyFile(
					file,
					ctx,
					block
						? {}
						: {
								skipChainVerificationForFinalProof: true,
								skipTimeLockValidationForFinalProof: true
						  }
				);
				out.push({ output: pkt.outputs[outIndex], proof, file });
			}
		}
		return out;
	}
	/**
	 * Whether `b` is on the best chain and minConfirmations deep now. A
	 * resumed parcel may have confirmed under a smaller depth, or the chain
	 * may have changed since.
	 */
	private async buried(
		b: NonNullable<SendParcel['block']>,
		signal?: AbortSignalLike
	): Promise<boolean> {
		const onChain = await abortable(
			this.cfg.chain
				.verifyHeader(decodeBlockHeader(unhex(b.header)), b.height)
				.then(
					() => true,
					() => false
				),
			signal
		);
		if (!onChain) return false;
		return (
			(await abortable(this.cfg.chain.currentHeight(), signal)) -
				b.height +
				1 >=
			this.depth
		);
	}
	private async storeProofs(
		p: SendParcel,
		signal?: AbortSignalLike
	): Promise<void> {
		if (!(await this.buried(p.block ?? fail(E.InvalidState), signal)))
			await this.confirm(p, signal);
		const stored = p.block!;
		// p.inputs is a snapshot from selection. Writing it back would undo
		// anything stored on those records since, such as a later import.
		const inputs: OwnedAssetRecord[] = [];
		for (const a of p.inputs ?? []) inputs.push((await this.asset(a)) ?? a);
		const records: OwnedAssetRecord[] = [];
		const proofs: NonNullable<SendParcel['proofs']> = [];
		// Verifying the files reads the chain again. outputProofs() stores
		// nothing, so leaving it running after an abort is harmless.
		const built = await abortable(
			this.outputProofs(p, {
				header: decodeBlockHeader(unhex(stored.header)),
				height: stored.height,
				txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
			}),
			signal
		);
		for (const { output, proof, file } of built) {
			const locator = locatorOf(proof);
			const address = p.addresses.find((str) => {
				const addr = decodeAddress(str);
				return (
					addr.version === AddressVersion.V2
						? deriveUniqueScriptKey(addr.scriptKey, assetId(proof.asset))
						: addr.scriptKey
				)
					.subarray(1)
					.equals(proof.asset.scriptKey.subarray(1));
			});
			proofs.push({
				locator,
				file: hex(encodeFile(file)),
				...(address ? { address } : {})
			});
			// Each address has its own internal key, so this reads at most a few.
			const received = (
				await this.receivesWhere({
					internalKey: hex(proof.inclusionProof.internalKey.subarray(1))
				})
			).find((r) => {
				const addr = decodeAddress(r.address);
				return (
					addr.version === AddressVersion.V2
						? deriveUniqueScriptKey(addr.scriptKey, assetId(proof.asset))
						: addr.scriptKey
				)
					.subarray(1)
					.equals(proof.asset.scriptKey.subarray(1));
			});
			const existing = inputs.find(
				(a) =>
					a.assetId === locator.assetId && a.scriptKey === locator.scriptKey
			);
			const script = output.scriptKey.tweakedScriptKey?.rawKey;
			const anchor = output.anchorOutputBip32Derivation[0];
			const scriptKeyDescriptor = script
				? keyRecord(fromPsbtKeyDescriptor(script))
				: received?.scriptKey ?? existing?.scriptKeyDescriptor;
			const anchorKeyDescriptor = anchor
				? keyRecord(fromPsbtKeyDescriptor(keyDescFromBip32Derivation(anchor)))
				: received?.anchorKey;
			const owned = !!scriptKeyDescriptor && !!anchorKeyDescriptor;
			records.push({
				...locator,
				name: proof.asset.genesis.tag,
				type: proof.asset.genesis.type,
				amount: proof.asset.amount.toString(),
				asset: hex(encodeAsset(proof.asset)),
				scriptKeyDescriptor,
				anchorKeyDescriptor,
				watchOnly: !owned,
				spent: isBurn(proof.asset) || isUnSpendable(proof.asset),
				...(output.scriptKey.tweakedScriptKey?.tweak.length
					? { scriptKeyTweak: hex(output.scriptKey.tweakedScriptKey.tweak) }
					: existing?.scriptKeyTweak
					? { scriptKeyTweak: existing.scriptKeyTweak }
					: received &&
					  decodeAddress(received.address).version === AddressVersion.V2
					? {
							scriptKeyTweak: hex(uniqueScriptKeyTweak(assetId(proof.asset)))
					  }
					: {})
			});
		}
		// Verify every output before changing any balance. Repeating these
		// idempotent writes after a crash is safe.
		for (const f of proofs)
			await this.stores.proofs.putProofFile(
				f.locator.assetId,
				f.locator.scriptKey,
				unhex(f.file!),
				f.locator.anchorOutPoint
			);
		for (const a of inputs)
			await this.stores.assets.putAsset({
				...a,
				spent: true,
				reservedBy: undefined
			});
		for (const a of records) {
			await this.stores.assets.putAsset(a);
			if (!a.watchOnly && !a.spent)
				await this.cfg.wallet.protectAnchor?.(a.anchorOutPoint);
		}
		for (const op of new Set((p.inputs ?? []).map((a) => a.anchorOutPoint)))
			await this.cfg.wallet.releaseAnchor?.(op);
		p.proofs = proofs;
		await this.move(p, SendState.TransferProofs);
	}
	private async deliver(
		p: SendParcel,
		signal?: AbortSignalLike
	): Promise<void> {
		const b = p.block ?? fail(E.InvalidState);
		if (!(await this.buried(b, signal))) {
			const block = await buriedBlock(
				this.cfg.chain,
				decodeTx(unhex(p.signedTx ?? fail(E.InvalidState))),
				this.depth,
				signal
			);
			// The stored proofs are against the old block. repairProofs rebuilds
			// and delivers them.
			if (hex(encodeBlockHeader(block.header)) !== b.header)
				fail(E.InvalidState, `${p.id} anchor block left the best chain`);
		}
		const groups = new Map<string, NonNullable<SendParcel['proofs']>>();
		for (const f of p.proofs ?? []) {
			if (!f.address || f.delivered) continue;
			const key = `${f.address}:${f.locator.anchorOutPoint}`;
			groups.set(key, [...(groups.get(key) ?? []), f]);
		}
		for (const files of groups.values()) {
			const address = decodeAddress(files[0].address!);
			const courier = this.courier(address.proofCourierAddr);
			if (courier.deliverProofs)
				await abortable(
					courier.deliverProofs(
						files.map((f) => ({
							locator: f.locator,
							file: unhex(f.file ?? fail(E.InvalidState))
						})),
						address,
						signal
					),
					signal
				);
			else
				for (const f of files)
					await abortable(
						courier.deliverProof(
							f.locator,
							unhex(f.file ?? fail(E.InvalidState)),
							address,
							signal
						),
						signal
					);
			for (const f of files) f.delivered = true;
			await this.save(p);
		}
		// The files stay until the block is buried: the reorg watcher may
		// need to deliver them again, and callers read them from the result.
		compact(p, false);
		await this.move(p, SendState.Complete);
	}
	/**
	 * One pass of the reorg watcher, for hosts to run on each new block.
	 * Checks every proof less than reorgSafeDepth deep in the stored files of
	 * unspent assets, received ones included, and in the files of sends at
	 * or past proof delivery until the send's block is seen that deep. A file
	 * whose last block has gone is checked at every depth. A proof whose block left the best chain moves to
	 * the block holding its anchor transaction now, once that block is
	 * minConfirmations deep. Each repaired file is verified before it is
	 * stored, and a send whose files changed delivers them again. Returns
	 * what was repaired or failed. Anything that failed is tried again on
	 * the next pass.
	 */
	async repairProofs(): Promise<ProofRepair[]> {
		const tip = await this.cfg.chain.currentHeight();
		return this.repair(
			new ReorgRepair(
				this.cfg.chain,
				this.depth,
				(height) => tip - height + 1 < this.safeDepth
			)
		);
	}
	/**
	 * Repairs one stored file as repairProofs() does, checking every proof
	 * in it whatever its depth, for a host that was offline during a reorg.
	 * Sends that delivered the file deliver it again.
	 */
	repairProof(locator: ProofLocator): Promise<ProofRepair[]> {
		return this.repair(new ReorgRepair(this.cfg.chain, this.depth), locator);
	}
	/**
	 * Chain waits run outside the wallet lock so sends are not held up. A
	 * file is written back only if no one replaced it in the meantime.
	 */
	private async repair(
		repair: ReorgRepair,
		locator?: ProofLocator
	): Promise<ProofRepair[]> {
		const out: ProofRepair[] = [];
		const only = locator && recordKey(locator);
		const assets = locator
			? [await this.asset(locator)].filter(
					(a): a is OwnedAssetRecord => a !== undefined
			  )
			: await queryAssets(this.stores.assets, { unspentOnly: true });
		for (const a of assets) {
			const id = recordKey(a);
			try {
				const get = (): Promise<Buffer | undefined> =>
					this.stores.proofs.getProofFile(
						a.assetId,
						a.scriptKey,
						a.anchorOutPoint
					);
				const bytes = await get();
				if (!bytes) continue;
				const f = decodeFile(bytes);
				if (!(await repair.file(f))) continue;
				await this.verifyFiles([f]);
				await this.locked(async () => {
					if ((await get())?.equals(bytes))
						await this.stores.proofs.putProofFile(
							a.assetId,
							a.scriptKey,
							encodeFile(f),
							a.anchorOutPoint
						);
				});
				out.push({ id });
			} catch (error) {
				out.push({ id, error });
			}
		}
		const parcels = only
			? await this.stores.parcels.listParcels()
			: await this.parcelsWhere({ unburiedOnly: true });
		for (const p of parcels) {
			if (
				(p.state !== SendState.TransferProofs &&
					p.state !== SendState.Complete) ||
				(only
					? !p.proofs?.some((f) => recordKey(f.locator) === only)
					: p.buried)
			)
				continue;
			try {
				if (
					await this.locked(
						() => this.repairParcel(p.id, repair),
						`send:${p.id}`
					)
				)
					out.push({ id: p.id, parcel: true });
			} catch (error) {
				out.push({ id: p.id, parcel: true, error });
			}
		}
		return out;
	}
	/** Runs under the parcel's send lock. */
	private async repairParcel(
		id: string,
		repair: ReorgRepair
	): Promise<boolean> {
		const p = await this.getParcel(id);
		const proven = p.block?.header;
		let changed = false;
		for (const f of p.proofs ?? []) {
			const get = (): Promise<Buffer | undefined> =>
				this.stores.proofs.getProofFile(
					f.locator.assetId,
					f.locator.scriptKey,
					f.locator.anchorOutPoint
				);
			const bytes = f.file
				? unhex(f.file)
				: (await get()) ?? fail(E.ProofNotFound, recordKey(f.locator));
			const file = decodeFile(bytes);
			const moved = await repair.file(file);
			// A dropped file is read back from the proof store, where the pass
			// over stored files may already have moved it off the send's block.
			if (
				!moved &&
				(f.file ||
					hex(encodeBlockHeader(fileLastProof(file).blockHeader)) === proven)
			)
				continue;
			await this.verifyFiles([file]);
			const repaired = encodeFile(file);
			await this.locked(async () => {
				if ((await get())?.equals(bytes))
					await this.stores.proofs.putProofFile(
						f.locator.assetId,
						f.locator.scriptKey,
						repaired,
						f.locator.anchorOutPoint
					);
			});
			f.file = hex(repaired);
			if (f.address) f.delivered = false;
			const last = fileLastProof(file);
			p.block = {
				header: hex(encodeBlockHeader(last.blockHeader)),
				height: last.blockHeight,
				merkleProof: hex(encodeTxMerkleProof(last.txMerkleProof))
			};
			changed = true;
		}
		// A parcel still at TransferProofs has a delivery that failed, so it
		// falls through and is delivered again on this pass.
		if (!changed && p.state !== SendState.TransferProofs) {
			if (p.block && !repair.watched(p.block.height)) {
				p.buried = true;
				compact(p, true);
				await this.save(p);
			}
			return false;
		}
		delete p.buried;
		// Stored before delivery, so a courier failure leaves the parcel for
		// resume() to deliver.
		await this.move(p, SendState.TransferProofs);
		await this.deliver(p);
		return true;
	}
	/**
	 * Drops the proof files of every completed send, as burial does, and the
	 * selection and funding data of sends stored before completion dropped
	 * it. Balances, resume() and the parcel's state, addresses, transaction,
	 * block and proof locators are unaffected. The reorg watcher reads a
	 * dropped file back from the proof store. Reads every parcel, so run it
	 * as maintenance rather than per send. Returns the ids it changed.
	 */
	async pruneCompleted(): Promise<string[]> {
		const out: string[] = [];
		for (const { id, state } of await this.stores.parcels.listParcels()) {
			if (state !== SendState.Complete) continue;
			await this.locked(async () => {
				const p = await this.getParcel(id);
				if (p.state !== SendState.Complete) return;
				const before = JSON.stringify(p);
				compact(p, true);
				if (JSON.stringify(p) === before) return;
				await this.save(p);
				out.push(id);
			}, `send:${id}`);
		}
		return out;
	}
	/**
	 * The encoded proof file of an asset held at `scriptKey`. Without
	 * `anchorOutPoint` it is the file of the one unspent record, and
	 * AmbiguousProof is thrown when several records could be meant.
	 */
	async exportProof(
		assetIdBytes: Buffer,
		scriptKey: Buffer,
		anchorOutPoint?: string
	): Promise<Buffer> {
		const key = `${hex(assetIdBytes)}:${hex(scriptKey)}`;
		const op =
			anchorOutPoint ??
			(await this.soleAnchor(hex(assetIdBytes), hex(scriptKey)));
		return (
			(await this.stores.proofs.getProofFile(
				hex(assetIdBytes),
				hex(scriptKey),
				op
			)) ?? fail(E.ProofNotFound, `${key}:${op}`)
		);
	}
	private async soleAnchor(
		assetIdHex: string,
		scriptKey: string
	): Promise<string> {
		const key = `${assetIdHex}:${scriptKey}`;
		const ops = await exportAnchors(this.stores.assets, assetIdHex, scriptKey);
		if (ops.length > 1) fail(E.AmbiguousProof, key);
		return ops[0] ?? fail(E.ProofNotFound, key);
	}
	/**
	 * An encoded ownership proof, as tapd's ProveAssetOwnership: the asset's
	 * last proof with a challenge witness signed by its script key, for
	 * verifyOwnership. Nothing is broadcast and no state changes.
	 */
	async proveOwnership(req: OwnershipProofRequest): Promise<Buffer> {
		checkOwnershipChallenge(req.challenge);
		const locator = {
			assetId: hex(req.assetId),
			scriptKey: hex(req.scriptKey),
			anchorOutPoint:
				req.anchorOutPoint ??
				(await this.soleAnchor(hex(req.assetId), hex(req.scriptKey)))
		};
		const a =
			(await this.asset(locator)) ?? fail(E.ProofNotFound, recordKey(locator));
		if (a.spent || a.spentExternally) fail(E.AnchorSpent, recordKey(a));
		if (
			a.watchOnly ||
			!a.scriptKeyDescriptor ||
			!(await this.cfg.keyRing.isLocalKey(keyFromRecord(a.scriptKeyDescriptor)))
		)
			fail(E.NotOwned, recordKey(a));
		const proof = fileLastProof(await this.proofFile(a));
		const pkt = ownershipProofPacket(
			proof.asset,
			req.challenge,
			this.hrp,
			this.derivation(a)
		);
		await signVirtualTransaction(pkt, this.cfg.signer);
		const signed = pkt.outputs[0].asset ?? fail(E.InvalidState);
		return encodeProof({
			...proof,
			challengeWitness: signed.prevWitnesses[0].txWitness
		});
	}
	importProof(
		bytes: Buffer,
		ownership?: Ownership,
		groupProofs: readonly Buffer[] = []
	): Promise<OwnedAssetRecord> {
		return this.locked(() => this.importChecked(bytes, ownership, groupProofs));
	}
	/** Verifies before writing anything. Unknown ownership imports as watch-only. */
	private async importChecked(
		bytes: Buffer,
		ownership?: Ownership,
		groupProofs: readonly Buffer[] = [],
		signal?: AbortSignalLike
	): Promise<OwnedAssetRecord> {
		const file = decodeFile(bytes);
		await abortable(
			this.verifyFiles([file], groupProofs.map(decodeFile)),
			signal
		);
		const p = fileLastProof(file);
		const locator = locatorOf(p);
		if (ownership) {
			if (
				!(await this.cfg.keyRing.isLocalKey(ownership.scriptKey)) ||
				!(await this.cfg.keyRing.isLocalKey(ownership.anchorKey)) ||
				!(
					ownership.scriptKeyTweak
						? taprootOutputKey(
								ownership.scriptKey.pubKey,
								ownership.scriptKeyTweak
						  )
						: bip86ScriptKey(ownership.scriptKey.pubKey)
				)
					.subarray(1)
					.equals(p.asset.scriptKey.subarray(1)) ||
				!ownership.anchorKey.pubKey
					.subarray(1)
					.equals(p.inclusionProof.internalKey.subarray(1))
			)
				fail(E.NotOwned);
		}
		const unspent = await this.anchorUnspent(p, signal);
		const prior = await this.asset(locator);
		const record: OwnedAssetRecord = {
			...prior,
			...locator,
			name: p.asset.genesis.tag,
			type: p.asset.genesis.type,
			amount: p.asset.amount.toString(),
			asset: hex(encodeAsset(p.asset)),
			watchOnly: ownership ? false : prior?.watchOnly ?? true,
			spent:
				!unspent || prior?.spent || isBurn(p.asset) || isUnSpendable(p.asset),
			...(ownership
				? {
						scriptKeyDescriptor: keyRecord(ownership.scriptKey),
						anchorKeyDescriptor: keyRecord(ownership.anchorKey),
						...(ownership.scriptKeyTweak
							? { scriptKeyTweak: hex(ownership.scriptKeyTweak) }
							: {})
				  }
				: {})
		};
		await this.stores.proofs.putProofFile(
			locator.assetId,
			locator.scriptKey,
			bytes,
			locator.anchorOutPoint
		);
		await this.stores.assets.putAsset({ ...prior, ...record });
		if (ownership && !record.spent)
			await this.cfg.wallet.protectAnchor?.(record.anchorOutPoint);
		return record;
	}
	/** Starts a new receipt for a reusable V2 address after its previous receipt completed. */
	async receiveNext(
		address: TapAddress,
		options: WaitOptions = {}
	): Promise<ReceiveRecord> {
		if (address.version !== AddressVersion.V2)
			return fail(E.InvalidRequest, 'only V2 addresses can be reused');
		const id = encodeAddress(address);
		await abortable(
			this.locked(async () => {
				throwIfAborted(options.signal);
				const r =
					(await this.stores.receives.getReceive(id)) ??
					fail(E.AddressNotFound);
				if (r.state !== ReceiveState.Complete) return;
				r.previousLocators = [
					...(r.previousLocators ?? []),
					...(r.proofs ?? []).map((f) => f.locator)
				];
				r.locator = undefined;
				r.file = undefined;
				r.proofs = undefined;
				await this.moveReceive(r, ReceiveState.Registered);
			}, `receive:${id}`),
			options.signal
		);
		return this.receive(address, ReceiveState.Complete, options);
	}
	/**
	 * Advances one registered address through chain detection, verification
	 * and import. Aborting `signal` rejects with ERR_ABORTED and leaves the
	 * receive where its last completed stage stored it.
	 */
	receive(
		address: TapAddress,
		target: ReceiveState = ReceiveState.Complete,
		options: WaitOptions = {}
	): Promise<ReceiveRecord> {
		const id = encodeAddress(address);
		// As in advance(), so a call queued behind the lock can be aborted.
		return abortable(
			this.locked(async () => {
				throwIfAborted(options.signal);
				const r =
					(await this.stores.receives.getReceive(id)) ??
					fail(E.AddressNotFound);
				const courier = this.courier(address.proofCourierAddr);
				while (r.state < target) {
					const from = r.state;
					try {
						throwIfAborted(options.signal);
						await this.receiveStage(address, r, courier, options.signal);
					} catch (error) {
						// A Registered receive that fails has usually found nothing yet.
						if (!isAbortError(error) && from !== ReceiveState.Registered)
							this.emit({ flow: 'receive', id, from, to: r.state, error });
						throw error;
					}
				}
				return r;
			}, `receive:${id}`),
			options.signal
		);
	}
	/**
	 * Watches every address short of Complete until `signal` aborts: the
	 * chain for V0 and V1 addresses, the mailbox for V2. Each address is
	 * advanced by receive(), so arrivals are reported through `onEvent` as
	 * receive events, ending at Complete. Addresses created during the watch
	 * are picked up at the next interval. A reusable V2 address that
	 * completed is watched again once receiveNext() is called for it.
	 */
	async watchReceives(options: WatchOptions): Promise<void> {
		const { signal } = options;
		const interval = options.intervalMs ?? 30_000;
		const running = new Map<string, Promise<void>>();
		const watch = async (r: ReceiveRecord): Promise<void> => {
			const address = decodeAddress(r.address);
			while (!signal.aborted) {
				try {
					await this.receive(address, ReceiveState.Complete, { signal });
					return;
				} catch (error) {
					if (isAbortError(error)) return;
					const stored = await this.stores.receives
						.getReceive(r.id)
						.catch(() => undefined);
					// Past Registered, the payment arrived and a later stage failed.
					if ((stored?.state ?? r.state) > ReceiveState.Registered)
						this.log.warn(`receive ${r.id} failed, retrying`, error);
					else this.log.debug(`receive ${r.id} has nothing yet`, error);
				}
				await sleep(interval, signal).catch(() => undefined);
			}
		};
		while (!signal.aborted) {
			try {
				for (const r of await this.stores.receives.listReceives())
					if (r.state < ReceiveState.Complete && !running.has(r.id))
						running.set(
							r.id,
							watch(r).finally(() => running.delete(r.id))
						);
			} catch (error) {
				this.log.warn('receive watcher could not list receives', error);
			}
			await sleep(interval, signal).catch(() => undefined);
		}
		await Promise.all(running.values());
	}
	/** Runs one stage of receive(), under the receive lock. */
	private async receiveStage(
		address: TapAddress,
		r: ReceiveRecord,
		courier: FlowCourier,
		signal?: AbortSignalLike
	): Promise<void> {
		if (r.state === ReceiveState.Registered) {
			if (address.version === AddressVersion.V2) {
				if (!courier.receiveAddress && !courier.receiveAddressProofs)
					fail(E.CourierRequired, 'V2 mailbox receiver');
				const results = await abortable(
					courier.receiveAddressProofs
						? courier.receiveAddressProofs(address, r.previousLocators, signal)
						: courier.receiveAddress!(address, signal).then((f) => [f]),
					signal
				);
				if (!results.length) fail(E.ProofNotFound);
				r.proofs = results.map((f) => ({ ...f, file: hex(f.file) }));
				r.locator = results[0].locator;
				r.file = hex(results[0].file);
			} else {
				const found = await abortable(
					this.cfg.chain.waitForOutput(
						addressPkScript(address, decodeGenesis(unhex(r.genesis))),
						signal
					),
					signal
				);
				r.locator = {
					assetId: hex(address.assetId),
					scriptKey: hex(address.scriptKey),
					anchorOutPoint: formatOutPoint({
						hash: txid(found.tx),
						index: found.outputIndex
					}),
					...(address.groupKey ? { groupKey: hex(address.groupKey) } : {})
				};
			}
			await this.moveReceive(r, ReceiveState.Located);
		} else if (r.state === ReceiveState.Located) {
			const files = r.proofs ?? [
				{
					locator: r.locator!,
					file:
						r.file ??
						hex(
							await abortable(courier.receiveProof(r.locator!, signal), signal)
						)
				}
			];
			// Imported only once buried, and moved to the current block if
			// the one the sender proved against was reorged out since.
			const repair = new ReorgRepair(
				this.cfg.chain,
				this.depth,
				undefined,
				signal
			);
			for (const f of files) {
				const file = decodeFile(unhex(f.file));
				await repair.block(fileLastProof(file).anchorTx);
				if (await repair.file(file)) f.file = hex(encodeFile(file));
			}
			const fetchGroup = courier.receiveGroupProof
				? (key: string): Promise<Buffer> =>
						abortable(courier.receiveGroupProof!(key, signal), signal)
				: this.cfg.groupProofResolver;
			const groups = await abortable(
				this.verifyFiles(
					files.map((f) => decodeFile(unhex(f.file))),
					[],
					fetchGroup &&
						(async (key): Promise<Buffer> => {
							const g = decodeFile(await fetchGroup(key));
							await repair.file(g);
							return encodeFile(g);
						})
				),
				signal
			);
			r.groupProofs = groups.map((f) => hex(encodeFile(f)));
			const seen = new Set((r.previousLocators ?? []).map(recordKey));
			let amount = 0n;
			for (const f of files) {
				const key = recordKey(f.locator);
				if (seen.has(key)) fail(E.InvalidProof, 'duplicate receive proof');
				seen.add(key);
				const file = decodeFile(unhex(f.file));
				const proof = fileLastProof(file);
				const script =
					address.version === AddressVersion.V2
						? deriveUniqueScriptKey(address.scriptKey, assetId(proof.asset))
						: address.scriptKey;
				if (
					recordKey(locatorOf(proof)) !== recordKey(f.locator) ||
					!proof.asset.scriptKey.subarray(1).equals(script.subarray(1)) ||
					(!address.assetId.equals(Buffer.alloc(32)) &&
						!assetId(proof.asset).equals(address.assetId)) ||
					(address.groupKey &&
						!proof.asset.groupKey?.groupPubKey.equals(address.groupKey)) ||
					!proof.inclusionProof.internalKey
						.subarray(1)
						.equals(address.internalKey.subarray(1))
				)
					fail(E.InvalidProof, 'proof does not match receive address');
				amount += proof.asset.amount;
			}
			if (amount <= 0n || (address.amount !== 0n && amount !== address.amount))
				fail(E.InvalidProof, 'received amount differs from address');
			r.proofs = files;
			r.file = files[0].file;
			await this.moveReceive(r, ReceiveState.Verified);
		} else if (r.state === ReceiveState.Verified) {
			// The block may have been reorged out since verification, or
			// verified under a smaller depth.
			const repair = new ReorgRepair(
				this.cfg.chain,
				this.depth,
				undefined,
				signal
			);
			for (const f of r.proofs!) {
				const file = decodeFile(unhex(f.file));
				await repair.block(fileLastProof(file).anchorTx);
				if (await repair.file(file)) f.file = hex(encodeFile(file));
			}
			for (const [i, g] of (r.groupProofs ?? []).entries()) {
				const file = decodeFile(unhex(g));
				if (await repair.file(file)) r.groupProofs![i] = hex(encodeFile(file));
			}
			r.file = r.proofs![0].file;
			for (const f of r.proofs!)
				await this.locked(() =>
					this.importChecked(
						unhex(f.file),
						{
							scriptKey: keyFromRecord(r.scriptKey),
							anchorKey: keyFromRecord(r.anchorKey),
							...(address.version === AddressVersion.V2
								? {
										scriptKeyTweak: uniqueScriptKeyTweak(
											unhex(f.locator.assetId)
										)
								  }
								: {})
						},
						(r.groupProofs ?? []).map(unhex),
						signal
					)
				);
			if (address.version === AddressVersion.V2) {
				await abortable(
					Promise.resolve(
						courier.acknowledgeAddress?.(
							address,
							r.proofs!.map((f) => ({ ...f, file: unhex(f.file) })),
							signal
						)
					),
					signal
				);
			}
			await this.moveReceive(r, ReceiveState.Complete);
		}
	}
	async listAssets(): Promise<OwnedAssetRecord[]> {
		return this.stores.assets.listAssets();
	}
	async listBalances(): Promise<AssetBalance[]> {
		const by = new Map<string, AssetBalance>();
		for (const a of await queryAssets(this.stores.assets, {
			unspentOnly: true
		})) {
			if (
				a.spent ||
				a.spentExternally ||
				a.watchOnly ||
				isPrunable(decodeAsset(unhex(a.asset)))
			)
				continue;
			const b = by.get(a.assetId) ?? {
				assetId: a.assetId,
				name: a.name,
				type: a.type,
				...(a.groupKey ? { groupKey: a.groupKey } : {}),
				balance: 0n
			};
			b.balance += BigInt(a.amount);
			by.set(a.assetId, b);
		}
		return [...by.values()];
	}
}
