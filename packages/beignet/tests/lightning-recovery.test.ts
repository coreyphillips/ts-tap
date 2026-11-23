import * as ecc from '@bitcoinerlab/secp256k1';
import * as bitcoin from 'bitcoinjs-lib';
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
	payable,
	rejection,
	startedService,
	tick,
	withAssetEngine
} from './lightning-fakes';

bitcoin.initEccLib(ecc);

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
	/** `more` is laid over the chain the service is given. */
	const rig = (
		more: Record<string, unknown> = {}
	): {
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
				verifyHeader: async (): Promise<void> => undefined,
				...more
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

	describe('an HTLC of the commitment that the peer took, which the engine records no evidence of', () => {
		const { SPEND_CONFIRMED } = native.chain.OutputStatus;
		const { OFFERED_HTLC, RECEIVED_HTLC } = native.chain.OutputType;
		const PREIMAGE = Buffer.alloc(32, 7);
		const HASH = bitcoin.crypto.sha256(PREIMAGE);
		const INTERNAL = Buffer.from(
			ecc.pointFromScalar(Buffer.alloc(32, 1)) as Uint8Array
		).subarray(1, 33);
		// Any leaf serves: what is read is that the claim spends the output by
		// a script path, and whether its stack holds the preimage.
		const LEAF = bitcoin.script.compile([
			bitcoin.opcodes.OP_SHA256,
			HASH,
			bitcoin.opcodes.OP_EQUALVERIFY,
			INTERNAL,
			bitcoin.opcodes.OP_CHECKSIG
		]);
		const HTLC = bitcoin.payments.p2tr({
			internalPubkey: INTERNAL,
			scriptTree: { output: LEAF },
			redeem: { output: LEAF }
		});
		const CONTROL = HTLC.witness![HTLC.witness!.length - 1];
		const INDEX = 1;
		/** The peer's spend of output 1 of the commitment, with this stack before the leaf. */
		const claim = (stack: Buffer[]): bitcoin.Transaction => {
			const tx = new bitcoin.Transaction();
			tx.version = 2;
			tx.addInput(Buffer.from(proof.txid(FORCED)), INDEX);
			tx.addOutput(HTLC.output!, 330);
			tx.setWitness(0, [...stack, LEAF, CONTROL]);
			return tx;
		};
		/** The engine's own sweep of output 1, which lost to the peer's. */
		const LOST: proof.MsgTx = {
			...FORCED,
			txIn: [
				{
					...FORCED.txIn[0],
					prevOut: { hash: proof.txid(FORCED), index: INDEX }
				}
			],
			lockTime: 1
		};
		const data = tapchannelmsg.encodeContractResolution({
			firstLevelSweepPackets: [],
			stxoLeaves: true,
			spenderLeaves: true
		});
		const settle = <T>(promise: Promise<T>): Promise<T | 'still waiting'> =>
			Promise.race([
				promise,
				new Promise<'still waiting'>((resolve) =>
					setTimeout(() => resolve('still waiting'), 3000)
				)
			]);
		/**
		 * A channel closed by the commitment, with the engine's own sweep of
		 * output 1 on record. The output is tracked as the engine tracks an
		 * asset channel's HTLC output: with its payment hash and no script,
		 * unless `script` is given.
		 */
		const closed = (
			outputType: native.chain.OutputType,
			script?: Buffer
		): {
			made: ReturnType<typeof rig>;
			tracked: Record<string, unknown>;
		} => {
			const made = rig();
			const id = made.channelId.toString('hex');
			made.put(`channel/${id}`, {
				version: 1,
				channelId: id,
				fundingKeys: ['none']
			});
			made.seen.broadcast = forced;
			// The commitment's own job is not what these tests are about.
			made.seen.refused = [idOf(FORCED)];
			const tracked = {
				txid: idOf(FORCED),
				outputIndex: INDEX,
				outputType,
				paymentHash: HASH,
				...(script ? { witnessScript: script } : {}),
				sweepTxHex: proof.encodeTx(LOST).toString('hex'),
				auxiliaryData: data
			};
			return { made, tracked };
		};
		/**
		 * The output as the engine reports it once `spender` spent it: only
		 * its own sweep among the attempts, and no `receivedHtlcSpend`, which
		 * it never records for an asset channel's HTLC output.
		 */
		const spentBy = (
			tracked: Record<string, unknown>,
			spender: bitcoin.Transaction
		): Record<string, unknown> => ({
			...tracked,
			status: SPEND_CONFIRMED,
			resolutionTxid: spender.getId(),
			resolutionTxHex: spender.toHex(),
			auxiliarySweepAttempts: {
				[idOf(LOST)]: {
					transaction: tracked.sweepTxHex,
					auxiliaryData: data
				}
			}
		});
		/** The service waits on the engine's sweep of the HTLC, and the engine then reports the output spent by `spender`. */
		const lostTo = async (
			outputType: native.chain.OutputType,
			spender: bitcoin.Transaction,
			script?: Buffer
		): Promise<{
			made: ReturnType<typeof rig>;
			report:
				Awaited<ReturnType<AssetRecoveryService['recover']>> | 'still waiting';
		}> => {
			const { made, tracked } = closed(outputType, script);
			made.seen.tracked = [tracked];
			const waiting = made.service.recover(made.channelId);
			await tick();
			expect(made.jobs().map((job) => [job.txid, job.status])).to.deep.include([
				idOf(LOST),
				'pending'
			]);
			made.seen.tracked = [spentBy(tracked, spender)];
			return { made, report: await settle(waiting) };
		};

		it("takes a spend that reveals the preimage of an HTLC the wallet offered as the peer's claim, and ends the wait for its own timeout", async () => {
			const spender = claim([Buffer.alloc(64, 1), PREIMAGE]);
			const { made, report } = await lostTo(OFFERED_HTLC, spender);
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(
				report.errors
					.filter((e) => e.txid !== idOf(FORCED))
					.map((e) => e.message)
			).to.deep.equal([]);
			expect(report.superseded).to.deep.equal([idOf(LOST)]);
			const stored = new Map(made.jobs().map((job) => [job.txid, job]));
			expect(stored.get(idOf(LOST))).to.include({
				status: 'superseded',
				replacement: spender.getId()
			});
			// Nothing of the peer's claim is the wallet's to recover.
			expect(stored.has(spender.getId())).to.equal(false);
		});

		it("takes a spend without the preimage of an HTLC the wallet received as the peer's timeout, and ends the wait for its own claim", async () => {
			const spender = claim([Buffer.alloc(64, 1)]);
			const { made, report } = await lostTo(RECEIVED_HTLC, spender);
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(
				report.errors
					.filter((e) => e.txid !== idOf(FORCED))
					.map((e) => e.message)
			).to.deep.equal([]);
			expect(report.superseded).to.deep.equal([idOf(LOST)]);
			expect(made.jobs().map((job) => job.txid)).to.not.include(
				spender.getId()
			);
		});

		it("checks the claim against the output's script when the engine keeps one, and takes it only if it spends that script", async () => {
			const spender = claim([Buffer.alloc(64, 1), PREIMAGE]);
			const kept = await lostTo(OFFERED_HTLC, spender, HTLC.output);
			expect(kept.report).to.not.equal('still waiting');
			if (kept.report === 'still waiting') return;
			expect(kept.report.superseded).to.deep.equal([idOf(LOST)]);
			// Another output's script: the claim does not spend it.
			const other = bitcoin.payments.p2tr({
				internalPubkey: INTERNAL,
				scriptTree: {
					output: bitcoin.script.compile([bitcoin.opcodes.OP_TRUE])
				}
			}).output!;
			const { made, tracked } = closed(OFFERED_HTLC, other);
			made.seen.tracked = [spentBy(tracked, spender)];
			const refused = await settle(made.service.recover(made.channelId));
			expect(refused).to.not.equal('still waiting');
			if (refused === 'still waiting') return;
			expect(refused.errors.map((e) => e.message).join('; ')).to.contain(
				'Confirmed asset sweep attempt has no retained proof payload'
			);
			expect(refused.superseded).to.deep.equal([]);
		});

		it("does not take a spend of an HTLC the wallet offered that reveals no preimage as the peer's: only the wallet can spend it so", async () => {
			const spender = claim([Buffer.alloc(64, 1)]);
			const { made, tracked } = closed(OFFERED_HTLC);
			made.seen.tracked = [spentBy(tracked, spender)];
			const report = await settle(made.service.recover(made.channelId));
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(report.errors.map((e) => e.message).join('; ')).to.contain(
				'Confirmed asset sweep attempt has no retained proof payload'
			);
			expect(report.superseded).to.deep.equal([]);
		});

		describe('beside an HTLC of the channel that carries no units', () => {
			const { CONFIRMED } = native.chain.OutputStatus;
			const { TO_LOCAL } = native.chain.OutputType;
			/** Output 2 of the commitment: an HTLC the wallet received that carries no units. */
			const PLAIN = 2;
			const PLAIN_HASH = bitcoin.crypto.sha256(Buffer.alloc(32, 8));
			/** A transaction that spends output `index` of `parent`. */
			const spending = (
				parent: proof.MsgTx,
				index: number,
				lockTime: number
			): proof.MsgTx => ({
				...FORCED,
				txIn: [
					{
						...FORCED.txIn[0],
						prevOut: { hash: proof.txid(parent), index }
					}
				],
				lockTime
			});
			/**
			 * A look at the channel whose tracked outputs are the asset HTLC of
			 * output 1, with the engine's own sweep of it on record, and `plain`.
			 * The chain refuses the waits for the commitment and that sweep, so
			 * the look ends.
			 */
			const looked = async (
				plain: Record<string, unknown>
			): Promise<{
				made: ReturnType<typeof rig>;
				report: Awaited<ReturnType<AssetRecoveryService['recover']>>;
			}> => {
				const { made, tracked } = closed(OFFERED_HTLC);
				made.seen.tracked = [tracked, plain];
				made.seen.refused = [idOf(FORCED), idOf(LOST)];
				const report = await settle(made.service.recover(made.channelId));
				expect(report).to.not.equal('still waiting');
				if (report === 'still waiting') throw new Error('still waiting');
				return { made, report };
			};

			it('skips the second-level output of such an HTLC, which the engine sweeps with no asset side, and handles the asset output beside it', async () => {
				// The wallet's HTLC-success transaction of the plain HTLC, and the
				// engine's sweep of its output.
				const second = spending(FORCED, PLAIN, 2);
				const sweep = spending(second, 0, 3);
				const { made, report } = await looked({
					txid: idOf(second),
					outputIndex: 0,
					outputType: TO_LOCAL,
					isSecondLevelHtlc: true,
					status: CONFIRMED,
					sweepTxHex: proof.encodeTx(sweep).toString('hex')
				});
				// Nothing the look reads failed: what is said is only the waits
				// the chain refuses here.
				expect(
					report.errors
						.filter((e) => e.txid === undefined)
						.map((e) => e.message)
				).to.deep.equal([]);
				const jobs = made.jobs().map((job) => [job.txid, job.kind]);
				expect(jobs).to.deep.include([idOf(LOST), 'sweep']);
				expect(jobs.map(([txid]) => txid)).to.not.include(idOf(sweep));
			});

			it("takes the peer's timeout of such an HTLC the wallet received as the peer's, with no error, and handles the asset output beside it", async () => {
				// The peer took the HTLC back by its timeout: a spend by a script
				// path whose stack holds no preimage.
				const timeout = new bitcoin.Transaction();
				timeout.version = 2;
				timeout.addInput(Buffer.from(proof.txid(FORCED)), PLAIN);
				timeout.addOutput(HTLC.output!, 330);
				timeout.setWitness(0, [Buffer.alloc(64, 1), LEAF, CONTROL]);
				// The HTLC-success transaction the engine signed for it, kept with
				// no asset side, which lost.
				const lost = spending(FORCED, PLAIN, 4);
				const success = proof.encodeTx(lost).toString('hex');
				const successId = idOf(lost);
				for (const seen of ['with', 'without'] as const) {
					const { made, report } = await looked({
						txid: idOf(FORCED),
						outputIndex: PLAIN,
						outputType: RECEIVED_HTLC,
						paymentHash: PLAIN_HASH,
						status: SPEND_CONFIRMED,
						resolutionTxid: timeout.getId(),
						...(seen === 'with' ? { resolutionTxHex: timeout.toHex() } : {}),
						sweepTxHex: success,
						auxiliarySweepAttempts: { [successId]: { transaction: success } }
					});
					expect(
						report.errors
							.filter((e) => e.txid === undefined)
							.map((e) => e.message),
						`${seen} the spend on record`
					).to.deep.equal([]);
					const jobs = made.jobs().map((job) => [job.txid, job.kind]);
					expect(jobs, `${seen} the spend on record`).to.deep.include([
						idOf(LOST),
						'sweep'
					]);
					for (const txid of [timeout.getId(), successId])
						expect(jobs.map(([kept]) => kept)).to.not.include(txid);
				}
			});
		});
	});

	describe("an output of the wallet's own commitment that the peer took with the penalty", () => {
		const { SPEND_CONFIRMED } = native.chain.OutputStatus;
		const { TO_LOCAL, OFFERED_HTLC } = native.chain.OutputType;
		// BIP 341's point with no known discrete log: the engine's to_local
		// has it as its internal key, so it is spent by a leaf only.
		const NUMS = Buffer.from(
			'50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0',
			'hex'
		);
		const key = (seed: number): Buffer =>
			Buffer.from(
				ecc.pointFromScalar(Buffer.alloc(32, seed)) as Uint8Array
			).subarray(1, 33);
		// The engine's two to_local leaves: the wallet's, behind its delay,
		// and the peer's, once the wallet has revoked the commitment.
		const DELAY = bitcoin.script.compile([
			key(2),
			bitcoin.opcodes.OP_CHECKSIG,
			bitcoin.script.number.encode(144),
			bitcoin.opcodes.OP_CHECKSEQUENCEVERIFY,
			bitcoin.opcodes.OP_DROP
		]);
		const REVOKE = bitcoin.script.compile([
			key(2),
			bitcoin.opcodes.OP_DROP,
			key(3),
			bitcoin.opcodes.OP_CHECKSIG
		]);
		const tree: [{ output: Buffer }, { output: Buffer }] = [
			{ output: DELAY },
			{ output: REVOKE }
		];
		const controlFor = (leaf: Buffer): Buffer => {
			const spend = bitcoin.payments.p2tr({
				internalPubkey: NUMS,
				scriptTree: tree,
				redeem: { output: leaf }
			});
			return spend.witness![spend.witness!.length - 1];
		};
		const TO_LOCAL_SCRIPT = bitcoin.payments.p2tr({
			internalPubkey: NUMS,
			scriptTree: tree
		}).output!;
		const INDEX = 2;
		/** A spend of output 2 of the commitment with this witness. */
		const spend = (witness: Buffer[]): bitcoin.Transaction => {
			const tx = new bitcoin.Transaction();
			tx.version = 2;
			tx.addInput(Buffer.from(proof.txid(FORCED)), INDEX);
			tx.addOutput(TO_LOCAL_SCRIPT, 1000);
			tx.setWitness(0, witness);
			return tx;
		};
		/** The engine's own sweep of output 2, built ahead of its delay. */
		const OWN: proof.MsgTx = {
			...FORCED,
			txIn: [
				{
					...FORCED.txIn[0],
					prevOut: { hash: proof.txid(FORCED), index: INDEX }
				}
			],
			lockTime: 1
		};
		const data = tapchannelmsg.encodeContractResolution({
			firstLevelSweepPackets: [],
			stxoLeaves: true,
			spenderLeaves: true
		});
		const settle = <T>(promise: Promise<T>): Promise<T | 'still waiting'> =>
			Promise.race([
				promise,
				new Promise<'still waiting'>((resolve) =>
					setTimeout(() => resolve('still waiting'), 3000)
				)
			]);
		/**
		 * The wallet published its commitment and the engine built its own
		 * sweep of output 2; then the engine reports the output spent by
		 * `spender`, with only its own sweep among the attempts.
		 */
		const takenBy = async (
			outputType: native.chain.OutputType,
			spender: bitcoin.Transaction
		): Promise<{
			made: ReturnType<typeof rig>;
			report:
				Awaited<ReturnType<AssetRecoveryService['recover']>> | 'still waiting';
		}> => {
			const made = rig();
			const id = made.channelId.toString('hex');
			made.put(`channel/${id}`, {
				version: 1,
				channelId: id,
				fundingKeys: ['none']
			});
			made.seen.broadcast = forced;
			// The commitment's own job is not what these tests are about.
			made.seen.refused = [idOf(FORCED)];
			const tracked = {
				txid: idOf(FORCED),
				outputIndex: INDEX,
				outputType,
				sweepTxHex: proof.encodeTx(OWN).toString('hex'),
				auxiliaryData: data
			};
			made.seen.tracked = [tracked];
			const waiting = made.service.recover(made.channelId);
			await tick();
			expect(made.jobs().map((job) => [job.txid, job.status])).to.deep.include([
				idOf(OWN),
				'pending'
			]);
			made.seen.tracked = [
				{
					...tracked,
					status: SPEND_CONFIRMED,
					resolutionTxid: spender.getId(),
					resolutionTxHex: spender.toHex(),
					auxiliarySweepAttempts: {
						[idOf(OWN)]: {
							transaction: tracked.sweepTxHex,
							auxiliaryData: data
						}
					}
				}
			];
			return { made, report: await settle(waiting) };
		};
		const others = (
			report: Awaited<ReturnType<AssetRecoveryService['recover']>>
		): string[] =>
			report.errors
				.filter((e) => e.txid !== idOf(FORCED))
				.map((e) => e.message);

		it("takes a spend of its to_local by the revocation leaf as the peer's penalty, and ends the wait for its own sweep", async () => {
			const penalty = spend([Buffer.alloc(64, 1), REVOKE, controlFor(REVOKE)]);
			const { made, report } = await takenBy(TO_LOCAL, penalty);
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(others(report)).to.deep.equal([]);
			expect(report.superseded).to.deep.equal([idOf(OWN)]);
			const stored = new Map(made.jobs().map((job) => [job.txid, job]));
			expect(stored.get(idOf(OWN))).to.include({
				status: 'superseded',
				replacement: penalty.getId()
			});
			// Nothing of the penalty is the wallet's to recover.
			expect(stored.has(penalty.getId())).to.equal(false);
		});

		it("takes a key-path spend of an HTLC output, whose internal key is the revocation key, as the peer's penalty", async () => {
			const penalty = spend([Buffer.alloc(64, 1)]);
			const { report } = await takenBy(OFFERED_HTLC, penalty);
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(others(report)).to.deep.equal([]);
			expect(report.superseded).to.deep.equal([idOf(OWN)]);
		});

		it("does not take a spend of its to_local by the delay leaf as the peer's: only the wallet can make it, so a payload is missing", async () => {
			const own = spend([Buffer.alloc(64, 1), DELAY, controlFor(DELAY)]);
			const made = rig();
			const id = made.channelId.toString('hex');
			made.put(`channel/${id}`, {
				version: 1,
				channelId: id,
				fundingKeys: ['none']
			});
			made.seen.broadcast = forced;
			made.seen.refused = [idOf(FORCED)];
			made.seen.tracked = [
				{
					txid: idOf(FORCED),
					outputIndex: INDEX,
					outputType: TO_LOCAL,
					sweepTxHex: proof.encodeTx(OWN).toString('hex'),
					auxiliaryData: data,
					status: SPEND_CONFIRMED,
					resolutionTxid: own.getId(),
					resolutionTxHex: own.toHex(),
					auxiliarySweepAttempts: {
						[idOf(OWN)]: {
							transaction: proof.encodeTx(OWN).toString('hex'),
							auxiliaryData: data
						}
					}
				}
			];
			const report = await settle(made.service.recover(made.channelId));
			expect(report).to.not.equal('still waiting');
			if (report === 'still waiting') return;
			expect(report.errors.map((e) => e.message).join('; ')).to.contain(
				'Confirmed asset sweep attempt has no retained proof payload'
			);
			expect(report.superseded).to.deep.equal([]);
		});
	});

	it('waits for no sweep its own time lock keeps out of the next block, says until when instead of an error, and waits for it once the next block can hold it', async () => {
		let tip = 130;
		const waited: string[] = [];
		const made = rig({
			currentHeight: async (): Promise<number> => tip,
			// The commitment confirmed at 120. Nothing else is in a block.
			txBlockHeight: async (txid: Buffer): Promise<number> => {
				if (!txid.equals(proof.txid(FORCED))) throw new Error('unconfirmed');
				return 120;
			},
			waitForConfirmation: async (tx: proof.MsgTx): Promise<never> => {
				waited.push(idOf(tx));
				throw new Error('Confirmation wait timed out');
			}
		});
		const id = made.channelId.toString('hex');
		// The sweep of this wallet's output of the commitment: 144 blocks
		// after the commitment, so from height 264 on.
		const LOCKED: proof.MsgTx = {
			...FORCED,
			version: 2,
			txIn: [
				{
					...FORCED.txIn[0],
					prevOut: { hash: proof.txid(FORCED), index: 0 },
					sequence: 144
				}
			],
			lockTime: 0
		};
		made.put(`channel/${id}`, {
			version: 1,
			channelId: id,
			fundingKeys: ['none']
		});
		made.seen.tracked = [
			{
				txid: idOf(FORCED),
				outputIndex: 0,
				sweepTxHex: proof.encodeTx(LOCKED).toString('hex'),
				auxiliaryData: tapchannelmsg.encodeContractResolution({
					firstLevelSweepPackets: [],
					stxoLeaves: true,
					spenderLeaves: true
				})
			}
		];
		const report = await made.service.recover(made.channelId);
		expect(report.waiting).to.deep.equal([{ txid: idOf(LOCKED), height: 264 }]);
		expect(report.pending).to.deep.equal([idOf(LOCKED)]);
		expect(report.errors).to.deep.equal([]);
		expect(made.errors).to.deep.equal([]);
		expect(waited).to.deep.equal([]);
		expect(made.jobs()[0]).to.include({ status: 'pending', waitingUntil: 264 });
		expect(made.service.waits()).to.deep.equal(new Map([[id, 264]]));
		expect(made.service.statuses().get(id)).to.equal('pending');
		// Two blocks short: the next block still cannot hold it.
		tip = 262;
		const again = await made.service.recover(made.channelId);
		expect(again.waiting).to.deep.equal([{ txid: idOf(LOCKED), height: 264 }]);
		expect(again.errors).to.deep.equal([]);
		expect(waited).to.deep.equal([]);
		// One block short: the next block can hold it, and it is waited for
		// as before, its end said as before.
		tip = 263;
		const ready = await made.service.recover(made.channelId);
		expect(ready.waiting).to.deep.equal([]);
		expect(waited).to.deep.equal([idOf(LOCKED)]);
		expect(ready.errors.map((error) => error.message)).to.deep.equal([
			'Confirmation wait timed out'
		]);
		expect(made.jobs()[0]).to.not.have.property('waitingUntil');
		expect(made.service.waits().size).to.equal(0);
	});

	it('waits as before when the height cannot be told: no lock in blocks, a parent the chain does not place, a chain without its height', async () => {
		const unlocked = (sequence: number, version = 2): proof.MsgTx => ({
			...FORCED,
			version,
			txIn: [
				{
					...FORCED.txIn[0],
					prevOut: { hash: proof.txid(FORCED), index: 0 },
					sequence
				}
			],
			lockTime: 0
		});
		for (const [label, sweep, more] of [
			['a lock in seconds', unlocked(0x00400000 | 144), {}],
			['no lock at all', unlocked(0xffffffff), {}],
			['a version 1 transaction', unlocked(144, 1), {}],
			[
				'a parent not in a block',
				unlocked(144),
				{
					txBlockHeight: async (): Promise<never> => {
						throw new Error('unconfirmed');
					}
				}
			],
			[
				'a chain without its height',
				unlocked(144),
				{
					currentHeight: async (): Promise<never> => {
						throw new Error('no answer');
					}
				}
			]
		] as const) {
			const waited: string[] = [];
			const made = rig({
				currentHeight: async (): Promise<number> => 130,
				txBlockHeight: async (): Promise<number> => 120,
				waitForConfirmation: async (tx: proof.MsgTx): Promise<never> => {
					waited.push(idOf(tx));
					throw new Error('Confirmation wait timed out');
				},
				...more
			});
			const id = made.channelId.toString('hex');
			made.put(`channel/${id}`, {
				version: 1,
				channelId: id,
				fundingKeys: ['none']
			});
			made.seen.tracked = [
				{
					txid: idOf(FORCED),
					outputIndex: 0,
					sweepTxHex: proof.encodeTx(sweep).toString('hex'),
					auxiliaryData: tapchannelmsg.encodeContractResolution({
						firstLevelSweepPackets: [],
						stxoLeaves: true,
						spenderLeaves: true
					})
				}
			];
			const report = await made.service.recover(made.channelId);
			expect(report.waiting, label).to.deep.equal([]);
			expect(waited, label).to.deep.equal([idOf(sweep)]);
		}
		// A lock time in heights keeps a sweep out until the block after it.
		const waited: string[] = [];
		const made = rig({
			currentHeight: async (): Promise<number> => 130,
			waitForConfirmation: async (tx: proof.MsgTx): Promise<never> => {
				waited.push(idOf(tx));
				throw new Error('Confirmation wait timed out');
			}
		});
		const id = made.channelId.toString('hex');
		const timed: proof.MsgTx = {
			...unlocked(0xfffffffe),
			lockTime: 200
		};
		made.put(`channel/${id}`, {
			version: 1,
			channelId: id,
			fundingKeys: ['none']
		});
		made.seen.tracked = [
			{
				txid: idOf(FORCED),
				outputIndex: 0,
				sweepTxHex: proof.encodeTx(timed).toString('hex'),
				auxiliaryData: tapchannelmsg.encodeContractResolution({
					firstLevelSweepPackets: [],
					stxoLeaves: true,
					spenderLeaves: true
				})
			}
		];
		expect((await made.service.recover(made.channelId)).waiting).to.deep.equal([
			{ txid: idOf(timed), height: 201 }
		]);
		expect(waited).to.deep.equal([]);
	});
});

