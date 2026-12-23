import { expect } from 'chai';
import * as native from 'beignet/lightning';
import fs from 'fs';
import path from 'path';
import { Transaction } from 'bitcoinjs-lib';
import { asset, lightning, proof, rfq, tapgarden, type TapError } from 'ts-tap';
import {
	createAssetLightningHost,
	lightningStore,
	NOMINAL_ASSET_RATE
} from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import type {
	AssetEra,
	ConversionEraFunding
} from '../src/lightning-asset-era';
import { assetLightningBackup } from '../src/lightning-backup';
import type { ExitEvidencePart } from '../src/lightning-conversion-exits';
import { loadConversionParent } from '../src/lightning-conversion-plan';
import {
	conversionStatus,
	type ConversionStartContext
} from '../src/lightning-conversion-start';
import {
	conversionLedgerAt,
	unitsWorthMsat
} from '../src/lightning-conversion-terms';
import type {
	ConversionLocalPlan,
	ConversionProposal
} from '../src/lightning-conversion-propose';
import { originalDualRecoveryLocator } from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { readConversionEra } from '../src/lightning-dual-conversion-store';
import {
	DualFundingWallet,
	type FinalOpeningFunding
} from '../src/lightning-dual-funding';
import {
	bytes,
	hex,
	pack,
	unbytes,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import {
	verifyWalletSpliceFunding,
	type WalletSpliceLock,
	type WalletSpliceObservation
} from '../src/lightning-dual-splice-adoption';
import { loadOpeningSpliceParent } from '../src/lightning-dual-splice-parent';
import {
	checkCurrent,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import { retainSplice } from '../src/lightning-dual-splice-store';
import { updateFunding } from '../src/lightning-dual-update-state';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import type {
	IAssetConversionRevert,
	IAssetConversionTerms,
	IAssetConversionTermsContext,
	IAssetOpeningPayout,
	IAuxiliaryIncomingHtlc
} from '../src/lightning-engine';
import {
	primaryNodePrice,
	userNodePrice,
	type AssetPayments,
	type PaymentProfileInfo
} from '../src/lightning-payments';
import {
	profileDecimalDisplay,
	readProfileChannel
} from '../src/lightning-profile-view';
import type { AssetLightningStartOptions } from '../src/lightning-service';
import {
	CHANNEL,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	GIVER,
	NOMINAL,
	TAKER,
	TAKER_HEX,
	termsContext
} from './lightning-conversion-fixture';
import {
	confirm,
	retract,
	staged,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import { ownedRowsOf } from './lightning-conversion-owned-row';
import { conversionWorld } from './lightning-conversion-world';
import { openingFixture } from './lightning-dual-splice-fixture';
import { internals } from './lightning-engine-internals';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeProfileChannel,
	FUNDED,
	FUNDED_ASSET,
	innards,
	KEY,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';
import {
	agreedDigest,
	profileInfo,
	profileStore
} from './lightning-profile-fixture';

/*
 * The conversion era in the reader (#2151 T5b1, contract v1.2 section 7).
 * `readAssetEra` reads a channel's `era/` head first, over T4a2's chain
 * staging with real confirms writing the heads and T4b2's revert marking a
 * stuck one: the resolution and every member of each era (ER1), the
 * profile view and its listing over the current era (ER2), every other
 * site failing closed through one gate, the payments treating a converted
 * or held view as unreadable, and the conversion's ledger and the claims
 * on the opening (ER3), the scans, types and reads (ER4), and the hook
 * unchanged (ET). Four role combinations: world 1, where the taker opened
 * the channel, and world 2, where the giver did, each side of each.
 *
 * A channel opened plain is the world's channel CHANNEL, with no opening;
 * a channel opened with an asset is SF's opened channel, whose rows each
 * to-bitcoin world's devices hold.
 */

const NS = 'dual-conversion/v1/';
const POINTER = 'dual-opening/v1/channel/';
const eraKey = (channelId: string): string => NS + 'era/' + channelId;
const attemptKey = (attempt: string): string => NS + 'attempt/' + attempt;
const partOf = (attempt: string, part: string): string =>
	attemptKey(attempt) + '/' + part;
const UNREADABLE = 'Unreadable asset conversion era';
const HELD = 'Funding reorganization is awaiting reconciliation';
const NO_OPENING =
	'Splice requires an admitted generation 4 or 5 opening on this device';
const NO_ADMISSION = 'Missing original generation four wallet admission';
const NO_EVIDENCE = 'Missing admitted opening evidence';
/** A splice context below a converted era's seed (#2151 T5b4b). */
const STATE = 'Splice parent differs from the current original device state';
/** A splice observation whose digest names no retained receipt (#2151 T5b4b). */
const NO_RECEIPT = 'No retained splice commitments';
const NO_UPDATE = 'Missing original opening';
/** A round's member check (US:252-266), over a converted channel's era since #2151 T5b3. */
const MEMBER = 'Update funding differs from the approved wallet generation';
const NO_DEVICE = 'Missing original update payout device';
const PROFILE_UNREADABLE =
	'ERR_BEIGNET_LN_PAYMENT the asset ledger of this channel cannot be read, so nothing is sent or taken over it';
const NO_CHANNEL =
	'ERR_BEIGNET_LN_UNKNOWN_CHANNEL no open asset channel with this peer can carry that much of the asset';
/** A group a test gives the giver's proposal: the fixture's minted coin has none. */
const GROUP_HEX = '02' + 'c7'.repeat(32);

/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;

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

/** A store's rows under the namespaces an era reads, by key. */
type Rows = Record<string, string>;
const rowsOf = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(
			['dual-opening/', 'dual-conversion/', 'dual-splice/'].flatMap((at) =>
				tx.keys(at).map((key): [string, string] => [key, tx.get(key)!])
			)
		)
	);
/** `rows` with `key`'s JSON as `change` gives it. */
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
const rowsFn =
	(rows: Rows): eras.EraRows =>
	(key: string): string | undefined =>
		rows[key];

/** A store over a fake backend holding `rows`, which records every key read and, since #2151 T5b3, every key listing. */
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

/** Every member of an era read once, beside its fields. */
const members = (era: AssetEra | undefined): unknown =>
	era && {
		kind: era.kind,
		index: era.index,
		channelId: era.channelId,
		attempt: era.attempt,
		seed: era.seed,
		hold: era.hold,
		local: era.local(),
		participants: era.participants(),
		funding: era.funding(),
		exits: era.exits(),
		issuanceFiles: era.issuanceFiles()
	};

/** The conversion parts of `attempt` in `rows`, decoded here as their writers wrote them. */
interface Parts {
	record: {
		channelId: string;
		peer: string;
		isInitiator: boolean;
		isOpener: boolean;
		direction: string;
		parent: { txid: string; outputIndex: number; stateNumber: string };
		role: 'giver' | 'taker';
	};
	plan: ConversionLocalPlan;
	/** Initiator first, as the part keeps them. */
	pair: ConversionProposal[];
	terms: IAssetConversionTerms;
	final: { transaction: string; fundingIndex: number; root: string };
	evidence: ExitEvidencePart['evidence'];
	outpoint: string;
	value: bigint;
	giver: ConversionProposal;
}
const partsOf = (rows: Rows, attempt: string): Parts => {
	const final = JSON.parse(rows[partOf(attempt, 'final')]) as Parts['final'];
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	const pair = unpack<string[]>(unbytes(rows[partOf(attempt, 'paired')])).map(
		(p) => unpack<ConversionProposal>(unbytes(p))
	);
	return {
		record: JSON.parse(rows[attemptKey(attempt)]) as Parts['record'],
		plan: unpack<ConversionLocalPlan>(unbytes(rows[partOf(attempt, 'local')])),
		pair,
		terms: JSON.parse(rows[partOf(attempt, 'terms')]) as IAssetConversionTerms,
		final,
		evidence: unpack<ExitEvidencePart>(
			unbytes(rows[partOf(attempt, 'exit-evidence')])
		).evidence,
		outpoint: tx.getId() + ':' + final.fundingIndex,
		value: BigInt(tx.outs[final.fundingIndex].value),
		giver: pair.find((p) => p.role === 'giver')!
	};
};
/** `rows` with the giver's proposal in `paired` naming `group`, as one over grouped records does. */
const grouped = (rows: Rows, attempt: string, group = GROUP_HEX): Rows => {
	const pair = partsOf(rows, attempt).pair.map((p) =>
		p.role === 'giver' ? { ...p, group } : p
	);
	return {
		...rows,
		[partOf(attempt, 'paired')]: bytes(pack(pair.map((p) => bytes(pack(p)))))
	};
};

/**
 * What each member of `attempt`'s conversion era on `channelId` must read,
 * from its parts. The opener's proposal is the side's own when its record
 * says it opened, else its peer's, and the side's own sits at its splice
 * index: a derivation from the roles, which ER1 also pins by each world's
 * own facts.
 */
const expectedEra = (
	rows: Rows,
	attempt: string,
	channelId: string,
	index: number,
	hold?: 'reconciling' | 'stuck'
): unknown => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	const opener = x.record.isOpener ? x.pair[own] : x.pair[1 - own];
	const acceptor = x.record.isOpener ? x.pair[1 - own] : x.pair[own];
	const side = (
		p: ConversionProposal,
		role: 'opener' | 'acceptor'
	): unknown => ({
		jointKey: p.jointKey,
		payoutKey: p.payoutKey,
		assets: x.terms.firstCommitment.units!.map((u) => ({
			id: u.assetId,
			units: u[role]
		})),
		...(x.giver.group !== undefined && { group: x.giver.group })
	});
	return {
		kind: 'conversion',
		index,
		channelId,
		attempt,
		seed: { stateNumber: BigInt(x.record.parent.stateNumber) },
		hold,
		local: {
			owner: x.record.isOpener ? 'initiator' : 'acceptor',
			walletGeneration: 5,
			peer: x.record.peer,
			channelId: x.record.channelId,
			joint: x.plan.joint,
			payout: x.plan.payout
		},
		participants: [side(opener, 'opener'), side(acceptor, 'acceptor')],
		funding: {
			outpoint: x.outpoint,
			eraRoot: x.final.root,
			stripped: x.final.transaction,
			valueSats: x.value
		},
		exits: {
			local: x.evidence.candidate!.local,
			remote: x.evidence.candidate!.remote
		},
		issuanceFiles: x.giver.inputs.flatMap((input) =>
			input.assets.map((a) => a.history)
		)
	};
};

/** The decimal display its giver's files reveal for `assetId`, as the view reads it. */
const decimalsOf = (
	rows: Rows,
	attempt: string,
	assetId: Buffer
): number | undefined => {
	for (const input of partsOf(rows, attempt).giver.inputs)
		for (const a of input.assets) {
			const first = proof.fileProofAt(proof.decodeFile(unbytes(a.history)), 0);
			if (first.metaReveal && asset.assetId(first.asset).equals(assetId))
				return tapgarden.seedlingDecDisplay(first.metaReveal);
		}
	return undefined;
};

/**
 * The view a conversion era's device reads at the era's seed, from its
 * parts: one funding, the era's, at its seed's units, this side's first;
 * the giver's group; this side's opener role; `converted`, with `held`
 * when `held`; and the era's funding output value as `rootSatoshis`.
 */
const seedView = (
	rows: Rows,
	attempt: string,
	channelId: string,
	held = false
): { view: unknown; rootSatoshis: bigint } => {
	const x = partsOf(rows, attempt);
	const units = x.terms.firstCommitment.units!;
	const mine = x.record.isOpener ? 'opener' : 'acceptor';
	const theirs = x.record.isOpener ? 'acceptor' : 'opener';
	const ids = units.map((u) => u.assetId).sort();
	const of = (id: string): (typeof units)[number] =>
		units.find((u) => u.assetId === id)!;
	return {
		rootSatoshis: x.value,
		view: {
			channelId: Buffer.from(channelId, 'hex'),
			initiator: x.record.isOpener,
			fundings: [
				{
					outpoint: x.outpoint,
					balances: ids.map((id) => ({
						assetId: Buffer.from(id, 'hex'),
						local: BigInt(of(id)[mine]),
						peer: BigInt(of(id)[theirs])
					})),
					htlcs: [],
					next: { local: 0n, peer: 0n }
				}
			],
			issuances: ids.map((id) => Buffer.from(id, 'hex')),
			...(x.giver.group !== undefined && {
				groupKey: Buffer.from(x.giver.group, 'hex')
			}),
			free: ids.map((id) => ({
				assetId: Buffer.from(id, 'hex'),
				units: BigInt(of(id)[mine])
			})),
			peer: ids.map((id) => ({
				assetId: Buffer.from(id, 'hex'),
				units: BigInt(of(id)[theirs])
			})),
			converted: true,
			...(held && { held: true })
		}
	};
};
const readOf = (
	rows: Rows,
	channelId: string
): { view: unknown; rootSatoshis?: bigint } | undefined =>
	readProfileChannel(storeOf(rows).store, Buffer.from(channelId, 'hex'), []);

/** One device of a staged world. */
interface Device {
	name: string;
	x: Staged;
	p: Party;
	channelId: string;
	attempt: string;
	/** This side opened the channel. */
	opener: boolean;
	/** This side is the quote's taker, who starts the conversion. */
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
		opener: p.s.ctx.isOpener,
		taker: p === x.taker
	}));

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
 * record names `channelId`. A conversion staged on one channel stands in
 * for an earlier era of another, whose staging cannot convert twice.
 */
