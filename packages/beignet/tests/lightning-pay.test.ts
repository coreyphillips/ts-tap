import { expect } from 'chai';
import { lightning } from 'ts-tap';
import * as entry from '../src/lightning';
import { native } from '../src/lightning-engine';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import {
	ENGINE_API,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	KEY,
	payable,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type Payable,
	type Started
} from './lightning-fakes';
import { engineStatesItsOwnContract } from './lightning-fakes';

const ROWS = 'tap/ln/tap/channel/v1/';
const fetchProvenance = async (): Promise<never> => {
	throw new Error('not reached in this test');
};
/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};

/**
 * Payments made for real: the service, the payments and the quote book are
 * the library's own, and the engine is the fake node, which takes an HTLC
 * into its channel, ends it through the provider's hook, and forgets a
 * payment that ended a day later, as the engine does.
 */
describe('a payment of the Lightning entry, and the record the wallet keeps of it', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const { OUTGOING } = native.node.PaymentDirection;
	const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
	const { OFFERED } = native.channel.HtlcDirection;
	type Made = Started &
		Payable & {
			key: string;
			row(): entry.AssetPaymentView & Record<string, unknown>;
		};
	const ready = (units = 25n): Made => {
		const started = startedService();
		const paying = payable(started, units);
		const key = paying.paymentHash.toString('hex');
		return Object.assign(started, paying, {
			key,
			row: () => JSON.parse(started.backend.rows.get(ROWS + 'sent/' + key)!)
		});
	};
	const payments = (made: Started): entry.AssetLightningEvent[] =>
		made.events.filter((event) => event.type === 'payment');
	/** Delivers the end of an HTLC to the provider, as the engine does. */
	const deliver = (
		made: Made,
		htlcId: bigint,
		outcome: 'fulfilled' | 'failed'
	): void =>
		(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
			.onHtlcResolved!({
			htlcId,
			direction: OFFERED,
			paymentHash: made.paymentHash,
			auxiliaryAmount: 25n,
			outcome,
			state: made.channel.state as never,
			peerPubkey: made.channel.info.peerPubkey,
			channelId: made.channel.info.channelId
		});
	/** The engine ends an HTLC and the hook is not delivered: a crash before it ran. */
	const endUnheard = (
		made: Made,
		htlcId: bigint,
		outcome: 'fulfilled' | 'failed'
	): void => {
		const hooks = made.node.hooks;
		made.node.hooks = undefined;
		made.node.endHtlc(made.channel, htlcId, outcome, {
			preimage: made.preimage
		});
		made.node.hooks = hooks;
	};

	describe('the send', () => {
		it('asks for a route whose final expiry is three blocks over the delta the invoice asks for, as lnd pays', async () => {
			const made = ready();
			const route = made.node.queryAuxiliaryRoute as (
				...a: unknown[]
			) => unknown;
			const asked: unknown[] = [];
			made.node.queryAuxiliaryRoute = (...args: unknown[]): unknown => {
				asked.push(args[4]);
				return route(...args);
			};
			await made.pay();
			// The test invoice asks for 18. A payee one block ahead of this
			// wallet's chain refuses an expiry of exactly its minimum.
			expect(asked).to.not.deep.equal([]);
			expect(asked.every((delta) => delta === 21)).to.equal(true);
		});

		it('goes out as one HTLC that carries the asset records, under the quote, over the channel named', async () => {
			const made = ready();
			const view = await made.pay();
			expect(view).to.deep.include({
				status: 'pending',
				assetAmount: 25n,
				attempt: 1,
				htlcId: 0n
			});
			expect(made.node.sends).to.have.length(1);
			const [route, hash, cltv, secret, total, , , , options] = made.node
				.sends[0] as [
				{ hops: { amountToForwardMsat: bigint }[] },
				Buffer,
				number,
				Buffer,
				bigint,
				unknown,
				unknown,
				unknown,
				{
					assetPayment: {
						expectedHtlcId: bigint;
						channelId: Buffer;
						wireAmountMsat: bigint;
						customRecords: Map<bigint, Buffer>;
					};
				}
			];
			expect(route.hops).to.have.length(1);
			expect(route.hops[0].amountToForwardMsat).to.equal(25_000n);
			expect(hash.equals(made.paymentHash)).to.equal(true);
			expect(cltv).to.equal(18);
			expect(secret.equals(Buffer.alloc(32, 7))).to.equal(true);
			expect(total).to.equal(25_000n);
			// The asset side is the trailing options object and nothing else.
			expect(made.node.sends[0]).to.have.length(9);
			expect(made.node.sends[0].slice(5, 8)).to.deep.equal([
				undefined,
				undefined,
				undefined
			]);
			const sent = options.assetPayment;
			expect(sent.expectedHtlcId).to.equal(0n);
			expect(sent.channelId.equals(made.channel.info.channelId)).to.equal(true);
			// Upstream's 354 satoshis carry an asset HTLC on the wire.
			expect(sent.wireAmountMsat).to.equal(355_000n);
			const htlc = lightning.htlcFromCustomRecords(sent.customRecords);
			expect(htlc.balances).to.have.length(1);
			expect(htlc.balances[0].amount).to.equal(25n);
			expect(htlc.rfqId!.equals(Buffer.alloc(32, 1))).to.equal(true);
			// The HTLC is in the channel, so nothing is set aside beside it.
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			expect(
				(
					made.channel.state.htlcs as Map<string, { auxiliaryAmount: bigint }>
				).get('offered-0')!.auxiliaryAmount
			).to.equal(25n);
		});

		it('refuses before anything is sent: above the bound, more than the channel holds, a quote that is gone', async () => {
			const made = ready();
			expect(await rejection(made.pay(24n))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND'
			);
			made.channel.info.localAssetBalance = 24n;
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
			);
			made.channel.info.localAssetBalance = 50n;
			expect(
				await rejection(
					made.service.payInvoice({
						quoteId: Buffer.alloc(32, 0xee),
						maxAssetAmount: 25n
					})
				)
			).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			// A quote the book no longer has, with its row still there.
			const gone = made.quote(0x70);
			for (const key of [...made.backend.rows.keys()])
				if (key.includes('tap/quotes/') && key.endsWith(gone.toString('hex')))
					made.backend.rows.delete(key);
			expect(
				await rejection(
					made.service.payInvoice({ quoteId: gone, maxAssetAmount: 25n })
				)
			).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include.members([
				'ERR_BEIGNET_LN_PRICE_BOUND',
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND',
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			]);
		});

		it('refuses a payment this side has no Bitcoin left to carry, says how much is missing, and pays with the same quote once it has', async () => {
			const made = ready();
			const channel = made.channel as typeof made.channel & {
				spendableMsat?: bigint;
			};
			// An engine that does not say is asked nothing.
			expect(made.service.channels()[0]).to.include({ carrierSatoshis: 355n });
			expect(made.service.channels()[0].sendablePayments).to.equal(undefined);
			// One millisatoshi short of the 355 satoshis a payment carries.
			channel.spendableMsat = 354_999n;
			expect(made.service.channels()[0]).to.include({
				carrierSatoshis: 355n,
				spendableSatoshis: 354n,
				sendablePayments: 0
			});
			let refused:
				{ code?: string; details?: Record<string, unknown> } | undefined;
			await made.pay().catch((error: typeof refused) => {
				refused = error;
			});
			expect(refused?.code).to.equal('ERR_BEIGNET_LN_CARRIER_UNFUNDED');
			expect(refused?.details).to.deep.equal({
				channelId: made.channel.info.channelId.toString('hex'),
				carrierSatoshis: 355n,
				spendableSatoshis: 354n,
				missingSatoshis: 1n
			});
			expect(String(refused)).to.contain('1 sat are missing');
			// A price is not given either, for the same reason.
			expect(
				await rejection(
					made.service.quotePayment({
						invoice: made.invoice,
						asset: { assetId: FUNDED_ASSET },
						channelId: made.channel.info.channelId
					})
				)
			).to.equal('ERR_BEIGNET_LN_CARRIER_UNFUNDED');
			// Nothing was sent, written or set aside.
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			// Exactly what a payment carries: one payment, and the quote that
			// was refused pays it.
			channel.spendableMsat = 355_000n;
			expect(made.service.channels()[0]).to.include({ sendablePayments: 1 });
			await made.pay();
			expect(made.node.sends).to.have.length(1);
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include.members([
				'ERR_BEIGNET_LN_CARRIER_UNFUNDED',
				'ERR_BEIGNET_LN_PEER_OFFLINE'
			]);
		});

		it('refuses to pay while the peer of the channel is away, and pays with the same quote once it is back', async () => {
			const made = ready();
			const peers = made.node.peers;
			made.node.peers = [];
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_PEER_OFFLINE'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			made.node.peers = peers;
			await made.pay();
			expect(made.node.sends).to.have.length(1);
		});

		it('refuses an invoice of another network, one that expired, and a channel that does not carry the asset', async () => {
			const made = ready();
			made.node.getNodeInfo = (): { network: string } => ({
				network: native.invoice.Network.MAINNET
			});
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_BAD_INVOICE'
			);
			made.node.getNodeInfo = (): { network: string } => ({
				network: native.invoice.Network.REGTEST
			});
			made.node.queryAuxiliaryRoute = (): null => null;
			expect(await rejection(made.pay())).to.equal('ERR_BEIGNET_LN_PAYMENT');
			made.clock.now += 2_592_000n;
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_INVOICE_EXPIRED'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
		});
	});

	describe('the handover', () => {
		it('is on record, with the try and the circuit it leaves on, in the write that precedes the engine call', async () => {
			const made = ready();
			const send = made.node.sendPaymentToRoute as (...a: unknown[]) => unknown;
			let before: Record<string, unknown> | undefined;
			made.node.sendPaymentToRoute = (...args: unknown[]): unknown => {
				before = made.row();
				return send(...args);
			};
			await made.pay();
			expect(before).to.deep.equal({
				assetAmount: '25',
				channelId: made.channel.info.channelId.toString('hex'),
				at: '1000',
				status: 'pending',
				attempt: 1,
				handedOver: true,
				htlcId: '0'
			});
			// Once the engine answered, the row says its record is of this try.
			expect(made.row()).to.deep.equal({ ...before, accepted: true });
			// The quote paid once.
			expect(
				await rejection(
					made.service.payInvoice({
						quoteId: Buffer.alloc(32, 1),
						maxAssetAmount: 25n
					})
				)
			).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
		});

		it('sends nothing when the row cannot be written', async () => {
			const made = ready();
			const quoteId = made.quote(0x33);
			const set = made.backend.set;
			made.backend.set = (key, value): void => {
				if (key.includes('/sent/')) throw new Error('disk');
				set(key, value);
			};
			expect(
				await rejection(
					made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
				)
			).to.equal('ERR_BEIGNET_LN_PAYMENT');
			made.backend.set = set;
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			// The reservation was given back, and the quote still pays.
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			expect(
				await made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
			).to.deep.include({ status: 'pending' });
		});

		it('resolves, and does not reject, when the call fails after the engine took the HTLC', async () => {
			const made = ready();
			made.node.answer = 'lose';
			expect(await made.pay()).to.deep.include({
				status: 'pending',
				attempt: 1,
				htlcId: 0n
			});
			expect(made.errors.map(String)).to.deep.equal([
				'Error: the socket closed'
			]);
			expect(made.row()).to.deep.include({ handedOver: true, accepted: true });
			// It is with the engine: not paid again.
			made.node.answer = 'take';
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(made.node.sends).to.have.length(1);
		});

		it('is not taken as sent when the engine put the HTLC out without the asset records: the call rejects, and the record of what the engine holds stays', async () => {
			const made = ready();
			made.node.dropsRecords = true;
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_RECORDS_UNCONFIRMED'
			);
			// The engine holds a payment under the hash, so the record stays
			// and says what is not known of it.
			expect(made.row()).to.deep.include({
				handedOver: true,
				accepted: true,
				recordsUnconfirmed: true
			});
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				assetRecordsUnconfirmed: true
			});
			// Not paid a second time while that try is with the engine.
			made.node.dropsRecords = false;
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(made.node.sends).to.have.length(1);
		});

		it('is not taken as sent when the HTLC is in its channel with other asset records than it was sent with', async () => {
			const made = ready();
			// Asset records, of the same asset, for another amount.
			made.node.altersRecords = (): Map<bigint, Buffer> =>
				lightning.htlcToCustomRecords({
					balances: [{ assetId: FUNDED_ASSET, amount: 1n }]
				});
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_RECORDS_UNCONFIRMED'
			);
			expect(made.row()).to.deep.include({ recordsUnconfirmed: true });
		});

		it('concludes nothing from what the engine does not show: a payment it lists nothing of is taken as sent', async () => {
			const made = ready();
			// As for a payment whose record has left the engine's memory.
			made.node.getAuxiliaryPaymentHtlcs = (): unknown[] => [];
			expect(await made.pay()).to.deep.include({ status: 'pending' });
			expect(made.row()).to.not.have.property('recordsUnconfirmed');
			expect(made.service.payment(made.paymentHash)).to.not.have.property(
				'assetRecordsUnconfirmed'
			);
		});

		for (const outcome of ['fulfilled', 'failed'] as const)
			it(`never flags or rejects a payment whose HTLC was ${outcome} before the read: it is listed without its records, and its end stands`, async () => {
				const made = ready();
				const send = made.node.sendPaymentToRoute as (
					...args: unknown[]
				) => unknown;
				// As over a loopback: the whole payment runs inside the send.
				made.node.sendPaymentToRoute = (...args: unknown[]): unknown => {
					const payment = send(...args);
					made.node.endHtlc(
						made.channel,
						0n,
						outcome,
						outcome === 'fulfilled' ? { preimage: made.preimage } : {}
					);
					return payment;
				};
				const view = await made.pay();
				// Listed with what it was worth, and without what it carried.
				const listed = (
					made.node.getAuxiliaryPaymentHtlcs as (hash: Buffer) => unknown[]
				)(made.paymentHash) as Record<string, unknown>[];
				expect(listed).to.have.length(1);
				expect(listed[0]).to.deep.include({ htlcId: 0n });
				expect(listed[0].amountMsat).to.be.a('bigint');
				expect(listed[0]).to.not.have.property('htlc');
				// Absence after the end proves nothing.
				expect(view).to.deep.include({
					status: outcome === 'fulfilled' ? 'complete' : 'failed',
					attempt: 1
				});
				expect(view).to.not.have.property('assetRecordsUnconfirmed');
				expect(made.row()).to.not.have.property('recordsUnconfirmed');
				// The end the host wrote inside the send was not written over.
				expect(made.row()).to.deep.include({
					status: outcome === 'fulfilled' ? 'complete' : 'failed',
					accepted: true
				});
				expect(made.errors).to.deep.equal([]);
			});

		it('hands nothing to an engine that does not state how it takes the asset side of a payment', async function (this: Mocha.Context): Promise<void> {
			if (engineStatesItsOwnContract()) this.skip();
			const made = ready();
			const surfaces = ENGINE_API.surfaces.slice();
			ENGINE_API.surfaces = surfaces.filter(
				(name) => name !== 'sendPaymentToRoute:assetPayment'
			);
			try {
				expect(await rejection(made.pay())).to.equal(
					'ERR_BEIGNET_LN_UNSUPPORTED'
				);
			} finally {
				ENGINE_API.surfaces = surfaces;
			}
			// Nothing was sent, and nothing is on record.
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			// With the surface stated, the records go in the one place the
			// engine reads them: the trailing options.
			await made.pay();
			const [sent] = made.node.sends;
			expect(sent).to.have.length(9);
			expect(sent[7]).to.equal(undefined);
			expect(sent[8]).to.have.property('assetPayment');
		});

		for (const [reason, code] of [
			[undefined, 'ERR_BEIGNET_LN_SPENDING_LIMIT'],
			['SPENDING_LIMIT_EXCEEDED', 'ERR_BEIGNET_LN_SPENDING_LIMIT'],
			['SERVICE_DRAINING', 'ERR_BEIGNET_LN_SERVICE_DRAINING'],
			['A_REASON_OF_LATER', 'ERR_BEIGNET_LN_PAYMENT']
		] as const)
			it(`refuses with ${code} when the engine refuses the payment${
				reason ? ` for ${reason}` : ' and gives no reason'
			}, with the reason in the details and nothing on record`, async () => {
				const made = ready();
				const send = made.node.sendPaymentToRoute;
				made.node.sendPaymentToRoute = (): never => {
					throw Object.assign(new Error('not now'), {
						name: 'AuxiliaryPaymentError',
						code: 'ASSET_PAYMENT_REFUSED',
						...(reason ? { reason } : {})
					});
				};
				let refusal: { code?: string; details?: unknown } = {};
				try {
					await made.pay();
				} catch (error) {
					refusal = error as typeof refusal;
				}
				expect(refusal.code).to.equal(code);
				expect(refusal.details).to.deep.equal(reason ? { reason } : {});
				// Each of them means that nothing left this wallet.
				expect(entry.ASSET_PAYMENT_REFUSALS).to.include(code);
				expect(made.service.payment(made.paymentHash)).to.equal(undefined);
				expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
				// The same invoice pays once the engine takes payments again.
				made.node.sendPaymentToRoute = send;
				expect(await made.pay()).to.deep.include({ status: 'pending' });
			});

		it('rejects with ERR_BEIGNET_LN_HTLC_NOT_ADMITTED when the channel refuses the HTLC at its add, though the engine failed its record of it, keeps nothing, and pays with the same quote once the channel takes it', async () => {
			const made = ready();
			const quoteId = made.quote(0x34);
			made.node.answer = 'not-admitted';
			let refused: { code?: string; details?: Record<string, unknown> } = {};
			try {
				await made.service.payInvoice({ quoteId, maxAssetAmount: 25n });
			} catch (error) {
				refused = error as typeof refused;
			}
			expect(refused.code).to.equal('ERR_BEIGNET_LN_HTLC_NOT_ADMITTED');
			expect(refused.details).to.deep.include({
				channelId: made.channel.info.channelId.toString('hex')
			});
			expect(refused.details?.reason).to.be.a('string');
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(
				'ERR_BEIGNET_LN_HTLC_NOT_ADMITTED'
			);
			// The engine failed its record in the same write, and nothing left:
			// no row, nothing reserved, the HTLC id unused.
			expect(made.node.getPayment(made.paymentHash)).to.deep.include({
				status: FAILED
			});
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.backend.rows.has(ROWS + 'sent/' + made.key)).to.equal(false);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			expect(made.channel.info.nextLocalHtlcId).to.equal(0n);
			expect(made.errors).to.deep.equal([]);
			made.node.answer = 'take';
			expect(
				await made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
			).to.deep.include({ status: 'pending', attempt: 1, htlcId: 0n });
		});

		it('rejects when the engine took nothing, and the record of the try before stands', async () => {
			const made = ready();
			made.node.answer = 'refuse';
			let thrown: { code?: string; message?: string } = {};
			await made.pay().catch((error) => {
				thrown = error;
			});
			expect(thrown.code).to.equal('ERR_BEIGNET_LN_PAYMENT');
			expect(thrown.message).to.contain('the payment was not sent');
			// With no try before, a refusal leaves no record at all.
			expect(made.service.payment(made.paymentHash)).to.equal(undefined);
			expect(made.backend.rows.has(ROWS + 'sent/' + made.key)).to.equal(false);
			// A try that failed, then one the engine refuses: the first stands.
			made.node.answer = 'take';
			await made.pay();
			made.node.endHtlc(made.channel, 0n, 'failed', {
				failureReason: 'no route'
			});
			await settle();
			const first = made.service.payment(made.paymentHash);
			expect(first).to.deep.include({
				status: 'failed',
				failure: 'no route',
				attempt: 1
			});
			made.node.answer = 'refuse';
			expect(await rejection(made.pay())).to.equal('ERR_BEIGNET_LN_PAYMENT');
			expect(made.service.payment(made.paymentHash)).to.deep.equal(first);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
		});
	});

	describe('the end of a payment', () => {
		it('is written down by the host as the engine reports it, with the preimage, and said in an event', async () => {
			const made = ready();
			await made.pay();
			made.node.endHtlc(made.channel, 0n, 'fulfilled', {
				preimage: made.preimage
			});
			// On record before the hook returned: nothing is put off.
			expect(made.row()).to.deep.include({
				status: 'complete',
				preimage: made.preimage.toString('hex')
			});
			await settle();
			const view = made.service.payment(made.paymentHash)!;
			expect(view).to.deep.include({
				status: 'complete',
				assetAmount: 25n,
				attempt: 1
			});
			expect(view.preimage!.equals(made.preimage)).to.equal(true);
			expect(payments(made)).to.deep.equal([
				{
					type: 'payment',
					paymentHash: made.paymentHash,
					attempt: 1,
					status: 'complete',
					assetAmount: 25n,
					channelId: made.channel.info.channelId,
					parts: 1
				}
			]);
			// The end is the wallet's own: the engine may forget it.
			made.clock.now += 200_000n;
			expect(made.node.getPayment(made.paymentHash)).to.equal(undefined);
			expect(made.service.payment(made.paymentHash)).to.deep.equal(view);
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
		});

		it('is written down with no service running, since the provider is the host', async () => {
			const made = ready();
			await made.pay();
			made.service.close();
			made.node.endHtlc(made.channel, 0n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.row()).to.deep.include({
				status: 'complete',
				preimage: made.preimage.toString('hex')
			});
			// The engine forgets the payment before the wallet is opened again.
			made.clock.now += 200_000n;
			const again = made.host.start(made.wallet, {
				fetchProvenance,
				now: (): bigint => made.clock.now
			});
			expect(again.payment(made.paymentHash)).to.deep.include({
				status: 'complete',
				assetAmount: 25n
			});
		});

		it('is delivered again when the hook could not write, as inside a storage transaction of the engine', async () => {
			const made = ready();
			await made.pay();
			// A hook the engine called inside a transaction of its own cannot
			// open one: it fails loudly, and the engine keeps the outcome.
			expect(() =>
				made.backend.engineTransaction(() => deliver(made, 0n, 'fulfilled'))
			).to.throw(/storage refused the transaction/);
			expect(made.row()).to.deep.include({ status: 'pending' });
			deliver(made, 0n, 'fulfilled');
			expect(made.row()).to.deep.include({ status: 'complete' });
			// And once more, as after a crash: nothing changes.
			const row = made.row();
			deliver(made, 0n, 'fulfilled');
			deliver(made, 0n, 'failed');
			expect(made.row()).to.deep.equal(row);
		});

		it('is read from the engine while it still knows the payment: complete only with the preimage', async () => {
			const made = ready();
			await made.pay();
			const record = made.node.payments.get(made.key) as Record<
				string,
				unknown
			>;
			record.status = COMPLETED;
			// No preimage, or not this payment's: not proof of anything.
			expect(made.service.payment(made.paymentHash)!.status).to.equal(
				'pending'
			);
			record.preimage = Buffer.alloc(32, 0xff);
			expect(made.service.payment(made.paymentHash)!.status).to.equal(
				'pending'
			);
			record.preimage = made.preimage;
			record.route = { totalFeeMsat: 7n };
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'complete',
				feeMsat: 7n
			});
			// Final, whatever the engine says later.
			record.status = FAILED;
			expect(made.service.payment(made.paymentHash)!.status).to.equal(
				'complete'
			);
		});
	});

	describe('an engine that forgets', () => {
		it('never makes a payment that was handed over read as failed: it stays pending and says the engine has no record', async () => {
			const made = ready();
			await made.pay();
			// The HTLC settles, the hook is never heard, and a day later the
			// engine has pruned the record.
			endUnheard(made, 0n, 'fulfilled');
			made.clock.now += 90_000n;
			expect(made.node.getPayment(made.paymentHash)).to.equal(undefined);
			await made.service.resume();
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				engineHasNoRecord: true,
				attempt: 1,
				htlcId: 0n
			});
			expect(payments(made)).to.deep.equal([]);
			// The invoice is never handed to the engine again from such a row.
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(
				await rejection(
					made.service.quotePayment({
						invoice: made.invoice,
						asset: { assetId: Buffer.alloc(32, 1) }
					})
				)
			).to.equal('ERR_BEIGNET_LN_ALREADY_PAID');
			expect(made.node.sends).to.have.length(1);
			// However long it takes, and after a restart.
			made.clock.now += 10_000_000n;
			await made.service.resume();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				engineHasNoRecord: true
			});
			// The end, should the engine still deliver it, is taken.
			deliver(made, 0n, 'fulfilled');
			const view = made.service.payment(made.paymentHash)!;
			expect(view.status).to.equal('complete');
			expect(view.engineHasNoRecord).to.equal(undefined);
		});

		it('does not say so while the channel still holds an HTLC of the payment, or the engine a record', async () => {
			const made = ready();
			await made.pay();
			// The engine's record is gone, the HTLC is still in the channel.
			made.node.payments.delete(made.key);
			await made.service.resume();
			const view = made.service.payment(made.paymentHash)!;
			expect(view.status).to.equal('pending');
			expect(view.engineHasNoRecord).to.equal(undefined);
			// A record that comes back takes the note away again.
			(made.channel.state.htlcs as Map<string, unknown>).clear();
			expect(
				made.service.payment(made.paymentHash)!.engineHasNoRecord
			).to.equal(true);
			made.node.payments.set(made.key, {
				paymentHash: made.paymentHash,
				direction: OUTGOING,
				status: PENDING
			});
			expect(
				made.service.payment(made.paymentHash)!.engineHasNoRecord
			).to.equal(undefined);
		});

		it('takes no failure from a record the engine holds of an earlier try', async () => {
			const made = ready();
			// As after a crash between the write and the engine call: the row
			// of a second try, which the engine never answered, beside the
			// engine's record of the first, which failed.
			made.backend.set(
				ROWS + 'sent/' + made.key,
				JSON.stringify({
					assetAmount: '25',
					channelId: made.channel.info.channelId.toString('hex'),
					at: '1000',
					status: 'pending',
					attempt: 2,
					handedOver: true,
					htlcId: '1'
				})
			);
			made.node.payments.set(made.key, {
				paymentHash: made.paymentHash,
				direction: OUTGOING,
				status: FAILED,
				failureReason: 'temporary'
			});
			await made.service.resume();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				attempt: 2
			});
			expect(payments(made)).to.deep.equal([]);
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			// The engine lists the HTLC of this try for the payment: the
			// failure is its own.
			made.node.getAuxiliaryPaymentHtlcs = (): unknown[] => [
				{ channelId: made.channel.info.channelId, htlcId: 1n, amountMsat: 0n }
			];
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'failed',
				failure: 'temporary',
				attempt: 2
			});
		});
	});

	describe('one try after another', () => {
		it('never has the late end of one try written onto the next', async () => {
			const made = ready();
			await made.pay();
			// The engine marks the first try failed. Its hook is not heard yet.
			endUnheard(made, 0n, 'failed');
			await made.service.resume();
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'failed',
				attempt: 1,
				htlcId: 0n
			});
			// The second try: another quote, another HTLC.
			expect(await made.pay()).to.deep.include({
				status: 'pending',
				attempt: 2,
				htlcId: 1n
			});
			// The end of the first try is delivered now, late or again.
			deliver(made, 0n, 'failed');
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				attempt: 2,
				htlcId: 1n
			});
			deliver(made, 0n, 'fulfilled');
			await settle();
			expect(made.service.payment(made.paymentHash)!.status).to.equal(
				'pending'
			);
			// The second try settles.
			made.node.endHtlc(made.channel, 1n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'complete',
				attempt: 2
			});
			expect(
				payments(made).map((event) =>
					event.type === 'payment' ? [event.attempt, event.status] : []
				)
			).to.deep.equal([
				[1, 'failed'],
				[2, 'complete']
			]);
			// What left the channel is what the two tries came to.
			expect(made.channel.info.localAssetBalance).to.equal(25n);
			expect(made.channel.info.remoteAssetBalance).to.equal(
				FUNDED_AMOUNT - 25n
			);
		});

		it('starts only once the failure of the try before is on record from the engine', async () => {
			const made = ready();
			await made.pay();
			// Pending: refused, with nothing sent.
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(made.node.sends).to.have.length(1);
			// Failed on the engine's word: the next try may start.
			made.node.endHtlc(made.channel, 0n, 'failed');
			await settle();
			expect(await made.pay()).to.deep.include({ attempt: 2, htlcId: 1n });
			expect(made.node.sends).to.have.length(2);
			// And a try that completed is the last.
			made.node.endHtlc(made.channel, 1n, 'fulfilled', {
				preimage: made.preimage
			});
			await settle();
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_ALREADY_PAID'
			);
			expect(made.node.sends).to.have.length(2);
		});

		it('reads a row written before the handover was kept as handed over, and its end from the HTLC it names', async () => {
			const made = ready();
			made.backend.set(
				ROWS + 'sent/' + made.key,
				JSON.stringify({
					assetAmount: '25',
					channelId: made.channel.info.channelId.toString('hex'),
					at: '1000'
				})
			);
			// Nothing the engine knows, nothing in the channel: not failed.
			made.clock.now += 100_000n;
			await made.service.resume();
			expect(made.service.payment(made.paymentHash)).to.deep.include({
				status: 'pending',
				attempt: 1,
				engineHasNoRecord: true
			});
			// It names no HTLC, so no HTLC's end is its own.
			deliver(made, 0n, 'failed');
			expect(made.service.payment(made.paymentHash)!.status).to.equal(
				'pending'
			);
			expect(KEY).to.have.length(33);
		});
	});
});
