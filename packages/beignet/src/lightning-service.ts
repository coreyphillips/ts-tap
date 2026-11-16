import {
	lightning,
	proof,
	TapError,
	tapgarden,
	type address,
	type keychain,
	type rfq,
	type tapchannelmsg,
	type tapfreighter,
	type tapsend
} from 'ts-tap';
import { BeignetErrorCode } from './keys';
import {
	native,
	scripts,
	type IAssetChannel,
	type IAssetNode,
	type IAuxiliaryChannelConfig,
	type IAuxiliaryChannelInfo,
	type IAuxiliaryFundingDescriptor,
	type IChannelConfig,
	type IChannelState,
	type IPaymentInfo
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import { BeignetFundingTransport } from './lightning-transport';
import {
	decodeAssetFunding,
	encodeAssetFunding,
	p2trKey
} from './lightning-channel';
import type { AssetHtlcOutcome, AssetPayments } from './lightning-payments';
import {
	AssetRecoveryService,
	type AssetRecoveryOptions,
	type AssetRecoveryReport
} from './lightning-recovery-service';
import { confirmAssetFunding } from './lightning-funding-proof';

/** The parts of the wallet's on-chain adapter the Lightning service runs on. */
export interface AssetLightningWallet {
	network: address.TapNetwork;
	keys: keychain.KeyRing & tapgarden.AssetSigner;
	anchor: tapfreighter.TransferWallet & {
		/** The internal key of a taproot address the Bitcoin wallet itself watches. */
		taprootInternalKey(): Promise<Buffer>;
		/** The wallet's own taproot outputs of a transaction, which carry no assets. */
		noAssetAllocations?(transaction: proof.MsgTx): tapsend.Allocation[];
	};
	chain: tapfreighter.TransferChain & {
		getTransaction?(txid: string): Promise<proof.MsgTx>;
	};
	stores: tapfreighter.FreighterStores;
	freighter: tapfreighter.Freighter;
	/** The lock the adapter's Minter and Freighter run under. */
	lock: tapgarden.FlowLock;
}

/**
 * A reason to look again. Each is sent after the change is stored and
 * outside any storage transaction, and none carries the whole state: read
 * `channels()`, `invoices()` or `payment()` for that.
 */
export type AssetLightningEvent =
	| {
			type: 'channel';
			pendingChannelId?: Buffer;
			channelId?: Buffer;
			/** The funding phase, or what was asked of the channel. */
			phase?: lightning.FundingPhase | 'cancelled' | 'closing';
			error?: string;
	  }
	| {
			type: 'invoice';
			paymentHash: Buffer;
			status: 'paid';
			assetAmount: bigint;
			channelId: Buffer;
	  }
	| {
			type: 'payment';
			paymentHash: Buffer;
			status: 'complete' | 'failed';
			assetAmount: bigint;
			channelId: Buffer;
			feeMsat?: bigint;
			failure?: string;
	  }
	| { type: 'recovery'; channelId: Buffer; status: 'pending' | 'complete' };

export interface AssetLightningStartOptions {
	/** The complete confirmed history of an asset a peer funds a channel with. */
	fetchProvenance: lightning.FundingVerification['fetchProvenance'];
	groupProofResolver?: (groupKey: string) => Promise<Buffer>;
	/**
	 * Decides whether a peer may open a channel to this wallet. Called after
	 * the peer's assets are verified. Left out, a peer may open a channel
	 * while fewer than four opens from peers are under way.
	 */
	acceptIncoming?: (
		proposal: lightning.IncomingFundingProposal
	) => boolean | Promise<boolean>;
	/** Checked once the Bitcoin parameters of a channel are known. A throw stops the open. */
	validateAcceptedChannel?: (channel: {
		peer: Buffer;
		temporaryChannelId: Buffer;
		initiator: boolean;
		localConfig: IChannelConfig;
		remoteConfig: IChannelConfig;
	}) => void | Promise<void>;
	/**
	 * Answers a peer's quote request; a throw refuses it. Left out, the
	 * wallet prices as one that only pays and is paid: it answers a request
	 * to be paid over a channel the two share, for that channel's asset, at
	 * one unit a satoshi.
	 */
	price?: lightning.RfqServerOptions['price'];
	/** This entry routes for nobody. `true` is refused. */
	forwarding?: boolean;
	now?: () => bigint;
	onError?: (error: unknown) => void;
	onEvent?: (event: AssetLightningEvent) => void;
}

export interface OpenAssetChannel {
	peer: Buffer;
	/** Chosen by the host, 32 bytes. The same ID carries the same open on. */
	pendingChannelId: Buffer;
	assets: readonly lightning.AssetBalance[];
	fundingSatoshis: bigint;
	feeRate: number;
	/** The most the funding transaction may pay in miner fee, in sats. */
	maxFee?: bigint;
	pushMsat?: bigint;
	decimalDisplay?: number;
	groupKey?: Buffer;
	timeoutMs?: number;
}

/** One asset channel, one unfinished open, or one closed channel still on record. */
export interface AssetChannelView {
	pendingChannelId: Buffer;
	channelId?: Buffer;
	peer: Buffer;
	initiator: boolean;
	phase: lightning.FundingPhase;
	/**
	 * Whether the engine node holds the channel now.
	 *
	 * `held`: it does. `absent`: it does not and is not expected to: an open
	 * that has not reached the engine or ended before it did, or a closed
	 * channel the engine has dropped. `missing`: the rows here say the
	 * engine held it (its funding was negotiated, or it was last seen open)
	 * and the engine holds none, with no close on record, as after a
	 * restored backup or a replaced engine database. A missing channel has
	 * no `state`, its balances are the last known, and it is not live.
	 */
	engine: 'held' | 'absent' | 'missing';
	/**
	 * True once the funding transaction is signed. From then on
	 * `cancelChannel` refuses and the inputs stay reserved until the
	 * transaction confirms.
	 */
	signed: boolean;
	/** True once the peer's signature on the first commitment is held. */
	committed: boolean;
	/** True once the funding has confirmed and its proofs are stored. */
	confirmed: boolean;
	/** The funding transaction's ID, once signed. */
	fundingTxid?: string;
	/** The engine's channel state word. Set only while `engine` is `held`, or of a closed channel. */
	state?: string;
	fundingSatoshis: bigint;
	/** What the peer has to keep on its side, once the engine has the channel. */
	reserveSatoshis?: bigint;
	/**
	 * The assets the channel was funded with. `local` and `remote` are set
	 * for a channel of one asset; a channel of several reports its balances
	 * in `localAssetBalance` and `remoteAssetBalance` only.
	 */
	assets: {
		assetId: Buffer;
		amount: bigint;
		local?: bigint;
		remote?: bigint;
	}[];
	groupKey?: Buffer;
	decimalDisplay: number;
	/** Asset units on this wallet's side. Of a closed or missing channel, the last known. */
	localAssetBalance: bigint;
	remoteAssetBalance: bigint;
	/** Local units held for payments that are not in the channel yet. */
	reserved: bigint;
	/**
	 * Set from the moment an open this wallet began selects its inputs until
	 * its funding has confirmed: the wallet's on-chain records still list
	 * those inputs, unspent, with this name as their `reservedBy`. They are
	 * the units of `fundingInputs`, which this entry's local balance and the
	 * change of the funding come out of, so they are counted once.
	 */
	fundingReservation?: string;
	fundingInputs?: { assetId: Buffer; amount: bigint }[];
	/**
	 * `none` while the channel is open, `pending` from its close until every
	 * asset of this wallet's is back in its on-chain records, then `complete`.
	 */
	recovery: 'none' | 'pending' | 'complete';
	error?: string;
}

export interface AssetFundingQuote {
	/** An estimate of the funding transaction's miner fee. Nothing is selected. */
	feeSatoshis: bigint;
	vsize: number;
	/** What the engine asks the peer to keep on its side of such a channel. */
	reserveSatoshis: bigint;
}

export interface AssetInvoiceQuoteView {
	quoteId: Buffer;
	peer: Buffer;
	assetAmount: bigint;
	milliSatoshi: bigint;
	/** Asset units per bitcoin, as in the price messages. */
	assetRate: rfq.FixedPoint;
	/** Unix seconds. */
	expiresAt: bigint;
	/** False when the rate is the nominal one a wallet gives that sets no price. */
	priced: boolean;
}

export interface AssetInvoiceView {
	bolt11: string;
	paymentHash: Buffer;
	assetAmount: bigint;
	milliSatoshi: bigint;
	expiresAt: bigint;
}

export interface AssetInvoiceStatusView {
	paymentHash: Buffer;
	assetAmount: bigint;
	milliSatoshi: bigint;
	expiresAt: bigint;
	status: 'open' | 'paid' | 'expired';
	/** As the engine keeps them, while it keeps the invoice. */
	bolt11?: string;
	description?: string;
}

export interface AssetPaymentQuoteView extends AssetInvoiceQuoteView {
	paymentHash: Buffer;
	channelId: Buffer;
	feeMsat: bigint;
}

export interface AssetPaymentView {
	paymentHash: Buffer;
	assetAmount: bigint;
	status: 'pending' | 'complete' | 'failed';
	feeMsat?: bigint;
	failure?: string;
}

interface Destination {
	version: 1;
	pendingChannelId: string;
	/** Internal key of the wallet's own taproot address for the Bitcoin payout. */
	btc: string;
	anchor: tapgarden.KeyRecord;
	scripts: { assetId: string; key: tapgarden.KeyRecord }[];
}

/** What is known of a channel when it was last looked at. */
interface LastSeen {
	version: 1;
	pendingChannelId: string;
	peer: string;
	initiator: boolean;
	fundingSatoshis: string;
	reserveSatoshis?: string;
	fundingTxid?: string;
	assets: { assetId: string; amount: string }[];
	groupKey?: string;
	decimalDisplay: number;
	local: string;
	remote: string;
	state: string;
}

interface InvoiceQuoteRow {
	peer: string;
	asset: { assetId?: string; groupKey?: string };
	amount: string;
	expiresAt: string;
}

interface PayQuoteRow {
	invoice: string;
	asset: { assetId?: string; groupKey?: string };
	channelId: string;
	amountMsat?: string;
	paymentHash: string;
	assetAmount: string;
	expiresAt: string;
}

interface SentRow {
	assetAmount: string;
	channelId: string;
	at: string;
}

const prefix = 'tap/channel/v1/';
const keyRecord = (key: keychain.KeyDescriptor): tapgarden.KeyRecord => ({
	pubKey: key.pubKey.toString('hex'),
	...key.locator
});
const descriptor = (key: tapgarden.KeyRecord): keychain.KeyDescriptor => ({
	pubKey: Buffer.from(key.pubKey, 'hex'),
	locator: { family: key.family, index: key.index }
});
const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (text: string): Buffer => Buffer.from(text, 'hex');
const displayTxid = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const fundingPhases: readonly lightning.FundingPhase[] = [
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast',
	'active'
];
/** Phases of an open that is neither over nor running as a channel. */
const pendingPhases: readonly lightning.FundingPhase[] = [
	'receiving',
	'awaiting-ack',
	'accepted',
	'negotiated',
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast'
];
const { CLOSED, FORCE_CLOSED, NEGOTIATING_CLOSING, NORMAL, SHUTTING_DOWN } =
	native.channel.ChannelState;
const closingStates: readonly string[] = [
	SHUTTING_DOWN,
	NEGOTIATING_CLOSING,
	CLOSED,
	FORCE_CLOSED
];
const fail = (
	message: string,
	code: BeignetLightningErrorCode = BeignetLightningErrorCode.Funding
): never => refuse(code, message);
const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown): unknown => (error as { code?: unknown })?.code;
const specifierRow = (
	asset: rfq.AssetSpecifier
): { assetId?: string; groupKey?: string } =>
	asset.groupKey
		? { groupKey: hex(asset.groupKey) }
		: { assetId: hex(asset.assetId!) };
