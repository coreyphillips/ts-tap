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
import { lightning, TapError } from 'ts-tap';
import type { WalletSpliceObservation } from './lightning-dual-splice-adoption';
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
	/**
	 * Its units by asset ID, for an HTLC of a channel of the private splice
	 * profile only; absent on 'never-sent'.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	outcome: 'fulfilled' | 'failed';
	/**
	 * Only on a failed outcome of an HTLC this node received: the node had
	 * decided to settle it and its preimage left the node, in a fulfil made
	 * in the channel or in a claim it signed for the chain, and the payer
	 * took the output back all the same. The HTLC was not received.
	 */
	preimageRevealed?: true;
}

/**
 * What the engine's resolution hook is given. `never-sent` is the end of a
 * part of an outgoing asset payment that was recorded and whose HTLC never
 * entered its channel, found when the node is restored: it carries the HTLC
 * id the part was prepared for, no units and no custom records, and the
 * channel gives that id to its next HTLC. A later engine may name an
 * outcome this adapter does not know.
 */
export type IAuxiliaryHtlcResolved = Omit<
	IAuxiliaryHtlcResolution,
	'outcome'
> & {
	outcome: IAuxiliaryHtlcResolution['outcome'] | 'never-sent';
	/** Absent on a channel of the private splice profile. */
	state?: IChannelState;
	peerPubkey: string;
	channelId: Buffer;
};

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
	/**
	 * The views of the peer's commitments that are revoked. The engine moves
	 * a view here when its commitment is revoked, and holds here the one of
	 * a revoked commitment seen on the chain.
	 */
	revokedCommitments?: Map<bigint, IAuxiliaryCommitmentData>;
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
	/** Absent on an overlay channel: a channel of the private splice profile answers `IProfileChannelInfo`. */
	kind?: undefined;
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
	/**
	 * How many outcomes of the channel's asset HTLCs the host has not taken
	 * yet (`onHtlcResolved` has not returned for them). Present only when
	 * there are some, and only from an engine that states
	 * `IAuxiliaryChannelInfo.undeliveredOutcomes`.
	 */
	undeliveredOutcomes?: number;
}

/** Units of one asset ID, as an update round and a profile HTLC carry them. */
export interface IAssetUpdateAmount {
	assetId: string;
	units: bigint;
}

/** An HTLC in flight on a channel of the private splice profile. */
export interface IProfileChannelHtlc extends IAuxiliaryChannelHtlc {
	/** Its units by asset ID; `auxiliaryAmount` is their sum. */
	allocations?: readonly IAssetUpdateAmount[];
	/** The host record its add carried, when not empty. */
	hostRecord?: Buffer;
}

/**
 * A channel of the private splice profile, whose payments ride its update
 * rounds: no channel data and no unit balances, which the host keeps from
 * the views it signed. The engine answers it only to a host that declares
 * the payments version.
 */
export interface IProfileChannelInfo extends Omit<
	IAuxiliaryChannelInfo,
	'kind' | 'localAssetBalance' | 'remoteAssetBalance'
> {
	kind: 'profile';
	localAssetBalance?: undefined;
	remoteAssetBalance?: undefined;
	/** This node's changes in the outbox, not yet carried by a round both sides revoked for. */
	outbox?: number;
	/** Deliveries to the payment layer not yet acked. */
	undelivered?: number;
	/** A round, or a record of one, at the next height. */
	roundInProgress?: true;
	/** A round past this node's offer failed and has made no progress since. */
	roundStuck?: true;
	htlcs: IProfileChannelHtlc[];
}

