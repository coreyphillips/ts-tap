import net from 'net';
import tls from 'tls';
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import {
	Wallet,
	Network,
	EAddressType,
	createMemoryStorage,
	generateMnemonic,
	EProtocol
} from 'beignet';
import { courier, tapfreighter } from 'ts-tap';
import {
	createBeignetAdapter,
	createBeignetMailbox,
	webSocketMailboxTransport,
	unwrap,
	type KeyIndexStore,
	type MailboxSocket,
	type BeignetAdapter
} from '@ts-tap/beignet';

/** These credentials and loopback endpoints are for the isolated local regtest only. */
export const COURIER_URI = 'universerpc://tapd:10029';
export const MAILBOX_URI = 'authmailbox+universerpc://tapd:10029';
// Host ports default to docker/compose.yml's and follow the same overrides.
const port = (name: string, fallback: number): number =>
	Number(process.env[name] ?? fallback);
const bitcoindPort = port('TAP_BITCOIND_PORT', 18443);
const electrumPort = port('TAP_ELECTRUM_PORT', 60401);
const endpoint = `https://127.0.0.1:${port('TAPD_REST_PORT', 18089)}`;
/**
 * Courier URIs name tapd's gRPC listener. This maps each known courier host
 * to the REST listener published for it; any other courier is rejected.
 */
const restEndpoints = new Map([['tapd:10029', endpoint]]);
let macaroon: string | undefined;

