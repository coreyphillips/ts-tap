import { encodeAddressRecords } from '../address';
import { encodeAltLeaves } from '../asset/alt-leaf';
import { encodeAsset, encodePrevId } from '../asset/codec';
import { encodeTapscriptPreimage } from '../commitment/tapscript';
import { u64, u8 } from '../encoding';
import { TapError } from '../errors';
import { encodeProof } from '../proof/proof';
import { TappsbtErrorCode } from './errors';
import {
	bip32DerivationFromKeyDesc,
	hdCoinType,
	PsbtKeyTypeGlobal,
	PsbtKeyTypeInput,
	PsbtKeyTypeOutput,
	type Bip32Derivation,
	type TaprootBip32Derivation,
	type VInput,
	type VOutput,
	type VPacket
} from './interface';

export const PSBT_MAGIC = Buffer.from([0x70, 0x73, 0x62, 0x74, 0xff]);

// Standard BIP 174 key types the virtual packet uses.
export const PsbtInputType = {
	NonWitnessUtxo: 0x00,
	WitnessUtxo: 0x01,
	PartialSig: 0x02,
	SighashType: 0x03,
	RedeemScript: 0x04,
	WitnessScript: 0x05,
	Bip32Derivation: 0x06,
	FinalScriptSig: 0x07,
	FinalScriptWitness: 0x08,
	TaprootKeySpendSig: 0x13,
	TaprootScriptSpendSig: 0x14,
	TaprootLeafScript: 0x15,
	TaprootBip32Derivation: 0x16,
	TaprootInternalKey: 0x17,
	TaprootMerkleRoot: 0x18
} as const;

export const PsbtOutputType = {
	Bip32Derivation: 0x02,
	TaprootInternalKey: 0x05,
	TaprootBip32Derivation: 0x07
} as const;

const INT64_MAX = (1n << 63n) - 1n;

export const compactSize = (n: number): Buffer => {
	if (n < 0xfd) return Buffer.from([n]);
	if (n <= 0xffff) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16LE(n, 1);
		return b;
	}
	if (n <= 0xffffffff) {
		const b = Buffer.alloc(5);
		b[0] = 0xfe;
		b.writeUInt32LE(n, 1);
		return b;
	}
	const b = Buffer.alloc(9);
	b[0] = 0xff;
	b.writeBigUInt64LE(BigInt(n), 1);
	return b;
};

const varBytes = (b: Uint8Array): Buffer =>
	Buffer.concat([compactSize(b.length), b]);

interface Kv {
	key: Buffer;
	value: Buffer;
}

const kv = (type: number, value: Uint8Array, keyData?: Uint8Array): Kv => ({
	key: Buffer.concat([Buffer.from([type]), keyData ?? Buffer.alloc(0)]),
	value: Buffer.from(value)
});

const writeMap = (out: Buffer[], pairs: readonly Kv[]): void => {
	for (const p of pairs) out.push(varBytes(p.key), varBytes(p.value));
	out.push(Buffer.from([0x00]));
};

const u32le = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32LE(n >>> 0, 0);
	return b;
};

/** psbt.SerializeBIP32Derivation: fingerprint and path, little-endian. */
export const serializeBip32Derivation = (
	fingerprint: number,
	path: readonly number[]
): Buffer => Buffer.concat([u32le(fingerprint), ...path.map(u32le)]);

/** psbt.SerializeTaprootBip32Derivation. */
export const serializeTaprootBip32Derivation = (
	d: TaprootBip32Derivation
): Buffer => {
	for (const h of d.leafHashes) {
		if (h.length !== 32) {
			throw new TapError(
				TappsbtErrorCode.InvalidDerivation,
				`invalid leaf hash length: ${h.length}`
			);
		}
	}
	return Buffer.concat([
		compactSize(d.leafHashes.length),
		...d.leafHashes,
		serializeBip32Derivation(d.masterKeyFingerprint, d.bip32Path)
	]);
};

const byKey =
	<T>(key: (t: T) => Buffer) =>
	(a: T, b: T): number =>
		Buffer.compare(key(a), key(b));

// btcd writes the standard derivation fields sorted by key. Go sorts the
// caller's slice in place; this sorts a copy.
const bip32Fields = (type: number, ds: readonly Bip32Derivation[]): Kv[] =>
	[...ds]
		.sort(byKey((d) => d.pubKey))
		.map((d) =>
			kv(
				type,
				serializeBip32Derivation(d.masterKeyFingerprint, d.bip32Path),
				d.pubKey
			)
		);

