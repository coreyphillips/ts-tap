import { TapError } from '../errors';
import { hasSplitCommitmentWitness, isGenesisAsset } from '../asset/predicates';
import { ProofErrorCode } from './errors';
import { TransitionVersion, type Proof } from './proof';
import type { TaprootProof } from './taproot';

/**
 * Block heights from which the activation rules apply to transition proofs.
 * Regtest has none.
 */
export const ACTIVATION_HEIGHTS = {
	mainnet: 971_750,
	signet: 326_200,
	testnet3: 5_183_000,
	testnet4: 157_000
} as const;

export type ActivationNetwork = keyof typeof ACTIVATION_HEIGHTS;

/** The activation height of a network, or undefined if it has none. */
export const networkActivationHeight = (network: string): number | undefined =>
	Object.prototype.hasOwnProperty.call(ACTIVATION_HEIGHTS, network)
		? ACTIVATION_HEIGHTS[network as ActivationNetwork]
		: undefined;

/**
 * Chain access for verification, as Go's asset.ChainLookup. The activation
 * check uses the tip height; the VM's lock time checks use the other two.
 */
export interface ChainLookup {
	currentHeight(): Promise<number>;
	/** Height of the block that confirmed a transaction (txid in wire order). */
	txBlockHeight(txid: Buffer): Promise<number>;
	/** Mean timestamp, in unix seconds, of the blocks around a height. */
	meanBlockTimestamp(height: number): Promise<number>;
}

const hasCommitmentProofs = (
	p: TaprootProof | undefined,
	field: 'stxoProofs' | 'spenderProofs'
): boolean => (p?.commitmentProof?.[field].size ?? 0) > 0;

/** Whether the split root proof carries the STXO proofs of the root's inputs. */
export const hasSplitRootStxoProofs = (p: Proof): boolean =>
	hasCommitmentProofs(p.splitRootProof, 'stxoProofs');

/**
 * Whether the proof carries the spender proofs of its transfer root: on the
 * inclusion proof for a root asset, or on the split root proof for a split.
 */
export const hasSpenderProofs = (p: Proof): boolean =>
	hasCommitmentProofs(
		hasSplitCommitmentWitness(p.asset) ? p.splitRootProof : p.inclusionProof,
		'spenderProofs'
	);

/**
 * Returns the code of the first activation rule the proof does not satisfy,
 * or undefined if it satisfies them all. This checks presence only; the
 * integrity checks verify what is present. An issuance spends no inputs, so
 * no rule applies to it.
 */
export const checkActivationEvidence = (
	p: Proof
): ProofErrorCode | undefined => {
	if (isGenesisAsset(p.asset)) return undefined;
	const isSplitWitness = hasSplitCommitmentWitness(p.asset);
	const isSplit = p.asset.splitCommitmentRoot !== undefined || isSplitWitness;
	if (p.version === TransitionVersion.V0) {
		return ProofErrorCode.TransitionV1Required;
	}
	if (isSplit && !p.rootLocatorProof) {
		return ProofErrorCode.MissingRootLocatorProof;
	}
	if (isSplitWitness && !hasSplitRootStxoProofs(p)) {
		return ProofErrorCode.MissingSplitStxoProofs;
	}
	if (!hasSpenderProofs(p)) return ProofErrorCode.MissingSpenderProofs;
	return undefined;
};

/**
 * Whether the proof must satisfy the activation rules. A confirmed proof is
 * exempt only below the activation height, and a zero height is never
 * exempt because the header verifier does not bind it to the anchor block.
 * An unconfirmed proof cannot confirm before the block after the chain tip,
 * so that block's height stands in for its own.
 */
export const activationRequired = async (
	p: Proof,
	activationHeight: number | undefined,
	chainLookup: ChainLookup | undefined,
	skipChainVerification: boolean
): Promise<boolean> => {
	if (activationHeight === undefined) return false;
	if (!skipChainVerification) {
		return p.blockHeight === 0 || p.blockHeight >= activationHeight;
	}
	if (!chainLookup) {
		throw new TapError(
			ProofErrorCode.NoChainLookup,
			'no chain lookup to resolve the activation height of an unconfirmed proof'
		);
	}
	const tip = await chainLookup.currentHeight();
	return tip + 1 >= activationHeight;
};

/**
 * Enforces the activation rules. The chain tip is only consulted for a proof
 * that would fail one of them.
 */
export const verifyActivation = async (
	p: Proof,
	activationHeight: number | undefined,
	chainLookup: ChainLookup | undefined,
	skipChainVerification: boolean
): Promise<void> => {
	const missing = checkActivationEvidence(p);
	if (missing === undefined) return;
	const required = await activationRequired(
		p,
		activationHeight,
		chainLookup,
		skipChainVerification
	);
	if (required) {
		throw new TapError(missing, `proof at height ${p.blockHeight}`);
	}
};
