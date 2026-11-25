import { advanceEmptyPayoutBlock } from '../../../examples/lightning-splice-backup';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { message } from 'beignet/lightning';
import { BeignetNode } from 'beignet/node';
import { BeignetChain, BeignetErrorCode } from '@ts-tap/beignet';
import { err, ok, type Wallet } from 'beignet';
import { TapError, tapchannelmsg } from 'ts-tap';
import {
	nativeSpliceCases,
	NativeSplicePolicy,
	refuseUnrelatedWithdrawal,
	startNativeSpliceWhenReady
} from '../../../examples/lightning-asset-splice-regtest';
import { stageNativePeerEngine } from '../../../examples/lightning-native-peer';
import { NativeSpliceObservations } from '../../../examples/lightning-splice-observations';
import {
	checkMixedRecords,
	expectedMixedBalances,
	startNativeMixedResolution
} from '../../../examples/lightning-asset-splice-updates';

describe('native mixed splice receipts', () => {
	it('returns the exact failed historical wallet read to its watcher only after Core observed its successor', async () => {
		const observed = new NativeSpliceObservations(),
			another = new NativeSpliceObservations();
		const input = { txid: '11'.repeat(32), index: 1 },
			child = { txid: '22'.repeat(32), index: 2 };
		const receipt = {
			channelId: '33'.repeat(32),
			finalDigest: '44'.repeat(32),
			fundingTxid: input.txid,
			fundingOutputIndex: input.index,
			blockHash: '55'.repeat(32),
			blockHeight: 120
		};
		const lock = {
			...receipt,
			adopted: true,
			needsReconciliation: false,
			localBlockHash: receipt.blockHash,
			peerFundingTxid: receipt.fundingTxid
		};
		const ctx = { ...receipt, currentLock: (): typeof lock => lock };
		const failure = new TapError(BeignetErrorCode.Wallet, '{}');
		const track = async (e: Error): Promise<void> => {
			await assert.rejects(
				observed.anchorRead(async () => {
					throw e;
				}),
				(actual) => actual === e
			);
		};
		await track(failure);
		observed.adopt(receipt);
		assert(!observed.fundingReadFailure('verifySpliceFunding', failure, ctx));
		assert.throws(
			() =>
				observed.minedSuccessor(receipt.channelId, input, child, [
					{ txid: input.txid, vout: 0 }
				]),
			/outpoint/
		);
		observed.minedSuccessor(receipt.channelId, input, child, [
			{ txid: input.txid, vout: input.index }
		]);
		assert(observed.fundingReadFailure('verifySpliceFunding', failure, ctx));
		assert(
			observed.fundingReadFailure('verifySpliceFunding', failure, {
				...ctx,
				currentLock: () => undefined
			})
		);
		assert(!another.fundingReadFailure('verifySpliceFunding', failure, ctx));
		assert(
			!observed.fundingReadFailure(
				'verifySpliceFunding',
				new TapError(BeignetErrorCode.Wallet, '{}'),
				ctx
			)
		);
		assert(!observed.fundingReadFailure('signSpliceFunding', failure, ctx));
		assert(
			!observed.fundingReadFailure('verifySpliceFunding', failure, {
				...ctx,
				fundingTxid: child.txid,
				fundingOutputIndex: child.index
			})
		);
		assert(
			!observed.fundingReadFailure('verifySpliceFunding', failure, {
				...ctx,
				currentLock: () => ({ ...lock, needsReconciliation: true })
			})
		);
		for (const error of [
			new TapError(BeignetErrorCode.Wallet, '{"error":{"code":-1}}'),
			Error('Funding proof root mismatch')
		]) {
			await track(error);
			assert(!observed.fundingReadFailure('verifySpliceFunding', error, ctx));
		}
	});
	it('returns only a genuine missing transaction response for the exact funding observation to its verifier', async () => {
		const tracker = new NativeSpliceObservations();
		const txid = '18'.repeat(32);
		const outpoint = { hash: Buffer.from(txid, 'hex').reverse(), index: 2 };
		const expected = {
			channelId: '19'.repeat(32),
			finalDigest: '1a'.repeat(32),
			fundingTxid: txid,
			fundingOutputIndex: outpoint.index,
			blockHash: '1b'.repeat(32),
			blockHeight: 111
		};
		const lock = { ...expected, adopted: false, needsReconciliation: false };
		const ctx = { ...expected, currentLock: (): typeof lock => lock };
		const absent = err<never>(
			'ELECTRUM_TRANSACTION_RESPONSE_MISSING',
			'No transaction details'
		);
		const refused = err<never>('ELECTRUM_REJECTED', 'No transaction details');
		let response = absent;
		const chain = new BeignetChain({
			electrum: {
				listUnspentAddressScriptHashes: async (): Promise<unknown> =>
					ok({ utxos: [{ tx_hash: txid, tx_pos: outpoint.index }] })
			},
			fetchTransactionDetails: async (): Promise<typeof absent> => response
		} as unknown as Wallet);
		const read = (): Promise<boolean> =>
			tracker.anchorRead(() =>
				chain.isAnchorUnspent(outpoint, Buffer.alloc(34, 1))
			);
		await assert.rejects(read(), (e: unknown) => {
			assert(e instanceof TapError && e.cause === absent.error);
			assert(tracker.fundingReadFailure('verifySpliceFunding', e, ctx));
			assert(!tracker.fundingReadFailure('signSpliceFunding', e, ctx));
			assert(
				!tracker.fundingReadFailure('verifySpliceFunding', e, {
					...ctx,
					fundingOutputIndex: 3
				})
			);
			assert(
				!tracker.fundingReadFailure('verifySpliceFunding', e, {
					...ctx,
					currentLock: () => ({ ...lock, needsReconciliation: true })
				})
			);
			assert(
				!tracker.fundingReadFailure('verifySpliceFunding', e, {
					...ctx,
					currentLock: () => undefined
				})
			);
			assert(
				!new NativeSpliceObservations().fundingReadFailure(
					'verifySpliceFunding',
					e,
					ctx
				)
			);
			return true;
		});
		response = refused;
		await assert.rejects(
			read(),
			(e: unknown) => !tracker.fundingReadFailure('verifySpliceFunding', e, ctx)
		);
	});
	it('waits for both original chain observations and retries only an unchanged, unwritten mixed resolution', async () => {
		let polls = 0,
			reads = 0,
			calls = 0,
			stamp = 'both released candidates';
		const wait = async (
			_label: string,
			poll: () => boolean | Promise<boolean>
		): Promise<void> => {
			for (let i = 0; i < 5; i++) if (await poll()) return;
			throw Error('expired');
		};
		const absent = Error('Asset update is waiting for verified live funding');
		await startNativeMixedResolution(
			wait,
			() => {
				if (++polls < 3)
					assert.equal(
						reads,
						1,
						'An unready peer should require only the initial authenticated replay'
					);
				return polls >= 3;
			},
			() => {
				reads++;
				return { stamp, ready: true };
			},
			async () => {
				if (++calls === 1) throw absent;
			}
		);
		assert.equal(calls, 2);
		assert.equal(
			reads,
			4,
			'Baseline, two eligible requests, and the exact preflight refusal'
		);
		for (const fault of ['journal', 'pending', 'permanent']) {
			calls = 0;
			await assert.rejects(
				startNativeMixedResolution(
					wait,
					() => true,
					() => ({ stamp, ready: true }),
					async () => {
						calls++;
						if (fault === 'permanent') throw Error('peer refused');
						stamp += fault;
						throw absent;
					}
				),
				fault === 'permanent' ? /peer refused/ : /changed/
			);
			assert.equal(calls, 1);
		}
	});
	it('installs the peer engine with a separate real Electrum connection and subscription registry', () => {
		const dir = mkdtempSync(join(tmpdir(), 'peer-engine-'));
		try {
			const peer = stageNativePeerEngine(dir);
			assert.notEqual(peer.node, BeignetNode);
			const first = createRequire(require.resolve('beignet/node'));
			assert.notEqual(peer.client, first('rn-electrum-client/helpers'));
			assert.equal(
				!!peer.client.getConnectedPeer('bitcoinRegtest')?.host,
				false
			);
			assert.equal(typeof peer.node.create, 'function');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('waits only for an unwritten funding admission after both wallets see the selected parent', async () => {
		const unavailable = Error(
			'Asset splice requires an active, confirmed original wallet funding output'
		);
		const bounded = async (
			_label: string,
			poll: () => boolean | Promise<boolean>
		): Promise<void> => {
			for (let i = 0; i < 4; i++) if (await poll()) return;
			throw Error('funding did not become ready');
		};
		let reads = 0,
			calls = 0,
			begins = 0;
		await startNativeSpliceWhenReady(
			bounded,
			() => ++reads > 1,
			() => begins,
			async () => {
				if (++calls === 1) throw unavailable;
				begins++;
			}
		);
		assert.equal(calls, 2);
		assert.equal(begins, 1);
		for (const fault of ['journal', 'peer', 'permanent']) {
			calls = 0;
			await assert.rejects(
				startNativeSpliceWhenReady(
					bounded,
					() => true,
					() => begins,
					async () => {
						calls++;
						if (fault === 'journal') begins++;
						if (fault === 'peer') throw Error('peer refused');
						throw unavailable;
					}
				),
				fault === 'permanent'
					? /did not become ready/
					: fault === 'peer'
						? /peer refused/
						: /active, confirmed/
			);
			assert.equal(calls, fault === 'permanent' ? 4 : 1);
		}
	});
	it('checks both live parent observations before requesting one unrelated issuance refusal', async () => {
		const channel = '12'.repeat(32),
			foreignId = '11'.repeat(32),
			parent = { txid: '17'.repeat(32), index: 0 },
			unrelated = { txid: '21'.repeat(32), index: 2 };
		for (const fault of [
			'none',
			'duplicate',
			'authorization',
			'stale-retirement',
			'spent'
		]) {
			let polls = 0,
				starts = 0;
			const roles = ['initiator', 'acceptor'] as const;
			const records: { kind: string; field?: string; index?: number }[][] = [
				[],
				[]
			];
			const queries: unknown[][] = [];
			const publicView = {
				channelId: channel,
				fundingTxid: parent.txid,
				fundingOutputIndex: parent.index,
				state: 'NORMAL'
			};
			const sides = roles.map((role, i) => {
				const splicePolicy = new NativeSplicePolicy(role);
				const storage = {
					readAssetSpliceJournal: (): {
						records: (typeof records)[number];
					} => ({ records: records[i] })
				};
				const manager = {
					isAssetSpliceFundingAvailable: (id: string, txid: string): boolean =>
						id === channel && txid === parent.txid && (i === 0 || polls >= 2)
				};
				return {
					role,
					step: (): void => {},
					splicePolicy,
					node: {
						getInfo: (): { nodeId: string } => ({ nodeId: role }),
						listChannels: (): (typeof publicView)[] => [publicView],
						getStorage: (): typeof storage => storage,
						lightningNode: {
							getChannelManager: (): typeof manager => manager,
							startAssetSplice: async (): Promise<void> => {
								assert(
									polls >= 2,
									'receiver has not reverified the adopted parent yet'
								);
								starts++;
								for (const rows of records)
									rows.push(
										{ kind: 'peer-splice', index: 4 },
										{ kind: 'peer-splice-stage', field: 'retired', index: 4 }
									);
								if (fault === 'duplicate')
									records[1].push({ kind: 'peer-splice', index: 5 });
								if (fault === 'authorization')
									records[1].push({ kind: 'splice-authorization-start' });
								if (fault === 'stale-retirement') records[1][1].index = 3;
								const src = splicePolicy;
								assert(
									!src.recordRefusal(
										'prepareSplice',
										Error('unrelated balance backend failure')
									)
								);
								assert(
									!src.recordChannelRefusal(
										Buffer.from(channel, 'hex'),
										'Asset splice requires an active, confirmed original wallet funding output'
									)
								);
								assert(
									src.recordChannelRefusal(
										Buffer.from(channel, 'hex'),
										'Invalid owner or per-issuance splice movement'
									)
								);
							}
						}
					}
				};
			});
			const wait = async (
				_name: string,
				poll: () => boolean | Promise<boolean>
			): Promise<void> => {
				for (let n = 0; n < 4; n++) {
					++polls;
					if (await poll()) return;
				}
				throw Error('Requested condition timed out');
			};
			const rpc = async <T>(
				method: string,
				args: unknown[] = []
			): Promise<T> => {
				queries.push([method, ...args]);
				return (
					method === 'gettxspendingprevout'
						? [parent, unrelated].map((p) => ({ txid: p.txid, vout: p.index }))
						: fault === 'spent' && args[0] === unrelated.txid
							? null
							: { confirmations: 3 }
				) as T;
			};
			const run = refuseUnrelatedWithdrawal(
				sides as unknown as Parameters<typeof refuseUnrelatedWithdrawal>[0],
				channel,
				foreignId,
				parent,
				wait,
				unrelated,
				rpc
			);
			if (fault === 'none') {
				await run;
				assert.deepEqual(queries, [
					[
						'gettxspendingprevout',
						[
							{ txid: parent.txid, vout: parent.index },
							{ txid: unrelated.txid, vout: unrelated.index }
						]
					],
					['gettxout', parent.txid, parent.index],
					['gettxout', unrelated.txid, unrelated.index]
				]);
			} else
				await assert.rejects(
					run,
					fault === 'duplicate'
						? /single splice attempt/
						: fault === 'authorization'
							? /authorized/
							: fault === 'stale-retirement'
								? /timed out/
								: /unspent/
				);
			assert.equal(starts, 1);
		}
	});
	it('exercises the reorg and peer restart at state zero and updates a healthy confirmed deposit in the mixed run', () => {
		assert.deepEqual(nativeSpliceCases(false), [
			{ move: 'deposit', exercise: 'reorg' },
			{ move: 'withdrawal', exercise: 'restart' },
			{ move: 'bitcoin' }
		]);
		assert.deepEqual(nativeSpliceCases(true), [
			{ move: 'deposit' },
			{ move: 'bitcoin', exercise: 'mixed' }
		]);
	});
	const a = { txid: 'ab'.repeat(32), index: 1 },
		b = { txid: 'cd'.repeat(32), index: 0 },
		id = '12'.repeat(32),
		base = {
			funding: a,
			sats: { initiator: 50000n, acceptor: 30000n },
			units: { initiator: 50n, acceptor: 30n }
		};
	it('accounts for the failed plain amount and fulfilled units independently', () => {
		assert.deepEqual(expectedMixedBalances(base, 'held'), {
			sats: { initiator: 43000n, acceptor: 30000n },
			units: { initiator: 43n, acceptor: 30n }
		});
		assert.deepEqual(expectedMixedBalances(base, 'resolved'), {
			sats: { initiator: 46000n, acceptor: 34000n },
			units: { initiator: 43n, acceptor: 37n }
		});
		assert.equal(base.units.initiator, 50n);
	});
	it('checks the per-funding Bitcoin and per-issuance child records, including the empty slot', () => {
		const wire = (
			txid: string,
			bitcoinCount: number,
			partials: tapchannelmsg.AssetSig[][]
		): Buffer =>
			message.encodeCommitmentSignedMessage({
				channelId: Buffer.alloc(32, 33),
				signature: Buffer.alloc(64),
				fundingTxid: Buffer.from(txid, 'hex').reverse(),
				htlcSignatures: Array.from({ length: bitcoinCount }, () =>
					Buffer.alloc(64, 5)
				),
				customRecords: new Map([
					[65537n, tapchannelmsg.encodeHtlcPartialSigs(partials)]
				])
			});
		const sig = {
			assetId: Buffer.from(id, 'hex'),
			signature: Buffer.alloc(64, 6),
			sigHashType: 0x83
		};
		const left = wire(a.txid, 2, [[], [sig]]),
			right = wire(b.txid, 2, [[sig], []]);
		checkMixedRecords([left, right], [a, b], id, true);
		assert.throws(() => checkMixedRecords([left, left], [a, b], id, true));
		assert.throws(() =>
			checkMixedRecords([wire(a.txid, 2, [[sig]]), right], [a, b], id, true)
		);
		assert.throws(() =>
			checkMixedRecords([left, wire(b.txid, 0, [[sig], []])], [a, b], id, true)
		);
		assert.throws(() =>
			checkMixedRecords([left, right], [a, b], '34'.repeat(32), true)
		);
		checkMixedRecords(
			[wire(a.txid, 0, []), wire(b.txid, 0, [])],
			[a, b],
			id,
			false
		);
	});
});

describe('native payout block advancement', () => {
	const close = '15'.repeat(32),
		payout = '16'.repeat(32);
	const tip = '17'.repeat(32),
		block = '18'.repeat(32);
	const address = 'bcrt1qfixture';
	const coinbase = { txid: '19'.repeat(32), vin: [{ coinbase: '0101' }] };
	function fixture(
		options: {
			chain?: string;
			payoutDepth?: number;
			extraTx?: boolean;
			parent?: string;
			height?: number;
			closeDepth?: number;
		} = {}
	) {
		const generated: unknown[][] = [],
			checked: unknown[][] = [];
		async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
			let result: unknown;
			switch (method) {
				case 'getblockchaininfo':
					result = {
						chain: options.chain ?? 'regtest',
						blocks: 120,
						bestblockhash: tip
					};
					break;
				case 'getrawtransaction':
					assert.deepEqual(params, [close, true]);
					result = { txid: close, confirmations: options.closeDepth ?? 3 };
					break;
				case 'gettxout':
					checked.push(params);
					assert.deepEqual(params, [payout, 0, true]);
					result =
						options.payoutDepth === undefined
							? null
							: { confirmations: options.payoutDepth };
					break;
				case 'getnewaddress':
					assert.deepEqual(params, []);
					result = address;
					break;
				case 'generateblock':
					generated.push(params);
					assert.deepEqual(params, [address, []]);
					result = { hash: block };
					break;
				case 'getblock':
					assert.deepEqual(params, [block, 2]);
					result = {
						hash: block,
						previousblockhash: options.parent ?? tip,
						height: options.height ?? 121,
						tx: options.extraTx
							? [coinbase, { vin: [{ txid: close, vout: 2 }] }]
							: [coinbase]
					};
					break;
				default:
					throw Error('Unexpected Bitcoin RPC ' + method);
			}
			return result as T;
		}
		return { rpc, generated, checked };
	}
	it('generates a coinbase-only successor to the confirmed close on regtest', async () => {
		for (const signed of [undefined, payout]) {
			const { rpc, generated, checked } = fixture();
			const result = await advanceEmptyPayoutBlock(rpc, close, signed);
			assert.deepEqual(result, { hash: block, height: 121 });
			assert.deepEqual(generated, [[address, []]]);
			assert.equal(checked.length, signed ? 1 : 0);
		}
	});
	it('preserves a payout present in the mempool or confirmed on chain', async () => {
		for (const payoutDepth of [0, 5]) {
			const { rpc, generated, checked } = fixture({ payoutDepth });
			assert.equal(
				await advanceEmptyPayoutBlock(rpc, close, payout),
				undefined
			);
			assert.deepEqual(checked, [[payout, 0, true]]);
			assert.deepEqual(generated, []);
		}
	});
	it('refuses a different network and a close without confirmations before generating a block', async () => {
		for (const options of [{ chain: 'main' }, { closeDepth: 0 }]) {
			const { rpc, generated } = fixture(options);
			await assert.rejects(advanceEmptyPayoutBlock(rpc, close, payout));
			assert.deepEqual(generated, []);
		}
	});
	it('rejects a nonempty block, a competing parent and an unexpected height', async () => {
		for (const options of [
			{ extraTx: true },
			{ parent: '21'.repeat(32) },
			{ height: 122 }
		]) {
			const { rpc, generated } = fixture(options);
			await assert.rejects(advanceEmptyPayoutBlock(rpc, close));
			assert.deepEqual(generated, [[address, []]]);
		}
	});
});
