import { TapError, type TapErrorCode } from '../errors';
import type { Asset, Witness } from '../asset/types';
import { AssetType, ScriptVersionV0 } from '../asset/types';
import { assetId, assetLeaf, isSameGroup } from '../asset/commitment';
import {
	hasGenesisWitness,
	hasGenesisWitnessForGroup,
	hasSplitCommitmentWitness,
	isUnSpendable,
	ZERO_PREV_ID
} from '../asset/predicates';
import { splitLocatorHash, type SplitAsset } from '../commitment/split';
import { ComputedNode } from '../mssmt/node';
import { verifyMerkleProof } from '../mssmt/proof';
import type { ChainLookup } from '../asset/chain';
import type { MsgTx, TxOut } from '../tx';
import {
	inputAssetPrevOut,
	inputGenesisAssetPrevOut,
	inputSetKey,
	newInputSet,
	virtualTx,
	virtualTxWithInput,
	type InputSet
} from '../tapscript/tx';
import { verifyTaprootInput } from '../tapscript/script';
import { SigHashType } from '../tapscript/sighash';
import { VmError, VmErrorCode } from './errors';

/** txscript.LockTimeThreshold: lock times below it are block heights. */
const LOCK_TIME_THRESHOLD = 500_000_000n;
const SEQUENCE_LOCK_TIME_DISABLED = 1n << 31n;
const SEQUENCE_LOCK_TIME_IS_SECONDS = 1n << 22n;
const SEQUENCE_LOCK_TIME_MASK = 0xffffn;
const SEQUENCE_LOCK_TIME_GRANULARITY = 9n;

/** Go's unixToInternal: seconds from year 1 to the Unix epoch. */
const UNIX_TO_INTERNAL = 62_135_596_800n;

/**
 * The seconds Go's Time.Before compares for time.Unix(int64(sec), 0). tapd
 * casts the asset's uint64 lock time to int64, and time.Unix adds the year 1
 * offset with int64 wraparound. A lock time from 2^63 - UNIX_TO_INTERNAL up
 * therefore lands before any block time and never holds the asset back. This
 * looks wrong but is tapd's consensus behaviour, so keep it.
 */
const goUnixSeconds = (sec: bigint): bigint =>
	BigInt.asIntN(64, BigInt.asIntN(64, sec) + UNIX_TO_INTERNAL);

export interface EngineOptions {
	/** Height the transition is checked at; defaults to the chain tip. */
	blockHeight?: number;
	/** Required unless time lock validation is skipped. */
	chainLookup?: ChainLookup;
	skipTimeLockValidation?: boolean;
	/**
	 * Require each witness to verify at least one signature, and every
	 * signature to commit to the virtual output. Go has no such rule. A
	 * challenge witness needs it, as its output is all that names the
	 * challenge.
	 */
	requireSignedOutput?: boolean;
}

/**
 * Throws unless a signature with `hashType` commits to the virtual output.
 * The virtual tx has one input and one output, so only SIGHASH_NONE leaves
 * the output out.
 */
const checkSignsOutput = (hashType: number): void => {
	if ((hashType & 0x03) === SigHashType.None) {
		throw new VmError(
			VmErrorCode.InvalidSigHashFlag,
			`sighash type 0x${hashType.toString(16)} does not sign the output`
		);
	}
};

const noInputs = (msg: string): VmError =>
	new VmError(VmErrorCode.NoInputs, msg);

const transferWitness = (msg: string, innerCode?: TapErrorCode): VmError =>
	new VmError(VmErrorCode.InvalidTransferWitness, msg, innerCode);

const lookupPrev = (prevAssets: InputSet, w: Witness, what: string): Asset => {
	if (!w.prevId) throw noInputs(`nil prev_id at ${what}`);
	const prev = prevAssets.get(inputSetKey(w.prevId));
	if (!prev) throw noInputs(`no prev asset for ${what}`);
	return prev.asset;
};

