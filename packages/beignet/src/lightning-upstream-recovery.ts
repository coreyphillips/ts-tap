import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import {
	TapError,
	asset,
	commitment as commitmentTree,
	proof,
	tapchannel,
	tapchannelmsg,
	tappsbt,
	tapsend
} from 'ts-tap';
import { decodeAssetFunding } from './lightning-channel';
import { BeignetLightningErrorCode } from './lightning-errors';
import {
	copyChannelState,
	scripts,
	type IChannelState
} from './lightning-engine';

export interface UpstreamCommitmentImportOptions {
	/** The channel as the engine holds it: `getRawChannel(id).getFullState()`. */
	state: Readonly<IChannelState>;
	/** Exact, fully signed commitment obtained from the confirmed chain. */
	transaction: bitcoin.Transaction;
	/** Complete histories of every asset in the shared funding output. */
	fundingProofs: readonly proof.File[];
	block: proof.AnchorBlock;
	verifier: proof.VerifierContext;
	chainParamsHrp: string;
}
export interface UpstreamCommitmentImport {
	transactionId: string;
	/** Standard assetwalletrpc.PublishAndLogRequest JSON, without a new broadcast. */
	request: {
		anchor_psbt: string;
		virtual_psbts: string[];
		change_output_index: -1;
		skip_anchor_tx_broadcast: true;
		label: string;
	};
	proofFiles: proof.File[];
}
const outputs = (
	commitment: tapchannelmsg.Commitment
): tapchannelmsg.AssetOutput[] => [
	...commitment.localAssets,
	...commitment.remoteAssets,
	...[...commitment.outgoingHtlcAssets.values()].flat(),
	...[...commitment.incomingHtlcAssets.values()].flat()
];

/**
 * Reconstruct a known, confirmed commitment for the upstream public transfer RPC.
 * Funding OP_TRUE witnesses need no private key. Every complete asset history,
 * output and Bitcoin funding signature is verified before returning the request.
 * Query ListTransfers by transactionId before submission to make retries idempotent.
 *
 * What it refuses, it refuses with a code: `ERR_BEIGNET_LN_UPSTREAM_IMPORT_STATE`
 * when the channel as the engine holds it does not have this commitment,
 * `ERR_BEIGNET_LN_UPSTREAM_IMPORT_HISTORY` when the histories given are not
 * those of the channel's funding assets, and
 * `ERR_BEIGNET_LN_UPSTREAM_IMPORT_COMMITMENT` when the confirmed transaction
 * is not the commitment those records rebuild. A proof that does not verify
 * is refused with the proof's own code.
 */
export async function prepareUpstreamCommitmentImport(
	options: UpstreamCommitmentImportOptions
): Promise<UpstreamCommitmentImport> {
	// A copy, so nothing the caller holds changes under the checks.
	return importCommitment(copyChannelState(options.state), options);
}

/**
 * The work of {@link prepareUpstreamCommitmentImport}, on a channel state
 * that is this call's own. An engine that knows no asset channels gives a
 * copy without the asset state, and that is refused like any state that
 * does not have the commitment.
 */
