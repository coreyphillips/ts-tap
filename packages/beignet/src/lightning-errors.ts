import { TapError } from 'ts-tap';

/**
 * What the asset Lightning entry refuses with. The codes of the library's
 * own Lightning modules (`ERR_LIGHTNING_*`, `ERR_FUNDING_*`) and of the
 * on-chain adapter (`ERR_BEIGNET_FUNDING`, `ERR_BEIGNET_FEE` and the rest)
 * pass through unchanged where one of these does not say it better.
 */
export const BeignetLightningErrorCode = {
	/** The same admitted splice is waiting for its current funding observation. */
	SpliceParentObservation: 'ERR_BEIGNET_LN_SPLICE_PARENT_OBSERVATION',
	/** The engine beside the adapter cannot carry asset channels. */
	Unsupported: 'ERR_BEIGNET_LN_UNSUPPORTED',
	/** The node is not bound yet, or the service has not started or was closed. */
	NotReady: 'ERR_BEIGNET_LN_NOT_READY',
	/** An argument is malformed. */
	Invalid: 'ERR_BEIGNET_LN_INVALID',
	/** The peer is not connected. */
	PeerOffline: 'ERR_BEIGNET_LN_PEER_OFFLINE',
	/**
	 * The asset channel is reconnecting: its peer is connected and the
	 * channel awaits its reestablish, and it was still so at the end of the
	 * 5 seconds `quotePayment` and `payInvoice` wait for it. A quote waits
	 * for such a channel that holds units to send only while no other
	 * channel of the asset can send, a payment while a channel of its quote
	 * is one. No quote was asked for, nothing was recorded, reserved or
	 * sent, and the same quote pays once the channel is usable. A peer whose
	 * init has not arrived is not listed, and a payment over its channel is
	 * refused with `ERR_BEIGNET_LN_PEER_OFFLINE` at once.
	 */
	ChannelSettling: 'ERR_BEIGNET_LN_CHANNEL_SETTLING',
	/** The peer's features allow no asset channel with this wallet. */
	PeerUnsupported: 'ERR_BEIGNET_LN_PEER_UNSUPPORTED',
	/** The peer, or this wallet's own policy, turned the channel down. */
	FundingRejected: 'ERR_BEIGNET_LN_FUNDING_REJECTED',
	/** No answer came in time. The open is kept and can be carried on. */
	Timeout: 'ERR_BEIGNET_LN_TIMEOUT',
	Cancelled: 'ERR_BEIGNET_LN_CANCELLED',
	FeeBound: 'ERR_BEIGNET_LN_FEE_BOUND',
	/** No asset channel, and no open, has this ID. */
	UnknownChannel: 'ERR_BEIGNET_LN_UNKNOWN_CHANNEL',
	/**
	 * The peer gave no price. When it refused, `details.peerCode` is the code
	 * of its refusal, a number (2, a minimum fill not met, is what a tapd
	 * peer says to a payment worth more than the largest channel of the
	 * wallet with it holds), and `details.peerMessage` its message, read as
	 * UTF-8 without control characters, line or paragraph separators or
	 * direction characters, trimmed and cut to 200 code points. When it gave
	 * no answer, or one that could not be taken, there is no `peerCode`, and
	 * the cause says why.
	 */
	NoQuote: 'ERR_BEIGNET_LN_NO_QUOTE',
	/** The quote is used up, too old, or was never given. */
	QuoteExpired: 'ERR_BEIGNET_LN_QUOTE_EXPIRED',
	/**
	 * Paying would take more of the asset than the bound the caller gave.
	 * On a primary: live quotes would commit the node past `maxUnitsOut` or
	 * `maxUnitsIn`, or a forward of a part of a quote to be paid pays less
	 * than its units are worth at the mid now and its own carrier, would
	 * cost a carrier that the quote's price no longer pays for, or has no
	 * mid to be priced at (no primary started, or no policy for the asset).
	 * Nothing was reserved.
	 */
	PriceBound: 'ERR_BEIGNET_LN_PRICE_BOUND',
	/** The peer's rate is too coarse for the amount: an invoice at it could be settled with fewer units. */
	RateTooCoarse: 'ERR_BEIGNET_LN_RATE_TOO_COARSE',
	/**
	 * The wallet declined the terms of an asset conversion (beignet#2151),
	 * or will not quote a conversion of the channel as it stands. The
	 * message says which check failed. A declined attempt wrote nothing,
	 * and its quote stays usable while it lasts.
	 */
	ConversionRefused: 'ERR_BEIGNET_LN_CONVERSION_REFUSED',
	/**
	 * The node does not send the payment as an asset payment: an invoice
	 * of this node's own, a payment given up while a part of it is still
	 * out, one that would mix asset HTLCs with HTLCs that carry no units, a
	 * blinded path that starts at this node, a pay-all, or one the node
	 * retries on its own. Nothing was recorded or sent. A payment in parts
	 * is not among them: the wallet sends each part itself.
	 */
	PaymentUnsupported: 'ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED',
	/**
	 * The channel did not take the HTLC at its add: the peer accepts no
	 * more HTLCs, or no more value in flight, or the HTLC would leave a
	 * side below its reserve. Nothing of it was sent, though the engine may
	 * have recorded the payment as failed in the same step, and the quote
	 * stays usable while it lasts. `details` has `channelId`, hex, and
	 * `reason`, the engine's own words. For a later part of a payment in
	 * parts the call resolves instead, with the parts already out.
	 */
	HtlcNotAdmitted: 'ERR_BEIGNET_LN_HTLC_NOT_ADMITTED',
	/**
	 * The channel holds more ends of earlier asset HTLCs than the node
	 * keeps while this wallet has not taken them, and the node sends no
	 * further asset payment over it until it has. Nothing was recorded or
	 * sent. `details` has `undeliveredOutcomes`, the count, when the node
	 * gives it.
	 */
	OutcomesUndelivered: 'ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED',
	/**
	 * The node already has as many asset HTLCs of its own open on the
	 * channel as it offers at once, and sends no further asset payment over
	 * it until one of them has ended. Nothing was recorded or sent, and the
	 * quote stays usable while it lasts. `details` has `maxHtlcs`, the most
	 * the node offers at once, and `pendingHtlcs`, how many it had open,
	 * when the node's refusal states them.
	 */
	HtlcLimit: 'ERR_BEIGNET_LN_HTLC_LIMIT',
	/**
	 * The engine refused the fee policy it was given for the fixed outputs
	 * of asset channels, so it opens and accepts no asset channel. Said by
	 * an open before anything is written, reserved or funded. The engine's
	 * refusal is the `cause`: it is for the operator to give a policy the
	 * wallet takes. `fixedOutputFeeStatus()` of the host object reads the
	 * same.
	 */
	FeePolicyRefused: 'ERR_BEIGNET_LN_FEE_POLICY_REFUSED',
	/**
	 * This node opens no asset channel with the peer for a reason of its
	 * own, while the peer's asset features are in order: its engine and the
	 * peer agree no HTLC mode, or its own advertisement is off. Never the
	 * peer's refusal. The engine's reason is in the message and in
	 * `details.reason`.
	 */
	ModeUnavailable: 'ERR_BEIGNET_LN_MODE_UNAVAILABLE',
	/**
	 * The engine took a payment and does not confirm that it left with its
	 * asset records. The payment is on record and with the engine, and is
	 * not known to be an asset payment.
	 */
	RecordsUnconfirmed: 'ERR_BEIGNET_LN_RECORDS_UNCONFIRMED',
	/**
	 * The funding transaction of an open has an input that is no native
	 * witness spend, or the wallet gave no PSBT that says what each input
	 * spends. Such a transaction cannot be shown to the node without a
	 * witness, so the open is refused and what it had set aside is released.
	 *
	 * Also what the wallet says when its native witness coins (P2WPKH,
	 * P2TR) do not hold the sats a channel's funding or a reclaim needs:
	 * coins of other address types are never used for either. `details`
	 * then has `eligibleSatoshis` (on coins that can be used),
	 * `neededSatoshis` (the outputs and about the fee) and `otherSatoshis`
	 * (on coins that cannot), each a bigint.
	 */
	FundingInputs: 'ERR_BEIGNET_LN_FUNDING_INPUTS',
	/**
	 * The channel requires one to three distinct fungible asset IDs. Multiple
	 * issuances must share an authenticated group, and a group named in the
	 * request must match every issuance. The wallet checks this before it
	 * derives keys, reserves inputs or funds the channel.
	 */
	ChannelAssets: 'ERR_BEIGNET_LN_CHANNEL_ASSETS',
	/**
	 * The group of an asset a peer funds a channel with cannot be shown to
	 * be real: the asset is a later issuance into a group this wallet has
	 * never held, and the first issuance of the group was not given, because
	 * the service was started without `groupProofResolver` or because that
	 * could not fetch it. The peer's channel is not accepted.
	 */
	GroupProof: 'ERR_BEIGNET_LN_GROUP_PROOF',
	/**
	 * A commitment cannot be made ready for an upstream node to take up:
	 * the channel as the engine holds it does not have it. The transaction
	 * does not spend the channel's funding output, the channel's kept
	 * commitments hold none or more than one that this transaction anchors,
	 * or the channel records no asset root of its funding output.
	 */
	UpstreamImportState: 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_STATE',
	/**
	 * The histories given for an upstream commitment import are not the
	 * complete histories of the channel's funding assets, one for each
	 * asset ID and ending in the funding output, or the commitment leaves
	 * out an asset the channel was funded with.
	 */
	UpstreamImportHistory: 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_HISTORY',
	/**
	 * The confirmed transaction is not the commitment the channel's records
	 * rebuild: an output or a script tree differs, an output is unknown, or
	 * the signature that spends the funding output is not valid. Nothing is
	 * handed to the upstream node.
	 */
	UpstreamImportCommitment: 'ERR_BEIGNET_LN_UPSTREAM_IMPORT_COMMITMENT',
	/**
	 * The wallet's spending limits refused the payment, before anything was
	 * recorded or sent. `details.reason` is the engine's own:
	 * `SPENDING_LIMIT_EXCEEDED`.
	 */
	SpendingLimit: 'ERR_BEIGNET_LN_SPENDING_LIMIT',
	/**
	 * The node is shutting down or draining and takes no new payments.
	 * Nothing was recorded or sent, and the same quote pays once the node
	 * is back. `details.reason` is the engine's own: `SERVICE_DRAINING`.
	 */
	ServiceDraining: 'ERR_BEIGNET_LN_SERVICE_DRAINING',
	/** No channel can send that much of the asset. */
	InsufficientOutbound: 'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND',
	/** No channel can receive that much of the asset. */
	InsufficientInbound: 'ERR_BEIGNET_LN_INSUFFICIENT_INBOUND',
	/**
	 * This wallet's side of the channel has too little Bitcoin left to
	 * carry a payment, though it has the units. Every asset payment moves a
	 * small amount of Bitcoin (`details.carrierSatoshis`) from the payer's
	 * side of the channel to the payee's for good. `details.spendableSatoshis`
	 * is what this side can send above its reserve and its share of the
	 * commitment fee, as the engine counts it, and `details.missingSatoshis`
	 * how much more a payment needs. Nothing was reserved or sent and the
	 * quote stays usable: a payment received over the channel brings the
	 * Bitcoin for the next one.
	 */
	CarrierUnfunded: 'ERR_BEIGNET_LN_CARRIER_UNFUNDED',
	/**
	 * The peer's side of the channel has too little Bitcoin left to carry a
	 * payment to this wallet. It is the peer's Bitcoin side that is short,
	 * not the units. The details are those of `CarrierUnfunded`, of the
	 * peer's side. No invoice was made and the quote stays usable: a payment
	 * to the peer over the channel brings it the Bitcoin.
	 */
	PeerCarrierUnfunded: 'ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED',
	/** The invoice cannot be read, or cannot be paid with an asset. */
	BadInvoice: 'ERR_BEIGNET_LN_BAD_INVOICE',
	/** The invoice, or the quote it names, is past its time. */
	InvoiceExpired: 'ERR_BEIGNET_LN_INVOICE_EXPIRED',
	/** The invoice names no amount and none was given. */
	AmountRequired: 'ERR_BEIGNET_LN_AMOUNT_REQUIRED',
	/** This wallet has paid the invoice, or is paying it. */
	AlreadyPaid: 'ERR_BEIGNET_LN_ALREADY_PAID',
	/** The asset state of a channel does not hold together. */
	Channel: 'ERR_BEIGNET_LN_CHANNEL',
	/** A step of a channel open cannot be taken. */
	Funding: 'ERR_BEIGNET_LN_FUNDING',
	/** An asset payment or invoice cannot be made as asked. */
	Payment: 'ERR_BEIGNET_LN_PAYMENT',
	/** The assets of a closed channel cannot be brought back yet. */
	Recovery: 'ERR_BEIGNET_LN_RECOVERY',
	/**
	 * The wallet refuses a step of a cooperative close, and signs nothing
	 * for it. `details.reason` says why: `peer-shutdown` (the peer's
	 * shutdown names this wallet's own close script or keys, or a script
	 * its records give no key for), `own-shutdown` (the shutdown on record
	 * for this wallet is not the destination the channel was opened with;
	 * for a channel of the private splice profile, the close would pay a
	 * taproot address this wallet has no key for),
	 * `payout` (the close would not pay each side its balance of the
	 * channel, less the fee for one of them), `anchor-unfunded` (a side
	 * that holds units has, after the fee, less than the 330 satoshis its
	 * asset output must hold; for a channel of the private splice profile,
	 * its opener cannot pay for a close at the lowest feerate),
	 * `pending-htlcs` (asset HTLCs have not ended)
	 * and `state` (the close cannot be built from what the channel stores).
	 * `details.permanent` is false only for `pending-htlcs`, and for a
	 * `state` of a channel of the private splice profile that can end: a
	 * funding held by a reorganisation, or a ledger that does not read. The
	 * others read the same however often the engine asks, `anchor-unfunded`
	 * for as long as the fee and the balances stay. `details.channelId`
	 * names the channel. A close that is refused for good ends by force.
	 */
	Close: 'ERR_BEIGNET_LN_CLOSE',
	/**
	 * A channel was closed cooperatively by a transaction this wallet holds
	 * no asset record for, and the record could not be made again from what
	 * the channel stores: the units this wallet had in the channel cannot be
	 * proven from here. `details.txid` names the transaction and
	 * `details.channelId` the channel.
	 */
	CloseUnknown: 'ERR_BEIGNET_LN_CLOSE_UNKNOWN'
} as const;
export type BeignetLightningErrorCode =
	(typeof BeignetLightningErrorCode)[keyof typeof BeignetLightningErrorCode];

declare module 'ts-tap' {
	interface TapErrorCodes {
		beignetLightning: BeignetLightningErrorCode;
	}
}

export const refuse = (
	code: BeignetLightningErrorCode,
	message: string,
	cause?: unknown
): never => {
	throw new TapError(
		code,
		message,
		cause === undefined ? undefined : { cause }
	);
};
