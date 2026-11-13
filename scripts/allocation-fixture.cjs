#!/usr/bin/env node
/* Regenerate tests/fixtures/allocation-tapscript-go.json with tapd's Go code at the pin. */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const root = path.resolve(__dirname, '..');
const generator = path.join(root, 'scripts/allocation-check');
const output = path.join(root, 'tests/fixtures/allocation-tapscript-go.json');

const commit = /ARG TAPD_COMMIT=([0-9a-f]{40})/.exec(
	fs.readFileSync(path.join(root, 'docker/tapd.Dockerfile'), 'utf8')
)[1];
const required = /taproot-assets v\S+-([0-9a-f]{12})\n/.exec(
	fs.readFileSync(path.join(generator, 'go.mod'), 'utf8')
);
if (!required || !commit.startsWith(required[1]))
	throw new Error(
		`scripts/allocation-check/go.mod must require taproot-assets at ${commit}`
	);

const go = process.env.TAP_GO;
const options = { encoding: 'utf8', cwd: generator, maxBuffer: 1024 * 1024 };
let result;
if (go) {
	const version = childProcess.spawnSync(go, ['version'], { encoding: 'utf8' });
	if (version.status !== 0 || !/go1\.27\.3\b/.test(version.stdout))
		throw new Error('TAP_GO must point to Go 1.27.3, the tapd pin');
	result = childProcess.spawnSync(go, ['run', '.'], options);
} else {
	result = childProcess.spawnSync(
		'docker',
		[
			'run',
			'--rm',
			'-v',
			`${generator}:/work:ro`,
			'-w',
			'/work',
			'golang:1.27.3@sha256:e519d3b0a5b285e5aa53ab9eef02bc6bbb9cb04608389b743a136a9ce75f0d1e',
			'go',
			'run',
			'.'
		],
		options
	);
}
if (result.status !== 0) {
	process.stderr.write(result.stderr || String(result.error));
	process.exit(1);
}
const cases = result.stdout
	.trim()
	.split('\n')
	.map((line) => JSON.parse(line));
const fixture = {
	source: 'lightninglabs/taproot-assets/proof.CreateTapscriptProof',
	commit,
	input:
		'For count N, leaves i=0..N-1 have version 0xc0 and script [0x51, i+1].',
	cases
};
fs.writeFileSync(output, JSON.stringify(fixture, null, 2));
console.log(`Wrote ${cases.length} cases to ${path.relative(root, output)}.`);
