import * as native from 'beignet/lightning';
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
/** The private key of the generator point, which signs the engine's invoices here. */
const SIGNER = Buffer.from('00'.repeat(31) + '01', 'hex');
/**
 * The engine's record of an invoice it made for `paymentHash`, as it passes
 * one with an HTLC of that hash: here an ordinary invoice of the node.
 */
const engineInvoice = (
	paymentHash = UNKNOWN,
	hold = false
): NonNullable<IAuxiliaryIncomingHtlc['invoice']> => ({
	paymentHash: paymentHash.toString('hex'),
	bolt11: native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat: FACE,
		timestamp: 100,
		paymentHash,
		paymentSecret: Buffer.alloc(32, 7),
		description: 'Bitcoin',
		expiry: 3600,
		minFinalCltvExpiry: 18,
		privateKey: SIGNER
	}),
	hold
});
/** lnd's no-op record: an HTLC that carries it moves no bitcoin when it settles. */
const NO_OP = 65544n;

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

	describe('a plain HTLC over an asset channel for an invoice the engine made', () => {
		/** An HTLC without asset records for the engine's own invoice of an unknown hash. */
		const plain = (
			over: Partial<IAuxiliaryIncomingHtlc> = {}
		): IAuxiliaryIncomingHtlc =>
			htlc({ paymentHash: UNKNOWN, invoice: engineInvoice(), ...over });

		it('is taken at its wire amount for an ordinary invoice', () => {
			const { value } = setup();
			expect(value(plain())).to.equal(354_000n);
			expect(value(plain({ wireAmountMsat: FACE }))).to.equal(FACE);
		});

		it('is refused for a hold invoice, which would keep it on the asset channel while held, and left alone for one over an ordinary channel', () => {
			const { value } = setup();
			const hold = engineInvoice(UNKNOWN, true);
			expect(codeOf(() => value(plain({ invoice: hold })))).to.equal(
				'ERR_BEIGNET_LN_PAYMENT'
			);
			expect(value(plain({ invoice: hold, state: ordinaryChannel }))).to.equal(
				undefined
			);
		});

		it('is refused for a hold invoice whose record marks it with any truthy value, as the engine holds one so marked', () => {
			const { value } = setup();
			// The engine holds an invoice whose `hold` is truthy, which a host
			// in JavaScript may set to other values than `true`.
			for (const mark of [true, 1, 'yes'])
				expect(
					codeOf(() =>
						value(
							plain({
								invoice: { ...engineInvoice(UNKNOWN), hold: mark as boolean }
							})
						)
					),
					`hold: ${JSON.stringify(mark)}`
				).to.equal('ERR_BEIGNET_LN_PAYMENT');
		});

		it('is taken at its wire amount when its onion declares more, which the engine then holds against the onion', () => {
			const { value } = setup();
			expect(
				value(
					plain({
						wireAmountMsat: 354_000n,
						hopPayload: { amountToForwardMsat: FACE }
					})
				)
			).to.equal(354_000n);
		});

		it('is taken at its wire amount while the wallet service is not running, which still refuses what it knows', () => {
			const { value } = setup({ ready: () => false });
			expect(value(plain())).to.equal(354_000n);
			expect(codeOf(() => value(htlc({ customRecords: carrying() })))).to.equal(
				'ERR_BEIGNET_LN_NOT_READY'
			);
		});

		it('takes each part of a payment in parts at its wire amount, whatever total the payment declares', () => {
			const { value } = setup();
			const totalMsat = 1_000_000n;
			expect(
				value(
					plain({
						wireAmountMsat: 600_000n,
						hopPayload: { amountToForwardMsat: 600_000n, totalMsat }
					})
				)
			).to.equal(600_000n);
			expect(
				value(
					plain({
						htlcId: 1n,
						wireAmountMsat: 400_000n,
						hopPayload: { amountToForwardMsat: 400_000n, totalMsat },
						acceptedHtlcs: [
							{
								channelId: Buffer.alloc(32, 1),
								htlcId: 0n,
								amountMsat: 600_000n
							}
						]
					})
				)
			).to.equal(400_000n);
		});

		it('is taken at its wire amount with records of the peer that are none of the asset ones', () => {
			const { value } = setup();
			for (const type of [65542n, 65551n, 70_000n])
				expect(
					value(
						plain({
							customRecords: new Map([[type, Buffer.from('01', 'hex')]])
						})
					),
					`record ${type}`
				).to.equal(354_000n);
		});

		it("is refused with lnd's no-op record, which would move no bitcoin when it settles, and left alone with it over an ordinary channel", () => {
			const { value } = setup();
			for (const customRecords of [
				new Map([[NO_OP, Buffer.alloc(0)]]),
				new Map([
					[NO_OP, Buffer.alloc(0)],
					[65551n, Buffer.from('01', 'hex')]
				])
			]) {
				expect(codeOf(() => value(plain({ customRecords })))).to.equal(
					'ERR_BEIGNET_LN_PAYMENT'
				);
				expect(
					value(plain({ state: ordinaryChannel, customRecords }))
				).to.equal(undefined);
			}
		});

		it('leaves the other HTLCs as it answered them before', () => {
			const { value } = setup();
			// Over an ordinary channel, whatever invoice the engine has.
			for (const invoice of [engineInvoice(), engineInvoice(UNKNOWN, true)])
				expect(value(plain({ state: ordinaryChannel, invoice }))).to.equal(
					undefined
				);
			// Over an asset channel for a hash the engine has no invoice of, a
			// keysend among them, whose preimage travels in the onion's records.
			const keysend = {
				customRecords: new Map([[5482373484, Buffer.alloc(32, 7)]])
			} as IAuxiliaryIncomingHtlc['hopPayload'];
			for (const hopPayload of [{}, keysend])
				expect(value(htlc({ paymentHash: UNKNOWN, hopPayload }))).to.equal(
					undefined
				);
			// One the engine would forward is no final hop's.
			expect(value(plain({ isFinalHop: false }))).to.equal(undefined);
			// One with asset records, by its records.
			expect(
				codeOf(() => value(plain({ customRecords: carrying() })))
			).to.equal('ERR_LIGHTNING_INVALID_INVOICE');
			expect(
				value(htlc({ customRecords: carrying(), invoice: engineInvoice(HASH) }))
			).to.equal(FACE);
		});

		it("still refuses Bitcoin for an asset invoice's hash, its record kept or gone, though the engine has the invoice", () => {
			const { value } = setup();
			for (const state of [assetChannel, ordinaryChannel])
				for (const over of [
					{},
					{ invoice: engineInvoice(HASH, true) },
					{
						wireAmountMsat: FACE / 2n,
						hopPayload: { amountToForwardMsat: FACE / 2n, totalMsat: FACE }
					}
				])
					expect(
						codeOf(() =>
							value(htlc({ state, invoice: engineInvoice(HASH), ...over }))
						)
					).to.equal('ERR_BEIGNET_LN_PAYMENT');
			let now = 100n;
			const made = setup({ now: () => now, invoiceRetentionSeconds: 0 });
			made.payments.bind(fakeNode() as never);
			now = 200n;
			made.payments.reconcileReservations();
			expect(made.payments.invoices.get(HASH)).to.equal(undefined);
			for (const state of [assetChannel, ordinaryChannel])
				expect(
					codeOf(() =>
						made.value(htlc({ state, invoice: engineInvoice(HASH) }))
					)
				).to.equal('ERR_BEIGNET_LN_INVOICE_EXPIRED');
			made.payments.close();
		});

		it('is refused while the rows cannot be read, for an asset invoice or not', () => {
			const { value, backend } = setup();
			for (const broken of ['transaction', 'get'] as const) {
				backend.broken = broken;
				for (const paymentHash of [HASH, UNKNOWN])
					expect(
						codeOf(() =>
							value(htlc({ paymentHash, invoice: engineInvoice(paymentHash) }))
						),
						`${broken}, ${paymentHash === HASH ? 'an asset invoice' : 'not one'}`
					).to.equal('ERR_LIGHTNING_STORAGE');
			}
			backend.broken = undefined;
			expect(value(htlc({ paymentHash: UNKNOWN }))).to.equal(undefined);
		});

		it('is taken at its wire amount for a BOLT 12 invoice of the engine while the row of an asset invoice being made stands, which is never matched to that invoice', () => {
			const { value, payments, backend } = setup();
			const node = fakeNode();
			// The engine keeps a BOLT 12 invoice, made for an offer, with an
			// empty bolt11.
			node.invoices.set(UNKNOWN.toString('hex'), {
				bolt11: '',
				description: 'offer',
				amountMsat: FACE,
				preimage: Buffer.alloc(32, 1),
				bolt12: true
			});
			payments.bind(node as never);
			const offered = plain({
				invoice: {
					paymentHash: UNKNOWN.toString('hex'),
					bolt11: '',
					bolt12: true
				} as NonNullable<IAuxiliaryIncomingHtlc['invoice']>
			});
			expect(value(offered)).to.equal(354_000n);
			// The row written before the engine was asked for an asset
			// invoice, left over when the engine made nothing.
			const quoteId = '09'.repeat(32);
			const making = 'ln/tap/channel/v1/invoice-making/' + quoteId;
			backend.rows.set(
				making,
				JSON.stringify({
					peer: KEY.toString('hex'),
					quoteId,
					scid: '00'.repeat(8),
					asset: { assetId: ASSET.toString('hex') },
					amount: '250',
					milliSatoshi: '250000',
					expiresAt: '1000',
					rate: { coefficient: '100000000', scale: 0 }
				})
			);
			expect(value(offered)).to.equal(354_000n);
			expect(value({ ...offered, state: ordinaryChannel })).to.equal(undefined);
			expect(backend.rows.has(making)).to.equal(true);
			payments.close();
		});
	});
});
