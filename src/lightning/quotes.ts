import { parseCompressedPubKey } from '../crypto/keys';
import { expectLength } from '../encoding';
import { TapError, type TapErrorCode } from '../errors';
import {
	decodeAccept,
	decodeRequest,
	encodeAccept,
	encodeRequest,
	QuoteSession,
	RFQ_ACCEPT_TYPE,
	TransferType,
	checkAmount,
	quoteIdToScid,
	milliSatoshiToUnits,
	unitsToMilliSatoshi,
	scaleFixedPoint,
	type AcceptedQuote,
	type QuoteAccept,
	type QuoteRequest,
	type AssetSpecifier
} from '../rfq';
import { LightningErrorCode as E } from './errors';
import type { AssetBalance, AssetHtlc } from './htlc';
import { sumAssetBalances } from './htlc';
import type { LightningStore, LightningStoreTransaction } from './store';

export type QuoteOrigin = 'local' | 'peer';
export type QuoteReservationState = 'reserved' | 'settled' | 'failed';
export interface QuoteReservation {
	/** Stable channel/direction/HTLC circuit identifier. Never reuse it. */
	circuit: string;
	paymentHash: string;
	/** Quote budget unit: asset units for buys, millisatoshis for sells. */
	amount: string;
	assetAmount: string;
	milliSatoshi: string;
	state: QuoteReservationState;
}
export interface StoredQuote {
	version: 1;
	peer: string;
	id: string;
	origin: QuoteOrigin;
	request: string;
	accept: string;
	createdAt: string;
	reservations: QuoteReservation[];
	/**
	 * Set once the payment the quote priced is over, or once its host ends
	 * it (`spend`, `spendIn`). A spent quote takes no further HTLC, and is
	 * no longer one its peer holds.
	 */
	spent?: true;
}
export interface QuoteBookOptions {
	now?: () => bigint;
	/**
	 * How many quotes of each origin the book holds. The two are counted
	 * apart: quotes issued here at a peer's request never take the room of
	 * the quotes this node asked a peer for.
	 */
	maxQuotes?: number;
	maxReservationsPerQuote?: number;
	/**
	 * How many live quotes one peer may hold that this node issued at its
	 * request. `MAX_ISSUED_QUOTES_PER_PEER` by default.
	 */
	maxIssuedQuotesPerPeer?: number;
	/**
	 * Names the spent quotes the room rule leaves: a full book drops its
	 * spent quotes with nothing reserved, but never one this names while
	 * its accepted time lasts. Its spend then frees only its peer's place.
	 * Once that time is over it goes as any spent quote. For a host that
	 * reads its quotes after their use while they last. None by default.
	 */
	keepSpent?: (quote: StoredQuote) => boolean;
}

/**
 * The live quotes one peer may hold that this node issued at its request.
 * The peer picks the ID and asks as often as it likes, so without a bound
 * one peer could fill the book. A quote whose payment is over is spent and
 * is not counted: the bound is on quotes that are live and unused, or in
 * use by an HTLC that has not ended.
 */
export const MAX_ISSUED_QUOTES_PER_PEER = 8;

const prefix = 'tap/quotes/';
const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};
const key = (peer: Buffer, id: Buffer): string =>
	`${prefix}${parseCompressedPubKey(peer).toString('hex')}/${expectLength(
		id,
		32,
		'quote ID'
	).toString('hex')}`;
