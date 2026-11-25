import assert from 'node:assert/strict';
import * as native from 'beignet/lightning';
import { createHash } from 'node:crypto';
import * as ecc from '@bitcoinerlab/secp256k1';
import { payments, Transaction } from 'bitcoinjs-lib';
import {
	asset,
	lightning,
	proof,
	tapchannelmsg,
	tapgarden,
	tapscript
} from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import {
	assetLightningBackup,
	restoreAssetLightningBackup
} from '../src/lightning-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	encodeFundingEvidence,
	normalized,
	unhex
} from '../src/lightning-dual-funding-data';
import { revocableAssetPayoutTree } from '../src/lightning-dual-revocation';
import {
	openingScripts,
	type IAssetOpeningPayout
} from '../src/lightning-engine';
import { openingFixture } from './lightning-dual-splice-fixture';
import { fundingInternal } from './lightning-dual-splice-test-keys';

function remedyKey(
	holder: number,
	channelId: string,
	fundingTxid: string,
	assetId: Buffer
) {
	const tag = createHash('sha256')
		.update('Beignet/AssetPayoutRevocation/v1')
		.digest();
	const tweak = createHash('sha256')
		.update(
			Buffer.concat([
				tag,
				tag,
				pub(53 + holder),
				unhex(channelId),
				unhex(fundingTxid),
				Buffer.alloc(12),
				assetId
			])
		)
		.digest();
	return Buffer.from(ecc.privateAdd(secret(53 + holder), tweak)!);
}
const unexpected = (): never => {
	throw Error('Unexpected wallet signature or negotiation');
};

