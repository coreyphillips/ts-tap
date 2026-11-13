import { TapError } from '../errors';
import { ByteWriter } from '../encoding';
import type { BranchNode, Tree } from '../mssmt';
import { CompactedTree, EMPTY_TREE_ROOT_HASH, MemoryTreeStore } from '../mssmt';
import { assetCommitmentKey, tapCommitmentKey } from '../asset/commitment';
import { genesisId } from '../asset/genesis';
import { validateAltLeaf } from '../asset/alt-leaf';
import type { Asset, Genesis } from '../asset/types';
import { AssetCommitment } from './asset-commitment';
import { CommitmentErrorCode } from './errors';
import type { CommitmentProof } from './proof';
import {
	BASE_LEAF_VERSION,
	TAPROOT_ASSETS_MARKER,
	V2_COMMITMENT_TAG,
	tapBranchHash,
	tapLeafHash
} from './tapscript';

/** TapCommitment versions. V2 puts a tag first so the leaf is version-agnostic. */
export const TapCommitmentVersion = {
	V0: 0,
	V1: 1,
	V2: 2
} as const;

export type TapCommitmentVersion =
	(typeof TapCommitmentVersion)[keyof typeof TapCommitmentVersion];

export const LATEST_TAP_COMMITMENT_VERSION = TapCommitmentVersion.V2;

/** Throws unless `version` is V0, V1 or V2. */
export const validateTapCommitmentVersion = (version: number): void => {
	if (
		!Number.isInteger(version) ||
		version < 0 ||
		version > LATEST_TAP_COMMITMENT_VERSION
	) {
		throw new TapError(
			CommitmentErrorCode.InvalidTapCommitmentVersion,
			`version ${version}`
		);
	}
};

/**
 * Whether two optional versions may be merged: V0 and V1 (or no version) are
 * interchangeable, V2 only matches V2.
 */
export const isSimilarTapCommitmentVersion = (
	a?: number,
	b?: number
): boolean => {
	const legacy = (v?: number): boolean =>
		v === undefined ||
		v === TapCommitmentVersion.V0 ||
		v === TapCommitmentVersion.V1;
	if (a === TapCommitmentVersion.V2 || b === TapCommitmentVersion.V2) {
		return a === b;
	}
	return legacy(a) && legacy(b);
};

const EMPTY_GENESIS: Genesis = {
	firstPrevOut: { hash: Buffer.alloc(32), index: 0 },
	tag: '',
	metaHash: Buffer.alloc(32),
	outputIndex: 0,
	type: 0
};

/** The asset ID of the all-zero genesis, the tap key of the alt leaf commitment. */
export const EMPTY_GENESIS_ID: Buffer = genesisId(EMPTY_GENESIS);

const keyHex = (k: Uint8Array): string => Buffer.from(k).toString('hex');

const maxVersion = (cs: Iterable<AssetCommitment>): number => {
	let v = 0;
	for (const c of cs) v = Math.max(v, c.version);
	return v;
};

/** A tap leaf: leaf version and script. */
export interface TapLeaf {
	leafVersion: number;
	script: Buffer;
}

/**
 * The outer MS-SMT of a Taproot Asset output: every AssetCommitment, keyed by
 * its tap commitment key.
 */
export class TapCommitment {
	version: number;
	treeRoot: BranchNode;
	private readonly tree?: Tree;
	private readonly assetCommitments?: Map<string, AssetCommitment>;

	private constructor(
		version: number,
		treeRoot: BranchNode,
		tree?: Tree,
		assetCommitments?: Map<string, AssetCommitment>
	) {
		this.version = version;
		this.treeRoot = treeRoot;
		this.tree = tree;
		this.assetCommitments = assetCommitments;
	}

	/**
	 * Builds a tap commitment. Without a version it takes the max version of
	 * the asset commitments (V0 or V1). Commitments with the same tap key are
	 * merged.
	 */
	static fromAssetCommitments(
		version: number | undefined,
		commitments: readonly AssetCommitment[]
	): TapCommitment {
		if (version !== undefined) validateTapCommitmentVersion(version);
		const tree = new CompactedTree(new MemoryTreeStore());
		const map = new Map<string, AssetCommitment>();
		for (let c of commitments) {
			const key = c.tapCommitmentKey();
			const existing = map.get(keyHex(key));
			if (existing) {
				existing.merge(c);
				c = existing;
			}
			tree.insert(key, c.tapCommitmentLeaf());
			map.set(keyHex(key), c);
		}
		return new TapCommitment(
			version ?? maxVersion(commitments),
			tree.root(),
			tree,
			map
		);
	}

