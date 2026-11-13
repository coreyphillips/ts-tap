import { AddressErrorCode, AddressVersion, type TapAddress } from '../address';
import { NUMS_KEY } from '../asset/burn';
import { assetId } from '../asset/commitment';
import { copyAsset } from '../asset/copy';
import type { Asset } from '../asset/types';
import {
	encodeTapscriptPreimage,
	tapscriptPreimageTapHash
} from '../commitment/tapscript';
import { parseCompressedPubKey } from '../crypto/keys';
import { TapError } from '../errors';
import { proofOutPoint, type Proof } from '../proof/proof';
import { taprootProofDeriveByAssetInclusion } from '../proof/taproot';
import { createOwnershipProofAsset } from '../proof/verify';
import { SigHashType } from '../tapscript/sighash';
import { TappsbtErrorCode } from './errors';
import {
	bip32DerivationFromKeyDesc,
	checkChainParamsHrp,
	hdCoinType,
	VOutputType,
	VPacketVersion,
	type Anchor,
	type KeyDescriptor,
	type TweakedScriptKey,
	type VInput,
	type VOutput,
	type VOutputScriptKey,
	type VPacket
} from './interface';

const emptyAnchor = (): Anchor => ({
	value: 0n,
	pkScript: Buffer.alloc(0),
	sigHashType: 0,
	merkleRoot: Buffer.alloc(0),
	tapscriptSibling: Buffer.alloc(0),
	bip32Derivation: [],
	trBip32Derivation: []
});

/** A virtual input that names only the asset ID, as Go's VInput{PrevID: {ID: id}}. */
const inputForId = (id: Buffer): VInput => ({
	sighashType: 0,
	bip32Derivation: [],
	taprootBip32Derivation: [],
	taprootInternalKey: Buffer.alloc(0),
	taprootMerkleRoot: Buffer.alloc(0),
	prevId: {
		outPoint: { hash: Buffer.alloc(32), index: 0 },
		id: Buffer.from(id),
		scriptKey: Buffer.alloc(33)
	},
	anchor: emptyAnchor()
});

const newOutput = (
	o: Pick<VOutput, 'amount' | 'anchorOutputIndex' | 'scriptKey'> &
		Partial<VOutput>
): VOutput => ({
	assetVersion: 0,
	type: VOutputType.Simple,
	interactive: false,
	anchorOutputBip32Derivation: [],
	anchorOutputTaprootBip32Derivation: [],
	relativeLockTime: 0n,
	lockTime: 0n,
	altLeaves: [],
	...o
});

/** Go's asset.NewScriptKey: only the x coordinate survives. */
const newScriptKey = (key: Buffer): VOutputScriptKey => ({
	pubKey: Buffer.concat([
		Buffer.from([0x02]),
		parseCompressedPubKey(key, 'script key').subarray(1)
	])
});

/** Go's VOutput.SetAnchorInternalKey. */
export const setAnchorInternalKey = (
	o: VOutput,
	keyDesc: KeyDescriptor,
	coinType: number
): void => {
	const [d, trD] = bip32DerivationFromKeyDesc(keyDesc, coinType);
	o.anchorOutputInternalKey = keyDesc.pubKey;
	o.anchorOutputBip32Derivation.push(d);
	o.anchorOutputTaprootBip32Derivation.push(trD);
};

/**
 * Go's VPacket.SetInputAsset. The derivation is `scriptKeyDerivation` when
 * given, otherwise the one the asset carries.
 */
export const setInputAsset = (
	pkt: VPacket,
	index: number,
	a: Asset,
	scriptKeyDerivation: TweakedScriptKey | undefined = a.tweakedScriptKey
): void => {
	if (index >= pkt.inputs.length) pkt.inputs.push(inputForId(Buffer.alloc(32)));
	const vIn = pkt.inputs[index];
	vIn.asset = copyAsset(a);
	if (!scriptKeyDerivation) return;
	// The packet does not encode the type, so a decoded copy has none.
	vIn.asset.tweakedScriptKey = {
		rawKey: { ...scriptKeyDerivation.rawKey },
		tweak: Buffer.from(scriptKeyDerivation.tweak),
		...(scriptKeyDerivation.type !== undefined
			? { type: scriptKeyDerivation.type }
			: {})
	};
	const [d, trD] = bip32DerivationFromKeyDesc(
		scriptKeyDerivation.rawKey,
		hdCoinType(pkt.chainParamsHrp)
	);
	vIn.bip32Derivation = [d];
	vIn.taprootBip32Derivation = [trD];
	vIn.taprootInternalKey = trD.xOnlyPubKey;
	vIn.taprootMerkleRoot = scriptKeyDerivation.tweak;
};

