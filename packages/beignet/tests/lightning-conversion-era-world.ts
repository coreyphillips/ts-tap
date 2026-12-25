import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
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
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { lightningStore } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import { seedRequests } from '../src/lightning-conversion-exits';
import {
	storedConversionLocal,
	type ConversionProposal
} from '../src/lightning-conversion-propose';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	fundingFiles,
	hex,
	pack,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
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
import { loadConversionSpliceParent } from '../src/lightning-dual-splice-parent';
import {
	type SelectWalletSplice,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	spliceKey
} from '../src/lightning-dual-splice-store';
import { updateOutputs } from '../src/lightning-dual-update-holder';
import type {
	MemberEvidence,
	UpdateChange,
	UpdateHolder,
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import {
	type AssetOpenPair,
	type IAssetConversionExitReceipt,
	type IAssetConversionHostExitViews,
	type IAssetConversionTerms,
	type IAssetExitBranch
} from '../src/lightning-engine';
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
	openerCostSats
} from './lightning-conversion-world';
import { fundingPrivateKey } from './lightning-dual-splice-test-keys';
import { base, bp, view } from './lightning-dual-update-fixture';
import { htlcSigner } from './lightning-dual-update-world';
import { fakeBackend } from './lightning-fakes';

// The views and claims build taproot outputs: this bitcoinjs-lib needs its
// curve when a file runs alone.
initEccLib(ecc);

/*
 * The worlds of a converted era's splices and of its conversion to bitcoin
 * (#2151 T5b4b, moved here unchanged but for `export` in #2151 T5b4c so
 * that lightning-conversion-second.test.ts runs over the same staging):
 * T4a2's chain staging confirmed to an asset in both role worlds, at a seed
 * of 0 and of 4, each device a seat with a funding wallet over its own
 * store; real splices of an era through the host's splice members, its
 * rounds, the corrupt seed members of the delayed-key pins, the record
 * writer's member, and the asset, plain, asset stand-in. One attempt list
 * and one counter for every file that stages here, so no two worlds of a
 * process share a candidate on the shared chain.
 */

export const NS = 'dual-conversion/v1/';
export const SPLICE = 'dual-splice/v1/';
export const eraKey = (channelId: string): string => NS + 'era/' + channelId;
export const attemptKey = (attempt: string): string =>
	NS + 'attempt/' + attempt;
export const partOf = (attempt: string, part: string): string =>
	attemptKey(attempt) + '/' + part;
export const mismatchKey = (finalDigest: string): string =>
	NS + 'seed-mismatch/' + finalDigest;

