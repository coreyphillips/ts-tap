import { expect } from 'chai';
import { AssetLeafType, decodeAsset, encodeAsset } from '../../src/asset';
import { loadVectors } from '../helpers';
import { assetFromVector } from './asset_vector_helpers';

const vectors = loadVectors('asset_tlv_encoding_generated.json');

describe('asset_tlv_encoding_generated.json', () => {
	it('has valid cases', () => {
		expect(vectors.valid_test_cases).to.have.length.greaterThan(0);
	});

	for (const tc of vectors.valid_test_cases) {
		describe(tc.comment, () => {
			it('encodes to expected', () => {
				const a = assetFromVector(tc.asset);
				expect(encodeAsset(a).toString('hex')).to.equal(tc.expected);
			});

			it('decodes expected and re-encodes to the same bytes', () => {
				const decoded = decodeAsset(Buffer.from(tc.expected, 'hex'));
				expect(encodeAsset(decoded).toString('hex')).to.equal(tc.expected);
				expect(decoded).to.deep.equal(assetFromVector(tc.asset));
			});
		});
	}

	it('every type in the vectors is known or the allowed unknown odd type', () => {
		const known = new Set<bigint>(Object.values(AssetLeafType));
		for (const tc of vectors.valid_test_cases) {
			const a = assetFromVector(tc.asset);
			for (const rec of a.unknownOddTypes) {
				expect(known.has(rec.type)).to.equal(false);
				expect(rec.type % 2n).to.equal(1n);
			}
		}
	});
});
