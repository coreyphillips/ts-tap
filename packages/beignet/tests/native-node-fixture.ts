import * as native from 'beignet/lightning';
import { hash, keySet, publicKey } from './native-channel-fixture';
import { feeFixture } from './native-fee-fixture';
type Node = native.node.LightningNode;
type Manager = native.channel.ChannelManager;
const loopbackPeers = new WeakMap<
	Manager,
	Map<string, native.features.FeatureFlags>
>();
/** Retain the real advertised init features while wire frames use loopback transport. */
export const registerLoopbackFeatures = (
	manager: Manager,
	peer: string,
	features: native.features.FeatureFlags
): void => {
	let peers = loopbackPeers.get(manager);
	if (!peers) {
		peers = new Map();
		loopbackPeers.set(manager, peers);
		(manager as unknown as { peerManager: unknown }).peerManager = {
			getPeer: (key: string) => {
				const advertised = peers!.get(key);
				return advertised
					? { getRemoteInit: () => ({ features: advertised }) }
					: undefined;
			},
			sendToPeer: (key: string, type: number, payload: Buffer) =>
				manager.emit('message:outbound', key, type, payload)
		};
	}
	peers.set(peer, native.features.FeatureFlags.fromBuffer(features.toBuffer()));
};
export const connect = (left: Node, right: Node): void => {
	registerLoopbackFeatures(
		left.getChannelManager(),
		right.getNodeId(),
		right.getLocalFeatures()
	);
	registerLoopbackFeatures(
		right.getChannelManager(),
		left.getNodeId(),
		left.getLocalFeatures()
	);
	for (const [from, to] of [
		[left, right],
		[right, left]
	])
		from.on('message:outbound', (peer, type, payload) => {
			if (peer === to.getNodeId())
				to.handlePeerMessage(from.getNodeId(), type, payload);
		});
};
export const configureScid = (
	left: Node,
	right: Node,
	id: Buffer,
	number: number
): void => {
	const scid = native.gossip.encodeShortChannelId({
		block: 500,
		txIndex: number,
		outputIndex: 0
	});
	for (const node of [left, right]) {
		(
			node.getRawChannel(id)!.getFullState() as native.channel.IChannelState
		).shortChannelId = scid;
		node.registerChannelScid(id, scid);
	}
};
export const makeNode = (
	seed: number,
	storage: native.storage.SqliteStorage,
	auxiliaryChannels?: native.channel.IAuxiliaryChannelConfig,
	overrides: Partial<native.node.INodeConfig> = {}
): Node => {
	const keys = keySet(seed);
	const bitcoin = feeFixture(seed, storage);
	return new native.node.LightningNode({
		nodePrivateKey: hash(`native-node:${seed}`),
		network: native.invoice.Network.REGTEST,
		channelConfig: { ...native.channel.DEFAULT_CHANNEL_CONFIG },
		channelBasepoints: {
			fundingPubkey: publicKey(keys[0]),
			revocationBasepoint: publicKey(keys[1]),
			paymentBasepoint: publicKey(keys[2]),
			delayedPaymentBasepoint: publicKey(keys[3]),
			htlcBasepoint: publicKey(keys[4]),
			firstPerCommitmentPoint: Buffer.alloc(33)
		},
		perCommitmentSeed: hash(`native-asset-commitment:${seed}`),
		fundingPrivkey: keys[0],
		revocationBasepointSecret: keys[1],
		paymentBasepointSecret: keys[2],
		delayedPaymentBasepointSecret: keys[3],
		htlcBasepointSecret: keys[4],
		storage,
		chainBackend: {
			subscribeToHeaders: async (): Promise<void> => undefined,
			subscribeToScriptHash: async (): Promise<void> => undefined,
			getScriptHashHistory: async (): Promise<
				{ txid: string; height: number }[]
			> => [],
			getTransaction: bitcoin.getTransaction,
			broadcastTransaction: bitcoin.broadcast
		},
		fundingProvider: bitcoin.fundingProvider,
		preferTaproot: true,
		forwardingFeeBaseMsat: 0,
		forwardingFeePropMillionths: 0,
		forwardingCltvDelta: 40,
		auxiliaryChannels,
		...overrides
	});
};
