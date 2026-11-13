import { TapError, isTapError, type TapErrorCode } from '../errors';
import { ecc } from '../crypto/keys';
import { ComputedNode } from '../mssmt/node';
import { verifyMerkleProof, type Proof as MerkleProof } from '../mssmt/proof';
import type { Asset, OutPoint, PrevId } from '../asset/types';
import { genesisId } from '../asset/genesis';
import {
	assetCommitmentKey,
	assetLeaf,
	tapCommitmentKey
} from '../asset/commitment';
import {
	ZERO_PREV_ID,
	hasSplitCommitmentWitness,
	isGenesisAsset,
	isTransferRoot,
	validateAsset
} from '../asset/predicates';
import { collectSpenders, collectSTXO } from '../asset/spender';
import { groupPubKeyFromReveal } from '../asset/group-key';
import type { CommitmentProof } from '../commitment/proof';
import {
	isSimilarTapCommitmentVersion,
	type TapCommitment
} from '../commitment/tap-commitment';
import { splitLocatorFromAsset, splitLocatorHash } from '../commitment/split';
import { ProofErrorCode } from './errors';
import { txSpendsPrevOut, type BlockHeader, type MsgTx } from './tx';
import { verifyTxMerkleProof, type TxMerkleProof } from './merkle';
import { metaHash, validateMetaReveal } from './meta';
import {
	TransitionVersion,
	decodeProof,
	proofOutPoint,
	type Proof
} from './proof';
import { checkFileHashChain, validateFile, type File } from './file';
import {
	taprootProofDeriveByAssetExclusion,
	taprootProofDeriveByAssetInclusion,
	taprootProofDeriveByTapscriptProof,
	type ProofCommitmentKeys,
	type TaprootProof
} from './taproot';
import { verifyActivation, type ChainLookup } from './activation';
import type { AssetSnapshot } from './verify';

/**
 * The chain and group checks verification delegates to its caller. They
 * resolve to signal success and reject to fail verification; a rejection is
 * passed through unchanged.
 */
export interface VerifierContext {
	/** Checks that the header is on the best chain at the given height. */
	headerVerifier(header: BlockHeader, height: number): Promise<void>;
	/** Checks the transaction merkle proof. Defaults to {@link defaultMerkleVerifier}. */
	merkleVerifier?(
		tx: MsgTx,
		proof: TxMerkleProof,
		merkleRoot: Buffer
	): Promise<void>;
	/** Checks that a group key (33 bytes) belongs to a known, verified group. */
	groupVerifier(groupKey: Buffer): Promise<void>;
	/**
	 * Chain access, for the activation check of unconfirmed proofs and for
	 * the VM in {@link verifyProof}, which needs it as Go's does.
	 */
	chainLookup?: ChainLookup;
	/**
	 * Height from which the activation rules apply. Unset turns them off; see
	 * {@link ACTIVATION_HEIGHTS} for the network values.
	 */
	activationHeight?: number;
	/**
	 * Verifies the proof file of an additional input, resolving to its last
	 * snapshot. Defaults to a full verifyFile under this context. Supply it
	 * only for files whose earlier full verification the caller can vouch for.
	 */
	fileVerifier?(f: File): Promise<AssetSnapshot>;
}

export interface IntegrityOptions {
	/** Skip the header and merkle checks, for a proof that is not confirmed yet. */
	skipChainVerification?: boolean;
}

export interface FileIntegrityOptions {
	/** Skip the header and merkle checks of the last proof only. */
	skipChainVerificationForFinalProof?: boolean;
}

/** Checks the merkle proof against the header's merkle root. */
export const defaultMerkleVerifier = async (
	tx: MsgTx,
	proof: TxMerkleProof,
	merkleRoot: Buffer
): Promise<void> => {
	if (!verifyTxMerkleProof(proof, tx, merkleRoot)) {
		throw new TapError(ProofErrorCode.InvalidTxMerkleProof);
	}
};

const sameOutPoint = (a: OutPoint, b: OutPoint): boolean =>
	a.index === b.index && a.hash.equals(b.hash);

const isP2TR = (pkScript: Buffer): boolean =>
	pkScript.length === 34 && pkScript[0] === 0x51 && pkScript[1] === 0x20;

