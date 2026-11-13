import { expect } from 'chai';
import { isTapError, type TapErrorCode } from '../../src/errors';
import {
	b64Decode,
	b64Encode,
	decodePacket,
	encodePacket,
	TappsbtErrorCode
} from '../../src/tappsbt';
import { loadVectors } from '../helpers';
import { vPacketFromVector } from './tappsbt_vector_helpers';

describe('psbt_encoding_generated.json', () => {
	const cases = loadVectors('psbt_encoding_generated.json').valid_test_cases;

	it('has the three valid cases', () => {
		expect(cases).to.have.length(3);
	});

	for (const c of cases) {
		describe(c.comment, () => {
			it('encodes to the expected base64', () => {
				expect(b64Encode(vPacketFromVector(c.packet))).to.equal(c.expected);
			});

			it('decodes the base64 to the built packet', () => {
				expect(b64Decode(c.expected)).to.deep.equal(
					vPacketFromVector(c.packet)
				);
			});

			it('decodes the raw bytes to the built packet', () => {
				const raw = Buffer.from(c.expected, 'base64');
				const decoded = decodePacket(raw);
				expect(decoded).to.deep.equal(vPacketFromVector(c.packet));
				expect(encodePacket(decoded).equals(raw)).to.equal(true);
			});
		});
	}
});

describe('psbt_encoding_error_cases.json', () => {
	const cases = loadVectors('psbt_encoding_error_cases.json').error_test_cases;
	const CODES: Record<string, TapErrorCode> = {
		'missing chain params HRP': TappsbtErrorCode.MissingHrp
	};

	for (const c of cases) {
		it(c.error, () => {
			const code = CODES[c.error];
			expect(code, `no code for ${c.error}`).to.be.a('string');
			try {
				vPacketFromVector(c.packet);
			} catch (e) {
				expect(isTapError(e, code), String(e)).to.equal(true);
				return;
			}
			expect.fail('building the packet succeeded');
		});
	}
});
