import { lightning, TapError } from 'ts-tap';

/**
 * The rows a Beignet extension is given in the node's database: the shape of
 * the engine's `IExtensionStorage`. Every call is synchronous, a throw inside
 * `transaction` undoes the writes made in it, and a transaction opened while
 * another is open throws before its callback runs.
 */
export interface LightningStoreBackend {
	get(key: string): string | null;
	set(key: string, value: string): void;
	delete(key: string): void;
	/** Rows whose key starts with `prefix`, in key order. */
	list(prefix: string): Array<{ key: string; value: string }>;
	transaction<T>(fn: () => T): T;
}

/** The engine refuses a longer key, a NUL and U+FFFF. */
const MAX_BACKEND_KEY = 512;

const storageError = (message: string, cause?: unknown): TapError =>
	new TapError(
		lightning.LightningErrorCode.Storage,
		message,
		cause === undefined ? undefined : { cause }
	);

/**
 * The library's Lightning store over an extension's rows, with every key
 * under `prefix`. Quotes, invoices, funding flows and recovery records then
 * live in the node's own database: written in the same file as the channel
 * state they describe, and carried by its backups.
 *
 * A transaction runs inside one transaction of the backend, so it commits or
 * rolls back as a whole. It is synchronous and does not nest: the library
 * never opens one inside another, and one opened from inside any other use
 * of the backend's transaction is refused by the backend itself.
 */
export const lightningStore = (
	backend: LightningStoreBackend,
	prefix = 'ln/'
): lightning.LightningStore => {
	if (
		typeof prefix !== 'string' ||
		!/^[a-z0-9][a-z0-9._/-]{0,62}\/$/.test(prefix)
	)
		throw storageError(
			'the store prefix must be lowercase segments ending in "/"'
		);
	const maxKey = MAX_BACKEND_KEY - prefix.length;
	const row = (key: string): string => {
		if (
			typeof key !== 'string' ||
			key === '' ||
			key.length > maxKey ||
			key.includes('\u0000') ||
			key.includes('￿')
		)
			throw storageError('invalid store key');
		return prefix + key;
	};
	/** A failure of the backend, told apart from one thrown by the callback. */
	const call = <T>(what: string, fn: () => T): T => {
		try {
			return fn();
		} catch (error) {
			throw storageError(`the node's storage refused a ${what}`, error);
		}
	};
	let active = false;
	return {
		transaction<T>(
			operation: (tx: lightning.LightningStoreTransaction) => T
		): T {
			if (active) throw storageError('nested transactions are not supported');
			active = true;
			let usable = true;
			let entered = false;
			const check = (): void => {
				if (!usable) throw storageError('transaction has ended');
			};
			const tx: lightning.LightningStoreTransaction = {
				get: (key) => {
					check();
					const name = row(key);
					return call('read', () => backend.get(name)) ?? undefined;
				},
				put: (key, value) => {
					check();
					const name = row(key);
					if (typeof value !== 'string')
						throw storageError('a stored value must be a string');
					call('write', () => backend.set(name, value));
				},
				remove: (key) => {
					check();
					const name = row(key);
					call('delete', () => backend.delete(name));
				},
				keys: (start) => {
					check();
					if (typeof start !== 'string' || start.length > maxKey)
						throw storageError('invalid store key prefix');
					return call('scan', () => backend.list(prefix + start))
						.map((entry) => entry.key.slice(prefix.length))
						.sort();
				}
			};
			try {
				return backend.transaction(() => {
					entered = true;
					const result = operation(tx);
					// Thrown inside the backend's transaction, so the writes of a
					// callback that went on asynchronously are rolled back.
					if (
						result &&
						typeof (result as { then?: unknown }).then === 'function'
					)
						throw storageError('transaction callback must be synchronous');
					return result;
				});
			} catch (error) {
				// The backend refuses a transaction opened inside another of its
				// own, and any use of a database that is being replaced.
				if (!entered)
					throw storageError(
						"the node's storage refused the transaction",
						error
					);
				throw error;
			} finally {
				usable = false;
				active = false;
			}
		}
	};
};
