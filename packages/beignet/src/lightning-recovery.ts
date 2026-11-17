import * as bitcoin from 'bitcoinjs-lib';
import {
	native,
	scripts,
	type IAuxiliarySweepContext,
	type IAuxiliarySweepInput,
	type IAuxiliarySweepResult
} from './lightning-engine';
import { BeignetLightningErrorCode } from './lightning-errors';
import {
	asset,
	encoding,
	keys,
	proof,
	tapchannel,
	tapchannelmsg,
	tappsbt,
	tapscript,
	tapsend,
	TapError
} from 'ts-tap';

type Context = IAuxiliarySweepContext;
type Input = IAuxiliarySweepInput;
export interface AssetSweepOptions {
	chainParamsHrp: string;
	destination: tapchannelmsg.AuxShutdownMsg;
	funding: tapchannelmsg.OpenChannel;
	stxo: boolean;
	spender: boolean;
}
const fail = (message: string): never => {
	throw new TapError(
		BeignetLightningErrorCode.Recovery,
		`Asset recovery: ${message}`
	);
};
const nativeTx = (tx: proof.MsgTx): bitcoin.Transaction =>
	bitcoin.Transaction.fromBuffer(proof.encodeTx(tx));
const coreTx = (tx: bitcoin.Transaction): proof.MsgTx =>
	proof.decodeTx(tx.toBuffer());
const sameKey = (a: Buffer, b: Buffer): boolean =>
	a.subarray(1).equals(b.subarray(1));
const blockPlaceholder = (): proof.AnchorBlock => ({
	height: 0,
	header: {
		version: 0,
		prevBlock: Buffer.alloc(32),
		merkleRoot: Buffer.alloc(32),
		timestamp: 0,
		bits: 0,
		nonce: 0
	},
	txMerkleProof: { nodes: [], bits: [] }
});

/** The keys of one commitment, as its holder and its peer derive them. */
interface ChannelKeys {
	revocation: Buffer;
	delayed: Buffer;
	holderHtlc: Buffer;
	peerHtlc: Buffer;
	csv: number;
}
function channelKeys(
	context: Context,
	commitment: tapchannelmsg.Commitment
): ChannelKeys {
	const state = context.state,
		remote = state.remoteBasepoints;
	if (!remote) return fail('remote basepoints are unavailable');
	const ours = context.side === 'local';
	const secret = ours
		? native.keys.generateFromSeed(
				state.localPerCommitmentSeed,
				native.keys.MAX_INDEX - context.commitmentNumber
			)
		: state.shaChainStore.getSecret(
				native.keys.MAX_INDEX - context.commitmentNumber
			);
	const first = [
		...commitment.localAssets,
		...commitment.remoteAssets,
		...[...commitment.outgoingHtlcAssets.values()].flat(),
		...[...commitment.incomingHtlcAssets.values()].flat()
	][0];
	const point = secret
		? native.keys.perCommitmentPointFromSecret(secret)
		: first
			? native.chain.selectTheirPerCommitmentPoint(
					nativeTx(first.proof.anchorTx),
					state,
					context.commitmentNumber
				)
			: undefined;
	if (!point) return fail('commitment point is unavailable');
	const holder = ours ? state.localBasepoints : remote;
	const peer = ours ? remote : state.localBasepoints;
	return {
		revocation: native.keys.deriveRevocationPubkey(
			peer.revocationBasepoint,
			point
		),
		delayed: native.keys.derivePublicKey(holder.delayedPaymentBasepoint, point),
		holderHtlc: native.keys.derivePublicKey(holder.htlcBasepoint, point),
		peerHtlc: native.keys.derivePublicKey(peer.htlcBasepoint, point),
		csv: ours ? state.remoteConfig.toSelfDelay : state.localConfig.toSelfDelay
	};
}

function selectedAssets(
	commitment: tapchannelmsg.Commitment,
	input: Input
): tapchannelmsg.AssetOutput[] {
	if (input.kind === 'to_local_delayed' || input.kind === 'to_local_revocation')
		return commitment.localAssets;
	if (input.kind === 'to_remote') return commitment.remoteAssets;
	if (input.htlcId === undefined || input.direction === undefined)
		return fail('HTLC identity is missing');
	return (
		(input.direction === native.channel.HtlcDirection.OFFERED
			? commitment.outgoingHtlcAssets
			: commitment.incomingHtlcAssets
		).get(input.htlcId) ?? []
	);
}