const addressOutput = (
	addr: TapAddress,
	anchorOutputIndex: number,
	interactive: boolean
): VOutput =>
	newOutput({
		assetVersion: addr.assetVersion,
		amount: addr.amount,
		interactive,
		anchorOutputIndex,
		scriptKey: newScriptKey(addr.scriptKey),
		anchorOutputInternalKey: addr.internalKey,
		...(addr.tapscriptSibling
			? { anchorOutputTapscriptSibling: addr.tapscriptSibling }
			: {}),
		proofDeliveryAddress: addr.proofCourierAddr,
		address: addr
	});

/**
 * An unfunded packet sending to `receiverAddrs`, Go's FromAddresses. V0 and
 * V1 addresses get non-interactive outputs from `firstOutputIndex` on and a
 * NUMS split root at output 0 that funding replaces with real change if
 * needed. V2 addresses get interactive outputs at their own index.
 */
export const fromAddresses = (
	receiverAddrs: readonly TapAddress[],
	firstOutputIndex: number
): VPacket => {
	if (receiverAddrs.length < 1) {
		throw new TapError(
			TappsbtErrorCode.NoAddresses,
			'at least one address must be specified'
		);
	}
	const first = receiverAddrs[0];
	const pkt: VPacket = {
		inputs: [inputForId(first.assetId)],
		outputs: [],
		chainParamsHrp: checkChainParamsHrp(first.hrp),
		version: VPacketVersion.V0
	};
	const sameVersion = (addr: TapAddress): void => {
		if (addr.version !== first.version) {
			throw new TapError(
				TappsbtErrorCode.MixedAddressVersions,
				'mixed address versions'
			);
		}
	};

	switch (first.version) {
		case AddressVersion.V0:
			pkt.version = VPacketVersion.V0;
			break;
		case AddressVersion.V1:
			pkt.version = VPacketVersion.V1;
			break;
		case AddressVersion.V2:
			// A V2 receiver learns its outputs from a send fragment, not by
			// predicting the output key, so these sends may be interactive.
			pkt.version = VPacketVersion.V1;
			receiverAddrs.forEach((addr, idx) => {
				sameVersion(addr);
				pkt.outputs.push(addressOutput(addr, idx, true));
			});
			return pkt;
		default:
			throw new TapError(AddressErrorCode.UnknownVersion, `${first.version}`);
	}

	pkt.outputs.push(
		newOutput({
			amount: 0n,
			type: VOutputType.SplitRoot,
			anchorOutputIndex: 0,
			scriptKey: { pubKey: NUMS_KEY }
		})
	);
	receiverAddrs.forEach((addr, idx) => {
		sameVersion(addr);
		pkt.outputs.push(addressOutput(addr, firstOutputIndex + idx, false));
	});
	return pkt;
};

/**
 * A packet with one interactive output of `amount` to `scriptAddr`, Go's
 * ForInteractiveSend. Funding adds change when `amount` is not the full
 * input amount.
 */
export const forInteractiveSend = (
	id: Buffer,
	amount: bigint,
	scriptAddr: VOutputScriptKey,
	lockTime: bigint,
	relativeLockTime: bigint,
	outputIndex: number,
	anchorInternalKey: KeyDescriptor,
	assetVersion: number,
	chainParams: string
): VPacket => {
	const coinType = hdCoinType(chainParams);
	const out = newOutput({
		amount,
		assetVersion,
		interactive: true,
		anchorOutputIndex: outputIndex,
		scriptKey: scriptAddr,
		lockTime,
		relativeLockTime
	});
	setAnchorInternalKey(out, anchorInternalKey, coinType);
	return {
		inputs: [inputForId(id)],
		outputs: [out],
		chainParamsHrp: chainParams,
		version: VPacketVersion.V1
	};
};

