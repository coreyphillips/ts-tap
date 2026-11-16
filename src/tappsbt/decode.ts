import { checkProofCourierAddr, decodeAddressRecords } from '../address';
import { decodeAltLeaves } from '../asset/alt-leaf';
import { decodeAsset, decodePrevId } from '../asset/codec';
import { zeroPrevId } from '../asset/predicates';
import { decodeTapscriptPreimage } from '../commitment/tapscript';
import {
	ecc,
	parseCompressedPubKey,
	parseXOnlyPubKey,
	SECP256K1_N
} from '../crypto/keys';
import { TapError } from '../errors';
import { decodeProof } from '../proof/proof';
import { PSBT_MAGIC, PsbtInputType, PsbtOutputType } from './encode';
import { TappsbtErrorCode } from './errors';
import {
	checkChainParamsHrp,
	keyDescFromBip32Derivation,
	PsbtKeyTypeGlobal,
	PsbtKeyTypeInput,
	PsbtKeyTypeOutput,
	VPacketVersion,
	type Bip32Derivation,
	type PsbtInputField,
	type TaprootBip32Derivation,
	type TweakedScriptKey,
	type VInput,
	type VOutput,
	type VPacket
} from './interface';
import { emptyAnchor } from './interface';

// btcd's psbt.MaxPsbtKeyLength and MaxPsbtValueLength.
const MAX_KEY_LENGTH = 10_000;
const MAX_VALUE_LENGTH = 4_000_000;

const invalid = (msg: string): TapError =>
	new TapError(TappsbtErrorCode.InvalidFormat, msg);

class Reader {
	private off = 0;
	constructor(private readonly b: Buffer) {}

	get done(): boolean {
		return this.off === this.b.length;
	}

	get offset(): number {
		return this.off;
	}

	bytes(n: number): Buffer {
		if (n > this.b.length - this.off) throw invalid('unexpected end of data');
		const out = this.b.subarray(this.off, this.off + n);
		this.off += n;
		return Buffer.from(out);
	}

	rest(): Buffer {
		return this.bytes(this.b.length - this.off);
	}

	u32le(): number {
		return this.bytes(4).readUInt32LE(0);
	}

	// btcd's wire.ReadVarInt, which rejects a size that fits a shorter form.
	compactSize(): number {
		const first = this.bytes(1)[0];
		if (first < 0xfd) return first;
		let v: number;
		let min: number;
		if (first === 0xfd) {
			v = this.bytes(2).readUInt16LE(0);
			min = 0xfd;
		} else if (first === 0xfe) {
			v = this.bytes(4).readUInt32LE(0);
			min = 0x10000;
		} else {
			const big = this.bytes(8).readBigUInt64LE(0);
			if (big > BigInt(Number.MAX_SAFE_INTEGER))
				throw invalid('size too large');
			v = Number(big);
			min = 0x100000000;
		}
		if (v < min) throw invalid('non-canonical compact size');
		return v;
	}
}

interface Pair {
	type: number;
	/** Key bytes after the type byte; undefined when the key is one byte. */
	keyData?: Buffer;
	key: Buffer;
	value: Buffer;
}

// One key-value map, up to its separator. Like btcd, an exact repeat of a key
// and value among the unknowns is a duplicate.
const readMap = (r: Reader): Pair[] => {
	const pairs: Pair[] = [];
	for (;;) {
		const keyLen = r.compactSize();
		if (keyLen === 0) return pairs;
		if (keyLen > MAX_KEY_LENGTH) throw invalid('key too long');
		const key = r.bytes(keyLen);
		const valueLen = r.compactSize();
		if (valueLen > MAX_VALUE_LENGTH) throw invalid('value too long');
		const value = r.bytes(valueLen);
		pairs.push({
			type: key[0],
			keyData: key.length > 1 ? key.subarray(1) : undefined,
			key,
			value
		});
	}
};

const checkNoDuplicates = (pairs: readonly Pair[]): void => {
	const seen = new Set<string>();
	for (const p of pairs) {
		const id = p.key.toString('hex');
		if (seen.has(id)) {
			throw new TapError(TappsbtErrorCode.DuplicateKey, id);
		}
		seen.add(id);
	}
};

