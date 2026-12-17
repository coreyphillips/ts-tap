import type { asset, lightning } from 'ts-tap';
import type { Side } from './lightning-dual-funding-data';
import {
	conversionAttemptKey,
	conversionNamespace,
	conversionReleaseKey,
	conversionReservation,
	readConversionAttempt,
	type ConversionAttemptRecord
} from './lightning-dual-conversion-store';
import type { IAssetConversionContext } from './lightning-engine';
import type { AssetLightningWallet } from './lightning-service';

/**
 * The margin a host declares when its policy names none, in sat/kw: 1
 * sat/vB, the unit fee estimates are quoted in. The engine's floor is
 * `max(253, estimate - margin)` at each side, so two nodes whose estimates
 * are one sat/vB apart still agree, while a feerate further below this
 * side's own view is refused.
 */
export const DEFAULT_CONVERSION_MARGIN_PER_KW = 250;

/**
 * The engine's context names a plain candidate `to-plain`; its later
 * contexts and the core's request say `to-bitcoin`. Records and the
 * request take this one spelling.
 */
export const conversionDirection = (
	direction: string
): lightning.ConversionDirection => {
	if (direction === 'to-plain' || direction === 'to-bitcoin')
		return 'to-bitcoin';
	if (direction === 'to-asset') return 'to-asset';
	throw Error('Unknown asset conversion direction');
};

/**
 * This attempt's splice role of the side the terms name by its opening
 * role. The engine orders the roles by `initiator === opener`, so the
 * opener initiates exactly when this side's two roles agree.
 */
export const spliceRole = (
	ctx: Pick<IAssetConversionContext, 'isOpener' | 'isInitiator'>,
	role: 'opener' | 'acceptor'
): Side =>
	(role === 'opener') === (ctx.isOpener === ctx.isInitiator)
		? 'initiator'
		: 'acceptor';

/**
 * The parent as the core's `OutPoint`: the context's txid is in display
 * order, `hash` in wire order.
 */
export const parentOutPoint = (
	ctx: Pick<IAssetConversionContext, 'parent'>
): asset.OutPoint => ({
	hash: Buffer.from(ctx.parent.txid, 'hex').reverse(),
	index: ctx.parent.outputIndex
});

/** What an abandon keeps of its reason, which may be a peer's text. */
const MAX_REASON = 256;
const RELEASES = conversionNamespace + 'release/';

const validContext = (ctx: IAssetConversionContext): boolean => {
	try {
		conversionDirection(ctx.direction);
	} catch {
		return false;
	}
	return (
		typeof ctx.channelId === 'string' &&
		/^[0-9a-f]{64}$/.test(ctx.channelId) &&
		Buffer.isBuffer(ctx.attempt) &&
		ctx.attempt.length === 32 &&
		typeof ctx.peer === 'string' &&
		/^[0-9a-f]{66}$/.test(ctx.peer)
	);
};

/**
 * The conversion surface of the wallet host (#2151). It answers from its
 * store before a start too: after a restart the engine tells an attempt's
 * end from its constructor, before any wallet is attached. Later members
 * join this class in the PR that implements and tests each.
 */
export class DualConversionHost {
	private wallet: AssetLightningWallet | undefined;
	/** The attach the running pass belongs to: a detach ends it. */
	private session: object | undefined;

	constructor(
		private readonly store: lightning.LightningStore,
		readonly policy: { readonly feerateMarginPerKw: number },
		private readonly onError?: (error: unknown) => void
	) {}

	/**
	 * Records the attempt as abandoned, deletes its parts and owes its
	 * releases, all in the call before its first await: the engine's tell
	 * then lands on disk while the wallet lock is held, and before any
	 * start. Only the releases wait for the lock.
	 */
	async abandonConversion(
		ctx: IAssetConversionContext,
		reason: string
	): Promise<void> {
		if (!validContext(ctx)) throw Error('Invalid asset conversion context');
		const attempt = ctx.attempt.toString('hex');
		const owed = this.store.transaction((tx) => {
			const record = readConversionAttempt(tx, attempt);
			if (
				record &&
				(record.channelId !== ctx.channelId || record.peer !== ctx.peer)
			)
				throw Error('Cannot abandon another conversion attempt');
			// A repeat keeps the first reason, and any release still owed.
			if (record?.state !== 'abandoned') {
				const abandoned: ConversionAttemptRecord = {
					...(record ?? {
						version: 1,
						attempt,
						channelId: ctx.channelId,
						peer: ctx.peer,
						isInitiator: ctx.isInitiator,
						isOpener: ctx.isOpener,
						direction: conversionDirection(ctx.direction),
						parent: ctx.parent
					}),
					state: 'abandoned',
					reason: String(reason).slice(0, MAX_REASON)
				};
				// The record stays for good: a part a pending member call
				// would write after this reads it and is refused.
				tx.put(conversionAttemptKey(attempt), JSON.stringify(abandoned));
				// The candidate was dropped and can never confirm, so nothing
				// the attempt retained is needed again.
				for (const key of tx.keys(conversionAttemptKey(attempt) + '/'))
					tx.remove(key);
				tx.put(conversionReleaseKey(attempt), JSON.stringify({ version: 1 }));
			}
			return tx.get(conversionReleaseKey(attempt)) !== undefined;
		});
		const wallet = this.wallet;
		if (owed && wallet) await this.release(wallet, attempt);
	}

	/**
	 * Takes the wallet of a start and makes the releases earlier abandons
	 * owe, one marker at a time. Resolves when that pass ends, and never
	 * rejects: a failure goes to `onError` and its marker waits for the next
	 * attach or abandon. It runs at every start, and a node stays bound
	 * across a service's close and the next start, so a step that must run
	 * only at the first attach after a bind of a node (#2151 T2) keys on a
	 * flag the host sets in `bind`, and goes before the markers.
	 */
	attach(
		wallet: AssetLightningWallet,
		onError?: (error: unknown) => void
	): Promise<void> {
		const session = {};
		this.session = session;
		this.wallet = wallet;
		const report = (error: unknown): void => (onError ?? this.onError)?.(error);
		return (async (): Promise<void> => {
			try {
				const owed = this.store.transaction((tx) =>
					tx.keys(RELEASES).map((key) => key.slice(RELEASES.length))
				);
				for (const attempt of owed) {
					// A detach lets the marker in hand finish and takes no new one.
					if (this.session !== session) return;
					try {
						await this.release(wallet, attempt);
					} catch (error) {
						report(error);
					}
				}
			} catch (error) {
				report(error);
			}
		})();
	}

	/** The service closed: an abandon is answered from the store alone again. */
	detach(): void {
		this.session = undefined;
		this.wallet = undefined;
	}

	/**
	 * Both releases, then the marker, under the wallet lock: the lock a
	 * member that reserves under the tag takes before it reads the
	 * tombstone, so a reservation comes wholly before these or not at all.
	 */
	private release(
		wallet: AssetLightningWallet,
		attempt: string
	): Promise<void> {
		const tag = conversionReservation(attempt);
		return wallet.lock('wallet', async () => {
			// Another call may have made these releases while this one waited.
			if (
				this.store.transaction(
					(tx) => tx.get(conversionReleaseKey(attempt)) === undefined
				)
			)
				return;
			await wallet.anchor.releaseFunding?.(tag);
			await wallet.stores.assets.releaseAssets?.(tag);
			this.store.transaction((tx) => tx.remove(conversionReleaseKey(attempt)));
		});
	}
}
