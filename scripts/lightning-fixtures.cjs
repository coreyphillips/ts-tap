#!/usr/bin/env node
/*
 * Regenerate the asset Lightning fixtures under tests/fixtures.
 *
 * Copied files come byte for byte from taproot-assets at the tapd pin.
 * Generated files are printed by the Go programs in scripts/lightning-check,
 * which run against the tapd module its go.mod requires. A fixture that
 * needs a function tapd does not export is printed by a test file run
 * inside a checkout of taproot-assets at the pin. Go runs in the pinned Docker
 * image, or with TAP_GO when it points to Go 1.27.3. Set TAP_GO_MODCACHE to
 * a directory to keep the Go module cache between Docker runs. A name as an
 * argument limits the run to that fixture set, and `--copied` to the files
 * that are copied, which need no Go.
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const root = path.resolve(__dirname, '..');
const generator = path.join(root, 'scripts/lightning-check');
const testdata = path.join(root, 'tests/testdata');
const IMAGE =
	'golang:1.27.3@sha256:e519d3b0a5b285e5aa53ab9eef02bc6bbb9cb04608389b743a136a9ce75f0d1e';

/*
 * Each set: groups of files copied from the pin, and files Go prints. The
 * fuzz groups are the seeds upstream's fuzzing kept: inputs a decoder must
 * refuse without harm. A generated file
 * names a package of scripts/lightning-check to run, or a test file under
 * its testdata to run inside a package of the tapd checkout, where `marker`
 * starts the line that carries the JSON and `wrap` builds the file from it.
 */
const SETS = {
	tapchannelmsg: {
		copied: [
			{
				from: 'tapchannelmsg/testdata/compat/v0.8',
				to: 'tests/fixtures/tapchannelmsg',
				names: [
					'funding-blob.hexdump',
					'commitment-blob.hexdump',
					'htlc-blob.hexdump'
				]
			},
			{
				from: 'tapchannelmsg/testdata/fuzz/FuzzTapChannelTLVDecode',
				to: 'tests/fixtures/tapchannelmsg/fuzz',
				names: ['fb1f5937df190621']
			}
		],
		generated: [
			{
				package: './messages',
				output: 'tests/fixtures/tapchannelmsg/records-go.json'
			}
		]
	},
	rfq: {
		copied: [
			{
				from: 'rfqmsg/testdata/compat/v0.8',
				to: 'tests/fixtures/rfq',
				names: ['request.hex', 'accept.hex', 'reject.hex', 'htlc.hex']
			},
			{
				from: 'rfqmsg/testdata/fuzz/FuzzRfqTLVDecode',
				to: 'tests/fixtures/rfq/fuzz',
				names: ['b184fad5c0752fd2', 'b25be53f25502671']
			}
		],
		generated: [
			{ package: './rfqmath', output: 'tests/fixtures/rfq/math-go.json' }
		]
	},
	htlc: {
		generated: [
			{ package: './htlc', output: 'tests/fixtures/lightning-htlc-go.json' }
		]
	},
	tapchannel: {
		generated: [
			{
				package: './allocation',
				output: 'tests/fixtures/channel-allocation-go.json'
			},
			{
				upstreamTest: {
					file: 'testdata/close_allocation_test.go',
					package: 'tapchannel',
					run: 'TestExportCloseAllocation',
					marker: 'close-vectors:'
				},
				wrap: (cases) => ({ upstream: commit, cases }),
				output: 'tests/fixtures/tapchannel-close-layout.json'
			}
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

/*
 * Runs in scripts/lightning-check with $GO set: fetches taproot-assets at
 * the pin into a temporary directory, adds the test file to the package and
 * runs that one test. The module cache cannot stand in for the checkout,
 * because tapd's go.mod replaces taprpc with a directory a module zip omits.
 */
const UPSTREAM_TEST = [
	'set -e',
	'tmp=$(mktemp -d)',
	'trap \'rm -rf "$tmp"\' EXIT',
	'git -C "$tmp" init -q',
	`git -C "$tmp" fetch -q --depth 1 https://github.com/lightninglabs/taproot-assets ${commit}`,
	'git -C "$tmp" checkout -q FETCH_HEAD',
	'cp "$1" "$tmp/$2/ts_tap_fixture_test.go"',
	'cd "$tmp"',
	'"$GO" test "./$2" -run "^$3$" -count=1 -v'
].join('\n');

/* Runs `go <args>`, or the shell script `sh`, in scripts/lightning-check. */
const runGo = ({ args, sh }) => {
	const go = process.env.TAP_GO;
	const options = { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };
	if (go) {
		const version = childProcess.spawnSync(go, ['version'], options);
		if (version.status !== 0 || !/go1\.27\.3\b/.test(version.stdout))
			throw new Error('TAP_GO must point to Go 1.27.3, the tapd pin');
		const env = { ...process.env, TS_TAP_TESTDATA: testdata, GO: go };
		return sh
			? childProcess.spawnSync('sh', ['-c', sh.script, 'sh', ...sh.args], {
					...options,
					cwd: generator,
					env
				})
			: childProcess.spawnSync(go, args, { ...options, cwd: generator, env });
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
			'-e',
			'GO=go',
			'-w',
			'/work',
			IMAGE,
			...(sh ? ['sh', '-c', sh.script, 'sh', ...sh.args] : ['go', ...args])
		],
		options
	);
};

/* The JSON a generated file is built from. */
const generate = ({ package: pkg, upstreamTest }) => {
	const result = upstreamTest
		? runGo({
				sh: {
					script: UPSTREAM_TEST,
					args: [upstreamTest.file, upstreamTest.package, upstreamTest.run]
				}
			})
		: runGo({ args: ['run', pkg] });
	if (result.status !== 0) {
		process.stderr.write(
			(result.stdout || '') + (result.stderr || String(result.error))
		);
		process.exit(1);
	}
	if (!upstreamTest) return JSON.parse(result.stdout);
	const line = result.stdout
		.split('\n')
		.find((row) => row.startsWith(upstreamTest.marker));
	if (!line)
		throw new Error(`${upstreamTest.run} printed no ${upstreamTest.marker}`);
	return JSON.parse(line.slice(upstreamTest.marker.length));
};

const main = async () => {
	const args = process.argv.slice(2);
	const copiedOnly = args.includes('--copied');
	const only = args.find((arg) => !arg.startsWith('--'));
	if (only && !SETS[only])
		throw new Error(`Unknown fixture set ${only}: ${Object.keys(SETS)}`);
	for (const [name, set] of Object.entries(SETS)) {
		if (only && only !== name) continue;
		for (const group of set.copied ?? []) {
			fs.mkdirSync(path.join(root, group.to), { recursive: true });
			for (const file of group.names) {
				const url = `https://raw.githubusercontent.com/lightninglabs/taproot-assets/${commit}/${group.from}/${file}`;
				const response = await fetch(url);
				if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
				fs.writeFileSync(
					path.join(root, group.to, file),
					Buffer.from(await response.arrayBuffer())
				);
				console.log(`Copied ${group.to}/${file}.`);
			}
		}
		for (const file of copiedOnly ? [] : (set.generated ?? [])) {
			const data = generate(file);
			fs.writeFileSync(
				path.join(root, file.output),
				JSON.stringify(file.wrap ? file.wrap(data) : data, null, 2) + '\n'
			);
			console.log(`Wrote ${file.output}.`);
		}
	}
};

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
