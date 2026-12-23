import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { encoding, lightning, proof, tapchannelmsg, type rfq } from 'ts-tap';
import * as eras from '../src/lightning-asset-era';
import { assetLightningBackup } from '../src/lightning-backup';
import { loadConversionParent } from '../src/lightning-conversion-plan';
import {
	conversionStatus,
	quoteConversion,
	startConversion,
	type ConversionStartContext
} from '../src/lightning-conversion-start';
import type { ConversionLedger } from '../src/lightning-conversion-terms';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	hex,
	unbytes,
	unhex,
	unpack
} from '../src/lightning-dual-funding-data';
import {
	loadWalletSpliceExits,
	type WalletSpliceExitReceipt
} from '../src/lightning-dual-splice-exits';
import { loadSecuredSpliceInventory } from '../src/lightning-dual-splice-proposal';
import { retainSplice } from '../src/lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import type {
	IAssetConversionContext,
	IAssetConversionExitReceipt,
	IAssetConversionRevert,
	IAssetConversionTermsContext,
	IAssetExitBranch,
	IAssetNode
} from '../src/lightning-engine';
import { primaryNodePrice } from '../src/lightning-payments';
import {
	readProfileChannel,
	type AssetProfileChannelView,
	type ProfileChannelRead
} from '../src/lightning-profile-view';
import {
	conversionAccepted,
	conversionRequest,
	facts,
	GIVER,
	NOW,
	TAKER
} from './lightning-conversion-fixture';
import {
	activeOf,
	apaWorld,
	attemptKey,
	contextOf,
	copyJson,
	corruptSeed,
	edited,
	engineSeedDigest,
	eraKey,
	giver,
	holdsOf,
	IDS,
	issuanceOf,
	memberOf,
	mismatchKey,
	nextTag,
	outcome,
	paidRounds,
	partOf,
	partsOf,
	receipted,
	recordAt,
	recordFunding,
	restore,
	revocable,
	roundParent,
	rowsOf,
	seedDigest,
	seedParents,
	spliceOf,
	spliceOut,
	storeOf,
	syncOutcome,
	taker,
	throws,
	without,
	world,
	type Era,
	type Outcome,
	type ParentOf,
	type Rows,
	type Seat,
	type Spliced
} from './lightning-conversion-era-world';
import {
	confirm,
	ctxOf,
	staged,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import {
	conversionWorld,
	exitViews,
	finalized,
	type ConvertedParent,
	type World
} from './lightning-conversion-world';
import { internals } from './lightning-engine-internals';

/*
 * The second conversion (#2151 T5b4c, contract v1.2 section 6): a
 * converted asset channel converts back to bitcoin. Each world is T5b4b's
 * converted era (T4a2's chain staging confirmed to an asset in both role
 * worlds, world 1 where the taker opened the channel and world 2 where the
 * giver did, at a seed of 0 and of 4), and over it a REAL conversion to
 * bitcoin through the wallet host's own conversion members on both of the
 * era's devices: the terms and their verify, propose, describe, prepare
 * with its consent, authorize and finalize, the exits signed, verified and
 * retained, the funding signature, the candidate mined on the era's chain,
 * then verify and confirm. The conversion world takes the era as its
 * to-bitcoin parent (its record funding, or its adopted child, at N), and
 * the views the engine hands each device at N are the era's own: the
 * conversion's candidate views at its seed (`exitViews`), a round's members
 * above it (T5b3's), an adopted child's (T5b4b's splice). E21 keeps those
 * test-built views honest against the engine's member. Nothing a member
 * builds is written by a case; a case that plants a row says which.
 *
 * Asset, plain, asset (CV5, and CV3's era 0 rounds) runs over T5b4b's
 * stand-in `apaWorld`: era 2 a REAL conversion of its own channel, eras 0
 * and 1 the opened channel's real opening and conversion to bitcoin
 * relabelled beneath it. A real asset, plain, asset run is TR's, and so is
 * E21's member at an opening's state 0 (`openingAssetBranch`), which the
 * exits and retain files pin against the opening's own path, unchanged
 * here (lightning-conversion-exits.test.ts and
 * lightning-conversion-retain.test.ts, "to bitcoin at state 0").
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
/** The texts these cases pin, each an existing one. */
const X = {
	held: 'Funding reorganization is awaiting reconciliation',
	ledger: "Asset conversion host ledger is not at the parent's state",
	noLedger: 'the asset ledger of the channel cannot be read',
	unreadable: 'Unreadable asset conversion era',
	mismatch: "Asset conversion seed differs from the engine's first round",
	exit: 'Signed opening exit differs from the agreed owner and issuance',
	unknown: 'Unknown secured update',
	holder: 'Missing updated holder recovery evidence'
};
const refused = (text: string): Outcome => throws(`${R} ${text}`);

/** A converted era's device as the to-bitcoin world's side takes it. */
const deviceOf = (s: Seat): ConvertedParent['devices'][number] => ({
	store: s.store,
	wallet: s.p.s.wallet
});

/** The parent of a second conversion: the era's live funding at `state`, as each seat holds it. */
interface SecondParent {
	state: bigint;
	parents: [ParentOf, ParentOf];
	/** The opener's balance at `state`, msat: the era's seed balance when left out. */
	opener?: bigint;
}
const seedOf = (era: Era): SecondParent => ({
	state: era.N,
	parents: seedParents(era)
});

/** `era` as a to-bitcoin world's parent at `at`. */
const convertedOf = (
	era: Era,
	at: SecondParent
): ConvertedParent & { env: Staged['env'] } => {
	const p = at.parents[0];
	const value = BigInt(p.tx.outs[p.index].value);
	const opener =
		at.opener ?? BigInt(era.x.w.terms.firstCommitment.balanceMsat.opener);
	return {
		devices: [deviceOf(era.seats[0]), deviceOf(era.seats[1])],
		channelId: era.seats[0].channelId,
		assetId: issuanceOf(era),
		stateNumber: String(at.state),
		parent: {
			tx: proof.decodeTx(p.tx.toBuffer()),
			index: p.index,
			value,
			keys: {
				opener: unhex(p.funding.localFundingPubkey!, 33),
				acceptor: unhex(p.funding.remoteFundingPubkey!, 33)
			},
			root: Buffer.from(p.fundingRoot)
		},
		holders: [
			[at.parents[0].local, at.parents[0].remote],
			[at.parents[1].local, at.parents[1].remote]
		],
		keyIndex: [
			at.parents[0].funding.localFundingKeyIndex!,
			at.parents[1].funding.localFundingKeyIndex!
		],
		balanceMsat: {
			opener: String(opener),
			acceptor: String(value * 1000n - opener)
		},
		env: era.x.env
	};
};

/**
 * The second conversions' attempt bytes: above every first conversion's,
 * each in its era's own stores. 0xc0 to 0xdf only: from 0xe0 they would
 * meet the era worlds' own list (ATTEMPTS' 0xe0, 0xf0, 0xf6 to 0xfd), and
 * an era whose first conversion took that byte would hold both attempts
 * under one key.
 */
let seconds = 0;
const nextSecond = (): number => {
	if (seconds >= 0x20) throw Error('no second attempt byte left');
	return 0xc0 + seconds++;
};
const takerRole = (era: Era): 'opener' | 'acceptor' =>
	taker(era).me === 0 ? 'opener' : 'acceptor';

/** `era`'s conversion to bitcoin over `at`, its terms verified at both sides, ready to propose. */
const secondWorld = (era: Era, at: SecondParent): Promise<World> => {
	const attempt = nextSecond();
	return conversionWorld({
		plan: true,
		toAsset: false,
		takerRole: takerRole(era),
		attempt,
		coins: [{ kind: 'p2wpkh', value: 200_000n + 7n * BigInt(attempt) }],
		converted: convertedOf(era, at)
	});
};
/** `era`'s conversion to bitcoin over `at` through retain, signed at both sides and mined. */
const secondOf = (era: Era, at: SecondParent): Promise<Staged> =>
	staged({
		toAsset: false,
		takerRole: takerRole(era),
		attempt: nextSecond(),
		converted: convertedOf(era, at)
	});
/** The world's side on seat `s`'s store. */
const sideOf = (w: World, s: Seat): World['taker'] =>
	w.taker.store === s.store ? w.taker : w.giver;
/** A part of the second conversion `attempt` at seat `s`, as its writer keeps it. */
const partAt = (s: Seat, attempt: Buffer, name: string): string =>
	rowsOf(s.store)[partOf(hex(attempt), name)];
/** The conversion's `parent` part at seat `s`, as prepare wrote it. */
const parentPart = (x: Staged, s: Seat): Record<string, unknown> =>
	JSON.parse(partAt(s, x.w.attempt, 'parent')) as Record<string, unknown>;
/** The conversion's retained `exits` receipt at seat `s`. */
const receiptOf = (x: Staged, s: Seat): IAssetConversionExitReceipt =>
	JSON.parse(partAt(s, x.w.attempt, 'exits')) as IAssetConversionExitReceipt;
/** The conversion's `exit-evidence` part at seat `s`: the parent's exits it verified. */
const evidenceOf = (
	x: Staged,
	s: Seat
): Record<'local' | 'remote', { proofs: string }> =>
	unpack<{
		evidence: { parent: Record<'local' | 'remote', { proofs: string }> };
	}>(unbytes(partAt(s, x.w.attempt, 'exit-evidence'))).evidence.parent;
/** A holder as the `parent` part keeps it. */
const holderOf = (r: {
	point: string;
	localBalanceMsat: string;
	remoteBalanceMsat: string;
}): Record<string, string> => ({
	point: r.point,
	localBalanceMsat: r.localBalanceMsat,
	remoteBalanceMsat: r.remoteBalanceMsat
});
type Member = Omit<IAssetExitBranch, 'type' | 'feeratePerKw'>;
/** What the `parent` part keeps of a member branch `m` beside the exits: its depth, funding, root, proofs, commitments and holders. */
const partOfBranch = (m: Member): Record<string, unknown> => ({
	minimumDepth: m.minimumDepth,
	funding: { ...m.funding },
	fundingRoot: m.fundingRoot,
	fundingProofs: m.fundingProofs,
	commitments: { local: m.localCommitment, remote: m.remoteCommitment },
	holders: {
		local: holderOf(m.localRecovery),
		remote: holderOf(m.remoteRecovery)
	}
});
/** What the `parent` part keeps of a round's or a child's secured receipt `r` under the era's funding history. */
const partOfReceipt = (
	r: ReturnType<typeof loadWalletUpdateReceipt>,
	depth: number,
	proofs: string
): Record<string, unknown> => ({
	minimumDepth: depth,
	funding: { ...r.funding },
	fundingRoot: r.fundingRoot,
	fundingProofs: proofs,
	commitments: { local: r.localCommitment, remote: r.remoteCommitment },
	holders: {
		local: {
			point: r.localPoint,
			localBalanceMsat: r.localBalanceMsat,
			remoteBalanceMsat: r.remoteBalanceMsat
		},
		remote: {
			point: r.remotePoint,
			localBalanceMsat: r.localBalanceMsat,
			remoteBalanceMsat: r.remoteBalanceMsat
		}
	}
});
/** The `parent` part's fields `partOfBranch` names. */
const partFields = (
	part: Record<string, unknown>
): Record<string, unknown> => ({
	minimumDepth: part.minimumDepth,
	funding: part.funding,
	fundingRoot: part.fundingRoot,
	fundingProofs: part.fundingProofs,
	commitments: part.commitments,
	holders: part.holders
});
/** An exit in its public form: its proofs and the leaves a recovery keeps. */
const publicOf = (
	proofs: string,
	r: { toLocal?: unknown; toRemote?: unknown }
): Record<string, unknown> => ({
	...(r.toLocal ? { toLocal: r.toLocal } : {}),
	...(r.toRemote ? { toRemote: r.toRemote } : {}),
	proofs
});

/** A child of `era` adopted at its seed, by a real splice out of the taker's. */
const childAtSeed = async (
	era: Era
): Promise<SecondParent & { splice: Spliced }> => {
	const splice = await spliceOf(era, {
		tag: nextTag(),
		initiator: 0,
		select: spliceOut(era),
		stateNumber: era.N,
		priorDigest: seedDigest(era),
		parents: seedParents(era),
		until: 'adopted'
	});
	return {
		state: era.N,
		parents: splice.child,
		opener: splice.child[0].balances[0],
		splice
	};
};
/** The era's first two rounds over its record funding, A paid at N + 1 and fulfilled at N + 2. */
const aboveSeed = async (
	era: Era
): Promise<SecondParent & { digest: Buffer }> => {
	const f = recordFunding(era);
	const paid = await paidRounds(era, f, era.name + ' second');
	return {
		state: paid.state,
		digest: paid.digest,
		parents: [
			roundParent(era.seats[0], f, paid.last),
			roundParent(era.seats[1], f, paid.last)
		]
	};
};

/** The engine's stuck revert of `x` after its confirm at `p`, and the pass that marks the head. */
const stuck = async (x: Staged, p: Party): Promise<void> => {
	const ctx: IAssetConversionRevert = {
		channelId: p.s.ctx.channelId,
		peer: p.s.ctx.peer,
		attempt: Buffer.from(x.w.attempt),
		cause: 'stuck',
		direction: 'to-bitcoin',
		finalDigest: x.digest,
		fundingTxid: x.txid,
		fundingOutputIndex: x.index,
		conflictTxid: 'c0'.repeat(32),
		conflictHeight: x.block.height + 2,
		inputIndex: 0,
		localInput: p === x.giver
	};
	await p.s.host.revertConversionFunding(ctx);
	const ended = (): string | undefined =>
		(
			JSON.parse(rowsOf(p.s.store)[eraKey(p.s.ctx.channelId)]) as {
				ended?: string;
			}
		).ended;
	for (let i = 0; i < 100 && !ended(); i++) {
		await p.s.wallet.lock('wallet', async () => undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(ended(), 'the pass marked the head stuck').to.equal('stuck');
};

/** The guards' quote rate: a thousand sats a unit, so the era's units are worth more than the fee. */
const DEAR: rfq.FixedPoint = { coefficient: 100_000n, scale: 0 };

/** A host over a store of `rows` for seat `seat`, linked to a node listing the era's channel. */
const hostOver = async (
	era: Era,
	seat: Seat,
	rows: Rows
): Promise<{
	host: DualConversionHost;
	book: lightning.QuoteBook;
	store: lightning.LightningStore;
	node: IAssetNode;
}> => {
	const balance = era.x.w.terms.firstCommitment.balanceMsat;
	const opener = BigInt(balance.opener),
		acceptor = BigInt(balance.acceptor);
	const store = storeOf(rows);
	const book = new lightning.QuoteBook(store, { now: (): bigint => NOW });
	const node = {
		listChannels: (): unknown[] => [
			{
				channelId: Buffer.from(seat.channelId, 'hex'),
				peerPubkey: seat.peer,
				state: native.channel.ChannelState.NORMAL,
				fundingSatoshis: (opener + acceptor) / 1000n,
				localBalanceMsat: seat.me === 0 ? opener : acceptor,
				remoteBalanceMsat: seat.me === 0 ? acceptor : opener,
				isOpener: seat.me === 0,
				feeratePerKw: 253,
				htlcCount: 0,
				auxiliary: true
			}
		],
		getAuxiliaryChannelInfo: (): undefined => undefined,
		startConversion: async (): Promise<unknown> => ({
			attempt: 'aa'.repeat(32),
			termsDigest: '00'.repeat(32),
			direction: 'to-bitcoin'
		})
	} as unknown as IAssetNode;
	const host = new DualConversionHost(
		store,
		{ feerateMarginPerKw: 250 },
		() => undefined
	);
	host.link({ quotes: book, node: () => node, now: () => NOW });
	await host.attach(seat.p.s.wallet);
	return { host, book, store, node };
};

/**
 * The to-bitcoin readers that refuse on the ledger, each over its own
 * seat's rows (`rowsFor`): the start's quote and start, at the taker; the
 * build (`conversionTerms` with the parent at `state`), at the taker; and
 * the giver's quote. Each answer reduced to what it says of the ledger.
 */
const guards = async (
	era: Era,
	rowsFor: (s: Seat) => Rows,
	state: string
): Promise<Record<string, Outcome>> => {
	const t = taker(era);
	const channelId = t.channelId;
	const id = Buffer.from(channelId, 'hex');
	const assetId = issuanceOf(era);
	const out: Record<string, Outcome> = {};
	const { host, book, store, node } = await hostOver(era, t, rowsFor(t));
	const quote = (seed: number): lightning.StoredQuote =>
		book.put(
			conversionAccepted(GIVER, {
				toAsset: false,
				seed,
				channelId,
				asset: { assetId },
				rate: DEAR
			}),
			'peer'
		);
	const c: ConversionStartContext = {
		node,
		store,
		payments: {
			quotes: book,
			askConversionQuote: async (): Promise<lightning.StoredQuote> =>
				quote(0x3d)
		} as unknown as ConversionStartContext['payments'],
		conversions: host,
		now: () => NOW,
		connected: () => true
	};
	const started = quote(0x3e);
	out.quote = await outcome(async () => ({
		units: (await quoteConversion(c, { channelId: id, feeRate: 4 })).estimate
			.units
	}));
	out.start = await outcome(async () => ({
		direction: (
			await startConversion(c, {
				channelId: id,
				quoteId: Buffer.from(started.id, 'hex')
			})
		).direction
	}));
	const x = partsOf(rowsOf(t.store), t.attempt);
	const balance = era.x.w.terms.firstCommitment.balanceMsat;
	quote(0x3f);
	out.build = await outcome(async () => ({
		issuances: (
			await host.conversionTerms(
				{
					channelId,
					peer: t.peer,
					isInitiator: true,
					isOpener: t.me === 0,
					direction: 'to-plain',
					parent: {
						txid: x.tx.getId(),
						outputIndex: x.final.fundingIndex,
						stateNumber: state,
						type: 'asset',
						channelType: '00'
					},
					facts: facts({
						parentValueSats: String(
							(BigInt(balance.opener) + BigInt(balance.acceptor)) / 1000n
						),
						balanceMsat: { opener: balance.opener, acceptor: balance.acceptor }
					})
				} as Omit<IAssetConversionTermsContext, 'attempt'>,
				{ reference: Buffer.alloc(32, 0x3f) }
			)
		).units.issuances
	}));
	const g = giver(era);
	const over = await hostOver(era, g, rowsFor(g));
	const price = primaryNodePrice(
		{
			quotes: over.book,
			listChannels: () => [],
			matches: () => true,
			paymentChannels: () => []
		},
		{
			assets: [
				{
					asset: { assetId },
					rate: (): rfq.FixedPoint => DEAR,
					spreadPpm: 10_000,
					maxUnitsOut: 10_000_000n,
					maxUnitsIn: 10_000_000n,
					lifetimeSeconds: 600
				}
			],
			now: () => NOW
		},
		over.host
	);
	out.giverQuote = await outcome(async () => ({
		priced:
			(
				(await price(
					TAKER,
					conversionRequest({
						toAsset: false,
						seed: 0x3c,
						channelId,
						expiry: NOW + 120n,
						asset: { assetId }
					})
				)) as { maxInAsset: bigint }
			).maxInAsset > 0n
	}));
	return out;
};
/** Every guard refused with `text`, the giver's quote with `giverText`. */
const allRefuse = (
	text: string,
	giverText = text
): Record<string, Outcome> => ({
	quote: refused(text),
	start: refused(text),
	build: refused(text),
	giverQuote: refused(giverText)
});
/** Seat `s`'s rows with the head's own hold, and with each hold no head names: by name. */
const heldRows = (era: Era): { name: string; rows: (s: Seat) => Rows }[] => [
	{
		name: 'reconciling',
		rows: (s) =>
			edited(rowsOf(s.store), eraKey(s.channelId), (r) => ({
				...r,
				reconciling: true
			}))
	},
	...[0, 1, 2].map((n) => ({
		name: holdsOf(era, era.seats[0])[n].name,
		rows: (s: Seat): Rows => holdsOf(era, s)[n].rows
	}))
];

/** `era`'s taker's units at its seed, and both sides' units there summed. */
const seedUnits = (era: Era): { taken: bigint; total: bigint } => {
	const t = taker(era);
	const u = partsOf(rowsOf(t.store), t.attempt).terms.firstCommitment.units![0];
	return {
		taken: BigInt(t.me === 0 ? u.opener : u.acceptor),
		total: BigInt(u.opener) + BigInt(u.acceptor)
	};
};
/** The engine's context of the second conversion at seat `s`, its parent at `state`. */
const contextAt = (
	w: World,
	s: Seat,
	state?: string,
	at?: { txid: string; outputIndex: number }
): IAssetConversionContext => {
	const ctx = ctxOf(sideOf(w, s));
	return {
		...ctx,
		parent: {
			...ctx.parent,
			...(state !== undefined && { stateNumber: state }),
			...at
		}
	};
};
/** Row 16 called directly over seat `s`'s store, as describe calls it. */
const parentAt = (
	w: World,
	s: Seat,
	ctx: IAssetConversionContext = contextAt(w, s)
): Promise<Outcome> =>
	outcome(() =>
		loadConversionParent(
			s.p.s.wallet,
			s.store,
			ctx,
			w.terms.units.issuances[0],
			Buffer.from(w.parent.root!)
		)
	);

describe('the second conversion (#2151 T5b4c)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	describe("CV1: the ledger a to-bitcoin path reads, the current era's", () => {
		it('over a conversion era at a seed of 4 and of 0, each held one, a mismatched one, one whose head does not read and none: the view as the current era reads it with its own holds, and the seed from the same read', async () => {
			for (const N of ['4', '0'] as const) {
				const era = await world(1, N);
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const read = (r: Rows): ConversionLedger =>
						new DualConversionHost(
							storeOf(r),
							{ feerateMarginPerKw: 250 },
							() => undefined
						).conversionLedger(s.channelId);
					const live = read(rows);
					expect(live.view, s.name).to.deep.equal(
						readProfileChannel(
							storeOf(rows),
							Buffer.from(s.channelId, 'hex'),
							[]
						)?.view
					);
					expect(live.view?.converted, s.name).to.equal(true);
					expect(live.view?.held, s.name).to.equal(undefined);
					expect(live.seed, s.name).to.equal(BigInt(N));
					for (const h of heldRows(era)) {
						const l = read(h.rows(s));
						expect(l.view?.held, `${s.name} ${h.name}`).to.equal(true);
						expect(l.seed, `${s.name} ${h.name}`).to.equal(BigInt(N));
					}
					const x = partsOf(rows, s.attempt);
					const mismatched = read({
						...rows,
						[mismatchKey(x.record.finalDigest)]: '{}'
					});
					expect(mismatched.view?.unreadable, s.name).to.equal(true);
					expect(mismatched.seed, s.name).to.equal(BigInt(N));
					const odd = read({ ...rows, [eraKey(s.channelId)]: '"era"' });
					expect(odd.view?.unreadable, s.name).to.equal(true);
					expect(odd.seed, s.name).to.equal(0n);
					expect(
						read(without(rows, eraKey(s.channelId))),
						s.name
					).to.deep.equal({ view: undefined, seed: 0n });
				}
			}
		});

		it('the public view type and the read are unchanged, and the ledger holds the view and the seed', () => {
			type Same<A, B> = [A] extends [B]
				? [B] extends [A]
					? true
					: false
				: false;
			const view: Same<
				keyof AssetProfileChannelView,
				| 'channelId'
				| 'initiator'
				| 'head'
				| 'fundings'
				| 'issuances'
				| 'groupKey'
				| 'free'
				| 'peer'
				| 'overcommitted'
				| 'unreadable'
				| 'converted'
				| 'held'
			> = true;
			const read: Same<keyof ProfileChannelRead, 'view' | 'rootSatoshis'> =
				true;
			const ledger: Same<keyof ConversionLedger, 'view' | 'seed'> = true;
			expect([view, read, ledger]).to.deep.equal([true, true, true]);
		});
	});

	describe('CV2: the guards', () => {
		it("over a converted era at a seed of 4 with no round: the start's quote and start, the build and the giver's quote answer to bitcoin; a held, a mismatched and an unreadable era refuse with their texts; the build's state is the seed's, never N - 1, N + 1 or 0", async () => {
			const era = await world(1, '4');
			const units = seedUnits(era);
			expect(units.taken > 0n).to.equal(true);
			const own = (s: Seat): Rows => rowsOf(s.store);
			expect(await guards(era, own, '4')).to.deep.equal({
				quote: { value: { units: units.taken } },
				start: { value: { direction: 'to-bitcoin' } },
				build: {
					value: {
						issuances: [
							{ assetId: hex(issuanceOf(era)), amount: String(units.total) }
						]
					}
				},
				giverQuote: { value: { priced: true } }
			});
			for (const state of ['3', '5', '0'])
				expect((await guards(era, own, state)).build, state).to.deep.equal(
					refused(X.ledger)
				);
			for (const h of heldRows(era))
				expect(await guards(era, h.rows, '4'), h.name).to.deep.equal(
					allRefuse(X.held)
				);
			const digest = partsOf(own(era.seats[0]), era.seats[0].attempt).record
				.finalDigest;
			expect(
				await guards(
					era,
					(s) => ({ ...own(s), [mismatchKey(digest)]: '{}' }),
					'4'
				),
				'mismatched'
			).to.deep.equal(allRefuse(X.ledger, X.noLedger));
			expect(
				await guards(
					era,
					(s) => ({ ...own(s), [eraKey(s.channelId)]: '"era"' }),
					'4'
				),
				'unreadable'
			).to.deep.equal(allRefuse(X.ledger, X.noLedger));
		});

		it("the estimate: a record an earlier build wrote to bitcoin, which kept no taker's units, shows its trade from the current era's ledger at the seed, and none while the channel is held", async () => {
			const era = await world(2, '4');
			const w = await secondWorld(era, seedOf(era));
			const t = taker(era);
			const attempt = hex(w.attempt);
			// The record as an earlier build wrote it: no taker's units.
			const earlier = (rows: Rows): Rows =>
				edited(rows, attemptKey(attempt), (r) => {
					const { takerUnits: _units, ...rest } = r;
					return rest;
				});
			const trade = async (rows: Rows): Promise<unknown> => {
				const { host, book, store, node } = await hostOver(era, t, rows);
				const listed = node.listChannels()[0] as unknown as Record<
					string,
					unknown
				>;
				const c: ConversionStartContext = {
					node: {
						...node,
						listChannels: (): unknown[] => [
							{
								...listed,
								conversion: {
									state: 'pending',
									attempt,
									direction: 'to-bitcoin'
								}
							}
						]
					} as unknown as IAssetNode,
					store,
					payments: {
						quotes: book,
						askConversionQuote: async (): Promise<never> => {
							throw Error('no ask');
						}
					} as unknown as ConversionStartContext['payments'],
					conversions: host,
					now: () => NOW,
					connected: () => true
				};
				return conversionStatus(c, Buffer.from(t.channelId, 'hex'))?.host?.trade
					?.units;
			};
			expect(await trade(earlier(rowsOf(t.store)))).to.equal(
				seedUnits(era).taken
			);
			for (const h of heldRows(era))
				expect(await trade(earlier(h.rows(t))), h.name).to.equal(undefined);
		});
	});

	describe('CV3: row 16, the parent of a conversion of a converted era', () => {
		it("each source through prepare's layout and the exits: at the seed with no era head the record's member at 0 and 4, above the seed the round's receipt, at the seed after a child the child's (adopted at 0, its replacement receipt under the kept prior at 4), an opening at 0 as before", async () => {
			// An opening at 0, as before: the opened channel's asset opening,
			// its own funding with no keys, and no commitments or holders.
			{
				const b1 = await staged({
					toAsset: false,
					takerRole: 'opener',
					attempt: 0xbe
				});
				for (const p of [b1.giver, b1.taker]) {
					const part = JSON.parse(
						p.s.conversionRows()[partOf(hex(b1.w.attempt), 'parent')]
					) as Record<string, unknown>;
					expect(Object.keys(part.funding as object).sort()).to.deep.equal([
						'fundingOutputIndex',
						'fundingTxHex'
					]);
					expect([part.commitments, part.holders]).to.deep.equal([
						undefined,
						undefined
					]);
				}
			}
			for (const [w, N] of [
				[1, '0'],
				[2, '4']
			] as const) {
				const era = await world(w, N);
				const x = await secondOf(era, seedOf(era));
				for (const s of era.seats) {
					const m = memberOf(s);
					const part = parentPart(x, s);
					expect(partFields(part), s.name).to.deep.equal(partOfBranch(m));
					expect(part.exits, s.name).to.deep.equal({
						local: publicOf(m.localProofs, m.localRecovery),
						remote: publicOf(m.remoteProofs, m.remoteRecovery)
					});
				}
			}
			for (const [w, N] of [
				[1, '0'],
				[2, '4']
			] as const) {
				const era = await world(w, N);
				const at = await aboveSeed(era);
				const x = await secondOf(era, at);
				for (const s of era.seats) {
					const f = partsOf(rowsOf(s.store), s.attempt);
					const r = loadWalletUpdateReceipt(
						s.store,
						s.channelId,
						hex(at.digest),
						String(at.state),
						recordAt(s)
					);
					expect(partFields(parentPart(x, s)), s.name).to.deep.equal(
						partOfReceipt(r, f.depth, hex(unbytes(f.final.proofs)))
					);
				}
			}
			for (const [w, N] of [
				[1, '0'],
				[2, '4']
			] as const) {
				const era = await world(w, N);
				const at = await childAtSeed(era);
				const x = await secondOf(era, at);
				for (const [i, s] of era.seats.entries()) {
					const child = at.splice.receipts[i];
					const part = parentPart(x, s);
					const kept = loadWalletSpliceExits(
						s.store,
						s.channelId,
						hex(at.splice.finalDigest)
					);
					if (era.N === 0n) {
						expect(kept.priorDigest, s.name).to.equal(undefined);
						expect(partFields(part), s.name).to.deep.equal(
							partOfBranch(child.candidate as unknown as Member)
						);
					} else {
						// The prior the child's receipt kept is the seed digest its
						// live splice bound, and the key of its replacement receipt.
						expect(kept.priorDigest, s.name).to.equal(hex(seedDigest(era)!));
						const r = loadWalletUpdateReceipt(
							s.store,
							s.channelId,
							kept.priorDigest!,
							String(era.N),
							at.parents[0].outpoint
						);
						expect(partFields(part), s.name).to.deep.equal(
							partOfReceipt(
								r,
								child.candidate.minimumDepth,
								child.candidate.fundingProofs
							)
						);
					}
				}
			}
		});

		it("the era: a held one, a mismatched one, one whose head does not read and none refuse at describe; a conversion era's plan that does not read refuses with the ledger text; the round head is searched from the seed, so a state below it refuses and era 0's rounds on asset, plain, asset are never read", async () => {
			const era = await world(1, '4');
			const w = await secondWorld(era, seedOf(era));
			const pair = await w.pair();
			const s = taker(era);
			const rows = rowsOf(s.store);
			const x = partsOf(rows, s.attempt);
			const at = async (r: Rows): Promise<Outcome> => {
				restore(s.store, r);
				try {
					return await outcome(() => sideOf(w, s).describe(pair));
				} finally {
					restore(s.store, rows);
				}
			};
			for (const h of heldRows(era))
				expect(await at(h.rows(s)), h.name).to.deep.equal(refused(X.held));
			expect(
				await at({ ...rows, [mismatchKey(x.record.finalDigest)]: '{}' })
			).to.deep.equal(refused(X.mismatch));
			// Row 16's own era refusals come before its plan's (contract v1.2
			// section 3, steps 2 and 3): with the era's plan gone too, a held
			// or mismatched era still refuses with its own text, never the
			// ledger text a plan that does not read gives.
			for (const h of heldRows(era))
				expect(
					await at(without(h.rows(s), partOf(s.attempt, 'local'))),
					h.name + ' with no plan'
				).to.deep.equal(refused(X.held));
			expect(
				await at(
					without(
						{ ...rows, [mismatchKey(x.record.finalDigest)]: '{}' },
						partOf(s.attempt, 'local')
					)
				),
				'mismatched with no plan'
			).to.deep.equal(refused(X.mismatch));
			expect(
				await at({ ...rows, [eraKey(s.channelId)]: '"era"' })
			).to.deep.equal(refused(X.unreadable));
			// A conversion to bitcoin current: no asset era.
			expect(
				await at(
					edited(rows, eraKey(s.channelId), (h) => ({ ...h, type: 'plain' }))
				)
			).to.deep.equal(refused(X.ledger));
			expect(await at(without(rows, partOf(s.attempt, 'local')))).to.deep.equal(
				refused(X.ledger)
			);
			// The sound era answers.
			expect((await at(rows)) as { value?: unknown }).to.have.property('value');
			// States other than the seed's, with no round past it.
			for (const state of ['3', '5'])
				expect(
					await parentAt(w, s, contextAt(w, s, state)),
					state
				).to.deep.equal(refused(X.ledger));
			// Asset, plain, asset: era 0's rounds at heights 1 and 2, below era
			// 2's seed of 4 (planted as a round's agreement and retain write
			// them); era 1 was plain, and kept no host round.
			const apa = await apaWorld();
			const w2 = await secondWorld(apa.era, seedOf(apa.era));
			for (const seat of apa.era.seats) {
				for (const height of [1, 2]) {
					const digest = encoding.sha256(Buffer.from('era 0 round ' + height));
					retainSplice(
						seat.store,
						`update/${seat.channelId}/${height}/agreement`,
						digest
					);
					retainSplice(
						seat.store,
						`update/${seat.channelId}/${height}/${hex(digest)}/retained`,
						Buffer.of(1)
					);
				}
				expect(
					(await parentAt(w2, seat)) as { value?: unknown },
					seat.name
				).to.have.property('value');
				expect(
					await parentAt(w2, seat, contextAt(w2, seat, '2')),
					seat.name
				).to.deep.equal(refused(X.ledger));
			}
		});

		it("the seed member's own delayed keys at the exit members: a stored seed whose to_local is not the delayed payout at N refuses at sign, verify and retain before any answer, at a seed of 0 and of 4 in both role worlds", async () => {
			for (const N of ['0', '4'] as const)
				for (const ww of [1, 2] as const) {
					const era = await world(ww, N);
					const bad = taker(era);
					await corruptSeed(era, bad, N === '0' ? '1' : '5');
					const w = await secondWorld(era, seedOf(era));
					const f = await finalized(w);
					const side = sideOf(w, bad);
					const views = exitViews(w, side, f);
					expect(
						await outcome(() =>
							side.host.signConversionExits(ctxOf(side), views)
						),
						era.name + ' sign'
					).to.deep.equal(refused(X.exit));
					expect(
						await outcome(() =>
							side.host.verifyConversionExits(ctxOf(side), views, [
								Buffer.alloc(1),
								Buffer.alloc(1)
							])
						),
						era.name + ' verify'
					).to.deep.equal(refused(X.exit));
					expect(
						await outcome(() =>
							side.host.retainConversionExits(ctxOf(side), views, {
								parent: {
									local: seedParents(era)[bad.me].exact.local,
									remote: seedParents(era)[bad.me].exact.remote
								},
								candidate: {
									local: seedParents(era)[bad.me].exact.local,
									remote: seedParents(era)[bad.me].exact.remote
								}
							})
						),
						era.name + ' retain'
					).to.deep.equal(refused(X.exit));
					expect(
						partAt(bad, w.attempt, 'exit-share'),
						era.name + ' no share'
					).to.equal(undefined);
					// The other seat's seed is sound: it signs.
					const other = sideOf(w, giver(era));
					expect(
						(
							await other.host.signConversionExits(
								ctxOf(other),
								exitViews(w, other, f)
							)
						).length,
						era.name
					).to.be.above(0);
				}
		});

		it("the seed source's checks of the receipt's candidate before describe answers: its outpoint, the era's funding, its proofs, depth, balances and root; and the seed view's own outpoint text unchanged", async () => {
			const era = await world(2, '4');
			const w = await secondWorld(era, seedOf(era));
			const pair = await w.pair();
			const s = taker(era);
			const rows = rowsOf(s.store);
			const at = async (
				change: (b: IAssetExitBranch) => IAssetExitBranch
			): Promise<Outcome> => {
				restore(s.store, receipted(rows, s, change));
				try {
					return await outcome(() => sideOf(w, s).describe(pair));
				} finally {
					restore(s.store, rows);
				}
			};
			expect(
				await at((b) => ({ ...b, fundingTxid: 'ab'.repeat(32) }))
			).to.deep.equal(refused(X.unknown));
			expect(await at((b) => ({ ...b, fundingProofs: '00' }))).to.deep.equal(
				refused(X.holder)
			);
			expect(
				await at((b) => ({ ...b, minimumDepth: b.minimumDepth + 1 }))
			).to.deep.equal(refused(X.holder));
			expect(
				await at((b) => ({
					...b,
					remoteRecovery: {
						...b.remoteRecovery,
						localBalanceMsat: String(
							BigInt(b.remoteRecovery.localBalanceMsat) + 1n
						)
					}
				}))
			).to.deep.equal(refused(X.holder));
			expect(
				await at((b) => ({ ...b, fundingRoot: 'ab'.repeat(32) }))
			).to.deep.equal(refused(X.holder));
			// The receipt naming the context's parent where the era's funding
			// is another: row 16 called over that context.
			restore(
				s.store,
				receipted(rows, s, (b) => ({
					...b,
					fundingTxid: 'ab'.repeat(32),
					outputIndex: 0
				}))
			);
			expect(
				await parentAt(
					w,
					s,
					contextAt(w, s, undefined, { txid: 'ab'.repeat(32), outputIndex: 0 })
				)
			).to.deep.equal(throws(X.unknown));
			restore(s.store, rows);
			// The seed view's outpoint text: a splice context at the seed naming
			// another outpoint than the record funding.
			expect(
				syncOutcome(() =>
					loadSecuredSpliceInventory(
						s.store,
						contextOf(s, 'ab'.repeat(32) + ':0', era.N, seedDigest(era), 0xee)
					)
				)
			).to.deep.equal(throws(X.unknown));
		});

		it('to an asset the exit members read no era: a store whose era/ head does not read signs as before', async () => {
			const w = await conversionWorld({
				plan: true,
				toAsset: true,
				attempt: 0xbd
			});
			const f = await finalized(w);
			const s = w.taker;
			s.store.transaction((tx) => tx.put(eraKey(s.ctx.channelId), '"era"'));
			expect(
				(await s.host.signConversionExits(ctxOf(s), exitViews(w, s, f))).length
			).to.be.above(0);
		});
	});

	describe('CV4: the whole conversion, both ways', () => {
		it("era 1 to bitcoin in both role worlds: confirmed at both sides, the head plain with era 1 as its previous, the giver holding the units, no asset era left for a payment, and era 1's outputs claimed by their funding", async () => {
			for (const [w, N] of [
				[1, '0'],
				[2, '4']
			] as const) {
				const era = await world(w, N);
				const units = seedUnits(era);
				const x = await secondOf(era, seedOf(era));
				for (const p of [x.giver, x.taker]) await confirm(x, p);
				const candidate = x.txid + ':' + x.index;
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const one = partsOf(rows, s.attempt);
					expect(JSON.parse(rows[eraKey(s.channelId)]), s.name).to.deep.include(
						{
							index: 2,
							type: 'plain',
							previous: {
								index: 1,
								attempt: s.attempt,
								finalDigest: one.record.finalDigest
							}
						}
					);
					// No asset era: the payment sites take the channel as any
					// channel the engine pays in bitcoin.
					expect(eras.paymentEra(s.store, s.channelId), s.name).to.equal(
						undefined
					);
					expect(
						readProfileChannel(s.store, Buffer.from(s.channelId, 'hex'), []),
						s.name
					).to.equal(undefined);
					expect(
						new DualConversionHost(
							s.store,
							{ feerateMarginPerKw: 250 },
							() => undefined
						).conversionLedger(s.channelId),
						s.name
					).to.deep.equal({ view: undefined, seed: 0n });
					// Era 1's outputs, by the funding a claim names.
					const claimed = eras.claimEra(
						eras.storeRows(s.store),
						eras.storeKeys(s.store),
						s.channelId,
						one.outpoint
					);
					expect(
						[claimed?.kind, (claimed as eras.ConversionEra).finalDigest],
						s.name
					).to.deep.equal(['conversion', one.record.finalDigest]);
					expect(
						eras.claimEra(
							eras.storeRows(s.store),
							eras.storeKeys(s.store),
							s.channelId,
							candidate
						),
						s.name
					).to.equal(undefined);
				}
				// The giver holds every unit at the candidate's withdrawal.
				const held = (await giver(era).p.s.wallet.stores.assets.listAssets())
					.filter(
						(r) =>
							r.anchorOutPoint.startsWith(x.txid + ':') &&
							!r.watchOnly &&
							r.assetId === hex(issuanceOf(era))
					)
					.reduce((n, r) => n + BigInt(r.amount), 0n);
				expect(held, era.name).to.equal(units.total);
			}
		});
	});

	describe('CV5: asset, plain, asset (the stand-in)', () => {
		// A STAND-IN for a real asset, plain, asset run (T5b4b's `apaWorld`):
		// era 2 is a real conversion, eras 0 and 1 are planted beneath it.
		it("named as supported over T5b4b's stand-in (era 2 a real conversion, eras 0 and 1 planted beneath it): a payment, a splice and a claim in era 2, and era 0's head and rows untouched", async () => {
			const { era, planted, opening } = await apaWorld();
			const at = await aboveSeed(era);
			const child = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: at.state,
				priorDigest: at.digest,
				parents: at.parents,
				until: 'adopted'
			});
			for (const [i, s] of era.seats.entries()) {
				const rows = rowsOf(s.store);
				for (const [key, value] of Object.entries(planted[i]))
					if (key !== eraKey(s.channelId))
						expect(rows[key], `${s.name} ${key}`).to.equal(value);
				expect(activeOf(rows, s.channelId), s.name).to.equal(
					planted[i]['dual-splice/v1/active/' + s.channelId]
				);
				const claim = (funding: string): eras.AssetEra | undefined =>
					eras.claimEra(
						eras.storeRows(s.store),
						eras.storeKeys(s.store),
						s.channelId,
						funding
					);
				const two = partsOf(rows, s.attempt).record.finalDigest;
				for (const funding of [recordAt(s), child.child[0].outpoint])
					expect(
						(claim(funding) as eras.ConversionEra | undefined)?.finalDigest,
						s.name
					).to.equal(two);
				expect(claim(opening[i])?.kind, s.name).to.equal('opening');
			}
		});
	});

	describe('CV6: the stuck case over a real second conversion', () => {
		it("a real confirm then a real stuck revert of a conversion of era 1 to bitcoin, over the record funding and over an in-era child: era 1 current again and held, its previous matched by the live funding the stuck record's parent names; row 16, the start, the build and both quotes refuse with the held text; the view reads held under the stuck record's ceiling; claims and the backup as without the head", async () => {
			for (const over of ['the record funding', 'an in-era child'] as const) {
				const era = await world(over === 'an in-era child' ? 2 : 1, '4');
				const at =
					over === 'an in-era child' ? await childAtSeed(era) : seedOf(era);
				const x = await secondOf(era, at);
				for (const p of [x.giver, x.taker]) await confirm(x, p);
				for (const p of [x.giver, x.taker]) await stuck(x, p);
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const one = partsOf(rows, s.attempt);
					const head = JSON.parse(rows[eraKey(s.channelId)]) as Record<
						string,
						unknown
					>;
					expect(head, s.name).to.deep.include({
						ended: 'stuck',
						previous: {
							index: 1,
							attempt: s.attempt,
							finalDigest: one.record.finalDigest
						}
					});
					const current = eras.readAssetEra(
						eras.storeRows(s.store),
						s.channelId
					) as eras.ConversionEra;
					expect(
						[
							current.kind,
							current.finalDigest,
							current.hold,
							current.ceiling,
							current.liveFunding()
						],
						s.name
					).to.deep.equal([
						'conversion',
						one.record.finalDigest,
						'stuck',
						4n,
						at.parents[0].outpoint
					]);
					// The view: held, and its head never above the stuck seed.
					const above = storeOf(rows);
					const digest = Buffer.alloc(32, 0x55);
					retainSplice(above, `update/${s.channelId}/5/agreement`, digest);
					retainSplice(
						above,
						`update/${s.channelId}/5/${hex(digest)}/retained`,
						Buffer.of(1)
					);
					const view = readProfileChannel(
						above,
						Buffer.from(s.channelId, 'hex'),
						[]
					)?.view;
					expect([view?.held, view?.head], s.name).to.deep.equal([
						true,
						undefined
					]);
					expect(
						new DualConversionHost(
							storeOf(rows),
							{ feerateMarginPerKw: 250 },
							() => undefined
						).conversionLedger(s.channelId).seed,
						s.name
					).to.equal(4n);
					// Claims and the backup as without the head.
					const bare = storeOf(without(rows, eraKey(s.channelId)));
					const claimed = (store: lightning.LightningStore): unknown =>
						(
							eras.claimEra(
								eras.storeRows(store),
								eras.storeKeys(store),
								s.channelId,
								one.outpoint
							) as eras.ConversionEra
						).finalDigest;
					expect(claimed(storeOf(rows)), s.name).to.equal(claimed(bare));
					expect(assetLightningBackup(storeOf(rows)), s.name).to.deep.equal(
						assetLightningBackup(bare)
					);
				}
				// Row 16, at both seats, and the guards.
				const w = await secondWorld(era, seedOf(era)).catch(() => undefined);
				expect(w, 'a held era verifies no terms').to.equal(undefined);
				for (const s of era.seats)
					expect(
						await outcome(() =>
							loadConversionParent(
								s.p.s.wallet,
								s.store,
								{
									...ctxOf(x.taker.s.store === s.store ? x.taker.s : x.giver.s)
								},
								x.w.terms.units.issuances[0],
								Buffer.from(x.w.parent.root!)
							)
						),
						s.name
					).to.deep.equal(throws(X.held));
				expect(
					await guards(era, (s) => rowsOf(s.store), '4'),
					over
				).to.deep.equal(allRefuse(X.held));
			}
		});
	});
});

