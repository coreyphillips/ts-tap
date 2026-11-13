import {
	deriveUniqueScriptKey,
	uniqueScriptKeyTweak
} from '../courier/fragment';
import { CourierErrorCode } from '../courier/errors';
import { CourierHttpError } from '../courier/http';
import { taprootOutputKey } from '../proof/taproot';
import { isTapError, TapError } from '../errors';
import { AssetErrorCode } from '../asset/errors';
import { CommitmentErrorCode } from '../commitment/errors';
import { KeyErrorCode } from '../crypto/keys';
import { EncodingErrorCode } from '../encoding/errors';
import { MssmtErrorCode } from '../mssmt/errors';
import { ProofErrorCode } from '../proof/errors';
import { TapscriptErrorCode } from '../tapscript/errors';
import { ScriptErrorCode } from '../tapscript/script-errors';
import { VmErrorCode } from '../vm/errors';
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
import {
	decodeTxMerkleProof,
	encodeTxMerkleProof,
	newTxMerkleProof
} from '../proof/merkle';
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
import { bip86ScriptKey, keyFromRecord, keyRecord } from '../tapgarden/genesis';
import {
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetStore,
	type OwnedAssetRecord
} from '../tapgarden/interface';
import type { AssetBalance } from '../tapgarden/minter';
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
import {
	ReceiveState,
	SendState,
	type BurnRequest,
	type CreateAddressRequest,
	type FlowCourier,
	type FreighterConfig,
	type Ownership,
	type OwnershipProofRequest,
	type ParcelOutcome,
	type ProofLocator,
	type ReceiveOutcome,
	type ReceiveRecord,
	type SendParcel,
	type SendRequest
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
const locatorOf = (p: Proof): ProofLocator => ({
	assetId: hex(assetId(p.asset)),
	scriptKey: hex(p.asset.scriptKey),
	anchorOutPoint: formatOutPoint(proofOutPoint(p)),
	...(p.asset.groupKey ? { groupKey: hex(p.asset.groupKey.groupPubKey) } : {})
});

/**
 * Codes raised by the library's codecs and proof verifier: a verdict on the
 * proof itself. A chain, store or courier failure carries some other code,
 * or none, and may clear on retry, so it must not reject a candidate.
 */
const verdictCodes = new Set<string>([
	...[
		AssetErrorCode,
		CommitmentErrorCode,
		EncodingErrorCode,
		KeyErrorCode,
		MssmtErrorCode,
		ProofErrorCode,
		ScriptErrorCode,
		TapscriptErrorCode,
		VmErrorCode
	].flatMap((codes) => Object.values(codes) as string[]),
	E.InvalidProof
]);
const isVerdict = (error: unknown): boolean =>
	error instanceof TapError && verdictCodes.has(error.code);
const isMissingProof = (error: unknown): boolean =>
	isTapError(error, CourierErrorCode.ProofNotFound) ||
	(error instanceof CourierHttpError && error.status === 404);

type ReceivedFile = NonNullable<ReceiveRecord['proofs']>[number];

type ReservingAssetStore = AssetStore &
	Required<Pick<AssetStore, 'reserveAssets' | 'releaseAssets'>>;

const storeLocks = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * Resumable on-chain sends and receives. Run one active Freighter per set of
 * stores. Production stores must durably persist a write before resolving.
 */
export class Freighter {
	constructor(private readonly cfg: FreighterConfig) {}
	private locked<T>(fn: () => Promise<T>, scope = 'wallet'): Promise<T> {
		let locks = storeLocks.get(this.cfg.stores.parcels);
		if (!locks) {
			locks = new Map();
			storeLocks.set(this.cfg.stores.parcels, locks);
		}
		const run = (locks.get(scope) ?? Promise.resolve()).then(fn);
		const tail = run.catch(() => undefined);
		locks.set(scope, tail);
		void tail.then(() => {
			if (locks!.get(scope) === tail) locks!.delete(scope);
		});
		return run;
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
					!(await this.stores.assets.listAssets()).some(
						(a) => a.groupKey === hex(key)
					)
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
				throw error;
			}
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
				await this.abandon(id, false);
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
	waitForConfirmation(id: string): Promise<SendParcel> {
		return this.advance(id, SendState.Complete);
	}
	/**
	 * Advances every parcel that is neither complete nor cancelled, all at
	 * once, so no parcel waits on another's confirmation. Returns one outcome
	 * per parcel in store order. A parcel that fails carries its error and
	 * stored state there, and does not stop the others.
	 */
	async resume(): Promise<ParcelOutcome[]> {
		const live = (await this.stores.parcels.listParcels()).filter(
			(p) => p.state < SendState.Complete
		);
		const out = await Promise.all(
			live.map(async (p): Promise<ParcelOutcome | undefined> => {
				try {
					const parcel = await this.advance(p.id);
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
	async resumeReceives(): Promise<ReceiveOutcome[]> {
		const started = (await this.stores.receives.listReceives()).filter(
			(r) =>
				r.state > ReceiveState.Registered && r.state < ReceiveState.Complete
		);
		return Promise.all(
			started.map(async (r): Promise<ReceiveOutcome> => {
				try {
					const receive = await this.receive(decodeAddress(r.address));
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
		target: SendState = SendState.Complete
	): Promise<SendParcel> {
		return this.locked(() => this.step(id, target), `send:${id}`);
	}
	/** Runs under the parcel's send lock. */
	private async step(id: string, target: SendState): Promise<SendParcel> {
		const p = await this.getParcel(id);
		if (p.state === SendState.Cancelled) fail(E.ParcelCancelled, id);
		let sent = false;
		while (p.state < target) {
			switch (p.state) {
				case SendState.StartHandleAddrParcel:
					p.state = SendState.VirtualCommitmentSelect;
					await this.save(p);
					break;
				case SendState.VirtualCommitmentSelect:
					await this.locked(() => this.select(p));
					break;
				case SendState.VirtualSign:
					await this.signVirtual(p);
					break;
				case SendState.AnchorSign:
					await this.signAnchor(p);
					break;
				case SendState.VerifyPreBroadcast:
					this.checkAnchor(p);
					// Once broadcast, a proof that cannot be built strands the
					// spent inputs with no output proven, so build them all now.
					await this.outputProofs(p);
					p.state = SendState.StorePreBroadcast;
					await this.save(p);
					break;
				case SendState.StorePreBroadcast:
					await this.stores.anchors.putAnchor({
						id: p.id,
						signedTx: p.signedTx ?? fail(E.InvalidState),
						confirmed: false
					});
					p.state = SendState.Broadcast;
					await this.save(p);
					break;
				case SendState.Broadcast:
					await this.broadcast(p);
					sent = true;
					p.state = SendState.WaitTxConf;
					await this.save(p);
					break;
				case SendState.WaitTxConf:
					// The transaction may have left the mempool since a
					// previous call sent it, and nothing else sends it again.
					if (!sent) await this.broadcast(p);
					await this.confirm(p);
					break;
				case SendState.StorePostAnchorTxConf:
					await this.locked(() => this.storeProofs(p));
					break;
				case SendState.TransferProofs:
					await this.deliver(p);
					break;
				default:
					fail(E.InvalidState, `${p.state}`);
			}
		}
		return p;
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
			p.state = SendState.Cancelled;
			await this.save(p);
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
	private async proofFile(a: OwnedAssetRecord): Promise<File> {
		const bytes = await this.stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			a.anchorOutPoint
		);
		if (!bytes) return fail(E.ProofNotFound, recordKey(a));
		const f = decodeFile(bytes);
		await this.verifyFiles([f]);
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
			(await this.stores.parcels.listParcels())
				.filter((x) => x.id !== except && x.state < SendState.Complete)
				.flatMap((x) => (x.inputs ?? []).map((a) => a.anchorOutPoint))
		);
	}
	private anchorUnspent(proof: Proof): Promise<boolean> {
		const outPoint = proofOutPoint(proof);
		return this.cfg.chain.isAnchorUnspent(
			outPoint,
			proof.anchorTx.txOut[outPoint.index].pkScript
		);
	}
	/**
	 * Sets or clears spentExternally on the anchor's unspent records, in the
	 * store and in `all`, whose records a send later writes back. Returns the
	 * records it changed. Callers must hold the wallet lock and have checked
	 * the anchor is not held.
	 */
	private async markSpentExternally(
		anchorOutPoint: string,
		all: OwnedAssetRecord[],
		spent: boolean
	): Promise<OwnedAssetRecord[]> {
		const changed: OwnedAssetRecord[] = [];
		for (const [i, a] of all.entries()) {
			if (
				a.anchorOutPoint !== anchorOutPoint ||
				a.spent ||
				!!a.spentExternally === spent
			)
				continue;
			all[i] = { ...a, spentExternally: spent || undefined };
			await this.stores.assets.putAsset(all[i]);
			changed.push(all[i]);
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
			const all = await this.stores.assets.listAssets();
			const skip = await this.heldAnchors();
			const changed: OwnedAssetRecord[] = [];
			for (const a of all) {
				if (a.spent || a.watchOnly || skip.has(a.anchorOutPoint)) continue;
				skip.add(a.anchorOutPoint);
				const unspent = await this.anchorUnspent(
					fileLastProof(await this.proofFile(a))
				);
				changed.push(
					...(await this.markSpentExternally(a.anchorOutPoint, all, !unspent))
				);
			}
			return changed;
		});
	}
	private async select(p: SendParcel): Promise<void> {
		const all = await this.stores.assets.listAssets();
		const reserved = await this.heldAnchors(p.id);
		const eligible = all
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
		// Each candidate's anchor is checked before it counts, so one spent
		// outside this wallet is skipped and marked instead of failing the send.
		const live = new Map<string, boolean>();
		const proofs = new Map<string, Proof>();
		const usable = async (a: OwnedAssetRecord): Promise<boolean> => {
			const op = a.anchorOutPoint;
			if (live.get(op) === false) return false;
			const proof = fileLastProof(await this.proofFile(a));
			if (!live.has(op)) {
				const unspent = await this.anchorUnspent(proof);
				live.set(op, unspent);
				await this.markSpentExternally(op, all, !unspent);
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
		const anchored = all.filter((a) => anchorIds.has(a.anchorOutPoint));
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
				const proof = fileLastProof(await this.proofFile(a));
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
		p.state = SendState.VirtualSign;
		await this.save(p);
	}
	private packets(p: SendParcel): VPacket[] {
		return (p.packets ?? fail(E.InvalidState)).map((x) =>
			decodePacket(unhex(x))
		);
	}
	private async reserve(p: SendParcel): Promise<void> {
		const checked = new Set<string>();
		for (const packet of this.packets(p))
			for (const input of packet.inputs) {
				const key = formatOutPoint(input.prevId.outPoint);
				if (checked.has(key)) continue;
				if (
					!(await this.cfg.chain.isAnchorUnspent(
						input.prevId.outPoint,
						input.anchor.pkScript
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
	private async signVirtual(p: SendParcel): Promise<void> {
		// This persisted stage has no authoritative funded PSBT. Reclaim any
		// fee reservation left by a failed attempt before funding again.
		await this.cfg.wallet.releaseFunding?.(`send:${p.id}`);
		await this.reserve(p);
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
		p.packets = packets.map((pkt) => hex(encodePacket(pkt)));
		p.template = serialize(funded.template);
		p.psbt = funded.psbt;
		p.state = SendState.AnchorSign;
		await this.save(p);
	}
	private async signAnchor(p: SendParcel): Promise<void> {
		if (!p.signedTx)
			p.signedTx = hex(
				encodeTx(
					await this.cfg.wallet.signTransfer(p.psbt ?? fail(E.InvalidState))
				)
			);
		p.state = SendState.VerifyPreBroadcast;
		await this.save(p);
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
		const receiveKeys = (await this.stores.receives.listReceives()).map((r) =>
			unhex(r.anchorKey.pubKey).subarray(1)
		);
		const owned = new Set<string>();
		for (const pkt of this.packets(p))
			for (const o of pkt.outputs) {
				const key = o.anchorOutputInternalKey?.subarray(1);
				if (
					o.anchorOutputBip32Derivation.length > 0 ||
					(key && receiveKeys.some((k) => k.equals(key)))
				)
					owned.add(
						formatOutPoint({ hash: txid(tx), index: o.anchorOutputIndex })
					);
			}
		for (const op of owned) await this.cfg.wallet.protectAnchor(op);
	}
	private async confirm(p: SendParcel): Promise<void> {
		const block = await this.cfg.chain.waitForConfirmation(
			decodeTx(unhex(p.signedTx ?? fail(E.InvalidState)))
		);
		const merkle =
			block.txMerkleProof ??
			(block.transactions && block.txIndex !== undefined
				? newTxMerkleProof(block.transactions, block.txIndex)
				: fail(E.InvalidAnchor, 'missing transaction merkle proof'));
		p.block = {
			header: hex(encodeBlockHeader(block.header)),
			height: block.height,
			merkleProof: hex(encodeTxMerkleProof(merkle))
		};
		// Released only now: a fee input spent elsewhere before confirmation
		// would make the stored transaction a double spend.
		await this.cfg.wallet.releaseFunding?.(`send:${p.id}`);
		p.state = SendState.StorePostAnchorTxConf;
		await this.save(p);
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
	private async storeProofs(p: SendParcel): Promise<void> {
		let stored = p.block ?? fail(E.InvalidState);
		try {
			await this.cfg.chain.verifyHeader(
				decodeBlockHeader(unhex(stored.header)),
				stored.height
			);
		} catch {
			await this.confirm(p);
			stored = p.block!;
		}
		// p.inputs is a snapshot from selection. Writing it back would undo
		// anything stored on those records since, such as a later import.
		const current = new Map(
			(await this.stores.assets.listAssets()).map((a) => [recordKey(a), a])
		);
		const inputs = (p.inputs ?? []).map((a) => current.get(recordKey(a)) ?? a);
		const records: OwnedAssetRecord[] = [];
		const proofs: NonNullable<SendParcel['proofs']> = [];
		const receives = await this.stores.receives.listReceives();
		const built = await this.outputProofs(p, {
			header: decodeBlockHeader(unhex(stored.header)),
			height: stored.height,
			txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
		});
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
			const received = receives.find((r) => {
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
				unhex(f.file),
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
		await this.stores.anchors.putAnchor({
			id: p.id,
			signedTx: p.signedTx!,
			confirmed: true
		});
		p.proofs = proofs;
		p.state = SendState.TransferProofs;
		await this.save(p);
	}
	private async deliver(p: SendParcel): Promise<void> {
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
				await courier.deliverProofs(
					files.map((f) => ({ locator: f.locator, file: unhex(f.file) })),
					address
				);
			else
				for (const f of files)
					await courier.deliverProof(f.locator, unhex(f.file), address);
			for (const f of files) f.delivered = true;
			await this.save(p);
		}
		p.state = SendState.Complete;
		await this.save(p);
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
			(await this.stores.assets.listAssets()).find(
				(r) => recordKey(r) === recordKey(locator)
			) ?? fail(E.ProofNotFound, recordKey(locator));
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
		groupProofs: readonly Buffer[] = []
	): Promise<OwnedAssetRecord> {
		const file = decodeFile(bytes);
		await this.verifyFiles([file], groupProofs.map(decodeFile));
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
		const unspent = await this.anchorUnspent(p);
		const prior = (await this.stores.assets.listAssets()).find(
			(a) => recordKey(a) === recordKey(locator)
		);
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
	/** Starts a further receipt for an address after its previous receipt completed. */
	async receiveNext(address: TapAddress): Promise<ReceiveRecord> {
		const id = encodeAddress(address);
		await this.locked(async () => {
			const r =
				(await this.stores.receives.getReceive(id)) ?? fail(E.AddressNotFound);
			if (r.state !== ReceiveState.Complete) return;
			r.previousLocators = [
				...(r.previousLocators ?? []),
				...(r.proofs ?? []).map((f) => f.locator)
			];
			r.locator = undefined;
			r.file = undefined;
			r.proofs = undefined;
			r.state = ReceiveState.Registered;
			await this.stores.receives.putReceive(r);
		}, `receive:${id}`);
		return this.receive(address);
	}
	/** Locators a further receipt of `r` must not use again. */
	private static settled(r: ReceiveRecord): ProofLocator[] {
		return [...(r.previousLocators ?? []), ...(r.rejectedLocators ?? [])];
	}
	/**
	 * Fetches the mailbox candidates not already received or rejected. A
	 * courier may ignore the exclusions or repeat itself, so they are also
	 * filtered here.
	 */
	private async fetchMailbox(
		r: ReceiveRecord,
		address: TapAddress,
		courier: FlowCourier,
		rejection: unknown
	): Promise<void> {
		if (!courier.receiveAddress && !courier.receiveAddressProofs)
			fail(E.CourierRequired, 'V2 mailbox receiver');
		const settled = Freighter.settled(r);
		const results = courier.receiveAddressProofs
			? await courier.receiveAddressProofs(address, settled)
			: [await courier.receiveAddress!(address)];
		const done = new Set(settled.map(recordKey));
		const seen = new Set<string>();
		const fresh = results.filter((f) => {
			const key = recordKey(f.locator);
			const copy = `${key}:${hex(f.file)}`;
			if (done.has(key) || seen.has(copy)) return false;
			seen.add(copy);
			return true;
		});
		if (!fresh.length) {
			if (rejection) throw rejection;
			fail(E.ProofNotFound, 'no new proof at the courier');
		}
		r.proofs = fresh.map((f) => ({ ...f, file: hex(f.file) }));
		r.locator = fresh[0].locator;
		r.file = r.proofs[0].file;
		await this.stores.mailboxes.putMailbox({
			id: r.id,
			data: JSON.stringify(r.proofs)
		});
	}
	/**
	 * Locates a V0 or V1 receipt on the earliest confirmed output paying the
	 * address script that has not been received, rejected or found unproven.
	 * When the chain has none, an unproven output not yet tried in this call
	 * is looked at again, since its proof may have arrived late.
	 */
	private async locateOutput(
		r: ReceiveRecord,
		address: TapAddress,
		tried: ReadonlySet<string>
	): Promise<void> {
		const exclude = [
			...Freighter.settled(r).map((l) => l.anchorOutPoint),
			...(r.unprovenOutPoints ?? [])
		];
		let anchorOutPoint: string;
		try {
			const found = await this.cfg.chain.waitForOutput(
				addressPkScript(address, decodeGenesis(unhex(r.genesis))),
				exclude
			);
			anchorOutPoint = formatOutPoint({
				hash: txid(found.tx),
				index: found.outputIndex
			});
			if (exclude.includes(anchorOutPoint))
				fail(E.ProofNotFound, 'chain returned an excluded output');
		} catch (error) {
			const retry = r.unprovenOutPoints?.find((op) => !tried.has(op));
			if (!retry) throw error;
			anchorOutPoint = retry;
		}
		r.unprovenOutPoints = r.unprovenOutPoints?.filter(
			(op) => op !== anchorOutPoint
		);
		r.locator = {
			assetId: hex(address.assetId),
			scriptKey: hex(address.scriptKey),
			anchorOutPoint,
			...(address.groupKey ? { groupKey: hex(address.groupKey) } : {})
		};
	}
	/** Verifies one candidate on its own and checks it pays this address. */
	private async checkCandidate(
		address: TapAddress,
		f: ReceivedFile,
		supporting: File[],
		courier: FlowCourier
	): Promise<{ file: File; amount: bigint; groups: File[] }> {
		const file = decodeFile(unhex(f.file));
		const groups = await this.verifyFiles(
			[file],
			supporting,
			courier.receiveGroupProof?.bind(courier)
		);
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
		return { file, amount: proof.asset.amount, groups };
	}
	/**
	 * Picks one receipt from the stored candidates: the verified candidates at
	 * the first anchor outpoint whose amount fits the address. Each outpoint
	 * is a separate transfer, so amounts are never summed across outpoints.
	 * Valid candidates at later outpoints are left for receiveNext. An
	 * outpoint with a locator whose candidates all failed for a chain, store
	 * or courier error is passed over without rejecting anything. Returns the
	 * receipt, the locators to reject and the last such error.
	 */
	private async chooseReceipt(
		r: ReceiveRecord,
		address: TapAddress,
		candidates: ReceivedFile[],
		courier: FlowCourier
	): Promise<{
		receipt?: { f: ReceivedFile; groups: File[] }[];
		rejected: ProofLocator[];
		rejection?: unknown;
		unresolved?: unknown;
	}> {
		// A key is skipped once accepted, not once rejected: a bad file must not
		// hide a good one for the same locator later in the batch.
		const seen = new Set(Freighter.settled(r).map(recordKey));
		// A reissue may come before the proof that reveals its group, so every
		// group reveal in the batch is verified on its own and offered to all
		// candidates. A reveal that fails is left to its own candidate's check.
		const reveals: File[] = [];
		for (const f of candidates)
			try {
				reveals.push(
					...(await this.verifyFiles([], [decodeFile(unhex(f.file))]))
				);
			} catch {
				/* judged with its own candidate */
			}
		const byAnchor = new Map<string, ReceivedFile[]>();
		for (const f of candidates) {
			const op = f.locator.anchorOutPoint;
			byAnchor.set(op, [...(byAnchor.get(op) ?? []), f]);
		}
		const rejected: ProofLocator[] = [];
		let rejection: unknown;
		let unresolved: unknown;
		for (const files of byAnchor.values()) {
			const receipt: { f: ReceivedFile; groups: File[] }[] = [];
			let amount = 0n;
			// Locators whose candidates so far failed for a non-verdict error. A
			// valid candidate for the same locator later in the batch settles it.
			const pending = new Map<string, unknown>();
			for (const f of files) {
				const key = recordKey(f.locator);
				if (seen.has(key)) continue;
				try {
					const checked = await this.checkCandidate(
						address,
						f,
						reveals,
						courier
					);
					seen.add(key);
					pending.delete(key);
					receipt.push({ f, groups: checked.groups });
					amount += checked.amount;
				} catch (error) {
					if (!isVerdict(error)) {
						pending.set(key, error);
						continue;
					}
					if (!rejected.some((l) => recordKey(l) === key))
						rejected.push(f.locator);
					rejection = error;
				}
			}
			if (pending.size) {
				unresolved = [...pending.values()].pop();
				continue;
			}
			if (!receipt.length) continue;
			if (
				amount <= 0n ||
				(address.amount !== 0n && amount !== address.amount)
			) {
				rejected.push(...receipt.map(({ f }) => f.locator));
				rejection = new TapError(
					E.InvalidProof,
					'received amount differs from address'
				);
				continue;
			}
			return { receipt, rejected, rejection };
		}
		return { rejected, rejection, unresolved };
	}
	/** Advances one registered address through chain detection, verification and import. */
	receive(
		address: TapAddress,
		target: ReceiveState = ReceiveState.Complete
	): Promise<ReceiveRecord> {
		const id = encodeAddress(address);
		return this.locked(async () => {
			const r =
				(await this.stores.receives.getReceive(id)) ?? fail(E.AddressNotFound);
			const courier = this.courier(address.proofCourierAddr);
			// Outputs found unproven during this call, and the latest reason a
			// candidate was dropped. Every return to Registered adds to the
			// settled or unproven locators, so the loop ends.
			const tried = new Set<string>();
			let rejection: unknown;
			const fallBack = async (): Promise<void> => {
				r.proofs = undefined;
				r.locator = undefined;
				r.file = undefined;
				r.state = ReceiveState.Registered;
				await this.stores.receives.putReceive(r);
			};
			while (r.state < target) {
				if (r.state === ReceiveState.Registered) {
					if (address.version === AddressVersion.V2)
						await this.fetchMailbox(r, address, courier, rejection);
					else await this.locateOutput(r, address, tried);
					r.state = ReceiveState.Located;
					await this.stores.receives.putReceive(r);
				} else if (r.state === ReceiveState.Located) {
					let candidates = r.proofs;
					if (!candidates) {
						const op = r.locator!.anchorOutPoint;
						try {
							candidates = [
								{
									locator: r.locator!,
									file: hex(await courier.receiveProof(r.locator!))
								}
							];
						} catch (error) {
							if (!isMissingProof(error)) throw error;
							// Anyone can pay the address script, so an output without
							// a proof must not hold back the outputs after it.
							tried.add(op);
							r.unprovenOutPoints = [...(r.unprovenOutPoints ?? []), op];
							rejection = error;
							await fallBack();
							continue;
						}
					}
					const chosen = await this.chooseReceipt(
						r,
						address,
						candidates,
						courier
					);
					if (chosen.rejected.length)
						r.rejectedLocators = [
							...(r.rejectedLocators ?? []),
							...chosen.rejected
						];
					rejection = chosen.rejection ?? rejection;
					if (!chosen.receipt && chosen.unresolved) {
						// Nothing was rejected, so the next call reads the courier
						// again and gets these candidates back along with any new one.
						await fallBack();
						throw chosen.unresolved;
					}
					if (!chosen.receipt) {
						await fallBack();
						continue;
					}
					r.proofs = chosen.receipt.map(({ f }) => f);
					r.locator = r.proofs[0].locator;
					r.file = r.proofs[0].file;
					r.groupProofs = chosen.receipt.flatMap(({ groups }) =>
						groups.map((g) => hex(encodeFile(g)))
					);
					r.state = ReceiveState.Verified;
					await this.stores.receives.putReceive(r);
				} else if (r.state === ReceiveState.Verified) {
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
								(r.groupProofs ?? []).map(unhex)
							)
						);
					if (address.version === AddressVersion.V2) {
						await courier.acknowledgeAddress?.(
							address,
							r.proofs!.map((f) => ({ ...f, file: unhex(f.file) }))
						);
						await this.stores.mailboxes.removeMailbox(id);
					}
					r.state = ReceiveState.Complete;
					await this.stores.receives.putReceive(r);
				}
			}
			return r;
		}, `receive:${id}`);
	}
	async listAssets(): Promise<OwnedAssetRecord[]> {
		return this.stores.assets.listAssets();
	}
	async listBalances(): Promise<AssetBalance[]> {
		const by = new Map<string, AssetBalance>();
		for (const a of await this.stores.assets.listAssets()) {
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
