import { expect } from 'chai';
import { lightning, proof } from 'ts-tap';
import type { AssetLightningEvent } from '../src/lightning';
import { native } from '../src/lightning-engine';
import {
	fakeChannel,
	innards,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const ID = Buffer.alloc(32, 0x42);
const ASSET = Buffer.alloc(32, 0x11);
const HASH = Buffer.alloc(32, 4);
/** Any transaction: what matters is that the wallet flow holds a signed one. */
const SIGNED: proof.MsgTx = {
	version: 2,
	txIn: [
		{
			prevOut: { hash: Buffer.alloc(32, 9), index: 1 },
			signatureScript: Buffer.alloc(0),
			witness: [Buffer.alloc(64, 1)],
			sequence: 0
		}
	],
	txOut: [
		{ value: 100_000n, pkScript: Buffer.from('5120' + '07'.repeat(32), 'hex') }
	],
	lockTime: 0
};
const coded = (code: string, message: string): Error =>
	Object.assign(new Error(message), { code });
const rejected = (message: string): Error =>
	coded(lightning.FundingErrorCode.Rejected, message);
const expired = (): Error =>
	coded(lightning.FundingErrorCode.Expired, 'funding session expired');

interface Wait {
	targets: readonly string[];
	resolve: () => void;
	reject: (error: Error) => void;
}
/**
 * The funding controller and wallet of a service, stood in for: each keeps
 * one flow, moved by the test as a peer and a chain would move it.
 */
interface Rig extends Started {
	flow?: Record<string, unknown> & { phase: string; error?: string };
	held?: Record<string, unknown> & {
		stage: string;
		signedAnchor?: proof.MsgTx;
	};
	waits: Wait[];
	cancels: number;
	funds: number;
	opened: unknown[][];
	channel?: FakeChannel;
	/** Held while the wallet signs, as its flow lock holds a cancel back. */
	signing?: Promise<void>;
	request: {
		pendingChannelId: Buffer;
		peer: Buffer;
		assets: { assetId: Buffer; amount: bigint }[];
		fundingSatoshis: bigint;
		feeRate: number;
	};
	channelEvents(): AssetLightningEvent[];
}

const rig = (): Rig => {
	const started = startedService([
		{ pubkey: PEER, remoteInit: {}, records: lightning.nativeAssetFeatures() }
	]);
	const { funding, fundingWallet } = innards(started.service);
	const made: Rig = {
		...started,
		waits: [],
		cancels: 0,
		funds: 0,
		opened: [],
		request: {
			pendingChannelId: ID,
			peer: KEY,
			assets: [{ assetId: ASSET, amount: 5n }],
			fundingSatoshis: 100_000n,
			feeRate: 2
		},
		channelEvents: () =>
			started.events.filter((event) => event.type === 'channel')
	};
	const over = (phase: string, reason: string): void => {
		made.flow!.phase = phase;
		made.flow!.error = reason;
		// The controller fails every wait on a flow that ends.
		for (const wait of made.waits.splice(0)) wait.reject(rejected(reason));
	};
	funding.list = (): unknown[] => (made.flow ? [made.flow] : []);
	funding.get = (): unknown => made.flow;
	funding.waitForPhase = (
		_id: Buffer,
		targets: readonly string[]
	): Promise<void> =>
		new Promise<void>((resolve, reject) =>
			made.waits.push({ targets, resolve, reject })
		);
	funding.reject = async (_id: Buffer, reason: string): Promise<void> =>
		over('rejected', reason);
	funding.failNegotiation = async (
		_id: Buffer,
		reason: string
	): Promise<void> => over('failed', reason);
	funding.resume = async (): Promise<void> => undefined;
	fundingWallet.list = (): unknown[] => (made.held ? [made.held] : []);
	fundingWallet.prepare = async (request: {
		terms: Record<string, unknown>;
	}): Promise<unknown> => {
		made.held = { ...request, stage: 'proposed', inputs: [], packets: [] };
		made.flow = {
			terms: request.terms,
			initiator: true,
			phase: 'awaiting-ack',
			fundingRoot: Buffer.alloc(32, 5),
			fundingOutputs: []
		};
		return made.held;
	};
	fundingWallet.cancel = async (): Promise<unknown> => {
		made.cancels++;
		await made.signing;
		if (made.held!.signedAnchor)
			throw new Error(
				'signed funding inputs must remain reserved until chain resolution'
			);
		made.held!.stage = 'cancelled';
		return made.held;
	};
	fundingWallet.fund = async (): Promise<unknown> => {
		made.funds++;
		await made.signing;
		made.held!.signedAnchor = SIGNED;
		made.held!.stage = 'offered';
		return made.held;
	};
	started.node.openAuxiliaryChannel = (...args: unknown[]): void => {
		made.opened.push(args);
		const channel = fakeChannel(1, PEER, 'SENT_OPEN');
		channel.info.temporaryChannelId = ID;
		Object.assign(channel.state, {
			temporaryChannelId: ID,
			fundingTxid: undefined
		});
		made.channel = channel;
		started.node.channels.push(channel);
	};
	started.node.fundAuxiliaryChannel = (): Buffer => {
		Object.assign(made.channel!.state, { fundingTxid: Buffer.alloc(32, 7) });
		return made.channel!.info.channelId;
	};
	return made;
};
/** Lets the open run up to its next wait. */
const settle = async (): Promise<void> => {
	for (let i = 0; i < 5; i++) await tick();
};
/** The peer answers: the wait at the front resolves in the phase given. */
const advance = async (made: Rig, phase: string): Promise<void> => {
	made.flow!.phase = phase;
	made.waits.shift()!.resolve();
	await settle();
};

describe('an open of the Lightning entry, while it runs and after', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	describe('a cancel landing during the open', () => {
		it('stops an open the peer has not answered, before the channel is asked for', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			expect(made.waits).to.have.length(1);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			await settle();
			expect(made.cancels).to.equal(1);
			expect(made.opened).to.deep.equal([]);
			expect(made.funds).to.equal(0);
			expect(made.flow!.phase).to.equal('rejected');
			// Said once, by the cancel.
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({ phase: 'cancelled' });
			// The ID is spent.
			expect(await rejection(made.service.openChannel(made.request))).to.equal(
				'ERR_BEIGNET_LN_CANCELLED'
			);
			expect(made.funds).to.equal(0);
		});

		it('stops an open the engine has sent, before anything is signed', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			expect(made.opened).to.have.length(1);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(made.flow!.phase).to.equal('failed');
			expect(made.funds).to.equal(0);
			expect(made.held!.stage).to.equal('cancelled');
			// It is listed as given up, not as an open under way.
			const [view] = made.service.channels();
			expect(view).to.deep.include({ signed: false, reserved: 0n });
			expect(view.fundingReservation).to.equal(undefined);
		});

		it('stops an open at the step before signing when the cancel lands on a negotiated channel', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			await advance(made, 'accepted');
			made.flow!.phase = 'negotiated';
			// The controller has nothing to refuse here: the open itself looks.
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			made.waits.shift()!.resolve();
			expect(await opening).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(made.funds).to.equal(0);
			expect(made.service.channels()[0].phase).to.equal('cancelled');
			// A later look does not sign it either.
			await made.service.resume();
			await settle();
			expect(made.funds).to.equal(0);
		});

		it('lets an open that ended be dropped from the list by its pending ID, and not one under way', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			expect(made.service.channels()).to.have.length(1);
			expect(made.service.forgetChannel(ID)).to.equal(false);
			expect(await made.service.cancelChannel(ID)).to.equal(true);
			await opening;
			// Listed under the end its flow record has, with why.
			const [ended, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(ended).to.deep.include({ phase: 'rejected', error: 'cancelled' });
			expect(made.service.forgetChannel(Buffer.alloc(32, 1))).to.equal(false);
			expect(made.service.forgetChannel(ID)).to.equal(true);
			expect(made.service.channels()).to.deep.equal([]);
			expect(made.service.forgetChannel(ID)).to.equal(false);
		});

		it('loses to a signature: the open stays, and the cancel says so', async () => {
			const made = rig();
			let signed!: () => void;
			made.signing = new Promise((resolve) => {
				signed = resolve;
			});
			const opening = made.service.openChannel(made.request);
			await settle();
			await advance(made, 'accepted');
			await advance(made, 'negotiated');
			// The wallet is signing. The cancel waits for it, as the flow lock
			// makes it, and finds the funding signed.
			expect(made.funds).to.equal(1);
			const cancelling = made.service.cancelChannel(ID);
			await settle();
			signed();
			const opened = await opening;
			expect(opened.channelId.equals(made.channel!.info.channelId)).to.equal(
				true
			);
			expect(await cancelling).to.equal(false);
			expect(made.held!.stage).to.equal('offered');
			await settle();
			const [view] = made.service.channels();
			expect(view.signed).to.equal(true);
			expect(view.phase).to.not.equal('cancelled');
			expect(
				made
					.channelEvents()
					.some((event) => 'phase' in event && event.phase === 'cancelled')
			).to.equal(false);
			// And it is followed to its end like any other open.
			expect(made.waits.some((wait) => wait.targets[0] === 'active')).to.equal(
				true
			);
			expect(await made.service.cancelChannel(ID)).to.equal(false);
		});
	});

	describe('the watcher that follows an open nobody waits on', () => {
		it('says a refusal that comes after the open timed out, and gives the inputs back', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			made.waits.shift()!.reject(expired());
			expect(await opening).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			await settle();
			// Nothing was given up: the peer may still answer.
			expect(made.cancels).to.equal(0);
			expect(made.channelEvents()).to.deep.equal([]);
			expect(made.waits.map((wait) => wait.targets)).to.deep.equal([
				['active']
			]);
			made.flow!.phase = 'rejected';
			made.flow!.error = 'peer said no';
			made.waits.shift()!.reject(rejected('peer said no'));
			await settle();
			expect(made.cancels).to.equal(1);
			expect(made.held!.stage).to.equal('cancelled');
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({
				type: 'channel',
				phase: 'rejected',
				error: 'peer said no'
			});
			const [view] = made.service.channels();
			expect(view).to.deep.include({ phase: 'rejected', signed: false });
			expect(view.fundingReservation).to.equal(undefined);
			// A later look says nothing more.
			await made.service.resume();
			await settle();
			expect(made.channelEvents()).to.have.length(1);
			expect(made.cancels).to.equal(1);
		});

		it('gives nothing up when its own wait only runs out', async () => {
			const made = rig();
			const opening = rejection(made.service.openChannel(made.request));
			await settle();
			made.waits.shift()!.reject(expired());
			expect(await opening).to.equal('ERR_BEIGNET_LN_TIMEOUT');
			await settle();
			made.waits.shift()!.reject(expired());
			await settle();
			expect(made.cancels).to.equal(0);
			expect(made.channelEvents()).to.deep.equal([]);
			expect(made.errors).to.deep.equal([]);
		});

		it('says when a signed open becomes a channel', async () => {
			const made = rig();
			const opening = made.service.openChannel(made.request);
			await settle();
			await advance(made, 'accepted');
			await advance(made, 'negotiated');
			await opening;
			await settle();
			const before = made.channelEvents().length;
			expect(made.waits.map((wait) => wait.targets)).to.deep.equal([
				['active']
			]);
			await advance(made, 'active');
			const events = made.channelEvents();
			expect(events).to.have.length(before + 1);
			expect(events[before]).to.deep.include({ phase: 'active' });
			expect(made.cancels).to.equal(0);
		});

		it('is made up for by the next look when the process was not running', async () => {
			const made = rig();
			// As found after a restart: turned down, with inputs still set aside.
			made.held = {
				terms: { ...made.request, pendingChannelId: ID },
				stage: 'proposed',
				inputs: [],
				packets: []
			};
			made.flow = {
				terms: made.held.terms,
				initiator: true,
				phase: 'rejected',
				error: 'peer said no',
				fundingOutputs: []
			};
			await made.service.resume();
			await settle();
			expect(made.cancels).to.equal(1);
			expect(made.channelEvents()).to.have.length(1);
			expect(made.channelEvents()[0]).to.deep.include({
				phase: 'rejected',
				error: 'peer said no'
			});
			await made.service.resume();
			await settle();
			expect(made.channelEvents()).to.have.length(1);
		});
	});

	describe('a signed funding in the list', () => {
		const terms = {
			peer: KEY,
			pendingChannelId: ID,
			assets: [{ assetId: ASSET, amount: 5n }],
			decimalDisplay: 2
		};
		const input = (amount: string): object => ({
			assetId: ASSET.toString('hex'),
			amount
		});

		it('is listed from the wallet flow when the flow record is gone', () => {
			const made = rig();
			made.held = {
				terms,
				stage: 'offered',
				feeRate: 2,
				fundingSatoshis: 100_000n,
				inputs: [input('4'), input('3')],
				packets: [],
				signedAnchor: SIGNED
			};
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				signed: true,
				phase: 'funding-created',
				engine: 'missing',
				initiator: true,
				committed: false,
				confirmed: false,
				fundingSatoshis: 100_000n,
				localAssetBalance: 5n,
				remoteAssetBalance: 0n,
				decimalDisplay: 2,
				recovery: 'none',
				fundingReservation: 'funding:' + ID.toString('hex'),
				fundingTxid: Buffer.from(proof.txid(SIGNED)).reverse().toString('hex')
			});
			expect(view.pendingChannelId.equals(ID)).to.equal(true);
			expect(view.channelId).to.equal(undefined);
			// What it still holds in the on-chain records, which is more than
			// the channel takes.
			expect(view.fundingInputs).to.deep.equal([
				{ assetId: ASSET, amount: 7n }
			]);
			// It cannot be dropped from the list, and a cancel leaves it.
			expect(made.service.forgetChannel(ID)).to.equal(false);
		});

		it('is not listed once unsigned and given up, and stays while signed whatever the flow says', () => {
			const made = rig();
			made.held = { terms, stage: 'cancelled', inputs: [], packets: [] };
			expect(made.service.channels()).to.deep.equal([]);
			made.held = {
				terms,
				stage: 'offered',
				fundingSatoshis: 100_000n,
				inputs: [input('5')],
				packets: [],
				signedAnchor: SIGNED
			};
			for (const phase of ['failed', 'rejected'])
				for (const commitmentState of [undefined, Buffer.alloc(1)]) {
					made.flow = {
						terms,
						initiator: true,
						phase,
						error: 'funding session expired',
						fundingOutputs: [],
						signedAnchor: SIGNED,
						commitmentState
					};
					const [view, ...rest] = made.service.channels();
					expect(rest).to.deep.equal([]);
					expect(view.signed).to.equal(true);
					expect(view.phase).to.equal(
						commitmentState ? 'committed' : 'funding-created'
					);
					expect(view.engine).to.equal('missing');
					expect(view.fundingReservation).to.be.a('string');
				}
		});
	});

	describe('a payment the engine has taken', () => {
		const quote = Buffer.alloc(32, 9);
		const { OUTGOING } = native.node.PaymentDirection;
		const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
		const record = (status: unknown, more: object = {}): object => ({
			paymentHash: HASH,
			direction: OUTGOING,
			status,
			...more
		});
		const ready = (): Rig & { pay(): Promise<unknown> } => {
			const made = rig();
			const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
			made.channel = channel;
			made.node.channels.push(channel);
			made.backend.set(
				'tap/ln/tap/channel/v1/pay-quote/' + quote.toString('hex'),
				JSON.stringify({
					invoice: 'lnbcrt1nothing',
					asset: { assetId: ASSET.toString('hex') },
					channelId: channel.info.channelId.toString('hex'),
					paymentHash: HASH.toString('hex'),
					assetAmount: '25',
					expiresAt: '2000'
				})
			);
			return Object.assign(made, {
				pay: () =>
					made.service.payInvoice({ quoteId: quote, maxAssetAmount: 25n })
			});
		};
		const key = HASH.toString('hex');

		it('resolves pending with the amount the engine took, then takes its end from the HTLC', async () => {
			const made = ready();
			innards(made.service).payments.payInvoice =
				async (): Promise<unknown> => {
					// The record is there before the engine is asked.
					expect(made.service.payment(HASH)!.status).to.equal('pending');
					made.node.payments.set(key, record(PENDING));
					return { payment: record(PENDING), assetAmount: 24n, quoteId: quote };
				};
			expect(await made.pay()).to.deep.include({
				status: 'pending',
				assetAmount: 24n
			});
			// The quote paid once.
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			);
			made.node.payments.set(
				key,
				record(COMPLETED, { route: { totalFeeMsat: 3n } })
			);
			made.service.htlcResolved({
				direction: 'sent',
				channelId: made.channel!.info.channelId,
				peer: KEY,
				paymentHash: HASH,
				assetAmount: 24n,
				outcome: 'settled'
			});
			await settle();
			expect(made.service.payment(HASH)).to.deep.include({
				status: 'complete',
				assetAmount: 24n,
				feeMsat: 3n
			});
			expect(
				made.events.filter((event) => event.type === 'payment')
			).to.deep.equal([
				{
					type: 'payment',
					paymentHash: HASH,
					status: 'complete',
					assetAmount: 24n,
					channelId: made.channel!.info.channelId,
					feeMsat: 3n
				}
			]);
		});

		it('resolves, and does not reject, when the call fails after the engine has a record', async () => {
			const made = ready();
			innards(made.service).payments.payInvoice = async (): Promise<never> => {
				made.node.payments.set(key, record(PENDING));
				throw new Error('the socket closed');
			};
			expect(await made.pay()).to.deep.include({
				status: 'pending',
				assetAmount: 25n
			});
			expect(made.errors.map(String)).to.deep.equal([
				'Error: the socket closed'
			]);
			expect(await rejection(made.pay())).to.equal(
				'ERR_BEIGNET_LN_QUOTE_EXPIRED'
			);
		});

		it('resolves when the call fails after an HTLC went into the channel, with no record yet', async () => {
			const made = ready();
			innards(made.service).payments.payInvoice = async (): Promise<never> => {
				made.channel!.info.nextLocalHtlcId = 1n;
				throw new Error('timed out');
			};
			expect((await made.pay()) as object).to.deep.include({
				status: 'pending'
			});
			// Not judged as never sent while the channel carries it.
			const htlcs = made.channel!.state.htlcs as Map<string, unknown>;
			htlcs.set('0', { paymentHash: HASH });
			made.clock.now += 1000n;
			await made.service.resume();
			expect(made.service.payment(HASH)!.status).to.equal('pending');
		});

		it('resolves failed when the engine took the payment and failed it at once', async () => {
			const made = ready();
			innards(made.service).payments.payInvoice =
				async (): Promise<unknown> => {
					const failed = record(FAILED, { failureReason: 'no capacity' });
					made.node.payments.set(key, failed);
					return { payment: failed, assetAmount: 25n, quoteId: quote };
				};
			expect(await made.pay()).to.deep.include({
				status: 'failed',
				failure: 'no capacity'
			});
		});

		it('rejects when nothing left, also over the failed record of an earlier try', async () => {
			const made = ready();
			const sent = 'tap/ln/tap/channel/v1/sent/' + key;
			made.backend.set(
				sent,
				JSON.stringify({
					assetAmount: '25',
					channelId: made.channel!.info.channelId.toString('hex'),
					at: '900',
					status: 'failed',
					failure: 'no route'
				})
			);
			made.node.payments.set(key, record(FAILED));
			innards(made.service).payments.payInvoice = async (): Promise<never> => {
				throw new Error('no route to the payee');
			};
			let thrown: { code?: string; message?: string } = {};
			await made.pay().catch((error) => {
				thrown = error;
			});
			expect(thrown.code).to.equal('ERR_BEIGNET_LN_PAYMENT');
			expect(thrown.message).to.contain('the payment was not sent');
			expect(made.service.payment(HASH)).to.deep.include({
				status: 'failed',
				failure: 'no route'
			});
			// The quote is still good: nothing used it.
			innards(made.service).payments.payInvoice =
				async (): Promise<unknown> => {
					made.node.payments.set(key, record(PENDING));
					return { payment: record(PENDING), assetAmount: 25n, quoteId: quote };
				};
			expect((await made.pay()) as object).to.deep.include({
				status: 'pending'
			});
		});
	});
});
