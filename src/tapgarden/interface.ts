import type { OutPoint } from '../asset/types';
import type { ChainLookup } from '../proof/activation';
import type { AnchorBlock } from '../proof/create';
import type { BlockHeader, MsgTx } from '../proof/tx';

/**
 * The stages of a mint batch, tapd's BatchState. A batch is persisted after
 * every move. It only moves forward, except that a Committed batch whose
 * funding the wallet reports lost goes back to Frozen before it is signed.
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
	/** Cancelled while Pending or Frozen, before any asset was built. */
	SeedlingCancelled: 6,
	/** Cancelled while Committed, before the genesis transaction was signed. */
	SproutCancelled: 7,
	/**
	 * A transaction that is none of the batch's broadcast versions spent the
	 * genesis point and confirmed, so the batch can never mint. Terminal.
	 */
	Abandoned: 8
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
	/** Stable batch ID for reserving the wallet fee inputs until confirmation. */
	reservationId?: string;
	/** Value of the P2TR output that will anchor the assets. */
	anchorValue: bigint;
	/** sat/vB, not tapd's sat/kw. Finite and above zero. */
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
	/**
	 * Funds a transaction with one placeholder P2TR output of `anchorValue`.
	 * resume() funds batches concurrently, so overlapping calls must not
	 * choose the same fee inputs.
	 */
	fundGenesis(req: FundGenesisRequest): Promise<FundedGenesis>;
	/** Replaces the anchor output's script; the value and size stay the same. */
	setAnchorScript(
		psbt: string,
		outputIndex: number,
		pkScript: Buffer
	): Promise<string>;
	/**
	 * Signs every input and returns the final transaction, witnesses included.
	 * Throw WalletErrorCode.FundingLost when the PSBT can never be signed, and
	 * the batch is funded again.
	 */
	signGenesis(psbt: string): Promise<MsgTx>;
	/** Broadcasts. Broadcasting the same transaction again must succeed. */
	broadcast(tx: MsgTx): Promise<void>;
	/** Idempotently release fee inputs owned by this flow, without releasing asset anchors. */
	releaseFunding?(reservationId: string): Promise<void>;
	/**
	 * Exclude an asset anchor from ordinary wallet coin selection. Called
	 * right after each broadcast of the transaction that creates it, before
	 * it confirms, and possibly again later. Must be idempotent.
	 */
	protectAnchor?(anchorOutPoint: string): Promise<void>;
	/**
	 * Funds a broadcast genesis transaction again at `feeRate`, to replace it.
	 * `psbt` is the one last signed. Asset IDs commit to the genesis point, so
	 * the first input must stay the genesis point and the anchor output must
	 * keep its index, script and value; a replacement that moves either is
	 * refused. Fee inputs and change may change. Optional: without it the
	 * minter cannot bump a mint's fee.
	 */
	bumpGenesis?(req: {
		psbt: string;
		feeRate: number;
		reservationId: string;
	}): Promise<FundedGenesis>;
}

/** Chain access for the mint and for proof verification. */
export interface ChainBridge extends ChainLookup {
	/**
	 * Resolves with the best-chain block holding `tx` once `tx` has at least
	 * `minConfirmations` confirmations, 1 when omitted. The flows check the
	 * depth against currentHeight() and fail with NotBuried if it falls short.
	 * Called again after a reorg, it must answer with the block that holds
	 * `tx` now.
	 */
	waitForConfirmation(
		tx: MsgTx,
		minConfirmations?: number
	): Promise<AnchorBlock>;
	/** Rejects unless `header` is on the best chain at `height`. */
	verifyHeader(header: BlockHeader, height: number): Promise<void>;
	/**
	 * The confirmed transaction that spent `outPoint`, with its block height,
	 * or undefined while the output is unspent or spent only in the mempool.
	 * `txid` is in the byte order of OutPoint.hash. `pkScript` is the spent
	 * output's script when the flow knows it. Optional: without it a flow
	 * waiting on an anchor transaction never notices that a conflicting
	 * transaction confirmed, and abandon() always refuses.
	 */
	confirmedSpend?(
		outPoint: OutPoint,
		pkScript?: Buffer
	): Promise<{ txid: Buffer; height: number } | undefined>;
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
	/**
	 * Every version broadcast before the current one, oldest first. bumpFee()
	 * adds one. Whichever confirms becomes psbt, p2trOutputs and signedTx,
	 * and the others are left here.
	 */
	replaced?: {
		psbt: string;
		p2trOutputs: { outputIndex: number; internalKey: string }[];
		signedTx: string;
	}[];
}

