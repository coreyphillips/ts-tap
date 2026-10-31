import { AssetTowerChildren } from './lightning-tower-children';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import { lightning, keys } from 'ts-tap';
import { BeignetPeerTransport } from './lightning';
import {
	AssetTowerSponsor,
	type NativeAssetTowerChildAncestry,
	NativeAssetTowerFeeSponsorship
} from './lightning-tower-sponsor';
export type { NativeAssetTowerFeeSponsorship } from './lightning-tower-sponsor';

/** Experimental asset-aware tower protocol over authenticated BOLT 8 peers. */
export const ASSET_TOWER_UPDATE = 55201;
export const ASSET_TOWER_ACK = 55203;
const types = [ASSET_TOWER_UPDATE, ASSET_TOWER_ACK];
const headerSize = 89;
// Version 2 accepted output-malleable 0x83 sponsorship. Only fixed-output
// templates qualify for sponsorship coverage under version 3.
const sponsorshipVersion = 3;
const childCustodyVersion = 4;
const hasChildCustody = (
	value: native.watchtower.IAuxiliaryJusticePackage
): boolean => {
	const children = (
		value as native.watchtower.IAuxiliaryJusticePackage & {
			childCustody?: readonly unknown[];
		}
	).childCustody;
	if (children !== undefined && !Array.isArray(children))
		throw new Error('Invalid asset child custody descriptors');
	return !!children?.length;
};
const backupVersion = (record: {
	requiresSponsorship?: boolean;
	requiresChildCustody?: boolean;
}): number =>
	record.requiresChildCustody
		? childCustodyVersion
		: record.requiresSponsorship
		? sponsorshipVersion
		: 1;
const chunkSize = 60000;
const maxBlob = 16 * 1024 * 1024 + 40;
const clientPrefix = 'asset-tower-client/v1/';
const serverPrefix = 'asset-tower-server/v1/';
const digest = (bytes: Buffer): Buffer => bitcoin.crypto.sha256(bytes);
const peerHex = (peer: Buffer): string => {
	if (!Buffer.isBuffer(peer) || peer.length !== 33)
		throw new Error('Invalid asset tower peer');
	keys.parseCompressedPubKey(peer);
	return peer.toString('hex');
};
const checkChain = (chain: Buffer): Buffer => {
	if (chain.length !== 32) throw new Error('Invalid asset tower chain hash');
	return Buffer.from(chain);
};
interface ClientRecord {
	version: 1;
	peer: string;
	channelId: string;
	revokedTxid: string;
	revokedTransaction: string;
	id: string;
	hint: string;
	blob: string;
	acked: boolean;
	requiresSponsorship?: boolean;
	requiresChildCustody?: boolean;
	sponsorshipMode?: 'all-anyonecanpay';
}
interface ServerRecord {
	version: 1;
	requiresSponsorship?: boolean;
	requiresChildCustody?: boolean;
	sponsorshipMode?: 'all-anyonecanpay';
	peer: string;
	id: string;
	hint: string;
	blob: string;
}
function validateServerRecord(value: unknown): ServerRecord {
	const record = value as ServerRecord;
	if (
		!record ||
		record.version !== 1 ||
		(record.requiresChildCustody !== undefined &&
			typeof record.requiresChildCustody !== 'boolean') ||
		(record.requiresChildCustody && !record.requiresSponsorship) ||
		(record.requiresSponsorship !== undefined &&
			typeof record.requiresSponsorship !== 'boolean') ||
		(record.requiresSponsorship &&
			record.sponsorshipMode !== 'all-anyonecanpay') ||
		(!record.requiresSponsorship && record.sponsorshipMode !== undefined) ||
		typeof record.peer !== 'string' ||
		!/^(02|03)[0-9a-f]{64}$/.test(record.peer) ||
		typeof record.id !== 'string' ||
		!/^[0-9a-f]{64}$/.test(record.id) ||
		typeof record.hint !== 'string' ||
		!/^[0-9a-f]{32}$/.test(record.hint) ||
		typeof record.blob !== 'string' ||
		record.blob.length < 80 ||
		record.blob.length > maxBlob * 2 ||
		record.blob.length % 2 ||
		!/^[0-9a-f]+$/.test(record.blob) ||
		digest(Buffer.from(record.blob, 'hex')).toString('hex') !== record.id
	)
		throw new Error('Corrupt durable asset tower backup');
	return record;
}
function validateClientRecord(value: unknown): ClientRecord {
	validateServerRecord(value);
	const record = value as ClientRecord;
	if (
		typeof record.channelId !== 'string' ||
		!/^[0-9a-f]{64}$/.test(record.channelId) ||
		typeof record.revokedTxid !== 'string' ||
		!/^[0-9a-f]{64}$/.test(record.revokedTxid) ||
		typeof record.revokedTransaction !== 'string' ||
		!/^[0-9a-f]+$/.test(record.revokedTransaction) ||
		record.revokedTransaction.length > 800000 ||
		typeof record.acked !== 'boolean'
	)
		throw new Error('Corrupt durable asset tower client record');
	const parent = bitcoin.Transaction.fromHex(record.revokedTransaction);
	if (
		parent.getId() !== record.revokedTxid ||
		native.watchtower.breachHintFromTxid(parent.getHash()).toString('hex') !==
			record.hint
	)
		throw new Error('Asset tower breach identity changed');
	return record;
}
interface Stream {
	requiresSponsorship: boolean;
	requiresChildCustody: boolean;
	peer: string;
	id: string;
	hint: string;
	bytes: Buffer;
	offset: number;
	expires: number;
}