const badKeyData = (what: string): TapError =>
	new TapError(TappsbtErrorCode.InvalidKeyData, what);

const requireNoKeyData = (p: Pair, what: string): void => {
	if (p.keyData) throw badKeyData(`${what}: unexpected key data`);
};

/** psbt.ReadBip32Derivation. */
const readBip32Derivation = (
	v: Buffer
): { fingerprint: number; path: number[] } => {
	if (v.length < 4 || v.length % 4 !== 0) {
		throw new TapError(
			TappsbtErrorCode.InvalidDerivation,
			'invalid bip32 derivation length'
		);
	}
	const path: number[] = [];
	for (let o = 4; o < v.length; o += 4) path.push(v.readUInt32LE(o));
	return { fingerprint: v.readUInt32LE(0), path };
};

/** psbt.ReadTaprootBip32Derivation. */
const readTaprootBip32Derivation = (
	xOnlyPubKey: Buffer,
	v: Buffer
): TaprootBip32Derivation => {
	const r = new Reader(v);
	const n = r.compactSize();
	if (v.length < 5 || v.length < n * 32 + 4) {
		throw new TapError(
			TappsbtErrorCode.InvalidDerivation,
			'invalid taproot bip32 derivation length'
		);
	}
	const leafHashes: Buffer[] = [];
	for (let i = 0; i < n; i++) leafHashes.push(r.bytes(32));
	const { fingerprint, path } = readBip32Derivation(r.rest());
	return {
		xOnlyPubKey,
		leafHashes,
		masterKeyFingerprint: fingerprint,
		bip32Path: path
	};
};

const bip32FromPair = (p: Pair, what: string): Bip32Derivation => {
	if (!p.keyData || p.keyData.length !== 33) {
		throw badKeyData(`${what}: invalid key length`);
	}
	parseCompressedPubKey(p.keyData, what);
	const { fingerprint, path } = readBip32Derivation(p.value);
	return {
		pubKey: Buffer.from(p.keyData),
		masterKeyFingerprint: fingerprint,
		bip32Path: path
	};
};

const trBip32FromPair = (p: Pair, what: string): TaprootBip32Derivation => {
	if (!p.keyData || p.keyData.length !== 32) {
		throw badKeyData(`${what}: invalid key length`);
	}
	parseXOnlyPubKey(p.keyData, what);
	return readTaprootBip32Derivation(Buffer.from(p.keyData), p.value);
};

// Go looks custom fields up by key prefix and takes the first match, so of
// several anchor derivations only the first is read back.
const findCustom = (
	unknowns: readonly Pair[],
	type: number
): Pair | undefined => unknowns.find((p) => p.type === type);

const customValue = (
	unknowns: readonly Pair[],
	type: number
): Pair | undefined => {
	const p = findCustom(unknowns, type);
	return p && p.value.length > 0 ? p : undefined;
};

const fieldError = (what: string, msg: string): TapError =>
	new TapError(TappsbtErrorCode.InvalidField, `${what}: ${msg}`);

const readU64 = (v: Buffer, what: string): bigint => {
	if (v.length !== 8) throw fieldError(what, 'expected 8 bytes');
	return v.readBigUInt64BE(0);
};

const readU32From64 = (v: Buffer, what: string): number => {
	const n = readU64(v, what);
	if (n > 0xffffffffn) throw fieldError(what, 'value out of range');
	return Number(n);
};

const readU8 = (v: Buffer, what: string): number => {
	if (v.length !== 1) throw fieldError(what, 'expected 1 byte');
	return v[0];
};

const readPubKey = (v: Buffer, what: string): Buffer =>
	parseCompressedPubKey(v, what);

const UNSUPPORTED_OUTPUT_TYPES = new Set([0x00, 0x01, 0x06]);

const SECP256K1_P = BigInt(
	'0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f'
);

