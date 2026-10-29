export const TappsbtErrorCode = {
	/** A packet has no chain params HRP. */
	MissingHrp: 'ERR_TAPPSBT_MISSING_HRP',
	/** The chain params HRP is not one of the Taproot Asset network prefixes. */
	InvalidHrp: 'ERR_TAPPSBT_INVALID_HRP',
	/** The bytes or base64 are not a well-formed BIP 174 packet. */
	InvalidFormat: 'ERR_TAPPSBT_INVALID_FORMAT',
	/** A key appears twice in one map. */
	DuplicateKey: 'ERR_TAPPSBT_DUPLICATE_KEY',
	/** A standard PSBT field has malformed key data or value. */
	InvalidKeyData: 'ERR_TAPPSBT_INVALID_KEY_DATA',
	/** A standard PSBT field Go would carry but this codec does not model. */
	UnsupportedField: 'ERR_TAPPSBT_UNSUPPORTED_FIELD',
	/** The packet does not carry the virtual transaction marker. */
	NotVirtualTx: 'ERR_TAPPSBT_NOT_VIRTUAL_TX',
	/** The packet has no version field. */
	MissingVersion: 'ERR_TAPPSBT_MISSING_VERSION',
	/** The packet version is not V0 or V1. */
	InvalidVersion: 'ERR_TAPPSBT_INVALID_VERSION',
	/** A custom field value is malformed. */
	InvalidField: 'ERR_TAPPSBT_INVALID_FIELD',
	/** An output has no script key, or its pkScript is not P2TR. */
	InvalidOutputScript: 'ERR_TAPPSBT_INVALID_OUTPUT_SCRIPT',
	/** An output amount is above the int64 maximum. */
	AmountTooLarge: 'ERR_TAPPSBT_AMOUNT_TOO_LARGE',
	/** A BIP 32 derivation is malformed or not a Taproot Assets path. */
	InvalidDerivation: 'ERR_TAPPSBT_INVALID_DERIVATION',
	/** A packet was asked for with no addresses to send to. */
	NoAddresses: 'ERR_TAPPSBT_NO_ADDRESSES',
	/** The addresses of one packet are of different versions. */
	MixedAddressVersions: 'ERR_TAPPSBT_MIXED_ADDRESS_VERSIONS',
	/** A proof's anchor transaction lacks the output its inclusion proof names. */
	MissingAnchorOutput: 'ERR_TAPPSBT_MISSING_ANCHOR_OUTPUT'
} as const;

export type TappsbtErrorCode =
	(typeof TappsbtErrorCode)[keyof typeof TappsbtErrorCode];
