import { encoding } from 'ts-tap';
import type { lightning } from 'ts-tap';
import { native, type IAssetNode, type IPaymentInfo } from './lightning-engine';

/**
 * The wallet's own record of an asset payment: one row a payment hash, which
 * stands for the latest try at paying it.
 *
 * A row is written, with `handedOver`, in the write that precedes the engine
 * call, so a payment that left is never without one. From then on it only
 * ends on what the engine says of that very try: `complete` with the
 * preimage or with the engine's word that the HTLC of the try was fulfilled,
 * `failed` when the engine reports the try failed. Nothing else ends it:
 * not time, and not an engine that no longer knows the payment.
 */
export interface SentRow {
	assetAmount: string;
	/** The channel the try left on. */
	channelId: string;
	at: string;
	/** Absent in a row written before the status was kept: pending. */
	status?: 'pending' | 'complete' | 'failed';
	feeMsat?: string;
	failure?: string;
	/** Which try at this payment hash the row stands for: 1 for the first. */
	attempt?: number;
	/**
	 * Set by the write that precedes the engine call. A row without it was
	 * written before the handover was kept, and is read as handed over.
	 */
	handedOver?: true;
	/** The HTLC the try was to leave as, on `channelId`. */
	htlcId?: string;
	/** The engine answered the call of this try: its record is of this try. */
	accepted?: true;
	/**
	 * The engine has no record of the payment and the channel holds no HTLC
	 * of it, so nothing can say how the try ended. The row stays pending.
	 */
	engineHasNoRecord?: true;
	/**
	 * The engine took the try and did not confirm that it left with its
	 * asset records: it is not known to be an asset payment.
	 */
	recordsUnconfirmed?: true;
	/** The preimage, hex, once the engine gave it. */
	preimage?: string;
	/**
	 * The try was recorded and its HTLC never entered the channel: the
	 * engine found it so when it was restored. Nothing left the wallet. On a
	 * payment in parts, only when no part of it did.
	 */
	neverSent?: true;
	/**
	 * For a payment in parts: each part sent, in the order it was sent.
	 * `channelId`, `htlcId` and `assetAmount` above are then the first
	 * part's channel and HTLC and the units of every part. A payment of one
	 * HTLC has none.
	 */
	parts?: SentPart[];
	/** For a payment in parts: how many parts its quote was given for. */
	planned?: number;
	/**
	 * For a payment in parts whose sending stopped short of its plan: why.
	 * No part is ever sent again; the parts out end as they end.
	 */
	stopped?: string;
	/** For a payment in parts: its end was said, once. */
	said?: true;
}

/** A part of a payment in parts, as its row keeps it. */
export interface SentPart {
	channelId: string;
	htlcId: string;
	assetAmount: string;
	/** What the part is worth to the payee. */
	valueMsat: string;
	status: 'pending' | 'complete' | 'failed';
	/** The part was recorded and its HTLC never entered the channel. */
	neverSent?: true;
	failure?: string;
	/** The part went into its channel and its asset records were not confirmed. */
	recordsUnconfirmed?: true;
}

/** What the end of one HTLC did to its payment's row. */
export interface SentResolution {
	/** The row as the end left it. */
	row: SentRow;
	/** Whether this end ended the payment. */
	ended: boolean;
	/** The units of the HTLC whose end it was. */
	assetAmount: string;
}

/** The end of the HTLC a try went out as, as the engine reports it. */
export interface SentOutcome {
	paymentHash: Buffer;
	channelId: Buffer;
	htlcId: bigint;
	/** `never-sent`: the try was recorded and its HTLC never entered the channel. */
	outcome: 'settled' | 'failed' | 'never-sent';
}

/** What the record of a try says that never left. */
export const NEVER_SENT =
	'the payment was recorded and never sent: nothing left the wallet';

export const SENT_PREFIX = 'tap/channel/v1/sent/';

const hex = (bytes: Buffer): string => bytes.toString('hex');
const pending = (row: SentRow): boolean =>
	(row.status ?? 'pending') === 'pending';
/** Whether a part of `parts` may still settle, or has. */
const alive = (parts: readonly SentPart[]): boolean =>
	parts.some((part) => part.status !== 'failed');
