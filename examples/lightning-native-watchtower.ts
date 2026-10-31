/** Real asset breach protection with the wallet offline and the tower restarted. */
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { asset } from 'ts-tap';
import {
	BeignetLightningStore,
	NativeAssetWatchtowerServer,
	createAssetWatchtowerTransport,
	unwrap
} from '@ts-tap/beignet';
import { bitcoin, makeWallet, mine } from './helpers';
import {
	assetBalance,
	connect,
	freePort,
	hosts,
	open,
	pay,
	startHost,
	until
} from './lightning-native';

const main = async (): Promise<void> => {
	assert.equal(
		(await bitcoin<{ chain: string }>('getblockchaininfo')).chain,
		'regtest'
	);
	const directory = mkdtempSync(join(tmpdir(), 'native-asset-tower-'));
	const towerMnemonic = generateMnemonic();
	const towerWallet = await makeWallet('towerFees', towerMnemonic, false);
	// The provider prepares bounded fee coins from one ordinary Bitcoin coin.
	await bitcoin('sendtoaddress', [await towerWallet.getAddress(), 0.001]);
	await mine(1);
	unwrap(await towerWallet.refreshWallet({}));
	let pauseSponsoredBroadcast = true;
	let breachTxid = '';
	let sponsorshipSelections = 0;
	let allowed = '';
	const firstBlock = await bitcoin<number>('getblockcount');
	const startTower = async () => {
		const storage = new native.storage.SqliteStorage(
			join(directory, 'tower.sqlite')
		);
		storage.open();
		const node = native.node.LightningNode.fromMnemonic(towerMnemonic, {
			network: native.invoice.Network.REGTEST,
			storage,
			enableNetworking: true
		});
		const transport = createAssetWatchtowerTransport(node);
		const durable = new BeignetLightningStore(storage);
		const provider = new native.wallet.WalletFundingProvider(towerWallet, {
			fixedOutputFees: {
				storage,
				maxFeeSatoshis: 2000n,
				maxTotalFeeSatoshis: 100_000n,
				maxPreparationFeeSatoshis: 2000n,
				feeCoinCount: 4
			}
		});
		const selectFees = provider.selectFeeBumpInputs.bind(provider);
		provider.selectFeeBumpInputs = (...args) => {
			sponsorshipSelections++;
			return selectFees(...args);
		};
		const server = new NativeAssetWatchtowerServer({
			transport,
			store: durable,
			feeSponsorship: {
				fundingProvider: provider,
				feeRatePerVbyte: 2,
				maxFeeSatoshis: 2000n,
				maxTotalFeeSatoshis: 100_000n
			},
			chainHash: node.getChainHash(),
			acceptClient: (peer) => peer.toString('hex') === allowed,
			startHeight: firstBlock,
			chain: {
				height: () => bitcoin<number>('getblockcount'),
				blockHash: (height) => bitcoin<string>('getblockhash', [height]),
				blockTransactions: async (height) => {
					const hash = await bitcoin<string>('getblockhash', [height]);
					const block = await bitcoin<{ tx: { hex: string }[] }>('getblock', [
						hash,
						2
					]);
					return block.tx.map((tx) => Buffer.from(tx.hex, 'hex'));
				},
				isUnspent: async (txid, index) =>
					!!(await bitcoin('gettxout', [txid, index, true])),
				broadcast: (raw) => {
					const tx = Transaction.fromBuffer(raw);
					if (
						pauseSponsoredBroadcast &&
						tx.ins.length > 1 &&
						Buffer.from(tx.ins[0].hash).reverse().toString('hex') === breachTxid
					)
						throw new Error('Sponsored publication paused for restart');
					return bitcoin('sendrawtransaction', [raw.toString('hex')]);
				}
			},
			onError: (error) => {
				if (
					error instanceof Error &&
					error.message === 'Sponsored publication paused for restart'
				)
					return;
				console.error('tower:', error instanceof Error ? error.message : error);
			}
		});
		const port = await freePort();
		await node.listen(port, '127.0.0.1');
		return {
			node,
			server,
			store: durable,
			port,
			close: () => {
				server.close();
				transport.close();
				node.destroy();
			}
		};
	};
	let tower = await startTower();
	try {
		const seedA = generateMnemonic(),
			seedB = generateMnemonic();
		const walletA = await makeWallet('towerAlice', seedA),
			walletB = await makeWallet('towerBob', seedB);
		const towerOptions = {
			watchtowers: [Buffer.from(tower.node.getNodeId(), 'hex')],
			watchtowerFeeRates: [1, 2, 5]
		};
		let alice = await startHost(
			'tower-alice',
			seedA,
			walletA,
			join(directory, 'alice.sqlite'),
			towerOptions
		);
		const bob = await startHost(
			'tower-bob',
			seedB,
			walletB,
			join(directory, 'bob.sqlite')
		);
		hosts.push(alice, bob);
		allowed = alice.node.getNodeId();
		await alice.node.connectPeer(
			tower.node.getNodeId(),
			'127.0.0.1',
			tower.port
		);
		await connect(alice, bob);
		await alice.adapter.minter.queue({
			name: 'Offline justice credits',
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const batch = await alice.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		await alice.adapter.minter.waitForConfirmation(batch.batchId);
		const [minted] = await alice.adapter.minter.listAssets(),
			id = Buffer.from(minted.assetId, 'hex');
		const opened = await open(alice, bob, id, 0n);
		await pay(alice, bob, opened.channelId, id, 100n);
		await until('settled commitment before capture', () =>
			[alice, bob].every((host) => {
				const current = host.node.getRawChannel(opened.channelId)!;
				return (
					!current.isAwaitingRemoteRevocation() &&
					!current.getFullState().needsCommitment
				);
			})
		);
		const channel = bob.node.getRawChannel(opened.channelId)!;
		const plan = channel.prepareForceClose(channel.getSigner()!);
		assert.ok(plan.ok);
		const breach = Transaction.fromBuffer(plan.commitmentTx);
		breachTxid = breach.getId();
		await pay(alice, bob, opened.channelId, id, 25n);
		await until('settled commitment before offline protection', () =>
			[alice, bob].every((host) => {
				const current = host.node.getRawChannel(opened.channelId)!;
				return (
					!current.isAwaitingRemoteRevocation() &&
					!current.getFullState().needsCommitment
				);
			})
		);
		await until('external asset tower acknowledgement', async () => {
			await alice.adapter.lightning.watchtower!.flush();
			return alice.adapter.lightning
				.watchtower!.getHealth()
				.every((t) => t.pending === 0 && t.acknowledged > 0);
		});
		assert.ok(
			alice.adapter.lightning.watchtower!.recover(
				opened.channelId,
				breach.getId()
			),
			'The exact revoked commitment must have a durable backup'
		);
		assert.ok(
			alice.node
				.buildAuxiliaryJusticePackage(
					opened.channelId,
					breach.toBuffer(),
					[1, 2, 5]
				)
				.sweeps.some((sweep) => !!sweep.feeSponsorship),
			'The captured breach must include a low-value sponsor-ready asset remedy'
		);
		alice.adapter.lightning.close();
		alice.node.destroy();
		tower.close();
		tower = await startTower();
		console.log(
			'Asset wallet is offline; the external tower restarted from SQLite.'
		);
		await bitcoin('sendrawtransaction', [breach.toHex()]);
		await mine();
		const preparedAttempts = () =>
			tower.store.transaction((store) =>
				store
					.keys('asset-tower-server/')
					.filter((key) => /\/sponsorship\/[0-9a-f]{64}\/[0-9]+$/.test(key))
					.map((key) => JSON.parse(store.get(key)!))
					.filter((record) => !!record.transaction)
			);
		for (let attempt = 0; attempt < 4; attempt++) {
			await tower.server.poll();
			if (preparedAttempts().length) break;
			await mine();
		}
		const prepared = preparedAttempts();
		assert.equal(
			prepared.length,
			1,
			'A signed sponsored remedy must be durable before the tower restart'
		);
		const sponsoredTxid = Transaction.fromHex(prepared[0].transaction).getId();
		assert.ok(
			sponsorshipSelections >= 2,
			'A bounded fee coin must be prepared'
		);
		const selectionsBeforeRestart = sponsorshipSelections;
		tower.close();
		tower = await startTower();
		pauseSponsoredBroadcast = false;
		await tower.server.poll();
		assert.equal(
			sponsorshipSelections,
			selectionsBeforeRestart,
			'Restart must reuse the exact signed fee attempt'
		);
		const mempool = await bitcoin<string[]>('getrawmempool');
		assert.ok(
			mempool.includes(sponsoredTxid),
			'The external tower must publish the exact sponsored remedy after restart'
		);
		await mine(6);
		await mine(100);
		await until('irrevocable tower fee reservation retirement', async () => {
			await tower.server.poll();
			const actions = tower.store.transaction((store) =>
				store
					.keys('asset-tower-server/')
					.filter((key) => key.includes('/sponsorship/action/'))
					.map((key) => JSON.parse(store.get(key)!))
			);
			return actions.length > 0 && actions.every((action) => action.complete);
		});
		alice = await startHost(
			'tower-alice-restored',
			seedA,
			walletA,
			join(directory, 'alice.sqlite'),
			towerOptions
		);
		hosts[0] = alice;
		assert.ok(
			alice.adapter.lightning.watchtower!.recover(
				opened.channelId,
				breach.getId()
			)
		);
		await until('verified external justice asset recovery', async () => {
			await alice.adapter.lightning.recovery.recover(opened.channelId);
			return (await assetBalance(alice, id)) === 1000n;
		});

		console.log(
			'Sponsored external tower justice and full proof recovery preserved all 1000 asset units while the asset wallet was offline.'
		);
	} finally {
		tower.close();
		await towerWallet.stop();
		for (const host of hosts) {
			host.adapter.lightning.close();
			host.node.destroy();
			await host.wallet.stop();
		}
		if (process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};
void main().catch((error) => {
	console.error(error instanceof Error ? error.stack : error);
	process.exitCode = 1;
});
