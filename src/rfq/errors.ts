export const RfqErrorCode = {
	InvalidMessage: 'ERR_RFQ_MESSAGE',
	UnsupportedVersion: 'ERR_RFQ_VERSION',
	InvalidRate: 'ERR_RFQ_RATE',
	Overflow: 'ERR_RFQ_OVERFLOW',
	Expired: 'ERR_RFQ_EXPIRED',
	PeerMismatch: 'ERR_RFQ_PEER',
	SessionMismatch: 'ERR_RFQ_SESSION',
	SessionComplete: 'ERR_RFQ_COMPLETE',
	Constraint: 'ERR_RFQ_CONSTRAINT'
} as const;
