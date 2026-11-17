import {
	asset,
	lightning,
	proof,
	tapchannelmsg,
	tapfreighter,
	tapgarden,
	TapError
} from 'ts-tap';
import { BeignetLightningErrorCode } from './lightning-errors';
import type { AssetRecoveryService } from './lightning-recovery-service';

export interface AssetFundingProofOptions {
	/**
	 * Also what moves an input whose proof names a block that left the best
	 * chain to the block that holds its anchor transaction now.
	 */
	chain: tapgarden.ReorgChain;
	verification: lightning.FundingVerification;
	/** A previously obtained confirmation, still checked against the best chain. */
	block?: proof.AnchorBlock;
}
export interface ConfirmedAssetFunding {
	block: proof.AnchorBlock;
	fundingOutputs: tapchannelmsg.AssetOutput[];
	files: Buffer[];
	groupProofs: Buffer[];
}

/** Assemble trusted full histories for an initiator or responder funding anchor. */
export async function reconstructAssetFundingProofs(
	snapshot: lightning.FundingSnapshot,
	options: AssetFundingProofOptions
): Promise<ConfirmedAssetFunding> {
	if (!snapshot.negotiation || !snapshot.fundingOutputs.length)
		throw new TapError(
			BeignetLightningErrorCode.Funding,
			'Funding negotiation and proof suffixes are required'
		);
	// What this side holds of the funding transaction. The peer that did not
	// fund holds it without its witnesses: none is shown before a commitment.
	const offered =
		snapshot.signedAnchor ?? snapshot.fundingOutputs[0].proof.anchorTx;
	const hash = proof.txid(offered);
	for (const output of snapshot.fundingOutputs) {
		if (!proof.txid(output.proof.anchorTx).equals(hash))
			throw new TapError(
				BeignetLightningErrorCode.Funding,
				'Funding suffixes use different transactions'
			);
	}
	const block =
		options.block ?? (await options.chain.waitForConfirmation(offered));
	await options.chain.verifyHeader(block.header, block.height);
	// The transaction as it confirmed, when the block gives it: the proofs
	// then carry what the chain holds, as a funder's do.
	const mined =
		block.txIndex === undefined
			? undefined
			: block.transactions?.[block.txIndex];
	const transaction = mined && proof.txid(mined).equals(hash) ? mined : offered;
	const merkle =
		block.txMerkleProof ??
		(block.transactions && block.txIndex !== undefined
			? proof.newTxMerkleProof(block.transactions, block.txIndex)
			: undefined);
	if (
		!merkle ||
		!proof.verifyTxMerkleProof(merkle, transaction, block.header.merkleRoot)
	)
		throw new TapError(
			BeignetLightningErrorCode.Funding,
			'Funding confirmation has an invalid transaction merkle proof'
		);
	// The funding confirmed, so every input's anchor transaction is in a
	// block: an input whose proof names one that left the best chain is
	// moved to the block that holds it now.
	const inputs = await Promise.all(
		snapshot.inputProofs.map((input) =>
			lightning.verifyConfirmedFundingInput(
				input,
				options.verification,
				options.chain
			)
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
					throw new TapError(
						BeignetLightningErrorCode.Funding,
						'Funding history does not match an exact input'
					);
				return input;
			});
		const first = referenced.find(
			(input) =>
				input.snapshot.outPoint.index === output.proof.prevOut.index &&
				input.snapshot.outPoint.hash.equals(output.proof.prevOut.hash)
		);
		if (!first)
			throw new TapError(
				BeignetLightningErrorCode.Funding,
				'Funding proof previous outpoint is not a verified input'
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
			throw new TapError(
				BeignetLightningErrorCode.Funding,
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

export interface ConfirmAssetFundingOptions extends AssetFundingProofOptions {
	controller: lightning.FundingController;
	pendingChannelId: Buffer;
	channelId: Buffer;
	freighter: tapfreighter.Freighter;
	recovery: Pick<AssetRecoveryService, 'registerFunding'>;
}

/**
 * Idempotent confirmation, watch-only provenance import and recovery
 * registration. The controller takes the funding as confirmed last.
 */
export async function confirmAssetFunding(
	options: ConfirmAssetFundingOptions
): Promise<ConfirmedAssetFunding> {
	const result = await reconstructAssetFundingProofs(
		options.controller.get(options.pendingChannelId),
		options
	);
	for (const file of result.files)
		await options.freighter.importProof(file, undefined, result.groupProofs);
	await options.recovery.registerFunding(options.channelId, result.files);
	// Last: a host confirms a funding the controller holds active no
	// further, so an import or a registration that failed is tried again.
	// This also stores the flow's copy of an input that moved, as it moved
	// here.
	await options.controller.confirm(
		options.pendingChannelId,
		result.fundingOutputs,
		options.chain
	);
	return result;
}
