/**
 * The counter behind a KeyRing's deriveNextKey, kept separately for each
 * wallet and network. Parcel, batch and address keys come from it, so it
 * travels with the flow stores: a counter that starts again at zero over
 * old stores hands out keys that are already in use.
 */
export interface KeyIndexStore {
	/**
	 * The next unused index in `family`. Atomic, so concurrent calls get
	 * distinct indexes, and durable before it returns, so an index is never
	 * handed out again after a restart.
	 */
	reserveNext(family: number): Promise<number>;
}

/** Forgets every index on restart. For tests and throwaway wallets only. */
export class MemoryKeyIndexStore implements KeyIndexStore {
	private readonly next = new Map<number, number>();
	async reserveNext(family: number): Promise<number> {
		const index = this.next.get(family) ?? 0;
		this.next.set(family, index + 1);
		return index;
	}
}
