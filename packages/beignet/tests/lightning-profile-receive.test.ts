import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { NOMINAL_ASSET_RATE } from '../src/lightning';
import type { IAuxiliaryIncomingHtlc } from '../src/lightning-engine';
import { AssetPayments } from '../src/lightning-payments';
import {
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import {
	GROUP_X,
	GROUP_Y,
	profileChannelWith
} from './lightning-profile-fixture';

const PEER = KEY.toString('hex');
const QUOTE = Buffer.alloc(32, 3);
const HASH = Buffer.alloc(32, 4);
/** The channel `profileChannelWith` puts first. */
const PROFILE = Buffer.alloc(32, 0x77);
const T10 =
	'the asset ledger of this channel cannot be read, so nothing is sent or taken over it';
const T12 =
	'an HTLC of the private splice profile carries its units in allocations';
const FORM =
	'an asset HTLC carries an asset amount and the quote it is paid under';
const { RECEIVED } = native.channel.HtlcDirection;

const thrown = (run: () => unknown): { code?: string; message?: string } => {
	try {
		run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};
const units = (
	assetId: Buffer,
	amount: bigint
): { assetId: string; units: bigint } => ({
	assetId: assetId.toString('hex'),
	units: amount
});

/**
 * A started service with an asset invoice made here for `HASH`, of 25 units
 * of `specifier` under a receive quote of the peer at one unit a satoshi,
 * and with a channel of the profile (its opening in the store) unless
 * `overlay`, when the channel is the overlay's.
 */
const receiving = (
	options: {
		overlay?: boolean;
		grouped?: boolean;
		inParts?: boolean;
	} = {}
): {
	made: Started;
	value: (context: IAuxiliaryIncomingHtlc) => bigint | undefined;
	bolt11?: string;
	reservations: () => unknown[];
} => {
	const made = startedService();
	const specifier = options.grouped
		? { groupKey: GROUP }
		: { assetId: FUNDED_ASSET };
	if (options.overlay) payable(made, 25n);
	else
		profileChannelWith(made, {
			assets: options.grouped
				? [
						{ assetId: GROUP_X, local: 10n, peer: 50n },
						{ assetId: GROUP_Y, local: 30n, peer: 50n }
					]
				: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			...(options.grouped ? { group: GROUP } : {})
		});
	const request: rfq.QuoteRequest = {
		version: 1,
		id: QUOTE,
		transferType: rfq.TransferType.ReceivePayment,
		expiry: made.clock.now + 600n,
		inAsset: specifier,
		outAsset: { assetId: Buffer.alloc(32) },
		maxInAsset: 25n
	};
	const quote = new rfq.QuoteSession(KEY, request, made.clock.now).receive(
		KEY,
		rfq.RFQ_ACCEPT_TYPE,
		rfq.encodeAccept({
			version: 1,
			id: QUOTE,
			expiry: made.clock.now + 600n,
			signature: Buffer.alloc(64),
			inAssetRate: NOMINAL_ASSET_RATE,
			outAssetRate: rfq.BTC_RATE
		}),
		made.clock.now
	) as rfq.AcceptedQuote;
	const book = new lightning.QuoteBook(made.store, {
		now: (): bigint => made.clock.now
	});
	book.put(quote, 'peer');
	new lightning.AssetInvoiceBook(made.store).put({
		paymentHash: HASH,
		asset: specifier,
		amount: 25n,
		milliSatoshi: 25_000n,
		expiresAt: made.clock.now + 600n,
		quotes: [{ peer: KEY, id: QUOTE, rate: quote.assetRate }]
	});
	let bolt11: string | undefined;
	if (options.inParts) {
		const { Feature, FeatureFlags } = native.features;
		const featureBits = FeatureFlags.empty();
		featureBits.setCompulsory(Feature.TLV_ONION);
		featureBits.setCompulsory(Feature.PAYMENT_SECRET);
		featureBits.setOptional(Feature.BASIC_MPP);
		bolt11 = native.invoice.encode({
			network: native.invoice.Network.REGTEST,
			amountMsat: 25_000n,
			timestamp: Number(made.clock.now),
			paymentHash: HASH,
			paymentSecret: Buffer.alloc(32, 7),
			description: 'in parts',
			expiry: 600,
			minFinalCltvExpiry: 18,
			featureBits,
			privateKey: Buffer.from('00'.repeat(31) + '01', 'hex')
		});
	}
	const payments = innards(made.service).payments as unknown as AssetPayments;
	return {
		made,
		value: payments.hooks.valueIncomingHtlc!,
		bolt11,
		reservations: (): unknown[] =>
			book.list().flatMap((stored) =>
				stored.reservations.map((reservation) => ({
					quote: stored.id,
					circuit: reservation.circuit,
					paymentHash: reservation.paymentHash,
					assetAmount: reservation.assetAmount,
					state: reservation.state
				}))
			)
	};
};

/** The engine's context of an HTLC that came in over the profile channel. */
const profileHtlc = (
	over: Partial<IAuxiliaryIncomingHtlc> = {}
): IAuxiliaryIncomingHtlc => ({
	peerPubkey: PEER,
	channelId: PROFILE,
	htlcId: 0n,
	paymentHash: HASH,
	wireAmountMsat: 355_000n,
	customRecords: new Map(),
	allocations: [units(FUNDED_ASSET, 25n)],
	hostRecord: QUOTE,
	hopPayload: { amountToForwardMsat: 25_000n },
	isFinalHop: true,
	acceptedHtlcs: [],
	...over
});

/** The same HTLC over the overlay channel: its units and quote in its records. */
const overlayHtlc = (
	made: Started,
	over: Partial<IAuxiliaryIncomingHtlc> = {}
): IAuxiliaryIncomingHtlc => ({
	state: made.node.channels[0].state as never,
	peerPubkey: PEER,
	channelId: made.node.channels[0].info.channelId,
	htlcId: 0n,
	paymentHash: HASH,
	wireAmountMsat: 355_000n,
	customRecords: lightning.htlcToCustomRecords({
		balances: [{ assetId: FUNDED_ASSET, amount: 25n }],
		rfqId: QUOTE
	}),
	hopPayload: { amountToForwardMsat: 25_000n },
	isFinalHop: true,
	acceptedHtlcs: [],
	...over
});

describe('receives over a channel of the private splice profile', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it("R1: values a profile HTLC by the core, with the reservation on its received circuit under the record's quote for the allocations' sum, at the overlay's value for the same records, one HTLC and a set of two parts at what each declares", () => {
		const profile = receiving();
		const overlay = receiving({ overlay: true });
		const valued = profile.value(profileHtlc());
		expect(valued).to.equal(overlay.value(overlayHtlc(overlay.made)));
		expect(valued).to.equal(25_000n);
		const circuit = `${PROFILE.toString('hex')}:${RECEIVED}:0`;
		expect(profile.reservations()).to.deep.equal([
			{
				quote: QUOTE.toString('hex'),
				circuit,
				paymentHash: HASH.toString('hex'),
				assetAmount: '25',
				state: 'reserved'
			}
		]);
		// Two issuances of a group: the units by allocation, summed.
		const grouped = receiving({ grouped: true });
		expect(
			grouped.value(
				profileHtlc({
					allocations: [units(GROUP_X, 10n), units(GROUP_Y, 15n)]
				})
			)
		).to.equal(25_000n);
		expect(grouped.reservations()).to.deep.include({
			quote: QUOTE.toString('hex'),
			circuit,
			paymentHash: HASH.toString('hex'),
			assetAmount: '25',
			state: 'reserved'
		});
		// A set of two parts, each worth what it declares.
		const parts = receiving({ inParts: true });
		const invoice = {
			paymentHash: HASH.toString('hex'),
			bolt11: parts.bolt11!
		};
		expect(
			parts.value(
				profileHtlc({
					allocations: [units(FUNDED_ASSET, 12n)],
					hopPayload: { amountToForwardMsat: 12_000n, totalMsat: 25_000n },
					invoice
				})
			)
		).to.equal(12_000n);
		expect(
			parts.value(
				profileHtlc({
					htlcId: 1n,
					allocations: [units(FUNDED_ASSET, 13n)],
					hopPayload: { amountToForwardMsat: 13_000n, totalMsat: 25_000n },
					invoice,
					acceptedHtlcs: [
						{ channelId: PROFILE, htlcId: 0n, amountMsat: 12_000n }
					]
				})
			)
		).to.equal(13_000n);
		expect(
			parts
				.reservations()
				.map((row) => (row as { assetAmount: string }).assetAmount)
		).to.deep.equal(['12', '13']);
	});

	it('R2: refuses a profile HTLC with the text of each check, before any quote is read', () => {
		const made = receiving();
		const book = (
			innards(made.made.service).payments as unknown as AssetPayments
		).quotes as unknown as Record<string, (...args: unknown[]) => unknown>;
		const reads: string[] = [];
		for (const name of [
			'get',
			'list',
			'reserve',
			'reserveAll',
			'put',
			'findByScid'
		])
			book[name] = (): never => {
				reads.push(name);
				throw new Error('quote store read');
			};
		const payment = (text: string): { code: string; message: string } => ({
			code: 'ERR_BEIGNET_LN_PAYMENT',
			message: 'ERR_BEIGNET_LN_PAYMENT: ' + text
		});
		const cases: [Partial<IAuxiliaryIncomingHtlc>, string][] = [
			[{ allocations: undefined, hostRecord: undefined }, T12],
			[{ isFinalHop: false }, 'this wallet forwards no asset payments'],
			[{ allocations: [] }, FORM],
			[{ allocations: [units(FUNDED_ASSET, 0n)] }, FORM],
			[{ hostRecord: undefined }, FORM],
			[{ hostRecord: Buffer.alloc(31, 3) }, FORM],
			[{ hostRecord: Buffer.alloc(33, 3) }, FORM],
			[
				{ allocations: [units(GROUP_X, 25n)] },
				'the HTLC names an asset the channel was not funded with'
			],
			[
				{ hostRecord: Buffer.alloc(32, 8) },
				'the invoice does not name this peer and quote'
			],
			[
				{ allocations: [units(FUNDED_ASSET, 24n)] },
				'the HTLC carries less of the asset than the invoice asks for'
			]
		];
		for (const [over, text] of cases)
			expect(
				thrown(() => made.value(profileHtlc(over))),
				text
			).to.include(payment(text));
		// The ledger of the channel cannot be read: its opening's funding
		// record is gone.
		for (const key of [...made.made.backend.rows.keys()])
			if (key.includes('/dual-opening/v1/final/'))
				made.made.backend.rows.delete(key);
		expect(thrown(() => made.value(profileHtlc()))).to.include(payment(T10));
		expect(reads).to.deep.equal([]);
	});

	it('R3: values again a part valued before the service started, by its record and allocations, and refuses one that was not with ERR_BEIGNET_LN_NOT_READY', () => {
		const made = receiving();
		expect(made.value(profileHtlc())).to.equal(25_000n);
		const before = new AssetPayments({
			store: made.made.store,
			chainParamsHrp: 'taprt',
			now: (): bigint => made.made.clock.now,
			ready: (): boolean => false
		});
		const value = before.hooks.valueIncomingHtlc!;
		expect(value(profileHtlc())).to.equal(25_000n);
		expect(thrown(() => value(profileHtlc({ htlcId: 1n })))).to.include({
			code: 'ERR_BEIGNET_LN_NOT_READY'
		});
		// Another record or other units were not valued before.
		expect(
			thrown(() => value(profileHtlc({ hostRecord: Buffer.alloc(32, 8) })))
		).to.include({
			code: 'ERR_BEIGNET_LN_NOT_READY'
		});
		expect(
			thrown(() =>
				value(profileHtlc({ allocations: [units(FUNDED_ASSET, 26n)] }))
			)
		).to.include({ code: 'ERR_BEIGNET_LN_NOT_READY' });
	});

	it('R4: refuses an HTLC with no channel state and no allocations with T12', () => {
		const made = receiving({ overlay: true });
		expect(
			thrown(() => made.value({ ...overlayHtlc(made.made), state: undefined }))
		).to.include({
			code: 'ERR_BEIGNET_LN_PAYMENT',
			message: 'ERR_BEIGNET_LN_PAYMENT: ' + T12
		});
		expect(made.reservations()).to.deep.equal([]);
	});

	it('R4: values an overlay HTLC as before', () => {
		const made = receiving({ overlay: true });
		expect(made.value(overlayHtlc(made.made))).to.equal(25_000n);
		expect(made.reservations()).to.have.length(1);
	});
});
