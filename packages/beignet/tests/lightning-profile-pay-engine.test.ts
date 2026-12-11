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
			const pay = async (payer: 0 | 1, amount: bigint): Promise<void> => {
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
				expect(total(after[payer].free)).to.equal(
					total(before[payer].free) - amount
				);
				expect(total(after[payer].peer)).to.equal(
					total(before[payer].peer) + amount
				);
				expect(total(after[payee].free)).to.equal(
					total(before[payee].free) + amount
				);
				expect(total(after[payee].peer)).to.equal(
					total(before[payee].peer) - amount
				);
				expect(units(after[payer]).free).to.deep.equal(
					units(after[payee]).peer
				);
				const record = pair.hosts[payer].sent.get(
					invoice.paymentHash.toString('hex')
				)!;
				expect(record.status).to.equal(native.node.PaymentStatus.COMPLETED);
				expect(
					createHash('sha256').update(record.preimage!).digest()
				).to.deep.equal(invoice.paymentHash);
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
			await pay(0, 50n);
			await pay(1, 30n);
		} finally {
			pair.close();
		}
	});
});
