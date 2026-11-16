import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { asset, lightning, proof, rfq } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	NOMINAL_ASSET_RATE
} from '../src/lightning';
import { encodeAssetFunding } from '../src/lightning-channel';
import type { IAuxiliaryIncomingHtlc } from '../src/lightning-engine';
import {
	AssetPayments,
	fewestInvoiceUnits,
	requireFineRate,
	unitsAfterRoundTrip,
	type AssetPaymentsOptions
} from '../src/lightning-payments';
import {
	codeOf,
	fakeBackend,
	fakeNode,
	KEY,
	withAssetEngine,
	type FakeBackend
} from './lightning-fakes';

const OTHER_ASSET = Buffer.alloc(32, 0x22);
const QUOTE = Buffer.alloc(32, 3);
const HASH = Buffer.alloc(32, 4);
const UNKNOWN = Buffer.alloc(32, 5);
const UNITS = 5000n;
/** 5,000 units at one unit a satoshi, in millisatoshis. */
const FACE = 5_000_000n;

const funded = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
/** The channel is funded with the asset of a real proof, which its data is checked against. */
const ASSET = asset.assetId(funded.asset);
const channelData = encodeAssetFunding({
	channel: {
		fundedAssets: [
			{ assetId: ASSET, amount: funded.asset.amount, proof: funded }
		],
		decimalDisplay: 0
	},
	destination: {
		btcInternalKey: KEY,
		assetInternalKey: KEY,
		scriptKeys: new Map()
	},
	stxo: true,
	spender: true
});

/** The quote a peer gave to carry an invoice of 5,000 units, at the nominal rate. */
const accepted = (
	rate: rfq.FixedPoint = NOMINAL_ASSET_RATE,
	units = UNITS
): rfq.AcceptedQuote => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id: QUOTE,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId: ASSET },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: units
	};
	return new rfq.QuoteSession(KEY, request, 100n).receive(
		KEY,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id: QUOTE,
			expiry: 200n,
			signature: Buffer.alloc(64),
			inAssetRate: rate,
			outAssetRate: rfq.BTC_RATE
		}),
		100n
	) as rfq.AcceptedQuote;
};

/** Writes the quote and the asset invoice it carries into `store`. */
const invoiceIn = (
	store: lightning.LightningStore,
	rate: rfq.FixedPoint = NOMINAL_ASSET_RATE,
	units = UNITS
): bigint => {
	const quote = accepted(rate, units);
	const milliSatoshi = rfq.unitsToMilliSatoshi(
		{ coefficient: units, scale: 0 },
		quote.assetRate
	);
	new lightning.QuoteBook(store, { now: (): bigint => 100n }).put(
		quote,
		'peer'
	);
	new lightning.AssetInvoiceBook(store).put({
		paymentHash: HASH,
		asset: { assetId: ASSET },
		amount: units,
		milliSatoshi,
		expiresAt: 200n,
		quotes: [{ peer: KEY, id: QUOTE, rate: quote.assetRate }]
	});
	return milliSatoshi;
};

const setup = (
	options: Partial<AssetPaymentsOptions> = {},
	rate: rfq.FixedPoint = NOMINAL_ASSET_RATE,
	units = UNITS
): {
	backend: FakeBackend;
	payments: AssetPayments;
	face: bigint;
	value: (context: IAuxiliaryIncomingHtlc) => bigint | undefined;
} => {
	const backend = fakeBackend();
	const store = lightningStore(backend);
	const face = invoiceIn(store, rate, units);
	const payments = new AssetPayments({
		store,
		chainParamsHrp: 'taprt',
		now: (): bigint => 100n,
		...options
	});
	return {
		backend,
		payments,
		face,
		value: payments.hooks.valueIncomingHtlc!
	};
};

const assetChannel = { auxiliaryState: { channelData } } as never;
const ordinaryChannel = {} as never;
const htlc = (
	over: Partial<IAuxiliaryIncomingHtlc> = {}
): IAuxiliaryIncomingHtlc => ({
	state: assetChannel,
	peerPubkey: KEY.toString('hex'),
	channelId: Buffer.alloc(32, 1),
	htlcId: 0n,
	paymentHash: HASH,
	wireAmountMsat: 354_000n,
	customRecords: new Map(),
	hopPayload: {},
	isFinalHop: true,
	acceptedHtlcs: [],
	...over
});
const carrying = (
	units = UNITS,
	rfqId = QUOTE,
	assetId = ASSET
): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({
		balances: [{ assetId, amount: units }],
		rfqId
	});

