import { TapError, isTapError } from '../errors';
import { ecc, SECP256K1_N } from '../crypto/keys';
import type { Asset, OutPoint, PrevId } from '../asset/types';
import { NUMS_KEY } from '../asset/burn';
import { assetId } from '../asset/commitment';
import {
	hasSplitCommitmentWitness,
	isGenesisAsset,
	ZERO_PREV_ID
} from '../asset/predicates';
import type { SplitAsset } from '../commitment/split';
import type { TapCommitment } from '../commitment/tap-commitment';
import type { TapscriptPreimage } from '../commitment/tapscript';
import { newInputSet, type InputSet } from '../tapscript/tx';
import { Engine, VmErrorCode } from '../vm';
import { ProofErrorCode } from './errors';
import { checkFileHashChain, validateFile, type File } from './file';
import type { MetaReveal } from './meta';
import { decodeProof, proofOutPoint, type Proof } from './proof';
import { blockHash, type MsgTx } from './tx';
import { verifyProofIntegrity, type VerifierContext } from './verifier';

/** The verified state of an asset after a proof, Go's AssetSnapshot. */
export interface AssetSnapshot {
	asset: Asset;
	outPoint: OutPoint;
	anchorBlockHash: Buffer;
	anchorBlockHeight: number;
	anchorTx: MsgTx;
	outputIndex: number;
	internalKey: Buffer;
	scriptRoot: TapCommitment;
	tapscriptSibling?: TapscriptPreimage;
	/** Whether the asset was created by a split. */
	splitAsset: boolean;
	metaReveal?: MetaReveal;
}

export interface ProofVerifyOptions {
	/** Skip the header and merkle checks, for a proof that is not confirmed yet. */
	skipChainVerification?: boolean;
	/** Skip the VM's lock time checks. */
	skipTimeLockValidation?: boolean;
	/** The 32-byte challenge a challenge witness signs over, if one was set. */
	challengeBytes?: Buffer;
}

export interface FileVerifyOptions {
	skipChainVerificationForFinalProof?: boolean;
	skipTimeLockValidationForFinalProof?: boolean;
	skipTimeLockValidationForAllProofs?: boolean;
}

const SEQUENCE_LOCK_TIME_DISABLED = 1n << 31n;

const sameOutPoint = (a: OutPoint, b: OutPoint): boolean =>
	a.index === b.index && a.hash.equals(b.hash);

const prevIdOf = (outPoint: OutPoint, a: Asset): PrevId => ({
	outPoint,
	id: assetId(a),
	scriptKey: a.scriptKey
});

/**
 * The script key an ownership proof pays to: the NUMS key, or NUMS + c·G for
 * a challenge c, so the proof cannot be replayed as a transfer.
 */
export const genChallengeNums = (challengeBytes?: Buffer): Buffer => {
	if (!challengeBytes) return NUMS_KEY;
	const c = BigInt('0x' + challengeBytes.toString('hex')) % SECP256K1_N;
	if (c === 0n) return NUMS_KEY;
	const tweak = Buffer.from(c.toString(16).padStart(64, '0'), 'hex');
	const res = ecc.pointAddScalar(NUMS_KEY, tweak, true);
	if (!res) throw new TapError(ProofErrorCode.InvalidChallengeWitness);
	return Buffer.concat([Buffer.from([0x02]), res.subarray(1)]);
};

/**
 * The virtual asset an ownership proof's challenge witness signs: a spend of
 * the owned asset at the zero outpoint to the challenge NUMS key.
 */
export const createOwnershipProofAsset = (
	ownedAsset: Asset,
	challengeBytes?: Buffer
): { prevId: PrevId; asset: Asset } => {
	const prevId = prevIdOf({ hash: Buffer.alloc(32), index: 0 }, ownedAsset);
	const asset: Asset = {
		...ownedAsset,
		splitCommitmentRoot: undefined,
		lockTime: 0n,
		relativeLockTime: 0n,
		scriptKey: genChallengeNums(challengeBytes),
		prevWitnesses: [{ prevId, txWitness: [] }]
	};
	return { prevId, asset };
};

/** Go's RootLocatorSplitAsset: the root as a split of its own commitment. */
const rootLocatorSplitAsset = (
	p: Proof,
	root: Asset
): SplitAsset | undefined => {
	if (!p.rootLocatorProof) return undefined;
	let outputIndex = p.inclusionProof.outputIndex;
	if (hasSplitCommitmentWitness(p.asset)) {
		if (!p.splitRootProof) {
			throw new TapError(ProofErrorCode.MissingSplitRootProof);
		}
		outputIndex = p.splitRootProof.outputIndex;
	}
	return {
		asset: {
			...root,
			splitCommitmentRoot: undefined,
			prevWitnesses: [
				{
					prevId: ZERO_PREV_ID,
					txWitness: [],
					splitCommitment: { proof: p.rootLocatorProof, rootAsset: root }
				}
			]
		},
		outputIndex
	};
};