/** The engine's `asset-splice` rows of a child's receipt, reserved and released, as E19 stages them. */
const childRows = (
	engine: NonNullable<ReturnType<typeof internals>>,
	channelId: string,
	r: WalletSpliceExitReceipt
): Record<string, unknown>[] => {
	const evidence = {
		minimumDepth: r.minimumDepth,
		...(r.stateNumber === '0' ? {} : { priorDigest: r.priorDigest }),
		channelId,
		finalDigest: r.finalDigest,
		stateNumber: r.stateNumber,
		parent: engine.children!.validateAssetExitBranch(copyJson(r.parent)),
		candidate: engine.children!.validateAssetExitBranch(copyJson(r.candidate))
	};
	const phase = {
		finalDigest: r.finalDigest,
		stateNumber: r.stateNumber,
		evidenceHash: hex(encoding.sha256(Buffer.from(JSON.stringify(evidence))))
	};
	return [
		{ kind: 'exit-proofs', evidence },
		{ kind: 'funding-reserved', localInputs: [], ...phase },
		{ kind: 'funding-released', ...phase, wire: '00' }
	];
};
/** E18's stub of seat `s`'s era: its one asset record, its seed at N, and `rows` as the era's journal. */
const stubOf = (
	s: Seat,
	rows: Record<string, unknown>[] = []
): Record<string, unknown> => {
	const x = partsOf(rowsOf(s.store), s.attempt);
	const record = {
		kind: 'channel-type',
		type: 'asset',
		channelType: '00',
		stateNumber: x.exits.stateNumber,
		funding: x.b.funding,
		parent: {
			txid: x.record.parent.txid,
			outputIndex: x.record.parent.outputIndex
		},
		seed: {
			members: [memberOf(s)],
			feerate: x.b.feeratePerKw,
			nextLocalId: String(IDS[0]),
			nextPeerId: String(IDS[1]),
			htlcs: [],
			digest: hex(
				engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
			)
		}
	};
	return {
		loadFinalOpening: (): object => ({ isInitiator: s.me === 0 }),
		canSpliceDualFundedAssets: true,
		loadFinalChannelTypeRecords: (id: string): unknown[] =>
			id === s.channelId ? [record] : [],
		readAssetSpliceJournal: (): { records: unknown[] } => ({ records: rows }),
		loadAssetEraRows: (): unknown[] => rows
	};
};

