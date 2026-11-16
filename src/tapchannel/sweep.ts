import { assetId } from '../asset';
import type { Proof } from '../proof/proof';
import type { AnchorBlock } from '../proof/create';
import type { File } from '../proof/file';
import type { MsgTx } from '../proof/tx';
import { VPacketVersion, type VPacket } from '../tappsbt';
import {
	allocationFinalPkScript,
	allocationTapscriptSibling,
	AllocationType,
	assignOutputCommitments,
	createOutputCommitments,
	createProofSuffixCustom,
	distributeCoins,
	nonAssetExclusionProofs,
	prepareAnchoringTemplate,
	prepareOutputAssets,
	type Allocation,
	type OutputCommitments,
	type ScriptKeyGen
} from '../tapsend';
import { TapError } from '../errors';
import { TapchannelErrorCode } from './errors';
import { validatePacketWitnesses, type StxoFeatures } from './commitment';

export interface AssetSweepRequest extends StxoFeatures {
	proofs: readonly Proof[];
	chainParamsHrp: string;
	internalKey: Buffer;
	genScriptKey: ScriptKeyGen;
	outputIndex: number;
	bitcoinValue: bigint;
	lockTime: bigint;
	relativeLockTime: bigint;
}
export interface PreparedAssetSweep extends StxoFeatures {
	packets: VPacket[];
	allocation: Allocation;
}
export interface CommittedAssetSweep extends PreparedAssetSweep {
	outputCommitments: OutputCommitments;
	pkScript: Buffer;
}

/** Prepare sweep digests; the host then supplies the selected input witnesses. */
export const prepareAssetSweep = (
	request: AssetSweepRequest
): PreparedAssetSweep => {
	if (!request.proofs.length || (request.spender && !request.stxo))
		throw new TapError(
			TapchannelErrorCode.InvalidState,
			'invalid sweep inputs or feature flags'
		);
	const allocation: Allocation = {
		type: AllocationType.ToLocal,
		amount: request.proofs.reduce((sum, proof) => sum + proof.asset.amount, 0n),
		outputIndex: request.outputIndex,
		assetVersion: 0,
		internalKey: request.internalKey,
		genScriptKey: request.genScriptKey,
		btcAmount: request.bitcoinValue,
		lockTime: request.lockTime,
		relativeLockTime: request.relativeLockTime
	};
	const packets = distributeCoins(
		request.proofs,
		[allocation],
		request.chainParamsHrp,
		true,
		VPacketVersion.V1
	);
	for (const packet of packets) prepareOutputAssets(packet);
	return { packets, allocation, stxo: request.stxo, spender: request.spender };
};

/** Witness validation precedes computing the sweep's actual Bitcoin output. */
export const commitAssetSweep = (
	prepared: PreparedAssetSweep
): CommittedAssetSweep => {
	for (const packet of prepared.packets) validatePacketWitnesses(packet);
	const outputCommitments = createOutputCommitments(prepared.packets, {
		noSTXOProofs: !prepared.stxo,
		spenderLeaves: prepared.spender
	});
	assignOutputCommitments([prepared.allocation], outputCommitments);
	return {
		...prepared,
		outputCommitments,
		pkScript: allocationFinalPkScript(prepared.allocation)
	};
};

/** Finalize sweep provenance, including merged input histories and Bitcoin-only exclusions. */
export const finalizeAssetSweep = (
	sweep: CommittedAssetSweep,
	tx: MsgTx,
	block: AnchorBlock,
	inputFiles: ReadonlyMap<string, File> = new Map(),
	noAssetAllocations: readonly Allocation[] = []
): Proof[] => {
	const output = tx.txOut[sweep.allocation.outputIndex];
	if (
		!output ||
		output.value !== sweep.allocation.btcAmount ||
		!output.pkScript.equals(sweep.pkScript)
	)
		throw new TapError(
			TapchannelErrorCode.InvalidOutput,
			'confirmed sweep changes the asset output'
		);
	for (const packet of sweep.packets)
		for (const input of packet.inputs) {
			if (
				!tx.txIn.some(
					(vin) =>
						vin.prevOut.index === input.prevId.outPoint.index &&
						vin.prevOut.hash.equals(input.prevId.outPoint.hash)
				)
			)
				throw new TapError(
					TapchannelErrorCode.InvalidOutput,
					'confirmed sweep omits an asset input'
				);
		}
	if (
		noAssetAllocations.some(
			(allocation) => allocation.type !== AllocationType.NoAssets
		)
	)
		throw new TapError(
			TapchannelErrorCode.InvalidOutput,
			'extra sweep allocations must not contain assets'
		);
	const template = prepareAnchoringTemplate(sweep.packets);
	template.tx = tx;
	for (const allocation of noAssetAllocations)
		template.outputs[allocation.outputIndex] = {
			internalKey: allocation.internalKey,
			bip32Derivation: [],
			trBip32Derivation: [],
			tapscriptSibling: allocationTapscriptSibling(allocation)
		};
	const allocations = [sweep.allocation, ...noAssetAllocations];
	return sweep.packets.flatMap((packet) => {
		const additionalInputs = packet.inputs.slice(1).map((input) => {
			const key = `${input.prevId.outPoint.hash.toString('hex')}:${
				input.prevId.outPoint.index
			}:${assetId(input.asset!).toString(
				'hex'
			)}:${input.asset!.scriptKey.toString('hex')}`;
			const file = inputFiles.get(key);
			if (!file)
				throw new TapError(
					TapchannelErrorCode.InvalidState,
					'merged asset sweep is missing an input proof file'
				);
			return file;
		});
		return packet.outputs.map((_, outIndex) =>
			createProofSuffixCustom(
				{
					finalTx: tx,
					template,
					block,
					vPkt: packet,
					outputCommitments: sweep.outputCommitments,
					outIndex,
					noSTXOProofs: !sweep.stxo,
					additionalInputs,
					allPackets: sweep.packets
				},
				nonAssetExclusionProofs(allocations)
			)
		);
	});
};
