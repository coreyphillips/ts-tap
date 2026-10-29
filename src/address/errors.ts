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
	InvalidAssetIdLength: 'ERR_ADDRESS_INVALID_ASSET_ID_LENGTH',
	/** A collectible address must ask for exactly one unit. */
	InvalidAmountCollectible: 'ERR_ADDRESS_INVALID_AMOUNT_COLLECTIBLE',
	/** A V0 or V1 address for a normal asset must ask for a non-zero amount. */
	InvalidAmountNormal: 'ERR_ADDRESS_INVALID_AMOUNT_NORMAL',
	/** The amount does not fit in a uint64. */
	InvalidAmount: 'ERR_ADDRESS_INVALID_AMOUNT',
	/** The genesis asset type is neither normal nor collectible. */
	UnsupportedAssetType: 'ERR_ADDRESS_UNSUPPORTED_ASSET_TYPE',
	/** The proof courier scheme is not one tapd knows. */
	UnknownProofCourierProtocol: 'ERR_ADDRESS_UNKNOWN_PROOF_COURIER_PROTOCOL',
	/** The proof courier address has no port. */
	MissingProofCourierPort: 'ERR_ADDRESS_MISSING_PROOF_COURIER_PORT',
	/** The genesis given does not hash to the address's asset ID. */
	GenesisMismatch: 'ERR_ADDRESS_GENESIS_MISMATCH',
	/** V2 addresses derive a fresh output per send, so have no fixed output. */
	NoFixedOutput: 'ERR_ADDRESS_NO_FIXED_OUTPUT'
} as const;

export type AddressErrorCode =
	(typeof AddressErrorCode)[keyof typeof AddressErrorCode];
