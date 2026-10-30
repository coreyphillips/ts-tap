import {
	ByteReader,
	ByteWriter,
	expectLength,
	readU8Exact,
	readU32Exact,
	readU64Exact,
	u8,
	U64_MAX,
	type TlvRecord
} from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import { encodeProof, decodeProof } from '../proof';
import { decodePacketPrefix, encodePacket, type VPacket } from '../tappsbt';
import { ChannelMessageErrorCode } from './errors';
import {
	MAX_CHANNEL_OUTPUTS,
	MAX_CHANNEL_HTLCS,
	MAX_CHANNEL_RECORD_SIZE,
	MAX_CHANNEL_PROOF_SIZE,
	MAX_CHANNEL_VPACKETS,
	ChannelRecordType
} from './interface';
import type {
	AssetOutput,
	OpenChannel,
	TapLeaf,
	HtlcAuxLeaf,
	AuxLeaves,
	Commitment,
	AssetSig,
	CommitSig,
	AuxShutdownMsg,
	TapscriptSigDesc,
	ContractResolution
} from './interface';
import {
	fail,
	bound,
	field,
	uint64,
	uint32,
	boolean,
	readBoolean,
	encodeRecords,
	decodeRecords,
	required,
	optional,
	readCount,
	encodeList,
	decodeList,
	encodeMap,
	decodeMap,
	wrapRecord,
	unwrapRecord
} from './codec-helpers';

const OUTPUT_MAX_SIZE = 40 + MAX_CHANNEL_PROOF_SIZE;
const id = (bytes: Buffer): Buffer => expectLength(bytes, 32, 'asset ID');
const leafLimit = (bytes: Buffer): Buffer =>
	bound(bytes, MAX_CHANNEL_RECORD_SIZE, 'tapleaf script');
const recordLimit = (bytes: Buffer): Buffer =>
	bound(bytes, MAX_CHANNEL_RECORD_SIZE, 'channel record');
const optionalField = <T>(
	rows: TlvRecord[],
	type: number | bigint,
	value: T | undefined,
	encode: (value: T) => Buffer
): void => {
	if (value !== undefined) rows.push(field(type, encode(value)));
};

/** Standalone TapLeafRecord bytes include its outer type-0 TLV. */
export const encodeTapLeafRecord = (leaf: TapLeaf): Buffer =>
	wrapRecord(encodeTapLeaf(leaf));
export const decodeTapLeafRecord = (bytes: Buffer): TapLeaf =>
	decodeTapLeaf(unwrapRecord(bytes));
/** TapLeafRecord value. The pinned protocol writes the script length twice. */
export const encodeTapLeaf = (leaf: TapLeaf): Buffer =>
	new ByteWriter()
		.writeU8(leaf.leafVersion)
		.writeBigSize(leafLimit(leaf.script).length)
		.writeVarBytes(leaf.script)
		.toBuffer();
export const decodeTapLeaf = (bytes: Buffer): TapLeaf => {
	const reader = new ByteReader(bytes);
	const leafVersion = reader.readU8();
	const scriptLength = readCount(
		reader,
		MAX_CHANNEL_RECORD_SIZE,
		'tapleaf script bytes'
	);
	const script = reader.readVarBytes(MAX_CHANNEL_RECORD_SIZE);
	if (script.length !== scriptLength)
		fail(ChannelMessageErrorCode.InvalidRecord, 'tapleaf lengths disagree');
	reader.end();
	return { leafVersion, script };
};

export const encodeAssetOutput = (output: AssetOutput): Buffer =>
	encodeRecords(
		output,
		[
			field(0, id(output.assetId)),
			field(1, uint64(output.amount)),
			field(
				2,
				bound(encodeProof(output.proof), MAX_CHANNEL_PROOF_SIZE, 'proof')
			)
		],
		[0, 1, 2]
	);
