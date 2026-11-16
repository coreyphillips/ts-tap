import type { TapAddress, NewAddressParams, TapNetwork } from '../address';
import type { Genesis, OutPoint } from '../asset/types';
import type { IssuanceRef } from '../courier/interface';
import type { MetaReveal } from '../proof/meta';
import type { KeyDescriptor, KeyRing, AssetSigner } from '../keychain';
import type { AnchorBlock } from '../proof/create';
import type { MsgTx } from '../proof/tx';
import type { AnchorTemplate } from '../tapsend/send';
import type { RandomBytes } from '../tapsend/fund';
import type { FlowLock } from '../tapgarden/lock';
import type { ScriptKeyType } from '../asset/script-key';
import type { SelectionStrategy } from './selection';
import type {
	ChainBridge,
	KeyRecord,
	MintStores,
	OwnedAssetRecord
} from '../tapgarden/interface';

/** The persisted stage is the next operation to perform, as in tapd. */
export const SendState = {
	StartHandleAddrParcel: 0,
	VirtualCommitmentSelect: 1,
	VirtualSign: 2,
	AnchorSign: 3,
	VerifyPreBroadcast: 4,
	StorePreBroadcast: 5,
	Broadcast: 6,
	WaitTxConf: 7,
	StorePostAnchorTxConf: 8,
	TransferProofs: 9,
	Complete: 10,
	/** Abandoned before Broadcast. Terminal, and ordered after Complete like it. */
	Cancelled: 11
} as const;
export type SendState = (typeof SendState)[keyof typeof SendState];

/** What a send asks the wallet to hold a funded transaction to. */
export interface FundingLimits {
	/**
	 * The most the transaction may pay in miner fee, in sats. A wallet that
	 * can tell before it reserves coins throws WalletErrorCode.FeeAboveLimit.
	 * The send checks the `fee` the wallet reports either way.
	 */
	maxFee?: bigint;
	/**
	 * Take the sats and the fee from coins of a native witness program only
	 * (P2WPKH, P2TR), whatever else the wallet holds: for a transaction
	 * whose ID must not change when it is signed, as the funding of a
	 * channel. A wallet whose such coins do not suffice refuses, and never
	 * reaches for another kind.
	 */
	nativeWitnessOnly?: boolean;
}

export interface FundedTransfer {
	/** The funded, unsigned transaction. Opaque to ts-tap. */
	psbt: string;
	template: AnchorTemplate;
	/**
	 * Miner fee of the funded transaction in sats: what its inputs, the
	 * asset anchors included, hold beyond its outputs. A send with a `maxFee`
	 * is refused without it.
	 */
	fee?: bigint;
	/** The wallet's estimate of the transaction's virtual size once signed, in vB. */
	vsize?: number;
}

export interface TransferWallet {
	/**
	 * Preserve all existing inputs and fixed outputs, including their order.
	 * `feeRate` is in sat/vB, not tapd's sat/kw. resume() funds parcels
	 * concurrently, so overlapping calls must not choose the same fee inputs.
	 */
	fundTransfer(
		template: AnchorTemplate,
		feeRate: number,
		reservationId?: string,
		limits?: FundingLimits
	): Promise<FundedTransfer>;
	/**
	 * Signs both wallet inputs and asset anchor inputs from the funded PSBT.
	 * Throw WalletErrorCode.FundingLost when it can never be signed, and the
	 * send funds again.
	 */
	signTransfer(psbt: string): Promise<MsgTx>;
	/** Rebroadcasting an identical transaction must succeed. */
	broadcast(tx: MsgTx): Promise<void>;
	/** Idempotently release fee inputs owned by this flow, without releasing asset anchors. */
	releaseFunding?(reservationId: string): Promise<void>;
	/**
	 * Exclude an asset anchor from ordinary wallet coin selection. Called
	 * right after each broadcast of the transfer that creates it, before it
	 * confirms, and possibly again later. Must be idempotent.
	 */
	protectAnchor?(anchorOutPoint: string): Promise<void>;
	releaseAnchor?(anchorOutPoint: string): Promise<void>;
}

export interface TransferChain extends ChainBridge {
	/** Check current UTXO state, binding the requested outpoint to its script. Network errors reject. */
	isAnchorUnspent(outPoint: OutPoint, pkScript: Buffer): Promise<boolean>;
	waitForOutput(
		pkScript: Buffer
	): Promise<{ tx: MsgTx; outputIndex: number; block: AnchorBlock }>;
}

export interface ProofLocator {
	assetId: string;
	scriptKey: string;
	anchorOutPoint: string;
	groupKey?: string;
}