const verifyAssetStateTransition = async (
	p: Proof,
	prev: AssetSnapshot | undefined,
	ctx: VerifierContext,
	skipTimeLockValidation: boolean
): Promise<boolean> => {
	let newAsset = p.asset;
	let splitAsset: SplitAsset | undefined;
	if (hasSplitCommitmentWitness(p.asset)) {
		splitAsset = { asset: p.asset, outputIndex: p.inclusionProof.outputIndex };
		newAsset = p.asset.prevWitnesses[0].splitCommitment!.rootAsset;
	}

	const inputs: { prevId: PrevId; asset: Asset }[] = [];
	if (prev) {
		inputs.push({ prevId: prevIdOf(p.prevOut, prev.asset), asset: prev.asset });
	}
	for (const f of p.additionalInputs) {
		const result = await (ctx.fileVerifier?.(f) ?? verifyFile(f, ctx));
		inputs.push({
			prevId: prevIdOf(result.outPoint, result.asset),
			asset: result.asset
		});
	}
	const prevAssets: InputSet = newInputSet(inputs);

	const splitAssets: SplitAsset[] = splitAsset ? [splitAsset] : [];
	if (newAsset.splitCommitmentRoot) {
		const rootSplit = rootLocatorSplitAsset(p, newAsset);
		if (rootSplit) splitAssets.push(rootSplit);
	}

	await new Engine(newAsset, splitAssets, prevAssets, {
		chainLookup: ctx.chainLookup,
		blockHeight: p.blockHeight,
		skipTimeLockValidation
	}).execute();
	return splitAsset !== undefined;
};

/**
 * Verifies the ownership witness of a proof, and nothing else: not its
 * provenance and not that it is in a block.
 */
export const verifyChallengeWitness = async (
	p: Proof,
	ctx: VerifierContext,
	challengeBytes?: Buffer
): Promise<boolean> => {
	const { prevId, asset } = createOwnershipProofAsset(p.asset, challengeBytes);
	asset.prevWitnesses[0].txWitness = p.challengeWitness ?? [];
	try {
		await new Engine(asset, [], newInputSet([{ prevId, asset: p.asset }]), {
			chainLookup: ctx.chainLookup,
			requireSignedOutput: true
		}).execute();
	} catch (e) {
		if (isTapError(e, VmErrorCode.InvalidTransferWitness)) {
			throw new TapError(ProofErrorCode.InvalidChallengeWitness, e.message);
		}
		throw e;
	}
	return hasSplitCommitmentWitness(p.asset);
};

/**
 * Fully verifies a proof, as Go's Proof.Verify: the integrity checks, that it
 * spends `prev`'s outpoint, and step 8, the state transition in the VM and
 * the challenge witness when there is one. A non-genesis proof with a
 * challenge witness and no `prev` is an ownership proof: its challenge
 * witness alone proves the asset. Returns the asset's new state.
 */
export const verifyProof = async (
	p: Proof,
	prev: AssetSnapshot | undefined,
	ctx: VerifierContext,
	opts: ProofVerifyOptions = {}
): Promise<AssetSnapshot> => {
	const scriptRoot = await verifyProofIntegrity(p, ctx, {
		skipChainVerification: opts.skipChainVerification
	});
	if (prev && !sameOutPoint(p.prevOut, prev.outPoint)) {
		throw new TapError(ProofErrorCode.PrevOutMismatch, 'prev output mismatch');
	}

	const ownershipRoot =
		!prev && p.challengeWitness !== undefined && !isGenesisAsset(p.asset);
	let splitAsset = false;
	if (!ownershipRoot) {
		splitAsset = await verifyAssetStateTransition(
			p,
			prev,
			ctx,
			opts.skipTimeLockValidation ?? false
		);
	}
	if (p.challengeWitness !== undefined) {
		const ownershipSplit = await verifyChallengeWitness(
			p,
			ctx,
			opts.challengeBytes
		);
		if (ownershipRoot) splitAsset = ownershipSplit;
	}

	return {
		asset: p.asset,
		outPoint: proofOutPoint(p),
		anchorBlockHash: blockHash(p.blockHeader),
		anchorBlockHeight: p.blockHeight,
		anchorTx: p.anchorTx,
		outputIndex: p.inclusionProof.outputIndex,
		internalKey: p.inclusionProof.internalKey,
		scriptRoot,
		tapscriptSibling: p.inclusionProof.commitmentProof?.tapSiblingPreimage,
		splitAsset,
		metaReveal: p.metaReveal
	};
};

