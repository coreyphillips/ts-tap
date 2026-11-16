import { assetId, copyAsset, type Asset, type OutPoint } from '../asset';
import { TapError, type TapErrorCode } from '../errors';
import {
	decodeProof,
	encodeProof,
	proofOutPoint,
	type Proof
} from '../proof/proof';
import type { AnchorBlock } from '../proof/create';
import { decodeTx, encodeTx, type MsgTx } from '../proof/tx';
import type {
	AssetOutput,
	AuxLeaves,
	Commitment,
	TapLeaf
} from '../tapchannelmsg/interface';
import { VOutputType, VPacketVersion, type VPacket } from '../tappsbt';
import {
	allocationAuxLeaf,
	allocationFinalPkScript,
	allocationMatchesOutput,
	allocationTapscriptSibling,
	AllocationType,
	assignOutputCommitments,
	createOutputCommitments,
	createProofSuffixCustom,
	distributeCoins,
	hasSplitCommitment,
	inputAsset,
	nonAssetExclusionProofs,
	prepareOutputAssets,
	splitRootOutput,
	validateAllocation,
	type Allocation,
	type AnchorTemplate,
	type OutputCommitments
} from '../tapsend';
import { newInputSet } from '../tapscript/tx';
import { validateWitnesses } from '../vm/vm';
import { channelFundingScriptKey, channelFundingSpendWitness } from './scripts';
import { TapchannelErrorCode } from './errors';

export interface StxoFeatures {
	stxo: boolean;
	spender: boolean;
}
export interface BuildCommitmentRequest extends StxoFeatures {
	fundingProofs: readonly Proof[];
	fundingOutpoint: OutPoint;
	allocations: readonly Allocation[];
	chainParamsHrp: string;
}
export interface BuiltCommitment extends StxoFeatures {
	packets: VPacket[];
	allocations: Allocation[];
	outputCommitments: OutputCommitments;
	template: AnchorTemplate;
	/** Proofs reference this provisional transaction until close confirmation. */
	commitment: Commitment;
}

const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};
const sameOutpoint = (a: OutPoint, b: OutPoint): boolean =>
	a.index === b.index && a.hash.equals(b.hash);
const proofCopy = (proof: Proof): Proof => decodeProof(encodeProof(proof));
const leaf = (value: { script: Buffer; leafVersion?: number }): TapLeaf => ({
	script: Buffer.from(value.script),
	leafVersion: value.leafVersion ?? 0xc0
});

/** Validates every signed virtual input and each split output. */
export const validatePacketWitnesses = (packet: VPacket): void => {
	const split = hasSplitCommitment(packet);
	const root = split ? splitRootOutput(packet) : packet.outputs[0];
	if (!root?.asset)
		fail(
			TapchannelErrorCode.InvalidState,
			'packet output has not been prepared'
		);
	const splits = split
		? packet.outputs.map((output) => ({
				asset:
					output.type === VOutputType.SplitRoot
						? output.splitAsset!
						: output.asset!,
				outputIndex: output.anchorOutputIndex
			}))
		: [];
	validateWitnesses(
		root.asset!,
		splits,
		newInputSet(
			packet.inputs.map((input) => ({
				prevId: input.prevId,
				asset: inputAsset(input)
			}))
		)
	);
};

/** Set witnesses on the transfer root and every embedded split-root copy. */
export const setPacketWitnesses = (
	packet: VPacket,
	witnesses: readonly (readonly Buffer[])[]
): void => {
	if (witnesses.length !== packet.inputs.length)
		fail(
			TapchannelErrorCode.InvalidSignature,
			'witness count differs from input count'
		);
	const set = (asset: Asset): Asset => {
		const copied = copyAsset(asset);
		const split = copied.prevWitnesses[0]?.splitCommitment;
		const target = split ? split.rootAsset : copied;
		if (target.prevWitnesses.length !== witnesses.length)
			fail(
				TapchannelErrorCode.InvalidState,
				'asset input witness count differs'
			);
		target.prevWitnesses.forEach((witness, index) => {
			witness.txWitness = witnesses[index].map((item) => Buffer.from(item));
		});
		return copied;
	};
	const outputs = packet.outputs.map((output) => ({
		...output,
		asset: output.asset ? set(output.asset) : undefined,
		splitAsset: output.splitAsset ? set(output.splitAsset) : undefined
	}));
	const candidate = { ...packet, outputs };
	validatePacketWitnesses(candidate);
	packet.outputs = outputs;
};