export const decodeAssetOutput = (bytes: Buffer): AssetOutput => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2]);
	return {
		assetId: id(required(fields, 0)),
		amount: readU64Exact(required(fields, 1), 'asset amount'),
		proof: decodeProof(
			bound(required(fields, 2), MAX_CHANNEL_PROOF_SIZE, 'proof')
		),
		unknownRecords
	};
};
export const outputSum = (outputs: readonly AssetOutput[]): bigint => {
	let sum = 0n;
	for (const output of outputs) {
		uint64(output.amount);
		sum += output.amount;
		if (sum > U64_MAX)
			fail(
				ChannelMessageErrorCode.InvalidAmount,
				'channel output sum overflows uint64'
			);
	}
	return sum;
};
/** AssetOutputListRecord value, without its outer type-0 TLV. */
export const encodeAssetOutputList = (
	outputs: readonly AssetOutput[]
): Buffer => {
	outputSum(outputs);
	return encodeList(
		outputs,
		MAX_CHANNEL_OUTPUTS,
		encodeAssetOutput,
		OUTPUT_MAX_SIZE
	);
};
export const decodeAssetOutputList = (bytes: Buffer): AssetOutput[] => {
	const outputs = decodeList(
		bytes,
		MAX_CHANNEL_OUTPUTS,
		decodeAssetOutput,
		OUTPUT_MAX_SIZE
	);
	outputSum(outputs);
	return outputs;
};
export const encodeAssetOutputListRecord = (
	outputs: readonly AssetOutput[]
): Buffer => wrapRecord(encodeAssetOutputList(outputs));
export const decodeAssetOutputListRecord = (bytes: Buffer): AssetOutput[] =>
	decodeAssetOutputList(unwrapRecord(bytes));

export const encodeOpenChannel = (channel: OpenChannel): Buffer => {
	const rows = [
		field(0, encodeAssetOutputList(channel.fundedAssets)),
		field(1, u8(channel.decimalDisplay))
	];
	optionalField(rows, 2, channel.groupKey, parseCompressedPubKey);
	return encodeRecords(channel, rows, [0, 1, 2]);
};
export const decodeOpenChannel = (bytes: Buffer): OpenChannel => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2]);
	return {
		fundedAssets: decodeAssetOutputList(required(fields, 0)),
		decimalDisplay: readU8Exact(required(fields, 1), 'decimal display'),
		groupKey: optional(fields, 2, parseCompressedPubKey),
		unknownRecords
	};
};
export const channelHasAssetIds = (
	channel: OpenChannel,
	ids: readonly Buffer[]
): boolean => {
	for (const assetId of ids) id(assetId);
	if (
		ids.length === 1 &&
		channel.groupKey &&
		parseCompressedPubKey(channel.groupKey).subarray(1).equals(ids[0])
	)
		return true;
	const available = new Set(
		channel.fundedAssets.map((output) => output.assetId.toString('hex'))
	);
	return ids.every((assetId) => available.has(assetId.toString('hex')));
};

export const encodeHtlcAuxLeaf = (leaves: HtlcAuxLeaf): Buffer => {
	const rows: TlvRecord[] = [];
	optionalField(rows, 0, leaves.auxLeaf, encodeTapLeaf);
	optionalField(rows, 1, leaves.secondLevelLeaf, encodeTapLeaf);
	return encodeRecords(leaves, rows, [0, 1]);
};
export const decodeHtlcAuxLeaf = (bytes: Buffer): HtlcAuxLeaf => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1]);
	return {
		auxLeaf: optional(fields, 0, decodeTapLeaf),
		secondLevelLeaf: optional(fields, 1, decodeTapLeaf),
		unknownRecords
	};
};
export const encodeHtlcAuxLeafMap = (
	leaves: ReadonlyMap<bigint, HtlcAuxLeaf>
): Buffer =>
	encodeMap(
		leaves,
		MAX_CHANNEL_HTLCS,
		encodeHtlcAuxLeaf,
		MAX_CHANNEL_RECORD_SIZE
	);
export const decodeHtlcAuxLeafMap = (bytes: Buffer): Map<bigint, HtlcAuxLeaf> =>
	decodeMap(
		bytes,
		MAX_CHANNEL_HTLCS,
		decodeHtlcAuxLeaf,
		MAX_CHANNEL_RECORD_SIZE
	);
