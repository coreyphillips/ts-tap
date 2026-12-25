import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import { createRequire } from 'module';
import path from 'path';
import {
	initEccLib,
	payments as bitcoinPayments,
	script as bitcoinScript,
	Transaction
} from 'bitcoinjs-lib';
import {
	asset,
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapscript,
	type TapError
} from 'ts-tap';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { lightningStore } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import type { ConversionLocalPlan } from '../src/lightning-conversion-propose';
import {
	originalDualRecoveryLocator,
	type DualRecoveryLocator
} from '../src/lightning-dual-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	hex,
	ownedScript,
	pack,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import { payoutReceiptBytes } from '../src/lightning-dual-payout-receipt';
import * as spliceExits from '../src/lightning-dual-splice-exits';
import type { WalletSpliceExitReceipt } from '../src/lightning-dual-splice-exits';
import type {
	LocalSplice,
	SpliceProposal
} from '../src/lightning-dual-splice-proposal';
import {
	retainSplice,
	type ActiveSplice,
	type SpliceInventory
} from '../src/lightning-dual-splice-store';
import {
	enrolledEra,
	liveFundings,
	type FundingInventory
} from '../src/lightning-dual-update-state';
import type {
	MemberEvidence,
	UpdateChange,
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import type {
	IAssetConversionExitReceipt,
	IAssetConversionHostExitViews,
	IAssetConversionRevert,
	IAssetConversionTerms,
	IAssetExitBranch,
	IAssetOpeningHtlcPayout,
	IAssetOpeningPayout,
	IOpeningCandidate,
	ITaprootLeafSpend,
	WalletFundingHop
} from '../src/lightning-engine';
import { scripts } from '../src/lightning-engine';
import { readProfileChannel } from '../src/lightning-profile-view';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';
import {
	confirm,
	ctxOf,
	display,
	staged,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import {
	conversionWorld,
	exactOf,
	finalDigestOf,
	finalized,
	type ExactCommitments,
	type Finalized,
	type World,
	type WorldSide
} from './lightning-conversion-world';
import { fundingPrivateKey } from './lightning-dual-splice-test-keys';
import {
	base,
	bp,
	point as updatePoint,
	view
} from './lightning-dual-update-fixture';
import { htlcSigner } from './lightning-dual-update-world';
import { internals } from './lightning-engine-internals';
import { fakeBackend } from './lightning-fakes';

// The views and claims build taproot outputs: this bitcoinjs-lib needs its
// curve when the file runs alone.
initEccLib(ecc);

/*
 * The readers of a converted era's splice children (#2151 T5b4a, contract
 * v1.2 section 6). Splices over a conversion era stay refused at the
 * splice gate, so every child here is CONSTRUCTED: its rows (the pointer,
 * the receipt and its depths, `inventory`, `local`, `binding`, `final`,
 * `bitcoin-witnesses`, and for an adopted child its `adoption/` row and
 * the era's own head through `eraSpliceHeadKey`) are written in each
 * writer's own encoding, `retainSplice` over `pack` and SX's JSON receipt,
 * as the splices of a later version will write them, and its commitments
 * are the era's own candidate commitments moved onto the child's funding,
 * so they carry the era's payout keys. The worlds are T4a2's chain staging
 * confirmed to an asset in both role worlds (world 1, the taker the
 * opener, and world 2, the taker the acceptor), T5b1's asset, plain, asset
 * stand-in, and T5b1's stuck conversion of a converted channel: the head
 * (CH1), the ledger and the view (CH2), the claim era's walk (CH3), shape
 * (iii) (CH4), shape (ii) and the HTLC claims on a child (CH5) and the
 * stuck era over a child (CH6); then the engine's own claim views of a
 * child (E19) and its live funding (E20).
 */

const NS = 'dual-conversion/v1/';
const OPENING = 'dual-opening/v1/';
const POINTER = OPENING + 'channel/';
const SPLICE = 'dual-splice/v1/';
const eraKey = (channelId: string): string => NS + 'era/' + channelId;
const attemptKey = (attempt: string): string => NS + 'attempt/' + attempt;
const partOf = (attempt: string, part: string): string =>
	attemptKey(attempt) + '/' + part;
const payoutKey = (channelId: string, parent: string, index: number): string =>
	'dual-opening/payout/' + channelId + '/' + parent + '/' + index;

/** The texts these cases pin, each the host's own. */
const T = {
	held: 'Funding reorganization is awaiting reconciliation',
	unreadable: 'Unreadable asset conversion era',
	splice:
		'Observed splice payout differs from its retained funding and holder proofs',
	noOwner: 'Missing original splice payout owner',
	noDevice: 'Missing original update payout device',
	candidate: 'Unexpected dual funding candidate',
	locator: 'Missing an enrolled terminal payout locator',
	history: 'Incomplete payout or funding history for this opening',
	record: 'Missing original asset channel record'
};

/** Revocable payouts and a generation 5 era need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
const sha = (text: string): Buffer =>
	encoding.sha256(Buffer.from(text, 'utf8'));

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
/** `rows` less every row whose key starts with `prefix`. */
const withoutPrefix = (rows: Rows, prefix: string): Rows =>
	Object.fromEntries(
		Object.entries(rows).filter(([key]) => !key.startsWith(prefix))
	);
/** The rows as the era module reads them, recording every key it reads and lists. */
interface Reads {
	rows: eras.EraRows;
	keys: eras.EraKeys;
	read: string[];
	listed: string[];
}
const readsOf = (rows: Rows): Reads => {
	const read: string[] = [];
	const listed: string[] = [];
	return {
		read,
		listed,
		rows: (key: string): string | undefined => {
			read.push(key);
			return rows[key];
		},
		keys: (prefix: string): string[] => {
			listed.push(prefix);
			return Object.keys(rows)
				.filter((key) => key.startsWith(prefix))
				.sort();
		}
	};
};
const rowsFn =
	(rows: Rows): eras.EraRows =>
	(key: string): string | undefined =>
		rows[key];
const keysFn =
	(rows: Rows): eras.EraKeys =>
	(prefix: string): string[] =>
		Object.keys(rows)
			.filter((key) => key.startsWith(prefix))
			.sort();

/** A store over a fake backend holding `rows`, which records every key read and every listing. */
interface Counted {
	store: lightning.LightningStore;
	keys: string[];
	lists: string[];
	reset(): void;
}
const storeOf = (rows: Rows): Counted => {
	const backend = fakeBackend();
	const store = lightningStore(backend);
	store.transaction((tx) => {
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});
	const keys: string[] = [];
	const lists: string[] = [];
	const get = backend.get;
	const list = backend.list;
	backend.get = (key: string): string | null => {
		keys.push(key.slice('ln/'.length));
		return get(key);
	};
	backend.list = (start: string): { key: string; value: string }[] => {
		lists.push(start.slice('ln/'.length));
		return list(start);
	};
	return {
		store,
		keys,
		lists,
		reset: (): void => {
			keys.length = 0;
			lists.length = 0;
		}
	};
};

/** The conversion parts of `attempt` in `rows`, decoded here as their writers wrote them. */
interface Parts {
	record: {
		channelId: string;
		isInitiator: boolean;
		isOpener: boolean;
		finalDigest: string;
		parent: { txid: string; outputIndex: number; stateNumber: string };
	};
	plan: ConversionLocalPlan;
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
	/** The era's one issuance. */
	assetId: string;
	/** This side's and its peer's seed units, by the record's opener role. */
	units: { mine: bigint; theirs: bigint };
	/** The giver's group, when its proposal names one. */
	group?: string;
}
const partsOf = (rows: Rows, attempt: string): Parts => {
	const final = JSON.parse(rows[partOf(attempt, 'final')]) as Parts['final'];
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	const record = JSON.parse(rows[attemptKey(attempt)]) as Parts['record'];
	const exits = JSON.parse(
		rows[partOf(attempt, 'exits')]
	) as IAssetConversionExitReceipt;
	const terms = JSON.parse(
		rows[partOf(attempt, 'terms')]
	) as IAssetConversionTerms;
	const unit = terms.firstCommitment.units![0];
	const pair = unpack<string[]>(unbytes(rows[partOf(attempt, 'paired')])).map(
		(p) => unpack<ConversionProposal>(unbytes(p))
	);
	return {
		record,
		plan: unpack<ConversionLocalPlan>(unbytes(rows[partOf(attempt, 'local')])),
		pair,
		terms,
		final,
		exits,
		b: exits.candidate as IAssetExitBranch,
		depth: unpack<{ minimumDepth: number }>(
			unbytes(rows[partOf(attempt, 'binding')])
		).minimumDepth,
		outpoint: tx.getId() + ':' + final.fundingIndex,
		tx,
		assetId: unit.assetId,
		units: {
			mine: BigInt(record.isOpener ? unit.opener : unit.acceptor),
			theirs: BigInt(record.isOpener ? unit.acceptor : unit.opener)
		},
		group: pair.find((p) => p.role === 'giver')?.group
	};
};

/** One device of a staged world. */
interface Device {
	name: string;
	x: Staged;
	p: Party;
	channelId: string;
	attempt: string;
	/** The index of its basepoints and keys: 0 for the channel's opener, 1 for its acceptor. */
	me: number;
	/** This side is the quote's taker, who holds the seed's units. */
	taker: boolean;
}
const sides = (x: Staged): Party[] => [x.giver, x.taker];
const devicesOf = (name: string, x: Staged): Device[] =>
	sides(x).map((p) => ({
		name: `${name} ${p === x.giver ? 'giver' : 'taker'}`,
		x,
		p,
		channelId: p.s.ctx.channelId,
		attempt: hex(x.w.attempt),
		me: p.s.ctx.isOpener ? 0 : 1,
		taker: p === x.taker
	}));

/** A funding wallet of `d` over a store of `rows`, closed after the file. */
interface Seat extends Device {
	store: lightning.LightningStore;
	counted: Counted;
	wallet: DualFundingWallet;
}
const seats: Seat[] = [];
const seated = (d: Device, rows: Rows): Seat => {
	const counted = storeOf(rows);
	const seat: Seat = {
		...d,
		store: counted.store,
		counted,
		wallet: new DualFundingWallet(
			d.p.s.wallet,
			counted.store,
			{} as DualFundingPolicy,
			{} as AssetLightningStartOptions
		)
	};
	seats.push(seat);
	return seat;
};
after(() => {
	for (const s of seats) s.wallet.close();
});

/** The engine's stuck revert after the confirm, through the member, and its pass under the wallet lock. */
const stuck = async (x: Staged, p: Party): Promise<void> => {
	const ctx: IAssetConversionRevert = {
		channelId: p.s.ctx.channelId,
		peer: p.s.ctx.peer,
		attempt: Buffer.from(x.w.attempt),
		cause: 'stuck',
		direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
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

/**
 * `from`'s attempt rows (its record and parts) as another channel's: the
 * record and the `exits` receipt name `channelId`, as that channel's own
 * conversion would have written them.
 */
const transplant = (from: Rows, attempt: string, channelId: string): Rows => {
	const at = attemptKey(attempt);
	const out: Rows = {};
	for (const [key, value] of Object.entries(from))
		if (key === at || key.startsWith(at + '/')) out[key] = value;
	return edited(
		edited(out, at, (r) => ({ ...r, channelId })),
		partOf(attempt, 'exits'),
		(e) => ({ ...e, channelId })
	);
};

/** Everything the cases read, staged once. Each list is by device: the giver's, then the taker's. */
interface Built {
	/** World 1, to an asset over a plain parent, the taker the opener, no giver change: confirmed. */
	w1: { devices: Device[]; confirmed: Rows[] };
	/** World 2, the taker the acceptor, with a giver change: confirmed. */
	w2: { devices: Device[]; confirmed: Rows[] };
	/** To bitcoin over the opened channel's asset opening, the taker the opener: confirmed. */
	b1: { devices: Device[]; confirmed: Rows[] };
	/**
	 * To bitcoin over the opened channel again, its head written by a
	 * second confirm over world 1's era planted as head 1, then stuck: the
	 * head names that era as `previous` (T5b1's stand-in for a conversion of
	 * a converted channel).
	 */
	b2: { devices: Device[]; stuck: Rows[] };
	/** The splice rows of an era 0 splice of the opened channel adopted at state 0. */
	spliced: Rows[];
}
let built: Built | undefined;
const build = async (): Promise<Built> => {
	const snap = (x: Staged): Rows[] => sides(x).map((p) => rowsOf(p.s.store));
	const w1 = await staged({
		toAsset: true,
		change: false,
		takerRole: 'opener',
		attempt: 0xd1
	});
	const w2 = await staged({
		toAsset: true,
		change: true,
		takerRole: 'acceptor',
		attempt: 0xd2
	});
	const b1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xd3
	});
	const b2 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xd4
	});
	for (const x of [w1, w2, b1]) for (const p of sides(x)) await confirm(x, p);
	const w1Confirmed = snap(w1);
	// World 1's era as b2's head 1, at each side of the same roles; then
	// b2's own confirm, driven below the start guards, writes head 2.
	for (const [n, p] of sides(b2).entries())
		p.s.store.transaction((tx) => {
			const rows = {
				...transplant(w1Confirmed[n], hex(w1.w.attempt), p.s.ctx.channelId),
				[eraKey(p.s.ctx.channelId)]:
					w1Confirmed[n][eraKey(w1.giver.s.ctx.channelId)]
			};
			for (const [key, value] of Object.entries(rows)) tx.put(key, value);
		});
	for (const p of sides(b2)) await confirm(b2, p);
	for (const p of sides(b2)) await stuck(b2, p);
	const spliced = await conversionWorld({
		plan: true,
		toAsset: false,
		spliced: true,
		attempt: 0xd5
	});
	return {
		w1: { devices: devicesOf('world 1', w1), confirmed: w1Confirmed },
		w2: { devices: devicesOf('world 2', w2), confirmed: snap(w2) },
		b1: { devices: devicesOf('to bitcoin', b1), confirmed: snap(b1) },
		b2: { devices: devicesOf('to bitcoin again', b2), stuck: snap(b2) },
		spliced: [spliced.giver, spliced.taker].map((s) =>
			Object.fromEntries(
				Object.entries(rowsOf(s.store)).filter(([key]) =>
					key.startsWith(SPLICE)
				)
			)
		)
	};
};

/**
 * Asset, plain, asset on the opened channel at the `n`th device, as T5b1's
 * stand-in: the asset opening and b1's head 1 to bitcoin as its real
 * confirm wrote them, then world 1's era of the same roles as era 2, its
 * record and receipt naming the opened channel, and the head its confirm
 * would write. Era 2's device is world 1's, under the opened channel.
 */
const apa = (
	b: Built,
	n: number,
	extra: Rows = {}
): { device: Device; rows: Rows } => {
	const d = b.b1.devices[n];
	const one = JSON.parse(b.b1.confirmed[n][eraKey(d.channelId)]) as {
		index: number;
		attempt: string;
		finalDigest: string;
	};
	const w = b.w1.devices[n];
	const two = JSON.parse(b.w1.confirmed[n][eraKey(w.channelId)]) as Record<
		string,
		unknown
	>;
	return {
		device: {
			...w,
			name: 'asset, plain, asset ' + (w.taker ? 'taker' : 'giver'),
			channelId: d.channelId
		},
		rows: {
			...b.b1.confirmed[n],
			...transplant(b.w1.confirmed[n], w.attempt, d.channelId),
			[eraKey(d.channelId)]: JSON.stringify({
				...two,
				index: 2,
				previous: {
					index: one.index,
					attempt: one.attempt,
					finalDigest: one.finalDigest
				}
			}),
			...extra
		}
	};
};

/** The opening's funding outpoint in `rows` of `channelId`. */
const openingOutpoint = (rows: Rows, channelId: string): string => {
	const attempt = hex(unbytes(JSON.parse(rows[POINTER + channelId]) as string));
	const final = unpack<{ transaction: string; fundingIndex: number }>(
		unbytes(JSON.parse(rows[OPENING + 'final/' + attempt]) as string)
	);
	return (
		Transaction.fromBuffer(unbytes(final.transaction)).getId() +
		':' +
		final.fundingIndex
	);
};

/** The base a conversion era's ledger is built over, from its parts: this side's keys and payouts first. */
const expectedBase = (rows: Rows, attempt: string): FundingInventory => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	return {
		outpoint: x.outpoint,
		final: {
			fundingIndex: x.final.fundingIndex,
			minimumDepth: x.depth,
			transaction: x.final.transaction,
			root: x.final.root,
			proofs: x.final.proofs,
			proofDigest: x.final.proofDigest
		},
		keys: [x.pair[own].jointKey, x.pair[1 - own].jointKey],
		localKey: x.plan.joint,
		payouts: [x.pair[own].payoutKey!, x.pair[1 - own].payoutKey!],
		balances: [
			{
				id: x.assetId,
				local: String(x.units.mine),
				peer: String(x.units.theirs)
			}
		]
	};
};

/** A view's funding entry, as the view lists it with no round past the seed. */
interface ViewEntry {
	outpoint: string;
	balances: { assetId: Buffer; local: bigint; peer: bigint }[];
	htlcs: never[];
	next: { local: bigint; peer: bigint };
}
const entryOf = (
	outpoint: string,
	balances: { id: string; local: string; peer: string }[]
): ViewEntry => ({
	outpoint,
	balances: balances.map((b) => ({
		assetId: Buffer.from(b.id, 'hex'),
		local: BigInt(b.local),
		peer: BigInt(b.peer)
	})),
	htlcs: [],
	next: { local: 0n, peer: 0n }
});
/**
 * The view a conversion era's device reads at the era's seed over
 * `entries` (the era's funding first, by default its seed's units alone):
 * the giver's group, this side's opener role, `converted`, the least units
 * across the entries, and the first entry's funding output value as
 * `rootSatoshis`.
 */
