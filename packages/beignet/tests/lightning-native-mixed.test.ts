import assert from 'node:assert/strict';
import { message } from 'beignet/lightning';
import { tapchannelmsg } from 'ts-tap';
import { nativeSpliceCases } from '../../../examples/lightning-asset-splice-regtest';
import {
	checkMixedRecords,
	expectedMixedBalances
} from '../../../examples/lightning-asset-splice-updates';

describe('native mixed splice receipts', () => {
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
		) =>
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
