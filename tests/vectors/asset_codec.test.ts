import { expect } from 'chai';
import {
	AssetErrorCode,
	decodeAsset,
	encodeAsset,
	encodeAssetNoWitness,
	encodeWitness,
	decodeWitness,
	EncodeType
} from '../../src/asset';
import { EncodingErrorCode } from '../../src/encoding';
import { isTapError } from '../../src/errors';
import { loadVectors } from '../helpers';
import { assetFromVector } from './asset_vector_helpers';

const vectors = loadVectors('asset_tlv_encoding_generated.json');
const byComment = (c: string): { asset: unknown; expected: string } =>
	vectors.valid_test_cases.find((tc: { comment: string }) => tc.comment === c);

const codeOf = (fn: () => unknown): string | undefined => {
	try {
		fn();
	} catch (e) {
		return isTapError(e) ? e.code : String(e);
	}
	return undefined;
};

describe('asset codec', () => {
	const minimal = Buffer.from(byComment('minimal asset').expected, 'hex');

	it('rejects an unknown even type', () => {
		// Type 18 (even, unknown) after the last known type 16.
		const b = Buffer.concat([minimal, Buffer.from('120100', 'hex')]);
		expect(codeOf(() => decodeAsset(b))).to.equal(
			EncodingErrorCode.TlvUnknownEvenType
		);
	});

	it('keeps an unknown odd type through a re-encode', () => {
		const b = Buffer.concat([minimal, Buffer.from('130100', 'hex')]);
		const a = decodeAsset(b);
		expect(a.unknownOddTypes).to.have.length(1);
		expect(encodeAsset(a).equals(b)).to.equal(true);
	});

	it('rejects truncated input', () => {
		expect(
			codeOf(() => decodeAsset(minimal.subarray(0, minimal.length - 1)))
		).to.equal(EncodingErrorCode.Truncated);
	});

	it('rejects a tag that is not valid UTF-8', () => {
		const a = decodeAsset(minimal);
		a.genesis.tag = 'tag-to-corrupt';
		const b = encodeAsset(a);
		b[b.indexOf('tag-to-corrupt')] = 0xff;
		expect(codeOf(() => decodeAsset(b))).to.equal(AssetErrorCode.InvalidRecord);
	});

	it('rejects a version that is not a byte', () => {
		for (const v of [256, 1.5, NaN]) {
			const a = decodeAsset(minimal);
			a.version = v;
			expect(codeOf(() => encodeAsset(a))).to.equal(
				EncodingErrorCode.IntegerOverflow
			);
		}
	});

	it('leaves witness stacks out of the no-witness encoding only', () => {
		const tc = byComment('random split asset with root asset');
		const a = assetFromVector(tc.asset);
		const wit = a.prevWitnesses[0].splitCommitment!.rootAsset.prevWitnesses[0];
		expect(wit.txWitness).to.have.length(2);
		const noWit = decodeWitness(encodeWitness(wit, EncodeType.Segwit));
		expect(noWit.txWitness).to.have.length(0);
		expect(noWit.prevId).to.deep.equal(wit.prevId);
		expect(decodeWitness(encodeWitness(wit))).to.deep.equal(wit);

		const multi = assetFromVector(
			byComment('random asset with multiple previous witnesses').asset
		);
		expect(multi.prevWitnesses.some((w) => w.txWitness.length > 0)).to.equal(
			true
		);
		const stripped = decodeAsset(encodeAssetNoWitness(multi));
		expect(
			stripped.prevWitnesses.every((w) => w.txWitness.length === 0)
		).to.equal(true);
		expect(stripped.prevWitnesses).to.have.length(multi.prevWitnesses.length);
	});
});
