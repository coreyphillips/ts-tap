import { TapError } from '../errors';
import {
	assetCommitmentKey,
	assetId,
	tapCommitmentKey
} from '../asset/commitment';
import { copyAsset } from '../asset/copy';
import { isAltLeaf } from '../asset/predicates';
import type { Asset, OutPoint } from '../asset/types';
import type { TapCommitment } from '../commitment/tap-commitment';
import type { KeyDescriptor, KeyRing } from '../keychain';
import { fromPsbtKeyDescriptor, toPsbtKeyDescriptor } from '../keychain';
import type { Proof } from '../proof/proof';
import { TAPROOT_ASSETS_KEY_FAMILY } from '../tapgarden/interface';
import { setAnchorInternalKey, setInputAsset } from '../tappsbt/create';
import {
	hdCoinType,
	keyDescFromBip32Derivation,
	VOutputType,
	type Anchor,
	type KeyDescriptor as PsbtKeyDescriptor,
	type TweakedScriptKey,
	type VOutput,
	type VPacket
} from '../tappsbt/interface';
import { TapsendErrorCode } from './errors';
import { anchorOutPointKey, isPrunable, prepareOutputAssets } from './send';

/** Where a transfer puts the passive assets of the anchors it spends. */
export interface PassiveAnchorOutput {
	anchorOutputIndex: number;
	internalKey: Buffer;
	/** The active output the anchor is shared with, whose fields are copied. */
	template?: VOutput;
	/** For a new anchor output: the key the internal key was derived at. */
	keyDesc?: KeyDescriptor;
}

/** What the caller knows of a passive asset that its commitment does not. */
export interface PassiveAssetInfo {
	/**
	 * The last proof of the asset, for its full form and alt leaves. A burn
	 * committed as a split asset is only recognized from it.
	 */
	proof?: Proof;
	/** The derivation of the asset's script key, so it can be signed. */
	scriptKey?: TweakedScriptKey;
}

export type PassiveAssetLookup = (
	asset: Asset,
	prevOut: OutPoint
) => Promise<PassiveAssetInfo>;

export interface PassiveAssets {
	/** One full-value interactive packet per passive asset, unsigned. */
	packets: VPacket[];
	/**
	 * Tombstones and burns found in the spent anchors, by anchor outpoint
	 * key. They are not carried over; pass them to validateAnchorInputs.
	 */
	prunedAssets: Map<string, Asset[]>;
}

const leafKey = (a: Asset): string =>
	`${tapCommitmentKey(a).toString('hex')}:${assetCommitmentKey(a).toString(
		'hex'
	)}`;

/** True if `keyRing` can derive the anchor internal key of `o`. */
const isLocalAnchor = async (
	keyRing: KeyRing,
	o: VOutput
): Promise<boolean> => {
	const derivs = o.anchorOutputBip32Derivation;
	if (derivs.length !== 1 || !o.anchorOutputInternalKey) return false;
	let desc: PsbtKeyDescriptor;
	try {
		desc = keyDescFromBip32Derivation(derivs[0]);
	} catch {
		return false;
	}
	if (!desc.pubKey.equals(o.anchorOutputInternalKey)) return false;
	return keyRing.isLocalKey(fromPsbtKeyDescriptor(desc));
};

/**
 * Go's determinePassiveAssetAnchorOutput: the anchor output of the first
 * split root whose internal key `keyRing` owns, or a new output after the
 * highest one the active packets use, with a fresh internal key.
 */
export const determinePassiveAssetAnchorOutput = async (
	keyRing: KeyRing,
	activePackets: VPacket[]
): Promise<PassiveAnchorOutput> => {
	let max = 0;
	let root: VOutput | undefined;
	for (const vPkt of activePackets) {
		for (const o of vPkt.outputs) {
			max = Math.max(max, o.anchorOutputIndex);
			if (
				!root &&
				o.type === VOutputType.SplitRoot &&
				(await isLocalAnchor(keyRing, o))
			) {
				root = o;
			}
		}
	}
	if (root?.anchorOutputInternalKey) {
		return {
			anchorOutputIndex: root.anchorOutputIndex,
			internalKey: root.anchorOutputInternalKey,
			template: root
		};
	}
	const keyDesc = await keyRing.deriveNextKey(TAPROOT_ASSETS_KEY_FAMILY);
	return { anchorOutputIndex: max + 1, internalKey: keyDesc.pubKey, keyDesc };
};

/**
 * Go's createPassivePacket: a packet moving `passiveAsset` in full, as an
 * interactive send to its own script key, from `prevOut` to the passive
 * anchor output. The output asset is prepared; sign the packet with
 * signVirtualTransaction.
 */
