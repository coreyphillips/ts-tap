import { TapError } from '../errors';
import {
	decodeTlvStream,
	encodeTlvStream,
	expectLength,
	taggedHash,
	u8,
	type TlvRecord
} from '../encoding';
import {
	ecc,
	KeyErrorCode,
	parseCompressedPubKey,
	toXOnly,
	tweakPubKey
} from '../crypto/keys';
import {
	deriveChildPubKey,
	MAINNET_XPUB_VERSION,
	pedersenCommit,
	type ExtendedPubKey
} from '../crypto/pedersen';
import {
	BASE_LEAF_VERSION,
	tapBranchHash,
	tapLeafHash as leafHash
} from '../commitment/tapscript';
import { AssetErrorCode } from './errors';
import type { GroupKey } from './types';

const PUBKEY_LEN = 33;
const HASH_LEN = 32;
const OP_RETURN = 0x6a;
const OP_CHECKSIG = 0xac;

/** secp256k1 group order. */
const CURVE_N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

/** How the non-spendable leaves of a V1 group key tapscript are built. */
export const NonSpendLeafVersion = {
	/** A leaf that starts with OP_RETURN. */
	OpReturn: 1,
	/** An OP_CHECKSIG leaf whose key is a Pedersen commitment. */
	Pedersen: 2
} as const;

/** TLV types inside a V1 group key reveal. */
export const GroupKeyRevealTlvType = {
	Version: 0n,
	InternalKey: 2n,
	TapscriptRoot: 4n,
	CustomSubtreeRoot: 7n
} as const;

/**
 * V0 reveal. The group key is `TapTweak(rawKey + assetId·G, tapscriptRoot)`.
 */
export interface GroupKeyRevealV0 {
	version: 0;
	/** 33-byte compressed key. */
	rawKey: Buffer;
	/** Empty or a 32-byte tapscript root. */
	tapscriptRoot: Buffer;
}

/**
 * V1 reveal. The group key is `TapTweak(internalKey, tapscriptRoot)`, where
 * the tapscript tree commits to the genesis asset ID in a non-spendable leaf.
 */
export interface GroupKeyRevealV1 {
	version: 1;
	/** See {@link NonSpendLeafVersion}. Go calls this field `version`. */
	nonSpendLeafVersion: number;
	/** 33-byte compressed key. */
	internalKey: Buffer;
	/** 32 bytes. */
	tapscriptRoot: Buffer;
	/** Optional 32-byte root of a custom script subtree. */
	customSubtreeRoot?: Buffer;
}

export type GroupKeyReveal = GroupKeyRevealV0 | GroupKeyRevealV1;

const invalidReveal = (msg: string): TapError =>
	new TapError(AssetErrorCode.InvalidGroupKeyReveal, msg);

/** The key a reveal tweaks into the group key. */
export const groupKeyRevealRawKey = (r: GroupKeyReveal): Buffer =>
	r.version === 0 ? r.rawKey : r.internalKey;

/**
 * Encodes a reveal as Go's GroupKeyRevealEncoder does. V0 is the raw key
 * followed by the bare tapscript root; V1 is a TLV stream, always longer than
 * the 65 bytes a V0 reveal can take, which is how decoders tell them apart.
 */