const specifierOf = (row: {
	assetId?: string;
	groupKey?: string;
}): rfq.AssetSpecifier =>
	row.groupKey
		? { groupKey: unhex(row.groupKey) }
		: { assetId: unhex(row.assetId!) };

/**
 * The policy of a wallet that takes any channel a peer pays for: a peer may
 * open a channel while fewer than `maxPending` opens from peers are under
 * way. The opener funds the whole channel, so accepting costs nothing, and
 * the proposal reaches this hook only after the peer's assets were verified
 * against their full history.
 */
export const userNodeAcceptIncoming =
	(
		pending: () => readonly lightning.FundingSnapshot[],
		maxPending = 4
	): ((proposal: lightning.IncomingFundingProposal) => boolean) =>
	(proposal) =>
		pending().filter(
			(flow) =>
				!flow.initiator &&
				pendingPhases.includes(flow.phase) &&
				!flow.terms.pendingChannelId.equals(proposal.pendingChannelId)
		).length < maxPending;

/**
 * Asset channels of one wallet on one Lightning node: opens and closes, the
 * proofs of a confirmed funding, invoices and payments, and the recovery of
 * assets after a close. Built by `createAssetLightningHost(...).start()`.
 *
 * Ids, keys and hashes are Buffers, amounts of an asset, sats and
 * millisatoshis are bigint, and a time is unix seconds as a bigint.
 */
export class AssetLightningService {
	/** The engine hooks that need this service. The host calls them while it runs. */
	readonly hooks: Pick<
		IAuxiliaryChannelConfig,
		'resolveIncoming' | 'beforeAccept' | 'beforeFundingCreated' | 'onAccepted'
	>;
	/**
	 * Brings the assets of closed channels back into the wallet: one look at
	 * the chain for each close and sweep on record, completing and importing
	 * the proofs of those that confirmed. Run it on each new block.
	 */
	readonly recovery: {
		resume(channelId?: Buffer): Promise<AssetRecoveryReport[]>;
	};
	private readonly funding: lightning.FundingController;
	private readonly fundingWallet: lightning.FundingWallet;
	private readonly recoveryService: AssetRecoveryService;
	private readonly transport: BeignetFundingTransport;
	private readonly outgoing = new Map<string, Promise<Buffer>>();
	private readonly confirming = new Map<string, Promise<void>>();
	private readonly now: () => bigint;
	private stopped = false;

