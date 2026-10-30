import { ecc, parseCompressedPubKey, tweakPubKey } from '../crypto/keys';
import { TAPROOT_NUMS_KEY } from '../crypto/pedersen';
import { expectLength, taggedHash, U64_MAX } from '../encoding';
import { TapError } from '../errors';
import { tapBranchHash, tapLeafHash } from '../tapscript/sighash';
import type { TapLeaf } from '../tapchannelmsg/interface';
import { TapchannelErrorCode } from './errors';

export interface ScriptTree {
	internalKey: Buffer;
	taprootKey: Buffer;
	tapscriptRoot: Buffer;
	leaves: TapLeaf[];
	/** One control block for each leaf, in the caller's original order. */
	controlBlocks: Buffer[];
}

interface Node {
	hash: Buffer;
	indexes: number[];
}

/** The same pair/fold order as btcd AssembleTaprootScriptTree. */
export const createScriptTree = (
	internalKey: Buffer,
	leaves: readonly TapLeaf[]
): ScriptTree => {
	const key = parseCompressedPubKey(internalKey);
	if (!leaves.length || leaves.length > 32767)
		throw new TapError(
			TapchannelErrorCode.InvalidScript,
			'invalid script tree leaf count'
		);
	const proofs: Buffer[][] = leaves.map(() => []);
	const nodes = leaves.map((leaf, index) => {
		if (leaf.leafVersion !== 0xc0)
			throw new TapError(
				TapchannelErrorCode.InvalidScript,
				'channel scripts require tapscript leaves'
			);
		return {
			hash: tapLeafHash(leaf.script, leaf.leafVersion),
			indexes: [index]
		};
	});
	const branch = (left: Node, right: Node): Node => {
		for (const index of left.indexes) proofs[index].push(right.hash);
		for (const index of right.indexes) proofs[index].push(left.hash);
		return {
			hash: tapBranchHash(left.hash, right.hash),
			indexes: [...left.indexes, ...right.indexes]
		};
	};
	const branches: Node[] = [];
	for (let i = 0; i < nodes.length; i += 2) {
		if (i + 1 < nodes.length) branches.push(branch(nodes[i], nodes[i + 1]));
		else if (branches.length) branches.push(branch(branches.pop()!, nodes[i]));
		else branches.push(nodes[i]);
	}
	while (branches.length > 1)
		branches.push(branch(branches.shift()!, branches.shift()!));
	const root = branches[0].hash;
	const output = tweakPubKey(
		key.subarray(1),
		taggedHash('TapTweak', key.subarray(1), root)
	);
	return {
		internalKey: key,
		taprootKey: output,
		tapscriptRoot: Buffer.from(root),
		leaves: leaves.map((leaf) => ({
			leafVersion: leaf.leafVersion,
			script: Buffer.from(leaf.script)
		})),
		controlBlocks: leaves.map((leaf, index) =>
			Buffer.concat([
				Buffer.from([leaf.leafVersion | (output[0] & 1)]),
				key.subarray(1),
				...proofs[index]
			])
		)
	};
};

/**
 * Asset-level funding script. Bitcoin ownership is enforced by the host's
 * 2-of-2 funding output. This OP_TRUE script must never be used as its Bitcoin script.
 */
export const channelFundingScriptTree = (assetId?: Buffer): ScriptTree => {
	const leaves: TapLeaf[] = [
		{ leafVersion: 0xc0, script: Buffer.from([0x51]) }
	];
	if (assetId !== undefined)
		leaves.push({
			leafVersion: 0xc0,
			script: Buffer.concat([
				Buffer.from([0x6a, 0x20]),
				expectLength(assetId, 32, 'asset ID')
			])
		});
	return createScriptTree(TAPROOT_NUMS_KEY, leaves);
};

export const channelFundingSpendWitness = (assetId?: Buffer): Buffer[] => {
	const tree = channelFundingScriptTree(assetId);
	return [
		Buffer.from(tree.leaves[0].script),
		Buffer.from(tree.controlBlocks[0])
	];
};

/** The asset script key uses x-only normalization, like asset.NewScriptKey. */
export const channelFundingScriptKey = (assetId?: Buffer): Buffer =>
	Buffer.concat([
		Buffer.from([2]),
		channelFundingScriptTree(assetId).taprootKey.subarray(1)
	]);

const CURVE_N =
	0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const scalar = (n: bigint): Buffer =>
	Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

export const scriptKeyTweakFromHtlcIndex = (index: bigint): Buffer => {
	if (typeof index !== 'bigint' || index < 0n || index > U64_MAX)
		throw new TapError(
			TapchannelErrorCode.InvalidHtlc,
			'HTLC index must fit uint64'
		);
	return scalar(index === U64_MAX ? 1n : index + 1n);
};

export const tweakPubKeyWithIndex = (
	publicKey: Buffer,
	index: bigint
): Buffer => {
	const result = ecc.pointAddScalar(
		parseCompressedPubKey(publicKey),
		scriptKeyTweakFromHtlcIndex(index),
		true
	);
	if (!result)
		throw new TapError(
			TapchannelErrorCode.InvalidScript,
			'HTLC key tweak is infinity'
		);
	return Buffer.from(result);
};

export const tweakHtlcTree = (tree: ScriptTree, index: bigint): ScriptTree =>
	createScriptTree(tweakPubKeyWithIndex(tree.internalKey, index), tree.leaves);

export const addTweakWithIndex = (
	tweak: Buffer | undefined,
	index: bigint
): Buffer => {
	if (tweak !== undefined && tweak.length !== 0)
		expectLength(tweak, 32, 'single tweak');
	const base = tweak?.length ? BigInt(`0x${tweak.toString('hex')}`) : 0n;
	return scalar(
		(base + BigInt(`0x${scriptKeyTweakFromHtlcIndex(index).toString('hex')}`)) %
			CURVE_N
	);
};
