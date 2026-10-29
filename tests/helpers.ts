import fs from 'fs';
import path from 'path';

export const TESTDATA = path.join(__dirname, 'testdata');

/**
 * Parses a vendored vector file. Go writes uint64 amounts as bare JSON
 * numbers, some above Number.MAX_SAFE_INTEGER, so every integer literal with
 * more than 15 digits is turned into a string before JSON.parse can round it.
 * Read such fields with BigInt(), which accepts both forms.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const loadVectors = (name: string): any => {
	const raw = fs.readFileSync(path.join(TESTDATA, name), 'utf8');
	return JSON.parse(
		raw.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,\]}])/g, '$1"$2"')
	);
};

export const readTestdata = (name: string): string =>
	fs.readFileSync(path.join(TESTDATA, name), 'utf8');

export const hex = (s: string): Buffer => Buffer.from(s, 'hex');