/** The texts these cases pin, each the host's own. */
export const T = {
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
export const revocable = (): boolean =>
	'assetPayoutRevocationKey' in native.channel;
export const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
export const pair = <V>(v: V[]): [V, V] => [v[0], v[1]];

/** The value given, or the code and text thrown. */
export type Outcome = { value: unknown } | { throws: string };
export const spoken = (error: unknown): string =>
	`${(error as TapError).code ? (error as TapError).code + ' ' : ''}${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
export const outcome = async (run: () => unknown): Promise<Outcome> => {
	try {
		return { value: await run() };
	} catch (error) {
		return { throws: spoken(error) };
	}
};
export const syncOutcome = (run: () => unknown): Outcome => {
	try {
		return { value: run() };
	} catch (error) {
		return { throws: spoken(error) };
	}
};
export const throws = (text: string): Outcome => ({ throws: text });

/** A store's rows under the namespaces the eras, rounds and claims read, by key. */
export type Rows = Record<string, string>;
export const rowsOf = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(
			['dual-opening/', 'dual-conversion/', 'dual-splice/', 'tap/'].flatMap(
				(at) => tx.keys(at).map((key): [string, string] => [key, tx.get(key)!])
			)
		)
	);
export const edited = (
	rows: Rows,
	key: string,
	change: (row: Record<string, unknown>) => unknown
): Rows => ({
	...rows,
	[key]: JSON.stringify(
		change(JSON.parse(rows[key]) as Record<string, unknown>)
	)
});
export const without = (rows: Rows, ...keys: string[]): Rows => {
	const out = { ...rows };
	for (const key of keys) delete out[key];
	return out;
};
/** A store over a fake backend holding `rows`. */
export const storeOf = (rows: Rows): lightning.LightningStore => {
	const store = lightningStore(fakeBackend());
	store.transaction((tx) => {
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});
	return store;
};
/** `store`'s rows replaced by `rows`, in one transaction. */
export const restore = (store: lightning.LightningStore, rows: Rows): void =>
	store.transaction((tx) => {
		for (const at of ['dual-opening/', 'dual-conversion/', 'dual-splice/'])
			for (const key of tx.keys(at)) if (!(key in rows)) tx.remove(key);
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});

/** The conversion parts of `attempt` in `rows`, decoded here as their writers wrote them. */
export interface Parts {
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
export const partsOf = (rows: Rows, attempt: string): Parts => {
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
export const engineSeedDigest = (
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
export const IDS: readonly [bigint, bigint] = [5n, 9n];

/** A seat: one device of a staged era, with a funding wallet over its own store and wallet. */
export interface Seat {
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
export const opened: DualFundingWallet[] = [];
after(() => {
	for (const w of opened) w.close();
});
export const NO_SPLICE: Seat['select'] = {
	assets: [],
	relativeSatoshis: 0n,
	maximumFeeSats: 0n
};
/** A funding wallet over seat `seat`'s store and its party's wallet, its policy the seat's `select`. */
export const walletOf = (seat: Seat): DualFundingWallet => {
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
export const seatOf = (x: Staged, p: Party, name: string): Seat => {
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
export interface Era {
	name: string;
	x: Staged;
	N: bigint;
	seats: [Seat, Seat];
}
export const eraAt = async (o: {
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
export interface ParentOf {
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
export const seedParent = (era: Era, s: Seat): ParentOf => {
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
export interface SpliceSpec {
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
export interface Spliced {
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
export const display = (hash: Buffer): string =>
	hex(Buffer.from(hash).reverse());
export const lockOf =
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
export const observed = (
	o: Omit<WalletSpliceObservation, 'currentLock'>,
	mode: 'verify' | 'adopt' | 'reconcile'
): WalletSpliceObservation => ({ ...o, currentLock: () => lockOf(mode)(o) });

/** A role's carrier in every commitment of the era: the opener pays the fee and anchors. */
export const carrier = (era: Era, msat: bigint, opener: boolean): number =>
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
export const spliceOf = async (era: Era, o: SpliceSpec): Promise<Spliced> => {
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
	// Each seat's bundle is version 2 (#245): the candidate's funding files
	// alone, so every splice, payout, claim and conversion over an era's
	// children reads that form.
	for (const f of funded) {
		const bundle = fundingFiles(f.fundingProofs);
		expect(bundle.version).to.equal(2);
		expect(
			bundle.files.every(
				(file) => proof.fileLastProof(file).inclusionProof.outputIndex === index
			)
		).to.equal(true);
	}
	expect(funded[1].fundingProofs).to.deep.equal(funded[0].fundingProofs);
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
export const mineOf = async (era: Era, result: Spliced): Promise<void> => {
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
export const adoptOf = async (era: Era, result: Spliced): Promise<void> => {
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
export const ATTEMPTS = [
	0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x23,
	0x24, 0x25, 0x26, 0x27, 0x29, 0x2a, 0x2b, 0x2c, 0x2d, 0x2e, 0x2f, 0x32, 0x33,
	0x36, 0x37, 0x38, 0x39, 0x3a, 0x3b, 0x3c, 0x3d, 0x3e, 0x3f, 0x42, 0x44, 0x45,
	0x46, 0x47, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x56, 0x57, 0x59, 0x5a, 0x5b,
	0x5c, 0x5d, 0x5e, 0x5f, 0x6b, 0x6c, 0x6d, 0x6e, 0x6f, 0x72, 0x73, 0x75, 0x76,
	0x77, 0x79, 0x7a, 0x7b, 0x7c, 0x7d, 0x7e, 0x7f, 0x83, 0x85, 0x86, 0x87, 0x8c,
	0x8d, 0x8e, 0x8f,
	// Room for both files that stage here in one process (#2151 T5b4c): bytes
	// no test file names, as T5b4b's were chosen.
	0x96, 0x97, 0x9c, 0x9d, 0x9e, 0x9f, 0xaa, 0xad, 0xae, 0xaf, 0xbc, 0xbf, 0xe0,
	0xf0, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa, 0xfb, 0xfd,
	// Room for the third, lightning-conversion-restore.test.ts (#2151 T7a):
	// bytes no test file names, none a splice tag (3 + 3k) and none in the
	// second conversions' 0xc0 to 0xdf.
	0x01, 0x02, 0x04, 0x05, 0x07, 0x08,
	// Room for the owned outputs' file beside the close file (#2151 T7b): with
	// both, the five files that stage here take 112 in one process on 0.47.4.
	// Bytes no test file uses as an attempt, none a splice tag (3 + 3k) and
	// none in the second conversions' 0xc0 to 0xdf. A file that adds worlds
	// here must add room too.
	0x0a, 0x0b, 0x0d, 0x0e, 0xac, 0xb0, 0xfe,
	// Room for the closes' files (#202 TC3), which stage four worlds more: 116
	// in one process on 0.47.4. Bytes chosen by the same rule.
	0x89, 0x8b, 0x95, 0x98, 0x9a, 0x9b, 0xbe, 0xeb
];
export let attempts = 0;
export let tags = 0;
/** The next byte of the shared list, for a world staged by its own builder (#2151 T7a). */
export const nextAttempt = (): number => {
	const attempt = ATTEMPTS[attempts++];
	if (attempt === undefined) throw Error('no attempt byte left');
	return attempt;
};
/** The next splice's tag: its attempt byte, and the next two its layout and final digest. */
export const nextTag = (): number => 3 + 3 * tags++;
/** A fresh converted era: world 1 (the taker the opener) or world 2 (the taker the acceptor, with a giver change), at a seed of 0 or 4. */
export const world = (w: 1 | 2, N: '0' | '4'): Promise<Era> => {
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
export const taker = (era: Era): Seat => era.seats.find((s) => s.taker)!;
export const giver = (era: Era): Seat => era.seats.find((s) => !s.taker)!;
/** The era's seed digest the engine binds a splice at N >= 1 to, with the seed ids 5 and 9; none at a seed of 0. */
export const seedDigest = (era: Era): Buffer | undefined => {
	const s = era.seats[0];
	return era.N > 0n
		? engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
		: undefined;
};
/** The era's one issuance. */
export const issuanceOf = (era: Era): Buffer =>
	Buffer.from(
		partsOf(rowsOf(era.seats[0].store), era.seats[0].attempt).assetId,
		'hex'
	);
/** A splice out: the taker withdraws `units` and 1,250 sats, its peer adds nothing. */
export const spliceOut =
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
export const spliceIn =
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
export const changeCoin = async (
	era: Era
): Promise<tapgarden.OwnedAssetRecord> => {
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
export const seedParents = (era: Era): [ParentOf, ParentOf] => [
	seedParent(era, era.seats[0]),
	seedParent(era, era.seats[1])
];
/** A splice context of seat `s` over `parent` at `state`, the splice's initiator by `initiator`. */
export const contextOf = (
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
export const copyOf = (s: Seat, rows: Rows): Seat => {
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
export interface EraFunding {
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
export const CANDIDATE: [number, number] = [63, 64];
export const recordFunding = (era: Era): EraFunding => {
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
export const childFunding = (era: Era, c: Spliced): EraFunding => ({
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
export interface Logical {
	offerer: number;
	id: bigint;
	units: bigint;
	preimage: Buffer;
}
export const htlcOf = (
	l: Logical,
	me: number,
	assetId: string
): UpdateHtlc => ({
	id: l.id,
	offeredBy: l.offerer === me ? 'local' : 'peer',
	amountMsat: 2_000_000n,
	paymentHash: encoding.sha256(l.preimage),
	cltvExpiry: 180 + l.offerer,
	allocations: l.units ? [{ assetId, units: l.units }] : []
});
export const addOf = (
	l: Logical,
	me: number,
	assetId: string
): UpdateChange => ({
	kind: 'add',
	htlc: htlcOf(l, me, assetId)
});
export const fulfilOf = (l: Logical, me: number): UpdateChange => ({
	kind: 'fulfill',
	offeredBy: l.offerer === me ? 'local' : 'peer',
	id: l.id,
	preimage: l.preimage
});
/** A round of the era: its height and digests, and its changes and live HTLCs by opener index. */
export interface RoundSpec {
	state: bigint;
	digest: Buffer;
	priorDigest?: Buffer;
	changes: (me: number) => UpdateChange[];
	htlcs: (me: number) => UpdateHtlc[];
}
export const sha = (text: string): Buffer =>
	encoding.sha256(Buffer.from(text, 'utf8'));
/**
 * Seat `s`'s round over `f`, as T5b3's world runs it: the member from the
 * funding, its keys by opener index, the channel's basepoints by opener
 * index, generation 5 and the opener role, and each holder's view from
 * the update world's builder over the funding's own output.
 */
export const eraRound = (s: Seat, f: EraFunding, o: RoundSpec): UpdateRound => {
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
export const eraExact = (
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
export interface Ran {
	rounds: UpdateRound[];
	exact: { local: Transaction; remote: Transaction }[];
	/** Each seat's member evidence, its HTLC signatures among it (#2151 T7a). */
	evidence: MemberEvidence[];
}
/** One round over `f` at both seats: each side's check, both view signatures, HTLC signatures and verification, then each side's peer view and its own secured. */
export const runEraRound = async (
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
	const evidence = verified.map((v) => v[0]);
	for (const [i, s] of at.entries()) {
		const m = rounds[i].members[0],
			e = evidence[i];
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
	return { rounds, exact, evidence };
};
/** A round's member at seat `s` as the parent of a splice over it: its views and exact commitments. */
export const roundParent = (s: Seat, f: EraFunding, ran: Ran): ParentOf => {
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
export const paidRounds = async (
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
export const corruptSeed = async (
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
export const sharesOf = (s: Seat, tag: number): string[] =>
	s.store.transaction((tx) =>
		tx
			.keys(SPLICE + spliceKey(Buffer.alloc(32, tag)))
			.filter((k) =>
				/(exit-shares|live-exits\/(local|local-htlcs|partials))$/.test(k)
			)
	);

/** A conversion era's own splice head row in `rows`, or undefined. */
export const headOf = (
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
export const activeOf = (rows: Rows, channelId: string): string | undefined =>
	rows[SPLICE + 'active/' + channelId];
/** The era of seat `s` as the splice sites read it. */
export const conversionOf = (s: Seat): eras.ConversionEra =>
	eras.readAssetEra(eras.storeRows(s.store), s.channelId) as eras.ConversionEra;

/** The three holds no head names, written on the era's own record as each hold's writer keeps it. */
export const holdsOf = (era: Era, s: Seat): { name: string; rows: Rows }[] => {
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

/** The splice rows an adoption added over `before`, by key. */
export const adoptedRows = (after: Rows, before: Rows): Rows =>
	Object.fromEntries(
		Object.entries(after).filter(
			([key, value]) => key.startsWith(SPLICE) && before[key] !== value
		)
	);

/** The query a parent loader takes from seat `s` at `state` over `outpoint`. */
export const queryOf = (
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
export const recordAt = (s: Seat): string =>
	partsOf(rowsOf(s.store), s.attempt).outpoint;

/** `rows` with seat `s`'s conversion plan changed by `change`, as its writer packs it. */
export const planned = (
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
export const pairedOf = (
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
export const boundOf = (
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
export const rebundled = (rows: Rows, s: Seat): Rows =>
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
export const receipted = (
	rows: Rows,
	s: Seat,
	change: (b: IAssetExitBranch) => IAssetExitBranch
): Rows =>
	edited(rows, partOf(s.attempt, 'exits'), (e) => ({
		...e,
		candidate: change(e.candidate as IAssetExitBranch)
	}));
/** `wallet` whose asset listing `change` rewrites. */
export const withAssets = (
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
export const withChain = async <V>(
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
export const memberOf = (
	s: Seat
): Omit<IAssetExitBranch, 'type' | 'feeratePerKw'> => {
	const {
		type: _type,
		feeratePerKw: _feerate,
		...member
	} = partsOf(rowsOf(s.store), s.attempt).b;
	return copyJson(member);
};
/** The seed view section 2's table builds for seat `s`, from the member and T5b3's seed ledger. */
export const seedViewOf = (s: Seat): Record<string, unknown> => {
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

/** A round of the era over each of `fundings`, at seat `s`: the members of a round over a pending child too. */
export const roundOver = (
	s: Seat,
	fundings: EraFunding[],
	o: RoundSpec
): UpdateRound => {
	const rounds = fundings.map((f) => eraRound(s, f, o));
	return { ...rounds[0], members: rounds.map((r) => r.members[0]) };
};
/** A fee round with no HTLC, at `state` over `prior`. */
export const feeRound = (
	state: bigint,
	digest: Buffer,
	prior: Buffer
): RoundSpec => ({
	state,
	digest,
	priorDigest: prior,
	changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
	htlcs: () => []
});

/**
 * A CONSTRUCTED splice receipt of the channel at `era`'s seed state, its
 * parent at `parent`, as SX and SLE write one (the pointer and the
 * attempt's JSON receipt), with a prior of its own and a candidate no era
 * holds: on asset, plain, asset with `parent` the opening's funding, an era
 * 0 splice at era 0's top height N, which is era 2's seed.
 */
export const eraZeroReceipt = (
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
export const apaWorld = async (): Promise<{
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
