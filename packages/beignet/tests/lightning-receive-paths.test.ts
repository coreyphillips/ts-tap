import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { encoding } from 'ts-tap';
import { NativeAssetReceiveOptions } from '../src/lightning-payments';
import { setup } from './native-payment-fixture';
import { hash } from './native-channel-fixture';

describe('Blinded asset receive topology', () => {
	it('pays signed BOLT12 through an asset exchange without adding a second final delay', async () => {
		const env = await setup();
		try {
			const outgoing = await env.openOrdinary(env.bob, env.charlie, 3);
			for (const node of [env.alice, env.bob, env.charlie])
				node.handleNewBlock(500);
			const issued = env.charlie.createInvoice({
				description: 'Tight BOLT12 recipient',
				amountMsat: 75_000n,
				minFinalCltvExpiry: 96
			});
			const path = native.onion.constructBlindedPath(
				hash('tight-bolt12-path'),
				[
					Buffer.from(env.bob.getNodeId(), 'hex'),
					Buffer.from(env.charlie.getNodeId(), 'hex')
				],
				[
					{
						shortChannelId: env.bob.getRawChannel(outgoing)!.getFullState()
							.shortChannelId!,
						paymentRelay: {
							feeBaseMsat: 0,
							feeProportionalMillionths: 0,
							cltvExpiryDelta: 40
						},
						paymentConstraints: { htlcMinimumMsat: 1n, maxCltvExpiry: 636 }
					},
					{
						pathId: issued.paymentSecret,
						paymentConstraints: { htlcMinimumMsat: 1n, maxCltvExpiry: 596 }
					}
				]
			);
			const invoice: native.offer.IBolt12Invoice = {
				description: 'Tight BOLT12 aggregate delay',
				createdAt: BigInt(Math.floor(Date.now() / 1000)),
				amount: 75_000n,
				paymentHash: issued.paymentHash,
				nodeId: Buffer.from(env.charlie.getNodeId(), 'hex'),
				paths: [path],
				blindedPayInfo: [
					{
						feeBaseMsat: 0,
						feeProportionalMillionths: 0,
						cltvExpiryDelta: 136,
						htlcMinimumMsat: 1n,
						htlcMaximumMsat: 75_000n
					}
				]
			};
			const request = [{ type: 80n, value: native.channel.REGTEST_CHAIN_HASH }];
			invoice.signature = native.offer.schnorrSign(
				native.offer.computeSignatureHash(
					'lightninginvoicesignature',
					native.offer.computeMerkleRootFromRecords(
						native.offer.getTlvRecords(
							native.offer.encodeInvoiceTlv(invoice, request)
						)
					)
				),
				hash('native-node:3')
			);
			invoice.records = native.offer.getTlvRecords(
				native.offer.encodeInvoiceTlv(invoice, request)
			);
			expect(
				env.charlie.getOfferManager().verifyInvoiceSignature(invoice)
			).equal(true);
			const quoted = env.alice.queryAuxiliaryBlindedRoute(
				env.channelId,
				[{ path, payInfo: invoice.blindedPayInfo![0] }],
				75_000n,
				0n,
				issued.paymentHash
			);
			expect(quoted!.route.hops[0].outgoingCltvValue).equal(136);
			const expiries: number[] = [];
			for (const node of [env.alice, env.bob])
				node.on('message:outbound', (_peer, type, payload) => {
					if (type === native.message.MessageType.UPDATE_ADD_HTLC)
						expiries.push(
							native.message.decodeUpdateAddHtlcMessage(payload).cltvExpiry
						);
				});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: native.offer.encodeBolt12Invoice(invoice),
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.assetAmount).equal(75n);
			expect(expiries).members([636, 596]);
			expect(env.errors).deep.equal([]);
		} finally {
			env.close();
		}
	});
	it('rejects malformed or unusable path policies before requesting an RFQ', async () => {
		const env = await setup();
		try {
			const base = {
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				useBlindedPaths: true
			};
			const changes: Partial<NativeAssetReceiveOptions>[] = [
				{ routingFeeBaseMsat: -1 },
				{ routingFeeBaseMsat: 0x100000000 },
				{ routingFeePpm: Number.NaN },
				{ routingCltvDelta: 1.5 },
				{ routingCltvDelta: 65536 },
				{ minFinalCltvExpiry: -1 },
				{ minFinalCltvExpiry: 1977 },
				{ blindedPathCount: 0 },
				{ blindedPathCount: 65 },
				{ maximumPartAmountMsat: 0n }
			];
			for (const change of changes) {
				let error: unknown;
				try {
					await env.services[1].createInvoice({ ...base, ...change });
				} catch (caught) {
					error = caught;
				}
				expect(
					error,
					JSON.stringify(change, (_key, value) =>
						typeof value === 'bigint' ? value.toString() : value
					)
				).instanceOf(Error);
				expect(env.services[0].quotes.list()).length(0);
				expect(env.services[1].quotes.list()).length(0);
			}
			let error: unknown;
			try {
				await env.services[1].createOffer({
					...base,
					useBlindedPaths: false,
					minFinalCltvExpiry: 1977
				});
			} catch (caught) {
				error = caught;
			}
			expect(String(error)).contains('blinded path lifetime');
			expect(env.services[0].quotes.list()).length(0);
		} finally {
			env.close();
		}
	});
	it('validates quoted path capacity before publishing an invoice or offer', async () => {
		const env = await setup();
		try {
			const base = {
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				useBlindedPaths: true
			};
			for (const issue of [
				(): Promise<unknown> =>
					env.services[1].createInvoice({
						...base,
						maximumPartAmountMsat: 76_000n
					}),
				(): Promise<unknown> =>
					env.services[1].createOffer({
						...base,
						requireMpp: true,
						blindedPathCount: 2,
						maximumPartAmountMsat: 10_000n
					})
			]) {
				let error: unknown;
				try {
					await issue();
				} catch (caught) {
					error = caught;
				}
				expect(String(error)).contains('path count or capacity');
				expect(env.bob.listInvoices()).length(0);
				expect(env.bob.getOfferManager().listOffers()).length(0);
			}
		} finally {
			env.close();
		}
	});
	it('uses a separate exchange and exactly the advertised final delay for an ordinary payer', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.charlie, env.alice, 3);
			for (const node of [env.alice, env.bob, env.charlie])
				node.handleNewBlock(500);
			const preimage = hash('separate-introduction-held');
			const created = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				useBlindedPaths: true,
				minFinalCltvExpiry: 96,
				routingCltvDelta: 80,
				hold: true,
				paymentHash: encoding.sha256(preimage)
			});
			const invoice = native.invoice.decode(created.bolt11);
			expect(invoice.routingHints).equal(undefined);
			expect(invoice.paymentSecret).equal(undefined);
			expect(
				invoice.blindedPaths![0].path.introductionNodeId.toString('hex')
			).equal(env.alice.getNodeId());
			expect(
				invoice.blindedPaths![0].path.introductionNodeId.toString('hex')
			).not.equal(env.charlie.getNodeId());
			expect(invoice.blindedPaths![0].payInfo.cltvExpiryDelta).equal(176);
			const incoming: native.message.IUpdateAddHtlcMessage[] = [],
				outgoing: native.message.IUpdateAddHtlcMessage[] = [];
			for (const [node, peer, target] of [
				[env.charlie, env.alice, incoming],
				[env.alice, env.bob, outgoing]
			] as const)
				node.on('message:outbound', (id, type, bytes) => {
					if (
						id === peer.getNodeId() &&
						type === native.message.MessageType.UPDATE_ADD_HTLC
					)
						target.push(native.message.decodeUpdateAddHtlcMessage(bytes));
				});
			expect(env.charlie.sendPayment(created.bolt11).status).equal(
				native.node.PaymentStatus.PENDING
			);
			expect(incoming).length(1);
			expect(outgoing).length(1);
			expect(incoming[0].cltvExpiry).equal(676);
			expect(outgoing[0].cltvExpiry).equal(596);
			expect(incoming[0].amountMsat).equal(75_000n);
			expect(outgoing[0].amountMsat).equal(355_000n);
			expect(env.bob.settleHeldHtlc(created.paymentHash, preimage)).equal(true);
			expect(env.charlie.getPayment(created.paymentHash)!.status).equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).equal(175n);
			expect(env.errors).deep.equal([]);
		} finally {
			env.close();
		}
	});
	it('restores ordinary payer and exchange MPP circuits without revealing the RFQ alias', async () => {
		const env = await setup();
		try {
			const bitcoinChannel = await env.openOrdinary(env.charlie, env.alice, 3);
			const created = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				useBlindedPaths: true,
				blindedPathCount: 2,
				maximumPartAmountMsat: 50_000n,
				minFinalCltvExpiry: 64
			});
			const invoice = native.invoice.decode(created.bolt11);
			const pay = (amount: bigint, index: number): native.node.IPaymentInfo => {
				const path = invoice.blindedPaths![index];
				const state = env.charlie.getRawChannel(bitcoinChannel)!.getFullState();
				const route = native.gossip.findRouteToBlindedPath(
					env.charlie.getGraph(),
					Buffer.from(env.charlie.getNodeId(), 'hex'),
					path.path,
					path.payInfo,
					amount,
					0,
					undefined,
					undefined,
					undefined,
					[
						{
							shortChannelId: state.shortChannelId!,
							peer: Buffer.from(env.alice.getNodeId(), 'hex'),
							outboundMsat: state.localBalanceMsat
						}
					]
				);
				expect(route).not.equal(null);
				return env.charlie.sendPaymentToRoute(
					route!,
					created.paymentHash,
					0,
					undefined,
					created.milliSatoshi
				);
			};
			expect(pay(25_000n, 0).status).equal(native.node.PaymentStatus.PENDING);
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(env.charlie.getRawChannel(bitcoinChannel)!.getState()).equal(
				native.channel.ChannelState.NORMAL
			);
			expect(pay(50_000n, 1).status).equal(native.node.PaymentStatus.COMPLETED);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).equal(175n);
			expect(
				env.services[0].quotes
					.get(
						Buffer.from(env.bob.getNodeId(), 'hex'),
						created.quote.request.id
					)!
					.reservations.map((entry) => entry.state)
			).deep.equal(['settled', 'settled']);
			expect(env.errors).deep.equal([]);
		} finally {
			env.close();
		}
	});
});
