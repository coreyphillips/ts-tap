/**
 * Gate 1: two Beignet nodes carry Taproot Asset channels on Bitcoin regtest,
 * through the host object of `@ts-tap/beignet/lightning`.
 *
 * Mint, open, pay both ways, restart both nodes in the middle, close
 * cooperatively, force close a second channel with an HTLC in flight, sweep,
 * have tapd verify every proof, and punish a revoked commitment on a third.
 * The second channel is of a grouped asset, minted with a group key as a
 * stablecoin is: tapd verifies the grouped proofs after its force close.
 *
 * Run it with `npm run regtest:lightning`. The engine is the one
 * `scripts/regtest-lightning.sh` puts in place: the tarball named in
 * BEIGNET_ENGINE_TARBALL, or the installed one. An engine that states no
 * asset channel contract ends the run at the capability check.
 */
import assert from 'assert/strict';
import net from 'net';
import { createHash, randomBytes } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic, type Wallet } from 'beignet';
import * as native from 'beignet/lightning';
import { address, networks } from 'bitcoinjs-lib';
import { asset, proof, tapgarden } from 'ts-tap';
import { unwrap, type BeignetAdapter } from '@ts-tap/beignet';
import {
	assetLightningSupport,
	createAssetLightningHost,
	lightningStore,
	type AssetLightningHost,
	type AssetLightningHostOptions,
	type LightningStoreBackend
} from '@ts-tap/beignet/lightning';
import {
	bitcoin,
	configureTapd,
	connectAdapter,
	makeWallet,
	mine,
	tapd
} from './helpers';

type Service = ReturnType<AssetLightningHost['start']>;

/** A channel of the engine, as far as this example looks into one. */
interface RawChannel {
	getFullState(): {
		htlcs: Map<string, { auxiliaryAmount?: bigint; state: unknown }>;
		needsCommitment?: boolean;
	};
	isAwaitingRemoteRevocation(): boolean;
	getSigner(): unknown;
	prepareForceClose(signer: unknown): {
		ok?: boolean;
		error?: string;
		commitmentTx?: Buffer;
	};
}

/**
 * What the example asks of the engine's node. Written out here because the
 * example must type-check against an engine that has no asset channels yet.
 */
interface EngineNode {
	getNodeId(): string;
	getAuxiliaryHtlcMode(peerPubkey: string): 'fixed' | 'legacy';
	getCurrentBlockHeight(): number;
	listen(port: number, host?: string): Promise<void>;
	connectPeer(
		pubkey: string,
		host?: string,
		port?: number,
		transport?: unknown,
		options?: { timeoutMs?: number }
	): Promise<void>;
	listPeers(): { pubkey: string }[];
	on(
		event: string,
		listener: (error: { code: string; message: string }) => void
	): void;
	destroy(): void;
	getAuxiliaryChannelInfo(
		channelId: Buffer
	): { state: unknown; localAssetBalance: bigint } | undefined;
	getRawChannel(channelId: Buffer): RawChannel | undefined;
	createInvoice(request: Record<string, unknown>): unknown;
	listHoldInvoices(): { paymentHash: string; state: string }[];
	/** Hands over the preimage of an HTLC a hold invoice holds. */
	settleHeldHtlc(paymentHash: Buffer, preimage?: Buffer): boolean;
	/** Gives up what a hold invoice holds. */
	cancelHoldInvoice(paymentHash: Buffer): unknown;
}

/** The engine's database, as far as the rows of this entry need it. */
interface EngineStorage {
	open(): void;
	loadMetadata(key: string): string | null;
	saveMetadata(key: string, value: string): void;
	deleteMetadata(key: string): void;
	loadMetadataByPrefix(prefix: string): { key: string; value: string }[];
	transaction<T>(fn: () => T): T;
}

/** What a run with a peer that is not one of its own hosts changes of a host. */
export interface HostExtras {
	host?: Pick<
		AssetLightningHostOptions,
		'allowLegacyHtlcSignatures' | 'legacyCsvDelay'
	>;
	/** Whether a channel a peer proposes is taken, by the peer's key. */
	accepts?: (peerPubkey: string) => boolean;
}

export interface Host {
	extra: HostExtras;
	name: string;
	mnemonic: string;
	wallet: Wallet;
	database: string;
	node: EngineNode;
	adapter: BeignetAdapter;
	host: AssetLightningHost;
	service: Service;
	destination: Buffer;
	listeningPort?: number;
}

