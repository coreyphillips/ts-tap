import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg as cmsg
} from 'ts-tap';
import {
	NativeAssetChannelProvider,
	encodeNativeAssetFunding,
	decodeNativeAssetFunding
} from '../src/lightning-channel';
import {
	fixture,
	Fixture,
	hash,
	keySet,
	publicKey
} from './native-channel-fixture';

import { feeFixture } from './native-fee-fixture';
import { registerLoopbackFeatures } from './native-node-fixture';

bitcoin.initEccLib(ecc);
const {
	ChannelManager,
	Channel,
	ChannelState,
	ChannelActionType,
	DEFAULT_CHANNEL_CONFIG
} = native.channel;
interface DurablePeer {
	rows: Map<string, native.storage.ISerializedChannelState>;
	outbox: native.storage.IRecoveryOutboxMessage[];
	persistence: native.channel.IChannelPersistence;
}
const durablePeer = (): DurablePeer => {
	const rows = new Map<string, native.storage.ISerializedChannelState>();
	const outbox: native.storage.IRecoveryOutboxMessage[] = [];
	return {
		rows,
		outbox,
		persistence: {
			persist: (request): native.channel.IChannelPersistResult => {
				rows.set(
					request.channelId.toString('hex'),
					JSON.parse(
						JSON.stringify(
							native.storage.serializeChannelState(
								request.channel.getFullState()
							)
						)
					)
				);
				const ids = (request.outbox?.outbound ?? []).map((message) => {
					outbox.push(message);
					return outbox.length;
				});
				return { committed: true, outboxIds: ids };
			}
		}
	};
};
const config = (
	seed: number,
	provider: NativeAssetChannelProvider,
	descriptor: native.channel.IAuxiliaryFundingDescriptor,
	store: DurablePeer
): native.channel.IChannelManagerConfig => {
	const keys = keySet(seed);
	const localFeatures = native.features.FeatureFlags.empty();
	localFeatures.setOptional(native.features.Feature.OPTION_TAPROOT);
	localFeatures.setOptional(native.features.Feature.OPTION_TAPROOT_OVERLAY);
	localFeatures.setOptional(
		native.features.Feature.OPTION_ASSET_FIXED_HTLC_OUTPUTS
	);
	return {
		localFeatures,
		localConfig: { ...DEFAULT_CHANNEL_CONFIG },
		localBasepoints: {
			fundingPubkey: publicKey(keys[0]),
			revocationBasepoint: publicKey(keys[1]),
			paymentBasepoint: publicKey(keys[2]),
			delayedPaymentBasepoint: publicKey(keys[3]),
			htlcBasepoint: publicKey(keys[4]),
			firstPerCommitmentPoint: Buffer.alloc(33)
		},
		localPerCommitmentSeed: hash(`native-asset-commitment:${seed}`),
		localFundingPrivkey: keys[0],
		htlcBasepointSecret: keys[4],
		preferTaproot: true,
		persistence: store.persistence,
		auxiliaryChannels: {
			provider,
			resolveIncoming: (_peer, id) =>
				id.equals(descriptor.temporaryChannelId) ? descriptor : undefined
		}
	};
};
interface Pair {
	alice: native.channel.ChannelManager;
	bob: native.channel.ChannelManager;
	aliceChannel: native.channel.Channel;
	bobChannel: native.channel.Channel;
	aliceProvider: NativeAssetChannelProvider;
	bobProvider: NativeAssetChannelProvider;
	aliceStore: DurablePeer;
	bobStore: DurablePeer;
	id: Buffer;
	errors: string[];
	messages: { side: string; type: number; payload: Buffer }[];
}
const pair = (
	f: Fixture,
	transform?: (side: string, type: number, payload: Buffer) => Buffer
): Pair => {
	const channel: cmsg.OpenChannel = {
		fundedAssets: [
			{
				assetId: asset.assetId(f.fundingProof.asset),
				amount: 1000n,
				proof: f.fundingProof
			}
		],
		decimalDisplay: 0
	};
	const descriptor = (
		side: number
	): native.channel.IAuxiliaryFundingDescriptor => ({
		temporaryChannelId: hash('native-asset-temporary'),
		fundingTaprootMerkleRoot: f.fundingRoot,
		channelData: encodeNativeAssetFunding({
			channel,
			destination: f.destinations[side],
			stxo: f.stxo,
			spender: f.stxo
		}),
		localBalance: side === 0 ? 900n : 100n,
		remoteBalance: side === 0 ? 100n : 900n
	});
	const aliceProvider = new NativeAssetChannelProvider('taprt');
	const bobProvider = new NativeAssetChannelProvider('taprt');
	const aliceStore = durablePeer();
	const bobStore = durablePeer();
	const aliceConfig = config(1, aliceProvider, descriptor(0), aliceStore);
	const bobConfig = config(2, bobProvider, descriptor(1), bobStore);
	const alice = new ChannelManager(aliceConfig);
	const bob = new ChannelManager(bobConfig);
	const aPub = aliceConfig.localBasepoints.fundingPubkey.toString('hex');
	const bPub = bobConfig.localBasepoints.fundingPubkey.toString('hex');
	for (const [manager, remote, remoteConfig, seed] of [
		[alice, bPub, bobConfig, 1],
		[bob, aPub, aliceConfig, 2]
	] as const) {
		const metadata = new native.storage.MemoryStorage();
		metadata.open();
		manager.setFundingProvider(feeFixture(seed, metadata).fundingProvider);
		registerLoopbackFeatures(manager, remote, remoteConfig.localFeatures!);
	}
	const errors: string[] = [];
	const messages: Pair['messages'] = [];
	alice.on('error', (_id, error) => errors.push(`alice:${error}`));
	bob.on('error', (_id, error) => errors.push(`bob:${error}`));
	alice.on('message:outbound', (_peer, type, payload) => {
		messages.push({ side: 'alice', type, payload });
		bob.handleMessage(
			aPub,
			type,
			transform?.('alice', type, payload) ?? payload
		);
	});
	bob.on('message:outbound', (_peer, type, payload) => {
		messages.push({ side: 'bob', type, payload });
		alice.handleMessage(
			bPub,
			type,
			transform?.('bob', type, payload) ?? payload
		);
	});
	const aliceChannel = alice.openChannel(
		bPub,
		2_000_000n,
		500_000_000n,
		undefined,
		{ auxiliary: descriptor(0) }
	);
	const id = alice.createFunding(
		aliceChannel,
		proof.txid(f.signedAnchor),
		0,
		Buffer.alloc(64)
	);
	expect(id, errors.join('; ')).not.to.equal(null);
	alice.handleFundingConfirmed(id!);
	bob.handleFundingConfirmed(id!);
	const bobChannel = bob.getChannel(id!)!;
	expect(errors, errors.join('; ')).to.deep.equal([]);
	expect(aliceChannel.getState()).to.equal(ChannelState.NORMAL);
	expect(bobChannel.getState()).to.equal(ChannelState.NORMAL);
	return {
		alice,
		bob,
		aliceChannel,
		bobChannel,
		aliceProvider,
		bobProvider,
		aliceStore,
		bobStore,
		id: id!,
		errors,
		messages
	};
};
const verifySpend = (
	tx: bitcoin.Transaction,
	channel: native.channel.Channel
): void => {
	const state = channel.getFullState();
	const funding = native.script.createTaprootFundingScript(
		state.localBasepoints.fundingPubkey,
		state.remoteBasepoints!.fundingPubkey,
		undefined,
		state.fundingTaprootMerkleRoot
	);
	const sighash = native.script.taprootKeySpendSighash(
		tx,
		0,
		[funding.p2trOutput],
		[Number(state.fundingSatoshis)]
	);
	expect(
		ecc.verifySchnorr(sighash, funding.outputKey, tx.ins[0].witness[0])
	).to.equal(true);
};
const assetRecords = (f: Fixture, amount: bigint): Map<bigint, Buffer> =>
	lightning.htlcToCustomRecords({
		balances: [{ assetId: asset.assetId(f.fundingProof.asset), amount }]
	});