export const encodeHtlcAuxLeafMapRecord = (
	leaves: ReadonlyMap<bigint, HtlcAuxLeaf>
): Buffer => wrapRecord(encodeHtlcAuxLeafMap(leaves));
export const decodeHtlcAuxLeafMapRecord = (
	bytes: Buffer
): Map<bigint, HtlcAuxLeaf> => decodeHtlcAuxLeafMap(unwrapRecord(bytes));
export const encodeAuxLeaves = (leaves: AuxLeaves): Buffer => {
	const rows = [
		field(2, encodeHtlcAuxLeafMap(leaves.outgoingHtlcLeaves)),
		field(3, encodeHtlcAuxLeafMap(leaves.incomingHtlcLeaves))
	];
	optionalField(rows, 0, leaves.localAuxLeaf, encodeTapLeaf);
	optionalField(rows, 1, leaves.remoteAuxLeaf, encodeTapLeaf);
	return encodeRecords(leaves, rows, [0, 1, 2, 3]);
};
export const decodeAuxLeaves = (bytes: Buffer): AuxLeaves => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2, 3]);
	return {
		localAuxLeaf: optional(fields, 0, decodeTapLeaf),
		remoteAuxLeaf: optional(fields, 1, decodeTapLeaf),
		outgoingHtlcLeaves: decodeHtlcAuxLeafMap(required(fields, 2)),
		incomingHtlcLeaves: decodeHtlcAuxLeafMap(required(fields, 3)),
		unknownRecords
	};
};
/** AuxLeaves.Record adds an inline byte length around the nested TLV stream. */
export const encodeAuxLeavesValue = (leaves: AuxLeaves): Buffer =>
	new ByteWriter()
		.writeVarBytes(recordLimit(encodeAuxLeaves(leaves)))
		.toBuffer();
export const decodeAuxLeavesValue = (bytes: Buffer): AuxLeaves => {
	const reader = new ByteReader(bytes);
	const result = decodeAuxLeaves(reader.readVarBytes(MAX_CHANNEL_RECORD_SIZE));
	reader.end();
	return result;
};
export const encodeHtlcAssetOutputs = (
	outputs: ReadonlyMap<bigint, AssetOutput[]>
): Buffer =>
	encodeMap(
		outputs,
		MAX_CHANNEL_HTLCS,
		encodeAssetOutputListRecord,
		OUTPUT_MAX_SIZE
	);
export const decodeHtlcAssetOutputs = (
	bytes: Buffer
): Map<bigint, AssetOutput[]> =>
	decodeMap(
		bytes,
		MAX_CHANNEL_HTLCS,
		decodeAssetOutputListRecord,
		OUTPUT_MAX_SIZE
	);
export const encodeHtlcAssetOutputRecord = (
	outputs: ReadonlyMap<bigint, AssetOutput[]>
): Buffer => wrapRecord(encodeHtlcAssetOutputs(outputs));
export const decodeHtlcAssetOutputRecord = (
	bytes: Buffer
): Map<bigint, AssetOutput[]> => decodeHtlcAssetOutputs(unwrapRecord(bytes));
export const encodeCommitment = (commitment: Commitment): Buffer => {
	const rows = [
		field(0, encodeAssetOutputList(commitment.localAssets)),
		field(1, encodeAssetOutputList(commitment.remoteAssets)),
		field(2, encodeHtlcAssetOutputs(commitment.outgoingHtlcAssets)),
		field(3, encodeHtlcAssetOutputs(commitment.incomingHtlcAssets)),
		field(4, encodeAuxLeavesValue(commitment.auxLeaves))
	];
	optionalField(rows, 5, commitment.stxo, boolean);
	optionalField(rows, 7, commitment.spender, boolean);
	return encodeRecords(commitment, rows, [0, 1, 2, 3, 4, 5, 7]);
};
export const decodeCommitment = (bytes: Buffer): Commitment => {
	const { fields, unknownRecords } = decodeRecords(
		bytes,
		[0, 1, 2, 3, 4, 5, 7]
	);
	return {
		localAssets: decodeAssetOutputList(required(fields, 0)),
		remoteAssets: decodeAssetOutputList(required(fields, 1)),
		outgoingHtlcAssets: decodeHtlcAssetOutputs(required(fields, 2)),
		incomingHtlcAssets: decodeHtlcAssetOutputs(required(fields, 3)),
		auxLeaves: decodeAuxLeavesValue(required(fields, 4)),
		stxo: optional(fields, 5, readBoolean),
		spender: optional(fields, 7, readBoolean),
		unknownRecords
	};
};

