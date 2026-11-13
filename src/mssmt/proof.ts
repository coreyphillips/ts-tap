import { TapError } from '../errors';
import { ByteReader, ByteWriter } from '../encoding/bytes';
import { MssmtErrorCode } from './errors';
import type { Node } from './node';
import {
	BranchNode,
	ComputedNode,
	EMPTY_TREE,
	HASH_SIZE,
	LAST_BIT_INDEX,
	MAX_TREE_LEVELS,
	bitIndex,
	branchHash,
	checkHash
} from './node';

const U64_MAX_SUM = (1n << 64n) - 1n;

/**
 * A merkle proof: the sibling of every node on the path from the leaf up to
 * the root. `nodes[0]` is the leaf's sibling, `nodes[255]` the root's child.
 */
export class Proof {
	readonly nodes: readonly Node[];

	constructor(nodes: readonly Node[]) {
		this.nodes = nodes;
	}

	/** Recomputes the root from the leaf at `key`. Throws on a bad proof or key. */
	root(key: Uint8Array, leaf: Node): BranchNode {
		checkHash(key, 'key');
		if (this.nodes.length !== MAX_TREE_LEVELS) {
			throw new TapError(
				MssmtErrorCode.InvalidProofLength,
				`${this.nodes.length} nodes, expected ${MAX_TREE_LEVELS}`
			);
		}
		let current: Node = leaf;
		for (let i = LAST_BIT_INDEX; i >= 0; i--) {
			const sibling = this.nodes[LAST_BIT_INDEX - i];
			current =
				bitIndex(i, key) === 0
					? new BranchNode(current, sibling)
					: new BranchNode(sibling, current);
		}
		return current as BranchNode;
	}

	/** Replaces every empty-subtree sibling with a bit. */
	compress(): CompressedProof {
		const bits: boolean[] = new Array(this.nodes.length);
		const nodes: Node[] = [];
		this.nodes.forEach((node, idx) => {
			if (
				node.nodeHash().equals(EMPTY_TREE[MAX_TREE_LEVELS - idx].nodeHash())
			) {
				bits[idx] = true;
			} else {
				bits[idx] = false;
				nodes.push(node);
			}
		});
		return new CompressedProof(bits, nodes);
	}
}

/**
 * The wire form of a proof: the non-empty siblings plus one bit per level
 * marking where an empty subtree was dropped.
 */
export class CompressedProof {
	readonly bits: readonly boolean[];
	readonly nodes: readonly Node[];

	constructor(bits: readonly boolean[], nodes: readonly Node[]) {
		this.bits = bits;
		this.nodes = nodes;
	}

	decompress(): Proof {
		const expected = this.bits.filter((b) => !b).length;
		if (expected !== this.nodes.length) {
			throw new TapError(
				MssmtErrorCode.InvalidCompressedProof,
				`num_nodes=${this.nodes.length}, num_expected=${expected}`
			);
		}
		let next = 0;
		const nodes = this.bits.map((bit, i) =>
			bit ? EMPTY_TREE[MAX_TREE_LEVELS - i] : this.nodes[next++]
		);
		return new Proof(nodes);
	}

	/** u16 node count, then each node's hash and u64 sum, then the bits. */
	encode(): Buffer {
		const w = new ByteWriter();
		w.writeU16(this.nodes.length);
		for (const n of this.nodes) {
			w.writeBytes(n.nodeHash());
			w.writeU64(n.nodeSum());
		}
		w.writeBytes(packBits(this.bits));
		return w.toBuffer();
	}

	/** Reads one compressed proof from `r`, leaving any bytes after it. */
	static read(r: ByteReader): CompressedProof {
		const numNodes = r.readU16();
		if (numNodes > MAX_TREE_LEVELS) {
			throw new TapError(
				MssmtErrorCode.InvalidCompressedProof,
				`too many nodes: ${numNodes}`
			);
		}
		const nodes: Node[] = [];
		for (let i = 0; i < numNodes; i++) {
			const hash = r.readBytes(HASH_SIZE);
			const sum = r.readU64();
			nodes.push(new ComputedNode(hash, sum));
		}
		const bits = unpackBits(r.readBytes(MAX_TREE_LEVELS / 8));
		return new CompressedProof(bits, nodes);
	}

	/** Decodes a compressed proof that must span all of `b`. */
	static decode(b: Buffer): CompressedProof {
		const r = new ByteReader(b);
		const p = CompressedProof.read(r);
		r.end();
		return p;
	}
}

/** Bit i goes to byte i/8 at position i%8, least significant first. */
export const packBits = (bits: readonly boolean[]): Buffer => {
	const out = Buffer.alloc(Math.ceil(bits.length / 8));
	bits.forEach((set, i) => {
		if (set) out[i >> 3] |= 1 << (i & 7);
	});
	return out;
};

export const unpackBits = (bytes: Uint8Array): boolean[] => {
	const bits: boolean[] = new Array(bytes.length * 8);
	for (let i = 0; i < bits.length; i++) {
		bits[i] = ((bytes[i >> 3] >> (i & 7)) & 1) === 1;
	}
	return bits;
};

/** The compressed encoding of `p`, as carried in split commitments. */
export const encodeProof = (p: Proof): Buffer => p.compress().encode();

/** Decodes and decompresses a proof that must span all of `b`. */
export const decodeProof = (b: Buffer): Proof =>
	CompressedProof.decode(b).decompress();

/**
 * Checks that `leaf` sits at `key` under `root`. Pass the empty leaf to check
 * an exclusion proof. Never throws: a malformed or overflowing proof is
 * simply not valid.
 */
export const verifyMerkleProof = (
	key: Uint8Array,
	leaf: Node,
	proof: Proof,
	root: Node
): boolean => {
	if (proof.nodes.length !== MAX_TREE_LEVELS || key.length !== HASH_SIZE) {
		return false;
	}
	let h = leaf.nodeHash();
	let s = leaf.nodeSum();
	for (let i = LAST_BIT_INDEX; i >= 0; i--) {
		const sibling = proof.nodes[LAST_BIT_INDEX - i];
		const sh = sibling.nodeHash();
		s += sibling.nodeSum();
		if (s > U64_MAX_SUM) return false;
		h = bitIndex(i, key) === 0 ? branchHash(h, sh, s) : branchHash(sh, h, s);
	}
	return h.equals(root.nodeHash()) && s === root.nodeSum();
};
