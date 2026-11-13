import { expect } from 'chai';
import {
	decodeAddress,
	encodeAddress,
	encodeAddressRecords,
	KNOWN_ADDRESS_TYPES
} from '../../src/address';
import {
	leafFromPreimage,
	preimageFromLeaf,
	tapLeafHash,
	tapscriptPreimageTapHash
} from '../../src/commitment';
import { decodeTlvStream } from '../../src/encoding';
import { loadVectors } from '../helpers';
import { toAddress, type TestAddress } from './address_vector';

interface ValidCase {
	address: TestAddress;
	expected: string;
	comment: string;
}

describe('address_tlv_encoding_generated.json', () => {
	const vectors = loadVectors('address_tlv_encoding_generated.json');
	const cases: ValidCase[] = vectors.valid_test_cases;

	it('covers address versions 0, 1 and 2', () => {
		const versions = new Set(cases.map((c) => c.address.version));
		expect([...versions].sort()).to.deep.equal([0, 1, 2]);
	});

	for (const c of cases) {
		describe(`${c.comment} (v${c.address.version})`, () => {
			it('encodes to the expected string', () => {
				const a = toAddress(c.address);
				expect(encodeAddress(a)).to.equal(c.expected);
			});

			it('decodes back to an equal address', () => {
				const a = toAddress(c.address);
				const decoded = decodeAddress(c.expected, c.address.chain_params_hrp);
				expect(decoded).to.deep.equal(a);
				expect(encodeAddress(decoded)).to.equal(c.expected);
			});

			it('only uses known record types besides unknown odd ones', () => {
				const a = toAddress(c.address);
				const unknown = new Set(a.unknownOddTypes.map((r) => r.type));
				for (const r of decodeTlvStream(encodeAddressRecords(a))) {
					if (!unknown.has(r.type)) {
						expect(KNOWN_ADDRESS_TYPES.has(r.type), `type ${r.type}`).to.equal(
							true
						);
					}
				}
			});
		});
	}

	it('carries unknown odd types through a round trip', () => {
		const c = cases.find((v) => v.address.unknown_odd_types);
		expect(c, 'a vector with unknown odd types').to.not.equal(undefined);
		const decoded = decodeAddress(c!.expected);
		expect(decoded.unknownOddTypes).to.deep.equal([
			{ type: 31337n, value: Buffer.from('foo') }
		]);
		expect(encodeAddress(decoded)).to.equal(c!.expected);
	});

	it('decodes the tapscript sibling leaf Go built', () => {
		const c = cases.find((v) => v.address.tapscript_sibling)!;
		const sibling = decodeAddress(c.expected).tapscriptSibling!;
		const script = Buffer.from('not a valid script');
		expect(leafFromPreimage(sibling)).to.deep.equal({
			leafVersion: 0xc0,
			script
		});
		expect(preimageFromLeaf(script)).to.deep.equal(sibling);
		expect(tapscriptPreimageTapHash(sibling)).to.deep.equal(
			tapLeafHash(0xc0, script)
		);
	});

	it('decodes amounts above Number.MAX_SAFE_INTEGER exactly', () => {
		const c = cases.find(
			(v) => BigInt(v.address.amount ?? 0) > BigInt(Number.MAX_SAFE_INTEGER)
		);
		expect(c).to.not.equal(undefined);
		expect(decodeAddress(c!.expected).amount).to.equal(
			BigInt(c!.address.amount!)
		);
	});

	it('rejects an address for another network', () => {
		const c = cases.find((v) => v.address.chain_params_hrp === 'tapbc')!;
		expect(() => decodeAddress(c.expected, 'taprt'))
			.to.throw()
			.with.property('code', 'ERR_ADDRESS_MISMATCHED_HRP');
	});

	it('rejects a version that is not a byte', () => {
		for (const version of [256, 1.5, NaN]) {
			const a = { ...decodeAddress(cases[0].expected), version };
			expect(() => encodeAddress(a))
				.to.throw()
				.with.property('code', 'ERR_ENCODING_INTEGER_OVERFLOW');
		}
	});

	it('rejects a corrupted checksum', () => {
		const s = cases[0].expected;
		const last = s[s.length - 1] === 'q' ? 'p' : 'q';
		expect(() => decodeAddress(s.slice(0, -1) + last))
			.to.throw()
			.with.property('code', 'ERR_ADDRESS_INVALID_BECH32M');
	});
});