export interface FlowCourier {
	deliverProof(
		locator: ProofLocator,
		file: Buffer,
		address?: TapAddress
	): Promise<void>;
	receiveProof(locator: ProofLocator): Promise<Buffer>;
	receiveGroupProof?(groupKey: string): Promise<Buffer>;
	/** Needed by {@link AssetLookupRequest} for an asset the wallet does not hold. */
	receiveIssuanceProof?(ref: IssuanceRef): Promise<Buffer>;
	deliverProofs?(
		proofs: { locator: ProofLocator; file: Buffer }[],
		address: TapAddress
	): Promise<void>;
	receiveAddressProofs?(
		address: TapAddress,
		excludeLocators?: readonly ProofLocator[]
	): Promise<
		{ locator: ProofLocator; file: Buffer; mailboxMessageId?: string }[]
	>;
	acknowledgeAddress?(
		address: TapAddress,
		proofs: { locator: ProofLocator; file: Buffer; mailboxMessageId?: string }[]
	): Promise<void>;
	/** V2 learns the anchor locator through its authenticated mailbox. */
	receiveAddress?(
		address: TapAddress
	): Promise<{ locator: ProofLocator; file: Buffer }>;
}

/** Every record is JSON-serializable. Binary fields are hex. */
export interface SendParcel {
	id: string;
	state: SendState;
	addresses: string[];
	amounts?: string[];
	/** sat/vB, not tapd's sat/kw. */
	feeRate: number;
	/** The most the anchor transaction may pay in miner fee, in sats, decimal. */
	maxFee?: string;
	/** Miner fee in sats the wallet reported when it funded, decimal. */
	fee?: string;
	/** The wallet's estimate of the signed transaction's virtual size, in vB. */
	vsize?: number;
	burn?: { assetId: string; amount: string };
	/** Set for a consolidation: a self-send merging UTXOs of one asset. */
	consolidate?: { assetId: string; maxInputs?: number };
	/** How the send chooses its inputs, as requested. */
	selection?: CoinSelection;
	/** Serialized packets retain input proofs and public key derivations. */
	packets?: string[];
	/**
	 * The packets as selected, before VirtualSign signed them. Held until the
	 * anchor transaction is signed, so a send whose funding is lost can sign
	 * them again.
	 */
	unsignedPackets?: string[];
	/** Dropped once the send completes, leaving inputLocators. */
	inputs?: OwnedAssetRecord[];
	/** Where the inputs were, kept after inputs is dropped. */
	inputLocators?: ProofLocator[];
	prunedAssets?: { anchor: string; assets: string[] }[];
	/** Encoded funded AnchorTemplate, using the module's lossless JSON codec. */
	template?: string;
	psbt?: string;
	signedTx?: string;
	block?: { header: string; height: number; merkleProof: string };
	/** Set once the reorg pass sees `block` on the best chain reorgSafeDepth deep. */
	buried?: boolean;
	/**
	 * Every output proof, also in the proof store. A file is dropped once
	 * the send's block is buried, or by pruneCompleted().
	 */
	proofs?: {
		locator: ProofLocator;
		file?: string;
		address?: string;
		delivered?: boolean;
	}[];
	/** Why send() or burn() failed and cancelled the parcel. */
	error?: string;
	/** Milliseconds since the Unix epoch, set by the Freighter on each write. */
	createdAt?: number;
	updatedAt?: number;
}

