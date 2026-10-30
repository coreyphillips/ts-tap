import { assetId } from '../asset';
import { ecc, parseCompressedPubKey } from '../crypto/keys';
import { TapError } from '../errors';
import type { VPacket } from '../tappsbt';
import { hasSplitCommitment, inputAsset, splitRootOutput } from '../tapsend';
import {
	inputKeySpendSigHash,
	inputScriptSpendSigHash,
	newInputSet,
	virtualTx
} from '../tapscript/tx';
import { isValidTaprootSigHash } from '../tapscript/sighash';
import type { AssetSig } from '../tapchannelmsg/interface';
import { TapchannelErrorCode } from './errors';

export interface VirtualSigningRequest {
	assetId: Buffer;
	inputIndex: number;
	/** The exact BIP340 verification key, including channel/HTLC tweaks. */
	publicKey: Buffer;
	sigHash: Buffer;
	sigHashType: number;
	leafScript?: Buffer;
	leafVersion?: number;
}

/** A synchronous digest request for a host-owned signer. No secrets cross this API. */
export const virtualSigningRequest = (
	packet: VPacket,
	inputIndex: number,
	publicKey: Buffer,
	sigHashType = 0,
	leafScript?: Buffer,
	leafVersion = 0xc0
): VirtualSigningRequest => {
	if (
		!Number.isInteger(inputIndex) ||
		inputIndex < 0 ||
		inputIndex >= packet.inputs.length ||
		!isValidTaprootSigHash(sigHashType)
	)
		throw new TapError(
			TapchannelErrorCode.InvalidSignature,
			'invalid virtual input or sighash type'
		);
	const output = hasSplitCommitment(packet)
		? splitRootOutput(packet)
		: packet.outputs[0];
	if (!output?.asset)
		throw new TapError(
			TapchannelErrorCode.InvalidState,
			'virtual output has not been prepared'
		);
	const input = inputAsset(packet.inputs[inputIndex]);
	const key = parseCompressedPubKey(publicKey);
	if (!leafScript && !key.subarray(1).equals(input.scriptKey.subarray(1)))
		throw new TapError(
			TapchannelErrorCode.InvalidSignature,
			'key spend must use the input asset script key'
		);
	if (leafScript && leafVersion !== 0xc0)
		throw new TapError(
			TapchannelErrorCode.InvalidScript,
			'unsupported script leaf version'
		);
	const { tx } = virtualTx(
		output.asset,
		newInputSet(
			packet.inputs.map((vin) => ({
				prevId: vin.prevId,
				asset: inputAsset(vin)
			}))
		)
	);
	const sigHash = leafScript
		? inputScriptSpendSigHash(
				tx,
				input,
				output.asset,
				inputIndex,
				sigHashType,
				leafScript,
				leafVersion
		  )
		: inputKeySpendSigHash(tx, input, output.asset, inputIndex, sigHashType);
	return {
		assetId: assetId(input),
		inputIndex,
		publicKey: key,
		sigHash,
		sigHashType,
		...(leafScript ? { leafScript: Buffer.from(leafScript), leafVersion } : {})
	};
};

/** Verify a peer's partial signature before including it in commitment_signed. */
export const verifyVirtualSignature = (
	request: VirtualSigningRequest,
	signature: Buffer
): void => {
	if (
		signature.length !== 64 ||
		!ecc.verifySchnorr(
			request.sigHash,
			request.publicKey.subarray(1),
			signature
		)
	)
		throw new TapError(
			TapchannelErrorCode.InvalidSignature,
			'invalid virtual Schnorr signature'
		);
};

export const assetSignature = (
	request: VirtualSigningRequest,
	signature: Buffer
): AssetSig => {
	verifyVirtualSignature(request, signature);
	return {
		assetId: Buffer.from(request.assetId),
		signature: Buffer.from(signature),
		sigHashType: request.sigHashType
	};
};

export const verifyAssetSignature = (
	request: VirtualSigningRequest,
	signature: AssetSig
): void => {
	if (
		!request.assetId.equals(signature.assetId) ||
		request.sigHashType !== signature.sigHashType
	)
		throw new TapError(
			TapchannelErrorCode.InvalidSignature,
			'signature asset ID or sighash differs'
		);
	verifyVirtualSignature(request, signature.signature);
};

/** Encode the signature exactly as BIP341 expects in a script witness. */
export const signatureWitness = (
	request: VirtualSigningRequest,
	signature: Buffer
): Buffer => {
	verifyVirtualSignature(request, signature);
	return request.sigHashType === 0
		? Buffer.from(signature)
		: Buffer.concat([signature, Buffer.from([request.sigHashType])]);
};
