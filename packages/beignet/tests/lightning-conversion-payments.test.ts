import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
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
	asset,
	encoding,
	lightning,
	proof,
	rfq,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tapscript,
	type TapError
} from 'ts-tap';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { lightningStore, NOMINAL_ASSET_RATE } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import { loadConversionParent } from '../src/lightning-conversion-plan';
import type {
	ConversionLocalPlan,
	ConversionProposal
} from '../src/lightning-conversion-propose';
import { conversionLedgerAt } from '../src/lightning-conversion-terms';
import {
	originalDualRecoveryLocator,
	type DualRecoveryLocator
} from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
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
	readPayoutReceipt,
	verifyPayoutReceipt
} from '../src/lightning-dual-payout-receipt';
import {
	checkCurrent,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	retainSplice
} from '../src/lightning-dual-splice-store';
import {
	CHECK_TEXTS,
	loadWalletUpdateReceipt,
	type PeerUpdateReceipt,
	type UpdateReceipt
} from '../src/lightning-dual-update';
import {
	enrolledEra,
	htlcRow,
	liveFundings,
	updateFunding,
	updateKey,
	type FundingInventory,
	type UpdateLedger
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
	IAuxiliaryIncomingHtlc,
	IOpeningCandidate,
	ITaprootLeafSpend
} from '../src/lightning-engine';
import { scripts } from '../src/lightning-engine';
import {
	userNodePrice,
	type AssetPayments,
	type PaymentProfileInfo
} from '../src/lightning-payments';
import {
	profileUpdateHead,
	readProfileChannel
} from '../src/lightning-profile-view';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';
import { NOMINAL } from './lightning-conversion-fixture';
import {
	confirm,
	ctxOf,
	retract,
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
	point as updatePoint,
	view
} from './lightning-dual-update-fixture';
import {
	clearPayoutRows,
	plainClaim,
	type HtlcWorld
} from './lightning-dual-htlc-recovery-fixture';
import {
	buildRound,
	exerciseUpdate,
	htlcSigner,
	openUpdateWorld,
	runRound
} from './lightning-dual-update-world';
import { internals } from './lightning-engine-internals';
import {
	fakeBackend,
	fakeProfileChannel,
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
 * Payments over a converted channel (#2151 T5b3, contract v1.2 section 8).
 * The worlds are T4a2's chain staging confirmed to an asset in both role
 * worlds (world 1, the taker the opener, and world 2, the taker the
 * acceptor), T4b2's revert and T4b3's late settle for the holds no head
 * names, and T5b1's asset, plain, asset stand-in. Over them runs a
 * conversion-era update world: whole rounds over the era's funding (each
 * side's check, both view signatures, the HTLC signatures, verify, the
 * peer's view retained and this side's secured), the members from the
 * `final` part, the joint keys from `paired`, the candidate's funding keys
 * and root, the channel's basepoints, the views from the update world's
 * own builder over the candidate's output, and the local commitment signed
 * over the candidate's funding. The holds and the payment era (PY1), the
 * ledger (PY2), the first round (PY3), the ids and the seed digest (PY4),
 * payments (PY5), the claims a round makes (PY6) and the head search's
 * ceiling (PY7); then the engine's own rules (E12, E13, E14a).
 */

const NS = 'dual-conversion/v1/';
const OPENING = 'dual-opening/v1/';
const POINTER = OPENING + 'channel/';
const SPLICE = 'dual-splice/v1/';
const eraKey = (channelId: string): string => NS + 'era/' + channelId;
const attemptKey = (attempt: string): string => NS + 'attempt/' + attempt;
const partOf = (attempt: string, part: string): string =>
	attemptKey(attempt) + '/' + part;
const mismatchKey = (finalDigest: string): string =>
	NS + 'seed-mismatch/' + finalDigest;
const payoutKey = (channelId: string, parent: string, index: number): string =>
	'dual-opening/payout/' + channelId + '/' + parent + '/' + index;

/** The texts these cases pin, each the host's own. */
const T = {
	held: 'Funding reorganization is awaiting reconciliation',
	mismatch: "Asset conversion seed differs from the engine's first round",
	prior: 'Missing or unexpected predecessor state digest',
	id: 'Unexpected HTLC id for offerer',
	record: 'Missing original asset channel record',
	funding: 'Update funding differs from the approved wallet generation',
	role: 'Update requires the original enrolled device and channel role',
	cover: 'Update must cover every enforceable funding output',
	round: 'Missing durable splice record',
	noHolder: 'Missing updated holder recovery evidence',
	noDevice: 'Missing original update payout device',
	candidate: 'Unexpected dual funding candidate',
	holder: 'Observed updated payout differs from the retained holder',
	htlc: 'Invalid HTLC recovery funding, input or output',
	profile:
		'ERR_BEIGNET_LN_PAYMENT the asset ledger of this channel cannot be read, so nothing is sent or taken over it',
	noChannel:
		'ERR_BEIGNET_LN_UNKNOWN_CHANNEL no open asset channel with this peer can carry that much of the asset',
	ledger:
		"ERR_BEIGNET_LN_CONVERSION_REFUSED Asset conversion host ledger is not at the parent's state"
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
	backend: ReturnType<typeof fakeBackend>;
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
		backend,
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
	return {
		record,
		plan: unpack<ConversionLocalPlan>(unbytes(rows[partOf(attempt, 'local')])),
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
		assetId: unit.assetId,
		units: {
			mine: BigInt(record.isOpener ? unit.opener : unit.acceptor),
			theirs: BigInt(record.isOpener ? unit.acceptor : unit.opener)
		}
	};
};

/**
 * The seed digest the engine's record writer computes (FCT:414-442),
 * written out here from the `exits` receipt rather than through the host's
 * helper, which E12 pins against the engine's own: the next ids are given
 * in the channel opener's order.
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

/** The engine's plain funding script of two keys, with no root, as T5b2's engine world builds its opening. */
const engineFundingScript = (a: Buffer, c: Buffer): Buffer =>
	scripts().createTaprootFundingScript(a, c, undefined).p2trOutput;
/** The candidate's funding key bytes by opening role: the opener's pub(63), the acceptor's pub(64). */
const CANDIDATE = [63, 64];
/** The seed's next HTLC ids the engine would carry, by opener index: the opener's 5, the acceptor's 9. */
const IDS: readonly [bigint, bigint] = [5n, 9n];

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

/** A device at a store of `rows`, with a funding wallet over it that records its reports. */
interface Seat extends Device {
	store: lightning.LightningStore;
	counted: Counted;
	wallet: DualFundingWallet;
	errors: unknown[];
}
const seats: Seat[] = [];
const seated = (d: Device, rows: Rows, channelId = d.channelId): Seat => {
	const counted = storeOf(rows);
	const errors: unknown[] = [];
	const seat: Seat = {
		...d,
		channelId,
		store: counted.store,
		counted,
		errors,
		wallet: new DualFundingWallet(
			d.p.s.wallet,
			counted.store,
			{} as DualFundingPolicy,
			{
				onError: (error: unknown): void => {
					errors.push(error);
				}
			} as AssetLightningStartOptions
		)
	};
	seats.push(seat);
	return seat;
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
/** The round's digest at a height, distinct per world by `tag`. */
const digestAt = (tag: string, state: bigint): Buffer =>
	sha(`${tag} round ${state}`);

/**
 * Seat `s`'s round over its era's funding: the members from the `final`
 * part, the candidate's funding keys by opener index and its root, the
 * channel's basepoints by opener index, generation 5 and the opener role,
 * and each holder's view from the update world's builder over the
 * candidate's own output.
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

/**
 * The commitment of `side` a member's evidence proves, with the asset
 * outputs its proofs anchor: the local one signed over the era's funding
 * with the candidate's keys and the era's root.
 */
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
/**
 * One round over the era at both seats, in the world's order: each side's
 * check, both view signatures, HTLC signatures and verification, then for
 * the opener and then the acceptor its peer's view retained and, unless
 * `until` stops at the peer's view, its own secured.
 */
const runEraRound = async (
	pair: Seat[],
	f: EraFunding,
	o: RoundSpec,
	until: 'secured' | 'peer' = 'secured'
): Promise<Ran> => {
	const at = [...pair].sort((a, b) => a.me - b.me);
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
		if (until === 'secured')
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

/**
 * The era's payment rounds over a pair of seats, by the world's taker
 * index `t` and giver index `g` (opener indices), each named by height:
 * s1 the taker pays A (70 units, its seed id), s2 A fulfilled, so the
 * giver holds units, s3 the taker adds B (30 units) and the giver C (20
 * units, its seed id): one offered and one received HTLC at each seat.
 * The first round binds the engine's seed digest with ids 5 and 9 unless
 * `prior` names another.
 */
interface Payments {
	f: EraFunding;
	A: Logical;
	B: Logical;
	C: Logical;
	tag: string;
	digest(state: bigint): Buffer;
	/** The round specs, s1 to s3, at heights seed plus 1 to 3. */
	specs: RoundSpec[];
}
const paymentsOf = (
	pair: Seat[],
	rows: Rows,
	tag: string,
	prior?: Buffer
): Payments => {
	const s0 = pair[0];
	const f = fundingOf(rows, s0.attempt);
	const t = pair.find((s) => s.taker)!.me;
	const g = 1 - t;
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
	const digest = (state: bigint): Buffer => digestAt(tag, state);
	const n = f.seed;
	const seedDigest =
		prior ?? engineSeedDigest(rows, s0.attempt, s0.channelId, IDS);
	return {
		f,
		A,
		B,
		C,
		tag,
		digest,
		specs: [
			{
				state: n + 1n,
				digest: digest(n + 1n),
				priorDigest: seedDigest,
				changes: (me) => [addOf(A, me, f.assetId)],
				htlcs: (me) => [htlcOf(A, me, f.assetId)]
			},
			{
				state: n + 2n,
				digest: digest(n + 2n),
				priorDigest: digest(n + 1n),
				changes: (me) => [fulfilOf(A, me)],
				htlcs: () => []
			},
			{
				state: n + 3n,
				digest: digest(n + 3n),
				priorDigest: digest(n + 2n),
				changes: (me) => [addOf(B, me, f.assetId), addOf(C, me, f.assetId)],
				htlcs: (me) => [htlcOf(B, me, f.assetId), htlcOf(C, me, f.assetId)]
			}
		]
	};
};

/** The engine's stuck revert after the confirm, through the member, and its pass under the wallet lock. */
const revertOf = (
	x: Staged,
	p: Party,
	cause: IAssetConversionRevert['cause']
): IAssetConversionRevert => ({
	channelId: p.s.ctx.channelId,
	peer: p.s.ctx.peer,
	attempt: Buffer.from(x.w.attempt),
	cause,
	direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
	finalDigest: x.digest,
	fundingTxid: x.txid,
	fundingOutputIndex: x.index,
	conflictTxid: 'c0'.repeat(32),
	conflictHeight: x.block.height + 2,
	inputIndex: 0,
	localInput: p === x.giver
});
/** The wallet lock's queue drained: the passes queued before this have run. */
const drained = async (p: Party): Promise<void> => {
	for (let i = 0; i < 3; i++) {
		await p.s.wallet.lock('wallet', async () => undefined);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};
/** A stuck revert told before this host's confirm (B2C:27, REV:435): no head names its attempt. */
const stuckUnconfirmed = async (x: Staged, p: Party): Promise<void> => {
	await p.s.host.revertConversionFunding(revertOf(x, p, 'stuck'));
	await drained(p);
};
/** The engine's stuck revert after the confirm, and its pass, which marks the head. */
const stuck = async (x: Staged, p: Party): Promise<void> => {
	await p.s.host.revertConversionFunding(revertOf(x, p, 'stuck'));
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
 * T4b3's late settle: a conflict revert told and ended at both sides, then
 * the candidate buried past the larger of its lock depth and six blocks,
 * and the settle pass run. No head names the attempt.
 */
const settledLate = async (x: Staged): Promise<void> => {
	for (const p of sides(x)) {
		await p.s.host.revertConversionFunding(revertOf(x, p, 'conflict'));
		await drained(p);
	}
	const depth = Math.max(x.depth, 6);
	const height = await x.env.chain.txBlockHeight(proof.txid(x.tx));
	const tip = await x.env.chain.currentHeight();
	if (tip - height + 1 < depth) x.env.chain.mine(height + depth - 1 - tip);
	for (const p of sides(x)) {
		await p.s.host.settlePass([p.s.ctx.channelId]);
		await drained(p);
		const row = JSON.parse(rowsOf(p.s.store)[NS + 'revert/' + x.digest]) as {
			settle?: { status: string };
		};
		expect(row.settle?.status, 'the late settle settled').to.equal('settled');
	}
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
	/** World 1, to an asset over a plain parent, the taker the opener, no giver change: confirmed, then reconciling. */
	w1: { devices: Device[]; confirmed: Rows[]; reconciling: Rows[] };
	/** World 2, the taker the acceptor, with a giver change: confirmed. */
	w2: { devices: Device[]; confirmed: Rows[] };
	/** To bitcoin over the opened channel's asset opening, the taker the opener: confirmed, then stuck. */
	b1: { devices: Device[]; confirmed: Rows[]; stuck: Rows[] };
	/** The three holds no head names, each a conversion to bitcoin of the opened channel. */
	h: { name: string; devices: Device[]; rows: Rows[] }[];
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
		attempt: 0xc1
	});
	const w2 = await staged({
		toAsset: true,
		change: true,
		takerRole: 'acceptor',
		attempt: 0xc2
	});
	const b1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xc3
	});
	const h1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xc4
	});
	const h2 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xc5
	});
	const h3 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xc6
	});
	for (const x of [w1, w2, b1]) for (const p of sides(x)) await confirm(x, p);
	const w1Confirmed = snap(w1);
	const b1Confirmed = snap(b1);
	for (const p of sides(w1)) await retract(w1, p);
	for (const p of sides(b1)) await stuck(b1, p);
	for (const p of sides(h1)) await stuckUnconfirmed(h1, p);
	for (const p of sides(h2)) await retract(h2, p);
	await settledLate(h3);
	const spliced = await conversionWorld({
		plan: true,
		toAsset: false,
		spliced: true,
		attempt: 0xc7
	});
	return {
		w1: {
			devices: devicesOf('world 1', w1),
			confirmed: w1Confirmed,
			reconciling: snap(w1)
		},
		w2: { devices: devicesOf('world 2', w2), confirmed: snap(w2) },
		b1: {
			devices: devicesOf('to bitcoin', b1),
			confirmed: b1Confirmed,
			stuck: snap(b1)
		},
		h: [
			{
				name: 'stuck before the confirm',
				devices: devicesOf('stuck before the confirm', h1),
				rows: snap(h1)
			},
			{
				name: 'retracted before the confirm',
				devices: devicesOf('retracted before the confirm', h2),
				rows: snap(h2)
			},
			{
				name: 'settled late',
				devices: devicesOf('settled late', h3),
				rows: snap(h3)
			}
		],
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
const outPointOf = (at: string): { hash: Buffer; index: number } => {
	const [txid, index] = at.split(':');
	return { hash: Buffer.from(txid, 'hex').reverse(), index: Number(index) };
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
		isInitiator: d.me === 0,
		currentParent: (): WalletSpliceParentView => parent
	};
};

