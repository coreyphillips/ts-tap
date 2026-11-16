import * as native from 'beignet/lightning';
import { tapfreighter, tapgarden } from 'ts-tap';
import type { lightning } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningEvent,
	type AssetLightningHost,
	type AssetLightningService,
	type AssetLightningStartOptions,
	type AssetLightningWallet,
	type LightningStoreBackend
} from '../src/lightning';
import { encodeAssetFunding } from '../src/lightning-channel';

/** The generator point: a key every curve check accepts. */
export const KEY = Buffer.from(
	'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
	'hex'
);

export interface FakeBackend extends LightningStoreBackend {
	rows: Map<string, string>;
	/** Makes the named call throw, as a database that is going away does. */
	broken?: 'get' | 'set' | 'transaction';
}

/**
 * An extension's rows as the engine keeps them: synchronous, rolled back on
 * a throw, and a transaction opened inside another refused before it runs.
 */
export const fakeBackend = (): FakeBackend => {
	const rows = new Map<string, string>();
	let open = false;
	const backend: FakeBackend = {
		rows,
		get: (key) => {
			if (backend.broken === 'get') throw new Error('disk');
			return rows.get(key) ?? null;
		},
		set: (key, value) => {
			if (backend.broken === 'set') throw new Error('disk');
			rows.set(key, value);
		},
		delete: (key) => {
			rows.delete(key);
		},
		list: (start) =>
			[...rows]
				.filter(([key]) => key.startsWith(start))
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, value]) => ({ key, value })),
		transaction<T>(fn: () => T): T {
			if (open || backend.broken === 'transaction')
				throw new Error('a transaction is already open');
			open = true;
			const before = new Map(rows);
			try {
				return fn();
			} catch (error) {
				rows.clear();
				for (const [key, value] of before) rows.set(key, value);
				throw error;
			} finally {
				open = false;
			}
		}
	};
	return backend;
};

const NODE_METHODS = [
	'registerRawCustomMessageTypes',
	'sendRawCustomMessage',
	'getPeerCustomRecords',
	'getAuxiliaryChannelInfo',
	'getAuxiliaryHtlcMode',
	'openAuxiliaryChannel',
	'setAuxiliaryFundingData',
	'fundAuxiliaryChannel',
	'getChannelMonitorState',
	'queryAuxiliaryRoute'
];
const SCRIPTS = [
	'buildTaprootSecondLevelOutput',
	'buildTaprootOfferedHtlcOutput',
	'buildTaprootReceivedHtlcOutput',
	'createTaprootFundingScript'
];

/**
 * Gives the installed Beignet the names of an engine with asset channels,
 * and returns what takes them away again. Only the names: nothing a test
 * relies on the engine for is behind them.
 */
export const withAssetEngine = (): (() => void) => {
	const undo: (() => void)[] = [];
	const add = (target: object, name: string, value: unknown): void => {
		if (name in target) return;
		Object.defineProperty(target, name, {
			value,
			configurable: true,
			writable: true
		});
		undo.push(() => {
			delete (target as Record<string, unknown>)[name];
		});
	};
	for (const name of NODE_METHODS)
		add(native.node.LightningNode.prototype, name, () => undefined);
	for (const name of SCRIPTS)
		add(native.script, name, () => {
			throw new Error('not in this engine');
		});
	add(native.features.Feature, 'OPTION_TAPROOT_OVERLAY', 180);
	return () => undo.forEach((step) => step());
};

export interface FakeChannel {
	info: {
		channelId: Buffer;
		temporaryChannelId: Buffer;
		peerPubkey: string;
		state: string;
		channelData: Buffer;
		localAssetBalance: bigint;
		remoteAssetBalance: bigint;
		nextLocalHtlcId: bigint;
		localBalanceMsat: bigint;
		remoteBalanceMsat: bigint;
		dustLimitSatoshis: bigint;
	};
	state: Record<string, unknown>;
}