/** A mint batch as stored. Every field survives JSON. */
export interface MintBatch {
	/** The batch key, hex, as tapd names batches. */
	id: string;
	state: BatchState;
	batchKey: KeyRecord;
	seedlings: SeedlingRecord[];
	/** sat/vB, not tapd's sat/kw. Set when the batch is frozen. */
	feeRate?: number;
	genesis?: GenesisRecord;
	/** Set from Confirmed on. */
	block?: { header: string; height: number; merkleProof: string };
	/** Set once the reorg pass sees `block` on the best chain reorgSafeDepth deep. */
	buried?: boolean;
	/** Set when Abandoned: the conflicting transaction's ID, as explorers show it. */
	conflict?: string;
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
	/**
	 * Set when the anchor was found spent on chain by a transaction this
	 * wallet has no record of, such as one made by another copy of the wallet.
	 * The record leaves balances but spent stays false, because a spend still
	 * in the mempool can be evicted and the store never clears spent. The
	 * freighter clears this when it finds the anchor unspent again.
	 */
	spentExternally?: boolean;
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

/** Narrows listAssets. A record must match every field that is set. */
export interface AssetFilter {
	assetId?: string;
	groupKey?: string;
	/** `txid:index`. */
	anchorOutPoint?: string;
	/** Leaves out spent records. Watch-only and spentExternally ones stay. */
	unspentOnly?: boolean;
}

export interface AssetStore {
	putGroup(g: AssetGroupRecord): Promise<void>;
	getGroup(groupKey: string): Promise<AssetGroupRecord | undefined>;
	/**
	 * Upsert by full outpoint identity. A replay must never clear spent=true.
	 * While the record stays unspent, keep the stored reservedBy and ignore
	 * the caller's, which may come from a stale read: only reserveAssets and
	 * releaseAssets change it.
	 */
	putAsset(a: OwnedAssetRecord): Promise<void>;
	/**
	 * The records matching `filter`, or every record without one. Callers
	 * apply the filter again, so a store that ignores it stays correct but
	 * makes every send read every record. Index these fields in a durable store.
	 */
	listAssets(filter?: AssetFilter): Promise<OwnedAssetRecord[]>;
	/**
	 * One record by its identity. Optional until the next breaking release;
	 * without it, lookups fall back to listAssets by asset ID and outpoint.
	 */
	getAsset?(
		assetId: string,
		scriptKey: string,
		anchorOutPoint: string
	): Promise<OwnedAssetRecord | undefined>;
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
	 * Atomically clears reservedBy on every record this parcel reserved,
	 * spent or not, and leaves every other field alone. Idempotent. Freighter
	 * calls it when a parcel is cancelled. Required by Freighter; mint-only
	 * stores may omit it.
	 */
	releaseAssets?(parcelId: string): Promise<void>;
}

/**
 * One proof file per asset ID, script key and anchor outpoint (`txid:index`).
 * A passive asset keeps its asset ID and script key when it moves, so the
 * outpoint is needed to tell its files apart.
 */
export interface ProofStore {
	putProofFile(
		assetId: string,
		scriptKey: string,
		file: Buffer,
		anchorOutPoint: string
	): Promise<void>;
	getProofFile(
		assetId: string,
		scriptKey: string,
		anchorOutPoint: string
	): Promise<Buffer | undefined>;
}

export interface MintStores {
	batches: MintBatchStore;
	assets: AssetStore;
	proofs: ProofStore;
}
