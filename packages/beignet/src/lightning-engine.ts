/**
 * The adapter's one door into Beignet's Lightning code. Every other
 * `lightning-*` file takes the engine's values and types from here, so a
 * change in the engine's asset channel API is a change to this file alone.
 *
 * Beignet 0.41.0 and 0.42.0 have no asset channels. What they lack is
 * declared here by shape, copied from the engine's
 * `src/lightning/channel/auxiliary.ts` and `auxiliary-funding.ts`, so the
 * adapter builds against either of them and `assetLightningSupport()` says
 * at run time whether the installed engine can run a channel.
 */
import * as native from 'beignet/lightning';
import type * as bitcoin from 'bitcoinjs-lib';
import { TapError } from 'ts-tap';
import { BeignetLightningErrorCode } from './lightning-errors';

export { native };

/** Custom TLV records, as the engine carries them on the wire and in HTLCs. */
export type CustomRecords = ReadonlyMap<bigint, Buffer>;

export type HtlcDirection = native.channel.HtlcDirection;
export type ICommitmentKeys = native.channel.ICommitmentKeys;
export type IChannelConfig = native.channel.IChannelConfig;
export type IPaymentInfo = native.node.IPaymentInfo;
export type ICreateInvoiceResult = native.node.ICreateInvoiceResult;
export type IInvoice = native.invoice.IInvoice;

/** An output the chain monitor tracks, with what an asset sweep adds to it. */
export type ITrackedOutput = native.chain.ITrackedOutput & {
	/** The transaction that spent the output, once the monitor has seen it. */
	resolutionTxHex?: string;
	/** The asset side of the sweep the engine built for the output. */
	auxiliaryData?: Buffer;
	/** Every sweep the engine signed for the output, by transaction ID. */
	auxiliarySweepAttempts?: Record<
		string,
		{ transaction: string; auxiliaryData?: Buffer }
	>;
};

export type IChainMonitorState = Omit<
	native.chain.IChainMonitorState,
	'trackedOutputs'
> & { trackedOutputs: ITrackedOutput[] };

/** A tapscript leaf the asset protocol adds beside the Bitcoin leaves. */
export interface ITaprootAuxLeaf {
	script: Buffer;
	leafVersion?: number;
}

/** An HTLC of a channel, with the asset fields an asset channel adds. */
export type IHtlcEntry = native.channel.IHtlcEntry & {
	customRecords?: CustomRecords;
	/** The asset amount, as the provider read it from the records. */
	auxiliaryAmount?: bigint;
};

/** An HTLC output of a commitment being built. */
export type IHtlcOutputWithMeta = native.channel.IHtlcOutputWithMeta & {
	auxiliaryAmount?: bigint;
};

/** The engine's signer, with the signature an asset HTLC needs. */
export type ISigner = native.keys.ISigner & {
	signTaprootHtlcForCommitment(
		sighash: Buffer,
		perCommitmentPoint: Buffer,
		htlcBasepoint: Buffer
	): Buffer;
};

/** One output of a commitment transaction, as the provider sees it. */
export interface IAuxiliaryOutput {
	outputIndex: number;
	role:
		| 'to_local'
		| 'to_remote'
		| 'offered_htlc'
		| 'received_htlc'
		| 'anchor_local'
		| 'anchor_remote';
	bitcoinValue: bigint;
	script: Buffer;
	/** Compressed public key, with the parity the asset scripts need. */
	internalKey: Buffer;
	/** The Bitcoin leaves, before the asset leaf is added. */
	leaves: ITaprootAuxLeaf[];
	htlcId?: bigint;
	direction?: HtlcDirection;
	cltvExpiry?: number;
}

/** The asset side of one commitment, kept with the channel row. */
export interface IAuxiliaryCommitmentData {
	secondLevelRevocationKey?: Buffer;
	secondLevelRevocationBasepoint?: Buffer;
	secondLevelCommitmentTxid?: string;
	customData: Buffer;
	/** Keyed by the sorted Bitcoin output index. */
	outputLeaves: Map<number, ITaprootAuxLeaf>;
	/** Keyed by `${node-local direction}:${htlc ID}`. */
	secondLevelLeaves: Map<string, ITaprootAuxLeaf>;
	htlcOutputIndexes?: Map<string, number>;
	peerSignatures?: Map<bigint, Buffer>;
}

