import { parseCompressedPubKey } from '../crypto/keys';
import { TapError, type TapErrorCode } from '../errors';
import {
	checkAmount,
	compareFixedPoint,
	decodeAccept,
	decodeRequest,
	milliSatoshiToUnits,
	scaleFixedPoint,
	TransferType,
	unitsToMilliSatoshi,
	type AssetSpecifier,
	type FixedPoint
} from '../rfq';
import { LightningErrorCode as E } from './errors';
import {
	htlcFromCustomRecords,
	sumAssetBalances,
	type AssetHtlc
} from './htlc';
import type { QuoteBook } from './quotes';
import {
	balancesMatchSpecifier,
	quoteAssetRate,
	quoteAssetSpecifier,
	quotePaymentUnits,
	type AssetGroupResolver,
	type StoredQuote
} from './quotes';
import type { LightningStore } from './store';

export interface AssetInvoiceQuote {
	peer: Buffer;
	id: Buffer;
	rate: FixedPoint;
}
export interface AssetInvoice {
	paymentHash: Buffer;
	asset: AssetSpecifier;
	amount: bigint;
	milliSatoshi: bigint;
	expiresAt: bigint;
	/** Minimum accepted parts before the invoice may complete, for compulsory MPP. */
	minimumParts?: number;
	quotes: readonly AssetInvoiceQuote[];
}
const prefix = 'lightning/invoice/';
const key = (hash: Buffer): string => {
	if (hash.length !== 32)
		throw new TapError(E.InvalidInvoice, 'invalid invoice payment hash');
	return prefix + hash.toString('hex');
};
const serialize = (invoice: AssetInvoice): string => {
	key(invoice.paymentHash);
	checkAmount(invoice.amount);
	checkAmount(invoice.milliSatoshi);
	checkAmount(invoice.expiresAt);
	if (
		!invoice.amount ||
		!invoice.milliSatoshi ||
		!invoice.quotes.length ||
		invoice.quotes.length > 50
	)
		throw new TapError(E.InvalidInvoice, 'invalid asset invoice terms');
	if (
		invoice.minimumParts !== undefined &&
		(!Number.isInteger(invoice.minimumParts) ||
			invoice.minimumParts < 2 ||
			invoice.minimumParts > 64 ||
			invoice.amount < BigInt(invoice.minimumParts) ||
			invoice.milliSatoshi < BigInt(invoice.minimumParts))
	)
		throw new TapError(
			E.InvalidInvoice,
			'invalid compulsory asset invoice part count'
		);
	if (invoice.asset.assetId?.length !== 32 && !invoice.asset.groupKey)
		throw new TapError(E.InvalidInvoice, 'invalid invoice asset');
	if (invoice.asset.groupKey) parseCompressedPubKey(invoice.asset.groupKey);
	for (const quote of invoice.quotes) {
		parseCompressedPubKey(quote.peer);
		if (quote.id.length !== 32 || quote.rate.coefficient <= 0n)
			throw new TapError(E.InvalidInvoice, 'invalid invoice quote');
		unitsToMilliSatoshi({ coefficient: 1n, scale: 0 }, quote.rate);
	}
	return JSON.stringify({
		version: 1,
		paymentHash: invoice.paymentHash.toString('hex'),
		asset: invoice.asset.assetId
			? { assetId: invoice.asset.assetId.toString('hex') }
			: { groupKey: invoice.asset.groupKey.toString('hex') },
		amount: invoice.amount.toString(),
		milliSatoshi: invoice.milliSatoshi.toString(),
		expiresAt: invoice.expiresAt.toString(),
		...(invoice.minimumParts === undefined
			? {}
			: { minimumParts: invoice.minimumParts }),
		quotes: invoice.quotes.map((quote) => ({
			peer: quote.peer.toString('hex'),
			id: quote.id.toString('hex'),
			rate: {
				coefficient: quote.rate.coefficient.toString(),
				scale: quote.rate.scale
			}
		}))
	});
};
const parse = (raw: string): AssetInvoice => {
	try {
		const data = JSON.parse(raw);
		if (
			data.version !== 1 ||
			!/^[0-9a-f]{64}$/.test(data.paymentHash) ||
			!Array.isArray(data.quotes)
		)
			throw new TapError(E.Storage, 'asset invoice has an unknown schema');
		const result: AssetInvoice = {
			paymentHash: Buffer.from(data.paymentHash, 'hex'),
			asset: data.asset.assetId
				? { assetId: Buffer.from(data.asset.assetId, 'hex') }
				: { groupKey: Buffer.from(data.asset.groupKey, 'hex') },
			amount: BigInt(data.amount),
			milliSatoshi: BigInt(data.milliSatoshi),
			expiresAt: BigInt(data.expiresAt),
			minimumParts: data.minimumParts,
			quotes: data.quotes.map(
				(quote: {
					peer: string;
					id: string;
					rate: { coefficient: string; scale: number };
				}) => ({
					peer: Buffer.from(quote.peer, 'hex'),
					id: Buffer.from(quote.id, 'hex'),
					rate: {
						coefficient: BigInt(quote.rate.coefficient),
						scale: quote.rate.scale
					}
				})
			)
		};
		if (serialize(result) !== raw)
			throw new TapError(E.Storage, 'asset invoice is not in canonical form');
		return result;
	} catch (cause) {
		throw new TapError(E.Storage, 'invalid persisted asset invoice', { cause });
	}
};