export interface NativeAssetWatchtowerClientOptions {
	node: Pick<native.node.LightningNode, 'buildAuxiliaryJusticePackage'>;
	transport: lightning.RfqTransport;
	store: lightning.LightningStore;
	chainHash: Buffer;
	towers: readonly Buffer[];
	/** Explicitly entrust each tower with Bitcoin and asset signing authority for that revoked commitment's asset children. */
	allowRevokedChildCustody?: boolean;
	feeRates?: readonly number[];
	/** Retain the exact signed transactions and proof payloads for wallet recovery. */
	onPackage?(value: native.watchtower.IAuxiliaryJusticePackage): void;
	onError?(error: unknown): void;
}

/** Persists encrypted remedies before a native revocation handoff completes. */
export class NativeAssetWatchtowerClient {
	private readonly chain: Buffer;
	private readonly prefix: string;
	private readonly peers: string[];
	private readonly unsubscribe: () => void;
	private closed = false;
	private flushing?: Promise<void>;
	private timer?: ReturnType<typeof setInterval>;
	constructor(private readonly options: NativeAssetWatchtowerClientOptions) {
		this.chain = checkChain(options.chainHash);
		this.prefix = clientPrefix + this.chain.toString('hex') + '/';
		this.peers = [...new Set(options.towers.map(peerHex))];
		if (!this.peers.length)
			throw new Error('At least one asset tower is required');
		options.store.transaction((tx) => {
			for (const key of tx.keys(this.prefix)) {
				const record = validateClientRecord(JSON.parse(tx.get(key)!));
				if (
					record.requiresChildCustody &&
					options.allowRevokedChildCustody !== true
				)
					throw new Error(
						'Stored scoped child custody requires explicit client authorization'
					);
				const value = native.watchtower.decryptAuxiliaryJusticePackage(
					Buffer.from(record.blob, 'hex'),
					bitcoin.Transaction.fromHex(record.revokedTransaction)
				);
				if (hasChildCustody(value) !== !!record.requiresChildCustody)
					throw new Error(
						'Stored child custody capability differs from its encrypted package'
					);
			}
		});
		this.unsubscribe = options.transport.subscribe((message) => {
			if (
				this.closed ||
				message.type !== ASSET_TOWER_ACK ||
				message.payload.length !== 66 ||
				![1, sponsorshipVersion, childCustodyVersion].includes(
					message.payload[0]
				) ||
				!message.payload.subarray(1, 33).equals(this.chain)
			)
				return;
			const peer = peerHex(message.peer),
				id = message.payload.subarray(33, 65).toString('hex');
			if (!this.peers.includes(peer) || message.payload[65] !== 0) return;
			options.store.transaction((tx) => {
				for (const key of tx.keys(this.prefix + peer + '/')) {
					const record = validateClientRecord(JSON.parse(tx.get(key)!));
					if (record.id === id && message.payload[0] === backupVersion(record))
						tx.put(key, JSON.stringify({ ...record, acked: true }));
				}
			});
		});
	}
	backup(
		channelId: Buffer,
		revokedTransaction: Buffer,
		build?: (
			feeRates?: readonly number[]
		) => native.watchtower.IAuxiliaryJusticePackage
	): void {
		if (this.closed) throw new Error('Asset tower client is closed');
		if (!Buffer.isBuffer(channelId) || channelId.length !== 32)
			throw new Error('Invalid asset tower channel identity');
		const parent = bitcoin.Transaction.fromBuffer(revokedTransaction),
			hash = parent.getId();
		const pending = this.options.store.transaction((tx) =>
			this.peers.filter((peer) => {
				const raw = tx.get(`${this.prefix}${peer}/${hash}`);
				if (!raw) return true;
				const previous = validateClientRecord(JSON.parse(raw));
				if (
					previous.peer !== peer ||
					previous.revokedTxid !== hash ||
					previous.channelId !== channelId.toString('hex')
				)
					throw new Error('Asset tower backup identity changed');
				return false;
			})
		);
		if (!pending.length) return;
		let value = build
			? build(this.options.feeRates)
			: this.options.node.buildAuxiliaryJusticePackage(
					channelId,
					revokedTransaction,
					this.options.feeRates
			  );
		if (
			value.channelId !== channelId.toString('hex') ||
			bitcoin.Transaction.fromHex(value.revokedTransaction).getId() !== hash
		)
			throw new Error('Asset tower builder changed the breach identity');
		const requiresChildCustody = hasChildCustody(value);
		if (requiresChildCustody && this.options.allowRevokedChildCustody !== true)
			throw new Error(
				'Scoped child Bitcoin and asset custody requires explicit client authorization'
			);
		const ordinary = new Set(
			value.sweeps
				.filter((sweep) => !sweep.feeSponsorship)
				.flatMap((sweep) =>
					bitcoin.Transaction.fromHex(sweep.transaction).ins.map(
						(input) => input.index
					)
				)
		);
		const requiresSponsorship =
			requiresChildCustody ||
			value.sweeps.some(
				(sweep) =>
					!!sweep.feeSponsorship &&
					bitcoin.Transaction.fromHex(sweep.transaction).ins.some(
						(input) => !ordinary.has(input.index)
					)
			);
		// Legacy-capability backups contain only legacy-compatible remedies.
		// Optional sponsor templates would otherwise require a decoder upgrade
		// even when ordinary remedies already cover every original output.
		if (!requiresSponsorship)
			value = {
				...value,
				sweeps: value.sweeps.filter((sweep) => !sweep.feeSponsorship)
			};
		const blob = native.watchtower.encryptAuxiliaryJusticePackage(value),
			id = digest(blob).toString('hex');
		const hint = native.watchtower
			.breachHintFromTxid(parent.getHash())
			.toString('hex');
		this.options.store.transaction((tx) => {
			for (const peer of pending) {
				const key = `${this.prefix}${peer}/${hash}`;
				if (!tx.get(key))
					tx.put(
						key,
						JSON.stringify({
							version: 1,
							peer,
							channelId: channelId.toString('hex'),
							revokedTxid: hash,
							revokedTransaction: parent.toHex(),
							id,
							hint,
							blob: blob.toString('hex'),
							acked: false,
							requiresSponsorship,
							requiresChildCustody,
							sponsorshipMode: requiresSponsorship
								? 'all-anyonecanpay'
								: undefined
						} satisfies ClientRecord)
					);
			}
		});
		void this.flush().catch((error) => this.options.onError?.(error));
	}
	getHealth(): {
		peer: string;
		pending: number;
		acknowledged: number;
		scopedCustodyPending: number;
		scopedCustodyAcknowledged: number;
	}[] {
		return this.options.store.transaction((tx) =>
			this.peers.map((peer) => {
				const records = tx
					.keys(this.prefix + peer + '/')
					.map((key) => validateClientRecord(JSON.parse(tx.get(key)!)));
				return {
					peer,
					pending: records.filter((r) => !r.acked).length,
					acknowledged: records.filter((r) => r.acked).length,
					scopedCustodyPending: records.filter(
						(r) => r.requiresChildCustody && !r.acked
					).length,
					scopedCustodyAcknowledged: records.filter(
						(r) => r.requiresChildCustody && r.acked
					).length
				};
			})
		);
	}
	/** Restore exact proof payloads after the corresponding breach is observed. */
	recover(channelId: Buffer, revokedTxid: string): boolean {
		const record = this.options.store.transaction((tx) =>
			tx
				.keys(this.prefix)
				.map((key) => JSON.parse(tx.get(key)!) as ClientRecord)
				.find(
					(item) =>
						item.channelId === channelId.toString('hex') &&
						item.revokedTxid === revokedTxid
				)
		);
		if (!record) return false;
		const parent = bitcoin.Transaction.fromHex(record.revokedTransaction);
		this.options.onPackage?.(
			native.watchtower.decryptAuxiliaryJusticePackage(
				Buffer.from(record.blob, 'hex'),
				parent
			)
		);
		return true;
	}
	flush(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.flushing) return this.flushing;
		const run = async (): Promise<void> => {
			const records = this.options.store.transaction((tx) =>
				tx
					.keys(this.prefix)
					.map((key) => JSON.parse(tx.get(key)!) as ClientRecord)
					.filter((r) => !r.acked && this.peers.includes(r.peer))
			);
			for (const record of records) {
				if (this.closed) return;
				const blob = Buffer.from(record.blob, 'hex');
				if (blob.length > maxBlob || digest(blob).toString('hex') !== record.id)
					throw new Error('Corrupt asset tower backup');
				for (let offset = 0; offset < blob.length; offset += chunkSize) {
					if (this.closed) return;
					const header = Buffer.alloc(headerSize);
					header[0] = backupVersion(record);
					this.chain.copy(header, 1);
					Buffer.from(record.id, 'hex').copy(header, 33);
					Buffer.from(record.hint, 'hex').copy(header, 65);
					header.writeUInt32BE(blob.length, 81);
					header.writeUInt32BE(offset, 85);
					await this.options.transport.send({
						peer: Buffer.from(record.peer, 'hex'),
						type: ASSET_TOWER_UPDATE,
						payload: Buffer.concat([
							header,
							blob.subarray(offset, offset + chunkSize)
						])
					});
				}
			}
		};
		this.flushing = run().finally(() => {
			this.flushing = undefined;
		});
		return this.flushing;
	}
	watch(intervalMs = 10000): void {
		if (this.closed || !Number.isSafeInteger(intervalMs) || intervalMs < 1000)
			throw new Error('Invalid asset tower polling interval');
		if (this.timer) return;
		const run = (): void => {
			void this.flush().catch((error) => this.options.onError?.(error));
		};
		this.timer = setInterval(run, intervalMs);
		this.timer.unref?.();
		run();
	}
	close(): void {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.unsubscribe();
	}
}

