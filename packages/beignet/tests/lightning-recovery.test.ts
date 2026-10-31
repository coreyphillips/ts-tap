import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BeignetLightningStore } from '../src/lightning-store';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	commitment,
	keys,
	proof,
	tapchannel,
	tapchannelmsg,
	tapsend,
	tappsbt,
	lightning,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import { NativeAssetRecoveryService } from '../src/lightning-recovery-service';
import {
	encodeNativeAssetFunding,
	NativeAssetChannelProvider
} from '../src/lightning-channel';
import {
	prepareNativeAssetSweep,
	finalizeNativeAssetSweep,
	nativeAssetInputKey
} from '../src/lightning-recovery';

const priv = (n: number) => Buffer.alloc(32, n);
const pub = (n: number) =>
	Buffer.from(keys.ecc.pointFromScalar(priv(n), true)!);
const points = (n: number) => ({
	fundingPubkey: pub(n),
	revocationBasepoint: pub(n + 1),
	paymentBasepoint: pub(n + 2),
	delayedPaymentBasepoint: pub(n + 3),
	htlcBasepoint: pub(n + 4),
	firstPerCommitmentPoint: pub(n + 5)
});
const toNative = (tx: proof.MsgTx) =>
	bitcoin.Transaction.fromBuffer(proof.encodeTx(tx));
const toCore = (tx: bitcoin.Transaction) => proof.decodeTx(tx.toBuffer());
const blockHeights = new Map<string, number>();
const block = (tx: proof.MsgTx, height: number): proof.AnchorBlock => {
	blockHeights.set(proof.txid(tx).toString('hex'), height);
	return {
		height,
		header: {
			version: 0x20000000,
			prevBlock: Buffer.alloc(32, height),
			merkleRoot: proof.txid(tx),
			timestamp: 1700000000 + height,
			bits: 0x207fffff,
			nonce: 0
		},
		txMerkleProof: { nodes: [], bits: [] }
	};
};
function funding() {
	const point = { hash: Buffer.alloc(32, 19), index: 0 };
	const a: asset.Asset = {
		version: 1,
		genesis: {
			firstPrevOut: point,
			tag: 'native-recovery',
			metaHash: Buffer.alloc(32),
			outputIndex: 0,
			type: asset.AssetType.Normal
		},
		amount: 1000n,
		lockTime: 0n,
		relativeLockTime: 0n,
		prevWitnesses: [
			{
				prevId: {
					outPoint: { hash: Buffer.alloc(32), index: 0 },
					id: Buffer.alloc(32),
					scriptKey: Buffer.alloc(33)
				},
				txWitness: []
			}
		],
		scriptVersion: 0,
		scriptKey: tapchannel.channelFundingScriptKey(),
		unknownOddTypes: []
	};
	const c = commitment.TapCommitment.fromAssets(
		commitment.TapCommitmentVersion.V2,
		[a]
	);
	const output = { outputIndex: 0, internalKey: pub(20), commitment: c };
	const tx: proof.MsgTx = {
		version: 2,
		txIn: [
			{
				prevOut: point,
				sequence: 0xffffffff,
				signatureScript: Buffer.alloc(0),
				witness: []
			}
		],
		txOut: [
			{
				value: 100000n,
				pkScript: Buffer.concat([
					Buffer.from([0x51, 32]),
					proof.anchorOutputKey(output).subarray(1)
				])
			}
		],
		lockTime: 0
	};
	const [p] = proof.createMintingProofs({
		anchorTx: tx,
		block: block(tx, 101),
		outputs: [output],
		outputIndex: 0
	});
	return p;
}
function fixture(side: 'local' | 'remote', htlc: boolean) {
	const fund = funding();
	const state = native.channel.createOpenerState({
		temporaryChannelId: Buffer.alloc(32, 1),
		fundingSatoshis: 100000n,
		pushMsat: 0n,
		localConfig: { ...native.channel.DEFAULT_CHANNEL_CONFIG },
		localBasepoints: points(1),
		localPerCommitmentSeed: priv(30)
	});
	state.remoteBasepoints = points(10);
	state.remoteConfig.toSelfDelay = 10;
	state.localConfig.toSelfDelay = 12;
	const flags = native.features.FeatureFlags.empty();
	flags.setCompulsory(native.features.Feature.OPTION_TAPROOT_OVERLAY);
	state.channelType = flags.toBuffer();
	const remoteSecret = priv(31);
	state.shaChainStore.addSecret(native.keys.MAX_INDEX, remoteSecret);
	const secret =
		side === 'local'
			? native.keys.generateFromSeed(
					state.localPerCommitmentSeed,
					native.keys.MAX_INDEX
			  )
			: remoteSecret;
	const point = native.keys.perCommitmentPointFromSecret(secret);
	const holder =
		side === 'local' ? state.localBasepoints : state.remoteBasepoints;
	const peer =
		side === 'local' ? state.remoteBasepoints : state.localBasepoints;
	const revocation = native.keys.deriveRevocationPubkey(
		peer.revocationBasepoint,
		point
	);
	const delayed = native.keys.derivePublicKey(
		holder.delayedPaymentBasepoint,
		point
	);
	const holderHtlc = native.keys.derivePublicKey(holder.htlcBasepoint, point);
	const peerHtlc = native.keys.derivePublicKey(peer.htlcBasepoint, point);
	const paymentHash = Buffer.alloc(32, 17);
	const expiry = 500;
	const csv = side === 'local' ? 10 : 12;
	const btc = htlc
		? side === 'local'
			? native.script.buildTaprootOfferedHtlcOutput(
					revocation,
					holderHtlc,
					peerHtlc,
					paymentHash
			  )
			: native.script.buildTaprootReceivedHtlcOutput(
					revocation,
					holderHtlc,
					peerHtlc,
					paymentHash,
					expiry
			  )
		: native.script.buildTaprootToLocalOutput(revocation, delayed, csv);
	const leaves =
		'success' in btc ? [btc.success, btc.timeout] : [btc.delay, btc.revoke];
	const base = tapchannel.createScriptTree(
		htlc ? revocation : keys.TAPROOT_NUMS_KEY,
		leaves
	);
	const assetTree = htlc ? tapchannel.tweakHtlcTree(base, 7n) : base;
	const allocation: tapsend.Allocation = {
		type: htlc
			? tapsend.AllocationType.HtlcOutgoing
			: tapsend.AllocationType.ToLocal,
		amount: 1000n,
		outputIndex: 0,
		assetVersion: 1,
		internalKey: base.internalKey,
		nonAssetLeaves: leaves,
		genScriptKey: () => ({
			pubKey: Buffer.concat([
				Buffer.from([2]),
				assetTree.taprootKey.subarray(1)
			])
		}),
		btcAmount: 50000n,
		...(htlc ? { htlcIndex: 7n } : {})
	};
	const built = tapchannel.buildCommitment({
		fundingProofs: [fund],
		fundingOutpoint: proof.proofOutPoint(fund),
		allocations: [allocation],
		chainParamsHrp: 'taprt',
		stxo: true,
		spender: true
	});
	const confirmed = tapchannel.finalizeCommitmentProofs(
		built,
		built.template.tx,
		block(built.template.tx, 120)
	);
	const view = {
		customData: tapchannelmsg.encodeCommitment(confirmed),
		outputLeaves: new Map([[0, built.outputCommitments.get(0)!.tapLeaf()]]),
		secondLevelLeaves: new Map<string, native.script.ITaprootAuxLeaf>(),
		htlcOutputIndexes: new Map([
			[`${native.channel.HtlcDirection.OFFERED}:7`, 0]
		])
	};
	state.auxiliaryState = {
		channelData: Buffer.alloc(1),
		localBalance: 1000n,
		remoteBalance: 0n,
		localCommitments: new Map(side === 'local' ? [[0n, view]] : []),
		remoteCommitments: new Map(side === 'remote' ? [[0n, view]] : [])
	};
	const destination: tapchannelmsg.AuxShutdownMsg = {
		btcInternalKey: pub(22),
		assetInternalKey: pub(23),
		scriptKeys: new Map([[asset.assetId(fund.asset).toString('hex'), pub(24)]])
	};
	const options = {
		chainParamsHrp: 'taprt',
		destination,
		funding: {
			fundedAssets: [
				{ assetId: asset.assetId(fund.asset), amount: 1000n, proof: fund }
			],
			decimalDisplay: 0
		},
		stxo: true,
		spender: true
	};
	const delayedPriv = native.keys.derivePrivateKey(
		priv(side === 'local' ? 4 : 13),
		point,
		holder.delayedPaymentBasepoint
	);
	const revocationPriv = native.keys.deriveRevocationPrivkey(
		priv(side === 'local' ? 11 : 2),
		secret,
		peer.revocationBasepoint,
		point
	);
	const sign =
		(secretKey: Buffer) =>
		(request: native.channel.IAuxiliarySweepSigningRequest) => {
			expect(request.publicKey).to.deep.equal(
				Buffer.from(keys.ecc.pointFromScalar(secretKey, true)!)
			);
			let d = secretKey;
			if (request.singleTweak)
				d = Buffer.from(keys.ecc.privateAdd(d, request.singleTweak)!);
			if (request.taprootMerkleRoot)
				d = native.script.tweakTaprootKeyPathPrivkey(
					d,
					request.taprootMerkleRoot
				);
			return Buffer.from(
				keys.ecc.signSchnorr(request.sigHash, d, Buffer.alloc(32))
			);
		};
	return {
		state,
		fund,
		built,
		confirmed,
		view,
		options,
		side,
		revocation,
		delayed,
		csv,
		delayedPriv,
		revocationPriv,
		sign,
		base,
		paymentHash,
		expiry,
		holderHtlc,
		peerHtlc,
		point
	};
}
const destinationScript = () =>
	Buffer.concat([Buffer.from([0x51, 32]), pub(22).subarray(1)]);