	/** Groups assets into asset commitments by tap key, then builds on those. */
	static fromAssets(
		version: number | undefined,
		assets: readonly Asset[]
	): TapCommitment {
		const lower = new Map<string, AssetCommitment>();
		for (const a of assets) {
			const k = keyHex(tapCommitmentKey(a));
			const c = lower.get(k);
			if (c) c.upsert(a);
			else lower.set(k, AssetCommitment.fromAssets([a]));
		}
		return TapCommitment.fromAssetCommitments(version, [...lower.values()]);
	}

	/**
	 * A commitment known only by its root, as derived from a proof. It can
	 * produce its tap leaf and tapscript root, but no proofs.
	 */
	static fromRoot(version: number, treeRoot: BranchNode): TapCommitment {
		validateTapCommitmentVersion(version);
		return new TapCommitment(version, treeRoot);
	}

	private requireTree(): {
		tree: Tree;
		commitments: Map<string, AssetCommitment>;
	} {
		if (!this.tree || !this.assetCommitments) {
			throw new TapError(CommitmentErrorCode.MissingTree);
		}
		return { tree: this.tree, commitments: this.assetCommitments };
	}

	private refreshVersion(): void {
		if (this.version === TapCommitmentVersion.V2) return;
		this.version = maxVersion(this.assetCommitments?.values() ?? []);
	}

	/**
	 * Inserts or replaces an asset commitment. An empty asset commitment is
	 * removed instead.
	 */
	upsert(c: AssetCommitment): void {
		const { tree, commitments } = this.requireTree();
		const key = c.tapCommitmentKey();
		if (c.treeRoot.nodeHash().equals(EMPTY_TREE_ROOT_HASH)) {
			tree.delete(key);
			commitments.delete(keyHex(key));
		} else {
			tree.insert(key, c.tapCommitmentLeaf());
			commitments.set(keyHex(key), c);
		}
		this.treeRoot = tree.root();
		this.refreshVersion();
	}

	/** Removes the asset commitment at `c`'s tap key. */
	delete(c: AssetCommitment): void {
		const { tree, commitments } = this.requireTree();
		const key = c.tapCommitmentKey();
		tree.delete(key);
		this.treeRoot = tree.root();
		commitments.delete(keyHex(key));
		this.refreshVersion();
	}

	rootNode(): BranchNode {
		return this.treeRoot;
	}

	/** The asset commitment at `tapKey`, if any. */
	commitment(tapKey: Buffer): AssetCommitment | undefined {
		return this.assetCommitments?.get(keyHex(tapKey));
	}

	/** Every asset commitment, in no particular order. */
	commitments(): AssetCommitment[] {
		return [...(this.assetCommitments?.values() ?? [])];
	}

	/** Every committed asset, alt leaves included. */
	committedAssets(): Asset[] {
		return this.commitments().flatMap((c) => c.assets());
	}

	/**
	 * The commitment's tapscript leaf. V0 and V1:
	 * version || marker || rootHash || rootSum. V2:
	 * tag || version || rootHash || rootSum.
	 */
	tapLeaf(): TapLeaf {
		const w = new ByteWriter();
		if (this.version === TapCommitmentVersion.V2) {
			w.writeBytes(V2_COMMITMENT_TAG).writeU8(this.version);
		} else {
			w.writeU8(this.version).writeBytes(TAPROOT_ASSETS_MARKER);
		}
		w.writeBytes(this.treeRoot.nodeHash()).writeU64(this.treeRoot.nodeSum());
		return { leafVersion: BASE_LEAF_VERSION, script: w.toBuffer() };
	}

	/**
	 * The tapscript root of an output holding this commitment, alone or next
	 * to the 32-byte tap hash of a sibling.
	 */
	tapscriptRoot(siblingHash?: Buffer): Buffer {
		const leaf = this.tapLeaf();
		const leafHash = tapLeafHash(leaf.leafVersion, leaf.script);
		return siblingHash ? tapBranchHash(leafHash, siblingHash) : leafHash;
	}

	/**
	 * The asset at (tapKey, assetKey), if any, and a proof of its inclusion or
	 * exclusion. When no asset commitment sits at `tapKey` the proof has no
	 * asset proof.
	 */
	proof(
		tapKey: Buffer,
		assetKey: Buffer
	): { asset?: Asset; proof: CommitmentProof } {
		const { tree, commitments } = this.requireTree();
		const proof: CommitmentProof = {
			taprootAssetProof: {
				version: this.version,
				proof: tree.merkleProof(tapKey),
				unknownOddTypes: []
			},
			unknownOddTypes: []
		};
		const ac = commitments.get(keyHex(tapKey));
		if (!ac) return { proof };
		const { asset, proof: assetProof } = ac.assetProof(assetKey);
		proof.assetProof = {
			version: ac.version,
			tapKey: ac.tapKey,
			proof: assetProof,
			unknownOddTypes: []
		};
		return { asset, proof };
	}

