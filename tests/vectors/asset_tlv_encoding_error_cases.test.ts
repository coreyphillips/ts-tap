import { expect } from 'chai';
import { AssetErrorCode } from '../../src/asset';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { loadVectors } from '../helpers';
import { assetFromVector } from './asset_vector_helpers';

const vectors = loadVectors('asset_tlv_encoding_error_cases.json');

/** Go's panic message for each error case, mapped to our stable code. */
const ERROR_CODES: Record<string, TapErrorCode> = {
	'missing genesis fields': AssetErrorCode.MissingGenesisFields,
	'missing script key': AssetErrorCode.MissingScriptKey,
	'invalid script key length': AssetErrorCode.InvalidScriptKeyLength,
	'missing group key': AssetErrorCode.MissingGroupKey,
	'invalid group key length': AssetErrorCode.InvalidGroupKeyLength
};

describe('asset_tlv_encoding_error_cases.json', () => {
	it('has error cases', () => {
		expect(vectors.error_test_cases).to.have.length.greaterThan(0);
	});

	for (const tc of vectors.error_test_cases) {
		it(`rejects: ${tc.error}`, () => {
			const code = ERROR_CODES[tc.error];
			expect(code, `no code mapped for "${tc.error}"`).to.be.a('string');
			let err: unknown;
			try {
				assetFromVector(tc.asset);
			} catch (e) {
				err = e;
			}
			expect(isTapError(err, code), String(err)).to.equal(true);
		});
	}
});