const seedView = (
	rows: Rows,
	attempt: string,
	channelId: string,
	entries?: ViewEntry[],
	rootSatoshis?: bigint
): { view: unknown; rootSatoshis: bigint } => {
	const x = partsOf(rows, attempt);
	const fundings = entries ?? [
		entryOf(x.outpoint, [
			{
				id: x.assetId,
				local: String(x.units.mine),
				peer: String(x.units.theirs)
			}
		])
	];
	const ids = fundings
		.map((f) => f.balances.map((b) => hex(b.assetId)))
		.reduce((all, held) => all.filter((id) => held.includes(id)))
		.sort();
	const least = (id: string, side: 'local' | 'peer'): bigint =>
		fundings
			.map((f) => f.balances.find((b) => hex(b.assetId) === id)![side])
			.reduce((low, units) => (units < low ? units : low));
	return {
		rootSatoshis: rootSatoshis ?? BigInt(x.tx.outs[x.final.fundingIndex].value),
		view: {
			channelId: Buffer.from(channelId, 'hex'),
			initiator: x.record.isOpener,
			fundings,
			issuances: ids.map((id) => Buffer.from(id, 'hex')),
			...(x.group !== undefined && {
				groupKey: Buffer.from(x.group, 'hex')
			}),
			free: ids.map((id) => ({
				assetId: Buffer.from(id, 'hex'),
				units: least(id, 'local')
			})),
			peer: ids.map((id) => ({
				assetId: Buffer.from(id, 'hex'),
				units: least(id, 'peer')
			})),
			converted: true
		}
	};
};

/** A splice receipt's branch as SX retains it: an asset branch with no type or feerate. */
type Branch = Omit<IAssetExitBranch, 'type' | 'feeratePerKw'>;
/** A branch as SX retains it, from a conversion's asset branch. */
const retained = (b: IAssetExitBranch | Branch): Branch => {
	const {
		type: _type,
		feeratePerKw: _feerate,
		...rest
	} = b as IAssetExitBranch;
	return copyJson(rest);
};
/** A commitment of `raw` spending `txid:index` in place of its own funding, its witness kept. */
const repointed = (raw: string, txid: string, index: number): string => {
	const tx = Transaction.fromHex(raw);
	tx.ins[0].hash = Buffer.from(txid, 'hex').reverse();
	tx.ins[0].index = index;
	return tx.toHex();
};

/** This side's splice role in a constructed child: the splice's own initiator or acceptor. */
type Role = 'initiator' | 'acceptor';
/** A constructed child's specification. */
interface ChildSpec {
	/** The attempt's and digest's byte, distinct per child. */
	tag: number;
	/** The branch the child spends: the era's own candidate, or another child's. */
	parent: Branch;
	/** The receipt's state: the era's seed by default. */
	state?: string;
	/** The receipt's prior digest, which SLE keeps at a seed N >= 1. */
	prior?: string;
	/** This side's splice role. */
	role: Role;
	/** Whether its Bitcoin witnesses are kept: a pending child is witnessed. */
	witnessed?: boolean;
	/** The era's issuance and the inventory's units of it, by splice role. */
	units: { assetId: string; initiator: string; acceptor: string };
	/** The child's funding value: its parent's less its tag by default, so siblings differ. */
	value?: number;
	/** An issuance the splice brings in from this side's wallet, by splice role. */
	added?: { assetId: string; initiator: string; acceptor: string };
}
/** A constructed child: its spec, identity, funding and the parts it writes. */
interface Child {
	spec: ChildSpec;
	channelId: string;
	digest: string;
	attempt: string;
	outpoint: string;
	tx: Transaction;
	branch: Branch;
	receipt: WalletSpliceExitReceipt;
	local: LocalSplice;
	inventory: SpliceInventory;
	binding: { engineLayout: string; pair: [SpliceProposal, SpliceProposal] };
	final: {
		fundingIndex: number;
		minimumDepth: number;
		transaction: string;
		root: string;
		proofs: string;
		proofDigest: string;
		layoutDigest: string;
	};
}
/** The child's own lock depth, the receipt's and `exit-depths`' candidate: not the era binding's. */
const CHILD_DEPTH = 2;
/** A key record of this side's wallet family, by its fixture key byte. */
const keyRecord = (
	byte: number
): { pubKey: string; family: number; index: number } => ({
	pubKey: hex(pub(byte)),
	family: 212,
	index: byte
});
/** A joint key as an inventory names it: the x-only output key of its record. */
const jointOf = (byte: number): string =>
	hex(ownedScript(keyRecord(byte)).subarray(1));
/**
 * A CONSTRUCTED in-era child of `channelId`'s conversion era (no splice of
 * a conversion era runs before a later version): a funding transaction
 * spending `spec.parent`'s outpoint into the same funding script, and the
 * parent's commitments moved onto it, so the child's commitments carry the
 * era's payout keys. Its joint keys are its own splice's, fresh (bytes 140
 * plus its tag and 160 plus its tag, initiator first), never the era's.
 */
const childOf = (channelId: string, spec: ChildSpec, seed: string): Child => {
	const parentTx = Transaction.fromHex(spec.parent.funding.fundingTxHex);
	const coin = parentTx.outs[spec.parent.outputIndex];
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(
		Buffer.from(spec.parent.fundingTxid, 'hex').reverse(),
		spec.parent.outputIndex,
		0xfffffffd
	);
	tx.addOutput(coin.script, spec.value ?? coin.value - spec.tag);
	const txid = tx.getId();
	const branch: Branch = {
		...retained(spec.parent),
		minimumDepth: CHILD_DEPTH,
		funding: {
			...spec.parent.funding,
			fundingTxHex: tx.toHex(),
			fundingOutputIndex: 0
		},
		fundingTxid: txid,
		outputIndex: 0,
		localCommitment: repointed(spec.parent.localCommitment, txid, 0),
		remoteCommitment: repointed(spec.parent.remoteCommitment, txid, 0)
	};
	const digest = hex(Buffer.alloc(32, spec.tag));
	const attempt = hex(Buffer.alloc(32, spec.tag + 1));
	const state = spec.state ?? seed;
	const receipt: WalletSpliceExitReceipt = {
		channelId,
		minimumDepth: CHILD_DEPTH,
		finalDigest: digest,
		stateNumber: state,
		...(spec.prior !== undefined && { priorDigest: spec.prior }),
		parent: retained(spec.parent),
		candidate: branch
	} as unknown as WalletSpliceExitReceipt;
	const keys: [string, string] = [
		jointOf(140 + spec.tag),
		jointOf(160 + spec.tag)
	];
	const own = spec.role === 'initiator' ? 140 + spec.tag : 160 + spec.tag;
	const balances = [spec.units, ...(spec.added ? [spec.added] : [])].map(
		(b) => ({ ...b })
	);
	const parentAt = spec.parent.fundingTxid + ':' + spec.parent.outputIndex;
	const proposal = (owner: Role, jointKey: string): SpliceProposal =>
		({
			version: 1,
			channelId,
			attempt,
			oldOutpoint: parentAt,
			owner,
			jointKey,
			relativeSatoshis: '0',
			maximumFeeSats: '50',
			stateNumber: state,
			deltas:
				spec.added && Number(spec.added[owner]) > 0
					? [{ id: spec.added.assetId, delta: spec.added[owner] }]
					: [],
			inputs: [],
			outputs: []
		}) as SpliceProposal;
	const pair: [SpliceProposal, SpliceProposal] = [
		proposal('initiator', keys[0]),
		proposal('acceptor', keys[1])
	];
	const local = {
		proposal: pair[spec.role === 'initiator' ? 0 : 1],
		peer: '02' + '33'.repeat(32),
		selected: [],
		joint: keyRecord(own),
		changeScript: keyRecord(own),
		changeAnchor: keyRecord(own),
		withdrawalScript: keyRecord(own),
		withdrawalAnchor: keyRecord(own)
	} as unknown as LocalSplice;
	return {
		spec,
		channelId,
		digest,
		attempt,
		outpoint: txid + ':0',
		tx,
		branch,
		receipt,
		local,
		inventory: { keys, balances },
		binding: { engineLayout: 'e1'.repeat(32), pair },
		final: {
			fundingIndex: 0,
			minimumDepth: CHILD_DEPTH,
			transaction: bytes(tx.toBuffer()),
			root: branch.fundingRoot,
			proofs: bytes(unhex(branch.fundingProofs)),
			proofDigest: hex(sha('child proofs ' + spec.tag)),
			layoutDigest: 'e1'.repeat(32)
		}
	};
};
/** An adopted child's block, as SA keeps it. */
const BLOCK = { blockHash: 'bd'.repeat(32), blockHeight: 321 };
/**
 * `rows` with each child's rows, each in its writer's own encoding: the
 * pointer `exits/<ch>/<digest>` and `splice/<a>/exit-depths` as SX retains
 * them (SX:612-625), the receipt as SX's JSON, and `inventory`, `local`,
 * `binding`, `final` and, when witnessed, `bitcoin-witnesses` through
 * `retainSplice` over `pack`. With `adopted`, its `adoption/` row and the
 * era's own head through `eraSpliceHeadKey`, by the conversion's final
 * digest, as SA:490-497 writes a head (`JSON.stringify(bytes(pack(...)))`),
 * `reconciling` as given. CONSTRUCTED: no splice of a conversion era runs.
 */
const withChildren = (
	rows: Rows,
	children: Child[],
	o: { adopted?: Child; conversionDigest?: string; reconciling?: boolean } = {}
): Rows => {
	const { store } = storeOf(rows);
	for (const c of children) {
		const prefix = 'splice/' + c.attempt + '/';
		retainSplice(
			store,
			prefix + 'exits',
			Buffer.from(JSON.stringify(c.receipt))
		);
		retainSplice(
			store,
			prefix + 'exit-depths',
			pack({ parent: c.spec.parent.minimumDepth, candidate: CHILD_DEPTH })
		);
		retainSplice(
			store,
			'exits/' + c.channelId + '/' + c.digest,
			unhex(c.attempt, 32)
		);
		retainSplice(store, prefix + 'inventory', pack(c.inventory));
		retainSplice(store, prefix + 'local', pack(c.local));
		retainSplice(store, prefix + 'binding', pack(c.binding));
		retainSplice(store, prefix + 'final', pack(c.final));
		if (c.spec.witnessed !== false)
			retainSplice(
				store,
				prefix + 'bitcoin-witnesses',
				pack([['00'.repeat(64)]])
			);
	}
	if (o.adopted) {
		const c = o.adopted;
		const head: ActiveSplice = {
			finalDigest: c.digest,
			attempt: c.attempt,
			outpoint: c.outpoint,
			stateNumber: c.receipt.stateNumber,
			...BLOCK,
			reconciling: o.reconciling ?? false
		};
		store.transaction((tx) => {
			tx.put(
				SPLICE + 'adoption/' + c.digest,
				JSON.stringify(bytes(pack({ ...head, owned: [] })))
			);
			tx.put(
				eras.eraSpliceHeadKey(c.channelId, o.conversionDigest!),
				JSON.stringify(bytes(pack(head)))
			);
		});
	}
	return rowsOf(store);
};

/** A row a constructed child wrote, decoded as its reader decodes it. */
const keptRow = <V>(rows: Rows, key: string): V =>
	unpack<V>(unbytes(JSON.parse(rows[key]) as string));
/**
 * The inventory `liveFundings` must build for `child` over `rows`, from
 * the child's own rows as they are kept: its own joint keys by this side's
 * splice role and its `local.joint`, the era pair's payout keys by this
 * side's opener role, the inventory's balances by the splice role, its
 * `final`, and the binding's deltas as the parent's changes.
 */
const expectedChild = (
	rows: Rows,
	attempt: string,
	child: Child
): FundingInventory => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	const prefix = SPLICE + 'splice/' + child.attempt + '/';
	const loc = keptRow<LocalSplice>(rows, prefix + 'local');
	const inv = keptRow<SpliceInventory>(rows, prefix + 'inventory');
	const binding = keptRow<{ pair: SpliceProposal[] }>(rows, prefix + 'binding');
	const side = loc.proposal.owner;
	const other = side === 'initiator' ? 'acceptor' : 'initiator';
	const mi = side === 'initiator' ? 0 : 1;
	return {
		outpoint: child.outpoint,
		parent: {
			outpoint:
				child.spec.parent.fundingTxid + ':' + child.spec.parent.outputIndex,
			changes: binding.pair.flatMap((p) =>
				p.deltas.map((d) => ({
					id: d.id,
					owner: p.owner === side ? ('local' as const) : ('peer' as const),
					delta: d.delta
				}))
			)
		},
		final: keptRow(rows, prefix + 'final'),
		keys: [inv.keys[mi], inv.keys[1 - mi]],
		localKey: loc.joint,
		payouts: [x.pair[own].payoutKey!, x.pair[1 - own].payoutKey!],
		balances: inv.balances.map((b) => ({
			id: b.assetId,
			local: b[side],
			peer: b[other]
		}))
	};
};

/** A plain opening transaction this host never saw: a channel opened plain's. */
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
/** The channel's opening candidate as the engine names it in every era's claim. */
const candidateOf = (d: Device, rows: Rows): IOpeningCandidate => {
	if (rows[POINTER + d.channelId] === undefined)
		return {
			channelId: d.channelId,
			fundingTxHex: PLAIN_OPENING,
			fundingOutputIndex: 0,
			isInitiator: d.me === 0,
			minimumDepth: 3,
			inputs: []
		};
	const attempt = hex(
		unbytes(JSON.parse(rows[POINTER + d.channelId]) as string)
	);
	const final = unpack<{
		transaction: string;
		fundingIndex: number;
		minimumDepth: number;
	}>(unbytes(JSON.parse(rows[OPENING + 'final/' + attempt]) as string));
	return {
		channelId: d.channelId,
		fundingTxHex: hex(unbytes(final.transaction)),
		fundingOutputIndex: final.fundingIndex,
		isInitiator: d.me === 0,
		minimumDepth: final.minimumDepth,
		inputs: []
	};
};

type Holder = 'local' | 'remote';
/** The claim kinds of a conversion era a device makes: the taker its own balance outputs, the giver a penalty. */
const kindsOf = (
	d: Device
): { holder: Holder; penalty: boolean; name: string }[] =>
	d.taker
		? [
				{ holder: 'local', penalty: false, name: 'holder local' },
				{ holder: 'remote', penalty: false, name: 'holder remote' }
			]
		: [{ holder: 'remote', penalty: true, name: 'a penalty' }];
/** A lineage edge from `parent` to `funding`, outpoints `txid:index`, the funding transaction given. */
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
/** The engine's lineage of a claim on `chain`'s last child (AOV:487-495, :704): the record edge, then each splice edge. */
const lineageOf = (
	rows: Rows,
	attempt: string,
	chain: Child[]
): WalletFundingHop[] => {
	const x = partsOf(rows, attempt);
	return [
		edge(
			x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
			x.outpoint,
			x.b.funding.fundingTxHex
		),
		...chain.map((c) =>
			edge(
				c.spec.parent.fundingTxid + ':' + c.spec.parent.outputIndex,
				c.outpoint,
				c.tx.toHex()
			)
		)
	];
};
/**
 * A claim on `child`'s commitment of `holder` at its splice's own state as
 * the engine hands shape (iii) (AOV:588-618): `splice` with the child's
 * digest and state, generation `candidate`, the child's funding, and the
 * lineage of the record edge then the splice edges; a penalty claims the
 * peer's `to_local` with no delay.
 */
const childClaim = (
	d: Device,
	rows: Rows,
	chain: Child[],
	holder: Holder,
	penalty = false,
	over: Partial<IAssetOpeningPayout> = {}
): IAssetOpeningPayout => {
	const child = chain[chain.length - 1];
	const b = child.branch;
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
	return {
		walletGeneration: 5,
		fundingLineage: lineageOf(rows, d.attempt, chain),
		virtualPayout: {
			channelId: d.channelId,
			...member,
			stateNumber: child.receipt.stateNumber,
			revocationPubkey: pub(53)
		},
		...(penalty && { revocation: { signVirtual: () => Buffer.alloc(64) } }),
		splice: {
			finalDigest: child.digest,
			stateNumber: child.receipt.stateNumber,
			generation: 'candidate' as const,
			...member
		},
		candidate: candidateOf(d, rows),
		fundingProofs: unhex(b.fundingProofs),
		exitProofs: unhex(proofs),
		holder,
		parent: Transaction.fromHex(local ? b.localCommitment : b.remoteCommitment),
		outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)],
		...over
	} as IAssetOpeningPayout;
};
/** The owner a claim of `attempt`'s era hands the payout wallet, from the parts. */
const conversionOwner = (rows: Rows, attempt: string): unknown => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	return {
		channelId: x.record.channelId,
		payout: x.plan.payout,
		walletGeneration: 5,
		proposal: { attempt },
		peerPayoutKey: x.pair[1 - own].payoutKey
	};
};
/** The locator of `attempt`'s era: its payouts in opener order and its own funding as the opening outpoint. */
const conversionLocator = (
	rows: Rows,
	channelId: string,
	attempt: string
): DualRecoveryLocator => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	const { pubKey, family, index } = x.plan.payout!;
	return {
		version: 1,
		channelId,
		walletGeneration: 5,
		peerPayoutKey: x.pair[1 - own].payoutKey!,
		openingOutpoint: x.outpoint,
		payout: { pubKey, family, index }
	};
};
/** The funding a child's claim hands the payout wallet: the child's, at its own depth from `exit-depths`. */
const childFunding = (child: Child, attempt: string): unknown => ({
	fundingTxid: child.branch.fundingTxid,
	fundingOutputIndex: child.branch.outputIndex,
	minimumDepth: CHILD_DEPTH,
	proofAttempt: attempt
});

