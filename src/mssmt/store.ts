import { TapError } from '../errors';
import { MssmtErrorCode } from './errors';
import type { CompactedLeafNode, LeafNode, Node } from './node';
import { BranchNode, EMPTY_TREE, MAX_TREE_LEVELS } from './node';

/**
 * Storage behind a tree. Nodes are addressed by hash. A store is free to drop
 * a node once every insert of its hash has been matched by a delete.
 *
 * The interface is synchronous because the only store so far is in memory;
 * a persistent store will need an async variant of the trees.
 */
export interface TreeStore {
	/** The current root, or the empty tree root when nothing is stored. */
	rootNode(): BranchNode;
	updateRoot(root: BranchNode): void;
	/**
	 * The children of the branch at `height` with hash `hash`. Children that
	 * are empty subtrees come back as the shared `EMPTY_TREE` nodes.
	 */
	getChildren(height: number, hash: Buffer): [Node, Node];
	insertBranch(branch: BranchNode): void;
	insertLeaf(leaf: LeafNode): void;
	insertCompactedLeaf(leaf: CompactedLeafNode): void;
	deleteBranch(hash: Buffer): void;
	deleteLeaf(hash: Buffer): void;
	deleteCompactedLeaf(hash: Buffer): void;
}

interface Entry<T> {
	node: T;
	refs: number;
}

/**
 * In-memory store. Nodes are reference counted by hash because two
 * positions can hold identical subtrees (two keys with the same leaf, say),
 * and dropping one must not orphan the other.
 */
export class MemoryTreeStore implements TreeStore {
	private root?: BranchNode;
	private readonly branches = new Map<string, Entry<BranchNode>>();
	private readonly leaves = new Map<string, Entry<LeafNode>>();
	private readonly compactedLeaves = new Map<
		string,
		Entry<CompactedLeafNode>
	>();

	get numBranches(): number {
		return this.branches.size;
	}

	get numLeaves(): number {
		return this.leaves.size;
	}

	get numCompactedLeaves(): number {
		return this.compactedLeaves.size;
	}

	rootNode(): BranchNode {
		return this.root ?? (EMPTY_TREE[0] as BranchNode);
	}

	updateRoot(root: BranchNode): void {
		this.root = root;
	}

	getChildren(height: number, hash: Buffer): [Node, Node] {
		const node = this.getNode(height, hash);
		if (!(node instanceof BranchNode) || !node.left || !node.right) {
			throw new TapError(
				MssmtErrorCode.NodeNotFound,
				`no branch ${hash.toString('hex')} at height ${height}`
			);
		}
		return [
			this.getNode(height + 1, node.left.nodeHash()),
			this.getNode(height + 1, node.right.nodeHash())
		];
	}

	private getNode(height: number, hash: Buffer): Node {
		const empty = EMPTY_TREE[height];
		if (hash.equals(empty.nodeHash())) return empty;
		const k = hash.toString('latin1');
		// A 64-byte leaf can hash the same as a branch, so a branch never
		// stands in for a node at leaf height.
		const n =
			(height < MAX_TREE_LEVELS ? this.branches.get(k)?.node : undefined) ??
			this.compactedLeaves.get(k)?.node ??
			this.leaves.get(k)?.node;
		if (!n) {
			throw new TapError(
				MssmtErrorCode.NodeNotFound,
				`no node ${hash.toString('hex')} at height ${height}`
			);
		}
		return n;
	}

	insertBranch(branch: BranchNode): void {
		add(this.branches, branch);
	}

	insertLeaf(leaf: LeafNode): void {
		add(this.leaves, leaf);
	}

	insertCompactedLeaf(leaf: CompactedLeafNode): void {
		add(this.compactedLeaves, leaf);
	}

	deleteBranch(hash: Buffer): void {
		remove(this.branches, hash);
	}

	deleteLeaf(hash: Buffer): void {
		remove(this.leaves, hash);
	}

	deleteCompactedLeaf(hash: Buffer): void {
		remove(this.compactedLeaves, hash);
	}
}

const add = <T extends Node>(m: Map<string, Entry<T>>, node: T): void => {
	const k = node.nodeHash().toString('latin1');
	const e = m.get(k);
	if (e) {
		e.refs++;
	} else {
		m.set(k, { node, refs: 1 });
	}
};

const remove = <T>(m: Map<string, Entry<T>>, hash: Buffer): void => {
	const k = hash.toString('latin1');
	const e = m.get(k);
	if (!e) return;
	if (--e.refs === 0) m.delete(k);
};

/** A pending store write, applied only once the whole update has succeeded. */
export type Mutation = (store: TreeStore) => void;

export const applyAll = (store: TreeStore, muts: readonly Mutation[]): void => {
	for (const m of muts) m(store);
};
