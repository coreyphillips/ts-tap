export const AddressErrorCode = {
	/** The HRP is not one of the Taproot Asset network prefixes. */
	UnsupportedHrp: 'ERR_ADDRESS_UNSUPPORTED_HRP',
	/** The address is for a different network than the one asked for. */
	MismatchedHrp: 'ERR_ADDRESS_MISMATCHED_HRP',
	/** The string is not valid bech32m (or bech32). */
	InvalidBech32m: 'ERR_ADDRESS_INVALID_BECH32M',
	/** The address version is not V0, V1 or V2. */
	UnknownVersion: 'ERR_ADDRESS_UNKNOWN_VERSION',
	/** The TLV stream has no script key record. */
	MissingScriptKey: 'ERR_ADDRESS_MISSING_SCRIPT_KEY',
	/** The TLV stream has no internal key record. */
	MissingInternalKey: 'ERR_ADDRESS_MISSING_INTERNAL_KEY',
	/** The proof courier address is not a valid absolute URI or path. */
	InvalidProofCourierAddr: 'ERR_ADDRESS_INVALID_PROOF_COURIER_ADDR',
	/** The address was given neither an asset ID nor a group key. */
	MissingAssetIdOrGroupKey: 'ERR_ADDRESS_MISSING_ASSET_ID_OR_GROUP_KEY',
	/** A JSON or RPC address is missing its chain params HRP. */
	MissingHrp: 'ERR_ADDRESS_MISSING_HRP',
	/** A script key had the wrong length. */
	InvalidScriptKeyLength: 'ERR_ADDRESS_INVALID_SCRIPT_KEY_LENGTH',
	/** An internal key had the wrong length. */
	InvalidInternalKeyLength: 'ERR_ADDRESS_INVALID_INTERNAL_KEY_LENGTH',
	/** A group key had the wrong length. */
	InvalidGroupKeyLength: 'ERR_ADDRESS_INVALID_GROUP_KEY_LENGTH',
	/** An asset ID was not 32 bytes. */
	InvalidAssetIdLength: 'ERR_ADDRESS_INVALID_ASSET_ID_LENGTH'
} as const;

export type AddressErrorCode =
	(typeof AddressErrorCode)[keyof typeof AddressErrorCode];
