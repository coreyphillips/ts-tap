import { TapError } from '../errors';
import { ByteWriter, sha256 } from '../encoding';
import type { BranchNode, Proof as MerkleProof, Tree } from '../mssmt';
import { CompactedTree, LeafNode, MemoryTreeStore } from '../mssmt';
import {
	assetCommitmentKey,
	assetId,
	assetLeaf,
	isSameGroup,
	tapCommitmentKey
} from '../asset/commitment';
import { copyAsset } from '../asset/copy';
import type { Asset } from '../asset/types';
import { CommitmentErrorCode } from './errors';

const keyHex = (k: Uint8Array): string => Buffer.from(k).toString('hex');

/**
 * The inner MS-SMT of a TapCommitment: every asset of one asset ID, or of one
 * asset group, keyed by its asset commitment key.
 */
export class AssetCommitment {
	/** Max version of the assets committed. */
	version: number;
	/** 32-byte tap commitment key: the asset ID, or the hashed group key. */
	readonly tapKey: Buffer;
	readonly assetType: number;
	treeRoot: BranchNode;
	private readonly tree?: Tree;
	private readonly assetMap?: Map<string, Asset>;

	private constructor(
		version: number,
		tapKey: Buffer,
		assetType: number,
		treeRoot: BranchNode,
		tree?: Tree,
		assetMap?: Map<string, Asset>
	) {
		this.version = version;
		this.tapKey = tapKey;
		this.assetType = assetType;
		this.treeRoot = treeRoot;
		this.tree = tree;
		this.assetMap = assetMap;
	}

	/**
	 * Builds the commitment of assets that share an asset ID, or a group key,
	 * and a type. Two assets with the same asset commitment key are rejected.
	 */
	static fromAssets(assets: readonly Asset[]): AssetCommitment {
		if (assets.length === 0) throw new TapError(CommitmentErrorCode.NoAssets);
		const first = assets[0];
		const firstId = assetId(first);
		const tapKey = tapCommitmentKey(first);
		for (const a of assets) {
			if (a.genesis.type !== first.genesis.type) {
				throw new TapError(CommitmentErrorCode.AssetTypeMismatch);
			}
			if (!isSameGroup(first.groupKey, a.groupKey)) {
				throw new TapError(CommitmentErrorCode.AssetGroupKeyMismatch);
			}
			if (!first.groupKey && !assetId(a).equals(firstId)) {
				throw new TapError(CommitmentErrorCode.AssetGenesisMismatch);
			}
		}

		const assetMap = new Map<string, Asset>();
		for (const a of assets) {
			const k = keyHex(assetCommitmentKey(a));
			if (assetMap.has(k)) {
				throw new TapError(CommitmentErrorCode.AssetDuplicateScriptKey, k);
			}
			assetMap.set(k, a);
		}

		const tree = new CompactedTree(new MemoryTreeStore());
		for (const a of assets) tree.insert(assetCommitmentKey(a), assetLeaf(a));
		const version = assets.reduce((m, a) => Math.max(m, a.version), 0);
		return new AssetCommitment(
			version,
			tapKey,
			first.genesis.type,
			tree.root(),
			tree,
			assetMap
		);
	}

	/**
	 * A commitment known only by its root, as derived from a proof. It has no
	 * assets and cannot produce proofs.
	 */
	static fromRoot(
		version: number,
		tapKey: Buffer,
		treeRoot: BranchNode
	): AssetCommitment {
		return new AssetCommitment(version, Buffer.from(tapKey), 0, treeRoot);
	}

	private requireTree(): { tree: Tree; assetMap: Map<string, Asset> } {
		if (!this.tree || !this.assetMap) {
			throw new TapError(CommitmentErrorCode.MissingTree);
		}
		return { tree: this.tree, assetMap: this.assetMap };
	}

