import { TapError } from '../errors';
import { LightningErrorCode as E } from './errors';

export const AUXILIARY_FEATURES_RECORD = 65545n;
/** Require negotiated initial channel parameters; offer STXO and spender proofs. */
export const nativeAssetFeatures = (): Map<bigint, Buffer> =>
	new Map([[AUXILIARY_FEATURES_RECORD, Buffer.from([0, 1, 0x68])]]);
export interface AssetChannelFeatures {
	stxo: boolean;
	spender: boolean;
	negotiatedChannelConfig: true;
}
export interface AssetFeatureNegotiationOptions {
	/**
	 * Takes a peer that signals neither bit 6 nor bit 7 as one that derives
	 * the first commitment from the negotiated channel configs, as this
	 * side does. Lightning Terminal v0.17.11 (taproot-assets v0.8.8 on lnd
	 * v0.21.8) derives it so and signals neither bit. A tapd on lnd
	 * v0.21.3 or older signals neither too and derives it from zeroed
	 * configs, and nothing on the wire tells the two apart: only the one
	 * who knows the peer's build can say. Every other check stands.
	 */
	assumeNegotiatedChannelConfig?: boolean;
}
export const negotiateAssetFeatures = (
	records: ReadonlyMap<bigint, Buffer>,
	options: AssetFeatureNegotiationOptions = {}
): AssetChannelFeatures => {
	const bytes = records.get(AUXILIARY_FEATURES_RECORD);
	if (
		!bytes ||
		bytes.length < 2 ||
		bytes.length > 258 ||
		bytes.readUInt16BE(0) !== bytes.length - 2
	)
		throw new TapError(
			E.InvalidRecord,
			'missing or invalid asset channel features'
		);
	const has = (bit: number): boolean => {
		const offset = bytes.length - 1 - Math.floor(bit / 8);
		return offset >= 2 && (bytes[offset] & (1 << (bit % 8))) !== 0;
	};
	for (let bit = 0; bit < (bytes.length - 2) * 8; bit += 2)
		if (has(bit) && ![2, 4, 6].includes(bit))
			throw new TapError(
				E.UnsupportedHost,
				`unsupported required asset feature ${bit}`
			);
	if (!has(6) && !has(7) && options.assumeNegotiatedChannelConfig !== true)
		throw new TapError(
			E.UnsupportedHost,
			'peer requires legacy initial asset commitment parameters'
		);
	const stxo = has(2) || has(3);
	const spender = has(4) || has(5);
	if (spender && !stxo)
		throw new TapError(E.InvalidRecord, 'spender feature requires STXO');
	return { stxo, spender, negotiatedChannelConfig: true };
};
