import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { asset, proof } from 'ts-tap';
import * as entry from '../src/lightning';
import { encodeAssetFunding } from '../src/lightning-channel';
import { native } from '../src/lightning-engine';
import {
	codeOf,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	KEY,
	rejection,
	tick,
	withAssetEngine
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const HASH = Buffer.alloc(32, 4);
const ROWS = 'tap/ln/tap/channel/v1/';
const fetchProvenance = async (): Promise<never> => {
	throw new Error('not reached in this test');
};
const funded = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
const ASSET = asset.assetId(funded.asset);
/** Channel data funded with a real asset, so the channel counts for it. */
const fundedData = encodeAssetFunding({
	channel: {
		fundedAssets: [
			{ assetId: ASSET, amount: funded.asset.amount, proof: funded }
		],
		decimalDisplay: 0
	},
	destination: {
		btcInternalKey: KEY,
		assetInternalKey: KEY,
		scriptKeys: new Map()
	},
	stxo: true,
	spender: true
});

describe('what the host of the Lightning entry can rely on', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const start = (peers = [{ pubkey: PEER, remoteInit: {} }]) => {
		const backend = fakeBackend();
		const store = entry.lightningStore(backend, 'tap/ln/');
		const host = entry.createAssetLightningHost({ store, hrp: 'taprt' });
		const node = fakeNode(peers as never);
		host.attachment.bind(node);
		const events: entry.AssetLightningEvent[] = [];
		const clock = { now: 1_000n };
		const service = host.start(fakeWallet(), {
			fetchProvenance,
			now: () => clock.now,
			onEvent: (event) => events.push(event)
		});
		return { backend, store, host, node, events, clock, service };
	};
	const sentRow = (over: object = {}): string =>
		JSON.stringify({
			assetAmount: '25',
			channelId: Buffer.alloc(32, 1).toString('hex'),
			at: '1000',
			status: 'pending',
			...over
		});
	const { OUTGOING } = native.node.PaymentDirection;
	const { COMPLETED, FAILED, PENDING } = native.node.PaymentStatus;
	const engineRecord = (status: unknown, more: object = {}): object => ({
		paymentHash: HASH,
		direction: OUTGOING,
		status,
		...more
	});

	describe('the payment record', () => {
		it('is the wallet own, pending until the engine says how it ended, then final', () => {
			const { backend, node, service } = start();
			const key = ROWS + 'sent/' + HASH.toString('hex');
			expect(service.payment(HASH)).to.equal(undefined);
			backend.set(key, sentRow());
			expect(service.payment(HASH)).to.deep.include({
				status: 'pending',
				assetAmount: 25n
			});
			node.payments.set(HASH.toString('hex'), engineRecord(PENDING));
			expect(service.payment(HASH)!.status).to.equal('pending');
			node.payments.set(
				HASH.toString('hex'),
				engineRecord(COMPLETED, { route: { totalFeeMsat: 7n } })
			);
			expect(service.payment(HASH)).to.deep.include({
				status: 'complete',
				feeMsat: 7n
			});
			// The end is on the wallet's own record: the engine may forget it.
			node.payments.clear();
			expect(service.payment(HASH)!.status).to.equal('complete');
			node.payments.set(HASH.toString('hex'), engineRecord(FAILED));
			expect(service.payment(HASH)!.status).to.equal('complete');
		});

		it('takes its end from the HTLC, says it in an event, and keeps a failure final', async () => {
			const { backend, node, service, events } = start();
			backend.set(ROWS + 'sent/' + HASH.toString('hex'), sentRow());
			service.htlcResolved({
				direction: 'sent',
				channelId: Buffer.alloc(32, 1),
				peer: KEY,
				paymentHash: HASH,
				assetAmount: 25n,
				outcome: 'failed'
			});
			await tick();
			expect(events).to.have.length(1);
			expect(events[0]).to.deep.include({
				type: 'payment',
				status: 'failed',
				assetAmount: 25n
			});
			expect(service.payment(HASH)).to.deep.include({
				status: 'failed',
				failure: 'the payment failed'
			});
			node.payments.set(HASH.toString('hex'), engineRecord(COMPLETED));
			expect(service.payment(HASH)!.status).to.equal('failed');
		});

		it('refuses to pay what is pending or complete, before anything is sent', async () => {
			const { backend, service } = start();
			const quote = Buffer.alloc(32, 9).toString('hex');
			const payQuote = JSON.stringify({
				invoice: 'lnbcrt1nothing',
				asset: { assetId: ASSET.toString('hex') },
				channelId: Buffer.alloc(32, 1).toString('hex'),
				paymentHash: HASH.toString('hex'),
				assetAmount: '25',
				expiresAt: '2000'
			});
			const pay = (): Promise<unknown> =>
				service.payInvoice({
					quoteId: Buffer.from(quote, 'hex'),
					maxAssetAmount: 25n
				});
			expect(await rejection(pay())).to.equal('ERR_BEIGNET_LN_QUOTE_EXPIRED');
			backend.set(ROWS + 'pay-quote/' + quote, payQuote);
			const sent = ROWS + 'sent/' + HASH.toString('hex');
			for (const status of ['pending', 'complete']) {
				backend.set(sent, sentRow({ status }));
				expect(await rejection(pay()), status).to.equal(
					'ERR_BEIGNET_LN_ALREADY_PAID'
				);
			}
			// A failed payment may be tried again. This try is refused before
			// anything is sent, with a code that says so, and the record of the
			// earlier try stands.
			backend.set(sent, sentRow({ status: 'failed', failure: 'no route' }));
			const refused = await rejection(pay());
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(refused);
			expect(service.payment(HASH)).to.deep.include({
				status: 'failed',
				failure: 'no route'
			});
			// With no earlier try, a refusal leaves no record at all.
			backend.delete(sent);
			expect(entry.ASSET_PAYMENT_REFUSALS).to.include(await rejection(pay()));
			expect(service.payment(HASH)).to.equal(undefined);
		});

		it('fails a payment that was written down and never handed over, and keeps one it cannot judge', async () => {
			const { backend, node, service, events, clock } = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 50n);
			node.channels.push(channel);
			const sent = ROWS + 'sent/' + HASH.toString('hex');
			backend.set(sent, sentRow());
			// Too fresh to judge.
			await service.resume();
			expect(service.payment(HASH)!.status).to.equal('pending');
			clock.now += 61n;
			// The channel still carries an HTLC of it: not judged.
			const htlcs = channel.state.htlcs as Map<string, unknown>;
			htlcs.set('0', { paymentHash: HASH });
			await service.resume();
			expect(service.payment(HASH)!.status).to.equal('pending');
			htlcs.clear();
			await service.resume();
			await tick();
			expect(service.payment(HASH)).to.deep.include({
				status: 'failed',
				failure: 'the payment never left this wallet'
			});
			expect(events.filter((event) => event.type === 'payment')).to.have.length(
				1
			);
			// A pending record on a channel the engine does not hold is kept,
			// however old.
			const other = Buffer.alloc(32, 6);
			backend.set(
				ROWS + 'sent/' + other.toString('hex'),
				sentRow({ channelId: Buffer.alloc(32, 77).toString('hex') })
			);
			clock.now += 10_000_000n;
			await service.resume();
			expect(service.payment(other)!.status).to.equal('pending');
			// And an ended one is dropped a week on.
			expect(service.payment(HASH)).to.equal(undefined);
		});
	});

	describe('an open that is given up', () => {
		it('spends its ID: opening under it again is refused as cancelled', async () => {
			const { service } = start();
			const id = Buffer.alloc(32, 8);
			expect(await service.cancelChannel(id)).to.equal(true);
			expect(
				await rejection(
					service.openChannel({
						pendingChannelId: id,
						peer: KEY,
						assets: [{ assetId: ASSET, amount: 5n }],
						fundingSatoshis: 100_000n,
						feeRate: 2
					})
				)
			).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(service.channels()).to.deep.equal([]);
		});
	});

	describe('recovery status', () => {
		it('is pending from the moment a close is asked for, and says so', async () => {
			const { node, service, events } = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			node.channels.push(channel);
			expect(service.channels()[0].recovery).to.equal('none');
			await service.closeChannel({ channelId: channel.info.channelId });
			// The engine has not said anything yet.
			expect(service.channels()[0].recovery).to.equal('pending');
			await tick();
			expect(events.filter((event) => event.type === 'recovery')).to.deep.equal(
				[
					{
						type: 'recovery',
						channelId: channel.info.channelId,
						status: 'pending'
					}
				]
			);
		});

		it('is never none for a channel that is closing or closed', async () => {
			const { node, service, events } = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			node.channels.push(channel);
			await service.resume();
			for (const state of [
				'SHUTTING_DOWN',
				'NEGOTIATING_CLOSING',
				'CLOSED',
				'FORCE_CLOSED'
			]) {
				channel.info.state = state;
				channel.state.state = state;
				expect(service.channels()[0].recovery, state).to.equal('pending');
			}
			// Seen on a later look, with no call of this wallet's: said once.
			await service.resume();
			await service.resume();
			await tick();
			expect(
				events.filter((event) => event.type === 'recovery')
			).to.have.length(1);
			// A closed channel that held nothing of this wallet's has nothing
			// to wait for.
			const empty = fakeChannel(2, PEER, 'SHUTTING_DOWN', 0n);
			node.channels.push(empty);
			expect(service.channels()[1].recovery).to.equal('pending');
			empty.info.state = 'CLOSED';
			empty.state.state = 'CLOSED';
			expect(service.channels()[1].recovery).to.equal('complete');
		});

		it('hands back what went wrong as data, and does not throw', async () => {
			const { node, service } = start();
			node.listChannels = (): never => {
				throw new Error('the node is busy');
			};
			const reports = await service.recovery.resume();
			expect(reports).to.have.length(1);
			expect(reports[0].errors).to.deep.equal([
				{ message: 'the node is busy' }
			]);
		});
	});

	describe('what one payment can move', () => {
		it('is the best single channel each way, and nothing without a connected peer', () => {
			const { node, service } = start();
			expect(service.paymentLimits()).to.deep.equal([]);
			const a = fakeChannel(1, PEER, 'NORMAL', 5n);
			const b = fakeChannel(2, PEER, 'NORMAL', 9n);
			const closing = fakeChannel(3, PEER, 'SHUTTING_DOWN', 500n);
			a.info.remoteAssetBalance = 7n;
			b.info.remoteAssetBalance = 3n;
			closing.info.remoteAssetBalance = 500n;
			for (const channel of [a, b, closing]) {
				channel.info.channelData = fundedData;
				node.channels.push(channel);
			}
			const [limit, ...rest] = service.paymentLimits();
			expect(rest).to.deep.equal([]);
			expect(limit.assetId!.equals(ASSET)).to.equal(true);
			// Not 14 and 10: a payment goes over one channel.
			expect(limit).to.deep.include({ maxSend: 9n, maxReceive: 7n });
			expect(limit.sendChannelId!.equals(b.info.channelId)).to.equal(true);
			expect(limit.receiveChannelId!.equals(a.info.channelId)).to.equal(true);
			node.peers.length = 0;
			expect(service.paymentLimits()).to.deep.equal([]);
		});
	});

	describe('a backup', () => {
		const filled = () => {
			const made = start();
			const put = (key: string, value = '{}'): void =>
				made.backend.set('tap/ln/' + key, value);
			const id = Buffer.alloc(32, 1).toString('hex');
			const carried = [
				'tap/channel/v1/channel/' + id,
				'tap/channel/v1/destination/' + id,
				'tap/channel/v1/destinations/' + id,
				'tap/channel/v1/last/' + id,
				'tap/recovery/v1/channel/' + id,
				'tap/recovery/v1/job/' + id + '/aa',
				'tap/recovery/v1/proof/' + id + '/bb'
			];
			const left = [
				'tap/channel/v1/push/' + id,
				'tap/channel/v1/invoice-quote/' + id,
				'tap/channel/v1/pay-quote/' + id,
				'tap/channel/v1/sent/' + id,
				'tap/channel/v1/forgotten/' + id,
				'funding/' + id,
				'quote/' + id,
				'invoice/' + id,
				'anything/else'
			];
			for (const key of [...carried, ...left]) put(key);
			return { ...made, carried, id };
		};

		it('carries the rows that bring assets home and none that could run a channel', () => {
			const { store, carried } = filled();
			const backup = entry.assetLightningBackup(store);
			expect(backup.version).to.equal(1);
			expect(backup.rows.map((row) => row.key).sort()).to.deep.equal(
				[...carried].sort()
			);
		});

		it('goes into an empty store only, whole or not at all', () => {
			const { store } = filled();
			const backup = entry.assetLightningBackup(store);
			expect(
				codeOf(() => entry.restoreAssetLightningBackup(store, backup))
			).to.equal('ERR_BEIGNET_LN_INVALID');
			const fresh = fakeBackend();
			const target = entry.lightningStore(fresh, 'tap/ln/');
			for (const bad of [
				{ version: 2, rows: [] },
				{ version: 1, rows: [{ key: 'funding/aa', value: '{}' }] },
				{ version: 1, rows: [{ key: 'tap/channel/v1/last/', value: '{}' }] },
				{
					version: 1,
					rows: [{ key: 'tap/channel/v1/sent/aa', value: '{}' }]
				},
				{ version: 1, rows: [...backup.rows, backup.rows[0]] }
			])
				expect(
					codeOf(() => entry.restoreAssetLightningBackup(target, bad as never))
				).to.equal('ERR_BEIGNET_LN_INVALID');
			expect(fresh.list('')).to.deep.equal([]);
			expect(entry.restoreAssetLightningBackup(target, backup)).to.equal(
				backup.rows.length
			);
			expect(
				entry
					.assetLightningBackup(target)
					.rows.map((row) => row.key)
					.sort()
			).to.deep.equal(backup.rows.map((row) => row.key).sort());
			// Restored once: a second restore finds rows and refuses.
			expect(
				codeOf(() => entry.restoreAssetLightningBackup(target, backup))
			).to.equal('ERR_BEIGNET_LN_INVALID');
		});

		it('lists a restored channel as one the engine does not hold', async () => {
			const first = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			first.node.channels.push(channel);
			await first.service.resume();
			const backup = entry.assetLightningBackup(first.store);
			const backend = fakeBackend();
			const store = entry.lightningStore(backend, 'tap/ln/');
			entry.restoreAssetLightningBackup(store, backup);
			const host = entry.createAssetLightningHost({ store, hrp: 'taprt' });
			host.attachment.bind(fakeNode([]));
			const service = host.start(fakeWallet(), { fetchProvenance });
			const [view, ...rest] = service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				engine: 'missing',
				localAssetBalance: 5n,
				recovery: 'none',
				signed: true
			});
			expect(view.state).to.equal(undefined);
			expect(service.paymentLimits()).to.deep.equal([]);
		});
	});
});
