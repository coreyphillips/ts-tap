#!/usr/bin/env node
/*
 * npm audit with a reviewed allowlist. An advisory against a runtime
 * dependency fails at any severity, since it ships. One that reaches only dev
 * dependencies fails when critical and is otherwise reported and left to
 * Dependabot.
 */
const childProcess = require('child_process');
const path = require('path');
const root = path.resolve(__dirname, '..');

// Each entry says why it cannot be fixed yet and why it does not apply.
const allowed = {
	'GHSA-8vv3-6qpc-gpw6':
		"bitcoinjs-lib 6.1.4 is pinned by beignet 0.36.1, and the adapter's runtime dependencies must stay a subset of Beignet's. The flaw is in block merkle root computation, which neither the adapter nor Beignet calls."
};

const audit = (args) => {
	const result = childProcess.spawnSync('npm', ['audit', '--json', ...args], {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024
	});
	let report;
	try {
		report = JSON.parse(result.stdout);
	} catch {
		throw new Error(`npm audit printed no report: ${result.stderr}`);
	}
	if (report.error)
		throw new Error(`npm audit failed: ${report.error.summary}`);
	const advisories = new Map();
	for (const vulnerability of Object.values(report.vulnerabilities ?? {}))
		for (const via of vulnerability.via)
			if (typeof via === 'object') advisories.set(via.url, via);
	return [...advisories.values()];
};

const runtime = new Set(audit(['--omit=dev']).map((advisory) => advisory.url));
const seen = new Set();
let failures = 0;
for (const advisory of audit([])) {
	const id = advisory.url.split('/').pop();
	const scope = runtime.has(advisory.url) ? 'runtime' : 'dev';
	const blocking = scope === 'runtime' || advisory.severity === 'critical';
	const status = allowed[id] ? 'allowed' : blocking ? 'FAIL' : 'reported';
	seen.add(id);
	if (status === 'FAIL') failures++;
	console.log(
		[status, advisory.severity, scope, advisory.name, id, advisory.title].join(
			'\t'
		)
	);
}
for (const id of Object.keys(allowed))
	if (!seen.has(id))
		console.log(`${id} no longer applies; remove it from the allowlist.`);
if (failures) {
	console.error(`${failures} advisories need a fix or an allowlist entry.`);
	process.exit(1);
}
console.log('No blocking advisories.');