/** Every member of an era read once, beside its fields. */
const members = (era: eras.AssetEra | undefined): unknown =>
	era && {
		kind: era.kind,
		index: era.index,
		channelId: era.channelId,
		attempt: era.attempt,
		seed: era.seed,
		hold: era.hold,
		ceiling: era.ceiling,
		local: era.local(),
		participants: era.participants(),
		funding: era.funding(),
		...(era.kind === 'conversion' && {
			finalProofs: era.finalProofs(),
			receipt: era.receipt(),
			depth: era.depth()
		})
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

/** A secured receipt of `s`'s round `round` on its member. */
const securedOf = (s: Seat, round: UpdateRound): UpdateReceipt =>
	loadWalletUpdateReceipt(
		s.store,
		s.channelId,
		hex(round.digest),
		String(round.stateNumber),
		round.members[0].outpoint
	);
/** The peer's copy of `s`'s round `round` kept before it signed, read as its row holds it. */
const peerCopyOf = (s: Seat, round: UpdateRound): PeerUpdateReceipt =>
	readSpliceRecord<{ members: PeerUpdateReceipt[] }>(
		s.store,
		updateKey(round) + 'peer-retained'
	).members[0];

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
	}>(unbytes(JSON.parse(rows[OPENING + 'final/' + attempt]) as string));
	return {
		channelId: s.channelId,
		fundingTxHex: hex(unbytes(final.transaction)),
		fundingOutputIndex: final.fundingIndex,
		isInitiator: s.me === 0,
		minimumDepth: final.minimumDepth,
		inputs: []
	};
};

type Holder = 'local' | 'remote';
/**
 * A claim on a round's commitment of `holder` as the engine hands it
 * (AOV:524-537): the update at the round's digest and height over the
 * era's funding, from `receipt`, with the one-edge lineage from the
 * conversion's parent; a penalty claims the peer's `to_local`.
 */
const roundClaim = (
	s: Seat,
	rows: Rows,
	receipt: Pick<
		UpdateReceipt,
		| 'remoteProofs'
		| 'remoteCommitment'
		| 'fundingProofs'
		| 'funding'
		| 'outpoint'
	> &
		Partial<Pick<UpdateReceipt, 'localProofs' | 'localCommitment'>>,
	round: UpdateRound,
	holder: Holder,
	penalty = false,
	over: Partial<IAssetOpeningPayout> = {}
): IAssetOpeningPayout => {
	const x = partsOf(rows, s.attempt);
	const local = holder === 'local';
	const proofs = local ? receipt.localProofs! : receipt.remoteProofs;
	const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
	const own = local || penalty ? decoded.localAssets : decoded.remoteAssets;
	const [fundingTxid, index] = receipt.outpoint.split(':');
	const member = { fundingTxid, fundingOutputIndex: Number(index) };
	return {
		walletGeneration: 5,
		fundingLineage: [
			{
				parentTxid: x.exits.parent.fundingTxid,
				parentOutputIndex: x.exits.parent.outputIndex,
				...member,
				fundingTxHex: receipt.funding.fundingTxHex
			}
		],
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: String(round.stateNumber),
			// The claimed commitment's own, as the engine names it.
			revocationPubkey: Buffer.from(
				round.members[0][holder].keys.revocationPubkey
			)
		},
		...(penalty && { revocation: { signVirtual: () => Buffer.alloc(64) } }),
		update: {
			roundDigest: hex(round.digest),
			stateNumber: String(round.stateNumber),
			...member
		},
		candidate: candidateOf(s, rows),
		fundingProofs: unbytes(receipt.fundingProofs),
		exitProofs: unhex(proofs),
		holder,
		parent: Transaction.fromHex(
			local ? receipt.localCommitment! : receipt.remoteCommitment
		),
		outputIndex: own[0].proof.inclusionProof.outputIndex,
		delay: penalty ? 0 : local ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)],
		...over
	};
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
		if ('throws' in out) return out;
		expect(handed, 'one claim handed').to.have.length(1);
		return handed[0];
	});
/** The funding a claim above the seed hands the payout wallet: the era's, at the binding's depth. */
const roundFunding = (rows: Rows, attempt: string): unknown => {
	const x = partsOf(rows, attempt);
	return {
		fundingTxid: x.b.fundingTxid,
		fundingOutputIndex: x.b.outputIndex,
		minimumDepth: x.depth,
		proofAttempt: attempt
	};
};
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
/** A secured round receipt of one member at `outpoint`, as `retainWalletUpdate` packs it, with an empty ledger. */
const encodedRetained = (
	channelId: string,
	digest: string,
	height: bigint,
	outpoint: string
): Buffer =>
	pack({
		channelId,
		digest,
		stateNumber: String(height),
		members: [
			{
				outpoint,
				ledger: { balances: [], htlcs: [], next: { local: '0', peer: '0' } }
			}
		]
	});

after(() => {
	for (const s of seats) s.wallet.close();
});

