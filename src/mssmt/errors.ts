export const MssmtErrorCode = {
	/** A branch or root sum does not fit in a uint64. */
	SumOverflow: 'ERR_MSSMT_SUM_OVERFLOW',
	/** A proof does not have exactly one node per tree level. */
	InvalidProofLength: 'ERR_MSSMT_INVALID_PROOF_LENGTH',
	/** A compressed proof's node count disagrees with its bit vector. */
	InvalidCompressedProof: 'ERR_MSSMT_INVALID_COMPRESSED_PROOF',
	/** A key or hash was not 32 bytes. */
	InvalidHashLength: 'ERR_MSSMT_INVALID_HASH_LENGTH',
	/** The store has no node for a hash the tree refers to. */
	NodeNotFound: 'ERR_MSSMT_NODE_NOT_FOUND'
} as const;

export type MssmtErrorCode =
	(typeof MssmtErrorCode)[keyof typeof MssmtErrorCode];
