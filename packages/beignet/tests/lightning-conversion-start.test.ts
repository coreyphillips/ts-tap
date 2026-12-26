import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq, type TapError } from 'ts-tap';
import { createAssetLightningHost } from '../src/lightning';
import {
	conversionTermsDigest,
	type ConversionLedger
} from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionEraKey,
	conversionQuoteUseKey,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import type {
	ConversionChannelInfo,
	IAssetConversionParentFacts,
	IAssetConversionTermsContext,
	IAssetNode,
	IConversionStartResult,
	IConversionStatus,
	IProfileChannelInfo
} from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	conversionAccepted,
	facts,
	ledgerView,
	NOMINAL,
	OTHER_ASSET,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import {
	engineStatesItsOwnContract,
	fakeNode,
	fakeWallet,
	innards,
	KEY,
	quotingPeer,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import { profileInfo, profileStore } from './lightning-profile-fixture';

/*
 * The app-facing conversion API of #2151 T1b-app over fakes, on every
 * engine: `quoteConversion`, `startConversion` and `conversionStatus`, the
 * up-front refusals in their order, and what each gives. This node is the
 * quote's taker; its peer KEY is the giver.
 */

const PEER_HEX = KEY.toString('hex');
const CHANNEL_ID = Buffer.from(CHANNEL, 'hex');
const ATTEMPT_HEX = 'a1'.repeat(32);
const DECLINED = 'Asset conversion host declined the terms';
/** The flat fee at 4 sat/vB: 1,000 sat/kw over 3,000 weight units. */
const FEE_SATS = 3_000n;

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => unknown): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(
			error as Error
		).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const U = 'ERR_BEIGNET_LN_UNSUPPORTED';
const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const UNSUPPORTED = `${U} Asset conversion requires dualFunding.assetConversion`;
const UNKNOWN =
	'ERR_BEIGNET_LN_UNKNOWN_CHANNEL no channel of this node has this channel ID';
const OFFLINE =
	'ERR_BEIGNET_LN_PEER_OFFLINE Asset conversion requires a connected peer';
const NO_QUOTE =
	'ERR_BEIGNET_LN_QUOTE_EXPIRED the conversion quote is used or expired: ask for a new one';
const HELD = `${R} A conversion of this channel is in progress`;
const HTLC = `${R} Asset conversion requires a channel with no HTLC`;
const OUTBOX = `${R} Asset conversion requires no pending asset payment change`;
const UNDELIVERED = `${R} Asset conversion requires every asset update delivered`;
const ROUND = `${R} Asset conversion requires no asset update round in progress`;
const LEDGER = `${R} Asset conversion host ledger is not at the parent's state`;
const SEVERAL = `${R} Asset conversion of several issuances needs a later version`;
const ANOTHER = `${R} Asset conversion quote names another asset`;

/** A service of this node over fakes, given a conversion host as the host's start gives one. */
interface Converting {
	made: Started;
	host: DualConversionHost;
	payments: AssetPayments;
	/** The node's listing. */
	rows: Partial<ConversionChannelInfo>[];
	/** The info of each channel of the profile, by channel ID in hex. */
	infos: Map<string, IProfileChannelInfo>;
	/** The quote requests the peer was sent. */
	asked: rfq.QuoteRequest[];
	/** The node's `startConversion` calls. */
	starts: { channelId: Buffer; reference: Buffer }[];
	/** What the node's `startConversion` does once called. */
	engine?: (
		channelId: Buffer,
		request: { reference: Buffer }
	) => Promise<IConversionStartResult>;
	/** What the conversion host said to its onError. */
	said: unknown[];
}

/** The listing row of the channel: plain to an asset, the profile's to bitcoin. */
const row = (toAsset: boolean): Partial<ConversionChannelInfo> => ({
	channelId: Buffer.from(CHANNEL_ID),
	peerPubkey: PEER_HEX,
	state: native.channel.ChannelState.NORMAL,
	fundingSatoshis: 1_000_000n,
	localBalanceMsat: 600_000_000n,
	remoteBalanceMsat: 400_000_000n,
	isOpener: true,
	feeratePerKw: 253,
	htlcCount: 0,
	fundingTxid: TXID,
	fundingOutputIndex: 1,
	...(toAsset ? {} : { auxiliary: true as const })
});

/** Writes this side's ledger of `channelId` at state 7: the opener's, holding `units`. */
const ledger = (
	c: Converting,
	units: { assetId: Buffer; local: bigint; peer: bigint }[],
	channelId: Buffer = CHANNEL_ID
): void => {
	profileStore(c.made.store, {
		channelId,
		initiator: true,
		assets: units,
		head: { stateNumber: 7n, balances: units }
	});
};

const converting = async (
	options: { toAsset?: boolean; ledger?: boolean } = {}
): Promise<Converting> => {
	const toAsset = options.toAsset ?? true;
	const made = startedService();
	const payments = innards(made.service).payments as unknown as AssetPayments;
	const said: unknown[] = [];
	const host = new DualConversionHost(
		made.store,
		{ feerateMarginPerKw: 250 },
		(error) => said.push(error)
	);
	const node = made.node as unknown as IAssetNode;
	host.link({
		quotes: payments.quotes,
		node: () => node,
		now: () => made.clock.now
	});
	await host.attach(made.wallet);
	// The host's start gives a service its conversion host only with the
	// opt-in, over an engine that names the surface: here it is handed in
	// as that start hands it.
	Object.assign(
		(made.service as unknown as { options: Record<string, unknown> }).options,
		{ conversions: host }
	);
	const c: Converting = {
		made,
		host,
		payments,
		rows: [row(toAsset)],
		infos: new Map(),
		asked: [],
		starts: [],
		said
	};
	if (!toAsset) c.infos.set(CHANNEL, profileInfo(CHANNEL_ID, PEER_HEX));
	if (!toAsset && options.ledger !== false)
		ledger(c, [{ assetId: ASSET, local: 500_000n, peer: 100_000n }]);
	const fake = made.node as unknown as Record<string, unknown>;
	fake.listChannels = (): unknown[] => c.rows;
	fake.getAuxiliaryChannelInfo = (id: Buffer): unknown =>
		c.infos.get(id.toString('hex'));
	fake.startConversion = async (
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		c.starts.push({ channelId, reference: request.reference });
		if (!c.engine) throw Error('not reached in this test');
		return c.engine(channelId, request);
	};
	c.asked = quotingPeer(made, undefined, undefined, (request) => ({
		rate: NOMINAL,
		fill:
			request.transferType === rfq.TransferType.ReceivePayment
				? 2_000_000n
				: 2_000_000_000n
	}));
	return c;
};