describe('payments over a converted channel (#2151 T5b3)', function () {
	this.timeout(600000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});
	const b = (): Built => built!;
	/** Both role worlds' devices at their confirmed rows. */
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
	/** A pair of seats of a world at its rows, by device. */
	const pairOf = (
		devices: Device[],
		rows: Rows[],
		channelId?: (n: number) => string
	): Seat[] =>
		devices.map((d, n) => seated(d, rows[n], channelId?.(n) ?? d.channelId));
	/** Asset, plain, asset's pair of seats: world 1's devices on the opened channel. */
	const apaPair = (
		extra: (n: number) => Rows = () => ({})
	): {
		pair: Seat[];
		rows: Rows[];
	} => {
		const both = [0, 1].map((n) => apa(b(), n, extra(n)));
		return {
			pair: both.map((x) => seated(x.device, x.rows)),
			rows: both.map((x) => x.rows)
		};
	};
	/** Every world a round runs over: both role worlds on a channel opened plain, and asset, plain, asset. */
	const roundWorlds = (): { name: string; pair: Seat[]; rows: Rows[] }[] => [
		{
			name: 'world 1',
			pair: pairOf(b().w1.devices, b().w1.confirmed),
			rows: b().w1.confirmed
		},
		{
			name: 'world 2',
			pair: pairOf(b().w2.devices, b().w2.confirmed),
			rows: b().w2.confirmed
		},
		{ name: 'asset, plain, asset', ...apaPair() }
	];

	describe('PY1: the holds and the payment era', () => {
		it("the gate for an opening era is unchanged, a conversion era is answered, a held era refuses, by its head's own hold where no other row names one, and no era answers none", () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = without(b().b1.confirmed[n], eraKey(d.channelId));
				const { store } = storeOf(rows);
				const opening = eras.openingEra(rowsFn(rows), d.channelId);
				expect(
					members(eras.paymentEra(store, d.channelId)),
					d.name
				).to.deep.equal(members(opening));
				// The splice era, the conversion parent's entry since #2151 T5b4c.
				expect(
					members(eras.spliceEra(store, d.channelId)),
					d.name
				).to.deep.equal(members(opening));
			}
			for (const { device: d, rows } of toAssets()) {
				const { store } = storeOf(rows);
				const era = eras.paymentEra(store, d.channelId);
				expect(era?.kind, d.name).to.equal('conversion');
				expect(members(era), d.name).to.deep.equal(
					members(eras.readAssetEra(rowsFn(rows), d.channelId))
				);
				expect(
					members(eras.spliceEra(store, d.channelId)),
					d.name + ' splice era'
				).to.deep.equal(members(eras.readAssetEra(rowsFn(rows), d.channelId)));
				// With no head, a channel opened plain has no era.
				expect(
					eras.paymentEra(
						storeOf(without(rows, eraKey(d.channelId))).store,
						d.channelId
					),
					d.name
				).to.equal(undefined);
			}
			for (const [rows, d] of [
				...b().w1.reconciling.map((r, n) => [r, b().w1.devices[n]] as const),
				...b().b1.stuck.map((r, n) => [r, b().b1.devices[n]] as const)
			])
				expect(
					syncOutcome(() => eras.paymentEra(storeOf(rows).store, d.channelId)),
					d.name
				).to.deep.equal(throws(T.held));
			// The head's own hold refuses where no other row names one: a
			// retraction's digest/ row read as confirmed, a stuck revert's row
			// read as a conflict, so the scan finds nothing.
			for (const [rows, d] of [
				...b().w1.reconciling.map(
					(r, n) =>
						[
							edited(r, NS + 'digest/' + b().w1.devices[n].x.digest, (x) => {
								const { from: _from, ...rest } = x;
								return { ...rest, status: 'confirmed' };
							}),
							b().w1.devices[n]
						] as const
				),
				...b().b1.stuck.map(
					(r, n) =>
						[
							edited(r, NS + 'revert/' + b().b1.devices[n].x.digest, (x) => ({
								...x,
								cause: 'conflict'
							})),
							b().b1.devices[n]
						] as const
				)
			]) {
				expect(
					eras.headlessHold(rowsFn(rows), keysFn(rows), d.channelId),
					d.name + ' no headless hold'
				).to.equal(false);
				expect(
					syncOutcome(() => eras.paymentEra(storeOf(rows).store, d.channelId)),
					d.name + " the head's own hold"
				).to.deep.equal(throws(T.held));
			}
		});

		it('each hold no head names refuses at the payment era, at a splice entry point and its gate, at the update funding and the conversion parent, and holds the view', async () => {
			for (const h of b().h)
				for (const [n, d] of h.devices.entries()) {
					const rows = h.rows[n];
					const name = `${h.name} ${d.name}`;
					expect(rows[eraKey(d.channelId)], name + ' no head').to.equal(
						undefined
					);
					// The reader alone reads the opening, live.
					const era = eras.readAssetEra(rowsFn(rows), d.channelId);
					expect(era?.kind, name).to.equal('opening');
					expect(era?.hold, name).to.equal(undefined);
					const { store } = storeOf(rows);
					expect(
						syncOutcome(() => eras.paymentEra(store, d.channelId)),
						name
					).to.deep.equal(throws(T.held));
					expect(
						syncOutcome(() => eras.spliceEra(store, d.channelId)),
						name
					).to.deep.equal(throws(T.held));
					expect(
						syncOutcome(() =>
							checkCurrent(
								store,
								spliceAt(d, openingOutpoint(rows, d.channelId))
							)
						),
						name
					).to.deep.equal(throws(T.held));
					expect(
						syncOutcome(() =>
							updateFunding(store, {
								channelId: d.channelId,
								digest: Buffer.alloc(32, 1),
								stateNumber: 1n,
								localIsInitiator: d.me === 0,
								members: []
							} as unknown as UpdateRound)
						),
						name
					).to.deep.equal(throws(T.held));
					expect(
						await outcome(() =>
							loadConversionParent(
								d.p.s.wallet,
								store,
								ctxOf(d.p.s),
								{ assetId: '11'.repeat(32), amount: '1' },
								undefined
							)
						),
						name
					).to.deep.equal(throws(T.held));
					// The view: the opening's, held.
					const live = readProfileChannel(
						storeOf(
							without(
								rows,
								NS + 'revert/' + d.x.digest,
								NS + 'digest/' + d.x.digest
							)
						).store,
						Buffer.from(d.channelId, 'hex'),
						[]
					)!;
					expect(live.view.held, name).to.equal(undefined);
					expect(live.view.unreadable, name).to.equal(undefined);
					expect(
						readProfileChannel(store, Buffer.from(d.channelId, 'hex'), []),
						name
					).to.deep.equal({ ...live, view: { ...live.view, held: true } });
				}
		});

		it("a hold's row that does not read is a hold; a conflict revert without a settle, a parent-close one and a digest/ row not retracted are not; a record that does not read is skipped and a storage error throws", () => {
			const [stuckWorld, retracted, late] = b().h;
			const d = stuckWorld.devices[1];
			const rows = stuckWorld.rows[1];
			const revert = NS + 'revert/' + d.x.digest;
			const era = (r: Rows): Outcome =>
				syncOutcome(() => eras.paymentEra(storeOf(r).store, d.channelId)?.kind);
			expect(era(rows)).to.deep.equal(throws(T.held));
			expect(
				era({ ...rows, [revert]: '{' }),
				'revert unreadable'
			).to.deep.equal(throws(T.held));
			for (const cause of ['conflict', 'parent-close'])
				expect(
					era(
						edited(rows, revert, (r) => {
							const { settle: _settle, ...rest } = r;
							return { ...rest, cause };
						})
					),
					cause
				).to.deep.equal({ value: 'opening' });
			// A late settle's revert row: a conflict with a settle, staged or settled.
			const l = late.devices[0];
			const lateRows = late.rows[0];
			const lateRevert = NS + 'revert/' + l.x.digest;
			const lateEra = (r: Rows): Outcome =>
				syncOutcome(() => eras.paymentEra(storeOf(r).store, l.channelId)?.kind);
			expect(JSON.parse(lateRows[lateRevert])).to.deep.include({
				cause: 'conflict'
			});
			expect(lateEra(lateRows), 'settled').to.deep.equal(throws(T.held));
			expect(
				lateEra(
					edited(lateRows, lateRevert, (r) => ({
						...r,
						settle: {
							...(r.settle as Record<string, unknown>),
							status: 'staged'
						}
					}))
				),
				'staged'
			).to.deep.equal(throws(T.held));
			expect(
				lateEra(
					edited(lateRows, lateRevert, (r) => ({
						...r,
						settle: { status: 'what' }
					}))
				),
				'a settle that does not read'
			).to.deep.equal(throws(T.held));
			// The retraction's digest/ row: retracted, unreadable, or not retracted.
			const r = retracted.devices[0];
			const rRows = retracted.rows[0];
			const digest = NS + 'digest/' + r.x.digest;
			const rEra = (x: Rows): Outcome =>
				syncOutcome(() => eras.paymentEra(storeOf(x).store, r.channelId)?.kind);
			expect(JSON.parse(rRows[digest])).to.deep.include({
				status: 'retracted'
			});
			expect(rEra(rRows)).to.deep.equal(throws(T.held));
			expect(rEra({ ...rRows, [digest]: '[]' }), 'unreadable').to.deep.equal(
				throws(T.held)
			);
			expect(
				rEra(
					edited(rRows, digest, (x) => {
						const { from: _from, ...rest } = x;
						return { ...rest, status: 'confirmed' };
					})
				),
				'confirmed'
			).to.deep.equal({ value: 'opening' });
			// A record that does not read names no channel: skipped.
			expect(
				era({ ...rows, [attemptKey(d.attempt)]: '{' }),
				'record unreadable'
			).to.deep.equal({ value: 'opening' });
			// A storage error is no row's content.
			const failing = storeOf(rows);
			const get = failing.backend.get;
			failing.backend.get = (key: string): string | null => {
				if (key.endsWith('revert/' + d.x.digest)) throw Error('disk');
				return get(key);
			};
			expect(
				syncOutcome(() => eras.paymentEra(failing.store, d.channelId))
			).to.deep.equal(
				throws("ERR_LIGHTNING_STORAGE the node's storage refused a read")
			);
		});

		it('the scan reads one key listing of the attempts per call, each record, and the two rows of each live record of the channel, on a store with several attempts across two channels', () => {
			const d = b().w1.devices[0];
			const rows = {
				...b().w1.confirmed[0],
				...transplant(
					b().w2.confirmed[0],
					b().w2.devices[0].attempt,
					'ee'.repeat(32)
				),
				...Object.fromEntries(
					Object.entries(b().h[0].rows[0]).filter(([key]) =>
						key.startsWith(attemptKey(b().h[0].devices[0].attempt))
					)
				)
			};
			const counted = storeOf(rows);
			expect(eras.paymentEra(counted.store, d.channelId)?.kind).to.equal(
				'conversion'
			);
			const attempts = [
				d.attempt,
				b().w2.devices[0].attempt,
				b().h[0].devices[0].attempt
			].sort();
			const digest = partsOf(rows, d.attempt).record.finalDigest;
			expect(counted.lists).to.deep.equal([NS + 'attempt/']);
			expect(counted.keys).to.deep.equal([
				eraKey(d.channelId),
				attemptKey(d.attempt),
				partOf(d.attempt, 'final'),
				...attempts.flatMap((a) =>
					a === d.attempt
						? [attemptKey(a), NS + 'revert/' + digest, NS + 'digest/' + digest]
						: [attemptKey(a)]
				)
			]);
		});
	});

	describe('PY2: the ledger over the era', () => {
		it("liveFundings on a conversion era gives one base, the era's funding with its final as the conversion built its candidate's, its keys, payouts and seed units, reading no splice row, with an era 0 splice standing", () => {
			const cases = [
				...toAssets(),
				...[0, 1].map((n) => apa(b(), n, b().spliced[n]))
			];
			for (const { device: d, rows } of cases) {
				expect(
					Object.keys(rows).some((key) => key.startsWith(SPLICE + 'active/')),
					d.name
				).to.equal(d.name.startsWith('asset, plain, asset'));
				const counted = storeOf(rows);
				const enrolled = enrolledEra(
					eras.paymentEra(counted.store, d.channelId)
				);
				counted.reset();
				const { live, candidates } = liveFundings(
					counted.store,
					d.channelId,
					enrolled
				);
				const expected = expectedBase(rows, d.attempt);
				expect(live, d.name).to.deep.equal([expected.outpoint]);
				expect([...candidates.entries()], d.name).to.deep.equal([
					[expected.outpoint, expected]
				]);
				// Since #2151 T5b4a the era's own splice head and the one listing
				// of the channel's pointers, each pointer and its receipt: an era
				// 0 receipt is filtered out by its parent before any other row of
				// its splice is read.
				const zero = Object.keys(rows).filter((key) =>
					key.startsWith(SPLICE + 'exits/' + d.channelId + '/')
				);
				expect(zero.length, d.name).to.equal(
					d.name.startsWith('asset, plain, asset') ? 1 : 0
				);
				expect(counted.keys, d.name).to.deep.equal([
					partOf(d.attempt, 'paired'),
					partOf(d.attempt, 'terms'),
					partOf(d.attempt, 'final'),
					partOf(d.attempt, 'binding'),
					eras.eraSpliceHeadKey(
						d.channelId,
						partsOf(rows, d.attempt).record.finalDigest
					),
					...zero.flatMap((key) => [
						key,
						SPLICE +
							'splice/' +
							hex(unbytes(JSON.parse(rows[key]) as string)) +
							'/exits'
					])
				]);
				expect(counted.lists, d.name).to.deep.equal([
					SPLICE + 'exits/' + d.channelId + '/'
				]);
				// A member that does not read refuses as a missing record: the
				// final part's proofs (its digest not one), the binding and the
				// pair. A final part whose outpoint does not read makes no era.
				for (const [part, changed] of [
					[
						'final',
						edited(rows, partOf(d.attempt, 'final'), (f) => ({
							...f,
							proofDigest: 'zz'
						}))
					],
					['binding', without(rows, partOf(d.attempt, 'binding'))],
					['paired', without(rows, partOf(d.attempt, 'paired'))]
				] as const)
					expect(
						syncOutcome(() =>
							liveFundings(
								storeOf(changed).store,
								d.channelId,
								enrolledEra(eras.readAssetEra(rowsFn(changed), d.channelId))
							)
						),
						d.name + ' ' + part
					).to.deep.equal(throws(T.record));
			}
		});

		it("updateFunding's member checks over a round of the era, in both role worlds", () => {
			for (const { device: d, rows } of toAssets()) {
				const s = seated(d, rows);
				const f = fundingOf(rows, d.attempt);
				const round = eraRound(s, f, {
					state: f.seed + 1n,
					digest: Buffer.alloc(32, 1),
					priorDigest: Buffer.alloc(32, 2),
					changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
					htlcs: () => []
				});
				expect(updateFunding(s.store, round), d.name).to.deep.equal([
					expectedBase(rows, d.attempt)
				]);
				const m = round.members[0];
				const other = f.tx.clone();
				other.locktime++;
				for (const [what, changed, text] of [
					['root', { ...m, fundingRoot: Buffer.alloc(32, 9) }, T.funding],
					['proofs', { ...m, fundingProofs: Buffer.alloc(0) }, T.funding],
					[
						"the exits receipt's hex proofs",
						{
							...m,
							fundingProofs: Buffer.from(
								partsOf(rows, d.attempt).b.fundingProofs
							)
						},
						T.funding
					],
					[
						'transaction',
						{ ...m, funding: { ...m.funding, fundingTxHex: other.toHex() } },
						T.funding
					],
					[
						'output',
						{
							...m,
							funding: { ...m.funding, fundingOutputIndex: f.index + 1 }
						},
						T.funding
					],
					['outpoint', { ...m, outpoint: 'bb'.repeat(32) + ':0' }, T.funding]
				] as const)
					expect(
						syncOutcome(() =>
							updateFunding(s.store, { ...round, members: [changed] })
						),
						`${d.name} ${what}`
					).to.deep.equal(throws(text));
				expect(
					syncOutcome(() =>
						updateFunding(s.store, { ...round, members: [m, m] })
					),
					d.name
				).to.deep.equal(throws(T.cover));
				expect(
					syncOutcome(() =>
						updateFunding(s.store, { ...round, walletGeneration: undefined })
					),
					d.name + ' generation 4'
				).to.deep.equal(throws(T.role));
				expect(
					syncOutcome(() =>
						updateFunding(s.store, {
							...round,
							localIsInitiator: !round.localIsInitiator
						})
					),
					d.name + ' the splice role'
				).to.deep.equal(throws(T.role));
			}
		});

		it("a round's retained and peer-retained receipts carry the final part's proofs in base64, the era's root and the binding's depth", async () => {
			for (const w of roundWorlds()) {
				const run = paymentsOf(w.pair, w.rows[0], w.name);
				const { rounds } = await runEraRound(w.pair, run.f, run.specs[0]);
				for (const s of w.pair) {
					const x = partsOf(w.rows[s.taker ? 1 : 0], s.attempt);
					const round = rounds[s.me];
					for (const [kind, receipt] of [
						['retained', securedOf(s, round)],
						['peer-retained', peerCopyOf(s, round)]
					] as const) {
						expect(
							{
								fundingProofs: receipt.fundingProofs,
								fundingRoot: receipt.fundingRoot,
								minimumDepth: receipt.minimumDepth
							},
							`${s.name} ${kind}`
						).to.deep.equal({
							fundingProofs: x.final.proofs,
							fundingRoot: x.final.root,
							minimumDepth: x.depth
						});
						expect(receipt.fundingProofs, s.name).not.to.equal(
							x.b.fundingProofs
						);
					}
				}
			}
		});
	});

	/** `rows` of world 1's device `d` with its era's seed at 0: the head, the record's parent and the receipt. */
	const atZero = (rows: Rows, d: Device): Rows =>
		edited(
			edited(
				edited(rows, eraKey(d.channelId), (h) => ({ ...h, stateNumber: '0' })),
				attemptKey(d.attempt),
				(r) => ({
					...r,
					parent: { ...(r.parent as Record<string, unknown>), stateNumber: '0' }
				})
			),
			partOf(d.attempt, 'exits'),
			(e) => ({ ...e, stateNumber: '0' })
		);
	/** Each seat's view of `run`'s A after s1: the ledger its secured receipt keeps. */
	const afterA = (s: Seat, rows: Rows[], run: Payments): UpdateLedger => {
		const x = partsOf(rows[s.taker ? 1 : 0], s.attempt);
		const offerer = run.A.offerer === s.me;
		const next = String(run.A.id + 1n);
		return {
			balances: [
				{
					id: x.assetId,
					local: String(x.units.mine - (offerer ? 70n : 0n)),
					peer: String(x.units.theirs - (offerer ? 0n : 70n))
				}
			],
			htlcs: [htlcRow(htlcOf(run.A, s.me, x.assetId))],
			next: offerer ? { local: next, peer: '0' } : { local: '0', peer: next },
			seed: {
				digest: hex(run.specs[0].priorDigest!),
				ids: offerer ? { local: String(run.A.id) } : { peer: String(run.A.id) }
			}
		};
	};

	describe('PY3: the first round', () => {
		it("at seed + 1, at a seed of 7 and of 0, a prior digest is required and the seed's ledger is the prior, with no receipt read for it; no round is at or below the seed", async () => {
			for (const [name, rows] of [
				['N = 7', b().w1.confirmed],
				['N = 0', b().w1.confirmed.map((r, n) => atZero(r, b().w1.devices[n]))]
			] as const) {
				const pair = pairOf(b().w1.devices, rows);
				const run = paymentsOf(pair, rows[0], 'PY3 ' + name);
				expect(run.f.seed, name).to.equal(name === 'N = 0' ? 0n : 7n);
				const s1 = run.specs[0];
				for (const s of pair) {
					const round = eraRound(s, run.f, s1);
					for (const prior of [undefined, Buffer.alloc(31, 1)])
						expect(
							syncOutcome(() =>
								s.wallet.checkAssetUpdate({ ...round, priorDigest: prior })
							),
							`${name} ${s.name}`
						).to.deep.equal(throws(T.prior));
					// No round is at or below the seed; at 0, none is a round at all.
					for (const state of [run.f.seed, ...(run.f.seed ? [1n] : [])])
						expect(
							syncOutcome(() =>
								s.wallet.checkAssetUpdate(eraRound(s, run.f, { ...s1, state }))
							),
							`${name} ${s.name} at ${state}`
						).to.deep.equal(
							throws(state ? T.prior : 'Invalid state update identity')
						);
					s.counted.reset();
					s.wallet.checkAssetUpdate(round);
					// The seed keeps no receipt, so none at its height is read: the
					// round reads only its own height's agreement slot.
					expect(
						s.counted.keys.filter((key) => key.startsWith(SPLICE + 'update/')),
						`${name} ${s.name}`
					).to.deep.equal([
						`${SPLICE}update/${s.channelId}/${run.f.seed + 1n}/agreement`
					]);
				}
				const { rounds } = await runEraRound(pair, run.f, s1);
				for (const s of pair)
					expect(
						securedOf(s, rounds[s.me]).ledger,
						`${name} ${s.name}`
					).to.deep.equal(afterA(s, rows, run));
			}
		});

		it("an opening's state 1 is unchanged: no prior digest, one refuses, and its ledger has no seed", async () => {
			const world = await openUpdateWorld(true, 4);
			try {
				const digest = Buffer.alloc(32, 0x31);
				const fee: UpdateChange[] = [{ kind: 'fee', feeratePerKw: 250 }];
				for (const i of [0, 1])
					expect(
						syncOutcome(() =>
							world.wallets[i].checkAssetUpdate(
								buildRound(world, i, {
									state: 1,
									digest,
									priorDigest: Buffer.alloc(32, 0x30),
									changes: fee,
									htlcs: []
								})
							)
						)
					).to.deep.equal(throws(T.prior));
				await runRound(world, {
					state: 1,
					digest,
					changes: () => fee,
					htlcs: () => []
				});
				for (const d of world.devices) {
					const ledger = loadWalletUpdateReceipt(
						d.store,
						world.opened.attempt,
						hex(digest),
						'1',
						world.outpoint
					).ledger;
					expect(Object.keys(ledger).sort()).to.deep.equal([
						'balances',
						'htlcs',
						'next'
					]);
				}
			} finally {
				for (const w of world.wallets) w.close();
			}
		});

		it("above the seed the prior is the previous round's secured receipt", async () => {
			const pair = pairOf(b().w1.devices, b().w1.confirmed);
			const run = paymentsOf(pair, b().w1.confirmed[0], 'PY3 above');
			await runEraRound(pair, run.f, run.specs[0]);
			for (const s of pair)
				expect(
					syncOutcome(() =>
						s.wallet.checkAssetUpdate(
							eraRound(s, run.f, {
								...run.specs[1],
								priorDigest: Buffer.alloc(32, 0x0f)
							})
						)
					),
					s.name
				).to.deep.equal(throws(T.round));
			const { rounds } = await runEraRound(pair, run.f, run.specs[1]);
			for (const s of pair) {
				const before = afterA(s, b().w1.confirmed, run);
				const offerer = run.A.offerer === s.me;
				expect(securedOf(s, rounds[s.me]).ledger, s.name).to.deep.equal({
					...before,
					balances: [
						{
							...before.balances[0],
							...(offerer
								? { peer: String(BigInt(before.balances[0].peer) + 70n) }
								: { local: String(BigInt(before.balances[0].local) + 70n) })
						}
					],
					htlcs: []
				});
			}
		});
	});

	describe('PY4: the seed ids and digest', () => {
		it("after a plain era that used HTLCs, each side's first add learns its seed id, a later wrong id refuses, and once both are known a matching digest passes", async () => {
			for (const w of roundWorlds()) {
				const run = paymentsOf(w.pair, w.rows[0], 'PY4 ' + w.name);
				await runEraRound(w.pair, run.f, run.specs[0]);
				await runEraRound(w.pair, run.f, run.specs[1]);
				// The taker's next id is its seed's plus 1; any other refuses.
				for (const s of w.pair)
					expect(
						syncOutcome(() =>
							s.wallet.checkAssetUpdate(
								eraRound(s, run.f, {
									...run.specs[2],
									changes: (me) => [
										addOf({ ...run.B, id: run.B.id + 1n }, me, run.f.assetId)
									],
									htlcs: (me) => [
										htlcOf({ ...run.B, id: run.B.id + 1n }, me, run.f.assetId)
									]
								})
							)
						),
						`${w.name} ${s.name}`
					).to.deep.equal(throws(T.id));
				const { rounds } = await runEraRound(w.pair, run.f, run.specs[2]);
				for (const s of w.pair) {
					const t = run.A.offerer;
					const ids =
						s.me === t
							? { local: String(IDS[t]), peer: String(IDS[1 - t]) }
							: { local: String(IDS[1 - t]), peer: String(IDS[t]) };
					const ledger = securedOf(s, rounds[s.me]).ledger;
					expect(ledger.seed, `${w.name} ${s.name}`).to.deep.equal({
						digest: hex(run.specs[0].priorDigest!),
						ids
					});
					expect(ledger.next, `${w.name} ${s.name}`).to.deep.equal({
						local: String(BigInt(ids.local) + (s.me === t ? 2n : 1n)),
						peer: String(BigInt(ids.peer) + (s.me === t ? 1n : 2n))
					});
					expect(
						s.store.transaction((tx) => tx.keys(NS + 'seed-mismatch/'))
					).to.deep.equal([]);
					expect(s.errors, s.name).to.deep.equal([]);
				}
			}
		});

		it("a mismatching digest refuses with the seed's text, keeps its row and reports once; then every round of the era refuses, one side's add and a fee update, and the refused round replayed through a member with no check before it", async () => {
			for (const w of roundWorlds()) {
				const tag = 'PY4 mismatch ' + w.name;
				// The engine's seed digest with the acceptor's id 8, not 9.
				const wrong = engineSeedDigest(
					w.rows[0],
					w.pair[0].attempt,
					w.pair[0].channelId,
					[IDS[0], IDS[1] - 1n]
				);
				const run = paymentsOf(w.pair, w.rows[0], tag, wrong);
				await runEraRound(w.pair, run.f, run.specs[0]);
				await runEraRound(w.pair, run.f, run.specs[1]);
				const before = w.pair.map((s) => rowsOf(s.store));
				const host = hex(
					engineSeedDigest(
						w.rows[0],
						w.pair[0].attempt,
						w.pair[0].channelId,
						IDS
					)
				);
				const finalDigest = partsOf(w.rows[0], w.pair[0].attempt).record
					.finalDigest;
				for (const s of w.pair) {
					const name = `${w.name} ${s.name}`;
					const s3 = eraRound(s, run.f, run.specs[2]);
					expect(
						syncOutcome(() => s.wallet.checkAssetUpdate(s3)),
						name
					).to.deep.equal(throws(T.mismatch));
					expect(
						JSON.parse(
							s.store.transaction((tx) => tx.get(mismatchKey(finalDigest)))!
						),
						name
					).to.deep.equal({
						version: 1,
						channelId: s.channelId,
						finalDigest,
						engine: hex(wrong),
						host
					});
					const report = (e: unknown): unknown => ({
						message: (e as Error).message,
						channelId: (e as { channelId: string }).channelId,
						finalDigest: (e as { finalDigest: string }).finalDigest,
						engineDigest: (e as { engineDigest: string }).engineDigest,
						hostDigest: (e as { hostDigest: string }).hostDigest
					});
					const once = [
						{
							message: T.mismatch,
							channelId: s.channelId,
							finalDigest,
							engineDigest: hex(wrong),
							hostDigest: host
						}
					];
					expect(s.errors.map(report), name).to.deep.equal(once);
					// Every later round of the era: the same round again, one
					// side's add alone, a fee update, and a member with no check.
					const t = run.A.offerer;
					for (const [what, spec] of [
						['again', run.specs[2]],
						[
							"the taker's add alone",
							{
								...run.specs[2],
								changes: (me: number): UpdateChange[] => [
									addOf(run.B, me, run.f.assetId)
								],
								htlcs: (me: number): UpdateHtlc[] => [
									htlcOf(run.B, me, run.f.assetId)
								]
							}
						],
						[
							'a fee update',
							{
								...run.specs[2],
								changes: (): UpdateChange[] => [
									{ kind: 'fee', feeratePerKw: 300 }
								],
								htlcs: (): UpdateHtlc[] => []
							}
						]
					] as const)
						expect(
							syncOutcome(() =>
								s.wallet.checkAssetUpdate(eraRound(s, run.f, spec))
							),
							`${name} ${what}`
						).to.deep.equal(throws(T.mismatch));
					expect(
						await outcome(() => s.wallet.signAssetUpdateViews(s3)),
						name + ' a member'
					).to.deep.equal(throws(T.mismatch));
					expect(s.errors.map(report), name + ' once').to.deep.equal(once);
					// The view reads unreadable, with no report.
					expect(
						readProfileChannel(
							s.store,
							Buffer.from(s.channelId, 'hex'),
							[],
							(e) => s.errors.push(e)
						)?.view.unreadable,
						name
					).to.equal(true);
					expect(s.errors.map(report), name + ' no view report').to.deep.equal(
						once
					);
					void t;
				}
				// The refused round replayed through a member with no check before it.
				for (const [n, s] of w.pair.entries()) {
					const fresh = seated(s, before[n], s.channelId);
					expect(
						await outcome(() =>
							fresh.wallet.signAssetUpdateViews(
								eraRound(fresh, run.f, run.specs[2])
							)
						),
						`${w.name} ${s.name} replayed`
					).to.deep.equal(throws(T.mismatch));
					expect(
						fresh.store.transaction((tx) => tx.keys(NS + 'seed-mismatch/')),
						s.name
					).to.deep.equal([mismatchKey(finalDigest)]);
					expect(fresh.errors, s.name).to.have.length(1);
					expect((fresh.errors[0] as Error).message).to.equal(T.mismatch);
				}
			}
		});

		it('once both ids are known an exits receipt that does not read refuses the round, and the check is never skipped', async () => {
			const pair = pairOf(b().w1.devices, b().w1.confirmed);
			const run = paymentsOf(pair, b().w1.confirmed[0], 'PY4 exits');
			await runEraRound(pair, run.f, run.specs[0]);
			await runEraRound(pair, run.f, run.specs[1]);
			for (const s of pair) {
				const rows = without(rowsOf(s.store), partOf(s.attempt, 'exits'));
				const bare = seated(s, rows, s.channelId);
				expect(
					syncOutcome(() =>
						bare.wallet.checkAssetUpdate(eraRound(bare, run.f, run.specs[2]))
					),
					s.name
				).to.deep.equal(throws(T.record));
				expect(
					bare.store.transaction((tx) => tx.keys(NS + 'seed-mismatch/'))
				).to.deep.equal([]);
				// One side's rounds alone check no digest, so they need no receipt.
				expect(
					syncOutcome(() =>
						bare.wallet.checkAssetUpdate(
							eraRound(bare, run.f, {
								...run.specs[2],
								changes: (me) => [addOf(run.B, me, run.f.assetId)],
								htlcs: (me) => [htlcOf(run.B, me, run.f.assetId)]
							})
						)
					),
					s.name
				).to.deep.equal({ value: undefined });
			}
		});

		it('a side that never adds leaves its id unknown and the digest unchecked: its rounds pass over any prior digest, and its next reads 0', async () => {
			const pair = pairOf(b().w1.devices, b().w1.confirmed);
			const run = paymentsOf(
				pair,
				b().w1.confirmed[0],
				'PY4 one side',
				Buffer.alloc(32, 0x99)
			);
			await runEraRound(pair, run.f, run.specs[0]);
			await runEraRound(pair, run.f, run.specs[1]);
			const s3: RoundSpec = {
				...run.specs[2],
				changes: (me) => [addOf(run.B, me, run.f.assetId)],
				htlcs: (me) => [htlcOf(run.B, me, run.f.assetId)]
			};
			const { rounds } = await runEraRound(pair, run.f, s3);
			for (const s of pair) {
				const ledger = securedOf(s, rounds[s.me]).ledger;
				const offerer = run.A.offerer === s.me;
				expect(ledger.seed, s.name).to.deep.equal({
					digest: hex(Buffer.alloc(32, 0x99)),
					ids: offerer
						? { local: String(run.A.id) }
						: { peer: String(run.A.id) }
				});
				expect(ledger.next[offerer ? 'peer' : 'local'], s.name).to.equal('0');
				expect(
					s.store.transaction((tx) => tx.keys(NS + 'seed-mismatch/'))
				).to.deep.equal([]);
				const v = readProfileChannel(
					s.store,
					Buffer.from(s.channelId, 'hex'),
					[]
				)!.view;
				expect(v.fundings[0].next[offerer ? 'peer' : 'local'], s.name).to.equal(
					0n
				);
				expect(v.head?.stateNumber, s.name).to.equal(s3.state);
			}
		});
	});

	describe('PY5: payments lift', () => {
		let restore: () => void;
		beforeEach(() => {
			restore = withAssetEngine();
		});
		afterEach(() => restore());

		/** An HTLC the fake engine lists in its channel. */
		interface ListedHtlc {
			id: bigint;
			direction: unknown;
			paymentHash: Buffer;
			amountMsat: bigint;
			customRecords: Map<bigint, Buffer>;
			allocations: { assetId: string; units: bigint }[];
		}
		/** A started service whose node lists a channel of the profile `channelId` with KEY and `htlcs`, its store holding `rows`. */
		const paying = (
			channelId: string,
			rows: Rows,
			htlcs: ListedHtlc[] = []
		): { made: Started; payments: AssetPayments; id: Buffer } => {
			const made = startedService();
			const id = Buffer.from(channelId, 'hex');
			const channel = fakeProfileChannel(0x77, KEY.toString('hex'));
			for (const h of htlcs)
				(channel.state.htlcs as Map<string, ListedHtlc>).set(String(h.id), h);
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
		/** `pins`' answers as values: what a function, a quote or an HTLC gives, and each limit's units. */
		const summary = (
			out: Record<string, unknown>
		): Record<string, unknown> => ({
			...out,
			incoming: out.incoming,
			legGroup: shape(out.legGroup),
			price: shape(out.price),
			htlc: shape(out.htlc),
			limits: (
				out.limits as { assetId: Buffer; maxSend: bigint; maxReceive: bigint }[]
			).map((l) => [hex(l.assetId), l.maxSend, l.maxReceive])
		});
		/** What every payment reader gives over the channel: T5b1's eight. */
		const pins = async (
			channelId: string,
			rows: Rows,
			issuance: Buffer,
			htlcs: ListedHtlc[] = []
		): Promise<Record<string, unknown>> => {
			const { made, payments, id } = paying(channelId, rows, htlcs);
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
			made.clock.now += 700n;
			out.forward = hidden.forwardOver(stored, id, 7n);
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

		/** What the readers give over a channel whose view reads and is not held, by this side's free units and the peer's. */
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
		/** What the readers give over a channel none may take (T5b1's ER3). */
		const unpayable = (channelId: string): Record<string, unknown> => ({
			incoming: throws(T.profile),
			info: { local: 0n, remote: 0n },
			offered: [[channelId, 0n, 0n]],
			legGroup: throws(T.profile),
			readable: throws(T.profile),
			matches: false,
			price: throws(T.noChannel),
			bound: 1n,
			htlc: throws(T.profile),
			limits: [],
			forward: false,
			boundWithout: 1n
		});
		/** An HTLC this side offered, as the engine lists it. */
		const listed = (
			id: bigint,
			assetId: string,
			units: bigint
		): ListedHtlc => ({
			id,
			direction: native.channel.HtlcDirection.OFFERED,
			paymentHash: Buffer.alloc(32, 5),
			amountMsat: 355_000n,
			customRecords: new Map(),
			allocations: [{ assetId, units }]
		});

		it('a converted view is payable at the eight readers in both role worlds, and a held, mismatched or headless-held one is not', async () => {
			for (const { device: d, rows } of toAssets()) {
				const x = partsOf(rows, d.attempt);
				expect(
					summary(await pins(d.channelId, rows, Buffer.from(x.assetId, 'hex'))),
					d.name
				).to.deep.equal(
					payable(d.channelId, x.assetId, x.units.mine, x.units.theirs)
				);
			}
			for (const [n, d] of b().w1.devices.entries()) {
				const rows = b().w1.reconciling[n];
				const x = partsOf(rows, d.attempt);
				expect(
					await pins(d.channelId, rows, Buffer.from(x.assetId, 'hex')),
					d.name + ' reconciling'
				).to.deep.equal(unpayable(d.channelId));
			}
			// A mismatched seed: the row its refused round wrote.
			const pair = pairOf(b().w1.devices, b().w1.confirmed);
			const run = paymentsOf(
				pair,
				b().w1.confirmed[0],
				'PY5 mismatch',
				Buffer.alloc(32, 0x77)
			);
			await runEraRound(pair, run.f, run.specs[0]);
			await runEraRound(pair, run.f, run.specs[1]);
			for (const s of pair) {
				expect(
					syncOutcome(() =>
						s.wallet.checkAssetUpdate(eraRound(s, run.f, run.specs[2]))
					)
				).to.deep.equal(throws(T.mismatch));
				expect(
					await pins(
						s.channelId,
						rowsOf(s.store),
						Buffer.from(run.f.assetId, 'hex')
					),
					s.name + ' mismatched'
				).to.deep.equal(unpayable(s.channelId));
			}
			// The holds no head names, over the opened channel's asset opening.
			for (const h of b().h)
				for (const [n, d] of h.devices.entries()) {
					const rows = h.rows[n];
					const v = readProfileChannel(
						storeOf(rows).store,
						Buffer.from(d.channelId, 'hex'),
						[]
					)!.view;
					expect(v.held, `${h.name} ${d.name}`).to.equal(true);
					expect(
						await pins(d.channelId, rows, v.issuances[0]),
						`${h.name} ${d.name}`
					).to.deep.equal(unpayable(d.channelId));
				}
		});

		it("after a round in which only one side added, the view is payable at the eight readers on both devices, its free units less this side's listed offered HTLCs", async () => {
			const pair = pairOf(b().w1.devices, b().w1.confirmed);
			const run = paymentsOf(pair, b().w1.confirmed[0], 'PY5 one side');
			await runEraRound(pair, run.f, run.specs[0]);
			await runEraRound(pair, run.f, run.specs[1]);
			for (const s of pair) {
				const rows = rowsOf(s.store);
				const taker = s.me === run.A.offerer;
				// The taker's next id is past A, so its add at A's id plus 1 is
				// pending; the giver has not added, so every offered HTLC listed
				// is.
				const htlc = taker
					? listed(run.A.id + 1n, run.f.assetId, 10n)
					: listed(IDS[1 - run.A.offerer], run.f.assetId, 20n);
				const free = taker ? 520n : 50n;
				const peer = taker ? 70n : 530n;
				const v = readProfileChannel(s.store, Buffer.from(s.channelId, 'hex'), [
					{
						htlcId: htlc.id,
						direction: 'offered',
						paymentHash: htlc.paymentHash,
						wireAmountMsat: htlc.amountMsat,
						cltvExpiry: 0,
						customRecords: new Map(),
						allocations: htlc.allocations
					}
				])!.view;
				expect(v.fundings[0].next.local, s.name).to.equal(
					taker ? run.A.id + 1n : 0n
				);
				expect(
					v.free.map((f) => f.units),
					s.name
				).to.deep.equal([free]);
				expect(
					summary(
						await pins(s.channelId, rows, Buffer.from(run.f.assetId, 'hex'), [
							htlc
						])
					),
					s.name
				).to.deep.equal(payable(s.channelId, run.f.assetId, free, peer));
			}
		});

		it("the to-bitcoin guards and the conversion's ledger read the current era, its seed the era's: at the record's parent state the ledger answers the view at the seed with no round past it, and refuses with the ledger text after a round above it", async () => {
			const cases = [
				{
					name: 'world 1',
					pair: pairOf(b().w1.devices, b().w1.confirmed),
					rows: b().w1.confirmed
				},
				{ name: 'asset, plain, asset', ...apaPair() }
			];
			for (const c of cases) {
				const ledgers = (): {
					view: unknown;
					seed: bigint;
					current: unknown;
					at: Outcome;
				}[] =>
					c.pair.map((s) => {
						const host = new DualConversionHost(
							s.store,
							{ feerateMarginPerKw: 250 },
							() => undefined
						);
						const ledger = host.conversionLedger(s.channelId);
						const x = partsOf(c.rows[s.taker ? 1 : 0], s.attempt);
						return {
							view: ledger.view,
							seed: ledger.seed,
							current: readProfileChannel(
								s.store,
								Buffer.from(s.channelId, 'hex'),
								[]
							)?.view,
							at: syncOutcome(() =>
								conversionLedgerAt(
									ledger,
									String(x.record.parent.stateNumber),
									Buffer.from(x.assetId, 'hex')
								)
							)
						};
					});
				const before = ledgers();
				for (const [n, s] of c.pair.entries()) {
					const l = before[n];
					const x = partsOf(c.rows[s.taker ? 1 : 0], s.attempt);
					// The current era's view, read with no getter, and its seed.
					expect(l.view, `${c.name} ${s.name}`).to.deep.equal(l.current);
					expect(l.seed, `${c.name} ${s.name}`).to.equal(
						BigInt(x.record.parent.stateNumber)
					);
					expect(
						(l.view as { converted?: true }).converted,
						`${c.name} ${s.name}`
					).to.equal(true);
					// At the seed, no round past it: the ledger answers its view.
					expect(l.at, `${c.name} ${s.name}`).to.deep.equal({ value: l.view });
				}
				const run = paymentsOf(c.pair, c.rows[0], 'PY5 guards ' + c.name);
				await runEraRound(c.pair, run.f, run.specs[0]);
				for (const [n, l] of ledgers().entries()) {
					const s = c.pair[n];
					expect(l.view, `${c.name} ${s.name} after`).to.deep.equal(l.current);
					expect(l.seed, `${c.name} ${s.name} after`).to.equal(before[n].seed);
					// After a round above the seed the record's parent state is past.
					expect(l.at, `${c.name} ${s.name} after`).to.deep.equal(
						throws(T.ledger)
					);
				}
			}
		});
	});

	describe('PY6: the claims a round makes', () => {
		/** A world's rounds through s3, one offered and one received HTLC at each seat, and s4 retained to the peer's view only. */
		interface ClaimWorld {
			name: string;
			pair: Seat[];
			rows: Rows[];
			run: Payments;
			s3: Ran;
			s4: Ran;
		}
		const claimWorlds = async (): Promise<ClaimWorld[]> => {
			const out: ClaimWorld[] = [];
			for (const w of roundWorlds()) {
				const run = paymentsOf(w.pair, w.rows[0], 'PY6 ' + w.name);
				await runEraRound(w.pair, run.f, run.specs[0]);
				await runEraRound(w.pair, run.f, run.specs[1]);
				const s3 = await runEraRound(w.pair, run.f, run.specs[2]);
				const n = run.f.seed + 4n;
				const s4 = await runEraRound(
					w.pair,
					run.f,
					{
						state: n,
						digest: run.digest(n),
						priorDigest: run.digest(n - 1n),
						changes: () => [{ kind: 'fee', feeratePerKw: 300 }],
						htlcs: (me) => [
							htlcOf(run.B, me, run.f.assetId),
							htlcOf(run.C, me, run.f.assetId)
						]
					},
					'peer'
				);
				out.push({ ...w, run, s3, s4 });
			}
			return out;
		};
		let worlds: ClaimWorld[] | undefined;
		const claimsOf = async (): Promise<ClaimWorld[]> =>
			(worlds ??= await claimWorlds());
		const rowsAt = (w: ClaimWorld, s: Seat): Rows => w.rows[s.taker ? 1 : 0];

		it("recoverOutput above the seed: holder local and remote on the secured receipt, holder remote on the peer copy in flight, and a penalty on a revoked state, each with the era's owner and funding, in both role worlds and on asset, plain, asset", async () => {
			let claims = 0;
			for (const w of await claimsOf())
				for (const s of w.pair) {
					const rows = rowsAt(w, s);
					const round = w.s3.rounds[s.me];
					const secured = securedOf(s, round);
					const inFlight = w.s4.rounds[s.me];
					const copy = peerCopyOf(s, inFlight);
					const expected = {
						owner: conversionOwner(rows, s.attempt),
						funding: roundFunding(rows, s.attempt)
					};
					for (const [what, ctx] of [
						['holder local', roundClaim(s, rows, secured, round, 'local')],
						['holder remote', roundClaim(s, rows, secured, round, 'remote')],
						[
							'holder remote in flight',
							roundClaim(s, rows, copy, inFlight, 'remote')
						],
						['a penalty', roundClaim(s, rows, secured, round, 'remote', true)]
					] as const) {
						expect(
							await claimed(s, ctx),
							`${w.name} ${s.name} ${what}`
						).to.deep.equal(expected);
						claims++;
					}
					// This side's own commitment in flight is not yet secured.
					expect(
						await claimed(
							s,
							roundClaim(
								s,
								rows,
								{
									...copy,
									localProofs: secured.localProofs,
									localCommitment: secured.localCommitment
								},
								inFlight,
								'local'
							)
						),
						`${w.name} ${s.name}`
					).to.deep.equal(throws(T.round));
				}
			expect(claims).to.equal(24);
		});

		it("a claim names another era's funding or a state below the seed: refused, below the seed before any receipt is read; above the seed the era's candidate rule stands", async () => {
			for (const w of await claimsOf())
				for (const s of w.pair) {
					const rows = rowsAt(w, s);
					const round = w.s3.rounds[s.me];
					const ctx = roundClaim(s, rows, securedOf(s, round), round, 'local');
					const opened = rows[POINTER + s.channelId] !== undefined;
					// Another era's funding: on asset, plain, asset the opening's,
					// whose rounds hold no member there; with no opening, none.
					const [txid, index] = (
						opened ? openingOutpoint(rows, s.channelId) : 'bb'.repeat(32) + ':0'
					).split(':');
					const elsewhere = {
						...ctx,
						fundingLineage: [],
						update: {
							...ctx.update!,
							fundingTxid: txid,
							fundingOutputIndex: Number(index)
						},
						virtualPayout: {
							...ctx.virtualPayout!,
							fundingTxid: txid,
							fundingOutputIndex: Number(index)
						}
					};
					expect(
						await claimed(s, elsewhere),
						`${w.name} ${s.name}`
					).to.deep.equal(throws(opened ? T.noHolder : T.noDevice));
					for (const state of [
						String(w.run.f.seed - 1n),
						'0' + String(round.stateNumber)
					]) {
						s.counted.reset();
						expect(
							await claimed(s, {
								...ctx,
								update: { ...ctx.update!, stateNumber: state }
							}),
							`${w.name} ${s.name} at ${state}`
						).to.deep.equal(throws(T.noHolder));
						expect(
							s.counted.keys.filter((key) =>
								key.startsWith(SPLICE + 'update/')
							),
							`${w.name} ${s.name} at ${state}`
						).to.deep.equal([]);
					}
					// Above the seed with no round there.
					expect(
						await claimed(s, {
							...ctx,
							update: { ...ctx.update!, stateNumber: String(w.run.f.seed + 9n) }
						}),
						`${w.name} ${s.name}`
					).to.deep.equal(throws(T.round));
					// Above the seed the era's candidate rule stands, as at the seed:
					// this side's opener role, and where this device holds an
					// opening, the opening's own funding.
					expect(
						await claimed(s, {
							...ctx,
							candidate: {
								...ctx.candidate,
								isInitiator: !ctx.candidate.isInitiator
							}
						}),
						`${w.name} ${s.name} another role`
					).to.deep.equal(throws(T.candidate));
					if (opened)
						expect(
							await claimed(s, {
								...ctx,
								candidate: { ...ctx.candidate, fundingTxHex: PLAIN_OPENING }
							}),
							`${w.name} ${s.name} another opening`
						).to.deep.equal(throws(T.candidate));
				}
		});

		it("recoverHtlc on the era: its locator, with the opening check skipped for that era alone and its candidate rule in its place, for every kind; the opening keeps its check, and a restored device holding the era's locator as the opening row too; a restored device holding the era's row hands it with the flag (#2151 T7a)", async () => {
			const kinds: IAssetOpeningHtlcPayout['kind'][] = [
				'htlc_timeout',
				'htlc_success',
				'htlc_revocation',
				'htlc_second_level_timeout',
				'htlc_second_level_success',
				'second_level_delayed',
				'second_level_revocation'
			];
			for (const w of await claimsOf())
				for (const s of w.pair) {
					const rows = rowsAt(w, s);
					const [txid, index] = w.run.f.outpoint.split(':');
					const ctx = (
						over: Partial<IAssetOpeningHtlcPayout> = {}
					): IAssetOpeningHtlcPayout =>
						({
							walletGeneration: 5,
							candidate: candidateOf(s, rows),
							virtualPayout: {
								channelId: s.channelId,
								fundingTxid: txid,
								fundingOutputIndex: Number(index),
								stateNumber: String(w.s3.rounds[s.me].stateNumber),
								revocationPubkey: pub(53)
							},
							holder: 'local',
							...over
						}) as IAssetOpeningHtlcPayout;
					for (const kind of kinds)
						expect(
							await htlcHanded(s, ctx({ kind })),
							`${w.name} ${s.name} ${kind}`
						).to.deep.equal({
							owner: conversionLocator(rows, s.channelId, s.attempt),
							conversion: true
						});
					// The era's candidate rule: this side's opener role.
					expect(
						await htlcHanded(
							s,
							ctx({
								candidate: { ...candidateOf(s, rows), isInitiator: s.me !== 0 }
							})
						),
						`${w.name} ${s.name}`
					).to.deep.equal(throws(T.candidate));
					// A restored device holds the backup's locator only: no era is read.
					const restored = seated(s, {
						...rowsOf(s.store),
						'tap/channel/v1/restored': '1',
						['tap/recovery/v1/dual-opening/' + s.channelId]: JSON.stringify(
							conversionLocator(rows, s.channelId, s.attempt)
						)
					});
					expect(
						await htlcHanded(restored, ctx()),
						`${w.name} ${s.name} restored`
					).to.deep.equal({
						owner: conversionLocator(rows, s.channelId, s.attempt),
						conversion: false
					});
					// The era's row under the era locators' prefix (#2151 T7a).
					const record = JSON.parse(rows[attemptKey(s.attempt)]) as {
						finalDigest: string;
						isOpener: boolean;
					};
					const row = {
						...conversionLocator(rows, s.channelId, s.attempt),
						kind: 'conversion',
						finalDigest: record.finalDigest,
						isOpener: record.isOpener
					};
					const withRow = seated(s, {
						...rowsOf(s.store),
						'tap/channel/v1/restored': '1',
						['tap/recovery/v1/conversion-locator/' +
						s.channelId +
						'/' +
						record.finalDigest]: JSON.stringify(row)
					});
					expect(
						await htlcHanded(withRow, ctx()),
						`${w.name} ${s.name} restored with the row`
					).to.deep.equal({ owner: row, conversion: true });
					// The opening's funding: the opening's locator and its check.
					if (rows[POINTER + s.channelId] !== undefined) {
						const [o, i] = openingOutpoint(rows, s.channelId).split(':');
						const handed = await htlcHanded(
							s,
							ctx({
								virtualPayout: {
									...ctx().virtualPayout,
									fundingTxid: o,
									fundingOutputIndex: Number(i)
								}
							})
						);
						expect(handed, `${w.name} ${s.name} opening`).to.deep.include({
							conversion: false
						});
						expect(
							(handed as { owner: DualRecoveryLocator }).owner.openingOutpoint,
							`${w.name} ${s.name} opening`
						).to.equal(openingOutpoint(rows, s.channelId));
					}
				}
		});

		it("an opening's HTLC claim keeps its check of the engine's candidate against the opening's locator: another candidate funding is refused with the HTLC claim's text, and the opening's own answers", async function () {
			let ran = false;
			await exerciseUpdate.call(
				this,
				false,
				0,
				async (h: HtlcWorld): Promise<void> => {
					try {
						const { ctx } = plainClaim(h);
						const other = new Transaction();
						other.version = 2;
						other.addInput(Buffer.alloc(32, 9), 0);
						other.addOutput(
							Buffer.concat([Buffer.of(0x51, 0x20), Buffer.alloc(32, 8)]),
							100_000
						);
						expect(
							await outcome(() =>
								h.service.recoverHtlc({
									...ctx,
									candidate: { ...ctx.candidate, fundingTxHex: other.toHex() }
								})
							)
						).to.deep.equal(throws(T.htlc));
						expect(await h.service.recoverHtlc(ctx)).to.be.instanceOf(
							Transaction
						);
						ran = true;
					} finally {
						clearPayoutRows(h);
					}
				}
			);
			expect(ran, 'the world never reached its child').to.equal(true);
		});

		it("a real claim above the seed in both role worlds and on asset, plain, asset: holder local and remote on the secured receipt, holder remote on the peer copy in flight, and a penalty on the peer's commitment, each signed, published through the engine's receipt gate and imported by its receipt against the era's locator", async function () {
			const engine = enginePayouts();
			if (!engine) return this.skip();
			const claimSeats = (await claimsOf()).flatMap((w) =>
				w.pair.map((s) => ({ w, s }))
			);
			let signed = 0;
			for (const { w, s } of claimSeats) {
				const rows = rowsAt(w, s);
				const x = partsOf(rows, s.attempt);
				const round = w.s3.rounds[s.me];
				const secured = securedOf(s, round);
				// The peer's commitment of s4, which this device kept before
				// signing it and has not secured: the peer can publish it first.
				const inFlight = w.s4.rounds[s.me];
				const copy = peerCopyOf(s, inFlight);
				// The penalty's remedy key, from the update world's own secrets:
				// this side's revocation basepoint and the peer's point at the
				// round's state (BOLT 3), tweaked per funding, state and issuance.
				const peer = round.members[0].remote;
				const at = 70 + (1 - s.me) + 2 * Number(round.stateNumber);
				expect(pub(at), s.name).to.deep.equal(peer.point);
				const order = BigInt(
					'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
				);
				const scalar = (raw: Buffer): bigint => BigInt('0x' + hex(raw));
				const basepoint = pub(55 + s.me);
				const revocation = Buffer.from(
					(
						(scalar(secret(55 + s.me)) *
							scalar(encoding.sha256(Buffer.concat([basepoint, peer.point]))) +
							scalar(secret(at)) *
								scalar(
									encoding.sha256(Buffer.concat([peer.point, basepoint]))
								)) %
						order
					)
						.toString(16)
						.padStart(64, '0'),
					'hex'
				);
				expect(
					Buffer.from(ecc.pointFromScalar(revocation, true)!),
					s.name
				).to.deep.equal(peer.keys.revocationPubkey);
				const [fundingTxid, fundingIndex] = x.outpoint.split(':');
				const remedy = (assetId: string): Buffer => {
					const index = Buffer.alloc(4),
						height = Buffer.alloc(8);
					index.writeUInt32BE(Number(fundingIndex));
					height.writeBigUInt64BE(round.stateNumber);
					return Buffer.from(
						ecc.privateAdd(
							revocation,
							encoding.taggedHash(
								'Beignet/AssetPayoutRevocation/v1',
								Buffer.concat([
									peer.keys.revocationPubkey,
									unhex(s.channelId),
									unhex(fundingTxid),
									index,
									height,
									unhex(assetId)
								])
							)
						)!
					);
				};
				for (const [holder, ctx] of [
					['local', roundClaim(s, rows, secured, round, 'local')],
					['remote', roundClaim(s, rows, secured, round, 'remote')],
					['remote in flight', roundClaim(s, rows, copy, inFlight, 'remote')],
					[
						'a penalty',
						roundClaim(s, rows, secured, round, 'remote', true, {
							revocation: {
								signVirtual: (assetId: string, digest: Buffer): Buffer =>
									Buffer.from(ecc.signSchnorr(digest, remedy(assetId)))
							}
						})
					]
				] as const) {
					const env = s.x.env;
					await env.wallet.broadcast(proof.decodeTx(ctx.parent.toBuffer()));
					const chain = s.p.s.wallet.chain as unknown as {
						isAnchorUnspent(
							op: { hash: Buffer; index: number },
							script: Buffer
						): Promise<boolean>;
					};
					const unspent = chain.isAnchorUnspent;
					const bound = unspent.bind(chain);
					chain.isAnchorUnspent = async (op, pk): Promise<boolean> =>
						op.hash.equals(ctx.parent.getHash())
							? !!ctx.parent.outs[op.index]?.script.equals(pk)
							: bound(op, pk);
					const freighter = s.p.s.wallet.freighter as unknown as Record<
						string,
						unknown
					>;
					const importProof = freighter.importProof;
					freighter.importProof = async (): Promise<object> => ({});
					try {
						const payout = await s.wallet.recoverOutput(ctx);
						expect(payout, `${s.name} ${holder}`).to.be.instanceOf(Transaction);
						const key = payoutKey(
							s.channelId,
							ctx.parent.getId(),
							ctx.outputIndex
						);
						const record = JSON.parse(
							s.store.transaction((tx) => tx.get(key))!
						) as PendingPayout;
						expect(record.fundingLineage, s.name).to.deep.equal(
							ctx.fundingLineage
						);
						expect(
							s.wallet.outputRecoveryReceipt(
								s.channelId,
								ctx.parent.getId(),
								ctx.outputIndex,
								payout!
							),
							`${s.name} ${holder} gate`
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
							`${s.name} ${holder} published`
						).to.equal(payout!.getId());
						const sweep = proof.decodeTx(payout!.toBuffer());
						await env.wallet.broadcast(sweep);
						await env.chain.waitForConfirmation(sweep, 1);
						const locator = s.store.transaction((tx) =>
							originalDualRecoveryLocator(tx, s.channelId, x.outpoint)
						)!;
						expect(locator.openingOutpoint, s.name).to.equal(x.outpoint);
						await verifyPayoutReceipt(
							s.p.s.wallet,
							locator,
							payout!,
							readPayoutReceipt(
								locator,
								ctx.parent.getId(),
								ctx.outputIndex,
								payout!,
								kept!.receipt
							)
						);
						expect(
							await engine.confirmAssetPayout(
								storage,
								s.wallet,
								s.channelId,
								ctx.parent.getId(),
								ctx.outputIndex
							)(payout!),
							`${s.name} ${holder} imported`
						).to.equal(true);
						signed++;
					} finally {
						chain.isAnchorUnspent = unspent;
						freighter.importProof = importProof;
					}
				}
			}
			expect(signed).to.equal(24);
		});

		it("an HTLC over the era is claimed end to end on a channel opened plain: the taker's offered HTLC through its presigned second-level timeout and its received one through the second-level success, each then the child's delayed output, published through the engine's receipt gate, its proof verified to the minted issuance and imported by its receipt", async function () {
			const w = (await claimsOf())[0];
			const s = w.pair.find((p) => p.taker)!;
			const rows = rowsAt(w, s);
			const x = partsOf(rows, s.attempt);
			const round = w.s3.rounds[s.me];
			const funding = round.members[0];
			const holder = funding.local,
				keys = holder.keys;
			const commitment = Transaction.fromHex(w.s3.exact[s.me].local.toHex());
			const evidence = w.s3.evidence[s.me].local;
			const env = s.x.env;
			await env.wallet.broadcast(proof.decodeTx(commitment.toBuffer()));
			await env.chain.waitForConfirmation(
				proof.decodeTx(commitment.toBuffer())
			);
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
			// This holder's keys at its point, by its opener index: the
			// basepoints of the update world's channel.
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
			const [txid, outputIndex] = x.outpoint.split(':');
			const confirmed = new Set<string>([commitment.getId()]);
			const own = s.p.s.wallet;
			const spent: Transaction[] = [commitment];
			const chain = Object.assign(Object.create(own.chain), {
				isAnchorUnspent: async (
					out: asset.OutPoint,
					pk: Buffer
				): Promise<boolean> =>
					spent.some(
						(tx) =>
							confirmed.has(tx.getId()) &&
							out.hash.equals(tx.getHash()) &&
							pk.equals(tx.outs[out.index]?.script ?? Buffer.alloc(0))
					),
				transactionStatus: async (
					id: Buffer
				): Promise<'confirmed' | 'absent'> =>
					confirmed.has(Buffer.from(id).reverse().toString('hex'))
						? 'confirmed'
						: 'absent'
			}) as AssetLightningWallet['chain'];
			const service = new DualFundingWallet(
				{ ...own, chain },
				s.store,
				{} as DualFundingPolicy,
				{} as AssetLightningStartOptions
			);
			let claims = 0;
			try {
				for (const offered of [true, false]) {
					const n = holder.htlcs.findIndex(
						(h) =>
							h.offeredBy === (offered ? 'local' : 'peer') &&
							h.allocations.length > 0
					);
					const htlc = holder.htlcs[n],
						output = holder.htlcOutputs[n],
						index = output.outputIndex;
					const preimage = offered ? undefined : w.run.C.preimage;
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
					if (offered) env.chain.mine(htlc.cltvExpiry);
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
					delayed.addOutput(
						Buffer.of(0x51),
						Math.max(child.outs[0].value - 450, 0)
					);
					const virtTrees = [
						tapchannel.createScriptTree(keys.revocationPubkey, [
							output.tree.success,
							output.tree.timeout
						]),
						tapchannel.createScriptTree(keys.revocationPubkey, [second.delay])
					].map((tree) => tapchannel.tweakHtlcTree(tree, htlc.id));
					const units = Number(htlc.allocations[0].units);
					const signVirtual: IAssetOpeningHtlcPayout['signVirtual'] = (
						request
					) => {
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
					const context: IAssetOpeningHtlcPayout = {
						candidate: candidateOf(s, rows),
						walletGeneration: 5,
						fundingLineage: [
							{
								parentTxid: x.exits.parent.fundingTxid,
								parentOutputIndex: x.exits.parent.outputIndex,
								fundingTxid: txid,
								fundingOutputIndex: Number(outputIndex),
								fundingTxHex: funding.funding.fundingTxHex
							}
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
						kind: offered
							? 'htlc_second_level_timeout'
							: 'htlc_second_level_success',
						htlc,
						keys,
						toSelfDelay: holder.toSelfDelay,
						childSignatureIndex: n,
						peerHtlcSignatures: evidence.htlcSignatures,
						fundingProofs: funding.fundingProofs,
						exitProofs: evidence.proofs,
						secondLevelTemplate: template,
						transaction: child,
						...(preimage && { preimage }),
						signVirtual,
						signSweep(tx) {
							expect(tx.getId()).to.equal(child.getId());
							return child.ins[0].witness;
						}
					};
					const name = offered ? 'timeout' : 'success';
					const spend = await service.recoverHtlc(context);
					expect(spend?.toHex(), name).to.equal(child.toHex());
					const minedChild = proof.decodeTx(child.toBuffer());
					await env.wallet.broadcast(minedChild);
					await env.chain.waitForConfirmation(minedChild, holder.toSelfDelay);
					confirmed.add(child.getId());
					spent.push(child);
					const result = await service.recoverHtlc({
						...context,
						kind: 'second_level_delayed',
						parent: child,
						outputIndex: 0,
						transaction: delayed,
						signSweep(tx) {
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
					});
					expect(result, name).to.be.instanceOf(Transaction);
					expect(result!.ins[0].hash, name).to.deep.equal(child.getHash());
					const row = s.store.transaction((tx) =>
						tx.get(payoutKey(s.channelId, child.getId(), 0))
					);
					expect(row, name + ' the payout record').to.be.a('string');
					const record = JSON.parse(row!) as PendingPayout;
					expect(record.fundingLineage, name).to.deep.equal(
						context.fundingLineage
					);
					const files = record.files.map((f) =>
						proof.decodeFile(Buffer.from(f, 'base64'))
					);
					// The engine's receipt gate before it publishes the claim:
					// the record's lineage names the era, whose locator answers.
					expect(
						service.outputRecoveryReceipt(
							s.channelId,
							child.getId(),
							0,
							result!
						),
						name + ' gate'
					).to.deep.equal(
						payoutReceiptBytes(s.channelId, child.getId(), 0, record)
					);
					const gate = enginePayouts();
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
					if (gate)
						expect(
							gate
								.retainAssetPayout(
									storage,
									service,
									s.channelId,
									child.getId(),
									0,
									result!
								)
								.getId(),
							name + ' published'
						).to.equal(result!.getId());
					await env.wallet.broadcast(proof.decodeTx(result!.toBuffer()));
					await tapgarden.refreshChainInclusion(chain, { files }, 1);
					const v = await proof.verifyFile(
						files[0],
						s.x.w.minted.verification.context
					);
					expect(v.outPoint, name).to.deep.equal({
						hash: result!.getHash(),
						index: 0
					});
					expect(v.asset.amount, name).to.equal(BigInt(units));
					expect(hex(asset.assetId(v.asset)), name).to.equal(x.assetId);
					// Its import by the receipt, against the era's locator.
					if (gate) {
						await env.chain.waitForConfirmation(
							proof.decodeTx(result!.toBuffer()),
							1
						);
						confirmed.add(result!.getId());
						const freighter = own.freighter as unknown as Record<
							string,
							unknown
						>;
						const importProof = freighter.importProof;
						freighter.importProof = async (): Promise<object> => ({});
						try {
							expect(
								await gate.confirmAssetPayout(
									storage,
									service,
									s.channelId,
									child.getId(),
									0
								)(result!),
								name + ' imported'
							).to.equal(true);
						} finally {
							freighter.importProof = importProof;
						}
					}
					claims++;
				}
			} finally {
				service.close();
			}
			expect(claims).to.equal(2);
		});
	});

	describe("PY7: the head search stops at a stuck conversion's seed", () => {
		it('a constructed agreement and receipt above the ceiling of an opening a stuck conversion left current are never read as its head', () => {
			for (const [n, d] of b().b1.devices.entries()) {
				const rows = b().b1.stuck[n];
				const era = eras.readAssetEra(rowsFn(rows), d.channelId)!;
				expect(era.hold, d.name).to.equal('stuck');
				expect(era.ceiling, d.name).to.equal(0n);
				const above = storeOf(rows);
				const outpoint = openingOutpoint(rows, d.channelId);
				for (const h of [1n, 2n])
					retainSplice(
						above.store,
						`update/${d.channelId}/${h}/agreement`,
						digestAt('PY7', h)
					);
				const digest = hex(digestAt('PY7', 2n));
				retainSplice(
					above.store,
					`update/${d.channelId}/2/${digest}/retained`,
					encodedRetained(d.channelId, digest, 2n, outpoint)
				);
				// The search itself: its ceiling hides every height above it.
				expect(
					profileUpdateHead(above.store, d.channelId, 1n),
					d.name
				).to.deep.equal({
					stateNumber: 2n,
					digest
				});
				expect(
					profileUpdateHead(above.store, d.channelId, 1n, 0n),
					d.name
				).to.equal(undefined);
				expect(
					profileUpdateHead(above.store, d.channelId, 1n, 1n),
					d.name
				).to.deep.equal(undefined);
				// The view of the held opening: as with no round planted.
				const id = Buffer.from(d.channelId, 'hex');
				expect(readProfileChannel(above.store, id, []), d.name).to.deep.equal(
					readProfileChannel(storeOf(rows).store, id, [])
				);
			}
		});
	});
});

/** A final taproot channel type, which the engine's plain builder runs. */
const FINAL_TYPE = '0100000000000000000000';
/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
const channelIdOf = (a: Buffer, c: Buffer): string =>
	hex(
		encoding.sha256(Buffer.concat(Buffer.compare(a, c) <= 0 ? [a, c] : [c, a]))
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
type Engine = NonNullable<ReturnType<typeof internals>>;
interface Round {
	hostViews(): IAssetConversionHostExitViews;
	evidence: WeakMap<object, unknown>;
}
/**
 * T3b's fake round, as T5b2's E15 makes it: an `Object.create` of the
 * engine's conversion signature round, its field initializers not run, so
 * `evidence` is set by hand, with the fields `hostViews` reads. Its views
 * are the engine's own commitments, so a receipt the host retains over
 * them is one the engine's record writer and its verify rebuild.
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
/** One side of the engine's world: its rows under the engine's channel id, its retained receipt, its opening and terms. */
interface EngineSide {
	s: WorldSide;
	channelId: string;
	rows: Rows;
	receipt: IAssetConversionExitReceipt;
	opening: Record<string, unknown>;
	terms: Record<string, unknown>;
}
/**
 * T5b2's engine world (T3b's E5 world), with the taker's opening role and
 * the parent's state N its own: a conversion to an asset over a plain
 * opening of the engine's form, each side's exits signed, verified and
 * retained over its fake round's views, so its receipt's commitments are
 * the engine's. The side's attempt rows are read as the engine's channel's.
 */
const engineWorld = async (
	engine: Engine,
	o: {
		takerRole: 'opener' | 'acceptor';
		parentState: string;
		attempt: number;
	}
): Promise<{ w: World; sides: EngineSide[] }> => {
	const w = await conversionWorld({
		plan: true,
		toAsset: true,
		parentChannelType: FINAL_TYPE,
		takerRole: o.takerRole,
		parentState: o.parentState,
		attempt: o.attempt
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
		funding.addOutput(engineFundingScript(keys[0], keys[1]), 1_000_000);
		const opening = {
			channelId: channelIdOf(
				Buffer.from(base(me).revocationBasepoint, 'hex'),
				Buffer.from(base(1 - me).revocationBasepoint, 'hex')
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
		const retained = await s.host.retainConversionExits(
			ctxOf(s),
			v,
			copyExact(exactOf(w, s, f, evidence, v))
		);
		const id = opening.channelId as string;
		out.push({
			s,
			channelId: id,
			rows: transplant(rowsOf(s.store), hex(w.attempt), id),
			receipt: { ...retained, channelId: id },
			opening,
			terms
		});
	}
	return { w, sides: out };
};
/** Two valid public nonces, 66 bytes each, as a seed's nonces must be. */
const NONCES = [
	Buffer.concat([pub(1), pub(2)]),
	Buffer.concat([pub(3), pub(4)])
];
/**
 * The record writer's input for a side's seed (SQL:5797-5817) from its own
 * `exits` receipt: the member is the candidate branch less `type` and
 * `feeratePerKw`, `feerate` is the branch's `feeratePerKw`, the state is
 * the receipt's decimal string, the next ids are `ids` (this side's, its
 * peer's), and at N >= 1 both revocations, the peer's naming its next point.
 */
const recordInput = (
	engine: Engine,
	channelId: string,
	isOpener: boolean,
	receipt: IAssetConversionExitReceipt,
	ids: { local: string; peer: string },
	revocations: { localRevoke?: string; peerRevoke?: string },
	peerNext: Buffer
): Record<string, unknown> & { seed: Record<string, unknown> } => {
	const b = receipt.candidate as IAssetExitBranch;
	const { type: _type, feeratePerKw, ...member } = b;
	const input = {
		kind: 'channel-type',
		type: 'asset',
		channelType: engine.claims!.assetSpliceRecoveryType,
		stateNumber: receipt.stateNumber,
		funding: copyJson(b.funding),
		parent: {
			txid: receipt.parent.fundingTxid,
			outputIndex: receipt.parent.outputIndex
		},
		seed: {
			members: [copyJson(member)],
			feerate: feeratePerKw,
			nextLocalId: ids.local,
			nextPeerId: ids.peer,
			htlcs: [],
			peerNextPoint: hex(peerNext),
			peerNonces: [hex(NONCES[0])],
			localNonces: [hex(NONCES[1])],
			...revocations,
			digest: ''
		} as Record<string, unknown>
	};
	input.seed.digest = engine.seed!.finalAssetSeedDigest(
		channelId,
		isOpener,
		input
	);
	return input;
};
/** A stub of the engine's storage holding one asset `channel-type` record of `id` and no journal (E13, E14a). */
const recordStore = (id: string, record: Record<string, unknown>): object => ({
	loadFinalChannelTypeRecords: (channel: string): unknown[] =>
		channel === id ? [record] : [],
	readAssetSpliceJournal: (): { records: unknown[] } => ({ records: [] })
});

describe("the engine's seed rules (#2151 T5b3, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);

	it("E12: over each role row at N = 0 and N = 4, with ids 5 (the opener's) and 9 (the acceptor's), the host's seed digest from its exits receipt is the engine's over the record writer's own input, which verifyFinalChannelTypeSeed accepts; swapping any one pair gives another digest", async function () {
		const engine = internals();
		if (!engine?.round || !engine.seed || !engine.claims || !revocable())
			return this.skip();
		const rows = new Set<string>();
		let attempt = 0xd1;
		for (const parentState of ['0', '4'])
			for (const takerRole of ['opener', 'acceptor'] as const) {
				const e = await engineWorld(engine, {
					takerRole,
					parentState,
					attempt: attempt++
				});
				for (const side of e.sides) {
					const name = `N = ${parentState}, the taker the ${takerRole}, ${side.s === e.w.taker ? 'taker' : 'giver'}`;
					const r = side.receipt;
					const b = r.candidate as IAssetExitBranch;
					const isOpener = side.s.ctx.isOpener;
					const me = isOpener ? 0 : 1;
					const ids = { local: String(IDS[me]), peer: String(IDS[1 - me]) };
					const N = BigInt(r.stateNumber);
					expect(String(N), name).to.equal(parentState);
					// Distinct values in every pair, so an order mistake shows.
					expect(b.localRecovery.localBalanceMsat, name).not.to.equal(
						b.localRecovery.remoteBalanceMsat
					);
					expect(
						Transaction.fromHex(b.localCommitment).getId(),
						name
					).not.to.equal(Transaction.fromHex(b.remoteCommitment).getId());
					const era = eras.claimEra(
						rowsFn(side.rows),
						keysFn(side.rows),
						side.channelId,
						b.fundingTxid + ':' + b.outputIndex
					) as eras.ConversionEra;
					expect(era?.kind, name).to.equal('conversion');
					const peerNext = updatePoint(1 - me, Number(N) + 1);
					const revoke = (next: Buffer): string =>
						hex(
							engine.seed!.encodeRevokeAndAckMessage({
								channelId: Buffer.from(side.channelId, 'hex'),
								perCommitmentSecret: Buffer.alloc(32, 7),
								nextPerCommitmentPoint: next,
								nextLocalNonces: [
									{
										fundingTxid: Transaction.fromHex(
											b.funding.fundingTxHex
										).getHash(),
										nonce: NONCES[0]
									}
								]
							})
						);
					const revocations =
						N === 0n
							? {}
							: {
									localRevoke: revoke(updatePoint(me, Number(N) + 1)),
									peerRevoke: revoke(peerNext)
								};
					const input = recordInput(
						engine,
						side.channelId,
						isOpener,
						r,
						ids,
						revocations,
						peerNext
					);
					const host = eras.conversionSeedDigest(era, ids);
					expect(host, name).to.equal(input.seed.digest);
					rows.add(`${isOpener}/${side.s.ctx.isInitiator}/${parentState}`);
					const member = (input.seed.members as IAssetExitBranch[])[0];
					engine.seed.verifyFinalChannelTypeSeed(side.channelId, input, {
						candidate: side.opening,
						terms: side.terms,
						localPoint: Buffer.from(member.localRecovery.point, 'hex'),
						peerPoints: [
							Buffer.from(member.remoteRecovery.point, 'hex'),
							peerNext
						],
						nextLocalId: ids.local,
						nextPeerId: ids.peer,
						revocations
					});
					// Each pair swapped, at the host and the engine alike.
					const swapped = (change: (b: IAssetExitBranch) => void): Rows =>
						edited(side.rows, partOf(hex(e.w.attempt), 'exits'), (x) => {
							const copy = copyJson(
								x
							) as unknown as IAssetConversionExitReceipt;
							change(copy.candidate as IAssetExitBranch);
							return copy;
						});
					const digests = new Set<string>([host!]);
					for (const [pair, change] of [
						[
							'balances',
							(c: IAssetExitBranch): void => {
								const l = c.localRecovery.localBalanceMsat;
								c.localRecovery.localBalanceMsat =
									c.localRecovery.remoteBalanceMsat;
								c.localRecovery.remoteBalanceMsat = l;
							}
						],
						[
							'commitments',
							(c: IAssetExitBranch): void => {
								const l = c.localCommitment;
								c.localCommitment = c.remoteCommitment;
								c.remoteCommitment = l;
							}
						]
					] as const) {
						const at = swapped(change);
						const changed = eras.claimEra(
							rowsFn(at),
							keysFn(at),
							side.channelId,
							b.fundingTxid + ':' + b.outputIndex
						) as eras.ConversionEra;
						const d = eras.conversionSeedDigest(changed, ids)!;
						expect(d, name + ' ' + pair).to.equal(
							recordInput(
								engine,
								side.channelId,
								isOpener,
								JSON.parse(at[partOf(hex(e.w.attempt), 'exits')]),
								ids,
								revocations,
								peerNext
							).seed.digest
						);
						digests.add(d);
					}
					const idsSwapped = eras.conversionSeedDigest(era, {
						local: ids.peer,
						peer: ids.local
					})!;
					expect(idsSwapped, name + ' ids').to.equal(
						recordInput(
							engine,
							side.channelId,
							isOpener,
							r,
							{ local: ids.peer, peer: ids.local },
							revocations,
							peerNext
						).seed.digest
					);
					digests.add(idsSwapped);
					expect(digests.size, name).to.equal(4);
				}
			}
		expect([...rows].sort()).to.deep.equal([
			'false/false/0',
			'false/false/4',
			'false/true/0',
			'false/true/4',
			'true/false/0',
			'true/false/4',
			'true/true/0',
			'true/true/4'
		]);
	});

	it("E13: the engine's seed height is the host's era seed at N = 0, N = 4 and the staging's 7, and a splice binds no prior at a seed of 0, the seed's digest at N >= 1: the splice's rule, not a round's, whose first prior is the seed's digest at every N", async function () {
		const engine = internals();
		if (!engine?.seed || !revocable()) return this.skip();
		built ??= await build();
		const d = built.w1.devices[0];
		for (const N of ['0', '4', '7']) {
			let rows = built.w1.confirmed[0];
			if (N !== '7')
				rows = edited(
					edited(
						edited(rows, eraKey(d.channelId), (h) => ({
							...h,
							stateNumber: N
						})),
						attemptKey(d.attempt),
						(r) => ({
							...r,
							parent: {
								...(r.parent as Record<string, unknown>),
								stateNumber: N
							}
						})
					),
					partOf(d.attempt, 'exits'),
					(e) => ({ ...e, stateNumber: N })
				);
			const era = eras.readAssetEra(rowsFn(rows), d.channelId)!;
			const x = partsOf(rows, d.attempt);
			const digest = hex(engineSeedDigest(rows, d.attempt, d.channelId, IDS));
			const store = recordStore(d.channelId, {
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
					members: [],
					feerate: x.b.feeratePerKw,
					nextLocalId: String(IDS[0]),
					nextPeerId: String(IDS[1]),
					htlcs: [],
					digest
				}
			});
			expect(
				engine.seed.currentAssetSeedHeight(store, d.channelId),
				N
			).to.equal(era.seed.stateNumber);
			const history = engine.seed.assetUpdateHistory(store, d.channelId);
			const seed = history.states.get(era.seed.stateNumber);
			expect(seed?.digest, N).to.equal(digest);
			expect(
				engine.seed.spliceBoundDigest(history.seedHeight, seed),
				N
			).to.equal(N === '0' ? undefined : digest);
		}
	});

	it("E14a: at N = 0 and N = 4 the engine's seed state binds the seed's digest as the next round's prior, and its ledger refuses any add whose id is not the seed's next, taking 5 and 9 with next 6 and 10", function () {
		const engine = internals();
		if (!engine?.seed) return this.skip();
		const id = 'e1'.repeat(32);
		const limits = {
			htlcMinimumMsat: '1',
			maxHtlcValueInFlightMsat: '100000000000',
			maxAcceptedHtlcs: 30,
			channelReserveSats: '0'
		};
		for (const N of ['0', '4']) {
			const digest = 'ab'.repeat(31) + N.padStart(2, '0');
			const store = recordStore(id, {
				kind: 'channel-type',
				type: 'asset',
				channelType: '00',
				stateNumber: N,
				funding: { fundingTxHex: '00', fundingOutputIndex: 0 },
				parent: { txid: 'cc'.repeat(32), outputIndex: 0 },
				seed: {
					members: [],
					feerate: 253,
					nextLocalId: '5',
					nextPeerId: '9',
					htlcs: [],
					digest
				}
			});
			const state = engine.seed
				.assetUpdateHistory(store, id)
				.states.get(BigInt(N))!;
			expect(
				{
					height: state.height,
					digest: state.digest,
					nextLocalId: state.nextLocalId,
					nextPeerId: state.nextPeerId
				},
				N
			).to.deep.equal({ height: N, digest, nextLocalId: '5', nextPeerId: '9' });
			const add = (offeredBy: 'local' | 'peer', htlcId: bigint): unknown => ({
				kind: 'add',
				htlc: {
					id: htlcId,
					offeredBy,
					amountMsat: 2_000_000n,
					paymentHash: Buffer.alloc(32, 6),
					cltvExpiry: 500,
					allocations: []
				}
			});
			const apply = (changes: unknown[]): Outcome =>
				syncOutcome(
					() =>
						engine.seed!.applyAssetChanges(
							changes,
							state,
							[],
							{ isInitiator: true },
							{ commitmentFeeratePerKw: 253 },
							{ local: limits, remote: limits },
							100
						).next
				);
			for (const [offeredBy, ids] of [
				['local', [0n, 4n, 6n]],
				['peer', [0n, 8n, 10n]]
			] as const)
				for (const htlcId of ids)
					expect(
						apply([add(offeredBy, htlcId)]),
						`${N} ${offeredBy} ${htlcId}`
					).to.deep.equal(throws('Invalid or near-expiry asset HTLC'));
			expect(apply([add('local', 5n), add('peer', 9n)]), N).to.deep.equal({
				value: { local: 6n, peer: 10n }
			});
		}
	});
});

describe('the payment rules that read no world (#2151 T5b3)', () => {
	it("SCAN: the payment era only in the era module and the update state, the hold scan only there and in the view, the seed mismatch row only through the era module, and the seed's text one of the round's own", () => {
		const dir = path.join(__dirname, '..', 'src');
		const source = (file: string): string =>
			fs.readFileSync(path.join(dir, file), 'utf8');
		const callers = (pattern: RegExp): string[] =>
			fs
				.readdirSync(dir)
				.sort()
				.filter((file) => pattern.test(source(file)));
		expect(callers(/\bpaymentEra\b/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-dual-update-state.ts'
		]);
		expect(callers(/\bheadlessHold\b/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-profile-view.ts'
		]);
		// A conversion era's splice children (#2151 T5b4a): one reader, which
		// the rounds and the view share, and one reader of a child's receipt
		// by its digest, which the claim era's walk and shape (iii) share.
		expect(callers(/\bconversionChildren\(/)).to.deep.equal([
			'lightning-dual-update-state.ts',
			'lightning-profile-view.ts'
		]);
		expect(callers(/\beraChildReceipt\b/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-dual-funding.ts'
		]);
		expect(callers(/seed-mismatch\//)).to.deep.equal([
			'lightning-asset-era.ts'
		]);
		expect(
			callers(/\b(?:recordSeedMismatch|conversionSeedDigest)\b/)
		).to.deep.equal(['lightning-asset-era.ts', 'lightning-dual-update.ts']);
		expect(callers(/\bseedMismatched\b/)).to.deep.equal([
			'lightning-asset-era.ts',
			'lightning-dual-update.ts',
			'lightning-profile-view.ts'
		]);
		expect(eras.SEED_MISMATCH).to.equal(T.mismatch);
		expect(CHECK_TEXTS.has(T.mismatch)).to.equal(true);
	});
});