export const ReceiveState = {
	Registered: 0,
	Located: 1,
	Verified: 2,
	Complete: 3
} as const;
export type ReceiveState = (typeof ReceiveState)[keyof typeof ReceiveState];
export interface ReceiveRecord {
	id: string;
	address: string;
	genesis: string;
	scriptKey: KeyRecord;
	anchorKey: KeyRecord;
	state: ReceiveState;
	locator?: ProofLocator;
	file?: string;
	proofs?: { locator: ProofLocator; file: string; mailboxMessageId?: string }[];
	previousLocators?: ProofLocator[];
	groupProofs?: string[];
	/** Milliseconds since the Unix epoch, set by the Freighter on each write. */
	createdAt?: number;
	updatedAt?: number;
}
/** Which parcels Freighter.resume() carries on with. All of them by default. */
export interface ResumeParcelsOptions {
	/** Only parcels with one of these IDs. An empty list resumes none. */
	ids?: readonly string[];
	/** Only parcels this returns true for, called with each stored parcel. */
	filter?: (parcel: SendParcel) => boolean;
}
/** What resume() did with one parcel. */
export interface ParcelOutcome {
	id: string;
	/** The stored state once the attempt ended. */
	state: SendState;
	/** The completed parcel. Absent when the attempt failed. */
	parcel?: SendParcel;
	/** Why the parcel stopped short of Complete. */
	error?: unknown;
}
/** What a reorg repair pass did with one stored proof file or send. */
export interface ProofRepair {
	/** `assetId:scriptKey:anchorOutPoint` of a stored file, or a parcel ID. */
	id: string;
	/** Set for a send whose proofs were rebuilt and delivered again. */
	parcel?: boolean;
	/**
	 * Why the repair failed. A stored file that failed is left as it was. A
	 * send that failed to deliver stays at TransferProofs for resume().
	 */
	error?: unknown;
}
/** What resumeReceives() did with one receive. */
export interface ReceiveOutcome {
	id: string;
	/** The stored state once the attempt ended. */
	state: ReceiveState;
	/** The completed receive. Absent when the attempt failed. */
	receive?: ReceiveRecord;
	/** Why the receive stopped short of Complete. */
	error?: unknown;
}
/** Narrows listParcels. A parcel must match every field that is set. */
export interface ParcelFilter {
	/** Only parcels short of Complete and not cancelled. */
	activeOnly?: boolean;
	/** Only parcels at TransferProofs or Complete that are not yet buried. */
	unburiedOnly?: boolean;
}
export interface SendParcelStore {
	putParcel(parcel: SendParcel): Promise<void>;
	getParcel(id: string): Promise<SendParcel | undefined>;
	/**
	 * The parcels matching `filter`, or every parcel without one. Callers
	 * apply the filter again, so a store that ignores it stays correct but
	 * makes every send read every parcel. Index state and buried in a
	 * durable store.
	 */
	listParcels(filter?: ParcelFilter): Promise<SendParcel[]>;
}
/** Narrows listReceives. */
export interface ReceiveFilter {
	/**
	 * The address's internal key, x-only (32 bytes) hex: the stored
	 * anchorKey without its first byte. Each address has its own.
	 */
	internalKey?: string;
}
export interface ReceiveStore {
	putReceive(record: ReceiveRecord): Promise<void>;
	getReceive(id: string): Promise<ReceiveRecord | undefined>;
	/**
	 * The receives matching `filter`, or every receive without one. Callers
	 * apply the filter again, as for listParcels.
	 */
	listReceives(filter?: ReceiveFilter): Promise<ReceiveRecord[]>;
}
export interface FreighterStores extends MintStores {
	parcels: SendParcelStore;
	receives: ReceiveStore;
}
export interface FreighterConfig {
	keyRing: KeyRing;
	signer: AssetSigner;
	wallet: TransferWallet;
	chain: TransferChain;
	stores: FreighterStores;
	/**
	 * Serializes selection, proof storage and each parcel. By default only
	 * coordinators given this same `stores` object exclude each other. A host
	 * whose stores another object or process can also reach should pass a
	 * lock that covers them.
	 */
	lock?: FlowLock;
	/**
	 * The network the wallet is on. It sets the address prefix, the
	 * activation height and the confirmation depth, so the constructor throws
	 * UnknownNetwork without it.
	 */
	network: TapNetwork;
	/**
	 * Confirmations a send's anchor transaction needs before its proofs are
	 * built, stored and delivered, and a received proof's anchor needs before
	 * it is imported. tapgarden's defaultMinConfirmations by default.
	 */
	minConfirmations?: number;
	/**
	 * repairProofs() re-checks proofs whose block has fewer confirmations
	 * than this. DEFAULT_REORG_SAFE_DEPTH (6) by default, and never less
	 * than minConfirmations.
	 */
	reorgSafeDepth?: number;
	/** Overrides the Taproot Asset address prefix of `network`. */
	hrp?: string;
	/**
	 * Overrides the network's activation height, the block from which the
	 * stricter transfer proof rules apply. Only for a chain whose height is
	 * not in `proof.ACTIVATION_HEIGHTS`.
	 */
	activationHeight?: number;
	/**
	 * Called for every address before a send is stored, and again each time a
	 * stored send advances before its transaction is sent. Throw for a courier the
	 * application cannot reach, so the send fails before any assets move
	 * rather than at proof delivery.
	 */
	courier?: (uri: string) => FlowCourier;
	/** Resolves group anchors when importing a reissuance into a fresh store. */
	groupProofResolver?: (groupKey: string) => Promise<Buffer>;
	/**
	 * Milliseconds a send's reservation holds its inputs. Before selecting,
	 * a send cancels every other parcel short of Broadcast whose lease has
	 * expired and holds an anchor with the asset being sent. A parcel being
	 * advanced is waited for first, and one that reaches Broadcast is kept.
	 * Unset, reservations never expire and only cancel() or releaseLease()
	 * frees them.
	 */
	reservationLeaseMs?: number;
	/**
	 * Source of randomness for values that only need to be unique, such as
	 * V2 alt leaf script keys. Defaults to globalThis.crypto.getRandomValues.
	 */
	randomBytes?: RandomBytes;
}
/**
 * One input a caller names: an anchor outpoint (`txid:index`), meaning every
 * record of the asset being sent at that anchor, or one record.
 */
