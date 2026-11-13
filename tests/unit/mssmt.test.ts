import { expect } from 'chai';
import { sha256 } from '@noble/hashes/sha256';
import {
	CompactedTree,
	CompressedProof,
	EMPTY_LEAF_NODE,
	EMPTY_TREE_ROOT_HASH,
	FullTree,
	LeafNode,
	MemoryTreeStore,
	MssmtErrorCode,
	Proof,
	decodeProof,
	encodeProof,
	verifyMerkleProof
} from '../../src/mssmt';
import { EncodingErrorCode } from '../../src/encoding';
import { TapError } from '../../src/errors';
import { hex } from '../helpers';

// Deterministic pseudo-random bytes so failures reproduce.
const prng = (seed: number): ((n: number) => Buffer) => {
	let counter = 0;
	return (n: number): Buffer => {
		const out: Buffer[] = [];
		while (Buffer.concat(out).length < n) {
			out.push(Buffer.from(sha256(Buffer.from(`${seed}:${counter++}`))));
		}
		return Buffer.concat(out).subarray(0, n);
	};
};

describe('mssmt', () => {
	it('starts from the empty tree root', () => {
		expect(
			new FullTree().root().nodeHash().equals(EMPTY_TREE_ROOT_HASH)
		).to.equal(true);
		expect(
			new CompactedTree().root().nodeHash().equals(EMPTY_TREE_ROOT_HASH)
		).to.equal(true);
	});

	it('gives the same root and proofs on both trees for the same leaf set', () => {
		const rand = prng(1);
		const full = new FullTree();
		const compact = new CompactedTree();
		const keys: Buffer[] = [];
		for (let i = 0; i < 64; i++) {
			// Every eighth key shares a long prefix with the previous one, so
			// the compacted tree has to split deep subtrees.
			const key = i % 8 === 7 ? Buffer.from(keys[i - 1]) : rand(32);
			if (i % 8 === 7) key[31] ^= 0x80;
			keys.push(key);
			const leaf = new LeafNode(rand(1 + (i % 40)), BigInt(i + 1));
			full.insert(key, leaf);
			compact.insert(key, leaf);
		}
		// Two keys with identical leaves, then delete one of them.
		const same = new LeafNode(Buffer.from('dup'), 7n);
		full.insert(keys[0], same).insert(keys[1], same).delete(keys[0]);
		compact.insert(keys[0], same).insert(keys[1], same).delete(keys[0]);
		for (const k of keys.slice(10, 20)) {
			full.delete(k);
			compact.delete(k);
		}

		const root = full.root();
		expect(compact.root().nodeHash().toString('hex')).to.equal(
			root.nodeHash().toString('hex')
		);
		expect(compact.root().nodeSum()).to.equal(root.nodeSum());

		for (const k of [...keys, rand(32)]) {
			const fp = encodeProof(full.merkleProof(k));
			expect(encodeProof(compact.merkleProof(k)).equals(fp)).to.equal(true);
			const leaf = full.get(k);
			expect(compact.get(k).nodeHash().equals(leaf.nodeHash())).to.equal(true);
			expect(verifyMerkleProof(k, leaf, decodeProof(fp), root)).to.equal(true);
		}

		// Deleting every key brings both back to the empty root and leaves
		// nothing behind in the store.
		for (const k of keys) {
			full.delete(k);
			compact.delete(k);
		}
		expect(full.root().nodeHash().equals(EMPTY_TREE_ROOT_HASH)).to.equal(true);
		expect(compact.root().nodeHash().equals(EMPTY_TREE_ROOT_HASH)).to.equal(
			true
		);
		const fs = full.store as MemoryTreeStore;
		const cs = compact.store as MemoryTreeStore;
		expect([fs.numBranches, fs.numLeaves]).to.deep.equal([0, 0]);
		expect([cs.numBranches, cs.numCompactedLeaves]).to.deep.equal([0, 0]);
	});

	it('tells apart identical compacted leaves at different keys', () => {
		// Below bit 0 the two keys agree, so their compacted leaves hash the
		// same and the store shares one node between them.
		const k1 = Buffer.alloc(32);
		const k2 = Buffer.alloc(32);
		k2[0] = 1;
		const k3 = Buffer.alloc(32);
		k3[0] = 0x81;
		const same = new LeafNode(Buffer.from('dup'), 7n);
		const repl = new LeafNode(Buffer.from('replacement'), 9n);
		for (const [key, leaf, sum] of [
			[k2, EMPTY_LEAF_NODE, 7n],
			[k2, repl, 16n],
			[k3, repl, 23n]
		] as const) {
			const full = new FullTree().insert(k1, same).insert(k2, same);
			const compact = new CompactedTree().insert(k1, same).insert(k2, same);
			full.insert(key, leaf);
			compact.insert(key, leaf);
			expect(compact.root().nodeSum()).to.equal(sum);
			expect(compact.root().nodeHash().equals(full.root().nodeHash())).to.equal(
				true
			);
			expect(
				verifyMerkleProof(key, leaf, compact.merkleProof(key), compact.root())
			).to.equal(true);
		}
	});

	it('finds a leaf that hashes the same as a branch', () => {
		const leaf = new LeafNode(Buffer.from('a'), 5n);
		// The bottom branch above `leaf`, rebuilt as a 64-byte leaf.
		const twin = new LeafNode(
			Buffer.concat([leaf.nodeHash(), EMPTY_LEAF_NODE.nodeHash()]),
			5n
		);
		const tree = new FullTree().insert(Buffer.alloc(32, 1), leaf);
		const root = tree.root().nodeHash();
		const key = Buffer.alloc(32, 2);
		tree.insert(key, twin);
		expect(tree.get(key).value.equals(twin.value)).to.equal(true);
		tree.delete(key);
		expect(tree.root().nodeHash().equals(root)).to.equal(true);
	});

	it('round-trips compressed proofs', () => {
		const rand = prng(2);
		const tree = new CompactedTree();
		const keys = Array.from({ length: 16 }, () => rand(32));
		keys.forEach((k, i) => tree.insert(k, new LeafNode(rand(8), BigInt(i))));
		for (const k of keys) {
			const proof = tree.merkleProof(k);
			const bytes = encodeProof(proof);
			const back = decodeProof(bytes);
			expect(back.nodes.length).to.equal(256);
			expect(encodeProof(back).equals(bytes)).to.equal(true);
			expect(
				back.root(k, tree.get(k)).nodeHash().equals(tree.root().nodeHash())
			).to.equal(true);
			const c = CompressedProof.decode(bytes);
			expect(c.encode().equals(bytes)).to.equal(true);
			expect(c.decompress().compress().encode().equals(bytes)).to.equal(true);
		}
	});

	it('rejects a key that is not 32 bytes when computing a proof root', () => {
		const k = Buffer.alloc(32, 1);
		const leaf = new LeafNode(Buffer.from('a'), 1n);
		const proof = new FullTree().insert(k, leaf).merkleProof(k);
		for (const bad of [
			k.subarray(0, 31),
			Buffer.concat([k, Buffer.alloc(1)])
		]) {
			expect(() => proof.root(bad, leaf))
				.to.throw(TapError)
				.with.property('code', MssmtErrorCode.InvalidHashLength);
		}
	});

	it('rejects malformed compressed proofs', () => {
		const tree = new FullTree().insert(
			Buffer.alloc(32, 1),
			new LeafNode(Buffer.from('a'), 1n)
		);
		tree.insert(Buffer.alloc(32, 2), new LeafNode(Buffer.from('b'), 2n));
		const bytes = encodeProof(tree.merkleProof(Buffer.alloc(32, 1)));

		const code = (f: () => unknown): string => {
			try {
				f();
			} catch (e) {
				expect(e).to.be.instanceOf(TapError);
				return (e as TapError).code;
			}
			throw new Error('did not throw');
		};
		expect(
			code(() => decodeProof(bytes.subarray(0, bytes.length - 1)))
		).to.equal(EncodingErrorCode.Truncated);
		expect(
			code(() => decodeProof(Buffer.concat([bytes, Buffer.from([0])])))
		).to.equal(EncodingErrorCode.TrailingBytes);
		// Claim one node but mark every level empty.
		const allEmpty = Buffer.concat([
			hex('0001'),
			Buffer.alloc(40),
			Buffer.alloc(32, 0xff)
		]);
		expect(code(() => decodeProof(allEmpty))).to.equal(
			MssmtErrorCode.InvalidCompressedProof
		);
		expect(
			code(() => decodeProof(Buffer.concat([hex('0101'), Buffer.alloc(32)])))
		).to.equal(MssmtErrorCode.InvalidCompressedProof);
		expect(
			code(() => new Proof([]).root(Buffer.alloc(32), EMPTY_LEAF_NODE))
		).to.equal(MssmtErrorCode.InvalidProofLength);
	});

	it('rejects a proof whose sums overflow', () => {
		const max = (1n << 64n) - 1n;
		const tree = new FullTree().insert(
			Buffer.alloc(32, 1),
			new LeafNode(Buffer.from('a'), max)
		);
		const key = Buffer.alloc(32, 2);
		const proof = tree.merkleProof(key);
		expect(
			verifyMerkleProof(
				key,
				new LeafNode(Buffer.from('b'), 1n),
				proof,
				tree.root()
			)
		).to.equal(false);
		expect(() => tree.insert(key, new LeafNode(Buffer.from('b'), 1n)))
			.to.throw(TapError)
			.with.property('code', MssmtErrorCode.SumOverflow);
		// The failed insert left the tree unchanged.
		expect(tree.get(key).isEmpty()).to.equal(true);
		expect(tree.root().nodeSum()).to.equal(max);
	});
});
