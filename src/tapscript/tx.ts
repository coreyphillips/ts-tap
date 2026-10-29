import { TapError } from '../errors';
import { sha256, u64 } from '../encoding';
import { CompactedTree, type Node } from '../mssmt';
import type { Asset, OutPoint, PrevId } from '../asset/types';
import { ScriptVersionV0 } from '../asset/types';
import { encodePrevId } from '../asset/codec';
import { assetId, assetLeaf } from '../asset/commitment';
import { prevIdHash } from '../asset/genesis';
import {
	hasGenesisWitnessForGroup,
	needsGenesisWitnessForGroup,
	ZERO_PREV_ID
} from '../asset/predicates';
import type { MsgTx, TxIn, TxOut } from '../proof/tx';
import { TapscriptErrorCode } from './errors';
import { tapLeafHash, taprootSigHash } from './sighash';

/** The input assets of a transfer, keyed by {@link inputSetKey}. */
export type InputSet = Map<string, { prevId: PrevId; asset: Asset }>;

/** The key of a prev ID in an {@link InputSet}: the hex of its wire form. */
export const inputSetKey = (p: PrevId): string =>
	encodePrevId(p).toString('hex');

/** Builds an {@link InputSet} from prev IDs and the assets they name. */
export const newInputSet = (
	entries: Iterable<{ prevId: PrevId; asset: Asset }>
): InputSet => {
	const set: InputSet = new Map();
	for (const e of entries) set.set(inputSetKey(e.prevId), e);
	return set;
};

/** OP_1 <32-byte key>, Go's ComputeTaprootScript. */
export const computeTaprootScript = (witnessProgram: Uint8Array): Buffer =>
	Buffer.concat([Buffer.from([0x51, 0x20]), Buffer.from(witnessProgram)]);

/** The outpoint a virtual input spends: sha256(root hash || root sum) at 0. */
export const virtualTxInPrevOut = (root: Node): OutPoint => ({
	hash: sha256(root.nodeHash(), u64(root.nodeSum())),
	index: 0
});

/**
 * The asset with its witness stacks cleared. Every level the change touches is
 * copied, so the caller's asset is left alone.
 */
const withoutTxWitness = (a: Asset): Asset => ({
	...a,
	prevWitnesses: a.prevWitnesses.map((w) => ({ ...w, txWitness: [] }))
});

const newTxIn = (prevOut: OutPoint): TxIn => ({
	prevOut,
	signatureScript: Buffer.alloc(0),
	witness: [],
	sequence: 0xffffffff
});

/** The single input of a group genesis virtual tx: the asset at the zero prev ID. */
export const virtualGenesisTxIn = (
	newAsset: Asset
): { txIn: TxIn; inputTree: CompactedTree } => {
	const leafAsset = hasGenesisWitnessForGroup(newAsset)
		? {
				...newAsset,
				prevWitnesses: newAsset.prevWitnesses.map((w, i) =>
					i === 0 ? { ...w, txWitness: [] } : w
				)
		  }
		: newAsset;
	const inputTree = new CompactedTree();
	inputTree.insert(prevIdHash(ZERO_PREV_ID), assetLeaf(leafAsset));
	return { txIn: newTxIn(virtualTxInPrevOut(inputTree.root())), inputTree };
};

const virtualTxIn = (
	newAsset: Asset,
	prevAssets: InputSet
): { txIn: TxIn; inputTree: CompactedTree } => {
	const inputTree = new CompactedTree();
	const consumed = new Set<string>();
	for (const w of newAsset.prevWitnesses) {
		if (!w.prevId) {
			throw new TapError(TapscriptErrorCode.NoInputs, 'prevID is nil');
		}
		const key = inputSetKey(w.prevId);
		const prev = prevAssets.get(key);
		if (!prev) {
			throw new TapError(
				TapscriptErrorCode.NoInputs,
				'unable to make virtual txIn'
			);
		}
		inputTree.insert(prevIdHash(w.prevId), assetLeaf(prev.asset));
		consumed.add(key);
	}
	if (consumed.size !== prevAssets.size) {
		throw new TapError(TapscriptErrorCode.InputMismatch);
	}
	return { txIn: newTxIn(virtualTxInPrevOut(inputTree.root())), inputTree };
};

/**
 * The virtual output: a root asset pays to its split commitment root, any
 * other asset to a one-leaf tree over itself without witness stacks.
 */
