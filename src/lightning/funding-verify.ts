import {
	assetId,
	assetCommitmentKey,
	tapCommitmentKey,
	collectSTXO,
	collectSpenders,
	copyAsset,
	encodeAsset,
	hasSplitCommitmentWitness,
	validateAsset,
	AssetType,
	type Asset,
	type PrevId
} from '../asset';
import { TapCommitment, trimSplitWitnesses } from '../commitment';
import {
	verifyFile,
	verifyProof,
	verifyChallengeWitness,
	newFile,
	decodeFile,
	encodeFile,
	fileProofAt,
	type VerifierContext,
	proofOutPoint,
	decodeProof,
	encodeProof,
	txid,
	type File,
	type Proof,
	type AssetSnapshot
} from '../proof';
import { newInputSet, inputSetKey } from '../tapscript/tx';
import { Engine } from '../vm';
import { ownershipProofPacket, type TweakedScriptKey } from '../tappsbt';
import { signVirtualTransaction } from '../tapsend';
import type { AssetSigner } from '../keychain';
import { TapError } from '../errors';
import { refreshChainInclusion, type ReorgChain } from '../tapgarden/reorg';
import { channelFundingScriptKey } from '../tapchannel/scripts';
import type { AssetOutput } from '../tapchannelmsg';
import { FundingErrorCode } from './funding-types';
import type {
	FundingNegotiation,
	FundingTerms,
	FundingVerification
} from './funding-types';

const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
export const fundingInputId = (p: Proof): PrevId => ({
	outPoint: proofOutPoint(p),
	id: assetId(p.asset),
	scriptKey: p.asset.scriptKey
});
export const fundingInputKey = (p: Proof): string =>
	inputSetKey(fundingInputId(p));
export const fundingAssetKey = (asset: Asset): string =>
	`${tapCommitmentKey(asset).toString('hex')}:${assetCommitmentKey(
		asset
	).toString('hex')}`;
const rootAsset = (asset: Asset): Asset =>
	hasSplitCommitmentWitness(asset)
		? asset.prevWitnesses[0].splitCommitment!.rootAsset
		: asset;
export const fundingInputKeys = (asset: Asset): string[] =>
	rootAsset(asset).prevWitnesses.map((witness) => {
		if (!witness.prevId) fail('funding witness has no previous input');
		return inputSetKey(witness.prevId!);
	});

export interface VerifiedFundingInput {
	proof: Proof;
	provenance: File;
	snapshot: AssetSnapshot;
	/** Verified group anchor prefixes retained for restart and suffix validation. */
	groupProofs: File[];
}

/** Sign tapd's unchallenged ownership spend without changing the stored proof. */
export const signFundingOwnershipProof = async (
	proof: Proof,
	options: {
		chainParamsHrp: string;
		signer: AssetSigner;
		scriptKeyDerivation?: TweakedScriptKey;
	}
): Promise<Proof> => {
	const result = decodeProof(encodeProof(proof));
	const packet = ownershipProofPacket(
		result.asset,
		undefined,
		options.chainParamsHrp,
		options.scriptKeyDerivation
	);
	await signVirtualTransaction(packet, options.signer);
	result.challengeWitness =
		packet.outputs[0].asset!.prevWitnesses[0].txWitness.map((item) =>
			Buffer.from(item)
		);
	return result;
};

/** Revalidate retained group authority against the current chain before use. */
export const verifyFundingGroups = async (
	verification: Pick<
		FundingVerification,
		'context' | 'resolveGroupProof' | 'groupProofs'
	>,
	supporting: readonly File[] = [],
	required: readonly Buffer[] = []
): Promise<{ context: VerifierContext; groupProofs: File[] }> => {
	const groups = new Map<string, File>();
	const verify = async (file: File, expected: Buffer): Promise<void> => {
		const copy = decodeFile(encodeFile(file));
		const first = fileProofAt(copy, 0);
		if (
			!first.groupKeyReveal ||
			!first.asset.groupKey?.groupPubKey.equals(expected)
		)
			fail('supporting group history does not reveal the requested group');
		await verifyFile(copy, verification.context);
		groups.set(expected.toString('hex'), newFile(copy.version, [first]));
	};
	for (const file of [...(verification.groupProofs ?? []), ...supporting]) {
		const key = fileProofAt(file, 0).asset.groupKey?.groupPubKey;
		if (!key) fail('supporting group history has no group key');
		if (groups.has(key!.toString('hex'))) continue;
		try {
			await verify(file, key!);
		} catch (error) {
			// A retained anchor can move after a reorg. A replacement must prove
			// exactly the same group identity, without a cached-group bypass.
			if (!verification.resolveGroupProof) throw error;
			await verify(
				await verification.resolveGroupProof(Buffer.from(key!)),
				key!
			);
		}
	}
	for (const key of required) {
		if (groups.has(key.toString('hex'))) continue;
		try {
			await verification.context.groupVerifier(key);
		} catch (error) {
			if (!verification.resolveGroupProof) throw error;
			await verify(await verification.resolveGroupProof(Buffer.from(key)), key);
		}
	}
	return {
		context: {
			...verification.context,
			groupVerifier: async (key): Promise<void> => {
				if (!groups.has(key.toString('hex')))
					await verification.context.groupVerifier(key);
			}
		},
		groupProofs: [...groups.values()]
	};
};

