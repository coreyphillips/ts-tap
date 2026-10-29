export const EncodingErrorCode = {
	/** Input ended before a complete value could be read. */
	Truncated: 'ERR_TRUNCATED',
	/** A BigSize value was not encoded in its shortest form. */
	NonMinimalBigSize: 'ERR_NON_MINIMAL_BIGSIZE',
	/** TLV types were not strictly increasing. */
	TlvTypeOutOfOrder: 'ERR_TLV_TYPE_OUT_OF_ORDER',
	/** The same TLV type appeared twice. */
	TlvDuplicateType: 'ERR_TLV_DUPLICATE_TYPE',
	/** An even TLV type that the decoder does not know. */
	TlvUnknownEvenType: 'ERR_TLV_UNKNOWN_EVEN_TYPE',
	/** A fixed-size value had the wrong length. */
	InvalidLength: 'ERR_INVALID_LENGTH',
	/** Bytes were left over after a value was fully decoded. */
	TrailingBytes: 'ERR_TRAILING_BYTES',
	/** A value does not fit the integer type it is encoded as. */
	IntegerOverflow: 'ERR_INTEGER_OVERFLOW'
} as const;

export type EncodingErrorCode =
	(typeof EncodingErrorCode)[keyof typeof EncodingErrorCode];
