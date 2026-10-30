import type { TapAddress } from '../address';
import type { OutPoint } from '../asset';
import { genesisId, nonSpendableLeafHash, NonSpendLeafVersion } from '../asset';
import { toXOnly, tweakPubKey, parseCompressedPubKey } from '../crypto';
import {
	ByteReader,
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	expectLength,
	partitionTlv,
	taggedHash,
	type TlvRecord
} from '../encoding';
import { TapError } from '../errors';
import {
	decodeBlockHeader,
	encodeBlockHeader,
	taprootProofDeriveByAssetInclusion,
	txid,
	type BlockHeader,
	type Proof
} from '../proof';
import { tapscriptPreimageTapHash } from '../commitment';
import { CourierErrorCode } from './errors';

export interface SendOutput {
	assetId: Buffer;
	assetVersion: number;
	amount: bigint;
	derivationMethod: number;
	scriptKey: Buffer;
}
export interface SendFragment {
	version: number;
	blockHeader: BlockHeader;
	blockHeight: number;
	outPoint: OutPoint;
	outputs: SendOutput[];
	taprootAssetRoot: Buffer;
	unknownOddTypes: TlvRecord[];
}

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

const invalid = (why: string): never => {
	throw new TapError(CourierErrorCode.InvalidFragment, why);
};
const validate = (f: SendFragment): void => {
	if (f.version !== 1) invalid('unsupported send fragment version');
	if (f.outputs.length === 0 || f.outputs.length > 256)
		invalid('invalid number of fragment outputs');
	if (
		new Set(f.outputs.map((o) => o.assetId.toString('hex'))).size !==
		f.outputs.length
	)
		invalid('duplicate asset IDs');
	for (const o of f.outputs) {
		expectLength(o.assetId, 32, 'asset ID');
		parseCompressedPubKey(o.scriptKey);
		if (o.assetVersion !== 0 && o.assetVersion !== 1)
			invalid('unsupported asset version');
		if (o.derivationMethod !== 0) invalid('unsupported script key derivation');
		if (o.amount <= 0n) invalid('fragment amount must be positive');
	}
};

export const encodeSendFragment = (f: SendFragment): Buffer => {
	validate(f);
	const outputs = new ByteWriter().writeBigSize(f.outputs.length);
	for (const o of [...f.outputs].sort((a, b) => a.assetId.compare(b.assetId))) {
		outputs
			.writeBytes(o.assetId)
			.writeU8(o.assetVersion)
			.writeU64(o.amount)
			.writeU8(o.derivationMethod)
			.writeBytes(o.scriptKey);
	}
	return encodeTlvStreamSorted([
		{ type: 0n, value: Buffer.from([f.version]) },
		{ type: 2n, value: encodeBlockHeader(f.blockHeader) },
		{ type: 4n, value: new ByteWriter().writeU32(f.blockHeight).toBuffer() },
		{
			type: 6n,
			value: new ByteWriter()
				.writeBytes(expectLength(f.outPoint.hash, 32, 'outpoint hash'))
				.writeU32(f.outPoint.index)
				.toBuffer()
		},
		{ type: 8n, value: outputs.toBuffer() },
		{
			type: 10n,
			value: expectLength(f.taprootAssetRoot, 32, 'taproot asset root')
		},
		...f.unknownOddTypes
	]);
};

export const decodeSendFragment = (bytes: Buffer): SendFragment => {
	const { known, unknown: unknownOddTypes } = partitionTlv(
		decodeTlvStream(bytes),
		new Set([0n, 2n, 4n, 6n, 8n, 10n])
	);
	const field = (n: bigint): Buffer =>
		known.get(n) ?? invalid(`missing fragment field ${n}`);
	const outPoint = new ByteReader(expectLength(field(6n), 36, 'outpoint'));
	const reader = new ByteReader(field(8n));
	const count = reader.readBigSize();
	if (count === 0n || count > 256n)
		invalid('invalid number of fragment outputs');
	const outputs: SendOutput[] = [];
	for (let i = 0n; i < count; i++) {
		outputs.push({
			assetId: reader.readBytes(32),
			assetVersion: reader.readU8(),
			amount: reader.readU64(),
			derivationMethod: reader.readU8(),
			scriptKey: reader.readBytes(33)
		});
	}
	reader.end();
	const fragment: SendFragment = {
		version: expectLength(field(0n), 1, 'fragment version')[0],
		blockHeader: decodeBlockHeader(field(2n)),
		blockHeight: expectLength(field(4n), 4, 'block height').readUInt32BE(),
		outPoint: { hash: outPoint.readBytes(32), index: outPoint.readU32() },
		outputs,
		taprootAssetRoot: expectLength(field(10n), 32, 'taproot asset root'),
		unknownOddTypes
	};
	validate(fragment);
	return fragment;
};

/** The root committed by this output, accounting for split witnesses and V1 downgrade. */
export const proofCommitment = (
	p: Proof
): { assetRoot: Buffer; merkleRoot: Buffer } => {
	const keys = taprootProofDeriveByAssetInclusion(p.inclusionProof, p.asset);
	const output = p.anchorTx.txOut[p.inclusionProof.outputIndex];
	const key = output.pkScript.subarray(2).toString('hex');
	const entry = [...keys].find(([pub]) => pub.slice(2) === key);
	if (!entry) invalid('proof does not commit to its asset output');
	const c = entry![1];
	const sibling = p.inclusionProof.commitmentProof?.tapSiblingPreimage;
	return {
		assetRoot: c.tapscriptRoot(),
		merkleRoot: c.tapscriptRoot(sibling && tapscriptPreimageTapHash(sibling))
	};
};

export const fragmentFromProof = (
	p: Proof,
	address: TapAddress
): SendFragment => {
	const id = genesisId(p.asset.genesis);
	if (!deriveUniqueScriptKey(address.scriptKey, id).equals(p.asset.scriptKey))
		invalid('proof script key does not match V2 address');
	return {
		version: 1,
		blockHeader: p.blockHeader,
		blockHeight: p.blockHeight,
		outPoint: { hash: txid(p.anchorTx), index: p.inclusionProof.outputIndex },
		outputs: [
			{
				assetId: id,
				assetVersion: p.asset.version,
				amount: p.asset.amount,
				derivationMethod: 0,
				scriptKey: p.asset.scriptKey
			}
		],
		taprootAssetRoot: proofCommitment(p).assetRoot,
		unknownOddTypes: []
	};
};
