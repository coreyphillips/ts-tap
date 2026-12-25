import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { lightning } from '../../../src';
import { hex, pack, unpack } from '../src/lightning-dual-funding-data';
import { storeRows } from '../src/lightning-asset-era';
import type { WalletSpliceExitReceipt } from '../src/lightning-dual-splice-exits';
import {
	readSpliceReceipt,
	retainSplice,
	retainedSpliceReceipt,
	spliceExitsAt,
	spliceKey,
	spliceReceiptBytes
} from '../src/lightning-dual-splice-store';

const MiB = 1024 * 1024;
const channelId = hex(Buffer.alloc(32, 0x11)),
	finalDigest = hex(Buffer.alloc(32, 0x22)),
	attempt = Buffer.alloc(32, 0x33);
/**
 * A splice receipt whose two branches each keep a bundle of `bundle` hex
 * characters, as the parent and the candidate keep theirs.
 */
const receiptOf = (bundle: number): WalletSpliceExitReceipt => {
	const branch = (n: number): Record<string, unknown> => ({
		minimumDepth: 2,
		fundingTxid: hex(Buffer.alloc(32, n)),
		outputIndex: 0,
		fundingRoot: hex(Buffer.alloc(32, n + 1)),
		fundingProofs: 'ab'.repeat(bundle / 2),
		localCommitment: '02',
		localProofs: '03',
		remoteCommitment: '04',
		remoteProofs: '05'
	});
	return {
		minimumDepth: 2,
		channelId,
		stateNumber: '2',
		finalDigest,
		priorDigest: hex(Buffer.alloc(32, 0x44)),
		parent: branch(0x50),
		candidate: branch(0x60)
	} as unknown as WalletSpliceExitReceipt;
};
/** A store holding `raw` as the attempt's receipt row, with its pointer. */
const storeWith = (raw: Buffer): lightning.LightningStore => {
	const store = new lightning.MemoryLightningStore();
	retainSplice(store, 'exits/' + channelId + '/' + finalDigest, attempt);
	retainSplice(store, spliceKey(attempt) + 'exits', raw);
	return store;
};
const NONCANONICAL = { message: 'Noncanonical asset opening object' };

describe('splice receipt rows: one codec, no one-object bound (#245)', function () {
	this.timeout(60000);
	it('round trips a 5 MiB receipt through the codec, the store reader and the loader, which the one-object codec refuses', () => {
		const receipt = receiptOf(2.5 * MiB);
		assert.throws(() => pack(receipt), {
			message: 'Asset opening object exceeds limit'
		});
		const raw = spliceReceiptBytes(receipt);
		assert.ok(raw.length > 5 * MiB);
		assert.ok(raw.equals(Buffer.from(JSON.stringify(receipt))));
		assert.throws(() => unpack(raw), {
			message: 'Asset opening object exceeds limit'
		});
		assert.deepEqual(readSpliceReceipt(raw), receipt);
		const store = storeWith(raw);
		assert.deepEqual(retainedSpliceReceipt(store, spliceKey(attempt)), receipt);
		assert.deepEqual(
			spliceExitsAt(storeRows(store), channelId, finalDigest),
			receipt
		);
	});
	it("up to 4 MiB its bytes are pack's, so a replayed retain writes the same row", () => {
		for (const bundle of [64, 2 * MiB - 4096]) {
			const receipt = receiptOf(bundle);
			const raw = spliceReceiptBytes(receipt);
			assert.ok(raw.length <= 4 * MiB);
			assert.ok(raw.equals(pack(receipt)), String(bundle));
			// The row a pack writer kept is the codec's row: keep() takes it again.
			const store = storeWith(pack(receipt));
			retainSplice(store, spliceKey(attempt) + 'exits', raw);
			assert.deepEqual(readSpliceReceipt(pack(receipt)), receipt);
		}
	});
	it('refuses a noncanonical row with the old text, small or past 4 MiB, at the codec, the store reader and the loader', () => {
		for (const bundle of [64, 2.5 * MiB]) {
			const raw = Buffer.from(JSON.stringify(receiptOf(bundle), null, 1));
			assert.throws(() => readSpliceReceipt(raw), NONCANONICAL);
			const store = storeWith(raw);
			assert.throws(
				() => retainedSpliceReceipt(store, spliceKey(attempt)),
				NONCANONICAL
			);
			assert.throws(
				() => spliceExitsAt(storeRows(store), channelId, finalDigest),
				NONCANONICAL
			);
		}
		assert.throws(
			() =>
				retainedSpliceReceipt(
					new lightning.MemoryLightningStore(),
					spliceKey(attempt)
				),
			{ message: 'Missing durable splice record' }
		);
	});
	it('every receipt row is written and read through the codec: no pack( on an exits row, and no readSpliceRecord of an exits key outside it', () => {
		const src = path.join(__dirname, '../src');
		const files = readdirSync(src).filter((f) => f.endsWith('.ts'));
		assert.ok(files.length > 50);
		// An attempt's receipt row is the one key that ends `+ 'exits'`; the
		// pointers are `'exits/'`, and the conversion's parts name theirs by
		// `conversionPartKey`.
		const sites = files.flatMap((f) =>
			[
				...readFileSync(path.join(src, f), 'utf8')
					.replace(/\s+/g, ' ')
					.matchAll(/[^;{}]*\+ 'exits'[^;{}]*/g)
			].map((m) => f + ': ' + m[0].trim())
		);
		const store = 'lightning-dual-splice-store.ts';
		assert.deepEqual(sites.filter((s) => !s.startsWith(store + ':')).sort(), [
			"lightning-dual-splice-exits.ts: retainSplice(store, c.prefix + 'exits', spliceReceiptBytes(receipt))",
			"lightning-dual-splice-live-exits.ts: retainSplice(store, c.prefix + 'exits', spliceReceiptBytes(receipt))"
		]);
		const text = readFileSync(path.join(src, store), 'utf8').replace(
			/\s+/g,
			' '
		);
		assert.equal(sites.filter((s) => s.startsWith(store + ':')).length, 2);
		assert.equal([...text.matchAll(/readSpliceReceipt\(unbytes\(/g)].length, 2);
		assert.doesNotMatch(text, /JSON\.parse\( ?unbytes\(/);
	});
});
