import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { createHash } from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import {
	initEccLib,
	payments as bitcoinPayments,
	script as bitcoinScript,
	Transaction
} from 'bitcoinjs-lib';
import {
	encoding,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tapscript,
	type TapError
} from 'ts-tap';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { lightningStore } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import {
	assetLightningBackup,
	restoreAssetLightningBackup,
	type AssetLightningBackup
} from '../src/lightning-backup';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import * as dualBackup from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	ownedScript,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import * as payoutHistory from '../src/lightning-dual-payout-history';
import { payoutReceiptBytes } from '../src/lightning-dual-payout-receipt';
import {
	loadWalletUpdateReceipt,
	type UpdateReceipt
} from '../src/lightning-dual-update';
import type {
	UpdateHolder,
	UpdateRound
} from '../src/lightning-dual-update-types';
import type {
	ConversionChannelInfo,
	IAssetConversionExitReceipt,
	IAssetConversionHostExitViews,
	IAssetConversionTermsContext,
	IAssetExitBranch,
	IAssetNode,
	IAssetOpenContext,
	IAssetOpeningHtlcPayout,
	IAssetOpeningPayout,
	IConversionStartResult,
	IOpeningCandidate,
	ITaprootLeafSpend,
	WalletFundingHop
} from '../src/lightning-engine';
import { scripts } from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';
import {
	CHANNEL,
	conversionAccepted,
	facts,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import {
	apaWorld,
	attemptKey,
	childFunding,
	copyJson,
	type Era,
	type EraFunding,
	giver,
	htlcOf,
	addOf,
	IDS,
	issuanceOf,
	type Logical,
	nextAttempt,
	nextTag,
	observed,
	opened,
	outcome,
	type Outcome,
	paidRounds,
	partOf,
	partsOf,
	type Ran,
	recordFunding,
	revocable,
	roundParent,
	type Rows,
	rowsOf,
	runEraRound,
	type Seat,
	seedDigest,
	seedParent,
	seedParents,
	sha,
	type Spliced,
	spliceOf,
	spliceOut,
	storeOf,
	syncOutcome,
	taker,
	throws,
	without,
	world
} from './lightning-conversion-era-world';
import {
	confirmation,
	ctxOf,
	lockIn,
	staged,
	type Party
} from './lightning-conversion-staging';
import { ownedRowsOf } from './lightning-conversion-owned-row';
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
import {
	base,
	bp,
	point as updatePoint
} from './lightning-dual-update-fixture';
import { internals } from './lightning-engine-internals';
import {
	fakeBackend,
	innards,
	KEY,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';

// The views and claims build taproot outputs: this bitcoinjs-lib needs its
// curve when the file runs alone.
initEccLib(ecc);

/*
 * A wallet restored from a backup claims a converted channel's force-close
 * outputs by era (#2151 T7a, contract v1.1 section 7). The worlds are
 * T5b4b's era worlds (T4a2's chain staging confirmed to an asset, a
 * channel opened plain, in both role worlds, at a seed of 0 and of 4),
 * their real splices and rounds, and T5b4b's asset, plain, asset stand-in
 * (`apaWorld`: era 2 a real conversion, eras 0 and 1 planted beneath it).
 * Each restored host is a fresh store restored from the original device's
 * own `assetLightningBackup` with `assetConversion`, its ring a fresh one of
 * the device's seed at the device's own count of family 212 keys (S6), and
 * it takes the claim contexts the original device's claim tests hand it:
 * (i) and (ii) at the seed as the claims test builds them, a round's as the
 * payments test does, a child's as the era splices test does, and the
 * HTLC claims as the payments test's end to end case. Both claims are
 * signed, gated and imported, and compared byte for byte.
 */

const PREFIX = 'tap/recovery/v1/conversion-locator/';
const OPENING_PREFIX = 'tap/recovery/v1/dual-opening/';
const RESTORED = 'tap/channel/v1/restored';
const POINTER = 'dual-opening/v1/channel/';
const payoutKey = (channelId: string, parent: string, index: number): string =>
	'dual-opening/payout/' + channelId + '/' + parent + '/' + index;

/** The texts these cases pin, each the host's own. */
const T = {
	reader: 'Invalid conversion payout locator',
	option:
		'ERR_BEIGNET_LN_INVALID the backup holds a converted channel: restore it with the assetConversion option',
	invalidRow:
		'ERR_BEIGNET_LN_INVALID the backup holds an invalid conversion payout locator',
	invalidOpening:
		'ERR_BEIGNET_LN_INVALID the backup holds an invalid dual funding payout locator',
	twoFunding:
		'ERR_BEIGNET_LN_INVALID the backup holds two payout locators of one funding',
	notBackup: 'ERR_BEIGNET_LN_INVALID this is not a backup of asset channels',
	carry:
		'ERR_BEIGNET_LN_INVALID the backup holds a row that a backup may not carry',
	twice: 'ERR_BEIGNET_LN_INVALID the backup holds a row twice',
	convert:
		'ERR_BEIGNET_LN_RECOVERY A restored payout wallet cannot convert a channel',
	open: 'ERR_BEIGNET_LN_RECOVERY A restored payout wallet cannot open a channel',
	funding:
		'ERR_BEIGNET_LN_RECOVERY A restored payout locator cannot confirm or adopt channel funding',
	lockFunding:
		'ERR_BEIGNET_LN_CONVERSION_REFUSED A restored payout locator cannot confirm or adopt channel funding',
	unrecognized: 'Unrecognized recovery opening or payout locator',
	asset: 'Payout asset key belongs to a different wallet',
	htlcWallet: 'Unknown original HTLC recovery wallet',
	device: 'Terminal payout receipt belongs to a different device',
	history: 'Incomplete payout or funding history for this opening',
	path: 'Terminal payout differs from its authenticated channel funding path',
	lineage: 'Invalid virtual payout authorization or funding scope',
	unreadableRecord: 'Unreadable asset conversion record',
	unreadableEra: 'Unreadable asset conversion era',
	missing: 'Missing original asset channel record',
	evidence: 'Incomplete dual funding recovery evidence',
	conflict: 'Conflicting dual funding recovery locators',
	locator: 'Missing an enrolled terminal payout locator',
	noDevice: 'Missing original update payout device',
	noOwner: 'Missing original splice payout owner'
};

/** The restore file's own take of the shared attempt list, bounded as the second conversions' bytes are. */
const OWN = 14;
let taken = 0;
const take = (): void => {
	if (taken++ >= OWN) throw Error('no restore attempt byte left');
};
const eraWorld = (w: 1 | 2, N: '0' | '4'): Promise<Era> => {
	take();
	return world(w, N);
};
/** Each staging once a process, shared by the cases that read it. */
const cache = new Map<string, Promise<unknown>>();
const once = <V>(key: string, make: () => Promise<V>): Promise<V> => {
	if (!cache.has(key)) cache.set(key, make());
	return cache.get(key) as Promise<V>;
};
/** The era world of a seed's claims, rounds and child above the seed. */
const eraX = (w: 1 | 2, N: '0' | '4'): Promise<Era> =>
	once(`x ${w} ${N}`, () => eraWorld(w, N));
/** The era world of a child adopted at the seed, its splice mined and adopted. */
const eraY = (w: 1 | 2, N: '0' | '4'): Promise<{ era: Era; out: Spliced }> =>
	once(`y ${w} ${N}`, async () => {
		const era = await eraWorld(w, N);
		const out = await spliceOf(era, {
			tag: nextTag(),
			initiator: w - 1,
			select: spliceOut(era),
			stateNumber: era.N,
			priorDigest: seedDigest(era),
			parents: seedParents(era),
			until: 'adopted'
		});
		return { era, out };
	});
/** T5b4b's asset, plain, asset stand-in: two bytes of the list. */
const apa = (): ReturnType<typeof apaWorld> =>
	once('apa', () => {
		take();
		take();
		return apaWorld();
	});
/** Each era world's round above the seed, as RC1 ran it, for the refusals that read it. */
const rc1 = new Map<Era, Rounds & { lineage: WalletFundingHop[] }>();
const WORLDS = [
	[1, '0'],
	[1, '4'],
	[2, '0'],
	[2, '4']
] as const;

/** A store's rows, every one, by key. */
const allRows = (store: lightning.LightningStore): Rows =>
	store.transaction((tx) =>
		Object.fromEntries(
			tx.keys('').map((key): [string, string] => [key, tx.get(key)!])
		)
	);
const rowAt = (store: lightning.LightningStore, key: string): string =>
	store.transaction((tx) => tx.get(key))!;
const emptyStore = (): lightning.LightningStore =>
	lightningStore(fakeBackend());
/** The rows of a backup under the conversion locator scope. */
const eraRows = (
	backup: AssetLightningBackup
): { key: string; value: string }[] =>
	backup.rows.filter((row) => row.key.startsWith(PREFIX));

/**
 * The row the backup projects for seat `s`'s era, from its parts as their
 * writers wrote them (an independent derivation of the projection): this
 * side's payout from the plan, its peer's payout key by its splice role,
 * the era's own funding as the opening outpoint, generation 5, then the
 * kind, the final digest and the opener role, in that order.
 */
const expectedRow = (
	rows: Rows,
	attempt: string
): { key: string; value: string } => {
	const x = partsOf(rows, attempt);
	const plan = unpack<{ payout: tapgarden.KeyRecord }>(
		unbytes(rows[partOf(attempt, 'local')])
	);
	const mine = x.record.isInitiator ? 0 : 1;
	const { pubKey, family, index } = plan.payout;
	return {
		key: PREFIX + x.record.channelId + '/' + x.record.finalDigest,
		value: JSON.stringify({
			version: 1,
			channelId: x.record.channelId,
			walletGeneration: 5,
			peerPayoutKey: x.pair[1 - mine].payoutKey,
			openingOutpoint: x.outpoint,
			payout: { pubKey, family, index },
			kind: 'conversion',
			finalDigest: x.record.finalDigest,
			isOpener: x.record.isOpener
		})
	};
};
/** `claimEra`'s to-asset roots of `rows`, by the records and their `final` outpoints, as the claims read them. */
const claimRoots = (rows: Rows): string[] =>
	Object.keys(rows)
		.filter((key) => /^dual-conversion\/v1\/attempt\/[0-9a-f]{64}$/.test(key))
		.flatMap((key) => {
			const record = JSON.parse(rows[key]) as {
				attempt: string;
				channelId: string;
				direction: string;
				state: string;
				finalDigest?: string;
			};
			if (
				record.state === 'abandoned' ||
				record.finalDigest === undefined ||
				record.direction !== 'to-asset'
			)
				return [];
			const final = JSON.parse(rows[partOf(record.attempt, 'final')]) as {
				transaction: string;
				fundingIndex: number;
			};
			const at =
				Transaction.fromBuffer(unbytes(final.transaction)).getId() +
				':' +
				final.fundingIndex;
			const era = eras.claimEra(
				(k) => rows[k],
				(prefix) =>
					Object.keys(rows)
						.filter((k) => k.startsWith(prefix))
						.sort(),
				record.channelId,
				at
			);
			return era?.kind === 'conversion' ? [record.attempt] : [];
		});

/** A seat's ring and its count of family 212 keys. */
const ringOf = (s: Seat): TestKeys => s.p.s.wallet.keys as unknown as TestKeys;
const seedOf = (r: TestKeys): Buffer<ArrayBuffer> =>
	Buffer.from((r as unknown as { seed: Buffer }).seed);
const countOf = (r: TestKeys): number =>
	(r as unknown as { next: Map<number, number> }).next.get(212) ?? 0;
/** `r` advanced to `n` keys of family 212; never past them. */
const advance = async (r: TestKeys, n: number): Promise<void> => {
	expect(countOf(r), 'a ring never ahead of its original').to.be.at.most(n);
	while (countOf(r) < n) await r.deriveNextKey(212);
};
/** A payout key of `r` at `index` of family 212, as a key record. */
const keyAt = (r: TestKeys, index: number): tapgarden.KeyRecord => ({
	pubKey: hex(
		Buffer.from(ecc.pointFromScalar(r.priv({ family: 212, index }), true)!)
	),
	family: 212,
	index
});
/** A funding wallet's payout wallet with its timer stopped: the imports a case asks for are the only ones. */
const quiet = (w: DualFundingWallet): DualFundingWallet => {
	const payouts = (
		w as unknown as {
			payouts: { timer?: ReturnType<typeof setInterval> };
		}
	).payouts;
	clearInterval(payouts.timer);
	return w;
};
const policyOf = (): DualFundingPolicy =>
	({
		contribution: (): bigint => 50_000n,
		selectContribution: async (): Promise<never> => {
			throw Error('Unexpected opening');
		},
		selectSplice: async (): Promise<never> => {
			throw Error('Unexpected splice');
		}
	}) as unknown as DualFundingPolicy;

/** One device at a claim: its funding wallet, store and ring, and the imports its freighter took. */
interface Host {
	name: string;
	wallet: DualFundingWallet;
	store: lightning.LightningStore;
	ring: TestKeys;
	imports: unknown[];
	errors: unknown[];
}
/** An import as the freighter is handed it: the file and both keys. */
const recorder =
	(into: unknown[]) =>
	async (
		file: Buffer,
		k: { scriptKey: { pubKey: Buffer }; anchorKey: { pubKey: Buffer } }
	): Promise<object> => {
		into.push({
			file: hex(file),
			scriptKey: hex(k.scriptKey.pubKey),
			anchorKey: hex(k.anchorKey.pubKey)
		});
		return {};
	};
const originals = new WeakMap<Seat, Host>();
/** Seat `s`'s original device: its own funding wallet over its store and ring, its imports recorded. */
const originalOf = (s: Seat): Host => {
	const known = originals.get(s);
	if (known) return known;
	const host: Host = {
		name: s.name + ' original',
		wallet: quiet(s.wallet),
		store: s.store,
		ring: ringOf(s),
		imports: [],
		errors: s.errors
	};
	(s.p.s.wallet.freighter as unknown as Record<string, unknown>).importProof =
		recorder(host.imports);
	originals.set(s, host);
	return host;
};
/**
 * A host restored from `backup` (seat `s`'s own by default) into a fresh
 * store with `assetConversion`, behind `s`'s wallet with a fresh ring of
 * its seed at its own count (S6), its own freighter recording imports.
 */
const restoredOf = (
	s: Seat,
	backup: AssetLightningBackup = assetLightningBackup(s.store),
	name = s.name + ' restored'
): Host => {
	const store = emptyStore();
	restoreAssetLightningBackup(store, backup, {
		assetConversion: true,
		now: () => 1_000n
	});
	const ring = new TestKeys(seedOf(ringOf(s)));
	const imports: unknown[] = [];
	const errors: unknown[] = [];
	const party = s.p.s.wallet;
	const wallet = {
		...party,
		keys: ring,
		freighter: Object.assign(Object.create(party.freighter) as object, {
			importProof: recorder(imports)
		})
	} as unknown as AssetLightningWallet;
	const funding = quiet(
		new DualFundingWallet(wallet, store, policyOf(), {
			fetchProvenance: async (): Promise<never> => {
				throw Error('Unexpected external history');
			},
			onError: (error: unknown): void => {
				errors.push(error);
			}
		} as AssetLightningStartOptions)
	);
	opened.push(funding);
	return { name, wallet: funding, store, ring, imports, errors };
};
const restoredHosts = new WeakMap<Seat, Host>();
/** Seat `s`'s restored host, made once. */
const restoredHostOf = (s: Seat): Host => {
	const known = restoredHosts.get(s);
	if (known) return known;
	const host = restoredOf(s);
	restoredHosts.set(s, host);
	return host;
};

/** What `PayoutWallet.restoreOutputReceipt` was handed: the locator's funding and the flag, by call. */
const restores: { openingOutpoint: string; conversion: unknown }[] = [];
/** What `PayoutWallet.recoverHtlc` was handed: the owner and the flag, by call. */
const htlcs: { owner: unknown; conversion: unknown }[] = [];
/** What `PayoutWallet.recover` was handed, through a spy that answers null when `spying`. */
const recovers: {
	owner: unknown;
	funding: unknown;
	restoredOpening: unknown;
	conversion: unknown;
}[] = [];
let spying = false;
/** The conversion flag each `confirmedPayoutHistories` call was handed, by call. */
const descents: unknown[] = [];
const history = payoutHistory as unknown as Record<
	string,
	(...args: unknown[]) => Promise<unknown>
>;
const confirmedHistories = history.confirmedPayoutHistories;
const proto = PayoutWallet.prototype as unknown as Record<
	string,
	(...args: unknown[]) => Promise<unknown>
>;
const originalsOf = {
	restoreOutputReceipt: proto.restoreOutputReceipt,
	recoverHtlc: proto.recoverHtlc,
	recover: proto.recover
};
const spies = (): void => {
	history.confirmedPayoutHistories = function (
		this: unknown,
		...args: unknown[]
	): Promise<unknown> {
		descents.push(args[8]);
		return confirmedHistories.apply(this, args);
	};
	proto.restoreOutputReceipt = function (
		this: unknown,
		...args: unknown[]
	): Promise<unknown> {
		restores.push({
			openingOutpoint: (args[0] as { openingOutpoint: string }).openingOutpoint,
			conversion: args[5]
		});
		return originalsOf.restoreOutputReceipt.apply(this, args);
	};
	proto.recoverHtlc = function (
		this: unknown,
		...args: unknown[]
	): Promise<unknown> {
		htlcs.push({ owner: copyJson(args[1]), conversion: args[2] });
		return originalsOf.recoverHtlc.apply(this, args);
	};
	proto.recover = function (
		this: unknown,
		...args: unknown[]
	): Promise<unknown> {
		recovers.push({
			owner: copyJson(args[1]),
			funding: args[2] && copyJson(args[2]),
			restoredOpening: args[3],
			conversion: args[4]
		});
		return spying
			? Promise.resolve(null)
			: originalsOf.recover.apply(this, args);
	};
};
const unspy = (): void => {
	history.confirmedPayoutHistories = confirmedHistories;
	Object.assign(proto, originalsOf);
};
/** `run` with `recover` answering null after it records what a claim handed it. */
const spied = async <V>(run: () => Promise<V>): Promise<V> => {
	spying = true;
	try {
		return await run();
	} finally {
		spying = false;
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
/** The channel's opening candidate as the engine names it in every era's claim: the opening's, or a plain one this host never saw. */
const candidateOf = (s: Seat, rows: Rows): IOpeningCandidate => {
	if (rows[POINTER + s.channelId] === undefined)
		return {
			channelId: s.channelId,
			fundingTxHex: PLAIN_OPENING,
			fundingOutputIndex: 0,
			isInitiator: s.me === 0,
			minimumDepth: 3,
			inputs: []
		};
	const attempt = hex(
		unbytes(JSON.parse(rows[POINTER + s.channelId]) as string)
	);
	const final = unpack<{
		transaction: string;
		fundingIndex: number;
		minimumDepth: number;
	}>(unbytes(JSON.parse(rows['dual-opening/v1/final/' + attempt]) as string));
	return {
		channelId: s.channelId,
		fundingTxHex: hex(unbytes(final.transaction)),
		fundingOutputIndex: final.fundingIndex,
		isInitiator: s.me === 0,
		minimumDepth: final.minimumDepth,
		inputs: []
	};
};
/** The opening's funding of `rows`' channel. */
const openingAt = (rows: Rows, channelId: string): string => {
	const c = candidateOf({ channelId, me: 0 } as Seat, rows);
	return (
		Transaction.fromHex(c.fundingTxHex).getId() + ':' + c.fundingOutputIndex
	);
};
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
/** The era's record edge (AOV:447-456): from the conversion's parent to its own funding. */
const recordEdge = (s: Seat): WalletFundingHop => {
	const x = partsOf(rowsOf(s.store), s.attempt);
	return edge(
		x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
		x.outpoint,
		x.b.funding.fundingTxHex
	);
};
/** The engine's lineage of a claim on a child of the era (AOV:487-495, :704): the record edge, then the splice edges. */
const childLineage = (s: Seat, ...outs: Spliced[]): WalletFundingHop[] => {
	const lineage = [recordEdge(s)];
	for (const out of outs)
		lineage.push(
			edge(
				lineage[lineage.length - 1].fundingTxid +
					':' +
					lineage[lineage.length - 1].fundingOutputIndex,
				out.child[0].outpoint,
				out.candidate.toHex()
			)
		);
	return lineage;
};

type Holder = 'local' | 'remote';
/** The claim kinds of a device at a seed or a child: the taker its own balance outputs, the giver a penalty on the taker's commitment. */
const kindsOf = (
	s: Seat
): { holder: Holder; penalty: boolean; name: string }[] =>
	s.taker
		? [
				{ holder: 'local', penalty: false, name: 'holder local' },
				{ holder: 'remote', penalty: false, name: 'holder remote' }
			]
		: [{ holder: 'remote', penalty: true, name: 'a penalty' }];
/** Every kind a round makes at either device: each holder's own outputs, and a penalty on the peer's commitment. */
const roundKinds: { holder: Holder; penalty: boolean; name: string }[] = [
	{ holder: 'local', penalty: false, name: 'holder local' },
	{ holder: 'remote', penalty: false, name: 'holder remote' },
	{ holder: 'remote', penalty: true, name: 'a penalty' }
];
/**
 * The penalty's remedy key of seat `s` against its peer's commitment at
 * `state` over `funding`, from the update world's own secrets (BOLT 3, then
 * per funding, state and issuance), as the era splices test derives it.
 */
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
const signerOf = (
	remedy: ((assetId: string) => Buffer) | undefined
): Partial<IAssetOpeningPayout> =>
	remedy
		? {
				revocation: {
					signVirtual: (assetId: string, digest: Buffer): Buffer =>
						Buffer.from(ecc.signSchnorr(digest, remedy(assetId)))
				}
			}
		: {};

/**
 * A claim on seat `s`'s era at the seed as the claims test hands it
 * (AOV:436-458, :524-537): (i) as the splice candidate at the conversion's
 * digest and N, (ii) as the update at the seed, over the receipt's
 * candidate commitment of `holder`, with the one-edge lineage from the
 * conversion's parent; the revocation key the seed view's own, and a
 * penalty, on the peer's `to_local`, signed by its real remedy key.
 */
const seedClaim = (
	era: Era,
	s: Seat,
	shape: 'candidate' | 'seed',
	holder: Holder,
	penalty: boolean,
	over: Partial<IAssetOpeningPayout> = {}
): IAssetOpeningPayout => {
	const rows = rowsOf(s.store);
	const { b, exits } = partsOf(rows, s.attempt);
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
	const view = seedParent(era, s)[holder];
	return {
		walletGeneration: 5,
		fundingLineage: [recordEdge(s)],
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: exits.stateNumber,
			revocationPubkey: Buffer.from(view.keys.revocationPubkey)
		},
		...signerOf(
			penalty
				? remedyOf(s, view, era.N, b.fundingTxid + ':' + b.outputIndex)
				: undefined
		),
		...(shape === 'candidate'
			? {
					splice: {
						finalDigest: exits.finalDigest,
						stateNumber: exits.stateNumber,
						generation: 'candidate' as const,
						...member
					}
				}
			: {
					update: {
						roundDigest: 'ab'.repeat(32),
						stateNumber: exits.stateNumber,
						...member
					}
				}),
		candidate: candidateOf(s, rows),
		fundingProofs: unhex(b.fundingProofs),
		exitProofs: unhex(proofs),
		holder,
		parent: Transaction.fromHex(local ? b.localCommitment : b.remoteCommitment),
		outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)],
		...over
	};
};
/** A claim of shape (iii) on a real child's commitment of `holder` at its splice's state, as the era splices test hands it (AOV:588-618). */
const childClaim = (
	s: Seat,
	out: Spliced,
	lineage: WalletFundingHop[],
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
	return {
		walletGeneration: 5,
		fundingLineage: lineage,
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: String(state),
			revocationPubkey: Buffer.from(v.keys.revocationPubkey)
		},
		...signerOf(
			penalty
				? remedyOf(s, v, state, b.fundingTxid + ':' + b.outputIndex)
				: undefined
		),
		splice: {
			finalDigest: hex(out.finalDigest),
			stateNumber: String(state),
			generation: 'candidate' as const,
			...member
		},
		candidate: candidateOf(s, rowsOf(s.store)),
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
/** A round's secured receipt at seat `s`. */
const securedOf = (s: Seat, round: UpdateRound): UpdateReceipt =>
	loadWalletUpdateReceipt(
		s.store,
		s.channelId,
		hex(round.digest),
		String(round.stateNumber),
		round.members[0].outpoint
	);
/**
 * A claim on a round's commitment of `holder` as the payments test hands
 * it (AOV:524-537): the update at the round's digest and height over its
 * funding, from the secured receipt, with the era's lineage to that
 * funding; a penalty claims the peer's `to_local` with its real remedy.
 */
const roundClaim = (
	s: Seat,
	round: UpdateRound,
	lineage: WalletFundingHop[],
	holder: Holder,
	penalty: boolean
): IAssetOpeningPayout => {
	const receipt = securedOf(s, round);
	const local = holder === 'local';
	const proofs = local ? receipt.localProofs : receipt.remoteProofs;
	const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
	const mine = local || penalty ? decoded.localAssets : decoded.remoteAssets;
	const [fundingTxid, index] = receipt.outpoint.split(':');
	const member = { fundingTxid, fundingOutputIndex: Number(index) };
	const view = round.members[0][holder];
	return {
		walletGeneration: 5,
		fundingLineage: lineage,
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: String(round.stateNumber),
			revocationPubkey: Buffer.from(view.keys.revocationPubkey)
		},
		...signerOf(
			penalty
				? remedyOf(s, view, round.stateNumber, receipt.outpoint)
				: undefined
		),
		update: {
			roundDigest: hex(round.digest),
			stateNumber: String(round.stateNumber),
			...member
		},
		candidate: candidateOf(s, rowsOf(s.store)),
		fundingProofs: unbytes(receipt.fundingProofs),
		exitProofs: unhex(proofs),
		holder,
		parent: Transaction.fromHex(
			local ? receipt.localCommitment : receipt.remoteCommitment
		),
		outputIndex: mine[0].proof.inclusionProof.outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)]
	};
};

