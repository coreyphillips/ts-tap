import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { createRequire } from 'module';
import path from 'path';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import {
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	type TapError
} from 'ts-tap';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { lightningStore } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import { seedRequests } from '../src/lightning-conversion-exits';
import {
	storedConversionLocal,
	type ConversionProposal
} from '../src/lightning-conversion-propose';
import { originalDualRecoveryLocator } from '../src/lightning-dual-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	hex,
	pack,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import {
	payoutReceiptBytes,
	readPayoutReceipt
} from '../src/lightning-dual-payout-receipt';
import type {
	WalletSpliceLock,
	WalletSpliceObservation
} from '../src/lightning-dual-splice-adoption';
import type {
	WalletSpliceAuxiliaryExits,
	WalletSpliceExactCommitments,
	WalletSpliceExitReceipt,
	WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import { loadWalletSpliceParent } from '../src/lightning-dual-splice-generation';
import { loadConversionSpliceParent } from '../src/lightning-dual-splice-parent';
import {
	checkCurrent,
	loadSecuredSpliceInventory,
	type SelectWalletSplice,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	spliceKey
} from '../src/lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import { updateOutputs } from '../src/lightning-dual-update-holder';
import { enrolledEra, liveFundings } from '../src/lightning-dual-update-state';
import type {
	MemberEvidence,
	UpdateChange,
	UpdateHolder,
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import {
	openingScripts,
	type AssetOpenPair,
	type IAssetConversionExitReceipt,
	type IAssetConversionHostExitViews,
	type IAssetConversionTerms,
	type IAssetExitBranch,
	type IAssetOpeningPayout,
	type IOpeningCandidate,
	type WalletFundingHop
} from '../src/lightning-engine';
import { readProfileChannel } from '../src/lightning-profile-view';
import type { AssetLightningStartOptions } from '../src/lightning-service';
import {
	confirm,
	staged,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import {
	exitViews,
	holderView,
	openedChannel,
	openerCostSats
} from './lightning-conversion-world';
import { fundingPrivateKey } from './lightning-dual-splice-test-keys';
import { base, bp, view } from './lightning-dual-update-fixture';
import { htlcSigner } from './lightning-dual-update-world';
import { internals } from './lightning-engine-internals';
import { fakeBackend } from './lightning-fakes';

// The views and claims build taproot outputs: this bitcoinjs-lib needs its
// curve when the file runs alone.
initEccLib(ecc);

/*
 * Splices on a converted era (#2151 T5b4b, contract v1.2 section 6). The
 * worlds are T4a2's chain staging confirmed to an asset in both role
 * worlds (world 1, the taker the opener, and world 2, the taker the
 * acceptor, with a giver change), at a seed of 0 and of 4. Over each runs
 * a REAL splice, driven through the host's own splice members on both
 * devices: propose, describe, prepare with its consent, authorize and
 * finalize, the contribution, the exits (at a seed of 0 the state 0
 * members, above it the live ones with their HTLC shares), the funding
 * signature, the candidate mined on the world's chain, then verify,
 * confirm and retract. Each holder view the engine hands is built by the
 * conversion world's own builder: the parent's are the conversion's own
 * candidate views at the seed, the candidate's the same holders over the
 * splice's funding output. Nothing a member builds is written by a case.
 */

const NS = 'dual-conversion/v1/';
const SPLICE = 'dual-splice/v1/';
const eraKey = (channelId: string): string => NS + 'era/' + channelId;
const attemptKey = (attempt: string): string => NS + 'attempt/' + attempt;
const partOf = (attempt: string, part: string): string =>
	attemptKey(attempt) + '/' + part;
const mismatchKey = (finalDigest: string): string =>
	NS + 'seed-mismatch/' + finalDigest;

/** The texts these cases pin, each the host's own. */
const T = {
	held: 'Funding reorganization is awaiting reconciliation',
	mismatch: "Asset conversion seed differs from the engine's first round",
	state: 'Splice parent differs from the current original device state',
	adopted: 'Locally adopted funding differs from the current splice parent',
	noOpening:
		'Splice requires an admitted generation 4 or 5 opening on this device',
	noAdmission: 'Missing original generation four wallet admission',
	noEvidence: 'Missing admitted opening evidence',
	noReceipt: 'No retained splice commitments',
	unknown: 'Unknown secured update',
	plan: 'No admitted opening plan',
	consent: 'Opening consent or key is not held by this wallet',
	outpoint: 'Requested parent differs from the original opening outpoint',
	proofs: 'Missing original funding proofs',
	inventory: 'Incomplete confirmed opening inventory',
	rows: 'Missing live watch-only funding record and history',
	confirmed: 'Confirmed funding proof differs from the admitted opening',
	payout: 'Stored payout differs from the signed opening exit',
	exit: 'Signed opening exit differs from the agreed owner and issuance',
	depth: 'Original funding has insufficient confirmations',
	spent: 'The original funding is already spent',
	regtest: 'Expected the original regtest opening state',
	keys: 'Commitment spend keys or delay differ from channel terms',
	metadata: 'Parent holder metadata differs from the irrevocable update'
};

/** Revocable payouts and a generation 5 era need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
const pair = <V>(v: V[]): [V, V] => [v[0], v[1]];

/** The value given, or the code and text thrown. */
type Outcome = { value: unknown } | { throws: string };
const spoken = (error: unknown): string =>
	`${(error as TapError).code ? (error as TapError).code + ' ' : ''}${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
const outcome = async (run: () => unknown): Promise<Outcome> => {
	try {
		return { value: await run() };
	} catch (error) {
		return { throws: spoken(error) };
	}
};
const syncOutcome = (run: () => unknown): Outcome => {
	try {
		return { value: run() };
	} catch (error) {
		return { throws: spoken(error) };
	}
};
const throws = (text: string): Outcome => ({ throws: text });

/** A store's rows under the namespaces the eras, rounds and claims read, by key. */
type Rows = Record<string, string>;
const rowsOf = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(
			['dual-opening/', 'dual-conversion/', 'dual-splice/', 'tap/'].flatMap(
				(at) => tx.keys(at).map((key): [string, string] => [key, tx.get(key)!])
			)
		)
	);
const edited = (
	rows: Rows,
	key: string,
	change: (row: Record<string, unknown>) => unknown
): Rows => ({
	...rows,
	[key]: JSON.stringify(
		change(JSON.parse(rows[key]) as Record<string, unknown>)
	)
});
const without = (rows: Rows, ...keys: string[]): Rows => {
	const out = { ...rows };
	for (const key of keys) delete out[key];
	return out;
};
/** A store over a fake backend holding `rows`. */
const storeOf = (rows: Rows): lightning.LightningStore => {
	const store = lightningStore(fakeBackend());
	store.transaction((tx) => {
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});
	return store;
};
/** `store`'s rows replaced by `rows`, in one transaction. */
const restore = (store: lightning.LightningStore, rows: Rows): void =>
	store.transaction((tx) => {
		for (const at of ['dual-opening/', 'dual-conversion/', 'dual-splice/'])
			for (const key of tx.keys(at)) if (!(key in rows)) tx.remove(key);
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});

/** The conversion parts of `attempt` in `rows`, decoded here as their writers wrote them. */
interface Parts {
	record: {
		channelId: string;
		isInitiator: boolean;
		isOpener: boolean;
		finalDigest: string;
		parent: { txid: string; outputIndex: number; stateNumber: string };
	};
	/** Initiator first, as the part keeps them. */
	pair: ConversionProposal[];
	terms: IAssetConversionTerms;
	final: {
		transaction: string;
		fundingIndex: number;
		root: string;
		proofs: string;
		proofDigest: string;
	};
	exits: IAssetConversionExitReceipt;
	b: IAssetExitBranch;
	depth: number;
	outpoint: string;
	tx: Transaction;
	assetId: string;
}
const partsOf = (rows: Rows, attempt: string): Parts => {
	const final = JSON.parse(rows[partOf(attempt, 'final')]) as Parts['final'];
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	const exits = JSON.parse(
		rows[partOf(attempt, 'exits')]
	) as IAssetConversionExitReceipt;
	const terms = JSON.parse(
		rows[partOf(attempt, 'terms')]
	) as IAssetConversionTerms;
	return {
		record: JSON.parse(rows[attemptKey(attempt)]) as Parts['record'],
		pair: unpack<string[]>(unbytes(rows[partOf(attempt, 'paired')])).map((p) =>
			unpack<ConversionProposal>(unbytes(p))
		),
		terms,
		final,
		exits,
		b: exits.candidate as IAssetExitBranch,
		depth: unpack<{ minimumDepth: number }>(
			unbytes(rows[partOf(attempt, 'binding')])
		).minimumDepth,
		outpoint: tx.getId() + ':' + final.fundingIndex,
		tx,
		assetId: terms.firstCommitment.units![0].assetId
	};
};

/**
 * The seed digest the engine's record writer computes (FCT:414-442), as
 * T5b3's E12 pins it against the engine's own: the next ids in the
 * channel opener's order.
 */
const engineSeedDigest = (
	rows: Rows,
	attempt: string,
	channelId: string,
	ids: readonly [bigint, bigint]
): Buffer => {
	const x = partsOf(rows, attempt);
	const opener = <V>(local: V, peer: V): [V, V] =>
		x.record.isOpener ? [local, peer] : [peer, local];
	const txid = (raw: string): string => Transaction.fromHex(raw).getId();
	return encoding.taggedHash(
		'beignet/channel-type-seed/v1',
		Buffer.from(
			JSON.stringify([
				channelId,
				x.exits.stateNumber,
				txid(x.b.funding.fundingTxHex),
				x.b.funding.fundingOutputIndex,
				x.b.fundingRoot,
				opener(
					x.b.localRecovery.localBalanceMsat,
					x.b.localRecovery.remoteBalanceMsat
				),
				x.b.feeratePerKw,
				[String(ids[0]), String(ids[1])],
				[],
				opener(txid(x.b.localCommitment), txid(x.b.remoteCommitment))
			])
		)
	);
};
/** The seed's next HTLC ids the engine would carry, by opener index: the opener's 5, the acceptor's 9. */
const IDS: readonly [bigint, bigint] = [5n, 9n];

/** A seat: one device of a staged era, with a funding wallet over its own store and wallet. */
interface Seat {
	name: string;
	p: Party;
	/** The channel opener's index of this device: 0 for the opener. */
	me: number;
	taker: boolean;
	channelId: string;
	peer: string;
	attempt: string;
	wallet: DualFundingWallet;
	store: lightning.LightningStore;
	/** What this side's policy answers the next proposal with. */
	select: Awaited<ReturnType<SelectWalletSplice>>;
	errors: unknown[];
}
const opened: DualFundingWallet[] = [];
after(() => {
	for (const w of opened) w.close();
});
const NO_SPLICE: Seat['select'] = {
	assets: [],
	relativeSatoshis: 0n,
	maximumFeeSats: 0n
};
/** A funding wallet over seat `seat`'s store and its party's wallet, its policy the seat's `select`. */
const walletOf = (seat: Seat): DualFundingWallet => {
	const wallet = new DualFundingWallet(
		seat.p.s.wallet,
		seat.store,
		{
			contribution: (): undefined => undefined,
			selectContribution: async (): Promise<never> => {
				throw Error('Unexpected opening');
			},
			selectSplice: async () => seat.select
		} as unknown as DualFundingPolicy,
		{
			fetchProvenance: async (): Promise<never> => {
				throw Error('Unexpected external history');
			},
			onError: (error: unknown): void => {
				seat.errors.push(error);
			}
		} as AssetLightningStartOptions
	);
	opened.push(wallet);
	return wallet;
};
const seatOf = (x: Staged, p: Party, name: string): Seat => {
	const seat = {
		name: `${name} ${p === x.giver ? 'giver' : 'taker'}`,
		p,
		me: p.s.ctx.isOpener ? 0 : 1,
		taker: p === x.taker,
		channelId: p.s.ctx.channelId,
		peer: p.s.ctx.peer,
		attempt: hex(x.w.attempt),
		store: p.s.store,
		select: NO_SPLICE,
		errors: []
	} as unknown as Seat;
	seat.wallet = walletOf(seat);
	return seat;
};

/** A converted era: a staged world confirmed at both sides, its seats in the channel opener's order. */
interface Era {
	name: string;
	x: Staged;
	N: bigint;
	seats: [Seat, Seat];
}
const eraAt = async (o: {
	name: string;
	N: '0' | '4';
	takerRole: 'opener' | 'acceptor';
	change: boolean;
	attempt: number;
}): Promise<Era> => {
	const x = await staged({
		toAsset: true,
		change: o.change,
		takerRole: o.takerRole,
		attempt: o.attempt,
		parentState: o.N
	});
	for (const p of [x.giver, x.taker]) await confirm(x, p);
	const seats = [x.giver, x.taker]
		.map((p) => seatOf(x, p, o.name))
		.sort((a, b) => a.me - b.me);
	return { name: o.name, x, N: BigInt(o.N), seats: pair(seats) };
};

/** A parent of a splice as the engine hands each device its views, and the exact commitments it retains. */
interface ParentOf {
	funding: WalletSpliceExitViews['parent']['funding'];
	fundingRoot: Buffer;
	local: UpdateHolder;
	remote: UpdateHolder;
	exact: { local: Transaction; remote: Transaction };
	/** Each holder's balances, msat, by the channel opener's index. */
	balances: [bigint, bigint];
	outpoint: string;
	tx: Transaction;
	index: number;
}
/** The record funding's seed member as seat `s`'s parent: the conversion's own candidate views and exact commitments. */
const seedParent = (era: Era, s: Seat): ParentOf => {
	const views: IAssetConversionHostExitViews = exitViews(
		era.x.w,
		s.p.s,
		era.x.f
	);
	const x = partsOf(rowsOf(s.store), s.attempt);
	const c = views.candidate as Extract<
		IAssetConversionHostExitViews['candidate'],
		{ type: 'asset' }
	>;
	const t = era.x.w.terms.firstCommitment.balanceMsat;
	return {
		funding: { ...x.b.funding },
		fundingRoot: Buffer.from(x.b.fundingRoot, 'hex'),
		local: c.local,
		remote: c.remote,
		exact: {
			local: Transaction.fromHex(x.b.localCommitment),
			remote: Transaction.fromHex(x.b.remoteCommitment)
		},
		balances: [BigInt(t.opener), BigInt(t.acceptor)],
		outpoint: x.outpoint,
		tx: x.tx,
		index: x.final.fundingIndex
	};
};

/** A splice of an era over its two seats, as the engine drives it. */
interface SpliceSpec {
	tag: number;
	/** The channel opener's index of the splice's initiator. */
	initiator: number;
	/** Each seat's policy answer, by the channel opener's index. */
	select: (me: number) => Seat['select'];
	stateNumber: bigint;
	priorDigest?: Buffer;
	/** The parent of each seat, by the channel opener's index. */
	parents: [ParentOf, ParentOf];
	/** Where to stop: after the exits are retained, after the funding signatures, or after the adoption. */
	until?: 'prepared' | 'retained' | 'signed' | 'mined' | 'adopted';
}
interface Spliced {
	ctx: [WalletSpliceContext, WalletSpliceContext];
	views: [WalletSpliceExitViews, WalletSpliceExitViews];
	receipts: WalletSpliceExitReceipt[];
	exact: WalletSpliceExactCommitments[];
	candidate: Transaction;
	index: number;
	finalDigest: Buffer;
	funded: { fundingRoot: Buffer; transaction: Buffer }[];
	witnesses: Buffer[][][];
	descriptions: unknown[];
	contributions: bigint[];
	observations: WalletSpliceObservation[];
	/** What each seat's verify answered the engine, and the HTLC share sets above state 0. */
	exits: WalletSpliceAuxiliaryExits[];
	htlcShares?: AssetOpenPair<Buffer>;
	/** The child as each seat's parent of a later splice. */
	child: [ParentOf, ParentOf];
	block?: { hash: string; height: number };
	keys: [number, number];
}
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const lockOf =
	(mode: 'verify' | 'adopt' | 'reconcile') =>
	(o: Omit<WalletSpliceObservation, 'currentLock'>): WalletSpliceLock => ({
		channelId: o.channelId,
		finalDigest: o.finalDigest,
		fundingTxid: o.fundingTxid,
		fundingOutputIndex: o.fundingOutputIndex,
		...(mode !== 'verify' && {
			localBlockHash: o.blockHash,
			peerFundingTxid: o.fundingTxid
		}),
		adopted: mode !== 'verify',
		needsReconciliation: mode === 'reconcile'
	});
const observed = (
	o: Omit<WalletSpliceObservation, 'currentLock'>,
	mode: 'verify' | 'adopt' | 'reconcile'
): WalletSpliceObservation => ({ ...o, currentLock: () => lockOf(mode)(o) });

/** A role's carrier in every commitment of the era: the opener pays the fee and anchors. */
const carrier = (era: Era, msat: bigint, opener: boolean): number =>
	Number(msat / 1000n) -
	(opener
		? openerCostSats(era.x.w.terms.firstCommitment.commitmentFeeratePerKw)
		: 0);

/**
 * The splice `o` over `era`, through every member on both seats, in the
 * engine's order: both proposals, both descriptions, both plans through
 * finalize, both contributions, both exit shares (with both HTLC share
 * sets above state 0), both verifications and both retains, then both
 * funding signatures; then the candidate mined at its depth, and both
 * devices' verify and confirm.
 */
const spliceOf = async (era: Era, o: SpliceSpec): Promise<Spliced> => {
	const seats = era.seats;
	for (const s of seats) s.select = o.select(s.me);
	const attempt = Buffer.alloc(32, o.tag);
	const ctx = seats.map((s): WalletSpliceContext => {
		const parent: WalletSpliceParentView = {
			oldOutpoint: {
				hash: Buffer.from(
					o.parents[s.me].outpoint.split(':')[0],
					'hex'
				).reverse(),
				index: Number(o.parents[s.me].outpoint.split(':')[1])
			},
			stateNumber: o.stateNumber,
			walletGeneration: 5,
			...(o.priorDigest && { priorDigest: Buffer.from(o.priorDigest) })
		};
		return {
			...parent,
			channelId: s.channelId,
			peer: s.peer,
			attempt: Buffer.from(attempt),
			isInitiator: s.me === o.initiator,
			currentParent: (): WalletSpliceParentView => parent
		};
	});
	const order = <V>(byOpener: V[]): AssetOpenPair<V> =>
		o.initiator === 0 ? [byOpener[0], byOpener[1]] : [byOpener[1], byOpener[0]];
	const both = async <V>(run: (i: number) => Promise<V>): Promise<V[]> =>
		Promise.all([0, 1].map(run));
	const raw = order(await both((i) => seats[i].wallet.proposeSplice(ctx[i])));
	const keys: [number, number] = [
		150 + 2 * (o.tag % 40),
		151 + 2 * (o.tag % 40)
	];
	const bitcoin = {
		fundingKeys: order(keys.map(pub)),
		lockTime: 0,
		minimumDepth: 2,
		maxAcceptedHtlcs: pair([8, 8])
	};
	const descriptions = await both((i) =>
		seats[i].wallet.describeSplice(ctx[i], raw, bitcoin)
	);
	const layout = Buffer.alloc(32, o.tag + 1),
		finalDigest = Buffer.alloc(32, o.tag + 2);
	const plans = await both((i) =>
		seats[i].wallet.prepareSplice(ctx[i], raw, bitcoin, layout)
	);
	const consent = order(await both((i) => plans[i].consent()));
	const auth = order(await both((i) => plans[i].authorize(consent)));
	const funded = await both((i) => plans[i].finalize(consent, auth));
	const contributions = [0, 1].map((i) =>
		seats[i].wallet.spliceContribution(ctx[i])
	);
	const candidate = Transaction.fromBuffer(funded[0].transaction);
	const index = readSpliceRecord<{ fundingIndex: number }>(
		seats[0].store,
		spliceKey(attempt) + 'final'
	).fundingIndex;
	// Each side's Bitcoin delta in msat, by the channel opener's index.
	const delta = [0, 1].map((me) => o.select(me).relativeSatoshis * 1000n) as [
		bigint,
		bigint
	];
	const views = seats.map((s): WalletSpliceExitViews => {
		const parent = o.parents[s.me];
		const b = parent.balances.map((m, i) => m + delta[i]) as [bigint, bigint];
		const holder = (h: number): UpdateHolder =>
			holderView({
				me: s.me,
				holder: h,
				n: Number(o.stateNumber),
				funding: candidate,
				index,
				values: [carrier(era, b[h], h === 0), carrier(era, b[1 - h], h === 1)],
				balances: { local: b[s.me], remote: b[1 - s.me] },
				point: (h === s.me ? parent.local : parent.remote).point
			});
		const payments = [bp(0).paymentBasepoint, bp(1).paymentBasepoint];
		return {
			parent: {
				funding: { ...parent.funding },
				fundingRoot: Buffer.from(parent.fundingRoot),
				local: parent.local,
				remote: parent.remote
			},
			candidate: {
				funding: {
					fundingTxHex: candidate.toHex(),
					fundingOutputIndex: index,
					localFundingKeyIndex: 2,
					localFundingPubkey: hex(pub(keys[s.me])),
					remoteFundingPubkey: hex(pub(keys[1 - s.me]))
				},
				fundingRoot: Buffer.from(funded[s.me].fundingRoot),
				local: holder(s.me),
				remote: holder(1 - s.me)
			},
			finalDigest,
			layoutDigest: layout,
			terms: exitViews(era.x.w, s.p.s, era.x.f).terms,
			originalInitiator: s.me === 0,
			paymentBasepoints: order(payments),
			fundingFeeratePerkw: 250
		} as WalletSpliceExitViews;
	});
	if (o.until === 'prepared')
		return {
			ctx: pair(ctx),
			views: pair(views),
			receipts: [],
			exact: [],
			candidate,
			index,
			finalDigest,
			funded,
			witnesses: [],
			descriptions,
			contributions,
			observations: [],
			exits: [],
			child: [] as unknown as [ParentOf, ParentOf],
			keys
		};
	const joints = order(
		await both((i) => seats[i].wallet.signSpliceExits(ctx[i], views[i]))
	);
	const children =
		o.stateNumber > 0n
			? order(
					await both((i) =>
						seats[i].wallet.signSpliceExitHtlcs(
							ctx[i],
							views[i],
							joints,
							htlcSigner(i, candidate.getId() + ':' + index)
						)
					)
				)
			: undefined;
	const exits = await both((i) =>
		seats[i].wallet.verifySpliceExits(ctx[i], views[i], joints, children)
	);
	const exact = seats.map((s, i): WalletSpliceExactCommitments => {
		const signed = (side: 'local' | 'remote'): Transaction => {
			const t = Transaction.fromHex(views[i].candidate[side].tx.toHex());
			const c = tapchannelmsg.decodeCommitment(
				unhex(exits[i].candidate[side].proofs)
			);
			t.outs = (c.localAssets[0] ?? c.remoteAssets[0]).proof.anchorTx.txOut.map(
				(out) => ({
					value: Number(out.value),
					script: Buffer.from(out.pkScript)
				})
			);
			if (side === 'local')
				t.setWitness(0, [
					Buffer.from(
						ecc.signSchnorr(
							t.hashForWitnessV1(
								0,
								[candidate.outs[index].script],
								[candidate.outs[index].value],
								0
							),
							fundingPrivateKey(keys, funded[0].fundingRoot)
						)
					)
				]);
			return t;
		};
		return {
			parent: {
				local: Transaction.fromBuffer(o.parents[s.me].exact.local.toBuffer()),
				remote: Transaction.fromBuffer(o.parents[s.me].exact.remote.toBuffer())
			},
			candidate: { local: signed('local'), remote: signed('remote') }
		};
	});
	const receipts = await both((i) =>
		seats[i].wallet.retainSpliceExits(ctx[i], views[i], exact[i])
	);
	const child = seats.map((s, i): ParentOf => ({
		funding: { ...views[i].candidate.funding },
		fundingRoot: Buffer.from(funded[0].fundingRoot),
		local: views[i].candidate.local as UpdateHolder,
		remote: views[i].candidate.remote as UpdateHolder,
		exact: exact[i].candidate,
		balances: o.parents[s.me].balances.map((m, n) => m + delta[n]) as [
			bigint,
			bigint
		],
		outpoint: candidate.getId() + ':' + index,
		tx: candidate,
		index
	})) as [ParentOf, ParentOf];
	const result: Spliced = {
		ctx: pair(ctx),
		views: pair(views),
		receipts,
		exact,
		candidate,
		index,
		finalDigest,
		funded,
		witnesses: [],
		descriptions,
		contributions,
		observations: [],
		exits,
		...(children && { htlcShares: children }),
		child,
		keys
	};
	if (o.until === 'retained') return result;
	// Each input's previous output, and each seat's own inputs.
	const prevOf = (
		vin: Transaction['ins'][number]
	): Transaction['outs'][number] => {
		const at = display(vin.hash) + ':' + vin.index;
		if (at === o.parents[0].outpoint) return o.parents[0].tx.outs[vin.index];
		for (const proposal of [0, 1].map((i) =>
			unpack<{ inputs: ConversionProposal['inputs'] }>(raw0(i))
		))
			for (const input of proposal.inputs) {
				const tx = Transaction.fromBuffer(unbytes(input.prevTx));
				if (tx.getHash().equals(vin.hash)) return tx.outs[vin.index];
			}
		throw Error('an input of no proposal');
	};
	const raw0 = (i: number): Buffer => raw[i];
	const prevouts = {
		scripts: candidate.ins.map((vin) => Buffer.from(prevOf(vin).script)),
		values: candidate.ins.map((vin) => BigInt(prevOf(vin).value))
	};
	const owned = (s: Seat): number[] => {
		const mine = unpack<{ inputs: ConversionProposal['inputs'] }>(
			raw[s.me === o.initiator ? 0 : 1]
		).inputs.map((input) => {
			const tx = Transaction.fromBuffer(unbytes(input.prevTx));
			return display(tx.getHash()) + ':' + input.vout;
		});
		return candidate.ins.flatMap((vin, n) =>
			mine.includes(display(vin.hash) + ':' + vin.index) ? [n] : []
		);
	};
	result.witnesses = await both((i) =>
		seats[i].wallet.signSpliceFunding(
			ctx[i],
			finalDigest,
			candidate,
			owned(seats[i]),
			prevouts
		)
	);
	if (o.until === 'signed') return result;
	await mineOf(era, result);
	if (o.until === 'mined') return result;
	await adoptOf(era, result);
	return result;
};
/** `result`'s candidate mined at its depth on the era's chain, read unspent by both seats' chains, and its observations. */
const mineOf = async (era: Era, result: Spliced): Promise<void> => {
	const { candidate, index, finalDigest } = result;
	const seats = era.seats;
	const msg = proof.decodeTx(candidate.toBuffer());
	await era.x.env.wallet.broadcast(msg);
	const mined = await era.x.env.chain.waitForConfirmation(msg, 2);
	result.block = {
		hash: display(proof.blockHash(mined.header)),
		height: mined.height
	};
	for (const s of seats) {
		const chain = s.p.s.wallet.chain;
		const before = chain.isAnchorUnspent.bind(chain);
		chain.isAnchorUnspent = async (op, script): Promise<boolean> =>
			op.hash.equals(candidate.getHash())
				? !!candidate.outs[op.index]?.script.equals(script)
				: before(op, script);
	}
	result.observations = seats.map((s) => ({
		channelId: s.channelId,
		finalDigest: hex(finalDigest),
		fundingTxid: candidate.getId(),
		fundingOutputIndex: index,
		blockHash: result.block!.hash,
		blockHeight: result.block!.height,
		currentLock: (): WalletSpliceLock | undefined => undefined
	}));
};
/** Both seats' verify and confirm of `result`'s mined candidate, as the engine's lock asks them. */
const adoptOf = async (era: Era, result: Spliced): Promise<void> => {
	for (const [i, s] of era.seats.entries()) {
		await s.wallet.verifySpliceFunding(
			observed(result.observations[i], 'verify')
		);
		await s.wallet.confirmSpliceFunding(
			observed(result.observations[i], 'adopt')
		);
	}
};

/** The staged worlds' attempt bytes no other file's worlds take, so each candidate is its own transaction on the shared chain. */
const ATTEMPTS = [
	0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x23,
	0x24, 0x25, 0x26, 0x27, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x32, 0x33,
	0x36, 0x37, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x42, 0x44, 0x45,
	0x46, 0x47, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x56, 0x57, 0x59, 0x5a, 0x5b,
	0x5c, 0x5d, 0x5e, 0x5f, 0x6b, 0x6c, 0x6d, 0x6e, 0x6f, 0x72, 0x73, 0x75, 0x76,
	0x77, 0x79, 0x7a, 0x7b, 0x7c, 0x7d, 0x7e, 0x7f, 0x83, 0x85, 0x86, 0x87, 0x8c,
	0x8d, 0x8e, 0x8f
];
let attempts = 0;
let tags = 0;
/** The next splice's tag: its attempt byte, and the next two its layout and final digest. */
const nextTag = (): number => 3 + 3 * tags++;
/** A fresh converted era: world 1 (the taker the opener) or world 2 (the taker the acceptor, with a giver change), at a seed of 0 or 4. */
const world = (w: 1 | 2, N: '0' | '4'): Promise<Era> => {
	const attempt = ATTEMPTS[attempts++];
	if (attempt === undefined) throw Error('no attempt byte left');
	return eraAt({
		name: `world ${w} at a seed of ${N}`,
		N,
		takerRole: w === 1 ? 'opener' : 'acceptor',
		change: w === 2,
		attempt
	});
};
const taker = (era: Era): Seat => era.seats.find((s) => s.taker)!;
const giver = (era: Era): Seat => era.seats.find((s) => !s.taker)!;
/** The era's seed digest the engine binds a splice at N >= 1 to, with the seed ids 5 and 9; none at a seed of 0. */
const seedDigest = (era: Era): Buffer | undefined => {
	const s = era.seats[0];
	return era.N > 0n
		? engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
		: undefined;
};
/** The era's one issuance. */
const issuanceOf = (era: Era): Buffer =>
	Buffer.from(
		partsOf(rowsOf(era.seats[0].store), era.seats[0].attempt).assetId,
		'hex'
	);
/** A splice out: the taker withdraws `units` and 1,250 sats, its peer adds nothing. */
const spliceOut =
	(era: Era, units = 10n) =>
	(me: number): Seat['select'] =>
		me === taker(era).me
			? {
					assets: [{ assetId: issuanceOf(era), delta: -units }],
					relativeSatoshis: -1250n,
					maximumFeeSats: 250n
				}
			: NO_SPLICE;
/** A splice in: the giver brings its whole change coin in, its anchor's sats less the fee. */
const spliceIn =
	(era: Era, units: bigint) =>
	(me: number): Seat['select'] =>
		me === giver(era).me
			? {
					assets: [{ assetId: issuanceOf(era), delta: units }],
					relativeSatoshis: 750n,
					maximumFeeSats: 250n
				}
			: NO_SPLICE;
/** The giver's change coin of world 2, as its wallet holds it after the confirm. */
const changeCoin = async (era: Era): Promise<tapgarden.OwnedAssetRecord> => {
	const g = giver(era);
	const x = partsOf(rowsOf(g.store), g.attempt);
	const coins = (await g.p.s.wallet.stores.assets.listAssets()).filter(
		(r) =>
			!r.watchOnly &&
			!r.spent &&
			!r.spentExternally &&
			r.assetId === x.assetId &&
			r.anchorOutPoint.startsWith(x.tx.getId() + ':')
	);
	expect(coins.length, era.name + ' change coin').to.equal(1);
	return coins[0];
};
/** Both seeds' parents: the record funding's seed member at each seat. */
const seedParents = (era: Era): [ParentOf, ParentOf] => [
	seedParent(era, era.seats[0]),
	seedParent(era, era.seats[1])
];
/** A splice context of seat `s` over `parent` at `state`, the splice's initiator by `initiator`. */
const contextOf = (
	s: Seat,
	parent: string,
	state: bigint,
	prior: Buffer | undefined,
	attempt: number,
	initiator = 0
): WalletSpliceContext => {
	const [txid, index] = parent.split(':');
	const live: WalletSpliceParentView = {
		oldOutpoint: {
			hash: Buffer.from(txid, 'hex').reverse(),
			index: Number(index)
		},
		stateNumber: state,
		walletGeneration: 5,
		...(prior && { priorDigest: Buffer.from(prior) })
	};
	return {
		...live,
		channelId: s.channelId,
		peer: s.peer,
		attempt: Buffer.alloc(32, attempt),
		isInitiator: s.me === initiator,
		currentParent: (): WalletSpliceParentView => live
	};
};
/** Seat `s` over a store holding `rows`, its wallet the seat's party's own. */
const copyOf = (s: Seat, rows: Rows): Seat => {
	const copy = {
		...s,
		store: storeOf(rows),
		select: NO_SPLICE,
		errors: []
	} as Seat;
	copy.wallet = walletOf(copy);
	return copy;
};

/** An era funding as its rounds' members name it: the record funding, or an adopted child. */
interface EraFunding {
	tx: Transaction;
	index: number;
	outpoint: string;
	root: Buffer;
	proofs: Buffer;
	/** Its funding key bytes by the channel opener's index, and this side's key index. */
	keys: [number, number];
	keyIndex: number;
}
/** The conversion candidate's funding keys by opening role: the opener's pub(63), the acceptor's pub(64). */
const CANDIDATE: [number, number] = [63, 64];
const recordFunding = (era: Era): EraFunding => {
	const x = partsOf(rowsOf(era.seats[0].store), era.seats[0].attempt);
	return {
		tx: x.tx,
		index: x.final.fundingIndex,
		outpoint: x.outpoint,
		root: Buffer.from(x.final.root, 'hex'),
		proofs: unbytes(x.final.proofs),
		keys: CANDIDATE,
		keyIndex: 9
	};
};
const childFunding = (era: Era, c: Spliced): EraFunding => ({
	tx: c.candidate,
	index: c.index,
	outpoint: c.candidate.getId() + ':' + c.index,
	root: Buffer.from(c.funded[0].fundingRoot),
	proofs: unbytes(
		readSpliceRecord<{ proofs: string }>(
			era.seats[0].store,
			spliceKey(c.ctx[0].attempt) + 'final'
		).proofs
	),
	keys: c.keys,
	keyIndex: 2
});

/** An HTLC of the era by its offerer's opener index, as device `me` names it. */
interface Logical {
	offerer: number;
	id: bigint;
	units: bigint;
	preimage: Buffer;
}
const htlcOf = (l: Logical, me: number, assetId: string): UpdateHtlc => ({
	id: l.id,
	offeredBy: l.offerer === me ? 'local' : 'peer',
	amountMsat: 2_000_000n,
	paymentHash: encoding.sha256(l.preimage),
	cltvExpiry: 180 + l.offerer,
	allocations: l.units ? [{ assetId, units: l.units }] : []
});
const addOf = (l: Logical, me: number, assetId: string): UpdateChange => ({
	kind: 'add',
	htlc: htlcOf(l, me, assetId)
});
const fulfilOf = (l: Logical, me: number): UpdateChange => ({
	kind: 'fulfill',
	offeredBy: l.offerer === me ? 'local' : 'peer',
	id: l.id,
	preimage: l.preimage
});
/** A round of the era: its height and digests, and its changes and live HTLCs by opener index. */
interface RoundSpec {
	state: bigint;
	digest: Buffer;
	priorDigest?: Buffer;
	changes: (me: number) => UpdateChange[];
	htlcs: (me: number) => UpdateHtlc[];
}
const sha = (text: string): Buffer =>
	encoding.sha256(Buffer.from(text, 'utf8'));
/**
 * Seat `s`'s round over `f`, as T5b3's world runs it: the member from the
 * funding, its keys by opener index, the channel's basepoints by opener
 * index, generation 5 and the opener role, and each holder's view from
 * the update world's builder over the funding's own output.
 */
const eraRound = (s: Seat, f: EraFunding, o: RoundSpec): UpdateRound => {
	const htlcs = o.htlcs(s.me);
	return {
		channelId: s.channelId,
		walletGeneration: 5,
		localIsInitiator: s.me === 0,
		stateNumber: o.state,
		digest: o.digest,
		priorDigest: o.priorDigest,
		changes: o.changes(s.me),
		terms: {
			localBasepoints: base(s.me),
			remoteBasepoints: base(1 - s.me),
			commitmentFeeratePerKw: 250,
			localToSelfDelay: 12,
			localDustLimitSatoshis: 546,
			remoteDustLimitSatoshis: 546,
			remoteToSelfDelay: 12
		},
		members: [
			{
				outpoint: f.outpoint,
				funding: {
					fundingTxHex: f.tx.toHex(),
					fundingOutputIndex: f.index,
					localFundingPubkey: hex(pub(f.keys[s.me])),
					remoteFundingPubkey: hex(pub(f.keys[1 - s.me])),
					localFundingKeyIndex: f.keyIndex
				},
				fundingRoot: f.root,
				fundingProofs: f.proofs,
				local: view(s.me, s.me, Number(o.state), f.tx, htlcs, 15000, f.index),
				remote: view(
					s.me,
					1 - s.me,
					Number(o.state),
					f.tx,
					htlcs,
					15000,
					f.index
				)
			}
		]
	};
};
/** The commitment of `side` a member's evidence proves, the local one signed over the funding. */
const eraExact = (
	f: EraFunding,
	m: UpdateRound['members'][number],
	side: 'local' | 'remote',
	evidence: MemberEvidence['local']
): Transaction => {
	const v = Transaction.fromHex(m[side].tx.toHex());
	const c = tapchannelmsg.decodeCommitment(evidence.proofs);
	const anchor = (c.localAssets[0] ?? c.remoteAssets[0]).proof.anchorTx;
	v.outs = anchor.txOut.map((out) => ({
		script: Buffer.from(out.pkScript),
		value: Number(out.value)
	}));
	if (side === 'local') {
		const prev = f.tx.outs[f.index];
		v.setWitness(0, [
			Buffer.from(
				ecc.signSchnorr(
					v.hashForWitnessV1(0, [prev.script], [prev.value], 0),
					fundingPrivateKey(f.keys, f.root)
				)
			)
		]);
	}
	return v;
};
/** What a round left at each seat, by opener index. */
interface Ran {
	rounds: UpdateRound[];
	exact: { local: Transaction; remote: Transaction }[];
}
/** One round over `f` at both seats: each side's check, both view signatures, HTLC signatures and verification, then each side's peer view and its own secured. */
const runEraRound = async (
	era: Era,
	f: EraFunding,
	o: RoundSpec
): Promise<Ran> => {
	const at = era.seats;
	const rounds = at.map((s) => eraRound(s, f, o));
	for (const [i, s] of at.entries()) s.wallet.checkAssetUpdate(rounds[i]);
	const shares = (await Promise.all(
		at.map((s, i) => s.wallet.signAssetUpdateViews(rounds[i]))
	)) as [Buffer, Buffer];
	const children = (await Promise.all(
		at.map((s, i) =>
			s.wallet.signAssetUpdateHtlcs(
				rounds[i],
				shares,
				htlcSigner(s.me, f.outpoint)
			)
		)
	)) as [Buffer, Buffer];
	const verified = await Promise.all(
		at.map((s, i) =>
			s.wallet.verifyAssetUpdateViews(rounds[i], shares, children)
		)
	);
	const exact: Ran['exact'] = [];
	for (const [i, s] of at.entries()) {
		const m = rounds[i].members[0],
			e = verified[i][0];
		const remote = eraExact(f, m, 'remote', e.remote);
		const local = eraExact(f, m, 'local', e.local);
		exact.push({ local, remote });
		await s.wallet.retainAssetUpdatePeerViews(rounds[i], [
			{ outpoint: f.outpoint, remote, remoteEvidence: e.remote }
		]);
		await s.wallet.retainAssetUpdateViews(rounds[i], [
			{
				outpoint: f.outpoint,
				local,
				remote,
				localEvidence: e.local,
				remoteEvidence: e.remote
			}
		]);
	}
	return { rounds, exact };
};
/** A round's member at seat `s` as the parent of a splice over it: its views and exact commitments. */
const roundParent = (s: Seat, f: EraFunding, ran: Ran): ParentOf => {
	const m = ran.rounds[s.me].members[0];
	return {
		funding: { ...m.funding },
		fundingRoot: Buffer.from(m.fundingRoot),
		local: m.local,
		remote: m.remote,
		exact: ran.exact[s.me],
		balances: [
			s.me === 0 ? m.local.localBalanceMsat : m.local.remoteBalanceMsat,
			s.me === 0 ? m.local.remoteBalanceMsat : m.local.localBalanceMsat
		],
		outpoint: f.outpoint,
		tx: f.tx,
		index: f.index
	};
};
/**
 * The taker pays A (70 units, its seed id) at N + 1 and A is fulfilled at
 * N + 2, so the giver holds units above the seed: the era's first two
 * rounds over `f`, the first binding the engine's seed digest.
 */
const paidRounds = async (
	era: Era,
	f: EraFunding,
	tag: string
): Promise<{ last: Ran; digest: Buffer; state: bigint }> => {
	const t = taker(era).me;
	const assetId = hex(issuanceOf(era));
	const A: Logical = {
		offerer: t,
		id: IDS[t],
		units: 70n,
		preimage: sha(tag + ' A')
	};
	const N = era.N;
	const s1 = sha(`${tag} round ${N + 1n}`),
		s2 = sha(`${tag} round ${N + 2n}`);
	const seed = engineSeedDigest(
		rowsOf(era.seats[0].store),
		era.seats[0].attempt,
		era.seats[0].channelId,
		IDS
	);
	await runEraRound(era, f, {
		state: N + 1n,
		digest: s1,
		priorDigest: seed,
		changes: (me) => [addOf(A, me, assetId)],
		htlcs: (me) => [htlcOf(A, me, assetId)]
	});
	const last = await runEraRound(era, f, {
		state: N + 2n,
		digest: s2,
		priorDigest: s1,
		changes: (me) => [fulfilOf(A, me)],
		htlcs: () => []
	});
	return { last, digest: s2, state: N + 2n };
};

/**
 * A seat's seed member CORRUPTED as a store fault would leave it, for the
 * delayed-key pins: its two exits rebuilt by the conversion's own request
 * builder (`seedRequests`) with the delayed payout at `wrong` in place of
 * the seed's N, co-signed by both sides' fresh joint keys, and its
 * commitments completed from them, so the commitments, proofs, leaves and
 * signatures all agree and only the to_local script keys are not the
 * delayed payout at the seed. Written over `exit-evidence` and the `exits`
 * receipt, as each part's writer encodes it. With `payout`, the seat's own
 * payout key in the pair is that key instead, so its outputs on both
 * commitments, the plain one on the peer's included, are locked to it.
 */
const corruptSeed = async (
	era: Era,
	s: Seat,
	wrong: string,
	payout?: string
): Promise<void> => {
	const peer = era.seats[1 - s.me];
	const rows = rowsOf(s.store);
	const x = partsOf(rows, s.attempt);
	const at = x.record.isInitiator ? 0 : 1;
	const paired = x.pair.map((p, i) =>
		i === at && payout !== undefined ? { ...p, payoutKey: payout } : p
	);
	const views = exitViews(era.x.w, s.p.s, era.x.f);
	const plan = (seat: Seat): ReturnType<typeof storedConversionLocal> =>
		seat.store.transaction((tx) => storedConversionLocal(tx, seat.attempt));
	const own = plan(s),
		theirs = plan(peer);
	const c = views.candidate as Extract<
		IAssetConversionHostExitViews['candidate'],
		{ type: 'asset' }
	>;
	const requests = seedRequests(
		{
			final: x.final,
			pair: [paired[0], paired[1]],
			terms: x.terms,
			binding: { minimumDepth: x.depth },
			local: { joint: own.joint }
		},
		{
			channelId: s.channelId,
			isInitiator: x.record.isInitiator,
			isOpener: x.record.isOpener,
			stateNumber: wrong
		},
		{
			finalDigest: views.finalDigest,
			terms: views.terms,
			funding: c.funding,
			local: c.local,
			remote: c.remote
		}
	);
	const leaf = (
		l: { script: Buffer; leafVersion?: number } | undefined
	): { script: string; leafVersion?: number } | null =>
		l ? { script: hex(l.script), leafVersion: l.leafVersion } : null;
	const exits: Record<
		'local' | 'remote',
		{
			toLocal: ReturnType<typeof leaf>;
			toRemote: ReturnType<typeof leaf>;
			proofs: string;
		}
	> = {} as never;
	const exact: Record<'local' | 'remote', Transaction> = {} as never;
	for (const side of ['local', 'remote'] as const) {
		const r = requests[side];
		const digests = tapchannel.jointCommitmentDigests(r.req);
		const joint = [];
		for (const { assetId, sigHash } of digests)
			joint.push({
				assetId,
				firstSignature: await s.p.s.wallet.keys.signVirtualTx({
					key: tapgarden.keyFromRecord(own.joint),
					sigHash
				}),
				secondSignature: await peer.p.s.wallet.keys.signVirtualTx({
					key: tapgarden.keyFromRecord(theirs.joint),
					sigHash
				})
			});
		const { evidence } = updateOutputs(
			r,
			tapchannel.completeJointCommitment(r.req, joint)
		);
		exits[side] = {
			toLocal: leaf(evidence.toLocal),
			toRemote: leaf(evidence.toRemote),
			proofs: hex(evidence.proofs)
		};
		const t = Transaction.fromHex(c[side].tx.toHex());
		const decoded = tapchannelmsg.decodeCommitment(evidence.proofs);
		t.outs = (
			decoded.localAssets[0] ?? decoded.remoteAssets[0]
		).proof.anchorTx.txOut.map((out) => ({
			script: Buffer.from(out.pkScript),
			value: Number(out.value)
		}));
		if (side === 'local') {
			const prev = x.tx.outs[x.final.fundingIndex];
			t.setWitness(0, [
				Buffer.from(
					ecc.signSchnorr(
						t.hashForWitnessV1(0, [prev.script], [prev.value], 0),
						fundingPrivateKey(CANDIDATE, Buffer.from(x.final.root, 'hex'))
					)
				)
			]);
		}
		exact[side] = t;
	}
	const evidenceKey = partOf(s.attempt, 'exit-evidence');
	const part = unpack<{
		shares: [string, string];
		evidence: { parent: null; candidate: Record<string, unknown> };
	}>(unbytes(rows[evidenceKey]));
	part.evidence.candidate = {
		local: {
			toLocal: exits.local.toLocal ?? undefined,
			toRemote: exits.local.toRemote ?? undefined,
			proofs: exits.local.proofs
		},
		remote: {
			toLocal: exits.remote.toLocal ?? undefined,
			toRemote: exits.remote.toRemote ?? undefined,
			proofs: exits.remote.proofs
		}
	};
	const receipt = copyJson(x.exits) as IAssetConversionExitReceipt & {
		candidate: IAssetExitBranch;
	};
	receipt.candidate.localProofs = exits.local.proofs;
	receipt.candidate.remoteProofs = exits.remote.proofs;
	receipt.candidate.localCommitment = exact.local.toHex();
	receipt.candidate.remoteCommitment = exact.remote.toHex();
	receipt.candidate.localRecovery.toLocal = exits.local.toLocal;
	receipt.candidate.localRecovery.toRemote = exits.local.toRemote;
	receipt.candidate.remoteRecovery.toLocal = exits.remote.toLocal;
	receipt.candidate.remoteRecovery.toRemote = exits.remote.toRemote;
	s.store.transaction((tx) => {
		tx.put(evidenceKey, bytes(pack(part)));
		tx.put(partOf(s.attempt, 'exits'), JSON.stringify(receipt));
	});
};

/** Every share a splice attempt's exits retained under its prefix, by key. */
const sharesOf = (s: Seat, tag: number): string[] =>
	s.store.transaction((tx) =>
		tx
			.keys(SPLICE + spliceKey(Buffer.alloc(32, tag)))
			.filter((k) =>
				/(exit-shares|live-exits\/(local|local-htlcs|partials))$/.test(k)
			)
	);

/** A conversion era's own splice head row in `rows`, or undefined. */
const headOf = (
	rows: Rows,
	era: Era
): { outpoint: string; reconciling: boolean } | undefined => {
	const s = era.seats[0];
	const x = partsOf(rows, s.attempt);
	const raw = rows[eras.eraSpliceHeadKey(s.channelId, x.record.finalDigest)];
	return raw === undefined
		? undefined
		: unpack<{ outpoint: string; reconciling: boolean }>(
				unbytes(JSON.parse(raw) as string)
			);
};
/** Era 0's splice head row of `channelId` in `rows`, which no conversion era writes. */
const activeOf = (rows: Rows, channelId: string): string | undefined =>
	rows[SPLICE + 'active/' + channelId];
/** The era of seat `s` as the splice sites read it. */
const conversionOf = (s: Seat): eras.ConversionEra =>
	eras.readAssetEra(eras.storeRows(s.store), s.channelId) as eras.ConversionEra;

/** The three holds no head names, written on the era's own record as each hold's writer keeps it. */
const holdsOf = (era: Era, s: Seat): { name: string; rows: Rows }[] => {
	const rows = rowsOf(s.store);
	const x = partsOf(rows, s.attempt);
	const revert = (extra: Record<string, unknown>): string =>
		JSON.stringify({
			version: 1,
			finalDigest: x.record.finalDigest,
			attempt: s.attempt,
			channelId: s.channelId,
			peer: s.peer,
			direction: 'to-asset',
			fundingTxid: x.tx.getId(),
			fundingOutputIndex: x.final.fundingIndex,
			conflictTxid: 'c0'.repeat(32),
			conflictHeight: 1,
			inputIndex: 0,
			localInput: s.taker,
			record: 'present',
			...extra
		});
	return [
		{
			name: 'a retraction before the confirm',
			rows: {
				...rows,
				[NS + 'digest/' + x.record.finalDigest]: JSON.stringify({
					version: 1,
					status: 'retracted',
					from: 'confirmed',
					blockHash: era.x.block.hash,
					blockHeight: era.x.block.height,
					imports: [],
					spends: []
				})
			}
		},
		{
			name: 'a stuck revert before the confirm',
			rows: {
				...rows,
				[NS + 'revert/' + x.record.finalDigest]: revert({ cause: 'stuck' })
			}
		},
		{
			name: 'a late settle',
			rows: {
				...rows,
				[NS + 'revert/' + x.record.finalDigest]: revert({
					cause: 'conflict',
					settle: {
						status: 'settled',
						blockHash: era.x.block.hash,
						blockHeight: era.x.block.height,
						imports: [],
						spends: [],
						quarantined: []
					}
				})
			}
		}
	];
};

describe('splices on a converted era (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	describe('SP1: the splice era', () => {
		it("an opening's splice sites are unchanged: checkCurrent, the opening's loader and the gate answer the opening as before", async () => {
			const channel = await openedChannel();
			const device = await channel.device(0, 5);
			await device.importConfirmed();
			const opening = eras.assetEra(device.store, channel.attempt);
			expect(opening?.kind).to.equal('opening');
			const parent: WalletSpliceParentView = {
				oldOutpoint: device.query.oldOutpoint,
				stateNumber: 0n,
				walletGeneration: 5
			};
			const ctx: WalletSpliceContext = {
				...device.query,
				...parent,
				attempt: Buffer.alloc(32, 0x7e),
				isInitiator: true,
				currentParent: (): WalletSpliceParentView => parent
			};
			expect(checkCurrent(device.store, ctx)).to.equal('initiator');
			const loaded = await loadWalletSpliceParent(
				device.wallet,
				device.store,
				ctx
			);
			expect(loaded.localOwner).to.equal('initiator');
			expect(
				display(loaded.parent.oldOutpoint.hash) +
					':' +
					loaded.parent.oldOutpoint.index
			).to.equal(
				display(device.query.oldOutpoint.hash) +
					':' +
					device.query.oldOutpoint.index
			);
		});

		it('spliceEra: an opening is answered as the gate answered it; a conversion era is answered; a held, a headless-held and a seed-mismatched one refuse, the mismatch passed with mismatch: false', async () => {
			const channel = await openedChannel();
			const device = await channel.device(0, 5);
			const opening = eras.spliceEra(device.store, channel.attempt);
			expect(opening?.kind).to.equal('opening');
			expect(opening?.attempt).to.equal(
				eras.assetEra(device.store, channel.attempt)?.attempt
			);
			for (const era of [await world(1, '0'), await world(2, '4')])
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const x = partsOf(rows, s.attempt);
					const read = (r: Rows, opts?: { mismatch?: boolean }): Outcome =>
						syncOutcome(() => {
							const e = eras.spliceEra(storeOf(r), s.channelId, opts);
							return e && [e.kind, (e as eras.ConversionEra).finalDigest];
						});
					expect(read(rows), s.name).to.deep.equal({
						value: ['conversion', x.record.finalDigest]
					});
					expect(
						read(
							edited(rows, eraKey(s.channelId), (h) => ({
								...h,
								reconciling: true
							}))
						),
						s.name + ' reconciling'
					).to.deep.equal(throws(T.held));
					for (const h of holdsOf(era, s))
						expect(read(h.rows), s.name + ' ' + h.name).to.deep.equal(
							throws(T.held)
						);
					const mismatched = {
						...rows,
						[mismatchKey(x.record.finalDigest)]: '{}'
					};
					expect(read(mismatched), s.name + ' mismatch').to.deep.equal(
						throws(T.mismatch)
					);
					expect(
						read(mismatched, { mismatch: false }),
						s.name + ' mismatch passed'
					).to.deep.equal({ value: ['conversion', x.record.finalDigest] });
					// The gate still answers no era for a conversion's.
					expect(eras.assetEra(storeOf(rows), s.channelId), s.name).to.equal(
						undefined
					);
				}
		});

		it("the adoption's check and adopt refuse with the held text on a reconciling conversion era and under each headless hold, while the retract runs", async () => {
			const era = await world(1, '0');
			const done = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'mined'
			});
			for (const [i, s] of era.seats.entries()) {
				const o = done.observations[i];
				const kept = rowsOf(s.store);
				const holds = [
					{
						name: 'reconciling',
						rows: edited(kept, eraKey(s.channelId), (h) => ({
							...h,
							reconciling: true
						}))
					},
					...holdsOf(era, s)
				];
				for (const h of holds) {
					restore(s.store, h.rows);
					expect(
						await outcome(() =>
							s.wallet.verifySpliceFunding(observed(o, 'verify'))
						),
						s.name + ' ' + h.name + ' check'
					).to.deep.equal(throws(T.held));
					expect(
						await outcome(() =>
							s.wallet.confirmSpliceFunding(observed(o, 'adopt'))
						),
						s.name + ' ' + h.name + ' adopt'
					).to.deep.equal(throws(T.held));
				}
				// No hold: adopted, then held again and retracted under it.
				restore(s.store, kept);
				await s.wallet.verifySpliceFunding(observed(o, 'verify'));
				await s.wallet.confirmSpliceFunding(observed(o, 'adopt'));
				const adopted = rowsOf(s.store);
				for (const h of holds) {
					restore(s.store, { ...h.rows, ...adoptedRows(adopted, kept) });
					expect(
						await outcome(() =>
							s.wallet.retractSpliceFunding(observed(o, 'reconcile'))
						),
						s.name + ' ' + h.name + ' retract'
					).to.deep.equal({ value: undefined });
					expect(
						headOf(rowsOf(s.store), era),
						s.name + ' ' + h.name + ' marked'
					).to.deep.include({
						outpoint: done.child[0].outpoint,
						reconciling: true
					});
				}
				restore(s.store, adopted);
			}
		});
	});
});

/** The splice rows an adoption added over `before`, by key. */
const adoptedRows = (after: Rows, before: Rows): Rows =>
	Object.fromEntries(
		Object.entries(after).filter(
			([key, value]) => key.startsWith(SPLICE) && before[key] !== value
		)
	);

/** The query a parent loader takes from seat `s` at `state` over `outpoint`. */
const queryOf = (
	s: Seat,
	outpoint: string,
	state: bigint
): Parameters<typeof loadConversionSpliceParent>[2] => {
	const [txid, index] = outpoint.split(':');
	return {
		channelId: s.channelId,
		peer: s.peer,
		oldOutpoint: {
			hash: Buffer.from(txid, 'hex').reverse(),
			index: Number(index)
		},
		stateNumber: state
	};
};
/** The record funding's outpoint of seat `s`'s era. */
const recordAt = (s: Seat): string =>
	partsOf(rowsOf(s.store), s.attempt).outpoint;

describe('SP2: splices at a seed of 0 (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("a splice out and a splice in through every member on both role worlds: an attempt abandoned first, each adopted at the era's own head, never era 0's, and a second splice over the child takes the head's path", async () => {
		const one = await world(1, '0');
		const record = recordAt(one.seats[0]);
		// An attempt abandoned before any authorization is retired.
		const gone = nextTag();
		for (const s of one.seats) {
			s.select = spliceOut(one)(s.me);
			const ctx = contextOf(s, record, 0n, undefined, gone);
			await s.wallet.proposeSplice(ctx);
			await s.wallet.abandonSplice(ctx);
			expect(
				syncOutcome(() => checkCurrent(s.store, ctx)),
				s.name
			).to.deep.equal(throws('This splice attempt was abandoned'));
		}
		const out = await spliceOf(one, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(one),
			stateNumber: 0n,
			parents: seedParents(one),
			until: 'adopted'
		});
		const child = out.child[0].outpoint;
		for (const [i, s] of one.seats.entries()) {
			const rows = rowsOf(s.store);
			const x = partsOf(rows, s.attempt);
			expect(out.contributions[i], s.name).to.equal(s.taker ? -1250n : 0n);
			expect(out.witnesses[i], s.name).to.deep.equal([]);
			const r = out.receipts[i];
			expect(r.stateNumber, s.name).to.equal('0');
			expect(r.priorDigest, s.name).to.equal(undefined);
			expect(r.parent.fundingTxid + ':' + r.parent.outputIndex).to.equal(
				record
			);
			// The issuances the splice plans over are the seed's, the taker's 10 out.
			const funded =
				BigInt(x.terms.firstCommitment.units![0].opener) +
				BigInt(x.terms.firstCommitment.units![0].acceptor);
			const described = out.descriptions[i] as {
				parentBalances: { issuances: { funding: bigint }[]; htlcs: unknown[] };
			};
			expect(
				described.parentBalances.issuances.map((b) => b.funding)
			).to.deep.equal([funded]);
			expect(described.parentBalances.htlcs).to.deep.equal([]);
			// Adopted at the era's own head, era 0's row never written.
			expect(headOf(rows, one), s.name).to.deep.include({
				outpoint: child,
				reconciling: false
			});
			expect(activeOf(rows, s.channelId), s.name).to.equal(undefined);
			expect(conversionOf(s).liveFunding(), s.name).to.equal(child);
			expect(
				liveFundings(s.store, s.channelId, enrolledEra(conversionOf(s))).live,
				s.name
			).to.deep.equal([child]);
		}
		// World 2: the giver brings its change coin in, the acceptor initiating.
		const two = await world(2, '0');
		const coin = await changeCoin(two);
		const into = await spliceOf(two, {
			tag: nextTag(),
			initiator: 1,
			select: spliceIn(two, BigInt(coin.amount)),
			stateNumber: 0n,
			parents: seedParents(two),
			until: 'adopted'
		});
		for (const [i, s] of two.seats.entries()) {
			expect(out.witnesses.length).to.equal(2);
			expect(into.witnesses[i].length, s.name).to.equal(s.taker ? 0 : 1);
			const inv = readSpliceRecord<{
				balances: { initiator: string; acceptor: string }[];
			}>(s.store, spliceKey(into.ctx[i].attempt) + 'inventory');
			const x = partsOf(rowsOf(s.store), s.attempt);
			const u = x.terms.firstCommitment.units![0];
			expect(
				BigInt(inv.balances[0].initiator) + BigInt(inv.balances[0].acceptor),
				s.name
			).to.equal(BigInt(u.opener) + BigInt(u.acceptor) + BigInt(coin.amount));
			expect(headOf(rowsOf(s.store), two)?.outpoint, s.name).to.equal(
				into.child[0].outpoint
			);
		}
		expect(
			(await giver(two).p.s.wallet.stores.assets.listAssets()).find(
				(r) =>
					r.anchorOutPoint === coin.anchorOutPoint && r.assetId === coin.assetId
			)?.spent,
			'the change coin spent'
		).to.equal(true);
		// The head's path: a second splice of world 2 at state 0 over the child.
		const again = await spliceOf(two, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(two, 5n),
			stateNumber: 0n,
			parents: into.child,
			until: 'adopted'
		});
		for (const [i, s] of two.seats.entries()) {
			const r = again.receipts[i];
			expect(
				r.parent.fundingTxid + ':' + r.parent.outputIndex,
				s.name
			).to.equal(into.child[0].outpoint);
			expect(headOf(rowsOf(s.store), two)?.outpoint, s.name).to.equal(
				again.child[0].outpoint
			);
			expect(activeOf(rowsOf(s.store), s.channelId), s.name).to.equal(
				undefined
			);
		}
	});

	it("the retract marks the era's head reconciling and keeps it, and the next round, checkCurrent and liveFunding()'s readers refuse", async () => {
		const era = await world(1, '0');
		const done = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 0n,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = done.child[0].outpoint;
		const f = childFunding(era, done);
		for (const [i, s] of era.seats.entries()) {
			await s.wallet.retractSpliceFunding(
				observed(done.observations[i], 'reconcile')
			);
			const rows = rowsOf(s.store);
			expect(headOf(rows, era), s.name).to.deep.include({
				outpoint: child,
				reconciling: true
			});
			expect(activeOf(rows, s.channelId), s.name).to.equal(undefined);
			expect(
				syncOutcome(() =>
					s.wallet.checkAssetUpdate(
						eraRound(s, f, {
							state: 1n,
							digest: sha('retracted 1'),
							priorDigest: sha('retracted 0'),
							changes: () => [],
							htlcs: () => []
						})
					)
				),
				s.name + ' round'
			).to.deep.equal(throws(T.held));
			expect(
				syncOutcome(() =>
					checkCurrent(s.store, contextOf(s, child, 0n, undefined, 0xee))
				),
				s.name + ' checkCurrent'
			).to.deep.equal(throws(T.adopted));
			expect(
				syncOutcome(() =>
					liveFundings(s.store, s.channelId, enrolledEra(conversionOf(s)))
				),
				s.name + ' liveFundings'
			).to.deep.equal(throws(T.held));
			// liveFunding() still names the child: the funding the head holds.
			expect(conversionOf(s).liveFunding(), s.name).to.equal(child);
		}
	});

	it("loadConversionSpliceParent's nine checks, each with a store or wallet that fails it, and its answer in the channel opener's frame", async () => {
		const zero = await world(1, '0');
		const four = await world(2, '4');
		for (const era of [zero, four])
			for (const s of era.seats) {
				const rows = rowsOf(s.store);
				const x = partsOf(rows, s.attempt);
				const record = x.outpoint;
				const wallet = s.p.s.wallet;
				const load = (
					r: Rows = rows,
					q = queryOf(s, record, era.N),
					w = wallet
				): Promise<Outcome> =>
					outcome(() => loadConversionSpliceParent(w, storeOf(r), q));
				const name = s.name;
				const era2 = conversionOf(s);
				const pair2 = era2.participants()!;
				// 9. The answer, in the channel opener's frame.
				const good = await loadConversionSpliceParent(
					wallet,
					s.store,
					queryOf(s, record, era.N)
				);
				expect(hex(good.parent.initiatorKey), name).to.equal(pair2[0].jointKey);
				expect(hex(good.parent.acceptorKey), name).to.equal(pair2[1].jointKey);
				expect(
					good.parent.balances.map((b) => [
						hex(b.assetId),
						b.initiator,
						b.acceptor
					]),
					name
				).to.deep.equal([
					[
						x.assetId,
						BigInt(pair2[0].assets[0].units),
						BigInt(pair2[1].assets[0].units)
					]
				]);
				expect(good.localOwner, name).to.equal(era2.local()!.owner);
				expect(good.groupKey && hex(good.groupKey), name).to.equal(
					pair2[0].group
				);
				expect(good.minimumDepth, name).to.equal(x.depth);
				expect(good.parentFunding, name).to.deep.equal({
					fundingIndex: x.final.fundingIndex,
					minimumDepth: x.depth,
					transaction: x.final.transaction,
					root: x.final.root,
					proofs: x.final.proofs,
					proofDigest: x.final.proofDigest
				});
				const proxy = <V extends object>(
					v: V,
					over: Record<string, unknown>
				): V =>
					new Proxy(v, {
						get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k))
					});
				const failing: [string, () => Promise<Outcome>, string][] = [
					// 1. Regtest, the era, the state.
					[
						'not regtest',
						(): Promise<Outcome> =>
							load(rows, undefined, proxy(wallet, { network: 'testnet' })),
						T.regtest
					],
					[
						'no conversion era',
						(): Promise<Outcome> => load(without(rows, eraKey(s.channelId))),
						T.noEvidence
					],
					...(era.N > 0n
						? [
								[
									'below the seed',
									(): Promise<Outcome> =>
										load(rows, queryOf(s, record, era.N - 1n)),
									T.regtest
								] as [string, () => Promise<Outcome>, string]
							]
						: []),
					// 2. The plan and its keys.
					[
						'no plan',
						(): Promise<Outcome> =>
							load(without(rows, attemptKey(s.attempt) + '/local')),
						T.plan
					],
					[
						'another peer',
						(): Promise<Outcome> =>
							load(rows, {
								...queryOf(s, record, era.N),
								peer: '02' + 'ab'.repeat(32)
							}),
						T.plan
					],
					[
						'another payout',
						(): Promise<Outcome> =>
							load(planned(rows, s, (p) => ({ ...p, payout: p.joint }))),
						T.consent
					],
					[
						'another joint key in the pair',
						(): Promise<Outcome> =>
							load(
								pairedOf(rows, s, (p) => ({
									...p,
									jointKey: hex(pub(9).subarray(1))
								}))
							),
						T.consent
					],
					[
						'a joint key not held',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								proxy(wallet, {
									keys: proxy(wallet.keys, { isLocalKey: async () => false })
								})
							),
						T.consent
					],
					// 3. The conversion's consent.
					[
						'no consent',
						(): Promise<Outcome> =>
							load(without(rows, partOf(s.attempt, 'consent'))),
						T.consent
					],
					[
						'another consent',
						(): Promise<Outcome> =>
							load({
								...rows,
								[partOf(s.attempt, 'consent')]: bytes(Buffer.alloc(64, 1))
							}),
						T.consent
					],
					// 4. `final`.
					[
						'another outpoint',
						(): Promise<Outcome> =>
							load(
								rows,
								queryOf(
									s,
									x.tx.getId() + ':' + (x.final.fundingIndex + 1),
									era.N
								)
							),
						T.outpoint
					],
					[
						'no depth',
						(): Promise<Outcome> =>
							load(boundOf(rows, s, (b) => ({ ...b, minimumDepth: 0 }))),
						T.outpoint
					],
					// 5. The bundle's attempt.
					[
						'another bundle',
						(): Promise<Outcome> => load(rebundled(rows, s)),
						T.proofs
					],
					// 6. The joint rows.
					[
						'no joint row',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, () => [])
							),
						T.inventory
					],
					[
						'a joint row spent',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, (r) =>
									r.map((a) =>
										a.anchorOutPoint === record
											? { ...a, spentExternally: true }
											: a
									)
								)
							),
						T.rows
					],
					[
						'a joint row of another amount',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, (r) =>
									r.map((a) =>
										a.anchorOutPoint === record ? { ...a, amount: '1' } : a
									)
								)
							),
						T.confirmed
					],
					// 7. The seed's exits.
					[
						'exits of another receipt',
						(): Promise<Outcome> =>
							load(
								receipted(rows, s, (b) => ({
									...b,
									localProofs: b.remoteProofs
								}))
							),
						T.payout
					],
					[
						'a leaf of another receipt',
						(): Promise<Outcome> =>
							load(
								receipted(rows, s, (b) => ({
									...b,
									localRecovery: {
										...b.localRecovery,
										toLocal: b.localRecovery.toRemote
									}
								}))
							),
						T.payout
					],
					// 8. Confirmed and unspent.
					[
						'too shallow',
						(): Promise<Outcome> =>
							withChain(s, { tip: era.x.block.height }, () => load()),
						T.depth
					],
					[
						'spent',
						(): Promise<Outcome> =>
							withChain(s, { unspent: false }, () => load()),
						T.spent
					]
				];
				for (const [what, run, text] of failing)
					expect(await run(), name + ' ' + what).to.deep.equal(throws(text));
			}
	});

	it("the loader's exit check of the other side's output: a stored seed exit whose output for this side on the peer's commitment is not this side's plain payout key is refused, at a seed of 0 and of 4", async () => {
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			// The taker, which holds units at the seed in world 1.
			const bad = taker(era);
			await corruptSeed(era, bad, N, '02' + hex(pub(9).subarray(1)));
			expect(
				await outcome(() =>
					loadConversionSpliceParent(
						bad.p.s.wallet,
						bad.store,
						queryOf(bad, recordAt(bad), era.N)
					)
				),
				era.name
			).to.deep.equal(throws(T.exit));
		}
	});

	it("the delayed-key check at the state 0 exit members: a stored seed exit whose to_local script key is not the delayed payout at the seed's N is refused at sign, verify and retain, before any share", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '0');
			const bad = era.seats[0];
			await corruptSeed(era, bad, '1');
			const tag = nextTag();
			const prepared = await spliceOf(era, {
				tag,
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'prepared'
			});
			const ctx = prepared.ctx[0],
				views = prepared.views[0];
			const exact = {
				parent: seedParent(era, bad).exact,
				candidate: seedParent(era, bad).exact
			};
			expect(
				await outcome(() => bad.wallet.signSpliceExits(ctx, views)),
				era.name + ' sign'
			).to.deep.equal(throws(T.exit));
			expect(
				await outcome(() =>
					bad.wallet.verifySpliceExits(ctx, views, [
						Buffer.alloc(1),
						Buffer.alloc(1)
					])
				),
				era.name + ' verify'
			).to.deep.equal(throws(T.exit));
			expect(
				await outcome(() => bad.wallet.retainSpliceExits(ctx, views, exact)),
				era.name + ' retain'
			).to.deep.equal(throws(T.exit));
			expect(sharesOf(bad, tag), era.name).to.deep.equal([]);
			// The other seat, its own seed member sound, signs.
			expect(
				(
					await era.seats[1].wallet.signSpliceExits(
						prepared.ctx[1],
						prepared.views[1]
					)
				).length
			).to.be.above(0);
		}
	});
});

/** `rows` with seat `s`'s conversion plan changed by `change`, as its writer packs it. */
const planned = (
	rows: Rows,
	s: Seat,
	change: (p: Record<string, unknown>) => unknown
): Rows => {
	const key = attemptKey(s.attempt) + '/local';
	return {
		...rows,
		[key]: bytes(
			pack(change(unpack<Record<string, unknown>>(unbytes(rows[key]))))
		)
	};
};
/** `rows` with seat `s`'s own proposal in the conversion's pair changed by `change`, as its writer packs the pair. */
const pairedOf = (
	rows: Rows,
	s: Seat,
	change: (p: ConversionProposal) => ConversionProposal
): Rows => {
	const key = partOf(s.attempt, 'paired');
	const own = partsOf(rows, s.attempt).record.isInitiator ? 0 : 1;
	const proposals = unpack<string[]>(unbytes(rows[key])).map((p, i) => {
		const proposal = unpack<ConversionProposal>(unbytes(p));
		return bytes(pack(i === own ? change(proposal) : proposal));
	});
	return { ...rows, [key]: bytes(pack(proposals)) };
};
/** `rows` with seat `s`'s binding changed by `change`, as its writer packs it. */
const boundOf = (
	rows: Rows,
	s: Seat,
	change: (b: Record<string, unknown>) => unknown
): Rows => {
	const key = partOf(s.attempt, 'binding');
	return {
		...rows,
		[key]: bytes(
			pack(change(unpack<Record<string, unknown>>(unbytes(rows[key]))))
		)
	};
};
/** `rows` with seat `s`'s `final` bundle re-encoded under another attempt's id. */
const rebundled = (rows: Rows, s: Seat): Rows =>
	edited(rows, partOf(s.attempt, 'final'), (f) => {
		const bundle = unpack<{
			version: number;
			attempt: string;
			files: string[];
		}>(unbytes(f.proofs as string));
		return {
			...f,
			proofs: bytes(pack({ ...bundle, attempt: 'ee'.repeat(32) }))
		};
	});
/** `rows` with seat `s`'s `exits` receipt candidate changed by `change`, canonical as its writer keeps it. */
const receipted = (
	rows: Rows,
	s: Seat,
	change: (b: IAssetExitBranch) => IAssetExitBranch
): Rows =>
	edited(rows, partOf(s.attempt, 'exits'), (e) => ({
		...e,
		candidate: change(e.candidate as IAssetExitBranch)
	}));
/** `wallet` whose asset listing `change` rewrites. */
const withAssets = (
	wallet: Seat['p']['s']['wallet'],
	change: (
		records: tapgarden.OwnedAssetRecord[]
	) => tapgarden.OwnedAssetRecord[]
): Seat['p']['s']['wallet'] => {
	const assets = new Proxy(wallet.stores.assets, {
		get: (t, k): unknown =>
			k === 'listAssets'
				? async (): Promise<tapgarden.OwnedAssetRecord[]> =>
						change(await t.listAssets())
				: Reflect.get(t, k)
	});
	const stores = new Proxy(wallet.stores, {
		get: (t, k): unknown => (k === 'assets' ? assets : Reflect.get(t, k))
	});
	return new Proxy(wallet, {
		get: (t, k): unknown => (k === 'stores' ? stores : Reflect.get(t, k))
	});
};
/** `run` with seat `s`'s party chain answering `over`, then as before. */
const withChain = async <V>(
	s: Seat,
	over: { tip?: number; unspent?: boolean },
	run: () => Promise<V>
): Promise<V> => {
	const was = { tip: s.p.tip, unspent: s.p.unspent };
	Object.assign(s.p, over);
	try {
		return await run();
	} finally {
		Object.assign(s.p, was);
	}
};

/** The record writer's member of seat `s`'s era (SQL:5799-5803): the `exits` candidate less `type` and `feeratePerKw`. */
const memberOf = (s: Seat): Omit<IAssetExitBranch, 'type' | 'feeratePerKw'> => {
	const {
		type: _type,
		feeratePerKw: _feerate,
		...member
	} = partsOf(rowsOf(s.store), s.attempt).b;
	return copyJson(member);
};
/** The seed view section 2's table builds for seat `s`, from the member and T5b3's seed ledger. */
const seedViewOf = (s: Seat): Record<string, unknown> => {
	const x = partsOf(rowsOf(s.store), s.attempt);
	const b = x.b;
	const u = x.terms.firstCommitment.units![0];
	return {
		outpoint: b.fundingTxid + ':' + b.outputIndex,
		funding: {
			fundingTxHex: b.funding.fundingTxHex,
			fundingOutputIndex: b.funding.fundingOutputIndex,
			localFundingPubkey: b.funding.localFundingPubkey,
			remoteFundingPubkey: b.funding.remoteFundingPubkey,
			localFundingKeyIndex: b.funding.localFundingKeyIndex
		},
		fundingRoot: b.fundingRoot,
		fundingProofs: Buffer.from(b.fundingProofs, 'hex').toString('base64'),
		minimumDepth: b.minimumDepth,
		localCommitment: b.localCommitment,
		remoteCommitment: b.remoteCommitment,
		localProofs: b.localProofs,
		remoteProofs: b.remoteProofs,
		localPoint: b.localRecovery.point,
		remotePoint: b.remoteRecovery.point,
		localBalanceMsat: b.localRecovery.localBalanceMsat,
		remoteBalanceMsat: b.localRecovery.remoteBalanceMsat,
		ledger: {
			balances: [
				{
					id: u.assetId,
					local: x.record.isOpener ? u.opener : u.acceptor,
					peer: x.record.isOpener ? u.acceptor : u.opener
				}
			],
			htlcs: [],
			next: { local: '0', peer: '0' }
		}
	};
};

describe('SP3: splices at a seed of 4 (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("the seed view by section 2's table, a context at 3 refused, and a splice out through every member on both role worlds: no HTLC signatures for the seed member while the candidate's HTLC shares are present, the receipt keeping the seed digest it bound and the member as its parent, in base64 and hex as each keeps it", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const record = recordAt(era.seats[0]);
			for (const s of era.seats) {
				const ctx = contextOf(s, record, 4n, prior, 0xef);
				const seed = loadSecuredSpliceInventory(s.store, ctx);
				expect(copyJson(seed), s.name + ' seed view').to.deep.equal(
					seedViewOf(s)
				);
				for (const absent of [
					'localTemplateTxid',
					'remoteTemplateTxid',
					'localHtlcSignatures',
					'remoteHtlcSignatures'
				])
					expect(absent in seed, s.name + ' ' + absent).to.equal(false);
				expect(seed.fundingProofs, s.name).to.equal(
					partsOf(rowsOf(s.store), s.attempt).final.proofs
				);
				expect(
					syncOutcome(() =>
						checkCurrent(s.store, contextOf(s, record, 3n, prior, 0xef))
					),
					s.name + ' at 3'
				).to.deep.equal(throws(T.state));
				expect(
					syncOutcome(() => checkCurrent(s.store, ctx)),
					s.name + ' at 4'
				).to.deep.equal({ value: s.me === 0 ? 'initiator' : 'acceptor' });
			}
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			expect(out.htlcShares?.length, era.name).to.equal(2);
			for (const [i, s] of era.seats.entries()) {
				const answered = JSON.parse(
					JSON.stringify(out.exits[i])
				) as (typeof out.exits)[number];
				for (const side of ['local', 'remote'] as const) {
					expect(
						'htlcSignatures' in answered.parent[side],
						s.name + ' parent ' + side
					).to.equal(false);
					expect(out.exits[i].parent[side].htlcSignatures).to.equal(undefined);
					expect(
						answered.candidate[side].htlcSignatures,
						s.name + ' candidate ' + side
					).to.match(/^([0-9a-f]{2})+$/);
				}
				const r = out.receipts[i];
				expect(r.priorDigest, s.name).to.equal(hex(prior));
				expect(r.stateNumber, s.name).to.equal('4');
				expect(copyJson(r.parent), s.name + ' parent').to.deep.equal(
					memberOf(s)
				);
				expect(r.parent.fundingProofs, s.name).to.equal(
					memberOf(s).fundingProofs
				);
				expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(
					out.child[0].outpoint
				);
				expect(activeOf(rowsOf(s.store), s.channelId), s.name).to.equal(
					undefined
				);
			}
		}
	});

	it("the seed's templates are rebuilt from the splice's own parent views: a parent view of another to_local tree, its delay changed, is refused by the rebuild before any share", async () => {
		const era = await world(2, '4');
		const tag = nextTag();
		const prepared = await spliceOf(era, {
			tag,
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: seedDigest(era),
			parents: seedParents(era),
			until: 'prepared'
		});
		for (const [i, s] of era.seats.entries()) {
			const v = prepared.views[i];
			for (const side of ['local', 'remote'] as const) {
				const h = v.parent[side] as UpdateHolder;
				const tx = Transaction.fromHex(h.tx.toHex());
				tx.outs[h.outputMap.toLocal!].script =
					openingScripts().buildTaprootToLocalOutput(
						h.keys.revocationPubkey,
						h.keys.localDelayedPubkey,
						13,
						undefined,
						'final'
					).output;
				const changed: WalletSpliceExitViews = {
					...v,
					parent: { ...v.parent, [side]: { ...h, tx, toSelfDelay: 13 } }
				};
				expect(
					await outcome(() =>
						s.wallet.signSpliceExits(prepared.ctx[i], changed)
					),
					s.name + ' ' + side
				).to.deep.equal(throws(T.keys));
			}
			expect(sharesOf(s, tag), s.name).to.deep.equal([]);
		}
	});

	it("the delayed-key check at the live exit members: a stored seed exit whose to_local script key is not the delayed payout at N = 4, under the parent view's revocation key, is refused at the exits, the HTLC signatures, the verify and the retain, before any share", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const bad = era.seats[1];
			await corruptSeed(era, bad, '5');
			const tag = nextTag();
			const prepared = await spliceOf(era, {
				tag,
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: seedDigest(era),
				parents: seedParents(era),
				until: 'prepared'
			});
			const ctx = prepared.ctx[1],
				views = prepared.views[1];
			const shares: [Buffer, Buffer] = [Buffer.alloc(1), Buffer.alloc(1)];
			const exact = {
				parent: seedParent(era, bad).exact,
				candidate: seedParent(era, bad).exact
			};
			for (const [what, run] of [
				[
					'exits',
					(): Promise<unknown> => bad.wallet.signSpliceExits(ctx, views)
				],
				[
					'HTLC signatures',
					(): Promise<unknown> =>
						bad.wallet.signSpliceExitHtlcs(
							ctx,
							views,
							shares,
							htlcSigner(1, prepared.candidate.getId() + ':' + prepared.index)
						)
				],
				[
					'verify',
					(): Promise<unknown> =>
						bad.wallet.verifySpliceExits(ctx, views, shares, shares)
				],
				[
					'retain',
					(): Promise<unknown> =>
						bad.wallet.retainSpliceExits(ctx, views, exact)
				]
			] as const)
				expect(await outcome(run), era.name + ' ' + what).to.deep.equal(
					throws(T.exit)
				);
			expect(sharesOf(bad, tag), era.name).to.deep.equal([]);
			expect(
				(
					await era.seats[0].wallet.signSpliceExits(
						prepared.ctx[0],
						prepared.views[0]
					)
				).length
			).to.be.above(0);
		}
	});
});

describe('SP4: splices above the seed with no era head, and after an in-era child (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("above the seed the loader reads the seed's own funding and the round's secured receipt is the overlay and the parent, at a seed of 0 and of 4", async () => {
		for (const [w, N] of [
			[1, '0'],
			[2, '4']
		] as const) {
			const era = await world(w, N);
			const f = recordFunding(era);
			const paid = await paidRounds(era, f, era.name);
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: paid.state,
				priorDigest: paid.digest,
				parents: [
					roundParent(era.seats[0], f, paid.last),
					roundParent(era.seats[1], f, paid.last)
				],
				until: 'adopted'
			});
			for (const [i, s] of era.seats.entries()) {
				const secured = loadWalletUpdateReceipt(
					s.store,
					s.channelId,
					hex(paid.digest),
					String(paid.state),
					f.outpoint
				);
				const b = secured.ledger.balances[0];
				const mine = BigInt(b.local),
					theirs = BigInt(b.peer);
				const initiator = s.me === 0;
				const described = out.descriptions[i] as {
					parentBalances: {
						issuances: { initiator: bigint; acceptor: bigint }[];
					};
				};
				expect(described.parentBalances.issuances, s.name).to.deep.equal([
					{
						assetId: hex(issuanceOf(era)),
						funding: mine + theirs,
						initiator: initiator ? mine : theirs,
						acceptor: initiator ? theirs : mine
					}
				]);
				// The round moved A's 70 units to the giver: never the seed's split.
				const seed = seedViewOf(s).ledger as { balances: { local: string }[] };
				expect(String(mine), s.name).to.not.equal(seed.balances[0].local);
				const r = out.receipts[i];
				expect(r.stateNumber, s.name).to.equal(String(paid.state));
				expect(r.priorDigest, s.name).to.equal(hex(paid.digest));
				expect(r.parent.localCommitment, s.name).to.equal(
					secured.localCommitment
				);
				expect(r.parent.localProofs, s.name).to.equal(secured.localProofs);
			}
		}
	});

	it("after an adopted in-era child at a seed of 4, the next splice at the seed takes the head's path, its parent the child's replacement receipt under the seed digest", async () => {
		const era = await world(2, '4');
		const prior = seedDigest(era)!;
		const first = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: prior,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = first.child[0].outpoint;
		for (const s of era.seats) {
			const ctx = contextOf(s, child, 4n, prior, 0xed);
			const replacement = loadSecuredSpliceInventory(s.store, ctx);
			expect(replacement.outpoint, s.name).to.equal(child);
			expect(replacement.localTemplateTxid, s.name).to.be.a('string');
			// The record funding is no longer the parent.
			expect(
				syncOutcome(() =>
					checkCurrent(s.store, contextOf(s, recordAt(s), 4n, prior, 0xed))
				),
				s.name
			).to.deep.equal(throws(T.adopted));
		}
		const second = await spliceOf(era, {
			tag: nextTag(),
			initiator: 1,
			select: spliceOut(era, 3n),
			stateNumber: 4n,
			priorDigest: prior,
			parents: first.child,
			until: 'adopted'
		});
		for (const [i, s] of era.seats.entries()) {
			const r = second.receipts[i];
			expect(
				r.parent.fundingTxid + ':' + r.parent.outputIndex,
				s.name
			).to.equal(child);
			expect(r.priorDigest, s.name).to.equal(hex(prior));
			expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(
				second.child[0].outpoint
			);
		}
	});
});

/** A round of the era over each of `fundings`, at seat `s`: the members of a round over a pending child too. */
const roundOver = (
	s: Seat,
	fundings: EraFunding[],
	o: RoundSpec
): UpdateRound => {
	const rounds = fundings.map((f) => eraRound(s, f, o));
	return { ...rounds[0], members: rounds.map((r) => r.members[0]) };
};
/** A fee round with no HTLC, at `state` over `prior`. */
const feeRound = (state: bigint, digest: Buffer, prior: Buffer): RoundSpec => ({
	state,
	digest,
	priorDigest: prior,
	changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
	htlcs: () => []
});

describe('SP5: the seed digest a splice binds (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it('a splice at the seed, then the first round: a matching digest passes and writes no row', async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			await runEraRound(
				era,
				childFunding(era, out),
				feeRound(5n, sha(era.name + ' 5'), prior)
			);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				expect(
					rowsOf(s.store)[mismatchKey(x.record.finalDigest)],
					s.name
				).to.equal(undefined);
				expect(s.errors, s.name).to.deep.equal([]);
			}
		}
	});

	it('a seed splice that bound another digest: the first round writes the row, reports it once and refuses, the splice still pending; the splice is still locked and adopted; then a splice at and above the seed refuses with the mismatch', async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const other = sha(era.name + ' another seed');
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: other,
				parents: seedParents(era),
				until: 'signed'
			});
			const fundings = [recordFunding(era), childFunding(era, out)];
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const round = roundOver(
					s,
					fundings,
					feeRound(5n, sha(era.name + ' 5'), prior)
				);
				expect(
					syncOutcome(() => s.wallet.checkAssetUpdate(round)),
					s.name
				).to.deep.equal(throws(T.mismatch));
				expect(
					JSON.parse(rowsOf(s.store)[mismatchKey(x.record.finalDigest)]),
					s.name
				).to.deep.equal({
					version: 1,
					channelId: s.channelId,
					finalDigest: x.record.finalDigest,
					engine: hex(prior),
					host: hex(other)
				});
				expect(
					syncOutcome(() => s.wallet.checkAssetUpdate(round)),
					s.name + ' again'
				).to.deep.equal(throws(T.mismatch));
				expect(
					s.errors.map((e) => (e as Error).message),
					s.name + ' once'
				).to.deep.equal([T.mismatch]);
			}
			// The splice is on chain: it is still locked and adopted.
			await mineOf(era, out);
			await adoptOf(era, out);
			const child = out.child[0].outpoint;
			for (const s of era.seats) {
				expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(child);
				for (const [what, ctx] of [
					['at the seed', contextOf(s, child, 4n, other, 0xec)],
					['above the seed', contextOf(s, child, 5n, sha('5'), 0xec)]
				] as const)
					expect(
						syncOutcome(() => checkCurrent(s.store, ctx)),
						s.name + ' ' + what
					).to.deep.equal(throws(T.mismatch));
				s.select = spliceOut(era)(s.me);
				expect(
					await outcome(() =>
						s.wallet.proposeSplice(contextOf(s, child, 4n, other, 0xeb))
					),
					s.name + ' propose'
				).to.deep.equal(throws(T.mismatch));
			}
		}
	});

	it("on asset, plain, asset with era 2's seed at era 0's top height, an era 0 splice receipt at that N bound era 0's own digest: the first round's compare passes over it and writes no row, and the same receipt walked to era 2's record funding refuses", async () => {
		const apa = await apaWorld();
		const era = apa.era;
		const prior = seedDigest(era)!;
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			const opening = apa.opening[s.me];
			const receipt = (parent: string): Rows =>
				eraZeroReceipt(s, era, rows, parent);
			const of = (r: Rows): Outcome => {
				const c = copyOf(s, r);
				return syncOutcome(() =>
					c.wallet.checkAssetUpdate(
						eraRound(
							c,
							recordFunding(era),
							feeRound(era.N + 1n, sha('apa 5'), prior)
						)
					)
				);
			};
			const zero = { ...rows, ...receipt(opening) };
			expect(of(zero), s.name + ' era 0').to.deep.equal({ value: undefined });
			const two = { ...rows, ...receipt(recordAt(s)) };
			expect(of(two), s.name + ' era 2').to.deep.equal(throws(T.mismatch));
		}
	});
});

/**
 * A CONSTRUCTED splice receipt of the channel at `era`'s seed state, its
 * parent at `parent`, as SX and SLE write one (the pointer and the
 * attempt's JSON receipt), with a prior of its own and a candidate no era
 * holds: on asset, plain, asset with `parent` the opening's funding, an era
 * 0 splice at era 0's top height N, which is era 2's seed.
 */
const eraZeroReceipt = (
	s: Seat,
	era: Era,
	rows: Rows,
	parent: string
): Rows => {
	const [txid, index] = parent.split(':');
	const digest = 'e5'.repeat(32),
		attempt = Buffer.alloc(32, 0xe6);
	const b = partsOf(rows, s.attempt).b;
	const branch = {
		...memberOf(s),
		fundingTxid: txid,
		outputIndex: Number(index)
	};
	return {
		[SPLICE + 'exits/' + s.channelId + '/' + digest]: JSON.stringify(
			bytes(attempt)
		),
		[SPLICE + spliceKey(attempt) + 'exits']: JSON.stringify(
			bytes(
				Buffer.from(
					JSON.stringify({
						channelId: s.channelId,
						minimumDepth: b.minimumDepth,
						finalDigest: digest,
						stateNumber: String(era.N),
						priorDigest: 'e7'.repeat(32),
						parent: { ...branch },
						candidate: {
							...branch,
							fundingTxid: 'e8'.repeat(32),
							outputIndex: 0
						}
					})
				)
			)
		)
	};
};

/**
 * Asset, plain, asset, its era 2 a REAL conversion: world 1's era at a seed
 * of 4 on its own channel, with the opened channel's asset opening and its
 * conversion to bitcoin (the b1 world's rows as their real confirm wrote
 * them) planted beneath it as eras 0 and 1, relabelled onto that channel,
 * and era 0's splice head standing. Era 2's seats are world 1's, so its
 * splices run over its own wallets; eras 0 and 1 are read only.
 */
const apaWorld = async (): Promise<{
	era: Era;
	planted: Rows[];
	opening: string[];
}> => {
	const era = await world(1, '4');
	const b1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: ATTEMPTS[attempts++]
	});
	for (const p of [b1.giver, b1.taker]) await confirm(b1, p);
	const planted: Rows[] = [];
	const opening: string[] = [];
	for (const s of era.seats) {
		const p = [b1.giver, b1.taker].find(
			(q) => (q.s.ctx.isOpener ? 0 : 1) === s.me
		)!;
		const from = rowsOf(p.s.store);
		const ch = p.s.ctx.channelId;
		const one = JSON.parse(from[eraKey(ch)]) as {
			index: number;
			attempt: string;
			finalDigest: string;
		};
		const rows: Rows = {};
		const openingId = hex(
			unbytes(JSON.parse(from['dual-opening/v1/channel/' + ch]) as string)
		);
		for (const [key, value] of Object.entries(from)) {
			if (key === 'dual-opening/v1/channel/' + ch)
				rows['dual-opening/v1/channel/' + s.channelId] = value;
			else if (key === 'dual-opening/v1/local/' + openingId)
				rows[key] = JSON.stringify({
					...(JSON.parse(value) as Record<string, unknown>),
					channelId: s.channelId
				});
			else if (key.startsWith('dual-opening/')) rows[key] = value;
			else if (key === attemptKey(one.attempt))
				rows[key] = JSON.stringify({
					...(JSON.parse(value) as Record<string, unknown>),
					channelId: s.channelId
				});
			else if (key.startsWith(attemptKey(one.attempt) + '/')) rows[key] = value;
		}
		const final = unpack<{ transaction: string; fundingIndex: number }>(
			unbytes(
				JSON.parse(
					from[
						'dual-opening/v1/final/' +
							hex(
								unbytes(
									JSON.parse(from['dual-opening/v1/channel/' + ch]) as string
								)
							)
					]
				) as string
			)
		);
		const at =
			Transaction.fromBuffer(unbytes(final.transaction)).getId() +
			':' +
			final.fundingIndex;
		opening.push(at);
		// Era 0's own splice head, standing: no era 2 site reads or rewrites it.
		rows[SPLICE + 'active/' + s.channelId] = JSON.stringify(
			bytes(
				pack({
					finalDigest: 'e0'.repeat(32),
					attempt: 'e1'.repeat(32),
					outpoint: at,
					stateNumber: '0',
					blockHash: 'e2'.repeat(32),
					blockHeight: 1,
					reconciling: false
				})
			)
		);
		const two = JSON.parse(rowsOf(s.store)[eraKey(s.channelId)]) as Record<
			string,
			unknown
		>;
		rows[eraKey(s.channelId)] = JSON.stringify({
			...two,
			index: 2,
			previous: {
				index: one.index,
				attempt: one.attempt,
				finalDigest: one.finalDigest
			}
		});
		s.store.transaction((tx) => {
			for (const [key, value] of Object.entries(rows)) tx.put(key, value);
		});
		planted.push(rows);
	}
	return { era, planted, opening };
};

describe('SP7: asset, plain, asset (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("era 2 splices through every member and adopts at its own head, and era 0's head and every row of eras 0 and 1 stay as they were, byte for byte", async () => {
		const { era, planted } = await apaWorld();
		const before = era.seats.map((s) => rowsOf(s.store));
		for (const s of era.seats) {
			const e = eras.spliceEra(s.store, s.channelId) as eras.ConversionEra;
			expect([e.kind, e.index], s.name).to.deep.equal(['conversion', 2]);
		}
		const out = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: seedDigest(era),
			parents: seedParents(era),
			until: 'adopted'
		});
		for (const [i, s] of era.seats.entries()) {
			const rows = rowsOf(s.store);
			expect(headOf(rows, era)?.outpoint, s.name).to.equal(
				out.child[0].outpoint
			);
			for (const [key, value] of Object.entries(planted[i]))
				if (key !== eraKey(s.channelId))
					expect(rows[key], s.name + ' ' + key).to.equal(value);
			for (const [key, value] of Object.entries(before[i]))
				if (key.startsWith('dual-opening/'))
					expect(rows[key], s.name + ' ' + key).to.equal(value);
		}
	});

	it("an era 0 splice of the same channel never adopts into era 2: the candidate's receipts walk to the opening, not the current era", async () => {
		const { era, opening } = await apaWorld();
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			const zero = copyOf(s, {
				...rows,
				...eraZeroReceipt(s, era, rows, opening[s.me])
			});
			const o = {
				channelId: s.channelId,
				finalDigest: 'e5'.repeat(32),
				fundingTxid: 'e8'.repeat(32),
				fundingOutputIndex: 0,
				blockHash: era.x.block.hash,
				blockHeight: era.x.block.height
			};
			for (const [mode, run] of [
				[
					'verify',
					(): Promise<void> =>
						zero.wallet.verifySpliceFunding(observed(o, 'verify'))
				],
				[
					'adopt',
					(): Promise<void> =>
						zero.wallet.confirmSpliceFunding(observed(o, 'adopt'))
				]
			] as const)
				expect(await outcome(run), s.name + ' ' + mode).to.deep.equal(
					throws(T.noAdmission)
				);
		}
	});

	it("a splice of another conversion era of the channel never adopts into the current one: the candidate's receipts walk to a conversion era whose final digest is not the current era's", async () => {
		const era = await world(1, '4');
		const other = await world(2, '0');
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			// Another conversion to an asset of this channel, live and with
			// its own funding: world 2's record and parts, relabelled.
			const o = other.seats[s.me];
			const from = rowsOf(o.store);
			const planted: Rows = {};
			for (const [key, value] of Object.entries(from))
				if (key === attemptKey(o.attempt))
					planted[key] = JSON.stringify({
						...(JSON.parse(value) as Record<string, unknown>),
						channelId: s.channelId
					});
				else if (key.startsWith(attemptKey(o.attempt) + '/'))
					planted[key] = value;
			const y = partsOf(from, o.attempt);
			const copy = copyOf(s, {
				...rows,
				...planted,
				...eraZeroReceipt(s, era, rows, y.outpoint)
			});
			const walked = eras.claimEra(
				eras.storeRows(copy.store),
				eras.storeKeys(copy.store),
				s.channelId,
				'e8'.repeat(32) + ':0'
			);
			expect(
				walked?.kind === 'conversion' ? walked.finalDigest : walked?.kind,
				s.name + ' walked'
			).to.equal(y.record.finalDigest);
			const obs = {
				channelId: s.channelId,
				finalDigest: 'e5'.repeat(32),
				fundingTxid: 'e8'.repeat(32),
				fundingOutputIndex: 0,
				blockHash: era.x.block.hash,
				blockHeight: era.x.block.height
			};
			for (const [mode, run] of [
				[
					'verify',
					(): Promise<void> =>
						copy.wallet.verifySpliceFunding(observed(obs, 'verify'))
				],
				[
					'adopt',
					(): Promise<void> =>
						copy.wallet.confirmSpliceFunding(observed(obs, 'adopt'))
				]
			] as const)
				expect(await outcome(run), s.name + ' ' + mode).to.deep.equal(
					throws(T.noAdmission)
				);
		}
	});
});

describe("the engine's seed member and seed context (#2151 T5b4b, E17 and E18, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);
	before(function () {
		if (!revocable() || !internals()?.children || !internals()?.head)
			return this.skip();
	});

	it("E17's member: in the four role rows at N = 0 and N = 4, the record writer's member (SQL:5799-5803) is an asset exit branch the engine validates, with every field of IAssetSpliceExitBranch", async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const)
			for (const w of [1, 2] as const) {
				const era = await world(w, N);
				for (const s of era.seats) {
					const member = memberOf(s);
					engine.children!.validateAssetExitBranch(copyJson(member));
					expect(Object.keys(member).sort(), s.name).to.deep.equal([
						'funding',
						'fundingProofs',
						'fundingRoot',
						'fundingTxid',
						'localCommitment',
						'localProofs',
						'localRecovery',
						'minimumDepth',
						'outputIndex',
						'remoteCommitment',
						'remoteProofs',
						'remoteRecovery'
					]);
				}
			}
	});

	it("E17: in the four role rows at N = 0 and N = 4, the parent branch each path retains is the record writer's member field for field, the seed view is the member by section 2's table, and the loader's outpoint, root, depth, exits' proofs and leaves are the member's", async () => {
		const engine = internals()!;
		let rows = 0;
		for (const N of ['0', '4'] as const)
			for (const w of [1, 2] as const) {
				const era = await world(w, N);
				const prior = seedDigest(era);
				const record = recordAt(era.seats[0]);
				for (const s of era.seats) {
					const member = memberOf(s);
					// The member as the engine validates a branch of its own.
					engine.children!.validateAssetExitBranch(copyJson(member));
					// (c) The loader, through SG.
					const ctx = contextOf(s, record, era.N, prior, 0xea);
					const origin = await loadWalletSpliceParent(
						s.p.s.wallet,
						s.store,
						ctx
					);
					const p = origin.parent;
					expect(
						display(p.oldOutpoint.hash) + ':' + p.oldOutpoint.index,
						s.name
					).to.equal(member.fundingTxid + ':' + member.outputIndex);
					expect(hex(p.oldFundingRoot), s.name).to.equal(member.fundingRoot);
					expect(origin.minimumDepth, s.name).to.equal(member.minimumDepth);
					for (const side of ['local', 'remote'] as const) {
						const exit = origin.parentExits[side];
						const recovery =
							side === 'local' ? member.localRecovery : member.remoteRecovery;
						expect(exit.proofs, s.name + ' ' + side).to.equal(
							side === 'local' ? member.localProofs : member.remoteProofs
						);
						expect(copyJson(exit.toLocal ?? null)).to.deep.equal(
							recovery.toLocal
						);
						expect(copyJson(exit.toRemote ?? null)).to.deep.equal(
							recovery.toRemote
						);
					}
					// (b) The seed view at N >= 1.
					if (era.N > 0n)
						expect(
							copyJson(loadSecuredSpliceInventory(s.store, ctx)),
							s.name
						).to.deep.equal({
							...seedViewOf(s),
							fundingProofs: Buffer.from(member.fundingProofs, 'hex').toString(
								'base64'
							)
						});
				}
				// (a) Each path's retained parent branch.
				const out = await spliceOf(era, {
					tag: nextTag(),
					initiator: w - 1,
					select: spliceOut(era),
					stateNumber: era.N,
					priorDigest: prior,
					parents: seedParents(era),
					until: 'retained'
				});
				for (const [i, s] of era.seats.entries()) {
					expect(
						copyJson(out.receipts[i].parent),
						`${s.name} retained parent`
					).to.deep.equal(memberOf(s));
					engine.children!.validateAssetExitBranch(
						copyJson(out.receipts[i].parent)
					);
					rows++;
				}
			}
		expect(rows).to.equal(8);
	});

	it("E18's engine half: assetSpliceUpdateHead over a stub with one asset record names committed at N, and spliceBoundDigest binds none at 0 and the seed digest at 4", async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const digest = hex(
					seedDigest(era) ??
						engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
				);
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
						digest
					}
				};
				const store = {
					loadFinalOpening: (): object => ({ isInitiator: s.me === 0 }),
					canSpliceDualFundedAssets: true,
					loadFinalChannelTypeRecords: (id: string): unknown[] =>
						id === s.channelId ? [record] : [],
					readAssetSpliceJournal: (): { records: unknown[] } => ({
						records: []
					})
				};
				const head = engine.head!.assetSpliceUpdateHead(store, s.channelId);
				expect(head.committed?.height, s.name).to.equal(N);
				expect(head.committed?.digest, s.name).to.equal(digest);
				const history = engine.seed!.assetUpdateHistory(store, s.channelId);
				const binds = engine.seed!.spliceBoundDigest(
					history.seedHeight,
					head.committed
				);
				expect(binds, s.name).to.equal(N === '0' ? undefined : digest);
			}
		}
	});

	it('E18: checkCurrent and the seed loaders accept exactly what the engine binds, none at 0 and the seed digest at 4, and refuse 0 with a prior, 4 without one, and a context at 3 on an era seeded at 4', async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const digest = hex(
					seedDigest(era) ??
						engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
				);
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
						digest
					}
				};
				const store = {
					loadFinalOpening: (): object => ({ isInitiator: s.me === 0 }),
					canSpliceDualFundedAssets: true,
					loadFinalChannelTypeRecords: (id: string): unknown[] =>
						id === s.channelId ? [record] : [],
					readAssetSpliceJournal: (): { records: unknown[] } => ({
						records: []
					})
				};
				const head = engine.head!.assetSpliceUpdateHead(store, s.channelId);
				expect(head.committed?.height, s.name).to.equal(N);
				expect(head.committed?.digest, s.name).to.equal(digest);
				const history = engine.seed!.assetUpdateHistory(store, s.channelId);
				const binds = engine.seed!.spliceBoundDigest(
					history.seedHeight,
					head.committed
				);
				expect(binds, s.name).to.equal(N === '0' ? undefined : digest);
				const record0 = recordAt(s);
				const at = (state: bigint, prior?: string): Outcome =>
					syncOutcome(() =>
						checkCurrent(
							s.store,
							contextOf(
								s,
								record0,
								state,
								prior ? unhex(prior) : undefined,
								0xe9
							)
						)
					);
				expect(at(BigInt(N), binds), s.name + ' bound').to.deep.equal({
					value: s.me === 0 ? 'initiator' : 'acceptor'
				});
				if (N === '0')
					expect(at(0n, digest), s.name + ' 0 with a prior').to.deep.equal(
						throws(T.state)
					);
				else {
					expect(
						copyJson(
							loadSecuredSpliceInventory(
								s.store,
								contextOf(s, record0, 4n, unhex(binds!), 0xe9)
							)
						).outpoint,
						s.name
					).to.equal(record0);
					expect(at(4n), s.name + ' 4 without a prior').to.deep.equal(
						throws(T.state)
					);
					expect(at(3n, digest), s.name + ' 3').to.deep.equal(throws(T.state));
				}
			}
		}
	});
});

/** The engine's receipt gate and import of a generation 5 claim (`chain/asset-payout-receipt.js`), undefined on an engine without them. */
const enginePayouts = ():
	| {
			retainAssetPayout(
				storage: object,
				provider: object,
				id: string,
				parent: string,
				index: number,
				tx: Transaction
			): Transaction;
			confirmAssetPayout(
				storage: object,
				provider: object,
				id: string,
				parent: string,
				index: number
			): (spend: Transaction) => Promise<boolean>;
	  }
	| undefined => {
	try {
		const load = createRequire(__filename);
		return load(
			path.join(
				path.dirname(load.resolve('beignet/lightning')),
				'chain/asset-payout-receipt.js'
			)
		) as ReturnType<typeof enginePayouts>;
	} catch {
		return undefined;
	}
};
/** A plain opening transaction this host never saw: a channel opened plain's, as the engine names its candidate. */
const PLAIN_OPENING = ((): string => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.alloc(32, 9), 0);
	tx.addOutput(
		Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 8)]),
		100_000
	);
	return tx.toHex();
})();
const candidateOf = (s: Seat): IOpeningCandidate => ({
	channelId: s.channelId,
	fundingTxHex: PLAIN_OPENING,
	fundingOutputIndex: 0,
	isInitiator: s.me === 0,
	minimumDepth: 3,
	inputs: []
});
/** A lineage edge from `parent` to `funding`, outpoints `txid:index`. */
const edge = (
	parent: string,
	funding: string,
	fundingTxHex: string
): WalletFundingHop => {
	const [parentTxid, p] = parent.split(':');
	const [fundingTxid, f] = funding.split(':');
	return {
		parentTxid,
		parentOutputIndex: Number(p),
		fundingTxid,
		fundingOutputIndex: Number(f),
		fundingTxHex
	};
};
/** The engine's lineage of a claim on a child of the era (AOV:487-495, :704): the record edge, then the splice edge. */
const childLineage = (s: Seat, out: Spliced): WalletFundingHop[] => {
	const x = partsOf(rowsOf(s.store), s.attempt);
	return [
		edge(
			x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
			x.outpoint,
			x.b.funding.fundingTxHex
		),
		edge(x.outpoint, out.child[0].outpoint, out.candidate.toHex())
	];
};
/** The penalty's remedy key of seat `s` against its peer's commitment at `state` over `funding` (BOLT 3, then per funding, state and issuance). */
const remedyOf = (
	s: Seat,
	peerView: UpdateHolder,
	state: bigint,
	funding: string
): ((assetId: string) => Buffer) => {
	const at = 70 + (1 - s.me) + 2 * Number(state);
	expect(pub(at), s.name).to.deep.equal(peerView.point);
	const order = BigInt(
		'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
	);
	const scalar = (raw: Buffer): bigint => BigInt('0x' + hex(raw));
	const basepoint = pub(55 + s.me);
	const revocation = Buffer.from(
		(
			(scalar(secret(55 + s.me)) *
				scalar(encoding.sha256(Buffer.concat([basepoint, peerView.point]))) +
				scalar(secret(at)) *
					scalar(encoding.sha256(Buffer.concat([peerView.point, basepoint])))) %
			order
		)
			.toString(16)
			.padStart(64, '0'),
		'hex'
	);
	expect(
		Buffer.from(ecc.pointFromScalar(revocation, true)!),
		s.name
	).to.deep.equal(peerView.keys.revocationPubkey);
	const [txid, index] = funding.split(':');
	return (assetId: string): Buffer => {
		const i = Buffer.alloc(4),
			height = Buffer.alloc(8);
		i.writeUInt32BE(Number(index));
		height.writeBigUInt64BE(state);
		return Buffer.from(
			ecc.privateAdd(
				revocation,
				encoding.taggedHash(
					'Beignet/AssetPayoutRevocation/v1',
					Buffer.concat([
						peerView.keys.revocationPubkey,
						unhex(s.channelId),
						unhex(txid),
						i,
						height,
						unhex(assetId)
					])
				)
			)!
		);
	};
};
type Holder = 'local' | 'remote';
/** The claim kinds of a device: the taker its own balance outputs, the giver a penalty on the taker's commitment. */
const kindsOf = (
	s: Seat
): { holder: Holder; penalty: boolean; name: string }[] =>
	s.taker
		? [
				{ holder: 'local', penalty: false, name: 'holder local' },
				{ holder: 'remote', penalty: false, name: 'holder remote' }
			]
		: [{ holder: 'remote', penalty: true, name: 'a penalty' }];
/** A claim of shape (iii) on a real child's commitment of `holder` at its splice's state, as the engine hands it (AOV:588-618). */
const childClaim = (
	s: Seat,
	out: Spliced,
	holder: Holder,
	penalty: boolean
): IAssetOpeningPayout => {
	const i = s.me;
	const b = out.receipts[i].candidate;
	const local = holder === 'local';
	const proofs = local ? b.localProofs : b.remoteProofs;
	const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
	const outputIndex = penalty
		? decoded.localAssets[0].proof.inclusionProof.outputIndex
		: (local ? b.localRecovery : b.remoteRecovery).ownedOutputIndex!;
	const member = {
		fundingTxid: b.fundingTxid,
		fundingOutputIndex: b.outputIndex
	};
	const v = out.views[i].candidate[holder] as UpdateHolder;
	const state = BigInt(out.receipts[i].stateNumber);
	const remedy = penalty
		? remedyOf(s, v, state, b.fundingTxid + ':' + b.outputIndex)
		: undefined;
	return {
		walletGeneration: 5,
		fundingLineage: childLineage(s, out),
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: String(state),
			revocationPubkey: Buffer.from(v.keys.revocationPubkey)
		},
		...(remedy && {
			revocation: {
				signVirtual: (assetId: string, digest: Buffer): Buffer =>
					Buffer.from(ecc.signSchnorr(digest, remedy(assetId)))
			}
		}),
		splice: {
			finalDigest: hex(out.finalDigest),
			stateNumber: String(state),
			generation: 'candidate' as const,
			...member
		},
		candidate: candidateOf(s),
		fundingProofs: unhex(b.fundingProofs),
		exitProofs: unhex(proofs),
		holder,
		parent: Transaction.fromHex(local ? b.localCommitment : b.remoteCommitment),
		outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)]
	} as IAssetOpeningPayout;
};
/** What `PayoutWallet.restoreOutputReceipt` was handed: the locator's funding and the conversion flag, by call. */
const restores: { openingOutpoint: string; conversion: unknown }[] = [];
const restoreOf = PayoutWallet.prototype.restoreOutputReceipt;
before(() => {
	PayoutWallet.prototype.restoreOutputReceipt = function (
		this: PayoutWallet,
		...args: Parameters<PayoutWallet['restoreOutputReceipt']>
	): Promise<void> {
		restores.push({
			openingOutpoint: args[0].openingOutpoint,
			conversion: args[5]
		});
		return restoreOf.apply(this, args);
	};
});
after(() => {
	PayoutWallet.prototype.restoreOutputReceipt = restoreOf;
});
/**
 * A real claim `ctx` of seat `s`: its commitment published on the era's
 * chain, the claim built and signed by the host, answered by the host's
 * receipt gate as the engine's `retainAssetPayout` asks before it
 * publishes, mined, and imported by the engine's `confirmAssetPayout`
 * through the host's real `restoreOutputReceipt`: the payout wallet's own
 * timer has not run, so the engine's call imports first.
 */
const claimThrough = async (
	era: Era,
	s: Seat,
	ctx: IAssetOpeningPayout,
	funding: string
): Promise<{ imported: boolean; restore: (typeof restores)[number] }> => {
	const engine = enginePayouts()!;
	const env = era.x.env;
	await env.wallet.broadcast(proof.decodeTx(ctx.parent.toBuffer()));
	const chain = s.p.s.wallet.chain as unknown as {
		isAnchorUnspent(
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean>;
	};
	const unspent = chain.isAnchorUnspent;
	const before = unspent.bind(chain);
	chain.isAnchorUnspent = async (op, pk): Promise<boolean> =>
		op.hash.equals(ctx.parent.getHash())
			? !!ctx.parent.outs[op.index]?.script.equals(pk)
			: before(op, pk);
	const freighter = s.p.s.wallet.freighter as unknown as Record<
		string,
		unknown
	>;
	const importProof = freighter.importProof;
	freighter.importProof = async (): Promise<object> => ({});
	try {
		const payout = await s.wallet.recoverOutput(ctx);
		expect(payout, s.name).to.be.instanceOf(Transaction);
		const key =
			'dual-opening/payout/' +
			s.channelId +
			'/' +
			ctx.parent.getId() +
			'/' +
			ctx.outputIndex;
		const record = JSON.parse(
			s.store.transaction((tx) => tx.get(key))!
		) as PendingPayout;
		expect(record.fundingLineage, s.name).to.deep.equal(ctx.fundingLineage);
		expect(
			s.wallet.outputRecoveryReceipt(
				s.channelId,
				ctx.parent.getId(),
				ctx.outputIndex,
				payout!
			),
			s.name + ' gate'
		).to.deep.equal(
			payoutReceiptBytes(
				s.channelId,
				ctx.parent.getId(),
				ctx.outputIndex,
				record
			)
		);
		let kept: { transaction: Buffer; receipt: Buffer } | undefined;
		const storage = {
			assetOpeningPayout: (
				_id: string,
				_parent: string,
				raw: Buffer,
				_index: number,
				receipt: Buffer
			): Buffer => {
				kept = { transaction: raw, receipt };
				return raw;
			},
			assetOpeningPayoutReceipt: (): typeof kept => kept
		};
		expect(
			engine
				.retainAssetPayout(
					storage,
					s.wallet,
					s.channelId,
					ctx.parent.getId(),
					ctx.outputIndex,
					payout!
				)
				.getId(),
			s.name + ' published'
		).to.equal(payout!.getId());
		const sweep = proof.decodeTx(payout!.toBuffer());
		await env.wallet.broadcast(sweep);
		await env.chain.waitForConfirmation(sweep, 1);
		const locator = s.store.transaction((tx) =>
			originalDualRecoveryLocator(tx, s.channelId, funding)
		)!;
		expect(
			readPayoutReceipt(
				locator,
				ctx.parent.getId(),
				ctx.outputIndex,
				payout!,
				kept!.receipt
			).fundingLineage,
			s.name
		).to.deep.equal(ctx.fundingLineage);
		restores.length = 0;
		const imported = await engine.confirmAssetPayout(
			storage,
			s.wallet,
			s.channelId,
			ctx.parent.getId(),
			ctx.outputIndex
		)(payout!);
		return { imported, restore: restores[0] };
	} finally {
		chain.isAnchorUnspent = unspent;
		freighter.importProof = importProof;
	}
};

describe("SP6: T5b4a's readers over the children of real splices (#2151 T5b4b)", function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("the ledger, the view and the walk over a real child: pending, its fields from its own splice's rows, then adopted as the era's root, in both role worlds", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: w - 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: seedDigest(era),
				parents: seedParents(era),
				until: 'signed'
			});
			const record = recordAt(era.seats[0]);
			const child = out.child[0].outpoint;
			const check = (s: Seat, live: string[]): void => {
				const read = liveFundings(
					s.store,
					s.channelId,
					enrolledEra(conversionOf(s))
				);
				expect(read.live, s.name).to.deep.equal(live);
				const f = read.candidates.get(child)!;
				const i = s.me;
				const prefix = spliceKey(out.ctx[i].attempt);
				const inv = readSpliceRecord<{
					keys: [string, string];
					balances: { assetId: string; initiator: string; acceptor: string }[];
				}>(s.store, prefix + 'inventory');
				const mi = out.ctx[i].isInitiator ? 0 : 1;
				const ps = conversionOf(s).participants()!;
				expect(f.keys, s.name).to.deep.equal([inv.keys[mi], inv.keys[1 - mi]]);
				expect(f.payouts, s.name).to.deep.equal([
					ps[s.me].payoutKey,
					ps[1 - s.me].payoutKey
				]);
				const side = mi ? 'acceptor' : 'initiator',
					other = mi ? 'initiator' : 'acceptor';
				expect(f.balances, s.name).to.deep.equal(
					inv.balances.map((b) => ({
						id: b.assetId,
						local: b[side],
						peer: b[other]
					}))
				);
				const read2 = readProfileChannel(s.store, unhex(s.channelId), [])!;
				expect(
					read2.view.fundings.map((x) => x.outpoint),
					s.name + ' view'
				).to.deep.equal(live);
				const walked = eras.claimEra(
					eras.storeRows(s.store),
					eras.storeKeys(s.store),
					s.channelId,
					child
				);
				expect(
					walked && [walked.kind, (walked as eras.ConversionEra).finalDigest],
					s.name + ' walk'
				).to.deep.equal(['conversion', conversionOf(s).finalDigest]);
			};
			for (const s of era.seats) check(s, [record, child]);
			await mineOf(era, out);
			await adoptOf(era, out);
			for (const s of era.seats) check(s, [child]);
		}
	});

	it("(iii) on a real adopted child's commitment, each holder's claim and a penalty, and (ii) on the child after a round: each answered with the era's locator, through the engine's receipt gate and the real import, the original device's import taking the conversion flag", async function () {
		if (!enginePayouts()) return this.skip();
		let claimed = 0;
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			const record = recordAt(era.seats[0]);
			for (const s of era.seats)
				for (const kind of kindsOf(s)) {
					const ctx = childClaim(s, out, kind.holder, kind.penalty);
					const done = await claimThrough(era, s, ctx, out.child[0].outpoint);
					expect(done.imported, `${s.name} ${kind.name}`).to.equal(true);
					expect(done.restore, `${s.name} ${kind.name}`).to.deep.equal({
						openingOutpoint: record,
						conversion: true
					});
					claimed++;
				}
		}
		// (ii): the child's own round above the seed, claimed by the taker.
		const era = await world(2, '4');
		const prior = seedDigest(era)!;
		const out = await spliceOf(era, {
			tag: nextTag(),
			initiator: 1,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: prior,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = out.child[0].outpoint;
		const ran = await runEraRound(
			era,
			childFunding(era, out),
			feeRound(5n, sha(era.name + ' child 5'), prior)
		);
		const s = taker(era);
		const round = ran.rounds[s.me];
		const receipt = loadWalletUpdateReceipt(
			s.store,
			s.channelId,
			hex(round.digest),
			'5',
			child
		);
		for (const holder of ['local', 'remote'] as const) {
			const local = holder === 'local';
			const proofs = local ? receipt.localProofs : receipt.remoteProofs;
			const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
			const own = local ? decoded.localAssets : decoded.remoteAssets;
			const [fundingTxid, index] = child.split(':');
			const member = { fundingTxid, fundingOutputIndex: Number(index) };
			const ctx = {
				walletGeneration: 5,
				fundingLineage: childLineage(s, out),
				virtualPayout: {
					channelId: s.channelId,
					...member,
					stateNumber: '5',
					revocationPubkey: Buffer.from(
						round.members[0][holder].keys.revocationPubkey
					)
				},
				update: { roundDigest: hex(round.digest), stateNumber: '5', ...member },
				candidate: candidateOf(s),
				fundingProofs: unbytes(receipt.fundingProofs),
				exitProofs: unhex(proofs),
				holder,
				parent: Transaction.fromHex(
					local ? receipt.localCommitment : receipt.remoteCommitment
				),
				outputIndex: own[0].proof.inclusionProof.outputIndex,
				delay: local ? 12 : 1,
				feeRate: 1,
				signSweep: (): Buffer[] => [Buffer.alloc(64)]
			} as IAssetOpeningPayout;
			const done = await claimThrough(era, s, ctx, child);
			expect(done.imported, s.name + ' (ii) ' + holder).to.equal(true);
			expect(done.restore, s.name + ' (ii) ' + holder).to.deep.equal({
				openingOutpoint: recordAt(s),
				conversion: true
			});
			claimed++;
		}
		expect(claimed).to.equal(8);
	});

	it("the import's conversion flag: never on a restored device, which holds the backup's locator, nor for an opening era's claim", async () => {
		const { era, opening } = await apaWorld();
		for (const s of era.seats) {
			const record = recordAt(s);
			const locator = s.store.transaction((tx) =>
				originalDualRecoveryLocator(tx, s.channelId, record)
			)!;
			const payout = new Transaction();
			payout.addInput(Buffer.alloc(32, 3), 0);
			payout.addOutput(Buffer.alloc(34, 1), 1000);
			// An opening era's claim on the original device: the opening's locator, no flag.
			restores.length = 0;
			await outcome(() =>
				s.wallet.restoreOutputReceipt(
					s.channelId,
					'aa'.repeat(32),
					0,
					payout,
					Buffer.alloc(8)
				)
			);
			expect(restores, s.name + ' opening').to.deep.equal([
				{ openingOutpoint: opening[s.me], conversion: false }
			]);
			// A restored device of the era's own locator: no flag.
			const restored = copyOf(s, {
				...rowsOf(s.store),
				'tap/channel/v1/restored': '{}',
				['tap/recovery/v1/dual-opening/' + s.channelId]: JSON.stringify(locator)
			});
			restores.length = 0;
			await outcome(() =>
				restored.wallet.restoreOutputReceipt(
					s.channelId,
					'aa'.repeat(32),
					0,
					payout,
					Buffer.alloc(8)
				)
			);
			expect(restores, s.name + ' restored').to.deep.equal([
				{ openingOutpoint: record, conversion: false }
			]);
		}
	});
});
