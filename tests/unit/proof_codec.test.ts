import { expect } from 'chai';
import { FullTree, LeafNode } from '../../src/mssmt';
import { genesisId } from '../../src/asset/genesis';
import {
	NonSpendLeafVersion,
	newGroupKeyRevealV1
} from '../../src/asset/group-key';
import {
	decodeProof,
	encodeProof,
	ProofTlvType,
	type Proof
} from '../../src/proof/proof';
import { decodeFile, encodeFile, newFile } from '../../src/proof/file';
import { ProofErrorCode } from '../../src/proof/errors';
import {
	decodeTaprootProof,
	encodeTaprootProof
} from '../../src/proof/taproot';
import { isTapError } from '../../src/errors';
import { readTestdata } from '../helpers';

const load = (name: string): Buffer =>
	Buffer.from(readTestdata(name).trim(), 'hex');

const roundTrip = (p: Proof): Proof => {
	const raw = encodeProof(p);
	const decoded = decodeProof(raw);
	expect(encodeProof(decoded).equals(raw)).to.be.true;
	return decoded;
};

const key33 = (fill: number): string =>
	Buffer.concat([Buffer.from([0x02]), Buffer.alloc(32, fill)]).toString('hex');

describe('proof codec', () => {
	it('round-trips a root locator proof', () => {
		const p = decodeProof(load('proof.hex'));
		const tree = new FullTree();
		tree.insert(Buffer.alloc(32, 7), new LeafNode(Buffer.from('locator'), 10n));
		tree.insert(Buffer.alloc(32, 9), new LeafNode(Buffer.from('other'), 5n));
		p.rootLocatorProof = tree.merkleProof(Buffer.alloc(32, 7));

		const decoded = roundTrip(p);
		expect(decoded.rootLocatorProof).to.not.be.undefined;
		const leaf = new LeafNode(Buffer.from('locator'), 10n);
		expect(
			decoded.rootLocatorProof
				?.root(Buffer.alloc(32, 7), leaf)
				.nodeHash()
				.equals(tree.root().nodeHash())
		).to.be.true;
	});

	it('round-trips STXO and spender proofs in a commitment proof', () => {
		const p = decodeProof(load('proof.hex'));
		const cp = p.inclusionProof.commitmentProof;
		expect(cp).to.not.be.undefined;
		if (!cp) return;
		// Keys are out of order on purpose: the encoding sorts them.
		cp.stxoProofs = new Map([
			[key33(2), cp.proof],
			[key33(1), cp.proof]
		]);
		cp.spenderProofs = new Map([[key33(3), cp.proof]]);

		const raw = encodeTaprootProof(p.inclusionProof);
		const decodedTp = decodeTaprootProof(raw);
		expect([...decodedTp.commitmentProof!.stxoProofs.keys()]).to.deep.equal([
			key33(1),
			key33(2)
		]);
		expect([...decodedTp.commitmentProof!.spenderProofs.keys()]).to.deep.equal([
			key33(3)
		]);
		expect(encodeTaprootProof(decodedTp).equals(raw)).to.be.true;

		const decoded = roundTrip(p);
		expect(decoded.inclusionProof.commitmentProof?.spenderProofs.size).to.equal(
			1
		);
		expect(decoded.inclusionProof.commitmentProof?.stxoProofs.size).to.equal(2);
	});

	for (const [name, version] of Object.entries(NonSpendLeafVersion)) {
		it(`round-trips a V1 group key reveal with ${name} leaves and nested files`, () => {
			const p = decodeProof(load('proof.hex'));
			const internalKey = p.inclusionProof.internalKey;
			p.groupKeyReveal = newGroupKeyRevealV1(
				version,
				internalKey,
				genesisId(p.asset.genesis),
				Buffer.alloc(32, 0xab)
			);
			const file = newFile(0, [p, p]);
			p.additionalInputs = [file, file];

			const decoded = roundTrip(p);
			expect(decoded.groupKeyReveal).to.deep.equal(p.groupKeyReveal);
			expect(decoded.additionalInputs).to.have.length(2);
			expect(encodeFile(decoded.additionalInputs[0]).equals(encodeFile(file)))
				.to.be.true;
		});
	}

	it('keeps unknown odd types and rejects unknown even types', () => {
		const p = decodeProof(load('proof.hex'));
		p.unknownOddTypes = [{ type: 31n, value: Buffer.from('cafe', 'hex') }];
		const decoded = roundTrip(p);
		expect(decoded.unknownOddTypes).to.deep.equal(p.unknownOddTypes);

		p.unknownOddTypes = [{ type: 30n, value: Buffer.from('cafe', 'hex') }];
		expect(() => decodeProof(encodeProof(p))).to.throw();
	});

	it('round-trips a V1 transition proof', () => {
		const p = decodeProof(load('proof.hex'));
		p.version = 1;
		expect(roundTrip(p).version).to.equal(1);
	});

	it('rejects a proof without its magic bytes', () => {
		const raw = encodeProof(decodeProof(load('proof.hex')));
		expect(() => decodeProof(raw.subarray(4)))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, ProofErrorCode.InvalidProofMagic)
			);
		expect(() => decodeFile(raw))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, ProofErrorCode.InvalidFileMagic)
			);
	});

	it('every proof TLV type is in the known set', () => {
		expect(Object.values(ProofTlvType).map(Number)).to.deep.equal([
			0, 2, 4, 6, 8, 10, 12, 13, 15, 17, 19, 21, 22, 23, 25, 27, 29
		]);
	});
});
