import { expectLength, taggedHash } from '../encoding';
import { parseCompressedPubKey, toXOnly, tweakPubKey } from '../crypto/keys';
import { NUMS_KEY } from './burn';
import { genesisId } from './genesis';
import { nonSpendableLeafHash, NonSpendLeafVersion } from './group-key';
import { isBurnKey } from './predicates';
import type { Asset } from './types';

/** Go's asset.ScriptKeyType, with the values of the RPC enum. */
export const ScriptKeyType = {
	Unknown: 0,
	/** A BIP 86 key with no script path. */
	Bip86: 1,
	/** A key tweaked with a tapscript root this wallet does not interpret. */
	ScriptPathExternal: 2,
	/** The burn key of the asset's first input. */
	Burn: 3,
	/** The NUMS key of a zero-value output. */
	Tombstone: 4,
	/** A key of a Lightning channel funding or commitment output. */
	Channel: 5,
	/** A V2 address key, unique per asset ID by a Pedersen leaf. */
	UniquePedersen: 6
} as const;
export type ScriptKeyType = (typeof ScriptKeyType)[keyof typeof ScriptKeyType];

/** lnd's keychain.KeyDescriptor, flattened as the vPSBT carries it. */
export interface RawKeyDescriptor {
	/** 33-byte compressed key. */
	pubKey: Buffer;
	family: number;
	index: number;
}

/** Go's asset.TweakedScriptKey: the derivation behind a script key. */
export interface TweakedScriptKey {
	rawKey: RawKeyDescriptor;
	/** Tapscript root the raw key is tweaked with; empty for BIP 86. */
	tweak: Buffer;
	/** Declared kind. Absent or Unknown leaves it to determineScriptKeyType. */
	type?: ScriptKeyType;
}

/** Go's asset.ScriptKey: the public key and, when known, its derivation. */
export interface ScriptKey {
	/** 33-byte compressed key. */
	pubKey: Buffer;
	tweakedScriptKey?: TweakedScriptKey;
}

/** The BIP 86 script key of a raw key, tapd's NewScriptKeyBip86. */
export const bip86ScriptKey = (rawKey: Buffer): Buffer => {
	const x = toXOnly(parseCompressedPubKey(rawKey, 'script key'));
	// Go round-trips the tweaked point through Schnorr serialization.
	return Buffer.concat([
		Buffer.from([0x02]),
		tweakPubKey(x, taggedHash('TapTweak', x)).subarray(1)
	]);
};

/** The tapscript root a V2 address key commits to for one asset ID. */
export const uniqueScriptKeyTweak = (id: Buffer): Buffer =>
	nonSpendableLeafHash(
		NonSpendLeafVersion.Pedersen,
		expectLength(id, 32, 'asset ID')
	);

/** tapd's DeriveUniqueScriptKey with ScriptKeyDerivationUniquePedersen (0). */
export const deriveUniqueScriptKey = (receiver: Buffer, id: Buffer): Buffer => {
	const internal = toXOnly(parseCompressedPubKey(receiver));
	const point = tweakPubKey(
		internal,
		taggedHash('TapTweak', internal, uniqueScriptKeyTweak(id))
	);
	// Script keys are the even-y lift of their x-only serialization.
	return Buffer.concat([Buffer.from([2]), point.subarray(1)]);
};

const sameX = (a: Buffer, b: Buffer): boolean =>
	a.length === 33 && b.length === 33 && a.subarray(1).equals(b.subarray(1));

/**
 * Go's ScriptKey.DetermineType. A declared type wins. A known derivation is
 * BIP 86 with no tweak, unique Pedersen when it matches the asset's ID, and
 * script path otherwise. Without one, the NUMS key is a tombstone and the
 * burn key of the asset's first input is a burn. Channel keys are never
 * guessed. Pass the asset the key belongs to so the ID and burn checks run.
 */
export const determineScriptKeyType = (
	key: ScriptKey,
	asset?: Asset
): ScriptKeyType => {
	const t = key.tweakedScriptKey;
	if (t?.type !== undefined && t.type !== ScriptKeyType.Unknown) return t.type;
	if (t) {
		if (t.tweak.length === 0) return ScriptKeyType.Bip86;
		if (
			asset &&
			sameX(
				deriveUniqueScriptKey(t.rawKey.pubKey, genesisId(asset.genesis)),
				key.pubKey
			)
		)
			return ScriptKeyType.UniquePedersen;
		return ScriptKeyType.ScriptPathExternal;
	}
	if (key.pubKey.equals(NUMS_KEY)) return ScriptKeyType.Tombstone;
	if (
		asset &&
		asset.prevWitnesses.length > 0 &&
		isBurnKey(key.pubKey, asset.prevWitnesses[0])
	)
		return ScriptKeyType.Burn;
	return ScriptKeyType.Unknown;
};

/** Kinds that never hold spendable value for this wallet's coin selection. */
export const isUnspendableScriptKeyType = (t: ScriptKeyType): boolean =>
	t === ScriptKeyType.Burn ||
	t === ScriptKeyType.Tombstone ||
	t === ScriptKeyType.Channel;
