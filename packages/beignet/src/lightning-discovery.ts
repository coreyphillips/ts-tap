import { keys, lightning, TapError } from 'ts-tap';
import type { IAssetNode } from './lightning-engine';
import { BeignetLightningErrorCode as E, refuse } from './lightning-errors';
import type {
	AssetForwardingTerms,
	PrimaryPricePolicy
} from './lightning-payments';
import { BeignetPeerTransport } from './lightning-transport';

const REQUEST = 54991;
const RESPONSE = 54993;
const HEADER = 17; // The page kind and a random 16-byte token for this page.
/** Page kind 1: the explicit asset IDs of the policy. */
const IDS = 1;
/**
 * Page kind 2: the primary's forwarding terms, behind the payments opt-in.
 * The reply is the header, then the base fee and proportional fee (u32
 * each) and the CLTV delta (u16), big-endian as BOLT 7 sizes them, or the
 * header alone when the peer states none. A reader takes the first 27
 * bytes, so later fields are appended without a new kind.
 */
const TERMS = 2;
const TERMS_BYTES = HEADER + 10;
const TERMS_TIMEOUT_MS = 2_000;
/** The least CLTV delta a forward of an asset leg takes (`ASSET_FORWARD_MIN_CLTV_DELTA`). */
const MIN_DELTA = 40;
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
	/** The terms read waiting on each peer: one in flight per peer. */
	private readonly termsReads = new Map<
		string,
		Promise<AssetForwardingTerms | undefined>
	>();

	constructor(
		node: IAssetNode,
		private readonly policy: PrimaryPricePolicy | undefined,
		private readonly connected: (peer: Buffer) => boolean,
		/** The host declares the payments version: it answers the terms page. */
		private readonly profile = false
	) {
		this.transport = new BeignetPeerTransport(node, [REQUEST, RESPONSE]);
		this.transport.subscribe(({ peer, type, payload }) => {
			if (payload.length < HEADER) return;
			if (type === RESPONSE) {
				this.pending.get(pageKey(peer, payload))?.resolve(payload);
				return;
			}
			// Without the opt-in a terms request is dropped, as before it existed.
			if (payload[0] === TERMS) {
				if (this.profile && payload.length === HEADER && this.connected(peer))
					this.answerTerms(peer, payload);
				return;
			}
			if (
				payload[0] !== IDS ||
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

	/** The started primary's terms, the delta at least 40, or the header alone for none. */
	private answerTerms(peer: Buffer, request: Buffer): void {
		const terms = this.policy?.forwardingTerms;
		const page = Buffer.alloc(terms ? TERMS_BYTES : HEADER);
		request.copy(page, 0, 0, HEADER);
		if (terms) {
			page.writeUInt32BE(terms.feeBaseMsat, HEADER);
			page.writeUInt32BE(terms.feeProportionalMillionths, HEADER + 4);
			page.writeUInt16BE(
				Math.max(terms.cltvExpiryDelta, MIN_DELTA),
				HEADER + 8
			);
		}
		this.transport.send({ peer, type: RESPONSE, payload: page });
	}

	private async page(
		peer: Buffer,
		kind: number,
		after: Buffer | undefined,
		until: number
	): Promise<Buffer> {
		const late =
			kind === TERMS
				? "the peer's forwarding terms page timed out"
				: 'asset discovery timed out';
		if (this.closed) return refuse(E.NotReady, 'asset discovery has closed');
		if (!this.connected(peer))
			return refuse(E.PeerOffline, 'the peer is not connected');
		const wait = until - performance.now();
		if (wait <= 0) return refuse(E.Timeout, late);
		const header = Buffer.alloc(HEADER);
		header[0] = kind;
		globalThis.crypto.getRandomValues(header.subarray(1));
		const key = pageKey(peer, header);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await new Promise<Buffer>((resolve, reject) => {
				timer = setTimeout(() => reject(new TapError(E.Timeout, late)), wait);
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
				const payload = await this.page(
					identity,
					IDS,
					ids[ids.length - 1],
					until
				);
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

	/**
	 * The forwarding terms a connected peer states on its terms page, the
	 * delta at least 40, or `undefined` when it states none. A call while a
	 * read of that peer waits shares its answer. Terms reads do not count
	 * toward the bound on concurrent asset list reads.
	 */
	terms(peer: Buffer): Promise<AssetForwardingTerms | undefined> {
		if (!Buffer.isBuffer(peer))
			return refuse(E.Invalid, 'expected a compressed peer public key');
		const identity = keys.parseCompressedPubKey(peer, 'asset discovery peer');
		const key = identity.toString('hex');
		const waiting = this.termsReads.get(key);
		if (waiting) return waiting;
		const read = this.page(
			identity,
			TERMS,
			undefined,
			performance.now() + TERMS_TIMEOUT_MS
		)
			.then((payload): AssetForwardingTerms | undefined => {
				// Replies match their request by peer and token alone: the
				// reply's own kind is checked here.
				if (
					payload[0] !== TERMS ||
					(payload.length !== HEADER && payload.length < TERMS_BYTES)
				)
					return refuse(E.Invalid, 'invalid peer forwarding terms page');
				if (payload.length === HEADER) return undefined;
				return {
					feeBaseMsat: payload.readUInt32BE(HEADER),
					feeProportionalMillionths: payload.readUInt32BE(HEADER + 4),
					cltvExpiryDelta: Math.max(payload.readUInt16BE(HEADER + 8), MIN_DELTA)
				};
			})
			.finally(() => this.termsReads.delete(key));
		this.termsReads.set(key, read);
		return read;
	}

	close(): void {
		this.closed = true;
		for (const wait of this.pending.values())
			wait.reject(new TapError(E.NotReady, 'asset discovery has closed'));
		this.pending.clear();
		this.transport.close();
	}
}
