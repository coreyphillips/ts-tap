import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { lightning, proof } from '../../../src';
import type { DualRecoveryLocator } from '../src/lightning-dual-backup';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import {
	payoutReceiptBytes,
	payoutReceiptKey
} from '../src/lightning-dual-payout-receipt';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';

const T3 = 'Recovery receipt differs from the signed terminal payout';
const T4 = 'Recovery receipt differs from the staged payout';
const T5 = 'Invalid HTLC payout outpoint';
const T6 = 'Conflicting retired HTLC payout';
const CONFLICT = 'Conflicting terminal payout recovery receipt';

const channelId = '1f'.repeat(32);
const funding = new Transaction();
funding.version = 2;
funding.addInput(Buffer.alloc(32, 3), 0);
funding.addOutput(Buffer.alloc(34, 5), 2000);
funding.addOutput(Buffer.alloc(34, 6), 354);
const parent = funding.getId();
const base = 'dual-opening/payout/' + channelId + '/' + parent + '/1';
const owner = { channelId } as DualRecoveryLocator;
const p2tr = (fill: number): Buffer =>
	Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, fill)]);
const p2wpkh = (fill: number): Buffer =>
	Buffer.concat([Buffer.of(0x00, 0x14), Buffer.alloc(20, fill)]);

/** A signed claim of the HTLC output, paid by its carrier: one input, one output. */
const plain = (value = 300): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(funding.getHash(), 1, 12);
	tx.setWitness(0, [Buffer.alloc(64, 1), Buffer.alloc(40, 2)]);
	tx.addOutput(p2tr(7), value);
	return tx;
};
/** A signed claim a wallet coin pays: the coin at input 1, the change at output 1. */
const sponsored = (coin: number, signedCoin = true): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(funding.getHash(), 1, 12);
	tx.addInput(Buffer.alloc(32, coin), 0, 0xfffffffd);
	tx.setWitness(0, [Buffer.alloc(64, 2), Buffer.alloc(40, 3)]);
	if (signedCoin) tx.setWitness(1, [Buffer.alloc(71, 4), Buffer.alloc(33, 2)]);
	tx.addOutput(p2tr(8), 354);
	tx.addOutput(p2wpkh(9), 3000 + coin);
	return tx;
};
const record = (tx: Transaction, extra: Partial<PendingPayout> = {}): string =>
	JSON.stringify({
		transaction: tx.toHex(),
		script: { pubKey: '02' + '11'.repeat(32), family: 212, index: 1 },
		anchor: { pubKey: '03' + '22'.repeat(32), family: 212, index: 2 },
		files: [proof.encodeFile(proof.newFile(0)).toString('base64')],
		...extra
	} satisfies PendingPayout);
const receipt = (raw: string): Buffer =>
	payoutReceiptBytes(channelId, parent, 1, JSON.parse(raw) as PendingPayout);

/**
 * A payout wallet whose chain reports nothing confirmed and whose keys are
 * not this device's, so no receipt here verifies: a pure test reaches only
 * the store.
 */
function payouts(
	seed: [string, string][] = [],
	transactionStatus = async (): Promise<'absent'> => 'absent'
): {
	wallet: PayoutWallet;
	store: lightning.MemoryLightningStore;
	rows(): [string, string][];
	put(key: string, value: string): void;
} {
	const store = new lightning.MemoryLightningStore();
	// Rows there before the wallet starts are read by its first loop pass.
	store.transaction((t) => seed.forEach(([k, v]) => t.put(k, v)));
	const host = {
		network: 'testnet',
		chain: {
			transactionStatus,
			verifyHeader: async (): Promise<void> => undefined
		},
		keys: { isLocalKey: async (): Promise<boolean> => false }
	} as unknown as AssetLightningWallet;
	return {
		wallet: new PayoutWallet(host, store, {} as AssetLightningStartOptions),
		store,
		rows: (): [string, string][] =>
			store.transaction((t) =>
				t.keys('').map((k): [string, string] => [k, t.get(k)!])
			),
		put: (key, value): void => store.transaction((t) => t.put(key, value))
	};
}

