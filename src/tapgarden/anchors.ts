import type { AssetStore } from './interface';
import { queryAssets } from './query';

/**
 * The anchors a proof export without an outpoint could mean. A passive
 * asset keeps its asset ID and script key across anchors, so records that
 * are neither spent nor spent externally win. With none, every anchor counts.
 */
export const exportAnchors = async (
	assets: AssetStore,
	assetId: string,
	scriptKey: string
): Promise<string[]> => {
	const all = (await queryAssets(assets, { assetId })).filter(
		(a) => a.scriptKey === scriptKey
	);
	const live = all.filter((a) => !a.spent && !a.spentExternally);
	return [...new Set((live.length ? live : all).map((a) => a.anchorOutPoint))];
};