	/** A copy with its own trees. */
	copy(): TapCommitment {
		const cs = this.commitments();
		if (cs.length === 0) return new TapCommitment(this.version, this.treeRoot);
		return TapCommitment.fromAssetCommitments(
			this.version === TapCommitmentVersion.V2 ? this.version : undefined,
			cs.map((c) => c.copy())
		);
	}

	/** The same assets committed as V0 (or V1 when an asset is V1). */
	downgrade(): TapCommitment {
		const cs = this.commitments();
		if (cs.length === 0) {
			return new TapCommitment(TapCommitmentVersion.V0, this.treeRoot);
		}
		return TapCommitment.fromAssetCommitments(
			undefined,
			cs.map((c) => c.copy())
		);
	}

	/** Merges a copy of every asset commitment of `other` into this one. */
	merge(other: TapCommitment): void {
		if (!other.assetCommitments) {
			throw new TapError(CommitmentErrorCode.MissingTree);
		}
		if (other.assetCommitments.size === 0) return;
		if (!isSimilarTapCommitmentVersion(this.version, other.version)) {
			throw new TapError(
				CommitmentErrorCode.VersionMismatch,
				`${this.version}, ${other.version}`
			);
		}
		const { commitments } = this.requireTree();
		for (const [k, oc] of other.assetCommitments) {
			const existing = commitments.get(k);
			if (existing) existing.merge(oc);
			this.upsert(existing ?? oc.copy());
		}
	}

	/** The alt leaves: the assets of the commitment at the empty genesis ID. */
	fetchAltLeaves(): Asset[] {
		const { commitments } = this.requireTree();
		return commitments.get(keyHex(EMPTY_GENESIS_ID))?.assets() ?? [];
	}

	/**
	 * Adds alt leaves. Each must be a valid alt leaf, and none may share an
	 * asset commitment key with another or with an existing alt leaf.
	 */
	mergeAltLeaves(leaves: readonly Asset[]): void {
		if (leaves.length === 0) return;
		const { commitments } = this.requireTree();
		const keys = new Set<string>();
		for (const leaf of leaves) {
			validateAltLeaf(leaf);
			const k = keyHex(assetCommitmentKey(leaf));
			if (keys.has(k)) {
				throw new TapError(CommitmentErrorCode.DuplicateAltLeafKey, k);
			}
			keys.add(k);
		}
		let alt = commitments.get(keyHex(EMPTY_GENESIS_ID));
		if (alt) {
			for (const a of alt.assets()) {
				const k = keyHex(assetCommitmentKey(a));
				if (keys.has(k)) {
					throw new TapError(CommitmentErrorCode.DuplicateAltLeafKey, k);
				}
			}
		} else {
			alt = AssetCommitment.fromAssets([leaves[0]]);
		}
		for (const leaf of leaves) alt.upsert(leaf);
		this.upsert(alt);
	}
}

/**
 * Splits a commitment into one without its alt leaves, at the same version,
 * and the alt leaves themselves.
 */
export const trimAltLeaves = (
	c: TapCommitment
): { commitment: TapCommitment; altLeaves: Asset[] } => {
	const altLeaves = c.fetchAltLeaves();
	const rest = c
		.commitments()
		.filter((ac) => !ac.tapCommitmentKey().equals(EMPTY_GENESIS_ID));
	return {
		commitment: TapCommitment.fromAssetCommitments(c.version, rest),
		altLeaves
	};
};

/**
 * Rebuilds a commitment with the split commitment proofs dropped from split
 * assets, the form a split output's commitment is checked in.
 */
export const trimSplitWitnesses = (
	version: number | undefined,
	c: TapCommitment
): TapCommitment =>
	TapCommitment.fromAssets(
		version,
		c.committedAssets().map((a) => {
			const w = a.prevWitnesses[0];
			if (
				a.prevWitnesses.length === 1 &&
				w.splitCommitment &&
				w.txWitness.length === 0 &&
				w.prevId &&
				isZeroPrevId(w.prevId)
			) {
				return {
					...a,
					prevWitnesses: [{ ...w, splitCommitment: undefined }]
				};
			}
			return a;
		})
	);

const isZeroPrevId = (
	p: NonNullable<Asset['prevWitnesses'][0]['prevId']>
): boolean =>
	p.outPoint.hash.equals(Buffer.alloc(32)) &&
	p.outPoint.index === 0 &&
	p.id.equals(Buffer.alloc(32)) &&
	p.scriptKey.equals(Buffer.alloc(33));
