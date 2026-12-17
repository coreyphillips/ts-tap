#!/usr/bin/env node
/*
 * Builds the release tarballs a host vendors: ts-tap and @ts-tap/beignet.
 *
 *   npm run pack:release -- <out-dir> [--beignet <version>] [--allow-dirty]
 *
 * Installs from the lockfile, builds both packages, stamps each build with
 * the source commit, and packs them into <out-dir> beside a SHA256SUMS file.
 * The build leaves the text of src/ out of the source maps, and a tarball
 * that carries any of it is refused: a host may publish what it vendors.
 * It then installs the tarballs with Beignet into an empty CommonJS project
 * and fails unless every entry point loads, `npm ls` is clean, and npm
 * resolved one copy of Beignet and of each library the packages share with it.
 *
 * `--beignet` is the Beignet version to install them with, by default the
 * one the adapter is tested on. A working tree with uncommitted changes is
 * refused unless `--allow-dirty` is given, which marks the commit `-dirty`.
 * Set SOURCE_DATE_EPOCH to fix the build time, so one commit always packs to
 * the same bytes.
 */
const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const PACKAGES = [root, path.join(root, 'packages', 'beignet')];
const USAGE =
	'usage: npm run pack:release -- <out-dir> [--beignet <version>] [--allow-dirty]';
/** Scripts npm runs when a package is installed as a dependency. */
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];
const INSTALLED_FIELDS = [
	'dependencies',
	'peerDependencies',
	'optionalDependencies'
];
/**
 * Passed to tsc for a release build. tsconfig.json embeds the sources in
 * the maps so a local build can be debugged without src/; a tarball keeps
 * the maps, which name each source file and line, and none of the text.
 */
