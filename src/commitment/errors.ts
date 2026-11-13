export const CommitmentErrorCode = {
	/** A tapscript preimage was empty, or a branch preimage was not 64 bytes. */
	InvalidTapscriptPreimageLen: 'ERR_COMMITMENT_INVALID_TAPSCRIPT_PREIMAGE_LEN',
	/** A tapscript preimage type byte was neither leaf (0) nor branch (1). */
	InvalidTapscriptPreimageType:
		'ERR_COMMITMENT_INVALID_TAPSCRIPT_PREIMAGE_TYPE',
	/** A tapscript sibling leaf is itself a Taproot Asset commitment. */
	PreimageIsTapCommitment: 'ERR_COMMITMENT_PREIMAGE_IS_TAP_COMMITMENT',
	/** A tap leaf has an unsupported version, or an empty or oversized script. */
	InvalidTapLeaf: 'ERR_COMMITMENT_INVALID_TAP_LEAF',
	/** A tapscript preimage record exceeds the TLV record size limit. */
	RecordTooLarge: 'ERR_COMMITMENT_RECORD_TOO_LARGE',
	/** An asset commitment was built from no assets. */
	NoAssets: 'ERR_COMMITMENT_NO_ASSETS',
	/** Assets of one asset commitment have different asset IDs. */
	AssetGenesisMismatch: 'ERR_COMMITMENT_ASSET_GENESIS_MISMATCH',
	/** Assets of one asset commitment have different types. */
	AssetTypeMismatch: 'ERR_COMMITMENT_ASSET_TYPE_MISMATCH',
	/** Assets of one asset commitment have different group keys. */
	AssetGroupKeyMismatch: 'ERR_COMMITMENT_ASSET_GROUP_KEY_MISMATCH',
	/** Two assets of one asset commitment have the same commitment key. */
	AssetDuplicateScriptKey: 'ERR_COMMITMENT_ASSET_DUPLICATE_SCRIPT_KEY',
	/** No asset commitment was given where one is required. */
	MissingAssetCommitment: 'ERR_COMMITMENT_MISSING_ASSET_COMMITMENT',
	/** A tap commitment version above V2. */
	InvalidTapCommitmentVersion: 'ERR_COMMITMENT_INVALID_TAP_COMMITMENT_VERSION',
	/** An inclusion or asset exclusion proof has no asset proof. */
	MissingAssetProof: 'ERR_COMMITMENT_MISSING_ASSET_PROOF',
	/** An asset proof's tap key is not the asset's tap commitment key. */
	TapKeyMismatch: 'ERR_COMMITMENT_TAP_KEY_MISMATCH',
	/** An asset commitment exclusion proof carries an asset proof. */
	InvalidAssetCommitmentExclusion:
		'ERR_COMMITMENT_INVALID_ASSET_COMMITMENT_EXCLUSION',
	/** A commitment built from a root alone cannot produce proofs or leaves. */
	MissingTree: 'ERR_COMMITMENT_MISSING_TREE',
	/** Two tap commitments of incompatible versions were merged. */
	VersionMismatch: 'ERR_COMMITMENT_VERSION_MISMATCH',
	/** An alt leaf key is already present. */
	DuplicateAltLeafKey: 'ERR_COMMITMENT_DUPLICATE_ALT_LEAF_KEY',
	/** A commitment proof record is malformed. */
	InvalidProof: 'ERR_COMMITMENT_INVALID_PROOF',
	/** Two split locators name the same output index. */
	DuplicateSplitOutputIndex: 'ERR_COMMITMENT_DUPLICATE_SPLIT_OUTPUT_INDEX',
	/** Split amounts do not add up to the input amount. */
	InvalidSplitAmount: 'ERR_COMMITMENT_INVALID_SPLIT_AMOUNT',
	/** A split has no external locator. */
	InvalidSplitLocator: 'ERR_COMMITMENT_INVALID_SPLIT_LOCATOR',
	/** A collectible split has other than one external locator. */
	InvalidSplitLocatorCount: 'ERR_COMMITMENT_INVALID_SPLIT_LOCATOR_COUNT',
	/** A zero-amount root locator does not use the NUMS script key. */
	InvalidSplitScriptKey: 'ERR_COMMITMENT_INVALID_SPLIT_SCRIPT_KEY',
	/** An external split locator has a zero amount. */
	ZeroSplitAmount: 'ERR_COMMITMENT_ZERO_SPLIT_AMOUNT',
	/** An un-spendable root locator has a non-zero amount. */
	NonZeroSplitAmount: 'ERR_COMMITMENT_NON_ZERO_SPLIT_AMOUNT'
} as const;

export type CommitmentErrorCode =
	(typeof CommitmentErrorCode)[keyof typeof CommitmentErrorCode];
