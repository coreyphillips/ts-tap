import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as ecc from '@bitcoinerlab/secp256k1';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { asset, lightning, proof, tapgarden } from '../../../src';
import type { PendingPayout } from '../src/lightning-dual-payout';
import {
	payoutReceiptBytes,
	payoutReceiptKey
} from '../src/lightning-dual-payout-receipt';
import type { IAssetOpeningHtlcPayout } from '../src/lightning-engine';
import {
	clearPayoutRows,
	engineClaims,
	importingService,
	mine,
	payoutRows,
	plainClaim,
	restoredStore,
	sponsoredClaim,
	type HtlcWorld,
	type SponsoredClaim
} from './lightning-dual-htlc-recovery-fixture';
import { exerciseUpdate } from './lightning-dual-update-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve.
initEccLib(ecc);

const T1 = 'Invalid HTLC recovery funding, input or output';
const T2 = 'Stored HTLC sweep differs from the observed spend';
const T4 = 'Recovery receipt differs from the staged payout';
/** The paired index 0 world's plain delayed payout and its record (contract section 0). */
const GOLDEN = {
	payout: '355c9cac1a57817213b89348e7c463a180c9954badbe659f1cd48936939d8f50',
	record: 'a1be1c47b1898fb1f266d7b11d18a52675f8ec59d63e4e2c5dccb48aeb3db0ec'
};
const sha256 = (s: string): string =>
	createHash('sha256').update(s).digest('hex');
const unexpected = (): never => {
	throw Error('Unexpected sweep signature');
};
const p2tr = (fill: number): Buffer =>
	Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, fill)]);

/** Every row of `store`, to show a call wrote nothing. */
const snapshot = (store: lightning.LightningStore): [string, string][] =>
	store.transaction((t) =>
		t.keys('').map((k): [string, string] => [k, t.get(k)!])
	);
const row = (store: lightning.LightningStore, key: string): PendingPayout =>
	JSON.parse(store.transaction((t) => t.get(key))!) as PendingPayout;
const anchors = (p: PendingPayout): Buffer[] =>
	p.files.map((f) =>
		proof.encodeTx(
			proof.fileLastProof(proof.decodeFile(Buffer.from(f, 'base64'))).anchorTx
		)
	);
const coordinates = (w: HtlcWorld): [string, string, number] => [
	w.round.channelId,
	w.child.getId(),
	w.pairedIndex
];
const receiptOf = (w: HtlcWorld, payout: Transaction): Buffer | undefined =>
	w.service.outputRecoveryReceipt(...coordinates(w), payout);
