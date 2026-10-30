import { TapError } from '../errors';
import { hasSplitCommitmentWitness } from '../asset/predicates';
import type { Asset } from '../asset/types';
import type { Proof as MssmtProof } from '../mssmt/proof';
import {
	createExclusionProofs,
	createTransitionProof,
	type AnchorBlock,
	type AnchorOutput
} from '../proof/create';
import type { TaprootProof } from '../proof/taproot';
import type { File } from '../proof/file';
import { TransitionVersion, type Proof } from '../proof/proof';
import type { MsgTx } from '../proof/tx';
import { splitLocatorFromAsset } from '../commitment/split';
import { VOutputType, type VOutput, type VPacket } from '../tappsbt/interface';
import { verifySplitCommitmentProof } from '../vm/vm';
import { TapsendErrorCode } from './errors';
import {
	hasSplitCommitment,
	splitRootOutput,
	type AnchorTemplate,
	type OutputCommitments
} from './send';

const isP2TR = (pkScript: Buffer): boolean =>
	pkScript.length === 34 && pkScript[0] === 0x51 && pkScript[1] === 0x20;

/**
 * Every P2TR output of the final anchor transaction, described from the
 * template it was built from and the transfer's output commitments.
 */
export const anchorOutputsOf = (
	finalTx: MsgTx,
	tpl: AnchorTemplate,
	commitments: OutputCommitments
): AnchorOutput[] =>
	finalTx.txOut.flatMap((out, i) => {
		if (!isP2TR(out.pkScript)) return [];
		const t = tpl.outputs[i];
		if (!t?.internalKey) {
			throw new TapError(TapsendErrorCode.MissingInternalKey, `output ${i}`);
		}
		const c = commitments.get(i);
		return [
			{
				outputIndex: i,
				internalKey: t.internalKey,
				...(c ? { commitment: c } : {}),
				...(t.tapscriptSibling ? { tapscriptSibling: t.tapscriptSibling } : {})
			}
		];
	});

/** The proof of the root locator, from the split root output's split asset. */
const rootLocatorProof = (root: VOutput): MssmtProof => {
	const proof = root.splitAsset?.prevWitnesses[0]?.splitCommitment?.proof;
	if (
		!root.splitAsset ||
		!hasSplitCommitmentWitness(root.splitAsset) ||
		!proof
	) {
		throw new TapError(
			TapsendErrorCode.InvalidRootLocator,
			'split root output has no split asset with a split commitment'
		);
	}
	return proof;
};

export interface ProofSuffixParams {
	/** The signed anchor transaction. */
	finalTx: MsgTx;
	/** The template `finalTx` was built from, for every output's internal key. */
	template: AnchorTemplate;
	/** Where `finalTx` was confirmed. */
	block: AnchorBlock;
	vPkt: VPacket;
	outputCommitments: OutputCommitments;
	/** Index of the virtual output to prove. */
	outIndex: number;
	/** Go's WithNoSTXOProofs: a V0 proof without STXO proofs. */
	noSTXOProofs?: boolean;
	/** Proof files of the inputs after the first, for a merge. */
	additionalInputs?: File[];
	/**
	 * Every packet of the transfer, Go's allVPackets, for the anchor outputs
	 * the exclusion proof creator is told about. Defaults to `vPkt` alone.
	 */
	allPackets?: VPacket[];
}

/** What an {@link ExclusionProofCreator} builds the exclusion proofs from. */
export interface ExclusionProofParams {
	/** The asset being proven. */
	asset: Asset;
	anchorTx: MsgTx;
	/** Every P2TR output of `anchorTx`. */
	outputs: AnchorOutput[];
	/** The output holding `asset`, which needs no exclusion proof. */
	outputIndex: number;
	/** Go's IsAnchor: true for an output one of the transfer's packets uses. */
	isAnchor: (outputIndex: number) => boolean;
}