const UNITS = 5000n;
const GROUPED_UNITS = 2000n;
/** How a quote and an invoice name what is paid: an asset of no group by its ID, a grouped one by its group. */
type Named = { assetId: Buffer } | { groupKey: Buffer };
const CHANNEL_UNITS = 1000n;
export const hosts: Host[] = [];
const errors: string[] = [];

const delay = (milliseconds: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, milliseconds));
export const until = async (
	label: string,
	probe: () => boolean | Promise<boolean>,
	milliseconds = 120000,
	/** What to say of the state when the wait ran out. */
	say?: () => string
): Promise<void> => {
	const deadline = Date.now() + milliseconds;
	let last: unknown;
	while (Date.now() < deadline) {
		try {
			if (await probe()) return;
		} catch (error) {
			last = error;
		}
		await delay(250);
	}
	throw new Error(
		`${label} timed out. ${last instanceof Error ? last.message : ''} ${errors
			.slice(-6)
			.join('; ')}${say ? `\n${say()}` : ''}`
	);
};
const freePort = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const port = (server.address() as net.AddressInfo).port;
			server.close((error) => (error ? reject(error) : resolve(port)));
		});
	});
const noted =
	(name: string) =>
	(error: unknown): void => {
		const message = `${name}: ${
			error instanceof Error ? error.message : String(error)
		}`;
		errors.push(message);
		console.error(message);
	};
const nodeKey = (host: Host): Buffer =>
	Buffer.from(host.node.getNodeId(), 'hex');
export const mempoolHas = async (txid: string): Promise<boolean> =>
	(await bitcoin<string[]>('getrawmempool')).includes(txid);

/**
 * The rows of this entry in the node's own database, under a namespace of
 * their own, as an extension of the engine holds them. One transaction is
 * one transaction of the database, and none is opened inside another.
 */
const backendOf = (storage: EngineStorage): LightningStoreBackend => {
	const space = 'x/ts-tap/';
	let open = false;
	return {
		get: (key) => storage.loadMetadata(space + key),
		set: (key, value) => storage.saveMetadata(space + key, value),
		delete: (key) => storage.deleteMetadata(space + key),
		list: (prefix) =>
			storage.loadMetadataByPrefix(space + prefix).map((row) => ({
				key: row.key.slice(space.length),
				value: row.value
			})),
		transaction: <T>(fn: () => T): T => {
			if (open) throw new Error('storage transactions do not nest');
			open = true;
			try {
				return storage.transaction(fn);
			} finally {
				open = false;
			}
		}
	};
};

/** The history of an asset a peer funds a channel with, from whoever of the two holds it. */
const provenance = async (p: proof.Proof): Promise<proof.File> => {
	const outpoint = proof.proofOutPoint(p);
	const point = `${Buffer.from(outpoint.hash).reverse().toString('hex')}:${
		outpoint.index
	}`;
	for (const host of hosts) {
		const bytes = await host.adapter.stores.proofs.getProofFile(
			asset.assetId(p.asset).toString('hex'),
			p.asset.scriptKey.toString('hex'),
			point
		);
		if (bytes) return proof.decodeFile(bytes);
	}
	throw new Error('The peer funding input provenance is unavailable');
};

/**
 * Builds the node of a wallet over its database, with the asset Lightning
 * host attached, and starts the service. Called again over the same
 * database, wallet and asset stores, it is a restart.
 */
