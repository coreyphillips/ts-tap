import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { FullTree } from '../../src/mssmt/tree';
import type { Asset } from '../../src/asset/types';
import { ZERO_PREV_ID } from '../../src/asset/predicates';
import { CommitmentErrorCode } from '../../src/commitment/errors';
import type { CommitmentProof } from '../../src/commitment/proof';
import {
	splitCommitmentLeaf,
	splitLocatorFromAsset,
	splitLocatorHash
} from '../../src/commitment/split';
import { assetLeaf, tapCommitmentKey } from '../../src/asset/commitment';
import { collectSpenders, collectSTXO } from '../../src/asset/spender';
import { ProofErrorCode } from '../../src/proof/errors';
import { decodeProof, encodeProof, type Proof } from '../../src/proof/proof';
import { decodeFile } from '../../src/proof/file';
import { checkActivationEvidence } from '../../src/proof/activation';
import {
	verifyFileIntegrity,
	verifyProofIntegrity,
	type VerifierContext
} from '../../src/proof/verifier';
import { hex, loadVectors, readTestdata } from '../helpers';

// Accepts every header, merkle proof and group key, as Go's MockVerifierCtx.
const acceptAll: VerifierContext = {
	headerVerifier: async () => undefined,
	merkleVerifier: async () => undefined,
	groupVerifier: async () => undefined
};

// Checks merkle proofs for real; the headers are not on any chain we have.
const realMerkle: VerifierContext = {
	headerVerifier: async () => undefined,
	groupVerifier: async () => undefined
};

const hexFile = (name: string): Buffer => hex(readTestdata(name).trim());

interface Case {
	comment: string;
	expected: string;
}

const regtest = (): Case[] =>
	loadVectors('proof_tlv_encoding_regtest.json').valid_test_cases;

const regtestProof = (comment: string): Proof => {
	const c = regtest().find((v) => v.comment === comment);
	if (!c) throw new Error(`no regtest case ${comment}`);
	return decodeProof(hex(c.expected));
};

// An unconfirmed proof claims height 0 and carries no usable header.
const chainOpts = (p: Proof): { skipChainVerification: boolean } => ({
	skipChainVerification: p.blockHeight === 0
});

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

const ROOT = 'valid regtest proof for split root';
const SPLIT = 'valid regtest split proof';
const GENESIS = 'valid regtest proof file index 0';
const CONFIRMED_SPLIT = 'valid regtest proof file index 1';

