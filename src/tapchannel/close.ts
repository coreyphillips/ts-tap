import { assetId } from '../asset';
import { parseCompressedPubKey, toXOnly, tweakPubKey } from '../crypto/keys';
import { taggedHash } from '../encoding';
import { TapError } from '../errors';
import {
	decodeProof,
	encodeProof,
	proofOutPoint,
	type Proof
} from '../proof/proof';
import type { AnchorBlock } from '../proof/create';
import { newTxMerkleProof, verifyTxMerkleProof } from '../proof/merkle';
import { decodeTx, encodeTx, type MsgTx } from '../proof/tx';
import { taprootOutputKey } from '../proof/taproot';
import type {
	AssetOutput,
	AuxShutdownMsg,
	Commitment
} from '../tapchannelmsg/interface';
import {
	fromProofs,
	VOutputType,
	VPacketVersion,
	type VOutputScriptKey,
	type VPacket
} from '../tappsbt';
import {
	AllocationType,
	assignOutputCommitments,
	createOutputCommitments,
	createProofSuffixCustom,
	nonAssetExclusionProofs,
	DUMMY_AMT_SATS,
	type Allocation,
	type AnchorTemplate
} from '../tapsend';
import {
	fakeCommitTx,
	signCommitVirtualPackets,
	toCommitment,
	sortAllocations,
	type BuiltCommitment,
	type StxoFeatures
} from './commitment';
import { TapchannelErrorCode } from './errors';

/**
 * The least a taproot output may hold for a node to relay the transaction
 * it is in. Every output of a cooperative close is taproot.
 */
export const TAPROOT_DUST_SATS = 330n;

export interface CooperativeCloseOutput {
	shutdown: AuxShutdownMsg;
	outputIndex: number;
	bitcoinValue: bigint;
}
export interface CooperativeCloseRequest extends StxoFeatures {
	fundingProofs: readonly Proof[];
	commitment: Commitment;
	local: CooperativeCloseOutput;
	remote: CooperativeCloseOutput;
	chainParamsHrp: string;
	/** Bitcoin-only shutdown outputs, with their exact script trees. */
	noAssetAllocations?: readonly Allocation[];
}

export interface CooperativeCloseParty {
	shutdown: AuxShutdownMsg;
	/** Bitcoin balance after the negotiated close fee, before asset anchors. */
	bitcoinValue: bigint;
	dustLimit: bigint;
}
export interface CooperativeCloseLayoutRequest extends Omit<
	CooperativeCloseRequest,
	'local' | 'remote' | 'noAssetAllocations'
> {
	local: CooperativeCloseParty;
	remote: CooperativeCloseParty;
}
export interface CooperativeCloseLayout extends BuiltCommitment {
	localAssetOutputIndex?: number;
	remoteAssetOutputIndex?: number;
	localBitcoinOutputIndex?: number;
	remoteBitcoinOutputIndex?: number;
}

