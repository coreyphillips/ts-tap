import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	encoding,
	keys,
	proof,
	tapchannel,
	tapchannelmsg,
	tappsbt,
	tapscript,
	tapsend
} from 'ts-tap';

type Context = native.channel.IAuxiliarySweepContext;
type Input = native.channel.IAuxiliarySweepInput;
export interface NativeAssetSweepOptions {
	chainParamsHrp: string;
	destination: tapchannelmsg.AuxShutdownMsg;
	funding: tapchannelmsg.OpenChannel;
	stxo: boolean;
	spender: boolean;
}
const fail = (message: string): never => {
	throw new Error(`Asset recovery: ${message}`);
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

function channelKeys(context: Context, commitment: tapchannelmsg.Commitment) {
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
type ChannelKeys = ReturnType<typeof channelKeys>;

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
		? native.script.buildTaprootOfferedHtlcOutput(
				channel.revocation,
				channel.holderHtlc,
				channel.peerHtlc,
				hash
		  )
		: native.script.buildTaprootReceivedHtlcOutput(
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

function childRevocationKey(context: Context, channel: ChannelKeys): Buffer {
	if (!native.channel.isRevokedChildCustodyChannel(context.state.channelType))
		return channel.revocation;
	return (
		context.secondLevelRevocationKey ??
		fail('scoped child revocation key is unavailable')
	);
}

function parentSecondLevel(
	context: Context,
	input: Input,
	outputs: tapchannelmsg.AssetOutput[],
	channel: ChannelKeys,
	options: NativeAssetSweepOptions
): tapchannel.PreparedSecondLevel {
	const source = input.sourceTransaction ?? context.transaction;
	const revocation = childRevocationKey(context, channel);
	const base = native.script.buildTaprootSecondLevelOutput(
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
	options: NativeAssetSweepOptions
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
			const old = prior.find(
				(candidate) => candidate.inputs[0]?.prevId.id.equals(id)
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

/** Build signed asset sweeps before the native resolver signs the Bitcoin transaction. */
export const prepareNativeAssetSweep = (
	context: Context,
	options: NativeAssetSweepOptions
): native.channel.IAuxiliarySweepResult => {
	const view = (
		context.side === 'local'
			? context.state.auxiliaryState?.localCommitments
			: context.state.auxiliaryState?.remoteCommitments
	)?.get(context.commitmentNumber);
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
			const revocation = childRevocationKey(context, channel);
			const base = native.script.buildTaprootSecondLevelOutput(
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

interface ChildCapsule {
	version: 1;
	chainParamsHrp: string;
	htlcId: string;
	commitmentTxid: string;
	sourceOutputIndex: number;
	revocationKey: string;
	delayedKey: string;
	csvDelay: number;
	destination: string;
	parentPackets: string;
	stxo: boolean;
	spender: boolean;
}
const capsuleBytes = (value: string, length?: number): Buffer => {
	if (
		typeof value !== 'string' ||
		!/^(?:[0-9a-f]{2})+$/.test(value) ||
		value.length > 32 * 1024 * 1024
	)
		return fail('invalid revoked child capsule bytes');
	const result = Buffer.from(value, 'hex');
	if (length !== undefined && result.length !== length)
		return fail('invalid revoked child capsule field length');
	return result;
};

/** Pre-sign only the original commitment-to-child asset transition before delegating child custody. */
export function prepareNativeAssetRevokedChild(
	context: native.channel.IAuxiliaryRevokedChildContext,
	options: NativeAssetSweepOptions
): Buffer {
	if (!native.channel.isRevokedChildCustodyChannel(context.state.channelType))
		return fail('child custody was not negotiated');
	const view = context.state.auxiliaryState?.remoteCommitments.get(
		context.commitmentNumber
	);
	if (
		!view ||
		!view.customData.equals(context.commitmentData) ||
		view.secondLevelCommitmentTxid !== context.commitmentTransaction.getId() ||
		!view.secondLevelRevocationKey?.equals(context.secondLevelRevocationKey) ||
		view.htlcOutputIndexes?.get(`${context.direction}:${context.htlcId}`) !==
			context.sourceOutputIndex
	)
		return fail('child custody does not match the signed revoked commitment');
	const commitment = tapchannelmsg.decodeCommitment(context.commitmentData);
	if (
		!!commitment.stxo !== options.stxo ||
		!!commitment.spender !== options.spender
	)
		return fail('child custody feature flags differ');
	const input: Input = {
		kind: 'second_level_revocation',
		commitmentOutputIndex: context.sourceOutputIndex,
		transactionInputIndex: 0,
		publicKey: context.firstLevelRevocationKey,
		htlcId: context.htlcId,
		direction: context.direction,
		paymentHash: context.paymentHash,
		cltvExpiry: context.cltvExpiry,
		sourceTransaction: context.childTemplate,
		leafScript: context.htlcLeafScript,
		controlBlock: context.htlcControlBlock
	};
	const sweep: Context = {
		state: context.state,
		side: 'remote',
		commitmentNumber: context.commitmentNumber,
		transaction: context.childTemplate,
		inputs: [input],
		destinationScript: Buffer.alloc(0),
		secondLevelRevocationKey: context.secondLevelRevocationKey,
		sign: context.sign
	};
	const channel = channelKeys(sweep, commitment);
	if (!channel.revocation.equals(context.firstLevelRevocationKey))
		return fail('original revocation key changed');
	const outputs = selectedAssets(commitment, input);
	const known = new Set(
		options.funding.fundedAssets.map((output) => output.assetId.toString('hex'))
	);
	if (
		!outputs.length ||
		outputs.some(
			(output) =>
				!known.has(output.assetId.toString('hex')) ||
				nativeTx(output.proof.anchorTx).getId() !==
					context.commitmentTransaction.getId() ||
				output.proof.inclusionProof.outputIndex !== context.sourceOutputIndex
		)
	)
		return fail('child custody source assets differ from the commitment');
	const prepared = completeSecondLevel(sweep, input, outputs, channel, options);
	for (const packet of prepared.packets)
		tapchannel.validatePacketWitnesses(packet);
	const capsule: ChildCapsule = {
		version: 1,
		chainParamsHrp: options.chainParamsHrp,
		htlcId: context.htlcId.toString(),
		commitmentTxid: context.commitmentTransaction.getId(),
		sourceOutputIndex: context.sourceOutputIndex,
		revocationKey: context.secondLevelRevocationKey.toString('hex'),
		delayedKey: channel.delayed.toString('hex'),
		csvDelay: channel.csv,
		destination: tapchannelmsg
			.encodeAuxShutdownMsg(options.destination)
			.toString('hex'),
		parentPackets: tapchannelmsg
			.encodeContractResolution({
				firstLevelSweepPackets: prepared.packets,
				stxoLeaves: options.stxo,
				spenderLeaves: options.spender
			})
			.toString('hex'),
		stxo: options.stxo,
		spender: options.spender
	};
	return Buffer.from(JSON.stringify(capsule));
}

/** Compare child proof payloads independently of replaceable Bitcoin witnesses. */
export function normalizeNativeAssetChildPayload(
	data: Buffer,
	childTxid: string
): Buffer {
	const resolution = tapchannelmsg.decodeContractResolution(data);
	for (const packet of [
		...resolution.firstLevelSweepPackets,
		...(resolution.secondLevelSweepPackets ?? [])
	])
		for (const input of packet.inputs)
			if (input.proof && nativeTx(input.proof.anchorTx).getId() === childTxid)
				input.proof.anchorTx = proof.decodeTx(
					proof.encodeTx(input.proof.anchorTx, false)
				);
	return tapchannelmsg.encodeContractResolution(resolution);
}

/** Sign a destination allocation using only the explicitly delegated child authority. */
export function prepareNativeAssetChildRemedy(
	context: native.watchtower.IAuxiliaryChildRemedyContext
): native.channel.IAuxiliarySweepResult {
	if (!context.capsule.length || context.capsule.length > 16 * 1024 * 1024)
		return fail('invalid child capsule size');
	const capsule = JSON.parse(context.capsule.toString()) as ChildCapsule;
	if (
		!capsule ||
		capsule.version !== 1 ||
		typeof capsule.chainParamsHrp !== 'string' ||
		!['tapbc', 'taptb', 'taprt', 'tapsb'].includes(capsule.chainParamsHrp) ||
		typeof capsule.htlcId !== 'string' ||
		!/^(?:0|[1-9][0-9]*)$/.test(capsule.htlcId) ||
		BigInt(capsule.htlcId) > 0xffffffffffffffffn ||
		!Number.isSafeInteger(capsule.sourceOutputIndex) ||
		capsule.sourceOutputIndex < 0 ||
		!Number.isSafeInteger(capsule.csvDelay) ||
		capsule.csvDelay < 0 ||
		capsule.csvDelay > 65535 ||
		typeof capsule.stxo !== 'boolean' ||
		typeof capsule.spender !== 'boolean' ||
		(capsule.spender && !capsule.stxo)
	)
		return fail('invalid child custody capsule');
	const revocation = capsuleBytes(capsule.revocationKey, 33),
		delayed = capsuleBytes(capsule.delayedKey, 33);
	keys.parseCompressedPubKey(revocation);
	keys.parseCompressedPubKey(delayed);
	if (!revocation.equals(context.secondLevelRevocationKey))
		return fail('child custody key differs from its capsule');
	const parentHash = Buffer.from(
		capsuleBytes(capsule.commitmentTxid, 32)
	).reverse();
	const child = context.childTransaction,
		transaction = context.transaction;
	if (
		child.outs.length !== 1 ||
		child.ins.filter(
			(input) =>
				input.hash.equals(parentHash) &&
				input.index === capsule.sourceOutputIndex
		).length !== 1 ||
		transaction.ins.length !== 1 ||
		transaction.ins[0].index !== 0 ||
		!transaction.ins[0].hash.equals(child.getHash()) ||
		transaction.outs.length !== 1 ||
		transaction.outs[0].value !== child.outs[0].value ||
		transaction.version !== 2 ||
		transaction.locktime !== 0 ||
		transaction.ins[0].sequence !== 0xfffffffd
	)
		return fail('child remedy differs from its fixed allocation');
	const resolution = tapchannelmsg.decodeContractResolution(
		capsuleBytes(capsule.parentPackets)
	);
	if (
		!!resolution.stxoLeaves !== capsule.stxo ||
		!!resolution.spenderLeaves !== capsule.spender ||
		resolution.secondLevelSweepPackets?.length
	)
		return fail('child capsule resolution flags differ');
	const originals = resolution.firstLevelSweepPackets;
	if (!originals.length || originals.length > 3)
		return fail('invalid child capsule asset count');
	const outputs = originals.map((packet) => {
		if (
			packet.inputs.length !== 1 ||
			packet.outputs.length !== 1 ||
			!packet.inputs[0].proof ||
			!packet.inputs[0].prevId.outPoint.hash.equals(parentHash) ||
			packet.inputs[0].prevId.outPoint.index !== capsule.sourceOutputIndex ||
			nativeTx(packet.inputs[0].proof.anchorTx).getId() !==
				capsule.commitmentTxid
		)
			return fail('child capsule parent provenance differs');
		tapchannel.validatePacketWitnesses(packet);
		const previous = packet.inputs[0].proof;
		return {
			assetId: asset.assetId(previous.asset),
			amount: previous.asset.amount,
			proof: previous
		};
	});
	if (
		new Set(outputs.map((output) => output.assetId.toString('hex'))).size !==
		outputs.length
	)
		return fail('child capsule repeats an asset tranche');
	const base = native.script.buildTaprootSecondLevelOutput(
		revocation,
		delayed,
		capsule.csvDelay
	);
	const parent = tapchannel.prepareSecondLevelHtlc({
		assets: outputs,
		commitTx: outputs[0].proof.anchorTx,
		htlcIndex: BigInt(capsule.htlcId),
		tree: tapchannel.createScriptTree(revocation, [base.delay]),
		bitcoinValue: BigInt(child.outs[0].value),
		sequence: 1,
		lockTime: child.locktime,
		chainParamsHrp: capsule.chainParamsHrp,
		stxo: capsule.stxo,
		spender: capsule.spender
	});
	for (const packet of parent.packets) {
		const original = originals.find((candidate) =>
			candidate.inputs[0].prevId.id.equals(packet.inputs[0].prevId.id)
		);
		if (!original?.outputs[0].asset)
			return fail('child parent signature is missing');
		tapchannel.setPacketWitnesses(
			packet,
			original.outputs[0].asset.prevWitnesses.map(
				(witness) => witness.txWitness
			)
		);
	}
	const proofs = tapchannel.finalizeSecondLevelHtlc(
		parent,
		coreTx(child),
		blockPlaceholder()
	);
	const destination = tapchannelmsg.decodeAuxShutdownMsg(
		capsuleBytes(capsule.destination)
	);
	const prepared = tapchannel.prepareAssetSweep({
		proofs,
		chainParamsHrp: capsule.chainParamsHrp,
		internalKey: destination.assetInternalKey,
		genScriptKey: (id) => ({
			pubKey:
				destination.scriptKeys.get(id.toString('hex')) ??
				fail('child destination key is missing')
		}),
		outputIndex: 0,
		bitcoinValue: BigInt(transaction.outs[0].value),
		lockTime: 0n,
		relativeLockTime: 0n,
		stxo: capsule.stxo,
		spender: capsule.spender
	});
	const tree = parent.assetTree;
	for (const packet of prepared.packets) {
		const witnesses = packet.inputs.map((_input, index) => [
			signInput(
				context,
				{
					kind: 'second_level_revocation',
					commitmentOutputIndex: capsule.sourceOutputIndex,
					transactionInputIndex: 0,
					publicKey: revocation,
					htlcId: BigInt(capsule.htlcId)
				},
				packet,
				index,
				tree,
				true
			)
		]);
		tapchannel.setPacketWitnesses(packet, witnesses);
	}
	const committed = tapchannel.commitAssetSweep(prepared);
	return {
		outputScripts: new Map([[0, committed.pkScript]]),
		customData: tapchannelmsg.encodeContractResolution({
			firstLevelSweepPackets: parent.packets,
			secondLevelSweepPackets: committed.packets,
			stxoLeaves: capsule.stxo,
			spenderLeaves: capsule.spender
		})
	};
}

export const nativeAssetInputKey = (input: asset.PrevId): string =>
	`${input.outPoint.hash.toString('hex')}:${
		input.outPoint.index
	}:${input.id.toString('hex')}:${input.scriptKey.toString('hex')}`;

export interface FinalizedNativeAssetOutput {
	assetId: Buffer;
	scriptKey: Buffer;
	proof: proof.Proof;
	file: proof.File;
}
export interface FinalizeNativeAssetSweepRequest {
	auxiliaryData: Buffer;
	transaction: bitcoin.Transaction;
	block: proof.AnchorBlock;
	/** Complete confirmed histories, keyed by nativeAssetInputKey. */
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
export const finalizeNativeAssetSweep = async (
	request: FinalizeNativeAssetSweepRequest
): Promise<FinalizedNativeAssetOutput[]> => {
	const resolution = tapchannelmsg.decodeContractResolution(
		request.auxiliaryData
	);
	const files = new Map(request.inputFiles);
	const finalize = async (
		packets: tappsbt.VPacket[],
		transaction: bitcoin.Transaction,
		block: proof.AnchorBlock,
		noAssetAllocations: readonly tapsend.Allocation[]
	): Promise<FinalizedNativeAssetOutput[]> => {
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
		const results: FinalizedNativeAssetOutput[] = [];
		for (const packet of packets) {
			const histories = packet.inputs.map(
				(input) =>
					files.get(nativeAssetInputKey(input.prevId)) ??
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
					nativeAssetInputKey({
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
