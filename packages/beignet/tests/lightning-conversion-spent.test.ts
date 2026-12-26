import * as native from 'beignet/lightning';
import { expect } from 'chai';
import { lightning, rfq, TapError } from 'ts-tap';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionQuoteUseKey,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import type {
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	IAssetNode
} from '../src/lightning-engine';
import {
	AssetPayments,
	primaryNodePrice,
	type PrimaryAssetPrice
} from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	conversionRequest,
	conversionSide,
	GIVER_HEX,
	NOMINAL,
	OTHER_ASSET,
	ownedRecords,
	TAKER,
	TAKER_HEX,
	termsContext,
	type ConversionSide
} from './lightning-conversion-fixture';

/*
 * #251: a conversion quote a start used no longer counts toward its peer's
 * live quotes. A giver's verify spends the quote in the book in the
 * transaction of its use row, and every read of the quote after its use
 * is as before: the book keeps a spent conversion quote as long as one
 * not spent. The giver here is the price a started primary runs, over the
 * book its payments keep, with the conversion host linked to that book.
 */

/** The code of an error (`Error` for one with none) and its text. */
const spoken = (error: unknown): string =>
	`${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(
		/^ERR_[A-Z_]+: /,
		''
	)}`;
const PEER_FULL =
	'ERR_LIGHTNING_TOO_MANY_REQUESTS the peer holds as many quotes of this node as one peer may';
const BOOK_FULL = 'ERR_LIGHTNING_TOO_MANY_REQUESTS quote store is full';
const USED = 'Asset conversion quote was used';
/** The nine channels the giver shares with the taker. */
const CHANNELS = [
	CHANNEL,
	...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => 'c' + n + 'e'.repeat(62))
];

const entry = (over: Partial<PrimaryAssetPrice> = {}): PrimaryAssetPrice => ({
	asset: { assetId: ASSET },
	rate: (): rfq.FixedPoint => NOMINAL,
	spreadPpm: 10_000,
	maxUnitsOut: 100_000_000n,
	maxUnitsIn: 100_000_000n,
	lifetimeSeconds: 600,
	...over
});

/** A payment request of the taker: to be paid 100 units of the asset. */
const paymentRequest = (seed: number, now: bigint): rfq.QuoteRequest => ({
	version: 1,
	id: Buffer.alloc(32, seed),
	transferType: rfq.TransferType.ReceivePayment,
	expiry: now + 120n,
	inAsset: { assetId: ASSET },
	outAsset: { assetId: Buffer.alloc(32) },
	maxInAsset: 100n
});

interface Giver {
	side: ConversionSide;
	/** The book of the giver's payments, as a started host builds it. */
	book: lightning.QuoteBook;
	/** Prices `request` and keeps the quote, as the rfq server does: 'kept' or the refusal. */
	serve: (request: rfq.QuoteRequest) => Promise<string>;
	/** A conversion request of the taker for `channel`, seeded `seed`, living 120 s. */
	request: (seed: number, channel?: string) => rfq.QuoteRequest;
	/** The giver's terms context of attempt `attempt` on `channel`. */
	ctx: (attempt: number, channel?: string) => IAssetConversionTermsContext;
	/** The terms the taker builds and sends under the quote `id`. */
	terms: (
		id: Buffer,
		ctx: IAssetConversionTermsContext
	) => IAssetConversionTerms;
	/** The giver's verify of the taker's terms under `id` for `attempt`. */
	verify: (id: Buffer, attempt: number, channel?: string) => Promise<boolean>;
	/** The quote's row in the book's store, as stored. */
	row: (id: Buffer) => string | undefined;
	/** The texts the host said, cleared. */
	said: () => string[];
}

