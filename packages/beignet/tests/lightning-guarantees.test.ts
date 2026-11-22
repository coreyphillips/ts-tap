import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { asset, proof } from 'ts-tap';
import * as entry from '../src/lightning';
import { encodeAssetFunding } from '../src/lightning-channel';
import {
	codeOf,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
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

	const start = startedService;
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
		it("is the best peer's channels together to send, the best single channel to receive, and nothing without a connected peer", () => {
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
			// A payment is sent over the channels of one peer, in parts when
			// one channel does not hold it, and received over one channel:
			// 14 and 7, not 9 and 10.
			expect(limit).to.deep.include({ maxSend: 14n, maxReceive: 7n });
			expect(limit.sendChannelId!.equals(b.info.channelId)).to.equal(true);
			expect(limit.sendPeer!.toString('hex')).to.equal(PEER);
			expect(limit.receiveChannelId!.equals(a.info.channelId)).to.equal(true);
			node.peers.length = 0;
			expect(service.paymentLimits()).to.deep.equal([]);
		});
	});

	describe('a backup', () => {
		const filled = (): Started & { carried: string[]; id: string } => {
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
