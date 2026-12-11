import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { lightningStore, NOMINAL_ASSET_RATE } from '../src/lightning';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryForwardRequest,
	IAuxiliaryIncomingHtlc
} from '../src/lightning-engine';
import { AssetPayments } from '../src/lightning-payments';
import {
	fakeBackend,
	FUNDED_ASSET,
	innards,
	KEY,
	payable,
	quotingPeer,
	startedService,
	tick,
	withAssetEngine
} from './lightning-fakes';
import {
	overlayOutcomes,
	PROFILE,
	withProfileChannel
} from './lightning-profile-fixture';

const PEER = KEY.toString('hex');
const ASSET = Buffer.alloc(32, 0x41);
const QUOTE = Buffer.alloc(32, 3);
/** The payment hash of an asset invoice made here. */
const HASH = Buffer.alloc(32, 4);
/** A payment hash this wallet knows nothing of. */
const UNKNOWN = Buffer.alloc(32, 5);
/** The engine's units of a profile HTLC, by issuance. */
const allocations = [{ assetId: FUNDED_ASSET.toString('hex'), units: 25n }];
const T5 =
	'this wallet takes no asset payment over a channel of the private splice profile yet';
const T6 =
	'this node forwards no payment over a channel of the private splice profile yet';
const { RECEIVED } = native.channel.HtlcDirection;

const thrown = (run: () => unknown): { code?: string; message?: string } => {
	try {
		run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};

/**
 * The payments alone over an extension store, with an asset invoice made
 * here for `HASH` under a quote of the peer, and every error they report.
 */
const payments = (): {
	backend: ReturnType<typeof fakeBackend>;
	payments: AssetPayments;
	errors: unknown[];
} => {
	const backend = fakeBackend();
	const store = lightningStore(backend);
	const request: rfq.QuoteRequest = {
		version: 1,
		id: QUOTE,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: 200n,
		inAsset: { assetId: ASSET },
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 5000n
	};
	const quote = new rfq.QuoteSession(KEY, request, 100n).receive(
		KEY,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id: QUOTE,
			expiry: 200n,
			signature: Buffer.alloc(64),
			inAssetRate: NOMINAL_ASSET_RATE,
			outAssetRate: rfq.BTC_RATE
		}),
		100n
	) as rfq.AcceptedQuote;
	new lightning.QuoteBook(store, { now: (): bigint => 100n }).put(
		quote,
		'peer'
	);
	new lightning.AssetInvoiceBook(store).put({
		paymentHash: HASH,
		asset: { assetId: ASSET },
		amount: 5000n,
		milliSatoshi: 5_000_000n,
		expiresAt: 200n,
		quotes: [{ peer: KEY, id: QUOTE, rate: quote.assetRate }]
	});
	const errors: unknown[] = [];
	return {
		backend,
		errors,
		payments: new AssetPayments({
			store,
			chainParamsHrp: 'taprt',
			now: (): bigint => 100n,
			onError: (error): number => errors.push(error),
			forwarding: (): boolean => true
		})
	};
};

const incoming = (
	over: Partial<IAuxiliaryIncomingHtlc> = {}
): IAuxiliaryIncomingHtlc => ({
	state: { auxiliaryState: {} } as never,
	peerPubkey: PEER,
	channelId: Buffer.alloc(32, 1),
	htlcId: 0n,
	paymentHash: HASH,
	wireAmountMsat: 354_000n,
	customRecords: new Map(),
	hopPayload: {},
	isFinalHop: true,
	acceptedHtlcs: [],
	...over
});

