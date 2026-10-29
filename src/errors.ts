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
