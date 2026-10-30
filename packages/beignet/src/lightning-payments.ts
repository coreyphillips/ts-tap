import * as native from 'beignet/lightning';
import { lightning, rfq, TapError } from 'ts-tap';
import { BeignetRfqTransport } from './lightning';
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
const circuit = (channelId: Buffer, direction: string, id: bigint): string =>
	`${channelId.toString('hex')}:${direction}:${id}`;
const fail = (message: string): never => {
	throw new TapError(lightning.LightningErrorCode.InvalidState, message);
};
const peerKey = (peer: string): Buffer => Buffer.from(peer, 'hex');

/** RFQs, invoices, payments and exchange forwarding on native asset channels. */
export class NativeAssetPayments {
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
							data?.channel.fundedAssets.find((output) =>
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
	} {
		const node = this.requireNode();
		const result = {
			failed: 0,
			released: 0,
			settled: 0,
			retained: 0,
			quotesPruned: 0,
			invoicesPruned: 0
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
				const pending = [
					...state.htlcs.values(),
					...(state.signedLocalRemovals ?? [])
				].some((entry) => entry.direction === direction && entry.id === id);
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
			])
				liveHashes.add(htlc.paymentHash.toString('hex'));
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
		return result;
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
		const carrier = (info.dustLimitSatoshis + 1n) * 1000n;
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
	async createInvoice(params: {
		peer: Buffer;
		asset: rfq.AssetSpecifier;
		amount: bigint;
		description?: string;
		expirySeconds?: number;
		minFinalCltvExpiry?: number;
		routingFeeBaseMsat?: number;
		routingFeePpm?: number;
		routingCltvDelta?: number;
	}): Promise<
		native.node.ICreateInvoiceResult & {
			assetAmount: bigint;
			milliSatoshi: bigint;
			quote: rfq.AcceptedQuote;
		}
	> {
		const node = this.requireNode();
		this.reconcileReservations();
		this.selectChannel(params.peer, params.asset, params.amount);
		const lifetime = params.expirySeconds ?? 600;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 86400)
			fail('Invalid asset invoice expiry');
		const quote = await this.client!.requestQuote(params.peer, {
			version: 1,
			id: rfq.generateQuoteId(this.random),
			transferType: rfq.TransferType.ReceivePayment,
			expiry: this.now() + BigInt(lifetime),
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
		const expiry = Number(accepted.accept.expiry - this.now());
		if (!milliSatoshi || expiry < 1)
			fail('Asset quote has no payable value or has expired');
		const scid = Buffer.alloc(8);
		scid.writeBigUInt64BE(accepted.scid);
		const invoice = node.createInvoice({
			amountMsat: milliSatoshi,
			description: params.description ?? `Asset payment of ${params.amount}`,
			expiry,
			minFinalCltvExpiry: params.minFinalCltvExpiry,
			omitAutomaticRoutingHints: true,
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
			expiresAt: accepted.accept.expiry,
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
	async payInvoice(params: {
		channelId: Buffer;
		invoice: string;
		asset: rfq.AssetSpecifier;
		amountMsat?: bigint;
		maxFeeMsat?: bigint;
		quoteLifetimeSeconds?: number;
	}): Promise<{
		payment: native.node.IPaymentInfo;
		assetAmount: bigint;
		quote: rfq.AcceptedQuote;
	}> {
		const node = this.requireNode();
		this.reconcileReservations();
		const invoice = native.invoice.decode(params.invoice);
		if (
			invoice.network !== node.getNodeInfo().network ||
			BigInt(invoice.timestamp + (invoice.expiry ?? 3600)) <= this.now()
		)
			fail('Invoice is expired or belongs to another network');
		if (invoice.blindedPaths?.length)
			fail('Asset route payment requires a clear routing path');
		for (const bit of invoice.featureBits?.listSetBits() ?? [])
			if (
				bit % 2 === 0 &&
				![
					native.features.Feature.TLV_ONION,
					native.features.Feature.PAYMENT_SECRET,
					native.features.Feature.BASIC_MPP
				].includes(bit)
			)
				fail('Invoice requires an unsupported payment feature');
		const amountMsat = invoice.amountMsat ?? params.amountMsat;
		const destination = invoice.payeeNodeKey ?? invoice.recoveredPubkey;
		if (!destination || !amountMsat || amountMsat <= 0n)
			fail('Invoice amount and destination are required');
		const fee = params.maxFeeMsat ?? amountMsat! / 100n + 1000n;
		if (fee < 0n) fail('Payment fee limit cannot be negative');
		const selected = node.getAuxiliaryChannelInfo(params.channelId);
		if (!selected || !this.matches(selected, params.asset))
			fail('Selected channel does not carry the payment asset');
		const finalCltv = invoice.minFinalCltvExpiry ?? 18;
		const route = node.queryAuxiliaryRoute(
			params.channelId,
			destination!,
			amountMsat!,
			amountMsat! + fee,
			finalCltv,
			invoice.routingHints
		);
		if (!route || route.totalFeeMsat > fee)
			fail('No asset payment route within the fee limit');
		const routed = route!.hops[0].amountToForwardMsat;
		const lifetime = params.quoteLifetimeSeconds ?? 60;
		if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 3600)
			fail('Invalid quote lifetime');
		// A peer's asset invoice can name our own exchange quote. Reuse that exact
		// invoice-authorized quote when paying the peer directly.
		const directQuotes = new Map<string, lightning.StoredQuote>();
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
			if (route!.hops.length !== 1 || routed !== amountMsat)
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
		const current =
			node.getAuxiliaryChannelInfo(params.channelId) ??
			fail('Asset channel disappeared before payment');
		const prepared = this.prepareOutgoing(
			current,
			this.quotes.get(quote.peer, quote.request.id)!,
			invoice.paymentHash,
			routed
		);
		try {
			const payment = node.sendPaymentToRoute(
				route!,
				invoice.paymentHash,
				finalCltv,
				invoice.paymentSecret,
				amountMsat,
				undefined,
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
		if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
		this.maintenanceTimer = undefined;
		this.server?.close();
		this.client?.close();
		this.transport?.close();
		this.node = undefined;
	}
}