describe('a channel of the private splice profile beside the overlay', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it("K1: reads a profile channel whose info the engine leaves undefined as today: the overlay's lists, limits, quotes, payments, closes and resume as with no such channel, and its by-id refusals in today's texts", async () => {
		const absent = await overlayOutcomes('absent');
		const left = await overlayOutcomes('undefined');
		expect(left).to.deep.equal(absent);
		expect(left[0]).to.match(
			/^channels: \[\{"pendingChannelId".*"channelId":"(01){32}"/
		);
		expect(left).to.include(
			'quotePayment over the profile channel: refused ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: no open asset channel carries this asset'
		);
		expect(left).to.include(
			'closeChannel of the profile channel: refused ERR_BEIGNET_LN_UNKNOWN_CHANNEL ERR_BEIGNET_LN_UNKNOWN_CHANNEL: no asset channel has this channel ID'
		);
		expect(left).to.include(
			"payInvoice in parts, the second over the profile channel: refused ERR_BEIGNET_LN_UNKNOWN_CHANNEL ERR_BEIGNET_LN_UNKNOWN_CHANNEL: a channel of the payment is no longer an open asset channel of the quote's peer for the asset"
		);
	});

	it('K1: leaves a profile channel whose info the engine answers out of every overlay entry point, each giving what it gives with that info undefined', async () => {
		expect(await overlayOutcomes('answered')).to.deep.equal(
			await overlayOutcomes('undefined')
		);
	});

	it("K2: answers an overlay channel's info as the node gives it, and none for a channel of the profile or of any kind this wallet does not know", () => {
		const made = startedService();
		const overlay = payable(made, 25n).channel.info;
		const own = innards(made.service).payments as unknown as AssetPayments;
		withProfileChannel(made, true);
		expect(own.overlayInfo(overlay.channelId)).to.equal(overlay);
		expect(own.overlayInfo(PROFILE)).to.equal(undefined);
		expect(own.listChannels()).to.deep.equal([overlay]);
		// An info that reads as the overlay's in every field but its kind.
		const later = startedService();
		const info = payable(later, 25n).channel.info;
		withProfileChannel(later, true, () => ({ ...info, kind: 'later' }));
		const theirs = innards(later.service).payments as unknown as AssetPayments;
		expect(theirs.overlayInfo(PROFILE)).to.equal(undefined);
		expect(theirs.listChannels()).to.deep.equal([info]);
	});

	for (const answered of [false, true])
		it(`K3: takes the failed outcome of a refused profile HTLC whose channel info is ${answered ? 'answered' : 'undefined'}: no reservation read, no error, no unmatched entry, and onHtlc told once`, async () => {
			const made = startedService();
			payable(made, 25n);
			quotingPeer(made);
			withProfileChannel(made, answered);
			const told: unknown[] = [];
			const service = made.service as unknown as {
				htlcResolved(outcome: unknown): void;
			};
			const take = service.htlcResolved.bind(service);
			service.htlcResolved = (outcome): void => {
				told.push(outcome);
				take(outcome);
			};
			const book = (): unknown =>
				new lightning.QuoteBook(made.store, {
					now: (): bigint => made.clock.now
				})
					.list()
					.map((quote) => [quote.id, quote.reservations]);
			const before = book();
			const paymentHash = Buffer.alloc(32, 9);
			(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
				.onHtlcResolved!({
				htlcId: 0n,
				direction: RECEIVED,
				paymentHash,
				auxiliaryAmount: 25n,
				customRecords: new Map(),
				allocations,
				outcome: 'failed',
				peerPubkey: PEER,
				channelId: PROFILE
			} as never);
			for (let i = 0; i < 5; i++) await tick();
			expect(made.errors).to.deep.equal([]);
			expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
			expect(book()).to.deep.equal(before);
			expect(told).to.deep.equal([
				{
					direction: 'received',
					channelId: PROFILE,
					peer: KEY,
					paymentHash,
					htlcId: 0n,
					assetAmount: 25n,
					outcome: 'failed'
				}
			]);
		});

	it('V1: refuses a profile HTLC, one with no channel state or one with allocations, with ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED before any read or reservation, and values an overlay HTLC as before', () => {
		const made = payments();
		const value = made.payments.hooks.valueIncomingHtlc!;
		const profile = [
			incoming({ state: undefined }),
			incoming({ allocations, hostRecord: Buffer.alloc(32, 1) })
		];
		const rows = new Map(made.backend.rows);
		for (const context of profile)
			for (const paymentHash of [HASH, UNKNOWN])
				expect(thrown(() => value({ ...context, paymentHash }))).to.include({
					code: 'ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED',
					message: 'ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED: ' + T5
				});
		expect(made.backend.rows).to.deep.equal(rows);
		expect(made.payments.quotes.get(KEY, QUOTE)!.reservations).to.deep.equal(
			[]
		);
		// Overlay HTLCs, as before: Bitcoin for an invoice the engine made,
		// none of this wallet's, and Bitcoin for an asset invoice refused.
		expect(
			value(
				incoming({
					paymentHash: UNKNOWN,
					invoice: { paymentHash: UNKNOWN.toString('hex'), bolt11: 'lnbcrt1' }
				})
			)
		).to.equal(354_000n);
		expect(value(incoming({ paymentHash: UNKNOWN }))).to.equal(undefined);
		expect(thrown(() => value(incoming())).message).to.equal(
			'ERR_BEIGNET_LN_PAYMENT: an asset invoice is paid with its asset, never with Bitcoin'
		);
		// With the store unreadable, the profile HTLC is still refused by
		// name, and the overlay's reaches the store.
		made.backend.broken = 'get';
		for (const context of profile)
			expect(thrown(() => value(context)).message).to.equal(
				'ERR_BEIGNET_LN_PAYMENT_UNSUPPORTED: ' + T5
			);
		expect(thrown(() => value(incoming())).message).to.equal(
			"ERR_LIGHTNING_STORAGE: the node's storage refused a read"
		);
	});

	it('F1: refuses a forward with a leg over a channel of the profile, in, out or both, with ERR_BEIGNET_LN_PAYMENT before any quote is read', () => {
		const made = payments();
		const reads: string[] = [];
		const book = made.payments.quotes as unknown as Record<
			string,
			(...args: unknown[]) => unknown
		>;
		for (const name of [
			'findByScid',
			'list',
			'get',
			'reserveAll',
			'releaseUnadmitted'
		])
			book[name] = (): never => {
				reads.push(name);
				throw new Error('quote store read');
			};
		const plain = {
			channelId: Buffer.alloc(32, 0x42),
			peerPubkey: PEER,
			htlcId: 0n,
			wireAmountMsat: 355_000n,
			cltvExpiry: 500,
			customRecords: new Map(),
			auxiliaryChannel: false
		};
		const profileIn = {
			...plain,
			channelId: PROFILE,
			auxiliaryAmount: 25n,
			auxiliaryChannel: true,
			kind: 'profile' as const,
			allocations,
			hostRecord: Buffer.alloc(32, 1)
		};
		const profileOut = {
			channelId: Buffer.alloc(32, 0x78),
			peerPubkey: PEER,
			auxiliaryChannel: true,
			kind: 'profile' as const
		};
		const request = (
			over: Partial<IAuxiliaryForwardRequest>
		): IAuxiliaryForwardRequest => ({
			paymentHash: Buffer.alloc(32, 0x41),
			incoming: plain,
			shortChannelId: Buffer.alloc(8, 0x55),
			amountToForwardMsat: 20_000n,
			outgoingCltvExpiry: 400,
			...over
		});
		for (const refused of [
			request({ incoming: profileIn }),
			request({ outgoing: profileOut }),
			request({ incoming: profileIn, outgoing: profileOut })
		])
			expect(thrown(() => made.payments.prepareForward(refused))).to.include({
				code: 'ERR_BEIGNET_LN_PAYMENT',
				message: 'ERR_BEIGNET_LN_PAYMENT: ' + T6
			});
		expect(reads).to.deep.equal([]);
		expect(made.errors).to.deep.equal([]);
		// A forward of the overlay still reads the book.
		expect(
			thrown(() => made.payments.prepareForward(request({}))).message
		).to.equal('quote store read');
		expect(reads[0]).to.equal('findByScid');
	});
});
