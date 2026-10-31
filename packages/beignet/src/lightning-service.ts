import * as native from 'beignet/lightning';
import {
	keychain,
	lightning,
	proof,
	tapchannelmsg,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import { BeignetFundingTransport } from './lightning';
import {
	NativeAssetOfflineReceive,
	type NativeAssetOfflineOptions
} from './lightning-offline';
import {
	NativeAssetInteractiveFunding,
	type NativeInteractiveFundingOptions
} from './lightning-interactive';
import { encodeNativeAssetFunding } from './lightning-channel';
import {
	NativeAssetPayments,
	NativeAssetPaymentsOptions
} from './lightning-payments';
import {
	NativeAssetRecoveryService,
	NativeAssetRecoveryOptions
} from './lightning-recovery-service';
import { confirmNativeAssetFunding } from './lightning-funding-proof';
import {
	NativeAssetWatchtowerClient,
	createAssetWatchtowerTransport
} from './lightning-watchtower';

export interface NativeAssetLightningOptions
	extends tapfreighter.FreighterConfig {
	store: lightning.LightningStore;
	/** Obtain the complete confirmed history of a remote funding input. */
	fetchProvenance: lightning.FundingVerification['fetchProvenance'];
	/** Explicit peer and asset acceptance policy. Incoming proposals are disabled if omitted. */
	acceptIncoming?: (
		proposal: lightning.IncomingFundingProposal
	) => Promise<boolean>;
	/** Peer policy checked after Bitcoin parameters arrive and before funding signing. */
	validateAcceptedChannel?: (channel: {
		peer: Buffer;
		temporaryChannelId: Buffer;
		initiator: boolean;
		localConfig: native.channel.IChannelConfig;
		remoteConfig: native.channel.IChannelConfig;
	}) => void | Promise<void>;
	/** Explicit compatibility policy for new peers using standard upstream HTLC signatures. */
	allowLegacyHtlcSignatures?: (peerPubkey: string) => boolean;
	/** Explicit opening policy for peers requiring equal asset CSV delays. */
	openingCsvPolicy?: native.channel.IAuxiliaryChannelConfig['openingCsvPolicy'];
	/** Explicit consent to tower custody of a revoked state's asset HTLC children. */
	allowRevokedChildCustody?: boolean;
	price?: NativeAssetPaymentsOptions['price'];
	/** Known Bitcoin-only fee change keys for exclusion proofs during recovery. */
	noAssetAllocations?: NativeAssetRecoveryOptions['noAssetAllocations'];
	now?: () => bigint;
	randomBytes?: (length: number) => Uint8Array;
	onError?: (error: unknown) => void;
	/** Authenticated native asset tower peers. Standard LND V1 towers are separate. */
	watchtowers?: readonly Buffer[];
	watchtowerFeeRates?: readonly number[];
	/** Native asset voucher custody. The settlement peer requires an explicit policy. */
	offlineReceive?: { settlePolicy?: NativeAssetOfflineOptions['settlePolicy'] };
	/** Enable only with node config.nativeTaprootFunding. Incoming contributions require explicit policy. */
	interactiveFunding?: {
		accept?: NativeInteractiveFundingOptions['accept'];
		finalityDepth?: number;
	};
}
export interface OpenNativeAssetChannel {
	peer: Buffer;
	assets: readonly lightning.AssetBalance[];
	fundingSatoshis: bigint;
	feeRate: number;
	pushMsat?: bigint;
	decimalDisplay?: number;
	groupKey?: Buffer;
	/** Reuse this ID to resume an interrupted call without selecting new inputs. */
	pendingChannelId?: Buffer;
	timeoutMs?: number;
}
interface Destination {
	version: 1;
	pendingChannelId: string;
	btc: tapgarden.KeyRecord;
	anchor: tapgarden.KeyRecord;
	scripts: { assetId: string; key: tapgarden.KeyRecord }[];
}
const prefix = 'native-lightning/v1/';
const keyRecord = (key: keychain.KeyDescriptor): tapgarden.KeyRecord => ({
	pubKey: key.pubKey.toString('hex'),
	...key.locator
});
const descriptor = (key: tapgarden.KeyRecord): keychain.KeyDescriptor => ({
	pubKey: Buffer.from(key.pubKey, 'hex'),
	locator: { family: key.family, index: key.index }
});
const hex = (bytes: Buffer): string => bytes.toString('hex');
const fundingPhases: readonly lightning.FundingPhase[] = [
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast',
	'active'
];

/** One native node, its asset wallet, and durable funding, payment and recovery services. */
export class NativeAssetLightning {
	readonly payments: NativeAssetPayments;
	readonly freighter: tapfreighter.Freighter;
	readonly hooks: native.channel.IAuxiliaryChannelConfig;
	funding!: lightning.FundingController;
	fundingWallet!: lightning.FundingWallet;
	recovery!: NativeAssetRecoveryService;
	watchtower?: NativeAssetWatchtowerClient;
	offline?: NativeAssetOfflineReceive;
	interactive?: NativeAssetInteractiveFunding;
	private towerTransport?: ReturnType<typeof createAssetWatchtowerTransport>;
	private node?: native.node.LightningNode;
	private closed = false;
	private transport?: BeignetFundingTransport;
	private readonly outgoing = new Map<string, Promise<Buffer>>();
	private readonly confirming = new Map<string, Promise<void>>();
	private timer?: ReturnType<typeof setInterval>;
	private readonly now: () => bigint;
	private readonly random: (length: number) => Uint8Array;
	constructor(private readonly options: NativeAssetLightningOptions) {
		this.now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
		this.random = options.randomBytes ?? native.crypto.randomBytes;
		this.freighter = new tapfreighter.Freighter(options);
		this.payments = new NativeAssetPayments({
			...options,
			chainParamsHrp: options.hrp ?? 'taprt'
		});
		this.hooks = {
			...this.payments.hooks,
			allowLegacyHtlcSignatures: options.allowLegacyHtlcSignatures,
			openingCsvPolicy: options.openingCsvPolicy,
			allowRevokedChildCustody: options.allowRevokedChildCustody,
			...(options.watchtowers?.length
				? {
						onRevokedCommitment: (
							id: Buffer,
							transaction: Buffer,
							build: (
								rates?: readonly number[]
							) => native.watchtower.IAuxiliaryJusticePackage
						): void => {
							if (!this.watchtower)
								throw new Error('Asset watchtower service is not bound');
							try {
								this.watchtower.backup(id, transaction, build);
							} catch (error) {
								options.onError?.(error);
								throw error;
							}
						}
				  }
				: {}),
			resolveInteractiveFunding: (peer, id, kind) =>
				this.interactive?.resolve(peer, id, kind),
			resolveIncoming: (peer, id) => {
				const state = this.funding
					?.list()
					.find((flow) => flow.terms.pendingChannelId.equals(id));
				if (
					!state ||
					state.initiator ||
					!state.terms.peer.equals(Buffer.from(peer, 'hex')) ||
					state.phase !== 'accepted'
				)
					return undefined;
				return this.fundingDescriptor(state);
			},
			beforeAccept: (channel, peer) => this.negotiate(channel, peer),
			beforeFundingCreated: async (channel, peer) => {
				const id = channel.getFullState().temporaryChannelId;
				await this.funding.waitForPhase(id, fundingPhases, 115_000);
				const state = this.funding.get(id);
				if (!state.terms.peer.equals(Buffer.from(peer, 'hex')))
					throw new Error('Asset funding peer changed');
				this.requireNode().setAuxiliaryFundingData(
					peer,
					id,
					this.channelData(state)
				);
			},
			onAccepted: (channel, peer) => {
				if (channel.getFullState().interactiveFunding) return;
				void this.negotiate(channel, peer)
					.then(() =>
						this.finishOutgoing(channel.getFullState().temporaryChannelId)
					)
					.catch((error) => options.onError?.(error));
			}
		};
	}
	/** Supply hooks as node config.auxiliaryChannels, then bind before starting peers. */
	bind(node: native.node.LightningNode): void {
		if (this.node || this.closed)
			throw new Error('Native asset service cannot be bound again');
		this.node = node;
		this.transport = new BeignetFundingTransport(node);
		this.funding = new lightning.FundingController({
			store: this.options.store,
			transport: this.transport,
			now: this.now,
			verification: {
				context: this.freighter.verifierContext(),
				fetchProvenance: this.options.fetchProvenance,
				resolveGroupProof: this.options.groupProofResolver
					? async (key): Promise<proof.File> =>
							proof.decodeFile(await this.options.groupProofResolver!(hex(key)))
					: undefined
			},
			acceptIncoming: this.options.acceptIncoming
				? async (proposal) => {
						if (!(await this.options.acceptIncoming!(proposal))) return false;
						if (!this.findChannel(proposal.pendingChannelId))
							node.getAuxiliaryHtlcMode(hex(proposal.peer));
						const features = lightning.negotiateAssetFeatures(
							node.getPeerCustomRecords(hex(proposal.peer))
						);
						await this.prepareDestination(
							proposal.pendingChannelId,
							proposal.assets
						);
						return features;
				  }
				: undefined,
			onError: (error) => this.options.onError?.(error)
		});
		this.funding.start();
		this.fundingWallet = new lightning.FundingWallet({
			...this.options,
			funding: this.funding,
			stateStore: this.options.store
		});
		this.payments.bind(node);
		this.recovery = new NativeAssetRecoveryService({
			node,
			chain: this.options.chain,
			freighter: this.freighter,
			stores: this.options.stores,
			store: this.options.store,
			verifier: this.freighter.verifierContext(),
			noAssetAllocations: this.options.noAssetAllocations,
			resolveOwnership: async (channelId, assetId, scriptKey, anchorKey) => {
				const ids = this.options.store.transaction((tx) => {
					const current = tx.get(prefix + 'channel/' + hex(channelId));
					const history = JSON.parse(
						tx.get(prefix + 'destinations/' + hex(channelId)) ?? '[]'
					) as string[];
					return [...new Set([...(current ? [current] : []), ...history])];
				});
				for (const pending of ids) {
					const destination = this.destination(Buffer.from(pending, 'hex'));
					const script = destination.scripts.find(
						(item) => item.assetId === hex(assetId)
					);
					if (
						script &&
						tapgarden
							.bip86ScriptKey(Buffer.from(script.key.pubKey, 'hex'))
							.equals(scriptKey) &&
						Buffer.from(destination.anchor.pubKey, 'hex').equals(anchorKey)
					)
						return {
							scriptKey: descriptor(script.key),
							anchorKey: descriptor(destination.anchor)
						};
				}
				return undefined;
			},
			onError: (_id, error) => this.options.onError?.(error)
		});

		if (this.options.interactiveFunding)
			this.interactive = new NativeAssetInteractiveFunding({
				...this.options,
				node,
				provider: this.payments.provider,
				walletSelector: this.fundingWallet,
				recovery: this.recovery,
				freighter: this.freighter,
				accept: this.options.interactiveFunding.accept,
				finalityDepth: this.options.interactiveFunding.finalityDepth,
				destination: async (id, assets) => {
					await this.prepareDestination(id, assets);
					return this.shutdown(id);
				},
				registerChannel: (id, channelId) =>
					this.registerDestination(id, channelId)
			});
		if (this.options.offlineReceive)
			this.offline = new NativeAssetOfflineReceive({
				node,
				payments: this.payments,
				store: this.options.store,
				settlePolicy: this.options.offlineReceive.settlePolicy,
				onError: this.options.onError
			});
		if (this.options.watchtowers?.length) {
			this.towerTransport = createAssetWatchtowerTransport(node);
			this.watchtower = new NativeAssetWatchtowerClient({
				node,
				transport: this.towerTransport,
				store: this.options.store,
				chainHash: node.getChainHash(),
				towers: this.options.watchtowers,
				feeRates: this.options.watchtowerFeeRates,
				allowRevokedChildCustody: this.options.allowRevokedChildCustody,
				onPackage: (value) => this.recovery.registerJusticePackage(value),
				onError: this.options.onError
			});
			this.watchtower.watch();
		}
	}

	private registerDestination(id: Buffer, channelId: Buffer): void {
		this.options.store.transaction((tx) => {
			const key = prefix + 'channel/' + hex(channelId),
				previous = tx.get(key),
				historyKey = prefix + 'destinations/' + hex(channelId);
			const history = JSON.parse(tx.get(historyKey) ?? '[]') as string[];
			tx.put(
				historyKey,
				JSON.stringify([
					...new Set([...history, ...(previous ? [previous] : []), hex(id)])
				])
			);
			tx.put(key, hex(id));
		});
	}
	private requireNode(): native.node.LightningNode {
		if (!this.node || this.closed)
			throw new Error('Native asset service is not active');
		return this.node;
	}
	private destination(id: Buffer): Destination {
		const raw = this.options.store.transaction((tx) =>
			tx.get(prefix + 'destination/' + hex(id))
		);
		if (!raw) throw new Error('Wallet-owned channel destination is missing');
		const value = JSON.parse(raw) as Destination;
		if (
			value.version !== 1 ||
			value.pendingChannelId !== hex(id) ||
			!value.scripts?.length
		)
			throw new Error('Invalid stored channel destination');
		return value;
	}
	private async prepareDestination(
		id: Buffer,
		balances: readonly lightning.AssetBalance[]
	): Promise<void> {
		if (
			this.options.store.transaction((tx) =>
				tx.get(prefix + 'destination/' + hex(id))
			) !== undefined
		) {
			const value = this.destination(id);
			if (
				value.scripts
					.map((item) => item.assetId)
					.sort()
					.join(',') !==
				balances
					.map((item) => hex(item.assetId))
					.sort()
					.join(',')
			)
				throw new Error('Channel destination assets changed');
			return;
		}
		const derive = async (): Promise<tapgarden.KeyRecord> =>
			keyRecord(
				await this.options.keyRing.deriveNextKey(
					tapgarden.TAPROOT_ASSETS_KEY_FAMILY
				)
			);
		const destination: Destination = {
			version: 1,
			pendingChannelId: hex(id),
			btc: await derive(),
			anchor: await derive(),
			scripts: []
		};
		for (const balance of balances)
			destination.scripts.push({
				assetId: hex(balance.assetId),
				key: await derive()
			});
		this.options.store.transaction((tx) => {
			const key = prefix + 'destination/' + hex(id);
			if (tx.get(key) === undefined) tx.put(key, JSON.stringify(destination));
		});
	}
	private shutdown(id: Buffer): tapchannelmsg.AuxShutdownMsg {
		const value = this.destination(id);
		return {
			btcInternalKey: Buffer.from(value.btc.pubKey, 'hex'),
			assetInternalKey: Buffer.from(value.anchor.pubKey, 'hex'),
			scriptKeys: new Map(
				value.scripts.map((item) => [
					item.assetId,
					tapgarden.bip86ScriptKey(Buffer.from(item.key.pubKey, 'hex'))
				])
			)
		};
	}
	private channelData(state: lightning.FundingSnapshot): Buffer {
		return encodeNativeAssetFunding({
			channel: {
				fundedAssets: state.fundingOutputs,
				decimalDisplay: state.terms.decimalDisplay ?? 0,
				groupKey: state.terms.groupKey
			},
			destination: this.shutdown(state.terms.pendingChannelId),
			stxo: state.terms.stxo,
			spender: state.terms.spender
		});
	}
	private fundingDescriptor(
		state: lightning.FundingSnapshot
	): native.channel.IAuxiliaryFundingDescriptor {
		if (!state.fundingRoot)
			throw new Error('Peer has not accepted funding assets');
		const amount = lightning.sumAssetBalances(state.terms.assets);
		return {
			temporaryChannelId: state.terms.pendingChannelId,
			fundingTaprootMerkleRoot: state.fundingRoot,
			channelData: this.channelData(state),
			localBalance: state.initiator ? amount : 0n,
			remoteBalance: state.initiator ? 0n : amount
		};
	}
	private async negotiate(
		channel: native.channel.Channel,
		peer: string
	): Promise<void> {
		const state = channel.getFullState();
		if (state.interactiveFunding) return;
		const id = state.temporaryChannelId,
			flow = this.funding.get(id);
		if (!flow.terms.peer.equals(Buffer.from(peer, 'hex')))
			throw new Error('Native channel funding peer mismatch');
		try {
			await this.options.validateAcceptedChannel?.({
				peer: Buffer.from(peer, 'hex'),
				temporaryChannelId: Buffer.from(id),
				initiator: flow.initiator,
				localConfig: { ...state.localConfig },
				remoteConfig: { ...state.remoteConfig }
			});
		} catch (error) {
			await this.funding.failNegotiation(
				id,
				error instanceof Error ? error.message : String(error)
			);
			throw error;
		}
		const pubkeys = channel.getFundingPubkeys();
		if (!pubkeys || !flow.fundingRoot)
			throw new Error('Native funding keys or asset root missing');
		const script = native.script.createTaprootFundingScript(
			pubkeys.local,
			pubkeys.remote,
			undefined,
			flow.fundingRoot
		);
		await this.funding.markNegotiated(id, {
			fundingInternalKey: Buffer.concat([Buffer.from([2]), script.internalKey]),
			fundingScript: script.p2trOutput,
			channelData: Buffer.from(
				JSON.stringify({
					version: 1,
					localFundingKey: hex(pubkeys.local),
					remoteFundingKey: hex(pubkeys.remote),
					fundingSatoshis: state.fundingSatoshis.toString()
				})
			)
		});
	}
	private findChannel(id: Buffer): native.channel.Channel | undefined {
		return (
			this.requireNode()
				.listChannels()
				.map((info) => this.requireNode().getRawChannel(info.channelId))
				.find(
					(channel) => channel?.getFullState().temporaryChannelId.equals(id)
				) ?? undefined
		);
	}
	async openChannel(
		request: OpenNativeAssetChannel
	): Promise<{ pendingChannelId: Buffer; channelId: Buffer }> {
		const node = this.requireNode();
		const id = request.pendingChannelId ?? Buffer.from(this.random(32));
		if (!this.findChannel(id)) node.getAuxiliaryHtlcMode(hex(request.peer));
		const push = (request.pushMsat ?? 0n).toString();
		this.options.store.transaction((tx) => {
			const key = prefix + 'push/' + hex(id);
			const previous = tx.get(key);
			if (previous !== undefined && previous !== push)
				throw new Error('Pending channel push amount changed');
			tx.put(key, push);
		});
		const existing = this.funding
			.list()
			.find((flow) => flow.terms.pendingChannelId.equals(id));
		const features = existing
			? existing.terms
			: lightning.negotiateAssetFeatures(
					node.getPeerCustomRecords(hex(request.peer))
			  );
		await this.prepareDestination(id, request.assets);
		const terms: lightning.FundingTerms = existing?.terms ?? {
			peer: request.peer,
			pendingChannelId: id,
			assets: request.assets,
			expiresAt: this.now() + 1800n,
			stxo: features.stxo,
			spender: features.spender,
			decimalDisplay: request.decimalDisplay,
			groupKey: request.groupKey
		};
		if (
			!terms.peer.equals(request.peer) ||
			lightning.encodeHtlc({ balances: [...terms.assets] }).toString('hex') !==
				lightning.encodeHtlc({ balances: [...request.assets] }).toString('hex')
		)
			throw new Error('Pending channel terms changed');
		try {
			await this.fundingWallet.prepare({
				terms,
				feeRate: request.feeRate,
				fundingSatoshis: request.fundingSatoshis
			});
			await this.funding.waitForPhase(
				id,
				['accepted', 'negotiated', ...fundingPhases],
				request.timeoutMs ?? 120_000
			);
			const channel = this.findChannel(id);
			if (!channel)
				node.openAuxiliaryChannel(
					hex(request.peer),
					request.fundingSatoshis,
					this.fundingDescriptor(this.funding.get(id)),
					request.pushMsat ?? 0n
				);
			await this.funding.waitForPhase(
				id,
				['negotiated', ...fundingPhases],
				request.timeoutMs ?? 120_000
			);
			return { pendingChannelId: id, channelId: await this.finishOutgoing(id) };
		} catch (error) {
			// A final rejection releases the unsigned reservation. A timeout or
			// transport error retains the session for the next resume attempt.
			const phase = this.funding
				.list()
				.find((flow) => flow.terms.pendingChannelId.equals(id))?.phase;
			const rejected = phase === 'rejected' || phase === 'failed';
			if (rejected && !this.fundingWallet.get(id).signedAnchor)
				await this.fundingWallet.cancel(id);
			throw error;
		}
	}
	private finishOutgoing(id: Buffer): Promise<Buffer> {
		const prior = this.outgoing.get(hex(id));
		if (prior) return prior;
		const task = (async (): Promise<Buffer> => {
			const channel = this.findChannel(id);
			if (!channel)
				throw new Error('Native funding negotiation is not restored');
			const current = channel.getFullState();
			if (current.channelId && current.fundingTxid) return current.channelId;
			const funded = await this.fundingWallet.fund(id);
			if (!funded.signedAnchor)
				throw new Error('Signed asset anchor is missing');
			const channelId = this.requireNode().fundAuxiliaryChannel(
				hex(funded.terms.peer),
				id,
				proof.encodeTx(funded.signedAnchor).toString('hex'),
				0,
				this.channelData(this.funding.get(id))
			);
			this.options.store.transaction((tx) =>
				tx.put(prefix + 'channel/' + hex(channelId), hex(id))
			);
			return channelId;
		})();
		this.outgoing.set(hex(id), task);
		void task
			.finally(() => this.outgoing.delete(hex(id)))
			.catch(() => {
				/* The caller receives the original operation failure. */
			});
		return task;
	}
	/** Resume durable funding and recovery. Native host retains broadcast authority. */
	async resume(): Promise<void> {
		this.requireNode();
		this.payments.reconcileReservations();
		this.offline?.reconcile();
		await this.interactive?.resume();
		for (const peer of new Set(
			this.funding.list().map((flow) => hex(flow.terms.peer))
		)) {
			try {
				await this.funding.resume(Buffer.from(peer, 'hex'));
			} catch (error) {
				this.options.onError?.(error);
			}
		}
		for (const flow of this.funding.list()) {
			const channel = this.findChannel(flow.terms.pendingChannelId);
			if (!channel) {
				if (flow.initiator && flow.phase === 'accepted') {
					const wallet = this.fundingWallet.get(flow.terms.pendingChannelId);
					if (wallet.signedAnchor)
						throw new Error('Signed asset funding has no native channel state');
					const push = this.options.store.transaction((tx) =>
						tx.get(prefix + 'push/' + hex(flow.terms.pendingChannelId))
					);
					if (push === undefined)
						throw new Error('Pending asset channel push amount is missing');
					await this.fundingWallet.prepare({
						terms: wallet.terms,
						feeRate: wallet.feeRate,
						fundingSatoshis: wallet.fundingSatoshis
					});
					if (!this.findChannel(flow.terms.pendingChannelId))
						this.requireNode().openAuxiliaryChannel(
							hex(flow.terms.peer),
							wallet.fundingSatoshis,
							this.fundingDescriptor(flow),
							BigInt(push)
						);
				}
				continue;
			}
			const state = channel.getFullState();
			if (
				flow.phase === 'active' &&
				state.fundingTxid &&
				flow.fundingOutputs.length &&
				!proof
					.proofOutPoint(flow.fundingOutputs[0].proof)
					.hash.equals(state.fundingTxid)
			)
				continue;
			if (
				flow.initiator &&
				['negotiated', 'funding-created'].includes(flow.phase) &&
				!state.fundingTxid
			)
				void this.finishOutgoing(flow.terms.pendingChannelId).catch(
					(error) => this.options.onError?.(error)
				);
			if (
				state.channelId &&
				state.fundingTxid &&
				state.remoteCommitmentSignature &&
				flow.fundingOutputs.length
			) {
				this.options.store.transaction((tx) =>
					tx.put(
						prefix + 'channel/' + hex(state.channelId!),
						hex(flow.terms.pendingChannelId)
					)
				);
				if (!flow.commitmentState)
					await this.funding.markPeerCommitted(flow.terms.pendingChannelId, {
						anchorTxId: state.fundingTxid,
						commitmentState: Buffer.from(
							JSON.stringify(native.storage.serializeChannelState(state))
						)
					});
				void this.confirmChannel(flow.terms.pendingChannelId).catch(
					(error) => this.options.onError?.(error)
				);
			}
		}
		if (this.watchtower)
			for (const channel of this.requireNode().listChannels()) {
				const monitor = this.requireNode().getChannelMonitorState(
					channel.channelId
				);
				if (
					monitor?.commitmentBroadcast?.commitmentType ===
					native.chain.CommitmentType.THEIR_REVOKED_COMMITMENT
				)
					this.watchtower.recover(
						channel.channelId,
						monitor.commitmentBroadcast.txid
					);
			}
		void this.recovery.resume().catch((error) => this.options.onError?.(error));
	}
	/** Wait for confirmed funding and register complete provenance for close recovery. */
	confirmChannel(id: Buffer): Promise<void> {
		const existing = this.confirming.get(hex(id));
		if (existing) return existing;
		const task = this.confirmFunding(id);
		this.confirming.set(hex(id), task);
		void task
			.finally(() => this.confirming.delete(hex(id)))
			.catch(() => {
				/* The caller receives the original operation failure. */
			});
		return task;
	}
	private async confirmFunding(id: Buffer): Promise<void> {
		const flow = this.funding.get(id),
			channel = this.findChannel(id),
			state = channel?.getFullState();
		if (
			!state?.channelId ||
			!state.fundingTxid ||
			!state.remoteCommitmentSignature
		)
			throw new Error('Native peer commitment is not available');
		if (!flow.commitmentState)
			await this.funding.markPeerCommitted(id, {
				anchorTxId: state.fundingTxid,
				commitmentState: Buffer.from(
					JSON.stringify(native.storage.serializeChannelState(state))
				)
			});
		this.options.store.transaction((tx) =>
			tx.put(prefix + 'channel/' + hex(state.channelId!), hex(id))
		);
		if (flow.initiator) await this.fundingWallet.confirm(id);
		const histories = this.funding.provenance(id);
		await confirmNativeAssetFunding({
			chain: this.options.chain,
			verification: {
				context: this.freighter.verifierContext(),
				groupProofs: this.funding.groupProvenance(id),
				resolveGroupProof: this.options.groupProofResolver
					? async (key): Promise<proof.File> =>
							proof.decodeFile(await this.options.groupProofResolver!(hex(key)))
					: undefined,
				fetchProvenance: async (input) => {
					const history = histories.get(lightning.fundingInputKey(input));
					if (!history)
						throw new Error('Persisted funding provenance is missing');
					return history;
				}
			},
			controller: this.funding,
			pendingChannelId: id,
			channelId: state.channelId,
			freighter: this.freighter,
			recovery: this.recovery
		});
	}
	/** Start bounded recovery polling after binding and starting the native node. */
	watch(intervalMs = 30_000): void {
		this.requireNode();
		if (!Number.isInteger(intervalMs) || intervalMs < 1000)
			throw new Error('Recovery polling interval must be at least one second');
		if (this.timer) return;
		const run = (): void => {
			void this.resume().catch((error) => this.options.onError?.(error));
		};
		this.timer = setInterval(run, intervalMs);
		this.timer.unref?.();
		run();
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.offline?.close();
		this.interactive?.close();
		this.recovery?.stop();
		this.watchtower?.close();
		this.towerTransport?.close();
		this.funding?.stop();
		this.transport?.close();
		this.payments.close();
	}
}