const tick = (ms = 0): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` in the paired index 0 world once its child confirms, then lets
 * the world finish its own plain claim. Pending where the world is.
 */
async function inWorld(
	context: Mocha.Context,
	fn: (w: HtlcWorld) => Promise<void>
): Promise<void> {
	let ran = false;
	await exerciseUpdate.call(context, false, 0, async (w): Promise<void> => {
		try {
			await fn(w);
			ran = true;
		} finally {
			clearPayoutRows(w);
		}
	});
	assert(ran, 'the world never reached its child');
}

/** Builds, keeps and signs one sponsored claim, and takes its first receipt. */
async function keptClaim(
	w: HtlcWorld,
	coinKey: number,
	value: number
): Promise<{
	claim: SponsoredClaim;
	payout: Transaction;
	signed: Transaction;
	receipt: Buffer;
}> {
	const claim = sponsoredClaim(w, coinKey, value);
	const payout = (await w.service.recoverHtlc(claim.ctx))!;
	const signed = claim.sign(payout);
	const receipt = receiptOf(w, signed);
	assert(receipt);
	return { claim, payout, signed, receipt };
}

describe('the wallet host claims an asset HTLC a wallet coin pays', function () {
	this.timeout(60000);

	it('G1: keeps an unsponsored delayed claim, its record and its receipt byte for byte', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const { ctx, calls } = plainClaim(w);
			const payout = (await w.service.recoverHtlc(ctx))!;
			const { base, keys } = payoutRows(w);
			const held = w.store.transaction((t) => t.get(base))!;
			assert.equal(calls.length, 1);
			assert.equal(sha256(payout.toHex()), GOLDEN.payout);
			assert.equal(sha256(held), GOLDEN.record);
			assert.deepEqual(keys, [base]);
			assert.equal(payoutReceiptKey(...coordinates(w), payout), base);
			const first = receiptOf(w, payout),
				second = receiptOf(w, payout);
			assert(first && second);
			assert.deepEqual(second, first);
			assert.deepEqual(
				first,
				payoutReceiptBytes(...coordinates(w), JSON.parse(held))
			);
			assert.equal(
				w.store.transaction((t) => t.get(base)),
				held
			);
		});
	});

	it('C1: commits the units to output 0, the carrier whole, and keeps the coin and change unsigned as given', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const claim = sponsoredClaim(w, 40, 5000);
			const carrier = w.child.outs[w.pairedIndex];
			const payout = (await w.service.recoverHtlc(claim.ctx))!;
			assert.equal(payout.ins.length, 2);
			assert.equal(payout.outs.length, 2);
			assert.equal(payout.outs[0].value, carrier.value);
			assert.equal(payout.outs[0].script.length, 34);
			assert.deepEqual(
				payout.outs[0].script.subarray(0, 2),
				Buffer.of(0x51, 32)
			);
			assert.deepEqual(payout.ins[1].hash, claim.coin.hash);
			assert.equal(payout.ins[1].index, claim.coin.index);
			assert.equal(payout.ins[1].sequence, claim.coin.sequence);
			assert.equal(payout.ins[1].script.length, 0);
			assert.deepEqual(payout.ins[1].witness, []);
			assert.deepEqual(payout.outs[1].script, claim.change.script);
			assert.equal(payout.outs[1].value, claim.change.value);
			assert.equal(claim.calls.length, 1);
			const seen = claim.calls[0];
			assert.equal(seen.ins.length, 2);
			assert.equal(seen.outs.length, 2);
			assert.deepEqual(seen.outs[0].script, payout.outs[0].script);
			assert.deepEqual(seen.ins[1].witness, []);
			assert.deepEqual(payout.ins[0].witness, claim.witness);
			// The units are committed to output 0 alone: the record's proof
			// verifies there once the payout is mined.
			const { base } = payoutRows(w);
			const held = row(w.store, base);
			assert.equal(held.transaction, payout.toHex());
			const files = held.files.map((f) =>
				proof.decodeFile(Buffer.from(f, 'base64'))
			);
			assert.equal(files.length, 1);
			await mine(w, payout);
			await tapgarden.refreshChainInclusion(w.wallet.chain, { files }, 1);
			const v = await proof.verifyFile(
				files[0],
				w.opening.verification.context
			);
			assert.deepEqual(v.outPoint, { hash: payout.getHash(), index: 0 });
			assert.equal(v.asset.amount, 70n);
			assert.deepEqual(asset.assetId(v.asset), w.opening.idA);
			const engine = engineClaims();
			if (engine) {
				const template = new Transaction();
				template.version = 2;
				template.addInput(
					w.child.getHash(),
					w.pairedIndex,
					claim.ctx.transaction.ins[0].sequence
				);
				template.setWitness(0, [
					Buffer.alloc(64),
					w.keys.leaf.script,
					w.keys.controlBlock
				]);
				template.addOutput(Buffer.of(0x51), carrier.value);
				const fee = {
					inputs: [{ ...claim.coin, value: Number(claim.coin.value) }],
					change: claim.change
				};
				const bitcoin = engine.bitcoin.assetHtlcSweepSigner(
					template,
					carrier,
					w.keys.delayed,
					w.keys.leaf,
					fee
				);
				assert.equal(bitcoin.accepts(payout), true);
			}
		});
	});

	it('C2: refuses any other shape of a sponsored claim, and fee inputs on a child, before signing or storing', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const breaks: [string, (c: SponsoredClaim) => void][] = [
				['an empty feeInputs', (c): void => void (c.ctx.feeInputs = [])],
				[
					'an input count',
					(c): void =>
						void c.ctx.transaction.addInput(Buffer.alloc(32, 77), 0, 0xfffffffd)
				],
				['an outpoint', (c): void => void (c.ctx.transaction.ins[1].index = 1)],
				[
					'another coin txid',
					(c): void =>
						void (c.ctx.transaction.ins[1].hash = Buffer.alloc(32, 79))
				],
				[
					'a sequence',
					(c): void => void (c.ctx.transaction.ins[1].sequence = 0xffffffff)
				],
				[
					'a scriptSig',
					(c): void => void (c.ctx.transaction.ins[1].script = Buffer.of(0))
				],
				[
					'a witness',
					(c): void => c.ctx.transaction.setWitness(1, [Buffer.alloc(72)])
				],
				[
					'a P2TR coin',
					(c): void => void (c.ctx.feeInputs![0].script = p2tr(3))
				],
				[
					'a coin value that is not a bigint',
					(c): void =>
						void (c.ctx.feeInputs![0].value = 5000 as unknown as bigint)
				],
				[
					'a duplicate outpoint',
					(c): void => {
						const coin = c.ctx.feeInputs![0];
						c.ctx.transaction.addInput(coin.hash, coin.index, coin.sequence);
						c.ctx.feeInputs!.push({ ...coin });
					}
				],
				[
					'the HTLC outpoint as a coin',
					(c): void => {
						const first = c.ctx.transaction.ins[0];
						c.ctx.transaction.ins[1].hash = first.hash;
						c.ctx.transaction.ins[1].index = first.index;
						c.ctx.feeInputs![0].hash = first.hash;
						c.ctx.feeInputs![0].index = first.index;
					}
				],
				[
					'a carrier less 1 sat',
					(c): void => void c.ctx.transaction.outs[0].value--
				],
				[
					'a P2TR change',
					(c): void => void (c.ctx.transaction.outs[1].script = p2tr(4))
				],
				[
					'the change equal to the coins',
					(c): void => void (c.ctx.transaction.outs[1].value = 5000)
				],
				[
					'three outputs',
					(c): void => void c.ctx.transaction.addOutput(c.change.script, 1)
				],
				[
					'feeInputs that is not an array',
					(c): void =>
						void (c.ctx.feeInputs = null as unknown as typeof c.ctx.feeInputs)
				],
				[
					'a zero-value coin beside another',
					(c): void => {
						const coin = {
							...c.ctx.feeInputs![0],
							hash: Buffer.alloc(32, 78),
							value: 0n
						};
						c.ctx.transaction.addInput(coin.hash, coin.index, coin.sequence);
						c.ctx.feeInputs!.push(coin);
					}
				]
			];
			for (const [name, breakIt] of breaks) {
				const claim = sponsoredClaim(w, 40, 5000);
				breakIt(claim);
				const before = snapshot(w.store);
				await assert.rejects(
					w.service.recoverHtlc(claim.ctx),
					{ message: T1 },
					name
				);
				assert.deepEqual(snapshot(w.store), before, name);
				assert.equal(claim.calls.length, 0, name);
			}
			const coin = sponsoredClaim(w, 40, 5000).coin;
			let childSignatures = 0;
			const child: IAssetOpeningHtlcPayout = {
				...w.context,
				feeInputs: [coin],
				signSweep(tx: Transaction): Buffer[] {
					childSignatures++;
					return w.context.signSweep(tx);
				}
			};
			const before = snapshot(w.store);
			await assert.rejects(w.service.recoverHtlc(child), { message: T1 });
			assert.deepEqual(snapshot(w.store), before);
			assert.equal(childSignatures, 0);
		});
	});

	it('C3: returns the kept sponsored payout with its coin input unsigned, and refuses another coin', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const claim = sponsoredClaim(w, 40, 5000);
			const payout = (await w.service.recoverHtlc(claim.ctx))!;
			const again = (await w.service.recoverHtlc({
				...claim.ctx,
				signSweep: unexpected
			}))!;
			assert.equal(again.toHex(), payout.toHex());
			const signed = claim.sign(payout);
			assert(receiptOf(w, signed));
			const { base } = payoutRows(w);
			assert.equal(row(w.store, base).transaction, signed.toHex());
			const kept = (await w.service.recoverHtlc({
				...claim.ctx,
				signSweep: unexpected
			}))!;
			assert.equal(kept.getId(), payout.getId());
			assert.deepEqual(kept.ins[1].witness, []);
			assert.deepEqual(kept.ins[0].witness, signed.ins[0].witness);
			assert.equal(kept.toHex(), payout.toHex());
			assert.equal(claim.calls.length, 1);
			const other = sponsoredClaim(w, 42, 6000);
			// The same coin with another change, or at another sequence.
			const changed = sponsoredClaim(w, 40, 5000);
			changed.ctx.transaction.outs[1].value--;
			const resequenced = sponsoredClaim(w, 40, 5000);
			resequenced.ctx.transaction.ins[1].sequence = 0xfffffffe;
			resequenced.ctx.feeInputs![0].sequence = 0xfffffffe;
			const before = snapshot(w.store);
			for (const claimed of [other, changed, resequenced]) {
				await assert.rejects(w.service.recoverHtlc(claimed.ctx), {
					message: T2
				});
				assert.equal(claimed.calls.length, 0);
			}
			assert.deepEqual(snapshot(w.store), before);
		});
	});

	it('C4: returns a one-input payout kept by a plain call to a call with fee inputs', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const plain = plainClaim(w);
			const payout = (await w.service.recoverHtlc(plain.ctx))!;
			assert.equal(payout.ins.length, 1);
			const claim = sponsoredClaim(w, 40, 5000);
			const kept = (await w.service.recoverHtlc(claim.ctx))!;
			assert.equal(kept.toHex(), payout.toHex());
			assert.equal(claim.calls.length, 0);
			assert.equal(plain.calls.length, 1);
		});
	});

	it('C5: rewrites the staged record with the signed payout at its first receipt, and imports that payout', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const claim = sponsoredClaim(w, 40, 5000);
			const payout = (await w.service.recoverHtlc(claim.ctx))!;
			const { base } = payoutRows(w);
			const staged = w.store.transaction((t) => t.get(base))!;
			assert.equal(row(w.store, base).transaction, payout.toHex());
			const signed = claim.sign(payout);
			assert.equal(signed.getId(), payout.getId());
			const first = receiptOf(w, signed);
			assert(first);
			const rewritten = row(w.store, base);
			assert.equal(rewritten.transaction, signed.toHex());
			assert.deepEqual(anchors(rewritten), [signed.toBuffer()]);
			assert.deepEqual(first, payoutReceiptBytes(...coordinates(w), rewritten));
			// A second receipt of the same bytes writes nothing.
			const before = snapshot(w.store);
			assert.deepEqual(receiptOf(w, signed), first);
			assert.deepEqual(snapshot(w.store), before);
			// Another HTLC input witness is not this payout.
			const forged = Transaction.fromBuffer(signed.toBuffer());
			const sig = Buffer.from(forged.ins[0].witness[0]);
			sig[5] ^= 1;
			forged.setWitness(0, [sig, ...forged.ins[0].witness.slice(1)]);
			assert.equal(forged.getId(), signed.getId());
			assert.throws(() => receiptOf(w, forged), { message: T4 });
			assert.deepEqual(snapshot(w.store), before);
			// The wallet signed again after the engine lost its slot write:
			// the last signed form is the one the engine keeps.
			const resigned = claim.sign(payout, Buffer.alloc(32, 9));
			assert.equal(resigned.getId(), signed.getId());
			assert.notDeepEqual(resigned.ins[1].witness, signed.ins[1].witness);
			const second = receiptOf(w, resigned);
			assert(second);
			assert.notDeepEqual(second, first);
			const latest = row(w.store, base);
			assert.equal(latest.transaction, resigned.toHex());
			assert.deepEqual(anchors(latest), [resigned.toBuffer()]);
			assert.deepEqual(second, payoutReceiptBytes(...coordinates(w), latest));
			await mine(w, resigned);
			// A store whose row is still the staged form takes the receipt.
			const rolledBack = restoredStore(w);
			const back = importingService(w, rolledBack);
			try {
				rolledBack.transaction((t) => t.put(base, staged));
				await back.service.restoreOutputReceipt(
					...coordinates(w),
					resigned,
					second
				);
				const taken = row(rolledBack, base);
				assert.equal(taken.transaction, resigned.toHex());
				assert(taken.confirmed);
				assert.deepEqual(payoutReceiptBytes(...coordinates(w), taken), second);
				assert.equal(back.imported.length, 1);
				assert.deepEqual(
					proof.encodeTx(back.imported[0].anchorTx),
					resigned.toBuffer()
				);
			} finally {
				back.service.close();
			}
			// A store restored from the backup imports it by its receipt.
			const fresh = restoredStore(w);
			const restored = importingService(w, fresh);
			try {
				await restored.service.restoreOutputReceipt(
					...coordinates(w),
					resigned,
					second
				);
				assert.equal(restored.imported.length, 1);
				const last = restored.imported[0];
				assert.deepEqual(proof.encodeTx(last.anchorTx), resigned.toBuffer());
				assert.equal(last.inclusionProof.outputIndex, 0);
				assert.equal(last.asset.amount, 70n);
				assert(row(fresh, base).confirmed);
			} finally {
				restored.service.close();
			}
			// The original store holds that record: no conflict.
			const original = importingService(w, w.store);
			try {
				await original.service.restoreOutputReceipt(
					...coordinates(w),
					resigned,
					second
				);
				assert(row(w.store, base).confirmed);
				assert.equal(row(w.store, base).transaction, resigned.toHex());
			} finally {
				original.service.close();
			}
		});
	});

	it('C6: retires a payout under its txid, keeps the next at the base key, and imports the retired one that confirms', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const { base } = payoutRows(w);
			const zero = await keptClaim(w, 40, 5000);
			const kept = w.store.transaction((t) => t.get(base))!;
			const retiredKey = base + '/' + zero.signed.getId();
			await w.service.retireHtlcPayout(...coordinates(w));
			await w.service.retireHtlcPayout(...coordinates(w));
			assert.deepEqual(payoutRows(w).keys, [retiredKey]);
			assert.equal(
				w.store.transaction((t) => t.get(retiredKey)),
				kept
			);
			const one = await keptClaim(w, 42, 6000);
			assert.notEqual(one.signed.getId(), zero.signed.getId());
			assert.equal(row(w.store, base).transaction, one.signed.toHex());
			assert.deepEqual(payoutRows(w).keys, [base, retiredKey]);
			assert.notDeepEqual(one.receipt, zero.receipt);
			assert.deepEqual(receiptOf(w, zero.signed), zero.receipt);
			assert.deepEqual(receiptOf(w, one.signed), one.receipt);
			assert.equal(
				w.store.transaction((t) => t.get(retiredKey)),
				kept
			);
			// Generation 0 confirms after all.
			await mine(w, zero.signed);
			const original = importingService(w, w.store);
			try {
				await original.service.restoreOutputReceipt(
					...coordinates(w),
					zero.signed,
					zero.receipt
				);
				assert(row(w.store, retiredKey).confirmed);
				assert(original.imported.length >= 1);
				assert.deepEqual(
					proof.encodeTx(original.imported[0].anchorTx),
					zero.signed.toBuffer()
				);
			} finally {
				original.service.close();
			}
			const fresh = restoredStore(w);
			const restored = importingService(w, fresh);
			try {
				await restored.service.restoreOutputReceipt(
					...coordinates(w),
					zero.signed,
					zero.receipt
				);
				assert.equal(restored.imported.length, 1);
				assert.deepEqual(
					proof.encodeTx(restored.imported[0].anchorTx),
					zero.signed.toBuffer()
				);
				assert(row(fresh, base).confirmed);
			} finally {
				restored.service.close();
			}
			const current = row(w.store, base);
			assert.equal(current.transaction, one.signed.toHex());
			assert.equal(current.confirmed, undefined);
		});
	});

	it('C6: imports a retired payout that confirms before the next claim from its txid row, and keeps the base key empty for it', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const { base } = payoutRows(w);
			const zero = await keptClaim(w, 40, 5000);
			const retiredKey = base + '/' + zero.signed.getId();
			await w.service.retireHtlcPayout(...coordinates(w));
			await mine(w, zero.signed);
			const original = importingService(w, w.store);
			try {
				await original.service.restoreOutputReceipt(
					...coordinates(w),
					zero.signed,
					zero.receipt
				);
			} finally {
				original.service.close();
			}
			assert.deepEqual(payoutRows(w).keys, [retiredKey]);
			assert(row(w.store, retiredKey).confirmed);
			const retired = w.store.transaction((t) => t.get(retiredKey));
			await w.service.retireHtlcPayout(...coordinates(w));
			assert.deepEqual(payoutRows(w).keys, [retiredKey]);
			const one = await keptClaim(w, 42, 6000);
			assert.equal(row(w.store, base).transaction, one.signed.toHex());
			assert.deepEqual(payoutRows(w).keys, [base, retiredKey]);
			assert.equal(
				w.store.transaction((t) => t.get(retiredKey)),
				retired
			);
			// On a restored store, a claim kept while the retired payout's
			// receipt is being verified moves that receipt's row under its txid.
			const fresh = restoredStore(w);
			let open = (): void => undefined;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const status = w.wallet.chain.transactionStatus!.bind(w.wallet.chain);
			const restored = importingService(w, fresh, {
				transactionStatus: async (
					...args: Parameters<typeof status>
				): ReturnType<typeof status> => {
					if (args[0].equals(zero.signed.getHash())) await gate;
					return status(...args);
				}
			});
			try {
				const restoring = restored.service.restoreOutputReceipt(
					...coordinates(w),
					zero.signed,
					zero.receipt
				);
				await tick(20);
				const next = sponsoredClaim(w, 43, 7000);
				const kept = (await restored.service.recoverHtlc(next.ctx))!;
				assert.equal(row(fresh, base).transaction, kept.toHex());
				open();
				await restoring;
				assert.deepEqual(payoutRows(w, fresh).keys, [base, retiredKey]);
				assert(row(fresh, retiredKey).confirmed);
				assert.equal(row(fresh, base).transaction, kept.toHex());
			} finally {
				restored.service.close();
			}
		});
	});

	it('C7: retires after a recoverHtlc of the outpoint in flight', async function () {
		await inWorld(this, async (w): Promise<void> => {
			const { base } = payoutRows(w);
			const claim = sponsoredClaim(w, 40, 5000);
			const pending = w.service.recoverHtlc(claim.ctx);
			const retiring = w.service.retireHtlcPayout(...coordinates(w));
			const [payout] = await Promise.all([pending, retiring]);
			assert(payout);
			assert.deepEqual(payoutRows(w).keys, [base + '/' + payout.getId()]);
			assert.equal(
				row(w.store, base + '/' + payout.getId()).transaction,
				payout.toHex()
			);
		});
	});

	it("C7: retires after the payout loop's confirmation of the base key in flight", async function () {
		await inWorld(this, async (w): Promise<void> => {
			const { base } = payoutRows(w);
			const zero = await keptClaim(w, 40, 5000);
			await mine(w, zero.signed);
			let open = (): void => undefined;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const status = w.wallet.chain.transactionStatus!.bind(w.wallet.chain);
			// A payout wallet whose first loop pass reads the base key, then
			// waits on the chain.
			const looping = importingService(w, w.store, {
				transactionStatus: async (
					...args: Parameters<typeof status>
				): ReturnType<typeof status> => {
					await gate;
					return status(...args);
				}
			});
			try {
				let done = false;
				const retiring = looping.service
					.retireHtlcPayout(...coordinates(w))
					.then((): void => void (done = true));
				await tick(20);
				assert.equal(done, false);
				assert.deepEqual(payoutRows(w).keys, [base]);
				open();
				await retiring;
				for (let n = 0; n < 200 && !looping.imported.length; n++) await tick(5);
				await tick(50);
				const retiredKey = base + '/' + zero.signed.getId();
				assert.equal(looping.imported.length, 1);
				assert.deepEqual(payoutRows(w).keys, [retiredKey]);
				assert(row(w.store, retiredKey).confirmed);
			} finally {
				looping.service.close();
			}
		});
	});
});