interface SpendTree {
	internalKey: Buffer;
	taprootKey: Buffer;
	tapscriptRoot: Buffer;
	script?: Buffer;
	controlBlock?: Buffer;
}

/** Remove the auxiliary Bitcoin sibling and restore the asset internal key. */
function treeFromBitcoinWitness(
	internalKey: Buffer,
	script: Buffer,
	control: Buffer
): SpendTree {
	if (control.length < 65 || (control.length - 33) % 32 !== 0)
		return fail('asset output control block is incomplete');
	const path = control.subarray(33, control.length - 32);
	let root = tapscript.tapLeafHash(script, control[0] & 0xfe);
	for (let i = 0; i < path.length; i += 32)
		root = tapscript.tapBranchHash(root, path.subarray(i, i + 32));
	const key = keys.tweakPubKey(
		internalKey.subarray(1),
		encoding.taggedHash('TapTweak', internalKey.subarray(1), root)
	);
	return {
		internalKey,
		taprootKey: key,
		tapscriptRoot: root,
		script,
		controlBlock: Buffer.concat([
			Buffer.from([(control[0] & 0xfe) | (key[0] & 1)]),
			internalKey.subarray(1),
			path
		])
	};
}

function commitmentSpendTree(
	context: Context,
	input: Input,
	channel: ChannelKeys,
	sourceOutPoint?: asset.OutPoint
): SpendTree {
	const htlc =
		input.kind.startsWith('htlc_') || input.kind.startsWith('second_level_');
	const internalKey = htlc
		? tapchannel.tweakPubKeyWithIndex(
				channel.revocation,
				input.htlcId ?? fail('HTLC index is missing')
			)
		: keys.TAPROOT_NUMS_KEY;
	if (input.leafScript && input.controlBlock)
		return treeFromBitcoinWitness(
			internalKey,
			input.leafScript,
			input.controlBlock
		);
	if (input.kind === 'second_level_revocation') {
		const source =
			input.sourceTransaction ??
			fail('second-level parent transaction is missing');
		if (!sourceOutPoint)
			return fail('second-level commitment outpoint is unavailable');
		const matches = source.ins.filter(
			(vin) =>
				Buffer.from(vin.hash).equals(sourceOutPoint.hash) &&
				vin.index === sourceOutPoint.index
		);
		if (matches.length !== 1)
			return fail('second-level commitment input is missing or duplicated');
		const witness = matches[0].witness;
		if (!witness || witness.length < 2)
			return fail('second-level Bitcoin witness is unavailable');
		return treeFromBitcoinWitness(
			internalKey,
			witness[witness.length - 2],
			witness[witness.length - 1]
		);
	}
	const hash = input.paymentHash ?? fail('HTLC payment hash is missing');
	const offered =
		context.side === 'local'
			? input.direction === native.channel.HtlcDirection.OFFERED
			: input.direction === native.channel.HtlcDirection.RECEIVED;
	const output = offered
		? scripts().buildTaprootOfferedHtlcOutput(
				channel.revocation,
				channel.holderHtlc,
				channel.peerHtlc,
				hash
			)
		: scripts().buildTaprootReceivedHtlcOutput(
				channel.revocation,
				channel.holderHtlc,
				channel.peerHtlc,
				hash,
				input.cltvExpiry ?? fail('HTLC expiry is missing')
			);
	return tapchannel.createScriptTree(internalKey, [
		output.success,
		output.timeout
	]);
}

function signInput(
	context: Pick<Context, 'sign'>,
	input: Input,
	packet: tappsbt.VPacket,
	index: number,
	tree: SpendTree,
	keyPath: boolean,
	hashType = 0
): Buffer {
	const inputAsset = tapsend.inputAsset(packet.inputs[index]);
	if (!sameKey(inputAsset.scriptKey, tree.taprootKey))
		return fail(
			'reconstructed asset script key differs from the committed key'
		);
	const request = tapchannel.virtualSigningRequest(
		packet,
		index,
		keyPath ? tree.taprootKey : input.publicKey,
		hashType,
		keyPath ? undefined : tree.script
	);
	const signature = context.sign({
		transactionInputIndex: input.transactionInputIndex,
		publicKey: input.publicKey,
		sigHash: request.sigHash,
		...(keyPath
			? {
					singleTweak: tapchannel.scriptKeyTweakFromHtlcIndex(
						input.htlcId ?? fail('key path HTLC index is missing')
					),
					taprootMerkleRoot: tree.tapscriptRoot
				}
			: {})
	});
	return tapchannel.signatureWitness(request, signature);
}