const transplant = (from: Rows, attempt: string, channelId: string): Rows => {
	const at = attemptKey(attempt);
	const out: Rows = {};
	for (const [key, value] of Object.entries(from))
		if (key === at || key.startsWith(at + '/')) out[key] = value;
	return edited(out, at, (r) => ({ ...r, channelId }));
};

/** Everything the cases read, staged once. Each list is by device: the giver's, then the taker's. */
interface Built {
	/** World 1, to an asset over a plain parent, the taker the opener, no giver change: after confirm, retract, and a stuck revert. */
	w1: {
		devices: Device[];
		confirmed: Rows[];
		reconciling: Rows[];
		stuck: Rows[];
	};
	/** World 2, the taker the acceptor, with a giver change: after confirm. */
	w2: { devices: Device[]; confirmed: Rows[] };
	/** To bitcoin over the opened channel's asset opening, the taker the opener: after confirm and a stuck revert. */
	b1: { devices: Device[]; confirmed: Rows[]; stuck: Rows[] };
	/**
	 * To bitcoin over the opened channel again, its head written by a
	 * second confirm over world 1's era planted as head 1, then stuck: the
	 * head names that era as `previous`, as only a conversion of a
	 * converted channel's would, which the start guards refuse. `parented`
	 * has the stuck record's parent naming that era's funding, as the
	 * engine's record of such a conversion would (record k+1's parent is
	 * era k's live funding): T4a2's to-bitcoin staging spends the opening.
	 */
	b2: { devices: Device[]; stuck: Rows[]; parented: Rows[] };
	/** The splice rows of an era 0 splice of the opened channel adopted at state 0, by the same devices' roles. */
	spliced: Rows[];
}
let built: Built | undefined;
const build = async (): Promise<Built> => {
	const w1 = await staged({
		toAsset: true,
		change: false,
		takerRole: 'opener',
		attempt: 0x91
	});
	const w2 = await staged({
		toAsset: true,
		change: true,
		takerRole: 'acceptor',
		attempt: 0x92
	});
	const b1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0x93
	});
	const b2 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0x94
	});
	const snap = (x: Staged): Rows[] => sides(x).map((p) => rowsOf(p.s.store));
	for (const x of [w1, w2, b1]) for (const p of sides(x)) await confirm(x, p);
	const w1Confirmed = snap(w1);
	const w2Confirmed = snap(w2);
	const b1Confirmed = snap(b1);
	// World 1's era as b2's head 1, at each side of the same roles; then
	// b2's own confirm, driven below the start guards, writes head 2.
	for (const [n, p] of sides(b2).entries())
		p.s.store.transaction((tx) => {
			const rows = {
				...transplant(w1Confirmed[n], hex(w1.w.attempt), p.s.ctx.channelId),
				[eraKey(p.s.ctx.channelId)]: w1Confirmed[n][eraKey(CHANNEL)]
			};
			for (const [key, value] of Object.entries(rows)) tx.put(key, value);
		});
	for (const p of sides(b2)) await confirm(b2, p);
	for (const p of sides(b2))
		expect(
			JSON.parse(rowsOf(p.s.store)[eraKey(p.s.ctx.channelId)])
		).to.deep.include({
			index: 2,
			type: 'plain',
			previous: { index: 1, attempt: hex(w1.w.attempt), finalDigest: w1.digest }
		});
	for (const p of sides(w1)) await retract(w1, p);
	const w1Reconciling = snap(w1);
	for (const x of [w1, b1, b2]) for (const p of sides(x)) await stuck(x, p);
	const b2Stuck = snap(b2);
	const spliced = await conversionWorld({
		plan: true,
		toAsset: false,
		spliced: true,
		attempt: 0x95
	});
	return {
		w1: {
			devices: devicesOf('world 1', w1),
			confirmed: w1Confirmed,
			reconciling: w1Reconciling,
			stuck: snap(w1)
		},
		w2: { devices: devicesOf('world 2', w2), confirmed: w2Confirmed },
		b1: {
			devices: devicesOf('to bitcoin', b1),
			confirmed: b1Confirmed,
			stuck: snap(b1)
		},
		b2: {
			devices: devicesOf('to bitcoin again', b2),
			stuck: b2Stuck,
			parented: b2Stuck.map((rows) =>
				edited(rows, attemptKey(hex(b2.w.attempt)), (r) => ({
					...r,
					parent: {
						...(r.parent as Record<string, unknown>),
						txid: w1.txid,
						outputIndex: w1.index
					}
				}))
			)
		},
		spliced: [spliced.giver, spliced.taker].map((s) =>
			Object.fromEntries(
				Object.entries(rowsOf(s.store)).filter(([key]) =>
					key.startsWith('dual-splice/')
				)
			)
		)
	};
};

/** The opening's funding outpoint in `rows` of `channelId`. */
const openingOutpoint = (rows: Rows, channelId: string): string => {
	const attempt = hex(unbytes(JSON.parse(rows[POINTER + channelId]) as string));
	const final = unpack<FinalOpeningFunding>(
		unbytes(JSON.parse(rows['dual-opening/v1/final/' + attempt]) as string)
	);
	return (
		Transaction.fromBuffer(unbytes(final.transaction)).getId() +
		':' +
		final.fundingIndex
	);
};
const outPointOf = (at: string): { hash: Buffer; index: number } => {
	const [txid, index] = at.split(':');
	return { hash: Buffer.from(txid, 'hex').reverse(), index: Number(index) };
};

/**
 * Asset, plain, asset on the opened channel at the `n`th device: the asset
 * opening and b1's head 1 to bitcoin, as its real confirm wrote them, then
 * world 1's era of the same roles as head 2, the head its confirm would
 * write after head 1. A stand-in for a path this version reaches: a
 * channel the engine does not list as an asset channel converts to an
 * asset, and nothing on that side reads the `era/` head, so a channel
 * converted to bitcoin can convert back. The staging converts a channel
 * once, so head 2 is written here as confirm writes it, key for key. Era
 * 2's record parent and its candidate's input name world 1's plain
 * funding, not era 1's, and no case here reads either.
 */
const apa = (b: Built, n: number, extra: Rows = {}): Rows => {
	const d = b.b1.devices[n];
	const one = JSON.parse(b.b1.confirmed[n][eraKey(d.channelId)]) as {
		index: number;
		attempt: string;
		finalDigest: string;
	};
	const two = JSON.parse(b.w1.confirmed[n][eraKey(CHANNEL)]) as Record<
		string,
		unknown
	>;
	return {
		...b.b1.confirmed[n],
		...transplant(b.w1.confirmed[n], b.w1.devices[n].attempt, d.channelId),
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
	};
};

/** Rounds of `channelId` at `heights` agreed, each of `retained` with a receipt naming `outpoint` at `units`. */
const withRounds = (
	rows: Rows,
	channelId: string,
	outpoint: string,
	heights: bigint[],
	retained: bigint[],
	units: { id: string; local: string; peer: string }[]
): Rows => {
	const { store } = storeOf(rows);
	for (const h of heights)
		retainSplice(store, `update/${channelId}/${h}/agreement`, agreedDigest(h));
	for (const h of retained) {
		const digest = hex(agreedDigest(h));
		retainSplice(
			store,
			`update/${channelId}/${h}/${digest}/retained`,
			pack({
				channelId,
				digest,
				stateNumber: String(h),
				members: [
					{
						outpoint,
						ledger: {
							balances: units,
							htlcs: [],
							next: { local: '0', peer: '0' }
						}
					}
				]
			})
		);
	}
	return rowsOf(store);
};

