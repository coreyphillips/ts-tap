import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq } from 'ts-tap';
import { userNodePrice, type AssetPayments } from '../src/lightning-payments';
import {
	fakeChannel,
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	quotingPeer,
	routesThrough,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import {
	breakLedgers,
	GROUP_X,
	GROUP_Y,
	inParts,
	PAYEE,
	payerInvoice,
	PEER_PAYEE,
	peerPayQuote,
	profileChannelWith,
	profileSends,
	routedWallet,
	TEN_SAT
} from './lightning-profile-fixture';

const T10 =
	'the asset ledger of this channel cannot be read, so nothing is sent or taken over it';
const T11 = (id: bigint): string =>
	`HTLC ${id} of the payment is in its channel without the allocations and record it was sent with`;
const asset = { assetId: FUNDED_ASSET };
/** What the engine lists of a profile HTLC's units and record. */
interface Listed {
	allocations?: { assetId: string; units: bigint }[];
	hostRecord?: Buffer;
}
const hex = (id: Buffer): string => id.toString('hex');

/** What a call throws, as its code and message. */
const refusal = async (
	run: () => unknown
): Promise<{ code?: string; message?: string }> => {
	try {
		await run();
	} catch (error) {
		return error as { code?: string; message?: string };
	}
	return {};
};
const payments = (made: Started): AssetPayments =>
	innards(made.service).payments as unknown as AssetPayments;
/** The quote reservations of every quote, as they stand. */
const reservations = (made: Started): unknown[] =>
	new lightning.QuoteBook(made.store, { now: (): bigint => made.clock.now })
		.list()
		.flatMap((quote) => quote.reservations);

describe('sends over a channel of the private splice profile', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	it("S1: allocates the payment's units from the free units by issuance, in order, after what unadmitted reservations hold, and sends them with the quote as the host record, no custom records, the info's next id and a carrier of 355,000 msat; a payment in parts builds its profile part the same", async () => {
		const shapes = await profileSends();
		const by = (name: string): (typeof shapes)[number] =>
			shapes.find((shape) => shape.name === name)!;
		const profileOf = (
			name: string,
			units: { assetId: Buffer; units: bigint }[]
		): Record<string, unknown> => ({
			expectedHtlcId: 0n,
			channelId: Buffer.alloc(32, 0x77),
			wireAmountMsat: 355_000n,
			customRecords: new Map(),
			allocations: units.map((item) => ({
				assetId: hex(item.assetId),
				units: item.units
			})),
			hostRecord: by(name).quoteId
		});
		expect(by('one issuance').payments).to.deep.equal([
			profileOf('one issuance', [{ assetId: FUNDED_ASSET, units: 25n }])
		]);
		expect(by('two of a group').payments).to.deep.equal([
			profileOf('two of a group', [
				{ assetId: GROUP_X, units: 10n },
				{ assetId: GROUP_Y, units: 15n }
			])
		]);
		// The 8 units held go first from the first issuance: 2 are left of X.
		expect(by('a reservation held').payments).to.deep.equal([
			profileOf('a reservation held', [
				{ assetId: GROUP_X, units: 2n },
				{ assetId: GROUP_Y, units: 23n }
			])
		]);
		const parts = by('in parts over an overlay and a profile channel').payments;
		expect(parts).to.have.length(2);
		expect(parts[1]).to.deep.equal(
			profileOf('in parts over an overlay and a profile channel', [
				{ assetId: FUNDED_ASSET, units: 25n }
			])
		);
	});

	it('S2: refuses before anything is reserved: an unreadable ledger with T10 and the fault reported, too few units, a channel whose side holds less bitcoin than one carrier, eight offered HTLCs listed, and two parts over one profile channel', async () => {
		// The opening's funding record is gone: the ledger cannot be read.
		const broken = startedService();
		const channel = profileChannelWith(broken, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		const faults: unknown[] = [];
		(
			payments(broken) as unknown as { options: Record<string, unknown> }
		).options.onError = (error: unknown): number => faults.push(error);
		for (const key of [...broken.backend.rows.keys()])
			if (key.includes('/dual-opening/v1/final/'))
				broken.backend.rows.delete(key);
		const paying = payable(broken, 25n);
		expect(
			await refusal(() =>
				payments(broken).payInvoice({
					invoice: paying.invoice,
					asset,
					channelId: channel.info.channelId,
					quoteId: peerPayQuote(broken, asset, 25_000n, 0x62),
					maxAssetAmount: 25n
				})
			)
		).to.include({
			code: 'ERR_BEIGNET_LN_PAYMENT',
			message: 'ERR_BEIGNET_LN_PAYMENT: ' + T10
		});
		expect(faults.map((fault) => (fault as Error).message)).to.include(
			'Missing original asset channel record'
		);
		expect(reservations(broken)).to.deep.equal([]);
		expect(broken.node.sends).to.deep.equal([]);

		// Fewer units than the payment takes.
		const short = startedService();
		const few = profileChannelWith(short, {
			assets: [{ assetId: FUNDED_ASSET, local: 20n, peer: 60n }]
		});
		const owed = payable(short, 25n);
		expect(
			await refusal(() =>
				payments(short).payInvoice({
					invoice: owed.invoice,
					asset,
					channelId: few.info.channelId,
					quoteId: peerPayQuote(short, asset, 25_000n, 0x62),
					maxAssetAmount: 25n
				})
			)
		).to.include({
			code: 'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND',
			message:
				'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND: the channel holds fewer asset units than the payment takes'
		});
		expect(reservations(short)).to.deep.equal([]);

		// This side holds less bitcoin than one carrier of 355,000 msat.
		const poor = startedService();
		const thin = profileChannelWith(poor, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			localBalanceMsat: 354_999n
		});
		const dear = payable(poor, 25n);
		expect(
			(
				await refusal(() =>
					payments(poor).payInvoice({
						invoice: dear.invoice,
						asset,
						channelId: thin.info.channelId,
						quoteId: peerPayQuote(poor, asset, 25_000n, 0x62),
						maxAssetAmount: 25n
					})
				)
			).code
		).to.equal('ERR_BEIGNET_LN_CARRIER_UNFUNDED');
		expect(reservations(poor)).to.deep.equal([]);
		expect(poor.node.sends).to.deep.equal([]);

		// Eight offered HTLCs listed: no slot, so nothing to send.
		const full = startedService();
		const busy = profileChannelWith(full, {
			assets: [{ assetId: FUNDED_ASSET, local: 400n, peer: 60n }]
		});
		const htlcs = busy.state.htlcs as Map<string, unknown>;
		for (let id = 0n; id < 8n; id++)
			htlcs.set(`offered-${id}`, {
				id,
				direction: native.channel.HtlcDirection.OFFERED,
				state: native.channel.HtlcState.COMMITTED,
				paymentHash: Buffer.alloc(32, Number(id) + 1),
				amountMsat: 355_000n,
				customRecords: new Map(),
				auxiliaryAmount: 1n,
				allocations: [{ assetId: hex(FUNDED_ASSET), units: 1n }]
			});
		busy.info.nextLocalHtlcId = 8n;
		const own = payments(full);
		expect(own.sendableUnits(own.paymentInfo(busy.info.channelId)!)).to.equal(
			0n
		);
		expect(full.service.paymentLimits()[0]).to.include({
			maxSend: 0n,
			maxReceive: 60n
		});

		// A payment of two parts over one channel of the profile.
		const twice = startedService();
		const one = profileChannelWith(twice, {
			assets: [{ assetId: FUNDED_ASSET, local: 100n, peer: 60n }]
		});
		routesThrough(twice);
		const { quoteId } = inParts(
			twice,
			[one.info.channelId, one.info.channelId],
			0x64,
			PEER_PAYEE
		);
		expect(
			(
				await refusal(() =>
					twice.service.payInvoice({ quoteId, maxAssetAmount: 50n })
				)
			).code
		).to.equal('ERR_BEIGNET_LN_CARRIER_UNFUNDED');
		expect(twice.node.sends).to.deep.equal([]);
	});

	it('S3: takes the HTLC the channel lists with the same allocations in another order, and refuses with T11 one listed with other units, another issuance, another record or none', async () => {
		const run = async (
			alter?: (given: Listed) => Listed
		): Promise<{ code?: string; message?: string }> => {
			const made = startedService();
			const channel = profileChannelWith(made, {
				assets: [
					{ assetId: GROUP_X, local: 10n, peer: 5n },
					{ assetId: GROUP_Y, local: 30n, peer: 5n }
				],
				group: GROUP
			});
			made.node.altersProfile = alter;
			const paying = payable(made, 25n);
			return refusal(() =>
				payments(made).payInvoice({
					invoice: paying.invoice,
					asset: { groupKey: GROUP },
					channelId: channel.info.channelId,
					quoteId: peerPayQuote(made, { groupKey: GROUP }, 25_000n, 0x62),
					maxAssetAmount: 25n
				})
			);
		};
		expect(await run()).to.deep.equal({});
		expect(
			await run((given) => ({
				...given,
				allocations: [...given.allocations!].reverse()
			}))
		).to.deep.equal({});
		const refused = {
			code: 'ERR_BEIGNET_LN_RECORDS_UNCONFIRMED',
			message: 'ERR_BEIGNET_LN_RECORDS_UNCONFIRMED: ' + T11(0n)
		};
		for (const alter of [
			(given: Listed): Listed => ({
				...given,
				allocations: [
					given.allocations![0],
					{ ...given.allocations![1], units: 14n }
				]
			}),
			(given: Listed): Listed => ({
				...given,
				allocations: [
					given.allocations![0],
					{ ...given.allocations![1], assetId: '0c'.repeat(32) }
				]
			}),
			(given: Listed): Listed => ({
				...given,
				hostRecord: Buffer.alloc(32, 0x99)
			}),
			(): Listed => ({})
		])
			expect(await run(alter)).to.include(refused);
	});

	it("S4: picks, prices, quotes and invoices over a channel of the profile by its ledger's free and peer units, and matches it by asset ID only when that is its one issuance, and by its group key", async () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		const own = payments(made);
		expect(own.selectChannel(KEY, asset, 60n).channelId).to.deep.equal(
			channel.info.channelId
		);
		expect(
			(await refusal(() => own.selectChannel(KEY, asset, 61n))).code
		).to.equal('ERR_BEIGNET_LN_INSUFFICIENT_INBOUND');
		const request = (units: bigint): rfq.QuoteRequest => ({
			version: 1,
			id: Buffer.alloc(32, 9),
			transferType: rfq.TransferType.ReceivePayment,
			expiry: made.clock.now + 600n,
			inAsset: asset,
			outAsset: { assetId: Buffer.alloc(32) },
			maxInAsset: units,
			minInAsset: units,
			executionPolicy: rfq.ExecutionPolicy.FillOrKill
		});
		expect(
			(
				await userNodePrice(own, { now: () => made.clock.now })(
					KEY,
					request(40n)
				)
			).assetRate
		).to.deep.equal({ coefficient: 100_000_000n, scale: 0 });
		expect(
			(
				await refusal(() =>
					userNodePrice(own, { now: () => made.clock.now })(KEY, request(41n))
				)
			).message
		).to.match(/the channel holds fewer units than the peer asks to be paid/);
		quotingPeer(made);
		const quote = await made.service.quoteInvoice({ asset, amount: 30n });
		expect(quote.assetAmount).to.equal(30n);
		await made.service.createInvoice({ quoteId: quote.quoteId });
		expect(made.node.invoiceCalls).to.have.length(1);
		const info = own.paymentInfo(channel.info.channelId)!;
		expect(info).to.include({
			localAssetBalance: 40n,
			remoteAssetBalance: 60n
		});
		expect(own.matches(info, asset)).to.equal(true);
		expect(own.matches(info, { assetId: GROUP_X })).to.equal(false);
		expect(own.matches(info, { groupKey: GROUP })).to.equal(false);

		// A grouped channel: two issuances, matched by the 33-byte group key
		// and by neither asset ID alone.
		const grouped = startedService();
		const two = profileChannelWith(grouped, {
			assets: [
				{ assetId: GROUP_X, local: 10n, peer: 5n },
				{ assetId: GROUP_Y, local: 30n, peer: 5n }
			],
			group: GROUP
		});
		const theirs = payments(grouped);
		const both = theirs.paymentInfo(two.info.channelId)!;
		expect(both).to.include({
			localAssetBalance: 40n,
			remoteAssetBalance: 10n
		});
		expect(theirs.matches(both, { groupKey: GROUP })).to.equal(true);
		expect(theirs.matches(both, { groupKey: GROUP.subarray(1) })).to.equal(
			false
		);
		expect(theirs.matches(both, { assetId: GROUP_X })).to.equal(false);
		expect(theirs.matches(both, { assetId: GROUP_Y })).to.equal(false);
		expect(
			theirs.selectChannel(KEY, { groupKey: GROUP }).channelId
		).to.deep.equal(two.info.channelId);
		// The peer's side holds less bitcoin than one carrier: no invoice is
		// made through it.
		const thin = startedService();
		profileChannelWith(thin, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			remoteBalanceMsat: 354_999n
		});
		quotingPeer(thin);
		const short = await thin.service.quoteInvoice({ asset, amount: 30n });
		expect(
			(
				await refusal(() =>
					thin.service.createInvoice({ quoteId: short.quoteId })
				)
			).code
		).to.equal('ERR_BEIGNET_LN_PEER_CARRIER_UNFUNDED');
		expect(thin.node.invoiceCalls).to.deep.equal([]);
	});

	it('S4: quotes a payment over a usable profile channel at once while an overlay channel of the asset is reconnecting', async () => {
		const made = startedService();
		const overlay = fakeChannel(
			1,
			KEY.toString('hex'),
			native.channel.ChannelState.AWAITING_REESTABLISH,
			50n
		);
		overlay.state.preReestablishState = native.channel.ChannelState.NORMAL;
		made.node.channels.push(overlay);
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		const paying = payable(made, 25n);
		quotingPeer(made);
		const started = Date.now();
		const quote = await made.service.quotePayment({
			invoice: paying.invoice,
			asset
		});
		expect(quote.channelId).to.deep.equal(channel.info.channelId);
		expect(Date.now() - started).to.be.below(2000);
	});

	it('S5: sends a payment in parts over an overlay and a profile channel of one peer, each part in the form of its kind', async () => {
		const shapes = await profileSends();
		const [overlay, profile] = shapes.find(
			(shape) => shape.name === 'in parts over an overlay and a profile channel'
		)!.payments;
		const records = overlay.customRecords as Map<bigint, Buffer>;
		expect(overlay).to.not.have.property('allocations');
		expect(overlay).to.not.have.property('hostRecord');
		expect(lightning.hasAssetHtlcRecords(records)).to.equal(true);
		expect(
			lightning.sumAssetBalances(
				lightning.htlcFromCustomRecords(records).balances
			)
		).to.equal(25n);
		expect(profile.customRecords).to.deep.equal(new Map());
		expect(profile.allocations).to.deep.equal([
			{ assetId: hex(FUNDED_ASSET), units: 25n }
		]);
		expect(profile.wireAmountMsat).to.equal(355_000n);
	});

	it("S5: routes a payment over a profile channel to the channel's peer in one hop over its alias, and a payee behind the peer only through a graph or the invoice's hints: with neither, no route, and the engine is never asked", async () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 100n, peer: 60n }]
		});
		const asked = routesThrough(made);
		quotingPeer(made);
		const own = payments(made);
		const direct = inParts(made, [channel.info.channelId], 0x65, PEER_PAYEE);
		const quote = await own.quotePayment({
			invoice: direct.invoice,
			asset,
			channelId: channel.info.channelId
		});
		expect(quote.parts.map((part) => part.channelId)).to.deep.equal([
			channel.info.channelId
		]);
		// The fake node gives no graph, and this invoice has no hint.
		const behind = inParts(made, [channel.info.channelId], 0x67);
		expect(
			await refusal(() =>
				own.quotePayment({
					invoice: behind.invoice,
					asset,
					channelId: channel.info.channelId
				})
			)
		).to.include({ code: 'ERR_BEIGNET_LN_PAYMENT' });
		// The engine is never asked for a route over the profile channel.
		expect(asked).to.deep.equal([]);
	});

	it("S5: routes a payment over a profile channel as the engine's pathfinding routes over one local channel: one hop to the peer over its alias, the invoice's CLTV with its padding, no fee, and no route past the pathfinding's CLTV budget or without an alias", async () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 100n, peer: 60n }]
		});
		routesThrough(made);
		quotingPeer(made);
		const own = payments(made);
		/** An invoice of the peer itself for 25,000 msat, with `cltv` blocks. */
		const peerInvoice = (cltv: number, seed: number): string => {
			const { Feature, FeatureFlags } = native.features;
			const featureBits = FeatureFlags.empty();
			featureBits.setCompulsory(Feature.TLV_ONION);
			featureBits.setCompulsory(Feature.PAYMENT_SECRET);
			return native.invoice.encode({
				network: native.invoice.Network.REGTEST,
				amountMsat: 25_000n,
				timestamp: Number(made.clock.now),
				paymentHash: Buffer.alloc(32, seed),
				paymentSecret: Buffer.alloc(32, 7),
				description: 'direct',
				expiry: 3600,
				minFinalCltvExpiry: cltv,
				featureBits,
				privateKey: PEER_PAYEE
			});
		};
		const direct = peerInvoice(18, 0x68);
		const quote = await own.quotePayment({
			invoice: direct,
			asset,
			channelId: channel.info.channelId
		});
		await own.payInvoice({
			invoice: direct,
			asset,
			channelId: channel.info.channelId,
			quoteId: quote.quoteId,
			maxAssetAmount: 25n
		});
		expect(made.node.sends).to.have.length(1);
		expect(made.node.sends[0][0]).to.deep.equal({
			hops: [
				{
					pubkey: KEY,
					// The alias the fake lists: the channel ID's first bytes.
					shortChannelId: channel.info.channelId.subarray(0, 8),
					amountToForwardMsat: 25_000n,
					outgoingCltvValue: 18 + 3,
					cltvExpiryDelta: 0,
					feeBaseMsat: 0,
					feeProportionalMillionths: 0
				}
			],
			totalAmountMsat: 25_000n,
			totalCltvDelta: 0,
			totalFeeMsat: 0n
		});
		// The pathfinding finds no route whose first HTLC locks more than
		// 2,016 blocks: 2,013 and its padding of 3 are within it, 2,014 not.
		expect(
			await refusal(() =>
				own.quotePayment({
					invoice: peerInvoice(2013, 0x69),
					asset,
					channelId: channel.info.channelId
				})
			)
		).to.deep.equal({});
		expect(
			await refusal(() =>
				own.quotePayment({
					invoice: peerInvoice(2014, 0x6a),
					asset,
					channelId: channel.info.channelId
				})
			)
		).to.include({ code: 'ERR_BEIGNET_LN_PAYMENT' });
		// A channel the engine gives no alias has no route.
		const listing = made.node.getAuxiliaryChannelInfo as (
			id: Buffer
		) => unknown;
		made.node.getAuxiliaryChannelInfo = (id: Buffer): unknown => {
			const info = listing(id) as Record<string, unknown> | undefined;
			if (!info) return info;
			const { shortChannelId: _alias, ...rest } = info;
			return rest;
		};
		expect(
			await refusal(() =>
				own.quotePayment({
					invoice: peerInvoice(18, 0x6b),
					asset,
					channelId: channel.info.channelId
				})
			)
		).to.include({ code: 'ERR_BEIGNET_LN_PAYMENT' });
	});
	it('N4: an overlay-only wallet asks the engine for the route of one HTLC, of parts and at pay time with the arguments it always did, and never reads a graph or its restore', async () => {
		const made = startedService();
		for (const name of ['getGraph', 'isGraphRestoring', 'whenGraphRestored'])
			made.node[name] = (): never => {
				throw new Error(`${name} was read`);
			};
		const first = fakeChannel(0x21, KEY.toString('hex'), 'NORMAL', 30n);
		const second = fakeChannel(0x22, KEY.toString('hex'), 'NORMAL', 30n);
		made.node.channels.push(first, second);
		routesThrough(made, { feeBaseMsat: 100n });
		const routed = made.node.queryAuxiliaryRoute as (
			...args: unknown[]
		) => unknown;
		const queried: unknown[][] = [];
		made.node.queryAuxiliaryRoute = (...args: unknown[]): unknown => {
			queried.push(args);
			return routed(...args);
		};
		quotingPeer(made);
		// One HTLC of 20 units, then a payment of 50 that no channel holds.
		const one = payerInvoice(made, 20_000n, 0x71);
		const single = await made.service.quotePayment({
			invoice: one.invoice,
			asset
		});
		await made.service.payInvoice({
			quoteId: single.quoteId,
			maxAssetAmount: single.assetAmount
		});
		const both = payerInvoice(made, 50_000n, 0x72);
		const split = await made.service.quotePayment({
			invoice: both.invoice,
			asset
		});
		expect(split.parts).to.equal(2);
		await made.service.payInvoice({
			quoteId: split.quoteId,
			maxAssetAmount: split.assetAmount
		});
		expect(made.node.sends).to.have.length(3);
		const hints = native.invoice.decode(one.invoice).routingHints;
		// Each call as the planners always made it: the channel, the payee,
		// the amount, it and its share of the fee limit, the final CLTV with
		// its padding, and the invoice's hints.
		const at = (
			channel: typeof first,
			amountMsat: bigint,
			maxMsat: bigint
		): unknown[] => [
			channel.info.channelId,
			PAYEE,
			amountMsat,
			maxMsat,
			18 + 3,
			hints
		];
		expect(queried).to.deep.equal([
			at(first, 20_000n, 21_200n),
			at(first, 20_000n, 21_200n),
			at(first, 50_000n, 51_500n),
			at(second, 50_000n, 51_500n),
			at(first, 25_000n, 25_750n),
			at(second, 25_000n, 25_750n),
			at(first, 25_000n, 25_750n),
			at(second, 25_000n, 25_750n)
		]);
	});
	it("N5: hands one HTLC to the engine in payInvoice's own step, as before, unless a restore of the graph runs for a channel of the profile: a second call for the same quote at once is refused as already paying, by an overlay-only wallet and by a profile wallet paying past its primary", async () => {
		const twice = async (made: Started, invoice: string): Promise<void> => {
			const quote = await made.service.quotePayment({ invoice, asset });
			const pay = (): Promise<unknown> =>
				made.service.payInvoice({
					quoteId: quote.quoteId,
					maxAssetAmount: quote.assetAmount
				});
			const first = pay();
			expect(made.node.sends).to.have.length(1);
			expect(await refusal(pay)).to.include({
				code: 'ERR_BEIGNET_LN_ALREADY_PAID'
			});
			await first;
			expect(made.node.sends).to.have.length(1);
		};
		const overlayOnly = startedService();
		for (const name of ['getGraph', 'isGraphRestoring', 'whenGraphRestored'])
			overlayOnly.node[name] = (): never => {
				throw new Error(`${name} was read`);
			};
		overlayOnly.node.channels.push(
			fakeChannel(0x21, KEY.toString('hex'), 'NORMAL', 30n)
		);
		routesThrough(overlayOnly, { feeBaseMsat: 100n });
		quotingPeer(overlayOnly);
		await twice(overlayOnly, payerInvoice(overlayOnly, 20_000n, 0x73).invoice);
		const profile = routedWallet([250n]).made;
		profile.node.isGraphRestoring = (): boolean => false;
		// As the engine answers with no restore running: settled at once.
		profile.node.whenGraphRestored = (): Promise<boolean> =>
			Promise.resolve(true);
		quotingPeer(profile, () => TEN_SAT);
		await twice(profile, payerInvoice(profile, 1_500_000n, 0x74).invoice);
	});
	it("N6: reports a profile channel's unreadable ledger to onError as often as before, for a quote and for a payment that name the channel: the check for a running restore reads the engine's info of the channel, not its ledger", async () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		const faults: string[] = [];
		(
			payments(made) as unknown as { options: Record<string, unknown> }
		).options.onError = (error: unknown): number =>
			faults.push((error as Error).message);
		breakLedgers(made.backend);
		const paying = payable(made, 25n);
		const channelId = channel.info.channelId;
		const unreadable = {
			code: 'ERR_BEIGNET_LN_PAYMENT',
			message: 'ERR_BEIGNET_LN_PAYMENT: ' + T10
		};
		expect(
			await refusal(() =>
				payments(made).quotePayment({
					invoice: paying.invoice,
					asset,
					channelId
				})
			)
		).to.include(unreadable);
		const quoted = faults.length;
		expect(
			await refusal(() =>
				payments(made).payInvoice({
					invoice: paying.invoice,
					asset,
					channelId,
					quoteId: peerPayQuote(made, asset, 25_000n, 0x62),
					maxAssetAmount: 25n
				})
			)
		).to.include(unreadable);
		// Once each, where the quote and the payment read the ledger.
		expect([quoted, faults]).to.deep.equal([
			1,
			[
				'Missing original asset channel record',
				'Missing original asset channel record'
			]
		]);
	});
});