/** Ownership, chain inclusion and full history are independent requirements. */
export const verifyFundingInput = async (
	proof: Proof,
	verification: FundingVerification,
	provenance?: File,
	supporting: readonly File[] = []
): Promise<VerifiedFundingInput> => {
	if (!proof.challengeWitness?.length)
		fail('funding input has no ownership witness');
	// Reject a bad ownership signature before fetching or verifying histories.
	await verifyChallengeWitness(proof, verification.context);
	const history = decodeFile(
		encodeFile(provenance ?? (await verification.fetchProvenance(proof)))
	);
	const first = fileProofAt(history, 0);
	const key = proof.asset.groupKey?.groupPubKey;
	const scoped = await verifyFundingGroups(
		verification,
		supporting,
		key && !first.groupKeyReveal ? [key] : []
	);
	const ancestor = await verifyFile(history, scoped.context);
	let context = scoped.context;
	if (first.groupKeyReveal && first.asset.groupKey) {
		// Only expose this genesis after the entire history passes, including VM.
		const group = Buffer.from(first.asset.groupKey.groupPubKey);
		scoped.groupProofs.push(newFile(history.version, [first]));
		const inherited = context;
		context = {
			...inherited,
			groupVerifier: async (candidate): Promise<void> => {
				if (!candidate.equals(group)) await inherited.groupVerifier(candidate);
			}
		};
	}
	const snapshot = await verifyProof(proof, undefined, context);
	if (
		ancestor.outPoint.index !== snapshot.outPoint.index ||
		!ancestor.outPoint.hash.equals(snapshot.outPoint.hash) ||
		!encodeAsset(ancestor.asset).equals(encodeAsset(snapshot.asset))
	)
		fail('funding provenance does not end at the owned input');
	return {
		proof,
		provenance: history,
		snapshot,
		groupProofs: scoped.groupProofs
	};
};

/**
 * verifyFundingInput for a funding transaction that confirmed. An input
 * that does not verify because its proof, or a proof of its provenance,
 * names a block that left the best chain is moved to the block that holds
 * its anchor transaction now (`refreshChainInclusion`) and verified again.
 * The anchor transaction of each input is an ancestor of the confirmed
 * funding transaction, so it is in a block. The result holds the moved
 * proof and provenance, which the caller keeps in place of what it had.
 * Only chain inclusion moves: an input that fails for any other reason
 * fails as before, with the same error.
 */
export const verifyConfirmedFundingInput = async (
	proof: Proof,
	verification: FundingVerification,
	chain: ReorgChain,
	provenance?: File,
	supporting: readonly File[] = []
): Promise<VerifiedFundingInput> => {
	try {
		return await verifyFundingInput(
			proof,
			verification,
			provenance,
			supporting
		);
	} catch (error) {
		const history = decodeFile(
			encodeFile(provenance ?? (await verification.fetchProvenance(proof)))
		);
		const moved = decodeProof(encodeProof(proof));
		if (
			!(await refreshChainInclusion(chain, {
				files: [history],
				proofs: [moved]
			}))
		)
			throw error;
		return verifyFundingInput(moved, verification, history, supporting);
	}
};

export const fundingCommitment = (
	outputs: readonly Asset[],
	features: Pick<FundingTerms, 'stxo' | 'spender'>
): TapCommitment => {
	const commitment = TapCommitment.fromAssets(2, outputs.map(copyAsset));
	if (features.stxo) {
		commitment.mergeAltLeaves(outputs.flatMap(collectSTXO));
		if (features.spender)
			commitment.mergeAltLeaves(outputs.flatMap(collectSpenders));
	}
	return trimSplitWitnesses(2, commitment);
};