/** A splice at `outpoint` and state 0 of `d`'s channel, its live parent the same. */
const spliceAt = (d: Device, outpoint: string): WalletSpliceContext => {
	const parent: WalletSpliceParentView = {
		oldOutpoint: outPointOf(outpoint),
		stateNumber: 0n,
		walletGeneration: 5
	};
	return {
		...parent,
		channelId: d.channelId,
		peer: d.p.s.ctx.peer,
		attempt: Buffer.alloc(32, 0x71),
		isInitiator: d.opener,
		currentParent: (): WalletSpliceParentView => parent
	};
};
/** A splice observation of `channelId` under a lock before its adoption. */
const observation = (channelId: string): WalletSpliceObservation => {
	const identity = {
		channelId,
		finalDigest: 'cc'.repeat(32),
		fundingTxid: 'bb'.repeat(32),
		fundingOutputIndex: 0
	};
	return {
		...identity,
		blockHash: 'dd'.repeat(32),
		blockHeight: 1,
		currentLock: (): WalletSpliceLock => ({
			...identity,
			adopted: false,
			needsReconciliation: false
		})
	};
};
/** A round at the seed plus 1 over `d`'s conversion candidate, as the survey's probe hands it. */
const roundAt = (d: Device, rows: Rows): UpdateRound => {
	const x = partsOf(rows, d.attempt);
	const tx = Transaction.fromBuffer(unbytes(x.final.transaction));
	return {
		walletGeneration: 5,
		channelId: d.channelId,
		localIsInitiator: d.opener,
		stateNumber: BigInt(x.record.parent.stateNumber) + 1n,
		digest: Buffer.alloc(32, 3),
		priorDigest: Buffer.alloc(32, 4),
		changes: [],
		terms: {} as never,
		members: [
			{
				outpoint: x.outpoint,
				funding: {
					fundingTxHex: tx.toHex(),
					fundingOutputIndex: x.final.fundingIndex
				},
				fundingRoot: Buffer.from(x.final.root ?? '00'.repeat(32), 'hex'),
				fundingProofs: Buffer.alloc(0),
				local: {} as never,
				remote: {} as never
			} as never
		]
	} as UpdateRound;
};

/**
 * Each current-era entry point on `d`'s device over `rows`: a splice
 * member through `checkCurrent`, `verified` through
 * `verifyWalletSpliceFunding`, `loadOpeningSpliceParent` at state 0, and
 * `updateFunding`, each at `outpoint` where it names one. Their inner
 * sites are reached through them.
 */
const entries = async (
	d: Device,
	rows: Rows,
	outpoint: string,
	round: UpdateRound
): Promise<Record<string, Outcome>> => {
	const { store } = storeOf(rows);
	const wallet = d.p.s.wallet;
	return {
		checkCurrent: syncOutcome(() => checkCurrent(store, spliceAt(d, outpoint))),
		verified: await outcome(() =>
			verifyWalletSpliceFunding(wallet, store, observation(d.channelId))
		),
		openingParent: await outcome(
			async () =>
				(
					await loadOpeningSpliceParent(wallet, store, {
						channelId: d.channelId,
						peer: d.p.s.ctx.peer,
						oldOutpoint: outPointOf(outpoint),
						stateNumber: 0n
					})
				).localOwner
		),
		updateFunding: syncOutcome(() =>
			updateFunding(store, round).map((f) => f.outpoint)
		)
	};
};
/**
 * `checkCurrent`'s outcome at `spliceAt`, a state 0 context, on a
 * converted era of `d`'s channel (#2151 T5b4b): the opener role at a seed
 * of 0, else the state text, no context being below the era's seed.
 */
const atZero = (rows: Rows, d: Device): Outcome => {
	const era = eras.readAssetEra(
		rowsFn(rows),
		d.channelId
	) as eras.ConversionEra;
	return era.seed.stateNumber === 0n
		? { value: era.isOpener ? 'initiator' : 'acceptor' }
		: throws(STATE);
};
const refusedEach = (text: string): Record<string, Outcome> => ({
	checkCurrent: throws(text),
	verified: throws(text),
	openingParent: throws(text),
	updateFunding: throws(text)
});

/** A claim on an updated commitment of `d`'s channel, under the opened channel's candidate. */
const updatePayout = (d: Device, rows: Rows): IAssetOpeningPayout => {
	const attempt = rows[POINTER + d.channelId];
	const final =
		attempt &&
		unpack<FinalOpeningFunding>(
			unbytes(
				JSON.parse(
					rows[
						'dual-opening/v1/final/' +
							hex(unbytes(JSON.parse(attempt) as string))
					]
				) as string
			)
		);
	return {
		walletGeneration: 5,
		candidate: {
			channelId: d.channelId,
			fundingTxHex: final ? hex(unbytes(final.transaction)) : '00'.repeat(60),
			fundingOutputIndex: 0,
			isInitiator: d.opener,
			minimumDepth: 3,
			inputs: []
		},
		holder: 'local',
		update: {
			roundDigest: 'aa'.repeat(32),
			stateNumber: '1',
			fundingTxid: 'bb'.repeat(32),
			fundingOutputIndex: 0
		}
	} as unknown as IAssetOpeningPayout;
};
/** The claims a device makes over `rows`: `recoverOutput`'s update branch, the recovery locator and the backup. */
const claims = async (
	d: Device,
	rows: Rows
): Promise<Record<string, Outcome>> => {
	const { store } = storeOf(rows);
	const wallet = new DualFundingWallet(
		d.p.s.wallet,
		store,
		{} as DualFundingPolicy,
		{} as AssetLightningStartOptions
	);
	try {
		return {
			recover: await outcome(() => wallet.recoverOutput(updatePayout(d, rows))),
			// A claim's locator by the opening's own funding (#2151 T5b2), none
			// on a channel opened plain.
			locator: syncOutcome(() =>
				store.transaction((tx) =>
					originalDualRecoveryLocator(
						tx,
						d.channelId,
						rows[POINTER + d.channelId] === undefined
							? undefined
							: openingOutpoint(rows, d.channelId)
					)
				)
			),
			backup: syncOutcome(() => assetLightningBackup(store).rows)
		};
	} finally {
		wallet.close();
	}
};

