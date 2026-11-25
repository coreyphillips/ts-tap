import { keys, lightning, TapError } from 'ts-tap';
import type { IAssetNode } from './lightning-engine';
import { BeignetLightningErrorCode as E, refuse } from './lightning-errors';
import type { PrimaryPricePolicy } from './lightning-payments';
import { BeignetPeerTransport } from './lightning-transport';

const REQUEST = 54991;
const RESPONSE = 54993;
const HEADER = 17; // Version 1 and a random 16-byte token for this page.
const ID_BYTES = 32;
const ZERO = Buffer.alloc(ID_BYTES);
// A Lightning frame has room for 65,533 payload bytes after its type.
const PAGE_IDS = Math.floor((65_533 - HEADER) / ID_BYTES);
const MAX_READS = 8;
const MAX_IDS = 65_536;
const TIMEOUT_MS = 5_000;

interface PendingPage {
	resolve: (payload: Buffer) => void;
	reject: (error: unknown) => void;
}

const pageKey = (peer: Buffer, header: Buffer): string =>
	peer.toString('hex') + ':' + header.subarray(1, HEADER).toString('hex');

/** Reads the current offer policy over an authenticated peer connection. */
export class PeerAssetDiscovery {
	private readonly transport: BeignetPeerTransport;
	private readonly pending = new Map<string, PendingPage>();
	private reads = 0;
	private closed = false;

	constructor(
		node: IAssetNode,
		private readonly policy: PrimaryPricePolicy | undefined,
		private readonly connected: (peer: Buffer) => boolean
	) {
		this.transport = new BeignetPeerTransport(node, [REQUEST, RESPONSE]);
		this.transport.subscribe(({ peer, type, payload }) => {
			if (payload.length < HEADER) return;
			if (type === RESPONSE) {
				this.pending.get(pageKey(peer, payload))?.resolve(payload);
				return;
			}
			if (
				payload[0] !== 1 ||
				(payload.length !== HEADER && payload.length !== HEADER + ID_BYTES) ||
				!this.connected(peer)
			)
				return;
			this.answer(peer, payload);
		});
	}

	private answer(peer: Buffer, request: Buffer): void {
		const after = request.length === HEADER ? ZERO : request.subarray(HEADER);
		const ids: Buffer[] = [];
		for (const { asset } of this.policy?.assets ?? []) {
			const id = asset.assetId;
			if (id?.length === ID_BYTES && id.compare(after) > 0) ids.push(id);
		}
		ids.sort(Buffer.compare);
		const page = [request.subarray(0, HEADER)];
		for (const id of ids) {
			if (id.equals(page[page.length - 1])) continue;
			page.push(id);
			if (page.length === PAGE_IDS + 1) break;
		}
		this.transport.send({ peer, type: RESPONSE, payload: Buffer.concat(page) });
	}

	private async page(
		peer: Buffer,
		after: Buffer | undefined,
		until: number
	): Promise<Buffer> {
		if (this.closed) return refuse(E.NotReady, 'asset discovery has closed');
		if (!this.connected(peer))
			return refuse(E.PeerOffline, 'the peer is not connected');
		const wait = until - performance.now();
		if (wait <= 0) return refuse(E.Timeout, 'asset discovery timed out');
		const header = Buffer.alloc(HEADER);
		header[0] = 1;
		globalThis.crypto.getRandomValues(header.subarray(1));
		const key = pageKey(peer, header);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await new Promise<Buffer>((resolve, reject) => {
				timer = setTimeout(
					() => reject(new TapError(E.Timeout, 'asset discovery timed out')),
					wait
				);
				this.pending.set(key, { resolve, reject });
				this.transport.send({
					peer,
					type: REQUEST,
					payload: after ? Buffer.concat([header, after]) : header
				});
			});
		} finally {
			clearTimeout(timer);
			this.pending.delete(key);
		}
	}

	async list(peer: Buffer): Promise<Buffer[]> {
		if (!Buffer.isBuffer(peer))
			return refuse(E.Invalid, 'expected a compressed peer public key');
		const identity = keys.parseCompressedPubKey(peer, 'asset discovery peer');
		if (this.reads >= MAX_READS)
			throw new TapError(lightning.LightningErrorCode.TooManyRequests);
		const until = performance.now() + TIMEOUT_MS;
		const ids: Buffer[] = [];
		this.reads++;
		try {
			while (true) {
				const payload = await this.page(identity, ids[ids.length - 1], until);
				const count = (payload.length - HEADER) / ID_BYTES;
				if (payload[0] !== 1 || !Number.isInteger(count) || count > PAGE_IDS)
					return refuse(E.Invalid, 'invalid peer asset list page');
				if (ids.length + count > MAX_IDS)
					return refuse(
						E.Invalid,
						'the peer asset list exceeds the wallet read limit'
					);
				let previous = ids[ids.length - 1] ?? ZERO;
				for (let offset = HEADER; offset < payload.length; offset += ID_BYTES) {
					const id = payload.subarray(offset, offset + ID_BYTES);
					if (id.compare(previous) <= 0)
						return refuse(
							E.Invalid,
							'peer asset IDs must be nonzero and strictly increasing'
						);
					ids.push(id);
					previous = id;
				}
				if (count < PAGE_IDS) return ids;
			}
		} finally {
			this.reads--;
		}
	}

	close(): void {
		this.closed = true;
		for (const wait of this.pending.values())
			wait.reject(new TapError(E.NotReady, 'asset discovery has closed'));
		this.pending.clear();
		this.transport.close();
	}
}