/** Durable invoice asset policy, checked before the native node reveals a preimage. */
export class AssetInvoiceBook {
	constructor(
		private readonly store: LightningStore,
		private readonly maximum = 4096
	) {
		if (!Number.isInteger(maximum) || maximum < 1 || maximum > 65536)
			throw new TapError(E.Storage, 'invalid invoice capacity');
	}
	put(invoice: AssetInvoice): void {
		const value = serialize(invoice);
		this.store.transaction((tx) => {
			const previous = tx.get(key(invoice.paymentHash));
			if (previous && previous !== value)
				throw new TapError(
					E.InvalidInvoice,
					'payment hash is already bound to other asset terms'
				);
			if (!previous && tx.keys(prefix).length >= this.maximum)
				throw new TapError(
					E.TooManyRequests,
					'asset invoice capacity exceeded'
				);
			tx.put(key(invoice.paymentHash), value);
		});
	}
	get(paymentHash: Buffer): AssetInvoice | undefined {
		return this.store.transaction((tx) => {
			const raw = tx.get(key(paymentHash));
			return raw === undefined ? undefined : parse(raw);
		});
	}
	list(): AssetInvoice[] {
		return this.store.transaction((tx) =>
			tx.keys(prefix).map((id) => parse(tx.get(id)!))
		);
	}
	/** The host must prove retirement and absence of accepted or replayable HTLCs. */
	prune(isRetired: (invoice: AssetInvoice) => boolean): number {
		return this.store.transaction((tx) => {
			let removed = 0;
			for (const id of tx.keys(prefix)) {
				const retired = isRetired(parse(tx.get(id)!));
				if (typeof retired !== 'boolean')
					throw new TapError(
						E.InvalidState,
						'invoice retirement must be synchronous'
					);
				if (!retired) continue;
				tx.remove(id);
				removed++;
			}
			return removed;
		});
	}
	/** Only remove invoices after the host has retired every associated HTLC. */
	remove(paymentHash: Buffer): void {
		this.store.transaction((tx) => tx.remove(key(paymentHash)));
	}
}

export interface IncomingAssetValue {
	peer: Buffer;
	paymentHash: Buffer;
	circuit: string;
	customRecords: ReadonlyMap<bigint, Buffer>;
	declaredMilliSatoshi: bigint;
	wireMilliSatoshi: bigint;
	finalHop: boolean;
	now: bigint;
	group: AssetGroupResolver;
	/** Already accepted live shards, using credited value, excluding canceled shards. */
	acceptedHtlcs?: readonly { circuit: string; milliSatoshi: bigint }[];
	/**
	 * Values an HTLC that pays an invoice at what its onion declares it
	 * delivers (`declaredMilliSatoshi`), whether it is a part of a payment
	 * or the whole, for an invoice that offered to be paid in parts. The
	 * HTLC is refused when it declares nothing, or when its units are fewer
	 * than its declared amount comes to at the credited rate, rounded down,
	 * so that it falls short of what it declares by less than one unit.
	 * `acceptedHtlcs` and the invoice's `minimumParts` are not used: no part
	 * takes an allowance meant for another, and the parts complete only
	 * once their declared amounts reach the payment's total. Without an
	 * invoice it changes nothing.
	 */
	valueAtDeclared?: true;
}
const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};

