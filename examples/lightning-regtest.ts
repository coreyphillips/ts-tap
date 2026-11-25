/**
 * Gate 1: two Beignet nodes carry Taproot Asset channels on Bitcoin regtest,
 * through the host object of `@ts-tap/beignet/lightning`.
 *
 * Mint, open, pay both ways, restart both nodes in the middle, close
 * cooperatively, force close a second channel with an HTLC in flight, sweep,
 * have tapd verify every proof, and punish a revoked commitment on a third.
 * The second channel is of a grouped asset, minted with a group key as a
 * stablecoin is: tapd verifies the grouped proofs after its force close.
 * Step 11 puts a primary between alice and bob, a node that converts
 * between bitcoin and the asset for them at its application's rate, with a
 * third wallet, carol, on an ordinary channel for the bitcoin side. Bob then
 * holds an ordinary channel as well, and his asset invoices still carry only
 * their quote's hint; they offer basic_mpp. Step 12 has a fourth wallet,
 * dave, whose two ordinary channels with the primary are each too small for
 * the payment, pay one of bob's asset invoices in two parts, which the
 * primary forwards as two asset HTLCs and bob settles together. In step 13
 * alice's wallet pays a Bitcoin invoice of carol's in two parts, one over
 * each of two asset channels with the primary, neither of which holds the
 * units alone.
 *
 * Run it with `npm run regtest:lightning`. The engine is the one
 * `scripts/regtest-lightning.sh` puts in place: the tarball named in
 * BEIGNET_ENGINE_TARBALL, or the installed one. An engine that states no
 * asset channel contract ends the run at the capability check.
 */
import assert from 'assert/strict';
import net from 'net';
import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic, type Wallet } from 'beignet';
import * as native from 'beignet/lightning';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import {
	asset,
	lightning,
	proof,
	rfq,
	tapchannel,
	tapchannelmsg,
	tappsbt,
	tapfreighter,
	tapgarden
} from 'ts-tap';
import { prepareUpstreamCommitmentImport } from '../packages/beignet/src/lightning-upstream-recovery';
import { unwrap, type BeignetAdapter } from '@ts-tap/beignet';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	assetLightningSupport,
	createAssetLightningHost,
	lightningStore,
	type AssetLightningEvent,
	type AssetLightningHost,
	type AssetLightningHostOptions,
	type LightningStoreBackend,
	type PrimaryPricePolicy
} from '@ts-tap/beignet/lightning';
import {
	bitcoin,
	COURIER_URI,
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
		localCommitmentNumber: bigint;
		auxiliaryState?: {
			channelData: Buffer;
			localCommitments: Map<bigint, { customData: Buffer }>;
		};
	};
	isAwaitingRemoteRevocation(): boolean;
	/** What the channel can send now, as the node's sender caps it. */
	getSpendableOutboundMsat(): bigint;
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
	/** The custom records of the peer's init, by type. */
	getPeerCustomRecords(peerPubkey: string): Map<bigint, Buffer>;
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
	getAuxiliaryChannelInfo(channelId: Buffer):
		| {
				state: unknown;
				localAssetBalance: bigint;
				remoteAssetBalance: bigint;
				dustLimitSatoshis: bigint;
		  }
		| undefined;
	/** Any channel of the node, ordinary or not, with its Bitcoin balances. */
	getChannel(channelId: Buffer):
		| {
				state: unknown;
				localBalanceMsat: bigint;
				remoteBalanceMsat: bigint;
				fundingTxid?: string;
		  }
		| undefined;
	/** Opens an ordinary channel, funded from the node's wallet. */
	openChannel(
		peerPubkey: string,
		fundingSatoshis: bigint,
		pushMsat?: bigint,
		satsPerVbyte?: number
	): { getChannelId(): Buffer | null };
	/** Pays an invoice in Bitcoin over the node's ordinary channels. */
	sendPayment(invoice: string): unknown;
	/**
	 * A payment's record. For an asset invoice paid in parts, `metadata`
	 * holds `_auxiliaryReceivedParts`: the value of each part, by
	 * `<channel id>:<HTLC id>`, as JSON.
	 */
	getPayment(
		paymentHash: Buffer
	): { status: unknown; metadata?: Record<string, string> } | undefined;
	setChannelPolicy(
		channelId: Buffer | 'all',
		policy: {
			feeBaseMsat?: number;
			feeProportionalMillionths?: number;
			cltvExpiryDelta?: number;
		}
	): void;
	getChannelPolicy(channelId: Buffer): { cltvExpiryDelta: number } | null;
	getRawChannel(channelId: Buffer): RawChannel | undefined;
	createInvoice(request: Record<string, unknown>): unknown;
	listHoldInvoices(): { paymentHash: string; state: string }[];
	/** Hands over the preimage of an HTLC a hold invoice holds. */
	settleHeldHtlc(paymentHash: Buffer, preimage?: Buffer): boolean;
	/** Gives up what a hold invoice holds. */
	cancelHoldInvoice(paymentHash: Buffer): unknown;
	/** The engine's read of its fee coin pool, on an engine that has one. */
	getFixedOutputFeeStatus?(forFeeSatoshis?: bigint): unknown;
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
		| 'allowLegacyHtlcSignatures'
		| 'assumeNegotiatedChannelConfig'
		| 'legacyCsvDelay'
	>;
	/** Whether a channel a peer proposes is taken, by the peer's key. */
	accepts?: (peerPubkey: string) => boolean;
	/**
	 * Whether a mint is published to the universe of the regtest tapd, as it
	 * is by default. A run with no such tapd (the upstream run, whose only
	 * tapd is inside the peer) gives the peer the history by hand instead.
	 */
	publish?: boolean;
	/**
	 * Makes the host one that forwards (`forwards: true`), and starts it as a
	 * primary that prices by this policy: the primary of step 11.
	 */
	primary?: PrimaryPricePolicy;
	/** The clock of the host and its service, in place of the wall clock. */
	now?: () => bigint;
	/** What the host's service says, read when it says it: a step sets it to listen. */
	onEvent?: (event: AssetLightningEvent) => void;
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
	/** The rows of the host, in the node's database: read by step 12. */
	store: ReturnType<typeof lightningStore>;
	service: Service;
	startService(): Service;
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
	say?: () => string,
	signal?: AbortSignal
): Promise<void> => {
	const deadline = Date.now() + milliseconds;
	let last: unknown;
	while (Date.now() < deadline) {
		signal?.throwIfAborted();
		let found = false;
		try {
			found = await probe();
		} catch (error) {
			last = error;
		}
		signal?.throwIfAborted();
		if (found) return;
		await delay(250);
	}
	throw new Error(
		`${label} timed out. ${last instanceof Error ? last.message : ''} ${errors
			.slice(-6)
			.join('; ')}${say ? `\n${say()}` : ''}`
	);
};
export const freePort = (): Promise<number> =>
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

interface FundingObservation {
	pending: string;
	receiver: string;
	group: string;
	inputs: Set<string>;
	groupLookups: string[];
	initiatorStarted?: number;
	initiatorSigned?: number;
	receiverStarted?: number;
	receiverVerified?: number;
	receiverWait?: number;
	receiverWaitLimit?: number;
	acceptedInputs?: string[];
	admittedAt?: number;
	receiverHookDuration?: number;
	firstHistory?: number;
	close?: {
		channel: string;
		proposals: Map<
			string,
			Map<string, { outputs: string[]; commitment: tapchannelmsg.Commitment }>
		>;
	};
}
let observed: FundingObservation | undefined;

