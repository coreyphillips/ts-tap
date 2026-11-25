import {
	asset,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tapsend
} from '../../../src';
import {
	acknowledge,
	fixture,
	pub,
	sign
} from '../../../tests/unit/dual_funding_fixtures';
import {
	bytes,
	keep,
	pack,
	save,
	encodeFundingEvidence,
	ownedScript
} from '../src/lightning-dual-funding-data';

import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { lightning } from '../../../src';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { retainSplice, spliceKey } from '../src/lightning-dual-splice-proposal';
import { PayoutWallet } from '../src/lightning-dual-payout';
import type { IAssetOpeningPayout } from '../src/lightning-engine';
import type { AssetLightningWallet } from '../src/lightning-service';
import type { LocalPlan } from '../src/lightning-dual-funding-data';

describe('confirmed dual-funded channel payout', () => {
	it('rejects a changed funding transaction before signing a sweep or storing any payout', async () => {
		const dirty = () => {
			throw Error('Unexpected wallet access');
		};
		const store = new lightning.MemoryLightningStore();
		const service = new PayoutWallet({} as AssetLightningWallet, store, {
			fetchProvenance: dirty
		});
		const funding = new Transaction();
		funding.version = 2;
		funding.addInput(Buffer.alloc(32, 1), 2);
		funding.addOutput(Buffer.of(0x51), 1000);
		const parent = new Transaction();
		parent.version = 2;
		parent.addInput(Buffer.alloc(32, 2), 0);
		parent.addOutput(Buffer.of(0x51), 990);
		const ctx = {
			candidate: { fundingTxHex: funding.toHex(), fundingOutputIndex: 0 },
			holder: 'local',
			parent,
			outputIndex: 0,
			delay: 1,
			feeRate: 1,
			signSweep: dirty
		} as unknown as IAssetOpeningPayout;
		try {
			await assert.rejects(
				service.recover(ctx, {} as LocalPlan),
				/funding outpoint/i
			);
			assert.deepEqual(
				store.transaction((tx) => tx.keys('')),
				[]
			);
		} finally {
			service.close();
		}
	});
});