/** Go's matchesAssetParams: the new asset may only continue the input's asset. */
const matchesAssetParams = (
	newAsset: Asset,
	prevAsset: Asset,
	prevWitness: Witness
): void => {
	const prevId = prevWitness.prevId;
	if (!prevId || !prevId.scriptKey.equals(prevAsset.scriptKey)) {
		throw new VmError(VmErrorCode.ScriptKeyMismatch);
	}
	const prevAssetId = assetId(prevAsset);
	if (
		!prevId.id.equals(prevAssetId) ||
		!assetId(newAsset).equals(prevAssetId) ||
		!isSameGroup(newAsset.groupKey, prevAsset.groupKey)
	) {
		throw new VmError(VmErrorCode.IdMismatch);
	}
	if (newAsset.genesis.type !== prevAsset.genesis.type) {
		throw new VmError(VmErrorCode.TypeMismatch);
	}
};

/**
 * Checks a split asset's split commitment proof against the root asset's
 * split commitment root. The split leaf is the split asset without its split
 * commitment and with the root's lock times.
 */
export const verifySplitCommitmentProof = (
	rootAsset: Asset,
	splitAsset: SplitAsset
): void => {
	const root = rootAsset.splitCommitmentRoot;
	if (!root) throw new VmError(VmErrorCode.NoSplitCommitment);
	const split = splitAsset.asset;
	if (!hasSplitCommitmentWitness(split)) {
		throw new VmError(VmErrorCode.InvalidSplitCommitmentWitness);
	}
	const splitWitness = split.prevWitnesses[0];
	const leafAsset: Asset = {
		...split,
		prevWitnesses: split.prevWitnesses.map((w, i) =>
			i === 0 ? { ...w, splitCommitment: undefined } : w
		),
		lockTime: rootAsset.lockTime,
		relativeLockTime: rootAsset.relativeLockTime
	};
	const key = splitLocatorHash({
		outputIndex: splitAsset.outputIndex,
		assetId: assetId(split),
		scriptKey: split.scriptKey,
		amount: split.amount
	});
	const rootNode = new ComputedNode(root.hash, root.sum);
	if (
		!verifyMerkleProof(
			key,
			assetLeaf(leafAsset),
			splitWitness.splitCommitment!.proof,
			rootNode
		)
	) {
		throw new VmError(VmErrorCode.InvalidSplitCommitmentProof);
	}
};

const checkLockTime = async (
	newAsset: Asset,
	witness: Witness,
	blockHeight: number,
	chain: ChainLookup
): Promise<void> => {
	const lockTime = newAsset.lockTime;
	if (lockTime !== 0n) {
		if (lockTime > LOCK_TIME_THRESHOLD) {
			const meanTime = await chain.meanBlockTimestamp(blockHeight);
			if (goUnixSeconds(BigInt(meanTime)) < goUnixSeconds(lockTime)) {
				throw new VmError(
					VmErrorCode.UnfinalizedAsset,
					`block_time=${meanTime}, min_time=${lockTime}`
				);
			}
		} else if (BigInt(blockHeight) < BigInt.asUintN(32, lockTime)) {
			throw new VmError(
				VmErrorCode.UnfinalizedAsset,
				`block_height=${blockHeight}, lock_time=${lockTime}`
			);
		}
	}

	const sequence = newAsset.relativeLockTime;
	if (sequence === 0n) return;
	const inputHeight = await chain.txBlockHeight(witness.prevId!.outPoint.hash);
	const relativeLock = sequence & SEQUENCE_LOCK_TIME_MASK;
	if ((sequence & SEQUENCE_LOCK_TIME_DISABLED) !== 0n) return;
	if (inputHeight === 0) {
		throw new VmError(
			VmErrorCode.UnknownInputHeight,
			'unknown confirm height for input'
		);
	}
	if ((sequence & SEQUENCE_LOCK_TIME_IS_SECONDS) !== 0n) {
		const inMedianTime = await chain.meanBlockTimestamp(inputHeight - 1);
		const minTime =
			BigInt(inMedianTime) +
			(relativeLock << SEQUENCE_LOCK_TIME_GRANULARITY) -
			1n;
		const meanTime = await chain.meanBlockTimestamp(blockHeight);
		if (BigInt(meanTime) < minTime) {
			throw new VmError(
				VmErrorCode.UnfinalizedAsset,
				`block_time=${meanTime}, min_time=${minTime}`
			);
		}
		return;
	}
	const minHeight = BigInt(inputHeight) + relativeLock;
	if (BigInt(blockHeight) < minHeight) {
		throw new VmError(
			VmErrorCode.UnfinalizedAsset,
			`block_height=${blockHeight}, min_height=${minHeight}`
		);
	}
};

