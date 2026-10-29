/**
 * Script interpreter failures. Each code mirrors a btcd txscript ErrorCode,
 * named in the comment, so a failure here can be matched to what tapd would
 * report for the same witness.
 */
export const ScriptErrorCode = {
	/** ErrInvalidIndex: the input index is outside the transaction. */
	InvalidIndex: 'ERR_SCRIPT_INVALID_INDEX',
	/** The previous output count does not match the input count. */
	PrevOutMismatch: 'ERR_SCRIPT_PREV_OUT_MISMATCH',
	/** The previous output script is not a v1 witness program of 32 bytes. */
	NotTaproot: 'ERR_SCRIPT_NOT_TAPROOT',
	/** ErrWitnessMalleated: a native witness spend has a signature script. */
	WitnessMalleated: 'ERR_SCRIPT_WITNESS_MALLEATED',
	/** ErrWitnessProgramEmpty: the witness has no items. */
	WitnessProgramEmpty: 'ERR_SCRIPT_WITNESS_PROGRAM_EMPTY',
	/** ErrInvalidTaprootSigLen: a signature is neither 64 nor 65 bytes. */
	InvalidTaprootSigLen: 'ERR_SCRIPT_INVALID_TAPROOT_SIG_LEN',
	/** ErrInvalidSigHashType: the sighash type is not a BIP 341 one. */
	InvalidSigHashType: 'ERR_SCRIPT_INVALID_SIGHASH_TYPE',
	/** SIGHASH_SINGLE signs an input that has no output at its index. */
	InvalidSigHashSingleIndex: 'ERR_SCRIPT_INVALID_SIGHASH_SINGLE_INDEX',
	/** ErrTaprootSigInvalid: a key path signature does not verify. */
	TaprootSigInvalid: 'ERR_SCRIPT_TAPROOT_SIG_INVALID',
	/** ErrControlBlockTooSmall. */
	ControlBlockTooSmall: 'ERR_SCRIPT_CONTROL_BLOCK_TOO_SMALL',
	/** ErrControlBlockTooLarge. */
	ControlBlockTooLarge: 'ERR_SCRIPT_CONTROL_BLOCK_TOO_LARGE',
	/** ErrControlBlockInvalidLength. */
	ControlBlockInvalidLength: 'ERR_SCRIPT_CONTROL_BLOCK_INVALID_LENGTH',
	/** The control block's internal key is not a valid x-only point. */
	InvalidInternalKey: 'ERR_SCRIPT_INVALID_INTERNAL_KEY',
	/** ErrTaprootMerkleProofInvalid: the leaf does not commit to the output key. */
	TaprootMerkleProofInvalid: 'ERR_SCRIPT_TAPROOT_MERKLE_PROOF_INVALID',
	/** ErrTaprootOutputKeyParityMismatch. */
	TaprootOutputKeyParityMismatch:
		'ERR_SCRIPT_TAPROOT_OUTPUT_KEY_PARITY_MISMATCH',
	/** ErrDiscourageUpgradeableTaprootVersion: leaf version is not 0xc0. */
	DiscourageUpgradeableTaprootVersion:
		'ERR_SCRIPT_DISCOURAGE_UPGRADEABLE_TAPROOT_VERSION',
	/** ErrDiscourageOpSuccess: the leaf script holds an OP_SUCCESSx. */
	DiscourageOpSuccess: 'ERR_SCRIPT_DISCOURAGE_OP_SUCCESS',
	/** ErrDiscourageUpgradableNOPs: an OP_NOPx reserved for soft forks ran. */
	DiscourageUpgradableNops: 'ERR_SCRIPT_DISCOURAGE_UPGRADABLE_NOPS',
	/** ErrDiscourageUpgradeablePubKeyType: a key that is not 0 or 32 bytes. */
	DiscourageUpgradeablePubKeyType:
		'ERR_SCRIPT_DISCOURAGE_UPGRADEABLE_PUBKEY_TYPE',
	/** ErrTaprootPubkeyIsEmpty: a signature opcode got an empty key. */
	TaprootPubkeyIsEmpty: 'ERR_SCRIPT_TAPROOT_PUBKEY_IS_EMPTY',
	/** ErrTaprootMaxSigOps: the sigops budget went negative. */
	TaprootMaxSigOps: 'ERR_SCRIPT_TAPROOT_MAX_SIGOPS',
	/** ErrNullFail: "signature not empty on failed checksig". */
	NullFail: 'ERR_SCRIPT_NULL_FAIL',
	/** ErrTapscriptCheckMultisig: OP_CHECKMULTISIG(VERIFY) in tapscript. */
	TapscriptCheckMultisig: 'ERR_SCRIPT_TAPSCRIPT_CHECK_MULTISIG',
	/** ErrReservedOpcode: OP_VERIF, OP_VERNOTIF or an invalid opcode. */
	ReservedOpcode: 'ERR_SCRIPT_RESERVED_OPCODE',
	/** ErrMalformedPush: a push runs past the end of the script. */
	MalformedPush: 'ERR_SCRIPT_MALFORMED_PUSH',
	/** ErrMinimalData: a push or number is not minimally encoded. */
	MinimalData: 'ERR_SCRIPT_MINIMAL_DATA',
	/** ErrMinimalIf: an OP_IF argument is not empty or 0x01. */
	MinimalIf: 'ERR_SCRIPT_MINIMAL_IF',
	/** ErrElementTooBig: a stack element is over 520 bytes. */
	ElementTooBig: 'ERR_SCRIPT_ELEMENT_TOO_BIG',
	/** ErrStackOverflow: more than 1000 stack elements. */
	StackOverflow: 'ERR_SCRIPT_STACK_OVERFLOW',
	/** ErrInvalidStackOperation: an opcode needs more stack items. */
	InvalidStackOperation: 'ERR_SCRIPT_INVALID_STACK_OPERATION',
	/** ErrNumberTooBig: a script number is longer than allowed. */
	NumberTooBig: 'ERR_SCRIPT_NUMBER_TOO_BIG',
	/** ErrUnbalancedConditional. */
	UnbalancedConditional: 'ERR_SCRIPT_UNBALANCED_CONDITIONAL',
	/** ErrEarlyReturn: OP_RETURN ran. */
	EarlyReturn: 'ERR_SCRIPT_EARLY_RETURN',
	/** ErrVerify: OP_VERIFY failed. */
	Verify: 'ERR_SCRIPT_VERIFY',
	/** ErrEqualVerify: "OP_EQUALVERIFY failed". */
	EqualVerify: 'ERR_SCRIPT_EQUAL_VERIFY',
	/** ErrNumEqualVerify: OP_NUMEQUALVERIFY failed. */
	NumEqualVerify: 'ERR_SCRIPT_NUM_EQUAL_VERIFY',
	/** ErrCheckSigVerify: OP_CHECKSIGVERIFY failed. */
	CheckSigVerify: 'ERR_SCRIPT_CHECK_SIG_VERIFY',
	/** ErrNegativeLockTime: a CLTV or CSV argument is negative. */
	NegativeLockTime: 'ERR_SCRIPT_NEGATIVE_LOCK_TIME',
	/** ErrUnsatisfiedLockTime: a CLTV or CSV condition does not hold. */
	UnsatisfiedLockTime: 'ERR_SCRIPT_UNSATISFIED_LOCK_TIME',
	/** ErrCleanStack: "stack must contain exactly one item (contains N)". */
	CleanStack: 'ERR_SCRIPT_CLEAN_STACK',
	/** ErrEmptyStack: nothing left on the stack at the end. */
	EmptyStack: 'ERR_SCRIPT_EMPTY_STACK',
	/** ErrEvalFalse: the script ended with a false value. */
	EvalFalse: 'ERR_SCRIPT_EVAL_FALSE'
} as const;