/** What the payout wallet was handed, through a spy on its `local` and `selected` arguments. */
interface Handed {
	owner: unknown;
	funding: unknown;
}
const spied = async <V>(run: (handed: Handed[]) => Promise<V>): Promise<V> => {
	const proto = PayoutWallet.prototype as unknown as {
		recover: PayoutWallet['recover'];
	};
	const original = proto.recover;
	const handed: Handed[] = [];
	proto.recover = async (
		_ctx: IAssetOpeningPayout,
		local: unknown,
		selected?: unknown
	): Promise<Transaction | null> => {
		handed.push({
			owner: copyJson(local),
			funding: selected && copyJson(selected)
		});
		return null;
	};
	try {
		return await run(handed);
	} finally {
		proto.recover = original;
	}
};
/** What `recoverOutput` answered at `s` for `ctx`: the owner and funding it handed, or its text. */
const claimed = (
	s: Seat,
	ctx: IAssetOpeningPayout
): Promise<Outcome | Handed> =>
	spied(async (handed) => {
		const out = await outcome(() => s.wallet.recoverOutput(ctx));
		if ('throws' in out) {
			expect(handed, 'nothing handed before the refusal').to.have.length(0);
			return out;
		}
		expect(handed, 'one claim handed').to.have.length(1);
		return handed[0];
	});
/** What `recoverHtlc` handed the payout wallet: its locator and whether it is a conversion era's. */
const htlcHanded = async (
	s: Seat,
	ctx: IAssetOpeningHtlcPayout
): Promise<Outcome | { owner: unknown; conversion: unknown }> => {
	const proto = PayoutWallet.prototype as unknown as {
		recoverHtlc: PayoutWallet['recoverHtlc'];
	};
	const original = proto.recoverHtlc;
	let handed: { owner: unknown; conversion: unknown } | undefined;
	proto.recoverHtlc = async (
		_ctx: IAssetOpeningHtlcPayout,
		owner: DualRecoveryLocator,
		conversion?: boolean
	): Promise<Transaction | null> => {
		handed = { owner: copyJson(owner), conversion };
		return null;
	};
	try {
		const out = await outcome(() => s.wallet.recoverHtlc(ctx));
		return 'throws' in out ? out : handed!;
	} finally {
		proto.recoverHtlc = original;
	}
};
/**
 * `run` with SX's two loaders a claim branch calls, `loadWalletSpliceExits`
 * and `loadWalletSpliceDepth`, recorded by name, beside any `exit-depths`
 * read of `counted`: what (c) must never reach. The pointer and receipt
 * read of (b)'s own test is not watched (N1).
 */
const sxCalls = async <V>(
	counted: Counted,
	run: () => Promise<V>
): Promise<{ value: V; calls: string[] }> => {
	const m = spliceExits as unknown as Record<
		string,
		(...a: unknown[]) => unknown
	>;
	const names = ['loadWalletSpliceExits', 'loadWalletSpliceDepth'];
	const originals = names.map((name) => m[name]);
	const calls: string[] = [];
	names.forEach((name, i) => {
		m[name] = (...a: unknown[]): unknown => {
			calls.push(name);
			return originals[i](...a);
		};
	});
	counted.reset();
	try {
		const value = await run();
		calls.push(...counted.keys.filter((key) => key.endsWith('/exit-depths')));
		return { value, calls };
	} finally {
		names.forEach((name, i) => {
			m[name] = originals[i];
		});
	}
};

/** A signed payout of `parent`'s output, as a receipt keys it: one input, one output. */
const payoutOf = (parent: string, index: number): Transaction => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(Buffer.from(parent, 'hex').reverse(), index, 12);
	tx.setWitness(0, [Buffer.alloc(64, 1), Buffer.alloc(40, 2)]);
	tx.addOutput(
		Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 7)]),
		300
	);
	return tx;
};
/** A payout record of `payout` with `lineage`, as a claim writes it. */
const recordOf = (
	payout: Transaction,
	lineage: readonly WalletFundingHop[]
): PendingPayout => ({
	...(lineage.length && { fundingLineage: [...lineage] }),
	transaction: payout.toHex(),
	script: { pubKey: '02' + '11'.repeat(32), family: 212, index: 1 },
	anchor: { pubKey: '03' + '22'.repeat(32), family: 212, index: 2 },
	files: [proof.encodeFile(proof.newFile(0)).toString('base64')]
});
/**
 * The engine's own receipt gate before it publishes a payout, and its
 * import of a confirmed spend by that receipt (`chain/asset-payout-receipt.js`),
 * loaded by absolute path as the internals loader loads its modules; none
 * on an engine without it.
 */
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
/** The receipt gate and the import of a payout record of `d`'s channel at `parent:index` with `lineage`. */
interface Gated {
	/** The host's `outputRecoveryReceipt`, the engine's gate: whether it answers the record's receipt, or its text. */
	gate: Outcome;
	/** The engine's gate, then its import by the kept receipt: the locator handed the payout wallet's restore, or its text. */
	engine?: Outcome;
	/** The host's `restoreOutputReceipt`: the locator handed the payout wallet, or its text. */
	restore: Outcome;
}
const gated = async (
	d: Device,
	rows: Rows,
	parent: string,
	index: number,
	lineage: readonly WalletFundingHop[]
): Promise<Gated> => {
	const payout = payoutOf(parent, index);
	const record = recordOf(payout, lineage);
	const s = seated(d, {
		...rows,
		[payoutKey(d.channelId, parent, index)]: JSON.stringify(record)
	});
	const proto = PayoutWallet.prototype as unknown as {
		restoreOutputReceipt: PayoutWallet['restoreOutputReceipt'];
	};
	const original = proto.restoreOutputReceipt;
	let owner: unknown;
	proto.restoreOutputReceipt = async (
		locator: DualRecoveryLocator
	): Promise<void> => {
		owner = copyJson(locator);
	};
	const bytesOf = payoutReceiptBytes(d.channelId, parent, index, record);
	try {
		const gate = syncOutcome(
			() =>
				!!s.wallet
					.outputRecoveryReceipt(d.channelId, parent, index, payout)
					?.equals(bytesOf)
		);
		const restore = await outcome(async () => {
			owner = undefined;
			await s.wallet.restoreOutputReceipt(
				d.channelId,
				parent,
				index,
				payout,
				bytesOf
			);
			return owner;
		});
		const e = enginePayouts();
		let engine: Outcome | undefined;
		if (e) {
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
			engine = await outcome(async () => {
				owner = undefined;
				const published = e.retainAssetPayout(
					storage,
					s.wallet,
					d.channelId,
					parent,
					index,
					payout
				);
				expect(published.getId()).to.equal(payout.getId());
				expect(kept!.receipt.equals(bytesOf)).to.equal(true);
				expect(
					await e.confirmAssetPayout(
						storage,
						s.wallet,
						d.channelId,
						parent,
						index
					)(payout)
				).to.equal(true);
				return owner;
			});
		}
		return { gate, restore, ...(engine && { engine }) };
	} finally {
		proto.restoreOutputReceipt = original;
	}
};

/** A receipt's prior digest at a seed of N >= 1, which SLE keeps (SLE:484): the engine's seed digest, unseen by the host. */
const SEED_DIGEST = 'ad'.repeat(32);
/** A second issuance a child's splice brings in from this side's wallet. */
const ADDED = 'a7'.repeat(32);
/**
 * A constructed child of `d`'s era over `rows` at the era's seed, spending
 * `parent` (the era's own candidate by default), with this side's splice
 * role `role`: its era units as this side and its peer hold them, so its
 * balances are asymmetric whenever the seed's are.
 */
const childAt = (
	d: Device,
	rows: Rows,
	tag: number,
	role: Role,
	o: Partial<ChildSpec> = {}
): Child => {
	const x = partsOf(rows, d.attempt);
	const seed = x.record.parent.stateNumber;
	const mine = String(x.units.mine),
		theirs = String(x.units.theirs);
	return childOf(
		d.channelId,
		{
			tag,
			parent: retained(x.b),
			role,
			...(seed !== '0' && { prior: SEED_DIGEST }),
			units: {
				assetId: x.assetId,
				initiator: role === 'initiator' ? mine : theirs,
				acceptor: role === 'initiator' ? theirs : mine
			},
			...o
		},
		seed
	);
};
/** The era of a claim on `funding`, read as the claim sites read it. */
const claimEraOf = (
	rows: Rows,
	channelId: string,
	funding: string
): eras.AssetEra | undefined =>
	eras.claimEra(rowsFn(rows), keysFn(rows), channelId, funding);
/** An era by what tells it apart: its kind, attempt and funding. */
const named = (era: eras.AssetEra | undefined): unknown =>
	era && {
		kind: era.kind,
		attempt: era.attempt,
		...(era.kind === 'conversion' && {
			index: era.index,
			funding: era.funding()?.outpoint
		})
	};
const conversionNamed = (rows: Rows, attempt: string): unknown => ({
	kind: 'conversion',
	attempt,
	index: -1,
	funding: partsOf(rows, attempt).outpoint
});
/** The rows' era 0 splice receipt of `channelId`: its digest and its candidate branch. */
const eraZeroSplice = (
	rows: Rows,
	channelId: string
): { digest: string; branch: Branch; attempt: string } => {
	const at = SPLICE + 'exits/' + channelId + '/';
	const pointers = Object.keys(rows).filter((key) => key.startsWith(at));
	expect(pointers, 'one era 0 splice receipt').to.have.length(1);
	const attempt = hex(unbytes(JSON.parse(rows[pointers[0]]) as string));
	const receipt = JSON.parse(
		unbytes(
			JSON.parse(rows[SPLICE + 'splice/' + attempt + '/exits']) as string
		).toString('utf8')
	) as WalletSpliceExitReceipt;
	return {
		digest: pointers[0].slice(at.length),
		branch: receipt.candidate as unknown as Branch,
		attempt
	};
};

/** b2's `n`th device's stuck rows, era 1's attempt (world 1's, planted as head 1) and a constructed child of era 1. */
interface Stuck {
	device: Device;
	rows: Rows;
	era: string;
	child: Child;
}
const stuckAt = (b: Built, n: number): Stuck => {
	const d = b.b2.devices[n];
	const w = b.w1.devices[n];
	const rows = b.b2.stuck[n];
	const x = partsOf(rows, w.attempt);
	const child = childOf(
		d.channelId,
		{
			tag: 0x81,
			parent: retained(x.b),
			role: 'initiator',
			prior: SEED_DIGEST,
			units: {
				assetId: x.assetId,
				initiator: String(x.units.mine),
				acceptor: String(x.units.theirs)
			}
		},
		x.record.parent.stateNumber
	);
	return {
		device: { ...w, channelId: d.channelId, name: d.name },
		rows,
		era: w.attempt,
		child
	};
};
/** `rows` with the stuck to-bitcoin record's parent at `at`, as the engine's record of a conversion over that funding names it. */
const parented = (rows: Rows, at: string): Rows => {
	const [txid, index] = at.split(':');
	const stuckAttempt = Object.keys(rows)
		.filter(
			(key) =>
				key.startsWith(NS + 'attempt/') &&
				!key.slice((NS + 'attempt/').length).includes('/')
		)
		.map((key) => key.slice((NS + 'attempt/').length))
		.find(
			(a) =>
				(JSON.parse(rows[attemptKey(a)]) as { direction: string }).direction ===
				'to-bitcoin'
		)!;
	return edited(rows, attemptKey(stuckAttempt), (r) => ({
		...r,
		parent: {
			...(r.parent as Record<string, unknown>),
			txid,
			outputIndex: Number(index)
		}
	}));
};

