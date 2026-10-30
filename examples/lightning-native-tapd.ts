/** Native Beignet channel and invoice interoperability with the pinned tapd peer. */
import assert from 'assert/strict';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { asset, lightning } from 'ts-tap';
import { Transaction } from 'bitcoinjs-lib';
import { bitcoin, makeWallet, mine, tapd } from './helpers';
import { assetBalance, hosts, startHost, until } from './lightning-native';

const main = async (): Promise<void> => {
	const remote = Buffer.from(process.env.LND_PUBKEY ?? '', 'hex');
	assert.equal(
		remote.length,
		33,
		'LND_PUBKEY must identify the local regtest peer'
	);
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-native-interop-'));
	const mnemonic = generateMnemonic();
	const wallet = await makeWallet('native-interop', mnemonic);
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	try {
		host = await startHost(
			'native',
			mnemonic,
			wallet,
			join(directory, 'node.sqlite')
		);
		hosts.push(host);
		await host.node.connectPeer(
			remote.toString('hex'),
			process.env.LND_P2P_HOST ?? '127.0.0.1',
			Number(process.env.LND_P2P_PORT),
			undefined,
			{ timeoutMs: 15000 }
		);
		try {
			lightning.negotiateAssetFeatures(
				host.node.getPeerCustomRecords(remote.toString('hex'))
			);
		} catch {
			throw new Error(
				'Peer does not advertise negotiated asset channel support. This test requires an integrated Taproot Assets and LND peer with auxiliary channel hooks. Standalone tapd connected to vanilla LND supports the RFQ transport test only.'
			);
		}
		console.log(
			'Negotiated native asset features with the pinned tapd/LND peer.'
		);
		await host.adapter.minter.queue({
			name: 'Native interoperability credits',
			type: asset.AssetType.Normal,
			amount: 2000n
		});
		const batch = await host.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		await host.adapter.minter.waitForConfirmation(batch.batchId);
		const minted = (await host.adapter.minter.listAssets()).find(
			(record) => record.name === 'Native interoperability credits'
		)!;
		const assetId = Buffer.from(minted.assetId, 'hex');
		const opened = await host.adapter.lightning.openChannel({
			peer: remote,
			assets: [{ assetId, amount: 1000n }],
			fundingSatoshis: 2_000_000n,
			pushMsat: 500_000_000n,
			feeRate: 1,
			timeoutMs: 30000
		});
		const funding = Buffer.from(
			host.node.getRawChannel(opened.channelId)!.getFullState().fundingTxid!
		)
			.reverse()
			.toString('hex');
		await until(
			'tapd funding broadcast',
			async () => (await bitcoin<string[]>('getrawmempool')).includes(funding),
			30000
		);
		await mine(6);
		await until(
			'tapd channel ready',
			() =>
				host!.node.getAuxiliaryChannelInfo(opened.channelId)?.state ===
				native.channel.ChannelState.NORMAL,
			30000
		);
		await host.adapter.lightning.confirmChannel(opened.pendingChannelId);
		console.log('Native asset channel funding interoperated with tapd.');
		const invoice = await tapd<{ invoice_result: { payment_request: string } }>(
			'/v1/taproot-assets/channels/invoice',
			{
				asset_id: assetId.toString('base64'),
				asset_amount: '75',
				peer_pubkey: Buffer.from(host.node.getNodeId(), 'hex').toString(
					'base64'
				),
				invoice_request: {
					memo: 'Native asset interoperability',
					expiry: '600',
					private: true
				}
			}
		);
		const payment = await host.adapter.lightning.payments.payInvoice({
			channelId: opened.channelId,
			asset: { assetId },
			invoice: invoice.invoice_result.payment_request,
			maxFeeMsat: 0n
		});
		await until(
			'tapd invoice settlement',
			() =>
				host!.node.getPayment(payment.payment.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED,
			30000
		);
		assert.equal(
			host.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			925n
		);
		console.log('Native asset payment settled the tapd invoice.');
		host.node.closeChannel(opened.channelId, host.destination);
		await until(
			'tapd cooperative close broadcast',
			async () => {
				const hex = host!.node.getRawChannel(opened.channelId)?.getFullState()
					.lastCooperativeCloseTxHex;
				return (
					!!hex &&
					(await bitcoin<string[]>('getrawmempool')).includes(
						Transaction.fromHex(hex).getId()
					)
				);
			},
			30000
		);
		await mine(6);
		await until('native wallet close recovery', async () => {
			await host!.adapter.lightning.recovery.recover(opened.channelId);
			return (await assetBalance(host!, assetId)) === 1925n;
		});
		console.log(
			'Native-to-tapd funding, payment and cooperative close passed.'
		);
	} finally {
		host?.adapter.lightning.close();
		host?.node.destroy();
		await wallet.stop();
		if (process.env.KEEP_NATIVE_REGTEST_STATE !== '1')
			rmSync(directory, { recursive: true, force: true });
	}
};
void main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.stack : error);
	process.exitCode = 1;
});