function sweepTx(parent: proof.MsgTx, sequence: number) {
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(proof.txid(parent), 0, sequence);
	tx.addOutput(destinationScript(), 49000);
	return tx;
}
function context(
	f: ReturnType<typeof fixture>,
	transaction: bitcoin.Transaction,
	input: native.channel.IAuxiliarySweepInput,
	secret: Buffer
): native.channel.IAuxiliarySweepContext {
	return {
		state: f.state,
		side: f.side,
		commitmentNumber: 0n,
		transaction,
		inputs: [input],
		destinationScript: destinationScript(),
		sign: f.sign(secret)
	};
}
const verifyContext: proof.VerifierContext = {
	headerVerifier: async () => undefined,
	groupVerifier: async () => undefined,
	chainLookup: {
		currentHeight: async () => 1000,
		txBlockHeight: async (txid) => {
			const height = blockHeights.get(txid.toString('hex'));
			if (height === undefined) throw new Error('unknown test transaction');
			return height;
		},
		meanBlockTimestamp: async () => 1700000000
	},
	activationHeight: 1
};

function restoreSweep(
	packet: tappsbt.VPacket,
	previous: proof.Proof,
	tx: bitcoin.Transaction,
	options: ReturnType<typeof fixture>['options']
) {
	const prepared = tapchannel.prepareAssetSweep({
		proofs: [previous],
		chainParamsHrp: 'taprt',
		internalKey: options.destination.assetInternalKey,
		genScriptKey: (id) => ({
			pubKey: options.destination.scriptKeys.get(id.toString('hex'))!
		}),
		outputIndex: 0,
		bitcoinValue: BigInt(tx.outs[0].value),
		lockTime: BigInt(tx.locktime),
		relativeLockTime: packet.outputs[0].relativeLockTime,
		stxo: true,
		spender: true
	});
	tapchannel.setPacketWitnesses(
		prepared.packets[0],
		packet.outputs[0].asset!.prevWitnesses.map((w) => w.txWitness)
	);
	const committed = tapchannel.commitAssetSweep(prepared);
	expect(committed.pkScript).to.deep.equal(tx.outs[0].script);
	return tapchannel.finalizeAssetSweep(
		committed,
		toCore(tx),
		block(toCore(tx), 700)
	)[0];
}

