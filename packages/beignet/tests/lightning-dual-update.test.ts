import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { copyUpdateData } from '../src/lightning-dual-update';
import { PeerTransaction } from './lightning-dual-update-fixture';
import { exerciseUpdate } from './lightning-dual-update-world';

describe('joint wallet asset commitment updates', function () {
	this.timeout(60000);
	it('copies canonical transactions from an independent engine without sharing bytes', () => {
		const peer = new PeerTransaction();
		peer.addInput(Buffer.alloc(32, 8), 1);
		peer.addOutput(Buffer.of(0x51), 900);
		peer.setWitness(0, [Buffer.alloc(64, 9)]);
		assert.notEqual(Object.getPrototypeOf(peer), Transaction.prototype);
		const raw = peer.toBuffer();
		const saved = copyUpdateData({ child: peer });
		assert(saved.child instanceof Transaction);
		assert.equal(saved.child.toHex(), raw.toString('hex'));
		peer.outs[0].script.fill(0);
		peer.ins[0].witness[0].fill(0);
		assert.equal(saved.child.toHex(), raw.toString('hex'));
		assert.throws(() => copyUpdateData({ ins: peer.ins, outs: peer.outs }));
		assert.throws(() =>
			copyUpdateData({
				ins: peer.ins,
				outs: peer.outs,
				toBuffer: () => Buffer.concat([raw, Buffer.of(0)])
			})
		);
	});
	it('signs mixed HTLCs for both holders, retains their Bitcoin commitments, then fails and fulfills against the durable prior round', async function () {
		await exerciseUpdate.call(this, false);
	});
	for (const index of [0, 1] as const)
		it(
			'recovers a confirmed HTLC through a presigned child at paired index ' +
				index +
				' on original and restored wallets',
			async function () {
				await exerciseUpdate.call(this, false, index);
			}
		);
	it('requires both original devices to authorize the shared-only Bitcoin splice before settling its pending HTLCs on both funding outputs', async function () {
		await exerciseUpdate.call(this, true);
	});
});