/** Observe normal hook calls before the node captures them in its configuration. */
const observeFunding = (name: string, host: AssetLightningHost): void => {
	const hooks = host.attachment.auxiliaryChannels;
	const { beforeAccept, beforeFundingCreated, onAccepted, onFundingSigned } =
		hooks;
	hooks.beforeAccept = async (channel, peer): Promise<void> => {
		const sample = observed;
		if (
			sample?.pending ===
			channel.getFullState().temporaryChannelId.toString('hex')
		)
			sample.receiverStarted = performance.now();
		await beforeAccept!(channel, peer);
	};
	hooks.beforeFundingCreated = async (channel, peer): Promise<void> => {
		const sample = observed;
		const start = performance.now();
		await beforeFundingCreated!(channel, peer);
		if (
			sample?.pending ===
			channel.getFullState().temporaryChannelId.toString('hex')
		) {
			sample.receiverVerified = performance.now();
			sample.receiverHookDuration = sample.receiverVerified - start;
		}
	};
	hooks.onAccepted = (channel, peer): void => {
		const sample = observed;
		if (
			sample?.pending ===
			channel.getFullState().temporaryChannelId.toString('hex')
		)
			sample.initiatorStarted = performance.now();
		onAccepted?.(channel, peer);
	};
	hooks.onFundingSigned = (context): void => {
		const sample = observed;
		if (
			sample?.pending === context.temporaryChannelId.toString('hex') &&
			name !== sample.receiver
		)
			sample.initiatorSigned = performance.now();
		onFundingSigned?.(context);
	};
	const build = hooks.provider.buildClose.bind(hooks.provider);
	hooks.provider.buildClose = (context): ReturnType<typeof build> => {
		const proposal = build(context);
		const close = observed?.close;
		if (close && close.channel === context.state.channelId?.toString('hex')) {
			const commitment = tapchannelmsg.decodeCommitment(proposal.customData);
			const tx = [...commitment.localAssets, ...commitment.remoteAssets][0]
				.proof.anchorTx;
			const txid = Buffer.from(proof.txid(tx)).reverse().toString('hex');
			const byTx = close.proposals.get(name) ?? new Map();
			byTx.set(txid, {
				outputs: tx.txOut.map(
					(out) => `${out.value}:${out.pkScript.toString('hex')}`
				),
				commitment
			});
			close.proposals.set(name, byTx);
		}
		return proposal;
	};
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
	const adapter = connectAdapter(wallet, kept?.stores, kept?.keyIndexes, {
		publish: extra.publish !== false
	});
	const store = lightningStore(
		backendOf(storage as unknown as EngineStorage),
		'tap/ln/'
	);
	const host = createAssetLightningHost({
		store,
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
		...(extra.primary ? { forwards: true } : {}),
		...(extra.now ? { now: extra.now } : {}),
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
	providers.set(name, fundingProvider);
	observeFunding(name, host);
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
	watch(name, wallet, host);
	await until(
		`${name} chain initialization`,
		() => node.getCurrentBlockHeight() > 0
	);
	const startService = (): Service => {
		const service = host.start(adapter, {
			fetchProvenance: async (p) => {
				const sample = observed;
				if (
					sample &&
					sample.receiver === name &&
					p.asset.groupKey?.groupPubKey.toString('hex') === sample.group
				) {
					sample.firstHistory ??= performance.now();
					const history = await provenance(p);
					sample.inputs.add(asset.assetId(p.asset).toString('hex'));
					return history;
				}
				return provenance(p);
			},
			...(extra.publish !== false
				? {
						groupProofResolver: async (key: string): Promise<Buffer> => {
							if (observed?.receiver === name) observed.groupLookups.push(key);
							return adapter.courier(COURIER_URI).receiveGroupProof(key);
						}
					}
				: {}),
			acceptIncoming: (proposal) => {
				const sample = observed;
				if (
					sample &&
					sample.receiver === name &&
					sample.pending === proposal.pendingChannelId.toString('hex')
				) {
					sample.admittedAt = performance.now();
					sample.acceptedInputs = [...sample.inputs].sort();
				}
				return (
					(extra.accepts?.(proposal.peer.toString('hex')) ??
						hosts.some(
							(other) =>
								other.node.getNodeId() === proposal.peer.toString('hex')
						)) &&
					proposal.assets.every((balance) => balance.amount <= CHANNEL_UNITS)
				);
			},
			...(extra.primary ? { forwarding: true, primary: extra.primary } : {}),
			onEvent: (event) => extra.onEvent?.(event),
			onError: noted(name)
		});
		const funding = (
			service as unknown as { funding: lightning.FundingController }
		).funding;
		const wait = funding.waitForPhase.bind(funding);
		funding.waitForPhase = async (
			id,
			targets,
			timeout
		): Promise<lightning.FundingSnapshot> => {
			const sample = observed;
			const start = performance.now();
			const snapshot = await wait(id, targets, timeout);
			if (
				sample &&
				name === sample.receiver &&
				id.toString('hex') === sample.pending &&
				timeout === 115000
			) {
				sample.receiverWait = performance.now() - start;
				sample.receiverWaitLimit = timeout;
			}
			return snapshot;
		};
		return service;
	};
	const service = startService();
	await service.resume();
	return {
		startService,
		name,
		mnemonic,
		wallet,
		database,
		node,
		adapter,
		host,
		store,
		service,
		destination,
		extra
	};
};
const VERBOSE = process.env.LIGHTNING_REGTEST_VERBOSE === '1';
/** The funding provider each node was last started with, by the host's name. */
const providers = new Map<string, unknown>();
/**
 * A directory to write every kind of sweep the engine asks for into, once
 * each, as the engine asked it and as the provider answered: what the
 * adapter's tests of the sweep kinds replay. Not set in the gate.
 */
const RECORD = process.env.LIGHTNING_REGTEST_RECORD;
const say = (line: string): void => {
	if (VERBOSE) console.log(line);
};
/** What the engine hands the provider to prepare a sweep with. */
interface SweepAsked {
	state: Record<string, unknown>;
	side: string;
	commitmentNumber: bigint;
	transaction: Transaction;
	inputs: { kind: string; transactionInputIndex: number; htlcId?: bigint }[];
	sign(request: unknown): unknown;
}
interface SweepAnswered {
	outputScripts: ReadonlyMap<number, Buffer>;
	customData?: Buffer;
}
/** A value of the engine's as JSON: integers, bytes, maps and transactions by a tag. */
const plain = (value: unknown, above: object[] = []): unknown => {
	if (typeof value === 'bigint') return { $n: value.toString() };
	if (typeof value === 'function') return undefined;
	if (!value || typeof value !== 'object') return value;
	if (value instanceof Uint8Array)
		return { $b: Buffer.from(value).toString('hex') };
	if (above.includes(value)) return undefined;
	const under = [...above, value];
	if (value instanceof Map)
		return {
			$m: [...value].map(([key, item]) => [
				plain(key, under),
				plain(item, under)
			])
		};
	if (value instanceof Set)
		return { $s: [...value].map((item) => plain(item, under)) };
	if (Array.isArray(value)) return value.map((item) => plain(item, under));
	const tx = value as { toHex?: () => string; ins?: unknown };
	if (typeof tx.toHex === 'function' && Array.isArray(tx.ins))
		return { $tx: tx.toHex() };
	return Object.fromEntries(
		Object.entries(value)
			.map(([key, item]) => [key, plain(item, under)])
			.filter(([, item]) => item !== undefined)
	);
};
/**
 * Prepares a sweep and writes down what it took: the parts of the channel
 * state the provider read, each signature it asked the engine for, and its
 * answer.
 */
const recorded = (
	context: SweepAsked,
	prepare: (context: SweepAsked) => SweepAnswered
): SweepAnswered => {
	const touched = new Set<string>();
	const secrets: [string, string | null][] = [];
	const signed: unknown[] = [];
	const answer = prepare({
		...context,
		state: new Proxy(context.state, {
			ownKeys: (target): (string | symbol)[] => {
				for (const key of Object.keys(target)) touched.add(key);
				return Reflect.ownKeys(target);
			},
			get: (target, key): unknown => {
				const value = Reflect.get(target, key) as unknown;
				if (typeof key !== 'string') return value;
				touched.add(key);
				if (key !== 'shaChainStore' || !value) return value;
				const store = value as {
					getSecret(index: bigint): Buffer | undefined;
				};
				return new Proxy(store, {
					get: (inner, name): unknown => {
						if (name === 'getSecret')
							return (index: bigint): Buffer | undefined => {
								const secret = inner.getSecret(index);
								secrets.push([
									String(index),
									secret ? Buffer.from(secret).toString('hex') : null
								]);
								return secret;
							};
						const member = Reflect.get(inner, name) as unknown;
						return typeof member === 'function'
							? (member as (...args: unknown[]) => unknown).bind(inner)
							: member;
					}
				});
			}
		}),
		sign: (request: unknown): unknown => {
			const signature = context.sign(request);
			signed.push(plain({ request, signature }));
			return signature;
		}
	});
	const file = join(
		RECORD!,
		`${context.side}-${context.inputs.map((input) => input.kind).join('+')}.json`
	);
	if (!existsSync(file)) {
		mkdirSync(RECORD!, { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				...(plain({ ...context, state: undefined, sign: undefined }) as object),
				state: Object.fromEntries(
					[...touched].map((key) => [
						key,
						key === 'shaChainStore'
							? { $sha: secrets }
							: plain(context.state[key])
					])
				),
				signed,
				answer: plain({
					outputScripts: [...answer.outputScripts],
					customData: answer.customData
				})
			})
		);
	}
	return answer;
};
const watched = new WeakSet<object>();
/**
 * With `LIGHTNING_REGTEST_VERBOSE=1`: every transaction a wallet hands to
 * the chain, with the node's own reason when it is refused, and every sweep
 * the engine asks the provider about, with what the provider answered.
 */
const watch = (name: string, wallet: Wallet, host: unknown): void => {
	if (!VERBOSE && !RECORD) return;
	const electrum = wallet.electrum as unknown as {
		broadcastTransaction(request: {
			rawTx: string;
		}): Promise<{ isErr(): boolean; error?: unknown }>;
	};
	if (VERBOSE && !watched.has(electrum)) {
		watched.add(electrum);
		const send = electrum.broadcastTransaction.bind(electrum);
		electrum.broadcastTransaction = async (
			request
		): Promise<{ isErr(): boolean; error?: unknown }> => {
			const result = await send(request);
			const id = Transaction.fromHex(request.rawTx).getId();
			if (!result.isErr()) console.log(`   ${name} broadcast ${id}`);
			else {
				const why = await bitcoin<unknown>('testmempoolaccept', [
					[request.rawTx]
				]).catch((error: unknown) => String(error));
				console.log(
					`   ${name} broadcast of ${id} refused: ${String(result.error)}\n` +
						`      node: ${JSON.stringify(why)}\n      raw: ${request.rawTx}`
				);
			}
			return result;
		};
	}
	const provider = (
		host as {
			attachment: {
				auxiliaryChannels: {
					provider: {
						prepareSweep(context: SweepAsked): SweepAnswered;
					};
				};
			};
		}
	).attachment.auxiliaryChannels.provider;
	const prepare = provider.prepareSweep.bind(provider);
	provider.prepareSweep = (context): SweepAnswered => {
		const asked =
			`${context.side} commitment ${context.commitmentNumber}, ` +
			context.inputs
				.map((input) => {
					const vin = context.transaction.ins[input.transactionInputIndex];
					return `${input.kind}${
						input.htlcId === undefined ? '' : ` of HTLC ${input.htlcId}`
					} at ${Buffer.from(vin.hash).reverse().toString('hex')}:${vin.index}`;
				})
				.join(', ') +
			`, outputs of ${context.transaction.outs
				.map((out) => String(out.value))
				.join('/')} sat`;
		try {
			const answer = RECORD ? recorded(context, prepare) : prepare(context);
			say(
				`   ${name} sweep asked: ${asked}; answered ${[...answer.outputScripts]
					.map(([index, script]) => `${index}: ${script.toString('hex')}`)
					.join(', ')}`
			);
			return answer;
		} catch (error) {
			say(
				`   ${name} sweep asked: ${asked}; refused: ${
					error instanceof Error ? error.message : String(error)
				}`
			);
			throw error;
		}
	};
};
/** One output of a transaction, and what spent it. */
interface Spend {
	vout: number;
	satoshis: number;
	script: string;
	/** The transaction that spent it, how many blocks after, and its witness. */
	spender?: string;
	blocks?: number;
	witness?: string[];
}
/** What became of each output of a transaction broadcast after block `from`. */
const spendsOf = async (rawTx: string, from: number): Promise<Spend[]> => {
	const tx = Transaction.fromHex(rawTx);
	const id = tx.getId();
	const outputs: Spend[] = tx.outs.map((out, vout) => ({
		vout,
		satoshis: Number(out.value),
		script: Buffer.from(out.script).toString('hex')
	}));
	let confirmed: number | undefined;
	const tip = await bitcoin<number>('getblockcount');
	for (let height = from + 1; height <= tip; height++) {
		const block = await bitcoin<{
			tx: {
				txid: string;
				vin: { txid?: string; vout?: number; txinwitness?: string[] }[];
			}[];
		}>('getblock', [await bitcoin<string>('getblockhash', [height]), 2]);
		for (const candidate of block.tx) {
			if (candidate.txid === id) confirmed = height;
			for (const vin of candidate.vin)
				if (
					vin.txid === id &&
					vin.vout !== undefined &&
					confirmed !== undefined
				)
					Object.assign(outputs[vin.vout], {
						spender: candidate.txid,
						blocks: height - confirmed,
						witness: vin.txinwitness ?? []
					});
		}
	}
	return outputs;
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
/**
 * The anchor outputs a wallet holds assets at, of one asset or of all, each
 * with the Bitcoin the chain says it holds.
 */
const anchorsOf = async (
	host: Host,
	id?: Buffer
): Promise<{ outPoint: string; units: bigint; satoshis: bigint }[]> => {
	const found: { outPoint: string; units: bigint; satoshis: bigint }[] = [];
	for (const utxo of await host.adapter.freighter.listUtxos()) {
		const held = utxo.assets.filter(
			(item) => !id || item.assetId === id.toString('hex')
		);
		if (!held.length) continue;
		const [txid, index] = utxo.outPoint.split(':');
		const out = await bitcoin<{ value: number } | null>('gettxout', [
			txid,
			Number(index)
		]);
		assert(
			out,
			`${host.name} holds a record at ${utxo.outPoint}, which is spent`
		);
		found.push({
			outPoint: utxo.outPoint,
			units: held.reduce((sum, item) => sum + item.amount, 0n),
			satoshis: BigInt(Math.round(out.value * 1e8))
		});
	}
	return found;
};
/**
 * Sends units of an asset on, on chain, to an address of `to` that `to`
 * has not looked at yet. `released` is the Bitcoin that left the sender's
 * asset outputs, and `returned` what of it came back to the sender's
 * Bitcoin wallet.
 */
const sendOn = async (
	from: Host,
	to: Host,
	genesis: ReturnType<typeof asset.decodeAsset>['genesis'],
	amount: bigint,
	// Of a grouped asset: its address commits to the group.
	groupKey?: Buffer
): Promise<{
	to: Host;
	receive: Awaited<ReturnType<BeignetAdapter['freighter']['createAddress']>>;
	anchorTxid: string;
	released: bigint;
	returned: bigint;
	/** The miner fee, as the wallet said it when it funded the transfer. */
	fee: bigint;
}> => {
	unwrap(await from.wallet.refreshWallet({}));
	const walletBefore = BigInt(from.wallet.getBalance());
	const lockedBefore = await from.adapter.tapLockedSats();
	const receive = await to.adapter.freighter.createAddress({
		genesis,
		amount,
		version: 1,
		...(groupKey ? { groupKey } : {}),
		proofCourierAddr: COURIER_URI
	});
	const parcel = await from.adapter.freighter.send({
		addresses: [receive],
		feeRate: 1
	});
	await mine();
	const sent = await from.adapter.freighter.advance(parcel.id);
	assert.equal(sent.state, tapfreighter.SendState.Complete);
	unwrap(await from.wallet.refreshWallet({}));
	const transfer = (await from.adapter.freighter.listTransfers()).find(
		(item) => item.id === parcel.id
	);
	assert(transfer?.anchorTxid, 'the transfer has no anchor transaction');
	return {
		to,
		receive,
		anchorTxid: transfer.anchorTxid,
		fee: BigInt(sent.fee ?? '0'),
		returned: BigInt(from.wallet.getBalance()) - walletBefore,
		released: lockedBefore - (await from.adapter.tapLockedSats())
	};
};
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
	assetId: Buffer,
	// The Bitcoin of the channel and how much of it starts on the peer's
	// side, and the units it is funded with.
	terms: {
		fundingSatoshis?: bigint;
		pushMsat?: bigint;
		units?: bigint;
		assets?: lightning.AssetBalance[];
		groupKey?: Buffer;
		pendingChannelId?: Buffer;
	} = {}
): Promise<{
	pendingChannelId: Buffer;
	channelId: Buffer;
	request: Parameters<Service['openChannel']>[0];
}> => {
	unwrap(await left.wallet.refreshWallet({}));
	const request = {
		pendingChannelId: terms.pendingChannelId ?? randomBytes(32),
		peer: nodeKey(right),
		assets: terms.assets ?? [{ assetId, amount: terms.units ?? CHANNEL_UNITS }],
		...(terms.groupKey ? { groupKey: terms.groupKey } : {}),
		fundingSatoshis: terms.fundingSatoshis ?? 2_000_000n,
		pushMsat: terms.pushMsat ?? 500_000_000n,
		feeRate: 1,
		maxFee: 10_000n
	};
	const opened = await left.service.openChannel(request);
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
	return { ...opened, request };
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
	const told = new Map<string, string>();
	try {
		await until(
			label,
			async () => {
				for (const [host] of expected) {
					await host.service.resume();
					const reports = await host.service.recovery.resume(channelId);
					if (VERBOSE)
						for (const report of reports) {
							const said = JSON.stringify(
								{ errors: report.errors, superseded: report.superseded },
								(_key, value: unknown) =>
									typeof value === 'bigint' ? value.toString() : value
							);
							if (said !== told.get(host.name)) {
								told.set(host.name, said);
								console.log(`   ${host.name} recovery: ${said}`);
							}
						}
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

/** The mid of the primary of step 11: a million units a BTC, a unit for 100 sat. */
const PRIMARY_MID: rfq.FixedPoint = { coefficient: 1_000_000n, scale: 0 };
/** What each side of the primary's price is off the mid: 1%. */
const PRIMARY_SPREAD_PPM = 10_000;
/** How long a quote of the primary lives, in seconds. */
const PRIMARY_LIFETIME_SECONDS = 600;
const MILLIONTHS = 1_000_000n;
const ceilDiv = (dividend: bigint, divisor: bigint): bigint =>
	(dividend + divisor - 1n) / divisor;
/** A BTC in millisatoshis, at the scale of the primary's mid. */
const PRIMARY_BTC =
	rfq.MILLI_SATOSHIS_PER_BTC * 10n ** BigInt(PRIMARY_MID.scale);
/** The Bitcoin an asset HTLC carries on a channel of this dust limit, as the adapter makes it. */
const carrierOf = (dustLimitSatoshis: bigint): bigint =>
	(dustLimitSatoshis + 1n) * 1000n > 354_000n
		? (dustLimitSatoshis + 1n) * 1000n
		: 354_000n;
/**
 * The rate the primary quotes for being paid `units` (bitcoin in, units
 * out), worked out here as the library is to: the bid, the mid less the
 * spread rounded down, lowered so that the invoice's face also covers the
 * carrier the primary pays with the units.
 */
const bidFor = (units: bigint, carrierMsat: bigint): rfq.FixedPoint => {
	const bid = {
		coefficient:
			(PRIMARY_MID.coefficient * (MILLIONTHS - BigInt(PRIMARY_SPREAD_PPM))) /
			MILLIONTHS,
		scale: PRIMARY_MID.scale
	};
	const target =
		rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, bid) +
		carrierMsat;
	return {
		coefficient: (units * PRIMARY_BTC) / target,
		scale: PRIMARY_MID.scale
	};
};
/**
 * The rate the primary quotes for a payment of `milliSatoshi` made with
 * units (units in, bitcoin out): the ask, the mid and the spread rounded
 * up, raised until the units a payer who rounds down sends are worth the
 * payment at the ask.
 */
const askFor = (milliSatoshi: bigint): rfq.FixedPoint => {
	const ask = ceilDiv(
		PRIMARY_MID.coefficient * (MILLIONTHS + BigInt(PRIMARY_SPREAD_PPM)),
		MILLIONTHS
	);
	const need = ceilDiv(milliSatoshi * ask, PRIMARY_BTC);
	return {
		coefficient: ceilDiv(need * PRIMARY_BTC, milliSatoshi),
		scale: PRIMARY_MID.scale
	};
};
/** The units a payer who rounds down sends for `milliSatoshi` at `rate`. */
const unitsAt = (milliSatoshi: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.scaleFixedPoint(rfq.milliSatoshiToUnits(milliSatoshi, rate), 0)
		.coefficient;

/** Whether the engine forwards payments with an asset leg: its contract names prepareForward. */
const forwardsWithAssets = (): boolean => {
	const surfaces = (
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces?: readonly unknown[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces;
	const named = Array.isArray(surfaces) && surfaces.includes('prepareForward');
	console.log(
		`Forwards with an asset leg: ${named ? 'run' : 'not run, the engine names no prepareForward'}`
	);
	return named;
};

/** An ordinary channel from `left` to `right`, open and confirmed. Returns its ID. */
const openOrdinary = async (
	left: Host,
	right: Host,
	fundingSatoshis: bigint,
	pushMsat: bigint
): Promise<Buffer> => {
	unwrap(await left.wallet.refreshWallet({}));
	const opened = left.node.openChannel(
		right.node.getNodeId(),
		fundingSatoshis,
		pushMsat,
		1
	);
	let channelId: Buffer | undefined;
	await until('ordinary funding broadcast', async () => {
		channelId = opened.getChannelId() ?? undefined;
		const txid = channelId && left.node.getChannel(channelId)?.fundingTxid;
		return !!txid && (await mempoolHas(txid));
	});
	await mine(6);
	await until(
		'ordinary channel ready',
		() =>
			[left, right].every(
				(host) =>
					host.node.getChannel(channelId!)?.state ===
					native.channel.ChannelState.NORMAL
			),
		120000,
		() =>
			[left, right]
				.map(
					(host) =>
						`${host.name}: ${String(host.node.getChannel(channelId!)?.state)}`
				)
				.join(', ')
	);
	return channelId!;
};

/** Pays `invoice` in Bitcoin from `from`'s node, and says how the payment ended. */
const payBitcoin = async (
	from: Host,
	invoice: string
): Promise<'complete' | 'failed'> => {
	const paymentHash = native.invoice.decode(invoice).paymentHash;
	const { COMPLETED, FAILED } = native.node.PaymentStatus;
	try {
		from.node.sendPayment(invoice);
	} catch (error) {
		noted(from.name)(error);
		return 'failed';
	}
	let status: unknown;
	await until(`${from.name}'s Bitcoin payment`, () => {
		status = from.node.getPayment(paymentHash)?.status;
		return status === COMPLETED || status === FAILED;
	});
	return status === COMPLETED ? 'complete' : 'failed';
};

/**
 * 11. A primary: a node that converts between bitcoin and the asset for
 * the wallets behind it, at the rate its application gives. Alice and bob
 * each hold an asset channel with it, and carol an ordinary one. Each of the
 * three directions settles at its quote's rate, with every side's units and
 * Bitcoin moved as the quote says. Bob then opens an ordinary channel with
 * alice: an asset invoice of his carries its quote's hint alone and offers
 * basic_mpp, and is paid through that hint with Bitcoin and with units. A
 * second payment under one quote and a quote past its expiry are refused.
 *
 * 12, before the closes: dave pays one of bob's asset invoices in two parts
 * through the primary.
 *
 * 13, before the closes: alice opens a second asset channel with the
 * primary and pays a Bitcoin invoice of carol's in two parts, one over each
 * of her asset channels.
 *
 * The asset channels are then closed, so that every unit is on the chain
 * again.
 */
const primaryStep = async (
	alice: Host,
	bob: Host,
	assetId: Buffer,
	genesis: ReturnType<typeof asset.decodeAsset>['genesis'],
	directory: string
): Promise<{ primary: Host; carol: Host; dave: Host }> => {
	// The primary's clock, which the example moves past a quote's expiry.
	const clock = { offset: 0n };
	const primaryNow = (): bigint =>
		BigInt(Math.floor(Date.now() / 1000)) + clock.offset;
	const named = { assetId };
	const price = {
		asset: named,
		rate: (): rfq.FixedPoint => PRIMARY_MID,
		spreadPpm: PRIMARY_SPREAD_PPM,
		maxUnitsOut: CHANNEL_UNITS,
		maxUnitsIn: CHANNEL_UNITS,
		lifetimeSeconds: PRIMARY_LIFETIME_SECONDS
	};
	const pricePolicy: PrimaryPricePolicy = { assets: [price], now: primaryNow };
	const mnemonicP = generateMnemonic(),
		mnemonicC = generateMnemonic();
	const primary = await startHost(
		'primary',
		mnemonicP,
		await makeWallet('lightningP', mnemonicP),
		join(directory, 'primary.sqlite'),
		undefined,
		{
			primary: pricePolicy,
			now: primaryNow
		}
	);
	hosts.push(primary);
	const carol = await startHost(
		'carol',
		mnemonicC,
		await makeWallet('lightningC', mnemonicC),
		join(directory, 'carol.sqlite')
	);
	hosts.push(carol);
	for (const other of [alice, bob, carol]) await connect(other, primary);
	// Bob asks the primary before it has any units or channels.
	const primaryPeer = nodeKey(primary);
	const offered = await bob.service.listPeerAssetIds(primaryPeer);
	assert.deepEqual(offered, [assetId]);
	const selected = { assetId: offered[0] };
	// The units the primary pays bob with, sent to it on the chain.
	const sent = await sendOn(alice, primary, genesis, CHANNEL_UNITS);
	await primary.adapter.freighter.receive(sent.receive);
	await until(
		'the primary holds the units it was sent',
		async () => (await assetBalance(primary, assetId)) === CHANNEL_UNITS
	);
	const aliceOnChain = await assetBalance(alice, assetId);
	const bobOnChain = await assetBalance(bob, assetId);
	assert(
		aliceOnChain >= CHANNEL_UNITS,
		`alice holds ${aliceOnChain} units, too few to open a channel`
	);
	const into = await timed('open, alice to the primary', () =>
		open(alice, primary, assetId)
	);
	const out = await timed('open, the primary to bob', () =>
		open(primary, bob, assetId)
	);
	// Carol's side pays bob's invoices, and the primary's side pays carol.
	const ordinary = await timed('open, carol to the primary, ordinary', () =>
		openOrdinary(carol, primary, 1_000_000n, 400_000_000n)
	);
	// The terms the primary forwards at over its asset channels: no fee,
	// and the 40 blocks an asset forward needs. Its node sends them to the
	// peer of each channel in a channel_update, and bob's asset invoices
	// name them in their hint.
	const primaryTerms = {
		feeBaseMsat: 0,
		feeProportionalMillionths: 0,
		cltvExpiryDelta: 40
	};
	for (const channelId of [into.channelId, out.channelId]) {
		primary.node.setChannelPolicy(channelId, primaryTerms);
		assert.equal(primary.node.getChannelPolicy(channelId)?.cltvExpiryDelta, 40);
	}
	// A forward with an asset leg is refused unless the fee coins ready pay
	// to claim every asset HTLC on the chain: two for the forward with both.
	// An engine that reports `reserve` (Beignet 0.44.0) counts only coins
	// ready, so a block is mined while the primary's coins are made; one
	// without it counted a split it could still make.
	type Pool = {
		available?: boolean;
		feeCoins?: { ready: number };
		preparation?: { splitCoins?: number };
		reserve?: { need: number; fundable: number };
	};
	const poolSays = (): string =>
		JSON.stringify(
			primary.host.fixedOutputFeeStatus(),
			(_key, value: unknown) =>
				typeof value === 'bigint' ? value.toString() : value
		);
	/** Waits until the primary's fee coins ready pay to claim `count` asset HTLCs at once. */
	const feeCoinsReady = async (count: number): Promise<void> => {
		let minedAt = 0;
		await until(
			`the primary's fee coins pay for ${count} asset HTLCs`,
			async () => {
				const pool = primary.host.fixedOutputFeeStatus() as Pool | undefined;
				if (pool?.available !== true) return false;
				if (pool.reserve === undefined)
					return (
						(pool.feeCoins?.ready ?? 0) + (pool.preparation?.splitCoins ?? 0) >=
						count
					);
				if (pool.reserve.fundable - pool.reserve.need >= count) return true;
				if (Date.now() - minedAt >= 3000) {
					minedAt = Date.now();
					await mine();
				}
				return false;
			},
			120000,
			poolSays
		);
		console.log(`   the primary's fee coin pool: ${poolSays()}`);
	};
	await feeCoinsReady(2);
	const unitsOn = (host: Host, channelId: Buffer): bigint =>
		host.node.getAuxiliaryChannelInfo(channelId)!.localAssetBalance;
	const msatOn = (host: Host, channelId: Buffer): bigint =>
		host.node.getChannel(channelId)!.localBalanceMsat;
	/** Every balance the step moves, on each side of each channel. */
	const balances = (): Record<string, bigint> => ({
		aliceUnits: unitsOn(alice, into.channelId),
		primaryUnitsIn: unitsOn(primary, into.channelId),
		primaryUnitsOut: unitsOn(primary, out.channelId),
		bobUnits: unitsOn(bob, out.channelId),
		aliceMsat: msatOn(alice, into.channelId),
		primaryMsatIn: msatOn(primary, into.channelId),
		primaryMsatOut: msatOn(primary, out.channelId),
		bobMsat: msatOn(bob, out.channelId),
		carolMsat: msatOn(carol, ordinary),
		primaryMsatOrdinary: msatOn(primary, ordinary)
	});
	/** What moved since `before`: only the balances that changed. */
	const moved = (before: Record<string, bigint>): Record<string, bigint> => {
		const now = balances();
		return Object.fromEntries(
			Object.entries(now)
				.map(([key, value]): [string, bigint] => [key, value - before[key]])
				.filter(([, change]) => change !== 0n)
		);
	};
	const settled = (): Promise<void> =>
		until('every HTLC of the step removed for good', () =>
			[
				[alice, into.channelId],
				[primary, into.channelId],
				[primary, out.channelId],
				[bob, out.channelId],
				[carol, ordinary],
				[primary, ordinary]
			].every(
				([host, channelId]) =>
					(host as Host).node.getRawChannel(channelId as Buffer)!.getFullState()
						.htlcs.size === 0
			)
		);
	const bobPaid = (paymentHash: Buffer, units: bigint): Promise<void> =>
		until('bob reads his invoice paid', () =>
			bob.service
				.invoices()
				.some(
					(item) =>
						item.paymentHash.equals(paymentHash) &&
						item.status === 'paid' &&
						item.receivedAssetAmount === units
				)
		);
	// The carriers: the primary pays bob's, and keeps alice's.
	const carrierOut = carrierOf(
		primary.node.getAuxiliaryChannelInfo(out.channelId)!.dustLimitSatoshis
	);
	const carrierIn = carrierOf(
		alice.node.getAuxiliaryChannelInfo(into.channelId)!.dustLimitSatoshis
	);
	// The primary withdraws the selected asset while the channel can still pay.
	pricePolicy.assets = [];
	const invoiceCount = bob.service.invoices().length;
	await assert.rejects(
		bob.service.quoteInvoice({
			asset: selected,
			amount: 100n,
			peer: primaryPeer
		}),
		{
			code: 'ERR_BEIGNET_LN_NO_QUOTE',
			details: {
				peerCode: rfq.RejectCode.PriceOracleUnavailable,
				peerMessage: 'Quote is unavailable'
			}
		}
	);
	assert.equal(bob.service.invoices().length, invoiceCount);
	assert.deepEqual(await bob.service.listPeerAssetIds(primaryPeer), []);
	pricePolicy.assets = [price];
	assert.deepEqual(await bob.service.listPeerAssetIds(primaryPeer), [assetId]);
	/** Bob's invoice for `units`, under a quote the primary gave him at its bid. */
	const bobInvoice = async (
		units: bigint
	): Promise<{
		quote: Awaited<ReturnType<Service['quoteInvoice']>>;
		invoice: Awaited<ReturnType<Service['createInvoice']>>;
	}> => {
		const quote = await bob.service.quoteInvoice({
			asset: selected,
			amount: units,
			peer: primaryPeer
		});
		assert.deepEqual(quote.assetRate, bidFor(units, carrierOut));
		const invoice = await bob.service.createInvoice({
			quoteId: quote.quoteId
		});
		assert.equal(
			invoice.milliSatoshi,
			rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, quote.assetRate)
		);
		// Its hint names the primary's own terms for the channel, which bob
		// holds from the primary's channel_update, so a payer pays the
		// primary no fee, as every figure of these steps counts. Without
		// them it would name lnd's defaults (`ASSET_HINT_DEFAULT_TERMS`), and
		// each HTLC would pay the primary 1,000 msat and a millionth of its
		// amount, which no figure here counts.
		const hop = native.invoice.decode(invoice.bolt11).routingHints?.[0]?.[0];
		assert.deepEqual(
			hop && {
				feeBaseMsat: hop.feeBaseMsat,
				feeProportionalMillionths: hop.feeProportionalMillionths,
				cltvExpiryDelta: hop.cltvExpiryDelta
			},
			primaryTerms,
			"bob's asset invoice names other terms than the primary's for their channel"
		);
		return { quote, invoice };
	};

	// Bitcoin in, asset out: carol pays bob's asset invoice with Bitcoin.
	{
		const before = balances();
		const { invoice } = await bobInvoice(100n);
		assert.equal(await payBitcoin(carol, invoice.bolt11), 'complete');
		await bobPaid(invoice.paymentHash, 100n);
		await settled();
		assert.deepEqual(moved(before), {
			primaryUnitsOut: -100n,
			bobUnits: 100n,
			primaryMsatOut: -carrierOut,
			bobMsat: carrierOut,
			carolMsat: -invoice.milliSatoshi,
			primaryMsatOrdinary: invoice.milliSatoshi
		});
	}
	// Asset in, bitcoin out: alice pays carol's Bitcoin invoice with units.
	{
		const before = balances();
		const amountMsat = 50_001_000n;
		const invoice = carol.node.createInvoice({
			amountMsat,
			description: 'paid with units through the primary',
			expiry: 3600
		}) as { bolt11: string; paymentHash: Buffer };
		const priced = await alice.service.quotePayment({
			invoice: invoice.bolt11,
			asset: named,
			channelId: into.channelId
		});
		// What alice sends the primary, every fee beyond it included: none.
		assert.equal(priced.milliSatoshi, amountMsat);
		assert.deepEqual(priced.assetRate, askFor(amountMsat));
		assert.equal(priced.assetAmount, unitsAt(amountMsat, priced.assetRate));
		const paid = await alice.service.payInvoice({
			quoteId: priced.quoteId,
			maxAssetAmount: priced.assetAmount
		});
		assert.equal(paid.assetAmount, priced.assetAmount);
		await until(
			"alice's payment to carol",
			() => alice.service.payment(invoice.paymentHash)?.status !== 'pending'
		);
		assert.equal(
			alice.service.payment(invoice.paymentHash)?.status,
			'complete'
		);
		await settled();
		assert.deepEqual(moved(before), {
			aliceUnits: -priced.assetAmount,
			primaryUnitsIn: priced.assetAmount,
			aliceMsat: -carrierIn,
			primaryMsatIn: carrierIn,
			carolMsat: amountMsat,
			primaryMsatOrdinary: -amountMsat
		});
	}
	// Asset in, asset out: alice pays bob's asset invoice with units.
	{
		const before = balances();
		const { invoice } = await bobInvoice(50n);
		const priced = await alice.service.quotePayment({
			invoice: invoice.bolt11,
			asset: named,
			channelId: into.channelId
		});
		assert.equal(priced.milliSatoshi, invoice.milliSatoshi);
		assert.deepEqual(priced.assetRate, askFor(invoice.milliSatoshi));
		assert.equal(
			priced.assetAmount,
			unitsAt(invoice.milliSatoshi, priced.assetRate)
		);
		await alice.service.payInvoice({
			quoteId: priced.quoteId,
			maxAssetAmount: priced.assetAmount
		});
		await until(
			"alice's payment to bob",
			() => alice.service.payment(invoice.paymentHash)?.status !== 'pending'
		);
		assert.equal(
			alice.service.payment(invoice.paymentHash)?.status,
			'complete'
		);
		await bobPaid(invoice.paymentHash, 50n);
		await settled();
		assert.deepEqual(moved(before), {
			aliceUnits: -priced.assetAmount,
			primaryUnitsIn: priced.assetAmount,
			primaryUnitsOut: -50n,
			bobUnits: 50n,
			aliceMsat: -carrierIn,
			primaryMsatIn: carrierIn,
			primaryMsatOut: -carrierOut,
			bobMsat: carrierOut
		});
	}
	// A wallet that also holds an ordinary channel: bob opens one with
	// alice. The asset invoices he makes carry their quote's hint alone and
	// offer basic_mpp, since bob's node collects the parts of an asset
	// payment, the primary's channel with him holds two HTLCs at once toward
	// him (eight each way), and a unit at the quote's rate (about 102 sat) is
	// worth less than the carrier (355 sat). Carol pays one with Bitcoin and
	// alice one with units, each in one HTLC through that hint: nothing moves
	// on his ordinary channel.
	{
		await connect(bob, alice);
		const bobOrdinary = await timed('open, bob to alice, ordinary', () =>
			openOrdinary(bob, alice, 1_000_000n, 400_000_000n)
		);
		const onOrdinary = (): bigint[] =>
			[bob, alice].map((host) => msatOn(host, bobOrdinary));
		const atOpen = onOrdinary();
		/** Bob's invoice for `units`, checked to carry only its quote's hint and to offer basic_mpp. */
		const throughQuote = async (
			units: bigint
		): Promise<Awaited<ReturnType<Service['createInvoice']>>> => {
			const { quote, invoice } = await bobInvoice(units);
			const alias = Buffer.alloc(8);
			alias.writeBigUInt64BE(rfq.quoteIdToScid(quote.quoteId));
			const decoded = native.invoice.decode(invoice.bolt11);
			assert.deepEqual(
				(decoded.routingHints ?? []).map((hint) =>
					hint.map(
						(hop) =>
							`${hop.pubkey.toString('hex')}/${hop.shortChannelId.toString('hex')}`
					)
				),
				[[`${primary.node.getNodeId()}/${alias.toString('hex')}`]],
				"bob's asset invoice carries a hint besides its quote's"
			);
			// A payer may split the payment: the string offers basic_mpp, and
			// the invoice's view says so.
			assert.equal(
				decoded.featureBits?.hasFeature(native.features.Feature.BASIC_MPP) ??
					false,
				true,
				"bob's asset invoice offers no basic_mpp"
			);
			assert.equal(invoice.inParts, true, "bob's invoice view says no parts");
			return invoice;
		};
		// Bitcoin in, asset out.
		{
			const before = balances();
			const invoice = await throughQuote(30n);
			assert.equal(await payBitcoin(carol, invoice.bolt11), 'complete');
			await bobPaid(invoice.paymentHash, 30n);
			await settled();
			assert.deepEqual(moved(before), {
				primaryUnitsOut: -30n,
				bobUnits: 30n,
				primaryMsatOut: -carrierOut,
				bobMsat: carrierOut,
				carolMsat: -invoice.milliSatoshi,
				primaryMsatOrdinary: invoice.milliSatoshi
			});
		}
		// Asset in, asset out.
		{
			const before = balances();
			const invoice = await throughQuote(30n);
			const priced = await alice.service.quotePayment({
				invoice: invoice.bolt11,
				asset: named,
				channelId: into.channelId
			});
			await alice.service.payInvoice({
				quoteId: priced.quoteId,
				maxAssetAmount: priced.assetAmount
			});
			await until(
				"alice's payment to bob through his quote's hint",
				() => alice.service.payment(invoice.paymentHash)?.status !== 'pending'
			);
			assert.equal(
				alice.service.payment(invoice.paymentHash)?.status,
				'complete'
			);
			await bobPaid(invoice.paymentHash, 30n);
			await settled();
			assert.deepEqual(moved(before), {
				aliceUnits: -priced.assetAmount,
				primaryUnitsIn: priced.assetAmount,
				primaryUnitsOut: -30n,
				bobUnits: 30n,
				aliceMsat: -carrierIn,
				primaryMsatIn: carrierIn,
				primaryMsatOut: -carrierOut,
				bobMsat: carrierOut
			});
		}
		assert.deepEqual(
			onOrdinary(),
			atOpen,
			"a payment of bob's asset invoices moved Bitcoin on his ordinary channel"
		);
	}
	// A second payment under one quote. A wallet makes one invoice under a
	// quote and refuses a second, so no payer is given two. A second HTLC
	// under a quote the primary already spent, which only a payer that
	// builds its own route could send, is refused by the primary in the
	// adapter tests (lightning-primary.test.ts, "a spent quote").
	{
		const { quote, invoice } = await bobInvoice(20n);
		await assert.rejects(
			bob.service.createInvoice({ quoteId: quote.quoteId }),
			(error: unknown) => String(error).includes('ERR_BEIGNET_LN_QUOTE_EXPIRED')
		);
		assert.equal(await payBitcoin(carol, invoice.bolt11), 'complete');
		await bobPaid(invoice.paymentHash, 20n);
		await settled();
	}
	// A quote past its expiry: the primary's clock is moved past it before
	// carol pays the invoice it priced.
	{
		const { quote, invoice } = await bobInvoice(20n);
		const before = balances();
		clock.offset = quote.expiresAt - BigInt(Math.floor(Date.now() / 1000)) + 1n;
		try {
			assert.equal(await payBitcoin(carol, invoice.bolt11), 'failed');
			await settled();
		} finally {
			clock.offset = 0n;
		}
		assert.deepEqual(moved(before), {});
		assert(
			!bob.service
				.invoices()
				.some(
					(item) =>
						item.paymentHash.equals(invoice.paymentHash) &&
						item.status === 'paid'
				),
			'bob was paid under an expired quote'
		);
	}
	// 12. A payment in parts. Dave pays bob's asset invoice of 500 units
	// with Bitcoin over two ordinary channels with the primary, neither of
	// which carries it alone. The invoice offers basic_mpp, so dave's node
	// splits the payment, one part over each channel. The primary forwards
	// each part as an asset HTLC of its own: the units its amount comes to
	// at the quote's rate, rounded down, and a carrier. Bob's node collects
	// the two and settles them together once what they declare reaches the
	// total, each valued by bob's wallet at what it declares. At the
	// primary's mid and spread a quote of 500 units has a face of about
	// 50,860 sat, which pays one carrier of 355 sat and leaves a margin of
	// about 505 sat over what the units are worth at the mid. The primary
	// forwards a part only when what it pays covers its units at the mid and
	// its own carrier: every part from 20,955 sat (206 units, worth 20,600
	// sat at the mid) does, about two fifths of the face. Dave's channels
	// are sized so that each of his two parts is well above that.
	const mnemonicD = generateMnemonic();
	const dave = await startHost(
		'dave',
		mnemonicD,
		await makeWallet('lightningD', mnemonicD),
		join(directory, 'dave.sqlite')
	);
	hosts.push(dave);
	await connect(dave, primary);
	// 29,000 sat each, all on dave's side. Dave's node caps each channel at
	// what it can send now: the channel less the reserve the primary asks
	// (546 sat) and the commitment's cost to its funder at twice its feerate
	// with two HTLCs more (about 1,402 sat at 253 sat/kw), about 27,052 sat.
	// Its sender tries the whole payment, which neither channel carries,
	// then half of it, which either does, and widens that part to what its
	// channel can send: parts of about 27,052 and 23,808 sat, or two halves
	// of 25,430 sat where it does not widen. Each is over the least part by
	// about 2,850 sat or more, and since no part is over 29,000 sat, the
	// other is at least 21,860 sat however little the reserve and the
	// commitment take. Together the channels can send about 3,240 sat more
	// than the face, so the payment still routes at a commitment feerate of
	// up to about 800 sat/kw. At 40,000 sat each the second part would be
	// about 12,800 sat, which the primary refuses.
	const daveSatoshis = 29_000n;
	const daveOne = await timed(
		'open, dave to the primary, ordinary, the first',
		() => openOrdinary(dave, primary, daveSatoshis, 0n)
	);
	const daveTwo = await timed(
		'open, dave to the primary, ordinary, the second',
		() => openOrdinary(dave, primary, daveSatoshis, 0n)
	);
	let partsSaid = '';
	{
		// Two asset HTLCs leave the primary at once, one for each part.
		await feeCoinsReady(2);
		/** The balances the payment moves: dave's two channels, and the primary's with bob. */
		const partsSide = (): Record<string, bigint> => ({
			daveMsatOne: msatOn(dave, daveOne),
			primaryMsatOne: msatOn(primary, daveOne),
			daveMsatTwo: msatOn(dave, daveTwo),
			primaryMsatTwo: msatOn(primary, daveTwo),
			primaryUnitsOut: unitsOn(primary, out.channelId),
			bobUnits: unitsOn(bob, out.channelId),
			primaryMsatOut: msatOn(primary, out.channelId),
			bobMsat: msatOn(bob, out.channelId)
		});
		const ascending = (one: bigint, other: bigint): number =>
			one < other ? -1 : one > other ? 1 : 0;
		const { quote, invoice } = await bobInvoice(500n);
		assert.equal(
			native.invoice
				.decode(invoice.bolt11)
				.featureBits?.hasFeature(native.features.Feature.BASIC_MPP) ?? false,
			true,
			"bob's asset invoice of 500 units offers no basic_mpp"
		);
		assert.equal(invoice.inParts, true, "bob's invoice view says no parts");
		const before = partsSide();
		/** What `units` of the asset are worth at the primary's mid, in millisatoshis. */
		const atMid = (units: bigint): bigint =>
			rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, PRIMARY_MID);
		/** Whether a part of `milliSatoshi` pays the primary its units at the mid and its own carrier. */
		const paysItsWay = (milliSatoshi: bigint): boolean =>
			milliSatoshi - atMid(unitsAt(milliSatoshi, quote.assetRate)) >=
			carrierOut;
		// What each of dave's channels can send now, as his node's sender
		// caps it: neither pays the invoice alone, the two together do.
		const sendable = [daveOne, daveTwo].map((channelId) =>
			dave.node.getRawChannel(channelId)!.getSpendableOutboundMsat()
		);
		for (const can of sendable)
			assert(
				can < invoice.milliSatoshi,
				`one of dave's channels can send ${can} msat, enough to pay ${invoice.milliSatoshi} alone`
			);
		assert(
			sendable[0] + sendable[1] >= invoice.milliSatoshi,
			`dave's two channels can send ${sendable[0] + sendable[1]} msat together, too little to pay ${invoice.milliSatoshi}`
		);
		// His node splits the payment into halves, or into what one channel
		// can send and the rest. Each part of either pays its own way, and so
		// does any split between them, since every part over the least one
		// does.
		const half = invoice.milliSatoshi / 2n;
		for (const part of [
			half,
			invoice.milliSatoshi - half,
			...sendable,
			...sendable.map((can) => invoice.milliSatoshi - can)
		])
			assert(
				paysItsWay(part),
				`a part of ${part} msat would not pay the primary its units at the mid and its own carrier, so the primary would refuse it`
			);
		assert.equal(await payBitcoin(dave, invoice.bolt11), 'complete');
		const hash = invoice.paymentHash.toString('hex');
		/** Bob's own record of what each HTLC brought, by `<channel id>:<HTLC id>`. */
		const receivedRow = (): Record<string, string> => {
			const raw = bob.store.transaction((tx) =>
				tx.get(`tap/channel/v1/received/${hash}`)
			);
			return raw === undefined
				? {}
				: (JSON.parse(raw) as Record<string, string>);
		};
		const unitsIn = (row: Record<string, string>): bigint =>
			Object.values(row).reduce((total, units) => total + BigInt(units), 0n);
		// Waits on the step's own figures: two HTLCs counted, and the invoice
		// read paid with what they brought.
		await until('bob reads his invoice paid by two HTLCs', () => {
			const row = receivedRow();
			return (
				Object.keys(row).length === 2 &&
				bob.service
					.invoices()
					.some(
						(item) =>
							item.paymentHash.equals(invoice.paymentHash) &&
							item.status === 'paid' &&
							item.receivedAssetAmount === unitsIn(row)
					)
			);
		});
		await until('every HTLC of the payment in parts removed for good', () =>
			(
				[
					[dave, daveOne],
					[primary, daveOne],
					[dave, daveTwo],
					[primary, daveTwo],
					[primary, out.channelId],
					[bob, out.channelId]
				] as const
			).every(
				([host, channelId]) =>
					host.node.getRawChannel(channelId)!.getFullState().htlcs.size === 0
			)
		);
		const row = receivedRow();
		const received = unitsIn(row);
		// Bob's node settled two parts, each at the value bob's wallet gave
		// it: what the part declared. The wallet's record names the same two
		// HTLCs, each with the units its amount comes to at the quote's rate,
		// rounded down, so each is less than one unit short of what it
		// declares.
		const record = bob.node.getPayment(invoice.paymentHash);
		assert.equal(record?.status, native.node.PaymentStatus.COMPLETED);
		const values = JSON.parse(
			record?.metadata?._auxiliaryReceivedParts ?? '{}'
		) as Record<string, string>;
		assert.deepEqual(
			Object.keys(values).sort(),
			Object.keys(row).sort(),
			"bob's node and his wallet name other HTLCs of the payment"
		);
		assert.equal(
			Object.keys(values).length,
			2,
			'the payment was not in two parts'
		);
		let declared = 0n;
		for (const [key, value] of Object.entries(values)) {
			declared += BigInt(value);
			assert.equal(
				BigInt(row[key]),
				unitsAt(BigInt(value), quote.assetRate),
				`the part ${key} declares ${value} msat and carried ${row[key]} units`
			);
		}
		assert.equal(declared, invoice.milliSatoshi);
		// What the face comes to at the rate, rounded down, or one unit
		// less: each of the two parts rounds down on its own. Under 500 by
		// up to one unit for each part, the face's own rounding included.
		const faceUnits = unitsAt(invoice.milliSatoshi, quote.assetRate);
		assert(
			(received === faceUnits || received === faceUnits - 1n) &&
				500n - received <= 2n,
			`bob received ${received} units for 500, whose face comes to ${faceUnits}`
		);
		// Each of dave's channels carried one part, and the two the face,
		// with no fee. The primary paid bob the units and one carrier for
		// each part.
		const after = partsSide();
		const change = Object.fromEntries(
			Object.entries(after).map(([key, value]): [string, bigint] => [
				key,
				value - before[key]
			])
		);
		const [one, two] = [-change.daveMsatOne, -change.daveMsatTwo];
		assert(one > 0n && two > 0n, "one of dave's channels carried no part");
		assert.deepEqual(
			[one, two].sort(ascending),
			Object.values(values).map(BigInt).sort(ascending),
			"the parts bob's node settled are not what left dave's channels"
		);
		assert.deepEqual(change, {
			daveMsatOne: -one,
			primaryMsatOne: one,
			daveMsatTwo: -two,
			primaryMsatTwo: two,
			primaryUnitsOut: -received,
			bobUnits: received,
			primaryMsatOut: -2n * carrierOut,
			bobMsat: 2n * carrierOut
		});
		// What the primary was paid for each part, the amount it declared
		// (the parts left dave's channels as they declared, with no fee),
		// covers the part's units at the mid and the carrier sent with them.
		for (const [key, value] of Object.entries(values)) {
			const units = BigInt(row[key]);
			assert(
				BigInt(value) - atMid(units) >= carrierOut,
				`the primary was paid ${value} msat for the part ${key}, less than its ${units} units at the mid (${atMid(units)} msat) and its carrier (${carrierOut} msat)`
			);
		}
		// Over the payment the primary is ahead at the mid: what it was paid
		// on dave's channels, less the carriers it paid bob and the units it
		// gave him.
		const ahead =
			change.primaryMsatOne +
			change.primaryMsatTwo +
			change.primaryMsatOut -
			atMid(-change.primaryUnitsOut);
		assert(
			ahead > 0n,
			`the primary's net over the payment is ${ahead} msat at the mid`
		);
		// The quote is spent on both sides. The primary reserved each part
		// at its own units, bob each HTLC at its units, and every one of
		// them settled: nothing is left reserved in either book.
		const wallClock = (): bigint => BigInt(Math.floor(Date.now() / 1000));
		const books = [
			[primary, nodeKey(bob)],
			[bob, nodeKey(primary)]
		] as const;
		for (const [host, peer] of books) {
			const book = new lightning.QuoteBook(host.store, { now: wallClock });
			const stored = book.get(peer, quote.quoteId);
			assert.equal(stored?.spent, true, `${host.name} holds the quote unspent`);
			assert.deepEqual(
				stored.reservations
					.map((reservation) => [
						BigInt(reservation.assetAmount),
						reservation.state
					])
					.sort(([a], [b]) => ascending(a as bigint, b as bigint)),
				Object.values(row)
					.map(BigInt)
					.sort(ascending)
					.map((units) => [units, 'settled']),
				`${host.name} reserved the parts of the quote otherwise`
			);
			assert(
				!book
					.list()
					.some((kept) =>
						kept.reservations.some(
							(reservation) => reservation.state === 'reserved'
						)
					),
				`${host.name} holds a reservation still reserved`
			);
		}
		partsSaid = `12. Dave paid bob's asset invoice of 500 units in two parts, one over each of his two ordinary channels with the primary, neither enough alone: the primary forwarded each as an asset HTLC with the units its amount comes to and a carrier of its own, was paid for each part at least its units at the mid and its carrier, ${ahead} msat ahead over the payment at the mid, and bob's node settled the two as one payment, bob receiving ${received} units, with the quote spent and nothing left reserved.`;
	}
	// 13. A payment in parts that a wallet sends. Alice opens a second asset
	// channel with the primary, of 300 units, so that neither of her two
	// channels holds the units of a payment of 55,000 sat at the primary's
	// ask, and the two together do: 556 units at 1,010,910 units a BTC, the
	// ask raised for the payer's rounding, against about 404 units left on
	// her first channel. Carol makes a Bitcoin invoice for it, which offers
	// basic_mpp. Alice's wallet quotes it naming no channel: under one quote,
	// it goes in two parts as even as her channels allow, one over each,
	// each with a carrier of its own and the fewest units worth its amount at
	// the quote's rate. The primary takes each part at what its units are
	// worth at the ask, forwards it to carol over the ordinary channel, and
	// carol's node settles the two as one payment. Only the split over two
	// channels runs here: every ordinary channel of the run is a private one
	// reached through an invoice's hint, which carries no HTLC maximum, so no
	// payer sees a route's limit; the split by such a limit is in the
	// adapter's tests.
	const SECOND_UNITS = 300n;
	const aliceBeforeSecond = await assetBalance(alice, assetId);
	assert(
		aliceBeforeSecond >= SECOND_UNITS,
		`alice holds ${aliceBeforeSecond} units on the chain, too few for a second channel of ${SECOND_UNITS}`
	);
	const second = await timed('open, alice to the primary, a second', () =>
		open(alice, primary, assetId, {
			units: SECOND_UNITS,
			fundingSatoshis: 1_000_000n,
			pushMsat: 250_000_000n
		})
	);
	primary.node.setChannelPolicy(second.channelId, {
		feeBaseMsat: 0,
		feeProportionalMillionths: 0,
		cltvExpiryDelta: 40
	});
	let sentSaid = '';
	{
		const amountMsat = 55_000_000n;
		const rate = askFor(amountMsat);
		/** The fewest units worth at least `milliSatoshi` at `rate`, rounded down as the protocol rounds. */
		const fewestAt = (milliSatoshi: bigint): bigint => {
			let units = unitsAt(milliSatoshi, rate);
			while (
				rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate) <
				milliSatoshi
			)
				units += 1n;
			return units;
		};
		const atAsk = (units: bigint): bigint =>
			rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
		const atMid = (units: bigint): bigint =>
			rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, PRIMARY_MID);
		const whole = unitsAt(amountMsat, rate);
		const half = amountMsat / 2n;
		const channels = [
			{ channelId: into.channelId, units: unitsOn(alice, into.channelId) },
			{
				channelId: second.channelId,
				units: unitsOn(alice, second.channelId)
			}
		];
		assert.equal(channels[1].units, SECOND_UNITS);
		// Neither channel holds the payment, and each holds half of it: the
		// two halves are the even split. The fuller channel's part goes first.
		for (const { units } of channels)
			assert(
				units < whole && units >= fewestAt(half),
				`alice's channel holds ${units} units, and the payment takes ${whole}, half of it ${fewestAt(half)}`
			);
		assert.notEqual(channels[0].units, channels[1].units);
		const order = [...channels].sort((a, b) =>
			a.units > b.units ? -1 : a.units < b.units ? 1 : 0
		);
		assert(whole <= CHANNEL_UNITS, 'the payment passes maxUnitsIn');
		// Each part is a forward with an asset leg: two at once.
		await feeCoinsReady(2);
		const invoice = carol.node.createInvoice({
			amountMsat,
			description: 'paid in two parts with units through the primary',
			expiry: 3600
		}) as { bolt11: string; paymentHash: Buffer };
		assert.equal(
			native.invoice
				.decode(invoice.bolt11)
				.featureBits?.hasFeature(native.features.Feature.BASIC_MPP) ?? false,
			true,
			"carol's invoice offers no basic_mpp"
		);
		const carrierSecond = carrierOf(
			alice.node.getAuxiliaryChannelInfo(second.channelId)!.dustLimitSatoshis
		);
		const sides = (): Record<string, bigint> => ({
			...balances(),
			aliceUnitsSecond: unitsOn(alice, second.channelId),
			primaryUnitsSecond: unitsOn(primary, second.channelId),
			aliceMsatSecond: msatOn(alice, second.channelId),
			primaryMsatSecond: msatOn(primary, second.channelId)
		});
		const before = sides();
		const said: Extract<AssetLightningEvent, { type: 'payment' }>[] = [];
		alice.extra.onEvent = (event): void => {
			if (
				event.type === 'payment' &&
				event.paymentHash.equals(invoice.paymentHash)
			)
				said.push(event);
		};
		try {
			const priced = await alice.service.quotePayment({
				invoice: invoice.bolt11,
				asset: named
			});
			assert.equal(priced.parts, 2, 'the payment is not quoted in two parts');
			assert.deepEqual(
				priced.channelIds.map((id) => id.toString('hex')),
				order.map(({ channelId }) => channelId.toString('hex')),
				'the parts are not one over each channel, the fuller first'
			);
			assert.deepEqual(priced.assetRate, rate);
			assert.equal(priced.milliSatoshi, amountMsat);
			assert.equal(priced.feeMsat, 0n);
			assert.equal(priced.assetAmount, 2n * fewestAt(half));
			assert.equal(priced.carrierMsat, carrierIn + carrierSecond);
			const paid = await alice.service.payInvoice({
				quoteId: priced.quoteId,
				maxAssetAmount: priced.assetAmount
			});
			assert.deepEqual([paid.parts, paid.planned], [2, 2]);
			await until(
				"alice's payment to carol in two parts",
				() => alice.service.payment(invoice.paymentHash)?.status !== 'pending'
			);
			assert.equal(
				alice.service.payment(invoice.paymentHash)?.status,
				'complete'
			);
			await settled();
			await until('every HTLC of the second channel removed for good', () =>
				[alice, primary].every(
					(host) =>
						host.node.getRawChannel(second.channelId)!.getFullState().htlcs
							.size === 0
				)
			);
			// Alice's own record: each part over its channel, half the
			// payment, with the fewest units worth it at the quote's rate.
			const hash = invoice.paymentHash.toString('hex');
			const row = JSON.parse(
				alice.store.transaction((tx) => tx.get(`tap/channel/v1/sent/${hash}`))!
			) as {
				status: string;
				planned: number;
				parts: {
					channelId: string;
					assetAmount: string;
					valueMsat: string;
					status: string;
				}[];
			};
			assert.equal(row.status, 'complete');
			assert.equal(row.planned, 2);
			assert.deepEqual(
				row.parts.map((part) => [
					part.channelId,
					BigInt(part.valueMsat),
					BigInt(part.assetAmount),
					part.status
				]),
				order.map(({ channelId }) => [
					channelId.toString('hex'),
					half,
					fewestAt(half),
					'complete'
				]),
				"alice's record of the parts is not what was planned"
			);
			const units = fewestAt(half);
			const byChannel = new Map(
				order.map(({ channelId }) => [channelId.toString('hex'), units])
			);
			const unitsInto = byChannel.get(into.channelId.toString('hex'))!;
			const unitsSecond = byChannel.get(second.channelId.toString('hex'))!;
			// Each part's units and carrier moved from alice to the primary,
			// and the payment from the primary to carol.
			const after = sides();
			assert.deepEqual(
				Object.fromEntries(
					Object.entries(after)
						.map(([key, value]): [string, bigint] => [key, value - before[key]])
						.filter(([, change]) => change !== 0n)
				),
				{
					aliceUnits: -unitsInto,
					primaryUnitsIn: unitsInto,
					aliceUnitsSecond: -unitsSecond,
					primaryUnitsSecond: unitsSecond,
					aliceMsat: -carrierIn,
					primaryMsatIn: carrierIn,
					aliceMsatSecond: -carrierSecond,
					primaryMsatSecond: carrierSecond,
					carolMsat: amountMsat,
					primaryMsatOrdinary: -amountMsat
				}
			);
			// The primary reserved each part at what it forwarded, which its
			// units are worth at the ask, and each settled: the quote is spent
			// on both sides, and nothing is left reserved in either book.
			const wallClock = (): bigint => BigInt(Math.floor(Date.now() / 1000));
			const book = new lightning.QuoteBook(primary.store, { now: wallClock });
			const stored = book.get(nodeKey(alice), priced.quoteId);
			assert.equal(stored?.spent, true, 'the primary holds the quote unspent');
			assert.deepEqual(
				stored.reservations.map((reservation) => [
					BigInt(reservation.assetAmount),
					BigInt(reservation.milliSatoshi),
					reservation.state
				]),
				[
					[units, half, 'settled'],
					[units, half, 'settled']
				],
				'the primary reserved the parts otherwise'
			);
			for (const reservation of stored.reservations)
				assert(
					atAsk(BigInt(reservation.assetAmount)) >=
						BigInt(reservation.milliSatoshi),
					`the primary forwarded ${reservation.milliSatoshi} msat for ${reservation.assetAmount} units, worth ${atAsk(BigInt(reservation.assetAmount))} at the ask`
				);
			for (const [host, peer] of [
				[primary, nodeKey(alice)],
				[alice, nodeKey(primary)]
			] as const) {
				const own = new lightning.QuoteBook(host.store, { now: wallClock });
				assert.equal(
					own.get(peer, priced.quoteId)?.spent,
					true,
					`${host.name} holds the quote unspent`
				);
				assert(
					!own
						.list()
						.some((kept) =>
							kept.reservations.some(
								(reservation) => reservation.state === 'reserved'
							)
						),
					`${host.name} holds a reservation still reserved`
				);
			}
			// Over the payment the primary is ahead at the mid: the units it
			// took and the carriers it kept, less what it paid carol.
			const ahead = atMid(2n * units) + carrierIn + carrierSecond - amountMsat;
			assert(ahead > 0n, `the primary's net over the payment is ${ahead} msat`);
			// One event for the payment, with its two parts.
			await until('alice says the payment', () => said.length > 0, 30000);
			await delay(2000);
			assert.equal(said.length, 1, 'alice said the payment more than once');
			assert.deepEqual(
				{
					status: said[0].status,
					parts: said[0].parts,
					assetAmount: said[0].assetAmount
				},
				{ status: 'complete', parts: 2, assetAmount: 2n * units }
			);
			sentSaid = `13. Alice paid carol's Bitcoin invoice of ${amountMsat / 1000n} sat in two parts under one quote, one over each of her two asset channels with the primary, neither of which held the ${whole} units the payment takes at the ask: each part ${half / 1000n} sat with ${units} units, the fewest worth it at the quote's rate, and a carrier of its own; the primary forwarded each to carol over the ordinary channel at no more than its units are worth at the ask, ${ahead} msat ahead at the mid, carol's node settled the two as one payment, the quote is spent with nothing left reserved, and alice said the payment once.`;
		} finally {
			alice.extra.onEvent = undefined;
		}
	}
	// Every unit back on the chain: the three asset channels closed.
	const end = balances();
	const endSecond = {
		alice: unitsOn(alice, second.channelId),
		primary: unitsOn(primary, second.channelId)
	};
	const aliceAfterInto = aliceBeforeSecond - SECOND_UNITS + end.aliceUnits;
	await timed('cooperative close, alice and the primary', async () => {
		await alice.service.closeChannel({ channelId: into.channelId });
		await recovered(
			'cooperative close, alice and the primary',
			into.channelId,
			assetId,
			[
				[alice, aliceAfterInto],
				[primary, end.primaryUnitsIn]
			]
		);
	});
	await timed(
		'cooperative close, alice and the primary, the second',
		async () => {
			await alice.service.closeChannel({ channelId: second.channelId });
			await recovered(
				'cooperative close, alice and the primary, the second',
				second.channelId,
				assetId,
				[
					[alice, aliceAfterInto + endSecond.alice],
					[primary, end.primaryUnitsIn + endSecond.primary]
				]
			);
		}
	);
	await timed('cooperative close, the primary and bob', async () => {
		await primary.service.closeChannel({ channelId: out.channelId });
		await recovered(
			'cooperative close, the primary and bob',
			out.channelId,
			assetId,
			[
				[primary, end.primaryUnitsIn + endSecond.primary + end.primaryUnitsOut],
				[bob, bobOnChain + end.bobUnits]
			]
		);
	});
	await verifiedByTapd(primary, assetId);
	assert.equal(await assetBalance(carol, assetId), 0n);
	console.log(
		"11. A primary between alice and bob converted at its quotes in all three directions, forwarded to bob through his quote's hint, the only one in his asset invoices though he also held an ordinary channel, refused an expired quote (and bob refused a second invoice under one quote), and gave every unit back on the chain."
	);
	console.log(partsSaid);
	console.log(sentSaid);
	return { primary, carol, dave };
};

/**
 * The step the run starts at: 2 unless `LIGHTNING_REGTEST_FROM` says a later
 * one, such as 5 (the grouped channel that is force closed), 6 (the revoked
 * commitment) or 11 (the primary). The channels before it are left out, for
 * a run that looks at a later one: from 11, the mint, the four hosts, their
 * channels and steps 11 and 12.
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

const unitsOf = (
	outputs: readonly tapchannelmsg.AssetOutput[],
	id: Buffer
): bigint =>
	outputs
		.filter((item) => item.assetId.equals(id))
		.reduce((sum, item) => sum + item.amount, 0n);

const localCommitment = (
	host: Host,
	channelId: Buffer
): tapchannelmsg.Commitment => {
	const state = host.node.getRawChannel(channelId)!.getFullState();
	const signed = state.auxiliaryState!.localCommitments.get(
		state.localCommitmentNumber
	);
	assert(signed, `${host.name} has no current local asset commitment`);
	return tapchannelmsg.decodeCommitment(signed.customData);
};

/** Check the import request and complete files for a confirmed grouped force close. */
const groupedUpstreamImport = async (
	host: Host,
	state: Parameters<typeof prepareUpstreamCommitmentImport>[0]['state'],
	fundingOutpoint: asset.OutPoint,
	assets: readonly lightning.AssetBalance[],
	signed: tapchannelmsg.Commitment
): Promise<void> => {
	let transaction: proof.MsgTx | undefined;
	await until('the grouped commitment is confirmed', async () => {
		await mine(1);
		const spend = await host.adapter.chain.spender(fundingOutpoint);
		if (spend && spend.height > 0) transaction = spend.transaction;
		return !!transaction;
	});
	const confirmed = transaction!;
	const point =
		Buffer.from(fundingOutpoint.hash).reverse().toString('hex') +
		':' +
		fundingOutpoint.index;
	const histories = new Map<string, proof.File>();
	for (const { assetId } of assets) {
		const bytes = await host.adapter.freighter.exportProof(
			assetId,
			tapchannel.channelFundingScriptKey(assetId),
			point
		);
		histories.set(assetId.toString('hex'), proof.decodeFile(bytes));
	}
	const verifier = host.adapter.freighter.verifierContext();
	const tx = Transaction.fromBuffer(proof.encodeTx(confirmed));
	const imported = await prepareUpstreamCommitmentImport({
		state,
		transaction: tx,
		fundingProofs: [...histories.values()],
		block: await host.adapter.chain.waitForConfirmation(confirmed),
		verifier,
		chainParamsHrp: 'taprt'
	});
	assert.equal(imported.transactionId, tx.getId());
	assert.equal(imported.request.skip_anchor_tx_broadcast, true);
	const expected = [
		...signed.localAssets,
		...signed.remoteAssets,
		...[...signed.outgoingHtlcAssets.values()].flat(),
		...[...signed.incomingHtlcAssets.values()].flat()
	];
	const outputKey = (
		id: Buffer,
		index: number,
		script: Buffer,
		amount: bigint
	): string =>
		[id.toString('hex'), index, script.toString('hex'), amount].join('/');
	const expectedOutputs = expected
		.map((out) =>
			outputKey(
				out.assetId,
				out.proof.inclusionProof.outputIndex,
				out.proof.asset.scriptKey,
				out.amount
			)
		)
		.sort();
	const packetIds: string[] = [],
		packetOutputs: string[] = [];
	for (const encoded of imported.request.virtual_psbts) {
		const packet = tappsbt.decodePacket(Buffer.from(encoded, 'base64'));
		assert.equal(packet.inputs.length, 1);
		const prev = packet.inputs[0].prevId;
		assert.deepEqual(prev.outPoint, fundingOutpoint);
		assert.deepEqual(
			prev.scriptKey,
			tapchannel.channelFundingScriptKey(prev.id)
		);
		tapchannel.validatePacketWitnesses(packet);
		packetIds.push(prev.id.toString('hex'));
		for (const out of packet.outputs)
			packetOutputs.push(
				outputKey(
					prev.id,
					out.anchorOutputIndex,
					out.scriptKey.pubKey,
					out.amount
				)
			);
	}
	assert.deepEqual(packetIds.sort(), [...histories.keys()].sort());
	assert.deepEqual(packetOutputs.sort(), expectedOutputs);
	const provenOutputs: string[] = [];
	for (const file of imported.proofFiles) {
		const proven = await proof.verifyFile(file, verifier);
		const id = asset.assetId(proven.asset);
		assert.deepEqual(proven.outPoint.hash, proof.txid(confirmed));
		const history = histories.get(id.toString('hex'))!;
		assert.deepEqual(
			file.proofs.slice(0, -1).map((entry) => entry.proofBytes),
			history.proofs.map((entry) => entry.proofBytes)
		);
		provenOutputs.push(
			outputKey(
				id,
				proven.outputIndex,
				proven.asset.scriptKey,
				proven.asset.amount
			)
		);
	}
	assert.deepEqual(provenOutputs.sort(), expectedOutputs);
};

/** Capture the matching on-chain wallet records and the extension backup before closing. */
const snapshotGroupWallet = async (
	host: Host,
	group: string
): Promise<{
	backup: ReturnType<typeof assetLightningBackup>;
	stores: tapfreighter.FreighterStores;
}> => {
	const backup = assetLightningBackup(host.store);
	const stores = tapfreighter.memoryFreighterStores();
	const authority = await host.adapter.stores.assets.getGroup(group);
	if (authority) await stores.assets.putGroup(authority);
	for (const record of await host.adapter.stores.assets.listAssets({
		groupKey: group
	})) {
		await stores.assets.putAsset({ ...record });
		const file = await host.adapter.stores.proofs.getProofFile(
			record.assetId,
			record.scriptKey,
			record.anchorOutPoint
		);
		if (file)
			await stores.proofs.putProofFile(
				record.assetId,
				record.scriptKey,
				Buffer.from(file),
				record.anchorOutPoint
			);
	}
	return { backup, stores };
};

const restoreGroupWallet = async (
	host: Host,
	channelId: Buffer,
	snapshot: Awaited<ReturnType<typeof snapshotGroupWallet>>,
	assets: readonly lightning.AssetBalance[],
	expected: readonly bigint[]
): Promise<void> => {
	const store = new lightning.MemoryLightningStore();
	restoreAssetLightningBackup(store, snapshot.backup);
	assert.deepEqual(assetLightningBackup(store), snapshot.backup);
	const adapter = connectAdapter(
		host.wallet,
		snapshot.stores,
		host.adapter.keyIndexes
	);
	const restoredHost = createAssetLightningHost({ store, hrp: 'taprt' });
	// The matching engine retains the confirmed close and sweep transactions.
	// Give the fresh service exclusive access to it for this recovery.
	host.service.close();
	try {
		restoredHost.attachment.bind(host.node);
		const service = restoredHost.start(adapter, {
			fetchProvenance: provenance,
			groupProofResolver: (key) =>
				adapter.courier(COURIER_URI).receiveGroupProof(key)
		});
		const restored = { ...host, service, adapter };
		const receipts = async (): Promise<string[]> =>
			(await adapter.freighter.listAssets())
				.filter(
					(coin) =>
						!coin.spent &&
						!coin.watchOnly &&
						assets.some((out) => out.assetId.toString('hex') === coin.assetId)
				)
				.map((coin) =>
					[coin.assetId, coin.scriptKey, coin.anchorOutPoint, coin.amount].join(
						'/'
					)
				)
				.sort();
		const before = await receipts();
		await until(
			'the restored service imports its grouped receipts',
			async () => {
				const reports = await service.recovery.resume(channelId);
				for (const report of reports) assert.deepEqual(report.errors, []);
				const actual = await Promise.all(
					assets.map((out) => assetBalance(restored, out.assetId))
				);
				return actual.every((value, index) => value === expected[index]);
			},
			120000
		);
		const after = await receipts();
		assert(
			after.some((row) => !before.includes(row)),
			'the fresh wallet imported no grouped receipt'
		);
		const again = await service.recovery.resume(channelId);
		for (const report of again) assert.deepEqual(report.errors, []);
		assert.deepEqual(await receipts(), after);
		for (const [i, { assetId }] of assets.entries())
			assert.equal(
				(await verifiedByTapd(restored, assetId)) > 0,
				expected[i] > 0n
			);
	} finally {
		restoredHost.close();
		host.service = host.startService();
	}
};

const mixedStep = async (
	left: Host,
	right: Host,
	count: number
): Promise<void> => {
	const name = `Channel group with ${count} reissues`;
	const mint = async (): Promise<void> => {
		const batch = await left.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		const confirmed = await left.adapter.minter.waitForConfirmation(
			batch.batchId
		);
		assert.equal(confirmed.state, tapgarden.BatchState.Finalized);
	};
	unwrap(await left.wallet.refreshWallet({}));
	await left.adapter.minter.queue({
		name,
		type: asset.AssetType.Normal,
		amount: 100n,
		newGroup: true
	});
	await mint();
	const anchor = (await left.adapter.minter.listAssets()).find(
		(owned) => owned.name === name
	)!;
	const groupKey = Buffer.from(anchor.groupKey!, 'hex');
	const amounts = count === 3 ? [200n, 300n, 500n] : [440n, 560n];
	const change = 25n;
	unwrap(await left.wallet.refreshWallet({}));
	for (const [index, amount] of amounts.entries()) {
		await left.adapter.minter.queue({
			name: `${name} issuance ${index}`,
			type: asset.AssetType.Normal,
			amount: amount + change,
			groupKey
		});
	}
	await mint();
	const coins = await left.adapter.minter.listAssets();
	const assets = amounts.map((amount, index) => {
		const coin = coins.find(
			(owned) => owned.name === `${name} issuance ${index}`
		)!;
		assert.equal(coin.groupKey, anchor.groupKey);
		return { assetId: Buffer.from(coin.assetId, 'hex'), amount };
	});
	assert.equal(
		new Set(assets.map((out) => out.assetId.toString('hex'))).size,
		count
	);
	const pendingChannelId = randomBytes(32);
	const sample: FundingObservation = {
		pending: pendingChannelId.toString('hex'),
		receiver: right.name,
		group: groupKey.toString('hex'),
		inputs: new Set(),
		groupLookups: []
	};
	observed = sample;
	try {
		const { channelId, request } = await open(left, right, assets[0].assetId, {
			assets,
			groupKey,
			pendingChannelId
		});
		assert.deepEqual(
			[...sample.inputs].sort(),
			assets.map((out) => out.assetId.toString('hex')).sort()
		);
		assert(
			sample.groupLookups.includes(sample.group),
			'the fresh receiver did not resolve the group anchor'
		);
		for (const [phase, ms, limit] of [
			[
				'initiator signing',
				sample.initiatorSigned! - sample.initiatorStarted!,
				120000
			],
			['receiver funding hook', sample.receiverHookDuration!, 120000],
			['receiver funding-data wait', sample.receiverWait!, 115000]
		] as const) {
			assert(
				ms >= 0 && ms < limit,
				`${count} issuances, ${phase}: ${ms} ms (limit ${limit} ms)`
			);
			console.log(`   ${count} issuances, ${phase}: ${ms.toFixed(1)} ms`);
		}
		assert.equal(sample.receiverWaitLimit, 115000);
		assert.deepEqual(
			sample.acceptedInputs,
			assets.map((out) => out.assetId.toString('hex')).sort()
		);
		assert(
			sample.firstHistory !== undefined &&
				sample.admittedAt !== undefined &&
				sample.firstHistory <= sample.admittedAt
		);
		console.log(
			`   ${count} issuances, first input history to verified proposal: ${(sample.admittedAt - sample.firstHistory).toFixed(1)} ms`
		);
		assert(
			sample.receiverStarted !== undefined &&
				sample.receiverStarted <= sample.receiverVerified!
		);
		let fundingOutpoint: asset.OutPoint | undefined;
		const agreed = viewsInOrder(assets);
		for (const host of [left, right]) {
			const channel = view(host, channelId)!;
			assert.deepEqual(channel.groupKey, groupKey);
			assert.deepEqual(viewsInOrder(channel.assets), agreed);
			const state = host.node.getRawChannel(channelId)!.getFullState();
			const funding = JSON.parse(
				state.auxiliaryState!.channelData.toString('utf8')
			);
			const outputs = tapchannelmsg.decodeOpenChannel(
				Buffer.from(funding.channel, 'hex')
			).fundedAssets;
			assert.deepEqual(viewsInOrder(outputs), agreed);
			const outpoints = new Set(
				outputs.map((out) => {
					assert.deepEqual(
						out.proof.asset.scriptKey,
						tapchannel.channelFundingScriptKey(out.assetId)
					);
					const point = proof.proofOutPoint(out.proof);
					if (fundingOutpoint) assert.deepEqual(point, fundingOutpoint);
					else fundingOutpoint = point;
					return `${point.hash.toString('hex')}:${point.index}`;
				})
			);
			assert.equal(outpoints.size, 1);
		}
		// Retrying the signed open reuses its funding and destination terms.
		const retry = await left.service.openChannel(request);
		assert.deepEqual(retry.channelId, channelId);
		await assert.rejects(
			left.service.openChannel({
				...request,
				assets: request.assets.map((out, i) =>
					i ? out : { ...out, amount: out.amount + 1n }
				)
			}),
			/terms.*changed/
		);

		const paid = 50n,
			held = 650n;
		await pay(left, right, channelId, { groupKey }, paid);
		const htlcSources = new Map<string, asset.OutPoint>();
		const hash = await payHeld(left, right, channelId, { groupKey }, held);
		for (const host of [left, right]) {
			const signed = localCommitment(host, channelId);
			const htlcs = [
				...signed.incomingHtlcAssets.values(),
				...signed.outgoingHtlcAssets.values()
			];
			assert.equal(htlcs.length, 1);
			assert(
				new Set(htlcs[0].map((out) => out.assetId.toString('hex'))).size >= 2
			);
			assert.equal(
				htlcs[0].reduce((sum, out) => sum + out.amount, 0n),
				held
			);
			if (host === left) {
				for (const out of htlcs[0])
					htlcSources.set(
						out.assetId.toString('hex'),
						proof.proofOutPoint(out.proof)
					);
			}
			const listed = view(host, channelId)!;
			for (const item of listed.assets) {
				assert.equal(item.local, unitsOf(signed.localAssets, item.assetId));
				assert.equal(item.remote, unitsOf(signed.remoteAssets, item.assetId));
				assert.equal(
					item.local! + item.remote! + unitsOf(htlcs[0], item.assetId),
					item.amount
				);
			}
		}
		const backups = await Promise.all(
			[left, right].map((host) => snapshotGroupWallet(host, sample.group))
		);
		const expectedReceipts: [bigint[], bigint[]] = [[], []];
		let payout: tapchannelmsg.Commitment;
		if (count === 3) {
			right.node.cancelHoldInvoice(hash);
			await until('the cancelled group HTLC leaves both commitments', () =>
				[left, right].every((host) => {
					const state = host.node.getRawChannel(channelId)!.getFullState();
					const signed = localCommitment(host, channelId);
					return (
						!state.htlcs.size &&
						!signed.incomingHtlcAssets.size &&
						!signed.outgoingHtlcAssets.size
					);
				})
			);
			await pay(left, right, channelId, { groupKey }, held);
			const leftSigned = localCommitment(left, channelId),
				rightSigned = localCommitment(right, channelId);
			const proposals = new Map<
				string,
				Map<string, { outputs: string[]; commitment: tapchannelmsg.Commitment }>
			>();
			sample.close = { channel: channelId.toString('hex'), proposals };
			await left.service.closeChannel({ channelId });
			let confirmed: string | undefined;
			await until(
				'the grouped funding outpoint has a confirmed spend',
				async () => {
					await mine(1);
					const spend = await left.adapter.chain.spender(fundingOutpoint!);
					if (spend && spend.height > 0)
						confirmed = Buffer.from(proof.txid(spend.transaction))
							.reverse()
							.toString('hex');
					return !!confirmed;
				}
			);
			const proposal = proposals.get(left.name)?.get(confirmed!),
				peer = proposals.get(right.name)?.get(confirmed!);
			assert(
				proposal && peer,
				'the confirmed funding spend needs a proposal from both holders'
			);
			assert.deepEqual(peer.outputs, proposal.outputs);
			for (const { assetId: id } of assets) {
				const leftUnits = unitsOf(leftSigned.localAssets, id),
					rightUnits = unitsOf(rightSigned.localAssets, id);
				assert.equal(unitsOf(rightSigned.remoteAssets, id), leftUnits);
				assert.equal(unitsOf(leftSigned.remoteAssets, id), rightUnits);
				assert.equal(unitsOf(proposal.commitment.localAssets, id), leftUnits);
				assert.equal(unitsOf(peer.commitment.remoteAssets, id), leftUnits);
				assert.equal(unitsOf(proposal.commitment.remoteAssets, id), rightUnits);
				assert.equal(unitsOf(peer.commitment.localAssets, id), rightUnits);
			}
			payout = proposal.commitment;
		} else {
			payout = localCommitment(left, channelId);
			const raw = left.node.getRawChannel(channelId)!.getFullState();
			const state = native.storage.deserializeChannelState(
				native.storage.serializeChannelState(
					raw as native.channel.IChannelState
				)
			);
			await left.service.closeChannel({ channelId, force: true });
			await groupedUpstreamImport(
				left,
				state as Parameters<typeof groupedUpstreamImport>[1],
				fundingOutpoint!,
				assets,
				payout
			);
		}
		for (const { assetId: id, amount } of assets) {
			const alice =
				unitsOf(payout.localAssets, id) +
				[...payout.outgoingHtlcAssets.values()].reduce(
					(sum, outputs) => sum + unitsOf(outputs, id),
					0n
				);
			const bob = unitsOf(payout.remoteAssets, id);
			assert.equal(alice + bob, amount);
			expectedReceipts[0].push(alice + change);
			expectedReceipts[1].push(bob);
			await recovered('group close and asset receipts', channelId, id, [
				[left, alice + change],
				[right, bob]
			]);
			assert((await verifiedByTapd(left, id)) > 0);
			assert.equal((await verifiedByTapd(right, id)) > 0, bob > 0n);
			console.log(
				`   Verified receipts for ${id.toString('hex')}: ${left.name} ${alice + change}, ${right.name} ${bob}.`
			);
			const source = htlcSources.get(id.toString('hex'));
			if (count === 2 && source) {
				// Find this issuance's timeout and delayed sweep in its own imported
				// proof history, then check both Bitcoin spends in confirmed blocks.
				const second = await left.adapter.chain.spender(source);
				assert(second && second.height > 0);
				let recoveredThroughSecondLevel = false;
				for (const coin of await left.adapter.freighter.listAssets()) {
					if (
						coin.spent ||
						coin.watchOnly ||
						coin.assetId !== id.toString('hex')
					)
						continue;
					const file = proof.decodeFile(
						await left.adapter.freighter.exportProof(
							id,
							Buffer.from(coin.scriptKey, 'hex'),
							coin.anchorOutPoint
						)
					);
					const steps = file.proofs.map((item) =>
						proof.decodeProof(item.proofBytes)
					);
					const at = steps.findIndex((item) =>
						proof.txid(item.anchorTx).equals(proof.txid(second.transaction))
					);
					if (at < 0 || at + 1 >= steps.length) continue;
					const final = await left.adapter.chain.spender(
						proof.proofOutPoint(steps[at])
					);
					assert(final && final.height > 0);
					assert.deepEqual(
						proof.txid(final.transaction),
						proof.txid(steps[at + 1].anchorTx)
					);
					recoveredThroughSecondLevel = true;
				}
				assert(
					recoveredThroughSecondLevel,
					'the grouped HTLC proof is missing its confirmed delayed sweep'
				);
			}
		}
		for (const [i, host] of [left, right].entries()) {
			await restoreGroupWallet(
				host,
				channelId,
				backups[i],
				assets,
				expectedReceipts[i]
			);
		}

		console.log(
			`14. Opened, paid and recovered ${count} issuances with verified per-ID receipts.`
		);
	} finally {
		observed = undefined;
	}
};
const viewsInOrder = (
	assets: readonly lightning.AssetBalance[]
): [string, bigint][] =>
	assets
		.map(({ assetId, amount }): [string, bigint] => [
			assetId.toString('hex'),
			amount
		])
		.sort(([a], [b]) => a.localeCompare(b));

const main = async (): Promise<void> => {
	if (!check())
		throw new Error(
			'This Beignet cannot carry asset channels. Give a build that can in BEIGNET_ENGINE_TARBALL.'
		);
	// Step 11 runs in every run: a primary needs an engine that forwards.
	if (!forwardsWithAssets())
		throw new Error(
			'This Beignet does not forward payments with an asset leg: its AUXILIARY_CHANNELS_API names no prepareForward, and step 11 needs it. Give a build that does in BEIGNET_ENGINE_TARBALL.'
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
	/** The primary and carol of step 11, and dave of step 12, once they ran. */
	let primary: Host | undefined;
	let carol: Host | undefined;
	let dave: Host | undefined;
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
			// Where the Bitcoin of the channel went. The sweep of a side with
			// units puts the whole of that side's Bitcoin on the asset output:
			// bob's 500,000 pushed satoshis, and the rest of the 2,000,000 on
			// alice's. The records carry those outputs at their real value,
			// and a send of the units gives back what is above the new anchor
			// output to the Bitcoin wallet, as change.
			for (const host of [alice, bob]) {
				const onChain = (await anchorsOf(host)).reduce(
					(sum, anchor) => sum + anchor.satoshis,
					0n
				);
				const recordedSats = await host.adapter.tapLockedSats();
				console.log(
					`   ${host.name} holds the grouped units at ${(
						await anchorsOf(host, groupedId)
					)
						.map(
							(anchor) => `${anchor.units} units with ${anchor.satoshis} sat`
						)
						.join(
							', '
						)}; its records say ${recordedSats} sat are with its assets and the chain says ${onChain}`
				);
				assert.equal(
					recordedSats,
					onChain,
					`${host.name}'s records do not carry the real value of its anchor outputs`
				);
			}
			const bobAt = await anchorsOf(bob, groupedId);
			assert.equal(bobAt.length, 1);
			assert(
				bobAt[0].satoshis > 400_000n,
				`bob's swept output holds ${bobAt[0].satoshis} sat, not his side of the channel`
			);
			const aliceAt = await anchorsOf(alice, groupedId);
			assert(
				aliceAt.some((anchor) => anchor.satoshis > 1_400_000n),
				"none of alice's outputs holds her side of the channel"
			);
			const groupedGenesis = asset.decodeAsset(
				Buffer.from(grouped.asset, 'hex')
			).genesis;
			// Each sends everything it holds, which is what it swept, before
			// either looks at what it was sent.
			const sends = [
				{
					from: bob,
					amount: 50n,
					sent: await sendOn(bob, alice, groupedGenesis, 50n, groupKey)
				},
				{
					from: alice,
					amount: GROUPED_UNITS - 50n,
					sent: await sendOn(
						alice,
						bob,
						groupedGenesis,
						GROUPED_UNITS - 50n,
						groupKey
					)
				}
			];
			for (const { from, amount, sent } of sends) {
				await sent.to.adapter.freighter.receive(sent.receive);
				const anchored = (await anchorsOf(sent.to, groupedId))
					.filter((anchor) => anchor.outPoint.startsWith(`${sent.anchorTxid}:`))
					.reduce((sum, anchor) => sum + anchor.satoshis, 0n);
				const rest = sent.released - sent.returned - anchored;
				console.log(
					`   ${from.name} sent its ${amount} swept units on in ${sent.anchorTxid}: ${sent.released} sat left its asset outputs, ${sent.returned} came back to its Bitcoin wallet, ${anchored} are with the receiver's output, ${sent.fee} were the miner fee, and ${rest - sent.fee} are in an output of its own that holds no units`
				);
				assert(
					sent.released > 400_000n,
					`${from.name}'s send did not spend its swept output`
				);
				assert(
					rest >= 0n && rest <= 3_000n,
					`${from.name} did not get the Bitcoin of its swept output back: ${rest} sat are unaccounted for`
				);
			}
			assert.equal(await assetBalance(alice, groupedId), 50n);
			assert.equal(await assetBalance(bob, groupedId), GROUPED_UNITS - 50n);
			await verifiedByTapd(alice, groupedId);
			await verifiedByTapd(bob, groupedId);
			// Units whose histories reach one funding output through the
			// records of both sides, spent in one transfer. The two sides
			// hold that output's proof with and without the witnesses of
			// the funding transaction, and the courier takes them as one.
			if (process.env.LIGHTNING_REGTEST_MIXED_SEND !== '0')
				try {
					const back = await sendOn(alice, bob, groupedGenesis, 50n, groupKey);
					await bob.adapter.freighter.receive(back.receive);
					const all = await sendOn(
						bob,
						alice,
						groupedGenesis,
						GROUPED_UNITS,
						groupKey
					);
					await alice.adapter.freighter.receive(all.receive);
					console.log(
						'   A transfer of units from both sides of the channel was delivered.'
					);
					const again = await sendOn(
						alice,
						bob,
						groupedGenesis,
						GROUPED_UNITS - 50n,
						groupKey
					);
					await bob.adapter.freighter.receive(again.receive);
				} catch (error) {
					const said = error as {
						code?: string;
						message?: string;
						details?: unknown;
					};
					console.log(
						`   A transfer of units from both sides of the channel ended as ${said.code}: ${said.message} ${JSON.stringify(said.details)}`
					);
					throw error;
				}
			console.log(
				'5. Force close of a grouped channel with an HTLC in flight was swept, tapd verified every grouped proof, and the swept units were sent on with the Bitcoin of their outputs back in the Bitcoin wallets.'
			);
		}

		// 6. A revoked commitment is punished.
		if (FROM <= 6) {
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
		}

		// 7. A channel force closed with an HTLC in flight that its payee
		// claims on the chain. Bob holds the HTLC of an invoice whose
		// preimage he knows. Alice closes on her own commitment, and bob
		// settles: the 40 units are his by a spend of the HTLC output, which
		// his fee coins pay for.
		if (FROM <= 7) {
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
		if (FROM <= 8) {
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
			const from = await bitcoin<number>('getblockcount');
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
			const outputs = await spendsOf(old.commitmentTx.toString('hex'), from);
			for (const output of outputs)
				console.log(
					`   output ${output.vout} of the revoked commitment, ${output.satoshis} sat to ${output.script}: ` +
						(output.spender
							? `spent ${output.blocks} blocks later by ${output.spender}, witness of ${
									output.witness!.length
								} (${output.witness!.map((item) => item.length / 2).join('/')} bytes)`
							: 'unspent')
				);
			// The HTLC output is the one that is neither an anchor of 330
			// satoshis nor a balance. A penalty takes it by the revocation
			// key: one signature and nothing else, where a claim by timeout or
			// by preimage shows a script and a control block. It has to come
			// within a few blocks, and not after the HTLC has expired.
			const htlcOutputs = outputs.filter(
				(output) => output.satoshis > 330 && output.satoshis < 1_000
			);
			assert.equal(
				htlcOutputs.length,
				1,
				'the revoked commitment does not have one HTLC output'
			);
			const [htlc] = htlcOutputs;
			assert(
				htlc.spender,
				'the HTLC output of the revoked commitment is unspent'
			);
			assert(
				htlc.blocks! <= 6,
				`the HTLC output was spent ${htlc.blocks} blocks after the commitment: no penalty takes that long`
			);
			assert.equal(
				htlc.witness!.length === 1 &&
					[64, 65].includes(htlc.witness![0].length / 2),
				true,
				`the HTLC output was not spent by the revocation key: its witness has ${htlc.witness!.length} items`
			);
			for (const output of outputs.filter((item) => item.satoshis >= 1_000))
				assert(
					output.spender && output.blocks! <= 6,
					`output ${output.vout} of the revoked commitment was not swept within a few blocks`
				);
			// The 40 units of the HTLC are alice's at the penalty transaction.
			const taken = (await anchorsOf(alice, assetId)).find((anchor) =>
				anchor.outPoint.startsWith(`${htlc.spender}:`)
			);
			assert.equal(
				taken?.units,
				40n,
				`alice does not hold the 40 units at the penalty ${htlc.spender}`
			);
			await verifiedByTapd(alice, assetId);
			assert.equal(await assetBalance(bob, assetId), bobHad);
			const penalty = `${htlc.spender}, ${htlc.blocks} blocks after the commitment`;
			console.log(
				`8. The revoked commitment ${spent} was punished: its HTLC output was taken by the revocation key in ${penalty}, the 40 units are alice's there, and tapd verified the proofs.`
			);
		}

		// 9. The Bitcoin side of a channel. Every asset payment carries a
		// few hundred satoshis from the payer's side to the payee's for
		// good, so a side can run out of Bitcoin to pay with while it still
		// holds units. A channel as a wallet opens one for a peer that
		// brings no Bitcoin: 100,000 satoshis, of which the peer is given
		// its reserve and two carriers.
		if (FROM <= 9) {
			const aliceHad = await assetBalance(alice, assetId);
			const bobHad = await assetBalance(bob, assetId);
			const small = await timed(
				'open, with little Bitcoin on the peer side',
				() =>
					open(alice, bob, assetId, {
						fundingSatoshis: 100_000n,
						pushMsat: 1_708_000n
					})
			);
			const side = (host: Host): NonNullable<ReturnType<typeof view>> =>
				view(host, small.channelId)!;
			const start = side(bob).sendablePayments;
			assert(
				start !== undefined && start >= 1,
				`bob's Bitcoin carries ${start} payments at the start: ${side(bob).spendableSatoshis} sat for a carrier of ${side(bob).carrierSatoshis}`
			);
			// Bob is paid once, which brings him one carrier.
			await pay(alice, bob, small.channelId, { assetId }, 30n);
			assert.equal(side(bob).sendablePayments, start + 1);
			// An invoice of alice's that bob prices while he can still pay.
			const spareQuote = await alice.service.quoteInvoice({
				asset: { assetId },
				amount: 5n,
				peer: nodeKey(bob)
			});
			const spare = await alice.service.createInvoice({
				quoteId: spareQuote.quoteId
			});
			const priced = await bob.service.quotePayment({
				invoice: spare.bolt11,
				asset: { assetId },
				channelId: small.channelId
			});
			// He pays back in more parts than he received.
			for (let part = 0; part <= start; part++)
				await pay(bob, alice, small.channelId, { assetId }, 5n);
			assert.equal(side(bob).sendablePayments, 0);
			assert.equal(side(alice).receivablePayments, 0);
			assert(side(bob).localAssetBalance >= 5n, 'bob has no units left');
			type Refusal =
				| { code?: string; message?: string; details?: Record<string, unknown> }
				| undefined;
			const refused = await bob.service
				.payInvoice({
					quoteId: priced.quoteId,
					maxAssetAmount: priced.assetAmount
				})
				.then(
					(): Refusal => undefined,
					(error: Refusal) => error
				);
			assert.equal(
				refused?.code,
				'ERR_BEIGNET_LN_CARRIER_UNFUNDED',
				`paying without Bitcoin to carry it ended as ${refused?.code}: ${refused?.message}`
			);
			assert((refused.details?.missingSatoshis as bigint) > 0n);
			// Alice makes no invoice bob has no Bitcoin left to pay through.
			const again = await alice.service.quoteInvoice({
				asset: { assetId },
				amount: 5n,
				peer: nodeKey(bob)
			});
			const unmade = await alice.service
				.createInvoice({ quoteId: again.quoteId })
				.then(
					(): Refusal => undefined,
					(error: Refusal) => error
				);
			assert.equal(
				unmade?.code,
				'ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED',
				`an invoice the peer cannot pay through ended as ${unmade?.code}: ${unmade?.message}`
			);
			// One payment the other way, and both go through with the quotes
			// that were refused.
			await pay(alice, bob, small.channelId, { assetId }, 5n);
			assert.equal(side(bob).sendablePayments, 1);
			await alice.service.createInvoice({ quoteId: again.quoteId });
			await bob.service.payInvoice({
				quoteId: priced.quoteId,
				maxAssetAmount: priced.assetAmount
			});
			await until(
				'the payment the carrier came back for settles',
				() => bob.service.payment(spare.paymentHash)?.status === 'complete'
			);
			await until('durable HTLC removal', () =>
				[alice, bob].every(
					(host) =>
						host.node.getRawChannel(small.channelId)!.getFullState().htlcs
							.size === 0
				)
			);
			const moved = 30n - 5n * BigInt(start + 1);
			await alice.service.closeChannel({ channelId: small.channelId });
			await recovered(
				'cooperative close of the small channel',
				small.channelId,
				assetId,
				[
					[alice, aliceHad - moved],
					[bob, bobHad + moved]
				]
			);
			await verifiedByTapd(alice, assetId);
			await verifiedByTapd(bob, assetId);
			console.log(
				`9. A side with units and no Bitcoin left to carry a payment was refused for that, ${String(
					refused.details?.missingSatoshis
				)} sat short, its peer made no invoice it could not pay through, and one payment the other way made both possible again.`
			);
		}

		// 10. The payee force closes with two HTLCs in flight to it. It claims
		// one on its own commitment, through its second-level transaction
		// and with the preimage. The payer takes the other back from the
		// payee's commitment once it has expired.
		if (FROM <= 10) {
			const aliceHad = await assetBalance(alice, assetId);
			const bobHad = await assetBalance(bob, assetId);
			const sixth = await timed('open, for a force close by the payee', () =>
				open(alice, bob, assetId)
			);
			// What each Bitcoin wallet can spend, what its fee pool keeps, and
			// every coin that something else holds back. Said at four points
			// of the step; with the verbose flag every coin is listed.
			type Held = { spendable: bigint; pool: bigint; heldBack: string[] };
			const bitcoinOf = async (when: string): Promise<Map<string, Held>> => {
				const said = new Map<string, Held>();
				for (const host of [alice, bob]) {
					const refreshed = await host.wallet.refreshWallet({});
					const held = host.wallet.getBalanceBreakdown();
					console.log(
						`   ${host.name}'s Bitcoin wallet ${when}: ${held.spendable} sat spendable, ${held.frozen} set aside${
							refreshed.isErr()
								? `, and its refresh failed: ${refreshed.error.message}`
								: ''
						}`
					);
					const frozen = host.wallet.listFrozenUtxos();
					const at = (coin: { tx_hash: string; tx_pos: number }): string =>
						`${coin.tx_hash}:${coin.tx_pos}`;
					const coins = host.wallet.listUtxos();
					const tagsOf = (coin: {
						tx_hash: string;
						tx_pos: number;
					}): string[] =>
						frozen
							.filter((entry) => at(entry) === at(coin))
							.map((entry) => entry.freezeTag ?? 'no tag');
					const ofPool = (tag: string): boolean =>
						tag.startsWith('fixed-output-fees:');
					said.set(host.name, {
						spendable: BigInt(held.spendable),
						pool: coins
							.filter((coin) => tagsOf(coin).some(ofPool))
							.reduce((sum, coin) => sum + BigInt(coin.value), 0n),
						heldBack: coins.flatMap((coin) =>
							tagsOf(coin)
								.filter((tag) => !ofPool(tag))
								.map((tag) => `${at(coin)}, ${coin.value} sat, by ${tag}`)
						)
					});
					if (!VERBOSE) continue;
					for (const coin of coins) {
						const tags = tagsOf(coin);
						console.log(
							`      coin ${at(coin)}, ${coin.value} sat, height ${coin.height}${
								tags.length ? `, held back by: ${tags.join(', ')}` : ''
							}`
						);
					}
					for (const entry of frozen.filter(
						(item) => !coins.some((coin) => at(coin) === at(item))
					))
						console.log(
							`      a freeze with no coin: ${at(entry)}, ${entry.value} sat, by: ${entry.freezeTag ?? 'no tag'}`
						);
					let pool: string;
					try {
						pool = JSON.stringify(
							host.node.getFixedOutputFeeStatus?.() ??
								(
									providers.get(host.name) as {
										getFixedOutputFeeBudget?(): unknown;
									}
								).getFixedOutputFeeBudget?.(),
							(_key, value: unknown) =>
								typeof value === 'bigint' ? value.toString() : value
						);
					} catch (error) {
						pool = `not read: ${error instanceof Error ? error.message : String(error)}`;
					}
					console.log(`      fee pool: ${pool}`);
				}
				return said;
			};
			const whileOpen = await bitcoinOf('with the channel open');
			await pay(alice, bob, sixth.channelId, { assetId }, 100n);
			const preimage = randomBytes(32);
			const claimed = await payHeld(
				alice,
				bob,
				sixth.channelId,
				{ assetId },
				40n,
				preimage
			);
			await payHeld(alice, bob, sixth.channelId, { assetId }, 30n);
			// Alice goes away first, so that the HTLC bob settles stays in
			// his commitment: he has the preimage and nobody to hand it to.
			const away = alice;
			stopHost(away);
			assert.equal(
				bob.node.settleHeldHtlc(claimed, preimage),
				true,
				'bob could not settle the HTLC he held'
			);
			await bob.service.closeChannel({
				channelId: sixth.channelId,
				force: true
			});
			await bitcoinOf('after alice stopped and bob closed');
			alice = hosts[0] = await startHost(
				away.name,
				away.mnemonic,
				away.wallet,
				away.database,
				{ stores: away.adapter.stores, keyIndexes: away.adapter.keyIndexes }
			);
			await bitcoinOf('after alice is back');
			// She is not connected to bob again: the chain tells her of the
			// close. Told by bob that the channel is closed, her node would
			// publish its own commitment as well, with a fee bump that
			// cannot confirm.
			await timed(
				'force close by the payee, one HTLC claimed and one expired',
				() =>
					recovered('force close by the payee', sixth.channelId, assetId, [
						[alice, aliceHad - 140n],
						[bob, bobHad + 140n]
					])
			);
			await verifiedByTapd(alice, assetId);
			await verifiedByTapd(bob, assetId);
			// The close is over, and with it every use a node had for a coin
			// of its wallet. What the wallet can spend is what it could with
			// the channel open, less the coins its fee pool keeps and the
			// fees it paid, and nothing but the fee pool holds a coin back.
			// A node that was away while its peer closed publishes its own
			// commitment when the peer says the channel is closed: the coin
			// it sets aside for that commitment's fee has to be free again
			// once the peer's commitment is the one in a block.
			const afterClose = await bitcoinOf('after the close');
			for (const host of [alice, bob]) {
				const before = whileOpen.get(host.name)!,
					after = afterClose.get(host.name)!;
				assert.deepEqual(
					after.heldBack,
					[],
					`${host.name}'s node holds Bitcoin back for a transaction that can no longer confirm: ${after.heldBack.join('; ')}`
				);
				const paid =
					before.spendable + before.pool - after.spendable - after.pool;
				assert(
					paid >= 0n && paid <= 20_000n,
					`${host.name}'s Bitcoin wallet could spend ${before.spendable} sat with the channel open and can spend ${after.spendable} after the close, with ${before.pool} and then ${after.pool} in its fee pool: ${paid} sat are not accounted for by fees`
				);
			}
			console.log(
				'10. Force close by the payee with two HTLCs in flight: it claimed one through its second-level transaction, the payer took the other back after its expiry, and tapd verified the proofs.'
			);
		}

		if (FROM <= 11) {
			({ primary, carol, dave } = await primaryStep(
				alice,
				bob,
				assetId,
				asset.decodeAsset(Buffer.from(minted.asset, 'hex')).genesis,
				directory
			));
		}

		if (FROM <= 14) {
			await mixedStep(alice, bob, 3);
			await mixedStep(alice, bob, 2);
		}

		// Every unit is with alice, bob and the primary; carol and dave hold
		// none.
		const holders = [alice, bob, ...(primary ? [primary] : [])];
		for (const [id, total] of [
			[assetId, UNITS],
			[groupedId, GROUPED_UNITS]
		] as const) {
			let held = 0n;
			for (const holder of holders) held += await assetBalance(holder, id);
			assert.equal(held, total);
			if (carol) assert.equal(await assetBalance(carol, id), 0n);
			if (dave) assert.equal(await assetBalance(dave, id), 0n);
		}
		if (FROM > 2)
			console.log(`Ran from step ${FROM}: this is not the whole gate.`);
		else
			console.log(
				`Gate 1 passed: all ${UNITS} units and all ${GROUPED_UNITS} grouped units are with alice, bob and the primary, the 40 the cheater held in the channel with alice.`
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