describe("the readers of a converted era's splice children (#2151 T5b4a)", function () {
	this.timeout(600000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});
	const b = (): Built => built!;
	/**
	 * Every device of a conversion era with its rows: both role worlds on a
	 * channel opened plain, then asset, plain, asset's, with `extra` there.
	 */
	const worlds = (
		extra: (n: number) => Rows = () => ({})
	): { device: Device; rows: Rows }[] => [
		...b().w1.devices.map((device, n) => ({
			device,
			rows: b().w1.confirmed[n]
		})),
		...b().w2.devices.map((device, n) => ({
			device,
			rows: b().w2.confirmed[n]
		})),
		...[0, 1].map((n) => apa(b(), n, extra(n)))
	];
	const conversionOf = (rows: Rows, channelId: string): eras.ConversionEra => {
		const era = eras.readAssetEra(rowsFn(rows), channelId);
		expect(era?.kind).to.equal('conversion');
		return era as eras.ConversionEra;
	};

	describe('CH1: the head', () => {
		it("eraSpliceHead gives the opening's active/ row and a conversion era's own key, and liveFunding() the era's funding, then its adopted child's, with funding() still final's", () => {
			for (const { device: d, rows } of worlds()) {
				const x = partsOf(rows, d.attempt);
				const era = conversionOf(rows, d.channelId);
				expect(eras.eraSpliceHead(rowsFn(rows), era), d.name).to.equal(
					undefined
				);
				expect(era.liveFunding(), d.name).to.equal(x.outpoint);
				const key = eras.eraSpliceHeadKey(d.channelId, x.record.finalDigest);
				expect(key).to.equal(
					SPLICE + 'era-active/' + d.channelId + '/' + x.record.finalDigest
				);
				const child = childAt(d, rows, 0x21, 'initiator');
				const adopted = withChildren(rows, [child], {
					adopted: child,
					conversionDigest: x.record.finalDigest
				});
				expect(
					Object.keys(adopted).filter((k) =>
						k.startsWith(SPLICE + 'era-active/')
					),
					d.name
				).to.deep.equal([key]);
				const after = conversionOf(adopted, d.channelId);
				// The key's digest is the conversion's; the row's own is the splice's.
				expect(
					eras.eraSpliceHead(rowsFn(adopted), after),
					d.name
				).to.deep.equal({
					finalDigest: child.digest,
					attempt: child.attempt,
					outpoint: child.outpoint,
					stateNumber: child.receipt.stateNumber,
					...BLOCK,
					reconciling: false
				});
				expect(after.liveFunding(), d.name).to.equal(child.outpoint);
				expect(after.funding()?.outpoint, d.name).to.equal(x.outpoint);
				// A head of another conversion's digest is not this era's.
				const other = {
					...rows,
					[eras.eraSpliceHeadKey(d.channelId, 'ee'.repeat(32))]: adopted[key]
				};
				expect(conversionOf(other, d.channelId).liveFunding(), d.name).to.equal(
					x.outpoint
				);
			}
			// The opening's own head, as before: era 0's splice adopted.
			for (const n of [0, 1]) {
				const { device: d, rows } = apa(b(), n, b().spliced[n]);
				const opening = eras.openingEra(rowsFn(rows), d.channelId)!;
				expect(eras.eraSpliceHead(rowsFn(rows), opening), d.name).to.deep.equal(
					keptRow(rows, SPLICE + 'active/' + d.channelId)
				);
			}
		});

		it('a head that does not read throws, for eraSpliceHead and for liveFunding(), never falling back to the funding', () => {
			for (const { device: d, rows } of worlds()) {
				const x = partsOf(rows, d.attempt);
				const key = eras.eraSpliceHeadKey(d.channelId, x.record.finalDigest);
				for (const [name, raw] of [
					['not JSON', '{'],
					['not base64 of a pack', JSON.stringify('!!')],
					['no outpoint', JSON.stringify(bytes(pack({ reconciling: false })))],
					[
						'no reconciling',
						JSON.stringify(bytes(pack({ outpoint: x.outpoint })))
					],
					['not a record', JSON.stringify(bytes(pack(7)))]
				] as const) {
					const changed = { ...rows, [key]: raw };
					const era = conversionOf(changed, d.channelId);
					expect(
						syncOutcome(() => era.liveFunding()),
						d.name + ' ' + name
					).to.have.property('throws');
					expect(
						syncOutcome(() => eras.eraSpliceHead(rowsFn(changed), era)),
						d.name + ' ' + name
					).to.have.property('throws');
				}
			}
		});

		it("on asset, plain, asset era 0's head stands and is never read or rewritten for era 2: era 2 reads its own key, and an adopted era 2 child leaves era 0's row byte for byte", () => {
			for (const n of [0, 1]) {
				const { device: d, rows } = apa(b(), n, b().spliced[n]);
				const active = SPLICE + 'active/' + d.channelId;
				expect(rows[active], d.name).to.be.a('string');
				const x = partsOf(rows, d.attempt);
				const era = conversionOf(rows, d.channelId);
				const reads = readsOf(rows);
				expect(eras.eraSpliceHead(reads.rows, era), d.name).to.equal(undefined);
				expect(reads.read, d.name).to.deep.equal([
					eras.eraSpliceHeadKey(d.channelId, x.record.finalDigest)
				]);
				expect(era.liveFunding(), d.name).to.equal(x.outpoint);
				const child = childAt(d, rows, 0x22, 'acceptor');
				const adopted = withChildren(rows, [child], {
					adopted: child,
					conversionDigest: x.record.finalDigest
				});
				expect(adopted[active], d.name).to.equal(rows[active]);
				expect(
					conversionOf(adopted, d.channelId).liveFunding(),
					d.name
				).to.equal(child.outpoint);
				const opening = eras.openingEra(rowsFn(adopted), d.channelId)!;
				expect(
					eras.eraSpliceHead(rowsFn(adopted), opening),
					d.name
				).to.deep.equal(keptRow(rows, active));
			}
		});
	});

	describe('CH2: the ledger and the view over the children', () => {
		/** The era's fundings over `rows` as a round reads them. */
		const fundingsOf = (
			rows: Rows,
			channelId: string
		): { live: string[]; candidates: Map<string, FundingInventory> } => {
			const { store } = storeOf(rows);
			return liveFundings(
				store,
				channelId,
				enrolledEra(eras.paymentEra(store, channelId))
			);
		};
		const viewOf = (
			rows: Rows,
			channelId: string
		): { view: unknown; rootSatoshis?: bigint } | undefined =>
			readProfileChannel(
				storeOf(rows).store,
				Buffer.from(channelId, 'hex'),
				[]
			);

		it('a pending child gives the root and the child, in both role worlds and both splice roles, each field from its own rows: its own joint keys and local.joint, the era pair payouts by opener role, its balances by splice role', () => {
			let checked = 0;
			for (const { device: d, rows } of worlds())
				for (const [i, role] of (
					['initiator', 'acceptor'] as const
				).entries()) {
					const x = partsOf(rows, d.attempt);
					const child = childAt(d, rows, 0x31 + i, role, {
						added: {
							assetId: ADDED,
							initiator: role === 'initiator' ? '40' : '0',
							acceptor: role === 'initiator' ? '0' : '40'
						}
					});
					const at = withChildren(rows, [child]);
					const { live, candidates } = fundingsOf(at, d.channelId);
					const name = d.name + ' ' + role;
					expect(live, name).to.deep.equal([x.outpoint, child.outpoint]);
					expect(candidates.get(x.outpoint), name).to.deep.equal(
						expectedBase(at, d.attempt)
					);
					const f = candidates.get(child.outpoint)!;
					expect(f, name).to.deep.equal(expectedChild(at, d.attempt, child));
					// Its own keys, which a round over it signs with, never the pair's.
					const own = role === 'initiator' ? 140 + 0x31 + i : 160 + 0x31 + i;
					expect(f.keys[0], name).to.equal(jointOf(own));
					expect(f.keys[0], name).to.equal(
						hex(ownedScript(f.localKey).subarray(1))
					);
					expect(f.keys, name).to.not.include(
						expectedBase(at, d.attempt).keys[0]
					);
					expect(f.payouts, name).to.deep.equal(
						expectedBase(at, d.attempt).payouts
					);
					expect(f.balances, name).to.deep.equal([
						{
							id: x.assetId,
							local: String(x.units.mine),
							peer: String(x.units.theirs)
						},
						{ id: ADDED, local: '40', peer: '0' }
					]);
					expect(f.parent, name).to.deep.equal({
						outpoint: x.outpoint,
						changes: [{ id: ADDED, owner: 'local', delta: '40' }]
					});
					checked++;
				}
			expect(checked).to.equal(12);
		});

		it('a pending child whose receipt row is past 4 MiB gives the same root and child as its small row (#245)', () => {
			for (const { device: d, rows } of worlds()) {
				const child = childAt(d, rows, 0x36, 'initiator');
				// The same receipt padded in a field no inventory reader decodes,
				// as the splice files pad a retained row.
				const padded = {
					...child,
					receipt: { ...child.receipt, padding: '0'.repeat(5 * 1024 * 1024) }
				};
				const small = fundingsOf(withChildren(rows, [child]), d.channelId);
				const large = fundingsOf(withChildren(rows, [padded]), d.channelId);
				// Not vacuous: the small row's child is read and covered.
				expect(small.live, d.name).to.include(child.outpoint);
				expect(large, d.name).to.deep.equal(small);
			}
		});

		it("an adopted child is the root, the era's head naming it, with a pending child of its own; a child not yet witnessed is not covered; a reconciling era head refuses with the held text", () => {
			for (const { device: d, rows } of worlds()) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(
					d,
					rows,
					0x33,
					d.me === 0 ? 'acceptor' : 'initiator'
				);
				const grand = childAt(d, rows, 0x34, 'initiator', {
					parent: child.branch
				});
				const unseen = childAt(d, rows, 0x35, 'initiator', {
					parent: child.branch,
					witnessed: false
				});
				const adopted = withChildren(rows, [child, grand, unseen], {
					adopted: child,
					conversionDigest: x.record.finalDigest
				});
				const { live, candidates } = fundingsOf(adopted, d.channelId);
				expect(live, d.name).to.deep.equal([child.outpoint, grand.outpoint]);
				expect(candidates.get(child.outpoint), d.name).to.deep.equal(
					expectedChild(adopted, d.attempt, child)
				);
				expect(candidates.get(grand.outpoint), d.name).to.deep.equal(
					expectedChild(adopted, d.attempt, grand)
				);
				expect(candidates.has(unseen.outpoint), d.name).to.equal(false);
				// Before the adoption the grandchild is no child of the root.
				const pending = withChildren(rows, [child, grand]);
				expect(fundingsOf(pending, d.channelId).live, d.name).to.deep.equal([
					x.outpoint,
					child.outpoint
				]);
				const reconciling = withChildren(rows, [child], {
					adopted: child,
					conversionDigest: x.record.finalDigest,
					reconciling: true
				});
				expect(
					syncOutcome(() => fundingsOf(reconciling, d.channelId)),
					d.name
				).to.deep.equal(throws(T.held));
				expect(
					(viewOf(reconciling, d.channelId)?.view as { unreadable?: true })
						.unreadable,
					d.name
				).to.equal(true);
			}
		});

		it("the conversion branch reads no dual-splice/v1/active/ key, its own head key and the one listing instead, and never reads an era 0 row past its receipt; the view's fundings are liveFundings' live on every fixture", () => {
			let fixtures = 0;
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(d, rows, 0x36, 'initiator');
				const grand = childAt(d, rows, 0x37, 'acceptor', {
					parent: child.branch
				});
				const head = { adopted: child, conversionDigest: x.record.finalDigest };
				for (const [name, at] of [
					['no child', rows],
					['a pending child', withChildren(rows, [child])],
					[
						'an unwitnessed child',
						withChildren(rows, [
							{ ...child, spec: { ...child.spec, witnessed: false } }
						])
					],
					['an adopted child', withChildren(rows, [child], head)],
					[
						'an adopted child and a pending one',
						withChildren(rows, [child, grand], head)
					]
				] as const) {
					const counted = storeOf(at);
					const enrolled = enrolledEra(
						eras.paymentEra(counted.store, d.channelId)
					);
					counted.reset();
					const { live } = liveFundings(counted.store, d.channelId, enrolled);
					const read = (): string[] => [...counted.keys];
					const spliceReads = read().filter((key) => key.startsWith(SPLICE));
					expect(
						spliceReads.filter((key) => key.startsWith(SPLICE + 'active/')),
						d.name + ' ' + name
					).to.deep.equal([]);
					expect(spliceReads[0], d.name + ' ' + name).to.equal(
						eras.eraSpliceHeadKey(d.channelId, x.record.finalDigest)
					);
					expect(
						counted.lists.filter((p) => p.startsWith(SPLICE)),
						d.name + ' ' + name
					).to.deep.equal([SPLICE + 'exits/' + d.channelId + '/']);
					// Era 0's splice: its pointer and receipt only.
					if (d.name.startsWith('asset, plain, asset')) {
						const zero = eraZeroSplice(rows, d.channelId);
						expect(
							spliceReads.filter((key) =>
								key.startsWith(SPLICE + 'splice/' + zero.attempt + '/')
							),
							d.name + ' ' + name
						).to.deep.equal([SPLICE + 'splice/' + zero.attempt + '/exits']);
						expect(live, d.name + ' ' + name).to.not.include(
							zero.branch.fundingTxid + ':' + zero.branch.outputIndex
						);
					}
					counted.reset();
					const listed = readProfileChannel(
						counted.store,
						Buffer.from(d.channelId, 'hex'),
						[]
					)!.view;
					expect(
						listed.fundings.map((f) => f.outpoint),
						d.name + ' ' + name
					).to.deep.equal(live);
					expect(
						counted.keys.filter((key) => key.startsWith(SPLICE + 'active/')),
						d.name + ' ' + name
					).to.deep.equal([]);
					fixtures++;
				}
			}
			expect(fixtures).to.equal(30);
		});

		it("on asset, plain, asset with era 0's adopted splice, its head standing and again reconciling, era 2's fundings are the seed base and its view the seed view", () => {
			for (const n of [0, 1]) {
				const { device: d, rows } = apa(b(), n, b().spliced[n]);
				const active = SPLICE + 'active/' + d.channelId;
				const head = keptRow<ActiveSplice>(rows, active);
				const reconciling = {
					...rows,
					[active]: JSON.stringify(bytes(pack({ ...head, reconciling: true })))
				};
				for (const at of [rows, reconciling]) {
					const expected = expectedBase(at, d.attempt);
					const { live, candidates } = fundingsOf(at, d.channelId);
					expect(live, d.name).to.deep.equal([expected.outpoint]);
					expect([...candidates.entries()], d.name).to.deep.equal([
						[expected.outpoint, expected]
					]);
					expect(viewOf(at, d.channelId), d.name).to.deep.equal(
						seedView(at, d.attempt, d.channelId)
					);
				}
			}
		});

		it("the view lists a pending child's funding and units after the era's, and an adopted child's alone, with its funding output's value as the root's", () => {
			for (const { device: d, rows } of worlds()) {
				const x = partsOf(rows, d.attempt);
				const role = d.me === 0 ? 'acceptor' : 'initiator';
				const child = childAt(d, rows, 0x38, role, {
					added: {
						assetId: ADDED,
						initiator: role === 'initiator' ? '40' : '0',
						acceptor: role === 'initiator' ? '0' : '40'
					}
				});
				const seedEntry = entryOf(x.outpoint, [
					{
						id: x.assetId,
						local: String(x.units.mine),
						peer: String(x.units.theirs)
					}
				]);
				const own = entryOf(child.outpoint, [
					{
						id: x.assetId,
						local: String(x.units.mine),
						peer: String(x.units.theirs)
					},
					{ id: ADDED, local: '40', peer: '0' }
				]);
				const pending = withChildren(rows, [child]);
				expect(viewOf(pending, d.channelId), d.name).to.deep.equal(
					seedView(pending, d.attempt, d.channelId, [seedEntry, own])
				);
				const adopted = withChildren(rows, [child], {
					adopted: child,
					conversionDigest: x.record.finalDigest
				});
				expect(viewOf(adopted, d.channelId), d.name).to.deep.equal(
					seedView(
						adopted,
						d.attempt,
						d.channelId,
						[own],
						BigInt(child.tx.outs[0].value)
					)
				);
			}
		});
	});

	describe('CH3: the claim era walks a child back to its era', () => {
		/** The opened channel at device `n` with era 0's adopted splice and no conversion to an asset: b1's to bitcoin, or none at all. */
		const unconverted = (
			n: number
		): { name: string; device: Device; rows: Rows }[] => {
			const d = b().b1.devices[n];
			const rows = { ...b().b1.confirmed[n], ...b().spliced[n] };
			return [
				{ name: d.name + ' converted to bitcoin', device: d, rows },
				{
					name: d.name + ' never converted',
					device: d,
					rows: withoutPrefix(rows, NS)
				}
			];
		};
		/** A constructed era 0 child of the opened channel, spending `parent`. */
		const eraZeroChild = (
			d: Device,
			parent: Branch,
			tag: number,
			o: Partial<ChildSpec> = {}
		): Child =>
			childOf(
				d.channelId,
				{
					tag,
					parent,
					role: 'initiator',
					units: { assetId: ADDED, initiator: '1', acceptor: '1' },
					...o
				},
				'0'
			);
		/** `rows` with the receipt row of `child` replaced by one that does not read. */
		const unreadable = (rows: Rows, child: Child): Rows => ({
			...rows,
			[SPLICE + 'splice/' + child.attempt + '/exits']: JSON.stringify(
				bytes(Buffer.from('{"channelId":'))
			)
		});
		/** `rows` with a receipt of `digest` at `attempt` whose candidate is `candidate` and with no parent, as the payout test retains one. */
		const parentless = (
			rows: Rows,
			channelId: string,
			tag: number,
			candidate: Branch
		): Rows => {
			const { store } = storeOf(rows);
			const attempt = Buffer.alloc(32, tag + 1);
			const digest = hex(Buffer.alloc(32, tag));
			retainSplice(store, 'exits/' + channelId + '/' + digest, attempt);
			retainSplice(
				store,
				'splice/' + hex(attempt) + '/exits',
				pack({
					channelId,
					finalDigest: digest,
					stateNumber: '0',
					minimumDepth: CHILD_DEPTH,
					candidate: { ...candidate, minimumDepth: CHILD_DEPTH }
				})
			);
			return rowsOf(store);
		};

		it("a root first, before any splice receipt is read: the conversion's candidate gives its era on a channel opened plain and on asset, plain, asset, and the opening's funding the opening", () => {
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(d, rows, 0x41, 'initiator');
				const at = withChildren(rows, [child]);
				const roots: [string, unknown][] = [
					[x.outpoint, conversionNamed(at, d.attempt)]
				];
				if (rows[POINTER + d.channelId] !== undefined)
					roots.push([
						openingOutpoint(at, d.channelId),
						{
							kind: 'opening',
							attempt: hex(
								unbytes(JSON.parse(at[POINTER + d.channelId]) as string)
							)
						}
					]);
				for (const [funding, era] of roots) {
					const reads = readsOf(at);
					expect(
						named(eras.claimEra(reads.rows, reads.keys, d.channelId, funding)),
						d.name
					).to.deep.equal(era);
					expect(
						reads.read.filter((key) => key.startsWith(SPLICE)),
						d.name
					).to.deep.equal([]);
					expect(
						reads.listed.filter((key) => key.startsWith(SPLICE)),
						d.name
					).to.deep.equal([]);
				}
			}
		});

		it("with no conversion to an asset, step 1 is today's: an era 0 child, the payout test's receipt with no parent, and an era 0 chain whose middle receipt does not read each give the opening", () => {
			for (const n of [0, 1])
				for (const { name, device: d, rows } of unconverted(n)) {
					const zero = eraZeroSplice(rows, d.channelId);
					const s1 = eraZeroChild(d, zero.branch, 0x42);
					const s2 = eraZeroChild(d, s1.branch, 0x43);
					const broken = unreadable(withChildren(rows, [s1, s2]), s1);
					const lone = childOf(
						d.channelId,
						{
							tag: 0x44,
							parent: zero.branch,
							role: 'initiator',
							units: { assetId: ADDED, initiator: '1', acceptor: '1' }
						},
						'0'
					);
					const loose = parentless(rows, d.channelId, 0x44, lone.branch);
					const opening = {
						kind: 'opening',
						attempt: hex(
							unbytes(JSON.parse(rows[POINTER + d.channelId]) as string)
						)
					};
					for (const [case_, at, funding] of [
						[
							'the era 0 splice',
							rows,
							zero.branch.fundingTxid + ':' + zero.branch.outputIndex
						],
						['a child of it', withChildren(rows, [s1]), s1.outpoint],
						['the child past an unreadable receipt', broken, s2.outpoint],
						['a receipt with no parent', loose, lone.outpoint]
					] as const)
						expect(
							named(claimEraOf(at, d.channelId, funding)),
							name + ' ' + case_
						).to.deep.equal(opening);
				}
		});

		it("with a conversion to an asset, the walk: an era 0 child gives the opening on asset, plain, asset, and a conversion era's child, pending or adopted, and a child of a child give that era on a channel opened plain and on asset, plain, asset", () => {
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(d, rows, 0x45, 'initiator');
				const grand = childAt(d, rows, 0x46, 'acceptor', {
					parent: child.branch
				});
				const era = conversionNamed(rows, d.attempt);
				for (const at of [
					withChildren(rows, [child, grand]),
					withChildren(rows, [child, grand], {
						adopted: child,
						conversionDigest: x.record.finalDigest
					})
				]) {
					expect(
						named(claimEraOf(at, d.channelId, child.outpoint)),
						d.name
					).to.deep.equal(era);
					expect(
						named(claimEraOf(at, d.channelId, grand.outpoint)),
						d.name
					).to.deep.equal(era);
					// A receipt that does not read, of another splice, is skipped.
					const other = childAt(d, rows, 0x47, 'initiator');
					expect(
						named(
							claimEraOf(
								unreadable(withChildren(at, [other]), other),
								d.channelId,
								grand.outpoint
							)
						),
						d.name
					).to.deep.equal(era);
					// A receipt whose own identity differs from its pointer's is one
					// the splice loaders refuse: no walk takes it, though it parses.
					const forged = childAt(d, rows, 0x4f, 'initiator', {
						parent: child.branch
					});
					forged.receipt = { ...forged.receipt, finalDigest: 'ee'.repeat(32) };
					expect(
						claimEraOf(
							withChildren(at, [forged]),
							d.channelId,
							forged.outpoint
						),
						d.name
					).to.equal(undefined);
				}
				if (rows[POINTER + d.channelId] === undefined) continue;
				const zero = eraZeroSplice(rows, d.channelId);
				const s1 = eraZeroChild(d, zero.branch, 0x48);
				const opening = {
					kind: 'opening',
					attempt: hex(
						unbytes(JSON.parse(rows[POINTER + d.channelId]) as string)
					)
				};
				const at = withChildren(rows, [child, s1]);
				expect(
					named(
						claimEraOf(
							at,
							d.channelId,
							zero.branch.fundingTxid + ':' + zero.branch.outputIndex
						)
					),
					d.name
				).to.deep.equal(opening);
				expect(
					named(claimEraOf(at, d.channelId, s1.outpoint)),
					d.name
				).to.deep.equal(opening);
				expect(
					named(claimEraOf(at, d.channelId, child.outpoint)),
					d.name
				).to.deep.equal(era);
			}
		});

		it('on asset, plain, asset a broken era 0 chain and a parentless receipt give no era, by design; two receipts on one candidate throw; a walk to no root, or round a cycle, gives none', () => {
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const child = childAt(d, rows, 0x49, 'initiator');
				// Two receipts naming one candidate, at the claim and one step up.
				const twin = {
					...child,
					digest: hex(Buffer.alloc(32, 0x4a)),
					attempt: hex(Buffer.alloc(32, 0x4b))
				};
				twin.receipt = { ...child.receipt, finalDigest: twin.digest };
				const grand = childAt(d, rows, 0x4c, 'initiator', {
					parent: child.branch
				});
				const doubled = withChildren(rows, [child, twin, grand]);
				expect(
					syncOutcome(() => claimEraOf(doubled, d.channelId, child.outpoint)),
					d.name
				).to.deep.equal(throws(T.unreadable));
				expect(
					syncOutcome(() => claimEraOf(doubled, d.channelId, grand.outpoint)),
					d.name
				).to.deep.equal(throws(T.unreadable));
				// A parent no receipt names and no root is: no era.
				const stray = childOf(
					d.channelId,
					{
						tag: 0x4d,
						parent: { ...retained(child.branch), fundingTxid: 'f0'.repeat(32) },
						role: 'initiator',
						units: { assetId: ADDED, initiator: '1', acceptor: '1' }
					},
					'0'
				);
				expect(
					claimEraOf(withChildren(rows, [stray]), d.channelId, stray.outpoint),
					d.name
				).to.equal(undefined);
				// A cycle: each receipt's parent the other's candidate.
				const first = childAt(d, rows, 0x4e, 'initiator', {
					parent: {
						...retained(child.branch),
						fundingTxid: 'f1'.repeat(32),
						outputIndex: 0
					}
				});
				const second = childAt(d, rows, 0x50, 'initiator', {
					parent: first.branch
				});
				const looped = {
					...first,
					receipt: { ...first.receipt, parent: retained(second.branch) }
				};
				const cycle = withChildren(rows, [looped, second]);
				expect(claimEraOf(cycle, d.channelId, first.outpoint), d.name).to.equal(
					undefined
				);
				expect(
					claimEraOf(cycle, d.channelId, second.outpoint),
					d.name
				).to.equal(undefined);
				if (rows[POINTER + d.channelId] === undefined) continue;
				// Changed by design: on a converted channel the opening is one
				// era of several, so a chain that breaks gives none.
				const zero = eraZeroSplice(rows, d.channelId);
				const s1 = eraZeroChild(d, zero.branch, 0x51);
				const s2 = eraZeroChild(d, s1.branch, 0x52);
				expect(
					claimEraOf(
						unreadable(withChildren(rows, [s1, s2]), s1),
						d.channelId,
						s2.outpoint
					),
					d.name
				).to.equal(undefined);
				const lone = eraZeroChild(d, zero.branch, 0x53);
				expect(
					claimEraOf(
						parentless(rows, d.channelId, 0x53, lone.branch),
						d.channelId,
						lone.outpoint
					),
					d.name
				).to.equal(undefined);
			}
		});

		it("a corrupt pair of live records sharing a candidate refuses only the claims that reach it: an era 0 child's claim on asset, plain, asset is answered, and the shared candidate's and its child's refuse", () => {
			for (const n of [0, 1]) {
				const { device: d, rows } = apa(b(), n, b().spliced[n]);
				const x = partsOf(rows, d.attempt);
				const copy = 'c9'.repeat(32);
				const pair = {
					...rows,
					...Object.fromEntries(
						Object.entries(rows)
							.filter(
								([key]) =>
									key === attemptKey(d.attempt) ||
									key.startsWith(attemptKey(d.attempt) + '/')
							)
							.map(([key, value]) => [key.replace(d.attempt, copy), value])
					)
				};
				const at = edited(pair, attemptKey(copy), (r) => ({
					...r,
					attempt: copy,
					finalDigest: 'c8'.repeat(32)
				}));
				const child = childAt(d, rows, 0x54, 'initiator');
				const zero = eraZeroSplice(rows, d.channelId);
				const withChild = withChildren(at, [child]);
				expect(
					named(
						claimEraOf(
							withChild,
							d.channelId,
							zero.branch.fundingTxid + ':' + zero.branch.outputIndex
						)
					),
					d.name
				).to.deep.equal({
					kind: 'opening',
					attempt: hex(
						unbytes(JSON.parse(rows[POINTER + d.channelId]) as string)
					)
				});
				expect(
					syncOutcome(() => claimEraOf(withChild, d.channelId, x.outpoint)),
					d.name
				).to.deep.equal(throws(T.unreadable));
				expect(
					syncOutcome(() => claimEraOf(withChild, d.channelId, child.outpoint)),
					d.name
				).to.deep.equal(throws(T.unreadable));
			}
		});

		it('a conversion to an asset whose final part is missing or does not read still takes the walk: on asset, plain, asset neither an era 2 child nor an era 0 chain past an unreadable receipt is given the opening', () => {
			for (const n of [0, 1]) {
				const { device: d, rows } = apa(b(), n, b().spliced[n]);
				const child = childAt(d, rows, 0x5c, 'initiator');
				const zero = eraZeroSplice(rows, d.channelId);
				const s1 = eraZeroChild(d, zero.branch, 0x5e);
				const s2 = eraZeroChild(d, s1.branch, 0x58);
				const spliced = unreadable(withChildren(rows, [child, s1, s2]), s1);
				const final = partOf(d.attempt, 'final');
				for (const [how, at] of [
					['missing', without(spliced, final)],
					['unreadable', { ...spliced, [final]: '{' }]
				] as const)
					for (const funding of [child.outpoint, s2.outpoint])
						expect(
							claimEraOf(at, d.channelId, funding),
							`${d.name} final ${how} ${funding}`
						).to.equal(undefined);
			}
		});
	});

	/** A claim at `d` on the era's own candidate at the conversion's digest, (i), from its `exits` receipt. */
	const ownClaim = (
		d: Device,
		rows: Rows,
		holder: Holder,
		penalty = false
	): IAssetOpeningPayout => {
		const x = partsOf(rows, d.attempt);
		const eb = x.b;
		const local = holder === 'local';
		const proofs = local ? eb.localProofs : eb.remoteProofs;
		const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
		const member = {
			fundingTxid: eb.fundingTxid,
			fundingOutputIndex: eb.outputIndex
		};
		return {
			walletGeneration: 5,
			fundingLineage: lineageOf(rows, d.attempt, []),
			virtualPayout: {
				channelId: d.channelId,
				...member,
				stateNumber: x.exits.stateNumber,
				revocationPubkey: pub(53)
			},
			...(penalty && { revocation: { signVirtual: () => Buffer.alloc(64) } }),
			splice: {
				finalDigest: x.exits.finalDigest,
				stateNumber: x.exits.stateNumber,
				generation: 'candidate' as const,
				...member
			},
			candidate: candidateOf(d, rows),
			fundingProofs: unhex(eb.fundingProofs),
			exitProofs: unhex(proofs),
			holder,
			parent: Transaction.fromHex(
				local ? eb.localCommitment : eb.remoteCommitment
			),
			outputIndex: penalty
				? decoded.localAssets[0].proof.inclusionProof.outputIndex
				: (local ? eb.localRecovery : eb.remoteRecovery).ownedOutputIndex!,
			delay: penalty ? 0 : local ? 12 : 1,
			feeRate: 1,
			signSweep: (): Buffer[] => [Buffer.alloc(64)]
		} as IAssetOpeningPayout;
	};
	/** The opening's own payout key on `rows` of `channelId`: the plan's, which no conversion era's claim may take. */
	const openingPayout = (rows: Rows, channelId: string): unknown => {
		const attempt = hex(
			unbytes(JSON.parse(rows[POINTER + channelId]) as string)
		);
		return (
			JSON.parse(rows[OPENING + 'local/' + attempt]) as { payout?: unknown }
		).payout;
	};

	describe("CH4: shape (iii), a child's commitment at its splice state", () => {
		it("each holder's claim and the penalty on a pending child and on an adopted one, the era's head naming it, take the era's owner and the child's funding at its own depth, and the engine's receipt gate and import over the payout record hand the era's locator, in both role worlds and on asset, plain, asset, never era 0's", async () => {
			let claims = 0;
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(
					d,
					rows,
					0x61,
					d.me === 0 ? 'acceptor' : 'initiator'
				);
				for (const [state, at] of [
					['pending', withChildren(rows, [child])],
					[
						'adopted',
						withChildren(rows, [child], {
							adopted: child,
							conversionDigest: x.record.finalDigest
						})
					]
				] as const) {
					const s = seated(d, at);
					for (const k of kindsOf(d)) {
						const name = `${d.name} ${state} ${k.name}`;
						const ctx = childClaim(d, at, [child], k.holder, k.penalty);
						const handed = await claimed(s, ctx);
						expect(handed, name).to.deep.equal({
							owner: conversionOwner(at, d.attempt),
							funding: childFunding(child, d.attempt)
						});
						if (at[POINTER + d.channelId] !== undefined)
							expect(
								(handed as Handed & { owner: { payout: unknown } }).owner
									.payout,
								name
							).to.not.deep.equal(openingPayout(at, d.channelId));
						const g = await gated(
							d,
							at,
							ctx.parent.getId(),
							ctx.outputIndex,
							ctx.fundingLineage!
						);
						const locator = conversionLocator(at, d.channelId, d.attempt);
						expect(g, name).to.deep.equal({
							gate: { value: true },
							restore: { value: locator },
							...(g.engine && { engine: { value: locator } })
						});
						claims++;
					}
				}
			}
			expect(claims).to.equal(18);
		});

		it("the conversion's own digest still reads its exits; a child's claim needs no conversion exits part; a child's receipt below the era's seed refuses", async () => {
			for (const { device: d, rows } of worlds()) {
				const child = childAt(d, rows, 0x62, 'initiator');
				const at = withChildren(rows, [child]);
				const x = partsOf(rows, d.attempt);
				const k = kindsOf(d)[0];
				expect(
					await claimed(seated(d, at), ownClaim(d, at, k.holder, k.penalty)),
					d.name
				).to.deep.equal({
					owner: conversionOwner(at, d.attempt),
					funding: {
						fundingTxid: x.b.fundingTxid,
						fundingOutputIndex: x.b.outputIndex,
						minimumDepth: x.depth,
						proofAttempt: d.attempt
					}
				});
				const bare = seated(d, without(at, partOf(d.attempt, 'exits')));
				expect(
					await claimed(bare, childClaim(d, at, [child], k.holder, k.penalty)),
					d.name
				).to.deep.equal({
					owner: conversionOwner(at, d.attempt),
					funding: childFunding(child, d.attempt)
				});
				expect(
					await claimed(bare, ownClaim(d, at, k.holder, k.penalty)),
					d.name
				).to.deep.equal(throws('No retained splice commitments'));
				// A receipt below the seed, which no splice of the era makes.
				const seed = BigInt(x.record.parent.stateNumber);
				expect(seed, d.name).to.equal(7n);
				const early = childAt(d, rows, 0x63, 'initiator', { state: '3' });
				const old = withChildren(rows, [early]);
				expect(
					await claimed(
						seated(d, old),
						childClaim(d, old, [early], k.holder, k.penalty)
					),
					d.name
				).to.deep.equal(throws(T.splice));
			}
		});

		it("(c): on a child's funding and on the conversion's candidate, a digest naming no receipt, an era 0 splice digest and another child's digest each refuse with the match's text, no SX loader called and no exit-depths read; (b) reads the depth there", async () => {
			let refused = 0;
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const child = childAt(d, rows, 0x64, 'initiator');
				const other = childAt(d, rows, 0x65, 'acceptor');
				const at = withChildren(rows, [child, other]);
				const s = seated(d, at);
				const k = kindsOf(d)[0];
				const digests = [
					['a digest naming no receipt', 'ef'.repeat(32)],
					['another child', other.digest],
					...(rows[POINTER + d.channelId] !== undefined
						? [['an era 0 splice', eraZeroSplice(rows, d.channelId).digest]]
						: [])
				];
				for (const [on, claim] of [
					[
						"the child's funding",
						childClaim(d, at, [child], k.holder, k.penalty)
					],
					["the conversion's candidate", ownClaim(d, at, k.holder, k.penalty)]
				] as const)
					for (const [name, digest] of digests) {
						const ctx = {
							...claim,
							splice: { ...claim.splice!, finalDigest: digest }
						};
						const { value, calls } = await sxCalls(s.counted, () =>
							claimed(s, ctx)
						);
						expect(value, `${d.name} ${on} ${name}`).to.deep.equal(
							throws(T.splice)
						);
						expect(calls, `${d.name} ${on} ${name}`).to.deep.equal([]);
						refused++;
					}
				const { value, calls } = await sxCalls(s.counted, () =>
					claimed(s, childClaim(d, at, [child], k.holder, k.penalty))
				);
				expect(value, d.name).to.deep.equal({
					owner: conversionOwner(at, d.attempt),
					funding: childFunding(child, d.attempt)
				});
				expect(calls, d.name).to.deep.equal([
					'loadWalletSpliceDepth',
					SPLICE + 'splice/' + child.attempt + '/exit-depths'
				]);
				expect(x.outpoint).to.not.equal(child.outpoint);
			}
			expect(refused).to.equal(2 * (2 * 4 + 3 * 2));
		});

		it("the candidate rule stands before the dispatch: the other opener role, and on asset, plain, asset another opening's funding, refuse before the payout wallet is reached", async () => {
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const child = childAt(d, rows, 0x66, 'initiator');
				const at = withChildren(rows, [child]);
				const s = seated(d, at);
				const k = kindsOf(d)[0];
				const own = childClaim(d, at, [child], k.holder, k.penalty);
				const wrong: IOpeningCandidate[] = [
					{ ...own.candidate, isInitiator: d.me !== 0 },
					...(rows[POINTER + d.channelId] !== undefined
						? [{ ...own.candidate, fundingTxHex: PLAIN_OPENING }]
						: [])
				];
				for (const candidate of wrong)
					expect(await claimed(s, { ...own, candidate }), d.name).to.deep.equal(
						throws(T.candidate)
					);
			}
		});
	});

	describe('CH5: shape (ii) and the HTLC claims on a child', () => {
		/** `rows` with a secured round at `state` over `child`'s funding, its receipt as the round retains it. */
		const withRound = (
			rows: Rows,
			d: Device,
			child: Child,
			state: bigint
		): Rows => {
			const { store } = storeOf(rows);
			const digest = hex(sha('a round over the child at ' + state));
			const cb = child.branch;
			retainSplice(
				store,
				`update/${d.channelId}/${state}/${digest}/retained`,
				pack({
					channelId: d.channelId,
					digest,
					stateNumber: String(state),
					members: [
						{
							outpoint: child.outpoint,
							funding: cb.funding,
							minimumDepth: CHILD_DEPTH,
							fundingRoot: cb.fundingRoot,
							fundingProofs: bytes(unhex(cb.fundingProofs)),
							localCommitment: cb.localCommitment,
							remoteCommitment: cb.remoteCommitment,
							localProofs: cb.localProofs,
							remoteProofs: cb.remoteProofs,
							ledger: {
								balances: [],
								htlcs: [],
								next: { local: '0', peer: '0' }
							}
						}
					]
				})
			);
			return rowsOf(store);
		};
		/** A claim on `child`'s round at `state` of `holder`, as the engine hands (ii) on an era's funding (AOV:524-537). */
		const roundClaim = (
			d: Device,
			rows: Rows,
			child: Child,
			state: bigint,
			holder: Holder,
			penalty = false
		): IAssetOpeningPayout => {
			const claim = childClaim(d, rows, [child], holder, penalty);
			const { splice: _splice, ...rest } = claim;
			return {
				...rest,
				virtualPayout: { ...claim.virtualPayout!, stateNumber: String(state) },
				update: {
					roundDigest: hex(sha('a round over the child at ' + state)),
					stateNumber: String(state),
					fundingTxid: child.branch.fundingTxid,
					fundingOutputIndex: child.branch.outputIndex
				}
			} as IAssetOpeningPayout;
		};
		/** An HTLC claim's context on `funding`, as the engine scopes it. */
		const htlcCtx = (
			d: Device,
			rows: Rows,
			funding: string,
			over: Partial<IAssetOpeningHtlcPayout> = {}
		): IAssetOpeningHtlcPayout => {
			const [txid, index] = funding.split(':');
			return {
				walletGeneration: 5,
				candidate: candidateOf(d, rows),
				virtualPayout: {
					channelId: d.channelId,
					fundingTxid: txid,
					fundingOutputIndex: Number(index),
					stateNumber: '8',
					revocationPubkey: pub(53)
				},
				holder: 'local',
				kind: 'htlc_timeout',
				...over
			} as IAssetOpeningHtlcPayout;
		};

		it("(ii) on a child above the seed, and recoverHtlc on a child, pending and adopted, answer with the era's owner and locator, in both role worlds and on asset, plain, asset; the candidate rule stands for each", async () => {
			for (const { device: d, rows } of worlds((n) => b().spliced[n])) {
				const x = partsOf(rows, d.attempt);
				const seed = BigInt(x.record.parent.stateNumber);
				const child = childAt(d, rows, 0x71, 'initiator');
				for (const [state, at] of [
					[
						'pending',
						withRound(withChildren(rows, [child]), d, child, seed + 1n)
					],
					[
						'adopted',
						withRound(
							withChildren(rows, [child], {
								adopted: child,
								conversionDigest: x.record.finalDigest
							}),
							d,
							child,
							seed + 1n
						)
					]
				] as const) {
					const s = seated(d, at);
					for (const k of kindsOf(d))
						expect(
							await claimed(
								s,
								roundClaim(d, at, child, seed + 1n, k.holder, k.penalty)
							),
							`${d.name} ${state} ${k.name}`
						).to.deep.equal({
							owner: conversionOwner(at, d.attempt),
							funding: childFunding(child, d.attempt)
						});
					expect(
						await htlcHanded(s, htlcCtx(d, at, child.outpoint)),
						`${d.name} ${state}`
					).to.deep.equal({
						owner: conversionLocator(at, d.channelId, d.attempt),
						conversion: true
					});
					const k = kindsOf(d)[0];
					const claim = roundClaim(
						d,
						at,
						child,
						seed + 1n,
						k.holder,
						k.penalty
					);
					const wrong: IOpeningCandidate[] = [
						{ ...claim.candidate, isInitiator: d.me !== 0 },
						...(rows[POINTER + d.channelId] !== undefined
							? [{ ...claim.candidate, fundingTxHex: PLAIN_OPENING }]
							: [])
					];
					for (const candidate of wrong) {
						expect(
							await claimed(s, { ...claim, candidate }),
							d.name
						).to.deep.equal(throws(T.candidate));
						expect(
							await htlcHanded(
								s,
								htlcCtx(d, at, child.outpoint, { candidate })
							),
							d.name
						).to.deep.equal(throws(T.candidate));
					}
				}
			}
		});
	});

	describe('CH6: a stuck conversion over a child of the era before it', () => {
		const stuckOver = (n: number): Stuck => stuckAt(b(), n);

		it("the previous era's adopted child as the stuck record's parent gives that era, held; the record funding there while the head names the child, the child with no head, and a head that does not read each throw", () => {
			for (const n of [0, 1]) {
				const { device: d, rows, era, child } = stuckOver(n);
				const x = partsOf(rows, era);
				const head = { adopted: child, conversionDigest: x.record.finalDigest };
				const seed = BigInt(
					(JSON.parse(rows[eraKey(d.channelId)]) as { stateNumber: string })
						.stateNumber
				);
				const ok = parented(withChildren(rows, [child], head), child.outpoint);
				const held = eras.readAssetEra(
					rowsFn(ok),
					d.channelId
				) as eras.ConversionEra;
				expect(
					held && {
						kind: held.kind,
						attempt: held.attempt,
						hold: held.hold,
						ceiling: held.ceiling,
						live: held.liveFunding(),
						funding: held.funding()?.outpoint
					},
					d.name
				).to.deep.equal({
					kind: 'conversion',
					attempt: era,
					hold: 'stuck',
					ceiling: seed,
					live: child.outpoint,
					funding: x.outpoint
				});
				// The era before the child: the record funding, with no head.
				const before = eras.readAssetEra(
					rowsFn(parented(rows, x.outpoint)),
					d.channelId
				);
				expect(
					before?.kind === 'conversion' && before.liveFunding(),
					d.name
				).to.equal(x.outpoint);
				for (const [name, at] of [
					[
						'the record funding while the head names the child',
						parented(withChildren(rows, [child], head), x.outpoint)
					],
					[
						'the child with no head',
						parented(withChildren(rows, [child]), child.outpoint)
					],
					[
						'a head that does not read',
						{
							...parented(withChildren(rows, [child]), child.outpoint),
							[eras.eraSpliceHeadKey(d.channelId, x.record.finalDigest)]: '{'
						}
					]
				] as const)
					expect(
						syncOutcome(() => eras.readAssetEra(rowsFn(at), d.channelId)),
						d.name + ' ' + name
					).to.deep.equal(throws(T.unreadable));
			}
		});
	});
});

