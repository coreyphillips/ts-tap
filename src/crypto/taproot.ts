import { compactSize } from '../encoding/compact-size';
import { taggedHash } from '../encoding/hash';
import { toXOnly, tweakPubKey } from './keys';

/** BIP 342 tapscript leaf version. */
export const BASE_LEAF_VERSION = 0xc0;

/** BIP 341 leaf hash. */
export function tapLeafHash(leafVersion: number, script: Uint8Array): Buffer;
/**
 * @deprecated Pass the leaf version first. Kept for callers of the old
 * `tapscript.tapLeafHash(script, leafVersion)`.
 */
export function tapLeafHash(script: Uint8Array, leafVersion?: number): Buffer;
export function tapLeafHash(
	a: number | Uint8Array,
	b: Uint8Array | number = BASE_LEAF_VERSION
): Buffer {
	// The argument types differ, so either order hashes the same leaf.
	const [leafVersion, script] =
		typeof a === 'number'
			? [a, b as Uint8Array]
			: [b as number, a as Uint8Array];
	return taggedHash(
		'TapLeaf',
		Buffer.from([leafVersion]),
		compactSize(script.length),
		script
	);
}

/** BIP 341 branch hash; children are sorted before hashing. */
export const tapBranchHash = (a: Uint8Array, b: Uint8Array): Buffer =>
	Buffer.compare(Buffer.from(a), Buffer.from(b)) > 0
		? taggedHash('TapBranch', b, a)
		: taggedHash('TapBranch', a, b);

/**
 * BIP 341 output key of `internalKey` committing to `merkleRoot`, or a BIP 86
 * key when `merkleRoot` is empty. Returned in Go's ToSerialized form: the
 * x-only key with a 0x02 prefix.
 */
export const taprootOutputKey = (
	internalKey: Buffer,
	merkleRoot: Buffer
): Buffer => {
	const x = toXOnly(internalKey);
	const tweak = taggedHash('TapTweak', x, merkleRoot);
	const q = tweakPubKey(x, tweak);
	return Buffer.concat([Buffer.from([0x02]), q.subarray(1)]);
};
