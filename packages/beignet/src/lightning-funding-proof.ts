import {
	asset,
	lightning,
	proof,
	tapchannelmsg,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import type { NativeAssetRecoveryService } from './lightning-recovery-service';

export interface NativeAssetFundingProofOptions {
	chain: Pick<tapgarden.ChainBridge, 'waitForConfirmation' | 'verifyHeader'>;
	verification: lightning.FundingVerification;
	/** A previously obtained confirmation, still checked against the best chain. */
	block?: proof.AnchorBlock;
}
export interface ConfirmedNativeAssetFunding {
	block: proof.AnchorBlock;
	fundingOutputs: tapchannelmsg.AssetOutput[];
	files: Buffer[];
	groupProofs: Buffer[];
}

/** Assemble trusted full histories for an initiator or responder funding anchor. */
export async function reconstructNativeAssetFundingProofs(
	snapshot: lightning.FundingSnapshot,
	options: NativeAssetFundingProofOptions
): Promise<ConfirmedNativeAssetFunding> {
	if (!snapshot.negotiation || !snapshot.fundingOutputs.length)
		throw new Error(
			'Native funding negotiation and proof suffixes are required'
		);
	const transaction =
		snapshot.signedAnchor ?? snapshot.fundingOutputs[0].proof.anchorTx;
	const hash = proof.txid(transaction);
	for (const output of snapshot.fundingOutputs) {
		if (!proof.txid(output.proof.anchorTx).equals(hash))
			throw new Error('Native funding suffixes use different transactions');
	}
	const block =
		options.block ?? (await options.chain.waitForConfirmation(transaction));
	await options.chain.verifyHeader(block.header, block.height);
	const merkle =
		block.txMerkleProof ??
		(block.transactions && block.txIndex !== undefined
			? proof.newTxMerkleProof(block.transactions, block.txIndex)
			: undefined);
	if (
		!merkle ||
		!proof.verifyTxMerkleProof(merkle, transaction, block.header.merkleRoot)
	)
		throw new Error(
			'Native funding confirmation has an invalid transaction merkle proof'
		);
	const inputs = await Promise.all(
		snapshot.inputProofs.map((input) =>
			lightning.verifyFundingInput(input, options.verification)
		)
	);
	await lightning.verifyFundingOutputs(
		snapshot.terms,
		snapshot.outputs,
		snapshot.inputProofs,
		options.verification
	);
	const fundingOutputs = snapshot.fundingOutputs.map((output) => {
		const copy = proof.decodeProof(proof.encodeProof(output.proof));
		copy.anchorTx = proof.decodeTx(proof.encodeTx(transaction));
		copy.blockHeader = block.header;
		copy.blockHeight = block.height;
		copy.txMerkleProof = merkle;
		return { ...output, assetId: Buffer.from(output.assetId), proof: copy };
	});
	await lightning.verifyFundingSuffixes(
		snapshot.terms,
		snapshot.outputs,
		inputs,
		fundingOutputs,
		snapshot.negotiation,
		options.verification,
		true
	);
	const byKey = new Map(
		inputs.map((input) => [lightning.fundingInputKey(input.proof), input])
	);
	const groups = await lightning.verifyFundingGroups(
		options.verification,
		inputs.flatMap((input) => input.groupProofs)
	);
	const files: Buffer[] = [];
	for (const output of fundingOutputs) {
		const referenced = lightning
			.fundingInputKeys(output.proof.asset)
			.map((key) => {
				const input = byKey.get(key);
				if (!input)
					throw new Error(
						'Native funding history does not match an exact input'
					);
				return input;
			});
		const first = referenced.find(
			(input) =>
				input.snapshot.outPoint.index === output.proof.prevOut.index &&
				input.snapshot.outPoint.hash.equals(output.proof.prevOut.hash)
		);
		if (!first)
			throw new Error(
				'Native funding proof previous outpoint is not a verified input'
			);
		// The wire suffix remains free of peer-supplied additional histories. Full
		// file construction uses only the histories verified against each PrevID.
		const suffix = proof.decodeProof(proof.encodeProof(output.proof));
		suffix.additionalInputs = referenced
			.filter((input) => input !== first)
			.map((input) => proof.decodeFile(proof.encodeFile(input.provenance)));
		const file = proof.decodeFile(proof.encodeFile(first.provenance));
		proof.appendProof(file, suffix);
		const verified = await proof.verifyFile(file, groups.context);
		if (
			!asset.assetId(verified.asset).equals(output.assetId) ||
			verified.asset.amount !== output.amount
		)
			throw new Error(
				'Confirmed funding history differs from agreed asset balance'
			);
		files.push(proof.encodeFile(file));
	}
	return {
		block: { ...block, txMerkleProof: merkle },
		fundingOutputs,
		files,
		groupProofs: groups.groupProofs.map(proof.encodeFile)
	};
}

export interface ConfirmNativeAssetFundingOptions
	extends NativeAssetFundingProofOptions {
	controller: lightning.FundingController;
	pendingChannelId: Buffer;
	channelId: Buffer;
	freighter: tapfreighter.Freighter;
	recovery: Pick<NativeAssetRecoveryService, 'registerFunding'>;
}

/** Idempotent confirmation, watch-only provenance import and recovery registration. */
export async function confirmNativeAssetFunding(
	options: ConfirmNativeAssetFundingOptions
): Promise<ConfirmedNativeAssetFunding> {
	const result = await reconstructNativeAssetFundingProofs(
		options.controller.get(options.pendingChannelId),
		options
	);
	await options.controller.confirm(
		options.pendingChannelId,
		result.fundingOutputs
	);
	for (const file of result.files)
		await options.freighter.importProof(file, undefined, result.groupProofs);
	await options.recovery.registerFunding(options.channelId, result.files);
	return result;
}