	private checkMember(a: Asset): void {
		if (!tapCommitmentKey(a).equals(this.tapKey)) {
			throw new TapError(
				a.groupKey
					? CommitmentErrorCode.AssetGroupKeyMismatch
					: CommitmentErrorCode.AssetGenesisMismatch
			);
		}
	}

	/** Inserts or replaces an asset of this commitment's asset ID or group. */
	upsert(a: Asset): void {
		const { tree, assetMap } = this.requireTree();
		if (a.genesis.type !== this.assetType) {
			throw new TapError(CommitmentErrorCode.AssetTypeMismatch);
		}
		this.checkMember(a);
		const key = assetCommitmentKey(a);
		tree.insert(key, assetLeaf(a));
		this.treeRoot = tree.root();
		assetMap.set(keyHex(key), a);
		if (a.version > this.version) this.version = a.version;
	}

	/** Removes the asset at `a`'s asset commitment key. */
	delete(a: Asset): void {
		const { tree, assetMap } = this.requireTree();
		this.checkMember(a);
		if (a.genesis.type !== this.assetType) {
			throw new TapError(CommitmentErrorCode.AssetTypeMismatch);
		}
		if (assetMap.size === 0) return;
		const key = assetCommitmentKey(a);
		tree.delete(key);
		this.treeRoot = tree.root();
		assetMap.delete(keyHex(key));
		this.version = [...assetMap.values()].reduce(
			(m, x) => Math.max(m, x.version),
			0
		);
	}

	/** The tree root's node hash. */
	rootNode(): BranchNode {
		return this.treeRoot;
	}

	/**
	 * sha256(tapKey || left || right || sum): the root hash bound to the tap
	 * key, so two asset IDs with the same tree cannot share a commitment.
	 */
	root(): Buffer {
		const { left, right } = this.treeRoot;
		if (!left || !right) throw new TapError(CommitmentErrorCode.MissingTree);
		return sha256(
			new ByteWriter()
				.writeBytes(this.tapKey)
				.writeBytes(left.nodeHash())
				.writeBytes(right.nodeHash())
				.writeU64(this.treeRoot.nodeSum())
				.toBuffer()
		);
	}

	tapCommitmentKey(): Buffer {
		return this.tapKey;
	}

	/** The commitment's leaf in the TapCommitment: version || root || sum. */
	tapCommitmentLeaf(): LeafNode {
		const sum = this.treeRoot.nodeSum();
		return new LeafNode(
			new ByteWriter()
				.writeU8(this.version)
				.writeBytes(this.root())
				.writeU64(sum)
				.toBuffer(),
			sum
		);
	}

	/** The asset at `assetKey`, if any, and its inclusion or exclusion proof. */
	assetProof(assetKey: Buffer): { asset?: Asset; proof: MerkleProof } {
		const { tree, assetMap } = this.requireTree();
		return {
			asset: assetMap.get(keyHex(assetKey)),
			proof: tree.merkleProof(assetKey)
		};
	}

	/** The committed assets, in no particular order. */
	assets(): Asset[] {
		return [...(this.assetMap?.values() ?? [])];
	}

	/** The asset at `assetKey`, if committed. */
	asset(assetKey: Buffer): Asset | undefined {
		return this.assetMap?.get(keyHex(assetKey));
	}

	/**
	 * A copy with its own tree and its own copies of the assets, so changing
	 * an asset of one does not change the other.
	 */
	copy(): AssetCommitment {
		if (!this.assetMap || this.assetMap.size === 0) {
			return AssetCommitment.fromRoot(this.version, this.tapKey, this.treeRoot);
		}
		return AssetCommitment.fromAssets(this.assets().map(copyAsset));
	}

	/** Upserts a copy of every asset of `other` into this commitment. */
	merge(other: AssetCommitment): void {
		if (other.assetType !== this.assetType) {
			throw new TapError(CommitmentErrorCode.AssetTypeMismatch);
		}
		if (!other.assetMap) throw new TapError(CommitmentErrorCode.MissingTree);
		for (const a of other.assetMap.values()) this.upsert(copyAsset(a));
	}
}