const verifyRecoveredProofs = async (
	f: Fixture,
	encoded: Buffer,
	rawTransaction: Buffer
): Promise<cmsg.Commitment> => {
	const transaction = proof.decodeTx(rawTransaction);
	await f.env.wallet.broadcast(transaction);
	const block = await f.env.chain.waitForConfirmation(transaction);
	const commitment = tapchannel.reanchorCommitment(
		cmsg.decodeCommitment(encoded),
		transaction,
		block
	);
	const outputs = [
		...commitment.localAssets,
		...commitment.remoteAssets,
		...[...commitment.outgoingHtlcAssets.values()].flat(),
		...[...commitment.incomingHtlcAssets.values()].flat()
	];
	expect(cmsg.outputSum(outputs)).to.equal(1000n);
	for (const output of outputs) {
		const history = proof.decodeFile(proof.encodeFile(f.history));
		proof.appendProof(history, output.proof);
		const verified = await proof.verifyFile(history, f.context);
		expect(verified.asset.amount).to.equal(output.amount);
		expect(verified.outPoint.hash).to.deep.equal(proof.txid(transaction));
	}
	return commitment;
};

describe('native Beignet Taproot Asset channel lifecycle', () => {
	for (const stxo of [false, true])
		it(`funds real asset commitments and settles both directions with STXO ${stxo}`, async () => {
			const f = await fixture(stxo);
			const p = pair(f);
			const preimage = hash('native asset payment');
			const sent = p.alice.addHtlc(
				p.id,
				100_000_000n,
				hash(preimage),
				600000,
				Buffer.alloc(1366),
				undefined,
				undefined,
				assetRecords(f, 75n)
			);
			expect(sent.ok, sent.error).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			for (const channel of [p.aliceChannel, p.bobChannel]) {
				const state = channel.getFullState();
				expect([...state.htlcs.values()][0].auxiliaryAmount).to.equal(75n);
				expect(
					state.lastSentAuxiliaryRecords?.has(cmsg.ChannelRecordType.HtlcSigs)
				).to.equal(true);
			}
			expect(p.bob.fulfillHtlc(p.id, 0n, preimage).ok).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			expect(
				p.aliceChannel.getFullState().auxiliaryState!.localBalance
			).to.equal(825n);
			expect(p.bobChannel.getFullState().auxiliaryState!.localBalance).to.equal(
				175n
			);
			const reverse = hash('native return payment');
			const returned = p.bob.addHtlc(
				p.id,
				50_000_000n,
				hash(reverse),
				600001,
				Buffer.alloc(1366),
				undefined,
				undefined,
				assetRecords(f, 25n)
			);
			expect(returned.ok, returned.error).to.equal(true);
			expect(p.alice.fulfillHtlc(p.id, 0n, reverse).ok).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			expect(
				p.aliceChannel.getFullState().auxiliaryState!.localBalance
			).to.equal(850n);
			const saved = p.aliceStore.rows.get(p.id.toString('hex'))!;
			const restored = new Channel(
				native.storage.deserializeChannelState(saved),
				p.aliceChannel.getSigner()!,
				p.aliceProvider
			);
			const broadcast = restored
				.forceClose(restored.getSigner()!)
				.find((action) => action.type === ChannelActionType.BROADCAST_TX);
			if (broadcast?.type !== ChannelActionType.BROADCAST_TX)
				throw new Error('Missing native force-close transaction');
			verifySpend(bitcoin.Transaction.fromBuffer(broadcast.tx), restored);
			const view = restored
				.getFullState()
				.auxiliaryState!.localCommitments.get(
					restored.getFullState().localCommitmentNumber
				)!;
			const recovered = await verifyRecoveredProofs(
				f,
				view.customData,
				broadcast.tx
			);
			expect(cmsg.outputSum(recovered.localAssets)).to.equal(850n);
			expect(cmsg.outputSum(recovered.remoteAssets)).to.equal(150n);
			expect(p.aliceStore.outbox.length).to.be.greaterThan(0);
		});
	for (const stxo of [false, true])
		it(`cooperatively closes to wallet keys with verifiable provenance and STXO ${stxo}`, async () => {
			const f = await fixture(stxo);
			const p = pair(f);
			let closing: Buffer | undefined;
			p.alice.on('broadcast:tx', (transaction) => {
				closing = transaction;
			});
			const result = p.alice.initiateShutdown(
				p.id,
				Buffer.from('0014' + '11'.repeat(20), 'hex')
			);
			expect(result.ok, result.error).to.equal(true);
			expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
			const raw =
				closing ??
				Buffer.from(
					p.aliceChannel.getFullState().lastCooperativeCloseTxHex!,
					'hex'
				);
			const transaction = bitcoin.Transaction.fromBuffer(raw);
			expect(transaction.outs).to.have.length(4);
			expect(
				transaction.outs.filter((output) => output.value === 1000)
			).to.have.length(2);
			for (const destination of f.destinations) {
				const script = bitcoin.payments.p2tr({
					internalPubkey: destination.btcInternalKey.subarray(1)
				}).output!;
				expect(
					transaction.outs.some(
						(output) => output.script.equals(script) && output.value > 1000
					)
				).to.equal(true);
			}
			verifySpend(transaction, p.aliceChannel);
			const customData = p.aliceChannel
				.getFullState()
				.auxiliaryState!.closeTransactions!.get(transaction.getId())!;
			const recovered = await verifyRecoveredProofs(f, customData, raw);
			expect(cmsg.outputSum(recovered.localAssets)).to.equal(900n);
			expect(cmsg.outputSum(recovered.remoteAssets)).to.equal(100n);
			const localKey = f.destinations[0].scriptKeys.get(
				asset.assetId(f.fundingProof.asset).toString('hex')
			)!;
			expect(recovered.localAssets[0].proof.asset.scriptKey).to.deep.equal(
				localKey
			);
			const stored = p.aliceStore.rows.get(p.id.toString('hex'))!;
			expect(
				native.storage
					.deserializeChannelState(stored)
					.auxiliaryState!.closeTransactions!.get(transaction.getId())
			).to.deep.equal(customData);
		});
	it('restores both HTLC directions with identical IDs and verifies every force-close proof', async () => {
		const f = await fixture(true);
		const p = pair(f);
		const a = p.alice.addHtlc(
			p.id,
			100_000_000n,
			hash('pending-outgoing'),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 75n)
		);
		const b = p.bob.addHtlc(
			p.id,
			50_000_000n,
			hash('pending-incoming'),
			600001,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 25n)
		);
		expect(a.ok, a.error).to.equal(true);
		expect(b.ok, b.error).to.equal(true);
		expect(p.errors, p.errors.join('; ')).to.deep.equal([]);
		const restored = new Channel(
			native.storage.deserializeChannelState(
				p.aliceStore.rows.get(p.id.toString('hex'))!
			),
			p.aliceChannel.getSigner()!,
			p.aliceProvider
		);
		const state = restored.getFullState();
		const view = state.auxiliaryState!.localCommitments.get(
			state.localCommitmentNumber
		)!;
		expect(view.htlcOutputIndexes!.size).to.equal(2);
		expect(
			cmsg.decodeHtlcPartialSigs(
				view.peerSignatures!.get(cmsg.ChannelRecordType.HtlcSigs)!
			)
		).to.have.length(2);
		const broadcast = restored
			.forceClose(restored.getSigner()!)
			.find((action) => action.type === ChannelActionType.BROADCAST_TX);
		if (broadcast?.type !== ChannelActionType.BROADCAST_TX)
			throw new Error('Missing native force-close transaction');
		verifySpend(bitcoin.Transaction.fromBuffer(broadcast.tx), restored);
		const recovered = await verifyRecoveredProofs(
			f,
			view.customData,
			broadcast.tx
		);
		expect(cmsg.outputSum(recovered.outgoingHtlcAssets.get(0n)!)).to.equal(75n);
		expect(cmsg.outputSum(recovered.incomingHtlcAssets.get(0n)!)).to.equal(25n);
	});
	it('refuses a corrupt asset HTLC signature before revoking the prior commitment', async () => {
		const f = await fixture(false);
		const p = pair(f, (side, type, payload) => {
			if (side !== 'alice' || type !== 132) return payload;
			const message = native.message.decodeCommitmentSignedMessage(payload);
			const encoded = message.customRecords?.get(
				cmsg.ChannelRecordType.HtlcSigs
			);
			if (!encoded) return payload;
			const signatures = cmsg.decodeHtlcPartialSigs(encoded);
			if (!signatures[0]?.[0]) return payload;
			signatures[0][0].signature[0] ^= 1;
			const records = new Map(message.customRecords);
			records.set(
				cmsg.ChannelRecordType.HtlcSigs,
				cmsg.encodeHtlcPartialSigs(signatures)
			);
			return native.message.encodeCommitmentSignedMessage({
				...message,
				customRecords: records
			});
		});
		const previous = p.bobChannel.getFullState().localCommitmentNumber;
		p.alice.addHtlc(
			p.id,
			100_000_000n,
			hash('bad-asset-signature'),
			600000,
			Buffer.alloc(1366),
			undefined,
			undefined,
			assetRecords(f, 75n)
		);
		expect(p.bobChannel.getFullState().localCommitmentNumber).to.equal(
			previous
		);
		expect(
			p.bobChannel
				.getFullState()
				.auxiliaryState!.localCommitments.has(previous + 1n)
		).to.equal(false);
		expect(p.errors.length).to.be.greaterThan(0);
	});
});

