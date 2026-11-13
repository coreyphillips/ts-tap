/**
 * Error thrown by every codec and data structure in this library.
 *
 * Callers branch on `code`, never on `message`: the message is for humans and
 * may change, the code is part of the public API.
 */
export class TapError extends Error {
	readonly code: string;

	constructor(code: string, message?: string) {
		super(message ? `${code}: ${message}` : code);
		this.name = 'TapError';
		this.code = code;
	}
}

export const isTapError = (e: unknown, code?: string): e is TapError =>
	e instanceof TapError && (code === undefined || e.code === code);

/** Codes a host wallet throws as a TapError so the mint and send flows can act on them. */
export const WalletErrorCode = {
	/**
	 * Thrown by signGenesis or signTransfer when the funded PSBT can never be
	 * signed, such as when a fee input was spent or its reservation was lost.
	 * The flow discards the PSBT and funds again. Throw anything else for a
	 * failure that may pass, such as a signer that is offline.
	 */
	FundingLost: 'ERR_WALLET_FUNDING_LOST'
} as const;