const trBip32Fields = (
	type: number,
	ds: readonly TaprootBip32Derivation[]
): Kv[] =>
	[...ds]
		.sort(byKey((d) => d.xOnlyPubKey))
		.map((d) => kv(type, serializeTaprootBip32Derivation(d), d.xOnlyPubKey));

// The custom anchor derivations keep the caller's order, as Go's encoders do.
const customBip32Fields = (
	type: number,
	ds: readonly Bip32Derivation[]
): Kv[] =>
	ds.map((d) =>
		kv(
			type,
			serializeBip32Derivation(d.masterKeyFingerprint, d.bip32Path),
			d.pubKey
		)
	);

const customTrBip32Fields = (
	type: number,
	ds: readonly TaprootBip32Derivation[]
): Kv[] =>
	ds.map((d) => kv(type, serializeTaprootBip32Derivation(d), d.xOnlyPubKey));

const p2trScript = (pubKey: Buffer): Buffer => {
	if (pubKey.length !== 33) {
		throw new TapError(
			TappsbtErrorCode.InvalidOutputScript,
			'output script key is required'
		);
	}
	return Buffer.concat([Buffer.from([0x51, 0x20]), pubKey.subarray(1)]);
};

// The unsigned tx Go's EncodeAsPsbt builds: version 2, an empty input per
// virtual input and a P2TR output per virtual output, serialized without
// witness.
const unsignedTx = (p: VPacket): Buffer => {
	const parts: Buffer[] = [u32le(2), compactSize(p.inputs.length)];
	for (let i = 0; i < p.inputs.length; i++) {
		parts.push(Buffer.alloc(36), compactSize(0), Buffer.alloc(4));
	}
	parts.push(compactSize(p.outputs.length));
	for (const o of p.outputs) {
		if (o.amount < 0n || o.amount > INT64_MAX) {
			throw new TapError(
				TappsbtErrorCode.AmountTooLarge,
				'output amount exceeds maximum value'
			);
		}
		const value = Buffer.alloc(8);
		value.writeBigInt64LE(o.amount, 0);
		parts.push(value, varBytes(p2trScript(o.scriptKey.pubKey)));
	}
	parts.push(Buffer.alloc(4));
	return Buffer.concat(parts);
};

// The carried fields of one type. btcd sorts its keyed input fields by
// their key data.
const carried = (i: VInput, type: number): Kv[] =>
	(i.psbtFields ?? [])
		.filter((f) => f.type === type)
		.sort(byKey((f) => f.keyData))
		.map((f) => kv(f.type, f.value, f.keyData));

// btcd's PInput.serialize order. A finalized input writes none of the fields
// that only matter for signing.
const inputFields = (i: VInput): Kv[] => {
	const T = PsbtKeyTypeInput;
	const S = PsbtInputType;
	const a = i.anchor;
	const fields: Kv[] = [
		...carried(i, S.NonWitnessUtxo),
		...carried(i, S.WitnessUtxo)
	];
	const final = [
		...carried(i, S.FinalScriptSig),
		...carried(i, S.FinalScriptWitness)
	];
	if (final.length === 0) {
		fields.push(...carried(i, S.PartialSig));
		if (i.sighashType !== 0) {
			fields.push(kv(S.SighashType, u32le(i.sighashType)));
		}
		fields.push(
			...carried(i, S.RedeemScript),
			...carried(i, S.WitnessScript),
			...bip32Fields(S.Bip32Derivation, i.bip32Derivation),
			...carried(i, S.TaprootKeySpendSig),
			...carried(i, S.TaprootScriptSpendSig),
			...carried(i, S.TaprootLeafScript),
			...trBip32Fields(S.TaprootBip32Derivation, i.taprootBip32Derivation)
		);
		if (i.taprootInternalKey.length > 0) {
			fields.push(kv(S.TaprootInternalKey, i.taprootInternalKey));
		}
		if (i.taprootMerkleRoot.length > 0) {
			fields.push(kv(S.TaprootMerkleRoot, i.taprootMerkleRoot));
		}
	}
	fields.push(...final);

	fields.push(
		kv(T.TapPrevId, encodePrevId(i.prevId)),
		kv(T.TapAnchorValue, u64(a.value)),
		kv(T.TapAnchorPkScript, a.pkScript),
		kv(T.TapAnchorSigHashType, u64(BigInt(a.sigHashType)))
	);
	if (a.internalKey) fields.push(kv(T.TapAnchorInternalKey, a.internalKey));
	fields.push(kv(T.TapAnchorMerkleRoot, a.merkleRoot));
	fields.push(
		...customBip32Fields(T.TapAnchorOutputBip32Derivation, a.bip32Derivation)
	);
	fields.push(
		...customTrBip32Fields(
			T.TapAnchorOutputTaprootBip32Derivation,
			a.trBip32Derivation
		)
	);
	fields.push(kv(T.TapAnchorTapscriptSibling, a.tapscriptSibling));
	if (i.asset) fields.push(kv(T.TapAsset, encodeAsset(i.asset)));
	if (i.proof) fields.push(kv(T.TapAssetProof, encodeProof(i.proof)));
	return fields;
};

