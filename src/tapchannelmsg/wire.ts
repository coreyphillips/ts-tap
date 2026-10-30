import { decodeAsset, encodeAsset } from '../asset';
import { expectLength, readU64Exact, sha256 } from '../encoding';
import { decodeProof, encodeProof, type Proof } from '../proof';
import { ChannelMessageErrorCode } from './errors';
import {
	ChannelMessageType,
	MAX_CHANNEL_RECORD_SIZE,
	MAX_CHANNEL_PROOF_SIZE,
	MAX_CHANNEL_WIRE_PAYLOAD
} from './interface';
import type {
	ProofChunk,
	TxAssetInputProof,
	TxAssetOutputProof,
	AssetFundingCreated,
	AssetFundingAck,
	FundingMessage
} from './interface';
import {
	fail,
	bound,
	field,
	uint64,
	boolean,
	readBoolean,
	encodeRecords,
	decodeRecords,
	required
} from './codec-helpers';
import { decodeAssetOutputList, encodeAssetOutputList } from './records';

const channelId = (bytes: Buffer): Buffer =>
	expectLength(bytes, 32, 'pending channel ID');
const wireBound = (bytes: Buffer): Buffer =>
	bound(bytes, MAX_CHANNEL_WIRE_PAYLOAD, 'channel peer message');

export const encodeProofChunk = (chunk: ProofChunk): Buffer =>
	encodeRecords(
		chunk,
		[
			field(0, expectLength(chunk.digest, 32, 'proof chunk digest')),
			field(1, bound(chunk.chunk, MAX_CHANNEL_RECORD_SIZE, 'proof chunk')),
			field(2, boolean(chunk.last))
		],
		[0, 1, 2]
	);
export const decodeProofChunk = (bytes: Buffer): ProofChunk => {
	const { fields, unknownRecords } = decodeRecords(bytes, [0, 1, 2]);
	return {
		digest: expectLength(required(fields, 0), 32, 'proof chunk digest'),
		chunk: bound(required(fields, 1), MAX_CHANNEL_RECORD_SIZE, 'proof chunk'),
		last: readBoolean(required(fields, 2)),
		unknownRecords
	};
};
export const encodeTxAssetInputProof = (message: TxAssetInputProof): Buffer =>
	wireBound(
		encodeRecords(
			message,
			[
				field(0, channelId(message.pendingChannelId)),
				field(1, expectLength(message.assetId, 32, 'asset ID')),
				field(2, uint64(message.amount)),
				field(3, encodeProofChunk(message.proofChunk))
			],
			[0, 1, 2, 3]
		)
	);
export const decodeTxAssetInputProof = (bytes: Buffer): TxAssetInputProof => {
	const { fields, unknownRecords } = decodeRecords(
		wireBound(bytes),
		[0, 1, 2, 3]
	);
	return {
		pendingChannelId: channelId(required(fields, 0)),
		assetId: expectLength(required(fields, 1), 32, 'asset ID'),
		amount: readU64Exact(required(fields, 2), 'asset amount'),
		proofChunk: decodeProofChunk(required(fields, 3)),
		unknownRecords
	};
};
export const encodeTxAssetOutputProof = (message: TxAssetOutputProof): Buffer =>
	wireBound(
		encodeRecords(
			message,
			[
				field(0, channelId(message.pendingChannelId)),
				field(1, encodeAsset(message.asset)),
				field(2, boolean(message.last))
			],
			[0, 1, 2]
		)
	);
export const decodeTxAssetOutputProof = (bytes: Buffer): TxAssetOutputProof => {
	const { fields, unknownRecords } = decodeRecords(wireBound(bytes), [0, 1, 2]);
	return {
		pendingChannelId: channelId(required(fields, 0)),
		asset: decodeAsset(required(fields, 1)),
		last: readBoolean(required(fields, 2)),
		unknownRecords
	};
};
export const encodeAssetFundingCreated = (
	message: AssetFundingCreated
): Buffer =>
	wireBound(
		encodeRecords(
			message,
			[
				field(0, channelId(message.pendingChannelId)),
				field(1, encodeAssetOutputList(message.fundingOutputs))
			],
			[0, 1]
		)
	);
export const decodeAssetFundingCreated = (
	bytes: Buffer
): AssetFundingCreated => {
	const { fields, unknownRecords } = decodeRecords(wireBound(bytes), [0, 1]);
	return {
		pendingChannelId: channelId(required(fields, 0)),
		fundingOutputs: decodeAssetOutputList(required(fields, 1)),
		unknownRecords
	};
};
export const encodeAssetFundingAck = (message: AssetFundingAck): Buffer =>
	wireBound(
		encodeRecords(
			message,
			[
				field(0, channelId(message.pendingChannelId)),
				field(1, boolean(message.accept))
			],
			[0, 1]
		)
	);
