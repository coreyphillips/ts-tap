import { TapError } from '../errors';
import { addAltLeafKeysVerifyUnique } from '../asset/alt-leaf';
import { NUMS_KEY } from '../asset/burn';
import { encodePrevId } from '../asset/codec';
import {
	assetCommitmentKey,
	assetId,
	tapCommitmentKey
} from '../asset/commitment';
import { copyAsset } from '../asset/copy';
import {
	hasSplitCommitmentWitness,
	isBurn,
	isUnSpendable
} from '../asset/predicates';
import { collectSpenders, collectSTXO } from '../asset/spender';
import {
	AssetType,
	AssetVersion,
	type Asset,
	type OutPoint
} from '../asset/types';
import {
	newSplitCommitment,
	splitLocatorHash,
	type SplitAsset,
	type SplitCommitmentInput,
	type SplitLocator
} from '../commitment/split';
import {
	TapCommitment,
	TapCommitmentVersion,
	trimSplitWitnesses
} from '../commitment/tap-commitment';
import {
	decodeTapscriptPreimage,
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../commitment/tapscript';
import type { AssetSigner } from '../keychain';
import { fromPsbtKeyDescriptor } from '../keychain';
import { taprootOutputKey } from '../proof/taproot';
import type { MsgTx, TxIn } from '../proof/tx';
import { SigHashType, tapLeafHash } from '../tapscript/sighash';
import {
	computeTaprootScript,
	inputKeySpendSigHash,
	inputScriptSpendSigHash,
	newInputSet,
	virtualTx,
	type InputSet
} from '../tapscript/tx';
import {
	keyDescFromBip32Derivation,
	VOutputType,
	VPacketVersion,
	type Anchor,
	type Bip32Derivation,
	type TaprootBip32Derivation,
	type VInput,
	type VOutput,
	type VPacket
} from '../tappsbt/interface';
import { validateWitnesses } from '../vm/vm';
import { TapsendErrorCode } from './errors';

/** Value of each placeholder anchor output, Go's DummyAmtSats. */
export const DUMMY_AMT_SATS = 1_000n;

/** Commitments of a transfer's anchor outputs, by anchor output index. */
export type OutputCommitments = Map<number, TapCommitment>;

const fail = (code: TapsendErrorCode, msg?: string): never => {
	throw new TapError(code, msg);
};

const hex = (b: Buffer): string => b.toString('hex');

const outPointKey = (o: OutPoint): string => `${hex(o.hash)}:${o.index}`;

/** The asset an input spends. */
export const inputAsset = (vIn: VInput): Asset =>
	vIn.asset ?? fail(TapsendErrorCode.MissingInputAsset, 'input has no asset');

const outputAsset = (vOut: VOutput, idx: number): Asset =>
	vOut.asset ??
	fail(TapsendErrorCode.MissingOutputAsset, `output ${idx} has no asset`);

const isSplitRoot = (vOut: VOutput): boolean =>
	vOut.type === VOutputType.SplitRoot;

const isUnSpendableKey = (k: Buffer): boolean =>
	k.subarray(1).equals(NUMS_KEY.subarray(1));

/** Go's VPacket.HasSplitCommitment. */
export const hasSplitCommitment = (vPkt: VPacket): boolean =>
	vPkt.outputs.some((o, i) => outputAsset(o, i).splitCommitmentRoot);

/** Go's VPacket.SplitRootOutput: the one split root output. */
export const splitRootOutput = (vPkt: VPacket): VOutput => {
	const roots = vPkt.outputs.filter(isSplitRoot);
	if (roots.length !== 1) {
		fail(
			TapsendErrorCode.InvalidSplitRoot,
			`expected one split root output, got ${roots.length}`
		);
	}
	return roots[0];
};

const splitLocator = (vOut: VOutput, id: Buffer): SplitLocator => ({
	outputIndex: vOut.anchorOutputIndex,
	assetId: id,
	scriptKey: vOut.scriptKey.pubKey,
	amount: vOut.amount,
	assetVersion: vOut.assetVersion
});

const sameAssetInputs = (vPkt: VPacket): Buffer => {
	if (vPkt.inputs.length === 0) fail(TapsendErrorCode.NoInputs);
	const id = assetId(inputAsset(vPkt.inputs[0]));
	for (const vIn of vPkt.inputs) {
		if (!assetId(inputAsset(vIn)).equals(id)) {
			fail(TapsendErrorCode.MixedAssetIds);
		}
	}
	return id;
};

/** Go's interactiveFullValueSend. */
const interactiveFullValueSend = (
	total: bigint,
	outputs: VOutput[]
): number | undefined => {
	const recipients = outputs
		.map((o, i) => [o, i] as const)
		.filter(([o]) => !isSplitRoot(o));
	if (recipients.length !== 1) return undefined;
	const [o, i] = recipients[0];
	return o.amount === total && o.interactive ? i : undefined;
};

/**
 * Go's PrepareOutputAssets: creates the asset of every output from the
 * inputs. A full-value interactive send moves the inputs as one asset; any
 * other send splits them, with the split root output keeping the change
 * (or a zero-value tombstone at the NUMS key). Sets each output's asset, and
 * the split root's split asset, in place.
 */
export const prepareOutputAssets = (vPkt: VPacket): void => {
	const { inputs, outputs } = vPkt;
	const id = sameAssetInputs(vPkt);
	const assetType = inputAsset(inputs[0]).genesis.type;
	let total = 0n;
	const splitInputs: SplitCommitmentInput[] = inputs.map((vIn) => {
		const a = inputAsset(vIn);
		total += a.amount;
		return { asset: a, outPoint: vIn.prevId.outPoint };
	});

	outputs.forEach((vOut, idx) => {
		const unSpendable = isUnSpendableKey(vOut.scriptKey.pubKey);
		if ((!isSplitRoot(vOut) || vOut.interactive) && unSpendable) {
			fail(TapsendErrorCode.InvalidScriptKey, `output ${idx}`);
		}
		if ((!isSplitRoot(vOut) || vOut.interactive) && vOut.amount === 0n) {
			fail(TapsendErrorCode.ZeroAmount, `output ${idx}`);
		}
	});

	if (outputs.length === 0) fail(TapsendErrorCode.NoOutputs);
	if (outputs.length === 1) {
		const vOut = outputs[0];
		if (isSplitRoot(vOut) || !vOut.interactive) {
			fail(TapsendErrorCode.InvalidSingleOutput);
		}
		if (vOut.amount !== total) fail(TapsendErrorCode.InvalidSplitAmounts);
	}
	if (outputs.length === 2 && assetType === AssetType.Collectible) {
		const roots = outputs.filter(isSplitRoot);
		const recipient = outputs.find((o) => !isSplitRoot(o));
		if (
			roots.length !== 1 ||
			!recipient ||
			recipient.interactive ||
			roots[0].amount !== 0n ||
			recipient.amount !== 1n ||
			!isUnSpendableKey(roots[0].scriptKey.pubKey)
		) {
			fail(TapsendErrorCode.InvalidCollectibleSplit);
		}
	}
	const sum = outputs.reduce((s, o) => s + o.amount, 0n);
	if (sum !== total) fail(TapsendErrorCode.InvalidSplitAmounts);

	const recipientIdx = interactiveFullValueSend(total, outputs);
	if (recipientIdx !== undefined) {
		const vOut = outputs[recipientIdx];
		vOut.asset = {
			...copyAsset(inputAsset(inputs[0])),
			amount: total,
			scriptKey: vOut.scriptKey.pubKey,
			lockTime: vOut.lockTime,
			relativeLockTime: vOut.relativeLockTime,
			splitCommitmentRoot: undefined,
			prevWitnesses: inputs.map((vIn) => ({
				prevId: {
					outPoint: { ...vIn.prevId.outPoint },
					id: Buffer.from(vIn.prevId.id),
					scriptKey: Buffer.from(vIn.prevId.scriptKey)
				},
				txWitness: []
			})),
			version: vOut.assetVersion
		};
		return;
	}

	const root = outputs.find(isSplitRoot);
	if (!root) return fail(TapsendErrorCode.NoRootLocator);
	const split = newSplitCommitment(
		splitInputs,
		splitLocator(root, id),
		outputs.filter((o) => !isSplitRoot(o)).map((o) => splitLocator(o, id)),
		{ lockTime: root.lockTime, relativeLockTime: root.relativeLockTime }
	);
	for (const vOut of outputs) {
		// The split tree holds the even form of each key, as Go's NewScriptKey.
		const scriptKey = Buffer.concat([
			Buffer.from([0x02]),
			vOut.scriptKey.pubKey.subarray(1)
		]);
		const key = hex(splitLocatorKey(vOut, id));
		const s = split.splitAssets.get(key);
		if (!s) return fail(TapsendErrorCode.NoRootLocator, key);
		const withLocks = (a: Asset): Asset => ({
			...a,
			scriptKey,
			lockTime: vOut.lockTime,
			relativeLockTime: vOut.relativeLockTime
		});
		if (isSplitRoot(vOut)) {
			vOut.asset = withLocks(copyAsset(split.rootAsset));
			vOut.splitAsset = { ...s.asset, scriptKey };
			continue;
		}
		vOut.asset = withLocks(s.asset);
	}
};

const splitLocatorKey = (vOut: VOutput, id: Buffer): Buffer =>
	splitLocatorHash(splitLocator(vOut, id));

/** A BIP 371 leaf script of a virtual input, from its standard fields. */
interface LeafScript {
	controlBlock: Buffer;
	script: Buffer;
	leafVersion: number;
}

const PSBT_IN_TAP_LEAF_SCRIPT = 0x15;

const leafScripts = (vIn: VInput): LeafScript[] =>
	(vIn.psbtFields ?? [])
		.filter((f) => f.type === PSBT_IN_TAP_LEAF_SCRIPT && f.value.length > 0)
		.map((f) => ({
			controlBlock: f.keyData,
			script: f.value.subarray(0, f.value.length - 1),
			leafVersion: f.value[f.value.length - 1]
		}));

/**
 * Go's CreateTaprootSignature: signs input `idx` of the virtual transaction
 * through `signer` and returns its witness. The input's derivation and
 * merkle root pick the method: a BIP 86 key spend without a merkle root, a
 * key spend tweaked by the merkle root without leaf hashes, and a script
 * spend of the one leaf script whose hash the derivation names.
 */
export const createTaprootSignature = async (
	vIn: VInput,
	tx: MsgTx,
	newAsset: Asset,
	idx: number,
	signer: AssetSigner
): Promise<Buffer[]> => {
	if (
		vIn.taprootBip32Derivation.length === 0 ||
		vIn.bip32Derivation.length === 0
	) {
		fail(TapsendErrorCode.MissingDerivation);
	}
	if (vIn.taprootBip32Derivation.length > 1) {
		fail(TapsendErrorCode.MultipleDerivations);
	}
	const trDerivation = vIn.taprootBip32Derivation[0];
	if (trDerivation.leafHashes.length > 1) {
		fail(TapsendErrorCode.MultipleDerivations, 'more than one leaf hash');
	}
	const key = fromPsbtKeyDescriptor(
		keyDescFromBip32Derivation(vIn.bip32Derivation[0])
	);
	const prev = inputAsset(vIn);
	const hashType = vIn.sighashType;
	const root = vIn.taprootMerkleRoot;

	let witnessTail: Buffer[] = [];
	let sig: Buffer;
	if (root.length === 0) {
		sig = await signer.signVirtualTx({
			key,
			sigHash: inputKeySpendSigHash(tx, prev, newAsset, idx, hashType)
		});
	} else if (root.length === 32 && trDerivation.leafHashes.length === 0) {
		sig = await signer.signVirtualTx({
			key,
			sigHash: inputKeySpendSigHash(tx, prev, newAsset, idx, hashType),
			tapscriptRoot: root
		});
	} else if (root.length === 32 && trDerivation.leafHashes.length === 1) {
		const leaves = leafScripts(vIn);
		if (leaves.length !== 1) return fail(TapsendErrorCode.MissingLeafScript);
		const leaf = leaves[0];
		if (
			!tapLeafHash(leaf.script, leaf.leafVersion).equals(
				trDerivation.leafHashes[0]
			)
		) {
			fail(
				TapsendErrorCode.MissingLeafScript,
				'no leaf script matches the derivation leaf hash'
			);
		}
		sig = await signer.signVirtualTx({
			key,
			sigHash: inputScriptSpendSigHash(
				tx,
				prev,
				newAsset,
				idx,
				hashType,
				leaf.script,
				leaf.leafVersion
			),
			leafScript: leaf.script
		});
		witnessTail = [leaf.script, leaf.controlBlock];
	} else {
		return fail(TapsendErrorCode.UnknownSignMethod);
	}
	if (!Buffer.isBuffer(sig) || sig.length !== 64) {
		fail(TapsendErrorCode.InvalidSignature, 'expected a 64-byte signature');
	}
	const first =
		hashType === SigHashType.Default
			? Buffer.from(sig)
			: Buffer.concat([sig, Buffer.from([hashType])]);
	return [first, ...witnessTail];
};

/** Context shared by independent input owners without modifying a packet. */
const virtualSigningContext = (vPkt: VPacket) => {
	const { inputs, outputs } = vPkt;
	const isSplit = hasSplitCommitment(vPkt);
	let rootOut = outputs[0];
	let splitAssets: SplitAsset[] = [];
	if (isSplit) {
		rootOut = splitRootOutput(vPkt);
		splitAssets = outputs.map((o, i) => ({
			asset: isSplitRoot(o)
				? o.splitAsset ?? fail(TapsendErrorCode.InvalidSplitRoot)
				: outputAsset(o, i),
			outputIndex: o.anchorOutputIndex
		}));
	}
	const newAsset = outputAsset(rootOut, outputs.indexOf(rootOut));
	const prevAssets: InputSet = newInputSet(
		inputs.map((vIn) => ({ prevId: vIn.prevId, asset: inputAsset(vIn) }))
	);
	const { tx } = virtualTx(newAsset, prevAssets);
	return {
		inputs,
		outputs,
		isSplit,
		rootOut,
		splitAssets,
		newAsset,
		prevAssets,
		tx
	};
};

/** Sign only the selected owner's inputs; no witness is installed until completion. */
export const signVirtualTransactionInputs = async (
	vPkt: VPacket,
	signer: AssetSigner,
	inputIndexes: readonly number[]
): Promise<{ index: number; witness: Buffer[] }[]> => {
	const { inputs, tx, newAsset } = virtualSigningContext(vPkt);
	if (
		new Set(inputIndexes).size !== inputIndexes.length ||
		inputIndexes.some(
			(index) =>
				!Number.isSafeInteger(index) || index < 0 || index >= inputs.length
		)
	)
		fail(TapsendErrorCode.InvalidSignature, 'invalid virtual input selection');
	const result: { index: number; witness: Buffer[] }[] = [];
	for (const index of inputIndexes)
		result.push({
			index,
			witness: await createTaprootSignature(
				inputs[index],
				tx,
				newAsset,
				index,
				signer
			)
		});
	return result;
};

/** Install a complete multi-owner witness set only after the full transition verifies. */
export const completeVirtualTransaction = (
	vPkt: VPacket,
	witnesses: readonly (readonly Buffer[])[]
): void => {
	const {
		inputs,
		outputs,
		isSplit,
		rootOut,
		splitAssets,
		newAsset,
		prevAssets
	} = virtualSigningContext(vPkt);
	if (
		witnesses.length !== inputs.length ||
		witnesses.some((w) => !w.length || w.some((item) => !Buffer.isBuffer(item)))
	)
		fail(TapsendErrorCode.InvalidSignature, 'incomplete virtual witness set');
	const signed: Asset = {
		...newAsset,
		prevWitnesses: newAsset.prevWitnesses.map((w, i) => ({
			...w,
			txWitness: witnesses[i].map((item) => Buffer.from(item))
		}))
	};
	validateWitnesses(signed, splitAssets, prevAssets);

	rootOut.asset = signed;
	if (!isSplit) return;
	const withRoot = (a: Asset): Asset => {
		const [w, ...rest] = a.prevWitnesses;
		if (!w?.splitCommitment) return a;
		return {
			...a,
			prevWitnesses: [
				{
					...w,
					splitCommitment: {
						...w.splitCommitment,
						rootAsset: copyAsset(signed)
					}
				},
				...rest
			]
		};
	};
	for (const o of outputs) {
		if (isSplitRoot(o)) {
			if (o.splitAsset) o.splitAsset = withRoot(o.splitAsset);
		} else if (o.asset) {
			o.asset = withRoot(o.asset);
		}
	}
};

/** Sign every input locally, then atomically install the fully verified witnesses. */
export const signVirtualTransaction = async (
	vPkt: VPacket,
	signer: AssetSigner
): Promise<void> => {
	const signed = await signVirtualTransactionInputs(
		vPkt,
		signer,
		vPkt.inputs.map((_, index) => index)
	);
	completeVirtualTransaction(
		vPkt,
		signed.map((item) => item.witness)
	);
};

export interface OutputCommitmentOptions {
	/** Go's WithNoSTXOProofs: commit no STXO alt leaves. */
	noSTXOProofs?: boolean;
	/** Go's WithSpenderLeaves: also commit the spender alt leaves. */
	spenderLeaves?: boolean;
}

/** Go's tappsbt.CommitmentVersion. */
export const commitmentVersion = (v: number): number | undefined => {
	if (v === VPacketVersion.V0) return undefined;
	if (v === VPacketVersion.V1) return TapCommitmentVersion.V2;
	return fail(TapsendErrorCode.UnknownVPacketVersion, `version ${v}`);
};

/**
 * Go's CreateOutputCommitments: the tap commitment of every anchor output
 * the packets use, after checking the packets agree with each other. By
 * default each output also commits to the STXO alt leaves of the inputs its
 * asset spends, which V1 proofs need; these are appended to the output's
 * alt leaves, as Go does.
 */
export const createOutputCommitments = (
	packets: VPacket[],
	opts: OutputCommitmentOptions = {}
): OutputCommitments => {
	assertInputsUnique(packets);
	assertInputAnchorsEqual(packets);
	assertOutputAnchorsEqual(packets);
	assertOutputAltLeavesValid(packets);
	validateCommitmentKeysUnique(packets);

	const commitments: OutputCommitments = new Map();
	for (const vPkt of packets) {
		sameAssetInputs(vPkt);
		const version = commitmentVersion(vPkt.version);
		vPkt.outputs.forEach((vOut, idx) => {
			const a = outputAsset(vOut, idx);
			if (!opts.noSTXOProofs) {
				vOut.altLeaves = [...vOut.altLeaves, ...collectSTXO(a)];
				if (opts.spenderLeaves) {
					vOut.altLeaves = [...vOut.altLeaves, ...collectSpenders(a)];
				}
			}
			const c = trimSplitWitnesses(
				version,
				TapCommitment.fromAssets(version, [a])
			);
			c.mergeAltLeaves(vOut.altLeaves);
			const existing = commitments.get(vOut.anchorOutputIndex);
			if (existing) c.merge(existing);
			commitments.set(vOut.anchorOutputIndex, c);
		});
	}
	return commitments;
};

/** One output of an anchor template: what the wallet needs to fund it. */
export interface AnchorTemplateOutput {
	/** 33-byte internal key. */
	internalKey?: Buffer;
	bip32Derivation: Bip32Derivation[];
	trBip32Derivation: TaprootBip32Derivation[];
	tapscriptSibling?: TapscriptPreimage;
	/** Set by {@link updateTaprootOutputKeys}: the full taproot merkle root. */
	merkleRoot?: Buffer;
	/** Set by {@link updateTaprootOutputKeys}: the asset root alone. */
	taprootAssetRoot?: Buffer;
}

/**
 * The BTC transaction a transfer is anchored in, as Go's anchor psbt.Packet:
 * the unsigned transaction with the anchor fields of each input and output.
 * The wallet turns it into its own PSBT to fund and sign it.
 */
export interface AnchorTemplate {
	tx: MsgTx;
	/** One per `tx.txIn`, in order. */
	inputs: { prevOut: OutPoint; anchor: Anchor }[];
	/** One per `tx.txOut`, in order. */
	outputs: AnchorTemplateOutput[];
}

/** OP_1 and 32 zero bytes: the size and prefix of a P2TR output. */
export const DUMMY_SCRIPT = computeTaprootScript(Buffer.alloc(32));

/**
 * Go's CreateAnchorTx: a version 2 transaction with a placeholder output for
 * every anchor output index up to the highest one used, each carrying the
 * internal key and derivations of the virtual outputs anchored there.
 */
export const createAnchorTx = (packets: VPacket[]): AnchorTemplate => {
	let max = 0;
	for (const vPkt of packets) {
		if (vPkt.outputs.length === 0) fail(TapsendErrorCode.InvalidOutputIndexes);
		for (const o of vPkt.outputs) max = Math.max(max, o.anchorOutputIndex);
	}
	const tpl: AnchorTemplate = {
		tx: { version: 2, txIn: [], txOut: [], lockTime: 0 },
		inputs: [],
		outputs: []
	};
	for (let i = 0; i <= max; i++) {
		tpl.tx.txOut.push({
			value: DUMMY_AMT_SATS,
			pkScript: Buffer.from(DUMMY_SCRIPT)
		});
		tpl.outputs.push({ bip32Derivation: [], trBip32Derivation: [] });
	}
	for (const vPkt of packets) {
		for (const o of vPkt.outputs) {
			const out = tpl.outputs[o.anchorOutputIndex];
			out.internalKey = o.anchorOutputInternalKey;
			out.tapscriptSibling = o.anchorOutputTapscriptSibling;
			for (const d of o.anchorOutputBip32Derivation) {
				if (!out.bip32Derivation.some((e) => e.pubKey.equals(d.pubKey))) {
					out.bip32Derivation.push(d);
				}
			}
			for (const d of o.anchorOutputTaprootBip32Derivation) {
				if (
					!out.trBip32Derivation.some((e) =>
						e.xOnlyPubKey.equals(d.xOnlyPubKey)
					)
				) {
					out.trBip32Derivation.push(d);
				}
			}
		}
	}
	return tpl;
};

const newTxIn = (prevOut: OutPoint): TxIn => ({
	prevOut: { ...prevOut },
	signatureScript: Buffer.alloc(0),
	witness: [],
	sequence: 0
});

/**
 * Go's PrepareAnchoringTemplate: {@link createAnchorTx} plus one input for
 * every distinct anchor outpoint the packets spend.
 */
export const prepareAnchoringTemplate = (
	packets: VPacket[]
): AnchorTemplate => {
	validateVPacketVersions(packets);
	const tpl = createAnchorTx(packets);
	const seen = new Set<string>();
	for (const vPkt of packets) {
		for (const vIn of vPkt.inputs) {
			const k = outPointKey(vIn.prevId.outPoint);
			if (seen.has(k)) continue;
			seen.add(k);
			tpl.tx.txIn.push(newTxIn(vIn.prevId.outPoint));
			tpl.inputs.push({
				prevOut: { ...vIn.prevId.outPoint },
				anchor: vIn.anchor
			});
		}
	}
	return tpl;
};

const MAX_SEQUENCE = 0xffffffff;

/**
 * Go's AssertAnchorTimeLocks: raises the lock time and input sequences of
 * the anchor transaction to the highest the packet's outputs need.
 */
export const assertAnchorTimeLocks = (
	tpl: AnchorTemplate,
	vPkt: VPacket
): void => {
	let maxLockTime = 0n;
	vPkt.outputs.forEach((vOut, idx) => {
		if (vOut.lockTime > maxLockTime) maxLockTime = vOut.lockTime;
		const relLock = Number(BigInt.asUintN(32, vOut.relativeLockTime));
		for (const w of outputAsset(vOut, idx).prevWitnesses) {
			if (!w.prevId) continue;
			const k = outPointKey(w.prevId.outPoint);
			for (const txIn of tpl.tx.txIn) {
				if (outPointKey(txIn.prevOut) === k && relLock > txIn.sequence) {
					txIn.sequence = relLock;
				}
			}
		}
	});
	const lock = Number(BigInt.asUintN(32, maxLockTime));
	if (tpl.tx.lockTime < lock) tpl.tx.lockTime = lock;
	if (maxLockTime > 0n && tpl.tx.txIn.length > 0) {
		if (tpl.tx.txIn.every((i) => i.sequence >= MAX_SEQUENCE)) {
			tpl.tx.txIn[0].sequence = MAX_SEQUENCE - 1;
		}
	}
};

export interface AnchorScript {
	pkScript: Buffer;
	/** The taproot merkle root, sibling included. */
	merkleRoot: Buffer;
	/** The tapscript root of the asset commitment alone. */
	taprootAssetRoot: Buffer;
}

/** Go's AnchorOutputScript. Split witnesses are trimmed first. */
export const anchorOutputScript = (
	internalKey: Buffer,
	sibling: TapscriptPreimage | undefined,
	commitment: TapCommitment
): AnchorScript => {
	const trimmed = trimSplitWitnesses(commitment.version, commitment);
	const siblingHash = sibling ? tapscriptPreimageTapHash(sibling) : undefined;
	const merkleRoot = trimmed.tapscriptRoot(siblingHash);
	return {
		pkScript: computeTaprootScript(
			taprootOutputKey(internalKey, merkleRoot).subarray(1)
		),
		merkleRoot,
		taprootAssetRoot: trimmed.tapscriptRoot()
	};
};

/**
 * Go's UpdateTaprootOutputKeys: sets the script of every anchor output the
 * packet uses to pay to its internal key and commitment.
 */
export const updateTaprootOutputKeys = (
	tpl: AnchorTemplate,
	vPkt: VPacket,
	commitments: OutputCommitments
): void => {
	assertAnchorTimeLocks(tpl, vPkt);
	for (const vOut of vPkt.outputs) {
		const i = vOut.anchorOutputIndex;
		const c = commitments.get(i);
		if (!c) return fail(TapsendErrorCode.MissingTapCommitment, `output ${i}`);
		if (i >= tpl.outputs.length) {
			return fail(TapsendErrorCode.InvalidOutputIndexes, `output ${i}`);
		}
		const out = tpl.outputs[i];
		if (!out.internalKey) {
			return fail(TapsendErrorCode.MissingInternalKey, `output ${i}`);
		}
		const s = anchorOutputScript(
			out.internalKey,
			vOut.anchorOutputTapscriptSibling,
			c
		);
		tpl.tx.txOut[i] = { ...tpl.tx.txOut[i], pkScript: s.pkScript };
		out.merkleRoot = s.merkleRoot;
		out.taprootAssetRoot = s.taprootAssetRoot;
	}
};

const prevIdKey = (vIn: VInput): string => hex(encodePrevId(vIn.prevId));

/** Go's AssertInputsUnique. */
export const assertInputsUnique = (packets: VPacket[]): void => {
	const seen = new Set<string>();
	for (const vPkt of packets) {
		for (const vIn of vPkt.inputs) {
			const k = prevIdKey(vIn);
			if (seen.has(k)) fail(TapsendErrorCode.DuplicateInput, k);
			seen.add(k);
		}
	}
};

const derivationsKey = (
	d: Bip32Derivation[],
	tr: TaprootBip32Derivation[]
): string =>
	JSON.stringify([
		d.map((x) => [hex(x.pubKey), x.masterKeyFingerprint, x.bip32Path]),
		tr.map((x) => [
			hex(x.xOnlyPubKey),
			x.leafHashes.map(hex),
			x.masterKeyFingerprint,
			x.bip32Path
		])
	]);

const anchorKey = (a: Anchor): string =>
	JSON.stringify([
		a.value.toString(),
		hex(a.pkScript),
		a.sigHashType,
		a.internalKey ? hex(a.internalKey) : '',
		hex(a.merkleRoot),
		hex(a.tapscriptSibling),
		derivationsKey(a.bip32Derivation, a.trBip32Derivation)
	]);

/** Go's AssertInputAnchorsEqual. */
export const assertInputAnchorsEqual = (packets: VPacket[]): void => {
	const seen = new Map<string, string>();
	for (const vPkt of packets) {
		for (const vIn of vPkt.inputs) {
			const op = outPointKey(vIn.prevId.outPoint);
			const k = anchorKey(vIn.anchor);
			const prev = seen.get(op);
			if (prev === undefined) seen.set(op, k);
			else if (prev !== k) fail(TapsendErrorCode.InvalidAnchorInputInfo, op);
		}
	}
};

const outputAnchorKey = (o: VOutput): string =>
	JSON.stringify([
		o.anchorOutputInternalKey ? hex(o.anchorOutputInternalKey) : '',
		o.anchorOutputTapscriptSibling
			? hex(tapscriptPreimageTapHash(o.anchorOutputTapscriptSibling))
			: '',
		derivationsKey(
			o.anchorOutputBip32Derivation,
			o.anchorOutputTaprootBip32Derivation
		)
	]);

/** Go's AssertOutputAnchorsEqual. */
export const assertOutputAnchorsEqual = (packets: VPacket[]): void => {
	const seen = new Map<number, string>();
	for (const vPkt of packets) {
		vPkt.outputs.forEach((o, idx) => {
			const k = outputAnchorKey(o);
			const prev = seen.get(o.anchorOutputIndex);
			if (prev === undefined) seen.set(o.anchorOutputIndex, k);
			else if (prev !== k) {
				fail(TapsendErrorCode.InvalidAnchorOutputInfo, `output ${idx}`);
			}
		});
	}
};

/** Go's AssertOutputAltLeavesValid. */
export const assertOutputAltLeavesValid = (packets: VPacket[]): void => {
	const byAnchor = new Map<number, Set<string>>();
	for (const vPkt of packets) {
		for (const o of vPkt.outputs) {
			if (o.altLeaves.length === 0) continue;
			let keys = byAnchor.get(o.anchorOutputIndex);
			if (!keys) {
				keys = new Set();
				byAnchor.set(o.anchorOutputIndex, keys);
			}
			try {
				addAltLeafKeysVerifyUnique(keys, o.altLeaves);
			} catch (e) {
				fail(
					TapsendErrorCode.InvalidAltLeaves,
					`anchor output ${o.anchorOutputIndex}: ${String(e)}`
				);
			}
		}
	}
};

/**
 * Go's ValidateCommitmentKeysUnique: no two outputs of one asset may share
 * an asset commitment key, or one would overwrite the other.
 */
export const validateCommitmentKeysUnique = (packets: VPacket[]): void => {
	const byTapKey = new Map<string, Set<string>>();
	for (const vPkt of packets) {
		const first = inputAsset(vPkt.inputs[0] ?? fail(TapsendErrorCode.NoInputs));
		const tapKey = hex(tapCommitmentKey(first));
		let keys = byTapKey.get(tapKey);
		if (!keys) {
			keys = new Set();
			byTapKey.set(tapKey, keys);
		}
		for (const o of vPkt.outputs) {
			const k = hex(
				assetCommitmentKey({ ...first, scriptKey: o.scriptKey.pubKey })
			);
			if (keys.has(k)) fail(TapsendErrorCode.DuplicateScriptKeys);
			keys.add(k);
		}
	}
};

/** Go's ValidateVPacketVersions. */
export const validateVPacketVersions = (packets: VPacket[]): void => {
	if (packets.length === 0) {
		fail(TapsendErrorCode.InvalidVPacketVersions, 'no virtual packets');
	}
	if (packets.some((p) => p.version !== packets[0].version)) {
		fail(
			TapsendErrorCode.InvalidVPacketVersions,
			'mixed virtual packet versions'
		);
	}
};

/**
 * The anchor outputs of a template checked against the packets, Go's
 * ValidateAnchorOutputs: every anchor output a packet uses exists, has the
 * packets' internal key, and pays to the commitment rebuilt from the
 * packets' output assets and alt leaves. A V0 output asset must be signed.
 */
export const validateAnchorOutputs = (
	tpl: AnchorTemplate,
	packets: VPacket[]
): void => {
	const byAnchor = new Map<
		number,
		{
			version?: number;
			internalKey: Buffer;
			sibling?: TapscriptPreimage;
			assets: Asset[];
			altLeaves: Asset[];
		}
	>();
	for (const vPkt of packets) {
		const version = commitmentVersion(vPkt.version);
		for (const [idx, vOut] of vPkt.outputs.entries()) {
			const i = vOut.anchorOutputIndex;
			const out = tpl.outputs[i];
			if (!tpl.tx.txOut[i] || !out) {
				return fail(TapsendErrorCode.InvalidOutputIndexes, `output ${i}`);
			}
			if (
				!out.internalKey ||
				!vOut.anchorOutputInternalKey ||
				!out.internalKey
					.subarray(1)
					.equals(vOut.anchorOutputInternalKey.subarray(1))
			) {
				return fail(TapsendErrorCode.MissingInternalKey, `output ${i}`);
			}
			const a = outputAsset(vOut, idx);
			if (a.version !== AssetVersion.V1) {
				const w = hasSplitCommitmentWitness(a)
					? a.prevWitnesses[0].splitCommitment?.rootAsset.prevWitnesses
					: a.prevWitnesses;
				if (!w?.[0]?.txWitness.length) {
					fail(TapsendErrorCode.AssetNotSigned, `output ${idx}`);
				}
			}
			const entry = byAnchor.get(i) ?? {
				version,
				internalKey: out.internalKey,
				// The template's sibling, since that is what proofs are built from.
				sibling: out.tapscriptSibling,
				assets: [],
				altLeaves: []
			};
			entry.assets.push(a);
			entry.altLeaves.push(...vOut.altLeaves);
			byAnchor.set(i, entry);
		}
	}
	for (const [i, e] of byAnchor) {
		const c = TapCommitment.fromAssets(e.version, e.assets);
		c.mergeAltLeaves(e.altLeaves);
		const s = anchorOutputScript(e.internalKey, e.sibling, c);
		if (!s.pkScript.equals(tpl.tx.txOut[i].pkScript)) {
			fail(TapsendErrorCode.InvalidAnchorOutputScript, `output ${i}`);
		}
	}
};

/**
 * The anchor inputs of a template checked against the packets, Go's
 * ValidateAnchorInputs: each anchor outpoint the packets spend is an input of
 * the template's transaction, and pays to its internal key tweaked by the
 * commitment rebuilt from the packets' input assets, the outpoint's
 * `prunedAssets` and its alt leaves. An asset in the spent anchor that is in
 * neither changes that commitment, so a transfer cannot drop it unnoticed.
 * Other inputs, such as BTC fee inputs, are not checked.
 */
export const validateAnchorInputs = (
	tpl: AnchorTemplate,
	packets: VPacket[],
	prunedAssets: Map<string, Asset[]> = new Map()
): void => {
	const assets = new Map<string, Asset[]>();
	const altLeaves = new Map<string, Asset[]>();
	for (const vPkt of packets) {
		for (const vIn of vPkt.inputs) {
			const k = outPointKey(vIn.prevId.outPoint);
			assets.set(k, [...(assets.get(k) ?? []), inputAsset(vIn)]);
			if (vIn.proof && !altLeaves.has(k)) {
				altLeaves.set(k, vIn.proof.altLeaves);
			}
		}
	}
	for (const [k, spent] of assets) {
		const idx = tpl.tx.txIn.findIndex((i) => outPointKey(i.prevOut) === k);
		const anchor = tpl.inputs[idx]?.anchor;
		if (idx < 0 || !anchor) {
			return fail(TapsendErrorCode.InvalidAnchorInputInfo, k);
		}
		if (!anchor.internalKey) {
			return fail(TapsendErrorCode.MissingInternalKey, k);
		}
		let sibling: TapscriptPreimage | undefined;
		if (anchor.tapscriptSibling.length > 0) {
			try {
				sibling = decodeTapscriptPreimage(anchor.tapscriptSibling);
				// Hashing is what checks the preimage type.
				tapscriptPreimageTapHash(sibling);
			} catch (e) {
				fail(TapsendErrorCode.InvalidAnchorInputInfo, `${k}: ${String(e)}`);
			}
		}
		const c = TapCommitment.fromAssets(TapCommitmentVersion.V2, [
			...spent,
			...(prunedAssets.get(k) ?? [])
		]);
		c.mergeAltLeaves(altLeaves.get(k) ?? []);
		let s = anchorOutputScript(anchor.internalKey, sibling, c);
		// The spent anchor may predate V2 commitments.
		if (!s.pkScript.equals(anchor.pkScript)) {
			s = anchorOutputScript(anchor.internalKey, sibling, c.downgrade());
		}
		if (
			!s.pkScript.equals(anchor.pkScript) ||
			!anchor.merkleRoot.equals(s.merkleRoot)
		) {
			fail(TapsendErrorCode.InvalidAnchorInputScript, k);
		}
	}
};

/** The key of an outpoint in the maps this module takes. */
export const anchorOutPointKey = outPointKey;

/** True for an asset that only marks a spend: a tombstone or a burn. */
export const isPrunable = (a: Asset): boolean => isUnSpendable(a) || isBurn(a);
