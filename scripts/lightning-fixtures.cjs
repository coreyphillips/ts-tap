#!/usr/bin/env node
/*
 * Regenerate the asset Lightning fixtures under tests/fixtures.
 *
 * Copied files come byte for byte from taproot-assets at the tapd pin.
 * Generated files are printed by the Go programs in scripts/lightning-check,
 * which run against the tapd module its go.mod requires. Go runs in the
 * pinned Docker image, or with TAP_GO when it points to Go 1.27.3. Set
 * TAP_GO_MODCACHE to a directory to keep the Go module cache between Docker
 * runs. A name as an argument limits the run to that fixture set.
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const root = path.resolve(__dirname, '..');
const generator = path.join(root, 'scripts/lightning-check');
const testdata = path.join(root, 'tests/testdata');
const IMAGE =
	'golang:1.27.3@sha256:e519d3b0a5b285e5aa53ab9eef02bc6bbb9cb04608389b743a136a9ce75f0d1e';

/* Each set: files copied from the pin, and files a Go package prints. */
const SETS = {
	tapchannelmsg: {
		copied: {
			from: 'tapchannelmsg/testdata/compat/v0.8',
			to: 'tests/fixtures/tapchannelmsg',
			names: ['funding-blob.hexdump', 'commitment-blob.hexdump']
		},
		generated: [
			{
				package: './messages',
				output: 'tests/fixtures/tapchannelmsg/records-go.json'
			}
		]
	},
	rfq: {
		copied: {
			from: 'rfqmsg/testdata/compat/v0.8',
			to: 'tests/fixtures/rfq',
			names: ['request.hex', 'accept.hex', 'reject.hex']
		},
		generated: [
			{ package: './rfqmath', output: 'tests/fixtures/rfq/math-go.json' }
		]
	}
};

const commit = /ARG TAPD_COMMIT=([0-9a-f]{40})/.exec(
	fs.readFileSync(path.join(root, 'docker/tapd.Dockerfile'), 'utf8')
)[1];
const required = /taproot-assets v\S+-([0-9a-f]{12})\n/.exec(
	fs.readFileSync(path.join(generator, 'go.mod'), 'utf8')
);
if (!required || !commit.startsWith(required[1]))
	throw new Error(
		`scripts/lightning-check/go.mod must require taproot-assets at ${commit}`
	);

const runGo = (pkg) => {
	const go = process.env.TAP_GO;
	const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
	if (go) {
		const version = childProcess.spawnSync(go, ['version'], options);
		if (version.status !== 0 || !/go1\.27\.3\b/.test(version.stdout))
			throw new Error('TAP_GO must point to Go 1.27.3, the tapd pin');
		return childProcess.spawnSync(go, ['run', pkg], {
			...options,
			cwd: generator,
			env: { ...process.env, TS_TAP_TESTDATA: testdata }
		});
	}
	const cache = process.env.TAP_GO_MODCACHE;
	return childProcess.spawnSync(
		'docker',
		[
			'run',
			'--rm',
			'-v',
			`${generator}:/work:ro`,
			'-v',
			`${testdata}:/testdata:ro`,
			...(cache ? ['-v', `${path.resolve(cache)}:/go/pkg/mod`] : []),
			'-e',
			'TS_TAP_TESTDATA=/testdata',
			'-w',
			'/work',
			IMAGE,
			'go',
			'run',
			pkg
		],
		options
	);
};

const main = async () => {
	const only = process.argv[2];
	if (only && !SETS[only])
		throw new Error(`Unknown fixture set ${only}: ${Object.keys(SETS)}`);
	for (const [name, set] of Object.entries(SETS)) {
		if (only && only !== name) continue;
		for (const file of set.copied?.names ?? []) {
			const url = `https://raw.githubusercontent.com/lightninglabs/taproot-assets/${commit}/${set.copied.from}/${file}`;
			const response = await fetch(url);
			if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
			fs.writeFileSync(
				path.join(root, set.copied.to, file),
				Buffer.from(await response.arrayBuffer())
			);
		}
		for (const { package: pkg, output } of set.generated ?? []) {
			const result = runGo(pkg);
			if (result.status !== 0) {
				process.stderr.write(result.stderr || String(result.error));
				process.exit(1);
			}
			fs.writeFileSync(
				path.join(root, output),
				JSON.stringify(JSON.parse(result.stdout), null, 2) + '\n'
			);
			console.log(`Wrote ${output}.`);
		}
	}
};

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
