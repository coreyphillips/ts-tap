import { expect } from 'chai';
import { builtinModules } from 'module';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const readJson = (p: string): Record<string, unknown> =>
	JSON.parse(fs.readFileSync(p, 'utf8'));

// beignet's runtime dependencies, from its package.json. This library may use
// only a subset of them, at exactly these versions, so beignet never ends up
// with two copies of a crypto library.
const BEIGNET_DEPENDENCIES: Record<string, string> = {
	'@bitcoinerlab/secp256k1': '1.0.5',
	'@brandonblack/musig': '^0.0.1-alpha.1',
	'@noble/hashes': '1.8.0',
	'@noble/secp256k1': '1.7.2',
	bech32: '2.0.0',
	bip21: '2.0.3',
	bip32: '4.0.0',
	bip39: '3.1.0',
	'bitcoin-address-validation': '2.2.3',
	'bitcoin-units': '0.3.0',
	'bitcoinjs-lib': '6.1.4',
	ecpair: '2.1.0',
	'lodash.clonedeep': '4.5.0'
};

const listFiles = (dir: string): string[] =>
	fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = path.join(dir, e.name);
		return e.isDirectory() ? listFiles(p) : [p];
	});

// Node resolution of `<name>/package.json`, done by hand because packages with
// an `exports` map need not export their package.json.
const findPackageJson = (name: string, from: string): string => {
	for (let dir = from; ; dir = path.dirname(dir)) {
		const p = path.join(dir, 'node_modules', name, 'package.json');
		if (fs.existsSync(p)) return p;
		if (path.dirname(dir) === dir) throw new Error(`cannot find ${name}`);
	}
};

describe('runtime constraints', () => {
	const pkg = readJson(path.join(ROOT, 'package.json'));
	const deps = (pkg.dependencies ?? {}) as Record<string, string>;

	it('runtime dependencies are a subset of beignet at the same versions', () => {
		for (const [name, version] of Object.entries(deps)) {
			expect(BEIGNET_DEPENDENCIES, name).to.have.property(name, version);
		}
		expect(pkg).to.not.have.property('optionalDependencies');
		expect(pkg).to.not.have.property('peerDependencies');
	});

	it('no runtime dependency, direct or transitive, is a native addon', () => {
		const seen = new Set<string>();
		const visit = (name: string, from: string): void => {
			const pkgPath = findPackageJson(name, from);
			if (seen.has(pkgPath)) return;
			seen.add(pkgPath);
			const dir = path.dirname(pkgPath);
			const dep = readJson(pkgPath);
			const scripts = (dep.scripts ?? {}) as Record<string, string>;
			for (const hook of ['preinstall', 'install', 'postinstall']) {
				expect(scripts, `${name} ${hook}`).to.not.have.property(hook);
			}
			expect(dep, name).to.not.have.property('gypfile');
			expect(fs.existsSync(path.join(dir, 'binding.gyp')), name).to.equal(
				false
			);
			for (const child of Object.keys(
				(dep.dependencies ?? {}) as Record<string, string>
			)) {
				visit(child, dir);
			}
		};
		for (const name of Object.keys(deps)) visit(name, ROOT);
		expect(seen.size).to.be.greaterThan(0);
	});

	it('src/ imports no Node built-in module', () => {
		const builtins = new Set(
			builtinModules.flatMap((m) => [m, `node:${m}`, m.split('/')[0]])
		);
		const spec =
			/(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s*['"]([^'"]+)['"]/g;
		const offenders: string[] = [];
		for (const file of listFiles(path.join(ROOT, 'src'))) {
			if (!file.endsWith('.ts')) continue;
			const src = fs.readFileSync(file, 'utf8');
			for (const m of src.matchAll(spec)) {
				const name = m[1] ?? m[2] ?? m[3] ?? m[4];
				if (builtins.has(name) || name.startsWith('node:')) {
					offenders.push(`${path.relative(ROOT, file)}: ${name}`);
				}
			}
		}
		expect(offenders).to.deep.equal([]);
	});
});

// SHA-256 of each file as fetched from taproot-assets at the commit named in
// tests/testdata/README.md. A mismatch means a vector was edited.
const VECTOR_SHA256: Record<string, string> = {
	'address_tlv_encoding_error_cases.json':
		'a6c265cce16f3ce9a111695bc9259e3193f6c5205728442a0d3fcd7ba8bf1599',
	'address_tlv_encoding_generated.json':
		'd727d4f40f60f0577a5be4fa5b9b456f18b02e1d5459cc5f22b56c09a390473c',
	'asset_burn_key_generated.json':
		'903bd5afad3fbb861a460cb68a9f496a3114153247c82ec1c99d3ae6b395c054',
	'asset_tlv_encoding_error_cases.json':
		'c7a437798db7fe86144084464e35aa356e1d980ef1ff81212a1d71b64c9bdbb2',
	'asset_tlv_encoding_generated.json':
		'23ab3472629befc310e562b5580b507d4d1a61ac2f52be4468a0d54b2df1f2a4',
	'asset.hex':
		'55a6194e261c8b9012060bfccd2913c5b04a03a325d7cd51aa21752277eddb76',
	'mssmt_tree_deletion.json':
		'5d10a999be1b28fa93439578ac1d3a50143d7097ca0c9ca0e910634cf287731e',
	'mssmt_tree_error_cases.json':
		'ae1ec3bda2a570019d1eac90c7b05e03e4043a7987c80a62a2926d6140ccd0ca',
	'mssmt_tree_proofs.json':
		'2590e686e2035e1ef29961711422a1a87385cf22d98d3d6fd1ca8d6d3f0732fb',
	'mssmt_tree_replacement.json':
		'29431af34f2833a9d82e7a0ac3383a88e238907a60804c9b73d4873cf22591c1'
};

describe('vendored vectors', () => {
	for (const [name, digest] of Object.entries(VECTOR_SHA256)) {
		it(`${name} is unmodified`, () => {
			const data = fs.readFileSync(
				path.join(__dirname, '..', 'testdata', name)
			);
			expect(crypto.createHash('sha256').update(data).digest('hex')).to.equal(
				digest
			);
		});
	}
});