/**
 * The Taproot Asset VM, Go's vm.Engine. It checks that `newAsset` is a valid
 * transition from `prevAssets`, that each split asset is committed to by the
 * root, and runs every input witness. It never mutates its arguments.
 */
export class Engine {
	private readonly newAsset: Asset;
	private readonly splitAssets: readonly SplitAsset[];
	private prevAssets: InputSet;
	private readonly opts: EngineOptions;

	constructor(
		newAsset: Asset,
		splitAssets: readonly SplitAsset[],
		prevAssets: InputSet,
		opts: EngineOptions = {}
	) {
		this.newAsset = newAsset;
		this.splitAssets = splitAssets;
		this.prevAssets = prevAssets;
		this.opts = opts;
	}

	/** Resolves when the transition is valid; rejects with a VmError otherwise. */
	async execute(): Promise<void> {
		const a = this.newAsset;
		if (hasGenesisWitness(a)) {
			if (this.splitAssets.length > 0 || this.prevAssets.size > 0) {
				throw new VmError(VmErrorCode.InvalidGenesisStateTransition);
			}
			// A grouped genesis must carry a witness for the group key.
			if (a.groupKey) {
				throw new VmError(VmErrorCode.InvalidGenesisStateTransition);
			}
			return;
		}
		if (hasGenesisWitnessForGroup(a)) {
			if (this.splitAssets.length > 0 || this.prevAssets.size > 0) {
				throw new VmError(VmErrorCode.InvalidGenesisStateTransition);
			}
			this.prevAssets = newInputSet([{ prevId: ZERO_PREV_ID, asset: a }]);
		}
		for (const s of this.splitAssets) this.validateSplit(s);
		await this.validateStateTransition();
	}

	/**
	 * Go's ValidateWitnesses: checks every split and every input witness of a
	 * transfer that may not be complete yet, without the amount or time lock
	 * checks of {@link execute}.
	 */
	validateWitnesses(): void {
		const a = this.newAsset;
		for (const s of this.splitAssets) this.validateSplit(s);
		if (a.prevWitnesses.length === 0) throw noInputs('prev witness zero');
		if (
			a.genesis.type === AssetType.Collectible &&
			a.prevWitnesses.length > 1
		) {
			throw transferWitness('collectible has more than one prev input');
		}
		const { tx } = virtualTx(a, this.prevAssets);
		a.prevWitnesses.forEach((witness, idx) => {
			const prevAsset = lookupPrev(
				this.prevAssets,
				witness,
				`witness_idx=${idx}`
			);
			this.validateWitnessV0(tx, idx, witness, prevAsset);
		});
	}

	private validateSplit(splitAsset: SplitAsset): void {
		const a = this.newAsset;
		if (a.genesis.type !== splitAsset.asset.genesis.type) {
			throw new VmError(VmErrorCode.InvalidSplitAssetType);
		}
		if (!a.splitCommitmentRoot) {
			throw new VmError(VmErrorCode.NoSplitCommitment);
		}
		if (!hasSplitCommitmentWitness(splitAsset.asset)) {
			throw new VmError(VmErrorCode.InvalidSplitCommitmentWitness);
		}
		if (a.prevWitnesses.length === 0) throw noInputs('prev witness zero');
		const rootWitness = a.prevWitnesses[0];
		const prevAsset = lookupPrev(this.prevAssets, rootWitness, 'root witness');
		matchesAssetParams(splitAsset.asset, prevAsset, rootWitness);
		if (a.amount === 0n && !isUnSpendable(a)) {
			throw new VmError(VmErrorCode.InvalidRootAsset);
		}
		if (splitAsset.asset.amount === 0n && !isUnSpendable(splitAsset.asset)) {
			throw new VmError(VmErrorCode.InvalidRootAsset);
		}
		verifySplitCommitmentProof(a, splitAsset);
	}

