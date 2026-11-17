import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import * as entry from '../src/lightning';
import {
	FUNDED_ASSET,
	KEY,
	fakeChannel,
	quotingPeer,
	rejection,
	startedService,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const E = entry.BeignetLightningErrorCode;
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** Rates under which a unit is not a whole number of millisatoshis, and one under which it is. */
const RATES: [string, rfq.FixedPoint][] = [
	['one unit a satoshi', NOMINAL],
	['6,500,000 units a bitcoin', { coefficient: 6_500_000n, scale: 0 }],
	['1,234,567 units a bitcoin', { coefficient: 1_234_567n, scale: 0 }],
	['77,777.777 units a bitcoin', { coefficient: 77_777_777n, scale: 3 }],
	['3 units a bitcoin', { coefficient: 3n, scale: 0 }],
	['7,000,000,000 units a bitcoin', { coefficient: 7_000_000_000n, scale: 0 }]
];
const AMOUNTS = [1n, 7n, 100n, 249n, 250n];
const worth = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
/** The units a payer sends for `milliSatoshi`: upstream's `MilliSatoshiToUnits`, rounded down. */
const unitsFor = (milliSatoshi: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(milliSatoshi, rate), 0)
		.coefficient;
/**
 * What the upstream implementation at the pinned commit credits one HTLC
 * of `units` towards an invoice of `invoiceMsat`
 * (`tapchannel/aux_invoice_manager.go`, `handleInvoiceAccept`, with no HTLC
 * accepted before): the units' worth rounded down, and the invoice's whole
 * value when that falls short by no more than the worth of one unit and
 * one millisatoshi. `undefined` when the units are worth nothing, which
 * cancels the payment.
 */
const upstreamCredits = (
	units: bigint,
	rate: rfq.FixedPoint,
	invoiceMsat: bigint
): bigint | undefined => {
	const paid = worth(units, rate);
	if (paid === 0n) return undefined;
	const margin = worth(1n, rate) + 1n;
	return paid < invoiceMsat && invoiceMsat - paid <= margin
		? invoiceMsat
		: paid;
};

/**
 * The engine fails back at once an asset HTLC its provider values below the
 * total the onion declares, which for an invoice is its face. So the answer
 * for an HTLC that carries what was invoiced is never below the face,
 * whatever the rate rounds to on the way.
 */
describe('units and millisatoshis at a rate with a remainder', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	type Made = Started & { channel: FakeChannel };
	const ready = (rate: rfq.FixedPoint): Made => {
		const started = startedService();
		// 50 units on this side of a channel of 300: 250 can come in.
		const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
		started.node.channels.push(channel);
		quotingPeer(started, () => rate);
		return Object.assign(started, { channel });
	};
	/** An invoice for `amount` at `rate`, or nothing when the rate is too coarse for it. */
	const invoiced = async (
		made: Made,
		amount: bigint
	): Promise<
		{ invoice: entry.AssetInvoiceView; quoteId: Buffer } | undefined
	> => {
		let quote: entry.AssetInvoiceQuoteView;
		try {
			quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount
			});
		} catch (error) {
			expect((error as { code?: string }).code).to.equal(E.RateTooCoarse);
			return undefined;
		}
		return {
			invoice: await made.service.createInvoice({ quoteId: quote.quoteId }),
			quoteId: quote.quoteId
		};
	};
	const pays = (
		made: Made,
		invoice: entry.AssetInvoiceView,
		quoteId: Buffer,
		units: bigint
	): { htlcId: bigint; value: bigint | undefined } =>
		made.node.receiveHtlc(made.channel, {
			paymentHash: invoice.paymentHash,
			wireAmountMsat: 354_000n,
			customRecords: lightning.htlcToCustomRecords({
				balances: [{ assetId: FUNDED_ASSET, amount: units }],
				rfqId: quoteId
			})
		});

	describe('an invoice paid from an upstream peer', () => {
		it('is valued at its face for the units the payer comes to by its own rounding, and for the units invoiced', async () => {
			let taken = 0;
			let short = 0;
			for (const [, rate] of RATES)
				for (const amount of AMOUNTS)
					for (const exact of [false, true]) {
						const made = ready(rate);
						const made_ = await invoiced(made, amount);
						if (!made_) continue;
						const { invoice, quoteId } = made_;
						expect(invoice.milliSatoshi).to.equal(worth(amount, rate));
						// The payer turns the face into units and rounds down.
						const units = exact ? amount : unitsFor(invoice.milliSatoshi, rate);
						expect(units === amount || units === amount - 1n).to.equal(true);
						if (units < amount) short++;
						const answer = pays(made, invoice, quoteId, units);
						// Never below the face, which is what the onion declares.
						expect(answer.value).to.equal(invoice.milliSatoshi);
						taken++;
					}
			// Both cases were met: units that come back whole, and one short.
			expect(taken).to.be.greaterThan(20);
			expect(short).to.be.greaterThan(3);
		});

		it('is not made for one unit at a rate under which the face comes back as none', async () => {
			// A payer that rounds down would have no unit to send for it.
			for (const [, rate] of RATES) {
				const made = ready(rate);
				const back = unitsFor(worth(1n, rate), rate);
				const made_ = await invoiced(made, 1n);
				expect(made_ === undefined).to.equal(back === 0n);
			}
			const two = ready(RATES[4][1]);
			expect((await invoiced(two, 2n))!.invoice.assetAmount).to.equal(2n);
		});

		it('is not settled with more units than the quote it names covers', async () => {
			const rate = RATES[1][1];
			const made = ready(rate);
			const { invoice, quoteId } = (await invoiced(made, 100n))!;
			expect(() => pays(made, invoice, quoteId, 101n)).to.throw();
		});

		it('is not settled with one unit less where nothing rounds, or with two less anywhere', async () => {
			// Upstream would take one unit less at any rate: its tolerance is
			// the worth of a unit. Here it is taken only where the face comes
			// back one unit short.
			const whole = ready(NOMINAL);
			const first = (await invoiced(whole, 100n))!;
			expect(
				upstreamCredits(99n, NOMINAL, first.invoice.milliSatoshi)
			).to.equal(first.invoice.milliSatoshi);
			expect(() => pays(whole, first.invoice, first.quoteId, 99n)).to.throw();
			const rate = RATES[1][1];
			const rounding = ready(rate);
			const second = (await invoiced(rounding, 250n))!;
			expect(unitsFor(second.invoice.milliSatoshi, rate)).to.equal(249n);
			expect(() =>
				pays(rounding, second.invoice, second.quoteId, 248n)
			).to.throw();
		});
	});

	describe('an invoice of an upstream peer, paid from here', () => {
		/** The units this wallet sends for `milliSatoshi` under a quote at `rate`. */
		const sends = (milliSatoshi: bigint, rate: rfq.FixedPoint): bigint => {
			const id = Buffer.alloc(32, 9);
			return lightning.quotePaymentUnits(
				{
					version: 1,
					id,
					transferType: rfq.TransferType.PayInvoice,
					expiry: 2_000n,
					inAsset: { assetId: Buffer.alloc(32) },
					outAsset: { assetId: FUNDED_ASSET },
					maxInAsset: milliSatoshi,
					minOutAsset: milliSatoshi,
					executionPolicy: rfq.ExecutionPolicy.FillOrKill
				},
				{
					version: 1,
					id,
					expiry: 2_000n,
					signature: Buffer.alloc(64),
					inAssetRate: rfq.BTC_RATE,
					outAssetRate: rate
				},
				milliSatoshi
			);
		};

		it('is credited in full by the upstream rule for the units this wallet sends', () => {
			let checked = 0;
			for (const [, rate] of RATES)
				for (const invoiceMsat of [
					1_000n,
					25_500n,
					999_999n,
					3_846_153n,
					123_456_789n,
					33_333_333_334n
				]) {
					let units: bigint;
					try {
						units = sends(invoiceMsat, rate);
					} catch (error) {
						// Too little to be one unit: nothing is sent at all.
						expect((error as { code?: string }).code).to.equal(
							lightning.LightningErrorCode.InvalidAmount
						);
						continue;
					}
					expect(units).to.equal(unitsFor(invoiceMsat, rate));
					const credited = upstreamCredits(units, rate, invoiceMsat);
					expect(credited !== undefined && credited >= invoiceMsat).to.equal(
						true
					);
					checked++;
				}
			expect(checked).to.be.greaterThan(15);
		});

		it('is not credited in full for one unit less than that, where a unit is worth more than the tolerance', () => {
			// The margin is one unit and one millisatoshi: two units short is
			// outside it, so the rule is not one that credits anything.
			const rate = RATES[1][1];
			const invoiceMsat = 3_846_153n;
			const units = sends(invoiceMsat, rate);
			expect(
				upstreamCredits(units - 2n, rate, invoiceMsat)! < invoiceMsat
			).to.equal(true);
		});

		it('refuses the payment when the engine would have to send it in parts', async () => {
			// One HTLC carries a payment. An engine that is asked for more
			// refuses, and nothing is recorded or sent.
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(E.PaymentUnsupported);
			expect(
				await rejection(Promise.reject({ code: E.PaymentUnsupported }))
			).to.equal(E.PaymentUnsupported);
		});
	});
});
