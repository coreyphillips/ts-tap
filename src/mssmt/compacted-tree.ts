import type { LeafNode, Node } from './node';
import {
	BranchNode,
	CompactedLeafNode,
	EMPTY_LEAF_NODE,
	EMPTY_TREE,
	LAST_BIT_INDEX,
	MAX_TREE_LEVELS,
	bitIndex,
	checkHash,
	isEqualNode
} from './node';
import { Proof } from './proof';
import type { Mutation, TreeStore } from './store';
import { MemoryTreeStore, applyAll } from './store';
import type { Tree } from './tree';

const stepOrder = (
	height: number,
	key: Buffer,
	left: Node,
	right: Node
): [Node, Node] =>
	bitIndex(height, key) === 0 ? [left, right] : [right, left];

/** `suffix` with its first `bits` key bits taken from `prefix`. */
const withPrefix = (prefix: Buffer, suffix: Buffer, bits: number): Buffer => {
	const k = Buffer.from(suffix);
	const whole = bits >> 3;
	prefix.copy(k, 0, 0, whole);
	const rem = bits & 7;
	if (rem) {
		const mask = (1 << rem) - 1;
		k[whole] = (prefix[whole] & mask) | (suffix[whole] & ~mask);
	}
	return k;
};

/**
 * A tree that stores a subtree holding a single leaf as one compacted leaf
 * instead of a path of branches. Roots and proofs match `FullTree` exactly.
 */
export class CompactedTree implements Tree {
	readonly store: TreeStore;

	constructor(store: TreeStore = new MemoryTreeStore()) {
		this.store = store;
	}

	root(): BranchNode {
		return this.store.rootNode();
	}

	private walkDown(
		key: Buffer,
		iter?: (height: number, current: Node, sibling: Node) => void
	): LeafNode {
		let current: Node = this.store.rootNode();
		for (let i = 0; i <= LAST_BIT_INDEX; i++) {
			const [left, right] = this.store.getChildren(i, current.nodeHash());
			let [next, sibling] = stepOrder(i, key, left, right);
			if (next instanceof CompactedLeafNode) {
				// Below a compacted leaf there is only its own path, so
				// expand it and walk the rest without the store.
				next = next.extract(i);
				if (sibling instanceof CompactedLeafNode) {
					sibling = sibling.extract(i);
				}
				for (let j = i; j <= LAST_BIT_INDEX; j++) {
					iter?.(j, next, sibling);
					current = next;
					if (j < LAST_BIT_INDEX) {
						const b = current as BranchNode;
						[next, sibling] = stepOrder(j + 1, key, b.left!, b.right!);
					}
				}
				return current as LeafNode;
			}
			iter?.(i, next, sibling);
			current = next;
		}
		return current as LeafNode;
	}

	private merge(
		height: number,
		key1: Buffer,
		leaf1: LeafNode,
		key2: Buffer,
		leaf2: LeafNode,
		muts: Mutation[]
	): BranchNode {
		let common = 0;
		while (
			common <= LAST_BIT_INDEX &&
			bitIndex(common, key1) === bitIndex(common, key2)
		) {
			common++;
		}
		const node1 = new CompactedLeafNode(common + 1, key1, leaf1);
		const node2 = new CompactedLeafNode(common + 1, key2, leaf2);
		muts.push((s) => s.insertCompactedLeaf(node1));
		muts.push((s) => s.insertCompactedLeaf(node2));

		const [l, r] = stepOrder(common, key1, node1, node2);
		let parent = new BranchNode(l, r);
		const first = parent;
		muts.push((s) => s.insertBranch(first));
		for (let i = common - 1; i >= height; i--) {
			const [pl, pr] = stepOrder(i, key1, parent, EMPTY_TREE[i + 1]);
			const p = new BranchNode(pl, pr);
			muts.push((s) => s.insertBranch(p));
			parent = p;
		}
		return parent;
	}

	private insertAt(
		key: Buffer,
		height: number,
		root: BranchNode,
		leaf: LeafNode,
		muts: Mutation[]
	): BranchNode {
		const [left, right] = this.store.getChildren(height, root.nodeHash());
		const isLeft = bitIndex(height, key) === 0;
		const [next, sibling] = isLeft ? [left, right] : [right, left];
		const nextHeight = height + 1;

		let newNode: Node;
		if (next instanceof CompactedLeafNode) {
			// The store shares compacted leaves by hash, which commits only to
			// the key bits from nextHeight down, so next.key can belong to
			// another position. The bits above come from the path walked here.
			const nextKey = withPrefix(key, next.key, nextHeight);
			if (!key.equals(nextKey) && leaf.isEmpty()) {
				// Deleting a key that is not here.
				newNode = next;
			} else {
				const h = next.nodeHash();
				muts.push((s) => s.deleteCompactedLeaf(h));
				if (key.equals(nextKey)) {
					if (leaf.isEmpty()) {
						newNode = EMPTY_TREE[nextHeight];
					} else {
						const nl = new CompactedLeafNode(nextHeight, key, leaf);
						muts.push((s) => s.insertCompactedLeaf(nl));
						newNode = nl;
					}
				} else {
					newNode = this.merge(nextHeight, key, leaf, nextKey, next.leaf, muts);
				}
			}
		} else if (next === EMPTY_TREE[nextHeight]) {
			newNode = next;
			if (!leaf.isEmpty()) {
				const nl = new CompactedLeafNode(nextHeight, key, leaf);
				muts.push((s) => s.insertCompactedLeaf(nl));
				newNode = nl;
			}
		} else {
			newNode = this.insertAt(key, nextHeight, next as BranchNode, leaf, muts);
		}

		if (root !== EMPTY_TREE[height]) {
			const h = root.nodeHash();
			muts.push((s) => s.deleteBranch(h));
		}
		const branch = isLeft
			? new BranchNode(newNode, sibling)
			: new BranchNode(sibling, newNode);
		if (!isEqualNode(branch, EMPTY_TREE[height])) {
			muts.push((s) => s.insertBranch(branch));
		}
		return branch;
	}

	insert(keyBytes: Uint8Array, leaf: LeafNode): this {
		const key = checkHash(keyBytes, 'key');
		const muts: Mutation[] = [];
		const root = this.insertAt(key, 0, this.store.rootNode(), leaf, muts);
		applyAll(this.store, muts);
		this.store.updateRoot(root);
		return this;
	}

	delete(key: Uint8Array): this {
		return this.insert(key, EMPTY_LEAF_NODE);
	}

	get(key: Uint8Array): LeafNode {
		return this.walkDown(checkHash(key, 'key'));
	}

	merkleProof(key: Uint8Array): Proof {
		const nodes: Node[] = new Array(MAX_TREE_LEVELS);
		this.walkDown(checkHash(key, 'key'), (i, _c, sibling) => {
			nodes[LAST_BIT_INDEX - i] = sibling;
		});
		return new Proof(nodes);
	}
}