export const startHost = async (
	name: string,
	mnemonic: string,
	wallet: Wallet,
	database: string,
	kept?: Pick<BeignetAdapter, 'stores' | 'keyIndexes'>,
	extra: HostExtras = {}
): Promise<Host> => {
	const storage = new native.storage.SqliteStorage(database);
	storage.open();
	// With the universe of the regtest tapd as proof courier and as the
	// place a mint is published to: tapd verifies a proof only of an asset
	// whose issuance it knows.
	const adapter = connectAdapter(wallet, kept?.stores, kept?.keyIndexes);
	const host = createAssetLightningHost({
		store: lightningStore(
			backendOf(storage as unknown as EngineStorage),
			'tap/ln/'
		),
		hrp: 'taprt',
		// An engine that offers no fixed HTLC outputs opens a channel only
		// with a peer the wallet allows the tapd form of HTLC signatures
		// for. That is asked for by name (LIGHTNING_REGTEST_LEGACY_HTLC=1),
		// so that a run without it shows whether the engine offers its own
		// form, and stops at the first open when it does not.
		...(process.env.LIGHTNING_REGTEST_LEGACY_HTLC === '1'
			? { allowLegacyHtlcSignatures: (): boolean => true }
			: {}),
		...extra.host,
		fixedOutputFees: {
			storage,
			maxFeeSatoshis: 10_000n,
			maxTotalFeeSatoshis: 1_000_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4
		},
		onError: noted(name)
	});
	const destination = address.toOutputScript(
		await wallet.getAddress(),
		networks.regtest
	);
	// The configuration of a node with asset channels. It is not typed by an
	// engine that has none, so it is handed over as it is.
	const FundingProvider = native.wallet
		.WalletFundingProvider as unknown as new (
		source: Wallet,
		options: Record<string, unknown>
	) => unknown;
	const fundingProvider = new FundingProvider(wallet, {
		fixedOutputFees: host.attachment.fixedOutputFees
	});
	const config: Record<string, unknown> = {
		network: native.invoice.Network.REGTEST,
		chainHashes: [native.channel.REGTEST_CHAIN_HASH],
		storage,
		chainBackend: new native.chain.ElectrumBackend(wallet.electrum),
		fundingProvider,
		enableNetworking: true,
		preferTaproot: true,
		auxiliaryChannels: host.attachment.auxiliaryChannels,
		sweepDestinationScript: destination,
		forwardingFeeBaseMsat: 0,
		forwardingFeePropMillionths: 0,
		forwardingCltvDelta: 40
	};
	const node = native.node.LightningNode.fromMnemonic(
		mnemonic,
		config as never
	) as unknown as EngineNode;
	node.on('node:error', (error) => {
		if (error.code !== 'NO_ROUTING_HINTS')
			noted(name)(new Error(`${error.code}: ${error.message}`));
	});
	host.attachment.bind(node);
	await until(
		`${name} chain initialization`,
		() => node.getCurrentBlockHeight() > 0
	);
	const service = host.start(adapter, {
		fetchProvenance: provenance,
		acceptIncoming: (proposal) =>
			(extra.accepts?.(proposal.peer.toString('hex')) ??
				hosts.some(
					(other) => other.node.getNodeId() === proposal.peer.toString('hex')
				)) &&
			proposal.assets.every((balance) => balance.amount <= CHANNEL_UNITS),
		onError: noted(name)
	});
	await service.resume();
	return {
		name,
		mnemonic,
		wallet,
		database,
		node,
		adapter,
		host,
		service,
		destination,
		extra
	};
};
export const stopHost = (host: Host): void => {
	host.host.close();
	host.node.destroy();
};
export const restart = async (host: Host): Promise<Host> => {
	stopHost(host);
	return startHost(
		host.name,
		host.mnemonic,
		host.wallet,
		host.database,
		{ stores: host.adapter.stores, keyIndexes: host.adapter.keyIndexes },
		host.extra
	);
};
const connect = async (left: Host, right: Host): Promise<void> => {
	const port = right.listeningPort ?? (await freePort());
	if (right.listeningPort === undefined) {
		await right.node.listen(port, '127.0.0.1');
		right.listeningPort = port;
	}
	if (
		left.node.listPeers().some((peer) => peer.pubkey === right.node.getNodeId())
	)
		return;
	await left.node.connectPeer(
		right.node.getNodeId(),
		'127.0.0.1',
		port,
		undefined,
		{ timeoutMs: 15000 }
	);
};

export const assetBalance = async (host: Host, id: Buffer): Promise<bigint> =>
	(await host.adapter.freighter.listBalances()).find(
		(balance) => balance.assetId === id.toString('hex')
	)?.balance ?? 0n;
export const view = (
	host: Host,
	channelId: Buffer
): ReturnType<Service['channels']>[number] | undefined =>
	host.service
		.channels()
		.find((channel) => channel.channelId?.equals(channelId));
export const normal = (host: Host, channelId: Buffer): boolean =>
	host.node.getAuxiliaryChannelInfo(channelId)?.state ===
	native.channel.ChannelState.NORMAL;

/**
 * tapd verifies the proof file of every unspent record of the asset the
 * host has, and the count of the host's own is returned. The others are
 * the proofs it keeps without owning what they prove: a channel's funding
 * output, and the peer's output of a close.
 */