/** The asset side of one outgoing HTLC. */
export interface IAuxiliaryPayment {
	/** The circuit whose quote was reserved before the engine admits it. */
	expectedHtlcId?: bigint;
	channelId: Buffer;
	wireAmountMsat: bigint;
	/** Empty over a channel of the private splice profile. */
	customRecords: CustomRecords;
	/** Its units by asset ID, over a channel of the private splice profile only. */
	allocations?: readonly IAssetUpdateAmount[];
	/** The host's record of it, at most 1,024 bytes, over a channel of the profile only. */
	hostRecord?: Buffer;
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

/** An asset opening at its point of no return, as the engine reports it. */
export interface IAuxiliaryFundingSigned {
	channelId: Buffer;
	temporaryChannelId: Buffer;
	peerPubkey: string;
	fundingTxid: Buffer;
	fundingOutputIndex: number;
}

/** One HTLC an asset payment went out as. */
export interface IAuxiliaryPaymentHtlc {
	channelId: Buffer;
	htlcId: bigint;
	/**
	 * What the HTLC is worth to the payment: for a host that sets
	 * `sendInParts`, what its route's final hop receives.
	 */
	amountMsat: bigint;
	/** For a host that sets `sendInParts`: what its route asked its first hop to carry. */
	routeAmountMsat?: bigint;
	/** For a host that sets `sendInParts`: the carrier it went out with. */
	wireAmountMsat?: bigint;
	/** For a host that sets `sendInParts`: set once it ended without paying. */
	failed?: true;
	/** The HTLC as its channel holds it, while it is in flight there. */
	htlc?: IAuxiliaryChannelHtlc;
}

/** An incoming asset HTLC, for the host to value against its quote. */
export interface IAuxiliaryIncomingHtlc {
	/** Absent for an HTLC of a channel of the private splice profile. */
	state?: IChannelState;
	peerPubkey: string;
	channelId: Buffer;
	htlcId: bigint;
	paymentHash: Buffer;
	wireAmountMsat: bigint;
	customRecords: CustomRecords;
	/** Its units by asset ID, for an HTLC of a channel of the profile only. */
	allocations?: readonly IAssetUpdateAmount[];
	/** The host record its add carried, when not empty. */
	hostRecord?: Buffer;
	/**
	 * The onion's own figures: what the payer says this HTLC delivers, and
	 * for a payment in parts the total it declares for all of them.
	 */
	hopPayload: { amountToForwardMsat?: bigint; totalMsat?: bigint };
	isFinalHop: boolean;
	/**
	 * For a part of a payment the engine collects (`receiveInParts`), the
	 * other parts of its set still committed, each at the value this hook
	 * gave it.
	 */
	acceptedHtlcs: readonly {
		channelId: Buffer;
		htlcId: bigint;
		amountMsat: bigint;
	}[];
	/**
	 * The engine's record of the invoice of the payment hash, when it has
	 * one: its string, from which what it offered is read, and whether it
	 * is a hold invoice.
	 */
	invoice?: { paymentHash?: string; bolt11: string; hold?: boolean };
}

/**
 * Forwards with an asset leg, copied from the engine's
 * `src/lightning/channel/auxiliary-forward.ts`: the build whose
 * `AUXILIARY_CHANNELS_API.surfaces` names `prepareForward` asks its host
 * about a forward when either leg is an asset leg. The contract is the
 * engine's `docs/EXTENSIONS.md`, "Forwards with an asset leg".
 */
/** The HTLC a forward came in on, irrevocably committed on its channel. */
export interface IAuxiliaryForwardIncoming {
	channelId: Buffer;
	peerPubkey: string;
	htlcId: bigint;
	/** The bitcoin the HTLC carries on the wire: for an asset leg, its carrier. */
	wireAmountMsat: bigint;
	cltvExpiry: number;
	/** The asset units the HTLC carries. Absent for a plain bitcoin HTLC. */
	auxiliaryAmount?: bigint;
	/** The custom records it was added with. Empty for a plain bitcoin HTLC. */
	customRecords: CustomRecords;
	/** It came in on an asset channel. */
	auxiliaryChannel: boolean;
	/** 'profile' when it came in on a channel of the private splice profile. */
	kind?: 'profile';
	/** Its units by asset ID, on a channel of the profile only. */
	allocations?: readonly IAssetUpdateAmount[];
	/** The host record its add carried, when not empty. */
	hostRecord?: Buffer;
}

/** A channel of the node that a forward's next hop names. */
export interface IAuxiliaryForwardChannel {
	channelId: Buffer;
	peerPubkey: string;
	/** It is an asset channel. */
	auxiliaryChannel: boolean;
	/** 'profile' for a channel of the private splice profile. */
	kind?: 'profile';
}

/** A forward the host is asked about, once for each incoming HTLC. */
export interface IAuxiliaryForwardRequest {
	paymentHash: Buffer;
	incoming: IAuxiliaryForwardIncoming;
	/** The next hop the onion names. */
	shortChannelId: Buffer;
	/** What the onion asks the node to forward: what the outgoing leg is worth. */
	amountToForwardMsat: bigint;
	/** The expiry the onion asks of the outgoing HTLC, a block height. */
	outgoingCltvExpiry: number;
	/** The channel of the node that `shortChannelId` names. Absent when it has none. */
	outgoing?: IAuxiliaryForwardChannel;
}

/**
 * What the host answers for a forward it takes on: exactly the fields the
 * forward's legs call for, and no key whose value is undefined.
 */
export interface IAuxiliaryForwardTerms {
	/** Given when the request has no `outgoing`, and only then. */
	outgoingChannel?: { channelId: Buffer; peerPubkey: string };
	/** Given when the incoming leg is an asset leg, and only then. */
	incomingValueMsat?: bigint;
	/**
	 * Given when the outgoing leg is an asset leg, and only then. Over a
	 * channel of the private splice profile its units go in `allocations`,
	 * with an optional `hostRecord`, never in custom records.
	 */
	outgoingHtlc?: {
		customRecords: CustomRecords;
		wireAmountMsat: bigint;
		allocations?: readonly IAssetUpdateAmount[];
		hostRecord?: Buffer;
	};
}

/** The end of one leg of a forward the host took on. */
export interface IAuxiliaryForwardLegResolution {
	paymentHash: Buffer;
	/** The forward, by the HTLC it came in on. */
	incomingChannelId: Buffer;
	incomingHtlcId: bigint;
	leg: 'incoming' | 'outgoing';
	/** The channel of the leg. For a leg never offered, absent when there was none. */
	channelId?: Buffer;
	/** The id of its HTLC on that channel. Absent for a leg never offered. */
	htlcId?: bigint;
	outcome: 'fulfilled' | 'failed' | 'never-offered';
	/** It ended on the chain, and not by a message in its channel. */
	onChain: boolean;
	/** The asset units its HTLC carried. Absent for a bitcoin leg. */
	auxiliaryAmount?: bigint;
	/**
	 * The units of an offered leg of the private splice profile, by asset
	 * ID; `auxiliaryAmount` is their sum.
	 */
	allocations?: readonly IAssetUpdateAmount[];
	/** The custom records its HTLC carried. Empty for a bitcoin leg. */
	customRecords: CustomRecords;
	/**
	 * Only on a failed incoming leg: the node had claimed it with the
	 * preimage, and the payer took the output back all the same.
	 */
	preimageRevealed?: true;
}

/** A channel object, as far as the adapter reads one. */
export interface IAssetChannel {
	getFullState(): IChannelState;
	/**
	 * What this side can add in HTLCs above its reserve and, when it funded
	 * the channel, the commitment fee: the ceiling the engine itself holds
	 * an add to.
	 */
	getSpendableOutboundMsat?(): bigint;
	getFundingPubkeys(): { local: Buffer; remote: Buffer } | null | undefined;
}

/**
 * Asset channel support, as the engine takes it in its node config under
 * `auxiliaryChannels`.
 */

export interface IDualOpeningMessage {
	fundingPubkey: Buffer;
	paymentBasepoint: Buffer;
	fundingSatoshis: bigint;
}
export interface IAssetOpenContext {
	/** Original local wallet generation, read by the engine at enrollment. */
	walletGeneration?: 4 | 5;
	peer: string;
	isInitiator: boolean;
	channelId: Buffer;
	attempt: Buffer;
	open: IDualOpeningMessage & { fundingFeeratePerkw: number; locktime: number };
	accept: IDualOpeningMessage & { minimumDepth: number };
}
export type AssetOpenPair<T> = readonly [initiator: T, acceptor: T];
export interface IAssetOpenDescription {
	inputs: {
		serialId: bigint;
		txid: Buffer;
		vout: number;
		sequence: number;
		prevTx: Buffer;
	}[];
	outputs: readonly {
		serialId: bigint;
		kind: 'funding' | 'change';
		valueSats: bigint;
		descriptorHash: Buffer;
	}[];
}
export interface IAssetOpenPlan {
	digest: Buffer;
	consent(): Promise<Buffer>;
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetOpenFunding>;
}
export interface IAssetOpenFunding {
	transaction: Buffer;
	fundingRoot: Buffer;
	proofDigest: Buffer;
	fundingProofs: Buffer;
}
export interface IOpeningCandidate {
	channelId: string;
	fundingTxHex: string;
	fundingOutputIndex: number;
	isInitiator: boolean;
	minimumDepth: number;
	inputs: { prevTxHex: string; isLocal: boolean; serialId: string }[];
}
export interface IOpeningView {
	tx: bitcoin.Transaction;
	outputMap: {
		toLocal?: number;
		toRemote?: number;
		anchorLocal?: number;
		anchorRemote?: number;
	};
	keys: { revocationPubkey: Buffer; localDelayedPubkey: Buffer };
	toSelfDelay: number;
}
export interface IAssetOpenExitContext {
	opening: IAssetOpenContext;
	funding: IAssetOpenFunding;
	candidate: IOpeningCandidate;
	local: IOpeningView;
	remote: IOpeningView;
}
export interface IAssetOpenExit {
	payoutRevocationKey?: string;
	toLocal?: { script: string; leafVersion?: number };
	toRemote?: { script: string; leafVersion?: number };
	proofs: string;
}
export interface WalletFundingHop {
	parentTxid: string;
	parentOutputIndex: number;
	fundingTxid: string;
	fundingOutputIndex: number;
	fundingTxHex: string;
}
export interface IAssetOpeningPayout {
	fundingLineage?: readonly WalletFundingHop[];
	walletGeneration?: 4 | 5;
	virtualPayout?: AssetPayoutScope;
	revocation?: { signVirtual(assetIdHex: string, digest: Buffer): Buffer };
	update?: {
		roundDigest: string;
		stateNumber: string;
		fundingTxid: string;
		fundingOutputIndex: number;
	};
	splice?: {
		finalDigest: string;
		stateNumber: string;
		generation: 'parent' | 'candidate';
		fundingTxid: string;
		fundingOutputIndex: number;
	};
	candidate: IOpeningCandidate;
	fundingProofs: Buffer;
	exitProofs: Buffer;
	holder: 'local' | 'remote';
	parent: bitcoin.Transaction;
	outputIndex: number;
	delay: number;
	feeRate: number;
	signSweep(
		unsigned: bitcoin.Transaction,
		prevTxs: readonly bitcoin.Transaction[]
	): Buffer[];
}
export interface AssetPayoutScope {
	channelId: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	stateNumber: string;
	revocationPubkey: Buffer;
}
export function assetPayoutRevocationKey(
	scope: AssetPayoutScope,
	assetId: string
): Buffer {
	const api = native.channel as typeof native.channel & {
		assetPayoutRevocationKey?(scope: AssetPayoutScope, assetId: string): Buffer;
	};
	if (!api.assetPayoutRevocationKey)
		throw Error('Engine lacks the asset payout revocation derivation');
	return api.assetPayoutRevocationKey(scope, assetId);
}
export interface IAssetOpeningHtlcPayout {
	fundingLineage?: readonly WalletFundingHop[];
	walletGeneration: 5;
	candidate: IOpeningCandidate;
	virtualPayout: AssetPayoutScope;
	fundingProofs: Buffer;
	exitProofs: Buffer;
	commitment: bitcoin.Transaction;
	parent: bitcoin.Transaction;
	holder: 'local' | 'remote';
	commitmentOutputIndex: number;
	outputIndex: number;
	kind: Exclude<
		IAuxiliarySweepInput['kind'],
		'to_local_delayed' | 'to_local_revocation' | 'to_remote'
	>;
	htlc: import('./lightning-dual-update-types').UpdateHtlc;
	keys: ICommitmentKeys;
	toSelfDelay: number;
	preimage?: Buffer;
	peerHtlcSignatures?: Buffer;
	childSignatureIndex: number;
	secondLevelTemplate: bitcoin.Transaction;
	transaction: bitcoin.Transaction;
	/**
	 * The wallet coins that pay the claim's fee, present only when the
	 * carrier cannot pay it: inputs 1 to n of `transaction`, `hash` in the
	 * order of `Transaction.ins`. Output 0 is the carrier whole and output 1
	 * the wallet's P2WPKH change. The host sets output 0's script, calls
	 * `signSweep`, keeps every other input and output as given (their
	 * witnesses empty: the wallet signs them after) and accounts no units to
	 * output 1.
	 */
	feeInputs?: {
		hash: Buffer;
		index: number;
		sequence: number;
		script: Buffer;
		value: bigint;
	}[];
	signSweep(tx: bitcoin.Transaction): Buffer[];
	signVirtual(spend: {
		assetId: string;
		stage: 'commitment' | 'second-level';
		inputRoot: Buffer;
		outputRoot: Buffer;
		lockTime: number;
		sequence: number;
	}): Buffer;
}
/** The attempt a conversion host call concerns (#2151). */
export interface IAssetConversionContext {
	channelId: string;
	peer: string;
	/** The engine's attempt id: its hex keys this host's record. */
	attempt: Buffer;
	isInitiator: boolean;
	/** Whether this side opened the channel: the role the terms name it by. */
	isOpener: boolean;
	parent: {
		/** In display order. */
		txid: string;
		outputIndex: number;
		stateNumber: string;
		type: 'plain' | 'asset';
		channelType: string;
	};
	/** `to-plain` is the engine's name here for what its later calls name `to-bitcoin`. */
	direction: 'to-plain' | 'to-asset';
}

/** A side of a channel by its role in the opening: how conversion terms name it. */
export type OpeningRole = 'opener' | 'acceptor';
/** One value for each opening role. */
export interface ByOpeningRole<T> {
	opener: T;
	acceptor: T;
}

/**
 * The parent's facts the engine checks a conversion's terms against, from
 * the read its own checks make, by opening role in the terms' own forms
 * (#2151). Given only to the two terms calls.
 */
export interface IAssetConversionParentFacts {
	/** Lowercase hex; the terms' `targetType` must equal it. */
	targetType: string;
	/** Decimal sats; the terms' `candidate.dustLimitSats` must equal it. */
	dustLimitSats: ByOpeningRole<string>;
	/** The terms' `candidate.maxAcceptedHtlcs` must equal it. */
	maxAcceptedHtlcs: ByOpeningRole<number>;
	/** The terms' `firstCommitment.commitmentFeeratePerKw` must equal it. */
	commitmentFeeratePerKw: number;
	/** Decimal sats: the parent funding output's value. */
	parentValueSats: string;
	/**
	 * Decimal msat: each role's balance at the parent's state, before the
	 * commitment fee and the anchors. How the trade splits them is the
	 * hosts' agreement.
	 */
	balanceMsat: ByOpeningRole<string>;
}
/** The context of the two terms calls: the attempt's, with the parent's facts. */
export interface IAssetConversionTermsContext extends IAssetConversionContext {
	facts: IAssetConversionParentFacts;
}
/**
 * The released candidate at a block, as the engine's lock hands it to the
 * three funding members (#2151 T4a2): the splice's observation (the
 * channel, the final digest in hex, the candidate's txid in display order
 * and output, the block and its height, and `currentLock()`) with the
 * attempt's peer, id and direction. It has no roles and no parent.
 */
export interface IAssetConversionFundingConfirmation extends WalletSpliceObservation {
	peer: string;
	attempt: Buffer;
	direction: 'to-asset' | 'to-bitcoin';
}
/**
 * The context of `signConversionCancel` (#2151 T4b1), as the engine's
 * Step 6c1 declares it: the released candidate unsigned, this side's
 * inputs of it (its anchors and coins alike) and the fee and target the
 * cancel must beat. Asked only of a side with inputs, so never of the
 * taker. The transactions are the engine's own bitcoinjs-lib objects.
 */
export interface IAssetConversionCancel {
	channelId: string;
	peer: string;
	/** The released attempt's 32-byte id. */
	attempt: Buffer;
	direction: 'to-asset' | 'to-bitcoin';
	/** Lowercase hex. */
	finalDigest: string;
	/** The candidate's txid, display order. */
	candidateTxid: string;
	/** The candidate, with no witnesses. */
	unsigned: bitcoin.Transaction;
	/** This side's inputs of the candidate: their outpoints (txid in display order), scripts and values. */
	inputs: {
		inputIndex: number;
		txid: string;
		vout: number;
		script: Buffer;
		value: bigint;
	}[];
	/** The candidate's whole fee, with this side's recorded bump child's fee. */
	candidateFeeSats: bigint;
	/** The target feerate: `min(ceil(rate), 250,000)` of the operator's rate or the estimate. */
	feeratePerKw: number;
	/** The operator asked, or the giver's taker never answered. */
	cause: 'operator' | 'timeout';
	/** This side's recorded bump child, fully signed, which the cancel evicts. */
	child?: bitcoin.Transaction;
}
/** What `signConversionCancel` answers (#2151 T4b1): the cancel, fully signed, and one prevout per input. */
export interface IAssetConversionCancelSigned {
	transaction: bitcoin.Transaction;
	prevouts: { scripts: Buffer[]; values: bigint[] };
}
/**
 * The context of `revertConversionFunding` (#2151 T4b2), as the engine's
 * Step 6a declares it: a released conversion ended without adopting, by a
 * conflict of one of its inputs, a close of its parent, or a stuck verdict
 * after its reconcile. The engine rebuilds it from its own rows at each
 * tell, and tells again at every start until an answer resolves.
 */
export interface IAssetConversionRevert {
	channelId: string;
	peer: string;
	/** The released attempt's 32-byte id. */
	attempt: Buffer;
	cause: 'conflict' | 'parent-close' | 'stuck';
	direction: 'to-asset' | 'to-bitcoin';
	/** Lowercase hex. */
	finalDigest: string;
	/** The candidate's txid, display order, and its funding output. */
	fundingTxid: string;
	fundingOutputIndex: number;
	/** The transaction that ended the conversion, display order, and its height. */
	conflictTxid: string;
	conflictHeight: number;
	/** The candidate's input it conflicted, and whether that input was this side's. */
	inputIndex: number;
	localInput: boolean;
}
/**
 * The terms of a conversion both hosts confirm by digest (#2151). Every
 * side is named by its opening role, so both build the same bytes; the
 * canonical form is JSON in this key order, the two optional keys left out
 * when absent.
 */
export interface IAssetConversionTerms {
	version: 1;
	/** 64 lowercase hex characters. */
	channelId: string;
	/** The live funding outpoint (display-order txid) and the state number. */
	parent: { txid: string; outputIndex: number; stateNumber: string };
	direction: 'to-plain' | 'to-asset';
	/** The target channel type, lowercase hex. */
	targetType: string;
	giver: OpeningRole;
	candidate: {
		dustLimitSats: ByOpeningRole<string>;
		maxAcceptedHtlcs: ByOpeningRole<number>;
	};
	/** Each role's signed splice contribution in satoshis. */
	contributions: ByOpeningRole<string>;
	units: {
		holder: OpeningRole;
		/** At most 16, ascending by asset ID. */
		issuances: { assetId: string; amount: string }[];
	};
	/** The candidate's first commitment: balances before its fee and anchors. */
	firstCommitment: {
		commitmentFeeratePerKw: number;
		balanceMsat: ByOpeningRole<string>;
		/** To an asset only, in the order of the issuances. */
		units?: { assetId: string; opener: string; acceptor: string }[];
	};
	fees: {
		fundingPayer: OpeningRole;
		budgets: ByOpeningRole<string>;
		feeratePerKw: number;
		/** To plain only. */
		withdrawalPayer?: OpeningRole;
	};
	/** The hosts' agreement: 1 to 64 bytes in lowercase hex, and an expiry in unix seconds. */
	agreement: { reference: string; expiresAt: number };
	lockDepth: number;
}
/**
 * What the engine's start of a conversion resolves with once the terms are
 * sent (#2151): the attempt and the terms digest in lowercase hex.
 */
export interface IConversionStartResult {
	started: true;
	channelId: string;
	attempt: string;
	termsDigest: string;
	direction: 'to-plain' | 'to-asset';
}
/**
 * A channel's conversion as the engine's listing gives it: the newest
 * attempt only, and without the agreement's reference (#2151).
 */
export interface IConversionStatus {
	state:
		| 'pending'
		| 'withdrawn'
		| 'released'
		| 'funded'
		| 'cancelled'
		| 'adopted'
		| 'reverted'
		| 'parent-closed'
		| 'stuck'
		| 'unreadable';
	attempt?: string;
	direction?: 'to-plain' | 'to-asset';
	giver?: OpeningRole;
	isInitiator?: boolean;
	agreementDigest?: string;
	candidateTxid?: string;
	/** A peer's text where the peer ended it: data only. */
	reason?: string;
	/** `pending` from the store only: no live attempt holds the record. */
	orphan?: true;
	unanswered?: true;
	conflicted?: true;
	bumpTxid?: string;
	cancelTxid?: string;
	/** The conversion holds the channel. */
	held?: true;
	revertedConfirmed?: true;
}
/**
 * What the engine knows of a conversion's bitcoin side, rebuilt for each
 * describe and prepare call, initiator first where paired (#2151 T2b).
 */
export interface IAssetConversionBitcoin {
	/** The candidate funding keys, from `splice_init` and `splice_ack`. */
	fundingKeys: AssetOpenPair<Buffer>;
	/** `splice_init.locktime`. */
	lockTime: number;
	/** The terms' lock depth. */
	minimumDepth: number;
	/** The terms' funding feerate. */
	feeratePerKw: number;
	parent: {
		type: 'plain' | 'asset';
		channelType: string;
		/** The live funding output's value. */
		valueSats: bigint;
		/** The parent funding keys. */
		fundingKeys: AssetOpenPair<Buffer>;
		/** An asset parent's funding root, and only there. */
		root?: Buffer;
	};
	candidate: {
		type: 'plain' | 'asset';
		channelType: string;
		maxAcceptedHtlcs: AssetOpenPair<number>;
		dustLimitSats: AssetOpenPair<bigint>;
	};
}
/** Units of one issuance that move in a conversion (#2151 T2b). */
export interface IAssetConversionMovement {
	/** 64 lowercase hex characters. */
	assetId: string;
	/** The side whose units move: from its channel balance (to bitcoin) or its own inputs (to an asset). */
	from: 'initiator' | 'acceptor';
	/** The output that receives them. */
	outputSerial: bigint;
	units: bigint;
}
/**
 * A host's description of a conversion's layout, initiator first where
 * paired (#2151 T2b): both hosts give the same one for an attempt.
 */
export interface IAssetConversionDescription {
	inputs: readonly {
		serialId: bigint;
		txid: Buffer;
		vout: number;
		sequence: number;
		/** The parent's funding output, the one input without `prevTx`. */
		isShared: boolean;
		prevTx?: Buffer;
	}[];
	outputs: readonly {
		serialId: bigint;
		kind: 'funding' | 'withdrawal' | 'change';
		valueSats: bigint;
		descriptorHash: Buffer;
	}[];
	movements: readonly IAssetConversionMovement[];
	/** To bitcoin: the parent's funded issuances by holder. To an asset: empty. */
	parentUnits: readonly {
		assetId: string;
		initiator: bigint;
		acceptor: bigint;
	}[];
	/** Two. */
	feeBudgets: readonly bigint[];
	/** Two. */
	relativeSatoshis: readonly bigint[];
	/** To an asset only: each holder's commitment record limits. */
	commitmentRecordLimits?: readonly (readonly {
		type: bigint;
		maxBytes: number;
	}[])[];
}
/** The plan's frozen funding (#2151 T2b). */
export interface IAssetConversionFunding {
	layoutDigest: Buffer;
	transaction: Buffer;
	/** To an asset sha256(fundingProofs); to bitcoin the withdrawal proofs'. */
	proofDigest: Buffer;
	/** To an asset only: the candidate's funding root. */
	fundingRoot?: Buffer;
	/** To an asset only: the candidate's funding proofs, 1 byte to 4 MiB. */
	fundingProofs?: Buffer;
}
/**
 * The plan over the layout the engine checked and hashed (#2151 T2b): its
 * digest is equal at both hosts, and each call answers once.
 */
export interface IAssetConversionPlan {
	/** 32 bytes. */
	digest: Buffer;
	/** This side's 64-byte consent to the plan. */
	consent(): Promise<Buffer>;
	/** This side's asset authorizations, given both consents. */
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	/** The unsigned funding transaction, from both consents and both authorizations. */
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetConversionFunding>;
}
/**
 * The channel state a cooperative close pays out (#202 TC2): the engine's
 * close types, as `channel/asset-close-provider` of its 0.47.4 declares
 * them. Pairs are in the channel opener's order.
 */
export interface IAssetCloseParent {
	/** The live funding output, its txid in internal byte order. */
	oldOutpoint: { hash: Buffer; index: number };
	stateNumber: bigint;
	/** None at state 0. */
	priorDigest?: Buffer;
}
export interface IAssetCloseContext extends IAssetCloseParent {
	channelId: string;
	peer: string;
	/** 32 bytes, the same on both sides, bound to the opener's fresh nonce. */
	attempt: Buffer;
	/** This side opened the channel. */
	isInitiator: boolean;
	walletGeneration: 5;
	/** The device's state now, or nothing once the close cannot go on. */
	currentParent(): IAssetCloseParent | undefined;
}
/** The engine's facts of a close. */
export interface IAssetCloseBitcoin {
	fundingKeys: AssetOpenPair<Buffer>;
	fundingRoot: Buffer;
	fundingSats: bigint;
	/** Whole satoshis of each side's balance, before the fee. */
	balances: AssetOpenPair<bigint>;
	/** Each side's `shutdown` script. */
	scripts: AssetOpenPair<Buffer>;
	feeratePerKw: number;
}
/** One output of the closing transaction, in transaction order. */
export interface IAssetCloseOutput {
	owner: 'initiator' | 'acceptor';
	kind: 'asset' | 'bitcoin';
	valueSats: bigint;
	/** 32 bytes. */
	descriptorHash: Buffer;
	/** Empty for `bitcoin`. */
	units: readonly { assetId: string; units: bigint }[];
}
export interface IAssetCloseDescription {
	outputs: readonly IAssetCloseOutput[];
	/** The units of each holder at the state, from this host's own ledger. */
	parentUnits: readonly {
		assetId: string;
		initiator: bigint;
		acceptor: bigint;
	}[];
}
export interface IAssetCloseFinal {
	layoutDigest: Buffer;
	/** Unsigned. */
	transaction: Buffer;
	/** 32 bytes, equal on both sides. */
	proofDigest: Buffer;
}
export interface IAssetClosePlan {
	/** 32 bytes. */
	digest: Buffer;
	consent(): Promise<Buffer>;
	authorize(consents: AssetOpenPair<Buffer>): Promise<Buffer>;
	finalize(
		consents: AssetOpenPair<Buffer>,
		authorizations: AssetOpenPair<Buffer>
	): Promise<IAssetCloseFinal>;
}
export interface IAssetCloseReceipt {
	channelId: string;
	peer: string;
	attempt: Buffer;
	/** Lowercase hex. */
	finalDigest: string;
	/** Display order. */
	txid: string;
}
/**
 * A funding output as a conversion's exit views name it (#2151 T3a): its
 * transaction, its index and this side's view of its two keys.
 */
export interface IFinalFundingReference {
	fundingTxHex: string;
	fundingOutputIndex: number;
	localFundingPubkey: string;
	remoteFundingPubkey: string;
	/** The engine's own key index; the host takes it as given. */
	localFundingKeyIndex: number;
}
/** One side's six channel points, lowercase hex. */
type FinalOpeningBasepoints = Record<
	| 'fundingPubkey'
	| 'revocationBasepoint'
	| 'paymentBasepoint'
	| 'delayedPaymentBasepoint'
	| 'htlcBasepoint'
	| 'firstPerCommitmentPoint',
	string
>;
/** A channel's commitment terms, as the engine keeps them from its opening. */
export interface IFinalOpeningTerms {
	localBasepoints: FinalOpeningBasepoints;
	remoteBasepoints: FinalOpeningBasepoints;
	localToSelfDelay: number;
	remoteToSelfDelay: number;
	localDustLimitSatoshis: number;
	remoteDustLimitSatoshis: number;
	commitmentFeeratePerKw: number;
}
/**
 * One branch of a conversion's exits as a host sees it (#2151 T3a): its
 * type, funding and both holders' views, built without leaves. The holders
 * are the update round's own holder view, which takes what the engine
 * hands. No released engine names a branch's depth; one that does names
 * the parent's recorded depth and the candidate's lock depth.
 */
export type IAssetConversionHostBranch =
	| {
			type: 'plain';
			channelType: string;
			funding: IFinalFundingReference;
			local: import('./lightning-dual-update-types').UpdateHolder;
			remote: import('./lightning-dual-update-types').UpdateHolder;
			minimumDepth?: number;
	  }
	| {
			type: 'asset';
			channelType: string;
			funding: IFinalFundingReference;
			fundingRoot: Buffer;
			local: import('./lightning-dual-update-types').UpdateHolder;
			remote: import('./lightning-dual-update-types').UpdateHolder;
			minimumDepth?: number;
	  };
/** To bitcoin: one withdrawal movement of the layout, at its output in the frozen funding. */
export interface IAssetConversionWithdrawal {
	assetId: string;
	/** The side whose units move. */
	from: 'initiator' | 'acceptor';
	outputSerial: bigint;
	/** The output's index in the frozen funding transaction. */
	outputIndex: number;
	units: bigint;
	/** The output's owner by serial parity: the buyer. */
	owner: 'local' | 'remote';
}
/** What both hosts sign and verify a conversion's exits against (#2151 T3a). */
export interface IAssetConversionHostExitViews {
	/** The candidate's commitment terms: the channel's, at the terms' commitment feerate. */
	terms: IFinalOpeningTerms;
	originalInitiator: boolean;
	finalDigest: Buffer;
	layoutDigest: Buffer;
	fundingFeeratePerkw: number;
	/** Initiator first. */
	paymentBasepoints: AssetOpenPair<Buffer>;
	/** The current type at N on the live funding. */
	parent: IAssetConversionHostBranch;
	/** The target type at N on the candidate's funding. */
	candidate: IAssetConversionHostBranch;
	/** To bitcoin: the layout's withdrawal movements. Absent to an asset. */
	withdrawals?: readonly IAssetConversionWithdrawal[];
}
/**
 * A host's verified exit evidence (#2151 T3a): an asset branch's holder
 * leaves and proofs, and `null`, written out, for a plain branch.
 */
export interface IAssetConversionExitEvidence {
	parent: Record<'local' | 'remote', IAssetOpenExit> | null;
	candidate: Record<'local' | 'remote', IAssetOpenExit> | null;
}
/** A retained exit's leaf, in hex (#2151 T3b). */
export interface IStoredSpliceLeaf {
	script: string;
	leafVersion?: number;
}
/** An HTLC of a retained asset holder: a conversion's holders have none. */
export interface IStoredSpliceHtlc {
	id: string;
	offeredBy: 'local' | 'peer';
	amountMsat: string;
	paymentHash: string;
	cltvExpiry: number;
	outputIndex: number | null;
	outputLeaf: IStoredSpliceLeaf | null;
	secondLevelLeaf: IStoredSpliceLeaf | null;
}
/** One holder of a retained asset branch, as the engine stores it (#2151 T3b). */
export interface IAssetSpliceHolderRecovery {
	point: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
	/** The holder's own balance output: its `to_local`, or its `to_remote` in the peer's commitment, units or none. */
	ownedOutputIndex: number | null;
	toLocal: IStoredSpliceLeaf | null;
	toRemote: IStoredSpliceLeaf | null;
	htlcs: IStoredSpliceHtlc[];
}
/** One holder of a retained plain branch (#2151 T3b). */
export interface IPlainHolderRecovery {
	point: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
	feeratePerKw: number;
	htlcs: [];
}
/** A conversion's plain branch as the engine retains it (#2151 T3b). */
export interface IPlainExitBranch {
	type: 'plain';
	channelType: string;
	minimumDepth: number;
	funding: IFinalFundingReference;
	fundingTxid: string;
	outputIndex: number;
	localCommitment: string;
	remoteCommitment: string;
	localRecovery: IPlainHolderRecovery;
	remoteRecovery: IPlainHolderRecovery;
}
/** A conversion's asset branch as the engine retains it (#2151 T3b). */
export interface IAssetExitBranch {
	type: 'asset';
	feeratePerKw: number;
	minimumDepth: number;
	funding: IFinalFundingReference;
	localRecovery: IAssetSpliceHolderRecovery;
	remoteRecovery: IAssetSpliceHolderRecovery;
	fundingTxid: string;
	outputIndex: number;
	fundingRoot: string;
	fundingProofs: string;
	localCommitment: string;
	localProofs: string;
	remoteCommitment: string;
	remoteProofs: string;
}
export type IFinalExitBranch = IAssetExitBranch | IPlainExitBranch;
/** To bitcoin, at the buyer: one owned withdrawal movement and the proof file of its output and issuance (#2151 T3b). */
export interface IAssetConversionWithdrawalReceipt {
	outputIndex: number;
	assetId: string;
	/** Decimal. */
	units: string;
	/** The proof file, hex: two movements into one output and issuance carry the same one. */
	proof: string;
}
/**
 * What a host retains of a conversion's exits (#2151 T3b): both branches
 * as the engine retains them and, to bitcoin at the buyer, one withdrawal
 * receipt per owned movement.
 */
export interface IAssetConversionExitReceipt {
	channelId: string;
	finalDigest: string;
	stateNumber: string;
	parent: IFinalExitBranch;
	candidate: IFinalExitBranch;
	withdrawals: readonly IAssetConversionWithdrawalReceipt[];
}

/** A listing row with the conversion an engine from 0.47.0 adds to it. */
export type ConversionChannelInfo = native.node.IChannelInfo & {
	conversion?: IConversionStatus;
};

export interface IAuxiliaryDualFunding {
	version: 1;
	assetSpliceRecoveryVersion?: 1;
	outputRecoveryReceipt?: import('./lightning-dual-funding').DualFundingWallet['outputRecoveryReceipt'];
	restoreOutputReceipt?: import('./lightning-dual-funding').DualFundingWallet['restoreOutputReceipt'];
	recoverHtlc?(
		ctx: IAssetOpeningHtlcPayout
	): Promise<bitcoin.Transaction | null>;
	retireHtlcPayout?: import('./lightning-dual-funding').DualFundingWallet['retireHtlcPayout'];
	/**
	 * Routed asset payments on the private splice profile: the host reads
	 * version 2 rounds, a malformed fail and the profile's hooks.
	 */
	assetSplicePaymentsVersion?: 1;
	/** Synchronous: a throw refuses the round with its text, before either side records it. */
	checkAssetUpdate?: import('./lightning-dual-funding').DualFundingWallet['checkAssetUpdate'];
	/**
	 * The conversion splice (#2151). The engine converts a channel only for
	 * a host with every conversion member, and then sets bit 463 itself.
	 */
	assetConversionVersion?: 1;
	/** How far below its own fee estimate the engine's floor goes, in sat/kw. */
	conversionFeerateMarginPerKw?: number;
	/** The initiator's terms of a conversion under the agreement `request.reference`. */
	conversionTerms?: import('./lightning-dual-conversion').DualConversionHost['conversionTerms'];
	/** Confirms the exact canonical terms and their digest at either side: only `true` confirms. */
	verifyConversionTerms?: import('./lightning-dual-conversion').DualConversionHost['verifyConversionTerms'];
	/** Called before a start too: after a restart the engine tells an end from its constructor. */
	abandonConversion?: import('./lightning-dual-conversion').DualConversionHost['abandonConversion'];
	/** This side's half of a verified conversion: the giver's coins and units, the taker's nothing (#2151 T2a). */
	proposeConversion?: import('./lightning-dual-conversion').DualConversionHost['proposeConversion'];
	/** The layout both proposals describe, the same at both hosts (#2151 T2b). */
	describeConversion?: import('./lightning-dual-conversion').DualConversionHost['describeConversion'];
	/** The plan over the layout the engine hashed: its calls answer once each (#2151 T2b). */
	prepareConversion?: import('./lightning-dual-conversion').DualConversionHost['prepareConversion'];
	/** This side's share of the candidate's exits at the channel's state, once per attempt (#2151 T3a). */
	signConversionExits?: import('./lightning-dual-conversion').DualConversionHost['signConversionExits'];
	/** Both shares checked, and the evidence the engine builds the candidate's commitments from (#2151 T3a). */
	verifyConversionExits?: import('./lightning-dual-conversion').DualConversionHost['verifyConversionExits'];
	/** Both branches of the exits as the engine retains them, and to bitcoin the buyer's withdrawal receipts (#2151 T3b). */
	retainConversionExits?: import('./lightning-dual-conversion').DualConversionHost['retainConversionExits'];
	/** This side's witnesses of the candidate funding, `[]` at the taker, kept before they are answered (#2151 T4a1). */
	signConversionFunding?: import('./lightning-dual-conversion').DualConversionHost['signConversionFunding'];
	/** The released candidate and its proofs at the lock depth, before this side's lock; writes nothing (#2151 T4a2). */
	verifyConversionFunding?: import('./lightning-dual-conversion').DualConversionHost['verifyConversionFunding'];
	/** The conversion's outcome imported at the adoption block, with the `digest/` and `era/` rows (#2151 T4a2). */
	confirmConversionFunding?: import('./lightning-dual-conversion').DualConversionHost['confirmConversionFunding'];
	/** The adopted candidate left the chain: what confirm imported is quarantined, and nothing is deleted (#2151 T4a2). */
	retractConversionFunding?: import('./lightning-dual-conversion').DualConversionHost['retractConversionFunding'];
	/** The giver's bitcoin-only cancel of a released candidate, kept before it is answered, and never broadcast (#2151 T4b1). */
	signConversionCancel?: import('./lightning-dual-conversion').DualConversionHost['signConversionCancel'];
	/**
	 * A released conversion ended without adopting, answered from the store
	 * alone, its wallet half run after it under the wallet lock (#2151 T4b2).
	 * Called before a start too, as abandon is: the engine tells a revert
	 * from its told pass. The fifteenth member, handed with the opt-in since
	 * #2151 T4b4: with it the host is complete, and a generation 6 node
	 * sets bit 463.
	 */
	revertConversionFunding?: import('./lightning-dual-conversion').DualConversionHost['revertConversionFunding'];
	/**
	 * The cooperative close (#202 TC3). The engine closes a channel this way
	 * only with a host that has every close member, and then sets bit 467
	 * itself.
	 */
	assetCloseVersion?: 1;
	/** This side's keys for its asset output. */
	proposeClose?: import('./lightning-dual-close').DualCloseHost['proposeClose'];
	/** The whole payout, the same at both hosts. */
	describeClose?: import('./lightning-dual-close').DualCloseHost['describeClose'];
	/** The plan over the layout the engine hashed. */
	prepareClose?: import('./lightning-dual-close').DualCloseHost['prepareClose'];
	/** The close's proofs kept before this side acknowledges it: from the store alone. */
	retainClose?: import('./lightning-dual-close').DualCloseHost['retainClose'];
	/** The close is 6 blocks deep: this side's units imported. */
	confirmClose?: import('./lightning-dual-close').DualCloseHost['confirmClose'];
	/** Called before a start too. */
	abandonClose?: import('./lightning-dual-close').DualCloseHost['abandonClose'];
	signAssetUpdateHtlcs?: import('./lightning-dual-funding').DualFundingWallet['signAssetUpdateHtlcs'];
	signAssetUpdateViews?: import('./lightning-dual-funding').DualFundingWallet['signAssetUpdateViews'];
	verifyAssetUpdateViews?: import('./lightning-dual-funding').DualFundingWallet['verifyAssetUpdateViews'];
	retainAssetUpdateViews?: import('./lightning-dual-funding').DualFundingWallet['retainAssetUpdateViews'];
	retainAssetUpdatePeerViews?: import('./lightning-dual-funding').DualFundingWallet['retainAssetUpdatePeerViews'];
	signSpliceExitHtlcs?: import('./lightning-dual-funding').DualFundingWallet['signSpliceExitHtlcs'];
	signSpliceExits?: import('./lightning-dual-funding').DualFundingWallet['signSpliceExits'];
	verifySpliceExits?: import('./lightning-dual-funding').DualFundingWallet['verifySpliceExits'];
	retainSpliceExits?: import('./lightning-dual-funding').DualFundingWallet['retainSpliceExits'];
	signSpliceFunding?: import('./lightning-dual-funding').DualFundingWallet['signSpliceFunding'];
	verifySpliceFunding?: import('./lightning-dual-funding').DualFundingWallet['verifySpliceFunding'];
	confirmSpliceFunding?: import('./lightning-dual-funding').DualFundingWallet['confirmSpliceFunding'];
	retractSpliceFunding?: import('./lightning-dual-funding').DualFundingWallet['retractSpliceFunding'];
	spliceContribution?: import('./lightning-dual-funding').DualFundingWallet['spliceContribution'];
	abandonSplice?: import('./lightning-dual-funding').DualFundingWallet['abandonSplice'];
	proposeSplice?: import('./lightning-dual-funding').DualFundingWallet['proposeSplice'];
	describeSplice?: import('./lightning-dual-funding').DualFundingWallet['describeSplice'];
	prepareSplice?: import('./lightning-dual-funding').DualFundingWallet['prepareSplice'];
	contribution(
		peer: string,
		isInitiator: boolean,
		openerSats: bigint
	): bigint | undefined;
	abandon(ctx: IAssetOpenContext): Promise<void>;
	propose(ctx: IAssetOpenContext): Promise<Buffer>;
	describe(
		ctx: IAssetOpenContext,
		proposals: AssetOpenPair<Buffer>
	): Promise<IAssetOpenDescription>;
	prepare(
		ctx: IAssetOpenContext,
		proposals: AssetOpenPair<Buffer>,
		layoutDigest: Buffer
	): Promise<IAssetOpenPlan>;
	signExits(ctx: IAssetOpenExitContext): Promise<Buffer>;
	verifyExits(
		ctx: IAssetOpenExitContext,
		signatures: AssetOpenPair<Buffer>
	): Promise<{ local: IAssetOpenExit; remote: IAssetOpenExit }>;
	signFunding(
		candidate: IOpeningCandidate,
		fundingProofs: Buffer,
		tx: bitcoin.Transaction,
		indices: readonly number[],
		prevouts: { scripts: Buffer[]; values: bigint[] }
	): Promise<Buffer[][]>;
	confirmFunding(
		candidate: IOpeningCandidate,
		fundingProofs: Buffer
	): Promise<void>;
	retractFunding(candidate: IOpeningCandidate): Promise<void>;
	recoverOutput(ctx: IAssetOpeningPayout): Promise<bitcoin.Transaction | null>;
}

export interface IAuxiliaryChannelConfig {
	dualFunding?: IAuxiliaryDualFunding;
	/**
	 * The engine collects the HTLCs that pay an asset invoice in parts, all
	 * from one peer, into one set, each at the value `valueIncomingHtlc`
	 * gives it, and settles them together once the values reach the total
	 * the payer declared. It also lets an asset invoice offer basic_mpp.
	 * Left out, the engine fails back every part.
	 */
	receiveInParts?: boolean;
	/**
	 * Every asset HTLC the host sends takes the engine's path for parts, a
	 * payment of one HTLC as a set of one: the host may send a payment as
	 * several HTLCs over the asset channels of one peer, each its own
	 * `sendPaymentToRoute` declaring the payment's total, and the engine
	 * keeps one record of them, complete at the first that settles. A
	 * channel's refusal at the add is thrown (`ASSET_HTLC_NOT_ADMITTED`).
	 */
	sendInParts?: boolean;
	/**
	 * Refuses to settle a payment that ends at this node while the fee
	 * coins its claims would take are short: the sponsor coins of a channel
	 * of the private splice profile, the fee coins of a fixed-mode overlay
	 * channel. A decided HTLC is never refused.
	 */
	requireFeeCoinsToSettle?: boolean;
	openingCsvPolicy?(peerPubkey: string): IAuxiliaryOpeningCsvPolicy | undefined;
	allowLegacyHtlcSignatures?(peerPubkey: string): boolean;
	provider: IChannelAuxiliaryProvider;
	/**
	 * Asked about the HTLCs that end at this node, on any channel, but not
	 * a second time about a held HTLC, and not about an HTLC without units
	 * on an asset channel of a payment hash the node is paying, which the
	 * engine refuses first. A value in millisatoshis accepts it at that
	 * value, a throw refuses it, and `undefined` says it is not the
	 * provider's: the engine then treats one over an ordinary channel
	 * exactly as it would with no provider, and refuses one over an asset
	 * channel.
	 */
	valueIncomingHtlc?(context: IAuxiliaryIncomingHtlc): bigint | undefined;
	/** Delivered again after a crash until it returns. */
	/**
	 * The point of no return of an opening this node began: the peer's
	 * `funding_signed` is verified. Called outside any storage transaction,
	 * before anything is broadcast, and possibly again after a restart.
	 */
	onFundingSigned?(context: IAuxiliaryFundingSigned): void;
	onHtlcResolved?(context: IAuxiliaryHtlcResolved): void;
	/**
	 * Asked once for each incoming HTLC of a forward with an asset leg, by
	 * an engine whose surfaces name `prepareForward`, synchronously and
	 * outside any storage transaction: terms, `undefined` ("not mine", for
	 * a forward with no asset leg) or a throw, which refuses the forward.
	 */
	prepareForward?(
		request: IAuxiliaryForwardRequest
	): IAuxiliaryForwardTerms | undefined;
	/**
	 * The end of each leg of a forward the host answered with terms,
	 * delivered again until a call returns.
	 */
	onForwardLegResolved?(resolution: IAuxiliaryForwardLegResolution): void;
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
	/**
	 * `false` asks the engine not to offer basic_mpp on the invoice, so
	 * that it is paid by one HTLC. Left out, the engine offers it where it
	 * can collect the invoice's parts.
	 */
	inParts?: boolean;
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
	/** The node's gossip graph. Absent on a stand-in. */
	getGraph?(): native.gossip.NetworkGraph;
	/** Whether a cooperative restore of the node's graph is running. Absent on a stand-in. */
	isGraphRestoring?(): boolean;
	/** Settles once a cooperative restore of the node's graph has ended. Absent on a stand-in. */
	whenGraphRestored?(): Promise<boolean>;
	listChannels(): native.node.IChannelInfo[];
	/** The peers the node has a connection to. `remoteInit` is set once init is exchanged. */
	listPeers(): { pubkey: string; remoteInit?: unknown }[];
	getRawChannel(channelId: Buffer): IAssetChannel | null | undefined;
	getPeerCustomRecords(peerPubkey: string): Map<bigint, Buffer>;
	/**
	 * An overlay channel's info, or a profile channel's from an engine whose
	 * host declares the payments version.
	 */
	getAuxiliaryChannelInfo(
		channelId: Buffer
	): IAuxiliaryChannelInfo | IProfileChannelInfo | undefined;
	/** Throws unless the peer is connected and advertises asset channels. */
	getAuxiliaryHtlcMode(peerPubkey: string): 'fixed' | 'legacy';
	/**
	 * The engine's read of its fee coin pool. Absent on an engine from
	 * before the read existed, and not among the surfaces asked of one.
	 */
	getFixedOutputFeeStatus?(
		forFeeSatoshis?: bigint
	): FixedOutputFeeStatus | undefined;
	/**
	 * The engine's read of the sponsor coins the private splice profile's
	 * chain spends take. Absent on an engine from before the read existed.
	 */
	getFinalSponsorStatus?(): SponsorStatus;
	/**
	 * The fee and CLTV policy a raw `Channel` forwards at: the node's
	 * `forwarding` config with `source: 'default'` when the channel keeps
	 * no override. Null for an ID with no raw `Channel`.
	 */
	getChannelPolicy?(channelId: Buffer): {
		feeBaseMsat: number;
		feeProportionalMillionths: number;
		cltvExpiryDelta: number;
		source?: string;
	} | null;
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
		channelData: Buffer,
		options?: { prevoutScripts?: Buffer[] }
	): Buffer;
	/**
	 * Gives up an opening this node began, before the peer's
	 * `funding_signed` is verified, by its temporary or its channel ID.
	 * Throws an error with code `ASSET_OPEN_IRREVOCABLE` once it is, and
	 * `ASSET_OPEN_UNKNOWN` for an ID that is no asset opening of the node.
	 */
	abandonAuxiliaryOpen?(id: Buffer, reason?: string): void;
	/** Whether the node advertises asset channels, and why not when it does not. */
	getAuxiliaryAdvertisement?(): { advertised?: boolean; reason?: string };
	getChannelMonitorState(channelId: Buffer): IChainMonitorState | undefined;
	/**
	 * The HTLCs an asset payment went out as, in the order they were sent:
	 * the channel and HTLC id of each and, while it is in its channel, what
	 * it carries there. Empty for a hash that is no asset payment of this
	 * node, and for one whose record the engine has pruned.
	 */
	getAuxiliaryPaymentHtlcs?(paymentHash: Buffer): IAuxiliaryPaymentHtlc[];
	getPayment(paymentHash: Buffer): IPaymentInfo | undefined;
	/**
	 * Starts converting a channel under the host's agreement `reference`
	 * (#2151): resolves once the terms are sent, and a refusal throws its
	 * text. Absent on an engine before 0.47.0.
	 */
	startConversion?(
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult>;
	/** Every invoice the engine keeps. Used to find one whose record here was never written. */
	listInvoices?(): { paymentHash: string; bolt11?: string }[];
	getInvoice(paymentHash: string):
		| {
				cancelledAt?: number;
				settledAt?: number;
				bolt11?: string;
				description?: string;
				/** A BOLT 12 invoice, made for an offer: its `bolt11` is empty. */
				bolt12?: boolean;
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
	/**
	 * The funding output whose key commits to the asset root; without a
	 * root, a plain channel's (#2151 T3a), whose key commits to none.
	 */
	createTaprootFundingScript(
		localFundingPubkey: Buffer,
		remoteFundingPubkey: Buffer,
		network: undefined,
		taprootMerkleRoot?: Buffer
	): { internalKey: Buffer; p2trOutput: Buffer };
}

interface OpeningTree {
	output: Buffer;
}
interface OpeningScripts {
	buildTaprootToLocalOutput(
		rev: Buffer,
		delayed: Buffer,
		delay: number,
		network: undefined,
		format: 'final'
	): OpeningTree & { delay: ITaprootLeafSpend; revoke: ITaprootLeafSpend };
	buildTaprootToRemoteOutput(
		key: Buffer,
		network: undefined,
		format: 'final'
	): OpeningTree & { spend: ITaprootLeafSpend };
	buildTaprootAnchorOutput(
		key: Buffer
	): OpeningTree & { anyone: ITaprootLeafSpend };
}

export function openingScripts(): OpeningScripts {
	const port = scriptModule();
	const required = [
		'buildTaprootToLocalOutput',
		'buildTaprootToRemoteOutput',
		'buildTaprootAnchorOutput'
	];
	const missing = required.filter((name) => typeof port?.[name] !== 'function');
	if (missing.length)
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			'Asset opening requires script.' + missing.join(', script.')
		);
	return port as unknown as OpeningScripts;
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
	/**
	 * What the engine lacks: the contract constant or the version of it this
	 * adapter was written for, a surface of the contract, a node method, a
	 * script builder or a feature bit.
	 */
	missing: string[];
	/** The version of the asset channel contract the engine states, when it states one. */
	apiVersion?: number;
}

/**
 * The version of the engine's asset channel contract this adapter needs:
 * the first whose engine can also close and defend an asset channel on
 * chain. An engine states it in `channel.AUXILIARY_CHANNELS_API`.
 */
export const REQUIRED_API_VERSION = 1;

/** The parts of the engine's contract this adapter uses, by the names the engine gives them. */
export const REQUIRED_SURFACES = [
	'valueIncomingHtlc:three-outcome',
	'sendPaymentToRoute:assetPayment',
	'getAuxiliaryPaymentHtlcs',
	'onHtlcResolved:htlcId',
	'queryAuxiliaryRoute',
	'fundAuxiliaryChannel:unsigned',
	'onFundingSigned',
	'abandonAuxiliaryOpen',
	'createInvoice:assetInvoice',
	'receiveInParts',
	'sendInParts'
] as const;

/**
 * What the engine says of itself: the one place the adapter asks. Nothing
 * about the engine is concluded from the shape of a function or from which
 * other exports happen to be there.
 */
export const engineApi = ():
	| {
			version: number;
			surfaces: readonly string[];
			/** What it names as declared and not yet a surface, `[]` when it names nothing. */
			declared: readonly string[];
	  }
	| undefined => {
	const api = (native as { channel?: { AUXILIARY_CHANNELS_API?: unknown } })
		.channel?.AUXILIARY_CHANNELS_API as
		{ version?: unknown; surfaces?: unknown; declared?: unknown } | undefined;
	const names = (list: unknown): string[] =>
		Array.isArray(list)
			? list.filter((name): name is string => typeof name === 'string')
			: [];
	return api && typeof api.version === 'number' && Array.isArray(api.surfaces)
		? {
				version: api.version,
				surfaces: names(api.surfaces),
				declared: names(api.declared)
			}
		: undefined;
};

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
	const api = engineApi();
	if (!api) missing.push('channel.AUXILIARY_CHANNELS_API');
	else {
		if (api.version < REQUIRED_API_VERSION)
			missing.push(
				`channel.AUXILIARY_CHANNELS_API.version ${REQUIRED_API_VERSION} (it is ${api.version})`
			);
		for (const surface of REQUIRED_SURFACES)
			if (!api.surfaces.includes(surface)) missing.push(`surface ${surface}`);
	}
	const version = engineVersion();
	return {
		supported: missing.length === 0,
		...(version === undefined ? {} : { engineVersion: version }),
		...(api ? { apiVersion: api.version } : {}),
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

/**
 * A copy of a channel's state, made by the engine's own encoding of it, so
 * that nothing a caller holds changes under whoever works on the copy.
 */
export const copyChannelState = (
	state: Readonly<IChannelState>
): IChannelState =>
	native.storage.deserializeChannelState(
		native.storage.serializeChannelState(state as never)
	) as unknown as IChannelState;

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
 * Asks the engine for an asset invoice (`assetInvoice`) whose only routing
 * hint is the peer's quote alias. The engine adds no hint of the wallet's
 * ordinary channels to such an invoice. It offers basic_mpp on it where it
 * collects the parts of an asset payment, as this wallet asks of it
 * (`receiveInParts`), unless asked with `inParts: false`: the invoice is
 * then paid by one HTLC. Either way it names one way in, through the peer
 * that gave the quote.
 *
 * The engine refuses an asset invoice before it keeps anything of it, with
 * an `AuxiliaryInvoiceError` that names the option at fault. That refusal is
 * `Unsupported` when the node makes no asset invoice
 * (`ASSET_INVOICE_UNSUPPORTED`), and `Payment` for any other, such as a hint
 * the node does not take (`ASSET_INVOICE_INVALID`). The engine's error is the
 * cause, and the option it names is in `details.option`.
 */
export const createAssetInvoice = (
	node: IAssetNode,
	request: IAssetInvoiceRequest
): ICreateInvoiceResult => {
	try {
		return node.createInvoice({
			amountMsat: request.amountMsat,
			description: request.description,
			expiry: request.expiry,
			minFinalCltvExpiry: request.minFinalCltvExpiry,
			extraRoutingHints: request.routingHints,
			assetInvoice: request.inParts === false ? { inParts: false } : {}
		});
	} catch (error) {
		throw invoiceRefusal(error) ?? error;
	}
};

/** The code of an error the engine throws, when it gives one. */
const engineCode = (error: unknown): string | undefined => {
	const code = (error as { code?: unknown } | undefined)?.code;
	return typeof code === 'string' ? code : undefined;
};

/**
 * The adapter's own refusal for an asset invoice the engine refused, read
 * from the engine's error by its name, its `code` and its `option`, or
 * undefined for any other error.
 */
const invoiceRefusal = (error: unknown): TapError | undefined => {
	if (
		(error as { name?: unknown } | undefined)?.name !== 'AuxiliaryInvoiceError'
	)
		return undefined;
	const option = (error as { option?: unknown }).option;
	const told = error instanceof Error ? error.message : String(error);
	const more = {
		cause: error,
		details: typeof option === 'string' ? { option } : {}
	};
	return engineCode(error) === 'ASSET_INVOICE_UNSUPPORTED'
		? new TapError(
				BeignetLightningErrorCode.Unsupported,
				`the node makes no asset invoice: ${told}`,
				more
			)
		: new TapError(
				BeignetLightningErrorCode.Payment,
				`the node refused the asset invoice and kept nothing of it: ${told}`,
				more
			);
};

/**
 * True when the records an HTLC is in its channel with are the asset
 * records it was sent with: every one of them, byte for byte.
 */
const carriesRecords = (live: unknown, sent: CustomRecords): boolean => {
	if (!(live instanceof Map)) return false;
	const records = live as Map<bigint, Buffer>;
	if (!lightning.hasAssetHtlcRecords(records)) return false;
	for (const [type, value] of sent) {
		const there = records.get(type);
		if (!there || !Buffer.from(there).equals(value)) return false;
	}
	return true;
};

/**
 * True when an HTLC of a channel of the private splice profile is in its
 * channel with the allocations it was sent with, the same IDs and units in
 * any order, and the same host record.
 */
const carriesAllocations = (
	live: IProfileChannelHtlc,
	sent: IAuxiliaryPayment
): boolean => {
	const units = (rows: readonly IAssetUpdateAmount[]): string =>
		rows
			.map((row) => `${String(row.assetId).toLowerCase()}:${row.units}`)
			.sort()
			.join(',');
	return (
		Array.isArray(live.allocations) &&
		units(live.allocations) === units(sent.allocations ?? []) &&
		Buffer.isBuffer(live.hostRecord) &&
		Buffer.isBuffer(sent.hostRecord) &&
		live.hostRecord.equals(sent.hostRecord)
	);
};

/** The refusals of `sendAssetPayment` given before anything was recorded or sent. */
const UNSENT = new WeakSet<object>();
const unsent = (error: TapError): TapError => {
	UNSENT.add(error);
	return error;
};
/**
 * Whether `error` is a refusal of `sendAssetPayment` given before anything
 * of the HTLC was sent: its reservation can be let go of.
 */
export const refusedUnsent = (error: unknown): boolean =>
	typeof error === 'object' && error !== null && UNSENT.has(error);

/**
 * Sends one asset HTLC along `route`: a payment of one HTLC, or one part
 * of a payment in parts, which declares the payment's total in
 * `totalMsat` above what its route delivers. The asset records travel in the
 * trailing options object of `sendPaymentToRoute`, the one convention of an
 * engine that states `sendPaymentToRoute:assetPayment`. An engine that
 * does not state it is not handed the payment at all: handed the records in
 * a place it does not read, it would send an ordinary payment.
 *
 * What went out is then read back from the engine, in the same step: the
 * engine's send returns once the HTLC is in its channel, so the HTLC is
 * there to be looked at. An HTLC of the payment that is in its channel
 * without the asset records it was sent with, or with other ones, is not
 * taken as sent: this throws `RecordsUnconfirmed`.
 *
 * Only that is evidence. Nothing is concluded from what the engine does
 * not show: an HTLC that has already ended is listed without its records,
 * and a payment whose record has left the engine's memory is not listed at
 * all.
 *
 * A wallet's spending limits can refuse the payment before anything is
 * recorded or sent. That is `SpendingLimit`. A node that already has as
 * many asset HTLCs of its own open on the channel as it offers at once
 * refuses it the same way: that is `HtlcLimit`. A channel that does not
 * take the HTLC at its add is `HtlcNotAdmitted`, and an HTLC id taken by
 * another HTLC first is `Payment`: nothing of the HTLC was sent either
 * way. Each such refusal is told by `refusedUnsent`.
 */
export const sendAssetPayment = (
	node: IAssetNode,
	request: IAssetPaymentRequest
): IPaymentInfo => {
	if (!engineApi()?.surfaces.includes('sendPaymentToRoute:assetPayment'))
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			'this Beignet does not state how it takes the asset side of a payment'
		);
	let payment: IPaymentInfo;
	try {
		payment = node.sendPaymentToRoute(
			request.route,
			request.paymentHash,
			request.finalCltvExpiry,
			request.paymentSecret,
			request.totalMsat,
			undefined,
			undefined,
			undefined,
			{ assetPayment: request.assetPayment }
		);
	} catch (error) {
		if (engineCode(error) === 'ASSET_PAYMENT_REFUSED') {
			// Nothing was sent, whatever the reason. An engine that gives no
			// reason refused for the wallet's limits, the one reason it had
			// before it named them.
			const reason = (error as { reason?: unknown }).reason;
			const said = error instanceof Error ? error.message : String(error);
			const more = {
				cause: error,
				details: typeof reason === 'string' ? { reason } : {}
			};
			if (reason === 'SERVICE_DRAINING')
				throw unsent(
					new TapError(
						BeignetLightningErrorCode.ServiceDraining,
						`the node is shutting down or draining and takes no new payments: ${said}`,
						more
					)
				);
			if (reason === undefined || reason === 'SPENDING_LIMIT_EXCEEDED')
				throw unsent(
					new TapError(
						BeignetLightningErrorCode.SpendingLimit,
						`the wallet's spending limits refused the payment: ${said}`,
						more
					)
				);
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.Payment,
					`the node refused the payment before anything was sent: ${said}`,
					more
				)
			);
		}
		// Two more refusals of the engine's, each before anything is
		// recorded or sent.
		const told = error instanceof Error ? error.message : String(error);
		if (engineCode(error) === 'ASSET_PAYMENT_UNSUPPORTED')
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.PaymentUnsupported,
					`the node does not send this as an asset payment: ${told}`,
					{ cause: error }
				)
			);
		if (engineCode(error) === 'ASSET_OUTCOMES_UNDELIVERED') {
			let held: number | undefined;
			try {
				held = node.getAuxiliaryChannelInfo(
					request.assetPayment.channelId
				)?.undeliveredOutcomes;
			} catch {
				// The refusal stands without the count.
			}
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.OutcomesUndelivered,
					`the channel holds ends of earlier asset HTLCs that this wallet has not taken, and the node sends no further one until it has: ${told}`,
					{
						cause: error,
						details:
							typeof held === 'number' ? { undeliveredOutcomes: held } : {}
					}
				)
			);
		}
		if (engineCode(error) === 'ASSET_HTLC_NOT_ADMITTED')
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.HtlcNotAdmitted,
					`the channel did not take the HTLC, and nothing of it was sent: ${told}`,
					{
						cause: error,
						details: {
							channelId: request.assetPayment.channelId.toString('hex'),
							reason: told
						}
					}
				)
			);
		// The HTLC id the records were made for was taken by another HTLC
		// before this one was added: nothing of it was recorded or sent.
		if (engineCode(error) === 'ASSET_PAYMENT_CIRCUIT_CHANGED')
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.Payment,
					`the payment was not sent: the channel gave the HTLC id it was prepared for to another HTLC first: ${told}`,
					{
						cause: error,
						details: {
							channelId: request.assetPayment.channelId.toString('hex')
						}
					}
				)
			);
		if (engineCode(error) === 'ASSET_HTLC_LIMIT_REACHED') {
			// The node states its limit, and how many it has open, in its
			// sentence alone.
			const most = /no more than (\d+) at once/.exec(told);
			const open = /has (\d+) asset HTLCs/.exec(told);
			throw unsent(
				new TapError(
					BeignetLightningErrorCode.HtlcLimit,
					`the node has as many asset HTLCs of its own open on the channel as it offers at once, and sends no further one until one of them has ended: ${told}`,
					{
						cause: error,
						details: {
							...(most ? { maxHtlcs: Number(most[1]) } : {}),
							...(open ? { pendingHtlcs: Number(open[1]) } : {})
						}
					}
				)
			);
		}
		throw error;
	}
	if (payment.status === native.node.PaymentStatus.FAILED) return payment;
	// Only this call's own HTLC: the other parts of a payment in parts carry
	// records of their own. One over a channel of the profile carries its
	// allocations and host record instead.
	const own = request.assetPayment;
	const wrong = (
		node.getAuxiliaryPaymentHtlcs?.(request.paymentHash) ?? []
	).find(
		(item) =>
			item.htlc !== undefined &&
			Buffer.from(item.channelId).equals(own.channelId) &&
			(own.expectedHtlcId === undefined ||
				item.htlcId === own.expectedHtlcId) &&
			!(own.allocations
				? carriesAllocations(item.htlc as IProfileChannelHtlc, own)
				: carriesRecords(item.htlc.customRecords, own.customRecords))
	);
	if (wrong)
		throw new TapError(
			BeignetLightningErrorCode.RecordsUnconfirmed,
			own.allocations
				? `HTLC ${wrong.htlcId} of the payment is in its channel without the allocations and record it was sent with`
				: `HTLC ${wrong.htlcId} of the payment is in its channel without the asset records it was sent with`
		);
	return payment;
};