/** Preserve each party's exact asset tranches while spending the funding output. */
export const buildCooperativeClose = (
	request: CooperativeCloseRequest
): BuiltCommitment => {
	const { commitment } = request;
	if (commitment.incomingHtlcAssets.size || commitment.outgoingHtlcAssets.size)
		throw new TapError(
			TapchannelErrorCode.PendingHtlcs,
			'cannot cooperatively close with pending asset HTLCs'
		);
	if (!request.fundingProofs.length || (request.spender && !request.stxo))
		throw new TapError(
			TapchannelErrorCode.InvalidFunding,
			'invalid funding or feature flags'
		);
	const point = proofOutPoint(request.fundingProofs[0]);
	const packetsById = new Map<string, VPacket>();
	for (const proof of request.fundingProofs) {
		const id = assetId(proof.asset).toString('hex');
		const outpoint = proofOutPoint(proof);
		if (
			packetsById.has(id) ||
			!outpoint.hash.equals(point.hash) ||
			outpoint.index !== point.index
		)
			throw new TapError(
				TapchannelErrorCode.InvalidFunding,
				'funding asset IDs must be consolidated at one outpoint'
			);
		packetsById.set(
			id,
			fromProofs(
				[decodeProof(encodeProof(proof))],
				request.chainParamsHrp,
				VPacketVersion.V1
			)
		);
	}
	const allocations: Allocation[] = (request.noAssetAllocations ?? []).map(
		(allocation) => {
			if (allocation.type !== AllocationType.NoAssets)
				throw new TapError(
					TapchannelErrorCode.InvalidOutput,
					'extra close allocations must not carry assets'
				);
			return { ...allocation };
		}
	);
	const addOutputs = (
		assets: readonly AssetOutput[],
		output: CooperativeCloseOutput,
		type: number
	): void => {
		if (!assets.length) return;
		const internalKey = parseCompressedPubKey(output.shutdown.assetInternalKey);
		const ids = new Set<string>();
		let total = 0n;
		for (const assetOutput of assets) {
			const id = assetOutput.assetId.toString('hex');
			const packet = packetsById.get(id);
			const scriptKey = output.shutdown.scriptKeys.get(id);
			if (
				!packet ||
				!scriptKey ||
				ids.has(id) ||
				!assetOutput.assetId.equals(assetId(assetOutput.proof.asset)) ||
				assetOutput.amount !== assetOutput.proof.asset.amount
			)
				throw new TapError(
					TapchannelErrorCode.InvalidOutput,
					'close output lacks funding or a unique shutdown script key'
				);
			ids.add(id);
			total += assetOutput.amount;
			packet.outputs.push({
				amount: assetOutput.amount,
				assetVersion: 0,
				type: assetOutput.proof.asset.splitCommitmentRoot
					? VOutputType.SplitRoot
					: VOutputType.Simple,
				interactive: true,
				anchorOutputIndex: output.outputIndex,
				anchorOutputInternalKey: internalKey,
				anchorOutputBip32Derivation: [],
				anchorOutputTaprootBip32Derivation: [],
				scriptKey: {
					pubKey: Buffer.concat([
						Buffer.from([2]),
						parseCompressedPubKey(scriptKey).subarray(1)
					])
				},
				relativeLockTime: 0n,
				lockTime: 0n,
				altLeaves: [],
				...(output.shutdown.proofDeliveryAddress
					? {
							proofDeliveryAddress:
								output.shutdown.proofDeliveryAddress.toString('utf8')
						}
					: {})
			});
		}
		allocations.push({
			type,
			amount: total,
			outputIndex: output.outputIndex,
			assetVersion: 0,
			internalKey,
			btcAmount: output.bitcoinValue,
			genScriptKey: (id) => ({
				pubKey: output.shutdown.scriptKeys.get(id.toString('hex'))!
			})
		});
	};
	addOutputs(commitment.localAssets, request.local, AllocationType.ToLocal);
	addOutputs(commitment.remoteAssets, request.remote, AllocationType.ToRemote);
	const packets = [...packetsById.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, packet]) => packet);
	signCommitVirtualPackets(packets);
	const outputCommitments = createOutputCommitments(packets, {
		noSTXOProofs: !request.stxo,
		spenderLeaves: request.spender
	});
	assignOutputCommitments(allocations, outputCommitments);
	const tx = fakeCommitTx(point, allocations);
	const template: AnchorTemplate = {
		tx,
		inputs: [{ prevOut: point, anchor: packets[0].inputs[0].anchor }],
		outputs: [...allocations]
			.sort((a, b) => a.outputIndex - b.outputIndex)
			.map((allocation) => ({
				internalKey: allocation.internalKey,
				bip32Derivation: [],
				trBip32Derivation: []
			}))
	};
	const block: AnchorBlock = {
		header: {
			version: 0,
			prevBlock: Buffer.alloc(32),
			merkleRoot: Buffer.alloc(32),
			timestamp: 0,
			bits: 0,
			nonce: 0
		},
		height: 0,
		txMerkleProof: { nodes: [], bits: [] }
	};
	for (const packet of packets)
		for (let i = 0; i < packet.outputs.length; i++) {
			packet.outputs[i].proofSuffix = createProofSuffixCustom(
				{
					finalTx: tx,
					template,
					block,
					vPkt: packet,
					outputCommitments,
					outIndex: i,
					noSTXOProofs: !request.stxo,
					allPackets: packets
				},
				nonAssetExclusionProofs(allocations)
			);
		}
	return {
		packets,
		allocations,
		outputCommitments,
		template,
		commitment: toCommitment(allocations, packets, request),
		stxo: request.stxo,
		spender: request.spender
	};
};