/** The terminal outcome of one asset HTLC. */
export interface IAuxiliaryHtlcResolution {
	htlcId: bigint;
	direction: HtlcDirection;
	paymentHash: Buffer;
	auxiliaryAmount: bigint;
	customRecords?: CustomRecords;
	outcome: 'fulfilled' | 'failed';
}

export interface IAuxiliaryOpeningCsvPolicy {
	mode: 'symmetric';
	minimumDelay?: number;
	maximumDelay?: number;
	preferredDelay?: number;
}

/** The asset state of one channel, journaled in the channel row. */
export interface IChannelAuxiliaryState {
	/** Opaque funding asset state. The provider owns its schema. */
	channelData: Buffer;
	resolvedHtlcs?: Map<string, IAuxiliaryHtlcResolution>;
	localBalance: bigint;
	remoteBalance: bigint;
	localShutdownRecords?: Map<bigint, Buffer>;
	remoteShutdownRecords?: Map<bigint, Buffer>;
	closeTransactions?: Map<string, Buffer>;
	localCommitments: Map<bigint, IAuxiliaryCommitmentData>;
	remoteCommitments: Map<bigint, IAuxiliaryCommitmentData>;
}

/** A channel's state, with what an asset channel adds to it. */
export type IChannelState = Omit<
	native.channel.IChannelState,
	'htlcs' | 'signedLocalRemovals'
> & {
	htlcs: Map<string, IHtlcEntry>;
	signedLocalRemovals?: IHtlcEntry[];
	/** Present on an asset channel, and only there. */
	auxiliaryState?: IChannelAuxiliaryState;
	/** The 32-byte asset root the funding output key commits to. */
	fundingTaprootMerkleRoot?: Buffer;
};

/** What the provider is given to build the asset side of one commitment. */
export interface IAuxiliaryCommitmentContext {
	resolveSecondLevelRevocationKey?(
		transaction: bitcoin.Transaction
	): Buffer | undefined;
	state: IChannelState;
	side: 'local' | 'remote';
	commitmentNumber: bigint;
	localAssetBalance: bigint;
	remoteAssetBalance: bigint;
	signedLocal: boolean;
	perCommitmentPoint: Buffer;
	keys: ICommitmentKeys;
	baseTransaction: bitcoin.Transaction;
	outputs: IAuxiliaryOutput[];
	htlcs: IHtlcOutputWithMeta[];
}

/** A built commitment, as far as the provider reads it. */
export interface IBuiltCommitment {
	result: {
		tx: bitcoin.Transaction;
		outputMap: {
			htlcs: readonly unknown[];
			htlcOriginalIndices: readonly number[];
		};
	};
	htlcOutputs: IHtlcOutputWithMeta[];
	auxiliary?: IAuxiliaryCommitmentData;
}

/** What the provider is given to sign or verify the asset HTLC signatures. */
export interface IAuxiliarySigningContext {
	state: IChannelState;
	side: 'local' | 'remote';
	commitmentNumber: bigint;
	perCommitmentPoint: Buffer;
	commitment: IBuiltCommitment;
}

/** The Bitcoin witness branch an asset-bearing output is spent through. */
export type AuxiliarySpendKind =
	| 'to_local_delayed'
	| 'to_local_revocation'
	| 'to_remote'
	| 'htlc_timeout'
	| 'htlc_success'
	| 'htlc_second_level_timeout'
	| 'htlc_second_level_success'
	| 'htlc_revocation'
	| 'second_level_delayed'
	| 'second_level_revocation';

/** One asset-bearing input of a sweep. */
export interface IAuxiliarySweepInput {
	transactionInputIndex: number;
	commitmentOutputIndex: number;
	kind: AuxiliarySpendKind;
	/** Untweaked key of the Bitcoin witness branch. */
	publicKey: Buffer;
	htlcId?: bigint;
	direction?: HtlcDirection;
	paymentHash?: Buffer;
	cltvExpiry?: number;
	leafScript?: Buffer;
	leafVersion?: number;
	controlBlock?: Buffer;
	preimage?: Buffer;
	/** The parent transaction, when a second-level HTLC output is resolved. */
	sourceTransaction?: bitcoin.Transaction;
	/** The signed virtual parent transition of the first-level resolver. */
	previousAuxiliaryData?: Buffer;
}

