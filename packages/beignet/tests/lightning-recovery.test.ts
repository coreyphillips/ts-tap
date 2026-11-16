import { expect } from 'chai';
import * as entry from '../src/lightning';
import { native } from '../src/lightning-engine';
import { AssetRecoveryService } from '../src/lightning-recovery-service';
import {
	fakeBackend,
	fakeChannel,
	KEY,
	rejection,
	tick
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const RECOVERY = entry.BeignetLightningErrorCode.Recovery;
const ROWS = 'tap/recovery/v1/';
const hexId = (seed: number): string => Buffer.alloc(32, seed).toString('hex');

describe('the recovery service, before any close is on chain', () => {
	const { SPEND_CONFIRMED, IRREVOCABLY_RESOLVED } = native.chain.OutputStatus;
	const UNRESOLVED = Object.values(native.chain.OutputStatus).find(
		(status) => status !== SPEND_CONFIRMED && status !== IRREVOCABLY_RESOLVED
	);
	const make = (): {
		service: AssetRecoveryService;
		put: (key: string, value: string) => void;
		keys: () => string[];
		channels: ReturnType<typeof fakeChannel>[];
		monitors: Map<string, unknown>;
		errors: unknown[];
	} => {
		const backend = fakeBackend();
		const store = entry.lightningStore(backend, 'tap/ln/');
		const channels: ReturnType<typeof fakeChannel>[] = [];
		const monitors = new Map<string, unknown>();
		const errors: unknown[] = [];
		const service = new AssetRecoveryService({
			store,
			node: {
				getRawChannel: (id: Buffer): unknown => {
					const found = channels.find((c) => c.info.channelId.equals(id));
					return found && { getFullState: () => found.state };
				},
				getChannelMonitorState: (id: Buffer): unknown =>
					monitors.get(id.toString('hex')),
				listChannels: (): unknown[] =>
					channels.map((c) => ({ channelId: c.info.channelId }))
			},
			verifier: {},
			onError: (_id: Buffer, error: Error): void => {
				errors.push(error);
			}
		} as never);
		return {
			service,
			put: (key, value): void =>
				store.transaction((tx) => tx.put(ROWS + key, value)),
			keys: (): string[] => store.transaction((tx) => tx.keys(ROWS)),
			channels,
			monitors,
			errors
		};
	};

	describe('registering the funding of a channel', () => {
		it('refuses an ID that is no channel ID, a channel the engine does not hold, and one with no asset state, and writes nothing', async () => {
			const made = make();
			expect(
				await rejection(made.service.registerFunding(Buffer.alloc(31, 1), []))
			).to.equal(RECOVERY);
			expect(
				await rejection(made.service.registerFunding(Buffer.alloc(32, 1), []))
			).to.equal(RECOVERY);
			const bare = fakeChannel(1, PEER, 'NORMAL', 5n);
			delete bare.state.auxiliaryState;
			made.channels.push(bare);
			expect(
				await rejection(made.service.registerFunding(bare.info.channelId, []))
			).to.equal(RECOVERY);
			expect(made.keys()).to.deep.equal([]);
		});

		it('refuses histories that do not end in the assets the channel was funded with, and writes nothing', async () => {
			const made = make();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			made.channels.push(channel);
			expect(
				await rejection(
					made.service.registerFunding(channel.info.channelId, [])
				)
			).to.equal(RECOVERY);
			expect(made.keys()).to.deep.equal([]);
		});
	});

	describe('the funding histories it holds', () => {
		it('are refused for a channel that was never registered, and for one whose history is gone', () => {
			const made = make();
			const id = Buffer.alloc(32, 1);
			expect(() => made.service.fundingHistories(id))
				.to.throw()
				.with.property('code', RECOVERY);
			// A registration of another channel under this key is not believed.
			made.put(
				'channel/' + hexId(1),
				JSON.stringify({ version: 1, channelId: hexId(2), fundingKeys: [] })
			);
			expect(() => made.service.fundingHistories(id))
				.to.throw()
				.with.property('code', RECOVERY);
			made.put(
				'channel/' + hexId(1),
				JSON.stringify({
					version: 1,
					channelId: hexId(1),
					fundingKeys: ['gone']
				})
			);
			expect(() => made.service.fundingHistories(id))
				.to.throw()
				.with.property('code', RECOVERY);
			// A registration with nothing to hold reads as empty.
			made.put(
				'channel/' + hexId(1),
				JSON.stringify({ version: 1, channelId: hexId(1), fundingKeys: [] })
			);
			expect(made.service.fundingHistories(id)).to.deep.equal([]);
		});
	});

	describe('what it says of each channel', () => {
		const job = (status: string): string => JSON.stringify({ status });
		const registered = (seed: number): string =>
			JSON.stringify({ version: 1, channelId: hexId(seed), fundingKeys: [] });

		it('is nothing for a channel with no job and nothing on chain', () => {
			const made = make();
			made.put('channel/' + hexId(1), registered(1));
			made.monitors.set(hexId(1), {
				commitmentBroadcast: false,
				trackedOutputs: []
			});
			// A row under a key that is no channel ID is not read as a channel.
			made.put('channel/not-an-id', registered(9));
			expect([...made.service.statuses()]).to.deep.equal([]);
		});

		it('is pending while any job of the channel is, whatever the others say, and complete once all are', () => {
			const made = make();
			made.put(`job/${hexId(1)}/aa`, job('complete'));
			made.put(`job/${hexId(1)}/bb`, job('pending'));
			made.put(`job/${hexId(1)}/cc`, job('complete'));
			made.put(`job/${hexId(2)}/aa`, job('complete'));
			made.put(`job/${hexId(2)}/bb`, job('superseded'));
			// A job that cannot be read is not taken as done.
			made.put(`job/${hexId(3)}/aa`, 'not json');
			expect([...made.service.statuses()].sort()).to.deep.equal([
				[hexId(1), 'pending'],
				[hexId(2), 'complete'],
				[hexId(3), 'pending']
			]);
		});

		it('is pending from the commitment reaching the chain until every asset output is spent for good', () => {
			const made = make();
			for (const seed of [1, 2, 3, 4])
				made.put('channel/' + hexId(seed), registered(seed));
			// On chain, no job yet.
			made.monitors.set(hexId(1), {
				commitmentBroadcast: true,
				trackedOutputs: []
			});
			// An asset output that is not spent for good, with its jobs done.
			made.put(`job/${hexId(2)}/aa`, job('complete'));
			made.monitors.set(hexId(2), {
				commitmentBroadcast: true,
				trackedOutputs: [{ auxiliaryData: Buffer.alloc(1), status: UNRESOLVED }]
			});
			// Every asset output spent for good, and a Bitcoin output that is not.
			made.put(`job/${hexId(3)}/aa`, job('complete'));
			made.monitors.set(hexId(3), {
				commitmentBroadcast: true,
				trackedOutputs: [
					{ auxiliaryData: Buffer.alloc(1), status: SPEND_CONFIRMED },
					{ auxiliaryData: Buffer.alloc(1), status: IRREVOCABLY_RESOLVED },
					{ status: UNRESOLVED }
				]
			});
			// A channel the engine no longer watches says nothing.
			expect([...made.service.statuses()].sort()).to.deep.equal([
				[hexId(1), 'pending'],
				[hexId(2), 'pending'],
				[hexId(3), 'complete']
			]);
		});
	});

	describe('the watch', () => {
		it('refuses an interval that is no whole number of at least 100 milliseconds', () => {
			const made = make();
			for (const interval of [0, 99, 100.5, Number.NaN])
				expect(() => made.service.watch(interval))
					.to.throw()
					.with.property('code', RECOVERY);
		});

		it('looks at once, finds nothing to do with no channel and no registration, and stops when told', async () => {
			const made = make();
			expect(await made.service.resume()).to.deep.equal([]);
			made.service.watch(100);
			await tick();
			made.service.stop();
			made.service.stop();
			expect(made.errors).to.deep.equal([]);
		});
	});
});