/** The terms context the fake engine gives this side, the opener and initiator. */
const engineContext = (
	toAsset: boolean,
	over: Partial<IAssetConversionParentFacts> = {}
): IAssetConversionTermsContext =>
	termsContext({
		channelId: CHANNEL,
		peer: PEER_HEX,
		attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
		isOpener: true,
		isInitiator: true,
		direction: toAsset ? 'to-asset' : 'to-plain',
		parent: {
			txid: TXID,
			outputIndex: 1,
			stateNumber: '7',
			type: toAsset ? 'plain' : 'asset',
			channelType: '00'
		},
		facts: facts(over)
	});

/**
 * The engine's start as the fake gives it: the initiator's terms, then
 * its verify, each declining the start with the engine's text, and, with
 * `abandon`, the attempt's end told before the start resolves.
 */
const engineStarts =
	(
		c: Converting,
		toAsset: boolean,
		options: {
			facts?: Partial<IAssetConversionParentFacts>;
			abandon?: string;
		} = {}
	) =>
	async (
		_channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		const ctx = engineContext(toAsset, options.facts);
		const { attempt: _attempt, ...start } = ctx;
		let bytes: string;
		try {
			bytes = JSON.stringify(
				await c.host.conversionTerms(start, {
					reference: Buffer.from(request.reference)
				})
			);
		} catch {
			throw Error(DECLINED);
		}
		const digest = conversionTermsDigest(bytes);
		if (!(await c.host.verifyConversionTerms(ctx, JSON.parse(bytes), digest)))
			throw Error(DECLINED);
		if (options.abandon) await c.host.abandonConversion(ctx, options.abandon);
		return {
			started: true,
			channelId: CHANNEL,
			attempt: ATTEMPT_HEX,
			termsDigest: digest.toString('hex'),
			direction: ctx.direction
		};
	};

/** A conversion quote of the peer in this node's book, as its ask keeps one. */
const keptQuote = (
	c: Converting,
	options: Parameters<typeof conversionAccepted>[1] & {
		origin?: lightning.QuoteOrigin;
	} = {}
): Buffer => {
	const stored = c.payments.quotes.put(
		conversionAccepted(KEY, {
			toAsset: !c.rows[0].auxiliary,
			expiry: c.made.clock.now + 120n,
			...options
		}),
		options.origin ?? 'peer'
	);
	return Buffer.from(stored.id, 'hex');
};

