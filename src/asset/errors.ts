export const AssetErrorCode = {
	/** Genesis outpoint or meta hash missing from a test vector asset. */
	MissingGenesisFields: 'ERR_ASSET_MISSING_GENESIS_FIELDS',
	/** An asset has no script key. */
	MissingScriptKey: 'ERR_ASSET_MISSING_SCRIPT_KEY',
	/** A script key is not 33 bytes. */
	InvalidScriptKeyLength: 'ERR_ASSET_INVALID_SCRIPT_KEY_LENGTH',
	/** A group key record is present but carries no key. */
	MissingGroupKey: 'ERR_ASSET_MISSING_GROUP_KEY',
	/** A group key is not 33 bytes. */
	InvalidGroupKeyLength: 'ERR_ASSET_INVALID_GROUP_KEY_LENGTH',
	/** A required asset TLV record is absent. */
	MissingRecord: 'ERR_ASSET_MISSING_RECORD',
	/** More than 65535 witnesses or witness stack elements. */
	TooManyInputs: 'ERR_ASSET_TOO_MANY_INPUTS',
	/** A length-prefixed value is over the limit Go enforces. */
	TooLarge: 'ERR_ASSET_TOO_LARGE',
	/** A record value was not consumed exactly. */
	InvalidRecord: 'ERR_ASSET_INVALID_RECORD',
	/** An outpoint string is not `txid:index`. */
	InvalidOutPoint: 'ERR_ASSET_INVALID_OUTPOINT',
	/** An asset version other than V0 or V1 cannot be committed to. */
	UnknownVersion: 'ERR_ASSET_UNKNOWN_VERSION',
	/** An asset has a genesis type other than normal or collectible. */
	UnknownAssetType: 'ERR_ASSET_UNKNOWN_TYPE',
	/** An asset has a script version other than V0. */
	UnknownScriptVersion: 'ERR_ASSET_UNKNOWN_SCRIPT_VERSION',
	/** A genesis collectible has an amount other than 1. */
	InvalidCollectibleAmount: 'ERR_ASSET_INVALID_COLLECTIBLE_AMOUNT',
	/** An asset name is empty, too long, not UTF-8 or not printable. */
	InvalidAssetName: 'ERR_ASSET_INVALID_NAME',
	/** An asset used as an alt leaf breaks an alt leaf constraint. */
	InvalidAltLeaf: 'ERR_ASSET_INVALID_ALT_LEAF',
	/** Two alt leaves share an asset commitment key. */
	DuplicateAltLeafKey: 'ERR_ASSET_DUPLICATE_ALT_LEAF_KEY',
	/** Two alt leaves in one record share a script key. */
	DuplicateScriptKeys: 'ERR_ASSET_DUPLICATE_SCRIPT_KEYS',
	/** A group key reveal is malformed. */
	InvalidGroupKeyReveal: 'ERR_ASSET_INVALID_GROUP_KEY_REVEAL',
	/** A V1 group key reveal's tapscript root does not match its asset ID. */
	GroupKeyRevealRootMismatch: 'ERR_ASSET_GROUP_KEY_REVEAL_ROOT_MISMATCH',
	/** A non-spendable leaf version other than OP_RETURN or Pedersen. */
	UnknownNonSpendLeafVersion: 'ERR_ASSET_UNKNOWN_NON_SPEND_LEAF_VERSION',
	/** A witness has no prev ID where one is required. */
	MissingPrevId: 'ERR_ASSET_MISSING_PREV_ID',
	/** A transfer root asset has no witnesses. */
	NoWitnesses: 'ERR_ASSET_NO_WITNESSES'
} as const;

export type AssetErrorCode =
	(typeof AssetErrorCode)[keyof typeof AssetErrorCode];