/** A signature the provider asks the engine to make for one sweep input. */
export interface IAuxiliarySweepSigningRequest {
	transactionInputIndex: number;
	publicKey: Buffer;
	sigHash: Buffer;
	singleTweak?: Buffer;
	taprootMerkleRoot?: Buffer;
}

/** What the provider is given to prepare the asset side of a sweep. */
export interface IAuxiliarySweepContext {
	secondLevelRevocationKey?: Buffer;
	state: IChannelState;
	side: 'local' | 'remote';
	commitmentNumber: bigint;
	/** The Bitcoin template before signatures; only output scripts may change. */
	transaction: bitcoin.Transaction;
	inputs: IAuxiliarySweepInput[];
	destinationScript: Buffer;
	/** The engine's keys never reach the provider. */
	sign(request: IAuxiliarySweepSigningRequest): Buffer;
}

/** The asset side of a sweep. */
export interface IAuxiliarySweepResult {
	outputScripts: ReadonlyMap<number, Buffer>;
	/** Signed asset packets and provenance, stored with the Bitcoin sweep. */
	customData: Buffer;
}

/** What the provider is given to build the asset side of a cooperative close. */
export interface IAuxiliaryCloseContext {
	state: IChannelState;
	transaction: bitcoin.Transaction;
	localOutputIndex?: number;
	remoteOutputIndex?: number;
	feeSatoshis: bigint;
	localAmount: bigint;
	remoteAmount: bigint;
	localDustLimit: bigint;
	remoteDustLimit: bigint;
}

/** The asset side of a cooperative close. */
export interface IAuxiliaryCloseResult {
	outputs?: readonly {
		value: bigint;
		script: Buffer;
		side: 'local' | 'remote';
		asset: boolean;
	}[];
	outputScripts: Map<number, Buffer>;
	customData: Buffer;
}

/** A shutdown script with the asset records that travel beside it. */
export interface IAuxiliaryShutdown {
	scriptPubkey: Buffer;
	customRecords: CustomRecords;
}

/**
 * The asset extension of the channel state machine: synchronous, and a
 * function of the state it is handed. A throw stops the signing transition.
 */
export interface IChannelAuxiliaryProvider {
	buildCommitment(
		context: IAuxiliaryCommitmentContext
	): IAuxiliaryCommitmentData;
	signHtlcs(context: IAuxiliarySigningContext, signer: ISigner): CustomRecords;
	verifyHtlcs(
		context: IAuxiliarySigningContext,
		customRecords: CustomRecords
	): boolean;
	validateHtlc(state: IChannelState, entry: IHtlcEntry): void;
	getHtlcAmount(state: IChannelState, entry: IHtlcEntry): bigint;
	prepareShutdown(
		state: IChannelState,
		destinationScript?: Buffer,
		signer?: ISigner
	): IAuxiliaryShutdown;
	verifyShutdown(state: IChannelState, shutdown: IAuxiliaryShutdown): boolean;
	extraCloseOutputScriptLengths?(
		state: Readonly<IChannelState>
	): readonly number[];
	buildClose(context: IAuxiliaryCloseContext): IAuxiliaryCloseResult;
	prepareSweep?(context: IAuxiliarySweepContext): IAuxiliarySweepResult;
}

/** Checked by the asset protocol before the channel negotiation starts. */
export interface IAuxiliaryFundingDescriptor {
	temporaryChannelId: Buffer;
	fundingTaprootMerkleRoot: Buffer;
	channelData: Buffer;
	localBalance: bigint;
	remoteBalance: bigint;
}

/** The asset balances and identity of one channel, with no key material. */
export interface IAuxiliaryChannelInfo {
	channelId: Buffer;
	temporaryChannelId: Buffer;
	peerPubkey: string;
	state: native.channel.ChannelState;
	channelData: Buffer;
	localAssetBalance: bigint;
	remoteAssetBalance: bigint;
	nextLocalHtlcId: bigint;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	dustLimitSatoshis: bigint;
	shortChannelId?: Buffer;
}

/** The asset side of one outgoing HTLC. */
export interface IAuxiliaryPayment {
	/** The circuit whose quote was reserved before the engine admits it. */
	expectedHtlcId?: bigint;
	channelId: Buffer;
	wireAmountMsat: bigint;
	customRecords: CustomRecords;
}

