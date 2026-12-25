import { TapError } from 'ts-tap';
import {
	isConversionRequest,
	NO_CONVERSION_QUOTE
} from './lightning-conversion-quote';
import {
	DEFAULT_CONVERSION_MARGIN_PER_KW,
	DualConversionHost
} from './lightning-dual-conversion';
import { DualCloseHost } from './lightning-dual-close';
import { DualFundingWallet } from './lightning-dual-funding';
import type {
	AssetConversionPolicy,
	DualFundingPolicy
} from './lightning-dual-funding-data';
import type { IAuxiliaryDualFunding } from './lightning-engine';
import type { lightning } from 'ts-tap';
import {
	engineApi,
	openingScripts,
	requireAssetLightningSupport,
	requireAssetNode,
	type AssetLightningAttachment,
	type FixedOutputFeeStatus,
	type IAssetNode,
	type IAuxiliaryForwardLegResolution,
	type IAuxiliaryForwardRequest,
	type IAuxiliaryForwardTerms,
	type IAuxiliaryOpeningCsvPolicy,
	type SponsorStatus
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import {
	AssetPayments,
	forwardingTermsBelow,
	type AssetForwardingTerms,
	livePrimaryPolicy,
	primaryNodePrice,
	userNodePrice,
	type PrimaryPricePolicy
} from './lightning-payments';
import {
	AssetLightningService,
	type AssetLightningStartOptions,
	type AssetLightningWallet
} from './lightning-service';

export interface AssetLightningHostOptions<F = unknown> {
	/** Where everything is kept: `lightningStore(backend, prefix)`. */
	store: lightning.LightningStore;
	/** The Taproot Asset address prefix of the network: `tapbc`, `taptb` or `taprt`. */
	hrp: string;
	/**
	 * What the engine may spend on the fees of a channel's fixed outputs.
	 * Handed to the engine untouched, as `attachment.fixedOutputFees`.
	 */
	fixedOutputFees?: F;
	/** Explicit private regtest policy for jointly funded asset channels. */
	dualFunding?: DualFundingPolicy;
	/** Seconds a paid or expired invoice is kept. A day by default. */
	invoiceRetentionSeconds?: number;
	/**
	 * How many live quotes one peer may hold that this wallet issued at its
	 * request. 8 by default.
	 */
	maxIssuedQuotesPerPeer?: number;
	/**
	 * Whether a new channel with this peer may have its asset HTLC outputs
	 * signed the way tapd signs them. The engine asks for every open, this
	 * wallet's or the peer's, unless it and the peer both offered the
	 * engine's own fixed HTLC outputs, and refuses a peer this does not
	 * answer `true` for. An engine offers fixed HTLC outputs when its
	 * wallet keeps a pool of fee coins, as Beignet does from 0.43.0 given
	 * `fixedOutputFees`, and no tapd knows them: with nothing given here
	 * the engine is handed no answer, and it opens and accepts an asset
	 * channel only with a peer that offers them too. A channel keeps the
	 * mode it was opened in. A throw is a `false`, and is said to
	 * `onError`.
	 */
	allowLegacyHtlcSignatures?: (peerPubkey: string) => boolean;
	/**
	 * Whether a peer that signals neither asset feature bit 6 nor bit 7
	 * derives the first commitment of a channel from the negotiated channel
	 * configs, as this wallet does. Lightning Terminal v0.17.11
	 * (taproot-assets v0.8.8 with lnd v0.21.8) does and signals neither
	 * bit; tapd built on lnd v0.21.3 or older signals neither and derives it
	 * from zeroed configs, and nothing a peer sends tells the two apart.
	 * Asked with the peer's pubkey each time the service reads its asset
	 * features, for an open of this wallet's and for one of the peer's.
	 * Without it, or where it does not answer `true`, such a peer takes no
	 * asset channel (`ERR_BEIGNET_LN_PEER_UNSUPPORTED`). A throw is a
	 * `false`, and is said to `onError`.
	 */
	assumeNegotiatedChannelConfig?: (peerPubkey: string) => boolean;
	/**
	 * Bounds of the CSV delay of a channel with such a peer. The upstream
	 * implementation signs both sides' second-level HTLCs with one delay,
	 * so a channel in the legacy mode has the same delay on both sides. It
	 * is the engine's configured delay unless bounds are given here, and
	 * the engine never lets it be shorter than that.
	 */
	legacyCsvDelay?: Omit<IAuxiliaryOpeningCsvPolicy, 'mode'>;
	/**
	 * Whether this wallet may forward payments with an asset leg, as a
	 * primary: a node that converts between bitcoin and an asset for the
	 * wallets behind it. The attachment then carries the engine's
	 * `prepareForward` and `onForwardLegResolved`, and
	 * `start({ forwarding: true, primary })` takes new forwards. It needs
	 * `fixedOutputFees`, since the engine refuses a forward with an asset
	 * leg without a fee coin pool, and an engine that names
	 * `prepareForward` among its surfaces. With
	 * `dualFunding.assetSplicePayments` on, the engine is also told to
	 * settle no payment that ends at this node while its sponsor or fee
	 * coins are short, whether or not a primary is started
	 * (`sponsorStatus()`). Left out, the engine is handed no forward hook
	 * and refuses every forward with an asset leg.
	 */
	forwards?: boolean;
	now?: () => bigint;
	onError?: (error: unknown) => void;
}

export interface AssetLightningHost<F = unknown> {
	/**
	 * What the engine is handed when the extension attaches. The provider in
	 * it works from the moment the node is bound, so a channel is enforceable
	 * whether or not the service runs. The hooks that need the wallet refuse
	 * until `start` has run: a peer's open is turned down and its quote
	 * request refused.
	 */
	attachment: AssetLightningAttachment<F | undefined>;
	/**
	 * Starts the service over the wallet's on-chain adapter, the object
	 * `createBeignetAdapter` returned. The node must be bound first. One
	 * service runs at a time; `close()` it before starting another. The
	 * adapter's `chain` must be its `freighter`'s chain, as the factory
	 * builds them: a splice funding's proof files verified once are checked
	 * against the best chain again through `chain` alone.
	 */
	start(
		adapter: AssetLightningWallet,
		options: AssetLightningStartOptions
	): AssetLightningService;
	/**
	 * The engine's read of its fee coin pool, which pays the fees of a
	 * channel's fixed outputs: the budget, the fee coins ready, the open fee
	 * actions, the splits on their way, the last refusal, and whether a split
	 * for a fee coin of `forFeeSatoshis` could be made now. The engine's
	 * answer, handed through unchanged, and nothing is made by asking.
	 * Undefined before the node is bound, on an engine without the read, and
	 * on a node that was given no fee policy. `available: false` is an
	 * engine that refused its fee policy: it opens and accepts no asset
	 * channel (`ERR_BEIGNET_LN_FEE_POLICY_REFUSED`).
	 */
	fixedOutputFeeStatus(
		forFeeSatoshis?: bigint
	): FixedOutputFeeStatus | undefined;
	/**
	 * The engine's read of the sponsor coins the chain spends of the
	 * private splice profile's channels take: needed, ready, the shortfall,
	 * the coin size and the rate. The engine's answer, handed through
	 * unchanged, and nothing is made by asking. Undefined before the node
	 * is bound and on an engine without the read. The engine takes a new
	 * HTLC of the profile that this node forwards, or that ends at a host
	 * made with `forwards` and the payments opt-in, only while `ready`
	 * covers `needed` and that HTLC's own coins: 2, and its channel's
	 * anchor child's (4 in all at 10 sat/vB on a channel with no other
	 * HTLC). `shortfall` stays 0 below that, and reads 0 with no coin at
	 * all, so warn while `ready - needed` is below what one HTLC takes, not
	 * only while `shortfall` is above 0.
	 */
	sponsorStatus(): SponsorStatus | undefined;
	/** The running service, if one is. */
	service(): AssetLightningService | undefined;
	/** Closes the service and the quote transport. For when the node stops. */
	close(): void;
}

/**
 * The Lightning side of one wallet's assets. Needs no wallet and no node,
 * so it can be made when the extension attaches, before either exists.
 */
export const createAssetLightningHost = <F = unknown>(
	options: AssetLightningHostOptions<F>
): AssetLightningHost<F> => {
	requireAssetLightningSupport();
	if (!options || typeof options.store?.transaction !== 'function')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'store must be the store lightningStore() returns'
		);
	const allowLegacy = options.allowLegacyHtlcSignatures;
	if (allowLegacy !== undefined && typeof allowLegacy !== 'function')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'allowLegacyHtlcSignatures must be a function'
		);
	const assume = options.assumeNegotiatedChannelConfig;
	if (assume !== undefined && typeof assume !== 'function')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'assumeNegotiatedChannelConfig must be a function'
		);
	const assumeNegotiatedChannelConfig = assume
		? (peer: string): boolean => {
				try {
					return assume(peer) === true;
				} catch (error) {
					options.onError?.(error);
					return false;
				}
			}
		: undefined;
	const forwards = options.forwards === true;
	if (forwards) {
		if (options.fixedOutputFees === undefined)
			refuse(
				BeignetLightningErrorCode.Invalid,
				'a host that forwards needs fixedOutputFees: the engine refuses a forward with an asset leg without a fee coin pool'
			);
		if (!engineApi()?.surfaces.includes('prepareForward'))
			refuse(
				BeignetLightningErrorCode.Unsupported,
				'this Beignet forwards no payment with an asset leg: its AUXILIARY_CHANNELS_API names no prepareForward'
			);
	}
	const dualPolicy = options.dualFunding;
	if (
		dualPolicy &&
		(!engineApi()?.surfaces.includes('dualFunding:v1') ||
			options.hrp !== 'taprt')
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'Dual funding requires the dualFunding:v1 engine surface on regtest'
		);
	if (
		dualPolicy?.selectSplice &&
		!engineApi()?.surfaces.includes('assetSplice:v1')
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'Asset splicing requires the assetSplice:v1 engine surface'
		);
	if (
		dualPolicy?.assetSpliceRecovery &&
		(!dualPolicy.selectSplice ||
			!engineApi()?.surfaces.includes('assetSpliceRecovery:v1'))
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'Revocable asset payouts require an enrolled splice policy and the assetSpliceRecovery:v1 engine surface'
		);
	const routed = dualPolicy?.assetSplicePayments;
	if (routed !== undefined && typeof routed !== 'boolean')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'dualFunding.assetSplicePayments must be a boolean'
		);
	// The version declares hooks and rounds that only an engine naming the
	// surface knows, over channels whose claims need the recovery members.
	if (
		dualPolicy?.assetSplicePayments &&
		(!dualPolicy.assetSpliceRecovery ||
			!engineApi()?.surfaces.includes('assetSplicePayments:v1'))
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'Routed asset payments on the private splice profile require assetSpliceRecovery and the assetSplicePayments:v1 engine surface'
		);
	// Read once: the engine is told the version at attach, and the wallet's
	// round check must keep to what it was told.
	const declared = dualPolicy?.assetSplicePayments === true;
	// Read once too, as the engine reads the version and the margin at
	// attach. False is off, as for the payments opt-in.
	const asked: unknown = dualPolicy?.assetConversion;
	if (
		asked !== undefined &&
		asked !== false &&
		(!asked || typeof asked !== 'object' || Array.isArray(asked))
	)
		refuse(
			BeignetLightningErrorCode.Invalid,
			'dualFunding.assetConversion must be an object or false'
		);
	const conversionPolicy = asked ? (asked as AssetConversionPolicy) : undefined;
	const margin = conversionPolicy?.feerateMarginPerKw;
	// The engine's own bound: it takes no host whose margin is outside it.
	if (
		margin !== undefined &&
		!(Number.isSafeInteger(margin) && margin >= 0 && margin <= 100_000)
	)
		refuse(
			BeignetLightningErrorCode.Invalid,
			'dualFunding.assetConversion.feerateMarginPerKw must be an integer from 0 to 100000'
		);
	// The engine converts only over a complete recovery host, and a host
	// relies on a part only once the engine's surfaces name it.
	if (
		conversionPolicy &&
		(!dualPolicy?.assetSpliceRecovery ||
			!engineApi()?.surfaces.includes('assetConversion:v1'))
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'Asset conversion requires assetSpliceRecovery and the assetConversion:v1 engine surface'
		);
	const conversion = conversionPolicy && {
		feerateMarginPerKw: margin ?? DEFAULT_CONVERSION_MARGIN_PER_KW
	};
	const conversions =
		conversion &&
		new DualConversionHost(options.store, conversion, options.onError);
	const closing = dualPolicy?.assetClose;
	if (closing !== undefined && typeof closing !== 'boolean')
		refuse(
			BeignetLightningErrorCode.Invalid,
			'dualFunding.assetClose must be a boolean'
		);
	// The engine names the close as declared until its surfaces do: no other
	// opt-in reads what is only declared.
	const named = engineApi();
	if (
		closing &&
		(!dualPolicy?.assetSpliceRecovery ||
			![...(named?.declared ?? []), ...(named?.surfaces ?? [])].includes(
				'assetClose:v1'
			))
	)
		refuse(
			BeignetLightningErrorCode.Unsupported,
			'The cooperative close of an asset channel requires assetSpliceRecovery and an engine that names assetClose:v1'
		);
	const closes = closing ? new DualCloseHost(options.store) : undefined;
	if (dualPolicy) openingScripts();
	if (
		dualPolicy &&
		(typeof dualPolicy.contribution !== 'function' ||
			typeof dualPolicy.selectContribution !== 'function')
	)
		refuse(
			BeignetLightningErrorCode.Invalid,
			'Dual funding requires an explicit contribution policy'
		);
	let dual: DualFundingWallet | undefined;
	const running = (): DualFundingWallet => dual ?? waiting();
	const dualHook: IAuxiliaryDualFunding | undefined = dualPolicy
		? {
				version: 1,
				...(dualPolicy.assetSpliceRecovery && {
					assetSpliceRecoveryVersion: 1,
					outputRecoveryReceipt: (
						...args: Parameters<DualFundingWallet['outputRecoveryReceipt']>
					) => running().outputRecoveryReceipt(...args),
					restoreOutputReceipt: (
						...args: Parameters<DualFundingWallet['restoreOutputReceipt']>
					) => running().restoreOutputReceipt(...args),
					recoverHtlc: (ctx: Parameters<DualFundingWallet['recoverHtlc']>[0]) =>
						running().recoverHtlc(ctx),
					// The engine retires only a claim recoverHtlc made: a host
					// without the recovery members has none.
					retireHtlcPayout: (
						...args: Parameters<DualFundingWallet['retireHtlcPayout']>
					): Promise<void> => running().retireHtlcPayout(...args),
					// The engine judges every round through this once the
					// version is declared, and advertises payments only then.
					...(declared && {
						assetSplicePaymentsVersion: 1 as const,
						checkAssetUpdate: (
							round: Parameters<DualFundingWallet['checkAssetUpdate']>[0]
						): void => running().checkAssetUpdate(round)
					}),
					// All fifteen of the engine's conversion members (#2151 T4b4,
					// contract v1.2): with them it converts, and sets bit 463
					// itself at generation 6, whose wallets are regtest only.
					...(conversions && {
						assetConversionVersion: 1 as const,
						conversionFeerateMarginPerKw: conversions.policy.feerateMarginPerKw,
						// On the conversion host as abandon is: each declines
						// NotReady until the payments are linked and a wallet
						// is attached.
						conversionTerms: (
							...args: Parameters<DualConversionHost['conversionTerms']>
						): ReturnType<DualConversionHost['conversionTerms']> =>
							conversions.conversionTerms(...args),
						verifyConversionTerms: (
							...args: Parameters<DualConversionHost['verifyConversionTerms']>
						): Promise<boolean> => conversions.verifyConversionTerms(...args),
						// Not through running(): after a restart the engine tells
						// an attempt's end before the service starts.
						abandonConversion: (
							...args: Parameters<DualConversionHost['abandonConversion']>
						): Promise<void> => conversions.abandonConversion(...args),
						proposeConversion: (
							...args: Parameters<DualConversionHost['proposeConversion']>
						): Promise<Buffer> => conversions.proposeConversion(...args),
						describeConversion: (
							...args: Parameters<DualConversionHost['describeConversion']>
						): ReturnType<DualConversionHost['describeConversion']> =>
							conversions.describeConversion(...args),
						prepareConversion: (
							...args: Parameters<DualConversionHost['prepareConversion']>
						): ReturnType<DualConversionHost['prepareConversion']> =>
							conversions.prepareConversion(...args),
						signConversionExits: (
							...args: Parameters<DualConversionHost['signConversionExits']>
						): ReturnType<DualConversionHost['signConversionExits']> =>
							conversions.signConversionExits(...args),
						verifyConversionExits: (
							...args: Parameters<DualConversionHost['verifyConversionExits']>
						): ReturnType<DualConversionHost['verifyConversionExits']> =>
							conversions.verifyConversionExits(...args),
						retainConversionExits: (
							...args: Parameters<DualConversionHost['retainConversionExits']>
						): ReturnType<DualConversionHost['retainConversionExits']> =>
							conversions.retainConversionExits(...args),
						signConversionFunding: (
							...args: Parameters<DualConversionHost['signConversionFunding']>
						): ReturnType<DualConversionHost['signConversionFunding']> =>
							conversions.signConversionFunding(...args),
						// The lock members (#2151 T4a2): 13 of the engine's 15.
						verifyConversionFunding: (
							...args: Parameters<DualConversionHost['verifyConversionFunding']>
						): Promise<void> => conversions.verifyConversionFunding(...args),
						confirmConversionFunding: (
							...args: Parameters<
								DualConversionHost['confirmConversionFunding']
							>
						): Promise<void> => conversions.confirmConversionFunding(...args),
						retractConversionFunding: (
							...args: Parameters<
								DualConversionHost['retractConversionFunding']
							>
						): Promise<void> => conversions.retractConversionFunding(...args),
						// The cancel (#2151 T4b1): 14 of the engine's 15. Before a
						// start it answers only a stored cancel, from the store.
						signConversionCancel: (
							...args: Parameters<DualConversionHost['signConversionCancel']>
						): ReturnType<DualConversionHost['signConversionCancel']> =>
							conversions.signConversionCancel(...args),
						// The revert (#2151 T4b4): the fifteenth. Not through
						// running(), as abandon is not: the engine tells a revert
						// from its told pass, which runs before start() in a
						// daemon, and asks again only at the next process's pass,
						// which does too. A NotReady would leave the revert untold
						// for good, and the giver's coins and units reserved. It
						// answers from the store alone until a wallet is attached.
						revertConversionFunding: (
							...args: Parameters<DualConversionHost['revertConversionFunding']>
						): Promise<void> => conversions.revertConversionFunding(...args)
					}),
					// All six of the engine's close members, or none (#202 TC3).
					// Not through running(): the engine asks for a retain, a
					// confirm and an abandon before the service starts, and
					// each answers from the store as far as it can.
					...(closes && {
						assetCloseVersion: 1 as const,
						proposeClose: (
							...args: Parameters<DualCloseHost['proposeClose']>
						): ReturnType<DualCloseHost['proposeClose']> =>
							closes.proposeClose(...args),
						describeClose: (
							...args: Parameters<DualCloseHost['describeClose']>
						): ReturnType<DualCloseHost['describeClose']> =>
							closes.describeClose(...args),
						prepareClose: (
							...args: Parameters<DualCloseHost['prepareClose']>
						): ReturnType<DualCloseHost['prepareClose']> =>
							closes.prepareClose(...args),
						retainClose: (
							...args: Parameters<DualCloseHost['retainClose']>
						): Promise<void> => closes.retainClose(...args),
						confirmClose: (
							...args: Parameters<DualCloseHost['confirmClose']>
						): Promise<void> => closes.confirmClose(...args),
						abandonClose: (
							...args: Parameters<DualCloseHost['abandonClose']>
						): Promise<void> => closes.abandonClose(...args)
					})
				}),
				...(dualPolicy.selectSplice
					? {
							signAssetUpdateViews: (
								...args: Parameters<DualFundingWallet['signAssetUpdateViews']>
							) => running().signAssetUpdateViews(...args),
							signAssetUpdateHtlcs: (
								...args: Parameters<DualFundingWallet['signAssetUpdateHtlcs']>
							) => running().signAssetUpdateHtlcs(...args),
							verifyAssetUpdateViews: (
								...args: Parameters<DualFundingWallet['verifyAssetUpdateViews']>
							) => running().verifyAssetUpdateViews(...args),
							retainAssetUpdateViews: (
								...args: Parameters<DualFundingWallet['retainAssetUpdateViews']>
							) => running().retainAssetUpdateViews(...args),
							retainAssetUpdatePeerViews: (
								...args: Parameters<
									DualFundingWallet['retainAssetUpdatePeerViews']
								>
							) => running().retainAssetUpdatePeerViews(...args),
							signSpliceExitHtlcs: (
								...args: Parameters<DualFundingWallet['signSpliceExitHtlcs']>
							) => running().signSpliceExitHtlcs(...args),
							signSpliceExits: (
								...args: Parameters<DualFundingWallet['signSpliceExits']>
							) => running().signSpliceExits(...args),
							verifySpliceExits: (
								...args: Parameters<DualFundingWallet['verifySpliceExits']>
							) => running().verifySpliceExits(...args),
							retainSpliceExits: (
								...args: Parameters<DualFundingWallet['retainSpliceExits']>
							) => running().retainSpliceExits(...args),
							signSpliceFunding: (
								...args: Parameters<DualFundingWallet['signSpliceFunding']>
							) => running().signSpliceFunding(...args),
							verifySpliceFunding: (
								...args: Parameters<DualFundingWallet['verifySpliceFunding']>
							) => running().verifySpliceFunding(...args),
							confirmSpliceFunding: (
								...args: Parameters<DualFundingWallet['confirmSpliceFunding']>
							) => running().confirmSpliceFunding(...args),
							retractSpliceFunding: (
								...args: Parameters<DualFundingWallet['retractSpliceFunding']>
							) => running().retractSpliceFunding(...args),
							spliceContribution: (
								...args: Parameters<DualFundingWallet['spliceContribution']>
							) => running().spliceContribution(...args),
							abandonSplice: (
								...args: Parameters<DualFundingWallet['abandonSplice']>
							) => running().abandonSplice(...args),
							proposeSplice: (
								...args: Parameters<DualFundingWallet['proposeSplice']>
							) => running().proposeSplice(...args),
							describeSplice: (
								...args: Parameters<DualFundingWallet['describeSplice']>
							) => running().describeSplice(...args),
							prepareSplice: (
								...args: Parameters<DualFundingWallet['prepareSplice']>
							) => running().prepareSplice(...args)
						}
					: {}),
				contribution: (...args) => dual?.contribution(...args),
				propose: (...args) => running().propose(...args),
				abandon: (...args) => running().abandon(...args),
				describe: (...args) => running().describe(...args),
				prepare: (...args) => running().prepare(...args),
				signExits: (...args) => running().signExits(...args),
				verifyExits: (...args) => running().verifyExits(...args),
				signFunding: (...args) => running().signFunding(...args),
				confirmFunding: (...args) => running().confirmFunding(...args),
				retractFunding: (...args) => running().retractFunding(...args),
				recoverOutput: (...args) => running().recoverOutput(...args)
			}
		: undefined;
	let node: IAssetNode | undefined;
	// Every node this host was bound to: one bound again after a close is
	// the same process, so its conversion attempts may still live.
	const boundNodes = new WeakSet<object>();
	let service: AssetLightningService | undefined;
	/** A primary is started, and takes new forwards. */
	let primary = false;
	/** The price policy of the started primary, for the bound on parts of a quote. */
	let primaryPolicy: PrimaryPricePolicy | undefined;
	let reading = false;
	/**
	 * The delays of a channel with this peer, picked from what the peer
	 * advertises: the same on both sides when the engine finds it in the
	 * legacy mode, and the engine's own rule for every other peer. The
	 * engine consults this policy while it works the mode out, so the
	 * question that comes from inside that answer is given no policy.
	 */
	const openingCsvPolicy = (
		peer: string
	): IAuxiliaryOpeningCsvPolicy | undefined => {
		if (!node || reading) return undefined;
		reading = true;
		try {
			return node.getAuxiliaryHtlcMode(peer) === 'legacy'
				? { ...options.legacyCsvDelay, mode: 'symmetric' }
				: undefined;
		} catch {
			// Not connected, or no asset channel is possible with this peer:
			// the engine refuses the channel itself, and no policy applies.
			return undefined;
		} finally {
			reading = false;
		}
	};
	let price: lightning.RfqServerOptions['price'] | undefined;
	const waiting = (): never =>
		refuse(
			BeignetLightningErrorCode.NotReady,
			'asset channels have not started on this wallet'
		);
	const payments = new AssetPayments({
		store: options.store,
		chainParamsHrp: options.hrp,
		price: (peer, request): ReturnType<lightning.RfqServerOptions['price']> => {
			// Only a started primary with the conversion opt-in prices a
			// conversion request: no wallet's or application's price sees one.
			if (isConversionRequest(request) && !(conversions && primary))
				return refuse(BeignetLightningErrorCode.NoQuote, NO_CONVERSION_QUOTE);
			return (price ?? waiting())(peer, request);
		},
		invoiceRetentionSeconds: options.invoiceRetentionSeconds,
		maxIssuedQuotesPerPeer: options.maxIssuedQuotesPerPeer,
		now: options.now,
		onError: options.onError,
		ready: (): boolean => !!service,
		forwarding: (): boolean => !!service && primary,
		primaryPolicy: (): PrimaryPricePolicy | undefined =>
			service && primary ? primaryPolicy : undefined,
		onHtlc: (outcome): void => service?.htlcResolved(outcome),
		onForward: (end): void => service?.forwardResolved(end),
		onFundingSigned: (context): void => service?.fundingSigned(context),
		peerTerms: async (peer): Promise<AssetForwardingTerms | undefined> =>
			(service ?? waiting()).peerForwardingTerms(peer)
	});
	// The members read the book and the node through this, and the wallet
	// from each start's attach.
	conversions?.link({
		quotes: payments.quotes,
		node: (): IAssetNode | undefined => node,
		now: options.now
	});
	const attachment: AssetLightningAttachment<F | undefined> = {
		auxiliaryChannels: {
			...payments.hooks,
			...(dualHook ? { dualFunding: dualHook } : {}),
			...(allowLegacy
				? {
						allowLegacyHtlcSignatures: (peer: string): boolean => {
							try {
								return allowLegacy(peer) === true;
							} catch (error) {
								options.onError?.(error);
								return false;
							}
						},
						openingCsvPolicy
					}
				: {}),
			...(forwards
				? {
						prepareForward: (
							request: IAuxiliaryForwardRequest
						): IAuxiliaryForwardTerms | undefined =>
							payments.prepareForward(request),
						onForwardLegResolved: (
							resolution: IAuxiliaryForwardLegResolution
						): void => payments.onForwardLegResolved(resolution)
					}
				: {}),
			// A primary of the private splice profile settles nothing that
			// ends at it while its claims' coins are short. Fixed at attach,
			// as the engine reads it: a wallet, which does not forward, is
			// made without it.
			...(forwards && declared ? { requireFeeCoinsToSettle: true } : {}),
			resolveIncoming: (peer, id) => service?.hooks.resolveIncoming(peer, id),
			beforeAccept: async (channel, peer) =>
				(service ?? waiting()).hooks.beforeAccept!(channel, peer),
			beforeFundingCreated: async (channel, peer) =>
				(service ?? waiting()).hooks.beforeFundingCreated!(channel, peer),
			onAccepted: (channel, peer) => service?.hooks.onAccepted?.(channel, peer)
		},
		fixedOutputFees: options.fixedOutputFees,
		bind(bound: unknown): void {
			if (node) {
				if (node === bound) return;
				refuse(
					BeignetLightningErrorCode.Invalid,
					'the asset Lightning host is bound to another node'
				);
			}
			const checked = requireAssetNode(bound);
			payments.bind(checked);
			node = checked;
			// A new node: the first start after its bind ends the attempts a
			// process before it left. The node it has (the return above), or
			// one bound again after a close, is this process: nothing ends.
			if (!boundNodes.has(checked)) {
				boundNodes.add(checked);
				conversions?.bound();
			}
		}
	};
	return {
		attachment,
		fixedOutputFeeStatus(forFeeSatoshis): FixedOutputFeeStatus | undefined {
			return node?.getFixedOutputFeeStatus?.(forFeeSatoshis);
		},
		sponsorStatus(): SponsorStatus | undefined {
			return node?.getFinalSponsorStatus?.();
		},
		start(adapter, startOptions): AssetLightningService {
			if (!node)
				return refuse(
					BeignetLightningErrorCode.NotReady,
					'the engine has not bound its node yet'
				);
			if (service)
				return refuse(
					BeignetLightningErrorCode.Invalid,
					'the asset Lightning service is already running'
				);
			if (typeof startOptions?.fetchProvenance !== 'function')
				return refuse(
					BeignetLightningErrorCode.Invalid,
					'fetchProvenance is required'
				);
			if (startOptions.forwarding || startOptions.primary !== undefined) {
				if (!forwards)
					return refuse(
						BeignetLightningErrorCode.Invalid,
						'this wallet was not made to forward: createAssetLightningHost takes forwards: true'
					);
				if (startOptions.forwarding !== true || !startOptions.primary)
					return refuse(
						BeignetLightningErrorCode.Invalid,
						'a primary starts with forwarding: true and its price policy as primary'
					);
				if (startOptions.price)
					return refuse(
						BeignetLightningErrorCode.Invalid,
						'a primary prices by its policy: give primary or price, not both'
					);
			}
			const now = startOptions.now ?? options.now;
			// Before the service starts: a policy that cannot be priced by
			// refuses the start.
			const policy =
				startOptions.primary &&
				livePrimaryPolicy(
					startOptions.primary,
					now,
					startOptions.onError ?? options.onError
				);
			const pricing = policy
				? primaryNodePrice(payments, policy, conversions)
				: (startOptions.price ?? userNodePrice(payments, { now }));
			const started: AssetLightningService = new AssetLightningService(
				node,
				adapter,
				options.store,
				payments,
				{
					...startOptions,
					primary: policy,
					now,
					onError: startOptions.onError ?? options.onError,
					assumeNegotiatedChannelConfig,
					profilePayments: declared,
					// After the start options: only the opt-in gives one.
					conversions,
					closes
				},
				() => {
					if (service === started) {
						service = undefined;
						dual?.close();
						dual = undefined;
						conversions?.detach();
						closes?.detach();
						price = undefined;
						primary = false;
						primaryPolicy = undefined;
					}
				}
			);
			service = started;
			if (dualPolicy)
				dual = new DualFundingWallet(
					adapter,
					options.store,
					dualPolicy,
					startOptions,
					declared
				);
			// The releases abandons owed before this start. start() stays
			// synchronous: the pass says a failure to onError and never
			// rejects. Prepare verifies histories with this start's options.
			if (conversions)
				void conversions.attach(adapter, startOptions.onError, {
					fetchProvenance: startOptions.fetchProvenance,
					...(startOptions.groupProofResolver && {
						groupProofResolver: startOptions.groupProofResolver
					})
				});
			// After the service: it noted where recovery stands, and an import
			// can write from here on.
			closes?.attach(adapter, {
				fetchProvenance: startOptions.fetchProvenance,
				...(startOptions.groupProofResolver && {
					groupProofResolver: startOptions.groupProofResolver
				})
			});
			price = pricing;
			primary = startOptions.forwarding === true;
			primaryPolicy = policy;
			// Wallets name the page's terms over the profile: terms below
			// what the node charges would have every such payment refused.
			// Said, never refused.
			if (declared && policy)
				for (const text of forwardingTermsBelow(node, policy.forwardingTerms))
					(startOptions.onError ?? options.onError)?.(
						new TapError(BeignetLightningErrorCode.Invalid, text)
					);
			return started;
		},
		service: () => service,
		close(): void {
			service?.close();
			payments.close();
			node = undefined;
		}
	};
};
