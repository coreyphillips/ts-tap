export const TapchannelErrorCode = {
	/** A packet, sweep or proof is not in the state the step needs. */
	InvalidState: 'ERR_TAPCHANNEL_STATE',
	/** A channel balance is not a uint64, or an update would take it out of range. */
	InvalidAmount: 'ERR_TAPCHANNEL_AMOUNT',
	/** The funding proofs, outpoint, script key or feature flags do not fit one channel. */
	InvalidFunding: 'ERR_TAPCHANNEL_FUNDING',
	/** A script tree, leaf version or key tweak cannot be used in a channel. */
	InvalidScript: 'ERR_TAPCHANNEL_SCRIPT',
	/** A transaction output differs from the allocation or proof that describes it. */
	InvalidOutput: 'ERR_TAPCHANNEL_OUTPUT',
	/** An HTLC index, removal or second-level spend is invalid or duplicated. */
	InvalidHtlc: 'ERR_TAPCHANNEL_HTLC',
	/** A virtual signature, its key, sighash type or witness count is wrong. */
	InvalidSignature: 'ERR_TAPCHANNEL_SIGNATURE',
	/** A cooperative close was asked for while asset HTLCs are pending. */
	PendingHtlcs: 'ERR_TAPCHANNEL_PENDING_HTLCS',
	/** An HTLC names an asset the channel does not hold. */
	AssetMismatch: 'ERR_TAPCHANNEL_ASSET'
} as const;

export type TapchannelErrorCode =
	(typeof TapchannelErrorCode)[keyof typeof TapchannelErrorCode];