export interface NativeAssetWatchtowerChain {
	height(): Promise<number>;
	/** Enables efficient same-tip polling while still detecting reorganizations. */
	blockHash?(height: number): Promise<string>;
	blockTransactions(height: number): Promise<readonly Buffer[]>;
	/** Required for scoped child custody, including authenticated external fee prevouts. */
	getTransaction?(txid: string): Promise<Buffer | undefined>;
	isUnspent(txid: string, index: number): Promise<boolean>;
	broadcast(transaction: Buffer): Promise<unknown>;
}
export interface NativeAssetWatchtowerServerOptions {
	transport: lightning.RfqTransport;
	store: lightning.LightningStore;
	chainHash: Buffer;
	/** Explicit authenticated client policy. */
	acceptClient(peer: Buffer): boolean;
	chain: NativeAssetWatchtowerChain;
	/** First block scanned on a new store. Persisted cursors survive restart. */
	startHeight: number;
	maxClientBytes?: number;
	maxPendingBytes?: number;
	/** Explicit Bitcoin fee budget for sponsor-ready first-level asset remedies. */
	feeSponsorship?: NativeAssetTowerFeeSponsorship;
	/** Accept explicitly delegated custody of one revoked commitment's asset-bearing children. */
	allowRevokedChildCustody?: boolean;
	onError?(error: unknown): void;
}

