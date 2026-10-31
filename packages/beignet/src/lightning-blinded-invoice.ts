import * as native from 'beignet/lightning';

export interface BlindAssetInvoiceOptions {
	/** Private merchant invoice returned by tapd AddInvoice, never sent to the payer. */
	invoice: string;
	/** Absolute block height bound for the encrypted forwarding instructions. */
	maximumCltvExpiry: number;
	/** Authorized merchant signer. Hash the message once, then return r || s || recovery ID. */
	signMessage: (message: Buffer) => Promise<Buffer>;
	randomBytes?: (length: number) => Uint8Array;
}

/**
 * Hide the single-exchange RFQ hints of an existing merchant invoice.
 * This preserves its payment hash, address, amount, expiry and original database
 * record. The merchant must retain the returned invoice for redisplay after a
 * restart. It needs an authorized identity signer, not a patched peer daemon.
 */
export async function blindAssetInvoiceWithSigner(
	options: BlindAssetInvoiceOptions
): Promise<string> {
	const invoice = native.invoice.decode(options.invoice);
	const identity = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
	const routes = invoice.routingHints;
	const finalDelta = invoice.minFinalCltvExpiry ?? 18;
	if (
		!identity ||
		!invoice.paymentSecret ||
		!invoice.amountMsat ||
		invoice.amountMsat <= 0n ||
		invoice.metadata ||
		invoice.blindedPaths?.length ||
		!routes?.length ||
		routes.length > 64 ||
		routes.some((route) => route.length !== 1) ||
		!Number.isSafeInteger(finalDelta) ||
		finalDelta < 1 ||
		!Number.isSafeInteger(options.maximumCltvExpiry) ||
		options.maximumCltvExpiry < 1 ||
		options.maximumCltvExpiry >= 500_000_000
	) {
		throw new Error(
			'Blinding requires an amount, payment secret and single-exchange invoice routes'
		);
	}
	const featureBits = native.features.FeatureFlags.fromBuffer(
		(invoice.featureBits ?? native.features.FeatureFlags.empty()).toBuffer()
	);
	featureBits.clearBit(263);
	featureBits.setBit(262);
	const random = options.randomBytes ?? native.crypto.randomBytes;
	const blindedPaths = routes.map(([hop]): native.onion.IBlindedPaymentPath => {
		const delta = hop.cltvExpiryDelta + finalDelta;
		if (delta > 65535 || hop.shortChannelId.equals(Buffer.alloc(8))) {
			throw new Error('Invoice route has an invalid CLTV delta or RFQ alias');
		}
		return {
			path: native.onion.constructBlindedPath(
				Buffer.from(random(32)),
				[hop.pubkey, identity],
				[
					{
						shortChannelId: hop.shortChannelId,
						paymentRelay: {
							feeBaseMsat: hop.feeBaseMsat,
							feeProportionalMillionths: hop.feeProportionalMillionths,
							cltvExpiryDelta: hop.cltvExpiryDelta
						},
						paymentConstraints: {
							maxCltvExpiry: options.maximumCltvExpiry,
							htlcMinimumMsat: 1n
						}
					},
					{
						pathId: invoice.paymentSecret,
						paymentConstraints: {
							maxCltvExpiry: options.maximumCltvExpiry,
							htlcMinimumMsat: 1n
						}
					}
				]
			),
			payInfo: {
				feeBaseMsat: hop.feeBaseMsat,
				feeProportionalMillionths: hop.feeProportionalMillionths,
				cltvExpiryDelta: delta,
				htlcMinimumMsat: 1n,
				htlcMaximumMsat: invoice.amountMsat!
			}
		};
	});
	return native.invoice.encodeWithSigner(
		{
			network: invoice.network,
			amountMsat: invoice.amountMsat,
			paymentHash: invoice.paymentHash,
			description: invoice.description,
			descriptionHash: invoice.descriptionHash,
			timestamp: invoice.timestamp,
			expiry: invoice.expiry,
			minFinalCltvExpiry: finalDelta,
			featureBits,
			blindedPaths
		},
		identity,
		options.signMessage
	);
}