/*
 * Rounds over a conversion era's funding, as T5b3's payments test runs
 * them (copied here, its world builder's own helpers): the members from
 * the `final` part, the candidate's funding keys by opener index and its
 * root, the channel's basepoints by opener index, and each holder's view
 * from the update world's builder over the candidate's own output.
 */
/** The candidate's funding key bytes by opening role: the opener's pub(63), the acceptor's pub(64). */
const CANDIDATE = [63, 64];
/** The seed's next HTLC ids the engine would carry, by opener index: the opener's 5, the acceptor's 9. */
const IDS: readonly [bigint, bigint] = [5n, 9n];
/** The plain parent's funding key bytes by opening role, as the conversion world's `PARENT_KEYS`. */
const PARENT = [61, 62];
/** The seed digest the engine's record writer computes (FCT:414-442), from the `exits` receipt, the ids in opener order. */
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
/** An era's funding as its rounds' members name it, from the `final` part. */
interface EraFunding {
	tx: Transaction;
	index: number;
	outpoint: string;
	root: Buffer;
	proofs: Buffer;
	seed: bigint;
	assetId: string;
}
const fundingOf = (rows: Rows, attempt: string): EraFunding => {
	const x = partsOf(rows, attempt);
	return {
		tx: x.tx,
		index: x.final.fundingIndex,
		outpoint: x.outpoint,
		root: Buffer.from(x.final.root, 'hex'),
		proofs: unbytes(x.final.proofs),
		seed: BigInt(x.record.parent.stateNumber),
		assetId: x.assetId
	};
};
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
					localFundingPubkey: hex(pub(CANDIDATE[s.me])),
					remoteFundingPubkey: hex(pub(CANDIDATE[1 - s.me])),
					localFundingKeyIndex: 9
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
/** The commitment of `side` a member's evidence proves, the local one signed over the era's funding. */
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
					fundingPrivateKey(CANDIDATE, f.root)
				)
			)
		]);
	}
	return v;
};
/** What a round left at each seat, by opener index. */
interface Ran {
	rounds: UpdateRound[];
	evidence: MemberEvidence[];
	exact: { local: Transaction; remote: Transaction }[];
}
/** One round over the era at both seats: each side's check, both view signatures, HTLC signatures and verification, then both retained. */
const runEraRound = async (
	pair: Seat[],
	f: EraFunding,
	o: RoundSpec
): Promise<Ran> => {
	const at = [...pair].sort((a, c) => a.me - c.me);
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
	const evidence = verified.map((e) => e[0]);
	const exact: Ran['exact'] = [];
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
	return { rounds, evidence, exact };
};

