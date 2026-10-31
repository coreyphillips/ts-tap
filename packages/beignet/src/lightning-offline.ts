import * as native from 'beignet/lightning';
import { encoding, lightning, rfq, tapchannelmsg as cmsg } from 'ts-tap';
import { decodeNativeAssetFunding } from './lightning-channel';
import { NativeAssetPayments } from './lightning-payments';

export interface NativeAssetOfflineOptions {
	node: native.node.LightningNode;
	payments: NativeAssetPayments;
	store: lightning.LightningStore;
	/** Explicitly opt into quoting and locking custody for receiving peers. */
	settlePolicy?: Omit<native.ffor.IFforSettlePolicy, 'acceptAssetTerms'>;
	onError?: (error: unknown) => void;
}
export interface NativeAssetOfflineRequest {
	channelId: Buffer;
	amounts: bigint[];
	settlementDeadline: number;
	voucherExpiry: number;
	feeBaseMsat?: number;
	feeProportionalMillionths?: number;
	quoteLifetimeSeconds?: number;
	/** Optional Bitcoin collateral per voucher for a larger unilateral sweep budget. */
	carrierMsat?: bigint;
}
interface Journal {
	version: 1;
	channelId: string;
	peer: string;
	epochId: string;
	terms: string;
	localCounter: string;
	localCommitment: string;
	remoteCommitment: string;
}
const prefix = 'tap/offline-custody/v1/';
const price = (
	rate: rfq.FixedPoint
): { numerator: bigint; denominator: bigint } => {
	rfq.requirePositiveRate(rate);
	let numerator = rfq.MILLI_SATOSHIS_PER_BTC * 10n ** BigInt(rate.scale);
	let denominator = rate.coefficient;
	let a = numerator,
		b = denominator;
	while (b) [a, b] = [b, a % b];
	numerator /= a;
	denominator /= a;
	rfq.checkAmount(numerator);
	rfq.checkAmount(denominator);
	return { numerator, denominator };
};
const slotCircuit = (row: Journal, slot: number): string =>
	`ffor:${row.channelId}:${row.epochId}:${slot}`;
const digest = (row: Journal, slot: number): string =>
	encoding
		.sha256(
			Buffer.from(row.epochId, 'hex'),
			Buffer.from(row.terms, 'hex'),
			Buffer.from(String(slot))
		)
		.toString('hex');

