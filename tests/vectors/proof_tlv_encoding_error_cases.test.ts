import { expect } from 'chai';
import { loadVectors } from '../helpers';

const vectors = loadVectors('proof_tlv_encoding_error_cases.json');

describe('proof_tlv_encoding_error_cases.json', () => {
	// Upstream ships this file with no cases. If it gains some, this fails so
	// they get mapped to error codes like the asset and address error vectors.
	it('has no error cases', () => {
		expect(vectors).to.have.property('error_test_cases');
		expect(vectors.error_test_cases ?? []).to.have.length(0);
		expect(vectors.valid_test_cases ?? []).to.have.length(0);
	});
});
