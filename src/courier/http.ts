import { parseRequestUri } from '../encoding';
import { TapError } from '../errors';
import { CourierErrorCode } from './errors';
import type { CourierFetch, RetryOptions } from './interface';

export class CourierHttpError extends TapError {
	constructor(
		readonly status: number,
		message: string,
		/** The gRPC status in a grpc-gateway error body, when the server sent one. */
		readonly grpc?: { code: number; message: string }
	) {
		super(CourierErrorCode.Http, message);
	}
}

/** Retries failures that a later attempt can fix: transport errors and transient HTTP statuses. */
export const isRetryable = (error: unknown, notFound = false): boolean =>
	error instanceof CourierHttpError
		? [408, 429, 500, 502, 503, 504, ...(notFound ? [404] : [])].includes(
				error.status
		  )
		: !(error instanceof TapError);

export interface CourierHttpOptions {
	fetch: CourierFetch;
	/**
	 * tapd's REST endpoint for this courier, for example http://127.0.0.1:8089
	 * in a private regtest. The courier URI names tapd's gRPC listener, which
	 * does not serve REST, so the URI's own host and port are never used.
	 * Takes precedence over `resolveEndpoint`.
	 */
	endpoint?: string;
	/**
	 * Maps a courier URI to its REST endpoint. `host` is the URI's host and
	 * port, so `universerpc://u:10029` and `authmailbox+universerpc://u:10029`
	 * can share one entry. Return undefined for a courier the application does
	 * not know; construction then fails with `ERR_COURIER_ENDPOINT`.
	 */
	resolveEndpoint?: (uri: string, host: string) => string | undefined;
	headers?: Record<string, string>;
	retry?: RetryOptions;
}

export class CourierHttp {
	readonly endpoint: string;
	readonly headers: Record<string, string>;
	readonly authMailbox: boolean;
	constructor(
		readonly uri: string,
		private readonly options: CourierHttpOptions
	) {
		const parsed = parseRequestUri(uri);
		if (parsed?.scheme === 'hashmail')
			throw new TapError(
				CourierErrorCode.UnsupportedCourier,
				'hashmail delivery and receipt are not supported'
			);
		if (
			!parsed?.host ||
			!['universerpc', 'authmailbox+universerpc'].includes(parsed.scheme)
		)
			throw new TapError(
				CourierErrorCode.InvalidAddress,
				'expected a universe courier URI'
			);
		this.authMailbox = parsed.scheme === 'authmailbox+universerpc';
		const endpoint =
			options.endpoint ?? options.resolveEndpoint?.(uri, parsed.host);
		if (typeof endpoint !== 'string')
			throw new TapError(
				CourierErrorCode.EndpointRequired,
				`no REST endpoint configured for ${uri}`
			);
		this.endpoint = endpoint.replace(/\/$/, '');
		if (!/^https?:\/\/[^/?#]+(?:\/[^?#]*)?$/.test(this.endpoint))
			throw new TapError(
				CourierErrorCode.InvalidAddress,
				'expected an HTTP REST endpoint'
			);
		this.headers = { 'Content-Type': 'application/json', ...options.headers };
	}

	async request(
		path: string,
		body?: unknown
	): Promise<Record<string, unknown>> {
		const response = await this.options.fetch(`${this.endpoint}${path}`, {
			method: body === undefined ? 'GET' : 'POST',
			headers: this.headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) })
		});
		if (!response.ok) {
			let grpc: { code: number; message: string } | undefined;
			let detail = '';
			try {
				const error = (await response.json()) as Record<string, unknown>;
				if (error && typeof error === 'object') {
					const message =
						typeof error.message === 'string'
							? error.message.slice(0, 1000)
							: undefined;
					if (message !== undefined) detail = ': ' + message;
					if (Number.isSafeInteger(error.code))
						grpc = { code: error.code as number, message: message ?? '' };
				}
			} catch {
				/* The HTTP status still identifies a non-JSON error. */
			}
			throw new CourierHttpError(
				response.status,
				`courier returned HTTP ${response.status}${detail}`,
				grpc
			);
		}
		let result: unknown;
		try {
			result = await response.json();
		} catch (error) {
			// Malformed JSON is a permanent protocol error. A transport failure
			// while reading the response body can still use the normal backoff.
			if (error instanceof SyntaxError)
				throw new TapError(
					CourierErrorCode.InvalidResponse,
					'invalid JSON response'
				);
			throw error;
		}
		if (typeof result !== 'object' || result === null || Array.isArray(result))
			throw new TapError(
				CourierErrorCode.InvalidResponse,
				'expected JSON object'
			);
		return result as Record<string, unknown>;
	}

	async retry<T>(
		operation: () => Promise<T>,
		retryable: boolean | ((error: unknown) => boolean) = false
	): Promise<T> {
		const shouldRetry =
			typeof retryable === 'function'
				? retryable
				: (error: unknown): boolean => isRetryable(error, retryable);
		const opts = this.options.retry ?? {};
		const attempts = opts.attempts ?? 2000;
		let delay = opts.initialDelayMs ?? 30_000;
		const max = opts.maxDelayMs ?? 300_000;
		if (
			!Number.isSafeInteger(attempts) ||
			attempts < 1 ||
			!Number.isFinite(delay) ||
			delay < 0 ||
			!Number.isFinite(max) ||
			max < 0
		)
			throw new TapError(
				CourierErrorCode.InvalidAddress,
				'invalid retry options'
			);
		const sleep =
			opts.sleep ??
			((ms: number): Promise<void> =>
				new Promise((resolve) => setTimeout(resolve, ms)));
		for (let i = 0; ; i++) {
			try {
				return await operation();
			} catch (error) {
				if (!shouldRetry(error) || i + 1 >= attempts) throw error;
				await sleep(Math.min(delay, max));
				delay = Math.min(delay * 2, max);
			}
		}
	}
}

export const jsonObject = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new TapError(CourierErrorCode.InvalidResponse, 'expected object');
	return value as Record<string, unknown>;
};

/** tapd's pinned RESTJsonUnmarshalOpts uses hexadecimal bytes, not base64. */
export const rpcBytes = (value: unknown): Buffer => {
	if (typeof value !== 'string' || !/^(?:[A-Fa-f0-9]{2})*$/.test(value))
		throw new TapError(
			CourierErrorCode.InvalidResponse,
			'expected hexadecimal RPC bytes'
		);
	return Buffer.from(value, 'hex');
};
