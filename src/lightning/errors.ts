export const LightningErrorCode = {
	/** The store broke its contract, or a stored record is corrupt. */
	Storage: 'ERR_LIGHTNING_STORAGE',
	/** No quote with this ID was negotiated with this peer, or the HTLC has no reservation. */
	QuoteNotFound: 'ERR_LIGHTNING_QUOTE_NOT_FOUND',
	/** A quote ID, alias or HTLC circuit is already bound to other terms. */
	QuoteConflict: 'ERR_LIGHTNING_QUOTE_CONFLICT',
	/** The HTLCs reserved against a quote would exceed the amount it covers. */
	QuoteExhausted: 'ERR_LIGHTNING_QUOTE_EXHAUSTED',
	/** The quote, reservation or invoice is not in a state the operation can start from. */
	InvalidState: 'ERR_LIGHTNING_INVALID_STATE',
	/** The assets of an HTLC are not the ones its quote or invoice names. */
	AssetMismatch: 'ERR_LIGHTNING_ASSET_MISMATCH',
	/** An asset invoice has invalid terms, or an HTLC may not pay it or be forwarded. */
	InvalidInvoice: 'ERR_LIGHTNING_INVALID_INVOICE',
	/** A custom record or an option is malformed, shadows a known type, or is below 65536. */
	InvalidRecord: 'ERR_LIGHTNING_INVALID_RECORD',
	/** An asset amount is not a uint64, a sum overflows one, or it has no value at the quoted price. */
	InvalidAmount: 'ERR_LIGHTNING_INVALID_AMOUNT',
	/** A record is over 65535 bytes, or lists more entries than tapd allows. */
	RecordTooLarge: 'ERR_LIGHTNING_RECORD_TOO_LARGE',
	/** The peer requires an asset channel feature this library does not have. */
	UnsupportedHost: 'ERR_LIGHTNING_UNSUPPORTED_HOST',
	/** The quote client or server was closed. */
	TransportClosed: 'ERR_LIGHTNING_TRANSPORT_CLOSED',
	/** This quote ID was already sent to this peer. */
	DuplicateRequest: 'ERR_LIGHTNING_DUPLICATE_REQUEST',
	/** Too many quotes, invoices, reservations or requests are held at once. */
	TooManyRequests: 'ERR_LIGHTNING_TOO_MANY_REQUESTS',
	/** The caller cancelled the wait for a quote. */
	Cancelled: 'ERR_LIGHTNING_CANCELLED',
	/** The peer did not answer a quote request in time. */
	Timeout: 'ERR_LIGHTNING_TIMEOUT'
} as const;

export type LightningErrorCode =
	(typeof LightningErrorCode)[keyof typeof LightningErrorCode];