/** The end of a payment in parts none of whose parts settled or can. */
const failedWhole = (
	parts: readonly SentPart[],
	failure: string
): Pick<SentRow, 'status' | 'failure' | 'neverSent'> =>
	parts.every((part) => part.neverSent)
		? { status: 'failed', neverSent: true, failure: NEVER_SENT }
		: { status: 'failed', failure };

export const feeOf = (info: IPaymentInfo | undefined): bigint | undefined => {
	const fee = (info?.route as { totalFeeMsat?: bigint } | undefined)
		?.totalFeeMsat;
	return typeof fee === 'bigint' ? fee : undefined;
};

/** The preimage of an engine record, when it is that of the payment hash. */
const preimageOf = (
	info: IPaymentInfo | undefined,
	paymentHash: Buffer
): Buffer | undefined => {
	const preimage = info?.preimage;
	return Buffer.isBuffer(preimage) &&
		Buffer.from(encoding.sha256(preimage)).equals(paymentHash)
		? preimage
		: undefined;
};

const outgoing = (info: IPaymentInfo | undefined): info is IPaymentInfo =>
	!!info && info.direction === native.node.PaymentDirection.OUTGOING;

/**
 * The payment rows, read and written over the host's store. It needs no
 * service: the host keeps it, so the end of an HTLC is written down
 * whether or not a wallet's service is running.
 */
export class SentPayments {
	constructor(private readonly store: lightning.LightningStore) {}

	get(paymentHash: Buffer): SentRow | undefined {
		const raw = this.store.transaction((tx) =>
			tx.get(SENT_PREFIX + hex(paymentHash))
		);
		if (raw === undefined) return undefined;
		const row = JSON.parse(raw) as SentRow;
		return row && typeof row === 'object' ? row : undefined;
	}

	put(paymentHash: Buffer, row: SentRow): void {
		this.store.transaction((tx) =>
			tx.put(SENT_PREFIX + hex(paymentHash), JSON.stringify(row))
		);
	}

	/** The payment hashes on record, hex. */
	hashes(): string[] {
		return this.store
			.transaction((tx) => tx.keys(SENT_PREFIX))
			.map((key) => key.slice(SENT_PREFIX.length))
			.filter((hash) => /^[0-9a-f]{64}$/.test(hash));
	}

	/**
	 * Whether `outcome` is the end of the try `row` stands for: of its
	 * HTLC, or of one of its parts.
	 */
	static belongs(row: SentRow, outcome: SentOutcome): boolean {
		const channelId = hex(outcome.channelId);
		const htlcId = outcome.htlcId.toString();
		return row.parts
			? row.parts.some(
					(part) => part.channelId === channelId && part.htlcId === htlcId
				)
			: row.channelId === channelId && row.htlcId === htlcId;
	}

	/**
	 * Takes the end of an HTLC from the engine's resolution hook. It is
	 * applied to the row only when the HTLC is the one the row's try went
	 * out as, or one of its parts: the late end of an earlier try changes
	 * nothing. Returns what it did when it was applied. Synchronous and
	 * idempotent, as the hook is delivered again until it returns.
	 *
	 * A payment in parts ends by its parts: complete at the first part that
	 * settles, with the preimage, and failed once no part is pending and
	 * none settled. Each part's end is written on its own entry whatever
	 * the row's status, and a complete row keeps the figures it completed
	 * with.
	 */
	resolve(
		outcome: SentOutcome,
		node: IAssetNode | undefined
	): SentResolution | undefined {
		const row = this.get(outcome.paymentHash);
		if (!row || !SentPayments.belongs(row, outcome)) return undefined;
		if (row.parts) return this.resolvePart(row, outcome, node);
		if (!pending(row)) return undefined;
		const info = node?.getPayment(outcome.paymentHash) ?? undefined;
		const known = outgoing(info) ? info : undefined;
		const never = outcome.outcome === 'never-sent';
		// Nothing was sent, so nothing was paid in fees.
		const fee = never ? undefined : feeOf(known);
		const preimage = preimageOf(known, outcome.paymentHash);
		const { engineHasNoRecord: _gone, ...kept } = row;
		const ended: SentRow = {
			...kept,
			status: outcome.outcome === 'settled' ? 'complete' : 'failed',
			...(fee === undefined ? {} : { feeMsat: fee.toString() }),
			...(outcome.outcome === 'settled'
				? preimage
					? { preimage: hex(preimage) }
					: {}
				: never
					? { neverSent: true as const, failure: NEVER_SENT }
					: {
							failure:
								(known?.status === native.node.PaymentStatus.FAILED
									? known.failureReason
									: undefined) ?? 'the payment failed'
						})
		};
		this.put(outcome.paymentHash, ended);
		return { row: ended, ended: true, assetAmount: row.assetAmount };
	}