describe('confirmed revocable asset balance payouts', () => {
	it('preserves both issuances across ordinary, remedy and restored claims of the same commitment', async function () {
		this.timeout(30000);
		if (!('assetPayoutRevocationKey' in native.channel)) return this.skip();
		const scripts = openingScripts();
		const localTree = (holder: number) =>
			scripts.buildTaprootToLocalOutput(
				pub(53 + holder),
				pub(51 + holder),
				12,
				undefined,
				'final'
			);
		const remoteTree = (holder: number) =>
			scripts.buildTaprootToRemoteOutput(pub(36 - holder), undefined, 'final');
		const opened = await openingFixture({
			fundingInternalKey: fundingInternal([41, 42]),
			trees(holder, index) {
				const local = localTree(holder);
				const leaves =
					index === 0
						? [local.delay, local.revoke]
						: [remoteTree(holder).spend];
				return {
					internalKey: normalized(leaves[0].controlBlock.subarray(1, 33)),
					nonAssetLeaves: leaves.map(({ script, leafVersion }) => ({
						script,
						leafVersion
					}))
				};
			},
			delayedPayoutKey(holder, holderKey, id, channel, txid) {
				const remedy = Buffer.from(
					ecc.pointFromScalar(remedyKey(holder, channel, txid, id), true)!
				);
				return normalized(
					revocableAssetPayoutTree(holderKey, remedy).taprootKey
				);
			}
		});
		const devices = await Promise.all([
			opened.device(0, 5),
			opened.device(1, 5)
		]);
		const frames = devices.map((device) => assetLightningBackup(device.store));
		const evidence = opened.exits[0];
		const commit = tapchannelmsg.decodeCommitment(unhex(evidence.proofs));
		const parentTx = commit.localAssets[0].proof.anchorTx;
		// The fixture has one current opening commitment. The observer supplies each spending role.
		await opened.env.wallet.broadcast(parentTx);
		await opened.env.chain.waitForConfirmation(parentTx);
		const parent = Transaction.fromBuffer(proof.encodeTx(parentTx));
		const funding = Transaction.fromBuffer(
			proof.encodeTx(opened.result.transaction)
		);
		const fundingProofs = encodeFundingEvidence(
			opened.attempt,
			opened.result.prove().map((r) => r.provenance)
		);
		const channel = opened.attempt;
		const scope = {
			channelId: channel,
			fundingTxid: funding.getId(),
			fundingOutputIndex: 0,
			stateNumber: '0',
			revocationPubkey: pub(53)
		};
		for (const restored of [false, true]) {
			for (const [owner, device] of devices.entries()) {
				const store = restored
					? new lightning.MemoryLightningStore()
					: device.store;
				if (restored)
					assert.equal(
						restoreAssetLightningBackup(
							store,
							assetLightningBackup(device.store)
						),
						1
					);
				const wallet = {
					...device.wallet,
					chain: Object.assign(Object.create(opened.env.chain), {
						isAnchorUnspent: async (op: asset.OutPoint, script: Buffer) =>
							op.hash.equals(parent.getHash()) &&
							script.equals(parent.outs[op.index].script),
						transactionStatus: async () => 'absent'
					})
				};
				const provider = new DualFundingWallet(
					wallet,
					store,
					{ contribution: unexpected, selectContribution: unexpected },
					{ fetchProvenance: unexpected }
				);
				try {
					for (const index of owner === 0 ? [0] : [1, 0]) {
						const remedy = owner === 1 && index === 0;
						const local = localTree(0),
							remote = remoteTree(0);
						const leaf =
							index === 1 ? remote.spend : remedy ? local.revoke : local.delay;
						const aux = index === 1 ? evidence.toRemote! : evidence.toLocal!;
						const output = payments.p2tr({
							internalPubkey: leaf.controlBlock.subarray(1, 33),
							scriptTree: [
								index === 0
									? [
											{ output: local.delay.script },
											{ output: local.revoke.script }
										]
									: { output: remote.spend.script },
								{ output: unhex(aux.script), version: aux.leafVersion }
							],
							redeem: { output: leaf.script, redeemVersion: leaf.leafVersion }
						});
						assert.deepEqual(output.output, parent.outs[index].script);
						let signatures = 0,
							virtualSignatures = 0;
						const ctx: IAssetOpeningPayout = {
							candidate: {
								channelId: channel,
								fundingTxHex: funding.toHex(),
								fundingOutputIndex: 0,
								minimumDepth: 3,
								isInitiator: owner === 0,
								inputs: []
							},
							walletGeneration: 5,
							virtualPayout: scope,
							parent,
							holder: owner === 0 ? 'local' : 'remote',
							outputIndex: index,
							feeRate: 1,
							delay: remedy ? 0 : index === 1 ? 1 : 12,
							exitProofs: unhex(evidence.proofs),
							fundingProofs,
							...(remedy && {
								revocation: {
									signVirtual(assetId: string, digest: Buffer) {
										assert.equal(assetId, opened.idA.toString('hex'));
										virtualSignatures++;
										return Buffer.from(
											ecc.signSchnorr(
												digest,
												remedyKey(0, channel, funding.getId(), unhex(assetId))
											)
										);
									}
								}
							}),
							signSweep(tx, prevs) {
								assert.deepEqual(
									prevs.map((p) => p.getId()),
									[parent.getId()]
								);
								assert.equal(tx.ins[0].index, index);
								assert.equal(tx.ins[0].sequence, ctx.delay);
								const digest = tx.hashForWitnessV1(
									0,
									[parent.outs[index].script],
									[parent.outs[index].value],
									0,
									tapscript.tapLeafHash(leaf.leafVersion, leaf.script)
								);
								signatures++;
								return [
									Buffer.from(
										ecc.signSchnorr(
											digest,
											secret(index === 1 ? 36 : remedy ? 53 : 51)
										)
									),
									leaf.script,
									output.witness!.at(-1)!
								];
							}
						};
						if (index === 0) {
							for (const change of [
								{ virtualPayout: { ...scope, stateNumber: '1' } },
								{ virtualPayout: { ...scope, revocationPubkey: pub(66) } },
								...(remedy
									? [{ revocation: undefined }, { holder: 'local' as const }]
									: [])
							])
								await assert.rejects(async () =>
									provider.recoverOutput({ ...ctx, ...change })
								);
						}
						const startingWaits = opened.env.chain.depths.length;
						const sweep = await provider.recoverOutput(ctx);
						assert(sweep);
						const requestedDepths =
							opened.env.chain.depths.slice(startingWaits);
						assert(requestedDepths.length > 0);
						assert(
							requestedDepths.every((n) => n === 1),
							'An observed generation 5 close must be recoverable after its first confirmation'
						);
						const replay = await provider.recoverOutput({
							...ctx,
							signSweep: unexpected,
							...(remedy && { revocation: { signVirtual: unexpected } })
						});
						assert.equal(replay?.toHex(), sweep.toHex());
						assert.equal(signatures, 1);
						assert.equal(virtualSignatures, remedy ? 1 : 0);
						const key =
							'dual-opening/payout/' +
							channel +
							'/' +
							parent.getId() +
							'/' +
							index;
						const held = store.transaction((t) => t.get(key));
						assert(held);
						const files = (JSON.parse(held).files as string[]).map((f) =>
							proof.decodeFile(Buffer.from(f, 'base64'))
						);
						await opened.env.wallet.broadcast(proof.decodeTx(sweep.toBuffer()));
						await tapgarden.refreshChainInclusion(wallet.chain, { files }, 1);
						assert.equal(files.length, 1);
						const verified = await proof.verifyFile(
							files[0],
							opened.verification.context
						);
						assert.deepEqual(verified.outPoint, {
							hash: sweep.getHash(),
							index: 0
						});
						assert.deepEqual(
							asset.assetId(verified.asset),
							index === 0 ? opened.idA : opened.idB
						);
						assert.equal(verified.asset.amount, index === 0 ? 410n : 250n);
						if (!restored && remedy) {
							const receipt = await provider.outputRecoveryReceipt(
								channel,
								parent.getId(),
								index,
								sweep
							);
							assert(Buffer.isBuffer(receipt));
							const recoveredStore = new lightning.MemoryLightningStore();
							restoreAssetLightningBackup(recoveredStore, frames[owner]);
							const imported: bigint[] = [];
							const online = {
								...wallet,
								chain: Object.assign(Object.create(wallet.chain), {
									transactionStatus: async () => 'confirmed',
									isAnchorUnspent: async () => false
								}),
								anchor: { ...wallet.anchor },
								freighter: Object.assign(Object.create(wallet.freighter), {
									importProof: async (bytes: Buffer) => {
										const checked = await proof.verifyFile(
											proof.decodeFile(bytes),
											opened.verification.context
										);
										assert.deepEqual(checked.outPoint, {
											hash: sweep.getHash(),
											index: 0
										});
										imported.push(checked.asset.amount);
										return { spentExternally: true };
									}
								})
							};
							const recovery = new DualFundingWallet(
								online,
								recoveredStore,
								{ contribution: unexpected, selectContribution: unexpected },
								{ fetchProvenance: unexpected }
							);
							try {
								for (const [vout, data] of [
									[index + 1, receipt],
									[index, Buffer.of(0)]
								] as const)
									await assert.rejects(async () =>
										recovery.restoreOutputReceipt(
											channel,
											parent.getId(),
											vout,
											sweep,
											data
										)
									);
								assert.equal(imported.length, 0);
								await recovery.restoreOutputReceipt(
									channel,
									parent.getId(),
									index,
									sweep,
									receipt
								);
								const limit = Date.now() + 6000;
								while (!imported.length && Date.now() < limit)
									await new Promise((resolve) => setTimeout(resolve, 25));
								assert.deepEqual(imported, [410n]);
								assert(recoveredStore.transaction((t) => t.get(key)));
							} finally {
								recovery.close();
							}
						}
					}
				} finally {
					provider.close();
				}
			}
		}
	});
});
