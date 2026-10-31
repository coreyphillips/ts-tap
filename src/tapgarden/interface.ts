import type { OutPoint } from '../asset/types';
import type { ChainLookup } from '../proof/activation';
import type { AnchorBlock } from '../proof/create';
import type { BlockHeader, MsgTx } from '../proof/tx';

/**
 * The stages of a mint batch, tapd's BatchState. A batch only moves forward
 * and is persisted after every move.
 */
export const BatchState = {
	/** Accepting seedlings. */
	Pending: 0,
	/** Closed to seedlings, not yet funded. */
	Frozen: 1,
	/** Funded, assets built and group witnesses signed. */
	Committed: 2,
	/** Genesis transaction broadcast. */
	Broadcast: 3,
	/** Genesis transaction confirmed. */
	Confirmed: 4,
	/** Proofs built, verified and stored. */
	Finalized: 5,
	/** Cancelled before it was frozen. */
	SeedlingCancelled: 6,
	/** Cancelled after it was frozen, before broadcast. */
	SproutCancelled: 7
} as const;

export type BatchState = (typeof BatchState)[keyof typeof BatchState];

/** tapd's TaprootAssetsKeyFamily: every key a mint derives is in it. */
export const TAPROOT_ASSETS_KEY_FAMILY = 212;

export type {
	AssetSigner,
	KeyDescriptor,
	KeyLocator,
	KeyRing,
	SignVirtualTxRequest
} from '../keychain';

export interface FundGenesisRequest {
	/** Stable batch ID for reserving the wallet fee inputs until broadcast. */
	reservationId?: string;
	/** Value of the P2TR output that will anchor the assets. */
	anchorValue: bigint;
	/** sat/vB. */
	feeRate: number;
}

/** A P2TR output of the genesis transaction other than the anchor. */
export interface GenesisP2trOutput {
	outputIndex: number;
	/** 33-byte internal key, for the BIP 86 exclusion proof. */
	internalKey: Buffer;
}

export interface FundedGenesis {
	/** The funded, unsigned transaction. Opaque to ts-tap. */
	psbt: string;
	/** The outpoint the first input spends. */
	genesisPoint: OutPoint;
	anchorOutputIndex: number;
	/**
	 * Every other P2TR output, change included. Proofs need each one's
	 * internal key, so a wallet that cannot name it must not make one.
	 */
	p2trOutputs: GenesisP2trOutput[];
}

/** The on-chain wallet that funds and signs the genesis transaction. */
export interface WalletAnchor {
	/** Funds a transaction with one placeholder P2TR output of `anchorValue`. */
	fundGenesis(req: FundGenesisRequest): Promise<FundedGenesis>;
	/** Replaces the anchor output's script; the value and size stay the same. */
	setAnchorScript(
		psbt: string,
		outputIndex: number,
		pkScript: Buffer
	): Promise<string>;
	/** Signs every input and returns the final transaction, witnesses included. */
	signGenesis(psbt: string): Promise<MsgTx>;
	/** Broadcasts. Broadcasting the same transaction again must succeed. */
	broadcast(tx: MsgTx): Promise<void>;
	/** Idempotently release fee inputs owned by this flow, without releasing asset anchors. */
	releaseFunding?(reservationId: string): Promise<void>;
	/** Exclude a confirmed asset anchor from ordinary wallet coin selection. */
	protectAnchor?(anchorOutPoint: string): Promise<void>;
}

/** Chain access for the mint and for proof verification. */
export interface ChainBridge extends ChainLookup {
	/** Resolves with the block once `tx` has a confirmation. */
	waitForConfirmation(tx: MsgTx): Promise<AnchorBlock>;
	/** Rejects unless `header` is on the best chain at `height`. */
	verifyHeader(header: BlockHeader, height: number): Promise<void>;
}

/** A key as stored: hex public key and its locator. */
export interface KeyRecord {
	pubKey: string;
	family: number;
	index: number;
}

/** A queued seedling as stored. Byte fields are hex, amounts decimal. */
export interface SeedlingRecord {
	name: string;
	type: number;
	amount: string;
	assetVersion: number;
	/** Encoded meta reveal. */
	meta?: string;
	decimalDisplay: number;
	/** Set for a group anchor: the key the group key is derived from. */
	groupInternalKey?: KeyRecord;
	groupKeyVersion?: number;
	/** Set for a reissuance: the group's key. */
	groupKey?: string;
	/** The raw key the BIP 86 script key is derived from. */
	scriptKey: KeyRecord;
}

