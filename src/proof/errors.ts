export const ProofErrorCode = {
	// Codec errors.

	/** A required proof TLV record is absent. */
	MissingRecord: 'ERR_PROOF_MISSING_RECORD',
	/** A record value was not consumed exactly or is malformed. */
	InvalidRecord: 'ERR_PROOF_INVALID_RECORD',
	/** A length-prefixed value is over the limit Go enforces. */
	TooLarge: 'ERR_PROOF_TOO_LARGE',
	/** A Bitcoin transaction or block header failed to decode. */
	InvalidTx: 'ERR_PROOF_INVALID_TX',
	/** A proof file does not start with the file magic bytes. */
	InvalidFileMagic: 'ERR_PROOF_INVALID_FILE_MAGIC',
	/** A proof does not start with the proof magic bytes. */
	InvalidProofMagic: 'ERR_PROOF_INVALID_PROOF_MAGIC',
	/** A proof file has an unknown version. */
	UnknownFileVersion: 'ERR_PROOF_UNKNOWN_FILE_VERSION',
	/** A proof file hash does not chain to the previous proof's hash. */
	FileHashChainMismatch: 'ERR_PROOF_FILE_HASH_CHAIN_MISMATCH',
	/** A proof file holds no proofs. */
	FileEmpty: 'ERR_PROOF_FILE_EMPTY',
	/** A proof index is out of range for the file. */
	FileIndexOutOfRange: 'ERR_PROOF_FILE_INDEX_OUT_OF_RANGE',
	/** A meta reveal has an invalid type, size or content. */
	InvalidMetaReveal: 'ERR_PROOF_INVALID_META_REVEAL',
	/** Meta reveal data is not valid JSON where JSON is required. */
	InvalidJson: 'ERR_PROOF_INVALID_JSON',
	/** A meta reveal carries no decimal display. */
	MetaDecDisplayMissing: 'ERR_PROOF_META_DEC_DISPLAY_MISSING',
	/** A transaction merkle proof is malformed. */
	InvalidMerkleProof: 'ERR_PROOF_INVALID_MERKLE_PROOF',
	/** A decimal display lookup found metadata that is not JSON. */
	MetaNotJson: 'ERR_PROOF_META_NOT_JSON',
	/** A decimal display is not an integer from 0 to 12. */
	InvalidDecDisplay: 'ERR_PROOF_INVALID_DEC_DISPLAY',
	/** A proof or file exceeds one of Go's file size limits. */
	FileTooLarge: 'ERR_PROOF_FILE_TOO_LARGE',
	/** A taproot proof carries both or neither commitment and tapscript proofs. */
	InvalidTaprootProof: 'ERR_PROOF_INVALID_TAPROOT_PROOF',

	// Verification errors.

	/** The proof has an unknown transition version. */
	UnknownVersion: 'ERR_PROOF_UNKNOWN_VERSION',
	/** A non-genesis proof subject to the activation rules is version 0. */
	TransitionV1Required: 'ERR_PROOF_TRANSITION_V1_REQUIRED',
	/** A split proof subject to the activation rules has no root locator proof. */
	MissingRootLocatorProof: 'ERR_PROOF_MISSING_ROOT_LOCATOR_PROOF',
	/** A split asset proof subject to the activation rules lacks its root's STXO proofs. */
	MissingSplitStxoProofs: 'ERR_PROOF_MISSING_SPLIT_STXO_PROOFS',
	/** A proof subject to the activation rules has no spender proofs. */
	MissingSpenderProofs: 'ERR_PROOF_MISSING_SPENDER_PROOFS',
	/** An unconfirmed proof needs a chain lookup to apply the activation rules. */
	NoChainLookup: 'ERR_PROOF_NO_CHAIN_LOOKUP',
	/** The anchor transaction does not spend the proof's previous outpoint. */
	PrevOutNotSpent: 'ERR_PROOF_PREV_OUT_NOT_SPENT',
	/** The anchor transaction does not spend an input the asset witnesses name. */
	AnchorInputNotSpent: 'ERR_PROOF_ANCHOR_INPUT_NOT_SPENT',
	/** The transaction merkle proof does not lead to the header's merkle root. */
	InvalidTxMerkleProof: 'ERR_PROOF_INVALID_TX_MERKLE_PROOF',
	/** A taproot proof names an output that is missing or not P2TR, or a bad internal key. */
	InvalidTaprootOutput: 'ERR_PROOF_INVALID_TAPROOT_OUTPUT',
	/** The inclusion proof does not derive the anchor output key. */
	InvalidInclusionProof: 'ERR_PROOF_INVALID_INCLUSION_PROOF',
	/** An exclusion proof does not derive the key of the output it names. */
	InvalidExclusionProof: 'ERR_PROOF_INVALID_EXCLUSION_PROOF',
	/** A P2TR output of the anchor transaction has no exclusion proof. */
	MissingExclusionProof: 'ERR_PROOF_MISSING_EXCLUSION_PROOF',
	/** A split asset proof has no split root proof. */
	MissingSplitRootProof: 'ERR_PROOF_MISSING_SPLIT_ROOT_PROOF',
	/** The split root proof does not derive the root's anchor output key. */
	InvalidSplitRootProof: 'ERR_PROOF_INVALID_SPLIT_ROOT_PROOF',
	/** The root locator proof does not lead to the root's split commitment root. */
	InvalidRootLocatorProof: 'ERR_PROOF_INVALID_ROOT_LOCATOR_PROOF',
	/** A transfer root proof lacks STXO proofs it requires. */
	StxoInputProofMissing: 'ERR_PROOF_STXO_INPUT_PROOF_MISSING',
	/** An STXO proof is for an unknown key or does not derive the output key. */
	InvalidStxoProof: 'ERR_PROOF_INVALID_STXO_PROOF',
	/** Spender proofs are present but do not cover every input. */
	SpenderProofMissing: 'ERR_PROOF_SPENDER_PROOF_MISSING',
	/** A spender proof is for an unknown key or does not derive the output key. */
	InvalidSpenderProof: 'ERR_PROOF_INVALID_SPENDER_PROOF',
	/** The anchor outputs carry dissimilar tap commitment versions. */
	MixedCommitmentVersions: 'ERR_PROOF_MIXED_COMMITMENT_VERSIONS',
	/** A non-genesis asset proof carries a genesis reveal. */
	NonGenesisAssetWithGenesisReveal: 'ERR_PROOF_NON_GENESIS_WITH_GENESIS_REVEAL',
	/** A non-genesis asset proof carries a meta reveal. */
	NonGenesisAssetWithMetaReveal: 'ERR_PROOF_NON_GENESIS_WITH_META_REVEAL',
	/** A non-genesis asset proof carries a group key reveal. */
	NonGenesisAssetWithGroupKeyReveal:
		'ERR_PROOF_NON_GENESIS_WITH_GROUP_KEY_REVEAL',
	/** A genesis asset proof has no genesis reveal. */
	GenesisRevealRequired: 'ERR_PROOF_GENESIS_REVEAL_REQUIRED',
	/** The genesis reveal's first outpoint is not the proof's previous outpoint. */
	GenesisRevealPrevOutMismatch: 'ERR_PROOF_GENESIS_REVEAL_PREV_OUT_MISMATCH',
	/** The genesis reveal commits to a meta hash but the proof has no meta reveal. */
	GenesisRevealMetaRevealRequired:
		'ERR_PROOF_GENESIS_REVEAL_META_REVEAL_REQUIRED',
	/** The meta reveal does not hash to the genesis reveal's meta hash. */
	GenesisRevealMetaHashMismatch: 'ERR_PROOF_GENESIS_REVEAL_META_HASH_MISMATCH',
	/** The genesis reveal's output index is not the inclusion proof's. */
	GenesisRevealOutputIndexMismatch:
		'ERR_PROOF_GENESIS_REVEAL_OUTPUT_INDEX_MISMATCH',
	/** The genesis reveal does not hash to the asset ID. */
	GenesisRevealAssetIdMismatch: 'ERR_PROOF_GENESIS_REVEAL_ASSET_ID_MISMATCH',
	/** A group key reveal is present for an asset without a group key. */
	GroupKeyRequired: 'ERR_PROOF_GROUP_KEY_REQUIRED',
	/** The group verifier does not know the asset's group key. */
	GroupKeyUnknown: 'ERR_PROOF_GROUP_KEY_UNKNOWN',
	/** The group key reveal does not derive the asset's group key. */
	GroupKeyRevealMismatch: 'ERR_PROOF_GROUP_KEY_REVEAL_MISMATCH',
	/** A proof's previous outpoint is not the outpoint of the proof before it. */
	PrevOutMismatch: 'ERR_PROOF_PREV_OUT_MISMATCH',
	/** The challenge witness does not prove ownership of the asset. */
	InvalidChallengeWitness: 'ERR_PROOF_INVALID_CHALLENGE_WITNESS',
	/** A proof file's first proof is not a genesis proof. */
	FileNotFromGenesis: 'ERR_PROOF_FILE_NOT_FROM_GENESIS',
	/** A proof in a file carries a challenge witness. */
	FileHasChallengeWitness: 'ERR_PROOF_FILE_HAS_CHALLENGE_WITNESS',
	/** An ownership proof carries no challenge witness. */
	MissingChallengeWitness: 'ERR_PROOF_MISSING_CHALLENGE_WITNESS',
	/** An ownership challenge is not 32 bytes. */
	InvalidChallenge: 'ERR_PROOF_INVALID_CHALLENGE',
	/** A canonical universe URL in a meta reveal does not parse as Go's url.ParseRequestURI. */
	InvalidCanonicalUniverseUrl: 'ERR_PROOF_INVALID_CANONICAL_UNIVERSE_URL',
	/** Proof creation was given an anchor output that does not match the transaction. */
	InvalidAnchorOutput: 'ERR_PROOF_INVALID_ANCHOR_OUTPUT',
	/** Proof creation found no asset to prove in the anchor output's commitment. */
	AssetNotCommitted: 'ERR_PROOF_ASSET_NOT_COMMITTED',
	/** An output without assets has a sibling a tapscript proof cannot describe. */
	UnsupportedTapscriptSibling: 'ERR_PROOF_UNSUPPORTED_TAPSCRIPT_SIBLING',
	/** A V1 transfer proof needs an STXO leaf the root's output does not commit to. */
	StxoLeafNotCommitted: 'ERR_PROOF_STXO_LEAF_NOT_COMMITTED',
	/** The root's output commits to another leaf at an STXO leaf's key. */
	StxoLeafMismatch: 'ERR_PROOF_STXO_LEAF_MISMATCH',
	/** The root's output commits to spender leaves for only some inputs, or for another asset. */
	SpenderLeafMismatch: 'ERR_PROOF_SPENDER_LEAF_MISMATCH'
} as const;

export type ProofErrorCode =
	(typeof ProofErrorCode)[keyof typeof ProofErrorCode];
