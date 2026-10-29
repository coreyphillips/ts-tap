import { TapError } from '../errors';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	sha256,
	u8,
	type TlvRecord
} from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import { decodeAsset, encodeGenesis, encodePrevWitnesses } from './codec';
import { AssetErrorCode } from './errors';
import { EMPTY_GENESIS, isEmptyGenesis } from './predicates';
import {
	AssetLeafType,
	AssetVersion,
	EncodeType,
	ScriptVersionV0,
	type Asset,
	type Witness
} from './types';

const MAX_U16 = 0xffff;

/**
 * A minimal alt leaf is 39 bytes of inner TLV (script version and script key)
 * plus a one-byte length prefix. Go bounds the leaf count by it.
 */
const MIN_ALT_LEAF_SIZE = 40;

const invalid = (msg: string): TapError =>
	new TapError(AssetErrorCode.InvalidAltLeaf, msg);

/** A valid alt leaf: an empty V0 asset that carries only a script key. */
export const newAltLeaf = (
	scriptKey: Buffer,
	scriptVersion = ScriptVersionV0,
	prevWitnesses: Witness[] = []
): Asset => ({
	version: AssetVersion.V0,
	genesis: {
		...EMPTY_GENESIS,
		firstPrevOut: { ...EMPTY_GENESIS.firstPrevOut }
	},
	amount: 0n,
	lockTime: 0n,
	relativeLockTime: 0n,
	prevWitnesses,
	scriptVersion,
	scriptKey: parseCompressedPubKey(scriptKey, 'alt leaf script key'),
	unknownOddTypes: []
});

/** Go's ValidateAltLeaf. */
export const validateAltLeaf = (a: Asset): void => {
	if (a.version !== AssetVersion.V0)
		throw invalid('alt leaf version must be 0');
	if (!isEmptyGenesis(a.genesis)) {
		throw invalid('alt leaf genesis must be the empty genesis');
	}
	if (a.amount !== 0n) throw invalid('alt leaf amount must be 0');
	if (a.lockTime !== 0n) throw invalid('alt leaf lock time must be 0');
	if (a.relativeLockTime !== 0n) {
		throw invalid('alt leaf relative lock time must be 0');
	}
	if (a.splitCommitmentRoot) {
		throw invalid('alt leaf split commitment root must be empty');
	}
	if (a.groupKey) throw invalid('alt leaf group key must be empty');
	if (a.scriptKey.length !== 33 || a.scriptKey.equals(Buffer.alloc(33))) {
		throw invalid('alt leaf script key must be non-nil');
	}
};

/** The asset commitment key of an alt leaf, which never has a group key. */
const altLeafKey = (a: Asset): string =>
	sha256(a.scriptKey.subarray(1)).toString('hex');

/**
 * Validates each leaf and checks that no two share an asset commitment key,
 * nor collide with `existingKeys` (hex keys, updated in place).
 */
export const addAltLeafKeysVerifyUnique = (
	existingKeys: Set<string>,
	leaves: readonly Asset[]
): void => {
	for (const leaf of leaves) {
		validateAltLeaf(leaf);
		const key = altLeafKey(leaf);
		if (existingKeys.has(key)) {
			throw new TapError(AssetErrorCode.DuplicateAltLeafKey, key);
		}
		existingKeys.add(key);
	}
};

/** Go's ValidAltLeaves: every leaf valid, every commitment key unique. */
export const validateAltLeaves = (leaves: readonly Asset[]): void =>
	addAltLeafKeysVerifyUnique(new Set(), leaves);

/**
 * Encodes one alt leaf. Version, genesis, amount and group key are fixed for
 * alt leaves, so only the witnesses, script version and script key are
 * written, plus any unknown odd types.
 */
export const encodeAltLeaf = (a: Asset): Buffer => {
	const records: TlvRecord[] = [];
	if (a.prevWitnesses.length > 0) {
		records.push({
			type: AssetLeafType.PrevWitness,
			value: encodePrevWitnesses(a.prevWitnesses, EncodeType.Normal)
		});
	}
	const sv = Buffer.alloc(2);
	sv.writeUInt16BE(a.scriptVersion);
	records.push({ type: AssetLeafType.ScriptVersion, value: sv });
	records.push({
		type: AssetLeafType.ScriptKey,
		value: expectLength(a.scriptKey, 33, 'script key')
	});
	return encodeTlvStreamSorted(records.concat(a.unknownOddTypes));
};

/**
 * Decodes one alt leaf. Go reuses the full asset decoder, so any field the
 * stream leaves out takes its zero value.
 */
export const decodeAltLeaf = (b: Buffer): Asset => {
	const records = decodeTlvStream(b);
	const has = (t: bigint): boolean => records.some((r) => r.type === t);
	const defaults: TlvRecord[] = [];
	if (!has(AssetLeafType.Version)) {
		defaults.push({ type: AssetLeafType.Version, value: u8(0) });
	}
	if (!has(AssetLeafType.Genesis)) {
		defaults.push({
			type: AssetLeafType.Genesis,
			value: encodeGenesis(EMPTY_GENESIS)
		});
	}
	if (!has(AssetLeafType.Amount)) {
		defaults.push({ type: AssetLeafType.Amount, value: u8(0) });
	}
	if (defaults.length === 0) return decodeAsset(b);
	return decodeAsset(encodeTlvStreamSorted(records.concat(defaults)));
};

const checkUniqueScriptKeys = (leaves: readonly Asset[]): void => {
	const seen = new Set<string>();
	for (const leaf of leaves) {
		const k = leaf.scriptKey.toString('hex');
		if (seen.has(k)) {
			throw new TapError(AssetErrorCode.DuplicateScriptKeys, k);
		}
		seen.add(k);
	}
};

/**
 * Encodes alt leaves as Go's AltLeavesEncoder does: a BigSize count, then
 * each leaf's TLV stream with a BigSize length prefix. Script keys must be
 * unique.
 */
export const encodeAltLeaves = (leaves: readonly Asset[]): Buffer => {
	checkUniqueScriptKeys(leaves);
	const w = new ByteWriter().writeBigSize(BigInt(leaves.length));
	for (const leaf of leaves) w.writeVarBytes(encodeAltLeaf(leaf));
	return w.toBuffer();
};

/**
 * Decodes an alt leaves record. Go caps the record at 64 KiB and the leaf
 * count at what that length can hold, and rejects repeated script keys.
 */
export const decodeAltLeaves = (b: Buffer): Asset[] => {
	if (b.length > MAX_U16) {
		throw new TapError(
			AssetErrorCode.TooLarge,
			`alt leaves record too large: ${b.length}`
		);
	}
	const r = new ByteReader(b);
	const n = r.readBigSize();
	if (n > BigInt(Math.floor(b.length / MIN_ALT_LEAF_SIZE))) {
		throw new TapError(
			AssetErrorCode.TooManyInputs,
			`num items ${n} exceeds capacity for record length ${b.length}`
		);
	}
	const leaves: Asset[] = [];
	for (let i = 0n; i < n; i++) {
		const len = r.readBigSize();
		if (len > BigInt(MAX_U16)) {
			throw new TapError(AssetErrorCode.TooLarge, `alt leaf too large: ${len}`);
		}
		leaves.push(decodeAltLeaf(r.readBytes(Number(len))));
	}
	if (!r.done) {
		throw new TapError(
			AssetErrorCode.InvalidRecord,
			`${r.remaining} unread bytes in alt leaves`
		);
	}
	checkUniqueScriptKeys(leaves);
	return leaves;
};
