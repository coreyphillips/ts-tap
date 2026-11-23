import { expect } from 'chai';
import * as entry from '../src/lightning';
import { native } from '../src/lightning-engine';
import {
	fakeChannel,
	FUNDED_AMOUNT,
	FUNDED_ASSET,
	KEY,
	payable,
	quotingPeer,
	routesThrough,
	startedService,
	withAssetEngine,
	type FakeChannel,
	type FakePeer,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ROWS = 'tap/ln/tap/channel/v1/';
const asset = { assetId: FUNDED_ASSET };
const SETTLING = 'ERR_BEIGNET_LN_CHANNEL_SETTLING';
const PEER_OFFLINE = 'ERR_BEIGNET_LN_PEER_OFFLINE';
/**
 * How long a quote or a payment waits for a pending channel to become
 * usable before it refuses.
 */
const SETTLING_MS = 5_000;
const { OFFERED, RECEIVED } = native.channel.HtlcDirection;
const { PENDING, COMMITTED, FULFILLED, FAILED } = native.channel.HtlcState;

/** What one payment can move of the asset, with what pending channels would add. */
type Limit = entry.AssetPaymentLimit & {
	pendingSend?: bigint;
	pendingReceive?: bigint;
};

/** A peer listed without its init, which the engine lists only with it. */
const connecting = (): FakePeer => ({ pubkey: PEER, remoteInit: null });

/**
 * The engine moves a channel to `state`, in its own record and in its asset
 * view. A channel it puts in AWAITING_REESTABLISH is marked with the state
 * the reestablish returns it to, the one it was in; one it takes out of it
 * is not marked.
 */
const turn = (channel: FakeChannel, state: string): void => {
	channel.state.preReestablishState =
		state === 'AWAITING_REESTABLISH' ? channel.state.state : null;
	channel.info.state = state;
	channel.state.state = state;
};

/** The one limit the service gives, that of the funded asset. */
const limitOf = (made: Started): Limit => {
	const limits = made.service.paymentLimits();
	expect(limits, 'one limit, of the funded asset').to.have.length(1);
	expect(limits[0].assetId?.equals(FUNDED_ASSET)).to.equal(true);
	return limits[0] as Limit;
};

/** The keys of the service's rows under `scope`. */
const rows = (made: Started, scope: string): string[] =>
	[...made.backend.rows.keys()].filter((key) => key.startsWith(ROWS + scope));

const pause = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A call followed while it runs: `status` is `waiting` until it ends, then
 * `resolved`, or the code it was refused with.
 */
interface Followed<T> {
	status: string;
	value?: T;
	/** Milliseconds from the call to its end. */
	ms?: number;
	ended: Promise<void>;
}
const follow = <T>(call: () => Promise<T>): Followed<T> => {
	const began = Date.now();
	const followed = { status: 'waiting' } as Followed<T>;
	followed.ended = new Promise<T>((resolve) => resolve(call())).then(
		(value) => {
			Object.assign(followed, {
				status: 'resolved',
				value,
				ms: Date.now() - began
			});
		},
		(error: unknown) => {
			Object.assign(followed, {
				status: String((error as { code?: unknown })?.code ?? error),
				ms: Date.now() - began
			});
		}
	);
	return followed;
};

/** A service whose one channel of the asset, with 50 units on this side, is in `state`. */
const holding = (
	state: string,
	peers?: FakePeer[]
): Started & { channel: FakeChannel } => {
	const made = startedService(peers);
	const channel = fakeChannel(1, PEER, state, 50n);
	made.node.channels.push(channel);
	return Object.assign(made, { channel });
};

/**
 * A channel the engine will make usable without the wallet doing anything:
 * its peer is connected and the channel waits for its reestablish, marked
 * to return to the open state. Its peer away, or its peer's init not
 * arrived, it is not one.
 */
describe('an asset channel that becomes usable on its own', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	describe('what one payment can move', () => {
		it('takes a peer for connected once its init has arrived: before, listed or not, its channels are in no figure, and a quote and a payment over them are refused ERR_BEIGNET_LN_PEER_OFFLINE at once', async () => {
			for (const [listed, peers] of [
				['not listed', []],
				['listed', [connecting()]]
			] as const)
				for (const state of ['AWAITING_REESTABLISH', 'NORMAL']) {
					const which = `${listed}, ${state}`;
					const made = holding(state, [...peers]);
					expect(made.service.paymentLimits(), which).to.deep.equal([]);
					const paying = payable(made, 25n);
					const asked = quotingPeer(made);
					const quoting = follow(() =>
						made.service.quotePayment({ invoice: paying.invoice, asset })
					);
					const payment = follow(() =>
						made.service.payInvoice({
							quoteId: paying.quote(9),
							maxAssetAmount: 25n
						})
					);
					await Promise.all([quoting.ended, payment.ended]);
					expect([quoting.status, payment.status], which).to.deep.equal([
						PEER_OFFLINE,
						PEER_OFFLINE
					]);
					expect(quoting.ms, which).to.be.below(2_000);
					expect(payment.ms, which).to.be.below(2_000);
					expect(asked, which).to.deep.equal([]);
					expect(made.node.sends, which).to.deep.equal([]);
				}
			// The init arrives: the NORMAL channel is usable, and the one that
			// awaits its reestablish is counted as reconnecting.
			const made = startedService([connecting()]);
			made.node.channels = [fakeChannel(1, PEER, 'NORMAL', 50n)];
			made.node.peers[0].remoteInit = {};
			expect(limitOf(made)).to.deep.include({
				maxSend: 50n,
				maxReceive: FUNDED_AMOUNT - 50n,
				pendingSend: 0n,
				pendingReceive: 0n
			});
			made.node.channels = [fakeChannel(1, PEER, 'AWAITING_REESTABLISH', 50n)];
			const limit = limitOf(made);
			expect(limit).to.deep.include({
				maxSend: 0n,
				maxReceive: 0n,
				pendingSend: 50n,
				pendingReceive: FUNDED_AMOUNT - 50n
			});
			// No channel and no peer a payment can use now is named.
			expect(limit.sendChannelId).to.equal(undefined);
			expect(limit.sendPeer).to.equal(undefined);
			expect(limit.receiveChannelId).to.equal(undefined);
		});

		it('counts a channel awaiting its reestablish, its peer connected, in pendingSend and pendingReceive until it is NORMAL', () => {
			const made = holding('AWAITING_REESTABLISH');
			expect(limitOf(made)).to.deep.include({
				maxSend: 0n,
				maxReceive: 0n,
				pendingSend: 50n,
				pendingReceive: FUNDED_AMOUNT - 50n
			});
			turn(made.channel, 'NORMAL');
			const limit = limitOf(made);
			expect(limit).to.deep.include({
				maxSend: 50n,
				maxReceive: FUNDED_AMOUNT - 50n,
				pendingSend: 0n,
				pendingReceive: 0n
			});
			expect(limit.sendChannelId?.equals(made.channel.info.channelId)).to.equal(
				true
			);
		});

		it('keeps a pending channel of the peer out of maxSend and maxReceive beside a usable one, and counts its units in pendingSend', () => {
			const made = startedService();
			const usable = fakeChannel(1, PEER, 'NORMAL', 9n);
			// Fewer units to send and more to receive than the usable one.
			const pending = fakeChannel(2, PEER, 'AWAITING_REESTABLISH', 5n);
			made.node.channels.push(usable, pending);
			const limit = limitOf(made);
			expect(limit).to.deep.include({
				maxSend: 9n,
				maxReceive: FUNDED_AMOUNT - 9n,
				pendingSend: 5n
			});
			expect(limit.sendChannelId?.equals(usable.info.channelId)).to.equal(true);
			expect(limit.receiveChannelId?.equals(usable.info.channelId)).to.equal(
				true
			);
		});

		it('leaves out a channel that closes and a channel whose peer is away', () => {
			const made = startedService();
			const usable = fakeChannel(1, PEER, 'NORMAL', 5n);
			const closing = fakeChannel(2, PEER, 'SHUTTING_DOWN', 30n);
			made.node.channels.push(usable, closing);
			const limit = limitOf(made);
			expect(limit).to.deep.include({
				maxSend: 5n,
				maxReceive: FUNDED_AMOUNT - 5n
			});
			expect(limit.pendingSend ?? 0n).to.equal(0n);
			expect(limit.pendingReceive ?? 0n).to.equal(0n);
			// The peer goes away. The engine keeps its channels, as they were
			// or waiting for the peer to come back.
			made.node.peers = [];
			for (const state of ['NORMAL', 'AWAITING_REESTABLISH']) {
				turn(usable, state);
				expect(made.service.paymentLimits(), state).to.deep.equal([]);
			}
		});

		it('leaves out a channel awaiting its reestablish that the engine returns to a closing state, and refuses a quote over it at once', async () => {
			const made = holding('AWAITING_REESTABLISH');
			// The engine keeps the state it returns the channel to.
			made.channel.state.preReestablishState = 'SHUTTING_DOWN';
			expect(made.service.paymentLimits()).to.deep.equal([]);
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await quoting.ended;
			expect(quoting.status).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(quoting.ms).to.be.below(2_000);
			expect(asked).to.deep.equal([]);
			made.channel.state.preReestablishState = 'NORMAL';
			expect(limitOf(made)).to.deep.include({
				maxSend: 0n,
				pendingSend: 50n
			});
		});

		it('leaves out a channel awaiting its reestablish that the engine did not mark with the state it returns to, and refuses a quote over it at once', async () => {
			for (const marker of [null, undefined]) {
				const which = String(marker);
				const made = holding('AWAITING_REESTABLISH');
				made.channel.state.preReestablishState = marker;
				expect(made.service.paymentLimits(), which).to.deep.equal([]);
				const { invoice } = payable(made, 25n);
				const asked = quotingPeer(made);
				const quoting = follow(() =>
					made.service.quotePayment({ invoice, asset })
				);
				await quoting.ended;
				expect(quoting.status, which).to.equal(
					'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND'
				);
				expect(quoting.ms, which).to.be.below(2_000);
				expect(asked, which).to.deep.equal([]);
			}
		});
	});

	describe('a payment whose channel is pending', function () {
		this.timeout(25_000);

		it('waits for a channel awaiting its reestablish, its peer connected, and is quoted and paid once the channel is NORMAL', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await pause(300);
			expect(quoting.status, 'the quote waits for the channel').to.equal(
				'waiting'
			);
			expect(asked, 'no quote is asked of the peer meanwhile').to.deep.equal(
				[]
			);
			turn(made.channel, 'NORMAL');
			await quoting.ended;
			expect(quoting.status).to.equal('resolved');
			// It goes on once the channel is usable, not at the end of the wait.
			expect(quoting.ms).to.be.below(SETTLING_MS - 1_000);
			const quote = quoting.value!;
			expect(quote.assetAmount).to.equal(25n);
			expect(asked).to.have.length(1);
			expect(
				await made.service.payInvoice({
					quoteId: quote.quoteId,
					maxAssetAmount: quote.assetAmount
				})
			).to.deep.include({ status: 'pending', assetAmount: 25n });
			expect(made.node.sends).to.have.length(1);
		});

		it('waits for the channel a quote names while it awaits its reestablish, its peer connected, and is quoted over it once it is NORMAL', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({
					invoice,
					asset,
					channelId: made.channel.info.channelId
				})
			);
			await pause(250);
			expect(quoting.status, 'the quote waits for the reestablish').to.equal(
				'waiting'
			);
			expect(asked).to.deep.equal([]);
			turn(made.channel, 'NORMAL');
			await quoting.ended;
			expect(quoting.status).to.equal('resolved');
			expect(quoting.ms).to.be.below(SETTLING_MS - 1_000);
			expect(
				quoting.value!.channelId.equals(made.channel.info.channelId)
			).to.equal(true);
			expect(quoting.value!.assetAmount).to.equal(25n);
		});

		it('refuses a quote with ERR_BEIGNET_LN_CHANNEL_SETTLING when the channel still awaits its reestablish after the wait, its peer connected, with no quote asked and nothing kept', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await quoting.ended;
			expect(quoting.status).to.equal(SETTLING);
			expect(quoting.ms).to.be.within(SETTLING_MS - 500, SETTLING_MS + 3_000);
			expect(asked).to.deep.equal([]);
			expect(rows(made, 'pay-quote/')).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);
			// The same request is priced once the channel is usable.
			turn(made.channel, 'NORMAL');
			expect(
				(await made.service.quotePayment({ invoice, asset })).assetAmount
			).to.equal(25n);
		});

		it('waits to pay a quote whose channel awaits its reestablish, its peer connected, and pays once the channel is NORMAL', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const paying = payable(made, 25n);
			const quoteId = paying.quote(9);
			const payment = follow(() =>
				made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
			);
			await pause(250);
			expect(payment.status, 'the payment waits for the reestablish').to.equal(
				'waiting'
			);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(paying.paymentHash)).to.equal(undefined);
			turn(made.channel, 'NORMAL');
			await payment.ended;
			expect(payment.status).to.equal('resolved');
			expect(payment.ms).to.be.below(SETTLING_MS - 1_000);
			expect(payment.value).to.deep.include({
				status: 'pending',
				assetAmount: 25n
			});
			expect(made.node.sends).to.have.length(1);
		});

		it('refuses a payment with ERR_BEIGNET_LN_CHANNEL_SETTLING when its channel still awaits its reestablish after the wait, with nothing recorded, sent or set aside, and the same quote pays once the channel is NORMAL', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const paying = payable(made, 25n);
			const quoteId = paying.quote(9);
			const payment = follow(() =>
				made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
			);
			await payment.ended;
			expect(payment.status).to.equal(SETTLING);
			expect(payment.ms).to.be.within(SETTLING_MS - 500, SETTLING_MS + 3_000);
			expect(made.node.sends).to.deep.equal([]);
			expect(made.service.payment(paying.paymentHash)).to.equal(undefined);
			expect(rows(made, 'sent/')).to.deep.equal([]);
			expect(made.service.channels()[0]).to.deep.include({ reserved: 0n });
			turn(made.channel, 'NORMAL');
			expect(
				await made.service.payInvoice({ quoteId, maxAssetAmount: 25n })
			).to.deep.include({ status: 'pending', assetAmount: 25n });
			expect(made.node.sends).to.have.length(1);
		});

		it('refuses a payment wrong in itself at once, before any wait for its channel: a maxAssetAmount that is not a positive bigint, one below the units of the quote, a quote in parts with under 20 seconds left', async () => {
			const cases = [
				{
					which: 'maxAssetAmount 0n',
					code: 'ERR_BEIGNET_LN_INVALID',
					maxAssetAmount: 0n
				},
				{
					which: 'maxAssetAmount below the quote',
					code: 'ERR_BEIGNET_LN_PRICE_BOUND',
					maxAssetAmount: 24n
				},
				{
					which: 'a quote in parts with 10 seconds left',
					code: 'ERR_BEIGNET_LN_QUOTE_EXPIRED',
					maxAssetAmount: 25n,
					parts: true
				}
			].map((wrong) => {
				const made = holding('AWAITING_REESTABLISH');
				const paying = payable(made, 25n);
				const quoteId = paying.quote(9);
				if (wrong.parts) {
					const key = ROWS + 'pay-quote/' + quoteId.toString('hex');
					const row = JSON.parse(made.backend.rows.get(key)!) as Record<
						string,
						unknown
					>;
					const channelId = made.channel.info.channelId.toString('hex');
					made.backend.set(
						key,
						JSON.stringify({
							...row,
							expiresAt: (made.clock.now + 10n).toString(),
							parts: [
								{ channelId, valueMsat: '12000' },
								{ channelId, valueMsat: '13000' }
							]
						})
					);
				}
				const payment = follow(() =>
					made.service.payInvoice({
						quoteId,
						maxAssetAmount: wrong.maxAssetAmount
					})
				);
				return { ...wrong, made, paying, payment };
			});
			await Promise.all(cases.map(({ payment }) => payment.ended));
			for (const { which, code, made, paying, payment } of cases) {
				expect(payment.status, which).to.equal(code);
				expect(payment.ms, which).to.be.below(2_000);
				expect(made.node.sends, which).to.deep.equal([]);
				expect(made.service.payment(paying.paymentHash), which).to.equal(
					undefined
				);
			}
		});

		it('pays a quote with no channel to wait for under a maxAssetAmount below the units of the quote, holding to it the units its route takes when it is paid', async () => {
			const made = holding('NORMAL');
			// A payee behind the peer, which asks a fee of 1,000 msat.
			routesThrough(made, { feeBaseMsat: 1_000n });
			const invoice = native.invoice.encode({
				network: native.invoice.Network.REGTEST,
				amountMsat: 25_000n,
				timestamp: Number(made.clock.now),
				paymentHash: Buffer.alloc(32, 0x42),
				paymentSecret: Buffer.alloc(32, 7),
				description: 'a test',
				expiry: 3600,
				minFinalCltvExpiry: 18,
				privateKey: Buffer.alloc(32, 2)
			});
			quotingPeer(made);
			const quote = await made.service.quotePayment({ invoice, asset });
			expect(quote.assetAmount, 'the units of the quote, its fee in').to.equal(
				26n
			);
			// The peer asks no fee now: the payment takes 25 units.
			routesThrough(made, { feeBaseMsat: 0n });
			expect(
				await made.service.payInvoice({
					quoteId: quote.quoteId,
					maxAssetAmount: 25n
				})
			).to.deep.include({ status: 'pending', assetAmount: 25n });
			expect(made.node.sends).to.have.length(1);
		});

		it('refuses with ERR_BEIGNET_LN_ALREADY_PAID a quote whose invoice was paid while it waited, with no quote asked and nothing kept', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const { invoice, paymentHash } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await pause(250);
			expect(quoting.status).to.equal('waiting');
			// The node pays the invoice meanwhile.
			made.node.payments.set(paymentHash.toString('hex'), {
				paymentHash,
				direction: native.node.PaymentDirection.OUTGOING,
				status: native.node.PaymentStatus.PENDING
			});
			turn(made.channel, 'NORMAL');
			await quoting.ended;
			expect(quoting.status).to.equal('ERR_BEIGNET_LN_ALREADY_PAID');
			expect(quoting.ms).to.be.below(SETTLING_MS - 1_000);
			expect(asked).to.deep.equal([]);
			expect(rows(made, 'pay-quote/')).to.deep.equal([]);
		});

		it('does not wait for a reconnecting channel that holds no units to send: pendingSend is 0n, and a quote is refused ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND at once', async () => {
			const made = startedService();
			// Every unit on the peer's side.
			made.node.channels.push(fakeChannel(1, PEER, 'AWAITING_REESTABLISH', 0n));
			expect(limitOf(made)).to.deep.include({ maxSend: 0n, pendingSend: 0n });
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await quoting.ended;
			expect(quoting.status).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(quoting.ms).to.be.below(2_000);
			expect(asked).to.deep.equal([]);
		});

		it('ends the wait 5 seconds after it began when the wall clock is set back during it', async () => {
			const made = holding('AWAITING_REESTABLISH');
			const { invoice } = payable(made, 25n);
			quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await pause(300);
			const wallClock = Date.now;
			// The wall clock is set back a minute.
			Date.now = (): number => wallClock() - 60_000;
			try {
				await pause(SETTLING_MS + 2_000 - 300);
				expect(quoting.status, '7 seconds after the call').to.equal(SETTLING);
			} finally {
				Date.now = wallClock;
				// Ends a wait still running.
				turn(made.channel, 'NORMAL');
				await quoting.ended;
			}
		});

		it("refuses a quote and a payment at once while the channel's peer is away", async () => {
			const made = holding('AWAITING_REESTABLISH');
			const paying = payable(made, 25n);
			const asked = quotingPeer(made);
			made.node.peers = [];
			const quoting = follow(() =>
				made.service.quotePayment({ invoice: paying.invoice, asset })
			);
			const payment = follow(() =>
				made.service.payInvoice({
					quoteId: paying.quote(9),
					maxAssetAmount: 25n
				})
			);
			await Promise.all([quoting.ended, payment.ended]);
			expect([quoting.status, payment.status]).to.deep.equal([
				PEER_OFFLINE,
				PEER_OFFLINE
			]);
			expect(quoting.ms).to.be.below(2_000);
			expect(payment.ms).to.be.below(2_000);
			expect(asked).to.deep.equal([]);
			expect(made.node.sends).to.deep.equal([]);
		});

		it('refuses at once when no channel of the asset is pending: over a usable channel short of the units, and for an asset no channel carries while a channel of another asset is pending', async () => {
			const made = holding('NORMAL');
			made.channel.info.localAssetBalance = 10n;
			made.channel.info.remoteAssetBalance = FUNDED_AMOUNT - 10n;
			const { invoice } = payable(made, 25n);
			quotingPeer(made);
			const short = follow(() => made.service.quotePayment({ invoice, asset }));
			await short.ended;
			expect(short.status).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(short.ms).to.be.below(2_000);
			turn(made.channel, 'AWAITING_REESTABLISH');
			const other = follow(() =>
				made.service.quotePayment({
					invoice,
					asset: { assetId: Buffer.alloc(32, 0xee) }
				})
			);
			await other.ended;
			expect(other.status).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND');
			expect(other.ms).to.be.below(2_000);
		});

		it('is refused with a code of its own, one of those a payment is refused with', () => {
			expect(Object.values(entry.BeignetLightningErrorCode)).to.include(
				SETTLING
			);
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(SETTLING);
		});

		it('waits beside a usable channel that can send nothing, and is quoted over the pending one once it is NORMAL', async () => {
			const made = startedService();
			const empty = fakeChannel(1, PEER, 'NORMAL', 0n);
			const pending = fakeChannel(2, PEER, 'AWAITING_REESTABLISH', 50n);
			made.node.channels.push(empty, pending);
			const { invoice } = payable(made, 25n);
			const asked = quotingPeer(made);
			const quoting = follow(() =>
				made.service.quotePayment({ invoice, asset })
			);
			await pause(250);
			expect(quoting.status).to.equal('waiting');
			expect(asked).to.deep.equal([]);
			turn(pending, 'NORMAL');
			await quoting.ended;
			expect(quoting.status).to.equal('resolved');
			expect(quoting.ms).to.be.below(SETTLING_MS - 1_000);
			expect(quoting.value!.channelId.equals(pending.info.channelId)).to.equal(
				true
			);
			expect(quoting.value!.assetAmount).to.equal(25n);
		});
	});

	describe('the HTLC slots of a channel', () => {
		/** Puts in the channel the HTLCs this side offered, one in each state given. */
		const offered = (channel: FakeChannel, states: string[]): void => {
			const htlcs = channel.state.htlcs as Map<string, unknown>;
			for (const key of [...htlcs.keys()])
				if (key.startsWith('offered-')) htlcs.delete(key);
			states.forEach((state, index) => {
				const id = BigInt(index);
				htlcs.set(`offered-${id}`, {
					id,
					direction: OFFERED,
					state,
					amountMsat: 354_000n,
					paymentHash: Buffer.alloc(32, 0xc0 + index),
					cltvExpiry: 500,
					onionRoutingPacket: Buffer.alloc(0),
					// A removal waits for the peer's revoke_and_ack.
					...(state === FULFILLED || state === FAILED
						? { removalRemoteCommitted: false }
						: {})
				});
			});
		};
		const times = (count: number, state: string): string[] =>
			Array<string>(count).fill(state);

		it('leaves out offered HTLCs settled or failed that wait for the final revoke: with eight of them the units still count as sendable', () => {
			const made = holding('NORMAL');
			offered(made.channel, times(8, FULFILLED));
			expect(limitOf(made), 'eight settled').to.deep.include({ maxSend: 50n });
			offered(made.channel, times(8, FAILED));
			expect(limitOf(made), 'eight failed').to.deep.include({ maxSend: 50n });
			offered(made.channel, [...times(7, COMMITTED), FULFILLED]);
			expect(limitOf(made), 'seven committed, one settled').to.deep.include({
				maxSend: 50n
			});
		});

		it('counts offered HTLCs pending or committed: with eight of them nothing is sendable', () => {
			const made = holding('NORMAL');
			offered(made.channel, times(8, COMMITTED));
			expect(limitOf(made), 'eight committed').to.deep.include({
				maxSend: 0n
			});
			offered(made.channel, [...times(4, PENDING), ...times(4, COMMITTED)]);
			expect(limitOf(made), 'four pending, four committed').to.deep.include({
				maxSend: 0n
			});
		});

		it('keeps what the channel can receive and send while a settled HTLC waits for the final revoke', () => {
			const made = holding('NORMAL');
			offered(made.channel, [FULFILLED]);
			// A payment this wallet received, settled, the peer's revoke not in.
			(made.channel.state.htlcs as Map<string, unknown>).set('received-0', {
				id: 0n,
				direction: RECEIVED,
				state: FULFILLED,
				amountMsat: 354_000n,
				paymentHash: Buffer.alloc(32, 0xd0),
				cltvExpiry: 500,
				onionRoutingPacket: Buffer.alloc(0),
				removalRemoteCommitted: false
			});
			const limit = limitOf(made);
			expect(limit).to.deep.include({
				maxSend: 50n,
				maxReceive: FUNDED_AMOUNT - 50n
			});
			expect(limit.pendingSend ?? 0n).to.equal(0n);
			expect(limit.pendingReceive ?? 0n).to.equal(0n);
		});
	});
});