// schnorr.ParseSignature, with btcd's optional sighash byte.
const checkSchnorrSig = (v: Buffer, what: string): void => {
	if (v.length !== 64 && v.length !== 65) {
		throw badKeyData(`${what}: invalid signature length`);
	}
	const r = BigInt(`0x${v.subarray(0, 32).toString('hex')}`);
	const s = BigInt(`0x${v.subarray(32, 64).toString('hex')}`);
	if (r >= SECP256K1_P || s >= SECP256K1_N) {
		throw badKeyData(`${what}: invalid signature`);
	}
};

// txscript.ParseControlBlock's size and internal key checks.
const checkControlBlock = (cb: Buffer): void => {
	if (cb.length < 33 || cb.length > 33 + 32 * 128 || (cb.length - 33) % 32) {
		throw badKeyData('taproot leaf script: invalid control block');
	}
	parseXOnlyPubKey(cb.subarray(1, 33), 'control block internal key');
};

const requireKeyData = (p: Pair, what: string, len?: number): Buffer => {
	if (!p.keyData || (len !== undefined && p.keyData.length !== len)) {
		throw badKeyData(`${what}: invalid key length`);
	}
	return p.keyData;
};

/**
 * Checks a standard input field the virtual input only carries, as btcd's
 * PInput.deserialize does, and returns it. Unlike btcd, the transaction in a
 * non-witness UTXO and the DER encoding of a partial signature are not
 * parsed.
 */
const carriedField = (p: Pair): PsbtInputField | undefined => {
	const S = PsbtInputType;
	switch (p.type) {
		case S.NonWitnessUtxo:
		case S.RedeemScript:
		case S.WitnessScript:
		case S.FinalScriptSig:
		case S.FinalScriptWitness:
			requireNoKeyData(p, `input key type ${p.type}`);
			break;
		case S.WitnessUtxo: {
			requireNoKeyData(p, 'witness utxo');
			const r = new Reader(p.value);
			r.bytes(8);
			r.bytes(r.compactSize());
			break;
		}
		case S.PartialSig: {
			const key = requireKeyData(p, 'partial sig');
			if (!ecc.isPoint(key)) throw badKeyData('partial sig: invalid key');
			break;
		}
		case S.TaprootKeySpendSig:
			requireNoKeyData(p, 'taproot key spend sig');
			checkSchnorrSig(p.value, 'taproot key spend sig');
			break;
		case S.TaprootScriptSpendSig: {
			const key = requireKeyData(p, 'taproot script spend sig', 64);
			parseXOnlyPubKey(key.subarray(0, 32), 'taproot script spend sig');
			checkSchnorrSig(p.value, 'taproot script spend sig');
			break;
		}
		case S.TaprootLeafScript:
			checkControlBlock(requireKeyData(p, 'taproot leaf script'));
			if (p.value.length < 1) throw badKeyData('taproot leaf script: empty');
			break;
		default:
			return undefined;
	}
	return {
		type: p.type,
		keyData: Buffer.from(p.keyData ?? Buffer.alloc(0)),
		value: Buffer.from(p.value)
	};
};

