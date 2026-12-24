import * as ecc from '@bitcoinerlab/secp256k1';
import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { lightning, rfq, type TapError } from 'ts-tap';
import {
	assetLightningBackup,
	lightningStore,
	restoreAssetLightningBackup
} from '../src/lightning';
import {
	conversionTermsDigest,
	conversionTermsOf
} from '../src/lightning-conversion-terms';
import {
	CONVERSION_RESTART_REASON,
	CONVERSION_VERIFY_TEXTS,
	DualConversionHost
} from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionCancelReleaseKey,
	conversionDigestKey,
	conversionEraKey,
	conversionLocalKey,
	conversionNamespace,
	conversionPartKey,
	conversionQuotaKey,
	conversionQuoteUseKey,
	conversionReleaseKey,
	conversionRevertedKey,
	conversionRevertKey,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import type {
	ConversionChannelInfo,
	IAssetConversionContext,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	IAssetNode
} from '../src/lightning-engine';
import {
	primaryNodePrice,
	type AssetPayments
} from '../src/lightning-payments';
import type { AssetLightningWallet } from '../src/lightning-service';
import {
	ASSET,
	CHANNEL,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	NOMINAL,
	ownedRecords,
	TAKER,
	TAKER_HEX,
	termsContext,
	TXID,
	type ConversionSide
} from './lightning-conversion-fixture';
import {
	argsOf,
	COINS,
	ctxOf,
	retained,
	sign,
	signingWallet,
	type Side
} from './lightning-conversion-signing';
import {
	conversionWorld,
	exactOf,
	exitViews,
	finalized,
	type WorldSide
} from './lightning-conversion-world';
import {
	conversionRevert,
	conversionRevertRow,
	fakeBackend,
	fakeWallet,
	innards,
	KEY,
	startedService,
	tick,
	withAssetEngine,
	type FakeBackend,
	type Started
} from './lightning-fakes';

// An engine resolved outside the checkout brings its own bitcoinjs-lib.
initEccLib(ecc);

/*
 * The conversion host's prune of #2151 T7c (contract v1.2), over fakes: the
 * tombstones (R1) and the quote use rows (R3) that nothing reads again,
 * removed at the first attach after a bind and at each resume(), with the
 * registry of the eight members in flight that guards it. Every tombstone
 * and use row is written by the members themselves (verify, then abandon
 * or the first attach's step); a row is planted only where a case says so.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const X = CONVERSION_VERIFY_TEXTS;
const ABANDONED = 'Asset conversion attempt was abandoned';
const MARKER = '{"version":1}';
const CH2 = 'ce'.repeat(32);
const KEY_HEX = KEY.toString('hex');
const ID = (n: number): string => n.toString(16).padStart(2, '0').repeat(32);
const DIGEST = (n: number): string =>
	(0x100 - n).toString(16).padStart(2, '0').repeat(32);

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => unknown): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const textOf = (error: unknown): string =>
	(error as Error).message.replace(/^ERR_[A-Z_]+: /, '');
const without = (
	rows: Record<string, string>,
	...keys: string[]
): Record<string, string> => {
	const out = { ...rows };
	for (const key of keys) delete out[key];
	return out;
};
/** A gate: `wait` resolves once `open` is called. */
const gate = (): { wait: Promise<void>; open: () => void } => {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => (open = resolve));
	return { wait, open };
};
/** Holds `wallet`'s lock until the returned call: members that take it wait. */
const holdLock = (wallet: AssetLightningWallet): (() => void) => {
	const g = gate();
	void wallet.lock('wallet', () => g.wait);
	return g.open;
};

/** One side's host over fakes, as either fixture gives it, and how it verifies. */
interface Host {
	backend: FakeBackend;
	store: lightning.LightningStore;
	book: lightning.QuoteBook;
	host: DualConversionHost;
	wallet: AssetLightningWallet;
	clock: { now: bigint };
	errors: unknown[];
	/** The node's listing. */
	rows: Partial<ConversionChannelInfo>[];
	/** This side's terms context of attempt `n`. */
	ctx(
		n: number,
		over?: Partial<IAssetConversionTermsContext>
	): IAssetConversionTermsContext;
	/** A conversion quote of the peer of `seed` for `channelId`, in the book as this side keeps it; its ID. */
	quote(seed: number, channelId?: string, id?: Buffer): string;
}
/** An attempt this side verified: its context, terms and quote. */
interface Verified {
	ctx: IAssetConversionTermsContext;
	terms: IAssetConversionTerms;
	digest: Buffer;
	quote: string;
}

/** The giver, the acceptor: its quotes `'local'`, its asset read at verify. */
const giver = async (): Promise<Host & ConversionSide> => {
	const s = await conversionSide();
	s.records = ownedRecords(1_000_000n);
	return Object.assign(s, {
		ctx: (n: number, over: Partial<IAssetConversionTermsContext> = {}) =>
			termsContext({
				peer: TAKER_HEX,
				isOpener: false,
				isInitiator: false,
				attempt: Buffer.alloc(32, n),
				...over
			}),
		quote: (seed: number, channelId = CHANNEL, id?: Buffer): string =>
			s.book.put(
				conversionAccepted(TAKER, {
					seed,
					channelId,
					...(id && { id }),
					expiry: s.clock.now + 120n
				}),
				'local'
			).id
	});
};

