import type { ScriptKeyType } from '../asset/script-key';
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
	/** Stable batch ID for reserving the wallet fee inputs until confirmation. */
	reservationId?: string;
	/** Value of the P2TR output that will anchor the assets. */
	anchorValue: bigint;
	/** sat/vB, not tapd's sat/kw. Finite and above zero. */
	feeRate: number;
	/**
	 * The most the transaction may pay in miner fee, in sats. A wallet that
	 * can tell before it reserves coins throws WalletErrorCode.FeeAboveLimit.
	 * The mint checks the `fee` the wallet reports either way.
	 */
	maxFee?: bigint;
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
	/**
	 * Miner fee of the funded transaction in sats: what its inputs hold
	 * beyond its outputs. A batch with a `maxFee` is refused without it.
	 */
	fee?: bigint;
	/** The wallet's estimate of the transaction's virtual size once signed, in vB. */
	vsize?: number;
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
	/** Hex tapscript root the new group key commits to. */
	groupTapscriptRoot?: string;
	/** Set for a reissuance: the group's key. */
	groupKey?: string;
	/** Set for a member of a group this batch starts: the anchor seedling's name. */
	groupAnchor?: string;
	/** The raw key the script key is derived from. */
	scriptKey: KeyRecord;
	/**
	 * Hex tapscript root `scriptKey` is tweaked with. Absent for the BIP 86
	 * key every seedling gets unless its caller chose another.
	 */
	scriptKeyTweak?: string;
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
	/** Miner fee in sats the wallet reported when it funded, decimal. */
	fee?: string;
	/** The wallet's estimate of the signed transaction's virtual size, in vB. */
	vsize?: number;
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
	/**
	 * The most the genesis transaction may pay in miner fee, in sats,
	 * decimal. Set when the batch is frozen with one.
	 */
	maxFee?: string;
	/**
	 * Encoded tapscript preimage the anchor output commits to next to the
	 * assets, tapd's batch sibling. Set when the batch is frozen.
	 */
	tapscriptSibling?: string;
	genesis?: GenesisRecord;
	/** Set from Confirmed on. */
	block?: { header: string; height: number; merkleProof: string };
	/** Set once the reorg pass sees `block` on the best chain reorgSafeDepth deep. */
	buried?: boolean;
	/** Milliseconds since the Unix epoch, set by the Minter on each write. */
	createdAt?: number;
	updatedAt?: number;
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
	/** Hex root of a V1 group's custom script subtree, when it has one. */
	customSubtreeRoot?: string;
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
	/**
	 * What kind of key scriptKey is. Every flow sets it; records stored
	 * before it existed lack it.
	 */
	scriptKeyType?: ScriptKeyType;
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
	/**
	 * Milliseconds since the Unix epoch when reservedBy was set, the start of
	 * the reservation's lease. Stored and cleared together with reservedBy.
	 */
	reservedAt?: number;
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
	/** Only records of this script key type, as tapd's script_key_type filter. */
	scriptKeyType?: ScriptKeyType;
}

export interface AssetStore {
	putGroup(g: AssetGroupRecord): Promise<void>;
	getGroup(groupKey: string): Promise<AssetGroupRecord | undefined>;
	/**
	 * Upsert by full outpoint identity. A replay must never clear spent=true.
	 * While the record stays unspent, keep the stored reservedBy and
	 * reservedAt and ignore the caller's, which may come from a stale read:
	 * only reserveAssets and releaseAssets change them.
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
	 * Atomically reserves every expected record for one parcel, setting
	 * reservedAt to `reservedAt` on each record it newly reserves. Return
	 * false without writes if any asset changed, was spent, is watch-only, or
	 * has another owner. Required by Freighter; mint-only stores may omit it.
	 */
	reserveAssets?(
		parcelId: string,
		expected: readonly OwnedAssetRecord[],
		reservedAt?: number
	): Promise<boolean>;
	/**
	 * Atomically clears reservedBy and reservedAt on every record this parcel reserved,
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

/**
 * One confirmed spend of owned assets, as the stores must take it: all of
 * it or none of it.
 */
export interface AssetTransition {
	/** Verified joint channel records consumed alongside the reserved, locally owned inputs. */
	jointInputs?: readonly OwnedAssetRecord[];
	/** The reservation that holds every unspent input, as reserveAssets set it. */
	reservationId: string;
	/** The records the transaction spent. */
	inputs: readonly OwnedAssetRecord[];
	/** The records the transaction created, each with its whole proof file. */
	outputs: readonly { record: OwnedAssetRecord; file: Buffer }[];
}

export interface MintStores {
	batches: MintBatchStore;
	assets: AssetStore;
	proofs: ProofStore;
	/**
	 * Marks every input spent, clears its reservation, and stores every
	 * output record and proof file, in one write a reader never sees part
	 * of. Resolves false, with nothing written, when an input is missing,
	 * changed, watch-only or not reserved by `reservationId`, when `inputs`
	 * leaves out a spendable record at one of their anchors, or when an
	 * output would replace a different asset. A record at an input anchor
	 * that `inputs` leaves out because it can never be spent, a burn or a
	 * tombstone, is marked spent with them. A repeat of a transition that
	 * was already taken resolves true and changes nothing. Optional:
	 * {@link prepareAssetTransition} does the checks for a store that adds it.
	 */
	commitAssetTransition?(transition: AssetTransition): Promise<boolean>;
	/** Quarantine exactly these previously imported outputs in a single store write after a reorg. */
	suspendAssetOutputs?(records: readonly OwnedAssetRecord[]): Promise<boolean>;
}