const decodeInput = (pairs: Pair[]): VInput => {
	checkNoDuplicates(pairs);
	const vIn: VInput = {
		sighashType: 0,
		bip32Derivation: [],
		taprootBip32Derivation: [],
		taprootInternalKey: Buffer.alloc(0),
		taprootMerkleRoot: Buffer.alloc(0),
		prevId: zeroPrevId(),
		anchor: emptyAnchor()
	};
	const unknowns: Pair[] = [];
	const psbtFields: PsbtInputField[] = [];
	for (const p of pairs) {
		switch (p.type) {
			case PsbtInputType.SighashType:
				requireNoKeyData(p, 'sighash type');
				if (p.value.length !== 4) throw badKeyData('sighash type');
				vIn.sighashType = p.value.readUInt32LE(0);
				break;
			case PsbtInputType.Bip32Derivation:
				vIn.bip32Derivation.push(bip32FromPair(p, 'bip32 derivation'));
				break;
			case PsbtInputType.TaprootBip32Derivation:
				vIn.taprootBip32Derivation.push(
					trBip32FromPair(p, 'taproot bip32 derivation')
				);
				break;
			case PsbtInputType.TaprootInternalKey:
				requireNoKeyData(p, 'taproot internal key');
				vIn.taprootInternalKey = parseXOnlyPubKey(
					p.value,
					'taproot internal key'
				);
				break;
			case PsbtInputType.TaprootMerkleRoot:
				requireNoKeyData(p, 'taproot merkle root');
				vIn.taprootMerkleRoot = Buffer.from(p.value);
				break;
			default: {
				const f = carriedField(p);
				if (f) psbtFields.push(f);
				else unknowns.push(p);
			}
		}
	}
	if (psbtFields.length > 0) vIn.psbtFields = psbtFields;

	const T = PsbtKeyTypeInput;
	const a = vIn.anchor;
	let f = customValue(unknowns, T.TapPrevId);
	if (f) vIn.prevId = decodePrevId(f.value);
	f = customValue(unknowns, T.TapAnchorValue);
	if (f) a.value = readU64(f.value, 'anchor value');
	f = customValue(unknowns, T.TapAnchorPkScript);
	if (f) a.pkScript = Buffer.from(f.value);
	f = customValue(unknowns, T.TapAnchorSigHashType);
	if (f) a.sigHashType = readU32From64(f.value, 'anchor sighash type');
	f = customValue(unknowns, T.TapAnchorInternalKey);
	if (f) a.internalKey = readPubKey(f.value, 'anchor internal key');
	f = customValue(unknowns, T.TapAnchorMerkleRoot);
	if (f) a.merkleRoot = Buffer.from(f.value);
	f = customValue(unknowns, T.TapAnchorOutputBip32Derivation);
	if (f) a.bip32Derivation.push(bip32FromPair(f, 'anchor bip32 derivation'));
	f = customValue(unknowns, T.TapAnchorOutputTaprootBip32Derivation);
	if (f) {
		a.trBip32Derivation.push(
			trBip32FromPair(f, 'anchor taproot bip32 derivation')
		);
	}
	f = customValue(unknowns, T.TapAnchorTapscriptSibling);
	if (f) a.tapscriptSibling = Buffer.from(f.value);
	f = customValue(unknowns, T.TapAsset);
	if (f) vIn.asset = decodeAsset(f.value);
	f = customValue(unknowns, T.TapAssetProof);
	if (f) vIn.proof = decodeProof(f.value);
	// Go's deserializeScriptKey: the input's derivation is the asset's script
	// key derivation, and one off the Taproot Assets path fails here rather
	// than at signing.
	if (
		vIn.asset &&
		vIn.taprootInternalKey.length > 0 &&
		vIn.bip32Derivation.length > 0
	) {
		vIn.asset.tweakedScriptKey = {
			rawKey: keyDescFromBip32Derivation(vIn.bip32Derivation[0]),
			tweak: Buffer.from(vIn.taprootMerkleRoot)
		};
	}
	return vIn;
};

interface TxOutLite {
	value: bigint;
	pkScript: Buffer;
}