const parse = (raw: string): StoredQuote => {
	let value: StoredQuote;
	try {
		value = JSON.parse(raw) as StoredQuote;
	} catch {
		return fail(E.Storage, 'invalid stored quote');
	}
	if (
		value.version !== 1 ||
		!['local', 'peer'].includes(value.origin) ||
		!Array.isArray(value.reservations) ||
		(value.spent !== undefined && value.spent !== true)
	)
		return fail(E.Storage, 'invalid stored quote schema');
	const request = decodeRequest(Buffer.from(value.request, 'hex'));
	const accept = decodeAccept(Buffer.from(value.accept, 'hex'));
	if (request.id.toString('hex') !== value.id || !accept.id.equals(request.id))
		return fail(E.Storage, 'stored quote identity mismatch');
	parseCompressedPubKey(Buffer.from(value.peer, 'hex'));
	for (const reservation of value.reservations) {
		if (
			!['reserved', 'settled', 'failed'].includes(reservation.state) ||
			!reservation.circuit ||
			!/^[0-9a-f]{64}$/.test(reservation.paymentHash)
		)
			return fail(E.Storage, 'invalid stored quote reservation');
		for (const amount of [
			reservation.amount,
			reservation.assetAmount,
			reservation.milliSatoshi
		])
			checkAmount(BigInt(amount));
	}
	return value;
};

/** The fields of a reservation, checked before any store transaction. */
const checkReservation = (
	reservation: Omit<QuoteReservation, 'state' | 'amount'>
): void => {
	if (
		!reservation.circuit ||
		reservation.circuit.length > 256 ||
		!/^[0-9a-f]{64}$/.test(reservation.paymentHash)
	)
		fail(E.InvalidRecord, 'invalid HTLC circuit or payment hash');
	const assetAmount = BigInt(reservation.assetAmount),
		milliSatoshi = BigInt(reservation.milliSatoshi);
	checkAmount(assetAmount);
	checkAmount(milliSatoshi);
	if (!assetAmount || !milliSatoshi)
		fail(E.InvalidAmount, 'HTLC value must be positive');
};

export const quoteAssetSpecifier = (request: QuoteRequest): AssetSpecifier =>
	request.transferType === TransferType.ReceivePayment
		? request.inAsset
		: request.outAsset;

export const quoteAssetRate = (
	request: QuoteRequest,
	accept: QuoteAccept
): import('../rfq').FixedPoint =>
	request.transferType === TransferType.ReceivePayment
		? accept.inAssetRate
		: accept.outAssetRate;

/** Converts invoice value to whole asset units with the pinned sender rounding. */
export const quotePaymentUnits = (
	request: QuoteRequest,
	accept: QuoteAccept,
	milliSatoshi: bigint
): bigint => {
	const result = scaleFixedPoint(
		milliSatoshiToUnits(milliSatoshi, quoteAssetRate(request, accept)),
		0
	).coefficient;
	checkAmount(result);
	if (result === 0n)
		fail(E.InvalidAmount, 'payment rounds to zero asset units');
	return result;
};

/**
 * The fewest whole asset units worth at least `milliSatoshi` at the quote's
 * rate, each conversion rounded down as the protocol rounds: what one part
 * of a payment in parts carries for the millisatoshis it asks its first hop
 * to carry. The payer bears the rounding, less than a unit a part, so the
 * node that takes the part never pays out more than the units are worth.
 * `quotePaymentUnits` rounds the other way, for a payment of one HTLC.
 */
export const quotePartUnits = (
	request: QuoteRequest,
	accept: QuoteAccept,
	milliSatoshi: bigint
): bigint => {
	checkAmount(milliSatoshi);
	if (milliSatoshi === 0n)
		fail(E.InvalidAmount, 'a part of a payment must be worth something');
	const rate = quoteAssetRate(request, accept);
	const worth = (units: bigint): bigint =>
		unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
	// What the amount comes to, rounded down, is never worth more than the
	// amount, and no fewer units are worth it: the count starts there.
	let low = scaleFixedPoint(
		milliSatoshiToUnits(milliSatoshi, rate),
		0
	).coefficient;
	if (worth(low) >= milliSatoshi) return low;
	// A unit worth less than a millisatoshi, at a fine rate, can take more
	// than one step: found by doubling, then halving.
	let step = 1n;
	let high = low + step;
	while (worth(high) < milliSatoshi) {
		low = high;
		step *= 2n;
		high = low + step;
	}
	while (high - low > 1n) {
		const middle = (low + high) / 2n;
		if (worth(middle) >= milliSatoshi) high = middle;
		else low = middle;
	}
	checkAmount(high);
	return high;
};

