/** Real asset breach protection with the wallet offline and the tower restarted. */
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import { mnemonicToSeedSync } from 'bip39';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { asset, encoding } from 'ts-tap';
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
	const childKind = process.env.NATIVE_TOWER_CHILD_RECOVERY;
	assert(
		childKind === undefined ||
			childKind === 'timeout' ||
			childKind === 'success'
	);
	const childRecovery = childKind !== undefined;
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
	let childTxid = '';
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
			allowRevokedChildCustody: childRecovery,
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
				getTransaction: async (txid) => {
					try {
						return Buffer.from(
							await bitcoin<string>('getrawtransaction', [txid]),
							'hex'
						);
					} catch (error) {
						if (
							error instanceof Error &&
							/No such mempool|not found/.test(error.message)
						)
							return undefined;
						throw error;
					}
				},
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
						tx.ins.some((input) =>
							[breachTxid, childTxid].includes(
								Buffer.from(input.hash).reverse().toString('hex')
							)
						)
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
			allowRevokedChildCustody: childRecovery,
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
			join(directory, 'bob.sqlite'),
			{ allowRevokedChildCustody: childRecovery }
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
		const opened = await open(alice, bob, id, childRecovery ? 50_000_000n : 0n);
		assert.equal(
			native.channel.isRevokedChildCustodyChannel(
				bob.node.getRawChannel(opened.channelId)!.getFullState().channelType
			),
			childRecovery
		);
		await pay(alice, bob, opened.channelId, id, 100n);
		const preimage = Buffer.alloc(32, 37),
			paymentHash = encoding.sha256(preimage);
		const receiver = childKind === 'success' ? bob : alice;
		const sender = childKind === 'success' ? alice : bob;
		if (childRecovery) {
			const invoice = await receiver.adapter.lightning.payments.createInvoice({
				peer: Buffer.from(sender.node.getNodeId(), 'hex'),
				asset: { assetId: id },
				amount: 75n,
				hold: true,
				paymentHash
			});
			await sender.adapter.lightning.payments.payInvoice({
				channelId: opened.channelId,
				asset: { assetId: id },
				invoice: invoice.bolt11,
				maxFeeMsat: 0n
			});
			await until('held custody HTLC committed', () =>
				[alice, bob].every((host) =>
					[
						...host.node
							.getRawChannel(opened.channelId)!
							.getFullState()
							.htlcs.values()
					].some(
						(htlc) =>
							htlc.auxiliaryAmount === 75n &&
							htlc.state === native.channel.HtlcState.COMMITTED
					)
				)
			);
			await until('held custody invoice accepted', () =>
				receiver.node
					.listHoldInvoices()
					.some(
						(heldInvoice) =>
							heldInvoice.paymentHash === paymentHash.toString('hex') &&
							heldInvoice.state === 'ACCEPTED'
					)
			);
		}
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
		let ownerChild: Transaction | undefined;
		let ownerFeeAction: string | undefined;
		if (childRecovery) {
			const state = native.storage.deserializeChannelState(
				native.storage.serializeChannelState(channel.getFullState())
			);
			state.auxiliaryProvider = bob.adapter.lightning.payments.provider;
			const channelIndex = bob.storage.loadChannelKeyIndex(
				opened.channelId.toString('hex')
			);
			assert.notEqual(channelIndex, null);
			const keys = native.keys.deriveChannelKeys(
				native.keys.bip32RootFromSeed(mnemonicToSeedSync(seedB)),
				1,
				channelIndex!
			);
			assert(
				keys.channelBasepoints.htlcBasepoint.equals(
					state.localBasepoints.htlcBasepoint
				)
			);
			const tracked = native.chain.classifyOutputs(
				breach,
				state,
				native.chain.CommitmentType.OUR_COMMITMENT,
				state.localCommitmentNumber
			);
			const resolutions = native.chain.resolveOurCommitmentOutputs(
				state,
				tracked,
				state.localCommitmentNumber,
				bob.destination,
				1,
				new Map([[paymentHash.toString('hex'), preimage]]),
				keys.delayedPaymentBasepointSecret,
				keys.htlcBasepointSecret,
				state.remoteHtlcSignatures
			);
			const output = resolutions.find(
				(item) =>
					item.trackedOutput.outputType ===
					(childKind === 'success'
						? native.chain.OutputType.RECEIVED_HTLC
						: native.chain.OutputType.OFFERED_HTLC)
			);
			assert(output?.spendTx && output.witness);
			ownerFeeAction = `asset-htlc:${opened.channelId.toString(
				'hex'
			)}:${breachTxid}:${output.trackedOutput.outputIndex}`;
			for (let attempt = 0; attempt < 4; attempt++) {
				unwrap(await walletB.refreshWallet({}));
				try {
					const selected = await bob.fundingProvider.selectFeeBumpInputs(
						1000n,
						500,
						{
							fixedOutputs: true,
							feeActionId: ownerFeeAction,
							maxFeeSatoshis: 3000n
						}
					);
					ownerChild = native.chain.attachFeeInputsToZeroFeeHtlcTx({
						htlcTx: output.spendTx,
						htlcWitness: output.witness,
						walletInputs: selected.inputs,
						changeScript: selected.changeScript,
						feeratePerVbyte: 2,
						fixedOutputs: true,
						maxFeeSatoshis: selected.maxFeeSatoshis
					}).tx;
					ownerChild.ins.push(ownerChild.ins.shift()!);
					selected.inputs.forEach((input, index) =>
						ownerChild!.setWitness(
							index,
							input.signWitness(ownerChild!, index, input.value)
						)
					);
					break;
				} catch (error) {
					if (
						!(
							error &&
							typeof error === 'object' &&
							'code' in error &&
							error.code === 'FEE_PREPARATION_PENDING'
						)
					)
						throw error;
					await mine();
				}
			}
			assert(ownerChild, 'Owner child fees must be prepared');
			childTxid = ownerChild.getId();
			assert(
				childKind === 'success'
					? receiver.node.settleHeldHtlc(paymentHash, preimage)
					: receiver.node.cancelHoldInvoice(paymentHash)
			);
		} else await pay(alice, bob, opened.channelId, id, 25n);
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
		if (childRecovery) {
			assert(
				alice.adapter.lightning
					.watchtower!.getHealth()
					.some((health) => health.scopedCustodyAcknowledged > 0)
			);
			assert.equal(
				alice.node.buildAuxiliaryJusticePackage(
					opened.channelId,
					breach.toBuffer(),
					[1]
				).childCustody?.length,
				1
			);
		}
		assert.ok(
			alice.adapter.lightning.watchtower!.recover(
				opened.channelId,
				breach.getId()
			),
			'The exact revoked commitment must have a durable backup'
		);
		assert.ok(
			childRecovery ||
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
		if (childRecovery) {
			bob.adapter.lightning.close();
			bob.node.destroy();
		}
		tower.close();
		tower = await startTower();
		console.log(
			'Asset wallet is offline; the external tower restarted from SQLite.'
		);
		await bitcoin('sendrawtransaction', [breach.toHex()]);
		await mine();
		if (ownerChild) {
			const height = await bitcoin<number>('getblockcount');
			if (ownerChild.locktime >= height)
				await mine(ownerChild.locktime - height + 1);
			await bitcoin('sendrawtransaction', [ownerChild.toHex()]);
			await mine();
			assert.equal(
				await bitcoin('gettxout', [
					breachTxid,
					ownerChild.ins[ownerChild.ins.length - 1].index,
					true
				]),
				null
			);
			console.log(
				'The revoked owner confirmed its HTLC child with a reordered fee input before the tower scanned the breach.'
			);
		}
		const preparedAttempts = () =>
			tower.store.transaction((store) =>
				store
					.keys('asset-tower-server/')
					.filter((key) =>
						/\/sponsorship\/(?:child\/[0-9a-f]{64}\/)?[0-9a-f]{64}\/[0-9]+$/.test(
							key
						)
					)
					.map((key) => JSON.parse(store.get(key)!))
					.filter((record) => !!record.transaction)
			);
		for (let attempt = 0; attempt < 4; attempt++) {
			await tower.server.poll();
			if (preparedAttempts().length) break;
			await mine();
		}
		const prepared = preparedAttempts();
		assert.ok(
			prepared.length >= 1,
			'A signed sponsored remedy must be durable before the tower restart'
		);
		const preparedRemedy = prepared.find((record) =>
			Transaction.fromHex(record.transaction).ins.some(
				(input) =>
					Buffer.from(input.hash).reverse().toString('hex') ===
					(childRecovery ? childTxid : breachTxid)
			)
		);
		assert(
			preparedRemedy,
			'The expected asset source must have a durable sponsored remedy'
		);
		const sponsoredTxid = Transaction.fromHex(
			preparedRemedy.transaction
		).getId();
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
		if (ownerFeeAction) {
			const ownerJournal = new native.storage.SqliteStorage(bob.database);
			ownerJournal.open();
			try {
				const ownerProvider = new native.wallet.WalletFundingProvider(walletB, {
					fixedOutputFees: {
						storage: ownerJournal,
						maxFeeSatoshis: 10_000n,
						maxTotalFeeSatoshis: 1_000_000n,
						maxPreparationFeeSatoshis: 10_000n,
						feeCoinCount: 4
					}
				});
				await ownerProvider.retireFixedOutputFeeAction(ownerFeeAction);
			} finally {
				ownerJournal.close();
			}
		}
		alice = await startHost(
			'tower-alice-restored',
			seedA,
			walletA,
			join(directory, 'alice.sqlite'),
			{ ...towerOptions, autoReconnect: false }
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