describe('an HTLC claim on a child whose units its splice brought in (#2151 T5b4a, MUST 3)', function () {
	this.timeout(600000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});
	const b = (): Built => built!;

	it("the taker's offered HTLC on a child holding only an issuance the child's splice brought in from a wallet coin is claimed through its presigned second-level timeout: its history holds no proof at the era's funding, so the lineage answers for it, the era's record edge taken as verified and the child's splice edge walked on the chain", async function () {
		// A world's own rounds over its conversion's candidate R, which hold
		// the minted issuance the giver's coin brought in: R stands as a
		// CONSTRUCTED child of an era whose own funding is R's plain parent P,
		// so no history of R's units holds a proof at the era's funding, as
		// for a child whose splice brought an issuance in from a wallet coin.
		const pair = b().w1.devices.map((d, n) => seated(d, b().w1.confirmed[n]));
		const rows0 = b().w1.confirmed[0];
		const s0 = pair[0];
		const f = fundingOf(rows0, s0.attempt);
		const t = pair.find((p) => p.taker)!.me;
		const g = 1 - t;
		const tag = 'MUST 3';
		const A: Logical = {
			offerer: t,
			id: IDS[t],
			units: 70n,
			preimage: sha(tag + ' A')
		};
		const B: Logical = {
			offerer: t,
			id: IDS[t] + 1n,
			units: 30n,
			preimage: sha(tag + ' B')
		};
		const C: Logical = {
			offerer: g,
			id: IDS[g],
			units: 20n,
			preimage: sha(tag + ' C')
		};
		const digest = (state: bigint): Buffer => sha(`${tag} round ${state}`);
		const n = f.seed;
		await runEraRound(pair, f, {
			state: n + 1n,
			digest: digest(n + 1n),
			priorDigest: engineSeedDigest(rows0, s0.attempt, s0.channelId, IDS),
			changes: (me) => [addOf(A, me, f.assetId)],
			htlcs: (me) => [htlcOf(A, me, f.assetId)]
		});
		await runEraRound(pair, f, {
			state: n + 2n,
			digest: digest(n + 2n),
			priorDigest: digest(n + 1n),
			changes: (me) => [fulfilOf(A, me)],
			htlcs: () => []
		});
		const s3 = await runEraRound(pair, f, {
			state: n + 3n,
			digest: digest(n + 3n),
			priorDigest: digest(n + 2n),
			changes: (me) => [addOf(B, me, f.assetId), addOf(C, me, f.assetId)],
			htlcs: (me) => [htlcOf(B, me, f.assetId), htlcOf(C, me, f.assetId)]
		});
		const s = pair.find((p) => p.taker)!;
		const x = partsOf(rowsOf(s.store), s.attempt);
		const w = s.x.w;
		const parentTx = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
		const P = parentTx.getId() + ':' + w.parent.index;
		expect(
			x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex
		).to.equal(P);
		// The relabelled rows: the conversion's record, its parent the era's
		// own conversion parent, never seen, and its `final` naming P; then
		// R's splice receipt, its parent P. The era/ head, which named R, is
		// gone: no claim reads it.
		const era = s.attempt;
		const conversionParent = 'c3'.repeat(32);
		const childDigest = 'e9'.repeat(32);
		const childAttempt = Buffer.alloc(32, 0xea);
		let relabelled = without(rowsOf(s.store), eraKey(s.channelId));
		relabelled = edited(relabelled, attemptKey(era), (r) => ({
			...r,
			parent: {
				...(r.parent as Record<string, unknown>),
				txid: conversionParent,
				outputIndex: 0
			}
		}));
		relabelled = edited(relabelled, partOf(era, 'final'), (p) => ({
			...p,
			transaction: bytes(parentTx.toBuffer()),
			fundingIndex: w.parent.index,
			root: 'e6'.repeat(32)
		}));
		const { store: relabel } = storeOf(relabelled);
		retainSplice(
			relabel,
			'exits/' + s.channelId + '/' + childDigest,
			childAttempt
		);
		retainSplice(
			relabel,
			'splice/' + hex(childAttempt) + '/exits',
			Buffer.from(
				JSON.stringify({
					channelId: s.channelId,
					minimumDepth: x.b.minimumDepth,
					finalDigest: childDigest,
					stateNumber: x.exits.stateNumber,
					priorDigest: SEED_DIGEST,
					parent: x.exits.parent,
					candidate: retained(x.b)
				})
			)
		);
		const rows = rowsOf(relabel);
		expect(
			named(claimEraOf(rows, s.channelId, f.outpoint)),
			'R walks back to the era whose funding is P'
		).to.deep.equal({
			kind: 'conversion',
			attempt: era,
			index: -1,
			funding: P
		});
		// The child's funding transaction with its parent input signed by
		// P's key, as the chain holds it: the splice edge's walk checks it.
		const signed = Transaction.fromBuffer(f.tx.toBuffer());
		const inputs = signed.ins.map(
			(i) => Buffer.from(i.hash).reverse().toString('hex') + ':' + i.index
		);
		const shared = inputs.indexOf(P);
		expect(shared).to.not.equal(-1);
		const own = s.p.s.wallet;
		// The giver's coins are on the giver's chain reader (the taker holds
		// none), and the minted coin's anchor in its proof.
		const giver = s.x.giver.s.wallet;
		const coinTx = async (txid: string): Promise<proof.MsgTx> =>
			txid === display(proof.txid(w.minted.anchorTx))
				? w.minted.anchorTx
				: giver.chain.getTransaction!(txid);
		const prevTx = async (txid: string): Promise<Transaction> =>
			txid === parentTx.getId()
				? parentTx
				: Transaction.fromBuffer(proof.encodeTx(await coinTx(txid)));
		const prevouts = await Promise.all(
			signed.ins.map(
				async (i) =>
					(await prevTx(Buffer.from(i.hash).reverse().toString('hex'))).outs[
						i.index
					]
			)
		);
		signed.setWitness(shared, [
			Buffer.from(
				ecc.signSchnorr(
					signed.hashForWitnessV1(
						shared,
						prevouts.map((o) => o.script),
						prevouts.map((o) => o.value),
						0
					),
					fundingPrivateKey(PARENT, Buffer.alloc(0))
				)
			)
		]);
		const round = s3.rounds[s.me];
		const funding = round.members[0];
		const holder = funding.local,
			keys = holder.keys;
		const commitment = Transaction.fromHex(s3.exact[s.me].local.toHex());
		const evidence = s3.evidence[s.me].local;
		const env = s.x.env;
		await env.wallet.broadcast(proof.decodeTx(commitment.toBuffer()));
		await env.chain.waitForConfirmation(proof.decodeTx(commitment.toBuffer()));
		const confirmed = new Set<string>([commitment.getId(), signed.getId()]);
		const chain = Object.assign(Object.create(own.chain), {
			getTransaction: async (txid: string): Promise<proof.MsgTx> =>
				txid === signed.getId()
					? proof.decodeTx(signed.toBuffer())
					: txid === parentTx.getId()
						? proof.decodeTx(parentTx.toBuffer())
						: coinTx(txid),
			isAnchorUnspent: async (
				out: asset.OutPoint,
				pk: Buffer
			): Promise<boolean> =>
				confirmed.has(Buffer.from(out.hash).reverse().toString('hex')) &&
				out.hash.equals(commitment.getHash()) &&
				pk.equals(commitment.outs[out.index]?.script ?? Buffer.alloc(0)),
			transactionStatus: async (id: Buffer): Promise<'confirmed' | 'absent'> =>
				confirmed.has(Buffer.from(id).reverse().toString('hex'))
					? 'confirmed'
					: 'absent'
		}) as AssetLightningWallet['chain'];
		const service = new DualFundingWallet(
			{ ...own, chain },
			relabel,
			{} as DualFundingPolicy,
			{} as AssetLightningStartOptions
		);
		try {
			const port = native.script as unknown as {
				buildTaprootSecondLevelOutput(
					revocation: Buffer,
					delayed: Buffer,
					delay: number,
					network: undefined,
					format: 'final'
				): { delay: ITaprootLeafSpend };
			};
			const second = port.buildTaprootSecondLevelOutput(
				keys.revocationPubkey,
				keys.localDelayedPubkey,
				holder.toSelfDelay,
				undefined,
				'final'
			);
			const derived = (basepoint: number): Buffer =>
				Buffer.from(
					ecc.privateAdd(
						secret(basepoint),
						encoding.sha256(Buffer.concat([holder.point, pub(basepoint)]))
					)!
				);
			const signer = derived(65 + s.me),
				cosigner = derived(66 - s.me),
				delayedKey = derived(57 + s.me);
			const leafHash = (leaf: ITaprootLeafSpend): Buffer =>
				tapscript.tapLeafHash(leaf.leafVersion, leaf.script);
			const n0 = holder.htlcs.findIndex(
				(h) => h.offeredBy === 'local' && h.allocations.length > 0
			);
			const htlc = holder.htlcs[n0],
				output = holder.htlcOutputs[n0],
				index = output.outputIndex;
			const saved = evidence.htlcs.find(
				(h) => h.offeredBy === htlc.offeredBy && h.id === htlc.id
			)!;
			const leaf = output.tree.timeout;
			const first = bitcoinPayments.p2tr({
				internalPubkey: keys.revocationPubkey.subarray(1),
				scriptTree: [
					[
						{ output: output.tree.success.script },
						{ output: output.tree.timeout.script }
					],
					{ output: saved.output.script }
				],
				redeem: { output: leaf.script, redeemVersion: 0xc0 }
			});
			expect(first.output).to.deep.equal(commitment.outs[index].script);
			const childAnchor = bitcoinPayments.p2tr({
				internalPubkey: keys.revocationPubkey.subarray(1),
				scriptTree: [
					{ output: second.delay.script },
					{ output: saved.secondLevel.script }
				],
				redeem: { output: second.delay.script, redeemVersion: 0xc0 }
			});
			const template = Transaction.fromHex(output.secondLevelTx.toHex());
			template.ins[0].hash = commitment.getHash();
			template.outs[0].script = childAnchor.output!;
			const sighash = template.hashForWitnessV1(
				0,
				[first.output!],
				[commitment.outs[index].value],
				0x83,
				leafHash(leaf)
			);
			template.setWitness(0, [
				...[cosigner, signer].map((key) =>
					Buffer.concat([ecc.signSchnorr(sighash, key), Buffer.of(0x83)])
				),
				leaf.script,
				first.witness!.at(-1)!
			]);
			env.chain.mine(htlc.cltvExpiry);
			const child = template.clone();
			const sponsor = new Transaction();
			sponsor.addInput(Buffer.alloc(32, 36), 0);
			const sponsorCoin = bitcoinPayments.p2wpkh({ pubkey: pub(39) });
			sponsor.addOutput(sponsorCoin.output!, 2000);
			child.addInput(sponsor.getHash(), 0);
			child.addOutput(sponsorCoin.output!, 1500);
			const sponsorHash = child.hashForWitnessV0(
				1,
				bitcoinPayments.p2pkh({ pubkey: pub(39) }).output!,
				2000,
				1
			);
			child.setWitness(1, [
				bitcoinScript.signature.encode(
					Buffer.from(ecc.sign(sponsorHash, secret(39))),
					1
				),
				pub(39)
			]);
			const virtTrees = [
				tapchannel.createScriptTree(keys.revocationPubkey, [
					output.tree.success,
					output.tree.timeout
				]),
				tapchannel.createScriptTree(keys.revocationPubkey, [second.delay])
			].map((tree) => tapchannel.tweakHtlcTree(tree, htlc.id));
			const units = Number(htlc.allocations[0].units);
			const signVirtual: IAssetOpeningHtlcPayout['signVirtual'] = (request) => {
				const next = request.stage === 'second-level';
				const virtual = new Transaction();
				virtual.version = 2;
				virtual.locktime = request.lockTime;
				const sum = Buffer.alloc(8);
				sum.writeBigUInt64BE(BigInt(units));
				virtual.addInput(
					encoding.sha256(Buffer.concat([request.inputRoot, sum])),
					0,
					request.sequence
				);
				virtual.addOutput(
					tapscript.computeTaprootScript(request.outputRoot),
					units
				);
				const source = tapscript.computeTaprootScript(
					virtTrees[Number(next)].taprootKey.subarray(1)
				);
				return Buffer.from(
					ecc.signSchnorr(
						virtual.hashForWitnessV1(
							0,
							[source],
							[units],
							next ? 0 : 0x83,
							leafHash(next ? second.delay : leaf)
						),
						next ? delayedKey : signer
					)
				);
			};
			const [txid, outputIndex] = f.outpoint.split(':');
			const context: IAssetOpeningHtlcPayout = {
				candidate: candidateOf(s, rows),
				walletGeneration: 5,
				// The engine's lineage of an era's claim: the record edge, from
				// the conversion's parent to the era's funding, then the splice
				// edge from it to the child.
				fundingLineage: [
					edge(conversionParent + ':0', P, parentTx.toHex()),
					edge(P, txid + ':' + outputIndex, funding.funding.fundingTxHex)
				],
				virtualPayout: {
					channelId: s.channelId,
					fundingTxid: txid,
					fundingOutputIndex: Number(outputIndex),
					stateNumber: String(round.stateNumber),
					revocationPubkey: keys.revocationPubkey
				},
				commitment,
				holder: 'local',
				commitmentOutputIndex: index,
				parent: commitment,
				outputIndex: index,
				kind: 'htlc_second_level_timeout',
				htlc,
				keys,
				toSelfDelay: holder.toSelfDelay,
				childSignatureIndex: n0,
				peerHtlcSignatures: evidence.htlcSignatures,
				fundingProofs: funding.fundingProofs,
				exitProofs: evidence.proofs,
				secondLevelTemplate: template,
				transaction: child,
				signVirtual,
				signSweep(tx) {
					expect(tx.getId()).to.equal(child.getId());
					return child.ins[0].witness;
				}
			};
			const spend = await service.recoverHtlc(context);
			expect(spend?.toHex(), 'the timeout claim').to.equal(child.toHex());
			// The era's locator names P, which no history of the child's units holds.
			const locator = relabel.transaction((tx) =>
				originalDualRecoveryLocator(tx, s.channelId, f.outpoint)
			)!;
			expect(locator.openingOutpoint).to.equal(P);
		} finally {
			service.close();
		}
	});
});