/** Go's ExclusionProofCreator. */
export type ExclusionProofCreator = (p: ExclusionProofParams) => TaprootProof[];

/**
 * tapd's default: an exclusion proof for every other P2TR output, whether it
 * anchors assets or not.
 */
export const defaultExclusionProofs: ExclusionProofCreator = (p) =>
	createExclusionProofs(p.asset, p.anchorTx, p.outputs, p.outputIndex);

/**
 * Go's CreateProofSuffix: {@link createProofSuffixCustom} with
 * {@link defaultExclusionProofs}. The proof of one virtual output, to append
 * to its first input's proof file.
 */
export const createProofSuffix = (p: ProofSuffixParams): Proof =>
	createProofSuffixCustom(p, defaultExclusionProofs);

/**
 * Go's CreateProofSuffixCustom: the proof of one virtual output, with the
 * exclusion proofs `exclusionProofCreator` builds.
 */
export const createProofSuffixCustom = (
	p: ProofSuffixParams,
	exclusionProofCreator: ExclusionProofCreator
): Proof => {
	const vOut = p.vPkt.outputs[p.outIndex];
	if (!vOut?.asset) {
		throw new TapError(
			TapsendErrorCode.MissingOutputAsset,
			`output ${p.outIndex}`
		);
	}
	const isSplit = hasSplitCommitment(p.vPkt);
	const split = isSplit ? splitRootOutput(p.vPkt) : undefined;
	const outputs = anchorOutputsOf(p.finalTx, p.template, p.outputCommitments);
	const anchors = new Set(
		(p.allPackets ?? [p.vPkt]).flatMap((v) =>
			v.outputs.map((o) => o.anchorOutputIndex)
		)
	);
	const exclusionProofs = exclusionProofCreator({
		asset: vOut.asset,
		anchorTx: p.finalTx,
		outputs,
		outputIndex: vOut.anchorOutputIndex,
		isAnchor: (i) => anchors.has(i)
	});
	return createTransitionProof({
		block: p.block,
		anchorTx: p.finalTx,
		outputs,
		exclusionProofs,
		version: p.noSTXOProofs ? TransitionVersion.V0 : TransitionVersion.V1,
		newAsset: vOut.asset,
		outputIndex: vOut.anchorOutputIndex,
		prevOut: p.vPkt.inputs[0].prevId.outPoint,
		...(split
			? {
					rootOutputIndex: split.anchorOutputIndex,
					rootLocatorProof: rootLocatorProof(split)
			  }
			: {}),
		...(p.additionalInputs ? { additionalInputs: p.additionalInputs } : {})
	});
};

/**
 * Go's ValidateSplitRootLocators: the root locator of every split root
 * output leads to the root asset's split commitment root.
 */
export const validateSplitRootLocators = (packets: VPacket[]): void => {
	packets.forEach((vPkt, pktIdx) => {
		vPkt.outputs.forEach((vOut, outIdx) => {
			const root = vOut.asset;
			if (!root?.splitCommitmentRoot) return;
			const where = `output ${outIdx} of vPSBT ${pktIdx}`;
			if (vOut.type !== VOutputType.SplitRoot) {
				throw new TapError(TapsendErrorCode.InvalidRootLocator, where);
			}
			const proof = rootLocatorProof(vOut);
			const locator = splitLocatorFromAsset(root, vOut.anchorOutputIndex);
			try {
				verifySplitCommitmentProof(root, {
					outputIndex: locator.outputIndex,
					asset: {
						...root,
						splitCommitmentRoot: undefined,
						prevWitnesses: [
							{
								// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
								...vOut.splitAsset!.prevWitnesses[0],
								splitCommitment: { proof, rootAsset: root }
							}
						]
					}
				});
			} catch (e) {
				throw new TapError(
					TapsendErrorCode.InvalidRootLocator,
					`${where}: ${String(e)}`
				);
			}
		});
	});
};