export const createPassivePacket = (
	passiveAsset: Asset,
	activePackets: VPacket[],
	anchor: PassiveAnchorOutput,
	prevOut: OutPoint,
	inputAnchor: Anchor,
	info: PassiveAssetInfo = {}
): VPacket => {
	const first = activePackets[0];
	if (!first)
		throw new TapError(TapsendErrorCode.NoInputs, 'no active packets');
	// A committed split asset has lost the split witness its transfer needs.
	const a = copyAsset(info.proof?.asset ?? passiveAsset);
	const vPkt: VPacket = {
		inputs: [],
		outputs: [],
		chainParamsHrp: first.chainParamsHrp,
		version: first.version
	};
	setInputAsset(vPkt, 0, a, info.scriptKey);
	const vIn = vPkt.inputs[0];
	vIn.prevId = {
		outPoint: { hash: Buffer.from(prevOut.hash), index: prevOut.index },
		id: assetId(a),
		scriptKey: Buffer.from(a.scriptKey)
	};
	vIn.anchor = inputAnchor;
	if (info.proof) vIn.proof = info.proof;

	const out: VOutput = {
		amount: a.amount,
		assetVersion: a.version,
		type: VOutputType.Simple,
		interactive: true,
		anchorOutputIndex: anchor.anchorOutputIndex,
		// Go reuses the input asset's ScriptKey, derivation included.
		scriptKey: {
			pubKey: Buffer.from(a.scriptKey),
			...(vIn.asset?.tweakedScriptKey
				? { tweakedScriptKey: vIn.asset.tweakedScriptKey }
				: {})
		},
		anchorOutputInternalKey: anchor.internalKey,
		anchorOutputBip32Derivation: [],
		anchorOutputTaprootBip32Derivation: [],
		relativeLockTime: 0n,
		lockTime: 0n,
		altLeaves: []
	};
	const t = anchor.template;
	if (t) {
		// The same anchor output must be described the same way by every packet.
		out.anchorOutputBip32Derivation = [...t.anchorOutputBip32Derivation];
		out.anchorOutputTaprootBip32Derivation = [
			...t.anchorOutputTaprootBip32Derivation
		];
		if (t.anchorOutputTapscriptSibling) {
			out.anchorOutputTapscriptSibling = t.anchorOutputTapscriptSibling;
		}
	} else if (anchor.keyDesc) {
		setAnchorInternalKey(
			out,
			toPsbtKeyDescriptor(anchor.keyDesc),
			hdCoinType(first.chainParamsHrp)
		);
	}
	vPkt.outputs.push(out);
	prepareOutputAssets(vPkt);
	return vPkt;
};

/**
 * Go's CreatePassiveAssets: a packet for every asset in the anchors the
 * active packets spend that none of them spends, so the transfer carries it
 * to a new anchor instead of destroying it. `inputCommitments` holds the
 * commitment of each spent anchor, by anchor outpoint key; every one must be
 * spent by an active packet. Tombstones and burns are pruned, not carried.
 */
export const createPassiveAssets = async (
	keyRing: KeyRing,
	activePackets: VPacket[],
	inputCommitments: Map<string, TapCommitment>,
	lookup: PassiveAssetLookup = async () => ({})
): Promise<PassiveAssets> => {
	const spent = new Map<string, Set<string>>();
	const anchors = new Map<string, { prevOut: OutPoint; anchor: Anchor }>();
	for (const vPkt of activePackets) {
		for (const vIn of vPkt.inputs) {
			const k = anchorOutPointKey(vIn.prevId.outPoint);
			const keys = spent.get(k) ?? new Set<string>();
			if (vIn.asset) keys.add(leafKey(vIn.asset));
			spent.set(k, keys);
			if (!anchors.has(k)) {
				anchors.set(k, { prevOut: vIn.prevId.outPoint, anchor: vIn.anchor });
			}
		}
	}

	const passive: { asset: Asset; info: PassiveAssetInfo; k: string }[] = [];
	const prunedAssets = new Map<string, Asset[]>();
	for (const [k, c] of inputCommitments) {
		const keys = spent.get(k);
		if (!keys) throw new TapError(TapsendErrorCode.MissingPassiveAnchor, k);
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const { prevOut } = anchors.get(k)!;
		for (const a of c.committedAssets()) {
			if (isAltLeaf(a) || keys.has(leafKey(a))) continue;
			const info = await lookup(a, prevOut);
			// A committed split asset has lost the split witness isBurn needs.
			const full = info.proof?.asset ?? a;
			if (isPrunable(full)) {
				prunedAssets.set(k, [...(prunedAssets.get(k) ?? []), a]);
				continue;
			}
			passive.push({ asset: full, info, k });
		}
	}
	if (passive.length === 0) return { packets: [], prunedAssets };

	const anchor = await determinePassiveAssetAnchorOutput(
		keyRing,
		activePackets
	);
	const packets = passive.map(({ asset, info, k }) => {
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const { prevOut, anchor: inputAnchor } = anchors.get(k)!;
		return createPassivePacket(
			asset,
			activePackets,
			anchor,
			prevOut,
			inputAnchor,
			info
		);
	});
	return { packets, prunedAssets };
};
