import { expect } from 'chai';
import { decodeProof, encodeProof } from '../../src/proof/proof';
import {
	FILE_MAX_NUM_PROOFS,
	FILE_MAX_PROOF_SIZE_BYTES,
	FILE_MAX_SIZE_BYTES,
	appendProof,
	checkFileHashChain,
	decodeFile,
	encodeFile,
	fileLastProof,
	fileProofAt,
	newFile,
	replaceProofAt,
	validateFile
} from '../../src/proof/file';
import { ProofErrorCode } from '../../src/proof/errors';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { readTestdata } from '../helpers';

const load = (name: string): Buffer =>
	Buffer.from(readTestdata(name).trim(), 'hex');

const throwsCode =
	(code: TapErrorCode) =>
	(e: unknown): boolean =>
		isTapError(e, code);

describe('proof file', () => {
	it('uses Go limits', () => {
		expect(FILE_MAX_NUM_PROOFS).to.equal(420000);
		expect(FILE_MAX_PROOF_SIZE_BYTES).to.equal(128 * 1024 * 1024);
		expect(FILE_MAX_SIZE_BYTES).to.equal(500 * 1024 * 1024);
	});

	it('appends proofs and builds the same file as newFile', () => {
		const f = decodeFile(load('proof-file.hex'));
		const proofs = f.proofs.map((p) => decodeProof(p.proofBytes));
		const built = newFile(0);
		expect(() => validateFile(built))
			.to.throw()
			.that.satisfies(throwsCode(ProofErrorCode.FileEmpty));
		for (const p of proofs) appendProof(built, p);
		expect(encodeFile(built).equals(encodeFile(f))).to.be.true;
		expect(encodeProof(fileLastProof(built))).to.deep.equal(
			f.proofs[f.proofs.length - 1].proofBytes
		);
	});

	it('replaces a proof and re-links the hash chain', () => {
		const f = decodeFile(load('proof-file.hex'));
		const replacement = decodeProof(load('proof.hex'));
		const before = f.proofs.map((p) => p.hash);
		replaceProofAt(f, 0, replacement);
		checkFileHashChain(f);
		expect(encodeProof(fileProofAt(f, 0))).to.deep.equal(
			encodeProof(replacement)
		);
		f.proofs.forEach((p, i) => expect(p.hash.equals(before[i])).to.be.false);
		expect(() => fileProofAt(f, f.proofs.length))
			.to.throw()
			.that.satisfies(throwsCode(ProofErrorCode.FileIndexOutOfRange));
	});

	it('rejects appending to a file of an unknown version', () => {
		const f = newFile(1);
		expect(() => appendProof(f, decodeProof(load('proof.hex'))))
			.to.throw()
			.that.satisfies(throwsCode(ProofErrorCode.UnknownFileVersion));
	});
});
