import { expect } from 'chai';
import { asset, proof } from '../../src';
import fixture from '../fixtures/upstream-passive-funding-proof.json';

describe('Pinned upstream passive funding proof', () => {
	for (const [index, encoded] of fixture.proofs.entries()) {
		it(`rejects the same invalid change root as pinned Go for asset ${index}`, async () => {
			const candidate = proof.decodeProof(Buffer.from(encoded, 'hex'));
			const exclusion = candidate.exclusionProofs.find(
				(item) => item.outputIndex === fixture.outputIndex
			)!;
			const derived = proof.taprootProofDeriveByAssetExclusion(
				exclusion,
				asset.assetCommitmentKey(candidate.asset),
				asset.tapCommitmentKey(candidate.asset)
			);
			expect([...derived.keys()].sort()).to.deep.equal(
				[...fixture.goDerivedKeys].sort()
			);
			expect(
				candidate.anchorTx.txOut[fixture.outputIndex].pkScript
					.subarray(2)
					.toString('hex')
			).to.equal(fixture.expectedOutputKey.slice(2));
			expect(derived.has(fixture.expectedOutputKey)).to.equal(false);
			let failure: unknown;
			try {
				await proof.verifyProofIntegrity(
					candidate,
					{
						headerVerifier: async () => undefined,
						groupVerifier: async () => undefined
					},
					{ skipChainVerification: true }
				);
			} catch (error) {
				failure = error;
			}
			expect(failure).to.be.instanceOf(Error);
			expect((failure as Error).message).to.include(
				'ERR_PROOF_INVALID_EXCLUSION_PROOF'
			);
		});
	}
});
