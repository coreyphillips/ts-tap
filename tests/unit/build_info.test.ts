import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildInfo, readBuildInfo } from '../../src';

const ROOT = path.join(__dirname, '..', '..');
const pack = require('../../scripts/pack-release.cjs') as {
	manifestProblems(manifest: Record<string, unknown>): string[];
	sourceProblems(name: string, dir: string): string[];
	tarballName(manifest: { name: string; version: string }): string;
};
const manifest = (dir: string): Record<string, unknown> =>
	JSON.parse(fs.readFileSync(path.join(ROOT, dir, 'package.json'), 'utf8'));

describe('build info', () => {
	it('is undefined for a build pack:release did not stamp', () => {
		expect(buildInfo()).to.equal(undefined);
		expect(readBuildInfo({})).to.equal(undefined);
		expect(readBuildInfo({ commit: 'abc' })).to.equal(undefined);
		expect(readBuildInfo({ builtAt: '2026-01-01T00:00:00.000Z' })).to.equal(
			undefined
		);
	});

	it('returns the commit and time of a stamped build', () => {
		const stamped = { commit: 'abc', builtAt: '2026-01-01T00:00:00.000Z' };
		expect(readBuildInfo({ ...stamped, extra: 1 } as never)).to.deep.equal(
			stamped
		);
	});

	it('checks in an unstamped record for each package', () => {
		for (const dir of ['src', 'packages/beignet/src'])
			expect(
				JSON.parse(
					fs.readFileSync(path.join(ROOT, dir, 'build-info.json'), 'utf8')
				)
			).to.deep.equal({ commit: '', builtAt: '' });
	});
});

describe('release tarballs', () => {
	it('names each tarball as npm pack does', () => {
		expect(pack.tarballName({ name: 'ts-tap', version: '0.0.1' })).to.equal(
			'ts-tap-0.0.1.tgz'
		);
		expect(
			pack.tarballName({ name: '@ts-tap/beignet', version: '1.2.3' })
		).to.equal('ts-tap-beignet-1.2.3.tgz');
	});

	it('both manifests install from a tarball as they are', () => {
		for (const dir of ['.', 'packages/beignet'])
			expect(pack.manifestProblems(manifest(dir)), dir).to.deep.equal([]);
	});

	it('refuses a dependency that only resolves on the build machine', () => {
		for (const spec of [
			'file:../..',
			'git+https://example.com/a/b.git',
			'github:a/b',
			'a/b',
			'https://example.com/a.tgz',
			'npm:other@1.0.0',
			'workspace:*',
			'link:../a',
			''
		])
			for (const field of [
				'dependencies',
				'peerDependencies',
				'optionalDependencies'
			])
				expect(
					pack.manifestProblems({ name: 'x', [field]: { dep: spec } }),
					`${field} ${spec}`
				).to.have.length(1);
		expect(
			pack.manifestProblems({
				name: 'x',
				dependencies: { a: '1.0.0', b: '^1.2.3', c: '>=0.41.0 <0.43.0' },
				devDependencies: { d: 'file:../..' }
			})
		).to.deep.equal([]);
	});

	it('refuses a package that runs code when installed', () => {
		for (const script of ['preinstall', 'install', 'postinstall'])
			expect(
				pack.manifestProblems({ name: 'x', scripts: { [script]: 'node x' } })
			).to.deep.equal([`x has a ${script} script`]);
		expect(pack.manifestProblems({ name: 'x', gypfile: true })).to.deep.equal([
			'x sets gypfile'
		]);
		expect(
			pack.manifestProblems({ name: 'x', scripts: { build: 'tsc' } })
		).to.deep.equal([]);
	});

	it('refuses a tarball that carries the text of the sources', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tap-sources-'));
		const write = (file: string, text: string): void => {
			fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
			fs.writeFileSync(path.join(dir, file), text);
		};
		const map = (extra: Record<string, unknown>): string =>
			JSON.stringify({
				version: 3,
				file: 'a.js',
				sources: ['../src/a.ts'],
				mappings: 'AAAA',
				...extra
			});
		try {
			// What a release build holds: maps that name the sources, compiled
			// files and declarations.
			write('package/dist/a.js', 'exports.a = 1;');
			write('package/dist/a.js.map', map({}));
			write('package/dist/b.js.map', map({ sourcesContent: [null] }));
			write('package/dist/types/a.d.ts', 'export declare const a = 1;');
			write('package/dist/types/a.d.mts', 'export declare const a = 1;');
			expect(pack.sourceProblems('x', dir)).to.deep.equal([]);

			write('package/dist/z.js.map', map({ sourcesContent: ['const a = 1;'] }));
			write('package/dist/c.js.map', map({ sourcesContent: ['const c = 1;'] }));
			expect(pack.sourceProblems('x', dir)).to.deep.equal([
				'x embeds source text in 2 source maps, the first package/dist/c.js.map'
			]);
			fs.rmSync(path.join(dir, 'package/dist/z.js.map'));
			expect(pack.sourceProblems('x', dir)).to.deep.equal([
				'x embeds source text in 1 source map, the first package/dist/c.js.map'
			]);
			fs.rmSync(path.join(dir, 'package/dist/c.js.map'));

			// A map nobody can read is not known to be free of them.
			write('package/dist/d.js.map', '{');
			expect(pack.sourceProblems('x', dir)).to.have.length(1);
			fs.rmSync(path.join(dir, 'package/dist/d.js.map'));

			write('package/src/a.ts', 'export const a = 1;');
			write('package/src/b.mts', 'export const b = 1;');
			expect(pack.sourceProblems('x', dir)).to.deep.equal([
				'x ships the source file package/src/a.ts',
				'x ships the source file package/src/b.mts'
			]);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
