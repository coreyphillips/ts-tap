import type { CoreErrorCodes } from './error-codes';

/**
 * The codes of every table, keyed by table. An adapter package adds its own
 * table by augmenting this interface from `declare module 'ts-tap'`, which
 * puts its codes in {@link TapErrorCode}.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface TapErrorCodes extends CoreErrorCodes {}

/** Every code a {@link TapError} can carry. See docs/error-codes.md. */
export type TapErrorCode = TapErrorCodes[keyof TapErrorCodes];

export interface TapErrorOptions {
	/** The error that led to this one. */
	cause?: unknown;
	/**
	 * What a caller needs beside the code to say what happened: the amounts
	 * or the reason behind a refusal. Which members a code carries is said
	 * where the code is.
	 */
	details?: Readonly<Record<string, unknown>>;
}

/**
 * Error thrown by every codec and data structure in this library.
 *
 * Callers branch on `code`, never on `message`: the message is for humans and
 * may change, the code is part of the public API.
 */
export class TapError extends Error {
	readonly code: TapErrorCode;
	declare readonly cause?: unknown;
	/** See {@link TapErrorOptions.details}. Absent when the error has none. */
	declare readonly details?: Readonly<Record<string, unknown>>;

	constructor(code: TapErrorCode, message?: string, options?: TapErrorOptions) {
		super(message ? `${code}: ${message}` : code, options);
		this.name = 'TapError';
		this.code = code;
		if (options?.details !== undefined) this.details = options.details;
	}
}

export const isTapError = (e: unknown, code?: TapErrorCode): e is TapError =>
	e instanceof TapError && (code === undefined || e.code === code);

/** Codes a host wallet throws as a TapError so the mint and send flows can act on them. */
export const WalletErrorCode = {
	/**
	 * Thrown by signGenesis or signTransfer when the funded PSBT can never be
	 * signed, such as when a fee input was spent or its reservation was lost.
	 * The flow discards the PSBT and funds again. Throw anything else for a
	 * failure that may pass, such as a signer that is offline.
	 */
	FundingLost: 'ERR_WALLET_FUNDING_LOST',
	/**
	 * The funded transaction would pay more than the `maxFee` the caller set
	 * on the mint, send, burn or consolidation, or the wallet did not report
	 * its fee so the ceiling could not be checked. Thrown by fundGenesis or
	 * fundTransfer, and by the flow itself, before anything is signed. The
	 * fee inputs are released, and the batch or parcel stays where it was
	 * until it is cancelled.
	 */
	FeeAboveLimit: 'ERR_WALLET_FEE_ABOVE_LIMIT'
} as const;
