import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, payments, script, Transaction } from 'bitcoinjs-lib';
import { lightning, proof } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { createAssetLightningHost } from '../src/lightning';
import type { DualFundingWallet } from '../src/lightning-dual-funding';
import type { PendingPayout } from '../src/lightning-dual-payout';
import {
	clearPayoutRows,
	engineClaims,
	importingService,
	payoutRows,
	restoredStore,
	type EnginePayoutStore,
	type HtlcWorld
} from './lightning-dual-htlc-recovery-fixture';
import { exerciseUpdate } from './lightning-dual-update-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve.
initEccLib(ecc);

const unexpected = (): never => {
	throw Error('Unexpected sweep signature');
};
type Provider = Pick<
	DualFundingWallet,
	'outputRecoveryReceipt' | 'restoreOutputReceipt'
>;
const provider = (service: DualFundingWallet): Provider => ({
	outputRecoveryReceipt: (...a): Buffer | undefined =>
		service.outputRecoveryReceipt(...a),
	restoreOutputReceipt: (...a): Promise<void> =>
		service.restoreOutputReceipt(...a)
});

describe('the wallet host and the engine claim an asset HTLC a wallet coin pays', function () {
	this.timeout(60000);

	it('I1: the engine builds and accepts each generation, retains it with its receipt, and imports a retired one that confirms', async function () {
		const engine = engineClaims();
		const stated = (
			native.channel as {
				AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
			}
		).AUXILIARY_CHANNELS_API;
		if (!engine || !stated?.surfaces.includes('assetSplicePayments:v1'))
			return this.skip();
		// The engine's guard for bit 465 reads the host's own member set.
		const hook = createAssetLightningHost({
			store: new lightning.MemoryLightningStore(),
			hrp: 'taprt',
			dualFunding: {
				contribution: (): undefined => undefined,
				selectContribution: async (): Promise<never> => {
					throw Error('No fixture opening');
				},
				selectSplice: async (): Promise<never> => {
					throw Error('No fixture splice');
				},
				assetSpliceRecovery: true
			}
		}).attachment.auxiliaryChannels.dualFunding!;
		const declared = {
			...hook,
			assetSplicePaymentsVersion: 1,
			checkAssetUpdate: (): undefined => undefined
		};
		assert.equal(engine.completeAssetSplicePaymentsHost(declared), true);
		assert.equal(
			engine.completeAssetSplicePaymentsHost({
				...declared,
				retireHtlcPayout: undefined
			}),
			false
		);
		let ran = false;
		await exerciseUpdate.call(
			this,
			false,
			0,
			async (w: HtlcWorld): Promise<void> => {
				try {
					await generations(w, engine);
					ran = true;
				} finally {
					clearPayoutRows(w);
				}
			}
		);
		assert(ran, 'the world never reached its child');
	});
});

