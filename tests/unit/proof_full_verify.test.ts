import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { ProofErrorCode } from '../../src/proof/errors';
import { decodeProof, encodeProof, type Proof } from '../../src/proof/proof';
import { txid } from '../../src/proof/tx';
import { decodeFile } from '../../src/proof/file';
import {
	verifyFileIntegrity,
	verifyProofIntegrity,
	type VerifierContext
} from '../../src/proof/verifier';
import {
	createOwnershipProofAsset,
	verifyFile,
	verifyOwnership,
	verifyProof
} from '../../src/proof/verify';
import { Engine, VmErrorCode } from '../../src/vm';
import { newInputSet } from '../../src/tapscript';
import { assetId } from '../../src/asset/commitment';
import type { Asset } from '../../src/asset/types';
import { hex, readTestdata } from '../helpers';

// Accepts every header, merkle proof and group key, as Go's MockVerifierCtx,
// with a chain lookup like Go's MockChainLookup for the VM.
const acceptAll: VerifierContext = {
	headerVerifier: async () => undefined,
	merkleVerifier: async () => undefined,
	groupVerifier: async () => undefined,
	chainLookup: {
		currentHeight: async () => 1,
		txBlockHeight: async () => 1,
		meanBlockTimestamp: async () => Math.floor(Date.now() / 1000)
	}
};

const hexFile = (name: string): Buffer => hex(readTestdata(name).trim());

