import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { NOMINAL_ASSET_RATE } from '../src/lightning';
import type { IAuxiliaryChannelConfig } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	FUNDED_ASSET,
	innards,
	KEY,
	payable,
	startedService,
	tick,
	withAssetEngine,
	type FakeChannel,
	type Started
} from './lightning-fakes';
import { profileChannelWith } from './lightning-profile-fixture';

const PEER = KEY.toString('hex');
const QUOTE = Buffer.alloc(32, 3);
const HASH = Buffer.alloc(32, 4);
const OTHER = Buffer.alloc(32, 6);
const { OFFERED, RECEIVED } = native.channel.HtlcDirection;
const { COMMITTED } = native.channel.HtlcState;
const allocations = [{ assetId: FUNDED_ASSET.toString('hex'), units: 25n }];

const payments = (made: Started): AssetPayments =>
	innards(made.service).payments as unknown as AssetPayments;
const hooks = (made: Started): IAuxiliaryChannelConfig =>
	made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig;
const book = (made: Started): lightning.QuoteBook =>
	new lightning.QuoteBook(made.store, { now: (): bigint => made.clock.now });
/** Every reservation, by its quote, circuit and hash. */
const reservations = (made: Started): string[] =>
	book(made)
		.list()
		.flatMap((quote) =>
			quote.reservations.map(
				(r) =>
					`${quote.id.slice(0, 4)} ${r.circuit.slice(65)} ${r.paymentHash.slice(0, 4)} ${r.assetAmount} ${r.state}`
			)
		)
		.sort();

/** A started service with a channel of the profile holding 40 units of 100. */
const withProfile = (): { made: Started; channel: FakeChannel } => {
	const made = startedService();
	const channel = profileChannelWith(made, {
		assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
	});
	return { made, channel };
};

/** A quote of the peer kept here: to receive 25 units, or to pay with the asset. */
const quoteOf = (
	made: Started,
	id: Buffer,
	transferType: rfq.TransferType = rfq.TransferType.ReceivePayment
): void => {
	const request: rfq.QuoteRequest = {
		version: 1,
		id,
		transferType,
		expiry: made.clock.now + 600n,
		inAsset:
			transferType === rfq.TransferType.ReceivePayment
				? { assetId: FUNDED_ASSET }
				: { assetId: Buffer.alloc(32) },
		outAsset:
			transferType === rfq.TransferType.ReceivePayment
				? { assetId: Buffer.alloc(32) }
				: { assetId: FUNDED_ASSET },
		maxInAsset:
			transferType === rfq.TransferType.ReceivePayment ? 25n : 1_000_000n
	};
	book(made).put(
		new rfq.QuoteSession(KEY, request, made.clock.now).receive(
			KEY,
			rfq.RFQ_ACCEPT_TYPE,
			rfq.encodeAccept({
				version: 1,
				id,
				expiry: made.clock.now + 600n,
				signature: Buffer.alloc(64),
				inAssetRate:
					transferType === rfq.TransferType.ReceivePayment
						? NOMINAL_ASSET_RATE
						: rfq.BTC_RATE,
				outAssetRate:
					transferType === rfq.TransferType.ReceivePayment
						? rfq.BTC_RATE
						: NOMINAL_ASSET_RATE
			}),
			made.clock.now
		) as rfq.AcceptedQuote,
		'peer'
	);
};

/** An HTLC of the peer for an asset invoice made here, valued over the profile channel. */
const received = (made: Started, channel: FakeChannel, htlcId = 0n): void => {
	quoteOf(made, QUOTE);
	if (!payments(made).invoices.get(HASH))
		payments(made).invoices.put({
			paymentHash: HASH,
			asset: { assetId: FUNDED_ASSET },
			amount: 25n,
			milliSatoshi: 25_000n,
			expiresAt: made.clock.now + 600n,
			quotes: [{ peer: KEY, id: QUOTE, rate: NOMINAL_ASSET_RATE }]
		});
	hooks(made).valueIncomingHtlc!({
		peerPubkey: PEER,
		channelId: channel.info.channelId,
		htlcId,
		paymentHash: HASH,
		wireAmountMsat: 355_000n,
		customRecords: new Map(),
		allocations,
		hostRecord: QUOTE,
		hopPayload: { amountToForwardMsat: 25_000n },
		isFinalHop: true,
		acceptedHtlcs: []
	});
};
const outcome = (
	channel: FakeChannel,
	over: Record<string, unknown>
): Parameters<NonNullable<IAuxiliaryChannelConfig['onHtlcResolved']>>[0] =>
	({
		htlcId: 0n,
		direction: RECEIVED,
		paymentHash: HASH,
		auxiliaryAmount: 25n,
		allocations,
		outcome: 'fulfilled',
		peerPubkey: PEER,
		channelId: channel.info.channelId,
		...over
	}) as never;