describe('native Beignet asset recovery bridge', () => {
	it('creates a VM-valid delayed balance sweep and verifies its complete proof history', async () => {
		const f = fixture('local', false);
		const tree = native.script.buildTaprootToLocalOutput(
			f.revocation,
			f.delayed,
			f.csv,
			undefined,
			f.view.outputLeaves.get(0)
		);
		const tx = sweepTx(f.built.template.tx, f.csv);
		const result = prepareNativeAssetSweep(
			context(
				f,
				tx,
				{
					transactionInputIndex: 0,
					commitmentOutputIndex: 0,
					kind: 'to_local_delayed',
					publicKey: f.delayed,
					leafScript: tree.delay.script,
					controlBlock: tree.delay.controlBlock,
					leafVersion: 0xc0
				},
				f.delayedPriv
			),
			f.options
		);
		tx.outs[0].script = result.outputScripts.get(0)!;
		const resolution = tapchannelmsg.decodeContractResolution(
			result.customData
		);
		const suffix = restoreSweep(
			resolution.firstLevelSweepPackets[0],
			f.confirmed.localAssets[0].proof,
			tx,
			f.options
		);
		await proof.verifyFile(
			proof.newFile(0, [f.fund, f.confirmed.localAssets[0].proof, suffix]),
			verifyContext
		);
	});

	it('completes a peer-signed timeout, then restores and sweeps its second-level assets', async () => {
		const f = fixture('local', true);
		const base = native.script.buildTaprootSecondLevelOutput(
			f.revocation,
			f.delayed,
			f.csv
		);
		const parent = tapchannel.prepareSecondLevelHtlc({
			assets: f.confirmed.outgoingHtlcAssets.get(7n)!,
			commitTx: f.built.template.tx,
			htlcIndex: 7n,
			tree: tapchannel.createScriptTree(f.revocation, [base.delay]),
			bitcoinValue: 50000n,
			sequence: 1,
			lockTime: f.expiry,
			chainParamsHrp: 'taprt',
			stxo: true,
			spender: true
		});
		const source = toNative(
			tapchannel.fakeCommitTx(
				proof.proofOutPoint(f.confirmed.outgoingHtlcAssets.get(7n)![0].proof),
				[parent.allocation]
			)
		);
		source.ins[0].sequence = 1;
		source.locktime = f.expiry;
		const htlc = native.script.buildTaprootOfferedHtlcOutput(
			f.revocation,
			f.holderHtlc,
			f.peerHtlc,
			f.paymentHash,
			undefined,
			f.view.outputLeaves.get(0)
		);
		const peerSecret = native.keys.derivePrivateKey(
			priv(14),
			f.point,
			f.state.remoteBasepoints!.htlcBasepoint
		);
		const localSecret = native.keys.derivePrivateKey(
			priv(5),
			f.point,
			f.state.localBasepoints.htlcBasepoint
		);
		const request = tapchannel.virtualSigningRequest(
			parent.packets[0],
			0,
			f.peerHtlc,
			0,
			htlc.timeout.script
		);
		const peerSig = tapchannel.assetSignature(
			request,
			Buffer.from(
				keys.ecc.signSchnorr(request.sigHash, peerSecret, Buffer.alloc(32))
			)
		);
		f.state.auxiliaryState!.localCommitments.get(0n)!.peerSignatures = new Map([
			[65537n, tapchannelmsg.encodeHtlcPartialSigs([[peerSig]])]
		]);
		const first = prepareNativeAssetSweep(
			context(
				f,
				source,
				{
					transactionInputIndex: 0,
					commitmentOutputIndex: 0,
					kind: 'htlc_second_level_timeout',
					publicKey: f.holderHtlc,
					htlcId: 7n,
					direction: native.channel.HtlcDirection.OFFERED,
					leafScript: htlc.timeout.script,
					leafVersion: 0xc0,
					controlBlock: htlc.timeout.controlBlock
				},
				localSecret
			),
			f.options
		);
		const firstPacket = tapchannelmsg.decodeContractResolution(first.customData)
			.firstLevelSweepPackets[0];
		tapchannel.setPacketWitnesses(
			parent.packets[0],
			firstPacket.outputs[0].asset!.prevWitnesses.map((w) => w.txWitness)
		);
		const [parentProof] = tapchannel.finalizeSecondLevelHtlc(
			parent,
			toCore(source),
			block(toCore(source), 600)
		);
		const fullSecondTree = native.script.buildTaprootSecondLevelOutput(
			f.revocation,
			f.delayed,
			f.csv,
			undefined,
			parent.outputCommitments.get(0)!.tapLeaf()
		);
		const child = sweepTx(toCore(source), f.csv);
		const second = prepareNativeAssetSweep(
			context(
				f,
				child,
				{
					transactionInputIndex: 0,
					commitmentOutputIndex: 0,
					kind: 'second_level_delayed',
					publicKey: f.delayed,
					htlcId: 7n,
					direction: native.channel.HtlcDirection.OFFERED,
					sourceTransaction: source,
					previousAuxiliaryData: first.customData,
					leafScript: fullSecondTree.delay.script,
					controlBlock: fullSecondTree.delay.controlBlock,
					leafVersion: 0xc0
				},
				f.delayedPriv
			),
			f.options
		);
		child.outs[0].script = second.outputScripts.get(0)!;
		const resolution = tapchannelmsg.decodeContractResolution(
			second.customData
		);
		const suffix = restoreSweep(
			resolution.secondLevelSweepPackets![0],
			parentProof,
			child,
			f.options
		);
		await proof.verifyFile(
			proof.newFile(0, [
				f.fund,
				f.confirmed.outgoingHtlcAssets.get(7n)![0].proof,
				parentProof,
				suffix
			]),
			verifyContext
		);
	});
	it('signs indexed HTLC revocation key-path sweeps with VM-verified tweaks', () => {
		const f = fixture('remote', true);
		const tx = sweepTx(f.built.template.tx, 0xfffffffd);
		const result = prepareNativeAssetSweep(
			context(
				f,
				tx,
				{
					transactionInputIndex: 0,
					commitmentOutputIndex: 0,
					kind: 'htlc_revocation',
					publicKey: f.revocation,
					htlcId: 7n,
					direction: native.channel.HtlcDirection.OFFERED,
					paymentHash: f.paymentHash,
					cltvExpiry: f.expiry
				},
				f.revocationPriv
			),
			f.options
		);
		const resolution = tapchannelmsg.decodeContractResolution(
			result.customData
		);
		tapchannel.validatePacketWitnesses(resolution.firstLevelSweepPackets[0]);
		expect(
			resolution.firstLevelSweepPackets[0].outputs[0].asset!.prevWitnesses[0]
				.txWitness
		).to.have.length(1);
	});
	it('recovers revoked second-level assets using an alternate revocation witness with the identical asset leaf', async () => {
		const f = fixture('remote', true);
		const base = native.script.buildTaprootSecondLevelOutput(
			f.revocation,
			f.delayed,
			f.csv
		);
		const parent = tapchannel.prepareSecondLevelHtlc({
			assets: f.confirmed.outgoingHtlcAssets.get(7n)!,
			commitTx: f.built.template.tx,
			htlcIndex: 7n,
			tree: tapchannel.createScriptTree(f.revocation, [base.delay]),
			bitcoinValue: 50000n,
			sequence: 1,
			lockTime: 0,
			chainParamsHrp: 'taprt',
			stxo: true,
			spender: true
		});
		const source = toNative(
			tapchannel.fakeCommitTx(
				proof.proofOutPoint(f.confirmed.outgoingHtlcAssets.get(7n)![0].proof),
				[parent.allocation]
			)
		);
		source.ins[0].sequence = 1;
		const htlc = native.script.buildTaprootReceivedHtlcOutput(
			f.revocation,
			f.holderHtlc,
			f.peerHtlc,
			f.paymentHash,
			f.expiry,
			undefined,
			f.view.outputLeaves.get(0)
		);
		source.ins[0].witness = [
			Buffer.alloc(64),
			Buffer.alloc(64),
			Buffer.alloc(32),
			htlc.success.script,
			htlc.success.controlBlock
		];
		const tx = sweepTx(toCore(source), 0xfffffffd);
		const result = prepareNativeAssetSweep(
			context(
				f,
				tx,
				{
					transactionInputIndex: 0,
					commitmentOutputIndex: 0,
					kind: 'second_level_revocation',
					publicKey: f.revocation,
					htlcId: 7n,
					direction: native.channel.HtlcDirection.OFFERED,
					sourceTransaction: source
				},
				f.revocationPriv
			),
			f.options
		);
		tx.outs[0].script = result.outputScripts.get(0)!;
		const resolution = tapchannelmsg.decodeContractResolution(
			result.customData
		);
		const finalized = await finalizeNativeAssetSweep({
			auxiliaryData: result.customData,
			transaction: tx,
			block: block(toCore(tx), 700),
			inputFiles: new Map([
				[
					nativeAssetInputKey(
						resolution.firstLevelSweepPackets[0].inputs[0].prevId
					),
					proof.newFile(0, [
						f.fund,
						f.confirmed.outgoingHtlcAssets.get(7n)![0].proof
					])
				]
			]),
			verifier: verifyContext,
			secondLevelParent: {
				transaction: source,
				block: block(toCore(source), 130)
			}
		});
		expect(finalized[0].proof.asset.amount).to.equal(1000n);
		const parentPacket = resolution.firstLevelSweepPackets[0];
		tapchannel.validatePacketWitnesses(parentPacket);
		tapchannel.setPacketWitnesses(
			parent.packets[0],
			parentPacket.outputs[0].asset!.prevWitnesses.map((w) => w.txWitness)
		);
		const [parentProof] = tapchannel.finalizeSecondLevelHtlc(
			parent,
			toCore(source),
			block(toCore(source), 130)
		);
		const suffix = restoreSweep(
			resolution.secondLevelSweepPackets![0],
			parentProof,
			tx,
			f.options
		);
		await proof.verifyFile(
			proof.newFile(0, [
				f.fund,
				f.confirmed.outgoingHtlcAssets.get(7n)![0].proof,
				parentProof,
				suffix
			]),
			verifyContext
		);
	});
});

