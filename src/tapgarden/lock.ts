/**
 * Runs `fn` once every earlier call on the same `scope` has settled, and
 * holds `scope` until `fn` settles. Minter and Freighter pass every stage
 * that reads a record and writes it back through one, so two coordinators
 * given the same lock cannot both act on one batch or parcel.
 *
 * Scopes nest: a call holding one scope may take another, never its own.
 * Distinct scopes must not exclude each other, or the nesting deadlocks.
 * Minter scopes start with `mint:`, Freighter scopes are `wallet` and
 * `send:<parcel id>`.
 */
export type FlowLock = <T>(scope: string, fn: () => Promise<T>) => Promise<T>;

const registry = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * The lock a coordinator uses when its config names none: in-process, and
 * shared by every Minter and Freighter given this same `stores` object.
 * Two store objects over one database, or two processes, get separate locks.
 */
export const storesLock = (stores: object): FlowLock => {
	let tails = registry.get(stores);
	if (!tails) {
		tails = new Map();
		registry.set(stores, tails);
	}
	const locks = tails;
	return async <T>(scope: string, fn: () => Promise<T>): Promise<T> => {
		const run = (locks.get(scope) ?? Promise.resolve()).then(() => fn());
		const tail = run.catch(() => undefined);
		locks.set(scope, tail);
		try {
			return await run;
		} finally {
			if (locks.get(scope) === tail) locks.delete(scope);
		}
	};
};