export const encodeGroupKeyReveal = (r: GroupKeyReveal): Buffer => {
	if (r.version === 0) {
		// groupPubKeyV0 takes no other length, and a longer root would push
		// the encoding past 65 bytes so that it decodes as V1.
		if (r.tapscriptRoot.length !== 0 && r.tapscriptRoot.length !== HASH_LEN) {
			throw invalidReveal(
				`V0 tapscript root must be empty or ${HASH_LEN} bytes, got ${r.tapscriptRoot.length}`
			);
		}
		return Buffer.concat([
			expectLength(r.rawKey, PUBKEY_LEN, 'group key reveal raw key'),
			r.tapscriptRoot
		]);
	}
	const records: TlvRecord[] = [
		{ type: GroupKeyRevealTlvType.Version, value: u8(r.nonSpendLeafVersion) },
		{
			type: GroupKeyRevealTlvType.InternalKey,
			value: expectLength(r.internalKey, PUBKEY_LEN, 'internal key')
		},
		{
			type: GroupKeyRevealTlvType.TapscriptRoot,
			value: expectLength(r.tapscriptRoot, HASH_LEN, 'tapscript root')
		}
	];
	if (r.customSubtreeRoot) {
		records.push({
			type: GroupKeyRevealTlvType.CustomSubtreeRoot,
			value: expectLength(r.customSubtreeRoot, HASH_LEN, 'custom subtree root')
		});
	}
	return encodeTlvStream(records);
};

const KNOWN_GKR_TYPES: ReadonlySet<bigint> = new Set(
	Object.values(GroupKeyRevealTlvType)
);

/**
 * Decodes a group key reveal record. A value of at most 65 bytes is a V0
 * reveal, anything longer a V1 TLV stream. Go drops unknown odd types inside
 * a V1 reveal, so they are not kept here either.
 */
export const decodeGroupKeyReveal = (b: Buffer): GroupKeyReveal => {
	if (b.length <= PUBKEY_LEN + HASH_LEN) {
		if (b.length < PUBKEY_LEN)
			throw invalidReveal('group key reveal too short');
		// Go accepts an all-zero raw key here and checks any other is a point.
		const rawKey = Buffer.from(b.subarray(0, PUBKEY_LEN));
		if (!rawKey.equals(Buffer.alloc(PUBKEY_LEN))) {
			parseCompressedPubKey(rawKey, 'group key reveal raw key');
		}
		return {
			version: 0,
			rawKey,
			tapscriptRoot: Buffer.from(b.subarray(PUBKEY_LEN))
		};
	}
	const r: GroupKeyRevealV1 = {
		version: 1,
		nonSpendLeafVersion: 0,
		internalKey: Buffer.alloc(PUBKEY_LEN),
		tapscriptRoot: Buffer.alloc(HASH_LEN)
	};
	for (const rec of decodeTlvStream(b, (t) => KNOWN_GKR_TYPES.has(t))) {
		switch (rec.type) {
			case GroupKeyRevealTlvType.Version:
				r.nonSpendLeafVersion = expectLength(rec.value, 1, 'gkr version')[0];
				break;
			case GroupKeyRevealTlvType.InternalKey:
				r.internalKey = Buffer.from(
					expectLength(rec.value, PUBKEY_LEN, 'gkr internal key')
				);
				break;
			case GroupKeyRevealTlvType.TapscriptRoot:
				r.tapscriptRoot = Buffer.from(
					expectLength(rec.value, HASH_LEN, 'gkr tapscript root')
				);
				break;
			case GroupKeyRevealTlvType.CustomSubtreeRoot: {
				const root = expectLength(rec.value, HASH_LEN, 'gkr custom root');
				if (!root.equals(Buffer.alloc(HASH_LEN))) {
					r.customSubtreeRoot = Buffer.from(root);
				}
				break;
			}
			default:
		}
	}
	return r;
};

/** btcd's ScriptBuilder.AddData: the minimal push of `data`. */
const pushData = (data: Buffer): Buffer => {
	if (data.length === 0) return Buffer.from([0x00]);
	if (data.length === 1 && data[0] >= 1 && data[0] <= 16) {
		return Buffer.from([0x50 + data[0]]);
	}
	if (data.length === 1 && data[0] === 0x81) return Buffer.from([0x4f]);
	if (data.length <= 75) return Buffer.concat([u8(data.length), data]);
	if (data.length <= 0xff) {
		return Buffer.concat([Buffer.from([0x4c, data.length]), data]);
	}
	const len = Buffer.alloc(2);
	len.writeUInt16LE(data.length);
	return Buffer.concat([Buffer.from([0x4d]), len, data]);
};

