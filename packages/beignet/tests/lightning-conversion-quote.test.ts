import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { expect } from 'chai';
import { lightning, rfq, TapError } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	type AssetLightningHost
} from '../src/lightning';
import { conversionMarkerRecord } from '../src/lightning-conversion-quote';
import {
	conversionEraKey,
	conversionQuotaKey,
	conversionQuoteUseKey
} from '../src/lightning-dual-conversion-store';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	IAssetNode,
	IAuxiliaryChannelConfig
} from '../src/lightning-engine';
import {
	AssetPayments,
	primaryNodePrice,
	type PrimaryAssetPrice
} from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	NOMINAL,
	OTHER_ASSET,
	ownedRecords,
	TAKER,
	TAKER_HEX,
	type ConversionQuoteOptions,
	type ConversionSide
} from './lightning-conversion-fixture';
import {
	ENGINE_API,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	FUNDED_ASSET,
	GROUP,
	innards,
	KEY,
	payable,
	peerInvoice,
	quotingPeer,
	startedService,
	tick,
	withAssetEngine,
	type FakeNode,
	type Started
} from './lightning-fakes';
import {
	alias,
	closePrimaries,
	OUT_ID,
	PAY_ID,
	profilePrimary,
	OTHER
} from './lightning-profile-fixture';

/** The code of an error (`Error` for one with none) and its text. */
const spoken = (error: unknown): string =>
	`${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(
		/^ERR_[A-Z_]+: /,
		''
	)}`;
/** The code and text of a refusal, or 'priced'. */
const outcome = async (call: Promise<unknown> | unknown): Promise<string> => {
	try {
		await call;
	} catch (error) {
		return spoken(error);
	}
	return 'priced';
};
const worth = (units: bigint, rate: rfq.FixedPoint): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
const REFUSED = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const NONE = 'ERR_BEIGNET_LN_NO_QUOTE this node gives no conversion quote';
/** One percent each side of the mid: the bid 99, the ask 101 units a sat. */
const BID: rfq.FixedPoint = { coefficient: 99_000_000n, scale: 0 };
const ASK: rfq.FixedPoint = { coefficient: 101_000_000n, scale: 0 };

const entry = (over: Partial<PrimaryAssetPrice> = {}): PrimaryAssetPrice => ({
	asset: { assetId: ASSET },
	rate: (): rfq.FixedPoint => NOMINAL,
	spreadPpm: 10_000,
	maxUnitsOut: 10_000_000n,
	maxUnitsIn: 10_000_000n,
	lifetimeSeconds: 600,
	...over
});

/** A giver's price over a channel with the taker: plain to an asset, the profile's to bitcoin. */
interface Giving {
	side: ConversionSide;
	/** What the price's payment branch reads as the peer's channels. */
	channels: Record<string, unknown>[];
	price: (
		request: rfq.QuoteRequest,
		peer?: Buffer
	) => Promise<lightning.AssetQuotePrice>;
	/** Prices `request` and keeps the quote, as the rfq server does. */
	serve: (request: rfq.QuoteRequest) => Promise<lightning.AssetQuotePrice>;
	request: (options?: ConversionQuoteOptions) => rfq.QuoteRequest;
	/** Marks a quote used by an attempt, as a giver's verify does. */
	use: (request: rfq.QuoteRequest) => void;
}
const giving = async (
	toAsset = true,
	assets: PrimaryAssetPrice[] = [entry()],
	units: { local: bigint; peer: bigint } = { local: 100_000n, peer: 500_000n }
): Promise<Giving> => {
	const side = await conversionSide();
	side.rows = [
		{
			channelId: Buffer.from(CHANNEL, 'hex'),
			peerPubkey: TAKER_HEX,
			// As the engine lists them open: a plain final channel NORMAL, an
			// asset channel of the splice profile CHANNEL_READY at most (a
			// string: the pin's ChannelState has no such member).
			state: toAsset
				? native.channel.ChannelState.NORMAL
				: ('CHANNEL_READY' as never),
			fundingSatoshis: 1_000_000n,
			...(toAsset ? {} : { auxiliary: true as const })
		}
	];
	if (!toAsset) side.ledger(false, [{ assetId: ASSET, ...units }]);
	const channels: Record<string, unknown>[] = [];
	const price = primaryNodePrice(
		{
			quotes: side.book,
			listChannels: () => [],
			matches: () => true,
			paymentChannels: () => channels as never
		},
		{ assets, now: () => side.clock.now },
		side.host
	);
	const call = async (
		request: rfq.QuoteRequest,
		peer: Buffer = TAKER
	): Promise<lightning.AssetQuotePrice> => price(peer, request);
	return {
		side,
		channels,
		price: call,
		serve: async (request): Promise<lightning.AssetQuotePrice> => {
			const priced = await call(request);
			const buy = request.transferType === rfq.TransferType.ReceivePayment;
			side.book.put(
				new rfq.QuoteSession(TAKER, request, side.clock.now).receive(
					TAKER,
					rfq.RFQ_ACCEPT_TYPE,
					rfq.encodeAccept({
						version: 1,
						id: request.id,
						expiry: priced.expiry,
						signature: Buffer.alloc(64),
						inAssetRate: buy ? priced.assetRate : rfq.BTC_RATE,
						outAssetRate: buy ? rfq.BTC_RATE : priced.assetRate,
						maxInAsset: priced.maxInAsset
					}),
					side.clock.now
				) as rfq.AcceptedQuote,
				'local'
			);
			return priced;
		},
		request: (options = {}): rfq.QuoteRequest =>
			conversionRequest({
				toAsset,
				expiry: side.clock.now + 120n,
				...options
			}),
		use: (request): void =>
			side.store.transaction((tx) =>
				tx.put(
					conversionQuoteUseKey(TAKER_HEX, request.id.toString('hex')),
					JSON.stringify({ version: 1, attempt: 'ef'.repeat(32) })
				)
			)
	};
};
/** A payment request of the taker: to be paid `units` of the asset, or to pay `msat` with it. */
const paymentRequest = (
	seed: number,
	options: { sell?: boolean; units?: bigint; msat?: bigint; now?: bigint } = {}
): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, seed),
	transferType: options.sell
		? rfq.TransferType.PayInvoice
		: rfq.TransferType.ReceivePayment,
	expiry: (options.now ?? 1_000n) + 120n,
	inAsset: options.sell ? { assetId: Buffer.alloc(32) } : { assetId: ASSET },
	outAsset: options.sell ? { assetId: ASSET } : { assetId: Buffer.alloc(32) },
	maxInAsset: options.sell
		? (options.msat ?? 100_000n)
		: (options.units ?? 100n)
});