const decodeOutput = (
	pairs: Pair[],
	txOut: TxOutLite,
	hrp: string
): VOutput => {
	checkNoDuplicates(pairs);
	if (txOut.pkScript.length !== 34) {
		throw new TapError(
			TappsbtErrorCode.InvalidOutputScript,
			`expected 34 bytes for taproot pkScript, got ${txOut.pkScript.length}`
		);
	}
	const xOnly = parseXOnlyPubKey(txOut.pkScript.subarray(2), 'script key');

	const bip32: Bip32Derivation[] = [];
	const trBip32: TaprootBip32Derivation[] = [];
	let internalKey: Buffer | undefined;
	const unknowns: Pair[] = [];
	for (const p of pairs) {
		switch (p.type) {
			case PsbtOutputType.Bip32Derivation:
				bip32.push(bip32FromPair(p, 'bip32 derivation'));
				break;
			case PsbtOutputType.TaprootInternalKey:
				requireNoKeyData(p, 'taproot internal key');
				internalKey = parseXOnlyPubKey(p.value, 'taproot internal key');
				break;
			case PsbtOutputType.TaprootBip32Derivation:
				trBip32.push(trBip32FromPair(p, 'taproot bip32 derivation'));
				break;
			default:
				if (UNSUPPORTED_OUTPUT_TYPES.has(p.type)) {
					throw new TapError(
						TappsbtErrorCode.UnsupportedField,
						`output key type ${p.type}`
					);
				}
				unknowns.push(p);
		}
	}

	const vOut: VOutput = {
		amount: txOut.value,
		assetVersion: 0,
		type: 0,
		interactive: false,
		anchorOutputIndex: 0,
		anchorOutputBip32Derivation: [],
		anchorOutputTaprootBip32Derivation: [],
		scriptKey: { pubKey: Buffer.concat([Buffer.from([0x02]), xOnly]) },
		relativeLockTime: 0n,
		lockTime: 0n,
		altLeaves: []
	};

	// Go's deserializeTweakedScriptKey.
	if (internalKey && bip32.length > 0) {
		const tweaked: TweakedScriptKey = {
			rawKey: keyDescFromBip32Derivation(bip32[0]),
			tweak: Buffer.from(trBip32[0]?.leafHashes[0] ?? Buffer.alloc(0))
		};
		vOut.scriptKey.tweakedScriptKey = tweaked;
	}

	const T = PsbtKeyTypeOutput;
	let f = customValue(unknowns, T.TapType);
	if (f) vOut.type = readU8(f.value, 'output type');
	f = customValue(unknowns, T.TapIsInteractive);
	if (f) vOut.interactive = f.value.length === 1 && f.value[0] === 0x01;
	f = customValue(unknowns, T.TapAnchorOutputIndex);
	if (f) vOut.anchorOutputIndex = readU32From64(f.value, 'anchor output index');
	f = customValue(unknowns, T.TapAnchorOutputInternalKey);
	if (f) {
		vOut.anchorOutputInternalKey = readPubKey(
			f.value,
			'anchor output internal key'
		);
	}
	f = customValue(unknowns, T.TapAnchorOutputBip32Derivation);
	if (f) {
		vOut.anchorOutputBip32Derivation.push(
			bip32FromPair(f, 'anchor bip32 derivation')
		);
	}
	f = customValue(unknowns, T.TapAnchorOutputTaprootBip32Derivation);
	if (f) {
		vOut.anchorOutputTaprootBip32Derivation.push(
			trBip32FromPair(f, 'anchor taproot bip32 derivation')
		);
	}
	f = customValue(unknowns, T.TapAsset);
	if (f) vOut.asset = decodeAsset(f.value);
	// The asset TLV holds only the key. prepareOutputAssets put the output's
	// derivation on the asset, so restore it the same way.
	if (
		vOut.asset?.scriptKey.subarray(1).equals(xOnly) &&
		vOut.scriptKey.tweakedScriptKey
	)
		vOut.asset.tweakedScriptKey = vOut.scriptKey.tweakedScriptKey;
	f = customValue(unknowns, T.TapSplitAsset);
	if (f) vOut.splitAsset = decodeAsset(f.value);
	f = customValue(unknowns, T.TapAnchorTapscriptSibling);
	if (f) vOut.anchorOutputTapscriptSibling = decodeTapscriptPreimage(f.value);
	f = customValue(unknowns, T.TapAssetVersion);
	if (f) vOut.assetVersion = readU8(f.value, 'asset version');
	f = customValue(unknowns, T.TapProofDeliveryAddress);
	if (f) {
		vOut.proofDeliveryAddress = checkProofCourierAddr(f.value.toString('utf8'));
	}
	f = customValue(unknowns, T.TapAssetProofSuffix);
	if (f) vOut.proofSuffix = decodeProof(f.value);
	f = customValue(unknowns, T.TapAssetLockTime);
	if (f) vOut.lockTime = readU64(f.value, 'lock time');
	f = customValue(unknowns, T.TapAssetRelativeLockTime);
	if (f) vOut.relativeLockTime = readU64(f.value, 'relative lock time');
	f = customValue(unknowns, T.TapAltLeaves);
	if (f) vOut.altLeaves = decodeAltLeaves(f.value);
	f = customValue(unknowns, T.TapAddress);
	if (f) vOut.address = decodeAddressRecords(f.value, hrp);
	return vOut;
};