/**
 * Turns a NUMS key into an xpub, using its x coordinate as the chain code,
 * at depth 3 with the mainnet version, and derives the child key at 0/0.
 */
export const numsXPub = (
	numsKey: Buffer
): { extendedKey: ExtendedPubKey; childKey: Buffer } => {
	const extendedKey: ExtendedPubKey = {
		version: MAINNET_XPUB_VERSION,
		depth: 3,
		parentFingerprint: Buffer.alloc(4),
		childNumber: 0,
		chainCode: Buffer.from(numsKey.subarray(1, 33)),
		key: Buffer.from(numsKey)
	};
	const child = deriveChildPubKey(deriveChildPubKey(extendedKey, 0), 0);
	return { extendedKey, childKey: child.key };
};

/**
 * Commits to `msg` in an unmasked Pedersen commitment, then derives the
 * 0/0 child of the xpub built from it, as Go's TweakedNumsKey does.
 */
export const tweakedNumsKey = (
	msg: Buffer
): { extendedKey: ExtendedPubKey; childKey: Buffer } =>
	numsXPub(pedersenCommit({ msg: expectLength(msg, HASH_LEN, 'nums msg') }));

/**
 * Script of a leaf that can never be spent, optionally committing to `data`:
 * `OP_RETURN <data>`, or `<pedersen key> OP_CHECKSIG` where the key commits
 * to `data` zero-padded to 32 bytes.
 */
export const nonSpendableScript = (version: number, data?: Buffer): Buffer => {
	switch (version) {
		case NonSpendLeafVersion.OpReturn:
			return data === undefined
				? Buffer.from([OP_RETURN])
				: Buffer.concat([Buffer.from([OP_RETURN]), pushData(data)]);
		case NonSpendLeafVersion.Pedersen: {
			if (data && data.length > HASH_LEN) {
				throw invalidReveal('non-spendable leaf data too large');
			}
			const msg = Buffer.alloc(HASH_LEN);
			data?.copy(msg);
			const { childKey } = tweakedNumsKey(msg);
			return Buffer.concat([
				pushData(toXOnly(childKey)),
				Buffer.from([OP_CHECKSIG])
			]);
		}
		default:
			throw new TapError(
				AssetErrorCode.UnknownNonSpendLeafVersion,
				`unknown version ${version}`
			);
	}
};

/** Leaf hash of {@link nonSpendableScript}. */
export const nonSpendableLeafHash = (version: number, data?: Buffer): Buffer =>
	leafHash(BASE_LEAF_VERSION, nonSpendableScript(version, data));

/**
 * Root of a V1 group key tapscript tree. With no custom root it is the asset
 * ID leaf alone; otherwise the asset ID leaf is paired with a branch of an
 * empty non-spendable leaf and the custom root. Also returns the inclusion
 * proof for the custom subtree.
 */
export const groupKeyTapscriptRoot = (
	version: number,
	genesisAssetId: Buffer,
	customRoot?: Buffer
): { root: Buffer; customSubtreeInclusionProof: Buffer } => {
	const emptyLeaf = nonSpendableLeafHash(version);
	const idLeaf = nonSpendableLeafHash(
		version,
		expectLength(genesisAssetId, HASH_LEN, 'asset id')
	);
	let root = idLeaf;
	if (customRoot) {
		root = tapBranchHash(
			idLeaf,
			tapBranchHash(emptyLeaf, expectLength(customRoot, HASH_LEN, 'root'))
		);
	}
	return {
		root,
		customSubtreeInclusionProof: Buffer.concat([emptyLeaf, idLeaf])
	};
};

/** Builds a V1 reveal for a genesis asset ID. */
export const newGroupKeyRevealV1 = (
	nonSpendLeafVersion: number,
	internalKey: Buffer,
	genesisAssetId: Buffer,
	customSubtreeRoot?: Buffer
): GroupKeyRevealV1 => ({
	version: 1,
	nonSpendLeafVersion,
	internalKey: Buffer.from(expectLength(internalKey, PUBKEY_LEN, 'key')),
	tapscriptRoot: groupKeyTapscriptRoot(
		nonSpendLeafVersion,
		genesisAssetId,
		customSubtreeRoot
	).root,
	...(customSubtreeRoot ? { customSubtreeRoot } : {})
});

