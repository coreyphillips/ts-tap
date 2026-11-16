export const LightningErrorCode = {
	/** A custom record is malformed, shadows a known type, or is below 65536. */
	InvalidRecord: 'ERR_LIGHTNING_INVALID_RECORD',
	/** An asset amount is not a uint64, or a sum of amounts overflows one. */
	InvalidAmount: 'ERR_LIGHTNING_INVALID_AMOUNT',
	/** A record is over 65535 bytes, or lists more entries than tapd allows. */
	RecordTooLarge: 'ERR_LIGHTNING_RECORD_TOO_LARGE'
} as const;

export type LightningErrorCode =
	(typeof LightningErrorCode)[keyof typeof LightningErrorCode];