describe("E21: the conversion's parent is the engine's member (#2151 T5b4c, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);
	before(function () {
		const engine = internals();
		if (
			!revocable() ||
			!engine?.children?.assetUpdateFundingMembers ||
			!engine.head
		)
			return this.skip();
	});

	/** (a) and (b) of seat `s`'s conversion `x` against `member`, and the evidence's parent exits. */
	const against = (x: Staged, s: Seat, member: Member, name: string): void => {
		const engine = internals()!;
		const receipt = receiptOf(x, s);
		const feerate = (receipt.parent as { feeratePerKw: number }).feeratePerKw;
		// (a) The engine's checkReceipt target, deep.
		expect(copyJson(receipt.parent), name + ' retained').to.deep.equal({
			type: 'asset',
			feeratePerKw: feerate,
			...copyJson(member)
		});
		engine.children!.validateAssetExitBranch(copyJson(receipt.parent));
		// The evidence's parent proofs, as checkEvidence compares them.
		const evidence = evidenceOf(x, s);
		expect(
			[evidence.local.proofs, evidence.remote.proofs],
			name + ' evidence'
		).to.deep.equal([member.localProofs, member.remoteProofs]);
		// (b) Row 16's parent, field for field.
		expect(partFields(parentPart(x, s)), name + ' part').to.deep.equal(
			partOfBranch(member)
		);
	};

	it("at a seed with no era head, in the four role rows at 0 and 4: the record writer's member; and the committed state at a record's seed is the seed digest, 0 included", async () => {
		const engine = internals()!;
		let rows = 0;
		for (const N of ['0', '4'] as const)
			for (const w of [1, 2] as const) {
				const era = await world(w, N);
				const x = await secondOf(era, seedOf(era));
				for (const s of era.seats) {
					against(x, s, memberOf(s), s.name);
					// (c) The seed digest the conversion binds at the seed, N = 0
					// too, where a splice binds none.
					const committed = engine.head!.assetSpliceUpdateHead(
						stubOf(s),
						s.channelId
					).committed;
					expect(committed, s.name).to.deep.include({
						height: N,
						digest: hex(
							engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
						)
					});
					// The feerate checkReceipt's target names: the engine's parent
					// branch takes the committed state's (conversionAssetParent),
					// never the receipt's own.
					expect(
						(receiptOf(x, s).parent as { feeratePerKw: number }).feeratePerKw,
						s.name + ' feerate'
					).to.equal((committed as { feerate?: number } | undefined)?.feerate);
					rows++;
				}
			}
		expect(rows).to.equal(8);
	});

	it("at the seed after an in-era child, at 0 and 4: the child's splice receipt candidate, the member assetUpdateFundingMembers adds at the seed", async () => {
		const engine = internals()!;
		for (const [w, N] of [
			[1, '0'],
			[1, '4'],
			[2, '0'],
			[2, '4']
		] as const) {
			const era = await world(w, N);
			const at = await childAtSeed(era);
			const x = await secondOf(era, at);
			for (const [i, s] of era.seats.entries()) {
				const stub = stubOf(
					s,
					childRows(engine, s.channelId, at.splice.receipts[i])
				);
				const committed = engine.head!.assetSpliceUpdateHead(
					stub,
					s.channelId
				).committed;
				const member = engine.children!.assetUpdateFundingMembers!(
					stub,
					s.channelId,
					committed
				).find(
					(m) => m.fundingTxid + ':' + m.outputIndex === at.parents[0].outpoint
				) as unknown as Member;
				expect(member, s.name).to.not.equal(undefined);
				expect(copyJson(member), s.name).to.deep.equal(
					copyJson(at.splice.receipts[i].candidate)
				);
				against(x, s, member, s.name);
				expect(
					(receiptOf(x, s).parent as { feeratePerKw: number }).feeratePerKw,
					s.name + ' feerate'
				).to.equal((committed as { feerate?: number } | undefined)?.feerate);
			}
		}
	});

	it("above the seed, over the record funding and over a child: the round's member, the receipt each device secured at N", async () => {
		const cases: { era: Era; at: SecondParent; digest: Buffer }[] = [];
		for (const [w, N] of [
			[1, '0'],
			[2, '4']
		] as const) {
			const era = await world(w, N);
			const at = await aboveSeed(era);
			cases.push({ era, at, digest: at.digest });
		}
		{
			const era = await world(2, '4');
			const above = await aboveSeed(era);
			const child = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: above.state,
				priorDigest: above.digest,
				parents: above.parents,
				until: 'adopted'
			});
			cases.push({
				era,
				at: {
					state: above.state,
					parents: child.child,
					opener: child.child[0].balances[0]
				},
				digest: above.digest
			});
		}
		for (const c of cases) {
			const x = await secondOf(c.era, c.at);
			for (const [i, s] of c.era.seats.entries()) {
				const r = loadWalletUpdateReceipt(
					s.store,
					s.channelId,
					hex(c.digest),
					String(c.at.state),
					c.at.parents[i].outpoint
				);
				// Its leaves, decoded from its proofs as the secured source reads
				// them: a round's receipt keeps none of its own. The recoveries'
				// other fields (their HTLC sets, none) are the retained branch's.
				const retained = copyJson(receiptOf(x, s).parent) as unknown as Member;
				const leaves = [r.localProofs, r.remoteProofs].map((p) => {
					const l = tapchannelmsg.decodeCommitment(unhex(p)).auxLeaves;
					const leaf = (
						v: { script: Buffer; leafVersion?: number } | undefined
					): unknown =>
						v ? { script: hex(v.script), leafVersion: v.leafVersion } : null;
					return {
						toLocal: leaf(l.localAuxLeaf),
						toRemote: leaf(l.remoteAuxLeaf)
					};
				});
				// The round's member: the cross-signed member each device
				// secured, its funding, root, proofs, commitments and holders.
				const member: Member = {
					fundingTxid: c.at.parents[i].outpoint.split(':')[0],
					outputIndex: Number(c.at.parents[i].outpoint.split(':')[1]),
					funding: { ...r.funding },
					fundingRoot: r.fundingRoot,
					fundingProofs: hex(unbytes(r.fundingProofs)),
					minimumDepth: r.minimumDepth,
					localCommitment: r.localCommitment,
					remoteCommitment: r.remoteCommitment,
					localProofs: r.localProofs,
					remoteProofs: r.remoteProofs,
					localRecovery: {
						...(retained.localRecovery as object),
						...(leaves[0] as object),
						point: r.localPoint,
						localBalanceMsat: r.localBalanceMsat,
						remoteBalanceMsat: r.remoteBalanceMsat
					},
					remoteRecovery: {
						...(retained.remoteRecovery as object),
						...(leaves[1] as object),
						point: r.remotePoint,
						localBalanceMsat: r.localBalanceMsat,
						remoteBalanceMsat: r.remoteBalanceMsat
					}
				} as unknown as Member;
				against(x, s, member, c.era.name + ' ' + s.name);
			}
		}
	});
});