/**
 * Durable accepted quotes and atomically reserved per-HTLC budgets. A settled
 * reservation never releases capacity; a durable failure or proof of no admission does. Keep
 * uncertain reservations through restart until channel recovery resolves them.
 *
 * A quote prices one payment. It is spent once an HTLC under it settled,
 * once one failed if it is a quote to pay an invoice, or when the host says
 * it is over (its invoice was cancelled, or the host used it). HTLCs
 * already reserved under a spent quote are still resolved; no further one
 * is reserved.
 */
export class QuoteBook {
	private readonly now: () => bigint;
	private readonly maxQuotes: number;
	private readonly maxReservations: number;
	private readonly maxIssuedPerPeer: number;
	private readonly keepSpent: (quote: StoredQuote) => boolean;
	constructor(
		readonly store: LightningStore,
		options: QuoteBookOptions = {}
	) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.maxQuotes = options.maxQuotes ?? 4096;
		this.maxReservations = options.maxReservationsPerQuote ?? 1024;
		this.maxIssuedPerPeer =
			options.maxIssuedQuotesPerPeer ?? MAX_ISSUED_QUOTES_PER_PEER;
		this.keepSpent = options.keepSpent ?? ((): boolean => false);
		if (
			![this.maxQuotes, this.maxReservations, this.maxIssuedPerPeer].every(
				(n) => Number.isSafeInteger(n) && n > 0 && n <= 65536
			)
		)
			fail(E.Storage, 'invalid quote storage limits');
	}

	put(quote: AcceptedQuote, origin: QuoteOrigin): StoredQuote {
		const now = this.now();
		// Revalidate the actual wire terms, not caller-supplied derived fields.
		const session = new QuoteSession(quote.peer, quote.request, now);
		session.receive(
			quote.peer,
			RFQ_ACCEPT_TYPE,
			encodeAccept(quote.accept),
			now
		);
		const record: StoredQuote = {
			version: 1,
			peer: quote.peer.toString('hex'),
			id: quote.request.id.toString('hex'),
			origin,
			request: encodeRequest(quote.request).toString('hex'),
			accept: encodeAccept(quote.accept).toString('hex'),
			createdAt: now.toString(),
			reservations: []
		};
		if (!['local', 'peer'].includes(origin))
			fail(E.Storage, 'invalid quote origin');
		return this.store.transaction((tx) => {
			const storageKey = key(quote.peer, quote.request.id);
			const previous = tx.get(storageKey);
			if (previous !== undefined) {
				const old = parse(previous);
				if (
					old.request !== record.request ||
					old.accept !== record.accept ||
					old.origin !== origin
				)
					fail(E.QuoteConflict, 'quote ID already has different terms');
				return old;
			}
			// An issued quote whose accepted time is over, with nothing
			// reserved under it, is no longer live and makes room. The peer
			// picks the request's own expiry, so that is not waited for here.
			const over = (stored: StoredQuote): boolean =>
				decodeAccept(Buffer.from(stored.accept, 'hex')).expiry <= now &&
				!stored.reservations.some((r) => r.state === 'reserved');
			if (origin === 'local') {
				// Issued here because a peer asked: bounded for each peer, so
				// one peer cannot use the book up.
				let held = 0;
				for (const other of tx.keys(
					`${prefix}${quote.peer.toString('hex')}/`
				)) {
					const stored = parse(tx.get(other)!);
					if (stored.origin !== 'local') continue;
					if (over(stored)) tx.remove(other);
					// A quote whose payment is over takes no further HTLC:
					// the peer no longer holds it.
					else if (!stored.spent) held++;
				}
				if (held >= this.maxIssuedPerPeer)
					fail(
						E.TooManyRequests,
						'the peer holds as many quotes of this node as one peer may'
					);
			}
			// Each origin has the book's room to itself: the quotes this node
			// asked for are never refused because of ones a peer asked for.
			const all = tx.keys(prefix);
			if (all.length >= this.maxQuotes) {
				const mine = all
					.map((other) => ({ other, stored: parse(tx.get(other)!) }))
					.filter(({ stored }) => stored.origin === origin);
				if (mine.length >= this.maxQuotes) {
					// A spent quote is kept only while there is room for it:
					// with nothing in flight under it, it goes before a new
					// quote is refused. Its ID is then one never agreed. One
					// the host keeps (`keepSpent`) stays while its accepted
					// time lasts, and goes as any spent quote once that is
					// over: the peer picks its request's expiry, which the
					// prune waits for.
					const done = mine.filter(
						({ stored }) =>
							stored.spent &&
							!stored.reservations.some((r) => r.state === 'reserved') &&
							(!this.keepSpent(stored) || over(stored))
					);
					if (!done.length) fail(E.TooManyRequests, 'quote store is full');
					for (const { other } of done) tx.remove(other);
				}
			}
			tx.put(storageKey, JSON.stringify(record));
			return record;
		});
	}

	get(peer: Buffer, id: Buffer): StoredQuote | undefined {
		return this.store.transaction((tx) => {
			const raw = tx.get(key(peer, id));
			return raw === undefined ? undefined : parse(raw);
		});
	}

	list(): StoredQuote[] {
		return this.store.transaction((tx) =>
			tx.keys(prefix).map((k) => parse(tx.get(k)!))
		);
	}

	findByScid(scid: bigint, peer?: Buffer): StoredQuote | undefined {
		checkAmount(scid);
		const peerHex = peer && parseCompressedPubKey(peer).toString('hex');
		const found = this.list().filter(
			(q) =>
				(!peerHex || q.peer === peerHex) &&
				quoteIdToScid(Buffer.from(q.id, 'hex')) === scid
		);
		if (found.length > 1) fail(E.QuoteConflict, 'ambiguous RFQ alias');
		return found[0];
	}

	reserve(
		peer: Buffer,
		id: Buffer,
		reservation: Omit<QuoteReservation, 'state' | 'amount'>
	): QuoteReservation {
		checkReservation(reservation);
		return this.store.transaction((tx) =>
			this.reserveIn(tx, peer, id, reservation)
		);
	}

	/**
	 * Several reservations in one store transaction, each with exactly the
	 * checks `reserve` makes: all of them are kept, or none is. A forward
	 * with a quote on each leg takes both at once, so that no stop leaves
	 * one without the other. Two of them under one quote count against its
	 * fill together. Given again, the same reservations are given back.
	 */
	reserveAll(
		entries: readonly {
			peer: Buffer;
			id: Buffer;
			reservation: Omit<QuoteReservation, 'state' | 'amount'>;
		}[]
	): QuoteReservation[] {
		for (const entry of entries) checkReservation(entry.reservation);
		return this.store.transaction((tx) =>
			entries.map((entry) =>
				this.reserveIn(tx, entry.peer, entry.id, entry.reservation)
			)
		);
	}

	/** One reservation, inside the caller's transaction, once its fields were checked. */
	private reserveIn(
		tx: LightningStoreTransaction,
		peer: Buffer,
		id: Buffer,
		reservation: Omit<QuoteReservation, 'state' | 'amount'>
	): QuoteReservation {
		const assetAmount = BigInt(reservation.assetAmount),
			milliSatoshi = BigInt(reservation.milliSatoshi);
		const record = this.require(tx, peer, id);
		const request = decodeRequest(Buffer.from(record.request, 'hex'));
		const accept = decodeAccept(Buffer.from(record.accept, 'hex'));
		const budgetAmount =
			request.transferType === TransferType.ReceivePayment
				? assetAmount
				: milliSatoshi;
		const candidate: QuoteReservation = {
			...reservation,
			amount: budgetAmount.toString(),
			state: 'reserved'
		};
		const old = record.reservations.find(
			(r) => r.circuit === reservation.circuit
		);
		if (old) {
			if (
				old.paymentHash !== reservation.paymentHash ||
				old.assetAmount !== candidate.assetAmount ||
				old.milliSatoshi !== candidate.milliSatoshi
			)
				fail(E.QuoteConflict, 'HTLC circuit was reused');
			if (old.state === 'failed')
				fail(E.InvalidState, 'failed HTLC circuit cannot be reused');
			return old;
		}
		// The payment this quote priced is over: no further HTLC names it.
		if (record.spent)
			fail(E.InvalidState, 'quote is spent: the payment it priced is over');
		if (accept.expiry <= this.now()) fail(E.InvalidState, 'quote expired');
		if (record.reservations.length >= this.maxReservations)
			fail(E.TooManyRequests, 'quote reservation limit reached');
		const maximum = accept.maxInAsset || request.maxInAsset;
		const used = record.reservations
			.filter((r) => r.state !== 'failed')
			.reduce((sum, r) => sum + BigInt(r.amount), 0n);
		if (used + budgetAmount > maximum)
			fail(E.QuoteExhausted, 'HTLCs exceed accepted quote capacity');
		// Buy quotes start with units, sell quotes start with millisatoshis.
		// Reversing either rounded conversion can incorrectly lose one unit.
		// A quote to pay takes any units at or above what its millisatoshis
		// come to at the rate, rounded down: one HTLC of the whole carries
		// that many, and a part of a payment in parts carries the fewest
		// worth its millisatoshis, up to a unit more (`quotePartUnits`). The
		// payer bears that rounding; more units are never less pay.
		const matchesPrice =
			request.transferType === TransferType.ReceivePayment
				? milliSatoshi ===
					unitsToMilliSatoshi(
						{ coefficient: assetAmount, scale: 0 },
						quoteAssetRate(request, accept)
					)
				: assetAmount >=
					scaleFixedPoint(
						milliSatoshiToUnits(milliSatoshi, quoteAssetRate(request, accept)),
						0
					).coefficient;
		if (!matchesPrice)
			fail(E.InvalidAmount, 'asset amount does not match quote price');
		record.reservations.push(candidate);
		tx.put(key(peer, id), JSON.stringify(record));
		return candidate;
	}

	resolve(
		peer: Buffer,
		id: Buffer,
		circuit: string,
		state: 'settled' | 'failed'
	): QuoteReservation {
		return this.store.transaction((tx) => {
			const record = this.require(tx, peer, id);
			const reservation = record.reservations.find(
				(r) => r.circuit === circuit
			);
			if (!reservation)
				return fail(E.QuoteNotFound, 'HTLC reservation not found');
			if (reservation.state !== 'reserved' && reservation.state !== state)
				fail(E.InvalidState, 'cannot change a terminal HTLC outcome');
			reservation.state = state;
			// The payment the quote priced is over once an HTLC under it
			// settled. One that failed ends a quote to pay an invoice as
			// well: the next try is priced anew. Under the quote of an
			// invoice a failed HTLC leaves the invoice to be paid.
			if (
				state === 'settled' ||
				decodeRequest(Buffer.from(record.request, 'hex')).transferType ===
					TransferType.PayInvoice
			)
				record.spent = true;
			tx.put(key(peer, id), JSON.stringify(record));
			return reservation;
		});
	}
	/**
	 * Ends a quote no HTLC ended: its invoice was cancelled, or its host
	 * used it otherwise. False when the book holds no such quote.
	 */
	spend(peer: Buffer, id: Buffer): boolean {
		return this.store.transaction((tx) => this.spendIn(tx, peer, id));
	}
	/**
	 * `spend` inside the caller's transaction, which must be one of this
	 * book's store: the caller's own writes there and the spend are kept
	 * together or not at all. A quote spent already is left as it is.
	 */
	spendIn(tx: LightningStoreTransaction, peer: Buffer, id: Buffer): boolean {
		const raw = tx.get(key(peer, id));
		if (raw === undefined) return false;
		const record = parse(raw);
		if (!record.spent) {
			record.spent = true;
			tx.put(key(peer, id), JSON.stringify(record));
		}
		return true;
	}
	/** Only after the native host proves this exact circuit was never admitted. */
	releaseUnadmitted(
		peer: Buffer,
		id: Buffer,
		circuit: string,
		expectedPaymentHash: string
	): void {
		this.store.transaction((tx) => {
			const record = this.require(tx, peer, id);
			const index = record.reservations.findIndex(
				(reservation) => reservation.circuit === circuit
			);
			if (index < 0) return;
			const current = record.reservations[index];
			if (
				current.state !== 'reserved' ||
				current.paymentHash !== expectedPaymentHash
			)
				fail(E.QuoteConflict, 'unadmitted reservation no longer matches');
			record.reservations.splice(index, 1);
			tx.put(key(peer, id), JSON.stringify(record));
		});
	}

	/** Expired quotes with unresolved HTLCs remain available to recovery. */
	prune(): number {
		return this.store.transaction((tx) => {
			let removed = 0;
			for (const storageKey of tx.keys(prefix)) {
				const quote = parse(tx.get(storageKey)!);
				if (
					decodeAccept(Buffer.from(quote.accept, 'hex')).expiry > this.now() ||
					quote.reservations.some((r) => r.state === 'reserved')
				)
					continue;
				// Keep until the request's expiry, even if the accepted lifetime was shorter.
				if (
					decodeRequest(Buffer.from(quote.request, 'hex')).expiry > this.now()
				)
					continue;
				tx.remove(storageKey);
				removed++;
			}
			return removed;
		});
	}

	private require(
		tx: LightningStoreTransaction,
		peer: Buffer,
		id: Buffer
	): StoredQuote {
		const raw = tx.get(key(peer, id));
		if (raw === undefined) return fail(E.QuoteNotFound, 'quote not found');
		return parse(raw);
	}
}

