import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { proof, tapgarden, type TapError } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionLocalKey,
	conversionNamespace
} from '../src/lightning-dual-conversion-store';
import {
	hex,
	point,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionCancel,
	IAssetConversionRevert,
	IAssetNode
} from '../src/lightning-engine';
import {
	confirm,
	ctxOf,
	display,
	fundingArgs,
	lockIn,
	partKey,
	retract,
	staged,
	verify,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import {
	bip86,
	type WorldCoin,
	type WorldSide
} from './lightning-conversion-world';
import { internals } from './lightning-engine-internals';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	withAssetEngine
} from './lightning-fakes';

/*
 * revertConversionFunding of #2151 T4b2 (contract v1.2), built on the host
 * class and called directly; the hook hands it to the engine with the
 * opt-in since #2151 T4b4 (ET). Over
 * T4a2's chain staging (two hosts signed, the candidate mined at its lock
 * depth) and each `digest/` state confirm and retract leave: the member's
 * store-only answer (RV1); the pass's asset half by the `digest/` state
 * (RV2); the coins and a kept cancel's rules (RV3); the pass's triggers,
 * locks and repairs (RV4); the other members after a revert (RV5); confirm's
 * release of the giver's cancel tag (RV6); and, on 0.47.0 and 0.47.4, the
 * engine's own revert tell over the member (E9). Once the staging is done
 * the chain's waitForConfirmation never resolves, so a waiting read in the
 * pass fails the case.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Invalid asset conversion context',
	reverted: 'Asset conversion attempt was reverted',
	differs: 'Asset conversion revert differs from the attempt',
	telling: 'Asset conversion revert differs from its first telling',
	stranded:
		'Asset conversion revert left asset inputs spent by an undone confirmation',
	unreadable: 'Unreadable asset conversion revert',
	unreadableRecord: 'Unreadable asset conversion record',
	cancelDiffers: 'Asset conversion cancel differs from the attempt',
	confirmed: 'Asset conversion cancel comes after its funding confirmed',
	quarantine: 'Asset conversion funding receipt quarantine failed',
	digest: 'Unreadable asset conversion digest',
	lock: 'Original device lock disagrees with the candidate or chain',
	otherBlock: 'Asset conversion funding was confirmed at another block',
	notReady:
		'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet',
	ended: 'the process ended'
};

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const refused = (text: string): string => `${R} ${text}`;
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
const revertKey = (digest: string): string =>
	conversionNamespace + 'revert/' + digest;
const revertedKey = (digest: string): string =>
	conversionNamespace + 'reverted/' + digest;
const cancelReleaseKey = (attempt: string): string =>
	conversionNamespace + 'cancel-release/' + attempt;
const digestKey = (digest: string): string =>
	conversionNamespace + 'digest/' + digest;
const eraKey = (channelId: string): string =>
	conversionNamespace + 'era/' + channelId;
/** The two tags, written out: the conversion's, then its cancel's. */
const tagOf = (x: Staged): string => 'dual-conversion/' + hex(x.w.attempt);
const cancelTagOf = (x: Staged): string =>
	'dual-conversion-cancel/' + hex(x.w.attempt);
