import { assetId } from '../asset';
import { TapError } from '../errors';
import type { MsgTx } from '../proof/tx';
import type { AnchorBlock } from '../proof/create';
import type { Proof } from '../proof/proof';
import { decodeProof, encodeProof } from '../proof/proof';
import { VPacketVersion, type VPacket } from '../tappsbt';
import {
	AllocationType,
	allocationFinalPkScript,
	allocationTapscriptSibling,
	assignOutputCommitments,
	createOutputCommitments,
	createProofSuffixCustom,
	nonAssetExclusionProofs,
	distributeCoins,
	prepareOutputAssets,
	type Allocation,
	type OutputCommitments,
	type AnchorTemplate
} from '../tapsend';
import type { AssetOutput } from '../tapchannelmsg/interface';
import { TapchannelErrorCode } from './errors';
import { tweakHtlcTree, type ScriptTree } from './scripts';
import { validatePacketWitnesses, type StxoFeatures } from './commitment';

export interface SecondLevelHtlcRequest extends StxoFeatures {
	assets: readonly AssetOutput[];
	commitTx: MsgTx;
	htlcIndex: bigint;
	/** Unmodified Bitcoin second-level output tree, before the asset leaf. */
	tree: ScriptTree;
	bitcoinValue: bigint;
	sequence: number;
	lockTime: number;
	chainParamsHrp: string;
}
export interface PreparedSecondLevel extends StxoFeatures {
	packets: VPacket[];
	allocation: Allocation;
	outputCommitments: OutputCommitments;
	/** Only the asset internal key includes the per-HTLC index tweak. */
	assetTree: ScriptTree;
}

/** Construct the exact unsigned second-level asset transfers for peer signatures. */
export const prepareSecondLevelHtlc = (
	request: SecondLevelHtlcRequest
): PreparedSecondLevel => {
	if (
		!request.assets.length ||
		(request.spender && !request.stxo) ||
		!Number.isInteger(request.lockTime) ||
		request.lockTime < 0 ||
		request.lockTime > 0xffffffff
	)
		throw new TapError(
			TapchannelErrorCode.InvalidHtlc,
			'invalid second-level HTLC parameters'
		);
	const assetTree = tweakHtlcTree(request.tree, request.htlcIndex);
	const proofs = request.assets.map((output) => {
		if (
			!output.assetId.equals(assetId(output.proof.asset)) ||
			output.amount !== output.proof.asset.amount
		)
			throw new TapError(
				TapchannelErrorCode.InvalidHtlc,
				'HTLC amount or asset ID differs from its proof'
			);
		const proof = decodeProof(encodeProof(output.proof));
		const index = proof.inclusionProof.outputIndex;
		const old = proof.anchorTx.txOut[index];
		const actual = request.commitTx.txOut[index];
		if (
			!old ||
			!actual ||
			actual.value !== old.value ||
			!actual.pkScript.equals(old.pkScript)
		)
			throw new TapError(
				TapchannelErrorCode.InvalidHtlc,
				'commit transaction does not contain the negotiated HTLC'
			);
		proof.anchorTx = request.commitTx;
		return proof;
	});
	const allocation: Allocation = {
		type: AllocationType.SecondLevelHtlc,
		amount: request.assets.reduce((sum, output) => sum + output.amount, 0n),
		outputIndex: 0,
		assetVersion: 1,
		internalKey: request.tree.internalKey,
		genScriptKey: () => ({
			pubKey: Buffer.concat([
				Buffer.from([2]),
				assetTree.taprootKey.subarray(1)
			])
		}),
		nonAssetLeaves: request.tree.leaves,
		btcAmount: request.bitcoinValue,
		sortTaprootKeyBytes: request.tree.taprootKey.subarray(1),
		sortCltv: request.lockTime,
		htlcIndex: request.htlcIndex,
		sequence: request.sequence,
		lockTime: BigInt(request.lockTime)
	};
	const packets = distributeCoins(
		proofs,
		[allocation],
		request.chainParamsHrp,
		true,
		VPacketVersion.V1
	);
	for (const packet of packets) prepareOutputAssets(packet);
	const outputCommitments = createOutputCommitments(packets, {
		noSTXOProofs: !request.stxo,
		spenderLeaves: request.spender
	});
	assignOutputCommitments([allocation], outputCommitments);
	return {
		packets,
		allocation,
		outputCommitments,
		assetTree,
		stxo: request.stxo,
		spender: request.spender
	};
};

/** Finalize verified second-level witnesses against their confirmed Bitcoin spend. */
export const finalizeSecondLevelHtlc = (
	prepared: PreparedSecondLevel,
	tx: MsgTx,
	block: AnchorBlock,
	noAssetAllocations: readonly Allocation[] = []
): Proof[] => {
	const point = prepared.packets[0]?.inputs[0]?.prevId.outPoint;
	const matches = tx.txIn.flatMap((input, i) =>
		point &&
		input.prevOut.hash.equals(point.hash) &&
		input.prevOut.index === point.index
			? [i]
			: []
	);
	const index = matches[0],
		pairedOutput = tx.txOut[index];
	if (
		!point ||
		matches.length !== 1 ||
		!pairedOutput ||
		pairedOutput.value !== prepared.allocation.btcAmount ||
		!pairedOutput.pkScript.equals(allocationFinalPkScript(prepared.allocation))
	)
		throw new TapError(
			TapchannelErrorCode.InvalidOutput,
			'second-level transaction differs from its negotiated outputs'
		);
	// A SIGHASH_SINGLE pair may move together when a sponsor adds inputs and outputs.
	const allocation = { ...prepared.allocation, outputIndex: index };
	const packets = prepared.packets.map((packet) => ({
		...packet,
		outputs: packet.outputs.map((o) => ({ ...o, anchorOutputIndex: index }))
	}));
	const outputCommitments = new Map([
		[index, prepared.outputCommitments.get(prepared.allocation.outputIndex)!]
	]);
	for (const packet of packets) validatePacketWitnesses(packet);
	const template: AnchorTemplate = {
		tx,
		inputs: [{ prevOut: point, anchor: packets[0].inputs[0].anchor }],
		outputs: []
	};
	template.outputs[index] = {
		internalKey: allocation.internalKey,
		bip32Derivation: [],
		trBip32Derivation: [],
		tapscriptSibling: allocationTapscriptSibling(allocation)
	};
	for (const extra of noAssetAllocations) {
		const output = tx.txOut[extra.outputIndex];
		if (
			extra.type !== AllocationType.NoAssets ||
			extra.outputIndex === index ||
			template.outputs[extra.outputIndex] !== undefined ||
			!output ||
			output.value !== extra.btcAmount ||
			!output.pkScript.equals(allocationFinalPkScript(extra))
		)
			throw new TapError(
				TapchannelErrorCode.InvalidOutput,
				'invalid Bitcoin-only second-level output'
			);
		template.outputs[extra.outputIndex] = {
			internalKey: extra.internalKey,
			bip32Derivation: [],
			trBip32Derivation: [],
			tapscriptSibling: allocationTapscriptSibling(extra)
		};
	}
	return packets.flatMap((packet) =>
		packet.outputs.map((_, outIndex) =>
			createProofSuffixCustom(
				{
					finalTx: tx,
					template,
					block,
					vPkt: packet,
					outputCommitments,
					outIndex,
					noSTXOProofs: !prepared.stxo,
					allPackets: packets
				},
				nonAssetExclusionProofs([allocation, ...noAssetAllocations])
			)
		)
	);
};
