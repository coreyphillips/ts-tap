import type { LeafNode, Node } from './node';
import {
	BranchNode,
	EMPTY_LEAF_NODE,
	EMPTY_TREE,
	LAST_BIT_INDEX,
	MAX_TREE_LEVELS,
	bitIndex,
	checkHash
} from './node';
import { Proof } from './proof';
import type { Mutation, TreeStore } from './store';
import { MemoryTreeStore, applyAll } from './store';

/** The operations both tree flavours share. Keys are 32 bytes. */
export interface Tree {
	root(): BranchNode;
	/** Inserts or replaces the leaf at `key`. Throws if a sum overflows. */
	insert(key: Uint8Array, leaf: LeafNode): this;
	delete(key: Uint8Array): this;
	/** The leaf at `key`, or the empty leaf. */
	get(key: Uint8Array): LeafNode;
	/** Inclusion proof for a present key, exclusion proof otherwise. */
	merkleProof(key: Uint8Array): Proof;
}

type Iter = (
	height: number,
	current: Node,
	sibling: Node,
	parent: Node
) => void;

/** A tree that stores every branch on every leaf's path. */
export class FullTree implements Tree {
	readonly store: TreeStore;

	constructor(store: TreeStore = new MemoryTreeStore()) {
		this.store = store;
	}

	root(): BranchNode {
		return this.store.rootNode();
	}

	private walkDown(key: Buffer, iter?: Iter): LeafNode {
		let current: Node = this.store.rootNode();
		for (let i = 0; i <= LAST_BIT_INDEX; i++) {
			const [left, right] = this.store.getChildren(i, current.nodeHash());
			const [next, sibling] =
				bitIndex(i, key) === 0 ? [left, right] : [right, left];
			iter?.(i, next, sibling, current);
			current = next;
		}
		return current as LeafNode;
	}

	insert(keyBytes: Uint8Array, leaf: LeafNode): this {
		const key = checkHash(keyBytes, 'key');
		const prevParents: Buffer[] = new Array(MAX_TREE_LEVELS);
		const siblings: Node[] = new Array(MAX_TREE_LEVELS);
		const prior = this.walkDown(key, (i, _c, sibling, parent) => {
			prevParents[LAST_BIT_INDEX - i] = parent.nodeHash();
			siblings[LAST_BIT_INDEX - i] = sibling;
		});

		// Build the new path first: a sum overflow throws before the store
		// has been touched.
		const muts: Mutation[] = [];
		let current: Node = leaf;
		for (let i = LAST_BIT_INDEX; i >= 0; i--) {
			const sibling = siblings[LAST_BIT_INDEX - i];
			const parent =
				bitIndex(i, key) === 0
					? new BranchNode(current, sibling)
					: new BranchNode(sibling, current);
			const emptyHash = EMPTY_TREE[i].nodeHash();
			const prevParent = prevParents[LAST_BIT_INDEX - i];
			if (!prevParent.equals(emptyHash)) {
				muts.push((s) => s.deleteBranch(prevParent));
			}
			if (!parent.nodeHash().equals(emptyHash)) {
				muts.push((s) => s.insertBranch(parent));
			}
			current = parent;
		}
		if (!prior.isEmpty()) {
			const h = prior.nodeHash();
			muts.push((s) => s.deleteLeaf(h));
		}
		if (!leaf.isEmpty()) {
			muts.push((s) => s.insertLeaf(leaf));
		}

		applyAll(this.store, muts);
		this.store.updateRoot(current as BranchNode);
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
