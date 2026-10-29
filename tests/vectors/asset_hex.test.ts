import { expect } from 'chai';
import { decodeAsset, encodeAsset } from '../../src/asset';
import { readTestdata } from '../helpers';

describe('asset.hex', () => {
	it('decodes and round-trips byte for byte', () => {
		const hexStr = readTestdata('asset.hex').trim();
		const a = decodeAsset(Buffer.from(hexStr, 'hex'));
		expect(a.scriptKey).to.have.length(33);
		expect(encodeAsset(a).toString('hex')).to.equal(hexStr);
	});
});