/** A reservation `reserved` on `circuit` of the profile channel, under a fresh quote. */
const reserve = (
	made: Started,
	channel: FakeChannel,
	circuit: string,
	paymentHash: Buffer,
	seed: number,
	units = '25'
): void => {
	const id = Buffer.alloc(32, seed);
	quoteOf(made, id, rfq.TransferType.PayInvoice);
	book(made).reserve(KEY, id, {
		circuit: `${channel.info.channelId.toString('hex')}:${circuit}`,
		paymentHash: paymentHash.toString('hex'),
		assetAmount: units,
		milliSatoshi: String(BigInt(units) * 1000n)
	});
};
/** Lists an HTLC this node offered in the profile channel. */
const listOffered = (
	channel: FakeChannel,
	id: bigint,
	paymentHash: Buffer
): void => {
	(channel.state.htlcs as Map<string, unknown>).set(`offered-${id}`, {
		id,
		direction: OFFERED,
		state: COMMITTED,
		paymentHash,
		amountMsat: 355_000n,
		customRecords: new Map(),
		auxiliaryAmount: 25n,
		allocations,
		hostRecord: Buffer.alloc(32, 0x40)
	});
};

/** The engine's never-sent notice of an add at id 0 over `channel`: no units, records or state. */
const neverSent = (
	channel: FakeChannel
): Parameters<NonNullable<IAuxiliaryChannelConfig['onHtlcResolved']>>[0] =>
	({
		htlcId: 0n,
		direction: OFFERED,
		paymentHash: HASH,
		auxiliaryAmount: 0n,
		outcome: 'never-sent',
		peerPubkey: PEER,
		channelId: channel.info.channelId
	}) as never;

