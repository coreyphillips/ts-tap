import { expect } from 'chai';
import { assetId } from '../../src/asset';
import { splitCommitmentLeaf, splitLocatorHash } from '../../src/commitment';
import { isTapError } from '../../src/errors';
import { verifyMerkleProof } from '../../src/mssmt';
import { ComputedNode } from '../../src/mssmt/node';
import {
	b64Decode,
	decodePacket,
	encodePacket,
	TappsbtErrorCode
} from '../../src/tappsbt';
import { readTestdata } from '../helpers';

const packetBytes = (): Buffer =>
	Buffer.from(readTestdata('packet.hex').trim(), 'hex');

const expectCode = (f: () => unknown, code: string): void => {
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