const verifiedByTapd = async (host: Host, id: Buffer): Promise<number> => {
	let checked = 0;
	for (const record of await host.adapter.freighter.listAssets()) {
		if (record.assetId !== id.toString('hex') || record.spent) continue;
		const file = await host.adapter.freighter.exportProof(
			id,
			Buffer.from(record.scriptKey, 'hex'),
			record.anchorOutPoint
		);
		const { valid } = await tapd<{ valid: boolean }>(
			'/v1/taproot-assets/proofs/verify',
			{ raw_proof_file: file.toString('hex') }
		);
		assert.equal(
			valid,
			true,
			`tapd refused the proof of ${record.anchorOutPoint} held by ${host.name}`
		);
		if (!record.watchOnly) checked++;
		if (process.env.LIGHTNING_REGTEST_VERBOSE === '1')
			console.log(
				`   ${host.name} ${record.watchOnly ? 'keeps the proof of' : 'holds'} ${
					record.amount
				} at ${record.anchorOutPoint}, script key ${record.scriptKey}`
			);
	}
	return checked;
};

/** A channel as one host holds it, for a wait that ran out. */
const stateOf = (host: Host, channelId: Buffer): string => {
	const listed = host.node.getAuxiliaryChannelInfo(channelId);
	return `${host.name}: ${JSON.stringify(
		{ view: view(host, channelId), listed },
		(_key, value: unknown) =>
			typeof value === 'bigint'
				? value.toString()
				: Buffer.isBuffer(value)
					? value.toString('hex')
					: (value as { type?: string; data?: number[] })?.type === 'Buffer'
						? Buffer.from((value as { data: number[] }).data).toString('hex')
						: value
	)}`;
};
const open = async (
	left: Host,
	right: Host,
	assetId: Buffer
): Promise<{ pendingChannelId: Buffer; channelId: Buffer }> => {
	unwrap(await left.wallet.refreshWallet({}));
	const opened = await left.service.openChannel({
		pendingChannelId: randomBytes(32),
		peer: nodeKey(right),
		assets: [{ assetId, amount: CHANNEL_UNITS }],
		fundingSatoshis: 2_000_000n,
		pushMsat: 500_000_000n,
		feeRate: 1,
		maxFee: 10_000n
	});
	// The node was shown the funding transaction without a witness and
	// publishes nothing of it: this wallet does, once the peer has signed.
	await until('asset funding broadcast', async () => {
		const txid = view(left, opened.channelId)?.fundingTxid;
		return !!txid && (await mempoolHas(txid));
	});
	assert.equal(view(left, opened.channelId)?.signed, true);
	await mine(6);
	// The service takes one look when asked and leaves no timer running: a
	// host asks on each new block, which is what confirms the funding here.
	await until(
		'asset channel ready',
		async () => {
			for (const host of [left, right]) await host.service.resume();
			return (
				[left, right].every((host) => normal(host, opened.channelId)) &&
				view(left, opened.channelId)?.confirmed === true &&
				view(right, opened.channelId)?.confirmed === true
			);
		},
		120000,
		() =>
			[left, right].map((host) => stateOf(host, opened.channelId)).join('\n')
	);
	return opened;
};

/** One asset payment from an invoice of `to`, settled. Returns its payment hash. */
const pay = async (
	from: Host,
	to: Host,
	channelId: Buffer,
	named: Named,
	amount: bigint
): Promise<Buffer> => {
	const quoted = await to.service.quoteInvoice({
		asset: named,
		amount,
		peer: nodeKey(from)
	});
	const invoice = await to.service.createInvoice({ quoteId: quoted.quoteId });
	const priced = await from.service.quotePayment({
		invoice: invoice.bolt11,
		asset: named,
		channelId
	});
	const sent = await from.service.payInvoice({
		quoteId: priced.quoteId,
		maxAssetAmount: priced.assetAmount
	});
	assert.equal(sent.assetAmount, amount);
	await until(
		'asset payment settlement',
		() => from.service.payment(invoice.paymentHash)?.status !== 'pending'
	);
	const ended = from.service.payment(invoice.paymentHash);
	assert.equal(
		ended?.status,
		'complete',
		`the payment of ${amount} from ${from.name} ended ${ended?.status}: ${
			ended?.failure
		}. ${errors.slice(-6).join('; ')}`
	);
	await until('the invoice reads paid', () =>
		to.service
			.invoices()
			.some(
				(item) =>
					item.paymentHash.equals(invoice.paymentHash) &&
					item.status === 'paid' &&
					item.receivedAssetAmount >= amount - 1n
			)
	);
	await until('durable HTLC removal', () =>
		[from, to].every(
			(host) =>
				host.node.getRawChannel(channelId)!.getFullState().htlcs.size === 0
		)
	);
	return invoice.paymentHash;
};

