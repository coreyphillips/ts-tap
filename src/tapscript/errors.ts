export const TapscriptErrorCode = {
	/** The asset spends no inputs, or names an input that was not given. */
	NoInputs: 'ERR_TAPSCRIPT_NO_INPUTS',
	/** The asset's witnesses and the given inputs are not the same set. */
	InputMismatch: 'ERR_TAPSCRIPT_INPUT_MISMATCH',
	/** An input asset has a script version other than V0. */
	InvalidScriptVersion: 'ERR_TAPSCRIPT_INVALID_SCRIPT_VERSION'
} as const;

export type TapscriptErrorCode =
	(typeof TapscriptErrorCode)[keyof typeof TapscriptErrorCode];
