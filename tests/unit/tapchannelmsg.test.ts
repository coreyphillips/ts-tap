import { expect } from 'chai';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as cmsg from '../../src/tapchannelmsg';
import {
	ByteWriter,
	decodeTlvStream,
	encodeTlvStreamSorted,
	u8,
	U64_MAX
} from '../../src/encoding';
import { TapError } from '../../src/errors';
import { decodeProof, encodeProof } from '../../src/proof';
import {
	decodePacket,
	decodePacketPrefix,
	encodePacket
} from '../../src/tappsbt';
import { decodeHtlc, encodeHtlc } from '../../src/lightning/htlc';
import vectors from '../fixtures/tapchannelmsg/records-go.json';

const read = (name: string): Buffer =>
	readFileSync(join(__dirname, '../fixtures/tapchannelmsg', name));
const proofBytes = Buffer.from(
	readFileSync(join(__dirname, '../testdata/proof.hex'), 'utf8').trim(),
	'hex'
);
const proof = decodeProof(proofBytes);
const packetBytes = Buffer.from(
	readFileSync(join(__dirname, '../testdata/packet.hex'), 'utf8').trim(),
	'hex'
);
const packet = decodePacket(packetBytes);
const key = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);
const assetId = Buffer.alloc(32, 0x11);
const amount = 9007199254740993n;
const pendingChannelId = Buffer.alloc(32, 0x33);
const output: cmsg.AssetOutput = { assetId, amount, proof };
const leaf: cmsg.TapLeaf = {
	leafVersion: 0xc0,
	script: Buffer.from('515253', 'hex')
};
const largeLeaf: cmsg.TapLeaf = {
	leafVersion: 0xc0,
	script: Buffer.alloc(300, 0x51)
};
const htlcLeaf = { auxLeaf: leaf, secondLevelLeaf: largeLeaf };
const leafMap = new Map([[amount, htlcLeaf]]);
const leaves: cmsg.AuxLeaves = {
	localAuxLeaf: leaf,
	remoteAuxLeaf: largeLeaf,
	outgoingHtlcLeaves: leafMap,
	incomingHtlcLeaves: leafMap
};
const signature: cmsg.AssetSig = {
	assetId,
	signature: Buffer.alloc(64, 0x44),
	sigHashType: 1
};
const sigDesc = {
	tapTweak: Buffer.alloc(32, 0x55),
	controlBlock: Buffer.alloc(33, 0x66)
};
const chunk = cmsg.createProofChunks(proof)[0];
const bytes = (name: string): Buffer =>
	Buffer.from(vectors.find((v) => v.name === name)!.hex, 'hex');
const throwsCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (error) {
		expect(error).to.be.instanceOf(TapError);
		expect((error as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};
const replace = (input: Buffer, type: bigint, value?: Buffer): Buffer => {
	const records = decodeTlvStream(input).filter((r) => r.type !== type);
	if (value !== undefined) records.push({ type, value });
	return encodeTlvStreamSorted(records);
};

describe('tapchannelmsg pinned Go interoperability', () => {
	const encodings: Record<string, () => Buffer> = {
		'proof-chunk': () => cmsg.encodeProofChunk(chunk),
		'asset-output': () => cmsg.encodeAssetOutput(output),
		'asset-output-list': () => cmsg.encodeAssetOutputListRecord([output]),
		'open-channel': () =>
			cmsg.encodeOpenChannel({
				fundedAssets: [output],
				decimalDisplay: 8,
				groupKey: key
			}),
		'tap-leaf': () => cmsg.encodeTapLeafRecord(largeLeaf),
		'htlc-aux-leaf': () => cmsg.encodeHtlcAuxLeaf(htlcLeaf),
		'htlc-aux-map': () => cmsg.encodeHtlcAuxLeafMapRecord(leafMap),
		'aux-leaves': () => cmsg.encodeAuxLeaves(leaves),
		commitment: () =>
			cmsg.encodeCommitment({
				localAssets: [output],
				remoteAssets: [],
				outgoingHtlcAssets: new Map([[amount, [output]]]),
				incomingHtlcAssets: new Map(),
				auxLeaves: leaves,
				stxo: true,
				spender: true
			}),
		'asset-signature': () => cmsg.encodeAssetSig(signature),
		'asset-signature-list': () => cmsg.encodeAssetSigListRecord([signature]),
		'commit-signature': () =>
			cmsg.encodeCommitSig({ htlcPartialSigs: [[signature], [signature]] }),
		shutdown: () =>
			cmsg.encodeAuxShutdownMsg({
				btcInternalKey: key,
				assetInternalKey: key,
				scriptKeys: new Map([[assetId.toString('hex'), key]]),
				proofDeliveryAddress: Buffer.from('universerpc://127.0.0.1:10029')
			}),
		'tapscript-sig-desc': () => cmsg.encodeTapscriptSigDesc(sigDesc),
		'contract-resolution': () =>
			cmsg.encodeContractResolution({
				firstLevelSweepPackets: [packet, packet],
				secondLevelSweepPackets: [packet],
				secondLevelSigDesc: sigDesc,
				stxoLeaves: true,
				spenderLeaves: true
			}),
		'tx-asset-input-proof': () =>
			cmsg.encodeTxAssetInputProof({
				pendingChannelId,
				assetId,
				amount,
				proofChunk: chunk
			}),
		'tx-asset-output-proof': () =>
			cmsg.encodeTxAssetOutputProof({
				pendingChannelId,
				asset: proof.asset,
				last: true
			}),
		'asset-funding-created': () =>
			cmsg.encodeAssetFundingCreated({
				pendingChannelId,
				fundingOutputs: [output]
			}),
		'asset-funding-ack': () =>
			cmsg.encodeAssetFundingAck({ pendingChannelId, accept: true })
	};
	const roundtrips: Record<string, (b: Buffer) => Buffer> = {
		'proof-chunk': (b) => cmsg.encodeProofChunk(cmsg.decodeProofChunk(b)),
		'asset-output': (b) => cmsg.encodeAssetOutput(cmsg.decodeAssetOutput(b)),
		'asset-output-list': (b) =>
			cmsg.encodeAssetOutputListRecord(cmsg.decodeAssetOutputListRecord(b)),
		'open-channel': (b) => cmsg.encodeOpenChannel(cmsg.decodeOpenChannel(b)),
		'tap-leaf': (b) => cmsg.encodeTapLeafRecord(cmsg.decodeTapLeafRecord(b)),
		'htlc-aux-leaf': (b) => cmsg.encodeHtlcAuxLeaf(cmsg.decodeHtlcAuxLeaf(b)),
		'htlc-aux-map': (b) =>
			cmsg.encodeHtlcAuxLeafMapRecord(cmsg.decodeHtlcAuxLeafMapRecord(b)),
		'aux-leaves': (b) => cmsg.encodeAuxLeaves(cmsg.decodeAuxLeaves(b)),
		commitment: (b) => cmsg.encodeCommitment(cmsg.decodeCommitment(b)),
		'asset-signature': (b) => cmsg.encodeAssetSig(cmsg.decodeAssetSig(b)),
		'asset-signature-list': (b) =>
			cmsg.encodeAssetSigListRecord(cmsg.decodeAssetSigListRecord(b)),
		'commit-signature': (b) => cmsg.encodeCommitSig(cmsg.decodeCommitSig(b)),
		shutdown: (b) => cmsg.encodeAuxShutdownMsg(cmsg.decodeAuxShutdownMsg(b)),
		'tapscript-sig-desc': (b) =>
			cmsg.encodeTapscriptSigDesc(cmsg.decodeTapscriptSigDesc(b)),
		'contract-resolution': (b) =>
			cmsg.encodeContractResolution(cmsg.decodeContractResolution(b)),
		'tx-asset-input-proof': (b) =>
			cmsg.encodeTxAssetInputProof(cmsg.decodeTxAssetInputProof(b)),
		'tx-asset-output-proof': (b) =>
			cmsg.encodeTxAssetOutputProof(cmsg.decodeTxAssetOutputProof(b)),
		'asset-funding-created': (b) =>
			cmsg.encodeAssetFundingCreated(cmsg.decodeAssetFundingCreated(b)),
		'asset-funding-ack': (b) =>
			cmsg.encodeAssetFundingAck(cmsg.decodeAssetFundingAck(b))
	};
	for (const { name } of vectors) {
		it(`encodes and decodes exact Go ${name} bytes`, () => {
			expect(encodings[name]().equals(bytes(name)), name).to.equal(true);
			expect(roundtrips[name](bytes(name)).equals(bytes(name)), name).to.equal(
				true
			);
		});
	}
	const historical = [
		[
			'funding',
			'7123f0b6ace588ee3bf6696b007b7f5bab03dd5fd33f1671a64e293ce4df04cf',
			roundtrips['open-channel']
		],
		[
			'commitment',
			'a0f3630309433ebb72d5ef4c577139a50d95afb4a1f1084589b3ad7651e0ea09',
			roundtrips.commitment
		],
		[
			'htlc',
			'aed13163a52c0176322d00f4e8c2cd7057c6b455f3abb5d1ff6b4f4be3de196f',
			(b: Buffer): Buffer => encodeHtlc(decodeHtlc(b))
		]
	] as const;
	for (const [name, checksum, roundtrip] of historical) {
		it(`preserves the historical v0.8 ${name} fixture`, () => {
			const raw = read(`${name}-blob.hexdump`);
			expect(createHash('sha256').update(raw).digest('hex')).to.equal(checksum);
			const hex = raw
				.toString()
				.split('\n')
				.filter((s) => /^\s*[0-9a-f]{8}\s/.test(s))
				.map((s) => s.trim().slice(10).split('|')[0].replace(/\s/g, ''))
				.join('');
			const wire = Buffer.from(hex, 'hex');
			expect(roundtrip(wire).equals(wire)).to.equal(true);
		});
	}
	it('keeps uint64 HTLC indices exact and optional legacy flags absent', () => {
		const commitment = cmsg.decodeCommitment(bytes('commitment'));
		expect([...commitment.outgoingHtlcAssets.keys()]).to.deep.equal([amount]);
		const legacy = replace(replace(bytes('commitment'), 5n), 7n);
		expect(cmsg.decodeCommitment(legacy).stxo).to.equal(undefined);
		expect(
			cmsg.encodeCommitment(cmsg.decodeCommitment(legacy)).equals(legacy)
		).to.equal(true);
	});
	it('matches channel assets and the x-only group ID without losing integer precision', () => {
		const channel = cmsg.decodeOpenChannel(bytes('open-channel'));
		expect(cmsg.channelHasAssetIds(channel, [assetId])).to.equal(true);
		expect(cmsg.channelHasAssetIds(channel, [key.subarray(1)])).to.equal(true);
		expect(cmsg.channelHasAssetIds(channel, [Buffer.alloc(32)])).to.equal(
			false
		);
		expect(cmsg.outputSum(channel.fundedAssets)).to.equal(amount);
	});
	it('dispatches the four pinned custom message types', () => {
		for (const [type, name] of [
			[53140, 'tx-asset-input-proof'],
			[53141, 'tx-asset-output-proof'],
			[53142, 'asset-funding-created'],
			[53143, 'asset-funding-ack']
		] as const) {
			expect(
				cmsg
					.encodeFundingMessage(cmsg.decodeFundingMessage(type, bytes(name)))
					.equals(bytes(name))
			).to.equal(true);
		}
		throwsCode(
			() => cmsg.decodeFundingMessage(1, Buffer.alloc(0)),
			cmsg.TapchannelmsgErrorCode.UnknownMessage
		);
	});
});

describe('tapchannelmsg defensive decoding', () => {
	it('preserves extensions and prevents known field shadowing', () => {
		const wire = replace(
			bytes('open-channel'),
			4n,
			Buffer.from('future-even-field')
		);
		expect(
			cmsg.encodeOpenChannel(cmsg.decodeOpenChannel(wire)).equals(wire)
		).to.equal(true);
		throwsCode(
			() =>
				cmsg.encodeOpenChannel({
					fundedAssets: [],
					decimalDisplay: 0,
					unknownRecords: [{ type: 0n, value: Buffer.alloc(0) }]
				}),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
	});
	it('rejects missing required fields, noncanonical booleans and wrong fixed widths', () => {
		throwsCode(
			() => cmsg.decodeAssetOutput(replace(bytes('asset-output'), 0n)),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
		throwsCode(
			() =>
				cmsg.decodeAssetFundingAck(
					replace(bytes('asset-funding-ack'), 1n, u8(2))
				),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
		expect(() =>
			cmsg.decodeAssetSig(
				replace(bytes('asset-signature'), 1n, Buffer.alloc(63))
			)
		).to.throw();
		expect(() =>
			cmsg.decodeAssetOutput(
				replace(bytes('asset-output'), 1n, Buffer.alloc(7))
			)
		).to.throw();
	});
	it('rejects truncated, noncanonical and trailing nested records', () => {
		for (const name of [
			'open-channel',
			'asset-funding-created',
			'commit-signature',
			'shutdown',
			'contract-resolution'
		]) {
			const data = bytes(name);
			const decode =
				name === 'open-channel'
					? cmsg.decodeOpenChannel
					: name === 'asset-funding-created'
						? cmsg.decodeAssetFundingCreated
						: name === 'commit-signature'
							? cmsg.decodeCommitSig
							: name === 'shutdown'
								? cmsg.decodeAuxShutdownMsg
								: cmsg.decodeContractResolution;
			expect(() => decode(data.subarray(0, data.length - 1))).to.throw();
		}
		expect(() =>
			cmsg.decodeAssetOutputList(Buffer.from('fd0000', 'hex'))
		).to.throw();
		expect(() =>
			cmsg.decodeAssetOutputList(Buffer.from('0000', 'hex'))
		).to.throw();
		const invalidLeaf = new ByteWriter()
			.writeU8(0xc0)
			.writeBigSize(2)
			.writeVarBytes(Buffer.from([0x51]))
			.toBuffer();
		throwsCode(
			() => cmsg.decodeTapLeaf(invalidLeaf),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
	});
	it('bounds lists and maps before consuming claimed allocations', () => {
		for (const [maximum, decode] of [
			[2048, cmsg.decodeAssetOutputList],
			[966, cmsg.decodeHtlcAuxLeafMap],
			[966, cmsg.decodeHtlcAssetOutputs],
			[966, cmsg.decodeHtlcPartialSigs],
			[1000, cmsg.decodeVPacketList]
		] as const) {
			throwsCode(
				() => decode(new ByteWriter().writeBigSize(maximum + 1).toBuffer()),
				cmsg.TapchannelmsgErrorCode.LimitExceeded
			);
		}
	});
	it('rejects duplicate map keys instead of overwriting them', () => {
		const duplicate = new ByteWriter()
			.writeBigSize(2)
			.writeBigSize(amount)
			.writeVarBytes(cmsg.encodeHtlcAuxLeaf(htlcLeaf))
			.writeBigSize(amount)
			.writeVarBytes(cmsg.encodeHtlcAuxLeaf(htlcLeaf))
			.toBuffer();
		throwsCode(
			() => cmsg.decodeHtlcAuxLeafMap(duplicate),
			cmsg.TapchannelmsgErrorCode.DuplicateIndex
		);
		const keys = new ByteWriter()
			.writeBigSize(2)
			.writeBytes(assetId)
			.writeBytes(key)
			.writeBytes(assetId)
			.writeBytes(key)
			.toBuffer();
		throwsCode(
			() => cmsg.decodeScriptKeyMap(keys),
			cmsg.TapchannelmsgErrorCode.DuplicateIndex
		);
	});
	it('rejects negative or overflowing amounts and oversized peer messages', () => {
		throwsCode(
			() => cmsg.encodeAssetOutput({ ...output, amount: -1n }),
			cmsg.TapchannelmsgErrorCode.InvalidAmount
		);
		throwsCode(
			() => cmsg.outputSum([{ ...output, amount: U64_MAX }, output]),
			cmsg.TapchannelmsgErrorCode.InvalidAmount
		);
		throwsCode(
			() =>
				cmsg.decodeAssetFundingAck(
					Buffer.alloc(cmsg.MAX_CHANNEL_WIRE_PAYLOAD + 1)
				),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
	});
});

describe('tapchannelmsg proof chunk assembly', () => {
	it('reassembles an ordered multi-message proof and seals after completion', () => {
		const chunks = cmsg.createProofChunks(proof, 257);
		const assembler = new cmsg.ProofChunkAssembler();
		for (let i = 0; i < chunks.length - 1; i++)
			expect(assembler.add(chunks[i])).to.equal(undefined);
		const result = assembler.add(chunks[chunks.length - 1]);
		expect(encodeProof(result!).equals(proofBytes)).to.equal(true);
		expect(assembler.isComplete).to.equal(true);
		expect(assembler.isTerminated).to.equal(true);
		expect(assembler.byteLength).to.equal(proofBytes.length);
		expect(assembler.chunkCount).to.equal(chunks.length);
		throwsCode(
			() => assembler.add(chunks[0]),
			cmsg.TapchannelmsgErrorCode.ChunkComplete
		);
	});
	it('copies chunk data so callers cannot change the accumulated proof', () => {
		const chunks = cmsg.createProofChunks(proof, 1000);
		const assembler = new cmsg.ProofChunkAssembler();
		assembler.add(chunks[0]);
		chunks[0].chunk.fill(0);
		expect(encodeProof(assembler.add(chunks[1])!).equals(proofBytes)).to.equal(
			true
		);
	});
	it('rejects changed digests, reordering, missing tails and extra chunks', () => {
		const chunks = cmsg.createProofChunks(proof, 500);
		throwsCode(
			() =>
				cmsg.assembleProofChunks([
					chunks[0],
					{ ...chunks[1], digest: Buffer.alloc(32) }
				]),
			cmsg.TapchannelmsgErrorCode.DigestMismatch
		);
		throwsCode(
			() =>
				cmsg.assembleProofChunks([chunks[1], chunks[0], ...chunks.slice(2)]),
			cmsg.TapchannelmsgErrorCode.DigestMismatch
		);
		throwsCode(
			() => cmsg.assembleProofChunks(chunks.slice(0, -1)),
			cmsg.TapchannelmsgErrorCode.InvalidChunk
		);
		throwsCode(
			() => cmsg.assembleProofChunks([...chunks, chunks[0]]),
			cmsg.TapchannelmsgErrorCode.ChunkComplete
		);
		throwsCode(
			() => cmsg.assembleProofChunks([]),
			cmsg.TapchannelmsgErrorCode.InvalidChunk
		);
	});
	it('enforces byte, chunk and per-chunk bounds and terminates failed streams', () => {
		const chunks = cmsg.createProofChunks(proof, 500);
		throwsCode(
			() => cmsg.assembleProofChunks(chunks, { maxBytes: 499 }),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
		const assembler = new cmsg.ProofChunkAssembler({ maxChunks: 1 });
		assembler.add(chunks[0]);
		throwsCode(
			() => assembler.add(chunks[1]),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
		expect(assembler.isComplete).to.equal(false);
		expect(assembler.isTerminated).to.equal(true);
		throwsCode(
			() => assembler.add(chunks[1]),
			cmsg.TapchannelmsgErrorCode.ChunkComplete
		);
		throwsCode(
			() => cmsg.createProofChunks(proof, 1, { maxChunks: 2 }),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
		throwsCode(
			() => cmsg.createProofChunks(proof, 65536),
			cmsg.TapchannelmsgErrorCode.InvalidChunk
		);
		throwsCode(
			() => new cmsg.ProofChunkAssembler({ maxBytes: Infinity }),
			cmsg.TapchannelmsgErrorCode.InvalidChunk
		);
		throwsCode(
			() => cmsg.assembleProofChunks([{ ...chunk, chunk: Buffer.alloc(0) }]),
			cmsg.TapchannelmsgErrorCode.InvalidChunk
		);
		throwsCode(
			() =>
				cmsg.assembleProofChunks([{ ...chunk, chunk: Buffer.alloc(65536) }]),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
	});
	it('checks proof syntax after digest validation', () => {
		const bad = Buffer.from('not a proof');
		const digest = createHash('sha256').update(bad).digest();
		expect(() =>
			cmsg.assembleProofChunks([{ digest, chunk: bad, last: true }])
		).to.throw();
	});
});

describe('tapchannelmsg recovery packet framing', () => {
	it('decodes concatenated packets while preserving the strict standalone decoder', () => {
		const combined = Buffer.concat([packetBytes, packetBytes]);
		const decoded = decodePacketPrefix(combined);
		expect(decoded.bytesRead).to.equal(packetBytes.length);
		expect(encodePacket(decoded.packet).equals(encodePacket(packet))).to.equal(
			true
		);
		expect(() => decodePacket(combined)).to.throw('trailing bytes');
		const list = cmsg.encodeVPacketList([packet, packet]);
		expect(
			list
				.subarray(1)
				.equals(Buffer.concat([encodePacket(packet), encodePacket(packet)]))
		).to.equal(true);
		expect(cmsg.decodeVPacketList(list)).to.have.length(2);
		expect(
			cmsg.decodeContractResolution(bytes('contract-resolution'))
				.firstLevelSweepPackets
		).to.have.length(2);
	});
	it('rejects truncated, missing and undeclared recovery packets', () => {
		const list = cmsg.encodeVPacketList([packet, packet]);
		expect(() =>
			cmsg.decodeVPacketList(list.subarray(0, list.length - 1))
		).to.throw();
		expect(() =>
			cmsg.decodeVPacketList(Buffer.concat([u8(1), packetBytes, packetBytes]))
		).to.throw();
		expect(() =>
			cmsg.decodeVPacketList(Buffer.concat([u8(2), packetBytes]))
		).to.throw();
		expect(() => decodePacketPrefix(Buffer.from('0000', 'hex'))).to.throw();
	});
});

describe('tapchannelmsg record wrappers and encode bounds', () => {
	it('round-trips the HTLC output and signature records under their own length prefix', () => {
		const outputs = new Map([[amount, [output]]]);
		const outputRecord = cmsg.encodeHtlcAssetOutputRecord(outputs);
		expect(
			cmsg
				.encodeHtlcAssetOutputRecord(
					cmsg.decodeHtlcAssetOutputRecord(outputRecord)
				)
				.equals(outputRecord)
		).to.equal(true);
		expect([
			...cmsg.decodeHtlcAssetOutputRecord(outputRecord).keys()
		]).to.deep.equal([amount]);
		const sigRecord = cmsg.encodeHtlcPartialSigsRecord([[signature], []]);
		const sigs = cmsg.decodeHtlcPartialSigsRecord(sigRecord);
		expect(sigs.map((list) => list.length)).to.deep.equal([1, 0]);
		expect(cmsg.encodeHtlcPartialSigsRecord(sigs).equals(sigRecord)).to.equal(
			true
		);
		expect(() =>
			cmsg.decodeHtlcPartialSigsRecord(
				Buffer.concat([sigRecord, Buffer.alloc(1)])
			)
		).to.throw();
	});
	it('refuses to encode an unknown message, an oversized list or map, and a field of the wrong type', () => {
		throwsCode(
			() =>
				cmsg.encodeFundingMessage({
					type: 1,
					message: { pendingChannelId, accept: true }
				} as unknown as cmsg.FundingMessage),
			cmsg.TapchannelmsgErrorCode.UnknownMessage
		);
		throwsCode(
			() =>
				cmsg.encodeAssetOutputList(
					new Array<cmsg.AssetOutput>(cmsg.MAX_CHANNEL_OUTPUTS + 1).fill({
						...output,
						amount: 1n
					})
				),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
		const tooMany = new Map<bigint, cmsg.HtlcAuxLeaf>();
		for (let i = 0n; i <= BigInt(cmsg.MAX_CHANNEL_HTLCS); i++)
			tooMany.set(i, htlcLeaf);
		throwsCode(
			() => cmsg.encodeHtlcAuxLeafMap(tooMany),
			cmsg.TapchannelmsgErrorCode.LimitExceeded
		);
		throwsCode(
			() => cmsg.encodeAssetSig({ ...signature, sigHashType: -1 }),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
		throwsCode(
			() =>
				cmsg.encodeAssetFundingAck({
					pendingChannelId,
					accept: 1 as unknown as boolean
				}),
			cmsg.TapchannelmsgErrorCode.InvalidRecord
		);
	});
});
