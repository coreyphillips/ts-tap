import { TapError } from '../errors';
import { deriveBurnKey, NUMS_KEY } from './burn';
import { AssetErrorCode } from './errors';
import {
	AssetType,
	AssetVersion,
	MAX_ASSET_NAME_LENGTH,
	ScriptVersionV0,
	type Asset,
	type Genesis,
	type PrevId,
	type Witness
} from './types';

const ZERO_32 = Buffer.alloc(32);
const ZERO_KEY = Buffer.alloc(33);

/** The all-zero prev ID a genesis witness carries. */
export const ZERO_PREV_ID: Readonly<PrevId> = Object.freeze({
	outPoint: { hash: ZERO_32, index: 0 },
	id: ZERO_32,
	scriptKey: ZERO_KEY
});

/** The zero genesis that alt leaves carry. */
export const EMPTY_GENESIS: Readonly<Genesis> = Object.freeze({
	firstPrevOut: { hash: ZERO_32, index: 0 },
	tag: '',
	metaHash: ZERO_32,
	outputIndex: 0,
	type: AssetType.Normal
});

/** A fresh, mutable copy of ZERO_PREV_ID. */
export const zeroPrevId = (): PrevId => ({
	outPoint: { hash: Buffer.alloc(32), index: 0 },
	id: Buffer.alloc(32),
	scriptKey: Buffer.alloc(33)
});

export const isZeroPrevId = (p: PrevId): boolean =>
	p.outPoint.index === 0 &&
	p.outPoint.hash.equals(ZERO_32) &&
	p.id.equals(ZERO_32) &&
	p.scriptKey.equals(ZERO_KEY);

export const isEmptyGenesis = (g: Genesis): boolean =>
	g.firstPrevOut.index === 0 &&
	g.firstPrevOut.hash.equals(ZERO_32) &&
	g.tag === '' &&
	g.metaHash.equals(ZERO_32) &&
	g.outputIndex === 0 &&
	g.type === AssetType.Normal;

/** A script key decoded as all zeroes stands for Go's nil key. */
const hasScriptKey = (a: Asset): boolean =>
	a.scriptKey.length === 33 && !a.scriptKey.equals(ZERO_KEY);

/** True for a split commitment witness: a prev ID, no stack, a split proof. */
export const isSplitCommitWitness = (w: Witness): boolean =>
	w.prevId !== undefined &&
	w.txWitness.length === 0 &&
	w.splitCommitment !== undefined;

/**
 * True if the asset's only witness is a genesis witness: a zero prev ID with
 * no stack and no split commitment.
 */
export const hasGenesisWitness = (a: Asset): boolean => {
	if (a.prevWitnesses.length !== 1) return false;
	const w = a.prevWitnesses[0];
	if (!w.prevId || w.txWitness.length > 0 || w.splitCommitment) return false;
	return isZeroPrevId(w.prevId);
};

/**
 * True if a grouped asset's only witness is a signed genesis witness: a zero
 * prev ID with a non-empty stack and no split commitment.
 */
export const hasGenesisWitnessForGroup = (a: Asset): boolean => {
	if (!a.groupKey || a.prevWitnesses.length !== 1) return false;
	const w = a.prevWitnesses[0];
	if (!w.prevId || w.txWitness.length === 0 || w.splitCommitment) {
		return false;
	}
	return isZeroPrevId(w.prevId);
};

/** True if the asset was minted rather than transferred. */
export const isGenesisAsset = (a: Asset): boolean =>
	hasGenesisWitness(a) || hasGenesisWitnessForGroup(a);

/** True if a grouped genesis asset still lacks its group witness. */
export const needsGenesisWitnessForGroup = (a: Asset): boolean =>
	hasGenesisWitness(a) && a.groupKey !== undefined;

/** True if the asset's only witness is a split commitment witness. */
export const hasSplitCommitmentWitness = (a: Asset): boolean =>
	a.prevWitnesses.length === 1 && isSplitCommitWitness(a.prevWitnesses[0]);

