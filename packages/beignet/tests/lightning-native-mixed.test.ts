import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { message } from 'beignet/lightning';
import { BeignetNode } from 'beignet/node';
import { BeignetErrorCode } from '@ts-tap/beignet';
import { TapError, tapchannelmsg } from 'ts-tap';
import {
	nativeSpliceCases,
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
		assert(
			!observed.historicalReadFailure('verifySpliceFunding', failure, ctx)
		);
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
		assert(observed.historicalReadFailure('verifySpliceFunding', failure, ctx));
		assert(
			observed.historicalReadFailure('verifySpliceFunding', failure, {
				...ctx,
				currentLock: () => undefined
			})
		);
		assert(!another.historicalReadFailure('verifySpliceFunding', failure, ctx));
		assert(
			!observed.historicalReadFailure(
				'verifySpliceFunding',
				new TapError(BeignetErrorCode.Wallet, '{}'),
				ctx
			)
		);
		assert(!observed.historicalReadFailure('signSpliceFunding', failure, ctx));
		assert(
			!observed.historicalReadFailure('verifySpliceFunding', failure, {
				...ctx,
				fundingTxid: child.txid,
				fundingOutputIndex: child.index
			})
		);
		assert(
			!observed.historicalReadFailure('verifySpliceFunding', failure, {
				...ctx,
				currentLock: () => ({ ...lock, needsReconciliation: true })
			})
		);
		for (const error of [
			new TapError(BeignetErrorCode.Wallet, '{"error":{"code":-1}}'),
			Error('Funding proof root mismatch')
		]) {
			await track(error);
			assert(
				!observed.historicalReadFailure('verifySpliceFunding', error, ctx)
			);
		}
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
