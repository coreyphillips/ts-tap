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
	InvalidOutPoint: 'ERR_ASSET_INVALID_OUTPOINT'
} as const;

export type AssetErrorCode =
	(typeof AssetErrorCode)[keyof typeof AssetErrorCode];
