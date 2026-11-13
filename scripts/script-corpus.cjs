#!/usr/bin/env node
/*
 * Writes tests/testdata/script_assets_taproot.json: a deterministic subset of
 * Bitcoin Core's script_assets_test.json (dumped by feature_taproot.py) that
 * spends taproot outputs. With no argument it fetches the commit below, which
 * must reproduce the checked-in file. To move the pin, pass the new commit,
 * then update the digest in tests/unit/runtime.test.ts.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COMMIT = 'b33d85102d169b54d966ea315ad81a636680aefa';
const FILE = 'unit_test_data/script_assets_test.json';
const PER_COMMENT = 3;
// tapscript/bigmulti cases are about 400 KB each; the families that remain
// still cover the sigops budget, stack and element limits.
const MAX_CASE_BYTES = 64 * 1024;
const target = path.resolve(
	__dirname,
	'..',
	'tests/testdata/script_assets_taproot.json'
);

const spentScript = (prevout) => {
	const b = Buffer.from(prevout, 'hex');
	return b.subarray(9, 9 + b[8]);
};

const isTaproot = (c) => {
	const s = spentScript(c.prevouts[c.index]);
	return (
		c.flags.split(',').includes('TAPROOT') &&
		s.length === 34 &&
		s[0] === 0x51 &&
		s[1] === 0x20
	);
};

const main = async () => {
	const commit = process.argv[2] ?? COMMIT;
	if (!/^[0-9a-f]{40}$/.test(commit))
		throw new Error('Pass a full 40-character commit hash');
	const url = `https://raw.githubusercontent.com/bitcoin-core/qa-assets/${commit}/${FILE}`;
	const response = await fetch(url);
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	const all = await response.json();

	const keyed = all
		.filter(isTaproot)
		.map((c) => ({ c, json: JSON.stringify(c) }))
		.filter(({ json }) => json.length <= MAX_CASE_BYTES)
		.map(({ c, json }) => ({
			c,
			hash: crypto.createHash('sha256').update(json).digest('hex')
		}))
		// Code-unit order, so the file does not depend on the host's locale.
		.sort((a, b) => {
			const ka = `${a.c.comment}\0${a.hash}`;
			const kb = `${b.c.comment}\0${b.hash}`;
			return ka < kb ? -1 : ka > kb ? 1 : 0;
		});
	const taken = new Map();
	const cases = [];
	for (const { c } of keyed) {
		const n = taken.get(c.comment) ?? 0;
		if (n >= PER_COMMENT) continue;
		taken.set(c.comment, n + 1);
		cases.push(c);
	}

	const out = {
		source: `https://github.com/bitcoin-core/qa-assets/blob/${commit}/${FILE}`,
		commit,
		selection:
			`taproot spends (TAPROOT flag, P2TR prevout), at most ${PER_COMMENT} ` +
			`per comment by SHA-256 of the case, cases over ${MAX_CASE_BYTES} bytes dropped`,
		cases
	};
	fs.writeFileSync(target, JSON.stringify(out, null, 1) + '\n');
	console.log(
		`Wrote ${cases.length} cases in ${taken.size} families from qa-assets ${commit}.`
	);
};

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