describe('the conversion quote kind (#2151 T1b)', () => {
	describe('P1: a giver prices a conversion quote', () => {
		it('to an asset at the bid, its fill the most units the capacity buys, living as long as asked within the entry', async () => {
			const g = await giving();
			const priced = await g.price(g.request());
			expect(priced.assetRate).to.deep.equal(BID);
			expect(priced.maxInAsset).to.equal(990_000n);
			expect(worth(990_000n, BID) <= 1_000_000_000n).to.equal(true);
			expect(worth(990_001n, BID) > 1_000_000_000n).to.equal(true);
			expect(priced.expiry).to.equal(1_120n);
			// A longer request is held to the entry's lifetime.
			g.side.clock.now += 200n;
			const later = await g.price(
				g.request({ seed: 0x32, expiry: g.side.clock.now + 3_000n })
			);
			expect(later.expiry).to.equal(g.side.clock.now + 600n);
			// No payment adjustment: a mid of a fine scale gives the plain bid.
			const fine = await giving(true, [
				entry({ rate: () => ({ coefficient: 123_456_789n, scale: 3 }) })
			]);
			const bid = await fine.price(fine.request());
			expect(bid.assetRate).to.deep.equal({
				coefficient: (123_456_789n * 990_000n) / 1_000_000n,
				scale: 3
			});
		});

		it('to bitcoin at the ask, rounded up, its fill what every unit of the channel fetches', async () => {
			const g = await giving(false);
			const priced = await g.price(g.request());
			expect(priced.assetRate).to.deep.equal(ASK);
			expect(priced.maxInAsset).to.equal(worth(600_000n, ASK));
			const odd = await giving(false, [
				entry({ rate: () => ({ coefficient: 100_000_001n, scale: 0 }) })
			]);
			expect((await odd.price(odd.request())).assetRate).to.deep.equal({
				coefficient: 101_000_002n,
				scale: 0
			});
		});

		// TF1 (G-B): the engine lists an asset opening and a converted era to
		// an asset at CHANNEL_READY when open, never NORMAL.
		it('to bitcoin over an asset channel at CHANNEL_READY, as the engine lists the splice profile open, and still at NORMAL, as it lists an overlay channel', async () => {
			const g = await giving(false);
			expect(g.side.rows[0]).to.include({
				state: 'CHANNEL_READY',
				auxiliary: true
			});
			expect(await outcome(g.price(g.request()))).to.equal('priced');
			const overlay = await giving(false);
			overlay.side.rows[0].state = native.channel.ChannelState.NORMAL;
			expect(await outcome(overlay.price(overlay.request()))).to.equal(
				'priced'
			);
			// A bitcoin channel is open at NORMAL, to an asset; at
			// CHANNEL_READY it is refused (the refusal table).
			const plain = await giving();
			expect(plain.side.rows[0].state).to.equal(
				native.channel.ChannelState.NORMAL
			);
			expect(await outcome(plain.price(plain.request()))).to.equal('priced');
		});

		it("counts a live conversion quote against maxUnitsOut and maxUnitsIn, in the book and before it, and never against what the peer's channels hold for payments", async () => {
			for (const kept of [true, false]) {
				// 990,000 units of the conversion and 100 of the payment.
				for (const [bound, answer] of [
					[
						990_099n,
						'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
					],
					[990_100n, 'priced']
				] as const) {
					const g = await giving(true, [entry({ maxUnitsOut: bound })]);
					// The peer's channels hold 200 units for payments.
					g.channels.push({
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						localAssetBalance: 200n,
						remoteAssetBalance: 200n,
						dustLimitSatoshis: 354n
					});
					const conversion = g.request();
					if (kept) await g.serve(conversion);
					else await g.price(conversion);
					expect(
						await outcome(g.price(paymentRequest(0x61))),
						`${kept ? 'in the book' : 'priced'}, bound ${bound}`
					).to.equal(answer);
				}
			}
			// To bitcoin: 599,999 units of the conversion and 101 of the payment.
			for (const kept of [true, false])
				for (const [bound, answer] of [
					[
						600_099n,
						'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to take in more of the asset than maxUnitsIn'
					],
					[600_100n, 'priced']
				] as const) {
					const g = await giving(false, [entry({ maxUnitsIn: bound })]);
					g.channels.push({
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						localAssetBalance: 200n,
						remoteAssetBalance: 200n,
						dustLimitSatoshis: 354n
					});
					const conversion = g.request();
					if (kept) await g.serve(conversion);
					else await g.price(conversion);
					expect(
						await outcome(g.price(paymentRequest(0x61, { sell: true }))),
						`${kept ? 'in the book' : 'priced'}, bound ${bound}`
					).to.equal(answer);
				}
		});

		it('refuses, before any await and spending nothing, a malformed marker or feerate, a group key, a channel that is not open with the peer, a type that does not fit, a live conversion, and to bitcoin a ledger it cannot convert', async () => {
			const cases: [
				string,
				string,
				(g: Giving) => rfq.QuoteRequest,
				boolean?
			][] = [
				[
					'marker',
					'ERR_BEIGNET_LN_INVALID the conversion quote marker is not 37 bytes',
					(g): rfq.QuoteRequest => g.request({ marker: Buffer.alloc(36, 1) })
				],
				[
					'feerate',
					'ERR_BEIGNET_LN_INVALID the conversion quote feerate is not from 253 to 100000 sat/kw',
					(g): rfq.QuoteRequest => {
						const value = conversionMarkerRecord({
							channelId: CHANNEL,
							feeratePerKw: 253
						}).value;
						value.writeUInt32BE(252, 33);
						return g.request({ marker: value });
					}
				],
				[
					'group key',
					'ERR_BEIGNET_LN_INVALID a conversion quote names an asset ID, not a group key',
					(g): rfq.QuoteRequest => g.request({ asset: { groupKey: GROUP } })
				],
				[
					'no row',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows = [];
						return g.request();
					}
				],
				[
					'another peer',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].peerPubkey = OTHER.toString('hex');
						return g.request();
					}
				],
				[
					'not open',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'AWAITING_REESTABLISH' as never;
						return g.request();
					}
				],
				[
					'to an asset over an asset channel',
					`${REFUSED} an asset channel converts to bitcoin, not to an asset`,
					(g): rfq.QuoteRequest => {
						g.side.rows[0].auxiliary = true;
						return g.request();
					}
				],
				[
					'to bitcoin over a bitcoin channel',
					`${REFUSED} a bitcoin channel converts to an asset, not to bitcoin`,
					(g): rfq.QuoteRequest => {
						delete g.side.rows[0].auxiliary;
						// Open as a bitcoin channel, so the kind is what refuses.
						g.side.rows[0].state = native.channel.ChannelState.NORMAL;
						return g.request();
					},
					false
				],
				// TF1 (G-B): an asset channel is open at CHANNEL_READY only, and
				// a bitcoin channel at NORMAL only.
				...(
					[
						'AWAITING_TX_SIGNATURES',
						'SPLICING',
						'AWAITING_FUNDING_CONFIRMED',
						'AWAITING_CHANNEL_READY',
						'AWAITING_REESTABLISH',
						'ERRORED',
						'SHUTTING_DOWN',
						'NEGOTIATING_CLOSING',
						'CLOSED',
						'FORCE_CLOSED'
					] as const
				).map(
					(
						state
					): [string, string, (g: Giving) => rfq.QuoteRequest, boolean] => [
						`an asset channel at ${state}`,
						'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
						(g): rfq.QuoteRequest => {
							g.side.rows[0].state = state as never;
							return g.request();
						},
						false
					]
				),
				[
					'an asset channel at CHANNEL_READY with another peer',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'CHANNEL_READY' as never;
						g.side.rows[0].peerPubkey = OTHER.toString('hex');
						return g.request();
					},
					false
				],
				[
					'a bitcoin channel at CHANNEL_READY, to an asset',
					'ERR_BEIGNET_LN_UNKNOWN_CHANNEL the conversion quote names no open channel with the peer',
					(g): rfq.QuoteRequest => {
						g.side.rows[0].state = 'CHANNEL_READY' as never;
						return g.request();
					}
				],
				...(['pending', 'released', 'funded'] as const).map(
					(state): [string, string, (g: Giving) => rfq.QuoteRequest] => [
						state,
						`${REFUSED} A conversion of this channel is in progress`,
						(g): rfq.QuoteRequest => {
							g.side.rows[0].conversion = { state };
							return g.request();
						}
					]
				),
				[
					'held',
					`${REFUSED} A conversion of this channel is in progress`,
					(g): rfq.QuoteRequest => {
						g.side.rows[0].conversion = { state: 'adopted', held: true };
						return g.request();
					}
				],
				[
					'no ledger',
					`${REFUSED} the asset ledger of the channel cannot be read`,
					(g): rfq.QuoteRequest => {
						g.side.backend.rows.clear();
						return g.request();
					},
					false
				],
				// An era row that does not read: the current era's view is
				// unreadable (#2151 T5b4c), where any era row refused as converted.
				[
					'an era head that does not read',
					`${REFUSED} the asset ledger of the channel cannot be read`,
					(g): rfq.QuoteRequest => {
						g.side.store.transaction((tx) =>
							tx.put(conversionEraKey(CHANNEL), '"era"')
						);
						return g.request();
					},
					false
				],
				[
					'another asset',
					`${REFUSED} Asset conversion quote names another asset`,
					(g): rfq.QuoteRequest =>
						g.request({ asset: { assetId: OTHER_ASSET } }),
					false
				]
			];
			for (const [name, answer, made, toAsset] of cases) {
				const g = await giving(toAsset ?? true);
				const request = made(g);
				const listed = g.side.records;
				let read = 0;
				g.side.wallet.stores.assets.listAssets = async (): Promise<
					typeof listed
				> => {
					read++;
					return listed;
				};
				const before = g.side.conversionRows();
				expect(await outcome(g.price(request)), name).to.equal(answer);
				expect(read, name).to.equal(0);
				// No quote counted for the day.
				expect(g.side.conversionRows(), name).to.deep.equal(before);
				expect(before, name).not.to.have.property(conversionQuotaKey(CHANNEL));
			}
			// Several issuances, to bitcoin.
			const several = await giving(false);
			several.side.backend.rows.clear();
			several.side.ledger(false, [
				{ assetId: ASSET, local: 1n, peer: 1n },
				{ assetId: OTHER_ASSET, local: 1n, peer: 1n }
			]);
			expect(await outcome(several.price(several.request()))).to.equal(
				`${REFUSED} Asset conversion of several issuances needs a later version`
			);
			// A conversion that ended, or one no attempt holds, leaves the channel free.
			for (const conversion of [
				{ state: 'pending', orphan: true },
				{ state: 'withdrawn' },
				{ state: 'adopted' }
			] as const) {
				const g = await giving();
				g.side.rows[0].conversion = conversion;
				expect(await outcome(g.price(g.request()))).to.equal('priced');
			}
			// What a group-key request spent: nothing, so the next is priced.
			const g = await giving();
			await outcome(g.price(g.request({ asset: { groupKey: GROUP } })));
			expect(await outcome(g.price(g.request({ seed: 0x32 })))).to.equal(
				'priced'
			);
		});

		it('refuses, spending nothing, a request whose accept its own session would refuse: a smaller maximum, fill or kill, a minimum or a rate limit', async () => {
			for (const odd of [
				{ maxInAsset: 1_000n },
				{ executionPolicy: rfq.ExecutionPolicy.FillOrKill },
				{ minInAsset: 10n ** 12n },
				{ assetRateLimit: { coefficient: 10n ** 15n, scale: 0 } }
			]) {
				const g = await giving();
				// As the rfq server does: priced, then kept through its session.
				expect(
					await outcome(g.serve({ ...g.request(), ...odd })),
					Object.keys(odd)[0]
				).to.equal(
					'ERR_BEIGNET_LN_INVALID a conversion request asks the most, immediate or cancel, with no minimum or rate limit'
				);
				expect(g.side.book.list(), Object.keys(odd)[0]).to.deep.equal([]);
				expect(g.side.conversionRows(), Object.keys(odd)[0]).to.deep.equal({});
				expect(
					await outcome(g.price(g.request({ seed: 0x32 }))),
					Object.keys(odd)[0]
				).to.equal('priced');
			}
		});

		it("prices by the entry of the asset ID or its group: to an asset the group of the units the giver holds, to bitcoin the channel's where the giver holds none", async () => {
			const byGroup = [entry({ asset: { groupKey: GROUP } })];
			const toAsset = await giving(true, byGroup);
			expect(await outcome(toAsset.price(toAsset.request()))).to.equal(
				'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset'
			);
			toAsset.side.records = ownedRecords(10n, ASSET, GROUP);
			expect(
				await outcome(toAsset.price(toAsset.request({ seed: 0x32 })))
			).to.equal('priced');
			// To bitcoin over a channel whose issuance the giver never held.
			const toBitcoin = await giving(false, byGroup);
			toBitcoin.side.backend.rows.clear();
			const { profileStore } = await import('./lightning-profile-fixture');
			profileStore(toBitcoin.side.store, {
				channelId: Buffer.from(CHANNEL, 'hex'),
				initiator: false,
				assets: [{ assetId: ASSET, local: 100_000n, peer: 500_000n }],
				group: GROUP,
				head: {
					stateNumber: 7n,
					balances: [{ assetId: ASSET, local: 100_000n, peer: 500_000n }]
				}
			});
			expect(await outcome(toBitcoin.price(toBitcoin.request()))).to.equal(
				'priced'
			);
			// The entry of the ID first, beside its group's.
			const both = await giving(true, [
				entry({ asset: { groupKey: GROUP }, spreadPpm: 0 }),
				entry()
			]);
			both.side.records = ownedRecords(10n, ASSET, GROUP);
			expect((await both.price(both.request())).assetRate).to.deep.equal(BID);
			const none = await giving(true, [
				entry({ asset: { assetId: OTHER_ASSET } })
			]);
			expect(await outcome(none.price(none.request()))).to.equal(
				'ERR_BEIGNET_LN_NO_QUOTE this node gives no price for that asset'
			);
		});

		it('refuses an alias another quote has, a second live unused quote for the channel, a fill of nothing and one past the bound', async () => {
			const tail = Buffer.alloc(8, 0x77);
			const id = (head: number): Buffer =>
				Buffer.concat([Buffer.alloc(24, head), tail]);
			// The alias of a quote in the book, and of one priced and not yet kept.
			const g = await giving();
			await g.serve(g.request({ id: id(1) }));
			g.use(g.request({ id: id(1) }));
			expect(await outcome(g.price(g.request({ id: id(2) })))).to.equal(
				'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
			);
			const p = await giving();
			await p.price(p.request({ id: id(1) }));
			expect(await outcome(p.price(p.request({ id: id(2) })))).to.equal(
				'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
			);
			// One live unused conversion quote for the channel, in the book or
			// priced; the next once the first is used, or its time is over.
			const live = await giving();
			const first = live.request();
			await live.serve(first);
			const busy = `ERR_BEIGNET_LN_PRICE_BOUND the channel has a live conversion quote`;
			expect(await outcome(live.price(live.request({ seed: 0x32 })))).to.equal(
				busy
			);
			live.use(first);
			expect(await outcome(live.price(live.request({ seed: 0x33 })))).to.equal(
				'priced'
			);
			expect(await outcome(live.price(live.request({ seed: 0x34 })))).to.equal(
				busy
			);
			live.side.clock.now += 121n;
			expect(await outcome(live.price(live.request({ seed: 0x35 })))).to.equal(
				'priced'
			);
			// A rate that converts no unit.
			const coarse = await giving(true, [
				entry({ rate: () => ({ coefficient: 1n, scale: 0 }) })
			]);
			expect(await outcome(coarse.price(coarse.request()))).to.equal(
				'ERR_BEIGNET_LN_RATE_TOO_COARSE at this rate the channel converts no unit'
			);
			const empty = await giving(false, [entry()], { local: 0n, peer: 0n });
			expect(await outcome(empty.price(empty.request()))).to.equal(
				'ERR_BEIGNET_LN_RATE_TOO_COARSE at this rate the channel converts no unit'
			);
			// Past the bound alone.
			const bound = await giving(true, [entry({ maxUnitsOut: 989_999n })]);
			expect(await outcome(bound.price(bound.request()))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
			);
			const fits = await giving(true, [entry({ maxUnitsOut: 990_000n })]);
			expect(await outcome(fits.price(fits.request()))).to.equal('priced');
			// None of these refusals counted a quote for the day.
			for (const refused of [g, p, coarse, empty, bound])
				expect(
					refused.side.conversionRows()[conversionQuotaKey(CHANNEL)]
				).to.equal(
					refused === g || refused === p
						? JSON.stringify({ version: 1, day: 0, count: 1 })
						: undefined
				);
		});

		it("gives a channel 24 conversion quotes a UTC day, the 25th refused and the next day's given", async () => {
			const g = await giving();
			for (let n = 0; n < 24; n++) {
				expect(
					await outcome(g.price(g.request({ seed: 0x40 + n }))),
					`quote ${n + 1}`
				).to.equal('priced');
				// Each one's time over before the next.
				g.side.clock.now += 121n;
			}
			expect(g.side.conversionRows()[conversionQuotaKey(CHANNEL)]).to.equal(
				JSON.stringify({ version: 1, day: 0, count: 24 })
			);
			expect(await outcome(g.price(g.request({ seed: 0x60 })))).to.equal(
				'ERR_BEIGNET_LN_PRICE_BOUND the channel has had its conversion quotes for the day'
			);
			g.side.clock.now = 86_400n + 1_000n;
			expect(await outcome(g.price(g.request({ seed: 0x61 })))).to.equal(
				'priced'
			);
			expect(g.side.conversionRows()[conversionQuotaKey(CHANNEL)]).to.equal(
				JSON.stringify({ version: 1, day: 1, count: 1 })
			);
			// A count that does not read refuses the price, failing closed.
			g.side.store.transaction((tx) =>
				tx.put(conversionQuotaKey(CHANNEL), '{"version":2}')
			);
			g.side.clock.now += 121n;
			expect(await outcome(g.price(g.request({ seed: 0x62 })))).to.equal(
				'Error Unreadable asset conversion quota'
			);
		});

		it('refuses a conversion request without the conversion host, whatever its asset', async () => {
			const price = primaryNodePrice(
				{
					quotes: new lightning.QuoteBook(new lightning.MemoryLightningStore()),
					listChannels: () => [],
					matches: () => true
				},
				{ assets: [entry()] }
			);
			// Refused at once, as a payment's price refuses.
			expect(
				await outcome(
					(async (): Promise<unknown> => price(TAKER, conversionRequest()))()
				)
			).to.equal(NONE);
		});
	});

	describe('with an engine with asset channels', () => {
		let undo: () => void;
		beforeEach(() => {
			undo = withAssetEngine();
			ENGINE_API.surfaces.push('prepareForward');
		});
		afterEach(() => {
			ENGINE_API.surfaces.splice(
				ENGINE_API.surfaces.indexOf('prepareForward'),
				1
			);
			closePrimaries();
			undo();
		});

		describe("P2: a taker's ask", () => {
			const payments = (made: Started): AssetPayments =>
				innards(made.service).payments as unknown as AssetPayments;

			it("asks the most it can for an asset ID of the channel, immediate or cancel, with the marker, and keeps the answer as the peer's", async () => {
				const made = startedService();
				const asked = quotingPeer(made, undefined, undefined, () => ({
					rate: NOMINAL,
					fill: 5_000n
				}));
				const stored = await payments(made).askConversionQuote({
					peer: KEY,
					channelId: Buffer.from(CHANNEL, 'hex'),
					assetId: ASSET,
					toAsset: true,
					feeratePerKw: 1_000
				});
				expect(asked).to.have.length(1);
				const request = asked[0];
				expect(request.transferType).to.equal(rfq.TransferType.ReceivePayment);
				expect(request.inAsset).to.deep.equal({ assetId: ASSET });
				expect(request.outAsset).to.deep.equal({ assetId: Buffer.alloc(32) });
				expect(request.maxInAsset).to.equal(0xffff_ffff_ffff_ffffn);
				expect(request.executionPolicy).to.equal(
					rfq.ExecutionPolicy.ImmediateOrCancel
				);
				expect(request.expiry).to.equal(made.clock.now + 120n);
				expect(request.unknownOddTypes).to.deep.equal([
					conversionMarkerRecord({ channelId: CHANNEL, feeratePerKw: 1_000 })
				]);
				expect(stored.origin).to.equal('peer');
				expect(stored.peer).to.equal(KEY.toString('hex'));
				expect(stored.id).to.equal(request.id.toString('hex'));
				expect(
					rfq.decodeAccept(Buffer.from(stored.accept, 'hex')).maxInAsset
				).to.equal(5_000n);
				// To bitcoin, a sell quote, for as long as asked.
				const sold = await payments(made).askConversionQuote({
					peer: KEY,
					channelId: Buffer.from(CHANNEL, 'hex'),
					assetId: ASSET,
					toAsset: false,
					feeratePerKw: 253,
					lifetimeSeconds: 600
				});
				expect(asked[1].transferType).to.equal(rfq.TransferType.PayInvoice);
				expect(asked[1].outAsset).to.deep.equal({ assetId: ASSET });
				expect(asked[1].expiry).to.equal(made.clock.now + 600n);
				expect(sold.origin).to.equal('peer');
				made.service.close();
			});

			it('refuses an accept with no fill, a fill of 0 or the maximum, keeping nothing, and a lifetime out of bounds', async () => {
				for (const fill of [undefined, 0n, 0xffff_ffff_ffff_ffffn]) {
					const made = startedService();
					quotingPeer(made, undefined, undefined, () =>
						fill === undefined ? { rate: NOMINAL } : { rate: NOMINAL, fill }
					);
					expect(
						await outcome(
							payments(made).askConversionQuote({
								peer: KEY,
								channelId: Buffer.from(CHANNEL, 'hex'),
								assetId: ASSET,
								toAsset: true,
								feeratePerKw: 1_000
							})
						),
						String(fill)
					).to.equal(
						'ERR_BEIGNET_LN_NO_QUOTE the peer gave no conversion fill'
					);
					expect(payments(made).quotes.list()).to.deep.equal([]);
					made.service.close();
				}
				const made = startedService();
				const asked = quotingPeer(made);
				for (const lifetimeSeconds of [29, 601, 1.5])
					expect(
						await outcome(
							payments(made).askConversionQuote({
								peer: KEY,
								channelId: Buffer.from(CHANNEL, 'hex'),
								assetId: ASSET,
								toAsset: true,
								feeratePerKw: 1_000,
								lifetimeSeconds
							})
						)
					).to.equal(
						'ERR_BEIGNET_LN_INVALID a conversion quote lives from 30 to 600 seconds'
					);
				expect(asked).to.deep.equal([]);
				made.service.close();
			});
		});

		describe('D1: a node that gives no conversion quote', () => {
			/** A bound host over a fake node whose peer KEY asks it for quotes. */
			const hosted = (
				forwards: boolean
			): {
				host: AssetLightningHost<unknown>;
				node: FakeNode;
				errors: unknown[];
				sent: { type: number; payload: Buffer }[];
				ask(request: rfq.QuoteRequest): Promise<void>;
			} => {
				const errors: unknown[] = [];
				const clock = { now: 1_000n };
				const host = createAssetLightningHost<unknown>({
					store: lightningStore(fakeBackend(), 'tap/ln/'),
					hrp: 'taprt',
					...(forwards
						? { fixedOutputFees: { budgetSatoshis: 10_000n }, forwards: true }
						: {}),
					now: (): bigint => clock.now,
					onError: (error): number => errors.push(error)
				});
				const node = fakeNode(
					[{ pubkey: KEY.toString('hex'), remoteInit: {} }],
					() => clock.now
				);
				node.hooks = host.attachment
					.auxiliaryChannels as IAuxiliaryChannelConfig;
				node.channels.push(fakeChannel(1, KEY.toString('hex'), 'NORMAL', 200n));
				host.attachment.bind(node);
				const sent: { type: number; payload: Buffer }[] = [];
				node.sendRawCustomMessage = (
					_peer: string,
					type: number,
					payload: Buffer
				): void => {
					sent.push({ type, payload });
				};
				return {
					host,
					node,
					errors,
					sent,
					ask: async (request): Promise<void> => {
						node.emit('raw-custom-message', {
							peerPubkey: KEY.toString('hex'),
							type: rfq.RFQ_REQUEST_TYPE,
							payload: rfq.encodeRequest(request)
						});
						for (let i = 0; i < 10; i++) await tick();
					}
				};
			};
			const fetchProvenance = async (): Promise<never> => {
				throw Error('not reached');
			};
			const said = (errors: unknown[]): string[] => errors.map(spoken);

			it("a wallet refuses one, and so does an application's own price, which is never asked", async () => {
				const wallet = hosted(false);
				wallet.host.start(fakeWallet(), { fetchProvenance });
				await wallet.ask(
					conversionRequest({ asset: { assetId: FUNDED_ASSET } })
				);
				expect(said(wallet.errors)).to.deep.equal([NONE]);
				expect(wallet.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE
				]);
				wallet.host.close();
				const own = hosted(false);
				const asked: rfq.QuoteRequest[] = [];
				own.host.start(fakeWallet(), {
					fetchProvenance,
					price: (_peer, request) => {
						asked.push(request);
						return { assetRate: NOMINAL, expiry: request.expiry };
					}
				});
				await own.ask(conversionRequest({ asset: { assetId: FUNDED_ASSET } }));
				expect(asked).to.deep.equal([]);
				expect(said(own.errors)).to.deep.equal([NONE]);
				// It still answers a payment's request.
				await own.ask(paymentRequest(0x61, { units: 10n }));
				expect(asked).to.have.length(1);
				expect(own.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE,
					rfq.RFQ_ACCEPT_TYPE
				]);
				own.host.close();
			});

			it('a primary without the opt-in refuses one, and otherwise prices as before', async () => {
				const primary = hosted(true);
				primary.host.start(fakeWallet(), {
					fetchProvenance,
					forwarding: true,
					primary: {
						assets: [entry({ asset: { assetId: FUNDED_ASSET } })]
					}
				});
				await primary.ask(
					conversionRequest({ asset: { assetId: FUNDED_ASSET } })
				);
				expect(said(primary.errors)).to.deep.equal([NONE]);
				expect(primary.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE
				]);
				await primary.ask({
					...paymentRequest(0x61, { units: 10n }),
					inAsset: { assetId: FUNDED_ASSET }
				});
				expect(primary.sent.map((m) => m.type)).to.deep.equal([
					rfq.RFQ_REJECT_TYPE,
					rfq.RFQ_ACCEPT_TYPE
				]);
				expect(said(primary.errors)).to.deep.equal([NONE]);
				primary.host.close();
			});
		});

		describe('X1: no payment takes a conversion quote', () => {
			/** A 'local' conversion quote of `from`, of the asset FUNDED_ASSET, in `book`. */
			const given = (
				book: lightning.QuoteBook,
				from: Buffer,
				options: ConversionQuoteOptions = {}
			): Buffer =>
				Buffer.from(
					book.put(
						conversionAccepted(from, {
							asset: { assetId: FUNDED_ASSET },
							seed: 0x41,
							expiry: 1_600n,
							...options
						}),
						'local'
					).id,
					'hex'
				);

			it('a primary forwards to no conversion alias, and values no incoming leg under one', () => {
				const p = profilePrimary();
				const conversion = given(p.payments.quotes, KEY);
				expect(p.payments.prepareForward(p.btcIn({}, conversion))).to.equal(
					undefined
				);
				// An asset leg in to the conversion's alias: no quote of this node.
				expect(
					outcomeSync(() =>
						p.payments.prepareForward(
							p.profileIn(
								50n,
								{},
								{
									outgoing: undefined,
									shortChannelId: alias(conversion)
								}
							)
						)
					)
				).to.equal(
					'ERR_BEIGNET_LN_PAYMENT the short channel id is no quote of this node'
				);
				// A to-bitcoin conversion quote A was given is no quote its HTLC pays.
				const sold = given(p.payments.quotes, OTHER, {
					toAsset: false,
					seed: 0x42
				});
				expect(
					outcomeSync(() =>
						p.payments.prepareForward(
							p.profileIn(50n, { hostRecord: Buffer.from(sold) })
						)
					)
				).to.equal(
					'ERR_BEIGNET_LN_PAYMENT the incoming HTLC names no quote this node gave its peer'
				);
				// The wallets' own quotes are served as before.
				expect(p.payments.prepareForward(p.btcIn())).not.to.equal(undefined);
				expect(PAY_ID.length).to.equal(32);
			});

			it("a forward by alias to a wallet whose quote's alias a conversion request named is still served", async () => {
				const p = profilePrimary();
				p.switch.policy = {
					assets: [entry({ asset: { assetId: FUNDED_ASSET } })]
				};
				const host = new DualConversionHost(p.store, {
					feerateMarginPerKw: 250
				});
				const rows = [
					{
						channelId: Buffer.from(CHANNEL, 'hex'),
						peerPubkey: KEY.toString('hex'),
						state: native.channel.ChannelState.NORMAL,
						fundingSatoshis: 1_000_000n
					}
				];
				host.link({
					quotes: p.payments.quotes,
					node: () =>
						({
							listChannels: () => rows,
							getAuxiliaryChannelInfo: () => undefined
						}) as unknown as IAssetNode,
					now: () => p.clock.now
				});
				const wallet = fakeWallet();
				wallet.stores.assets.listAssets = async (): Promise<
					ReturnType<typeof ownedRecords>
				> => ownedRecords(10n, FUNDED_ASSET);
				await host.attach(wallet);
				const price = primaryNodePrice(p.payments, p.switch.policy, host);
				const sameAlias = Buffer.concat([
					Buffer.alloc(24, 0x99),
					OUT_ID.subarray(24)
				]);
				expect(
					await outcome(
						price(
							KEY,
							conversionRequest({
								id: sameAlias,
								asset: { assetId: FUNDED_ASSET },
								expiry: p.clock.now + 120n
							})
						)
					)
				).to.equal(
					'ERR_LIGHTNING_QUOTE_CONFLICT the short channel id of this quote ID is already that of another quote'
				);
				expect(
					p.payments.quotes.findByScid(rfq.quoteIdToScid(OUT_ID))?.id
				).to.equal(OUT_ID.toString('hex'));
				expect(p.payments.prepareForward(p.btcIn())).not.to.equal(undefined);
			});

			it("a wallet's payment takes no route hint's conversion alias, and createInvoice, payOnce and payParts refuse a conversion quote named to them", async () => {
				const made = startedService();
				const peer = KEY.toString('hex');
				const channel = fakeChannel(1, peer, 'NORMAL', 50n);
				made.node.channels.push(channel);
				const asked = quotingPeer(made);
				const pay = innards(made.service).payments as unknown as AssetPayments;
				const book = new lightning.QuoteBook(made.store, {
					now: (): bigint => made.clock.now
				});
				// A conversion quote this wallet gave, whose alias an invoice names.
				const conversion = given(book, KEY);
				const theirs = peerInvoice(made, conversion, 2n, 0x41);
				const quoted = await pay.quotePayment({
					channelId: channel.info.channelId,
					invoice: theirs.invoice,
					asset: { assetId: FUNDED_ASSET }
				});
				expect(quoted.quoteId.equals(conversion)).to.equal(false);
				expect(asked).to.have.length(1);
				// Conversion quotes this wallet took, named as a payment's quote.
				const NAMED =
					'ERR_BEIGNET_LN_PAYMENT a conversion quote prices no payment';
				const taken = (seed: number, toAsset: boolean): Buffer =>
					Buffer.from(
						book.put(
							conversionAccepted(KEY, {
								asset: { assetId: FUNDED_ASSET },
								seed,
								toAsset,
								expiry: 1_600n
							}),
							'peer'
						).id,
						'hex'
					);
				expect(
					await outcome(
						pay.createInvoice({
							peer: KEY,
							asset: { assetId: FUNDED_ASSET },
							amount: 25n,
							quoteId: taken(0x43, true)
						})
					)
				).to.equal(NAMED);
				const payable25 = payable(made, 25n, 0x44);
				const sold = taken(0x45, false);
				expect(
					await outcome(
						pay.payInvoice({
							channelId: payable25.channel.info.channelId,
							invoice: payable25.invoice,
							asset: { assetId: FUNDED_ASSET },
							quoteId: sold,
							maxAssetAmount: 1_000_000n
						})
					)
				).to.equal(NAMED);
				const { Feature, FeatureFlags } = native.features;
				const bits = FeatureFlags.empty();
				bits.setCompulsory(Feature.TLV_ONION);
				bits.setCompulsory(Feature.PAYMENT_SECRET);
				bits.setOptional(Feature.BASIC_MPP);
				const parts = native.invoice.encode({
					network: native.invoice.Network.REGTEST,
					amountMsat: 50_000n,
					timestamp: Number(made.clock.now),
					paymentHash: createHash('sha256')
						.update(Buffer.alloc(32, 0x46))
						.digest(),
					paymentSecret: Buffer.alloc(32, 7),
					description: 'in parts',
					expiry: 3600,
					minFinalCltvExpiry: 18,
					featureBits: bits,
					privateKey: Buffer.from('00'.repeat(31) + '01', 'hex')
				});
				expect(
					await outcome(
						pay.payInvoice({
							channelId: channel.info.channelId,
							invoice: parts,
							asset: { assetId: FUNDED_ASSET },
							quoteId: sold,
							maxAssetAmount: 1_000_000n,
							parts: [
								{ channelId: channel.info.channelId, valueMsat: 25_000n },
								{ channelId: channel.info.channelId, valueMsat: 25_000n }
							]
						})
					)
				).to.equal(NAMED);
				expect(made.node.sends).to.deep.equal([]);
				made.service.close();
			});
		});
	});
});

/** The code and text of a synchronous refusal, or 'answered'. */
const outcomeSync = (run: () => unknown): string => {
	try {
		run();
	} catch (error) {
		return spoken(error);
	}
	return 'answered';
};
