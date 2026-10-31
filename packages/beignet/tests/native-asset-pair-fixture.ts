import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { asset, proof, tapchannelmsg as cmsg } from 'ts-tap';
import {
	NativeAssetChannelProvider,
	encodeNativeAssetFunding
} from '../src/lightning-channel';
import { Fixture, hash, keySet, publicKey } from './native-channel-fixture';
import { feeFixture } from './native-fee-fixture';
import { registerLoopbackFeatures } from './native-node-fixture';
const { ChannelManager, ChannelState, DEFAULT_CHANNEL_CONFIG } = native.channel;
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
export const pair = (
	f: Fixture,
	transform?: (side: string, type: number, payload: Buffer) => Buffer,
	custody = false
): Pair => {
	const channel: cmsg.OpenChannel = {
		groupKey: f.fundingProof.asset.groupKey?.groupPubKey,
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
	if (custody)
		for (const configured of [aliceConfig, bobConfig]) {
			configured.localFeatures!.setOptional(
				native.features.Feature.OPTION_ASSET_CHILD_CUSTODY
			);
			configured.auxiliaryChannels!.allowRevokedChildCustody = true;
		}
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
