import { expect } from 'chai';
import { asset, proof, tapchannelmsg } from 'ts-tap';
import * as entry from '../src/lightning';
import { AssetChannelProvider } from '../src/lightning-channel';
import { native } from '../src/lightning-engine';
import { AssetRecoveryService } from '../src/lightning-recovery-service';
import {
	fakeBackend,
	fakeChannel,
	FUNDED,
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

describe('a revoked commitment of the peer that reached the chain', () => {
	const { THEIR_REVOKED_COMMITMENT } = native.chain.CommitmentType;
	const NUMBER = 3n;
	const TXID = Buffer.from(proof.txid(FUNDED.anchorTx))
		.reverse()
		.toString('hex');
	/** The asset view of the commitment, as it was signed. */
	const VIEW = tapchannelmsg.encodeCommitment({
		localAssets: [
			{
				assetId: asset.assetId(FUNDED.asset),
				amount: FUNDED.asset.amount,
				proof: FUNDED
			}
		],
		remoteAssets: [],
		outgoingHtlcAssets: new Map(),
		incomingHtlcAssets: new Map(),
		auxLeaves: {
			outgoingHtlcLeaves: new Map(),
			incomingHtlcLeaves: new Map()
		},
		stxo: true,
		spender: true
	});
	/**
	 * A channel as the engine holds it after the peer revoked commitment 3:
	 * the view of it is no longer among the peer's current commitments. It
	 * is among the revoked ones, unless the test takes it away.
	 */
	const channelOf = (kept: boolean): ReturnType<typeof fakeChannel> => {
		const channel = fakeChannel(1, PEER);
		Object.assign(channel.state.auxiliaryState as object, {
			localCommitments: new Map(),
			remoteCommitments: new Map(),
			...(kept
				? { revokedCommitments: new Map([[NUMBER, { customData: VIEW }]]) }
				: {})
		});
		return channel;
	};
	/** A recovery service over a node that saw the commitment on chain. */
	const observed = (
		kept: boolean
	): {
		service: AssetRecoveryService;
		channelId: Buffer;
		jobs: () => Record<string, unknown>[];
		errors: Error[];
	} => {
		const backend = fakeBackend();
		const store = entry.lightningStore(backend, 'tap/ln/');
		const channel = channelOf(kept);
		const errors: Error[] = [];
		const service = new AssetRecoveryService({
			store,
			node: {
				getRawChannel: (id: Buffer): unknown =>
					id.equals(channel.info.channelId)
						? { getFullState: () => channel.state }
						: undefined,
				getChannelMonitorState: (): unknown => ({
					commitmentBroadcast: {
						commitmentType: THEIR_REVOKED_COMMITMENT,
						txid: TXID,
						blockHeight: 120,
						commitmentNumber: NUMBER
					},
					trackedOutputs: []
				}),
				listChannels: (): unknown[] => [{ channelId: channel.info.channelId }]
			},
			verifier: {},
			onError: (_id: Buffer, error: Error): void => {
				errors.push(error);
			}
		} as never);
		return {
			service,
			channelId: channel.info.channelId,
			jobs: () =>
				store
					.transaction((tx) =>
						tx.keys(ROWS + 'job/').map((key) => tx.get(key) ?? 'null')
					)
					.map((row) => JSON.parse(row) as Record<string, unknown>),
			errors
		};
	};
	const said = (report: { errors: unknown[] }, errors: Error[]): string =>
		[...report.errors, ...errors].map(String).join('; ');

	it('is found by the recovery service among the revoked views, and put on record as a commitment to recover from', async () => {
		const made = observed(true);
		const report = await made.service.recover(made.channelId);
		expect(said(report, made.errors)).to.not.contain('no persisted asset view');
		expect(made.jobs()).to.have.length(1);
		expect(made.jobs()[0]).to.include({
			kind: 'commitment',
			txid: TXID,
			customData: VIEW.toString('hex'),
			status: 'pending'
		});
		// Without the revoked view there is nothing to recover from, and the
		// service says so.
		const without = observed(false);
		expect(
			said(await without.service.recover(without.channelId), without.errors)
		).to.contain('Observed commitment has no persisted asset view');
		expect(without.jobs()).to.deep.equal([]);
	});

	it('is found by the sweep the engine asks the provider for', () => {
		const provider = new AssetChannelProvider('taprt');
		const sweep = (kept: boolean): string => {
			try {
				provider.prepareSweep({
					state: channelOf(kept).state,
					side: 'remote',
					commitmentNumber: NUMBER,
					inputs: []
				} as never);
				return 'prepared';
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};
		expect(sweep(false)).to.contain('signed commitment data is unavailable');
		// With the view read and its flags checked, the sweep goes on to the
		// keys of the channel, which this fake channel does not have.
		expect(sweep(true)).to.contain('remote basepoints are unavailable');
	});
});

describe('a channel the engine reports closed twice, or by a transaction the wallet holds no record for', () => {
	const { OUR_COMMITMENT, COOPERATIVE_CLOSE } = native.chain.CommitmentType;
	const NUMBER = 3n;
	const idOf = (tx: proof.MsgTx): string =>
		Buffer.from(proof.txid(tx)).reverse().toString('hex');
	/** The commitment this wallet published, and the cooperative close: both spend the funding. */
	const FORCED = FUNDED.anchorTx;
	const COOPERATIVE: proof.MsgTx = {
		...FUNDED.anchorTx,
		lockTime: FUNDED.anchorTx.lockTime + 1
	};
	const VIEW = tapchannelmsg.encodeCommitment({
		localAssets: [
			{
				assetId: asset.assetId(FUNDED.asset),
				amount: FUNDED.asset.amount,
				proof: FUNDED
			}
		],
		remoteAssets: [],
		outgoingHtlcAssets: new Map(),
		incomingHtlcAssets: new Map(),
		auxLeaves: {
			outgoingHtlcLeaves: new Map(),
			incomingHtlcLeaves: new Map()
		},
		stxo: true,
		spender: true
	});
	const forced = {
		commitmentType: OUR_COMMITMENT,
		txid: idOf(FORCED),
		blockHeight: 120,
		commitmentNumber: NUMBER
	};
	const cooperative = {
		commitmentType: COOPERATIVE_CLOSE,
		txid: idOf(COOPERATIVE),
		blockHeight: 121,
		commitmentNumber: NUMBER,
		cooperativeTxHex: proof.encodeTx(COOPERATIVE).toString('hex')
	};
	type Job = Record<string, unknown>;
	const rig = (): {
		service: AssetRecoveryService;
		channelId: Buffer;
		/** What the engine's monitor says of the channel. */
		seen: { broadcast?: unknown; tracked?: unknown[]; refused?: string[] };
		aux: Record<string, unknown>;
		put: (key: string, value: unknown) => void;
		jobs: () => Job[];
		errors: Error[];
	} => {
		const backend = fakeBackend();
		const store = entry.lightningStore(backend, 'tap/ln/');
		const channel = fakeChannel(1, PEER);
		const aux = channel.state.auxiliaryState as Record<string, unknown>;
		Object.assign(aux, {
			localCommitments: new Map([[NUMBER, { customData: VIEW }]]),
			remoteCommitments: new Map()
		});
		const seen: {
			broadcast?: unknown;
			tracked?: unknown[];
			refused?: string[];
		} = {};
		const errors: Error[] = [];
		const service = new AssetRecoveryService({
			store,
			node: {
				getRawChannel: (id: Buffer): unknown =>
					id.equals(channel.info.channelId)
						? { getFullState: () => channel.state }
						: undefined,
				getChannelMonitorState: (): unknown =>
					seen.broadcast || seen.tracked
						? {
								commitmentBroadcast: seen.broadcast,
								trackedOutputs: seen.tracked ?? []
							}
						: undefined,
				listChannels: (): unknown[] => [{ channelId: channel.info.channelId }]
			},
			chain: {
				// The cooperative close confirms. The commitment never does.
				waitForConfirmation: (tx: proof.MsgTx): Promise<unknown> =>
					idOf(tx) === idOf(COOPERATIVE)
						? Promise.resolve({
								header: {
									version: 0,
									prevBlock: Buffer.alloc(32),
									merkleRoot: proof.txid(COOPERATIVE),
									timestamp: 0,
									bits: 0,
									nonce: 0
								},
								height: 121,
								txMerkleProof: { nodes: [], bits: [] }
							})
						: seen.refused?.includes(idOf(tx))
							? Promise.reject(new Error('not on this chain'))
							: new Promise(() => undefined),
				verifyHeader: async (): Promise<void> => undefined
			},
			verifier: {},
			// No asset of a superseded job is in the wallet in these tests.
			stores: {
				assets: {
					listAssets: async (): Promise<unknown[]> => [],
					putAsset: async (): Promise<void> => undefined
				}
			},
			sweepRecheckMs: 20,
			onError: (_id: Buffer, error: Error): void => {
				errors.push(error);
			}
		} as never);
		return {
			service,
			channelId: channel.info.channelId,
			seen,
			aux,
			put: (key, value): void =>
				store.transaction((tx) => tx.put(ROWS + key, JSON.stringify(value))),
			jobs: () =>
				store
					.transaction((tx) =>
						tx.keys(ROWS + 'job/').map((key) => tx.get(key) ?? 'null')
					)
					.map((row) => JSON.parse(row) as Job),
			errors
		};
	};

	it('takes the same close reported twice as one, and a second close of the channel as a second transaction to wait for', async () => {
		const made = rig();
		made.seen.broadcast = forced;
		await made.service.recover(made.channelId);
		await made.service.recover(made.channelId);
		expect(made.jobs()).to.have.length(1);
		expect(made.jobs()[0]).to.include({
			kind: 'commitment',
			txid: idOf(FORCED),
			status: 'pending'
		});
		// The cooperative transaction confirmed instead, and the engine
		// holds what the provider answered for it.
		made.aux.closeTransactions = new Map([[idOf(COOPERATIVE), VIEW]]);
		made.seen.broadcast = cooperative;
		await made.service.recover(made.channelId);
		await made.service.recover(made.channelId);
		expect(
			made
				.jobs()
				.map((job) => job.txid)
				.sort()
		).to.deep.equal([idOf(FORCED), idOf(COOPERATIVE)].sort());
		expect(made.errors.map(String).join('; ')).to.not.contain(
			'ERR_BEIGNET_LN_CLOSE_UNKNOWN'
		);
	});

	it('says by code which transaction closed a channel it holds no asset record for, and keeps what it had on record', async () => {
		const made = rig();
		made.seen.broadcast = forced;
		await made.service.recover(made.channelId);
		made.errors.length = 0;
		// Reported again as closed by a transaction no payload was kept for.
		made.seen.broadcast = cooperative;
		const report = await made.service.recover(made.channelId);
		const said = report.errors.find(
			(error) => error.code === 'ERR_BEIGNET_LN_CLOSE_UNKNOWN'
		);
		expect(said?.message).to.contain(idOf(COOPERATIVE));
		const heard = made.errors.find(
			(error) =>
				(error as { code?: string }).code === 'ERR_BEIGNET_LN_CLOSE_UNKNOWN'
		) as (Error & { details?: Record<string, unknown> }) | undefined;
		expect(heard?.details).to.deep.equal({
			channelId: made.channelId.toString('hex'),
			txid: idOf(COOPERATIVE)
		});
		expect(made.jobs()).to.have.length(1);
		expect(made.jobs()[0]).to.include({ txid: idOf(FORCED) });
	});

	it('ends the wait for a commitment once the cooperative close that spends the same funding confirmed, and does not take it up again', async () => {
		const made = rig();
		const id = made.channelId.toString('hex');
		const job = (tx: proof.MsgTx): Job => ({
			version: 1,
			channelId: id,
			txid: idOf(tx),
			transaction: proof.encodeTx(tx).toString('hex'),
			kind: 'commitment',
			customData: VIEW.toString('hex'),
			status: 'pending',
			outputs: [],
			attempts: 0
		});
		made.put(`channel/${id}`, {
			version: 1,
			channelId: id,
			fundingKeys: ['none']
		});
		made.put(`job/${id}/${idOf(FORCED)}`, job(FORCED));
		made.put(`job/${id}/${idOf(COOPERATIVE)}`, job(COOPERATIVE));
		const of = (hash: string): Job =>
			made.jobs().find((stored) => stored.txid === hash)!;
		// The commitment's wait would never end by itself: the report comes
		// back because it was ended.
		const report = await made.service.recover(made.channelId);
		expect(report.superseded).to.deep.equal([idOf(FORCED)]);
		expect(of(idOf(FORCED))).to.include({
			status: 'superseded',
			replacement: idOf(COOPERATIVE)
		});
		expect(of(idOf(COOPERATIVE)).status).to.not.equal('superseded');
		// The engine still reports the commitment it published.
		made.seen.broadcast = forced;
		const again = await made.service.recover(made.channelId);
		expect(again.superseded).to.include(idOf(FORCED));
		expect(of(idOf(FORCED)).status).to.equal('superseded');
	});

	it('ends the wait for a sweep the engine built twice as soon as the engine says the other one spent the output', async () => {
		const made = rig();
		const id = made.channelId.toString('hex');
		const { SPEND_CONFIRMED } = native.chain.OutputStatus;
		// Two sweeps of output 0 of the commitment: the one the engine built
		// last, which can never confirm, and the one that did.
		const sweep = (lockTime: number): proof.MsgTx => ({
			...FORCED,
			txIn: [
				{
					...FORCED.txIn[0],
					prevOut: { hash: proof.txid(FORCED), index: 0 }
				}
			],
			lockTime
		});
		const LOST = sweep(1),
			WON = sweep(2);
		const data = tapchannelmsg.encodeContractResolution({
			firstLevelSweepPackets: [],
			stxoLeaves: true,
			spenderLeaves: true
		});
		const tracked = {
			txid: idOf(FORCED),
			outputIndex: 0,
			sweepTxHex: proof.encodeTx(LOST).toString('hex'),
			auxiliaryData: data
		};
		made.put(`channel/${id}`, {
			version: 1,
			channelId: id,
			fundingKeys: ['none']
		});
		made.seen.tracked = [tracked];
		// The pass that follows is not what this test is about.
		made.seen.refused = [idOf(WON)];
		const started = Date.now();
		const waiting = made.service.recover(made.channelId);
		await tick();
		expect(made.jobs().map((job) => [job.txid, job.status])).to.deep.equal([
			[idOf(LOST), 'pending']
		]);
		// The engine learns which transaction spent the output.
		made.seen.tracked = [
			{
				...tracked,
				status: SPEND_CONFIRMED,
				resolutionTxid: idOf(WON),
				auxiliarySweepAttempts: {
					[idOf(LOST)]: {
						transaction: tracked.sweepTxHex,
						auxiliaryData: data
					},
					[idOf(WON)]: {
						transaction: proof.encodeTx(WON).toString('hex'),
						auxiliaryData: data
					}
				}
			}
		];
		// The wait for the lost sweep would never end by itself.
		const report = await waiting;
		expect(Date.now() - started).to.be.below(5000);
		expect(report.superseded).to.deep.equal([idOf(LOST)]);
		const stored = new Map(made.jobs().map((job) => [job.txid, job]));
		expect(stored.get(idOf(LOST))).to.include({
			status: 'superseded',
			replacement: idOf(WON)
		});
		// The one that spent the output is the work of the pass that follows.
		expect(stored.get(idOf(WON))?.kind).to.equal('sweep');
		expect([
			...report.pending,
			...report.completed,
			...report.errors.map((e) => e.txid)
		]).to.include(idOf(WON));
	});
});