/** One HTLC in flight on an asset channel, as the engine shows it. */
export interface IAuxiliaryChannelHtlc {
	htlcId: bigint;
	direction: 'offered' | 'received';
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	cltvExpiry: number;
	/** The asset units the HTLC carries. Absent for a plain bitcoin HTLC. */
	auxiliaryAmount?: bigint;
	/** The custom records the HTLC was added with. Empty for a plain HTLC. */
	customRecords: CustomRecords;
}

/** One HTLC an asset payment went out as. */
export interface IAuxiliaryPaymentHtlc {
	channelId: Buffer;
	htlcId: bigint;
	amountMsat: bigint;
	/** The HTLC as its channel holds it, while it is in flight there. */
	htlc?: IAuxiliaryChannelHtlc;
}

/** An incoming asset HTLC, for the host to value against its quote. */
export interface IAuxiliaryIncomingHtlc {
	state: IChannelState;
	peerPubkey: string;
	channelId: Buffer;
	htlcId: bigint;
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	customRecords: CustomRecords;
	hopPayload: { amountToForwardMsat?: bigint };
	isFinalHop: boolean;
	acceptedHtlcs: readonly {
		channelId: Buffer;
		htlcId: bigint;
		amountMsat: bigint;
	}[];
}

/** A forward whose outgoing channel the host may resolve from a quote alias. */
export interface IAuxiliaryForwardContext {
	shortChannelId: Buffer;
	paymentHash: Buffer;
	amountToForwardMsat: bigint;
	outgoingCltvExpiry: number;
	incomingChannelId: Buffer;
	incomingHtlcId: bigint;
}

/** A forward placed on its outgoing channel, before the add is sent. */
export interface IAuxiliaryForwardPlacement extends IAuxiliaryForwardContext {
	state: IChannelState;
	outgoingChannelId: Buffer;
	outgoingHtlcId: bigint;
	peerPubkey: string;
}

/** A channel object, as far as the adapter reads one. */
export interface IAssetChannel {
	getFullState(): IChannelState;
	getFundingPubkeys(): { local: Buffer; remote: Buffer } | null | undefined;
}

/**
 * Asset channel support, as the engine takes it in its node config under
 * `auxiliaryChannels`.
 */
export interface IAuxiliaryChannelConfig {
	openingCsvPolicy?(peerPubkey: string): IAuxiliaryOpeningCsvPolicy | undefined;
	allowLegacyHtlcSignatures?(peerPubkey: string): boolean;
	provider: IChannelAuxiliaryProvider;
	/**
	 * Asked about every incoming HTLC, on any channel. A value in
	 * millisatoshis accepts it at that value, a throw refuses it, and
	 * `undefined` says it is not the provider's: the engine then treats it
	 * exactly as it would with no provider.
	 */
	valueIncomingHtlc?(context: IAuxiliaryIncomingHtlc): bigint | undefined;
	resolveForwardChannel?(
		context: IAuxiliaryForwardContext
	): { channelId: Buffer; peerPubkey: string } | undefined;
	prepareForwardHtlc?(context: IAuxiliaryForwardPlacement): IAuxiliaryPayment;
	onForwardAdmissionFailed?(
		context: IAuxiliaryForwardPlacement & { customRecords?: CustomRecords }
	): void;
	/** Delivered again after a crash until it returns. */
	onHtlcResolved?(
		context: IAuxiliaryHtlcResolution & {
			state: IChannelState;
			peerPubkey: string;
			channelId: Buffer;
		}
	): void;
	beforeAccept?(channel: IAssetChannel, peerPubkey: string): Promise<void>;
	beforeFundingCreated?(
		channel: IAssetChannel,
		peerPubkey: string
	): Promise<void>;
	/** Custom records (types at or above 65536) sent in this node's init. */
	initCustomRecords?: CustomRecords;
	resolveIncoming(
		peerPubkey: string,
		temporaryChannelId: Buffer
	): IAuxiliaryFundingDescriptor | undefined;
	onAccepted?(channel: IAssetChannel, peerPubkey: string): void;
}

/** A raw peer message of a type the host registered. */
export interface IRawCustomMessage {
	peerPubkey: string;
	type: number;
	payload: Buffer;
}

/** One hop of a route the engine found. */
export interface IAssetRouteHop {
	pubkey: Buffer;
	shortChannelId: Buffer;
	amountToForwardMsat: bigint;
	outgoingCltvValue: number;
}

export interface IAssetRoute {
	hops: IAssetRouteHop[];
	totalFeeMsat: bigint;
}

