import { TapError } from '../errors';
import { sha256 } from '../encoding';
import { LeafNode } from '../mssmt';
import { encodeAsset, encodeAssetNoWitness } from './codec';
import { AssetErrorCode } from './errors';
import { genesisId } from './genesis';
import type { Asset, GroupKey } from './types';
import { AssetVersion } from './types';

/** The asset ID of the asset's genesis. */
export const assetId = (a: Asset): Buffer => genesisId(a.genesis);

/** Whether two optional group keys name the same group (both absent counts). */
export const isSameGroup = (a?: GroupKey, b?: GroupKey): boolean => {
	if (!a || !b) return a === b;
	return a.groupPubKey.equals(b.groupPubKey);
};

/**
 * The key of the asset's commitment within a TapCommitment:
 * sha256(xOnly(groupKey)) for a grouped asset, the asset ID otherwise.
 */
export const tapCommitmentKey = (a: Asset): Buffer =>
	a.groupKey ? sha256(a.groupKey.groupPubKey.subarray(1)) : assetId(a);

/**
 * The key of the asset within its AssetCommitment. Assets without a group key
 * cannot be reissued, so the asset ID (already the tap commitment key) is
 * left out: sha256(xOnly(scriptKey)). Otherwise sha256(assetId ||
 * xOnly(scriptKey)).
 */
export const assetCommitmentKey = (a: Asset): Buffer => {
	const xOnly = a.scriptKey.subarray(1);
	return a.groupKey ? sha256(assetId(a), xOnly) : sha256(xOnly);
};

/**
 * The asset as an MS-SMT leaf, summing to its amount. A V0 asset commits to
 * its full encoding, a V1 asset to its encoding without witness stacks.
 */
export const assetLeaf = (a: Asset): LeafNode => {
	switch (a.version) {
		case AssetVersion.V0:
			return new LeafNode(encodeAsset(a), a.amount);
		case AssetVersion.V1:
			return new LeafNode(encodeAssetNoWitness(a), a.amount);
		default:
			throw new TapError(AssetErrorCode.UnknownVersion, `version ${a.version}`);
	}
};