const giver = async (
	assets: PrimaryAssetPrice[] = [entry()]
): Promise<Giver> => {
	const side = await conversionSide({ linked: false });
	side.records = ownedRecords(1_000_000n);
	side.rows = CHANNELS.map((channel) => ({
		channelId: Buffer.from(channel, 'hex'),
		peerPubkey: TAKER_HEX,
		state: native.channel.ChannelState.NORMAL,
		fundingSatoshis: 1_000_000n
	}));
	const payments = new AssetPayments({
		store: side.store,
		chainParamsHrp: 'taprt',
		now: (): bigint => side.clock.now
	});
	const book = payments.quotes;
	const node = {
		listChannels: (): unknown[] => side.rows,
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	side.host.link({ quotes: book, node: () => node, now: () => side.clock.now });
	// The peer's channels hold 200 units each way for payments.
	const channels = [
		{
			peerPubkey: TAKER_HEX,
			state: native.channel.ChannelState.NORMAL,
			localAssetBalance: 200n,
			remoteAssetBalance: 200n,
			dustLimitSatoshis: 354n
		}
	];
	const price = primaryNodePrice(
		{
			quotes: book,
			listChannels: () => [],
			matches: () => true,
			paymentChannels: () => channels as never
		},
		{ assets, now: () => side.clock.now },
		side.host
	);
	const ctx = (
		attempt: number,
		channel = CHANNEL
	): IAssetConversionTermsContext =>
		termsContext({
			channelId: channel,
			peer: TAKER_HEX,
			attempt: Buffer.alloc(32, attempt),
			isOpener: false,
			isInitiator: false
		});
	const terms = (
		id: Buffer,
		at: IAssetConversionTermsContext
	): IAssetConversionTerms =>
		conversionTermsOf(at, at.facts, book.get(TAKER, id)!);
	return {
		side,
		book,
		serve: async (request): Promise<string> => {
			try {
				const priced = await price(TAKER, request);
				const buy = request.transferType === rfq.TransferType.ReceivePayment;
				book.put(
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
				return 'kept';
			} catch (error) {
				return spoken(error);
			}
		},
		request: (seed, channel = CHANNEL): rfq.QuoteRequest =>
			conversionRequest({
				seed,
				channelId: channel,
				expiry: side.clock.now + 120n
			}),
		ctx,
		terms,
		verify: (id, attempt, channel = CHANNEL): Promise<boolean> => {
			const at = ctx(attempt, channel);
			const given = terms(id, at);
			return side.host.verifyConversionTerms(
				at,
				given,
				conversionTermsDigest(JSON.stringify(given))
			);
		},
		row: (id): string | undefined =>
			side.store.transaction((tx) =>
				tx.get(`tap/quotes/${TAKER_HEX}/${id.toString('hex')}`)
			),
		said: (): string[] =>
			side.errors.splice(0).map((error) => spoken(error).replace(/^\S+ /, ''))
	};
};
const id = (seed: number): Buffer => Buffer.alloc(32, seed);
const spentOf = (g: Giver, seed: number): boolean | undefined =>
	g.book.get(TAKER, id(seed))?.spent;

/**
 * Fills the giver's book to its room (4,096 quotes of each origin) with
 * live quotes it issued to another peer, of another asset: the first
 * `spent` of them spent.
 */
const fill = (g: Giver, spent = 0): void => {
	const held = g.book.list().filter((q) => q.origin === 'local').length;
	g.side.store.transaction((tx) => {
		for (let n = 0; n < 4_096 - held; n++) {
			const quoteId = Buffer.alloc(32);
			quoteId.writeUInt32BE(n + 1, 28);
			quoteId[0] = 0xf0;
			const request: rfq.QuoteRequest = {
				version: 1,
				id: quoteId,
				transferType: rfq.TransferType.ReceivePayment,
				expiry: g.side.clock.now + 600n,
				inAsset: { assetId: OTHER_ASSET },
				outAsset: { assetId: Buffer.alloc(32) },
				maxInAsset: 100n
			};
			const record: lightning.StoredQuote = {
				version: 1,
				peer: GIVER_HEX,
				id: quoteId.toString('hex'),
				origin: 'local',
				request: rfq.encodeRequest(request).toString('hex'),
				accept: rfq
					.encodeAccept({
						version: 1,
						id: quoteId,
						expiry: g.side.clock.now + 600n,
						signature: Buffer.alloc(64),
						inAssetRate: NOMINAL,
						outAssetRate: rfq.BTC_RATE
					})
					.toString('hex'),
				createdAt: String(g.side.clock.now),
				reservations: [],
				...(n < spent ? { spent: true as const } : {})
			};
			tx.put(
				`tap/quotes/${GIVER_HEX}/${quoteId.toString('hex')}`,
				JSON.stringify(record)
			);
		}
	});
};

describe('a conversion quote a start used (#251)', () => {
	it("T9.1: a giver whose eight conversion quotes to one peer were each started takes a ninth within the first one's lifetime, and a ninth payment quote too", async () => {
		const g = await giver();
		for (let n = 1; n <= 8; n++) {
			expect(await g.serve(g.request(n)), `quote ${n}`).to.equal('kept');
			expect(await g.verify(id(n), n), `start ${n}`).to.equal(true);
			g.side.clock.now += 10n;
		}
		// 70 seconds after the first, which lives 120.
		expect(
			rfq.decodeAccept(Buffer.from(g.book.get(TAKER, id(1))!.accept, 'hex'))
				.expiry > g.side.clock.now
		).to.equal(true);
		expect(await g.serve(g.request(9))).to.equal('kept');
		// Each of the eight is used and spent, and kept in the book.
		for (let n = 1; n <= 8; n++) {
			expect(
				g.side.host.quoteUsed(TAKER_HEX, id(n).toString('hex')),
				`used ${n}`
			).to.equal(true);
			expect(spentOf(g, n), `spent ${n}`).to.equal(true);
		}
		expect(await g.verify(id(9), 9)).to.equal(true);
		expect(g.said()).to.deep.equal([]);
		// A payment quote of that peer after eight started conversions.
		const p = await giver();
		for (let n = 1; n <= 8; n++) {
			expect(await p.serve(p.request(n))).to.equal('kept');
			expect(await p.verify(id(n), n)).to.equal(true);
		}
		expect(await p.serve(paymentRequest(0x61, p.side.clock.now))).to.equal(
			'kept'
		);
		expect(p.book.get(TAKER, id(0x61))?.spent).to.equal(undefined);
	});

	it('T9.2: eight unused, unexpired conversion quotes of one peer still hold its bound, and a used one frees one place only', async () => {
		const g = await giver();
		// One live unused quote a channel: eight channels, eight quotes.
		for (let n = 1; n <= 8; n++)
			expect(
				await g.serve(g.request(n, CHANNELS[n - 1])),
				`quote ${n}`
			).to.equal('kept');
		expect(await g.serve(g.request(9, CHANNELS[8]))).to.equal(PEER_FULL);
		expect(await g.serve(paymentRequest(0x61, g.side.clock.now))).to.equal(
			PEER_FULL
		);
		// The first is started: one place, and one only. (Asked anew: a
		// refused ask keeps its price, its alias and its channel's slot
		// until it expires.)
		expect(await g.verify(id(1), 1, CHANNELS[0])).to.equal(true);
		expect(await g.serve(g.request(10, CHANNELS[0]))).to.equal('kept');
		expect(await g.serve(paymentRequest(0x62, g.side.clock.now))).to.equal(
			PEER_FULL
		);
		// Expired, the unused ones make room as before.
		g.side.clock.now += 120n;
		expect(await g.serve(paymentRequest(0x63, g.side.clock.now))).to.equal(
			'kept'
		);
	});

	it('T9.3: a verify that declines at any check spends nothing, and the quote stays usable by its rules', async () => {
		/** A decline, then whether a fresh attempt may still start the quote. */
		const cases: {
			name: string;
			text: string;
			run: (g: Giver) => Promise<boolean>;
			/** The quote is usable by its rules after the decline. */
			usable: boolean;
		}[] = [
			{
				name: 'no wallet',
				text: 'asset channels have not started on this wallet',
				run: async (g): Promise<boolean> => {
					g.side.host.detach();
					const answer = await g.verify(id(1), 0x10);
					await g.side.host.attach(g.side.wallet);
					return answer;
				},
				usable: true
			},
			{
				name: 'a context that does not read',
				text: 'Invalid asset conversion context',
				run: (g): Promise<boolean> => {
					const at = { ...g.ctx(0x10), facts: undefined as never };
					return g.side.host.verifyConversionTerms(
						at,
						g.terms(id(1), g.ctx(0x10)),
						Buffer.alloc(32)
					);
				},
				usable: true
			},
			{
				name: 'a digest of other terms',
				text: 'Asset conversion terms digest differs from the terms',
				run: (g): Promise<boolean> =>
					g.side.host.verifyConversionTerms(
						g.ctx(0x10),
						g.terms(id(1), g.ctx(0x10)),
						Buffer.alloc(32)
					),
				usable: true
			},
			{
				name: 'an attempt already recorded',
				text: 'Asset conversion attempt is already recorded',
				run: async (g): Promise<boolean> => {
					// Another quote's start, recorded as attempt 0x10.
					expect(await g.serve(g.request(2, CHANNELS[1]))).to.equal('kept');
					expect(await g.verify(id(2), 0x10, CHANNELS[1])).to.equal(true);
					return g.verify(id(1), 0x10);
				},
				usable: true
			},
			{
				name: 'another channel',
				text: 'Asset conversion quote names another channel or direction',
				run: (g): Promise<boolean> => {
					const at = g.ctx(0x10, CHANNELS[1]);
					const given = g.terms(id(1), g.ctx(0x10));
					return g.side.host.verifyConversionTerms(
						at,
						given,
						conversionTermsDigest(JSON.stringify(given))
					);
				},
				usable: true
			},
			{
				name: 'terms that differ',
				text: 'Asset conversion terms differ from the quote',
				run: (g): Promise<boolean> => {
					const given = { ...g.terms(id(1), g.ctx(0x10)), lockDepth: 4 };
					return g.side.host.verifyConversionTerms(
						g.ctx(0x10),
						given,
						conversionTermsDigest(JSON.stringify(given))
					);
				},
				usable: true
			},
			{
				name: 'too few units',
				text: 'Asset conversion giver holds too few units to sell',
				run: async (g): Promise<boolean> => {
					g.side.records = ownedRecords(1_000n);
					const answer = await g.verify(id(1), 0x10);
					g.side.records = ownedRecords(1_000_000n);
					return answer;
				},
				usable: true
			},
			{
				name: 'an abandon while the giver read its assets',
				text: 'Asset conversion attempt was abandoned',
				run: async (g): Promise<boolean> => {
					let open!: () => void;
					g.side.gate = new Promise((resolve) => (open = resolve));
					const verifying = g.verify(id(1), 0x10);
					await new Promise((resolve) => setImmediate(resolve));
					await g.side.host.abandonConversion(g.ctx(0x10), 'gone');
					open();
					g.side.gate = undefined;
					return verifying;
				},
				usable: true
			},
			{
				name: 'a quote another attempt used',
				text: USED,
				run: (g): Promise<boolean> => {
					g.side.store.transaction((tx) =>
						tx.put(
							conversionQuoteUseKey(TAKER_HEX, id(1).toString('hex')),
							JSON.stringify({ version: 1, attempt: 'ef'.repeat(32) })
						)
					);
					return g.verify(id(1), 0x10);
				},
				usable: false
			},
			{
				name: 'an expired quote',
				text: 'Asset conversion agreement has expired',
				run: (g): Promise<boolean> => {
					const given = g.terms(id(1), g.ctx(0x10));
					g.side.clock.now += 120n;
					return g.side.host.verifyConversionTerms(
						g.ctx(0x10),
						given,
						conversionTermsDigest(JSON.stringify(given))
					);
				},
				usable: false
			}
		];
		for (const c of cases) {
			const g = await giver();
			expect(await g.serve(g.request(1)), c.name).to.equal('kept');
			const before = g.row(id(1));
			expect(await c.run(g), c.name).to.equal(false);
			expect(g.said(), c.name).to.deep.equal([c.text]);
			expect(g.row(id(1)), c.name).to.equal(before);
			expect(spentOf(g, 1), c.name).to.equal(undefined);
			// A later attempt starts it while it is usable.
			if (c.usable) expect(await g.verify(id(1), 0x11), c.name).to.equal(true);
		}
	});

	it('T9.4: after a use every read of the quote is as before, with the book full too: the giver keeps the spent conversion quote and drops a spent payment quote', async () => {
		const g = await giver();
		for (let n = 1; n <= 8; n++) {
			expect(await g.serve(g.request(n))).to.equal('kept');
			expect(await g.verify(id(n), n)).to.equal(true);
		}
		const reads = async (when: string): Promise<void> => {
			// The use row, and the refusal of a second attempt under the quote.
			expect(
				g.side.host.quoteUsed(TAKER_HEX, id(1).toString('hex')),
				when
			).to.equal(true);
			expect(await g.verify(id(1), 0x20), when).to.equal(false);
			expect(g.said(), when).to.deep.equal([USED]);
			// The engine's repeat of a recorded attempt.
			const at = g.ctx(1);
			const given = JSON.parse(
				g.side.store.transaction((tx) =>
					tx.get(conversionTermsKey(at.attempt.toString('hex')))
				)!
			);
			expect(
				await g.side.host.verifyConversionTerms(
					at,
					given,
					conversionTermsDigest(JSON.stringify(given))
				),
				when
			).to.equal(false);
			expect(g.said(), when).to.deep.equal([
				'Asset conversion attempt is already recorded'
			]);
			// The book still holds every one of them, spent.
			for (let n = 1; n <= 8; n++)
				expect(spentOf(g, n), `${when} ${n}`).to.equal(true);
		};
		await reads('used');
		// The book full of live quotes: the spent conversion quotes stay, and
		// the ninth has no room.
		fill(g);
		expect(await g.serve(g.request(9))).to.equal(BOOK_FULL);
		await reads('full');
		// One spent payment quote among them makes the room, as before (on
		// another channel: the refused ask holds this one's priced slot).
		const filled = g.book.list().filter((q) => q.peer === GIVER_HEX);
		g.book.spend(
			Buffer.from(GIVER_HEX, 'hex'),
			Buffer.from(filled[0].id, 'hex')
		);
		expect(await g.serve(g.request(10, CHANNELS[1]))).to.equal('kept');
		expect(
			g.book.get(
				Buffer.from(GIVER_HEX, 'hex'),
				Buffer.from(filled[0].id, 'hex')
			)
		).to.equal(undefined);
		await reads('room made');
		// R3: the use rows stay while the book holds their quotes, through
		// the prune of the next bind's attach.
		const uses = (): string[] =>
			g.side.store.transaction((tx) => tx.keys('dual-conversion/v1/quote/'));
		g.side.host.bound();
		await g.side.host.attach(g.side.wallet);
		expect(uses()).to.have.length(8);
		// Their time over, the book lets them go, and the next prune their
		// use rows.
		g.side.clock.now += 700n;
		g.book.prune();
		expect(g.book.get(TAKER, id(1))).to.equal(undefined);
		g.side.host.bound();
		await g.side.host.attach(g.side.wallet);
		expect(uses()).to.deep.equal([]);
	});

	it('T9.4: a used conversion quote counts against maxUnitsOut until it expires, as before', async () => {
		// 990,000 units of the conversion and 100 of the payment.
		for (const [bound, answer] of [
			[
				990_099n,
				'ERR_BEIGNET_LN_PRICE_BOUND live quotes would commit this node to pay out more of the asset than maxUnitsOut'
			],
			[990_100n, 'kept']
		] as const) {
			const g = await giver([entry({ maxUnitsOut: bound })]);
			expect(await g.serve(g.request(1))).to.equal('kept');
			expect(await g.verify(id(1), 1)).to.equal(true);
			expect(
				await g.serve(paymentRequest(0x61, g.side.clock.now)),
				`bound ${bound}`
			).to.equal(answer);
			// Expired, it commits the node to nothing.
			g.side.clock.now += 120n;
			expect(
				await g.serve(paymentRequest(0x62, g.side.clock.now)),
				`bound ${bound}, expired`
			).to.equal('kept');
		}
	});

	it('T9.5: an abandon spends nothing: before the verify the quote stays usable, after it the quote stays spent as the verify left it', async () => {
		const g = await giver();
		expect(await g.serve(g.request(1))).to.equal('kept');
		const before = g.row(id(1));
		// The engine ends an attempt it never asked the giver to verify.
		await g.side.host.abandonConversion(g.ctx(0x10), 'never verified');
		expect(g.row(id(1))).to.equal(before);
		expect(await g.verify(id(1), 0x11)).to.equal(true);
		const spent = g.row(id(1));
		await g.side.host.abandonConversion(g.ctx(0x11), 'the peer ended it');
		expect(g.row(id(1))).to.equal(spent);
		// The first attach of a new bind ends the verified attempt it finds.
		expect(await g.serve(g.request(2))).to.equal('kept');
		expect(await g.verify(id(2), 0x12)).to.equal(true);
		const second = g.row(id(2));
		g.side.host.bound();
		await g.side.host.attach(g.side.wallet);
		expect(
			JSON.parse(
				g.side.store.transaction((tx) =>
					tx.get(conversionAttemptKey(id(0x12).toString('hex')))
				)!
			).state
		).to.equal('abandoned');
		expect(g.row(id(2))).to.equal(second);
	});

	it("T9.6: a store fault in the record's transaction writes neither the use row nor the spend", async () => {
		for (const fault of ['tap/quotes/', 'dual-conversion/v1/quote/']) {
			const g = await giver();
			expect(await g.serve(g.request(1))).to.equal('kept');
			const before = g.row(id(1));
			const set = g.side.backend.set;
			g.side.backend.set = (key, value): void => {
				if (key.startsWith('tap/ln/' + fault)) throw Error('disk');
				set(key, value);
			};
			let failure: string | undefined;
			try {
				await g.verify(id(1), 0x10);
			} catch (error) {
				failure = spoken(error);
			} finally {
				g.side.backend.set = set;
			}
			expect(failure, fault).to.equal(
				"ERR_LIGHTNING_STORAGE the node's storage refused a write"
			);
			expect(g.row(id(1)), fault).to.equal(before);
			expect(
				g.side.host.quoteUsed(TAKER_HEX, id(1).toString('hex')),
				fault
			).to.equal(false);
			expect(g.side.conversionRows(), fault).to.deep.equal(
				g.side.store.transaction((tx) =>
					Object.fromEntries(
						tx
							.keys('dual-conversion/v1/quota/')
							.map((key) => [key, tx.get(key)!])
					)
				)
			);
			expect(g.said(), fault).to.deep.equal([]);
			// The quote is still the one to start.
			expect(await g.verify(id(1), 0x10), fault).to.equal(true);
			expect(spentOf(g, 1), fault).to.equal(true);
		}
	});

	it('T9.6: a host takes a quote book only over its own store, so the record and the spend share one transaction', async () => {
		const side = await conversionSide({ linked: false });
		const node = {
			listChannels: (): unknown[] => [],
			getAuxiliaryChannelInfo: (): undefined => undefined
		} as unknown as IAssetNode;
		expect(() =>
			side.host.link({
				quotes: new lightning.QuoteBook(new lightning.MemoryLightningStore()),
				node: () => node
			})
		).to.throw("A conversion host's quote book must use the host's store");
		side.host.link({
			quotes: new lightning.QuoteBook(side.store),
			node: () => node
		});
	});

	it("T9.4: a used conversion quote whose accepted time is over makes room in a full book, whatever expiry the peer's request named", async () => {
		const g = await giver();
		// A peer that names a far request expiry: the giver caps its accept
		// at the entry's lifetime (600 s), the book's prune waits for the
		// request's.
		const far = (seed: number): rfq.QuoteRequest =>
			conversionRequest({
				seed,
				channelId: CHANNEL,
				expiry: g.side.clock.now + 1_000_000n
			});
		// One channel's day of quotes, each started: 24 of one peer, past its 8.
		for (let n = 1; n <= 24; n++) {
			expect(await g.serve(far(n)), `quote ${n}`).to.equal('kept');
			expect(await g.verify(id(n), n), `start ${n}`).to.equal(true);
		}
		// Their accepted time over, the book's prune keeps them.
		g.side.clock.now += 700n;
		expect(g.book.prune()).to.equal(0);
		expect(spentOf(g, 1)).to.equal(true);
		// The book full: a quote of a third peer finds the room the 24 used,
		// expired quotes hold.
		fill(g);
		const third = Buffer.from(
			'02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
			'hex'
		);
		const request: rfq.QuoteRequest = {
			...paymentRequest(0x71, g.side.clock.now),
			inAsset: { assetId: OTHER_ASSET }
		};
		const put = (): string => {
			try {
				g.book.put(
					new rfq.QuoteSession(third, request, g.side.clock.now).receive(
						third,
						rfq.RFQ_ACCEPT_TYPE,
						rfq.encodeAccept({
							version: 1,
							id: request.id,
							expiry: g.side.clock.now + 60n,
							signature: Buffer.alloc(64),
							inAssetRate: NOMINAL,
							outAssetRate: rfq.BTC_RATE
						}),
						g.side.clock.now
					) as rfq.AcceptedQuote,
					'local'
				);
				return 'kept';
			} catch (error) {
				return spoken(error);
			}
		};
		expect(put()).to.equal('kept');
		expect(g.book.get(TAKER, id(1))).to.equal(undefined);
	});
});