const reduceModN = (b: Buffer): Buffer => {
	const v = BigInt('0x' + b.toString('hex')) % CURVE_N;
	return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
};

const outputKey = (internal: Buffer, root?: Buffer): Buffer => {
	const x = toXOnly(internal);
	const tweak = root
		? taggedHash('TapTweak', x, root)
		: taggedHash('TapTweak', x);
	return tweakPubKey(x, tweak);
};

const parseRevealKey = (k: Buffer): Buffer => {
	if (k.length !== PUBKEY_LEN || !ecc.isPoint(k)) {
		throw new TapError(KeyErrorCode.InvalidKey, 'group reveal raw key invalid');
	}
	return k;
};

/**
 * Go's GroupPubKeyV0: `internal = rawKey + singleTweak·G`, then the BIP 341
 * tweak with `tapTweak` as script root, or the no-script tweak if it is
 * empty. Returns the 33-byte compressed group key.
 */
export const groupPubKeyV0 = (
	rawKey: Buffer,
	singleTweak: Buffer,
	tapTweak: Buffer
): Buffer => {
	if (singleTweak.length !== HASH_LEN) {
		throw invalidReveal(`genesis tweak must be ${HASH_LEN} bytes`);
	}
	if (tapTweak.length !== 0 && tapTweak.length !== HASH_LEN) {
		throw invalidReveal(`tapscript tweaks must be ${HASH_LEN} bytes`);
	}
	const t = reduceModN(singleTweak);
	let internal: Uint8Array | null = parseRevealKey(rawKey);
	if (!t.equals(Buffer.alloc(HASH_LEN))) {
		internal = ecc.pointAddScalar(internal, t, true);
	}
	if (!internal) {
		throw new TapError(
			KeyErrorCode.InvalidKey,
			'group internal key is infinity'
		);
	}
	return outputKey(
		Buffer.from(internal),
		tapTweak.length === 0 ? undefined : tapTweak
	);
};

/**
 * Derives the group key a reveal commits to for `assetId`, the genesis asset
 * ID of the group. A V1 reveal's tapscript root must be the one its asset ID
 * and custom root produce.
 */
export const groupPubKeyFromReveal = (
	r: GroupKeyReveal,
	assetId: Buffer
): Buffer => {
	if (r.version === 0) {
		return groupPubKeyV0(r.rawKey, assetId, r.tapscriptRoot);
	}
	const internal = parseRevealKey(r.internalKey);
	const { root } = groupKeyTapscriptRoot(
		r.nonSpendLeafVersion,
		assetId,
		r.customSubtreeRoot
	);
	if (!root.equals(r.tapscriptRoot)) {
		throw new TapError(
			AssetErrorCode.GroupKeyRevealRootMismatch,
			`expected ${r.tapscriptRoot.toString('hex')}, computed ${root.toString(
				'hex'
			)}`
		);
	}
	return outputKey(internal, r.tapscriptRoot);
};

/**
 * The group key a reveal commits to for `assetId`, with the reveal's version,
 * raw key and roots attached as Go's GroupKey carries them.
 */
export const groupKeyFromReveal = (
	r: GroupKeyReveal,
	assetId: Buffer
): GroupKey => ({
	groupPubKey: groupPubKeyFromReveal(r, assetId),
	version: r.version,
	rawKey: Buffer.from(groupKeyRevealRawKey(r)),
	tapscriptRoot: Buffer.from(r.tapscriptRoot),
	...(r.version === 1 && r.customSubtreeRoot
		? { customSubtreeRoot: Buffer.from(r.customSubtreeRoot) }
		: {})
});
