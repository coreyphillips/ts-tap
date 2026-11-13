import { TapError } from '../errors';
import { parseCompressedPubKey } from '../crypto/keys';
import type { Asset, OutPoint } from '../asset/types';
import {
	assetCommitmentKey,
	assetLeaf,
	tapCommitmentKey
} from '../asset/commitment';
import { genesisId } from '../asset/genesis';
import {
	hasSplitCommitmentWitness,
	isAltLeaf,
	isTransferRoot
} from '../asset/predicates';
import { collectSpenders, collectSTXO } from '../asset/spender';
import type { GroupKeyReveal } from '../asset/group-key';
import type { CommitmentProof } from '../commitment/proof';
import type { TapCommitment } from '../commitment/tap-commitment';
import {
	TapscriptPreimageType,
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../commitment/tapscript';
import { ProofErrorCode } from './errors';
import type { File } from './file';
import { newTxMerkleProof, type TxMerkleProof } from './merkle';
import type { MetaReveal } from './meta';
import type { Proof as MssmtProof } from '../mssmt/proof';
import { TransitionVersion, type Proof } from './proof';
import {
	taprootOutputKey,
	type TaprootProof,
	type TapscriptProof
} from './taproot';
import { txid, type BlockHeader, type MsgTx } from './tx';

/**
 * One P2TR output of an anchor transaction as its creator knows it. An output
 * with a commitment holds assets; one without is a BIP 86 output, or commits
 * to its sibling alone. The default exclusion proofs can only describe a
 * single leaf sibling there.
 */
export interface AnchorOutput {
	outputIndex: number;
	/** 33-byte compressed internal key. */
	internalKey: Buffer;
	commitment?: TapCommitment;
	tapscriptSibling?: TapscriptPreimage;
}

/** Where the anchor transaction was confirmed. */
export interface AnchorBlock {
	header: BlockHeader;
	height: number;
	/** The transaction's merkle branch, e.g. from Electrum's get_merkle. */
	txMerkleProof?: TxMerkleProof;
	/** Every transaction of the block, to build the branch from. */
	transactions?: MsgTx[];
	/** Index of the anchor transaction in `transactions`. */
	txIndex?: number;
}

/**
 * A block holding `tx` alone, for building its proofs before it confirms.
 * The header is on no chain, so the proofs only verify with chain checks
 * skipped.
 */
export const placeholderBlock = (tx: MsgTx): AnchorBlock => ({
	header: {
		version: 0,
		prevBlock: Buffer.alloc(32),
		merkleRoot: txid(tx),
		timestamp: 0,
		bits: 0,
		nonce: 0
	},
	height: 0,
	txMerkleProof: { nodes: [], bits: [] }
});

const invalidAnchor = (msg: string): TapError =>
	new TapError(ProofErrorCode.InvalidAnchorOutput, msg);

const isP2TR = (pkScript: Buffer): boolean =>
	pkScript.length === 34 && pkScript[0] === 0x51 && pkScript[1] === 0x20;

const tapscriptProofFor = (o: AnchorOutput): TapscriptProof => {
	const s = o.tapscriptSibling;
	if (!s) return { bip86: true, unknownOddTypes: [] };
	// A lone branch would need its two children, which a preimage does not
	// carry, so only a single leaf can be proven here.
	if (s.type !== TapscriptPreimageType.Leaf) {
		throw new TapError(ProofErrorCode.UnsupportedTapscriptSibling);
	}
	return { tapPreimage1: s, bip86: false, unknownOddTypes: [] };
};

/** The output key (0x02 || x) the described output pays to. */
export const anchorOutputKey = (o: AnchorOutput): Buffer => {
	parseCompressedPubKey(o.internalKey, 'internal key');
	const sibling = o.tapscriptSibling
		? tapscriptPreimageTapHash(o.tapscriptSibling)
		: undefined;
	if (!o.commitment) {
		return taprootOutputKey(o.internalKey, sibling ?? Buffer.alloc(0));
	}
	return taprootOutputKey(o.internalKey, o.commitment.tapscriptRoot(sibling));
};

/**
 * Checks that `outputs` describes every P2TR output of `tx` and nothing else,
 * each with the key it actually pays to. A proof built from a wrong
 * description would fail verification much later, far from the cause.
 */
const describedOutputs = (
	tx: MsgTx,
	outputs: readonly AnchorOutput[]
): Map<number, AnchorOutput> => {
	const byIndex = new Map<number, AnchorOutput>();
	for (const o of outputs) {
		const out = tx.txOut[o.outputIndex];
		if (!out || !isP2TR(out.pkScript)) {
			throw invalidAnchor(`output ${o.outputIndex} is not a P2TR output`);
		}
		if (byIndex.has(o.outputIndex)) {
			throw invalidAnchor(`output ${o.outputIndex} described twice`);
		}
		if (!anchorOutputKey(o).subarray(1).equals(out.pkScript.subarray(2))) {
			throw invalidAnchor(`output ${o.outputIndex} pays to another key`);
		}
		byIndex.set(o.outputIndex, o);
	}
	tx.txOut.forEach((out, i) => {
		if (isP2TR(out.pkScript) && !byIndex.has(i)) {
			throw invalidAnchor(`P2TR output ${i} is not described`);
		}
	});
	return byIndex;
};

const anchorMerkleProof = (b: AnchorBlock): TxMerkleProof => {
	if (b.txMerkleProof) return b.txMerkleProof;
	if (!b.transactions || b.txIndex === undefined) {
		throw new TapError(
			ProofErrorCode.InvalidMerkleProof,
			'anchor block has neither a merkle proof nor its transactions'
		);
	}
	return newTxMerkleProof(b.transactions, b.txIndex);
};

/** The inclusion proof of `asset` in the output that commits to it. */
export const createInclusionProof = (
	asset: Asset,
	o: AnchorOutput
): TaprootProof => {
	if (!o.commitment) {
		throw new TapError(
			ProofErrorCode.AssetNotCommitted,
			'output has no assets'
		);
	}
	const { asset: found, proof } = o.commitment.proof(
		tapCommitmentKey(asset),
		assetCommitmentKey(asset)
	);
	if (!found) throw new TapError(ProofErrorCode.AssetNotCommitted);
	return {
		outputIndex: o.outputIndex,
		internalKey: o.internalKey,
		commitmentProof: {
			proof,
			tapSiblingPreimage: o.tapscriptSibling,
			stxoProofs: new Map(),
			spenderProofs: new Map(),
			unknownOddTypes: []
		},
		unknownOddTypes: []
	};
};

/**
 * Exclusion proofs of `asset` for every P2TR output of `tx` but `skip`: a
 * commitment exclusion proof where the output holds assets, a tapscript
 * proof where it holds none. Outputs holding assets come first, as tapd
 * orders them, because tapd's verifier looks only at the first exclusion
 * proof to decide whether a V1 proof carries STXO exclusion proofs.
 */
export const createExclusionProofs = (
	asset: Asset,
	tx: MsgTx,
	outputs: readonly AnchorOutput[],
	skip: number
): TaprootProof[] => {
	const byIndex = describedOutputs(tx, outputs);
	const proofs: TaprootProof[] = [];
	const ordered = [...byIndex].sort(
		(a, b) => Number(!a[1].commitment) - Number(!b[1].commitment) || a[0] - b[0]
	);
	for (const [idx, o] of ordered) {
		if (idx === skip) continue;
		if (!o.commitment) {
			proofs.push({
				outputIndex: idx,
				internalKey: o.internalKey,
				tapscriptProof: tapscriptProofFor(o),
				unknownOddTypes: []
			});
			continue;
		}
		const { asset: found, proof } = o.commitment.proof(
			tapCommitmentKey(asset),
			assetCommitmentKey(asset)
		);
		if (found) {
			throw invalidAnchor(`asset is also committed in output ${idx}`);
		}
		proofs.push({
			outputIndex: idx,
			internalKey: o.internalKey,
			commitmentProof: {
				proof,
				tapSiblingPreimage: o.tapscriptSibling,
				stxoProofs: new Map(),
				spenderProofs: new Map(),
				unknownOddTypes: []
			},
			unknownOddTypes: []
		});
	}
	return proofs;
};

const requireOutput = (
	byIndex: Map<number, AnchorOutput>,
	idx: number
): AnchorOutput => {
	const o = byIndex.get(idx);
	if (!o) throw invalidAnchor(`output ${idx} is not described`);
	return o;
};

interface BaseParams {
	block: AnchorBlock;
	anchorTx: MsgTx;
	/** Every P2TR output of `anchorTx`. */
	outputs: AnchorOutput[];
	/**
	 * Transition version of the proof. V1 by default, as tapd. A V0 transfer
	 * proof carries no STXO or spender proofs, as tapd's WithNoSTXOProofs.
	 */
	version?: number;
}

const proofVersion = (p: BaseParams): number => {
	const v = p.version ?? TransitionVersion.V1;
	if (v !== TransitionVersion.V0 && v !== TransitionVersion.V1) {
		throw new TapError(ProofErrorCode.UnknownVersion, `version ${v}`);
	}
	return v;
};

const baseProof = (
	p: BaseParams,
	prevOut: OutPoint,
	asset: Asset,
	outputIndex: number,
	exclusionProofs?: TaprootProof[]
): Proof => {
	const byIndex = describedOutputs(p.anchorTx, p.outputs);
	const o = requireOutput(byIndex, outputIndex);
	return {
		version: proofVersion(p),
		prevOut,
		blockHeader: p.block.header,
		blockHeight: p.block.height,
		anchorTx: p.anchorTx,
		txMerkleProof: anchorMerkleProof(p.block),
		asset,
		inclusionProof: createInclusionProof(asset, o),
		exclusionProofs:
			exclusionProofs ??
			createExclusionProofs(asset, p.anchorTx, p.outputs, outputIndex),
		additionalInputs: [],
		altLeaves: o.commitment?.fetchAltLeaves() ?? [],
		unknownOddTypes: []
	};
};

export interface MintProofParams extends BaseParams {
	/** The output holding the minted assets. */
	outputIndex: number;
	/** Meta reveals, keyed by the hex asset ID they belong to. */
	metaReveals?: Map<string, MetaReveal>;
	/**
	 * Group key reveals, keyed by hex asset ID. Only a group anchor needs one;
	 * a reissuance is proven against the known group instead.
	 */
	groupKeyReveals?: Map<string, GroupKeyReveal>;
}

/**
 * The minting proof of every asset in the genesis output, as Go's
 * NewMintingBlobs. The genesis point is the anchor transaction's first input.
 * Each proof reveals the asset's genesis, and its meta and group key when
 * given.
 */
export const createMintingProofs = (p: MintProofParams): Proof[] => {
	const first = p.anchorTx.txIn[0];
	if (!first) throw invalidAnchor('genesis transaction has no inputs');
	const o = requireOutput(
		describedOutputs(p.anchorTx, p.outputs),
		p.outputIndex
	);
	if (!o.commitment) {
		throw new TapError(
			ProofErrorCode.AssetNotCommitted,
			'output has no assets'
		);
	}
	const assets = o.commitment.committedAssets().filter((a) => !isAltLeaf(a));
	if (assets.length === 0) throw new TapError(ProofErrorCode.AssetNotCommitted);

	return assets.map((asset) => {
		const proof = baseProof(p, first.prevOut, asset, p.outputIndex);
		const id = genesisId(asset.genesis).toString('hex');
		proof.genesisReveal = asset.genesis;
		const meta = p.metaReveals?.get(id);
		if (meta) proof.metaReveal = meta;
		const reveal = p.groupKeyReveals?.get(id);
		if (reveal) proof.groupKeyReveal = reveal;
		return proof;
	});
};

export interface TransitionProofParams extends BaseParams {
	/** The asset as it now exists, split commitment witness included. */
	newAsset: Asset;
	/** The output holding `newAsset`. */
	outputIndex: number;
	/** The outpoint the previous proof of this asset ends at. */
	prevOut: OutPoint;
	/** For a split, the output holding the split root asset. */
	rootOutputIndex?: number;
	/**
	 * For a split, the proof of the root locator's leaf in the split
	 * commitment tree, from {@link rootLocatorProof}. Both the root and every
	 * split asset carry it.
	 */
	rootLocatorProof?: MssmtProof;
	/** Proof files of the other inputs the transition spends. */
	additionalInputs?: File[];
	/**
	 * Replaces the exclusion proofs {@link createExclusionProofs} builds for
	 * every other P2TR output. The V1 STXO exclusions are still added to them.
	 */
	exclusionProofs?: TaprootProof[];
}

const keyHex = (a: Asset): string => a.scriptKey.toString('hex');

const sameLeaf = (a: Asset, b: Asset): boolean =>
	assetLeaf(a).nodeHash().equals(assetLeaf(b).nodeHash());

/**
 * The inclusion proof of the STXO leaf of every input `root` spends, from the
 * output that commits to `root`. Go's stxoInclusionProofs. A different leaf
 * at the same key would make a proof the verifier rejects, so it is caught
 * here.
 */
const stxoInclusionProofs = (
	root: Asset,
	o: AnchorOutput
): Map<string, CommitmentProof> => {
	const stxos = collectSTXO(root);
	if (stxos.length === 0 || !o.commitment) {
		throw new TapError(ProofErrorCode.StxoLeafNotCommitted);
	}
	const proofs = new Map<string, CommitmentProof>();
	for (const leaf of stxos) {
		const { asset, proof } = o.commitment.proof(
			tapCommitmentKey(leaf),
			assetCommitmentKey(leaf)
		);
		if (!asset) {
			throw new TapError(
				ProofErrorCode.StxoLeafNotCommitted,
				`output ${o.outputIndex} lacks the STXO leaf ${keyHex(leaf)}`
			);
		}
		if (!sameLeaf(asset, leaf)) {
			throw new TapError(
				ProofErrorCode.StxoLeafMismatch,
				`output ${o.outputIndex} commits to another leaf at ${keyHex(leaf)}`
			);
		}
		proofs.set(keyHex(leaf), proof);
	}
	return proofs;
};

/**
 * The inclusion proof of the spender leaf of every input `root` spends. An
 * output commits to the spender leaves of all inputs or of none, so this is
 * empty when there are none. Go's spenderInclusionProofs.
 */
const spenderInclusionProofs = (
	root: Asset,
	o: AnchorOutput
): Map<string, CommitmentProof> => {
	const spenders = collectSpenders(root);
	const proofs = new Map<string, CommitmentProof>();
	if (!o.commitment) return proofs;
	for (const leaf of spenders) {
		const { asset, proof } = o.commitment.proof(
			tapCommitmentKey(leaf),
			assetCommitmentKey(leaf)
		);
		if (!asset) continue;
		if (!sameLeaf(asset, leaf)) {
			throw new TapError(
				ProofErrorCode.SpenderLeafMismatch,
				`spender leaf ${keyHex(leaf)} names another asset`
			);
		}
		proofs.set(keyHex(leaf), proof);
	}
	if (proofs.size > 0 && proofs.size !== spenders.length) {
		throw new TapError(
			ProofErrorCode.SpenderLeafMismatch,
			`output ${o.outputIndex} has ${proofs.size} of ${spenders.length} spender leaves`
		);
	}
	return proofs;
};

/**
 * The exclusion proof of the STXO leaf of every input `root` spends, from an
 * output other than the root's. Go's stxoExclusionProofs.
 */
const stxoExclusionProofs = (
	root: Asset,
	commitment: TapCommitment,
	outputIndex: number
): Map<string, CommitmentProof> => {
	const proofs = new Map<string, CommitmentProof>();
	for (const leaf of collectSTXO(root)) {
		const { asset, proof } = commitment.proof(
			tapCommitmentKey(leaf),
			assetCommitmentKey(leaf)
		);
		if (asset) {
			throw invalidAnchor(
				`output ${outputIndex} also commits to the STXO leaf ${keyHex(leaf)}`
			);
		}
		proofs.set(keyHex(leaf), proof);
	}
	return proofs;
};

/**
 * Adds the V1 proofs to a transfer proof. The root's output proves the STXO
 * and spender leaves of every input the root spends, and every other output
 * holding assets proves their absence. For a split asset the root's output is
 * proven by the split root proof, and the split asset's own output carries
 * the exclusions on its inclusion proof.
 */
const addStxoProofs = (
	proof: Proof,
	byIndex: Map<number, AnchorOutput>,
	root: Asset,
	rootIndex: number
): void => {
	const rootOutput = requireOutput(byIndex, rootIndex);
	// createInclusionProof always sets a commitment proof.
	// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
	const target = (proof.splitRootProof ?? proof.inclusionProof)
		.commitmentProof!;
	target.stxoProofs = stxoInclusionProofs(root, rootOutput);
	target.spenderProofs = spenderInclusionProofs(root, rootOutput);

	const excluded = proof.splitRootProof
		? [proof.inclusionProof, ...proof.exclusionProofs]
		: proof.exclusionProofs;
	for (const e of excluded) {
		if (e.outputIndex === rootIndex || !e.commitmentProof) continue;
		const c = requireOutput(byIndex, e.outputIndex).commitment;
		if (!c) continue;
		e.commitmentProof.stxoProofs = stxoExclusionProofs(root, c, e.outputIndex);
	}
};

/**
 * The proof of one asset output of a transfer, as Go's
 * CreateTransitionProof. A split asset also gets a proof of its root in the
 * root's output, and every split carries the root locator proof. The output
 * commitments must hold split assets without their split commitment
 * witnesses, as tapsend commits them.
 *
 * A V1 proof, the default, also carries the STXO proofs, so the root's output
 * must commit to the STXO alt leaf of every input the root spends (see
 * collectSTXO), and may commit to their spender leaves (see collectSpenders).
 */
export const createTransitionProof = (p: TransitionProofParams): Proof => {
	const proof = baseProof(
		p,
		p.prevOut,
		p.newAsset,
		p.outputIndex,
		p.exclusionProofs
	);
	proof.additionalInputs = p.additionalInputs ?? [];
	const byIndex = describedOutputs(p.anchorTx, p.outputs);

	let root = p.newAsset;
	let rootIndex = p.outputIndex;
	const isSplitWitness = hasSplitCommitmentWitness(p.newAsset);
	if (isSplitWitness) {
		if (p.rootOutputIndex === undefined) {
			throw new TapError(ProofErrorCode.MissingSplitRootProof);
		}
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		root = p.newAsset.prevWitnesses[0].splitCommitment!.rootAsset;
		rootIndex = p.rootOutputIndex;
		proof.splitRootProof = createInclusionProof(
			root,
			requireOutput(byIndex, rootIndex)
		);
	}

	if (isSplitWitness || p.newAsset.splitCommitmentRoot !== undefined) {
		if (!p.rootLocatorProof) {
			throw new TapError(ProofErrorCode.MissingRootLocatorProof);
		}
		proof.rootLocatorProof = p.rootLocatorProof;
	}

	if (proof.version === TransitionVersion.V1 && isTransferRoot(root)) {
		addStxoProofs(proof, byIndex, root, rootIndex);
	}
	return proof;
};