export interface OwnershipVerifyOptions extends VerifierContext {
	/** The 32-byte challenge the prover was given, if one was. */
	challenge?: Buffer;
}

/** Throws unless `challenge` is absent or 32 bytes, as tapd requires. */
export const checkOwnershipChallenge = (challenge?: Buffer): void => {
	if (challenge !== undefined && challenge.length !== 32) {
		throw new TapError(
			ProofErrorCode.InvalidChallenge,
			`challenge is ${challenge.length} bytes, not 32`
		);
	}
};

/**
 * Verifies an ownership proof, as tapd's VerifyAssetOwnership: one encoded
 * proof whose challenge witness spends its asset to the NUMS key of
 * `challenge`. A proof with no challenge witness is rejected rather than
 * verified as an ordinary transition. Returns the proven asset and outpoint.
 */
export const verifyOwnership = async (
	proofBytes: Buffer,
	opts: OwnershipVerifyOptions
): Promise<AssetSnapshot> => {
	checkOwnershipChallenge(opts.challenge);
	const p = decodeProof(proofBytes);
	if (!p.challengeWitness?.length) {
		throw new TapError(ProofErrorCode.MissingChallengeWitness);
	}
	return verifyProof(p, undefined, opts, { challengeBytes: opts.challenge });
};

const assetUsesTimeLock = (a: Asset): boolean =>
	a.lockTime !== 0n ||
	(a.relativeLockTime !== 0n &&
		(a.relativeLockTime & SEQUENCE_LOCK_TIME_DISABLED) === 0n);

/**
 * Fully verifies a proof file, as Go's File.Verify: the file must start at
 * genesis, carry no challenge witnesses, and each proof must verify against
 * the snapshot of the one before it. Returns the last snapshot.
 */
export const verifyFile = (
	f: File,
	ctx: VerifierContext,
	opts: FileVerifyOptions = {}
): Promise<AssetSnapshot> => verifyFileFrom(f, 0, undefined, ctx, opts);

/**
 * Verifies a file whose first `from` proofs the caller has already verified
 * to `prev`, as {@link verifyFile} would verify the rest: the whole hash
 * chain, then each later proof against the snapshot before it. A file grown
 * by one proof costs one proof's checks instead of its whole history.
 */
export const verifyFileFrom = async (
	f: File,
	from: number,
	prev: AssetSnapshot | undefined,
	ctx: VerifierContext,
	opts: FileVerifyOptions = {}
): Promise<AssetSnapshot> => {
	validateFile(f);
	checkFileHashChain(f);
	if (!Number.isInteger(from) || from < 0 || from >= f.proofs.length)
		throw new TapError(ProofErrorCode.FileIndexOutOfRange, `${from}`);
	if ((from === 0) !== (prev === undefined))
		throw new TapError(
			ProofErrorCode.PrevOutMismatch,
			'a snapshot is required for every proof after the first'
		);
	const proofs = f.proofs.slice(from).map((hp) => decodeProof(hp.proofBytes));
	if (from === 0 && !isGenesisAsset(proofs[0].asset)) {
		throw new TapError(ProofErrorCode.FileNotFromGenesis);
	}
	proofs.forEach((p, i) => {
		if (p.challengeWitness !== undefined) {
			throw new TapError(
				ProofErrorCode.FileHasChallengeWitness,
				`proof ${from + i}`
			);
		}
	});

	// A group genesis verified here, in a block, vouches for its group in
	// the later proofs of this file. The set never leaves this call, so a
	// file that fails further on teaches the caller's verifier nothing.
	const verifiedGroups = new Set<string>();
	const scoped: VerifierContext = {
		...ctx,
		groupVerifier: async (key): Promise<void> => {
			if (!verifiedGroups.has(key.toString('hex')))
				await ctx.groupVerifier(key);
		}
	};
	for (let i = 0; i < proofs.length; i++) {
		const p = proofs[i];
		const last = i === proofs.length - 1;
		const usesTimeLock = assetUsesTimeLock(p.asset);
		prev = await verifyProof(p, prev, scoped, {
			skipChainVerification: last && opts.skipChainVerificationForFinalProof,
			skipTimeLockValidation:
				usesTimeLock &&
				((opts.skipTimeLockValidationForAllProofs ?? false) ||
					(last && (opts.skipTimeLockValidationForFinalProof ?? false)))
		});
		if (
			p.groupKeyReveal &&
			p.asset.groupKey &&
			isGenesisAsset(p.asset) &&
			!(last && opts.skipChainVerificationForFinalProof)
		)
			verifiedGroups.add(p.asset.groupKey.groupPubKey.toString('hex'));
	}
	// validateFile rejects an empty file, so the loop ran at least once.
	return prev!;
};