export type AssetGroupResolver = (assetId: Buffer) => Buffer | undefined;

/** Identity is checked against actual asset IDs, not an untrusted quote hint. */
export const balancesMatchSpecifier = (
	balances: readonly AssetBalance[],
	specifier: AssetSpecifier,
	group: AssetGroupResolver
): boolean =>
	balances.length > 0 &&
	balances.every((balance) =>
		specifier.assetId !== undefined
			? balance.assetId.equals(specifier.assetId)
			: group(balance.assetId)?.equals(specifier.groupKey) === true
	);

/** Invoice valuation rejects BTC-only, empty, wrong-peer and wrong-asset HTLCs. */
export const valueAssetHtlc = (params: {
	htlc: AssetHtlc;
	quote: StoredQuote;
	peer: Buffer;
	expectedAsset: AssetSpecifier;
	group: AssetGroupResolver;
	now: bigint;
}): bigint => {
	const { htlc, quote, peer, expectedAsset, group, now } = params;
	if (
		!htlc.rfqId ||
		htlc.rfqId.toString('hex') !== quote.id ||
		parseCompressedPubKey(peer).toString('hex') !== quote.peer
	)
		fail(E.InvalidInvoice, 'HTLC does not match its quote or peer');
	const request = decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = decodeAccept(Buffer.from(quote.accept, 'hex'));
	if (accept.expiry <= now) fail(E.InvalidInvoice, 'HTLC quote expired');
	if (
		!balancesMatchSpecifier(htlc.balances, expectedAsset, group) ||
		!balancesMatchSpecifier(htlc.balances, quoteAssetSpecifier(request), group)
	)
		fail(E.AssetMismatch, 'HTLC asset does not match invoice and quote');
	const units = sumAssetBalances(htlc.balances);
	const result = unitsToMilliSatoshi(
		{ coefficient: units, scale: 0 },
		quoteAssetRate(request, accept)
	);
	if (!units || !result)
		fail(E.InvalidInvoice, 'HTLC has no creditable asset value');
	return result;
};
