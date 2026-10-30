import { lightning, rfq, tapchannelmsg, TapError } from 'ts-tap';

export interface BeignetRawMessage {
	peerPubkey: string;
	type: number;
	payload: Buffer;
}

/** Native raw-peer API introduced by the Beignet Lightning integration branch. */
export interface BeignetRawMessageNode {
	registerRawCustomMessageTypes(types: readonly number[]): () => void;
	sendRawCustomMessage(peerPubkey: string, type: number, payload: Buffer): void;
	on(
		event: 'raw-custom-message',
		listener: (message: BeignetRawMessage) => void
	): unknown;
	off(
		event: 'raw-custom-message',
		listener: (message: BeignetRawMessage) => void
	): unknown;
}

/**
 * Native RFQ transport. This registers the exact TAP message types with Beignet.
 * Beignet 0.36.1 requires the linked integration branch for this capability.
 * Ordinary sendCustomMessage cannot carry these messages without an envelope.
 */
export class BeignetPeerTransport implements lightning.RfqTransport {
	private readonly node: BeignetRawMessageNode;
	private readonly unregister: () => void;
	private readonly listeners = new Set<
		(message: lightning.PeerMessage) => void
	>();
	private closed = false;

	constructor(
		node: unknown,
		private readonly types: readonly number[]
	) {
		const host = node as Partial<BeignetRawMessageNode> | null;
		if (
			!host ||
			[
				'registerRawCustomMessageTypes',
				'sendRawCustomMessage',
				'on',
				'off'
			].some(
				(key) => typeof host[key as keyof BeignetRawMessageNode] !== 'function'
			)
		)
			throw new TapError(
				lightning.LightningErrorCode.UnsupportedHost,
				'Beignet node does not expose native raw peer messages'
			);
		this.node = host as BeignetRawMessageNode;
		this.unregister = this.node.registerRawCustomMessageTypes([...types]);
		try {
			this.node.on('raw-custom-message', this.receive);
		} catch (error) {
			this.unregister();
			throw error;
		}
	}

	private readonly receive = (message: BeignetRawMessage): void => {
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
				// A consumer failure must not prevent other clients receiving quotes.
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

	/** Close clients before their shared transport so pending requests are rejected. */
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

export class BeignetRfqTransport extends BeignetPeerTransport {
	constructor(node: unknown) {
		super(node, [
			rfq.RFQ_REQUEST_TYPE,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.RFQ_REJECT_TYPE
		]);
	}
}
export class BeignetFundingTransport extends BeignetPeerTransport {
	constructor(node: unknown) {
		super(node, Object.values(tapchannelmsg.ChannelMessageType));
	}
}
