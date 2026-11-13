import type { TapAddress } from '../address';
import { NUMS_KEY } from '../asset/burn';
import {
	assetCommitmentKey,
	assetId,
	tapCommitmentKey
} from '../asset/commitment';
import type { Asset } from '../asset/types';
import type { TapCommitment } from '../commitment/tap-commitment';
import {
	preimageFromBranch,
	preimageFromLeaf,
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../commitment/tapscript';
import { TapError, type TapErrorCode } from '../errors';
import type { Proof } from '../proof/proof';
import type { TaprootProof, TapscriptProof } from '../proof/taproot';
import { fromProofs } from '../tappsbt/create';
import {
	VOutputType,
	type Bip32Derivation,
	type TaprootBip32Derivation,
	type VOutput,
	type VOutputScriptKey,
	type VPacket
} from '../tappsbt/interface';
import type { ExclusionProofCreator } from './proof';
import { assertInputsUnique, validateVPacketVersions } from './send';

export const AllocationErrorCode = {
	MissingInputs: 'ERR_ALLOCATION_MISSING_INPUTS',
	MissingAllocations: 'ERR_ALLOCATION_MISSING_ALLOCATIONS',
	InputTypesNotEqual: 'ERR_ALLOCATION_INPUT_TYPES_NOT_EQUAL',
	InputGroupMismatch: 'ERR_ALLOCATION_INPUT_GROUP_MISMATCH',
	SumMismatch: 'ERR_ALLOCATION_SUM_MISMATCH',
	InvalidAmount: 'ERR_ALLOCATION_INVALID_AMOUNT',
	InvalidSibling: 'ERR_ALLOCATION_INVALID_SIBLING',
	MissingScriptKey: 'ERR_ALLOCATION_MISSING_SCRIPT_KEY',
	MissingSplitRoot: 'ERR_ALLOCATION_MISSING_SPLIT_ROOT',
	InvalidTemplate: 'ERR_ALLOCATION_INVALID_TEMPLATE',
	MissingCommitment: 'ERR_ALLOCATION_MISSING_COMMITMENT',
	AssetSpecifierMismatch: 'ERR_ALLOCATION_ASSET_SPECIFIER_MISMATCH'
} as const;

/** Ordinary on-chain allocations. Channel and HTLC allocations are excluded. */
export const AllocationType = { NoAssets: 0, ToLocal: 1, ToRemote: 2 } as const;
export type ScriptKeyGen = (id: Buffer) => VOutputScriptKey;
export const staticScriptKeyGen =
	(key: VOutputScriptKey): ScriptKeyGen =>
	() =>
		key;

export interface TapLeaf {
	script: Buffer;
	leafVersion?: number;
}

export interface Allocation {
	type: number;
	amount: bigint;
	outputIndex: number;
	splitRoot?: boolean;
	assetVersion?: number;
	internalKey?: Buffer;
	bip32Derivation?: Bip32Derivation[];
	taprootBip32Derivation?: TaprootBip32Derivation[];
	genScriptKey?: ScriptKeyGen;
	nonAssetLeaves?: TapLeaf[];
	siblingPreimage?: TapscriptPreimage;
	lockTime?: bigint;
	relativeLockTime?: bigint;
	proofDeliveryAddress?: string;
	altLeaves?: Asset[];
	address?: TapAddress;
	outputCommitment?: TapCommitment;
}

const fail = (code: TapErrorCode, message?: string): never => {
	throw new TapError(code, message);
};
const sum = (amounts: readonly bigint[]): bigint => {
	let total = 0n;
	for (const amount of amounts) {
		if (amount < 0n || amount > 0xffffffffffffffffn) {
			fail(AllocationErrorCode.InvalidAmount);
		}
		total += amount;
		if (total > 0xffffffffffffffffn) fail(AllocationErrorCode.InvalidAmount);
	}
	return total;
};

interface TreeNode {
	preimage: TapscriptPreimage;
	left?: TreeNode;
	right?: TreeNode;
}
const branch = (left: TreeNode, right: TreeNode): TreeNode => ({
	preimage: preimageFromBranch(
		tapscriptPreimageTapHash(left.preimage),
		tapscriptPreimageTapHash(right.preimage)
	),
	left,
	right
});

/** btcd's AssembleTaprootScriptTree ordering, including its odd-leaf fold. */
const leafTree = (leaves: readonly TapLeaf[]): TreeNode | undefined => {
	if (leaves.length > 32767) fail(AllocationErrorCode.InvalidSibling);
	const nodes = leaves.map((leaf) => ({
		preimage: preimageFromLeaf(leaf.script, leaf.leafVersion)
	}));
	if (nodes.length < 2) return nodes[0];
	const branches: TreeNode[] = [];
	for (let i = 0; i < nodes.length; i += 2) {
		if (i + 1 < nodes.length) branches.push(branch(nodes[i], nodes[i + 1]));
		else branches.push(branch(branches.pop() as TreeNode, nodes[i]));
	}
	while (branches.length > 1) {
		branches.push(
			branch(branches.shift() as TreeNode, branches.shift() as TreeNode)
		);
	}
	return branches[0];
};

export const createTapscriptProof = (
	leaves: readonly TapLeaf[]
): TapscriptProof => {
	const root = leafTree(leaves);
	if (!root) return { bip86: true, unknownOddTypes: [] };
	if (!root.left || !root.right) {
		return { tapPreimage1: root.preimage, bip86: false, unknownOddTypes: [] };
	}
	let first = root.left.preimage;
	let second = root.right.preimage;
	if (first.type === 1 && second.type === 0) [first, second] = [second, first];
	return {
		tapPreimage1: first,
		tapPreimage2: second,
		bip86: false,
		unknownOddTypes: []
	};
};

export const assetSortForInputs = (a: Asset, b: Asset): number =>
	a.amount !== b.amount
		? a.amount > b.amount
			? -1
			: 1
		: Buffer.compare(a.scriptKey, b.scriptKey);

/** Deterministic distribution over tranches, matching tapsend.DistributeCoins. */
export const distributeCoins = (
	inputs: readonly Proof[],
	allocations: readonly Allocation[],
	chainParamsHrp: string,
	interactive: boolean,
	version: number
): VPacket[] => {
	if (!inputs.length) fail(AllocationErrorCode.MissingInputs);
	if (!allocations.length) fail(AllocationErrorCode.MissingAllocations);
	const first = inputs[0].asset;
	for (const p of inputs) {
		if (p.asset.genesis.type !== first.genesis.type)
			fail(AllocationErrorCode.InputTypesNotEqual);
		if (!tapCommitmentKey(first).equals(tapCommitmentKey(p.asset)))
			fail(AllocationErrorCode.InputGroupMismatch);
	}
	for (const a of allocations) {
		if (a.siblingPreimage && a.nonAssetLeaves?.length)
			fail(AllocationErrorCode.InvalidSibling);
		if (a.type !== AllocationType.NoAssets && !a.genScriptKey)
			fail(AllocationErrorCode.MissingScriptKey);
		if (
			!Number.isInteger(a.outputIndex) ||
			a.outputIndex < 0 ||
			a.outputIndex > 0xffffffff
		)
			fail(AllocationErrorCode.InvalidTemplate);
		if (
			![0, 1, 2].includes(a.type) ||
			(a.type === AllocationType.NoAssets && a.amount !== 0n)
		)
			fail(AllocationErrorCode.InvalidTemplate);
	}
	if (!interactive && !allocations.some((a) => a.splitRoot))
		fail(AllocationErrorCode.MissingSplitRoot);
	if (allocations.filter((a) => a.splitRoot).length > 1)
		fail(AllocationErrorCode.InvalidTemplate);
	if (
		sum(inputs.map((p) => p.asset.amount)) !==
		sum(allocations.map((a) => a.amount))
	)
		fail(AllocationErrorCode.SumMismatch);
	const groups = new Map<string, Proof[]>();
	for (const p of inputs) {
		const id = assetId(p.asset).toString('hex');
		groups.set(id, [...(groups.get(id) ?? []), p]);
	}
	const pieces = [...groups.keys()].sort().map((id) => {
		const proofs = groups
			.get(id)!
			.sort((a, b) => assetSortForInputs(a.asset, b.asset));
		return {
			id: Buffer.from(id, 'hex'),
			available: sum(proofs.map((p) => p.asset.amount)),
			allocated: 0n,
			packet: fromProofs(proofs, chainParamsHrp, version)
		};
	});
	assertInputsUnique(pieces.map((p) => p.packet));
	for (const a of allocations) {
		if (a.type === AllocationType.NoAssets) continue;
		let toFill = a.amount;
		const sibling =
			a.siblingPreimage ?? leafTree(a.nonAssetLeaves ?? [])?.preimage;
		for (const p of pieces) {
			if (
				(p.available === 0n || toFill === 0n) &&
				(interactive || !a.splitRoot)
			)
				continue;
			const amount = toFill < p.available ? toFill : p.available;
			const consumeFully = p.allocated === 0n && toFill >= p.available;
			const tombstone = p.available === 0n || toFill === 0n;
			const split =
				!!a.splitRoot &&
				(tombstone || ((!interactive || !consumeFully) && !consumeFully));
			p.packet.outputs.push({
				amount,
				assetVersion: a.assetVersion ?? 0,
				type: split ? VOutputType.SplitRoot : VOutputType.Simple,
				interactive,
				anchorOutputIndex: a.outputIndex,
				anchorOutputInternalKey: a.internalKey,
				anchorOutputBip32Derivation: a.bip32Derivation ?? [],
				anchorOutputTaprootBip32Derivation: a.taprootBip32Derivation ?? [],
				anchorOutputTapscriptSibling: sibling,
				scriptKey: a.genScriptKey!(p.id),
				lockTime: a.lockTime ?? 0n,
				relativeLockTime: a.relativeLockTime ?? 0n,
				proofDeliveryAddress: a.proofDeliveryAddress,
				altLeaves: a.altLeaves ?? [],
				address: a.address
			});
			p.available -= amount;
			p.allocated += amount;
			toFill -= amount;
			if (toFill === 0n && interactive) break;
		}
	}
	const packets = pieces.map((p) => p.packet);
	validateVPacketVersions(packets);
	if (interactive) {
		for (const p of packets) {
			if (
				p.outputs.length > 1 &&
				!p.outputs.some((o) => o.type === VOutputType.SplitRoot)
			)
				p.outputs[0].type = VOutputType.SplitRoot;
		}
	}
	return packets;
};

const allocationFromOutput = (o: VOutput, local: boolean): Allocation => ({
	type: local ? AllocationType.ToLocal : AllocationType.ToRemote,
	amount: o.amount,
	outputIndex: o.anchorOutputIndex,
	splitRoot: local,
	assetVersion: o.assetVersion,
	internalKey: o.anchorOutputInternalKey,
	bip32Derivation: o.anchorOutputBip32Derivation,
	taprootBip32Derivation: o.anchorOutputTaprootBip32Derivation,
	genScriptKey: staticScriptKeyGen(o.scriptKey),
	siblingPreimage: o.anchorOutputTapscriptSibling,
	lockTime: o.lockTime,
	relativeLockTime: o.relativeLockTime,
	proofDeliveryAddress: o.proofDeliveryAddress,
	altLeaves: o.altLeaves,
	address: o.address
});

export const allocationsFromTemplate = (
	template: VPacket,
	inputSum: bigint
): { allocations: Allocation[]; interactive: boolean } => {
	const outs = template.outputs;
	if (!outs.length || outs.some((o) => o.interactive !== outs[0].interactive))
		fail(AllocationErrorCode.InvalidTemplate);
	const roots = outs.filter((o) => o.type === VOutputType.SplitRoot);
	if (roots.length > 1) fail(AllocationErrorCode.InvalidTemplate);
	const recipients = outs.filter((o) => o.type !== VOutputType.SplitRoot);
	const outputSum = sum(recipients.map((o) => o.amount));
	if (sum([inputSum]) < outputSum) fail(AllocationErrorCode.SumMismatch);
	const local: Allocation = roots.length
		? allocationFromOutput(roots[0], true)
		: {
				type: AllocationType.ToLocal,
				amount: 0n,
				outputIndex: Math.max(...outs.map((o) => o.anchorOutputIndex)) + 1,
				splitRoot: true,
				genScriptKey: staticScriptKeyGen({ pubKey: NUMS_KEY }),
				assetVersion: outs[0].assetVersion
		  };
	local.amount = inputSum - outputSum;
	return {
		allocations: [
			local,
			...recipients.map((o) => allocationFromOutput(o, false))
		],
		interactive: outs[0].interactive
	};
};

export const assignOutputCommitments = (
	allocations: Allocation[],
	commitments: Map<number, TapCommitment>
): void => {
	for (const a of allocations) {
		if (a.type === AllocationType.NoAssets) continue;
		const c = commitments.get(a.outputIndex);
		if (!c)
			fail(AllocationErrorCode.MissingCommitment, `output ${a.outputIndex}`);
		a.outputCommitment = c;
	}
};

/** Includes asset exclusions as well as the allocations' non-asset trees. */
export const nonAssetExclusionProofs =
	(allocations: readonly Allocation[]): ExclusionProofCreator =>
	(params) => {
		const nonAsset = allocations.filter(
			(a) =>
				a.type === AllocationType.NoAssets &&
				a.outputIndex !== params.outputIndex
		);
		const indexes = new Set(nonAsset.map((a) => a.outputIndex));
		const proofs: TaprootProof[] = [];
		const outputs = [...params.outputs].sort(
			(a, b) => Number(!a.commitment) - Number(!b.commitment)
		);
		for (const out of outputs) {
			if (
				out.outputIndex === params.outputIndex ||
				indexes.has(out.outputIndex)
			)
				continue;
			if (out.commitment) {
				const result = out.commitment.proof(
					tapCommitmentKey(params.asset),
					assetCommitmentKey(params.asset)
				);
				if (result.asset)
					fail(
						AllocationErrorCode.InvalidTemplate,
						'asset is committed in another output'
					);
				proofs.push({
					outputIndex: out.outputIndex,
					internalKey: out.internalKey,
					unknownOddTypes: [],
					commitmentProof: {
						proof: result.proof,
						tapSiblingPreimage: out.tapscriptSibling,
						stxoProofs: new Map(),
						spenderProofs: new Map(),
						unknownOddTypes: []
					}
				});
			} else {
				if (out.tapscriptSibling?.type === 1)
					fail(
						AllocationErrorCode.InvalidSibling,
						'branch output requires a non-asset allocation'
					);
				proofs.push({
					outputIndex: out.outputIndex,
					internalKey: out.internalKey,
					unknownOddTypes: [],
					tapscriptProof: {
						bip86: !out.tapscriptSibling,
						tapPreimage1: out.tapscriptSibling,
						unknownOddTypes: []
					}
				});
			}
		}
		for (const a of nonAsset) {
			if (!a.internalKey)
				fail(
					AllocationErrorCode.InvalidTemplate,
					'non-asset output lacks internal key'
				);
			proofs.push({
				outputIndex: a.outputIndex,
				internalKey: a.internalKey!,
				tapscriptProof: createTapscriptProof(a.nonAssetLeaves ?? []),
				unknownOddTypes: []
			});
		}
		return proofs;
	};
