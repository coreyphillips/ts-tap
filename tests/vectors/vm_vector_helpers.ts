import type { Asset } from '../../src/asset';
import type { SplitAsset } from '../../src/commitment';
import type { ChainLookup } from '../../src/proof';
import { newInputSet, type InputSet } from '../../src/tapscript';
import { assetFromVector, prevIdFromVector } from './asset_vector_helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

// Go's zero asset.Asset, which ToSplitSet allows in place of a real one.
const emptyAsset = (): Asset => ({
	version: 0,
	genesis: {
		firstPrevOut: { hash: Buffer.alloc(32), index: 0 },
		tag: '',
		metaHash: Buffer.alloc(32),
		outputIndex: 0,
		type: 0
	},
	amount: 0n,
	lockTime: 0n,
	relativeLockTime: 0n,
	prevWitnesses: [],
	scriptVersion: 0,
	scriptKey: Buffer.alloc(33),
	unknownOddTypes: []
});

/**
 * Go's TestSplitSet.ToSplitSet, as the split assets the VM takes. The locator
 * keys only index the set; the VM reads the assets. An entry with no script
 * key is Go's empty asset.
 */
export const splitAssetsFromVector = (v: any[] | null): SplitAsset[] =>
	(v ?? []).map((e) => ({
		asset: e.value.asset.script_key
			? assetFromVector(e.value.asset)
			: emptyAsset(),
		outputIndex: e.value.output_index
	}));

/** Go's TestInputSet.ToInputSet. */
export const inputSetFromVector = (v: any[] | null): InputSet =>
	newInputSet(
		(v ?? []).map((e) => {
			const prevId = prevIdFromVector(e.prev_id);
			if (!prevId) throw new Error('input entry without prev ID');
			return { prevId, asset: assetFromVector(e.asset) };
		})
	);

/** vm_test.go's mockChainLookup. */
export const mockChainLookup: ChainLookup = {
	currentHeight: async () => 0,
	txBlockHeight: async () => 234,
	meanBlockTimestamp: async () => 1_717_955_203
};
