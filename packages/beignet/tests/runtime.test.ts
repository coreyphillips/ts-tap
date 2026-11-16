import { expect } from 'chai';
import { spawnSync } from 'child_process';
import { builtinModules } from 'module';
import fs from 'fs';
import path from 'path';

const PACKAGE = path.join(__dirname, '..');

// Loads `entry` in a fresh process and reports every module it loaded and
// every Node built-in it asked for.
const load = (
	entry: string
): { files: string[]; builtins: string[]; error?: string } => {
	const script = `
		const Module = require('module');
		const builtins = new Set(Module.builtinModules);
		const asked = new Set();
		const load = Module._load;
		Module._load = function (request) {
			const name = request.replace(/^node:/, '');
			if (builtins.has(name) || builtins.has(name.split('/')[0])) asked.add(name);
			return load.apply(this, arguments);
		};
		require(${JSON.stringify(entry)});
		process.stdout.write(JSON.stringify({
			files: Object.keys(require.cache),
			builtins: [...asked]
		}));
	`;
	const run = spawnSync(
		process.execPath,
		[
			'--require',
			path.join(PACKAGE, '..', '..', 'scripts', 'register-ts.cjs'),
			'-e',
			script
		],
		{
			cwd: PACKAGE,
			encoding: 'utf8',
			env: {
				...process.env,
				TS_REGISTER_PROJECT: path.join(PACKAGE, 'tsconfig.json')
			}
		}
	);
	if (run.status !== 0) return { files: [], builtins: [], error: run.stderr };
	return JSON.parse(run.stdout);
};

describe('adapter runtime constraints', function () {
	this.timeout(60000);

	it('src/ imports no Node built-in module, and a Beignet subpath only in the one module the Lightning entry reaches the engine through', () => {
		const builtins = new Set(
			builtinModules.flatMap((m) => [m, `node:${m}`, m.split('/')[0]])
		);
		const spec =
			/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g;
		const offenders: string[] = [];
		const dir = path.join(PACKAGE, 'src');
		for (const file of fs.readdirSync(dir)) {
			const src = fs.readFileSync(path.join(dir, file), 'utf8');
			for (const m of src.matchAll(spec)) {
				const name = m[1] ?? m[2] ?? m[3] ?? m[4];
				// The Lightning entry is for a host that runs the engine's own
				// Lightning node, and this module is its only way to it.
				if (
					file === 'lightning-engine.ts' &&
					(name === 'beignet/lightning' || name === 'beignet/package.json')
				)
					continue;
				if (
					builtins.has(name) ||
					name.startsWith('node:') ||
					name.startsWith('beignet/')
				)
					offenders.push(`${file}: ${name}`);
			}
		}
		expect(offenders).to.deep.equal([]);
	});

	it('loads no Node built-in that Beignet itself does not, and neither the Lightning stack nor the mailbox cipher', () => {
		const adapter = load(path.join(PACKAGE, 'src', 'index.ts'));
		expect(adapter.error).to.equal(undefined);
		// The host wallet already loads these (through bitcoinjs-lib, noble and
		// its Electrum client), so a platform that runs Beignet provides them.
		const wallet = load('beignet');
		expect(wallet.error).to.equal(undefined);
		const extra = adapter.builtins.filter((b) => !wallet.builtins.includes(b));
		expect(extra).to.deep.equal([]);
		const lightning = path.join('beignet', 'dist', 'lightning', 'index.js');
		expect(adapter.files.filter((f) => f.endsWith(lightning))).to.deep.equal(
			[]
		);
		expect(
			adapter.files.filter((f) =>
				f.includes(`${path.sep}@noble${path.sep}ciphers${path.sep}`)
			)
		).to.deep.equal([]);
	});
});