function fixedTimeoutFixture() {
	const f = fixture('local', true);
	const flags = native.features.FeatureFlags.fromBuffer(f.state.channelType!);
	flags.setCompulsory(450);
	f.state.channelType = flags.toBuffer();
	const base = native.script.buildTaprootSecondLevelOutput(
		f.revocation,
		f.delayed,
		f.csv
	);
	const parent = tapchannel.prepareSecondLevelHtlc({
		assets: f.confirmed.outgoingHtlcAssets.get(7n)!,
		commitTx: f.built.template.tx,
		htlcIndex: 7n,
		tree: tapchannel.createScriptTree(f.revocation, [base.delay]),
		bitcoinValue: 50000n,
		sequence: 1,
		lockTime: f.expiry,
		chainParamsHrp: 'taprt',
		stxo: true,
		spender: true
	});
	const source = toNative(
		tapchannel.fakeCommitTx(
			proof.proofOutPoint(f.confirmed.outgoingHtlcAssets.get(7n)![0].proof),
			[parent.allocation]
		)
	);
	source.ins[0].sequence = 1;
	source.locktime = f.expiry;
	const htlc = native.script.buildTaprootOfferedHtlcOutput(
		f.revocation,
		f.holderHtlc,
		f.peerHtlc,
		f.paymentHash,
		undefined,
		f.view.outputLeaves.get(0)
	);
	const peerSecret = native.keys.derivePrivateKey(
		priv(14),
		f.point,
		f.state.remoteBasepoints!.htlcBasepoint
	);
	const localSecret = native.keys.derivePrivateKey(
		priv(5),
		f.point,
		f.state.localBasepoints.htlcBasepoint
	);
	const request = tapchannel.virtualSigningRequest(
		parent.packets[0],
		0,
		f.peerHtlc,
		0,
		htlc.timeout.script
	);
	const peerSig = tapchannel.assetSignature(
		request,
		Buffer.from(
			keys.ecc.signSchnorr(request.sigHash, peerSecret, Buffer.alloc(32))
		)
	);
	f.state.auxiliaryState!.localCommitments.get(0n)!.peerSignatures = new Map([
		[65537n, tapchannelmsg.encodeHtlcPartialSigs([[peerSig]])]
	]);
	const first = prepareNativeAssetSweep(
		context(
			f,
			source,
			{
				transactionInputIndex: 0,
				commitmentOutputIndex: 0,
				kind: 'htlc_second_level_timeout',
				publicKey: f.holderHtlc,
				htlcId: 7n,
				direction: native.channel.HtlcDirection.OFFERED,
				leafScript: htlc.timeout.script,
				leafVersion: 0xc0,
				controlBlock: htlc.timeout.controlBlock
			},
			localSecret
		),
		f.options
	);
	const digest = source.hashForWitnessV1(
		0,
		[toNative(f.built.template.tx).outs[0].script],
		[50000],
		0x81,
		native.script.tapleafHash(htlc.timeout.script)
	);
	source.setWitness(
		0,
		[peerSecret, localSecret]
			.map((secret) =>
				Buffer.concat([
					Buffer.from(keys.ecc.signSchnorr(digest, secret)),
					Buffer.from([0x81])
				])
			)
			.concat([htlc.timeout.script, htlc.timeout.controlBlock])
	);
	f.state.channelId = Buffer.alloc(32, 74);
	f.state.auxiliaryState!.channelData = encodeNativeAssetFunding({
		channel: f.options.funding,
		destination: f.options.destination,
		stxo: true,
		spender: true
	});
	f.state.auxiliaryProvider = new NativeAssetChannelProvider('taprt');
	return { f, source, first, parent };
}

