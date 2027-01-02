import {
	asset as taprootAsset,
	lightning,
	mssmt,
	proof,
	TapError,
	tapgarden,
	type address,
	type asset,
	type keychain,
	type rfq,
	type tapchannelmsg,
	type tapfreighter,
	type tapsend,
	vm
} from 'doberge';
import { isProven, type BlockProver } from './block-prover';
import { BeignetErrorCode } from './keys';
import {
	abandonAssetOpen,
	fundAssetChannel,
	native,
	refusedUnsent,
	scripts,
	type ConversionChannelInfo,
	type IAssetChannel,
	type IAssetNode,
	type IAssetRoute,
	type IAuxiliaryChannelConfig,
	type IAuxiliaryChannelInfo,
	type IAuxiliaryFundingDescriptor,
	type IChannelConfig,
	type IChannelState,
	type IPaymentInfo,
	type IProfileChannelInfo
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import {
	fundingPrevoutScripts,
	unsignedFunding
} from './lightning-funding-form';
import { BeignetFundingTransport } from './lightning-transport';
import {
	PeerAssetDiscovery,
	type AssetHoldAnswer,
	type AssetHoldAsk,
	type PeerAssetOffer,
	type PeerAssetOfferOptions
} from './lightning-discovery';
import {
	decodeAssetFunding,
	encodeAssetFunding,
	p2trKey
} from './lightning-channel';
import {
	PARTS_QUOTE_MARGIN_SECONDS,
	payableView,
	type AssetForwardEnd,
	type AssetForwardingTerms,
	type AssetInvoiceStatus,
	type PrimaryPricePolicy,
	type AssetHtlcOutcome,
	type UnmatchedOutcome,
	type AssetPaymentCircuit,
	type AssetPayments,
	type PaymentChannelInfo,
	type PaymentProfileInfo
} from './lightning-payments';
import {
	profileChannelView,
	profileDecimalDisplay,
	type AssetProfileChannelView
} from './lightning-profile-view';
import {
	SENT_PREFIX,
	SentPayments,
	type SentPart,
	type SentRow
} from './lightning-sent';
import {
	AssetRecoveryService,
	type AssetRecoveryOptions,
	type AssetRecoveryReport
} from './lightning-recovery-service';
import { confirmAssetFunding } from './lightning-funding-proof';
import {
	CONVERSION_START_TEXTS,
	canConvert,
	conversionStatus,
	quoteConversion,
	startConversion,
	type AssetConversionCheck,
	type AssetConversionDirection,
	type AssetConversionQuoteView,
	type AssetConversionStart,
	type AssetConversionStatusView,
	type ConversionStartContext
} from './lightning-conversion-start';
import { recordedHold } from './lightning-asset-era';
import { closedConversionCue } from './lightning-conversion-closed';
import {
	conversionHold,
	type AssetConversionHold
} from './lightning-conversion-outcome';
import { withReason } from './lightning-conversion-reasons';
import {
	ConversionWatch,
	type AssetConversionChange
} from './lightning-conversion-watch';
import {
	listedChannel,
	type DualConversionHost
} from './lightning-dual-conversion';
import { openerNeverPays } from './lightning-close-layout';
import { importedChannels } from './lightning-close-store';
import { closeRefusal, type DualCloseHost } from './lightning-dual-close';
import {
	fundingBalances,
	liveBalances,
	storedBalances,
	type StoredChannelAsset
} from './lightning-channel-balances';

/** The parts of the wallet's on-chain adapter the Lightning service runs on. */
export interface AssetLightningWallet {
	network: address.TapNetwork;
	keys: keychain.KeyRing & tapgarden.AssetSigner;
	anchor: tapfreighter.TransferWallet & {
		checkReservedSpliceBitcoin?(base64: string): void;
		/**
		 * Every coin of the Bitcoin wallet's last scan, with its height (0
		 * while unconfirmed) and `frozen`, the reservation id that holds it
		 * or `'other'`. Without it a conversion cancel refuses.
		 */
		walletCoins?(): Promise<
			{
				txid: string;
				vout: number;
				script: Buffer;
				value: bigint;
				height: number;
				frozen?: string;
			}[]
		>;
		reserveSpliceBitcoin?(
			reservationId: string,
			inputs: readonly {
				hash: Buffer;
				index: number;
				script: Buffer;
				value: bigint;
			}[]
		): Promise<string>;
		signTransferInputs?(
			psbt: string,
			indices: readonly number[]
		): Promise<Map<number, Buffer[]>>;
		/** The internal key of a taproot address the Bitcoin wallet itself watches. */
		taprootInternalKey(): Promise<Buffer>;
		/**
		 * The coins `fundTransfer` would add now for `outputs` beside asset
		 * anchors that hold `anchorSats`, or its refusal, with nothing
		 * reserved. Without it a primary quotes a conversion with no look at
		 * whether its bitcoin covers it.
		 */
		previewFunding?(
			outputs: proof.TxOut[],
			anchorSats: readonly bigint[],
			feeRate: number,
			limits?: tapfreighter.FundingLimits
		): Promise<
			{
				prevOut: asset.OutPoint;
				script: Buffer;
				value: bigint;
				internalKey?: Buffer;
			}[]
		>;
		/**
		 * A signed transaction, not broadcast, that spends the Bitcoin
		 * reserved under `reservationId` back to the wallet at `feeRate`.
		 * Without it `reclaimFundingInputs` refuses.
		 */
		reclaimFunding?(
			reservationId: string,
			feeRate: number
		): Promise<{ transaction: proof.MsgTx; fee: bigint }>;
		/** The wallet's own taproot outputs of a transaction, which carry no assets. */
		noAssetAllocations?(transaction: proof.MsgTx): tapsend.Allocation[];
	};
	chain: tapfreighter.TransferChain & {
		/**
		 * Has the engine's node say from now on whether a block is real, if it
		 * proves blocks on its network. A host gives its node at each start,
		 * and the store where blocks that were proved are kept.
		 */
		proveBlocksWith?(
			node: Partial<BlockProver>,
			store?: lightning.LightningStore
		): void;
		/**
		 * The block that a transaction is in now, once it is that deep, by one
		 * look. Where blocks are proved a host needs it, and `spender`: nothing
		 * would end for good without them.
		 */
		confirmed?(
			transaction: proof.MsgTx,
			minConfirmations?: number
		): Promise<proof.AnchorBlock | undefined>;
		getTransaction?(txid: string): Promise<proof.MsgTx>;
		/**
		 * The transaction that spends an outpoint, with the height of its
		 * block, 0 while unconfirmed, or undefined while nothing spends it.
		 * Without it a funding is never proven unable to confirm.
		 */
		spender?(
			outPoint: asset.OutPoint
		): Promise<{ transaction: proof.MsgTx; height: number } | undefined>;
		/**
		 * Where a transaction that pays a script stands. `absent` only when
		 * the chain source answered and knows no such transaction, in the
		 * mempool or in a block. Without it no open a peer began is ended by
		 * a look at the chain.
		 */
		transactionStatus?(
			txid: Buffer,
			pkScript: Buffer
		): Promise<'confirmed' | 'unconfirmed' | 'absent'>;
	};
	stores: tapfreighter.FreighterStores;
	freighter: tapfreighter.Freighter;
	/** The lock the adapter's Minter and Freighter run under. */
	lock: tapgarden.FlowLock;
}

/**
 * A reason to look again. Each is sent after the change is stored and
 * outside any storage transaction, and none carries the whole state: read
 * `channels()`, `invoices()` or `payment()` for that.
 */
export type AssetLightningEvent =
	| {
			type: 'channel';
			pendingChannelId?: Buffer;
			channelId?: Buffer;
			/** The funding phase, or what was asked of the channel. */
			phase?: lightning.FundingPhase | 'cancelled' | 'closing';
			error?: string;
	  }
	/**
	 * An HTLC that pays an invoice of this wallet reached its end: one
	 * event for each. `paid` for each HTLC that settled it, a part of a
	 * payment in parts or the whole; `lost` for one the payer took back on
	 * the chain after the node had revealed its preimage.
	 */
	| {
			type: 'invoice';
			paymentHash: Buffer;
			status: 'paid' | 'lost';
			/** The amount invoiced. */
			assetAmount: bigint;
			/**
			 * The units received by then: summed over the HTLCs that had
			 * settled the invoice once this one's end was counted, less those
			 * lost. It rises with each part of a payment in parts, and falls
			 * with a loss.
			 */
			receivedAssetAmount: bigint;
			/** The channel of the HTLC whose end this is. */
			channelId: Buffer;
	  }
	/**
	 * A payment of this wallet's reached its end: one event for each, a
	 * payment in parts included, on the end of the part that ended it.
	 */
	| {
			type: 'payment';
			paymentHash: Buffer;
			/** The try that ended: 1 for the first at this payment hash. */
			attempt: number;
			status: 'complete' | 'failed';
			assetAmount: bigint;
			channelId: Buffer;
			/** The HTLCs the payment went out as: 1 for a payment of one HTLC. */
			parts: number;
			feeMsat?: bigint;
			failure?: string;
	  }
	| { type: 'recovery'; channelId: Buffer; status: 'pending' | 'complete' }
	/**
	 * A leg of a forward this node took on as a primary reached its end:
	 * the forward by its incoming HTLC, the leg, its quote, and its units or,
	 * for a bitcoin leg, what the other leg was reserved at: the quote's
	 * face, or for a part of a quote to be paid, what the part's units are
	 * worth at the quote's rate. `loss` marks an incoming leg the payer took
	 * back on the chain after the node had paid the outgoing one.
	 */
	| ({ type: 'forward' } & AssetForwardEnd)
	/**
	 * A conversion this wallet agreed to moved, at either side of it: one
	 * event for each new state, for a hold that begins or ends, and for the
	 * close of a channel that closed before it was done or while it was held.
	 * One that came while the wallet was not running is sent at the next
	 * start. A state that lasts a second or two may be passed over, and the
	 * one after it is sent. `conversionStatus` has the reason and the rest.
	 */
	| ({ type: 'conversion' } & AssetConversionChange);

export interface AssetLightningStartOptions {
	/** The complete confirmed history of an asset a peer funds a channel with. */
	fetchProvenance: lightning.FundingVerification['fetchProvenance'];
	/**
	 * The first issuance of a group, as an encoded proof file, for a group
	 * key given as 33 bytes of hex: what the wallet's proof courier answers
	 * `receiveGroupProof(groupKey)` with. Asked when a peer funds a channel
	 * with a later issuance into a group this wallet has never held, and
	 * when a kept one no longer verifies after a reorg; what comes back is
	 * verified before the group is believed. Left out, such a channel is
	 * not accepted, and `onError` hears `ERR_BEIGNET_LN_GROUP_PROOF`.
	 */
	groupProofResolver?: (groupKey: string) => Promise<Buffer>;
	/**
	 * How many confirmations bury a transaction deep enough for this wallet
	 * to take it as final. Six when left out. Give the depth the wallet's
	 * own flows use.
	 */
	confirmationDepth?: number;
	/**
	 * Decides whether a peer may open a channel to this wallet. Called after
	 * the peer's assets are verified. Left out, a peer may open a channel
	 * while fewer than four opens from peers are under way.
	 */
	acceptIncoming?: (
		proposal: lightning.IncomingFundingProposal
	) => boolean | Promise<boolean>;
	/** Checked once the Bitcoin parameters of a channel are known. A throw stops the open. */
	validateAcceptedChannel?: (channel: {
		peer: Buffer;
		temporaryChannelId: Buffer;
		initiator: boolean;
		localConfig: IChannelConfig;
		remoteConfig: IChannelConfig;
	}) => void | Promise<void>;
	/**
	 * Answers a peer's quote request; a throw refuses it. Left out, the
	 * wallet prices as one that only pays and is paid: it answers a request
	 * to be paid over a channel the two share, for that channel's asset, at
	 * one unit a satoshi.
	 */
	price?: lightning.RfqServerOptions['price'];
	/**
	 * Takes new forwards with an asset leg, as a primary: given with
	 * `primary`, on a host created with `forwards: true`. Refused otherwise.
	 */
	forwarding?: boolean;
	/**
	 * The price policy of a primary (`primaryNodePrice`): each asset it
	 * converts, at the application's mid with a spread, the bounds of what
	 * its live quotes may commit it to, and how long a quote lives. Given
	 * with `forwarding: true`, in place of `price`.
	 */
	primary?: PrimaryPricePolicy;
	now?: () => bigint;
	onError?: (error: unknown) => void;
	onEvent?: (event: AssetLightningEvent) => void;
}

/** The start options, with what the host adds to them. */
export interface AssetLightningServiceOptions extends AssetLightningStartOptions {
	/**
	 * The host's `assumeNegotiatedChannelConfig`, which answers `true` or
	 * `false` and never throws. Asked with a peer's pubkey each time the
	 * peer's asset features are read.
	 */
	assumeNegotiatedChannelConfig?: (peerPubkey: string) => boolean;
	/**
	 * The host declares the payments version (`dualFunding.assetSplicePayments`):
	 * its discovery answers the terms page.
	 */
	profilePayments?: boolean;
	/**
	 * The host's conversion surface (`dualFunding.assetConversion`), for
	 * the conversion API. Given by the host's start only.
	 */
	conversions?: DualConversionHost;
	/**
	 * The host's cooperative close (`dualFunding.assetClose`): with it
	 * `closeChannel` closes channels of the private splice profile. Given by
	 * the host's start only.
	 */
	closes?: DualCloseHost;
}

export interface OpenAssetChannel {
	peer: Buffer;
	/** Chosen by the host, 32 bytes. The same ID carries the same open on. */
	pendingChannelId: Buffer;
	assets: readonly lightning.AssetBalance[];
	fundingSatoshis: bigint;
	feeRate: number;
	/** The most the funding transaction may pay in miner fee, in sats. */
	maxFee?: bigint;
	pushMsat?: bigint;
	decimalDisplay?: number;
	groupKey?: Buffer;
	timeoutMs?: number;
}

/** One asset channel, one unfinished open, or one closed channel still on record. */
export interface AssetChannelView {
	pendingChannelId: Buffer;
	channelId?: Buffer;
	peer: Buffer;
	initiator: boolean;
	/**
	 * The funding phase. An open past its point of no return (see `signed`)
	 * is never `failed` or `rejected` here: it shows the furthest phase its
	 * records prove. `cancelled` is an open this wallet gave up before that
	 * point.
	 */
	phase: lightning.FundingPhase | 'cancelled';
	/**
	 * Whether the engine node holds the channel now.
	 *
	 * `held`: it does. `absent`: it does not and is not expected to: an open
	 * that has not reached the engine or ended before it did, or a closed
	 * channel the engine has dropped. `missing`: the rows here say the
	 * engine held it (its funding was negotiated, or it was last seen open)
	 * and the engine holds none, with no close on record, as after a
	 * restored backup or a replaced engine database. A missing channel has
	 * no `state`, its balances are the last known, and it is not live.
	 */
	engine: 'held' | 'absent' | 'missing';
	/**
	 * True once the open is past its point of no return, and only then: the
	 * engine holds the peer's signature on the first commitment, so the
	 * funding transaction may be published. From then on `cancelChannel`
	 * refuses and the inputs stay reserved until the chain resolves them.
	 *
	 * It does not say that this wallet signed the funding transaction. The
	 * wallet signs earlier, and that binds nothing: the peer is shown the
	 * transaction without its witnesses, so until it signs a commitment
	 * nobody else can publish it, and the open can still be cancelled and
	 * its inputs released. For an open the peer funds, the point is this
	 * node's own signature on the peer's commitment.
	 */
	signed: boolean;
	/** True once the peer's signature on the first commitment is held. */
	committed: boolean;
	/** True once the funding has confirmed and its proofs are stored. */
	confirmed: boolean;
	/** The funding transaction's ID, once this wallet or the engine has the transaction. */
	fundingTxid?: string;
	/** The engine's channel state word. Set only while `engine` is `held`, or of a closed channel. */
	state?: string;
	fundingSatoshis: bigint;
	/** What the peer has to keep on its side, once the engine has the channel. */
	reserveSatoshis?: bigint;
	/**
	 * Funding amounts by asset ID. On a mixed channel, `local` and `remote`
	 * are present when the per-ID split is known. They exclude units held
	 * in HTLCs. The aggregate balances are always available.
	 */
	assets: {
		assetId: Buffer;
		amount: bigint;
		local?: bigint;
		remote?: bigint;
	}[];
	groupKey?: Buffer;
	decimalDisplay: number;
	/** Asset units on this wallet's side. Of a closed or missing channel, the last known. */
	localAssetBalance: bigint;
	remoteAssetBalance: bigint;
	/** Local units held for payments that are not in the channel yet. */
	reserved: bigint;
	/**
	 * The Bitcoin one asset payment carries, in satoshis. A payment that
	 * settles moves it from the payer's side of the channel to the payee's
	 * for good, so a side can run out of Bitcoin to pay with while it still
	 * holds units. Set, with the four fields below, while the engine holds
	 * the channel open.
	 */
	carrierSatoshis?: bigint;
	/**
	 * The Bitcoin this side can send: its balance less its reserve and,
	 * when it funded the channel, the commitment fee, as the engine counts
	 * it. Absent when the engine does not say.
	 */
	spendableSatoshis?: bigint;
	/**
	 * How many more payments this side's Bitcoin carries, one after
	 * another: `spendableSatoshis` over `carrierSatoshis`. At 0,
	 * `payInvoice` refuses with `ERR_BEIGNET_LN_CARRIER_UNFUNDED` whatever
	 * units the side holds, until a payment comes in.
	 */
	sendablePayments?: number;
	/**
	 * The Bitcoin the peer's side can send, from the commitment this node
	 * holds: its balance less the reserve asked of it. An upper bound for a
	 * peer that funded the channel, which also pays the commitment fee.
	 */
	peerSpendableSatoshis?: bigint;
	/**
	 * How many more payments the peer's Bitcoin carries to this wallet. At
	 * 0, `createInvoice` refuses with
	 * `ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED`, until a payment goes out.
	 */
	receivablePayments?: number;
	/**
	 * How many ends of the channel's asset HTLCs the node holds that this
	 * wallet has not taken yet. Absent when there are none, and when the
	 * node does not say. It is above zero for a moment whenever an HTLC
	 * ends; a number that stays or grows means the ends are not being
	 * taken. Above 1,000 the node sends no further asset payment over the
	 * channel (`ERR_BEIGNET_LN_OUTCOMES_UNDELIVERED`) and fails back what
	 * the peer offers.
	 */
	undeliveredOutcomes?: number;
	/**
	 * Set on a channel opened with the older transition proof format, which
	 * carries no more payments (`ERR_BEIGNET_LN_OLD_CHANNEL`): update both
	 * sides, then close it together. A force close gives back its bitcoin,
	 * and loses its units while both sides hold some. One of the private
	 * splice profile has the newer format after its next splice or
	 * conversion too, and carries payments again.
	 */
	oldFormat?: true;
	/**
	 * Set, beside `oldFormat`, when the funding itself confirmed at or after
	 * the network's activation height in that format: the units of the
	 * channel can be given to nobody, however it closes. Its bitcoin comes
	 * back with the close.
	 */
	refused?: proof.ProofRefusal;
	/**
	 * Set from the moment an open this wallet began selects its inputs until
	 * its funding has confirmed: the wallet's on-chain records still list
	 * those inputs, unspent, with this name as their `reservedBy`. They are
	 * the units of `fundingInputs`, which this entry's local balance and the
	 * change of the funding come out of, so they are counted once.
	 */
	fundingReservation?: string;
	fundingInputs?: { assetId: Buffer; amount: bigint }[];
	/**
	 * `none` while the channel is open, `pending` from its close until every
	 * asset of this wallet's is back in its on-chain records, then `complete`.
	 * A channel of the private splice profile is `complete` once its
	 * cooperative close is imported, or once the engine reads its force close
	 * recovered (`closeRecovered`, from an engine with beignet#2360). With an
	 * earlier engine, a force close of one where this side holds units, free
	 * or in an HTLC, stays `pending`.
	 */
	recovery: 'none' | 'pending' | 'complete';
	/**
	 * While `recovery` is `pending` and the next transaction of it cannot
	 * be in a block before a known height, by its own time lock: that
	 * height. A sweep of this wallet's side of a commitment it published
	 * waits out the channel's delay so. Nothing is wrong meanwhile, and
	 * recovery takes it up again from the block before.
	 */
	recoveryWaitsUntil?: number;
	error?: string;
	/**
	 * Why the open ended, one of `ASSET_OPEN_ENDED_REASONS`. Set on an open
	 * that is over (`phase` is `cancelled`, `rejected` or `failed`) and on
	 * nothing else; `error` has the library's own words.
	 */
	reasonCode?: AssetOpenEndedReason;
	/**
	 * `profile` for a channel of the private splice profile, listed only
	 * with `dualFunding.assetSplicePayments`: its units are from the ledger
	 * this wallet signed (`profileChannel`), free of HTLCs and pending adds,
	 * and it takes at most one part of a payment. Absent on an overlay
	 * channel.
	 */
	kind?: 'profile';
	/**
	 * A channel of the profile converted to an asset (`AssetProfileChannelView`'s
	 * `converted`): its funding, group, decimals and assets are its current
	 * era's, and payments take its units as any channel's, so its payment
	 * balances are its view's, and 0 only while it is `held`.
	 */
	converted?: true;
	/**
	 * A channel of the profile the engine holds, on its current era's funding
	 * (`AssetProfileChannelView`'s `held`) or for a conversion in a block that
	 * it refused to take the channel up on, until it is closed: its payment
	 * balances are 0. Not `engine: 'held'`, which says only that the engine
	 * node holds the channel at all.
	 */
	held?: true;
	/** Why, exactly while `held` is set. */
	hold?: AssetConversionHold;
}

export interface AssetFundingQuote {
	/** An estimate of the funding transaction's miner fee. Nothing is selected. */
	feeSatoshis: bigint;
	vsize: number;
	/** What the engine asks the peer to keep on its side of such a channel. */
	reserveSatoshis: bigint;
}

export interface AssetInvoiceQuoteView {
	quoteId: Buffer;
	peer: Buffer;
	assetAmount: bigint;
	milliSatoshi: bigint;
	/** Asset units per bitcoin, as in the price messages. */
	assetRate: rfq.FixedPoint;
	/** Unix seconds. */
	expiresAt: bigint;
	/** False when the rate is the nominal one a wallet gives that sets no price. */
	priced: boolean;
}

export interface AssetInvoiceView {
	bolt11: string;
	paymentHash: Buffer;
	assetAmount: bigint;
	milliSatoshi: bigint;
	expiresAt: bigint;
	/**
	 * Whether the invoice offers basic_mpp, as read from its string: a
	 * payer may then pay it in parts, which reach this wallet as asset
	 * HTLCs of their own through the quote's peer.
	 */
	inParts: boolean;
}

export interface AssetInvoiceStatusView {
	paymentHash: Buffer;
	/** The issuance it is made out in. Absent where that is a group. */
	assetId?: Buffer;
	groupKey?: Buffer;
	/** The amount invoiced. */
	assetAmount: bigint;
	/**
	 * The units actually received: the sum over the HTLCs that settled the
	 * invoice, 0 while none has. Each HTLC that paid it can come short of
	 * what it declared by less than a unit where the rate rounds a payer
	 * down, and the face itself can come back as a unit less, so this can
	 * be under `assetAmount` by up to one unit for each HTLC that paid it.
	 * It is lower after a loss: an HTLC the payer took back on the chain is
	 * no longer counted.
	 */
	receivedAssetAmount: bigint;
	milliSatoshi: bigint;
	expiresAt: bigint;
	/**
	 * `lost` once HTLCs that paid the invoice were taken back on the chain
	 * and none that stays received is left; it is never `open` again.
	 */
	status: 'open' | 'paid' | 'lost' | 'expired';
	/** As the engine keeps them, while it keeps the invoice. */
	bolt11?: string;
	description?: string;
}

/** What `AssetLightningService.invoice` says of an invoice, whether its record is still kept or not. */
export interface AssetInvoiceEndView extends Pick<
	AssetInvoiceStatusView,
	'paymentHash' | 'receivedAssetAmount' | 'status'
> {
	/**
	 * Set while the end of an HTLC that pays it is still to come, such as that
	 * of one part of a payment when another was lost.
	 */
	held?: true;
	/** Set once the record has gone with its time. */
	dropped?: true;
}

export interface AssetPaymentQuoteView extends AssetInvoiceQuoteView {
	paymentHash: Buffer;
	/** The channel of the payment's first HTLC. */
	channelId: Buffer;
	/** What the routes of its HTLCs charge, summed. */
	feeMsat: bigint;
	/**
	 * The HTLCs the payment goes out as: 1 for one HTLC, more for a payment
	 * in parts over the asset channels of one peer, at most
	 * `MAX_ASSET_PAYMENT_PARTS`. `assetAmount` is then the units of every
	 * part, each the fewest worth what its route carries at the rate, and
	 * `milliSatoshi` what the routes carry together.
	 */
	parts: number;
	/** The channel of each HTLC, in the order they are sent. */
	channelIds: Buffer[];
	/**
	 * The negotiated quote for each HTLC, in send order. On a direct
	 * payment, pass the separate per-attempt `quoteId` to `payInvoice`.
	 * On other payments, one quote uses `quoteId` for every HTLC.
	 * Through a peer that prices no
	 * more than one channel holds, as a tapd peer does, a payment in parts
	 * goes under a quote a channel: `quoteId` is then the first part's,
	 * `assetRate` its rate, `expiresAt` the end of the first quote to end,
	 * and `priced` false when any of their rates is the nominal one.
	 */
	quoteIds: Buffer[];
	/**
	 * The bitcoin the HTLCs carry, summed: one carrier each, which leaves
	 * this side with the payment, beside the fee and outside `maxFeeMsat`.
	 */
	carrierMsat: bigint;
}

export interface AssetPaymentView {
	paymentHash: Buffer;
	assetAmount: bigint;
	/**
	 * `complete` only with the preimage, or with the engine's word that the
	 * HTLC of this try was fulfilled. `failed` only when the engine reported
	 * the failure of this very try, or that the node paid the invoice in
	 * bitcoin instead. Otherwise `pending`, however long.
	 */
	status: 'pending' | 'complete' | 'failed';
	/** Which try at this payment hash the record stands for: 1 for the first. */
	attempt: number;
	/** The channel the try left on: that of its first part, for a payment in parts. */
	channelId: Buffer;
	/** The HTLC the try left as, on `channelId`. */
	htlcId?: bigint;
	/** The HTLCs the try went out as: 1 for a payment of one HTLC. */
	parts: number;
	/**
	 * How many HTLCs its quote was given for. More than `parts` when the
	 * sending of a payment in parts stopped short: a part is never sent
	 * again, and the parts out end as they end, by the payee's timeout when
	 * the payee does not take them.
	 */
	planned: number;
	feeMsat?: bigint;
	failure?: string;
	/** The proof of payment, once the engine gave it. */
	preimage?: Buffer;
	/**
	 * True on a failed try that was recorded and never sent: the node found,
	 * when it was restored, that the HTLC had never entered the channel.
	 * Nothing left the wallet, and the invoice can be paid again.
	 */
	neverSent?: true;
	/**
	 * True on a pending payment the engine has no record of, while the
	 * channel holds no HTLC of it: the engine forgets a payment that ended a
	 * day after its end, so nothing can say any more how this one ended. It
	 * may have been paid. The record stays pending, unless the node pays the
	 * invoice in bitcoin, and this wallet never hands the invoice to the
	 * engine again.
	 */
	engineHasNoRecord?: true;
	/**
	 * The engine took this try and did not confirm that it left with its
	 * asset records. `payInvoice` rejected with
	 * `ERR_BEIGNET_LN_RECORDS_UNCONFIRMED`; the record is kept because the
	 * engine holds a payment under the hash. Its units are not known to
	 * have left, whatever its status.
	 */
	assetRecordsUnconfirmed?: true;
}

/** What became of one funding reservation that had no flow on record. */
export interface AssetReservationReport {
	/** The reservation, as the on-chain records name it: `funding:<id hex>`. */
	reservation: string;
	pendingChannelId: Buffer;
	/**
	 * `released`: the assets are back among the on-chain holdings. With no
	 * funding transaction on record for the open, that is when nothing
	 * spent the anchors. With one on record, only when it is proven unable
	 * to confirm: an anchor spent by another transaction that is buried at
	 * the depth the wallet takes as final. `moved`: the funding transaction
	 * on record spent them and is buried, so they are marked spent and the
	 * units are the channel's. `kept`: left reserved, for the reason given.
	 */
	outcome: 'released' | 'moved' | 'kept';
	/** What the reservation held, summed per asset. */
	assets: { assetId: Buffer; amount: bigint }[];
	channelId?: Buffer;
	fundingTxid?: string;
	/**
	 * For `moved`: the units that went into the funding transaction and not
	 * into the channel.
	 */
	change?: { assetId: Buffer; amount: bigint }[];
	/**
	 * For `moved`: whether the outputs of the funding transaction that are
	 * this wallet's, the change among them, were brought back into the
	 * on-chain records with their proofs. False when the backup carried no
	 * record of the funding transaction to rebuild them from.
	 */
	changeRestored?: boolean;
	reason?: string;
}

/**
 * The most one payment can move of an asset. A payment is sent over the
 * asset channels of one peer, in parts when one channel does not hold it,
 * and is received over one channel, so `maxSend` is that of the best peer
 * and `maxReceive` that of the best single channel. A channel that is
 * reconnecting is in neither: what it would add is in `pendingSend` and
 * `pendingReceive`.
 */
export interface AssetPaymentLimit {
	/** Set for an asset with no group. */
	assetId?: Buffer;
	/** Set for the assets of a group, which one channel carries together. */
	groupKey?: Buffer;
	/**
	 * What the channels of one peer hold together on this side, each with
	 * a slot and a carrier for one more HTLC. A payment of N parts takes up
	 * to N units more than one HTLC of it would, the payer's rounding; one
	 * that one channel cannot carry goes in parts only when its invoice
	 * offers basic_mpp.
	 */
	maxSend: bigint;
	maxReceive: bigint;
	/**
	 * What `maxSend` would gain were the asset's reconnecting channels
	 * usable, each counted with the other channels of its peer: those whose
	 * peer is connected and that await their reestablish, having been open
	 * before it. The engine makes them usable without the wallet doing
	 * anything. 0n when there are none, or when they would not raise
	 * `maxSend`. `quotePayment` waits up to 5 seconds for such a channel
	 * that holds units to send while no other can send, and `payInvoice`
	 * while its quote's channel is one. From the dial until the peer's init
	 * the engine does not list the peer: its channels are in no figure, and
	 * a payment over them is refused `ERR_BEIGNET_LN_PEER_OFFLINE` at once.
	 */
	pendingSend: bigint;
	/**
	 * What `maxReceive` would gain were those channels usable: 0n when
	 * none of them would receive more than the best usable channel.
	 */
	pendingReceive: bigint;
	/** The fullest channel of `sendPeer`. */
	sendChannelId?: Buffer;
	/** The peer whose channels hold `maxSend`. */
	sendPeer?: Buffer;
	receiveChannelId?: Buffer;
}

interface Destination {
	version: 1;
	pendingChannelId: string;
	/** Internal key of the wallet's own taproot address for the Bitcoin payout. */
	btc: string;
	anchor: tapgarden.KeyRecord;
	scripts: { assetId: string; key: tapgarden.KeyRecord }[];
}

/** What is known of a channel when it was last looked at. */
interface LastSeen {
	version: 1;
	pendingChannelId: string;
	peer: string;
	initiator: boolean;
	fundingSatoshis: string;
	reserveSatoshis?: string;
	fundingTxid?: string;
	assets: StoredChannelAsset[];
	groupKey?: string;
	decimalDisplay: number;
	local: string;
	remote: string;
	state: string;
}

interface InvoiceQuoteRow {
	peer: string;
	asset: { assetId?: string; groupKey?: string };
	amount: string;
	expiresAt: string;
	directPeer?: true;
	milliSatoshi?: string;
	rate?: { coefficient: string; scale: number };
}

interface PayQuoteRow {
	/** The negotiated quote, when the same one can back several direct payment attempts. */
	directQuoteId?: string;
	invoice: string;
	asset: { assetId?: string; groupKey?: string };
	channelId: string;
	amountMsat?: string;
	/** The fee limit the quote was asked with, where it was given one. */
	maxFeeMsat?: string;
	paymentHash: string;
	assetAmount: string;
	expiresAt: string;
	/**
	 * For a payment in parts: each part's channel and value, in the order
	 * they are sent, and the quote it goes under where that is not the one
	 * the row is kept under. A part without one goes under that quote.
	 */
	parts?: { channelId: string; valueMsat: string; quoteId?: string }[];
}

const prefix = 'tap/channel/v1/';
const keyRecord = (key: keychain.KeyDescriptor): tapgarden.KeyRecord => ({
	pubKey: key.pubKey.toString('hex'),
	...key.locator
});
const descriptor = (key: tapgarden.KeyRecord): keychain.KeyDescriptor => ({
	pubKey: Buffer.from(key.pubKey, 'hex'),
	locator: { family: key.family, index: key.index }
});
const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (text: string): Buffer => Buffer.from(text, 'hex');
const displayTxid = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const fundingPhases: readonly lightning.FundingPhase[] = [
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast',
	'active'
];
/** Phases of an open that is neither over nor running as a channel. */
const pendingPhases: readonly lightning.FundingPhase[] = [
	'receiving',
	'awaiting-ack',
	'accepted',
	'negotiated',
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast'
];
const {
	AWAITING_REESTABLISH,
	CLOSED,
	FORCE_CLOSED,
	NEGOTIATING_CLOSING,
	NORMAL,
	SHUTTING_DOWN
} = native.channel.ChannelState;
const { V1 } = mssmt.BranchVersion;
/**
 * How long `quotePayment` and `payInvoice` wait, in milliseconds, for a
 * channel that becomes usable on its own.
 */
const SETTLING_MS = 5_000;
/** How often, in milliseconds, that wait reads the engine's channels and peers. */
const SETTLING_POLL_MS = 100;
/**
 * The engine's name for a channel it holds as failed: the peer answered
 * with an error, as one that no longer knows the channel does.
 */
const ERRORED = 'ERRORED';
const closingStates: readonly string[] = [
	SHUTTING_DOWN,
	NEGOTIATING_CLOSING,
	CLOSED,
	FORCE_CLOSED
];
/** What the funding wallet refuses a fee above `maxFee` with, before it signs. */
const FEE_ABOVE_LIMIT = 'ERR_WALLET_FEE_ABOVE_LIMIT';
const fail = (
	message: string,
	code: BeignetLightningErrorCode = BeignetLightningErrorCode.Funding
): never => refuse(code, message);
/** The reason a flow carries when the host itself gave the open up. */
const CANCELLED = 'cancelled';
/**
 * Why an open ended, as `AssetChannelView.reasonCode` names it: a closed
 * set, so that a host can give each one a sentence of its own. The
 * library's own words stay in `error`.
 *
 * - `CANCELLED`: this wallet gave the open up (`cancelChannel`).
 * - `PEER_REFUSED`: the peer turned the channel down when it was proposed.
 * - `POLICY_REFUSED`: this wallet's own policy turned the channel down: a
 *   peer's proposal (`acceptIncoming`), or the terms the two nodes agreed
 *   for it (`validateAcceptedChannel`).
 * - `PEER_ENDED`: the peer ended its side of an open it had agreed to: its
 *   node answered the open with an error, or it proposed a channel from the
 *   same inputs again.
 * - `TERMS_EXPIRED`: the terms of the open ran out before anything bound it.
 * - `INTERRUPTED_BEFORE_SIGNED`: the engine lost an open this wallet began
 *   before the peer signed for it, as a restart or a lost connection makes
 *   it.
 * - `ENGINE_DROPPED`: the engine dropped an open the peer began before the
 *   peer funded it.
 * - `NEVER_FUNDED`: the funding of an open the peer began never reached the
 *   chain.
 * - `FUNDING_INVALID`: a funding message of the peer did not pass this
 *   wallet's checks.
 * - `FUNDING_FAILED`: this wallet could not take its own step of the open:
 *   its funding was refused (a fee above the bound, inputs the node cannot
 *   be shown, a fee policy the engine refused), or failed before the peer
 *   was asked.
 * - `FUNDING_CONFLICT`: a funding this wallet signed was proven unable to
 *   confirm, an input of it spent by another transaction, and given up.
 *
 * Each but `FUNDING_CONFLICT` ends an open before its point of no return,
 * with nothing signed that anybody could publish and what it set aside
 * released.
 */
export const ASSET_OPEN_ENDED_REASONS = Object.freeze([
	'CANCELLED',
	'PEER_REFUSED',
	'POLICY_REFUSED',
	'PEER_ENDED',
	'TERMS_EXPIRED',
	'INTERRUPTED_BEFORE_SIGNED',
	'ENGINE_DROPPED',
	'NEVER_FUNDED',
	'FUNDING_INVALID',
	'FUNDING_FAILED',
	'FUNDING_CONFLICT'
] as const);
/** One of `ASSET_OPEN_ENDED_REASONS`. */
export type AssetOpenEndedReason = (typeof ASSET_OPEN_ENDED_REASONS)[number];
/**
 * Why a peer that takes asset channels cannot open one with this wallet, as
 * `peerRefusal().reasonCode` names it:
 *
 * - `peer-outdated`: it does not make the newer transition proof format. The
 *   other side has to be updated.
 * - `peer-requires-proofs`: it requires STXO and spender proofs in a
 *   channel, as tapd does from 0.8.9 on, which this library does not
 *   support yet.
 */
export type AssetPeerRefusal = 'peer-outdated' | 'peer-requires-proofs';
/** What the peer's node said, as the engine reports it, when it ended a channel by an error. */
const REMOTE_ERROR = 'Remote error';
/** The reason an open this wallet began ends with when the peer ended its side. */
const peerEndedReason = (said: string): string =>
	`the peer ended its side of the channel open: ${said}`;
/** The reasons the library ends an open with in fixed words, and what each means. */
const endedBy: Readonly<Record<string, AssetOpenEndedReason>> = {
	[CANCELLED]: 'CANCELLED',
	'peer rejected asset funding': 'PEER_REFUSED',
	'incoming funding policy rejected the proposal': 'POLICY_REFUSED',
	'funding session expired': 'TERMS_EXPIRED',
	'the peer proposed a channel from the same inputs again': 'PEER_ENDED',
	'the engine dropped the channel open before the peer signed':
		'INTERRUPTED_BEFORE_SIGNED',
	'the engine dropped the channel open before the peer funded it':
		'ENGINE_DROPPED',
	'the engine removed the channel: its funding transaction never confirmed':
		'NEVER_FUNDED',
	'the peer no longer knows the channel, and its funding transaction is in neither the mempool nor the chain':
		'NEVER_FUNDED',
	'the engine no longer holds the channel, and its funding transaction is in neither the mempool nor the chain':
		'NEVER_FUNDED'
};
/** The phases in which the peer's commitment is on record with the flow. */
const committedPhases: readonly lightning.FundingPhase[] = [
	'committed',
	'broadcasting',
	'broadcast',
	'active'
];
const NO_CHANNEL = 'no asset channel has this channel ID';
const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
const codeOf = (error: unknown): unknown => (error as { code?: unknown })?.code;
/** The status of an invoice on record in the words of the service. */
const invoiceWord = (
	status: AssetInvoiceStatus['status']
): AssetInvoiceStatusView['status'] =>
	status === 'settled'
		? 'paid'
		: status === 'lost' || status === 'open'
			? status
			: 'expired';
/** Why the sending of a payment in parts stopped, as its row keeps it. */
const stoppedBy = (error: unknown): string => {
	const code = codeOf(error);
	return typeof code === 'string'
		? `${code}: ${message(error)}`
		: message(error);
};
/**
 * Every code `payInvoice` rejects with. Each means that no HTLC left this
 * wallet: once a payment is handed to the engine, `payInvoice` resolves.
 * Among them are `ERR_BEIGNET_LN_PEER_OFFLINE`, for a channel whose peer is
 * not connected when the payment is asked for, which can be well after the
 * quote was given, `ERR_BEIGNET_LN_CHANNEL_SETTLING`, for a channel still
 * reconnecting at the end of the wait for it,
 * `ERR_BEIGNET_LN_HTLC_LIMIT`, for a channel that
 * carries as many asset HTLCs of this wallet's as the node offers at once,
 * and `ERR_BEIGNET_LN_HTLC_NOT_ADMITTED`, for a channel that did not take
 * the HTLC at its add. For a payment in parts each means that no part
 * left: a later part's refusal resolves with the parts already out.
 */
export const ASSET_PAYMENT_REFUSALS: readonly BeignetLightningErrorCode[] = [
	BeignetLightningErrorCode.Unsupported,
	BeignetLightningErrorCode.NotReady,
	BeignetLightningErrorCode.Invalid,
	BeignetLightningErrorCode.UnknownChannel,
	BeignetLightningErrorCode.NoQuote,
	BeignetLightningErrorCode.QuoteExpired,
	BeignetLightningErrorCode.PriceBound,
	BeignetLightningErrorCode.SpendingLimit,
	BeignetLightningErrorCode.ServiceDraining,
	BeignetLightningErrorCode.InsufficientOutbound,
	BeignetLightningErrorCode.CarrierUnfunded,
	BeignetLightningErrorCode.OldChannel,
	BeignetLightningErrorCode.PeerOffline,
	BeignetLightningErrorCode.ChannelSettling,
	BeignetLightningErrorCode.BadInvoice,
	BeignetLightningErrorCode.InvoiceExpired,
	BeignetLightningErrorCode.AmountRequired,
	BeignetLightningErrorCode.AlreadyPaid,
	BeignetLightningErrorCode.PaymentUnsupported,
	BeignetLightningErrorCode.OutcomesUndelivered,
	BeignetLightningErrorCode.HtlcLimit,
	BeignetLightningErrorCode.HtlcNotAdmitted,
	BeignetLightningErrorCode.Payment
];
const specifierRow = (
	asset: rfq.AssetSpecifier
): { assetId?: string; groupKey?: string } =>
	asset.groupKey
		? { groupKey: hex(asset.groupKey) }
		: { assetId: hex(asset.assetId!) };
const specifierOf = (row: {
	assetId?: string;
	groupKey?: string;
}): rfq.AssetSpecifier =>
	row.groupKey
		? { groupKey: unhex(row.groupKey) }
		: { assetId: unhex(row.assetId!) };

/**
 * The policy of a wallet that takes any channel a peer pays for: a peer may
 * open a channel while fewer than `maxPending` opens from peers are under
 * way. The opener funds the whole channel, so accepting costs nothing, and
 * the proposal reaches this hook only after the peer's assets were verified
 * against their full history.
 */
export const userNodeAcceptIncoming =
	(
		pending: () => readonly lightning.FundingSnapshot[],
		maxPending = 4
	): ((proposal: lightning.IncomingFundingProposal) => boolean) =>
	(proposal) =>
		pending().filter(
			(flow) =>
				!flow.initiator &&
				pendingPhases.includes(flow.phase) &&
				!flow.terms.pendingChannelId.equals(proposal.pendingChannelId)
		).length < maxPending;

/**
 * What the engine is given with a force close of a channel of the private
 * splice profile: it publishes the exit it already signed and never reads
 * the script, so no wallet key is asked for, which could fail. A taproot
 * script in form, at a key nobody can spend with.
 */
const FORCE_CLOSE_SCRIPT = p2trKey(taprootAsset.NUMS_KEY);

/**
 * Asset channels of one wallet on one Lightning node: opens and closes, the
 * proofs of a confirmed funding, invoices and payments, and the recovery of
 * assets after a close. Built by `createAssetLightningHost(...).start()`.
 *
 * Ids, keys and hashes are Buffers, amounts of an asset, sats and
 * millisatoshis are bigint, and a time is unix seconds as a bigint.
 */
export class AssetLightningService {
	/** The engine hooks that need this service. The host calls them while it runs. */
	readonly hooks: Pick<
		IAuxiliaryChannelConfig,
		'resolveIncoming' | 'beforeAccept' | 'beforeFundingCreated' | 'onAccepted'
	>;
	/**
	 * Brings the assets of closed channels back into the wallet: one look at
	 * the chain for each close and sweep on record, completing and importing
	 * the proofs of those that confirmed. Run it on each new block.
	 */
	readonly recovery: {
		resume(channelId?: Buffer): Promise<AssetRecoveryReport[]>;
	};
	private readonly funding: lightning.FundingController;
	private readonly fundingWallet: lightning.FundingWallet;
	private readonly recoveryService: AssetRecoveryService;
	private readonly transport: BeignetFundingTransport;
	private readonly discovery: PeerAssetDiscovery;
	private readonly outgoing = new Map<string, Promise<Buffer>>();
	private readonly confirming = new Map<string, Promise<void>>();
	/** Opens the host gave up, by pending channel ID: they stop at their next step. */
	private readonly cancelled = new Set<string>();
	private readonly watching = new Set<string>();
	/** Releases under way, by pending channel ID: one at a time for an open. */
	private readonly releasing = new Map<string, Promise<unknown>>();
	/** Channels a close was asked for here, until the engine says so itself. */
	private readonly closing = new Set<string>();
	/** The decimal display of each channel of the profile and issuance, once read from its meta. */
	private readonly decimals = new Map<string, number>();
	private readonly noted = new Set<string>();
	private recoveryKnown?: Map<string, AssetChannelView['recovery']>;
	/** Says the changes of conversions, for a host that converts and an app that listens. */
	private readonly conversionWatch?: ConversionWatch;
	private readonly now: () => bigint;
	private readonly depth: number;
	private stopped = false;

	constructor(
		private readonly node: IAssetNode,
		private readonly wallet: AssetLightningWallet,
		private readonly store: lightning.LightningStore,
		private readonly payments: AssetPayments,
		private readonly options: AssetLightningServiceOptions,
		private readonly onClose: () => void = () => undefined
	) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.depth = options.confirmationDepth ?? 6;
		if (!Number.isSafeInteger(this.depth) || this.depth < 1)
			fail(
				'confirmationDepth must be a whole number of confirmations',
				BeignetLightningErrorCode.Invalid
			);
		this.transport = new BeignetFundingTransport(node);
		const accept =
			options.acceptIncoming ??
			userNodeAcceptIncoming(() => this.funding.list());
		this.funding = new lightning.FundingController({
			store,
			transport: this.transport,
			now: this.now,
			verification: this.verification(),
			acceptIncoming: async (
				offered
			): Promise<
				false | { refused: string } | lightning.IncomingFundingAcceptance
			> => {
				// A channel of a grouped asset is a channel of its group, on
				// this side as on the side that funds it. The asset and its
				// group were verified before this is asked.
				const group = offered.outputs[0]?.groupKey?.groupPubKey;
				const proposal = group
					? { ...offered, groupKey: Buffer.from(group) }
					: offered;
				// A peer that proposes again may be asking again for an open
				// it lost: what an earlier proposal of it left behind here is
				// ended, so the two are not listed side by side. Not waited
				// for: the controller is in the middle of this proposal.
				void this.endStale(offered).catch((error) =>
					this.options.onError?.(error)
				);
				if (!(await accept(proposal))) return false;
				let features: lightning.AssetChannelFeatures;
				try {
					features = this.findChannel(proposal.pendingChannelId)
						? this.peerFeatures(proposal.peer)
						: this.requirePeer(proposal.peer);
				} catch (error) {
					// An outdated peer may take this wallet for one it can open
					// with. Told no, it ends its open and releases its units.
					this.options.onError?.(error);
					return { refused: message(error) };
				}
				await this.prepareDestination(
					proposal.pendingChannelId,
					proposal.assets
				);
				return {
					stxo: features.stxo,
					spender: features.spender,
					splitTree: this.wallet.freighter.splitTree,
					...(group ? { groupKey: Buffer.from(group) } : {})
				};
			},
			onError: (error): void => this.options.onError?.(error)
		});
		this.funding.start();
		this.fundingWallet = new lightning.FundingWallet({
			funding: this.funding,
			stateStore: store,
			keyRing: wallet.keys,
			signer: wallet.keys,
			wallet: wallet.anchor,
			chain: wallet.chain,
			stores: wallet.stores,
			verifierContext: wallet.freighter.verifierContext(),
			lock: wallet.lock,
			network: wallet.network,
			// Before anything is signed or offered: a funding with an input
			// that is no witness spend could not be shown to the node without
			// a witness, so it is given back and the open refused.
			checkFunded: (funded): void => {
				fundingPrevoutScripts(funded.psbt, funded.template.tx.txIn);
			}
		});
		const allocations = wallet.anchor.noAssetAllocations?.bind(wallet.anchor);
		const recovery: AssetRecoveryOptions = {
			node,
			chain: wallet.chain,
			freighter: wallet.freighter,
			stores: wallet.stores,
			store,
			verifier: wallet.freighter.verifierContext(),
			getTransaction: wallet.chain.getTransaction?.bind(wallet.chain),
			noAssetAllocations: allocations
				? async (transaction): Promise<tapsend.Allocation[]> =>
						allocations(transaction)
				: undefined,
			resolveOwnership: async (
				channelId,
				assetId,
				scriptKey,
				anchorKey
			): Promise<tapfreighter.Ownership | undefined> =>
				this.ownership(channelId, assetId, scriptKey, anchorKey),
			onError: (_id, error): void => this.options.onError?.(error)
		};
		this.recoveryService = new AssetRecoveryService(recovery);
		this.recovery = {
			resume: (channelId): Promise<AssetRecoveryReport[]> =>
				this.recover(channelId)
		};
		node.on('channel:opening', this.opening);
		node.on('channel:voided', this.voided);
		node.on('peer:connect', this.peerConnected);
		node.on('node:error', this.channelError);
		this.hooks = {
			resolveIncoming: (peer, id): IAuxiliaryFundingDescriptor | undefined => {
				const state = this.flow(id);
				if (
					this.stopped ||
					!state ||
					state.initiator ||
					!state.terms.peer.equals(unhex(peer)) ||
					state.phase !== 'accepted'
				)
					return undefined;
				return this.fundingDescriptor(state);
			},
			beforeAccept: (channel, peer): Promise<void> =>
				this.negotiate(channel, peer),
			beforeFundingCreated: async (channel, peer): Promise<void> => {
				this.active();
				const id = channel.getFullState().temporaryChannelId;
				await this.funding.waitForPhase(id, fundingPhases, 115_000);
				const state = this.funding.get(id);
				if (!state.terms.peer.equals(unhex(peer)))
					fail('the peer of the asset funding changed');
				this.node.setAuxiliaryFundingData(peer, id, this.channelData(state));
			},
			onAccepted: (channel, peer): void => {
				void this.negotiate(channel, peer)
					.then(() =>
						this.finishOutgoing(channel.getFullState().temporaryChannelId)
					)
					.catch((error) => this.options.onError?.(error));
			}
		};
		try {
			this.discovery = new PeerAssetDiscovery(
				node,
				options.primary,
				(peer) => this.connected(peer),
				options.profilePayments === true,
				{
					lookup: (assetId): Promise<tapfreighter.AssetIssuance> =>
						wallet.freighter.lookupAsset({ assetId }),
					now: this.now,
					onError: (error): void => this.options.onError?.(error)
				}
			);
		} catch (error) {
			this.stopFundingAndRecovery();
			throw error;
		}
		const { closes } = options;
		if (closes) {
			// Before the host hands `closes` this wallet: an import can write
			// from then on, and its event is the change from what is noted here.
			this.seedRecovery();
			closes.imported(() => {
				if (!this.stopped) this.recoveryChanged();
			});
		}
		if (options.conversions && options.onEvent) {
			this.conversionWatch = new ConversionWatch(
				store,
				(channelId) => listedChannel(node, channelId),
				(row) => conversionStatus(this.converting(), row.channelId, row),
				(change) => this.emit({ type: 'conversion', ...change }),
				(error) => {
					try {
						this.options.onError?.(error);
					} catch {
						// A reporter that fails stops no look.
					}
				}
			);
			// What a restart ended, or moved, since the last event.
			this.conversionWatch.moved();
		}
	}

	private verification(
		histories?: Map<string, proof.File>,
		groups?: proof.File[]
	): lightning.FundingVerification {
		const resolver = this.options.groupProofResolver;
		return {
			context: this.wallet.freighter.verifierContext(),
			fetchProvenance: histories
				? async (input: proof.Proof): Promise<proof.File> =>
						histories.get(lightning.fundingInputKey(input)) ??
						fail('the stored provenance of a funding input is missing')
				: this.options.fetchProvenance,
			// Asked only for a group nothing at hand vouches for.
			resolveGroupProof: async (key: Buffer): Promise<proof.File> => {
				if (!resolver)
					return refuse(
						BeignetLightningErrorCode.GroupProof,
						`the group ${hex(key)} of a funding asset is not known to this wallet, and no groupProofResolver was given to fetch its first issuance`
					);
				let file: Buffer;
				try {
					file = await resolver(hex(key));
				} catch (error) {
					return refuse(
						BeignetLightningErrorCode.GroupProof,
						`the first issuance of the group ${hex(key)} could not be fetched`,
						error
					);
				}
				return proof.decodeFile(file);
			},
			...(groups ? { groupProofs: groups } : {})
		};
	}

	private emit(event: AssetLightningEvent): void {
		const listener = this.options.onEvent;
		if (!listener) return;
		setImmediate(() => {
			try {
				listener(event);
			} catch (error) {
				this.options.onError?.(error);
			}
		});
	}

	/** Says that an open or a channel changed, with the phase it is in now. */
	private announce(
		id: Buffer,
		extra: { phase?: 'cancelled' | 'closing'; error?: string } = {}
	): void {
		const phase = extra.phase ?? this.flow(id)?.phase;
		const channelId = this.findChannel(id)?.getFullState().channelId;
		this.emit({
			type: 'channel',
			pendingChannelId: Buffer.from(id),
			...(channelId ? { channelId: Buffer.from(channelId) } : {}),
			...(phase ? { phase } : {}),
			...(extra.error ? { error: extra.error } : {})
		});
	}

	/**
	 * The ends of asset HTLCs the node reported that could not be applied
	 * to what is on record here: each was taken, so the node does not hold
	 * it, and nothing was ended on it. Oldest first, the latest 256. Each is
	 * also said to `onError` when it is taken.
	 */
	unmatchedOutcomes(): UnmatchedOutcome[] {
		return this.payments.unmatchedOutcomes();
	}

	/**
	 * Says the end of an asset HTLC to the host. The payment's own record
	 * already has it: the host object wrote it down as the engine reported
	 * it, with or without a service. Only the end of the try a record stands
	 * for is said: the late end of an earlier try is not this payment's.
	 */
	htlcResolved(outcome: AssetHtlcOutcome): void {
		if (this.stopped) return;
		try {
			// The balances as they stand now, for the list once the engine
			// drops the channel.
			const info = this.payments.overlayInfo(outcome.channelId);
			if (info) this.remember(info);
		} catch (error) {
			this.options.onError?.(error);
		}
		if (outcome.direction === 'sent') {
			try {
				const row = this.sent.get(outcome.paymentHash);
				if (row && SentPayments.belongs(row, outcome))
					this.sayPayment(outcome.paymentHash);
			} catch (error) {
				this.options.onError?.(error);
			}
		} else if (outcome.outcome === 'settled' || outcome.lost) {
			try {
				const invoice = this.payments.invoices.get(outcome.paymentHash);
				if (invoice)
					this.emit({
						type: 'invoice',
						paymentHash: outcome.paymentHash,
						status: outcome.lost ? 'lost' : 'paid',
						assetAmount: invoice.amount,
						// What was received as this HTLC's end was counted, so
						// that each part of a payment says its own step.
						receivedAssetAmount:
							outcome.receivedAssetAmount ??
							this.payments.receivedUnits(outcome.paymentHash),
						channelId: outcome.channelId
					});
			} catch (error) {
				this.options.onError?.(error);
			}
		}
	}

	/** Says the end of a leg of a forward this node took on. */
	forwardResolved(end: AssetForwardEnd): void {
		if (this.stopped) return;
		this.emit({ type: 'forward', ...end });
	}

	/** The payment rows, which the host object keeps. */
	private get sent(): SentPayments {
		return this.payments.sent;
	}

	/**
	 * Says the end of a payment, when its record has one. A payment in parts
	 * is said once, whichever part's end comes after it ended, and so is one
	 * whose invoice the node has paid in bitcoin.
	 */
	private sayPayment(paymentHash: Buffer): void {
		const view = this.payment(paymentHash);
		if (!view || view.status === 'pending') return;
		const row = this.sent.get(paymentHash);
		if (row?.parts || row?.said !== undefined) {
			if (row.said) return;
			this.sent.put(paymentHash, { ...row, said: true });
		}
		this.emit({
			type: 'payment',
			paymentHash,
			attempt: view.attempt,
			status: view.status,
			assetAmount: view.assetAmount,
			channelId: view.channelId,
			parts: view.parts,
			...(view.feeMsat === undefined ? {} : { feeMsat: view.feeMsat }),
			...(view.failure ? { failure: view.failure } : {})
		});
	}

	private active(): void {
		if (this.stopped)
			fail(
				'the asset Lightning service was closed',
				BeignetLightningErrorCode.NotReady
			);
	}

	private flow(id: Buffer): lightning.FundingSnapshot | undefined {
		return this.funding
			.list()
			.find((flow) => flow.terms.pendingChannelId.equals(id));
	}

	private walletFlow(id: Buffer): lightning.FundingWalletSnapshot | undefined {
		return this.fundingWallet
			.list()
			.find((flow) => flow.terms.pendingChannelId.equals(id));
	}

	private read(key: string): string | undefined {
		return this.store.transaction((tx) => tx.get(prefix + key));
	}

	private row<T>(key: string): T | undefined {
		const raw = this.read(key);
		if (raw === undefined) return undefined;
		try {
			return JSON.parse(raw) as T;
		} catch {
			return undefined;
		}
	}

	private write(key: string, value: unknown): void {
		const text = JSON.stringify(value);
		this.store.transaction((tx) => {
			if (tx.get(prefix + key) !== text) tx.put(prefix + key, text);
		});
	}

	/** Keeps what rebuilds the asset change of a signed funding. See `FundingChangeRecord`. */
	private keepChange(id: Buffer): void {
		const record = this.fundingWallet.changeRecord?.(id);
		if (record) this.write('funding-change/' + hex(id), record);
	}

	private dropChange(id: Buffer): void {
		this.store.transaction((tx) =>
			tx.remove(prefix + 'funding-change/' + hex(id))
		);
	}

	private registerDestination(id: Buffer, channelId: Buffer): void {
		this.store.transaction((tx) => {
			const key = prefix + 'channel/' + hex(channelId),
				previous = tx.get(key),
				historyKey = prefix + 'destinations/' + hex(channelId);
			const history = JSON.parse(tx.get(historyKey) ?? '[]') as string[];
			tx.put(
				historyKey,
				JSON.stringify([
					...new Set([...history, ...(previous ? [previous] : []), hex(id)])
				])
			);
			tx.put(key, hex(id));
		});
	}

	/** The wallet's keys for an output of a closed channel, when it is one of ours. */
	private ownership(
		channelId: Buffer,
		assetId: Buffer,
		scriptKey: Buffer,
		anchorKey: Buffer
	): tapfreighter.Ownership | undefined {
		const ids = this.store.transaction((tx) => {
			const current = tx.get(prefix + 'channel/' + hex(channelId));
			const history = JSON.parse(
				tx.get(prefix + 'destinations/' + hex(channelId)) ?? '[]'
			) as string[];
			return [...new Set([...(current ? [current] : []), ...history])];
		});
		for (const pending of ids) {
			const destination = this.destination(unhex(pending));
			const script = destination.scripts.find(
				(item) => item.assetId === hex(assetId)
			);
			if (
				script &&
				tapgarden.bip86ScriptKey(unhex(script.key.pubKey)).equals(scriptKey) &&
				unhex(destination.anchor.pubKey).equals(anchorKey)
			)
				return {
					scriptKey: descriptor(script.key),
					anchorKey: descriptor(destination.anchor)
				};
		}
		return undefined;
	}

	private destination(id: Buffer): Destination {
		const value = this.row<Destination>('destination/' + hex(id));
		if (!value) return fail('the channel has no stored close destination');
		if (
			value.version !== 1 ||
			value.pendingChannelId !== hex(id) ||
			typeof value.btc !== 'string' ||
			!value.scripts?.length
		)
			return fail('the stored close destination does not read back');
		return value;
	}

	/**
	 * Derives, once per channel and before anything is negotiated, the keys a
	 * close pays to: the wallet's own taproot key for the Bitcoin, and keys
	 * of the asset key ring for the anchor and each asset.
	 */
	private async prepareDestination(
		id: Buffer,
		balances: readonly lightning.AssetBalance[]
	): Promise<void> {
		const key = 'destination/' + hex(id);
		await this.wallet.lock(key, async () => {
			if (this.read(key) === undefined)
				await this.deriveDestination(id, balances);
			const value = this.destination(id);
			if (
				value.scripts
					.map((item) => item.assetId)
					.sort()
					.join(',') !==
				balances
					.map((item) => hex(item.assetId))
					.sort()
					.join(',')
			)
				fail('the assets of the pending channel changed');
		});
	}

	private async deriveDestination(
		id: Buffer,
		balances: readonly lightning.AssetBalance[]
	): Promise<void> {
		const derive = async (): Promise<tapgarden.KeyRecord> =>
			keyRecord(
				await this.wallet.keys.deriveNextKey(
					tapgarden.TAPROOT_ASSETS_KEY_FAMILY
				)
			);
		const destination: Destination = {
			version: 1,
			pendingChannelId: hex(id),
			btc: hex(await this.wallet.anchor.taprootInternalKey()),
			anchor: await derive(),
			scripts: []
		};
		for (const balance of balances)
			destination.scripts.push({
				assetId: hex(balance.assetId),
				key: await derive()
			});
		this.store.transaction((tx) => {
			const key = prefix + 'destination/' + hex(id);
			if (tx.get(key) === undefined) tx.put(key, JSON.stringify(destination));
		});
	}

	private shutdown(id: Buffer): tapchannelmsg.AuxShutdownMsg {
		const value = this.destination(id);
		return {
			btcInternalKey: unhex(value.btc),
			assetInternalKey: unhex(value.anchor.pubKey),
			scriptKeys: new Map(
				value.scripts.map((item) => [
					item.assetId,
					tapgarden.bip86ScriptKey(unhex(item.key.pubKey))
				])
			)
		};
	}

	private channelData(state: lightning.FundingSnapshot): Buffer {
		return encodeAssetFunding({
			channel: {
				fundedAssets: state.fundingOutputs,
				decimalDisplay: state.terms.decimalDisplay ?? 0,
				groupKey: state.terms.groupKey
			},
			destination: this.shutdown(state.terms.pendingChannelId),
			stxo: state.terms.stxo,
			spender: state.terms.spender,
			splitTree: state.terms.splitTree
		});
	}

	private fundingDescriptor(
		state: lightning.FundingSnapshot
	): IAuxiliaryFundingDescriptor {
		if (!state.fundingRoot)
			return fail('the peer has not accepted the funding assets');
		const amount = lightning.sumAssetBalances(state.terms.assets);
		return {
			temporaryChannelId: state.terms.pendingChannelId,
			fundingTaprootMerkleRoot: state.fundingRoot,
			channelData: this.channelData(state),
			localBalance: state.initiator ? amount : 0n,
			remoteBalance: state.initiator ? 0n : amount
		};
	}

	/** Binds the asset funding to the keys the two nodes agreed for the channel. */
	private async negotiate(channel: IAssetChannel, peer: string): Promise<void> {
		this.active();
		const state = channel.getFullState();
		const id = state.temporaryChannelId,
			flow = this.funding.get(id);
		if (!flow.terms.peer.equals(unhex(peer)))
			fail('the peer of the channel is not the peer of its asset funding');
		const end = async (
			reason: string,
			because: AssetOpenEndedReason
		): Promise<void> => {
			await this.funding.failNegotiation(id, reason);
			this.write('because/' + hex(id), because);
		};
		if (flow.terms.splitTree !== this.wallet.freighter.splitTree) {
			const reason =
				'the open was begun with another transition proof format than this wallet makes now: open the channel again';
			await end(reason, 'FUNDING_FAILED');
			return fail(reason);
		}
		try {
			await this.options.validateAcceptedChannel?.({
				peer: unhex(peer),
				temporaryChannelId: Buffer.from(id),
				initiator: flow.initiator,
				localConfig: { ...state.localConfig },
				remoteConfig: { ...state.remoteConfig }
			});
		} catch (error) {
			await end(message(error), 'POLICY_REFUSED');
			throw error;
		}
		const pubkeys = channel.getFundingPubkeys();
		if (!pubkeys || !flow.fundingRoot)
			return fail('the funding keys or the asset root are missing');
		const script = scripts().createTaprootFundingScript(
			pubkeys.local,
			pubkeys.remote,
			undefined,
			flow.fundingRoot
		);
		await this.funding.markNegotiated(id, {
			fundingInternalKey: Buffer.concat([Buffer.from([2]), script.internalKey]),
			fundingScript: script.p2trOutput,
			channelData: Buffer.from(
				JSON.stringify({
					version: 1,
					localFundingKey: hex(pubkeys.local),
					remoteFundingKey: hex(pubkeys.remote),
					fundingSatoshis: state.fundingSatoshis.toString()
				})
			)
		});
	}

	private findChannel(id: Buffer): IAssetChannel | undefined {
		return (
			this.node
				.listChannels()
				.map((info) => this.node.getRawChannel(info.channelId))
				.find((channel) =>
					channel?.getFullState().temporaryChannelId.equals(id)
				) ?? undefined
		);
	}

	/** The Bitcoin side of an open channel, as its view says it. */
	private bitcoinOf(
		info: PaymentChannelInfo
	): Pick<
		AssetChannelView,
		| 'carrierSatoshis'
		| 'spendableSatoshis'
		| 'sendablePayments'
		| 'peerSpendableSatoshis'
		| 'receivablePayments'
	> {
		const side = this.payments.bitcoinSide(info);
		return {
			carrierSatoshis: side.carrierMsat / 1000n,
			...(side.spendableMsat === undefined
				? {}
				: {
						spendableSatoshis: side.spendableMsat / 1000n,
						sendablePayments: Number(side.spendableMsat / side.carrierMsat)
					}),
			...(side.peerSpendableMsat === undefined
				? {}
				: {
						peerSpendableSatoshis: side.peerSpendableMsat / 1000n,
						receivablePayments: Number(
							side.peerSpendableMsat / side.carrierMsat
						)
					})
		};
	}

	private connected(peer: Buffer): boolean {
		const key = hex(peer);
		return this.node
			.listPeers()
			.some((item) => item.pubkey === key && !!item.remoteInit);
	}

	/** The explicit asset IDs a connected peer currently offers for a quote. */
	async listPeerAssetIds(peer: Buffer): Promise<Buffer[]> {
		this.active();
		return this.discovery.list(peer);
	}

	/**
	 * What a connected primary says of one asset it offers: its name, its
	 * ticker and how its amounts are shown, and the bid and ask its quotes
	 * start from now. What the asset ID does not prove of the description is
	 * left out and said to `onError`, and the price stays. Eight reads may
	 * wait at once: a ninth is refused with
	 * `ERR_LIGHTNING_TOO_MANY_REQUESTS`. A primary from before this version
	 * drops the request, which then times out after five seconds.
	 */
	async peerAssetOffer(
		peer: Buffer,
		assetId: Buffer,
		options?: PeerAssetOfferOptions
	): Promise<PeerAssetOffer> {
		this.active();
		return this.discovery.offer(peer, assetId, options);
	}

	/**
	 * Asks a connected primary for a channel to hold an asset in, or what such
	 * a channel would be. The same ask of the same act has the same channel for
	 * an answer. A primary that opens none drops the request, which then times
	 * out after five seconds.
	 */
	async askToHold(peer: Buffer, ask: AssetHoldAsk): Promise<AssetHoldAnswer> {
		this.active();
		return this.discovery.hold(peer, ask);
	}

	/**
	 * The forwarding terms a connected primary states on the terms page of
	 * its discovery message, the CLTV delta at least 40, or `undefined` when
	 * it states none. Asset invoices over a channel of the private splice
	 * profile name them in their hint. A primary from before this version,
	 * or one made without `dualFunding.assetSplicePayments`, drops the
	 * request, which then times out after two seconds.
	 */
	async peerForwardingTerms(
		peer: Buffer
	): Promise<AssetForwardingTerms | undefined> {
		this.active();
		return this.discovery.terms(peer);
	}

	/**
	 * The public keys of the peers that are connected: those the engine
	 * lists with their init. The engine lists a peer once the two nodes have
	 * exchanged their init messages.
	 */
	private connectedPeers(): Set<string> {
		return new Set(
			this.node
				.listPeers()
				.filter((item) => !!item.remoteInit)
				.map((item) => item.pubkey)
		);
	}

	/**
	 * What a payment can make of a channel now. `usable`: open, its peer
	 * connected. `reconnecting`: its peer connected, the channel awaits its
	 * reestablish, and the engine marked it to return to the open state,
	 * which it does without the wallet doing anything. Undefined for any
	 * other: its peer not connected, or a channel that closes, is not open,
	 * is of the older proof format, or awaits a reestablish that does not
	 * return it to the open state.
	 */
	private readiness(
		info: PaymentChannelInfo,
		connected: ReadonlySet<string>
	): 'usable' | 'reconnecting' | undefined {
		if (!connected.has(info.peerPubkey) || this.payments.oldFormat(info))
			return undefined;
		if (info.state === NORMAL) return 'usable';
		// A channel of the profile names no reestablish: it is counted only
		// while it takes an add.
		if (info.state !== AWAITING_REESTABLISH || info.kind === 'profile')
			return undefined;
		const returnsTo = this.node
			.getRawChannel(info.channelId)
			?.getFullState().preReestablishState;
		return returnsTo === NORMAL ? 'reconnecting' : undefined;
	}

	/**
	 * Whether a quote waits: no channel of the asset, or no channel
	 * `channelId` names, can send now, and one of them that is reconnecting
	 * holds units it could send, as `pendingSend` counts them.
	 */
	private sendReconnecting(
		asset: rfq.AssetSpecifier,
		channelId?: Buffer
	): boolean {
		const connected = this.connectedPeers();
		let reconnecting = false;
		for (const info of this.payments.paymentChannels()) {
			if (
				(channelId && !info.channelId.equals(channelId)) ||
				!this.payments.matches(info, asset)
			)
				continue;
			const readiness = this.readiness(info, connected);
			if (!readiness || this.payments.sendableUnits(info) === 0n) continue;
			if (readiness === 'usable') return false;
			reconnecting = true;
		}
		return reconnecting;
	}

	/** Whether a payment waits: a channel its quote sends over is reconnecting. */
	private quoteReconnecting(row: PayQuoteRow): boolean {
		const connected = this.connectedPeers();
		return [row.channelId, ...(row.parts ?? []).map((part) => part.channelId)]
			.map((id) => this.payments.overlayInfo(unhex(id)))
			.some(
				(info) => !!info && this.readiness(info, connected) === 'reconnecting'
			);
	}

	/**
	 * Waits while `waiting()` holds, reading it again every
	 * `SETTLING_POLL_MS` for up to `SETTLING_MS` by the monotonic clock of
	 * `performance.now()`, which a change of the wall clock does not move,
	 * and refuses with `ERR_BEIGNET_LN_CHANNEL_SETTLING` when it holds at
	 * the end. Resolves at once when it does not hold; refuses with
	 * `ERR_BEIGNET_LN_NOT_READY` once the service is closed.
	 */
	private async settle(waiting: () => boolean): Promise<void> {
		if (!waiting()) return;
		const until = performance.now() + SETTLING_MS;
		do {
			await new Promise<void>((resolve) =>
				setTimeout(resolve, SETTLING_POLL_MS)
			);
			this.active();
			if (!waiting()) return;
		} while (performance.now() < until);
		refuse(
			BeignetLightningErrorCode.ChannelSettling,
			'the asset channel is reconnecting: try again in a moment'
		);
	}

	/** Refuses while the engine says it turned down the fee policy it was given. */
	private requireFeePolicy(): void {
		let refusal: Error | undefined;
		try {
			const status = this.node.getFixedOutputFeeStatus?.();
			if (status && !status.available) refusal = status.error;
		} catch {
			// A read that failed refuses nothing: the engine says so itself
			// when it is asked to open.
			return;
		}
		if (refusal)
			refuse(
				BeignetLightningErrorCode.FeePolicyRefused,
				`the engine refused its fee policy and opens no asset channel: ${message(
					refusal
				)}`,
				refusal
			);
	}

	/** A refusal that is this node's own, with the engine's reason kept. */
	private unavailable(reason: string, cause?: unknown): never {
		throw new TapError(
			BeignetLightningErrorCode.ModeUnavailable,
			`this node opens no asset channel with the peer: ${reason}`,
			{ ...(cause === undefined ? {} : { cause }), details: { reason } }
		);
	}

	/**
	 * The asset features agreed with a peer, from the record of its init. A
	 * peer that signals neither way of deriving the first commitment is
	 * taken as one that derives it from the negotiated configs only when
	 * the host says so for its pubkey.
	 */
	private peerFeatures(peer: Buffer): lightning.AssetChannelFeatures {
		const pubkey = hex(peer);
		return lightning.negotiateAssetFeatures(
			this.node.getPeerCustomRecords(pubkey),
			{
				assumeNegotiatedChannelConfig:
					this.options.assumeNegotiatedChannelConfig?.(pubkey) === true
			}
		);
	}

	/**
	 * The features agreed with a connected peer that takes asset channels.
	 * What this node lacks is said as this node's, with the engine's reason,
	 * and never as the peer's.
	 */
	private requirePeer(peer: Buffer): lightning.AssetChannelFeatures {
		if (!this.connected(peer))
			fail('the peer is not connected', BeignetLightningErrorCode.PeerOffline);
		const said = this.advertisement();
		if (said && !said.advertised)
			this.unavailable(
				said.reason ?? 'this node does not advertise asset channels'
			);
		let features: lightning.AssetChannelFeatures;
		try {
			features = this.peerFeatures(peer);
		} catch (error) {
			return refuse(
				BeignetLightningErrorCode.PeerUnsupported,
				'the peer does not take asset channels',
				error
			);
		}
		const unsupported = (
			reasonCode: AssetPeerRefusal,
			reason: string
		): never => {
			throw new TapError(
				BeignetLightningErrorCode.PeerUnsupported,
				`no asset channel opens with the peer: ${reason}`,
				{ details: { reason, reasonCode } }
			);
		};
		if (this.wallet.freighter.splitTree === V1) {
			if (features.splitTree !== V1)
				unsupported(
					'peer-outdated',
					'it does not make the newer transition proof format, which a new channel needs: update the other side'
				);
			if (features.requiresProofs)
				unsupported(
					'peer-requires-proofs',
					'it requires STXO and spender proofs, as tapd does from 0.8.9 on, which is not supported yet'
				);
		} else if (features.splitTree === V1)
			return this.unavailable(
				'the peer makes the newer transition proof format, and this wallet was not made to (splitTreeActivationHeight)'
			);
		try {
			this.node.getAuxiliaryHtlcMode(hex(peer));
		} catch (error) {
			// The peer's own asset features are in order: what the engine
			// refuses here is not the peer's to answer for.
			return this.unavailable(message(error), error);
		}
		return features;
	}

	/** Whether the peer is connected and its features allow an asset channel. */
	peerSupports(peer: Buffer): boolean {
		return this.peerRefusal(peer) === undefined;
	}

	/**
	 * Why no asset channel can be opened with a peer now, or undefined when
	 * one can. `code` tells whose refusal it is: the peer is not connected,
	 * the peer takes no asset channels, or
	 * `ERR_BEIGNET_LN_MODE_UNAVAILABLE` for a refusal of this node's own,
	 * which has the engine's words in `reason` and is said to `onError`
	 * once. A peer that takes asset channels, and none in the transition
	 * proof format of this wallet, is `ERR_BEIGNET_LN_PEER_UNSUPPORTED` with
	 * what stands in the way in `reason`, and as one word in `reasonCode`.
	 */
	peerRefusal(peer: Buffer):
		| {
				code: string;
				message: string;
				reason?: string;
				reasonCode?: AssetPeerRefusal;
		  }
		| undefined {
		this.active();
		try {
			this.requirePeer(peer);
			return undefined;
		} catch (error) {
			const code = String(
				codeOf(error) ?? BeignetLightningErrorCode.PeerUnsupported
			);
			const { reason, reasonCode } =
				(
					error as {
						details?: { reason?: unknown; reasonCode?: AssetPeerRefusal };
					}
				).details ?? {};
			if (code === BeignetLightningErrorCode.ModeUnavailable) {
				const note = `mode:${hex(peer)}:${message(error)}`;
				if (!this.noted.has(note)) {
					this.noted.add(note);
					this.options.onError?.(error);
				}
			}
			return {
				code,
				message: message(error),
				...(typeof reason === 'string' ? { reason } : {}),
				...(reasonCode ? { reasonCode } : {})
			};
		}
	}

	/** The group established by the wallet's records for a new channel. */
	private channelAssets(
		assets: readonly lightning.AssetBalance[],
		named: Buffer | undefined,
		records: readonly tapgarden.OwnedAssetRecord[],
		operation: 'open' | 'quote'
	): Buffer | undefined {
		if (!Array.isArray(assets) || !assets.length || assets.length > 3)
			refuse(
				BeignetLightningErrorCode.ChannelAssets,
				'a channel holds one to three distinct asset IDs'
			);
		if (named !== undefined && !(Buffer.isBuffer(named) && named.length === 33))
			fail('groupKey must be a 33-byte key', BeignetLightningErrorCode.Invalid);
		if (
			assets.some(
				(item) =>
					!Buffer.isBuffer(item?.assetId) ||
					item.assetId.length !== 32 ||
					typeof item.amount !== 'bigint' ||
					(item.amount === 0n &&
						!(operation === 'quote' && assets.length === 1))
			)
		)
			fail(
				'each channel asset needs a 32-byte ID and a positive amount',
				BeignetLightningErrorCode.Invalid
			);
		try {
			lightning.sumAssetBalances(assets);
		} catch (error) {
			refuse(
				BeignetLightningErrorCode.Invalid,
				'channel asset amounts must fit in a uint64',
				error
			);
		}
		const ids = new Set(assets.map((item) => hex(item.assetId)));
		if (ids.size !== assets.length)
			refuse(
				BeignetLightningErrorCode.ChannelAssets,
				'a channel requires distinct asset IDs'
			);
		let group = named;
		for (const id of ids) {
			const record = records.find((item) => item.assetId === id);
			if (!record && assets.length === 1) {
				// Quoting counts available coins, including none for a zero-unit estimate.
				if (operation === 'quote' || !named) return undefined;
				throw new TapError(
					lightning.FundingErrorCode.AssetMismatch,
					'insufficient spendable assets for channel funding'
				);
			}
			if (record && record.type !== taprootAsset.AssetType.Normal)
				refuse(
					BeignetLightningErrorCode.ChannelAssets,
					'a channel holds only fungible assets'
				);
			const member = record?.groupKey ? unhex(record.groupKey) : undefined;
			if ((group && !member?.equals(group)) || (assets.length > 1 && !member))
				refuse(
					BeignetLightningErrorCode.ChannelAssets,
					'the channel assets must belong to one authenticated group'
				);
			group = member;
		}
		return group;
	}

	/**
	 * What opening such a channel would cost in miner fee, from the asset
	 * outputs the wallet holds now. Nothing is selected, reserved or written,
	 * so the transaction an open builds can differ: `maxFee` bounds that one.
	 */
	async quoteFunding(request: {
		assets: readonly lightning.AssetBalance[];
		groupKey?: Buffer;
		fundingSatoshis: bigint;
		feeRate: number;
	}): Promise<AssetFundingQuote> {
		this.active();
		if (
			typeof request.fundingSatoshis !== 'bigint' ||
			request.fundingSatoshis <= 0n ||
			typeof request.feeRate !== 'number' ||
			!Number.isFinite(request.feeRate) ||
			request.feeRate <= 0 ||
			!request.assets?.length
		)
			fail('invalid funding quote request', BeignetLightningErrorCode.Invalid);
		const records = await this.wallet.stores.assets.listAssets();
		const mixed = new Set(
			records.filter((a) => a.refused).map((a) => a.anchorOutPoint)
		);
		// A single zero-unit quote estimates the Bitcoin funding overhead.
		this.channelAssets(request.assets, request.groupKey, records, 'quote');
		const anchors = new Set<string>();
		for (const wanted of request.assets) {
			let remaining = wanted.amount;
			const held = records
				.filter(
					(record) =>
						record.assetId === hex(wanted.assetId) &&
						!record.spent &&
						!record.spentExternally &&
						!record.reservedBy &&
						!record.watchOnly &&
						!mixed.has(record.anchorOutPoint)
				)
				.sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1));
			for (const record of held) {
				if (remaining <= 0n) break;
				anchors.add(record.anchorOutPoint);
				remaining -= BigInt(record.amount);
			}
			if (remaining > 0n)
				throw new TapError(
					BeignetErrorCode.Funding,
					'the wallet does not hold that much of the asset unreserved'
				);
		}
		// Taproot key spends for the asset anchors, two inputs of the Bitcoin
		// wallet for the channel's sats and the fee, and three outputs: the
		// channel, the asset change and the Bitcoin change.
		const vsize = 11 + 58 * anchors.size + 2 * 68 + 3 * 43;
		const reserve = request.fundingSatoshis / 100n;
		return {
			feeSatoshis: BigInt(Math.ceil(vsize * request.feeRate)),
			vsize,
			reserveSatoshis: reserve > 546n ? reserve : 546n
		};
	}

	/**
	 * Opens an asset channel under the ID the host chose, and resolves once
	 * the open is past its point of no return and on record as such: the
	 * peer signed the first commitment, the engine keeps the channel, and
	 * the flow is stored as `committed`. From that write on a restart
	 * carries the open on, so an open this call answered is not lost to a
	 * crash. Calling it again with the same ID and terms carries the same
	 * open on from where it stopped, with the inputs it already selected.
	 *
	 * An open that fails before the peer signed the first commitment is
	 * cancelled here and its inputs released, whatever this wallet signed;
	 * start again under a new ID. A process that stops before this call
	 * answers leaves a flow `resume()` finds: it carries on one the engine
	 * was not yet asked to open, and ends, with the reason, one the engine
	 * had begun and no longer holds. Once the engine holds the peer's
	 * signature nothing is released: `resume()` carries the open on, and
	 * `channels()` shows it with `signed`.
	 */
	async openChannel(
		request: OpenAssetChannel
	): Promise<{ pendingChannelId: Buffer; channelId: Buffer }> {
		this.active();
		const id = request.pendingChannelId;
		if (!Buffer.isBuffer(id) || id.length !== 32)
			fail(
				'pendingChannelId must be 32 bytes',
				BeignetLightningErrorCode.Invalid
			);
		const key = hex(id);
		/** Stops the open at its next step once the host has given it up. */
		const live = (): void => {
			if (this.cancelled.has(key))
				refuse(
					BeignetLightningErrorCode.Cancelled,
					'the channel open was cancelled'
				);
		};
		await this.wallet.lock('channel-open:' + key, () =>
			this.prepareOpen(request, live)
		);
		const timeout = request.timeoutMs ?? 120_000;
		try {
			live();
			await this.funding.waitForPhase(
				id,
				['accepted', 'negotiated', ...fundingPhases],
				timeout
			);
			live();
			this.announce(id);
			if (!this.findChannel(id))
				this.node.openAuxiliaryChannel(
					hex(request.peer),
					request.fundingSatoshis,
					this.fundingDescriptor(this.funding.get(id)),
					request.pushMsat ?? 0n
				);
			await this.funding.waitForPhase(
				id,
				['negotiated', ...fundingPhases],
				timeout
			);
			live();
			const channelId = await this.finishOutgoing(id);
			// Answered only once a restart would carry the open on: the peer
			// signed, the engine keeps the channel from then on, and the flow
			// says so in the store. Before that the engine holds the open in
			// memory alone, and a restart ends it.
			await this.funding.waitForPhase(id, committedPhases, timeout);
			return { pendingChannelId: id, channelId };
		} catch (error) {
			return await this.failedOpen(id, error);
		} finally {
			this.watch(id);
		}
	}

	/** Serial preparation binds the ID before another caller can change or repeat its funding. */
	private async prepareOpen(
		request: OpenAssetChannel,
		live: () => void
	): Promise<void> {
		const id = request.pendingChannelId;
		this.active();
		live();
		const existing = this.flow(id);
		// An engine that refused its fee policy opens no asset channel: said
		// before the peer is looked at and before anything is written.
		if (!existing) this.requireFeePolicy();
		// Before the peer is looked at, and before anything is written,
		// derived, reserved or funded.
		let prior = existing?.terms;
		if (!prior) {
			try {
				prior = this.fundingWallet.get(id).terms;
			} catch (error) {
				if (codeOf(error) !== lightning.FundingErrorCode.InvalidState)
					throw error;
			}
		}
		if (
			prior &&
			(!Buffer.isBuffer(request.peer) ||
				!prior.peer.equals(request.peer) ||
				(request.decimalDisplay !== undefined &&
					request.decimalDisplay !== (prior.decimalDisplay ?? 0)) ||
				(request.groupKey !== undefined &&
					(!Buffer.isBuffer(request.groupKey) ||
						!prior.groupKey?.equals(request.groupKey))) ||
				!Array.isArray(request.assets) ||
				!lightning
					.encodeAssetBalances(prior.assets)
					.equals(lightning.encodeAssetBalances(request.assets)))
		)
			fail('the terms of the pending channel changed');
		const group = prior
			? prior.groupKey
			: this.channelAssets(
					request.assets,
					request.groupKey,
					await this.wallet.stores.assets.listAssets(),
					'open'
				);
		live();
		const features =
			existing && this.findChannel(id)
				? existing.terms
				: this.requirePeer(request.peer);
		const push = (request.pushMsat ?? 0n).toString();
		this.store.transaction((tx) => {
			const row = prefix + 'push/' + hex(id);
			const previous = tx.get(row);
			if (previous !== undefined && previous !== push)
				fail('the push amount of the pending channel changed');
			tx.put(row, push);
		});
		await this.prepareDestination(id, request.assets);
		live();
		const terms: lightning.FundingTerms = prior ?? {
			peer: request.peer,
			pendingChannelId: id,
			assets: request.assets,
			expiresAt: this.now() + 1800n,
			stxo: features.stxo,
			spender: features.spender,
			splitTree: this.wallet.freighter.splitTree,
			decimalDisplay: request.decimalDisplay,
			groupKey: group
		};
		try {
			await this.fundingWallet.prepare({
				terms,
				feeRate: request.feeRate,
				fundingSatoshis: request.fundingSatoshis,
				...(request.maxFee === undefined ? {} : { maxFee: request.maxFee })
			});
		} catch (error) {
			// The existing wallet request still owns its inputs if this caller changed terms.
			if (
				codeOf(error) === lightning.FundingErrorCode.Conflict &&
				(error as { details?: { reason?: unknown } }).details?.reason ===
					'funding-terms-changed'
			)
				throw error;
			try {
				await this.failedOpen(id, error);
			} finally {
				this.watch(id);
			}
		}
	}

	private async failedOpen(id: Buffer, error: unknown): Promise<never> {
		const key = hex(id);
		// A refusal, a cancel, a fee above the bound, or a failure before
		// the peer was asked ends the open. The peer has signed nothing,
		// so the inputs go back. A timeout or a lost connection keeps the
		// flow for the next resume.
		const phase = this.flow(id)?.phase;
		const feeBound = codeOf(error) === FEE_ABOVE_LIMIT;
		// A funding the node cannot be shown without a witness: the open
		// is over, and what it set aside goes back.
		const form = codeOf(error) === BeignetLightningErrorCode.FundingInputs;
		// The engine's own word of the same, from an engine without the
		// read: it wrote and sent nothing, and the open is over.
		const policy =
			(error as { code?: unknown } | undefined)?.code === 'FEE_POLICY_REFUSED';
		const asked = this.cancelled.has(key);
		const over =
			asked ||
			feeBound ||
			form ||
			policy ||
			phase === undefined ||
			phase === 'rejected' ||
			phase === 'failed';
		let released = false;
		if (over) {
			try {
				released =
					(await this.release(id, asked ? CANCELLED : message(error))) ===
					'released';
			} catch (failure) {
				// The peer committed meanwhile, or the stores are away. What
				// ended the open is still what the caller hears.
				this.options.onError?.(failure);
			}
		}
		const wallet = this.walletFlow(id);
		// An open past its point of no return stays, whatever was asked of
		// it meanwhile.
		const stays = this.past(
			this.flow(id),
			wallet,
			this.findChannel(id)?.getFullState()
		);
		if (stays) this.cancelled.delete(key);
		const cancelled = asked && !stays;
		// The ID of an open that ended is spent. Said here only when it
		// ended here: a cancel says its own.
		if (over && wallet?.stage === 'cancelled') this.cancelled.add(key);
		// Ended here, and not by the controller, which keeps its own
		// reason: this wallet's step of the open failed.
		if (released && !cancelled && phase !== 'rejected' && phase !== 'failed')
			this.write(
				'because/' + key,
				'FUNDING_FAILED' satisfies AssetOpenEndedReason
			);
		if (released)
			this.announce(
				id,
				cancelled ? { phase: 'cancelled' } : { error: message(error) }
			);
		if (cancelled)
			refuse(
				BeignetLightningErrorCode.Cancelled,
				'the channel open was cancelled',
				error
			);
		if (feeBound)
			refuse(
				BeignetLightningErrorCode.FeeBound,
				`the funding fee is above the bound: ${message(error)}`,
				error
			);
		if (policy)
			refuse(
				BeignetLightningErrorCode.FeePolicyRefused,
				`the engine refused its fee policy and opens no asset channel: ${message(
					error
				)}`,
				error
			);
		if (codeOf(error) === lightning.FundingErrorCode.Rejected)
			refuse(
				BeignetLightningErrorCode.FundingRejected,
				`the channel was turned down: ${message(error)}`,
				error
			);
		if (codeOf(error) === lightning.FundingErrorCode.Expired)
			refuse(
				BeignetLightningErrorCode.Timeout,
				'the peer did not answer in time',
				error
			);
		throw error;
	}

	/**
	 * Follows an open the caller of `openChannel` is no longer waiting on: a
	 * peer that turns it down later, or a funding that confirms, is said in
	 * an event, and what an open that ended before the peer committed had set
	 * aside goes back.
	 */
	private watch(id: Buffer): void {
		const key = hex(id);
		let flow: lightning.FundingSnapshot | undefined;
		try {
			flow = this.flow(id);
		} catch {
			// Called as an open ends: what ended it is what the caller hears.
			return;
		}
		if (
			this.stopped ||
			this.watching.has(key) ||
			this.cancelled.has(key) ||
			!flow ||
			['active', 'rejected', 'failed'].includes(flow.phase)
		)
			return;
		this.watching.add(key);
		void this.funding
			.waitForPhase(id, ['active'], 1_800_000)
			.then(
				() => this.announce(id),
				async (error) => {
					// A wait that only ran out is looked at again by `resume()`.
					if (
						this.stopped ||
						codeOf(error) !== lightning.FundingErrorCode.Rejected
					)
						return;
					await this.endUncommitted(id, message(error));
				}
			)
			.catch((error) => this.options.onError?.(error))
			.finally(() => this.watching.delete(key));
	}

	/**
	 * The engine says a channel is opening: it took the peer's signature on
	 * the first commitment and now watches for the funding. That is the
	 * point of no return, so it is put on record with the flow at once and
	 * not left for the next look: were the engine to lose the channel in
	 * between, nothing here would say the funding may be out.
	 */
	/**
	 * The engine's word that an opening of this node is at its point of no
	 * return (`onFundingSigned`). Idempotent: the engine may say it again.
	 */
	fundingSigned(context: { channelId: Buffer }): void {
		this.opening(context);
	}

	/**
	 * Publishes the funding transaction of an open this wallet funded, once
	 * it is past its point of no return and not before. An engine that was
	 * handed the transaction without a witness publishes nothing itself.
	 */
	private async publishFunding(id: Buffer): Promise<void> {
		try {
			const flow = this.flow(id);
			if (
				!flow?.initiator ||
				!['committed', 'broadcasting'].includes(flow.phase) ||
				!this.findChannel(id)?.getFullState().remoteCommitmentSignature
			)
				return;
			await this.rebroadcastFunding(id);
			this.announce(id);
		} catch (error) {
			this.unpublished(id, error);
		}
	}

	/** Why a funding was not published. That it never will be is said once. */
	private unpublished(id: Buffer, error: unknown): void {
		if (codeOf(error) === vm.VmErrorCode.SplitTreeV1Required)
			this.sayOnce(id, error);
		else this.options.onError?.(error);
	}

	/** Says what an open met once, not on every look, and with the open. */
	private sayOnce(id: Buffer, error: unknown): void {
		const note = `${hex(id)}:${message(error)}`;
		if (this.noted.has(note)) return;
		this.noted.add(note);
		this.options.onError?.(error);
		this.announce(id, { error: message(error) });
	}

	/**
	 * Whether the node advertises asset channels to its peers, and why not
	 * when it does not: a node whose configuration lacks something the
	 * overlay depends on advertises none of it, and no peer will open an
	 * asset channel with it. Undefined for an engine that cannot say.
	 */
	advertisement(): { advertised: boolean; reason?: string } | undefined {
		const said = this.node.getAuxiliaryAdvertisement?.();
		if (!said) return undefined;
		return {
			advertised: said.advertised === true,
			...(typeof said.reason === 'string' && said.reason
				? { reason: said.reason }
				: {})
		};
	}

	/**
	 * The engine's word that a peer connected: what the opens with it owe it
	 * went out on another connection, and goes out again on this one, once.
	 */
	private readonly peerConnected = (pubkey: unknown): void => {
		if (
			this.stopped ||
			typeof pubkey !== 'string' ||
			!/^(02|03)[0-9a-f]{64}$/i.test(pubkey)
		)
			return;
		const peer = unhex(pubkey.toLowerCase());
		this.conversionWatch?.moved();
		this.funding.connected(peer);
		if (!this.funding.list().some((flow) => flow.terms.peer.equals(peer)))
			return;
		void this.funding
			.resume(peer)
			.catch((error) => this.options.onError?.(error));
	};

	private readonly opening = (data: { channelId?: Buffer }): void => {
		if (this.stopped || !data?.channelId) return;
		try {
			const info = this.payments.overlayInfo(data.channelId);
			if (!info || !this.flow(info.temporaryChannelId)) return;
			void this.markCommitted(
				info.temporaryChannelId,
				this.node.getRawChannel(info.channelId)?.getFullState()
			).then(
				() => {
					this.remember(info);
					void this.publishFunding(info.temporaryChannelId);
				},
				(error) => this.options.onError?.(error)
			);
		} catch (error) {
			this.options.onError?.(error);
		}
	};

	/**
	 * The engine's word that it removed a channel with nothing to close on
	 * chain: one whose funding never confirmed. An open the peer began ends
	 * here. The word is said once and not kept, so a service that was not
	 * listening learns the same from its own look at the chain in
	 * `resume()`.
	 */
	private readonly voided = (data: { channelId?: Buffer }): void => {
		if (this.stopped || !data?.channelId) return;
		const channelId = data.channelId;
		void (async (): Promise<void> => {
			const seen = this.row<LastSeen>('last/' + hex(channelId));
			if (!seen || seen.initiator) return;
			const flow = this.flow(unhex(seen.pendingChannelId));
			if (!flow || this.read('unfunded/' + seen.pendingChannelId) !== undefined)
				return;
			const reason = await this.unfunded(flow, true);
			if (reason !== undefined) await this.endUnfunded(flow, reason);
		})().catch((error) => this.options.onError?.(error));
	};

	/**
	 * Why an open the peer began is over with nothing to close on chain, or
	 * undefined while nothing says so. It is over when the engine no longer
	 * holds its channel, or holds it as failed, and its funding transaction
	 * is in neither the mempool nor the chain; when the engine dropped it
	 * before the peer named a funding transaction; and when it ran out
	 * before then. `voided` is the engine's own word that it removed the
	 * channel as never funded. A funding the chain shows confirmed is put
	 * on record: that open is a channel this wallet misses, and it stays.
	 */
	private async unfunded(
		flow: lightning.FundingSnapshot,
		voided = false
	): Promise<string | undefined> {
		if (
			flow.initiator ||
			flow.givenUp ||
			flow.phase === 'active' ||
			flow.phase === 'rejected'
		)
			return undefined;
		const id = flow.terms.pendingChannelId;
		const state = this.findChannel(id)?.getFullState();
		if (state && String(state.state) !== ERRORED) return undefined;
		const funding = flow.fundingOutputs.length
			? proof.proofOutPoint(flow.fundingOutputs[0].proof).hash
			: state?.fundingTxid;
		if (!funding) {
			// The peer named no funding transaction to this side, which
			// therefore signed for none. What the engine still holds of it,
			// it drops by itself.
			if (state) return undefined;
			if (flow.phase === 'failed') return flow.error ?? 'funding failed';
			return voided || flow.phase === 'negotiated'
				? 'the engine dropped the channel open before the peer funded it'
				: undefined;
		}
		if (voided && !state)
			return 'the engine removed the channel: its funding transaction never confirmed';
		const script = flow.negotiation?.fundingScript;
		if (!script || !this.wallet.chain.transactionStatus) return undefined;
		const status = await this.wallet.chain.transactionStatus(funding, script);
		if (status === 'confirmed' && !state) this.write('funded/' + hex(id), 1);
		if (status !== 'absent') return undefined;
		return state
			? 'the peer no longer knows the channel, and its funding transaction is in neither the mempool nor the chain'
			: 'the engine no longer holds the channel, and its funding transaction is in neither the mempool nor the chain';
	}

	/**
	 * Ends an open the peer began as unfunded: for good, said once with the
	 * reason, and off the list. This wallet set nothing aside for it, so
	 * there is nothing to release. The mark is written before the flow is
	 * ended, so a stop in between is finished by the next `resume()`.
	 */
	private async endUnfunded(
		flow: lightning.FundingSnapshot,
		reason: string
	): Promise<void> {
		const id = flow.terms.pendingChannelId;
		const pending = hex(id);
		this.store.transaction((tx) => {
			const last = prefix + 'last/';
			for (const key of tx.keys(last)) {
				let seen: LastSeen | undefined;
				try {
					seen = JSON.parse(tx.get(key) ?? 'null') as LastSeen | undefined;
				} catch {
					continue;
				}
				if (seen?.pendingChannelId === pending) tx.remove(key);
			}
			tx.remove(prefix + 'funded/' + pending);
			tx.put(prefix + 'unfunded/' + pending, reason);
			tx.put(prefix + 'forgotten/' + pending, '1');
		});
		await this.funding.endUnfunded(id, reason);
		this.announce(id, { error: reason });
	}

	/**
	 * Ends what earlier proposals of a peer left behind as it proposes
	 * again: an open of its own that is over unfunded, and one the engine
	 * holds no channel for that would spend an input it now offers again,
	 * which it cannot fund twice.
	 */
	private async endStale(offered: {
		peer: Buffer;
		pendingChannelId: Buffer;
		inputProofs: readonly proof.Proof[];
	}): Promise<void> {
		const spent = (item: proof.Proof): string => {
			const outpoint = proof.proofOutPoint(item);
			return `${hex(outpoint.hash)}:${outpoint.index}`;
		};
		const again = new Set(offered.inputProofs.map(spent));
		for (const flow of this.funding.list()) {
			const id = flow.terms.pendingChannelId;
			if (
				flow.initiator ||
				flow.givenUp ||
				id.equals(offered.pendingChannelId) ||
				!flow.terms.peer.equals(offered.peer) ||
				this.read('unfunded/' + hex(id)) !== undefined
			)
				continue;
			try {
				const reason =
					!this.findChannel(id) &&
					!flow.fundingOutputs.length &&
					['receiving', 'accepted', 'negotiated'].includes(flow.phase) &&
					flow.inputProofs.some((item) => again.has(spent(item)))
						? 'the peer proposed a channel from the same inputs again'
						: await this.unfunded(flow);
				if (reason !== undefined) await this.endUnfunded(flow, reason);
			} catch (error) {
				this.options.onError?.(error);
			}
		}
	}

	/**
	 * Whether an open is past its point of no return: the engine holds, or
	 * held, the peer's signature on the first commitment, so the funding
	 * transaction may be published. What this wallet signed does not count:
	 * the peer was shown no witness. For an open the peer funds, the point
	 * is this node's signature on the peer's commitment, which the engine
	 * gives as it takes the funding. A funding this wallet signed with no
	 * flow on record to say the peer has not committed counts as past.
	 */
	private past(
		flow: lightning.FundingSnapshot | undefined,
		wallet: lightning.FundingWalletSnapshot | undefined,
		state: IChannelState | undefined
	): boolean {
		if (flow?.givenUp) return false;
		if (
			flow?.commitmentState ||
			(flow && committedPhases.includes(flow.phase)) ||
			wallet?.stage === 'confirmed' ||
			state?.remoteCommitmentSignature
		)
			return true;
		if (flow) return !flow.initiator && !!state?.fundingTxid;
		return !!wallet?.signedAnchor;
	}

	/**
	 * Makes the engine drop an open it was handed the funding transaction
	 * for, before the peer's signature arrives. True when the engine can no
	 * longer publish it, also when it holds no such open.
	 */
	private dropFromEngine(id: Buffer, peer: Buffer): boolean {
		void peer;
		const state = this.findChannel(id)?.getFullState();
		if (state?.remoteCommitmentSignature) return false;
		try {
			const outcome = abandonAssetOpen(
				this.node,
				id,
				'The asset channel opening was cancelled'
			);
			if (outcome === 'dropped' || outcome === 'unknown') return true;
			if (outcome === 'irrevocable') return false;
			// An engine without the call: only an open it was not yet handed
			// a funding transaction for can be given up.
			return !state?.fundingTxid;
		} catch (error) {
			this.options.onError?.(error);
			return false;
		}
	}

	/**
	 * Gives back what an open that ended before its point of no return had
	 * set aside. `released` when this call did. `kept`, with nothing
	 * changed, for an open past that point, and for one the engine still
	 * holds the funding transaction for and cannot be made to drop: the
	 * engine would publish it the moment the peer signs. `nothing` when
	 * there was nothing to release, or another call was releasing it.
	 */
	private async release(
		id: Buffer,
		reason: string
	): Promise<'released' | 'kept' | 'nothing'> {
		const key = hex(id);
		const running = this.releasing.get(key);
		if (running) {
			await running.catch(() => undefined);
			return 'nothing';
		}
		const stays = (): boolean =>
			this.past(
				this.flow(id),
				this.walletFlow(id),
				this.findChannel(id)?.getFullState()
			);
		const wallet = this.walletFlow(id);
		if (!wallet || wallet.stage === 'cancelled' || wallet.stage === 'confirmed')
			return 'nothing';
		if (stays()) return 'kept';
		// In this same step, with nothing awaited in between: from here on
		// no signature of the peer can reach the engine for this open.
		if (!this.dropFromEngine(id, wallet.terms.peer)) return 'kept';
		const task = this.fundingWallet.cancel(id, reason);
		this.releasing.set(key, task);
		try {
			await task;
			this.dropChange(id);
			return 'released';
		} catch (error) {
			// The peer's commitment was put on record while the cancel waited
			// its turn: the open stays.
			if (stays()) return 'kept';
			throw error;
		} finally {
			this.releasing.delete(key);
		}
	}

	/**
	 * Releases an open that ended before its point of no return, and says
	 * so, once. `because` is put on record with it where the words alone do
	 * not say which of `ASSET_OPEN_ENDED_REASONS` it is.
	 */
	private async endUncommitted(
		id: Buffer,
		error: string,
		because?: AssetOpenEndedReason
	): Promise<boolean> {
		if ((await this.release(id, error)) !== 'released') return false;
		if (because) this.write('because/' + hex(id), because);
		this.announce(id, { error });
		return true;
	}

	/**
	 * The engine's word that a peer answered a channel with an error. For an
	 * open this wallet began that the peer has not signed for, it is the
	 * peer ending its side of the open, as it does when it refuses or gives
	 * up an open it had agreed to: the open ends here too, with what it set
	 * aside released, and is not asked of the peer again. The engine's
	 * channel ID is that of the open's pending ID, or the one the engine
	 * gave the channel once it was funded.
	 */
	private readonly channelError = (said: {
		code?: unknown;
		channelId?: unknown;
		message?: unknown;
	}): void => {
		if (
			this.stopped ||
			said?.code !== 'CHANNEL_ERROR' ||
			!Buffer.isBuffer(said.channelId) ||
			typeof said.message !== 'string' ||
			!said.message.startsWith(REMOTE_ERROR)
		)
			return;
		const named = said.channelId;
		const known = this.read('channel/' + hex(named));
		const pending = this.flow(named)
			? named
			: known && /^[0-9a-f]{64}$/.test(known)
				? unhex(known)
				: undefined;
		if (!pending) return;
		const told = said.message;
		void this.peerEnded(pending, told).catch((error) =>
			this.options.onError?.(error)
		);
	};

	/** Ends an open this wallet began whose peer ended its side, before the peer signed. */
	private async peerEnded(id: Buffer, said: string): Promise<boolean> {
		const flow = this.flow(id);
		if (
			!flow?.initiator ||
			flow.givenUp ||
			flow.phase === 'rejected' ||
			flow.phase === 'failed' ||
			this.past(flow, this.walletFlow(id), this.findChannel(id)?.getFullState())
		)
			return false;
		return this.endUncommitted(id, peerEndedReason(said), 'PEER_ENDED');
	}

	private finishOutgoing(id: Buffer): Promise<Buffer> {
		const prior = this.outgoing.get(hex(id));
		if (prior) return prior;
		const task = (async (): Promise<Buffer> => {
			const channel = this.findChannel(id);
			if (!channel) return fail('the engine no longer holds the channel open');
			const current = channel.getFullState();
			if (current.channelId && current.fundingTxid) return current.channelId;
			if (this.cancelled.has(hex(id)))
				return fail(
					'the channel open was cancelled',
					BeignetLightningErrorCode.Cancelled
				);
			// Signs, and offers the peer the proofs over the transaction without
			// its witnesses. The signed transaction goes to the engine alone,
			// which publishes it once it holds the peer's signature.
			const funded = await this.fundingWallet.fund(id);
			if (!funded.signedAnchor)
				return fail('the signed funding transaction is missing');
			// On record before the transaction can leave: a backup taken from
			// here on can bring the funding's asset change back.
			this.keepChange(id);
			// A cancel that came while the wallet signed: the engine is not
			// handed the transaction.
			if (this.cancelled.has(hex(id)))
				return fail(
					'the channel open was cancelled',
					BeignetLightningErrorCode.Cancelled
				);
			// The engine is shown the transaction without a witness, with the
			// script each input spends, and keeps nothing of it: this wallet
			// publishes it once the engine says the peer has signed. There is
			// no other form: a transaction that cannot be shown that way is
			// not handed over, and the open ends.
			const shown = unsignedFunding(funded.signedAnchor, funded.psbt);
			const channelId = fundAssetChannel(this.node, {
				peerPubkey: hex(funded.terms.peer),
				temporaryChannelId: id,
				transaction: shown.transaction,
				prevoutScripts: shown.prevoutScripts,
				outputIndex: 0,
				channelData: this.channelData(this.funding.get(id))
			});
			this.store.transaction((tx) =>
				tx.put(prefix + 'channel/' + hex(channelId), hex(id))
			);
			this.announce(id);
			return channelId;
		})();
		this.outgoing.set(hex(id), task);
		void task
			.finally(() => this.outgoing.delete(hex(id)))
			.catch(() => {
				// The caller of the open receives the failure.
			});
		return task;
	}

	/**
	 * Carries every unfinished open on after a restart or a reconnection,
	 * publishes again a funding the peer committed to that has not confirmed
	 * while the engine holds its channel, ends an open the engine dropped
	 * before the peer signed, confirms the
	 * ones that have, and notes each channel's balances. One look, with no
	 * timer left running: run it when the node comes up and on each new
	 * block. It does not bring assets back: see `recovery.resume()`.
	 */
	async resume(): Promise<void> {
		this.active();
		// The conversion reverts' wallet half, with the opt-in only: a kept
		// cancel is broadcast again and its freeze ended at its depth here,
		// at each block. Not awaited, and it never rejects: it takes the
		// wallet lock per marker, which this pass must not wait on. The late
		// settle is chained after it, over the channels the listing holds,
		// and is not awaited either: its chain reads can wait. The restored
		// import is chained after the settle, as the settle is after the
		// reverts: a restored primary's engine never asks confirm again for a
		// conversion it recorded, so this pass, at node-up and at each block,
		// is what brings its owned outputs home. The re-anchor (#240) is
		// chained after it: the engine never confirms a retracted adoption
		// again, so it brings that conversion's own outputs back at the
		// candidate's new block. The closed pass (#240) is last: the engine
		// neither confirms nor reverts a release whose candidate's branch
		// closed.
		const conversions = this.options.conversions;
		if (conversions) {
			const reverting = conversions.revertPass();
			const { held, closed } = this.conversionCues();
			void reverting
				.then(() => conversions.settlePass(held))
				.then(() => conversions.importPass())
				.then(() => conversions.reanchorPass())
				.then(() => conversions.closedPass(closed))
				// What a close brought back is known after that pass.
				.then(() => this.conversionWatch?.moved());
		}
		this.seedRecovery();
		// A record that does not parse throws here. Nothing of what follows waits
		// for it, and the end of this resume says it.
		let unread: { error: unknown } | undefined;
		try {
			this.payments.reconcileReservations();
		} catch (error) {
			unread = { error };
		}
		// The conversion's prune, right after the book's own prune of this
		// resume, which its use rows follow: not chained after the passes,
		// so a hung settle never holds it. After a book quote that does not
		// parse it keeps only the use rows. It is synchronous and never throws.
		void conversions?.prunePass();
		try {
			this.settlePayments();
		} catch (error) {
			this.options.onError?.(error);
		}
		this.pruneQuotes();
		for (const info of this.payments.listChannels()) this.remember(info);
		for (const peer of new Set(
			this.funding.list().map((flow) => hex(flow.terms.peer))
		)) {
			try {
				// What went out on this connection is not sent again: a second
				// copy of a funding message is an error to tapd.
				await this.funding.resume(unhex(peer));
			} catch (error) {
				this.options.onError?.(error);
			}
		}
		for (const wallet of this.fundingWallet.list()) {
			try {
				await this.releaseDead(wallet);
			} catch (error) {
				this.options.onError?.(error);
			}
		}
		for (const flow of this.funding.list()) {
			const id = flow.terms.pendingChannelId;
			try {
				// An open the peer turned down, or that ran out, while nobody
				// waited on it: the peer signed nothing, so what it set aside
				// goes back.
				if (
					flow.initiator &&
					(flow.phase === 'rejected' || flow.phase === 'failed') &&
					(await this.endUncommitted(id, flow.error ?? `funding ${flow.phase}`))
				)
					continue;
				if (!flow.initiator) {
					// An open the peer began that is over with nothing to close
					// on chain: ended for good and off the list. One whose end
					// was put on record and not finished is finished here.
					const ended = this.read('unfunded/' + hex(id));
					if (ended !== undefined) {
						if (!flow.givenUp) await this.funding.endUnfunded(id, ended);
						continue;
					}
					const reason = await this.unfunded(flow);
					if (reason !== undefined) {
						await this.endUnfunded(flow, reason);
						continue;
					}
				}
				await this.resumeFlow(flow);
			} catch (error) {
				this.sayOnce(id, error);
			}
		}
		this.recoveryChanged();
		if (unread) throw unread.error;
	}

	/**
	 * Ends a signed funding that is proven unable to confirm, and releases
	 * what it reserved. The one proof taken: an input of the funding
	 * transaction spent by another transaction that is buried at the depth
	 * this wallet takes as final. An input spent in the mempool, or in a
	 * block not deep enough yet, proves nothing.
	 */
	private async releaseDead(
		wallet: lightning.FundingWalletSnapshot
	): Promise<boolean> {
		const id = wallet.terms.pendingChannelId;
		const chain = this.wallet.chain;
		const flow = this.flow(id);
		if (
			!wallet.signedAnchor ||
			wallet.stage === 'confirmed' ||
			flow?.phase === 'active'
		)
			return false;
		if (wallet.abandoned !== undefined) {
			// Proven before, and the release or the flow's end was cut short:
			// carried on to its end, with no second proof.
			if (wallet.stage === 'cancelled' && (!flow || flow.phase === 'failed'))
				return false;
			await this.fundingWallet.abandon(id, {
				conflict: wallet.signedAnchor,
				minConfirmations: this.depth
			});
			this.announce(id, { error: wallet.abandoned });
			return true;
		}
		if (!chain.spender || wallet.stage === 'cancelled') return false;
		const funding = proof.txid(wallet.signedAnchor);
		const tip = await chain.currentHeight();
		for (const input of wallet.signedAnchor.txIn) {
			const found = await chain.spender(input.prevOut);
			if (!found) continue;
			const other = proof.txid(found.transaction);
			// Spent by the funding transaction itself: it is on its way.
			if (other.equals(funding)) return false;
			if (found.height <= 0 || tip - found.height + 1 < this.depth) continue;
			const reason = `the funding transaction cannot confirm: its input ${displayTxid(
				input.prevOut.hash
			)}:${input.prevOut.index} was spent by ${displayTxid(other)}`;
			// The wallet checks the proof against the chain again itself.
			await this.fundingWallet.abandon(id, {
				conflict: found.transaction,
				minConfirmations: this.depth,
				reason
			});
			try {
				// The input the other transaction took is found spent here.
				await this.wallet.freighter.reconcile();
			} catch (error) {
				this.options.onError?.(error);
			}
			this.dropChange(id);
			this.announce(id, { error: reason });
			return true;
		}
		return false;
	}

	/**
	 * Settles what a funding left reserved in the on-chain records when its
	 * flow is not on record, as after a restore from a backup, which carries
	 * no flows. Run it after a restore, and again later for what it kept. A
	 * reservation whose flow this wallet still has is left to that flow.
	 *
	 * The chain alone decides. Anchors nothing has spent are released.
	 * Anchors spent by the funding transaction on record for the channel,
	 * buried at the depth the wallet takes as final, are marked spent: the
	 * units are in the channel, which `channels()` lists as not held by the
	 * engine. Anything else stays reserved, with the reason in the report.
	 */
	async settleFundingReservations(): Promise<AssetReservationReport[]> {
		this.active();
		const owners = new Set<string>();
		for (const record of await this.wallet.stores.assets.listAssets({
			unspentOnly: true
		}))
			if (record.reservedBy && /^funding:[0-9a-f]{64}$/.test(record.reservedBy))
				owners.add(record.reservedBy);
		const flows = new Set(
			this.fundingWallet.list().map((flow) => hex(flow.terms.pendingChannelId))
		);
		const reports: AssetReservationReport[] = [];
		for (const owner of owners) {
			const id = owner.slice('funding:'.length);
			if (flows.has(id)) continue;
			reports.push(
				await this.wallet.lock(owner, () => this.settleReservation(owner, id))
			);
		}
		return reports;
	}

	private async settleReservation(
		owner: string,
		id: string
	): Promise<AssetReservationReport> {
		const { stores, chain, lock } = this.wallet;
		const records = (
			await stores.assets.listAssets({ unspentOnly: true })
		).filter((record) => record.reservedBy === owner);
		const sums = new Map<string, bigint>();
		for (const record of records)
			sums.set(
				record.assetId,
				(sums.get(record.assetId) ?? 0n) + BigInt(record.amount)
			);
		const assets = [...sums].map(([assetId, amount]) => ({
			assetId: unhex(assetId),
			amount
		}));
		// The channel on record for this open, if a look at it was ever kept.
		const scope = prefix + 'last/';
		let channelId: string | undefined;
		let seen: LastSeen | undefined;
		for (const key of this.store.transaction((tx) => tx.keys(scope))) {
			const row = this.row<LastSeen>('last/' + key.slice(scope.length));
			if (row?.version === 1 && row.pendingChannelId === id) {
				seen = row;
				channelId = key.slice(scope.length);
			}
		}
		// The funding transaction this open signed, when a record of it was
		// kept: the channel as it was last seen, or what rebuilds its change.
		const changeKey = 'funding-change/' + id;
		const signedTxid = (): string | undefined =>
			seen?.fundingTxid ??
			this.row<lightning.FundingChangeRecord>(changeKey)?.fundingTxid;
		const report = (
			outcome: AssetReservationReport['outcome'],
			more: Partial<AssetReservationReport> = {}
		): AssetReservationReport => ({
			reservation: owner,
			pendingChannelId: unhex(id),
			outcome,
			assets,
			...(channelId ? { channelId: unhex(channelId) } : {}),
			...(signedTxid() ? { fundingTxid: signedTxid() } : {}),
			...more
		});
		const kept = (reason: string): AssetReservationReport =>
			report('kept', { reason });
		if (!records.length) return report('released');
		if (!chain.spender)
			return kept('the chain cannot say what spent an anchor');
		const spenders: (
			{ transaction: proof.MsgTx; height: number } | undefined
		)[] = [];
		for (const anchor of new Set(records.map((item) => item.anchorOutPoint))) {
			const [created, index] = anchor.split(':');
			spenders.push(
				await chain.spender({
					hash: Buffer.from(created, 'hex').reverse(),
					index: Number(index)
				})
			);
		}
		const change = this.row<lightning.FundingChangeRecord>(changeKey);
		const fundingTxid = signedTxid();
		const release = async (
			more: Partial<AssetReservationReport> = {}
		): Promise<AssetReservationReport> => {
			await lock('wallet', () => stores.assets.releaseAssets!(owner));
			this.store.transaction((tx) => tx.remove(prefix + changeKey));
			return report('released', more);
		};
		const idOf = (item: { transaction: proof.MsgTx }): string =>
			displayTxid(proof.txid(item.transaction));
		if (!fundingTxid) {
			// No funding transaction was ever signed as far as the records
			// say, so nothing is out that could spend the anchors.
			if (spenders.every((item) => !item)) return release();
			return kept(
				`its anchors were spent by ${[
					...new Set(
						spenders.filter((item) => !!item).map((item) => idOf(item!))
					)
				].join(', ')}, and no funding transaction is on record for this open`
			);
		}
		const tip = await chain.currentHeight();
		const buried = (item: { height: number }): boolean =>
			item.height > 0 && tip - item.height + 1 >= this.depth;
		// The one proof that a signed funding cannot confirm, the same that
		// ends a flow: an input spent by another transaction, buried.
		const conflicts = spenders.filter(
			(item): item is { transaction: proof.MsgTx; height: number } =>
				!!item && idOf(item) !== fundingTxid
		);
		const dead = conflicts.find(buried);
		const proven = (item: { transaction: proof.MsgTx }): Promise<boolean> =>
			isProven(chain, item.transaction, this.depth);
		// Chain data that cannot be: the funding transaction took one anchor
		// and another transaction took another. Nothing is concluded from it.
		if (conflicts.length && conflicts.length < spenders.filter(Boolean).length)
			return kept('its anchors were not all spent by one transaction');
		if (dead && (await proven(dead))) {
			const reason = `the funding transaction ${fundingTxid} cannot confirm: an input of it was spent by ${idOf(dead)}`;
			const released = await release({ reason, fundingTxid });
			try {
				// The anchor the other transaction took is found spent here.
				await this.wallet.freighter.reconcile();
			} catch (error) {
				this.options.onError?.(error);
			}
			return released;
		}
		if (conflicts.length)
			return kept(
				`an anchor was spent by ${idOf(conflicts[0])}, which is not the funding transaction on record and is not buried deep enough yet: look again later`
			);
		if (spenders.every((item) => !item))
			return kept(
				`the funding transaction ${fundingTxid} is signed and may still confirm: nothing has spent its inputs`
			);
		if (spenders.some((item) => !item))
			return kept('its anchors were not all spent by one transaction');
		const height = Math.min(...spenders.map((item) => item!.height));
		if (!buried({ height }) || !(await proven(spenders[0]!)))
			return kept(
				'the funding transaction is not buried deep enough yet: look again later'
			);
		// What went into the funding transaction and not into the channel:
		// change, and assets that only shared an anchor with what was funded.
		const funded = new Map(
			(seen?.assets ?? []).map((item) => [item.assetId, BigInt(item.amount)])
		);
		const left = seen
			? assets
					.map((item) => ({
						assetId: item.assetId,
						amount: item.amount - (funded.get(hex(item.assetId)) ?? 0n)
					}))
					.filter((item) => item.amount > 0n)
			: [];
		if (change) {
			// Every input spent, every output of the wallet's stored with its
			// proof, and the reservation cleared, in one write.
			try {
				await this.fundingWallet.restoreTransition(
					change,
					spenders[0]!.transaction,
					this.depth
				);
			} catch (error) {
				return kept(
					`the outputs of the funding transaction could not be brought back: ${message(error)}`
				);
			}
			this.store.transaction((tx) => tx.remove(prefix + changeKey));
			return report('moved', {
				fundingTxid,
				changeRestored: true,
				...(left.length ? { change: left } : {})
			});
		}
		// Every input spent and the reservation cleared, in one write.
		const moved = await lock('wallet', () =>
			stores.commitAssetTransition!({
				reservationId: owner,
				inputs: records,
				outputs: []
			})
		);
		if (!moved)
			return kept(
				'the on-chain records could not be marked spent: they changed, or an anchor holds a record this reservation does not cover'
			);
		return report('moved', {
			changeRestored: false,
			...(left.length ? { change: left } : {})
		});
	}

	/**
	 * The way out for an open whose funding transaction will not confirm:
	 * publishes a transaction that spends Bitcoin inputs of the funding
	 * transaction back to this wallet at `feeRate`, so that the two
	 * conflict. Nothing is released by this call. Whichever of the two is
	 * buried decides: once the conflicting spend is `confirmationDepth`
	 * deep, `resume()` holds the proof that the funding cannot confirm,
	 * ends the open as failed and releases what it reserved; if the funding
	 * transaction confirms instead, the open carries on as if this had
	 * never been called.
	 *
	 * Refused while the funding transaction is confirmed, for an open this
	 * wallet did not fund or has not signed, and for an open that ended. A
	 * node that already has the funding transaction takes the spend only as
	 * a replacement, so `feeRate` must then be above the funding's own.
	 *
	 * The spend is made of the coins the funding set aside, which are
	 * native witness coins, and of nothing else. When they do not hold the
	 * fee at `feeRate`, the refusal is `ERR_BEIGNET_LN_FUNDING_INPUTS` and
	 * its `details` are `{ eligibleSatoshis, neededSatoshis, otherSatoshis }`
	 * as for a funding: what those coins hold, and about what the spend
	 * needs. Nothing is published and nothing is released.
	 */
	async reclaimFundingInputs(params: {
		pendingChannelId: Buffer;
		feeRate: number;
	}): Promise<{ txid: Buffer; transaction: proof.MsgTx; feeSat: bigint }> {
		this.active();
		const id = params.pendingChannelId;
		const refused = (text: string): never =>
			fail(text, BeignetLightningErrorCode.Funding);
		const wallet = this.walletFlow(id);
		if (!wallet)
			return fail(
				'no channel open of this wallet has this pending channel ID',
				BeignetLightningErrorCode.UnknownChannel
			);
		const signed = wallet.signedAnchor;
		if (!signed)
			return refused(
				'the funding transaction is not signed: cancelChannel gives the open up'
			);
		if (wallet.abandoned !== undefined || wallet.stage === 'cancelled')
			return refused('the open has ended, and its inputs are released');
		const confirmed = (): never =>
			refused('the funding transaction is confirmed: the channel is open');
		if (wallet.stage === 'confirmed' || this.flow(id)?.phase === 'active')
			return confirmed();
		const funding = proof.txid(signed);
		const { chain, anchor } = this.wallet;
		if (chain.spender)
			for (const input of signed.txIn) {
				const found = await chain.spender(input.prevOut);
				if (
					found &&
					found.height > 0 &&
					proof.txid(found.transaction).equals(funding)
				)
					return confirmed();
			}
		if (!anchor.reclaimFunding)
			return refused(
				'the Bitcoin wallet cannot spend the inputs of a funding transaction back'
			);
		const made = await anchor.reclaimFunding(
			`funding:${hex(id)}`,
			params.feeRate
		);
		const inputs = new Set(
			signed.txIn.map(
				(input) => `${hex(input.prevOut.hash)}:${input.prevOut.index}`
			)
		);
		// Checked before it is published: it is the conflict it is meant to be.
		if (
			!made.transaction.txIn.some((input) =>
				inputs.has(`${hex(input.prevOut.hash)}:${input.prevOut.index}`)
			)
		)
			return refused(
				'the transaction the wallet made spends no input of the funding transaction'
			);
		await anchor.broadcast(made.transaction);
		return {
			txid: proof.txid(made.transaction),
			transaction: made.transaction,
			feeSat: made.fee
		};
	}

	private async resumeFlow(flow: lightning.FundingSnapshot): Promise<void> {
		const id = flow.terms.pendingChannelId;
		// Given up as unable to confirm: nothing of it is carried on.
		if (flow.initiator && this.walletFlow(id)?.abandoned !== undefined) return;
		const channel = this.findChannel(id);
		if (!channel) {
			const wallet = flow.initiator ? this.walletFlow(id) : undefined;
			if (flow.phase !== 'active' && this.past(flow, wallet, undefined))
				// The funding transaction may be out. Nothing is released, and
				// `channels()` lists the open as missing. With no channel in the
				// engine nothing is published from here either: a funding that
				// confirms without the channel it funds could not be spent.
				return fail(
					'a funding the peer committed to has no channel in the engine'
				);
			if (
				flow.initiator &&
				!flow.givenUp &&
				['negotiated', 'funding-created'].includes(flow.phase)
			) {
				// The engine dropped the open before the peer signed, and the
				// keys it was negotiated under went with it. Nothing left this
				// wallet that anyone could publish.
				await this.endUncommitted(
					id,
					'the engine dropped the channel open before the peer signed',
					'INTERRUPTED_BEFORE_SIGNED'
				);
				return;
			}
			if (!flow.initiator || flow.phase !== 'accepted') return;
			if (!wallet || wallet.stage === 'cancelled') return;
			const push = this.read('push/' + hex(id));
			if (push === undefined)
				return fail('the push amount of the pending channel is missing');
			if (!this.connected(flow.terms.peer)) return;
			await this.fundingWallet.prepare({
				terms: wallet.terms,
				feeRate: wallet.feeRate,
				fundingSatoshis: wallet.fundingSatoshis,
				...(wallet.maxFee === undefined ? {} : { maxFee: wallet.maxFee })
			});
			if (!this.findChannel(id))
				this.node.openAuxiliaryChannel(
					hex(flow.terms.peer),
					wallet.fundingSatoshis,
					this.fundingDescriptor(flow),
					BigInt(push)
				);
			return;
		}
		const state = channel.getFullState();
		// The engine holds the open as failed and the peer never signed: the
		// peer answered it with an error, which this look may be the first
		// to see. Nothing of it will be published, so it ends here.
		if (
			flow.initiator &&
			String(state.state) === ERRORED &&
			(await this.peerEnded(id, 'the engine holds the channel as failed'))
		)
			return;
		if (
			flow.phase === 'active' &&
			state.fundingTxid &&
			flow.fundingOutputs.length &&
			!proof
				.proofOutPoint(flow.fundingOutputs[0].proof)
				.hash.equals(state.fundingTxid)
		)
			return;
		if (
			flow.initiator &&
			!flow.givenUp &&
			['negotiated', 'funding-created'].includes(flow.phase) &&
			!state.fundingTxid
		)
			void this.finishOutgoing(id).catch((error) =>
				this.options.onError?.(error)
			);
		if (flow.givenUp && state.fundingTxid && state.remoteCommitmentSignature)
			return fail(
				'the engine holds a commitment for a funding that was given up'
			);
		// The controller holds the funding confirmed, and this wallet's books
		// do not: a confirmation stopped between the two, as one before the
		// books were written ahead of the controller could.
		const unbooked =
			flow.phase === 'active' &&
			flow.initiator &&
			this.walletFlow(id)?.stage === 'offered';
		if (
			state.channelId &&
			state.fundingTxid &&
			state.remoteCommitmentSignature &&
			flow.fundingOutputs.length &&
			(flow.phase !== 'active' || unbooked)
		) {
			// The peer committed, the engine holds the channel, and the funding
			// is not confirmed yet: the same bytes go out again, so a funding
			// the node never got out is not left.
			if (flow.initiator && !unbooked)
				await this.rebroadcastFunding(id).catch((error) =>
					this.unpublished(id, error)
				);
			void this.confirmChannel(id).catch((error) =>
				this.options.onError?.(error)
			);
		}
	}

	/**
	 * Waits for the funding of a channel to confirm, then stores its proofs:
	 * the wallet's own record of what it spent, the provenance of the funded
	 * assets, and what recovery needs after a close.
	 */
	confirmChannel(id: Buffer): Promise<void> {
		this.active();
		const existing = this.confirming.get(hex(id));
		if (existing) return existing;
		const task = this.confirmFunding(id);
		this.confirming.set(hex(id), task);
		void task
			.finally(() => this.confirming.delete(hex(id)))
			.catch(() => {
				// The caller receives the failure.
			});
		return task;
	}

	/** Stores the peer's first commitment with the flow, once the engine holds it. */
	private async markCommitted(
		id: Buffer,
		state: IChannelState | undefined
	): Promise<void> {
		if (
			this.funding.get(id).commitmentState ||
			!state?.channelId ||
			!state.fundingTxid ||
			!state.remoteCommitmentSignature
		)
			return;
		await this.funding.markPeerCommitted(id, {
			anchorTxId: state.fundingTxid,
			commitmentState: Buffer.from(
				JSON.stringify(
					native.storage.serializeChannelState(
						state as unknown as native.channel.IChannelState
					)
				)
			)
		});
	}

	private async confirmFunding(id: Buffer): Promise<void> {
		const flow = this.funding.get(id),
			state = this.findChannel(id)?.getFullState();
		if (
			!state?.channelId ||
			!state.fundingTxid ||
			!state.remoteCommitmentSignature
		)
			return fail('the peer has not signed the first commitment yet');
		const channelId = state.channelId;
		await this.markCommitted(id, state);
		this.registerDestination(id, channelId);
		if (flow.initiator) {
			await this.fundingWallet.confirm(id);
			// The change is in the on-chain records now.
			this.dropChange(id);
		}
		await confirmAssetFunding({
			chain: this.wallet.chain,
			verification: this.verification(
				this.funding.provenance(id),
				this.funding.groupProvenance(id)
			),
			controller: this.funding,
			pendingChannelId: id,
			channelId,
			freighter: this.wallet.freighter,
			recovery: this.recoveryService
		});
		this.announce(id);
	}

	/**
	 * Whether the funding transaction of an open is still to be published.
	 * One of an earlier version, which opens a channel of the older proof
	 * format, is not from the split tree activation height on: refused while
	 * every anchor it spends is unspent, so that it is in no block and not
	 * in the mempool, and followed without another broadcast once one is
	 * spent.
	 */
	private async publishes(flow: lightning.FundingSnapshot): Promise<boolean> {
		const { chain, freighter } = this.wallet;
		if (
			flow.terms.splitTree === freighter.splitTree ||
			!(await proof.appliesToNextBlock(
				freighter.verifierContext().splitTreeActivationHeight,
				chain
			))
		)
			return true;
		const id = flow.terms.pendingChannelId;
		for (const { inputs } of this.walletFlow(id)?.packets ?? [])
			for (const { prevId, anchor } of inputs)
				if (!(await chain.isAnchorUnspent(prevId.outPoint, anchor.pkScript)))
					return false;
		throw new TapError(
			vm.VmErrorCode.SplitTreeV1Required,
			'the open was begun by an earlier version, its funding transaction is not out, and units would be lost with it now: take its inputs back (reclaimFundingInputs) and open the channel again'
		);
	}

	/**
	 * Publishes the signed funding transaction of an open again, and resolves
	 * to its ID. Allowed only once the peer's signature on the first
	 * commitment is held, and only while the engine holds the channel:
	 * without either, the funds of a confirmed funding could not be taken
	 * back out. The bytes are the ones first signed.
	 *
	 * The funding of a channel of the older proof format
	 * (`AssetChannelView.oldFormat`) that is not out is refused with
	 * `ERR_VM_SPLIT_TREE_V1_REQUIRED` where the network requires the newer
	 * one: `reclaimFundingInputs` ends that open.
	 */
	async rebroadcastFunding(pendingChannelId: Buffer): Promise<string> {
		this.active();
		const flow = this.flow(pendingChannelId);
		if (!flow)
			return fail(
				'no channel open is on record under this ID',
				BeignetLightningErrorCode.UnknownChannel
			);
		const channel = this.findChannel(pendingChannelId);
		if (!channel)
			fail(
				'the engine holds no channel for this funding, so it is not published'
			);
		await this.markCommitted(pendingChannelId, channel?.getFullState());
		const publishes = await this.publishes(flow);
		let txid = '';
		// Refused by the controller unless the peer's commitment is stored.
		await this.funding.broadcast(pendingChannelId, async (transaction) => {
			txid = displayTxid(proof.txid(transaction));
			if (publishes) await this.wallet.anchor.broadcast(transaction);
		});
		return txid;
	}

	/**
	 * Gives an open up and releases what it had set aside. Resolves to true
	 * when nothing is left of it, also for an ID never seen.
	 *
	 * An open can be given up until its point of no return: the engine
	 * holding the peer's signature on the first commitment. What this wallet
	 * signed before that binds nothing, since the peer was shown no witness.
	 * Resolves to false, with the open left as it is, once that point is
	 * passed, and while the engine holds the funding transaction and cannot
	 * be made to drop the open (an engine without
	 * `abandonAuxiliaryOpen`): it would publish the moment the peer
	 * signs. Such an open can be given up once the engine has dropped it.
	 *
	 * An `openChannel` still running under the ID stops at its next step and
	 * rejects with `ERR_BEIGNET_LN_CANCELLED`. The ID is spent: open again
	 * under a new one.
	 */
	async cancelChannel(pendingChannelId: Buffer): Promise<boolean> {
		this.active();
		const key = hex(pendingChannelId);
		const wallet = this.walletFlow(pendingChannelId);
		const flow = this.flow(pendingChannelId);
		const stays = (): boolean =>
			this.past(
				this.flow(pendingChannelId),
				this.walletFlow(pendingChannelId),
				this.findChannel(pendingChannelId)?.getFullState()
			);
		if (stays()) return false;
		const had = this.cancelled.has(key);
		// Set before anything is awaited, so the open is not handed to the
		// engine past it.
		this.cancelled.add(key);
		let outcome: 'released' | 'kept' | 'nothing';
		try {
			outcome = await this.release(pendingChannelId, CANCELLED);
		} catch (error) {
			if (!had) this.cancelled.delete(key);
			throw error;
		}
		if (outcome === 'kept') {
			// The open stays, and is followed like any other.
			if (!had) this.cancelled.delete(key);
			this.watch(pendingChannelId);
			return false;
		}
		const current = this.flow(pendingChannelId);
		try {
			// An open the peer began is turned down to the peer while it still
			// waits for an answer, and ended here otherwise.
			if (
				current &&
				!current.initiator &&
				['receiving', 'awaiting-ack'].includes(current.phase)
			)
				await this.funding.reject(pendingChannelId, CANCELLED);
			else if (current && !current.givenUp)
				await this.funding.giveUp(pendingChannelId, CANCELLED);
		} catch (error) {
			// The inputs are released either way; the flow runs out by itself.
			this.options.onError?.(error);
		}
		if (wallet || flow) this.announce(pendingChannelId, { phase: 'cancelled' });
		return true;
	}

	/**
	 * Why an open that is over ended: the one way a signed funding ends,
	 * a cancel, the words the controller and this service end an open with,
	 * and what was put on record beside other words. Of an open that is
	 * not over, nothing.
	 */
	private endedBecause(
		flow: lightning.FundingSnapshot,
		wallet: lightning.FundingWalletSnapshot | undefined,
		past: boolean
	): { reasonCode?: AssetOpenEndedReason } {
		const phase = this.phaseOf(flow, wallet, past);
		if (wallet?.abandoned !== undefined)
			return { reasonCode: 'FUNDING_CONFLICT' };
		if (phase === 'cancelled') return { reasonCode: 'CANCELLED' };
		if (past || (phase !== 'rejected' && phase !== 'failed')) return {};
		const fixed = flow.error === undefined ? undefined : endedBy[flow.error];
		if (fixed) return { reasonCode: fixed };
		const marked = this.row<string>(
			'because/' + hex(flow.terms.pendingChannelId)
		);
		if ((ASSET_OPEN_ENDED_REASONS as readonly unknown[]).includes(marked))
			return { reasonCode: marked as AssetOpenEndedReason };
		// Other words than those are the controller's: a funding message of
		// the peer it could not take, or, from an earlier version of this
		// service, a step of this wallet's own that failed.
		if (flow.phase === 'rejected')
			return { reasonCode: flow.initiator ? 'PEER_REFUSED' : 'POLICY_REFUSED' };
		return {
			reasonCode:
				flow.initiator && flow.givenUp ? 'FUNDING_FAILED' : 'FUNDING_INVALID'
		};
	}

	/**
	 * The phase a flow is listed under. An open past its point of no return
	 * is never listed as failed: it shows the furthest phase its records
	 * prove. One the host gave up is `cancelled`, whatever phase it was in.
	 */
	private phaseOf(
		flow: lightning.FundingSnapshot,
		wallet: lightning.FundingWalletSnapshot | undefined,
		past: boolean
	): AssetChannelView['phase'] {
		// Proven unable to confirm and given up: the one way a signed
		// funding ends.
		if (wallet?.abandoned !== undefined) return 'failed';
		const over = flow.phase === 'failed' || flow.phase === 'rejected';
		if (past)
			return !over
				? flow.phase
				: flow.commitmentState
					? 'committed'
					: 'funding-created';
		if (flow.givenUp && flow.error === CANCELLED) return 'cancelled';
		return !over &&
			(wallet?.stage === 'cancelled' ||
				this.cancelled.has(hex(flow.terms.pendingChannelId)))
			? 'cancelled'
			: flow.phase;
	}

	/**
	 * Where a channel's assets stand once a close has begun: `pending` from
	 * the moment a close is asked for or seen, until everything of this
	 * wallet's is back, and `complete` at once for a closed channel that
	 * held nothing of it. `none` only while no close has begun.
	 */
	private recoveryOf(
		status: 'pending' | 'complete' | undefined,
		state: string | undefined,
		local: bigint,
		channelId?: Buffer
	): AssetChannelView['recovery'] {
		if (status) return status;
		const asked = !!channelId && this.closing.has(hex(channelId));
		if (!asked && (state === undefined || !closingStates.includes(state)))
			return 'none';
		return (state === CLOSED || state === FORCE_CLOSED) && local === 0n
			? 'complete'
			: 'pending';
	}

	/** Notes where recovery stands before anything changes it, once. */
	private seedRecovery(): void {
		if (!this.recoveryKnown) this.recoveryChanged(false);
	}

	/** Says each change of a channel's recovery status since the last look. */
	private recoveryChanged(announce = true): void {
		try {
			const known = this.recoveryKnown;
			const next = new Map<string, AssetChannelView['recovery']>();
			for (const view of this.channels())
				if (view.channelId) next.set(hex(view.channelId), view.recovery);
			this.recoveryKnown = next;
			if (!announce || !known) return;
			for (const [id, status] of next)
				if (status !== 'none' && known.get(id) !== status)
					this.emit({ type: 'recovery', channelId: unhex(id), status });
		} catch (error) {
			this.options.onError?.(error);
		}
	}

	/**
	 * The most one payment can send and can receive of each asset, over
	 * open channels whose peer is connected, less what payments under way
	 * have set aside: to send, what the channels of the best peer hold
	 * together, each with a slot and a carrier for one more HTLC, since a
	 * payment may go in parts over the channels of one peer; to receive,
	 * the best single channel. What the asset's reconnecting channels would
	 * add to each, counted the same way, is in `pendingSend` and
	 * `pendingReceive`: an asset whose channels are all reconnecting has an
	 * entry that names no channel and no peer.
	 */
	paymentLimits(): AssetPaymentLimit[] {
		this.active();
		const connected = this.connectedPeers();
		const limits = new Map<string, AssetPaymentLimit>();
		/**
		 * By asset, then by peer: what its usable channels hold to send, and
		 * its fullest, and what its reconnecting channels would add.
		 */
		const sending = new Map<
			string,
			Map<
				string,
				{ units: bigint; pending: bigint; fullest: bigint; channelId?: Buffer }
			>
		>();
		/** By asset: the most one reconnecting channel would receive. */
		const receiving = new Map<string, bigint>();
		for (const info of this.payments.paymentChannels()) {
			const readiness = this.readiness(info, connected);
			if (!readiness) continue;
			const named = this.assetOf(info);
			if (!named) continue;
			const name = named.groupKey
				? `group:${hex(named.groupKey)}`
				: `asset:${hex(named.assetId!)}`;
			const limit: AssetPaymentLimit = limits.get(name) ?? {
				...(named.groupKey
					? { groupKey: Buffer.from(named.groupKey) }
					: { assetId: Buffer.from(named.assetId!) }),
				maxSend: 0n,
				maxReceive: 0n,
				pendingSend: 0n,
				pendingReceive: 0n
			};
			const send = this.payments.sendableUnits(info);
			const peers = sending.get(name) ?? new Map();
			const peer = peers.get(info.peerPubkey) ?? {
				units: 0n,
				pending: 0n,
				fullest: 0n
			};
			if (readiness === 'usable') {
				peer.units += send;
				if (send > peer.fullest) {
					peer.fullest = send;
					peer.channelId = Buffer.from(info.channelId);
				}
				if (info.remoteAssetBalance > limit.maxReceive) {
					limit.maxReceive = info.remoteAssetBalance;
					limit.receiveChannelId = Buffer.from(info.channelId);
				}
			} else {
				peer.pending += send;
				if (info.remoteAssetBalance > (receiving.get(name) ?? 0n))
					receiving.set(name, info.remoteAssetBalance);
			}
			peers.set(info.peerPubkey, peer);
			sending.set(name, peers);
			limits.set(name, limit);
		}
		for (const [name, peers] of sending) {
			const limit = limits.get(name)!;
			for (const [peer, held] of peers)
				if (held.units > limit.maxSend) {
					limit.maxSend = held.units;
					limit.sendChannelId = held.channelId;
					limit.sendPeer = unhex(peer);
				}
			for (const held of peers.values())
				if (held.units + held.pending - limit.maxSend > limit.pendingSend)
					limit.pendingSend = held.units + held.pending - limit.maxSend;
			const receive = receiving.get(name) ?? 0n;
			if (receive > limit.maxReceive)
				limit.pendingReceive = receive - limit.maxReceive;
		}
		return [...limits.values()];
	}

	/** How many units a single payment can send over this channel now. */
	sendableUnits(channelId: Buffer): bigint {
		this.active();
		const info = this.payments.paymentInfo(channelId);
		return info && info.state === NORMAL
			? this.payments.sendableUnits(info)
			: 0n;
	}

	/** Notes what a channel looks like now, for the list once the engine drops it. */
	private remember(info: IAuxiliaryChannelInfo): void {
		const pending = info.temporaryChannelId;
		const flow = this.flow(pending);
		const state = this.node.getRawChannel(info.channelId)?.getFullState();
		// An open the peer has not signed is no channel yet: were the engine
		// to drop it, nothing of it would be owed a place in the list. Nor
		// is what the engine still holds of an open that ended as unfunded.
		if (state && !state.remoteCommitmentSignature) return;
		if (this.read('unfunded/' + hex(pending)) !== undefined) return;
		const data = decodeAssetFunding(info.channelData).channel;
		const seen: LastSeen = {
			version: 1,
			pendingChannelId: hex(pending),
			peer: info.peerPubkey,
			initiator:
				flow?.initiator ??
				(state as { isInitiator?: boolean } | undefined)?.isInitiator ??
				false,
			fundingSatoshis: (state?.fundingSatoshis ?? 0n).toString(),
			...(state
				? {
						reserveSatoshis: state.localConfig.channelReserveSatoshis.toString()
					}
				: {}),
			...(state?.fundingTxid
				? { fundingTxid: displayTxid(state.fundingTxid) }
				: {}),
			assets: liveBalances(data.fundedAssets, info, state).map((item) => ({
				assetId: hex(item.assetId),
				amount: item.amount.toString(),
				...(data.fundedAssets.length > 1 &&
				item.local !== undefined &&
				item.remote !== undefined
					? { local: item.local.toString(), remote: item.remote.toString() }
					: {})
			})),
			...(data.groupKey ? { groupKey: hex(data.groupKey) } : {}),
			decimalDisplay: data.decimalDisplay,
			local: info.localAssetBalance.toString(),
			remote: info.remoteAssetBalance.toString(),
			state: String(info.state)
		};
		this.write('last/' + hex(info.channelId), seen);
	}

	/**
	 * What a channel is named by in the limits: its group, else its first
	 * asset ID. None for a channel with no asset, such as one of the profile
	 * whose ledger cannot be read.
	 */
	private assetOf(
		info: PaymentChannelInfo
	): { groupKey?: Buffer; assetId?: Buffer } | undefined {
		if (info.kind === 'profile') {
			const view = this.payments.profileReadOf(info)?.view;
			if (!payableView(view) || !view.issuances.length) return undefined;
			return view.groupKey
				? { groupKey: view.groupKey }
				: { assetId: view.issuances[0] };
		}
		const data = decodeAssetFunding(info.channelData).channel;
		const first = data.fundedAssets[0];
		if (!first) return undefined;
		return data.groupKey
			? { groupKey: data.groupKey }
			: { assetId: first.assetId };
	}

	/**
	 * The row of a channel of the private splice profile: open and held,
	 * its funding the root's, and its units by issuance from its ledger,
	 * this side's free units and the peer's. The dual opening keeps no flow
	 * of the overlay's, so it has no open phase or funding records. One
	 * whose ledger cannot be read shows no assets and no units. Its decimal
	 * display is the issuance's meta's where the current era's proposals
	 * hold it, else 0. A converted channel's row is its current era's, with
	 * the view's `converted` and, until it is closed, `held`; a held one's
	 * payment balances are 0, as are those of a channel the engine holds for
	 * a conversion.
	 */
	private profileRow(
		info: PaymentProfileInfo,
		status: 'pending' | 'complete' | undefined,
		waiting: { recoveryWaitsUntil?: number }
	): AssetChannelView {
		const read = this.payments.profileReadOf(info);
		const view = read && !read.view.unreadable ? read.view : undefined;
		const root = view?.fundings[0];
		// The engine lists a channel it holds as ERRORED, and one that closed
		// since as closed. Its word for the hold comes before the era's.
		const channel = hex(info.channelId);
		const hold =
			(this.options.conversions && String(info.state) === ERRORED
				? conversionHold(
						this.store,
						channel,
						listedChannel(this.node, info.channelId)?.conversion
					)
				: undefined) ??
			(read?.view.held
				? (recordedHold(this.store, channel) ?? 'reorganization')
				: undefined);
		const remote = (id: Buffer): bigint =>
			view?.peer.find((item) => item.assetId.equals(id))?.units ?? 0n;
		// The funding amount of an issuance, as an overlay row gives it: the
		// root funding's units of it on both sides and in its HTLCs, which no
		// payment moves.
		const funded = (id: Buffer): bigint => {
			let units = 0n;
			for (const balance of root?.balances ?? [])
				if (balance.assetId.equals(id)) units += balance.local + balance.peer;
			for (const htlc of root?.htlcs ?? [])
				for (const item of htlc.allocations)
					if (item.assetId.equals(id)) units += item.units;
			return units;
		};
		return {
			pendingChannelId: Buffer.from(info.temporaryChannelId),
			channelId: Buffer.from(info.channelId),
			peer: unhex(info.peerPubkey),
			initiator: read?.view.initiator ?? false,
			phase: 'active',
			engine: 'held',
			signed: true,
			committed: true,
			confirmed: true,
			// The txid as the funding's own `getId()` gives it, in display order.
			...(root ? { fundingTxid: root.outpoint.split(':')[0] } : {}),
			state: String(info.state),
			fundingSatoshis: read?.rootSatoshis ?? 0n,
			assets: (view?.free ?? []).map((item) => ({
				assetId: Buffer.from(item.assetId),
				amount: funded(item.assetId),
				local: item.units,
				remote: remote(item.assetId)
			})),
			...(view?.groupKey ? { groupKey: Buffer.from(view.groupKey) } : {}),
			decimalDisplay: view?.issuances.length
				? this.profileDecimals(info.channelId, view.issuances[0])
				: 0,
			// The current era's, a conversion's included, with its flags: a
			// held era's units are listed, and its payment balances are 0
			// (`payableView`).
			...(read?.view.converted ? { converted: true as const } : {}),
			...(hold && info.state !== CLOSED && info.state !== FORCE_CLOSED
				? { held: true as const, hold }
				: {}),
			localAssetBalance: hold ? 0n : info.localAssetBalance,
			remoteAssetBalance: hold ? 0n : info.remoteAssetBalance,
			reserved: view && info.state === NORMAL ? this.reserved(info) : 0n,
			...(info.state === NORMAL ? this.bitcoinOf(info) : {}),
			...(typeof info.undeliveredOutcomes === 'number' &&
			info.undeliveredOutcomes > 0
				? { undeliveredOutcomes: info.undeliveredOutcomes }
				: {}),
			...(this.payments.oldFormat(info) ? { oldFormat: true as const } : {}),
			// A converted or held channel's payment balance is 0, but the units
			// its row lists are this side's: a close of it is over only once
			// they are back. Any other view's free units are its payment
			// balance. After a force close the units of an HTLC can still come
			// to this side, by its timeout or by a preimage: a side with no
			// free units is not over while one is out (#256).
			recovery: this.recoveryOf(
				status,
				String(info.state),
				(view
					? view.free.reduce((total, item) => total + item.units, 0n)
					: info.localAssetBalance) +
					(info.state === FORCE_CLOSED
						? [
								...(root?.htlcs ?? []).flatMap((htlc) => htlc.allocations),
								...(info.htlcs ?? []).flatMap((htlc) => htlc.allocations ?? [])
							].reduce((total, item) => total + item.units, 0n)
						: 0n),
				info.channelId
			),
			...waiting,
			kind: 'profile'
		};
	}

	/** The decimal display of a channel's issuance, from its meta, kept once found. */
	private profileDecimals(channelId: Buffer, issuance: Buffer): number {
		// Keyed by the issuance too: a channel converted to bitcoin and back
		// to an asset holds another issuance, whose meta is another's.
		const key = hex(channelId) + ':' + hex(issuance);
		let found = this.decimals.get(key);
		if (found === undefined) {
			found = profileDecimalDisplay(this.store, channelId, issuance);
			if (found !== undefined) this.decimals.set(key, found);
		}
		return found ?? 0;
	}

	/**
	 * The ledger of a channel of the private splice profile, as this wallet
	 * signed it: every live funding's balances and HTLCs at its last secured
	 * round, and what this side can send and receive by issuance. Undefined
	 * when the node's info of the channel is no profile info, which it never
	 * is without `dualFunding.assetSplicePayments`, or the store holds no
	 * opening of it. A ledger that cannot be read comes back `unreadable`.
	 */
	profileChannel(channelId: Buffer): AssetProfileChannelView | undefined {
		this.active();
		const info = this.node.getAuxiliaryChannelInfo(channelId);
		if (info?.kind !== 'profile') return undefined;
		return profileChannelView(
			this.store,
			channelId,
			info.htlcs ?? [],
			(error) => this.options.onError?.(error)
		);
	}

	/** Local units of quote reservations whose HTLC the channel does not hold yet. */
	private reserved(info: PaymentChannelInfo): bigint {
		const scope = `${hex(info.channelId)}:${native.channel.HtlcDirection.OFFERED}:`;
		let total = 0n;
		for (const quote of this.payments.quotes.list())
			for (const reservation of quote.reservations)
				if (
					reservation.state === 'reserved' &&
					reservation.circuit.startsWith(scope) &&
					BigInt(reservation.circuit.slice(scope.length)) >=
						info.nextLocalHtlcId
				)
					total += BigInt(reservation.assetAmount);
		return total;
	}

	/** Whether an activation height refuses the proof of a confirmed funding. */
	private refusedFunding(
		flow: lightning.FundingSnapshot | undefined
	): Pick<AssetChannelView, 'refused'> {
		const heights = this.wallet.freighter.verifierContext();
		return flow?.phase === 'active' &&
			flow.fundingOutputs.some(
				({ proof: p }) =>
					proof.activationApplies(p, {
						splitTreeActivationHeight: heights.splitTreeActivationHeight
					}) &&
					(p.asset.splitCommitmentRoot !== undefined ||
						taprootAsset.hasSplitCommitmentWitness(p.asset))
			)
			? { refused: 'old-format' }
			: {};
	}

	/** The on-chain records an open of this wallet's still holds, if any. */
	private reservation(
		wallet: lightning.FundingWalletSnapshot | undefined
	): Pick<AssetChannelView, 'fundingReservation' | 'fundingInputs'> {
		if (
			!wallet ||
			wallet.stage === 'confirmed' ||
			wallet.stage === 'cancelled' ||
			!wallet.inputs.length
		)
			return {};
		const sums = new Map<string, bigint>();
		for (const record of wallet.inputs)
			sums.set(
				record.assetId,
				(sums.get(record.assetId) ?? 0n) + BigInt(record.amount)
			);
		return {
			fundingReservation: `funding:${hex(wallet.terms.pendingChannelId)}`,
			fundingInputs: [...sums].map(([assetId, amount]) => ({
				assetId: unhex(assetId),
				amount
			}))
		};
	}

	/**
	 * Every asset channel, every unfinished open whichever side began it,
	 * and every closed channel still on record. `engine` says whether the
	 * node holds each one.
	 */
	channels(): AssetChannelView[] {
		this.active();
		const statuses = this.recoveryService.statuses();
		const waits = this.recoveryService.waits();
		const waiting = (
			channelId: Buffer | string | undefined
		): { recoveryWaitsUntil?: number } => {
			const until =
				channelId === undefined
					? undefined
					: waits.get(
							typeof channelId === 'string' ? channelId : hex(channelId)
						);
			return until === undefined ? {} : { recoveryWaitsUntil: until };
		};
		const wallets = new Map(
			this.fundingWallet
				.list()
				.map((flow) => [hex(flow.terms.pendingChannelId), flow])
		);
		const flows = new Map(
			this.funding
				.list()
				.map((flow) => [hex(flow.terms.pendingChannelId), flow])
		);
		const views: AssetChannelView[] = [];
		const marked = (name: string): Set<string> => {
			const at = prefix + name;
			return new Set<string>(
				this.store
					.transaction((tx) => tx.keys(at))
					.map((key) => key.slice(at.length))
			);
		};
		// What the host asked to be dropped stays dropped.
		const forgotten = marked('forgotten/');
		const listed = new Set(forgotten);
		// Opens a peer began that ended as unfunded, and those whose funding
		// the chain showed confirmed after the engine lost the channel.
		const ended = marked('unfunded/');
		const funded = marked('funded/');
		// Read whatever the options say: units that are back stay back.
		const imported = importedChannels(this.store);
		const held = new Set<string>();
		for (const info of this.payments.paymentChannels()) {
			if (info.kind === 'profile') {
				const pending = hex(info.temporaryChannelId);
				listed.add(pending);
				held.add(hex(info.channelId));
				// The engine lists a channel of the profile for good: one the
				// host forgot once it was over stays forgotten (#256).
				if (forgotten.has(pending)) continue;
				views.push(
					this.profileRow(
						info,
						// The ledger lists this side's units after a close too:
						// they are back once a cooperative close is imported, or
						// once the engine reads a force close recovered (#256).
						imported.has(hex(info.channelId)) || info.closeRecovered === true
							? 'complete'
							: statuses.get(hex(info.channelId)),
						waiting(info.channelId)
					)
				);
				continue;
			}
			const pending = hex(info.temporaryChannelId);
			const flow = flows.get(pending);
			const wallet = wallets.get(pending);
			const state = this.node.getRawChannel(info.channelId)?.getFullState();
			const { channel: data, splitTree } = decodeAssetFunding(info.channelData);
			const signed = this.past(flow, wallet, state);
			const status = statuses.get(hex(info.channelId));
			listed.add(pending);
			held.add(hex(info.channelId));
			// What the engine still holds, as failed, of an open that ended
			// as unfunded is no channel: it removes it by itself.
			if (ended.has(pending) && info.state !== NORMAL) continue;
			views.push({
				pendingChannelId: Buffer.from(info.temporaryChannelId),
				channelId: Buffer.from(info.channelId),
				peer: unhex(info.peerPubkey),
				initiator:
					flow?.initiator ??
					(state as { isInitiator?: boolean } | undefined)?.isInitiator ??
					false,
				phase: flow ? this.phaseOf(flow, wallet, signed) : 'active',
				engine: 'held',
				signed,
				committed:
					!!flow?.commitmentState || !!state?.remoteCommitmentSignature,
				confirmed: flow ? flow.phase === 'active' : true,
				...(state?.fundingTxid
					? { fundingTxid: displayTxid(state.fundingTxid) }
					: {}),
				state: String(info.state),
				fundingSatoshis: state?.fundingSatoshis ?? 0n,
				...(state
					? { reserveSatoshis: state.localConfig.channelReserveSatoshis }
					: {}),
				assets: liveBalances(data.fundedAssets, info, state),
				...(data.groupKey ? { groupKey: Buffer.from(data.groupKey) } : {}),
				decimalDisplay: data.decimalDisplay,
				localAssetBalance: info.localAssetBalance,
				remoteAssetBalance: info.remoteAssetBalance,
				reserved: info.state === NORMAL ? this.reserved(info) : 0n,
				...(info.state === NORMAL ? this.bitcoinOf(info) : {}),
				...(typeof info.undeliveredOutcomes === 'number' &&
				info.undeliveredOutcomes > 0
					? { undeliveredOutcomes: info.undeliveredOutcomes }
					: {}),
				...(this.payments.outdated(splitTree)
					? { oldFormat: true as const, ...this.refusedFunding(flow) }
					: {}),
				...this.reservation(wallet),
				recovery: this.recoveryOf(
					status,
					String(info.state),
					info.localAssetBalance,
					info.channelId
				),
				...waiting(info.channelId),
				...(flow?.error ? { error: flow.error } : {}),
				...(flow ? this.endedBecause(flow, wallet, signed) : {})
			});
		}
		const last = prefix + 'last/';
		for (const key of this.store.transaction((tx) => tx.keys(last))) {
			const id = key.slice(last.length);
			const seen = this.row<LastSeen>('last/' + id);
			if (!seen || seen.version !== 1 || held.has(id)) continue;
			listed.add(seen.pendingChannelId);
			const flow = flows.get(seen.pendingChannelId);
			// Closed, when it was last seen closing or a close is on record.
			// Otherwise the engine held it open and no longer has it.
			const over = closingStates.includes(seen.state) || statuses.has(id);
			// An open the peer began whose funding was not seen to confirm is
			// no channel this wallet misses: it put nothing into it.
			const never =
				!seen.initiator &&
				!!flow &&
				flow.phase !== 'active' &&
				!funded.has(seen.pendingChannelId);
			views.push({
				pendingChannelId: unhex(seen.pendingChannelId),
				channelId: unhex(id),
				peer: unhex(seen.peer),
				initiator: seen.initiator,
				phase: flow ? this.phaseOf(flow, undefined, true) : 'active',
				engine: over || never ? 'absent' : 'missing',
				signed: true,
				committed: true,
				confirmed: flow ? flow.phase === 'active' : true,
				...(seen.fundingTxid ? { fundingTxid: seen.fundingTxid } : {}),
				...(over
					? { state: seen.state === FORCE_CLOSED ? FORCE_CLOSED : CLOSED }
					: {}),
				fundingSatoshis: BigInt(seen.fundingSatoshis),
				...(seen.reserveSatoshis === undefined
					? {}
					: { reserveSatoshis: BigInt(seen.reserveSatoshis) }),
				assets: storedBalances(
					seen.assets,
					BigInt(seen.local),
					BigInt(seen.remote)
				),
				...(seen.groupKey ? { groupKey: unhex(seen.groupKey) } : {}),
				decimalDisplay: seen.decimalDisplay,
				localAssetBalance: BigInt(seen.local),
				remoteAssetBalance: BigInt(seen.remote),
				reserved: 0n,
				recovery: over
					? (statuses.get(id) ??
						(BigInt(seen.local) > 0n ? 'pending' : 'complete'))
					: 'none',
				...(over ? waiting(id) : {}),
				// What the open still holds in the on-chain records: a funding
				// the engine no longer follows has not been seen to confirm.
				...this.reservation(wallets.get(seen.pendingChannelId))
			});
		}
		for (const [pending, flow] of flows) {
			if (listed.has(pending)) continue;
			const id = flow.terms.pendingChannelId;
			const wallet = flow.initiator ? wallets.get(pending) : undefined;
			const state = this.findChannel(id)?.getFullState();
			const transaction = wallet?.signedAnchor ?? flow.signedAnchor;
			const signed = this.past(flow, wallet, state);
			const total = lightning.sumAssetBalances(flow.terms.assets);
			const local = flow.initiator ? total : 0n;
			const shown = this.phaseOf(flow, wallet, signed);
			views.push({
				pendingChannelId: Buffer.from(id),
				...(state?.channelId
					? { channelId: Buffer.from(state.channelId) }
					: {}),
				peer: Buffer.from(flow.terms.peer),
				initiator: flow.initiator,
				phase: shown,
				// From `negotiated` on the engine held a channel for the open,
				// and one past its point of no return has a channel coming
				// whatever its flow says. An open the peer began is missed
				// only once its funding confirmed: before that this wallet has
				// nothing in it.
				engine: state
					? 'held'
					: (shown === 'negotiated' ||
								(fundingPhases as readonly string[]).includes(shown)) &&
						  (flow.initiator || flow.phase === 'active' || funded.has(pending))
						? 'missing'
						: 'absent',
				signed,
				committed: !!flow.commitmentState || !!state?.remoteCommitmentSignature,
				confirmed: flow.phase === 'active',
				...(transaction
					? { fundingTxid: displayTxid(proof.txid(transaction)) }
					: {}),
				...(state ? { state: String(state.state) } : {}),
				fundingSatoshis:
					state?.fundingSatoshis ?? wallet?.fundingSatoshis ?? 0n,
				...(state
					? { reserveSatoshis: state.localConfig.channelReserveSatoshis }
					: {}),
				assets: fundingBalances(
					flow.terms.assets,
					local,
					total - local,
					!signed && pendingPhases.includes(flow.phase)
						? flow.initiator
						: undefined
				),
				...(flow.terms.groupKey
					? { groupKey: Buffer.from(flow.terms.groupKey) }
					: {}),
				decimalDisplay: flow.terms.decimalDisplay ?? 0,
				localAssetBalance: local,
				remoteAssetBalance: total - local,
				reserved: 0n,
				...this.reservation(wallet),
				recovery: this.recoveryOf(
					state?.channelId ? statuses.get(hex(state.channelId)) : undefined,
					state ? String(state.state) : undefined,
					local,
					state?.channelId ?? undefined
				),
				...waiting(state?.channelId ?? undefined),
				...(flow.error ? { error: flow.error } : {}),
				...this.endedBecause(flow, wallet, signed)
			});
		}
		// A funding this wallet signed whose flow record is gone is still
		// listed, as past its point of no return: nothing on record says the
		// peer did not commit, so its inputs stay reserved.
		for (const [pending, wallet] of wallets) {
			if (
				listed.has(pending) ||
				flows.has(pending) ||
				!wallet.signedAnchor ||
				wallet.stage === 'cancelled'
			)
				continue;
			const total = lightning.sumAssetBalances(wallet.terms.assets);
			views.push({
				pendingChannelId: Buffer.from(wallet.terms.pendingChannelId),
				peer: Buffer.from(wallet.terms.peer),
				initiator: true,
				phase: 'funding-created',
				engine: 'missing',
				signed: true,
				committed: false,
				confirmed: wallet.stage === 'confirmed',
				fundingTxid: displayTxid(proof.txid(wallet.signedAnchor)),
				fundingSatoshis: wallet.fundingSatoshis,
				assets: fundingBalances(wallet.terms.assets, total, 0n),
				...(wallet.terms.groupKey
					? { groupKey: Buffer.from(wallet.terms.groupKey) }
					: {}),
				decimalDisplay: wallet.terms.decimalDisplay ?? 0,
				localAssetBalance: total,
				remoteAssetBalance: 0n,
				reserved: 0n,
				...this.reservation(wallet),
				recovery: 'none'
			});
		}
		return views;
	}

	/**
	 * Drops from the list what is over and the engine does not hold: a
	 * closed or lost channel, by its channel ID, or an open that ended, by
	 * its pending channel ID. Refused, with false, while the engine holds
	 * it, while assets of it are still coming back, and for a signed funding
	 * that may still confirm. A channel of the private splice profile, which
	 * the engine lists for good, is dropped once its `recovery` is
	 * `complete`, and after a force close only once the engine reads the
	 * close recovered, and refused before. A row is also refused while the
	 * node holds ends of its HTLCs this wallet has not taken
	 * (`undeliveredOutcomes`). A dropped row stays dropped after a restart.
	 * A wallet restored from a backup lists a dropped profile row again,
	 * since the backup carries no such mark.
	 */
	forgetChannel(id: Buffer): boolean {
		this.active();
		const view = this.channels().find(
			(item) => item.channelId?.equals(id) || item.pendingChannelId.equals(id)
		);
		if (!view || view.recovery === 'pending') return false;
		// The engine lists a channel of the profile for good, and it has no
		// `last/` row: it is dropped once its recovery is complete (#256).
		const profile = view.kind === 'profile';
		if (profile ? view.recovery !== 'complete' : view.engine === 'held')
			return false;
		// A force close of one is over only once the engine reads it
		// recovered: a side whose ledger lists no free units can still have
		// an HTLC of its units, or its bitcoin under the delay, to come back
		// (#256).
		if (profile && view.state === FORCE_CLOSED) {
			const info = this.node.getAuxiliaryChannelInfo(view.channelId!);
			if (info?.kind !== 'profile' || info.closeRecovered !== true)
				return false;
		}
		// The node holds ends of the channel's HTLCs this wallet has not
		// taken yet, which only the row counts: it stays until they are.
		if ((view.undeliveredOutcomes ?? 0) > 0) return false;
		const channel = view.channelId ? hex(view.channelId) : undefined;
		const onRecord =
			channel !== undefined && this.read('last/' + channel) !== undefined;
		if (
			!profile &&
			!onRecord &&
			!['failed', 'rejected', 'cancelled'].includes(view.phase)
		)
			return false;
		this.store.transaction((tx) => {
			if (channel !== undefined) tx.remove(prefix + 'last/' + channel);
			tx.put(prefix + 'forgotten/' + hex(view.pendingChannelId), '1');
		});
		// What would rebuild its change stays while a reservation could
		// still need it: `settleFundingReservations` drops it with the
		// reservation.
		if (!view.fundingReservation) this.dropChange(view.pendingChannelId);
		return true;
	}

	/**
	 * Asks the engine to close a channel, cooperatively or by publishing this
	 * wallet's commitment. Resolves once the engine has been asked. The
	 * Bitcoin is paid to the wallet's own taproot key chosen when the channel
	 * was opened, and the assets to keys of the asset key ring: they come
	 * back through `recovery.resume()` once the close confirms.
	 *
	 * A channel of the older proof format (`oldFormat`) in which both sides
	 * hold units closes cooperatively once its peer makes the newer one too,
	 * and is refused before that (`ERR_BEIGNET_LN_CLOSE`, reason
	 * `peer-outdated`). A force close of it is not refused: it gives back the
	 * bitcoin of both sides and loses the units of both.
	 *
	 * With `dualFunding.assetClose` on, a channel of the private splice
	 * profile closes too: the Bitcoin goes to a taproot address of the
	 * wallet, and the assets come back by themselves once a cooperative
	 * close is 6 blocks deep.
	 */
	async closeChannel(request: {
		channelId: Buffer;
		force?: boolean;
	}): Promise<void> {
		this.active();
		this.seedRecovery();
		const { closes } = this.options;
		const profile =
			closes && this.node.getAuxiliaryChannelInfo(request.channelId);
		if (closes && profile?.kind === 'profile')
			return this.closeProfileChannel(closes, profile, request.force === true);
		const info = this.payments.overlayInfo(request.channelId);
		if (!info)
			return fail(NO_CHANNEL, BeignetLightningErrorCode.UnknownChannel);
		this.remember(info);
		if (request.force !== true) this.requireProvableClose(info);
		// The key the channel itself carries for the payout, which is the one
		// the provider answers the peer's shutdown with.
		const script = p2trKey(
			decodeAssetFunding(info.channelData).destination.btcInternalKey
		);
		await this.askClose(request.channelId, script, request.force === true);
		this.closing.add(hex(request.channelId));
		this.announce(info.temporaryChannelId, { phase: 'closing' });
		this.recoveryChanged();
	}

	/**
	 * Refuses a cooperative close the provider would refuse for a peer that
	 * is not updated yet (`oldFormat`), before the engine is asked. What a
	 * peer makes is known only while it is connected.
	 */
	private requireProvableClose(info: IAuxiliaryChannelInfo): void {
		const state = this.node.getRawChannel(info.channelId)?.getFullState();
		const { provider } = this.payments;
		if (!state || !provider.awaitsPeerUpdate(state)) return;
		if (!this.connected(unhex(info.peerPubkey)))
			fail(
				"the channel's peer is not connected",
				BeignetLightningErrorCode.PeerOffline
			);
		provider.prepareShutdown(state);
	}

	/** Asks the engine for a close: its refusal keeps the engine's text. */
	private async askClose(
		channelId: Buffer,
		script: Buffer,
		force: boolean
	): Promise<void> {
		const result = (await (force
			? this.node.forceCloseChannel(channelId, script)
			: this.node.closeChannel(channelId, script))) as
			{ ok?: boolean; error?: string } | undefined;
		if (result?.ok === false)
			fail(
				result.error ?? 'the engine refused to close the channel',
				BeignetLightningErrorCode.Channel
			);
	}

	/**
	 * Closes a channel of the private splice profile. A force close comes
	 * first and is checked for nothing: it is the way out of every state a
	 * cooperative close can stop in, so no read of this wallet may block it.
	 */
	private async closeProfileChannel(
		closes: DualCloseHost,
		info: IProfileChannelInfo,
		force: boolean
	): Promise<void> {
		const channelId = Buffer.from(info.channelId);
		await this.askClose(
			channelId,
			force ? FORCE_CLOSE_SCRIPT : await this.closeScript(closes, channelId),
			force
		);
		this.closing.add(hex(channelId));
		// The engine holds no raw channel for `announce` to read the ID from.
		this.emit({
			type: 'channel',
			pendingChannelId: Buffer.from(info.temporaryChannelId),
			channelId,
			phase: 'closing'
		});
		this.recoveryChanged();
	}

	/**
	 * Refuses a cooperative close of a channel of the private splice profile
	 * where this side can foresee that it cannot be made, as `closeChannel`
	 * does before it asks the engine: past that ask the channel takes no
	 * payment again, and only a force close ends it. It asks nobody and
	 * changes nothing.
	 */
	checkClose(id: Buffer): void {
		this.active();
		const { closes } = this.options;
		if (!closes)
			return fail(
				'The cooperative close of an asset channel is not turned on',
				BeignetLightningErrorCode.Unsupported
			);
		this.requireCloseable(closes, id);
	}

	/** Every refusal of a cooperative close that this side can foresee without its wallet. */
	private requireCloseable(closes: DualCloseHost, id: Buffer): void {
		const channelId = hex(id);
		closes.canClose(channelId);
		const info = this.payments.paymentInfo(id);
		if (info?.kind !== 'profile')
			return fail(NO_CHANNEL, BeignetLightningErrorCode.UnknownChannel);
		// One that is not here says nothing of itself: the engine refuses it.
		if (this.connected(Buffer.from(info.peerPubkey, 'hex')))
			closes.requirePeer(channelId, info.peerPubkey);
		const read = this.payments.profileReadOf(info);
		const view = read?.view;
		if (!payableView(view))
			throw closeRefusal(
				channelId,
				'state',
				false,
				'The asset ledger of this channel cannot be read'
			);
		// Any of these can still move the balances the opener pays from.
		const moving =
			info.htlcs.length > 0 ||
			!!info.outbox ||
			!!info.undelivered ||
			!!info.roundInProgress;
		const root = view.fundings[0];
		const local = info.localBalanceMsat / 1000n;
		const remote = info.remoteBalanceMsat / 1000n;
		// The store has the funding of a splice a moment before the engine lists
		// its balances. Both have to be of one funding, whose millisatoshis can
		// split one satoshi (`checkCloseFacts`).
		const split = (read?.rootSatoshis ?? 0n) - local - remote;
		if (
			!moving &&
			root &&
			read?.rootSatoshis !== undefined &&
			(split === 0n || split === 1n)
		) {
			const pair = <T>(ours: T, peers: T): [T, T] =>
				view.initiator ? [ours, peers] : [peers, ours];
			if (
				openerNeverPays(
					pair(
						root.balances.some((b) => b.local > 0n),
						root.balances.some((b) => b.peer > 0n)
					),
					{
						balances: pair(local, remote),
						fundingSats: read.rootSatoshis
					},
					view.initiator,
					// Every taproot script costs the same.
					FORCE_CLOSE_SCRIPT
				)
			)
				throw closeRefusal(
					channelId,
					'anchor-unfunded',
					true,
					"The channel's opener cannot pay for a cooperative close: force close it instead"
				);
		}
	}

	/** Where this wallet's bitcoin goes in a cooperative close, once nothing stands in its way. */
	private async closeScript(
		closes: DualCloseHost,
		id: Buffer
	): Promise<Buffer> {
		this.requireCloseable(closes, id);
		const script = p2trKey(await this.wallet.anchor.taprootInternalKey());
		this.active();
		closes.requireOwnScript(hex(id), script);
		return script;
	}

	/**
	 * Brings assets back after a close. It never rejects once the service
	 * runs: what went wrong is in each report's `errors`, and a job that
	 * failed is tried again on the next call.
	 */
	private async recover(channelId?: Buffer): Promise<AssetRecoveryReport[]> {
		this.active();
		this.seedRecovery();
		let reports: AssetRecoveryReport[];
		try {
			reports = await this.recoveryService.resume(channelId);
		} catch (error) {
			this.options.onError?.(error);
			reports = [
				{
					channelId: channelId ? hex(channelId) : '',
					completed: [],
					pending: [],
					superseded: [],
					errors: [{ message: message(error) }],
					waiting: []
				}
			];
		}
		if (!this.stopped) this.recoveryChanged();
		return reports;
	}

	/**
	 * Whether `resume()` went by once: its first look drops no payment, so who
	 * reads at a start sees every end.
	 */
	private pruned = false;

	/** Drops the quotes of invoices and payments whose time has passed. */
	private pruneQuotes(): void {
		const now = this.now();
		this.store.transaction((tx) => {
			for (const scope of ['invoice-quote/', 'pay-quote/'])
				for (const key of tx.keys(prefix + scope)) {
					let expiresAt = 0n;
					try {
						expiresAt = BigInt(
							(JSON.parse(tx.get(key)!) as { expiresAt: string }).expiresAt
						);
					} catch {
						// A row that does not read back is dropped.
					}
					if (expiresAt <= now) tx.remove(key);
				}
			// A payment is kept a week after it ended, for the host to read how.
			// One whose end is not known is kept.
			for (const key of tx.keys(prefix + 'sent/')) {
				try {
					const row = JSON.parse(tx.get(key)!) as SentRow;
					if (row.status !== 'complete' && row.status !== 'failed') continue;
					if (row.endedAt === undefined)
						tx.put(key, JSON.stringify({ ...row, endedAt: now.toString() }));
					else if (this.pruned && BigInt(row.endedAt) + 604_800n <= now)
						tx.remove(key);
				} catch {
					// A row that does not read back is kept: it may be a payment.
				}
			}
		});
		this.pruned = true;
	}

	private open(asset: rfq.AssetSpecifier): PaymentChannelInfo[] {
		return this.payments
			.paymentChannels()
			.filter(
				(info) => info.state === NORMAL && this.payments.matches(info, asset)
			);
	}

	/** The asset's channels that wait only for their peer to come back. */
	private away(asset: rfq.AssetSpecifier): PaymentChannelInfo[] {
		return this.payments
			.paymentChannels()
			.filter(
				(info) =>
					String(info.state) === 'AWAITING_REESTABLISH' &&
					this.payments.matches(info, asset) &&
					!this.connected(unhex(info.peerPubkey))
			);
	}

	/**
	 * Asks a channel's peer what it gives for `amount` units, for an invoice
	 * of that many. With no `peer`, the channel that can receive the most is
	 * asked. The quote is kept until `createInvoice` uses it or it runs out.
	 */
	async quoteInvoice(params: {
		asset: rfq.AssetSpecifier;
		amount: bigint;
		peer?: Buffer;
		/** How long the invoice is to live, at most. An hour by default. */
		expirySeconds?: number;
	}): Promise<AssetInvoiceQuoteView> {
		this.active();
		if (typeof params.amount !== 'bigint' || params.amount <= 0n)
			fail('invalid invoice amount', BeignetLightningErrorCode.Invalid);
		const able = this.open(params.asset)
			.filter(
				(info) =>
					(!params.peer || info.peerPubkey === hex(params.peer)) &&
					info.remoteAssetBalance >= params.amount
			)
			.sort((a, b) => (a.remoteAssetBalance > b.remoteAssetBalance ? -1 : 1));
		const reachable = able.filter((info) =>
			this.connected(unhex(info.peerPubkey))
		);
		if (!reachable.length) {
			// A channel that could take it, were its peer here: said as that,
			// and not as an amount that cannot be received.
			if (
				able.length ||
				this.away(params.asset).some(
					(info) =>
						(!params.peer || info.peerPubkey === hex(params.peer)) &&
						info.remoteAssetBalance >= params.amount
				)
			)
				return fail(
					"the channel's peer is not connected",
					BeignetLightningErrorCode.PeerOffline
				);
			this.payments.refuseOldFormat(
				params.asset,
				(info) => !params.peer || info.peerPubkey === hex(params.peer)
			);
			return fail(
				'no open asset channel can receive that much of the asset',
				BeignetLightningErrorCode.InsufficientInbound
			);
		}
		const peer = unhex(reachable[0].peerPubkey);
		const isDirectPrimary =
			this.options.forwarding === true && this.options.primary !== undefined;
		const request = {
			peer,
			asset: params.asset,
			amount: params.amount,
			quoteLifetimeSeconds: params.expirySeconds ?? 3600
		};
		const quote = isDirectPrimary
			? this.payments.quoteDirectInvoice(request)
			: await this.payments.quoteInvoice(request);
		this.write('invoice-quote/' + hex(quote.quoteId), {
			peer: hex(peer),
			asset: specifierRow(params.asset),
			amount: params.amount.toString(),
			expiresAt: quote.expiresAt.toString(),
			...(isDirectPrimary
				? {
						directPeer: true as const,
						milliSatoshi: quote.milliSatoshi.toString(),
						rate: {
							coefficient: quote.rate.coefficient.toString(),
							scale: quote.rate.scale
						}
					}
				: {})
		} satisfies InvoiceQuoteRow);
		return {
			quoteId: quote.quoteId,
			peer,
			assetAmount: quote.assetAmount,
			milliSatoshi: quote.milliSatoshi,
			assetRate: quote.rate,
			expiresAt: quote.expiresAt,
			priced: quote.priced
		};
	}

	/**
	 * Makes the invoice a quote of `quoteInvoice` was given for. It lives
	 * `expirySeconds`, or as long as the quote does when that is shorter. A
	 * quote makes one invoice.
	 *
	 * The invoice offers basic_mpp where the engine can collect its parts,
	 * so that a payer may pay it in parts, unless one unit at the quote's
	 * rate is worth at least the carrier of the peer's channels. Pass
	 * `inParts: false` for an invoice paid by one HTLC: through a peer that
	 * does not forward the parts of one payment under its quote. The view
	 * says what the invoice offers.
	 */
	async createInvoice(params: {
		quoteId: Buffer;
		description?: string;
		expirySeconds?: number;
		inParts?: boolean;
	}): Promise<AssetInvoiceView> {
		this.active();
		if (params.inParts !== undefined && typeof params.inParts !== 'boolean')
			fail(
				'inParts of an asset invoice is true or false',
				BeignetLightningErrorCode.Invalid
			);
		const key = 'invoice-quote/' + hex(params.quoteId);
		const row = this.row<InvoiceQuoteRow>(key);
		if (!row || BigInt(row.expiresAt) <= this.now())
			return fail(
				'the invoice quote is used up or too old: ask for a new one',
				BeignetLightningErrorCode.QuoteExpired
			);
		const asset = specifierOf(row.asset);
		const amount = BigInt(row.amount);
		// A primary can use another wallet's hint if the first wallet left.
		const direct =
			row.directPeer && row.milliSatoshi && row.rate
				? {
						quoteId: params.quoteId,
						milliSatoshi: BigInt(row.milliSatoshi),
						rate: {
							coefficient: BigInt(row.rate.coefficient),
							scale: row.rate.scale
						},
						expiresAt: BigInt(row.expiresAt)
					}
				: undefined;
		const peer = direct
			? this.open(asset).find(
					(info) =>
						info.remoteAssetBalance >= amount &&
						this.connected(unhex(info.peerPubkey))
				)?.peerPubkey
			: row.peer;
		if (!peer || !this.connected(unhex(peer)))
			return fail(
				"the channel's peer is not connected",
				BeignetLightningErrorCode.PeerOffline
			);
		const invoice = await this.payments.createInvoice(
			{
				peer: unhex(peer),
				asset,
				amount,
				quoteId: params.quoteId,
				...(params.description === undefined
					? {}
					: { description: params.description }),
				expirySeconds: params.expirySeconds ?? 3600,
				...(params.inParts === undefined ? {} : { inParts: params.inParts })
			},
			direct
		);
		this.store.transaction((tx) => tx.remove(prefix + key));
		return {
			bolt11: invoice.bolt11,
			paymentHash: invoice.paymentHash,
			assetAmount: invoice.assetAmount,
			milliSatoshi: invoice.milliSatoshi,
			expiresAt:
				this.payments.invoices.get(invoice.paymentHash)?.expiresAt ??
				invoice.quote.expiresAt,
			inParts: invoice.inParts
		};
	}

	/**
	 * Where one asset invoice of this wallet stands, or how it ended once its
	 * record has gone with its time (`dropped`): nothing is taken for its hash
	 * any more. Undefined for a hash no asset invoice was made under.
	 * Pass one empty batch for a synchronous read of several invoices to
	 * share the lookup of direct reservations. Discard it after that read.
	 */
	invoice(
		paymentHash: Buffer,
		batch: { direct?: Set<string> } = {}
	): AssetInvoiceEndView | undefined {
		this.active();
		const kept = this.payments.invoiceStatus(paymentHash);
		if (kept)
			return {
				paymentHash: kept.paymentHash,
				status: invoiceWord(kept.status),
				receivedAssetAmount: kept.received,
				...(this.payments.holdsFor(kept, batch) ? { held: true as const } : {})
			};
		const gone = this.payments.prunedInvoice(paymentHash);
		return (
			gone && {
				paymentHash: Buffer.from(paymentHash),
				status: gone.status,
				receivedAssetAmount: BigInt(gone.received),
				dropped: true
			}
		);
	}

	/** Every asset invoice kept, with where it stands. */
	invoices(): AssetInvoiceStatusView[] {
		this.active();
		return this.payments.listInvoices().map((invoice) => {
			const kept = this.node.getInvoice(hex(invoice.paymentHash));
			return {
				paymentHash: invoice.paymentHash,
				...invoice.asset,
				assetAmount: invoice.amount,
				receivedAssetAmount: invoice.received,
				milliSatoshi: invoice.milliSatoshi,
				expiresAt: invoice.expiresAt,
				status: invoiceWord(invoice.status),
				...(typeof kept?.bolt11 === 'string' ? { bolt11: kept.bolt11 } : {}),
				...(typeof kept?.description === 'string'
					? { description: kept.description }
					: {})
			};
		});
	}

	/** Refuses to pay again what this wallet has paid or is paying. */
	private refusePaid(paymentHash: Buffer): void {
		const own = this.payment(paymentHash);
		const known = this.node.getPayment(paymentHash);
		if (
			(own && own.status !== 'failed') ||
			(known &&
				known.direction === native.node.PaymentDirection.OUTGOING &&
				known.status !== native.node.PaymentStatus.FAILED)
		)
			fail(
				'this wallet has paid the invoice, or is paying it',
				BeignetLightningErrorCode.AlreadyPaid
			);
	}

	/**
	 * What paying `invoice` with the asset takes, with nothing sent. The
	 * channel is chosen here unless `channelId` names one: one HTLC is tried
	 * over each channel in turn, whatever its peer, the payee's channels
	 * first and then the one that holds the most, each priced by a quote of
	 * its own peer. Over a channel of the private splice profile the route
	 * leaves over the channel's alias, and goes on by the engine's
	 * pathfinding from the peer. `amountMsat` is for an invoice that names
	 * no amount. `maxFeeMsat` is the most its route may cost, one percent of
	 * the amount and a satoshi by default: the payment of the quote keeps to
	 * it too.
	 *
	 * A direct invoice names the peer's quote. If one HTLC cannot carry
	 * the payment, the route fails and the wallet keeps that quote.
	 *
	 * For other invoices, a payment one HTLC cannot carry because no
	 * channel holds its units or no route carries it whole goes in parts
	 * over the asset channels of one peer when its invoice offers
	 * basic_mpp with a payment secret: the
	 * first peer, in the order of the units its channels hold together,
	 * whose channels carry it at its own quotes' rates; the fewest parts, at
	 * most `MAX_ASSET_PAYMENT_PARTS`, as evenly as the channels allow, under
	 * one quote. A peer that refuses a quote for its size, as a tapd peer
	 * refuses one worth more than the largest channel of the wallet with it
	 * holds, prices a quote a channel instead: each channel the parts use is
	 * asked one for its parts, and its parts go under it. `channelId` pins
	 * every part to that channel. The quote says so in `parts`, `channelIds`
	 * and `quoteIds`. A part bound for another wallet
	 * behind the same primary has to pay its own carrier there, which a
	 * payer cannot see: a part the primary refuses ends the payment, as any
	 * refused part does.
	 *
	 * While no channel of the asset, or no channel `channelId` names, can
	 * send and one of them that holds units to send is reconnecting (its
	 * peer connected and the channel awaiting its reestablish), it waits up
	 * to 5 seconds for that to end, asking the peer nothing meanwhile, and
	 * goes on as soon as it has, refusing with `ERR_BEIGNET_LN_ALREADY_PAID`
	 * an invoice paid meanwhile. Still so at the end, it refuses with
	 * `ERR_BEIGNET_LN_CHANNEL_SETTLING`. A peer the engine dialed is not
	 * listed until its init has arrived: meanwhile a quote over its channels
	 * is refused with `ERR_BEIGNET_LN_PEER_OFFLINE` at once.
	 */
	async quotePayment(params: {
		invoice: string;
		asset: rfq.AssetSpecifier;
		amountMsat?: bigint;
		maxFeeMsat?: bigint;
		channelId?: Buffer;
	}): Promise<AssetPaymentQuoteView> {
		this.active();
		const { invoice, destination } = this.payments.readInvoice(params);
		this.refusePaid(invoice.paymentHash);
		if (params.channelId)
			this.payments.requireReadableChannel(params.channelId);
		await this.settle(() =>
			this.sendReconnecting(params.asset, params.channelId)
		);
		// An invoice paid during the wait is refused.
		this.refusePaid(invoice.paymentHash);
		const payee = hex(destination);
		const pinnedPeer = this.payments.directPeerForInvoice(
			invoice,
			params.asset
		);
		const matchesChannel = (info: {
			channelId: Buffer;
			peerPubkey: string;
		}): boolean =>
			(!pinnedPeer || info.peerPubkey === pinnedPeer) &&
			(!params.channelId || info.channelId.equals(params.channelId));
		const candidates = this.open(params.asset)
			.filter(matchesChannel)
			.sort((a, b) =>
				(a.peerPubkey === payee) !== (b.peerPubkey === payee)
					? a.peerPubkey === payee
						? -1
						: 1
					: a.localAssetBalance > b.localAssetBalance
						? -1
						: 1
			);
		const reachable = candidates.filter((info) =>
			this.connected(unhex(info.peerPubkey))
		);
		// A channel that carries the asset, were its peer here: said as
		// that, and not as an amount that cannot be sent.
		if (
			!reachable.length &&
			(candidates.length || this.away(params.asset).some(matchesChannel))
		)
			fail(
				"the channel's peer is not connected",
				BeignetLightningErrorCode.PeerOffline
			);
		if (!reachable.length) {
			this.payments.refuseOldFormat(params.asset, matchesChannel);
			fail(
				'no open asset channel carries this asset',
				BeignetLightningErrorCode.InsufficientOutbound
			);
		}
		const quote = await this.payments.quotePayment({
			channelIds: reachable.map((info) => info.channelId),
			invoice: params.invoice,
			asset: params.asset,
			...(params.amountMsat === undefined
				? {}
				: { amountMsat: params.amountMsat }),
			...(params.maxFeeMsat === undefined
				? {}
				: { maxFeeMsat: params.maxFeeMsat })
		});
		const split = quote.parts.length > 1;
		// The same negotiated quote can back a new direct attempt, but an old
		// attempt must never become payable by asking for another one.
		const quoteId = pinnedPeer
			? Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)))
			: quote.quoteId;
		this.write('pay-quote/' + hex(quoteId), {
			...(pinnedPeer ? { directQuoteId: hex(quote.quoteId) } : {}),
			invoice: params.invoice,
			asset: specifierRow(params.asset),
			channelId: hex(quote.channelId),
			...(params.amountMsat === undefined
				? {}
				: { amountMsat: params.amountMsat.toString() }),
			...(params.maxFeeMsat === undefined
				? {}
				: { maxFeeMsat: params.maxFeeMsat.toString() }),
			paymentHash: hex(quote.paymentHash),
			assetAmount: quote.assetAmount.toString(),
			expiresAt: quote.expiresAt.toString(),
			...(split
				? {
						parts: quote.parts.map((part) => ({
							channelId: hex(part.channelId),
							valueMsat: part.valueMsat.toString(),
							...(part.quoteId.equals(quote.quoteId)
								? {}
								: { quoteId: hex(part.quoteId) })
						}))
					}
				: {})
		} satisfies PayQuoteRow);
		return {
			quoteId,
			paymentHash: quote.paymentHash,
			peer: quote.peer,
			channelId: quote.channelId,
			assetAmount: quote.assetAmount,
			milliSatoshi: quote.milliSatoshi,
			feeMsat: quote.feeMsat,
			assetRate: quote.rate,
			expiresAt: quote.expiresAt,
			priced: quote.priced,
			parts: quote.parts.length,
			channelIds: quote.parts.map((part) => Buffer.from(part.channelId)),
			quoteIds: quote.parts.map((part) => Buffer.from(part.quoteId)),
			carrierMsat: quote.carrierMsat
		};
	}

	/**
	 * Requests a PayInvoice RFQ from `peer` to sell `asset` for `milliSatoshi`
	 * (used for the outbound leg of a swap over `toItself`).
	 */
	async quotePayForAmount(params: {
		peer: Buffer;
		asset: rfq.AssetSpecifier;
		milliSatoshi: bigint;
		quoteLifetimeSeconds?: number;
	}): Promise<{
		quoteId: Buffer;
		rate: rfq.FixedPoint;
		assetAmount: bigint;
		milliSatoshi: bigint;
		expiresAt: bigint;
	}> {
		this.active();
		return this.payments.quotePayForAmount(params);
	}

	/**
	 * Sends an outbound asset HTLC on a circular route to this node's own
	 * invoice (`toItself: true`).
	 */
	sendToItself(params: {
		channelId: Buffer;
		quoteId: Buffer;
		route: IAssetRoute;
		paymentHash: Buffer;
		finalCltvExpiry: number;
		paymentSecret?: Buffer;
		totalMsat: bigint;
		maxAssetAmount?: bigint;
	}): { payment: IPaymentInfo; assetAmount: bigint; quoteId: Buffer } {
		this.active();
		return this.payments.sendToItself(params);
	}

	/**
	 * Pays the invoice a quote of `quotePayment` was given for. A quote pays
	 * once.
	 *
	 * It rejects only while nothing has left this wallet, with one of
	 * `ASSET_PAYMENT_REFUSALS`: more than `maxAssetAmount` units, a quote
	 * that is gone, an invoice paid or being paid, an engine that did not
	 * take the payment. From the moment the payment is handed to the engine
	 * it resolves, with `pending` while the end is not known, and
	 * `payment()` has the record.
	 *
	 * Each call is one try, with an attempt number of its own, and goes out
	 * as the HTLCs its quote was given for: one, or the parts of a payment
	 * in parts, each written into the try's record before it is sent. A
	 * payment in parts starts only with at least 20 seconds left of its
	 * quote, or of the first of its quotes to end, and every part is checked
	 * before the first is sent, each under its own quote. A part is
	 * never sent again: when one is refused, or its call fails after its
	 * HTLC entered the channel, no further part is sent and this resolves
	 * with the parts sent (`parts` below `planned`); the parts out end as
	 * the payee takes them or by its timeout. Only the first part's refusal
	 * rejects. A failed invoice can be tried again, but only once the
	 * engine has reported the failure of the try before: while that try is
	 * pending, for whatever reason, this refuses with
	 * `ERR_BEIGNET_LN_ALREADY_PAID`.
	 *
	 * While a channel the quote sends over is reconnecting (its peer
	 * connected and the channel awaiting its reestablish), it waits up to 5
	 * seconds for that to end, with nothing written, and then reads the
	 * quote and goes on. Still so at the end, it refuses with
	 * `ERR_BEIGNET_LN_CHANNEL_SETTLING`, and the quote stays usable. What
	 * needs no channel is checked before the wait: a `maxAssetAmount` that
	 * is not a positive bigint (`ERR_BEIGNET_LN_INVALID`), a quote that is
	 * gone, or a quote in parts with under 20 seconds left
	 * (`ERR_BEIGNET_LN_QUOTE_EXPIRED`), an invoice paid or being paid, and,
	 * only when it is to wait, the units of the quote against
	 * `maxAssetAmount` (`ERR_BEIGNET_LN_PRICE_BOUND`). A payment that does
	 * not wait has the units its route takes when it is paid held to
	 * `maxAssetAmount`. A peer the engine dialed is not listed until its
	 * init has arrived: meanwhile a payment over its channel is refused
	 * with `ERR_BEIGNET_LN_PEER_OFFLINE` at once.
	 */
	async payInvoice(params: {
		quoteId: Buffer;
		maxAssetAmount: bigint;
	}): Promise<AssetPaymentView> {
		this.active();
		if (
			typeof params.maxAssetAmount !== 'bigint' ||
			params.maxAssetAmount <= 0n
		)
			fail(
				'maxAssetAmount must be a positive bigint',
				BeignetLightningErrorCode.Invalid
			);
		const key = 'pay-quote/' + hex(params.quoteId);
		/**
		 * The quote's row, refused when it is used up or too old, or, for a
		 * payment in parts, has under `PARTS_QUOTE_MARGIN_SECONDS` left.
		 */
		const quoteRow = (): PayQuoteRow => {
			const row = this.row<PayQuoteRow>(key);
			if (!row || BigInt(row.expiresAt) <= this.now())
				return fail(
					'the payment quote is used up or too old: ask for a new one',
					BeignetLightningErrorCode.QuoteExpired
				);
			if (
				row.parts &&
				row.parts.length > 1 &&
				BigInt(row.expiresAt) - this.now() < PARTS_QUOTE_MARGIN_SECONDS
			)
				return fail(
					`the payment quote has under ${PARTS_QUOTE_MARGIN_SECONDS} seconds left, too little to send its parts under: ask for a new one`,
					BeignetLightningErrorCode.QuoteExpired
				);
			return row;
		};
		// What needs no channel is checked before any wait for one.
		const quoted = quoteRow();
		this.refusePaid(unhex(quoted.paymentHash));
		if (this.quoteReconnecting(quoted)) {
			// Before the wait, the units of the quote are held to the bound.
			if (BigInt(quoted.assetAmount) > params.maxAssetAmount)
				refuse(
					BeignetLightningErrorCode.PriceBound,
					`the payment quote takes ${quoted.assetAmount} asset units, above the limit of ${params.maxAssetAmount}`
				);
			await this.settle(() => this.quoteReconnecting(quoted));
		}
		const row = quoteRow();
		const parts = row.parts && row.parts.length > 1 ? row.parts : undefined;
		const paymentHash = unhex(row.paymentHash);
		this.refusePaid(paymentHash);
		const channelId = unhex(row.channelId);
		// With the peer away the engine could only fail the payment, and a
		// failed payment does not say why. Refused before anything is
		// written or sent: the quote pays once the peer is back.
		const through = this.payments.paymentInfo(channelId);
		if (through && !this.connected(unhex(through.peerPubkey)))
			return fail(
				"the channel's peer is not connected",
				BeignetLightningErrorCode.PeerOffline
			);
		/** What the engine knew before: the failed try of an earlier payment. */
		const earlier = this.node.getPayment(paymentHash);
		/** The record of the try before this one, which stands if nothing leaves. */
		let before: SentRow | undefined;
		let written: SentRow | undefined;
		let admitted: boolean | undefined;
		/** A part as the row keeps it. */
		const entry = (circuit: AssetPaymentCircuit): SentPart => ({
			channelId: hex(circuit.channelId),
			htlcId: circuit.htlcId.toString(),
			assetAmount: circuit.assetAmount.toString(),
			valueMsat: circuit.part!.valueMsat.toString(),
			status: 'pending'
		});
		const sameHtlc =
			(circuit: AssetPaymentCircuit) =>
			(part: SentPart): boolean =>
				part.channelId === hex(circuit.channelId) &&
				part.htlcId === circuit.htlcId.toString();
		/** Rewrites the parts of the try in the row, and the units they carry. */
		const parted = (change: (parts: SentPart[]) => SentPart[]): void => {
			const current = this.tryRow(paymentHash, written);
			if (!current?.parts) return;
			const next = change(current.parts);
			this.sent.put(paymentHash, {
				...current,
				parts: next,
				assetAmount: next
					.reduce((sum, part) => sum + BigInt(part.assetAmount), 0n)
					.toString()
			});
		};
		try {
			const result = await this.payments.payInvoice({
				invoice: row.invoice,
				asset: specifierOf(row.asset),
				channelId,
				...(row.amountMsat === undefined
					? {}
					: { amountMsat: BigInt(row.amountMsat) }),
				...(row.maxFeeMsat === undefined
					? {}
					: { maxFeeMsat: BigInt(row.maxFeeMsat) }),
				...(parts
					? {
							parts: parts.map((part) => ({
								channelId: unhex(part.channelId),
								valueMsat: BigInt(part.valueMsat),
								...(part.quoteId === undefined
									? {}
									: { quoteId: unhex(part.quoteId) })
							}))
						}
					: {}),
				quoteId: row.directQuoteId ? unhex(row.directQuoteId) : params.quoteId,
				maxAssetAmount: params.maxAssetAmount,
				// The one write that precedes the engine call: the try, the
				// circuit it leaves on, and that it was handed over. A payment
				// that left is never without it, whatever happens to this
				// process next.
				onHandover: (circuit: AssetPaymentCircuit): void => {
					// Looked at again here, in the step that sends: the try
					// before must have ended, and its failure be on record.
					this.refusePaid(paymentHash);
					before = this.sent.get(paymentHash);
					const next: SentRow = {
						assetAmount: circuit.assetAmount.toString(),
						channelId: hex(circuit.channelId),
						at: this.now().toString(),
						status: 'pending',
						attempt: (before?.attempt ?? (before ? 1 : 0)) + 1,
						handedOver: true,
						htlcId: circuit.htlcId.toString(),
						...(circuit.part
							? { parts: [entry(circuit)], planned: circuit.part.planned }
							: {})
					};
					this.sent.put(paymentHash, next);
					written = next;
				},
				// Each later part of a payment in parts: written into the try
				// part 1 began, before it is sent. Whether the invoice was paid
				// was asked of part 1, in this same step.
				onPart: (circuit: AssetPaymentCircuit): void =>
					parted((kept) => [...kept, entry(circuit)]),
				onPartRefused: (circuit: AssetPaymentCircuit): void =>
					parted((kept) => kept.filter((part) => !sameHtlc(circuit)(part))),
				onPartUnconfirmed: (circuit: AssetPaymentCircuit): void =>
					parted((kept) =>
						kept.map((part) =>
							sameHtlc(circuit)(part)
								? { ...part, recordsUnconfirmed: true as const }
								: part
						)
					),
				onAnswer: (took: boolean): void => {
					admitted = took;
				}
			});
			// The engine answered for this try: its record is of this try. What
			// the host wrote of the try meanwhile stands, so one that ended
			// inside the engine's call keeps its end.
			const answered = this.tryRow(paymentHash, written);
			this.store.transaction((tx) => {
				tx.remove(prefix + key);
				if (answered)
					tx.put(
						SENT_PREFIX + row.paymentHash,
						JSON.stringify({
							...answered,
							assetAmount: result.assetAmount.toString(),
							accepted: true,
							...(result.stopped === undefined
								? {}
								: { stopped: stoppedBy(result.stopped) })
						} satisfies SentRow)
					);
			});
		} catch (error) {
			const now = this.node.getPayment(paymentHash);
			// Whether anything of this try is with the engine: an HTLC in the
			// channel, or a record of the payment the engine did not have, or
			// had as failed, before. A refusal the engine gave before the
			// HTLC was sent, or at its add, is never that, though the engine
			// may have failed its record of the payment in the same step.
			const handed =
				!!written &&
				!refusedUnsent(error) &&
				codeOf(error) !== BeignetLightningErrorCode.HtlcNotAdmitted &&
				(admitted !== false ||
					(!!now &&
						now.direction === native.node.PaymentDirection.OUTGOING &&
						(!earlier || now.status !== native.node.PaymentStatus.FAILED)));
			if (!handed) {
				// Nothing left: the record of an earlier try, if any, stands.
				if (written)
					this.store.transaction((tx) =>
						before === undefined
							? tx.remove(SENT_PREFIX + row.paymentHash)
							: tx.put(SENT_PREFIX + row.paymentHash, JSON.stringify(before))
					);
				if (
					ASSET_PAYMENT_REFUSALS.includes(
						codeOf(error) as BeignetLightningErrorCode
					)
				)
					throw error;
				return refuse(
					BeignetLightningErrorCode.Payment,
					`the payment was not sent: ${message(error)}`,
					error
				);
			}
			// The engine has it: whatever was thrown, the payment is on its
			// way or over, and its record says which.
			const unconfirmed =
				codeOf(error) === BeignetLightningErrorCode.RecordsUnconfirmed;
			const kept = this.tryRow(paymentHash, written)!;
			this.store.transaction((tx) => {
				tx.remove(prefix + key);
				tx.put(
					SENT_PREFIX + row.paymentHash,
					JSON.stringify({
						...kept,
						accepted: true,
						...(unconfirmed ? { recordsUnconfirmed: true as const } : {}),
						// A payment in parts sends nothing after a first part that
						// went out this way.
						...(kept.parts
							? {
									parts: kept.parts.map((part, index) =>
										index === 0 && unconfirmed
											? { ...part, recordsUnconfirmed: true as const }
											: part
									),
									stopped: stoppedBy(error)
								}
							: {})
					} satisfies SentRow)
				);
			});
			// Not taken as sent: the caller is told, and the record of what
			// the engine holds stays, so the invoice is not paid a second time
			// and the end of the try is written down when the engine says it.
			if (unconfirmed) throw error;
			this.options.onError?.(error);
		}
		return this.payment(paymentHash)!;
	}

	/**
	 * The row of the try `written` began, as it stands now. The host writes
	 * the end of a try from the engine's hook, which can run before the
	 * engine's send returns: that end is kept.
	 */
	private tryRow(
		paymentHash: Buffer,
		written: SentRow | undefined
	): SentRow | undefined {
		if (!written) return undefined;
		const current = this.sent.get(paymentHash);
		return current &&
			current.attempt === written.attempt &&
			current.htlcId === written.htlcId
			? current
			: written;
	}

	/**
	 * An asset payment this wallet made, or undefined when it made none
	 * under this payment hash. The record is the wallet's own: written
	 * before the payment is handed to the engine, kept across a restart, and
	 * read without the engine once the payment has ended. `complete` and
	 * `failed` do not change again, except that paying a failed invoice
	 * again starts the record over as the next attempt.
	 *
	 * A record ends only on what the engine says of its own try. One the
	 * engine no longer knows, on a channel that holds no HTLC of it, stays
	 * `pending` with `engineHasNoRecord`: it is never read as failed, unless
	 * the node has paid the invoice in bitcoin since.
	 */
	payment(paymentHash: Buffer): AssetPaymentView | undefined {
		this.active();
		const row = this.sent.refresh(paymentHash, this.node);
		if (!row) return undefined;
		return {
			paymentHash: Buffer.from(paymentHash),
			assetAmount: BigInt(row.assetAmount),
			status: row.status ?? 'pending',
			attempt: row.attempt ?? 1,
			channelId: unhex(row.channelId),
			...(row.htlcId === undefined ? {} : { htlcId: BigInt(row.htlcId) }),
			parts: row.parts?.length ?? 1,
			planned: row.planned ?? 1,
			...(row.feeMsat === undefined ? {} : { feeMsat: BigInt(row.feeMsat) }),
			...(row.failure === undefined ? {} : { failure: row.failure }),
			...(row.neverSent ? { neverSent: true as const } : {}),
			...(row.preimage === undefined ? {} : { preimage: unhex(row.preimage) }),
			...(row.engineHasNoRecord && (row.status ?? 'pending') === 'pending'
				? { engineHasNoRecord: true as const }
				: {}),
			...(row.recordsUnconfirmed
				? { assetRecordsUnconfirmed: true as const }
				: {})
		};
	}

	/**
	 * Asks the peer of `channelId`, a primary, for a conversion quote this
	 * wallet takes (beignet#2151, with `dualFunding.assetConversion`): to an
	 * asset over a plain channel, `asset` naming the asset ID to buy, or to
	 * bitcoin over a channel of the private splice profile,
	 * the asset its ledger holds. `feeRate` in sat/vB, as an open takes it,
	 * prices the flat fee at `ceil(250 * feeRate)` sat/kw, from 253 to
	 * 100,000; the quote lives `lifetimeSeconds`, 120 by default, 30 to 600.
	 * The rate and the fee are firm until `expiresAt`, the amount only an
	 * estimate, a few units high for a taker that opened the channel: a
	 * start converts the whole balance at the engine's facts then. To an
	 * asset it asks for as many units beside the sale as the peer offers:
	 * `receiveUnits`, which this wallet can be paid right after the
	 * conversion. Refused before the peer is asked, in this order: a closed
	 * service, a host without the option, a channel the node does not list,
	 * a peer not connected, a conversion in progress, an HTLC, a pending
	 * asset payment change, an undelivered update, a round in progress, to
	 * bitcoin a ledger the host cannot convert or proofs over their limit,
	 * and balances that leave nothing to trade or put a side below the
	 * channel's reserve. Each refusal names its reason, one of
	 * `ASSET_CONVERSION_REASONS`, as `details.reason`.
	 */
	async quoteConversion(params: {
		channelId: Buffer;
		asset?: Buffer;
		feeRate: number;
		lifetimeSeconds?: number;
	}): Promise<AssetConversionQuoteView> {
		return withReason(async () => quoteConversion(this.converting(), params));
	}

	/**
	 * Starts converting `channelId` under a quote this wallet took
	 * (`quoteConversion`), unused and unexpired: the whole balance at the
	 * quote's rate and fee. Resolves once the engine has sent the terms,
	 * with the exact trade from the terms this side confirmed. Refused
	 * early as `quoteConversion` is, with a quote this wallet cannot start
	 * (`ERR_BEIGNET_LN_QUOTE_EXPIRED`) after the peer; any refusal of the
	 * engine's is `ERR_BEIGNET_LN_CONVERSION_REFUSED` with its text. Each
	 * names its reason as `details.reason`. One refused before the terms were
	 * agreed leaves the quote unused: it starts once the channel can.
	 *
	 * `gives` is what a person confirmed that the wallet gives: whole sats to
	 * an asset, units to bitcoin (`AssetConversionQuoteView.estimate` says how
	 * to get it). When the balance has changed since, a start that would give
	 * another amount is refused as `changed` before anything is sent, signed
	 * or spent, `details.gives` is what it would give now, and the quote stays
	 * unused. Without it a start converts whatever the channel then holds.
	 *
	 * A side below the channel's reserve is refused early, at the commitment
	 * feerate that the node lists for the channel. The engine refuses what that
	 * leaves.
	 */
	async startConversion(params: {
		channelId: Buffer;
		quoteId: Buffer;
		gives?: bigint;
	}): Promise<AssetConversionStart> {
		return withReason(async () => startConversion(this.converting(), params));
	}

	/**
	 * Whether a conversion of `channelId` could start now, by the checks
	 * `startConversion` makes before it goes to the engine. `target` is
	 * `'to-asset'`, `'to-bitcoin'`, or the asset ID to convert to, which may
	 * be the one the channel holds. The peer is not asked, and nothing is
	 * written or reserved: `ok: true` does not say that the peer gives a
	 * price or has the units and the bitcoin for it. Otherwise `reason` is one
	 * of `ASSET_CONVERSION_REASONS`, and `needs` says which side lacks how
	 * many sats at least, where a payment to that side would do.
	 */
	async canConvert(
		channelId: Buffer,
		target: AssetConversionDirection | Buffer
	): Promise<AssetConversionCheck> {
		this.active();
		return this.options.conversions
			? canConvert(this.converting(), channelId, target)
			: { ok: false, reason: 'not-offered' };
	}

	/**
	 * The conversion of `channelId`: undefined while there was none, else
	 * the engine's status of the newest attempt with this wallet's record of
	 * it, and the trade only while both its terms and its quote are kept,
	 * which is one to three minutes after the start. Of one that ended,
	 * `reasonCode` says why and `traded` whether anything was converted, also
	 * after a restart, when the engine names it no more. `held` ends with the
	 * close of the channel, and `close` then says what came back.
	 */
	conversionStatus(channelId: Buffer): AssetConversionStatusView | undefined {
		return conversionStatus(this.converting(), channelId);
	}

	/** The engine called the host for a conversion, which may have moved it. */
	conversionMoved(): void {
		this.conversionWatch?.moved();
	}

	/**
	 * The cues of `resume()`'s passes, from one listing read. The late
	 * settle's: each channel the engine lists with its conversion `held`, or
	 * as `ERRORED`. The `ERRORED` arm is not a duplicate: the row's
	 * `conversion` is the newest attempt's, and a live attempt or this
	 * side's start that withdrew before its record (a memory end, kept for
	 * the rest of the process) is listed before the store's fold, with no
	 * `held`, while the row's `state` comes from the manager's own hold, set
	 * at the candidate's first sighting. A channel listed `ERRORED` for
	 * another reason costs one read of its revert rows, none of which passes
	 * the depth read unless its candidate confirmed. The closed pass's
	 * (#240): `closedConversionCue`. The listing is a cue only: each pass
	 * proves its rows on the chain. A listing that throws is said once and
	 * cues neither.
	 */
	private conversionCues(): { held: string[]; closed: string[] } {
		try {
			const rows = this.node.listChannels() as ConversionChannelInfo[];
			this.conversionWatch?.listed(rows);
			return {
				held: rows
					.filter(
						(row) =>
							row.conversion?.held === true || String(row.state) === ERRORED
					)
					.map((row) => hex(row.channelId)),
				closed: closedConversionCue(rows)
			};
		} catch (error) {
			try {
				this.options.onError?.(error);
			} catch {
				// A reporter that fails changes no answer.
			}
			return { held: [], closed: [] };
		}
	}

	/** What the conversion API reads, or its refusal. */
	private converting(): ConversionStartContext {
		this.active();
		const conversions = this.options.conversions;
		if (!conversions)
			return fail(
				CONVERSION_START_TEXTS.unsupported,
				BeignetLightningErrorCode.Unsupported
			);
		return {
			node: this.node,
			store: this.store,
			payments: this.payments,
			conversions,
			now: this.now,
			connected: (peer): boolean => this.connected(peer),
			onError: this.options.onError
		};
	}

	/**
	 * Reads the end of each payment still open, and says it. Nothing is
	 * concluded here that the engine did not say: a payment it has no record
	 * of stays pending.
	 */
	private settlePayments(): void {
		for (const hash of this.sent.hashes()) {
			const paymentHash = unhex(hash);
			try {
				const row = this.sent.get(paymentHash);
				if (
					!row ||
					((row.status ?? 'pending') !== 'pending' && row.said !== false)
				)
					continue;
				this.sayPayment(paymentHash);
			} catch (error) {
				this.options.onError?.(error);
			}
		}
	}

	/**
	 * Stops the service: its funding flow, its transport and its waits. The
	 * engine hooks that need it fail closed again, and every call refuses
	 * with `ERR_BEIGNET_LN_NOT_READY`. Channels stay enforceable: the
	 * provider belongs to the host, not to the service.
	 */
	close(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.discovery.close();
		this.stopFundingAndRecovery();
		this.onClose();
	}

	private stopFundingAndRecovery(): void {
		this.node.off('channel:opening', this.opening);
		this.node.off('channel:voided', this.voided);
		this.node.off('peer:connect', this.peerConnected);
		this.node.off('node:error', this.channelError);
		this.conversionWatch?.stop();
		this.recoveryService.stop();
		this.funding.stop();
		this.transport.close();
	}
}