/**
 * Has the engine give up an opening this node began. `dropped` when it
 * did, `unknown` when it holds no such opening, `irrevocable` once the
 * peer's `funding_signed` is verified, and `unsupported` for an engine
 * without the call.
 */
export const abandonAssetOpen = (
	node: IAssetNode,
	id: Buffer,
	reason?: string
): 'dropped' | 'unknown' | 'irrevocable' | 'unsupported' => {
	if (typeof node.abandonAuxiliaryOpen !== 'function') return 'unsupported';
	try {
		node.abandonAuxiliaryOpen(id, reason);
		return 'dropped';
	} catch (error) {
		const code = engineCode(error);
		if (code === 'ASSET_OPEN_UNKNOWN') return 'unknown';
		if (code === 'ASSET_OPEN_IRREVOCABLE') return 'irrevocable';
		throw error;
	}
};

/**
 * Shows the engine the funding transaction of an opening: without a
 * witness, with the script each input spends. The engine keeps nothing of
 * it and publishes nothing; this wallet publishes the transaction itself
 * after `onFundingSigned`.
 *
 * There is no other form. An engine that does not state
 * `fundAuxiliaryChannel:unsigned` is handed nothing, and neither is a
 * request without a script for every input: the engine would take a
 * transaction given without scripts as a signed one to keep and publish.
 */