/**
 * True for the root asset of a transfer: neither a genesis asset nor a split
 * leaf. Only these assets spend inputs directly.
 */
export const isTransferRoot = (a: Asset): boolean =>
	!isGenesisAsset(a) && !hasSplitCommitmentWitness(a);

/**
 * True if `scriptKey` is the burn key for the first input of `witness`. A
 * split leaf is checked against the first input of its root asset.
 */
export const isBurnKey = (scriptKey: Buffer, witness: Witness): boolean => {
	let prevId: PrevId;
	if (isSplitCommitWitness(witness)) {
		const root = witness.splitCommitment!.rootAsset;
		if (root.prevWitnesses.length === 0 || !root.prevWitnesses[0].prevId) {
			return false;
		}
		prevId = root.prevWitnesses[0].prevId;
	} else {
		if (!witness.prevId) return false;
		prevId = witness.prevId;
	}
	return scriptKey.equals(deriveBurnKey(prevId));
};

/** True if the asset's script key is the burn key of its first input. */
export const isBurn = (a: Asset): boolean => {
	if (!hasScriptKey(a) || a.prevWitnesses.length === 0) return false;
	return isBurnKey(a.scriptKey, a.prevWitnesses[0]);
};

/** True for a zero-amount asset locked to the NUMS key. */
export const isUnSpendable = (a: Asset): boolean =>
	a.amount === 0n && a.scriptKey.equals(NUMS_KEY);

export const isUnknownAssetVersion = (a: Asset): boolean =>
	a.version !== AssetVersion.V0 && a.version !== AssetVersion.V1;

/** True if the asset would live in a tap commitment's alt commitment. */
export const isAltLeaf = (a: Asset): boolean =>
	a.groupKey === undefined && isEmptyGenesis(a.genesis);

// Go's unicode.IsPrint: letters, marks, numbers, punctuation, symbols and the
// ASCII space only.
const PRINTABLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S} ]$/u;

/** Checks an asset name (genesis tag) the way Go's ValidateAssetName does. */
export const validateAssetName = (name: string): void => {
	const fail = (msg: string): never => {
		throw new TapError(AssetErrorCode.InvalidAssetName, msg);
	};
	const bytes = Buffer.from(name, 'utf8');
	if (bytes.length === 0) fail('asset name cannot be empty');
	if (bytes.length > MAX_ASSET_NAME_LENGTH) {
		fail(`asset name cannot exceed ${MAX_ASSET_NAME_LENGTH} bytes`);
	}
	// A lone surrogate has no UTF-8 form, so it does not survive the round trip.
	if (bytes.toString('utf8') !== name) {
		fail('asset name is not a valid UTF-8 string');
	}
	for (const ch of name) {
		if (!PRINTABLE.test(ch)) {
			fail(
				`asset name cannot contain unprintable character: \\x${ch
					.codePointAt(0)!
					.toString(16)
					.toUpperCase()}`
			);
		}
	}
	if (name.trim().length === 0) fail('asset name cannot contain only spaces');
};

/** Go's Asset.Validate: the checks a proof's asset must pass. */
export const validateAsset = (a: Asset): void => {
	if (!hasScriptKey(a)) {
		throw new TapError(
			AssetErrorCode.MissingScriptKey,
			'asset script key is missing'
		);
	}
	if (
		a.genesis.type !== AssetType.Normal &&
		a.genesis.type !== AssetType.Collectible
	) {
		throw new TapError(
			AssetErrorCode.UnknownAssetType,
			`unknown asset type: ${a.genesis.type}`
		);
	}
	if (a.scriptVersion !== ScriptVersionV0) {
		throw new TapError(
			AssetErrorCode.UnknownScriptVersion,
			`unknown asset script version: ${a.scriptVersion}`
		);
	}
	if (
		isGenesisAsset(a) &&
		a.genesis.type === AssetType.Collectible &&
		a.amount !== 1n
	) {
		throw new TapError(
			AssetErrorCode.InvalidCollectibleAmount,
			'amount must be 1 for genesis asset of type collectible'
		);
	}
	validateAssetName(a.genesis.tag);
};
