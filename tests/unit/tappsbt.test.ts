import { expect } from 'chai';
import { assetId } from '../../src/asset';
import { splitCommitmentLeaf, splitLocatorHash } from '../../src/commitment';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { verifyMerkleProof } from '../../src/mssmt';
import { ComputedNode } from '../../src/mssmt/node';
import {
	b64Decode,
	decodePacket,
	encodePacket,
	PsbtInputType,
	TappsbtErrorCode,
	type PsbtInputField
} from '../../src/tappsbt';
import { readTestdata } from '../helpers';

const packetBytes = (): Buffer =>
	Buffer.from(readTestdata('packet.hex').trim(), 'hex');

const expectCode = (f: () => unknown, code: TapErrorCode): void => {
	try {
		f();
	} catch (e) {
		expect(isTapError(e, code), String(e)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};

describe('tappsbt packet.hex', () => {
	it('decodes, and the split proof of output 0 verifies against output 1', () => {
		// Go's TestFileDecoding.
		const packet = decodePacket(packetBytes());
		const rootAsset = packet.outputs[1].asset;
		const splitAsset = packet.outputs[0].asset;
		if (!rootAsset?.splitCommitmentRoot || !splitAsset) {
			expect.fail('packet lacks the root or split asset');
		}
		const splitCommitment = splitAsset.prevWitnesses[0].splitCommitment;
		if (!splitCommitment) expect.fail('split asset has no split commitment');

		// Go reads OutputIndex through the embedded Genesis.
		const key = splitLocatorHash({
			outputIndex: splitAsset.genesis.outputIndex,
			assetId: assetId(splitAsset),
			scriptKey: splitAsset.scriptKey,
			amount: splitAsset.amount
		});
		const root = new ComputedNode(
			rootAsset.splitCommitmentRoot.hash,
			rootAsset.splitCommitmentRoot.sum
		);
		const leaf = splitCommitmentLeaf(splitAsset);
		expect(verifyMerkleProof(key, leaf, splitCommitment.proof, root)).to.equal(
			true
		);

		// A different amount is a different leaf.
		const wrong = splitCommitmentLeaf({ ...splitAsset, amount: 1n });
		expect(verifyMerkleProof(key, wrong, splitCommitment.proof, root)).to.equal(
			false
		);
	});

	// packet.hex does not round-trip, in Go either. Output 0 carries two
	// anchor derivations of each kind and Go's decoder reads only the first,
	// and the file predates the lock time fields the encoder now always
	// writes. Once decoded, the packet re-encodes stably.
	it('re-encodes stably after one decode', () => {
		const raw = packetBytes();
		const decoded = decodePacket(raw);
		expect(decoded.outputs[0].anchorOutputBip32Derivation).to.have.length(1);
		const once = encodePacket(decoded);
		expect(once.equals(raw)).to.equal(false);
		expect(decodePacket(once)).to.deep.equal(decoded);
		expect(encodePacket(decodePacket(once)).equals(once)).to.equal(true);
	});
});

describe('tappsbt decoding errors', () => {
	const raw = (): Buffer => packetBytes();

	it('rejects a missing magic', () => {
		const b = raw();
		b[0] ^= 1;
		expectCode(() => decodePacket(b), TappsbtErrorCode.InvalidFormat);
	});

	it('rejects truncated and padded packets', () => {
		const b = raw();
		expectCode(
			() => decodePacket(b.subarray(0, b.length - 1)),
			TappsbtErrorCode.InvalidFormat
		);
		expectCode(
			() => decodePacket(Buffer.concat([b, Buffer.from([0])])),
			TappsbtErrorCode.InvalidFormat
		);
	});

	it('rejects a non-canonical compact size', () => {
		// The first global key length, 1, written in three bytes.
		const b = raw();
		const padded = Buffer.concat([
			b.subarray(0, 5),
			Buffer.from([0xfd, 0x01, 0x00]),
			b.subarray(6)
		]);
		expect(b[5]).to.equal(0x01);
		expectCode(() => decodePacket(padded), TappsbtErrorCode.InvalidFormat);
	});

	it('rejects invalid base64', () => {
		expectCode(() => b64Decode('!!!'), TappsbtErrorCode.InvalidFormat);
		expectCode(() => b64Decode('cHNidP8'), TappsbtErrorCode.InvalidFormat);
	});

	it('rejects a packet without the virtual marker', () => {
		// magic, unsigned tx (no inputs, no outputs), separator.
		const tx = Buffer.from('02000000000000000000', 'hex');
		const b = Buffer.concat([
			Buffer.from('70736274ff', 'hex'),
			Buffer.from([0x01, 0x00, tx.length]),
			tx,
			Buffer.from([0x00])
		]);
		expectCode(() => decodePacket(b), TappsbtErrorCode.NotVirtualTx);
	});
});

describe('tappsbt standard input fields', () => {
	const S = PsbtInputType;
	const field = (
		type: number,
		value: Buffer,
		keyData = Buffer.alloc(0)
	): PsbtInputField => ({
		type,
		keyData,
		value
	});
	const xOnly = Buffer.from(
		'79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
		'hex'
	);
	const sig = Buffer.alloc(64, 0x11);
	// A P2TR witness UTXO: 8-byte value, then the length-prefixed script.
	const witnessUtxo = Buffer.concat([
		Buffer.alloc(8, 0x01),
		Buffer.from([34, 0x51, 0x20]),
		xOnly
	]);
	const leafScript = field(
		S.TaprootLeafScript,
		Buffer.from([0x51, 0xc0]),
		Buffer.concat([Buffer.from([0xc0]), xOnly])
	);

	const withFields = (fields: PsbtInputField[]): Buffer => {
		const p = decodePacket(packetBytes());
		p.inputs[0].psbtFields = fields;
		return encodePacket(p);
	};

	// The input map's keys, in the order they are written.
	const inputKeyTypes = (b: Buffer): number[] => {
		let off = 5;
		const readMap = (): number[] => {
			const types: number[] = [];
			for (;;) {
				const keyLen = b[off++];
				if (keyLen === 0) return types;
				types.push(b[off]);
				off += keyLen;
				let valueLen = b[off++];
				if (valueLen === 0xfd) {
					valueLen = b.readUInt16LE(off);
					off += 2;
				} else if (valueLen === 0xfe) {
					valueLen = b.readUInt32LE(off);
					off += 4;
				}
				off += valueLen;
			}
		};
		readMap();
		return readMap();
	};

	it('keeps them, and writes them where btcd does', () => {
		const fields = [
			leafScript,
			field(S.TaprootKeySpendSig, sig),
			field(S.WitnessUtxo, witnessUtxo),
			field(S.TaprootScriptSpendSig, sig, Buffer.concat([xOnly, xOnly]))
		];
		const b = withFields(fields);
		const decoded = decodePacket(b);
		expect(decoded.inputs[0].psbtFields).to.have.deep.members(fields);
		expect(encodePacket(decoded).equals(b)).to.equal(true);
		const types = inputKeyTypes(b).filter((t) => t < 0x70);
		expect(types[0]).to.equal(S.WitnessUtxo);
		expect(types.indexOf(S.TaprootKeySpendSig)).to.be.lessThan(
			types.indexOf(S.TaprootScriptSpendSig)
		);
		expect(types.indexOf(S.TaprootScriptSpendSig)).to.be.lessThan(
			types.indexOf(S.TaprootLeafScript)
		);
	});

	it('drops the signing fields of a finalized input, as btcd', () => {
		const b = withFields([
			field(S.WitnessUtxo, witnessUtxo),
			field(S.TaprootKeySpendSig, sig),
			field(S.FinalScriptWitness, Buffer.from([0x01, 0x40, ...sig]))
		]);
		const types = inputKeyTypes(b).filter((t) => t < 0x70);
		expect(types).to.deep.equal([S.WitnessUtxo, S.FinalScriptWitness]);
	});

	it('rejects malformed fields with a stable code', () => {
		const bad = [
			field(S.WitnessUtxo, witnessUtxo, Buffer.from([1])),
			field(S.WitnessUtxo, witnessUtxo.subarray(0, 20)),
			field(S.TaprootKeySpendSig, Buffer.alloc(10)),
			field(S.TaprootKeySpendSig, Buffer.alloc(64, 0xff)),
			field(S.TaprootScriptSpendSig, sig, xOnly),
			field(S.PartialSig, sig, Buffer.alloc(33)),
			field(S.TaprootLeafScript, Buffer.from([0xc0]), Buffer.alloc(40, 2)),
			{ ...leafScript, value: Buffer.alloc(0) }
		];
		for (const f of bad) {
			const b = withFields([f]);
			expect(() => decodePacket(b), JSON.stringify(f)).to.throw();
		}
		expectCode(
			() => decodePacket(withFields([bad[0]])),
			TappsbtErrorCode.InvalidKeyData
		);
		expectCode(
			() => decodePacket(withFields([bad[2]])),
			TappsbtErrorCode.InvalidKeyData
		);
	});
});
