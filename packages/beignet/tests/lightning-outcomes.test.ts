import { expect } from 'chai';
import { lightning } from 'ts-tap';
import * as entry from '../src/lightning';
import { native } from '../src/lightning-engine';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import {
	FUNDED_ASSET,
	payable,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type Payable,
	type Started
} from './lightning-fakes';

const ROWS = 'tap/ln/tap/channel/v1/';
const E = entry.BeignetLightningErrorCode;
/** Lets what was put off until after an engine hook run. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};

/**
 * The ends of asset HTLCs as the engine hands them to the host object: the
 * service, the payments and the quote book are the library's own, and the
 * engine is the fake node.
 */
describe('the end of an asset HTLC, as the engine reports it', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const { OUTGOING } = native.node.PaymentDirection;
	const { FAILED, PENDING } = native.node.PaymentStatus;
	const { OFFERED } = native.channel.HtlcDirection;
	type Made = Started &
		Payable & {
			key: string;
			row(): Record<string, unknown>;
			reservations(): lightning.QuoteReservation[];
		};
	const ready = (units = 25n): Made => {
		const started = startedService();
		const paying = payable(started, units);
		const key = paying.paymentHash.toString('hex');
		return Object.assign(started, paying, {
			key,
			row: () => JSON.parse(started.backend.rows.get(ROWS + 'sent/' + key)!),
			reservations: () =>
				new lightning.QuoteBook(started.store, {
					now: (): bigint => started.clock.now
				})
					.list()
					.flatMap((quote) => quote.reservations)
		});
	};
	/** Delivers an outcome to the provider's hook, as the engine does. */
	const deliver = (
		made: Made,
		htlcId: bigint,
		outcome: string,
		more: { units?: bigint; customRecords?: Map<bigint, Buffer> } = {}
	): void =>
		(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
			.onHtlcResolved!({
			htlcId,
			direction: OFFERED,
			paymentHash: made.paymentHash,
			auxiliaryAmount: more.units ?? 25n,
			...(more.customRecords ? { customRecords: more.customRecords } : {}),
			outcome: outcome as never,
			state: made.channel.state as never,
			peerPubkey: made.channel.info.peerPubkey,
			channelId: made.channel.info.channelId
		});
	/**
	 * The engine records the payment and the process stops before its HTLC
	 * enters the channel. What is left is what was written by then: the
	 * wallet's record of the try and what the try reserved.
	 */
	const stopsBetween = async (made: Made): Promise<void> => {
		const send = made.node.sendPaymentToRoute;
		let left: Map<string, string> | undefined;
		made.node.sendPaymentToRoute = (): never => {
			left = new Map(made.backend.rows);
			made.node.payments.set(made.key, {
				paymentHash: made.paymentHash,
				direction: OUTGOING,
				status: PENDING
			});
			throw new Error('the process stopped');
		};
		await made.pay();
		made.node.sendPaymentToRoute = send;
		made.backend.rows.clear();
		for (const [key, value] of left!) made.backend.rows.set(key, value);
	};
	/** The node is restored: it ends the payment that never left and tells the host. */
	const restored = (made: Made, htlcId = 0n): void => {
		Object.assign(made.node.payments.get(made.key) as object, {
			status: FAILED,
			failureReason:
				'The asset payment was recorded and never sent: its HTLC did not enter the channel'
		});
		deliver(made, htlcId, 'never-sent', { units: 0n });
	};

	describe('a try that was recorded and never sent', () => {
		it('ends failed, frees what it reserved, and lets the invoice be paid again', async () => {
			const made = ready();
			await stopsBetween(made);
			expect(made.row()).to.include({
				status: 'pending',
				handedOver: true,
				htlcId: '0',
				attempt: 1
			});
			expect(made.reservations().map((held) => held.state)).to.deep.equal([
				'reserved'
			]);
			// Until the engine says how the try ended, the invoice is not
			// handed to it again.
			expect(await rejection(made.pay())).to.equal(E.AlreadyPaid);

			restored(made);
			expect(made.row()).to.include({
				status: 'failed',
				neverSent: true,
				failure:
					'the payment was recorded and never sent: nothing left the wallet'
			});
			expect(made.row()).to.not.have.property('feeMsat');
			expect(made.reservations()).to.deep.equal([]);
			expect(made.service.payment(made.paymentHash)).to.include({
				status: 'failed',
				neverSent: true,
				attempt: 1
			});
			await settle();
			expect(
				made.events.filter((event) => event.type === 'payment')
			).to.have.length(1);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);

			// The channel gives the same HTLC id to the next try.
			const again = (await made.pay()) as entry.AssetPaymentView;
			expect(again).to.include({ status: 'pending', attempt: 2, htlcId: 0n });
			expect(made.node.sends).to.have.length(1);
		});

		it('is taken again without ending the try that went out under the same id afterwards', async () => {
			const made = ready();
			await stopsBetween(made);
			restored(made);
			await made.pay();
			expect(made.row()).to.include({ status: 'pending', attempt: 2 });
			// The notice is delivered at least once: here a second time, when
			// an HTLC of the same payment hash is in the channel under the id.
			deliver(made, 0n, 'never-sent', { units: 0n });
			expect(made.row()).to.include({ status: 'pending', attempt: 2 });
			expect(made.row()).to.not.have.property('neverSent');
			expect(made.reservations().map((held) => held.state)).to.deep.equal([
				'reserved'
			]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			// And the try ends as its own HTLC does.
			made.node.endHtlc(made.channel, 0n, 'fulfilled', {
				preimage: made.preimage
			});
			expect(made.row()).to.include({ status: 'complete', attempt: 2 });
		});

		it('ends a later try that was written down under the same id and never reached the channel either: the notice is as true of it', async () => {
			const made = ready();
			await stopsBetween(made);
			restored(made);
			// The next try is written down under the id the first one had, and
			// the process stops again before its HTLC enters the channel.
			await stopsBetween(made);
			expect(made.row()).to.include({
				status: 'pending',
				htlcId: '0',
				attempt: 2
			});
			expect(made.channel.state.htlcs).to.have.property('size', 0);
			restored(made);
			expect(made.row()).to.include({
				status: 'failed',
				neverSent: true,
				attempt: 2
			});
			expect(made.reservations()).to.deep.equal([]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
		});

		it('ends nothing of a try prepared for another id, or of a payment that has ended', async () => {
			const made = ready();
			await made.pay();
			deliver(made, 7n, 'never-sent', { units: 0n });
			expect(made.row()).to.include({ status: 'pending' });
			made.node.endHtlc(made.channel, 0n, 'fulfilled', {
				preimage: made.preimage
			});
			deliver(made, 0n, 'never-sent', { units: 0n });
			expect(made.row()).to.include({ status: 'complete' });
			expect(made.row()).to.not.have.property('neverSent');
		});
	});

	describe('an outcome that cannot be applied', () => {
		it('ends nothing when its name is one this wallet does not know, and is written down as unmatched', async () => {
			const made = ready();
			await made.pay();
			expect(() => deliver(made, 0n, 'abandoned')).to.not.throw();
			expect(made.row()).to.include({ status: 'pending' });
			expect(made.reservations().map((held) => held.state)).to.deep.equal([
				'reserved'
			]);
			const [unmatched] = made.service.unmatchedOutcomes();
			expect(unmatched).to.include({
				direction: 'sent',
				htlcId: '0',
				paymentHash: made.key,
				outcome: 'abandoned',
				assetAmount: '25'
			});
			expect(unmatched.reason).to.contain('not one this wallet knows');
			// A second delivery writes it once.
			deliver(made, 0n, 'abandoned');
			expect(made.service.unmatchedOutcomes()).to.have.length(1);
			// The end the engine does report still ends the try.
			made.node.endHtlc(made.channel, 0n, 'failed');
			expect(made.row()).to.include({ status: 'failed' });
		});

		it('is taken, not thrown on, when it conflicts with what was reserved or carries records that cannot be read', async () => {
			const made = ready();
			await made.pay();
			// The quote of the first payment, with another amount than was reserved.
			const conflicting = lightning.htlcToCustomRecords({
				balances: [{ assetId: FUNDED_ASSET, amount: 24n }],
				rfqId: Buffer.alloc(32, 1)
			});
			expect(() =>
				deliver(made, 0n, 'failed', { customRecords: conflicting })
			).to.not.throw();
			expect(made.service.unmatchedOutcomes()[0].reason).to.contain(
				'conflicts with its quote reservation'
			);
			// The try is the one of this channel and id, and it has ended.
			expect(made.row()).to.include({ status: 'failed' });

			const other = ready();
			await other.pay();
			expect(() =>
				deliver(other, 0n, 'fulfilled', {
					customRecords: new Map([[65536n, Buffer.from('ff', 'hex')]])
				})
			).to.not.throw();
			expect(other.service.unmatchedOutcomes()).to.have.length(1);
			expect(other.row()).to.include({ status: 'complete' });
		});

		it('is thrown on while the store cannot be asked, so that the engine delivers it again', async () => {
			const made = ready();
			await made.pay();
			made.backend.broken = 'transaction';
			expect(() => deliver(made, 0n, 'fulfilled')).to.throw('storage refused');
			expect(() => deliver(made, 0n, 'abandoned')).to.throw('storage refused');
			made.backend.broken = undefined;
			expect(made.row()).to.include({ status: 'pending' });
			deliver(made, 0n, 'fulfilled');
			expect(made.row()).to.include({ status: 'complete' });
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
		});

		it('keeps the latest of them, and no more than it says', async () => {
			const made = ready();
			await made.pay();
			const limit = 256;
			for (let id = 1; id <= limit + 3; id++) {
				made.clock.now += 1n;
				deliver(made, BigInt(id), 'abandoned');
			}
			const kept = made.service.unmatchedOutcomes();
			expect(kept).to.have.length(limit);
			expect(kept[0].htlcId).to.equal('4');
			expect(kept[limit - 1].htlcId).to.equal(String(limit + 3));
		});
	});

	describe('a payment the engine refuses before anything is recorded or sent', () => {
		const refusing = (made: Made, code: string): void => {
			made.node.sendPaymentToRoute = (): never => {
				throw Object.assign(new Error(`refused (${code})`), { code });
			};
		};

		it('says a payment the engine does not send as an asset payment, and one over a channel whose outcomes were not taken', async () => {
			for (const [engineCode, code] of [
				['ASSET_PAYMENT_UNSUPPORTED', E.PaymentUnsupported],
				['ASSET_OUTCOMES_UNDELIVERED', E.OutcomesUndelivered]
			] as const) {
				const made = ready();
				refusing(made, engineCode);
				expect(await rejection(made.pay())).to.equal(code);
				expect(entry.ASSET_PAYMENT_REFUSALS).to.include(code);
				// Nothing is on record and nothing stays reserved.
				expect(made.backend.rows.has(ROWS + 'sent/' + made.key)).to.equal(
					false
				);
				expect(made.reservations()).to.deep.equal([]);
				expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			}
		});

		it('says a node that has as many asset HTLCs of its own open on the channel as it offers at once, with the limit it states, and pays with the same quote once one has ended', async () => {
			const made = ready();
			const send = made.node.sendPaymentToRoute;
			const channel = made.channel.info.channelId.toString('hex');
			// The engine's refusal, in its own words.
			made.node.sendPaymentToRoute = (): never => {
				throw Object.assign(
					new Error(
						`This node has 8 asset HTLCs of its own open on the channel and offers no more than 8 at once: the payment can be sent once one of them has ended (channel ${channel})`
					),
					{ code: 'ASSET_HTLC_LIMIT_REACHED', channelId: channel }
				);
			};
			const refused = await made.pay().then(
				() => undefined,
				(error: { code?: string; details?: Record<string, unknown> }) => error
			);
			expect(refused?.code).to.equal(E.HtlcLimit);
			expect(refused?.code).to.equal('ERR_BEIGNET_LN_HTLC_LIMIT');
			expect(refused?.details).to.deep.equal({ maxHtlcs: 8, pendingHtlcs: 8 });
			// One the host can tell from a payment that left: nothing did.
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(E.HtlcLimit);
			expect(made.backend.rows.has(ROWS + 'sent/' + made.key)).to.equal(false);
			expect(made.reservations()).to.deep.equal([]);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			// A refusal that does not state the numbers stands without them.
			refusing(made, 'ASSET_HTLC_LIMIT_REACHED');
			const bare = await made.pay().then(
				() => undefined,
				(error: { code?: string; details?: Record<string, unknown> }) => error
			);
			expect(bare?.code).to.equal(E.HtlcLimit);
			expect(bare?.details).to.deep.equal({});
			// One of them ended: the same quote pays.
			made.node.sendPaymentToRoute = send;
			await made.pay();
			expect(made.node.sends).to.have.length(1);
			expect(made.row()).to.include({ status: 'pending' });
		});

		it('lists among the refusals of the entry the peer that is away when the payment is asked for, which a host maps as nothing having left', async () => {
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include.members([
				'ERR_BEIGNET_LN_PEER_OFFLINE',
				'ERR_BEIGNET_LN_HTLC_LIMIT'
			]);
			expect(new Set(entry.ASSET_PAYMENT_REFUSALS).size).to.equal(
				entry.ASSET_PAYMENT_REFUSALS.length
			);
			for (const code of entry.ASSET_PAYMENT_REFUSALS)
				expect(Object.values(E)).to.include(code);
			// Quoted while the peer was there, paid once it had gone: refused
			// with that code, and nothing on record.
			const made = ready();
			made.node.peers.splice(0);
			const refused = await rejection(made.pay());
			expect(refused).to.equal(E.PeerOffline);
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(refused);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.backend.rows.has(ROWS + 'sent/' + made.key)).to.equal(false);
		});

		it('gives the count of outcomes not taken with the refusal and in the channel list', async () => {
			const made = ready();
			expect(made.service.channels()[0]).to.not.have.property(
				'undeliveredOutcomes'
			);
			(
				made.channel.info as { undeliveredOutcomes?: number }
			).undeliveredOutcomes = 1001;
			expect(made.service.channels()[0]).to.include({
				undeliveredOutcomes: 1001
			});
			refusing(made, 'ASSET_OUTCOMES_UNDELIVERED');
			const refused = await made.pay().then(
				() => undefined,
				(error: { code?: string; details?: Record<string, unknown> }) => error
			);
			expect(refused?.code).to.equal(E.OutcomesUndelivered);
			expect(refused?.details).to.deep.equal({ undeliveredOutcomes: 1001 });
			// None is not a number to warn about.
			(
				made.channel.info as { undeliveredOutcomes?: number }
			).undeliveredOutcomes = 0;
			expect(made.service.channels()[0]).to.not.have.property(
				'undeliveredOutcomes'
			);
		});
	});
});