describe('durable native asset recovery coordinator', () => {
	it('binds every supported virtual sighash to the actual second-level Bitcoin anchor', () => {
		const { f, source, first, parent } = fixedTimeoutFixture();
		const signedParent = tapchannelmsg.decodeContractResolution(
			first.customData
		).firstLevelSweepPackets[0];
		tapchannel.setPacketWitnesses(
			parent.packets[0],
			signedParent.outputs[0].asset!.prevWitnesses.map(
				(witness) => witness.txWitness
			)
		);
		const replacement = source.clone();
		replacement.addInput(Buffer.alloc(32, 91), 3, 0xfffffffd);
		expect(replacement.getId()).not.to.equal(source.getId());
		expect(replacement.outs).to.deep.equal(source.outs);
		const packets = [source, replacement].map((transaction) => {
			const anchored = tapchannel.finalizeSecondLevelHtlc(
				parent,
				toCore(transaction),
				block(toCore(transaction), 600)
			);
			return tapchannel.prepareAssetSweep({
				proofs: anchored,
				chainParamsHrp: 'taprt',
				internalKey: f.options.destination.assetInternalKey,
				genScriptKey: (id) => ({
					pubKey: f.options.destination.scriptKeys.get(id.toString('hex'))!
				}),
				outputIndex: 0,
				bitcoinValue: 49000n,
				lockTime: 0n,
				relativeLockTime: BigInt(f.csv),
				stxo: true,
				spender: true
			}).packets[0];
		});
		const delay = native.script.buildTaprootSecondLevelOutput(
			f.revocation,
			f.delayed,
			f.csv
		).delay.script;
		for (const mode of [0, 1, 2, 3, 0x81, 0x82, 0x83]) {
			const original = tapchannel.virtualSigningRequest(
				packets[0],
				0,
				f.delayed,
				mode,
				delay
			);
			const changed = tapchannel.virtualSigningRequest(
				packets[1],
				0,
				f.delayed,
				mode,
				delay
			);
			const signature = Buffer.from(
				keys.ecc.signSchnorr(original.sigHash, f.delayedPriv, Buffer.alloc(32))
			);
			expect(() =>
				tapchannel.verifyVirtualSignature(original, signature)
			).not.to.throw();
			expect(
				changed.sigHash.equals(original.sigHash),
				`mode ${mode.toString(16)} must bind the child outpoint`
			).to.equal(false);
			expect(() =>
				tapchannel.verifyVirtualSignature(changed, signature)
			).to.throw();
		}
	});

	for (const reordered of [false, true])
		it(`restores exact fixed-output HTLC fee replacements${
			reordered ? ' with reordered inputs' : ''
		} and verifies their complete recovery proofs`, async () => {
			const { f, source, first, parent } = fixedTimeoutFixture();
			const commit = toNative(f.built.template.tx),
				channelId = f.state.channelId!;
			const feeSecret = priv(45),
				feePublic = pub(45),
				feeScript = bitcoin.payments.p2wpkh({ pubkey: feePublic }).output!;
			const fund = (label: number, reorder: boolean): bitcoin.Transaction => {
				const previous = new bitcoin.Transaction();
				previous.addInput(Buffer.alloc(32, label), 0);
				previous.addOutput(feeScript, 2000);
				const tx = source.clone();
				tx.addInput(previous.getHash(), 0, 0xfffffffd);
				if (reorder) tx.ins.reverse();
				const index = reorder ? 0 : 1;
				const digest = tx.hashForWitnessV0(
					index,
					bitcoin.payments.p2pkh({ pubkey: feePublic }).output!,
					2000,
					bitcoin.Transaction.SIGHASH_ALL
				);
				tx.setWitness(index, [
					bitcoin.script.signature.encode(
						Buffer.from(keys.ecc.sign(digest, feeSecret)),
						bitcoin.Transaction.SIGHASH_ALL
					),
					feePublic
				]);
				return tx;
			};
			const original = fund(46, false),
				replacement = fund(47, reordered);
			const tracked: native.chain.ITrackedOutput = {
				txid: commit.getId(),
				outputIndex: 0,
				amount: 50000n,
				outputType: native.chain.OutputType.OFFERED_HTLC,
				status: native.chain.OutputStatus.SPEND_BROADCAST,
				confirmationHeight: 120,
				cltvExpiry: f.expiry,
				htlcId: 7n,
				paymentHash: f.paymentHash,
				witnessScript: commit.outs[0].script,
				sweepTxHex: original.toHex(),
				auxiliaryData: first.customData,
				auxiliaryHtlcFeeFunded: true,
				auxiliarySweepAttempts: {
					[original.getId()]: {
						transaction: original.toHex(),
						auxiliaryData: first.customData,
						auxiliaryHtlcFeeFunded: true
					}
				}
			};
			const snapshot: native.chain.IChainMonitorState = {
				monitorState: native.chain.MonitorState.RESOLVING,
				currentBlockHeight: 599,
				commitmentBroadcast: {
					commitmentType: native.chain.CommitmentType.OUR_COMMITMENT,
					commitmentNumber: 0n,
					txid: commit.getId(),
					blockHeight: 120,
					trackedOutputs: [tracked]
				},
				trackedOutputs: [tracked]
			};
			const restore = (saved: native.chain.IChainMonitorState) =>
				native.chain.ChainMonitor.restore(
					saved,
					f.state,
					destinationScript(),
					1,
					priv(2),
					priv(3),
					bitcoin.networks.regtest,
					priv(4),
					priv(5)
				);
			const directory = fs.mkdtempSync(
				path.join(os.tmpdir(), 'asset-replacement-recovery-')
			);
			const filename = path.join(directory, 'native.sqlite');
			let sqlite = new native.storage.SqliteStorage(filename);
			sqlite.open();
			try {
				sqlite.saveChainMonitor('initial', snapshot);
				const monitor = restore(sqlite.loadChainMonitor('initial')!);
				monitor.handleOutputSpent(commit.getId(), 0, replacement, 600);
				const observed = monitor.getFullState();
				const adopted = observed.trackedOutputs.find(
					(output) => output.txid === commit.getId()
				)!.auxiliarySweepAttempts?.[replacement.getId()];
				expect(
					adopted,
					'native monitor must authenticate and archive the exact candidate'
				).not.to.equal(undefined);
				expect(adopted!.transaction).to.equal(replacement.toHex());
				expect(adopted!.auxiliaryData!.equals(first.customData)).to.equal(true);
				expect(adopted!.auxiliaryHtlcFeeFunded).to.equal(true);
				sqlite.saveChainMonitor(channelId.toString('hex'), observed);
				sqlite.close();
				sqlite = new native.storage.SqliteStorage(filename);
				sqlite.open();
				const restored = restore(
					sqlite.loadChainMonitor(channelId.toString('hex'))!
				);
				expect(
					restored
						.getTrackedOutputs()
						.find((output) => output.txid === commit.getId())!
						.auxiliarySweepAttempts![replacement.getId()].transaction
				).to.equal(replacement.toHex());
				let current = restored.getFullState(),
					lookups = 0;
				const durable = new BeignetLightningStore(sqlite);
				const service = new NativeAssetRecoveryService({
					store: durable,
					stores: tapfreighter.memoryFreighterStores(),
					verifier: verifyContext,
					node: {
						getRawChannel: () => ({ getFullState: () => f.state }),
						getChannelMonitorState: () => current
					},
					chain: {
						getTransaction: async () => {
							lookups++;
							return toCore(replacement);
						}
					}
				} as unknown as ConstructorParameters<
					typeof NativeAssetRecoveryService
				>[0]);
				await service.registerFunding(channelId, [
					proof.encodeFile(proof.newFile(0, [f.fund]))
				]);
				const observer = service as unknown as {
					observe(
						id: Buffer,
						state: native.channel.IChannelState
					): Promise<boolean>;
				};
				await observer.observe(channelId, f.state);
				expect(lookups).to.equal(0);
				const job = durable.transaction((db) =>
					JSON.parse(
						db.get(
							`native-recovery/v1/job/${channelId.toString(
								'hex'
							)}/${replacement.getId()}`
						)!
					)
				);
				expect(job.transaction).to.equal(replacement.toHex());
				expect(job.customData).to.equal(first.customData.toString('hex'));
				const prior = f.confirmed.outgoingHtlcAssets.get(7n)![0].proof;
				const history = proof.newFile(0, [f.fund, prior]);
				const inputFiles = new Map([
					[
						nativeAssetInputKey({
							outPoint: proof.proofOutPoint(prior),
							id: asset.assetId(prior.asset),
							scriptKey: prior.asset.scriptKey
						}),
						history
					]
				]);
				const recovered = await finalizeNativeAssetSweep({
					auxiliaryData: Buffer.from(job.customData, 'hex'),
					transaction: bitcoin.Transaction.fromHex(job.transaction),
					block: block(toCore(replacement), 600),
					inputFiles,
					verifier: verifyContext
				});
				expect(recovered).to.have.length(1);
				await proof.verifyFile(recovered[0].file, verifyContext);
				expect(proof.fileLastProof(recovered[0].file).asset.amount).to.equal(
					1000n
				);
				const parentProof = proof.fileLastProof(recovered[0].file);
				const tree = native.script.buildTaprootSecondLevelOutput(
					f.revocation,
					f.delayed,
					f.csv,
					undefined,
					parent.outputCommitments.get(0)!.tapLeaf()
				);
				const child = sweepTx(toCore(replacement), f.csv);
				const final = prepareNativeAssetSweep(
					context(
						f,
						child,
						{
							transactionInputIndex: 0,
							commitmentOutputIndex: 0,
							kind: 'second_level_delayed',
							publicKey: f.delayed,
							htlcId: 7n,
							direction: native.channel.HtlcDirection.OFFERED,
							sourceTransaction: replacement,
							previousAuxiliaryData: first.customData,
							leafScript: tree.delay.script,
							controlBlock: tree.delay.controlBlock,
							leafVersion: 0xc0
						},
						f.delayedPriv
					),
					f.options
				);
				child.outs[0].script = final.outputScripts.get(0)!;
				const finalFiles = new Map([
					[
						nativeAssetInputKey({
							outPoint: proof.proofOutPoint(parentProof),
							id: asset.assetId(parentProof.asset),
							scriptKey: parentProof.asset.scriptKey
						}),
						recovered[0].file
					]
				]);
				const finalRecovered = await finalizeNativeAssetSweep({
					auxiliaryData: final.customData,
					transaction: child,
					block: block(toCore(child), 700),
					inputFiles: finalFiles,
					verifier: verifyContext
				});
				expect(
					finalRecovered.reduce(
						(sum, output) =>
							sum + proof.fileLastProof(output.file).asset.amount,
						0n
					)
				).to.equal(1000n);
				const invalid = replacement.clone();
				invalid.outs[0].value--;
				const refused = restore(sqlite.loadChainMonitor('initial')!);
				refused.handleOutputSpent(commit.getId(), 0, invalid, 600);
				current = refused.getFullState();
				expect(
					current.trackedOutputs[0].auxiliarySweepAttempts![invalid.getId()]
				).to.equal(undefined);
				let failure: unknown;
				try {
					await observer.observe(channelId, f.state);
				} catch (error) {
					failure = error;
				}
				expect(String(failure)).to.include('no retained proof payload');
				expect(lookups).to.equal(0);
			} finally {
				sqlite.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});
	for (const peerKind of ['success', 'timeout'] as const)
		it(`supersedes a local claim only for a witnessed counterparty HTLC ${peerKind}`, async () => {
			const f = fixture('local', false),
				channelId = Buffer.alloc(32, 83),
				preimage = Buffer.alloc(32, 84),
				paymentHash = bitcoin.crypto.sha256(preimage);
			const buildTree =
				peerKind === 'success'
					? native.script.buildTaprootOfferedHtlcOutput
					: (revocation: Buffer, holder: Buffer, peer: Buffer, hash: Buffer) =>
							native.script.buildTaprootReceivedHtlcOutput(
								revocation,
								holder,
								peer,
								hash,
								500
							);
			const tree = buildTree(pub(2), pub(3), pub(4), paymentHash);
			const spendLeaf = peerKind === 'success' ? tree.success : tree.timeout;
			const parent = new bitcoin.Transaction();
			parent.addInput(Buffer.alloc(32, 85), 0);
			parent.addOutput(tree.output, 355);
			const success = new bitcoin.Transaction();
			success.version = 2;
			success.locktime = peerKind === 'timeout' ? 500 : 0;
			success.addInput(parent.getHash(), 0, 1);
			success.addOutput(
				bitcoin.payments.p2wpkh({ pubkey: pub(25) }).output!,
				330
			);
			const hash = success.hashForWitnessV1(
				0,
				[tree.output],
				[355],
				0,
				native.script.tapleafHash(spendLeaf.script, spendLeaf.leafVersion)
			);
			success.setWitness(0, [
				Buffer.from(keys.ecc.signSchnorr(hash, priv(4))),
				...(peerKind === 'success' ? [preimage] : []),
				spendLeaf.script,
				spendLeaf.controlBlock
			]);
			const loser = success.clone();
			loser.outs[0].value = 329;
			const output: native.chain.ITrackedOutput = {
				txid: parent.getId(),
				outputIndex: 0,
				amount: 355n,
				outputType:
					peerKind === 'success'
						? native.chain.OutputType.OFFERED_HTLC
						: native.chain.OutputType.RECEIVED_HTLC,
				status: native.chain.OutputStatus.SPEND_CONFIRMED,
				confirmationHeight: 700,
				paymentHash,
				witnessScript: tree.output,
				sweepTxHex: loser.toHex(),
				auxiliaryData: Buffer.from('local timeout payload'),
				auxiliarySweepAttempts: {
					[loser.getId()]: {
						transaction: loser.toHex(),
						auxiliaryData: Buffer.from('local timeout payload')
					}
				},
				resolutionTxid: success.getId(),
				resolutionTxHex: success.toHex(),
				receivedHtlcSpend: {
					txid: success.getId(),
					...(peerKind === 'success'
						? { preimage: preimage.toString('hex') }
						: {})
				}
			};
			const store = new lightning.MemoryLightningStore(),
				stores = tapfreighter.memoryFreighterStores();
			const options = {
				node: { getChannelMonitorState: () => ({ trackedOutputs: [output] }) },
				store,
				stores
			} as unknown as ConstructorParameters<
				typeof NativeAssetRecoveryService
			>[0];
			const service = new NativeAssetRecoveryService(options) as unknown as {
				observe(id: Buffer, state: typeof f.state): Promise<boolean>;
			};
			const jobKey = `native-recovery/v1/job/${channelId.toString(
				'hex'
			)}/${loser.getId()}`;
			const save = () =>
				store.transaction((tx) =>
					tx.put(
						jobKey,
						JSON.stringify({
							version: 1,
							channelId: channelId.toString('hex'),
							txid: loser.getId(),
							transaction: loser.toHex(),
							kind: 'sweep',
							customData: '',
							status: 'pending',
							outputs: [],
							attempts: 0
						})
					)
				);
			save();
			expect(await service.observe(channelId, f.state)).equal(true);
			const saved = store.transaction((tx) => JSON.parse(tx.get(jobKey)!));
			expect(saved.status).equal('superseded');
			expect(saved.replacement).equal(success.getId());
			save();
			output.receivedHtlcSpend!.txid = 'ff'.repeat(32);
			let failure = '';
			try {
				await service.observe(channelId, f.state);
			} catch (error) {
				failure = (error as Error).message;
			}
			expect(failure).contains('no retained proof payload');
			expect(
				store.transaction((tx) => JSON.parse(tx.get(jobKey)!).status)
			).equal('pending');
			output.receivedHtlcSpend!.txid = success.getId();
			output.receivedHtlcSpend!.preimage = '00'.repeat(32);
			failure = '';
			try {
				await service.observe(channelId, f.state);
			} catch (error) {
				failure = (error as Error).message;
			}
			expect(failure).contains(
				peerKind === 'success'
					? 'preimage evidence differs'
					: 'no retained proof payload'
			);
		});

	for (const archived of [false, true])
		it(`resumes a failed close sweep with ${
			archived ? 'per-attempt' : 'legacy'
		} payloads, rejects corruption and repairs a reorg`, async () => {
			const f = fixture('local', false),
				channelId = Buffer.alloc(32, 71);
			const assetId = asset.assetId(f.fund.asset);
			f.options.destination.scriptKeys.set(
				assetId.toString('hex'),
				tapgarden.bip86ScriptKey(pub(24))
			);
			f.state.auxiliaryState!.channelData = encodeNativeAssetFunding({
				channel: f.options.funding,
				destination: f.options.destination,
				stxo: true,
				spender: true
			});
			const tree = native.script.buildTaprootToLocalOutput(
				f.revocation,
				f.delayed,
				f.csv,
				undefined,
				f.view.outputLeaves.get(0)
			);
			const tx = sweepTx(f.built.template.tx, f.csv);
			const changeKey = pub(40);
			tx.addOutput(
				bitcoin.payments.p2tr({ internalPubkey: changeKey.subarray(1) })
					.output!,
				500
			);
			const result = prepareNativeAssetSweep(
				context(
					f,
					tx,
					{
						transactionInputIndex: 0,
						commitmentOutputIndex: 0,
						kind: 'to_local_delayed',
						publicKey: f.delayed,
						leafScript: tree.delay.script,
						controlBlock: tree.delay.controlBlock,
						leafVersion: 0xc0
					},
					f.delayedPriv
				),
				f.options
			);
			tx.outs[0].script = result.outputScripts.get(0)!;
			const finalTransaction = toCore(tx),
				finalHash = proof.txid(finalTransaction);
			const blocks = new Map<string, proof.AnchorBlock>([
				[
					proof.txid(f.fund.anchorTx).toString('hex'),
					{
						header: f.fund.blockHeader,
						height: f.fund.blockHeight,
						txMerkleProof: f.fund.txMerkleProof
					}
				],
				[
					proof.txid(f.built.template.tx).toString('hex'),
					block(f.built.template.tx, 120)
				],
				[finalHash.toString('hex'), block(finalTransaction, 700)]
			]);
			let available = false,
				stateAvailable = true;
			const chain: tapfreighter.TransferChain = {
				getTransaction: async (hash) => {
					if (hash !== tx.getId()) throw new Error('Unknown resolution');
					return toCore(tx);
				},
				currentHeight: async () => 1000,
				meanBlockTimestamp: async () => 1700000000,
				txBlockHeight: async (hash) => {
					const b = blocks.get(hash.toString('hex'));
					if (!b) throw new Error('Unknown transaction');
					return b.height;
				},
				verifyHeader: async (header, height) => {
					if (
						![...blocks.values()].some(
							(b) =>
								b.height === height &&
								proof
									.encodeBlockHeader(b.header)
									.equals(proof.encodeBlockHeader(header))
						)
					)
						throw new Error('Header is not on the best chain');
				},
				waitForConfirmation: async (transaction) => {
					if (proof.txid(transaction).equals(finalHash) && !available)
						throw new Error('Sweep has not confirmed');
					const b = blocks.get(proof.txid(transaction).toString('hex'));
					if (!b) throw new Error('Unknown transaction');
					return b;
				},
				isAnchorUnspent: async (point) => point.hash.equals(finalHash),
				waitForOutput: async () => {
					throw new Error('Unused output lookup');
				}
			};
			const stores = tapfreighter.memoryFreighterStores(),
				store = new lightning.MemoryLightningStore();
			const scriptKey = {
					pubKey: pub(24),
					locator: { family: 212, index: 24 }
				},
				anchorKey = { pubKey: pub(23), locator: { family: 212, index: 23 } };
			const freighter = new tapfreighter.Freighter({
				chain,
				stores,
				activationHeight: 1,
				keyRing: {
					deriveNextKey: async () => {
						throw new Error('Unused derivation');
					},
					isLocalKey: async (key) =>
						[scriptKey, anchorKey].some(
							(owned) =>
								owned.pubKey.equals(key.pubKey) &&
								owned.locator.family === key.locator.family &&
								owned.locator.index === key.locator.index
						)
				},
				signer: {
					signVirtualTx: async () => {
						throw new Error('Unused signer');
					}
				},
				wallet: {
					fundTransfer: async () => {
						throw new Error('Unused funding');
					},
					signTransfer: async () => {
						throw new Error('Unused signing');
					},
					broadcast: async () => {
						throw new Error('Unused broadcast');
					}
				}
			});
			const monitor: native.chain.IChainMonitorState = {
				monitorState: native.chain.MonitorState.RESOLVING,
				currentBlockHeight: 700,
				commitmentBroadcast: {
					commitmentType: native.chain.CommitmentType.OUR_COMMITMENT,
					commitmentNumber: 0n,
					txid: Buffer.from(proof.txid(f.built.template.tx))
						.reverse()
						.toString('hex'),
					blockHeight: 120,
					trackedOutputs: []
				},
				trackedOutputs: [
					{
						txid: Buffer.from(proof.txid(f.built.template.tx))
							.reverse()
							.toString('hex'),
						outputIndex: 0,
						amount: 50000n,
						outputType: native.chain.OutputType.TO_LOCAL,
						status: native.chain.OutputStatus.SPEND_BROADCAST,
						confirmationHeight: 120,
						auxiliaryData: result.customData,
						sweepTxHex: tx.toHex()
					}
				]
			};
			const staleAttempt = tx.clone();
			staleAttempt.outs[0].value--;
			monitor.trackedOutputs[0].sweepTxHex = staleAttempt.toHex();
			monitor.trackedOutputs[0].resolutionTxid = tx.getId();
			if (archived) {
				monitor.trackedOutputs[0].auxiliarySweepAttempts = {
					[tx.getId()]: {
						transaction: tx.toHex(),
						auxiliaryData: result.customData
					}
				};
				monitor.trackedOutputs[0].auxiliaryData = Buffer.from(
					'stale replacement payload'
				);
			}
			const options = {
				node: {
					getRawChannel: () =>
						stateAvailable ? { getFullState: () => f.state } : null,
					getChannelMonitorState: () => (stateAvailable ? monitor : undefined),
					listChannels: () => (stateAvailable ? [{ channelId }] : [])
				},
				chain,
				noAssetAllocations: async () => [
					{
						type: tapsend.AllocationType.NoAssets,
						amount: 0n,
						outputIndex: 1,
						internalKey: changeKey,
						sortTaprootKeyBytes: Buffer.from(tx.outs[1].script.subarray(2)),
						btcAmount: 500n
					}
				],
				freighter,
				stores,
				store,
				verifier: freighter.verifierContext(),
				resolveOwnership: async (
					_channelId: Buffer,
					_assetId: Buffer,
					script: Buffer,
					anchor: Buffer
				) =>
					script.equals(tapgarden.bip86ScriptKey(scriptKey.pubKey)) &&
					anchor.equals(anchorKey.pubKey)
						? { scriptKey, anchorKey }
						: undefined
			};
			const service = new NativeAssetRecoveryService(options);
			await service.registerFunding(channelId, [
				proof.encodeFile(proof.newFile(0, [f.fund]))
			]);
			const actualHash = monitor.commitmentBroadcast!.txid;
			monitor.commitmentBroadcast!.txid = 'ff'.repeat(32);
			const stale = await service.recover(channelId);
			expect(stale.errors[0].message).to.contain(
				'differs from persisted asset view'
			);
			expect(await stores.assets.listAssets()).to.have.length(0);
			monitor.commitmentBroadcast!.txid = actualHash;
			if (archived) {
				const output = monitor.trackedOutputs[0],
					originalWait = chain.waitForConfirmation;
				delete output.resolutionTxid;
				output.auxiliaryData = result.customData;
				output.auxiliarySweepAttempts![staleAttempt.getId()] = {
					transaction: staleAttempt.toHex(),
					auxiliaryData: result.customData
				};
				let started!: () => void, finish!: (block: proof.AnchorBlock) => void;
				const waiting = new Promise<void>((resolve) => {
					started = resolve;
				});
				chain.waitForConfirmation = async (transaction) => {
					if (
						proof
							.txid(transaction)
							.equals(Buffer.from(staleAttempt.getId(), 'hex').reverse())
					) {
						started();
						return new Promise<proof.AnchorBlock>((resolve) => {
							finish = resolve;
						});
					}
					return originalWait(transaction);
				};
				const pending = service.recover(channelId);
				await waiting;
				output.resolutionTxid = tx.getId();
				output.status = native.chain.OutputStatus.SPEND_CONFIRMED;
				output.auxiliaryData = Buffer.from('stale replacement payload');
				const replacement = await service.recover(channelId);
				expect((await pending).superseded).to.include(staleAttempt.getId());
				expect(replacement.superseded).to.include(staleAttempt.getId());
				expect(replacement.pending).to.deep.equal([tx.getId()]);
				chain.waitForConfirmation = originalWait;
				finish(block(toCore(staleAttempt), 700));
			}

			// A malformed sibling must not suppress observation of the owned sweep.
			const invalidOutput = { ...monitor.trackedOutputs[0], outputIndex: 2 };
			monitor.trackedOutputs.unshift(invalidOutput);
			const first = await service.recover(channelId);
			monitor.trackedOutputs.shift();
			expect(first.completed).to.have.length(1);
			expect(first.pending).to.deep.equal([tx.getId()]);
			expect(first.errors.map((error) => error.message)).to.include(
				'Sweep has not confirmed'
			);
			expect(first.errors.map((error) => error.message)).to.include(
				'Selected sweep does not spend the tracked asset output'
			);
			// Only durable job and proof records remain available after this restart.
			available = true;
			stateAvailable = false;
			const restarted = new NativeAssetRecoveryService(options);
			const jobKey = `native-recovery/v1/job/${channelId.toString(
				'hex'
			)}/${tx.getId()}`;
			const validJob = store.transaction(
				(transaction) => transaction.get(jobKey)!
			);
			store.transaction((transaction) => {
				const corrupt = JSON.parse(validJob);
				const changed = toCore(tx);
				changed.lockTime++;
				corrupt.transaction = proof.encodeTx(changed).toString('hex');
				transaction.put(jobKey, JSON.stringify(corrupt));
			});
			const corrupt = await restarted.resume();
			expect(corrupt[0].errors[0].message).to.equal(
				'Stored recovery transaction identity differs'
			);
			expect(
				(await stores.assets.listAssets()).some(
					(row) => row.anchorOutPoint === `${tx.getId()}:0`
				)
			).to.equal(false);
			store.transaction((transaction) => transaction.put(jobKey, validJob));
			const resumed = await restarted.resume();
			expect(resumed[0].errors).to.deep.equal([]);
			expect(resumed[0].completed).to.have.length(2);
			const owned = async () =>
				(await stores.assets.listAssets()).find(
					(row) => row.anchorOutPoint === `${tx.getId()}:0`
				)!;
			expect((await owned()).watchOnly).to.equal(false);
			expect((await owned()).spent).to.equal(false);
			expect((await owned()).scriptKeyDescriptor).to.deep.equal({
				pubKey: pub(24).toString('hex'),
				family: 212,
				index: 24
			});
			const replacement = block(finalTransaction, 702);
			replacement.header.nonce = 9;
			blocks.set(finalHash.toString('hex'), replacement);
			available = false;
			const orphaned = await restarted.recover(channelId);
			expect(orphaned.pending).to.deep.equal([tx.getId()]);
			expect((await owned()).watchOnly).to.equal(true);
			available = true;
			const repaired = await restarted.recover(channelId);
			expect(repaired.errors).to.deep.equal([]);
			expect((await owned()).watchOnly).to.equal(false);
			const file = proof.decodeFile(
				await freighter.exportProof(
					assetId,
					tapgarden.bip86ScriptKey(pub(24)),
					`${tx.getId()}:0`
				)
			);
			expect(proof.fileLastProof(file).blockHeight).to.equal(702);
			await proof.verifyFile(file, freighter.verifierContext());
			expect(
				(await stores.assets.listAssets()).filter((row) => !row.watchOnly)
			).to.have.length(1);
		});
});
