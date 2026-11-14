import { TapError, type TapErrorCode } from '../errors';
import { TapscriptErrorCode } from '../tapscript/errors';

/** Go's vm.ErrorKind list, plus the tapscript errors the VM re-exports. */
export const VmErrorCode = {
	/** A split asset's root has no split commitment root. */
	NoSplitCommitment: 'ERR_VM_NO_SPLIT_COMMITMENT',
	/** Asset IDs or group keys differ across the transition. */
	IdMismatch: 'ERR_VM_ID_MISMATCH',
	/** Asset types differ across the transition. */
	TypeMismatch: 'ERR_VM_TYPE_MISMATCH',
	/** A witness's prev ID names a script key other than the input's. */
	ScriptKeyMismatch: 'ERR_VM_SCRIPT_KEY_MISMATCH',
	/** Input and output amounts do not balance. */
	AmountMismatch: 'ERR_VM_AMOUNT_MISMATCH',
	/**
	 * A witness that must sign its output, such as a challenge witness,
	 * verifies no signature or one with SIGHASH_NONE. Seen as `innerCode`.
	 */
	InvalidSigHashFlag: 'ERR_VM_INVALID_SIG_HASH_FLAG',
	/** A genesis asset spends inputs, has splits, or has a group key without a witness. */
	InvalidGenesisStateTransition: 'ERR_VM_INVALID_GENESIS_STATE_TRANSITION',
	/** An input witness failed; `innerCode` names the script failure, if any. */
	InvalidTransferWitness: 'ERR_VM_INVALID_TRANSFER_WITNESS',
	/** A split asset's type differs from the root's. */
	InvalidSplitAssetType: 'ERR_VM_INVALID_SPLIT_ASSET_TYPE',
	/** A split asset does not carry a split commitment witness. */
	InvalidSplitCommitmentWitness: 'ERR_VM_INVALID_SPLIT_COMMITMENT_WITNESS',
	/** A split asset's proof does not lead to the root's split commitment root. */
	InvalidSplitCommitmentProof: 'ERR_VM_INVALID_SPLIT_COMMITMENT_PROOF',
	/** A zero-value root or split asset does not use the NUMS key. */
	InvalidRootAsset: 'ERR_VM_INVALID_ROOT_ASSET',
	/** The asset's absolute or relative lock time has not passed. */
	UnfinalizedAsset: 'ERR_VM_UNFINALIZED_ASSET',
	/** Time lock validation needs a chain lookup and none was given. */
	NoChainLookup: 'ERR_VM_NO_CHAIN_LOOKUP',
	/** The chain lookup returned no confirmation height for a relative lock. */
	UnknownInputHeight: 'ERR_VM_UNKNOWN_INPUT_HEIGHT',
	NoInputs: TapscriptErrorCode.NoInputs,
	InputMismatch: TapscriptErrorCode.InputMismatch,
	InvalidScriptVersion: TapscriptErrorCode.InvalidScriptVersion
} as const;

export type VmErrorCode = (typeof VmErrorCode)[keyof typeof VmErrorCode];

/**
 * A VM failure. When a witness fails in the script engine, `code` is
 * {@link VmErrorCode.InvalidTransferWitness} and `innerCode` is the script
 * engine's code.
 */
export class VmError extends TapError {
	readonly innerCode?: TapErrorCode;

	constructor(code: TapErrorCode, message?: string, innerCode?: TapErrorCode) {
		super(code, message);
		this.name = 'VmError';
		this.innerCode = innerCode;
	}
}