function parentSecondLevel(
	context: Context,
	input: Input,
	outputs: tapchannelmsg.AssetOutput[],
	channel: ChannelKeys,
	options: AssetSweepOptions
): tapchannel.PreparedSecondLevel {
	const source = input.sourceTransaction ?? context.transaction;
	const revocation = channel.revocation;
	const base = scripts().buildTaprootSecondLevelOutput(
		revocation,
		channel.delayed,
		channel.csv
	);
	const tree = tapchannel.createScriptTree(revocation, [base.delay]);
	const prepared = tapchannel.prepareSecondLevelHtlc({
		assets: outputs,
		commitTx: outputs[0].proof.anchorTx,
		htlcIndex: input.htlcId ?? fail('HTLC index is missing'),
		tree,
		bitcoinValue: BigInt(source.outs[0].value),
		sequence: 1,
		lockTime: source.locktime,
		chainParamsHrp: options.chainParamsHrp,
		stxo: options.stxo,
		spender: options.spender
	});
	if (
		!tapsend
			.allocationFinalPkScript(prepared.allocation)
			.equals(source.outs[0].script)
	)
		return fail(
			'second-level Bitcoin output differs from its asset commitment'
		);
	return prepared;
}

function peerSignature(
	context: Context,
	input: Input,
	id: Buffer
): tapchannelmsg.AssetSig {
	const view = context.state.auxiliaryState!.localCommitments.get(
		context.commitmentNumber
	)!;
	const record = view.peerSignatures?.get(
		tapchannelmsg.ChannelRecordType.HtlcSigs
	);
	if (!record) return fail('persisted peer asset signatures are missing');
	const indexes = [...(view.htlcOutputIndexes?.entries() ?? [])].sort(
		([, a], [, b]) => a - b
	);
	const index = indexes.findIndex(
		([key]) => key === `${input.direction}:${input.htlcId}`
	);
	const rows = tapchannelmsg.decodeHtlcPartialSigs(record);
	const matches = rows[index]?.filter((signature) =>
		signature.assetId.equals(id)
	);
	if (!matches || matches.length !== 1)
		return fail('peer asset signature does not cover this HTLC tranche');
	return matches[0];
}

function completeSecondLevel(
	context: Context,
	input: Input,
	outputs: tapchannelmsg.AssetOutput[],
	channel: ChannelKeys,
	options: AssetSweepOptions
): tapchannel.PreparedSecondLevel {
	const prepared = parentSecondLevel(context, input, outputs, channel, options);
	if (input.kind === 'second_level_delayed') {
		if (!input.previousAuxiliaryData)
			return fail('signed virtual parent transition is missing');
		const prior = tapchannelmsg.decodeContractResolution(
			input.previousAuxiliaryData
		).firstLevelSweepPackets;
		for (const packet of prepared.packets) {
			const id = packet.inputs[0].prevId.id;
			const old = prior.find((candidate) =>
				candidate.inputs[0]?.prevId.id.equals(id)
			);
			if (!old?.outputs[0]?.asset)
				return fail('signed virtual parent tranche is missing');
			tapchannel.setPacketWitnesses(
				packet,
				old.outputs[0].asset.prevWitnesses.map((witness) => witness.txWitness)
			);
		}
		return prepared;
	}
	const tree = commitmentSpendTree(
		context,
		input,
		channel,
		proof.proofOutPoint(outputs[0].proof)
	);
	for (const packet of prepared.packets) {
		if (input.kind === 'second_level_revocation') {
			const signature = signInput(
				context,
				{ ...input, publicKey: channel.revocation },
				packet,
				0,
				tree,
				true
			);
			tapchannel.setPacketWitnesses(packet, [[signature]]);
			continue;
		}
		const signature = signInput(context, input, packet, 0, tree, false);
		const peer = peerSignature(context, input, packet.inputs[0].prevId.id);
		const peerRequest = tapchannel.virtualSigningRequest(
			packet,
			0,
			channel.peerHtlc,
			peer.sigHashType,
			tree.script
		);
		tapchannel.verifyAssetSignature(peerRequest, peer);
		const witness = [
			tapchannel.signatureWitness(peerRequest, peer.signature),
			signature
		];
		if (input.kind === 'htlc_second_level_success')
			witness.push(input.preimage ?? fail('payment preimage is missing'));
		witness.push(tree.script!, tree.controlBlock!);
		tapchannel.setPacketWitnesses(packet, [witness]);
	}
	return prepared;
}