describe('the wallet host keys a receipt for each HTLC payout', () => {
	it('U0: keys a signed one-input, one-output payout at its outpoint and refuses an unsigned one', () => {
		assert.equal(payoutReceiptKey(channelId, parent, 1, plain()), base);
		const unsigned = plain();
		unsigned.setWitness(0, []);
		assert.throws(() => payoutReceiptKey(channelId, parent, 1, unsigned), {
			message: T3
		});
	});

	it('U1: keys a signed sponsored payout at its outpoint and refuses any other shape', () => {
		assert.equal(payoutReceiptKey(channelId, parent, 1, sponsored(40)), base);
		const shapes: [string, Transaction][] = [];
		shapes.push(['an unsigned coin input', sponsored(40, false)]);
		const htlcUnsigned = sponsored(40);
		htlcUnsigned.setWitness(0, []);
		shapes.push(['an unsigned HTLC input', htlcUnsigned]);
		const taprootChange = sponsored(40);
		taprootChange.outs[1].script = p2tr(9);
		shapes.push(['a P2TR output 1', taprootChange]);
		const three = sponsored(40);
		three.addOutput(p2wpkh(10), 500);
		shapes.push(['three outputs', three]);
		const oneOutput = sponsored(40);
		oneOutput.outs.pop();
		shapes.push(['two inputs with one output', oneOutput]);
		const oneInput = plain();
		oneInput.addOutput(p2wpkh(10), 500);
		shapes.push(['one input with two outputs', oneInput]);
		const elsewhere = sponsored(40);
		elsewhere.ins[0].index = 0;
		shapes.push(['another outpoint', elsewhere]);
		const version = sponsored(40);
		version.version = 1;
		shapes.push(['version 1', version]);
		const none = new Transaction();
		none.version = 2;
		none.addOutput(p2tr(7), 300);
		shapes.push(['no inputs', none]);
		for (const [name, tx] of shapes)
			assert.throws(
				() => payoutReceiptKey(channelId, parent, 1, tx),
				{ message: T3 },
				name
			);
	});

	it('U2: retires the kept payout of one HTLC outpoint under its txid, once, and touches nothing else', async () => {
		const { wallet, rows, put } = payouts();
		try {
			const kept = sponsored(40);
			const others: [string, string][] = [
				[
					'dual-opening/payout/' + channelId + '/' + parent + '/0',
					record(plain())
				],
				[
					'dual-opening/payout/' + channelId + '/' + parent + '/10',
					record(sponsored(41))
				],
				['dual-opening/htlc-child/' + channelId + '/' + kept.getId(), '{}'],
				[
					'dual-opening/payout/' + '2e'.repeat(32) + '/' + parent + '/1',
					record(sponsored(42))
				]
			];
			for (const [k, v] of others) put(k, v);
			put(base, record(kept));
			const before = rows();
			await wallet.retireHtlcPayout(channelId, parent, 1);
			const retired = base + '/' + kept.getId();
			assert.deepEqual(
				rows(),
				[...before.filter(([k]) => k !== base), [retired, record(kept)]].sort(
					([a], [b]) => (a < b ? -1 : 1)
				)
			);
			const moved = rows();
			// Idempotent, and nothing kept is nothing written.
			await wallet.retireHtlcPayout(channelId, parent, 1);
			assert.deepEqual(rows(), moved);
			await wallet.retireHtlcPayout(channelId, parent, 3);
			assert.deepEqual(rows(), moved);
			// Another value already under the txid key is not overwritten.
			const next = sponsored(43);
			put(base, record(next));
			put(base + '/' + next.getId(), record(next, { files: ['AA=='] }));
			const conflicted = rows();
			await assert.rejects(wallet.retireHtlcPayout(channelId, parent, 1), {
				message: T6
			});
			assert.deepEqual(rows(), conflicted);
			for (const [ch, txid, index] of [
				[channelId.toUpperCase(), parent, 1],
				[channelId.slice(2), parent, 1],
				[channelId, parent + '00', 1],
				[channelId, 'zz' + parent.slice(2), 1],
				[channelId, parent, -1],
				[channelId, parent, 1.5],
				[channelId, parent, 0x100000000],
				[channelId, parent, Number.NaN],
				[channelId, parent, '1' as unknown as number],
				[undefined as unknown as string, parent, 1]
			] as [string, string, number][])
				await assert.rejects(
					wallet.retireHtlcPayout(ch, txid, index),
					{ message: T5 },
					String([ch, txid, index])
				);
			assert.deepEqual(rows(), conflicted);
		} finally {
			wallet.close();
		}
	});

	it('U2: leaves a retired payout under its txid when its receipt is restored, and retires nothing on a stopped wallet', async () => {
		const { wallet, rows, put } = payouts();
		try {
			const retired = sponsored(40);
			const row = record(retired, {
				confirmed: { height: 5, header: '00'.repeat(80) }
			});
			put(base + '/' + retired.getId(), row);
			const before = rows();
			await wallet.restoreOutputReceipt(
				owner,
				parent,
				1,
				retired,
				receipt(row)
			);
			assert.deepEqual(rows(), before);
			await wallet.retireHtlcPayout(channelId, parent, 1);
			assert.deepEqual(rows(), before);
			put(base, record(sponsored(41)));
			const kept = rows();
			wallet.close();
			await assert.rejects(wallet.retireHtlcPayout(channelId, parent, 1), {
				message: 'Asset payout wallet stopped'
			});
			await assert.rejects(wallet.retireHtlcPayout(channelId, parent, -1), {
				message: 'Asset payout wallet stopped'
			});
			assert.deepEqual(rows(), kept);
		} finally {
			wallet.close();
		}
	});

	it('U2: waits for the payout loop to read the kept row, and moves nothing once the wallet stops meanwhile', async () => {
		let open = (): void => undefined;
		const gate = new Promise<void>((resolve) => (open = resolve));
		const { wallet, rows } = payouts(
			[[base, record(sponsored(40))]],
			async (): Promise<'absent'> => {
				await gate;
				return 'absent';
			}
		);
		try {
			const before = rows();
			let done = false;
			const retiring = wallet
				.retireHtlcPayout(channelId, parent, 1)
				.finally((): void => void (done = true));
			await new Promise((resolve) => setTimeout(resolve, 20));
			assert.equal(done, false);
			wallet.close();
			open();
			await assert.rejects(retiring, {
				message: 'Asset payout wallet stopped'
			});
			assert.deepEqual(rows(), before);
		} finally {
			wallet.close();
		}
	});

	it('U3: finds the receipt of the kept payout at the base key and of a retired one by its txid', () => {
		const { wallet, store, rows, put } = payouts();
		try {
			const zero = sponsored(40),
				one = sponsored(41),
				other = sponsored(42);
			assert.equal(
				wallet.outputRecoveryReceipt(channelId, parent, 1, zero),
				undefined
			);
			put(base, record(zero));
			assert.deepEqual(
				wallet.outputRecoveryReceipt(channelId, parent, 1, zero),
				receipt(record(zero))
			);
			put(base + '/' + zero.getId(), record(zero));
			put(base, record(one));
			const before = rows();
			assert.deepEqual(
				wallet.outputRecoveryReceipt(channelId, parent, 1, zero),
				receipt(record(zero))
			);
			assert.deepEqual(
				wallet.outputRecoveryReceipt(channelId, parent, 1, one),
				receipt(record(one))
			);
			assert.equal(
				wallet.outputRecoveryReceipt(channelId, parent, 1, other),
				undefined
			);
			assert.deepEqual(rows(), before);
			// Retired, and nothing kept yet.
			store.transaction((t) => t.remove(base));
			const empty = rows();
			assert.deepEqual(
				wallet.outputRecoveryReceipt(channelId, parent, 1, zero),
				receipt(record(zero))
			);
			assert.equal(
				wallet.outputRecoveryReceipt(channelId, parent, 1, other),
				undefined
			);
			assert.deepEqual(rows(), empty);
		} finally {
			wallet.close();
		}
	});

	it('U4: still refuses another one-input payout of an outpoint whose base key holds one', async () => {
		const { wallet, rows, put } = payouts();
		try {
			const kept = plain(),
				other = plain(299);
			assert.notEqual(other.getId(), kept.getId());
			const row = record(kept);
			put(base, row);
			const before = rows();
			assert.throws(
				() => wallet.outputRecoveryReceipt(channelId, parent, 1, other),
				{ message: T4 }
			);
			const forged = JSON.stringify({
				...(JSON.parse(row) as PendingPayout),
				transaction: other.toHex()
			});
			await assert.rejects(
				wallet.restoreOutputReceipt(owner, parent, 1, other, receipt(forged)),
				{ message: CONFLICT }
			);
			assert.deepEqual(rows(), before);
		} finally {
			wallet.close();
		}
	});
});
