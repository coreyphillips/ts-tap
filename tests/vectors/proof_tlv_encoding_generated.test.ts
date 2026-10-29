import { expect } from 'chai';
import { decodeProof, encodeProof } from '../../src/proof/proof';
import { loadVectors } from '../helpers';
import { proofFromVector } from './proof_vector_helpers';

const vectors = loadVectors('proof_tlv_encoding_generated.json');

describe('proof_tlv_encoding_generated.json', () => {
	it('has valid cases', () => {
		expect(vectors.valid_test_cases).to.have.length.greaterThan(0);
	});

	vectors.valid_test_cases.forEach(
		(tc: { proof: unknown; expected: string; comment: string }, i: number) => {
			describe(`case ${i}: ${tc.comment}`, () => {
				it('encodes to expected', () => {
					expect(
						encodeProof(proofFromVector(tc.proof)).toString('hex')
					).to.equal(tc.expected);
				});

				it('decodes expected and re-encodes to the same bytes', () => {
					const decoded = decodeProof(Buffer.from(tc.expected, 'hex'));
					expect(encodeProof(decoded).toString('hex')).to.equal(tc.expected);
				});
			});
		}
	);
});