export const encodeAssetSig = (signature: AssetSig): Buffer =>
	encodeRecords(
		signature,
		[
			field(0, id(signature.assetId)),
			field(1, expectLength(signature.signature, 64, 'asset signature')),
			field(2, uint32(signature.sigHashType))
		],
		[0, 1, 2]
	);
export const decodeAssetSig = (bytes: Buffer): AssetSig => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2]);
	return {
		assetId: id(required(fields, 0)),
		signature: expectLength(required(fields, 1), 64, 'asset signature'),
		sigHashType: readU32Exact(required(fields, 2), 'sighash type'),
		unknownRecords
	};
};
export const encodeAssetSigList = (signatures: readonly AssetSig[]): Buffer =>
	encodeList(signatures, MAX_CHANNEL_OUTPUTS, encodeAssetSig, OUTPUT_MAX_SIZE);
export const decodeAssetSigList = (bytes: Buffer): AssetSig[] =>
	decodeList(bytes, MAX_CHANNEL_OUTPUTS, decodeAssetSig, OUTPUT_MAX_SIZE);
export const encodeAssetSigListRecord = (
	signatures: readonly AssetSig[]
): Buffer => wrapRecord(encodeAssetSigList(signatures));
export const decodeAssetSigListRecord = (bytes: Buffer): AssetSig[] =>
	decodeAssetSigList(unwrapRecord(bytes));
export const encodeHtlcPartialSigs = (
	signatures: readonly AssetSig[][]
): Buffer =>
	encodeList(
		signatures,
		MAX_CHANNEL_HTLCS,
		encodeAssetSigListRecord,
		MAX_CHANNEL_RECORD_SIZE
	);
export const decodeHtlcPartialSigs = (bytes: Buffer): AssetSig[][] =>
	decodeList(
		bytes,
		MAX_CHANNEL_HTLCS,
		decodeAssetSigListRecord,
		MAX_CHANNEL_RECORD_SIZE
	);
export const encodeHtlcPartialSigsRecord = (
	signatures: readonly AssetSig[][]
): Buffer => wrapRecord(encodeHtlcPartialSigs(signatures));
export const decodeHtlcPartialSigsRecord = (bytes: Buffer): AssetSig[][] =>
	decodeHtlcPartialSigs(unwrapRecord(bytes));
export const encodeCommitSig = (message: CommitSig): Buffer =>
	encodeRecords(
		message,
		[
			field(
				ChannelRecordType.HtlcSigs,
				encodeHtlcPartialSigs(message.htlcPartialSigs)
			)
		],
		[ChannelRecordType.HtlcSigs]
	);
export const decodeCommitSig = (bytes: Buffer): CommitSig => {
	const { fields, unknownRecords } = decodeRecords(bytes, [
		ChannelRecordType.HtlcSigs
	]);
	return {
		htlcPartialSigs: decodeHtlcPartialSigs(
			required(fields, ChannelRecordType.HtlcSigs)
		),
		unknownRecords
	};
};