const RELEASE_TSC_ARGS = ['--inlineSources', 'false'];

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The file `npm pack` writes for a package. */
const tarballName = ({ name, version }) =>
	`${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/**
 * Why a manifest cannot ship in a tarball, one line per problem. A `file:`,
 * git, URL or alias spec does not resolve on the machine that installs the
 * tarball, and an install script would run there.
 */
const manifestProblems = (manifest) => {
	const problems = [];
	for (const field of INSTALLED_FIELDS)
		for (const [name, spec] of Object.entries(manifest[field] ?? {}))
			if (typeof spec !== 'string' || !/^[0-9A-Za-z.^~<>=|*+ -]+$/.test(spec))
				problems.push(
					`${manifest.name} ${field}.${name} is "${spec}", not a registry version`
				);
	for (const script of INSTALL_SCRIPTS)
		if (manifest.scripts?.[script] !== undefined)
			problems.push(`${manifest.name} has a ${script} script`);
	if (manifest.gypfile) problems.push(`${manifest.name} sets gypfile`);
	return problems;
};

/** True when a source map carries the text of a source file. */
const embedsSources = (map) =>
	Array.isArray(map?.sourcesContent) &&
	map.sourcesContent.some((text) => text !== null && text !== undefined);

/**
 * Why the unpacked files of a tarball give away the sources, one line per
 * problem: a source map with the text of a file in it, or a TypeScript file
 * that is not a declaration.
 */
const sourceProblems = (name, dir) => {
	const embedded = [];
	const sources = [];
	const walk = (at) => {
		for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
			const file = path.join(at, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (entry.name.endsWith('.map')) {
				let map;
				try {
					map = JSON.parse(fs.readFileSync(file, 'utf8'));
				} catch {
					map = undefined;
				}
				// A map that does not parse cannot be shown to be free of them.
				if (map === undefined || embedsSources(map)) embedded.push(file);
			} else if (
				/\.[cm]?ts$/.test(entry.name) &&
				!/\.d\.[cm]?ts$/.test(entry.name)
			)
				sources.push(file);
		}
	};
	walk(dir);
	const rel = (file) => path.relative(dir, file).split(path.sep).join('/');
	const problems = [];
	if (embedded.length)
		problems.push(
			`${name} embeds source text in ${embedded.length} source map${embedded.length === 1 ? '' : 's'}, the first ${rel(embedded.sort()[0])}`
		);
	for (const file of sources.sort())
		problems.push(`${name} ships the source file ${rel(file)}`);
	return problems;
};

const fail = (message) => {
	throw new Error(message);
};

const spawn = (cmd, args, opts) => {
	const result = childProcess.spawnSync(cmd, args, {
		cwd: root,
		encoding: 'utf8',
		maxBuffer: 64 * 1024 * 1024,
		...opts
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		fail(
			`${cmd} ${args.join(' ')} exited with ${result.status}\n${result.stdout ?? ''}${result.stderr ?? ''}`
		);
	return result.stdout;
};
/** Runs a step whose output the caller should see as it happens. */
const step = (cmd, args, opts) => {
	console.log(`\n> ${cmd} ${args.join(' ')}`);
	spawn(cmd, args, { stdio: 'inherit', ...opts });
};
const capture = (cmd, args, opts) => spawn(cmd, args, opts);

const parseArgs = (argv) => {
	const args = { allowDirty: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--allow-dirty') args.allowDirty = true;
		else if (argv[i] === '--beignet') args.beignet = argv[++i] ?? fail(USAGE);
		else if (argv[i].startsWith('-') || args.out !== undefined) fail(USAGE);
		else args.out = argv[i];
	}
	if (args.out === undefined) fail(USAGE);
	return args;
};

/** The commit being packed, refusing a tree that differs from it. */
const sourceCommit = (out, allowDirty) => {
	// The output directory may sit inside the repository.
	const inside = path.relative(root, out);
	const pathspec =
		inside && !inside.startsWith('..') && !path.isAbsolute(inside)
			? ['--', '.', `:(exclude)${inside}`]
			: [];
	const changes = capture('git', ['status', '--porcelain', ...pathspec]).trim();
	if (changes && !allowDirty)
		fail(
			`the working tree differs from HEAD, so no commit describes this build:\n${changes}\nCommit the changes, or pass --allow-dirty.`
		);
	return (
		capture('git', ['rev-parse', 'HEAD']).trim() + (changes ? '-dirty' : '')
	);
};

const buildTime = () => {
	const epoch = process.env.SOURCE_DATE_EPOCH;
	if (epoch === undefined) return new Date().toISOString();
	if (!/^\d+$/.test(epoch))
		fail(`SOURCE_DATE_EPOCH is "${epoch}", not seconds`);
	return new Date(Number(epoch) * 1000).toISOString();
};

/** Installs the tarballs beside Beignet in an empty project and checks the result. */
const smokeTest = (tarballs, manifests, beignet, info) => {
	const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tap-pack-'));
	try {
		fs.writeFileSync(
			path.join(project, 'package.json'),
			JSON.stringify({ name: 'pack-smoke', version: '0.0.0', private: true })
		);
		// Prefer the versions pinned by both packages and Beignet when a
		// transitive range also accepts a newer patch of a shared dependency.
		// Nothing here needs a dependency's install script to load.
		step(
			'npm',
			[
				'install',
				'--no-audit',
				'--no-fund',
				'--ignore-scripts',
				'--prefer-dedupe',
				`beignet@${beignet}`,
				...tarballs
			],
			{ cwd: project }
		);
		// Exits non-zero for a missing, invalid or extraneous package, an
		// unmet peer range included.
		const tree = JSON.parse(
			capture('npm', ['ls', '--all', '--json'], { cwd: project })
		);
		if (tree.problems?.length) fail(`npm ls: ${tree.problems.join('\n')}`);

		const locked = Object.keys(
			readJson(path.join(project, 'package-lock.json')).packages
		);
		const copies = (name) =>
			locked.filter(
				(key) =>
					key === `node_modules/${name}` ||
					key.endsWith(`/node_modules/${name}`)
			);
		// One copy of Beignet, of each package, and of every library a package
		// and Beignet both depend on.
		const beignetDeps =
			readJson(path.join(project, 'node_modules', 'beignet', 'package.json'))
				.dependencies ?? {};
		const shared = new Set(['beignet', 'bitcoinjs-lib']);
		for (const manifest of manifests) {
			shared.add(manifest.name);
			for (const name of Object.keys(manifest.dependencies ?? {}))
				if (name in beignetDeps) shared.add(name);
		}
		for (const name of shared)
			if (copies(name).length !== 1)
				fail(
					`npm resolved ${copies(name).length} copies of ${name}: ${copies(name).join(', ')}`
				);
		for (const manifest of manifests) {
			const nested = locked.filter((key) =>
				key.startsWith(`node_modules/${manifest.name}/node_modules/`)
			);
			if (nested.length)
				fail(`${manifest.name} got its own copy of ${nested.join(', ')}`);
		}

		const entries = manifests.flatMap((manifest) =>
			Object.keys(manifest.exports ?? { '.': 0 }).map((key) =>
				path.posix.join(manifest.name, key)
			)
		);
		const probe = `
			const loaded = {};
			for (const id of ${JSON.stringify(entries)})
				loaded[id] = Object.keys(require(id)).length;
			const builds = ${JSON.stringify(manifests.map((m) => m.name))}.map(
				(id) => require(id).buildInfo()
			);
			process.stdout.write(JSON.stringify({ loaded, builds }));
		`;
		const { loaded, builds } = JSON.parse(
			capture(process.execPath, ['-e', probe], { cwd: project })
		);
		for (const id of entries)
			if (!loaded[id]) fail(`require('${id}') exported nothing`);
		for (const build of builds)
			if (build?.commit !== info.commit || build?.builtAt !== info.builtAt)
				fail(`buildInfo() returned ${JSON.stringify(build)}`);
		console.log(
			`\nInstalled with beignet@${beignet}: ${entries.length} entry points load, npm ls is clean, one copy each of ${[...shared].join(', ')}.`
		);
	} finally {
		fs.rmSync(project, { recursive: true, force: true });
	}
};

const main = () => {
	const args = parseArgs(process.argv.slice(2));
	const out = path.resolve(args.out);
	const info = {
		commit: sourceCommit(out, args.allowDirty),
		builtAt: buildTime()
	};
	const beignet =
		args.beignet ??
		readJson(path.join(PACKAGES[1], 'package.json')).devDependencies.beignet;

	step('npm', ['ci']);
	// build:all, with the release arguments handed to each package's tsc.
	step('npm', ['run', 'build', '--', ...RELEASE_TSC_ARGS]);
	step('npm', [
		'run',
		'build',
		'--workspace=@ts-tap/beignet',
		'--',
		...RELEASE_TSC_ARGS
	]);

	const manifests = PACKAGES.map((dir) =>
		readJson(path.join(dir, 'package.json'))
	);
	if (manifests[1].peerDependencies[manifests[0].name] !== manifests[0].version)
		fail(
			`${manifests[1].name} must peer on ${manifests[0].name} ${manifests[0].version} exactly`
		);
	const stamps = PACKAGES.map((dir) =>
		path.join(dir, 'dist', 'build-info.json')
	);
	const unstamped = stamps.map((file) => fs.readFileSync(file));
	fs.mkdirSync(out, { recursive: true });
	const tarballs = manifests.map((manifest) =>
		path.join(out, tarballName(manifest))
	);
	try {
		for (const file of stamps)
			fs.writeFileSync(file, `${JSON.stringify(info, null, '\t')}\n`);
		for (const [i, dir] of PACKAGES.entries()) {
			fs.rmSync(tarballs[i], { force: true });
			// No lifecycle script may rebuild over the stamped build.
			capture('npm', ['pack', '--ignore-scripts', '--pack-destination', out], {
				cwd: dir
			});
			if (!fs.existsSync(tarballs[i])) fail(`npm pack wrote no ${tarballs[i]}`);
		}
	} finally {
		// A later run from dist/ is an ordinary build again.
		for (const [i, file] of stamps.entries())
			fs.writeFileSync(file, unstamped[i]);
	}

	const problems = [];
	for (const [i, file] of tarballs.entries()) {
		const packed = JSON.parse(
			capture('tar', ['-xOzf', file, 'package/package.json'])
		);
		problems.push(...manifestProblems(packed));
		const files = capture('tar', ['-tzf', file]).split('\n');
		if (files.some((name) => path.posix.basename(name) === 'binding.gyp'))
			problems.push(`${manifests[i].name} ships a binding.gyp`);
		const stamped = capture('tar', [
			'-xOzf',
			file,
			'package/dist/build-info.json'
		]);
		if (JSON.parse(stamped).commit !== info.commit)
			problems.push(`${manifests[i].name} is not stamped with ${info.commit}`);
		const unpacked = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tap-unpack-'));
		try {
			capture('tar', ['-xzf', file, '-C', unpacked]);
			problems.push(...sourceProblems(manifests[i].name, unpacked));
		} finally {
			fs.rmSync(unpacked, { recursive: true, force: true });
		}
	}
	if (problems.length) fail(problems.join('\n'));

	smokeTest(tarballs, manifests, beignet, info);

	const sums = tarballs.map((file) => {
		const digest = crypto
			.createHash('sha256')
			.update(fs.readFileSync(file))
			.digest('hex');
		return `${digest}  ${path.basename(file)}`;
	});
	fs.writeFileSync(path.join(out, 'SHA256SUMS'), `${sums.join('\n')}\n`);
	console.log(`\ncommit   ${info.commit}\nbuiltAt  ${info.builtAt}\n`);
	for (const [i, file] of tarballs.entries())
		console.log(`${sums[i]}  (${fs.statSync(file).size} bytes)`);
	console.log(`\nWrote ${tarballs.length} tarballs and SHA256SUMS to ${out}`);
};

if (require.main === module) {
	try {
		main();
	} catch (error) {
		console.error(`pack:release failed: ${error.message}`);
		process.exit(1);
	}
}

module.exports = { manifestProblems, sourceProblems, tarballName };
