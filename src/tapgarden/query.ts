import type { AssetFilter, AssetStore, OwnedAssetRecord } from './interface';

export const assetMatches = (
	a: OwnedAssetRecord,
	f: AssetFilter = {}
): boolean =>
	(f.assetId === undefined || a.assetId === f.assetId) &&
	(f.groupKey === undefined || a.groupKey === f.groupKey) &&
	(f.anchorOutPoint === undefined || a.anchorOutPoint === f.anchorOutPoint) &&
	(!f.unspentOnly || !a.spent) &&
	(f.scriptKeyType === undefined || a.scriptKeyType === f.scriptKeyType);

/** listAssets with the filter applied here too, for stores that ignore it. */
export const queryAssets = async (
	store: AssetStore,
	filter: AssetFilter
): Promise<OwnedAssetRecord[]> =>
	(await store.listAssets(filter)).filter((a) => assetMatches(a, filter));

/** getAsset, or a listAssets lookup for stores without it. */
export const findAsset = async (
	store: AssetStore,
	assetId: string,
	scriptKey: string,
	anchorOutPoint: string
): Promise<OwnedAssetRecord | undefined> =>
	store.getAsset
		? store.getAsset(assetId, scriptKey, anchorOutPoint)
		: (await queryAssets(store, { assetId, anchorOutPoint })).find(
				(a) => a.scriptKey === scriptKey
		  );
