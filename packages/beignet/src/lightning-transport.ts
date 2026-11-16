import { lightning, rfq, tapchannelmsg, TapError } from 'ts-tap';
import { requireAssetNode, type IAssetNode } from './lightning-engine';
import type { IRawCustomMessage } from './lightning-engine';

/**
 * Carries the asset protocol's own peer messages over the engine's raw
 * custom messages, with their exact type numbers and payloads. The types are
 * registered with the node for as long as the transport is open.
 */
export class BeignetPeerTransport implements lightning.RfqTransport {
	private readonly node: IAssetNode;
	private readonly unregister: () => void;
	private readonly listeners = new Set<
		(message: lightning.PeerMessage) => void
	>();
	private closed = false;

	constructor(
		node: unknown,
		private readonly types: readonly number[]
	) {
		this.node = requireAssetNode(node);
		this.unregister = this.node.registerRawCustomMessageTypes([...types]);
		try {
			this.node.on('raw-custom-message', this.receive);
		} catch (error) {
			this.unregister();
			throw error;
		}
	}

	private readonly receive = (message: IRawCustomMessage): void => {
		if (this.closed || !this.types.includes(message.type)) return;
		if (!/^(02|03)[0-9a-f]{64}$/i.test(message.peerPubkey)) return;
		for (const listener of this.listeners) {
			try {
				listener({
					peer: Buffer.from(message.peerPubkey, 'hex'),
					type: message.type,
					payload: Buffer.from(message.payload)
				});
			} catch {
				// One consumer's failure must not keep the message from the rest.
			}
		}
	};

	send(message: lightning.PeerMessage): void {
		if (this.closed)
			throw new TapError(lightning.LightningErrorCode.TransportClosed);
		if (!this.types.includes(message.type))
			throw new TapError(
				lightning.LightningErrorCode.InvalidRecord,
				'peer message type is not registered by this transport'
			);
		this.node.sendRawCustomMessage(
			message.peer.toString('hex'),
			message.type,
			Buffer.from(message.payload)
		);
	}

	subscribe(listener: (message: lightning.PeerMessage) => void): () => void {
		if (this.closed)
			throw new TapError(lightning.LightningErrorCode.TransportClosed);
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/** Close the clients of a transport first, so their requests are rejected. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.listeners.clear();
		try {
			this.node.off('raw-custom-message', this.receive);
		} finally {
			this.unregister();
		}
	}
}

/** The quote request, accept and reject messages. */
export class BeignetRfqTransport extends BeignetPeerTransport {
	constructor(node: unknown) {
		super(node, [
			rfq.RFQ_REQUEST_TYPE,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.RFQ_REJECT_TYPE
		]);
	}
}

/** The asset funding messages of a channel open. */
export class BeignetFundingTransport extends BeignetPeerTransport {
	constructor(node: unknown) {
		super(node, Object.values(tapchannelmsg.ChannelMessageType));
	}
}