/** Upstream cooperative-close layout: separate asset anchors and Bitcoin payouts. */
export const buildCooperativeCloseLayout = (
	request: CooperativeCloseLayoutRequest
): CooperativeCloseLayout => {
	const allocations: Allocation[] = [];
	const party = (
		output: CooperativeCloseParty,
		assets: readonly AssetOutput[],
		type: number
	): { asset?: Allocation; bitcoin?: Allocation } => {
		if (
			output.bitcoinValue < 0n ||
			output.bitcoinValue > 0x7fffffffffffffffn ||
			output.dustLimit < 0n
		)
			throw new TapError(
				TapchannelErrorCode.InvalidOutput,
				'invalid close Bitcoin balance or dust limit'
			);
		let asset: Allocation | undefined;
		if (assets.length) {
			if (output.bitcoinValue < TAPROOT_DUST_SATS)
				throw new TapError(
					TapchannelErrorCode.InvalidOutput,
					'asset close balance cannot fund its anchor'
				);
			asset = {
				type,
				amount: assets.reduce((sum, item) => sum + item.amount, 0n),
				outputIndex: 0,
				btcAmount: DUMMY_AMT_SATS,
				internalKey: output.shutdown.assetInternalKey,
				assetVersion: 0,
				genScriptKey: (id): VOutputScriptKey => ({
					pubKey: output.shutdown.scriptKeys.get(id.toString('hex'))!
				}),
				// Upstream uses the compressed key here, while Bitcoin-only rows use x-only keys.
				sortTaprootKeyBytes: tweakPubKey(
					toXOnly(output.shutdown.assetInternalKey),
					taggedHash('TapTweak', toXOnly(output.shutdown.assetInternalKey))
				)
			};
			allocations.push(asset);
		}
		const remainder = output.bitcoinValue - (asset?.btcAmount ?? 0n);
		// A party without units has a Bitcoin output if and only if its
		// amount is at or above the channel's dust limit, the rule of an
		// ordinary close. A party with units has one beside its asset
		// output only when what is left is above the limit, and keeps it on
		// the asset output otherwise: upstream's rule for that split, which
		// the close layout vectors pin. Neither has one under 330 satoshis,
		// whatever limit was handed in: a taproot output that small is in a
		// transaction no node relays.
		const dust = asset
			? remainder <= output.dustLimit
			: remainder < output.dustLimit;
		if (dust || remainder < TAPROOT_DUST_SATS) {
			if (asset) asset.btcAmount = output.bitcoinValue;
			return { asset };
		}
		const bitcoin: Allocation = {
			type: AllocationType.NoAssets,
			amount: 0n,
			outputIndex: 0,
			btcAmount: remainder,
			internalKey: output.shutdown.btcInternalKey,
			sortTaprootKeyBytes: taprootOutputKey(
				output.shutdown.btcInternalKey,
				Buffer.alloc(0)
			).subarray(1)
		};
		allocations.push(bitcoin);
		return { asset, bitcoin };
	};
	const local = party(
		request.local,
		request.commitment.localAssets,
		AllocationType.ToLocal
	);
	const remote = party(
		request.remote,
		request.commitment.remoteAssets,
		AllocationType.ToRemote
	);
	sortAllocations(allocations);
	const close = buildCooperativeClose({
		...request,
		local: {
			shutdown: request.local.shutdown,
			outputIndex: local.asset?.outputIndex ?? 0,
			bitcoinValue: local.asset?.btcAmount ?? 0n
		},
		remote: {
			shutdown: request.remote.shutdown,
			outputIndex: remote.asset?.outputIndex ?? 0,
			bitcoinValue: remote.asset?.btcAmount ?? 0n
		},
		noAssetAllocations: allocations.filter(
			(allocation) => allocation.type === AllocationType.NoAssets
		)
	});
	close.allocations.sort((a, b) => a.outputIndex - b.outputIndex);
	for (const allocation of close.allocations)
		allocation.sortTaprootKeyBytes =
			allocations[allocation.outputIndex].sortTaprootKeyBytes;
	return {
		...close,
		...(local.asset ? { localAssetOutputIndex: local.asset.outputIndex } : {}),
		...(remote.asset
			? { remoteAssetOutputIndex: remote.asset.outputIndex }
			: {}),
		...(local.bitcoin
			? { localBitcoinOutputIndex: local.bitcoin.outputIndex }
			: {}),
		...(remote.bitcoin
			? { remoteBitcoinOutputIndex: remote.bitcoin.outputIndex }
			: {})
	};
};