/** Check all outputs together so no input can back two channel balances. */
export const verifyFundingOutputs = async (
	terms: FundingTerms,
	outputs: readonly Asset[],
	inputs: readonly Proof[],
	verification: FundingVerification
): Promise<TapCommitment> => {
	if (outputs.length !== terms.assets.length)
		fail('funding output count differs from agreed assets');
	if (terms.assets.length > 1 && !terms.groupKey)
		fail('multiple funding asset IDs require one authenticated group');
	const expected = new Map(
		terms.assets.map((a) => [a.assetId.toString('hex'), a.amount])
	);
	const previous = new Map(inputs.map((p) => [fundingInputKey(p), p]));
	if (!inputs.length || previous.size !== inputs.length)
		fail('missing or duplicate funding inputs');
	const consumed = new Set<string>();
	const seen = new Set<string>();
	for (const output of outputs) {
		validateAsset(output);
		if (output.genesis.type !== AssetType.Normal)
			fail('channels require fungible assets');
		if (terms.groupKey && !output.groupKey?.groupPubKey.equals(terms.groupKey))
			fail('funding asset does not belong to the agreed group');
		const id = assetId(output);
		const idHex = id.toString('hex');
		if (seen.has(idHex) || expected.get(idHex) !== output.amount)
			fail('funding output differs from agreed asset amount');
		seen.add(idHex);
		if (output.lockTime !== 0n || output.relativeLockTime !== 0n)
			fail('funding asset has a time lock');
		if (
			!output.scriptKey.equals(
				channelFundingScriptKey(outputs.length > 1 ? id : undefined)
			)
		)
			fail('funding asset does not use the channel funding script key');
		const keys = fundingInputKeys(output);
		for (const key of keys) {
			if (!previous.has(key)) fail('funding output spends an unverified input');
			if (consumed.has(key)) fail('funding input is used more than once');
			consumed.add(key);
		}
		const splits = hasSplitCommitmentWitness(output)
			? [{ asset: output, outputIndex: 0 }]
			: [];
		await new Engine(
			rootAsset(output),
			splits,
			newInputSet(
				keys.map((key) => {
					const p = previous.get(key)!;
					return { prevId: fundingInputId(p), asset: p.asset };
				})
			),
			{ chainLookup: verification.context.chainLookup }
		).execute();
	}
	if (consumed.size !== previous.size)
		fail('funding contains unused input proofs');
	return fundingCommitment(outputs, terms);
};

/**
 * Verify suffixes using locally verified histories. Peer-supplied additional
 * inputs are forbidden. Only the new anchor's chain checks may be deferred.
 */
export const verifyFundingSuffixes = async (
	terms: FundingTerms,
	outputs: readonly Asset[],
	inputs: readonly VerifiedFundingInput[],
	fundingOutputs: readonly AssetOutput[],
	negotiation: FundingNegotiation,
	verification: FundingVerification,
	confirmed = false
): Promise<void> => {
	if (!fundingOutputs.length || fundingOutputs.length !== outputs.length)
		fail('funding proofs do not cover the agreed outputs');
	const expected = new Map(outputs.map((a) => [fundingAssetKey(a), a]));
	const available = new Map(
		inputs.map((input) => [fundingInputKey(input.proof), input])
	);
	const root = fundingCommitment(outputs, terms).tapscriptRoot();
	let anchorHash: Buffer | undefined;
	const seenAssets = new Set<string>();
	const seenInputs = new Set<string>();
	for (const output of fundingOutputs) {
		const proof = output.proof;
		const asset = proof.asset;
		const key = fundingAssetKey(asset);
		if (
			!output.assetId.equals(assetId(asset)) ||
			output.amount !== asset.amount
		)
			fail('funding proof metadata does not match its asset');
		if (
			!expected.has(key) ||
			!encodeAsset(expected.get(key)!).equals(encodeAsset(asset))
		)
			fail('funding proof contains an unexpected asset');
		if (seenAssets.has(key)) fail('duplicate funding asset proof');
		seenAssets.add(key);
		if (proof.additionalInputs.length || proof.challengeWitness !== undefined)
			fail(
				'funding suffix contains untrusted inputs or an ownership challenge'
			);
		if (asset.lockTime !== 0n || asset.relativeLockTime !== 0n)
			fail('funding suffix has a time lock');
		if (
			proof.inclusionProof.outputIndex !== 0 ||
			!proof.inclusionProof.internalKey.equals(negotiation.fundingInternalKey)
		)
			fail('funding proof uses the wrong negotiated anchor');
		if (!proof.anchorTx.txOut[0]?.pkScript.equals(negotiation.fundingScript))
			fail('funding script differs from native channel negotiation');
		const hash = txid(proof.anchorTx);
		if (anchorHash && !anchorHash.equals(hash))
			fail('funding proofs use different anchor transactions');
		anchorHash = hash;
		const keys = fundingInputKeys(asset);
		for (const inputKey of keys) {
			if (!available.has(inputKey) || seenInputs.has(inputKey))
				fail('funding suffix spends an unknown or reused input');
			seenInputs.add(inputKey);
		}
	}
	if (seenInputs.size !== available.size)
		fail('funding suffixes do not consume the verified input set');
	const scoped = await verifyFundingGroups(
		verification,
		inputs.flatMap((input) => input.groupProofs)
	);
	for (const output of fundingOutputs) {
		const proof = output.proof;
		const referenced = fundingInputKeys(proof.asset).map((key) =>
			available.get(key)!
		);
		const first = referenced.find(
			(input) =>
				input.snapshot.outPoint.index === proof.prevOut.index &&
				input.snapshot.outPoint.hash.equals(proof.prevOut.hash)
		);
		if (!first) fail('funding suffix previous outpoint has no verified input');
		const local = decodeProof(encodeProof(proof));
		local.additionalInputs = referenced
			.filter((input) => input !== first)
			.map((input) => input.provenance);
		const snapshot = await verifyProof(local, first!.snapshot, scoped.context, {
			skipChainVerification: !confirmed,
			skipTimeLockValidation: !confirmed
		});
		if (!snapshot.scriptRoot.tapscriptRoot().equals(root))
			fail('funding proof commits to a different asset root');
	}
};
