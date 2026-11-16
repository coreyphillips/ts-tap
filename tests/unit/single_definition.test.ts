import { expect } from 'chai';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '../../src');

// Distinct things that share a name in separate namespaces.
const ALLOWED = new Set([
	'Proof', // mssmt.Proof and proof.Proof
	'encodeProof',
	'decodeProof',
	'KeyDescriptor', // keychain locator form and the vPSBT form
	'ProofLocator', // courier and tapfreighter lookups
	'SplitCommitment', // asset witness field and commitment split result
	'TapLeaf', // tap commitment leaf and allocation sibling leaf
	'AssetBalance' // wallet balance view and the balance record of an HTLC
]);

const files = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return files(path);
		return path.endsWith('.ts') ? [path] : [];
	});

describe('single definition of exported names', () => {
	it('defines each exported name in one module', () => {
		const owners = new Map<string, Set<string>>();
		const decl =
			/^export (?:declare )?(?:abstract )?(?:async )?(?:const|let|function\*?|class|interface|type|enum) ([A-Za-z0-9_$]+)/gm;
		for (const file of files(SRC)) {
			for (const m of readFileSync(file, 'utf8').matchAll(decl)) {
				const set = owners.get(m[1]) ?? new Set<string>();
				set.add(relative(SRC, file));
				owners.set(m[1], set);
			}
		}
		const dupes = [...owners]
			.filter(([name, set]) => set.size > 1 && !ALLOWED.has(name))
			.map(([name, set]) => `${name}: ${[...set].join(', ')}`);
		expect(dupes).to.deep.equal([]);
	});
});
