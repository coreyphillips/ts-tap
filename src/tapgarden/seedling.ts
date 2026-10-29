import { TapError } from '../errors';
import { parseCompressedPubKey } from '../crypto/keys';
import { validateAssetName } from '../asset/predicates';
import { AssetType, AssetVersion } from '../asset/types';
import {
	decodeMetaJson,
	getDecDisplay,
	METADATA_DEC_DISPLAY_KEY,
	MetaType,
	validateMetaReveal,
	type MetaReveal
} from '../proof/meta';
import { TapgardenErrorCode } from './errors';

const MAX_U64 = (1n << 64n) - 1n;

/** Group key reveal versions a new group can use. */
export const GroupKeyVersion = {
	V0: 0,
	V1: 1
} as const;

/** An asset to mint, tapd's Seedling. */
export interface Seedling {
	name: string;
	/** See {@link AssetType}. */
	type: number;
	amount: bigint;
	/** See {@link AssetVersion}. V0 by default, as tapd. */
	assetVersion?: number;
	meta?: MetaReveal;
	/** Start a new group with this asset as its anchor. */
	newGroup?: boolean;
	/** Reveal version of a new group key. V0 by default. */
	groupKeyVersion?: number;
	/** Reissue into this existing group (33-byte group key). */
	groupKey?: Buffer;
}

const fail = (code: string, msg: string): never => {
	throw new TapError(code, msg);
};

/**
 * The decimal display a seedling's meta sets: the record, else a JSON
 * `decimal_display` field, else 0.
 */
export const seedlingDecDisplay = (meta?: MetaReveal): number => {
	if (!meta) return 0;
	if (meta.decimalDisplay !== undefined || meta.type !== MetaType.Json) {
		return meta.decimalDisplay ?? 0;
	}
	// JSON that is not an object carries no decimal display; Validate accepts it.
	let json: Record<string, unknown>;
	try {
		json = decodeMetaJson(meta.data);
	} catch {
		return 0;
	}
	if (!(METADATA_DEC_DISPLAY_KEY in json)) return 0;
	return getDecDisplay(meta);
};

/**
 * Checks a seedling on its own, as tapd's Seedling.validateFields. Checks
 * that need the batch or the stored groups are made when it is queued.
 */
export const validateSeedling = (s: Seedling): void => {
	validateAssetName(s.name);
	if (s.type !== AssetType.Normal && s.type !== AssetType.Collectible) {
		fail(TapgardenErrorCode.InvalidAssetType, `asset type ${s.type}`);
	}
	if (typeof s.amount !== 'bigint' || s.amount <= 0n || s.amount > MAX_U64) {
		fail(TapgardenErrorCode.InvalidAmount, `amount ${String(s.amount)}`);
	}
	if (s.type === AssetType.Collectible && s.amount !== 1n) {
		fail(
			TapgardenErrorCode.InvalidCollectibleAmount,
			'collectible assets must have amount 1'
		);
	}
	const version = s.assetVersion ?? AssetVersion.V0;
	if (version !== AssetVersion.V0 && version !== AssetVersion.V1) {
		fail(TapgardenErrorCode.InvalidAssetVersion, `asset version ${version}`);
	}
	const gkv = s.groupKeyVersion ?? GroupKeyVersion.V0;
	if (gkv !== GroupKeyVersion.V0 && gkv !== GroupKeyVersion.V1) {
		fail(TapgardenErrorCode.InvalidGroupKeyVersion, `group key version ${gkv}`);
	}
	if (s.newGroup && s.groupKey) {
		fail(
			TapgardenErrorCode.GroupConflict,
			'a seedling cannot start a group and reissue into one'
		);
	}
	if (s.groupKey) parseCompressedPubKey(s.groupKey, 'group key');
	if (s.meta) {
		validateMetaReveal(s.meta);
		seedlingDecDisplay(s.meta);
	}
};
