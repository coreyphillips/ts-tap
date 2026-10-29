import { TapError } from '../errors';
import { ByteWriter, sha256, taggedHash } from '../encoding';
import { toXOnly, tweakPubKey } from '../crypto/keys';
import { newAltLeaf } from './alt-leaf';
import { deriveBurnKey, NUMS_KEY } from './burn';
import { assetCommitmentKey, tapCommitmentKey } from './commitment';
import { AssetErrorCode } from './errors';
import { serializeOutPointWire } from './genesis';
import { isTransferRoot } from './predicates';
import {
	ScriptVersionV0,
	type Asset,
	type PrevId,
	type Witness
} from './types';

/** Tag whose hash prefixes the tweak data of a spender leaf's script key. */
export const SPENDER_KEY_TAG = 'taproot-assets:stxo-spender';

const requirePrevId = (w: Witness): PrevId => {
	if (!w.prevId) {
		throw new TapError(AssetErrorCode.MissingPrevId, 'witness has no prevID');
	}
	return w.prevId;
};

/**
 * The STXO alt leaf of an input: an empty asset whose script key is the
 * input's burn key.
 */
export const makeSpentAsset = (witness: Witness): Asset =>
	newAltLeaf(deriveBurnKey(requirePrevId(witness)), ScriptVersionV0);

/**
 * The STXO alt leaves of the inputs a transfer root spends. Genesis assets
 * and split leaves spend no input directly, so they have none.
 */
export const collectSTXO = (outAsset: Asset): Asset[] => {
	if (!isTransferRoot(outAsset)) return [];
	if (outAsset.prevWitnesses.length === 0) {
		throw new TapError(AssetErrorCode.NoWitnesses, 'asset has no witnesses');
	}
	return outAsset.prevWitnesses.map(makeSpentAsset);
};

/**
 * Script key of the spender leaf of an input:
 *
 *	spenderKey = NUMS + h_tapTweak(NUMS || sha256(tag) || outPoint || assetId
 *		|| xOnly(scriptKey))·G
 *
 * returned with even y, as Go does after a round trip through x-only form.
 */
export const deriveSpenderKey = (prevId: PrevId): Buffer => {
	const data = new ByteWriter()
		.writeBytes(sha256(Buffer.from(SPENDER_KEY_TAG, 'utf8')))
		.writeBytes(serializeOutPointWire(prevId.outPoint))
		.writeBytes(prevId.id)
		.writeBytes(prevId.scriptKey.subarray(1))
		.toBuffer();
	const internal = toXOnly(NUMS_KEY);
	const key = tweakPubKey(internal, taggedHash('TapTweak', internal, data));
	return Buffer.concat([Buffer.from([0x02]), key.subarray(1)]);
};

/**
 * The alt leaf naming `spender` as the spender of the input `witness`
 * references. Its single witness element is
 * `sha256(tapCommitmentKey || assetCommitmentKey)` of the spender.
 */
export const makeSpenderAsset = (witness: Witness, spender: Asset): Asset => {
	const leaf = newAltLeaf(
		deriveSpenderKey(requirePrevId(witness)),
		ScriptVersionV0
	);
	leaf.prevWitnesses = [
		{
			txWitness: [
				sha256(tapCommitmentKey(spender), assetCommitmentKey(spender))
			]
		}
	];
	return leaf;
};

/** The spender alt leaves for every input a transfer root spends. */
export const collectSpenders = (outAsset: Asset): Asset[] => {
	if (!isTransferRoot(outAsset)) return [];
	if (outAsset.prevWitnesses.length === 0) {
		throw new TapError(AssetErrorCode.NoWitnesses, 'asset has no witnesses');
	}
	return outAsset.prevWitnesses.map((w) => makeSpenderAsset(w, outAsset));
};