/** Appends an interactive simple output to `pkt`, Go's AddOutput. */
export const addOutput = (
	pkt: VPacket,
	amount: bigint,
	scriptAddr: VOutputScriptKey,
	outputIndex: number,
	anchorInternalKey: KeyDescriptor,
	assetVersion: number
): void => {
	const out = newOutput({
		assetVersion,
		type: VOutputType.Simple,
		amount,
		interactive: true,
		anchorOutputIndex: outputIndex,
		scriptKey: scriptAddr
	});
	setAnchorInternalKey(out, anchorInternalKey, hdCoinType(pkt.chainParamsHrp));
	pkt.outputs.push(out);
};

/**
 * A 1-in-1-out packet spending `ownedAsset` to the challenge NUMS key over
 * the zero outpoint, Go's OwnershipProofPacket. Its signed witness proves
 * ownership and can never be replayed as a real transfer.
 */
export const ownershipProofPacket = (
	ownedAsset: Asset,
	challengeBytes: Buffer | undefined,
	chainParams: string,
	scriptKeyDerivation?: TweakedScriptKey
): VPacket => {
	const { prevId, asset: spend } = createOwnershipProofAsset(
		ownedAsset,
		challengeBytes
	);
	// Drop the cleared split root so the packet equals its decoded form.
	const { splitCommitmentRoot: _root, ...asset } = spend;
	const vIn = inputForId(prevId.id);
	vIn.prevId = prevId;
	const pkt: VPacket = {
		inputs: [vIn],
		outputs: [
			newOutput({
				asset,
				assetVersion: asset.version,
				amount: asset.amount,
				interactive: true,
				anchorOutputIndex: 0,
				scriptKey: { pubKey: asset.scriptKey }
			})
		],
		chainParamsHrp: checkChainParamsHrp(chainParams),
		version: VPacketVersion.V1
	};
	setInputAsset(pkt, 0, ownedAsset, scriptKeyDerivation);
	return pkt;
};

/**
 * A packet whose inputs are the assets `proofs` end at, with the anchor of
 * each filled from its proof, Go's FromProofs.
 */
export const fromProofs = (
	proofs: readonly Proof[],
	params: string,
	version: number
): VPacket => {
	const pkt: VPacket = {
		inputs: [],
		outputs: [],
		chainParamsHrp: checkChainParamsHrp(params),
		version
	};
	for (const p of proofs) {
		const idx = p.inclusionProof.outputIndex;
		const txOut = p.anchorTx.txOut[idx];
		if (!txOut) {
			throw new TapError(
				TappsbtErrorCode.MissingAnchorOutput,
				`proof anchor tx has no output ${idx}`
			);
		}
		const keys = taprootProofDeriveByAssetInclusion(
			p.inclusionProof,
			p.asset,
			false
		);
		const [tapCommitment] = keys.values();
		const sibling = p.inclusionProof.commitmentProof?.tapSiblingPreimage;
		const rootHash = tapCommitment.tapscriptRoot(
			sibling ? tapscriptPreimageTapHash(sibling) : undefined
		);
		pkt.inputs.push({
			...inputForId(assetId(p.asset)),
			prevId: {
				outPoint: proofOutPoint(p),
				id: assetId(p.asset),
				scriptKey: p.asset.scriptKey
			},
			anchor: {
				...emptyAnchor(),
				value: txOut.value,
				pkScript: txOut.pkScript,
				sigHashType: SigHashType.Default,
				internalKey: p.inclusionProof.internalKey,
				merkleRoot: rootHash,
				tapscriptSibling: sibling
					? encodeTapscriptPreimage(sibling)
					: Buffer.alloc(0)
			},
			proof: p
		});
		setInputAsset(pkt, pkt.inputs.length - 1, p.asset);
	}
	return pkt;
};