// The unsigned tx, as btcd's MsgTx.DeserializeNoWitness reads it. A PSBT's
// unsigned tx must have empty scriptSigs, which psbt's validateUnsignedTX
// checks.
const readUnsignedTx = (
	b: Buffer
): { numInputs: number; txOut: TxOutLite[] } => {
	const r = new Reader(b);
	r.u32le();
	const numInputs = r.compactSize();
	for (let i = 0; i < numInputs; i++) {
		r.bytes(36);
		if (r.compactSize() !== 0) throw invalid('unsigned tx has a scriptSig');
		r.u32le();
	}
	const numOutputs = r.compactSize();
	const txOut: TxOutLite[] = [];
	for (let i = 0; i < numOutputs; i++) {
		const value = r.bytes(8).readBigInt64LE(0);
		const pkScript = r.bytes(r.compactSize());
		txOut.push({ value: BigInt.asUintN(64, value), pkScript });
	}
	r.u32le();
	if (!r.done) throw invalid('trailing bytes in unsigned tx');
	return { numInputs, txOut };
};

/**
 * Decodes the virtual packet at the start of `b` and reports how many bytes
 * it took. A contract resolution record concatenates packets with no length
 * prefix, so its reader needs the boundary.
 */
export const decodePacketPrefix = (
	b: Buffer
): { packet: VPacket; bytesRead: number } => {
	if (b.length < PSBT_MAGIC.length || !b.subarray(0, 5).equals(PSBT_MAGIC)) {
		throw invalid('missing PSBT magic');
	}
	const r = new Reader(b.subarray(5));
	const global = readMap(r);
	if (global.length === 0 || global[0].type !== 0x00 || global[0].keyData) {
		throw invalid('first global field is not the unsigned tx');
	}
	checkNoDuplicates(global);
	const { numInputs, txOut } = readUnsignedTx(global[0].value);
	const unknowns = global.slice(1);

	const isVirtual = findCustom(unknowns, PsbtKeyTypeGlobal.TapIsVirtualTx);
	if (
		!isVirtual ||
		!(isVirtual.value.length === 1 && isVirtual.value[0] === 1)
	) {
		throw new TapError(TappsbtErrorCode.NotVirtualTx);
	}
	const hrpField = findCustom(unknowns, PsbtKeyTypeGlobal.TapChainParamsHrp);
	if (!hrpField) throw new TapError(TappsbtErrorCode.MissingHrp);
	const chainParamsHrp = checkChainParamsHrp(hrpField.value.toString('utf8'));
	const versionField = findCustom(unknowns, PsbtKeyTypeGlobal.TapPsbtVersion);
	if (!versionField || versionField.value.length === 0) {
		throw new TapError(TappsbtErrorCode.MissingVersion);
	}
	const version = versionField.value[0];
	if (version !== VPacketVersion.V0 && version !== VPacketVersion.V1) {
		throw new TapError(TappsbtErrorCode.InvalidVersion, `${version}`);
	}

	const inputs: VInput[] = [];
	for (let i = 0; i < numInputs; i++) inputs.push(decodeInput(readMap(r)));
	const outputs: VOutput[] = [];
	for (const out of txOut) {
		outputs.push(decodeOutput(readMap(r), out, chainParamsHrp));
	}
	return {
		packet: { inputs, outputs, chainParamsHrp, version },
		bytesRead: PSBT_MAGIC.length + r.offset
	};
};

/**
 * Decodes a virtual packet from BIP 174 bytes, as Go's tappsbt.Decode. Unlike
 * Go, bytes after the last output map are rejected.
 */
export const decodePacket = (b: Buffer): VPacket => {
	const result = decodePacketPrefix(b);
	if (result.bytesRead !== b.length)
		throw invalid('trailing bytes after the last output');
	return result.packet;
};

const BASE64 =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Go's NewFromRawBytes with b64 set: strict standard base64. */
export const b64Decode = (s: string): VPacket => {
	if (!BASE64.test(s)) {
		throw new TapError(TappsbtErrorCode.InvalidFormat, 'invalid base64');
	}
	return decodePacket(Buffer.from(s, 'base64'));
};
