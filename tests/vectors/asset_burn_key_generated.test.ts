import { expect } from 'chai';
import { deriveBurnKey } from '../../src/asset';
import { loadVectors } from '../helpers';
import { prevIdFromVector } from './asset_vector_helpers';

const vectors = loadVectors('asset_burn_key_generated.json');

describe('asset_burn_key_generated.json', () => {
	it('has valid cases', () => {
		expect(vectors.valid_test_cases).to.have.length.greaterThan(0);
	});

	for (const tc of vectors.valid_test_cases) {
		it(tc.comment, () => {
			const prevId = prevIdFromVector(tc.prev_id)!;
			const key = deriveBurnKey(prevId);
			expect(key[0]).to.equal(0x02);
			expect(key.subarray(1).toString('hex')).to.equal(tc.expected);
		});
	}
});