export const bitcoin = async <T = unknown>(
	method: string,
	params: unknown[] = [],
	wallet = 'mining'
): Promise<T> => {
	const result = await fetch(
		`http://127.0.0.1:${bitcoindPort}${
			wallet ? `/wallet/${encodeURIComponent(wallet)}` : ''
		}`,
		{
			method: 'POST',
			headers: {
				Authorization: `Basic ${Buffer.from('taptest:taptest').toString(
					'base64'
				)}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 'ts-tap-example',
				method,
				params
			})
		}
	);
	const data = (await result.json()) as {
		result: T;
		error?: { message: string };
	};
	if (data.error) throw new Error(`Bitcoin ${method}: ${data.error.message}`);
	return data.result;
};

/** The block height Electrum currently serves. */
const electrumHeight = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const socket = net.connect(electrumPort, '127.0.0.1');
		let received = '';
		socket.setTimeout(5000, () =>
			socket.destroy(new Error('Electrum did not answer'))
		);
		socket.on('error', reject);
		socket.on('connect', () =>
			socket.write(
				'{"id":1,"method":"blockchain.headers.subscribe","params":[]}\n'
			)
		);
		socket.on('data', (chunk) => {
			received += chunk.toString();
			const end = received.indexOf('\n');
			if (end < 0) return;
			socket.destroy();
			const reply = JSON.parse(received.slice(0, end)) as {
				result?: { height: number };
				error?: unknown;
			};
			if (reply.result) resolve(reply.result.height);
			else reject(new Error(`Electrum: ${JSON.stringify(reply.error)}`));
		});
	});

/** Wait until Electrum has indexed bitcoind's tip, so wallets see new blocks. */
export const waitForElectrum = async (timeoutMs = 60000): Promise<void> => {
	const tip = await bitcoin<number>('getblockcount', [], '');
	const deadline = Date.now() + timeoutMs;
	while (true) {
		try {
			if ((await electrumHeight()) >= tip) return;
		} catch (error) {
			const cause = error as NodeJS.ErrnoException;
			if (
				cause.message !== 'Electrum did not answer' &&
				cause.code !== 'ECONNRESET' &&
				cause.code !== 'ECONNREFUSED'
			)
				throw error;
		}
		if (Date.now() > deadline)
			throw new Error(`Electrum did not reach height ${tip}`);
		await new Promise<void>((resolve) => setTimeout(resolve, 100));
	}
};

export const mine = async (count = 1): Promise<void> => {
	const addr = await bitcoin<string>('getnewaddress');
	await bitcoin('generatetoaddress', [count, addr]);
	await waitForElectrum();
};

export const tapd = async <T = Record<string, unknown>>(
	path: string,
	body?: unknown
): Promise<T> => {
	if (!macaroon)
		macaroon = execFileSync('docker', [
			'compose',
			'-f',
			'docker/compose.yml',
			'exec',
			'-T',
			'tapd',
			'cat',
			'/root/.tapd/data/regtest/admin.macaroon'
		]).toString('hex');
	const response = await fetch(`${endpoint}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Grpc-Metadata-macaroon': macaroon
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	});
	const value = (await response.json()) as T;
	if (!response.ok) throw new Error(`tapd ${path}: ${JSON.stringify(value)}`);
	return value;
};

/** The mining wallet of the chain, and enough blocks to spend from it. */
export const bootstrapChain = async (): Promise<void> => {
	const loaded = await bitcoin<string[]>('listwallets', [], '');
	if (!loaded.includes('mining')) {
		const wallets = await bitcoin<{ wallets: { name: string }[] }>(
			'listwalletdir',
			[],
			''
		);
		await bitcoin(
			wallets.wallets.some((w) => w.name === 'mining')
				? 'loadwallet'
				: 'createwallet',
			['mining'],
			''
		);
	}
	const height = await bitcoin<number>('getblockcount');
	if (height < 101) await mine(101 - height);
};

export const bootstrap = async (): Promise<void> => {
	await bootstrapChain();
	const lnd = JSON.parse(
		execFileSync(
			'docker',
			[
				'compose',
				'-f',
				'docker/compose.yml',
				'exec',
				'-T',
				'lnd',
				'lncli',
				'--network=regtest',
				'newaddress',
				'p2wkh'
			],
			{ encoding: 'utf8' }
		)
	) as { address: string };
	await bitcoin('sendtoaddress', [lnd.address, 10]);
	await mine(6);
};

export const makeWallet = async (
	name: string,
	mnemonic = generateMnemonic(),
	fund = true,
	addressType = EAddressType.p2wpkh
): Promise<Wallet> => {
	const wallet = unwrap(
		await Wallet.create({
			name: name.replace(/[^a-zA-Z0-9]/g, ''),
			mnemonic,
			network: Network.regtest,
			addressType,
			storage: createMemoryStorage(),
			electrumOptions: {
				net,
				tls,
				servers: [
					{
						host: '127.0.0.1',
						tcp: electrumPort,
						ssl: 0,
						protocol: EProtocol.tcp
					}
				]
			},
			gapLimitOptions: {
				lookAhead: 2,
				lookBehind: 2,
				lookAheadChange: 2,
				lookBehindChange: 2
			}
		})
	);
	if (fund) {
		await bitcoin('sendtoaddress', [await wallet.getAddress(), 1]);
		await mine(1);
	}
	unwrap(await wallet.refreshWallet({}));
	return wallet;
};

export const connectAdapter = (
	wallet: Wallet,
	stores?: tapfreighter.FreighterStores,
	keyIndexes?: KeyIndexStore,
	{ publish = true }: { publish?: boolean } = {}
): BeignetAdapter & {
	courier: (uri: string) => courier.UniverseRpcCourier;
} => {
	const base = createBeignetAdapter(wallet, {
		stores,
		keyIndexes,
		pollIntervalMs: 500,
		timeoutMs: 90000
	});
	const transport = webSocketMailboxTransport(
		(url) => new WebSocket(url) as unknown as MailboxSocket
	);
	const mailbox = createBeignetMailbox(base.keys, base.stores, {
		transport,
		randomBytes
	});
	const instances = new Map<string, courier.UniverseRpcCourier>();
	const resolve = (uri: string): courier.UniverseRpcCourier => {
		let instance = instances.get(uri);
		if (!instance) {
			instance = new courier.UniverseRpcCourier(uri, {
				resolveEndpoint: (_uri, host): string | undefined =>
					restEndpoints.get(host),
				fetch,
				retry: { attempts: 30, initialDelayMs: 100, maxDelayMs: 1000 },
				mailbox,
				logger: console
			});
			instances.set(uri, instance);
		}
		return instance;
	};
	const adapter = createBeignetAdapter(wallet, {
		stores: base.stores,
		keyIndexes: base.keyIndexes,
		courier: resolve,
		...(publish ? { proofPublisher: resolve(COURIER_URI) } : {}),
		pollIntervalMs: 500,
		timeoutMs: 90000
	});
	return { ...adapter, courier: resolve };
};

/** Allow the isolated courier to store issuance and transfer leaves. */
export const configureTapd = async (): Promise<void> => {
	await tapd('/v1/taproot-assets/universe/sync/config', {
		global_sync_configs: ['PROOF_TYPE_ISSUANCE', 'PROOF_TYPE_TRANSFER'].map(
			(proof_type) => ({
				proof_type,
				allow_sync_insert: true,
				allow_sync_export: true
			})
		)
	});
};
