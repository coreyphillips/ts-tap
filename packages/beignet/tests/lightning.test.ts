import { expect } from 'chai';
import { EventEmitter } from 'events';
import { lightning, rfq, TapError } from 'ts-tap';
import { BeignetRfqTransport } from '../src/lightning';

class NodeHost extends EventEmitter {
	types: readonly number[] = [];
	unregistered = 0;
	sent: { peerPubkey: string; type: number; payload: Buffer }[] = [];
	registerRawCustomMessageTypes(types: readonly number[]): () => void {
		this.types = [...types];
		return () => {
			this.unregistered++;
		};
	}
	sendRawCustomMessage(
		peerPubkey: string,
		type: number,
		payload: Buffer
	): void {
		this.sent.push({ peerPubkey, type, payload: Buffer.from(payload) });
	}
}
const peer = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);

describe('Beignet native RFQ transport', () => {
	it('rejects a node without raw peer hooks', () => {
		try {
			new BeignetRfqTransport({ sendCustomMessage: (): void => undefined });
			expect.fail('expected failure');
		} catch (error) {
			expect(error).to.be.instanceOf(TapError);
			expect((error as TapError).code).to.equal(
				lightning.LightningErrorCode.UnsupportedHost
			);
		}
	});

	it('registers exact types and forwards unwrapped payloads with peer identity', () => {
		const node = new NodeHost();
		const transport = new BeignetRfqTransport(node);
		expect(node.types).to.deep.equal([52884, 52885, 52886]);
		const received: lightning.PeerMessage[] = [];
		const unsubscribe = transport.subscribe((message) =>
			received.push(message)
		);
		const payload = Buffer.from([1, 2, 3]);
		transport.send({ peer, type: rfq.RFQ_REQUEST_TYPE, payload });
		expect(node.sent[0]).to.deep.equal({
			peerPubkey: peer.toString('hex'),
			type: 52884,
			payload
		});
		node.emit('raw-custom-message', {
			peerPubkey: peer.toString('hex'),
			type: 52885,
			payload
		});
		payload.fill(0);
		expect(received[0]).to.deep.equal({
			peer,
			type: 52885,
			payload: Buffer.from([1, 2, 3])
		});
		unsubscribe();
		node.emit('raw-custom-message', {
			peerPubkey: peer.toString('hex'),
			type: 52885,
			payload
		});
		expect(received.length).to.equal(1);
		transport.close();
		transport.close();
		expect(node.unregistered).to.equal(1);
		expect(node.listenerCount('raw-custom-message')).to.equal(0);
		expect(() => transport.send({ peer, type: 52884, payload })).to.throw(
			TapError
		);
	});

	it('ignores other protocols and isolates listener buffers', () => {
		const node = new NodeHost();
		const transport = new BeignetRfqTransport(node);
		const received: Buffer[] = [];
		transport.subscribe((message) => {
			message.payload.fill(0);
			throw new Error('consumer failure');
		});
		transport.subscribe((message) => received.push(message.payload));
		node.emit('raw-custom-message', {
			peerPubkey: peer.toString('hex'),
			type: 44069,
			payload: Buffer.from([5])
		});
		node.emit('raw-custom-message', {
			peerPubkey: 'invalid',
			type: 52885,
			payload: Buffer.from([5])
		});
		node.emit('raw-custom-message', {
			peerPubkey: peer.toString('hex'),
			type: 52885,
			payload: Buffer.from([5])
		});
		expect(received).to.deep.equal([Buffer.from([5])]);
		transport.close();
	});
});