describe('native funding asset identity validation', () => {
	it('refuses unrelated assets, mismatched metadata and unauthenticated group claims on restore', async () => {
		const f = await fixture(false);
		const output = {
			assetId: asset.assetId(f.fundingProof.asset),
			amount: f.fundingProof.asset.amount,
			proof: f.fundingProof
		};
		const encode = (channel: cmsg.OpenChannel): Buffer =>
			encodeNativeAssetFunding({
				channel,
				destination: f.destinations[0],
				stxo: false,
				spender: false
			});
		const other = proof.decodeProof(proof.encodeProof(f.fundingProof));
		other.asset.genesis.tag += '-unrelated';
		const second = {
			assetId: asset.assetId(other.asset),
			amount: other.asset.amount,
			proof: other
		};
		expect(() =>
			decodeNativeAssetFunding(
				encode({ fundedAssets: [output, second], decimalDisplay: 0 })
			)
		).to.throw('authenticated group');
		expect(() =>
			decodeNativeAssetFunding(
				encode({
					fundedAssets: [output],
					decimalDisplay: 0,
					groupKey: f.destinations[0].assetInternalKey
				})
			)
		).to.throw('declared group');
		expect(() =>
			decodeNativeAssetFunding(
				encode({
					fundedAssets: [{ ...output, amount: output.amount + 1n }],
					decimalDisplay: 0
				})
			)
		).to.throw('metadata');
	});
});