type Engine = NonNullable<ReturnType<typeof internals>>;
/** The opening's own payout key on `rows` of `channelId`: the plan's, which no conversion era's claim may take. */
const openingPayoutOf = (rows: Rows, channelId: string): unknown => {
	const attempt = hex(unbytes(JSON.parse(rows[POINTER + channelId]) as string));
	return (
		JSON.parse(rows[OPENING + 'local/' + attempt]) as { payout?: unknown }
	).payout;
};
/** An in-era receipt as the engine retains it, canonical as its `canonical` gives it, and its hash (`proofHash`). */
const evidenceOf = (
	engine: Engine,
	channelId: string,
	child: Pick<Child, 'digest' | 'branch'> & { parent: Branch },
	stateNumber: string,
	priorDigest?: string
): { evidence: Record<string, unknown>; hash: string } => {
	const evidence = {
		minimumDepth: CHILD_DEPTH,
		...(stateNumber === '0' ? {} : { priorDigest }),
		channelId,
		finalDigest: child.digest,
		stateNumber,
		parent: engine.children!.validateAssetExitBranch(child.parent),
		candidate: engine.children!.validateAssetExitBranch(child.branch)
	};
	return {
		evidence,
		hash: hex(encoding.sha256(Buffer.from(JSON.stringify(evidence))))
	};
};
/**
 * The engine's `asset-splice` rows of an in-era child (#2151 Step 5c2b1):
 * its receipt, reserved and released, then with `adopted` the engine's own
 * lock rows to its adoption, and with `imported` its import.
 */
const engineChildRows = (
	engine: Engine,
	channelId: string,
	child: Pick<Child, 'digest' | 'branch'> & { parent: Branch },
	stateNumber: string,
	priorDigest: string | undefined,
	o: { adopted?: boolean; imported?: boolean } = {}
): Record<string, unknown>[] => {
	const { evidence, hash } = evidenceOf(
		engine,
		channelId,
		child,
		stateNumber,
		priorDigest
	);
	const phase = { finalDigest: child.digest, stateNumber, evidenceHash: hash };
	const terms = {
		channelId,
		finalDigest: child.digest,
		txid: child.branch.fundingTxid,
		outputIndex: child.branch.outputIndex,
		minimumDepth: CHILD_DEPTH
	};
	return [
		{ kind: 'exit-proofs', evidence },
		{ kind: 'funding-reserved', localInputs: [], ...phase },
		{ kind: 'funding-released', ...phase, wire: '00' },
		...(o.adopted || o.imported
			? [
					{
						kind: 'asset-splice-lock',
						event: { kind: 'local', terms, blockHash: BLOCK.blockHash }
					},
					{ kind: 'asset-splice-lock', event: { kind: 'peer', terms } },
					{
						kind: 'asset-splice-lock',
						event: { kind: 'adopt', terms, blockHash: BLOCK.blockHash }
					}
				]
			: []),
		...(o.imported
			? [
					{
						kind: 'asset-splice-imported',
						finalDigest: child.digest,
						txid: child.branch.fundingTxid,
						blockHash: BLOCK.blockHash
					}
				]
			: [])
	];
};
/** A funding reference's outpoint. */
const referenceAt = (f: {
	fundingTxHex: string;
	fundingOutputIndex: number;
}): string =>
	Transaction.fromHex(f.fundingTxHex).getId() + ':' + f.fundingOutputIndex;

describe("the engine's live funding of an era with a child (#2151 T5b4a, E20, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});

	it("E20: eraLive and the host's era head: no head and no import, both the record funding; the host's head and no import, the engine the record funding and the host the child (era 0's window), a stuck conversion over the record funding failing closed there; both, both the child", function () {
		const engine = internals();
		if (!engine?.children) return this.skip();
		for (const n of [0, 1]) {
			const { device: d, rows, era, child } = stuckAt(built!, n);
			const x = partsOf(rows, era);
			const head = { adopted: child, conversionDigest: x.record.finalDigest };
			const record = {
				type: 'asset',
				funding: x.b.funding,
				stateNumber: x.record.parent.stateNumber
			};
			/** The engine's live funding of era 1 over `scope`, its plain attempts none. */
			const engineLive = (scope: Record<string, unknown>[]): string => {
				const storage = Object.create(
					engine.children!.SqliteStorage.prototype
				) as {
					assetSpliceScope(id: string): unknown[];
					eraLive(
						id: string,
						record: unknown,
						scope: unknown[]
					): { live: { fundingTxHex: string; fundingOutputIndex: number } };
				};
				storage.assetSpliceScope = (id: string): unknown[] => {
					expect(id).to.equal(d.channelId);
					return scope;
				};
				return referenceAt(storage.eraLive(d.channelId, record, []).live);
			};
			const rowsAt = (o: {
				adopted?: boolean;
				imported?: boolean;
			}): Record<string, unknown>[] =>
				engineChildRows(
					engine,
					d.channelId,
					{ digest: child.digest, branch: child.branch, parent: retained(x.b) },
					x.record.parent.stateNumber,
					SEED_DIGEST,
					o
				);
			const hostLive = (at: Rows): Outcome =>
				syncOutcome(() => {
					const e = eras.readAssetEra(rowsFn(at), d.channelId);
					return e?.kind === 'conversion' ? e.liveFunding() : e?.kind;
				});
			// No host head and no import: the record funding at both.
			expect(engineLive(rowsAt({})), d.name).to.equal(x.outpoint);
			expect(
				hostLive(parented(withChildren(rows, [child]), x.outpoint)),
				d.name
			).to.deep.equal({
				value: x.outpoint
			});
			// The host's head, written inside the wallet's confirm, before the
			// engine's import: the engine's live funding is still the record
			// funding while the host's is the child, as era 0's is today. A
			// stuck conversion over the record funding there fails closed.
			expect(engineLive(rowsAt({ adopted: true })), d.name).to.equal(
				x.outpoint
			);
			const window = withChildren(rows, [child], head);
			expect(hostLive(parented(window, child.outpoint)), d.name).to.deep.equal({
				value: child.outpoint
			});
			expect(hostLive(parented(window, x.outpoint)), d.name).to.deep.equal(
				throws(T.unreadable)
			);
			// Both: the child at both.
			expect(engineLive(rowsAt({ imported: true })), d.name).to.equal(
				child.outpoint
			);
			expect(hostLive(parented(window, child.outpoint)), d.name).to.deep.equal({
				value: child.outpoint
			});
		}
	});
});

/** A final taproot channel type, which the engine's plain builder runs. */
const FINAL_TYPE = '0100000000000000000000';
/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
const channelIdOf = (a: Buffer, c: Buffer): string =>
	hex(
		createHash('sha256')
			.update(Buffer.concat(Buffer.compare(a, c) <= 0 ? [a, c] : [c, a]))
			.digest()
	);
/** The channel's terms as the engine keeps them, in UW's basepoints, for basepoint index `me`. */
const sessionTerms = (
	me: number,
	keys: [Buffer, Buffer]
): Record<string, unknown> => ({
	localBasepoints: {
		fundingPubkey: hex(keys[0]),
		...base(me),
		firstPerCommitmentPoint: hex(updatePoint(me, 0))
	},
	remoteBasepoints: {
		fundingPubkey: hex(keys[1]),
		...base(1 - me),
		firstPerCommitmentPoint: hex(updatePoint(1 - me, 0))
	},
	localToSelfDelay: 12,
	remoteToSelfDelay: 12,
	localDustLimitSatoshis: 354,
	remoteDustLimitSatoshis: 354,
	commitmentFeeratePerKw: 253
});
type EngineView = ReturnType<
	NonNullable<Engine['claims']>['matchedAssetPayoutViews']
>[number];
interface Round {
	hostViews(): IAssetConversionHostExitViews;
	evidence: WeakMap<object, unknown>;
}
/**
 * T3b's fake round, as T5b2's E15 runs it: an `Object.create` of the
 * engine's conversion signature round, its field initializers not run, so
 * `evidence` is set by hand, with the fields `hostViews` reads. Its views
 * are the engine's own commitments, so a receipt the host retains over
 * them is one the engine's claim views rebuild.
 */
const fakeRound = (
	engine: Engine,
	w: World,
	f: Finalized,
	s: WorldSide,
	o: {
		opening: Record<string, unknown>;
		session: Record<string, unknown>;
		parentBranch: Record<string, unknown> & {
			funding: unknown;
			localRecovery: { point: string };
			remoteRecovery: { point: string };
		};
	}
): Round => {
	const t = w.terms;
	const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
	const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
	const r = Object.create(
		engine.round!.ConversionSignatureRound.prototype
	) as Round;
	const candidate = Transaction.fromBuffer(f.funding.transaction);
	const fundingIndex = f.description.outputs.findIndex(
		(x) => x.kind === 'funding'
	);
	Object.assign(r, {
		id: s.ctx.channelId,
		evidence: new WeakMap(),
		opening: o.opening,
		session: o.session,
		N: BigInt(s.ctx.parent.stateNumber),
		toAsset: w.toAsset,
		openingRoot: undefined,
		parentBranch: o.parentBranch,
		funding: {
			parent: o.parentBranch.funding,
			candidate: {
				fundingTxHex: candidate.toHex(),
				fundingOutputIndex: fundingIndex,
				localFundingPubkey: hex(w.candidateKeys[mine]),
				remoteFundingPubkey: hex(w.candidateKeys[theirs]),
				localFundingKeyIndex: 9
			}
		},
		candidateTerms: {
			...(o.session.terms as Record<string, unknown>),
			commitmentFeeratePerKw: t.firstCommitment.commitmentFeeratePerKw
		},
		balances: {
			localBalanceMsat: BigInt(t.firstCommitment.balanceMsat[mine]),
			remoteBalanceMsat: BigInt(t.firstCommitment.balanceMsat[theirs])
		},
		points: {
			local: Buffer.from(o.parentBranch.localRecovery.point, 'hex'),
			remote: Buffer.from(o.parentBranch.remoteRecovery.point, 'hex')
		},
		f: {
			isInitiator: s.ctx.isInitiator,
			parent: { channelType: s.ctx.parent.channelType },
			targetType: t.targetType,
			lockDepth: t.lockDepth,
			layout: {
				feeratePerKw: t.fees.feeratePerKw,
				movements: f.description.movements,
				outputs: f.description.outputs
			},
			verified: {
				finalDigest: finalDigestOf(w, f),
				layoutDigest: Buffer.from(f.layoutDigest),
				candidate: { tx: candidate, fundingIndex },
				fundingRoot: f.funding.fundingRoot,
				fundingProofs: f.funding.fundingProofs
			}
		}
	});
	return r;
};
/** Fresh transactions of `x`, as the engine hands each call its own. */
const copyExact = (x: ExactCommitments): ExactCommitments => ({
	parent: {
		local: Transaction.fromBuffer(x.parent.local.toBuffer()),
		remote: Transaction.fromBuffer(x.parent.remote.toBuffer())
	},
	candidate: {
		local: Transaction.fromBuffer(x.candidate.local.toBuffer()),
		remote: Transaction.fromBuffer(x.candidate.remote.toBuffer())
	}
});
/** One side of the engine's world: its device, its rows, its retained receipt, and its engine opening and terms. */
interface EngineSide {
	device: Device;
	rows: Rows;
	receipt: IAssetConversionExitReceipt;
	opening: Record<string, unknown>;
	terms: Record<string, unknown>;
}
/**
 * A conversion to an asset at the parent's state `N` over a plain opening
 * of the engine's form (T3b's E5 world, as T5b2's E15 builds it), each
 * side's exits signed, verified and retained over its fake round's views:
 * the host's own receipts, whose commitments are the engine's.
 */
const engineWorld = async (
	engine: Engine,
	N: string,
	attempt: number
): Promise<EngineSide[]> => {
	const w = await conversionWorld({
		plan: true,
		toAsset: true,
		parentChannelType: FINAL_TYPE,
		parentState: N,
		attempt
	});
	const f = await finalized(w);
	const made = new Map<
		WorldSide,
		{
			v: IAssetConversionHostExitViews;
			opening: Record<string, unknown>;
			terms: Record<string, unknown>;
		}
	>();
	for (const s of [w.initiator, w.acceptor]) {
		const me = s.ctx.isOpener ? 0 : 1;
		const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
		const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
		const keys: [Buffer, Buffer] = [w.parent.keys[mine], w.parent.keys[theirs]];
		const terms = sessionTerms(me, keys);
		const prev = new Transaction();
		prev.version = 2;
		prev.addInput(Buffer.alloc(32, 3), 0);
		prev.addOutput(
			Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]),
			1_010_000
		);
		const funding = new Transaction();
		funding.version = 2;
		funding.addInput(prev.getHash(), 0, 0xfffffffd);
		funding.addOutput(
			scripts().createTaprootFundingScript(keys[0], keys[1], undefined)
				.p2trOutput,
			1_000_000
		);
		const opening = {
			channelId: channelIdOf(
				bp(me).revocationBasepoint,
				bp(1 - me).revocationBasepoint
			),
			channelType: FINAL_TYPE,
			localFundingPubkey: hex(keys[0]),
			remoteFundingPubkey: hex(keys[1]),
			fundingTxHex: funding.toHex(),
			fundingOutputIndex: 0,
			isInitiator: s.ctx.isOpener,
			fundingFeeratePerKw: 253,
			minimumDepth: 3,
			localContributionSats: s.ctx.isOpener ? 1_000_000 : 0,
			remoteContributionSats: s.ctx.isOpener ? 0 : 1_000_000,
			inputs: [
				{ prevTxHex: prev.toHex(), isLocal: s.ctx.isOpener, serialId: '1000' }
			],
			outputSerialIds: ['0']
		};
		const n = BigInt(s.ctx.parent.stateNumber);
		const parentTx = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
		const parentRef = {
			fundingTxHex: parentTx.toHex(),
			fundingOutputIndex: w.parent.index,
			localFundingPubkey: hex(keys[0]),
			remoteFundingPubkey: hex(keys[1]),
			localFundingKeyIndex: 7
		};
		const balances = {
			localBalanceMsat: BigInt(s.terms.facts.balanceMsat[mine]),
			remoteBalanceMsat: BigInt(s.terms.facts.balanceMsat[theirs])
		};
		const point = (holder: Holder): Buffer =>
			updatePoint(holder === 'local' ? me : 1 - me, Number(n));
		const commitment = (holder: Holder): string =>
			engine
				.round!.buildFinalCommitmentView(
					opening,
					terms,
					holder,
					point(holder),
					n,
					balances,
					[],
					parentRef,
					{ channelType: FINAL_TYPE }
				)
				.tx.toHex();
		const recovery = (
			holder: Holder
		): Record<string, unknown> & { point: string } => ({
			point: hex(point(holder)),
			localBalanceMsat: String(balances.localBalanceMsat),
			remoteBalanceMsat: String(balances.remoteBalanceMsat),
			feeratePerKw: w.terms.firstCommitment.commitmentFeeratePerKw,
			htlcs: []
		});
		const r = fakeRound(engine, w, f, s, {
			opening,
			session: { terms },
			parentBranch: {
				type: 'plain',
				channelType: FINAL_TYPE,
				minimumDepth: 3,
				funding: parentRef,
				fundingTxid: parentTx.getId(),
				outputIndex: w.parent.index,
				localCommitment: commitment('local'),
				remoteCommitment: commitment('remote'),
				localRecovery: recovery('local'),
				remoteRecovery: recovery('remote')
			}
		});
		made.set(s, { v: r.hostViews(), opening, terms });
	}
	const shares: [Buffer, Buffer] = [
		await w.initiator.host.signConversionExits(
			ctxOf(w.initiator),
			made.get(w.initiator)!.v
		),
		await w.acceptor.host.signConversionExits(
			ctxOf(w.acceptor),
			made.get(w.acceptor)!.v
		)
	];
	const out: EngineSide[] = [];
	for (const s of [w.initiator, w.acceptor]) {
		const { v, opening, terms } = made.get(s)!;
		const evidence = await s.host.verifyConversionExits(ctxOf(s), v, [
			Buffer.from(shares[0]),
			Buffer.from(shares[1])
		]);
		const exact = exactOf(w, s, f, evidence, v);
		const kept = await s.host.retainConversionExits(
			ctxOf(s),
			v,
			copyExact(exact)
		);
		const id = opening.channelId as string;
		out.push({
			device: {
				name: `the engine world at ${N} ${s === w.giver ? 'giver' : 'taker'}`,
				x: undefined as unknown as Staged,
				p: { s } as unknown as Party,
				channelId: id,
				attempt: hex(w.attempt),
				me: s.ctx.isOpener ? 0 : 1,
				taker: s === w.taker
			},
			rows: transplant(rowsOf(s.store), hex(w.attempt), id),
			receipt: { ...kept, channelId: id },
			opening,
			terms
		});
	}
	return out;
};
/**
 * The payout context the engine's claim of a matched view hands the host
 * (AOC:296-331): the view's funding, state and revocation key as its
 * scope, its lineage, the channel's opening candidate, and its splice or
 * update, with `penalty` the peer's revoked `to_local`.
 */
