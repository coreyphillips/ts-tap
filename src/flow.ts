import { TapError } from './errors';

export const FlowErrorCode = {
	/**
	 * The caller's AbortSignal stopped a wait. Stored flow state is left as
	 * the last completed stage wrote it, so resume() carries on from there.
	 */
	Aborted: 'ERR_ABORTED'
} as const;

/** The part of the standard AbortSignal the flows use. */
export interface MinimalAbortSignal {
	readonly aborted: boolean;
	addEventListener(
		type: 'abort',
		listener: () => void,
		options?: { once?: boolean }
	): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

/**
 * The standard AbortSignal wherever the host's type definitions declare one,
 * as Node, DOM and React Native types do. A signal handed on to the host's
 * own fetch must have that exact type, which a structural subset does not.
 */
export type AbortSignalLike = typeof globalThis extends {
	AbortSignal: { prototype: infer S };
}
	? S
	: MinimalAbortSignal;

/** Receives what the flows and couriers want a host to see. `console` satisfies it. */
export interface Logger {
	debug(message: string, detail?: unknown): void;
	info(message: string, detail?: unknown): void;
	warn(message: string, detail?: unknown): void;
	error(message: string, detail?: unknown): void;
}

const noop = (): void => undefined;
export const silentLogger: Logger = {
	debug: noop,
	info: noop,
	warn: noop,
	error: noop
};

export const abortError = (): TapError =>
	new TapError(FlowErrorCode.Aborted, 'aborted by the caller');

export const isAbortError = (error: unknown): boolean =>
	error instanceof TapError && error.code === FlowErrorCode.Aborted;

export const throwIfAborted = (signal?: AbortSignalLike): void => {
	if (signal?.aborted) throw abortError();
};

/**
 * Settles as `operation` does, or rejects with ERR_ABORTED as soon as
 * `signal` aborts. The operation keeps running unless it watches the signal
 * itself, so a wait on a host bridge that ignores it still returns promptly.
 */
export const abortable = <T>(
	operation: Promise<T>,
	signal?: AbortSignalLike
): Promise<T> => {
	if (!signal) return operation;
	if (signal.aborted) {
		operation.catch(noop);
		return Promise.reject(abortError());
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(abortError());
		signal.addEventListener('abort', onAbort, { once: true });
		operation.then(
			(value) => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', onAbort);
				// A transport that honours the signal rejects with its own error.
				reject(signal.aborted ? abortError() : error);
			}
		);
	});
};

/** Resolves after `ms`, or rejects with ERR_ABORTED once `signal` aborts. */
export const sleep = (ms: number, signal?: AbortSignalLike): Promise<void> => {
	if (signal?.aborted) return Promise.reject(abortError());
	return new Promise<void>((resolve, reject) => {
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(abortError());
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
};

/**
 * Calls `listener` without letting it break the flow that emitted. A
 * listener that throws is reported to `logger` instead.
 */
export const emitter =
	<E>(listener: ((event: E) => void) | undefined, logger: Logger) =>
	(event: E): void => {
		if (!listener) return;
		try {
			listener(event);
		} catch (error) {
			logger.error('event listener threw', error);
		}
	};
