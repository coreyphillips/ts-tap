import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, proof, rfq } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	NOMINAL_ASSET_RATE
} from '../src/lightning';
import type {
	IAuxiliaryChannelConfig,
	IAuxiliaryForwardRequest,
	IAuxiliaryIncomingHtlc
} from '../src/lightning-engine';
import { AssetPayments } from '../src/lightning-payments';
import {
	fakeBackend,
	FUNDED,
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	quotingPeer,
	startedService,
	tick,
	withAssetEngine
} from './lightning-fakes';
import {
	checkAnsweredRun,
	closePrimaries,
	GROUP_X,
	GROUP_Y,
	IN,
	ordinaryIn,
	OTHER,
	overlayOutcomes,
	PAY_ID,
	PROFILE,
	profileChannelWith,
	profilePrimary,
	withProfileChannel,
	type ProfilePrimary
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
const T12 =
	'an HTLC of the private splice profile carries its units in allocations';
const NAMED =
	'this node has no price for a forward over an asset channel the onion names';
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

	it('K1: shows a profile channel whose info the engine answers and whose ledger the store does not hold as a channel of no units, refused by ID with T10, closes and resumes as with that info undefined, and shows the units of one whose ledger it holds', async () => {
		const left = await overlayOutcomes('undefined');
		checkAnsweredRun(await overlayOutcomes('answered'), left);
		const stored = await overlayOutcomes('stored');
		expect(stored[0]).to.match(
			/"channelId":"(77){32}".*"localAssetBalance":"40n","remoteAssetBalance":"60n".*"kind":"profile"/
		);
		expect(stored[1]).to.not.equal(left[1]);
		expect(stored[10]).to.equal(left[10]);
		expect(stored[11]).to.equal(left[11]);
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

	it('V1: refuses an HTLC with no channel state and no allocations with T12 before any read or reservation, and values an overlay HTLC as before', () => {
		const made = payments();
		const value = made.payments.hooks.valueIncomingHtlc!;
		const profile = [incoming({ state: undefined })];
		const rows = new Map(made.backend.rows);
		for (const context of profile)
			for (const paymentHash of [HASH, UNKNOWN])
				expect(thrown(() => value({ ...context, paymentHash }))).to.include({
					code: 'ERR_BEIGNET_LN_PAYMENT',
					message: 'ERR_BEIGNET_LN_PAYMENT: ' + T12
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
		// With the store unreadable, the HTLC is still refused by name, and
		// the overlay's reaches the store.
		made.backend.broken = 'get';
		for (const context of profile)
			expect(thrown(() => value(context)).message).to.equal(
				'ERR_BEIGNET_LN_PAYMENT: ' + T12
			);
		expect(thrown(() => value(incoming())).message).to.equal(
			"ERR_LIGHTNING_STORAGE: the node's storage refused a read"
		);
	});

	it('F1: takes a forward whose incoming leg is over a channel of the profile on to its quote, and refuses one that names a profile channel out as any named asset channel', () => {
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
		// Its form passes, and the quote its short channel id names is read.
		expect(
			thrown(() =>
				made.payments.prepareForward(request({ incoming: profileIn }))
			).message
		).to.equal('quote store read');
		expect(reads[0]).to.equal('findByScid');
		reads.splice(0);
		for (const named of [
			request({ outgoing: profileOut }),
			request({ incoming: profileIn, outgoing: profileOut })
		])
			expect(thrown(() => made.payments.prepareForward(named))).to.include({
				code: 'ERR_BEIGNET_LN_PAYMENT',
				message: 'ERR_BEIGNET_LN_PAYMENT: ' + NAMED
			});
		// Nothing was reserved: only the release looked for a reservation.
		expect(reads.filter((name) => name !== 'list')).to.deep.equal([]);
		reads.splice(0);
		// A forward of the overlay still reads the book.
		expect(
			thrown(() => made.payments.prepareForward(request({}))).message
		).to.equal('quote store read');
		expect(reads[0]).to.equal('findByScid');
	});
	it('N3: without the opt-in, a forwarding host hands the engine the members it did before, an overlay forward is answered and reserved as with no profile channel listed, and the backstop reads no info of an incoming channel with a raw Channel', () => {
		const host = createAssetLightningHost({
			store: lightningStore(fakeBackend()),
			hrp: 'taprt',
			fixedOutputFees: {},
			forwards: true
		});
		expect(Object.keys(host.attachment.auxiliaryChannels).sort()).to.deep.equal(
			[
				'beforeAccept',
				'beforeFundingCreated',
				'initCustomRecords',
				'onAccepted',
				'onForwardLegResolved',
				'onFundingSigned',
				'onHtlcResolved',
				'prepareForward',
				'provider',
				'receiveInParts',
				'resolveIncoming',
				'sendInParts',
				'valueIncomingHtlc'
			]
		);
		const run = (listed: boolean): unknown[] => {
			const p = profilePrimary();
			const profiles = [p.toB, p.fromA].map((c) => c.info.channelId);
			if (listed) {
				// An engine without the version answers no info for them.
				const node = p.node as unknown as Record<
					string,
					(id: Buffer) => unknown
				>;
				const read = node.getAuxiliaryChannelInfo.bind(node);
				node.getAuxiliaryChannelInfo = (id: Buffer): unknown =>
					profiles.some((c) => c.equals(id)) ? undefined : read(id);
			} else
				p.node.channels = p.node.channels.filter(
					(c) => !profiles.some((id) => id.equals(c.info.channelId))
				);
			p.addOverlay(0x24, KEY, 200n);
			const into = p.addOverlay(0x25, OTHER, 0n);
			const answers = [
				p.payments.prepareForward(p.btcIn()),
				p.payments.prepareForward({
					...p.profileIn(),
					incoming: {
						channelId: into.info.channelId,
						peerPubkey: OTHER.toString('hex'),
						htlcId: 7n,
						wireAmountMsat: 354_000n,
						cltvExpiry: 600,
						auxiliaryAmount: 50n,
						customRecords: lightning.htlcToCustomRecords({
							balances: [{ assetId: FUNDED_ASSET, amount: 50n }],
							rfqId: PAY_ID
						}) as Map<bigint, Buffer>,
						auxiliaryChannel: true
					}
				})
			];
			return [
				...answers,
				p.payments.quotes.list().map((quote) => quote.reservations)
			];
		};
		try {
			expect(run(true)).to.deep.equal(run(false));
			// The backstop of a forward from an ordinary channel reads its state only.
			const p: ProfilePrimary = profilePrimary();
			ordinaryIn(p.node);
			p.addOverlay(0x24, KEY, 200n);
			p.node.channels = p.node.channels.filter(
				(c) => c.info.kind !== 'profile'
			);
			p.payments.prepareForward(p.btcIn());
			p.clock.now += 10_000n;
			p.node.infoReads = [];
			p.payments.reconcileReservations();
			expect(p.node.infoReads).to.not.include(IN.toString('hex'));
		} finally {
			closePrimaries();
		}
	});

	it("N2: with the profile channel's info undefined, lists the payment channels as the overlay's and reads no profile view", () => {
		const made = startedService();
		payable(made, 25n);
		withProfileChannel(made, false);
		const own = innards(made.service).payments as unknown as AssetPayments;
		expect(own.paymentChannels()).to.deep.equal(own.listChannels());
		expect(made.service.profileChannel(PROFILE)).to.equal(undefined);
	});

	it("N2: with the profile channel's info undefined, takes an overlay payment, read-back and outcome as before, and reads no info for an overlay never-sent or refresh", async () => {
		const made = startedService();
		const paying = payable(made, 25n);
		quotingPeer(made);
		withProfileChannel(made, false);
		const own = innards(made.service).payments as unknown as AssetPayments;
		await paying.pay();
		const channel = paying.channel;
		const book = (): unknown =>
			new lightning.QuoteBook(made.store, { now: (): bigint => made.clock.now })
				.list()
				.flatMap((quote) => quote.reservations.map((r) => r.state));
		expect(book()).to.deep.equal(['reserved']);
		made.node.endHtlc(channel, 0n, 'fulfilled', { preimage: paying.preimage });
		for (let i = 0; i < 5; i++) await tick();
		expect(book()).to.deep.equal(['settled']);
		expect(made.service.unmatchedOutcomes()).to.deep.equal([]);
		// An overlay never-sent and a refresh read no channel info.
		let reads = 0;
		const read = made.node.getAuxiliaryChannelInfo as (id: Buffer) => unknown;
		made.node.getAuxiliaryChannelInfo = (id: Buffer): unknown => {
			reads++;
			return read(id);
		};
		(made.host.attachment.auxiliaryChannels as IAuxiliaryChannelConfig)
			.onHtlcResolved!({
			htlcId: 3n,
			direction: native.channel.HtlcDirection.OFFERED,
			paymentHash: UNKNOWN,
			auxiliaryAmount: 0n,
			outcome: 'never-sent',
			state: channel.state,
			peerPubkey: PEER,
			channelId: channel.info.channelId
		} as never);
		own.sent.put(UNKNOWN, {
			assetAmount: '25',
			channelId: channel.info.channelId.toString('hex'),
			at: '1000',
			status: 'pending',
			handedOver: true,
			htlcId: '3'
		});
		own.sent.refresh(UNKNOWN, made.node as never);
		expect(reads).to.equal(0);
	});

	it("A1: lists a channel of the profile in channels() with its units from the ledger by issuance, its funding, its asset's decimal display from the issuance's meta, recovery none and kind profile", () => {
		const made = startedService();
		const meta = proof.encodeFile(
			proof.newFile(proof.FileVersion.V0, [
				{
					...FUNDED,
					metaReveal: {
						type: 0,
						data: Buffer.from('meta'),
						decimalDisplay: 2,
						universeCommitments: false,
						unknownOddTypes: []
					}
				}
			])
		);
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			histories: [meta]
		});
		const id = channel.info.channelId;
		const row = made.service
			.channels()
			.find((view) => view.channelId?.equals(id))!;
		const { fundingTxid, ...rest } = row;
		expect(fundingTxid).to.match(/^[0-9a-f]{64}$/);
		expect(rest).to.deep.equal({
			pendingChannelId: id,
			channelId: id,
			peer: KEY,
			initiator: true,
			phase: 'active',
			engine: 'held',
			signed: true,
			committed: true,
			confirmed: true,
			state: 'NORMAL',
			fundingSatoshis: 100_000n,
			assets: [
				{ assetId: FUNDED_ASSET, amount: 100n, local: 40n, remote: 60n }
			],
			decimalDisplay: 2,
			localAssetBalance: 40n,
			remoteAssetBalance: 60n,
			reserved: 0n,
			carrierSatoshis: 355n,
			recovery: 'none',
			kind: 'profile'
		});
		// A grouped channel names its group; with no meta held, no decimals.
		const grouped = startedService();
		profileChannelWith(grouped, {
			assets: [
				{ assetId: GROUP_X, local: 10n, peer: 5n },
				{ assetId: GROUP_Y, local: 30n, peer: 5n }
			],
			group: GROUP
		});
		const both = grouped.service.channels()[0];
		expect(both).to.include({ decimalDisplay: 0, localAssetBalance: 40n });
		expect(both.groupKey).to.deep.equal(GROUP);
		expect(both.assets.map((item) => item.assetId)).to.deep.equal([
			GROUP_X,
			GROUP_Y
		]);
	});

	it("A1b: gives each issuance of a profile row the root funding's amount, its units in HTLCs included, as an overlay row gives its funded amount while a payment is out", () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			head: {
				stateNumber: 2n,
				balances: [{ assetId: FUNDED_ASSET, local: 30n, peer: 60n }],
				htlcs: [
					{
						id: '0',
						offeredBy: 'local',
						amountMsat: '355000',
						paymentHash: '11'.repeat(32),
						cltvExpiry: 200,
						allocations: [
							{ assetId: FUNDED_ASSET.toString('hex'), units: '10' }
						]
					}
				],
				next: { local: 1n, peer: 0n }
			}
		});
		const row = made.service
			.channels()
			.find((view) => view.channelId?.equals(channel.info.channelId))!;
		expect(row.assets).to.deep.equal([
			{ assetId: FUNDED_ASSET, amount: 100n, local: 30n, remote: 60n }
		]);
		expect(row).to.include({ localAssetBalance: 30n, remoteAssetBalance: 60n });
	});

	it('A2: counts a channel of the profile in paymentLimits, named by its asset or group, and leaves out of maxSend one whose side holds less bitcoin than one carrier', () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		expect(made.service.paymentLimits()).to.deep.equal([
			{
				assetId: FUNDED_ASSET,
				maxSend: 40n,
				maxReceive: 60n,
				pendingSend: 0n,
				pendingReceive: 0n,
				sendChannelId: channel.info.channelId,
				sendPeer: KEY,
				receiveChannelId: channel.info.channelId
			}
		]);
		const grouped = startedService();
		profileChannelWith(grouped, {
			assets: [
				{ assetId: GROUP_X, local: 10n, peer: 5n },
				{ assetId: GROUP_Y, local: 30n, peer: 5n }
			],
			group: GROUP
		});
		expect(grouped.service.paymentLimits()[0]).to.include({
			maxSend: 40n,
			maxReceive: 10n
		});
		expect(grouped.service.paymentLimits()[0].groupKey).to.deep.equal(GROUP);
		const poor = startedService();
		profileChannelWith(poor, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			localBalanceMsat: 354_999n
		});
		expect(poor.service.paymentLimits()[0]).to.include({
			maxSend: 0n,
			maxReceive: 60n
		});
	});

	it('A3: shows a channel of the profile whose ledger cannot be read with no units, in channels() and nowhere in paymentLimits, and neither read throws', () => {
		const made = startedService();
		const channel = profileChannelWith(made, {
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		for (const key of [...made.backend.rows.keys()])
			if (key.includes('/dual-opening/v1/final/'))
				made.backend.rows.delete(key);
		const row = made.service.channels()[0];
		expect(row).to.include({
			localAssetBalance: 0n,
			remoteAssetBalance: 0n,
			reserved: 0n,
			kind: 'profile'
		});
		expect(row.channelId).to.deep.equal(channel.info.channelId);
		expect(row.assets).to.deep.equal([]);
		expect(row).to.not.have.property('groupKey');
		expect(made.service.paymentLimits()).to.deep.equal([]);
	});
});