/** One hop of a routing hint in an invoice. */
export interface IAssetRoutingHint {
	pubkey: Buffer;
	shortChannelId: Buffer;
	feeBaseMsat: number;
	feeProportionalMillionths: number;
	cltvExpiryDelta: number;
}

/** The invoice the adapter asks the engine to make for an asset payment. */
export interface IAssetInvoiceRequest {
	amountMsat: bigint;
	description: string;
	expiry: number;
	minFinalCltvExpiry: number;
	/** The hint through the peer that carries the quote's alias. */
	routingHints: IAssetRoutingHint[][];
}

/** An asset payment along a route the engine found. */
export interface IAssetPaymentRequest {
	route: IAssetRoute;
	paymentHash: Buffer;
	finalCltvExpiry: number;
	paymentSecret?: Buffer;
	totalMsat?: bigint;
	assetPayment: IAuxiliaryPayment;
}

/**
 * The Lightning node, as far as the adapter calls it. A node of an engine
 * without asset channels lacks most of these, which `requireAssetNode`
 * refuses.
 */
export interface IAssetNode {
	registerRawCustomMessageTypes(types: readonly number[]): () => void;
	sendRawCustomMessage(peerPubkey: string, type: number, payload: Buffer): void;
	on(event: string, listener: (...args: never[]) => void): unknown;
	off(event: string, listener: (...args: never[]) => void): unknown;
	getNodeId(): string;
	getNodeInfo(): { network: native.invoice.Network };
	getCurrentBlockHeight(): number;
	listChannels(): native.node.IChannelInfo[];
	/** The peers the node has a connection to. `remoteInit` is set once init is exchanged. */
	listPeers(): { pubkey: string; remoteInit?: unknown }[];
	getRawChannel(channelId: Buffer): IAssetChannel | null | undefined;
	getPeerCustomRecords(peerPubkey: string): Map<bigint, Buffer>;
	getAuxiliaryChannelInfo(channelId: Buffer): IAuxiliaryChannelInfo | undefined;
	/** Throws unless the peer is connected and advertises asset channels. */
	getAuxiliaryHtlcMode(peerPubkey: string): 'fixed' | 'legacy';
	openAuxiliaryChannel(
		peerPubkey: string,
		fundingSatoshis: bigint,
		descriptor: IAuxiliaryFundingDescriptor,
		pushMsat?: bigint
	): unknown;
	setAuxiliaryFundingData(
		peerPubkey: string,
		temporaryChannelId: Buffer,
		channelData: Buffer
	): void;
	fundAuxiliaryChannel(
		peerPubkey: string,
		temporaryChannelId: Buffer,
		txHex: string,
		outputIndex: number,
		channelData: Buffer
	): Buffer;
	/**
	 * Drops an open this node funded whose peer has not signed the first
	 * commitment. True when the engine can no longer take the peer's
	 * `funding_signed` for it, so it will never publish the funding
	 * transaction it was handed. False, with nothing changed, once it holds
	 * the peer's signature. An engine without this call drops such an open
	 * only by itself, when the peer disconnects.
	 */
	abandonAuxiliaryChannel?(
		peerPubkey: string,
		temporaryChannelId: Buffer
	): boolean;
	getChannelMonitorState(channelId: Buffer): IChainMonitorState | undefined;
	/**
	 * The HTLCs an asset payment went out as, in the order they were sent:
	 * the channel and HTLC id of each and, while it is in its channel, what
	 * it carries there. Empty for a hash that is no asset payment of this
	 * node, and for one whose record the engine has pruned.
	 */
	getAuxiliaryPaymentHtlcs?(paymentHash: Buffer): IAuxiliaryPaymentHtlc[];
	getPayment(paymentHash: Buffer): IPaymentInfo | undefined;
	/** Every invoice the engine keeps. Used to find one whose record here was never written. */
	listInvoices?(): { paymentHash: string; bolt11?: string }[];
	getInvoice(paymentHash: string):
		| {
				cancelledAt?: number;
				settledAt?: number;
				bolt11?: string;
				description?: string;
		  }
		| undefined;
	queryAuxiliaryRoute(
		channelId: Buffer,
		destination: Buffer,
		amountMsat: bigint,
		maxFirstHopMsat: bigint,
		finalCltvExpiry?: number,
		routingHints?: IAssetRoutingHint[][]
	): IAssetRoute | null;
	createInvoice(params: Record<string, unknown>): ICreateInvoiceResult;
	sendPaymentToRoute(...args: unknown[]): IPaymentInfo;
	closeChannel(channelId: Buffer, ...rest: unknown[]): unknown;
	forceCloseChannel(channelId: Buffer, ...rest: unknown[]): unknown;
}

