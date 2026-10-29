export const CommitmentErrorCode = {
	/** A tapscript preimage was empty, or a branch preimage was not 64 bytes. */
	InvalidTapscriptPreimageLen: 'ERR_INVALID_TAPSCRIPT_PREIMAGE_LEN',
	/** A tapscript preimage type byte was neither leaf (0) nor branch (1). */
	InvalidTapscriptPreimageType: 'ERR_INVALID_TAPSCRIPT_PREIMAGE_TYPE',
	/** A tapscript sibling leaf is itself a Taproot Asset commitment. */
	PreimageIsTapCommitment: 'ERR_PREIMAGE_IS_TAP_COMMITMENT',
	/** A tap leaf has an unsupported version, or an empty or oversized script. */
	InvalidTapLeaf: 'ERR_INVALID_TAP_LEAF',
	/** A tapscript preimage record exceeds the TLV record size limit. */
	RecordTooLarge: 'ERR_RECORD_TOO_LARGE'
} as const;

export type CommitmentErrorCode =
	(typeof CommitmentErrorCode)[keyof typeof CommitmentErrorCode];
