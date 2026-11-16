export const RfqErrorCode = {
	/** A quote message is malformed, too large, or of an unexpected type. */
	InvalidMessage: 'ERR_RFQ_MESSAGE',
	/** The message version is not the one tapd speaks at the pin. */
	UnsupportedVersion: 'ERR_RFQ_VERSION',
	/** A fixed-point rate is negative, zero where a price is needed, or out of range. */
	InvalidRate: 'ERR_RFQ_RATE',
	/** An amount is not a uint64, or a conversion's result does not fit one. */
	Overflow: 'ERR_RFQ_OVERFLOW',
	/** The request or the accept has expired, or its expiry is not a valid time. */
	Expired: 'ERR_RFQ_EXPIRED',
	/** The response came from a peer other than the one the request went to. */
	PeerMismatch: 'ERR_RFQ_PEER',
	/** The response names a different quote ID than the request. */
	SessionMismatch: 'ERR_RFQ_SESSION',
	/** The session already has its accept or reject. */
	SessionComplete: 'ERR_RFQ_COMPLETE',
	/** The request or the accepted terms break a rule of the quote protocol. */
	Constraint: 'ERR_RFQ_CONSTRAINT'
} as const;

export type RfqErrorCode = (typeof RfqErrorCode)[keyof typeof RfqErrorCode];