describe('a channel conversion era, read by the profile view through one reader (#2151 T5b1)', function () {
	this.timeout(300000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});
	const b = (): Built => built!;
	const toAssets = (): { device: Device; rows: Rows }[] => [
		...b().w1.devices.map((device, n) => ({
			device,
			rows: b().w1.confirmed[n]
		})),
		...b().w2.devices.map((device, n) => ({
			device,
			rows: b().w2.confirmed[n]
		}))
	];

	describe('ER1: the resolution', () => {
		it('no head: the opening era, read after the head, or none without an opening pointer', () => {
			const plain = b().w1.devices[0];
			const none = storeOf(
				without(b().w1.confirmed[0], eraKey(plain.channelId))
			);
			expect(
				eras.readAssetEra(eras.storeRows(none.store), plain.channelId)
			).to.equal(undefined);
			expect(none.keys).to.deep.equal([
				eraKey(plain.channelId),
				POINTER + plain.channelId
			]);
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = without(b().b1.confirmed[n], eraKey(d.channelId));
				const opened = storeOf(rows);
				const era = eras.readAssetEra(
					eras.storeRows(opened.store),
					d.channelId
				);
				expect(opened.keys, d.name).to.deep.equal([
					eraKey(d.channelId),
					POINTER + d.channelId
				]);
				expect(era?.kind, d.name).to.equal('opening');
				expect(era?.hold, d.name).to.equal(undefined);
				expect(era?.attempt, d.name).to.equal(
					hex(unbytes(JSON.parse(rows[POINTER + d.channelId]) as string))
				);
				expect(members(era), d.name).to.deep.equal(
					members(eras.openingEra(rowsFn(rows), d.channelId))
				);
			}
		});

		it("an asset head gives its conversion era, every member what the attempt's parts hold, opener first, in all four role combinations; a plain head gives none", () => {
			const combinations = new Set<string>();
			for (const { device: d, rows: confirmed } of toAssets())
				for (const rows of [confirmed, grouped(confirmed, d.attempt)]) {
					const era = eras.readAssetEra(rowsFn(rows), d.channelId);
					expect(members(era), d.name).to.deep.equal(
						expectedEra(rows, d.attempt, d.channelId, 1)
					);
					// The opener order by the worlds' own facts: world 1's taker
					// opened the channel, world 2's giver did.
					const x = partsOf(rows, d.attempt);
					const role = (opener: boolean): 'giver' | 'taker' =>
						opener === d.taker ? 'taker' : 'giver';
					const pair = era!.participants()!;
					expect([pair[0].jointKey, pair[1].jointKey], d.name).to.deep.equal([
						x.pair.find((p) => p.role === role(d.opener))!.jointKey,
						x.pair.find((p) => p.role === role(!d.opener))!.jointKey
					]);
					expect(d.opener === d.taker, d.name).to.equal(
						d.name.startsWith('world 1')
					);
					// `owner` is the opener role, never the plan's splice role.
					expect(era!.local()!.owner, d.name).to.equal(
						d.opener ? 'initiator' : 'acceptor'
					);
					expect(x.plan.owner, d.name).to.equal(
						x.record.isInitiator ? 'initiator' : 'acceptor'
					);
					// Each side's assets are its seed units from the terms by opener role.
					const units = x.terms.firstCommitment.units!;
					expect(pair[0].assets, d.name).to.deep.equal(
						units.map((u) => ({ id: u.assetId, units: u.opener }))
					);
					expect(pair[1].assets, d.name).to.deep.equal(
						units.map((u) => ({ id: u.assetId, units: u.acceptor }))
					);
					// Both sides' group is the giver's, the only proposal naming one.
					expect(
						x.pair.find((p) => p.role === 'taker')!.group,
						d.name
					).to.equal(undefined);
					expect([pair[0].group, pair[1].group], d.name).to.deep.equal([
						x.giver.group,
						x.giver.group
					]);
					combinations.add(`${x.record.isInitiator}/${x.record.isOpener}`);
				}
			expect([...combinations].sort()).to.deep.equal([
				'false/false',
				'false/true',
				'true/false',
				'true/true'
			]);
			for (const [n, d] of b().b1.devices.entries())
				expect(
					eras.readAssetEra(rowsFn(b().b1.confirmed[n]), d.channelId),
					d.name
				).to.equal(undefined);
		});

		it('a reconciling head gives its era held reconciling', () => {
			for (const [n, d] of b().w1.devices.entries()) {
				const rows = b().w1.reconciling[n];
				expect(JSON.parse(rows[eraKey(d.channelId)])).to.deep.include({
					reconciling: true
				});
				expect(
					members(eras.readAssetEra(rowsFn(rows), d.channelId)),
					d.name
				).to.deep.equal(
					expectedEra(rows, d.attempt, d.channelId, 1, 'reconciling')
				);
			}
		});

		it("a stuck head gives the era its record's parent names, held stuck: none for a plain parent, the previous era for an asset parent at its funding, the opening without previous at its live funding; anything else throws", () => {
			// To an asset over a plain parent: no era.
			for (const [n, d] of b().w1.devices.entries())
				expect(
					eras.readAssetEra(rowsFn(b().w1.stuck[n]), d.channelId),
					d.name
				).to.equal(undefined);
			// To bitcoin over the asset opening, no previous: the opening, held.
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.stuck[n];
				const opening = eras.openingEra(rowsFn(rows), d.channelId)!;
				expect(
					members(eras.readAssetEra(rowsFn(rows), d.channelId)),
					d.name
				).to.deep.equal({ ...(members(opening) as object), hold: 'stuck' });
				// Taken only at the opening's live funding: with an era 0 splice
				// adopted, its head's outpoint, else the opening's.
				const record = attemptKey(d.attempt);
				const active = b().spliced[n];
				const head = unpack<{ outpoint: string }>(
					unbytes(
						JSON.parse(active['dual-splice/v1/active/' + d.channelId]) as string
					)
				).outpoint;
				const at = (rs: Rows, outpoint: string): Rows =>
					edited(rs, record, (r) => ({
						...r,
						parent: {
							...(r.parent as Record<string, unknown>),
							txid: outpoint.split(':')[0],
							outputIndex: Number(outpoint.split(':')[1])
						}
					}));
				expect(
					syncOutcome(() =>
						eras.readAssetEra(rowsFn({ ...rows, ...active }), d.channelId)
					),
					d.name + ' a splice head the parent is not'
				).to.deep.equal(throws(UNREADABLE));
				expect(
					members(
						eras.readAssetEra(
							rowsFn(at({ ...rows, ...active }, head)),
							d.channelId
						)
					),
					d.name + ' at the splice head'
				).to.deep.equal({ ...(members(opening) as object), hold: 'stuck' });
				expect(
					syncOutcome(() =>
						eras.readAssetEra(rowsFn(at(rows, head)), d.channelId)
					),
					d.name + ' not at the opening'
				).to.deep.equal(throws(UNREADABLE));
				// A plain parent decides, whatever stands.
				expect(
					eras.readAssetEra(
						rowsFn(
							edited(rows, record, (r) => ({
								...r,
								parent: {
									...(r.parent as Record<string, unknown>),
									type: 'plain'
								}
							}))
						),
						d.channelId
					),
					d.name + ' plain parent'
				).to.equal(undefined);
				// Any other parent type does not read.
				expect(
					syncOutcome(() =>
						eras.readAssetEra(
							rowsFn(
								edited(rows, record, (r) => ({
									...r,
									parent: {
										...(r.parent as Record<string, unknown>),
										type: 'other'
									}
								}))
							),
							d.channelId
						)
					),
					d.name + ' other parent'
				).to.deep.equal(throws(UNREADABLE));
				// The stuck record is the head's own before its parent decides.
				for (const [what, change] of [
					['abandoned', { state: 'abandoned' }],
					['of another channel', { channelId: 'ee'.repeat(32) }],
					['of another digest', { finalDigest: 'ef'.repeat(32) }],
					['of another direction', { direction: 'to-asset' }]
				] as const)
					expect(
						syncOutcome(() =>
							eras.readAssetEra(
								rowsFn(edited(rows, record, (r) => ({ ...r, ...change }))),
								d.channelId
							)
						),
						d.name + ' a stuck record ' + what
					).to.deep.equal(throws(UNREADABLE));
				expect(
					syncOutcome(() =>
						eras.readAssetEra(
							rowsFn(
								edited(rows, eraKey(d.channelId), (h) => ({
									...h,
									stateNumber: '8'
								}))
							),
							d.channelId
						)
					),
					d.name + ' a stuck record of another state'
				).to.deep.equal(throws(UNREADABLE));
			}
			// To bitcoin of world 1's era (head 2, previous head 1): world 1's
			// era, held, read from its own parts, once the record's parent
			// names its funding. A constructed fixture: no path of this version
			// reaches it, since the start, the builder, the giver's quote and
			// the conversion parent each refuse a converted channel's conversion
			// to bitcoin. It pins the resolution only, never a refusal, and the
			// rows it reads are those a real one would hold once the guards
			// lift: rerun it over a real second conversion then.
			const one = b().w1.devices;
			for (const [n, d] of b().b2.devices.entries()) {
				const rows = b().b2.parented[n];
				expect(
					members(eras.readAssetEra(rowsFn(rows), d.channelId)),
					d.name
				).to.deep.equal(
					expectedEra(rows, one[n].attempt, d.channelId, 1, 'stuck')
				);
				// A plain parent decides over the chain of heads.
				expect(
					eras.readAssetEra(
						rowsFn(
							edited(rows, attemptKey(d.attempt), (r) => ({
								...r,
								parent: {
									...(r.parent as Record<string, unknown>),
									type: 'plain'
								}
							}))
						),
						d.channelId
					),
					d.name + ' plain parent'
				).to.equal(undefined);
				// The parent at the opening, not at the previous era's funding.
				expect(
					syncOutcome(() =>
						eras.readAssetEra(rowsFn(b().b2.stuck[n]), d.channelId)
					),
					d.name + ' parent elsewhere'
				).to.deep.equal(throws(UNREADABLE));
				// The previous era to bitcoin, or of another digest.
				for (const [what, change] of [
					['direction', { direction: 'to-bitcoin' }],
					['digest', { finalDigest: 'ef'.repeat(32) }]
				] as const)
					expect(
						syncOutcome(() =>
							eras.readAssetEra(
								rowsFn(
									edited(rows, attemptKey(one[n].attempt), (r) => ({
										...r,
										...change
									}))
								),
								d.channelId
							)
						),
						d.name + ' previous ' + what
					).to.deep.equal(throws(UNREADABLE));
			}
		});

		it("each of conversionEraOf's cross-checks failing throws Unreadable asset conversion era", () => {
			const d = b().w1.devices[0];
			const rows = b().w1.confirmed[0];
			const record = attemptKey(d.attempt);
			const head = eraKey(d.channelId);
			const cases: [string, Rows][] = [
				['no record', without(rows, record)],
				['a record that does not read', { ...rows, [record]: '{"version":2}' }],
				[
					'an abandoned record',
					edited(rows, record, (r) => ({ ...r, state: 'abandoned' }))
				],
				[
					'a record of another channel',
					edited(rows, record, (r) => ({ ...r, channelId: 'ee'.repeat(32) }))
				],
				[
					'another final digest',
					edited(rows, record, (r) => ({ ...r, finalDigest: 'ef'.repeat(32) }))
				],
				[
					'a direction the head type disagrees with',
					edited(rows, record, (r) => ({ ...r, direction: 'to-bitcoin' }))
				],
				[
					'a seed state other than the parent state',
					edited(rows, head, (h) => ({ ...h, stateNumber: '8' }))
				],
				[
					'a funding other than final',
					edited(rows, head, (h) => ({
						...h,
						funding: {
							...(h.funding as { txid: string; outputIndex: number }),
							outputIndex:
								(h.funding as { outputIndex: number }).outputIndex + 1
						}
					}))
				],
				['no final', without(rows, partOf(d.attempt, 'final'))]
			];
			for (const [name, changed] of cases)
				expect(
					syncOutcome(() => eras.readAssetEra(rowsFn(changed), d.channelId)),
					name
				).to.deep.equal(throws(UNREADABLE));
			// Every other part missing reads as undefined, member by member.
			for (const [part, member] of [
				['local', 'local'],
				['paired', 'participants'],
				['terms', 'participants'],
				['exit-evidence', 'exits'],
				['paired', 'issuanceFiles']
			] as const) {
				const era = eras.readAssetEra(
					rowsFn(without(rows, partOf(d.attempt, part))),
					d.channelId
				)!;
				expect(era[member](), part).to.equal(undefined);
				expect(era.funding(), part).to.deep.include({
					outpoint: partsOf(rows, d.attempt).outpoint
				});
			}
		});

		it("a head that does not read, or of an end this build does not know, throws, while T4a2's reader stays tolerant of the end and strict of reconciling", () => {
			const d = b().w1.devices[0];
			const rows = b().w1.confirmed[0];
			const head = eraKey(d.channelId);
			const unknownEnd = edited(rows, head, (h) => ({ ...h, ended: 'later' }));
			const unknownHold = edited(rows, head, (h) => ({
				...h,
				reconciling: 'yes'
			}));
			for (const [name, changed] of [
				['a head that does not read', { ...rows, [head]: '"era"' }],
				['an unknown end', unknownEnd],
				['an unknown reconciling', unknownHold]
			] as const)
				expect(
					syncOutcome(() => eras.readAssetEra(rowsFn(changed), d.channelId)),
					name
				).to.deep.equal(throws(UNREADABLE));
			// T4a2's reader, which the lock and the revert read, as T4b2 left it.
			const tx = (rs: Rows): lightning.LightningStoreTransaction =>
				({ get: rowsFn(rs) }) as unknown as lightning.LightningStoreTransaction;
			expect(readConversionEra(tx(unknownEnd), d.channelId)).to.deep.include({
				ended: 'later'
			});
			expect(
				syncOutcome(() => readConversionEra(tx(unknownHold), d.channelId))
			).to.deep.equal(throws(UNREADABLE));
		});
	});

	describe('ER2: the profile view', () => {
		it('opened plain, converted to an asset: the view reads the era: its funding as the base, rootSatoshis, the giver group, the seed units, the decimals, initiator by opener role, converted, and next 0 at the seed', () => {
			for (const { device: d, rows: confirmed } of toAssets())
				for (const rows of [confirmed, grouped(confirmed, d.attempt)]) {
					const read = readOf(rows, d.channelId);
					expect(read, d.name).to.deep.equal(
						seedView(rows, d.attempt, d.channelId)
					);
					const assetId = partsOf(rows, d.attempt).terms.firstCommitment
						.units![0].assetId;
					expect(
						profileDecimalDisplay(
							storeOf(rows).store,
							Buffer.from(d.channelId, 'hex'),
							Buffer.from(assetId, 'hex')
						),
						d.name
					).to.equal(decimalsOf(rows, d.attempt, Buffer.from(assetId, 'hex')));
				}
		});

		it('converted to bitcoin: no view and no decimals', () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.confirmed[n];
				expect(readOf(rows, d.channelId), d.name).to.equal(undefined);
				const view = readOf(without(rows, eraKey(d.channelId)), d.channelId);
				const issuance = (view as { view: { issuances: Buffer[] } }).view
					.issuances[0];
				expect(
					profileDecimalDisplay(
						storeOf(rows).store,
						Buffer.from(d.channelId, 'hex'),
						issuance
					),
					d.name
				).to.equal(undefined);
			}
		});

		it("asset, plain, asset over an adopted era 0 splice: era 2's view, which reads neither era 0's splice head nor the opening (its own head and children since #2151 T5b4a)", () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = apa(b(), n, b().spliced[n]);
				expect(
					Object.keys(rows).some((key) =>
						key.startsWith('dual-splice/v1/active/' + d.channelId)
					)
				).to.equal(true);
				expect(
					Object.keys(rows).some((key) =>
						key.startsWith('dual-splice/v1/exits/' + d.channelId + '/')
					)
				).to.equal(true);
				const counted = storeOf(rows);
				const read = readProfileChannel(
					counted.store,
					Buffer.from(d.channelId, 'hex'),
					[]
				);
				expect(read, d.name).to.deep.equal(
					seedView(rows, b().w1.devices[n].attempt, d.channelId)
				);
				// Era 2 reads its own splice head and lists its children since
				// #2151 T5b4a, so the pointers of the channel are read; era 0's
				// head and the opening never are.
				expect(
					counted.keys.filter(
						(key) =>
							key.startsWith('dual-splice/v1/active/') ||
							key.startsWith('dual-opening/')
					),
					d.name
				).to.deep.equal([]);
			}
		});

		it("asset, plain, asset with era 2's seed at era 0's top height: the head search starts at the seed plus 1 and never answers below it, also with an agreement there that is not retained", () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const base = apa(b(), n);
				const two = partsOf(base, b().w1.devices[n].attempt);
				const seed = BigInt(two.record.parent.stateNumber);
				expect(seed).to.equal(7n);
				const opening = openingOutpoint(base, d.channelId);
				const heights = (top: bigint): bigint[] =>
					Array.from({ length: Number(top) }, (_, i) => BigInt(i + 1));
				const zero = withRounds(
					base,
					d.channelId,
					opening,
					heights(seed),
					[seed],
					[
						{
							id: two.terms.firstCommitment.units![0].assetId,
							local: '5',
							peer: '5'
						}
					]
				);
				const expected = seedView(base, b().w1.devices[n].attempt, d.channelId);
				expect(
					readOf(zero, d.channelId),
					d.name + ' era 0 at the seed'
				).to.deep.equal(expected);
				const unretained = withRounds(
					zero,
					d.channelId,
					two.outpoint,
					[seed + 1n],
					[],
					[]
				);
				expect(
					readOf(unretained, d.channelId),
					d.name + ' an agreement at the seed plus 1 not retained'
				).to.deep.equal(expected);
				// Its own round, once retained, is the head.
				const units = [
					{
						id: two.terms.firstCommitment.units![0].assetId,
						local: '1',
						peer: '2'
					}
				];
				const own = withRounds(
					unretained,
					d.channelId,
					two.outpoint,
					[],
					[seed + 1n],
					units
				);
				const read = readOf(own, d.channelId) as {
					view: { head?: { stateNumber: bigint }; free: { units: bigint }[] };
				};
				expect(read.view.head?.stateNumber, d.name).to.equal(seed + 1n);
				expect(
					read.view.free.map((f) => f.units),
					d.name
				).to.deep.equal([BigInt(units[0].local)]);
			}
		});

		it('a held era reads held: a reconciling conversion era with converted, and the opening a stuck conversion left current', () => {
			for (const [n, d] of b().w1.devices.entries()) {
				const rows = b().w1.reconciling[n];
				expect(readOf(rows, d.channelId), d.name).to.deep.equal(
					seedView(rows, d.attempt, d.channelId, true)
				);
			}
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.stuck[n];
				const open = readOf(
					without(rows, eraKey(d.channelId)),
					d.channelId
				) as {
					view: Record<string, unknown>;
					rootSatoshis?: bigint;
				};
				expect(open.view.unreadable, d.name).to.equal(undefined);
				expect(readOf(rows, d.channelId), d.name).to.deep.equal({
					...open,
					view: { ...open.view, held: true }
				});
			}
		});
	});

	describe('ER2 and ER3 through the service: the listing, and payments that take no converted or held channel', () => {
		let restore: () => void;
		beforeEach(() => {
			restore = withAssetEngine();
		});
		afterEach(() => restore());

		/** A started service whose node lists a channel of the profile `channelId` with KEY, its store holding `rows`. */
		const paying = (
			channelId: string,
			rows: Rows
		): { made: Started; payments: AssetPayments; id: Buffer } => {
			const made = startedService();
			const id = Buffer.from(channelId, 'hex');
			const channel = fakeProfileChannel(0x77, KEY.toString('hex'));
			made.node.channels.unshift({
				...channel,
				info: { ...channel.info, channelId: id, temporaryChannelId: id }
			});
			made.store.transaction((tx) => {
				for (const [key, value] of Object.entries(rows)) tx.put(key, value);
			});
			return {
				made,
				payments: innards(made.service).payments as unknown as AssetPayments,
				id
			};
		};
		/** The payments' private readers, as these cases reach them. */
		interface Hidden {
			forwardOver(
				quote: lightning.StoredQuote,
				channelId: Buffer,
				htlcId: bigint
			): boolean;
			profileLegGroup(
				channelId: Buffer,
				balances: readonly lightning.AssetBalance[]
			): (id: Buffer) => Buffer | undefined;
			partBound(
				quote: lightning.StoredQuote,
				terms: rfq.QuoteRequest,
				mid: rfq.FixedPoint,
				fill: bigint,
				face: bigint
			): bigint;
			profileHtlc(
				info: PaymentProfileInfo,
				units: bigint,
				rfqId: Buffer
			): unknown;
		}
		const QUOTE = Buffer.alloc(32, 3);
		const HASH = Buffer.alloc(32, 4);
		/** What every payment reader gives over the channel. */
		const pins = async (
			channelId: string,
			rows: Rows,
			issuance: Buffer
		): Promise<Record<string, unknown>> => {
			const { made, payments, id } = paying(channelId, rows);
			const hidden = payments as unknown as Hidden;
			const specifier = { assetId: issuance };
			const request: rfq.QuoteRequest = {
				version: 1,
				id: QUOTE,
				transferType: rfq.TransferType.ReceivePayment,
				expiry: made.clock.now + 600n,
				inAsset: specifier,
				outAsset: { assetId: Buffer.alloc(32) },
				maxInAsset: 25n
			};
			const accepted = new rfq.QuoteSession(
				KEY,
				request,
				made.clock.now
			).receive(
				KEY,
				rfq.RFQ_ACCEPT_TYPE,
				rfq.encodeAccept({
					version: 1,
					id: QUOTE,
					expiry: made.clock.now + 600n,
					signature: Buffer.alloc(64),
					inAssetRate: NOMINAL_ASSET_RATE,
					outAssetRate: rfq.BTC_RATE
				}),
				made.clock.now
			) as rfq.AcceptedQuote;
			payments.quotes.put(accepted, 'peer');
			new lightning.AssetInvoiceBook(made.store).put({
				paymentHash: HASH,
				asset: specifier,
				amount: 25n,
				milliSatoshi: 25_000n,
				expiresAt: made.clock.now + 600n,
				quotes: [{ peer: KEY, id: QUOTE, rate: accepted.assetRate }]
			});
			const incoming: IAuxiliaryIncomingHtlc = {
				peerPubkey: KEY.toString('hex'),
				channelId: id,
				htlcId: 0n,
				paymentHash: HASH,
				wireAmountMsat: 355_000n,
				customRecords: new Map(),
				allocations: [{ assetId: hex(issuance), units: 25n }],
				hostRecord: QUOTE,
				hopPayload: { amountToForwardMsat: 25_000n },
				isFinalHop: true,
				acceptedHtlcs: []
			};
			const stored = payments.quotes.list().find((q) => q.id === hex(QUOTE))!;
			const info = payments.paymentInfo(id) as PaymentProfileInfo;
			const out: Record<string, unknown> = {
				incoming: syncOutcome(() =>
					payments.hooks.valueIncomingHtlc!(incoming)
				),
				info: {
					local: info.localAssetBalance,
					remote: info.remoteAssetBalance
				},
				offered: payments
					.paymentChannels(KEY.toString('hex'))
					.map((i) => [
						hex(i.channelId),
						i.localAssetBalance,
						i.remoteAssetBalance
					]),
				legGroup: syncOutcome(() =>
					hidden.profileLegGroup(id, [{ assetId: issuance, amount: 1n }])
				),
				readable: syncOutcome(() => payments.requireReadableChannel(id)),
				matches: payments.matches(info, specifier),
				price: await outcome(() =>
					userNodePrice(payments, { now: () => made.clock.now })(KEY, {
						...request,
						minInAsset: 1n,
						executionPolicy: rfq.ExecutionPolicy.FillOrKill
					})
				),
				bound: hidden.partBound(stored, request, NOMINAL, 1n, 10_000_000n),
				htlc: syncOutcome(() => hidden.profileHtlc(info, 1n, QUOTE)),
				limits: made.service.paymentLimits()
			};
			// Past the quote's expiry, a forward is over only on a channel that reads.
			made.clock.now += 700n;
			out.forward = hidden.forwardOver(stored, id, 7n);
			// The part bound with the channel gone from the node: the same.
			made.node.channels.shift();
			out.boundWithout = hidden.partBound(
				stored,
				request,
				NOMINAL,
				1n,
				10_000_000n
			);
			return out;
		};
		const unpayable = (channelId: string): Record<string, unknown> => ({
			incoming: throws(PROFILE_UNREADABLE),
			info: { local: 0n, remote: 0n },
			offered: [[channelId, 0n, 0n]],
			legGroup: throws(PROFILE_UNREADABLE),
			readable: throws(PROFILE_UNREADABLE),
			matches: false,
			price: throws(NO_CHANNEL),
			bound: 1n,
			htlc: throws(PROFILE_UNREADABLE),
			limits: [],
			forward: false,
			boundWithout: 1n
		});
		/** `pins`' answers as values: what a function, a quote or an HTLC gives, and each limit's units (#2151 T5b3). */
		const payableOf = (
			out: Record<string, unknown>
		): Record<string, unknown> => {
			const shape = (o: unknown): unknown =>
				'throws' in (o as Outcome)
					? o
					: {
							value:
								typeof (o as { value: unknown }).value === 'function'
									? 'function'
									: (o as { value: unknown }).value === undefined
										? undefined
										: 'given'
						};
			return {
				...out,
				legGroup: shape(out.legGroup),
				price: shape(out.price),
				htlc: shape(out.htlc),
				limits: (
					out.limits as {
						assetId: Buffer;
						maxSend: bigint;
						maxReceive: bigint;
					}[]
				).map((l) => [hex(l.assetId), l.maxSend, l.maxReceive])
			};
		};
		/** What every reader gives over a channel whose view reads and is not held (#2151 T5b3), by this side's free units and the peer's. */
		const payable = (
			channelId: string,
			assetId: string,
			local: bigint,
			remote: bigint
		): Record<string, unknown> => ({
			incoming: { value: 25_000n },
			info: { local, remote },
			offered: [[channelId, local, remote]],
			legGroup: { value: 'function' },
			readable: { value: undefined },
			matches: true,
			// A side that holds too few units is refused for its units, never
			// for its ledger.
			price:
				local >= 25n
					? { value: 'given' }
					: throws(
							'ERR_LIGHTNING_INVALID_AMOUNT the channel holds fewer units than the peer asks to be paid'
						),
			bound: 28n,
			htlc: local
				? { value: 'given' }
				: throws(
						'ERR_BEIGNET_LN_INSUFFICIENT_OUTBOUND the channel holds fewer asset units than the payment takes'
					),
			limits: [[assetId, local, remote]],
			forward: true,
			boundWithout: 1n
		});

		it('ER2: the listing row of a converted channel shows its era, its funding, satoshis, group, decimals and assets, and both flags; the decimals are kept by channel and issuance', () => {
			const d = b().w1.devices[0];
			for (const rows of [b().w1.confirmed[0], b().w1.reconciling[0]]) {
				const made = startedService();
				const id = Buffer.from(d.channelId, 'hex');
				const channel = fakeProfileChannel(0x77, KEY.toString('hex'));
				made.node.channels.unshift({
					...channel,
					info: { ...channel.info, channelId: id, temporaryChannelId: id }
				});
				// First an opening of an issuance whose meta shows 2 decimals.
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
				profileStore(made.store, {
					channelId: id,
					initiator: true,
					assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
					histories: [meta]
				});
				expect(made.service.channels()[0].decimalDisplay).to.equal(2);
				// Then the conversion's era, of another issuance, current.
				made.store.transaction((tx) => {
					for (const [key, value] of Object.entries(rows)) tx.put(key, value);
				});
				const x = partsOf(rows, d.attempt);
				const units = x.terms.firstCommitment.units!;
				const assetId = Buffer.from(units[0].assetId, 'hex');
				const decimals = decimalsOf(rows, d.attempt, assetId) ?? 0;
				expect(decimals).not.to.equal(2);
				const held = rows === b().w1.reconciling[0];
				const row = made.service.channels()[0];
				const mine = d.opener ? 'opener' : 'acceptor';
				const theirs = d.opener ? 'acceptor' : 'opener';
				// A converted channel's payment balances are its view's free
				// units and the peer's (#2151 T5b3): the seed's units by opener
				// role; a held one's are 0.
				expect(row, held ? 'held' : 'converted').to.deep.include({
					channelId: id,
					initiator: d.opener,
					fundingTxid: x.outpoint.split(':')[0],
					fundingSatoshis: x.value,
					decimalDisplay: decimals,
					localAssetBalance: held ? 0n : BigInt(units[0][mine]),
					remoteAssetBalance: held ? 0n : BigInt(units[0][theirs]),
					converted: true,
					kind: 'profile'
				});
				expect(row.held).to.equal(held ? true : undefined);
				expect(row.assets).to.deep.equal([
					{
						assetId,
						amount: BigInt(units[0].opener) + BigInt(units[0].acceptor),
						local: BigInt(units[0][mine]),
						remote: BigInt(units[0][theirs])
					}
				]);
				expect(row).not.to.have.property('groupKey');
			}
		});

		it("ER2: a closed channel held or converted is not recovered while this side holds units its row lists, the held one's payment balance 0 and the converted one's its seed units", () => {
			for (const [what, d, rows] of [
				['held', b().b1.devices[0], b().b1.stuck[0]],
				['converted', b().w1.devices[1], b().w1.confirmed[1]]
			] as const) {
				const made = startedService();
				const id = Buffer.from(d.channelId, 'hex');
				const channel = fakeProfileChannel(0x77, KEY.toString('hex'));
				made.node.channels.unshift({
					...channel,
					info: {
						...channel.info,
						channelId: id,
						temporaryChannelId: id,
						state: 'FORCE_CLOSED'
					}
				});
				made.store.transaction((tx) => {
					for (const [key, value] of Object.entries(rows)) tx.put(key, value);
				});
				const row = made.service.channels()[0];
				// The converted row's payment balance is this side's seed units
				// (#2151 T5b3); the held one's stays 0.
				expect(row.localAssetBalance, what).to.equal(
					what === 'held'
						? 0n
						: BigInt(
								partsOf(rows, d.attempt).terms.firstCommitment.units![0][
									d.opener ? 'opener' : 'acceptor'
								]
							)
				);
				expect(
					row.assets.some((item) => (item.local ?? 0n) > 0n),
					what
				).to.equal(true);
				expect(row.recovery, what).to.equal('pending');
			}
		});

		it('ER3: payments over a channel opened plain and converted to an asset take it as any channel (#2151 T5b3), and over a reconciling one take nothing, as before: the incoming HTLC, the info, the planners, the quote, the part bound, the HTLC and the limits', async () => {
			const d = b().w1.devices[0];
			const units = partsOf(b().w1.confirmed[0], d.attempt).terms
				.firstCommitment.units![0];
			const issuance = Buffer.from(units.assetId, 'hex');
			const mine = BigInt(units[d.opener ? 'opener' : 'acceptor']);
			const theirs = BigInt(units[d.opener ? 'acceptor' : 'opener']);
			expect(
				payableOf(await pins(d.channelId, b().w1.confirmed[0], issuance))
			).to.deep.equal(payable(d.channelId, units.assetId, mine, theirs));
			expect(
				await pins(d.channelId, b().w1.reconciling[0], issuance)
			).to.deep.equal(unpayable(d.channelId));
		});

		it('ER3: payments over a stuck conversion to bitcoin of an asset opening, the opening current and held, take nothing', async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.stuck[n];
				const view = readOf(
					without(rows, eraKey(d.channelId)),
					d.channelId
				) as {
					view: { issuances: Buffer[] };
				};
				expect(
					await pins(d.channelId, rows, view.view.issuances[0]),
					d.name
				).to.deep.equal(unpayable(d.channelId));
			}
		});
	});

	describe('ER3: failing closed', () => {
		it("opened plain, converted to an asset: the splice entry points answer the conversion era (#2151 T5b4b), checkCurrent its outcome at a state 0 context, the adoption's check the missing receipt and the opening's loader its no-opening text, the update funding with the round's own member check, and the claims find nothing, as before, while the backup projects the era's row (#2151 T7a), and at world 2's giver its change row after it (#2151 T7b)", async () => {
			for (const { device: d, rows } of toAssets()) {
				const x = partsOf(rows, d.attempt);
				// The round reads the era's funding (#2151 T5b3), whose proofs
				// `roundAt`'s empty ones are not.
				expect(
					await entries(d, rows, x.outpoint, roundAt(d, rows)),
					d.name
				).to.deep.equal({
					checkCurrent: atZero(rows, d),
					verified: throws(NO_RECEIPT),
					openingParent: throws(NO_EVIDENCE),
					updateFunding: throws(MEMBER)
				});
				// The era's one row, each field the era's own: its funding, this
				// side's plan payout, the peer's payout key by its splice role,
				// the final digest and the opener role.
				const record = JSON.parse(rows[attemptKey(d.attempt)]) as {
					finalDigest: string;
					isInitiator: boolean;
					isOpener: boolean;
				};
				const { pubKey, family, index } = x.plan.payout!;
				// World 2's giver alone gains an owned row: its change (#2151 T7b).
				const owned = ownedRowsOf(rows);
				expect(owned.length, d.name).to.equal(
					d.name.startsWith('world 2') && !d.taker ? 1 : 0
				);
				expect(await claims(d, rows), d.name).to.deep.equal({
					recover: throws(NO_DEVICE),
					locator: { value: undefined },
					backup: {
						value: [
							{
								key:
									'tap/recovery/v1/conversion-locator/' +
									d.channelId +
									'/' +
									record.finalDigest,
								value: JSON.stringify({
									version: 1,
									channelId: d.channelId,
									walletGeneration: 5,
									peerPayoutKey: x.pair[record.isInitiator ? 1 : 0].payoutKey,
									openingOutpoint: x.outpoint,
									payout: { pubKey, family, index },
									kind: 'conversion',
									finalDigest: record.finalDigest,
									isOpener: record.isOpener
								})
							},
							...owned
						]
					}
				});
			}
		});

		it('a conversion era held reconciling: each splice entry point refuses with the held text (#2151 T5b4b), where each refused with its no-opening text, and the update funding with the held text', async () => {
			for (const [n, d] of b().w1.devices.entries()) {
				const rows = b().w1.reconciling[n];
				const x = partsOf(rows, d.attempt);
				expect(
					await entries(d, rows, x.outpoint, roundAt(d, rows)),
					d.name
				).to.deep.equal(refusedEach(HELD));
			}
		});

		it('converted to bitcoin: each entry point refuses with its no-opening text, where the opening read before; the claims and backup are as without the head', async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.confirmed[n];
				expect(
					await entries(
						d,
						rows,
						openingOutpoint(rows, d.channelId),
						roundAt(d, rows)
					),
					d.name
				).to.deep.equal({
					checkCurrent: throws(NO_OPENING),
					verified: throws(NO_ADMISSION),
					openingParent: throws(NO_EVIDENCE),
					updateFunding: throws(NO_UPDATE)
				});
				expect(await claims(d, rows), d.name).to.deep.equal(
					await claims(d, without(rows, eraKey(d.channelId)))
				);
			}
		});

		it("asset, plain, asset: the splice entry points answer era 2 (#2151 T5b4b), checkCurrent its outcome at a state 0 context, the adoption's check the missing receipt and the opening's loader its no-opening text, and the update funding with the round's own member check; the claims and backup are as without the head", async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = apa(b(), n);
				const two = { ...b().w1.devices[n], channelId: d.channelId, p: d.p };
				// Era 2's record names world 1's peer, so the splice context
				// does too, as the engine's for era 2 would.
				const peered = {
					...d,
					p: {
						...d.p,
						s: {
							...d.p.s,
							ctx: { ...d.p.s.ctx, peer: b().w1.devices[n].p.s.ctx.peer }
						}
					}
				} as Device;
				expect(
					await entries(
						peered,
						rows,
						openingOutpoint(rows, d.channelId),
						roundAt(two, rows)
					),
					d.name
				).to.deep.equal({
					checkCurrent: atZero(rows, d),
					verified: throws(NO_RECEIPT),
					openingParent: throws(NO_EVIDENCE),
					updateFunding: throws(MEMBER)
				});
				expect(await claims(d, rows), d.name).to.deep.equal(
					await claims(d, without(rows, eraKey(d.channelId)))
				);
			}
		});

		it('an asset opening under a head that does not read, or of an end this build does not know: each entry point refuses Unreadable asset conversion era and the view reads unreadable, neither falling back to the opening', async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const confirmed = b().b1.confirmed[n];
				const head = eraKey(d.channelId);
				for (const [what, rows] of [
					['a head that does not read', { ...confirmed, [head]: '"era"' }],
					[
						'an unknown end',
						edited(confirmed, head, (h) => ({ ...h, ended: 'later' }))
					]
				] as const) {
					expect(
						await entries(
							d,
							rows,
							openingOutpoint(rows, d.channelId),
							roundAt(d, rows)
						),
						d.name + ' ' + what
					).to.deep.equal(refusedEach(UNREADABLE));
					const errors: string[] = [];
					expect(
						readProfileChannel(
							storeOf(rows).store,
							Buffer.from(d.channelId, 'hex'),
							[],
							(error) => errors.push((error as Error).message)
						),
						d.name + ' ' + what
					).to.deep.equal({
						view: {
							channelId: Buffer.from(d.channelId, 'hex'),
							initiator: false,
							fundings: [],
							issuances: [],
							free: [],
							peer: [],
							unreadable: true
						}
					});
					expect(errors, d.name + ' ' + what).to.deep.equal([UNREADABLE]);
				}
			}
		});

		it('a held opening, a stuck conversion to bitcoin of it: each entry point refuses with the held text once its earlier checks pass, the conversion parent too, and the claims and backup are as without the head', async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.stuck[n];
				const opening = openingOutpoint(rows, d.channelId);
				expect(
					await entries(d, rows, opening, roundAt(d, rows)),
					d.name
				).to.deep.equal(refusedEach(HELD));
				const { store } = storeOf(rows);
				expect(
					await outcome(() =>
						loadConversionParent(
							d.p.s.wallet,
							store,
							d.p.s.ctx,
							{ assetId: 'a5'.repeat(32), amount: '1' },
							undefined
						)
					),
					d.name
					// The parent reads the splice era (#2151 T5b4c): the opening
					// current again, held, where any era row refused as converted.
				).to.deep.equal(throws(HELD));
				expect(await claims(d, rows), d.name).to.deep.equal(
					await claims(d, without(rows, eraKey(d.channelId)))
				);
			}
		});

		it('claims and the backup over an asset opening read the opening alone: as without the head, with a head that does not read and with a stuck one', async () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.confirmed[n];
				const bare = await claims(d, without(rows, eraKey(d.channelId)));
				expect(
					(bare.locator as { value?: { walletGeneration?: number } }).value
						?.walletGeneration,
					d.name
				).to.equal(5);
				expect(
					await claims(d, { ...rows, [eraKey(d.channelId)]: '"era"' }),
					d.name + ' unreadable'
				).to.deep.equal(bare);
				expect(
					await claims(d, b().b1.stuck[n]),
					d.name + ' stuck'
				).to.deep.equal(
					await claims(d, without(b().b1.stuck[n], eraKey(d.channelId)))
				);
			}
		});

		it("the conversion's ledger reads the current era, with its seed (#2151 T5b4c): a converted era's view and seed on a channel opened plain and converted, answered at the record's parent state with no round past it; none on an asset opening converted to bitcoin; unreadable under a head that does not read", () => {
			const ledger = (
				rows: Rows,
				channelId: string
			): ReturnType<DualConversionHost['conversionLedger']> => {
				const host = new DualConversionHost(
					storeOf(rows).store,
					{ feerateMarginPerKw: 250 },
					() => undefined
				);
				return host.conversionLedger(channelId);
			};
			for (const { device: d, rows } of toAssets()) {
				const x = partsOf(rows, d.attempt);
				const l = ledger(rows, d.channelId);
				// The current era's view, read with no era getter.
				expect(l.view, d.name).to.deep.equal(
					(readOf(rows, d.channelId) as { view: unknown }).view
				);
				expect(l.view?.converted, d.name).to.equal(true);
				expect(l.seed, d.name).to.equal(BigInt(x.record.parent.stateNumber));
				expect(
					syncOutcome(() =>
						conversionLedgerAt(
							l,
							x.record.parent.stateNumber,
							partsOfAsset(rows, d.attempt)
						)
					),
					d.name
				).to.deep.equal({ value: l.view });
			}
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.confirmed[n];
				// A conversion to bitcoin current: no asset era, no view.
				expect(ledger(rows, d.channelId), d.name).to.deep.equal({
					view: undefined,
					seed: 0n
				});
				const unreadable = ledger(
					{ ...rows, [eraKey(d.channelId)]: '"era"' },
					d.channelId
				);
				expect(unreadable.view?.unreadable, d.name + ' unreadable').to.equal(
					true
				);
				expect(unreadable.seed, d.name + ' unreadable').to.equal(0n);
			}
		});

		it("the status of a conversion to bitcoin an earlier build recorded, which kept no taker's units, shows no trade once confirmed (#2151 T5b4c): no asset era is current, so no ledger prices it, where the opening's ledger did", () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.confirmed[n];
				const units = (over: Rows): bigint | undefined => {
					const { store } = storeOf(over);
					const c = {
						node: {
							listChannels: (): unknown[] => [
								{
									channelId: Buffer.from(d.channelId, 'hex'),
									conversion: {
										state: 'confirmed',
										attempt: d.attempt,
										direction: 'to-bitcoin'
									}
								}
							]
						},
						store,
						payments: { quotes: { get: (): undefined => undefined } },
						conversions: new DualConversionHost(
							store,
							{ feerateMarginPerKw: 250 },
							() => undefined
						),
						now: (): bigint => 0n,
						connected: (): boolean => true
					} as unknown as ConversionStartContext;
					return conversionStatus(c, Buffer.from(d.channelId, 'hex'))?.host
						?.trade?.units;
				};
				const record = partsOf(rows, d.attempt).record as unknown as {
					takerUnits?: string;
				};
				// The record as this build writes it: the trade from its own units.
				expect(record.takerUnits, d.name).to.be.a('string');
				expect(units(rows), d.name).to.equal(BigInt(record.takerUnits!));
				// As an earlier build wrote it, with no units: nothing to price.
				expect(
					units(
						edited(rows, attemptKey(d.attempt), (r) => {
							const { takerUnits: _units, ...rest } = r;
							return rest;
						})
					),
					d.name + ' earlier'
				).to.equal(undefined);
			}
		});

		it("on a channel opened plain and converted to an asset, the start, the builder and the giver's quote each answer to bitcoin over era 1's ledger (#2151 T5b4c): the start passes its ledger checks, the builder's terms carry era 1's seed units, and the giver's quote prices them", async () => {
			const [giver, taker] = b().w1.devices;
			const [giverRows, takerRows] = b().w1.confirmed;
			const seed = partsOf(takerRows, taker.attempt);
			const assetId = partsOfAsset(takerRows, taker.attempt);
			const split = seed.terms.firstCommitment.units![0];
			const units = BigInt(split.opener) + BigInt(split.acceptor);
			// The start: quoteConversion to bitcoin, the taker's.
			{
				const made = startedService();
				const host = new DualConversionHost(
					made.store,
					{ feerateMarginPerKw: 250 },
					() => undefined
				);
				const payments = innards(made.service)
					.payments as unknown as AssetPayments;
				host.link({
					quotes: payments.quotes,
					node: () => made.node as never,
					now: () => made.clock.now
				});
				await host.attach(made.wallet);
				Object.assign(
					(made.service as unknown as { options: Record<string, unknown> })
						.options,
					{ conversions: host }
				);
				const id = Buffer.from(taker.channelId, 'hex');
				const fake = made.node as unknown as Record<string, unknown>;
				fake.listChannels = (): unknown[] => [
					{
						channelId: id,
						peerPubkey: KEY.toString('hex'),
						state: native.channel.ChannelState.NORMAL,
						fundingSatoshis: 1_000_000n,
						localBalanceMsat: 600_000_000n,
						remoteBalanceMsat: 400_000_000n,
						isOpener: true,
						feeratePerKw: 253,
						htlcCount: 0,
						auxiliary: true
					}
				];
				fake.getAuxiliaryChannelInfo = (): unknown =>
					profileInfo(id, KEY.toString('hex'));
				made.store.transaction((tx) => {
					for (const [key, value] of Object.entries(takerRows))
						tx.put(key, value);
				});
				// Past the ledger checks the start asks the peer: the ask is
				// recorded and ends the call here.
				const asked: { assetId: Buffer }[] = [];
				payments.askConversionQuote = async (p): Promise<never> => {
					asked.push(p);
					throw Error('asked');
				};
				expect(
					await outcome(() =>
						made.service.quoteConversion({ channelId: id, feeRate: 4 })
					)
				).to.deep.equal(throws('asked'));
				expect(asked.map((a) => hex(a.assetId))).to.deep.equal([hex(assetId)]);
			}
			// The builder: the taker's terms to bitcoin.
			{
				const side = await conversionSide();
				side.store.transaction((tx) => {
					for (const [key, value] of Object.entries(takerRows))
						tx.put(key, value);
				});
				// A quote of its own: the world's taker used its own quote. At a
				// thousand sats a unit, so the era's units are worth the fee.
				side.book.put(
					conversionAccepted(GIVER, {
						toAsset: false,
						seed: 0x3a,
						asset: { assetId },
						rate: { coefficient: 100_000n, scale: 0 }
					}),
					'peer'
				);
				// At world 1's seed, so the row cannot pass on the ledger text.
				const ctx = termsContext({
					direction: 'to-plain',
					parent: {
						...termsContext().parent,
						stateNumber: seed.record.parent.stateNumber,
						type: 'asset'
					}
				});
				const { attempt: _attempt, ...start } = ctx;
				const terms = await side.host.conversionTerms(
					start as Omit<IAssetConversionTermsContext, 'attempt'>,
					{ reference: Buffer.alloc(32, 0x3a) }
				);
				expect(terms.units.issuances).to.deep.equal([
					{ assetId: hex(assetId), amount: String(units) }
				]);
			}
			// The giver's quote to bitcoin.
			{
				const side = await conversionSide();
				side.rows = [
					{
						channelId: Buffer.from(giver.channelId, 'hex'),
						peerPubkey: TAKER_HEX,
						state: native.channel.ChannelState.NORMAL,
						fundingSatoshis: 1_000_000n,
						auxiliary: true
					}
				];
				side.store.transaction((tx) => {
					for (const [key, value] of Object.entries(giverRows))
						tx.put(key, value);
				});
				const price = primaryNodePrice(
					{
						quotes: side.book,
						listChannels: () => [],
						matches: () => true,
						paymentChannels: () => []
					},
					{
						assets: [
							{
								asset: { assetId: partsOfAsset(giverRows, giver.attempt) },
								rate: (): rfq.FixedPoint => NOMINAL,
								spreadPpm: 10_000,
								maxUnitsOut: 10_000_000n,
								maxUnitsIn: 10_000_000n,
								lifetimeSeconds: 600
							}
						],
						now: () => side.clock.now
					},
					side.host
				);
				const priced = (await price(
					TAKER,
					conversionRequest({
						toAsset: false,
						expiry: side.clock.now + 120n,
						asset: { assetId: partsOfAsset(giverRows, giver.attempt) }
					})
				)) as { assetRate: rfq.FixedPoint; maxInAsset: bigint };
				// Every unit of era 1's ledger, at the giver's spread rate.
				expect(priced.maxInAsset).to.equal(
					unitsWorthMsat(units, priced.assetRate)
				);
			}
		});
	});

	describe('ER4: what a conversion era view reads', () => {
		it("the rows a ConversionEra view reads: the head, the record, final, the hold scan's record and its two rows, the seed mismatch row, the plan, the pair, the terms, the era's own splice head and one agreement, nothing of the opening or of era 0's splices", () => {
			const d = b().w1.devices[0];
			const counted = storeOf(b().w1.confirmed[0]);
			const digest = (
				JSON.parse(b().w1.confirmed[0][attemptKey(d.attempt)]) as {
					finalDigest: string;
				}
			).finalDigest;
			readProfileChannel(counted.store, Buffer.from(d.channelId, 'hex'), []);
			// The scan of the holds no head names, and the mismatch row's
			// point read (#2151 T5b3), between the era and its members.
			expect(counted.keys).to.deep.equal([
				eraKey(d.channelId),
				attemptKey(d.attempt),
				partOf(d.attempt, 'final'),
				attemptKey(d.attempt),
				NS + 'revert/' + digest,
				NS + 'digest/' + digest,
				NS + 'seed-mismatch/' + digest,
				partOf(d.attempt, 'local'),
				partOf(d.attempt, 'paired'),
				partOf(d.attempt, 'terms'),
				// The era's own splice head (#2151 T5b4a), never era 0's.
				eras.eraSpliceHeadKey(d.channelId, digest),
				`dual-splice/v1/update/${d.channelId}/8/agreement`
			]);
		});

		it("ConversionEraFunding shares no field name with FinalOpeningFunding, by type and on an era's own funding", () => {
			const d = b().w1.devices[0];
			const funding = eras
				.readAssetEra(rowsFn(b().w1.confirmed[0]), d.channelId)!
				.funding()!;
			const opening = eras
				.openingEra(rowsFn(b().b1.confirmed[0]), b().b1.devices[0].channelId)!
				.funding()!;
			const shared = Object.keys(funding).filter((key) => key in opening);
			expect(Object.keys(funding).sort()).to.deep.equal([
				'eraRoot',
				'outpoint',
				'stripped',
				'valueSats'
			]);
			expect(shared).to.deep.equal([]);
		});
	});
});

