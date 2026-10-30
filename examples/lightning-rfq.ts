/** Native RFQ transport smoke test against the local tapd/lnd regtest stack. */
import assert from 'assert/strict';
import { randomBytes } from 'crypto';
import { resolve } from 'path';
import { lightning, rfq } from 'ts-tap';
import { BeignetRfqTransport } from '@ts-tap/beignet';

const main = async (): Promise<void> => {
	const nativeRoot = process.env.BEIGNET_NATIVE_ROOT;
	if (!nativeRoot)
		throw new Error(
			'Set BEIGNET_NATIVE_ROOT to a built Beignet checkout with native raw peer messages'
		);
	const peerHex = process.env.LND_PUBKEY ?? '';
	if (!/^(02|03)[0-9a-f]{64}$/i.test(peerHex))
		throw new Error('LND_PUBKEY must identify the local regtest peer');
	const host = process.env.LND_P2P_HOST ?? '127.0.0.1';
	const port = Number(process.env.LND_P2P_PORT ?? '19735');
	if (!Number.isInteger(port) || port < 1 || port > 65535)
		throw new Error('Invalid LND_P2P_PORT');
	// Load the optional native integration build without changing the workspace pin.
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const native: typeof import('beignet/lightning') = require(resolve(
		nativeRoot,
		'dist/lightning'
	));
	const keys = native.keys.deriveLightningKeysFromSeed(
		randomBytes(64),
		native.keys.LnCoinType.REGTEST
	);
	const node = new native.node.LightningNode({
		nodePrivateKey: keys.nodePrivateKey,
		channelBasepoints: keys.channelBasepoints,
		perCommitmentSeed: keys.perCommitmentSeed,
		fundingPrivkey: keys.fundingPrivkey,
		htlcBasepointSecret: keys.htlcBasepointSecret,
		network: native.invoice.Network.REGTEST,
		chainHashes: [native.channel.REGTEST_CHAIN_HASH],
		enableNetworking: true
	});
	let transport: BeignetRfqTransport | undefined;
	let client: lightning.RfqClient | undefined;
	try {
		transport = new BeignetRfqTransport(node);
		client = new lightning.RfqClient(transport, { timeoutMs: 15000 });
		await node.connectPeer(peerHex, host, port, undefined, {
			timeoutMs: 10000
		});
		const result = await client.requestQuote(Buffer.from(peerHex, 'hex'), {
			version: 1,
			id: rfq.generateQuoteId(randomBytes),
			transferType: rfq.TransferType.ReceivePayment,
			expiry: BigInt(Math.floor(Date.now() / 1000)) + 60n,
			inAsset: { assetId: Buffer.alloc(32, 0x44) },
			outAsset: { assetId: Buffer.alloc(32) },
			maxInAsset: 100n
		});
		assert.equal(
			result.kind,
			'rejected',
			'the default regtest tapd has no price oracle'
		);
		if (result.kind !== 'rejected')
			throw new Error('Unexpected accepted quote');
		assert.equal(result.reject.code, rfq.RejectCode.PriceOracleUnavailable);
		assert.equal(
			result.reject.message.toString('utf8'),
			'price oracle unavailable'
		);
		console.log(
			'Native Beignet RFQ request/reject interoperated with tapd over Lightning peer messages.'
		);
	} finally {
		client?.close();
		transport?.close();
		node.destroy();
	}
};

void main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});