/** The output key of the P2TR output at `index`, in the form the derive helpers return. */
const extractTaprootKey = (tx: MsgTx, index: number): Buffer => {
	const out = tx.txOut[index];
	if (!out) {
		throw new TapError(
			ProofErrorCode.InvalidTaprootOutput,
			`invalid output index ${index}`
		);
	}
	if (!isP2TR(out.pkScript)) {
		throw new TapError(
			ProofErrorCode.InvalidTaprootOutput,
			`output ${index} is not P2TR`
		);
	}
	return Buffer.concat([Buffer.from([0x02]), out.pkScript.subarray(2)]);
};

/**
 * Checks a taproot proof against the anchor output it names. An inclusion
 * proof, or an exclusion proof of an output that holds assets, returns the
 * tap commitment it derives. A tapscript exclusion proof returns undefined.
 * A key mismatch or a bad output throws `failCode`; an error from deriving
 * the commitment, such as an unknown tap commitment version, keeps its code.
 */
const verifyTaprootProof = (
	anchor: MsgTx,
	proof: TaprootProof,
	a: Asset,
	inclusion: boolean,
	failCode: TapErrorCode
): TapCommitment | undefined => {
	if (proof.internalKey.length !== 33 || !ecc.isPoint(proof.internalKey)) {
		throw new TapError(
			ProofErrorCode.InvalidTaprootOutput,
			'taproot proof has an invalid internal key'
		);
	}
	let expected: Buffer;
	try {
		expected = extractTaprootKey(anchor, proof.outputIndex);
	} catch (e) {
		if (isTapError(e)) throw new TapError(failCode, e.message);
		throw e;
	}

	const cp = proof.commitmentProof;
	let derived: ProofCommitmentKeys;
	if (inclusion) {
		derived = taprootProofDeriveByAssetInclusion(proof, a);
	} else if (cp) {
		derived = taprootProofDeriveByAssetExclusion(
			proof,
			assetCommitmentKey(a),
			tapCommitmentKey(a)
		);
	} else {
		if (taprootProofDeriveByTapscriptProof(proof).equals(expected)) {
			return undefined;
		}
		throw new TapError(
			failCode,
			`tapscript proof does not derive output ${proof.outputIndex}`
		);
	}

	const match = derived.get(expected.toString('hex'));
	if (match) return match;
	throw new TapError(
		failCode,
		`derived keys do not match output ${proof.outputIndex}`
	);
};

/**
 * Combines the anchor fields of `base` with the commitment proof of one STXO
 * or spender leaf.
 */
const makeLeafProof = (
	base: TaprootProof,
	leaf: CommitmentProof
): TaprootProof => ({
	outputIndex: base.outputIndex,
	internalKey: base.internalKey,
	commitmentProof: {
		proof: leaf,
		tapSiblingPreimage: base.commitmentProof?.tapSiblingPreimage,
		stxoProofs: new Map(),
		spenderProofs: new Map(),
		unknownOddTypes: []
	},
	tapscriptProof: base.tapscriptProof,
	unknownOddTypes: base.unknownOddTypes
});

const assetsByScriptKey = (assets: Asset[]): Map<string, Asset> =>
	new Map(assets.map((a) => [a.scriptKey.toString('hex'), a]));

/**
 * Verifies the STXO proofs of `base`, removing each proven key from the
 * expected set of its output and dropping an output once it is covered.
 */
const verifyStxoProofSet = (
	anchor: MsgTx,
	base: TaprootProof,
	stxos: Map<string, Asset>,
	expected: Map<number, Set<string>>,
	inclusion: boolean
): void => {
	const cp = base.commitmentProof;
	if (!cp) {
		throw new TapError(
			ProofErrorCode.InvalidStxoProof,
			'missing commitment proof'
		);
	}
	for (const [key, leafProof] of cp.stxoProofs) {
		const stxo = stxos.get(key);
		if (!stxo) {
			throw new TapError(
				ProofErrorCode.InvalidStxoProof,
				`missing STXO asset for key ${key}`
			);
		}
		verifyTaprootProof(
			anchor,
			makeLeafProof(base, leafProof),
			stxo,
			inclusion,
			ProofErrorCode.InvalidStxoProof
		);
		const keys = expected.get(base.outputIndex);
		if (keys) {
			keys.delete(key);
			if (keys.size === 0) expected.delete(base.outputIndex);
		}
	}
};