export async function importCommitment(
	state: IChannelState,
	options: UpstreamCommitmentImportOptions
): Promise<UpstreamCommitmentImport> {
	const transaction = options.transaction.clone();
	const coreTransaction = proof.decodeTx(transaction.toBuffer());
	const transactionId = transaction.getId();
	// An asset channel has one funding output, and the commitment must
	// spend it.
	if (
		!state.auxiliaryState ||
		!state.fundingTxid ||
		!state.remoteBasepoints ||
		transaction.ins.length !== 1 ||
		!transaction.ins[0].hash.equals(state.fundingTxid) ||
		transaction.ins[0].index !== state.fundingOutputIndex
	) {
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportState,
			'Commitment does not spend the recorded asset funding output'
		);
	}
	const stored = [
		...state.auxiliaryState.localCommitments.values(),
		...state.auxiliaryState.remoteCommitments.values()
	]
		.map((entry) => tapchannelmsg.decodeCommitment(entry.customData))
		.filter((entry) => {
			const list = outputs(entry);
			return (
				list.length > 0 &&
				list.every((output) =>
					proof.txid(output.proof.anchorTx).equals(proof.txid(coreTransaction))
				)
			);
		});
	if (stored.length !== 1)
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportState,
			'Exact commitment is missing or ambiguous in durable channel state'
		);
	// Snapshot the block, all proof bytes and application callbacks before awaiting.
	const commitment = tapchannel.reanchorCommitment(
		stored[0],
		coreTransaction,
		options.block
	);
	const funding = decodeAssetFunding(state.auxiliaryState.channelData);
	const histories = options.fundingProofs.map((file) =>
		proof.decodeFile(proof.encodeFile(file))
	);
	const verifier = { ...options.verifier };
	const chainParamsHrp = options.chainParamsHrp;
	const expectedFunding = new Map(
		funding.channel.fundedAssets.map((output) => [
			output.assetId.toString('hex'),
			output
		])
	);
	if (
		expectedFunding.size !== funding.channel.fundedAssets.length ||
		histories.length !== expectedFunding.size ||
		!histories.length
	)
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportHistory,
			'Every funding asset history is required'
		);
	const packets = new Map<string, tappsbt.VPacket>();
	const provenance = new Map<string, proof.File>();
	for (const file of histories) {
		const verified = await proof.verifyFile(file, verifier);
		const last = proof.decodeProof(
			file.proofs[file.proofs.length - 1].proofBytes
		);
		const id = asset.assetId(verified.asset).toString('hex');
		const expected = expectedFunding.get(id);
		if (
			!expected ||
			packets.has(id) ||
			!verified.outPoint.hash.equals(state.fundingTxid) ||
			verified.outPoint.index !== state.fundingOutputIndex ||
			!asset
				.encodeAsset(verified.asset)
				.equals(asset.encodeAsset(expected.proof.asset))
		) {
			throw new TapError(
				BeignetLightningErrorCode.UpstreamImportHistory,
				'Funding history differs from the recorded channel asset'
			);
		}
		packets.set(
			id,
			tappsbt.fromProofs([last], chainParamsHrp, tappsbt.VPacketVersion.V1)
		);
		provenance.set(id, file);
	}
	const proofFiles: proof.File[] = [];
	for (const output of outputs(commitment)) {
		const packet = packets.get(output.assetId.toString('hex'));
		const history = provenance.get(output.assetId.toString('hex'));
		if (!packet || !history)
			throw new TapError(
				BeignetLightningErrorCode.UpstreamImportHistory,
				'Commitment asset has no funding history'
			);
		const included = output.proof.inclusionProof;
		const key = Buffer.from(output.proof.asset.scriptKey);
		packet.outputs.push({
			amount: output.amount,
			assetVersion: output.proof.asset.version,
			type: output.proof.asset.splitCommitmentRoot
				? tappsbt.VOutputType.SplitRoot
				: tappsbt.VOutputType.Simple,
			interactive: true,
			anchorOutputIndex: included.outputIndex,
			anchorOutputInternalKey: included.internalKey,
			anchorOutputTapscriptSibling:
				included.commitmentProof?.tapSiblingPreimage,
			anchorOutputBip32Derivation: [],
			anchorOutputTaprootBip32Derivation: [],
			scriptKey: { pubKey: key },
			lockTime: output.proof.asset.lockTime,
			relativeLockTime: output.proof.asset.relativeLockTime,
			altLeaves: [],
			proofSuffix: output.proof
		});
		const complete = proof.decodeFile(proof.encodeFile(history));
		proof.appendProof(complete, output.proof);
		await proof.verifyFile(complete, verifier);
		proofFiles.push(complete);
	}
	const virtualPackets = [...packets.values()];
	if (virtualPackets.some((packet) => !packet.outputs.length))
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportHistory,
			'Commitment omits a funded asset'
		);
	tapchannel.signCommitVirtualPackets(virtualPackets);
	tapsend.createOutputCommitments(virtualPackets, {
		noSTXOProofs: !funding.stxo,
		spenderLeaves: funding.spender
	});
	const anchor = virtualPackets[0].inputs[0].anchor;
	const template: tapsend.AnchorTemplate = {
		tx: coreTransaction,
		inputs: [{ prevOut: coreTransaction.txIn[0].prevOut, anchor }],
		outputs: transaction.outs.map(() => ({
			bip32Derivation: [],
			trBip32Derivation: []
		}))
	};
	for (const packet of virtualPackets)
		for (const output of packet.outputs) {
			if (
				!output.asset ||
				!output.proofSuffix ||
				!asset
					.encodeAsset(output.asset)
					.equals(asset.encodeAsset(output.proofSuffix.asset))
			)
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Reconstructed virtual packet changes the recorded commitment'
				);
			template.outputs[output.anchorOutputIndex].internalKey =
				output.anchorOutputInternalKey;
			template.outputs[output.anchorOutputIndex].tapscriptSibling =
				output.anchorOutputTapscriptSibling;
		}
	tapsend.validateAnchorInputs(template, virtualPackets);
	tapsend.validateAnchorOutputs(template, virtualPackets);
	const bitcoinOnlyTrees = new Map<
		number,
		{
			internalKey: Buffer;
			leaves: { depth: number; leafVersion: number; script: Buffer }[];
			encodedProof: Buffer;
		}
	>();
	for (const output of outputs(commitment))
		for (const exclusion of output.proof.exclusionProofs) {
			const tapscript = exclusion.tapscriptProof;
			if (!tapscript) continue;
			const index = exclusion.outputIndex;
			const previous = bitcoinOnlyTrees.get(index);
			const encodedProof = proof.encodeTaprootProof(exclusion);
			if (previous && !previous.encodedProof.equals(encodedProof))
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Conflicting Bitcoin-only exclusion trees'
				);
			if (template.outputs[index]?.internalKey)
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Bitcoin-only exclusion overlaps an asset output'
				);
			const script = transaction.outs[index]?.script;
			const derived = proof.taprootProofDeriveByTapscriptProof(exclusion);
			if (
				!script ||
				!script.equals(
					Buffer.concat([Buffer.from([0x51, 0x20]), derived.subarray(1)])
				)
			)
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Bitcoin-only exclusion does not match the confirmed output'
				);
			const preimages = [tapscript.tapPreimage1, tapscript.tapPreimage2].filter(
				(entry): entry is commitmentTree.TapscriptPreimage =>
					!!entry?.preimage.length
			);
			if (
				preimages.some(
					(entry) => entry.type !== commitmentTree.TapscriptPreimageType.Leaf
				)
			)
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Bitcoin-only exclusion does not reveal a complete script tree'
				);
			if (!preimages.length && !tapscript.bip86)
				throw new TapError(
					BeignetLightningErrorCode.UpstreamImportCommitment,
					'Bitcoin-only exclusion has no script tree'
				);
			const leaves = preimages.map((entry) => ({
				...commitmentTree.leafFromPreimage(entry),
				depth: preimages.length === 2 ? 1 : 0
			}));
			bitcoinOnlyTrees.set(index, {
				internalKey: exclusion.internalKey,
				leaves,
				encodedProof
			});
		}
	transaction.outs.forEach((output, index) => {
		if (
			output.script.length === 34 &&
			output.script[0] === 0x51 &&
			output.script[1] === 0x20 &&
			!template.outputs[index].internalKey &&
			!bitcoinOnlyTrees.has(index)
		)
			throw new TapError(
				BeignetLightningErrorCode.UpstreamImportCommitment,
				'Unknown Taproot commitment output'
			);
	});
	if (!state.fundingTaprootMerkleRoot)
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportState,
			'The channel records no asset root of its funding output'
		);
	const expectedBitcoin = scripts().createTaprootFundingScript(
		state.localBasepoints.fundingPubkey,
		state.remoteBasepoints.fundingPubkey,
		undefined,
		state.fundingTaprootMerkleRoot
	);
	const witness = transaction.ins[0].witness;
	if (
		!anchor.pkScript.equals(expectedBitcoin.p2trOutput) ||
		anchor.value !== state.fundingSatoshis ||
		witness.length !== 1 ||
		witness[0].length !== 64 ||
		!ecc.verifySchnorr(
			transaction.hashForWitnessV1(
				0,
				[anchor.pkScript],
				[Number(anchor.value)],
				bitcoin.Transaction.SIGHASH_DEFAULT
			),
			expectedBitcoin.p2trOutput.subarray(2),
			witness[0]
		)
	)
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportCommitment,
			'Commitment funding signature is invalid'
		);
	const psbt = new bitcoin.Psbt();
	psbt.setVersion(transaction.version);
	psbt.setLocktime(transaction.locktime);
	psbt.addInput({
		hash: transaction.ins[0].hash,
		index: transaction.ins[0].index,
		sequence: transaction.ins[0].sequence,
		witnessUtxo: { script: anchor.pkScript, value: Number(anchor.value) },
		tapInternalKey: anchor.internalKey!.subarray(1),
		tapMerkleRoot: anchor.merkleRoot
	});
	for (let index = 0; index < transaction.outs.length; index++) {
		const bitcoinOnly = bitcoinOnlyTrees.get(index);
		psbt.addOutput({
			...transaction.outs[index],
			...(bitcoinOnly
				? {
						tapInternalKey: bitcoinOnly.internalKey.subarray(1),
						...(bitcoinOnly.leaves.length
							? { tapTree: { leaves: bitcoinOnly.leaves } }
							: {})
					}
				: {})
		});
		const internalKey = template.outputs[index].internalKey;
		// The complete asset proof already authenticates this key and script root.
		// BIP 174 metadata can carry the key without exposing every Bitcoin leaf.
		if (internalKey)
			psbt.data.updateOutput(index, {
				tapInternalKey: internalKey.subarray(1)
			});
	}
	psbt.updateInput(0, {
		finalScriptWitness: Buffer.concat([Buffer.from([1, 64]), witness[0]])
	});
	if (!psbt.extractTransaction(true).toBuffer().equals(transaction.toBuffer()))
		throw new TapError(
			BeignetLightningErrorCode.UpstreamImportCommitment,
			'Anchor PSBT changed the confirmed transaction'
		);
	return {
		transactionId,
		request: {
			anchor_psbt: psbt.toBase64(),
			virtual_psbts: virtualPackets.map((packet) =>
				tappsbt.encodePacket(packet).toString('base64')
			),
			change_output_index: -1,
			skip_anchor_tx_broadcast: true,
			label: `native-commitment-${transactionId}`
		},
		proofFiles
	};
}