/**
 * The asset view of a commitment. One of this node's own, and one of the
 * peer's that is not revoked, is among the signed views. A commitment of
 * the peer that was revoked is among the revoked views, where the engine
 * holds the one it saw on the chain: that is the one to punish.
 */
export const commitmentView = <V>(
	auxiliary:
		| {
				localCommitments: Map<bigint, V>;
				remoteCommitments: Map<bigint, V>;
				revokedCommitments?: Map<bigint, V>;
		  }
		| undefined,
	side: 'local' | 'remote',
	commitmentNumber: bigint
): V | undefined =>
	side === 'local'
		? auxiliary?.localCommitments.get(commitmentNumber)
		: (auxiliary?.remoteCommitments.get(commitmentNumber) ??
			auxiliary?.revokedCommitments?.get(commitmentNumber));

/** Build signed asset sweeps before the resolver signs the Bitcoin transaction. */
export const prepareAssetSweep = (
	context: Context,
	options: AssetSweepOptions
): IAuxiliarySweepResult => {
	const view = commitmentView(
		context.state.auxiliaryState,
		context.side === 'local' ? 'local' : 'remote',
		context.commitmentNumber
	);
	if (!view) return fail('signed commitment data is unavailable');
	const commitment = tapchannelmsg.decodeCommitment(view.customData);
	if (
		!!commitment.stxo !== options.stxo ||
		!!commitment.spender !== options.spender
	)
		return fail('recovery feature flags differ from the signed commitment');
	const channel = channelKeys(context, commitment);
	const records: {
		output: tapchannelmsg.AssetOutput;
		input: Input;
		tree: SpendTree;
	}[] = [];
	const parentPackets: tappsbt.VPacket[] = [];
	for (const input of context.inputs) {
		const outputs = selectedAssets(commitment, input);
		if (!outputs.length) continue;
		if (input.kind.startsWith('htlc_second_level_')) {
			if (context.inputs.length !== 1)
				return fail(
					'pre-signed second-level transfers must retain their input/output pair'
				);
			const prepared = completeSecondLevel(
				context,
				input,
				outputs,
				channel,
				options
			);
			return {
				outputScripts: new Map([
					[0, tapsend.allocationFinalPkScript(prepared.allocation)]
				]),
				customData: tapchannelmsg.encodeContractResolution({
					firstLevelSweepPackets: prepared.packets,
					stxoLeaves: options.stxo,
					spenderLeaves: options.spender
				})
			};
		}
		if (input.kind.startsWith('second_level_')) {
			const prepared = completeSecondLevel(
				context,
				input,
				outputs,
				channel,
				options
			);
			parentPackets.push(...prepared.packets);
			const source =
				input.sourceTransaction ??
				fail('second-level parent transaction is missing');
			// Bitcoin-only change exclusions are supplied at confirmation. The
			// provisional proof needs inclusion and the exact parent ID to sign.
			const actualSource = coreTx(source);
			const sourceProofs = tapchannel.finalizeSecondLevelHtlc(
				prepared,
				{ ...actualSource, txOut: [actualSource.txOut[0]] },
				blockPlaceholder()
			);
			for (const sourceProof of sourceProofs)
				sourceProof.anchorTx = actualSource;
			const revocation = channel.revocation;
			const base = scripts().buildTaprootSecondLevelOutput(
				revocation,
				channel.delayed,
				channel.csv
			);
			const tree = tapchannel.tweakHtlcTree(
				tapchannel.createScriptTree(revocation, [base.delay]),
				input.htlcId!
			);
			for (const sourceProof of sourceProofs)
				records.push({
					output: {
						assetId: asset.assetId(sourceProof.asset),
						amount: sourceProof.asset.amount,
						proof: sourceProof
					},
					input,
					tree: {
						...tree,
						script: base.delay.script,
						controlBlock: tree.controlBlocks[0]
					}
				});
		} else {
			const tree = commitmentSpendTree(context, input, channel);
			for (const output of outputs) records.push({ output, input, tree });
		}
	}
	if (!records.length) return fail('sweep has no asset inputs');
	const knownIds = new Set(
		options.funding.fundedAssets.map((output) => output.assetId.toString('hex'))
	);
	if (
		records.some(
			(record) => !knownIds.has(record.output.assetId.toString('hex'))
		)
	)
		return fail('sweep contains an asset not held by the channel');
	const relativeLockTime = context.inputs.reduce((delay, input) => {
		const sequence =
			context.transaction.ins[input.transactionInputIndex].sequence;
		return sequence < 0x80000000 && BigInt(sequence) > delay
			? BigInt(sequence)
			: delay;
	}, 0n);
	const prepared = tapchannel.prepareAssetSweep({
		proofs: records.map((record) => record.output.proof),
		chainParamsHrp: options.chainParamsHrp,
		internalKey: options.destination.assetInternalKey,
		genScriptKey: (id) => ({
			pubKey:
				options.destination.scriptKeys.get(id.toString('hex')) ??
				fail('wallet sweep script key is missing')
		}),
		outputIndex: 0,
		bitcoinValue: BigInt(context.transaction.outs[0].value),
		lockTime: BigInt(context.transaction.locktime),
		relativeLockTime,
		stxo: options.stxo,
		spender: options.spender
	});
	for (const packet of prepared.packets) {
		const witnesses = packet.inputs.map((vin, index) => {
			const record = records.find((candidate) => {
				const point = proof.proofOutPoint(candidate.output.proof);
				return (
					point.index === vin.prevId.outPoint.index &&
					point.hash.equals(vin.prevId.outPoint.hash) &&
					candidate.output.assetId.equals(vin.prevId.id) &&
					sameKey(candidate.output.proof.asset.scriptKey, vin.prevId.scriptKey)
				);
			});
			if (!record) return fail('virtual input has no native witness branch');
			const keyPath =
				record.input.kind === 'htlc_revocation' ||
				record.input.kind === 'second_level_revocation';
			const signature = signInput(
				context,
				record.input,
				packet,
				index,
				record.tree,
				keyPath
			);
			if (keyPath) return [signature];
			return [
				signature,
				...(record.input.kind === 'htlc_success'
					? [record.input.preimage ?? fail('payment preimage is missing')]
					: []),
				record.tree.script!,
				record.tree.controlBlock!
			];
		});
		tapchannel.setPacketWitnesses(packet, witnesses);
	}
	const committed = tapchannel.commitAssetSweep(prepared);
	return {
		outputScripts: new Map([[0, committed.pkScript]]),
		customData: tapchannelmsg.encodeContractResolution({
			firstLevelSweepPackets: parentPackets.length
				? parentPackets
				: committed.packets,
			...(parentPackets.length
				? { secondLevelSweepPackets: committed.packets }
				: {}),
			stxoLeaves: options.stxo,
			spenderLeaves: options.spender
		})
	};
};

