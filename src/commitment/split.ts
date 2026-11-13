import { TapError } from '../errors';
import { ByteWriter, sha256 } from '../encoding';
import type { LeafNode, Tree } from '../mssmt';
import type { Proof } from '../mssmt/proof';
import { CompactedTree, MemoryTreeStore, checkedAdd } from '../mssmt';
import { parseCompressedPubKey } from '../crypto/keys';
import { NUMS_KEY } from '../asset/burn';
import { assetId, assetLeaf } from '../asset/commitment';
import { copyAsset, copyPrevId } from '../asset/copy';
import type { Asset, OutPoint, PrevId } from '../asset/types';
import { AssetType } from '../asset/types';
import { CommitmentErrorCode } from './errors';

/** Where one output of a split goes. */
export interface SplitLocator {
	outputIndex: number;
	/** 32-byte asset ID. */
	assetId: Buffer;
	/** 33-byte compressed script key. */
	scriptKey: Buffer;
	amount: bigint;
	/** Version of the split asset created for this locator. */
	assetVersion?: number;
}

/**
 * The key of a split in the split commitment tree:
 * sha256(outputIndex || assetId || xOnly(scriptKey)). The amount is the
 * leaf's sum, not part of the key.
 */
export const splitLocatorHash = (l: SplitLocator): Buffer =>
	sha256(
		new ByteWriter()
			.writeU32(l.outputIndex)
			.writeBytes(l.assetId)
			.writeBytes(l.scriptKey.subarray(1))
			.toBuffer()
	);

/** The locator of a split asset that sits in output `outputIndex`. */
export const splitLocatorFromAsset = (
	a: Asset,
	outputIndex: number
): SplitLocator => ({
	outputIndex,
	assetId: assetId(a),
	scriptKey: a.scriptKey,
	amount: a.amount,
	assetVersion: a.version
});

/**
 * The split asset as committed in the split tree: its leaf with the split
 * commitment proof left out, since the proof is computed over the tree.
 */
export const splitCommitmentLeaf = (splitAsset: Asset): LeafNode => {
	const [first, ...rest] = splitAsset.prevWitnesses;
	return assetLeaf({
		...splitAsset,
		prevWitnesses: first
			? [{ ...first, splitCommitment: undefined }, ...rest]
			: []
	});
};

export interface SplitCommitmentInput {
	asset: Asset;
	outPoint: OutPoint;
}

/** A split output: the new asset and the anchor output it goes to. */
export interface SplitAsset {
	asset: Asset;
	outputIndex: number;
}

export interface SplitCommitment {
	/** Input assets, keyed by the hex of their prev ID's wire form. */
	prevAssets: Map<string, { prevId: PrevId; asset: Asset }>;
	rootAsset: Asset;
	/** Split assets, keyed by the hex of their locator hash. */
	splitAssets: Map<string, SplitAsset>;
	tree: Tree;
}

const ZERO_PREV_ID: PrevId = {
	outPoint: { hash: Buffer.alloc(32), index: 0 },
	id: Buffer.alloc(32),
	scriptKey: Buffer.alloc(33)
};

/**
 * Go's CopySpendTemplate: a deep copy of the asset without split root or
 * lock times, so no split asset shares state with the input.
 */
const spendTemplate = (a: Asset): Asset => ({
	...copyAsset(a),
	// Each split gets its own script key, so the input's derivation goes.
	tweakedScriptKey: undefined,
	splitCommitmentRoot: undefined,
	lockTime: 0n,
	relativeLockTime: 0n
});

/**
 * Splits the inputs across the locators. The root locator keeps the change
 * and becomes the root asset, which commits to the split tree and spends
 * every input. Each split asset carries a proof of its leaf in that tree.
 * Amounts must add up exactly; a zero-amount root must use the NUMS key.
 *
 * Every leaf commits to `rootLockTimes`, because the VM rebuilds each split
 * leaf with the root asset's lock times. Go commits zero here, so it cannot
 * split a spend whose root is time-locked.
 */
