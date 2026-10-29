import { expect } from 'chai';
import { decodeProof, encodeProof } from '../../src/proof/proof';
import {
	checkFileHashChain,
	decodeFile,
	encodeFile,
	fileProofs,
	newFile
} from '../../src/proof/file';
import { getDecDisplay } from '../../src/proof/meta';
import { ProofErrorCode } from '../../src/proof/errors';
import { isTapError } from '../../src/errors';
import { readTestdata } from '../helpers';

const load = (name: string): Buffer =>
	Buffer.from(readTestdata(name).trim(), 'hex');

describe('proof hex vectors', () => {
	for (const name of [
		'proof.hex',
		'ownership-proof.hex',
		'proof-invalid-json-meta-reveal.hex'
	]) {
		it(`${name} decodes and round-trips byte for byte`, () => {
			const raw = load(name);
			const p = decodeProof(raw);
			expect(encodeProof(p).equals(raw)).to.be.true;
		});
	}

	it('ownership-proof.hex carries a challenge witness', () => {
		const p = decodeProof(load('ownership-proof.hex'));
		expect(p.challengeWitness).to.not.be.undefined;
		expect(p.challengeWitness?.length).to.be.greaterThan(0);
	});

	it('proof-file.hex decodes, its hash chain holds and it round-trips', () => {
		const raw = load('proof-file.hex');
		const f = decodeFile(raw);
		expect(f.proofs.length).to.be.greaterThan(1);
		checkFileHashChain(f);
		expect(encodeFile(f).equals(raw)).to.be.true;

		const proofs = fileProofs(f);
		proofs.forEach((p, i) => {
			expect(encodeProof(p).equals(f.proofs[i].proofBytes), `proof ${i}`).to.be
				.true;
		});
		expect(encodeFile(newFile(f.version, proofs)).equals(raw)).to.be.true;
	});

	it('rejects proof-file.hex with a broken hash chain', () => {
		const raw = Buffer.from(load('proof-file.hex'));
		raw[raw.length - 1] ^= 1;
		expect(() => decodeFile(raw))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, ProofErrorCode.FileHashChainMismatch)
			);
	});

	it('the decimal display lookup fails on invalid JSON metadata', () => {
		const p = decodeProof(load('proof-invalid-json-meta-reveal.hex'));
		expect(p.metaReveal).to.not.be.undefined;
		expect(() => getDecDisplay(p.metaReveal))
			.to.throw()
			.that.satisfies((e: unknown) =>
				isTapError(e, ProofErrorCode.InvalidJson)
			);
	});
});