/** A channel of the fake node, with the close key every test checks for. */
export const fakeChannel = (
	seed: number,
	peer: string,
	state = 'NORMAL',
	local = 0n
): FakeChannel => {
	const channelId = Buffer.alloc(32, seed);
	const temporaryChannelId = Buffer.alloc(32, seed + 100);
	return {
		info: {
			channelId,
			temporaryChannelId,
			peerPubkey: peer,
			state,
			channelData: encodeAssetFunding({
				channel: { fundedAssets: [], decimalDisplay: 2 },
				destination: {
					btcInternalKey: KEY,
					assetInternalKey: KEY,
					scriptKeys: new Map()
				},
				stxo: true,
				spender: true
			}),
			localAssetBalance: local,
			remoteAssetBalance: 0n,
			nextLocalHtlcId: 0n,
			localBalanceMsat: 90_000_000n,
			remoteBalanceMsat: 10_000_000n,
			dustLimitSatoshis: 354n
		},
		state: {
			// The engine's own state of an opener, so that what the engine
			// does with a state (it serializes one whole) works on this one.
			...native.channel.createOpenerState({
				temporaryChannelId,
				fundingSatoshis: 100_000n,
				pushMsat: 10_000_000n,
				localConfig: {
					...native.channel.DEFAULT_CHANNEL_CONFIG,
					channelReserveSatoshis: 1000n
				},
				localBasepoints: {
					fundingPubkey: KEY,
					revocationBasepoint: KEY,
					paymentBasepoint: KEY,
					delayedPaymentBasepoint: KEY,
					htlcBasepoint: KEY,
					firstPerCommitmentPoint: KEY
				},
				localPerCommitmentSeed: Buffer.alloc(32, seed)
			} as never),
			channelId,
			state,
			isInitiator: true,
			fundingTxid: Buffer.alloc(32, 7),
			remoteCommitmentSignature: Buffer.alloc(64, 1),
			remoteConfig: {
				...native.channel.DEFAULT_CHANNEL_CONFIG,
				channelReserveSatoshis: 1000n
			}
		}
	};
};

export interface FakePeer {
	pubkey: string;
	remoteInit?: unknown;
	records?: Map<bigint, Buffer>;
}

/** A node with every method the adapter calls, and nothing behind most. */
/**
 * The fake node: what the tests read and replace is named, and every other
 * method the adapter calls is there under its engine name.
 */
export interface FakeNode {
	peers: FakePeer[];
	channels: FakeChannel[];
	payments: Map<string, unknown>;
	closed: unknown[][];
	/** Says an event to whoever listens, as the engine does. */
	emit: (event: string, ...args: unknown[]) => void;
	listChannels: () => { channelId: Buffer }[];
	forceCloseChannel: (...args: unknown[]) => { ok: boolean };
	[method: string]: unknown;
}

export const fakeNode = (peers: FakePeer[] = []): FakeNode => {
	const unreached = (): never => {
		throw new Error('not reached in this test');
	};
	const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	const node: FakeNode = {
		peers,
		channels: [] as FakeChannel[],
		payments: new Map<string, unknown>(),
		closed: [] as unknown[][],
		registerRawCustomMessageTypes: (): (() => void) => () => undefined,
		sendRawCustomMessage: (): void => undefined,
		on: (event: string, listener: (...args: unknown[]) => void): void => {
			listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
		},
		off: (event: string, listener: (...args: unknown[]) => void): void => {
			listeners.get(event)?.delete(listener);
		},
		emit: (event: string, ...args: unknown[]): void => {
			for (const listener of [...(listeners.get(event) ?? [])])
				listener(...args);
		},
		getNodeId: (): string => KEY.toString('hex'),
		getNodeInfo: (): { network: string } => ({ network: 'regtest' }),
		getCurrentBlockHeight: (): number => 100,
		listChannels: (): { channelId: Buffer }[] =>
			node.channels.map((channel) => ({ channelId: channel.info.channelId })),
		listPeers: (): FakePeer[] => node.peers,
		getRawChannel: (id: Buffer): unknown => {
			const found = node.channels.find((c) => c.info.channelId.equals(id));
			return found
				? {
						getFullState: () => found.state,
						getFundingPubkeys: () => undefined
					}
				: null;
		},
		getPeerCustomRecords: (peer: string): Map<bigint, Buffer> =>
			node.peers.find((item) => item.pubkey === peer)?.records ?? new Map(),
		getAuxiliaryChannelInfo: (id: Buffer): unknown =>
			node.channels.find((c) => c.info.channelId.equals(id))?.info,
		getAuxiliaryHtlcMode: (peer: string): string => {
			if (!node.peers.some((item) => item.pubkey === peer))
				throw new Error('peer is not connected');
			return 'fixed';
		},
		openAuxiliaryChannel: unreached,
		setAuxiliaryFundingData: (): void => undefined,
		fundAuxiliaryChannel: unreached,
		getChannelMonitorState: (): undefined => undefined,
		getPayment: (hash: Buffer): unknown =>
			node.payments.get(hash.toString('hex')),
		getInvoice: (): undefined => undefined,
		queryAuxiliaryRoute: (): null => null,
		createInvoice: unreached,
		sendPaymentToRoute: unreached,
		closeChannel: (...args: unknown[]): { ok: boolean } => {
			node.closed.push(['close', ...args]);
			return { ok: true };
		},
		forceCloseChannel: (...args: unknown[]): { ok: boolean } => {
			node.closed.push(['force', ...args]);
			return { ok: true };
		}
	};
	return node;
};

