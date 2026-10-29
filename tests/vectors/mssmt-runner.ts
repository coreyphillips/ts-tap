import { expect } from 'chai';
import type { Tree } from '../../src/mssmt';
import {
	CompactedTree,
	CompressedProof,
	EMPTY_LEAF_NODE,
	FullTree,
	LeafNode,
	MssmtErrorCode,
	verifyMerkleProof
} from '../../src/mssmt';
import { TapError } from '../../src/errors';
import { hex, loadVectors } from '../helpers';

export const TREE_TYPES: { name: string; make: () => Tree }[] = [
	{ name: 'FullTree', make: (): Tree => new FullTree() },
	{ name: 'CompactedTree', make: (): Tree => new CompactedTree() }
];

/** Go's error strings in the vectors, mapped to the code this library throws. */
export const MSSMT_ERROR_CODES: Record<string, string> = {
	'integer overflow': MssmtErrorCode.SumOverflow
};

interface TestLeaf {
	key: string;
	node: { value: string; sum: string };
}

const toLeaf = (l: TestLeaf): LeafNode =>
	new LeafNode(hex(l.node.value), BigInt(l.node.sum));

const decodeProofHex = (s: string): ReturnType<CompressedProof['decompress']> =>
	CompressedProof.decode(hex(s)).decompress();

/**
 * Mirrors runBIPTestVector in taproot-assets mssmt/tree_test.go, once per
 * tree type.
 */
export const runMssmtVectorFile = (fileName: string): void => {
	const vectors = loadVectors(fileName);
	const allLeaves: TestLeaf[] = vectors.all_tree_leaves ?? [];
	const leafByKey = new Map(allLeaves.map((l) => [l.key, l]));

	for (const { name, make } of TREE_TYPES) {
		describe(name, () => {
			for (const tc of vectors.valid_test_cases ?? []) {
				it(tc.comment, () => {
					const tree = make();
					const inserted = new Set<string>(tc.inserted_leaves ?? []);
					for (const leaf of allLeaves) {
						if (!inserted.has(leaf.key)) continue;
						tree.insert(hex(leaf.key), toLeaf(leaf));
					}
					for (const key of tc.deleted_leaves ?? []) {
						tree.delete(hex(key));
					}
					for (const leaf of tc.replaced_leaves ?? []) {
						tree.insert(hex(leaf.key), toLeaf(leaf));
					}

					const root = tree.root();
					expect(root.nodeHash().toString('hex')).to.equal(tc.root_hash);
					expect(root.nodeSum()).to.equal(BigInt(tc.root_sum));

					for (const p of tc.inclusion_proofs ?? []) {
						const key = hex(p.proof_key);
						const leaf = leafByKey.get(p.proof_key);
						expect(leaf, p.proof_key).to.not.equal(undefined);
						const proof = decodeProofHex(p.compressed_proof);
						expect(verifyMerkleProof(key, toLeaf(leaf!), proof, root)).to.equal(
							true
						);
						// The tree must produce the same proof bytes.
						expect(
							tree.merkleProof(key).compress().encode().toString('hex')
						).to.equal(p.compressed_proof);
					}

					for (const p of tc.exclusion_proofs ?? []) {
						const key = hex(p.proof_key);
						const proof = decodeProofHex(p.compressed_proof);
						expect(
							verifyMerkleProof(key, EMPTY_LEAF_NODE, proof, root)
						).to.equal(true);
						expect(
							tree.merkleProof(key).compress().encode().toString('hex')
						).to.equal(p.compressed_proof);
						expect(tree.get(key).isEmpty()).to.equal(true);
					}
				});
			}

			for (const tc of vectors.error_test_cases ?? []) {
				it(tc.comment, () => {
					const code = MSSMT_ERROR_CODES[tc.error];
					expect(code, `no code mapped for "${tc.error}"`).to.be.a('string');
					const tree = make();
					const inserted = new Set<string>(tc.inserted_leaves ?? []);
					allLeaves.forEach((leaf, idx) => {
						if (!inserted.has(leaf.key)) return;
						const run = (): unknown => tree.insert(hex(leaf.key), toLeaf(leaf));
						if (idx === allLeaves.length - 1) {
							expect(run).to.throw(TapError).with.property('code', code);
						} else {
							run();
						}
					});
				});
			}
		});
	}
};