describe('a closed channel whose recovery waits out a time lock, as the service lists it', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it('reads recoveryWaitsUntil, the lowest height its pending transactions wait for, and nothing once none waits', () => {
		const started = startedService();
		const { channel } = payable(started, 25n);
		const id = channel.info.channelId.toString('hex');
		const job = (txid: string, more: Record<string, unknown>): void =>
			started.store.transaction((tx) =>
				tx.put(
					`${ROWS}job/${id}/${txid}`,
					JSON.stringify({
						version: 1,
						channelId: id,
						txid,
						transaction: '00',
						kind: 'sweep',
						customData: '',
						status: 'pending',
						outputs: [],
						attempts: 0,
						...more
					})
				)
			);
		expect(started.service.channels()[0]).to.not.have.property(
			'recoveryWaitsUntil'
		);
		job(hexId(1), { waitingUntil: 300 });
		job(hexId(2), { waitingUntil: 264 });
		job(hexId(3), {});
		expect(started.service.channels()[0]).to.include({
			recovery: 'pending',
			recoveryWaitsUntil: 264
		});
		job(hexId(2), { status: 'complete', waitingUntil: 264 });
		job(hexId(1), {});
		expect(started.service.channels()[0]).to.not.have.property(
			'recoveryWaitsUntil'
		);
	});
});