export const fundAssetChannel = (
	node: IAssetNode,
	request: {
		peerPubkey: string;
		temporaryChannelId: Buffer;
		/** The funding transaction without its witnesses. */
		transaction: Buffer;
		prevoutScripts: Buffer[];
		outputIndex: number;
		channelData: Buffer;
	}
): Buffer => {
	if (!engineApi()?.surfaces.includes('fundAuxiliaryChannel:unsigned'))
		throw new TapError(
			BeignetLightningErrorCode.Unsupported,
			'this Beignet does not take a funding transaction without its witnesses'
		);
	if (!request.prevoutScripts.length)
		throw new TapError(
			BeignetLightningErrorCode.FundingInputs,
			'the funding transaction names no script that its inputs spend'
		);
	return node.fundAuxiliaryChannel(
		request.peerPubkey,
		request.temporaryChannelId,
		request.transaction.toString('hex'),
		request.outputIndex,
		request.channelData,
		{ prevoutScripts: request.prevoutScripts }
	);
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

/**
 * What the engine says of the sponsor coins the chain spends of the private
 * splice profile's channels take, as its `getFinalSponsorStatus` returned
 * it: nothing of it is copied or changed here.
 */
export interface SponsorStatus {
	/** The coins the spends with a deadline may still take. */
	needed: number;
	/** The coins of at least `coinSatoshis` the wallet lists that no other spend holds. */
	ready: number;
	/**
	 * `max(0, needed - ready)`. 0 is not enough for a new HTLC of the
	 * profile, which also takes its own 2 coins and its anchor child's.
	 */
	shortfall: number;
	/** The size of one coin at `ratePerVbyte`. */
	coinSatoshis: bigint;
	/** The rate the claims are signed at, sat/vB. */
	ratePerVbyte: number;
}

/** What the engine's lifetime budget for fixed-output fees stands at. */
export interface FixedOutputFeeBudget {
	totalSatoshis: bigint;
	reservedSatoshis: bigint;
	spentSatoshis: bigint;
	remainingSatoshis: bigint;
}

/** A refusal of the engine's fee coin pool: `code` is stable, `remedy` says who can act. */
export interface FixedOutputFeeRefusal extends Error {
	code: string;
	remedy: 'wait' | 'operator' | 'none';
}

/**
 * What the engine says of its fee coin pool, which pays the fees of an
 * asset channel's transactions whose outputs are fixed. The engine's own
 * object, as its `getFixedOutputFeeStatus` returned it: nothing of it is
 * copied or changed here.
 */
export type FixedOutputFeeStatus =
	| {
			/** A fee policy is in force and the pool can be asked for fee coins. */
			available: true;
			budget: FixedOutputFeeBudget;
			feeCoins: { ready: number; readySatoshis: bigint; unconfirmed: number };
			actions: {
				feeActionId?: string;
				capSatoshis: bigint;
				inputs: number;
				heldSatoshis: bigint;
			}[];
			splits: {
				state: 'unsigned' | 'signed' | 'published';
				transactionId?: string;
				feeSatoshis: bigint;
				feeCoins: number;
				feeCoinSatoshis: bigint;
			}[];
			preparation: {
				possible: boolean;
				forFeeSatoshis: bigint;
				neededSatoshis: bigint;
				largestConfirmedSatoshis: bigint;
				reason?: string;
			};
			lastRefusal?: {
				code: string;
				remedy: 'wait' | 'operator' | 'none';
				at: number;
			};
	  }
	| {
			/** The engine refused the fee policy it was given: there is no pool. */
			available: false;
			error: FixedOutputFeeRefusal;
	  };