/**
 * An asset payment that stays in flight: the payee's node is asked for a
 * hold invoice under a hash whose preimage it is never given. The service
 * has no hold invoices of its own, so the one call it makes into its node
 * for this invoice is given the two fields that make it one.
 */
const payHeld = async (
	from: Host,
	to: Host,
	channelId: Buffer,
	named: Named,
	amount: bigint,
	// Kept by a caller that means to settle. Nobody knows it otherwise.
	preimage: Buffer = randomBytes(32)
): Promise<Buffer> => {
	const paymentHash = createHash('sha256').update(preimage).digest();
	const quoted = await to.service.quoteInvoice({
		asset: named,
		amount,
		peer: nodeKey(from)
	});
	const make = to.node.createInvoice;
	to.node.createInvoice = (request): unknown =>
		make.call(to.node, { ...request, hold: true, paymentHash });
	let bolt11: string;
	try {
		bolt11 = (await to.service.createInvoice({ quoteId: quoted.quoteId }))
			.bolt11;
	} finally {
		to.node.createInvoice = make;
	}
	const priced = await from.service.quotePayment({
		invoice: bolt11,
		asset: named,
		channelId
	});
	assert.equal(priced.paymentHash.equals(paymentHash), true);
	const sent = await from.service.payInvoice({
		quoteId: priced.quoteId,
		maxAssetAmount: priced.assetAmount
	});
	assert.equal(sent.status, 'pending');
	await until('the held HTLC is committed on both sides', () =>
		[from, to].every((host) => {
			const channel = host.node.getRawChannel(channelId)!;
			return (
				[...channel.getFullState().htlcs.values()].some(
					(htlc) => htlc.auxiliaryAmount === amount
				) &&
				!channel.isAwaitingRemoteRevocation() &&
				!channel.getFullState().needsCommitment
			);
		})
	);
	await until('the hold invoice has accepted the HTLC', () =>
		to.node
			.listHoldInvoices()
			.some(
				(held) =>
					held.paymentHash === paymentHash.toString('hex') &&
					held.state === 'ACCEPTED'
			)
	);
	return paymentHash;
};

/**
 * Mines until the close of a channel has brought both wallets to these
 * balances. Blocks keep coming while a wallet waits: what a force close
 * leaves behind a relative delay or an expiry confirms many blocks later,
 * and a recovery that waits for one of its transactions is not what mines.
 */
const recovered = async (
	label: string,
	channelId: Buffer,
	assetId: Buffer,
	expected: [Host, bigint][]
): Promise<void> => {
	let mining = true;
	const miner = (async (): Promise<void> => {
		while (mining) {
			await mine(1);
			await delay(400);
		}
	})();
	const held = new Map<string, bigint>();
	try {
		await until(
			label,
			async () => {
				for (const [host] of expected) {
					await host.service.resume();
					await host.service.recovery.resume(channelId);
				}
				for (const [host] of expected)
					held.set(host.name, await assetBalance(host, assetId));
				return expected.every(
					([host, amount]) => held.get(host.name) === amount
				);
			},
			600000,
			() =>
				expected
					.map(
						([host, amount]) =>
							`${host.name} holds ${held.get(host.name)} of the ${amount} expected`
					)
					.join(', ')
		);
	} finally {
		mining = false;
		await miner.catch(() => undefined);
	}
};

/**
 * The step the run starts at: 2 unless `LIGHTNING_REGTEST_FROM` says 5 (the
 * grouped channel that is force closed) or 6 (the revoked commitment). The
 * channels before it are left out, for a run that looks at a later one.
 */
const FROM = Number(process.env.LIGHTNING_REGTEST_FROM ?? '2');
/**
 * How many times the group-key payment of step 5 is made: once in the gate.
 * `LIGHTNING_REGTEST_GROUP_PAYMENTS` above 1 makes it that many times, each
 * with an invoice of its own, says how each ended, and ends the run there:
 * a look at a payment that fails now and then, and not the gate.
 */