	/** The end of a part of a payment in parts. */
	private resolvePart(
		row: SentRow,
		outcome: SentOutcome,
		node: IAssetNode | undefined
	): SentResolution | undefined {
		const channelId = hex(outcome.channelId);
		const htlcId = outcome.htlcId.toString();
		const parts = row.parts!;
		const index = parts.findIndex(
			(part) => part.channelId === channelId && part.htlcId === htlcId
		);
		const part = parts[index];
		if (!part || part.status !== 'pending') return undefined;
		const info = node?.getPayment(outcome.paymentHash) ?? undefined;
		const known = outgoing(info) ? info : undefined;
		const settled = outcome.outcome === 'settled';
		const never = outcome.outcome === 'never-sent';
		const reported =
			known?.status === native.node.PaymentStatus.FAILED
				? known.failureReason
				: undefined;
		const ends: SentPart[] = parts.map((entry, at) =>
			at !== index
				? entry
				: {
						...entry,
						status: settled ? 'complete' : 'failed',
						...(settled
							? {}
							: never
								? { neverSent: true as const, failure: NEVER_SENT }
								: { failure: reported ?? 'the part failed' })
					}
		);
		let next: SentRow = { ...row, parts: ends };
		let ended = false;
		if (pending(row)) {
			const { engineHasNoRecord: _gone, ...kept } = next;
			if (settled) {
				const preimage = preimageOf(known, outcome.paymentHash);
				next = {
					...kept,
					status: 'complete',
					...(preimage ? { preimage: hex(preimage) } : {})
				};
				ended = true;
			} else if (!alive(ends)) {
				next = {
					...kept,
					...failedWhole(ends, reported ?? 'the payment failed')
				};
				ended = true;
			}
		}
		this.put(outcome.paymentHash, next);
		return { row: next, ended, assetAmount: part.assetAmount };
	}

	/**
	 * Reads what the engine knows of a pending row's try, and writes its end
	 * when the engine gives one: `complete` only with the preimage, `failed`
	 * only for a failure the engine reports of this very try. An engine with
	 * no record of the payment, on a channel that holds no HTLC of it, ends
	 * nothing: the row stays pending and says so in `engineHasNoRecord`.
	 */
	refresh(paymentHash: Buffer, node: IAssetNode): SentRow | undefined {
		const row = this.get(paymentHash);
		if (!row || !pending(row)) return row;
		if (row.parts) return this.refreshParts(row, paymentHash, node);
		const { COMPLETED, FAILED } = native.node.PaymentStatus;
		const info = node.getPayment(paymentHash) ?? undefined;
		let next: SentRow | undefined;
		if (outgoing(info)) {
			const fee = feeOf(info);
			const preimage = preimageOf(info, paymentHash);
			const { engineHasNoRecord: _gone, ...kept } = row;
			if (info.status === COMPLETED && preimage)
				next = {
					...kept,
					status: 'complete',
					preimage: hex(preimage),
					...(fee === undefined ? {} : { feeMsat: fee.toString() })
				};
			else if (
				info.status === FAILED &&
				this.failedThisTry(row, paymentHash, node)
			)
				next = {
					...kept,
					status: 'failed',
					failure: info.failureReason ?? 'the payment failed',
					...(fee === undefined ? {} : { feeMsat: fee.toString() })
				};
			else if (row.engineHasNoRecord) next = kept;
		} else if (
			!row.engineHasNoRecord &&
			!this.inChannel(row.channelId, paymentHash, node)
		)
			next = { ...row, engineHasNoRecord: true };
		if (!next) return row;
		this.put(paymentHash, next);
		return next;
	}