describe('proof integrity verification', function () {
	this.timeout(20_000);

	describe('vectors', () => {
		it('proof.hex passes with chain verification skipped', async () => {
			const p = decodeProof(hexFile('proof.hex'));
			await verifyProofIntegrity(p, acceptAll, { skipChainVerification: true });
		});

		it('ownership-proof.hex passes', async () => {
			const p = decodeProof(hexFile('ownership-proof.hex'));
			await verifyProofIntegrity(p, realMerkle, chainOpts(p));
		});

		it('every proof in proof-file.hex passes', async () => {
			const f = decodeFile(hexFile('proof-file.hex'));
			expect(f.proofs.length).to.be.greaterThan(0);
			for (const hp of f.proofs) {
				const p = decodeProof(hp.proofBytes);
				await verifyProofIntegrity(p, realMerkle, chainOpts(p));
			}
		});

		it('verifyFileIntegrity passes for proof-file.hex', async () => {
			const f = decodeFile(hexFile('proof-file.hex'));
			const proofs = await verifyFileIntegrity(f, realMerkle);
			expect(proofs).to.have.length(f.proofs.length);
		});

		it('verifyFileIntegrity rejects an empty or unknown version file', async () => {
			const f = decodeFile(hexFile('proof-file.hex'));
			await expectCode(
				verifyFileIntegrity({ ...f, proofs: [] }, realMerkle),
				ProofErrorCode.FileEmpty
			);
			await expectCode(
				verifyFileIntegrity({ ...f, version: 1 }, realMerkle),
				ProofErrorCode.UnknownFileVersion
			);
		});

		for (const c of regtest()) {
			it(`regtest: ${c.comment}`, async () => {
				const p = decodeProof(hex(c.expected));
				await verifyProofIntegrity(p, realMerkle, chainOpts(p));
			});
		}

		// Go wrote these only after Verify passed on them, against mock
		// header and merkle verifiers.
		const generated: Case[] = loadVectors(
			'proof_tlv_encoding_generated.json'
		).valid_test_cases;
		for (const c of generated) {
			it(`generated: ${c.comment}`, async () => {
				await verifyProofIntegrity(decodeProof(hex(c.expected)), acceptAll);
			});
		}
	});

	describe('tampering', () => {
		it('a changed asset amount fails the inclusion proof', async () => {
			const p = regtestProof(ROOT);
			p.asset.amount += 1n;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidInclusionProof
			);
		});

		it('a split commitment added to a signed witness fails inclusion', async () => {
			const p = regtestProof(ROOT);
			p.asset.prevWitnesses[0].splitCommitment =
				regtestProof(SPLIT).asset.prevWitnesses[0].splitCommitment;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidInclusionProof
			);
		});

		it('a changed exclusion proof output index fails', async () => {
			const p = regtestProof(ROOT);
			expect(p.exclusionProofs.length).to.be.greaterThan(0);
			p.exclusionProofs[0].outputIndex = p.inclusionProof.outputIndex;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidExclusionProof
			);
		});

		it('a dropped exclusion proof leaves an output unproven', async () => {
			const p = regtestProof(ROOT);
			p.exclusionProofs = [];
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.MissingExclusionProof
			);
		});

		it('a changed merkle proof node fails the merkle check', async () => {
			const p = regtestProof(GENESIS);
			expect(p.blockHeight).to.be.greaterThan(0);
			expect(p.txMerkleProof.nodes.length).to.be.greaterThan(0);
			const node = Buffer.from(p.txMerkleProof.nodes[0]);
			node[0] ^= 1;
			p.txMerkleProof.nodes[0] = node;
			await expectCode(
				verifyProofIntegrity(p, realMerkle),
				ProofErrorCode.InvalidTxMerkleProof
			);
		});

		it('changed meta reveal data fails the meta hash check', async () => {
			const p = regtestProof(GENESIS);
			expect(p.metaReveal).to.not.equal(undefined);
			const m = p.metaReveal as NonNullable<Proof['metaReveal']>;
			const data = Buffer.from(m.data);
			data[data.length - 1] ^= 1;
			m.data = data;
			await expectCode(
				verifyProofIntegrity(p, realMerkle),
				ProofErrorCode.GenesisRevealMetaHashMismatch
			);
		});

		it('an unknown tap commitment version fails on verify and on decode', async () => {
			const p = decodeProof(hexFile('proof.hex'));
			const cp = p.inclusionProof.commitmentProof;
			if (!cp) throw new Error('no commitment proof');
			cp.proof.taprootAssetProof.version = 3;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, { skipChainVerification: true }),
				CommitmentErrorCode.InvalidTapCommitmentVersion
			);
			expect(() => decodeProof(encodeProof(p)))
				.to.throw(TapError)
				.with.property('code', CommitmentErrorCode.InvalidTapCommitmentVersion);
		});

		it('an unknown proof version fails', async () => {
			const p = decodeProof(hexFile('proof.hex'));
			p.version = 2;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, { skipChainVerification: true }),
				ProofErrorCode.UnknownVersion
			);
		});

		it('a transfer proof relabelled V1 without STXO proofs fails', async () => {
			const p = regtestProof(ROOT);
			const cp = p.inclusionProof.commitmentProof;
			if (!cp) throw new Error('no commitment proof');
			p.version = 1;
			cp.stxoProofs = new Map();
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.StxoInputProofMissing
			);
		});

		it('a rejecting header verifier propagates its error', async () => {
			const p = regtestProof(GENESIS);
			const err = new Error('header not on chain');
			const ctx: VerifierContext = {
				...realMerkle,
				headerVerifier: async () => {
					throw err;
				}
			};
			let caught: unknown;
			try {
				await verifyProofIntegrity(p, ctx);
			} catch (e) {
				caught = e;
			}
			expect(caught).to.equal(err);
		});

		it('a non-genesis proof with a genesis reveal fails', async () => {
			const p = regtestProof(ROOT);
			p.genesisReveal = p.asset.genesis;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.NonGenesisAssetWithGenesisReveal
			);
		});

		it('a file whose proof does not spend the previous one fails', async () => {
			const f = decodeFile(hexFile('proof-file.hex'));
			expect(f.proofs.length).to.be.greaterThan(1);
			const second = decodeProof(f.proofs[1].proofBytes);
			second.prevOut = { hash: Buffer.alloc(32, 7), index: 0 };
			await expectCode(
				verifyProofIntegrity(second, realMerkle),
				ProofErrorCode.PrevOutNotSpent
			);
		});
	});

	describe('root locator proof', () => {
		// The root asset's locator leaf: the root itself as a split asset with
		// a zero prev ID, without its split commitment root.
		const rootLocatorLeaf = (root: Asset): Asset => ({
			...root,
			splitCommitmentRoot: undefined,
			prevWitnesses: [{ prevId: { ...ZERO_PREV_ID }, txWitness: [] }]
		});

		// Rebuilds the regtest split tree from its two leaves and returns the
		// root locator proof, checking the tree against the root's split
		// commitment root first.
		const buildLocatorProof = (): ReturnType<FullTree['merkleProof']> => {
			const rootProof = regtestProof(ROOT);
			const splitProof = regtestProof(SPLIT);
			const root = rootProof.asset;
			const split = splitProof.asset;
			const tree = new FullTree();
			const rootKey = splitLocatorHash(
				splitLocatorFromAsset(root, rootProof.inclusionProof.outputIndex)
			);
			tree.insert(rootKey, assetLeaf(rootLocatorLeaf(root)));
			tree.insert(
				splitLocatorHash(
					splitLocatorFromAsset(split, splitProof.inclusionProof.outputIndex)
				),
				splitCommitmentLeaf({
					...split,
					lockTime: root.lockTime,
					relativeLockTime: root.relativeLockTime
				})
			);
			const scr = root.splitCommitmentRoot;
			if (!scr) throw new Error('root has no split commitment root');
			expect(tree.root().nodeHash().toString('hex')).to.equal(
				scr.hash.toString('hex')
			);
			return tree.merkleProof(rootKey);
		};

		it('verifies on the root asset proof and round-trips', async () => {
			const p = regtestProof(ROOT);
			p.rootLocatorProof = buildLocatorProof();
			const back = decodeProof(encodeProof(p));
			expect(back.rootLocatorProof).to.not.equal(undefined);
			expect(encodeProof(back).equals(encodeProof(p))).to.equal(true);
			await verifyProofIntegrity(back, acceptAll, chainOpts(back));
		});

		it('verifies on the split asset proof', async () => {
			const p = regtestProof(SPLIT);
			p.rootLocatorProof = buildLocatorProof();
			await verifyProofIntegrity(p, acceptAll, chainOpts(p));
		});

		it('a wrong root locator proof fails', async () => {
			const p = regtestProof(ROOT);
			const split = regtestProof(SPLIT).asset;
			const sc = split.prevWitnesses[0].splitCommitment;
			if (!sc) throw new Error('no split commitment');
			p.rootLocatorProof = sc.proof;
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidRootLocatorProof
			);
		});
	});

	describe('STXO and spender proofs', () => {
		// The asset's own commitment proof, pointed at the leaf's tap key so
		// that derivation runs and yields a root the output does not commit to.
		const retargeted = (cp: CommitmentProof, leaf: Asset): CommitmentProof => {
			if (!cp.assetProof) throw new Error('no asset proof');
			return {
				...cp,
				assetProof: { ...cp.assetProof, tapKey: tapCommitmentKey(leaf) }
			};
		};

		it('a present spender proof is verified', async () => {
			const p = regtestProof(ROOT);
			const cp = p.inclusionProof.commitmentProof;
			if (!cp) throw new Error('no commitment proof');
			const [spender] = collectSpenders(p.asset);
			cp.spenderProofs = new Map([
				[spender.scriptKey.toString('hex'), retargeted(cp.proof, spender)]
			]);
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidSpenderProof
			);
		});

		it('spender proofs for a key that spends nothing fail', async () => {
			const p = regtestProof(ROOT);
			const cp = p.inclusionProof.commitmentProof;
			if (!cp) throw new Error('no commitment proof');
			cp.spenderProofs = new Map([
				[p.asset.scriptKey.toString('hex'), cp.proof]
			]);
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidSpenderProof
			);
		});

		it('a present STXO proof is verified', async () => {
			const p = regtestProof(ROOT);
			const cp = p.inclusionProof.commitmentProof;
			if (!cp) throw new Error('no commitment proof');
			const [stxo] = collectSTXO(p.asset);
			cp.stxoProofs = new Map([
				[stxo.scriptKey.toString('hex'), retargeted(cp.proof, stxo)]
			]);
			await expectCode(
				verifyProofIntegrity(p, acceptAll, chainOpts(p)),
				ProofErrorCode.InvalidStxoProof
			);
		});
	});

	describe('group keys', () => {
		const groupAnchor = (): Proof => {
			const c = (
				loadVectors('proof_tlv_encoding_generated.json')
					.valid_test_cases as Case[]
			).find((v) => v.comment === 'normal genesis');
			if (!c) throw new Error('no generated case normal genesis');
			const p = decodeProof(hex(c.expected));
			expect(p.groupKeyReveal).to.not.equal(undefined);
			return p;
		};

		it('a group key reveal that derives another key fails', async () => {
			const p = groupAnchor();
			const r = p.groupKeyReveal as NonNullable<Proof['groupKeyReveal']>;
			if (r.version !== 0) throw new Error('expected a V0 reveal');
			r.rawKey = p.asset.scriptKey;
			await expectCode(
				verifyProofIntegrity(p, acceptAll),
				ProofErrorCode.GroupKeyRevealMismatch
			);
		});

		it('a reissuance goes through the group verifier', async () => {
			const p = groupAnchor();
			p.groupKeyReveal = undefined;
			await verifyProofIntegrity(p, acceptAll);
			const reject: VerifierContext = {
				...acceptAll,
				groupVerifier: async () => {
					throw new Error('unknown group');
				}
			};
			await expectCode(
				verifyProofIntegrity(p, reject),
				ProofErrorCode.GroupKeyUnknown
			);
		});
	});

	describe('activation rules', () => {
		const at = (
			h: number,
			extra: Partial<VerifierContext> = {}
		): VerifierContext => ({
			...realMerkle,
			activationHeight: h,
			...extra
		});

		it('a non-genesis V0 proof at or above the height fails', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			expect(p.version).to.equal(0);
			for (const h of [p.blockHeight, p.blockHeight - 100]) {
				await expectCode(
					verifyProofIntegrity(p, at(h)),
					ProofErrorCode.TransitionV1Required
				);
			}
		});

		it('the same proof below the height passes', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			await verifyProofIntegrity(p, at(p.blockHeight + 1));
		});

		it('a zero height is never exempt', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			p.blockHeight = 0;
			await expectCode(
				verifyProofIntegrity(p, at(1_000_000)),
				ProofErrorCode.TransitionV1Required
			);
		});

		it('genesis proofs are exempt', async () => {
			const p = regtestProof(GENESIS);
			await verifyProofIntegrity(p, at(1));
			expect(checkActivationEvidence(p)).to.equal(undefined);
		});

		it('a V1 split without a root locator proof fails', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			p.version = 1;
			await expectCode(
				verifyProofIntegrity(p, at(1)),
				ProofErrorCode.MissingRootLocatorProof
			);
		});

		const withLocator = (): Proof => {
			const p = regtestProof(CONFIRMED_SPLIT);
			p.version = 1;
			const sc = p.asset.prevWitnesses[0].splitCommitment;
			if (!sc) throw new Error('not a split asset');
			// Presence is all the activation check looks at.
			p.rootLocatorProof = sc.proof;
			return p;
		};

		it('a V1 split asset without its root STXO proofs fails', async () => {
			const p = withLocator();
			const cp = p.splitRootProof?.commitmentProof;
			if (!cp) throw new Error('no split root commitment proof');
			cp.stxoProofs = new Map();
			await expectCode(
				verifyProofIntegrity(p, at(1)),
				ProofErrorCode.MissingSplitStxoProofs
			);
		});

		it('a V1 split asset without spender proofs fails', async () => {
			const p = withLocator();
			const cp = p.splitRootProof?.commitmentProof;
			if (!cp) throw new Error('no split root commitment proof');
			if (cp.stxoProofs.size === 0) {
				cp.stxoProofs = new Map([['02'.padEnd(66, '0'), cp.proof]]);
			}
			cp.spenderProofs = new Map();
			await expectCode(
				verifyProofIntegrity(p, at(1)),
				ProofErrorCode.MissingSpenderProofs
			);
		});

		it('an unconfirmed proof is exempt only while the block after the tip is below the height', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			const opts = { skipChainVerification: true };
			const tip = (h: number): VerifierContext =>
				at(100, {
					chainLookup: {
						currentHeight: async () => h,
						txBlockHeight: async () => 0,
						meanBlockTimestamp: async () => 0
					}
				});
			await verifyProofIntegrity(p, tip(98), opts);
			await expectCode(
				verifyProofIntegrity(p, tip(99), opts),
				ProofErrorCode.TransitionV1Required
			);
			await expectCode(
				verifyProofIntegrity(p, at(100), opts),
				ProofErrorCode.NoChainLookup
			);
		});

		it('no activation height turns the rules off', async () => {
			const p = regtestProof(CONFIRMED_SPLIT);
			p.blockHeight = 0;
			await verifyProofIntegrity(p, realMerkle, {
				skipChainVerification: true
			});
		});
	});
});
