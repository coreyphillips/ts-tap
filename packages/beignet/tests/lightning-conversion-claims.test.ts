import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { createHash } from 'crypto';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { lightning, proof, tapchannelmsg, type TapError } from 'ts-tap';
import { lightningStore } from '../src/lightning';
import * as eras from '../src/lightning-asset-era';
import { assetLightningBackup } from '../src/lightning-backup';
import type {
	ConversionLocalPlan,
	ConversionProposal
} from '../src/lightning-conversion-propose';
import {
	conversionRecoveryPrefix,
	dualRecoveryPrefix,
	originalDualRecoveryLocator,
	type DualRecoveryLocator
} from '../src/lightning-dual-backup';
import {
	DualFundingWallet,
	type FinalOpeningFunding
} from '../src/lightning-dual-funding';
import {
	bytes,
	hex,
	ownedScript,
	pack,
	unbytes,
	unhex,
	unpack,
	type DualFundingPolicy,
	type LocalPlan,
	type Proposal
} from '../src/lightning-dual-funding-data';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import { retainSplice } from '../src/lightning-dual-splice-store';
import {
	payoutReceiptBytes,
	readPayoutReceipt,
	verifyPayoutReceipt
} from '../src/lightning-dual-payout-receipt';
import {
	scripts,
	type IAssetConversionExitReceipt,
	type IAssetConversionHostExitViews,
	type IAssetConversionRevert,
	type IAssetExitBranch,
	type IAssetOpeningHtlcPayout,
	type IAssetOpeningPayout,
	type IOpeningCandidate,
	type WalletFundingHop
} from '../src/lightning-engine';
import type {
	AssetLightningStartOptions,
	AssetLightningWallet
} from '../src/lightning-service';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { CHANNEL } from './lightning-conversion-fixture';
import { OUTPUT_PREFIX, ownedRowsOf } from './lightning-conversion-owned-row';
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
	exitViews,
	finalDigestOf,
	finalized,
	type ExactCommitments,
	type Finalized,
	type World,
	type WorldSide
} from './lightning-conversion-world';
import {
	clearPayoutRows,
	plainClaim,
	type HtlcWorld
} from './lightning-dual-htlc-recovery-fixture';
import {
	base,
	bp,
	point as updatePoint
} from './lightning-dual-update-fixture';
import { exerciseUpdate } from './lightning-dual-update-world';
import { internals } from './lightning-engine-internals';
import { fakeBackend } from './lightning-fakes';

// The HTLC world's fixture builds taproot outputs: this bitcoinjs-lib needs
// its curve when the file runs alone.
initEccLib(ecc);

/*
 * Claims on a converted channel, by funding (#2151 T5b2, contract v1.2
 * section 4). After a conversion a commitment can spend any era's funding:
 * the opening's, before or after; the conversion's candidate, before its
 * lock or never adopted (i); the record's funding at the seed (ii); and a
 * past era's (iv). Each claim finds the era its funding belongs to over the
 * channel's attempt records, never the `era/` head (CL1), and builds from
 * that era's receipt and owner (CL2), its locator and its receipt gate
 * (CL3), also while the channel is held (CL4); the engine's own views give
 * those shapes, and a mined commitment signs (E15). The worlds are T4a2's
 * chain staging, T4b2's revert and T4b3's late settle, with T5b1's
 * stand-ins: a channel opened plain is the world's channel CHANNEL, with no
 * opening; a channel opened with an asset is SF's opened channel, whose rows
 * each to-bitcoin world's devices hold.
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

/** The texts section 3 names, each an existing one, with its site. */
const T = {
	/** DF:928. */
	noDevice: 'Missing original update payout device',
	/** DF:1000. */
	noOwner: 'Missing original splice payout owner',
	/** DF:577. */
	candidate: 'Unexpected dual funding candidate',
	/** DU:778. */
	noHolder: 'Missing updated holder recovery evidence',
	/** DF:964. */
	holder: 'Observed updated payout differs from the retained holder',
	/** DF:976. */
	payout: 'Updated output has no matching local payout',
	/** SX:637. */
	noSplice: 'No retained splice commitments',
	/** DF:1022-1023. */
	splice:
		'Observed splice payout differs from its retained funding and holder proofs',
	/** DP:542, the lineage refusal's. */
	lineage: 'Invalid virtual payout authorization or funding scope',
	/** HP:216, the HTLC claim's. */
	htlc: 'Invalid HTLC recovery funding, input or output',
	/** DF:846, the receipt gate's. */
	locator: 'Missing an enrolled terminal payout locator',
	/** The round receipt's, through `readSpliceRecord`. */
	round: 'Missing durable splice record',
	/** DP:471, the restored branch's. */
	restored: 'Unrecognized recovery opening or payout locator',
	/** DB:104. */
	evidence: 'Incomplete dual funding recovery evidence',
	unreadable: 'Unreadable asset conversion era'
};

/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;

/** The value given, or the text thrown. */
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

/** A store's rows under the namespaces a claim reads, by key. */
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

