import {
	deriveUniqueScriptKey,
	isUnspendableScriptKeyType,
	uniqueScriptKeyTweak
} from '../asset/script-key';
import { taprootOutputKey } from '../proof/taproot';
import {
	isTapError,
	TapError,
	WalletErrorCode,
	type TapErrorCode
} from '../errors';
import {
	AddressVersion,
	addressPkScript,
	decodeAddress,
	encodeAddress,
	newAddress,
	TapHrp,
	type TapAddress
} from '../address';
import {
	decodeAsset,
	decodeGenesis,
	encodeAsset,
	encodeGenesis
} from '../asset/codec';
import { assetId } from '../asset/commitment';
import { formatOutPoint, genesisId, parseOutPoint } from '../asset/genesis';
import { isBurn, isGenesisAsset, isUnSpendable } from '../asset/predicates';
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
import {
	checkOwnershipChallenge,
	verifyFile,
	verifyFileFrom,
	type AssetSnapshot
} from '../proof/verify';
import type { VerifierContext } from '../proof/verifier';
import { exportAnchors } from '../tapgarden/anchors';
import { anchorFee, maxFeeRecord, type AnchorFee } from '../tapgarden/fee';
import { storesLock, type FlowLock } from '../tapgarden/lock';
import {
	anchorMerkleProof,
	buriedBlock,
	checkDepth,
	checkNetwork,
	DEFAULT_REORG_SAFE_DEPTH,
	defaultMinConfirmations,
	ReorgRepair
} from '../tapgarden/reorg';
import {
	bip86ScriptKey,
	keyFromRecord,
	keyRecord,
	recordScriptKeyType
} from '../tapgarden/genesis';
import {
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetStore,
	type OwnedAssetRecord
} from '../tapgarden/interface';
import { findAsset, queryAssets } from '../tapgarden/query';
import {
	fetchMeta,
	listBalances,
	listGroups,
	listUtxos,
	stamp,
	type AssetBalance,
	type BalanceOptions,
	type GroupBalance,
	type GroupView,
	type UtxoView
} from '../tapgarden/views';
import { displayDecimals, type MetaReveal } from '../proof/meta';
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
	fileAnchors,
	markBuried,
	VerifiedFiles,
	type AnchorBlockRef,
	type VerifiedFile
} from './verified';
import {
	consolidationOrder,
	isSelectionStrategy,
	orderCandidates,
	SelectionStrategy
} from './selection';
import {
	addressView,
	burnView,
	receiveView,
	transferView,
	type AddressView,
	type BurnView,
	type ReceiveQuery,
	type ReceiveView,
	type TransferQuery,
	type TransferView
} from './views';
import {
	ReceiveState,
	SendState,
	type AssetIssuance,
	type AssetLookupRequest,
	type BurnRequest,
	type CoinSelection,
	type ConsolidateRequest,
	type CreateAddressRequest,
	type FlowCourier,
	type FreighterConfig,
	type Ownership,
	type OwnershipProofRequest,
	type ParcelFilter,
	type ParcelOutcome,
	type ProofLocator,
	type ProofRepair,
	type ReceiveFilter,
	type ReceiveOutcome,
	type ReceiveRecord,
	type ReceiveStore,
	type ResumeParcelsOptions,
	type SendParcel,
	type SendRequest
} from './interface';

const hex = (b: Buffer): string => b.toString('hex');
const unhex = (s: string): Buffer => Buffer.from(s, 'hex');