/** The one issuance of `attempt`'s terms in `rows`. */
const partsOfAsset = (rows: Rows, attempt: string): Buffer =>
	Buffer.from(
		partsOf(rows, attempt).terms.firstCommitment.units![0].assetId,
		'hex'
	);

/** The two key sets share none: this fails to compile otherwise. */
type Disjoint<A, B> = [keyof A & keyof B] extends [never] ? true : false;
const disjoint: Disjoint<ConversionEraFunding, FinalOpeningFunding> = true;

describe('the conversion era rules that read no world (#2151 T5b1)', function () {
	this.timeout(60000);

	it('ER4: SCAN: only the era module and the profile view call readAssetEra, only the era module calls openingEra, only the era module builds a conversion era or reads the head for one, and the payments read unreadable only in their helper, the listing row and the two conversion ledger readers', () => {
		expect(disjoint).to.equal(true);
		const dir = path.join(__dirname, '..', 'src');
		const source = (file: string): string =>
			fs.readFileSync(path.join(dir, file), 'utf8');
		const callers = (pattern: RegExp): string[] =>
			fs
				.readdirSync(dir)
				.sort()
				.filter((file) => pattern.test(source(file)));
		expect(callers(/\breadAssetEra\(/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-profile-view.ts'
		]);
		// The conversion's ledger reads the current era (#2151 T5b4c).
		expect(callers(/\bopeningEra\(/)).to.deep.equal(['lightning-asset-era.ts']);
		expect(callers(/\bconversionEraOf\(/)).to.deep.equal([
			'lightning-asset-era.ts'
		]);
		// A conversion era's own splice head (#2151 T5b4a): its key is built
		// and read in the era module alone, and the update state reads it
		// through the era module's reader.
		expect(callers(/era-active\//)).to.deep.equal(['lightning-asset-era.ts']);
		// The adoption writes and marks the era's own head (#2151 T5b4b), and
		// the splice files that read the era's head read it there.
		expect(callers(/\beraSpliceHeadKey\(/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-dual-splice-adoption.ts'
		]);
		// The conversion's parent picks its source by the era's head, and its
		// exit members check the seed's delayed keys only with none (#2151
		// T5b4c).
		expect(callers(/\beraSpliceHead\(/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-conversion-exits.ts',
			'lightning-conversion-plan.ts',
			'lightning-dual-splice-adoption.ts',
			'lightning-dual-splice-generation.ts',
			'lightning-dual-splice-proposal.ts',
			'lightning-dual-update-state.ts'
		]);
		// The head's readers: its store, its writers (confirm and retract, the
		// revert's mark) and the era module.
		expect(callers(/\breadConversionEra\(/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-conversion-lock.ts',
			'lightning-conversion-revert.ts',
			'lightning-dual-conversion-store.ts'
		]);
		expect(callers(/\bconversionEraKey\(/)).to.deep.equal([
			'lightning-conversion-lock.ts',
			'lightning-conversion-revert.ts',
			'lightning-dual-conversion-store.ts'
		]);
		// The gate is gone (#2151 T5b4c): every splice site's entry is the
		// splice era, and so is the conversion's parent and its exit members'
		// seed check, and the update state reads the payment era (#2151 T5b3).
		// A close is refused for what a splice is: a hold, or a seed the engine
		// and the ledger read apart (#202 TC3).
		expect(callers(/\bassetEra\(/)).to.deep.equal([]);
		expect(callers(/\bspliceEra\(/)).to.deep.equal([
			'lightning-conversion-exits.ts',
			'lightning-conversion-plan.ts',
			'lightning-dual-close.ts',
			'lightning-dual-splice-adoption.ts',
			'lightning-dual-splice-exits.ts',
			'lightning-dual-splice-generation.ts',
			'lightning-dual-splice-live-exits.ts',
			'lightning-dual-splice-parent.ts',
			'lightning-dual-splice-proposal.ts'
		]);
		const reads = (file: string): string[] =>
			source(file)
				.split('\n')
				.filter((line) => line.includes('.unreadable'))
				.map((line) => line.trim());
		expect(reads('lightning-payments.ts')).to.deep.equal([
			'!!view && !view.unreadable && !view.held;',
			'if (view && !view.unreadable)',
			'if (!view || view.unreadable)'
		]);
		expect(reads('lightning-service.ts')).to.deep.equal([
			'const view = read && !read.view.unreadable ? read.view : undefined;'
		]);
	});

	it("ER4: the one era head read each hot path adds, beside the opening rows it read before and the hold scan's one listing: readProfileChannel, updateFunding, and checkCurrent once a call, which signSpliceFunding makes twice", async () => {
		const id = Buffer.alloc(32, 0x37);
		const counted = storeOf({});
		profileStore(counted.store, {
			channelId: id,
			initiator: true,
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }]
		});
		const kinds = (): Record<string, number> => {
			const out: Record<string, number> = {};
			for (const key of counted.keys) {
				const kind = /^dual-opening\/v1\/([a-z]+)\//.exec(key)?.[1];
				if (kind) out[kind] = (out[kind] ?? 0) + 1;
				if (key.startsWith(NS + 'era/')) out.era = (out.era ?? 0) + 1;
			}
			// The scan of the holds no head names (#2151 T5b3): one key listing
			// of the attempts a call, whose rows this opening has none of.
			for (const prefix of counted.lists)
				if (prefix === NS + 'attempt/') out.attempts = (out.attempts ?? 0) + 1;
			return out;
		};
		counted.reset();
		readProfileChannel(counted.store, id, []);
		expect(kinds()).to.deep.equal({
			era: 1,
			channel: 1,
			local: 1,
			paired: 1,
			final: 1,
			attempts: 1
		});
		counted.reset();
		expect(
			syncOutcome(() =>
				updateFunding(counted.store, {
					channelId: hex(id),
					digest: Buffer.alloc(32, 1),
					stateNumber: 1n,
					localIsInitiator: true,
					members: []
				} as unknown as UpdateRound)
			)
		).to.deep.equal(
			throws('Update must cover every enforceable funding output')
		);
		expect(kinds()).to.deep.equal({
			era: 1,
			channel: 1,
			local: 1,
			paired: 1,
			final: 1,
			attempts: 1
		});
		const opened = await openingFixture();
		const device = await opened.device(0, 4);
		const rows = rowsOf(device.store);
		const each = storeOf(rows);
		const parent: WalletSpliceParentView = {
			oldOutpoint: device.query.oldOutpoint,
			stateNumber: 0n,
			walletGeneration: 4
		};
		const ctx: WalletSpliceContext = {
			...device.query,
			...parent,
			attempt: Buffer.alloc(32, 71),
			isInitiator: true,
			currentParent: (): WalletSpliceParentView => parent
		};
		each.reset();
		expect(checkCurrent(each.store, ctx)).to.equal('initiator');
		expect(checkCurrent(each.store, ctx)).to.equal('initiator');
		expect(
			each.keys.filter((key) => key.startsWith(NS + 'era/'))
		).to.deep.equal([
			eraKey(device.query.channelId),
			eraKey(device.query.channelId)
		]);
	});

	it('ET: the hook a host hands the engine with the opt-in still carries all fifteen conversion members, so the host is complete', function () {
		const restore = withAssetEngine();
		try {
			const surfaces = (
				native.channel as {
					AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
				}
			).AUXILIARY_CHANNELS_API?.surfaces;
			if (
				!engineStatesItsOwnContract() ||
				!surfaces?.includes('assetConversion:v1')
			)
				return this.skip();
			const hook = createAssetLightningHost({
				store: lightningStore(fakeBackend(), 'tap/ln/'),
				hrp: 'taprt',
				dualFunding: {
					contribution: (): bigint => 50_000n,
					selectContribution: async (): Promise<{
						assets: [];
						maximumFeeSats: bigint;
					}> => ({ assets: [], maximumFeeSats: 700n }),
					selectSplice: async (): Promise<never> => {
						throw Error('No fixture spend');
					},
					assetSpliceRecovery: true,
					assetConversion: {}
				}
			}).attachment.auxiliaryChannels.dualFunding!;
			const conversionMembers = Object.keys(hook).filter(
				(k) =>
					/onversion/.test(k) &&
					typeof (hook as unknown as Record<string, unknown>)[k] === 'function'
			);
			expect(conversionMembers).to.have.length(15);
			expect(internals()?.completeAssetConversionHost?.(hook)).to.equal(true);
		} finally {
			restore();
		}
	});
});