/** Fixed asset custody backed by a real RFQ and the native signed voucher protocol. */
export class NativeAssetOfflineReceive {
	private closed = false;
	private lastFailure: unknown;
	get error(): unknown {
		return this.lastFailure;
	}
	private readonly changed = (): void => {
		queueMicrotask(() => {
			if (this.closed) return;
			try {
				this.reconcile();
			} catch (error) {
				this.lastFailure = error;
				this.options.onError?.(error);
			}
		});
	};
	constructor(private readonly options: NativeAssetOfflineOptions) {
		if (options.settlePolicy)
			options.node.getChannelManager().setFforSettlePolicy({
				...options.settlePolicy,
				acceptAssetTerms: (channelId, terms, _values, epochId) => {
					try {
						this.reserve(channelId, epochId, terms, 'S');
						this.changed();
						return true;
					} catch {
						this.changed();
						return false;
					}
				}
			});
		options.node.on('ffor:state', this.changed);
		options.node.on('ffor:slot-resolved', this.changed);
		options.node.on('payment:received', this.changed);
		options.node.on('block:processed', this.changed);
		this.reconcile();
	}
	private reserve(
		channelId: Buffer,
		epochId: Buffer,
		terms: Readonly<native.ffor.IFforAssetTerms>,
		role: 'R' | 'S'
	): Journal {
		if (this.closed || this.lastFailure)
			throw new Error('Asset custody service is unavailable');
		const { node, payments, store } = this.options;
		const info = node.getAuxiliaryChannelInfo(channelId);
		const state = node.getRawChannel(channelId)?.getFullState();
		if (!info || !state || epochId.length !== 32)
			throw new Error('Unknown asset custody channel');
		const quote = payments.quotes.get(
			Buffer.from(info.peerPubkey, 'hex'),
			terms.quoteId
		);
		if (!quote || quote.origin !== (role === 'R' ? 'peer' : 'local'))
			throw new Error('Asset custody requires the correct durable peer quote');
		const request = rfq.decodeRequest(Buffer.from(quote.request, 'hex'));
		const accept = rfq.decodeAccept(Buffer.from(quote.accept, 'hex'));
		const specifier = lightning.quoteAssetSpecifier(request);
		const rate = price(lightning.quoteAssetRate(request, accept));
		if (
			request.transferType !== rfq.TransferType.ReceivePayment ||
			!!terms.assetId !== !!specifier.assetId ||
			!!terms.groupKey !== !!specifier.groupKey ||
			(terms.assetId && !terms.assetId.equals(specifier.assetId!)) ||
			(terms.groupKey && !terms.groupKey.equals(specifier.groupKey!)) ||
			terms.priceNumerator !== rate.numerator ||
			terms.priceDenominator !== rate.denominator
		)
			throw new Error('Asset custody terms differ from the accepted quote');
		const row: Journal = {
			version: 1,
			channelId: channelId.toString('hex'),
			peer: info.peerPubkey,
			epochId: epochId.toString('hex'),
			terms: native.ffor.encodeFforAssetTerms(terms).toString('hex'),
			localCounter: state.localHtlcCounter.toString(),
			localCommitment: state.localCommitmentNumber.toString(),
			remoteCommitment: state.remoteCommitmentNumber.toString()
		};
		const key = prefix + row.epochId;
		store.transaction((tx) => {
			const old = tx.get(key);
			if (old) {
				const prior = JSON.parse(old) as Journal;
				if (
					prior.terms !== row.terms ||
					prior.channelId !== row.channelId ||
					prior.peer !== row.peer
				)
					throw new Error('Asset custody epoch identity changed');
			} else {
				if (tx.keys(prefix).length >= 4096)
					throw new Error('Asset custody journal capacity exceeded');
				tx.put(key, JSON.stringify(row));
			}
		});
		for (let i = 0; i < terms.amounts.length; i++)
			payments.quotes.reserve(Buffer.from(row.peer, 'hex'), terms.quoteId, {
				circuit: slotCircuit(row, i + 1),
				paymentHash: digest(row, i + 1),
				assetAmount: terms.amounts[i].toString(),
				milliSatoshi: native.ffor
					.quoteFforAssetAmount(terms, terms.amounts[i])
					.toString()
			});
		return row;
	}
	/** Starts negotiation. Native invoice exposure remains gated on the signed ACTIVE state. */
	async start(
		request: NativeAssetOfflineRequest
	): Promise<{ epochId: Buffer; quote: rfq.AcceptedQuote }> {
		request = {
			...request,
			channelId: Buffer.from(request.channelId),
			amounts: [...request.amounts]
		};
		const { node, payments } = this.options;
		let info = node.getAuxiliaryChannelInfo(request.channelId);
		let state = node.getRawChannel(request.channelId)?.getFullState();
		if (
			this.closed ||
			!info ||
			!state?.auxiliaryState ||
			!request.amounts.length ||
			request.amounts.length > 483
		)
			throw new Error('Invalid asset custody request');
		const total = request.amounts.reduce((sum, amount) => {
			rfq.checkAmount(amount);
			if (!amount) throw new Error('Empty asset voucher');
			return sum + amount;
		}, 0n);
		rfq.checkAmount(total);
		if (total > info.remoteAssetBalance)
			throw new Error('Insufficient peer assets for custody');
		const funding = decodeNativeAssetFunding(info.channelData).channel;
		const specifier = funding.groupKey
			? { groupKey: funding.groupKey }
			: { assetId: funding.fundedAssets[0].assetId };
		const quote = await payments.requestReceiveQuote({
			peer: Buffer.from(info.peerPubkey, 'hex'),
			asset: specifier,
			amount: total,
			quoteLifetimeSeconds: request.quoteLifetimeSeconds
		});
		info = node.getAuxiliaryChannelInfo(request.channelId);
		state = node.getRawChannel(request.channelId)?.getFullState();
		if (
			this.closed ||
			!info ||
			!state?.auxiliaryState ||
			info.remoteAssetBalance < total ||
			info.peerPubkey !== quote.peer.toString('hex')
		)
			throw new Error('Asset custody channel changed while quoting');
		const rate = price(quote.assetRate);
		const latest = state.auxiliaryState.localCommitments.get(
			state.localCommitmentNumber
		);
		if (!latest) throw new Error('Missing signed asset custody allocation');
		const pool = cmsg
			.decodeCommitment(latest.customData)
			.remoteAssets.map((output) => ({
				assetId: output.assetId,
				amount: output.amount
			}))
			.sort((a, b) => Buffer.compare(a.assetId, b.assetId));
		const customRecords = request.amounts.map((amount) => {
			let remaining = amount;
			const balances: lightning.AssetBalance[] = [];
			for (const coin of pool) {
				const take = coin.amount < remaining ? coin.amount : remaining;
				if (take) {
					balances.push({ assetId: coin.assetId, amount: take });
					coin.amount -= take;
					remaining -= take;
				}
			}
			if (remaining)
				throw new Error(
					'Signed custody allocation cannot cover the voucher book'
				);
			return encoding.encodeTlvStreamSorted(
				[...lightning.htlcToCustomRecords({ balances })].map(
					([type, value]) => ({ type, value })
				)
			);
		});
		const dust =
			state.localConfig.dustLimitSatoshis > state.remoteConfig.dustLimitSatoshis
				? state.localConfig.dustLimitSatoshis
				: state.remoteConfig.dustLimitSatoshis;
		const dustCarrier = (dust + 1n) * 1000n;
		const minimumCarrier = dustCarrier > 354000n ? dustCarrier : 354000n;
		const carrier = request.carrierMsat ?? minimumCarrier;
		if (carrier < minimumCarrier)
			throw new Error('Asset custody carrier is below the channel dust bound');
		const terms: native.ffor.IFforAssetTerms = {
			...specifier,
			quoteId: quote.request.id,
			priceNumerator: rate.numerator,
			priceDenominator: rate.denominator,
			carrierMsat: carrier,
			amounts: [...request.amounts],
			customRecords
		};
		const epochId = native.crypto.randomBytes(32);
		this.reserve(request.channelId, epochId, terms, 'R');
		try {
			const started = node.startFforEpoch(request.channelId.toString('hex'), {
				epochId,
				assetTerms: terms,
				voucherAmountsMsat: terms.amounts.map((amount) =>
					native.ffor.quoteFforAssetAmount(terms, amount)
				),
				minPaymentMsat: 1n,
				settlementDeadline: request.settlementDeadline,
				voucherExpiry: request.voucherExpiry,
				feeBaseMsat: request.feeBaseMsat ?? 0,
				feeProportionalMillionths: request.feeProportionalMillionths ?? 0,
				concurrent: true,
				concurrentVersion: 2
			});
			if (!started.ok) throw new Error(started.error);
			return { epochId, quote };
		} finally {
			this.reconcile();
		}
	}
	/** Reconcile only native commitment outcomes or exact, never-admitted counter evidence. */
	reconcile(): { settled: number; released: number; retained: number } {
		const result = { settled: 0, released: 0, retained: 0 };
		const { node, payments, store } = this.options;
		for (const raw of store.transaction((tx) =>
			tx.keys(prefix).map((key) => tx.get(key)!)
		)) {
			const row = JSON.parse(raw) as Journal;
			if (
				row.version !== 1 ||
				!/^[0-9a-f]{64}$/.test(row.epochId) ||
				!/^[0-9a-f]{64}$/.test(row.channelId)
			)
				throw new Error('Invalid custody journal');
			const terms = native.ffor.decodeFforAssetTerms(
				Buffer.from(row.terms, 'hex')
			);
			const peer = Buffer.from(row.peer, 'hex');
			const quote = payments.quotes.get(peer, terms.quoteId);
			const channel = node.getRawChannel(Buffer.from(row.channelId, 'hex'));
			const state = channel?.getFullState();
			const epoch = channel?.getFforEpoch();
			const exact = epoch?.epochId.toString('hex') === row.epochId;
			const reliable =
				state &&
				!native.channel.isRecencyUnproven(state) &&
				!native.channel.mustNotBroadcastCommitment(state);
			const archives = node
				.getFforVoucherArchives(row.channelId)
				.filter((archive) => archive.epochId === row.epochId);
			const unadmitted =
				reliable &&
				(!exact || epoch!.state === native.ffor.FforState.ABORTED) &&
				!archives.length &&
				state.localHtlcCounter.toString() === row.localCounter &&
				state.htlcs.size === 0 &&
				!state.signedLocalRemovals?.length &&
				state.localCommitmentNumber.toString() === row.localCommitment &&
				state.remoteCommitmentNumber.toString() === row.remoteCommitment;
			let retained = false;
			for (let i = 0; i < terms.amounts.length; i++) {
				const circuit = slotCircuit(row, i + 1),
					reservation = quote?.reservations.find((r) => r.circuit === circuit);
				if (!reservation || reservation.state !== 'reserved') continue;
				if (
					reservation.paymentHash !== digest(row, i + 1) ||
					reservation.assetAmount !== terms.amounts[i].toString()
				)
					throw new Error('Custody quote reservation changed');
				const archive = archives.find((candidate) => candidate.slot === i + 1);
				if (
					archive &&
					archive.asset?.epochTermsHash !==
						encoding.sha256(Buffer.from(row.terms, 'hex')).toString('hex')
				)
					throw new Error('Custody archive terms changed');
				const outcome =
					archive?.outcome?.outcome ??
					(archive?.chainResolutions?.length
						? archive.chainResolutions.some((resolution) => resolution.preimage)
							? 'fulfilled'
							: 'cancelled'
						: reliable && exact
						? epoch!.voucherOutcomes?.[i]?.outcome
						: undefined);
				if (outcome) {
					payments.quotes.resolve(
						peer,
						terms.quoteId,
						circuit,
						outcome === 'fulfilled' ? 'settled' : 'failed'
					);
					result.settled++;
				} else if (unadmitted) {
					payments.quotes.releaseUnadmitted(
						peer,
						terms.quoteId,
						circuit,
						reservation.paymentHash
					);
					result.released++;
				} else {
					retained = true;
					result.retained++;
				}
			}
			if (!retained) store.transaction((tx) => tx.remove(prefix + row.epochId));
		}
		this.lastFailure = undefined;
		return result;
	}
	invoice(
		channelId: Buffer,
		slot: number,
		description?: string
	): ReturnType<native.node.LightningNode['createFforVoucherInvoice']> {
		if (this.closed) throw new Error('Asset custody service is closed');
		return this.options.node.createFforVoucherInvoice(
			channelId.toString('hex'),
			slot,
			description
		);
	}
	close(): void {
		this.closed = true;
		this.options.node.off('ffor:state', this.changed);
		this.options.node.off('ffor:slot-resolved', this.changed);
		this.options.node.off('payment:received', this.changed);
		this.options.node.off('block:processed', this.changed);
	}
}