const issuanceOf = (
	p: Proof,
	file: File,
	source: AssetIssuance['source']
): AssetIssuance => ({
	assetId: genesisId(p.asset.genesis),
	genesis: p.asset.genesis,
	name: p.asset.genesis.tag,
	type: p.asset.genesis.type,
	...(p.asset.groupKey ? { groupKey: p.asset.groupKey.groupPubKey } : {}),
	...(p.metaReveal ? { meta: p.metaReveal } : {}),
	decimalDisplay: displayDecimals(p.metaReveal),
	issued: p.asset.amount,
	anchorOutPoint: formatOutPoint(proofOutPoint(p)),
	blockHeight: p.blockHeight,
	proofFile: encodeFile(file),
	source
});
const fail = (code: TapErrorCode, detail?: string): never => {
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

const byCreation = (
	x: { createdAt?: number },
	y: { createdAt?: number }
): number => (x.createdAt ?? 0) - (y.createdAt ?? 0);

/** The fee ceiling of a request as the parcel stores it. */
const checkMaxFee = (maxFee: unknown): { maxFee?: string } =>
	maxFee === undefined
		? {}
		: {
				maxFee:
					maxFeeRecord(maxFee) ??
					fail(
						E.InvalidRequest,
						`maxFee of ${String(maxFee)} is not a bigint of sats above zero`
					)
			};

/** A JSON copy of a valid selection, so the parcel stores what was checked. */
const checkSelection = (
	s: CoinSelection | undefined
): { selection?: CoinSelection } => {
	if (!s) return {};
	if (s.strategy !== undefined && !isSelectionStrategy(s.strategy))
		fail(E.InvalidRequest, `unknown selection strategy ${String(s.strategy)}`);
	if (s.inputs && s.inputs.length === 0)
		fail(E.InvalidRequest, 'an empty input list names nothing to spend');
	for (const ref of s.inputs ?? []) {
		const op = typeof ref === 'string' ? ref : ref.anchorOutPoint;
		if (!/^[0-9a-f]{64}:\d+$/.test(op))
			fail(E.InvalidRequest, `input ${op} is not a txid:index outpoint`);
	}
	return { selection: JSON.parse(JSON.stringify(s)) as CoinSelection };
};

/** Selection met a stored file not yet verified, to verify outside the lock. */
class Unverified extends Error {
	constructor(readonly record: OwnedAssetRecord) {
		super('unverified proof file');
	}
}

interface BuiltProof {
	output: VOutput;
	proof: Proof;
	file: File;
	verified: VerifiedFile;
}

/**
 * What a parcel's anchor transaction pays, from the parcel as stored. A
 * parcel is funded from AnchorSign on and signed from VerifyPreBroadcast on,
 * so one advanced to StorePreBroadcast shows its exact fee and size before
 * anything is broadcast. Undefined before funding, and for a wallet that
 * reports no fee.
 */
export const parcelFee = (p: SendParcel): AnchorFee | undefined => anchorFee(p);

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
	private readonly verified = new VerifiedFiles();
	constructor(private readonly cfg: FreighterConfig) {
		checkNetwork(cfg.network);
		this.lock = cfg.lock ?? storesLock(cfg.stores);
		if (
			cfg.reservationLeaseMs !== undefined &&
			!(Number.isFinite(cfg.reservationLeaseMs) && cfg.reservationLeaseMs >= 0)
		)
			fail(E.InvalidRequest, 'reservationLeaseMs');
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
		return this.cfg.hrp ?? TapHrp[this.cfg.network];
	}
	private save(p: SendParcel): Promise<void> {
		stamp(p);
		return this.stores.parcels.putParcel(p);
	}
	/** Every receive write goes through here, so each record carries its times. */
	private get receives(): Pick<ReceiveStore, 'putReceive'> {
		const store = this.stores.receives;
		return {
			putReceive: (r): Promise<void> => {
				stamp(r);
				return store.putReceive(r);
			}
		};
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
			this.cfg.activationHeight ?? networkActivationHeight(this.cfg.network);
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
	/** Fully verifies `files`. Returns the group files learned and each file's last snapshot. */
	private async verifyFiles(
		files: File[],
		supporting: File[] = [],
		resolveGroup?: (groupKey: string) => Promise<Buffer>
	): Promise<{ groups: File[]; snapshots: AssetSnapshot[] }> {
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
		const snapshots: AssetSnapshot[] = [];
		for (const file of files) snapshots.push(await verifyFile(file, ctx));
		return { groups: groupFiles, snapshots };
	}
	private cacheKey(bytes: Buffer): string {
		return VerifiedFiles.key(bytes, this.verifierContext().activationHeight);
	}
	/**
	 * Verifies a file the wallet stored or built. One this Freighter verified
	 * in full before is checked again only where the chain can still change:
	 * the headers of its blocks not yet seen on the best chain at the
	 * reorg-safe depth. With `cachedOnly`, a file not verified before
	 * resolves to undefined.
	 */
	private async verifyOwned(
		bytes: Buffer,
		file: File,
		cachedOnly = false
	): Promise<VerifiedFile | undefined> {
		const key = this.cacheKey(bytes);
		const known = this.verified.get(key);
		if (known) {
			try {
				const tip = await this.cfg.chain.currentHeight();
				const pending = known.anchors.filter((a) => !a.buried);
				for (const a of pending)
					await this.cfg.chain.verifyHeader(a.header, a.height);
				markBuried(pending, tip, this.safeDepth);
			} catch (error) {
				this.verified.delete(key);
				throw error;
			}
			return known;
		}
		if (cachedOnly) return undefined;
		const tip = await this.cfg.chain.currentHeight();
		const {
			snapshots: [snapshot]
		} = await this.verifyFiles([file]);
		const entry = {
			snapshot,
			anchors: markBuried(fileAnchors(file), tip, this.safeDepth)
		};
		this.verified.set(key, entry);
		return entry;
	}
	/** Context for proofs whose additional inputs are files the wallet holds. */
	private ownedContext(): VerifierContext {
		return {
			...this.verifierContext(),
			fileVerifier: async (f): Promise<AssetSnapshot> =>
				(await this.verifyOwned(encodeFile(f), f))!.snapshot
		};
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
		await this.receives.putReceive({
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
				feeRate: req.feeRate,
				...checkMaxFee(req.maxFee),
				...checkSelection(req.selection)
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
				...checkMaxFee(req.maxFee),
				burn: { assetId: hex(req.assetId), amount: req.amount.toString() },
				...checkSelection(req.selection)
			};
			return this.enqueue(p);
		});
	}
	/**
	 * Enqueues a consolidation: a send to this wallet that merges the
	 * smallest unspent UTXOs of one asset, up to maxInputs, into one output.
	 * Each merged UTXO's proof history rides along as an additional input of
	 * the new proof file, so its size is about the sum of the merged files.
	 */
	queueConsolidate(req: ConsolidateRequest): Promise<SendParcel> {
		return this.locked(async () => {
			if (
				req.assetId.length !== 32 ||
				!Number.isFinite(req.feeRate) ||
				req.feeRate <= 0
			)
				fail(E.InvalidRequest);
			if (
				req.maxInputs !== undefined &&
				(!Number.isInteger(req.maxInputs) || req.maxInputs < 2)
			)
				fail(E.InvalidRequest, 'maxInputs must be an integer of at least 2');
			const p: SendParcel = {
				id: await this.newParcelId(),
				state: SendState.StartHandleAddrParcel,
				addresses: [],
				feeRate: req.feeRate,
				...checkMaxFee(req.maxFee),
				consolidate: {
					assetId: hex(req.assetId),
					...(req.maxInputs !== undefined ? { maxInputs: req.maxInputs } : {})
				}
			};
			return this.enqueue(p);
		});
	}
	/** Consolidates through broadcast, cancelling one that fails before Broadcast. */
	async consolidate(req: ConsolidateRequest): Promise<SendParcel> {
		return this.dispatch((await this.queueConsolidate(req)).id);
	}
	/**
	 * Frees the anchor at `anchorOutPoint` from every send that holds it, for
	 * manual recovery. A parcel short of Broadcast is cancelled. A reservation
	 * naming a parcel that no longer exists is cleared. Refuses, changing
	 * nothing, when a holder has reached Broadcast. Returns the parcel IDs it
	 * released.
	 */
	async releaseLease(anchorOutPoint: string): Promise<string[]> {
		const holders = new Set<string>();
		for (const a of await queryAssets(this.stores.assets, {
			anchorOutPoint,
			unspentOnly: true
		}))
			if (a.reservedBy) holders.add(a.reservedBy);
		for (const x of await this.parcelsWhere({ activeOnly: true }))
			if (x.inputs?.some((a) => a.anchorOutPoint === anchorOutPoint))
				holders.add(x.id);
		const ids = [...holders].sort();
		const parcels = new Map<string, SendParcel | undefined>();
		for (const id of ids) {
			// The opening may already have released a funding witness. Its controller
			// alone knows when this asset can safely return to coin selection.
			if (id.startsWith('dual-open/'))
				fail(E.NotCancellable, 'asset reserved by a dual-funded opening');
			const x = await this.stores.parcels.getParcel(id);
			if (
				x &&
				x.state !== SendState.Cancelled &&
				x.state >= SendState.Broadcast
			)
				fail(E.NotCancellable, `${id} state ${x.state}`);
			parcels.set(id, x);
		}
		for (const id of ids) {
			if (parcels.get(id)) await this.cancel(id);
			else await this.locked(() => this.reservations().releaseAssets(id));
		}
		return ids;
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
				await this.abandon(id, false, error);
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
	 *
	 * That includes a parcel a host queued or advanced part of the way to
	 * show its user first, which resume() would sign and broadcast. Such a
	 * host names the parcels to resume with `ids`, or leaves some out with
	 * `filter`. A parcel left out is not touched and has no outcome.
	 */
	async resume(opts: ResumeParcelsOptions = {}): Promise<ParcelOutcome[]> {
		const ids = opts.ids && new Set(opts.ids);
		const live = (await this.parcelsWhere({ activeOnly: true })).filter(
			(p) => (!ids || ids.has(p.id)) && (!opts.filter || opts.filter(p))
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
		// The courier factory may have changed since the send was queued.
		// Broadcast is stored before the transaction is sent, so it is checked
		// too. Past it the transaction is out, and refusing would strand it.
		if (p.state < target && p.state <= SendState.Broadcast)
			for (const a of p.addresses)
				this.courier(decodeAddress(a).proofCourierAddr);
		let sent = false;
		let refunded = false;
		while (p.state < target) {
			switch (p.state) {
				case SendState.StartHandleAddrParcel:
					p.state = SendState.VirtualCommitmentSelect;
					await this.save(p);
					break;
				case SendState.VirtualCommitmentSelect:
					// Under this parcel's lock and not the wallet's, since it takes
					// other parcels' locks. A parcel at this stage holds no
					// reservation, so no parcel expiring leases waits on this one.
					await this.expireLeases(p);
					await this.selectOutsideVerification(p);
					break;
				case SendState.VirtualSign:
					await this.signVirtual(p);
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
						await this.unfund(p);
						// A wallet that loses every funding it makes would loop.
						if (refunded) throw error;
						refunded = true;
					}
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
					if (!p.signedTx) fail(E.InvalidState);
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
					await this.storeProofs(p);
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
	private async abandon(
		id: string,
		strict: boolean,
		cause?: unknown
	): Promise<SendParcel> {
		const p = await this.getParcel(id);
		if (p.state !== SendState.Cancelled) {
			if (p.state >= SendState.Broadcast)
				return strict ? fail(E.NotCancellable, `${id} state ${p.state}`) : p;
			// Cancelled is stored before anything is released. A crash in
			// between leaves a cancelled parcel whose releases cancel() can
			// repeat, never a live parcel whose coins another send could take.
			p.state = SendState.Cancelled;
			if (cause !== undefined)
				p.error = cause instanceof Error ? cause.message : String(cause);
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
		return (await this.storedFile(a))!.file;
	}
	/** The verified stored file of `a`. With `cachedOnly`, undefined unless verified before. */
	private async storedFile(
		a: OwnedAssetRecord,
		cachedOnly = false
	): Promise<{ file: File; verified: VerifiedFile } | undefined> {
		const bytes = await this.stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			a.anchorOutPoint
		);
		if (!bytes) return fail(E.ProofNotFound, recordKey(a));
		const file = decodeFile(bytes);
		const verified = await this.verifyOwned(bytes, file, cachedOnly);
		if (!verified) return undefined;
		if (recordKey(locatorOf(fileLastProof(file))) !== recordKey(a))
			fail(E.InvalidProof, 'proof locator mismatch');
		return { file, verified };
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
	private anchorUnspent(proof: Proof): Promise<boolean> {
		const outPoint = proofOutPoint(proof);
		return this.cfg.chain.isAnchorUnspent(
			outPoint,
			proof.anchorTx.txOut[outPoint.index].pkScript
		);
	}
	/**
	 * Sets or clears spentExternally on the anchor's unspent records, never
	 * clearing it on one whose proof is off the chain. Returns the records it
	 * changed. Callers must hold the wallet lock and have checked the anchor
	 * is not held.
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
			if (!spent && (await this.offChain(a))) continue;
			const next = { ...a, spentExternally: spent || undefined };
			await this.stores.assets.putAsset(next);
			changed.push(next);
		}
		return changed;
	}
	/**
	 * Whether a record's stored proof names a block that is not in the
	 * active chain at its height, or one the chain cannot confirm, as a
	 * host's quarantine after a reorganisation leaves it (#240). A record
	 * with no stored file is not.
	 */
	private async offChain(a: OwnedAssetRecord): Promise<boolean> {
		const bytes = await this.stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			a.anchorOutPoint
		);
		if (!bytes) return false;
		const last = fileLastProof(decodeFile(bytes));
		return this.cfg.chain.verifyHeader(last.blockHeader, last.blockHeight).then(
			() => false,
			() => true
		);
	}
	/**
	 * Checks the anchor of every unspent owned record against the chain. Marks
	 * the records on a spent anchor spentExternally, and clears the mark when
	 * the anchor is unspent again, as after its spend leaves the mempool. A
	 * marked record whose proof names a block outside the active chain keeps
	 * its mark, here and in a send's selection, until its proof is moved
	 * (repairProofs() moves it). Anchors held by a parcel short of Complete
	 * are left alone, and so are anchors with a reserved record: whoever
	 * reserved it, a parcel or a channel funding, is spending that anchor and
	 * will record it. Hosts can run this at startup. Returns the records it
	 * changed.
	 */
	reconcile(): Promise<OwnedAssetRecord[]> {
		return this.locked(async () => {
			const all = await queryAssets(this.stores.assets, { unspentOnly: true });
			const skip = await this.heldAnchors();
			for (const a of all)
				if (a.reservedBy !== undefined) skip.add(a.anchorOutPoint);
			const changed: OwnedAssetRecord[] = [];
			for (const a of all) {
				if (a.watchOnly || skip.has(a.anchorOutPoint)) continue;
				// Not read for its anchor: its file would not verify.
				if (a.spentExternally && (await this.offChain(a))) continue;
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
	/** What the parcel must spend, by asset ID or `group:<key>`. */
	private needs(p: SendParcel): Map<string, bigint> {
		const needs = new Map<string, bigint>();
		if (p.burn) needs.set(p.burn.assetId, BigInt(p.burn.amount));
		if (p.consolidate) needs.set(p.consolidate.assetId, 0n);
		for (const [index, a] of p.addresses
			.map((x) => decodeAddress(x))
			.entries()) {
			const k =
				a.groupKey && a.assetId.equals(Buffer.alloc(32))
					? `group:${hex(a.groupKey)}`
					: hex(a.assetId);
			needs.set(
				k,
				(needs.get(k) ?? 0n) + (p.amounts ? BigInt(p.amounts[index]) : a.amount)
			);
		}
		return needs;
	}
	private async candidates(
		needs: Map<string, bigint>
	): Promise<OwnedAssetRecord[]> {
		const candidates = new Map<string, OwnedAssetRecord>();
		for (const id of needs.keys())
			for (const a of await queryAssets(
				this.stores.assets,
				id.startsWith('group:')
					? { groupKey: id.slice(6), unspentOnly: true }
					: { assetId: id, unspentOnly: true }
			))
				candidates.set(recordKey(a), a);
		// Store order must not decide anything that follows.
		return [...candidates.values()].sort((a, b) =>
			recordKey(a) < recordKey(b) ? -1 : recordKey(a) > recordKey(b) ? 1 : 0
		);
	}
	/**
	 * Cancels every other parcel short of Broadcast whose lease on an anchor
	 * this parcel could spend has expired, so selection can take it. Runs
	 * under this parcel's lock.
	 */
	private async expireLeases(p: SendParcel): Promise<void> {
		const lease = this.cfg.reservationLeaseMs;
		if (lease === undefined) return;
		const wanted = new Set(
			(await this.candidates(this.needs(p))).map((a) => a.anchorOutPoint)
		);
		const now = Date.now();
		for (const x of await this.parcelsWhere({ activeOnly: true })) {
			if (
				x.id === p.id ||
				x.state >= SendState.Broadcast ||
				!x.inputs?.some((a) => wanted.has(a.anchorOutPoint))
			)
				continue;
			// A selection saved but never reserved leases from its last write.
			let since = x.updatedAt ?? x.createdAt ?? now;
			for (const input of x.inputs) {
				const a = await this.asset(input);
				if (a?.reservedBy === x.id && a.reservedAt !== undefined)
					since = Math.min(since, a.reservedAt);
			}
			if (now - since < lease) continue;
			await this.locked(
				() =>
					this.abandon(
						x.id,
						false,
						new TapError(E.LeaseExpired, `reserved since ${since}`)
					),
				`send:${x.id}`
			);
		}
	}
	/**
	 * Selects under the wallet lock, but verifies proof files outside it, so
	 * receives and imports are not held up by a long history. Selection asks
	 * for files it finds unverified and runs again once they are. A file
	 * verified outside the lock that is no longer known as verified when
	 * asked again is verified in place, so this ends.
	 */
	private async selectOutsideVerification(p: SendParcel): Promise<void> {
		const outside = new Set<string>();
		for (;;) {
			const missing = await this.locked(async () => {
				try {
					await this.select(p, outside);
					return undefined;
				} catch (error) {
					if (error instanceof Unverified) return error.record;
					throw error;
				}
			});
			if (!missing) return;
			outside.add(recordKey(missing));
			await this.storedFile(missing);
		}
	}
	private async select(p: SendParcel, outside: Set<string>): Promise<void> {
		const load = async (a: OwnedAssetRecord): Promise<File> => {
			const got = await this.storedFile(a, !outside.has(recordKey(a)));
			if (!got) throw new Unverified(a);
			return got.file;
		};
		const addrs = p.addresses.map((a) => decodeAddress(a));
		const needs = this.needs(p);
		const candidates = await this.candidates(needs);
		const reserved = await this.heldAnchors(p.id);
		const excluded = new Set(p.selection?.excludeScriptKeyTypes ?? []);
		/** Why another unfinished send keeps a record from this one, if it does. */
		const heldBy = (a: OwnedAssetRecord): string | undefined => {
			if (reserved.has(a.anchorOutPoint)) return 'held by another send';
			if (a.reservedBy && a.reservedBy !== p.id)
				return `reserved by send ${a.reservedBy}`;
			return undefined;
		};
		/** Why this send can never spend a record, or undefined when it can. */
		const unspendable = (a: OwnedAssetRecord): string | undefined => {
			if (a.spent) return 'spent';
			if (a.watchOnly) return 'watch-only';
			if (
				a.scriptKeyType !== undefined
					? isUnspendableScriptKeyType(a.scriptKeyType)
					: isPrunable(decodeAsset(unhex(a.asset)))
			)
				return 'unspendable script key';
			if (a.scriptKeyType !== undefined && excluded.has(a.scriptKeyType))
				return `script key type ${a.scriptKeyType} is excluded`;
			return undefined;
		};
		const eligible = candidates.filter((a) => !unspendable(a) && !heldBy(a));
		const matches = (id: string, a: OwnedAssetRecord): boolean =>
			id.startsWith('group:') ? a.groupKey === id.slice(6) : a.assetId === id;
		// Each candidate's anchor is checked before it counts, so one spent
		// outside this wallet is skipped and marked instead of failing the send.
		const live = new Map<string, boolean>();
		const proofs = new Map<string, Proof>();
		// Marked records held out over a proof of a block off the chain (#240).
		const stale = new Set<string>();
		const usable = async (a: OwnedAssetRecord): Promise<boolean> => {
			const op = a.anchorOutPoint;
			if (live.get(op) === false) return false;
			if (a.spentExternally && (await this.offChain(a))) {
				stale.add(recordKey(a));
				return false;
			}
			const proof = fileLastProof(await load(a));
			if (!live.has(op)) {
				const unspent = await this.anchorUnspent(proof);
				live.set(op, unspent);
				await this.markSpentExternally(op, !unspent);
				if (!unspent) return false;
			}
			proofs.set(recordKey(a), proof);
			return true;
		};
		const selected: OwnedAssetRecord[] = [];
		const has = (a: OwnedAssetRecord): boolean =>
			selected.some((s) => recordKey(s) === recordKey(a));
		const named = p.selection?.inputs;
		if (named) {
			for (const ref of named) {
				const label = typeof ref === 'string' ? ref : recordKey(ref);
				const at = candidates.filter((a) =>
					typeof ref === 'string'
						? a.anchorOutPoint === ref
						: recordKey(a) === recordKey(ref)
				);
				if (at.length === 0)
					fail(
						E.InputUnavailable,
						`${label}: holds no unspent record of the asset being sent`
					);
				for (const a of at) {
					const why =
						unspendable(a) ??
						(heldBy(a) || has(a) || (await usable(a))
							? undefined
							: stale.has(recordKey(a))
								? 'its proof names a block the chain does not confirm'
								: 'anchor spent on chain');
					if (why) fail(E.InputUnavailable, `${recordKey(a)}: ${why}`);
					const holder = heldBy(a);
					if (holder) fail(E.ReservationConflict, `${recordKey(a)}: ${holder}`);
					if (!has(a)) selected.push(a);
				}
			}
			for (const [id, need] of needs) {
				const total = selected
					.filter((a) => matches(id, a))
					.reduce((t, a) => t + BigInt(a.amount), 0n);
				if (total < need)
					fail(
						E.InsufficientBalance,
						`named inputs hold ${total} of the ${need} needed of ${id}`
					);
			}
		} else if (p.consolidate) {
			const max = p.consolidate.maxInputs ?? Infinity;
			for (const a of consolidationOrder(eligible)) {
				if (selected.length >= max) break;
				if (await usable(a)) selected.push(a);
			}
			if (selected.length < 2)
				fail(
					E.InvalidRequest,
					`${selected.length} spendable UTXO of ${p.consolidate.assetId}, nothing to consolidate`
				);
		} else {
			const strategy =
				p.selection?.strategy ?? SelectionStrategy.SmallestSufficient;
			const passive = new Map<string, number>();
			if (strategy === SelectionStrategy.FewestPassive)
				for (const op of new Set(eligible.map((a) => a.anchorOutPoint)))
					passive.set(
						op,
						(
							await queryAssets(this.stores.assets, {
								anchorOutPoint: op,
								unspentOnly: true
							})
						).length - 1
					);
			for (const [id, need] of needs) {
				let total = 0n;
				const pool = eligible.filter((a) => matches(id, a) && !has(a));
				for (const a of orderCandidates(
					pool,
					need,
					strategy,
					(r) => passive.get(r.anchorOutPoint) ?? 0
				)) {
					if (!(await usable(a))) continue;
					selected.push(a);
					total += BigInt(a.amount);
					if (total >= need) break;
				}
				if (total < need) {
					// Records an unfinished send holds may be free again once it
					// ends, so a shortfall they cover is a conflict, not a lack of
					// funds.
					const held = candidates
						.filter((a) => matches(id, a) && !unspendable(a) && heldBy(a))
						.reduce((t, a) => t + BigInt(a.amount), 0n);
					fail(
						total + held >= need
							? E.ReservationConflict
							: E.InsufficientBalance,
						id
					);
				}
			}
		}
		const chosen = selected.map((a) => ({
			proof: proofs.get(recordKey(a))!,
			scriptKey: this.derivation(a),
			...(a.anchorKeyDescriptor
				? { anchorKey: keyFromRecord(a.anchorKeyDescriptor) }
				: {})
		}));
		let template: VPacket;
		if (p.burn || p.consolidate) {
			const key = await this.cfg.keyRing.deriveNextKey(
				TAPROOT_ASSETS_KEY_FAMILY
			);
			const id = (p.burn ?? p.consolidate)!.assetId;
			const amount = p.burn
				? BigInt(p.burn.amount)
				: selected.reduce((t, a) => t + BigInt(a.amount), 0n);
			// A consolidated output is this wallet's, so it carries the key's
			// derivation for storeProofs to record it as owned.
			const scriptKey = p.burn
				? { pubKey: bip86ScriptKey(key.pubKey) }
				: {
						pubKey: bip86ScriptKey(key.pubKey),
						tweakedScriptKey: {
							rawKey: toPsbtKeyDescriptor(key),
							tweak: Buffer.alloc(0)
						}
					};
			template = forInteractiveSend(
				unhex(id),
				amount,
				scriptKey,
				0n,
				0n,
				0,
				toPsbtKeyDescriptor(
					p.burn
						? key
						: await this.cfg.keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY)
				),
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
			this.cfg.keyRing,
			this.cfg.randomBytes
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
				fail(E.ReservationConflict, 'anchor already reserved');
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
				const proof = fileLastProof(await load(a));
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
		const inputs = (p.inputs ?? []).filter(
			(a) => !isPrunable(decodeAsset(unhex(a.asset)))
		);
		if (await this.reservations().reserveAssets(p.id, inputs, Date.now()))
			return;
		// The store only refuses. A record that is gone, spent, watch-only or
		// rewritten stays that way, and anything else was held by another send.
		for (const a of inputs) {
			const now = await findAsset(
				this.stores.assets,
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			);
			if (!now || now.spent || now.watchOnly || now.asset !== a.asset)
				fail(E.InsufficientBalance, `${recordKey(a)} changed since selection`);
		}
		fail(
			E.ReservationConflict,
			'selected assets were reserved by another send'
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
		const maxFee = p.maxFee === undefined ? undefined : BigInt(p.maxFee);
		const funded = await this.cfg.wallet.fundTransfer(
			template,
			p.feeRate,
			`send:${p.id}`,
			...(maxFee !== undefined ? [{ maxFee }] : [])
		);
		// The wallet may not enforce the ceiling, so its report is checked
		// here, before the parcel can reach the stage that signs.
		if (
			maxFee !== undefined &&
			(funded.fee === undefined || funded.fee > maxFee)
		) {
			await this.cfg.wallet.releaseFunding?.(`send:${p.id}`);
			fail(
				WalletErrorCode.FeeAboveLimit,
				funded.fee === undefined
					? `the wallet reported no fee to hold to ${maxFee} sat`
					: `fee of ${funded.fee} sat is above the ${maxFee} sat limit`
			);
		}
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
		if (funded.fee !== undefined) p.fee = funded.fee.toString();
		if (funded.vsize !== undefined) p.vsize = funded.vsize;
		p.state = SendState.AnchorSign;
		await this.save(p);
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
		delete p.fee;
		delete p.vsize;
		p.state = SendState.VirtualSign;
		await this.save(p);
	}
	private async signAnchor(p: SendParcel): Promise<void> {
		if (!p.signedTx)
			p.signedTx = hex(
				encodeTx(
					await this.cfg.wallet.signTransfer(p.psbt ?? fail(E.InvalidState))
				)
			);
		p.unsignedPackets = undefined;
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
	private async confirm(p: SendParcel): Promise<void> {
		const block = await buriedBlock(
			this.cfg.chain,
			decodeTx(unhex(p.signedTx ?? fail(E.InvalidState))),
			this.depth
		);
		p.block = {
			header: hex(encodeBlockHeader(block.header)),
			height: block.height,
			merkleProof: hex(encodeTxMerkleProof(anchorMerkleProof(block)))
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
	 * lock checks of each file's last proof are skipped. Each new proof is
	 * verified against its input file's last snapshot, not by replaying the
	 * input's history once per output.
	 */
	private async outputProofs(
		p: SendParcel,
		block?: AnchorBlock
	): Promise<BuiltProof[]> {
		const packets = this.packets(p);
		const commitments = createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const template = deserialize<AnchorTemplate>(
			p.template ?? fail(E.InvalidState)
		);
		const finalTx = decodeTx(unhex(p.signedTx ?? fail(E.InvalidState)));
		const ctx = this.ownedContext();
		const out: BuiltProof[] = [];
		for (const pkt of packets) {
			const files: File[] = [];
			const known: AnchorBlockRef[] = [];
			let first: VerifiedFile | undefined;
			for (const input of pkt.inputs) {
				const a =
					p.inputs?.find(
						(r) =>
							r.anchorOutPoint === formatOutPoint(input.prevId.outPoint) &&
							r.assetId === hex(input.prevId.id) &&
							r.scriptKey === hex(input.prevId.scriptKey)
					) ?? fail(E.ProofNotFound);
				const got = (await this.storedFile(a))!;
				files.push(got.file);
				known.push(...got.verified.anchors);
				first ??= got.verified;
			}
			if (!first) return fail(E.ProofNotFound);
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
				const snapshot = await verifyFileFrom(
					file,
					file.proofs.length - 1,
					first.snapshot,
					ctx,
					block
						? {}
						: {
								skipChainVerificationForFinalProof: true,
								skipTimeLockValidationForFinalProof: true
							}
				);
				out.push({
					output: pkt.outputs[outIndex],
					proof,
					file,
					verified: {
						snapshot,
						anchors: fileAnchors(undefined, known, proof)
					}
				});
			}
		}
		return out;
	}
	/**
	 * Whether `b` is on the best chain and minConfirmations deep now. A
	 * resumed parcel may have confirmed under a smaller depth, or the chain
	 * may have changed since.
	 */
	private async buried(b: NonNullable<SendParcel['block']>): Promise<boolean> {
		try {
			await this.cfg.chain.verifyHeader(
				decodeBlockHeader(unhex(b.header)),
				b.height
			);
		} catch {
			return false;
		}
		return (await this.cfg.chain.currentHeight()) - b.height + 1 >= this.depth;
	}
	/**
	 * Runs under the parcel's send lock. The chain wait and proof
	 * verification run outside the wallet lock, the writes under it.
	 */
	private async storeProofs(p: SendParcel): Promise<void> {
		if (!(await this.buried(p.block ?? fail(E.InvalidState))))
			await this.confirm(p);
		const stored = p.block!;
		const built = await this.outputProofs(p, {
			header: decodeBlockHeader(unhex(stored.header)),
			height: stored.height,
			txMerkleProof: decodeTxMerkleProof(unhex(stored.merkleProof))
		});
		await this.locked(() => this.writeProofs(p, built));
	}
	private async writeProofs(p: SendParcel, built: BuiltProof[]): Promise<void> {
		// p.inputs is a snapshot from selection. Writing it back would undo
		// anything stored on those records since, such as a later import.
		const inputs: OwnedAssetRecord[] = [];
		for (const a of p.inputs ?? []) inputs.push((await this.asset(a)) ?? a);
		const records: OwnedAssetRecord[] = [];
		const proofs: NonNullable<SendParcel['proofs']> = [];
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
				: (received?.scriptKey ?? existing?.scriptKeyDescriptor);
			const anchorKeyDescriptor = anchor
				? keyRecord(fromPsbtKeyDescriptor(keyDescFromBip32Derivation(anchor)))
				: received?.anchorKey;
			const owned = !!scriptKeyDescriptor && !!anchorKeyDescriptor;
			const scriptKeyTweak = output.scriptKey.tweakedScriptKey?.tweak.length
				? hex(output.scriptKey.tweakedScriptKey.tweak)
				: (existing?.scriptKeyTweak ??
					(received &&
					decodeAddress(received.address).version === AddressVersion.V2
						? hex(uniqueScriptKeyTweak(assetId(proof.asset)))
						: undefined));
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
				...(scriptKeyTweak ? { scriptKeyTweak } : {}),
				scriptKeyType: recordScriptKeyType(
					proof.asset,
					scriptKeyDescriptor,
					scriptKeyTweak,
					output.scriptKey.tweakedScriptKey?.type ?? existing?.scriptKeyType
				)
			});
		}
		// Verify every output before changing any balance. Repeating these
		// idempotent writes after a crash is safe.
		for (const [i, f] of proofs.entries()) {
			const bytes = unhex(f.file!);
			await this.stores.proofs.putProofFile(
				f.locator.assetId,
				f.locator.scriptKey,
				bytes,
				f.locator.anchorOutPoint
			);
			this.verified.set(this.cacheKey(bytes), built[i].verified);
		}
		for (const a of inputs)
			await this.stores.assets.putAsset({
				...a,
				spent: true,
				reservedBy: undefined,
				reservedAt: undefined
			});
		for (const a of records) {
			await this.stores.assets.putAsset(a);
			if (!a.watchOnly && !a.spent)
				await this.cfg.wallet.protectAnchor?.(a.anchorOutPoint);
		}
		for (const op of new Set((p.inputs ?? []).map((a) => a.anchorOutPoint)))
			await this.cfg.wallet.releaseAnchor?.(op);
		p.proofs = proofs;
		p.state = SendState.TransferProofs;
		await this.save(p);
	}
	private async deliver(p: SendParcel): Promise<void> {
		const b = p.block ?? fail(E.InvalidState);
		if (!(await this.buried(b))) {
			const block = await buriedBlock(
				this.cfg.chain,
				decodeTx(unhex(p.signedTx ?? fail(E.InvalidState))),
				this.depth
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
				await courier.deliverProofs(
					files.map((f) => ({
						locator: f.locator,
						file: unhex(f.file ?? fail(E.InvalidState))
					})),
					address
				);
			else
				for (const f of files)
					await courier.deliverProof(
						f.locator,
						unhex(f.file ?? fail(E.InvalidState)),
						address
					);
			for (const f of files) f.delivered = true;
			await this.save(p);
		}
		p.state = SendState.Complete;
		// The files stay until the block is buried: the reorg watcher may
		// need to deliver them again, and callers read them from the result.
		compact(p, false);
		await this.save(p);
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
				: ((await get()) ?? fail(E.ProofNotFound, recordKey(f.locator)));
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
		p.state = SendState.TransferProofs;
		await this.save(p);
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
	/**
	 * Verifies in full before writing anything, outside the wallet lock so
	 * sends are not held up. Unknown ownership imports as watch-only. A
	 * record whose anchor is spent on chain is stored spent, unless the
	 * stored record is reserved: then a parcel or a channel funding is
	 * spending that anchor and records the spend itself, as reconcile()
	 * leaves it, and the record stays unspent and reserved.
	 */
	async importProof(
		bytes: Buffer,
		ownership?: Ownership,
		groupProofs: readonly Buffer[] = []
	): Promise<OwnedAssetRecord> {
		const file = decodeFile(bytes);
		const tip = await this.cfg.chain.currentHeight();
		const {
			snapshots: [snapshot]
		} = await this.verifyFiles([file], groupProofs.map(decodeFile));
		const p = fileLastProof(file);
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
		const record = await this.locked(() =>
			this.writeImport(bytes, p, ownership, unspent)
		);
		this.verified.set(this.cacheKey(bytes), {
			snapshot,
			anchors: markBuried(fileAnchors(file), tip, this.safeDepth)
		});
		return record;
	}
	private async writeImport(
		bytes: Buffer,
		p: Proof,
		ownership: Ownership | undefined,
		unspent: boolean
	): Promise<OwnedAssetRecord> {
		const locator = locatorOf(p);
		const prior = await this.asset(locator);
		// Whoever reserved it spends the anchor and marks the record spent.
		const reserved = !prior?.spent && prior?.reservedBy !== undefined;
		const scriptKeyDescriptor = ownership
			? keyRecord(ownership.scriptKey)
			: prior?.scriptKeyDescriptor;
		const scriptKeyTweak = ownership
			? ownership.scriptKeyTweak && hex(ownership.scriptKeyTweak)
			: prior?.scriptKeyTweak;
		const record: OwnedAssetRecord = {
			...prior,
			...locator,
			name: p.asset.genesis.tag,
			type: p.asset.genesis.type,
			amount: p.asset.amount.toString(),
			asset: hex(encodeAsset(p.asset)),
			watchOnly: ownership ? false : (prior?.watchOnly ?? true),
			spent:
				!!prior?.spent ||
				isBurn(p.asset) ||
				isUnSpendable(p.asset) ||
				(!unspent && !reserved),
			...(ownership
				? {
						scriptKeyDescriptor: keyRecord(ownership.scriptKey),
						anchorKeyDescriptor: keyRecord(ownership.anchorKey),
						...(ownership.scriptKeyTweak
							? { scriptKeyTweak: hex(ownership.scriptKeyTweak) }
							: {})
					}
				: {}),
			scriptKeyType: recordScriptKeyType(
				p.asset,
				scriptKeyDescriptor,
				scriptKeyTweak,
				// Same locator, same script key: a Channel type cannot be inferred.
				prior?.scriptKeyType
			)
		};
		await this.stores.proofs.putProofFile(
			locator.assetId,
			locator.scriptKey,
			bytes,
			locator.anchorOutPoint
		);
		await this.stores.assets.putAsset({ ...prior, ...record });
		if (ownership && !record.spent && unspent)
			await this.cfg.wallet.protectAnchor?.(record.anchorOutPoint);
		return record;
	}
	/** Starts a new receipt for a reusable V2 address after its previous receipt completed. */
	async receiveNext(address: TapAddress): Promise<ReceiveRecord> {
		if (address.version !== AddressVersion.V2)
			return fail(E.InvalidRequest, 'only V2 addresses can be reused');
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
			await this.receives.putReceive(r);
		}, `receive:${id}`);
		return this.receive(address);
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
			while (r.state < target) {
				if (r.state === ReceiveState.Registered) {
					if (address.version === AddressVersion.V2) {
						if (!courier.receiveAddress && !courier.receiveAddressProofs)
							fail(E.CourierRequired, 'V2 mailbox receiver');
						const results = courier.receiveAddressProofs
							? await courier.receiveAddressProofs(address, r.previousLocators)
							: [await courier.receiveAddress!(address)];
						if (!results.length) fail(E.ProofNotFound);
						r.proofs = results.map((f) => ({ ...f, file: hex(f.file) }));
						r.locator = results[0].locator;
						r.file = hex(results[0].file);
					} else {
						const found = await this.cfg.chain.waitForOutput(
							addressPkScript(address, decodeGenesis(unhex(r.genesis)))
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
					r.state = ReceiveState.Located;
					await this.receives.putReceive(r);
				} else if (r.state === ReceiveState.Located) {
					const files = r.proofs ?? [
						{
							locator: r.locator!,
							file: r.file ?? hex(await courier.receiveProof(r.locator!))
						}
					];
					// Imported only once buried, and moved to the current block if
					// the one the sender proved against was reorged out since.
					const repair = new ReorgRepair(this.cfg.chain, this.depth);
					for (const f of files) {
						const file = decodeFile(unhex(f.file));
						await repair.block(fileLastProof(file).anchorTx);
						if (await repair.file(file)) f.file = hex(encodeFile(file));
					}
					const fetchGroup =
						courier.receiveGroupProof?.bind(courier) ??
						this.cfg.groupProofResolver;
					const { groups } = await this.verifyFiles(
						files.map((f) => decodeFile(unhex(f.file))),
						[],
						fetchGroup &&
							(async (key): Promise<Buffer> => {
								const g = decodeFile(await fetchGroup(key));
								await repair.file(g);
								return encodeFile(g);
							})
					);
					r.groupProofs = groups.map((f) => hex(encodeFile(f)));
					const seen = new Set((r.previousLocators ?? []).map(recordKey));
					const totals = new Map<string, bigint>();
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
						const op = f.locator.anchorOutPoint;
						totals.set(op, (totals.get(op) ?? 0n) + proof.asset.amount);
					}
					const anchor = [...totals].find(
						([, sum]) =>
							sum > 0n && (address.amount === 0n || sum === address.amount)
					)?.[0];
					if (anchor === undefined) {
						// A courier without deliverProofs hands over a payment's
						// proofs one at a time. The verified ones are kept and the
						// courier is asked only for others, so a short batch that
						// never completes cannot hide a full payment at another anchor.
						if (
							address.version !== AddressVersion.V2 ||
							address.amount === 0n ||
							!courier.receiveAddressProofs ||
							[...totals.values()].some(
								(sum) => sum <= 0n || sum > address.amount
							)
						)
							fail(E.InvalidProof, 'received amount differs from address');
						const held = new Set(files.map((f) => recordKey(f.locator)));
						const more = (
							await courier.receiveAddressProofs!(address, [
								...(r.previousLocators ?? []),
								...files.map((f) => f.locator)
							])
						).filter((f) => !held.has(recordKey(f.locator)));
						if (!more.length)
							fail(E.ProofNotFound, 'payment is still missing proofs');
						r.proofs = [
							...files,
							...more.map((f) => ({ ...f, file: hex(f.file) }))
						];
						await this.receives.putReceive(r);
						continue;
					}
					r.proofs = files.filter((f) => f.locator.anchorOutPoint === anchor);
					r.locator = r.proofs[0].locator;
					r.file = r.proofs[0].file;
					r.state = ReceiveState.Verified;
					await this.receives.putReceive(r);
				} else if (r.state === ReceiveState.Verified) {
					// The block may have been reorged out since verification, or
					// verified under a smaller depth.
					const repair = new ReorgRepair(this.cfg.chain, this.depth);
					for (const f of r.proofs!) {
						const file = decodeFile(unhex(f.file));
						await repair.block(fileLastProof(file).anchorTx);
						if (await repair.file(file)) f.file = hex(encodeFile(file));
					}
					for (const [i, g] of (r.groupProofs ?? []).entries()) {
						const file = decodeFile(unhex(g));
						if (await repair.file(file))
							r.groupProofs![i] = hex(encodeFile(file));
					}
					r.file = r.proofs![0].file;
					for (const f of r.proofs!)
						await this.importProof(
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
						);
					if (address.version === AddressVersion.V2) {
						await courier.acknowledgeAddress?.(
							address,
							r.proofs!.map((f) => ({ ...f, file: unhex(f.file) }))
						);
					}
					r.state = ReceiveState.Complete;
					await this.receives.putReceive(r);
				}
			}
			return r;
		}, `receive:${id}`);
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
	fetchMeta(id: Buffer): Promise<MetaReveal | undefined> {
		return fetchMeta(this.stores, id);
	}
	/**
	 * Learns an asset from its issuance proof: the genesis and group key an
	 * address for it needs, its name, type, metadata and decimal display. A
	 * wallet that was only told an asset ID or a group key can then call
	 * createAddress() with the `genesis` and `groupKey` returned.
	 *
	 * The wallet's own proof files are read first, so an asset it holds needs
	 * no network. Otherwise the universe at `proofCourierAddr` is asked, and
	 * the proof it returns is verified in full before anything in it is
	 * believed: its block header against this wallet's chain, its merkle and
	 * commitment proofs, the genesis and metadata against the asset ID, and
	 * the group key against the group's own issuance. A universe can
	 * therefore withhold an asset, but not describe one that was never
	 * issued or change what one is called.
	 *
	 * Throws ProofNotFound when no source has the issuance, CourierRequired
	 * when the courier cannot look one up, and InvalidProof for a proof that
	 * is not the one asked for. A proof whose block this wallet's chain does
	 * not hold fails verification: an issuance is in a universe before it is
	 * mined, so look it up again once it has confirmed.
	 */
	async lookupAsset(req: AssetLookupRequest): Promise<AssetIssuance> {
		const { assetId: id, groupKey } = req;
		if (
			(id === undefined) === (groupKey === undefined) ||
			(id !== undefined && id.length !== 32) ||
			(groupKey !== undefined && groupKey.length !== 33)
		)
			fail(E.InvalidRequest, 'a 32-byte asset ID or a 33-byte group key');
		const named = (p: Proof): boolean =>
			isGenesisAsset(p.asset) &&
			(id !== undefined
				? genesisId(p.asset.genesis).equals(id)
				: p.groupKeyReveal !== undefined &&
					p.asset.groupKey?.groupPubKey.equals(groupKey!) === true);

		for (const a of await queryAssets(
			this.stores.assets,
			id !== undefined ? { assetId: hex(id) } : { groupKey: hex(groupKey!) }
		)) {
			const stored = await this.stores.proofs.getProofFile(
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			);
			if (!stored) continue;
			const file = decodeFile(stored);
			const first = fileProofAt(file, 0);
			// Of a group, only the issuance that created it describes it.
			if (named(first))
				return issuanceOf(first, newFile(file.version, [first]), 'wallet');
		}

		if (req.proofCourierAddr === undefined)
			fail(E.ProofNotFound, 'the wallet holds no proof of the asset');
		const courier = this.courier(req.proofCourierAddr!);
		if (!courier.receiveIssuanceProof)
			fail(E.CourierRequired, 'a courier that looks up issuance proofs');
		const lookup = courier.receiveIssuanceProof!.bind(courier);
		const file = decodeFile(
			await lookup(
				id !== undefined ? { assetId: hex(id) } : { groupKey: hex(groupKey!) }
			)
		);
		const p = fileProofAt(file, 0);
		if (file.proofs.length !== 1 || !named(p))
			fail(E.InvalidProof, 'not the issuance proof of the asset asked for');
		// A later issuance into a group does not reveal the group key, so the
		// group's own issuance is looked up and verified with it.
		await this.verifyFiles([file], [], (key) => lookup({ groupKey: key }));
		return issuanceOf(p, file, 'universe');
	}
	/** Sends and burns matching `query`, oldest first. getParcel() returns the stored record. */
	async listTransfers(query: TransferQuery = {}): Promise<TransferView[]> {
		const parcels = await this.parcelsWhere(
			query.activeOnly ? { activeOnly: true } : {}
		);
		const out: TransferView[] = [];
		for (const p of parcels) {
			const v = await transferView(p, this.stores.assets);
			if (
				(query.state === undefined || v.state === query.state) &&
				(query.kind === undefined || v.kind === query.kind) &&
				(query.anchorTxid === undefined || v.anchorTxid === query.anchorTxid)
			)
				out.push(v);
		}
		return out.sort(byCreation);
	}
	/** Burns that were not cancelled, confirmed or not, oldest first. */
	async listBurns(): Promise<BurnView[]> {
		const out: BurnView[] = [];
		for (const p of await this.parcelsWhere({}))
			if (p.burn && p.state !== SendState.Cancelled) out.push(burnView(p));
		return out.sort(byCreation);
	}
	/** Every address this wallet created, oldest first. */
	async listAddresses(): Promise<AddressView[]> {
		return (await this.stores.receives.listReceives())
			.map(addressView)
			.sort(byCreation);
	}
	/**
	 * Every address that has located a transfer, with what it received,
	 * oldest first. An address still waiting for its first payment is left out.
	 */
	async listReceives(query: ReceiveQuery = {}): Promise<ReceiveView[]> {
		const records =
			query.address !== undefined
				? [await this.stores.receives.getReceive(query.address)].filter(
						(r): r is ReceiveRecord => r !== undefined
					)
				: await this.stores.receives.listReceives();
		const out: ReceiveView[] = [];
		for (const r of records) {
			const v = await receiveView(r, this.stores.assets);
			if (
				v.outputs.length &&
				(query.state === undefined || v.state === query.state)
			)
				out.push(v);
		}
		return out.sort(byCreation);
	}
}
