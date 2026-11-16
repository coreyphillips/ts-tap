import { expect } from 'chai';
import {
	MetaType,
	assetDisplay,
	decodeProof,
	displayDecimals,
	getDecDisplay,
	metaJson,
	type MetaReveal
} from '../../src/proof';
import { readTestdata } from '../helpers';

const reveal = (m: Partial<MetaReveal>): MetaReveal => ({
	type: MetaType.Opaque,
	data: Buffer.alloc(0),
	universeCommitments: false,
	unknownOddTypes: [],
	...m
});
const json = (value: unknown, m: Partial<MetaReveal> = {}): MetaReveal =>
	reveal({
		type: MetaType.Json,
		data: Buffer.from(
			typeof value === 'string' ? value : JSON.stringify(value)
		),
		...m
	});

describe('asset display', () => {
	it('takes the decimal display from the record, then from JSON metadata, then 0', () => {
		expect(displayDecimals(undefined)).to.equal(0);
		expect(displayDecimals(reveal({ data: Buffer.from('doc') }))).to.equal(0);
		expect(displayDecimals(reveal({ decimalDisplay: 8 }))).to.equal(8);
		expect(displayDecimals(json({ decimal_display: 6 }))).to.equal(6);
		expect(displayDecimals(json({ ticker: 'COIN' }))).to.equal(0);
		// The record wins over the JSON field, as in tapd.
		expect(
			displayDecimals(json({ decimal_display: 6 }, { decimalDisplay: 2 }))
		).to.equal(2);
		// Metadata that is not JSON has no field to read, whatever it holds.
		expect(
			displayDecimals(reveal({ data: Buffer.from('{"decimal_display":6}') }))
		).to.equal(0);
	});

	it('agrees with getDecDisplay wherever that gives an answer in range', () => {
		for (const m of [
			undefined,
			reveal({ decimalDisplay: 0 }),
			reveal({ decimalDisplay: 12 }),
			json({ decimal_display: 0 }),
			json({ decimal_display: 12 })
		])
			expect(displayDecimals(m)).to.equal(getDecDisplay(m));
	});

	it('shows base units for a value no wallet should scale by, without throwing', () => {
		for (const m of [
			json({ decimal_display: 13 }),
			json({ decimal_display: -1 }),
			json({ decimal_display: 2.5 }),
			json({ decimal_display: '6' }),
			json({ decimal_display: null }),
			json('[1,2]'),
			json('"text"'),
			json('{not json'),
			reveal({ decimalDisplay: 13 }),
			reveal({ decimalDisplay: 4_000_000_000 })
		])
			expect(displayDecimals(m)).to.equal(0);
		// tapd's own vector of a proof whose JSON metadata does not parse.
		const p = decodeProof(
			Buffer.from(
				readTestdata('proof-invalid-json-meta-reveal.hex').trim(),
				'hex'
			)
		);
		expect(() => getDecDisplay(p.metaReveal)).to.throw();
		expect(displayDecimals(p.metaReveal)).to.equal(0);
		expect(metaJson(p.metaReveal)).to.equal(undefined);
	});

	it('reads JSON metadata as an object, and only when it is one', () => {
		const fields = {
			decimal_display: 6,
			ticker: 'COIN',
			description: 'An issuer wrote this.'
		};
		expect(metaJson(json(fields))).to.deep.equal(fields);
		expect(metaJson(json('null'))).to.deep.equal({});
		for (const m of [
			undefined,
			json('[1,2]'),
			json('7'),
			json('{not json'),
			reveal({ data: Buffer.from(JSON.stringify(fields)) })
		])
			expect(metaJson(m)).to.equal(undefined);
	});

	it('names an asset by its genesis tag, never by its metadata', () => {
		expect(
			assetDisplay(
				{ tag: 'COIN' },
				json({ name: 'Something Else', decimal_display: 3 })
			)
		).to.deep.equal({ name: 'COIN', decimalDisplay: 3 });
		expect(assetDisplay({ tag: 'plain' }, undefined)).to.deep.equal({
			name: 'plain',
			decimalDisplay: 0
		});
	});
});
