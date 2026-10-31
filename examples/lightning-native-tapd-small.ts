/** Exercise upstream automatic RFQ and carrier shaping for a small payment. */
import assert from 'assert/strict';
import { join } from 'path';
import { generateMnemonic } from 'beignet';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { bitcoin, makeWallet, mine } from './helpers';
import { connect, hosts, startHost, until } from './lightning-native';
import { integratedRpc } from './lightning-native-tapd';

export async function checkSmallUpstreamPayment(
	exchange: Awaited<ReturnType<typeof startHost>>,
	channelId: Buffer,
	groupKey: Buffer,
	directory: string
): Promise<void> {
	const mnemonic = generateMnemonic();
	const recipient = await startHost(
		'rpc-small-recipient',
		mnemonic,
		await makeWallet('rpc-small-recipient', mnemonic),
		join(directory, 'small-recipient.sqlite')
	);
	hosts.push(recipient);
	await connect(exchange, recipient);
	const ordinary = exchange.node.openChannel(
		recipient.node.getNodeId(),
		200_000n,
		0n,
		1
	);
	await until('small-payment Bitcoin funding broadcast', async () => {
		const txid = ordinary.getFullState().fundingTxid;
		return (
			!!txid &&
			(await bitcoin<string[]>('getrawmempool')).includes(
				Buffer.from(txid).reverse().toString('hex')
			)
		);
	});
	await mine(6);
	await until(
		'small-payment Bitcoin channel ready',
		() =>
			ordinary.getFullState().state === native.channel.ChannelState.NORMAL &&
			recipient.node
				.listChannels()
				.some((channel) => channel.state === native.channel.ChannelState.NORMAL)
	);
	const before =
		exchange.node.getAuxiliaryChannelInfo(channelId)!.localAssetBalance;
	const invoice = recipient.node.createInvoice({
		amountMsat: 5_000n,
		description: 'Automatic RFQ and carrier shaping below the carrier value',
		expiry: 600,
		minFinalCltvExpiry: 80
	});
	const result = await integratedRpc<{
		payment_result?: { status: string; value_msat: string };
	}>('pay', {
		group_key: groupKey.toString('base64'),
		peer_pubkey: Buffer.from(exchange.node.getNodeId(), 'hex').toString(
			'base64'
		),
		allow_overpay: true,
		payment_request: {
			payment_request: invoice.bolt11,
			timeout_seconds: 60,
			fee_limit_msat: '0',
			no_inflight_updates: true
		}
	});
	assert.equal(result.payment_result?.status, 'SUCCEEDED');
	assert.equal(result.payment_result.value_msat, '5000');
	await until(
		'small upstream payment settled',
		() =>
			recipient.node.getPayment(invoice.paymentHash)?.status ===
				native.node.PaymentStatus.COMPLETED &&
			exchange.node.getRawChannel(channelId)!.getFullState().htlcs.size === 0
	);
	assert.equal(
		exchange.node.getAuxiliaryChannelInfo(channelId)!.localAssetBalance,
		before + 5n
	);
	exchange.node.closeChannel(
		ordinary.getFullState().channelId!,
		exchange.destination
	);
	await until('small-payment Bitcoin channel close', async () => {
		const raw = ordinary.getFullState().lastCooperativeCloseTxHex;
		return (
			!!raw &&
			(await bitcoin<string[]>('getrawmempool')).includes(
				Transaction.fromHex(raw).getId()
			)
		);
	});
	await mine(6);
	console.log(
		'Unmodified high-level SendPayment settled 5000 millisatoshis with five asset units and automatic carrier shaping.'
	);
}