/** No signing keys are needed to spend the asset-level channel funding tree. */
export const signCommitVirtualPackets = (packets: VPacket[]): void => {
	const unique = packets.length > 1;
	for (const packet of packets) {
		if (packet.inputs.length !== 1)
			fail(
				TapchannelErrorCode.InvalidFunding,
				'channel funding must have one input per asset ID'
			);
		const id = assetId(inputAsset(packet.inputs[0]));
		const expected = channelFundingScriptKey(unique ? id : undefined);
		if (!inputAsset(packet.inputs[0]).scriptKey.equals(expected))
			fail(
				TapchannelErrorCode.InvalidFunding,
				'unexpected asset funding script key'
			);
		prepareOutputAssets(packet);
		setPacketWitnesses(packet, [
			channelFundingSpendWitness(unique ? id : undefined)
		]);
	}
};

/** Modified BIP69 over the original Bitcoin keys before auxiliary leaves. */
export const sortAllocations = (allocations: Allocation[]): void => {
	const compare = (a: bigint, b: bigint): number =>
		a < b ? -1 : a > b ? 1 : 0;
	allocations.sort(
		(a, b) =>
			compare(a.btcAmount ?? 0n, b.btcAmount ?? 0n) ||
			Buffer.compare(
				a.sortTaprootKeyBytes ?? Buffer.alloc(0),
				b.sortTaprootKeyBytes ?? Buffer.alloc(0)
			) ||
			(a.sortCltv ?? 0) - (b.sortCltv ?? 0) ||
			compare(a.htlcIndex ?? 0n, b.htlcIndex ?? 0n)
	);
	allocations.forEach((allocation, index) => {
		allocation.outputIndex = index;
	});
};

/** Reorders host outputs by allocation identity, checking every output exactly once. */
export const customCommitSort = (
	tx: MsgTx,
	cltvs: number[],
	htlcIndexes: bigint[],
	allocations: readonly Allocation[]
): void => {
	if (
		tx.txOut.length !== allocations.length ||
		cltvs.length !== allocations.length ||
		htlcIndexes.length !== allocations.length
	)
		fail(
			TapchannelErrorCode.InvalidOutput,
			'allocation, output and metadata counts differ'
		);
	const used = new Set<number>();
	const outputIndexes = new Set<number>();
	const reordered = tx.txOut.map((output, index) => {
		const match = allocations.findIndex(
			(allocation, j) =>
				!used.has(j) &&
				allocationMatchesOutput(
					allocation,
					output.pkScript,
					output.value,
					cltvs[index],
					htlcIndexes[index]
				)
		);
		if (match < 0)
			return fail(
				TapchannelErrorCode.InvalidOutput,
				'output is not covered by any allocation'
			);
		const target = allocations[match].outputIndex;
		if (target < 0 || target >= allocations.length || outputIndexes.has(target))
			fail(
				TapchannelErrorCode.InvalidOutput,
				'invalid or duplicate allocation output index'
			);
		used.add(match);
		outputIndexes.add(target);
		return {
			target,
			output,
			cltv: cltvs[index],
			htlcIndex: htlcIndexes[index]
		};
	});
	reordered.sort((a, b) => a.target - b.target);
	tx.txOut = reordered.map((item) => item.output);
	reordered.forEach((item, index) => {
		cltvs[index] = item.cltv;
		htlcIndexes[index] = item.htlcIndex;
	});
	tx.txIn.sort(
		(a, b) =>
			Buffer.compare(
				Buffer.from(a.prevOut.hash).reverse(),
				Buffer.from(b.prevOut.hash).reverse()
			) || a.prevOut.index - b.prevOut.index
	);
};