export type InputRef =
	string | { assetId: string; scriptKey: string; anchorOutPoint: string };
/** Every field survives JSON, as the parcel stores it. */
export interface CoinSelection {
	/** SelectionStrategy.SmallestSufficient by default. */
	strategy?: SelectionStrategy;
	/**
	 * Spend exactly these and nothing else. A named input that cannot be
	 * spent, or names too little, fails the send rather than being replaced.
	 * Other assets on their anchors still move with them as passive assets.
	 */
	inputs?: InputRef[];
	/** Never spend records of these script key types. */
	excludeScriptKeyTypes?: ScriptKeyType[];
}
export type CreateAddressRequest = Omit<
	NewAddressParams,
	'scriptKey' | 'internalKey' | 'hrp'
> & { hrp?: string };

/** Names the asset to look up: give `assetId` or `groupKey`, not both. */
export interface AssetLookupRequest {
	/** 32-byte asset ID. */
	assetId?: Buffer;
	/**
	 * 33-byte tweaked group key. Looks up the issuance that created the
	 * group, which is what a V2 address for the whole group needs.
	 */
	groupKey?: Buffer;
	/**
	 * The universe to ask when the wallet holds no proof of the asset: a
	 * courier URI the `courier` option resolves, usually the one the address
	 * will name. Without it only the wallet's own proofs are consulted.
	 */
	proofCourierAddr?: string;
}

/**
 * An asset as its verified issuance proof describes it. `genesis` and
 * `groupKey` are what {@link CreateAddressRequest} takes.
 */
export interface AssetIssuance {
	assetId: Buffer;
	/** The genesis the asset ID commits to. */
	genesis: Genesis;
	/** The asset's name, its genesis tag. */
	name: string;
	/** An `asset.AssetType`: Normal or Collectible. */
	type: number;
	/** 33-byte tweaked group key, for an asset in a group. */
	groupKey?: Buffer;
	/** The metadata the genesis commits to, when it has any. */
	meta?: MetaReveal;
	/** Decimal places to show amounts with, 0 when the issuer set none. */
	decimalDisplay: number;
	/** Units this issuance created. Others into the same group are not counted. */
	issued: bigint;
	/** `txid:index` of the output the asset was issued to. */
	anchorOutPoint: string;
	/** Height of the block holding the issuance. */
	blockHeight: number;
	/** The issuance proof, as a file of that one proof. */
	proofFile: Buffer;
	/**
	 * Where the proof came from: one of the wallet's own files, verified when
	 * it was stored, or a universe, verified by this lookup.
	 */
	source: 'wallet' | 'universe';
}
export interface SendRequest {
	addresses: TapAddress[];
	/** Required for amount-zero V2 addresses, one amount per address. */
	amounts?: bigint[];
	/** sat/vB, not tapd's sat/kw. Finite and above zero. */
	feeRate: number;
	/**
	 * The most the anchor transaction may pay in miner fee, in sats. Funding
	 * above it throws WalletErrorCode.FeeAboveLimit before the transaction is
	 * signed, and so does a wallet that reports no fee. It is stored with the
	 * parcel, so funding again after a restart keeps to it.
	 */
	maxFee?: bigint;
	selection?: CoinSelection;
}
export interface BurnRequest {
	assetId: Buffer;
	amount: bigint;
	/** sat/vB, not tapd's sat/kw. Finite and above zero. */
	feeRate: number;
	/** As SendRequest.maxFee. */
	maxFee?: bigint;
	selection?: CoinSelection;
}
export interface ConsolidateRequest {
	assetId: Buffer;
	/** Merge at most this many UTXOs, smallest first. All of them by default. */
	maxInputs?: number;
	/** sat/vB, not tapd's sat/kw. Finite and above zero. */
	feeRate: number;
	/** As SendRequest.maxFee. */
	maxFee?: bigint;
}
export interface Ownership {
	scriptKey: KeyDescriptor;
	anchorKey: KeyDescriptor;
	scriptKeyTweak?: Buffer;
}
export interface OwnershipProofRequest {
	assetId: Buffer;
	scriptKey: Buffer;
	/** Needed only when several unspent anchors hold the asset at `scriptKey`. */
	anchorOutPoint?: string;
	/** 32 bytes chosen by the verifier, so the proof cannot be replayed to them. */
	challenge?: Buffer;
}