/** Every input the transfer root spends has its STXO in the root's output. */
const verifyStxoInclusion = (
	anchor: MsgTx,
	rootProof: TaprootProof,
	root: Asset
): void => {
	const stxos = assetsByScriptKey(collectSTXO(root));
	const expected = new Map([[rootProof.outputIndex, new Set(stxos.keys())]]);
	verifyStxoProofSet(anchor, rootProof, stxos, expected, true);
	if (expected.size > 0) {
		throw new TapError(
			ProofErrorCode.StxoInputProofMissing,
			'missing STXO inclusion proof'
		);
	}
};

/**
 * The root's output names the root as the spender of each input. Spender
 * proofs are optional, but once present they must cover every input.
 */
const verifySpenderInclusion = (
	anchor: MsgTx,
	rootProof: TaprootProof,
	root: Asset
): void => {
	const proofs = rootProof.commitmentProof?.spenderProofs;
	if (!proofs || proofs.size === 0) return;
	const spenders = assetsByScriptKey(collectSpenders(root));
	for (const [key, leafProof] of proofs) {
		const spender = spenders.get(key);
		if (!spender) {
			throw new TapError(
				ProofErrorCode.InvalidSpenderProof,
				`missing spender asset for key ${key}`
			);
		}
		verifyTaprootProof(
			anchor,
			makeLeafProof(rootProof, leafProof),
			spender,
			true,
			ProofErrorCode.InvalidSpenderProof
		);
		spenders.delete(key);
	}
	if (spenders.size > 0) {
		throw new TapError(ProofErrorCode.SpenderProofMissing);
	}
};

/** Every STXO of the root is excluded from each of the given P2TR outputs. */
const verifyStxoExclusion = (
	anchor: MsgTx,
	root: Asset,
	proofs: TaprootProof[],
	outputs: Set<number>
): void => {
	const stxos = assetsByScriptKey(collectSTXO(root));
	const expected = new Map<number, Set<string>>();
	for (const idx of outputs) expected.set(idx, new Set(stxos.keys()));
	for (const p of proofs) {
		if (p.tapscriptProof) {
			expected.delete(p.outputIndex);
			continue;
		}
		verifyStxoProofSet(anchor, p, stxos, expected, false);
	}
	if (expected.size > 0) {
		throw new TapError(
			ProofErrorCode.StxoInputProofMissing,
			'missing STXO exclusion proofs'
		);
	}
};

const splitRootWitnesses = (a: Asset): Asset['prevWitnesses'] =>
	a.prevWitnesses[0].splitCommitment?.rootAsset.prevWitnesses ?? [];

const isV1 = (p: Proof): boolean => p.version === TransitionVersion.V1;

const splitRootAsset = (p: Proof): Asset => {
	const sc = p.asset.prevWitnesses[0]?.splitCommitment;
	if (!sc) throw new TapError(ProofErrorCode.MissingSplitRootProof);
	return sc.rootAsset;
};

const hasStxoProofs = (p?: TaprootProof): boolean =>
	(p?.commitmentProof?.stxoProofs.size ?? 0) > 0;

const verifyInclusionProof = (p: Proof): TapCommitment => {
	const c = verifyTaprootProof(
		p.anchorTx,
		p.inclusionProof,
		p.asset,
		true,
		ProofErrorCode.InvalidInclusionProof
	);
	if (!c) throw new TapError(ProofErrorCode.InvalidInclusionProof);
	const root = isTransferRoot(p.asset);
	const has = hasStxoProofs(p.inclusionProof);
	if (isV1(p) && root && !has) {
		throw new TapError(
			ProofErrorCode.StxoInputProofMissing,
			'missing STXO proofs'
		);
	}
	if (!root) return c;
	if (has) verifyStxoInclusion(p.anchorTx, p.inclusionProof, p.asset);
	verifySpenderInclusion(p.anchorTx, p.inclusionProof, p.asset);
	return c;
};

const verifySplitRootProof = (p: Proof): void => {
	const srp = p.splitRootProof;
	if (!srp) throw new TapError(ProofErrorCode.MissingSplitRootProof);
	const root = splitRootAsset(p);
	verifyTaprootProof(
		p.anchorTx,
		srp,
		root,
		true,
		ProofErrorCode.InvalidSplitRootProof
	);
	if (hasStxoProofs(srp)) verifyStxoInclusion(p.anchorTx, srp, root);
	verifySpenderInclusion(p.anchorTx, srp, root);
};

