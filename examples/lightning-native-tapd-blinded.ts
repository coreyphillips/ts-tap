/** Blinded payments through native exchanges and an unmodified LND peer. */
import assert from 'assert/strict';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { asset } from 'ts-tap';
import { Transaction } from 'bitcoinjs-lib';
import { bitcoin, makeWallet, mine } from './helpers';
import {
	assetBalance,
	connect,
	hosts,
	open,
	startHost,
	until
} from './lightning-native';
import { integratedRpc } from './lightning-native-tapd';

const execute = promisify(execFile);
const lncli = async <T>(...args: string[]): Promise<T> => {
	const { stdout } = await execute(
		'docker',
		[
			'compose',
			'-f',
			'docker/native-interop/compose.yml',
			'exec',
			'-T',
			'integrated',
			'lncli',
			'--lnddir=/data/lnd',
			'--network=regtest',
			'--no-macaroons',
			...args
		],
		{ maxBuffer: 4 * 1024 * 1024 }
	);
	return JSON.parse(stdout) as T;
};
const main = async (): Promise<void> => {
	const remote = process.env.LND_PUBKEY ?? '';
	assert.match(remote, /^(02|03)[0-9a-f]{64}$/);
	const directory = mkdtempSync(join(tmpdir(), 'ts-tap-blinded-interop-'));
	try {
		for (const name of ['blinded-payer', 'blinded-exchange']) {
			const mnemonic = generateMnemonic(),
				wallet = await makeWallet(name, mnemonic);
			hosts.push(
				await startHost(
					name,
					mnemonic,
					wallet,
					join(directory, name + '.sqlite')
				)
			);
		}
		const [payer, exchange] = hosts;
		await connect(payer, exchange);
		await exchange.node.connectPeer(
			remote,
			process.env.LND_P2P_HOST ?? '127.0.0.1',
			Number(process.env.LND_P2P_PORT ?? 19735),
			undefined,
			{ timeoutMs: 15000 }
		);
		const bitcoinChannel = exchange.node.openChannel(
			remote,
			2_000_000n,
			250_000_000n,
			1
		);
		await until(
			'Bitcoin funding broadcast',
			async () => {
				const txid = bitcoinChannel.getFullState().fundingTxid;
				return (
					!!txid &&
					(await bitcoin<string[]>('getrawmempool')).includes(
						Buffer.from(txid).reverse().toString('hex')
					)
				);
			},
			45000
		);
		await mine(6);
		await until(
			'Bitcoin exchange channel ready',
			() =>
				bitcoinChannel.getFullState().state ===
				native.channel.ChannelState.NORMAL,
			45000
		);
		const bitcoinId = bitcoinChannel.getFullState().channelId!;
		const funding = Buffer.from(bitcoinChannel.getFullState().fundingTxid!)
			.reverse()
			.toString('hex');
		let incomingId = '';
		await until(
			'verified upstream private channel position',
			async () => {
				const result = await integratedRpc<{
					channels?: {
						channel_point: string;
						chan_id: string;
						active: boolean;
					}[];
				}>('channels', {});
				incomingId =
					result.channels?.find(
						(channel) =>
							channel.channel_point.startsWith(funding + ':') && channel.active
					)?.chan_id ?? '';
				return incomingId !== '' && incomingId !== '0';
			},
			30000
		);
		await payer.adapter.minter.queue({
			name: 'Blinded exchange credits',
			type: asset.AssetType.Normal,
			amount: 1000n
		});
		const batch = await payer.adapter.minter.finalize({ feeRate: 1 });
		await mine();
		await payer.adapter.minter.waitForConfirmation(batch.batchId);
		const record = (await payer.adapter.minter.listAssets()).find(
			(value) => value.name === 'Blinded exchange credits'
		)!;
		const assetId = Buffer.from(record.assetId, 'hex'),
			opened = await open(payer, exchange, assetId);
		const invoice = await lncli<{ payment_request: string }>(
			'addinvoice',
			'--amt_msat=75000',
			'--memo=Native blinded asset exchange',
			'--expiry=600',
			'--blind',
			'--min_real_blinded_hops=1',
			'--num_blinded_hops=1',
			'--max_blinded_paths=1',
			'--blinded_path_incoming_channel_list=' + incomingId
		);
		const decoded = native.invoice.decode(invoice.payment_request);
		assert.equal(decoded.blindedPaths?.length, 1);
		assert.equal(
			decoded.blindedPaths![0].path.introductionNodeId.toString('hex'),
			exchange.node.getNodeId()
		);
		assert.equal(decoded.blindedPaths![0].path.blindedHops.length, 2);
		const before = bitcoinChannel.getFullState().localBalanceMsat;
		const sent = await payer.adapter.lightning.payments.payInvoice({
			channelId: opened.channelId,
			asset: { assetId },
			invoice: invoice.payment_request,
			maxFeeMsat: 10000n
		});
		await until(
			'blinded upstream BTC settlement',
			() =>
				payer.node.getPayment(sent.payment.paymentHash)?.status !==
				native.node.PaymentStatus.PENDING,
			45000
		);
		const finalPayment = payer.node.getPayment(sent.payment.paymentHash);
		assert.equal(
			finalPayment?.status,
			native.node.PaymentStatus.COMPLETED,
			finalPayment?.failureReason
		);
		const settled = await lncli<{ settled: boolean; amt_paid_msat: string }>(
			'lookupinvoice',
			sent.payment.paymentHash.toString('hex')
		);
		assert.equal(settled.settled, true);
		assert.equal(settled.amt_paid_msat, '75000');
		await until(
			'blinded exchange durable settlement',
			() =>
				[payer, exchange].every(
					(host) =>
						host.node.getRawChannel(opened.channelId)!.getFullState().htlcs
							.size === 0
				) && bitcoinChannel.getFullState().htlcs.size === 0,
			30000
		);
		assert.equal(
			payer.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			1000n - sent.assetAmount
		);
		assert.equal(
			exchange.node.getAuxiliaryChannelInfo(opened.channelId)!
				.localAssetBalance,
			sent.assetAmount
		);
		assert.equal(
			before - bitcoinChannel.getFullState().localBalanceMsat,
			75000n
		);
		console.log(
			`Blinded BOLT11 interoperability settled 75000 msat at upstream LND using ${sent.assetAmount} native asset units through the exchange.`
		);
		const received = await payer.adapter.lightning.payments.createInvoice({
			peer: Buffer.from(exchange.node.getNodeId(), 'hex'),
			asset: { assetId },
			amount: 25n,
			useBlindedPaths: true,
			expirySeconds: 600
		});
		const reverseInvoice = native.invoice.decode(received.bolt11);
		assert.equal(reverseInvoice.routingHints?.length ?? 0, 0);
		assert.equal(reverseInvoice.paymentSecret, undefined);
		assert.equal(
			reverseInvoice.blindedPaths![0].path.introductionNodeId.toString('hex'),
			exchange.node.getNodeId()
		);
		const reverse = await integratedRpc<{
			status: string;
			failure_reason?: string;
		}>('send-payment', {
			payment_request: received.bolt11,
			timeout_seconds: 60,
			fee_limit_msat: '0',
			no_inflight_updates: true
		});
		assert.equal(reverse.status, 'SUCCEEDED', reverse.failure_reason);
		await until(
			'upstream payer settled native blinded asset invoice',
			() =>
				payer.node.getPayment(received.paymentHash)?.status ===
					native.node.PaymentStatus.COMPLETED &&
				[payer, exchange].every(
					(host) =>
						host.node.getRawChannel(opened.channelId)!.getFullState().htlcs
							.size === 0
				) &&
				bitcoinChannel.getFullState().htlcs.size === 0
		);
		const exchangeAssets = sent.assetAmount - 25n;
		assert.equal(
			payer.node.getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance,
			1000n - exchangeAssets
		);
		assert.equal(
			exchange.node.getAuxiliaryChannelInfo(opened.channelId)!
				.localAssetBalance,
			exchangeAssets
		);
		assert.equal(
			before - bitcoinChannel.getFullState().localBalanceMsat,
			50000n
		);
		console.log(
			'Unmodified LND paid a blinded native asset invoice through a separate native exchange, receiving all 25 asset units.'
		);
		for (const [host, id] of [
			[payer, opened.channelId],
			[exchange, bitcoinId]
		] as const) {
			const result = host.node.closeChannel(id, host.destination);
			assert(result.ok, result.error);
		}
		await until(
			'both cooperative close broadcasts',
			async () => {
				const mempool = await bitcoin<string[]>('getrawmempool');
				return [
					[payer, opened.channelId],
					[exchange, bitcoinId]
				].every(([host, id]) => {
					const hex = (host as typeof payer).node
						.getRawChannel(id as Buffer)
						?.getFullState().lastCooperativeCloseTxHex;
					return !!hex && mempool.includes(Transaction.fromHex(hex).getId());
				});
			},
			30000
		);
		await mine(6);
		await until(
			'verified asset exchange close recovery',
			async () => {
				await Promise.all(
					[payer, exchange].map((host) =>
						host.adapter.lightning.recovery.recover(opened.channelId)
					)
				);
				return (
					(await assetBalance(payer, assetId)) === 1000n - exchangeAssets &&
					(await assetBalance(exchange, assetId)) === exchangeAssets
				);
			},
			45000
		);
		console.log(
			'Blinded interoperability and cooperative proof recovery conserved all 1000 asset units.'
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
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.stack : error);
		process.exitCode = 1;
	});
