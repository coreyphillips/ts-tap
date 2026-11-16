import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import { buildInfo, readBuildInfo } from '../../src';

const ROOT = path.join(__dirname, '..', '..');
const pack = require('../../scripts/pack-release.cjs') as {
	manifestProblems(manifest: Record<string, unknown>): string[];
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
});