describe('recovering the agreed issuance from commitment zero', () => {
	it('signs and persists the exact sweep, imports confirmed history on restart, and repairs a receipt after reorg', async function () {
		this.timeout(30000);
		const { env, owners, keys, request, verification } = await fixture();
		const plan = await lightning.prepareDualFunding(request, verification);
		const consent = acknowledge(plan.layoutDigest);
		const witnesses = await Promise.all(
			lightning.authorizeDualFunding(plan, consent).map(async (s) => {
				const i = s.owner === 'initiator' ? 0 : 1;
				return {
					...s,
					signature: await owners[i].signVirtualTx({
						key: keys[i],
						sigHash: s.sigHash
					})
				};
			})
		);
		const signed = lightning.completeDualFunding(plan, consent, witnesses);
		await env.wallet.broadcast(signed.transaction);
		const receipts = signed.prove(
			await env.chain.waitForConfirmation(signed.transaction)
		);
		const funding = receipts.find((r) => r.outputIndex === 1)!;
		const id = request.attemptId.toString('hex');
		const local = {
			channelId: id,
			proposal: { attempt: id },
			payout: tapgarden.keyRecord(await owners[0].deriveNextKey(212)),
			changeScript: tapgarden.keyRecord(await owners[0].deriveNextKey(212)),
			changeAnchor: tapgarden.keyRecord(await owners[0].deriveNextKey(212))
		} as LocalPlan;
		const joint: tapchannel.JointCommitmentRequest = {
			chainParamsHrp: 'taprt',
			firstKey: request.initiatorKey,
			secondKey: request.acceptorKey,
			fundingProofs: [funding.proof],
			fundingOutpoint: proof.proofOutPoint(funding.proof),
			allocations: [410n, 250n].map((amount, i) => ({
				amount,
				type:
					i === 0
						? tapsend.AllocationType.ToLocal
						: tapsend.AllocationType.ToRemote,
				outputIndex: i,
				assetVersion: 1,
				internalKey: pub(10 + i),
				btcAmount: BigInt(30000 + i),
				sortTaprootKeyBytes: pub(10 + i).subarray(1),
				genScriptKey: () => ({
					pubKey: i === 0 ? ownedScript(local.payout) : pub(14)
				})
			})),
			balances: [
				{
					assetId: asset.assetId(funding.proof.asset),
					local: 410n,
					remote: 250n
				}
			],
			stxo: true,
			spender: true
		};
		const built = tapchannel.completeJointCommitment(
			joint,
			tapchannel.jointCommitmentDigests(joint).map(({ assetId, sigHash }) => ({
				assetId,
				firstSignature: sign(sigHash, 1),
				secondSignature: sign(sigHash, 2)
			}))
		);
		await env.wallet.broadcast(built.template.tx);
		const parent = Transaction.fromBuffer(proof.encodeTx(built.template.tx)),
			channelInput = funding.outputIndex;
		const ctx: IAssetOpeningPayout = {
			candidate: {
				channelId: id,
				fundingTxHex: proof.encodeTx(signed.transaction).toString('hex'),
				fundingOutputIndex: channelInput,
				isInitiator: true,
				minimumDepth: 1,
				inputs: []
			},
			holder: 'local',
			parent,
			outputIndex:
				built.commitment.localAssets[0].proof.inclusionProof.outputIndex,
			delay: 144,
			feeRate: 1,
			fundingProofs: encodeFundingEvidence(
				id,
				receipts.map((r) => r.provenance)
			),
			exitProofs: tapchannelmsg.encodeCommitment(built.commitment),
			signSweep(tx, prevs) {
				assert.equal(prevs[0].toHex(), parent.toHex());
				assert.equal(tx.ins[0].sequence, 144);
				return [Buffer.alloc(64), Buffer.of(81), Buffer.alloc(65)];
			}
		};
		const kept: proof.File[] = [];
		let state: 'absent' | 'confirmed' = 'absent';
		const chain = Object.assign(env.chain, {
			transactionStatus: async () => state,
			isAnchorUnspent: async () => true
		});
		const terminal = (file: proof.File) => proof.fileLastProof(file);
		const wallet = {
			keys: owners[0],
			lock: tapgarden.storesLock(env.stores),
			chain,
			anchor: {},
			stores: env.stores,
			freighter: {
				verifierContext: () => verification.context,
				async importProof(
					buf: Buffer,
					own: {
						scriptKey: tapgarden.KeyDescriptor;
						anchorKey: tapgarden.KeyDescriptor;
					}
				) {
					const file = proof.decodeFile(buf),
						out = terminal(file);
					await proof.verifyFile(file, verification.context);
					assert(
						out.asset.scriptKey.equals(
							ownedScript(tapgarden.keyRecord(own.scriptKey))
						)
					);
					assert(
						own.anchorKey.pubKey
							.subarray(1)
							.equals(out.inclusionProof.internalKey.subarray(1))
					);
					kept.push(file);
					const prior = (await env.stores.assets.listAssets()).find(
						(r) =>
							r.anchorOutPoint ===
							Buffer.from(proof.txid(out.anchorTx)).reverse().toString('hex') +
								':0'
					);
					const record = {
						...prior,
						assetId: asset.assetId(out.asset).toString('hex'),
						scriptKey: out.asset.scriptKey.toString('hex'),
						anchorOutPoint:
							Buffer.from(proof.txid(out.anchorTx)).reverse().toString('hex') +
							':0',
						amount: '410',
						spent: false
					};
					await env.stores.assets.putAsset(
						record as tapgarden.OwnedAssetRecord
					);
					return record;
				}
			}
		} as unknown as AssetLightningWallet;
		const store = new lightning.MemoryLightningStore();
		const options = {
			fetchProvenance: async () => {
				throw Error('Missing confirmed history');
			}
		};
		let service = new PayoutWallet(wallet, store, options);
		try {
			// A splice retains the opening's payout key while the funded outpoint and wallet proof attempt change.
			const candidateFunding = Transaction.fromHex(ctx.candidate.fundingTxHex);
			const original = candidateFunding.clone();
			original.locktime++;
			const spliced = {
				...ctx,
				candidate: {
					...ctx.candidate,
					fundingTxHex: original.toHex(),
					fundingOutputIndex: 0
				},
				splice: {
					finalDigest: 'ee'.repeat(32),
					stateNumber: '0',
					generation: 'candidate' as const,
					fundingTxid: candidateFunding.getId(),
					fundingOutputIndex: channelInput
				}
			};
			const candidateStore = new lightning.MemoryLightningStore();
			const oldAttempt = 'aa'.repeat(32);
			keep(candidateStore, 'channel/' + id, Buffer.from(oldAttempt, 'hex'));
			save(candidateStore, 'local/' + oldAttempt, {
				...local,
				walletGeneration: 4,
				owner: 'initiator',
				proposal: { ...local.proposal, attempt: oldAttempt }
			});
			keep(
				candidateStore,
				'final/' + oldAttempt,
				pack({
					fundingIndex: 0,
					minimumDepth: 1,
					transaction: bytes(original.toBuffer())
				})
			);
			const selected = {
				minimumDepth: 1,
				fundingTxid: candidateFunding.getId(),
				outputIndex: channelInput,
				localRecovery: { ownedOutputIndex: ctx.outputIndex },
				remoteRecovery: { ownedOutputIndex: 1 },
				localCommitment: parent.toHex(),
				remoteCommitment: original.toHex(),
				localProofs: ctx.exitProofs.toString('hex'),
				remoteProofs: '00',
				fundingProofs: ctx.fundingProofs.toString('hex')
			};
			const serial = Buffer.from(id, 'hex'),
				prefix = spliceKey(serial);
			retainSplice(
				candidateStore,
				'exits/' + id + '/' + spliced.splice.finalDigest,
				serial
			);
			retainSplice(
				candidateStore,
				prefix + 'exits',
				pack({
					channelId: id,
					finalDigest: spliced.splice.finalDigest,
					stateNumber: '0',
					minimumDepth: 1,
					candidate: selected
				})
			);
			retainSplice(
				candidateStore,
				prefix + 'exit-depths',
				pack({ parent: 1, candidate: 1 })
			);
			const candidatePayouts = new DualFundingWallet(
				wallet,
				candidateStore,
				{
					contribution: () => undefined,
					selectContribution: async () => {
						throw Error('Unexpected selection');
					}
				},
				options
			);
			try {
				const recovered = await candidatePayouts.recoverOutput(spliced);
				assert(recovered && recovered.ins[0].hash.equals(parent.getHash()));
				for (const changed of [
					{ splice: { ...spliced.splice, stateNumber: '1' } },
					{ holder: 'remote' as const },
					{ outputIndex: ctx.outputIndex + 1 },
					{ exitProofs: Buffer.of(0) },
					{ fundingProofs: Buffer.of(0) }
				])
					await assert.rejects(
						async () =>
							candidatePayouts.recoverOutput({ ...spliced, ...changed }),
						/retained|payout|funding/
					);
			} finally {
				candidatePayouts.close();
			}
			const sweep = await service.recover(ctx, local);
			assert(sweep);
			assert.equal(sweep.ins[0].index, ctx.outputIndex);
			assert(sweep.ins[0].hash.equals(parent.getHash()));
			assert.equal(kept.length, 0);
			service.close();
			const coreSweep = proof.decodeTx(sweep.toBuffer());
			await env.wallet.broadcast(coreSweep);
			state = 'confirmed';
			service = new PayoutWallet(wallet, store, options);
			const repeat = await service.recover(
				{
					...ctx,
					signSweep: () => {
						throw Error('Unexpected second signature');
					}
				},
				local
			);
			assert.equal(repeat?.toHex(), sweep.toHex());
			const deadline = Date.now() + 6000;
			while (kept.length === 0 && Date.now() < deadline)
				await new Promise((r) => setTimeout(r, 25));
			assert.equal(kept.length, 1);
			const f = kept[0],
				suffix = terminal(f);
			assert.equal(suffix.asset.amount, 410n);
			assert(!suffix.asset.scriptKey.equals(ownedScript(local.changeScript)));
			assert(
				!suffix.inclusionProof.internalKey
					.subarray(1)
					.equals(
						tapgarden.keyFromRecord(local.changeAnchor).pubKey.subarray(1)
					)
			);
			assert(proof.txid(suffix.anchorTx).equals(proof.txid(coreSweep)));
			assert(
				proof
					.txid(
						proof.decodeProof(f.proofs[f.proofs.length - 2].proofBytes).anchorTx
					)
					.equals(parent.getHash())
			);
			state = 'absent';
			env.chain.reorgOut(coreSweep);
			const orphan = () =>
				env.stores.assets
					.listAssets()
					.then(
						(rows) =>
							rows.find((r) => r.anchorOutPoint === sweep.getId() + ':0')
								?.spentExternally === true
					);
			const limit = Date.now() + 6500;
			while (!(await orphan()) && Date.now() < limit)
				await new Promise((r) => setTimeout(r, 25));
			assert(await orphan());
			state = 'confirmed';
			await env.wallet.broadcast(coreSweep);
			const renewed = Date.now() + 6500;
			while ((kept.length !== 2 || (await orphan())) && Date.now() < renewed)
				await new Promise((r) => setTimeout(r, 25));
			assert.equal(kept.length, 2);
			assert.equal(await orphan(), false);
			assert.notEqual(terminal(kept[1]).blockHeight, suffix.blockHeight);
			assert(
				proof.txid(terminal(kept[1]).anchorTx).equals(proof.txid(coreSweep))
			);
		} finally {
			service.close();
		}
	});
});
