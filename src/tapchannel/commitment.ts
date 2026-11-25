import {
	assetId,
	AssetType,
	copyAsset,
	tapCommitmentKey,
	type Asset,
	type OutPoint
} from '../asset';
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
	prepareAnchoringTemplate,
	prepareOutputAssets,
	splitRootOutput,
	validateAllocation,
	validateAnchorInputs,
	type Allocation,
	type AnchorTemplate,
	type OutputCommitments
} from '../tapsend';
import { newInputSet } from '../tapscript/tx';
import { validateWitnesses } from '../vm/vm';
import { channelFundingScriptKey, channelFundingSpendWitness } from './scripts';
import { jointFundingScript, jointFundingWitness } from './joint-funding';
import { virtualSigningRequest } from './signing';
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

/** Initial allocation signed by both contributors, expressed from this commitment's view. */
export interface JointCommitmentRequest extends BuildCommitmentRequest {
	firstKey: Buffer;
	secondKey: Buffer;
	balances: readonly {
		assetId: Buffer;
		local: bigint;
		remote: bigint;
		htlcs?: readonly { outputIndex: number; amount: bigint }[];
	}[];
}

export interface JointCommitmentSignature {
	assetId: Buffer;
	firstSignature: Buffer;
	secondSignature: Buffer;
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

const commitmentFundingProofs = (request: BuildCommitmentRequest): Proof[] => {
	if (!request.fundingProofs.length || (request.spender && !request.stxo))
		fail(
			TapchannelErrorCode.InvalidFunding,
			'invalid funding proofs or feature flags'
		);
	const ids = new Set<string>();
	return request.fundingProofs.map((proof) => {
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
};

/** Synchronous asset commitment construction from the host's Bitcoin allocations. */
export const buildCommitment = (
	request: BuildCommitmentRequest
): BuiltCommitment => {
	const proofs = commitmentFundingProofs(request);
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
	return assembleCommitment(request, allocations, packets);
};

function assembleCommitment(
	request: BuildCommitmentRequest,
	allocations: Allocation[],
	packets: VPacket[]
): BuiltCommitment {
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
}

function prepareJointPackets(request: JointCommitmentRequest): VPacket[] {
	const { scriptKey } = jointFundingScript(request.firstKey, request.secondKey);
	if (
		request.fundingProofs.length > 3 ||
		request.balances.length !== request.fundingProofs.length
	)
		fail(
			TapchannelErrorCode.InvalidFunding,
			'expected one balance per funded issuance'
		);
	const proofs = commitmentFundingProofs(request);
	const ordered = [...request.allocations].sort(
		(a, b) => a.outputIndex - b.outputIndex
	);
	const ownIndex = new Map<number, number>();
	const seenHtlcs = new Set<string>();
	const expected = new Map<number, bigint>();
	for (const [index, allocation] of ordered.entries()) {
		validateAllocation(allocation);
		if (allocation.outputIndex !== index || allocation.btcAmount === undefined)
			fail(
				TapchannelErrorCode.InvalidOutput,
				'expected contiguous Bitcoin outputs with values'
			);
		if (allocation.type === AllocationType.NoAssets) continue;
		if (
			allocation.type === AllocationType.ToLocal ||
			allocation.type === AllocationType.ToRemote
		) {
			if (ownIndex.has(allocation.type))
				fail(TapchannelErrorCode.InvalidOutput, 'duplicate holder allocation');
			ownIndex.set(allocation.type, index);
		} else if (
			allocation.type === AllocationType.HtlcIncoming ||
			allocation.type === AllocationType.HtlcOutgoing
		) {
			const key = allocation.type + '/' + allocation.htlcIndex;
			if (allocation.htlcIndex === undefined || seenHtlcs.has(key))
				fail(
					TapchannelErrorCode.InvalidHtlc,
					'missing or duplicate directional HTLC'
				);
			seenHtlcs.add(key);
		} else
			fail(
				TapchannelErrorCode.InvalidOutput,
				'unexpected joint commitment allocation'
			);
		expected.set(index, 0n);
	}
	const amounts = new Map<string, Map<number, bigint>>();
	for (const row of request.balances) {
		const id = row.assetId.toString('hex');
		if (amounts.has(id))
			fail(TapchannelErrorCode.InvalidFunding, 'duplicate joint issuance');
		const share = new Map<number, bigint>();
		const add = (index: number | undefined, value: bigint) => {
			if (typeof value !== 'bigint' || value < 0n)
				fail(TapchannelErrorCode.InvalidAmount, 'invalid funding balance');
			if (value === 0n) return;
			if (index === undefined || !expected.has(index) || share.has(index))
				return fail(
					TapchannelErrorCode.InvalidOutput,
					'missing or duplicate joint commitment output'
				);
			share.set(index, value);
			expected.set(index, expected.get(index)! + value);
		};
		add(ownIndex.get(AllocationType.ToLocal), row.local);
		add(ownIndex.get(AllocationType.ToRemote), row.remote);
		for (const h of row.htlcs ?? []) {
			const t = ordered[h.outputIndex]?.type;
			if (
				(t !== AllocationType.HtlcIncoming &&
					t !== AllocationType.HtlcOutgoing) ||
				h.amount === 0n
			)
				fail(
					TapchannelErrorCode.InvalidHtlc,
					'expected a funded directional HTLC output'
				);
			add(h.outputIndex, h.amount);
		}
		amounts.set(id, share);
	}
	for (const [index, amount] of expected)
		if (!amount || amount !== ordered[index].amount)
			fail(
				TapchannelErrorCode.InvalidOutput,
				'commitment output differs from the agreed balances'
			);
	const firstGroup = tapCommitmentKey(proofs[0].asset);
	const sorted = proofs.sort((a, b) =>
		Buffer.compare(assetId(a.asset), assetId(b.asset))
	);
	const packets = sorted.map((proof) => {
		const id = assetId(proof.asset);
		const balance = amounts.get(id.toString('hex'));
		if (
			!balance ||
			[...balance.values()].reduce((sum, n) => sum + n, 0n) !==
				proof.asset.amount ||
			proof.asset.amount <= 0n
		)
			return fail(
				TapchannelErrorCode.InvalidAmount,
				'opening allocation differs from the funded issuance'
			);
		if (
			proof.asset.genesis.type !== AssetType.Normal ||
			!proof.asset.scriptKey.equals(scriptKey) ||
			!tapCommitmentKey(proof.asset).equals(firstGroup)
		)
			return fail(
				TapchannelErrorCode.InvalidFunding,
				'issuance differs from the jointly funded asset'
			);
		const pieces = ordered
			.filter((allocation) => allocation.type !== AllocationType.NoAssets)
			.map((allocation) => ({
				...allocation,
				amount: balance.get(allocation.outputIndex) ?? 0n
			}));
		const [packet] = distributeCoins(
			[proof],
			pieces,
			request.chainParamsHrp,
			true,
			VPacketVersion.V1
		);
		prepareOutputAssets(packet);
		return packet;
	});
	validateAnchorInputs(prepareAnchoringTemplate(packets), packets);
	return packets;
}

/** Each side signs one asset VM digest for each issuance in each commitment view. */
export function jointCommitmentDigests(
	request: JointCommitmentRequest
): { assetId: Buffer; sigHash: Buffer }[] {
	const { leafScript } = jointFundingScript(
		request.firstKey,
		request.secondKey
	);
	const compressedKey = Buffer.concat([Buffer.from([2]), request.firstKey]);
	return prepareJointPackets(request).map((packet) => {
		const signing = virtualSigningRequest(
			packet,
			0,
			compressedKey,
			0,
			leafScript
		);
		return { assetId: signing.assetId, sigHash: signing.sigHash };
	});
}

/** Rebuild the exact allocations and validate both signatures in the VM before generating proofs. */
export function completeJointCommitment(
	request: JointCommitmentRequest,
	signatures: readonly JointCommitmentSignature[]
): BuiltCommitment {
	const packets = prepareJointPackets(request);
	if (signatures.length !== packets.length)
		fail(
			TapchannelErrorCode.InvalidSignature,
			'expected one signature pair per funded issuance'
		);
	for (const packet of packets) {
		const id = packet.inputs[0].prevId.id;
		const sig = signatures.find((item) => item.assetId.equals(id));
		if (!sig)
			return fail(
				TapchannelErrorCode.InvalidSignature,
				'missing signatures for a funded issuance'
			);
		setPacketWitnesses(packet, [
			jointFundingWitness(
				request.firstKey,
				sig.firstSignature,
				request.secondKey,
				sig.secondSignature
			)
		]);
	}
	return assembleCommitment(
		request,
		request.allocations.map((allocation) => ({
			...allocation,
			outputCommitment: undefined
		})),
		packets
	);
}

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
