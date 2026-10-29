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

/** Where a key sits under its key family, so it can be derived again. */
export interface KeyLocator {
	family: number;
	index: number;
}

export interface KeyDescriptor {
	/** 33-byte compressed public key. */
	pubKey: Buffer;
	locator: KeyLocator;
}

/** Derives keys. The private keys stay with the implementation. */
export interface KeyRing {
	/** The next unused key of `family`. */
	deriveNextKey(family: number): Promise<KeyDescriptor>;
}

export interface SignVirtualTxRequest {
	/** The untweaked key to sign with. */
	key: KeyDescriptor;
	/** 32-byte BIP 341 signature hash. */
	sigHash: Buffer;
	/**
	 * Added to the private key before the BIP 341 tweak, Go's SingleTweak. A
	 * V0 group key uses the group anchor's asset ID.
	 */
	singleTweak?: Buffer;
	/**
	 * Script root of the BIP 341 tweak. Without one the key gets the BIP 86
	 * tweak. The signing key is always BIP 341 tweaked.
	 */
	tapscriptRoot?: Buffer;
}

/** Makes Schnorr signatures for virtual transactions. */
export interface AssetSigner {
	/** A 64-byte BIP 340 signature with SIGHASH_DEFAULT. */
	signVirtualTx(req: SignVirtualTxRequest): Promise<Buffer>;
}

export interface FundGenesisRequest {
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

/** A minted asset this wallet holds. */
export interface OwnedAssetRecord {
	assetId: string;
	scriptKey: string;
	name: string;
	type: number;
	amount: string;
	groupKey?: string;
	/** `txid:index`. */
	anchorOutPoint: string;
	batchId: string;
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
	putAsset(a: OwnedAssetRecord): Promise<void>;
	listAssets(): Promise<OwnedAssetRecord[]>;
}

export interface ProofStore {
	putProofFile(assetId: string, scriptKey: string, file: Buffer): Promise<void>;
	getProofFile(assetId: string, scriptKey: string): Promise<Buffer | undefined>;
}

export interface MintStores {
	batches: MintBatchStore;
	assets: AssetStore;
	proofs: ProofStore;
}
