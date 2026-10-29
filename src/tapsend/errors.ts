export const TapsendErrorCode = {
	/** A virtual packet has no inputs. */
	NoInputs: 'ERR_TAPSEND_NO_INPUTS',
	/** A virtual packet has no outputs. */
	NoOutputs: 'ERR_TAPSEND_NO_OUTPUTS',
	/** An input carries no asset. */
	MissingInputAsset: 'ERR_TAPSEND_MISSING_INPUT_ASSET',
	/** An output has no asset yet; PrepareOutputAssets has not run. */
	MissingOutputAsset: 'ERR_TAPSEND_MISSING_OUTPUT_ASSET',
	/** The inputs of one packet are of different assets. */
	MixedAssetIds: 'ERR_TAPSEND_MIXED_ASSET_IDS',
	/** A non split root or interactive output pays to the NUMS key. */
	InvalidScriptKey: 'ERR_TAPSEND_INVALID_SCRIPT_KEY',
	/** A non split root or interactive output has a zero amount. */
	ZeroAmount: 'ERR_TAPSEND_ZERO_AMOUNT',
	/** A packet with a single output that is a split root or not interactive. */
	InvalidSingleOutput: 'ERR_TAPSEND_INVALID_SINGLE_OUTPUT',
	/** Output amounts do not add up to the input amount. */
	InvalidSplitAmounts: 'ERR_TAPSEND_INVALID_SPLIT_AMOUNTS',
	/** A collectible split that is not one NUMS root and one recipient. */
	InvalidCollectibleSplit: 'ERR_TAPSEND_INVALID_COLLECTIBLE_SPLIT',
	/** A split without a split root output. */
	NoRootLocator: 'ERR_TAPSEND_NO_ROOT_LOCATOR',
	/** More or fewer than one split root output. */
	InvalidSplitRoot: 'ERR_TAPSEND_INVALID_SPLIT_ROOT',
	/** An input has no BIP 32 or taproot BIP 32 derivation to sign with. */
	MissingDerivation: 'ERR_TAPSEND_MISSING_DERIVATION',
	/** An input has more than one derivation or leaf hash. */
	MultipleDerivations: 'ERR_TAPSEND_MULTIPLE_DERIVATIONS',
	/** A leaf hash is named but no matching leaf script is given. */
	MissingLeafScript: 'ERR_TAPSEND_MISSING_LEAF_SCRIPT',
	/** The merkle root and leaf hashes fit none of the signing methods. */
	UnknownSignMethod: 'ERR_TAPSEND_UNKNOWN_SIGN_METHOD',
	/** The signer returned something other than a 64-byte signature. */
	InvalidSignature: 'ERR_TAPSEND_INVALID_SIGNATURE',
	/** Two packets spend the same input. */
	DuplicateInput: 'ERR_TAPSEND_DUPLICATE_INPUT',
	/**
	 * Inputs at one outpoint describe their anchor differently, or an input's
	 * anchor is missing from the anchor transaction or has a bad sibling.
	 */
	InvalidAnchorInputInfo: 'ERR_TAPSEND_INVALID_ANCHOR_INPUT_INFO',
	/** Outputs at one anchor index describe the anchor differently. */
	InvalidAnchorOutputInfo: 'ERR_TAPSEND_INVALID_ANCHOR_OUTPUT_INFO',
	/** Alt leaves of one anchor output are invalid or share a key. */
	InvalidAltLeaves: 'ERR_TAPSEND_INVALID_ALT_LEAVES',
	/** Two outputs of one asset would share an asset commitment key. */
	DuplicateScriptKeys: 'ERR_TAPSEND_DUPLICATE_SCRIPT_KEYS',
	/** No packets, or packets of different versions. */
	InvalidVPacketVersions: 'ERR_TAPSEND_INVALID_VPACKET_VERSIONS',
	/** A packet version without a commitment version. */
	UnknownVPacketVersion: 'ERR_TAPSEND_UNKNOWN_VPACKET_VERSION',
	/** An output names an anchor output the transaction lacks. */
	InvalidOutputIndexes: 'ERR_TAPSEND_INVALID_OUTPUT_INDEXES',
	/** No output commitment for an anchor output. */
	MissingTapCommitment: 'ERR_TAPSEND_MISSING_TAP_COMMITMENT',
	/** An anchor output has no internal key. */
	MissingInternalKey: 'ERR_TAPSEND_MISSING_INTERNAL_KEY',
	/** A V0 output asset has no transfer witness at anchoring time. */
	AssetNotSigned: 'ERR_TAPSEND_ASSET_NOT_SIGNED',
	/** An anchor output pays to a key other than its commitment's. */
	InvalidAnchorOutputScript: 'ERR_TAPSEND_INVALID_ANCHOR_OUTPUT_SCRIPT',
	/** An anchor input pays to a key other than its commitment's. */
	InvalidAnchorInputScript: 'ERR_TAPSEND_INVALID_ANCHOR_INPUT_SCRIPT',
	/** A split root output without a valid root locator. */
	InvalidRootLocator: 'ERR_TAPSEND_INVALID_ROOT_LOCATOR',
	/** A passive packet's input is not spent by any active packet. */
	MissingPassiveAnchor: 'ERR_TAPSEND_MISSING_PASSIVE_ANCHOR'
} as const;

export type TapsendErrorCode =
	(typeof TapsendErrorCode)[keyof typeof TapsendErrorCode];