export const fakeCommitTx = (
	fundingOutpoint: OutPoint,
	allocations: readonly Allocation[]
): MsgTx => {
	const ordered = [...allocations].sort(
		(a, b) => a.outputIndex - b.outputIndex
	);
	ordered.forEach((allocation, index) => {
		validateAllocation(allocation);
		if (allocation.outputIndex !== index || allocation.btcAmount === undefined)
			fail(
				TapchannelErrorCode.InvalidOutput,
				'allocation outputs must be contiguous and have Bitcoin values'
			);
	});
	return {
		version: 2,
		txIn: [
			{
				prevOut: {
					hash: Buffer.from(fundingOutpoint.hash),
					index: fundingOutpoint.index
				},
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0
			}
		],
		txOut: ordered.map((allocation) => ({
			value: allocation.btcAmount!,
			pkScript: allocationFinalPkScript(allocation)
		})),
		lockTime: 0
	};
};

const provisionalBlock = (): AnchorBlock => ({
	height: 0,
	header: {
		version: 0,
		prevBlock: Buffer.alloc(32),
		merkleRoot: Buffer.alloc(32),
		timestamp: 0,
		bits: 0,
		nonce: 0
	},
	txMerkleProof: { nodes: [], bits: [] }
});

const createProofs = (
	bundle: Omit<BuiltCommitment, 'commitment'>,
	tx: MsgTx,
	block: AnchorBlock
): void => {
	for (const packet of bundle.packets)
		for (let index = 0; index < packet.outputs.length; index++) {
			packet.outputs[index].proofSuffix = createProofSuffixCustom(
				{
					finalTx: tx,
					template: bundle.template,
					block,
					vPkt: packet,
					outputCommitments: bundle.outputCommitments,
					outIndex: index,
					noSTXOProofs: !bundle.stxo,
					allPackets: bundle.packets
				},
				nonAssetExclusionProofs(bundle.allocations)
			);
		}
};

export const toCommitment = (
	allocations: readonly Allocation[],
	packets: readonly VPacket[],
	features: StxoFeatures
): Commitment => {
	const auxLeaves: AuxLeaves = {
		outgoingHtlcLeaves: new Map(),
		incomingHtlcLeaves: new Map()
	};
	const result: Commitment = {
		localAssets: [],
		remoteAssets: [],
		outgoingHtlcAssets: new Map(),
		incomingHtlcAssets: new Map(),
		auxLeaves,
		...features
	};
	const collect = (allocation: Allocation): AssetOutput[] =>
		packets.flatMap((packet) =>
			packet.outputs
				.filter((output) => output.anchorOutputIndex === allocation.outputIndex)
				.map((output) => {
					if (!output.proofSuffix)
						return fail(
							TapchannelErrorCode.InvalidState,
							'missing channel output proof'
						);
					return {
						assetId: assetId(output.proofSuffix.asset),
						amount: output.amount,
						proof: proofCopy(output.proofSuffix)
					};
				})
		);
	for (const allocation of allocations) {
		if (allocation.type === AllocationType.NoAssets) continue;
		const outputLeaf = leaf(allocationAuxLeaf(allocation));
		const outputs = collect(allocation);
		switch (allocation.type) {
			case AllocationType.ToLocal:
				if (auxLeaves.localAuxLeaf)
					fail(
						TapchannelErrorCode.InvalidOutput,
						'duplicate local asset output'
					);
				auxLeaves.localAuxLeaf = outputLeaf;
				result.localAssets = outputs;
				break;
			case AllocationType.ToRemote:
				if (auxLeaves.remoteAuxLeaf)
					fail(
						TapchannelErrorCode.InvalidOutput,
						'duplicate remote asset output'
					);
				auxLeaves.remoteAuxLeaf = outputLeaf;
				result.remoteAssets = outputs;
				break;
			case AllocationType.HtlcIncoming:
			case AllocationType.HtlcOutgoing: {
				if (allocation.htlcIndex === undefined)
					fail(TapchannelErrorCode.InvalidHtlc, 'missing HTLC index');
				const outgoing = allocation.type === AllocationType.HtlcOutgoing;
				const assets = outgoing
					? result.outgoingHtlcAssets
					: result.incomingHtlcAssets;
				const leaves = outgoing
					? auxLeaves.outgoingHtlcLeaves
					: auxLeaves.incomingHtlcLeaves;
				if (assets.has(allocation.htlcIndex!))
					fail(
						TapchannelErrorCode.InvalidHtlc,
						'duplicate directional HTLC index'
					);
				assets.set(allocation.htlcIndex!, outputs);
				leaves.set(allocation.htlcIndex!, { auxLeaf: outputLeaf });
				break;
			}
			default:
				fail(
					TapchannelErrorCode.InvalidOutput,
					'second-level allocation is not a commitment output'
				);
		}
	}
	return result;
};

