import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { asset, proof, tapscript } from '../../../src';
import { newEnv } from '../../../tests/unit/tapgarden_fixtures';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { fundingDescendsFrom } from '../src/lightning-dual-payout-history';
import type { AssetLightningWallet } from '../src/lightning-service';
import { point } from '../src/lightning-dual-funding-data';

describe('original channel recovery funding lineage', () => {
	it('authenticates each mined shared funding spend and the exact selected output of each authorized transaction', async () => {
		const env = newEnv();
		const scriptKey = pub(23).subarray(1);
		const coin = tapscript.computeTaprootScript(scriptKey);
		const open = new Transaction();
		open.addInput(Buffer.alloc(32, 23), 1);
		open.addOutput(Buffer.of(0x51), 2000);
		open.addOutput(coin, 90000);
		const fees = [0, 1].map((n) => {
			const tx = new Transaction();
			tx.addInput(Buffer.alloc(32, 18 + n), 1);
			tx.addOutput(coin, 8000);
			return tx;
		});
		const make = (source: Transaction, vout: number, index: number) => {
			const tx = new Transaction();
			tx.version = 2;
			tx.addInput(source.getHash(), vout);
			tx.addInput(fees[index].getHash(), 0);
			if (index === 1) tx.ins.reverse();
			tx.addOutput(coin, source.outs[vout].value - 12000);
			tx.addOutput(coin, 15000 + index);
			const values =
				index === 1
					? [8000, source.outs[vout].value]
					: [source.outs[vout].value, 8000];
			for (const i of [0, 1]) {
				const hash = tx.hashForWitnessV1(i, [coin, coin], values, 0);
				const signature = Buffer.from(ecc.signSchnorr(hash, secret(23)));
				assert(ecc.verifySchnorr(hash, scriptKey, signature));
				tx.setWitness(i, [signature]);
			}
			return tx;
		};
		const first = make(open, 1, 1),
			second = make(first, 0, 0);
		const funding = (tx: Transaction, index: number): asset.OutPoint => ({
			hash: tx.getHash(),
			index
		});
		const firstHop = {
			parentTxid: open.getId(),
			parentOutputIndex: 1,
			fundingTxid: first.getId(),
			fundingOutputIndex: 0,
			fundingTxHex: first.toHex()
		};
		const lastHop = {
			parentTxid: first.getId(),
			parentOutputIndex: 0,
			fundingTxid: second.getId(),
			fundingOutputIndex: 1,
			fundingTxHex: second.toHex()
		};
		const target = funding(second, 1),
			origin = point(funding(open, 1));
		const chain = new Map<string, proof.MsgTx>();
		for (const tx of [open, ...fees, first, second]) {
			const parsed = proof.decodeTx(tx.toBuffer());
			chain.set(tx.getId(), parsed);
			await env.wallet.broadcast(parsed);
			await env.chain.waitForConfirmation(parsed);
		}
		const wallet = {
			chain: Object.assign(env.chain, {
				getTransaction: async (id: string) => {
					const tx = chain.get(id);
					assert(tx);
					return tx;
				},
				transactionStatus: async () => 'confirmed'
			})
		} as unknown as AssetLightningWallet;
		const check = (f: asset.OutPoint, o: string, route: (typeof firstHop)[]) =>
			fundingDescendsFrom(wallet, f, o, route);
		assert(await check(funding(open, 1), origin, []));
		assert(await check(target, origin, [firstHop, lastHop]));
		assert.equal(await check(target, origin, []), false);
		assert.equal(
			await check(funding(second, 0), origin, [firstHop, lastHop]),
			false
		);
		assert.equal(
			await check(target, point(funding(open, 0)), [firstHop, lastHop]),
			false
		);
		assert.equal(await check(target, origin, [lastHop, firstHop]), false);
		assert.equal(
			await check(target, origin, [
				firstHop,
				{ ...lastHop, parentOutputIndex: 1 }
			]),
			false
		);
		const reordered = first.clone();
		reordered.ins.reverse();
		assert.equal(
			await check(target, origin, [
				{ ...firstHop, fundingTxHex: reordered.toHex() },
				lastHop
			]),
			false
		);
		chain.set(first.getId(), proof.decodeTx(second.toBuffer()));
		assert.equal(await check(target, origin, [firstHop, lastHop]), false);
		const noSharedWitness = first.clone();
		noSharedWitness.setWitness(1, []);
		chain.set(first.getId(), proof.decodeTx(noSharedWitness.toBuffer()));
		assert.equal(await check(target, origin, [firstHop, lastHop]), false);
		noSharedWitness.setWitness(1, [Buffer.alloc(64)]);
		chain.set(first.getId(), proof.decodeTx(noSharedWitness.toBuffer()));
		assert.equal(
			await check(target, origin, [
				{ ...firstHop, fundingTxHex: noSharedWitness.toHex() },
				lastHop
			]),
			false
		);
	});
});