/**
 * Recover persisted commitment/close proof suffixes after restart or a reorg.
 * The host must still verify the block header against its chain backend.
 */
export const reanchorCommitment = (
	commitment: Commitment,
	tx: MsgTx,
	block: AnchorBlock
): Commitment => {
	const merkle =
		block.txMerkleProof ??
		(block.transactions && block.txIndex !== undefined
			? newTxMerkleProof(block.transactions, block.txIndex)
			: undefined);
	if (!merkle || !verifyTxMerkleProof(merkle, tx, block.header.merkleRoot))
		throw new TapError(
			TapchannelErrorCode.InvalidOutput,
			'close transaction is not included in the supplied block'
		);
	const update = (output: AssetOutput): AssetOutput => {
		const proof = decodeProof(encodeProof(output.proof));
		const expected = proof.anchorTx;
		if (
			tx.txIn.length !== 1 ||
			!tx.txIn[0].prevOut.hash.equals(proof.prevOut.hash) ||
			tx.txIn[0].prevOut.index !== proof.prevOut.index ||
			tx.txOut.length !== expected.txOut.length
		)
			throw new TapError(
				TapchannelErrorCode.InvalidOutput,
				'close transaction does not spend the recorded channel'
			);
		expected.txOut.forEach((out, i) => {
			if (
				out.value !== tx.txOut[i].value ||
				!out.pkScript.equals(tx.txOut[i].pkScript)
			)
				throw new TapError(
					TapchannelErrorCode.InvalidOutput,
					'close transaction changes a recorded output'
				);
		});
		proof.anchorTx = decodeTx(encodeTx(tx));
		proof.blockHeader = {
			...block.header,
			prevBlock: Buffer.from(block.header.prevBlock),
			merkleRoot: Buffer.from(block.header.merkleRoot)
		};
		proof.blockHeight = block.height;
		proof.txMerkleProof = {
			nodes: merkle.nodes.map((node) => Buffer.from(node)),
			bits: [...merkle.bits]
		};
		return { ...output, proof };
	};
	return {
		...commitment,
		localAssets: commitment.localAssets.map(update),
		remoteAssets: commitment.remoteAssets.map(update),
		incomingHtlcAssets: new Map(
			[...commitment.incomingHtlcAssets].map(([id, outputs]) => [
				id,
				outputs.map(update)
			])
		),
		outgoingHtlcAssets: new Map(
			[...commitment.outgoingHtlcAssets].map(([id, outputs]) => [
				id,
				outputs.map(update)
			])
		)
	};
};
