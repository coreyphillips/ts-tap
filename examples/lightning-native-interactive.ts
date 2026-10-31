/** Native-only dual funding and asset splice consensus validation on Bitcoin regtest. */
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { asset, proof, encoding } from 'ts-tap';
import { unwrap } from '@ts-tap/beignet';
import { bitcoin, makeWallet, mine } from './helpers';
import {
	assetBalance,
	connect,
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
	const directory = mkdtempSync(join(tmpdir(), 'native-asset-interactive-'));
	console.log(`Interactive native channel state: ${directory}`);
	let completed = false;
	try {
		const mnemonicA = generateMnemonic(),
			mnemonicB = generateMnemonic();
		const walletA = await makeWallet('interactiveA', mnemonicA),
			walletB = await makeWallet('interactiveB', mnemonicB);
		let alice = await startHost(
			'alice',
			mnemonicA,
			walletA,
			join(directory, 'alice.sqlite')
		);
		let bob = await startHost(
			'bob',
			mnemonicB,
			walletB,
			join(directory, 'bob.sqlite')
		);
		hosts.push(alice, bob);
		await connect(alice, bob);
		await alice.adapter.minter.queue({
			name: 'Native interactive credits',
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const minted = await alice.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		await alice.adapter.minter.waitForConfirmation(minted.batchId);
		const assetId = Buffer.from(
			(await alice.adapter.minter.listAssets())[0].assetId,
			'hex'
		);
		const recovery = async (
			channelId: Buffer,
			left: bigint,
			right: bigint
		): Promise<void> =>
			until('complete interactive asset recovery', async () => {
				await Promise.all(
					[alice, bob].map((host) =>
						host.adapter.lightning.recovery.recover(channelId)
					)
				);
				return (
					(await assetBalance(alice, assetId)) === left &&
					(await assetBalance(bob, assetId)) === right
				);
			});
		const cooperative = async (
			channelId: Buffer,
			left: bigint,
			right: bigint
		): Promise<void> => {
			const result = alice.node.closeChannel(channelId, alice.destination);
			assert.equal(result.ok, true, result.error);
			await until('interactive cooperative close broadcast', async () => {
				const raw = alice.node.getRawChannel(channelId)?.getFullState()
					.lastCooperativeCloseTxHex;
				if (!raw) return false;
				const id = Buffer.from(
					proof.txid(proof.decodeTx(Buffer.from(raw, 'hex')))
				)
					.reverse()
					.toString('hex');
				return (await bitcoin<string[]>('getrawmempool')).includes(id);
			});
			await mine(6);
			await recovery(channelId, left, right);
		};
		const seeded = await open(alice, bob, assetId);
		await pay(alice, bob, seeded.channelId, assetId, 400n);
		await cooperative(seeded.channelId, 600n, 400n);
		alice.adapter.lightning.close();
		bob.adapter.lightning.close();
		alice.node.destroy();
		bob.node.destroy();
		const options = {
			nativeTaprootFunding: true,
			allowRevokedChildCustody:
				process.env.NATIVE_INTERACTIVE_CHILD_CUSTODY === '1',
			autoReconnect: false,
			interactiveFunding: {
				accept: async (
					request: import('ts-tap').lightning.InteractiveAssetFundingRequest
				) => ({
					assets:
						request.terms.kind === 'dual' ? [{ assetId, amount: 200n }] : [],
					bitcoinContribution: request.terms.kind === 'dual' ? 1_000_000n : 0n,
					feeRate: 1
				})
			}
		};
		alice = await startHost(
			'alice',
			mnemonicA,
			walletA,
			join(directory, 'alice.sqlite'),
			options
		);
		bob = await startHost(
			'bob',
			mnemonicB,
			walletB,
			join(directory, 'bob.sqlite'),
			options
		);
		hosts.splice(0, hosts.length, alice, bob);
		await connect(alice, bob);
		await until(
			'native interactive feature negotiation',
			() =>
				alice.node.supportsNativeInteractiveFunding(bob.node.getNodeId()) &&
				bob.node.supportsNativeInteractiveFunding(alice.node.getNodeId())
		);
		const confirm = async (
			sessionId: Buffer,
			channelId: Buffer,
			capacity: bigint
		): Promise<void> => {
			await until(
				'native funding transaction construction',
				() =>
					!!alice.adapter.lightning.interactive!.coordinator.get(sessionId)
						.transaction
			);
			const tx =
				alice.adapter.lightning.interactive!.coordinator.get(sessionId)
					.transaction!;
			const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
			await until('interactive funding mempool acceptance', async () =>
				(await bitcoin<string[]>('getrawmempool')).includes(id)
			);
			await mine(6);
			await until('interactive funding adoption', () =>
				[alice, bob].every((host) => {
					const state = host.node.getRawChannel(channelId)?.getFullState();
					return (
						state?.state === native.channel.ChannelState.NORMAL &&
						state.fundingSatoshis === capacity
					);
				})
			);
			for (const host of [alice, bob]) {
				assert.equal(
					native.channel.isRevokedChildCustodyChannel(
						host.node.getRawChannel(channelId)!.getFullState().channelType
					),
					options.allowRevokedChildCustody,
					'Interactive funding changed its child custody mode'
				);
				assert(
					native.channel.isFixedAssetHtlcChannel(
						host.node.getRawChannel(channelId)!.getFullState().channelType
					),
					'Interactive funding changed the fixed HTLC output mode'
				);
				const result =
					await host.adapter.lightning.interactive!.confirm(sessionId);
				for (const output of result.outputs)
					await proof.verifyFile(
						output.provenance,
						host.adapter.freighter.verifierContext()
					);
			}
		};
		const dual = async () => {
			await Promise.all(
				[walletA, walletB].map(async (wallet) =>
					unwrap(await wallet.refreshWallet({}))
				)
			);
			const opened = await alice.adapter.lightning.interactive!.open({
				peer: Buffer.from(bob.node.getNodeId(), 'hex'),
				assets: [{ assetId, amount: 400n }],
				bitcoinContribution: 1_000_000n,
				fundingSatoshis: 2_000_000n,
				feeRate: 1
			});
			await confirm(opened.sessionId, opened.channelId, 2_000_000n);
			return opened;
		};
		const opened = await dual();
		const deposited = await alice.adapter.lightning.interactive!.splice({
			channelId: opened.channelId,
			assets: [{ assetId, amount: 100n }],
			bitcoinContribution: 200_000n,
			fundingSatoshis: 2_200_000n,
			feeRate: 1
		});
		await confirm(deposited.sessionId, opened.channelId, 2_200_000n);
		console.log('Dual-funded opening and deposit splice confirmed on Bitcoin.');
		const priorSplice = await alice.adapter.lightning.interactive!.confirm(
				deposited.sessionId
			),
			orphanProof = priorSplice.outputs[0].provenance;
		const spliceId = Buffer.from(
			proof.txid(
				alice.adapter.lightning.interactive!.coordinator.get(
					deposited.sessionId
				).transaction!
			)
		)
			.reverse()
			.toString('hex');
		const oldBlock = (
			await bitcoin<{ blockhash: string }>('getrawtransaction', [
				spliceId,
				true
			])
		).blockhash;
		// Reorg while both services are offline, then prove that the persisted
		// signed attempts and their ancestry survive a complete native restart.
		for (const host of [alice, bob]) {
			host.adapter.lightning.close();
			host.node.destroy();
		}
		await walletA.electrum.disconnect();
		await walletB.electrum.disconnect();
		await bitcoin('invalidateblock', [oldBlock]);
		await mine(6);
		unwrap(await walletA.connectToElectrum());
		unwrap(await walletB.connectToElectrum());
		alice = await startHost(
			'alice',
			mnemonicA,
			walletA,
			join(directory, 'alice.sqlite'),
			options
		);
		bob = await startHost(
			'bob',
			mnemonicB,
			walletB,
			join(directory, 'bob.sqlite'),
			options
		);
		hosts.splice(0, hosts.length, alice, bob);
		await connect(alice, bob);
		await assert.rejects(() =>
			proof.verifyFile(orphanProof, alice.adapter.freighter.verifierContext())
		);

		for (const host of [alice, bob]) {
			const renewed = await host.adapter.lightning.interactive!.confirm(
				deposited.sessionId
			);
			for (const output of renewed.outputs)
				await proof.verifyFile(
					output.provenance,
					host.adapter.freighter.verifierContext()
				);
		}
		console.log(
			'An orphaned splice reconfirmed with refreshed proof histories and retained source protection.'
		);

		await pay(alice, bob, opened.channelId, assetId, 75n);
		const withdrawal =
			await bob.adapter.lightning.interactive!.createWithdrawal(assetId, 125n);
		const withdrawn = await bob.adapter.lightning.interactive!.splice({
			channelId: opened.channelId,
			assets: [],
			withdrawals: [withdrawal],
			bitcoinContribution: -100_000n,
			fundingSatoshis: 2_100_000n,
			feeRate: 1
		});
		await confirm(withdrawn.sessionId, opened.channelId, 2_100_000n);
		assert.equal(await assetBalance(bob, assetId), 325n);
		await cooperative(opened.channelId, 525n, 475n);
		console.log(
			'Dual funding, deposits, spendable withdrawals and cooperative recovery conserved all 1000 units.'
		);
		const second = await dual();
		const preimage = Buffer.alloc(32, 37),
			paymentHash = encoding.sha256(preimage);
		const invoice = await alice.adapter.lightning.payments.createInvoice({
			peer: Buffer.from(bob.node.getNodeId(), 'hex'),
			asset: { assetId },
			amount: 75n,
			hold: true,
			paymentHash
		});
		await bob.adapter.lightning.payments.payInvoice({
			channelId: second.channelId,
			invoice: invoice.bolt11,
			asset: { assetId },
			maxFeeMsat: 0n
		});
		await until('held asset HTLC commitment', () =>
			[alice, bob].every((host) =>
				[
					...host.node
						.getRawChannel(second.channelId)!
						.getFullState()
						.htlcs.values()
				].some(
					(htlc) =>
						htlc.auxiliaryAmount === 75n &&
						htlc.state === native.channel.HtlcState.COMMITTED
				)
			)
		);
		await until('held asset invoice accepted', () =>
			alice.node
				.listHoldInvoices()
				.some(
					(heldInvoice) =>
						heldInvoice.paymentHash === paymentHash.toString('hex') &&
						heldInvoice.state === 'ACCEPTED'
				)
		);

		const finalSplice = await alice.adapter.lightning.interactive!.splice({
			channelId: second.channelId,
			assets: [{ assetId, amount: 50n }],
			bitcoinContribution: 100_000n,
			fundingSatoshis: 2_100_000n,
			feeRate: 1
		});
		await confirm(finalSplice.sessionId, second.channelId, 2_100_000n);
		// Anchor CPFP and an HTLC child can need fees simultaneously. Give
		// the native provider independent confirmed P2WPKH fee coins.
		const extraFeeCoins = Number(process.env.NATIVE_INTERACTIVE_FEE_COINS ?? 3);
		assert(
			Number.isInteger(extraFeeCoins) &&
				extraFeeCoins >= 0 &&
				extraFeeCoins <= 8
		);
		for (let index = 0; index < extraFeeCoins; index++)
			await bitcoin('sendtoaddress', [await walletA.getAddress(), 0.01]);
		await mine();
		unwrap(await walletA.refreshWallet({}));
		const feeCoins = walletA
			.listUtxos()
			.filter(
				(coin) =>
					coin.address.startsWith('bcrt1q') &&
					!walletA.isUtxoFrozen(coin.tx_hash, coin.tx_pos)
			);
		assert(
			feeCoins.length >= Math.max(extraFeeCoins, 1),
			'Independent confirmed sweep fee coins are unavailable'
		);

		if (extraFeeCoins === 0) {
			for (const coin of feeCoins.slice(1))
				unwrap(
					await walletA.freezeUtxo({ txid: coin.tx_hash, vout: coin.tx_pos })
				);
			assert.equal(
				walletA
					.listUtxos()
					.filter(
						(coin) =>
							coin.address.startsWith('bcrt1q') &&
							!walletA.isUtxoFrozen(coin.tx_hash, coin.tx_pos)
					).length,
				1
			);
		}

		const force = alice.node.forceCloseChannel(
			second.channelId,
			alice.destination
		);
		assert.equal(force.ok, true, force.error);
		alice.node.settleHeldHtlc(paymentHash, preimage);
		await until(
			'spliced commitment mempool acceptance',
			async () => (await bitcoin<string[]>('getrawmempool')).length > 0
		);
		await mine();
		await until('spliced commitment classification', () =>
			[alice, bob].every(
				(host) =>
					!!host.node.getChannelMonitorState(second.channelId)
						?.commitmentBroadcast
			)
		);
		await mine(); // Native Taproot HTLC resolution waits for the CSV-1 boundary.

		let minedFeeParents = 0;
		await until('HTLC success child mempool acceptance', async () => {
			const monitor = alice.node.getChannelMonitorState(second.channelId)!;
			const htlc = monitor.trackedOutputs.find(
				(output) => output.paymentHash?.equals(paymentHash)
			);
			if (!htlc) return false;
			if (htlc.resolutionTxid) return true;
			const pool = await bitcoin<string[]>('getrawmempool');
			for (const id of pool) {
				const tx = await bitcoin<{
					vin: Array<{ txid?: string; vout?: number }>;
				}>('getrawtransaction', [id, true]);
				if (
					tx.vin.some(
						(input) =>
							input.txid === htlc.txid && input.vout === htlc.outputIndex
					)
				)
					return true;
			}
			if (minedFeeParents < 4 && pool.length) {
				minedFeeParents++;
				await mine();
			}
			return false;
		});
		await mine();

		await mine(160);
		await until('terminal asset HTLC claim fee funding', async () => {
			const child = alice.node
				.getChannelMonitorState(second.channelId)
				?.trackedOutputs.find(
					(output) => output.isSecondLevelHtlc && output.auxiliaryData
				);
			if (!child) return false;
			if (child.resolutionTxid) return true;
			for (const id of await bitcoin<string[]>('getrawmempool')) {
				const transaction = await bitcoin<{
					vin: Array<{ txid?: string; vout?: number }>;
				}>('getrawtransaction', [id, true]);
				if (
					transaction.vin.some(
						(input) =>
							input.txid === child.txid && input.vout === child.outputIndex
					)
				)
					return true;
			}
			return false;
		});
		await mine(6);
		await recovery(second.channelId, 600n, 400n);
		await until('irrevocable HTLC fee reservation retirement', () =>
			[alice, bob].every(
				(host) =>
					host.fundingProvider.getFixedOutputFeeActionIds(second.channelId)
						.length === 0
			)
		);
		assert.equal(
			(await assetBalance(alice, assetId)) + (await assetBalance(bob, assetId)),
			1000n
		);
		completed = true;
		console.log(
			'Spliced force close and HTLC success recovered all 1000 assets with valid Bitcoin and asset proofs.'
		);
	} finally {
		for (const host of hosts) {
			host.adapter.lightning.close();
			host.node.destroy();
			await host.wallet.stop();
		}
		if (completed && process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};
if (require.main === module)
	main()
		.then(() => process.exit(0))
		.catch((error) => {
			console.error(error);
			process.exit(1);
		});
