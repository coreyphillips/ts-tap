import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import { expect } from 'chai';
import type { AssetPayments } from '../src/lightning-payments';
import type { AssetProfileChannelView } from '../src/lightning-profile-view';
import { FUNDED_ASSET, withAssetEngine } from './lightning-fakes';
import { profileSends } from './lightning-profile-fixture';
import {
	assetPaymentForm,
	openProfilePair,
	type ProfilePair
} from './lightning-profile-pair';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the world's rounds.
initEccLib(ecc);

/** Whether the engine under test runs routed asset payments on the profile. */
const payments = (): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes('assetSplicePayments:v1') ===
	true;

const thrown = (run: () => unknown): { code?: string; message?: string } => {
	try {
		run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};

const thrownAsync = async (
	run: () => Promise<unknown>
): Promise<{ code?: string; message?: string }> => {
	try {
		await run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};

/** Free and peer units of a view, by issuance, as `id units` rows. */
const units = (
	view: AssetProfileChannelView
): { free: string[]; peer: string[] } => ({
	free: view.free.map(
		(f) => `${f.assetId.toString('hex').slice(0, 4)} ${f.units}`
	),
	peer: view.peer.map(
		(f) => `${f.assetId.toString('hex').slice(0, 4)} ${f.units}`
	)
});
const total = (rows: { units: bigint }[]): bigint =>
	rows.reduce((sum, row) => sum + row.units, 0n);

/**
 * `payer` pays `amount` units of the group over the pair, one HTLC: the
 * payee's invoice under the payer's quote. Both views move by the units
 * after each round, the payment completes with its preimage, both
 * reservations settle and nothing is unmatched.
 */
const pay = async (
	pair: ProfilePair,
	payer: 0 | 1,
	amount: bigint
): Promise<void> => {
	const payee = 1 - payer;
	const asset = { groupKey: pair.group };
	const before = pair.views();
	const quoteId = pair.quote(payer, amount);
	const invoice = await pair.hosts[payee].payments.createInvoice({
		peer: pair.hosts[payer].key,
		asset,
		amount,
		quoteId
	});
	const own: AssetPayments = pair.hosts[payer].payments;
	const result = await own.payInvoice({
		invoice: invoice.bolt11,
		asset,
		channelId: pair.channelId,
		quoteId,
		maxAssetAmount: amount
	});
	expect(result.assetAmount).to.equal(amount);
	const seen: AssetProfileChannelView[][] = [];
	await pair.flush((side) => {
		// Once the payer secured the add, before the round is
		// acknowledged: the add counts once.
		if (side === payer && seen.length === 0) seen.push(pair.views());
	});
	const after = pair.views();
	// The payer's free fell by the units at its own secure step.
	expect(total(seen[0][payer].free)).to.equal(
		total(before[payer].free) - amount
	);
	expect(total(after[payer].free)).to.equal(total(before[payer].free) - amount);
	expect(total(after[payer].peer)).to.equal(total(before[payer].peer) + amount);
	expect(total(after[payee].free)).to.equal(total(before[payee].free) + amount);
	expect(total(after[payee].peer)).to.equal(total(before[payee].peer) - amount);
	expect(units(after[payer]).free).to.deep.equal(units(after[payee]).peer);
	const record = pair.hosts[payer].sent.get(
		invoice.paymentHash.toString('hex')
	)!;
	expect(record.status).to.equal(native.node.PaymentStatus.COMPLETED);
	expect(createHash('sha256').update(record.preimage!).digest()).to.deep.equal(
		invoice.paymentHash
	);
	expect(
		pair.hosts[payee].payments.receivedUnits(invoice.paymentHash)
	).to.equal(amount);
	for (const host of pair.hosts) {
		expect(
			host.payments.quotes
				.get(
					pair.hosts[host === pair.hosts[payer] ? payee : payer].key,
					quoteId
				)!
				.reservations.map((r) => r.state)
		).to.deep.equal(['settled']);
		expect(host.payments.unmatchedOutcomes()).to.deep.equal([]);
	}
};

describe('payments over a channel of the private splice profile, against the engine', function () {
	this.timeout(120000);

	it("E1: every payment the wallet builds over the profile passes the engine's own form check, and the overlay's records over the profile do not", async function () {
		if (!payments()) return this.skip();
		const form = assetPaymentForm()!;
		const restore = withAssetEngine();
		let shapes: Awaited<ReturnType<typeof profileSends>>;
		try {
			shapes = await profileSends();
		} finally {
			restore();
		}
		let checked = 0;
		for (const shape of shapes)
			for (const payment of shape.payments) {
				if (!payment.allocations) continue;
				// The engine keeps the units and the record it was given.
				expect(form(payment, true), shape.name).to.deep.equal({
					allocations: payment.allocations,
					hostRecord: payment.hostRecord
				});
				checked++;
			}
		expect(checked).to.equal(4);
		const records = shapes.find((shape) => shape.name.startsWith('in parts'))!
			.payments[0];
		expect(thrown(() => form(records, true))).to.include({
			code: 'ASSET_PAYMENT_INVALID'
		});
		expect(
			thrown(() =>
				form(
					{
						...records,
						customRecords: new Map(),
						allocations: [{ assetId: FUNDED_ASSET.toString('hex'), units: 1n }]
					},
					false
				)
			)
		).to.include({ code: 'ASSET_PAYMENT_INVALID' });
	});

	it("E2: pays each way over the pair, one HTLC each: the payee's invoice under the payer's quote, both views moving by the units after each round, each payment complete with its preimage, both reservations settled and nothing unmatched", async function () {
		if (!payments()) return this.skip();
		const pair: ProfilePair = await openProfilePair();
		try {
			await pay(pair, 0, 50n);
			await pay(pair, 1, 30n);
		} finally {
			pair.close();
		}
	});

	it('E3: an add closed before any round carries it holds its id until its never-sent returns, which ends the closed try only; the invoice is then paid at that id and completes', async function () {
		if (!payments()) return this.skip();
		const pair: ProfilePair = await openProfilePair();
		try {
			const [payer, payee] = [0, 1] as const;
			const asset = { groupKey: pair.group };
			const before = pair.views();
			const quoteId = pair.quote(payer, 20n);
			const invoice = await pair.hosts[payee].payments.createInvoice({
				peer: pair.hosts[payer].key,
				asset,
				amount: 20n,
				quoteId
			});
			const own: AssetPayments = pair.hosts[payer].payments;
			const tryPay = (): Promise<unknown> =>
				own.payInvoice({
					invoice: invoice.bolt11,
					asset,
					channelId: pair.channelId,
					quoteId,
					maxAssetAmount: 20n
				});
			/** The payer's reservations under the quote, as `<direction>:<id> <state>`. */
			const held = (): string[] =>
				(
					own.quotes.get(pair.hosts[payee].key, quoteId)?.reservations ?? []
				).map((r) => `${r.circuit.slice(65)} ${r.state}`);
			await tryPay();
			expect(held()).to.deep.equal(['OFFERED:0 reserved']);
			expect(total(pair.views()[payer].free)).to.equal(
				total(before[payer].free) - 20n
			);
			// Closed and told, with nothing else between: the never-sent alone
			// releases the closed try's reservation, and the units are free.
			await pair.closeAdds(payer);
			expect(held()).to.deep.equal([]);
			expect(units(pair.views()[payer])).to.deep.equal(units(before[payer]));
			// Tried again at the same id and closed again: until its never-sent
			// is told the id is held, so a third try is refused and nothing of
			// it stays reserved.
			await tryPay();
			expect(held()).to.deep.equal(['OFFERED:0 reserved']);
			const closing = pair.closeAdds(payer);
			expect(await thrownAsync(tryPay)).to.include({
				code: 'ERR_BEIGNET_LN_HTLC_NOT_ADMITTED'
			});
			expect(held()).to.deep.equal([]);
			await closing;
			expect(held()).to.deep.equal([]);
			for (const host of pair.hosts)
				expect(host.payments.unmatchedOutcomes()).to.deep.equal([]);
			// Its never-sent has returned: the invoice is paid at the same id.
			await tryPay();
			expect(held()).to.deep.equal(['OFFERED:0 reserved']);
			await pair.flush();
			expect(held()).to.deep.equal(['OFFERED:0 settled']);
			expect(
				pair.hosts[payer].sent.get(invoice.paymentHash.toString('hex'))!.status
			).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(
				pair.hosts[payee].payments.receivedUnits(invoice.paymentHash)
			).to.equal(20n);
			const after = pair.views();
			expect(total(after[payer].free)).to.equal(
				total(before[payer].free) - 20n
			);
			expect(total(after[payee].free)).to.equal(
				total(before[payee].free) + 20n
			);
			for (const host of pair.hosts)
				expect(host.payments.unmatchedOutcomes()).to.deep.equal([]);
		} finally {
			pair.close();
		}
	});

	it("E2 at the engine's carrier (v1.2): the same payments each way with both dust limits at 354, so a carrier of 355 sat that pays no claim of its own, rounds at 1,000 sat/kw and both wallets opted in to payments", async function () {
		if (!payments()) return this.skip();
		const pair: ProfilePair = await openProfilePair({ engineCarrier: true });
		try {
			await pay(pair, 0, 50n);
			await pay(pair, 1, 30n);
		} finally {
			pair.close();
		}
	});
});
