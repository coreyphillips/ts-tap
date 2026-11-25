import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import { payments, Transaction } from 'bitcoinjs-lib';
import { asset, lightning, proof, tapgarden, tapscript } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import {
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '../src/lightning-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { unhex } from '../src/lightning-dual-funding-data';
import type { WalletSpliceExitReceipt } from '../src/lightning-dual-splice-exits';
import {
	openingScripts,
	type IAssetOpeningPayout
} from '../src/lightning-engine';
import type { openingFixture } from './lightning-dual-splice-fixture';

type Opening = Awaited<ReturnType<typeof openingFixture>>;
type Device = Awaited<ReturnType<Opening['device']>>;

/** Restore the two wallet extensions independently and claim both outputs of one confirmed close. */
export async function recoverFromSpliceBackups(
	opening: Opening,
	devices: readonly Device[],
	frames: readonly AssetLightningBackup[],
	receipts: readonly WalletSpliceExitReceipt[],
	expected: readonly bigint[]
) {
	const parent = Transaction.fromHex(receipts[0].candidate.localCommitment);
	const confirmedClose = proof.decodeTx(parent.toBuffer());
	const scripts = openingScripts();
	const delayed = scripts.buildTaprootToLocalOutput(
		pub(53),
		pub(51),
		12,
		undefined,
		'final'
	);
	const remote = scripts.buildTaprootToRemoteOutput(
		pub(36),
		undefined,
		'final'
	);
	for (let i = 0; i < 2; i++) {
		const device = devices[i];
		const store = new lightning.MemoryLightningStore();
		assert.equal(restoreAssetLightningBackup(store, frames[i]), 1);
		const selected = receipts[i].candidate;
		const local = i === 0;
		const output = local ? selected.localRecovery : selected.remoteRecovery;
		const index = output.ownedOutputIndex;
		assert(index !== null);
		assert.equal(
			Transaction.fromHex(
				local ? selected.localCommitment : selected.remoteCommitment
			).getId(),
			parent.getId()
		);
		const leaf = local ? delayed.delay : remote.spend;
		const aux = local ? output.toLocal : output.toRemote;
		assert(aux);
		const spend = payments.p2tr({
			internalPubkey: leaf.controlBlock.subarray(1, 33),
			scriptTree: [
				local
					? [
							{ output: delayed.delay.script },
							{ output: delayed.revoke.script }
						]
					: { output: remote.spend.script },
				{ output: unhex(aux.script), version: aux.leafVersion }
			],
			redeem: { output: leaf.script, redeemVersion: leaf.leafVersion }
		});
		assert.deepEqual(spend.output, parent.outs[index].script);
		const wallet = {
			...device.wallet,
			chain: Object.assign(Object.create(opening.env.chain), {
				isAnchorUnspent: async (op: asset.OutPoint, script: Buffer) =>
					op.hash.equals(parent.getHash()) &&
					op.index === index &&
					script.equals(parent.outs[index].script)
			})
		};
		const unexpected = (): never => {
			throw Error('Unexpected signing or negotiation');
		};
		const restored = new DualFundingWallet(
			wallet,
			store,
			{
				contribution: unexpected,
				selectContribution: unexpected
			},
			{ fetchProvenance: unexpected }
		);
		let signatures = 0;
		const ctx: IAssetOpeningPayout = {
			candidate: {
				channelId: device.local.channelId,
				isInitiator: local,
				fundingTxHex: proof
					.encodeTx(opening.result.transaction)
					.toString('hex'),
				fundingOutputIndex: opening.oldOutpoint.index,
				minimumDepth: 3,
				inputs: []
			},
			splice: {
				finalDigest: receipts[i].finalDigest,
				stateNumber: receipts[i].stateNumber,
				generation: 'candidate',
				fundingTxid: selected.fundingTxid,
				fundingOutputIndex: selected.outputIndex
			},
			holder: local ? 'local' : 'remote',
			parent,
			outputIndex: index,
			delay: local ? 12 : 1,
			feeRate: 1,
			fundingProofs: unhex(selected.fundingProofs),
			exitProofs: unhex(local ? selected.localProofs : selected.remoteProofs),
			signSweep(tx, prevs) {
				assert.deepEqual(
					prevs.map((prev) => prev.getId()),
					[parent.getId()]
				);
				assert.equal(tx.ins.length, 1);
				assert(tx.ins[0].hash.equals(parent.getHash()));
				assert.equal(tx.ins[0].index, index);
				assert.equal(tx.ins[0].sequence, local ? 12 : 1);
				const digest = tx.hashForWitnessV1(
					0,
					[parent.outs[index].script],
					[parent.outs[index].value],
					0,
					tapscript.tapLeafHash(leaf.leafVersion, leaf.script)
				);
				const signature = Buffer.from(
					ecc.signSchnorr(digest, secret(local ? 51 : 36))
				);
				signatures++;
				return [signature, leaf.script, spend.witness!.at(-1)!];
			}
		};
		try {
			if (i === 0) {
				await assert.rejects(async () => restored.recoverOutput(ctx));
				await opening.env.wallet.broadcast(confirmedClose);
				await opening.env.chain.waitForConfirmation(confirmedClose);
			}
			for (const change of [
				{ outputIndex: 1 - index },
				{ fundingProofs: Buffer.of(0) },
				{ exitProofs: Buffer.of(0) },
				{ candidate: { ...ctx.candidate, fundingOutputIndex: 42 } },
				{ splice: { ...ctx.splice!, fundingOutputIndex: 47 } }
			])
				await assert.rejects(async () =>
					restored.recoverOutput({ ...ctx, ...change })
				);
			assert.equal(signatures, 0);
			const sweep = await restored.recoverOutput(ctx);
			assert(sweep);
			assert.equal(signatures, 1);
			assert.equal((await restored.recoverOutput(ctx))?.toHex(), sweep.toHex());
			assert.equal(signatures, 1);
			const pending = store.transaction((s) =>
				s.get(
					'dual-opening/payout/' + device.local.channelId + '/' + parent.getId()
				)
			);
			assert(pending);
			const files: string[] = JSON.parse(pending).files;
			assert.equal(files.length, 1);
			const file = proof.decodeFile(Buffer.from(files[0], 'base64'));
			await opening.env.wallet.broadcast(proof.decodeTx(sweep.toBuffer()));
			await tapgarden.refreshChainInclusion(wallet.chain, { files: [file] }, 1);
			const payout = await proof.verifyFile(file, opening.verification.context);
			assert.deepEqual(payout.outPoint, { hash: sweep.getHash(), index: 0 });
			assert(
				asset.assetId(payout.asset).equals(local ? opening.idA : opening.idB)
			);
			assert.equal(payout.asset.amount, expected[i]);
			assert.deepEqual(
				store.transaction((s) => s.keys('dual-splice/')),
				[]
			);
			assert.deepEqual(
				store.transaction((s) => s.keys('dual-opening/v1/')),
				[]
			);
		} finally {
			restored.close();
		}
	}
}
