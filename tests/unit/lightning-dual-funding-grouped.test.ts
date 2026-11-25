import assert from 'node:assert/strict';
import { asset, lightning, proof, tapchannel, tapsend } from '../../src';
import { pub, sign } from './dual_funding_fixtures';
import { fund, groupedFundingFixture } from './dual_grouped_funding_fixture';

describe('dual funding with independent issuances in the same group', function () {
	for (const publisher of ['initiator', 'acceptor'] as const) {
		it(`preserves each owner's issuance, change and wallet payout after the ${publisher} closes`, async function () {
			const fixture = await groupedFundingFixture();
			const { receipts } = await fund(fixture);
			const funded = receipts.filter((r) => r.outputIndex === 0);
			const { env, request, context, group, owners, idA, idB } = fixture;
			const aliceHolds = publisher === 'initiator';
			const claims = await Promise.all(
				owners.map(async (owner, i) => {
					const payoutKey = await owner.deriveNextKey(212);
					return {
						owner,
						payoutKey,
						scriptKey: proof.taprootOutputKey(
							payoutKey.pubKey,
							Buffer.alloc(0)
						),
						id: i === 0 ? idA : idB,
						amount: i === 0 ? 410n : 250n
					};
				})
			);
			if (!aliceHolds) claims.reverse();
			const joint: tapchannel.JointCommitmentRequest = {
				chainParamsHrp: 'taprt',
				firstKey: request.initiatorKey,
				secondKey: request.acceptorKey,
				stxo: true,
				spender: true,
				fundingProofs: funded.map((r) => r.proof),
				fundingOutpoint: proof.proofOutPoint(funded[0].proof),
				balances: request.balances.map((b) => ({
					assetId: b.assetId,
					local: aliceHolds ? b.initiator : b.acceptor,
					remote: aliceHolds ? b.acceptor : b.initiator
				})),
				allocations: claims.map(({ amount, scriptKey }, i) => ({
					type:
						i === 0
							? tapsend.AllocationType.ToLocal
							: tapsend.AllocationType.ToRemote,
					amount,
					outputIndex: i,
					assetVersion: 1,
					internalKey: pub(10 + i),
					btcAmount: 400n,
					sortTaprootKeyBytes: pub(10 + i).subarray(1),
					genScriptKey: () => ({
						pubKey: scriptKey
					})
				}))
			};
			const digests = tapchannel.jointCommitmentDigests(joint);
			assert.equal(digests.length, 2);
			const view = tapchannel.completeJointCommitment(
				joint,
				digests.map(({ assetId, sigHash }) => ({
					assetId,
					firstSignature: sign(sigHash, 1),
					secondSignature: sign(sigHash, 2)
				}))
			);
			await env.wallet.broadcast(view.template.tx);
			const paid = tapchannel.finalizeCommitmentProofs(
				view,
				view.template.tx,
				await env.chain.waitForConfirmation(view.template.tx)
			);
			for (const [side, outputs] of [
				paid.localAssets,
				paid.remoteAssets
			].entries()) {
				assert.equal(outputs.length, 1);
				const [out] = outputs;
				const { id, amount, owner, payoutKey, scriptKey } = claims[side];
				assert(out.assetId.equals(id));
				assert.equal(out.proof.asset.amount, amount);
				const file = proof.decodeFile(
					proof.encodeFile(funded.find((r) => r.assetId.equals(id))!.provenance)
				);
				proof.appendProof(file, out.proof);
				const valid = await proof.verifyFile(file, context);
				assert(valid.asset.scriptKey.equals(scriptKey));
				const destination = await owner.deriveNextKey(212);
				const walletScript = proof.taprootOutputKey(
					destination.pubKey,
					Buffer.alloc(0)
				);
				const sweep = tapchannel.prepareAssetSweep({
					proofs: [out.proof],
					chainParamsHrp: 'taprt',
					internalKey: (await owner.deriveNextKey(212)).pubKey,
					genScriptKey: () => ({ pubKey: walletScript }),
					outputIndex: 0,
					bitcoinValue: 330n,
					lockTime: 0n,
					relativeLockTime: 0n,
					stxo: true,
					spender: true
				});
				assert.equal(sweep.packets.length, 1);
				const [packet] = sweep.packets;
				const signing = tapchannel.virtualSigningRequest(packet, 0, scriptKey);
				const signature = await owner.signVirtualTx({
					key: payoutKey,
					sigHash: signing.sigHash
				});
				tapchannel.setPacketWitnesses(packet, [
					[tapchannel.signatureWitness(signing, signature)]
				]);
				const claim = tapchannel.commitAssetSweep(sweep);
				const { tx } = tapsend.prepareAnchoringTemplate(sweep.packets);
				tx.txOut[0] = { value: 330n, pkScript: claim.pkScript };
				await env.wallet.broadcast(tx);
				const suffixes = tapchannel.finalizeAssetSweep(
					claim,
					tx,
					await env.chain.waitForConfirmation(tx)
				);
				assert.equal(suffixes.length, 1);
				proof.appendProof(file, suffixes[0]);
				const recovered = await proof.verifyFile(file, context);
				assert(recovered.outPoint.hash.equals(proof.txid(tx)));
				assert.equal(recovered.outPoint.index, 0);
				assert(asset.assetId(recovered.asset).equals(id));
				assert(recovered.asset.groupKey?.groupPubKey.equals(group));
				assert.equal(recovered.asset.amount, amount);
				assert(recovered.asset.scriptKey.equals(walletScript));
			}
		});
	}
	it('rejects moving contributions between owners while preserving group totals', async function () {
		const { request, verification, idA, idB } = await groupedFundingFixture();
		await assert.rejects(
			lightning.prepareDualFunding(
				{
					...request,
					balances: [
						{ assetId: idA, initiator: 0n, acceptor: 410n },
						{ assetId: idB, initiator: 250n, acceptor: 0n }
					]
				},
				verification
			),
			/contribution exceeds owner inputs for this issuance/
		);
	});
});
