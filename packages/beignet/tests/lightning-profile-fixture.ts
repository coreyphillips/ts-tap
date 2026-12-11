import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { lightning, rfq } from 'ts-tap';
import type { IProfileChannelInfo } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	FUNDED_ASSET,
	innards,
	KEY,
	payable,
	quotingPeer,
	startedService,
	type Started
} from './lightning-fakes';

/** A channel of the private splice profile beside the overlay's: no raw `Channel`. */
export const PROFILE = Buffer.alloc(32, 0x77);
const ROWS = 'tap/ln/tap/channel/v1/';
/** The payee of the payment in parts: its key is twice the generator point. */
const PAYEE_KEY = Buffer.from('00'.repeat(31) + '02', 'hex');

/**
 * The engine's info of a channel of the profile, as it answers a host that
 * declares the payments version: no channel data and no unit balances.
 */
export const profileInfo = (): IProfileChannelInfo => ({
	kind: 'profile',
	channelId: Buffer.from(PROFILE),
	temporaryChannelId: Buffer.from(PROFILE),
	peerPubkey: KEY.toString('hex'),
	state: native.channel.ChannelState.NORMAL,
	channelData: Buffer.alloc(0),
	nextLocalHtlcId: 0n,
	localBalanceMsat: 10_000_000n,
	remoteBalanceMsat: 10_000_000n,
	dustLimitSatoshis: 354n,
	shortChannelId: Buffer.alloc(8, 0x77),
	htlcs: []
});

/**
 * Lists `PROFILE` on the fake node and answers its info: the profile's,
 * `info`'s when given, or undefined, as an engine answers a host that
 * declares no payments version. The node has no raw `Channel` for it.
 */
export const withProfileChannel = (
	started: Started,
	answered: boolean,
	info: () => unknown = profileInfo
): void => {
	const node = started.node as unknown as Record<
		string,
		(...args: unknown[]) => unknown
	>;
	const list = node.listChannels.bind(node);
	const read = node.getAuxiliaryChannelInfo.bind(node);
	const raw = node.getRawChannel.bind(node);
	node.listChannels = (): unknown => [
		...(list() as { channelId: Buffer }[]),
		{ channelId: Buffer.from(PROFILE) }
	];
	node.getAuxiliaryChannelInfo = (id: unknown): unknown =>
		(id as Buffer).equals(PROFILE) ? (answered ? info() : undefined) : read(id);
	node.getRawChannel = (id: unknown): unknown =>
		(id as Buffer).equals(PROFILE) ? null : raw(id);
};

/** A result or a refusal, as text, so that two runs compare whole. */
const said = async (call: string, run: () => unknown): Promise<string> => {
	try {
		const result = await run();
		return (
			call +
			': ' +
			JSON.stringify(result, function (this: unknown, key, value): unknown {
				const held = (this as Record<string, unknown>)[key];
				if (Buffer.isBuffer(held)) return held.toString('hex');
				return typeof value === 'bigint' ? value.toString() + 'n' : value;
			})
		);
	} catch (error) {
		const { code, message } = error as { code?: string; message?: string };
		return `${call}: refused ${code} ${message}`;
	}
};

/**
 * A payment in parts under a quote of the peer, one part over each of
 * `channels` in that order, for an invoice that offers basic_mpp.
 */