export const encodeScriptKeyMap = (
	keys: ReadonlyMap<string, Buffer>
): Buffer => {
	if (keys.size > MAX_CHANNEL_OUTPUTS)
		fail(ChannelMessageErrorCode.LimitExceeded, 'too many script keys');
	const writer = new ByteWriter().writeBigSize(keys.size);
	const seen = new Set<string>();
	for (const [assetId, key] of keys) {
		if (!/^[0-9a-fA-F]{64}$/.test(assetId))
			fail(ChannelMessageErrorCode.InvalidRecord, 'expected hex asset ID');
		const normalized = assetId.toLowerCase();
		if (seen.has(normalized))
			fail(ChannelMessageErrorCode.DuplicateIndex, 'duplicate asset ID');
		seen.add(normalized);
		writer
			.writeBytes(Buffer.from(assetId, 'hex'))
			.writeBytes(parseCompressedPubKey(key));
	}
	return recordLimit(writer.toBuffer());
};
export const decodeScriptKeyMap = (bytes: Buffer): Map<string, Buffer> => {
	const reader = new ByteReader(recordLimit(bytes));
	const count = readCount(reader, MAX_CHANNEL_OUTPUTS, 'script keys');
	if (count > Math.floor(reader.remaining / 65))
		fail(ChannelMessageErrorCode.InvalidRecord, 'script key count cannot fit');
	const keys = new Map<string, Buffer>();
	for (let i = 0; i < count; i++) {
		const assetId = reader.readBytes(32).toString('hex');
		if (keys.has(assetId))
			fail(ChannelMessageErrorCode.DuplicateIndex, 'duplicate asset ID');
		keys.set(assetId, parseCompressedPubKey(reader.readBytes(33)));
	}
	reader.end();
	return keys;
};
const SHUTDOWN_TYPES = [65539, 65540, 65541, 65542];
export const encodeAuxShutdownMsg = (message: AuxShutdownMsg): Buffer => {
	const rows = [
		field(65539, parseCompressedPubKey(message.btcInternalKey)),
		field(65540, parseCompressedPubKey(message.assetInternalKey)),
		field(65541, encodeScriptKeyMap(message.scriptKeys))
	];
	optionalField(rows, 65542, message.proofDeliveryAddress, recordLimit);
	return encodeRecords(message, rows, SHUTDOWN_TYPES);
};
export const decodeAuxShutdownMsg = (bytes: Buffer): AuxShutdownMsg => {
	const { fields, unknownRecords } = decodeRecords(bytes, SHUTDOWN_TYPES);
	return {
		btcInternalKey: parseCompressedPubKey(required(fields, 65539)),
		assetInternalKey: parseCompressedPubKey(required(fields, 65540)),
		scriptKeys: decodeScriptKeyMap(required(fields, 65541)),
		proofDeliveryAddress: optional(fields, 65542, recordLimit),
		unknownRecords
	};
};

/** BigSize count followed by consecutive self-delimiting virtual PSBTs. */
export const encodeVPacketList = (packets: readonly VPacket[]): Buffer => {
	if (packets.length > MAX_CHANNEL_VPACKETS)
		fail(ChannelMessageErrorCode.LimitExceeded, 'too many virtual packets');
	const writer = new ByteWriter().writeBigSize(packets.length);
	for (const packet of packets) writer.writeBytes(encodePacket(packet));
	return bound(writer.toBuffer(), MAX_CHANNEL_PROOF_SIZE, 'packet list');
};
export const decodeVPacketList = (bytes: Buffer): VPacket[] => {
	const reader = new ByteReader(
		bound(bytes, MAX_CHANNEL_PROOF_SIZE, 'packet list')
	);
	const count = readCount(reader, MAX_CHANNEL_VPACKETS, 'virtual packets');
	const packets: VPacket[] = [];
	for (let i = 0; i < count; i++) {
		const result = decodePacketPrefix(reader.buf.subarray(reader.offset));
		reader.offset += result.bytesRead;
		packets.push(result.packet);
	}
	reader.end();
	return packets;
};
export const encodeTapscriptSigDesc = (desc: TapscriptSigDesc): Buffer =>
	encodeRecords(
		desc,
		[
			field(0, recordLimit(desc.tapTweak)),
			field(1, recordLimit(desc.controlBlock))
		],
		[0, 1]
	);
export const decodeTapscriptSigDesc = (bytes: Buffer): TapscriptSigDesc => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1]);
	return {
		tapTweak: recordLimit(required(fields, 0)),
		controlBlock: recordLimit(required(fields, 1)),
		unknownRecords
	};
};
export const encodeContractResolution = (
	resolution: ContractResolution
): Buffer => {
	const rows = [field(0, encodeVPacketList(resolution.firstLevelSweepPackets))];
	optionalField(rows, 1, resolution.secondLevelSweepPackets, encodeVPacketList);
	optionalField(rows, 2, resolution.secondLevelSigDesc, encodeTapscriptSigDesc);
	optionalField(rows, 3, resolution.stxoLeaves, boolean);
	optionalField(rows, 5, resolution.spenderLeaves, boolean);
	return encodeRecords(resolution, rows, [0, 1, 2, 3, 5]);
};
export const decodeContractResolution = (bytes: Buffer): ContractResolution => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2, 3, 5]);
	return {
		firstLevelSweepPackets: decodeVPacketList(required(fields, 0)),
		secondLevelSweepPackets: optional(fields, 1, decodeVPacketList),
		secondLevelSigDesc: optional(fields, 2, decodeTapscriptSigDesc),
		stxoLeaves: optional(fields, 3, readBoolean),
		spenderLeaves: optional(fields, 5, readBoolean),
		unknownRecords
	};
};
