export const TapchannelErrorCode = {
	InvalidState: 'ERR_TAPCHANNEL_STATE',
	InvalidAmount: 'ERR_TAPCHANNEL_AMOUNT',
	InvalidFunding: 'ERR_TAPCHANNEL_FUNDING',
	InvalidScript: 'ERR_TAPCHANNEL_SCRIPT',
	InvalidOutput: 'ERR_TAPCHANNEL_OUTPUT',
	InvalidHtlc: 'ERR_TAPCHANNEL_HTLC',
	InvalidSignature: 'ERR_TAPCHANNEL_SIGNATURE',
	PendingHtlcs: 'ERR_TAPCHANNEL_PENDING_HTLCS',
	AssetMismatch: 'ERR_TAPCHANNEL_ASSET',
	Dust: 'ERR_TAPCHANNEL_DUST'
} as const;
