import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import { asset, proof, tapscript } from '../../../src';
import { newEnv } from '../../../tests/unit/tapgarden_fixtures';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import {
	confirmedPayoutHistories,
	fundingDescendsFrom
} from '../src/lightning-dual-payout-history';
import type { AssetLightningWallet } from '../src/lightning-service';
import { point } from '../src/lightning-dual-funding-data';

/** The mined chain of the first case: an opening, then two shared funding spends each with a fee input. */
async function minedChain(): Promise<{
	open: Transaction;
	first: Transaction;
	second: Transaction;
	wallet: AssetLightningWallet;
}> {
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
	const make = (
		source: Transaction,
		vout: number,
		index: number
	): Transaction => {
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
			tx.setWitness(i, [Buffer.from(ecc.signSchnorr(hash, secret(23)))]);
		}
		return tx;
	};
	const first = make(open, 1, 1),
		second = make(first, 0, 0);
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
	return { open, first, second, wallet };
}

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
	it("a conversion era's lineage (#2151 T5b4a): with the flag, a first edge ending at the era's own funding is its record edge, verified from the second edge on, and without the flag, or past the first edge, the walk is as before", async () => {
		const { open, first, second, wallet } = await minedChain();
		const at = (tx: Transaction, index: number): asset.OutPoint => ({
			hash: tx.getHash(),
			index
		});
		// The record edge, from the conversion's parent to the era's funding,
		// then a splice edge from the era's funding to its child.
		const recordEdge = {
			parentTxid: open.getId(),
			parentOutputIndex: 1,
			fundingTxid: first.getId(),
			fundingOutputIndex: 0,
			fundingTxHex: first.toHex()
		};
		const spliceEdge = {
			parentTxid: first.getId(),
			parentOutputIndex: 0,
			fundingTxid: second.getId(),
			fundingOutputIndex: 1,
			fundingTxHex: second.toHex()
		};
		const child = at(second, 1),
			era = point(at(first, 0));
		const check = (
			f: asset.OutPoint,
			o: string,
			route: (typeof recordEdge)[],
			conversion?: boolean
		): Promise<boolean> => fundingDescendsFrom(wallet, f, o, route, conversion);
		assert(await check(child, era, [recordEdge, spliceEdge], true));
		assert.equal(await check(child, era, [recordEdge, spliceEdge]), false);
		assert.equal(
			await check(child, era, [recordEdge, spliceEdge], false),
			false
		);
		// The record edge alone ends at the era's own funding.
		assert(await check(at(first, 0), era, [recordEdge], true));
		assert.equal(await check(at(first, 0), era, [recordEdge]), false);
		// A first edge that does not end at the opening is walked as today,
		// and refused where today refuses it: no later edge is skipped.
		assert.equal(
			await check(child, point(child), [recordEdge, spliceEdge], true),
			false
		);
		assert(
			await check(child, point(at(open, 1)), [recordEdge, spliceEdge], true)
		);
		assert(await check(child, era, [spliceEdge], true));
		// Every other rule stands past the skipped edge.
		assert.equal(
			await check(
				child,
				era,
				[recordEdge, { ...spliceEdge, parentOutputIndex: 1 }],
				true
			),
			false
		);
		assert.equal(
			await check(at(second, 0), era, [recordEdge, spliceEdge], true),
			false
		);
		// The histories check passes the flag to the walk: no history holds a
		// proof at the era's funding, as for an issuance a child's splice
		// brought in, so only the lineage answers for it.
		assert.deepEqual(
			await confirmedPayoutHistories(
				wallet,
				[],
				child,
				[],
				1,
				true,
				era,
				[recordEdge, spliceEdge],
				true
			),
			new Map()
		);
		await assert.rejects(
			confirmedPayoutHistories(wallet, [], child, [], 1, true, era, [
				recordEdge,
				spliceEdge
			]),
			/Incomplete payout or funding history for this opening/
		);
	});
});
