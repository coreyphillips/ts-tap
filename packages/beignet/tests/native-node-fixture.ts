import * as native from 'beignet/lightning';
import { proof } from 'ts-tap';
import { hash, keySet, publicKey } from './native-channel-fixture';
type Node = native.node.LightningNode;
export const connect = (left: Node, right: Node): void => {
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
	const transactions = new Map<string, Buffer>();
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
			getTransaction: async (id): Promise<Buffer> => {
				const transaction = transactions.get(id);
				if (!transaction) throw new Error('Unknown fixture transaction');
				return Buffer.from(transaction);
			},
			broadcastTransaction: async (raw): Promise<string> => {
				const transaction = Buffer.from(raw, 'hex');
				const id = Buffer.from(proof.txid(proof.decodeTx(transaction)))
					.reverse()
					.toString('hex');
				transactions.set(id, transaction);
				return id;
			}
		},
		preferTaproot: true,
		forwardingFeeBaseMsat: 0,
		forwardingFeePropMillionths: 0,
		forwardingCltvDelta: 40,
		auxiliaryChannels,
		...overrides
	});
};