async function generations(
	w: HtlcWorld,
	engine: NonNullable<ReturnType<typeof engineClaims>>
): Promise<void> {
	const { child, pairedIndex, keys, round } = w;
	const id = round.channelId,
		parent = child.getId();
	const carrier = child.outs[pairedIndex];
	const template = new Transaction();
	template.version = 2;
	template.addInput(
		child.getHash(),
		pairedIndex,
		w.delayedContext.transaction.ins[0].sequence
	);
	template.setWitness(0, [
		Buffer.alloc(64),
		keys.leaf.script,
		keys.controlBlock
	]);
	template.addOutput(Buffer.of(0x51), carrier.value);
	// The engine's slots: each generation's payout and receipt, written once.
	const slots = new Map<string, { raw: Buffer; receipt?: Buffer }>();
	const slot = (index: number, generation?: number): string =>
		[id, parent, index, generation ?? 0].join('/');
	const engineStore: EnginePayoutStore = {
		assetOpeningPayout(_i, _p, raw, index, receipt, generation): Buffer {
			const k = slot(index, generation);
			const had = slots.get(k);
			if (had && !had.raw.equals(raw))
				throw Error('Opening signer transcript changed');
			if (!had)
				slots.set(k, {
					raw: Buffer.from(raw),
					receipt: receipt && Buffer.from(receipt)
				});
			return slots.get(k)!.raw;
		},
		assetOpeningPayoutReceipt(
			_i,
			_p,
			index,
			generation
		): { transaction: Buffer; receipt: Buffer } | null {
			const r = slots.get(slot(index, generation));
			return r?.receipt ? { transaction: r.raw, receipt: r.receipt } : null;
		}
	};
	const claim = async (
		generation: number,
		coinKey: number,
		coinValue: number
	): Promise<Transaction> => {
		const coinScript = payments.p2wpkh({ pubkey: pub(coinKey) }).output!;
		const prev = new Transaction();
		prev.version = 2;
		prev.addInput(Buffer.alloc(32, coinKey), 0);
		prev.addOutput(coinScript, coinValue);
		const changeScript = payments.p2wpkh({ pubkey: pub(41) }).output!;
		const selection = engine.bitcoin.fundAssetHtlcClaim(
			template,
			[
				{
					prevTx: prev.toBuffer(),
					prevOutputIndex: 0,
					sequence: 0xfffffffd,
					value: BigInt(coinValue)
				}
			],
			changeScript,
			10
		);
		assert(selection);
		const fee = {
			inputs: [
				{
					hash: prev.getHash(),
					index: 0,
					sequence: 0xfffffffd,
					script: coinScript,
					value: coinValue
				}
			],
			change: { script: changeScript, value: selection.outs[1].value }
		};
		const bitcoin = engine.bitcoin.assetHtlcSweepSigner(
			selection,
			carrier,
			keys.delayed,
			keys.leaf,
			fee
		);
		const transaction = Transaction.fromBuffer(selection.toBuffer());
		for (let n = 0; n < transaction.ins.length; n++)
			transaction.setWitness(n, []);
		const ctx = {
			...w.delayedContext,
			transaction,
			feeInputs: fee.inputs.map((f) => ({ ...f, value: BigInt(f.value) })),
			signSweep: (tx: Transaction): Buffer[] => bitcoin.sign(tx)
		};
		const payout = (await w.service.recoverHtlc(ctx))!;
		assert.equal(payout.ins.length, 2);
		assert.equal(payout.outs.length, 2);
		assert.equal(payout.outs[0].value, carrier.value);
		assert.deepEqual(payout.ins[1].witness, []);
		assert.equal(bitcoin.accepts(payout), true);
		// The wallet signs its coin after the host's payout.
		const signed = Transaction.fromBuffer(payout.toBuffer());
		const hash = signed.hashForWitnessV0(
			1,
			payments.p2pkh({ pubkey: pub(coinKey) }).output!,
			coinValue,
			Transaction.SIGHASH_ALL
		);
		signed.setWitness(1, [
			script.signature.encode(
				Buffer.from(ecc.sign(hash, secret(coinKey))),
				Transaction.SIGHASH_ALL
			),
			pub(coinKey)
		]);
		const retained = engine.receipts.retainAssetPayout(
			engineStore,
			provider(w.service),
			id,
			parent,
			pairedIndex,
			signed,
			generation || undefined
		);
		assert.equal(retained.toHex(), signed.toHex());
		const again = (await w.service.recoverHtlc({
			...ctx,
			signSweep: unexpected
		}))!;
		assert.equal(again.getId(), payout.getId());
		assert.deepEqual(again.ins[1].witness, []);
		assert.equal(bitcoin.accepts(again), true);
		return signed;
	};
	const { base } = payoutRows(w);
	const zero = await claim(0, 40, 5000);
	const mined = proof.decodeTx(zero.toBuffer());
	await w.opening.env.wallet.broadcast(mined);
	await w.service.retireHtlcPayout(id, parent, pairedIndex);
	assert.deepEqual(payoutRows(w).keys, [base + '/' + zero.getId()]);
	const one = await claim(1, 42, 6000);
	assert.notEqual(one.getId(), zero.getId());
	assert.equal(
		(JSON.parse(w.store.transaction((t) => t.get(base))!) as PendingPayout)
			.transaction,
		one.toHex()
	);
	assert(engineStore.assetOpeningPayoutReceipt(id, parent, pairedIndex, 1));
	assert.deepEqual(
		w.service.outputRecoveryReceipt(id, parent, pairedIndex, zero),
		engineStore.assetOpeningPayoutReceipt(id, parent, pairedIndex)!.receipt
	);
	// Generation 0, retired, confirms after all.
	await w.opening.env.chain.waitForConfirmation(mined);
	w.confirmed.add(zero.getId());
	const fresh = restoredStore(w);
	const restored = importingService(w, fresh);
	try {
		assert.equal(
			await engine.receipts.confirmAssetPayout(
				engineStore,
				provider(restored.service),
				id,
				parent,
				pairedIndex,
				() => 1
			)(zero),
			true
		);
		assert.equal(restored.imported.length, 1);
		const last = restored.imported[0];
		assert.deepEqual(proof.encodeTx(last.anchorTx), zero.toBuffer());
		assert.equal(last.inclusionProof.outputIndex, 0);
		assert.equal(last.asset.amount, 70n);
		const record = JSON.parse(
			fresh.transaction((t) => t.get(base))!
		) as PendingPayout;
		assert(record.confirmed);
	} finally {
		restored.service.close();
	}
}
