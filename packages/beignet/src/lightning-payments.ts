import * as native from 'beignet/lightning';
import { encoding, lightning, rfq, TapError } from 'ts-tap';
import { BeignetRfqTransport } from './lightning';
import { planCompulsoryAssetMpp } from './lightning-mpp';
import {
	decodeNativeAssetFunding,
	NativeAssetChannelProvider
} from './lightning-channel';

type Config = native.channel.IAuxiliaryChannelConfig;
type Info = native.channel.IAuxiliaryChannelInfo;
export interface NativeAssetPaymentsOptions {
	store: lightning.LightningStore;
	chainParamsHrp: string;
	price?: lightning.RfqServerOptions['price'];
	now?: () => bigint;
	randomBytes?: (length: number) => Uint8Array;
	onError?: (error: unknown) => void;
}
export type NativeAssetPayOptions = {
	channelId: Buffer;
	invoice: string;
	asset: rfq.AssetSpecifier;
	amountMsat?: bigint;
	/** Explicit shard value; all shards retain the invoice's total amount. */
	partAmountMsat?: bigint;
	maxFeeMsat?: bigint;
	quoteLifetimeSeconds?: number;
};
export type NativeAssetPaymentResult = {
	payment: native.node.IPaymentInfo;
	assetAmount: bigint;
	quote: rfq.AcceptedQuote;
};

export interface NativeAssetReceiveOptions {
	peer: Buffer;
	asset: rfq.AssetSpecifier;
	amount: bigint;
	description?: string;
	expirySeconds?: number;
	/** Explicit RFQ lifetime. Invoice validity is still bounded by expirySeconds. */
	quoteLifetimeSeconds?: number;
	/** Final delay advertised by both invoice and path, at least the native receiver minimum. */
	minFinalCltvExpiry?: number;
	routingFeeBaseMsat?: number;
	routingFeePpm?: number;
	routingCltvDelta?: number;
	/** Encrypt the peer-bound RFQ alias in a BOLT 4 payment path. */
	useBlindedPaths?: boolean;
	/** Number of separately blinded advertised payment paths, between 1 and 64. */
	blindedPathCount?: number;
	/** Require distinct-path MPP on invoices issued from this BOLT 12 offer. */
	requireMpp?: boolean;
	/** Maximum logical value accepted on each advertised blinded path. */
	maximumPartAmountMsat?: bigint;
	/** Hold accepted asset HTLCs until explicit native settlement or cancellation. */
	hold?: boolean;
	paymentHash?: Buffer;
}

// LND's BOLT11 blinded-path invoice extension, distinct from route blinding.
const BOLT11_BLINDED_PATHS_REQUIRED = 262;

const circuit = (channelId: Buffer, direction: string, id: bigint): string =>
	`${channelId.toString('hex')}:${direction}:${id}`;
const fail = (message: string): never => {
	throw new TapError(lightning.LightningErrorCode.InvalidState, message);
};
const peerKey = (peer: string): Buffer => Buffer.from(peer, 'hex');

