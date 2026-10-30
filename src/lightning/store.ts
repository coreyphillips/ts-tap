import { TapError } from '../errors';
import { LightningErrorCode } from './errors';

export interface LightningStoreTransaction {
	get(key: string): string | undefined;
	put(key: string, value: string): void;
	remove(key: string): void;
	keys(prefix: string): string[];
}

/**
 * Native channel bookkeeping uses synchronous transactions, matching Beignet's
 * persist-before-send boundary. The backend must commit before returning and
 * roll back every write if the callback throws. Callbacks must not return a
 * Promise or perform network I/O.
 */
export interface LightningStore {
	transaction<T>(operation: (tx: LightningStoreTransaction) => T): T;
}

/** Transactional reference store. Applications provide durable storage. */
export class MemoryLightningStore implements LightningStore {
	private values = new Map<string, string>();
	private active = false;

	transaction<T>(operation: (tx: LightningStoreTransaction) => T): T {
		if (this.active)
			throw new TapError(
				LightningErrorCode.Storage,
				'nested transactions are not supported'
			);
		const staged = new Map(this.values);
		this.active = true;
		let usable = true;
		const check = (): void => {
			if (!usable)
				throw new TapError(LightningErrorCode.Storage, 'transaction has ended');
		};
		try {
			const result = operation({
				get: (key) => {
					check();
					return staged.get(key);
				},
				put: (key, value) => {
					check();
					staged.set(key, value);
				},
				remove: (key) => {
					check();
					staged.delete(key);
				},
				keys: (prefix) => {
					check();
					return [...staged.keys()]
						.filter((key) => key.startsWith(prefix))
						.sort();
				}
			});
			if (result && typeof (result as { then?: unknown }).then === 'function')
				throw new TapError(
					LightningErrorCode.Storage,
					'transaction callback must be synchronous'
				);
			this.values = staged;
			return result;
		} finally {
			usable = false;
			this.active = false;
		}
	}
}