/** The parts of an on-chain adapter the service is built over, with no chain. */
export const fakeWallet = (): AssetLightningWallet => {
	const stores = tapfreighter.memoryFreighterStores();
	let index = 0;
	return {
		network: 'regtest',
		keys: {
			deriveNextKey: async (family: number) => ({
				pubKey: KEY,
				locator: { family, index: index++ }
			})
		},
		anchor: {
			taprootInternalKey: async () => KEY,
			broadcast: async () => undefined
		},
		chain: {},
		stores,
		freighter: { verifierContext: () => ({}) },
		lock: tapgarden.storesLock(stores)
	} as unknown as AssetLightningWallet;
};

/** A bound host with its service running over fakes, and what the tests watch. */
export interface Started {
	backend: FakeBackend;
	store: lightning.LightningStore;
	host: AssetLightningHost<unknown>;
	node: FakeNode;
	wallet: AssetLightningWallet;
	events: AssetLightningEvent[];
	errors: unknown[];
	clock: { now: bigint };
	service: AssetLightningService;
}

/** Call inside `withAssetEngine()`. */
export const startedService = (
	peers: FakePeer[] = [{ pubkey: KEY.toString('hex'), remoteInit: {} }],
	options: Partial<AssetLightningStartOptions> = {}
): Started => {
	const backend = fakeBackend();
	const store = lightningStore(backend, 'tap/ln/');
	const host = createAssetLightningHost<unknown>({ store, hrp: 'taprt' });
	const node = fakeNode(peers);
	host.attachment.bind(node);
	const events: AssetLightningEvent[] = [];
	const errors: unknown[] = [];
	const clock = { now: 1_000n };
	const wallet = fakeWallet();
	const service = host.start(wallet, {
		fetchProvenance: async (): Promise<never> => {
			throw new Error('not reached in this test');
		},
		now: (): bigint => clock.now,
		onEvent: (event): number => events.push(event),
		onError: (error): number => errors.push(error),
		...options
	});
	return { backend, store, host, node, wallet, events, errors, clock, service };
};

/**
 * The service's own collaborators, for a test to stand in for: the funding
 * controller and wallet, which need a peer and real assets to run, and the
 * payments, which need a route.
 */
export const innards = (
	service: AssetLightningService
): {
	funding: Record<string, unknown>;
	fundingWallet: Record<string, unknown>;
	payments: Record<string, unknown>;
} => service as never;

export const codeOf = (run: () => unknown): string | undefined => {
	try {
		run();
	} catch (error) {
		return (error as { code?: string }).code;
	}
	return undefined;
};

export const rejection = async (
	promise: Promise<unknown>
): Promise<string | undefined> => {
	try {
		await promise;
	} catch (error) {
		return (error as { code?: string }).code ?? String(error);
	}
	return undefined;
};

export const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