/** The taker's service over fakes, given a conversion host as the host's start gives one. */
interface Served extends Host {
	made: Started;
	payments: AssetPayments;
}
const services: Started[] = [];
const served = async (options: { handed?: boolean } = {}): Promise<Served> => {
	const made = startedService();
	services.push(made);
	const payments = innards(made.service).payments as unknown as AssetPayments;
	const errors: unknown[] = [];
	const host = new DualConversionHost(
		made.store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	const rows: Partial<ConversionChannelInfo>[] = [];
	(made.node as unknown as { listChannels(): unknown[] }).listChannels =
		(): unknown[] => rows;
	host.link({
		quotes: payments.quotes,
		node: () => made.node as unknown as IAssetNode,
		now: () => made.clock.now
	});
	await host.attach(made.wallet, undefined, {
		fetchProvenance: async (): Promise<never> => {
			throw Error('no proof server in this test');
		}
	});
	if (options.handed !== false)
		Object.assign(
			(made.service as unknown as { options: Record<string, unknown> }).options,
			{ conversions: host }
		);
	return {
		made,
		payments,
		backend: made.backend,
		store: made.store,
		book: payments.quotes,
		host,
		wallet: made.wallet,
		clock: made.clock,
		errors,
		rows,
		ctx: (n, over = {}) =>
			termsContext({
				peer: KEY_HEX,
				isOpener: true,
				isInitiator: true,
				attempt: Buffer.alloc(32, n),
				...over
			}),
		quote: (seed, channelId = CHANNEL, id): string =>
			payments.quotes.put(
				conversionAccepted(KEY, {
					seed,
					channelId,
					...(id && { id }),
					expiry: made.clock.now + 120n
				}),
				'peer'
			).id
	};
};

/** The terms `h`'s verify builds from its own book for `ctx` under `quote`. */
const termsAt = (
	h: Host,
	ctx: IAssetConversionTermsContext,
	quote: string
): Verified => {
	const stored = h.book.get(
		Buffer.from(ctx.peer, 'hex'),
		Buffer.from(quote, 'hex')
	)!;
	const terms = conversionTermsOf(ctx, ctx.facts, stored);
	return {
		ctx,
		terms,
		digest: conversionTermsDigest(JSON.stringify(terms)),
		quote
	};
};
const verify = (h: Host, v: Verified): Promise<boolean> =>
	h.host.verifyConversionTerms(v.ctx, v.terms, v.digest);
/** Attempt `n` verified through the member on a fresh quote of `seed`: its record, terms and use row. */
const verified = async (
	h: Host,
	n: number,
	seed: number,
	over: Partial<IAssetConversionTermsContext> = {}
): Promise<Verified> => {
	const ctx = h.ctx(n, over);
	const v = termsAt(h, ctx, h.quote(seed, ctx.channelId));
	expect(await verify(h, v)).to.equal(true);
	return v;
};
/** A tombstone through the members: verified, then abandoned with the wallet attached, its releases done. */
const tombstone = async (
	h: Host,
	n: number,
	seed: number,
	over: Partial<IAssetConversionTermsContext> = {}
): Promise<Verified> => {
	const v = await verified(h, n, seed, over);
	await h.host.abandonConversion(v.ctx, 'gone');
	expect(JSON.parse(conv(h)[conversionAttemptKey(ID(n))]).state).to.equal(
		'abandoned'
	);
	expect(conv(h)).not.to.have.property(conversionReleaseKey(ID(n)));
	return v;
};
/** Every row of the store, by its key at the backend. */
const all = (h: Pick<Host, 'backend'>): Record<string, string> =>
	Object.fromEntries(h.backend.rows);
/** Every row under `dual-conversion/`, by its key in the store. */
const conv = (h: Pick<Host, 'store'>): Record<string, string> =>
	h.store.transaction((tx) =>
		Object.fromEntries(
			tx.keys('dual-conversion/').map((key) => [key, tx.get(key)!])
		)
	);
const put = (h: Pick<Host, 'store'>, key: string, value: string): void =>
	h.store.transaction((tx) => tx.put(key, value));
const remove = (h: Pick<Host, 'store'>, key: string): void =>
	h.store.transaction((tx) => tx.remove(key));
const T = (n: number): string => conversionAttemptKey(ID(n));
const use = (h: Host, v: Verified): string =>
	conversionQuoteUseKey(v.ctx.peer, v.quote);
/** The first attach of a new bind: the step, then the prune, before attach returns. */
const rebind = (
	h: Pick<Host, 'host' | 'wallet'>,
	wallet = h.wallet
): Promise<void> => {
	h.host.detach();
	h.host.bound();
	return h.host.attach(wallet);
};
/** The book lets every quote of this side go: both expiries over. */
const dropQuotes = (h: Pick<Host, 'clock' | 'book'>): void => {
	h.clock.now += 121n;
	h.book.prune();
};
/** What `h` said to its onError, from the `from`th report on, by text. */
const said = (h: Host, from = 0): string[] => h.errors.slice(from).map(textOf);
/** Engines with payout revocation keys run the two-host world's exits and funding. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const stateOf = (s: WorldSide, attempt: Buffer): string =>
	JSON.parse(conv(s)[conversionAttemptKey(attempt.toString('hex'))]).state;
/** A prune at each side keeps every row of its store. */
const keptAt = async (sides: readonly WorldSide[]): Promise<void> => {
	for (const s of sides) {
		const before = all(s);
		await s.host.prunePass();
		expect(all(s)).to.deep.equal(before);
	}
};

/** A valid `era/` head, in the canonical JSON its reader checks. */
const eraHead = (attempt: string, previous?: string): string =>
	JSON.stringify({
		version: 1,
		index: previous ? 2 : 1,
		attempt,
		finalDigest: DIGEST(1),
		direction: 'to-asset',
		type: 'asset',
		channelType: '00',
		funding: { txid: TXID, outputIndex: 0 },
		stateNumber: '7',
		blockHash: 'bb'.repeat(32),
		blockHeight: 200,
		...(previous && {
			previous: { index: 1, attempt: previous, finalDigest: DIGEST(2) }
		})
	});
/** A listing row of `channelId`, its conversion as given. */
const listing = (
	channelId: string,
	conversion?: Record<string, unknown>
): Partial<ConversionChannelInfo> =>
	({
		channelId: Buffer.from(channelId, 'hex'),
		peerPubkey: TAKER_HEX,
		state: native.channel.ChannelState.NORMAL,
		...(conversion && { conversion })
	}) as Partial<ConversionChannelInfo>;

describe('the conversion host prune (#2151 T7c)', () => {
	let undo: () => void;
	beforeEach(() => {
		undo = withAssetEngine();
	});
	afterEach(() => {
		for (const made of services.splice(0)) made.service.close();
		undo();
	});

	describe('PR1: R1 at the first attach after a bind', () => {
		it("prunes a tombstone whose marker an earlier attach released, and spares the step's own, marker and all, until the next bind; the use rows stay while the book holds their quotes", async () => {
			const s = await giver();
			// Told before a start: the releases wait for an attach.
			const old = await verified(s, 0x11, 0x31);
			s.host.detach();
			await s.host.abandonConversion(old.ctx, 'told before the start');
			expect(conv(s)[conversionReleaseKey(ID(0x11))]).to.equal(MARKER);
			// An attach of the same bind runs no step and no prune.
			await s.host.attach(s.wallet);
			expect(conv(s)).not.to.have.property(conversionReleaseKey(ID(0x11)));
			expect(conv(s)).to.have.property(T(0x11));
			const live = await verified(s, 0x12, 0x32);
			const before = conv(s);
			const pass = rebind(s);
			// Synchronous: the step and the prune ran before attach returned.
			expect(conv(s)).to.deep.equal({
				...without(before, T(0x11), conversionTermsKey(ID(0x12))),
				[T(0x12)]: JSON.stringify({
					...JSON.parse(before[T(0x12)]),
					state: 'abandoned',
					reason: CONVERSION_RESTART_REASON
				}),
				[conversionReleaseKey(ID(0x12))]: MARKER
			});
			await pass;
			const step = conv(s);
			expect(step).not.to.have.property(conversionReleaseKey(ID(0x12)));
			expect(step).to.have.property(T(0x12));
			expect(step).to.have.property(use(s, old));
			expect(step).to.have.property(use(s, live));
			await rebind(s);
			expect(conv(s)).to.deep.equal(without(step, T(0x12)));
			expect(s.errors).to.deep.equal([]);
		});

		it('keeps a signed record and one that does not read (planted: no member writes either here), beside a tombstone it prunes', async () => {
			const s = await giver();
			await tombstone(s, 0x13, 0x33);
			const kept = await verified(s, 0x14, 0x34);
			// Planted: the prune reads only a record's state; the two-host
			// world's case below writes each state through the members.
			put(
				s,
				T(0x14),
				JSON.stringify({
					...JSON.parse(conv(s)[T(0x14)]),
					state: 'signed',
					finalDigest: DIGEST(3)
				})
			);
			put(s, T(0x15), '{"version":1}');
			const before = all(s);
			await rebind(s);
			expect(all(s)).to.deep.equal(without(before, 'tap/ln/' + T(0x13)));
			// The step said the record it cannot read; the prune said nothing.
			expect(said(s)).to.deep.equal(['Unreadable asset conversion record']);
			expect(kept.quote).to.be.a('string');
		});

		it('keeps a tombstone each leaf row names (planted, since no real flow writes these), one revert row that does not parse keeping every tombstone of the run, and prunes it once none does', async () => {
			const s = await giver();
			await tombstone(s, 0x16, 0x35);
			await tombstone(s, 0x17, 0x36);
			const at = (): string[] =>
				[T(0x16), T(0x17)].filter((key) => key in conv(s));
			const revert = conversionRevert({
				attempt: Buffer.from(ID(0x16), 'hex'),
				finalDigest: DIGEST(4)
			});
			const rows: [string, string][] = [
				[conversionCancelReleaseKey(ID(0x16)), MARKER],
				// A revert row at a digest the tombstone does not carry, naming it.
				[
					conversionRevertKey(DIGEST(4)),
					JSON.stringify(conversionRevertRow(revert, 'abandoned'))
				],
				[conversionEraKey(CHANNEL), eraHead(ID(0x16))],
				[conversionEraKey(CHANNEL), eraHead(ID(0x18), ID(0x16))],
				// A head that does not read: its attempt cannot be told.
				[conversionEraKey(CHANNEL), '{"version":1}']
			];
			for (const [key, value] of rows) {
				put(s, key, value);
				await rebind(s);
				expect(at(), key).to.deep.equal([T(0x16)]);
				remove(s, key);
			}
			// The first run above took 0x17: a fresh one beside 0x16.
			await tombstone(s, 0x19, 0x37);
			// One that is not JSON, and one whose attempt does not read.
			for (const row of ['not a revert row', '{"version":1}']) {
				put(s, conversionRevertKey(DIGEST(5)), row);
				await rebind(s);
				expect(
					[T(0x16), T(0x19)].filter((key) => key in conv(s)),
					row
				).to.deep.equal([T(0x16), T(0x19)]);
				remove(s, conversionRevertKey(DIGEST(5)));
			}
			// An era head naming two other attempts names nothing here.
			put(s, conversionEraKey(CHANNEL), eraHead(ID(0x18), ID(0x1a)));
			const before = conv(s);
			await rebind(s);
			expect(conv(s)).to.deep.equal(without(before, T(0x16), T(0x19)));
		});

		it('spares the attempt each listing row names, and every tombstone of a channel whose row does not read; prunes the rest', async () => {
			const s = await giver();
			await tombstone(s, 0x21, 0x41);
			await tombstone(s, 0x22, 0x42);
			await tombstone(s, 0x23, 0x43, { channelId: CH2 });
			s.rows = [listing(CHANNEL, { state: 'withdrawn', attempt: ID(0x21) })];
			const before = conv(s);
			await rebind(s);
			expect(conv(s)).to.deep.equal(without(before, T(0x22), T(0x23)));
			await tombstone(s, 0x24, 0x44);
			await tombstone(s, 0x25, 0x45, { channelId: CH2 });
			s.rows = [listing(CHANNEL, { state: 'unreadable' })];
			const blind = conv(s);
			await rebind(s);
			expect(conv(s)).to.deep.equal(without(blind, T(0x25)));
			s.rows = [];
			await rebind(s);
			expect(conv(s)).to.deep.equal(without(blind, T(0x25), T(0x21), T(0x24)));
		});

		it('a listing that throws spares every tombstone and is said once; the step, its releases and the use rows go on', async () => {
			const s = await giver();
			const pruned = await tombstone(s, 0x26, 0x46);
			const live = await verified(s, 0x27, 0x47);
			dropQuotes(s);
			const node = {
				listChannels: (): never => {
					throw Error('the listing is down');
				},
				getAuxiliaryChannelInfo: (): undefined => undefined
			} as unknown as IAssetNode;
			s.host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
			const pass = rebind(s);
			const step = conv(s);
			expect(step).to.have.property(T(0x26));
			expect(JSON.parse(step[T(0x27)]).state).to.equal('abandoned');
			expect(step[conversionReleaseKey(ID(0x27))]).to.equal(MARKER);
			// R3 still ran: both quotes went from the book, so both use rows go.
			expect(step).not.to.have.property(use(s, pruned));
			expect(step).not.to.have.property(use(s, live));
			await pass;
			expect(conv(s)).not.to.have.property(conversionReleaseKey(ID(0x27)));
			await rebind(s);
			expect(Object.keys(conv(s)).sort()).to.deep.equal(
				[T(0x26), T(0x27)].sort()
			);
			expect(said(s)).to.deep.equal(['the listing is down']);
		});

		it("an unlinked host's first attach prunes nothing", async () => {
			const s = await giver();
			await tombstone(s, 0x28, 0x48);
			dropQuotes(s);
			const before = all(s);
			const bare = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
			bare.bound();
			await bare.attach(s.wallet);
			expect(all(s)).to.deep.equal(before);
		});
	});

	describe('PR2: R1 at each resume(), and the registry', () => {
		it('resume() runs the prune right after the book prune of that resume, while the passes beside it have not ended', async () => {
			const c = await served();
			const gone = await tombstone(c, 0x31, 0x51);
			const calls: string[] = [];
			const quotes = c.payments.quotes;
			const prune = quotes.prune.bind(quotes);
			quotes.prune = (): number => {
				calls.push('book');
				return prune();
			};
			const pass = c.host.prunePass.bind(c.host);
			c.host.prunePass = (): Promise<void> => {
				calls.push('prune');
				return pass();
			};
			// A revert pass that never ends: the settle and the import never start.
			c.host.revertPass = (): Promise<void> => {
				calls.push('revert');
				return new Promise<void>(() => undefined);
			};
			c.host.settlePass = (): Promise<void> => {
				calls.push('settle');
				return Promise.resolve();
			};
			const before = all(c);
			await c.made.service.resume();
			expect(calls).to.deep.equal(['revert', 'book', 'prune']);
			expect(all(c)).to.deep.equal(without(before, 'tap/ln/' + T(0x31)));
			expect(gone.quote).to.be.a('string');
		});

		it('keeps at a resume() a verified and a proposed record, with their parts, and one that does not read (planted)', async () => {
			const c = await served();
			const v = await verified(c, 0x32, 0x52);
			const p = await verified(c, 0x33, 0x53);
			await c.host.proposeConversion(p.ctx, p.terms);
			expect(JSON.parse(conv(c)[T(0x33)]).state).to.equal('proposed');
			expect(conv(c)).to.have.property(conversionLocalKey(ID(0x33)));
			put(c, T(0x34), 'not a record');
			await tombstone(c, 0x35, 0x54);
			const before = all(c);
			await c.made.service.resume();
			expect(all(c)).to.deep.equal(without(before, 'tap/ln/' + T(0x35)));
			expect(v.quote).to.be.a('string');
		});

		it("spares an attempt while a counted member of it is in flight past its first tombstone read, and prunes it once the call settles: propose at its key derivation, signConversionExits and the giver's signConversionFunding at the wallet lock", async () => {
			// The taker's propose, held at its key derivation, then abandoned.
			const c = await served();
			const p = await verified(c, 0x36, 0x55);
			const keys = gate();
			const derive = c.wallet.keys.deriveNextKey.bind(c.wallet.keys);
			c.wallet.keys.deriveNextKey = async (
				family: number
			): ReturnType<typeof derive> => {
				await keys.wait;
				return derive(family);
			};
			const proposing = outcome(() => c.host.proposeConversion(p.ctx, p.terms));
			await tick();
			await c.host.abandonConversion(p.ctx, 'gone');
			expect(conv(c)).not.to.have.property(conversionReleaseKey(ID(0x36)));
			await c.host.prunePass();
			expect(conv(c)).to.have.property(T(0x36));
			keys.open();
			expect(await proposing).to.equal(`${R} ${ABANDONED}`);
			await c.host.prunePass();
			expect(conv(c)).not.to.have.property(T(0x36));
			// The exits' sign and the giver's funding sign, each waiting on
			// the wallet lock over a tombstone whose releases are done.
			const s = await giver();
			await tombstone(s, 0x37, 0x56);
			await tombstone(s, 0x38, 0x57);
			const open = holdLock(s.wallet);
			const signing = outcome(() =>
				s.host.signConversionExits(s.ctx(0x37), {} as never)
			);
			const funding = outcome(() =>
				s.host.signConversionFunding(
					s.ctx(0x38),
					Buffer.alloc(32),
					undefined as never,
					[],
					{ scripts: [], values: [] }
				)
			);
			await tick();
			await s.host.prunePass();
			expect(conv(s)).to.include.keys(T(0x37), T(0x38));
			open();
			expect(await signing).to.equal(`${R} ${ABANDONED}`);
			expect(await funding).to.equal(`${R} ${ABANDONED}`);
			await s.host.prunePass();
			expect(conv(s)).not.to.have.any.keys(T(0x37), T(0x38));
		});

		it("a verify that passed check 3 before the abandon, held at the giver's asset read, is spared by the prune and still declined at check 7 with today's text", async () => {
			const s = await giver();
			const v = termsAt(s, s.ctx(0x39), s.quote(0x58));
			const read = gate();
			s.gate = read.wait;
			const verifying = verify(s, v);
			await tick();
			await s.host.abandonConversion(v.ctx, 'tx_abort');
			expect(Object.keys(conv(s))).to.deep.equal([T(0x39)]);
			await s.host.prunePass();
			expect(Object.keys(conv(s))).to.deep.equal([T(0x39)]);
			s.gate = undefined;
			read.open();
			expect(await verifying).to.equal(false);
			expect(said(s)).to.deep.equal([ABANDONED]);
			expect(Object.keys(conv(s))).to.deep.equal([T(0x39)]);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal({});
		});

		it("a re-bind with a stray call of the old bind in flight spares its attempt at the new bind's first attach", async () => {
			const s = await giver();
			await tombstone(s, 0x3a, 0x59);
			const open = holdLock(s.wallet);
			const signing = outcome(() =>
				s.host.signConversionExits(s.ctx(0x3a), {} as never)
			);
			await tick();
			await rebind(s, fakeWallet());
			expect(conv(s)).to.have.property(T(0x3a));
			open();
			expect(await signing).to.equal(`${R} ${ABANDONED}`);
			await s.host.prunePass();
			expect(conv(s)).not.to.have.property(T(0x3a));
		});

		it('two resume() calls make two runs: the first takes the tombstone and the use row, the second nothing new', async () => {
			const c = await served();
			const v = await tombstone(c, 0x3b, 0x5a);
			dropQuotes(c);
			const before = all(c);
			await c.made.service.resume();
			const after = all(c);
			expect(after).to.deep.equal(
				without(before, 'tap/ln/' + T(0x3b), 'tap/ln/' + use(c, v))
			);
			await c.made.service.resume();
			expect(all(c)).to.deep.equal(after);
		});
	});

	describe('PR3: R3, the quote use rows', () => {
		it('keeps a use row while the book holds its quote, and prunes it once the book drops it, whether its attempt is live or abandoned', async () => {
			const s = await giver();
			const live = await verified(s, 0x41, 0x61);
			const ended = await tombstone(s, 0x42, 0x62);
			s.rows = [listing(CHANNEL, { state: 'withdrawn', attempt: ID(0x42) })];
			const before = conv(s);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal(before);
			dropQuotes(s);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal(
				without(before, use(s, live), use(s, ended))
			);
		});

		it('keeps a use row a verify in flight names: that verify is then declined used, and the quote starts one attempt only', async () => {
			const s = await giver();
			const quote = s.quote(0x63);
			const first = termsAt(s, s.ctx(0x43), quote);
			const read = gate();
			s.gate = read.wait;
			const verifying = verify(s, first);
			await tick();
			s.gate = undefined;
			// A second attempt on the same quote, verified while the first waits.
			const second = termsAt(s, s.ctx(0x44), quote);
			expect(await verify(s, second)).to.equal(true);
			dropQuotes(s);
			await s.host.prunePass();
			expect(conv(s)).to.have.property(use(s, second));
			read.open();
			expect(await verifying).to.equal(false);
			expect(said(s)).to.deep.equal([X.used]);
			expect(conv(s)).not.to.have.property(T(0x43));
			await s.host.prunePass();
			expect(conv(s)).not.to.have.property(use(s, second));
			expect(JSON.parse(conv(s)[T(0x44)]).state).to.equal('verified');
		});

		it('a stored book quote that does not parse (planted) keeps every use row, said once, through resume(), whose rejection is unchanged, while a tombstone still goes', async () => {
			const c = await served();
			const v = await tombstone(c, 0x45, 0x64);
			dropQuotes(c);
			put(c, 'tap/quotes/' + KEY_HEX + '/' + 'ab'.repeat(32), 'not a quote');
			const before = all(c);
			expect(await outcome(() => c.made.service.resume())).to.equal(
				'ERR_LIGHTNING_STORAGE invalid stored quote'
			);
			expect(all(c)).to.deep.equal(without(before, 'tap/ln/' + T(0x45)));
			expect(all(c)).to.have.property('tap/ln/' + use(c, v));
			expect(await outcome(() => c.made.service.resume())).to.equal(
				'ERR_LIGHTNING_STORAGE invalid stored quote'
			);
			expect(said(c)).to.deep.equal(['invalid stored quote']);
			remove(c, 'tap/quotes/' + KEY_HEX + '/' + 'ab'.repeat(32));
			await c.made.service.resume();
			expect(all(c)).not.to.have.property('tap/ln/' + use(c, v));
		});
	});

	describe('PR4: the parts invariant', () => {
		it('no key under attempt/<id>/ stands beside an abandoned record after the step, nor after each member refuses it', async () => {
			const c = await served();
			const p = await verified(c, 0x51, 0x71);
			await c.host.proposeConversion(p.ctx, p.terms);
			const id = ID(0x51);
			const parts = (): string[] =>
				Object.keys(conv(c)).filter((key) =>
					key.startsWith(conversionAttemptKey(id) + '/')
				);
			expect(parts()).to.deep.equal([
				conversionLocalKey(id),
				conversionTermsKey(id)
			]);
			c.host.detach();
			c.host.bound();
			await c.host.attach(c.wallet, undefined, {
				fetchProvenance: async (): Promise<never> => {
					throw Error('no proof server in this test');
				}
			});
			expect(JSON.parse(conv(c)[T(0x51)]).state).to.equal('abandoned');
			expect(parts()).to.deep.equal([]);
			const ctx: IAssetConversionContext = p.ctx;
			const pair: [Buffer, Buffer] = [Buffer.from('{}'), Buffer.from('{}')];
			const calls: (() => Promise<unknown>)[] = [
				(): Promise<unknown> => verify(c, p),
				(): Promise<unknown> => c.host.proposeConversion(ctx, p.terms),
				(): Promise<unknown> =>
					c.host.describeConversion(ctx, pair, {} as never),
				(): Promise<unknown> =>
					c.host.prepareConversion(ctx, pair, {} as never, Buffer.alloc(32)),
				(): Promise<unknown> => c.host.signConversionExits(ctx, {} as never),
				(): Promise<unknown> =>
					c.host.verifyConversionExits(ctx, {} as never, pair),
				(): Promise<unknown> =>
					c.host.retainConversionExits(ctx, {} as never, {} as never),
				(): Promise<unknown> =>
					c.host.signConversionFunding(
						ctx,
						Buffer.alloc(32),
						undefined as never,
						[],
						{
							scripts: [],
							values: []
						}
					)
			];
			for (const call of calls) {
				await outcome(call);
				expect(parts()).to.deep.equal([]);
			}
		});
	});

	describe('PR5: what stays', () => {
		it('a store holding every kind of row the prune keeps (planted by kind) keeps each byte for byte', async () => {
			const s = await giver();
			const gone = await tombstone(s, 0x61, 0x81);
			dropQuotes(s);
			// Planted by kind: the prune reads only these rows' keys and the records' states.
			const record = (state: string, n: number): string =>
				JSON.stringify({
					...JSON.parse(conv(s)[T(0x61)]),
					attempt: ID(n),
					state,
					...(n > 0x64 && { finalDigest: DIGEST(n) })
				});
			const kept: [string, string][] = [
				...['verified', 'proposed', 'prepared', 'retained', 'signed'].map(
					(state, n): [string, string] => [T(0x62 + n), record(state, 0x62 + n)]
				),
				[conversionPartKey(ID(0x62), 'paired'), 'e30='],
				[conversionTermsKey(ID(0x63)), '{}'],
				[conversionPartKey(ID(0x66), 'funding'), '{}'],
				[T(0x7c), '{}'],
				[conversionReleaseKey(ID(0x67)), MARKER],
				[conversionEraKey(CH2), eraHead(ID(0x68))],
				[conversionDigestKey(DIGEST(6)), '{"version":1}'],
				[
					conversionRevertKey(DIGEST(7)),
					JSON.stringify(
						conversionRevertRow(
							conversionRevert({
								attempt: Buffer.from(ID(0x69), 'hex'),
								finalDigest: DIGEST(7)
							}),
							'present'
						)
					)
				],
				[conversionRevertedKey(DIGEST(7)), MARKER],
				[conversionCancelReleaseKey(ID(0x6a)), MARKER],
				[conversionNamespace + 'seed-mismatch/' + DIGEST(8), '{"version":1}'],
				[conversionQuotaKey(CHANNEL), '{"version":1,"day":0,"count":1}'],
				['tap/recovery/v1/channel/' + ID(0x6b), '{}'],
				['tap/recovery/v1/conversion-locator/' + CH2 + '/' + DIGEST(9), '{}'],
				['tap/recovery/v1/conversion-output/' + CH2 + '/' + DIGEST(9), '{}'],
				['tap/channel/v1/channel/' + ID(0x6c), '{}'],
				['tap/channel/v1/conversion-import/' + CH2 + '/' + DIGEST(9), '{}'],
				['dual-splice/v1/era-active/' + CH2 + '/' + DIGEST(9), '{}']
			];
			for (const [key, value] of kept) put(s, key, value);
			s.quote(0x82);
			const before = all(s);
			await s.host.prunePass();
			expect(all(s)).to.deep.equal(
				without(before, 'tap/ln/' + T(0x61), 'tap/ln/' + use(s, gone))
			);
			for (const [key, value] of kept)
				expect(all(s)['tap/ln/' + key], key).to.equal(value);
		});

		it('a backup is the same byte for byte before and after a prune', async () => {
			const s = await giver();
			await tombstone(s, 0x70, 0x85);
			const live = await verified(s, 0x7a, 0x86);
			dropQuotes(s);
			// Planted: carried rows of a channel, which the prune never reads.
			put(s, 'tap/channel/v1/channel/' + ID(0x7b), '{"planted":1}');
			put(s, 'tap/recovery/v1/channel/' + ID(0x7b), '{"planted":2}');
			const backup = assetLightningBackup(s.store);
			expect(backup.rows.map((row) => row.key)).to.deep.equal([
				'tap/channel/v1/channel/' + ID(0x7b),
				'tap/recovery/v1/channel/' + ID(0x7b)
			]);
			await s.host.prunePass();
			expect(conv(s)).not.to.have.any.keys(T(0x70), use(s, live));
			expect(assetLightningBackup(s.store)).to.deep.equal(backup);
		});

		it("the restore's empty check accepts every store it accepted before the prune", async () => {
			const s = await giver();
			// The rows abandons and a revert the engine told before a start
			// write: tombstones of attempts this host never verified, one
			// marker still owed, and a revert row with its marker.
			await s.host.abandonConversion(s.ctx(0x6d), 'told');
			s.host.detach();
			await s.host.abandonConversion(s.ctx(0x6e), 'told');
			await s.host.revertConversionFunding(
				conversionRevert({
					attempt: Buffer.alloc(32, 0x6f),
					finalDigest: DIGEST(10),
					peer: TAKER_HEX
				})
			);
			const accepted = (): string => {
				const backend = fakeBackend();
				for (const [key, value] of s.backend.rows) backend.rows.set(key, value);
				try {
					return String(
						restoreAssetLightningBackup(lightningStore(backend, 'tap/ln/'), {
							version: 1,
							rows: []
						})
					);
				} catch (error) {
					return textOf(error);
				}
			};
			const kinds = (): string[] =>
				Object.keys(conv(s)).map((key) =>
					key.slice(conversionNamespace.length, key.lastIndexOf('/'))
				);
			expect(kinds()).to.deep.equal([
				'attempt',
				'attempt',
				'release',
				'revert',
				'reverted'
			]);
			expect(accepted()).to.equal('0');
			await s.host.attach(s.wallet);
			expect(kinds()).to.deep.equal([
				'attempt',
				'attempt',
				'revert',
				'reverted'
			]);
			expect(accepted()).to.equal('0');
			await s.host.prunePass();
			expect(kinds()).to.deep.equal(['revert', 'reverted']);
			expect(accepted()).to.equal('0');
		});
	});

	describe('PR6: the visible edges', () => {
		it('a repeated abandon after a prune writes the tombstone and marker again, its pass releases nothing new, and the next run prunes it again', async () => {
			const s = await giver();
			const v = await tombstone(s, 0x71, 0x91);
			await s.host.prunePass();
			expect(conv(s)).not.to.have.property(T(0x71));
			s.host.detach();
			await s.host.abandonConversion(v.ctx, 'told again');
			expect(JSON.parse(conv(s)[T(0x71)])).to.deep.include({
				state: 'abandoned',
				reason: 'told again'
			});
			expect(conv(s)[conversionReleaseKey(ID(0x71))]).to.equal(MARKER);
			const told = conv(s);
			await s.host.attach(s.wallet);
			expect(conv(s)).to.deep.equal(
				without(told, conversionReleaseKey(ID(0x71)))
			);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal({ [use(s, v)]: told[use(s, v)] });
		});

		it('a reused attempt id after a prune, with the same terms and so the same quote, is declined at check 4 for its quote, where it was declined abandoned; its tell writes nothing', async () => {
			const s = await giver();
			const v = await tombstone(s, 0x72, 0x92);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal({ [use(s, v)]: conv(s)[use(s, v)] });
			const again = async (text: string): Promise<void> => {
				const from = s.errors.length;
				const before = all(s);
				expect(await verify(s, v)).to.equal(false);
				expect(said(s, from)).to.deep.equal([text]);
				await s.host.abandonConversion(v.ctx, 'tx_abort');
				expect(all(s)).to.deep.equal(before);
			};
			// While the book holds the quote, its use row stands.
			await again(X.used);
			// The book dropped it: the use row stands until the next run.
			dropQuotes(s);
			await again(X.noQuote);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal({});
			await again(X.noQuote);
		});

		it("a tombstone with no use row, its verify's check 7 write faulted, reused with its live unused quote, verifies as new", async () => {
			const s = await giver();
			const v = termsAt(s, s.ctx(0x73), s.quote(0x93));
			s.backend.broken = 'set';
			try {
				expect(await outcome(() => verify(s, v))).to.equal(
					"ERR_LIGHTNING_STORAGE the node's storage refused a write"
				);
			} finally {
				s.backend.broken = undefined;
			}
			await s.host.abandonConversion(v.ctx, 'gone');
			expect(Object.keys(conv(s))).to.deep.equal([T(0x73)]);
			await s.host.prunePass();
			expect(conv(s)).to.deep.equal({});
			expect(await verify(s, v)).to.equal(true);
			expect(JSON.parse(conv(s)[T(0x73)]).state).to.equal('verified');
		});

		it("a reused quote ID after its use row went is priced and its start runs, at the giver and at the taker, and holds the channel's one live quote", async () => {
			// The giver: its price, its verify and the next ask.
			const s = await giver();
			s.rows = [
				{
					...listing(CHANNEL),
					fundingSatoshis: 1_000_000n
				} as Partial<ConversionChannelInfo>
			];
			const price = primaryNodePrice(
				{
					quotes: s.book,
					listChannels: () => [],
					matches: () => true,
					paymentChannels: () => [] as never
				},
				{
					assets: [
						{
							asset: { assetId: ASSET },
							rate: (): rfq.FixedPoint => NOMINAL,
							spreadPpm: 10_000,
							maxUnitsOut: 10_000_000n,
							maxUnitsIn: 10_000_000n,
							lifetimeSeconds: 600
						}
					],
					now: () => s.clock.now
				},
				s.host
			);
			const id = Buffer.alloc(32, 0x94);
			/** Prices the request and keeps the quote, as the rfq server does. */
			const serve = async (quoteId: Buffer): Promise<string> => {
				const request = conversionRequest({
					id: quoteId,
					expiry: s.clock.now + 120n
				});
				try {
					const priced = await price(TAKER, request);
					s.book.put(
						new rfq.QuoteSession(TAKER, request, s.clock.now).receive(
							TAKER,
							rfq.RFQ_ACCEPT_TYPE,
							rfq.encodeAccept({
								version: 1,
								id: request.id,
								expiry: priced.expiry,
								signature: Buffer.alloc(64),
								inAssetRate: priced.assetRate,
								outAssetRate: rfq.BTC_RATE,
								maxInAsset: priced.maxInAsset
							}),
							s.clock.now
						) as rfq.AcceptedQuote,
						'local'
					);
				} catch (error) {
					return textOf(error);
				}
				return 'priced';
			};
			expect(await serve(id)).to.equal('priced');
			const first = termsAt(s, s.ctx(0x74), id.toString('hex'));
			expect(await verify(s, first)).to.equal(true);
			dropQuotes(s);
			await s.host.prunePass();
			expect(conv(s)).not.to.have.property(use(s, first));
			expect(await serve(id)).to.equal('priced');
			expect(await serve(Buffer.alloc(32, 0x95))).to.equal(
				'the channel has a live conversion quote'
			);
			expect(
				await verify(s, termsAt(s, s.ctx(0x75), id.toString('hex')))
			).to.equal(true);
			// The taker: its start passes the quote check and reaches the engine.
			const c = await served();
			c.rows.push({
				channelId: Buffer.from(CHANNEL, 'hex'),
				peerPubkey: KEY_HEX,
				state: native.channel.ChannelState.NORMAL,
				fundingSatoshis: 1_000_000n,
				localBalanceMsat: 600_000_000n,
				remoteBalanceMsat: 400_000_000n,
				isOpener: true,
				feeratePerKw: 253,
				htlcCount: 0,
				fundingTxid: TXID,
				fundingOutputIndex: 1
			} as Partial<ConversionChannelInfo>);
			(
				c.made.node as unknown as { startConversion(): Promise<never> }
			).startConversion = async (): Promise<never> => {
				throw Error('the engine started it');
			};
			const taken = await verified(c, 0x76, 0x96);
			dropQuotes(c);
			await c.host.prunePass();
			expect(conv(c)).not.to.have.property(use(c, taken));
			c.quote(0x96);
			expect(
				await outcome(() =>
					c.made.service.startConversion({
						channelId: Buffer.from(CHANNEL, 'hex'),
						quoteId: Buffer.from(taken.quote, 'hex')
					})
				)
			).to.equal(`${R} the engine started it`);
		});

		it('conversionStatus keeps the host block of the attempt the channel lists, and shows none for an older one whose tombstone went', async () => {
			const c = await served();
			const older = await tombstone(c, 0x77, 0x97);
			const newer = await tombstone(c, 0x78, 0x98);
			const row = (attempt: string): Partial<ConversionChannelInfo> =>
				({
					channelId: Buffer.from(CHANNEL, 'hex'),
					peerPubkey: KEY_HEX,
					state: native.channel.ChannelState.NORMAL,
					conversion: { state: 'withdrawn', attempt }
				}) as Partial<ConversionChannelInfo>;
			c.rows.push(row(ID(0x78)));
			await c.made.service.resume();
			expect(conv(c)).not.to.have.property(T(0x77));
			const id = Buffer.from(CHANNEL, 'hex');
			expect(c.made.service.conversionStatus(id)).to.deep.equal({
				channelId: id,
				state: 'withdrawn',
				attempt: Buffer.from(ID(0x78), 'hex'),
				engine: { state: 'withdrawn', attempt: ID(0x78) },
				host: {
					state: 'abandoned',
					role: 'taker',
					quoteId: Buffer.from(newer.quote, 'hex'),
					reason: 'gone'
				}
			});
			c.rows[0] = row(ID(0x77));
			expect(c.made.service.conversionStatus(id)).to.deep.equal({
				channelId: id,
				state: 'withdrawn',
				attempt: Buffer.from(ID(0x77), 'hex'),
				engine: { state: 'withdrawn', attempt: ID(0x77) }
			});
			expect(older.quote).to.be.a('string');
		});
	});

	describe('PR7: the discipline', () => {
		it('one writing transaction per run, after its reads; no wallet lock and no chain read', async () => {
			const s = await giver();
			const v = await tombstone(s, 0x81, 0xa1);
			dropQuotes(s);
			const before = conv(s);
			const runs: string[] = [];
			const transaction = s.store.transaction.bind(s.store);
			s.store.transaction = <V>(
				fn: (tx: lightning.LightningStoreTransaction) => V
			): V =>
				transaction((tx) => {
					let wrote = false;
					const result = fn({
						get: (key) => tx.get(key),
						keys: (prefix) => tx.keys(prefix),
						put: (key, value) => {
							wrote = true;
							tx.put(key, value);
						},
						remove: (key) => {
							wrote = true;
							tx.remove(key);
						}
					});
					runs.push(wrote ? 'write' : 'read');
					return result;
				});
			const locks: string[] = [];
			const lock = s.wallet.lock;
			s.wallet.lock = (<V>(scope: string, fn: () => Promise<V>): Promise<V> => {
				locks.push(scope);
				return lock(scope, fn);
			}) as typeof lock;
			const chain: string[] = [];
			(s.wallet as { chain: unknown }).chain = new Proxy(
				{},
				{
					get: (_, name): undefined => {
						chain.push(String(name));
						return undefined;
					}
				}
			);
			await s.host.prunePass();
			expect(runs).to.deep.equal(['read', 'read', 'write']);
			expect(conv(s)).to.deep.equal(without(before, T(0x81), use(s, v)));
			expect(locks).to.deep.equal([]);
			expect(chain).to.deep.equal([]);
		});

		it('reads every rule a listing can change in the same turn inside its writing transaction: a marker written, a counted call started', async () => {
			const s = await giver();
			await tombstone(s, 0x82, 0xa2);
			await tombstone(s, 0x83, 0xa3);
			const open = holdLock(s.wallet);
			let signing: Promise<string> | undefined;
			const node = {
				listChannels: (): unknown[] => {
					put(s, conversionReleaseKey(ID(0x82)), MARKER);
					signing ??= outcome(() =>
						s.host.signConversionExits(s.ctx(0x83), {} as never)
					);
					return [];
				},
				getAuxiliaryChannelInfo: (): undefined => undefined
			} as unknown as IAssetNode;
			s.host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
			await s.host.prunePass();
			expect(conv(s)).to.include.keys(T(0x82), T(0x83));
			open();
			expect(await signing).to.equal(`${R} ${ABANDONED}`);
		});

		it('does nothing with no wallet attached, or after a detach; a fault is said once and its rows wait for the next run', async () => {
			const s = await giver();
			await tombstone(s, 0x84, 0xa4);
			dropQuotes(s);
			const before = all(s);
			s.host.detach();
			await s.host.prunePass();
			expect(all(s)).to.deep.equal(before);
			await s.host.attach(s.wallet);
			s.backend.broken = 'transaction';
			try {
				await s.host.prunePass();
				await s.host.prunePass();
			} finally {
				s.backend.broken = undefined;
			}
			expect(all(s)).to.deep.equal(before);
			expect(said(s)).to.deep.equal([
				"the node's storage refused the transaction"
			]);
			expect((s.errors[0] as TapError).code).to.equal('ERR_LIGHTNING_STORAGE');
			await s.host.prunePass();
			expect(Object.keys(conv(s))).to.deep.equal([]);
		});

		it('prunes nothing on a service without the opt-in', async () => {
			const c = await served({ handed: false });
			await tombstone(c, 0x85, 0xa5);
			const before = all(c);
			await c.made.service.resume();
			expect(all(c)).to.deep.equal(before);
		});
	});

	describe('PR2 and PR3 over two hosts, each state written by the members', () => {
		it("keeps every live state with its parts; verifyConversionExits, retainConversionExits and the taker's signConversionFunding write before a prune can run; a released attempt's use row goes with its book quote", async function () {
			if (!revocable()) return this.skip();
			const w = await conversionWorld({ toAsset: true, plan: true });
			signingWallet(w, COINS);
			const sides = [w.initiator, w.acceptor];
			for (const s of sides) expect(stateOf(s, w.attempt)).to.equal('verified');
			await keptAt(sides);
			const f = await finalized(w);
			for (const s of sides) expect(stateOf(s, w.attempt)).to.equal('prepared');
			await keptAt(sides);
			const shares = [
				await w.initiator.host.signConversionExits(
					ctxOf(w.initiator),
					exitViews(w, w.initiator, f)
				),
				await w.acceptor.host.signConversionExits(
					ctxOf(w.acceptor),
					exitViews(w, w.acceptor, f)
				)
			];
			const id = w.attempt.toString('hex');
			const by: Side[] = [];
			for (const s of sides) {
				const views = exitViews(w, s, f);
				const verifying = s.host.verifyConversionExits(
					ctxOf(s),
					exitViews(w, s, f),
					[Buffer.from(shares[0]), Buffer.from(shares[1])]
				);
				// No await before its write: on disk as the call returns.
				expect(conv(s)).to.have.property(
					conversionPartKey(id, 'exit-evidence')
				);
				const evidence = await verifying;
				const exact = exactOf(w, s, f, evidence, views);
				const retaining = s.host.retainConversionExits(
					ctxOf(s),
					exitViews(w, s, f),
					exact
				);
				expect(stateOf(s, w.attempt)).to.equal('retained');
				expect(conv(s)).to.have.property(conversionPartKey(id, 'exits'));
				await retaining;
				by.push({ s, views, evidence, exact, args: argsOf(w, f, s) });
			}
			await keptAt(sides);
			const taker = by.find((x) => x.s === w.taker)!;
			const giving = by.find((x) => x.s === w.giver)!;
			const signing = sign(taker);
			expect(stateOf(w.taker, w.attempt)).to.equal('signed');
			expect(conv(w.taker)).to.have.property(conversionPartKey(id, 'funding'));
			await signing;
			await sign(giving);
			expect(stateOf(w.giver, w.attempt)).to.equal('signed');
			await keptAt(sides);
			for (const s of sides) {
				const before = conv(s);
				dropQuotes(s);
				await s.host.prunePass();
				expect(conv(s)).to.deep.equal(
					without(
						before,
						conversionQuoteUseKey(s.ctx.peer, w.terms.agreement.reference)
					)
				);
			}
		});

		it('spares an attempt while its describe or its prepare waits on the parent read, and prunes it once the call settles', async function () {
			if (!revocable()) return this.skip();
			const w = await conversionWorld({ toAsset: false, plan: true });
			const pair = await w.pair();
			// The parent's load awaits first at its joint key's check.
			const read = gate();
			for (const s of [w.taker, w.giver]) {
				const keys = s.wallet.keys;
				const isLocalKey = keys.isLocalKey.bind(keys);
				keys.isLocalKey = async (
					key: Parameters<typeof isLocalKey>[0]
				): Promise<boolean> => {
					await read.wait;
					return isLocalKey(key);
				};
			}
			const calls = [
				outcome(() => w.taker.describe(pair)),
				outcome(() => w.giver.prepare(pair, Buffer.alloc(32, 0x5a)))
			];
			for (let i = 0; i < 5; i++) await tick();
			for (const s of [w.taker, w.giver]) {
				await s.host.abandonConversion(ctxOf(s), 'gone');
				expect(stateOf(s, w.attempt)).to.equal('abandoned');
				expect(conv(s)).not.to.have.property(
					conversionReleaseKey(w.attempt.toString('hex'))
				);
				await s.host.prunePass();
				expect(stateOf(s, w.attempt)).to.equal('abandoned');
			}
			read.open();
			// Describe writes nothing and answers; prepare's write reads the tombstone.
			expect(await Promise.all(calls)).to.deep.equal([
				'answered',
				`${R} ${ABANDONED}`
			]);
			for (const s of [w.taker, w.giver]) {
				await s.host.prunePass();
				expect(conv(s)).not.to.have.property(
					conversionAttemptKey(w.attempt.toString('hex'))
				);
			}
		});

		it('keeps a tombstone with a final digest while a revert row at its digest names it, or a digest/, reverted/ or seed-mismatch/ row stands at it (planted), and prunes it once none does', async function () {
			if (!revocable()) return this.skip();
			// Retained at both sides; the next bind's step ends it.
			const r = await retained({ toAsset: true });
			const s = r.taker.s;
			const id = r.w.attempt.toString('hex');
			await rebind(s);
			const tomb = JSON.parse(conv(s)[conversionAttemptKey(id)]);
			expect(tomb).to.include({ state: 'abandoned' });
			expect(tomb.finalDigest).to.match(/^[0-9a-f]{64}$/);
			const at = tomb.finalDigest as string;
			const rows: [string, string][] = [
				[
					conversionRevertKey(at),
					JSON.stringify(
						conversionRevertRow(
							conversionRevert({ attempt: r.w.attempt, finalDigest: at }),
							'abandoned'
						)
					)
				],
				[conversionDigestKey(at), '{"version":1}'],
				[conversionRevertedKey(at), MARKER],
				[conversionNamespace + 'seed-mismatch/' + at, '{"version":1}']
			];
			for (const [key, value] of rows) {
				put(s, key, value);
				await s.host.prunePass();
				expect(conv(s), key).to.have.property(conversionAttemptKey(id));
				remove(s, key);
			}
			await s.host.prunePass();
			expect(conv(s)).not.to.have.property(conversionAttemptKey(id));
		});
	});
});