const engineClaim = (
	m: EngineView,
	parent: Transaction,
	opening: Record<string, unknown>,
	channelId: string,
	penalty: boolean
): IAssetOpeningPayout => {
	const local = m.holder === 'local' || penalty;
	const outputIndex = local
		? m.view.outputMap.toLocal!
		: m.view.outputMap.toRemote!;
	return {
		walletGeneration: 5,
		fundingLineage: (m.lineage ?? []).map((e) => ({
			...e
		})) as unknown as WalletFundingHop[],
		virtualPayout: {
			channelId,
			fundingTxid: hex(Buffer.from(parent.ins[0].hash).reverse()),
			fundingOutputIndex: parent.ins[0].index,
			stateNumber: String(m.state),
			revocationPubkey: Buffer.from(m.view.keys.revocationPubkey)
		},
		...(penalty && { revocation: { signVirtual: () => Buffer.alloc(64) } }),
		candidate: {
			channelId: opening.channelId as string,
			fundingTxHex: opening.fundingTxHex as string,
			fundingOutputIndex: opening.fundingOutputIndex as number,
			isInitiator: opening.isInitiator as boolean,
			minimumDepth: opening.minimumDepth as number,
			inputs: copyJson(opening.inputs as IOpeningCandidate['inputs'])
		},
		holder: m.holder,
		parent: Transaction.fromBuffer(parent.toBuffer()),
		outputIndex,
		delay: penalty ? 0 : local ? m.view.toSelfDelay : 1,
		feeRate: 1,
		fundingProofs: Buffer.from(m.fundingProofs, 'hex'),
		exitProofs: Buffer.from(m.exitProofs, 'hex'),
		...(m.splice && {
			splice: {
				...(m.splice as unknown as NonNullable<IAssetOpeningPayout['splice']>)
			}
		}),
		...(m.update && {
			update: {
				...(m.update as unknown as NonNullable<IAssetOpeningPayout['update']>)
			}
		}),
		signSweep: (): Buffer[] => [Buffer.alloc(64)]
	};
};
/** A stored leaf as the engine's recovery view decodes it. */
const leafOf = (
	l: { script: string; leafVersion?: number } | null | undefined
): { script: Buffer; leafVersion?: number } | undefined =>
	l
		? { script: Buffer.from(l.script, 'hex'), leafVersion: l.leafVersion }
		: undefined;
/**
 * `side`'s in-era child of its era at `height`: a constructed child's
 * funding spending the era's record funding into the same funding script,
 * and both holders' commitments built by the engine's own asset splice
 * builder over it, as its recovery view rebuilds them, the local one signed
 * by the candidate's funding keys and root.
 */
const engineChildBranch = (
	engine: Engine,
	side: EngineSide,
	child: Child,
	height: bigint
): Branch => {
	const b0 = side.receipt.candidate as IAssetExitBranch;
	const me = side.device.me;
	const funding = {
		...b0.funding,
		fundingTxHex: child.tx.toHex(),
		fundingOutputIndex: 0
	};
	const at = (
		holder: Holder,
		h: typeof b0.localRecovery
	): typeof b0.localRecovery => ({
		...h,
		point: hex(updatePoint(holder === 'local' ? me : 1 - me, Number(height)))
	});
	const recoveries = {
		local: at('local', b0.localRecovery),
		remote: at('remote', b0.remoteRecovery)
	};
	const commitment = (holder: Holder): string => {
		const h = recoveries[holder];
		const tx = Transaction.fromHex(
			engine
				.children!.buildAssetSpliceCommitment(
					side.opening,
					{ ...side.terms, commitmentFeeratePerKw: b0.feeratePerKw },
					holder,
					Buffer.from(h.point, 'hex'),
					height,
					{
						localBalanceMsat: BigInt(h.localBalanceMsat),
						remoteBalanceMsat: BigInt(h.remoteBalanceMsat)
					},
					[],
					funding,
					Buffer.alloc(0),
					{
						fundingRoot: Buffer.from(b0.fundingRoot, 'hex'),
						toLocal: leafOf(h.toLocal),
						toRemote: leafOf(h.toRemote),
						htlcs: []
					},
					{ channelType: engine.claims!.assetSpliceRecoveryType }
				)
				.tx.toHex()
		);
		if (holder === 'local') {
			const coin = child.tx.outs[0];
			tx.setWitness(0, [
				Buffer.from(
					ecc.signSchnorr(
						tx.hashForWitnessV1(0, [coin.script], [coin.value], 0),
						fundingPrivateKey(CANDIDATE, Buffer.from(b0.fundingRoot, 'hex'))
					)
				)
			]);
		}
		return tx.toHex();
	};
	return {
		minimumDepth: CHILD_DEPTH,
		funding,
		localRecovery: recoveries.local,
		remoteRecovery: recoveries.remote,
		fundingTxid: child.tx.getId(),
		outputIndex: 0,
		fundingRoot: b0.fundingRoot,
		fundingProofs: b0.fundingProofs,
		localCommitment: commitment('local'),
		localProofs: b0.localProofs,
		remoteCommitment: commitment('remote'),
		remoteProofs: b0.remoteProofs
	};
};

describe("the engine's claim views of an in-era child (#2151 T5b4a, E19, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});

	it("E19: matchedAssetPayoutViews over a stub storage with the child's receipt, reservation and release gives (iii) at a seed of 0 and of 4, and (ii) on the child after a round; the host's recoverOutput answers each with the conversion era's owner, before and after the child's adoption, and refuses another era's, on asset, plain, asset era 0's too; recoverHtlc on the child takes the era's locator", async function () {
		const engine = internals();
		if (
			!engine?.round ||
			!engine.claims ||
			!engine.cancel ||
			!engine.children ||
			!revocable()
		)
			return this.skip();
		let views = 0;
		for (const [N, byte] of [
			['0', 0xe3],
			['4', 0xe4]
		] as const) {
			const engineSides = await engineWorld(engine, N, byte);
			for (const side of engineSides) {
				const { device: d, receipt, opening, terms } = side;
				const b0 = receipt.candidate as IAssetExitBranch;
				const { type: _type, feeratePerKw: _feerate, ...member } = b0;
				const seedDigest = 'ad'.repeat(32);
				const prior = N === '0' ? undefined : seedDigest;
				const x = partsOf(side.rows, d.attempt);
				// The engine's builder holds the funding to the balances, so the
				// child keeps its parent's value.
				const shell = childOf(
					d.channelId,
					{
						tag: 0x91,
						value: Transaction.fromHex(b0.funding.fundingTxHex).outs[
							b0.outputIndex
						].value,
						parent: retained(b0),
						role: d.me === 0 ? 'initiator' : 'acceptor',
						...(prior && { prior }),
						units: {
							assetId: x.assetId,
							initiator: String(x.units.mine),
							acceptor: String(x.units.theirs)
						}
					},
					N
				);
				const branch = engineChildBranch(engine, side, shell, BigInt(N));
				const child: Child = {
					...shell,
					branch,
					receipt: {
						...shell.receipt,
						candidate: branch
					} as WalletSpliceExitReceipt
				};
				// The round at N + 1 over the child, its member at that height.
				const next = BigInt(N) + 1n;
				const roundDigest = hex(sha('E19 round ' + N));
				const above = engineChildBranch(engine, side, shell, next);
				const record = {
					type: 'asset',
					channelType: engine.claims.assetSpliceRecoveryType,
					stateNumber: N,
					funding: b0.funding,
					parent: {
						txid: receipt.parent.fundingTxid,
						outputIndex: receipt.parent.outputIndex
					},
					seed: {
						digest: seedDigest,
						feerate: b0.feeratePerKw,
						nextLocalId: '0',
						nextPeerId: '0',
						members: [member]
					}
				};
				const era = engineChildRows(
					engine,
					d.channelId,
					{ digest: child.digest, branch, parent: retained(b0) },
					N,
					prior
				);
				const roundRows = [
					{
						kind: 'asset-update-stage',
						id: d.channelId,
						height: String(next),
						digest: roundDigest,
						stage: 'local-commits',
						bytes: '00'
					},
					{
						kind: 'asset-update-secured',
						id: d.channelId,
						height: String(next),
						digest: roundDigest,
						feerate: b0.feeratePerKw,
						nextLocalId: '0',
						nextPeerId: '0',
						htlcs: [],
						members: [above],
						peerCommitments: [above.remoteCommitment],
						localCommitments: [above.localCommitment]
					}
				];
				const storage = {
					canRecoverAssetSplice: true,
					loadFinalOpening: (): unknown => opening,
					loadFinalOpeningSession: (): unknown => ({ terms }),
					loadFinalChannelTypeRecords: (): unknown[] => [record],
					loadAssetOpeningEvidence: (): undefined => undefined,
					readAssetSpliceJournal: (): unknown => ({
						records: [...era, ...roundRows]
					}),
					loadAssetEraRows: (_id: string, root: unknown): unknown[] => {
						expect(root, 'the record funding is the era root').to.deep.equal(
							b0.funding
						);
						return era.slice(0, 2);
					}
				};
				engine.cancel.registerFinalBranchReaders(storage, {
					finalConversion: (): undefined => undefined,
					finalEraRecords: (): unknown[] => [record],
					candidateOwnRevoked: (): boolean => false,
					finalOwnCommitmentRevoked: (): boolean => false,
					loadFinalPeerSecret: (): { secret?: Buffer } => ({})
				});
				// The same stub once the engine has imported the child (R2): its own
				// lock rows to the adoption, then `asset-splice-imported`.
				const importedRows = engineChildRows(
					engine,
					d.channelId,
					{ digest: child.digest, branch, parent: retained(b0) },
					N,
					prior,
					{ imported: true }
				);
				const imported = {
					...storage,
					readAssetSpliceJournal: (): unknown => ({
						records: [...importedRows, ...roundRows]
					}),
					loadAssetEraRows: (_id: string, root: unknown): unknown[] => {
						expect(root, 'the record funding is the era root').to.deep.equal(
							b0.funding
						);
						return importedRows;
					}
				};
				engine.cancel.registerFinalBranchReaders(imported, {
					finalConversion: (): undefined => undefined,
					finalEraRecords: (): unknown[] => [record],
					candidateOwnRevoked: (): boolean => false,
					finalOwnCommitmentRevoked: (): boolean => false,
					loadFinalPeerSecret: (): { secret?: Buffer } => ({})
				});
				// The host's rows: the era, the child's, and the round's receipt.
				const pending = withChildren(side.rows, [child]);
				const adopted = withChildren(side.rows, [child], {
					adopted: child,
					conversionDigest: x.record.finalDigest
				});
				const withRound = (rows: Rows): Rows => {
					const { store } = storeOf(rows);
					retainSplice(
						store,
						`update/${d.channelId}/${next}/${roundDigest}/retained`,
						pack({
							channelId: d.channelId,
							digest: roundDigest,
							stateNumber: String(next),
							members: [
								{
									outpoint: child.outpoint,
									funding: above.funding,
									minimumDepth: CHILD_DEPTH,
									fundingRoot: above.fundingRoot,
									fundingProofs: bytes(unhex(above.fundingProofs)),
									localCommitment: above.localCommitment,
									remoteCommitment: above.remoteCommitment,
									localProofs: above.localProofs,
									remoteProofs: above.remoteProofs,
									ledger: {
										balances: [],
										htlcs: [],
										next: { local: '0', peer: '0' }
									}
								}
							]
						})
					);
					return rowsOf(store);
				};
				const lineage = [
					{
						parentTxid: receipt.parent.fundingTxid,
						parentOutputIndex: receipt.parent.outputIndex,
						fundingTxid: b0.fundingTxid,
						fundingOutputIndex: b0.outputIndex,
						fundingTxHex: b0.funding.fundingTxHex
					},
					{
						parentTxid: b0.fundingTxid,
						parentOutputIndex: b0.outputIndex,
						fundingTxid: child.branch.fundingTxid,
						fundingOutputIndex: 0,
						fundingTxHex: child.tx.toHex()
					}
				];
				const branchOf = {
					type: 'asset',
					txid: child.branch.fundingTxid,
					outputIndex: 0,
					era: 1
				};
				for (const holder of ['local', 'remote'] as const) {
					for (const [shape, b] of [
						['(iii)', branch],
						['(ii) after a round', above]
					] as const) {
						const parent = Transaction.fromHex(
							holder === 'local' ? b.localCommitment : b.remoteCommitment
						);
						const matched = engine.claims.matchedAssetPayoutViews(
							storage,
							d.channelId,
							parent,
							branchOf
						);
						const name = `${d.name} ${holder} ${shape}`;
						expect(matched, name).to.have.length(1);
						// After the engine's import the view names the same claim: the
						// host's adopted rows below answer the child after its import.
						const fields = (v: EngineView): unknown => ({
							holder: v.holder,
							state: v.state,
							splice: v.splice,
							update: v.update,
							lineage: v.lineage,
							exitProofs: v.exitProofs,
							fundingProofs: v.fundingProofs
						});
						expect(
							engine.claims
								.matchedAssetPayoutViews(
									imported,
									d.channelId,
									parent,
									branchOf
								)
								.map(fields),
							name + ' after the import'
						).to.deep.equal(matched.map(fields));
						const m = matched[0];
						expect(m.holder, name).to.equal(holder);
						expect(m.lineage, name).to.deep.equal(lineage);
						if (shape === '(iii)')
							expect(m.splice, name).to.deep.equal({
								finalDigest: child.digest,
								stateNumber: N,
								generation: 'candidate',
								fundingTxid: child.branch.fundingTxid,
								fundingOutputIndex: 0
							});
						else
							expect(m.update, name).to.deep.equal({
								roundDigest,
								stateNumber: String(next),
								fundingTxid: child.branch.fundingTxid,
								fundingOutputIndex: 0
							});
						if (!d.taker && holder === 'local') continue;
						const ctx = engineClaim(
							m,
							parent,
							opening,
							d.channelId,
							!d.taker && holder === 'remote'
						);
						for (const [state, rows] of [
							['pending', withRound(pending)],
							['adopted', withRound(adopted)]
						] as const) {
							expect(
								await claimed(seated(d, rows), ctx),
								name + ' ' + state
							).to.deep.equal({
								owner: conversionOwner(rows, d.attempt),
								funding: childFunding(child, d.attempt)
							});
							views++;
						}
						// Another era's: the conversion's own digest, or one of no
						// receipt, on the child's funding.
						if (shape === '(iii)')
							for (const digest of [receipt.finalDigest, 'ef'.repeat(32)])
								expect(
									await claimed(seated(d, withRound(pending)), {
										...ctx,
										splice: { ...ctx.splice!, finalDigest: digest }
									}),
									name
								).to.deep.equal(throws(T.splice));
						// On asset, plain, asset: the engine world's era as era 2 of
						// the opened channel (T5b1's stand-in), the child on it, and the
						// same view claimed under the opened channel's own candidate.
						// The era's owner answers, and era 0's splice digest refuses.
						if (shape !== '(iii)') continue;
						const n = built!.b1.devices.findIndex((o) => o.me === d.me);
						const o = built!.b1.devices[n];
						const onApa: Child = {
							...child,
							channelId: o.channelId,
							receipt: { ...child.receipt, channelId: o.channelId }
						};
						const apaRows = withChildren(
							{
								...built!.b1.confirmed[n],
								...built!.spliced[n],
								...transplant(side.rows, d.attempt, o.channelId)
							},
							[onApa]
						);
						const apaSeat = seated({ ...d, channelId: o.channelId }, apaRows);
						const apaCtx = {
							...ctx,
							candidate: candidateOf({ ...d, channelId: o.channelId }, apaRows),
							virtualPayout: { ...ctx.virtualPayout!, channelId: o.channelId }
						};
						const handed = await claimed(apaSeat, apaCtx);
						expect(handed, name + ' asset, plain, asset').to.deep.equal({
							owner: conversionOwner(apaRows, d.attempt),
							funding: childFunding(child, d.attempt)
						});
						expect(
							(handed as Handed & { owner: { payout: unknown } }).owner.payout,
							name
						).to.not.deep.equal(openingPayoutOf(apaRows, o.channelId));
						expect(
							await claimed(apaSeat, {
								...apaCtx,
								splice: {
									...apaCtx.splice!,
									finalDigest: eraZeroSplice(built!.spliced[n], o.channelId)
										.digest
								}
							}),
							name + ' asset, plain, asset'
						).to.deep.equal(throws(T.splice));
						views++;
					}
					// recoverHtlc on the child: the era's locator.
					const s = seated(d, pending);
					expect(
						await htlcHanded(s, {
							walletGeneration: 5,
							candidate: engineClaim(
								engine.claims.matchedAssetPayoutViews(
									storage,
									d.channelId,
									Transaction.fromHex(branch.localCommitment),
									branchOf
								)[0],
								Transaction.fromHex(branch.localCommitment),
								opening,
								d.channelId,
								false
							).candidate,
							virtualPayout: {
								channelId: d.channelId,
								fundingTxid: child.branch.fundingTxid,
								fundingOutputIndex: 0,
								stateNumber: N,
								revocationPubkey: pub(53)
							},
							holder: 'local',
							kind: 'htlc_timeout'
						} as IAssetOpeningHtlcPayout),
						d.name
					).to.deep.equal({
						owner: conversionLocator(pending, d.channelId, d.attempt),
						conversion: true
					});
				}
			}
		}
		// Per seed: the taker's two holders and the giver's penalty, each on
		// (iii) pending, adopted and on asset, plain, asset, and on (ii)
		// pending and adopted.
		expect(views).to.equal(2 * 3 * (3 + 2));
	});
});
