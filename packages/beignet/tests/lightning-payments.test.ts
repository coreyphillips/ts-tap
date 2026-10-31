import { expect } from 'chai';
import { bech32 } from 'bech32';
import * as native from 'beignet/lightning';
import * as bitcoin from 'bitcoinjs-lib';
import { encoding, lightning } from 'ts-tap';
import { BeignetLightningStore } from '../src/lightning-store';
import { NativeAssetPayments } from '../src/lightning-payments';
import { hash } from './native-channel-fixture';
import { setup } from './native-payment-fixture';

type Node = native.node.LightningNode;
const legacyInvoice = (encoded: string, paymentSecret: Buffer): string => {
	const { prefix, words } = bech32.decode(encoded, 10000);
	const data = words.slice(0, 7),
		fields = words.slice(7, -104);
	for (let offset = 0; offset < fields.length; ) {
		const field = native.invoice.decodeTaggedField(fields, offset);
		const start = offset;
		offset = field.nextOffset;
		if (field.type !== native.invoice.TagType.BLINDED_PATHS)
			data.push(...fields.slice(start, offset));
	}
	data.push(
		...native.invoice.encodeTaggedField(
			native.invoice.TagType.PAYMENT_SECRET,
			native.invoice.bufferToWords(paymentSecret)
		),
		...native.invoice.encodeTaggedField(
			native.invoice.TagType.LEGACY_BLINDED_PATHS,
			native.invoice.bufferToWords(
				native.onion.encodeInvoiceBlindedPaymentPaths(
					native.invoice.decode(encoded).blindedPaths!
				)
			)
		)
	);
	data.push(
		...native.invoice.bufferToWords(
			native.invoice.signInvoice(prefix, data, hash('native-node:2'))
		)
	);
	return bech32.encode(prefix, data, 10000);
};
const issueBolt12 = (
	node: Node,
	offer: native.offer.IOffer
): native.offer.IBolt12Invoice => {
	const privateKey = hash('blinded-test-payer');
	const request: native.offer.IInvoiceRequest = {
		payerKey: native.crypto.getPublicKey(privateKey),
		offerId: offer.offerId,
		amount: offer.amount,
		chain: native.channel.REGTEST_CHAIN_HASH,
		metadata: hash('blinded-test-request')
	};
	const offerBytes = native.offer.encodeOfferTlv(offer);
	request.signature = native.offer.schnorrSign(
		native.offer.computeSignatureHash(
			'lightninginvoice_requestsignature',
			native.offer.computeMerkleRootFromRecords(
				native.offer.getTlvRecords(
					native.offer.encodeInvoiceRequestTlv(request, offerBytes)
				)
			)
		),
		privateKey
	);
	let pathId: Buffer | undefined;
	const routePath = offer.paths?.[0];
	if (routePath) {
		let point = routePath.blindingPoint,
			peer = routePath.introductionNodeId;
		for (const hop of routePath.blindedHops) {
			const secret = [1, 2, 3]
				.map((id) => hash(`native-node:${id}`))
				.find((key) => native.crypto.getPublicKey(key).equals(peer))!;
			const processed = native.onion.processBlindedHop(
				point,
				secret,
				hop.encryptedData
			);
			point = processed.nextBlindingKey;
			peer = processed.hopData.nextNodeId ?? peer;
			pathId = processed.hopData.pathId;
		}
	}
	const invoice = node
		.getOfferManager()
		.handleInvoiceRequest(
			native.offer.encodeInvoiceRequestTlv(request, offerBytes),
			undefined,
			pathId
		);
	expect(invoice).not.to.equal(null);
	return invoice!;
};

const reviseBolt12 = (
	invoice: native.offer.IBolt12Invoice,
	changes: Partial<native.offer.IBolt12Invoice>
): string => {
	const revised = {
		...invoice,
		...changes,
		signature: undefined,
		records: undefined
	};
	const records = native.offer.getTlvRecords(
		native.offer.encodeInvoiceTlv(
			revised,
			invoice.records!.filter((record) => record.type < 160n)
		)
	);
	const signature = native.offer.schnorrSign(
		native.offer.computeSignatureHash(
			'lightninginvoicesignature',
			native.offer.computeMerkleRootFromRecords(records)
		),
		hash('native-node:2')
	);
	return native.offer.encodeBolt12Invoice({
		...revised,
		signature,
		records: [...records, { type: 240n, value: signature }]
	});
};