const expectCode = async (
	pr: Promise<unknown>,
	code: string
): Promise<void> => {
	try {
		await pr;
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code, String(e)).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const fileProofs = (): Proof[] =>
	decodeFile(hexFile('proof-file.hex')).proofs.map((hp) =>
		decodeProof(hp.proofBytes)
	);

const flipLastByte = (b: Buffer): Buffer => {
	const c = Buffer.from(b);
	c[c.length - 1] ^= 0x01;
	return c;
};

describe('full proof verification (step 8)', () => {
	it('verifyFile passes for proof-file.hex', async () => {
		const f = decodeFile(hexFile('proof-file.hex'));
		const snap = await verifyFile(f, acceptAll);
		const last = decodeProof(f.proofs[f.proofs.length - 1].proofBytes);
		expect(snap.asset).to.deep.equal(last.asset);
		expect(snap.outPoint.index).to.equal(last.inclusionProof.outputIndex);
	});

	it('verifyFile rejects proof-file.hex with an unknown version', async () => {
		const f = decodeFile(hexFile('proof-file.hex'));
		await expectCode(
			verifyFile({ ...f, version: 1 }, acceptAll),
			ProofErrorCode.UnknownFileVersion
		);
	});

	it('verifyProof passes for ownership-proof.hex with no prev', async () => {
		const p = decodeProof(hexFile('ownership-proof.hex'));
		expect(p.challengeWitness).to.not.equal(undefined);
		const snap = await verifyProof(p, undefined, acceptAll, {
			skipChainVerification: p.blockHeight === 0
		});
		expect(snap.asset).to.equal(p.asset);
	});

	it('verifyOwnership accepts tapd ownership-proof.hex and returns what it proves', async () => {
		const bytes = hexFile('ownership-proof.hex');
		const p = decodeProof(bytes);
		const snap = await verifyOwnership(bytes, acceptAll);
		expect(snap.asset).to.deep.equal(p.asset);
		expect(snap.outPoint.hash.equals(txid(p.anchorTx))).to.equal(true);
		expect(snap.outPoint.index).to.equal(p.inclusionProof.outputIndex);
		await expectCode(
			verifyOwnership(bytes, { ...acceptAll, challenge: Buffer.alloc(32, 1) }),
			ProofErrorCode.InvalidChallengeWitness
		);
		const { challengeWitness: _w, ...plain } = p;
		await expectCode(
			verifyOwnership(encodeProof(plain), acceptAll),
			ProofErrorCode.MissingChallengeWitness
		);
	});

	it('normalizes an odd challenge key in the ownership asset', () => {
		const p = decodeProof(hexFile('ownership-proof.hex'));
		const challenge = Buffer.alloc(32);
		challenge[31] = 1;
		const { asset } = createOwnershipProofAsset(p.asset, challenge);
		expect(asset.scriptKey.toString('hex')).to.equal(
			'02916fd48212bfcd35c1858e527d783c6b1861a1f870d29f554e0b3f945b27098c'
		);
	});

	it('a tampered challenge witness fails', async () => {
		const p = decodeProof(hexFile('ownership-proof.hex'));
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const w = p.challengeWitness!;
		const tampered: Proof = {
			...p,
			challengeWitness: [flipLastByte(w[0]), ...w.slice(1)]
		};
		// The challenge witness is not part of the integrity checks.
		await verifyProofIntegrity(tampered, acceptAll, {
			skipChainVerification: p.blockHeight === 0
		});
		await expectCode(
			verifyProof(tampered, undefined, acceptAll, {
				skipChainVerification: p.blockHeight === 0
			}),
			ProofErrorCode.InvalidChallengeWitness
		);
	});

	// The transfers in proof-file.hex are splits, so the transfer witness sits
	// on the split root asset. Those are V0 assets, whose commitment covers
	// the witness, so the integrity checks see the flip before the VM does.
	const tamperRootWitness = (p: Proof): Proof => {
		const [w0] = p.asset.prevWitnesses;
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const sc = w0.splitCommitment!;
		const [rw0, ...rws] = sc.rootAsset.prevWitnesses;
		const rootAsset: Asset = {
			...sc.rootAsset,
			prevWitnesses: [
				{
					...rw0,
					txWitness: [flipLastByte(rw0.txWitness[0]), ...rw0.txWitness.slice(1)]
				},
				...rws
			]
		};
		return {
			...p,
			asset: {
				...p.asset,
				prevWitnesses: [{ ...w0, splitCommitment: { ...sc, rootAsset } }]
			}
		};
	};

	it('a challenge witness check without a chain lookup is not a bad witness', async () => {
		const p = decodeProof(hexFile('ownership-proof.hex'));
		await expectCode(
			verifyProof(
				p,
				undefined,
				{ ...acceptAll, chainLookup: undefined },
				{ skipChainVerification: p.blockHeight === 0 }
			),
			VmErrorCode.NoChainLookup
		);
	});

	it('a flipped byte in a transfer witness fails', async () => {
		const [p0, p1] = fileProofs();
		const prev = await verifyProof(p0, undefined, acceptAll);
		await verifyProof(p1, prev, acceptAll);
		await expectCode(
			verifyProof(tamperRootWitness(p1), prev, acceptAll),
			ProofErrorCode.InvalidSplitRootProof
		);
	});

	it('a flipped byte in a transfer witness fails in the VM', async () => {
		const [p0, p1] = fileProofs();
		const tampered = tamperRootWitness(p1);
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const root = tampered.asset.prevWitnesses[0].splitCommitment!.rootAsset;
		const inputs = newInputSet([
			{
				prevId: {
					outPoint: p1.prevOut,
					id: assetId(p0.asset),
					scriptKey: p0.asset.scriptKey
				},
				asset: p0.asset
			}
		]);
		const split = {
			asset: p1.asset,
			outputIndex: p1.inclusionProof.outputIndex
		};
		const opts = {
			chainLookup: acceptAll.chainLookup,
			blockHeight: p1.blockHeight
		};
		const original = p1.asset.prevWitnesses[0].splitCommitment?.rootAsset;
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		await new Engine(original!, [split], inputs, opts).execute();
		await expectCode(
			new Engine(root, [], inputs, opts).execute(),
			VmErrorCode.InvalidTransferWitness
		);
	});

	it('a prev snapshot with another outpoint fails', async () => {
		const [p0, p1] = fileProofs();
		const prev = await verifyProof(p0, undefined, acceptAll);
		await expectCode(
			verifyProof(
				p1,
				{ ...prev, outPoint: { ...prev.outPoint, index: 99 } },
				acceptAll
			),
			ProofErrorCode.PrevOutMismatch
		);
	});

	it('the integrity-only file check still skips step 8', async () => {
		const f = decodeFile(hexFile('proof-file.hex'));
		const proofs = await verifyFileIntegrity(f, acceptAll);
		expect(proofs).to.have.length(f.proofs.length);
	});
});