/** The transactions broadcast on each world's chain, once each. */
const broadcast = new WeakMap<object, Set<string>>();
/** `tx` on the era's chain, once, and its outputs unspent at seat `s`'s chain. */
const published = async (era: Era, s: Seat, tx: Transaction): Promise<void> => {
	const env = era.x.env;
	const seen = broadcast.get(env) ?? new Set<string>();
	broadcast.set(env, seen);
	if (!seen.has(tx.getId())) {
		seen.add(tx.getId());
		await env.wallet.broadcast(proof.decodeTx(tx.toBuffer()));
	}
	const chain = s.p.s.wallet.chain as unknown as {
		isAnchorUnspent(
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean>;
	};
	const before = chain.isAnchorUnspent.bind(chain);
	chain.isAnchorUnspent = async (op, script): Promise<boolean> =>
		op.hash.equals(tx.getHash())
			? !!tx.outs[op.index]?.script.equals(script)
			: before(op, script);
};
/** A seat's original and restored hosts. */
interface Pair {
	original: Host;
	restored: Host;
}
const pairOf = (s: Seat): Pair => ({
	original: originalOf(s),
	restored: restoredHostOf(s)
});
/**
 * Claim `make()` at both of seat `s`'s hosts, the restored ring first at
 * the original's count (S6): the same transaction, the same stored record,
 * the same rings after; then both gates answer the record's receipt, the
 * payout is mined, and both imports take it with the flag, writing the
 * same asset records and the same confirmed record.
 */
const compared = async (
	era: Era,
	s: Seat,
	make: () => IAssetOpeningPayout,
	name: string,
	funding: string
): Promise<Transaction> => {
	const { original, restored } = pairOf(s);
	const ctx = make();
	await published(era, s, ctx.parent);
	await advance(restored.ring, countOf(original.ring));
	const a = await original.wallet.recoverOutput(make());
	descents.length = 0;
	const b = await restored.wallet.recoverOutput(make());
	// The flag reaches the descent of the restored claim's histories, whose
	// first edge is the era's record edge (contract v1.1 section 3.3).
	expect(descents, name + ' descent flag').to.deep.equal([true]);
	expect(a, name + ' original').to.be.instanceOf(Transaction);
	expect(b?.toHex(), name + ' transaction').to.equal(a!.toHex());
	expect(countOf(restored.ring), name + ' rings').to.equal(
		countOf(original.ring)
	);
	const key = payoutKey(s.channelId, ctx.parent.getId(), ctx.outputIndex);
	expect(rowAt(restored.store, key), name + ' record').to.equal(
		rowAt(original.store, key)
	);
	await imported(
		era,
		s,
		ctx.parent.getId(),
		ctx.outputIndex,
		a!,
		name,
		funding
	);
	return a!;
};
/** Both gates, the payout mined, and both imports of seat `s`'s payout of `parent:index`, compared. */
const imported = async (
	era: Era,
	s: Seat,
	parent: string,
	index: number,
	payout: Transaction,
	name: string,
	funding: string
): Promise<void> => {
	const { original, restored } = pairOf(s);
	const key = payoutKey(s.channelId, parent, index);
	const record = JSON.parse(rowAt(original.store, key)) as PendingPayout;
	const receipt = payoutReceiptBytes(s.channelId, parent, index, record);
	for (const h of [original, restored])
		expect(
			h.wallet.outputRecoveryReceipt(s.channelId, parent, index, payout),
			name + ' gate ' + h.name
		).to.deep.equal(receipt);
	const sweep = proof.decodeTx(payout.toBuffer());
	await era.x.env.wallet.broadcast(sweep);
	await era.x.env.chain.waitForConfirmation(sweep, 1);
	const from = [original.imports.length, restored.imports.length];
	restores.length = 0;
	for (const h of [original, restored])
		await h.wallet.restoreOutputReceipt(
			s.channelId,
			parent,
			index,
			payout,
			Buffer.from(receipt)
		);
	expect(restores, name + ' import flag').to.deep.equal([
		{ openingOutpoint: funding, conversion: true },
		{ openingOutpoint: funding, conversion: true }
	]);
	const written = restored.imports.slice(from[1]);
	expect(written, name + ' imports').to.have.length.above(0);
	expect(written, name + ' imports').to.deep.equal(
		original.imports.slice(from[0])
	);
	const kept = JSON.parse(rowAt(restored.store, key)) as PendingPayout;
	expect(kept.confirmed, name + ' confirmed').to.not.equal(undefined);
	expect(rowAt(restored.store, key), name + ' confirmed record').to.equal(
		rowAt(original.store, key)
	);
};

/**
 * The era's payment rounds over `f`: A paid at N + 1 and fulfilled at
 * N + 2 (`paidRounds`), then B (the taker's) and C (the giver's) added at
 * the next height; with `after`, only that last round, over `after`'s
 * round, as over a child spliced at it.
 */
interface Rounds {
	f: EraFunding;
	B: Logical;
	C: Logical;
	last: Ran;
	state: bigint;
}
const roundsOf = async (
	era: Era,
	f: EraFunding,
	tag: string,
	after?: { state: bigint; digest: Buffer }
): Promise<Rounds> => {
	const assetId = hex(issuanceOf(era));
	const t = taker(era).me,
		g = 1 - t;
	const paid = after ?? (await paidRounds(era, f, tag));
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
	const state = paid.state + 1n;
	const last = await runEraRound(era, f, {
		state,
		digest: sha(`${tag} round ${state}`),
		priorDigest: paid.digest,
		changes: (me) => [addOf(B, me, assetId), addOf(C, me, assetId)],
		htlcs: (me) => [htlcOf(B, me, assetId), htlcOf(C, me, assetId)]
	});
	return { f, B, C, last, state };
};

/** One HTLC claim of the taker's, both stages, as the payments test's end to end case builds it. */
interface HtlcStep {
	name: string;
	/** The presigned second-level spend this stage answers. */
	child: Transaction;
	/** The first stage: the second-level timeout or success. */
	first(): IAssetOpeningHtlcPayout;
	/** The second stage: the child's delayed output, once the child is mined. */
	second(): IAssetOpeningHtlcPayout;
}
/** The taker's HTLC claims of `r`'s last round over a chain stand-in that holds its local commitment, and each host over that stand-in. */
interface HtlcFlow {
	steps: HtlcStep[];
	over(h: Host): DualFundingWallet;
	/** `tx` mined on the era's chain at `depth` and confirmed on the stand-in. */
	mined(tx: Transaction, depth?: number): Promise<void>;
}
const flows = new WeakMap<Rounds, HtlcFlow>();
/**
 * The taker's two HTLC claims on its local commitment of `r`'s last round,
 * as the payments test's end to end case builds them: its offered B
 * through the presigned second-level timeout and its received C through
 * the second-level success, each then the child's delayed output, with
 * the lineage `lineage` and the commitment's funding `r.f`.
 */
const htlcFlow = async (
	era: Era,
	r: Rounds,
	lineage: WalletFundingHop[]
): Promise<HtlcFlow> => {
	const known = flows.get(r);
	if (known) return known;
	const s = taker(era);
	const round = r.last.rounds[s.me];
	const member = round.members[0];
	const holder = member.local,
		keys = holder.keys;
	const commitment = Transaction.fromHex(r.last.exact[s.me].local.toHex());
	const evidence = r.last.evidence[s.me].local;
	const env = era.x.env;
	const seen = broadcast.get(env) ?? new Set<string>();
	broadcast.set(env, seen);
	if (!seen.has(commitment.getId())) {
		seen.add(commitment.getId());
		await env.wallet.broadcast(proof.decodeTx(commitment.toBuffer()));
	}
	await env.chain.waitForConfirmation(proof.decodeTx(commitment.toBuffer()));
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
	expect(Buffer.from(ecc.pointFromScalar(signer, true)!)).to.deep.equal(
		keys.localHtlcPubkey
	);
	const leafHash = (leaf: ITaprootLeafSpend): Buffer =>
		tapscript.tapLeafHash(leaf.leafVersion, leaf.script);
	const [txid, outputIndex] = r.f.outpoint.split(':');
	const confirmed = new Set<string>([commitment.getId()]);
	const spent: Transaction[] = [commitment];
	const party = s.p.s.wallet;
	const chain = Object.assign(Object.create(party.chain) as object, {
		isAnchorUnspent: async (
			out: { hash: Buffer; index: number },
			pk: Buffer
		): Promise<boolean> =>
			spent.some(
				(tx) =>
					confirmed.has(tx.getId()) &&
					out.hash.equals(tx.getHash()) &&
					pk.equals(tx.outs[out.index]?.script ?? Buffer.alloc(0))
			),
		transactionStatus: async (id: Buffer): Promise<'confirmed' | 'absent'> =>
			confirmed.has(Buffer.from(id).reverse().toString('hex'))
				? 'confirmed'
				: 'absent'
	}) as unknown as AssetLightningWallet['chain'];
	const steps: HtlcStep[] = [];
	for (const offered of [true, false]) {
		const n = holder.htlcs.findIndex(
			(h) =>
				h.offeredBy === (offered ? 'local' : 'peer') && h.allocations.length > 0
		);
		const htlc = holder.htlcs[n],
			output = holder.htlcOutputs[n],
			index = output.outputIndex;
		const preimage = offered ? undefined : r.C.preimage;
		const saved = evidence.htlcs.find(
			(h) => h.offeredBy === htlc.offeredBy && h.id === htlc.id
		)!;
		const leaf = offered ? output.tree.timeout : output.tree.success;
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
		const digest = template.hashForWitnessV1(
			0,
			[first.output!],
			[commitment.outs[index].value],
			0x83,
			leafHash(leaf)
		);
		template.setWitness(0, [
			...[cosigner, signer].map((key) =>
				Buffer.concat([ecc.signSchnorr(digest, key), Buffer.of(0x83)])
			),
			...(preimage ? [preimage] : []),
			leaf.script,
			first.witness!.at(-1)!
		]);
		const child = template.clone();
		const sponsor = new Transaction();
		sponsor.addInput(Buffer.alloc(32, offered ? 34 : 35), 0);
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
		const delayed = new Transaction();
		delayed.version = 2;
		delayed.addInput(child.getHash(), 0, holder.toSelfDelay);
		delayed.addOutput(Buffer.of(0x51), Math.max(child.outs[0].value - 450, 0));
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
		const context = (): IAssetOpeningHtlcPayout => ({
			candidate: candidateOf(s, rowsOf(s.store)),
			walletGeneration: 5,
			fundingLineage: lineage.map((e) => ({ ...e })),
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
			kind: offered ? 'htlc_second_level_timeout' : 'htlc_second_level_success',
			htlc,
			keys,
			toSelfDelay: holder.toSelfDelay,
			childSignatureIndex: n,
			peerHtlcSignatures: evidence.htlcSignatures,
			fundingProofs: member.fundingProofs,
			exitProofs: evidence.proofs,
			secondLevelTemplate: template,
			transaction: child,
			...(preimage && { preimage }),
			signVirtual,
			signSweep(tx): Buffer[] {
				expect(tx.getId()).to.equal(child.getId());
				return child.ins[0].witness;
			}
		});
		steps.push({
			name: offered ? 'timeout' : 'success',
			child,
			first: context,
			second: (): IAssetOpeningHtlcPayout => ({
				...context(),
				kind: 'second_level_delayed',
				parent: child,
				outputIndex: 0,
				transaction: delayed,
				signSweep(tx): Buffer[] {
					const hash = tx.hashForWitnessV1(
						0,
						[child.outs[0].script],
						[child.outs[0].value],
						0,
						leafHash(second.delay)
					);
					return [
						Buffer.from(ecc.signSchnorr(hash, delayedKey)),
						second.delay.script,
						childAnchor.witness!.at(-1)!
					];
				}
			})
		});
	}
	// The offered HTLC's expiry, before its timeout can confirm.
	const expiry = holder.htlcs.find((h) => h.offeredBy === 'local')!.cltvExpiry;
	const tip = await env.chain.currentHeight();
	if (tip <= expiry) env.chain.mine(expiry - tip + 1);
	const flow: HtlcFlow = {
		steps,
		over: (h: Host): DualFundingWallet => {
			const wallet = (h.wallet as unknown as { wallet: AssetLightningWallet })
				.wallet;
			const w = quiet(
				new DualFundingWallet(
					{ ...wallet, chain },
					h.store,
					policyOf(),
					{} as AssetLightningStartOptions
				)
			);
			opened.push(w);
			return w;
		},
		mined: async (tx: Transaction, depth = 1): Promise<void> => {
			if (!confirmed.has(tx.getId())) {
				const m = proof.decodeTx(tx.toBuffer());
				await env.wallet.broadcast(m);
				await env.chain.waitForConfirmation(m, depth);
				confirmed.add(tx.getId());
				spent.push(tx);
			}
		}
	};
	flows.set(r, flow);
	return flow;
};
/**
 * Both of the taker's HTLC claims of `r`, each stage at both hosts over
 * the flow's chain stand-in, the restored ring first at the original's
 * count (S6): the same presigned child, the same delayed payout and record,
 * the same rings after; then both gates, the payout mined, and both
 * imports with the flag, writing the same asset records and confirmed record.
 */
const htlcCompared = async (
	era: Era,
	r: Rounds,
	lineage: WalletFundingHop[],
	name: string
): Promise<number> => {
	const s = taker(era);
	const { original, restored } = pairOf(s);
	const flow = await htlcFlow(era, r, lineage);
	const hosts = [flow.over(original), flow.over(restored)];
	let claims = 0;
	for (const step of flow.steps) {
		const label = `${name} ${step.name}`;
		await advance(restored.ring, countOf(original.ring));
		htlcs.length = 0;
		const spends = [];
		for (const h of hosts) spends.push(await h.recoverHtlc(step.first()));
		expect(spends[0]?.toHex(), label).to.equal(step.child.toHex());
		expect(spends[1]?.toHex(), label).to.equal(step.child.toHex());
		expect(
			htlcs.map((x) => x.conversion),
			label + ' flag'
		).to.deep.equal([true, true]);
		await flow.mined(step.child, step.first().toSelfDelay);
		await advance(restored.ring, countOf(original.ring));
		const results = [];
		for (const h of hosts) results.push(await h.recoverHtlc(step.second()));
		expect(results[0], label).to.be.instanceOf(Transaction);
		expect(results[1]?.toHex(), label + ' delayed').to.equal(
			results[0]!.toHex()
		);
		expect(countOf(restored.ring), label + ' rings').to.equal(
			countOf(original.ring)
		);
		const key = payoutKey(s.channelId, step.child.getId(), 0);
		expect(rowAt(restored.store, key), label + ' record').to.equal(
			rowAt(original.store, key)
		);
		const record = JSON.parse(rowAt(original.store, key)) as PendingPayout;
		expect(record.fundingLineage, label).to.deep.equal(lineage);
		const receipt = payoutReceiptBytes(
			s.channelId,
			step.child.getId(),
			0,
			record
		);
		for (const h of hosts)
			expect(
				h.outputRecoveryReceipt(
					s.channelId,
					step.child.getId(),
					0,
					results[0]!
				),
				label + ' gate'
			).to.deep.equal(receipt);
		await flow.mined(results[0]!);
		const from = [original.imports.length, restored.imports.length];
		restores.length = 0;
		for (const h of hosts)
			await h.restoreOutputReceipt(
				s.channelId,
				step.child.getId(),
				0,
				results[0]!,
				Buffer.from(receipt)
			);
		expect(restores, label + ' import flag').to.deep.equal([
			{ openingOutpoint: recordAt(s), conversion: true },
			{ openingOutpoint: recordAt(s), conversion: true }
		]);
		const written = restored.imports.slice(from[1]);
		expect(written, label + ' imports').to.have.length.above(0);
		expect(written, label + ' imports').to.deep.equal(
			original.imports.slice(from[0])
		);
		expect(rowAt(restored.store, key), label + ' confirmed').to.equal(
			rowAt(original.store, key)
		);
		claims++;
	}
	return claims;
};
/** The era's own record funding. */
const recordAt = (s: Seat): string =>
	partsOf(rowsOf(s.store), s.attempt).outpoint;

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

describe('a restored wallet claims a converted channel by era (#2151 T7a)', function () {
	this.timeout(900000);
	before(function () {
		spies();
		if (!revocable()) return this.skip();
	});
	after(unspy);

	describe('RB1: the format', () => {
		it("the projection is one row per to-asset era root, row for row with claimEra over each world at a seed of 0 and of 4, a channel opened plain, and on asset, plain, asset era 2 only, each giver's owned row after the era rows (#2151 T7b); an asset opening converted to bitcoin backs up as version 1 with its opening row alone at the taker, and at the giver as version 2 with its withdrawal row", async () => {
			for (const [w, N] of WORLDS) {
				const era = await eraX(w, N);
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const backup = assetLightningBackup(s.store);
					// World 2's giver alone gains an owned row: its change (#2151 T7b).
					const owned = ownedRowsOf(rows);
					expect(owned.length, s.name).to.equal(w === 2 && !s.taker ? 1 : 0);
					// Opened plain: no opening row, one era row, version 2.
					expect(backup, s.name).to.deep.equal({
						version: 2,
						rows: [expectedRow(rows, s.attempt), ...owned]
					});
					expect(claimRoots(rows), s.name).to.deep.equal([s.attempt]);
					expect(eraRows(backup).map((r) => r.key)).to.deep.equal(
						claimRoots(rows).map((a) => expectedRow(rows, a).key)
					);
				}
			}
			const { era, planted } = await apa();
			let withdrawals = 0;
			for (const [n, s] of era.seats.entries()) {
				const rows = rowsOf(s.store);
				const backup = assetLightningBackup(s.store);
				const opening = backup.rows.filter((r) =>
					r.key.startsWith(OPENING_PREFIX)
				);
				expect(
					opening.map((r) => r.key),
					s.name
				).to.deep.equal([OPENING_PREFIX + s.channelId]);
				// The opening's, then era 2's: era 1 went to bitcoin and gives no
				// era row. At the seat of era 1's giver, its withdrawal row last
				// (#2151 T7b); era 2, world 1's, has no change.
				const owned = ownedRowsOf(rows);
				expect(owned, s.name).to.deep.equal(ownedRowsOf(planted[n]));
				expect(backup, s.name).to.deep.equal({
					version: 2,
					rows: [...opening, expectedRow(rows, s.attempt), ...owned]
				});
				expect(claimRoots(rows), s.name).to.deep.equal([s.attempt]);
				// Eras 0 and 1 alone: an asset opening converted to bitcoin, version
				// 1 at its taker, version 2 at its giver with the withdrawal row.
				const asset = assetLightningBackup(storeOf(planted[n]));
				expect(asset, s.name + ' to bitcoin').to.deep.equal(
					owned.length
						? { version: 2, rows: [...opening, ...owned] }
						: { version: 1, rows: opening }
				);
				withdrawals += owned.length;
			}
			// Exactly one seat, era 1's giver, gains it.
			expect(withdrawals).to.equal(1);
		});

		it("each field of the row is the era's, in the opening locator's order and then the kind, the final digest and the opener role; the reader gives the row back, and its prefix is exported", async () => {
			expect(dualBackup.conversionRecoveryPrefix).to.equal(PREFIX);
			for (const [w, N] of WORLDS) {
				const era = await eraX(w, N);
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const x = partsOf(rows, s.attempt);
					const [row] = eraRows(assetLightningBackup(s.store));
					const value = JSON.parse(row.value) as Record<string, unknown>;
					expect(Object.keys(value), s.name).to.deep.equal([
						'version',
						'channelId',
						'walletGeneration',
						'peerPayoutKey',
						'openingOutpoint',
						'payout',
						'kind',
						'finalDigest',
						'isOpener'
					]);
					const era2 = eras.claimEra(
						(k) => rows[k],
						(prefix) =>
							Object.keys(rows)
								.filter((k) => k.startsWith(prefix))
								.sort(),
						s.channelId,
						x.outpoint
					) as eras.ConversionEra;
					const pair = era2.participants()!;
					expect(value, s.name).to.deep.equal({
						version: 1,
						channelId: s.channelId,
						walletGeneration: 5,
						peerPayoutKey: pair[1 - s.me].payoutKey,
						openingOutpoint: era2.funding()!.outpoint,
						payout: {
							pubKey: era2.local()!.payout.pubKey,
							family: 212,
							index: era2.local()!.payout.index
						},
						kind: 'conversion',
						finalDigest: era2.finalDigest,
						isOpener: era2.isOpener
					});
					expect(era2.isOpener, s.name).to.equal(s.me === 0);
					expect(row.key, s.name).to.equal(
						PREFIX + s.channelId + '/' + x.record.finalDigest
					);
					expect(
						dualBackup.readConversionRecoveryLocator(
							s.channelId,
							x.record.finalDigest,
							row.value
						),
						s.name
					).to.deep.equal(value);
					expect(row.value.length, s.name).to.be.below(1024);
				}
			}
		});

		it('the strict reader refuses each field, a value over 1024 bytes, a key count of eight or ten, a value that is not an object, and JSON that does not parse, with its one text', async () => {
			const era = await eraX(1, '0');
			const s = era.seats[0];
			const [row] = eraRows(assetLightningBackup(s.store));
			const value = JSON.parse(row.value) as Record<string, unknown>;
			const digest = row.key.slice(PREFIX.length + 65);
			const read = (v: string, id = s.channelId, d = digest): Outcome =>
				syncOutcome(() => dualBackup.readConversionRecoveryLocator(id, d, v));
			expect(read(row.value)).to.deep.equal({ value });
			const payout = value.payout as Record<string, unknown>;
			const changed: [string, unknown][] = [
				['version', { ...value, version: 2 }],
				['channelId', { ...value, channelId: 'ab'.repeat(32) }],
				['walletGeneration 4', { ...value, walletGeneration: 4 }],
				['peerPayoutKey', { ...value, peerPayoutKey: '03' + 'ab'.repeat(32) }],
				[
					'peerPayoutKey the payout',
					{
						...value,
						peerPayoutKey: hex(
							ownedScript(payout as unknown as tapgarden.KeyRecord)
						)
					}
				],
				['openingOutpoint', { ...value, openingOutpoint: 'ab'.repeat(32) }],
				['payout family', { ...value, payout: { ...payout, family: 213 } }],
				['payout index', { ...value, payout: { ...payout, index: -1 } }],
				['payout key', { ...value, payout: { ...payout, pubKey: '04' } }],
				['kind', { ...value, kind: 'opening' }],
				['finalDigest', { ...value, finalDigest: 'ab'.repeat(32) }],
				['isOpener', { ...value, isOpener: 'true' }],
				['a tenth key', { ...value, joint: 'ab' }],
				[
					'eight keys',
					Object.fromEntries(
						Object.entries(value).filter(([k]) => k !== 'isOpener')
					)
				],
				['an array', [value]],
				['null', null],
				['a number', 1]
			];
			for (const [name, v] of changed)
				expect(read(JSON.stringify(v)), name).to.deep.equal(throws(T.reader));
			expect(
				read(row.value + ' '.repeat(1025 - row.value.length))
			).to.deep.equal(throws(T.reader));
			expect(
				read(row.value + ' '.repeat(1024 - row.value.length))
			).to.deep.equal({ value });
			expect(read('{')).to.deep.equal(throws(T.reader));
			expect(
				read(row.value, 'ab'.repeat(32)),
				'another key channel'
			).to.deep.equal(throws(T.reader));
			expect(read(row.value, s.channelId, 'ab'.repeat(32))).to.deep.equal(
				throws(T.reader)
			);
			expect(read(row.value, s.channelId, digest.toUpperCase())).to.deep.equal(
				throws(T.reader)
			);
		});

		it('never a backup that silently drops an era: two records on one output, a root whose plan, pair or final does not read, an unreadable record of any channel, a record that makes no era, and a to-asset record whose final outpoint is the opening funding each refuse it', async () => {
			const era = await eraX(2, '4');
			const s = era.seats[1];
			const rows = allRows(s.store);
			const backup = (r: Rows): Outcome =>
				syncOutcome(() => assetLightningBackup(storeOf(r)));
			// A second record on the same output: no writer's.
			const copy = 'c7'.repeat(32);
			const twin: Rows = { ...rows };
			for (const [key, value] of Object.entries(rows))
				if (
					key === attemptKey(s.attempt) ||
					key.startsWith(attemptKey(s.attempt) + '/')
				)
					twin[attemptKey(copy) + key.slice(attemptKey(s.attempt).length)] =
						key === attemptKey(s.attempt)
							? JSON.stringify({ ...JSON.parse(value), attempt: copy })
							: value;
			expect(backup(twin), 'two records').to.deep.equal(
				throws(T.unreadableEra)
			);
			for (const [part, text] of [
				['local', T.missing],
				['paired', T.missing],
				['final', T.evidence]
			] as const)
				expect(
					backup(without(rows, partOf(s.attempt, part))),
					part
				).to.deep.equal(throws(text));
			expect(
				backup({ ...rows, [partOf(s.attempt, 'final')]: '"no"' }),
				'a final that does not read'
			).to.deep.equal(throws(T.evidence));
			// Any record that does not read, of this channel or another.
			expect(
				backup({ ...rows, [attemptKey('c8'.repeat(32))]: '{' }),
				'an unreadable record'
			).to.deep.equal(throws(T.unreadableRecord));
			// A record that makes no era: its parent's state is not decimal.
			expect(
				backup({
					...rows,
					[attemptKey(s.attempt)]: JSON.stringify({
						...JSON.parse(rows[attemptKey(s.attempt)]),
						parent: {
							...JSON.parse(rows[attemptKey(s.attempt)]).parent,
							stateNumber: 'x'
						}
					})
				}),
				'no era'
			).to.deep.equal(throws(T.unreadableEra));
			// An abandoned record, a record with no final digest and a to-bitcoin one give no row, and no refusal.
			const record = JSON.parse(rows[attemptKey(s.attempt)]) as Record<
				string,
				unknown
			>;
			for (const [name, changed] of [
				['abandoned', { ...record, state: 'abandoned' }],
				['no final digest', { ...record, finalDigest: undefined }],
				['to bitcoin', { ...record, direction: 'to-bitcoin' }]
			] as const)
				expect(
					backup({ ...rows, [attemptKey(s.attempt)]: JSON.stringify(changed) }),
					name
				).to.deep.equal({ value: { version: 1, rows: [] } });
			// On asset, plain, asset, era 2's final moved onto the opening's funding: two locators of one funding.
			const a = await apa();
			const g = a.era.seats[0];
			const grows = allRows(g.store);
			const opening = openingAt(grows, g.channelId);
			const final = JSON.parse(grows[partOf(g.attempt, 'final')]) as Record<
				string,
				unknown
			>;
			const at = rowsOf(g.store)['dual-opening/v1/channel/' + g.channelId];
			const openingId = hex(unbytes(JSON.parse(at) as string));
			const openingFinal = unpack<{
				transaction: string;
				fundingIndex: number;
			}>(
				unbytes(
					JSON.parse(grows['dual-opening/v1/final/' + openingId]) as string
				)
			);
			expect(
				Transaction.fromBuffer(unbytes(openingFinal.transaction)).getId() +
					':' +
					openingFinal.fundingIndex
			).to.equal(opening);
			const moved = {
				...grows,
				[partOf(g.attempt, 'final')]: JSON.stringify({
					...final,
					transaction: openingFinal.transaction,
					fundingIndex: openingFinal.fundingIndex
				})
			};
			expect(backup(moved), 'onto the opening').to.deep.equal(
				throws(T.twoFunding)
			);
		});

		it('a carried row equal to the projected one is kept once, in the carried scopes; one that differs refuses; the carried rows come last in their scopes, and era rows are sorted by key', async () => {
			const era = await eraX(1, '4');
			const s = era.seats[0];
			const rows = allRows(s.store);
			const [row] = eraRows(assetLightningBackup(s.store));
			const carried = assetLightningBackup(
				storeOf({ ...rows, [row.key]: row.value })
			);
			expect(carried).to.deep.equal({ version: 2, rows: [row] });
			const other = JSON.stringify({
				...JSON.parse(row.value),
				isOpener: !JSON.parse(row.value).isOpener
			});
			expect(
				syncOutcome(() =>
					assetLightningBackup(storeOf({ ...rows, [row.key]: other }))
				)
			).to.deep.equal(throws(T.conflict));
			// Two devices' rows in one store: the era rows sorted by key, after the opening rows.
			const second = (await eraX(2, '0')).seats[1];
			const both = assetLightningBackup(
				storeOf({ ...rows, ...allRows(second.store) })
			);
			const keys = eraRows(both).map((r) => r.key);
			expect(keys).to.have.length(2);
			expect(keys).to.deep.equal([...keys].sort());
		});
	});

	describe('RB2: the restore', () => {
		it('version 2 restores only with the option, refused whole otherwise with nothing written; the shape and version come first, then the option, then each row', async () => {
			const era = await eraX(1, '0');
			const s = era.seats[1];
			const backup = assetLightningBackup(s.store);
			for (const options of [undefined, {}, { assetConversion: false }]) {
				const store = emptyStore();
				expect(
					syncOutcome(() =>
						restoreAssetLightningBackup(store, backup, options as never)
					),
					JSON.stringify(options)
				).to.deep.equal(throws(T.option));
				expect(allRows(store)).to.deep.equal({});
			}
			// The option's text whatever the rows hold.
			expect(
				syncOutcome(() =>
					restoreAssetLightningBackup(emptyStore(), {
						version: 2,
						rows: [{ key: 'funding/aa', value: '{}' }]
					})
				)
			).to.deep.equal(throws(T.option));
			for (const bad of [
				{ version: 3, rows: backup.rows },
				{ version: 0, rows: backup.rows },
				{ version: 2, rows: {} }
			])
				expect(
					syncOutcome(() =>
						restoreAssetLightningBackup(emptyStore(), bad as never, {
							assetConversion: true
						})
					)
				).to.deep.equal(throws(T.notBackup));
			const store = emptyStore();
			expect(
				restoreAssetLightningBackup(store, backup, {
					assetConversion: true,
					now: () => 7n
				})
			).to.equal(1);
			expect(allRows(store)).to.deep.equal({
				[backup.rows[0].key]: backup.rows[0].value,
				[RESTORED]: JSON.stringify({ version: 1, at: '7' })
			});
			// The round trip: a store restored from version 2 backs up equal to its source.
			expect(assetLightningBackup(store)).to.deep.equal(backup);
		});

		it('a version 1 holding an era row, a version 2 holding none, a row that does not read, a key and value that disagree, and two rows of one funding, an opening and an era or two eras, are each refused with their text, nothing written', async () => {
			const era = await eraX(2, '0');
			const s = era.seats[0];
			const backup = assetLightningBackup(s.store);
			const [row] = backup.rows;
			const value = JSON.parse(row.value) as Record<string, unknown>;
			const at = (b: unknown): Outcome => {
				const store = emptyStore();
				const out = syncOutcome(() =>
					restoreAssetLightningBackup(store, b as AssetLightningBackup, {
						assetConversion: true
					})
				);
				expect(allRows(store), JSON.stringify(out)).to.deep.equal({});
				return out;
			};
			expect(at({ version: 1, rows: [row] }), 'version 1').to.deep.equal(
				throws(T.carry)
			);
			expect(
				syncOutcome(() =>
					restoreAssetLightningBackup(emptyStore(), { version: 1, rows: [row] })
				),
				'version 1, no option'
			).to.deep.equal(throws(T.carry));
			expect(at({ version: 2, rows: [] }), 'no era row').to.deep.equal(
				throws(T.notBackup)
			);
			const a = await apa();
			const openingRow = assetLightningBackup(a.era.seats[0].store).rows[0];
			expect(
				at({ version: 2, rows: [openingRow] }),
				'an opening row only'
			).to.deep.equal(throws(T.notBackup));
			for (const [name, r] of [
				['not JSON', { ...row, value: '{' }],
				[
					'another kind',
					{ ...row, value: JSON.stringify({ ...value, kind: 'opening' }) }
				],
				[
					'another digest in the value',
					{
						...row,
						value: JSON.stringify({ ...value, finalDigest: 'ab'.repeat(32) })
					}
				],
				[
					'another digest in the key',
					{ ...row, key: PREFIX + s.channelId + '/' + 'ab'.repeat(32) }
				],
				[
					'another channel in the key',
					{
						...row,
						key: PREFIX + 'ab'.repeat(32) + row.key.slice(PREFIX.length + 64)
					}
				],
				['no digest in the key', { ...row, key: PREFIX + s.channelId }],
				[
					'an upper case key',
					{
						...row,
						key: row.key.toUpperCase().replace(PREFIX.toUpperCase(), PREFIX)
					}
				]
			] as const)
				expect(at({ version: 2, rows: [r] }), name).to.deep.equal(
					throws(T.invalidRow)
				);
			// Two eras of one funding: the row again under another digest.
			const twin = {
				key: PREFIX + s.channelId + '/' + 'ab'.repeat(32),
				value: JSON.stringify({ ...value, finalDigest: 'ab'.repeat(32) })
			};
			expect(at({ version: 2, rows: [row, twin] }), 'two eras').to.deep.equal(
				throws(T.twoFunding)
			);
			expect(at({ version: 2, rows: [row, row] }), 'twice').to.deep.equal(
				throws(T.twice)
			);
			// An opening and an era of one funding, on asset, plain, asset.
			const g = a.era.seats[0];
			const both = assetLightningBackup(g.store);
			const [, era2] = both.rows;
			const opening = JSON.parse(both.rows[0].value) as {
				openingOutpoint: string;
			};
			const onto = {
				...era2,
				value: JSON.stringify({
					...JSON.parse(era2.value),
					openingOutpoint: opening.openingOutpoint
				})
			};
			expect(
				at({ version: 2, rows: [both.rows[0], onto] }),
				'an opening and an era'
			).to.deep.equal(throws(T.twoFunding));
			expect(
				at({ version: 2, rows: [{ ...both.rows[0], value: '{}' }, era2] }),
				'an opening row that does not read'
			).to.deep.equal(throws(T.invalidOpening));
		});

		it('the empty store rule keeps the pre-start answers: an abandon told before the start, its rows kept beside the restored ones; any other row refuses, and the marker is written', async () => {
			const era = await eraX(1, '4');
			const s = era.seats[1];
			const backup = assetLightningBackup(s.store);
			const store = emptyStore();
			const host = new DualConversionHost(store, { feerateMarginPerKw: 250 });
			await host.abandonConversion(
				{
					channelId: 'cd'.repeat(32),
					peer: KEY.toString('hex'),
					attempt: Buffer.alloc(32, 0xa1),
					isInitiator: false,
					isOpener: true,
					parent: {
						txid: 'ef'.repeat(32),
						outputIndex: 0,
						stateNumber: '3',
						type: 'plain',
						channelType: '00'
					},
					direction: 'to-asset'
				},
				'before the start'
			);
			const answered = allRows(store);
			expect(Object.keys(answered)).to.have.length(2);
			expect(
				restoreAssetLightningBackup(store, backup, {
					assetConversion: true,
					now: () => 9n
				})
			).to.equal(1);
			expect(allRows(store)).to.deep.equal({
				...answered,
				[backup.rows[0].key]: backup.rows[0].value,
				[RESTORED]: JSON.stringify({ version: 1, at: '9' })
			});
			const full = emptyStore();
			full.transaction((tx) => tx.put('tap/channel/v1/last/x', '{}'));
			expect(
				syncOutcome(() =>
					restoreAssetLightningBackup(full, backup, { assetConversion: true })
				)
			).to.deep.equal(
				throws(
					'ERR_BEIGNET_LN_INVALID the store already holds Lightning rows: a backup goes into an empty one'
				)
			);
		});

		it("the backup checks its own rows before it returns, with its restore's texts, and a version 1 backup is never checked so", async () => {
			const era = await eraX(2, '4');
			const s = era.seats[0];
			const rows = allRows(s.store);
			const [row] = eraRows(assetLightningBackup(s.store));
			// A carried era row that does not read: the restore's text.
			expect(
				syncOutcome(() =>
					assetLightningBackup(
						storeOf({
							...without(rows, attemptKey(s.attempt)),
							[row.key]: '{}'
						})
					)
				)
			).to.deep.equal(throws(T.invalidRow));
			// A carried opening row that does not read: version 1 carries it as before.
			const opening = { key: OPENING_PREFIX + 'ab'.repeat(32), value: '{}' };
			expect(
				assetLightningBackup(
					storeOf({
						...without(rows, attemptKey(s.attempt)),
						[opening.key]: opening.value
					})
				)
			).to.deep.equal({ version: 1, rows: [opening] });
		});
	});

	describe('RB3: restored mode', () => {
		it('a store restored with era rows only is recovery only: propose is refused and contribution answers nothing; restoredStore and restoredFundingLocator read either kind of row, and nothing without the marker', async () => {
			const era = await eraX(1, '0');
			const s = era.seats[0];
			const h = restoredOf(s, assetLightningBackup(s.store), 'recovery only');
			expect(h.wallet.contribution(s.peer, true, 400_000n)).to.equal(undefined);
			const ctx = {
				walletGeneration: 5,
				isInitiator: true,
				peer: s.peer,
				channelId: Buffer.alloc(32, 18),
				attempt: Buffer.alloc(32, 19),
				open: { fundingSatoshis: 400000n }
			} as unknown as IAssetOpenContext;
			expect(
				await outcome((): Promise<unknown> => h.wallet.propose(ctx))
			).to.deep.equal(throws(T.open));
			expect(dualBackup.restoredStore(h.store)).to.equal(true);
			expect(dualBackup.restoredFundingLocator(h.store, s.channelId)).to.equal(
				true
			);
			expect(
				dualBackup.restoredFundingLocator(h.store, 'ab'.repeat(32))
			).to.equal(false);
			const unmarked = storeOf(without(allRows(h.store), RESTORED));
			expect(dualBackup.restoredStore(unmarked)).to.equal(false);
			expect(dualBackup.restoredFundingLocator(unmarked, s.channelId)).to.equal(
				false
			);
			// A store restored from a version 1 backup with no locator row is neither.
			const plain = emptyStore();
			restoreAssetLightningBackup(plain, { version: 1, rows: [] });
			expect(dualBackup.restoredStore(plain)).to.equal(false);
		});

		it("the splice funding members, the opening's confirm and retract, and the conversion's verify and confirm refuse with the restored funding text on a channel whose only locator is an era row", async () => {
			const { era, out } = await eraY(2, '0');
			for (const [i, s] of era.seats.entries()) {
				const h = restoredOf(s, assetLightningBackup(s.store), 'funding');
				const obs = out.observations[i];
				for (const [name, call] of [
					[
						'verify',
						(): Promise<unknown> =>
							h.wallet.verifySpliceFunding(observed(obs, 'verify'))
					],
					[
						'confirm',
						(): Promise<unknown> =>
							h.wallet.confirmSpliceFunding(observed(obs, 'adopt'))
					],
					[
						'retract',
						(): Promise<unknown> =>
							h.wallet.retractSpliceFunding(observed(obs, 'reconcile'))
					],
					[
						'the opening confirm',
						(): Promise<unknown> =>
							h.wallet.confirmFunding(
								candidateOf(s, rowsOf(s.store)),
								unbytes(partsOf(rowsOf(s.store), s.attempt).final.proofs)
							)
					],
					[
						'the opening retract',
						(): Promise<unknown> =>
							h.wallet.retractFunding(candidateOf(s, rowsOf(s.store)))
					]
				] as const)
					expect(await outcome(call), `${s.name} ${name}`).to.deep.equal(
						throws(T.funding)
					);
				const host = new DualConversionHost(h.store, {
					feerateMarginPerKw: 250
				});
				host.link({
					quotes: new lightning.QuoteBook(h.store, {
						now: (): bigint => 1_000n
					}),
					node: () =>
						({
							listChannels: (): unknown[] => [],
							getAuxiliaryChannelInfo: (): undefined => undefined
						}) as unknown as IAssetNode,
					now: () => 1_000n
				});
				await host.attach(s.p.s.wallet);
				const p = s.taker ? era.x.taker : era.x.giver;
				for (const [name, call] of [
					[
						'conversion verify',
						(): Promise<unknown> =>
							host.verifyConversionFunding(
								confirmation(era.x, p, lockIn('verify'))
							)
					],
					[
						'conversion confirm',
						(): Promise<unknown> =>
							host.confirmConversionFunding(
								confirmation(era.x, p, lockIn('adopt'))
							)
					]
				] as const)
					expect(await outcome(call), `${s.name} ${name}`).to.deep.equal(
						throws(T.lockFunding)
					);
			}
		});

		it("on a store restored with its era row, the conversion's retract is the mark only, quarantining nothing; on the device's own rows with the marker and its era row, the late settle skips with the part restored", async () => {
			const { era } = await eraY(2, '0');
			const x = era.x;
			const g = x.giver;
			const s = giver(era);
			const h = restoredOf(s, assetLightningBackup(s.store), 'retract');
			const host = new DualConversionHost(h.store, { feerateMarginPerKw: 250 });
			host.link({
				quotes: new lightning.QuoteBook(h.store, { now: (): bigint => 1_000n }),
				node: () =>
					({
						listChannels: (): unknown[] => [],
						getAuxiliaryChannelInfo: (): undefined => undefined
					}) as unknown as IAssetNode,
				now: () => 1_000n
			});
			await host.attach(g.s.wallet);
			const suspended = g.suspended.length;
			await host.retractConversionFunding(
				confirmation(x, g, lockIn('reconcile'))
			);
			expect(g.suspended.length, 'nothing quarantined').to.equal(suspended);
			expect(
				JSON.parse(rowAt(h.store, 'dual-conversion/v1/digest/' + x.digest))
			).to.deep.equal({
				version: 1,
				status: 'retracted',
				from: 'none',
				blockHash: x.block.hash,
				blockHeight: x.block.height,
				imports: [],
				spends: []
			});
			// The late settle: a conflict revert told and ended at both sides on a fresh world, the candidate buried, then the pass in restored mode.
			take();
			const w = await staged({
				toAsset: true,
				change: false,
				takerRole: 'opener',
				attempt: nextAttempt()
			});
			for (const p of [w.giver, w.taker]) {
				await p.s.host.revertConversionFunding({
					channelId: p.s.ctx.channelId,
					peer: p.s.ctx.peer,
					attempt: Buffer.from(w.w.attempt),
					cause: 'conflict',
					direction: 'to-asset',
					finalDigest: w.digest,
					fundingTxid: w.txid,
					fundingOutputIndex: w.index,
					conflictTxid: 'c0'.repeat(32),
					conflictHeight: w.block.height + 2,
					inputIndex: 0,
					localInput: p === w.giver
				});
				for (let i = 0; i < 3; i++) {
					await p.s.wallet.lock('wallet', async () => undefined);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			const depth = Math.max(w.depth, 6);
			const height = await w.env.chain.txBlockHeight(proof.txid(w.tx));
			const tip = await w.env.chain.currentHeight();
			if (tip - height + 1 < depth) w.env.chain.mine(height + depth - 1 - tip);
			for (const p of [w.giver, w.taker]) {
				const [r] = eraRows(assetLightningBackup(p.s.store));
				p.s.store.transaction((tx) => {
					tx.put(RESTORED, JSON.stringify({ version: 1, at: '1' }));
					tx.put(r.key, r.value);
				});
				p.s.errors.length = 0;
				await p.s.host.settlePass([p.s.ctx.channelId]);
				for (let i = 0; i < 3; i++) {
					await p.s.wallet.lock('wallet', async () => undefined);
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
				const revert = JSON.parse(
					p.s.conversionRows()['dual-conversion/v1/revert/' + w.digest]
				) as { settle?: unknown };
				expect(revert.settle, 'no settle in restored mode').to.equal(undefined);
				expect(
					p.s.errors.map(
						(e) =>
							((e as TapError).details as { part?: string } | undefined)?.part
					)
				).to.include('restored');
			}
		});

		it('conversionTerms and verifyConversionTerms refuse with the new text on a store restored with an opening row and with an era row, before any other check', async () => {
			const era = await eraX(1, '4');
			const { planted } = await apa();
			for (const [name, backup] of [
				['an era row', assetLightningBackup(era.seats[0].store)],
				['an opening row', assetLightningBackup(storeOf(planted[0]))]
			] as const) {
				const store = emptyStore();
				restoreAssetLightningBackup(store, backup, { assetConversion: true });
				const said: unknown[] = [];
				const host = new DualConversionHost(
					store,
					{ feerateMarginPerKw: 250 },
					(error) => said.push(error)
				);
				host.link({
					quotes: new lightning.QuoteBook(store, { now: (): bigint => 1_000n }),
					node: () =>
						({
							listChannels: (): unknown[] => [],
							getAuxiliaryChannelInfo: (): undefined => undefined
						}) as unknown as IAssetNode,
					now: () => 1_000n
				});
				await host.attach(era.x.taker.s.wallet);
				const ctx = era.x.taker.s
					.terms as unknown as IAssetConversionTermsContext;
				const { attempt: _attempt, ...ask } = ctx;
				expect(
					await outcome(() =>
						host.conversionTerms(ask, { reference: Buffer.alloc(32, 1) })
					),
					name
				).to.deep.equal(throws(T.convert));
				expect(host.takeKept(ctx.channelId), name).to.equal(
					'A restored payout wallet cannot convert a channel'
				);
				const terms = era.x.w.terms;
				const digest = conversionTermsDigest(JSON.stringify(terms));
				expect(
					await host.verifyConversionTerms(ctx, terms, digest),
					name
				).to.equal(false);
				expect(
					said.map((e) => [
						(e as TapError).code,
						(e as Error).message.replace(/^ERR_[A-Z_]+: /, ''),
						(e as Error & { cause?: TapError }).cause?.code
					]),
					name
				).to.deep.equal([
					[
						'ERR_BEIGNET_LN_CONVERSION_REFUSED',
						'A restored payout wallet cannot convert a channel',
						'ERR_BEIGNET_LN_RECOVERY'
					]
				]);
			}
		});

		describe('a start on a restored store', () => {
			let undo: () => void;
			const services: Started[] = [];
			beforeEach(() => {
				undo = withAssetEngine();
			});
			afterEach(() => {
				for (const made of services.splice(0)) made.service.close();
				undo();
			});
			it("to an asset fails with the new text under ConversionRefused, through the engine's decline; to bitcoin keeps its ledger text", async () => {
				const era = await eraX(1, '0');
				const [row] = eraRows(assetLightningBackup(era.seats[0].store));
				for (const toAsset of [true, false]) {
					const c = await converting(toAsset);
					services.push(c.made);
					c.made.store.transaction((tx) => {
						tx.put(RESTORED, JSON.stringify({ version: 1, at: '1' }));
						tx.put(row.key, row.value);
					});
					const quoteId = keptQuote(c, toAsset);
					c.engine = engineStarts(c, toAsset);
					expect(
						await startOutcome(() =>
							c.made.service.startConversion({
								channelId: Buffer.from(CHANNEL, 'hex'),
								quoteId
							})
						),
						toAsset ? 'to an asset' : 'to bitcoin'
					).to.equal(
						toAsset
							? 'ERR_BEIGNET_LN_CONVERSION_REFUSED A restored payout wallet cannot convert a channel'
							: "ERR_BEIGNET_LN_CONVERSION_REFUSED Asset conversion host ledger is not at the parent's state"
					);
				}
			});
		});
	});

	describe('RC1: restored claims by era', () => {
		for (const [w, N] of WORLDS)
			it(`world ${w} at a seed of ${N}: the seed, the candidate before the lock, a round above the seed, a child adopted above it and its own round's HTLC claims each way, and a child adopted at the seed, each claim and import the original device's byte for byte`, async () => {
				const era = await eraX(w, N);
				let n = 0;
				const record = recordAt(era.seats[0]);
				// The seed: (ii). Its commitment outputs are the candidate's, so
				// (i) claims them in its own era world below.
				for (const s of era.seats)
					for (const kind of kindsOf(s)) {
						await compared(
							era,
							s,
							() => seedClaim(era, s, 'seed', kind.holder, kind.penalty),
							`${s.name} the seed ${kind.name}`,
							record
						);
						n++;
					}
				// Rounds above the seed on the record funding: A paid, then
				// fulfilled, each holder's claims at the second.
				const f = recordFunding(era);
				const paid = await paidRounds(era, f, era.name + ' RC1');
				for (const s of era.seats)
					for (const kind of roundKinds) {
						await compared(
							era,
							s,
							() =>
								roundClaim(
									s,
									paid.last.rounds[s.me],
									[recordEdge(s)],
									kind.holder,
									kind.penalty
								),
							`${s.name} round ${paid.state} ${kind.name}`,
							record
						);
						n++;
					}
				// A child adopted above the seed, spliced over that round.
				const above = await spliceOf(era, {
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
				for (const s of era.seats)
					for (const kind of kindsOf(s)) {
						await compared(
							era,
							s,
							() =>
								childClaim(
									s,
									above,
									childLineage(s, above),
									kind.holder,
									kind.penalty
								),
							`${s.name} a child above the seed ${kind.name}`,
							record
						);
						n++;
					}
				// The child's own round, B and C pending: its HTLC claims each way.
				const r = await roundsOf(
					era,
					childFunding(era, above),
					era.name + ' RC1 child',
					paid
				);
				rc1.set(era, { ...r, lineage: childLineage(taker(era), above) });
				n += await htlcCompared(
					era,
					r,
					childLineage(taker(era), above),
					era.name + ' the child'
				);
				// The candidate before the lock (i), and a child adopted at the
				// seed, in its own era world.
				const y = await eraY(w, N);
				const yRecord = recordAt(y.era.seats[0]);
				for (const s of y.era.seats)
					for (const kind of kindsOf(s)) {
						await compared(
							y.era,
							s,
							() => seedClaim(y.era, s, 'candidate', kind.holder, kind.penalty),
							`${s.name} the candidate ${kind.name}`,
							yRecord
						);
						n++;
					}
				for (const s of y.era.seats)
					for (const kind of kindsOf(s)) {
						await compared(
							y.era,
							s,
							() =>
								childClaim(
									s,
									y.out,
									childLineage(s, y.out),
									kind.holder,
									kind.penalty
								),
							`${s.name} a child at the seed ${kind.name}`,
							yRecord
						);
						n++;
					}
				expect(n).to.equal(20);
			});

		it("era 2 of asset, plain, asset (the stand-in): its seed claims under the opening row and era 2's row, each the original device's byte for byte; its candidate's claims are E22's", async () => {
			const { era } = await apa();
			const record = recordAt(era.seats[0]);
			let n = 0;
			for (const s of era.seats)
				for (const kind of kindsOf(s)) {
					await compared(
						era,
						s,
						() => seedClaim(era, s, 'seed', kind.holder, kind.penalty),
						`${s.name} the seed ${kind.name}`,
						record
					);
					n++;
				}
			expect(n).to.equal(3);
		});
	});

	describe('RC2: wrong picks fail closed', () => {
		it("a row of another era on the claim's funding: the balance claims and the penalty refused by the payout key; an HTLC claim and the import answered, to this wallet's keys", async () => {
			const { era, out } = await eraY(1, '4');
			const record = recordAt(era.seats[0]);
			// The child's own rounds, its HTLCs for the claim each way.
			const r = await roundsOf(era, childFunding(era, out), era.name + ' RC2');
			for (const s of era.seats) {
				const backup = assetLightningBackup(s.store);
				const value = JSON.parse(
					backup.rows[0].value
				) as dualBackup.ConversionRecoveryLocator;
				// Another era's row: another of this wallet's payout keys, another peer's.
				const peer = [...Array(40).keys()]
					.map((i) => hex(pub(200 + i)))
					.find((k) => k.startsWith('02') && k !== value.peerPayoutKey)!;
				const h = restoredOf(
					s,
					{
						version: 2,
						rows: [
							{
								...backup.rows[0],
								value: JSON.stringify({
									...value,
									peerPayoutKey: peer,
									payout: keyAt(ringOf(s), value.payout.index + 7)
								})
							}
						]
					},
					s.name + ' another era'
				);
				for (const kind of kindsOf(s)) {
					const ctx = childClaim(
						s,
						out,
						childLineage(s, out),
						kind.holder,
						kind.penalty
					);
					await published(era, s, ctx.parent);
					expect(
						await outcome((): Promise<unknown> => h.wallet.recoverOutput(ctx)),
						`${s.name} ${kind.name}`
					).to.deep.equal(throws(T.asset));
				}
				// The import of a payout this device's own restored host claimed.
				const mine = restoredHostOf(s);
				const key = Object.keys(allRows(mine.store)).find(
					(k) =>
						k.startsWith('dual-opening/payout/') &&
						(JSON.parse(rowAt(mine.store, k)) as PendingPayout).confirmed
				)!;
				expect(key, s.name).to.be.a('string');
				const [, , channelId, parent, index] = key.split('/');
				const held = JSON.parse(rowAt(mine.store, key)) as PendingPayout;
				restores.length = 0;
				expect(
					await outcome(() =>
						h.wallet.restoreOutputReceipt(
							channelId,
							parent,
							Number(index),
							Transaction.fromHex(held.transaction),
							payoutReceiptBytes(channelId, parent, Number(index), held)
						)
					),
					s.name + ' import'
				).to.deep.equal({ value: undefined });
				expect(restores, s.name).to.deep.equal([
					{ openingOutpoint: record, conversion: true }
				]);
				if (!s.taker) continue;
				// The taker's HTLC timeout, both stages, answered to its own new keys.
				const flow = await htlcFlow(era, r, childLineage(s, out));
				const w = flow.over(h);
				const [step] = flow.steps;
				expect(
					(await w.recoverHtlc(step.first()))?.toHex(),
					s.name + ' HTLC'
				).to.equal(step.child.toHex());
				await flow.mined(step.child, step.first().toSelfDelay);
				const sweep = await w.recoverHtlc(step.second());
				expect(sweep, s.name + ' HTLC').to.be.instanceOf(Transaction);
				const kept = JSON.parse(
					rowAt(h.store, payoutKey(s.channelId, step.child.getId(), 0))
				) as PendingPayout;
				for (const k of [kept.script, kept.anchor])
					expect(
						await h.ring.isLocalKey(tapgarden.keyFromRecord(k) as never),
						s.name
					).to.equal(true);
			}
		});

		it("the row's opener role flipped is refused at recoverOutput and recoverHtlc with the candidate rule's text; another wallet's payout key at each member with its own text; and the restored lineage refusal, an empty lineage and one ending elsewhere", async () => {
			const era = await eraX(2, '4');
			const s = taker(era);
			const r = rc1.get(era)!;
			expect(r, 'RC1 ran the round').to.not.equal(undefined);
			const backup = assetLightningBackup(s.store);
			const value = JSON.parse(
				backup.rows[0].value
			) as dualBackup.ConversionRecoveryLocator;
			const withRow = (v: unknown): AssetLightningBackup => ({
				version: 2,
				rows: [{ ...backup.rows[0], value: JSON.stringify(v) }]
			});
			const flow = await htlcFlow(era, r, r.lineage);
			const [step] = flow.steps;
			const flipped = restoredOf(
				s,
				withRow({ ...value, isOpener: !value.isOpener }),
				'flipped'
			);
			const ctx = seedClaim(era, s, 'seed', 'local', false);
			await published(era, s, ctx.parent);
			expect(
				await outcome(() => flipped.wallet.recoverOutput(ctx)),
				'flipped claim'
			).to.deep.equal(throws(T.unrecognized));
			expect(
				await outcome(() => flow.over(flipped).recoverHtlc(step.first())),
				'flipped HTLC'
			).to.deep.equal(throws(T.unrecognized));
			// Another wallet's payout key.
			const other = restoredOf(
				s,
				withRow({
					...value,
					payout: keyAt(new TestKeys(Buffer.alloc(32, 0x5e)), 0)
				}),
				'another wallet'
			);
			expect(
				await outcome(() =>
					other.wallet.recoverOutput(seedClaim(era, s, 'seed', 'local', false))
				),
				'another wallet claim'
			).to.deep.equal(throws(T.unrecognized));
			expect(
				await outcome(() => flow.over(other).recoverHtlc(step.first())),
				'another wallet HTLC'
			).to.deep.equal(throws(T.htlcWallet));
			const mine = restoredHostOf(s);
			const key = Object.keys(allRows(mine.store)).find((k) =>
				k.startsWith('dual-opening/payout/')
			)!;
			const [, , channelId, parent, index] = key.split('/');
			const held = JSON.parse(rowAt(mine.store, key)) as PendingPayout;
			expect(
				await outcome(() =>
					other.wallet.restoreOutputReceipt(
						channelId,
						parent,
						Number(index),
						Transaction.fromHex(held.transaction),
						payoutReceiptBytes(channelId, parent, Number(index), held)
					)
				),
				'another wallet import'
			).to.deep.equal(throws(T.device));
			// The restored lineage refusal (S3), on the honest row.
			const honest = restoredOf(s, backup, 'lineage');
			const hop = recordEdge(s);
			for (const [name, lin] of [
				['empty', []],
				['undefined', undefined],
				[
					'ending elsewhere',
					[
						edge(
							hop.parentTxid + ':' + hop.parentOutputIndex,
							'bb'.repeat(32) + ':0',
							hop.fundingTxHex
						)
					]
				]
			] as const)
				expect(
					await outcome(() =>
						honest.wallet.recoverOutput(
							seedClaim(era, s, 'seed', 'local', false, {
								fundingLineage: lin as never
							})
						)
					),
					name
				).to.deep.equal(throws(T.lineage));
		});

		it("on asset, plain, asset another opening's candidate is refused by the candidate rule's opening check; a child's lineage whose first edge names no row falls to the opening row and is refused, at recoverOutput by the payout key, at recoverHtlc and the import by descent", async () => {
			const { era } = await apa();
			const s = taker(era);
			const backup = assetLightningBackup(s.store);
			expect(
				backup.rows.map((r) =>
					r.key.startsWith(OPENING_PREFIX)
						? 'opening'
						: r.key.startsWith(PREFIX)
							? 'era'
							: r.key
				)
			).to.deep.equal(['opening', 'era']);
			const h = restoredOf(s, backup, 'another opening');
			const elsewhere = {
				...candidateOf(s, rowsOf(s.store)),
				fundingTxHex: PLAIN_OPENING,
				fundingOutputIndex: 0
			};
			const ctx = seedClaim(era, s, 'seed', 'local', false, {
				candidate: elsewhere
			});
			await published(era, s, ctx.parent);
			expect(
				await outcome((): Promise<unknown> => h.wallet.recoverOutput(ctx)),
				'another opening'
			).to.deep.equal(throws(T.unrecognized));
			// A child of era 2 at its seed, then its own rounds.
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: era.N,
				priorDigest: seedDigest(era),
				parents: seedParents(era),
				until: 'adopted'
			});
			const r = await roundsOf(era, childFunding(era, out), era.name + ' RC2');
			const flow = await htlcFlow(era, r, childLineage(s, out));
			expect(
				await outcome(() =>
					flow
						.over(h)
						.recoverHtlc({ ...flow.steps[0].first(), candidate: elsewhere })
				),
				'another opening HTLC'
			).to.deep.equal(throws(T.unrecognized));
			// The stand-in's eras 0 and 1 are b1's devices': on a real asset,
			// plain, asset the opening's payout is this wallet's own, so the row
			// takes one of this wallet's keys, and only the asset key and the
			// descent decide.
			const opening = JSON.parse(
				backup.rows[0].value
			) as dualBackup.DualRecoveryLocator;
			const fell = restoredOf(
				s,
				{
					version: 2,
					rows: [
						{
							...backup.rows[0],
							value: JSON.stringify({ ...opening, payout: keyAt(ringOf(s), 0) })
						},
						backup.rows[1]
					]
				},
				'the opening row'
			);
			const nowhere = 'bb'.repeat(32) + ':0';
			const [hop] = childLineage(s, out);
			const tampered = [
				edge(
					hop.parentTxid + ':' + hop.parentOutputIndex,
					nowhere,
					hop.fundingTxHex
				),
				edge(nowhere, out.child[0].outpoint, out.candidate.toHex())
			];
			const child = childClaim(s, out, tampered, 'local', false);
			await published(era, s, child.parent);
			expect(
				await outcome(() => fell.wallet.recoverOutput(child)),
				'the opening row claim'
			).to.deep.equal(throws(T.asset));
			// The first edge alone picks: a later edge naming era 2's funding
			// does not, so this lineage falls to the opening row too.
			const record = recordAt(s);
			const later = [
				tampered[0],
				edge(nowhere, record, hop.fundingTxHex),
				edge(record, out.child[0].outpoint, out.candidate.toHex())
			];
			expect(
				await outcome(() =>
					fell.wallet.recoverOutput(childClaim(s, out, later, 'local', false))
				),
				'a later edge naming the era'
			).to.deep.equal(throws(T.asset));
			expect(
				await outcome(() =>
					flow
						.over(fell)
						.recoverHtlc({ ...flow.steps[0].first(), fundingLineage: tampered })
				),
				'the opening row HTLC'
			).to.deep.equal(throws(T.history));
			// The original device signs the tampered claim; its receipt then
			// reaches the restored host's import.
			const o = originalOf(s);
			const payout = await o.wallet.recoverOutput(
				childClaim(s, out, tampered, 'local', false)
			);
			expect(payout, 'the original signs it').to.be.instanceOf(Transaction);
			const key = payoutKey(
				s.channelId,
				child.parent.getId(),
				child.outputIndex
			);
			const held = JSON.parse(rowAt(o.store, key)) as PendingPayout;
			expect(held.fundingLineage).to.deep.equal(tampered);
			const sweep = proof.decodeTx(payout!.toBuffer());
			await era.x.env.wallet.broadcast(sweep);
			await era.x.env.chain.waitForConfirmation(sweep, 1);
			expect(
				await outcome(() =>
					fell.wallet.restoreOutputReceipt(
						s.channelId,
						child.parent.getId(),
						child.outputIndex,
						payout!,
						payoutReceiptBytes(
							s.channelId,
							child.parent.getId(),
							child.outputIndex,
							held
						)
					)
				),
				'the opening row import'
			).to.deep.equal(throws(T.path));
		});
	});

	describe('RC3: opening eras unchanged', () => {
		it("on asset, plain, asset restored, era 0's claims at its funding and on a child's lineage from it, and its HTLC claims, take the opening row with no flag, as a store restored from the backup of the same opening alone does (version 1, or at era 1's giver version 2 with its withdrawal row, #2151 T7b), a corrupt era row beside it included", async () => {
			const { era, planted } = await apa();
			for (const [n, s] of era.seats.entries()) {
				const rows = rowsOf(s.store);
				// The stand-in's opening payout is b1's devices' (RC2): one of this
				// wallet's keys in its place, in every backup alike.
				const adjust = (b: AssetLightningBackup): AssetLightningBackup => ({
					...b,
					rows: b.rows.map((r) =>
						r.key.startsWith(OPENING_PREFIX)
							? {
									...r,
									value: JSON.stringify({
										...JSON.parse(r.value),
										payout: keyAt(ringOf(s), 0)
									})
								}
							: r
					)
				});
				const v1 = adjust(assetLightningBackup(storeOf(planted[n])));
				const v2 = adjust(assetLightningBackup(s.store));
				// Era 1's giver's backup of eras 0 and 1 carries its withdrawal row
				// (#2151 T7b), so it is version 2 there.
				expect([v1.version, v2.version], s.name).to.deep.equal([
					ownedRowsOf(planted[n]).length ? 2 : 1,
					2
				]);
				const corrupt = restoredOf(s, v2, 'a corrupt era row');
				// A store fault after the restore: the restore refuses such a row.
				corrupt.store.transaction((tx) =>
					tx.put(
						v2.rows[1].key,
						v2.rows[1].value.replace('"kind":"conversion"', '"kind":"other"')
					)
				);
				const opening = openingAt(rows, s.channelId);
				const child = 'a3'.repeat(32) + ':1';
				const hosts = [
					restoredOf(s, v1, 'version 1'),
					restoredOf(s, v2, 'version 2'),
					corrupt
				];
				const answers: unknown[][] = [];
				for (const h of hosts) {
					const got: unknown[] = [];
					for (const lineage of [[], [edge(opening, child, PLAIN_OPENING)]]) {
						const seed = seedClaim(era, s, 'seed', 'local', false);
						const { update: _update, ...rest } = seed;
						const ctx: IAssetOpeningPayout = {
							...rest,
							fundingLineage: lineage,
							...(lineage.length && {
								splice: {
									finalDigest: 'e5'.repeat(32),
									stateNumber: '0',
									generation: 'candidate' as const,
									fundingTxid: child.split(':')[0],
									fundingOutputIndex: 1
								}
							})
						};
						recovers.length = 0;
						got.push(
							await spied(() =>
								outcome((): Promise<unknown> => h.wallet.recoverOutput(ctx))
							)
						);
						got.push(copyJson(recovers));
						htlcs.length = 0;
						const at = lineage.length ? child : opening;
						got.push(
							await outcome(() =>
								h.wallet.recoverHtlc({
									walletGeneration: 5,
									candidate: candidateOf(s, rows),
									fundingLineage: lineage,
									virtualPayout: {
										channelId: s.channelId,
										fundingTxid: at.split(':')[0],
										fundingOutputIndex: Number(at.split(':')[1]),
										stateNumber: '0',
										revocationPubkey: pub(53)
									},
									holder: 'local',
									kind: 'htlc_timeout'
								} as unknown as IAssetOpeningHtlcPayout)
							)
						);
						got.push(copyJson(htlcs));
					}
					answers.push(got);
				}
				expect(answers[1], s.name + ' version 2').to.deep.equal(answers[0]);
				expect(answers[2], s.name + ' a corrupt era row').to.deep.equal(
					answers[0]
				);
				// Each claim took the opening row, its outpoint and no flag.
				const row = JSON.parse(
					v1.rows[0].value
				) as dualBackup.DualRecoveryLocator;
				const [, atOpening, , htlcOpening, , atChild, , htlcChild] =
					answers[0] as {
						owner: unknown;
						restoredOpening?: unknown;
						conversion: unknown;
					}[][];
				for (const handed of [atOpening, atChild])
					expect(
						handed.map((x) => [x.owner, x.restoredOpening, x.conversion]),
						s.name
					).to.deep.equal([[row, row.openingOutpoint, false]]);
				for (const handed of [htlcOpening, htlcChild])
					expect(
						handed.map((x) => [x.owner, x.conversion]),
						s.name
					).to.deep.equal([[row, false]]);
			}
		});

		it("on asset, plain, asset restored, an opening row that does not read throws its reader's text at every claim of the channel, era 2's on its own row included, so the candidate rule's opening check is never skipped", async () => {
			const { era } = await apa();
			const s = taker(era);
			const backup = assetLightningBackup(s.store);
			const h = restoredOf(s, backup, 'a corrupt opening row');
			// A store fault after the restore, which refuses such a row: the pick
			// throws rather than skip the row the candidate rule binds (S4, S8).
			h.store.transaction((tx) => tx.put(backup.rows[0].key, '{}'));
			const seed = seedClaim(era, s, 'seed', 'local', false);
			await published(era, s, seed.parent);
			const { update: _update, ...rest } = seed;
			const claims: [string, IAssetOpeningPayout][] = [
				['era 2 at its seed, on its own row', seed],
				['era 0 at the opening funding', { ...rest, fundingLineage: [] }]
			];
			for (const [name, ctx] of claims)
				expect(
					await outcome(() => h.wallet.recoverOutput(ctx)),
					name
				).to.deep.equal(throws('Invalid dual funding recovery locator'));
			expect(
				syncOutcome(() =>
					h.wallet.outputRecoveryReceipt(
						s.channelId,
						seed.parent.getId(),
						seed.outputIndex,
						seed.parent
					)
				),
				'the gate'
			).to.deep.equal(throws('Invalid dual funding recovery locator'));
		});
	});

	describe('RC4: the flag', () => {
		it('SCAN: the WeakSet is gone, every receipt member takes the flag from the pair', () => {
			const source = fs.readFileSync(
				path.join(__dirname, '..', 'src', 'lightning-dual-funding.ts'),
				'utf8'
			);
			expect(source.match(/WeakSet|originalConversionOwners/)).to.equal(null);
			expect(source).to.include('{ owner, conversion }: RecoveryOwner');
		});

		it("on the original device the pair is T5b4b's: the era's flag for a conversion era's claims and imports, none for the opening's; a restored device's flag is its row's kind, and none for the same locator held as the opening row", async () => {
			const { era, planted } = await apa();
			const s = era.seats[0];
			const record = recordAt(s);
			const payout = new Transaction();
			payout.addInput(Buffer.alloc(32, 3), 0);
			payout.addOutput(Buffer.alloc(34, 1), 1000);
			const restoredWith = (rows: { key: string; value: string }[]): Host =>
				restoredOf(s, {
					version: rows.some((r) => r.key.startsWith(PREFIX)) ? 2 : 1,
					rows
				});
			const v2 = assetLightningBackup(s.store);
			const locator = s.store.transaction((tx) =>
				dualBackup.originalDualRecoveryLocator(tx, s.channelId, record)
			)!;
			const asOpening = {
				key: OPENING_PREFIX + s.channelId,
				value: JSON.stringify(locator)
			};
			const cases: [
				string,
				DualFundingWallet,
				{ openingOutpoint: string; conversion: boolean }
			][] = [
				[
					'the original device, the opening era',
					originalOf(s).wallet,
					{
						openingOutpoint: openingAt(rowsOf(s.store), s.channelId),
						conversion: false
					}
				],
				[
					'a restored device of the era row',
					restoredWith(v2.rows).wallet,
					{ openingOutpoint: record, conversion: true }
				],
				[
					'a restored device of the era locator as the opening row',
					restoredWith([asOpening]).wallet,
					{ openingOutpoint: record, conversion: false }
				]
			];
			void planted;
			for (const [name, w, expected] of cases) {
				restores.length = 0;
				const lineage = name.includes('restored') ? [recordEdge(s)] : [];
				await outcome(() =>
					w.restoreOutputReceipt(
						s.channelId,
						'aa'.repeat(32),
						0,
						payout,
						payoutReceiptBytes(s.channelId, 'aa'.repeat(32), 0, {
							...(lineage.length && { fundingLineage: lineage }),
							transaction: payout.toHex(),
							script: { pubKey: '02' + '11'.repeat(32), family: 212, index: 1 },
							anchor: { pubKey: '03' + '22'.repeat(32), family: 212, index: 2 },
							files: [proof.encodeFile(proof.newFile(0)).toString('base64')]
						})
					)
				);
				expect(restores, name).to.deep.equal([expected]);
			}
		});
	});

	describe("E22: the engine's own claim views and its retained payout receipt, handed to a restored host (0.47.0 and 0.47.4)", () => {
		it("matchedAssetPayoutViews gives (i), (ii) at the seed and (iv) a past era over the host's own receipt, and a restored host answers each with the era's row, its funding and the flag", async function () {
			const engine = internals();
			if (!engine?.round || !engine.claims || !engine.cancel)
				return this.skip();
			take();
			const e = await engineWorld(engine, nextAttempt());
			let views = 0;
			for (const side of e.sides) {
				const { receipt, opening, terms, seat, rows } = side;
				const backup = assetLightningBackup(storeOf(rows));
				expect(eraRows(backup), seat.name).to.have.length(1);
				const row = JSON.parse(
					eraRows(backup)[0].value
				) as dualBackup.ConversionRecoveryLocator;
				const h = restoredOf(seat, backup, seat.name + ' restored');
				const b0 = receipt.candidate as IAssetExitBranch;
				const N = receipt.stateNumber;
				const { type: _type, feeratePerKw: _feerate, ...member } = b0;
				const recordOf = (
					n: string,
					type: 'asset' | 'plain'
				): Record<string, unknown> => ({
					type,
					channelType: engine.claims!.assetSpliceRecoveryType,
					stateNumber: n,
					funding: b0.funding,
					parent: {
						txid: receipt.parent.fundingTxid,
						outputIndex: receipt.parent.outputIndex
					},
					seed: {
						digest: 'ad'.repeat(32),
						feerate: b0.feeratePerKw,
						nextLocalId: '0',
						nextPeerId: '0',
						members: [member]
					}
				});
				const stub = (records: unknown[]): object => {
					const storage = {
						canRecoverAssetSplice: true,
						loadFinalOpening: (): unknown => opening,
						loadFinalOpeningSession: (): unknown => ({ terms }),
						loadFinalChannelTypeRecords: (): unknown[] => records,
						loadAssetOpeningEvidence: (): undefined => undefined,
						readAssetSpliceJournal: (): unknown => ({ records: [] }),
						loadAssetEraRows: (): unknown[] => []
					};
					engine.cancel!.registerFinalBranchReaders(storage, {
						finalConversion: (_id: string, digest: string): unknown =>
							digest === receipt.finalDigest
								? copyJson({
										digest: receipt.finalDigest,
										stateNumber: N,
										parent: receipt.parent,
										candidate: receipt.candidate
									})
								: undefined,
						finalEraRecords: (): unknown[] => records,
						candidateOwnRevoked: (): boolean => false,
						finalOwnCommitmentRevoked: (): boolean => false,
						loadFinalPeerSecret: (): { secret?: Buffer } => ({})
					});
					return storage;
				};
				const branch = {
					type: 'asset',
					txid: b0.fundingTxid,
					outputIndex: b0.outputIndex
				};
				const current = [recordOf(N, 'asset')];
				const past = [
					recordOf(N, 'asset'),
					recordOf(String(BigInt(N) + 5n), 'plain')
				];
				for (const holder of ['local', 'remote'] as const) {
					const parent = Transaction.fromHex(
						holder === 'local' ? b0.localCommitment : b0.remoteCommitment
					);
					const shapes = [
						[
							'(i)',
							{ ...branch, source: 'conversion', digest: receipt.finalDigest },
							current,
							'candidate'
						],
						['(ii) at the seed', { ...branch, era: 1 }, current, 'seed'],
						['(iv) a past era', { ...branch, era: 1 }, past, 'seed']
					] as const;
					for (const [name, br, records, shape] of shapes) {
						const matched = engine.claims.matchedAssetPayoutViews(
							stub(records),
							seat.channelId,
							parent,
							br
						);
						expect(matched, `${seat.name} ${holder} ${name}`).to.have.length(1);
						const m = matched[0];
						if (!seat.taker && holder === 'local') continue;
						const ctx = engineClaim(
							m,
							parent,
							opening,
							seat.channelId,
							seat.taker ? false : holder === 'remote'
						);
						recovers.length = 0;
						expect(
							await spied(() =>
								outcome((): Promise<unknown> => h.wallet.recoverOutput(ctx))
							),
							`${seat.name} ${holder} ${name}`
						).to.deep.equal({ value: null });
						expect(recovers, `${seat.name} ${holder} ${name}`).to.deep.equal([
							{
								owner: row,
								funding: {
									fundingTxid: b0.fundingTxid,
									fundingOutputIndex: b0.outputIndex,
									minimumDepth: 1,
									proofAttempt: hex(Buffer.from(side.s.ctx.attempt))
								},
								restoredOpening: row.openingOutpoint,
								conversion: true
							}
						]);
						void shape;
						views++;
					}
				}
			}
			expect(views).to.equal(9);
		});

		it("the engine's receipt gate and import (APR:16-84) of a restored host's signed claim on a converted era: the gate answers its record, the import takes it with the era's row and the flag, as the original device's", async function () {
			const payouts = enginePayouts();
			if (!payouts) return this.skip();
			// Era 2 of asset, plain, asset: the candidate before the lock (i).
			const { era } = await apa();
			const record = recordAt(era.seats[0]);
			let signed = 0;
			for (const s of era.seats)
				for (const kind of kindsOf(s)) {
					const { original, restored } = pairOf(s);
					const ctx = (): IAssetOpeningPayout =>
						seedClaim(era, s, 'candidate', kind.holder, kind.penalty);
					await published(era, s, ctx().parent);
					await advance(restored.ring, countOf(original.ring));
					const a = await original.wallet.recoverOutput(ctx());
					const b = await restored.wallet.recoverOutput(ctx());
					expect(b?.toHex(), s.name).to.equal(a!.toHex());
					const parent = ctx().parent.getId(),
						index = ctx().outputIndex;
					const kept: Record<string, { transaction: Buffer; receipt: Buffer }> =
						{};
					const storageOf = (who: string): object => ({
						assetOpeningPayout: (
							_id: string,
							_parent: string,
							raw: Buffer,
							_index: number,
							receipt: Buffer
						): Buffer => {
							kept[who] = { transaction: raw, receipt };
							return raw;
						},
						assetOpeningPayoutReceipt: (): unknown => kept[who]
					});
					const storages = {
						original: storageOf('original'),
						restored: storageOf('restored')
					};
					for (const [who, h] of [
						['original', original],
						['restored', restored]
					] as const)
						expect(
							payouts
								.retainAssetPayout(
									storages[who],
									h.wallet,
									s.channelId,
									parent,
									index,
									a!
								)
								.getId(),
							`${s.name} ${who} published`
						).to.equal(a!.getId());
					expect(kept.restored.receipt).to.deep.equal(kept.original.receipt);
					const sweep = proof.decodeTx(a!.toBuffer());
					await era.x.env.wallet.broadcast(sweep);
					await era.x.env.chain.waitForConfirmation(sweep, 1);
					restores.length = 0;
					for (const [who, h] of [
						['original', original],
						['restored', restored]
					] as const)
						expect(
							await payouts.confirmAssetPayout(
								storages[who],
								h.wallet,
								s.channelId,
								parent,
								index
							)(a!),
							`${s.name} ${who} imported`
						).to.equal(true);
					expect(restores, s.name).to.deep.equal([
						{ openingOutpoint: record, conversion: true },
						{ openingOutpoint: record, conversion: true }
					]);
					signed++;
				}
			expect(signed).to.equal(3);
		});
	});
});

/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
const channelIdOf = (a: Buffer, c: Buffer): string =>
	hex(
		createHash('sha256')
			.update(Buffer.concat(Buffer.compare(a, c) <= 0 ? [a, c] : [c, a]))
			.digest()
	);
/** A final taproot channel type, which the engine's plain builder runs. */
const FINAL_TYPE = '0100000000000000000000';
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
type Engine = NonNullable<ReturnType<typeof internals>>;
type EngineView = ReturnType<
	NonNullable<Engine['claims']>['matchedAssetPayoutViews']
>[number];
interface Round {
	hostViews(): IAssetConversionHostExitViews;
	evidence: WeakMap<object, unknown>;
}
/**
 * T3b's fake round, as the claims test's E15 builds it: an `Object.create`
 * of the engine's conversion signature round, its field initializers not
 * run, so `evidence` is set by hand, with the fields `hostViews` reads.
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
/** One side of the engine's world: its seat (its party's wallet), its rows on the engine's channel, its receipt, and its engine opening and terms. */
interface EngineSide {
	s: WorldSide;
	seat: Seat;
	rows: Rows;
	receipt: IAssetConversionExitReceipt;
	opening: Record<string, unknown>;
	terms: Record<string, unknown>;
}
/** `from`'s attempt rows as another channel's: the record and the `exits` receipt name `channelId`. */
const transplant = (from: Rows, attempt: string, channelId: string): Rows => {
	const at = attemptKey(attempt);
	const out: Rows = {};
	for (const [key, value] of Object.entries(from))
		if (key === at || key.startsWith(at + '/')) out[key] = value;
	out[at] = JSON.stringify({ ...JSON.parse(out[at]), channelId });
	const exits = partOf(attempt, 'exits');
	out[exits] = JSON.stringify({ ...JSON.parse(out[exits]), channelId });
	return out;
};
/**
 * The claims test's E15 engine world: a conversion to an asset over a
 * plain opening of the engine's form, each side's exits signed, verified
 * and retained over its fake round's views, read as the engine's channel.
 */
const engineWorld = async (
	engine: Engine,
	attempt: number
): Promise<{ w: World; sides: EngineSide[] }> => {
	const w = await conversionWorld({
		plan: true,
		toAsset: true,
		parentChannelType: FINAL_TYPE,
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
		const N = BigInt(s.ctx.parent.stateNumber);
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
			updatePoint(holder === 'local' ? me : 1 - me, Number(N));
		const commitment = (holder: Holder): string =>
			engine
				.round!.buildFinalCommitmentView(
					opening,
					terms,
					holder,
					point(holder),
					N,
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
		const retained = await s.host.retainConversionExits(
			ctxOf(s),
			v,
			copyExact(exact)
		);
		const id = opening.channelId as string;
		const rows = transplant(rowsOf(s.store), hex(w.attempt), id);
		out.push({
			s,
			seat: {
				name: 'the engine world ' + (s === w.giver ? 'giver' : 'taker'),
				channelId: id,
				attempt: hex(w.attempt),
				me: s.ctx.isOpener ? 0 : 1,
				taker: s === w.taker,
				p: { s } as unknown as Party
			} as unknown as Seat,
			rows,
			receipt: { ...retained, channelId: id },
			opening,
			terms
		});
	}
	return { w, sides: out };
};
/** The payout context the engine's claim of a matched view hands the host (AOC:296-331). */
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

/*
 * The conversion start API's harness (`lightning-conversion-start.test.ts`),
 * for a start on a store that holds a restored marker and an era row.
 */
const PEER_HEX = KEY.toString('hex');
const ATTEMPT_HEX = 'a1'.repeat(32);
const DECLINED = 'Asset conversion host declined the terms';
const startOutcome = async (call: () => unknown): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(
			error as Error
		).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
interface Converting {
	made: Started;
	host: DualConversionHost;
	payments: AssetPayments;
	rows: Partial<ConversionChannelInfo>[];
	engine?: (
		channelId: Buffer,
		request: { reference: Buffer }
	) => Promise<IConversionStartResult>;
}
const converting = async (toAsset: boolean): Promise<Converting> => {
	const made = startedService();
	const payments = innards(made.service).payments as unknown as AssetPayments;
	const host = new DualConversionHost(made.store, { feerateMarginPerKw: 250 });
	const node = made.node as unknown as IAssetNode;
	host.link({
		quotes: payments.quotes,
		node: () => node,
		now: () => made.clock.now
	});
	await host.attach(made.wallet);
	Object.assign(
		(made.service as unknown as { options: Record<string, unknown> }).options,
		{ conversions: host }
	);
	const c: Converting = {
		made,
		host,
		payments,
		rows: [
			{
				channelId: Buffer.from(CHANNEL, 'hex'),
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
			}
		]
	};
	const fake = made.node as unknown as Record<string, unknown>;
	fake.listChannels = (): unknown[] => c.rows;
	fake.getAuxiliaryChannelInfo = (): undefined => undefined;
	fake.startConversion = async (
		channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		if (!c.engine) throw Error('not reached in this test');
		return c.engine(channelId, request);
	};
	return c;
};
const engineStarts =
	(c: Converting, toAsset: boolean) =>
	async (
		_channelId: Buffer,
		request: { reference: Buffer }
	): Promise<IConversionStartResult> => {
		const ctx = termsContext({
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
			facts: facts()
		});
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
		return {
			started: true,
			channelId: CHANNEL,
			attempt: ATTEMPT_HEX,
			termsDigest: digest.toString('hex'),
			direction: ctx.direction
		};
	};
const keptQuote = (c: Converting, toAsset: boolean): Buffer => {
	const stored = c.payments.quotes.put(
		conversionAccepted(KEY, {
			toAsset,
			expiry: c.made.clock.now + 120n
		}),
		'peer'
	);
	return Buffer.from(stored.id, 'hex');
};