export const newSplitCommitment = (
	inputs: readonly SplitCommitmentInput[],
	rootLocator: SplitLocator,
	externalLocators: readonly SplitLocator[],
	rootLockTimes?: { lockTime: bigint; relativeLockTime: bigint }
): SplitCommitment => {
	if (inputs.length === 0) {
		throw new TapError(CommitmentErrorCode.InvalidSplitAmount, 'no inputs');
	}
	let total = 0n;
	for (const i of inputs) total = checkedAdd(total, i.asset.amount);
	const assetType = inputs[0].asset.genesis.type;

	if (externalLocators.length === 0) {
		throw new TapError(CommitmentErrorCode.InvalidSplitLocator);
	}
	if (assetType === AssetType.Collectible) {
		if (rootLocator.amount !== 0n) {
			throw new TapError(CommitmentErrorCode.NonZeroSplitAmount);
		}
		if (externalLocators.length !== 1) {
			throw new TapError(CommitmentErrorCode.InvalidSplitLocatorCount);
		}
	}
	const rootIsNums = rootLocator.scriptKey.equals(NUMS_KEY);
	if (rootLocator.amount === 0n && !rootIsNums) {
		throw new TapError(CommitmentErrorCode.InvalidSplitScriptKey);
	}
	if (rootLocator.amount !== 0n && rootIsNums) {
		throw new TapError(CommitmentErrorCode.NonZeroSplitAmount);
	}

	const locators = [...externalLocators, rootLocator];
	const rootIdx = locators.length - 1;
	const splitAssets = new Map<string, SplitAsset>();
	const tree = new CompactedTree(new MemoryTreeStore());
	let remaining = total;
	locators.forEach((l, idx) => {
		if (idx !== rootIdx && l.amount === 0n) {
			throw new TapError(CommitmentErrorCode.ZeroSplitAmount);
		}
		// Go's NewScriptKey drops the parity, so the split asset always
		// carries the even form of the locator's key.
		const scriptKey = parseCompressedPubKey(l.scriptKey, 'split script key');
		const split: Asset = {
			...spendTemplate(inputs[0].asset),
			...rootLockTimes,
			amount: l.amount,
			version: l.assetVersion ?? 0,
			scriptKey: Buffer.concat([Buffer.from([0x02]), scriptKey.subarray(1)]),
			prevWitnesses: [{ prevId: copyPrevId(ZERO_PREV_ID), txWitness: [] }]
		};
		const key = splitLocatorHash(l);
		tree.insert(key, assetLeaf(split));
		splitAssets.set(key.toString('hex'), {
			asset: split,
			outputIndex: l.outputIndex
		});
		if (remaining < l.amount) {
			throw new TapError(CommitmentErrorCode.InvalidSplitAmount);
		}
		remaining -= l.amount;
	});
	if (remaining !== 0n) {
		throw new TapError(CommitmentErrorCode.InvalidSplitAmount);
	}

	const rootSplit = splitAssets.get(
		splitLocatorHash(rootLocator).toString('hex')
	);
	const prevAssets = new Map<string, { prevId: PrevId; asset: Asset }>();
	const root = tree.root();
	const rootAsset: Asset = {
		...copyAsset(rootSplit!.asset),
		prevWitnesses: inputs.map((i) => {
			const prevId = copyPrevId({
				outPoint: i.outPoint,
				id: assetId(i.asset),
				scriptKey: i.asset.scriptKey
			});
			prevAssets.set(
				Buffer.concat([
					i.outPoint.hash,
					new ByteWriter().writeU32(i.outPoint.index).toBuffer(),
					prevId.id,
					prevId.scriptKey
				]).toString('hex'),
				{ prevId, asset: copyAsset(i.asset) }
			);
			return { prevId: copyPrevId(prevId), txWitness: [] };
		}),
		splitCommitmentRoot: {
			hash: Buffer.from(root.nodeHash()),
			sum: root.nodeSum()
		}
	};

	for (const l of locators) {
		const key = splitLocatorHash(l);
		const s = splitAssets.get(key.toString('hex'))!;
		s.asset = {
			...s.asset,
			prevWitnesses: [
				{
					prevId: copyPrevId(ZERO_PREV_ID),
					txWitness: [],
					splitCommitment: {
						proof: tree.merkleProof(key),
						rootAsset: copyAsset(rootAsset)
					}
				}
			]
		};
	}

	return { prevAssets, rootAsset, splitAssets, tree };
};

/**
 * The proof of the root locator's leaf in the split tree, which every proof
 * of the split carries. `rootOutputIndex` is the root locator's output.
 */
export const rootLocatorProof = (
	split: SplitCommitment,
	rootOutputIndex: number
): Proof => {
	const key = splitLocatorHash(
		splitLocatorFromAsset(split.rootAsset, rootOutputIndex)
	);
	const proof = split.splitAssets.get(key.toString('hex'))?.asset
		.prevWitnesses[0]?.splitCommitment?.proof;
	if (!proof) throw new TapError(CommitmentErrorCode.InvalidSplitLocator);
	return proof;
};
