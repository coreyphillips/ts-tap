import type { OutPoint } from '../asset/types';
import type { AnchorBlock } from '../proof/create';
import { txid, type MsgTx } from '../proof/tx';
import type { ChainBridge } from './interface';
import { buriedBlock } from './reorg';

/** How often a flow waiting on an anchor transaction looks for a conflicting spend. */
export const DEFAULT_CONFLICT_CHECK_INTERVAL = 60_000;

/** How a wait on every broadcast version of one anchor transaction ended. */
export type VersionsOutcome =
	| { kind: 'confirmed'; txid: string; block: AnchorBlock }
	| { kind: 'conflict'; txid: string }
	| { kind: 'woken' };

/** A txid as block explorers show it, the reverse of its hash byte order. */
export const displayTxid = (internalHex: string): string =>
	Buffer.from(internalHex, 'hex').reverse().toString('hex');

/** The key findConflict looks a spent output's script up by. */
export const outPointKey = (op: OutPoint): string =>
	`${op.hash.toString('hex')}:${op.index}`;

const samePoint = (a: OutPoint, b: OutPoint): boolean =>
	a.index === b.index && a.hash.equals(b.hash);

const sharedInputs = (versions: readonly MsgTx[]): OutPoint[] =>
	versions.length === 0
		? []
		: versions[0].txIn
				.map((i) => i.prevOut)
				.filter((op) =>
					versions.every((v) => v.txIn.some((i) => samePoint(i.prevOut, op)))
				);

/**
 * Whether any confirmed transaction, one of `versions` or not, spent an
 * input every version spends. Then a rejected broadcast is explained, and
 * watchVersions settles it. Always false for a chain without confirmedSpend.
 */
export const sharedInputSpent = async (
	chain: ChainBridge,
	versions: readonly MsgTx[],
	scripts: ReadonlyMap<string, Buffer> = new Map()
): Promise<boolean> => {
	if (!chain.confirmedSpend) return false;
	for (const op of sharedInputs(versions))
		if (await chain.confirmedSpend(op, scripts.get(outPointKey(op))))
			return true;
	return false;
};

/**
 * The txid (hash byte order, hex) of a transaction that is none of
 * `versions` and is `depth` deep, once every version has an input spent by
 * such a transaction. The inputs need not be shared: versions funded by
 * different fee inputs can each lose one to the same or different spends.
 * No version can confirm then. Always undefined for a chain without
 * confirmedSpend.
 */
export const findConflict = async (
	chain: ChainBridge,
	versions: readonly MsgTx[],
	depth: number,
	scripts: ReadonlyMap<string, Buffer> = new Map()
): Promise<string | undefined> => {
	if (!chain.confirmedSpend || versions.length === 0) return undefined;
	const ours = new Set(versions.map((v) => txid(v).toString('hex')));
	const spends = new Map<
		string,
		Promise<{ txid: Buffer; height: number } | undefined>
	>();
	let tip: number | undefined;
	let found: string | undefined;
	for (const v of versions) {
		let dead: string | undefined;
		for (const { prevOut: op } of v.txIn) {
			const key = outPointKey(op);
			if (!spends.has(key))
				spends.set(key, chain.confirmedSpend(op, scripts.get(key)));
			const spend = await spends.get(key);
			if (!spend) continue;
			const id = spend.txid.toString('hex');
			// One of ours confirmed: its own wait reports it.
			if (ours.has(id)) return undefined;
			tip ??= await chain.currentHeight();
			if (tip - spend.height + 1 >= depth) {
				dead = id;
				break;
			}
		}
		if (!dead) return undefined;
		found ??= dead;
	}
	return found;
};

/**
 * Waits until one of `versions` is buried `depth` deep, findConflict finds
 * a conflicting spend, `stale` reports that the stored record moved on, or
 * `woken` resolves. Conflicts and staleness are checked at the start and
 * then every `interval` ms. A version whose wait rejects is waited on again
 * after `interval` ms, and the wait rejects only once every version's wait
 * has rejected at least once and findConflict finds nothing. Waits that lose
 * the race are left to settle on their own: a chain bridge cannot cancel them.
 */
export const watchVersions = (
	chain: ChainBridge,
	versions: readonly MsgTx[],
	depth: number,
	opts: {
		interval: number;
		woken: Promise<void>;
		scripts?: ReadonlyMap<string, Buffer>;
		/** Whether the stored record differs from `versions`, as after a bump by another coordinator. */
		stale?: () => Promise<boolean>;
	}
): Promise<VersionsOutcome> =>
	new Promise((resolve, reject) => {
		let done = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const retries = new Set<ReturnType<typeof setTimeout>>();
		const failed = new Set<MsgTx>();
		const finish = (fn: () => void): void => {
			if (done) return;
			done = true;
			if (timer) clearTimeout(timer);
			for (const r of retries) clearTimeout(r);
			fn();
		};
		const wait = (tx: MsgTx): void =>
			void buriedBlock(chain, tx, depth).then(
				(block) =>
					finish(() =>
						resolve({
							kind: 'confirmed',
							txid: txid(tx).toString('hex'),
							block
						})
					),
				(error: unknown) => {
					if (done) return;
					failed.add(tx);
					if (failed.size < versions.length) {
						// The failure may be transient, and once this version
						// confirms no other one can, so findConflict would not
						// report it either.
						const r = setTimeout(() => {
							retries.delete(r);
							if (!done) wait(tx);
						}, opts.interval);
						retries.add(r);
						return;
					}
					// A bridge may reject at once for a transaction a confirmed
					// conflict replaced, before the first conflict check answers.
					void findConflict(chain, versions, depth, opts.scripts).then(
						(conflict) =>
							finish(() =>
								conflict
									? resolve({ kind: 'conflict', txid: conflict })
									: reject(error)
							),
						() => finish(() => reject(error))
					);
				}
			);
		for (const tx of versions) wait(tx);
		void opts.woken.then(() => finish(() => resolve({ kind: 'woken' })));
		if (!chain.confirmedSpend && !opts.stale) return;
		const check = async (): Promise<void> => {
			if (done) return;
			try {
				const conflict = await findConflict(
					chain,
					versions,
					depth,
					opts.scripts
				);
				if (conflict)
					return finish(() => resolve({ kind: 'conflict', txid: conflict }));
			} catch {
				// A failed lookup is tried again at the next interval.
			}
			if (await opts.stale?.().catch(() => false))
				return finish(() => resolve({ kind: 'woken' }));
			if (!done) timer = setTimeout(() => void check(), opts.interval);
		};
		void check();
	});

/** Wakes the waits of one flow ID in this process, as after a fee bump. */
export class Wakers {
	private readonly waiting = new Map<string, Set<() => void>>();
	sleep(id: string): { woken: Promise<void>; dispose(): void } {
		let wake!: () => void;
		const woken = new Promise<void>((r) => (wake = r));
		const set = this.waiting.get(id) ?? new Set<() => void>();
		set.add(wake);
		this.waiting.set(id, set);
		return {
			woken,
			dispose: (): void => {
				set.delete(wake);
				if (set.size === 0 && this.waiting.get(id) === set)
					this.waiting.delete(id);
			}
		};
	}
	wake(id: string): void {
		for (const w of this.waiting.get(id) ?? []) w();
	}
}