/** External tower with encrypted durable storage and offline breach broadcast. */
export class NativeAssetWatchtowerServer {
	private readonly chain: Buffer;
	private readonly prefix: string;
	private readonly streams = new Map<string, Stream>();
	private readonly sponsor?: AssetTowerSponsor;
	private readonly children?: AssetTowerChildren;
	private readonly unsubscribe: () => void;
	private closed = false;
	private polling?: Promise<void>;
	private timer?: ReturnType<typeof setInterval>;
	constructor(private readonly options: NativeAssetWatchtowerServerOptions) {
		this.chain = checkChain(options.chainHash);
		this.prefix = serverPrefix + this.chain.toString('hex') + '/';
		if (
			(options.feeSponsorship?.fundingProvider.supportsFixedOutputFees?.() ===
				true ||
				options.store.transaction(
					(tx) => tx.keys(this.prefix + 'sponsorship/action/').length
				) > 0) &&
			typeof options.chain.blockHash !== 'function'
		)
			throw new Error(
				'Automatic tower fee preparation requires canonical block hashes'
			);
		if (options.feeSponsorship)
			this.sponsor = new AssetTowerSponsor(
				options.feeSponsorship,
				options.store,
				this.prefix + 'sponsorship/',
				() => this.closed
			);

		if (options.allowRevokedChildCustody === true) {
			if (
				!this.sponsor ||
				options.feeSponsorship?.fundingProvider.supportsFixedOutputFees?.() !==
					true ||
				typeof options.chain.getTransaction !== 'function'
			)
				throw new Error(
					'Scoped child custody requires bounded sponsorship and authenticated transaction lookups'
				);
			this.children = new AssetTowerChildren({
				store: options.store,
				prefix: this.prefix + 'children/',
				chain: {
					...options.chain,
					getTransaction: (txid) => options.chain.getTransaction!(txid),
					isUnspent: (txid, index) => options.chain.isUnspent(txid, index),
					broadcast: (transaction) => options.chain.broadcast(transaction)
				},
				sponsor: this.sponsor,
				closed: () => this.closed,
				maxClientBytes: options.maxClientBytes ?? 256 * 1024 * 1024,
				backups: (parentHash) =>
					options.store.transaction((tx) => {
						const hint = native.watchtower
							.breachHintFromTxid(parentHash)
							.toString('hex');
						return tx.keys(`${this.prefix}hint/${hint}/`).flatMap((index) => {
							const key = tx.get(index)!,
								record = validateServerRecord(JSON.parse(tx.get(key)!));
							return record.requiresChildCustody
								? [{ key, peer: record.peer, blob: record.blob }]
								: [];
						});
					})
			});
		}
		for (const quota of [options.maxClientBytes, options.maxPendingBytes])
			if (quota !== undefined && (!Number.isSafeInteger(quota) || quota < 1))
				throw new Error('Invalid asset tower storage quota');
		if (!Number.isSafeInteger(options.startHeight) || options.startHeight < 0)
			throw new Error('Invalid asset tower scan height');
		options.store.transaction((tx) => {
			if (tx.get(this.prefix + 'hint-index')) return;
			const backups = tx.keys(this.prefix + 'backup/');
			if (!backups.length) return;
			for (const key of backups) {
				const record = validateServerRecord(JSON.parse(tx.get(key)!));
				tx.put(
					`${this.prefix}hint/${record.hint}/${record.peer}/${record.id}`,
					key
				);
			}
			tx.put(this.prefix + 'hint-index', '1');
		});
		const retained = options.store.transaction((tx) =>
			tx
				.keys(this.prefix + 'backup/')
				.map((key) => validateServerRecord(JSON.parse(tx.get(key)!)))
		);
		if (
			retained.some((record) => record.requiresChildCustody) &&
			options.allowRevokedChildCustody !== true
		)
			throw new Error('Stored backups require scoped child custody support');
		if (!this.sponsor && retained.some((record) => record.requiresSponsorship))
			throw new Error('Stored asset tower backups require fee sponsorship');
		this.unsubscribe = options.transport.subscribe((message) => {
			if (message.type !== ASSET_TOWER_UPDATE || this.closed) return;
			try {
				this.receive(message);
			} catch (error) {
				options.onError?.(error);
			}
		});
	}
	private acknowledge(
		peer: Buffer,
		id: Buffer,
		sponsored: boolean,
		childCustody: boolean
	): void {
		void Promise.resolve(
			this.options.transport.send({
				peer,
				type: ASSET_TOWER_ACK,
				payload: Buffer.concat([
					Buffer.from([
						backupVersion({
							requiresSponsorship: sponsored,
							requiresChildCustody: childCustody
						})
					]),
					this.chain,
					id,
					Buffer.from([0])
				])
			})
		).catch((error) => this.options.onError?.(error));
	}
	private receive(message: lightning.PeerMessage): void {
		const { payload, peer } = message;
		if (this.options.acceptClient(Buffer.from(peer)) !== true)
			throw new Error('Asset tower client is not authorized');
		if (
			payload.length <= headerSize ||
			payload.length > headerSize + chunkSize ||
			![1, sponsorshipVersion, childCustodyVersion].includes(payload[0]) ||
			!payload.subarray(1, 33).equals(this.chain)
		)
			throw new Error('Invalid asset tower frame');
		const requiresChildCustody = payload[0] === childCustodyVersion;
		const requiresSponsorship =
			requiresChildCustody || payload[0] === sponsorshipVersion;
		if (requiresChildCustody && this.options.allowRevokedChildCustody !== true)
			throw new Error('Asset tower scoped child custody is unavailable');
		if (requiresSponsorship && !this.sponsor)
			throw new Error('Asset tower fee sponsorship is unavailable');
		const sender = peerHex(peer),
			id = payload.subarray(33, 65).toString('hex'),
			hint = payload.subarray(65, 81).toString('hex');
		const size = payload.readUInt32BE(81),
			offset = payload.readUInt32BE(85),
			bytes = payload.subarray(headerSize);
		if (size < 40 || size > maxBlob || offset + bytes.length > size)
			throw new Error('Invalid asset tower frame size');
		const key = `${this.prefix}backup/${sender}/${id}`;
		const existing = this.options.store.transaction((tx) => tx.get(key));
		if (existing) {
			const stored = validateServerRecord(JSON.parse(existing));
			if (
				stored.peer !== sender ||
				stored.id !== id ||
				stored.hint !== hint ||
				stored.blob.length !== size * 2 ||
				!!stored.requiresSponsorship !== requiresSponsorship ||
				!!stored.requiresChildCustody !== requiresChildCustody
			)
				throw new Error('Conflicting asset tower backup');
			this.acknowledge(
				peer,
				Buffer.from(id, 'hex'),
				requiresSponsorship,
				requiresChildCustody
			);
			return;
		}
		for (const [streamKey, stream] of this.streams)
			if (stream.expires <= Date.now()) this.streams.delete(streamKey);
		let stream = this.streams.get(key);
		if (!stream) {
			if (offset !== 0)
				throw new Error('Asset tower stream must start at zero');
			const used = [...this.streams.values()].reduce(
				(total, s) => total + s.bytes.length,
				0
			);
			if (
				this.streams.size >= 32 ||
				used + size > (this.options.maxPendingBytes ?? 64 * 1024 * 1024)
			)
				throw new Error('Asset tower stream capacity exhausted');
			stream = {
				requiresSponsorship,
				requiresChildCustody,
				peer: sender,
				id,
				hint,
				bytes: Buffer.alloc(size),
				offset: 0,
				expires: Date.now() + 30000
			};
			this.streams.set(key, stream);
		}
		if (
			stream.hint !== hint ||
			stream.bytes.length !== size ||
			stream.requiresSponsorship !== requiresSponsorship ||
			stream.requiresChildCustody !== requiresChildCustody
		) {
			this.streams.delete(key);
			throw new Error('Asset tower stream changed');
		}
		if (
			offset < stream.offset &&
			offset + bytes.length <= stream.offset &&
			stream.bytes.subarray(offset, offset + bytes.length).equals(bytes)
		)
			return;
		if (offset !== stream.offset) {
			this.streams.delete(key);
			throw new Error('Asset tower stream is out of order');
		}
		bytes.copy(stream.bytes, offset);
		stream.offset += bytes.length;
		if (stream.offset !== size) return;
		this.streams.delete(key);
		if (digest(stream.bytes).toString('hex') !== id)
			throw new Error('Asset tower ciphertext hash differs');
		const record: ServerRecord = {
			version: 1,
			requiresSponsorship,
			requiresChildCustody,
			sponsorshipMode: requiresSponsorship ? 'all-anyonecanpay' : undefined,
			peer: sender,
			id,
			hint,
			blob: stream.bytes.toString('hex')
		};
		this.options.store.transaction((tx) => {
			const storedBytes = tx
				.keys(`${this.prefix}backup/${sender}/`)
				.reduce(
					(n, k) =>
						n + (JSON.parse(tx.get(k)!) as ServerRecord).blob.length / 2,
					0
				);
			if (
				storedBytes + size >
				(this.options.maxClientBytes ?? 256 * 1024 * 1024)
			)
				throw new Error('Asset tower client storage capacity exhausted');
			tx.put(key, JSON.stringify(record));
			tx.put(`${this.prefix}hint/${hint}/${sender}/${id}`, key);
			tx.put(this.prefix + 'hint-index', '1');
			const generation = BigInt(tx.get(this.prefix + 'generation') ?? '0');
			tx.put(this.prefix + 'generation', (generation + 1n).toString());
		});
		this.acknowledge(
			peer,
			Buffer.from(id, 'hex'),
			requiresSponsorship,
			requiresChildCustody
		);
	}
	/** May also be called by a full node's mempool notification feed. */
	async observe(transaction: Buffer, confirmations = 0): Promise<string[]> {
		return this.observeTransaction(transaction, confirmations);
	}
	private async observeTransaction(
		transaction: Buffer,
		confirmations: number,
		confirmation?: NativeAssetTowerChildAncestry['confirmation']
	): Promise<string[]> {
		if (this.closed) return [];
		if (!Number.isSafeInteger(confirmations) || confirmations < 0)
			throw new Error('Invalid breach confirmation depth');
		const parent = bitcoin.Transaction.fromBuffer(transaction),
			hint = native.watchtower
				.breachHintFromTxid(parent.getHash())
				.toString('hex');
		const records = this.options.store.transaction((tx) =>
			tx
				.keys(`${this.prefix}hint/${hint}/`)
				.map((k) => validateServerRecord(JSON.parse(tx.get(tx.get(k)!)!)))
				.filter((r) => r.hint === hint)
		);
		const sent: string[] = [];
		for (const record of records) {
			let value: native.watchtower.IAuxiliaryJusticePackage;
			try {
				value = native.watchtower.decryptAuxiliaryJusticePackage(
					Buffer.from(record.blob, 'hex'),
					parent
				);
			} catch {
				continue;
			}
			if (hasChildCustody(value) !== !!record.requiresChildCustody)
				throw new Error(
					'Observed asset package differs from its acknowledged child custody capability'
				);
			// Try cheap aggregate remedies first, then independent alternatives and fee bumps.
			for (const sweep of value.sweeps) {
				if (this.closed) return sent;
				if (confirmations < sweep.csvDelay) continue;
				let tx = bitcoin.Transaction.fromHex(sweep.transaction);
				const available = await Promise.all(
					tx.ins.map((input) =>
						this.options.chain.isUnspent(parent.getId(), input.index)
					)
				);
				if (this.closed) return sent;
				if (available.some((v) => !v)) continue;
				try {
					if (sweep.feeSponsorship) {
						if (!this.sponsor) continue;
						const sponsored = await this.sponsor.prepare(parent, sweep, () =>
							this.options.chain.isUnspent(parent.getId(), tx.ins[0].index)
						);
						if (!sponsored || this.closed) continue;
						tx = bitcoin.Transaction.fromBuffer(sponsored);
					}
					if (this.closed) return sent;
					await this.options.chain.broadcast(tx.toBuffer());
					sent.push(tx.getId());
				} catch (error) {
					this.options.store.transaction((store) => {
						const key = this.prefix + 'retry-generation';
						store.put(key, (BigInt(store.get(key) ?? '0') + 1n).toString());
					});
					if (
						!(
							error &&
							typeof error === 'object' &&
							'code' in error &&
							error.code === 'FEE_PREPARATION_PENDING'
						)
					)
						this.options.onError?.(error);
				}
			}
		}
		try {
			sent.push(
				...((await this.children?.observe(parent, confirmation)) ?? [])
			);
		} catch (error) {
			this.childRetry(error);
		}
		return sent;
	}
	private childRetry(error: unknown): void {
		this.options.store.transaction((tx) => {
			const key = this.prefix + 'retry-generation';
			tx.put(key, (BigInt(tx.get(key) ?? '0') + 1n).toString());
		});
		if (
			!(
				error &&
				typeof error === 'object' &&
				'code' in error &&
				error.code === 'FEE_PREPARATION_PENDING'
			)
		)
			this.options.onError?.(error);
	}
	private async retireFinalizedFees(): Promise<void> {
		if (!this.sponsor || !this.options.chain.blockHash) return;
		const chain = this.options.chain;
		await this.sponsor.retireFinalized(async (resolution) => {
			const tip = await chain.height();
			if (
				!Number.isSafeInteger(tip) ||
				tip - resolution.height < native.chain.IRREVOCABLE_DEPTH
			)
				return false;
			const tipHash = await chain.blockHash!(tip);
			if (
				!/^[0-9a-f]{64}$/i.test(tipHash) ||
				(await chain.blockHash!(resolution.height)) !== resolution.blockHash
			)
				return false;
			const exact = Buffer.from(resolution.transaction, 'hex');
			if (
				!(await chain.blockTransactions(resolution.height)).some((raw) =>
					raw.equals(exact)
				)
			)
				return false;
			return (
				!this.closed &&
				(await chain.blockHash!(resolution.height)) === resolution.blockHash &&
				(await chain.blockHash!(tip)) === tipHash &&
				(await chain.height()) >= tip
			);
		});
	}
	poll(): Promise<void> {
		if (this.closed) return Promise.resolve();
		if (this.polling) return this.polling;
		const run = async (): Promise<void> => {
			await this.sponsor?.renew();
			try {
				await this.children?.replay();
			} catch (error) {
				this.childRetry(error);
			}
			const tip = await this.options.chain.height();
			if (this.closed) return;
			if (!Number.isSafeInteger(tip) || tip < 0)
				throw new Error('Invalid asset tower chain height');
			const retryKey = this.prefix + 'retry-generation';
			const retryGeneration = this.options.store.transaction((tx) =>
				tx.get(retryKey)
			);
			const cursorKey = this.prefix + 'cursor';
			const cursor = this.options.store.transaction((tx) =>
				Number(tx.get(cursorKey) ?? this.options.startHeight)
			);
			if (!Number.isSafeInteger(cursor) || cursor < this.options.startHeight)
				throw new Error('Corrupt asset tower block cursor');
			const checkpoint = this.options.store.transaction((tx) =>
				tx.get(this.prefix + 'checkpoint')
			);
			const generation = this.options.store.transaction(
				(tx) => tx.get(this.prefix + 'generation') ?? '0'
			);
			const scannedGeneration = this.options.store.transaction((tx) =>
				tx.get(this.prefix + 'scanned-generation')
			);
			const tipHash = this.options.chain.blockHash
				? await this.options.chain.blockHash(tip)
				: undefined;
			if (tipHash !== undefined && !/^[0-9a-f]{64}$/i.test(tipHash))
				throw new Error('Invalid asset tower block hash');
			await this.retireFinalizedFees();
			if (this.closed) return;
			if (
				tipHash &&
				!retryGeneration &&
				checkpoint === `${tip}:${tipHash}` &&
				cursor === tip + 1 &&
				generation === scannedGeneration
			)
				return;
			let reorganized = false;
			if (checkpoint && this.options.chain.blockHash) {
				const parts = /^(\d+):([0-9a-f]{64})$/i.exec(checkpoint);
				if (!parts || !Number.isSafeInteger(Number(parts[1])))
					throw new Error('Corrupt asset tower block checkpoint');
				reorganized =
					Number(parts[1]) > tip ||
					(await this.options.chain.blockHash(Number(parts[1]))) !== parts[2];
			}
			// Replay recent blocks after restart and reorg; accepted remedies are idempotent.
			for (
				let height = Math.max(
					this.options.startHeight,
					reorganized || retryGeneration || generation !== scannedGeneration
						? this.options.startHeight
						: Math.min(cursor, tip) - 144
				);
				height <= tip;
				height++
			) {
				if (this.closed) return;
				const observedHash =
					this.children && this.options.chain.blockHash
						? await this.options.chain.blockHash(height)
						: undefined;
				if (observedHash && !/^[0-9a-f]{64}$/i.test(observedHash))
					throw new Error('Invalid asset tower observation block hash');
				for (const transaction of await this.options.chain.blockTransactions(
					height
				)) {
					const transactionId =
						bitcoin.Transaction.fromBuffer(transaction).getId();
					await this.observeTransaction(
						transaction,
						tip - height + 1,
						observedHash
							? {
									height,
									blockHash: observedHash,
									isCurrent: async (): Promise<boolean> => {
										const chain = this.options.chain;
										if (
											this.closed ||
											(await chain.height()) < height ||
											(await chain.blockHash!(height)) !== observedHash
										)
											return false;
										const matches = (
											await chain.blockTransactions(height)
										).some(
											(raw) =>
												bitcoin.Transaction.fromBuffer(raw).getId() ===
												transactionId
										);
										return (
											matches &&
											!this.closed &&
											(await chain.blockHash!(height)) === observedHash &&
											!this.closed
										);
									}
							  }
							: undefined
					);
					if (this.closed) return;
					if (
						this.sponsor &&
						this.options.chain.blockHash &&
						tip - height >= native.chain.IRREVOCABLE_DEPTH
					) {
						const decoded = bitcoin.Transaction.fromBuffer(transaction);
						if (this.sponsor.hasSourceSpend(decoded)) {
							const blockHash = await this.options.chain.blockHash(height);
							if (!/^[0-9a-f]{64}$/i.test(blockHash))
								throw new Error('Invalid asset tower resolution block hash');
							if (this.closed) return;
							this.sponsor.noteConfirmedSpend(decoded, height, blockHash);
						}
					}
				}
				if (this.closed) return;
				this.options.store.transaction((tx) =>
					tx.put(cursorKey, String(height + 1))
				);
			}
			await this.retireFinalizedFees();
			if (this.closed) return;
			this.options.store.transaction((tx) => {
				if (tx.get(retryKey) === retryGeneration) tx.remove(retryKey);
			});
			if (tipHash) {
				this.options.store.transaction((tx) => {
					tx.put(this.prefix + 'checkpoint', `${tip}:${tipHash}`);
					tx.put(this.prefix + 'scanned-generation', generation);
				});
			}
		};
		this.polling = run().finally(() => {
			this.polling = undefined;
		});
		return this.polling;
	}
	watch(intervalMs = 10000): void {
		if (this.closed || !Number.isSafeInteger(intervalMs) || intervalMs < 1000)
			throw new Error('Invalid asset tower polling interval');
		if (this.timer) return;
		const run = (): void => {
			void this.poll().catch((error) => this.options.onError?.(error));
		};
		this.timer = setInterval(run, intervalMs);
		this.timer.unref?.();
		run();
	}
	close(): void {
		this.closed = true;
		if (this.timer) clearInterval(this.timer);
		this.streams.clear();
		this.unsubscribe();
	}
}

/** A transport may be shared by the client and server on the same native node. */
export const createAssetWatchtowerTransport = (
	node: native.node.LightningNode
): BeignetPeerTransport => new BeignetPeerTransport(node, types);
