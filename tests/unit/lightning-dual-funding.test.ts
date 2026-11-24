import assert from 'node:assert/strict';
import { expect } from 'chai';
import {
	authorizeDualFunding,
	completeDualFunding,
	prepareDualFunding
} from '../../src/lightning/dual-funding';
import * as proof from '../../src/proof';
import { jointFundingScript } from '../../src/tapchannel';
import { acknowledge, fixture, pub, secret } from './dual_funding_fixtures';

describe('dual-funded virtual transfer of an asset into a channel', () => {
	it('verifies both owners and returns agreed change, joint funding and confirmed histories for the same issuance', async () => {
		const { env, owners, keys, request, verification } = await fixture();
		const plan = await prepareDualFunding(request, verification);
		const reverse = await prepareDualFunding(
			{
				...request,
				inputs: [...request.inputs].reverse(),
				outputs: [...request.outputs].reverse()
			},
			verification
		);
		expect(reverse.layoutDigest).deep.equal(plan.layoutDigest);
		const acks = acknowledge(plan.layoutDigest);
		const spends = authorizeDualFunding(plan, acks);
		expect(spends.map((s) => s.owner)).to.have.members([
			'initiator',
			'acceptor'
		]);
		const witnesses = await Promise.all(
			spends.map(async (spend) => {
				const i = spend.owner === 'initiator' ? 0 : 1;
				expect(spend.scriptKey).deep.equal(
					request.inputs[i].assets[0].ownership.asset.scriptKey
				);
				expect(spend.outpoint).deep.equal(
					proof.proofOutPoint(request.inputs[i].assets[0].ownership)
				);
				return {
					...spend,
					signature: await owners[i].signVirtualTx({
						key: keys[i],
						sigHash: spend.sigHash
					})
				};
			})
		);
		expect(() => completeDualFunding(plan, acks, [witnesses[0]])).to.throw();
		expect(() =>
			completeDualFunding(plan, acks, [witnesses[0], witnesses[0]])
		).to.throw();
		expect(() =>
			completeDualFunding(plan, acks, [
				{ ...witnesses[0], signature: witnesses[1].signature },
				witnesses[1]
			])
		).to.throw();
		const result = completeDualFunding(plan, acks, witnesses);
		expect(result.finalDigest).not.to.deep.equal(plan.layoutDigest);
		expect(result.transaction.txIn.map((i) => i.prevOut.index)).deep.equal([
			0, 1
		]);
		expect(result.transaction.txOut.map((o) => o.value)).deep.equal([
			9000n,
			100000n,
			19000n
		]);
		const fundingScript = Buffer.concat([
			Buffer.from([0x51, 32]),
			proof.taprootOutputKey(pub(6), result.fundingRoot).subarray(1)
		]);
		expect(result.transaction.txOut[1].pkScript).deep.equal(fundingScript);
		await env.wallet.broadcast(result.transaction);
		const block = await env.chain.waitForConfirmation(result.transaction);
		const receipts = result
			.prove(block)
			.sort((a, b) => a.outputIndex - b.outputIndex);
		expect(receipts.map((r) => r.outputIndex)).deep.equal([0, 1, 2]);
		const keysAtOutputs = [
			pub(5),
			jointFundingScript(request.initiatorKey, request.acceptorKey).scriptKey,
			pub(8)
		];
		for (const [i, receipt] of receipts.entries()) {
			const snapshot = await proof.verifyFile(
				receipt.provenance,
				verification.context
			);
			expect(snapshot.asset.amount).equal([150n, 660n, 190n][i]);
			expect(snapshot.asset.scriptKey.subarray(1)).deep.equal(
				keysAtOutputs[i].subarray(1)
			);
			expect(snapshot.outPoint).deep.equal({
				hash: proof.txid(result.transaction),
				index: i
			});
			expect(receipt.assetId).deep.equal(request.balances[0].assetId);
			expect(receipt.proof.additionalInputs).to.have.length(1);
		}
	});

	it('refuses an absent owner acknowledgement, a substituted layout and any spend without a verified history and live prevout', async () => {
		const { request, verification } = await fixture();
		const plan = await prepareDualFunding(request, verification);
		const acks = acknowledge(plan.layoutDigest);
		expect(() =>
			authorizeDualFunding(plan, { ...acks, acceptor: Buffer.alloc(0) })
		).to.throw();
		expect(() =>
			authorizeDualFunding(plan, {
				initiator: acks.acceptor,
				acceptor: acks.initiator
			})
		).to.throw();
		const changed = await prepareDualFunding(
			{ ...request, attemptId: secret(32) },
			verification
		);
		expect(() => authorizeDualFunding(changed, acks)).to.throw();
		const changedOutputs = request.outputs.map((out, i) =>
			i === 2 ? { ...out, scriptKey: pub(9) } : out
		);
		const otherRecipient = await prepareDualFunding(
			{ ...request, outputs: changedOutputs },
			verification
		);
		expect(() => authorizeDualFunding(otherRecipient, acks)).to.throw();
		const [alice, bob] = request.inputs;
		const unproven = {
			...alice,
			assets: [{ ...alice.assets[0], provenance: bob.assets[0].provenance }]
		};
		await assert.rejects(
			prepareDualFunding({ ...request, inputs: [unproven, bob] }, verification)
		);
		const missingOwnership = {
			...alice,
			assets: [
				{
					...alice.assets[0],
					ownership: proof.fileLastProof(alice.assets[0].provenance)
				}
			]
		};
		await assert.rejects(
			prepareDualFunding(
				{ ...request, inputs: [missingOwnership, bob] },
				verification
			)
		);
		await assert.rejects(
			prepareDualFunding(
				{ ...request, inputs: [{ ...alice, assets: undefined }, bob] },
				verification
			)
		);
		await assert.rejects(
			prepareDualFunding(request, {
				...verification,
				isAnchorUnspent: async () => false
			})
		);
		await assert.rejects(
			prepareDualFunding(
				{ ...request, balances: [{ ...request.balances[0], initiator: 601n }] },
				verification
			)
		);
	});
});
