import {
	lightning,
	proof,
	TapError,
	tapgarden,
	type address,
	type asset,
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
		/**
		 * The transaction that spends an outpoint, with the height of its
		 * block, 0 while unconfirmed, or undefined while nothing spends it.
		 * Without it a funding is never proven unable to confirm.
		 */
		spender?(
			outPoint: asset.OutPoint
		): Promise<{ transaction: proof.MsgTx; height: number } | undefined>;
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
	 * How many confirmations bury a transaction deep enough for this wallet
	 * to take it as final. Six when left out. Give the depth the wallet's
	 * own flows use.
	 */
	confirmationDepth?: number;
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
	/**
	 * The funding phase. A signed funding is never `failed` or `rejected`
	 * here: it shows the furthest phase its records prove. `cancelled` is an
	 * open this wallet gave up before it signed.
	 */
	phase: lightning.FundingPhase | 'cancelled';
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

/** What became of one funding reservation that had no flow on record. */
export interface AssetReservationReport {
	/** The reservation, as the on-chain records name it: `funding:<id hex>`. */
	reservation: string;
	pendingChannelId: Buffer;
	/**
	 * `released`: nothing spent the anchors, and the assets are back among
	 * the on-chain holdings. `moved`: the funding transaction on record
	 * spent them, so they are marked spent and the units are the channel's.
	 * `kept`: left reserved, for the reason given.
	 */
	outcome: 'released' | 'moved' | 'kept';
	/** What the reservation held, summed per asset. */
	assets: { assetId: Buffer; amount: bigint }[];
	channelId?: Buffer;
	fundingTxid?: string;
	/**
	 * For `moved`: the units that went into the funding transaction and not
	 * into the channel. Their outputs are not brought back by this call.
	 */
	change?: { assetId: Buffer; amount: bigint }[];
	reason?: string;
}

/**
 * The most one payment can move of an asset. A payment goes over one
 * channel, so each number is that of the best single channel.
 */
export interface AssetPaymentLimit {
	/** Set for an asset with no group. */
	assetId?: Buffer;
	/** Set for the assets of a group, which one channel carries together. */
	groupKey?: Buffer;
	maxSend: bigint;
	maxReceive: bigint;
	sendChannelId?: Buffer;
	receiveChannelId?: Buffer;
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
	/** Absent in a row written before the status was kept: pending. */
	status?: 'pending' | 'complete' | 'failed';
	feeMsat?: string;
	failure?: string;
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
/** What the funding wallet refuses a fee above `maxFee` with, before it signs. */
const FEE_ABOVE_LIMIT = 'ERR_WALLET_FEE_ABOVE_LIMIT';
const fail = (
	message: string,
	code: BeignetLightningErrorCode = BeignetLightningErrorCode.Funding
): never => refuse(code, message);
const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown): unknown => (error as { code?: unknown })?.code;
const feeOf = (info: IPaymentInfo | undefined): bigint | undefined => {
	const fee = (info?.route as { totalFeeMsat?: bigint } | undefined)
		?.totalFeeMsat;
	return typeof fee === 'bigint' ? fee : undefined;
};

/**
 * Every code `payInvoice` rejects with. Each means that no HTLC left this
 * wallet: once a payment is handed to the engine, `payInvoice` resolves.
 */
export const ASSET_PAYMENT_REFUSALS: readonly BeignetLightningErrorCode[] = [
	BeignetLightningErrorCode.NotReady,
	BeignetLightningErrorCode.Invalid,
	BeignetLightningErrorCode.UnknownChannel,
	BeignetLightningErrorCode.NoQuote,
	BeignetLightningErrorCode.QuoteExpired,
	BeignetLightningErrorCode.PriceBound,
	BeignetLightningErrorCode.InsufficientOutbound,
	BeignetLightningErrorCode.BadInvoice,
	BeignetLightningErrorCode.InvoiceExpired,
	BeignetLightningErrorCode.AmountRequired,
	BeignetLightningErrorCode.AlreadyPaid,
	BeignetLightningErrorCode.Payment
];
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
	/** Opens the host gave up, by pending channel ID: they stop at their next step. */
	private readonly cancelled = new Set<string>();
	private readonly watching = new Set<string>();
	/** Channels a close was asked for here, until the engine says so itself. */
	private readonly closing = new Set<string>();
	private readonly noted = new Set<string>();
	private recoveryKnown?: Map<string, AssetChannelView['recovery']>;
	private readonly now: () => bigint;
	private readonly depth: number;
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
		this.depth = options.confirmationDepth ?? 6;
		if (!Number.isSafeInteger(this.depth) || this.depth < 1)
			fail(
				'confirmationDepth must be a whole number of confirmations',
				BeignetLightningErrorCode.Invalid
			);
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
			resume: (channelId): Promise<AssetRecoveryReport[]> =>
				this.recover(channelId)
		};
		this.hooks = {
			resolveIncoming: (peer, id): IAuxiliaryFundingDescriptor | undefined => {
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
			beforeAccept: (channel, peer): Promise<void> =>
				this.negotiate(channel, peer),
			beforeFundingCreated: async (channel, peer): Promise<void> => {
				this.active();
				const id = channel.getFullState().temporaryChannelId;
				await this.funding.waitForPhase(id, fundingPhases, 115_000);
				const state = this.funding.get(id);
				if (!state.terms.peer.equals(unhex(peer)))
					fail('the peer of the asset funding changed');
				this.node.setAuxiliaryFundingData(peer, id, this.channelData(state));
			},
			onAccepted: (channel, peer): void => {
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

	/**
	 * Takes the end of an asset HTLC: the payment's own record gets its end,
	 * and the host is told to look again.
	 */
	htlcResolved(outcome: AssetHtlcOutcome): void {
		if (this.stopped) return;
		try {
			// The balances as they stand now, for the list once the engine
			// drops the channel.
			const info = this.node.getAuxiliaryChannelInfo(outcome.channelId);
			if (info) this.remember(info);
		} catch (error) {
			this.options.onError?.(error);
		}
		if (outcome.direction === 'sent') {
			const key = 'sent/' + hex(outcome.paymentHash);
			const status = outcome.outcome === 'settled' ? 'complete' : 'failed';
			let view: AssetPaymentView | undefined;
			try {
				const row = this.row<SentRow>(key);
				// This entry pays with one HTLC, so its end is the payment's.
				if (row && (row.status ?? 'pending') === 'pending') {
					const info = this.node.getPayment(outcome.paymentHash) ?? undefined;
					const fee = feeOf(info);
					this.write(key, {
						...row,
						status,
						...(fee === undefined ? {} : { feeMsat: fee.toString() }),
						...(status === 'failed'
							? { failure: info?.failureReason ?? 'the payment failed' }
							: {})
					} satisfies SentRow);
				}
				view = this.payment(outcome.paymentHash);
			} catch (error) {
				this.options.onError?.(error);
			}
			this.emit({
				type: 'payment',
				paymentHash: outcome.paymentHash,
				status,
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
		const key = hex(id);
		/** Stops the open at its next step once the host has given it up. */
		const live = (): void => {
			if (this.cancelled.has(key))
				refuse(
					BeignetLightningErrorCode.Cancelled,
					'the channel open was cancelled'
				);
		};
		live();
		const existing = this.flow(id);
		const features =
			existing && this.findChannel(id)
				? existing.terms
				: this.requirePeer(request.peer);
		const push = (request.pushMsat ?? 0n).toString();
		this.store.transaction((tx) => {
			const row = prefix + 'push/' + hex(id);
			const previous = tx.get(row);
			if (previous !== undefined && previous !== push)
				fail('the push amount of the pending channel changed');
			tx.put(row, push);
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
			live();
			await this.funding.waitForPhase(
				id,
				['accepted', 'negotiated', ...fundingPhases],
				timeout
			);
			live();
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
			live();
			return { pendingChannelId: id, channelId: await this.finishOutgoing(id) };
		} catch (error) {
			// A refusal, a cancel, a fee above the bound, or a failure before
			// the peer was asked ends the open: nothing is signed, so the
			// inputs go back. A timeout or a lost connection keeps the flow for
			// the next resume.
			const phase = this.flow(id)?.phase;
			const feeBound = codeOf(error) === FEE_ABOVE_LIMIT;
			const asked = this.cancelled.has(key);
			const over =
				asked ||
				feeBound ||
				phase === undefined ||
				phase === 'rejected' ||
				phase === 'failed';
			let wallet = this.walletFlow(id);
			let released = false;
			if (
				over &&
				wallet &&
				!wallet.signedAnchor &&
				wallet.stage !== 'cancelled'
			) {
				try {
					await this.fundingWallet.cancel(id);
					released = true;
				} catch (failure) {
					// Signed meanwhile, or the stores are away. What ended the
					// open is still what the caller hears.
					this.options.onError?.(failure);
				}
				wallet = this.walletFlow(id);
			}
			// A signed funding stays, whatever was asked of it meanwhile.
			const signed = !!wallet?.signedAnchor;
			if (signed) this.cancelled.delete(key);
			const cancelled = asked && !signed;
			// The ID of an open that ended is spent. Said here only when it
			// ended here: a cancel says its own.
			if (over && wallet?.stage === 'cancelled') this.cancelled.add(key);
			if (released)
				this.announce(
					id,
					cancelled ? { phase: 'cancelled' } : { error: message(error) }
				);
			if (cancelled)
				refuse(
					BeignetLightningErrorCode.Cancelled,
					'the channel open was cancelled',
					error
				);
			if (feeBound)
				refuse(
					BeignetLightningErrorCode.FeeBound,
					`the funding fee is above the bound: ${message(error)}`,
					error
				);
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
		} finally {
			this.watch(id);
		}
	}

	/**
	 * Follows an open the caller of `openChannel` is no longer waiting on: a
	 * peer that turns it down later, or a funding that confirms, is said in
	 * an event, and what an open that ended unsigned had set aside goes back.
	 */
	private watch(id: Buffer): void {
		const key = hex(id);
		let flow: lightning.FundingSnapshot | undefined;
		try {
			flow = this.flow(id);
		} catch {
			// Called as an open ends: what ended it is what the caller hears.
			return;
		}
		if (
			this.stopped ||
			this.watching.has(key) ||
			this.cancelled.has(key) ||
			!flow ||
			['active', 'rejected', 'failed'].includes(flow.phase)
		)
			return;
		this.watching.add(key);
		void this.funding
			.waitForPhase(id, ['active'], 1_800_000)
			.then(
				() => this.announce(id),
				async (error) => {
					// A wait that only ran out is looked at again by `resume()`.
					if (
						this.stopped ||
						codeOf(error) !== lightning.FundingErrorCode.Rejected
					)
						return;
					await this.endUnsigned(id, message(error));
				}
			)
			.catch((error) => this.options.onError?.(error))
			.finally(() => this.watching.delete(key));
	}

	/** Releases what an open that ended before signing had set aside, once. */
	private async endUnsigned(id: Buffer, error: string): Promise<boolean> {
		const wallet = this.walletFlow(id);
		if (
			!wallet ||
			wallet.signedAnchor ||
			wallet.stage === 'cancelled' ||
			wallet.stage === 'confirmed'
		)
			return false;
		await this.fundingWallet.cancel(id);
		this.announce(id, { error });
		return true;
	}

	private finishOutgoing(id: Buffer): Promise<Buffer> {
		const prior = this.outgoing.get(hex(id));
		if (prior) return prior;
		const task = (async (): Promise<Buffer> => {
			const channel = this.findChannel(id);
			if (!channel) return fail('the engine no longer holds the channel open');
			const current = channel.getFullState();
			if (current.channelId && current.fundingTxid) return current.channelId;
			if (this.cancelled.has(hex(id)))
				return fail(
					'the channel open was cancelled',
					BeignetLightningErrorCode.Cancelled
				);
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
		this.seedRecovery();
		this.payments.reconcileReservations();
		try {
			this.settlePayments();
		} catch (error) {
			this.options.onError?.(error);
		}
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
		for (const wallet of this.fundingWallet.list()) {
			try {
				await this.releaseDead(wallet);
			} catch (error) {
				this.options.onError?.(error);
			}
		}
		for (const flow of this.funding.list()) {
			const id = flow.terms.pendingChannelId;
			try {
				// An open the peer turned down, or that ran out, while nobody
				// waited on it: unsigned, so what it set aside goes back.
				if (
					flow.initiator &&
					(flow.phase === 'rejected' || flow.phase === 'failed') &&
					(await this.endUnsigned(id, flow.error ?? `funding ${flow.phase}`))
				)
					continue;
				await this.resumeFlow(flow);
			} catch (error) {
				// Said once, not on every look.
				const note = `${hex(id)}:${message(error)}`;
				if (this.noted.has(note)) continue;
				this.noted.add(note);
				this.options.onError?.(error);
				this.announce(id, { error: message(error) });
			}
		}
		this.recoveryChanged();
	}

	/**
	 * Ends a signed funding that is proven unable to confirm, and releases
	 * what it reserved. The one proof taken: an input of the funding
	 * transaction spent by another transaction that is buried at the depth
	 * this wallet takes as final. An input spent in the mempool, or in a
	 * block not deep enough yet, proves nothing.
	 */
	private async releaseDead(
		wallet: lightning.FundingWalletSnapshot
	): Promise<boolean> {
		const id = wallet.terms.pendingChannelId;
		const chain = this.wallet.chain;
		const flow = this.flow(id);
		if (
			!wallet.signedAnchor ||
			wallet.stage === 'confirmed' ||
			flow?.phase === 'active'
		)
			return false;
		if (wallet.abandoned !== undefined) {
			// Proven before, and the release or the flow's end was cut short:
			// carried on to its end, with no second proof.
			if (wallet.stage === 'cancelled' && (!flow || flow.phase === 'failed'))
				return false;
			await this.fundingWallet.abandon(id, {
				conflict: wallet.signedAnchor,
				minConfirmations: this.depth
			});
			this.announce(id, { error: wallet.abandoned });
			return true;
		}
		if (!chain.spender || wallet.stage === 'cancelled') return false;
		const funding = proof.txid(wallet.signedAnchor);
		const tip = await chain.currentHeight();
		for (const input of wallet.signedAnchor.txIn) {
			const found = await chain.spender(input.prevOut);
			if (!found) continue;
			const other = proof.txid(found.transaction);
			// Spent by the funding transaction itself: it is on its way.
			if (other.equals(funding)) return false;
			if (found.height <= 0 || tip - found.height + 1 < this.depth) continue;
			const reason = `the funding transaction cannot confirm: its input ${displayTxid(
				input.prevOut.hash
			)}:${input.prevOut.index} was spent by ${displayTxid(other)}`;
			// The wallet checks the proof against the chain again itself.
			await this.fundingWallet.abandon(id, {
				conflict: found.transaction,
				minConfirmations: this.depth,
				reason
			});
			try {
				// The input the other transaction took is found spent here.
				await this.wallet.freighter.reconcile();
			} catch (error) {
				this.options.onError?.(error);
			}
			this.announce(id, { error: reason });
			return true;
		}
		return false;
	}

	/**
	 * Settles what a funding left reserved in the on-chain records when its
	 * flow is not on record, as after a restore from a backup, which carries
	 * no flows. Run it after a restore, and again later for what it kept. A
	 * reservation whose flow this wallet still has is left to that flow.
	 *
	 * The chain alone decides. Anchors nothing has spent are released.
	 * Anchors spent by the funding transaction on record for the channel,
	 * buried at the depth the wallet takes as final, are marked spent: the
	 * units are in the channel, which `channels()` lists as not held by the
	 * engine. Anything else stays reserved, with the reason in the report.
	 */
	async settleFundingReservations(): Promise<AssetReservationReport[]> {
		this.active();
		const owners = new Set<string>();
		for (const record of await this.wallet.stores.assets.listAssets({
			unspentOnly: true
		}))
			if (record.reservedBy && /^funding:[0-9a-f]{64}$/.test(record.reservedBy))
				owners.add(record.reservedBy);
		const flows = new Set(
			this.fundingWallet.list().map((flow) => hex(flow.terms.pendingChannelId))
		);
		const reports: AssetReservationReport[] = [];
		for (const owner of owners) {
			const id = owner.slice('funding:'.length);
			if (flows.has(id)) continue;
			reports.push(
				await this.wallet.lock(owner, () => this.settleReservation(owner, id))
			);
		}
		return reports;
	}

	private async settleReservation(
		owner: string,
		id: string
	): Promise<AssetReservationReport> {
		const { stores, chain, lock } = this.wallet;
		const records = (
			await stores.assets.listAssets({ unspentOnly: true })
		).filter((record) => record.reservedBy === owner);
		const sums = new Map<string, bigint>();
		for (const record of records)
			sums.set(
				record.assetId,
				(sums.get(record.assetId) ?? 0n) + BigInt(record.amount)
			);
		const assets = [...sums].map(([assetId, amount]) => ({
			assetId: unhex(assetId),
			amount
		}));
		// The channel on record for this open, if a look at it was ever kept.
		const scope = prefix + 'last/';
		let channelId: string | undefined;
		let seen: LastSeen | undefined;
		for (const key of this.store.transaction((tx) => tx.keys(scope))) {
			const row = this.row<LastSeen>('last/' + key.slice(scope.length));
			if (row?.version === 1 && row.pendingChannelId === id) {
				seen = row;
				channelId = key.slice(scope.length);
			}
		}
		const report = (
			outcome: AssetReservationReport['outcome'],
			more: Partial<AssetReservationReport> = {}
		): AssetReservationReport => ({
			reservation: owner,
			pendingChannelId: unhex(id),
			outcome,
			assets,
			...(channelId ? { channelId: unhex(channelId) } : {}),
			...(seen?.fundingTxid ? { fundingTxid: seen.fundingTxid } : {}),
			...more
		});
		const kept = (reason: string): AssetReservationReport =>
			report('kept', { reason });
		if (!records.length) return report('released');
		if (!chain.spender)
			return kept('the chain cannot say what spent an anchor');
		const spenders: (
			{ transaction: proof.MsgTx; height: number } | undefined
		)[] = [];
		for (const anchor of new Set(records.map((item) => item.anchorOutPoint))) {
			const [created, index] = anchor.split(':');
			spenders.push(
				await chain.spender({
					hash: Buffer.from(created, 'hex').reverse(),
					index: Number(index)
				})
			);
		}
		if (spenders.every((item) => !item)) {
			await lock('wallet', () => stores.assets.releaseAssets!(owner));
			return report('released');
		}
		const by = new Set(
			spenders.map((item) =>
				item ? displayTxid(proof.txid(item.transaction)) : ''
			)
		);
		const [spentBy] = by;
		if (by.size !== 1 || !spentBy)
			return kept('its anchors were not all spent by one transaction');
		if (!seen?.fundingTxid)
			return kept(
				`its anchors were spent by ${spentBy}, and no funding transaction is on record for this open`
			);
		if (seen.fundingTxid !== spentBy)
			return kept(
				`its anchors were spent by ${spentBy}, which is not the funding transaction on record`
			);
		const height = Math.min(...spenders.map((item) => item!.height));
		if (height <= 0 || (await chain.currentHeight()) - height + 1 < this.depth)
			return kept(
				'the funding transaction is not buried deep enough yet: look again later'
			);
		// Every input spent and the reservation cleared, in one write.
		const moved = await lock('wallet', () =>
			stores.commitAssetTransition!({
				reservationId: owner,
				inputs: records,
				outputs: []
			})
		);
		if (!moved)
			return kept(
				'the on-chain records could not be marked spent: they changed, or an anchor holds a record this reservation does not cover'
			);
		// What went into the funding transaction and not into the channel:
		// change, and assets that only shared an anchor with what was funded.
		const funded = new Map(
			seen.assets.map((item) => [item.assetId, BigInt(item.amount)])
		);
		const change = assets
			.map((item) => ({
				assetId: item.assetId,
				amount: item.amount - (funded.get(hex(item.assetId)) ?? 0n)
			}))
			.filter((item) => item.amount > 0n);
		return report('moved', change.length ? { change } : {});
	}

	private async resumeFlow(flow: lightning.FundingSnapshot): Promise<void> {
		const id = flow.terms.pendingChannelId;
		// Given up as unable to confirm: nothing of it is carried on.
		if (flow.initiator && this.walletFlow(id)?.abandoned !== undefined) return;
		const channel = this.findChannel(id);
		if (!channel) {
			const wallet = flow.initiator ? this.walletFlow(id) : undefined;
			if (
				(wallet?.signedAnchor ?? flow.signedAnchor) &&
				flow.phase !== 'active'
			) {
				// The peer may hold a copy of the signed funding transaction, so
				// nothing is released and `channels()` lists it as missing. What
				// this wallet published before goes out again. What it never
				// published stays unpublished without the channel it funds.
				if (
					flow.initiator &&
					flow.commitmentState &&
					['broadcasting', 'broadcast'].includes(flow.phase)
				)
					await this.rebroadcastFunding(id).catch((error) =>
						this.options.onError?.(error)
					);
				return fail('a signed asset funding has no channel in the engine');
			}
			if (!flow.initiator || flow.phase !== 'accepted') return;
			if (!wallet || wallet.stage === 'cancelled') return;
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
	 *
	 * An `openChannel` still running under the ID stops at its next step and
	 * rejects with `ERR_BEIGNET_LN_CANCELLED`. The ID is spent: open again
	 * under a new one.
	 */
	async cancelChannel(pendingChannelId: Buffer): Promise<boolean> {
		this.active();
		const key = hex(pendingChannelId);
		const wallet = this.walletFlow(pendingChannelId);
		if (wallet?.signedAnchor) return false;
		// Set before anything is awaited, so the open cannot sign past it.
		this.cancelled.add(key);
		if (wallet && wallet.stage !== 'cancelled') {
			try {
				await this.fundingWallet.cancel(pendingChannelId);
			} catch (error) {
				// Signed while the cancel waited its turn: the open stays, and is
				// followed like any other.
				if (this.walletFlow(pendingChannelId)?.signedAnchor) {
					this.cancelled.delete(key);
					this.watch(pendingChannelId);
					return false;
				}
				throw error;
			}
		}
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

	/**
	 * The phase a flow is listed under. A signed funding is never listed as
	 * failed: it shows the furthest phase its records prove.
	 */
	private phaseOf(
		flow: lightning.FundingSnapshot,
		wallet: lightning.FundingWalletSnapshot | undefined,
		signed: boolean
	): AssetChannelView['phase'] {
		// Proven unable to confirm and given up: the one way a signed
		// funding ends.
		if (wallet?.abandoned !== undefined) return 'failed';
		const over = flow.phase === 'failed' || flow.phase === 'rejected';
		if (signed)
			return !over
				? flow.phase
				: flow.commitmentState
					? 'committed'
					: 'funding-created';
		return !over &&
			(wallet?.stage === 'cancelled' ||
				this.cancelled.has(hex(flow.terms.pendingChannelId)))
			? 'cancelled'
			: flow.phase;
	}

	/**
	 * Where a channel's assets stand once a close has begun: `pending` from
	 * the moment a close is asked for or seen, until everything of this
	 * wallet's is back, and `complete` at once for a closed channel that
	 * held nothing of it. `none` only while no close has begun.
	 */
	private recoveryOf(
		status: 'pending' | 'complete' | undefined,
		state: string | undefined,
		local: bigint,
		channelId?: Buffer
	): AssetChannelView['recovery'] {
		if (status) return status;
		const asked = !!channelId && this.closing.has(hex(channelId));
		if (!asked && (state === undefined || !closingStates.includes(state)))
			return 'none';
		return (state === CLOSED || state === FORCE_CLOSED) && local === 0n
			? 'complete'
			: 'pending';
	}

	/** Notes where recovery stands before anything changes it, once. */
	private seedRecovery(): void {
		if (!this.recoveryKnown) this.recoveryChanged(false);
	}

	/** Says each change of a channel's recovery status since the last look. */
	private recoveryChanged(announce = true): void {
		try {
			const known = this.recoveryKnown;
			const next = new Map<string, AssetChannelView['recovery']>();
			for (const view of this.channels())
				if (view.channelId) next.set(hex(view.channelId), view.recovery);
			this.recoveryKnown = next;
			if (!announce || !known) return;
			for (const [id, status] of next)
				if (status !== 'none' && known.get(id) !== status)
					this.emit({ type: 'recovery', channelId: unhex(id), status });
		} catch (error) {
			this.options.onError?.(error);
		}
	}

	/**
	 * The most one payment can send and can receive of each asset: the best
	 * single open channel whose peer is connected, less what payments under
	 * way have set aside. A payment is never split across channels, so these
	 * are bounds on one invoice and one payment, not sums.
	 */
	paymentLimits(): AssetPaymentLimit[] {
		this.active();
		const limits = new Map<string, AssetPaymentLimit>();
		for (const info of this.payments.listChannels()) {
			if (info.state !== NORMAL || !this.connected(unhex(info.peerPubkey)))
				continue;
			const data = decodeAssetFunding(info.channelData).channel;
			const first = data.fundedAssets[0];
			if (!first) continue;
			const name = data.groupKey
				? `group:${hex(data.groupKey)}`
				: `asset:${hex(first.assetId)}`;
			const limit: AssetPaymentLimit = limits.get(name) ?? {
				...(data.groupKey
					? { groupKey: Buffer.from(data.groupKey) }
					: { assetId: Buffer.from(first.assetId) }),
				maxSend: 0n,
				maxReceive: 0n
			};
			const held = this.reserved(info);
			const send =
				info.localAssetBalance > held ? info.localAssetBalance - held : 0n;
			if (send > limit.maxSend) {
				limit.maxSend = send;
				limit.sendChannelId = Buffer.from(info.channelId);
			}
			if (info.remoteAssetBalance > limit.maxReceive) {
				limit.maxReceive = info.remoteAssetBalance;
				limit.receiveChannelId = Buffer.from(info.channelId);
			}
			limits.set(name, limit);
		}
		return [...limits.values()];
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
		const dropped = prefix + 'forgotten/';
		// What the host asked to be dropped stays dropped.
		const listed = new Set<string>(
			this.store
				.transaction((tx) => tx.keys(dropped))
				.map((key) => key.slice(dropped.length))
		);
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
				phase: flow
					? this.phaseOf(flow, wallet, !!signed || !!state?.fundingTxid)
					: 'active',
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
				recovery: this.recoveryOf(
					status,
					String(info.state),
					info.localAssetBalance,
					info.channelId
				),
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
				phase: flow ? this.phaseOf(flow, undefined, true) : 'active',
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
			const shown = this.phaseOf(flow, wallet, !!signed);
			views.push({
				pendingChannelId: Buffer.from(id),
				...(state?.channelId
					? { channelId: Buffer.from(state.channelId) }
					: {}),
				peer: Buffer.from(flow.terms.peer),
				initiator: flow.initiator,
				phase: shown,
				// From `negotiated` on the engine held a channel for the open,
				// and a signed funding has one coming whatever its flow says.
				engine: state
					? 'held'
					: shown === 'negotiated' ||
						  (fundingPhases as readonly string[]).includes(shown)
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
				recovery: this.recoveryOf(
					state?.channelId ? statuses.get(hex(state.channelId)) : undefined,
					state ? String(state.state) : undefined,
					local,
					state?.channelId ?? undefined
				),
				...(flow.error ? { error: flow.error } : {})
			});
		}
		// A signed funding whose flow record is gone is still listed: its
		// inputs are reserved, and its transaction may confirm.
		for (const [pending, wallet] of wallets) {
			if (
				listed.has(pending) ||
				flows.has(pending) ||
				!wallet.signedAnchor ||
				wallet.stage === 'cancelled'
			)
				continue;
			const total = lightning.sumAssetBalances(wallet.terms.assets);
			views.push({
				pendingChannelId: Buffer.from(wallet.terms.pendingChannelId),
				peer: Buffer.from(wallet.terms.peer),
				initiator: true,
				phase: 'funding-created',
				engine: 'missing',
				signed: true,
				committed: false,
				confirmed: wallet.stage === 'confirmed',
				fundingTxid: displayTxid(proof.txid(wallet.signedAnchor)),
				fundingSatoshis: wallet.fundingSatoshis,
				assets: balances(
					wallet.terms.assets.map((item) => ({
						assetId: Buffer.from(item.assetId),
						amount: item.amount
					})),
					total,
					0n
				),
				...(wallet.terms.groupKey
					? { groupKey: Buffer.from(wallet.terms.groupKey) }
					: {}),
				decimalDisplay: wallet.terms.decimalDisplay ?? 0,
				localAssetBalance: total,
				remoteAssetBalance: 0n,
				reserved: 0n,
				...this.reservation(wallet),
				recovery: 'none'
			});
		}
		return views;
	}

	/**
	 * Drops from the list what is over and the engine does not hold: a
	 * closed or lost channel, by its channel ID, or an open that ended, by
	 * its pending channel ID. Refused, with false, while the engine holds
	 * it, while assets of it are still coming back, and for a signed funding
	 * that may still confirm.
	 */
	forgetChannel(id: Buffer): boolean {
		this.active();
		const view = this.channels().find(
			(item) => item.channelId?.equals(id) || item.pendingChannelId.equals(id)
		);
		if (!view || view.engine === 'held' || view.recovery === 'pending')
			return false;
		const channel = view.channelId ? hex(view.channelId) : undefined;
		const onRecord =
			channel !== undefined && this.read('last/' + channel) !== undefined;
		if (!onRecord && !['failed', 'rejected', 'cancelled'].includes(view.phase))
			return false;
		this.store.transaction((tx) => {
			if (channel !== undefined) tx.remove(prefix + 'last/' + channel);
			tx.put(prefix + 'forgotten/' + hex(view.pendingChannelId), '1');
		});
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
		this.seedRecovery();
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
		this.closing.add(hex(request.channelId));
		this.announce(info.temporaryChannelId, { phase: 'closing' });
		this.recoveryChanged();
	}

	/**
	 * Brings assets back after a close. It never rejects once the service
	 * runs: what went wrong is in each report's `errors`, and a job that
	 * failed is tried again on the next call.
	 */
	private async recover(channelId?: Buffer): Promise<AssetRecoveryReport[]> {
		this.active();
		this.seedRecovery();
		let reports: AssetRecoveryReport[];
		try {
			reports = await this.recoveryService.resume(channelId);
		} catch (error) {
			this.options.onError?.(error);
			reports = [
				{
					channelId: channelId ? hex(channelId) : '',
					completed: [],
					pending: [],
					superseded: [],
					errors: [{ message: message(error) }]
				}
			];
		}
		if (!this.stopped) this.recoveryChanged();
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
				// A week after it ended. One whose end is not known is kept.
				try {
					const row = JSON.parse(tx.get(key)!) as SentRow;
					if (
						(row.status === 'complete' || row.status === 'failed') &&
						BigInt(row.at) + 604_800n <= now
					)
						tx.remove(key);
				} catch {
					// A row that does not read back is kept: it may be a payment.
				}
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

	/** Refuses to pay again what this wallet has paid or is paying. */
	private refusePaid(paymentHash: Buffer): void {
		const own = this.payment(paymentHash);
		const known = this.node.getPayment(paymentHash);
		if (
			(own && own.status !== 'failed') ||
			(known &&
				known.direction === native.node.PaymentDirection.OUTGOING &&
				known.status !== native.node.PaymentStatus.FAILED)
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

	/**
	 * Pays the invoice a quote of `quotePayment` was given for. A quote pays
	 * once.
	 *
	 * It rejects only while nothing has left this wallet, with one of
	 * `ASSET_PAYMENT_REFUSALS`: more than `maxAssetAmount` units, a quote
	 * that is gone, an invoice paid or being paid, an engine that did not
	 * take the payment. From the moment the payment is handed to the engine
	 * it resolves, with `pending` while the end is not known, and
	 * `payment()` has the record.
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
		const channelId = unhex(row.channelId);
		const sent = 'sent/' + row.paymentHash;
		const record = (assetAmount: string): SentRow => ({
			assetAmount,
			channelId: row.channelId,
			at: this.now().toString(),
			status: 'pending'
		});
		/** What the engine knew before: the failed try of an earlier payment. */
		const earlier = this.node.getPayment(paymentHash);
		const before = this.read(sent);
		const next = (): bigint | undefined =>
			this.node.getAuxiliaryChannelInfo(channelId)?.nextLocalHtlcId;
		const first = next();
		// On record before anything is handed over, so a payment that left is
		// never without one, whatever happens to this process.
		this.write(sent, record(row.assetAmount));
		try {
			const result = await this.payments.payInvoice({
				invoice: row.invoice,
				asset: specifierOf(row.asset),
				channelId,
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
					JSON.stringify(record(result.assetAmount.toString()))
				);
			});
		} catch (error) {
			const now = this.node.getPayment(paymentHash);
			const handed =
				(first !== undefined && next() !== first) ||
				(!!now &&
					now.direction === native.node.PaymentDirection.OUTGOING &&
					(!earlier || now.status !== native.node.PaymentStatus.FAILED));
			if (!handed) {
				// Nothing left: the record of an earlier try, if any, stands.
				this.store.transaction((tx) =>
					before === undefined
						? tx.remove(prefix + sent)
						: tx.put(prefix + sent, before)
				);
				if (
					ASSET_PAYMENT_REFUSALS.includes(
						codeOf(error) as BeignetLightningErrorCode
					)
				)
					throw error;
				return refuse(
					BeignetLightningErrorCode.Payment,
					`the payment was not sent: ${message(error)}`,
					error
				);
			}
			// The engine has it: whatever was thrown, the payment is on its
			// way or over, and its record says which.
			this.store.transaction((tx) => tx.remove(prefix + key));
			this.options.onError?.(error);
		}
		return this.payment(paymentHash)!;
	}

	/**
	 * An asset payment this wallet made, or undefined when it made none
	 * under this payment hash. The record is the wallet's own: written
	 * before the payment is handed to the engine, kept across a restart, and
	 * read without the engine once the payment has ended. `complete` and
	 * `failed` do not change again, except that paying a failed invoice
	 * again starts the record over.
	 */
	payment(paymentHash: Buffer): AssetPaymentView | undefined {
		this.active();
		const key = 'sent/' + hex(paymentHash);
		let row = this.row<SentRow>(key);
		if (!row) return undefined;
		if ((row.status ?? 'pending') === 'pending') {
			const { COMPLETED, FAILED } = native.node.PaymentStatus;
			const info = this.node.getPayment(paymentHash);
			if (
				info &&
				info.direction === native.node.PaymentDirection.OUTGOING &&
				(info.status === COMPLETED || info.status === FAILED)
			) {
				const fee = feeOf(info);
				row = {
					...row,
					status: info.status === COMPLETED ? 'complete' : 'failed',
					...(fee === undefined ? {} : { feeMsat: fee.toString() }),
					...(info.status === FAILED
						? { failure: info.failureReason ?? 'the payment failed' }
						: {})
				};
				this.write(key, row);
			}
		}
		return {
			paymentHash: Buffer.from(paymentHash),
			assetAmount: BigInt(row.assetAmount),
			status: row.status ?? 'pending',
			...(row.feeMsat === undefined ? {} : { feeMsat: BigInt(row.feeMsat) }),
			...(row.failure === undefined ? {} : { failure: row.failure })
		};
	}

	/**
	 * Reads the end of each payment still open, and says it. A payment the
	 * engine has no record of, on a channel it holds with no HTLC of it, was
	 * written down and never handed over: it failed.
	 */
	private settlePayments(): void {
		const scope = prefix + 'sent/';
		for (const key of this.store.transaction((tx) => tx.keys(scope))) {
			const hash = key.slice(scope.length);
			const row = this.row<SentRow>('sent/' + hash);
			if (
				!/^[0-9a-f]{64}$/.test(hash) ||
				!row ||
				(row.status ?? 'pending') !== 'pending'
			)
				continue;
			const paymentHash = unhex(hash);
			if (
				!this.node.getPayment(paymentHash) &&
				BigInt(row.at) + 60n <= this.now()
			) {
				const state = this.node
					.getRawChannel(unhex(row.channelId))
					?.getFullState();
				if (
					state &&
					![...state.htlcs.values(), ...(state.signedLocalRemovals ?? [])].some(
						(entry) => entry.paymentHash.equals(paymentHash)
					)
				)
					this.write('sent/' + hash, {
						...row,
						status: 'failed',
						failure: 'the payment never left this wallet'
					} satisfies SentRow);
			}
			const view = this.payment(paymentHash);
			if (view && view.status !== 'pending')
				this.emit({
					type: 'payment',
					paymentHash,
					status: view.status,
					assetAmount: view.assetAmount,
					channelId: unhex(row.channelId),
					...(view.feeMsat === undefined ? {} : { feeMsat: view.feeMsat }),
					...(view.failure ? { failure: view.failure } : {})
				});
		}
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