/**
 * Verifies the root locator proof: the root asset itself, as the canonical
 * split asset with a zero prev ID anchored at the root's output, sits in its
 * own split commitment tree. Lock times are taken from the root, as the VM
 * does for every split leaf.
 */
const verifyRootLocatorProof = (p: Proof): void => {
	const locatorProof: MerkleProof | undefined = p.rootLocatorProof;
	if (!locatorProof) return;
	let root: Asset;
	let outputIndex: number;
	if (hasSplitCommitmentWitness(p.asset)) {
		if (!p.splitRootProof)
			throw new TapError(ProofErrorCode.MissingSplitRootProof);
		root = splitRootAsset(p);
		outputIndex = p.splitRootProof.outputIndex;
	} else {
		root = p.asset;
		outputIndex = p.inclusionProof.outputIndex;
	}
	const scr = root.splitCommitmentRoot;
	if (!scr) {
		throw new TapError(
			ProofErrorCode.InvalidRootLocatorProof,
			'root asset has no split commitment root'
		);
	}
	const prevId: PrevId = { ...ZERO_PREV_ID };
	const leafAsset: Asset = {
		...root,
		splitCommitmentRoot: undefined,
		prevWitnesses: [{ prevId, txWitness: [] }]
	};
	const key = splitLocatorHash(splitLocatorFromAsset(root, outputIndex));
	const rootNode = new ComputedNode(scr.hash, scr.sum);
	if (!verifyMerkleProof(key, assetLeaf(leafAsset), locatorProof, rootNode)) {
		throw new TapError(ProofErrorCode.InvalidRootLocatorProof);
	}
};

const p2trOutputsExcept = (tx: MsgTx, skip: number): Set<number> => {
	const s = new Set<number>();
	tx.txOut.forEach((o, i) => {
		if (i !== skip && isP2TR(o.pkScript)) s.add(i);
	});
	return s;
};

const assertVersionConsistency = (versions: number[]): number => {
	const first = versions[0];
	for (const v of versions) {
		if (!isSimilarTapCommitmentVersion(first, v)) {
			throw new TapError(ProofErrorCode.MixedCommitmentVersions);
		}
	}
	return first;
};

const verifySplitRootExclusionProofs = (p: Proof): void => {
	const rootIdx = (p.splitRootProof as TaprootProof).outputIndex;
	const outputs = p2trOutputsExcept(p.anchorTx, rootIdx);
	const proofs: TaprootProof[] = [];
	if (p.inclusionProof.outputIndex !== rootIdx) proofs.push(p.inclusionProof);
	for (const e of p.exclusionProofs) {
		if (e.outputIndex !== rootIdx) proofs.push(e);
	}
	verifyStxoExclusion(p.anchorTx, splitRootAsset(p), proofs, outputs);
};

/** Returns the commitment version shared by the excluded outputs, if any hold assets. */
const verifyExclusionProofs = (p: Proof): number | undefined => {
	const outputs = p2trOutputsExcept(p.anchorTx, p.inclusionProof.outputIndex);
	if (outputs.size === 0) return undefined;

	const remaining = new Set(outputs);
	const versions: number[] = [];
	for (const e of p.exclusionProofs) {
		const c = verifyTaprootProof(
			p.anchorTx,
			e,
			p.asset,
			false,
			ProofErrorCode.InvalidExclusionProof
		);
		remaining.delete(e.outputIndex);
		if (c) versions.push(c.version);
	}
	if (remaining.size > 0) {
		throw new TapError(
			ProofErrorCode.MissingExclusionProof,
			`missing exclusion proofs for outputs ${[...remaining].join(', ')}`
		);
	}
	if (versions.length === 0) return undefined;

	if (hasSplitCommitmentWitness(p.asset)) {
		if (hasStxoProofs(p.splitRootProof)) verifySplitRootExclusionProofs(p);
		return assertVersionConsistency(versions);
	}

	const root = isTransferRoot(p.asset);
	const has = hasStxoProofs(p.exclusionProofs[0]);
	if (isV1(p) && root && !has) {
		throw new TapError(
			ProofErrorCode.StxoInputProofMissing,
			'missing STXO exclusion proofs'
		);
	}
	if (!root || !has) return assertVersionConsistency(versions);
	verifyStxoExclusion(p.anchorTx, p.asset, p.exclusionProofs, outputs);
	return assertVersionConsistency(versions);
};

