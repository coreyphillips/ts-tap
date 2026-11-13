import { TapError, type TapErrorCode } from '../errors';
import { parseCompressedPubKey, toXOnly, tweakPubKey } from '../crypto/keys';
import { taggedHash } from '../encoding';
import type { KeyDescriptor } from '../keychain';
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

/** A script key the caller chose, tapd's ScriptKey. */
export interface SeedlingScriptKey {
	/**
	 * The 33-byte key the asset is held at. Only its x coordinate is checked:
	 * the asset holds 0x02 || x, as tapd's BIP 86 keys do.
	 */
	pubKey: Buffer;
	/** The key it is derived from. Recorded so the asset can be spent. */
	rawKey: KeyDescriptor;
	/** The tapscript root `rawKey` is tweaked with. Absent or empty for BIP 86. */
	tweak?: Buffer;
}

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
	/**
	 * Join the new group that the seedling of this name, queued earlier in
	 * the same batch, starts. tapd's group_anchor.
	 */
	groupAnchor?: string;
	/** Internal key of a new group. A fresh key ring key when absent. */
	groupInternalKey?: KeyDescriptor;
	/**
	 * A 32-byte tapscript root a new group key commits to, so later issuance
	 * can be authorized by a script. The tweak of a V0 group key, and the
	 * custom subtree root of a V1 one.
	 */
	groupTapscriptRoot?: Buffer;
	/** The key the asset is held at. A fresh BIP 86 key when absent. */
	scriptKey?: SeedlingScriptKey;
}

const fail = (code: TapErrorCode, msg: string): never => {
	throw new TapError(code, msg);
};

/**
 * The script key `rawKey` tweaked by `tweak`, 0x02 || x as tapd serializes
 * it, or the BIP 86 key without a tweak.
 */
export const tweakedScriptKey = (rawKey: Buffer, tweak?: Buffer): Buffer => {
	const x = toXOnly(parseCompressedPubKey(rawKey, 'script key'));
	const t = tweak?.length
		? taggedHash('TapTweak', x, tweak)
		: taggedHash('TapTweak', x);
	return Buffer.concat([Buffer.from([0x02]), tweakPubKey(x, t).subarray(1)]);
};

const inRange = (n: unknown, max: number): boolean =>
	Number.isInteger(n) && (n as number) >= 0 && (n as number) <= max;

// A spend encodes the locator as a BIP 32 path with a hardened family and a
// u32 index, so a locator outside those ranges mints an unspendable asset.
const checkKeyDescriptor = (k: KeyDescriptor, what: string): void => {
	parseCompressedPubKey(k.pubKey, what);
	const { family, index } = k.locator ?? {};
	if (!inRange(family, 0x7fffffff) || !inRange(index, 0xffffffff)) {
		fail(TapgardenErrorCode.InvalidKey, `${what} has no valid key locator`);
	}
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
	if (s.groupAnchor !== undefined && (s.newGroup || s.groupKey)) {
		fail(
			TapgardenErrorCode.GroupConflict,
			'a group member cannot start a group or reissue into one'
		);
	}
	if (!s.newGroup && (s.groupInternalKey || s.groupTapscriptRoot)) {
		fail(
			TapgardenErrorCode.GroupConflict,
			'group key options need a seedling that starts a new group'
		);
	}
	if (s.groupInternalKey) {
		checkKeyDescriptor(s.groupInternalKey, 'group internal key');
	}
	if (s.groupTapscriptRoot && s.groupTapscriptRoot.length !== 32) {
		fail(
			TapgardenErrorCode.InvalidTapscriptRoot,
			`group tapscript root of ${s.groupTapscriptRoot.length} bytes`
		);
	}
	// A V1 reveal decodes an all-zero custom root as no root at all.
	if (
		gkv === GroupKeyVersion.V1 &&
		s.groupTapscriptRoot?.equals(Buffer.alloc(32))
	) {
		fail(
			TapgardenErrorCode.InvalidTapscriptRoot,
			'all-zero group tapscript root'
		);
	}
	if (s.scriptKey) {
		checkKeyDescriptor(s.scriptKey.rawKey, 'script key');
		const tweakLen = s.scriptKey.tweak?.length ?? 0;
		if (tweakLen !== 0 && tweakLen !== 32) {
			fail(
				TapgardenErrorCode.InvalidTapscriptRoot,
				`script key tweak of ${tweakLen} bytes`
			);
		}
		const want = tweakedScriptKey(s.scriptKey.rawKey.pubKey, s.scriptKey.tweak);
		const got = parseCompressedPubKey(s.scriptKey.pubKey, 'script key');
		if (!toXOnly(got).equals(want.subarray(1))) {
			fail(
				TapgardenErrorCode.InvalidKey,
				'script key is not its raw key tweaked by its tweak'
			);
		}
	}
	if (s.meta) {
		validateMetaReveal(s.meta);
		seedlingDecDisplay(s.meta);
	}
};