export const decodeAssetFundingAck = (bytes: Buffer): AssetFundingAck => {
	const { fields, unknownRecords } = decodeRecords(wireBound(bytes), [0, 1]);
	return {
		pendingChannelId: channelId(required(fields, 0)),
		accept: readBoolean(required(fields, 1)),
		unknownRecords
	};
};
export const encodeFundingMessage = (message: FundingMessage): Buffer => {
	switch (message.type) {
		case ChannelMessageType.TxAssetInputProof:
			return encodeTxAssetInputProof(message.message);
		case ChannelMessageType.TxAssetOutputProof:
			return encodeTxAssetOutputProof(message.message);
		case ChannelMessageType.AssetFundingCreated:
			return encodeAssetFundingCreated(message.message);
		case ChannelMessageType.AssetFundingAck:
			return encodeAssetFundingAck(message.message);
		default:
			return fail(
				ChannelMessageErrorCode.UnknownMessage,
				'unknown channel funding message'
			);
	}
};
export const decodeFundingMessage = (
	type: number,
	bytes: Buffer
): FundingMessage => {
	switch (type) {
		case ChannelMessageType.TxAssetInputProof:
			return { type, message: decodeTxAssetInputProof(bytes) };
		case ChannelMessageType.TxAssetOutputProof:
			return { type, message: decodeTxAssetOutputProof(bytes) };
		case ChannelMessageType.AssetFundingCreated:
			return { type, message: decodeAssetFundingCreated(bytes) };
		case ChannelMessageType.AssetFundingAck:
			return { type, message: decodeAssetFundingAck(bytes) };
		default:
			return fail(
				ChannelMessageErrorCode.UnknownMessage,
				'unknown channel funding message'
			);
	}
};

export interface ProofChunkLimits {
	maxBytes?: number;
	maxChunks?: number;
}
const chunkLimits = (
	options: ProofChunkLimits
): { maxBytes: number; maxChunks: number } => {
	const maxBytes = options.maxBytes ?? MAX_CHANNEL_PROOF_SIZE;
	const maxChunks = options.maxChunks ?? 4096;
	if (
		!Number.isSafeInteger(maxBytes) ||
		maxBytes < 1 ||
		maxBytes > MAX_CHANNEL_PROOF_SIZE ||
		!Number.isSafeInteger(maxChunks) ||
		maxChunks < 1 ||
		maxChunks > MAX_CHANNEL_PROOF_SIZE
	)
		fail(ChannelMessageErrorCode.InvalidChunk, 'invalid proof chunk bounds');
	return { maxBytes, maxChunks };
};

/** Split one transition proof. 32768-byte chunks fit funding peer messages. */
export const createProofChunks = (
	proof: Proof,
	chunkSize = 32768,
	limits: ProofChunkLimits = {}
): ProofChunk[] => {
	if (
		!Number.isSafeInteger(chunkSize) ||
		chunkSize < 1 ||
		chunkSize > MAX_CHANNEL_RECORD_SIZE
	)
		fail(ChannelMessageErrorCode.InvalidChunk, 'invalid proof chunk size');
	const { maxBytes, maxChunks } = chunkLimits(limits);
	const bytes = bound(encodeProof(proof), maxBytes, 'proof');
	if (Math.ceil(bytes.length / chunkSize) > maxChunks)
		fail(ChannelMessageErrorCode.LimitExceeded, 'too many proof chunks');
	const digest = sha256(bytes);
	const chunks: ProofChunk[] = [];
	for (let offset = 0; offset < bytes.length; offset += chunkSize)
		chunks.push({
			digest: Buffer.from(digest),
			chunk: Buffer.from(bytes.subarray(offset, offset + chunkSize)),
			last: offset + chunkSize >= bytes.length
		});
	return chunks;
};

/** One ordered proof stream. The caller binds the stream to peer/channel/asset. */
export class ProofChunkAssembler {
	private readonly limits: { maxBytes: number; maxChunks: number };
	private digest?: Buffer;
	private chunks: Buffer[] = [];
	private total = 0;
	private count = 0;
	private sealed = false;
	private complete = false;
	constructor(limits: ProofChunkLimits = {}) {
		this.limits = chunkLimits(limits);
	}
	get isComplete(): boolean {
		return this.complete;
	}
	get isTerminated(): boolean {
		return this.sealed;
	}
	get byteLength(): number {
		return this.total;
	}
	get chunkCount(): number {
		return this.count;
	}
	add(chunk: ProofChunk): Proof | undefined {
		if (this.sealed)
			fail(
				ChannelMessageErrorCode.ChunkComplete,
				'proof stream already terminated'
			);
		try {
			const encoded = decodeProofChunk(encodeProofChunk(chunk));
			if (!encoded.chunk.length)
				fail(ChannelMessageErrorCode.InvalidChunk, 'empty proof chunk');
			if (
				this.chunks.length + 1 > this.limits.maxChunks ||
				this.total + encoded.chunk.length > this.limits.maxBytes
			)
				fail(
					ChannelMessageErrorCode.LimitExceeded,
					'proof stream exceeds bounds'
				);
			if (this.digest && !this.digest.equals(encoded.digest))
				fail(
					ChannelMessageErrorCode.DigestMismatch,
					'proof chunk belongs to a different proof'
				);
			this.digest = Buffer.from(encoded.digest);
			this.chunks.push(Buffer.from(encoded.chunk));
			this.count++;
			this.total += encoded.chunk.length;
			if (!encoded.last) return undefined;
			this.sealed = true;
			const bytes = Buffer.concat(this.chunks, this.total);
			this.chunks = [];
			if (!sha256(bytes).equals(this.digest))
				fail(
					ChannelMessageErrorCode.DigestMismatch,
					'assembled proof digest mismatch'
				);
			const proof = decodeProof(bytes);
			this.complete = true;
			return proof;
		} catch (error) {
			this.sealed = true;
			this.chunks = [];
			throw error;
		}
	}
}

export const assembleProofChunks = (
	chunks: readonly ProofChunk[],
	limits: ProofChunkLimits = {}
): Proof => {
	if (!chunks.length)
		fail(ChannelMessageErrorCode.InvalidChunk, 'no proof chunks');
	const assembler = new ProofChunkAssembler(limits);
	let proof: Proof | undefined;
	for (const chunk of chunks) proof = assembler.add(chunk);
	if (!proof)
		fail(ChannelMessageErrorCode.InvalidChunk, 'missing last proof chunk');
	return proof!;
};
