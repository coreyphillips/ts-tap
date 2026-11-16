import { expect } from 'chai';
import { builtinModules } from 'module';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..', '..');
const readJson = (p: string): Record<string, unknown> =>
	JSON.parse(fs.readFileSync(p, 'utf8'));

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
	const adapter = readJson(
		path.join(ROOT, 'packages', 'beignet', 'package.json')
	);
	// The Beignet the adapter is built against, so the list below follows a
	// Beignet upgrade without anyone copying it by hand.
	const beignet = readJson(
		findPackageJson('beignet', path.join(ROOT, 'packages', 'beignet'))
	);
	const beignetDeps = (beignet.dependencies ?? {}) as Record<string, string>;

	it('tests against the lowest Beignet version the adapter accepts', () => {
		const peers = adapter.peerDependencies as Record<string, string>;
		const dev = adapter.devDependencies as Record<string, string>;
		expect(beignet.version).to.equal(dev.beignet);
		// A range, so a host on a later Beignet in it resolves one copy. Its
		// floor is the version these tests run on.
		const range = /^>=(\d+)\.(\d+)\.(\d+) <(\d+)\.(\d+)\.(\d+)$/.exec(
			peers.beignet
		);
		expect(range, peers.beignet).to.not.equal(null);
		const [floor, ceiling] = [range!.slice(1, 4), range!.slice(4, 7)];
		expect(floor.join('.')).to.equal(beignet.version);
		const order = floor
			.map((part, i) => Number(part) - Number(ceiling[i]))
			.find((difference) => difference !== 0);
		expect(order).to.be.lessThan(0);
	});

	it('the adapter peers on exactly this version of the library', () => {
		const peers = adapter.peerDependencies as Record<string, string>;
		expect(peers[pkg.name as string]).to.equal(pkg.version);
	});

	// Beignet must never end up with two copies of a crypto library.
	it('runtime dependencies are a subset of beignet at the same versions', () => {
		for (const [name, version] of Object.entries(deps)) {
			expect(beignetDeps, name).to.have.property(name, version);
		}
		expect(pkg).to.not.have.property('optionalDependencies');
		expect(pkg).to.not.have.property('peerDependencies');
	});

	it('adapter dependencies that beignet also has are at its versions', () => {
		const shared = Object.entries(
			(adapter.dependencies ?? {}) as Record<string, string>
		).filter(([name]) => name in beignetDeps);
		expect(shared).to.not.deep.equal([]);
		for (const [name, version] of shared) {
			expect(beignetDeps, name).to.have.property(name, version);
		}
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
	'12-tx-block.hex':
		'f7db74b98afa22613f187580a67c30cbab85ee28c1530c3a2a193128e500de33',
	'70-tx-block.hex':
		'63102d02f3ea5de5d67506b79107600750b930d613c0d2fbf9901aec673e4fbb',
	'address_tlv_encoding_error_cases.json':
		'a6c265cce16f3ce9a111695bc9259e3193f6c5205728442a0d3fcd7ba8bf1599',
	'address_tlv_encoding_generated.json':
		'd727d4f40f60f0577a5be4fa5b9b456f18b02e1d5459cc5f22b56c09a390473c',
	'asset.hex':
		'55a6194e261c8b9012060bfccd2913c5b04a03a325d7cd51aa21752277eddb76',
	'asset_burn_key_generated.json':
		'903bd5afad3fbb861a460cb68a9f496a3114153247c82ec1c99d3ae6b395c054',
	'asset_tlv_encoding_error_cases.json':
		'c7a437798db7fe86144084464e35aa356e1d980ef1ff81212a1d71b64c9bdbb2',
	'asset_tlv_encoding_generated.json':
		'23ab3472629befc310e562b5580b507d4d1a61ac2f52be4468a0d54b2df1f2a4',
	'mssmt_tree_deletion.json':
		'5d10a999be1b28fa93439578ac1d3a50143d7097ca0c9ca0e910634cf287731e',
	'mssmt_tree_error_cases.json':
		'ae1ec3bda2a570019d1eac90c7b05e03e4043a7987c80a62a2926d6140ccd0ca',
	'mssmt_tree_proofs.json':
		'2590e686e2035e1ef29961711422a1a87385cf22d98d3d6fd1ca8d6d3f0732fb',
	'mssmt_tree_replacement.json':
		'29431af34f2833a9d82e7a0ac3383a88e238907a60804c9b73d4873cf22591c1',
	'odd-block.hex':
		'94bf6940d488080f205e31b3db60da354cfb087fe6da36e2ebe0b698e8d52fb3',
	'ownership-proof.hex':
		'39664956c056140b53ddbf6a9641b757165b5885c6f9b00dc7fb82860e1ac4e2',
	'packet.hex':
		'5d7baa9d924277bf49278b6968282417191f908399cf114da176aa7f483621cd',
	'proof-file.hex':
		'01ca22b9e251e0bd1909a32b960fc711af0664a8e6871862b110cd16840e2568',
	'proof-invalid-json-meta-reveal.hex':
		'f4326bb83b284650fc6a91fa6425457ac6d81266cdb01074c0ba394807fb1091',
	'proof.hex':
		'0cf97b6d4f2f9dcdb4ebfba83cc68c30abad3a130618ac5c0f41e8d3044af092',
	'proof_tlv_encoding_error_cases.json':
		'8bb4ea6310a984d2cbef5f02d7b8b9eb11b075ace6d3b2097ec38af30393254d',
	'proof_tlv_encoding_generated.json':
		'909080248b1f7312da9cc0805b0b60d58ae36a0e5618150717741883f1a2f58c',
	'proof_tlv_encoding_regtest.json':
		'5bbc3bfe6066b0ab1f7ee74ca216f0e9cb17f26203e4f37636a1a3e85bb8369a',
	'psbt_encoding_error_cases.json':
		'8fc99295ddab72c15b1010ec25c0676d7a8d0fb280491bd22e68b5b17c5004f4',
	'psbt_encoding_generated.json':
		'e1f4804e4772f97cf2e2c52c9cf9260e9e79b3090dfad9d92a34172296da517a',
	'vm_validation_generated.json':
		'505cbcd2271557febebca06dacac6fcfe41a9df71e72014b3c4ac166ef4936af',
	'vm_validation_generated_error_cases.json':
		'24856990e4f59d9b2e90ff5811d097907a2371d311f237599cd7b3af8cceb11d'
};

// SHA-256 of vectors from other projects, named in tests/testdata/README.md.
const EXTERNAL_VECTOR_SHA256: Record<string, string> = {
	'bip341/wallet-test-vectors.json':
		'403e19fb81dd1f31e745699216308f61fb403774b2aafa87b631b8f7c042d37f',
	'script_assets_taproot.json':
		'4ce47507223590aced934906f82d198c9d23eeb26918654dde0cfcc54ae3830b'
};

describe('vendored vectors', () => {
	for (const [name, digest] of Object.entries({
		...VECTOR_SHA256,
		...EXTERNAL_VECTOR_SHA256
	})) {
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
