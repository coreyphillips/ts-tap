import assert from 'assert/strict';
import { createHash } from 'crypto';
import * as secp from '@noble/secp256k1';
import * as native from 'beignet/lightning';
import { blindAssetInvoiceWithSigner } from '../src/lightning-blinded-invoice';

native.invoice.ensureHmac();
const merchantKey = Buffer.alloc(32, 1);
const exchangeKey = Buffer.alloc(32, 2);
const publicKey = (key: Buffer): Buffer =>
	Buffer.from(secp.getPublicKey(key, true));
const secret = Buffer.alloc(32, 3);
const alias = Buffer.from('123456789abcdef0', 'hex');
const options = (): native.invoice.IInvoiceCreationOptions => ({
	network: native.invoice.Network.REGTEST,
	privateKey: merchantKey,
	paymentHash: Buffer.alloc(32, 4),
	paymentSecret: secret,
	amountMsat: 75000n,
	description: 'Private asset purchase',
	timestamp: 1700000000,
	expiry: 600,
	minFinalCltvExpiry: 18,
	routingHints: [
		[
			{
				pubkey: publicKey(exchangeKey),
				shortChannelId: alias,
				feeBaseMsat: 9,
				feeProportionalMillionths: 1234,
				cltvExpiryDelta: 40
			}
		]
	]
});
const sign = async (message: Buffer): Promise<Buffer> => {
	const [signature, recovery] = secp.signSync(
		createHash('sha256').update(message).digest(),
		merchantKey,
		{ recovered: true, der: false }
	);
	return Buffer.concat([Buffer.from(signature), Buffer.from([recovery])]);
};

describe('Merchant signer for unmodified asset invoices', () => {
	it('hides the original RFQ and secret while preserving invoice identity and terms', async () => {
		const original = native.invoice.encode(options());
		const encoded = await blindAssetInvoiceWithSigner({
			invoice: original,
			maximumCltvExpiry: 2016,
			signMessage: sign
		});
		const decoded = native.invoice.decode(encoded);
		assert.equal(
			decoded.recoveredPubkey!.toString('hex'),
			publicKey(merchantKey).toString('hex')
		);
		assert.equal(
			decoded.paymentHash.toString('hex'),
			options().paymentHash.toString('hex')
		);
		assert.equal(decoded.amountMsat, 75000n);
		assert.equal(decoded.timestamp, 1700000000);
		assert.equal(decoded.expiry, 600);
		assert.equal(decoded.paymentSecret, undefined);
		assert.equal(decoded.routingHints?.length ?? 0, 0);
		assert.equal(decoded.metadata, undefined);
		assert(decoded.featureBits!.isCompulsory(262));
		const entry = decoded.blindedPaths![0];
		assert.equal(entry.payInfo.cltvExpiryDelta, 58);
		assert.equal(entry.payInfo.feeBaseMsat, 9);
		assert.equal(entry.payInfo.feeProportionalMillionths, 1234);
		assert.equal(entry.payInfo.htlcMaximumMsat, 75000n);
		const exchange = native.onion.processBlindedHop(
			entry.path.blindingPoint,
			exchangeKey,
			entry.path.blindedHops[0].encryptedData
		);
		assert(exchange.hopData.shortChannelId!.equals(alias));
		const merchant = native.onion.processBlindedHop(
			exchange.nextBlindingKey,
			merchantKey,
			entry.path.blindedHops[1].encryptedData
		);
		assert(merchant.hopData.pathId!.equals(secret));
		assert.equal(merchant.hopData.paymentConstraints!.maxCltvExpiry, 2016);
		assert(native.invoice.decode(original).paymentSecret!.equals(secret));
	});

	it('refuses unsupported route and metadata shapes before contacting the signer', async () => {
		let calls = 0;
		const signer = async (message: Buffer): Promise<Buffer> => {
			calls++;
			return sign(message);
		};
		for (const override of [
			{ amountMsat: undefined },
			{ paymentSecret: undefined },
			{ routingHints: [] },
			{
				routingHints: [
					[...options().routingHints![0], ...options().routingHints![0]]
				]
			},
			{ metadata: Buffer.from('private metadata') },
			{ minFinalCltvExpiry: 65535 }
		]) {
			const invoice = native.invoice.encode({ ...options(), ...override });
			await assert.rejects(
				blindAssetInvoiceWithSigner({
					invoice,
					maximumCltvExpiry: 2016,
					signMessage: signer
				})
			);
		}
		await assert.rejects(
			blindAssetInvoiceWithSigner({
				invoice: native.invoice.encode(options()),
				maximumCltvExpiry: 500000000,
				signMessage: signer
			})
		);
		assert.equal(calls, 0);
	});
});