/** A tapscript leaf with the control block that spends it. */
export interface ITaprootLeafSpend {
	script: Buffer;
	controlBlock: Buffer;
	leafVersion: number;
}

/**
 * The engine's taproot channel scripts the asset side is built on. Beignet
 * 0.41.0 and 0.42.0 keep them out of `beignet/lightning`.
 */
export interface IAssetScripts {
	buildTaprootSecondLevelOutput(
		revocationPubkey: Buffer,
		localDelayedPubkey: Buffer,
		toSelfDelay: number
	): { delay: ITaprootLeafSpend };
	buildTaprootOfferedHtlcOutput(
		revocationPubkey: Buffer,
		localHtlcPubkey: Buffer,
		remoteHtlcPubkey: Buffer,
		paymentHash: Buffer
	): { success: ITaprootLeafSpend; timeout: ITaprootLeafSpend };
	buildTaprootReceivedHtlcOutput(
		revocationPubkey: Buffer,
		localHtlcPubkey: Buffer,
		remoteHtlcPubkey: Buffer,
		paymentHash: Buffer,
		cltvExpiry: number
	): { success: ITaprootLeafSpend; timeout: ITaprootLeafSpend };
	/** The funding output whose key commits to the asset root. */
	createTaprootFundingScript(
		localFundingPubkey: Buffer,
		remoteFundingPubkey: Buffer,
		network: undefined,
		taprootMerkleRoot: Buffer
	): { internalKey: Buffer; p2trOutput: Buffer };
}

const SCRIPT_FUNCTIONS = [
	'buildTaprootSecondLevelOutput',
	'buildTaprootOfferedHtlcOutput',
	'buildTaprootReceivedHtlcOutput',
	'createTaprootFundingScript'
] as const;

const scriptModule = (): Record<string, unknown> | undefined =>
	(native as { script?: Record<string, unknown> }).script;

/** What the installed engine can do, by what it exposes. */
export interface AssetLightningSupport {
	/** True when asset channels can be opened, paid over and closed. */
	supported: boolean;
	/** The version in the engine's package.json, when it can be read. */
	engineVersion?: string;
	/** The node methods, script builders and feature bits the engine lacks. */
	missing: string[];
}

/** The node methods only an engine with asset channels has. */
const AUXILIARY_NODE_METHODS = [
	'registerRawCustomMessageTypes',
	'sendRawCustomMessage',
	'getPeerCustomRecords',
	'getAuxiliaryChannelInfo',
	'getAuxiliaryHtlcMode',
	'openAuxiliaryChannel',
	'setAuxiliaryFundingData',
	'fundAuxiliaryChannel',
	'getChannelMonitorState',
	'queryAuxiliaryRoute'
] as const;

/** Every node method the adapter calls. */
const NODE_METHODS = [
	...AUXILIARY_NODE_METHODS,
	'on',
	'off',
	'getNodeId',
	'getNodeInfo',
	'getCurrentBlockHeight',
	'listChannels',
	'listPeers',
	'getRawChannel',
	'getPayment',
	'getInvoice',
	'createInvoice',
	'sendPaymentToRoute',
	'closeChannel',
	'forceCloseChannel'
] as const;

/** The feature bit of the taproot overlay channel type an asset channel uses. */
const OVERLAY_FEATURE = 'OPTION_TAPROOT_OVERLAY';

const engineVersion = (): string | undefined => {
	try {
		// The engine's exports map may leave its package.json out.
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const version = (require('beignet/package.json') as { version?: unknown })
			.version;
		return typeof version === 'string' ? version : undefined;
	} catch {
		return undefined;
	}
};

/**
 * Whether the installed Beignet can run asset channels, found by looking at
 * what it exposes and never by its version: a build of the engine's asset
 * channel branch reports the version of the release it started from.
 */
