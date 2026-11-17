import { expect } from 'chai';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TapError } from '../../src/errors';
import fixtures from '../fixtures/lightning-htlc-go.json';
import { ByteWriter, encodeTlvStreamSorted, U64_MAX } from '../../src/encoding';
import {
	decodeAssetBalance,
	decodeAssetBalances,
	decodeHtlc,
	encodeAssetBalance,
	encodeAssetBalances,
	encodeHtlc,
	hasAssetHtlcRecords,
	htlcFromCustomRecords,
	htlcToCustomRecords,
	HtlcRecordType,
	LightningErrorCode,
	sumAssetBalances
} from '../../src/lightning';

const id = (byte: number): Buffer => Buffer.alloc(32, byte);
const balance = (value: bigint): { assetId: Buffer; amount: bigint } => ({
	assetId: id(0x11),
	amount: value
});
const record = (type: bigint, value: Buffer): Buffer =>
	encodeTlvStreamSorted([{ type, value }]);
const assertCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
		expect.fail('expected error');
	} catch (error) {
		expect(error).to.be.instanceOf(TapError);
		expect((error as TapError).code).to.equal(code);
	}
};

describe('Lightning asset HTLC records', () => {
	it("matches the HTLC record of the pinned Go package's own compatibility data, byte for byte", () => {
		const raw = readFileSync(join(__dirname, '../fixtures/rfq/htlc.hex'));
		expect(createHash('sha256').update(raw).digest('hex')).to.equal(
			'4f2571e5e607d05c305dcf69aca08028fa4e47c831b86d7f6a586374bce7fba1'
		);
		const wire = Buffer.from(raw.toString().trim(), 'hex');
		const htlc = decodeHtlc(wire);
		expect(
			htlc.balances.map((entry) => [
				entry.assetId.toString('hex'),
				entry.amount
			])
		).to.deep.equal([['bb'.repeat(32), 1000n]]);
		expect(htlc.rfqId?.toString('hex')).to.equal('aa'.repeat(32));
		expect(htlc.availableRfqIds).to.equal(undefined);
		expect(encodeHtlc(htlc).equals(wire)).to.equal(true);
	});

	for (const fixture of fixtures) {
		it(`matches pinned Go HTLC bytes: ${fixture.name}`, () => {
			const htlc =
				fixture.name === 'empty'
					? { balances: [] }
					: fixture.name === 'rfq-only'
						? { balances: [], rfqId: id(0x33) }
						: {
								balances: [
									balance(1n),
									{ assetId: id(0x22), amount: U64_MAX - 1n }
								],
								rfqId: id(0x33),
								availableRfqIds: [id(0x44), id(0x55)]
							};
			const bytes = Buffer.from(fixture.hex, 'hex');
			expect(encodeHtlc(htlc)).to.deep.equal(bytes);
			expect(encodeHtlc(decodeHtlc(bytes))).to.deep.equal(bytes);
		});
	}
	it('encodes fixed-width uint64 balances without losing precision', () => {
		const bytes = encodeAssetBalance(balance(U64_MAX));
		expect(bytes.toString('hex')).to.equal(
			'0020' + '11'.repeat(32) + '0108' + 'ff'.repeat(8)
		);
		expect(decodeAssetBalance(bytes).amount).to.equal(U64_MAX);
	});

	it('uses native HTLC custom records and preserves quote candidates and extensions', () => {
		const htlc = {
			balances: [balance(1n), { assetId: id(0x22), amount: U64_MAX - 1n }],
			rfqId: id(0x33),
			availableRfqIds: [id(0x44), id(0x55)],
			unknownRecords: [{ type: 70000n, value: Buffer.from('extension') }]
		};
		const records = htlcToCustomRecords(htlc);
		expect([...records.keys()]).to.deep.equal([65536n, 65538n, 65540n, 70000n]);
		expect(hasAssetHtlcRecords(records)).to.equal(true);
		const decoded = htlcFromCustomRecords(records);
		expect(sumAssetBalances(decoded.balances)).to.equal(U64_MAX);
		expect(decoded.rfqId).to.deep.equal(htlc.rfqId);
		expect(decoded.availableRfqIds).to.deep.equal(htlc.availableRfqIds);
		expect(encodeHtlc(decoded)).to.deep.equal(encodeHtlc(htlc));
	});

	it('represents an empty HTLC and distinguishes absent from empty candidates', () => {
		expect(encodeHtlc({ balances: [] }).length).to.equal(0);
		expect(hasAssetHtlcRecords(new Map())).to.equal(false);
		expect(decodeHtlc(Buffer.alloc(0)).availableRfqIds).to.equal(undefined);
		expect(
			decodeHtlc(encodeHtlc({ balances: [], availableRfqIds: [] }))
				.availableRfqIds
		).to.deep.equal([]);
		expect(
			hasAssetHtlcRecords(htlcToCustomRecords({ balances: [], rfqId: id(1) }))
		).to.equal(true);
	});

	it('snapshots caller buffers at encode and decode boundaries', () => {
		const htlc = { balances: [balance(12n)], rfqId: id(2) };
		const records = htlcToCustomRecords(htlc);
		htlc.rfqId.fill(3);
		expect(records.get(HtlcRecordType.RfqId)).to.deep.equal(id(2));
		const decoded = htlcFromCustomRecords(records);
		records.get(HtlcRecordType.RfqId)!.fill(4);
		expect(decoded.rfqId).to.deep.equal(id(2));
	});

	it('preserves unknown nested TLVs', () => {
		const bytes = encodeAssetBalance({
			...balance(1n),
			unknownRecords: [{ type: 7n, value: Buffer.from([3]) }]
		});
		expect(encodeAssetBalance(decodeAssetBalance(bytes))).to.deep.equal(bytes);
	});

	it('rejects invalid amounts and cumulative uint64 overflow on both paths', () => {
		for (const value of [-1n, U64_MAX + 1n])
			assertCode(
				() => encodeAssetBalance(balance(value)),
				LightningErrorCode.InvalidAmount
			);
		assertCode(
			() => encodeAssetBalances([balance(U64_MAX), balance(1n)]),
			LightningErrorCode.InvalidAmount
		);
		const overflowing = new ByteWriter()
			.writeBigSize(2)
			.writeVarBytes(encodeAssetBalance(balance(U64_MAX)))
			.writeVarBytes(encodeAssetBalance(balance(1n)))
			.toBuffer();
		assertCode(
			() => decodeAssetBalances(overflowing),
			LightningErrorCode.InvalidAmount
		);
	});

	it('bounds counts and lengths before allocating lists', () => {
		assertCode(
			() => decodeAssetBalances(new ByteWriter().writeBigSize(2049).toBuffer()),
			LightningErrorCode.RecordTooLarge
		);
		assertCode(
			() =>
				decodeHtlc(
					record(
						HtlcRecordType.AvailableRfqIds,
						new ByteWriter().writeBigSize(51).toBuffer()
					)
				),
			LightningErrorCode.RecordTooLarge
		);
		assertCode(
			() =>
				encodeHtlc({
					balances: [],
					availableRfqIds: Array.from({ length: 51 }, () => id(1))
				}),
			LightningErrorCode.RecordTooLarge
		);
		assertCode(
			() => decodeHtlc(Buffer.alloc(65536)),
			LightningErrorCode.RecordTooLarge
		);
		assertCode(
			() =>
				encodeHtlc({
					balances: [],
					unknownRecords: [{ type: 70000n, value: Buffer.alloc(65536) }]
				}),
			LightningErrorCode.RecordTooLarge
		);
	});

	it('rejects missing fields, incorrect key lengths, truncated and trailing list data', () => {
		assertCode(
			() => decodeAssetBalance(record(0n, id(1))),
			LightningErrorCode.InvalidRecord
		);
		for (const bytes of [
			Buffer.alloc(0),
			Buffer.from([1]),
			Buffer.from([0, 1])
		])
			expect(() => decodeAssetBalances(bytes)).to.throw(TapError);
		expect(() =>
			encodeAssetBalance({ assetId: Buffer.alloc(31), amount: 1n })
		).to.throw(TapError);
		expect(() =>
			decodeHtlc(record(HtlcRecordType.RfqId, Buffer.alloc(31)))
		).to.throw(TapError);
		for (const bytes of [Buffer.from([1]), Buffer.from([0, 1])])
			expect(() =>
				decodeHtlc(record(HtlcRecordType.AvailableRfqIds, bytes))
			).to.throw(TapError);
	});

	it('rejects record shadowing, duplicates, standard TLVs, and noncanonical counts', () => {
		assertCode(
			() =>
				encodeAssetBalance({
					...balance(1n),
					unknownRecords: [{ type: 0n, value: id(2) }]
				}),
			LightningErrorCode.InvalidRecord
		);
		assertCode(
			() =>
				encodeHtlc({
					balances: [],
					unknownRecords: [{ type: HtlcRecordType.RfqId, value: id(2) }]
				}),
			LightningErrorCode.InvalidRecord
		);
		const rfq = record(HtlcRecordType.RfqId, id(1));
		expect(() => decodeHtlc(Buffer.concat([rfq, rfq]))).to.throw(TapError);
		assertCode(
			() => decodeHtlc(record(1n, Buffer.alloc(0))),
			LightningErrorCode.InvalidRecord
		);
		expect(() => decodeAssetBalances(Buffer.from('fd0000', 'hex'))).to.throw(
			TapError
		);
	});
});
