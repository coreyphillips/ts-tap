#!/usr/bin/env node
/* Compare every accept/reject test case directly with Go 1.27.3 at the tapd pin. */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const ts = require('@ts-tap/typescript6');
const root = path.resolve(__dirname, '..');
const source = ts.createSourceFile(
	'address_create.test.ts',
	fs.readFileSync(path.join(root, 'tests/unit/address_create.test.ts'), 'utf8'),
	ts.ScriptTarget.Latest,
	true
);
const cases = [];
function walk(node) {
	if (
		ts.isVariableDeclaration(node) &&
		['ok', 'bad'].includes(node.name.getText(source)) &&
		node.initializer &&
		ts.isArrayLiteralExpression(node.initializer)
	) {
		for (const element of node.initializer.elements) {
			if (!ts.isStringLiteral(element))
				throw new Error('URI corpus contains a non-literal');
			cases.push({
				uri: element.text,
				accepted: node.name.getText(source) === 'ok'
			});
		}
	}
	ts.forEachChild(node, walk);
}
walk(source);
cases.push(
	{ uri: 'universerpc://[::1]', accepted: true },
	{ uri: 'UniverseRPC://h:1', accepted: true }
);
if (cases.length < 40) throw new Error('Could not find the URI test corpus');
const go = process.env.TAP_GO;
const options = {
	input: JSON.stringify(cases),
	encoding: 'utf8',
	cwd: root,
	maxBuffer: 1024 * 1024
};
let result;
if (go) {
	const version = childProcess.spawnSync(go, ['version'], { encoding: 'utf8' });
	if (version.status !== 0 || !/go1\.27\.3\b/.test(version.stdout))
		throw new Error('TAP_GO must point to Go 1.27.3, the tapd pin');
	result = childProcess.spawnSync(
		go,
		['run', './scripts/uri-check/main.go'],
		options
	);
} else {
	result = childProcess.spawnSync(
		'docker',
		[
			'run',
			'--rm',
			'-i',
			'-v',
			`${root}/scripts/uri-check:/work:ro`,
			'-w',
			'/work',
			'golang:1.27.3@sha256:e519d3b0a5b285e5aa53ab9eef02bc6bbb9cb04608389b743a136a9ce75f0d1e',
			'go',
			'run',
			'main.go'
		],
		options
	);
}
if (result.status !== 0) {
	process.stderr.write(result.stderr || String(result.error));
	process.exit(1);
}
const { parseRequestUri } = require('../dist/encoding');
const results = JSON.parse(result.stdout);
let failures = 0;
results.forEach((actual, i) => {
	const expected = cases[i];
	const parsed = parseRequestUri(expected.uri);
	const equal =
		actual.accepted === expected.accepted &&
		actual.accepted === Boolean(parsed) &&
		(!parsed ||
			(actual.scheme === parsed.scheme &&
				actual.host === parsed.host &&
				actual.port === parsed.port));
	if (!equal) {
		failures++;
		console.error(JSON.stringify({ expected, go: actual, typescript: parsed }));
	}
});
if (failures) throw new Error(`${failures} URI parser differences`);
console.log(
	`${results.length} URI cases match Go 1.27.3 (acceptance, scheme, host and port).`
);