describe('the ends of HTLCs over a channel of the private splice profile', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it('O1: settles and fails the reservation of a profile HTLC by its outcome, notes the units received, resolves the sent row and says each end once', async () => {
		const { made, channel } = withProfile();
		received(made, channel);
		hooks(made).onHtlcResolved!(outcome(channel, {}));
		expect(reservations(made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 settled'
		]);
		expect(payments(made).receivedUnits(HASH)).to.equal(25n);
		// Each end is said once the engine's call has returned.
		for (let i = 0; i < 5; i++) await tick();
		expect(
			made.events.filter(
				(event) => (event as { type: string }).type === 'invoice'
			)
		).to.have.length(1);
		// Another HTLC of the invoice, failed back: the quote is not spent.
		const other = withProfile();
		received(other.made, other.channel);
		hooks(other.made).onHtlcResolved!(
			outcome(other.channel, { outcome: 'failed' })
		);
		expect(reservations(other.made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 failed'
		]);
		expect(payments(other.made).receivedUnits(HASH)).to.equal(0n);
		for (let i = 0; i < 5; i++) await tick();
		expect(
			other.made.events.filter(
				(event) => (event as { type: string }).type === 'invoice'
			)
		).to.have.length(0);
		// A payment over the profile channel, settled by the peer.
		const paying = payable(made, 25n);
		await made.service.payInvoice({
			quoteId: paying.quote(0x31),
			maxAssetAmount: 25n
		});
		expect(reservations(made)).to.include(
			'3131 OFFERED:0 ' +
				paying.paymentHash.toString('hex').slice(0, 4) +
				' 25 reserved'
		);
		made.node.endHtlc(channel, 0n, 'fulfilled', { preimage: paying.preimage });
		for (let i = 0; i < 5; i++) await tick();
		expect(reservations(made)).to.include(
			'3131 OFFERED:0 ' +
				paying.paymentHash.toString('hex').slice(0, 4) +
				' 25 settled'
		);
		expect(made.service.payment(paying.paymentHash)?.status).to.equal(
			'complete'
		);
		expect(
			made.events.filter(
				(event) => (event as { type: string }).type === 'payment'
			)
		).to.have.length(1);
		expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
	});

	it("O2: writes down as unmatched an outcome whose allocations' sum differs from its reservation's units, and ends nothing", () => {
		const { made, channel } = withProfile();
		received(made, channel);
		hooks(made).onHtlcResolved!(
			outcome(channel, {
				allocations: [{ assetId: FUNDED_ASSET.toString('hex'), units: 24n }],
				auxiliaryAmount: 24n
			})
		);
		expect(reservations(made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 reserved'
		]);
		expect(
			made.service.unmatchedOutcomes().map((row) => row.reason)
		).to.deep.equal([
			'ERR_BEIGNET_LN_PAYMENT: HTLC outcome conflicts with its quote reservation'
		]);
		// A reservation of another hash on the same circuit is another
		// try's: the outcome settles its own.
		const other = withProfile();
		reserve(other.made, other.channel, 'RECEIVED:0', OTHER, 0x22);
		received(other.made, other.channel);
		hooks(other.made).onHtlcResolved!(outcome(other.channel, {}));
		expect(reservations(other.made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 settled',
			'2222 RECEIVED:0 0606 25 reserved'
		]);
		expect(other.made.service.unmatchedOutcomes()).to.deep.equal([]);
	});

	it('O3: releases on never-sent the reservation of its circuit and hash only, and ends the earlier try when the channel lists another hash at the id', () => {
		const { made, channel } = withProfile();
		reserve(made, channel, 'OFFERED:0', HASH, 0x21);
		reserve(made, channel, 'OFFERED:0', OTHER, 0x22);
		reserve(made, channel, 'OFFERED:1', HASH, 0x23);
		hooks(made).onHtlcResolved!(neverSent(channel));
		// Released: the reservation leaves its quote.
		expect(reservations(made)).to.deep.equal([
			'2222 OFFERED:0 0606 25 reserved',
			'2323 OFFERED:1 0404 25 reserved'
		]);
		const other = withProfile();
		reserve(other.made, other.channel, 'OFFERED:0', HASH, 0x21);
		listOffered(other.channel, 0n, OTHER);
		other.channel.info.nextLocalHtlcId = 1n;
		hooks(other.made).onHtlcResolved!(neverSent(other.channel));
		expect(reservations(other.made)).to.deep.equal([]);
	});

	it('O3: ends nothing on never-sent while the channel lists a later try of the same hash at the id, and throws while its info cannot be read', () => {
		// A later try of the same hash took the id: the notice is of the try
		// before it, and ends nothing.
		const later = withProfile();
		reserve(later.made, later.channel, 'OFFERED:0', HASH, 0x21);
		listOffered(later.channel, 0n, HASH);
		later.channel.info.nextLocalHtlcId = 1n;
		hooks(later.made).onHtlcResolved!(neverSent(later.channel));
		expect(reservations(later.made)).to.deep.equal([
			'2121 OFFERED:0 0404 25 reserved'
		]);
		// An info that throws: the engine delivers the notice again.
		const faulty = withProfile();
		reserve(faulty.made, faulty.channel, 'OFFERED:0', HASH, 0x21);
		faulty.made.node.profileInfoThrows = true;
		expect(() =>
			hooks(faulty.made).onHtlcResolved!(neverSent(faulty.channel))
		).to.throw('disk');
		expect(reservations(faulty.made)).to.deep.equal([
			'2121 OFFERED:0 0404 25 reserved'
		]);
	});

	it('O4: takes a received profile HTLC the payer took back after its preimage left as lost: its reserved reservation fails, its settled one stays, and its units are counted as lost', () => {
		const { made, channel } = withProfile();
		received(made, channel);
		hooks(made).onHtlcResolved!(
			outcome(channel, { outcome: 'failed', preimageRevealed: true })
		);
		expect(reservations(made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 failed'
		]);
		expect(payments(made).lostUnits(HASH)).to.equal(25n);
		received(made, channel, 1n);
		hooks(made).onHtlcResolved!(outcome(channel, { htlcId: 1n }));
		hooks(made).onHtlcResolved!(
			outcome(channel, {
				htlcId: 1n,
				outcome: 'failed',
				preimageRevealed: true
			})
		);
		expect(reservations(made)).to.include('0303 RECEIVED:1 0404 25 settled');
		expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
	});

	it('O5: finds a payment in a profile channel whose info lists an HTLC of its hash, and none when the info cannot be read; retires an invoice with a profile channel listed, and holds one whose hash the channel lists', () => {
		const { made, channel } = withProfile();
		const sent = payments(made).sent;
		const row = (): Parameters<typeof sent.put>[1] => ({
			assetAmount: '25',
			channelId: channel.info.channelId.toString('hex'),
			at: '1000',
			status: 'pending',
			handedOver: true,
			htlcId: '0'
		});
		sent.put(HASH, row());
		listOffered(channel, 0n, HASH);
		expect(sent.refresh(HASH, made.node as never)).to.not.have.property(
			'engineHasNoRecord'
		);
		made.node.profileInfoThrows = true;
		expect(sent.refresh(HASH, made.node as never)).to.include({
			engineHasNoRecord: true
		});
		made.node.profileInfoThrows = false;
		sent.put(OTHER, row());
		expect(sent.refresh(OTHER, made.node as never)).to.include({
			engineHasNoRecord: true
		});
		// Two invoices past their time and retention: one whose hash the
		// profile channel lists is held, the other retires.
		for (const paymentHash of [HASH, OTHER])
			payments(made).invoices.put({
				paymentHash,
				asset: { assetId: FUNDED_ASSET },
				amount: 25n,
				milliSatoshi: 25_000n,
				expiresAt: 10n,
				quotes: [{ peer: KEY, id: QUOTE, rate: NOMINAL_ASSET_RATE }]
			});
		made.clock.now += 200_000n;
		expect(payments(made).reconcileReservations().invoicesPruned).to.equal(1);
		expect(payments(made).invoices.get(HASH)).to.not.equal(undefined);
		expect(payments(made).invoices.get(OTHER)).to.equal(undefined);
	});

	it("O6: releases in reconcile a reservation at the profile info's next id with no HTLC listed there, so a send of every free unit then goes; keeps one at a listed id, one at a lower id and a received one; and writes down an outcome two reservations name as unmatched", async () => {
		const { made, channel } = withProfile();
		const paying = payable(made, 40n);
		// A send of every free unit stopped between its reservation and the
		// engine's record of it.
		reserve(made, channel, 'OFFERED:0', paying.paymentHash, 0x24, '40');
		expect(payments(made).reconcileReservations()).to.include({ released: 1 });
		await made.service.payInvoice({
			quoteId: paying.quote(0x32),
			maxAssetAmount: 40n
		});
		expect(made.node.sends).to.have.length(1);
		// Now id 0 is listed, and the next id is 1.
		reserve(made, channel, 'OFFERED:0', OTHER, 0x25);
		reserve(made, channel, 'RECEIVED:0', OTHER, 0x26);
		reserve(made, channel, 'OFFERED:2', OTHER, 0x27);
		channel.info.nextLocalHtlcId = 3n;
		reserve(made, channel, 'OFFERED:1', OTHER, 0x28);
		const result = payments(made).reconcileReservations();
		expect(result.released).to.equal(0);
		expect(
			reservations(made).filter((line) => / 0606 /.test(line))
		).to.deep.equal([
			'2525 OFFERED:0 0606 25 reserved',
			'2626 RECEIVED:0 0606 25 reserved',
			'2727 OFFERED:2 0606 25 reserved',
			'2828 OFFERED:1 0606 25 reserved'
		]);
		// Two reservations on one circuit and hash: an outcome cannot say
		// which it ends.
		const twice = withProfile();
		reserve(twice.made, twice.channel, 'OFFERED:0', HASH, 0x29);
		reserve(twice.made, twice.channel, 'OFFERED:0', HASH, 0x2a);
		listOffered(twice.channel, 0n, HASH);
		twice.made.node.endHtlc(twice.channel, 0n, 'failed');
		expect(reservations(twice.made)).to.deep.equal([
			'2929 OFFERED:0 0404 25 reserved',
			'2a2a OFFERED:0 0404 25 reserved'
		]);
		expect(twice.made.service.unmatchedOutcomes()).to.have.length(1);
	});

	it("O6: keeps in reconcile, at the profile info's next id with no HTLC listed there, a received HTLC's reservation and one under a quote of another peer", () => {
		// A channel that has sent nothing: its next id is 0, as is the id of
		// the first HTLC its peer offers, valued here and in flight.
		const { made, channel } = withProfile();
		received(made, channel);
		// A quote another peer gave, on this channel's circuit at the next id.
		const stranger = Buffer.from(
			'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
			'hex'
		);
		const id = Buffer.alloc(32, 0x2b);
		const request: rfq.QuoteRequest = {
			version: 1,
			id,
			transferType: rfq.TransferType.PayInvoice,
			expiry: made.clock.now + 600n,
			inAsset: { assetId: Buffer.alloc(32) },
			outAsset: { assetId: FUNDED_ASSET },
			maxInAsset: 1_000_000n
		};
		book(made).put(
			new rfq.QuoteSession(stranger, request, made.clock.now).receive(
				stranger,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept({
					version: 1,
					id,
					expiry: made.clock.now + 600n,
					signature: Buffer.alloc(64),
					inAssetRate: rfq.BTC_RATE,
					outAssetRate: NOMINAL_ASSET_RATE
				}),
				made.clock.now
			) as rfq.AcceptedQuote,
			'peer'
		);
		book(made).reserve(stranger, id, {
			circuit: `${channel.info.channelId.toString('hex')}:OFFERED:0`,
			paymentHash: OTHER.toString('hex'),
			assetAmount: '25',
			milliSatoshi: '25000'
		});
		expect(channel.info.nextLocalHtlcId).to.equal(0n);
		expect(payments(made).reconcileReservations()).to.include({
			released: 0
		});
		expect(reservations(made)).to.deep.equal([
			'0303 RECEIVED:0 0404 25 reserved',
			'2b2b OFFERED:0 0606 25 reserved'
		]);
	});
});