/** Steps 2 to 4: inclusion, split root, root locator and exclusion proofs. */
const verifyProofs = (p: Proof): TapCommitment => {
	validateAsset(p.asset);
	const c = verifyInclusionProof(p);
	if (hasSplitCommitmentWitness(p.asset)) {
		if (!p.splitRootProof)
			throw new TapError(ProofErrorCode.MissingSplitRootProof);
		verifySplitRootProof(p);
	}
	verifyRootLocatorProof(p);
	const exclusionVersion = verifyExclusionProofs(p);
	if (
		exclusionVersion !== undefined &&
		!isSimilarTapCommitmentVersion(c.version, exclusionVersion)
	) {
		throw new TapError(
			ProofErrorCode.MixedCommitmentVersions,
			`inclusion ${c.version}, exclusion ${exclusionVersion}`
		);
	}
	return c;
};

/**
 * The anchor transaction spends every input the asset's witnesses name. A
 * split asset spends through the witnesses of its root.
 */
const verifyAnchorInputs = (anchor: MsgTx, a: Asset): void => {
	const witnesses = hasSplitCommitmentWitness(a)
		? splitRootWitnesses(a)
		: a.prevWitnesses;
	witnesses.forEach((w, idx) => {
		if (!w.prevId) {
			throw new TapError(
				ProofErrorCode.AnchorInputNotSpent,
				`input witness ${idx} has no previous ID`
			);
		}
		if (!txSpendsPrevOut(anchor, w.prevId.outPoint)) {
			throw new TapError(
				ProofErrorCode.AnchorInputNotSpent,
				`anchor transaction does not spend input ${idx}`
			);
		}
	});
};

const verifyGenesisReveal = (p: Proof): void => {
	const reveal = p.genesisReveal;
	if (!reveal) throw new TapError(ProofErrorCode.GenesisRevealRequired);

	// Issued metadata that external tools mangled before committing to it,
	// most often hex-encoded JSON, still verifies: only minting rejects it.
	if (p.metaReveal) {
		try {
			validateMetaReveal(p.metaReveal);
		} catch (e) {
			if (!isTapError(e, ProofErrorCode.InvalidJson)) throw e;
		}
	}
	if (!sameOutPoint(reveal.firstPrevOut, p.prevOut)) {
		throw new TapError(ProofErrorCode.GenesisRevealPrevOutMismatch);
	}
	const zero = Buffer.alloc(32);
	if (!p.metaReveal && !reveal.metaHash.equals(zero)) {
		throw new TapError(ProofErrorCode.GenesisRevealMetaRevealRequired);
	}
	const proofMeta = p.metaReveal ? metaHash(p.metaReveal) : zero;
	if (!reveal.metaHash.equals(proofMeta)) {
		throw new TapError(ProofErrorCode.GenesisRevealMetaHashMismatch);
	}
	if (reveal.outputIndex !== p.inclusionProof.outputIndex) {
		throw new TapError(ProofErrorCode.GenesisRevealOutputIndexMismatch);
	}
	if (!genesisId(reveal).equals(genesisId(p.asset.genesis))) {
		throw new TapError(ProofErrorCode.GenesisRevealAssetIdMismatch);
	}
};

const verifyKnownGroupKey = async (
	p: Proof,
	ctx: VerifierContext
): Promise<void> => {
	const groupKey = (p.asset.groupKey as { groupPubKey: Buffer }).groupPubKey;
	try {
		await ctx.groupVerifier(groupKey);
	} catch (e) {
		throw new TapError(
			ProofErrorCode.GroupKeyUnknown,
			e instanceof Error ? e.message : String(e)
		);
	}
};

const verifyGroupKeyReveal = (p: Proof): void => {
	const groupKey = (p.asset.groupKey as { groupPubKey: Buffer }).groupPubKey;
	const reveal = p.groupKeyReveal;
	if (!reveal) throw new TapError(ProofErrorCode.GroupKeyRevealMismatch);
	const derived = groupPubKeyFromReveal(reveal, genesisId(p.asset.genesis));
	if (!derived.equals(groupKey)) {
		throw new TapError(ProofErrorCode.GroupKeyRevealMismatch);
	}
};

