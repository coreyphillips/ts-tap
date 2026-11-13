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
	/**
	 * The next unused index of every family reserved from so far. A backup
	 * cannot be exported without it.
	 */
	listNext?(): Promise<{ family: number; next: number }[]>;
	/**
	 * Raises the next unused index of `family` to `next` when it is lower,
	 * atomically and durably. Never lowers it. Without it, restoring a backup
	 * reserves indexes one at a time until the counter reaches `next`.
	 */
	advanceTo?(family: number, next: number): Promise<void>;
}

/** Forgets every index on restart. For tests and throwaway wallets only. */
export class MemoryKeyIndexStore implements KeyIndexStore {
	private readonly next = new Map<number, number>();
	async reserveNext(family: number): Promise<number> {
		const index = this.next.get(family) ?? 0;
		this.next.set(family, index + 1);
		return index;
	}
	async listNext(): Promise<{ family: number; next: number }[]> {
		return [...this.next].map(([family, next]) => ({ family, next }));
	}
	async advanceTo(family: number, next: number): Promise<void> {
		if ((this.next.get(family) ?? 0) < next) this.next.set(family, next);
	}
}