	/**
	 * `refresh` for a payment in parts. The engine's record completes it
	 * with the preimage, as for one HTLC; its failure ends it only through
	 * its parts, since a cancel or a part's expiry fails the record whole
	 * while a part may still settle. A pending part that is not in its
	 * channel ends failed when the engine lists it as failed, and as never
	 * sent when the engine's listing names another part of the payment and
	 * not this one: it left the record when the node found it never added.
	 */
	private refreshParts(
		row: SentRow,
		paymentHash: Buffer,
		node: IAssetNode
	): SentRow {
		const { COMPLETED, FAILED } = native.node.PaymentStatus;
		const info = node.getPayment(paymentHash) ?? undefined;
		const known = outgoing(info) ? info : undefined;
		const reported = known?.status === FAILED ? known.failureReason : undefined;
		let listing: { channelId: Buffer; htlcId: bigint; failed?: true }[] = [];
		try {
			listing = node.getAuxiliaryPaymentHtlcs?.(paymentHash) ?? [];
		} catch {
			// A listing that cannot be read ends no part.
		}
		const listed = (
			part: SentPart
		): { channelId: Buffer; htlcId: bigint; failed?: true } | undefined =>
			listing.find(
				(item) =>
					hex(item.channelId) === part.channelId &&
					item.htlcId.toString() === part.htlcId
			);
		const parts = row.parts!;
		let changed = false;
		const ends = parts.map((part): SentPart => {
			if (
				part.status !== 'pending' ||
				this.inChannel(part.channelId, paymentHash, node)
			)
				return part;
			const item = listed(part);
			if (item?.failed) {
				changed = true;
				return {
					...part,
					status: 'failed',
					failure: reported ?? 'the part failed'
				};
			}
			if (
				!item &&
				parts.some((other) => other !== part && listed(other) !== undefined)
			) {
				changed = true;
				return {
					...part,
					status: 'failed',
					neverSent: true,
					failure: NEVER_SENT
				};
			}
			return part;
		});
		let next: SentRow = changed ? { ...row, parts: ends } : row;
		if (known) {
			const preimage = preimageOf(known, paymentHash);
			const { engineHasNoRecord: _gone, ...kept } = next;
			if (known.status === COMPLETED && preimage)
				next = { ...kept, status: 'complete', preimage: hex(preimage) };
			else if (!alive(ends))
				next = {
					...kept,
					...failedWhole(ends, reported ?? 'the payment failed')
				};
			else if (row.engineHasNoRecord) next = kept;
		} else if (
			!row.engineHasNoRecord &&
			!parts.some((part) => this.inChannel(part.channelId, paymentHash, node))
		)
			next = { ...next, engineHasNoRecord: true };
		if (next === row) return row;
		this.put(paymentHash, next);
		return next;
	}

	/**
	 * Whether a failure in the engine's record is that of the row's try. The
	 * record is of this try once the engine answered its call, or when the
	 * engine lists the HTLC of the try among those the payment went out as.
	 * A record left by an earlier try proves nothing about this one.
	 */
	private failedThisTry(
		row: SentRow,
		paymentHash: Buffer,
		node: IAssetNode
	): boolean {
		if (row.accepted) return true;
		if (row.htlcId === undefined) return false;
		try {
			return (node.getAuxiliaryPaymentHtlcs?.(paymentHash) ?? []).some(
				(sent) =>
					hex(sent.channelId) === row.channelId &&
					sent.htlcId.toString() === row.htlcId
			);
		} catch {
			return false;
		}
	}

	/**
	 * Whether the channel, as the engine holds it, has an HTLC of the hash.
	 * A channel of the private splice profile has no raw `Channel`: its
	 * info lists its HTLCs. An info that cannot be read, or none, says no.
	 */
	private inChannel(
		channelId: string,
		paymentHash: Buffer,
		node: IAssetNode
	): boolean {
		const id = Buffer.from(channelId, 'hex');
		const channel = node.getRawChannel(id);
		if (!channel) {
			try {
				const info = node.getAuxiliaryChannelInfo(id);
				return (
					info?.kind === 'profile' &&
					info.htlcs.some((htlc) => htlc.paymentHash.equals(paymentHash))
				);
			} catch {
				return false;
			}
		}
		const state = channel.getFullState();
		return (
			!!state &&
			[...state.htlcs.values(), ...(state.signedLocalRemovals ?? [])].some(
				(entry) => entry.paymentHash.equals(paymentHash)
			)
		);
	}
}