/** Synchronous asset commitment construction from the host's Bitcoin allocations. */
export const buildCommitment = (
	request: BuildCommitmentRequest
): BuiltCommitment => {
	if (!request.fundingProofs.length || (request.spender && !request.stxo))
		fail(
			TapchannelErrorCode.InvalidFunding,
			'invalid funding proofs or feature flags'
		);
	const ids = new Set<string>();
	const proofs = request.fundingProofs.map((proof) => {
		if (!sameOutpoint(proofOutPoint(proof), request.fundingOutpoint))
			fail(
				TapchannelErrorCode.InvalidFunding,
				'funding proofs disagree with the channel outpoint'
			);
		const id = assetId(proof.asset).toString('hex');
		if (ids.has(id))
			fail(
				TapchannelErrorCode.InvalidFunding,
				'funding must consolidate each asset ID'
			);
		ids.add(id);
		return proofCopy(proof);
	});
	const allocations = request.allocations.map((allocation) => ({
		...allocation,
		outputCommitment: undefined
	}));
	const packets = distributeCoins(
		proofs,
		allocations,
		request.chainParamsHrp,
		true,
		VPacketVersion.V1
	);
	signCommitVirtualPackets(packets);
	const outputCommitments = createOutputCommitments(packets, {
		noSTXOProofs: !request.stxo,
		spenderLeaves: request.spender
	});
	assignOutputCommitments(allocations, outputCommitments);
	const tx = fakeCommitTx(request.fundingOutpoint, allocations);
	const template: AnchorTemplate = {
		tx,
		inputs: [
			{ prevOut: request.fundingOutpoint, anchor: packets[0].inputs[0].anchor }
		],
		outputs: [...allocations]
			.sort((a, b) => a.outputIndex - b.outputIndex)
			.map((allocation) => ({
				internalKey: allocation.internalKey,
				bip32Derivation: [],
				trBip32Derivation: [],
				tapscriptSibling: allocationTapscriptSibling(allocation)
			}))
	};
	const bundle = {
		packets,
		allocations,
		outputCommitments,
		template,
		stxo: request.stxo,
		spender: request.spender
	};
	createProofs(bundle, tx, provisionalBlock());
	return { ...bundle, commitment: toCommitment(allocations, packets, request) };
};

/** Re-anchor a precomputed commitment to the real confirmed transaction. */
export const finalizeCommitmentProofs = (
	bundle: BuiltCommitment,
	finalTx: MsgTx,
	block: AnchorBlock
): Commitment => {
	const expected = bundle.template.tx;
	if (
		finalTx.txIn.length !== 1 ||
		!sameOutpoint(finalTx.txIn[0].prevOut, expected.txIn[0].prevOut) ||
		finalTx.txOut.length !== expected.txOut.length
	)
		fail(
			TapchannelErrorCode.InvalidOutput,
			'confirmed commitment differs from the negotiated transaction'
		);
	for (let i = 0; i < finalTx.txOut.length; i++) {
		if (
			finalTx.txOut[i].value !== expected.txOut[i].value ||
			!finalTx.txOut[i].pkScript.equals(expected.txOut[i].pkScript)
		)
			fail(
				TapchannelErrorCode.InvalidOutput,
				'confirmed commitment output differs'
			);
	}
	const copiedTx = decodeTx(encodeTx(finalTx));
	createProofs(bundle, copiedTx, block);
	return toCommitment(bundle.allocations, bundle.packets, bundle);
};
