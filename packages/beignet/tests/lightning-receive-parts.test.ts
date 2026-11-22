import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import type * as entry from '../src/lightning';
import type {
	AssetHtlcOutcome,
	AssetPayments
} from '../src/lightning-payments';
import {
	codeOf,
	fakeChannel,
	FUNDED_ASSET,
	innards,
	KEY,
	quotingPeer,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ROWS = 'tap/ln/tap/channel/v1/';
/** One unit a satoshi, as two user wallets agree: a unit is worth far less than a carrier. */
const NOMINAL: rfq.FixedPoint = { coefficient: 100_000_000n, scale: 0 };
/** 6,500,000 units a bitcoin: a part a payer sends by its millisatoshis can come to a unit less. */
const ROUNDING: rfq.FixedPoint = { coefficient: 6_500_000n, scale: 0 };
/** 300,000 units a bitcoin: a unit is worth 333,333 msat, still under a carrier. */
const DEAR: rfq.FixedPoint = { coefficient: 300_000n, scale: 0 };
/** 281,690 units a bitcoin: a unit is worth 355,000 msat, the carrier of the channels here. */
const AT_CARRIER: rfq.FixedPoint = { coefficient: 281_690n, scale: 0 };
/** One unit more a bitcoin: a unit is worth 354,998 msat, under the carrier. */
const UNDER_CARRIER: rfq.FixedPoint = { coefficient: 281_691n, scale: 0 };
const { Feature } = native.features;

/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
/** Whether an invoice offers basic_mpp: whether a payer may split its payment. */
const offersParts = (bolt11: string): boolean =>
	native.invoice.decode(bolt11).featureBits?.hasFeature(Feature.BASIC_MPP) ===
	true;
const worth = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
/** The units `milliSatoshi` come to at `rate`, rounded down as the protocol rounds. */
const unitsFor = (milliSatoshi: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(milliSatoshi, rate), 0)
		.coefficient;
const carrying = (units: bigint, quoteId: Buffer): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({
		balances: [{ assetId: FUNDED_ASSET, amount: units }],
		rfqId: quoteId
	}) as Map<bigint, Buffer>;

type InvoiceEvent = Extract<entry.AssetLightningEvent, { type: 'invoice' }>;

/**
 * Invoices made for real, by the service, the payments and the books of
 * the library, over the fake node, which makes each invoice by the
 * engine's rule for basic_mpp and collects the parts of a payment as the
 * engine does: each part valued by the provider, the set settled once the
 * values reach the total the payer declared.
 */
describe('an asset invoice that a payer may pay in parts', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	type Made = Started & { channel: FakeChannel };
	/** A wallet with a channel of 300 units, 50 on its side, whose peer quotes at `rate`. */
	const ready = (rate: rfq.FixedPoint = NOMINAL): Made => {
		const started = startedService();
		const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
		started.node.channels.push(channel);
		quotingPeer(started, () => rate);
		return Object.assign(started, { channel });
	};
	/** An invoice of the service for `amount`, under a quote of the peer. */
	const invoiced = async (
		made: Made,
		amount = 250n
	): Promise<{
		quote: entry.AssetInvoiceQuoteView;
		invoice: entry.AssetInvoiceView;
	}> => {
		const quote = await made.service.quoteInvoice({
			asset: { assetId: FUNDED_ASSET },
			amount
		});
		return {
			quote,
			invoice: await made.service.createInvoice({ quoteId: quote.quoteId })
		};
	};
	/**
	 * A part of the peer's payment of `invoice`: an HTLC that carries
	 * `units` under the quote, whose onion declares that it delivers
	 * `declared` of `total`.
	 */
	const part = (
		made: Made,
		invoice: entry.AssetInvoiceView,
		quoteId: Buffer,
		units: bigint,
		declared: bigint,
		total = invoice.milliSatoshi
	): { htlcId: bigint; value: bigint | undefined } =>
		made.node.receiveHtlc(made.channel, {
			paymentHash: invoice.paymentHash,
			wireAmountMsat: 355_000n,
			customRecords: carrying(units, quoteId),
			declaredMsat: declared,
			totalMsat: total
		});
	/** The reservations under a quote of the peer, as the book keeps them. */
	const reservations = (
		made: Made,
		quoteId: Buffer
	): lightning.QuoteReservation[] =>
		new lightning.QuoteBook(made.store, {
			now: (): bigint => made.clock.now
		}).get(KEY, quoteId)?.reservations ?? [];
	const invoiceEvents = (made: Made): InvoiceEvent[] =>
		made.events.filter(
			(event): event is InvoiceEvent => event.type === 'invoice'
		);
	const paymentsOf = (made: Made): AssetPayments =>
		innards(made.service).payments as unknown as AssetPayments;

	describe('what the invoice offers', () => {
		it('offers basic_mpp by default, asks the engine with assetInvoice {} alone, says so in the view and the result, and keeps nothing new for it', async () => {
			const made = ready();
			const { invoice } = await invoiced(made);
			expect(offersParts(invoice.bolt11)).to.equal(true);
			expect(made.node.invoiceCalls).to.have.length(1);
			expect(made.node.invoiceCalls[0].assetInvoice).to.deep.equal({});
			expect(invoice.inParts).to.equal(true);
			// The payments object says the same of the invoice it makes.
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 100n
			});
			const result = await paymentsOf(made).createInvoice({
				peer: KEY,
				asset: { assetId: FUNDED_ASSET },
				amount: 100n,
				quoteId: quote.quoteId
			});
			expect(made.node.invoiceCalls[1].assetInvoice).to.deep.equal({});
			expect(offersParts(result.bolt11)).to.equal(true);
			expect(result.inParts).to.equal(true);
			// What the invoice offers is read from its string: no row keeps it.
			expect(
				[...made.backend.rows.values()].some((row) => row.includes('inParts'))
			).to.equal(false);
		});

		it('offers no basic_mpp when the caller passes inParts: false, and asks the engine with { inParts: false } alone', async () => {
			const made = ready();
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId,
				inParts: false
			});
			expect(made.node.invoiceCalls[0].assetInvoice).to.deep.equal({
				inParts: false
			});
			expect(offersParts(invoice.bolt11)).to.equal(false);
			expect(invoice.inParts).to.equal(false);
			// And through the payments object's own call.
			const other = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 100n
			});
			const result = await paymentsOf(made).createInvoice({
				peer: KEY,
				asset: { assetId: FUNDED_ASSET },
				amount: 100n,
				quoteId: other.quoteId,
				inParts: false
			});
			expect(made.node.invoiceCalls[1].assetInvoice).to.deep.equal({
				inParts: false
			});
			expect(offersParts(result.bolt11)).to.equal(false);
			expect(result.inParts).to.equal(false);
		});

		it("offers no basic_mpp for an asset whose unit at the quote's rate is worth at least the carrier of the channel, and does for one worth less", async () => {
			// One unit is worth the carrier exactly at this rate.
			expect(worth(1n, AT_CARRIER)).to.equal(355_000n);
			const coarse = ready(AT_CARRIER);
			expect(coarse.service.channels()[0].carrierSatoshis).to.equal(355n);
			const { invoice } = await invoiced(coarse, 10n);
			expect(coarse.node.invoiceCalls[0].assetInvoice).to.deep.equal({
				inParts: false
			});
			expect(offersParts(invoice.bolt11)).to.equal(false);
			expect(invoice.inParts).to.equal(false);
			// Two millisatoshis less a unit, and the invoice offers parts.
			expect(worth(1n, UNDER_CARRIER)).to.equal(354_998n);
			const fine = ready(UNDER_CARRIER);
			const offered = await invoiced(fine, 10n);
			expect(fine.node.invoiceCalls[0].assetInvoice).to.deep.equal({});
			expect(offersParts(offered.invoice.bolt11)).to.equal(true);
			expect(offered.invoice.inParts).to.equal(true);
		});

		it('says whether the invoice offers parts from the string the engine returned, not from what it asked', async () => {
			const made = ready();
			// The peer takes one HTLC at a time on the only channel: the
			// engine offers no basic_mpp, whatever it was asked.
			(
				made.channel.state.remoteConfig as { maxAcceptedHtlcs: number }
			).maxAcceptedHtlcs = 1;
			const { invoice } = await invoiced(made);
			expect(made.node.invoiceCalls[0].assetInvoice).to.deep.equal({});
			expect(offersParts(invoice.bolt11)).to.equal(false);
			expect(invoice.inParts).to.equal(false);
		});

		it('refuses an inParts that is not a boolean with ERR_BEIGNET_LN_INVALID before anything is kept, and the quote makes the invoice after', async () => {
			const made = ready();
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			for (const inParts of ['false', 0, null])
				expect(
					await rejection(
						made.service.createInvoice({
							quoteId: quote.quoteId,
							inParts: inParts as never
						})
					),
					String(inParts)
				).to.equal('ERR_BEIGNET_LN_INVALID');
			expect(made.node.invoiceCalls).to.deep.equal([]);
			expect(made.node.invoices.size).to.equal(0);
			expect(
				[...made.backend.rows.keys()].filter((key) =>
					key.startsWith(ROWS + 'invoice-making/')
				)
			).to.deep.equal([]);
			expect(made.service.invoices()).to.deep.equal([]);
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId
			});
			expect(invoice.assetAmount).to.equal(250n);
		});
	});

	describe('what each part is worth', () => {
		it('completes a set of two parts and a set of three under one quote, each part valued at its declared amount and carrying the units it comes to, rounded down', async () => {
			for (const declared of [
				[2_000_000n, 1_846_153n],
				[1_282_051n, 1_282_051n, 1_282_051n]
			]) {
				const made = ready(ROUNDING);
				const { quote, invoice } = await invoiced(made);
				expect(invoice.milliSatoshi).to.equal(3_846_153n);
				// Every part comes to a unit less than it declares, or none.
				const units = declared.map((amount) => unitsFor(amount, ROUNDING));
				expect(units).to.deep.equal(
					declared.length === 2 ? [130n, 119n] : [83n, 83n, 83n]
				);
				const values = declared.map(
					(amount, index) =>
						part(made, invoice, quote.quoteId, units[index], amount).value
				);
				expect(values).to.deep.equal(declared);
				await settle();
				// Under the invoiced amount by up to one unit for each part:
				// here by one.
				expect(made.service.invoices()[0]).to.include({
					status: 'paid',
					assetAmount: 250n,
					receivedAssetAmount: 249n
				});
				expect(
					reservations(made, quote.quoteId).map((reservation) => [
						reservation.assetAmount,
						reservation.state
					])
				).to.deep.equal(units.map((count) => [String(count), 'settled']));
				expect(made.errors).to.deep.equal([]);
				expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			}
		});

		it('can leave the invoice a whole unit short for each HTLC that paid it, since the face rounds down and so does each part', async () => {
			const made = ready(ROUNDING);
			const { quote, invoice } = await invoiced(made, 4n);
			// The face of 4 units comes back as 3, and each half of it as 1.
			expect(invoice.milliSatoshi).to.equal(61_538n);
			expect(unitsFor(invoice.milliSatoshi, ROUNDING)).to.equal(3n);
			expect(unitsFor(30_769n, ROUNDING)).to.equal(1n);
			const values = [
				part(made, invoice, quote.quoteId, 1n, 30_769n).value,
				part(made, invoice, quote.quoteId, 1n, 30_769n).value
			];
			expect(values).to.deep.equal([30_769n, 30_769n]);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				assetAmount: 4n,
				receivedAssetAmount: 2n
			});
			expect(made.errors).to.deep.equal([]);
		});

		it('says each settled part as an invoice event of its own, with what had been received by then', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			part(made, invoice, quote.quoteId, 100n, 100_000n);
			part(made, invoice, quote.quoteId, 100n, 100_000n);
			// Nothing is settled before the values reach the total.
			await settle();
			expect(invoiceEvents(made)).to.deep.equal([]);
			expect(made.service.invoices()[0]).to.include({
				status: 'open',
				receivedAssetAmount: 0n
			});
			part(made, invoice, quote.quoteId, 50n, 50_000n);
			await settle();
			const said = invoiceEvents(made);
			expect(
				said.map((event) => [event.status, event.receivedAssetAmount])
			).to.deep.equal([
				['paid', 100n],
				['paid', 200n],
				['paid', 250n]
			]);
			expect(
				said.every(
					(event) =>
						event.assetAmount === 250n &&
						event.paymentHash.equals(invoice.paymentHash)
				)
			).to.equal(true);
		});

		it('refuses a part that carries fewer units than its declared amount comes to at the rate, rounded down, and reserves nothing for it', async () => {
			const made = ready(ROUNDING);
			const { quote, invoice } = await invoiced(made);
			// 2,000,000 msat are 130 units at this rate.
			expect(
				codeOf(() => part(made, invoice, quote.quoteId, 129n, 2_000_000n))
			).to.be.a('string');
			expect(reservations(made, quote.quoteId)).to.deep.equal([]);
			expect(
				part(made, invoice, quote.quoteId, 130n, 2_000_000n).value
			).to.equal(2_000_000n);
		});

		it('never lets parts of 3, 2 and 2 units pay a 10-unit invoice: each is worth at most what its own units cover', async () => {
			const made = ready(DEAR);
			const { quote, invoice } = await invoiced(made, 10n);
			expect(invoice.milliSatoshi).to.equal(3_333_333n);
			expect(offersParts(invoice.bolt11)).to.equal(true);
			// 3 units cover a declared amount up to 1,333,333 msat, and 2 one
			// up to 999,999: a millisatoshi more is a unit more.
			expect(unitsFor(1_333_333n, DEAR)).to.equal(3n);
			expect(unitsFor(1_333_334n, DEAR)).to.equal(4n);
			expect(unitsFor(999_999n, DEAR)).to.equal(2n);
			expect(unitsFor(1_000_000n, DEAR)).to.equal(3n);
			expect(
				codeOf(() => part(made, invoice, quote.quoteId, 3n, 1_333_334n))
			).to.be.a('string');
			expect(
				codeOf(() => part(made, invoice, quote.quoteId, 2n, 1_000_000n))
			).to.be.a('string');
			const values = [
				part(made, invoice, quote.quoteId, 3n, 1_333_333n).value,
				part(made, invoice, quote.quoteId, 2n, 999_999n).value,
				part(made, invoice, quote.quoteId, 2n, 999_999n).value
			];
			expect(values).to.deep.equal([1_333_333n, 999_999n, 999_999n]);
			// Two millisatoshis short of the total: the set never completes.
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'open',
				receivedAssetAmount: 0n
			});
			expect(invoiceEvents(made)).to.deep.equal([]);
			expect(
				reservations(made, quote.quoteId).map((reservation) => [
					reservation.assetAmount,
					reservation.state
				])
			).to.deep.equal([
				['3', 'reserved'],
				['2', 'reserved'],
				['2', 'reserved']
			]);
		});

		it('refuses an HTLC that declares no amount or nothing, even one that carries every unit, and reserves nothing', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const value = made.node.hooks!.valueIncomingHtlc!;
			const context = made.node.incomingContext(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 355_000n,
				customRecords: carrying(250n, quote.quoteId),
				htlcId: 7n
			});
			// The engine's record of the invoice goes with the HTLC.
			expect(context.invoice).to.include({
				bolt11: invoice.bolt11,
				hold: false
			});
			expect(
				codeOf(() => value({ ...context, hopPayload: {} } as never))
			).to.be.a('string');
			expect(
				codeOf(() =>
					value({
						...context,
						hopPayload: { amountToForwardMsat: 0n, totalMsat: 250_000n }
					} as never)
				)
			).to.be.a('string');
			expect(() =>
				made.node.receiveHtlc(made.channel, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: 355_000n,
					customRecords: carrying(250n, quote.quoteId),
					declaredMsat: 0n
				})
			).to.throw();
			expect(reservations(made, quote.quoteId)).to.deep.equal([]);
			// Declaring the face, the same HTLC is taken at it.
			expect(value(context as never)).to.equal(invoice.milliSatoshi);
		});

		it("reads what the invoice offered from the engine's record of it: no record, or a hold invoice, offered nothing", async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const value = made.node.hooks!.valueIncomingHtlc!;
			const context = made.node.incomingContext(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 355_000n,
				customRecords: carrying(100n, quote.quoteId),
				declaredMsat: 100_000n,
				totalMsat: 250_000n,
				htlcId: 9n
			});
			const { invoice: record, ...bare } = context;
			expect(() => value(bare as never)).to.throw('less of the asset');
			expect(() =>
				value({
					...context,
					invoice: { ...(record as object), hold: true }
				} as never)
			).to.throw('less of the asset');
			expect(reservations(made, quote.quoteId)).to.deep.equal([]);
			// The record of an invoice that offered parts: the part is worth
			// what it declares.
			expect(value(context as never)).to.equal(100_000n);
		});

		it('gives the parts of a set asked about again, in the order they came or the reverse, the same values and the same reservations', async () => {
			const made = ready(ROUNDING);
			const { quote, invoice } = await invoiced(made);
			const declared = [2_000_000n, 1_000_000n];
			for (const amount of declared)
				part(made, invoice, quote.quoteId, unitsFor(amount, ROUNDING), amount);
			const before = reservations(made, quote.quoteId);
			expect(
				before.map((reservation) => reservation.assetAmount)
			).to.deep.equal(['130', '65']);
			expect(made.node.recollect(invoice.paymentHash)).to.deep.equal(declared);
			expect(made.node.recollect(invoice.paymentHash, true)).to.deep.equal(
				[...declared].reverse()
			);
			expect(reservations(made, quote.quoteId)).to.deep.equal(before);
			expect(made.errors).to.deep.equal([]);
			// The last part completes the set.
			part(made, invoice, quote.quoteId, 54n, 846_153n);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 249n
			});
		});

		it('values a set the engine collects again while the service is down, refuses a new part until it is back, and completes the set after', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			part(made, invoice, quote.quoteId, 100n, 100_000n);
			part(made, invoice, quote.quoteId, 100n, 100_000n);
			made.service.close();
			// The node restarted: it collects the set again as the channel
			// comes back, before the service is started.
			expect(made.node.recollect(invoice.paymentHash)).to.deep.equal([
				100_000n,
				100_000n
			]);
			expect(
				codeOf(() => part(made, invoice, quote.quoteId, 50n, 50_000n))
			).to.equal('ERR_BEIGNET_LN_NOT_READY');
			expect(reservations(made, quote.quoteId)).to.have.length(2);
			const service = made.host.start(made.wallet, {
				fetchProvenance: async (): Promise<never> => {
					throw new Error('not reached in this test');
				},
				now: (): bigint => made.clock.now
			});
			part(made, invoice, quote.quoteId, 50n, 50_000n);
			await settle();
			expect(service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
			service.close();
		});

		it("refuses a part past the quote's fill, and reserves nothing for it", async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			part(made, invoice, quote.quoteId, 150n, 150_000n);
			// More units than it declares: with the 150 reserved, past 250.
			expect(
				codeOf(() => part(made, invoice, quote.quoteId, 150n, 100_000n))
			).to.equal('ERR_LIGHTNING_QUOTE_EXHAUSTED');
			expect(
				reservations(made, quote.quoteId).map(
					(reservation) => reservation.assetAmount
				)
			).to.deep.equal(['150']);
			part(made, invoice, quote.quoteId, 100n, 100_000n);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});

		it('keeps the one-HTLC check for an invoice that did not offer parts: a part is refused, and one HTLC with every unit is taken', async () => {
			const made = ready();
			const quote = await made.service.quoteInvoice({
				asset: { assetId: FUNDED_ASSET },
				amount: 250n
			});
			const invoice = await made.service.createInvoice({
				quoteId: quote.quoteId,
				inParts: false
			});
			expect(offersParts(invoice.bolt11)).to.equal(false);
			expect(() => part(made, invoice, quote.quoteId, 100n, 100_000n)).to.throw(
				'less of the asset'
			);
			// What the onion declares does not lower what one HTLC carries.
			expect(() =>
				made.node.receiveHtlc(made.channel, {
					paymentHash: invoice.paymentHash,
					wireAmountMsat: 355_000n,
					customRecords: carrying(249n, quote.quoteId),
					declaredMsat: 249_000n
				})
			).to.throw('less of the asset');
			expect(reservations(made, quote.quoteId)).to.deep.equal([]);
			const { htlcId, value } = made.node.receiveHtlc(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 355_000n,
				customRecords: carrying(250n, quote.quoteId)
			});
			expect(value).to.equal(invoice.milliSatoshi);
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
		});
	});

	describe('a part lost on the chain', () => {
		/** An invoice of 250 units paid in two parts, of 150 and 100 units, settled. */
		const paidInTwo = async (
			made: Made
		): Promise<{
			quoteId: Buffer;
			invoice: entry.AssetInvoiceView;
			first: bigint;
			second: bigint;
		}> => {
			const { quote, invoice } = await invoiced(made);
			const first = part(made, invoice, quote.quoteId, 150n, 150_000n);
			const second = part(made, invoice, quote.quoteId, 100n, 100_000n);
			await settle();
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				receivedAssetAmount: 250n
			});
			return {
				quoteId: quote.quoteId,
				invoice,
				first: first.htlcId,
				second: second.htlcId
			};
		};
		/** What the received row of an invoice holds, by HTLC. */
		const receivedRow = (
			made: Made,
			invoice: entry.AssetInvoiceView
		): Record<string, string> => {
			const raw = made.backend.rows.get(
				ROWS + 'received/' + invoice.paymentHash.toString('hex')
			);
			return raw === undefined ? {} : JSON.parse(raw);
		};
		/**
		 * The rows that name the invoice's payment hash other than its record,
		 * its received row and a row of an invoice that is gone: where a part
		 * lost on the chain is kept.
		 */
		const lostRows = (
			made: Made,
			invoice: entry.AssetInvoiceView
		): string[] => {
			const hash = invoice.paymentHash.toString('hex');
			return [...made.backend.rows]
				.filter(
					([key]) =>
						key.includes(hash) &&
						key !== ROWS + 'received/' + hash &&
						!key.includes('lightning/invoice/') &&
						!key.startsWith(ROWS + 'invoice-gone/')
				)
				.map(([, value]) => value);
		};
		/** What the payments object says of each HTLC's end, as it says it. */
		const watch = (made: Made): AssetHtlcOutcome[] => {
			const options = (
				paymentsOf(made) as unknown as {
					options: { onHtlc?: (outcome: AssetHtlcOutcome) => void };
				}
			).options;
			const told: AssetHtlcOutcome[] = [];
			const onHtlc = options.onHtlc;
			options.onHtlc = (outcome): void => {
				told.push(outcome);
				onHtlc?.(outcome);
			};
			return told;
		};
		const said = (made: Made): [string, bigint][] =>
			invoiceEvents(made).map((event) => [
				event.status,
				event.receivedAssetAmount
			]);

		it('takes a part lost after the commit out of the received row into a lost row of its own, leaves its reservation settled, and still reads paid with what stays received', async () => {
			const made = ready();
			const { quoteId, invoice, first, second } = await paidInTwo(made);
			const told = watch(made);
			const channel = made.channel.info.channelId.toString('hex');
			made.node.loseReceived(made.channel, second);
			await settle();
			// The received row keeps the part that stays, as a library before
			// this change reads it.
			expect(receivedRow(made, invoice)).to.deep.equal({
				[`${channel}:${first}`]: '150'
			});
			const lost = lostRows(made, invoice);
			expect(lost).to.have.length(1);
			expect(lost[0]).to.include(channel).and.to.include('100');
			// Its reservation stays settled, and nothing is taken as unmatched.
			expect(
				reservations(made, quoteId).map((reservation) => [
					reservation.assetAmount,
					reservation.state
				])
			).to.deep.equal([
				['150', 'settled'],
				['100', 'settled']
			]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
			expect(made.service.invoices()[0]).to.include({
				status: 'paid',
				assetAmount: 250n,
				receivedAssetAmount: 150n
			});
			expect(paymentsOf(made).listInvoices()[0]).to.include({
				status: 'settled',
				received: 150n
			});
			// Said as a loss, with the lowered figure.
			expect(said(made)).to.deep.equal([
				['paid', 150n],
				['paid', 250n],
				['lost', 150n]
			]);
			expect(
				invoiceEvents(made)[2].paymentHash.equals(invoice.paymentHash)
			).to.equal(true);
			expect(
				told.map((outcome) => [
					outcome.direction,
					outcome.outcome,
					outcome.assetAmount,
					outcome.lost
				])
			).to.deep.equal([['received', 'failed', 100n, true]]);
		});

		it('reads lost, never open, once every part is lost, at both layers, and says each loss', async () => {
			const made = ready();
			const { invoice, first, second } = await paidInTwo(made);
			const channel = made.channel.info.channelId.toString('hex');
			made.node.loseReceived(made.channel, second);
			made.node.loseReceived(made.channel, first);
			await settle();
			expect(receivedRow(made, invoice)).to.deep.equal({});
			const lost = lostRows(made, invoice);
			expect(lost).to.have.length(1);
			expect(lost[0])
				.to.include(`${channel}`)
				.and.to.include('150')
				.and.to.include('100');
			expect(made.service.invoices()[0]).to.include({
				status: 'lost',
				assetAmount: 250n,
				receivedAssetAmount: 0n
			});
			expect(paymentsOf(made).listInvoices()[0]).to.include({
				status: 'lost',
				received: 0n
			});
			expect(said(made)).to.deep.equal([
				['paid', 150n],
				['paid', 250n],
				['lost', 150n],
				['lost', 0n]
			]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
		});

		it('takes a single HTLC lost the same way after it settled: the invoice reads lost, its reservation settled, nothing unmatched', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.node.receiveHtlc(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 355_000n,
				customRecords: carrying(250n, quote.quoteId)
			});
			made.node.settleReceived(made.channel, htlcId);
			await settle();
			const told = watch(made);
			made.node.loseReceived(made.channel, htlcId);
			await settle();
			expect(receivedRow(made, invoice)).to.deep.equal({});
			const lost = lostRows(made, invoice);
			expect(lost).to.have.length(1);
			expect(lost[0]).to.include('250');
			expect(
				reservations(made, quote.quoteId).map((reservation) => [
					reservation.assetAmount,
					reservation.state
				])
			).to.deep.equal([['250', 'settled']]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
			expect(made.service.invoices()[0]).to.include({
				status: 'lost',
				receivedAssetAmount: 0n
			});
			expect(said(made)).to.deep.equal([
				['paid', 250n],
				['lost', 0n]
			]);
			expect(told.map((outcome) => outcome.lost)).to.deep.equal([true]);
		});

		it('takes an HTLC lost before the engine said it settled: its reservation ends failed, nothing was counted, and the invoice reads lost', async () => {
			const made = ready();
			const { quote, invoice } = await invoiced(made);
			const { htlcId } = made.node.receiveHtlc(made.channel, {
				paymentHash: invoice.paymentHash,
				wireAmountMsat: 355_000n,
				customRecords: carrying(250n, quote.quoteId)
			});
			// The node signed its claim on the chain, and the payer took the
			// output back.
			made.node.loseReceived(made.channel, htlcId);
			await settle();
			expect(receivedRow(made, invoice)).to.deep.equal({});
			const lost = lostRows(made, invoice);
			expect(lost).to.have.length(1);
			expect(lost[0]).to.include('250');
			expect(
				reservations(made, quote.quoteId).map((reservation) => [
					reservation.assetAmount,
					reservation.state
				])
			).to.deep.equal([['250', 'failed']]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
			expect(made.service.invoices()[0]).to.include({
				status: 'lost',
				receivedAssetAmount: 0n
			});
			expect(said(made)).to.deep.equal([['lost', 0n]]);
		});
	});
});
