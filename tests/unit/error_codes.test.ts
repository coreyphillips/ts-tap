import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { ERROR_CODE_TABLES } from '../../src/error-codes';
import { TapError, type TapErrorCode } from '../../src/errors';
import {
	collectTables,
	OUTPUT,
	renderErrorCodes
} from '../../scripts/error-codes';

const ROOT = path.join(__dirname, '..', '..');
const PATTERN = /^ERR_[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

/** The areas each table's own codes may start with. A new table must be listed. */
const AREAS: Record<string, string[]> = {
	address: ['ADDRESS'],
	allocation: ['ALLOCATION'],
	asset: ['ASSET'],
	beignet: ['BEIGNET'],
	beignetLightning: ['BEIGNET'],
	commitment: ['COMMITMENT'],
	courier: ['COURIER', 'MAILBOX', 'ECIES'],
	crypto: ['CRYPTO'],
	encoding: ['ENCODING', 'TLV'],
	funding: ['FUNDING'],
	lightning: ['LIGHTNING'],
	mssmt: ['MSSMT'],
	proof: ['PROOF'],
	rfq: ['RFQ'],
	script: ['SCRIPT'],
	store: ['STORE'],
	tapchannel: ['TAPCHANNEL'],
	tapchannelmsg: ['TAPCHANNELMSG'],
	tapfreighter: ['TAPFREIGHTER'],
	tapgarden: ['TAPGARDEN'],
	tappsbt: ['TAPPSBT'],
	tapscript: ['TAPSCRIPT'],
	tapsend: ['TAPSEND'],
	vm: ['VM'],
	wallet: ['WALLET']
};

const sourceFiles = (dir: string): string[] =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) return sourceFiles(p);
		return p.endsWith('.ts') ? [p] : [];
	});

describe('error codes', () => {
	const tables = collectTables();

	it('lists the areas of every table', () => {
		expect(tables.map((t) => t.table).sort()).deep.equal(
			Object.keys(AREAS).sort()
		);
	});

	it('names every code ERR_<AREA>_<NAME> with its table area', () => {
		for (const t of tables)
			for (const r of t.rows) {
				expect(r.code, `${t.table}.${r.key}`).match(PATTERN);
				if (r.aliasOf) continue;
				expect(AREAS[t.table], `${t.table}.${r.key}: ${r.code}`).include(
					r.code.split('_')[1]
				);
			}
	});

	it('defines each code string once', () => {
		const owners = new Map<string, string>();
		for (const t of tables)
			for (const r of t.rows) {
				if (r.aliasOf) continue;
				const key = `${t.table}.${r.key}`;
				expect(owners.get(r.code), `${key} reuses ${r.code}`).equal(undefined);
				owners.set(r.code, key);
			}
		for (const t of tables)
			for (const r of t.rows.filter((x) => x.aliasOf))
				expect(owners.has(r.code), `${t.table}.${r.key}`).equal(true);
	});

	it('registers every exported code table in src', () => {
		const registered = new Set<unknown>(Object.values(ERROR_CODE_TABLES));
		const codes = new Set<string>(
			Object.values(ERROR_CODE_TABLES).flatMap((t) => Object.values(t))
		);
		let found = 0;
		for (const file of sourceFiles(path.join(ROOT, 'src'))) {
			const text = fs.readFileSync(file, 'utf8');
			for (const [, name] of text.matchAll(
				/^export const (\w+ErrorCode)\b/gm
			)) {
				const value: unknown = require(file)[name];
				const ok =
					typeof value === 'string' ? codes.has(value) : registered.has(value);
				expect(ok, `${name} in ${path.relative(ROOT, file)}`).equal(true);
				found++;
			}
		}
		expect(found).greaterThan(10);
	});

	it('keeps docs/error-codes.md generated', () => {
		expect(fs.readFileSync(OUTPUT, 'utf8')).equal(renderErrorCodes(tables));
	});

	it('keeps the cause of a wrapped error', () => {
		const cause = new Error('inner');
		const code: TapErrorCode = 'ERR_TAPFREIGHTER_RESERVATION_CONFLICT';
		const e = new TapError(code, 'outer', { cause });
		expect(e.cause).equal(cause);
		expect(e.code).equal(code);
		expect(new TapError(code).cause).equal(undefined);
		// @ts-expect-error a code outside the tables does not compile
		new TapError('ERR_NOT_A_CODE');
	});

	it('carries the details it was given, and none otherwise', () => {
		const code: TapErrorCode = 'ERR_TAPFREIGHTER_RESERVATION_CONFLICT';
		const details = { eligibleSatoshis: 400n, reason: 'a reason' };
		const error = new TapError(code, 'refused', { details });
		expect(error.details).to.equal(details);
		expect(error.cause).to.equal(undefined);
		expect('details' in new TapError(code, 'refused')).to.equal(false);
	});
});
