import {
	deriveUniqueScriptKey,
	isUnspendableScriptKeyType,
	uniqueScriptKeyTweak
} from '../asset/script-key';
import { taprootOutputKey } from '../proof/taproot';
import { isTapError, TapError, WalletErrorCode } from '../errors';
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
	encodeGenesis,
	encodePrevId
} from '../asset/codec';
import type { Asset } from '../asset/types';
import { assetId } from '../asset/commitment';
import { formatOutPoint, parseOutPoint } from '../asset/genesis';
import { isBurn, isUnSpendable } from '../asset/predicates';
import { TapCommitment } from '../commitment/tap-commitment';
import { encodeTapscriptPreimage } from '../commitment/tapscript';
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
import {
	bip86ScriptKey,
	keyFromRecord,
	keyRecord,
	recordScriptKeyType
} from '../tapgarden/genesis';
import {
	TAPROOT_ASSETS_KEY_FAMILY,
	type AssetStore,
	type KeyRecord,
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
import type { MetaReveal } from '../proof/meta';
import {
	decodePacket,
	encodePacket,
	forInteractiveSend,
	fromAddresses,
	keyDescFromBip32Derivation,
	ownershipProofPacket,
	VOutputType,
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
	hasSplitCommitment,
	isPrunable,
	prepareAnchoringTemplate,
	prepareBurnPacket,
	prepareOutputAssets,
	signVirtualTransaction,
	splitRootOutput,
	updateTaprootOutputKeys,
	validateAnchorInputs,
	validateAnchorOutputs,
	validateSplitRootLocators,
	type AnchorTemplate
} from '../tapsend';
import { TapfreighterErrorCode as E } from './errors';
import { parcelMatches, receiveMatches } from './query';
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
	type ReceiveFilter,
	type ReceiveOutcome,
	type ReceiveRecord,
	type ReceiveStore,
	type SendParcel,
	type SendRequest,
	type TransferRequest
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

const signingOutput = (pkt: VPacket): VOutput | undefined =>
	hasSplitCommitment(pkt) ? splitRootOutput(pkt) : pkt.outputs[0];
const isSigned = (pkt: VPacket): boolean => {
	const w = signingOutput(pkt)?.asset?.prevWitnesses ?? [];
	return w.length > 0 && w.every((x) => x.txWitness.length > 0);
};
const withoutWitnesses = (a: Asset): Asset => ({
	...a,
	prevWitnesses: a.prevWitnesses.map((w) => ({
		...w,
		txWitness: [],
		...(w.splitCommitment
			? {
					splitCommitment: {
						...w.splitCommitment,
						rootAsset: withoutWitnesses(w.splitCommitment.rootAsset)
					}
			  }
			: {})
	}))
});
const unsignedBytes = (a?: Asset): string =>
	a ? hex(encodeAsset(withoutWitnesses(a))) : '';
/**
 * Copies the signed output assets of `signed` into `funded`, refusing any
 * change beyond witnesses. Inputs, proofs and derivations stay the funded ones.
 */
const adoptWitnesses = (funded: VPacket, signed: VPacket): void => {
	const same =
		signed.inputs.length === funded.inputs.length &&
		signed.inputs.every((input, i) =>
			encodePrevId(input.prevId).equals(encodePrevId(funded.inputs[i].prevId))
		) &&
		signed.outputs.length === funded.outputs.length &&
		signed.outputs.every(
			(o, i) =>
				unsignedBytes(o.asset) === unsignedBytes(funded.outputs[i].asset) &&
				unsignedBytes(o.splitAsset) ===
					unsignedBytes(funded.outputs[i].splitAsset)
		);
	if (!same)
		fail(E.InvalidRequest, 'signed packet differs from the funded packet');
	funded.outputs.forEach((o, i) => {
		o.asset = signed.outputs[i].asset;
		o.splitAsset = signed.outputs[i].splitAsset;
	});
};
const sibling = (o: VOutput): string =>
	o.anchorOutputTapscriptSibling
		? hex(encodeTapscriptPreimage(o.anchorOutputTapscriptSibling))
		: '';
/**
 * Funding gives an output with no anchor key the key and sibling of another
 * output at its index, so a sibling that disagrees would be dropped silently.
 */
const checkSiblings = (templates: VPacket[]): void => {
	const seen = new Map<number, string>();
	for (const t of templates)
		for (const o of t.outputs) {
			const prior = seen.get(o.anchorOutputIndex);
			if (prior === undefined) seen.set(o.anchorOutputIndex, sibling(o));
			else if (prior !== sibling(o))
				fail(E.InvalidRequest, 'outputs differ on an anchor tapscript sibling');
		}
};
/**
 * Funding derives an anchor key for each output its template left without
 * one, such as change, separately for each template. The packets of one
 * transfer share their anchor outputs, so the first key derived for an
 * output index serves every packet.
 */
const shareAnchors = (packets: VPacket[], templates: VPacket[]): void => {
	const named = new Set(
		templates.flatMap((t) =>
			t.outputs
				.filter((o) => o.anchorOutputInternalKey)
				.map((o) => o.anchorOutputIndex)
		)
	);
	const first = new Map<number, VOutput>();
	for (const pkt of packets)
		for (const o of pkt.outputs) {
			if (named.has(o.anchorOutputIndex)) continue;
			const prior = first.get(o.anchorOutputIndex);
			if (!prior) {
				first.set(o.anchorOutputIndex, o);
				continue;
			}
			o.anchorOutputInternalKey = prior.anchorOutputInternalKey;
			o.anchorOutputBip32Derivation = prior.anchorOutputBip32Derivation;
			o.anchorOutputTaprootBip32Derivation =
				prior.anchorOutputTaprootBip32Derivation;
			o.anchorOutputTapscriptSibling = prior.anchorOutputTapscriptSibling;
		}
};

const byCreation = (
	x: { createdAt?: number },
	y: { createdAt?: number }
): number => (x.createdAt ?? 0) - (y.createdAt ?? 0);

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
	constructor(private readonly cfg: FreighterConfig) {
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
				...(req.label !== undefined ? { label: req.label } : {})
			};
			return this.enqueue(p);
		});
	}
	/** Enqueues a packet transfer without funding, signing or broadcasting it. */
	queueTransfer(req: TransferRequest): Promise<SendParcel> {
		return this.locked(async () => {
			if (
				req.packets.length === 0 ||
				!Number.isFinite(req.feeRate) ||
				req.feeRate <= 0
			)
				fail(E.InvalidRequest);
			const ids = new Set<string>();
			for (const t of req.packets) {
				const id = t.inputs[0]?.prevId.id;
				if (
					t.inputs.length !== 1 ||
					id?.length !== 32 ||
					id.equals(Buffer.alloc(32)) ||
					ids.has(hex(id))
				)
					fail(
						E.InvalidRequest,
						'each template must name one asset ID no other template names'
					);
				ids.add(hex(id));
				if (t.chainParamsHrp !== this.hrp)
					fail(E.InvalidRequest, 'template network');
				const paid = t.outputs.filter((o) => o.type !== VOutputType.SplitRoot);
				if (
					!paid.length ||
					paid.some((o) => o.amount <= 0n) ||
					t.outputs.some((o) => !o.interactive || o.address)
				)
					fail(
						E.InvalidRequest,
						'templates pay interactive outputs to script keys, send() pays addresses'
					);
			}
			return this.enqueue({
				id: await this.newParcelId(),
				state: SendState.StartHandleAddrParcel,
				addresses: [],
				feeRate: req.feeRate,
				templates: req.packets.map((t) => hex(encodePacket(t))),
				...(req.label !== undefined ? { label: req.label } : {})
			});
		});
	}
	/**
	 * Funds, signs and broadcasts packet templates, as tapd's
	 * FundVirtualPsbt, SignVirtualPsbt and AnchorVirtualPsbts. Call
	 * waitForConfirmation to store the proofs. The recipients' proofs are in
	 * the parcel and the proof store, for the caller to hand over. A transfer
	 * that fails before Broadcast is cancelled before it throws.
	 */
	async sendPackets(req: TransferRequest): Promise<SendParcel> {
		return this.dispatch((await this.queueTransfer(req)).id);
	}
	/**
	 * Funds packet templates and stops before signing, as tapd's
	 * FundVirtualPsbt. The returned packets are the active ones followed by
	 * the passive ones. Sign any of them outside the library and pass them all
	 * to anchorSignedPackets. Until then the parcel holds its inputs, and
	 * resume() would sign it with the configured signer; cancel() abandons it.
	 */
	async fundPackets(
		req: TransferRequest
	): Promise<{ parcel: SendParcel; packets: VPacket[] }> {
		const parcel = await this.dispatch(
			(await this.queueTransfer(req)).id,
			SendState.VirtualSign
		);
		return { parcel, packets: this.packets(parcel) };
	}
	/**
	 * Anchors and broadcasts the packets fundPackets() returned, as tapd's
	 * AnchorVirtualPsbts. Only their signed output assets are used, and those
	 * must differ from the funded ones in witnesses alone. Packets still
	 * unsigned are signed with the configured signer, and every witness is
	 * verified before broadcast. A mismatch is rejected and leaves the parcel
	 * as it was. A failure after that cancels it, as for send().
	 */
	async anchorSignedPackets(
		id: string,
		signed: readonly VPacket[]
	): Promise<SendParcel> {
		await this.locked(async () => {
			const p = await this.getParcel(id);
			if (p.state !== SendState.VirtualSign)
				fail(E.InvalidState, `${id} is not waiting for signed packets`);
			const funded = this.packets(p);
			if (signed.length !== funded.length)
				fail(E.InvalidRequest, 'one signed packet per funded packet');
			funded.forEach((pkt, i) => adoptWitnesses(pkt, signed[i]));
			p.packets = funded.map((pkt) => hex(encodePacket(pkt)));
			// The write may have stored the signed packets before failing, and
			// resume() would then broadcast a transfer the caller saw fail.
			try {
				await this.save(p);
			} catch (error) {
				await this.abandon(id, false, error);
				throw error;
			}
		}, `send:${id}`);
		return this.dispatch(id);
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
				(req.assetId === undefined) === (req.groupKey === undefined) ||
				(req.assetId && req.assetId.length !== 32) ||
				(req.groupKey && req.groupKey.length !== 33) ||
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
				burn: {
					...(req.assetId
						? { assetId: hex(req.assetId) }
						: { groupKey: hex(req.groupKey!) }),
					amount: req.amount.toString(),
					...(req.note !== undefined ? { note: req.note } : {})
				}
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
	private dispatch(
		id: string,
		target: SendState = SendState.WaitTxConf
	): Promise<SendParcel> {
		return this.locked(async () => {
			try {
				return await this.step(id, target);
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
	 */
	async resume(): Promise<ParcelOutcome[]> {
		const live = await this.parcelsWhere({ activeOnly: true });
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
		let refunded = false;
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
	private async select(p: SendParcel): Promise<void> {
		const addrs = p.addresses.map((a) => decodeAddress(a));
		const needs = new Map<string, bigint>();
		if (p.burn)
			needs.set(
				p.burn.groupKey ? `group:${p.burn.groupKey}` : p.burn.assetId!,
				BigInt(p.burn.amount)
			);
		const templates = (p.templates ?? []).map((t) => decodePacket(unhex(t)));
		for (const t of templates)
			needs.set(
				hex(t.inputs[0].prevId.id),
				t.outputs
					.filter((o) => o.type !== VOutputType.SplitRoot)
					.reduce((sum, o) => sum + o.amount, 0n)
			);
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
					(a.scriptKeyType !== undefined
						? !isUnspendableScriptKeyType(a.scriptKeyType)
						: !isPrunable(decodeAsset(unhex(a.asset))))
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
			const proof = fileLastProof(await this.proofFile(a));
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
		const byId = new Map<string, typeof chosen>();
		for (const c of chosen) {
			const id = hex(assetId(c.proof.asset));
			byId.set(id, [...(byId.get(id) ?? []), c]);
		}
		let funding: { template: VPacket; inputs: typeof chosen }[];
		if (p.burn) {
			const key = await this.cfg.keyRing.deriveNextKey(
				TAPROOT_ASSETS_KEY_FAMILY
			);
			// One burn per asset ID, in selection order, so a group burn takes
			// the whole of each tranche but the last. A tranche selection
			// overshot into is left nothing to burn, and is not spent: funding
			// would make its coins a lone output that the burn then takes.
			let left = BigInt(p.burn.amount);
			funding = [...byId].flatMap(([id, inputs]) => {
				const held = inputs.reduce((s, c) => s + c.proof.asset.amount, 0n);
				const amount = held < left ? held : left;
				left -= amount;
				if (amount === 0n) return [];
				return {
					template: forInteractiveSend(
						unhex(id),
						amount,
						{ pubKey: bip86ScriptKey(key.pubKey) },
						0n,
						0n,
						0,
						toPsbtKeyDescriptor(key),
						inputs[0].proof.asset.version,
						this.hrp
					),
					inputs
				};
			});
		} else if (templates.length) {
			funding = templates.map((template) => ({
				template,
				inputs: byId.get(hex(template.inputs[0].prevId.id)) ?? []
			}));
		} else {
			const template = fromAddresses(addrs, 1);
			if (p.amounts)
				for (const out of template.outputs) {
					if (out.address) {
						const index = p.addresses.indexOf(encodeAddress(out.address));
						out.amount = BigInt(p.amounts[index]);
					}
				}
			funding = [{ template, inputs: chosen }];
		}
		// Funding puts change after its own template's outputs, which can be
		// another template's recipient output. Change goes after all of them.
		const last = (t: VPacket): number =>
			Math.max(...t.outputs.map((o) => o.anchorOutputIndex));
		const change = Math.max(...funding.map((f) => last(f.template))) + 1;
		checkSiblings(funding.map((f) => f.template));
		const active: VPacket[] = [];
		for (const f of funding) {
			const funded = await createFundedPacketWithInputs(
				f.template,
				f.inputs,
				this.cfg.keyRing
			);
			if (!f.template.outputs.some((o) => o.type === VOutputType.SplitRoot))
				for (const pkt of funded)
					for (const o of pkt.outputs)
						if (o.anchorOutputIndex === last(f.template) + 1)
							o.anchorOutputIndex = change;
			active.push(...funded);
		}
		shareAnchors(
			active,
			funding.map((f) => f.template)
		);
		for (const pkt of active) {
			if (p.burn) prepareBurnPacket(pkt);
			else prepareOutputAssets(pkt);
		}
		const anchorIds = new Set(
			funding.flatMap((f) =>
				f.inputs.map((c) => formatOutPoint(proofOutPoint(c.proof)))
			)
		);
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
		// anchorSignedPackets() stores packets signed elsewhere. outputProofs()
		// runs their witnesses through the VM before broadcast.
		for (const pkt of packets)
			if (!isSigned(pkt)) await signVirtualTransaction(pkt, this.cfg.signer);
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
	private async storeProofs(p: SendParcel): Promise<void> {
		if (!(await this.buried(p.block ?? fail(E.InvalidState))))
			await this.confirm(p);
		const stored = p.block!;
		// p.inputs is a snapshot from selection. Writing it back would undo
		// anything stored on those records since, such as a later import.
		const inputs: OwnedAssetRecord[] = [];
		for (const a of p.inputs ?? []) inputs.push((await this.asset(a)) ?? a);
		const records: OwnedAssetRecord[] = [];
		const proofs: NonNullable<SendParcel['proofs']> = [];
		// A caller's template can carry the recipient's descriptors, or this
		// wallet's descriptors for keys the output does not use.
		const local = async (
			d: TweakedScriptKey['rawKey'] | undefined,
			want: Buffer,
			derive = (k: Buffer): Buffer => k
		): Promise<KeyRecord | undefined> => {
			if (!d || !derive(d.pubKey).subarray(1).equals(want.subarray(1)))
				return undefined;
			const key = fromPsbtKeyDescriptor(d);
			return (await this.cfg.keyRing.isLocalKey(key))
				? keyRecord(key)
				: undefined;
		};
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
			const derivation = output.anchorOutputBip32Derivation[0];
			let anchor: TweakedScriptKey['rawKey'] | undefined;
			try {
				anchor = derivation && keyDescFromBip32Derivation(derivation);
			} catch {
				// A recipient's path need not follow this wallet's scheme, so the
				// anchor is not ours. Throwing here would strand a confirmed send.
			}
			const tweaked = output.scriptKey.tweakedScriptKey;
			const derived = await local(tweaked?.rawKey, proof.asset.scriptKey, (k) =>
				taprootOutputKey(k, tweaked!.tweak)
			);
			const scriptKeyDescriptor =
				derived ?? received?.scriptKey ?? existing?.scriptKeyDescriptor;
			const anchorKeyDescriptor =
				(await local(anchor, proof.inclusionProof.internalKey)) ??
				received?.anchorKey;
			const owned = !!scriptKeyDescriptor && !!anchorKeyDescriptor;
			// The output's tweak is only known good with its own descriptor.
			// Paired with a fallback descriptor, it would invalidate every signature.
			const scriptKeyTweak =
				derived && tweaked!.tweak.length
					? hex(tweaked!.tweak)
					: existing?.scriptKeyTweak ??
					  (received &&
					  decodeAddress(received.address).version === AddressVersion.V2
							? hex(uniqueScriptKeyTweak(assetId(proof.asset)))
							: undefined);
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
		const prior = await this.asset(locator);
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
		if (ownership && !record.spent)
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
					const groups = await this.verifyFiles(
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
					if (
						amount <= 0n ||
						(address.amount !== 0n && amount !== address.amount)
					)
						fail(E.InvalidProof, 'received amount differs from address');
					r.proofs = files;
					r.file = files[0].file;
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
