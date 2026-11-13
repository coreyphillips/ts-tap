import { expect } from 'chai';
import {
	decodeBigSize,
	decodeTlvStream,
	encodeBigSize,
	encodeTlvStream,
	EncodingErrorCode,
	partitionTlv,
	ByteReader,
	ByteWriter
} from '../../src/encoding';
import type { TlvRecord } from '../../src/encoding';
import { TapError } from '../../src/errors';
import { hex } from '../helpers';

const throwsCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (e) {
		expect(e).to.be.instanceOf(TapError);
		expect((e as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

describe('BigSize', () => {
	// BOLT 1 Appendix A.
	const valid: [string, bigint][] = [
		['00', 0n],
		['fc', 252n],
		['fd00fd', 253n],
		['fdffff', 65535n],
		['fe00010000', 65536n],
		['feffffffff', 4294967295n],
		['ff0000000100000000', 4294967296n],
		['ffffffffffffffffff', 18446744073709551615n]
	];
	for (const [enc, value] of valid) {
		it(`round-trips ${value}`, () => {
			expect(encodeBigSize(value).toString('hex')).to.equal(enc);
			expect(decodeBigSize(hex(enc))).to.deep.equal({
				value,
				size: enc.length / 2
			});
		});
	}

	for (const enc of ['fd00fc', 'fe0000ffff', 'ff00000000ffffffff']) {
		it(`rejects non-minimal ${enc}`, () => {
			throwsCode(
				() => decodeBigSize(hex(enc)),
				EncodingErrorCode.NonMinimalBigSize
			);
		});
	}

	for (const enc of ['', 'fd00', 'feffff', 'ffffffffff']) {
		it(`rejects truncated '${enc}'`, () => {
			throwsCode(() => decodeBigSize(hex(enc)), EncodingErrorCode.Truncated);
		});
	}

	it('rejects values above uint64', () => {
		throwsCode(
			() => encodeBigSize(1n << 64n),
			EncodingErrorCode.IntegerOverflow
		);
	});
});

describe('TLV stream', () => {
	const known = new Set([0n, 2n]);
	const isKnown = (t: bigint): boolean => known.has(t);

	it('rejects out-of-order types', () => {
		throwsCode(
			() => decodeTlvStream(hex('0201aa0001bb'), isKnown),
			EncodingErrorCode.TlvTypeOutOfOrder
		);
		throwsCode(
			() =>
				encodeTlvStream([
					{ type: 2n, value: hex('aa') },
					{ type: 0n, value: hex('bb') }
				]),
			EncodingErrorCode.TlvTypeOutOfOrder
		);
	});

	it('rejects duplicate types', () => {
		throwsCode(
			() => decodeTlvStream(hex('0001aa0001bb'), isKnown),
			EncodingErrorCode.TlvDuplicateType
		);
		throwsCode(
			() =>
				encodeTlvStream([
					{ type: 0n, value: hex('aa') },
					{ type: 0n, value: hex('bb') }
				]),
			EncodingErrorCode.TlvDuplicateType
		);
	});

	it('rejects unknown even types', () => {
		throwsCode(
			() => decodeTlvStream(hex('0001aa0401bb'), isKnown),
			EncodingErrorCode.TlvUnknownEvenType
		);
		const records = decodeTlvStream(hex('0001aa0401bb'));
		throwsCode(
			() => partitionTlv(records, known),
			EncodingErrorCode.TlvUnknownEvenType
		);
	});

	it('rejects truncated input', () => {
		// Value shorter than its length.
		throwsCode(
			() => decodeTlvStream(hex('0003aabb'), isKnown),
			EncodingErrorCode.Truncated
		);
		// Type with no length.
		throwsCode(
			() => decodeTlvStream(hex('00'), isKnown),
			EncodingErrorCode.Truncated
		);
		// Truncated BigSize type.
		throwsCode(
			() => decodeTlvStream(hex('fd01'), isKnown),
			EncodingErrorCode.Truncated
		);
	});

	it('rejects a non-minimal type or length', () => {
		throwsCode(
			() => decodeTlvStream(hex('fd0001' + '01aa')),
			EncodingErrorCode.NonMinimalBigSize
		);
		throwsCode(
			() => decodeTlvStream(hex('00fd0001aa')),
			EncodingErrorCode.NonMinimalBigSize
		);
	});

	it('preserves unknown odd types on re-encode', () => {
		const stream = hex(
			'0001aa' + '0102cafe' + '0201bb' + 'fd01010100' + 'fe0001000103010203'
		);
		const records = decodeTlvStream(stream, isKnown);
		const { known: k, unknown } = partitionTlv(records, known);
		expect(k.get(0n)).to.deep.equal(hex('aa'));
		expect(k.get(2n)).to.deep.equal(hex('bb'));
		expect(unknown.map((r) => r.type)).to.deep.equal([1n, 257n, 65537n]);

		const rebuilt: TlvRecord[] = [
			{ type: 0n, value: k.get(0n)! },
			{ type: 2n, value: k.get(2n)! },
			...unknown
		].sort((a, b) => (a.type < b.type ? -1 : 1));
		expect(encodeTlvStream(rebuilt).toString('hex')).to.equal(
			stream.toString('hex')
		);
	});
});

describe('ByteReader', () => {
	it('rejects var bytes longer than the input', () => {
		throwsCode(
			() => new ByteReader(hex('05aabb')).readVarBytes(),
			EncodingErrorCode.Truncated
		);
	});

	it('rejects trailing bytes', () => {
		const r = new ByteReader(hex('aabb'));
		r.readU8();
		throwsCode(() => r.end(), EncodingErrorCode.TrailingBytes);
	});
});

describe('ByteWriter', () => {
	const writers: {
		name: string;
		max: number;
		write: (w: ByteWriter, v: number) => ByteWriter;
		maxHex: string;
	}[] = [
		{ name: 'writeU8', max: 0xff, write: (w, v) => w.writeU8(v), maxHex: 'ff' },
		{
			name: 'writeU16',
			max: 0xffff,
			write: (w, v) => w.writeU16(v),
			maxHex: 'ffff'
		},
		{
			name: 'writeU32',
			max: 0xffffffff,
			write: (w, v) => w.writeU32(v),
			maxHex: 'ffffffff'
		},
		{
			name: 'writeU32LE',
			max: 0xffffffff,
			write: (w, v) => w.writeU32LE(v),
			maxHex: 'ffffffff'
		}
	];

	for (const { name, max, write, maxHex } of writers) {
		it(`${name} writes 0 and its maximum`, () => {
			const w = new ByteWriter();
			write(w, 0);
			write(w, max);
			const zero = '00'.repeat(maxHex.length / 2);
			expect(w.toBuffer().toString('hex')).to.equal(zero + maxHex);
		});

		const bad: [string, number][] = [
			['NaN', NaN],
			['a fraction', 1.5],
			['a negative', -1],
			['a value above its range', max + 1],
			['Infinity', Infinity]
		];
		for (const [label, v] of bad) {
			it(`${name} rejects ${label}`, () => {
				throwsCode(
					() => write(new ByteWriter(), v),
					EncodingErrorCode.IntegerOverflow
				);
			});
		}
	}

	it('writes the byte order each writer names', () => {
		const w = new ByteWriter()
			.writeU16(0x0102)
			.writeU32(0x03040506)
			.writeU32LE(0x0708090a);
		expect(w.toBuffer().toString('hex')).to.equal(
			'0102' + '03040506' + '0a090807'
		);
	});
});