/**
 * Verifies everything about a proof that does not need the previous asset
 * state: steps 0 to 7 of the proof verification in the BIP, as Go's
 * VerifyProofIntegrity. Step 8, the state transition and challenge witness
 * checks, is not run here; {@link verifyProof} runs all of it. Returns the
 * tap commitment the inclusion proof derives.
 */
export const verifyProofIntegrity = async (
	p: Proof,
	ctx: VerifierContext,
	opts: IntegrityOptions = {}
): Promise<TapCommitment> => {
	const skipChain = opts.skipChainVerification ?? false;

	// 0. Version, and the activation rules when they apply.
	if (
		p.version !== TransitionVersion.V0 &&
		p.version !== TransitionVersion.V1
	) {
		throw new TapError(ProofErrorCode.UnknownVersion, `version ${p.version}`);
	}
	await verifyActivation(p, ctx.activationHeight, ctx.chainLookup, skipChain);

	validateAsset(p.asset);

	// 1. The anchor transaction spends the previous outpoint and every input
	// the asset witnesses name, and is in a block on the chain. Genesis
	// witnesses reference the zero prev ID, so only the outpoint applies.
	if (!txSpendsPrevOut(p.anchorTx, p.prevOut)) {
		throw new TapError(ProofErrorCode.PrevOutNotSpent);
	}
	if (!isGenesisAsset(p.asset)) verifyAnchorInputs(p.anchorTx, p.asset);
	if (!skipChain) {
		await ctx.headerVerifier(p.blockHeader, p.blockHeight);
		const merkleVerifier = ctx.merkleVerifier ?? defaultMerkleVerifier;
		await merkleVerifier(p.anchorTx, p.txMerkleProof, p.blockHeader.merkleRoot);
	}

	// 2 to 4. Inclusion, split root, root locator and exclusion proofs.
	const tapCommitment = verifyProofs(p);

	// 5. A genesis asset reveals its genesis and meta; nothing else may.
	const genesis = isGenesisAsset(p.asset);
	if (!genesis && p.genesisReveal) {
		throw new TapError(ProofErrorCode.NonGenesisAssetWithGenesisReveal);
	}
	if (!genesis && p.metaReveal) {
		throw new TapError(ProofErrorCode.NonGenesisAssetWithMetaReveal);
	}
	if (genesis) verifyGenesisReveal(p);

	// 6. A group anchor reveals its group key; a reissuance must be into a
	// known group.
	const hasGroupKey = p.asset.groupKey !== undefined;
	const hasReveal = p.groupKeyReveal !== undefined;
	if (!genesis && hasReveal) {
		throw new TapError(ProofErrorCode.NonGenesisAssetWithGroupKeyReveal);
	}
	if (genesis && !hasGroupKey && hasReveal) {
		throw new TapError(ProofErrorCode.GroupKeyRequired);
	}
	if (genesis && hasGroupKey) {
		if (hasReveal) verifyGroupKeyReveal(p);
		else await verifyKnownGroupKey(p, ctx);
	}

	// 7. A transfer of a grouped asset must be of a known group.
	if (!genesis && hasGroupKey) await verifyKnownGroupKey(p, ctx);

	return tapCommitment;
};

/**
 * Verifies the integrity of every proof in a file: the hash chain, each
 * proof's integrity checks, and that each proof spends the outpoint of the
 * one before it (Go's step 1b). Like {@link verifyProofIntegrity}, this does
 * not run the state transition checks; {@link verifyFile} does. Returns the
 * decoded proofs.
 */
export const verifyFileIntegrity = async (
	f: File,
	ctx: VerifierContext,
	opts: FileIntegrityOptions = {}
): Promise<Proof[]> => {
	validateFile(f);
	checkFileHashChain(f);
	const proofs: Proof[] = [];
	let prev: Proof | undefined;
	for (let i = 0; i < f.proofs.length; i++) {
		const p = decodeProof(f.proofs[i].proofBytes);
		const last = i === f.proofs.length - 1;
		await verifyProofIntegrity(p, ctx, {
			skipChainVerification: last && opts.skipChainVerificationForFinalProof
		});
		if (prev && !sameOutPoint(p.prevOut, proofOutPoint(prev))) {
			throw new TapError(
				ProofErrorCode.PrevOutMismatch,
				`proof ${i} does not spend proof ${i - 1}`
			);
		}
		proofs.push(p);
		prev = p;
	}
	return proofs;
};
