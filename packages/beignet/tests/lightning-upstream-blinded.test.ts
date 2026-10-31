import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { readFileSync } from 'fs';
import { join } from 'path';
import { hash } from './native-channel-fixture';
import { setup } from './native-payment-fixture';

const captured = JSON.parse(
	readFileSync(
		join(__dirname, 'fixtures/lnd-blinded-required-invoice.json'),
		'utf8'
	)
) as { paymentRequest: string };
const lndFeatures = (): native.features.FeatureFlags => {
	const flags = new native.features.FeatureFlags();
	for (const bit of native.invoice
		.decode(captured.paymentRequest)
		.featureBits!.listSetBits())
		flags.setBit(bit);
	return flags;
};
describe('upstream BOLT11 blinded invoice features', function () {
	this.timeout(15000);
	it('retains the required feature from the signed pinned-LND invoice fixture', () => {
		const decoded = native.invoice.decode(captured.paymentRequest);
		expect(decoded.featureBits!.listSetBits()).deep.equal([8, 15, 17, 24, 262]);
		expect(decoded.blindedPaths).length(1);
		expect(decoded.blindedPaths![0].path.blindedHops).length(2);
	});
	for (const feature of [262, 263])
		it(`settles a tight-expiry blinded BTC invoice advertising bit${feature}`, async () => {
			const env = await setup();
			try {
				const outgoing = await env.openOrdinary(env.bob, env.charlie, 2);
				for (const node of [env.alice, env.bob, env.charlie])
					node.handleNewBlock(500);
				const scid = env.bob.getRawChannel(outgoing)!.getFullState()
					.shortChannelId!;
				const created = env.charlie.createInvoice({
					amountMsat: 75000n,
					description: 'Upstream blinded feature',
					minFinalCltvExpiry: 24,
					blindedPaymentPaths: (pathId) => [
						{
							path: native.onion.constructBlindedPath(
								hash('upstream-tight-path'),
								[
									Buffer.from(env.bob.getNodeId(), 'hex'),
									Buffer.from(env.charlie.getNodeId(), 'hex')
								],
								[
									{
										shortChannelId: scid,
										paymentRelay: {
											cltvExpiryDelta: 40,
											feeBaseMsat: 0,
											feeProportionalMillionths: 0
										},
										paymentConstraints: {
											maxCltvExpiry: 629,
											htlcMinimumMsat: 1n
										}
									},
									{
										pathId,
										paymentConstraints: {
											maxCltvExpiry: 589,
											htlcMinimumMsat: 1n
										}
									}
								]
							),
							payInfo: {
								feeBaseMsat: 0,
								feeProportionalMillionths: 0,
								cltvExpiryDelta: 127,
								htlcMinimumMsat: 1n,
								htlcMaximumMsat: 75000n
							}
						}
					]
				});
				const invoice = native.invoice.encode({
					...native.invoice.decode(created.bolt11),
					featureBits: ((): native.features.FeatureFlags => {
						const flags = lndFeatures();
						flags.clearBit(262);
						flags.setBit(feature);
						return flags;
					})(),
					privateKey: hash('native-node:3')
				});
				const before = env.alice.getAuxiliaryChannelInfo(
					env.channelId
				)!.localAssetBalance;
				const sent = await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
				expect(sent.payment.status).equal(native.node.PaymentStatus.COMPLETED);
				expect(env.charlie.getPayment(created.paymentHash)!.status).equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(
					env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
				).equal(before - sent.assetAmount);
			} finally {
				env.close();
			}
		});
	for (const invalid of [
		'missing paths',
		'unusable paths',
		'unknown required bit'
	] as const)
		it(`rejects ${invalid} before RFQ or HTLC admission`, async () => {
			const env = await setup();
			try {
				await env.openOrdinary(env.bob, env.charlie, 2);
				const created = env.charlie.createInvoice({
					amountMsat: 75000n,
					description: 'Invalid upstream blinded feature',
					useBlindedPaths: true,
					blindedPathNumHops: 2
				});
				const decoded = native.invoice.decode(created.bolt11);
				decoded.featureBits = lndFeatures();
				if (invalid === 'missing paths') decoded.blindedPaths = undefined;
				if (invalid === 'unusable paths')
					decoded.blindedPaths![0].payInfo.htlcMaximumMsat = 1n;
				if (invalid === 'unknown required bit')
					decoded.featureBits.setCompulsory(264);
				const invoice = native.invoice.encode({
					...decoded,
					privateKey: hash('native-node:3')
				});
				let error: unknown;
				try {
					await env.services[0].payInvoice({
						channelId: env.channelId,
						invoice,
						asset: { assetId: env.assetId },
						maxFeeMsat: 0n
					});
				} catch (caught) {
					error = caught;
				}
				expect(String(error)).match(
					invalid === 'unknown required bit'
						? /unsupported payment feature/
						: invalid === 'missing paths'
						? /requires valid blinded/
						: /route/i
				);
				expect(env.services[0].quotes.list()).length(0);
				expect(
					env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
				).equal(0n);
			} finally {
				env.close();
			}
		});
});
