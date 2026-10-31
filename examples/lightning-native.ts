/** Real Bitcoin regtest, native peer transport, durable channels and asset recovery. */
import assert from 'assert/strict';
import net from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Wallet, generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { address, networks } from 'bitcoinjs-lib';
import { asset, proof, tapgarden } from 'ts-tap';
import {
	BeignetLightningStore,
	createNativeBeignetAdapter,
	unwrap
} from '@ts-tap/beignet';
import { bitcoin, makeWallet, mine } from './helpers';

type Adapter = ReturnType<typeof createNativeBeignetAdapter>;
interface Host {
	name: string;
	mnemonic: string;
	wallet: Wallet;
	database: string;
	storage: native.storage.SqliteStorage;
	node: native.node.LightningNode;
	fundingProvider: native.wallet.WalletFundingProvider;
	adapter: Adapter;
	destination: Buffer;
	listeningPort?: number;
}
export const hosts: Host[] = [];
const errors: string[] = [];
const delay = (milliseconds: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, milliseconds));
export const until = async (
	label: string,
	probe: () => boolean | Promise<boolean>,
	milliseconds = 120000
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
			.join('; ')}`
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
const point = (p: proof.Proof): string => {
	const outpoint = proof.proofOutPoint(p);
	return `${Buffer.from(outpoint.hash).reverse().toString('hex')}:${
		outpoint.index
	}`;
};
export const provenance = async (p: proof.Proof): Promise<proof.File> => {
	for (const host of hosts) {
		const bytes = await host.adapter.stores.proofs.getProofFile(
			asset.assetId(p.asset).toString('hex'),
			p.asset.scriptKey.toString('hex'),
			point(p)
		);
		if (bytes) return proof.decodeFile(bytes);
	}
	throw new Error('The peer funding input provenance is unavailable');
};
export const startHost = async (
	name: string,
	mnemonic: string,
	wallet: Wallet,
	database: string,
	towerOptions: {
		nativeTaprootFunding?: boolean;
		autoReconnect?: boolean;
		interactiveFunding?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['interactiveFunding'];
		watchtowers?: readonly Buffer[];
		watchtowerFeeRates?: readonly number[];
		acceptIncoming?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['acceptIncoming'];
		fetchProvenance?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['fetchProvenance'];
		validateAcceptedChannel?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['validateAcceptedChannel'];
		allowLegacyHtlcSignatures?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['allowLegacyHtlcSignatures'];
		openingCsvPolicy?: Parameters<
			typeof createNativeBeignetAdapter
		>[1]['openingCsvPolicy'];
		allowRevokedChildCustody?: boolean;
	} = {}
): Promise<Host> => {
	const storage = new native.storage.SqliteStorage(database);
	storage.open();
	const adapter = createNativeBeignetAdapter(wallet, {
		...towerOptions,
		lightningStore: new BeignetLightningStore(storage),
		fetchProvenance: towerOptions.fetchProvenance ?? provenance,
		acceptIncoming:
			towerOptions.acceptIncoming ??
			(async (proposal) =>
				hosts.some(
					(host) => host.node.getNodeId() === proposal.peer.toString('hex')
				) && proposal.assets.every((balance) => balance.amount <= 1000n)),
		price: (_peer, request) => ({
			assetRate: { coefficient: 100_000_000n, scale: 0 },
			expiry: request.expiry
		}),
		activationHeight: 1,
		pollIntervalMs: 300,
		timeoutMs: 90000,
		onError: (error) => {
			const message = `${name}: ${
				error instanceof Error ? error.message : String(error)
			}`;
			errors.push(message);
			console.error(message);
		}
	});
	const destination = address.toOutputScript(
		await wallet.getAddress(),
		networks.regtest
	);
	const fundingProvider = new native.wallet.WalletFundingProvider(wallet, {
		fixedOutputFees: {
			storage,
			maxFeeSatoshis: 10_000n,
			maxTotalFeeSatoshis: 1_000_000n,
			maxPreparationFeeSatoshis: 10_000n,
			feeCoinCount: 4
		}
	});
	const node = native.node.LightningNode.fromMnemonic(mnemonic, {
		network: native.invoice.Network.REGTEST,
		chainHashes: [native.channel.REGTEST_CHAIN_HASH],
		storage,
		chainBackend: new native.chain.ElectrumBackend(wallet.electrum),
		fundingProvider,
		enableNetworking: true,
		preferTaproot: true,
		nativeTaprootFunding: towerOptions.nativeTaprootFunding,
		autoReconnect: towerOptions.autoReconnect,
		auxiliaryChannels: adapter.lightning.hooks,
		sweepDestinationScript: destination,
		forwardingFeeBaseMsat: 0,
		forwardingFeePropMillionths: 0,
		forwardingCltvDelta: 40
	});
	node.on('node:error', (error) => {
		if (error.code !== 'NO_ROUTING_HINTS') {
			const message = `${name}: ${error.code}: ${error.message}`;
			errors.push(message);
			console.error(message);
		}
	});
	adapter.lightning.bind(node);
	await until(
		`${name} chain initialization`,
		() => node.getCurrentBlockHeight() > 0
	);
	return {
		name,
		mnemonic,
		wallet,
		database,
		storage,
		node,
		fundingProvider,
		adapter,
		destination
	};
};
export const connect = async (left: Host, right: Host): Promise<void> => {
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
const mempoolHas = async (txid: string): Promise<boolean> =>
	(await bitcoin<string[]>('getrawmempool')).includes(txid);
export const open = async (
	left: Host,
	right: Host,
	assetId: Buffer,
	pushMsat = 500_000_000n
): Promise<{ pendingChannelId: Buffer; channelId: Buffer }> => {
	unwrap(await left.wallet.refreshWallet({}));
	const opened = await left.adapter.lightning.openChannel({
		peer: Buffer.from(right.node.getNodeId(), 'hex'),
		assets: [{ assetId, amount: 1000n }],
		fundingSatoshis: 2_000_000n,
		pushMsat,
		feeRate: 1
	});
	const fundingTxid = Buffer.from(
		left.node.getRawChannel(opened.channelId)!.getFullState().fundingTxid!
	)
		.reverse()
		.toString('hex');
	await until('asset funding broadcast', () => mempoolHas(fundingTxid));
	await mine(6);
	await until('asset channel ready', () =>
		[left, right].every(
			(host) =>
				host.node.getAuxiliaryChannelInfo(opened.channelId)?.state ===
				native.channel.ChannelState.NORMAL
		)
	);
	for (const host of [left, right])
		assert(
			native.channel.isFixedAssetHtlcChannel(
				host.node.getRawChannel(opened.channelId)!.getFullState().channelType
			),
			'Native asset channel did not negotiate fixed HTLC outputs'
		);
	await Promise.all(
		[left, right].map((host) =>
			host.adapter.lightning.confirmChannel(opened.pendingChannelId)
		)
	);
	return opened;
};
export const pay = async (
	from: Host,
	to: Host,
	channelId: Buffer,
	assetId: Buffer,
	amount: bigint
): Promise<void> => {
	const invoice = await to.adapter.lightning.payments.createInvoice({
		peer: Buffer.from(from.node.getNodeId(), 'hex'),
		asset: { assetId },
		amount
	});
	const sent = await from.adapter.lightning.payments.payInvoice({
		channelId,
		invoice: invoice.bolt11,
		asset: { assetId },
		maxFeeMsat: 0n
	});
	await until(
		'asset payment settlement',
		() =>
			from.node.getPayment(invoice.paymentHash)?.status !==
			native.node.PaymentStatus.PENDING
	);
	assert.equal(
		from.node.getPayment(invoice.paymentHash)?.status,
		native.node.PaymentStatus.COMPLETED
	);
	assert.equal(
		to.node.getPayment(invoice.paymentHash)?.status,
		native.node.PaymentStatus.COMPLETED
	);
	assert.equal(sent.assetAmount, amount);
	await until('durable HTLC removal', () =>
		[from, to].every(
			(host) =>
				host.node.getRawChannel(channelId)!.getFullState().htlcs.size === 0
		)
	);
};
const recoverBalances = async (
	left: Host,
	right: Host,
	channelId: Buffer,
	assetId: Buffer,
	expectedLeft: bigint,
	expectedRight: bigint
): Promise<void> => {
	await until('verified close proof import', async () => {
		await Promise.all(
			[left, right].map((host) =>
				host.adapter.lightning.recovery.recover(channelId)
			)
		);
		return (
			(await assetBalance(left, assetId)) === expectedLeft &&
			(await assetBalance(right, assetId)) === expectedRight
		);
	});
};

const main = async (): Promise<void> => {
	const chain = await bitcoin<{ chain: string }>('getblockchaininfo');
	assert.equal(
		chain.chain,
		'regtest',
		'This example only runs on Bitcoin regtest'
	);
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-native-'));
	try {
		const mnemonicA = generateMnemonic(),
			mnemonicB = generateMnemonic();
		const walletA = await makeWallet('nativeA', mnemonicA),
			walletB = await makeWallet('nativeB', mnemonicB);
		let alice = await startHost(
			'alice',
			mnemonicA,
			walletA,
			join(directory, 'alice.sqlite')
		);
		hosts.push(alice);
		const bob = await startHost(
			'bob',
			mnemonicB,
			walletB,
			join(directory, 'bob.sqlite')
		);
		hosts.push(bob);
		await connect(alice, bob);
		await alice.adapter.minter.queue({
			name: 'Native channel credits',
			type: asset.AssetType.Normal,
			amount: 5000n
		});
		const batch = await alice.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		const mint = await alice.adapter.minter.waitForConfirmation(batch.batchId);
		assert.equal(mint.state, tapgarden.BatchState.Finalized);
		const minted = (await alice.adapter.minter.listAssets()).find(
			(record) => record.name === 'Native channel credits'
		)!;
		const assetId = Buffer.from(minted.assetId, 'hex');
		console.log(
			'Minted and verified the regtest asset with the Beignet wallet.'
		);

		const first = await open(alice, bob, assetId);
		await pay(alice, bob, first.channelId, assetId, 75n);
		await pay(bob, alice, first.channelId, assetId, 25n);
		assert.equal(
			alice.node.getAuxiliaryChannelInfo(first.channelId)!.localAssetBalance,
			950n
		);
		assert.equal(
			bob.node.getAuxiliaryChannelInfo(first.channelId)!.localAssetBalance,
			50n
		);
		console.log(
			'Native funding and payments in both directions passed over encrypted peer connections.'
		);

		alice.adapter.lightning.close();
		alice.node.destroy();
		alice = await startHost('alice', mnemonicA, walletA, alice.database);
		hosts[0] = alice;
		await connect(alice, bob);
		await until('restored channel reestablishment', () =>
			[alice, bob].every(
				(host) =>
					host.node.getAuxiliaryChannelInfo(first.channelId)?.state ===
					native.channel.ChannelState.NORMAL
			)
		);
		await alice.adapter.lightning.confirmChannel(first.pendingChannelId);
		assert.equal(
			alice.node.getAuxiliaryChannelInfo(first.channelId)!.localAssetBalance,
			950n
		);
		console.log(
			'SQLite restart restored the channel, asset commitments and negotiated balances.'
		);

		const cooperative = alice.node.closeChannel(
			first.channelId,
			alice.destination
		);
		assert.equal(cooperative.ok, true, cooperative.error);
		await until('cooperative close broadcast', async () => {
			const hex = alice.node.getRawChannel(first.channelId)?.getFullState()
				.lastCooperativeCloseTxHex;
			return (
				!!hex &&
				(await mempoolHas(
					Buffer.from(proof.txid(proof.decodeTx(Buffer.from(hex, 'hex'))))
						.reverse()
						.toString('hex')
				))
			);
		});
		await mine(6);
		await recoverBalances(alice, bob, first.channelId, assetId, 4950n, 50n);
		console.log(
			'Cooperative close returned both asset balances to verified wallet-owned outputs.'
		);

		const second = await open(alice, bob, assetId);
		await pay(alice, bob, second.channelId, assetId, 50n);
		const forced = alice.node.forceCloseChannel(
			second.channelId,
			alice.destination
		);
		assert.equal(forced.ok, true, forced.error);
		await until('force close broadcast', () =>
			mempoolHas(forced.commitmentTxid!)
		);
		await mine(1);
		await until('force close output classification', () =>
			[alice, bob].every(
				(host) =>
					!!host.node.getChannelMonitorState(second.channelId)
						?.commitmentBroadcast
			)
		);
		await mine(150);
		await until(
			'asset sweep broadcast',
			async () =>
				(await bitcoin<string[]>('getrawmempool')).length > 0 ||
				[alice, bob].every(
					(host) =>
						host.node
							.getChannelMonitorState(second.channelId)
							?.trackedOutputs.some(
								(output) => !!output.auxiliaryData && !!output.resolutionTxid
							)
				)
		);
		await mine(6);
		await recoverBalances(alice, bob, second.channelId, assetId, 4900n, 100n);
		console.log(
			'Force close, delayed sweeps and verified asset proof import passed.'
		);
		assert.equal(
			(await assetBalance(alice, assetId)) + (await assetBalance(bob, assetId)),
			5000n
		);
		console.log(
			'Native regtest lifecycle passed with all 5000 asset units accounted for.'
		);
	} finally {
		for (const host of hosts) {
			host.adapter.lightning.close();
			host.node.destroy();
			await host.wallet.stop();
		}
		if (process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};
if (require.main === module)
	void main().catch((error) => {
		console.error(error instanceof Error ? error.stack : error);
		process.exitCode = 1;
	});