const GROUP_PAYMENTS = Number(
	process.env.LIGHTNING_REGTEST_GROUP_PAYMENTS ?? '1'
);
/** Runs `run` and says how long it took, in seconds and in blocks. */
const timed = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
	const started = Date.now();
	const height = await bitcoin<number>('getblockcount');
	const result = await run();
	const blocks = (await bitcoin<number>('getblockcount')) - height;
	console.log(
		`   ${what}: ${((Date.now() - started) / 1000).toFixed(1)} s, ${blocks} blocks`
	);
	return result;
};
export const check = (): boolean => {
	const support = assetLightningSupport();
	console.log(
		`Asset channels: ${support.supported ? 'supported' : 'not supported'}` +
			` (engine ${support.engineVersion ?? 'unknown'}, contract version ${
				support.apiVersion ?? 'not stated'
			})`
	);
	for (const missing of support.missing) console.log(`  missing: ${missing}`);
	return support.supported;
};

const main = async (): Promise<void> => {
	if (!check())
		throw new Error(
			'This Beignet cannot carry asset channels. Give a build that can in BEIGNET_ENGINE_TARBALL.'
		);
	if (process.argv.includes('--check')) return;
	const chain = await bitcoin<{ chain: string }>('getblockchaininfo');
	assert.equal(
		chain.chain,
		'regtest',
		'This example only runs on Bitcoin regtest'
	);
	// tapd takes the issuance of a mint only once its universe allows it.
	await configureTapd();
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-lightning-'));
	try {
		const mnemonicA = generateMnemonic(),
			mnemonicB = generateMnemonic();
		let alice = await startHost(
			'alice',
			mnemonicA,
			await makeWallet('lightningA', mnemonicA),
			join(directory, 'alice.sqlite')
		);
		hosts.push(alice);
		let bob = await startHost(
			'bob',
			mnemonicB,
			await makeWallet('lightningB', mnemonicB),
			join(directory, 'bob.sqlite')
		);
		hosts.push(bob);
		await connect(alice, bob);
		for (const host of hosts) {
			const said = host.service.advertisement();
			assert.equal(
				said?.advertised,
				true,
				`${host.name} does not advertise asset channels: ${said?.reason}`
			);
		}

		// 1. Mint.
		await alice.adapter.minter.queue({
			name: 'Channel credits',
			type: asset.AssetType.Normal,
			amount: UNITS
		});
		// A second asset with a group key, as a stablecoin is issued.
		await alice.adapter.minter.queue({
			name: 'Grouped credits',
			type: asset.AssetType.Normal,
			amount: GROUPED_UNITS,
			newGroup: true
		});
		const batch = await alice.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		const mint = await alice.adapter.minter.waitForConfirmation(batch.batchId);
		assert.equal(mint.state, tapgarden.BatchState.Finalized);
		const minted = (await alice.adapter.minter.listAssets()).find(
			(record) => record.name === 'Channel credits'
		)!;
		const assetId = Buffer.from(minted.assetId, 'hex');
		assert.equal(await verifiedByTapd(alice, assetId), 1);
		const grouped = (await alice.adapter.minter.listAssets()).find(
			(record) => record.name === 'Grouped credits'
		)!;
		assert(grouped.groupKey, 'the grouped asset was minted without a group');
		const groupedId = Buffer.from(grouped.assetId, 'hex');
		const groupKey = Buffer.from(grouped.groupKey, 'hex');
		assert.equal(await verifiedByTapd(alice, groupedId), 1);
		console.log('1. Minted both assets, and tapd verified the proofs.');

		if (FROM <= 2) {
			// 2. Open, and pay both ways.
			const first = await timed('open', () => open(alice, bob, assetId));
			await timed('payment', () =>
				pay(alice, bob, first.channelId, { assetId }, 75n)
			);
			await timed('payment back', () =>
				pay(bob, alice, first.channelId, { assetId }, 25n)
			);
			assert.equal(view(alice, first.channelId)!.localAssetBalance, 950n);
			assert.equal(view(bob, first.channelId)!.localAssetBalance, 50n);
			console.log('2. Opened a channel and paid in both directions.');

			// 3. Restart both nodes in the middle, and pay again.
			alice = hosts[0] = await restart(alice);
			bob = hosts[1] = await restart(bob);
			await connect(alice, bob);
			await until('the channel is back after both restarts', () =>
				[alice, bob].every((host) => normal(host, first.channelId))
			);
			assert.equal(view(alice, first.channelId)!.localAssetBalance, 950n);
			assert.equal(view(bob, first.channelId)!.localAssetBalance, 50n);
			await pay(alice, bob, first.channelId, { assetId }, 10n);
			await pay(bob, alice, first.channelId, { assetId }, 5n);
			assert.equal(view(alice, first.channelId)!.localAssetBalance, 945n);
			assert.equal(view(bob, first.channelId)!.localAssetBalance, 55n);
			console.log('3. Both nodes restarted, and payments went on.');

			// 4. Cooperative close.
			await timed(
				'cooperative close, until both balances are back',
				async () => {
					await alice.service.closeChannel({ channelId: first.channelId });
					await recovered('cooperative close', first.channelId, assetId, [
						[alice, UNITS - CHANNEL_UNITS + 945n],
						[bob, 55n]
					]);
				}
			);
			await verifiedByTapd(alice, assetId);
			assert.equal(await verifiedByTapd(bob, assetId), 1);
			console.log(
				'4. Cooperative close returned both balances, and tapd verified them.'
			);
		}

		// 5. A second channel, of the grouped asset, force closed with an
		// HTLC in flight. Opened by its asset ID, it is a channel of its
		// group on both sides, and is paid over by the name of the group.
		// Bob has never held the group: the asset is the group's first
		// issuance, so its own history shows the group to be real, and no
		// groupProofResolver is asked.
		if (FROM <= 5) {
			const second = await timed('open, grouped', () =>
				open(alice, bob, groupedId)
			);
			for (const host of [alice, bob])
				assert.equal(
					view(host, second.channelId)!.groupKey?.equals(groupKey),
					true,
					`${host.name} does not hold the channel as one of the group`
				);
			if (GROUP_PAYMENTS > 1) {
				let completed = 0;
				for (let made = 1; made <= GROUP_PAYMENTS; made++)
					try {
						await timed(`group-key payment ${made} of ${GROUP_PAYMENTS}`, () =>
							pay(alice, bob, second.channelId, { groupKey }, 50n)
						);
						completed++;
					} catch (error) {
						console.log(
							`Group-key payment ${made} of ${GROUP_PAYMENTS} did not complete: ${
								error instanceof Error ? error.message : String(error)
							}`
						);
					}
				console.log(
					`${completed} of ${GROUP_PAYMENTS} group-key payments completed. This is not the gate.`
				);
				return;
			}
			await pay(alice, bob, second.channelId, { groupKey }, 50n);
			await payHeld(alice, bob, second.channelId, { groupKey }, 40n);
			await alice.service.closeChannel({
				channelId: second.channelId,
				force: true
			});
			// The 40 units in flight come back to alice when the HTLC times out:
			// bob was never given the preimage.
			await timed('force close, the HTLC claimed by timeout, and sweeps', () =>
				recovered('force close and sweeps', second.channelId, groupedId, [
					[alice, GROUPED_UNITS - 50n],
					[bob, 50n]
				])
			);
			await verifiedByTapd(alice, groupedId);
			assert.equal(await verifiedByTapd(bob, groupedId), 1);
			console.log(
				'5. Force close of a grouped channel with an HTLC in flight was swept, and tapd verified every grouped proof.'
			);
		}

		// 6. A revoked commitment is punished.
		const bobHeld = await assetBalance(bob, assetId);
		const third = await open(alice, bob, assetId);
		await pay(alice, bob, third.channelId, { assetId }, 100n);
		const revoked = bob.node.getRawChannel(third.channelId)!;
		const plan = revoked.prepareForceClose(revoked.getSigner());
		assert(plan.commitmentTx, `no commitment to keep: ${plan.error}`);
		// Bob pays 60 units back, which revokes the commitment kept above:
		// the one in which he still holds 100.
		await pay(bob, alice, third.channelId, { assetId }, 60n);
		const before = await assetBalance(alice, assetId);
		const breach = await bitcoin<string>('sendrawtransaction', [
			plan.commitmentTx.toString('hex')
		]);
		// Everything in the channel is alice's now, bob's 40 included.
		await timed('justice for the revoked commitment', () =>
			recovered(
				'justice for the revoked commitment',
				third.channelId,
				assetId,
				[[alice, before + CHANNEL_UNITS]]
			)
		);
		await verifiedByTapd(alice, assetId);
		assert.equal(await assetBalance(bob, assetId), bobHeld);
		console.log(
			`6. The revoked commitment ${breach} was punished, and tapd verified the proofs.`
		);

		// 7. A channel force closed with an HTLC in flight that its payee
		// claims on the chain. Bob holds the HTLC of an invoice whose
		// preimage he knows. Alice closes on her own commitment, and bob
		// settles: the 40 units are his by a spend of the HTLC output, which
		// his fee coins pay for.
		{
			const aliceHad = await assetBalance(alice, assetId);
			const bobHad = await assetBalance(bob, assetId);
			const fourth = await timed('open, for a claim by preimage', () =>
				open(alice, bob, assetId)
			);
			await pay(alice, bob, fourth.channelId, { assetId }, 100n);
			const preimage = randomBytes(32);
			const hash = await payHeld(
				alice,
				bob,
				fourth.channelId,
				{ assetId },
				40n,
				preimage
			);
			await alice.service.closeChannel({
				channelId: fourth.channelId,
				force: true
			});
			assert.equal(
				bob.node.settleHeldHtlc(hash, preimage),
				true,
				'bob could not settle the HTLC he held'
			);
			await timed('force close, and the HTLC claimed by its preimage', () =>
				recovered(
					'force close and the claim by preimage',
					fourth.channelId,
					assetId,
					[
						[alice, aliceHad - 140n],
						[bob, bobHad + 140n]
					]
				)
			);
			await verifiedByTapd(alice, assetId);
			await verifiedByTapd(bob, assetId);
			console.log(
				'7. Force close with an HTLC in flight: its payee claimed it on chain by the preimage, and tapd verified the proofs.'
			);
		}

		// 8. A revoked commitment with an HTLC output is punished, the HTLC
		// output included. Bob keeps the commitment in which he holds 100
		// units and 40 more are in flight to him, then gives the HTLC up,
		// which revokes it.
		{
			const bobHad = await assetBalance(bob, assetId);
			const fifth = await timed(
				'open, for a revoked commitment with an HTLC',
				() => open(alice, bob, assetId)
			);
			await pay(alice, bob, fifth.channelId, { assetId }, 100n);
			const held = await payHeld(alice, bob, fifth.channelId, { assetId }, 40n);
			const kept = bob.node.getRawChannel(fifth.channelId)!;
			const old = kept.prepareForceClose(kept.getSigner());
			assert(old.commitmentTx, `no commitment to keep: ${old.error}`);
			bob.node.cancelHoldInvoice(held);
			await until('the HTLC bob gave up is gone from both sides', () =>
				[alice, bob].every((host) => {
					const channel = host.node.getRawChannel(fifth.channelId)!;
					return (
						![...channel.getFullState().htlcs.values()].some(
							(htlc) => htlc.auxiliaryAmount === 40n
						) &&
						!channel.isAwaitingRemoteRevocation() &&
						!channel.getFullState().needsCommitment
					);
				})
			);
			const had = await assetBalance(alice, assetId);
			const spent = await bitcoin<string>('sendrawtransaction', [
				old.commitmentTx.toString('hex')
			]);
			// Everything in the channel is alice's: her own 860, bob's 100
			// and the 40 of the HTLC output.
			await timed(
				'justice for the revoked commitment and its HTLC output',
				() =>
					recovered(
						'justice for the revoked commitment and its HTLC output',
						fifth.channelId,
						assetId,
						[[alice, had + CHANNEL_UNITS]]
					)
			);
			await verifiedByTapd(alice, assetId);
			assert.equal(await assetBalance(bob, assetId), bobHad);
			console.log(
				`8. The revoked commitment ${spent}, with an HTLC output, was punished, the HTLC output included, and tapd verified the proofs.`
			);
		}

		assert.equal(
			(await assetBalance(alice, assetId)) + (await assetBalance(bob, assetId)),
			UNITS
		);
		assert.equal(
			(await assetBalance(alice, groupedId)) +
				(await assetBalance(bob, groupedId)),
			GROUPED_UNITS
		);
		if (FROM > 2)
			console.log(`Ran from step ${FROM}: this is not the whole gate.`);
		else
			console.log(
				`Gate 1 passed: all ${UNITS} units and all ${GROUPED_UNITS} grouped units are with the two wallets, the 40 the cheater held in the channel with alice.`
			);
	} finally {
		for (const host of hosts) {
			stopHost(host);
			await host.wallet.stop();
		}
		if (process.env.KEEP_LIGHTNING_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};

if (require.main === module)
	void main().catch((error) => {
		console.error(error instanceof Error ? error.stack : error);
		// A refusal of the library names what it was refused for.
		let cause = (error as { cause?: unknown } | undefined)?.cause;
		for (let depth = 0; cause !== undefined && depth < 5; depth++) {
			console.error('caused by:', cause instanceof Error ? cause.stack : cause);
			cause = (cause as { cause?: unknown }).cause;
		}
		process.exitCode = 1;
	});