	private async validateStateTransition(): Promise<void> {
		const a = this.newAsset;
		if (a.prevWitnesses.length === 0) throw noInputs('prev witness zero');
		if (
			a.genesis.type === AssetType.Collectible &&
			a.prevWitnesses.length > 1
		) {
			throw transferWitness('collectible has more than one prev input');
		}
		const { tx, inputTree } = virtualTx(a, this.prevAssets);
		const inputAmount = inputTree.root().nodeSum();
		if (a.amount > inputAmount) {
			throw new VmError(
				VmErrorCode.AmountMismatch,
				`asset amount=${a.amount} exceeds input amount=${inputAmount}`
			);
		}
		if (inputAmount !== tx.txOut[0].value) {
			throw new VmError(
				VmErrorCode.AmountMismatch,
				`expected output value=${inputAmount}, got=${tx.txOut[0].value}`
			);
		}

		for (let idx = 0; idx < a.prevWitnesses.length; idx++) {
			const witness = a.prevWitnesses[idx];
			const prevAsset = lookupPrev(
				this.prevAssets,
				witness,
				`witness_idx=${idx}`
			);
			if (!this.opts.skipTimeLockValidation) {
				const chain = this.opts.chainLookup;
				if (!chain) {
					throw new VmError(
						VmErrorCode.NoChainLookup,
						'chain lookup required for time lock validation'
					);
				}
				const tip = await chain.currentHeight();
				await checkLockTime(a, witness, this.opts.blockHeight ?? tip, chain);
			}
			if (prevAsset.scriptVersion !== ScriptVersionV0) {
				throw new VmError(VmErrorCode.InvalidScriptVersion);
			}
			this.validateWitnessV0(tx, idx, witness, prevAsset);
		}
	}

	private validateWitnessV0(
		tx: MsgTx,
		inputIdx: number,
		witness: Witness,
		prevAsset: Asset
	): void {
		if (prevAsset.scriptVersion !== ScriptVersionV0) {
			throw new VmError(VmErrorCode.InvalidScriptVersion);
		}
		if (witness.txWitness.length === 0) {
			throw transferWitness('input has no witness');
		}
		let prevOut: TxOut;
		if (hasGenesisWitnessForGroup(this.newAsset)) {
			prevOut = inputGenesisAssetPrevOut(prevAsset);
		} else {
			if (!witness.prevId) throw transferWitness('input has nil prev ID');
			matchesAssetParams(this.newAsset, prevAsset, witness);
			prevOut = inputAssetPrevOut(prevAsset);
		}
		const txCopy = virtualTxWithInput(
			tx,
			this.newAsset.lockTime,
			this.newAsset.relativeLockTime,
			inputIdx,
			witness.txWitness
		);
		let sigs = 0;
		const onSig = this.opts.requireSignedOutput
			? (hashType: number): void => {
					checkSignsOutput(hashType);
					sigs++;
			  }
			: undefined;
		try {
			verifyTaprootInput(txCopy, 0, [prevOut], onSig);
			if (onSig && sigs === 0) {
				throw new VmError(
					VmErrorCode.InvalidSigHashFlag,
					'witness verifies no signature'
				);
			}
		} catch (e) {
			if (e instanceof TapError) {
				throw transferWitness(e.message, e.code);
			}
			throw e;
		}
	}
}

/** Go's vm.ValidateWitnesses. Throws a VmError for the first bad witness. */
export const validateWitnesses = (
	newAsset: Asset,
	splitAssets: readonly SplitAsset[],
	prevAssets: InputSet
): void => new Engine(newAsset, splitAssets, prevAssets).validateWitnesses();