/** A store over a fake backend holding `rows`, which records every key read. */
interface Counted {
	store: lightning.LightningStore;
	keys: string[];
	reset(): void;
}
const storeOf = (rows: Rows): Counted => {
	const backend = fakeBackend();
	const store = lightningStore(backend);
	store.transaction((tx) => {
		for (const [key, value] of Object.entries(rows)) tx.put(key, value);
	});
	const keys: string[] = [];
	const get = backend.get;
	backend.get = (key: string): string | null => {
		keys.push(key.slice('ln/'.length));
		return get(key);
	};
	return {
		store,
		keys,
		reset: (): void => {
			keys.length = 0;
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
	exits: IAssetConversionExitReceipt;
	/** The receipt's candidate. */
	b: IAssetExitBranch;
	depth: number;
	outpoint: string;
}
const partsOf = (rows: Rows, attempt: string): Parts => {
	const final = JSON.parse(rows[partOf(attempt, 'final')]) as {
		transaction: string;
		fundingIndex: number;
	};
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	const exits = JSON.parse(
		rows[partOf(attempt, 'exits')]
	) as IAssetConversionExitReceipt;
	return {
		record: JSON.parse(rows[attemptKey(attempt)]) as Parts['record'],
		plan: unpack<ConversionLocalPlan>(unbytes(rows[partOf(attempt, 'local')])),
		pair: unpack<string[]>(unbytes(rows[partOf(attempt, 'paired')])).map((p) =>
			unpack<ConversionProposal>(unbytes(p))
		),
		exits,
		b: exits.candidate as IAssetExitBranch,
		depth: unpack<{ minimumDepth: number }>(
			unbytes(rows[partOf(attempt, 'binding')])
		).minimumDepth,
		outpoint: tx.getId() + ':' + final.fundingIndex
	};
};

/**
 * The owner a claim of `attempt`'s era hands the payout wallet, from the
 * parts: this side's payout, generation 5, the conversion's attempt and
 * its peer's payout key. The peer is the proposal that is not this side's
 * by its splice role, an independent derivation of the era's opener order.
 */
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
/** The funding a claim of `attempt`'s era hands the payout wallet: (i)'s at the binding's depth, (ii)'s at the receipt's. */
const conversionFunding = (
	rows: Rows,
	attempt: string,
	shape: Shape
): unknown => {
	const x = partsOf(rows, attempt);
	return {
		fundingTxid: x.b.fundingTxid,
		fundingOutputIndex: x.b.outputIndex,
		minimumDepth: shape === 'candidate' ? x.depth : x.b.minimumDepth,
		proofAttempt: attempt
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

/** The opening's rows of `channelId` in `rows`, decoded. */
interface OpeningParts {
	attempt: string;
	local: LocalPlan;
	pair: [Proposal, Proposal];
	final: FinalOpeningFunding;
	exits: Record<'local' | 'remote', { proofs: string }>;
	outpoint: string;
}
const openingOf = (rows: Rows, channelId: string): OpeningParts => {
	const attempt = hex(unbytes(JSON.parse(rows[POINTER + channelId]) as string));
	const kept = <V>(name: string): V =>
		unpack<V>(
			unbytes(JSON.parse(rows[OPENING + name + '/' + attempt]) as string)
		);
	const final = kept<FinalOpeningFunding>('final');
	return {
		attempt,
		local: JSON.parse(rows[OPENING + 'local/' + attempt]) as LocalPlan,
		pair: kept<[Proposal, Proposal]>('paired'),
		final,
		exits: kept<OpeningParts['exits']>('exits'),
		outpoint:
			Transaction.fromBuffer(unbytes(final.transaction)).getId() +
			':' +
			final.fundingIndex
	};
};
/** The opening's locator, as T5a's sites 13 and 14 pin it. */
const openingLocator = (rows: Rows, channelId: string): DualRecoveryLocator => {
	const o = openingOf(rows, channelId);
	const { pubKey, family, index } = o.local.payout;
	return {
		version: 1,
		channelId,
		walletGeneration: 5,
		peerPayoutKey: o.pair[o.local.owner === 'initiator' ? 1 : 0].payoutKey,
		openingOutpoint: o.outpoint,
		payout: { pubKey, family, index }
	};
};
/** The opening's owner of an era 0 claim: its whole plan and its peer's payout key. */
const openingOwner = (rows: Rows, channelId: string): unknown => {
	const o = openingOf(rows, channelId);
	return {
		...o.local,
		peerPayoutKey: o.pair[o.local.owner === 'initiator' ? 1 : 0].payoutKey
	};
};

/** One device at a claim: its channel, the era's attempt, its opener role and wallet. */
interface Seat {
	name: string;
	channelId: string;
	/** The conversion's attempt, for the claims of its era. */
	attempt: string;
	opener: boolean;
	wallet: AssetLightningWallet;
	/** This side holds the seed's units, so its own balance outputs carry them. */
	taker: boolean;
}
const sides = (x: Staged): Party[] => [x.giver, x.taker];
const seatsOf = (name: string, x: Staged): Seat[] =>
	sides(x).map((p) => ({
		name: `${name} ${p === x.giver ? 'giver' : 'taker'}`,
		channelId: p.s.ctx.channelId,
		attempt: hex(x.w.attempt),
		opener: p.s.ctx.isOpener,
		wallet: p.s.wallet,
		taker: p === x.taker
	}));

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
const candidateOf = (seat: Seat, rows: Rows): IOpeningCandidate => {
	if (rows[POINTER + seat.channelId] === undefined)
		// Opened plain: its plain opening, which this host never saw.
		return {
			channelId: seat.channelId,
			fundingTxHex: PLAIN_OPENING,
			fundingOutputIndex: 0,
			isInitiator: seat.opener,
			minimumDepth: 3,
			inputs: []
		};
	const o = openingOf(rows, seat.channelId);
	return {
		channelId: seat.channelId,
		fundingTxHex: hex(unbytes(o.final.transaction)),
		fundingOutputIndex: o.final.fundingIndex,
		isInitiator: seat.opener,
		minimumDepth: o.final.minimumDepth,
		inputs: []
	};
};

type Shape = 'candidate' | 'seed';
type Holder = 'local' | 'remote';
/** The claim kinds of a conversion era a seat makes: the taker its own balance outputs, the giver a penalty. */
const kindsOf = (
	seat: Seat
): { holder: Holder; penalty: boolean; name: string }[] =>
	seat.taker
		? [
				{ holder: 'local', penalty: false, name: 'holder local' },
				{ holder: 'remote', penalty: false, name: 'holder remote' }
			]
		: [{ holder: 'remote', penalty: true, name: 'a penalty' }];

/**
 * A claim on `seat`'s conversion era as the engine hands it (AOV:436-458,
 * :524-537): (i) as the splice candidate at the conversion's digest and N,
 * (ii) as the update at the seed, each over the receipt's candidate
 * commitment of `holder`, with the one-edge lineage from the conversion's
 * parent; a penalty claims the peer's `to_local` with no delay.
 */
const conversionClaim = (
	seat: Seat,
	rows: Rows,
	shape: Shape,
	holder: Holder,
	penalty = false,
	over: Partial<IAssetOpeningPayout> = {}
): IAssetOpeningPayout => {
	const x = partsOf(rows, seat.attempt);
	const { b, exits } = x;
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
		fundingLineage: [
			{
				parentTxid: exits.parent.fundingTxid,
				parentOutputIndex: exits.parent.outputIndex,
				...member,
				fundingTxHex: b.funding.fundingTxHex
			}
		],
		virtualPayout: {
			channelId: seat.channelId,
			...member,
			stateNumber: exits.stateNumber,
			revocationPubkey: pub(53)
		},
		...(penalty && { revocation: { signVirtual: () => Buffer.alloc(64) } }),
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
		candidate: candidateOf(seat, rows),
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
/** A claim on the opening's own commitment at state 0 of `holder` (the third branch), as era 0 always claimed it. */
const openingClaim = (
	seat: Seat,
	rows: Rows,
	holder: Holder
): IAssetOpeningPayout => {
	const o = openingOf(rows, seat.channelId);
	const exitProofs = unhex(o.exits[holder].proofs);
	const decoded = tapchannelmsg.decodeCommitment(exitProofs);
	const own = holder === 'local' ? decoded.localAssets : decoded.remoteAssets;
	const parent = Transaction.fromBuffer(proof.encodeTx(own[0].proof.anchorTx));
	const [txid, index] = o.outpoint.split(':');
	return {
		walletGeneration: 5,
		fundingLineage: [],
		virtualPayout: {
			channelId: seat.channelId,
			fundingTxid: txid,
			fundingOutputIndex: Number(index),
			stateNumber: '0',
			revocationPubkey: pub(53)
		},
		candidate: candidateOf(seat, rows),
		fundingProofs: unbytes(o.final.proofs),
		exitProofs,
		holder,
		parent,
		outputIndex: own[0].proof.inclusionProof.outputIndex,
		delay: holder === 'local' ? 12 : 1,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)]
	};
};

/** An era 0 splice receipt of `rows`' channel: its digest, attempt and receipt. */
interface SpliceReceipt {
	digest: string;
	attempt: string;
	receipt: {
		stateNumber: string;
		finalDigest: string;
		parent: { fundingTxid: string; outputIndex: number };
		candidate: IAssetExitBranch & { minimumDepth: number };
	};
	depth: number;
}
const spliceOf = (rows: Rows, channelId: string): SpliceReceipt => {
	const at = SPLICE + 'exits/' + channelId + '/';
	const pointers = Object.keys(rows).filter((key) => key.startsWith(at));
	expect(pointers, 'one era 0 splice receipt').to.have.length(1);
	const attempt = hex(unbytes(JSON.parse(rows[pointers[0]]) as string));
	const receipt = JSON.parse(
		unbytes(
			JSON.parse(rows[SPLICE + 'splice/' + attempt + '/exits']) as string
		).toString('utf8')
	) as SpliceReceipt['receipt'];
	const depths = unpack<{ candidate: number }>(
		unbytes(
			JSON.parse(rows[SPLICE + 'splice/' + attempt + '/exit-depths']) as string
		)
	);
	return {
		digest: pointers[0].slice(at.length),
		attempt,
		receipt,
		depth: depths.candidate
	};
};
/** A claim on the era 0 splice candidate's own commitment of the holder, at the splice's digest and state. */
const spliceClaim = (
	seat: Seat,
	rows: Rows,
	over: Partial<IAssetOpeningPayout> = {}
): IAssetOpeningPayout => {
	const s = spliceOf(rows, seat.channelId);
	const b = s.receipt.candidate;
	const member = {
		fundingTxid: b.fundingTxid,
		fundingOutputIndex: b.outputIndex
	};
	return {
		walletGeneration: 5,
		fundingLineage: [
			{
				parentTxid: s.receipt.parent.fundingTxid,
				parentOutputIndex: s.receipt.parent.outputIndex,
				...member,
				fundingTxHex: b.funding.fundingTxHex
			}
		],
		virtualPayout: {
			channelId: seat.channelId,
			...member,
			stateNumber: s.receipt.stateNumber,
			revocationPubkey: pub(53)
		},
		splice: {
			finalDigest: s.digest,
			stateNumber: s.receipt.stateNumber,
			generation: 'candidate',
			...member
		},
		candidate: candidateOf(seat, rows),
		fundingProofs: unhex(b.fundingProofs),
		exitProofs: unhex(b.localProofs),
		holder: 'local',
		parent: Transaction.fromHex(b.localCommitment),
		outputIndex: b.localRecovery.ownedOutputIndex!,
		delay: 12,
		feeRate: 1,
		signSweep: (): Buffer[] => [Buffer.alloc(64)],
		...over
	};
};

/** What the payout wallet was handed, through a spy on its `local` and `selected` arguments. */
interface Handed {
	owner: unknown;
	funding: unknown;
}
/**
 * `run` with `PayoutWallet.recover` replaced by a spy that records the
 * owner and the funding a claim hands it and answers null: what a claim
 * builds before it signs, which needs no chain.
 */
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
/** A funding wallet over `rows` and `wallet`, closed after `run`. */
const funded = async <V>(
	wallet: AssetLightningWallet,
	rows: Rows,
	run: (w: DualFundingWallet, store: lightning.LightningStore) => Promise<V>
): Promise<V> => {
	const { store } = storeOf(rows);
	const w = new DualFundingWallet(
		wallet,
		store,
		{} as DualFundingPolicy,
		{} as AssetLightningStartOptions
	);
	try {
		return await run(w, store);
	} finally {
		w.close();
	}
};
/** What `recoverOutput` answered for `ctx` over `rows`: the owner and funding it handed, or its text. */
const claimed = (
	seat: Seat,
	rows: Rows,
	ctx: IAssetOpeningPayout
): Promise<Outcome | Handed> =>
	spied((handed) =>
		funded(seat.wallet, rows, async (w) => {
			const out = await outcome(() => w.recoverOutput(ctx));
			if ('throws' in out) return out;
			expect(handed, 'one claim handed').to.have.length(1);
			return handed[0];
		})
	);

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
	lineage: readonly WalletFundingHop[] = []
): PendingPayout => ({
	...(lineage.length && { fundingLineage: [...lineage] }),
	transaction: payout.toHex(),
	script: { pubKey: '02' + '11'.repeat(32), family: 212, index: 1 },
	anchor: { pubKey: '03' + '22'.repeat(32), family: 212, index: 2 },
	files: [proof.encodeFile(proof.newFile(0)).toString('base64')]
});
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

/** The receipt members over a payout record of `rows`' channel at `parent:index` with `lineage`. */
interface Gated {
	/** `outputRecoveryReceipt`: the receipt bytes it answers, or its text. */
	receipt: Outcome;
	/** `restoreOutputReceipt`: the locator it hands the payout wallet, or its text. */
	restore: Outcome;
}
const gated = async (
	seat: Seat,
	rows: Rows,
	parent: string,
	index: number,
	lineage: readonly WalletFundingHop[]
): Promise<Gated> => {
	const payout = payoutOf(parent, index);
	const record = recordOf(payout, lineage);
	const at = {
		...rows,
		[payoutKey(seat.channelId, parent, index)]: JSON.stringify(record)
	};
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
	try {
		return await funded(seat.wallet, at, async (w) => {
			const receipt = syncOutcome(() =>
				w.outputRecoveryReceipt(seat.channelId, parent, index, payout)
			);
			const restore = await outcome(async () => {
				await w.restoreOutputReceipt(
					seat.channelId,
					parent,
					index,
					payout,
					payoutReceiptBytes(seat.channelId, parent, index, record)
				);
				return owner;
			});
			return {
				receipt:
					'value' in receipt
						? {
								value: (receipt.value as Buffer).equals(
									payoutReceiptBytes(seat.channelId, parent, index, record)
								)
							}
						: receipt,
				restore
			};
		});
	} finally {
		proto.restoreOutputReceipt = original;
	}
};

/**
 * `from`'s attempt rows (its record and parts) as another channel's: the
 * record and the `exits` receipt name `channelId`, as that channel's own
 * conversion would have written them. A conversion staged on one channel
 * stands in for an era of another, whose staging cannot convert twice.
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

/** The engine's stuck revert after the confirm, through the member, and its pass under the wallet lock. */
const stuck = async (x: Staged, p: Party): Promise<void> => {
	await p.s.host.revertConversionFunding(revertOf(x, p, 'stuck'));
	const ended = (): string | undefined =>
		(
			JSON.parse(p.s.conversionRows()[eraKey(p.s.ctx.channelId)]) as {
				ended?: string;
			}
		).ended;
	for (let i = 0; i < 100 && !ended(); i++) {
		await p.s.wallet.lock('wallet', async () => undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(ended(), 'the pass marked the head stuck').to.equal('stuck');
};
/** The engine's revert context of `cause` for `p`'s side: a conflict two blocks over the candidate's. */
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
/**
 * A stuck revert told before this host's confirm (B2C:27, REV:435): no
 * head names its attempt, and the revert row stands.
 */
const stuckUnconfirmed = async (x: Staged, p: Party): Promise<void> => {
	await p.s.host.revertConversionFunding(revertOf(x, p, 'stuck'));
	await drained(p);
	expect(p.s.conversionRows()[NS + 'revert/' + x.digest]).to.be.a('string');
};
/**
 * T4b3's late settle: a conflict revert told and ended at both sides,
 * then the candidate buried past the larger of its lock depth and six
 * blocks, as a reorganisation past the revert's would leave it, and the
 * settle pass run. No head names the attempt.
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
		const row = JSON.parse(p.s.conversionRows()[NS + 'revert/' + x.digest]) as {
			settle?: { status: string };
		};
		expect(row.settle?.status, 'the late settle settled').to.equal('settled');
	}
};

/** Everything the cases read, staged once. Each list is by device: the giver's, then the taker's. */
interface Built {
	/** World 1, to an asset over a plain parent, the taker the opener: after confirm and after its retraction. */
	w1: { x: Staged; seats: Seat[]; confirmed: Rows[]; reconciling: Rows[] };
	/** World 2, the taker the acceptor, with a giver change: after confirm. */
	w2: { x: Staged; seats: Seat[]; confirmed: Rows[] };
	/** World 3: confirmed, then stuck: the head ended stuck. */
	w3: { seats: Seat[]; stuck: Rows[] };
	/** World 4: a stuck revert before the confirm, so no head. */
	w4: { seats: Seat[]; rows: Rows[] };
	/** World 5: retracted with no confirm (N11), so no head. */
	w5: { seats: Seat[]; rows: Rows[] };
	/** World 6: a conflict revert, then its candidate settled late, so no head. */
	w6: { seats: Seat[]; rows: Rows[] };
	/** To bitcoin over the opened channel's asset opening, the taker the opener: after confirm and a stuck revert. */
	b1: { x: Staged; seats: Seat[]; confirmed: Rows[]; stuck: Rows[] };
	/** The splice rows of an era 0 splice of the opened channel adopted at state 0, by the same devices' roles. */
	spliced: Rows[];
}
let built: Built | undefined;
const build = async (): Promise<Built> => {
	const make = (
		attempt: number,
		takerRole: 'opener' | 'acceptor' = 'opener'
	): Promise<Staged> =>
		staged({
			toAsset: true,
			change: takerRole === 'acceptor',
			takerRole,
			attempt
		});
	const snap = (x: Staged): Rows[] => sides(x).map((p) => rowsOf(p.s.store));
	const w1 = await make(0xa1);
	const w2 = await make(0xa2, 'acceptor');
	const w3 = await make(0xa3);
	const w4 = await make(0xa4);
	const w5 = await make(0xa5);
	const w6 = await make(0xa6);
	const b1 = await staged({
		toAsset: false,
		takerRole: 'opener',
		attempt: 0xa7
	});
	for (const x of [w1, w2, w3, b1])
		for (const p of sides(x)) await confirm(x, p);
	const w1Confirmed = snap(w1);
	const b1Confirmed = snap(b1);
	for (const p of sides(w1)) await retract(w1, p);
	for (const x of [w3, b1]) for (const p of sides(x)) await stuck(x, p);
	for (const p of sides(w4)) await stuckUnconfirmed(w4, p);
	for (const p of sides(w5)) await retract(w5, p);
	await settledLate(w6);
	for (const x of [w4, w5, w6])
		for (const p of sides(x))
			expect(
				p.s.conversionRows()[eraKey(p.s.ctx.channelId)],
				'no head'
			).to.equal(undefined);
	const spliced = await conversionWorld({
		plan: true,
		toAsset: false,
		spliced: true,
		attempt: 0xa8
	});
	return {
		w1: {
			x: w1,
			seats: seatsOf('world 1', w1),
			confirmed: w1Confirmed,
			reconciling: snap(w1)
		},
		w2: { x: w2, seats: seatsOf('world 2', w2), confirmed: snap(w2) },
		w3: { seats: seatsOf('stuck', w3), stuck: snap(w3) },
		w4: { seats: seatsOf('stuck before the confirm', w4), rows: snap(w4) },
		w5: { seats: seatsOf('never confirmed', w5), rows: snap(w5) },
		w6: { seats: seatsOf('settled late', w6), rows: snap(w6) },
		b1: {
			x: b1,
			seats: seatsOf('to bitcoin', b1),
			confirmed: b1Confirmed,
			stuck: snap(b1)
		},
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
 * Asset, plain, asset on the opened channel at the `n`th device, as
 * T5b1's stand-in: the asset opening and b1's head 1 to bitcoin as its
 * real confirm wrote them, then world 1's era of the same roles as era 2,
 * its record and receipt naming the opened channel, and the head its
 * confirm would write. Era 2's seat claims under the opened channel with
 * world 1's attempt and wallet.
 */
const apa = (
	b: Built,
	n: number,
	extra: Rows = {}
): { seat: Seat; rows: Rows } => {
	const d = b.b1.seats[n];
	const one = JSON.parse(b.b1.confirmed[n][eraKey(d.channelId)]) as {
		index: number;
		attempt: string;
		finalDigest: string;
	};
	const two = JSON.parse(b.w1.confirmed[n][eraKey(CHANNEL)]) as Record<
		string,
		unknown
	>;
	const w = b.w1.seats[n];
	return {
		seat: {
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

/** Every member of a claim era read once, beside its fields. */
const members = (era: eras.AssetEra | undefined): unknown =>
	era && {
		kind: era.kind,
		index: era.index,
		channelId: era.channelId,
		attempt: era.attempt,
		seed: era.seed,
		hold: era.hold,
		...(era.kind === 'conversion' && {
			finalDigest: era.finalDigest,
			isOpener: era.isOpener,
			receipt: era.receipt(),
			depth: era.depth(),
			funding: era.funding()?.outpoint,
			payout: era.local()?.payout,
			participants: era.participants()?.map((p) => p.payoutKey)
		}),
		...(era.kind === 'opening' && { funding: era.funding()?.proofDigest })
	};
/** What `claimEra` must give for `attempt`'s era over `rows`, from its parts. */
const expectedEra = (
	rows: Rows,
	channelId: string,
	attempt: string
): unknown => {
	const x = partsOf(rows, attempt);
	const own = x.record.isInitiator ? 0 : 1;
	const opener = x.record.isOpener ? x.pair[own] : x.pair[1 - own];
	const acceptor = x.record.isOpener ? x.pair[1 - own] : x.pair[own];
	return {
		kind: 'conversion',
		index: -1,
		channelId,
		attempt,
		seed: { stateNumber: BigInt(x.record.parent.stateNumber) },
		hold: undefined,
		finalDigest: x.record.finalDigest,
		isOpener: x.record.isOpener,
		receipt: x.exits,
		depth: x.depth,
		funding: x.outpoint,
		payout: x.plan.payout,
		participants: [opener.payoutKey, acceptor.payoutKey]
	};
};
const claimEraOf = (
	rows: Rows,
	channelId: string,
	funding: string
): eras.AssetEra | undefined =>
	eras.claimEra(rowsFn(rows), keysFn(rows), channelId, funding);

describe('claims on a converted channel, by funding (#2151 T5b2)', function () {
	this.timeout(300000);
	before(async function () {
		if (!revocable()) return this.skip();
		built ??= await build();
	});
	const b = (): Built => built!;
	/** Each to-asset device over a channel opened plain, with its rows after confirm. */
	const toAssets = (): { seat: Seat; rows: Rows }[] => [
		...b().w1.seats.map((seat, n) => ({ seat, rows: b().w1.confirmed[n] })),
		...b().w2.seats.map((seat, n) => ({ seat, rows: b().w2.confirmed[n] }))
	];

	describe('CL1: claimEra', () => {
		it("the opening's funding, and an era 0 splice candidate pending with no active/ head, give the opening", () => {
			for (const [n, seat] of b().b1.seats.entries()) {
				const rows = { ...b().b1.confirmed[n], ...b().spliced[n] };
				const opening = openingOf(rows, seat.channelId);
				const s = spliceOf(rows, seat.channelId);
				const child =
					s.receipt.candidate.fundingTxid +
					':' +
					s.receipt.candidate.outputIndex;
				const pending = without(rows, SPLICE + 'active/' + seat.channelId);
				expect(pending[SPLICE + 'active/' + seat.channelId]).to.equal(
					undefined
				);
				for (const [name, at, funding] of [
					['the opening', rows, opening.outpoint],
					['an adopted era 0 splice candidate', rows, child],
					['a pending era 0 splice candidate', pending, child]
				] as const) {
					const era = claimEraOf(at, seat.channelId, funding);
					expect(era?.kind, seat.name + ' ' + name).to.equal('opening');
					expect(era?.attempt).to.equal(opening.attempt);
				}
			}
		});

		it("a conversion candidate's funding gives its era in each end state: head, reconciling, stuck before and after the confirm, settled late, and never confirmed", () => {
			const states: [string, Seat[], Rows[]][] = [
				['a head', b().w1.seats, b().w1.confirmed],
				['a head, the taker the acceptor', b().w2.seats, b().w2.confirmed],
				['reconciling', b().w1.seats, b().w1.reconciling],
				['stuck after the confirm', b().w3.seats, b().w3.stuck],
				['stuck before the confirm', b().w4.seats, b().w4.rows],
				['settled late', b().w6.seats, b().w6.rows],
				['never confirmed', b().w5.seats, b().w5.rows]
			];
			for (const [state, seats, rows] of states)
				for (const [n, seat] of seats.entries()) {
					const at = rows[n];
					const funding = partsOf(at, seat.attempt).outpoint;
					expect(
						members(claimEraOf(at, seat.channelId, funding)),
						seat.name + ' ' + state
					).to.deep.equal(expectedEra(at, seat.channelId, seat.attempt));
				}
			// Era 2 of asset, plain, asset: its own era, past the opening.
			for (const n of [0, 1]) {
				const { seat, rows } = apa(b(), n);
				expect(
					members(
						claimEraOf(
							rows,
							seat.channelId,
							partsOf(rows, seat.attempt).outpoint
						)
					)
				).to.deep.equal(expectedEra(rows, seat.channelId, seat.attempt));
			}
		});

		it("an abandoned attempt's candidate gives none, as do a to-bitcoin candidate and an unknown funding", () => {
			for (const { seat, rows } of toAssets()) {
				const funding = partsOf(rows, seat.attempt).outpoint;
				const abandoned = edited(rows, attemptKey(seat.attempt), (r) => ({
					...r,
					state: 'abandoned'
				}));
				expect(
					claimEraOf(abandoned, seat.channelId, funding),
					seat.name
				).to.equal(undefined);
				expect(
					claimEraOf(rows, seat.channelId, 'bb'.repeat(32) + ':0')
				).to.equal(undefined);
				expect(
					claimEraOf(rows, 'ef'.repeat(32), funding),
					'another channel'
				).to.equal(undefined);
			}
			for (const [n, seat] of b().b1.seats.entries()) {
				const rows = b().b1.confirmed[n];
				const final = JSON.parse(rows[partOf(seat.attempt, 'final')]) as {
					transaction: string;
					fundingIndex: number;
				};
				const candidate =
					Transaction.fromBuffer(unbytes(final.transaction)).getId() +
					':' +
					final.fundingIndex;
				expect(claimEraOf(rows, seat.channelId, candidate), seat.name).to.equal(
					undefined
				);
			}
		});

		it('an unreadable record, and an unreadable final, of another attempt and of another channel: the claim is still answered; two matches throw', () => {
			for (const { seat, rows } of toAssets()) {
				const x = partsOf(rows, seat.attempt);
				const record = JSON.parse(rows[attemptKey(seat.attempt)]) as Record<
					string,
					unknown
				>;
				const other = (fill: string, channelId: string): Rows => ({
					[attemptKey(fill.repeat(32))]: JSON.stringify({
						...record,
						attempt: fill.repeat(32),
						channelId
					}),
					[partOf(fill.repeat(32), 'final')]: 'not a final part'
				});
				const noisy: Rows = {
					...rows,
					[attemptKey('e1'.repeat(32))]: '{ not a record',
					[attemptKey('e2'.repeat(32))]: JSON.stringify({
						...record,
						attempt: 'e2'.repeat(32),
						version: 9
					}),
					...other('e3', seat.channelId),
					...other('e4', 'ef'.repeat(32)),
					[attemptKey('e5'.repeat(32))]: JSON.stringify({
						...record,
						attempt: 'e5'.repeat(32),
						channelId: 'ef'.repeat(32),
						state: 'nonsense'
					})
				};
				expect(
					members(claimEraOf(noisy, seat.channelId, x.outpoint)),
					seat.name
				).to.deep.equal(expectedEra(rows, seat.channelId, seat.attempt));
				// A second live attempt on the same candidate output: no writer's.
				const twice: Rows = {
					...rows,
					[attemptKey('e6'.repeat(32))]: JSON.stringify({
						...record,
						attempt: 'e6'.repeat(32)
					}),
					[partOf('e6'.repeat(32), 'final')]:
						rows[partOf(seat.attempt, 'final')]
				};
				expect(
					syncOutcome(() => claimEraOf(twice, seat.channelId, x.outpoint))
				).to.deep.equal(throws(T.unreadable));
				// The second abandoned, or of another channel, is no match.
				for (const change of [
					{ state: 'abandoned' },
					{ channelId: 'ef'.repeat(32) }
				])
					expect(
						claimEraOf(
							edited(twice, attemptKey('e6'.repeat(32)), (r) => ({
								...r,
								...change
							})),
							seat.channelId,
							x.outpoint
						)?.attempt
					).to.equal(seat.attempt);
			}
		});

		it('a storage error is never skipped, in the attempts and in the splice receipts', () => {
			const failing =
				(rows: Rows, bad: string): eras.EraRows =>
				(key) => {
					if (key === bad) throw Error('the store failed');
					return rows[key];
				};
			const { seat, rows } = toAssets()[1];
			const funding = partsOf(rows, seat.attempt).outpoint;
			const record = JSON.parse(rows[attemptKey(seat.attempt)]) as Record<
				string,
				unknown
			>;
			const more = {
				...rows,
				[attemptKey('e7'.repeat(32))]: JSON.stringify({
					...record,
					attempt: 'e7'.repeat(32)
				})
			};
			for (const bad of [
				attemptKey('e7'.repeat(32)),
				partOf('e7'.repeat(32), 'final')
			])
				expect(
					syncOutcome(() =>
						eras.claimEra(
							failing(more, bad),
							keysFn(more),
							seat.channelId,
							funding
						)
					),
					bad
				).to.deep.equal(throws('the store failed'));
			const [n, d] = [1, b().b1.seats[1]];
			const spliced = { ...b().b1.confirmed[n], ...b().spliced[n] };
			const s = spliceOf(spliced, d.channelId);
			const child =
				s.receipt.candidate.fundingTxid + ':' + s.receipt.candidate.outputIndex;
			expect(claimEraOf(spliced, d.channelId, child)?.kind).to.equal('opening');
			expect(
				syncOutcome(() =>
					eras.claimEra(
						failing(spliced, SPLICE + 'splice/' + s.attempt + '/exits'),
						keysFn(spliced),
						d.channelId,
						child
					)
				)
			).to.deep.equal(throws('the store failed'));
			// A splice receipt that does not read is skipped: its candidate names no era.
			const broken = {
				...spliced,
				[SPLICE + 'splice/' + s.attempt + '/exits']: JSON.stringify(
					bytes(Buffer.from('{}'))
				)
			};
			expect(claimEraOf(broken, d.channelId, child)).to.equal(undefined);
		});

		it('no era/ row is read, and none of the opening but its pointer and final/ for a conversion era', () => {
			for (const [rows, seats] of [
				[b().w1.confirmed, b().w1.seats],
				[b().w3.stuck, b().w3.seats]
			] as const)
				for (const [n, seat] of seats.entries()) {
					const counted = storeOf(rows[n]);
					counted.reset();
					const era = eras.claimEra(
						eras.storeRows(counted.store),
						eras.storeKeys(counted.store),
						seat.channelId,
						partsOf(rows[n], seat.attempt).outpoint
					);
					expect(era?.kind).to.equal('conversion');
					expect(
						counted.keys.filter((key) => key.startsWith(NS + 'era/'))
					).to.deep.equal([]);
				}
			const { seat, rows } = apa(b(), 1);
			const counted = storeOf(rows);
			counted.reset();
			expect(
				members(
					eras.claimEra(
						eras.storeRows(counted.store),
						eras.storeKeys(counted.store),
						seat.channelId,
						partsOf(rows, seat.attempt).outpoint
					)
				)
			).to.deep.equal(expectedEra(rows, seat.channelId, seat.attempt));
			expect(
				counted.keys.filter((key) => key.startsWith(NS + 'era/'))
			).to.deep.equal([]);
			const opening = openingOf(rows, seat.channelId);
			expect(
				counted.keys.filter((key) => key.startsWith(OPENING))
			).to.deep.equal([
				POINTER + seat.channelId,
				OPENING + 'final/' + opening.attempt
			]);
		});
	});

	describe('CL2: recoverOutput builds each claim from its own era', () => {
		it("(i) before the lock and (ii) at the seed, on a channel opened plain in both worlds and on era 2 of asset, plain, asset: each holder's own claims and the penalty take the conversion era's owner and receipt", async () => {
			const cases = [...toAssets(), apa(b(), 0), apa(b(), 1)];
			let claims = 0;
			for (const { seat, rows } of cases)
				for (const shape of ['candidate', 'seed'] as const)
					for (const kind of kindsOf(seat)) {
						expect(
							await claimed(
								seat,
								rows,
								conversionClaim(seat, rows, shape, kind.holder, kind.penalty)
							),
							`${seat.name} ${shape} ${kind.name}`
						).to.deep.equal({
							owner: conversionOwner(rows, seat.attempt),
							funding: conversionFunding(rows, seat.attempt, shape)
						});
						claims++;
					}
			expect(claims).to.equal(18);
		});

		it('(i) never adopted: a reconciling era, and one whose conversion was retracted before any confirm, claim their candidate as before the lock', async () => {
			for (const [seats, rows] of [
				[b().w1.seats, b().w1.reconciling],
				[b().w5.seats, b().w5.rows]
			] as const)
				for (const [n, seat] of seats.entries())
					for (const kind of kindsOf(seat))
						expect(
							await claimed(
								seat,
								rows[n],
								conversionClaim(
									seat,
									rows[n],
									'candidate',
									kind.holder,
									kind.penalty
								)
							),
							seat.name
						).to.deep.equal({
							owner: conversionOwner(rows[n], seat.attempt),
							funding: conversionFunding(rows[n], seat.attempt, 'candidate')
						});
		});

		it("(iv) era 0 after a conversion to an asset and to bitcoin: the opening's own commitment at state 0, each holder, and an era 0 splice child, with the opening's owner, as before", async () => {
			for (const n of [0, 1]) {
				const d = b().b1.seats[n];
				for (const [name, rows] of [
					['to bitcoin', b().b1.confirmed[n]],
					['asset, plain, asset', apa(b(), n).rows]
				] as const) {
					for (const holder of ['local', 'remote'] as const)
						expect(
							await claimed(d, rows, openingClaim(d, rows, holder)),
							`${name} ${d.name} ${holder}`
						).to.deep.equal({
							owner: openingOwner(rows, d.channelId),
							funding: undefined
						});
					const spliced = { ...rows, ...b().spliced[n] };
					const s = spliceOf(spliced, d.channelId);
					expect(
						await claimed(d, spliced, spliceClaim(d, spliced)),
						`${name} ${d.name} splice`
					).to.deep.equal({
						owner: openingOwner(spliced, d.channelId),
						funding: {
							fundingTxid: s.receipt.candidate.fundingTxid,
							fundingOutputIndex: s.receipt.candidate.outputIndex,
							minimumDepth: s.depth,
							proofAttempt: unpack<{ attempt: string }>(
								unhex(s.receipt.candidate.fundingProofs)
							).attempt
						}
					});
				}
			}
		});

		it("another era's claim is refused: the conversion's digest on an era 0 child's funding, an era 0 splice digest on the conversion's candidate, and the seed's state on the opening's funding", async () => {
			for (const n of [0, 1]) {
				const s0 = spliceOf(
					{ ...b().b1.confirmed[n], ...b().spliced[n] },
					b().b1.seats[n].channelId
				);
				const { seat, rows } = apa(b(), n, b().spliced[n]);
				const x = partsOf(rows, seat.attempt);
				const child = s0.receipt.candidate;
				const onChild = conversionClaim(seat, rows, 'candidate', 'local');
				onChild.splice = {
					...onChild.splice!,
					fundingTxid: child.fundingTxid,
					fundingOutputIndex: child.outputIndex
				};
				// An era 0 claim's lineage ends at its own funding, or is empty.
				onChild.fundingLineage = [];
				const onCandidate = conversionClaim(seat, rows, 'candidate', 'local');
				onCandidate.splice = { ...onCandidate.splice!, finalDigest: s0.digest };
				const opening = openingOf(rows, seat.channelId);
				const [txid, index] = opening.outpoint.split(':');
				const onOpening = openingClaim(seat, rows, 'local');
				onOpening.update = {
					roundDigest: 'ab'.repeat(32),
					stateNumber: x.exits.stateNumber,
					fundingTxid: txid,
					fundingOutputIndex: Number(index)
				};
				for (const [name, ctx, text] of [
					// The opening's era, whose splice receipts hold no conversion digest.
					['the conversion digest on an era 0 child', onChild, T.noSplice],
					// The conversion's era, at another digest.
					['an era 0 splice digest on the candidate', onCandidate, T.splice],
					// The opening's era, which keeps no round at the conversion's N.
					["the seed's state on the opening", onOpening, T.round]
				] as const)
					expect(
						await claimed(seat, rows, ctx),
						`${seat.name} ${name}`
					).to.deep.equal(throws(text));
			}
		});

		it('a state above the seed is answered by its round receipt when one exists, as an era 0 round is (#2151 T5b3), and refused "Missing durable splice record" without one', async () => {
			for (const { seat, rows } of [
				toAssets()[1],
				toAssets()[3],
				apa(b(), 1)
			]) {
				const ctx = conversionClaim(seat, rows, 'seed', 'local');
				const above = BigInt(ctx.update!.stateNumber) + 1n;
				const digest = 'cd'.repeat(32);
				ctx.update = {
					...ctx.update!,
					roundDigest: digest,
					stateNumber: String(above)
				};
				expect(await claimed(seat, rows, ctx), seat.name).to.deep.equal(
					throws(T.round)
				);
				// A round's secured receipt over the era's funding at that state,
				// holding the commitment the claim names, its proofs in base64
				// and the binding's depth, as the round's own retain keeps them.
				const x = partsOf(rows, seat.attempt);
				expect(x.b.minimumDepth, seat.name).to.equal(x.depth);
				const { store } = storeOf(rows);
				retainSplice(
					store,
					`update/${seat.channelId}/${above}/${digest}/retained`,
					pack({
						channelId: seat.channelId,
						digest,
						stateNumber: String(above),
						members: [
							{
								outpoint: x.outpoint,
								minimumDepth: x.depth,
								fundingRoot: x.b.fundingRoot,
								fundingProofs: bytes(unhex(x.b.fundingProofs)),
								localProofs: x.b.localProofs,
								localCommitment: x.b.localCommitment,
								remoteProofs: x.b.remoteProofs,
								remoteCommitment: x.b.remoteCommitment
							}
						]
					})
				);
				expect(
					await claimed(seat, rowsOf(store), ctx),
					seat.name
				).to.deep.equal({
					owner: conversionOwner(rows, seat.attempt),
					funding: conversionFunding(rows, seat.attempt, 'seed')
				});
			}
		});

		it('every changed text of the class, each an existing one, on a channel opened plain and on asset, plain, asset', async () => {
			for (const { seat, rows } of [toAssets()[1], apa(b(), 1)]) {
				const a = seat.attempt;
				const both = (
					name: string,
					at: Rows,
					change: (ctx: IAssetOpeningPayout) => void,
					seed: string,
					candidate: string
				): {
					name: string;
					at: Rows;
					change: (ctx: IAssetOpeningPayout) => void;
					texts: Record<Shape, string>;
				} => ({ name, at, change, texts: { seed, candidate } });
				const cases = [
					both(
						'no plan',
						without(rows, partOf(a, 'local')),
						() => undefined,
						T.noDevice,
						T.noOwner
					),
					both(
						'no pair',
						without(rows, partOf(a, 'paired')),
						() => undefined,
						T.noDevice,
						T.noOwner
					),
					both(
						'another opener role',
						rows,
						(c) => {
							c.candidate = {
								...c.candidate,
								isInitiator: !c.candidate.isInitiator
							};
						},
						T.candidate,
						T.candidate
					),
					both(
						'no exits',
						without(rows, partOf(a, 'exits')),
						() => undefined,
						T.noHolder,
						T.noSplice
					),
					both(
						'exits of another channel',
						edited(rows, partOf(a, 'exits'), (e) => ({
							...e,
							channelId: 'ef'.repeat(32)
						})),
						() => undefined,
						T.noHolder,
						T.noSplice
					),
					both(
						'exits of another digest',
						edited(rows, partOf(a, 'exits'), (e) => ({
							...e,
							finalDigest: 'ef'.repeat(32)
						})),
						() => undefined,
						T.noHolder,
						T.noSplice
					),
					both(
						'exits at another state',
						edited(rows, partOf(a, 'exits'), (e) => ({
							...e,
							stateNumber: '8'
						})),
						() => undefined,
						T.noHolder,
						T.noSplice
					),
					both(
						'a plain candidate',
						edited(rows, partOf(a, 'exits'), (e) => ({
							...e,
							candidate: { ...(e.candidate as object), type: 'plain' }
						})),
						() => undefined,
						T.noHolder,
						T.noSplice
					),
					both(
						"the other holder's proofs",
						rows,
						(c) => {
							c.exitProofs = unhex(partsOf(rows, a).b.remoteProofs);
						},
						T.holder,
						T.splice
					),
					both(
						'other funding proofs',
						rows,
						(c) => {
							c.fundingProofs = Buffer.concat([c.fundingProofs, Buffer.of(0)]);
						},
						T.holder,
						T.splice
					),
					both(
						'the other commitment',
						rows,
						(c) => {
							c.parent = Transaction.fromHex(
								partsOf(rows, a).b.remoteCommitment
							);
						},
						T.holder,
						T.splice
					),
					both(
						'another funding',
						rows,
						(c) => {
							if (c.update) c.update = { ...c.update, fundingOutputIndex: 1 };
							if (c.splice) c.splice = { ...c.splice, fundingOutputIndex: 1 };
						},
						T.noDevice,
						T.noOwner
					),
					both(
						'another output',
						rows,
						(c) => {
							c.outputIndex = 1;
						},
						T.payout,
						T.splice
					)
				];
				for (const c of cases)
					for (const shape of ['seed', 'candidate'] as const) {
						const ctx = conversionClaim(seat, rows, shape, 'local');
						c.change(ctx);
						expect(
							await claimed(seat, c.at, ctx),
							`${seat.name} ${shape} ${c.name}`
						).to.deep.equal(throws(c.texts[shape]));
					}
				// Where the channel has an opening, the engine's candidate is also
				// the opening's own, by every field checkedCandidate reads (NIT 9).
				if (rows[POINTER + seat.channelId] !== undefined)
					for (const [field, change] of [
						[
							'depth',
							(c: IOpeningCandidate): IOpeningCandidate => ({
								...c,
								minimumDepth: c.minimumDepth + 1
							})
						],
						[
							'output',
							(c: IOpeningCandidate): IOpeningCandidate => ({
								...c,
								fundingOutputIndex: c.fundingOutputIndex + 1
							})
						],
						[
							'transaction',
							(c: IOpeningCandidate): IOpeningCandidate => ({
								...c,
								fundingTxHex: PLAIN_OPENING
							})
						]
					] as const)
						for (const shape of ['seed', 'candidate'] as const) {
							const ctx = conversionClaim(seat, rows, shape, 'local');
							ctx.candidate = change(ctx.candidate);
							expect(
								await claimed(seat, rows, ctx),
								`${seat.name} ${shape} another opening candidate's ${field}`
							).to.deep.equal(throws(T.candidate));
						}
				// The splice branch's own: a parent generation, another state, no binding.
				for (const [name, at, change] of [
					[
						'the parent generation',
						rows,
						(c: IAssetOpeningPayout): void => {
							c.splice = { ...c.splice!, generation: 'parent' };
						}
					],
					[
						'another state',
						rows,
						(c: IAssetOpeningPayout): void => {
							c.splice = { ...c.splice!, stateNumber: '8' };
						}
					],
					[
						'no binding',
						without(rows, partOf(a, 'binding')),
						(): void => undefined
					]
				] as const) {
					const ctx = conversionClaim(seat, rows, 'candidate', 'local');
					change(ctx);
					expect(
						await claimed(seat, at, ctx),
						`${seat.name} ${name}`
					).to.deep.equal(
						throws(name === 'no binding' ? T.noSplice : T.splice)
					);
				}
			}
		});

		it('on a channel with an opening, a funding that names no era refuses with the no-era texts', async () => {
			for (const [n, seat] of b().b1.seats.entries()) {
				const rows = b().b1.confirmed[n];
				const update = openingClaim(seat, rows, 'local');
				update.update = {
					roundDigest: 'aa'.repeat(32),
					stateNumber: '1',
					fundingTxid: 'bb'.repeat(32),
					fundingOutputIndex: 0
				};
				update.fundingLineage = undefined;
				const splice = openingClaim(seat, rows, 'local');
				splice.splice = {
					finalDigest: 'cc'.repeat(32),
					stateNumber: '0',
					generation: 'candidate',
					fundingTxid: 'bb'.repeat(32),
					fundingOutputIndex: 0
				};
				splice.fundingLineage = undefined;
				expect(await claimed(seat, rows, update), seat.name).to.deep.equal(
					throws(T.noDevice)
				);
				expect(await claimed(seat, rows, splice), seat.name).to.deep.equal(
					throws(T.noOwner)
				);
			}
		});
	});

	describe('CL3: the owners and the receipts', () => {
		it("the owner and the funding each claim hands the payout wallet, per era and per device in both worlds: this side's payout, generation 5, its peer's payout key and the conversion's attempt", async () => {
			const owners: unknown[] = [];
			for (const { seat, rows } of toAssets()) {
				const x = partsOf(rows, seat.attempt);
				// This side's own and its peer's payout keys, by the keys themselves.
				const mine = hex(ownedScript(x.plan.payout!));
				const peer = x.pair.map((p) => p.payoutKey).find((k) => k !== mine);
				for (const shape of ['candidate', 'seed'] as const) {
					const kind = kindsOf(seat)[0];
					const handed = (await claimed(
						seat,
						rows,
						conversionClaim(seat, rows, shape, kind.holder, kind.penalty)
					)) as Handed;
					expect(handed.owner, seat.name + ' ' + shape).to.deep.equal({
						channelId: CHANNEL,
						payout: x.plan.payout,
						walletGeneration: 5,
						proposal: { attempt: seat.attempt },
						peerPayoutKey: peer
					});
					expect(handed.funding).to.deep.equal(
						conversionFunding(rows, seat.attempt, shape)
					);
					owners.push(handed.owner);
				}
			}
			// Four devices, each its own payout and its peer's key, in either world's roles.
			expect(new Set(owners.map((o) => JSON.stringify(o))).size).to.equal(4);
		});

		it('the receipt gate and the restore of a (i) and a (ii) payout on a channel opened plain, and on era 2 of asset, plain, asset, read that era by the record lineage: its locator, its own funding as the opening outpoint', async () => {
			const cases = [
				toAssets()[0],
				toAssets()[1],
				toAssets()[3],
				apa(b(), 0),
				apa(b(), 1)
			];
			for (const { seat, rows } of cases) {
				const x = partsOf(rows, seat.attempt);
				const lineage = [
					edge(
						x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
						x.outpoint,
						x.b.funding.fundingTxHex
					)
				];
				const locator = conversionLocator(rows, seat.channelId, seat.attempt);
				// (i) on this side's own commitment, (ii) on its peer's.
				for (const commitment of [x.b.localCommitment, x.b.remoteCommitment]) {
					const parent = Transaction.fromHex(commitment).getId();
					expect(
						await gated(seat, rows, parent, 0, lineage),
						seat.name
					).to.deep.equal({
						receipt: { value: true },
						restore: { value: locator }
					});
				}
				// A lineage of two edges reads its tail, never its first edge.
				const twice = [
					edge(
						x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
						'bb'.repeat(32) + ':0',
						x.b.funding.fundingTxHex
					),
					edge('bb'.repeat(32) + ':0', x.outpoint, x.b.funding.fundingTxHex)
				];
				expect(
					await gated(
						seat,
						rows,
						Transaction.fromHex(x.b.localCommitment).getId(),
						0,
						twice
					),
					seat.name + ' two edges'
				).to.deep.equal({
					receipt: { value: true },
					restore: { value: locator }
				});
			}
		});

		it("an era 0 payout after each conversion, and an era 0 splice child's, get the opening's locator, as before", async () => {
			for (const n of [0, 1]) {
				const d = b().b1.seats[n];
				for (const [name, rows] of [
					['to bitcoin', { ...b().b1.confirmed[n], ...b().spliced[n] }],
					['asset, plain, asset', apa(b(), n, b().spliced[n]).rows]
				] as const) {
					const locator = openingLocator(rows, d.channelId);
					const opening = openingOf(rows, d.channelId);
					const s = spliceOf(rows, d.channelId);
					const child =
						s.receipt.candidate.fundingTxid +
						':' +
						s.receipt.candidate.outputIndex;
					for (const [what, lineage] of [
						['the opening at state 0', []],
						[
							'the splice child',
							[
								edge(
									opening.outpoint,
									child,
									s.receipt.candidate.funding.fundingTxHex
								)
							]
						]
					] as const)
						expect(
							await gated(d, rows, 'a1'.repeat(32), 1, lineage),
							`${name} ${d.name} ${what}`
						).to.deep.equal({
							receipt: { value: true },
							restore: { value: locator }
						});
				}
			}
		});

		it("the backup's locator over a channel with a splice receipt, and over one converted to bitcoin, is the opening's, version 1 at the taker, and at the giver version 2 with b1's withdrawal row after it (#2151 T7b); over asset, plain, asset version 2 adds era 2's row, and only era 2's (#2151 T7a), then at the giver b1's withdrawal row", () => {
			for (const n of [0, 1]) {
				const d = b().b1.seats[n];
				const two = apa(b(), n, b().spliced[n]);
				for (const rows of [
					{ ...b().b1.confirmed[n], ...b().spliced[n] },
					two.rows
				]) {
					const { store } = storeOf(rows);
					const value = JSON.stringify(openingLocator(rows, d.channelId));
					const opening = { key: dualRecoveryPrefix + d.channelId, value };
					// b1's giver alone gains an owned row: its withdrawal (#2151 T7b).
					const owned = ownedRowsOf(rows);
					expect(
						owned.map((r) => r.key),
						d.name
					).to.deep.equal(
						d.taker ? [] : [OUTPUT_PREFIX + d.channelId + '/' + b().b1.x.digest]
					);
					if (rows === two.rows) {
						const x = partsOf(rows, two.seat.attempt);
						expect(assetLightningBackup(store)).to.deep.equal({
							version: 2,
							rows: [
								opening,
								{
									key:
										conversionRecoveryPrefix +
										d.channelId +
										'/' +
										x.record.finalDigest,
									value: JSON.stringify({
										...conversionLocator(rows, d.channelId, two.seat.attempt),
										kind: 'conversion',
										finalDigest: x.record.finalDigest,
										isOpener: x.record.isOpener
									})
								},
								...owned
							]
						});
					} else
						expect(assetLightningBackup(store)).to.deep.equal(
							d.taker
								? { version: 1, rows: [opening] }
								: { version: 2, rows: [opening, ...owned] }
						);
					expect(
						store.transaction((tx) =>
							originalDualRecoveryLocator(tx, d.channelId)
						)
					).to.deep.equal(JSON.parse(value));
				}
			}
		});

		it("a conversion era's locator refuses another own payout key, and a part that does not read gives none, so the gate keeps its text", async () => {
			const { seat, rows } = toAssets()[1];
			const x = partsOf(rows, seat.attempt);
			const at = (r: Rows): Outcome =>
				syncOutcome(() =>
					storeOf(r).store.transaction((tx) =>
						originalDualRecoveryLocator(tx, seat.channelId, x.outpoint)
					)
				);
			expect(at(rows)).to.deep.equal({
				value: conversionLocator(rows, seat.channelId, seat.attempt)
			});
			const own = x.record.isInitiator ? 0 : 1;
			const swapped = x.pair.map((p, i) =>
				i === own ? { ...p, payoutKey: x.pair[1 - own].payoutKey } : p
			);
			expect(
				at({
					...rows,
					[partOf(seat.attempt, 'paired')]: bytes(
						pack(swapped.map((p) => bytes(pack(p))))
					)
				})
			).to.deep.equal(throws(T.evidence));
			for (const part of ['local', 'paired', 'final'])
				expect(
					at(without(rows, partOf(seat.attempt, part))),
					part
				).to.deep.equal({ value: undefined });
			const lineage = [
				edge(
					x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
					x.outpoint,
					x.b.funding.fundingTxHex
				)
			];
			expect(
				await gated(
					seat,
					without(rows, partOf(seat.attempt, 'local')),
					'a2'.repeat(32),
					0,
					lineage
				)
			).to.deep.equal({
				receipt: throws(T.locator),
				restore: throws(T.locator)
			});
		});

		it('the lineage refusal: a generation 5 claim whose lineage does not end at its funding, or none on a conversion era, after the restored branch and the era', async () => {
			const { seat, rows } = toAssets()[1];
			const x = partsOf(rows, seat.attempt);
			for (const shape of ['candidate', 'seed'] as const) {
				const elsewhere = conversionClaim(seat, rows, shape, 'local', false, {
					fundingLineage: [
						edge(
							x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
							'bb'.repeat(32) + ':0',
							x.b.funding.fundingTxHex
						)
					]
				});
				expect(
					await claimed(seat, rows, elsewhere),
					shape + ' elsewhere'
				).to.deep.equal(throws(T.lineage));
				expect(
					await claimed(
						seat,
						rows,
						conversionClaim(seat, rows, shape, 'local', false, {
							fundingLineage: []
						})
					),
					shape + ' none'
				).to.deep.equal(throws(T.lineage));
				expect(
					await claimed(
						seat,
						rows,
						conversionClaim(seat, rows, shape, 'local', false, {
							fundingLineage: undefined
						})
					),
					shape + ' undefined'
				).to.deep.equal(throws(T.lineage));
				// After the era: a funding that names none keeps its own text.
				const unknown = conversionClaim(seat, rows, shape, 'local', false, {
					fundingLineage: elsewhere.fundingLineage
				});
				if (unknown.update)
					unknown.update = { ...unknown.update, fundingOutputIndex: 5 };
				if (unknown.splice)
					unknown.splice = { ...unknown.splice, fundingOutputIndex: 5 };
				expect(await claimed(seat, rows, unknown)).to.deep.equal(
					throws(shape === 'seed' ? T.noDevice : T.noOwner)
				);
			}
			// Era 0: a lineage that ends at the claim's funding, or none, passes; one elsewhere does not.
			const d = b().b1.seats[1];
			const opened = b().b1.confirmed[1];
			const spliced = { ...opened, ...b().spliced[1] };
			const s = spliceOf(spliced, d.channelId);
			const child =
				s.receipt.candidate.fundingTxid + ':' + s.receipt.candidate.outputIndex;
			const atChild = spliceClaim(d, spliced);
			expect(await claimed(d, spliced, atChild)).to.have.property('owner');
			expect(
				await claimed(d, spliced, { ...atChild, fundingLineage: [] })
			).to.have.property('owner');
			expect(
				await claimed(d, spliced, {
					...atChild,
					fundingLineage: [
						edge(
							child,
							'bb'.repeat(32) + ':0',
							s.receipt.candidate.funding.fundingTxHex
						)
					]
				})
			).to.deep.equal(throws(T.lineage));
			const state0 = openingClaim(d, opened, 'local');
			expect(
				await claimed(d, opened, {
					...state0,
					fundingLineage: [
						edge(
							'bb'.repeat(32) + ':0',
							child,
							s.receipt.candidate.funding.fundingTxHex
						)
					]
				})
			).to.deep.equal(throws(T.lineage));
			// The restored branch claims by the backup's locator, before any era or lineage.
			const restored = {
				...rows,
				'tap/channel/v1/restored': '1',
				[dualRecoveryPrefix + seat.channelId]: JSON.stringify(
					conversionLocator(rows, seat.channelId, seat.attempt)
				)
			};
			const bad = conversionClaim(seat, restored, 'candidate', 'local', false, {
				fundingLineage: []
			});
			expect(await claimed(seat, restored, bad)).to.deep.equal(
				throws(T.restored)
			);
			// The same locator as a row under the era locators' prefix (#2151
			// T7a): that row claims, with the conversion flag.
			const row = {
				...conversionLocator(rows, seat.channelId, seat.attempt),
				kind: 'conversion',
				finalDigest: x.record.finalDigest,
				isOpener: x.record.isOpener
			};
			const eraRow = {
				...rows,
				'tap/channel/v1/restored': '1',
				[conversionRecoveryPrefix +
				seat.channelId +
				'/' +
				x.record.finalDigest]: JSON.stringify(row)
			};
			const recover = PayoutWallet.prototype as unknown as {
				recover: (...args: unknown[]) => Promise<Transaction | null>;
			};
			const original = recover.recover;
			const handed: unknown[] = [];
			recover.recover = async (...args: unknown[]): Promise<null> => {
				handed.push({ owner: copyJson(args[1]), conversion: args[4] });
				return null;
			};
			try {
				await funded(seat.wallet, eraRow, (w) =>
					w.recoverOutput(conversionClaim(seat, eraRow, 'candidate', 'local'))
				);
			} finally {
				recover.recover = original;
			}
			expect(handed).to.deep.equal([{ owner: row, conversion: true }]);
		});
	});

	describe("CL4: a held era's claims are not refused", () => {
		it('reconciling and never confirmed as (ii) at the seed, settled late and stuck before the confirm as (i), and a stuck conversion of an asset opening as its era 0 claims, as without the head', async () => {
			for (const [name, seats, rows, shape] of [
				['reconciling', b().w1.seats, b().w1.reconciling, 'seed'],
				['never confirmed', b().w5.seats, b().w5.rows, 'seed'],
				['settled late', b().w6.seats, b().w6.rows, 'candidate'],
				['stuck before the confirm', b().w4.seats, b().w4.rows, 'candidate']
			] as const)
				for (const [n, seat] of seats.entries())
					for (const kind of kindsOf(seat))
						expect(
							await claimed(
								seat,
								rows[n],
								conversionClaim(seat, rows[n], shape, kind.holder, kind.penalty)
							),
							`${name} ${seat.name} ${kind.name}`
						).to.deep.equal({
							owner: conversionOwner(rows[n], seat.attempt),
							funding: conversionFunding(rows[n], seat.attempt, shape)
						});
			for (const [n, d] of b().b1.seats.entries()) {
				const rows = b().b1.stuck[n];
				expect(JSON.parse(rows[eraKey(d.channelId)])).to.include({
					ended: 'stuck'
				});
				for (const holder of ['local', 'remote'] as const) {
					const held = await claimed(d, rows, openingClaim(d, rows, holder));
					expect(held, d.name + ' ' + holder).to.deep.equal({
						owner: openingOwner(rows, d.channelId),
						funding: undefined
					});
					expect(held).to.deep.equal(
						await claimed(
							d,
							without(rows, eraKey(d.channelId)),
							openingClaim(d, rows, holder)
						)
					);
				}
			}
		});
	});

	describe("E15: the engine's own claim views and a signed payout (0.47.0 and 0.47.4)", () => {
		it("on T4a2's chain staging with the commitment mined, recoverOutput signs (i) before the lock and (ii) at the seed with the conversion era's owner, and the receipt gate answers each record", async function () {
			for (const [shape, attempt] of [
				['candidate', 0xb1],
				['seed', 0xb2]
			] as const) {
				const x = await staged({
					toAsset: true,
					change: false,
					takerRole: 'opener',
					attempt
				});
				const p = x.taker;
				if (shape === 'seed') await confirm(x, p);
				const seat = seatsOf('signed', x)[1];
				const rows = rowsOf(p.s.store);
				const parts = partsOf(rows, seat.attempt);
				const views = exitViewsOf(x, p);
				const ctx = conversionClaim(seat, rows, shape, 'local', false, {
					virtualPayout: {
						channelId: seat.channelId,
						fundingTxid: parts.b.fundingTxid,
						fundingOutputIndex: parts.b.outputIndex,
						stateNumber: parts.exits.stateNumber,
						revocationPubkey: views.candidate.local.keys.revocationPubkey
					}
				});
				// The engine broadcast the commitment, and the chain mines it; its
				// claimed output is unspent there.
				await x.env.wallet.broadcast(proof.decodeTx(ctx.parent.toBuffer()));
				const chain = p.s.wallet.chain as unknown as {
					isAnchorUnspent(
						op: { hash: Buffer; index: number },
						script: Buffer
					): Promise<boolean>;
				};
				const unspent = chain.isAnchorUnspent.bind(chain);
				chain.isAnchorUnspent = async (op, script): Promise<boolean> =>
					op.hash.equals(ctx.parent.getHash())
						? !!ctx.parent.outs[op.index]?.script.equals(script)
						: unspent(op, script);
				const w = new DualFundingWallet(
					p.s.wallet,
					p.s.store,
					{} as DualFundingPolicy,
					{} as AssetLightningStartOptions
				);
				try {
					const payout = await w.recoverOutput(ctx);
					expect(payout, shape).to.be.instanceOf(Transaction);
					expect(
						payout!.ins.map((i) => [
							hex(Buffer.from(i.hash).reverse()),
							i.index
						])
					).to.deep.equal([[ctx.parent.getId(), ctx.outputIndex]]);
					const key = payoutKey(
						seat.channelId,
						ctx.parent.getId(),
						ctx.outputIndex
					);
					const record = JSON.parse(
						p.s.store.transaction((tx) => tx.get(key))!
					) as PendingPayout;
					expect(
						record.fundingLineage,
						'the record ends at its funding'
					).to.deep.equal(ctx.fundingLineage);
					// The gate before publishing: answered, where the opening read none.
					expect(
						w.outputRecoveryReceipt(
							seat.channelId,
							ctx.parent.getId(),
							ctx.outputIndex,
							payout!
						)
					).to.deep.equal(
						payoutReceiptBytes(
							seat.channelId,
							ctx.parent.getId(),
							ctx.outputIndex,
							record
						)
					);
					// The engine's own gate publishes it, and its import of the
					// mined payout restores the receipt against the era's locator,
					// whose funding the payout's files hold a proof at: no walk
					// across the plain parent, which this host never saw.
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
						enginePayouts()
							.retainAssetPayout(
								storage,
								w,
								seat.channelId,
								ctx.parent.getId(),
								ctx.outputIndex,
								payout!
							)
							.getId(),
						shape + ' published'
					).to.equal(payout!.getId());
					const sweep = proof.decodeTx(payout!.toBuffer());
					await x.env.wallet.broadcast(sweep);
					await x.env.chain.waitForConfirmation(sweep, 1);
					// The staged wallet imports nothing; the import is the
					// wallet's, past the restore's checks.
					(
						p.s.wallet.freighter as unknown as Record<string, unknown>
					).importProof = async (): Promise<object> => ({});
					const locator = p.s.store.transaction((tx) =>
						originalDualRecoveryLocator(tx, seat.channelId, parts.outpoint)
					)!;
					expect(locator.openingOutpoint, shape).to.equal(parts.outpoint);
					// By hand too: the payout wallet's timer may confirm the record
					// first, and a confirmed record skips the restore's verify.
					await verifyPayoutReceipt(
						p.s.wallet,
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
						await enginePayouts().confirmAssetPayout(
							storage,
							w,
							seat.channelId,
							ctx.parent.getId(),
							ctx.outputIndex
						)(payout!),
						shape + ' imported'
					).to.equal(true);
					expect(
						(
							JSON.parse(
								p.s.store.transaction((tx) => tx.get(key))!
							) as PendingPayout
						).confirmed,
						shape + ' confirmed'
					).to.not.equal(undefined);
				} finally {
					w.close();
				}
			}
		});

		it("matchedAssetPayoutViews over a stub storage gives (i), (ii) at the seed and (iv) a past era over the host's own receipt, and recoverOutput answers each with the conversion era's owner and refuses another era's", async function () {
			const engine = internals();
			if (!engine?.round || !engine.claims || !engine.cancel || !revocable())
				return this.skip();
			const e = await engineWorld(engine);
			let views = 0;
			for (const side of e.sides) {
				const { receipt, opening, terms, seat, rows } = side;
				const b0 = receipt.candidate as IAssetExitBranch;
				const N = receipt.stateNumber;
				const { type: _type, feeratePerKw: _feerate, ...member } = b0;
				const record = (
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
				const current = [record(N, 'asset')];
				const past = [
					record(N, 'asset'),
					record(String(BigInt(N) + 5n), 'plain')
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
						expect(m.holder).to.equal(holder);
						expect(
							shape === 'candidate' ? m.splice : m.update,
							name
						).to.include({
							stateNumber: N,
							fundingTxid: b0.fundingTxid,
							fundingOutputIndex: b0.outputIndex
						});
						if (shape === 'candidate')
							expect(m.splice).to.include({
								generation: 'candidate',
								finalDigest: receipt.finalDigest
							});
						const ctx = engineClaim(
							m,
							parent,
							opening,
							seat.channelId,
							seat.taker ? false : holder === 'remote'
						);
						if (!seat.taker && holder === 'local') continue;
						expect(
							await claimed(seat, rows, ctx),
							`${seat.name} ${holder} ${name}`
						).to.deep.equal({
							owner: conversionOwner(rows, seat.attempt),
							funding: conversionFunding(rows, seat.attempt, shape)
						});
						views++;
						// Another era's: the view's claim at another digest, or past the seed.
						const other = engineClaim(
							m,
							parent,
							opening,
							seat.channelId,
							seat.taker ? false : true
						);
						if (other.splice)
							other.splice = { ...other.splice, finalDigest: 'ef'.repeat(32) };
						if (other.update)
							other.update = {
								...other.update,
								stateNumber: String(BigInt(N) + 1n)
							};
						// Past the seed a round's receipt is read (#2151 T5b3), and
						// the stub keeps none.
						expect(await claimed(seat, rows, other)).to.deep.equal(
							throws(shape === 'candidate' ? T.splice : T.round)
						);
					}
					// The engine gives no view of another conversion's digest.
					expect(
						engine.claims.matchedAssetPayoutViews(
							stub(current),
							seat.channelId,
							parent,
							{
								...branch,
								source: 'conversion',
								digest: 'ef'.repeat(32)
							}
						)
					).to.deep.equal([]);
				}
			}
			expect(views).to.equal(9);
		});

		it("recoverHtlc on era 0 after a conversion: the opening's locator answers, a lineage that ends elsewhere is refused with the HTLC claim's text, the conversion candidate's funding by its era's candidate rule and then the HTLC claim's text, and a funding that names no era at the gate", async function () {
			let ran = false;
			await exerciseUpdate.call(
				this,
				false,
				0,
				async (w: HtlcWorld): Promise<void> => {
					try {
						const channelId = w.round.channelId;
						const one = b().w1.confirmed[1];
						const at = b().w1.seats[1].attempt;
						w.store.transaction((tx) => {
							for (const [key, value] of Object.entries(
								transplant(one, at, channelId)
							))
								tx.put(key, value);
						});
						const { ctx } = plainClaim(w);
						const funding =
							ctx.virtualPayout.fundingTxid +
							':' +
							ctx.virtualPayout.fundingOutputIndex;
						const x = partsOf(rowsOf(w.store), at);
						const elsewhere: IAssetOpeningHtlcPayout = {
							...ctx,
							fundingLineage: [
								edge(funding, 'bb'.repeat(32) + ':0', x.b.funding.fundingTxHex)
							]
						};
						expect(
							await outcome(() => w.service.recoverHtlc(elsewhere))
						).to.deep.equal(throws(T.htlc));
						const [txid, index] = x.outpoint.split(':');
						const converted: IAssetOpeningHtlcPayout = {
							...ctx,
							virtualPayout: {
								...ctx.virtualPayout,
								fundingTxid: txid,
								fundingOutputIndex: Number(index)
							}
						};
						// The candidate's funding names the conversion's era
						// (#2151 T5b3): its candidate rule runs first, this side's
						// opener role, then the claim's commitment, which spends the
						// opening's funding and not the era's, is refused.
						expect(
							await outcome(() =>
								w.service.recoverHtlc({
									...converted,
									candidate: {
										...converted.candidate,
										isInitiator: !converted.candidate.isInitiator
									}
								})
							)
						).to.deep.equal(throws(T.candidate));
						expect(
							await outcome(() => w.service.recoverHtlc(converted))
						).to.deep.equal(throws(T.htlc));
						// A funding the channel never had names no era, so no locator.
						const unknown: IAssetOpeningHtlcPayout = {
							...ctx,
							virtualPayout: {
								...ctx.virtualPayout,
								fundingTxid: 'bb'.repeat(32),
								fundingOutputIndex: 0
							}
						};
						expect(
							await outcome(() => w.service.recoverHtlc(unknown))
						).to.deep.equal(throws(T.locator));
						const payout = await w.service.recoverHtlc(ctx);
						expect(payout).to.be.instanceOf(Transaction);
						ran = true;
					} finally {
						clearPayoutRows(w);
					}
				}
			);
			expect(ran, 'the world never reached its child').to.equal(true);
		});
	});
});

/**
 * The engine's own receipt gate before it publishes a payout, and its
 * import of a confirmed spend by that receipt (`chain/asset-payout-receipt.js`,
 * APR:16-83), loaded by absolute path as the internals loader loads its
 * modules (#2151 T5b2, MUST 1).
 */
const enginePayouts = (): {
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
} => {
	const load = createRequire(__filename);
	return load(
		path.join(
			path.dirname(load.resolve('beignet/lightning')),
			'chain/asset-payout-receipt.js'
		)
	) as ReturnType<typeof enginePayouts>;
};

/** The exit views a staged side signed its exits over, by the world's own builder. */
const exitViewsOf = (x: Staged, p: Party): IAssetConversionHostExitViews =>
	exitViews(x.w, p.s, x.f);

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
type Engine = NonNullable<ReturnType<typeof internals>>;
type EngineView = ReturnType<
	NonNullable<Engine['claims']>['matchedAssetPayoutViews']
>[number];
interface Round {
	hostViews(): IAssetConversionHostExitViews;
	evidence: WeakMap<object, unknown>;
}
/**
 * T3b's fake round (`lightning-conversion-retain.test.ts`, E5): an
 * `Object.create` of the engine's conversion signature round, its field
 * initializers not run, so `evidence` is set by hand, with the fields
 * `hostViews` reads. Its views are the engine's own commitments, so a
 * receipt the host retains over them is one the engine's claim views
 * rebuild.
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
/**
 * One side of the engine's world: its seat, its rows, its retained receipt,
 * and its engine opening and terms. The engine names the channel by its
 * opening, whose id it derives from the revocation basepoints, so the
 * side's attempt rows are read as that channel's (`transplant`).
 */
interface EngineSide {
	s: WorldSide;
	seat: Seat;
	rows: Rows;
	receipt: IAssetConversionExitReceipt;
	opening: Record<string, unknown>;
	terms: Record<string, unknown>;
}
/**
 * A conversion to an asset over a plain opening of the engine's form (T3b's
 * E5 world), each side's exits signed, verified and retained over its fake
 * round's views: the host's own receipts, whose commitments are the
 * engine's. The opening names the world's channel, as a channel opened
 * plain names its own, so the host's claim of it reads that channel.
 */
const engineWorld = async (
	engine: Engine
): Promise<{ w: World; sides: EngineSide[] }> => {
	const w = await conversionWorld({
		plan: true,
		toAsset: true,
		parentChannelType: FINAL_TYPE,
		attempt: 0xb3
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
		// A plain opening the engine's checks take: one P2WPKH coin of the opener's.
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
		// The parent at N on the world's own plain funding.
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
					{
						channelType: FINAL_TYPE
					}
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
				opener: s.ctx.isOpener,
				wallet: s.wallet,
				taker: s === w.taker
			},
			rows,
			receipt: { ...retained, channelId: id },
			opening,
			terms
		});
	}
	return { w, sides: out };
};
/**
 * The payout context the engine's claim of a matched view hands the host
 * (AOC:296-331): the view's funding, state and revocation key as its scope,
 * its lineage, the channel's opening candidate, and its splice or update,
 * with `penalty` the peer's revoked `to_local`.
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

describe('the claim rules that read no world (#2151 T5b2)', () => {
	it('SCAN: each claim site passes its funding, the receipt members theirs from the payout record, and neither the funding wallet nor the backup reads a conversion row or the current era', () => {
		const dir = path.join(__dirname, '..', 'src');
		const source = (file: string): string =>
			fs.readFileSync(path.join(dir, file), 'utf8');
		const lines = (file: string, pattern: RegExp): string[] =>
			source(file)
				.split('\n')
				.filter((line) => pattern.test(line))
				.map((line) => line.trim());
		// The claim era by funding at the update and splice branches and the
		// locator, and at the HTLC claim (#2151 T5b3), its own form.
		expect(lines('lightning-dual-funding.ts', /\bclaimEra\(/)).to.deep.equal([
			'? claimEra(',
			'era = claimEra(',
			'const era = claimEra('
		]);
		expect(
			source('lightning-dual-funding.ts').match(
				/claimEra\(\s*storeRows\(this\.store\),\s*storeKeys\(this\.store\),\s*channelId,\s*fundingPoint\s*\)/g
			)
		).to.have.length(2);
		expect(
			source('lightning-dual-funding.ts').match(
				/claimEra\(\s*storeRows\(this\.store\),\s*storeKeys\(this\.store\),\s*ctx\.candidate\.channelId,\s*scope\.fundingTxid \+ ':' \+ scope\.fundingOutputIndex\s*\)/g
			)
		).to.have.length(1);
		expect(lines('lightning-dual-backup.ts', /\bclaimEra\(/)).to.deep.equal([
			': claimEra(rows, (prefix) => tx.keys(prefix), channelId, claimed);'
		]);
		// The backup's own call reads the opening, as before.
		expect(lines('lightning-dual-backup.ts', /\bbackupEra\(/)).to.deep.equal([
			'? backupEra(rows, channelId)'
		]);
		// Each receipt member's funding: the record's lineage, the receipt's, and the HTLC claim's scope.
		// The pair's form (#2151 T7a): the gate discards it, the import and
		// the HTLC claim take the flag beside the owner.
		expect(
			lines('lightning-dual-funding.ts', /this\.recoveryOwner\(/)
		).to.deep.equal([
			'this.recoveryOwner(',
			'this.recoveryOwner(channelId, lineageFunding(lineage), lineage),',
			'const { owner, conversion, restored } = this.recoveryOwner('
		]);
		expect(source('lightning-dual-funding.ts')).to.include(
			'this.payouts.recordFunding(channelId, parentTxid, outputIndex, payout)'
		);
		for (const file of [
			'lightning-dual-funding.ts',
			'lightning-dual-backup.ts'
		]) {
			// No conversion row is read outside the era module.
			for (const call of [
				/\breadConversionAttempt\(/,
				/\bconversionPartKey\(/,
				/dual-conversion\//
			])
				expect(source(file).match(call), file + ' ' + call.source).to.equal(
					null
				);
			// The claims never take the current era.
			expect(
				source(file).match(/\b(?:assetEra|readAssetEra)\(/g),
				file
			).to.equal(null);
		}
		// One parse of a splice receipt, which the claim era's scan shares.
		expect(
			lines('lightning-dual-splice-exits.ts', /\bspliceExitsAt\(/)
		).to.deep.equal([
			'return spliceExitsAt(storeRows(store), channelId, finalDigest);'
		]);
		expect(lines('lightning-asset-era.ts', /\bspliceExitsAt\(/)).to.deep.equal([
			'spliceExitsAt(read, channelId, key.slice(at.length))'
		]);
		// A conversion era's receipt and depth are read in the claim branches only, never SX's loaders.
		expect(
			lines('lightning-dual-funding.ts', /era\.(?:receipt|depth)\(\)/)
		).to.deep.equal([
			'const exits = era.receipt();',
			'const exits = era.receipt(),',
			'depth = era.depth();'
		]);
	});
});