const key = (
	r: Pick<
		tapgarden.OwnedAssetRecord,
		'assetId' | 'scriptKey' | 'anchorOutPoint'
	>
): string => r.assetId + ':' + r.scriptKey + ':' + r.anchorOutPoint;
/** The keys whose rows differ between two listings. */
const changedKeys = (
	before: Record<string, string>,
	after: Record<string, string>
): string[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((k) => before[k] !== after[k])
		.sort();
const rowOf = (p: Party, at: string): string | undefined =>
	p.s.conversionRows()[at];
const jsonOf = <V = Record<string, unknown>>(
	p: Party,
	at: string
): V | undefined => {
	const raw = rowOf(p, at);
	return raw === undefined ? undefined : (JSON.parse(raw) as V);
};
/** The attempt's parts, by name: what nothing in the revert may delete. */
const partsOf = (x: Staged, p: Party): Record<string, string> => {
	const at = conversionAttemptKey(hex(x.w.attempt)) + '/';
	return Object.fromEntries(
		Object.entries(p.s.conversionRows()).filter(([k]) => k.startsWith(at))
	);
};

/** The revert row as the member writes it, before the pass's fields. */
interface Row {
	version: 1;
	finalDigest: string;
	attempt: string;
	channelId: string;
	peer: string;
	cause: string;
	direction: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	conflictTxid: string;
	conflictHeight: number;
	inputIndex: number;
	localInput: boolean;
	record: string;
	assets?: {
		at: number;
		digest: string;
		unsuspended: string[];
		quarantined: string[];
		stranded: string[];
	};
	done?: { at: number; released: string[]; kept: string[]; broadcast?: string };
}
const revertOf = (x: Staged, p: Party, digest = x.digest): Row | undefined =>
	jsonOf<Row>(p, revertKey(digest));

/** The conflict a case's revert names when it names none: no transaction of the case. */
const CONFLICT = 'c0'.repeat(32);

/**
 * The engine's revert context for `p`'s side of `x`, written out: the
 * candidate, a conflict at two blocks over the candidate's, this side's
 * input 0, each field as `o` changes it.
 */
const contextOf = (
	x: Staged,
	p: Party,
	o: Partial<IAssetConversionRevert> = {}
): IAssetConversionRevert => ({
	channelId: p.s.ctx.channelId,
	peer: p.s.ctx.peer,
	attempt: Buffer.from(x.w.attempt),
	cause: 'conflict',
	direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
	finalDigest: x.digest,
	fundingTxid: x.txid,
	fundingOutputIndex: x.index,
	conflictTxid: CONFLICT,
	conflictHeight: x.block.height + 2,
	inputIndex: 0,
	localInput: p === x.giver,
	...o
});
/** The row the member writes for `ctx` with `record`, written out. */
const rowFor = (ctx: IAssetConversionRevert, record: string): Row => ({
	version: 1,
	finalDigest: ctx.finalDigest,
	attempt: hex(ctx.attempt),
	channelId: ctx.channelId,
	peer: ctx.peer,
	cause: ctx.cause,
	direction: ctx.direction,
	fundingTxid: ctx.fundingTxid,
	fundingOutputIndex: ctx.fundingOutputIndex,
	conflictTxid: ctx.conflictTxid,
	conflictHeight: ctx.conflictHeight,
	inputIndex: ctx.inputIndex,
	localInput: ctx.localInput,
	record
});
const revert = (
	x: Staged,
	p: Party,
	o: Partial<IAssetConversionRevert> = {}
): Promise<void> => p.s.host.revertConversionFunding(contextOf(x, p, o));

/** A second host over `s`'s store, as the next process makes it: linked, no wallet attached. */
const nextHost = (s: WorldSide, errors: unknown[] = []): DualConversionHost => {
	const host = new DualConversionHost(
		s.store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
	return host;
};
/**
 * The wallet lock's queue drained: every pass queued before this has run,
 * within five seconds, so a pass that waits on the chain fails the case
 * here rather than at mocha's timeout.
 */
const settled = async (p: Party): Promise<void> => {
	let late = false;
	await Promise.race([
		p.s.wallet.lock('wallet', async () => undefined),
		sleep(5_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'a pass waited under the wallet lock').to.equal(false);
};
/** The texts said since `from`, without their code. */
const textsSince = (errors: readonly unknown[], from = 0): string[] =>
	errors
		.slice(from)
		.map((e) => (e as Error).message.replace(/^ERR_[A-Z_]+: /, ''));

/**
 * The chain and wallet a revert's pass reads, made a fake a case steers,
 * installed once the staging is done: the tip, each outpoint read spent and
 * its spender (or none named), each transaction's status and height, the
 * broadcasts, and a `waitForConfirmation` that never resolves. Without
 * `spender`, or without `transactionStatus` too, the chain port lacks them.
 */
interface Watch {
	tip: number;
	/** Outpoints read spent: their spender and its height, or null for none named. */
	spent: Map<string, { tx: proof.MsgTx; height: number } | null>;
	/** By display txid: a status other than absent. */
	status: Map<string, 'confirmed' | 'unconfirmed'>;
	/** By display txid: the height `txBlockHeight` answers. */
	heights: Map<string, number>;
	/** Each transaction broadcast, by display txid. */
	sent: string[];
	/** While set, a broadcast refuses with it. */
	refuse?: Error;
	/** How many waits the pass started: each never resolves. */
	waits: number;
	/** Each read, in order: `unspent <op>`, `spender <op>`, `status <txid>`, `height <txid>`, `tip`. */
	reads: string[];
}
const watch = (
	p: Party,
	o: { spender?: boolean; status?: boolean; tip?: number } = {}
): Watch => {
	const w: Watch = {
		tip: o.tip ?? 1_000,
		spent: new Map(),
		status: new Map(),
		heights: new Map(),
		sent: [],
		waits: 0,
		reads: []
	};
	const chain = p.s.wallet.chain as unknown as Record<string, unknown>;
	const unspent = p.s.wallet.chain.isAnchorUnspent.bind(p.s.wallet.chain);
	Object.assign(chain, {
		waitForConfirmation: (): Promise<never> => {
			w.waits++;
			return new Promise<never>(() => undefined);
		},
		currentHeight: async (): Promise<number> => {
			w.reads.push('tip');
			return w.tip;
		},
		isAnchorUnspent: async (
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean> => {
			w.reads.push('unspent ' + point(op));
			return w.spent.has(point(op)) ? false : unspent(op, script);
		},
		txBlockHeight: async (txid: Buffer): Promise<number> => {
			w.reads.push('height ' + display(txid));
			const height = w.heights.get(display(txid));
			if (height === undefined) throw Error('unconfirmed');
			return height;
		}
	});
	if (o.spender === false) delete chain.spender;
	else
		chain.spender = async (op: {
			hash: Buffer;
			index: number;
		}): Promise<{ transaction: proof.MsgTx; height: number } | undefined> => {
			w.reads.push('spender ' + point(op));
			const s = w.spent.get(point(op));
			return s ? { transaction: s.tx, height: s.height } : undefined;
		};
	if (o.status === false) delete chain.transactionStatus;
	else
		chain.transactionStatus = async (
			txid: Buffer
		): Promise<'confirmed' | 'unconfirmed' | 'absent'> => {
			w.reads.push('status ' + display(txid));
			return w.status.get(display(txid)) ?? 'absent';
		};
	const anchor = p.s.wallet.anchor as unknown as Record<string, unknown>;
	anchor.broadcast = async (tx: proof.MsgTx): Promise<void> => {
		if (w.refuse) throw w.refuse;
		w.sent.push(display(proof.txid(tx)));
	};
	return w;
};
/**
 * The pass at `p`, as `resume()` asks it, raced against five seconds: a
 * read that waits fails the case here rather than at mocha's timeout.
 */
const pass = async (p: Party, w?: Watch): Promise<void> => {
	let late = false;
	await Promise.race([
		p.s.host.revertPass(),
		sleep(5_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'the pass waited').to.equal(false);
	if (w) expect(w.waits, 'a wait in the pass').to.equal(0);
};

/** A coin of the giver's wallet beside the candidate's, frozen under the cancel tag as T4b1 freezes an added coin. */
const addedCoin = (x: Staged, n = 0): WorldCoin => {
	const s = x.w.giver;
	const script = Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 0xa0 + n)]);
	const tx: proof.MsgTx = {
		version: 2,
		lockTime: 0,
		txIn: [
			{
				prevOut: { hash: Buffer.alloc(32, 0xb0 + n), index: 0 },
				sequence: 0xffffffff,
				signatureScript: Buffer.alloc(0),
				witness: []
			}
		],
		txOut: [{ value: 40_000n + BigInt(n), pkScript: script }]
	};
	const coin: WorldCoin = {
		outpoint: point({ hash: proof.txid(tx), index: 0 }),
		tx,
		vout: 0,
		script,
		value: 40_000n + BigInt(n)
	};
	s.funding.coins.push(coin);
	s.funding.frozen.set(coin.outpoint, cancelTagOf(x));
	return coin;
};

/** A stored cancel and what a case reads of it. */
interface Cancel {
	tx: Transaction;
	/** Its txid, display order, and as the pass's reads name it. */
	txid: string;
	/** Each input's outpoint, display order: the reserved coins, then the added ones. */
	inputs: string[];
	msg: proof.MsgTx;
}
/**
 * The giver's `cancel` part as T4b1 writes it, written out: every coin
 * frozen under the conversion's tag, then `added`, back to the wallet's
 * own taproot key in one output, version 2, locktime 0, final sequences,
 * each input with a placeholder stack (the pass checks no signature).
 */
const storedCancel = (x: Staged, added: readonly WorldCoin[] = []): Cancel => {
	const s = x.w.giver;
	const reserved = s.funding.coins.filter(
		(c) => s.funding.frozen.get(c.outpoint) === tagOf(x)
	);
	expect(reserved, 'a reserved coin').to.have.length.above(0);
	const spends = [...reserved, ...added];
	const tx = new Transaction();
	tx.version = 2;
	tx.locktime = 0;
	for (const c of spends)
		tx.addInput(Buffer.from(proof.txid(c.tx)), c.vout, 0xffffffff);
	const output = bip86(s.funding.key);
	const total = spends.reduce((n, c) => n + c.value, 0n);
	tx.addOutput(output, Number(total - 3_000n));
	spends.forEach((_, n) => tx.setWitness(n, [Buffer.alloc(64, n + 1)]));
	const part = {
		version: 1,
		finalDigest: x.digest,
		txid: tx.getId(),
		transaction: tx.toHex(),
		scripts: spends.map((c) => hex(c.script)),
		values: spends.map((c) => String(c.value)),
		fee: '3000',
		feeratePerKw: 1_000,
		candidateFeeSats: '1000',
		cause: 'operator',
		output: hex(output),
		added: added.map((c) => c.outpoint)
	};
	s.store.transaction((t) =>
		t.put(partKey(x.w, 'cancel'), JSON.stringify(part))
	);
	return {
		tx,
		txid: tx.getId(),
		inputs: spends.map((c) => c.outpoint),
		msg: proof.decodeTx(tx.toBuffer())
	};
};
/** A transaction of this wallet's that spends `outpoint` (display order), not the cancel. */
const otherSpend = (outpoint: string): proof.MsgTx => {
	const tx = new Transaction();
	tx.version = 2;
	tx.addInput(
		Buffer.from(outpoint.slice(0, 64), 'hex').reverse(),
		Number(outpoint.slice(65)),
		0xfffffffd
	);
	tx.addOutput(Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 0x77)]), 900);
	tx.setWitness(0, [Buffer.alloc(64)]);
	return proof.decodeTx(tx.toBuffer());
};

/** The coins frozen under `tag` at the giver, sorted. */
const frozenUnder = (x: Staged, tag: string): string[] =>
	[...x.w.giver.funding.frozen]
		.filter(([, owner]) => owner === tag)
		.map(([op]) => op)
		.sort();
/** The giver's records reserved under the conversion's tag. */
const unitsHeld = async (x: Staged): Promise<string[]> =>
	(await x.giver.s.wallet.stores.assets.listAssets())
		.filter((r) => r.reservedBy === tagOf(x))
		.map((r) => r.anchorOutPoint);
/** The releases the pass made at `p` since `from`, as the party records them. */
const releasesSince = (p: Party, from: number): string[] =>
	p.calls.slice(from).filter((c) => c.startsWith('release'));

/** The record as the world wrote it, and a way to change it for one case. */
const recordKey = (x: Staged): string => conversionAttemptKey(hex(x.w.attempt));
const putRow = (p: Party, at: string, value: string | undefined): void =>
	p.s.store.transaction((tx) =>
		value === undefined ? tx.remove(at) : tx.put(at, value)
	);
/** Removes what a revert wrote at `p` for `digest`, so a case tells again from nothing. */
const forget = (p: Party, digest: string): void =>
	p.s.store.transaction((tx) => {
		tx.remove(revertKey(digest));
		tx.remove(revertedKey(digest));
	});

/** A hook that throws once at `call`'s `phase`: a process that ended there. */
const endOnce = (p: Party, call: string, phase: 'before' | 'after'): void => {
	p.hook = (name, at): void => {
		if (name !== call || at !== phase) return;
		p.hook = undefined;
		throw Error(T.ended);
	};
};
/** Runs `call` with `p`'s store ending, once, at a put `when` names: a process that ended inside that commit. */
const endingAt = async (
	p: Party,
	when: (at: string, value: string) => boolean,
	call: () => Promise<unknown>
): Promise<string> => {
	interface Tx {
		get(k: string): string | undefined;
		put(k: string, value: string): void;
		remove(k: string): void;
		keys(prefix: string): string[];
	}
	const store = p.s.store as unknown as {
		transaction<V>(run: (tx: Tx) => V): V;
	};
	const original = store.transaction;
	let armed = true;
	store.transaction = <V>(run: (tx: Tx) => V): V =>
		original.call(store, (tx: Tx) =>
			run({
				get: (k) => tx.get(k),
				put: (k, value) => {
					if (armed && when(k, value)) {
						armed = false;
						throw Error(T.ended);
					}
					tx.put(k, value);
				},
				remove: (k) => tx.remove(k),
				keys: (prefix) => tx.keys(prefix)
			})
		) as V;
	try {
		return await outcome(call);
	} finally {
		store.transaction = original;
	}
};

/**
 * Each `digest/` state a stuck revert can meet (fact 4), as confirm and
 * retract leave it at one side: no row; staged with nothing written (the
 * process ended before step 4), with step 4 written whole (it ended in step
 * 6's commit) or, at the to-asset taker, with a record left unwritten; and
 * confirmed; each retracted after too.
 */
type Stage =
	'none' | 'staged-nothing' | 'staged-whole' | 'staged-partial' | 'confirmed';
type State = Stage | `retracted-${Stage}`;
const DIGEST_OF: Record<Stage, string> = {
	none: 'none',
	'staged-nothing': 'staged',
	'staged-whole': 'staged',
	'staged-partial': 'staged',
	confirmed: 'confirmed'
};
/** `p`'s side of `x` taken to `state` by its own confirm and retract. */
const stage = async (x: Staged, p: Party, state: State): Promise<void> => {
	const base = state.replace(/^retracted-/, '') as Stage;
	const write =
		x.w.toAsset && p === x.taker ? 'putProofFile' : 'commitAssetTransition';
	if (base === 'confirmed') await confirm(x, p);
	if (base === 'staged-nothing') {
		endOnce(p, write, 'before');
		expect(await outcome(() => confirm(x, p))).to.equal(refused(T.ended));
	}
	if (base === 'staged-whole' || base === 'staged-partial') {
		expect(
			await endingAt(
				p,
				(at) => at === eraKey(p.s.ctx.channelId),
				() => confirm(x, p)
			)
		).to.equal(refused(T.ended));
		if (base === 'staged-partial') {
			// One record more than step 4 wrote: the taker writes record by record.
			const row = jsonOf<{ imports: tapgarden.OwnedAssetRecord[] }>(
				p,
				digestKey(x.digest)
			)!;
			putRow(
				p,
				digestKey(x.digest),
				JSON.stringify({
					...row,
					imports: [
						...row.imports,
						{ ...row.imports[0], assetId: '99'.repeat(32) }
					]
				})
			);
		}
	}
	if (base !== 'none')
		expect(jsonOf(p, digestKey(x.digest))!.status).to.equal(
			base === 'confirmed' ? 'confirmed' : 'staged'
		);
	if (state.startsWith('retracted-')) {
		await retract(x, p);
		expect(jsonOf(p, digestKey(x.digest))).to.deep.include({
			status: 'retracted',
			from: DIGEST_OF[base]
		});
	}
};
/** The `assets.digest` a state reads as. */
const digestState = (state: State): string =>
	state.startsWith('retracted-')
		? 'retracted-from-' + DIGEST_OF[state.slice(10) as Stage]
		: DIGEST_OF[state as Stage];

/**
 * `p`'s store made to end, once, at a put `when` names, until the returned
 * undo: a process that ended inside that commit, at whatever call makes it.
 */
const endingAtOnce = (
	p: Party,
	when: (at: string, value: string) => boolean
): (() => void) => {
	interface Tx {
		get(k: string): string | undefined;
		put(k: string, value: string): void;
		remove(k: string): void;
		keys(prefix: string): string[];
	}
	const store = p.s.store as unknown as {
		transaction<V>(run: (tx: Tx) => V): V;
	};
	const original = store.transaction;
	let armed = true;
	store.transaction = <V>(run: (tx: Tx) => V): V =>
		original.call(store, (tx: Tx) =>
			run({
				get: (k) => tx.get(k),
				put: (k, value) => {
					if (armed && when(k, value)) {
						armed = false;
						throw Error(T.ended);
					}
					tx.put(k, value);
				},
				remove: (k) => tx.remove(k),
				keys: (prefix) => tx.keys(prefix)
			})
		) as V;
	return () => {
		store.transaction = original;
	};
};

describe('revertConversionFunding of the wallet host (#2151 T4b2)', function () {
	this.timeout(240000);

	describe('RV1: the member, from the store alone', () => {
		it('each cause writes the row and the marker in one transaction before any await, and resolves with no wallet, before start(), and while the wallet lock is held', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x11 });
			for (const p of [x.giver, x.taker]) {
				for (const cause of ['conflict', 'parent-close', 'stuck'] as const) {
					const errors: unknown[] = [];
					// No wallet attached, no start(): the next process's host.
					const host = nextHost(p.s, errors);
					const before = p.s.conversionRows();
					const store = p.s.store as unknown as {
						transaction<V>(run: (tx: unknown) => V): V;
					};
					const original = store.transaction;
					let transactions = 0;
					store.transaction = <V>(run: (tx: unknown) => V): V => {
						transactions++;
						return original.call(store, run) as V;
					};
					const ctx = contextOf(x, p, {
						cause,
						localInput: cause !== 'parent-close' && p === x.giver
					});
					let answer: Promise<void>;
					try {
						answer = host.revertConversionFunding(ctx);
						// Written before the call's first await returned control.
						expect(transactions, cause).to.equal(1);
						expect(
							changedKeys(before, p.s.conversionRows()),
							cause
						).to.deep.equal(
							[revertKey(x.digest), revertedKey(x.digest)].sort()
						);
					} finally {
						store.transaction = original;
					}
					await answer;
					expect(revertOf(x, p), cause).to.deep.equal(rowFor(ctx, 'present'));
					expect(rowOf(p, revertedKey(x.digest)), cause).to.equal(
						'{"version":1}'
					);
					// The record is not changed: it stays signed, which older builds read.
					expect(jsonOf(p, recordKey(x)), cause).to.deep.include({
						state: 'signed'
					});
					expect(errors, cause).to.deep.equal([]);
					forget(p, x.digest);
				}
				// While the wallet lock is held, by the attached host: it answers,
				// and its pass waits for the lock.
				let release!: () => void;
				const held = new Promise<void>((resolve) => (release = resolve));
				let entered!: () => void;
				const inside = new Promise<void>((resolve) => (entered = resolve));
				const holding = p.s.wallet.lock('wallet', async () => {
					entered();
					await held;
				});
				await inside;
				const calls = p.calls.length;
				await revert(x, p);
				expect(revertOf(x, p)).to.deep.equal(
					rowFor(contextOf(x, p), 'present')
				);
				await sleep(50);
				expect(
					p.calls.slice(calls),
					'nothing released under the held lock'
				).to.deep.equal([]);
				expect(revertOf(x, p)!.assets).to.equal(undefined);
				release();
				await holding;
				// The pass the answer started ran once the lock was free.
				await settled(p);
				expect(revertOf(x, p)!.assets).not.to.equal(undefined);
				// The direction's other spelling, as the other members map it.
				forget(p, x.digest);
				const plain = await outcome(() =>
					nextHost(p.s).revertConversionFunding(
						contextOf(x, p, {
							direction: (x.w.toAsset ? 'to-asset' : 'to-plain') as 'to-asset'
						})
					)
				);
				expect(plain).to.equal('answered');
			}
		});

		it('a repeat resolves and writes nothing; a differing repeat and a stored row that does not read are said and write nothing; a throwing onError changes no answer', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x12 });
			const p = x.giver;
			const errors: unknown[] = [];
			const host = nextHost(p.s, errors);
			const ctx = contextOf(x, p, { cause: 'stuck' });
			await host.revertConversionFunding(ctx);
			const first = p.s.conversionRows();
			// The same telling: at once, nothing written, nothing said.
			await host.revertConversionFunding(contextOf(x, p, { cause: 'stuck' }));
			expect(p.s.conversionRows()).to.deep.equal(first);
			expect(errors).to.deep.equal([]);
			// Each field the engine tells, changed: said once each, the first row stands.
			const changes: Partial<IAssetConversionRevert>[] = [
				{ cause: 'conflict' },
				{ direction: 'to-asset' },
				{ fundingTxid: 'ab'.repeat(32) },
				{ fundingOutputIndex: x.index + 1 },
				{ conflictTxid: 'ab'.repeat(32) },
				{ conflictHeight: 1 },
				{ inputIndex: 3 },
				{ localInput: false },
				{ peer: x.taker.s.ctx.peer },
				{ channelId: 'ce'.repeat(32) },
				{ attempt: Buffer.alloc(32, 0x77) }
			];
			for (const [n, change] of changes.entries()) {
				await host.revertConversionFunding(
					contextOf(x, p, { cause: 'stuck', ...change })
				);
				expect(p.s.conversionRows(), JSON.stringify(change)).to.deep.equal(
					first
				);
				expect(errors.length).to.equal(n + 1);
				expect((errors[n] as TapError).code).to.equal(R);
				expect((errors[n] as Error).message).to.equal(`${R}: ${T.telling}`);
			}
			// A stored row this build cannot read: compared raw, said, kept.
			for (const raw of ['{"version":2}', 'not json', 'null', '[]']) {
				putRow(p, revertKey(x.digest), raw);
				const said = errors.length;
				expect(await outcome(() => host.revertConversionFunding(ctx))).to.equal(
					'answered'
				);
				expect(rowOf(p, revertKey(x.digest))).to.equal(raw);
				expect(textsSince(errors, said)).to.deep.equal([T.telling]);
			}
			putRow(p, revertKey(x.digest), first[revertKey(x.digest)]);
			// A reporter that throws, in each reported case, changes no answer.
			const throwing = new DualConversionHost(
				p.s.store,
				{ feerateMarginPerKw: 250 },
				() => {
					throw Error('a reporter that fails');
				}
			);
			expect(
				await outcome(() =>
					throwing.revertConversionFunding(
						contextOf(x, p, { cause: 'conflict' })
					)
				)
			).to.equal('answered');
			putRow(p, revertKey(x.digest), 'not json');
			expect(
				await outcome(() => throwing.revertConversionFunding(ctx))
			).to.equal('answered');
			putRow(p, revertKey(x.digest), first[revertKey(x.digest)]);
			// The differs class and an unreadable record, said through a reporter that throws.
			forget(p, x.digest);
			const record = rowOf(p, recordKey(x))!;
			putRow(
				p,
				recordKey(x),
				JSON.stringify({ ...JSON.parse(record), channelId: 'ce'.repeat(32) })
			);
			expect(
				await outcome(() => throwing.revertConversionFunding(ctx))
			).to.equal('answered');
			expect(rowOf(p, revertKey(x.digest))).to.equal(undefined);
			putRow(p, recordKey(x), '{"version":7}');
			expect(
				await outcome(() => throwing.revertConversionFunding(ctx))
			).to.equal('answered');
			expect(revertOf(x, p)).to.deep.equal(rowFor(ctx, 'unreadable'));
			putRow(p, recordKey(x), record);
			// The context's own checks throw, before any write.
			forget(p, x.digest);
			const before = p.s.conversionRows();
			const bad: [string, Partial<IAssetConversionRevert>][] = [
				['an attempt of 31 bytes', { attempt: Buffer.alloc(31) }],
				['an attempt that is no Buffer', { attempt: 'aa'.repeat(32) as never }],
				['a channel id in upper case', { channelId: 'AB'.repeat(32) }],
				['a peer of 32 bytes', { peer: '02'.repeat(32) }],
				['a cause outside the three', { cause: 'operator' as never }],
				['a direction outside the two', { direction: 'sideways' as never }],
				['a final digest of 63 characters', { finalDigest: 'a'.repeat(63) }],
				['a candidate txid not hex', { fundingTxid: 'zz'.repeat(32) }],
				['a conflict txid of 66 characters', { conflictTxid: 'a'.repeat(66) }],
				['a negative output', { fundingOutputIndex: -1 }],
				['a fractional height', { conflictHeight: 1.5 }],
				['an input index that is not a number', { inputIndex: '0' as never }],
				['localInput not a boolean', { localInput: 1 as never }]
			];
			for (const [name, change] of bad) {
				const said = errors.length;
				expect(
					await outcome(() =>
						host.revertConversionFunding(contextOf(x, p, change))
					),
					name
				).to.equal(refused(T.context));
				expect(errors.length - said, name).to.equal(1);
				expect(p.s.conversionRows(), name).to.deep.equal(before);
			}
		});

		it('each record class: present, abandoned, missing, unreadable and a matching record not signed write the row with their class; one of another channel, peer, direction or final digest writes nothing and is said', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x13 });
			for (const p of [x.giver, x.taker]) {
				const errors: unknown[] = [];
				const host = nextHost(p.s, errors);
				const record = JSON.parse(rowOf(p, recordKey(x))!) as Record<
					string,
					unknown
				>;
				const ctx = contextOf(x, p);
				const classes: [string, string | undefined, string][] = [
					['present', JSON.stringify(record), 'present'],
					[
						'abandoned',
						JSON.stringify({ ...record, state: 'abandoned', reason: 'x' }),
						'abandoned'
					],
					[
						'abandoned of another channel',
						JSON.stringify({
							...record,
							state: 'abandoned',
							channelId: 'ce'.repeat(32)
						}),
						'abandoned'
					],
					['missing', undefined, 'missing'],
					['unreadable', '{"version":1,"attempt":"00"}', 'unreadable'],
					['not json', 'not json', 'unreadable'],
					[
						'retained, matching',
						JSON.stringify({ ...record, state: 'retained' }),
						'missing'
					]
				];
				for (const [name, value, kind] of classes) {
					putRow(p, recordKey(x), value);
					const said = errors.length;
					await host.revertConversionFunding(ctx);
					expect(revertOf(x, p), name).to.deep.equal(rowFor(ctx, kind));
					expect(rowOf(p, revertedKey(x.digest)), name).to.equal(
						'{"version":1}'
					);
					// The record itself is never written by the member.
					expect(rowOf(p, recordKey(x)), name).to.equal(value);
					expect(errors.length - said, name).to.equal(
						kind === 'unreadable' ? 1 : 0
					);
					if (kind === 'unreadable')
						expect((errors[said] as Error).message, name).to.equal(
							T.unreadableRecord
						);
					forget(p, x.digest);
				}
				// The differs class: nothing written, said once, resolved.
				const differs: [string, Record<string, unknown>][] = [
					['another channel', { channelId: 'ce'.repeat(32) }],
					[
						'another peer',
						{ peer: p === x.giver ? x.taker.s.ctx.peer : x.giver.s.ctx.peer }
					],
					['another direction', { direction: 'to-bitcoin' }],
					['another final digest', { finalDigest: 'ab'.repeat(32) }],
					['no final digest yet', { state: 'verified', finalDigest: undefined }]
				];
				for (const [name, change] of differs) {
					putRow(p, recordKey(x), JSON.stringify({ ...record, ...change }));
					const before = p.s.conversionRows();
					const said = errors.length;
					expect(
						await outcome(() => host.revertConversionFunding(ctx)),
						name
					).to.equal('answered');
					expect(p.s.conversionRows(), name).to.deep.equal(before);
					expect(textsSince(errors, said), name).to.deep.equal([T.differs]);
				}
				putRow(p, recordKey(x), JSON.stringify(record));
			}
		});
	});

	describe("RV2: the pass's asset half, by the digest/ state", () => {
		const WORLDS = [
			{
				toAsset: true,
				change: true,
				takerRole: 'acceptor' as const,
				name: 'to an asset'
			},
			{
				toAsset: false,
				change: false,
				takerRole: 'opener' as const,
				name: 'to bitcoin'
			}
		];

		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: a conflict, a parent close and a stuck revert over no digest/ row release the coins and units at each side and keep every part`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0x20 + n });
				const g = x.giver;
				const coins = frozenUnder(x, tagOf(x));
				const selected = unpack<{ selected: tapgarden.OwnedAssetRecord[] }>(
					unbytes(rowOf(g, conversionLocalKey(hex(x.w.attempt)))!)
				).selected;
				expect(coins).to.have.length.above(0);
				expect(await unitsHeld(x)).to.have.length(o.toAsset ? 1 : 0);
				for (const cause of ['conflict', 'parent-close', 'stuck'] as const)
					for (const p of [x.giver, x.taker]) {
						const w = watch(p);
						const parts = partsOf(x, p);
						const assets = await p.s.wallet.stores.assets.listAssets();
						const calls = p.calls.length;
						const said = p.s.errors.length;
						await revert(x, p, {
							cause,
							localInput: cause !== 'parent-close' && p === x.giver
						});
						await settled(p);
						const tag = tagOf(x);
						const cancelTag = cancelTagOf(x);
						expect(releasesSince(p, calls), cause).to.deep.equal([
							'releaseAssets ' + tag,
							'releaseFunding ' + tag,
							'releaseFunding ' + cancelTag
						]);
						if (p === x.giver) {
							expect(frozenUnder(x, tag), cause).to.deep.equal([]);
							expect(await unitsHeld(x), cause).to.deep.equal([]);
						}
						const row = revertOf(x, p)!;
						expect(row.assets, cause).to.deep.equal({
							at: w.tip,
							digest: 'none',
							unsuspended: [],
							quarantined: [],
							stranded: []
						});
						expect(row.done, cause).to.deep.equal({
							at: w.tip,
							released: [tag, cancelTag],
							kept: []
						});
						expect(rowOf(p, revertedKey(x.digest)), cause).to.equal(undefined);
						// Nothing deleted, nothing of the asset store changed but the units' reservation.
						expect(partsOf(x, p), cause).to.deep.equal(parts);
						expect(
							(await p.s.wallet.stores.assets.listAssets()).map((r) => ({
								...r,
								reservedBy: undefined,
								reservedAt: undefined
							})),
							cause
						).to.deep.equal(
							assets.map((r) => ({
								...r,
								reservedBy: undefined,
								reservedAt: undefined
							}))
						);
						expect(p.s.errors.length, cause).to.equal(said);
						expect(w.waits).to.equal(0);
						// Frozen and reserved again, as a fresh attempt of the case would be.
						forget(p, x.digest);
						if (p === x.giver) {
							for (const op of coins) x.w.giver.funding.frozen.set(op, tag);
							if (selected.length)
								expect(
									await g.s.wallet.stores.assets.reserveAssets!(tag, selected)
								).to.equal(true);
						}
					}
			});

		const STATES: { giver: State; taker: State }[] = [
			{ giver: 'staged-nothing', taker: 'staged-nothing' },
			{ giver: 'staged-whole', taker: 'staged-whole' },
			{ giver: 'staged-whole', taker: 'staged-partial' },
			{ giver: 'confirmed', taker: 'confirmed' },
			{ giver: 'retracted-none', taker: 'retracted-none' },
			{ giver: 'retracted-staged-nothing', taker: 'retracted-staged-nothing' },
			{ giver: 'retracted-staged-whole', taker: 'retracted-staged-partial' },
			{ giver: 'retracted-confirmed', taker: 'retracted-confirmed' }
		];
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: a stuck revert over each digest/ state quarantines what retract would, gives the joint records back as their pre-image, strands what confirm spent and says it once, marks the era head, releases the coins and units, and deletes no part`, async function () {
				if (!revocable()) return this.skip();
				for (const [k, states] of STATES.entries()) {
					if (!o.toAsset && states.taker.endsWith('partial')) continue;
					const x = await staged({ ...o, attempt: 0x28 + 0x10 * n + k });
					for (const p of [x.giver, x.taker]) {
						const state = p === x.giver ? states.giver : states.taker;
						await stage(x, p, state);
						const label = `${o.name} ${p === x.giver ? 'giver' : 'taker'} ${state}`;
						const digest = jsonOf<{
							imports: tapgarden.OwnedAssetRecord[];
							spends: tapgarden.OwnedAssetRecord[];
						}>(p, digestKey(x.digest));
						const head = jsonOf(p, eraKey(p.s.ctx.channelId));
						const before = new Map(
							(await p.s.wallet.stores.assets.listAssets()).map((r) => [
								key(r),
								r
							])
						);
						const parts = partsOf(x, p);
						const w = watch(p);
						const said = p.s.errors.length;
						await revert(x, p, { cause: 'stuck', localInput: true });
						await settled(p);
						const base = state.replace(/^retracted-/, '');
						const written = base === 'staged-whole' || base === 'confirmed';
						// What step 4 wrote: everything, nothing, or the taker's one record.
						const present =
							base === 'staged-partial'
								? digest!.imports.slice(0, -1)
								: written
									? digest!.imports
									: [];
						const parent =
							p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex;
						const strand =
							o.toAsset && p === x.giver && written
								? [x.w.minted.record.anchorOutPoint]
								: [];
						const row = revertOf(x, p)!;
						expect(row.assets, label).to.deep.equal({
							at: w.tip,
							digest: digestState(state),
							unsuspended: !o.toAsset && base !== 'none' ? [parent] : [],
							quarantined: [...new Set(present.map((r) => r.anchorOutPoint))],
							stranded: strand
						});
						expect(row.done, label).to.deep.include({ kept: [] });
						expect(rowOf(p, revertedKey(x.digest)), label).to.equal(undefined);
						const now = new Map(
							(await p.s.wallet.stores.assets.listAssets()).map((r) => [
								key(r),
								r
							])
						);
						const quarantined = new Set(present.map(key));
						for (const r of present)
							expect(now.get(key(r))!.spentExternally, label).to.equal(true);
						if (!o.toAsset && base !== 'none') {
							// The pre-image, exactly as digest/ stored it before the transition.
							for (const r of digest!.spends) {
								expect(now.get(key(r)), label).to.deep.equal(
									JSON.parse(JSON.stringify(r))
								);
								expect(now.get(key(r))!.spentExternally, label).not.to.equal(
									true
								);
							}
						}
						if (o.toAsset && p === x.giver) {
							const selected = now.get(key(x.w.minted.record))!;
							expect(selected.reservedBy, label).to.equal(undefined);
							expect(!!selected.spent, label).to.equal(written);
						}
						// Nothing else of the store changed.
						const joint = new Set((digest?.spends ?? []).map(key));
						for (const [k2, r] of before)
							if (
								!quarantined.has(k2) &&
								!joint.has(k2) &&
								k2 !== key(x.w.minted.record)
							)
								expect(now.get(k2), label + ' ' + k2).to.deep.equal(r);
						expect([...now.keys()].sort(), label).to.deep.equal(
							[...before.keys()].sort()
						);
						// The stranded anchor said once, after the commit that wrote assets.
						expect(textsSince(p.s.errors, said), label).to.deep.equal(
							strand.length ? [T.stranded] : []
						);
						if (strand.length)
							expect(
								(p.s.errors[said] as TapError).details,
								label
							).to.deep.include({
								outpoints: strand
							});
						// The era head after a confirm gains ended: 'stuck', and nothing else.
						if (base === 'confirmed')
							expect(jsonOf(p, eraKey(p.s.ctx.channelId)), label).to.deep.equal(
								{
									...head,
									ended: 'stuck'
								}
							);
						else
							expect(jsonOf(p, eraKey(p.s.ctx.channelId)), label).to.deep.equal(
								head
							);
						expect(jsonOf(p, digestKey(x.digest)), label).to.deep.equal(digest);
						expect(partsOf(x, p), label).to.deep.equal(parts);
						expect(w.waits, label).to.equal(0);
						// A later pass finds nothing owed: it reads nothing and says nothing.
						const reads = w.reads.length;
						await pass(p, w);
						expect(w.reads.length, label).to.equal(reads);
						expect(textsSince(p.s.errors, said).length, label).to.equal(
							strand.length
						);
						// Retract still answers over the row after the revert (#2277).
						expect(await outcome(() => retract(x, p)), label).to.equal(
							'answered'
						);
					}
				}
			});

		it('to bitcoin: the joint records come back only while the parent outpoint reads unspent, and without the parent part nothing comes back and that is said', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x48 });
			for (const p of [x.giver, x.taker]) {
				await confirm(x, p);
				const digest = jsonOf<{ spends: tapgarden.OwnedAssetRecord[] }>(
					p,
					digestKey(x.digest)
				)!;
				const parent = p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex;
				const w = watch(p);
				const said = p.s.errors.length;
				if (p === x.giver) {
					// The parent spent (a close the engine recovers): they stay spent.
					w.spent.set(parent, { tx: otherSpend(parent), height: w.tip - 10 });
				} else putRow(p, partKey(x.w, 'parent'), undefined);
				await revert(x, p, { cause: 'stuck' });
				await settled(p);
				const now = new Map(
					(await p.s.wallet.stores.assets.listAssets()).map((r) => [key(r), r])
				);
				for (const r of digest.spends)
					expect(now.get(key(r))!.spentExternally).to.equal(true);
				expect(revertOf(x, p)!.assets!.unsuspended).to.deep.equal([]);
				if (p === x.giver) {
					expect(w.reads).to.include('unspent ' + parent);
					expect(textsSince(p.s.errors, said)).to.deep.equal([]);
				} else {
					expect(w.reads).not.to.include('unspent ' + parent);
					expect(textsSince(p.s.errors, said)).to.deep.equal([T.stranded]);
					expect((p.s.errors[said] as TapError).details).to.deep.include({
						part: 'parent'
					});
				}
				expect(revertOf(x, p)!.done).not.to.equal(undefined);
			}
			// The write back is the pre-image, field for field, not a cleared
			// quarantine: a joint record confirm read already suspended (a
			// retract of an earlier conversion quarantined it) stays so.
			const y = await staged({ toAsset: false, attempt: 0x49 });
			const p = y.taker;
			await confirm(y, p);
			const row = jsonOf<{ spends: tapgarden.OwnedAssetRecord[] }>(
				p,
				digestKey(y.digest)
			)!;
			const preimage = row.spends.map((r) => ({ ...r, spentExternally: true }));
			putRow(
				p,
				digestKey(y.digest),
				JSON.stringify({ ...row, spends: preimage })
			);
			watch(p);
			await revert(y, p, { cause: 'stuck' });
			await settled(p);
			const parent = p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex;
			expect(revertOf(y, p)!.assets!.unsuspended).to.deep.equal([parent]);
			const now = new Map(
				(await p.s.wallet.stores.assets.listAssets()).map((r) => [key(r), r])
			);
			for (const r of preimage) expect(now.get(key(r))).to.deep.equal(r);
		});

		it("a record the member could not find or read (N7): to bitcoin the joint records come back from the parent part's own funding output, and to an asset a staged row is taken as the taker's, its present set quarantined", async function () {
			if (!revocable()) return this.skip();
			for (const [n, kind] of (['missing', 'unreadable'] as const).entries()) {
				const lose = (x: Staged, p: Party): void =>
					putRow(p, recordKey(x), kind === 'missing' ? undefined : 'not json');
				// To bitcoin, at each side after a confirm.
				const x = await staged({ toAsset: false, attempt: 0xa0 + n });
				for (const p of [x.giver, x.taker]) {
					await confirm(x, p);
					const digest = jsonOf<{
						imports: tapgarden.OwnedAssetRecord[];
						spends: tapgarden.OwnedAssetRecord[];
					}>(p, digestKey(x.digest))!;
					expect(digest.spends, kind).to.have.length.above(0);
					lose(x, p);
					watch(p);
					await revert(x, p, { cause: 'stuck' });
					await settled(p);
					const parent = p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex;
					const row = revertOf(x, p)!;
					expect(row.record, kind).to.equal(kind);
					expect(row.assets, kind).to.deep.equal({
						at: row.assets!.at,
						digest: 'confirmed',
						unsuspended: [parent],
						quarantined: [
							...new Set(digest.imports.map((r) => r.anchorOutPoint))
						],
						stranded: []
					});
					const now = new Map(
						(await p.s.wallet.stores.assets.listAssets()).map((r) => [
							key(r),
							r
						])
					);
					for (const r of digest.spends)
						expect(now.get(key(r)), kind).to.deep.equal(
							JSON.parse(JSON.stringify(r))
						);
					expect(row.done, kind).not.to.equal(undefined);
				}
				// To an asset, the taker's partial import: the present set
				// quarantined by retract's rule for an unknown role, not refused.
				const y = await staged({
					toAsset: true,
					change: true,
					attempt: 0xa2 + n
				});
				const t = y.taker;
				await stage(y, t, 'staged-partial');
				const digest = jsonOf<{ imports: tapgarden.OwnedAssetRecord[] }>(
					t,
					digestKey(y.digest)
				)!;
				const present = digest.imports.slice(0, -1);
				lose(y, t);
				watch(t);
				await revert(y, t, { cause: 'stuck' });
				await settled(t);
				const row = revertOf(y, t)!;
				expect(row.record, kind).to.equal(kind);
				expect(row.assets, kind).to.deep.include({
					digest: 'staged',
					quarantined: [...new Set(present.map((r) => r.anchorOutPoint))],
					stranded: []
				});
				const now = new Map(
					(await t.s.wallet.stores.assets.listAssets()).map((r) => [key(r), r])
				);
				for (const r of present)
					expect(now.get(key(r))!.spentExternally, kind).to.equal(true);
				expect(row.done, kind).not.to.equal(undefined);
			}
		});

		it("a step 1 failure (an unreadable digest/ row, an unreadable era head after a confirm, a partial set at the giver, a wallet without suspendAssetOutputs) is said once and leaves step 2's releases made; step 1 runs at the next pass, and an era head this build cannot read is never read for a row that is not confirmed", async function () {
			if (!revocable()) return this.skip();
			const cases = [
				{ name: 'an unreadable digest/ row', state: 'confirmed' as State },
				{
					name: 'an unreadable era head after a confirm',
					state: 'confirmed' as State
				},
				{ name: "the giver's partial set", state: 'staged-whole' as State },
				{
					name: 'a wallet without suspendAssetOutputs',
					state: 'confirmed' as State
				}
			];
			for (const [n, c] of cases.entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x50 + n
				});
				const g = x.giver;
				await stage(x, g, c.state);
				const digestRow = rowOf(g, digestKey(x.digest))!;
				const era = rowOf(g, eraKey(g.s.ctx.channelId));
				const suspend = g.s.wallet.stores.suspendAssetOutputs;
				let text = T.quarantine;
				if (n === 0) {
					putRow(g, digestKey(x.digest), '{"version":2}');
					text = T.digest;
				}
				if (n === 1) {
					putRow(g, eraKey(g.s.ctx.channelId), '{"version":2}');
					text = 'Unreadable asset conversion era';
				}
				if (n === 2) {
					const row = JSON.parse(digestRow) as { imports: unknown[] };
					putRow(
						g,
						digestKey(x.digest),
						JSON.stringify({
							...row,
							imports: [
								...row.imports,
								{ ...(row.imports[0] as object), assetId: '99'.repeat(32) }
							]
						})
					);
				}
				if (n === 3) {
					delete (g.s.wallet.stores as { suspendAssetOutputs?: unknown })
						.suspendAssetOutputs;
					text = 'Wallet needs atomic conversion receipt storage';
				}
				const w = watch(g);
				const said = g.s.errors.length;
				const calls = g.calls.length;
				await revert(x, g, { cause: 'stuck' });
				await settled(g);
				for (let i = 0; i < 2; i++) await pass(g, w);
				// Said once over three passes; the coins and units released at the first.
				expect(textsSince(g.s.errors, said), c.name).to.deep.equal([text]);
				expect(releasesSince(g, calls).slice(0, 3), c.name).to.deep.equal([
					'releaseAssets ' + tagOf(x),
					'releaseFunding ' + tagOf(x),
					'releaseFunding ' + cancelTagOf(x)
				]);
				expect(frozenUnder(x, tagOf(x)), c.name).to.deep.equal([]);
				expect(await unitsHeld(x), c.name).to.deep.equal([]);
				expect(revertOf(x, g)!.assets, c.name).to.equal(undefined);
				expect(revertOf(x, g)!.done, c.name).to.equal(undefined);
				expect(rowOf(g, revertedKey(x.digest)), c.name).to.equal(
					'{"version":1}'
				);
				// Mended: the next pass runs step 1 and ends.
				putRow(g, digestKey(x.digest), digestRow);
				putRow(g, eraKey(g.s.ctx.channelId), era);
				g.s.wallet.stores.suspendAssetOutputs = suspend;
				await pass(g, w);
				const row = revertOf(x, g)!;
				expect(row.assets, c.name).to.deep.include({
					digest: 'confirmed' === c.state ? 'confirmed' : 'staged'
				});
				expect(row.done, c.name).not.to.equal(undefined);
				expect(rowOf(g, revertedKey(x.digest)), c.name).to.equal(undefined);
			}
			// An unreadable era head beside a staged row: never read, step 1 completes.
			const y = await staged({ toAsset: true, change: true, attempt: 0x58 });
			const g = y.giver;
			await stage(y, g, 'staged-whole');
			putRow(g, eraKey(g.s.ctx.channelId), '{"version":2}');
			watch(g);
			const said = g.s.errors.length;
			await revert(y, g, { cause: 'stuck' });
			await settled(g);
			expect(revertOf(y, g)!.assets).to.deep.include({ digest: 'staged' });
			expect(revertOf(y, g)!.done).not.to.equal(undefined);
			expect(rowOf(g, eraKey(g.s.ctx.channelId))).to.equal('{"version":2}');
			expect(textsSince(g.s.errors, said)).to.deep.equal([T.stranded]);
		});

		it('a selected anchor step 4 never spent is never stranded: not when step 1 runs only after step 2 released it and a wallet send spent it', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xa4 });
			const g = x.giver;
			await stage(x, g, 'staged-nothing');
			const digestRow = rowOf(g, digestKey(x.digest))!;
			// Step 1 cannot read the row at the first pass; step 2 releases the units.
			putRow(g, digestKey(x.digest), '{"version":2}');
			const w = watch(g);
			const said = g.s.errors.length;
			await revert(x, g, { cause: 'stuck' });
			await settled(g);
			expect(await unitsHeld(x)).to.deep.equal([]);
			expect(revertOf(x, g)!.assets).to.equal(undefined);
			// An ordinary send of the wallet spends the released anchor.
			const assets = g.s.wallet.stores.assets;
			const anchor = (await assets.listAssets()).find(
				(r) => key(r) === key(x.w.minted.record)
			)!;
			await assets.putAsset({ ...anchor, spent: true });
			// Mended: step 1 runs, and finds nothing confirm's transition spent.
			putRow(g, digestKey(x.digest), digestRow);
			await pass(g, w);
			const row = revertOf(x, g)!;
			expect(row.assets).to.deep.include({ digest: 'staged', stranded: [] });
			expect(textsSince(g.s.errors, said)).to.deep.equal([T.digest]);
		});
	});

	describe("RV3: the coins, and a kept cancel's rules", () => {
		/** What a case reads of the giver's coins: each tag's freeze, the marker and the end. */
		const coinsOf = (
			x: Staged
		): {
			conversion: string[];
			cancel: string[];
			owed: boolean;
			done?: Row['done'];
		} => ({
			conversion: frozenUnder(x, tagOf(x)),
			cancel: frozenUnder(x, cancelTagOf(x)),
			owed: rowOf(x.giver, revertedKey(x.digest)) !== undefined,
			done: revertOf(x, x.giver)?.done
		});
		/** The binding's depth set to `depth`, as prepare wrote it. */
		const bindingDepth = (x: Staged, depth: number): void => {
			const at = partKey(x.w, 'binding');
			const binding = unpack<Record<string, unknown>>(
				unbytes(rowOf(x.giver, at)!)
			);
			putRow(
				x.giver,
				at,
				Buffer.from(
					JSON.stringify({ ...binding, minimumDepth: depth })
				).toString('base64')
			);
		};

		it('no cancel part releases both tags at once; an unreadable part keeps both, said once; the cancel that won releases both; the units go back at the first pass in each', async function () {
			if (!revocable()) return this.skip();
			for (const [n, c] of ['none', 'unreadable', 'won'].entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x60 + n
				});
				const g = x.giver;
				const reserved = frozenUnder(x, tagOf(x));
				const added = addedCoin(x);
				let cancel: Cancel | undefined;
				if (c !== 'none') cancel = storedCancel(x, [added]);
				if (c === 'unreadable')
					putRow(g, partKey(x.w, 'cancel'), '{"version":2}');
				const part = rowOf(g, partKey(x.w, 'cancel'));
				const w = watch(g);
				const said = g.s.errors.length;
				await revert(x, g, {
					conflictTxid: c === 'won' ? cancel!.txid : CONFLICT
				});
				await settled(g);
				await pass(g, w);
				expect(await unitsHeld(x), c).to.deep.equal([]);
				if (c === 'unreadable') {
					expect(coinsOf(x), c).to.deep.equal({
						conversion: reserved,
						cancel: [added.outpoint],
						owed: true,
						done: undefined
					});
					expect(textsSince(g.s.errors, said), c).to.deep.equal([
						T.cancelDiffers
					]);
					expect(w.sent, c).to.deep.equal([]);
				} else {
					expect(coinsOf(x), c).to.deep.equal({
						conversion: [],
						cancel: [],
						owed: false,
						done: { at: w.tip, released: [tagOf(x), cancelTagOf(x)], kept: [] }
					});
					// No chain read for the coins: no rule needs one.
					expect(
						w.reads.filter((r) => !r.startsWith('tip')),
						c
					).to.deep.equal([]);
					expect(textsSince(g.s.errors, said), c).to.deep.equal([]);
				}
				// The part is kept, as it was.
				expect(rowOf(g, partKey(x.w, 'cancel')), c).to.equal(part);
			}
		});

		it("lost to a foreign spend: nothing is sent and both tags stay while that spend is in a mempool, at height 0 or shallow, and both go at the larger of the binding's depth and 6; a binding of 9 makes it 9", async function () {
			if (!revocable()) return this.skip();
			for (const [n, depth] of [undefined, 9].entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x64 + n
				});
				const g = x.giver;
				if (depth === 9) bindingDepth(x, 9);
				const D = Math.max(depth ?? x.depth, 6);
				const reserved = frozenUnder(x, tagOf(x));
				const added = addedCoin(x);
				const cancel = storedCancel(x, [added]);
				const w = watch(g);
				// The added coin spent by a wallet send of this wallet.
				const send = otherSpend(added.outpoint);
				w.spent.set(added.outpoint, { tx: send, height: 0 });
				await revert(x, g, { cause: 'parent-close', localInput: false });
				await settled(g);
				const kept = {
					conversion: reserved,
					cancel: [added.outpoint],
					owed: true,
					done: undefined
				};
				expect(coinsOf(x), 'in a mempool').to.deep.equal(kept);
				expect(await unitsHeld(x)).to.deep.equal([]);
				for (const height of [w.tip, w.tip - D + 2]) {
					// Height 0 was the mempool; a shallow block, one short of D.
					w.spent.set(added.outpoint, { tx: send, height });
					await pass(g, w);
					expect(coinsOf(x), 'at height ' + height).to.deep.equal(kept);
				}
				expect(w.sent, 'never sent over a foreign spend').to.deep.equal([]);
				w.spent.set(added.outpoint, { tx: send, height: w.tip - D + 1 });
				await pass(g, w);
				expect(coinsOf(x), 'at D').to.deep.equal({
					conversion: [],
					cancel: [],
					owed: false,
					done: {
						at: w.tip,
						released: [tagOf(x), cancelTagOf(x)],
						kept: cancel.inputs,
						broadcast: cancel.txid
					}
				});
				expect(w.sent).to.deep.equal([]);
				expect(w.waits).to.equal(0);
			}
		});

		it('another conflict with its inputs unspent: the stored cancel is sent at each pass, again once dropped, a refusal said once with the marker kept, kept at height 0 and shallow, and both tags go once it is buried at the depth', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x66 });
			const g = x.giver;
			const D = Math.max(x.depth, 6);
			const reserved = frozenUnder(x, tagOf(x));
			const added = addedCoin(x);
			const cancel = storedCancel(x, [added]);
			const w = watch(g);
			const said = g.s.errors.length;
			await revert(x, g);
			await settled(g);
			const kept = {
				conversion: reserved,
				cancel: [added.outpoint],
				owed: true,
				done: undefined
			};
			expect(w.sent).to.deep.equal([cancel.txid]);
			expect(coinsOf(x)).to.deep.equal(kept);
			// Each pass sends it again: nothing else will, and a mempool can drop it.
			await pass(g, w);
			expect(w.sent).to.deep.equal([cancel.txid, cancel.txid]);
			// A refusal at two passes: said once, the marker kept.
			w.refuse = Error('the network refused it');
			await pass(g, w);
			await pass(g, w);
			expect(textsSince(g.s.errors, said)).to.deep.equal([
				'the network refused it'
			]);
			expect(coinsOf(x)).to.deep.equal(kept);
			w.refuse = undefined;
			// In a mempool: every input spent by the cancel at height 0. Kept, and sent again.
			const inMempool = (height: number): void => {
				for (const op of cancel.inputs)
					w.spent.set(op, { tx: cancel.msg, height });
				if (height > 0) {
					w.status.set(cancel.txid, 'confirmed');
					w.heights.set(cancel.txid, height);
				} else w.status.set(cancel.txid, 'unconfirmed');
			};
			inMempool(0);
			const sent = w.sent.length;
			await pass(g, w);
			expect(coinsOf(x), 'at height 0').to.deep.equal(kept);
			expect(w.sent.length).to.equal(sent + 1);
			// Confirmed, one short of the depth: kept, and sent again (a known identical transaction).
			inMempool(w.tip - D + 2);
			await pass(g, w);
			expect(coinsOf(x), 'one short').to.deep.equal(kept);
			expect(w.waits).to.equal(0);
			// Buried at the depth: both tags go, and nothing is sent.
			inMempool(w.tip - D + 1);
			const before = w.sent.length;
			await pass(g, w);
			expect(w.sent.length).to.equal(before);
			expect(coinsOf(x)).to.deep.equal({
				conversion: [],
				cancel: [],
				owed: false,
				done: {
					at: w.tip,
					released: [tagOf(x), cancelTagOf(x)],
					kept: cancel.inputs,
					broadcast: cancel.txid
				}
			});
			// Its height from its status alone, with no spender read naming it.
			const y = await staged({ toAsset: true, change: true, attempt: 0x67 });
			const c2 = storedCancel(y);
			const v = watch(y.giver);
			v.status.set(c2.txid, 'confirmed');
			v.heights.set(c2.txid, v.tip - 5);
			await revert(y, y.giver);
			await settled(y.giver);
			expect(rowOf(y.giver, revertedKey(y.digest))).to.equal(undefined);
			expect(v.reads).to.include('height ' + c2.txid);
			expect(v.sent).to.deep.equal([]);
		});

		it('an input read spent while spender names nothing sends nothing and keeps the marker (R3); a parent close with its inputs unspent sends the cancel and keeps it', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x68 });
			const g = x.giver;
			const reserved = frozenUnder(x, tagOf(x));
			const cancel = storedCancel(x);
			const w = watch(g);
			w.spent.set(cancel.inputs[0], null);
			await revert(x, g, { cause: 'parent-close', localInput: false });
			await settled(g);
			await pass(g, w);
			expect(w.sent).to.deep.equal([]);
			expect(coinsOf(x)).to.deep.equal({
				conversion: reserved,
				cancel: [],
				owed: true,
				done: undefined
			});
			expect(w.reads).to.include('spender ' + cancel.inputs[0]);
			// The listing catches up: unspent again, the cancel goes out.
			w.spent.delete(cancel.inputs[0]);
			await pass(g, w);
			expect(w.sent).to.deep.equal([cancel.txid]);
			expect(coinsOf(x).owed).to.equal(true);
		});

		it("a stuck revert after a confirm: the cancel tag went at the confirm, the conversion's tag is kept, and the cancel is sent only while each added coin reads unspent", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x69 });
			const g = x.giver;
			const reserved = frozenUnder(x, tagOf(x));
			const added = addedCoin(x);
			const cancel = storedCancel(x, [added]);
			await confirm(x, g);
			// Section 6: the confirm released the cancel tag at the giver.
			expect(frozenUnder(x, cancelTagOf(x))).to.deep.equal([]);
			expect(rowOf(g, cancelReleaseKey(hex(x.w.attempt)))).to.equal(undefined);
			const w = watch(g);
			// The freed coin spent by a wallet send: nothing is sent.
			w.spent.set(added.outpoint, {
				tx: otherSpend(added.outpoint),
				height: 0
			});
			await revert(x, g, { cause: 'stuck' });
			await settled(g);
			expect(w.sent).to.deep.equal([]);
			expect(coinsOf(x)).to.deep.equal({
				conversion: reserved,
				cancel: [],
				owed: true,
				done: undefined
			});
			// That send buried at the depth: the conversion's tag goes too.
			w.spent.set(added.outpoint, {
				tx: otherSpend(added.outpoint),
				height: w.tip - Math.max(x.depth, 6) + 1
			});
			await pass(g, w);
			expect(coinsOf(x)).to.deep.include({
				conversion: [],
				cancel: [],
				owed: false
			});
			expect(revertOf(x, g)!.assets).to.deep.include({
				digest: 'confirmed',
				stranded: [x.w.minted.record.anchorOutPoint]
			});
			expect(revertOf(x, g)!.done).to.deep.include({
				kept: cancel.inputs,
				broadcast: cancel.txid
			});
		});

		it('a chain port without spender: an input read spent releases both at once, said, while the cancel is absent, and keeps them while it is not; a port with neither read releases at once, said; inputs that read unspent are sent', async function () {
			if (!revocable()) return this.skip();
			for (const [n, port] of [
				{ spender: false, status: 'absent' },
				{ spender: false, status: 'unconfirmed' },
				{ spender: false, status: false },
				{ spender: false, status: false, unspent: true }
			].entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x6a + n
				});
				const g = x.giver;
				const reserved = frozenUnder(x, tagOf(x));
				const cancel = storedCancel(x);
				const w = watch(g, { spender: false, status: port.status !== false });
				if (port.status === 'unconfirmed')
					w.status.set(cancel.txid, 'unconfirmed');
				if (!port.unspent) w.spent.set(cancel.inputs[0], null);
				const said = g.s.errors.length;
				await revert(x, g);
				await settled(g);
				const label = JSON.stringify(port);
				if (port.unspent) {
					expect(w.sent, label).to.deep.equal([cancel.txid]);
					expect(coinsOf(x).owed, label).to.equal(true);
				} else if (port.status === 'unconfirmed') {
					expect(w.sent, label).to.deep.equal([]);
					expect(coinsOf(x), label).to.deep.equal({
						conversion: reserved,
						cancel: [],
						owed: true,
						done: undefined
					});
				} else {
					expect(w.sent, label).to.deep.equal([]);
					expect(coinsOf(x), label).to.deep.include({
						conversion: [],
						cancel: [],
						owed: false
					});
					expect(textsSince(g.s.errors, said), label).to.deep.equal([
						T.differs
					]);
					expect((g.s.errors[said] as TapError).details, label).to.deep.include(
						{
							part: port.status === false ? 'reads' : 'spender'
						}
					);
				}
			}
		});

		it("a record the member could not find or read: a readable cancel part takes the rules (sent and kept, not released) at the revert's own depth, said once; with none, both tags go and that is said", async function () {
			if (!revocable()) return this.skip();
			for (const [n, kind] of [
				'unreadable',
				'missing',
				'abandoned'
			].entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x70 + n
				});
				const g = x.giver;
				const reserved = frozenUnder(x, tagOf(x));
				const cancel = storedCancel(x);
				const record = rowOf(g, recordKey(x))!;
				putRow(
					g,
					recordKey(x),
					kind === 'unreadable'
						? 'not json'
						: kind === 'missing'
							? undefined
							: JSON.stringify({ ...JSON.parse(record), state: 'abandoned' })
				);
				// A store that lost the attempt's binding too.
				if (kind !== 'abandoned') putRow(g, partKey(x.w, 'binding'), undefined);
				const w = watch(g);
				const said = g.s.errors.length;
				await revert(x, g);
				await settled(g);
				await pass(g, w);
				expect(revertOf(x, g)!.record, kind).to.equal(kind);
				expect(w.sent, kind).to.deep.equal([cancel.txid, cancel.txid]);
				expect(coinsOf(x), kind).to.deep.equal({
					conversion: reserved,
					cancel: [],
					owed: true,
					done: undefined
				});
				expect(textsSince(g.s.errors, said), kind).to.deep.equal(
					kind === 'abandoned'
						? []
						: kind === 'unreadable'
							? [T.unreadableRecord, T.differs]
							: [T.differs]
				);
				// The depth without a binding is the revert's own 6.
				if (kind !== 'abandoned') {
					for (const op of cancel.inputs)
						w.spent.set(op, { tx: cancel.msg, height: w.tip - 4 });
					await pass(g, w);
					expect(coinsOf(x).owed, kind + ' at 5').to.equal(true);
					for (const op of cancel.inputs)
						w.spent.set(op, { tx: cancel.msg, height: w.tip - 5 });
					await pass(g, w);
					expect(coinsOf(x).owed, kind + ' at 6').to.equal(false);
				}
				// With no cancel part: both go at once, and that is said.
				const y = await staged({
					toAsset: true,
					change: true,
					attempt: 0x74 + n
				});
				const other = rowOf(y.giver, recordKey(y))!;
				putRow(
					y.giver,
					recordKey(y),
					kind === 'unreadable'
						? 'not json'
						: kind === 'missing'
							? undefined
							: JSON.stringify({ ...JSON.parse(other), state: 'abandoned' })
				);
				const v = watch(y.giver);
				const before = y.giver.s.errors.length;
				await revert(y, y.giver);
				await settled(y.giver);
				expect(frozenUnder(y, tagOf(y)), kind).to.deep.equal([]);
				expect(rowOf(y.giver, revertedKey(y.digest)), kind).to.equal(undefined);
				expect(textsSince(y.giver.s.errors, before).at(-1), kind).to.equal(
					T.differs
				);
				expect(
					(y.giver.s.errors.at(-1) as TapError).details,
					kind
				).to.deep.include({
					part: 'cancel'
				});
				expect(v.waits, kind).to.equal(0);
			}
		});

		it('across three passes of a kept freeze: one stranded report and one parent read', async function () {
			if (!revocable()) return this.skip();
			for (const [n, toAsset] of [true, false].entries()) {
				const x = await staged({ toAsset, change: true, attempt: 0x78 + n });
				const g = x.giver;
				storedCancel(x);
				await confirm(x, g);
				const w = watch(g);
				const said = g.s.errors.length;
				await revert(x, g, { cause: 'stuck' });
				await settled(g);
				for (let i = 0; i < 2; i++) await pass(g, w);
				expect(w.sent.length, String(toAsset)).to.equal(3);
				expect(rowOf(g, revertedKey(x.digest)), String(toAsset)).not.to.equal(
					undefined
				);
				const parent = g.s.ctx.parent.txid + ':' + g.s.ctx.parent.outputIndex;
				expect(
					w.reads.filter((r) => r === 'unspent ' + parent).length
				).to.equal(toAsset ? 0 : 1);
				expect(textsSince(g.s.errors, said)).to.deep.equal(
					toAsset ? [T.stranded] : []
				);
			}
		});
	});

	describe('RV4: the triggers, the locks and the repairs', () => {
		it("the pass runs at attach, after the abandons' releases; after the member; after a repeat whose marker is still owed; and only for an owed marker", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x80 });
			const g = x.giver;
			const w = watch(g);
			// Told while no wallet is attached: the row and marker wait.
			await nextHost(g.s).revertConversionFunding(contextOf(x, g));
			expect(rowOf(g, revertedKey(x.digest))).to.equal('{"version":1}');
			// An abandon's release owed beside it, of an attempt this store lost.
			const other = 'a5'.repeat(32);
			putRow(g, conversionNamespace + 'release/' + other, '{"version":1}');
			// The next process's attach: the abandon's releases, then the revert's.
			const next = nextHost(g.s);
			const calls = g.calls.length;
			await next.attach(g.s.wallet);
			expect(releasesSince(g, calls)).to.deep.equal([
				'releaseFunding dual-conversion/' + other,
				'releaseFunding dual-conversion-cancel/' + other,
				'releaseAssets dual-conversion/' + other,
				'releaseAssets ' + tagOf(x),
				'releaseFunding ' + tagOf(x),
				'releaseFunding ' + cancelTagOf(x)
			]);
			expect(rowOf(g, revertedKey(x.digest))).to.equal(undefined);
			expect(revertOf(x, g)!.done).not.to.equal(undefined);
			expect(w.waits).to.equal(0);
			// An owed repeat starts the pass; one whose marker is gone does not.
			const t = x.taker;
			watch(t);
			await nextHost(t.s).revertConversionFunding(contextOf(x, t));
			const before = t.calls.length;
			await revert(x, t);
			await settled(t);
			expect(releasesSince(t, before)).to.have.length(3);
			expect(rowOf(t, revertedKey(x.digest))).to.equal(undefined);
			const after = t.calls.length;
			await revert(x, t);
			await settled(t);
			expect(t.calls.length).to.equal(after);
			// With nothing owed, the pass takes no lock.
			let locks = 0;
			const lock = t.s.wallet.lock;
			(t.s.wallet as { lock: typeof lock }).lock = <V>(
				scope: string,
				fn: () => Promise<V>
			): Promise<V> => {
				locks++;
				return lock(scope, fn);
			};
			await pass(t);
			expect(locks).to.equal(0);
			(t.s.wallet as { lock: typeof lock }).lock = lock;
		});

		it('in resume(), with the conversion opt-in only, and not awaited by it', async function () {
			const restore = withAssetEngine();
			const surfaces = (
				native.channel as {
					AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
				}
			).AUXILIARY_CHANNELS_API?.surfaces;
			const revertPass = DualConversionHost.prototype.revertPass;
			try {
				if (
					!engineStatesItsOwnContract() ||
					!surfaces?.includes('assetConversion:v1')
				)
					return this.skip();
				let asked = 0;
				DualConversionHost.prototype.revertPass = function (): Promise<void> {
					asked++;
					// Never settles: a resume() that awaited it would never resolve.
					return new Promise<void>(() => undefined);
				};
				for (const optIn of [true, false]) {
					const host = createAssetLightningHost({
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
							...(optIn && { assetConversion: {} })
						}
					});
					host.attachment.bind(fakeNode());
					const service = host.start(fakeWallet(), {
						fetchProvenance: async (): Promise<never> => {
							throw Error('no proof server in this test');
						}
					});
					const before = asked;
					let late = false;
					await Promise.race([
						service.resume(),
						sleep(5_000).then(() => {
							late = true;
						})
					]);
					expect(late, 'resume() awaited the pass').to.equal(false);
					expect(asked - before, String(optIn)).to.equal(optIn ? 1 : 0);
					service.close();
				}
			} finally {
				DualConversionHost.prototype.revertPass = revertPass;
				restore();
			}
		});

		it('one wallet lock per marker, the marker read again inside it: two passes at once release each marker once', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x81 });
			const g = x.giver;
			const w = watch(g);
			const quiet = nextHost(g.s);
			await quiet.revertConversionFunding(contextOf(x, g));
			// A second revert, of an attempt this store lost.
			const lost = contextOf(x, g, {
				attempt: Buffer.alloc(32, 0x5a),
				finalDigest: '5b'.repeat(32)
			});
			await quiet.revertConversionFunding(lost);
			let locks = 0;
			const lock = g.s.wallet.lock;
			(g.s.wallet as { lock: typeof lock }).lock = <V>(
				scope: string,
				fn: () => Promise<V>
			): Promise<V> => {
				if (scope === 'wallet') locks++;
				return lock(scope, fn);
			};
			const calls = g.calls.length;
			await Promise.all([g.s.host.revertPass(), g.s.host.revertPass()]);
			(g.s.wallet as { lock: typeof lock }).lock = lock;
			// Two passes, two markers each: four holds, and each marker's releases once.
			expect(locks).to.equal(4);
			expect(releasesSince(g, calls)).to.have.length(6);
			for (const d of [x.digest, lost.finalDigest])
				expect(rowOf(g, revertedKey(d))).to.equal(undefined);
			expect(revertOf(x, g, lost.finalDigest)!.record).to.equal('missing');
			expect(w.waits).to.equal(0);
		});

		it('a failure is said once per process with its marker kept, and a detach stops the pass between markers', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x82 });
			const g = x.giver;
			const w = watch(g);
			const assets = g.s.wallet.stores.assets;
			const release = assets.releaseAssets!;
			assets.releaseAssets = async (): Promise<void> => {
				throw Error('the asset store is offline');
			};
			const said = g.s.errors.length;
			await revert(x, g);
			await settled(g);
			for (let i = 0; i < 3; i++) await pass(g, w);
			expect(textsSince(g.s.errors, said)).to.deep.equal([
				'the asset store is offline'
			]);
			expect(rowOf(g, revertedKey(x.digest))).to.equal('{"version":1}');
			expect(revertOf(x, g)!.assets).not.to.equal(undefined);
			expect(revertOf(x, g)!.done).to.equal(undefined);
			assets.releaseAssets = release;
			await pass(g, w);
			expect(rowOf(g, revertedKey(x.digest))).to.equal(undefined);
			// Two markers; a detach while the first is in hand: the second waits.
			const quiet = nextHost(g.s);
			const a = contextOf(x, g, {
				attempt: Buffer.alloc(32, 0x61),
				finalDigest: '61'.repeat(32)
			});
			const b = contextOf(x, g, {
				attempt: Buffer.alloc(32, 0x62),
				finalDigest: '62'.repeat(32)
			});
			await quiet.revertConversionFunding(a);
			await quiet.revertConversionFunding(b);
			const anchor = g.s.wallet.anchor as unknown as Record<
				string,
				(tag: string) => Promise<void>
			>;
			const releaseFunding = anchor.releaseFunding;
			anchor.releaseFunding = async (tag: string): Promise<void> => {
				g.s.host.detach();
				return releaseFunding(tag);
			};
			await g.s.host.attach(g.s.wallet);
			anchor.releaseFunding = releaseFunding;
			expect(rowOf(g, revertedKey(a.finalDigest))).to.equal(undefined);
			expect(rowOf(g, revertedKey(b.finalDigest))).to.equal('{"version":1}');
			await g.s.host.attach(g.s.wallet);
			expect(rowOf(g, revertedKey(b.finalDigest))).to.equal(undefined);
		});

		it('a process that ends between any two steps is repaired by the next pass', async function () {
			if (!revocable()) return this.skip();
			const ends: [string, (p: Party) => () => void][] = [
				[
					'inside step 1, after the quarantine, before its commit',
					(p): (() => void) =>
						endingAtOnce(
							p,
							(at, value) =>
								at.includes('/revert/') && value.includes('"assets"')
						)
				],
				[
					"after step 1's commit, before step 2",
					(p) => {
						const assets = p.s.wallet.stores.assets;
						const release = assets.releaseAssets!;
						assets.releaseAssets = async (): Promise<void> => {
							assets.releaseAssets = release;
							throw Error(T.ended);
						};
						return () => {
							assets.releaseAssets = release;
						};
					}
				],
				[
					'after the releases, before the end',
					(p): (() => void) =>
						endingAtOnce(
							p,
							(at, value) => at.includes('/revert/') && value.includes('"done"')
						)
				]
			];
			for (const [n, [name, end]] of ends.entries()) {
				const x = await staged({
					toAsset: true,
					change: true,
					attempt: 0x84 + n
				});
				const g = x.giver;
				await confirm(x, g);
				const w = watch(g);
				const undo = end(g);
				await revert(x, g, { cause: 'stuck' });
				await settled(g);
				undo();
				expect(rowOf(g, revertedKey(x.digest)), name).to.equal('{"version":1}');
				expect(revertOf(x, g)!.done, name).to.equal(undefined);
				await pass(g, w);
				const row = revertOf(x, g)!;
				expect(rowOf(g, revertedKey(x.digest)), name).to.equal(undefined);
				expect(row.assets, name).to.deep.include({
					digest: 'confirmed',
					stranded: [x.w.minted.record.anchorOutPoint]
				});
				expect(row.done, name).not.to.equal(undefined);
				expect(frozenUnder(x, tagOf(x)), name).to.deep.equal([]);
				const imports = jsonOf<{ imports: tapgarden.OwnedAssetRecord[] }>(
					g,
					digestKey(x.digest)
				)!.imports;
				const now = new Map(
					(await g.s.wallet.stores.assets.listAssets()).map((r) => [key(r), r])
				);
				for (const r of imports)
					expect(now.get(key(r))!.spentExternally, name).to.equal(true);
				expect(jsonOf(g, eraKey(g.s.ctx.channelId)), name).to.deep.include({
					ended: 'stuck'
				});
			}
		});
	});

	describe('RV5: the other members after a revert row', () => {
		/** The engine's cancel context for the giver of `x`, written out at 1,000 sat/kw by the operator. */
		const cancelContext = (x: Staged): IAssetConversionCancel => {
			const a = fundingArgs(x.w, x.f, x.w.giver);
			const unsigned = Transaction.fromBuffer(a.unsigned.toBuffer());
			return {
				channelId: x.giver.s.ctx.channelId,
				peer: x.giver.s.ctx.peer,
				attempt: Buffer.from(x.w.attempt),
				direction: x.w.toAsset ? 'to-asset' : 'to-bitcoin',
				finalDigest: x.digest,
				candidateTxid: unsigned.getId(),
				unsigned,
				inputs: a.indices.map((n) => ({
					inputIndex: n,
					txid: display(unsigned.ins[n].hash),
					vout: unsigned.ins[n].index,
					script: Buffer.from(a.prevouts.scripts[n]),
					value: a.prevouts.values[n]
				})),
				candidateFeeSats:
					a.prevouts.values.reduce((n, v) => n + v, 0n) -
					unsigned.outs.reduce((n, o) => n + BigInt(o.value), 0n),
				feeratePerKw: 1_000,
				cause: 'operator'
			};
		};
		const sign = (x: Staged, p: Party): Promise<Buffer[][]> => {
			const a = fundingArgs(x.w, x.f, p.s);
			return p.s.host.signConversionFunding(
				ctxOf(p.s),
				Buffer.from(x.digest, 'hex'),
				a.unsigned,
				a.indices,
				a.prevouts
			);
		};
		/** `call` at `p` before and after a revert row of `x`: its answer, then the reverted text with nothing written and no chain read. */
		const refusesAfter = async (
			x: Staged,
			p: Party,
			name: string,
			call: () => Promise<unknown>,
			was = 'answered'
		): Promise<void> => {
			expect(await outcome(call), name + ' before').to.equal(was);
			await nextHost(p.s).revertConversionFunding(
				contextOf(x, p, { cause: 'stuck' })
			);
			const rows = p.s.conversionRows();
			const reads = p.reads;
			const calls = p.calls.length;
			expect(await outcome(call), name).to.equal(refused(T.reverted));
			expect(p.s.conversionRows(), name).to.deep.equal(rows);
			expect(p.reads, name + ': no chain read').to.equal(reads);
			expect(p.calls.length, name + ': no wallet write').to.equal(calls);
			forget(p, x.digest);
		};

		it('sign, verify, confirm and the cancel refuse "Asset conversion attempt was reverted" at their named places, with nothing written; the pre-start cancel is NotReady after one', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x90 });
			for (const p of [x.giver, x.taker]) {
				// Sign: after its scope, before the replay of its stored answer.
				await refusesAfter(x, p, 'sign', () => sign(x, p));
				// Verify: after lockScope, which refuses first.
				await refusesAfter(x, p, 'verify', () => verify(x, p));
				await nextHost(p.s).revertConversionFunding(
					contextOf(x, p, { cause: 'stuck' })
				);
				expect(
					await outcome(() => verify(x, p, {}, lockIn('adopt'))),
					'verify under another lock'
				).to.equal(refused(T.lock));
				forget(p, x.digest);
			}
			// Confirm: after lockScope, before the per-block rule.
			const y = await staged({ toAsset: false, attempt: 0x91 });
			for (const p of [y.giver, y.taker]) {
				await nextHost(p.s).revertConversionFunding(
					contextOf(y, p, { cause: 'stuck' })
				);
				const rows = p.s.conversionRows();
				expect(await outcome(() => confirm(y, p)), 'confirm').to.equal(
					refused(T.reverted)
				);
				expect(
					await outcome(() => confirm(y, p, {}, lockIn('reconcile'))),
					'confirm under another lock'
				).to.equal(refused(T.lock));
				expect(p.reads, 'no chain read').to.equal(0);
				expect(p.s.conversionRows()).to.deep.equal(rows);
				forget(p, y.digest);
				await confirm(y, p);
				// A confirm at another block after a revert says the revert, not the block.
				await nextHost(p.s).revertConversionFunding(
					contextOf(y, p, { cause: 'stuck' })
				);
				expect(
					await outcome(() => confirm(y, p, { blockHash: 'ab'.repeat(32) }))
				).to.equal(refused(T.reverted));
				forget(p, y.digest);
				expect(
					await outcome(() => confirm(y, p, { blockHash: 'ab'.repeat(32) }))
				).to.equal(refused(T.otherBlock));
			}
			// The cancel: inside its scope, after step 4's digest/ refusal.
			const z = await staged({ toAsset: true, change: true, attempt: 0x92 });
			const g = z.giver;
			const ctx = (): IAssetConversionCancel => cancelContext(z);
			const wallet =
				"Asset conversion cancel needs the wallet's coins, reservations and sparse signing";
			await refusesAfter(
				z,
				g,
				'the cancel',
				() => g.s.host.signConversionCancel(ctx()),
				refused(wallet)
			);
			// Before start(): a stored answer is given from the store, and after a revert it is NotReady.
			storedCancel(z);
			const cold = nextHost(g.s);
			expect(await outcome(() => cold.signConversionCancel(ctx()))).to.equal(
				'answered'
			);
			await cold.revertConversionFunding(contextOf(z, g));
			expect(await outcome(() => cold.signConversionCancel(ctx()))).to.equal(
				T.notReady
			);
			// With a digest/ row too, its text comes first; an unreadable one its own.
			putRow(
				g,
				digestKey(z.digest),
				rowOf(g, digestKey(z.digest)) ??
					JSON.stringify({
						version: 1,
						status: 'retracted',
						from: 'none',
						blockHash: z.block.hash,
						blockHeight: z.block.height,
						imports: [],
						spends: []
					})
			);
			expect(
				await outcome(() => g.s.host.signConversionCancel(ctx()))
			).to.equal(refused(T.confirmed));
			putRow(g, digestKey(z.digest), '{"version":2}');
			expect(
				await outcome(() => g.s.host.signConversionCancel(ctx()))
			).to.equal(refused(T.digest));
		});

		it('an abandon of a signed record after its revert writes nothing and resolves; retract answers over each digest/ state after a stuck revert', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0x93 });
			for (const p of [x.giver, x.taker]) {
				await nextHost(p.s).revertConversionFunding(
					contextOf(x, p, { cause: 'stuck' })
				);
				const rows = p.s.conversionRows();
				const calls = p.calls.length;
				expect(
					await outcome(() =>
						p.s.host.abandonConversion(ctxOf(p.s), 'after the revert')
					)
				).to.equal('answered');
				expect(p.s.conversionRows()).to.deep.equal(rows);
				expect(p.calls.length).to.equal(calls);
				// Retract over no row writes its mark, as without a revert.
				expect(await outcome(() => retract(x, p))).to.equal('answered');
				expect(jsonOf(p, digestKey(x.digest))).to.deep.include({
					status: 'retracted',
					from: 'none'
				});
				// The revert's pass after the retraction: nothing undone, nothing deleted.
				const w = watch(p);
				await pass(p, w);
				expect(revertOf(x, p)!.assets).to.deep.include({
					digest: 'retracted-from-none'
				});
				expect(await outcome(() => retract(x, p))).to.equal('answered');
			}
			// Without a revert row, the same abandon writes its tombstone.
			const y = await staged({ toAsset: false, attempt: 0x94 });
			await y.giver.s.host.abandonConversion(ctxOf(y.giver.s), 'no revert');
			expect(jsonOf(y.giver, recordKey(y))).to.deep.include({
				state: 'abandoned'
			});
		});
	});

	describe("RV6: confirm releases the giver's cancel tag after its commit", () => {
		it("the giver writes cancel-release/ in step 6's transaction and releases the cancel tag after it, still in the lock; the taker writes and releases nothing", async function () {
			if (!revocable()) return this.skip();
			for (const [n, toAsset] of [true, false].entries()) {
				const x = await staged({ toAsset, change: true, attempt: 0x98 + n });
				for (const p of [x.giver, x.taker]) {
					const added = p === x.giver ? addedCoin(x) : undefined;
					const puts: string[] = [];
					interface Tx {
						get(k: string): string | undefined;
						put(k: string, value: string): void;
						remove(k: string): void;
						keys(prefix: string): string[];
					}
					const store = p.s.store as unknown as {
						transaction<V>(run: (tx: Tx) => V): V;
					};
					const original = store.transaction;
					// Every put, in order, as each transaction makes it.
					store.transaction = <V>(run: (tx: Tx) => V): V =>
						original.call(store, (tx: Tx) =>
							run({
								get: (k) => tx.get(k),
								put: (k, value) => {
									puts.push(k);
									tx.put(k, value);
								},
								remove: (k) => tx.remove(k),
								keys: (prefix) => tx.keys(prefix)
							})
						) as V;
					const seen: Record<string, unknown>[] = [];
					const anchor = p.s.wallet.anchor as unknown as Record<
						string,
						(tag: string) => Promise<void>
					>;
					const release = anchor.releaseFunding;
					let held = false;
					anchor.releaseFunding = async (tag: string): Promise<void> => {
						// Inside the wallet lock: a lock asked now waits for confirm.
						let free = false;
						void p.s.wallet.lock('wallet', async () => {
							free = true;
						});
						await tick();
						held = !free;
						seen.push({
							tag,
							digest: jsonOf(p, digestKey(x.digest))?.status,
							era: rowOf(p, eraKey(p.s.ctx.channelId)) !== undefined,
							marker: rowOf(p, cancelReleaseKey(hex(x.w.attempt)))
						});
						return release(tag);
					};
					try {
						await confirm(x, p);
					} finally {
						store.transaction = original;
						anchor.releaseFunding = release;
					}
					const marker = cancelReleaseKey(hex(x.w.attempt));
					if (p === x.giver) {
						// One transaction wrote the digest/ row, the era head and the marker.
						const step6 = puts.indexOf(eraKey(p.s.ctx.channelId));
						expect(puts.slice(step6 - 1, step6 + 2)).to.deep.equal([
							digestKey(x.digest),
							eraKey(p.s.ctx.channelId),
							marker
						]);
						expect(seen).to.deep.equal([
							{
								tag: cancelTagOf(x),
								digest: 'confirmed',
								era: true,
								marker: '{"version":1}'
							}
						]);
						expect(held, 'released inside the wallet lock').to.equal(true);
						expect(frozenUnder(x, cancelTagOf(x))).to.deep.equal([]);
						// The conversion's own freeze is kept for good.
						expect(frozenUnder(x, tagOf(x))).to.have.length.above(0);
						expect(x.w.giver.funding.frozen.has(added!.outpoint)).to.equal(
							false
						);
					} else {
						expect(puts).not.to.include(marker);
						expect(seen).to.deep.equal([]);
					}
					expect(rowOf(p, marker)).to.equal(undefined);
				}
			}
		});

		it("a release that fails after the commit is said, confirm resolves, and the pass releases it; a process that ended there leaves the marker for the next attach; with a revert owed it waits for that revert's end", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0x9a });
			const g = x.giver;
			const added = addedCoin(x);
			const anchor = g.s.wallet.anchor as unknown as Record<
				string,
				(tag: string) => Promise<void>
			>;
			const release = anchor.releaseFunding;
			anchor.releaseFunding = async (tag: string): Promise<void> => {
				if (tag === cancelTagOf(x))
					throw Error('the wallet could not unfreeze');
				return release(tag);
			};
			const said = g.s.errors.length;
			expect(await outcome(() => confirm(x, g))).to.equal('answered');
			anchor.releaseFunding = release;
			const marker = cancelReleaseKey(hex(x.w.attempt));
			expect(textsSince(g.s.errors, said)).to.deep.equal([
				'the wallet could not unfreeze'
			]);
			expect(rowOf(g, marker)).to.equal('{"version":1}');
			expect(jsonOf(g, digestKey(x.digest))!.status).to.equal('confirmed');
			expect(frozenUnder(x, cancelTagOf(x))).to.deep.equal([added.outpoint]);
			// The next process: its attach's pass takes the marker.
			const w = watch(g);
			const calls = g.calls.length;
			await nextHost(g.s).attach(g.s.wallet);
			expect(releasesSince(g, calls)).to.deep.equal([
				'releaseFunding ' + cancelTagOf(x)
			]);
			expect(rowOf(g, marker)).to.equal(undefined);
			expect(frozenUnder(x, cancelTagOf(x))).to.deep.equal([]);
			expect(w.waits).to.equal(0);
			// With a revert owed for the attempt, the marker waits for that revert's end.
			const y = await staged({ toAsset: true, change: true, attempt: 0x9b });
			const h = y.giver;
			const more = addedCoin(y);
			const cancel = storedCancel(y, [more]);
			const ry = h.s.wallet.anchor as unknown as Record<
				string,
				(tag: string) => Promise<void>
			>;
			const r2 = ry.releaseFunding;
			ry.releaseFunding = async (tag: string): Promise<void> => {
				if (tag === cancelTagOf(y)) throw Error(T.ended);
				return r2(tag);
			};
			await confirm(y, h);
			ry.releaseFunding = r2;
			const v = watch(h);
			await revert(y, h, { cause: 'stuck' });
			await settled(h);
			await pass(h, v);
			const m2 = cancelReleaseKey(hex(y.w.attempt));
			expect(rowOf(h, m2)).to.equal('{"version":1}');
			expect(frozenUnder(y, cancelTagOf(y))).to.deep.equal([more.outpoint]);
			expect(v.sent).to.deep.equal([cancel.txid, cancel.txid]);
			for (const op of cancel.inputs)
				v.spent.set(op, { tx: cancel.msg, height: v.tip - 10 });
			await pass(h, v);
			expect(rowOf(h, m2)).to.equal(undefined);
			expect(rowOf(h, revertedKey(y.digest))).to.equal(undefined);
			expect(frozenUnder(y, cancelTagOf(y))).to.deep.equal([]);
		});
	});

	describe("E9: the engine's own revert tell over the member (0.47.0 and 0.47.4)", () => {
		it('the context tellEnded builds for each cause, told only after the answer, a throw said and left untold, one call in flight, and queueRevertTold asking an untold row only when offered; the host answers from the store before start()', async function () {
			const engine = internals();
			if (!engine?.cancel) return this.skip();
			const { AssetConversionTransport, registerFinalBranchReaders } =
				engine.cancel;
			const ID = 'aa'.repeat(32);
			const PEER = '02' + '11'.repeat(32);
			const store = lightningStore(fakeBackend(), 'tap/ln/');
			const errors: unknown[] = [];
			// No wallet attached and no start(): the host as the engine's sweep meets it.
			const host = new DualConversionHost(
				store,
				{ feerateMarginPerKw: 250 },
				(e) => errors.push(e)
			);
			const record = (
				attempt: string,
				digest: string,
				direction: string
			): void =>
				store.transaction((tx) =>
					tx.put(
						conversionAttemptKey(attempt),
						JSON.stringify({
							version: 1,
							attempt,
							channelId: ID,
							peer: PEER,
							isInitiator: true,
							isOpener: true,
							direction,
							parent: {
								txid: 'ee'.repeat(32),
								outputIndex: 0,
								stateNumber: '7',
								type: 'plain',
								channelType: '00'
							},
							state: 'signed',
							role: 'giver',
							finalDigest: digest
						})
					)
				);
			const rows = new Map<string, Record<string, unknown>>();
			const told: { digest: string; written: boolean }[] = [];
			const reports: string[] = [];
			const storage = {
				loadFinalOpeningSession: (): { peer: string } => ({ peer: PEER })
			};
			registerFinalBranchReaders(storage, {
				endedConversions: (): Record<string, unknown>[] =>
					[...rows.values()].map((r) => ({ ...r })),
				conversionChannels: (): string[] => [ID],
				recordConversionRevertTold: (_id: string, d: string): boolean => {
					// Told only once the host answered: its row is on disk by then.
					told.push({
						digest: d,
						written: store.transaction(
							(tx) => tx.get(revertKey(d)) !== undefined
						)
					});
					rows.get(d)!.told = true;
					return true;
				}
			});
			const asked: IAssetConversionRevert[] = [];
			const member = {
				revertConversionFunding: (
					ctx: IAssetConversionRevert
				): Promise<void> => {
					asked.push(ctx);
					return host.revertConversionFunding(ctx);
				}
			};
			const Transport = AssetConversionTransport as unknown as new (
				runtime: unknown,
				host: unknown,
				deps: unknown
			) => {
				tellEnded(id: string, digest: string): void;
				queueRevertTold(): void;
			};
			const deps = {
				storage,
				report: (_id: string, r: string): number => reports.push(r)
			};
			const t = new Transport({}, member, deps);
			const row = (
				digest: string,
				attempt: string,
				cause: string,
				direction: string,
				localInput: boolean
			): Record<string, unknown> => ({
				digest,
				candidate: 'cc'.repeat(32),
				candidateIndex: 1,
				stateNumber: '7',
				attempt,
				direction,
				cause,
				conflict: { txid: 'dd'.repeat(32), inputIndex: 2, height: 321 },
				localInput,
				told: false
			});
			const causes = [
				['01'.repeat(32), 'd1'.repeat(32), 'conflict', 'to-asset', true],
				['02'.repeat(32), 'd2'.repeat(32), 'parent-close', 'to-bitcoin', false],
				['03'.repeat(32), 'd3'.repeat(32), 'stuck', 'to-bitcoin', true]
			] as const;
			for (const [digest, attempt, cause, direction, localInput] of causes) {
				record(attempt, digest, direction);
				rows.set(digest, row(digest, attempt, cause, direction, localInput));
			}
			// One call in flight per digest: a second tell in the same turn is dropped.
			t.tellEnded(ID, causes[0][0]);
			t.tellEnded(ID, causes[0][0]);
			expect(asked).to.have.length(1);
			for (let i = 0; i < 5; i++) await tick();
			t.tellEnded(ID, causes[1][0]);
			t.tellEnded(ID, causes[2][0]);
			for (let i = 0; i < 5; i++) await tick();
			expect(asked).to.have.length(3);
			for (const [
				n,
				[digest, attempt, cause, direction, localInput]
			] of causes.entries()) {
				const ctx = asked[n];
				expect(Buffer.isBuffer(ctx.attempt)).to.equal(true);
				expect({ ...ctx, attempt: hex(ctx.attempt) }).to.deep.equal({
					channelId: ID,
					peer: PEER,
					attempt,
					cause,
					direction,
					finalDigest: digest,
					fundingTxid: 'cc'.repeat(32),
					fundingOutputIndex: 1,
					conflictTxid: 'dd'.repeat(32),
					conflictHeight: 321,
					inputIndex: 2,
					localInput
				});
				// The store-only answer: the row with the record present, and the marker.
				expect(
					JSON.parse(store.transaction((tx) => tx.get(revertKey(digest)))!)
				).to.deep.equal(rowFor(ctx, 'present'));
				expect(store.transaction((tx) => tx.get(revertedKey(digest)))).to.equal(
					'{"version":1}'
				);
			}
			expect(told).to.deep.equal(
				causes.map(([digest]) => ({ digest, written: true }))
			);
			// A told row is never asked again.
			t.tellEnded(ID, causes[0][0]);
			for (let i = 0; i < 3; i++) await tick();
			expect(asked).to.have.length(3);
			// A throw: an attempt that is not 64 hex. Said, and left untold.
			const bad = '04'.repeat(32);
			rows.set(bad, row(bad, 'zz', 'conflict', 'to-asset', false));
			t.tellEnded(ID, bad);
			for (let i = 0; i < 5; i++) await tick();
			expect(reports).to.deep.equal([
				`Asset conversion host revert failed: ${R}: ${T.context}`
			]);
			expect(told.map((x) => x.digest)).not.to.include(bad);
			expect(store.transaction((tx) => tx.get(revertKey(bad)))).to.equal(
				undefined
			);
			// The start's pass asks again an untold row, only when offered.
			rows.get(bad)!.attempt = 'd4'.repeat(32);
			const quiet = new Transport(undefined, member, deps);
			quiet.queueRevertTold();
			for (let i = 0; i < 5; i++) await tick();
			expect(asked).to.have.length(4);
			t.queueRevertTold();
			for (let i = 0; i < 8; i++) await tick();
			expect(asked.map((c) => c.finalDigest).slice(4)).to.deep.equal([bad]);
			expect(told.map((x) => x.digest)).to.include(bad);
			expect(
				JSON.parse(store.transaction((tx) => tx.get(revertKey(bad)))!)
			).to.deep.include({
				record: 'missing'
			});
		});
	});

	describe('ET: built and handed (#2151 T4b4)', () => {
		it('the host class has the member, and the hook a host hands the engine with the opt-in carries it: all fifteen members, so the host is complete', function () {
			expect(
				typeof DualConversionHost.prototype.revertConversionFunding
			).to.equal('function');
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
				expect(typeof hook.revertConversionFunding).to.equal('function');
				const members = Object.keys(hook).filter(
					(k) =>
						/onversion/.test(k) &&
						typeof (hook as unknown as Record<string, unknown>)[k] ===
							'function'
				);
				expect(members).to.have.length(15);
				expect(internals()?.completeAssetConversionHost?.(hook)).to.equal(true);
			} finally {
				restore();
			}
		});
	});
});