export const assetLightningSupport = (): AssetLightningSupport => {
	const missing: string[] = [];
	const prototype = (
		native as { node?: { LightningNode?: { prototype?: unknown } } }
	).node?.LightningNode?.prototype as Record<string, unknown> | undefined;
	for (const method of AUXILIARY_NODE_METHODS)
		if (typeof prototype?.[method] !== 'function')
			missing.push(`LightningNode.${method}`);
	const script = scriptModule();
	for (const name of SCRIPT_FUNCTIONS)
		if (typeof script?.[name] !== 'function') missing.push(`script.${name}`);
	const features = (native as { features?: { Feature?: object } }).features
		?.Feature as Record<string, unknown> | undefined;
	if (typeof features?.[OVERLAY_FEATURE] !== 'number')
		missing.push(`Feature.${OVERLAY_FEATURE}`);
	const version = engineVersion();
	return {
		supported: missing.length === 0,
		...(version === undefined ? {} : { engineVersion: version }),
		missing
	};
};

/** Throws `Unsupported` unless the installed engine can run asset channels. */
export const requireAssetLightningSupport = (): void => {
	const support = assetLightningSupport();
	if (!support.supported)
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			`this Beignet${support.engineVersion ? ` (${support.engineVersion})` : ''} has no asset channels: it lacks ${support.missing.join(', ')}`
		);
};

/** The engine's taproot channel scripts, or `Unsupported`. */
export const scripts = (): IAssetScripts => {
	const script = scriptModule();
	const missing = SCRIPT_FUNCTIONS.filter(
		(name) => typeof script?.[name] !== 'function'
	);
	if (missing.length)
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			`this Beignet does not export ${missing.map((name) => `script.${name}`).join(', ')}`
		);
	return script as unknown as IAssetScripts;
};

/** The node as the adapter calls it, or `Unsupported` naming what it lacks. */
export const requireAssetNode = (node: unknown): IAssetNode => {
	const candidate = node as Record<string, unknown> | null | undefined;
	const missing = NODE_METHODS.filter(
		(method) => typeof candidate?.[method] !== 'function'
	);
	if (missing.length)
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			`the Lightning node has no ${missing.join(', ')}`
		);
	return node as IAssetNode;
};

/**
 * Asks the engine for an invoice whose only routing hint is the peer's quote
 * alias. An asset invoice must not advertise the wallet's ordinary channels:
 * a payment arriving over one would settle it in satoshis.
 */
export const createAssetInvoice = (
	node: IAssetNode,
	request: IAssetInvoiceRequest
): ICreateInvoiceResult =>
	node.createInvoice({
		amountMsat: request.amountMsat,
		description: request.description,
		expiry: request.expiry,
		minFinalCltvExpiry: request.minFinalCltvExpiry,
		omitAutomaticRoutingHints: true,
		extraRoutingHints: request.routingHints
	});

/**
 * True for the engine branch the asset channel work started on, which takes
 * the asset side of a payment as the eighth positional argument. The engine
 * that replaces it takes a trailing options object after `paymentMetadata`.
 */
const takesPositionalAssetPayment = (node: IAssetNode): boolean =>
	node.sendPaymentToRoute.length === 8 &&
	typeof (native as { watchtower?: Record<string, unknown> }).watchtower
		?.buildAuxiliaryChildRemedy === 'function';

/**
 * Sends one asset HTLC along `route`. The asset records travel in
 * `assetPayment`; an engine handed them in the wrong place would send an
 * ordinary payment, so the two calling conventions are told apart here and
 * nowhere else.
 */
export const sendAssetPayment = (
	node: IAssetNode,
	request: IAssetPaymentRequest
): IPaymentInfo => {
	const leading = [
		request.route,
		request.paymentHash,
		request.finalCltvExpiry,
		request.paymentSecret,
		request.totalMsat,
		undefined,
		undefined
	];
	return takesPositionalAssetPayment(node)
		? node.sendPaymentToRoute(...leading, request.assetPayment)
		: node.sendPaymentToRoute(...leading, undefined, {
				assetPayment: request.assetPayment
			});
};

/**
 * What an extension attachment hands the engine so the node it builds can
 * hold asset channels. `bind` is called with the node once it exists.
 */
export interface AssetLightningAttachment<F = unknown> {
	auxiliaryChannels: IAuxiliaryChannelConfig;
	/**
	 * What the engine may spend on the fee of a sweep whose outputs are
	 * fixed, exactly as the host was given it.
	 */
	fixedOutputFees: F;
	bind(node: unknown): void;
}