export const assetInputKey = (input: asset.PrevId): string =>
	`${input.outPoint.hash.toString('hex')}:${
		input.outPoint.index
	}:${input.id.toString('hex')}:${input.scriptKey.toString('hex')}`;

export interface FinalizedAssetOutput {
	assetId: Buffer;
	scriptKey: Buffer;
	proof: proof.Proof;
	file: proof.File;
}
export interface FinalizeAssetSweepRequest {
	auxiliaryData: Buffer;
	transaction: bitcoin.Transaction;
	block: proof.AnchorBlock;
	/** Complete confirmed histories, keyed by assetInputKey. */
	inputFiles: ReadonlyMap<string, proof.File>;
	verifier: proof.VerifierContext;
	/** Needed when a child sweep also carries its signed virtual parent. */
	secondLevelParent?: {
		transaction: bitcoin.Transaction;
		block: proof.AnchorBlock;
		noAssetAllocations?: readonly tapsend.Allocation[];
	};
	/** Internal keys and script trees of Bitcoin-only change outputs. */
	noAssetAllocations?: readonly tapsend.Allocation[];
}

/** Finalize persisted recovery packets into fully verified, importable asset files. */
export const finalizeAssetSweep = async (
	request: FinalizeAssetSweepRequest
): Promise<FinalizedAssetOutput[]> => {
	const resolution = tapchannelmsg.decodeContractResolution(
		request.auxiliaryData
	);
	const files = new Map(request.inputFiles);
	const finalize = async (
		packets: tappsbt.VPacket[],
		transaction: bitcoin.Transaction,
		block: proof.AnchorBlock,
		noAssetAllocations: readonly tapsend.Allocation[]
	): Promise<FinalizedAssetOutput[]> => {
		if (!packets.length)
			return fail('persisted resolution contains no packets');
		for (const packet of packets) tapchannel.validatePacketWitnesses(packet);
		// Serialized packets already carry the committed STXO/spender leaves.
		const commitments = tapsend.createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const template = tapsend.prepareAnchoringTemplate(packets);
		const tx = coreTx(transaction);
		const allocations = new Map<number, tapsend.Allocation>();
		for (const packet of packets)
			for (const output of packet.outputs) {
				const index = output.anchorOutputIndex;
				const bitcoinOutput =
					tx.txOut[index] ??
					fail('confirmed recovery is missing an asset output');
				const existing = allocations.get(index);
				if (existing) {
					existing.amount += output.amount;
					continue;
				}
				allocations.set(index, {
					type: tapsend.AllocationType.ToLocal,
					amount: output.amount,
					outputIndex: index,
					internalKey: output.anchorOutputInternalKey,
					assetVersion: output.assetVersion,
					genScriptKey: () => output.scriptKey,
					btcAmount: bitcoinOutput.value,
					siblingPreimage: output.anchorOutputTapscriptSibling,
					outputCommitment: commitments.get(index)
				});
			}
		for (const allocation of allocations.values()) {
			if (
				!tapsend
					.allocationFinalPkScript(allocation)
					.equals(tx.txOut[allocation.outputIndex].pkScript)
			)
				return fail('confirmed recovery changes an asset output');
		}
		for (const allocation of noAssetAllocations) {
			if (
				allocation.type !== tapsend.AllocationType.NoAssets ||
				allocations.has(allocation.outputIndex)
			)
				return fail('invalid Bitcoin-only recovery output');
			const output = tx.txOut[allocation.outputIndex];
			if (
				!output ||
				!tapsend.allocationFinalPkScript(allocation).equals(output.pkScript) ||
				allocation.btcAmount !== output.value
			)
				return fail('Bitcoin-only recovery output differs');
			allocations.set(allocation.outputIndex, allocation);
			template.outputs[allocation.outputIndex] = {
				internalKey: allocation.internalKey,
				bip32Derivation: [],
				trBip32Derivation: [],
				tapscriptSibling: tapsend.allocationTapscriptSibling(allocation)
			};
		}
		for (const packet of packets)
			for (const input of packet.inputs) {
				if (
					!tx.txIn.some(
						(vin) =>
							vin.prevOut.index === input.prevId.outPoint.index &&
							vin.prevOut.hash.equals(input.prevId.outPoint.hash)
					)
				)
					return fail('confirmed recovery omits an asset input');
			}
		const results: FinalizedAssetOutput[] = [];
		for (const packet of packets) {
			const histories = packet.inputs.map(
				(input) =>
					files.get(assetInputKey(input.prevId)) ??
					fail('complete input proof history is missing')
			);
			for (let i = 0; i < packet.inputs.length; i++) {
				const last = proof.fileLastProof(histories[i]);
				const expected = packet.inputs[i].prevId;
				const actual = proof.proofOutPoint(last);
				if (
					actual.index !== expected.outPoint.index ||
					!actual.hash.equals(expected.outPoint.hash) ||
					!asset.assetId(last.asset).equals(expected.id) ||
					!last.asset.scriptKey.equals(expected.scriptKey)
				)
					return fail('input proof history names a different asset');
			}
			for (let outIndex = 0; outIndex < packet.outputs.length; outIndex++) {
				const suffix = tapsend.createProofSuffixCustom(
					{
						finalTx: tx,
						template,
						block,
						vPkt: packet,
						outputCommitments: commitments,
						outIndex,
						noSTXOProofs: !resolution.stxoLeaves,
						additionalInputs: histories.slice(1),
						allPackets: packets
					},
					tapsend.nonAssetExclusionProofs([...allocations.values()])
				);
				const file = proof.decodeFile(proof.encodeFile(histories[0]));
				proof.appendProof(file, suffix);
				await proof.verifyFile(file, request.verifier);
				const id = asset.assetId(suffix.asset);
				files.set(
					assetInputKey({
						outPoint: proof.proofOutPoint(suffix),
						id,
						scriptKey: suffix.asset.scriptKey
					}),
					file
				);
				results.push({
					assetId: id,
					scriptKey: suffix.asset.scriptKey,
					proof: suffix,
					file
				});
			}
		}
		return results;
	};
	if (resolution.secondLevelSweepPackets?.length) {
		if (request.secondLevelParent)
			await finalize(
				resolution.firstLevelSweepPackets,
				request.secondLevelParent.transaction,
				request.secondLevelParent.block,
				request.secondLevelParent.noAssetAllocations ?? []
			);
		return finalize(
			resolution.secondLevelSweepPackets,
			request.transaction,
			request.block,
			request.noAssetAllocations ?? []
		);
	}
	return finalize(
		resolution.firstLevelSweepPackets,
		request.transaction,
		request.block,
		request.noAssetAllocations ?? []
	);
};