describe('the conversion start API (#2151 T1b-app)', () => {
	let undo: () => void;
	const services: Started[] = [];
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		for (const made of services.splice(0)) made.service.close();
		undo();
	});
	const track = <T extends { made: Started }>(c: T): T => {
		services.push(c.made);
		return c;
	};

	describe('S1: the up-front refusals', () => {
		it('without the conversion opt-in each method refuses, whatever the start options name, and a closed service refuses first', async () => {
			const made = startedService(undefined, {
				conversions: new DualConversionHost(
					new lightning.MemoryLightningStore(),
					{ feerateMarginPerKw: 250 }
				)
			} as never);
			services.push(made);
			const asked = quotingPeer(made);
			const service = made.service;
			expect(
				await outcome(() =>
					service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				)
			).to.equal(UNSUPPORTED);
			expect(
				await outcome(() =>
					service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: Buffer.alloc(32, 1)
					})
				)
			).to.equal(UNSUPPORTED);
			expect(
				await outcome(() => service.conversionStatus(CHANNEL_ID))
			).to.equal(UNSUPPORTED);
			expect(asked).to.deep.equal([]);
			service.close();
			const closed =
				'ERR_BEIGNET_LN_NOT_READY the asset Lightning service was closed';
			expect(
				await outcome(() =>
					service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				)
			).to.equal(closed);
			// With the opt-in too.
			const c = track(await converting());
			c.made.service.close();
			for (const call of [
				(): unknown =>
					c.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						feeRate: 4
					}),
				(): unknown =>
					c.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: Buffer.alloc(32, 1)
					}),
				(): unknown => c.made.service.conversionStatus(CHANNEL_ID)
			])
				expect(await outcome(call)).to.equal(closed);
			expect(c.asked).to.deep.equal([]);
			expect(c.starts).to.deep.equal([]);
		});

		it("with the opt-in over an engine that names the surface, the host's start gives the service its conversion host", async function () {
			const stated = engineStatesItsOwnContract()
				? (
						native.channel as {
							AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
						}
					).AUXILIARY_CHANNELS_API?.surfaces
				: undefined;
			if (!stated?.includes('assetConversion:v1')) return this.skip();
			const host = createAssetLightningHost<unknown>({
				store: new lightning.MemoryLightningStore(),
				hrp: 'taprt',
				dualFunding: {
					contribution: (): bigint => 50_000n,
					selectContribution: async (): Promise<never> => {
						throw Error('No fixture opening');
					},
					selectSplice: async (): Promise<never> => {
						throw Error('No fixture splice');
					},
					assetSpliceRecovery: true,
					assetConversion: {}
				}
			});
			const node = fakeNode([{ pubkey: PEER_HEX, remoteInit: {} }]);
			host.attachment.bind(node);
			const service = host.start(fakeWallet(), {
				fetchProvenance: async (): Promise<never> => {
					throw Error('not reached');
				}
			});
			try {
				expect(service.conversionStatus(CHANNEL_ID)).to.equal(undefined);
				expect(
					await outcome(() =>
						service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
					)
				).to.equal(UNKNOWN);
			} finally {
				service.close();
				host.close();
			}
		});

		it('quoteConversion refuses bad arguments before anything is read', async () => {
			const c = track(await converting());
			const invalid = (text: string): string =>
				`ERR_BEIGNET_LN_INVALID ${text}`;
			const quote = (
				params: Partial<Parameters<Started['service']['quoteConversion']>[0]>
			): Promise<string> =>
				outcome(() =>
					c.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						asset: ASSET,
						feeRate: 4,
						...params
					} as Parameters<Started['service']['quoteConversion']>[0])
				);
			// Even of a channel the node does not list.
			c.rows.splice(0);
			expect(await quote({ channelId: Buffer.alloc(31) })).to.equal(
				invalid('a conversion names its channel by a 32-byte ID')
			);
			for (const feeRate of [1.008, 400.001, Number.NaN, -4, Infinity])
				expect(await quote({ feeRate }), String(feeRate)).to.equal(
					invalid(
						'feeRate must give a conversion feerate from 253 to 100000 sat/kw'
					)
				);
			expect(
				await quote({ feeRate: '4' as unknown as number }),
				'a string'
			).to.equal(
				invalid(
					'feeRate must give a conversion feerate from 253 to 100000 sat/kw'
				)
			);
			expect(await quote({ asset: Buffer.alloc(31) })).to.equal(
				invalid('a conversion quote names an asset ID of 32 bytes')
			);
			for (const lifetimeSeconds of [29, 601, 120.5])
				expect(
					await quote({ lifetimeSeconds }),
					String(lifetimeSeconds)
				).to.equal(invalid('a conversion quote lives from 30 to 600 seconds'));
			expect(await quote({})).to.equal(UNKNOWN);
			expect(c.asked).to.deep.equal([]);
		});

		it('quoteConversion refuses, in order and before the ask, an unknown channel, a peer not connected, a conversion in progress, an HTLC, a pending asset change, an undelivered update, a round in progress and a ledger it cannot convert to bitcoin', async () => {
			const c = track(await converting({ toAsset: false, ledger: false }));
			const quote = (asset?: Buffer): Promise<string> =>
				outcome(() =>
					c.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						feeRate: 4,
						...(asset ? { asset } : {})
					})
				);
			const ladder = ladderOf(c);
			await ladder(quote);
			// The ledger, as the builder reads it, before the ask: none, one
			// that does not read, or one of two fundings.
			expect(await quote()).to.equal(LEDGER);
			const read = c.host.conversionLedger.bind(c.host);
			for (const view of oddLedgers()) {
				c.host.conversionLedger = (): ConversionLedger => ({
					view,
					seed: 0n
				});
				expect(await quote(), JSON.stringify(Object.keys(view))).to.equal(
					LEDGER
				);
			}
			c.host.conversionLedger = read;
			ledger(c, [{ assetId: ASSET, local: 500_000n, peer: 100_000n }]);
			// An era row that does not read: the current era's view is
			// unreadable (#2151 T5b4c), where any era row refused as converted.
			c.made.store.transaction((tx) => tx.put(conversionEraKey(CHANNEL), '{}'));
			expect(await quote()).to.equal(LEDGER);
			c.made.store.transaction((tx) => tx.remove(conversionEraKey(CHANNEL)));
			expect(await quote(OTHER_ASSET)).to.equal(ANOTHER);
			expect(c.asked).to.deep.equal([]);
			// Then it asks, the asset taken from the ledger.
			expect(await quote()).to.equal('answered');
			expect(c.asked).to.have.length(1);
			expect(c.asked[0].outAsset).to.deep.equal({ assetId: ASSET });
			// Several issuances, whatever asset is named; one other than the
			// asset named.
			for (const [units, asset, text] of [
				[
					[
						{ assetId: ASSET, local: 1n, peer: 0n },
						{ assetId: OTHER_ASSET, local: 1n, peer: 0n }
					],
					undefined,
					SEVERAL
				],
				[
					[
						{ assetId: ASSET, local: 1n, peer: 0n },
						{ assetId: OTHER_ASSET, local: 1n, peer: 0n }
					],
					ASSET,
					SEVERAL
				],
				[[{ assetId: OTHER_ASSET, local: 1n, peer: 0n }], ASSET, ANOTHER]
			] as const) {
				const other = track(
					await converting({ toAsset: false, ledger: false })
				);
				ledger(other, [...units]);
				expect(
					await outcome(() =>
						other.made.service.quoteConversion({
							channelId: CHANNEL_ID,
							feeRate: 4,
							...(asset ? { asset } : {})
						})
					)
				).to.equal(text);
				expect(other.asked).to.deep.equal([]);
			}
			// Named by none, the asset is the one the ledger holds. The
			// estimate is the builder's, after the ask: a unit worth less than
			// the fee trades nothing, and the quote is not given.
			const one = track(await converting({ toAsset: false, ledger: false }));
			ledger(one, [{ assetId: OTHER_ASSET, local: 1n, peer: 0n }]);
			expect(
				await outcome(() =>
					one.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						feeRate: 4
					})
				)
			).to.equal(`${R} Asset conversion has nothing to trade`);
			expect(one.asked).to.have.length(1);
			expect(one.asked[0].outAsset).to.deep.equal({ assetId: OTHER_ASSET });
		});

		it('quoteConversion to an asset needs the asset ID, and refuses an HTLC the listing counts', async () => {
			const c = track(await converting());
			expect(
				await outcome(() =>
					c.made.service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				)
			).to.equal(
				'ERR_BEIGNET_LN_INVALID a conversion to an asset names the asset ID it buys'
			);
			c.rows[0].htlcCount = 2;
			// The missing asset is an argument error, before the preconditions.
			expect(
				await outcome(() =>
					c.made.service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				)
			).to.equal(
				'ERR_BEIGNET_LN_INVALID a conversion to an asset names the asset ID it buys'
			);
			expect(
				await outcome(() =>
					c.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						asset: ASSET,
						feeRate: 4
					})
				)
			).to.equal(HTLC);
			expect(c.asked).to.deep.equal([]);
		});

		it('quoteConversion refuses before the ask what no rate makes worth trading: to bitcoin no unit on this side, to an asset a balance short of its keep and the fee', async () => {
			const NOTHING = `${R} Asset conversion has nothing to trade`;
			const empty = track(await converting({ toAsset: false, ledger: false }));
			ledger(empty, [{ assetId: ASSET, local: 0n, peer: 100_000n }]);
			expect(
				await outcome(() =>
					empty.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						feeRate: 4
					})
				)
			).to.equal(NOTHING);
			expect(empty.asked).to.deep.equal([]);
			// To an asset the opener keeps 14,498,000 msat at 1,000,000 sats
			// and 253 sat/kw, the room for ten asset payments and the fee with
			// one HTLC included (TF2), and the fee at 4 sat/vB is 3,000 sats.
			const poor = track(await converting());
			const quote = (): Promise<string> =>
				outcome(() =>
					poor.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						asset: ASSET,
						feeRate: 4
					})
				);
			Object.assign(poor.rows[0], {
				localBalanceMsat: 17_497_999n,
				remoteBalanceMsat: 982_502_001n
			});
			expect(await quote()).to.equal(NOTHING);
			expect(poor.asked).to.deep.equal([]);
			// At the keep and the fee the rate decides, after the ask.
			Object.assign(poor.rows[0], {
				localBalanceMsat: 17_498_000n,
				remoteBalanceMsat: 982_502_000n
			});
			expect(await quote()).to.equal(NOTHING);
			expect(poor.asked).to.have.length(1);
		});

		it("startConversion refuses, in order and before the node's call, an unknown channel, a peer not connected, a quote that is not this side's to start, a conversion in progress, an HTLC, a pending asset change, an undelivered update, a round in progress, a ledger it cannot convert to bitcoin and an engine without the call", async () => {
			const c = track(await converting({ toAsset: false, ledger: false }));
			c.engine = engineStarts(c, false);
			const quoteId = keptQuote(c);
			const start = (id: Buffer = quoteId): Promise<string> =>
				outcome(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId: id })
				);
			expect(
				await outcome(() =>
					c.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: Buffer.alloc(31)
					})
				)
			).to.equal(
				'ERR_BEIGNET_LN_INVALID a conversion names its quote by a 32-byte ID'
			);
			expect(
				await outcome(() =>
					c.made.service.startConversion({
						channelId: Buffer.alloc(33),
						quoteId
					})
				)
			).to.equal(
				'ERR_BEIGNET_LN_INVALID a conversion names its channel by a 32-byte ID'
			);
			const ladder = ladderOf(c);
			await ladder(start, async () => {
				// The quote: of the conversion kind, of this channel and its
				// peer, taken by this side, unused and unexpired.
				expect(await start(Buffer.alloc(32, 0x99)), 'none').to.equal(NO_QUOTE);
				const plain = Buffer.from(
					c.payments.quotes.put(
						conversionAccepted(KEY, {
							toAsset: false,
							plain: true,
							seed: 0x41,
							expiry: c.made.clock.now + 120n
						}),
						'peer'
					).id,
					'hex'
				);
				expect(await start(plain), 'a payment quote').to.equal(NO_QUOTE);
				expect(
					await start(keptQuote(c, { seed: 0x42, origin: 'local' })),
					'given here'
				).to.equal(NO_QUOTE);
				expect(
					await start(keptQuote(c, { seed: 0x43, channelId: 'ef'.repeat(32) })),
					'another channel'
				).to.equal(NO_QUOTE);
				expect(
					await start(keptQuote(c, { seed: 0x44, toAsset: true })),
					'the other direction'
				).to.equal(NO_QUOTE);
				const used = keptQuote(c, { seed: 0x45 });
				c.made.store.transaction((tx) =>
					tx.put(
						conversionQuoteUseKey(PEER_HEX, used.toString('hex')),
						JSON.stringify({ version: 1, attempt: 'ef'.repeat(32) })
					)
				);
				expect(await start(used), 'used').to.equal(NO_QUOTE);
				const expiring = keptQuote(c, {
					seed: 0x46,
					expiry: c.made.clock.now + 30n
				});
				c.made.clock.now += 30n;
				expect(await start(expiring), 'expired').to.equal(NO_QUOTE);
				c.made.clock.now -= 30n;
				// A quote of another peer is not this channel's.
				const theirs = c.payments.quotes.put(
					conversionAccepted(Buffer.alloc(33, 2), {
						toAsset: false,
						seed: 0x47,
						expiry: c.made.clock.now + 120n
					}),
					'peer'
				);
				expect(
					await start(Buffer.from(theirs.id, 'hex')),
					"another peer's"
				).to.equal(NO_QUOTE);
			});
			expect(await start()).to.equal(LEDGER);
			ledger(c, [{ assetId: ASSET, local: 500_000n, peer: 100_000n }]);
			c.made.store.transaction((tx) => tx.put(conversionEraKey(CHANNEL), '{}'));
			expect(await start()).to.equal(LEDGER);
			c.made.store.transaction((tx) => tx.remove(conversionEraKey(CHANNEL)));
			// The quote names one asset and the ledger holds another.
			const other = track(await converting({ toAsset: false, ledger: false }));
			ledger(other, [{ assetId: OTHER_ASSET, local: 5n, peer: 0n }]);
			other.engine = engineStarts(other, false);
			expect(
				await outcome(() =>
					other.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: keptQuote(other)
					})
				)
			).to.equal(ANOTHER);
			const several = track(
				await converting({ toAsset: false, ledger: false })
			);
			ledger(several, [
				{ assetId: ASSET, local: 5n, peer: 0n },
				{ assetId: OTHER_ASSET, local: 5n, peer: 0n }
			]);
			expect(
				await outcome(() =>
					several.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: keptQuote(several)
					})
				)
			).to.equal(SEVERAL);
			expect(c.starts).to.deep.equal([]);
			expect(other.starts).to.deep.equal([]);
			expect(several.starts).to.deep.equal([]);
			// An engine without the call.
			const fake = c.made.node as unknown as Record<string, unknown>;
			const call = fake.startConversion;
			delete fake.startConversion;
			expect(await start()).to.equal(
				`${U} this engine starts no asset conversion`
			);
			fake.startConversion = call;
			// Then the node is asked, under the quote's ID.
			expect(await start()).to.equal('answered');
			expect(c.starts).to.deep.equal([
				{ channelId: CHANNEL_ID, reference: quoteId }
			]);
		});

		it('to bitcoin each call refuses, after the ledger checks and before the node or the ask, proofs past 4 MiB from the histories at the funding outpoint (#2151 T2a)', async () => {
			const c = track(await converting({ toAsset: false }));
			c.engine = engineStarts(c, false);
			const quoteId = keptQuote(c);
			const PROOFS = `${R} Asset conversion proofs would exceed the 4 MiB limit`;
			const quote = (): Promise<string> =>
				outcome(() =>
					c.made.service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				);
			const start = (): Promise<string> =>
				outcome(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId })
				);
			// A record at the listing row's funding outpoint, its history one
			// byte past what N1 allows.
			const at = TXID + ':1';
			const stores = c.made.wallet.stores;
			const record = {
				assetId: ASSET.toString('hex'),
				scriptKey: '02' + '11'.repeat(32),
				name: 'channel',
				type: 0,
				amount: '600000',
				anchorOutPoint: at,
				asset: '',
				watchOnly: true
			};
			await stores.assets.putAsset(record);
			const fits = 4 * 1024 * 1024 - 35 - 41 - 65_536;
			const history = (bytes: number): Promise<void> =>
				stores.proofs.putProofFile(
					record.assetId,
					record.scriptKey,
					Buffer.alloc(bytes),
					at
				);
			await history(fits + 1);
			expect(await start()).to.equal(PROOFS);
			expect(await quote()).to.equal(PROOFS);
			// The ledger's refusals come first.
			c.made.store.transaction((tx) => tx.put(conversionEraKey(CHANNEL), '{}'));
			expect(await start()).to.equal(LEDGER);
			expect(await quote()).to.equal(LEDGER);
			c.made.store.transaction((tx) => tx.remove(conversionEraKey(CHANNEL)));
			// Then this one: before an engine without the call, and before
			// what no rate makes worth trading.
			const fake = c.made.node as unknown as Record<string, unknown>;
			const call = fake.startConversion;
			delete fake.startConversion;
			expect(await start()).to.equal(PROOFS);
			fake.startConversion = call;
			const read = c.host.conversionLedger.bind(c.host);
			c.host.conversionLedger = (): ConversionLedger => ({
				view: ledgerView([{ assetId: ASSET, local: 0n, peer: 100_000n }]),
				seed: 0n
			});
			expect(await quote()).to.equal(PROOFS);
			c.host.conversionLedger = read;
			expect(c.asked).to.deep.equal([]);
			expect(c.starts).to.deep.equal([]);
			// A byte less fits: asked, and started.
			await history(fits);
			expect(await quote()).to.equal('answered');
			expect(await start()).to.equal('answered');
			expect(c.starts).to.have.length(1);
		});

		it('with every refusal due at once, each call gives the first in the contract order, then the next as each clears', async () => {
			const c = track(await converting({ toAsset: false, ledger: false }));
			const quoteId = keptQuote(c);
			const start = (id: Buffer): Promise<string> =>
				outcome(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId: id })
				);
			const quote = (): Promise<string> =>
				outcome(() =>
					c.made.service.quoteConversion({ channelId: CHANNEL_ID, feeRate: 4 })
				);
			const info = c.infos.get(CHANNEL)!;
			const peers = c.made.node.peers.splice(0);
			c.rows[0].conversion = { state: 'funded' };
			c.rows[0].htlcCount = 1;
			info.outbox = 1;
			info.undelivered = 1;
			info.roundInProgress = true;
			const none = Buffer.alloc(32, 0x99);
			expect(await start(none), 'start: no peer').to.equal(OFFLINE);
			expect(await quote(), 'quote: no peer').to.equal(OFFLINE);
			c.made.node.peers.push(...peers);
			expect(await start(none), 'start: no quote').to.equal(NO_QUOTE);
			for (const text of [HELD, HTLC, OUTBOX, UNDELIVERED, ROUND]) {
				expect(await start(quoteId), `start: ${text}`).to.equal(text);
				expect(await quote(), `quote: ${text}`).to.equal(text);
				// Clears the refusal just given, and only that one.
				if (text === HELD) delete c.rows[0].conversion;
				if (text === HTLC) c.rows[0].htlcCount = 0;
				if (text === OUTBOX) info.outbox = 0;
				if (text === UNDELIVERED) info.undelivered = 0;
				if (text === ROUND) delete info.roundInProgress;
			}
			expect(await start(quoteId)).to.equal(LEDGER);
			expect(await quote()).to.equal(LEDGER);
			expect(c.asked).to.deep.equal([]);
			expect(c.starts).to.deep.equal([]);
		});
	});

	describe('S2: a start', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: the quote gives a firm rate and fee and an estimate, and the start the exact trade from the terms its verify recorded`, async () => {
				const c = track(await converting({ toAsset }));
				const quoted = await c.made.service.quoteConversion({
					channelId: CHANNEL_ID,
					feeRate: 4,
					...(toAsset ? { asset: ASSET } : {})
				});
				expect(c.asked).to.have.length(1);
				const asked = c.asked[0];
				// To an asset the taker pays its balance above its keep
				// (10,000 sats, the room for ten asset payments, 3,550, and
				// the commitment fee at 253 sat/kw with one HTLC and the
				// anchors, 948: 14,498,000 msat; TF2) and the fee for units at
				// one a sat; to bitcoin it sells its 500,000 units less the fee.
				const units = toAsset ? 582_502n : 500_000n;
				const bitcoinMsat = toAsset ? 585_502_000n : 497_000_000n;
				expect(quoted).to.deep.equal({
					quoteId: asked.id,
					peer: KEY,
					channelId: CHANNEL_ID,
					direction: toAsset ? 'to-asset' : 'to-bitcoin',
					assetId: ASSET,
					rate: NOMINAL,
					feeratePerKw: 1_000,
					feeSats: FEE_SATS,
					expiresAt: c.made.clock.now + 120n,
					estimate: { units, bitcoinMsat }
				});
				c.engine = engineStarts(c, toAsset);
				const before = c.made.store.transaction((tx) =>
					tx.get(conversionTermsKey(ATTEMPT_HEX))
				);
				expect(before).to.equal(undefined);
				const started = await c.made.service.startConversion({
					channelId: CHANNEL_ID,
					quoteId: quoted.quoteId
				});
				const bytes = c.made.store.transaction((tx) =>
					tx.get(conversionTermsKey(ATTEMPT_HEX))
				)!;
				expect(started).to.deep.equal({
					attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
					termsDigest: conversionTermsDigest(bytes),
					direction: toAsset ? 'to-asset' : 'to-bitcoin',
					quoteId: quoted.quoteId,
					trade: {
						assetId: ASSET,
						units,
						bitcoinMsat,
						feeSats: FEE_SATS,
						rate: NOMINAL
					}
				});
				// The trade is what the terms move: the taker's balance goes
				// down by what it pays, or up by what it is paid.
				const terms = JSON.parse(bytes);
				const after = BigInt(terms.firstCommitment.balanceMsat.opener);
				expect(toAsset ? 600_000_000n - after : after - 600_000_000n).to.equal(
					bitcoinMsat
				);
				expect(terms.agreement.reference).to.equal(
					quoted.quoteId.toString('hex')
				);
				// The record keeps the quote's rate, and to bitcoin the taker's
				// units, as verify read them (#2151 T2a).
				const record = JSON.parse(
					c.made.store.transaction((tx) =>
						tx.get(conversionAttemptKey(ATTEMPT_HEX))
					)!
				);
				expect(record.rate).to.deep.equal({
					coefficient: '100000000',
					scale: 0
				});
				expect(record.takerUnits).to.equal(toAsset ? undefined : '500000');
				if (toAsset) return;
				// To bitcoin the taker's units are the record's: once this
				// side's ledger has moved on, the trade still reads.
				c.rows[0].conversion = {
					state: 'pending',
					attempt: ATTEMPT_HEX,
					direction: 'to-plain'
				};
				expect(
					c.made.service.conversionStatus(CHANNEL_ID)?.host?.trade
				).to.deep.equal(started.trade);
				const moved = ledgerView(
					[{ assetId: ASSET, local: 400_000n, peer: 200_000n }],
					{ head: { stateNumber: 8n, digest: Buffer.alloc(32, 8) } }
				);
				c.host.conversionLedger = (): ConversionLedger => ({
					view: moved,
					seed: 0n
				});
				expect(
					c.made.service.conversionStatus(CHANNEL_ID)?.host?.trade
				).to.deep.equal(started.trade);
				// A record an earlier version wrote has no units: it reads the
				// ledger, and once that has moved on, no trade.
				const { takerUnits: _units, ...earlier } = record;
				c.made.store.transaction((tx) =>
					tx.put(conversionAttemptKey(ATTEMPT_HEX), JSON.stringify(earlier))
				);
				expect(c.made.service.conversionStatus(CHANNEL_ID)?.host).to.deep.equal(
					{ state: 'verified', role: 'taker', quoteId: quoted.quoteId }
				);
				expect(c.made.errors).to.deep.equal([]);
			});

		it("an engine throw is refused with the engine's text, and the decline replaced only by a text this start kept", async () => {
			const c = track(await converting());
			const quoteId = keptQuote(c);
			const start = (): Promise<string> =>
				outcome(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId })
				);
			c.engine = async (): Promise<never> => {
				throw Error('Asset conversion requires a quiescent channel');
			};
			expect(await start()).to.equal(
				`${R} Asset conversion requires a quiescent channel`
			);
			// A text kept during the start replaces the decline only: the
			// engine's own refusal stands.
			c.engine = async (): Promise<never> => {
				const { attempt: _attempt, ...ask } = engineContext(true);
				await c.host
					.conversionTerms(ask, { reference: Buffer.alloc(32, 0x99) })
					.catch(() => undefined);
				throw Error('Asset conversion requires a quiescent channel');
			};
			expect(await start()).to.equal(
				`${R} Asset conversion requires a quiescent channel`
			);
			// An earlier decline kept a text for the channel: an acceptor's
			// verify, of terms whose digest differs.
			const acceptor = { ...engineContext(true), isInitiator: false };
			expect(
				await c.host.verifyConversionTerms(
					acceptor,
					JSON.parse('{}'),
					Buffer.alloc(32)
				)
			).to.equal(false);
			c.engine = async (): Promise<never> => {
				throw Error(DECLINED);
			};
			expect(await start()).to.equal(`${R} ${DECLINED}`);
			// This start's own decline: the terms member refuses the engine's
			// facts, the balance buying nothing above its keep and the fee.
			c.engine = engineStarts(c, true, {
				facts: { balanceMsat: { opener: '13000000', acceptor: '987000000' } }
			});
			expect(await start()).to.equal(
				`${R} Asset conversion has nothing to trade`
			);
			// And its verify's: the rebuild differs from what was sent.
			c.engine = async (_id, request): Promise<never> => {
				const ctx = engineContext(true);
				const { attempt: _attempt, ...ask } = ctx;
				const terms = await c.host.conversionTerms(ask, {
					reference: request.reference
				});
				const changed = { ...terms, lockDepth: 4 };
				if (
					!(await c.host.verifyConversionTerms(
						ctx,
						changed,
						conversionTermsDigest(JSON.stringify(changed))
					))
				)
					throw Error(DECLINED);
				throw Error('not reached');
			};
			expect(await start()).to.equal(
				`${R} Asset conversion terms differ from the quote`
			);
			// Nothing is kept past a start that resolves.
			c.engine = engineStarts(c, true);
			expect(await start()).to.equal('answered');
			expect(c.host.takeKept(CHANNEL)).to.equal(undefined);
		});

		it('gives no trade when an abandon took the terms between the resolve and the read', async () => {
			const c = track(await converting());
			const quoteId = keptQuote(c);
			c.engine = engineStarts(c, true, { abandon: 'Peer disconnected' });
			const started = await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId
			});
			expect(started).to.have.all.keys(
				'attempt',
				'termsDigest',
				'direction',
				'quoteId'
			);
			c.rows[0].conversion = {
				state: 'withdrawn',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset',
				reason: 'Peer disconnected'
			};
			expect(c.made.service.conversionStatus(CHANNEL_ID)?.host).to.deep.equal({
				state: 'abandoned',
				role: 'taker',
				quoteId,
				reason: 'Peer disconnected'
			});
		});
	});

	describe('ST1: the status', () => {
		it("is undefined for a channel with no conversion, and otherwise the engine's row with this host's record and trade beside it", async () => {
			const c = track(await converting());
			const status = (): ReturnType<Started['service']['conversionStatus']> =>
				c.made.service.conversionStatus(CHANNEL_ID);
			expect(c.made.service.conversionStatus(Buffer.alloc(32, 9))).to.equal(
				undefined
			);
			expect(status()).to.equal(undefined);
			// A row with no record here.
			const engine: IConversionStatus = {
				state: 'released',
				attempt: 'ab'.repeat(32),
				direction: 'to-plain',
				giver: 'acceptor',
				isInitiator: true,
				agreementDigest: '0d'.repeat(32),
				candidateTxid: 'c7'.repeat(32),
				reason: "the peer's own words",
				held: true
			};
			c.rows[0].conversion = engine;
			expect(status()).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'released',
				attempt: Buffer.alloc(32, 0xab),
				direction: 'to-bitcoin',
				reason: "the peer's own words",
				held: true,
				candidateTxid: 'c7'.repeat(32),
				engine
			});
			c.rows[0].conversion = { state: 'unreadable' };
			expect(status()).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'unreadable',
				engine: { state: 'unreadable' }
			});
			// A verified record, with its trade while its terms and quote last.
			const quoteId = keptQuote(c);
			c.engine = engineStarts(c, true);
			const started = await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId
			});
			c.rows[0].conversion = {
				state: 'pending',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset',
				giver: 'acceptor',
				isInitiator: true
			};
			expect(status()).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'pending',
				attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
				direction: 'to-asset',
				engine: c.rows[0].conversion,
				host: {
					state: 'verified',
					role: 'taker',
					quoteId,
					trade: started.trade
				}
			});
			expect(started.trade?.units).to.equal(582_502n);
			// The record keeps the quote's rate: once the book has let the
			// quote go, the trade still shows while the terms last (#2151 T2a).
			c.made.clock.now += 200n;
			expect(c.payments.quotes.prune()).to.equal(1);
			expect(status()?.host).to.deep.equal({
				state: 'verified',
				role: 'taker',
				quoteId,
				trade: started.trade
			});
			// A record an earlier version wrote, without the rate, reads the
			// quote's: gone with the quote.
			const kept = c.made.store.transaction((tx) =>
				tx.get(conversionAttemptKey(ATTEMPT_HEX))
			)!;
			const { rate: _rate, ...earlier } = JSON.parse(kept);
			c.made.store.transaction((tx) =>
				tx.put(conversionAttemptKey(ATTEMPT_HEX), JSON.stringify(earlier))
			);
			expect(status()?.host).to.deep.equal({
				state: 'verified',
				role: 'taker',
				quoteId
			});
			c.made.store.transaction((tx) =>
				tx.put(conversionAttemptKey(ATTEMPT_HEX), kept)
			);
			expect(c.made.errors).to.deep.equal([]);
			// An abandoned one, with its reason: the peer's text, data only.
			await c.host.abandonConversion(engineContext(true), 'the peer ended it');
			c.rows[0].conversion = {
				state: 'cancelled',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset',
				reason: 'the peer ended it'
			};
			expect(status()).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'cancelled',
				attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
				direction: 'to-asset',
				reason: 'the peer ended it',
				engine: c.rows[0].conversion,
				host: {
					state: 'abandoned',
					role: 'taker',
					quoteId,
					reason: 'the peer ended it'
				}
			});
		});

		it('gives no host view for a record without a quote, and says a record it cannot read', async () => {
			const c = track(await converting());
			// The tombstone of an attempt this host never verified.
			const unknown = Buffer.alloc(32, 0xb2);
			await c.host.abandonConversion(
				{ ...engineContext(true), attempt: unknown },
				'never verified'
			);
			c.rows[0].conversion = {
				state: 'withdrawn',
				attempt: unknown.toString('hex')
			};
			expect(c.made.service.conversionStatus(CHANNEL_ID)).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'withdrawn',
				attempt: unknown,
				engine: c.rows[0].conversion
			});
			c.made.store.transaction((tx) =>
				tx.put(conversionAttemptKey(ATTEMPT_HEX), '{"version":1}')
			);
			c.rows[0].conversion = { state: 'pending', attempt: ATTEMPT_HEX };
			expect(c.made.service.conversionStatus(CHANNEL_ID)).to.deep.equal({
				channelId: CHANNEL_ID,
				state: 'pending',
				attempt: Buffer.from(ATTEMPT_HEX, 'hex'),
				engine: c.rows[0].conversion
			});
			expect(c.made.errors.map((e) => (e as Error).message)).to.deep.equal([
				'Unreadable asset conversion record'
			]);
		});
	});

	describe("the taker's quote once it is over (#251)", () => {
		const spentOf = (c: Converting, quoteId: Buffer): boolean | undefined =>
			c.payments.quotes.get(KEY, quoteId)?.spent;

		it("T9.5: a start's verify spends the quote it records, and a start the engine refused before its verify leaves the quote unspent and startable", async () => {
			const c = track(await converting());
			const quoteId = keptQuote(c);
			const start = (): Promise<string> =>
				outcome(() =>
					c.made.service.startConversion({ channelId: CHANNEL_ID, quoteId })
				);
			// The engine refuses before it asks this side's terms members.
			c.engine = async (): Promise<never> => {
				throw Error('Asset conversion requires a quiescent channel');
			};
			expect(await start()).to.equal(
				`${R} Asset conversion requires a quiescent channel`
			);
			expect(spentOf(c, quoteId)).to.equal(undefined);
			// The terms member's own decline spends nothing either.
			c.engine = engineStarts(c, true, {
				facts: { balanceMsat: { opener: '13000000', acceptor: '987000000' } }
			});
			expect(await start()).to.equal(
				`${R} Asset conversion has nothing to trade`
			);
			expect(spentOf(c, quoteId)).to.equal(undefined);
			c.engine = engineStarts(c, true);
			const started = await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId
			});
			expect(started.trade?.units).to.equal(582_502n);
			expect(spentOf(c, quoteId)).to.equal(true);
			// A second start is refused as before: the quote was used.
			expect(await start()).to.equal(NO_QUOTE);
			expect(c.made.errors).to.deep.equal([]);
		});

		it('T9.5: a quote the rate makes worth nothing is refused after the ask with that quote spent, which no start can use; one refused before the ask was never asked for', async () => {
			const c = track(await converting());
			const NOTHING = `${R} Asset conversion has nothing to trade`;
			const quote = (): Promise<string> =>
				outcome(() =>
					c.made.service.quoteConversion({
						channelId: CHANNEL_ID,
						asset: ASSET,
						feeRate: 4
					})
				);
			// Short of the keep and the fee: refused before the ask.
			Object.assign(c.rows[0], {
				localBalanceMsat: 17_497_999n,
				remoteBalanceMsat: 982_502_001n
			});
			expect(await quote()).to.equal(NOTHING);
			expect(c.asked).to.deep.equal([]);
			expect(c.payments.quotes.list()).to.deep.equal([]);
			// At the keep and the fee the rate decides, after the ask.
			Object.assign(c.rows[0], {
				localBalanceMsat: 17_498_000n,
				remoteBalanceMsat: 982_502_000n
			});
			expect(await quote()).to.equal(NOTHING);
			expect(c.asked).to.have.length(1);
			expect(spentOf(c, c.asked[0].id)).to.equal(true);
			// Spent, it starts nothing: refused before the node is asked.
			expect(
				await outcome(() =>
					c.made.service.startConversion({
						channelId: CHANNEL_ID,
						quoteId: c.asked[0].id
					})
				)
			).to.equal(NO_QUOTE);
			expect(c.starts).to.deep.equal([]);
			expect(c.made.errors).to.deep.equal([]);
			// A store fault on the spend is said, and the refusal is the same.
			const set = c.made.backend.set;
			c.made.backend.set = (key, value): void => {
				if (key.startsWith('tap/ln/tap/quotes/') && value.includes('"spent"'))
					throw Error('disk');
				set(key, value);
			};
			try {
				expect(await quote()).to.equal(NOTHING);
			} finally {
				c.made.backend.set = set;
			}
			expect(c.asked).to.have.length(2);
			expect(spentOf(c, c.asked[1].id)).to.equal(undefined);
			expect(c.made.errors.map((e) => (e as Error).message)).to.deep.equal([
				"ERR_LIGHTNING_STORAGE: the node's storage refused a write"
			]);
		});

		it("T9.4: after a start the status's trade reads as before with the quote spent, and so does an earlier version's record while the book holds the quote", async () => {
			const c = track(await converting());
			const quoteId = keptQuote(c);
			c.engine = engineStarts(c, true);
			const started = await c.made.service.startConversion({
				channelId: CHANNEL_ID,
				quoteId
			});
			expect(spentOf(c, quoteId)).to.equal(true);
			c.rows[0].conversion = {
				state: 'pending',
				attempt: ATTEMPT_HEX,
				direction: 'to-asset'
			};
			const host = (): unknown =>
				c.made.service.conversionStatus(CHANNEL_ID)?.host;
			const shown = {
				state: 'verified',
				role: 'taker',
				quoteId,
				trade: started.trade
			};
			expect(host()).to.deep.equal(shown);
			// A record an earlier version wrote, without the rate, reads the
			// spent quote's while the book holds it, and nothing once it went.
			const kept = c.made.store.transaction((tx) =>
				tx.get(conversionAttemptKey(ATTEMPT_HEX))
			)!;
			const { rate: _rate, ...earlier } = JSON.parse(kept);
			c.made.store.transaction((tx) =>
				tx.put(conversionAttemptKey(ATTEMPT_HEX), JSON.stringify(earlier))
			);
			expect(host()).to.deep.equal(shown);
			c.made.clock.now += 200n;
			expect(c.payments.quotes.prune()).to.equal(1);
			const { trade: _trade, ...gone } = shown;
			expect(host()).to.deep.equal(gone);
			c.made.store.transaction((tx) =>
				tx.put(conversionAttemptKey(ATTEMPT_HEX), kept)
			);
			expect(host()).to.deep.equal(shown);
			expect(c.made.errors).to.deep.equal([]);
		});
	});
});

/** Ledgers the builder cannot read at a parent: one that does not read, one of two fundings. */
const oddLedgers = (): NonNullable<ConversionLedger['view']>[] => {
	const units = [{ assetId: ASSET, local: 500_000n, peer: 100_000n }];
	const view = ledgerView(units);
	return [
		ledgerView(units, { unreadable: true }),
		ledgerView(units, { fundings: [...view.fundings, ...view.fundings] })
	];
};

/**
 * The refusals both calls make, in their order, each before the peer is
 * asked and before the node's start: an unknown channel, a peer not
 * connected, then, with `quote`, the quote's own; a conversion in
 * progress, an HTLC by the listing's count and the profile's own list,
 * a pending asset change, an undelivered update and a round in progress.
 * Leaves the channel past them all.
 */
const ladderOf =
	(c: Converting) =>
	async (
		call: () => Promise<string>,
		quote?: () => Promise<void>
	): Promise<void> => {
		const listed = c.rows.splice(0);
		expect(await call(), 'unlisted').to.equal(UNKNOWN);
		c.rows.push(...listed);
		const peers = c.made.node.peers.splice(0);
		expect(await call(), 'no peer').to.equal(OFFLINE);
		c.made.node.peers.push({ pubkey: PEER_HEX });
		expect(await call(), 'no init').to.equal(OFFLINE);
		c.made.node.peers.splice(0);
		c.made.node.peers.push(...peers);
		if (quote) await quote();
		const live: IConversionStatus[] = [
			{ state: 'pending' },
			{ state: 'released' },
			{ state: 'funded' },
			{ state: 'stuck', held: true }
		];
		for (const conversion of live) {
			c.rows[0].conversion = conversion;
			expect(await call(), JSON.stringify(conversion)).to.equal(HELD);
		}
		// An orphan or an ended one holds nothing.
		c.rows[0].conversion = { state: 'pending', orphan: true };
		c.rows[0].htlcCount = 1;
		expect(await call(), 'orphan').to.equal(HTLC);
		c.rows[0].conversion = { state: 'cancelled' };
		expect(await call(), 'cancelled').to.equal(HTLC);
		c.rows[0].htlcCount = 0;
		const info = c.infos.get(CHANNEL)!;
		info.htlcs = [
			{
				htlcId: 0n,
				direction: 'offered',
				paymentHash: Buffer.alloc(32),
				wireAmountMsat: 1_000n,
				cltvExpiry: 500,
				customRecords: new Map()
			}
		];
		expect(await call(), 'a profile HTLC').to.equal(HTLC);
		info.htlcs = [];
		info.outbox = 1;
		expect(await call(), 'outbox').to.equal(OUTBOX);
		info.outbox = 0;
		info.undelivered = 2;
		expect(await call(), 'undelivered').to.equal(UNDELIVERED);
		info.undelivered = 0;
		info.roundInProgress = true;
		expect(await call(), 'round').to.equal(ROUND);
		delete info.roundInProgress;
		expect(c.asked).to.deep.equal([]);
		expect(c.starts).to.deep.equal([]);
	};