	constructor(
		private readonly node: IAssetNode,
		private readonly wallet: AssetLightningWallet,
		private readonly store: lightning.LightningStore,
		private readonly payments: AssetPayments,
		private readonly options: AssetLightningStartOptions,
		private readonly onClose: () => void = () => undefined
	) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.transport = new BeignetFundingTransport(node);
		const accept =
			options.acceptIncoming ??
			userNodeAcceptIncoming(() => this.funding.list());
		this.funding = new lightning.FundingController({
			store,
			transport: this.transport,
			now: this.now,
			verification: this.verification(),
			acceptIncoming: async (
				proposal
			): Promise<false | lightning.IncomingFundingAcceptance> => {
				if (!(await accept(proposal))) return false;
				const features = this.findChannel(proposal.pendingChannelId)
					? lightning.negotiateAssetFeatures(
							node.getPeerCustomRecords(hex(proposal.peer))
						)
					: this.requirePeer(proposal.peer);
				await this.prepareDestination(
					proposal.pendingChannelId,
					proposal.assets
				);
				return features;
			},
			onError: (error): void => this.options.onError?.(error)
		});
		this.funding.start();
		this.fundingWallet = new lightning.FundingWallet({
			funding: this.funding,
			stateStore: store,
			keyRing: wallet.keys,
			signer: wallet.keys,
			wallet: wallet.anchor,
			chain: wallet.chain,
			stores: wallet.stores,
			verifierContext: wallet.freighter.verifierContext(),
			lock: wallet.lock,
			network: wallet.network
		});
		const allocations = wallet.anchor.noAssetAllocations?.bind(wallet.anchor);
		const recovery: AssetRecoveryOptions = {
			node,
			chain: wallet.chain,
			freighter: wallet.freighter,
			stores: wallet.stores,
			store,
			verifier: wallet.freighter.verifierContext(),
			getTransaction: wallet.chain.getTransaction?.bind(wallet.chain),
			noAssetAllocations: allocations
				? async (transaction): Promise<tapsend.Allocation[]> =>
						allocations(transaction)
				: undefined,
			resolveOwnership: async (
				channelId,
				assetId,
				scriptKey,
				anchorKey
			): Promise<tapfreighter.Ownership | undefined> =>
				this.ownership(channelId, assetId, scriptKey, anchorKey),
			onError: (_id, error): void => this.options.onError?.(error)
		};
		this.recoveryService = new AssetRecoveryService(recovery);
		this.recovery = {
			resume: (channelId) => this.recover(channelId)
		};
		this.hooks = {
			resolveIncoming: (peer, id) => {
				const state = this.flow(id);
				if (
					this.stopped ||
					!state ||
					state.initiator ||
					!state.terms.peer.equals(unhex(peer)) ||
					state.phase !== 'accepted'
				)
					return undefined;
				return this.fundingDescriptor(state);
			},
			beforeAccept: (channel, peer) => this.negotiate(channel, peer),
			beforeFundingCreated: async (channel, peer) => {
				this.active();
				const id = channel.getFullState().temporaryChannelId;
				await this.funding.waitForPhase(id, fundingPhases, 115_000);
				const state = this.funding.get(id);
				if (!state.terms.peer.equals(unhex(peer)))
					fail('the peer of the asset funding changed');
				this.node.setAuxiliaryFundingData(peer, id, this.channelData(state));
			},
			onAccepted: (channel, peer) => {
				void this.negotiate(channel, peer)
					.then(() =>
						this.finishOutgoing(channel.getFullState().temporaryChannelId)
					)
					.catch((error) => this.options.onError?.(error));
			}
		};
	}

	private verification(
		histories?: Map<string, proof.File>,
		groups?: proof.File[]
	): lightning.FundingVerification {
		const resolver = this.options.groupProofResolver;
		return {
			context: this.wallet.freighter.verifierContext(),
			fetchProvenance: histories
				? async (input: proof.Proof): Promise<proof.File> =>
						histories.get(lightning.fundingInputKey(input)) ??
						fail('the stored provenance of a funding input is missing')
				: this.options.fetchProvenance,
			resolveGroupProof: resolver
				? async (key: Buffer): Promise<proof.File> =>
						proof.decodeFile(await resolver(hex(key)))
				: undefined,
			...(groups ? { groupProofs: groups } : {})
		};
	}

	private emit(event: AssetLightningEvent): void {
		const listener = this.options.onEvent;
		if (!listener) return;
		setImmediate(() => {
			try {
				listener(event);
			} catch (error) {
				this.options.onError?.(error);
			}
		});
	}

	/** Says that an open or a channel changed, with the phase it is in now. */
	private announce(
		id: Buffer,
		extra: { phase?: 'cancelled' | 'closing'; error?: string } = {}
	): void {
		const phase = extra.phase ?? this.flow(id)?.phase;
		const channelId = this.findChannel(id)?.getFullState().channelId;
		this.emit({
			type: 'channel',
			pendingChannelId: Buffer.from(id),
			...(channelId ? { channelId: Buffer.from(channelId) } : {}),
			...(phase ? { phase } : {}),
			...(extra.error ? { error: extra.error } : {})
		});
	}

	/** Turns the end of an asset HTLC into the event a host looks again on. */
	htlcResolved(outcome: AssetHtlcOutcome): void {
		if (this.stopped) return;
		if (outcome.direction === 'sent') {
			const view = this.payment(outcome.paymentHash);
			this.emit({
				type: 'payment',
				paymentHash: outcome.paymentHash,
				status: outcome.outcome === 'settled' ? 'complete' : 'failed',
				assetAmount: outcome.assetAmount,
				channelId: outcome.channelId,
				...(view?.feeMsat === undefined ? {} : { feeMsat: view.feeMsat }),
				...(view?.failure ? { failure: view.failure } : {})
			});
		} else if (
			outcome.outcome === 'settled' &&
			this.payments.invoices.get(outcome.paymentHash)
		)
			this.emit({
				type: 'invoice',
				paymentHash: outcome.paymentHash,
				status: 'paid',
				assetAmount: outcome.assetAmount,
				channelId: outcome.channelId
			});
	}

	private active(): void {
		if (this.stopped)
			fail(
				'the asset Lightning service was closed',
				BeignetLightningErrorCode.NotReady
			);
	}

	private flow(id: Buffer): lightning.FundingSnapshot | undefined {
		return this.funding
			.list()
			.find((flow) => flow.terms.pendingChannelId.equals(id));
	}

	private walletFlow(id: Buffer): lightning.FundingWalletSnapshot | undefined {
		return this.fundingWallet
			.list()
			.find((flow) => flow.terms.pendingChannelId.equals(id));
	}

	private read(key: string): string | undefined {
		return this.store.transaction((tx) => tx.get(prefix + key));
	}

	private row<T>(key: string): T | undefined {
		const raw = this.read(key);
		if (raw === undefined) return undefined;
		try {
			return JSON.parse(raw) as T;
		} catch {
			return undefined;
		}
	}

	private write(key: string, value: unknown): void {
		const text = JSON.stringify(value);
		this.store.transaction((tx) => {
			if (tx.get(prefix + key) !== text) tx.put(prefix + key, text);
		});
	}

	private registerDestination(id: Buffer, channelId: Buffer): void {
		this.store.transaction((tx) => {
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

	/** The wallet's keys for an output of a closed channel, when it is one of ours. */
	private ownership(
		channelId: Buffer,
		assetId: Buffer,
		scriptKey: Buffer,
		anchorKey: Buffer
	): tapfreighter.Ownership | undefined {
		const ids = this.store.transaction((tx) => {
			const current = tx.get(prefix + 'channel/' + hex(channelId));
			const history = JSON.parse(
				tx.get(prefix + 'destinations/' + hex(channelId)) ?? '[]'
			) as string[];
			return [...new Set([...(current ? [current] : []), ...history])];
		});
		for (const pending of ids) {
			const destination = this.destination(unhex(pending));
			const script = destination.scripts.find(
				(item) => item.assetId === hex(assetId)
			);
			if (
				script &&
				tapgarden.bip86ScriptKey(unhex(script.key.pubKey)).equals(scriptKey) &&
				unhex(destination.anchor.pubKey).equals(anchorKey)
			)
				return {
					scriptKey: descriptor(script.key),
					anchorKey: descriptor(destination.anchor)
				};
		}
		return undefined;
	}

	private destination(id: Buffer): Destination {
		const value = this.row<Destination>('destination/' + hex(id));
		if (!value) return fail('the channel has no stored close destination');
		if (
			value.version !== 1 ||
			value.pendingChannelId !== hex(id) ||
			typeof value.btc !== 'string' ||
			!value.scripts?.length
		)
			return fail('the stored close destination does not read back');
		return value;
	}

	/**
	 * Derives, once per channel and before anything is negotiated, the keys a
	 * close pays to: the wallet's own taproot key for the Bitcoin, and keys
	 * of the asset key ring for the anchor and each asset.
	 */
	private async prepareDestination(
		id: Buffer,
		balances: readonly lightning.AssetBalance[]
	): Promise<void> {
		if (this.read('destination/' + hex(id)) !== undefined) {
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
				fail('the assets of the pending channel changed');
			return;
		}
		const derive = async (): Promise<tapgarden.KeyRecord> =>
			keyRecord(
				await this.wallet.keys.deriveNextKey(
					tapgarden.TAPROOT_ASSETS_KEY_FAMILY
				)
			);
		const destination: Destination = {
			version: 1,
			pendingChannelId: hex(id),
			btc: hex(await this.wallet.anchor.taprootInternalKey()),
			anchor: await derive(),
			scripts: []
		};
		for (const balance of balances)
			destination.scripts.push({
				assetId: hex(balance.assetId),
				key: await derive()
			});
		this.store.transaction((tx) => {
			const key = prefix + 'destination/' + hex(id);
			if (tx.get(key) === undefined) tx.put(key, JSON.stringify(destination));
		});
	}

	private shutdown(id: Buffer): tapchannelmsg.AuxShutdownMsg {
		const value = this.destination(id);
		return {
			btcInternalKey: unhex(value.btc),
			assetInternalKey: unhex(value.anchor.pubKey),
			scriptKeys: new Map(
				value.scripts.map((item) => [
					item.assetId,
					tapgarden.bip86ScriptKey(unhex(item.key.pubKey))
				])
			)
		};
	}

	private channelData(state: lightning.FundingSnapshot): Buffer {
		return encodeAssetFunding({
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
	): IAuxiliaryFundingDescriptor {
		if (!state.fundingRoot)
			return fail('the peer has not accepted the funding assets');
		const amount = lightning.sumAssetBalances(state.terms.assets);
		return {
			temporaryChannelId: state.terms.pendingChannelId,
			fundingTaprootMerkleRoot: state.fundingRoot,
			channelData: this.channelData(state),
			localBalance: state.initiator ? amount : 0n,
			remoteBalance: state.initiator ? 0n : amount
		};
	}

	/** Binds the asset funding to the keys the two nodes agreed for the channel. */
	private async negotiate(channel: IAssetChannel, peer: string): Promise<void> {
		this.active();
		const state = channel.getFullState();
		const id = state.temporaryChannelId,
			flow = this.funding.get(id);
		if (!flow.terms.peer.equals(unhex(peer)))
			fail('the peer of the channel is not the peer of its asset funding');
		try {
			await this.options.validateAcceptedChannel?.({
				peer: unhex(peer),
				temporaryChannelId: Buffer.from(id),
				initiator: flow.initiator,
				localConfig: { ...state.localConfig },
				remoteConfig: { ...state.remoteConfig }
			});
		} catch (error) {
			await this.funding.failNegotiation(id, message(error));
			throw error;
		}
		const pubkeys = channel.getFundingPubkeys();
		if (!pubkeys || !flow.fundingRoot)
			return fail('the funding keys or the asset root are missing');
		const script = scripts().createTaprootFundingScript(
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

	private findChannel(id: Buffer): IAssetChannel | undefined {
		return (
			this.node
				.listChannels()
				.map((info) => this.node.getRawChannel(info.channelId))
				.find((channel) =>
					channel?.getFullState().temporaryChannelId.equals(id)
				) ?? undefined
		);
	}

	private connected(peer: Buffer): boolean {
		const key = hex(peer);
		return this.node
			.listPeers()
			.some((item) => item.pubkey === key && !!item.remoteInit);
	}

	/** The features agreed with a connected peer that takes asset channels. */
	private requirePeer(peer: Buffer): lightning.AssetChannelFeatures {
		if (!this.connected(peer))
			fail('the peer is not connected', BeignetLightningErrorCode.PeerOffline);
		try {
			const features = lightning.negotiateAssetFeatures(
				this.node.getPeerCustomRecords(hex(peer))
			);
			this.node.getAuxiliaryHtlcMode(hex(peer));
			return features;
		} catch (error) {
			return refuse(
				BeignetLightningErrorCode.PeerUnsupported,
				'the peer does not take asset channels',
				error
			);
		}
	}

	/** Whether the peer is connected and its features allow an asset channel. */
	peerSupports(peer: Buffer): boolean {
		this.active();
		try {
			this.requirePeer(peer);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * What opening such a channel would cost in miner fee, from the asset
	 * outputs the wallet holds now. Nothing is selected, reserved or written,
	 * so the transaction an open builds can differ: `maxFee` bounds that one.
	 */
	async quoteFunding(request: {
		assets: readonly lightning.AssetBalance[];
		groupKey?: Buffer;
		fundingSatoshis: bigint;
		feeRate: number;
	}): Promise<AssetFundingQuote> {
		this.active();
		if (
			typeof request.fundingSatoshis !== 'bigint' ||
			request.fundingSatoshis <= 0n ||
			typeof request.feeRate !== 'number' ||
			!Number.isFinite(request.feeRate) ||
			request.feeRate <= 0 ||
			!request.assets?.length
		)
			fail('invalid funding quote request', BeignetLightningErrorCode.Invalid);
		const records = await this.wallet.stores.assets.listAssets();
		const anchors = new Set<string>();
		for (const wanted of request.assets) {
			let remaining = wanted.amount;
			const held = records
				.filter(
					(record) =>
						record.assetId === hex(wanted.assetId) &&
						!record.spent &&
						!record.spentExternally &&
						!record.reservedBy &&
						!record.watchOnly
				)
				.sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1));
			for (const record of held) {
				if (remaining <= 0n) break;
				anchors.add(record.anchorOutPoint);
				remaining -= BigInt(record.amount);
			}
			if (remaining > 0n)
				throw new TapError(
					BeignetErrorCode.Funding,
					'the wallet does not hold that much of the asset unreserved'
				);
		}
		// Taproot key spends for the asset anchors, two inputs of the Bitcoin
		// wallet for the channel's sats and the fee, and three outputs: the
		// channel, the asset change and the Bitcoin change.
		const vsize = 11 + 58 * anchors.size + 2 * 68 + 3 * 43;
		const reserve = request.fundingSatoshis / 100n;
		return {
			feeSatoshis: BigInt(Math.ceil(vsize * request.feeRate)),
			vsize,
			reserveSatoshis: reserve > 546n ? reserve : 546n
		};
	}

	/**
	 * Opens an asset channel under the ID the host chose, and resolves once
	 * the engine holds the signed funding transaction and is publishing it.
	 * Calling it again with the same ID and terms carries the same open on
	 * from where it stopped, with the inputs it already selected.
	 *
	 * An open that fails before the wallet signed is cancelled here and its
	 * inputs released; start again under a new ID. After signing nothing is
	 * released: `resume()` carries the open on, and `channels()` shows it.
	 */
	async openChannel(
		request: OpenAssetChannel
	): Promise<{ pendingChannelId: Buffer; channelId: Buffer }> {
		this.active();
		const node = this.node;
		const id = request.pendingChannelId;
		if (!Buffer.isBuffer(id) || id.length !== 32)
			fail(
				'pendingChannelId must be 32 bytes',
				BeignetLightningErrorCode.Invalid
			);
		const existing = this.flow(id);
		const features =
			existing && this.findChannel(id)
				? existing.terms
				: this.requirePeer(request.peer);
		const push = (request.pushMsat ?? 0n).toString();
		this.store.transaction((tx) => {
			const key = prefix + 'push/' + hex(id);
			const previous = tx.get(key);
			if (previous !== undefined && previous !== push)
				fail('the push amount of the pending channel changed');
			tx.put(key, push);
		});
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
			!lightning
				.encodeHtlc({ balances: [...terms.assets] })
				.equals(lightning.encodeHtlc({ balances: [...request.assets] }))
		)
			fail('the terms of the pending channel changed');
		const timeout = request.timeoutMs ?? 120_000;
		try {
			await this.fundingWallet.prepare({
				terms,
				feeRate: request.feeRate,
				fundingSatoshis: request.fundingSatoshis,
				...(request.maxFee === undefined ? {} : { maxFee: request.maxFee })
			});
			await this.funding.waitForPhase(
				id,
				['accepted', 'negotiated', ...fundingPhases],
				timeout
			);
			this.announce(id);
			if (!this.findChannel(id))
				node.openAuxiliaryChannel(
					hex(request.peer),
					request.fundingSatoshis,
					this.fundingDescriptor(this.funding.get(id)),
					request.pushMsat ?? 0n
				);
			await this.funding.waitForPhase(
				id,
				['negotiated', ...fundingPhases],
				timeout
			);
			return { pendingChannelId: id, channelId: await this.finishOutgoing(id) };
		} catch (error) {
			// A refusal, or a failure before the peer was asked, ends the open:
			// nothing is signed, so the inputs go back. A timeout or a lost
			// connection keeps the flow for the next resume.
			const phase = this.flow(id)?.phase;
			const over =
				phase === undefined || phase === 'rejected' || phase === 'failed';
			const wallet = this.walletFlow(id);
			if (over && wallet && !wallet.signedAnchor) {
				if (wallet.stage !== 'cancelled') await this.fundingWallet.cancel(id);
				this.announce(id, { error: message(error) });
			}
			if (codeOf(error) === lightning.FundingErrorCode.Rejected)
				refuse(
					BeignetLightningErrorCode.FundingRejected,
					`the channel was turned down: ${message(error)}`,
					error
				);
			if (codeOf(error) === lightning.FundingErrorCode.Expired)
				refuse(
					BeignetLightningErrorCode.Timeout,
					'the peer did not answer in time',
					error
				);
			throw error;
		}
	}

	private finishOutgoing(id: Buffer): Promise<Buffer> {
		const prior = this.outgoing.get(hex(id));
		if (prior) return prior;
		const task = (async (): Promise<Buffer> => {
			const channel = this.findChannel(id);
			if (!channel) return fail('the engine no longer holds the channel open');
			const current = channel.getFullState();
			if (current.channelId && current.fundingTxid) return current.channelId;
			const funded = await this.fundingWallet.fund(id);
			if (!funded.signedAnchor)
				return fail('the signed funding transaction is missing');
			const channelId = this.node.fundAuxiliaryChannel(
				hex(funded.terms.peer),
				id,
				proof.encodeTx(funded.signedAnchor).toString('hex'),
				0,
				this.channelData(this.funding.get(id))
			);
			this.store.transaction((tx) =>
				tx.put(prefix + 'channel/' + hex(channelId), hex(id))
			);
			this.announce(id);
			return channelId;
		})();
		this.outgoing.set(hex(id), task);
		void task
			.finally(() => this.outgoing.delete(hex(id)))
			.catch(() => {
				// The caller of the open receives the failure.
			});
		return task;
	}

	/**
	 * Carries every unfinished open on after a restart or a reconnection,
	 * publishes again a signed funding that has not confirmed, confirms the
	 * ones that have, and notes each channel's balances. One look, with no
	 * timer left running: run it when the node comes up and on each new
	 * block. It does not bring assets back: see `recovery.resume()`.
	 */
	async resume(): Promise<void> {
		this.active();
		this.payments.reconcileReservations();
		this.pruneQuotes();
		for (const info of this.payments.listChannels()) this.remember(info);
		for (const peer of new Set(
			this.funding.list().map((flow) => hex(flow.terms.peer))
		)) {
			try {
				await this.funding.resume(unhex(peer));
			} catch (error) {
				this.options.onError?.(error);
			}
		}
		for (const flow of this.funding.list()) {
			const id = flow.terms.pendingChannelId;
			try {
				await this.resumeFlow(flow);
			} catch (error) {
				this.options.onError?.(error);
				this.announce(id, { error: message(error) });
			}
		}
	}

	private async resumeFlow(flow: lightning.FundingSnapshot): Promise<void> {
		const id = flow.terms.pendingChannelId;
		const channel = this.findChannel(id);
		if (!channel) {
			if (!flow.initiator || flow.phase !== 'accepted') return;
			const wallet = this.walletFlow(id);
			if (!wallet || wallet.stage === 'cancelled') return;
			// The peer may hold a copy of a signed funding transaction. Without
			// the channel it funds there is nothing to open again, and nothing
			// may be released: `channels()` reports it as missing.
			if (wallet.signedAnchor)
				return fail('a signed asset funding has no channel in the engine');
			const push = this.read('push/' + hex(id));
			if (push === undefined)
				return fail('the push amount of the pending channel is missing');
			if (!this.connected(flow.terms.peer)) return;
			await this.fundingWallet.prepare({
				terms: wallet.terms,
				feeRate: wallet.feeRate,
				fundingSatoshis: wallet.fundingSatoshis,
				...(wallet.maxFee === undefined ? {} : { maxFee: wallet.maxFee })
			});
			if (!this.findChannel(id))
				this.node.openAuxiliaryChannel(
					hex(flow.terms.peer),
					wallet.fundingSatoshis,
					this.fundingDescriptor(flow),
					BigInt(push)
				);
			return;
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
			return;
		if (
			flow.initiator &&
			['negotiated', 'funding-created'].includes(flow.phase) &&
			!state.fundingTxid
		)
			void this.finishOutgoing(id).catch((error) =>
				this.options.onError?.(error)
			);
		if (
			state.channelId &&
			state.fundingTxid &&
			state.remoteCommitmentSignature &&
			flow.fundingOutputs.length &&
			flow.phase !== 'active'
		) {
			// Signed and safe to publish, and not confirmed yet: the same bytes
			// go out again, so a funding the node never got out is not left.
			if (flow.initiator)
				await this.rebroadcastFunding(id).catch((error) =>
					this.options.onError?.(error)
				);
			void this.confirmChannel(id).catch((error) =>
				this.options.onError?.(error)
			);
		}
	}

	/**
	 * Waits for the funding of a channel to confirm, then stores its proofs:
	 * the wallet's own record of what it spent, the provenance of the funded
	 * assets, and what recovery needs after a close.
	 */
	confirmChannel(id: Buffer): Promise<void> {
		this.active();
		const existing = this.confirming.get(hex(id));
		if (existing) return existing;
		const task = this.confirmFunding(id);
		this.confirming.set(hex(id), task);
		void task
			.finally(() => this.confirming.delete(hex(id)))
			.catch(() => {
				// The caller receives the failure.
			});
		return task;
	}

	/** Stores the peer's first commitment with the flow, once the engine holds it. */
	private async markCommitted(
		id: Buffer,
		state: IChannelState | undefined
	): Promise<void> {
		if (
			this.funding.get(id).commitmentState ||
			!state?.channelId ||
			!state.fundingTxid ||
			!state.remoteCommitmentSignature
		)
			return;
		await this.funding.markPeerCommitted(id, {
			anchorTxId: state.fundingTxid,
			commitmentState: Buffer.from(
				JSON.stringify(
					native.storage.serializeChannelState(
						state as unknown as native.channel.IChannelState
					)
				)
			)
		});
	}

	private async confirmFunding(id: Buffer): Promise<void> {
		const flow = this.funding.get(id),
			state = this.findChannel(id)?.getFullState();
		if (
			!state?.channelId ||
			!state.fundingTxid ||
			!state.remoteCommitmentSignature
		)
			return fail('the peer has not signed the first commitment yet');
		const channelId = state.channelId;
		await this.markCommitted(id, state);
		this.registerDestination(id, channelId);
		if (flow.initiator) await this.fundingWallet.confirm(id);
		await confirmAssetFunding({
			chain: this.wallet.chain,
			verification: this.verification(
				this.funding.provenance(id),
				this.funding.groupProvenance(id)
			),
			controller: this.funding,
			pendingChannelId: id,
			channelId,
			freighter: this.wallet.freighter,
			recovery: this.recoveryService
		});
		this.announce(id);
	}

	/**
	 * Publishes the signed funding transaction of an open again, and resolves
	 * to its ID. Allowed only once the peer's signature on the first
	 * commitment is held: before that, the funds of a confirmed funding could
	 * not be taken back out. The bytes are the ones first signed.
	 */
	async rebroadcastFunding(pendingChannelId: Buffer): Promise<string> {
		this.active();
		if (!this.flow(pendingChannelId))
			fail(
				'no channel open is on record under this ID',
				BeignetLightningErrorCode.UnknownChannel
			);
		await this.markCommitted(
			pendingChannelId,
			this.findChannel(pendingChannelId)?.getFullState()
		);
		let txid = '';
		// Refused by the controller unless the peer's commitment is stored.
		await this.funding.broadcast(pendingChannelId, async (transaction) => {
			txid = displayTxid(proof.txid(transaction));
			await this.wallet.anchor.broadcast(transaction);
		});
		return txid;
	}

	/**
	 * Gives an open up and releases what it had set aside. Resolves to true
	 * when nothing is left of it, also for an ID never seen, and to false
	 * once the funding transaction is signed: from then on it stays.
	 */
	async cancelChannel(pendingChannelId: Buffer): Promise<boolean> {
		this.active();
		const wallet = this.walletFlow(pendingChannelId);
		if (wallet?.signedAnchor) return false;
		if (wallet && wallet.stage !== 'cancelled')
			await this.fundingWallet.cancel(pendingChannelId);
		const flow = this.flow(pendingChannelId);
		try {
			if (flow && ['receiving', 'awaiting-ack'].includes(flow.phase))
				await this.funding.reject(pendingChannelId, 'cancelled');
			else if (flow?.phase === 'accepted')
				await this.funding.failNegotiation(pendingChannelId, 'cancelled');
		} catch (error) {
			// The inputs are released either way; the flow runs out by itself.
			this.options.onError?.(error);
		}
		if (wallet || flow) this.announce(pendingChannelId, { phase: 'cancelled' });
		return true;
	}

	/** Notes what a channel looks like now, for the list once the engine drops it. */
	private remember(info: IAuxiliaryChannelInfo): void {
		const pending = info.temporaryChannelId;
		const flow = this.flow(pending);
		const state = this.node.getRawChannel(info.channelId)?.getFullState();
		const data = decodeAssetFunding(info.channelData).channel;
		const seen: LastSeen = {
			version: 1,
			pendingChannelId: hex(pending),
			peer: info.peerPubkey,
			initiator:
				flow?.initiator ??
				(state as { isInitiator?: boolean } | undefined)?.isInitiator ??
				false,
			fundingSatoshis: (state?.fundingSatoshis ?? 0n).toString(),
			...(state
				? {
						reserveSatoshis: state.localConfig.channelReserveSatoshis.toString()
					}
				: {}),
			...(state?.fundingTxid
				? { fundingTxid: displayTxid(state.fundingTxid) }
				: {}),
			assets: data.fundedAssets.map((output) => ({
				assetId: hex(output.assetId),
				amount: output.amount.toString()
			})),
			...(data.groupKey ? { groupKey: hex(data.groupKey) } : {}),
			decimalDisplay: data.decimalDisplay,
			local: info.localAssetBalance.toString(),
			remote: info.remoteAssetBalance.toString(),
			state: String(info.state)
		};
		this.write('last/' + hex(info.channelId), seen);
	}

	/** Local units of quote reservations whose HTLC the channel does not hold yet. */
	private reserved(info: IAuxiliaryChannelInfo): bigint {
		const scope = `${hex(info.channelId)}:${native.channel.HtlcDirection.OFFERED}:`;
		let total = 0n;
		for (const quote of this.payments.quotes.list())
			for (const reservation of quote.reservations)
				if (
					reservation.state === 'reserved' &&
					reservation.circuit.startsWith(scope) &&
					BigInt(reservation.circuit.slice(scope.length)) >=
						info.nextLocalHtlcId
				)
					total += BigInt(reservation.assetAmount);
		return total;
	}

	/** The on-chain records an open of this wallet's still holds, if any. */
	private reservation(
		wallet: lightning.FundingWalletSnapshot | undefined
	): Pick<AssetChannelView, 'fundingReservation' | 'fundingInputs'> {
		if (
			!wallet ||
			wallet.stage === 'confirmed' ||
			wallet.stage === 'cancelled' ||
			!wallet.inputs.length
		)
			return {};
		const sums = new Map<string, bigint>();
		for (const record of wallet.inputs)
			sums.set(
				record.assetId,
				(sums.get(record.assetId) ?? 0n) + BigInt(record.amount)
			);
		return {
			fundingReservation: `funding:${hex(wallet.terms.pendingChannelId)}`,
			fundingInputs: [...sums].map(([assetId, amount]) => ({
				assetId: unhex(assetId),
				amount
			}))
		};
	}

	/**
	 * Every asset channel, every unfinished open whichever side began it,
	 * and every closed channel still on record. `engine` says whether the
	 * node holds each one.
	 */
	channels(): AssetChannelView[] {
		this.active();
		const statuses = this.recoveryService.statuses();
		const wallets = new Map(
			this.fundingWallet
				.list()
				.map((flow) => [hex(flow.terms.pendingChannelId), flow])
		);
		const flows = new Map(
			this.funding
				.list()
				.map((flow) => [hex(flow.terms.pendingChannelId), flow])
		);
		const views: AssetChannelView[] = [];
		const listed = new Set<string>();
		const held = new Set<string>();
		const balances = (
			assets: { assetId: Buffer; amount: bigint }[],
			local: bigint,
			remote: bigint
		): AssetChannelView['assets'] =>
			assets.length === 1 ? [{ ...assets[0], local, remote }] : assets;
		for (const info of this.payments.listChannels()) {
			const pending = hex(info.temporaryChannelId);
			const flow = flows.get(pending);
			const wallet = wallets.get(pending);
			const state = this.node.getRawChannel(info.channelId)?.getFullState();
			const data = decodeAssetFunding(info.channelData).channel;
			const signed = wallet?.signedAnchor ?? flow?.signedAnchor;
			const status = statuses.get(hex(info.channelId));
			listed.add(pending);
			held.add(hex(info.channelId));
			views.push({
				pendingChannelId: Buffer.from(info.temporaryChannelId),
				channelId: Buffer.from(info.channelId),
				peer: unhex(info.peerPubkey),
				initiator:
					flow?.initiator ??
					(state as { isInitiator?: boolean } | undefined)?.isInitiator ??
					false,
				phase: flow?.phase ?? 'active',
				engine: 'held',
				signed: !!signed || !!state?.fundingTxid,
				committed:
					!!flow?.commitmentState || !!state?.remoteCommitmentSignature,
				confirmed: flow ? flow.phase === 'active' : true,
				...(state?.fundingTxid
					? { fundingTxid: displayTxid(state.fundingTxid) }
					: {}),
				state: String(info.state),
				fundingSatoshis: state?.fundingSatoshis ?? 0n,
				...(state
					? { reserveSatoshis: state.localConfig.channelReserveSatoshis }
					: {}),
				assets: balances(
					data.fundedAssets.map((output) => ({
						assetId: Buffer.from(output.assetId),
						amount: output.amount
					})),
					info.localAssetBalance,
					info.remoteAssetBalance
				),
				...(data.groupKey ? { groupKey: Buffer.from(data.groupKey) } : {}),
				decimalDisplay: data.decimalDisplay,
				localAssetBalance: info.localAssetBalance,
				remoteAssetBalance: info.remoteAssetBalance,
				reserved: info.state === NORMAL ? this.reserved(info) : 0n,
				...this.reservation(wallet),
				recovery:
					status ??
					(info.state === CLOSED || info.state === FORCE_CLOSED
						? 'pending'
						: 'none'),
				...(flow?.error ? { error: flow.error } : {})
			});
		}
		const last = prefix + 'last/';
		for (const key of this.store.transaction((tx) => tx.keys(last))) {
			const id = key.slice(last.length);
			const seen = this.row<LastSeen>('last/' + id);
			if (!seen || seen.version !== 1 || held.has(id)) continue;
			listed.add(seen.pendingChannelId);
			const flow = flows.get(seen.pendingChannelId);
			// Closed, when it was last seen closing or a close is on record.
			// Otherwise the engine held it open and no longer has it.
			const over = closingStates.includes(seen.state) || statuses.has(id);
			views.push({
				pendingChannelId: unhex(seen.pendingChannelId),
				channelId: unhex(id),
				peer: unhex(seen.peer),
				initiator: seen.initiator,
				phase: flow?.phase ?? 'active',
				engine: over ? 'absent' : 'missing',
				signed: true,
				committed: true,
				confirmed: flow ? flow.phase === 'active' : true,
				...(seen.fundingTxid ? { fundingTxid: seen.fundingTxid } : {}),
				...(over
					? { state: seen.state === FORCE_CLOSED ? FORCE_CLOSED : CLOSED }
					: {}),
				fundingSatoshis: BigInt(seen.fundingSatoshis),
				...(seen.reserveSatoshis === undefined
					? {}
					: { reserveSatoshis: BigInt(seen.reserveSatoshis) }),
				assets: balances(
					seen.assets.map((item) => ({
						assetId: unhex(item.assetId),
						amount: BigInt(item.amount)
					})),
					BigInt(seen.local),
					BigInt(seen.remote)
				),
				...(seen.groupKey ? { groupKey: unhex(seen.groupKey) } : {}),
				decimalDisplay: seen.decimalDisplay,
				localAssetBalance: BigInt(seen.local),
				remoteAssetBalance: BigInt(seen.remote),
				reserved: 0n,
				recovery: over
					? (statuses.get(id) ??
						(BigInt(seen.local) > 0n ? 'pending' : 'complete'))
					: 'none'
			});
		}
		for (const [pending, flow] of flows) {
			if (listed.has(pending)) continue;
			const id = flow.terms.pendingChannelId;
			const wallet = flow.initiator ? wallets.get(pending) : undefined;
			const state = this.findChannel(id)?.getFullState();
			const signed = wallet?.signedAnchor ?? flow.signedAnchor;
			const total = lightning.sumAssetBalances(flow.terms.assets);
			const local = flow.initiator ? total : 0n;
			views.push({
				pendingChannelId: Buffer.from(id),
				...(state?.channelId
					? { channelId: Buffer.from(state.channelId) }
					: {}),
				peer: Buffer.from(flow.terms.peer),
				initiator: flow.initiator,
				phase: flow.phase,
				// From `negotiated` on the engine held a channel for the open.
				engine: state
					? 'held'
					: flow.phase === 'negotiated' || fundingPhases.includes(flow.phase)
						? 'missing'
						: 'absent',
				signed: !!signed,
				committed: !!flow.commitmentState || !!state?.remoteCommitmentSignature,
				confirmed: flow.phase === 'active',
				...(signed ? { fundingTxid: displayTxid(proof.txid(signed)) } : {}),
				...(state ? { state: String(state.state) } : {}),
				fundingSatoshis:
					state?.fundingSatoshis ?? wallet?.fundingSatoshis ?? 0n,
				...(state
					? { reserveSatoshis: state.localConfig.channelReserveSatoshis }
					: {}),
				assets: balances(
					flow.terms.assets.map((item) => ({
						assetId: Buffer.from(item.assetId),
						amount: item.amount
					})),
					local,
					total - local
				),
				...(flow.terms.groupKey
					? { groupKey: Buffer.from(flow.terms.groupKey) }
					: {}),
				decimalDisplay: flow.terms.decimalDisplay ?? 0,
				localAssetBalance: local,
				remoteAssetBalance: total - local,
				reserved: 0n,
				...this.reservation(wallet),
				recovery: 'none',
				...(flow.error ? { error: flow.error } : {})
			});
		}
		return views;
	}

	/**
	 * Drops a closed or missing channel the engine does not hold from the
	 * list. Refused, with false, while the engine holds it or assets of it
	 * are still coming back.
	 */
	forgetChannel(channelId: Buffer): boolean {
		this.active();
		const id = hex(channelId);
		const view = this.channels().find((item) =>
			item.channelId?.equals(channelId)
		);
		if (!view || view.engine === 'held' || view.recovery === 'pending')
			return false;
		this.store.transaction((tx) => tx.remove(prefix + 'last/' + id));
		return true;
	}

	/**
	 * Asks the engine to close a channel, cooperatively or by publishing this
	 * wallet's commitment. Resolves once the engine has been asked. The
	 * Bitcoin is paid to the wallet's own taproot key chosen when the channel
	 * was opened, and the assets to keys of the asset key ring: they come
	 * back through `recovery.resume()` once the close confirms.
	 */
	async closeChannel(request: {
		channelId: Buffer;
		force?: boolean;
	}): Promise<void> {
		this.active();
		const info = this.node.getAuxiliaryChannelInfo(request.channelId);
		if (!info)
			return fail(
				'no asset channel has this channel ID',
				BeignetLightningErrorCode.UnknownChannel
			);
		this.remember(info);
		// The key the channel itself carries for the payout, which is the one
		// the provider answers the peer's shutdown with.
		const script = p2trKey(
			decodeAssetFunding(info.channelData).destination.btcInternalKey
		);
		const result = (await (request.force
			? this.node.forceCloseChannel(request.channelId, script)
			: this.node.closeChannel(request.channelId, script))) as
			{ ok?: boolean; error?: string } | undefined;
		if (result?.ok === false)
			fail(
				result.error ?? 'the engine refused to close the channel',
				BeignetLightningErrorCode.Channel
			);
		this.announce(info.temporaryChannelId, { phase: 'closing' });
	}

	private async recover(channelId?: Buffer): Promise<AssetRecoveryReport[]> {
		this.active();
		const before = this.recoveryService.statuses();
		const reports = await this.recoveryService.resume(channelId);
		for (const [id, status] of this.recoveryService.statuses())
			if (before.get(id) !== status)
				this.emit({ type: 'recovery', channelId: unhex(id), status });
		return reports;
	}

	/** Drops the quotes of invoices and payments whose time has passed. */
	private pruneQuotes(): void {
		const now = this.now();
		this.store.transaction((tx) => {
			for (const scope of ['invoice-quote/', 'pay-quote/'])
				for (const key of tx.keys(prefix + scope)) {
					let expiresAt = 0n;
					try {
						expiresAt = BigInt(
							(JSON.parse(tx.get(key)!) as { expiresAt: string }).expiresAt
						);
					} catch {
						// A row that does not read back is dropped.
					}
					if (expiresAt <= now) tx.remove(key);
				}
			// A payment is kept a week, for the host to read how it ended.
			for (const key of tx.keys(prefix + 'sent/')) {
				let at = 0n;
				try {
					at = BigInt((JSON.parse(tx.get(key)!) as SentRow).at);
				} catch {
					// A row that does not read back is dropped.
				}
				if (at + 604_800n <= now) tx.remove(key);
			}
		});
	}

	private open(asset: rfq.AssetSpecifier): IAuxiliaryChannelInfo[] {
		return this.payments
			.listChannels()
			.filter(
				(info) => info.state === NORMAL && this.payments.matches(info, asset)
			);
	}

	/**
	 * Asks a channel's peer what it gives for `amount` units, for an invoice
	 * of that many. With no `peer`, the channel that can receive the most is
	 * asked. The quote is kept until `createInvoice` uses it or it runs out.
	 */
	async quoteInvoice(params: {
		asset: rfq.AssetSpecifier;
		amount: bigint;
		peer?: Buffer;
		/** How long the invoice is to live, at most. An hour by default. */
		expirySeconds?: number;
	}): Promise<AssetInvoiceQuoteView> {
		this.active();
		if (typeof params.amount !== 'bigint' || params.amount <= 0n)
			fail('invalid invoice amount', BeignetLightningErrorCode.Invalid);
		const able = this.open(params.asset)
			.filter(
				(info) =>
					(!params.peer || info.peerPubkey === hex(params.peer)) &&
					info.remoteAssetBalance >= params.amount
			)
			.sort((a, b) => (a.remoteAssetBalance > b.remoteAssetBalance ? -1 : 1));
		if (!able.length)
			return fail(
				'no open asset channel can receive that much of the asset',
				BeignetLightningErrorCode.InsufficientInbound
			);
		const peer = unhex(able[0].peerPubkey);
		const quote = await this.payments.quoteInvoice({
			peer,
			asset: params.asset,
			amount: params.amount,
			quoteLifetimeSeconds: params.expirySeconds ?? 3600
		});
		this.write('invoice-quote/' + hex(quote.quoteId), {
			peer: hex(peer),
			asset: specifierRow(params.asset),
			amount: params.amount.toString(),
			expiresAt: quote.expiresAt.toString()
		} satisfies InvoiceQuoteRow);
		return {
			quoteId: quote.quoteId,
			peer,
			assetAmount: quote.assetAmount,
			milliSatoshi: quote.milliSatoshi,
			assetRate: quote.rate,
			expiresAt: quote.expiresAt,
			priced: quote.priced
		};
	}

	/**
	 * Makes the invoice a quote of `quoteInvoice` was given for. It lives
	 * `expirySeconds`, or as long as the quote does when that is shorter. A
	 * quote makes one invoice.
	 */
	async createInvoice(params: {
		quoteId: Buffer;
		description?: string;
		expirySeconds?: number;
	}): Promise<AssetInvoiceView> {
		this.active();
		const key = 'invoice-quote/' + hex(params.quoteId);
		const row = this.row<InvoiceQuoteRow>(key);
		if (!row || BigInt(row.expiresAt) <= this.now())
			return fail(
				'the invoice quote is used up or too old: ask for a new one',
				BeignetLightningErrorCode.QuoteExpired
			);
		const invoice = await this.payments.createInvoice({
			peer: unhex(row.peer),
			asset: specifierOf(row.asset),
			amount: BigInt(row.amount),
			quoteId: params.quoteId,
			...(params.description === undefined
				? {}
				: { description: params.description }),
			expirySeconds: params.expirySeconds ?? 3600
		});
		this.store.transaction((tx) => tx.remove(prefix + key));
		return {
			bolt11: invoice.bolt11,
			paymentHash: invoice.paymentHash,
			assetAmount: invoice.assetAmount,
			milliSatoshi: invoice.milliSatoshi,
			expiresAt:
				this.payments.invoices.get(invoice.paymentHash)?.expiresAt ??
				invoice.quote.expiresAt
		};
	}

	/** Every asset invoice kept, with where it stands. */
	invoices(): AssetInvoiceStatusView[] {
		this.active();
		return this.payments.listInvoices().map((invoice) => {
			const kept = this.node.getInvoice(hex(invoice.paymentHash));
			return {
				paymentHash: invoice.paymentHash,
				assetAmount: invoice.amount,
				milliSatoshi: invoice.milliSatoshi,
				expiresAt: invoice.expiresAt,
				status:
					invoice.status === 'settled'
						? 'paid'
						: invoice.status === 'open'
							? 'open'
							: 'expired',
				...(typeof kept?.bolt11 === 'string' ? { bolt11: kept.bolt11 } : {}),
				...(typeof kept?.description === 'string'
					? { description: kept.description }
					: {})
			};
		});
	}

	private refusePaid(paymentHash: Buffer): void {
		const known = this.node.getPayment(paymentHash);
		if (
			known &&
			known.direction === native.node.PaymentDirection.OUTGOING &&
			known.status !== native.node.PaymentStatus.FAILED
		)
			fail(
				'this wallet has paid the invoice, or is paying it',
				BeignetLightningErrorCode.AlreadyPaid
			);
	}

	/**
	 * What paying `invoice` with the asset takes, with nothing sent. The
	 * channel is chosen here unless `channelId` names one: the channel with
	 * the payee first. `amountMsat` is for an invoice that names no amount.
	 */
	async quotePayment(params: {
		invoice: string;
		asset: rfq.AssetSpecifier;
		amountMsat?: bigint;
		channelId?: Buffer;
	}): Promise<AssetPaymentQuoteView> {
		this.active();
		const { invoice, destination } = this.payments.readInvoice(params);
		this.refusePaid(invoice.paymentHash);
		const payee = hex(destination);
		const candidates = this.open(params.asset)
			.filter(
				(info) => !params.channelId || info.channelId.equals(params.channelId)
			)
			.sort((a, b) =>
				(a.peerPubkey === payee) !== (b.peerPubkey === payee)
					? a.peerPubkey === payee
						? -1
						: 1
					: a.localAssetBalance > b.localAssetBalance
						? -1
						: 1
			);
		let failure: unknown = new TapError(
			BeignetLightningErrorCode.InsufficientOutbound,
			'no open asset channel carries this asset'
		);
		for (const info of candidates) {
			try {
				const quote = await this.payments.quotePayment({
					channelId: info.channelId,
					invoice: params.invoice,
					asset: params.asset,
					...(params.amountMsat === undefined
						? {}
						: { amountMsat: params.amountMsat })
				});
				if (quote.assetAmount > info.localAssetBalance)
					fail(
						'the channel holds fewer asset units than the payment takes',
						BeignetLightningErrorCode.InsufficientOutbound
					);
				this.write('pay-quote/' + hex(quote.quoteId), {
					invoice: params.invoice,
					asset: specifierRow(params.asset),
					channelId: hex(info.channelId),
					...(params.amountMsat === undefined
						? {}
						: { amountMsat: params.amountMsat.toString() }),
					paymentHash: hex(quote.paymentHash),
					assetAmount: quote.assetAmount.toString(),
					expiresAt: quote.expiresAt.toString()
				} satisfies PayQuoteRow);
				return {
					quoteId: quote.quoteId,
					paymentHash: quote.paymentHash,
					peer: quote.peer,
					channelId: quote.channelId,
					assetAmount: quote.assetAmount,
					milliSatoshi: quote.milliSatoshi,
					feeMsat: quote.feeMsat,
					assetRate: quote.rate,
					expiresAt: quote.expiresAt,
					priced: quote.priced
				};
			} catch (error) {
				failure = error;
			}
		}
		throw failure;
	}

	private paymentView(
		info: IPaymentInfo,
		assetAmount: bigint
	): AssetPaymentView {
		const { COMPLETED, FAILED } = native.node.PaymentStatus;
		const fee = (info.route as { totalFeeMsat?: bigint } | undefined)
			?.totalFeeMsat;
		return {
			paymentHash: Buffer.from(info.paymentHash),
			assetAmount,
			status:
				info.status === COMPLETED
					? 'complete'
					: info.status === FAILED
						? 'failed'
						: 'pending',
			...(typeof fee === 'bigint' ? { feeMsat: fee } : {}),
			...(info.status === FAILED
				? { failure: info.failureReason ?? 'the payment failed' }
				: {})
		};
	}

	/**
	 * Pays the invoice a quote of `quotePayment` was given for, and resolves
	 * once the payment is in the engine's hands. Refused before anything is
	 * sent when it would take more than `maxAssetAmount` units, when the
	 * quote is gone, and when the invoice is paid already. A quote pays once.
	 */
	async payInvoice(params: {
		quoteId: Buffer;
		maxAssetAmount: bigint;
	}): Promise<AssetPaymentView> {
		this.active();
		const key = 'pay-quote/' + hex(params.quoteId);
		const row = this.row<PayQuoteRow>(key);
		if (!row || BigInt(row.expiresAt) <= this.now())
			return fail(
				'the payment quote is used up or too old: ask for a new one',
				BeignetLightningErrorCode.QuoteExpired
			);
		const paymentHash = unhex(row.paymentHash);
		this.refusePaid(paymentHash);
		const sent = 'sent/' + row.paymentHash;
		this.write(sent, {
			assetAmount: row.assetAmount,
			channelId: row.channelId,
			at: this.now().toString()
		} satisfies SentRow);
		try {
			const result = await this.payments.payInvoice({
				invoice: row.invoice,
				asset: specifierOf(row.asset),
				channelId: unhex(row.channelId),
				...(row.amountMsat === undefined
					? {}
					: { amountMsat: BigInt(row.amountMsat) }),
				quoteId: params.quoteId,
				maxAssetAmount: params.maxAssetAmount
			});
			this.store.transaction((tx) => {
				tx.remove(prefix + key);
				tx.put(
					prefix + sent,
					JSON.stringify({
						assetAmount: result.assetAmount.toString(),
						channelId: row.channelId,
						at: this.now().toString()
					} satisfies SentRow)
				);
			});
			return this.paymentView(result.payment, result.assetAmount);
		} catch (error) {
			// Nothing of this attempt is in the engine unless it has a record.
			if (!this.node.getPayment(paymentHash))
				this.store.transaction((tx) => tx.remove(prefix + sent));
			throw error;
		}
	}

	/** An asset payment this wallet made, as the engine has it, or undefined. */
	payment(paymentHash: Buffer): AssetPaymentView | undefined {
		this.active();
		const info = this.node.getPayment(paymentHash);
		const row = this.row<SentRow>('sent/' + hex(paymentHash));
		if (
			!info ||
			!row ||
			info.direction !== native.node.PaymentDirection.OUTGOING
		)
			return undefined;
		return this.paymentView(info, BigInt(row.assetAmount));
	}

	/**
	 * Stops the service: its funding flow, its transport and its waits. The
	 * engine hooks that need it fail closed again, and every call refuses
	 * with `ERR_BEIGNET_LN_NOT_READY`. Channels stay enforceable: the
	 * provider belongs to the host, not to the service.
	 */
	close(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.recoveryService.stop();
		this.funding.stop();
		this.transport.close();
		this.onClose();
	}
}