describe('NativeAssetPayments end-to-end', function () {
	for (const { settled, generated } of [
		{ settled: false, generated: false },
		{ settled: true, generated: false },
		{ settled: true, generated: true }
	])
		it(`keeps ${
			generated ? 'generated ' : ''
		}force-closed holds pending until their exact ${
			settled ? 'claim' : 'timeout'
		} is final, then retires their invoice and asset quote`, async () => {
			const env = await setup();
			try {
				for (const node of [env.alice, env.bob]) {
					node.handleNewBlock(1000);
					const state = node.getRawChannel(env.channelId)!.getFullState();
					state.localConfig.dustLimitSatoshis = 9999n;
					state.remoteConfig.dustLimitSatoshis = 9999n;
				}
				let preimage = hash(`held-close:${settled}`);
				let paymentHash = encoding.sha256(preimage);
				const invoice = await env.services[1].createInvoice({
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: { assetId: env.assetId },
					amount: 25n,
					hold: true,
					paymentHash: generated ? undefined : paymentHash
				});
				if (generated) {
					paymentHash = invoice.paymentHash;
					preimage = env.stores[1].loadPreimage(paymentHash.toString('hex'))!;
				}
				await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
				if (generated) {
					env.restart();
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
				const held = [
					...env.bob.getRawChannel(env.channelId)!.getFullState().htlcs.values()
				][0];
				expect(held.amountMsat).to.equal(10_000_000n);
				env.alice
					.getChannelManager()
					.handlePeerDisconnected(env.bob.getNodeId());
				env.bob
					.getChannelManager()
					.handlePeerDisconnected(env.alice.getNodeId());
				const destination = Buffer.from('5120' + '22'.repeat(32), 'hex');
				const forced = env.alice
					.getChannelManager()
					.forceClose(env.channelId, destination, 1, bitcoin.networks.regtest);
				expect(forced.ok, forced.error).to.equal(true);
				const action = forced.actions.find(
					(candidate) =>
						candidate.type === native.channel.ChannelActionType.BROADCAST_TX
				) as { tx: Buffer };
				const commitment = bitcoin.Transaction.fromBuffer(action.tx);
				for (const node of [env.alice, env.bob])
					node
						.getChannelManager()
						.handleFundingSpent(
							env.channelId,
							commitment,
							1001,
							destination,
							1,
							undefined,
							undefined,
							bitcoin.networks.regtest
						);
				if (generated) {
					expect(
						env.bob
							.getChannelManager()
							.getMonitor(env.channelId)!
							.getFullState().knownPreimages?.[paymentHash.toString('hex')]
					).to.equal(undefined);
					expect(
						env.bob
							.getChannelManager()
							.getMonitor(env.channelId)!
							.getTrackedOutputs()
							.find(
								(output) =>
									output.outputType === native.chain.OutputType.RECEIVED_HTLC
							)!.sweepTxHex
					).to.equal(undefined);
					env.restart();
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(
						env.bob
							.getChannelManager()
							.getMonitor(env.channelId)!
							.getFullState().knownPreimages?.[paymentHash.toString('hex')]
					).to.equal(undefined);
					for (const node of [env.alice, env.bob])
						node
							.getChannelManager()
							.handleFundingSpent(
								env.channelId,
								commitment,
								1001,
								destination,
								1,
								undefined,
								undefined,
								bitcoin.networks.regtest
							);
				}
				const before = env.errors.length;
				if (settled)
					expect(
						env.bob.settleHeldHtlc(
							paymentHash,
							generated ? undefined : preimage
						)
					).to.equal(false);
				if (generated) {
					expect(
						env.stores[1]
							.loadAllInvoices()
							.find(
								(record) =>
									record.paymentHashHex === paymentHash.toString('hex')
							)!.invoice.holdSettlementAuthorized
					).to.equal(true);
					expect(env.bob.cancelHoldInvoice(paymentHash)).to.equal(null);
					env.restart();
					await new Promise<void>((resolve) => setImmediate(resolve));
					for (const node of [env.alice, env.bob])
						node
							.getChannelManager()
							.handleFundingSpent(
								env.channelId,
								commitment,
								1001,
								destination,
								1,
								undefined,
								undefined,
								bitcoin.networks.regtest
							);
					expect(
						env.bob
							.getChannelManager()
							.getMonitor(env.channelId)!
							.getFullState().knownPreimages?.[paymentHash.toString('hex')]
					).to.equal(preimage.toString('hex'));
				}
				for (
					let height = held.cltvExpiry;
					height <= held.cltvExpiry + 3;
					height++
				) {
					env.alice.handleNewBlock(height);
					env.bob.handleNewBlock(height);
				}
				expect(
					env.errors
						.slice(before)
						.some((e) => String(e).includes('wrong state'))
				).to.equal(false);
				expect(env.bob.listHeldHtlcs()).to.have.length(1);
				expect(env.services[1].reconcileReservations().retained).to.equal(1);
				const offered = (settled ? env.bob : env.alice)
					.getChannelManager()
					.getMonitor(env.channelId)!
					.getTrackedOutputs()
					.find(
						(output) =>
							output.outputType ===
							(settled
								? native.chain.OutputType.RECEIVED_HTLC
								: native.chain.OutputType.OFFERED_HTLC)
					)!;
				const claim = bitcoin.Transaction.fromHex(offered.sweepTxHex!);
				expect(() =>
					bitcoin.payments.p2tr({
						output: offered.witnessScript,
						witness: claim.ins[0].witness
					})
				).not.to.throw();
				const height = held.cltvExpiry + 4;
				env.bob
					.getChannelManager()
					.handleOutputSpent(
						commitment.getId(),
						offered.outputIndex,
						claim,
						height
					);
				expect(env.bob.listHeldHtlcs()).to.have.length(1);
				env.bob.handleNewBlock(height + native.chain.IRREVOCABLE_DEPTH);
				expect(env.bob.listHeldHtlcs()).to.have.length(0);
				expect(env.bob.getPayment(paymentHash)!.status).to.equal(
					settled
						? native.node.PaymentStatus.COMPLETED
						: native.node.PaymentStatus.FAILED
				);
				expect(env.bob.getPayment(paymentHash)!.receivedMsat).to.equal(
					settled ? 25000n : 0n
				);
				expect(
					env.services[1].reconcileReservations()[
						settled ? 'settled' : 'failed'
					]
				).to.equal(1);
				expect(env.services[1].invoices.get(paymentHash)).to.equal(undefined);
				expect(
					env.services[1].quotes.get(
						invoice.quote.peer,
						invoice.quote.request.id
					)!.reservations[0].state
				).to.equal(settled ? 'settled' : 'failed');
				env.restart();
				expect(env.bob.listHeldHtlcs()).to.have.length(0);
				expect(env.bob.getPayment(paymentHash)!.status).to.equal(
					settled
						? native.node.PaymentStatus.COMPLETED
						: native.node.PaymentStatus.FAILED
				);
			} finally {
				env.close();
			}
		});
	for (const settle of [false, true])
		it(`holds an asset invoice and ${
			settle ? 'settles' : 'cancels'
		} its exact reserved HTLC`, async () => {
			const env = await setup();
			try {
				const preimage = hash(`held-asset:${settle}`),
					paymentHash = encoding.sha256(preimage);
				const invoice = await env.services[1].createInvoice({
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: { assetId: env.assetId },
					amount: 75n,
					hold: true,
					paymentHash
				});
				const payment = await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
				expect(payment.payment.status).to.equal(
					native.node.PaymentStatus.PENDING
				);
				const entry = [
					...env.bob.getRawChannel(env.channelId)!.getFullState().htlcs.values()
				][0];
				expect(entry.state).to.equal(native.channel.HtlcState.COMMITTED);
				expect(entry.auxiliaryAmount).to.equal(75n);
				if (settle)
					expect(env.bob.settleHeldHtlc(paymentHash, preimage)).to.equal(true);
				else
					expect(env.bob.cancelHoldInvoice(paymentHash)?.htlcsFailed).to.equal(
						1
					);
				expect(env.alice.getPayment(paymentHash)!.status).to.equal(
					settle
						? native.node.PaymentStatus.COMPLETED
						: native.node.PaymentStatus.FAILED
				);
				expect(
					env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
				).to.equal(settle ? 175n : 100n);
				expect(
					env.services[0].quotes.get(
						Buffer.from(env.bob.getNodeId(), 'hex'),
						invoice.quote.request.id
					)!.reservations[0].state
				).to.equal(settle ? 'settled' : 'failed');
				expect(env.errors).to.deep.equal([]);
			} finally {
				env.close();
			}
		});
	it('separates explicitly requested quote lifetime from invoice and offer validity', async () => {
		const env = await setup();
		try {
			const terms = {
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				expirySeconds: 60,
				quoteLifetimeSeconds: 7200
			};
			const invoice = await env.services[1].createInvoice(terms);
			expect(native.invoice.decode(invoice.bolt11).expiry).to.equal(60);
			expect(
				invoice.quote.request.expiry -
					BigInt(native.invoice.decode(invoice.bolt11).timestamp) >=
					7199n
			).to.equal(true);
			expect(
				env.services[1].invoices.get(invoice.paymentHash)!.expiresAt <
					invoice.quote.accept.expiry
			).to.equal(true);
			const offer = await env.services[1].createOffer(terms);
			expect(offer.offer.absoluteExpiry! < offer.quote.accept.expiry).to.equal(
				true
			);
			const issued = issueBolt12(env.bob, offer.offer);
			expect(issued.relativeExpiry).to.be.at.most(60);
			expect(
				env.services[1].invoices.get(issued.paymentHash)!.expiresAt
			).to.equal(offer.offer.absoluteExpiry);
		} finally {
			env.close();
		}
	});
	it('rejects excessive blinded fees and unsupported path features before requesting or reserving assets', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.bob, env.charlie, 2);
			const created = env.charlie.createInvoice({
				amountMsat: 75_000n,
				description: 'Path policy rejection',
				useBlindedPaths: true,
				blindedPathNumHops: 2
			});
			for (const policy of ['fees', 'features']) {
				const decoded = native.invoice.decode(created.bolt11);
				if (policy === 'fees')
					decoded.blindedPaths![0].payInfo.feeBaseMsat = 2_000;
				else {
					const bits = new native.features.FeatureFlags();
					bits.setCompulsory(100);
					decoded.blindedPaths![0].payInfo.features = bits.toBuffer();
				}
				const encoded = native.invoice.encode({
					...decoded,
					privateKey: hash('native-node:3')
				});
				let error: unknown;
				try {
					await env.services[0].payInvoice({
						channelId: env.channelId,
						invoice: encoded,
						asset: { assetId: env.assetId },
						maxFeeMsat: 1999n
					});
				} catch (caught) {
					error = caught;
				}
				expect(String(error)).to.match(/route/i);
				expect(env.services[0].quotes.list()).to.have.length(0);
				expect(
					env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
				).to.equal(0n);
			}
		} finally {
			env.close();
		}
	});
	it('withholds BOLT12 invoice publication when asset authorization persistence fails', async () => {
		const env = await setup();
		try {
			const created = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const transaction = env.books[1].transaction.bind(env.books[1]);
			env.books[1].transaction = (operation) =>
				transaction((tx) =>
					operation({
						...tx,
						put: (key, value) => {
							if (key.startsWith('lightning/invoice/'))
								throw new Error('invoice authorization disk failure');
							tx.put(key, value);
						}
					})
				);
			let published = 0;
			env.bob.on('bolt12:invoice:issued', () => {
				published++;
			});
			expect(() => issueBolt12(env.bob, created.offer)).to.throw(
				'invoice authorization disk failure'
			);
			expect(published).to.equal(0);
			env.books[1].transaction = transaction;
			const invoice = issueBolt12(env.bob, created.offer);
			expect(published).to.equal(1);
			expect(env.services[1].invoices.get(invoice.paymentHash)).not.to.equal(
				undefined
			);
		} finally {
			env.close();
		}
	});
	it('fails a blinded asset HTLC without revealing a preimage and releases its quote reservation', async () => {
		const env = await setup();
		const actualNow = Date.now;
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				useBlindedPaths: true
			});
			const send = env.alice.sendPaymentToRoute.bind(env.alice);
			env.alice.sendPaymentToRoute = (...args): native.node.IPaymentInfo => {
				Date.now = (): number =>
					Number(invoice.quote.accept.expiry + 1n) * 1000;
				return send(...args);
			};
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.FAILED);
			expect(env.alice.getPayment(invoice.paymentHash)?.preimage).to.equal(
				undefined
			);
			expect(
				env.services[0].quotes.get(
					Buffer.from(env.bob.getNodeId(), 'hex'),
					invoice.quote.request.id
				)!.reservations[0].state
			).to.equal('failed');
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(100n);
		} finally {
			Date.now = actualNow;
			env.close();
		}
	});
	it('requires the durable BOLT12 asset offer policy and verifies invoice signatures before reserving', async () => {
		const env = await setup();
		try {
			const created = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			env.services[1].close();
			expect(() => issueBolt12(env.bob, created.offer)).to.throw(
				'invoice policy is unavailable'
			);
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			const invoice = issueBolt12(env.bob, created.offer);
			const forged = native.offer.encodeBolt12Invoice({
				...invoice,
				records: invoice.records!.map((record) =>
					record.type === 240n ? { ...record, value: Buffer.alloc(64) } : record
				)
			});
			try {
				await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: forged,
					asset: { assetId: env.assetId }
				});
				expect.fail('forged invoice accepted');
			} catch (error) {
				expect((error as Error).message).to.contain('Invalid signed BOLT 12');
			}
			expect(
				env.services[0].quotes
					.list()
					.every((quote) => quote.reservations.length === 0)
			).to.equal(true);
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: native.offer.encodeBolt12Invoice(invoice),
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(() => issueBolt12(env.bob, created.offer)).to.throw('exhausted');
		} finally {
			env.close();
		}
	});
	it('persists compulsory BOLT12 path assignments and resumes distinct shards after both peers restart', async () => {
		const env = await setup();
		try {
			const offer = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				requireMpp: true,
				maximumPartAmountMsat: 75_000n
			});
			const invoice = issueBolt12(env.bob, offer.offer),
				encoded = native.offer.encodeBolt12Invoice(invoice);
			expect(
				native.features.FeatureFlags.fromBuffer(invoice.features!).isCompulsory(
					native.features.Feature.BASIC_MPP
				)
			).to.equal(true);
			expect(invoice.paths).to.have.length(2);
			const first = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: encoded,
				asset: { assetId: env.assetId },
				partAmountMsat: 74_000n,
				maxFeeMsat: 0n
			});
			expect(first.payment.status).to.equal(native.node.PaymentStatus.PENDING);
			const saved = first.payment.metadata!._assetBlindedPaths;
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(
				env.alice.getPayment(invoice.paymentHash)!.metadata!._assetBlindedPaths
			).to.equal(saved);
			const second = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: encoded,
				asset: { assetId: env.assetId },
				partAmountMsat: 1_000n,
				maxFeeMsat: 0n
			});
			expect(second.payment.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			const assignments = JSON.parse(
				second.payment.metadata!._assetBlindedPaths
			) as Record<string, string>;
			expect(Object.keys(assignments)).to.have.length(2);
			expect(new Set(Object.values(assignments)).size).to.equal(2);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			expect(env.errors).to.deep.equal([]);
		} finally {
			env.close();
		}
	});
	it('serializes reentrant compulsory BOLT12 shards before assigning native circuits', async () => {
		const env = await setup();
		try {
			const offer = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				requireMpp: true
			});
			const invoice = issueBolt12(env.bob, offer.offer),
				encoded = native.offer.encodeBolt12Invoice(invoice);
			const pay = (
				partAmountMsat: bigint
			): ReturnType<NativeAssetPayments['payInvoice']> =>
				env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: encoded,
					asset: { assetId: env.assetId },
					partAmountMsat,
					maxFeeMsat: 0n
				});
			const manager = env.alice.getChannelManager(),
				original = manager.addHtlc.bind(manager);
			let nested: ReturnType<typeof pay> | undefined;
			manager.addHtlc = (...args): native.channel.ChannelResult => {
				if (!nested) nested = pay(38_000n);
				return original(...args);
			};
			const first = await pay(37_000n);
			expect(first.payment.metadata?._auxiliaryAdmissionRejected).not.to.equal(
				'true'
			);
			const last = await nested!;
			expect(last.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			const paths = JSON.parse(
				last.payment.metadata!._assetBlindedPaths
			) as Record<string, string>;
			expect(Object.keys(paths)).to.have.length(2);
			expect(new Set(Object.values(paths)).size).to.equal(2);
			expect(
				env.services[0].quotes
					.list()
					.flatMap((quote) => quote.reservations)
					.filter((part) => part.state === 'settled')
					.reduce((sum, part) => sum + BigInt(part.assetAmount), 0n)
			).to.equal(75n);
		} finally {
			env.close();
		}
	});
	it('rejects compulsory BOLT12 path duplication, insufficient capacity and missing or unsupported MPP permission before reserving', async () => {
		const env = await setup();
		try {
			const offer = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				requireMpp: true
			});
			const invoice = issueBolt12(env.bob, offer.offer);
			for (const changes of [
				{ paths: [invoice.paths![0], invoice.paths![0]] },
				{
					blindedPayInfo: invoice.blindedPayInfo!.map((info) => ({
						...info,
						htlcMaximumMsat: 20_000n
					}))
				},
				{ features: undefined },
				{ features: Buffer.from([1, 0]) },
				{ features: Buffer.from([0, 1, 0, 0]) }
			]) {
				const encoded = reviseBolt12(invoice, changes);
				if (!('features' in changes && changes.features))
					expect(
						env.alice
							.getOfferManager()
							.verifyInvoiceSignature(native.offer.decodeBolt12Invoice(encoded))
					).to.equal(true);
				let error: unknown;
				try {
					await env.services[0].payInvoice({
						channelId: env.channelId,
						invoice: encoded,
						asset: { assetId: env.assetId },
						partAmountMsat: 20_000n,
						maxFeeMsat: 0n
					});
				} catch (caught) {
					error = caught;
				}
				expect(String(error)).to.match(
					/distinct|capacity|multipart|unsupported|Invalid signed|unknown feature|minimal/i
				);
				expect(
					env.services[0].quotes
						.list()
						.every((quote) => quote.reservations.length === 0)
				).to.equal(true);
				expect(
					env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
				).to.equal(0n);
			}
		} finally {
			env.close();
		}
	});
	it('refunds a failed compulsory BOLT12 path and completes the remaining value on another advertised path', async () => {
		const env = await setup();
		try {
			const offer = await env.services[1].createOffer({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n,
				requireMpp: true,
				blindedPathCount: 3,
				maximumPartAmountMsat: 50_000n
			});
			const invoice = issueBolt12(env.bob, offer.offer);
			const paths = invoice.paths!.map((path) => ({
				...path,
				blindedHops: path.blindedHops.map((hop) => ({
					...hop,
					encryptedData: Buffer.from(hop.encryptedData)
				}))
			}));
			paths[1].blindedHops[
				paths[1].blindedHops.length - 1
			].encryptedData[0] ^= 1;
			const encoded = reviseBolt12(invoice, { paths });
			const pay = (
				partAmountMsat: bigint
			): ReturnType<NativeAssetPayments['payInvoice']> =>
				env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: encoded,
					asset: { assetId: env.assetId },
					partAmountMsat,
					maxFeeMsat: 0n
				});
			expect((await pay(25_000n)).payment.status).to.equal(
				native.node.PaymentStatus.PENDING
			);
			expect((await pay(25_000n)).payment.status).to.equal(
				native.node.PaymentStatus.FAILED
			);
			const refunded = env.services[0].quotes
				.list()
				.flatMap((quote) => quote.reservations)
				.filter((part) => part.state === 'failed');
			expect(refunded).to.have.length(1);
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			const final = await pay(50_000n);
			expect(final.payment.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				JSON.parse(final.payment.metadata!._assetBlindedFailedPaths)
			).to.have.length(1);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			expect(
				env.services[0].quotes
					.list()
					.flatMap((quote) => quote.reservations)
					.filter((part) => part.state === 'settled')
					.reduce((sum, part) => sum + BigInt(part.assetAmount), 0n)
			).to.equal(75n);
		} finally {
			env.close();
		}
	});
	for (const format of ['BOLT11', 'BOLT12'] as const)
		it(`restores a blinded ${format} asset invoice and settles public MPP shards by quoted value`, async () => {
			const env = await setup();
			try {
				const params = {
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: { assetId: env.assetId },
					amount: 75n,
					useBlindedPaths: true
				};
				let invoice: string, paymentHash: Buffer;
				if (format === 'BOLT12') {
					const offer = await env.services[1].createOffer(params);
					env.restart();
					await new Promise<void>((resolve) => setImmediate(resolve));
					const issued = issueBolt12(env.bob, offer.offer);
					invoice = native.offer.encodeBolt12Invoice(issued);
					paymentHash = issued.paymentHash;
				} else {
					const created = await env.services[1].createInvoice(params);
					invoice = created.bolt11;
					paymentHash = created.paymentHash;
				}
				const pay = (): ReturnType<NativeAssetPayments['payInvoice']> =>
					env.services[0].payInvoice({
						invoice,
						channelId: env.channelId,
						asset: params.asset,
						partAmountMsat: 37_500n,
						maxFeeMsat: 0n
					});
				const first = await pay();
				expect(first.assetAmount).to.equal(37n);
				expect(first.payment.status).to.equal(
					native.node.PaymentStatus.PENDING
				);
				expect(env.bob.getPayment(paymentHash)?.status).to.equal(
					native.node.PaymentStatus.PENDING
				);
				env.restart();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(env.services[0].reconcileReservations().retained).to.equal(1);
				await pay();
				expect(env.alice.getPayment(paymentHash)?.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(env.bob.getPayment(paymentHash)?.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(
					env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
				).to.equal(174n);
				expect(env.errors).to.deep.equal([]);
			} finally {
				env.close();
			}
		});
	for (const legacy of [false, true])
		it(`pays a blinded peer asset invoice through its encrypted quote alias (${
			legacy ? 'legacy25' : 'LND20'
		})`, async () => {
			const env = await setup();
			try {
				const invoice = await env.services[1].createInvoice({
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: { assetId: env.assetId },
					amount: 75n,
					useBlindedPaths: true
				});
				const decoded = native.invoice.decode(invoice.bolt11);
				expect(decoded.routingHints ?? []).to.have.length(0);
				expect(decoded.blindedPaths).to.have.length(1);
				expect(decoded.paymentSecret).to.equal(undefined);
				expect(decoded.blindedPaths![0].payInfo.cltvExpiryDelta).to.equal(
					40 + decoded.minFinalCltvExpiry!
				);
				const paid = await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: legacy
						? legacyInvoice(invoice.bolt11, invoice.paymentSecret)
						: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
				expect(paid.payment.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(paid.quote.request.id).to.deep.equal(invoice.quote.request.id);
				expect(paid.assetAmount).to.equal(75n);
				expect(
					env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
				).to.equal(175n);
				expect(env.errors).to.deep.equal([]);
			} finally {
				env.close();
			}
		});
	for (const version of ['BOLT11', 'BOLT12'])
		it(`receives a blinded asset ${version} invoice from an ordinary Bitcoin payer`, async () => {
			const env = await setup();
			try {
				await env.openOrdinary(env.charlie, env.alice, 3);
				const params = {
					peer: Buffer.from(env.alice.getNodeId(), 'hex'),
					asset: { assetId: env.assetId },
					amount: 75n,
					useBlindedPaths: true
				};
				const paid =
					version === 'BOLT11'
						? env.charlie.sendPayment(
								(await env.services[1].createInvoice(params)).bolt11
						  )
						: env.charlie.payBolt12Invoice(
								issueBolt12(
									env.bob,
									(await env.services[1].createOffer(params)).offer
								)
						  );
				expect(paid.status).to.equal(native.node.PaymentStatus.COMPLETED);
				expect(
					env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
				).to.equal(175n);
				expect(env.errors).to.deep.equal([]);
			} finally {
				env.close();
			}
		});
	for (const version of ['BOLT11', 'BOLT12'])
		it(`pays a blinded Bitcoin ${version} invoice with a quoted asset first hop`, async () => {
			const env = await setup();
			try {
				await env.openOrdinary(env.bob, env.charlie, 2);
				const invoice =
					version === 'BOLT11'
						? env.charlie.createInvoice({
								amountMsat: 75_000n,
								description: 'Blinded Bitcoin recipient',
								useBlindedPaths: true,
								blindedPathNumHops: 2
						  })
						: (() => {
								const issued = issueBolt12(
									env.charlie,
									env.charlie.createOffer({
										amount: 75_000n,
										description: 'Blinded Bitcoin recipient'
									}).offer
								);
								return {
									paymentHash: issued.paymentHash,
									bolt11: native.offer.encodeBolt12Invoice(issued)
								};
						  })();
				const paid = await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
				expect(paid.payment.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(paid.assetAmount).to.equal(75n);
				expect(env.charlie.getPayment(invoice.paymentHash)!.status).to.equal(
					native.node.PaymentStatus.COMPLETED
				);
				expect(env.errors).to.deep.equal([]);
			} finally {
				env.close();
			}
		});
	this.timeout(30000);
	it('recovers a pre-admission crash and retries the same invoice with the still-unused circuit', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			env.services[0].quotes.reserve(peer, invoice.quote.request.id, {
				circuit: `${env.channelId.toString('hex')}:OFFERED:0`,
				paymentHash: invoice.paymentHash.toString('hex'),
				assetAmount: '75',
				milliSatoshi: '75000'
			});
			env.services[0].close();
			const restored = new NativeAssetPayments({
				store: env.books[0],
				chainParamsHrp: 'taprt'
			});
			env.services[0] = restored;
			restored.bind(env.alice);
			expect(
				restored.quotes.get(peer, invoice.quote.request.id)!.reservations
			).to.have.length(0);
			const paid = await restored.payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(
				restored.quotes.get(peer, invoice.quote.request.id)!.reservations[0]
					.state
			).to.equal('settled');
		} finally {
			env.close();
		}
	});
	it('retains uncertain and mismatched recovery evidence and binds terminal outcomes to exact payment hashes and units', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const service = env.services[0];
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			service.quotes.reserve(peer, invoice.quote.request.id, {
				circuit: `${env.channelId.toString('hex')}:OFFERED:0`,
				paymentHash: invoice.paymentHash.toString('hex'),
				assetAmount: '75',
				milliSatoshi: '75000'
			});
			const state = env.alice
				.getRawChannel(env.channelId)!
				.getFullState() as native.channel.IChannelState;
			state.stateUncertain = true;
			expect(service.reconcileReservations().retained).to.equal(1);
			state.stateUncertain = false;
			state.localHtlcCounter = 1n;
			expect(service.reconcileReservations().retained).to.equal(1);
			const terminal: native.channel.IAuxiliaryHtlcResolution = {
				htlcId: 0n,
				direction: native.channel.HtlcDirection.OFFERED,
				paymentHash: hash('wrong recovery hash'),
				auxiliaryAmount: 75n,
				customRecords: lightning.htlcToCustomRecords({
					rfqId: invoice.quote.request.id,
					balances: [{ assetId: env.assetId, amount: 75n }]
				}),
				outcome: 'fulfilled'
			};
			state.auxiliaryState!.resolvedHtlcs = new Map([['OFFERED:0', terminal]]);
			expect(service.reconcileReservations().retained).to.equal(1);
			expect(() =>
				service.hooks.onHtlcResolved!({
					...terminal,
					state,
					peerPubkey: env.bob.getNodeId(),
					channelId: env.channelId
				})
			).to.throw('conflicts');
			terminal.paymentHash = invoice.paymentHash;
			terminal.auxiliaryAmount = 74n;
			expect(service.reconcileReservations().retained).to.equal(1);
			terminal.auxiliaryAmount = 75n;
			expect(service.reconcileReservations().settled).to.equal(1);
			expect(
				service.quotes.get(peer, invoice.quote.request.id)!.reservations[0]
					.state
			).to.equal('settled');
		} finally {
			env.close();
		}
	});
	it('restores a split asset invoice and settles only when actual accepted credits reach the bounded target', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			const send = (): native.node.IPaymentInfo => {
				const info = env.alice.getAuxiliaryChannelInfo(env.channelId)!;
				env.services[0].quotes.reserve(peer, invoice.quote.request.id, {
					circuit: `${env.channelId.toString('hex')}:OFFERED:${
						info.nextLocalHtlcId
					}`,
					paymentHash: invoice.paymentHash.toString('hex'),
					assetAmount: '37',
					milliSatoshi: '37000'
				});
				return env.alice.sendPaymentToRoute(
					{
						hops: [
							{
								pubkey: peer,
								shortChannelId: info.shortChannelId!,
								amountToForwardMsat: 37_500n,
								outgoingCltvValue: 40
							}
						]
					},
					invoice.paymentHash,
					40,
					invoice.paymentSecret,
					75_000n,
					undefined,
					undefined,
					{
						channelId: env.channelId,
						expectedHtlcId: info.nextLocalHtlcId,
						wireAmountMsat: 600_000n,
						customRecords: lightning.htlcToCustomRecords({
							rfqId: invoice.quote.request.id,
							balances: [{ assetId: env.assetId, amount: 37n }]
						})
					}
				);
			};
			expect(send().status).to.equal(native.node.PaymentStatus.PENDING);
			expect(env.bob.getPayment(invoice.paymentHash)?.status).not.to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(env.services[0].reconcileReservations().retained).to.equal(1);
			const outgoing = env.alice.getPayment(invoice.paymentHash)!;
			expect(outgoing.metadata?._auxiliaryPartAmounts).not.to.equal(undefined);
			env.restart();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(
				env.alice.getPayment(invoice.paymentHash)!.metadata
					?._auxiliaryPartAmounts
			).to.equal(outgoing.metadata?._auxiliaryPartAmounts);
			expect(env.bob.getRawChannel(env.channelId)!.getState()).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(env.alice.getRawChannel(env.channelId)!.getState()).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(env.services[0].reconcileReservations().retained).to.equal(1);
			const actualNow = Date.now;
			try {
				Date.now = (): number =>
					Number(invoice.quote.accept.expiry + 1n) * 1000;
				const pending = env.services[1].reconcileReservations();
				expect(pending.invoicesPruned).to.equal(0);
				expect(pending.quotesPruned).to.equal(0);
				expect(env.services[1].invoices.get(invoice.paymentHash)).not.to.equal(
					undefined
				);
			} finally {
				Date.now = actualNow;
			}
			send();
			expect(env.bob.getPayment(invoice.paymentHash)?.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				env.bob.getPayment(invoice.paymentHash)?.receivedMsat ??
					env.bob.getPayment(invoice.paymentHash)?.amountMsat
			).to.equal(75_000n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(174n);
			expect(
				env.services[0].quotes
					.get(peer, invoice.quote.request.id)!
					.reservations.map((reservation) => reservation.state)
			).to.deep.equal(['settled', 'settled']);
		} finally {
			env.close();
		}
	});
	it('prunes retired invoice and quote policies only after expiry and without unresolved circuits', async () => {
		const env = await setup();
		const actualNow = Date.now;
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 20n,
				expirySeconds: 60
			});
			Date.now = (): number => Number(invoice.quote.accept.expiry + 1n) * 1000;
			const state = env.bob
				.getRawChannel(env.channelId)!
				.getFullState() as native.channel.IChannelState;
			state.restoreRecencyUnproven = true;
			expect(env.services[1].reconcileReservations().invoicesPruned).to.equal(
				0
			);
			state.restoreRecencyUnproven = false;
			expect(env.services[1].reconcileReservations().invoicesPruned).to.equal(
				1
			);
			expect(env.services[1].invoices.get(invoice.paymentHash)).to.equal(
				undefined
			);
			expect(
				env.services[1].quotes.get(
					Buffer.from(env.alice.getNodeId(), 'hex'),
					invoice.quote.request.id
				)
			).to.equal(undefined);
			expect(env.services[0].reconcileReservations().quotesPruned).to.equal(1);
		} finally {
			Date.now = actualNow;
			env.close();
		}
	});
	it('pays the original one-unit receive quote despite a lossy inverse conversion', async () => {
		const env = await setup(3n);
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 1n
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.assetAmount).to.equal(1n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(101n);
		} finally {
			env.close();
		}
	});
	it('pays a Bitcoin invoice through a real native asset channel and settles both quote reservations', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.bob, env.charlie, 2);
			const invoice = env.charlie.createInvoice({
				amountMsat: 75_000n,
				description: 'Bitcoin paid with channel assets'
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(env.errors).to.deep.equal([]);
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.assetAmount).to.equal(75n);
			expect(paid.payment.amountMsat).to.equal(75_000n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			const left = env.services[0].quotes.get(
				Buffer.from(env.bob.getNodeId(), 'hex'),
				paid.quote.request.id
			)!;
			const right = env.services[1].quotes.get(
				Buffer.from(env.alice.getNodeId(), 'hex'),
				paid.quote.request.id
			)!;
			expect(left.reservations.map((row) => row.state)).to.deep.equal([
				'settled'
			]);
			expect(right.reservations.map((row) => row.state)).to.deep.equal([
				'settled'
			]);
			const reloaded = new lightning.QuoteBook(
				new BeignetLightningStore(env.stores[0])
			);
			expect(
				reloaded.get(
					Buffer.from(env.bob.getNodeId(), 'hex'),
					paid.quote.request.id
				)
			).to.deep.equal(left);
		} finally {
			env.close();
		}
	});
	it('receives assets from an ordinary Bitcoin payer through the invoice RFQ alias', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.charlie, env.alice, 3);
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const decoded = native.invoice.decode(invoice.bolt11);
			expect(decoded.routingHints).to.have.length(1);
			expect(
				decoded.routingHints![0][0].shortChannelId.readBigUInt64BE()
			).to.equal(invoice.quote.scid);
			expect(invoice.milliSatoshi).to.equal(75_000n);
			const payment = env.charlie.sendPayment(invoice.bolt11);
			expect(env.errors).to.deep.equal([]);
			expect(payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			for (const [service, peer] of [
				[env.services[0], env.bob],
				[env.services[1], env.alice]
			] as const)
				expect(
					service.quotes
						.get(
							Buffer.from(peer.getNodeId(), 'hex'),
							invoice.quote.request.id
						)!
						.reservations.map((row) => row.state)
				).to.deep.equal(['settled']);
			const restored = new lightning.AssetInvoiceBook(
				new BeignetLightningStore(env.stores[1])
			);
			expect(restored.get(invoice.paymentHash)!.amount).to.equal(75n);
			expect(env.bob.getPayment(invoice.paymentHash)!.amountMsat).to.equal(
				75_000n
			);
		} finally {
			env.close();
		}
	});

	it('pays a peer asset invoice directly using its existing receive quote', async () => {
		const env = await setup();
		try {
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const paid = await env.services[0].payInvoice({
				channelId: env.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: env.assetId },
				maxFeeMsat: 0n
			});
			expect(paid.payment.status).to.equal(native.node.PaymentStatus.COMPLETED);
			expect(paid.quote.request.id.equals(invoice.quote.request.id)).to.equal(
				true
			);
			expect(paid.assetAmount).to.equal(75n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(175n);
			for (const [service, peer] of [
				[env.services[0], env.bob],
				[env.services[1], env.alice]
			] as const)
				expect(
					service.quotes
						.get(
							Buffer.from(peer.getNodeId(), 'hex'),
							invoice.quote.request.id
						)!
						.reservations.map((row) => row.state)
				).to.deep.equal(['settled']);
		} finally {
			env.close();
		}
	});

	it('keeps concurrently requested asset payments on distinct durable circuits', async () => {
		const env = await setup();
		try {
			const invoices = await Promise.all(
				[0, 1].map(() =>
					env.services[1].createInvoice({
						peer: Buffer.from(env.alice.getNodeId(), 'hex'),
						asset: { assetId: env.assetId },
						amount: 75n
					})
				)
			);
			const paid = await Promise.all(
				invoices.map((invoice) =>
					env.services[0].payInvoice({
						channelId: env.channelId,
						invoice: invoice.bolt11,
						asset: { assetId: env.assetId },
						maxFeeMsat: 0n
					})
				)
			);
			expect(paid.map((result) => result.payment.status)).to.deep.equal([
				native.node.PaymentStatus.COMPLETED,
				native.node.PaymentStatus.COMPLETED
			]);
			const circuits = paid.map(
				(result) =>
					env.services[0].quotes.get(
						Buffer.from(env.bob.getNodeId(), 'hex'),
						result.quote.request.id
					)!.reservations[0].circuit
			);
			expect(new Set(circuits).size).to.equal(2);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(750n);
		} finally {
			env.close();
		}
	});

	it('releases only the refused quote when reentrant admission consumes its proposed HTLC ID', async () => {
		const env = await setup();
		try {
			const invoices = await Promise.all(
				[0, 1].map(() =>
					env.services[1].createInvoice({
						peer: Buffer.from(env.alice.getNodeId(), 'hex'),
						asset: { assetId: env.assetId },
						amount: 75n
					})
				)
			);
			const pay = (index: number) =>
				env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoices[index].bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
			const manager = env.alice.getChannelManager();
			const original = manager.addHtlc.bind(manager);
			let nested = false;
			let inner: ReturnType<typeof pay> | undefined;
			manager.addHtlc = (...args): native.channel.ChannelResult => {
				if (!nested) {
					nested = true;
					inner = pay(1);
				}
				return original(...args);
			};
			const refused = await pay(0);
			const admitted = await inner!;
			expect(refused.payment.status).to.equal(native.node.PaymentStatus.FAILED);
			expect(admitted.payment.status).to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			const peer = Buffer.from(env.bob.getNodeId(), 'hex');
			expect(
				env.services[0].quotes.get(peer, invoices[0].quote.request.id)!
					.reservations
			).to.have.length(0);
			expect(
				env.services[0].quotes.get(peer, invoices[1].quote.request.id)!
					.reservations[0].state
			).to.equal('settled');
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
			).to.equal(1n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(825n);
		} finally {
			env.close();
		}
	});

	it('rejects a Bitcoin-only payment of an asset invoice before releasing its preimage', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.charlie, env.bob, 4);
			const invoice = await env.services[1].createInvoice({
				peer: Buffer.from(env.alice.getNodeId(), 'hex'),
				asset: { assetId: env.assetId },
				amount: 75n
			});
			const payment = env.charlie.sendPaymentToRoute(
				{
					hops: [
						{
							pubkey: Buffer.from(env.bob.getNodeId(), 'hex'),
							shortChannelId: Buffer.alloc(8),
							amountToForwardMsat: invoice.milliSatoshi,
							outgoingCltvValue: 40
						}
					]
				},
				invoice.paymentHash,
				40,
				invoice.paymentSecret,
				invoice.milliSatoshi
			);
			expect(payment.status).to.equal(native.node.PaymentStatus.FAILED);
			expect(env.bob.getPayment(invoice.paymentHash)?.status).not.to.equal(
				native.node.PaymentStatus.COMPLETED
			);
			expect(
				env.bob.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(100n);
			const quote = env.services[1].quotes.get(
				Buffer.from(env.alice.getNodeId(), 'hex'),
				invoice.quote.request.id
			)!;
			expect(quote.reservations).to.deep.equal([]);
		} finally {
			env.close();
		}
	});

	it('refuses asset liquidity shortfalls before reserving or admitting an HTLC', async () => {
		const env = await setup();
		try {
			await env.openOrdinary(env.bob, env.charlie, 5);
			const invoice = env.charlie.createInvoice({
				amountMsat: 1_000_000n,
				description: 'More assets than available'
			});
			let failure: unknown;
			try {
				await env.services[0].payInvoice({
					channelId: env.channelId,
					invoice: invoice.bolt11,
					asset: { assetId: env.assetId },
					maxFeeMsat: 0n
				});
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).to.include(
				'Insufficient available channel assets'
			);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.nextLocalHtlcId
			).to.equal(0n);
			expect(
				env.alice.getAuxiliaryChannelInfo(env.channelId)!.localAssetBalance
			).to.equal(900n);
			expect(env.alice.getPayment(invoice.paymentHash)).to.equal(undefined);
		} finally {
			env.close();
		}
	});
});
