import { TapError } from '../errors';
import { ByteWriter, sha256 } from '../encoding';
import { AssetErrorCode } from './errors';
import type { Genesis, OutPoint, PrevId } from './types';

/** Parses Go's `txid:index` outpoint string (txid in display order). */
export const parseOutPoint = (s: string): OutPoint => {
	const m = /^([0-9a-fA-F]{64}):(\d+)$/.exec(s);
	if (!m || Number(m[2]) > 0xffffffff) {
		throw new TapError(AssetErrorCode.InvalidOutPoint, s);
	}
	return { hash: Buffer.from(m[1], 'hex').reverse(), index: Number(m[2]) };
};

export const formatOutPoint = (o: OutPoint): string =>
	`${Buffer.from(o.hash).reverse().toString('hex')}:${o.index}`;

/** Bitcoin wire serialization: hash || little-endian index. */
export const serializeOutPointWire = (o: OutPoint): Buffer =>
	new ByteWriter().writeBytes(o.hash).writeU32LE(o.index).toBuffer();

/**
 * The asset ID:
 *
 *	sha256(firstPrevOut || sha256(tag) || metaHash || outputIndex || type)
 */
export const genesisId = (g: Genesis): Buffer =>
	sha256(
		new ByteWriter()
			.writeBytes(serializeOutPointWire(g.firstPrevOut))
			.writeBytes(sha256(Buffer.from(g.tag, 'utf8')))
			.writeBytes(g.metaHash)
			.writeU32(g.outputIndex)
			.writeU8(g.type)
			.toBuffer()
	);

/** sha256(outPoint || assetId || xOnly(scriptKey)). */
export const prevIdHash = (p: PrevId): Buffer =>
	sha256(serializeOutPointWire(p.outPoint), p.id, p.scriptKey.subarray(1));