describe('what the engine is told about an incoming HTLC', () => {
	it('prices the nominal face of 5,000 units at 5,000 satoshis', () => {
		expect(setup().face).to.equal(FACE);
	});

	it('says an HTLC for a payment hash it does not know is not its own', () => {
		const { value } = setup();
		for (const state of [ordinaryChannel, assetChannel])
			for (const isFinalHop of [true, false])
				expect(
					value(
						htlc({
							state,
							isFinalHop,
							paymentHash: UNKNOWN,
							wireAmountMsat: FACE
						})
					)
				).to.equal(undefined);
	});

	it('refuses Bitcoin for an asset invoice, at its nominal face or any other amount, on any channel', () => {
		const { value, payments } = setup();
		for (const state of [ordinaryChannel, assetChannel])
			for (const wireAmountMsat of [FACE, FACE * 10n, 354_000n, 1n])
				for (const isFinalHop of [true, false])
					expect(
						codeOf(() => value(htlc({ state, wireAmountMsat, isFinalHop }))),
						`${wireAmountMsat} msat`
					).to.equal('ERR_BEIGNET_LN_PAYMENT');
		// Nothing was reserved by a refusal.
		expect(payments.quotes.get(KEY, QUOTE)!.reservations).to.deep.equal([]);
	});

	it('accepts the invoiced asset under the invoice quote at its value, and again when asked again', () => {
		const { value, payments } = setup();
		const paying = htlc({ customRecords: carrying() });
		expect(value(paying)).to.equal(FACE);
		expect(value(paying)).to.equal(FACE);
		const reservations = payments.quotes.get(KEY, QUOTE)!.reservations;
		expect(reservations).to.have.length(1);
		expect(reservations[0]).to.include({
			paymentHash: HASH.toString('hex'),
			assetAmount: UNITS.toString(),
			state: 'reserved'
		});
	});

	it('refuses less of the asset than the invoice asks for', () => {
		const { value } = setup();
		expect(
			codeOf(() => value(htlc({ customRecords: carrying(UNITS - 1n) })))
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
		expect(codeOf(() => value(htlc({ customRecords: carrying(1n) })))).to.equal(
			'ERR_BEIGNET_LN_PAYMENT'
		);
	});

	it('takes one unit under the invoiced amount only where the rate rounds a payer down to it', () => {
		// 6,500,000 units a bitcoin: 500 units come to 7,692,307 msat, which a
		// payer rounding as the protocol pins it turns back into 499 units.
		const priced = setup({}, { coefficient: 6_500_000n, scale: 0 }, 500n);
		expect(priced.face).to.equal(7_692_307n);
		expect(
			codeOf(() => priced.value(htlc({ customRecords: carrying(498n) })))
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
		expect(priced.value(htlc({ customRecords: carrying(499n) }))).to.equal(
			priced.face
		);
		const exact = setup({}, { coefficient: 6_500_000n, scale: 0 }, 500n);
		expect(exact.value(htlc({ customRecords: carrying(500n) }))).to.equal(
			exact.face
		);
	});

	it('never takes fewer units than the invoiced amount less one, however coarse the rate the invoice fixed', () => {
		// 2,500.001 units a millisatoshi: 5,000 units have a face of one
		// millisatoshi, and so have 2,501. The face says nothing of the amount.
		const coarse = { coefficient: 250_000_100_000_000n, scale: 0 };
		expect(setup({}, coarse).face).to.equal(1n);
		for (const units of [2499n, 2500n, 2501n, 3000n, 4998n])
			expect(
				codeOf(() =>
					setup({}, coarse).value(htlc({ customRecords: carrying(units) }))
				),
				`${units} units`
			).to.equal('ERR_BEIGNET_LN_PAYMENT');
		for (const units of [4999n, 5000n]) {
			const fresh = setup({}, coarse);
			expect(
				fresh.value(htlc({ customRecords: carrying(units) })),
				`${units} units`
			).to.equal(fresh.face);
		}
	});

	it('says how few units settle an invoice, and which rates are too coarse for an amount', () => {
		expect(unitsAfterRoundTrip(5000n, NOMINAL_ASSET_RATE)).to.equal(5000n);
		expect(fewestInvoiceUnits(5000n, NOMINAL_ASSET_RATE)).to.equal(5000n);
		expect(() => requireFineRate(5000n, NOMINAL_ASSET_RATE)).not.to.throw();
		// A rate that rounds a payer down by one unit is fine, and one is all.
		const rounding = { coefficient: 6_500_000n, scale: 0 };
		expect(unitsAfterRoundTrip(500n, rounding)).to.equal(499n);
		expect(fewestInvoiceUnits(500n, rounding)).to.equal(499n);
		expect(() => requireFineRate(500n, rounding)).not.to.throw();
		const coarse = { coefficient: 250_000_100_000_000n, scale: 0 };
		expect(unitsAfterRoundTrip(5000n, coarse)).to.equal(2500n);
		expect(fewestInvoiceUnits(5000n, coarse)).to.equal(4999n);
		expect(codeOf(() => requireFineRate(5000n, coarse))).to.equal(
			'ERR_BEIGNET_LN_RATE_TOO_COARSE'
		);
		// An amount worth less than a millisatoshi comes back as nothing.
		expect(unitsAfterRoundTrip(2000n, coarse)).to.equal(0n);
		expect(codeOf(() => requireFineRate(2000n, coarse))).to.equal(
			'ERR_BEIGNET_LN_RATE_TOO_COARSE'
		);
		// Two units that come back as one are within the one unit of rounding.
		const half = { coefficient: 150_000_000_000n, scale: 0 };
		expect(unitsAfterRoundTrip(2n, half)).to.equal(1n);
		expect(() => requireFineRate(2n, half)).not.to.throw();
	});

	it("never calls a hash it made someone else's: once the record is pruned, Bitcoin for it is still refused", () => {
		for (const invoiceRetentionSeconds of [undefined, 0]) {
			let now = 100n;
			const made = setup({
				now: () => now,
				...(invoiceRetentionSeconds === undefined
					? {}
					: { invoiceRetentionSeconds })
			});
			const sats = htlc({ state: ordinaryChannel, wireAmountMsat: FACE });
			expect(codeOf(() => made.value(sats))).to.equal('ERR_BEIGNET_LN_PAYMENT');
			// Past its time, record kept: still refused.
			now = 250n;
			expect(codeOf(() => made.value(sats))).to.equal('ERR_BEIGNET_LN_PAYMENT');
			made.payments.bind(fakeNode() as never);
			// The record goes at its expiry and what it is kept for after.
			now = invoiceRetentionSeconds === 0 ? 200n : 200n + 86_400n;
			// Binding a node looks once already, so the count is not this call's.
			made.payments.reconcileReservations();
			expect(made.payments.invoices.get(HASH)).to.equal(undefined);
			// The engine keeps the invoice and looks at no expiry: this answer
			// is all that stands between plain Bitcoin and the preimage.
			for (const state of [ordinaryChannel, assetChannel])
				for (const customRecords of [new Map(), carrying()])
					expect(
						codeOf(() => made.value(htlc({ state, customRecords })))
					).to.equal('ERR_BEIGNET_LN_INVOICE_EXPIRED');
			expect(codeOf(() => made.value(sats))).to.equal(
				'ERR_BEIGNET_LN_INVOICE_EXPIRED'
			);
			// The hash stays for good, with how the invoice ended.
			now += 10_000_000n;
			made.payments.reconcileReservations();
			const [, gone] = [...made.backend.rows].find(([key]) =>
				key.endsWith('invoice-gone/' + HASH.toString('hex'))
			)!;
			expect(JSON.parse(gone)).to.include({ status: 'expired', received: '0' });
			expect(codeOf(() => made.value(sats))).to.equal(
				'ERR_BEIGNET_LN_INVOICE_EXPIRED'
			);
			made.payments.close();
		}
	});

	it('refuses asset records that carry no amount or no quote', () => {
		const { value } = setup();
		const noQuote = lightning.htlcToCustomRecords({
			balances: [{ assetId: ASSET, amount: UNITS }]
		});
		const noAmount = lightning.htlcToCustomRecords({
			balances: [],
			rfqId: QUOTE
		});
		const offered = lightning.htlcToCustomRecords({
			balances: [],
			availableRfqIds: [QUOTE]
		});
		for (const paymentHash of [HASH, UNKNOWN])
			for (const customRecords of [noQuote, noAmount, offered])
				expect(
					codeOf(() => value(htlc({ paymentHash, customRecords })))
				).to.equal('ERR_BEIGNET_LN_PAYMENT');
		// Records the library cannot read refuse as well.
		const broken = new Map(carrying());
		broken.set(lightning.HtlcRecordType.Amounts, Buffer.from('ff', 'hex'));
		expect(codeOf(() => value(htlc({ customRecords: broken })))).to.be.a(
			'string'
		);
	});

	it('leaves an HTLC with other custom records, and none of the asset ones, alone', () => {
		const { value } = setup();
		const keysend = new Map([[5482373484n, Buffer.alloc(32, 7)]]);
		expect(
			value(htlc({ paymentHash: UNKNOWN, customRecords: keysend }))
		).to.equal(undefined);
		expect(codeOf(() => value(htlc({ customRecords: keysend })))).to.equal(
			'ERR_BEIGNET_LN_PAYMENT'
		);
	});

	it('refuses the asset under another quote, from another peer, or past the invoice time', () => {
		const { value } = setup();
		expect(
			codeOf(() =>
				value(htlc({ customRecords: carrying(UNITS, Buffer.alloc(32, 9)) }))
			)
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
		expect(
			codeOf(() =>
				value(
					htlc({
						customRecords: carrying(),
						peerPubkey: '03' + 'ab'.repeat(32)
					})
				)
			)
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
		const late = setup({ now: () => 300n });
		expect(
			codeOf(() => late.value(htlc({ customRecords: carrying() })))
		).to.equal('ERR_LIGHTNING_INVALID_INVOICE');
	});

	it('refuses asset records over a channel that carries no assets, or not those assets', () => {
		const { value } = setup();
		expect(
			codeOf(() =>
				value(htlc({ state: ordinaryChannel, customRecords: carrying() }))
			)
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
		expect(
			codeOf(() =>
				value(htlc({ customRecords: carrying(UNITS, QUOTE, OTHER_ASSET) }))
			)
		).to.equal('ERR_BEIGNET_LN_PAYMENT');
	});

	it('refuses an asset HTLC for a payment hash it does not know', () => {
		const { value } = setup();
		expect(
			codeOf(() =>
				value(htlc({ paymentHash: UNKNOWN, customRecords: carrying() }))
			)
		).to.equal('ERR_LIGHTNING_INVALID_INVOICE');
	});

	it('refuses an asset HTLC that is to be forwarded, while it forwards nothing', () => {
		const { value } = setup();
		for (const paymentHash of [HASH, UNKNOWN])
			expect(
				codeOf(() =>
					value(
						htlc({
							paymentHash,
							isFinalHop: false,
							customRecords: carrying()
						})
					)
				)
			).to.equal('ERR_BEIGNET_LN_PAYMENT');
	});

	it('refuses every HTLC while its rows cannot be read, known hash or not', () => {
		const { value, backend } = setup();
		backend.broken = 'transaction';
		for (const paymentHash of [HASH, UNKNOWN])
			for (const customRecords of [new Map<bigint, Buffer>(), carrying()])
				expect(
					codeOf(() => value(htlc({ paymentHash, customRecords })))
				).to.equal('ERR_LIGHTNING_STORAGE');
		backend.broken = 'get';
		expect(codeOf(() => value(htlc({ paymentHash: UNKNOWN })))).to.equal(
			'ERR_LIGHTNING_STORAGE'
		);
		backend.broken = undefined;
		expect(value(htlc({ paymentHash: UNKNOWN }))).to.equal(undefined);
	});

	it('refuses what it knows while the wallet service is not running, and leaves the rest alone', () => {
		let running = false;
		const { value } = setup({ ready: () => running });
		expect(codeOf(() => value(htlc({ customRecords: carrying() })))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		expect(codeOf(() => value(htlc({ wireAmountMsat: FACE })))).to.equal(
			'ERR_BEIGNET_LN_NOT_READY'
		);
		expect(
			codeOf(() =>
				value(htlc({ paymentHash: UNKNOWN, customRecords: carrying() }))
			)
		).to.equal('ERR_BEIGNET_LN_NOT_READY');
		expect(value(htlc({ paymentHash: UNKNOWN }))).to.equal(undefined);
		running = true;
		expect(value(htlc({ customRecords: carrying() }))).to.equal(FACE);
	});

	it('answers the same through the host, before the service has started', () => {
		const restore = withAssetEngine();
		try {
			const store = lightningStore(fakeBackend());
			invoiceIn(store);
			const host = createAssetLightningHost({ store, hrp: 'taprt' });
			const value = host.attachment.auxiliaryChannels.valueIncomingHtlc!;
			expect(
				value(htlc({ state: ordinaryChannel, paymentHash: UNKNOWN }))
			).to.equal(undefined);
			expect(
				codeOf(() =>
					value(htlc({ state: ordinaryChannel, wireAmountMsat: FACE }))
				)
			).to.equal('ERR_BEIGNET_LN_NOT_READY');
			expect(codeOf(() => value(htlc({ customRecords: carrying() })))).to.equal(
				'ERR_BEIGNET_LN_NOT_READY'
			);
		} finally {
			restore();
		}
	});
});