const outputFields = (o: VOutput, coinType: number): Kv[] => {
	const T = PsbtKeyTypeOutput;
	const fields: Kv[] = [];

	// Go's serializeTweakedScriptKey: the script key derivation goes into the
	// standard fields, with a non-empty tweak as the single leaf hash.
	const tweaked = o.scriptKey.tweakedScriptKey;
	if (tweaked) {
		const [d, trD] = bip32DerivationFromKeyDesc(tweaked.rawKey, coinType);
		if (tweaked.tweak.length > 0) trD.leafHashes = [tweaked.tweak];
		fields.push(...bip32Fields(PsbtOutputType.Bip32Derivation, [d]));
		fields.push(kv(PsbtOutputType.TaprootInternalKey, trD.xOnlyPubKey));
		fields.push(...trBip32Fields(PsbtOutputType.TaprootBip32Derivation, [trD]));
	}

	fields.push(
		kv(T.TapType, u8(o.type)),
		kv(T.TapIsInteractive, u8(o.interactive ? 1 : 0)),
		kv(T.TapAnchorOutputIndex, u64(BigInt(o.anchorOutputIndex)))
	);
	if (o.anchorOutputInternalKey) {
		fields.push(kv(T.TapAnchorOutputInternalKey, o.anchorOutputInternalKey));
	}
	fields.push(
		...customBip32Fields(
			T.TapAnchorOutputBip32Derivation,
			o.anchorOutputBip32Derivation
		)
	);
	fields.push(
		...customTrBip32Fields(
			T.TapAnchorOutputTaprootBip32Derivation,
			o.anchorOutputTaprootBip32Derivation
		)
	);
	if (o.asset) fields.push(kv(T.TapAsset, encodeAsset(o.asset)));
	if (o.splitAsset) fields.push(kv(T.TapSplitAsset, encodeAsset(o.splitAsset)));
	if (o.anchorOutputTapscriptSibling) {
		fields.push(
			kv(
				T.TapAnchorTapscriptSibling,
				encodeTapscriptPreimage(o.anchorOutputTapscriptSibling)
			)
		);
	}
	fields.push(kv(T.TapAssetVersion, u8(o.assetVersion)));
	if (o.proofDeliveryAddress !== undefined) {
		fields.push(
			kv(T.TapProofDeliveryAddress, Buffer.from(o.proofDeliveryAddress, 'utf8'))
		);
	}
	if (o.proofSuffix) {
		fields.push(kv(T.TapAssetProofSuffix, encodeProof(o.proofSuffix)));
	}
	fields.push(
		kv(T.TapAssetLockTime, u64(o.lockTime)),
		kv(T.TapAssetRelativeLockTime, u64(o.relativeLockTime))
	);
	if (o.altLeaves.length > 0) {
		fields.push(kv(T.TapAltLeaves, encodeAltLeaves(o.altLeaves)));
	}
	if (o.address) fields.push(kv(T.TapAddress, encodeAddressRecords(o.address)));
	return fields;
};

/**
 * Serializes a virtual packet to BIP 174 bytes in the exact field order Go's
 * btcd psbt serializer writes.
 */
export const encodePacket = (p: VPacket): Buffer => {
	const coinType = hdCoinType(p.chainParamsHrp);
	const out: Buffer[] = [PSBT_MAGIC];
	writeMap(out, [
		kv(0x00, unsignedTx(p)),
		kv(PsbtKeyTypeGlobal.TapIsVirtualTx, Buffer.from([0x01])),
		kv(
			PsbtKeyTypeGlobal.TapChainParamsHrp,
			Buffer.from(p.chainParamsHrp, 'utf8')
		),
		kv(PsbtKeyTypeGlobal.TapPsbtVersion, u8(p.version))
	]);
	for (const i of p.inputs) writeMap(out, inputFields(i));
	for (const o of p.outputs) writeMap(out, outputFields(o, coinType));
	return Buffer.concat(out);
};

/** Go's VPacket.B64Encode. */
export const b64Encode = (p: VPacket): string =>
	encodePacket(p).toString('base64');