export const virtualTxOut = (txAsset: Asset): TxOut => {
	if (txAsset.splitCommitmentRoot) {
		return {
			value: txAsset.splitCommitmentRoot.sum,
			pkScript: computeTaprootScript(txAsset.splitCommitmentRoot.hash)
		};
	}
	const groupKey = txAsset.groupKey
		? txAsset.groupKey.groupPubKey.subarray(1)
		: Buffer.alloc(32);
	const key = sha256(groupKey, assetId(txAsset), txAsset.scriptKey.subarray(1));
	const tree = new CompactedTree();
	tree.insert(key, assetLeaf(withoutTxWitness(txAsset)));
	return {
		value: txAsset.amount,
		pkScript: computeTaprootScript(tree.root().nodeHash())
	};
};

/**
 * The virtual transaction of a state transition: one input committing to all
 * input assets and one output committing to the new asset. Returns the input
 * tree too.
 */
export const virtualTx = (
	newAsset: Asset,
	prevAssets: InputSet
): { tx: MsgTx; inputTree: CompactedTree } => {
	const { txIn, inputTree } =
		needsGenesisWitnessForGroup(newAsset) || hasGenesisWitnessForGroup(newAsset)
			? virtualGenesisTxIn(newAsset)
			: virtualTxIn(newAsset, prevAssets);
	const txOut = virtualTxOut(newAsset);
	return {
		tx: { version: 2, txIn: [txIn], txOut: [txOut], lockTime: 0 },
		inputTree
	};
};

/**
 * A copy of the virtual tx for signing or validating one input: the asset's
 * lock times, the input index as the prevout index and the given witness.
 * Like Go, the 64-bit lock times are truncated to 32 bits.
 */
export const virtualTxWithInput = (
	tx: MsgTx,
	lockTime: bigint,
	relativeLockTime: bigint,
	idx: number,
	witness: Buffer[]
): MsgTx => {
	const [first, ...rest] = tx.txIn;
	return {
		...tx,
		lockTime: Number(BigInt.asUintN(32, lockTime)),
		txIn: [
			{
				...first,
				prevOut: { hash: first.prevOut.hash, index: idx },
				sequence: Number(BigInt.asUintN(32, relativeLockTime)),
				witness
			},
			...rest
		],
		txOut: tx.txOut.slice()
	};
};

/** The P2TR prevout of an input asset, paying to its script key. */
export const inputAssetPrevOut = (prevAsset: Asset): TxOut => {
	if (prevAsset.scriptVersion !== ScriptVersionV0) {
		throw new TapError(TapscriptErrorCode.InvalidScriptVersion);
	}
	return {
		value: prevAsset.amount,
		pkScript: computeTaprootScript(prevAsset.scriptKey.subarray(1))
	};
};

/** The P2TR prevout of a group genesis, paying to the group key. */
export const inputGenesisAssetPrevOut = (prevAsset: Asset): TxOut => {
	if (prevAsset.scriptVersion !== ScriptVersionV0) {
		throw new TapError(TapscriptErrorCode.InvalidScriptVersion);
	}
	if (!prevAsset.groupKey) {
		throw new TapError(TapscriptErrorCode.NoInputs, 'asset has no group key');
	}
	return {
		value: prevAsset.amount,
		pkScript: computeTaprootScript(prevAsset.groupKey.groupPubKey.subarray(1))
	};
};

/** The key path sighash of input `idx` of a virtual tx, Go's InputKeySpendSigHash. */
export const inputKeySpendSigHash = (
	tx: MsgTx,
	input: Asset,
	newAsset: Asset,
	idx: number,
	hashType: number
): Buffer =>
	taprootSigHash(
		virtualTxWithInput(
			tx,
			newAsset.lockTime,
			newAsset.relativeLockTime,
			idx,
			[]
		),
		[inputAssetPrevOut(input)],
		0,
		hashType
	);

/** The script path sighash of input `idx` of a virtual tx, Go's InputScriptSpendSigHash. */
export const inputScriptSpendSigHash = (
	tx: MsgTx,
	input: Asset,
	newAsset: Asset,
	idx: number,
	hashType: number,
	leafScript: Buffer,
	leafVersion = 0xc0
): Buffer =>
	taprootSigHash(
		virtualTxWithInput(
			tx,
			newAsset.lockTime,
			newAsset.relativeLockTime,
			idx,
			[]
		),
		[inputAssetPrevOut(input)],
		0,
		hashType,
		{ leafHash: tapLeafHash(leafScript, leafVersion) }
	);
