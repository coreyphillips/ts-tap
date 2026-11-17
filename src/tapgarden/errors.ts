export const TapgardenErrorCode = {
	/** A seedling's asset type is neither normal nor collectible. */
	InvalidAssetType: 'ERR_TAPGARDEN_INVALID_ASSET_TYPE',
	/** A seedling's amount is zero or does not fit in 64 bits. */
	InvalidAmount: 'ERR_TAPGARDEN_INVALID_AMOUNT',
	/** A collectible seedling has an amount other than 1. */
	InvalidCollectibleAmount: 'ERR_TAPGARDEN_INVALID_COLLECTIBLE_AMOUNT',
	/** A seedling's asset version is not V0 or V1. */
	InvalidAssetVersion: 'ERR_TAPGARDEN_INVALID_ASSET_VERSION',
	/** A seedling's group key version is not V0 or V1. */
	InvalidGroupKeyVersion: 'ERR_TAPGARDEN_INVALID_GROUP_KEY_VERSION',
	/** A seedling asks for a new group and names an existing one. */
	GroupConflict: 'ERR_TAPGARDEN_GROUP_CONFLICT',
	/** A key the caller supplied is malformed or does not match its derivation. */
	InvalidKey: 'ERR_TAPGARDEN_INVALID_KEY',
	/** A group tapscript root is not 32 bytes. */
	InvalidTapscriptRoot: 'ERR_TAPGARDEN_INVALID_TAPSCRIPT_ROOT',
	/** A group member names no seedling of the batch that starts a new group. */
	UnknownGroupAnchor: 'ERR_TAPGARDEN_UNKNOWN_GROUP_ANCHOR',
	/** A batch tapscript sibling is malformed or is a Taproot Asset commitment. */
	InvalidTapscriptSibling: 'ERR_TAPGARDEN_INVALID_TAPSCRIPT_SIBLING',
	/** The batch already holds a seedling of the same name. */
	DuplicateSeedling: 'ERR_TAPGARDEN_DUPLICATE_SEEDLING',
	/** A reissuance names a group this minter does not hold. */
	UnknownGroup: 'ERR_TAPGARDEN_UNKNOWN_GROUP',
	/** A reissuance's asset type differs from the group anchor's. */
	GroupTypeMismatch: 'ERR_TAPGARDEN_GROUP_TYPE_MISMATCH',
	/** A reissuance's decimal display differs from the group anchor's. */
	DecDisplayMismatch: 'ERR_TAPGARDEN_DEC_DISPLAY_MISMATCH',
	/** There is no pending batch to finalize. */
	EmptyBatch: 'ERR_TAPGARDEN_EMPTY_BATCH',
	/**
	 * A fee rate is not a finite number of sat/vB greater than zero, or a
	 * `maxFee` is not a bigint of sats greater than zero.
	 */
	InvalidFeeRate: 'ERR_TAPGARDEN_INVALID_FEE_RATE',
	/** No batch has the given ID. */
	BatchNotFound: 'ERR_TAPGARDEN_BATCH_NOT_FOUND',
	/** The batch is in a state the operation cannot start from. */
	InvalidBatchState: 'ERR_TAPGARDEN_INVALID_BATCH_STATE',
	/** The wallet returned a genesis transaction that does not match the batch. */
	InvalidGenesisTx: 'ERR_TAPGARDEN_INVALID_GENESIS_TX',
	/** The signer returned something other than a 64-byte signature. */
	InvalidSignature: 'ERR_TAPGARDEN_INVALID_SIGNATURE',
	/** A minted asset's script key matches no seedling of its batch. */
	MissingSeedling: 'ERR_TAPGARDEN_MISSING_SEEDLING',
	/** No proof file is stored for the asset ID and script key. */
	ProofNotFound: 'ERR_TAPGARDEN_PROOF_NOT_FOUND',
	/** More than one anchor holds the asset ID and script key, so an export must name one. */
	AmbiguousProof: 'ERR_TAPGARDEN_AMBIGUOUS_PROOF',
	/** The key ring returned a key that already identifies a stored batch. */
	KeyReused: 'ERR_TAPGARDEN_KEY_REUSED',
	/** The batch was cancelled and will never be minted. */
	BatchCancelled: 'ERR_TAPGARDEN_BATCH_CANCELLED',
	/** The batch's genesis transaction is signed, so it may be on the network. */
	NotCancellable: 'ERR_TAPGARDEN_NOT_CANCELLABLE',
	/** A confirmation depth that is not a whole number of at least 1. */
	InvalidConfirmations: 'ERR_TAPGARDEN_INVALID_CONFIRMATIONS',
	/**
	 * A Minter or Freighter was built with no network, or with a name that is
	 * not a Taproot Assets network.
	 */
	UnknownNetwork: 'ERR_TAPGARDEN_UNKNOWN_NETWORK',
	/**
	 * The chain bridge resolved before the anchor transaction reached the
	 * configured depth. The flow stays where it was and can be resumed.
	 */
	NotBuried: 'ERR_TAPGARDEN_NOT_BURIED',
	/**
	 * A proof names a block that left the best chain, and its anchor
	 * transaction is in no block of the best chain now, so the proof cannot be
	 * moved to one. Nothing that holds the proof is changed. Once the
	 * transaction confirms again, the same call moves it.
	 */
	AnchorLeftChain: 'ERR_TAPGARDEN_ANCHOR_LEFT_CHAIN'
} as const;

export type TapgardenErrorCode =
	(typeof TapgardenErrorCode)[keyof typeof TapgardenErrorCode];