const inParts = (made: Started, channels: Buffer[], seed: number): Buffer => {
	const preimage = Buffer.alloc(32, seed);
	const paymentHash = createHash('sha256').update(preimage).digest();
	const { Feature, FeatureFlags } = native.features;
	const featureBits = FeatureFlags.empty();
	featureBits.setCompulsory(Feature.TLV_ONION);
	featureBits.setCompulsory(Feature.PAYMENT_SECRET);
	featureBits.setOptional(Feature.BASIC_MPP);
	const amountMsat = 50_000n;
	const invoice = native.invoice.encode({
		network: native.invoice.Network.REGTEST,
		amountMsat,
		timestamp: Number(made.clock.now),
		paymentHash,
		paymentSecret: Buffer.alloc(32, 7),
		description: 'in parts',
		expiry: 3600,
		minFinalCltvExpiry: 18,
		featureBits,
		privateKey: PAYEE_KEY
	});
	const quoteId = Buffer.alloc(32, seed + 1);
	const expiry = made.clock.now + 600n;
	const request: rfq.QuoteRequest = {
		version: 1,
		id: quoteId,
		transferType: rfq.TransferType.PayInvoice,
		expiry,
		inAsset: { assetId: Buffer.alloc(32) },
		outAsset: { assetId: FUNDED_ASSET },
		maxInAsset: amountMsat,
		minOutAsset: amountMsat,
		executionPolicy: rfq.ExecutionPolicy.FillOrKill
	};
	new lightning.QuoteBook(made.store, {
		now: (): bigint => made.clock.now
	}).put(
		new rfq.QuoteSession(KEY, request, made.clock.now).receive(
			KEY,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({
				version: 1,
				id: quoteId,
				expiry,
				signature: Buffer.alloc(64),
				inAssetRate: rfq.BTC_RATE,
				outAssetRate: { coefficient: 100_000_000n, scale: 0 }
			}),
			made.clock.now
		) as rfq.AcceptedQuote,
		'peer'
	);
	made.backend.set(
		ROWS + 'pay-quote/' + quoteId.toString('hex'),
		JSON.stringify({
			invoice,
			asset: { assetId: FUNDED_ASSET.toString('hex') },
			channelId: channels[0].toString('hex'),
			paymentHash: paymentHash.toString('hex'),
			assetAmount: '50',
			expiresAt: expiry.toString(),
			parts: channels.map((channel) => ({
				channelId: channel.toString('hex'),
				valueMsat: '25000'
			}))
		})
	);
	return quoteId;
};

/**
 * What each overlay entry point gives, in one order, on a started service
 * with one overlay channel and, unless `profile` is 'absent', `PROFILE`
 * listed beside it with its info answered or undefined. The platform's
 * random source is made a counter for the run, so two runs give the same
 * quote IDs. Call inside `withAssetEngine()`.
 */
export const overlayOutcomes = async (
	profile: 'absent' | 'undefined' | 'answered'
): Promise<string[]> => {
	const random = globalThis.crypto;
	let next = 0;
	Object.defineProperty(random, 'getRandomValues', {
		configurable: true,
		writable: true,
		value: <T extends ArrayBufferView | null>(array: T): T => {
			const bytes = new Uint8Array(
				array!.buffer,
				array!.byteOffset,
				array!.byteLength
			);
			for (let i = 0; i < bytes.length; i += 32)
				bytes.set(
					createHash('sha256')
						.update(String(next++))
						.digest()
						.subarray(0, bytes.length - i),
					i
				);
			return array;
		}
	});
	try {
		const made = startedService();
		const paying = payable(made, 25n);
		quotingPeer(made);
		if (profile !== 'absent') withProfileChannel(made, profile === 'answered');
		const s = made.service;
		const asset = { assetId: FUNDED_ASSET };
		const overlay = paying.channel.info.channelId;
		const second = inParts(made, [overlay, PROFILE], 0x5b);
		const first = inParts(made, [PROFILE, overlay], 0x5d);
		const payments = innards(s).payments as unknown as AssetPayments;
		return [
			await said('channels', () => s.channels()),
			await said('paymentLimits', () => s.paymentLimits()),
			await said('quoteInvoice', () => s.quoteInvoice({ asset, amount: 10n })),
			await said('quotePayment', () =>
				s.quotePayment({ invoice: paying.invoice, asset })
			),
			await said('quotePayment over the profile channel', () =>
				s.quotePayment({ invoice: paying.invoice, asset, channelId: PROFILE })
			),
			await said('payInvoice', () => paying.pay()),
			await said('quotePayment of the payments over the profile channel', () =>
				payments.quotePayment({
					invoice: paying.invoice,
					asset,
					channelId: PROFILE
				})
			),
			await said(
				'payInvoice in parts, the second over the profile channel',
				() => s.payInvoice({ quoteId: second, maxAssetAmount: 50n })
			),
			await said(
				'payInvoice in parts, the first over the profile channel',
				() => s.payInvoice({ quoteId: first, maxAssetAmount: 50n })
			),
			await said('closeChannel of the profile channel', () =>
				s.closeChannel({ channelId: PROFILE })
			),
			await said('resume', () => s.resume()),
			await said('channels after', () => s.channels()),
			await said('paymentLimits after', () => s.paymentLimits())
		];
	} finally {
		delete (random as unknown as Record<string, unknown>).getRandomValues;
	}
};