/** What the batch holds from Committed on. */
export interface GenesisRecord {
	psbt: string;
	/** `txid:index`. */
	genesisPoint: string;
	anchorOutputIndex: number;
	p2trOutputs: { outputIndex: number; internalKey: string }[];
	tapCommitmentVersion: number;
	/** Encoded assets, group witnesses included. */
	assets: string[];
	/** Encoded group key reveals of the group anchors, by asset ID. */
	groupKeyReveals: { assetId: string; reveal: string }[];
	/** Groups this batch starts, stored once its proofs verify. */
	newGroups: AssetGroupRecord[];
	/** Encoded signed transaction, set before the first broadcast. */
	signedTx?: string;
}

/** A mint batch as stored. Every field survives JSON. */
export interface MintBatch {
	/** The batch key, hex, as tapd names batches. */
	id: string;
	state: BatchState;
	batchKey: KeyRecord;
	seedlings: SeedlingRecord[];
	/** sat/vB, set when the batch is frozen. */
	feeRate?: number;
	genesis?: GenesisRecord;
	/** Set from Confirmed on. */
	block?: { header: string; height: number; merkleProof: string };
}

/** A group this wallet can issue into. */
export interface AssetGroupRecord {
	/** 33-byte group key, hex. */
	groupKey: string;
	/** Group key reveal version. */
	version: number;
	rawKey: KeyRecord;
	/** Asset ID of the group anchor, hex. */
	anchorAssetId: string;
	/** Hex; empty for a V0 group. */
	tapscriptRoot: string;
	anchorType: number;
	decimalDisplay: number;
}

/** An asset held at one anchor outpoint, including spent and watch-only records. */
export interface OwnedAssetRecord {
	assetId: string;
	scriptKey: string;
	name: string;
	type: number;
	amount: string;
	groupKey?: string;
	/** `txid:index`. */
	anchorOutPoint: string;
	batchId?: string;
	/** Public derivations needed to spend, never signing material. */
	scriptKeyDescriptor?: KeyRecord;
	scriptKeyTweak?: string;
	anchorKeyDescriptor?: KeyRecord;
	spent?: boolean;
	reservedBy?: string;
	watchOnly?: boolean;
	/** Encoded asset. */
	asset: string;
}

export interface MintBatchStore {
	putBatch(b: MintBatch): Promise<void>;
	getBatch(id: string): Promise<MintBatch | undefined>;
	listBatches(): Promise<MintBatch[]>;
}

export interface AssetStore {
	putGroup(g: AssetGroupRecord): Promise<void>;
	getGroup(groupKey: string): Promise<AssetGroupRecord | undefined>;
	/**
	 * Upsert by full outpoint identity. A replay must never clear spent=true,
	 * or clear an existing reservedBy while the record remains unspent.
	 */
	putAsset(a: OwnedAssetRecord): Promise<void>;
	listAssets(): Promise<OwnedAssetRecord[]>;
	/**
	 * Atomically reserves every expected record for one parcel. Return false
	 * without writes if any asset changed, was spent, is watch-only, or has another owner.
	 * Required by Freighter; mint-only stores may omit it.
	 */
	reserveAssets?(
		parcelId: string,
		expected: readonly OwnedAssetRecord[]
	): Promise<boolean>;
	/**
	 * Atomically clear this parcel's reservations after verifying the same
	 * unspent records still exist. Another owner's reservation must never be
	 * released. A repeated release of unchanged, unreserved records succeeds.
	 */
	releaseAssets?(
		parcelId: string,
		expected: readonly OwnedAssetRecord[]
	): Promise<boolean>;
}

export interface ProofStore {
	putProofFile(
		assetId: string,
		scriptKey: string,
		file: Buffer,
		anchorOutPoint?: string
	): Promise<void>;
	getProofFile(
		assetId: string,
		scriptKey: string,
		anchorOutPoint?: string
	): Promise<Buffer | undefined>;
}

export interface AssetTransition {
	reservationId: string;
	inputs: readonly OwnedAssetRecord[];
	outputs: readonly { record: OwnedAssetRecord; file: Buffer }[];
}
export interface MintStores {
	/** Compare reservations, mark inputs spent and publish every output/proof atomically. */
	commitAssetTransition?(transition: AssetTransition): Promise<boolean>;
	batches: MintBatchStore;
	assets: AssetStore;
	proofs: ProofStore;
}