/** Price a received asset HTLC and reserve its quote before authorizing settlement. */
export const valueIncomingAssetPayment = (
	params: IncomingAssetValue,
	quotes: QuoteBook,
	invoices: AssetInvoiceBook
): bigint => {
	const invoice = params.finalHop
		? invoices.get(params.paymentHash)
		: undefined;
	const htlc = htlcFromCustomRecords(params.customRecords);
	if (!htlc.balances.length) {
		if (invoice || htlc.rfqId)
			fail(E.InvalidInvoice, 'asset invoice requires an asset HTLC');
		return params.wireMilliSatoshi;
	}
	if (params.finalHop && !invoice)
		fail(E.InvalidInvoice, 'asset HTLC cannot settle a Bitcoin invoice');
	if (!htlc.rfqId) fail(E.InvalidInvoice, 'asset payment is missing its quote');
	const quote = quotes.get(params.peer, htlc.rfqId!);
	if (!quote)
		return fail(
			E.QuoteNotFound,
			'asset payment quote was not negotiated with this peer'
		);
	const request = decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = decodeAccept(Buffer.from(quote.accept, 'hex'));
	const replay = quote.reservations.some(
		(reservation) =>
			reservation.circuit === params.circuit &&
			reservation.state !== 'failed' &&
			reservation.paymentHash === params.paymentHash.toString('hex') &&
			reservation.assetAmount === sumAssetBalances(htlc.balances).toString()
	);
	if (accept.expiry <= params.now && !replay)
		fail(E.InvalidInvoice, 'asset payment quote expired');
	if (
		!balancesMatchSpecifier(
			htlc.balances,
			quoteAssetSpecifier(request),
			params.group
		)
	)
		fail(E.AssetMismatch, 'payment assets do not match the quote');
	let rate = quoteAssetRate(request, accept);
	if (invoice) {
		if (
			(invoice.expiresAt <= params.now && !replay) ||
			!balancesMatchSpecifier(htlc.balances, invoice.asset, params.group)
		)
			fail(
				E.InvalidInvoice,
				'asset invoice expired or its asset does not match'
			);
		const hint = invoice.quotes.find(
			(allowed) =>
				allowed.peer.equals(params.peer) && allowed.id.equals(htlc.rfqId!)
		);
		if (!hint)
			fail(E.InvalidInvoice, 'invoice does not authorize this peer and quote');
		if (compareFixedPoint(hint!.rate, rate) > 0) rate = hint!.rate;
	} else if (
		quote.origin !== 'local' ||
		request.transferType !== TransferType.PayInvoice
	)
		// An HTLC to forward sells assets to this node, so it needs a quote
		// this node issued for a peer that pays an invoice. A quote issued
		// for a peer that receives prices the other direction.
		fail(
			E.InvalidInvoice,
			'forwarding requires a locally issued quote to pay an invoice'
		);
	const units = sumAssetBalances(htlc.balances);
	const credit = unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
	if (!units || !credit)
		fail(E.InvalidAmount, 'asset payment has no creditable value');
	if (invoice && params.valueAtDeclared) {
		const declared = params.declaredMilliSatoshi;
		if (typeof declared !== 'bigint' || declared <= 0n)
			fail(E.InvalidAmount, 'asset payment declares no amount');
		// The units the declared amount comes to at the rate, rounded down
		// as the protocol rounds: a part may come short of what it declares
		// by less than one unit, and never by more.
		const needed = scaleFixedPoint(
			milliSatoshiToUnits(declared, rate),
			0
		).coefficient;
		if (units < needed)
			fail(
				E.InvalidAmount,
				'asset HTLC carries less of the asset than its declared amount comes to at the rate'
			);
		reserveReceivedQuote(quotes, quote, htlc, params);
		return declared;
	}
	let authorized = credit;
	if (invoice) {
		const accepted = params.acceptedHtlcs ?? [];
		if (accepted.length > 65535)
			fail(E.InvalidAmount, 'too many accepted invoice shards');
		const seen = new Set<string>();
		let previous = 0n;
		for (const shard of accepted) {
			if (shard.circuit === params.circuit) continue;
			if (!shard.circuit || seen.has(shard.circuit))
				fail(E.InvalidAmount, 'duplicate accepted invoice circuit');
			seen.add(shard.circuit);
			checkAmount(shard.milliSatoshi);
			if (!shard.milliSatoshi)
				fail(E.InvalidAmount, 'accepted invoice shard has zero credit');
			previous += shard.milliSatoshi;
			checkAmount(previous);
		}
		// The pinned receiver tops up only the full accepted set's shortfall.
		// Each accepted shard permits one indivisible unit and one msat of loss.
		const count = BigInt(seen.size + 1);
		const tolerance =
			unitsToMilliSatoshi({ coefficient: count, scale: 0 }, rate) + count;
		const total = previous + credit;
		checkAmount(total);
		if (
			count < BigInt(invoice.minimumParts ?? 1) &&
			total >= invoice.milliSatoshi
		)
			fail(
				E.InvalidInvoice,
				'compulsory asset invoice requires more accepted parts'
			);
		if (
			count >= BigInt(invoice.minimumParts ?? 1) &&
			total < invoice.milliSatoshi &&
			invoice.milliSatoshi - total <= tolerance
		)
			authorized += invoice.milliSatoshi - total;
	}
	reserveReceivedQuote(quotes, quote, htlc, params);
	return authorized;
};

const reserveReceivedQuote = (
	book: QuoteBook,
	quote: StoredQuote,
	htlc: AssetHtlc,
	params: IncomingAssetValue
): void => {
	const request = decodeRequest(Buffer.from(quote.request, 'hex'));
	const accept = decodeAccept(Buffer.from(quote.accept, 'hex'));
	const units = sumAssetBalances(htlc.balances);
	let milliSatoshi = unitsToMilliSatoshi(
		{ coefficient: units, scale: 0 },
		quoteAssetRate(request, accept)
	);
	if (request.transferType === TransferType.PayInvoice) {
		// Reserve the smallest integer msat amount whose sell conversion yields units.
		// Credited value remains the conservative floor calculated above.
		let exact = false;
		try {
			exact = quotePaymentUnits(request, accept, milliSatoshi) === units;
		} catch {
			/* The next integer can be the first transportable amount. */
		}
		if (!exact) milliSatoshi++;
	}
	book.reserve(params.peer, Buffer.from(quote.id, 'hex'), {
		circuit: params.circuit,
		paymentHash: params.paymentHash.toString('hex'),
		assetAmount: units.toString(),
		milliSatoshi: milliSatoshi.toString()
	});
};