/** RFQs, invoices, payments and exchange forwarding on native asset channels. */
export class NativeAssetPayments {
	private readonly paying = new Map<string, Promise<void>>();
	readonly quotes: lightning.QuoteBook;
	readonly invoices: lightning.AssetInvoiceBook;
	readonly provider: NativeAssetChannelProvider;
	readonly hooks: Pick<
		Config,
		| 'provider'
		| 'initCustomRecords'
		| 'valueIncomingHtlc'
		| 'resolveForwardChannel'
		| 'prepareForwardHtlc'
		| 'onForwardAdmissionFailed'
		| 'onHtlcResolved'
	>;
	private node?: native.node.LightningNode;
	private transport?: BeignetRfqTransport;
	private client?: lightning.RfqClient;
	private server?: lightning.RfqServer;
	private maintenanceTimer?: ReturnType<typeof setInterval>;
	private readonly now: () => bigint;
	private readonly random: (length: number) => Uint8Array;
	constructor(private readonly options: NativeAssetPaymentsOptions) {
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.random = options.randomBytes ?? native.crypto.randomBytes;
		this.quotes = new lightning.QuoteBook(options.store, { now: this.now });
		this.invoices = new lightning.AssetInvoiceBook(options.store);
		this.provider = new NativeAssetChannelProvider(options.chainParamsHrp);
		this.hooks = {
			provider: this.provider,
			initCustomRecords: lightning.nativeAssetFeatures(),
			valueIncomingHtlc: (context): bigint => {
				const data =
					context.state.auxiliaryState &&
					decodeNativeAssetFunding(context.state.auxiliaryState.channelData);
				return lightning.valueIncomingAssetPayment(
					{
						peer: peerKey(context.peerPubkey),
						paymentHash: context.paymentHash,
						circuit: circuit(
							context.channelId,
							native.channel.HtlcDirection.RECEIVED,
							context.htlcId
						),
						customRecords: context.customRecords,
						wireMilliSatoshi: context.wireAmountMsat,
						declaredMilliSatoshi:
							context.hopPayload.amountToForwardMsat ?? context.wireAmountMsat,
						finalHop: context.isFinalHop,
						now: this.now(),
						group: (id) =>
							data?.channel.groupKey?.subarray(1).equals(id)
								? data.channel.groupKey
								: data?.channel.fundedAssets.find((output) =>
										output.assetId.equals(id)
								  )?.proof.asset.groupKey?.groupPubKey,
						acceptedHtlcs: context.acceptedHtlcs.map((shard) => ({
							circuit: circuit(
								shard.channelId,
								native.channel.HtlcDirection.RECEIVED,
								shard.htlcId
							),
							milliSatoshi: shard.amountMsat
						}))
					},
					this.quotes,
					this.invoices
				);
			},
			resolveForwardChannel: (
				context
			): ReturnType<NonNullable<Config['resolveForwardChannel']>> => {
				const quote = this.quotes.findByScid(
					context.shortChannelId.readBigUInt64BE()
				);
				if (!quote) return undefined;
				const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
				if (
					quote.origin !== 'local' ||
					request.transferType !== rfq.TransferType.ReceivePayment
				)
					return fail('RFQ alias is not an asset receive quote');
				const info = this.selectChannel(
					peerKey(quote.peer),
					lightning.quoteAssetSpecifier(request)
				);
				return { channelId: info.channelId, peerPubkey: info.peerPubkey };
			},
			prepareForwardHtlc: (context): native.channel.IAuxiliaryPayment => {
				const quote = this.quotes.findByScid(
					context.shortChannelId.readBigUInt64BE(),
					peerKey(context.peerPubkey)
				);
				if (!quote || quote.origin !== 'local')
					return fail('No local asset exchange quote for this forward');
				const info = this.requireNode().getAuxiliaryChannelInfo(
					context.outgoingChannelId
				);
				if (!info || info.nextLocalHtlcId !== context.outgoingHtlcId)
					return fail('Asset forward circuit changed');
				return this.prepareOutgoing(
					info,
					quote,
					context.paymentHash,
					context.amountToForwardMsat
				).payment;
			},
			onForwardAdmissionFailed: (context): void =>
				this.resolveReservation(
					context.peerPubkey,
					context.outgoingChannelId,
					native.channel.HtlcDirection.OFFERED,
					context.outgoingHtlcId,
					context.paymentHash,
					context.customRecords,
					'failed',
					true
				),
			onHtlcResolved: (context): void =>
				this.resolveReservation(
					context.peerPubkey,
					context.channelId,
					context.direction,
					context.htlcId,
					context.paymentHash,
					context.customRecords,
					context.outcome === 'fulfilled' ? 'settled' : 'failed'
				)
		};
	}
	/** Install hooks in node config before constructing the node, then bind once. */
	bind(node: native.node.LightningNode): void {
		if (this.node) fail('Asset payment service is already bound');
		this.node = node;
		this.transport = new BeignetRfqTransport(node);
		this.client = new lightning.RfqClient(this.transport, { now: this.now });
		node
			.getOfferManager()
			.registerInvoicePolicy('taproot-assets-v1', (context) =>
				this.issueAssetInvoice(context)
			);
		if (this.options.price)
			this.server = new lightning.RfqServer(this.transport, this.quotes, {
				price: (
					peer,
					request
				): ReturnType<lightning.RfqServerOptions['price']> => {
					this.quotes.prune();
					return this.options.price!(peer, request);
				},
				now: this.now,
				onError: (error): void => this.options.onError?.(error)
			});
		this.reconcileReservations();
		this.maintenanceTimer = setInterval(() => {
			try {
				this.reconcileReservations();
			} catch (error) {
				this.options.onError?.(error);
			}
		}, 60_000);
		this.maintenanceTimer.unref?.();
	}
	/** Reconcile only provable native outcomes; uncertain reservations stay locked. */
	reconcileReservations(): {
		failed: number;
		released: number;
		settled: number;
		retained: number;
		quotesPruned: number;
		invoicesPruned: number;
		offersPruned: number;
	} {
		const node = this.requireNode();
		const result = {
			failed: 0,
			released: 0,
			settled: 0,
			retained: 0,
			quotesPruned: 0,
			invoicesPruned: 0,
			offersPruned: 0
		};
		for (const quote of this.quotes.list()) {
			for (const reservation of quote.reservations) {
				if (reservation.state !== 'reserved') continue;
				const parts =
					/^([0-9a-f]{64}):(OFFERED|RECEIVED):(0|[1-9][0-9]*)$/.exec(
						reservation.circuit
					);
				if (!parts) {
					result.retained++;
					continue;
				}
				const channelId = Buffer.from(parts[1], 'hex');
				const direction = parts[2] as native.channel.HtlcDirection;
				const id = BigInt(parts[3]);
				const info = node.getAuxiliaryChannelInfo(channelId);
				const state = node.getRawChannel(channelId)?.getFullState();
				if (
					!info ||
					info.peerPubkey !== quote.peer ||
					!state?.auxiliaryState ||
					native.channel.isRecencyUnproven(state) ||
					native.channel.mustNotBroadcastCommitment(state)
				) {
					result.retained++;
					continue;
				}
				const terminal = state.auxiliaryState.resolvedHtlcs?.get(
					`${direction}:${id}`
				);
				if (terminal) {
					let matches = false;
					try {
						const htlc = lightning.htlcFromCustomRecords(
							terminal.customRecords ?? new Map()
						);
						matches =
							terminal.direction === direction &&
							terminal.htlcId === id &&
							terminal.paymentHash.toString('hex') ===
								reservation.paymentHash &&
							htlc.rfqId?.toString('hex') === quote.id &&
							terminal.auxiliaryAmount.toString() === reservation.assetAmount &&
							lightning.sumAssetBalances(htlc.balances).toString() ===
								reservation.assetAmount;
					} catch {
						/* Corrupt or unrelated evidence cannot release a reservation. */
					}
					if (!matches) {
						result.retained++;
						continue;
					}
					const outcome =
						terminal.outcome === 'fulfilled' ? 'settled' : 'failed';
					this.quotes.resolve(
						peerKey(quote.peer),
						Buffer.from(quote.id, 'hex'),
						reservation.circuit,
						outcome
					);
					result[outcome]++;
					continue;
				}
				const entries = [
					...state.htlcs.values(),
					...(state.signedLocalRemovals ?? [])
				];
				const current = entries.find(
					(entry) => entry.direction === direction && entry.id === id
				);
				const resolved = this.resolvedChainOutput(
					channelId,
					direction,
					id,
					Buffer.from(reservation.paymentHash, 'hex')
				);
				if (current && resolved) {
					let matches = false;
					try {
						const terms = lightning.htlcFromCustomRecords(
							current.customRecords ?? new Map()
						);
						const preimage = resolved.receivedHtlcSpend!.preimage;
						matches =
							current.paymentHash.toString('hex') === reservation.paymentHash &&
							current.auxiliaryAmount?.toString() === reservation.assetAmount &&
							terms.rfqId?.toString('hex') === quote.id &&
							lightning.sumAssetBalances(terms.balances).toString() ===
								reservation.assetAmount &&
							(preimage === undefined ||
								(/^[0-9a-f]{64}$/.test(preimage) &&
									encoding
										.sha256(Buffer.from(preimage, 'hex'))
										.toString('hex') === reservation.paymentHash));
					} catch {
						/* Unbound chain evidence cannot retire a quote. */
					}
					if (matches) {
						const outcome = resolved.receivedHtlcSpend!.preimage
							? 'settled'
							: 'failed';
						this.quotes.resolve(
							peerKey(quote.peer),
							Buffer.from(quote.id, 'hex'),
							reservation.circuit,
							outcome
						);
						result[outcome]++;
						continue;
					}
				}
				const pending = !!current;
				if (
					!pending &&
					direction === native.channel.HtlcDirection.OFFERED &&
					state.localHtlcCounter === id
				) {
					this.quotes.releaseUnadmitted(
						peerKey(quote.peer),
						Buffer.from(quote.id, 'hex'),
						reservation.circuit,
						reservation.paymentHash
					);
					result.released++;
				} else result.retained++;
			}
		}
		const liveHashes = new Set<string>();
		let uncertain = false;
		for (const channel of node.listChannels()) {
			const state = node.getRawChannel(channel.channelId)?.getFullState();
			if (
				!state ||
				native.channel.isRecencyUnproven(state) ||
				native.channel.mustNotBroadcastCommitment(state)
			) {
				uncertain = true;
				continue;
			}
			for (const htlc of [
				...state.htlcs.values(),
				...(state.signedLocalRemovals ?? []),
				...(state.auxiliaryState?.resolvedHtlcs?.values() ?? [])
			]) {
				const htlcId = 'id' in htlc ? htlc.id : htlc.htlcId;
				if (
					this.resolvedChainOutput(
						channel.channelId,
						htlc.direction,
						htlcId,
						htlc.paymentHash
					)
				)
					continue;
				liveHashes.add(htlc.paymentHash.toString('hex'));
			}
		}
		for (const quote of this.quotes.list())
			for (const reservation of quote.reservations)
				if (reservation.state === 'reserved')
					liveHashes.add(reservation.paymentHash);
		if (!uncertain)
			result.invoicesPruned = this.invoices.prune((invoice) => {
				const paymentHash = invoice.paymentHash.toString('hex');
				if (liveHashes.has(paymentHash)) return false;
				const payment = node.getPayment(invoice.paymentHash);
				const nativeInvoice = node.getInvoice(paymentHash);
				return (
					payment?.status === native.node.PaymentStatus.COMPLETED ||
					!!nativeInvoice?.cancelledAt ||
					(!!nativeInvoice && invoice.expiresAt <= this.now())
				);
			});
		result.quotesPruned = this.quotes.prune();
		const offers = this.options.store.transaction((tx) =>
			tx.keys('tap/asset-offer/v1/').map((key) => ({ key, raw: tx.get(key)! }))
		);
		for (const offer of offers) {
			const record = JSON.parse(offer.raw) as { peer: string; quoteId: string };
			const quote = this.quotes.get(
				Buffer.from(record.peer, 'hex'),
				Buffer.from(record.quoteId, 'hex')
			);
			if (quote) continue;
			this.options.store.transaction((tx) => {
				if (tx.get(offer.key) === offer.raw) {
					tx.remove(offer.key);
					result.offersPruned++;
				}
			});
		}
		return result;
	}
	private resolvedChainOutput(
		channelId: Buffer,
		direction: native.channel.HtlcDirection,
		id: bigint,
		paymentHash: Buffer
	): native.chain.ITrackedOutput | undefined {
		const monitor = this.requireNode()
			.getChannelManager()
			.getMonitor(channelId);
		const broadcast = monitor?.getFullState().commitmentBroadcast;
		if (
			!broadcast ||
			![
				native.chain.CommitmentType.OUR_COMMITMENT,
				native.chain.CommitmentType.THEIR_CURRENT_COMMITMENT
			].includes(broadcast.commitmentType)
		)
			return undefined;
		const matches = monitor!
			.getTrackedOutputs()
			.filter(
				(output) =>
					!output.isSecondLevelHtlc &&
					output.txid === broadcast.txid &&
					output.htlcId === id &&
					output.paymentHash?.equals(paymentHash) &&
					output.outputType ===
						(direction === native.channel.HtlcDirection.OFFERED
							? native.chain.OutputType.OFFERED_HTLC
							: native.chain.OutputType.RECEIVED_HTLC) &&
					output.status === native.chain.OutputStatus.IRREVOCABLY_RESOLVED &&
					!!output.receivedHtlcSpend &&
					output.receivedHtlcSpend.txid === output.resolutionTxid
			);
		if (matches.length !== 1) return undefined;
		const preimage = matches[0].receivedHtlcSpend!.preimage;
		if (
			preimage !== undefined &&
			(!/^[0-9a-f]{64}$/.test(preimage) ||
				!encoding.sha256(Buffer.from(preimage, 'hex')).equals(paymentHash))
		)
			return undefined;
		return matches[0];
	}
	private requireNode(): native.node.LightningNode {
		return (
			this.node ??
			fail('Bind the asset payment service to its native node first')
		);
	}
	private matches(info: Info, specifier: rfq.AssetSpecifier): boolean {
		const channel = decodeNativeAssetFunding(info.channelData).channel;
		return (
			channel.fundedAssets.length > 0 &&
			channel.fundedAssets.every((output) =>
				specifier.assetId
					? output.assetId.equals(specifier.assetId)
					: output.proof.asset.groupKey?.groupPubKey.equals(
							specifier.groupKey
					  ) === true
			)
		);
	}
	listChannels(): Info[] {
		const node = this.requireNode();
		return node
			.listChannels()
			.map((info) => node.getAuxiliaryChannelInfo(info.channelId))
			.filter((info): info is Info => info !== undefined);
	}
	private selectChannel(
		peer: Buffer,
		specifier: rfq.AssetSpecifier,
		incomingAmount = 0n
	): Info {
		const candidates = this.listChannels()
			.filter(
				(info) =>
					info.peerPubkey === peer.toString('hex') &&
					info.state === native.channel.ChannelState.NORMAL &&
					this.matches(info, specifier) &&
					info.remoteAssetBalance >= incomingAmount
			)
			.sort((a, b) => (a.localAssetBalance > b.localAssetBalance ? -1 : 1));
		return (
			candidates[0] ?? fail('No usable native channel for this peer and asset')
		);
	}
	private resolveReservation(
		peer: string,
		channelId: Buffer,
		direction: string,
		id: bigint,
		paymentHash: Buffer,
		records: native.message.CustomRecords | undefined,
		outcome: 'settled' | 'failed',
		unadmitted = false
	): void {
		if (!records) return;
		const htlc = lightning.htlcFromCustomRecords(records);
		if (!htlc.rfqId) return;
		const quote = this.quotes.get(peerKey(peer), htlc.rfqId);
		const identity = circuit(channelId, direction, id);
		const reservation = quote?.reservations.find(
			(candidate) => candidate.circuit === identity
		);
		if (!reservation) return;
		if (
			reservation.paymentHash !== paymentHash.toString('hex') ||
			reservation.assetAmount !==
				lightning.sumAssetBalances(htlc.balances).toString()
		)
			fail('Native HTLC outcome conflicts with its quote reservation');
		if (unadmitted)
			this.quotes.releaseUnadmitted(
				peerKey(peer),
				htlc.rfqId,
				identity,
				reservation.paymentHash
			);
		else this.quotes.resolve(peerKey(peer), htlc.rfqId, identity, outcome);
	}
	private prepareOutgoing(
		info: Info,
		quote: lightning.StoredQuote,
		paymentHash: Buffer,
		milliSatoshi: bigint
	): {
		payment: native.channel.IAuxiliaryPayment;
		assetAmount: bigint;
		reservation: lightning.QuoteReservation;
	} {
		const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		if (
			quote.peer !== info.peerPubkey ||
			!this.matches(info, lightning.quoteAssetSpecifier(request))
		)
			fail('Quote does not match the selected asset channel');
		const fullAmount = accept.maxInAsset || request.maxInAsset;
		const units =
			request.transferType === rfq.TransferType.ReceivePayment &&
			rfq.unitsToMilliSatoshi(
				{ coefficient: fullAmount, scale: 0 },
				lightning.quoteAssetRate(request, accept)
			) === milliSatoshi
				? fullAmount
				: lightning.quotePaymentUnits(request, accept, milliSatoshi);
		if (units > info.localAssetBalance)
			fail('Insufficient available channel assets');
		let remaining = units;
		const balances: lightning.AssetBalance[] = [];
		const assets = [
			...decodeNativeAssetFunding(info.channelData).channel.fundedAssets
		].sort((a, b) => Buffer.compare(a.assetId, b.assetId));
		for (const asset of assets) {
			const amount = remaining < asset.amount ? remaining : asset.amount;
			if (amount) balances.push({ assetId: asset.assetId, amount });
			remaining -= amount;
			if (!remaining) break;
		}
		if (remaining) fail('HTLC exceeds the funded asset amount');
		const quotedMsat =
			request.transferType === rfq.TransferType.ReceivePayment
				? rfq.unitsToMilliSatoshi(
						{ coefficient: units, scale: 0 },
						lightning.quoteAssetRate(request, accept)
				  )
				: milliSatoshi;
		const reservation = this.quotes.reserve(
			peerKey(info.peerPubkey),
			Buffer.from(quote.id, 'hex'),
			{
				circuit: circuit(
					info.channelId,
					native.channel.HtlcDirection.OFFERED,
					info.nextLocalHtlcId
				),
				paymentHash: paymentHash.toString('hex'),
				assetAmount: units.toString(),
				milliSatoshi: quotedMsat.toString()
			}
		);
		const dustCarrier = (info.dustLimitSatoshis + 1n) * 1000n;
		const carrier = dustCarrier > 354_000n ? dustCarrier : 354_000n;
		return {
			assetAmount: units,
			reservation,
			payment: {
				expectedHtlcId: info.nextLocalHtlcId,
				channelId: info.channelId,
				wireAmountMsat: carrier,
				customRecords: lightning.htlcToCustomRecords({
					balances,
					rfqId: Buffer.from(quote.id, 'hex')
				})
			}
		};
	}
	private validateReceiveOptions(params: NativeAssetReceiveOptions): void {
		for (const [value, maximum] of [
			[params.routingFeeBaseMsat ?? 0, 0xffffffff],
			[params.routingFeePpm ?? 0, 0xffffffff],
			[params.routingCltvDelta ?? 40, 0xffff],
			[params.minFinalCltvExpiry ?? 0, 0xffff]
		])
			if (!Number.isSafeInteger(value) || value < 0 || value > maximum)
				fail('Invalid asset receive routing policy');
		const aggregateCltv =
			(params.routingCltvDelta ?? 40) +
			Math.max(
				params.minFinalCltvExpiry ?? 0,
				native.invoice.DEFAULT_MIN_FINAL_CLTV_EXPIRY
			);
		if (params.useBlindedPaths && aggregateCltv > 2016)
			fail('Asset receive timelock exceeds the blinded path lifetime');
		const count = params.blindedPathCount ?? (params.requireMpp ? 2 : 1);
		if (
			!Number.isInteger(count) ||
			count < 1 ||
			count > 64 ||
			(params.requireMpp && count < 2) ||
			(params.maximumPartAmountMsat !== undefined &&
				(typeof params.maximumPartAmountMsat !== 'bigint' ||
					params.maximumPartAmountMsat < 1n))
		)
			fail('Invalid blinded asset invoice path count or capacity');
	}
	private receivePathCapacity(
		params: NativeAssetReceiveOptions,
		value: bigint
	): { count: number; maximum: bigint } {
		const count = params.blindedPathCount ?? (params.requireMpp ? 2 : 1);
		const maximum = params.maximumPartAmountMsat ?? value;
		if (
			!Number.isInteger(count) ||
			count < 1 ||
			count > 64 ||
			maximum < 1n ||
			maximum > value ||
			(params.requireMpp && (count < 2 || maximum * BigInt(count) < value))
		)
			fail('Invalid blinded asset invoice path count or capacity');
		return { count, maximum };
	}
	private receivePaths(
		params: NativeAssetReceiveOptions,
		scid: Buffer,
		value: bigint,
		pathId?: Buffer
	): native.onion.IBlindedPaymentPath[] {
		const node = this.requireNode();
		const { count, maximum } = this.receivePathCapacity(params, value);
		return Array.from({ length: count }, () => ({
			path: native.onion.constructBlindedPath(
				Buffer.from(this.random(32)),
				[params.peer, Buffer.from(node.getNodeId(), 'hex')],
				[
					{
						shortChannelId: scid,
						paymentRelay: {
							feeBaseMsat: params.routingFeeBaseMsat ?? 0,
							feeProportionalMillionths: params.routingFeePpm ?? 0,
							cltvExpiryDelta: params.routingCltvDelta ?? 40
						},
						paymentConstraints: {
							maxCltvExpiry:
								node.getCurrentBlockHeight() > 0
									? node.getCurrentBlockHeight() + 2016
									: 499_999_999,
							htlcMinimumMsat: 1n
						}
					},
					{
						pathId,
						paymentConstraints: {
							maxCltvExpiry: 499_999_999,
							htlcMinimumMsat: 1n
						}
					}
				]
			),
			payInfo: {
				feeBaseMsat: params.routingFeeBaseMsat ?? 0,
				feeProportionalMillionths: params.routingFeePpm ?? 0,
				cltvExpiryDelta:
					(params.routingCltvDelta ?? 40) +
					Math.max(
						params.minFinalCltvExpiry ?? 0,
						native.invoice.DEFAULT_MIN_FINAL_CLTV_EXPIRY
					),
				htlcMinimumMsat: 1n,
				htlcMaximumMsat: maximum
			}
		}));
	}
	/** Negotiate a receive quote without exposing an invoice or payment preimage. */
	async requestReceiveQuote(
		params: NativeAssetReceiveOptions
	): Promise<rfq.AcceptedQuote> {
		return (await this.receiveQuote(params)).accepted;
	}
	private async receiveQuote(params: NativeAssetReceiveOptions): Promise<{
		accepted: rfq.AcceptedQuote;
		milliSatoshi: bigint;
		expiry: number;
	}> {
		this.validateReceiveOptions(params);
		this.reconcileReservations();
		this.selectChannel(params.peer, params.asset, params.amount);
		const lifetime = params.expirySeconds ?? 600;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 86400)
			fail('Invalid asset invoice expiry');
		const quoteLifetime = params.quoteLifetimeSeconds ?? lifetime;
		if (
			!Number.isInteger(quoteLifetime) ||
			quoteLifetime < 1 ||
			quoteLifetime > 86400
		)
			fail('Invalid asset receive quote lifetime');
		const quote = await this.client!.requestQuote(params.peer, {
			version: 1,
			id: rfq.generateQuoteId(this.random),
			transferType: rfq.TransferType.ReceivePayment,
			expiry: this.now() + BigInt(quoteLifetime),
			inAsset: params.asset,
			outAsset: { assetId: Buffer.alloc(32) },
			maxInAsset: params.amount,
			minInAsset: params.amount,
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		});
		if (quote.kind !== 'accepted')
			fail('Peer rejected the asset receive quote');
		const accepted = quote as rfq.AcceptedQuote;
		this.quotes.put(accepted, 'peer');
		const milliSatoshi = rfq.unitsToMilliSatoshi(
			{ coefficient: params.amount, scale: 0 },
			accepted.assetRate
		);
		const expiry = Math.min(
			lifetime,
			Number(accepted.accept.expiry - this.now())
		);
		if (!milliSatoshi || expiry < 1)
			fail('Asset quote has no payable value or has expired');
		return { accepted, milliSatoshi, expiry };
	}
	async createInvoice(params: NativeAssetReceiveOptions): Promise<
		native.node.ICreateInvoiceResult & {
			assetAmount: bigint;
			milliSatoshi: bigint;
			quote: rfq.AcceptedQuote;
		}
	> {
		const node = this.requireNode();
		if (params.requireMpp)
			fail('Compulsory distinct-path MPP requires a BOLT 12 offer');
		const { accepted, milliSatoshi, expiry } = await this.receiveQuote(params);
		if (params.useBlindedPaths) this.receivePathCapacity(params, milliSatoshi);
		const scid = Buffer.alloc(8);
		scid.writeBigUInt64BE(accepted.scid);
		const invoice = node.createInvoice({
			hold: params.hold,
			paymentHash: params.paymentHash,
			amountMsat: milliSatoshi,
			description: params.description ?? `Asset payment of ${params.amount}`,
			expiry,
			minFinalCltvExpiry: Math.max(
				params.minFinalCltvExpiry ?? 0,
				native.invoice.DEFAULT_MIN_FINAL_CLTV_EXPIRY
			),
			omitAutomaticRoutingHints: true,
			blindedPaymentPaths: params.useBlindedPaths
				? (pathId): native.onion.IBlindedPaymentPath[] =>
						this.receivePaths(params, scid, milliSatoshi, pathId)
				: undefined,
			extraRoutingHints: [
				[
					{
						pubkey: params.peer,
						shortChannelId: scid,
						feeBaseMsat: params.routingFeeBaseMsat ?? 0,
						feeProportionalMillionths: params.routingFeePpm ?? 0,
						cltvExpiryDelta: params.routingCltvDelta ?? 40
					}
				]
			]
		});
		this.invoices.put({
			paymentHash: invoice.paymentHash,
			asset: params.asset,
			amount: params.amount,
			milliSatoshi,
			expiresAt: this.now() + BigInt(expiry),
			quotes: [
				{ peer: params.peer, id: accepted.request.id, rate: accepted.assetRate }
			]
		});
		return {
			...invoice,
			assetAmount: params.amount,
			milliSatoshi,
			quote: accepted
		};
	}
	/** A finite, quote-backed BOLT 12 offer. Its invoice capacity shares the accepted quote. */
	async createOffer(
		params: Omit<NativeAssetReceiveOptions, 'hold' | 'paymentHash'>
	): Promise<
		ReturnType<native.node.LightningNode['createOffer']> & {
			assetAmount: bigint;
			milliSatoshi: bigint;
			quote: rfq.AcceptedQuote;
		}
	> {
		const { accepted, milliSatoshi, expiry } = await this.receiveQuote({
			...params,
			useBlindedPaths: true
		});
		this.receivePathCapacity(params, milliSatoshi);
		const node = this.requireNode();
		if (params.requireMpp && (params.amount < 2n || milliSatoshi < 2n))
			fail(
				'Compulsory MPP requires at least two asset units and two millisatoshis'
			);
		if (
			this.options.store.transaction(
				(tx) => tx.keys('tap/asset-offer/v1/').length
			) >= 4096
		)
			fail('Asset offer capacity exceeded');
		const created = node.createOffer({
			amount: milliSatoshi,
			description: params.description ?? `Asset payment of ${params.amount}`,
			absoluteExpiry: this.now() + BigInt(expiry),
			invoicePolicy: 'taproot-assets-v1',
			metadata: Buffer.from(this.random(32))
		});
		this.options.store.transaction((tx) => {
			if (tx.keys('tap/asset-offer/v1/').length >= 4096)
				fail('Asset offer capacity exceeded');
			tx.put(
				'tap/asset-offer/v1/' + created.offer.offerId.toString('hex'),
				JSON.stringify({
					peer: params.peer.toString('hex'),
					quoteId: accepted.request.id.toString('hex'),
					amount: params.amount.toString(),
					routingFeeBaseMsat: params.routingFeeBaseMsat,
					routingFeePpm: params.routingFeePpm,
					routingCltvDelta: params.routingCltvDelta,
					minFinalCltvExpiry: params.minFinalCltvExpiry,
					blindedPathCount: params.blindedPathCount,
					requireMpp: params.requireMpp,
					maximumPartAmountMsat: params.maximumPartAmountMsat?.toString()
				})
			);
		});
		return {
			...created,
			assetAmount: params.amount,
			milliSatoshi,
			quote: accepted
		};
	}
	private issueAssetInvoice(
		context: native.offer.InvoicePaymentPolicyContext
	): native.offer.InvoicePaymentPolicyDecision {
		const raw = this.options.store.transaction((tx) =>
			tx.get('tap/asset-offer/v1/' + context.offer.offerId.toString('hex'))
		);
		if (!raw) return fail('Asset offer policy is unavailable');
		const record = JSON.parse(raw) as {
			peer: string;
			quoteId: string;
			amount: string;
			routingFeeBaseMsat?: number;
			routingFeePpm?: number;
			routingCltvDelta?: number;
			minFinalCltvExpiry?: number;
			blindedPathCount?: number;
			requireMpp?: boolean;
			maximumPartAmountMsat?: string;
		};
		const peer = Buffer.from(record.peer, 'hex');
		const id = Buffer.from(record.quoteId, 'hex');
		const stored =
			this.quotes.get(peer, id) ?? fail('Asset offer quote is unavailable');
		const request = rfq.decodeRequest(Buffer.from(stored.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(stored.accept, 'hex'));
		const amount = BigInt(record.amount);
		const rate = lightning.quoteAssetRate(request, accept);
		const value = rfq.unitsToMilliSatoshi(
			{ coefficient: amount, scale: 0 },
			rate
		);
		const spent = stored.reservations
			.filter((entry) => entry.state !== 'failed')
			.reduce((sum, entry) => sum + BigInt(entry.assetAmount), 0n);
		if (
			stored.origin !== 'peer' ||
			request.transferType !== rfq.TransferType.ReceivePayment ||
			request.expiry <= this.now() ||
			accept.expiry <= this.now() ||
			context.amountMsat !== value ||
			spent + amount > (accept.maxInAsset || request.maxInAsset)
		)
			fail(
				'Asset offer quote expired, exhausted or its invoice amount changed'
			);
		const params = {
			...record,
			maximumPartAmountMsat:
				record.maximumPartAmountMsat === undefined
					? undefined
					: BigInt(record.maximumPartAmountMsat),
			peer,
			amount,
			asset: lightning.quoteAssetSpecifier(request)
		};
		this.selectChannel(peer, params.asset, amount);
		const scid = Buffer.alloc(8);
		scid.writeBigUInt64BE(rfq.quoteIdToScid(id));
		const offerExpiry = context.offer.absoluteExpiry ?? accept.expiry;
		const expiresAt = offerExpiry < accept.expiry ? offerExpiry : accept.expiry;
		if (expiresAt <= this.now()) fail('Asset offer expired');
		const features = new native.features.FeatureFlags();
		if (record.requireMpp)
			features.setCompulsory(native.features.Feature.BASIC_MPP);
		else features.setOptional(native.features.Feature.BASIC_MPP);
		return {
			features: features.toBuffer(),
			paths: this.receivePaths(params, scid, value, context.pathId),
			relativeExpiry: Number(expiresAt - this.now()),
			onIssued: (invoice): void =>
				this.invoices.put({
					paymentHash: invoice.paymentHash,
					asset: params.asset,
					amount,
					milliSatoshi: value,
					expiresAt,
					minimumParts: record.requireMpp ? 2 : undefined,
					quotes: [{ peer, id, rate }]
				})
		};
	}
	private decodePaymentInvoice(encoded: string): native.invoice.IInvoice {
		if (native.offer.detectBolt12Type(encoded) !== 'invoice')
			return native.invoice.decode(encoded);
		const node = this.requireNode();
		const invoice = native.offer.decodeBolt12Invoice(encoded);
		if (
			(invoice.features?.length && invoice.features[0] === 0) ||
			!node.getOfferManager().verifyInvoiceSignature(invoice) ||
			!invoice.paths?.length ||
			invoice.paths.length !== invoice.blindedPayInfo?.length
		)
			fail('Invalid signed BOLT 12 invoice or blinded payment paths');
		const network = node.getNodeInfo().network;
		const chain =
			network === native.invoice.Network.REGTEST
				? native.channel.REGTEST_CHAIN_HASH
				: network === native.invoice.Network.TESTNET
				? native.channel.TESTNET_CHAIN_HASH
				: network === native.invoice.Network.SIGNET
				? native.channel.SIGNET_CHAIN_HASH
				: native.channel.BITCOIN_CHAIN_HASH;
		const requestedChain =
			invoice.records?.find((record) => record.type === 80n)?.value ??
			native.channel.BITCOIN_CHAIN_HASH;
		if (
			!requestedChain.equals(chain) ||
			invoice.createdAt > BigInt(Number.MAX_SAFE_INTEGER) ||
			invoice.createdAt < 0n
		)
			fail(
				'BOLT 12 invoice belongs to another network or has an invalid timestamp'
			);
		return {
			network,
			timestamp: Number(invoice.createdAt),
			expiry: invoice.relativeExpiry ?? 7200,
			paymentHash: invoice.paymentHash,
			amountMsat: invoice.amount,
			payeeNodeKey: invoice.nodeId,
			signature: invoice.signature!,
			featureBits: invoice.features
				? native.features.FeatureFlags.fromBuffer(invoice.features)
				: undefined,
			blindedPaths: invoice.paths!.map((path, index) => ({
				path,
				payInfo: invoice.blindedPayInfo![index]
			}))
		};
	}
	async payInvoice(
		params: NativeAssetPayOptions
	): Promise<NativeAssetPaymentResult> {
		const key = this.decodePaymentInvoice(params.invoice).paymentHash.toString(
			'hex'
		);
		const previous = this.paying.get(key);
		let release!: () => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.paying.set(key, barrier);
		try {
			if (previous) await previous;
			return await this.payInvoicePart(params);
		} finally {
			release();
			if (this.paying.get(key) === barrier) this.paying.delete(key);
		}
	}
	private async payInvoicePart(
		params: NativeAssetPayOptions
	): Promise<NativeAssetPaymentResult> {
		const node = this.requireNode();
		this.reconcileReservations();
		const invoice = this.decodePaymentInvoice(params.invoice);
		if (
			invoice.network !== node.getNodeInfo().network ||
			BigInt(invoice.timestamp + (invoice.expiry ?? 3600)) <= this.now()
		)
			fail('Invoice is expired or belongs to another network');
		const isBolt12 =
			native.offer.detectBolt12Type(params.invoice) === 'invoice';
		if (
			!isBolt12 &&
			invoice.featureBits?.isCompulsory(BOLT11_BLINDED_PATHS_REQUIRED) &&
			!invoice.blindedPaths?.length
		)
			fail('Invoice requires valid blinded payment paths');
		for (const bit of invoice.featureBits?.listSetBits() ?? [])
			if (
				bit % 2 === 0 &&
				!(
					isBolt12
						? [native.features.Feature.BASIC_MPP]
						: [
								native.features.Feature.TLV_ONION,
								native.features.Feature.PAYMENT_SECRET,
								native.features.Feature.BASIC_MPP,
								native.features.Feature.ROUTE_BLINDING,
								BOLT11_BLINDED_PATHS_REQUIRED
						  ]
				).includes(bit)
			)
				fail('Invoice requires an unsupported payment feature');
		const totalMsat = invoice.amountMsat ?? params.amountMsat;
		const amountMsat = params.partAmountMsat ?? totalMsat;
		if (!totalMsat || !amountMsat || amountMsat > totalMsat || amountMsat <= 0n)
			fail('Invalid payment shard amount');
		const compulsory =
			isBolt12 &&
			invoice.featureBits?.isCompulsory(native.features.Feature.BASIC_MPP) ===
				true;
		if (
			amountMsat! < totalMsat! &&
			!invoice.featureBits?.hasFeature(native.features.Feature.BASIC_MPP)
		)
			fail('Invoice does not permit multipart payments');
		if (
			!compulsory &&
			node.getPayment(invoice.paymentHash)?.metadata?._assetBlindedInvoice
		)
			fail('BOLT 12 asset invoice changed during payment');
		if (compulsory && amountMsat === totalMsat)
			fail('Compulsory BOLT 12 MPP requires an explicit partAmountMsat');
		const destination = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
		if (!destination || !amountMsat || amountMsat <= 0n)
			fail('Invoice amount and destination are required');
		const fee = params.maxFeeMsat ?? amountMsat! / 100n + 1000n;
		if (fee < 0n) fail('Payment fee limit cannot be negative');
		const selected = node.getAuxiliaryChannelInfo(params.channelId);
		if (!selected || !this.matches(selected, params.asset))
			fail('Selected channel does not carry the payment asset');
		// Canonical BOLT11 and BOLT12 payinfo include the entire hidden path's
		// final-hop delta. Adding the invoice c tag again can exceed the
		// recipient's authenticated max_cltv_expiry. Legacy tag25 kept its
		// separate final-hop allowance.
		const finalCltv =
			invoice.blindedPaths?.length &&
			invoice.blindedPaths.every((path) => !path.path.legacyPaymentData)
				? 0
				: invoice.minFinalCltvExpiry ?? 18;
		const plan = (): ReturnType<typeof planCompulsoryAssetMpp> =>
			planCompulsoryAssetMpp({
				node,
				quotes: this.quotes,
				channelId: params.channelId,
				paymentHash: invoice.paymentHash,
				invoice: params.invoice,
				paths: invoice.blindedPaths ?? [],
				total: totalMsat!,
				amount: amountMsat!,
				fee,
				finalCltv
			});
		const requiredPlan = compulsory ? plan() : undefined;
		const blinded =
			requiredPlan?.blinded ??
			(invoice.blindedPaths?.length
				? node.queryAuxiliaryBlindedRoute(
						params.channelId,
						invoice.blindedPaths,
						amountMsat!,
						fee,
						invoice.paymentHash,
						finalCltv
				  )
				: undefined);
		const route = invoice.blindedPaths?.length
			? blinded?.route
			: node.queryAuxiliaryRoute(
					params.channelId,
					destination!,
					amountMsat!,
					amountMsat! + fee,
					finalCltv,
					invoice.routingHints
			  );
		if (!route || (blinded?.feeMsat ?? route.totalFeeMsat) > fee)
			fail('No asset payment route within the fee limit');
		const routed = blinded?.valueMsat ?? route!.hops[0].amountToForwardMsat;
		const lifetime = params.quoteLifetimeSeconds ?? 60;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 3600)
			fail('Invalid quote lifetime');
		// A peer's asset invoice can name our own exchange quote. Reuse that exact
		// invoice-authorized quote when paying the peer directly.
		const directQuotes = new Map<string, lightning.StoredQuote>();
		if (blinded?.quoteScid) {
			const saved = this.quotes.findByScid(blinded.quoteScid.readBigUInt64BE());
			if (
				!saved ||
				saved.peer !== selected!.peerPubkey ||
				saved.origin !== 'local' ||
				rfq.decodeRequest(Buffer.from(saved.request, 'hex')).transferType !==
					rfq.TransferType.ReceivePayment
			)
				fail(
					'Blinded invoice quote does not belong to the selected asset peer'
				);
			directQuotes.set(saved!.id, saved!);
		}
		if (destination!.toString('hex') === selected!.peerPubkey) {
			for (const path of invoice.routingHints ?? []) {
				if (
					path.length !== 1 ||
					path[0].pubkey.toString('hex') !== node.getNodeId()
				)
					continue;
				const saved = this.quotes.findByScid(
					path[0].shortChannelId.readBigUInt64BE()
				);
				if (!saved) continue;
				if (
					saved.peer !== selected!.peerPubkey ||
					saved.origin !== 'local' ||
					rfq.decodeRequest(Buffer.from(saved.request, 'hex')).transferType !==
						rfq.TransferType.ReceivePayment
				)
					fail('Invoice quote does not belong to the selected asset peer');
				directQuotes.set(saved.id, saved);
			}
		}
		if (directQuotes.size > 1)
			fail('Invoice contains ambiguous direct asset quotes');
		let quote: rfq.AcceptedQuote;
		const direct = [...directQuotes.values()][0];
		if (direct) {
			if (
				(!blinded?.quoteScid && route!.hops.length !== 1) ||
				routed !== amountMsat
			)
				fail('Direct asset invoice requires a direct peer route');
			const request = rfq.decodeRequest(Buffer.from(direct.request, 'hex'));
			const result = new rfq.QuoteSession(
				peerKey(direct.peer),
				request,
				this.now()
			).receive(
				peerKey(direct.peer),
				rfq.RFQ_ACCEPT_TYPE,
				Buffer.from(direct.accept, 'hex'),
				this.now()
			);
			if (result.kind !== 'accepted')
				fail('Direct asset invoice quote is unavailable');
			quote = result as rfq.AcceptedQuote;
		} else {
			const response = await this.client!.requestQuote(
				peerKey(selected!.peerPubkey),
				{
					version: 1,
					id: rfq.generateQuoteId(this.random),
					transferType: rfq.TransferType.PayInvoice,
					expiry: this.now() + BigInt(lifetime),
					inAsset: { assetId: Buffer.alloc(32) },
					outAsset: params.asset,
					maxInAsset: routed,
					minOutAsset: routed,
					executionPolicy: rfq.ExecutionPolicy.FillOrKill
				}
			);
			if (response.kind !== 'accepted')
				fail('Peer rejected the asset payment quote');
			quote = response as rfq.AcceptedQuote;
			this.quotes.put(quote, 'peer');
		}
		const freshPlan = compulsory ? plan() : undefined;
		if (
			freshPlan &&
			(freshPlan.path !== requiredPlan!.path ||
				freshPlan.blinded.valueMsat !== routed)
		)
			fail('Compulsory BOLT 12 route changed while negotiating its quote');
		const current =
			node.getAuxiliaryChannelInfo(params.channelId) ??
			fail('Asset channel disappeared before payment');
		const prepared = this.prepareOutgoing(
			current,
			this.quotes.get(quote.peer, quote.request.id)!,
			invoice.paymentHash,
			routed
		);
		const metadata = freshPlan
			? {
					_assetBlindedInvoice: freshPlan.binding,
					_assetBlindedFailedPaths: JSON.stringify(freshPlan.failedPaths),
					_assetBlindedPaths: JSON.stringify({
						...freshPlan.assignments,
						[`${current.channelId.toString('hex')}:offered-${
							current.nextLocalHtlcId
						}`]: freshPlan.path
					})
			  }
			: undefined;
		try {
			const payment = node.sendPaymentToRoute(
				route!,
				invoice.paymentHash,
				finalCltv,
				invoice.paymentSecret,
				totalMsat,
				metadata,
				undefined,
				prepared.payment
			);
			if (
				payment.status === native.node.PaymentStatus.FAILED &&
				(payment.metadata?._auxiliaryAdmissionRejected === 'true' ||
					node.getAuxiliaryChannelInfo(params.channelId)?.nextLocalHtlcId ===
						current.nextLocalHtlcId)
			)
				this.resolveReservation(
					current.peerPubkey,
					current.channelId,
					native.channel.HtlcDirection.OFFERED,
					current.nextLocalHtlcId,
					invoice.paymentHash,
					prepared.payment.customRecords,
					'failed',
					true
				);
			return { payment, assetAmount: prepared.assetAmount, quote };
		} catch (error) {
			// Native admission evidence is authoritative even if a nested payment consumed the ID.
			if (
				(error as { auxiliaryAdmissionRejected?: boolean })
					?.auxiliaryAdmissionRejected === true ||
				node.getAuxiliaryChannelInfo(params.channelId)?.nextLocalHtlcId ===
					current.nextLocalHtlcId
			)
				this.resolveReservation(
					current.peerPubkey,
					current.channelId,
					native.channel.HtlcDirection.OFFERED,
					current.nextLocalHtlcId,
					invoice.paymentHash,
					prepared.payment.customRecords,
					'failed',
					true
				);
			throw error;
		}
	}
	close(): void {
		this.node?.getOfferManager().registerInvoicePolicy('taproot-assets-v1');
		if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
		this.maintenanceTimer = undefined;
		this.server?.close();
		this.client?.close();
		this.transport?.close();
		this.node = undefined;
	}
}
