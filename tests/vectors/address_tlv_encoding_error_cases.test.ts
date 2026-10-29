import { expect } from 'chai';
import { AddressErrorCode } from '../../src/address';
import { loadVectors } from '../helpers';
import { toAddress, type TestAddress } from './address_vector';

/** Go's error text for each vector, mapped to the code this library throws. */
const ERROR_CODES: Record<string, string> = {
	'missing chain params HRP': AddressErrorCode.MissingHrp,
	'invalid chain params HRP': AddressErrorCode.UnsupportedHrp,
	'missing asset ID or group key': AddressErrorCode.MissingAssetIdOrGroupKey,
	'missing script key': AddressErrorCode.MissingScriptKey,
	'invalid script key length': AddressErrorCode.InvalidScriptKeyLength,
	'missing internal key': AddressErrorCode.MissingInternalKey,
	'invalid internal key length': AddressErrorCode.InvalidInternalKeyLength,
	'invalid group key length': AddressErrorCode.InvalidGroupKeyLength
};

interface ErrorCase {
	address: TestAddress;
	error: string;
	comment?: string;
}

describe('address_tlv_encoding_error_cases.json', () => {
	const cases: ErrorCase[] = loadVectors(
		'address_tlv_encoding_error_cases.json'
	).error_test_cases;

	for (const c of cases) {
		it(`rejects: ${c.error}`, () => {
			const code = ERROR_CODES[c.error];
			expect(code, `no code mapped for "${c.error}"`).to.be.a('string');
			expect(() => toAddress(c.address))
				.to.throw()
				.with.property('code', code);
		});
	}
});
