import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { proof, tapchannel, tapgarden, type TapError } from 'ts-tap';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	conversionFundingCore,
	readConversionByAttempt
} from '../src/lightning-conversion-lock';
import type { ConversionLocalPlan } from '../src/lightning-conversion-propose';
import { dualRecoveryPrefix } from '../src/lightning-dual-backup';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionLocalKey,
	conversionNamespace
} from '../src/lightning-dual-conversion-store';
import {
	bytes,
	hex,
	ownedScript,
	pack,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionExitReceipt,
	IAssetConversionRevert,
	IAssetNode
} from '../src/lightning-engine';
import {
	display,
	partKey,
	proposalsOf,
	staged,
	verify,
	type Party,
	type Staged
} from './lightning-conversion-staging';
import { internals } from './lightning-engine-internals';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	withAssetEngine
} from './lightning-fakes';

/*
 * The late settle of #2151 T4b3 (contract v1.1), built on the host class
 * and run by `settlePass` as `resume()` cues it. Over T4a2's chain staging
 * (two hosts signed, the candidate mined at its lock depth) and T4b2's real
 * member and pass, a conflict revert is told and ended at both sides, and
 * then the candidate is mined past the larger of its lock depth and six
 * blocks, as a reorganisation deeper than the revert's would confirm it:
 * the settle in each direction and role (ST1); the cue, the reads and the
 * wallet lock (ST2); once, the per-block rule and the re-stage (ST3); the
 * skips (ST4); the lock-free core of T4a2's checks (ST5); and the hook,
 * which it is not part of (ET).
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	settled:
		'Asset conversion candidate confirmed after its revert, and its outcome is imported',
	unreadableSettle: 'Unreadable asset conversion settle',
	differs: 'Asset conversion revert differs from the attempt',
	conflicts: 'Asset conversion funding receipt conflicts with wallet inventory',
	depth: 'Asset conversion funding is not confirmed at its depth',
	storage: 'Wallet needs atomic conversion receipt storage',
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
/** Whether `done` held within `ms`, looked at every 10 ms: a bounded wait. */
const within = async (ms: number, done: () => boolean): Promise<boolean> => {
	for (let i = 0; i * 10 < ms && !done(); i++) await sleep(10);
	return done();
};
const revertKey = (digest: string): string =>
	conversionNamespace + 'revert/' + digest;
const revertedKey = (digest: string): string =>
	conversionNamespace + 'reverted/' + digest;
const digestKey = (digest: string): string =>
	conversionNamespace + 'digest/' + digest;
const eraKey = (channelId: string): string =>
	conversionNamespace + 'era/' + channelId;
const tagOf = (x: Staged): string => 'dual-conversion/' + hex(x.w.attempt);
const key = (
	r: Pick<
		tapgarden.OwnedAssetRecord,
		'assetId' | 'scriptKey' | 'anchorOutPoint'
	>
): string => r.assetId + ':' + r.scriptKey + ':' + r.anchorOutPoint;
const changedKeys = (
	before: Record<string, string>,
	after: Record<string, string>
): string[] =>
	[...new Set([...Object.keys(before), ...Object.keys(after)])]
		.filter((k) => before[k] !== after[k])
		.sort();
const rowOf = (p: Party, at: string): string | undefined =>
	p.s.conversionRows()[at];
const putRow = (p: Party, at: string, value: string | undefined): void =>
	p.s.store.transaction((tx) =>
		value === undefined ? tx.remove(at) : tx.put(at, value)
	);
const textOf = (e: unknown): string =>
	(e as Error).message.replace(/^ERR_[A-Z_]+: /, '');
const textsSince = (errors: readonly unknown[], from = 0): string[] =>
	errors.slice(from).map(textOf);

/** The settle as a revert row keeps it. */
interface Settle {
	status: string;
	blockHash: string;
	blockHeight: number;
	imports: tapgarden.OwnedAssetRecord[];
	spends: tapgarden.OwnedAssetRecord[];
	quarantined: tapgarden.OwnedAssetRecord[];
}
interface Row {
	cause: string;
	assets?: unknown;
	done?: unknown;
	settle?: Settle;
	[field: string]: unknown;
}
const revertOf = (x: Staged, p: Party): Row | undefined => {
	const raw = rowOf(p, revertKey(x.digest));
	return raw === undefined ? undefined : (JSON.parse(raw) as Row);
};
const settleOf = (x: Staged, p: Party): Settle | undefined =>
	revertOf(x, p)?.settle;
/** The revert row with `change` over it, written as the pass writes rows. */
const changeRow = (x: Staged, p: Party, change: Partial<Row>): string => {
	const was = rowOf(p, revertKey(x.digest))!;
	putRow(
		p,
		revertKey(x.digest),
		JSON.stringify({ ...JSON.parse(was), ...change })
	);
	return was;
};

/** The conflict the revert names: no transaction of the case. */
const CONFLICT = 'c0'.repeat(32);
/** The engine's revert context for `p`'s side of `x`: a conflict two blocks over the candidate's. */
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

/** The wallet lock's queue drained within five seconds: the passes queued before this have run. */
const drained = async (p: Party): Promise<void> => {
	let late = false;
	await Promise.race([
		p.s.wallet.lock('wallet', async () => undefined),
		sleep(5_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'a pass waited under the wallet lock').to.equal(false);
};

/**
 * `x`'s conflict revert told at `sides` by T4b2's real member, and its pass
 * run: the coins and units released, `assets` written and, with no cancel
 * part, `done`.
 */
const reverted = async (
	x: Staged,
	sides: readonly Party[] = [x.giver, x.taker]
): Promise<void> => {
	for (const p of sides) {
		const said = p.s.errors.length;
		await p.s.host.revertConversionFunding(contextOf(x, p));
		await drained(p);
		const row = revertOf(x, p)!;
		expect(row.assets, 'the revert pass wrote its asset half').not.to.equal(
			undefined
		);
		expect(textsSince(p.s.errors, said)).to.deep.equal([]);
	}
};

/** The larger of the lock depth and six blocks: the depth the settle reads (Q5). */
const depthOf = (x: Staged): number => Math.max(x.depth, 6);
/** The candidate's height on the shared chain now. */
const heightOf = (x: Staged): Promise<number> =>
	x.env.chain.txBlockHeight(proof.txid(x.tx));
/** Mines until the candidate is `depth` deep, as a reorganisation past the revert's would leave it. */
const bury = async (x: Staged, depth = depthOf(x)): Promise<void> => {
	const height = await heightOf(x);
	const tip = await x.env.chain.currentHeight();
	if (tip - height + 1 < depth) x.env.chain.mine(height + depth - 1 - tip);
};
/** The candidate's block on the shared chain now, display order. */
const blockOf = async (
	x: Staged
): Promise<{ hash: string; height: number }> => {
	const b = await x.env.chain.waitForConfirmation(x.tx, 1);
	return { hash: display(proof.blockHash(b.header)), height: b.height };
};

/**
 * The settle pass at `p` for `held` (its own channel by default), raced
 * against ten seconds: a read that waits fails the case here.
 */
const settle = async (
	p: Party,
	held: readonly string[] = [p.s.ctx.channelId],
	host: DualConversionHost = p.s.host
): Promise<void> => {
	let late = false;
	await Promise.race([
		host.settlePass(held),
		sleep(10_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'the settle pass did not resolve').to.equal(false);
};

/** The next process's host over `p`'s store, attached to its wallet: what it says goes to `errors`. */
const nextProcess = async (
	p: Party
): Promise<{ host: DualConversionHost; errors: unknown[] }> => {
	const errors: unknown[] = [];
	const host = new DualConversionHost(
		p.s.store,
		{ feerateMarginPerKw: 250 },
		(error) => errors.push(error)
	);
	const node = {
		listChannels: (): unknown[] => [],
		getAuxiliaryChannelInfo: (): undefined => undefined
	} as unknown as IAssetNode;
	host.link({ quotes: p.s.book, node: () => node, now: () => p.s.clock.now });
	await host.attach(p.s.wallet);
	return { host, errors };
};

/** A side's conversion rows, asset records and frozen coins. */
interface Snapshot {
	rows: Record<string, string>;
	assets: tapgarden.OwnedAssetRecord[];
	frozen: [string, string][];
}
const snapshot = async (p: Party): Promise<Snapshot> => ({
	rows: p.s.conversionRows(),
	assets: JSON.parse(
		JSON.stringify(await p.s.wallet.stores.assets.listAssets())
	),
	frozen: [...p.s.funding.frozen].sort()
});
const byKey = (
	records: readonly tapgarden.OwnedAssetRecord[]
): Map<string, tapgarden.OwnedAssetRecord> =>
	new Map(records.map((r) => [key(r), r]));
/** The fields of a record the tests name, without those it lacks. */
const fields = (r: tapgarden.OwnedAssetRecord): Record<string, unknown> =>
	JSON.parse(
		JSON.stringify({
			assetId: r.assetId,
			scriptKey: r.scriptKey,
			anchorOutPoint: r.anchorOutPoint,
			amount: r.amount,
			watchOnly: r.watchOnly,
			spentExternally: r.spentExternally,
			scriptKeyDescriptor: r.scriptKeyDescriptor,
			anchorKeyDescriptor: r.anchorKeyDescriptor
		})
	);
const sorted = (
	list: readonly Record<string, unknown>[]
): Record<string, unknown>[] =>
	[...list].sort((a, b) => (key(a as never) < key(b as never) ? -1 : 1));
const localOf = (x: Staged, p: Party): ConversionLocalPlan =>
	unpack<ConversionLocalPlan>(
		unbytes(rowOf(p, conversionLocalKey(hex(x.w.attempt)))!)
	);
const exitsOf = (x: Staged, p: Party): IAssetConversionExitReceipt =>
	JSON.parse(rowOf(p, partKey(x.w, 'exits'))!);

/**
 * What `p` imports, written out from the parts and the terms (as T4a2's
 * confirm does): to an asset the funding output under the joint script of
 * both joint keys, initiator first, holding the first commitment's units,
 * and at the giver its change of the rest of its 600 units; to bitcoin at
 * the giver one withdrawal per output and issuance at its own withdrawal
 * keys, holding all the parent's units; nothing at the to-bitcoin taker.
 */
const expectedImports = (
	x: Staged,
	p: Party,
	spentExternally = false
): Record<string, unknown>[] => {
	const proposals = proposalsOf(x.f);
	const local = localOf(x, p);
	if (!x.w.toAsset) {
		if (p === x.taker) return [];
		const units = new Map<string, bigint>();
		for (const r of exitsOf(x, p).withdrawals) {
			const at = r.outputIndex + '/' + r.assetId;
			units.set(at, (units.get(at) ?? 0n) + BigInt(r.units));
		}
		const parent = JSON.parse(rowOf(p, partKey(x.w, 'parent'))!) as {
			units: { initiator: string; acceptor: string }[];
		};
		expect([...units.values()].reduce((a, b) => a + b, 0n)).to.equal(
			parent.units.reduce(
				(n, u) => n + BigInt(u.initiator) + BigInt(u.acceptor),
				0n
			)
		);
		return sorted(
			[...units].map(([at, amount]) => {
				const [index, assetId] = at.split('/');
				return {
					assetId,
					scriptKey: hex(ownedScript(local.withdrawalScript!)),
					anchorOutPoint: x.txid + ':' + index,
					amount: String(amount),
					watchOnly: false,
					spentExternally,
					scriptKeyDescriptor: local.withdrawalScript,
					anchorKeyDescriptor: local.withdrawalAnchor
				};
			})
		);
	}
	const joint = tapchannel.jointFundingScript(
		Buffer.from(
			proposals.find((q) => q.owner === 'initiator')!.jointKey,
			'hex'
		),
		Buffer.from(proposals.find((q) => q.owner === 'acceptor')!.jointKey, 'hex')
	).scriptKey;
	const [u] = x.w.terms.firstCommitment.units!;
	const funded = BigInt(u.opener) + BigInt(u.acceptor);
	const out: Record<string, unknown>[] = [
		{
			assetId: u.assetId,
			scriptKey: hex(joint),
			anchorOutPoint: x.txid + ':' + x.index,
			amount: String(funded),
			watchOnly: true,
			spentExternally
		}
	];
	const given = proposals.find((q) => q.role === 'giver')!;
	const change = given.outputs.find((q) => q.role === 'asset-change');
	if (change && p === x.giver) {
		const serials = [2n, ...given.outputs.map((q) => BigInt(q.serial))].sort(
			(a, b) => (a < b ? -1 : 1)
		);
		out.push({
			assetId: u.assetId,
			scriptKey: hex(ownedScript(local.changeScript!)),
			anchorOutPoint: x.txid + ':' + serials.indexOf(BigInt(change.serial)),
			amount: String(BigInt(x.w.minted.record.amount) - funded),
			watchOnly: false,
			spentExternally,
			scriptKeyDescriptor: local.changeScript,
			anchorKeyDescriptor: local.changeAnchor
		});
	}
	return sorted(out);
};
/** To bitcoin, the parent's joint records in `assets`. */
const jointOf = (
	p: Party,
	assets: readonly tapgarden.OwnedAssetRecord[]
): tapgarden.OwnedAssetRecord[] =>
	assets.filter(
		(r) =>
			r.anchorOutPoint ===
			p.s.ctx.parent.txid + ':' + p.s.ctx.parent.outputIndex
	);
/** To an asset at the giver: what the store holds unspent and not watch-only at its selected anchors. */
const atSelected = (
	x: Staged,
	p: Party,
	assets: readonly tapgarden.OwnedAssetRecord[]
): tapgarden.OwnedAssetRecord[] => {
	if (!x.w.toAsset || p !== x.giver) return [];
	const anchors = new Set(localOf(x, p).selected.map((r) => r.anchorOutPoint));
	return assets.filter(
		(r) => anchors.has(r.anchorOutPoint) && !r.spent && !r.watchOnly
	);
};

/**
 * `p` settled at `block` against its state `before` the first pass: the
 * revert row alone changed, by its `settle` only, settled at the block with
 * exactly its imports, spends and quarantine; in the store the imports live
 * with their files at the block, to bitcoin the parent's joint records
 * `spentExternally`, to an asset at the giver every record at its selected
 * anchors quarantined and never spent, and every other record and frozen
 * coin as it was; no `era/` head.
 */
const settledAt = async (
	x: Staged,
	p: Party,
	before: Snapshot,
	block: { hash: string; height: number },
	spentExternally = false
): Promise<void> => {
	const after = await snapshot(p);
	expect(changedKeys(before.rows, after.rows)).to.deep.equal([
		revertKey(x.digest)
	]);
	expect(after.rows[eraKey(p.s.ctx.channelId)]).to.equal(undefined);
	const row = revertOf(x, p)!;
	const { settle: s, ...rest } = row;
	const { settle: _was, ...was } = JSON.parse(
		before.rows[revertKey(x.digest)]
	) as Row;
	expect(rest, "T4b2's fields kept").to.deep.equal(was);
	expect(s).to.deep.include({
		status: 'settled',
		blockHash: block.hash,
		blockHeight: block.height
	});
	expect(Object.keys(s!).sort()).to.deep.equal(
		[
			'status',
			'blockHash',
			'blockHeight',
			'imports',
			'spends',
			'quarantined'
		].sort()
	);
	expect(sorted(s!.imports.map(fields))).to.deep.equal(
		expectedImports(x, p, spentExternally)
	);
	const joint = jointOf(p, before.assets);
	if (!x.w.toAsset) expect(joint).to.have.length.above(0);
	expect(s!.spends).to.deep.equal(x.w.toAsset ? [] : joint);
	const quarantined = atSelected(x, p, before.assets);
	expect(quarantined.length > 0).to.equal(x.w.toAsset && p === x.giver);
	expect(s!.quarantined).to.deep.equal(quarantined);
	const was0 = byKey(before.assets);
	const now = byKey(after.assets);
	const imported = new Set(s!.imports.map(key));
	for (const r of s!.imports) {
		expect(fields(now.get(key(r))!)).to.deep.equal(fields(r));
		expect(now.get(key(r))!.asset).to.equal(r.asset);
		const file = await p.s.wallet.stores.proofs.getProofFile(
			r.assetId,
			r.scriptKey,
			r.anchorOutPoint
		);
		const tip = proof.fileLastProof(proof.decodeFile(file!));
		expect(
			display(proof.blockHash(tip.blockHeader)),
			'the file names the block'
		).to.equal(block.hash);
		expect(tip.blockHeight).to.equal(block.height);
	}
	const changed = new Set([...joint, ...quarantined].map(key));
	for (const r of [...joint, ...quarantined]) {
		const n = now.get(key(r))!;
		expect(n, key(r)).to.deep.equal({
			...was0.get(key(r))!,
			spentExternally: true
		});
		expect(n.spent, 'never spent: no transition took it').not.to.equal(true);
	}
	for (const [k, r] of was0)
		if (!imported.has(k) && !changed.has(k))
			expect(now.get(k), k).to.deep.equal(r);
	for (const k of now.keys())
		expect(was0.has(k) || imported.has(k), k).to.equal(true);
	expect(after.frozen, 'no coin frozen or released').to.deep.equal(
		before.frozen
	);
};

/**
 * The calls `p` made since `from`: `protectAnchor` once for each imported
 * outpoint, first, then exactly the store writes of its direction and
 * role, and no release.
 */
const settleCalls = (x: Staged, p: Party, from: number): void => {
	const calls = p.calls.slice(from);
	const imports = expectedImports(x, p);
	const outpoints = [...new Set(imports.map((r) => r.anchorOutPoint))];
	const protections = calls.filter((c) => c.startsWith('protectAnchor '));
	expect(protections.sort()).to.deep.equal(
		outpoints.map((at) => 'protectAnchor ' + at).sort()
	);
	expect(calls.slice(0, protections.length)).to.deep.equal(
		calls.filter((c) => c.startsWith('protectAnchor '))
	);
	const writes = calls.slice(protections.length);
	expect(writes.filter((c) => c.startsWith('release'))).to.deep.equal([]);
	if (!x.w.toAsset) expect(writes).to.deep.equal(['commitAssetTransition']);
	else
		expect(writes).to.deep.equal([
			...(p === x.giver ? ['suspendAssetOutputs'] : []),
			...imports.flatMap(() => ['putProofFile', 'putAsset'])
		]);
};

/** The settle's one report at `p`, since `from`, with what it names. */
const reportedOnce = (
	x: Staged,
	p: Party,
	from: number,
	block: { hash: string; height: number }
): void => {
	const said = p.s.errors.slice(from) as TapError[];
	expect(said.map(textOf)).to.deep.equal([T.settled]);
	expect(said[0].code).to.equal(R);
	expect(said[0].details).to.deep.equal({
		finalDigest: x.digest,
		attempt: hex(x.w.attempt),
		channelId: p.s.ctx.channelId,
		blockHash: block.hash,
		blockHeight: block.height
	});
};

/** A hook that throws once at `call`'s `phase`: a process that ended there. */
const endOnce = (p: Party, call: string, phase: 'before' | 'after'): void => {
	p.hook = (name, at): void => {
		if (name !== call || at !== phase) return;
		p.hook = undefined;
		throw Error(T.ended);
	};
};
/** `p`'s store made to end, once, at a put `when` names, until the returned undo. */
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
const staging = (at: string, value: string, digest: string): boolean =>
	at === revertKey(digest) && value.includes('"status":"staged"');
const settling = (at: string, value: string, digest: string): boolean =>
	at === revertKey(digest) && value.includes('"status":"settled"');

/** `call` made in a next process, twice: one report of `text` (with `part`), and nothing written or called. */
const skipsOnce = async (
	x: Staged,
	p: Party,
	name: string,
	text: string,
	part?: string
): Promise<void> => {
	const before = await snapshot(p);
	const calls = p.calls.length;
	const { host, errors } = await nextProcess(p);
	await settle(p, undefined, host);
	await settle(p, undefined, host);
	expect(await snapshot(p), name).to.deep.equal(before);
	expect(p.calls.slice(calls), name).to.deep.equal([]);
	expect(textsSince(errors), name).to.deep.equal([text]);
	expect((errors[0] as TapError).code, name).to.equal(R);
	if (part !== undefined)
		expect((errors[0] as TapError).details, name).to.deep.include({
			finalDigest: x.digest,
			attempt: hex(x.w.attempt),
			part
		});
};

/** A process end: inside a commit of the revert row, or at a store write. */
type End = [string, 'staged' | 'settled' | [string, 'before' | 'after']];
/**
 * `p` settled through `ends`, one per process, each repaired by the next,
 * then a last pass: the same rows and store as an uninterrupted settle,
 * with the lists staged at the first stage, whose outputs read spent then
 * and unspent after. A repeat's quarantine and transition use those lists.
 */
const crashes = async (
	x: Staged,
	p: Party,
	block: { hash: string; height: number },
	ends: readonly End[]
): Promise<void> => {
	const before = await snapshot(p);
	p.unspent = false;
	const arm = (at: End[1]): (() => void) => {
		if (at === 'staged')
			return endingAtOnce(p, (k, v) => staging(k, v, x.digest));
		if (at === 'settled')
			return endingAtOnce(p, (k, v) => settling(k, v, x.digest));
		endOnce(p, at[0], at[1]);
		return (): void => {
			p.hook = undefined;
		};
	};
	let staged0: Settle | undefined;
	const suspended = p.suspended.length;
	const transitions = p.transitions.length;
	for (const [name, at] of ends) {
		const undo = arm(at);
		const next = await nextProcess(p);
		try {
			await settle(p, undefined, next.host);
		} finally {
			undo();
		}
		expect(textsSince(next.errors), name).to.deep.equal([T.ended]);
		const s = settleOf(x, p);
		expect(s?.status, name).to.equal(at === 'staged' ? undefined : 'staged');
		if (s && !staged0) staged0 = s;
		if (s) expect(s, name + ': the stored lists').to.deep.equal(staged0);
		// Read live from the stage on: a repeat makes records that differ
		// from the staged ones only in spentExternally.
		if (s) p.unspent = true;
	}
	await settle(p);
	await settledAt(x, p, before, block, true);
	expect(settleOf(x, p)).to.deep.equal({ ...staged0, status: 'settled' });
	// The quarantine and the transition of a repeat take the staged lists,
	// not lists read again: the joint records read spentExternally by then.
	const quarantines = p.suspended.slice(suspended);
	expect(quarantines.length > 1).to.equal(x.w.toAsset && p === x.giver);
	for (const q of quarantines) expect(q).to.deep.equal(staged0!.quarantined);
	const made = p.transitions.slice(transitions);
	expect(made.length > 1).to.equal(!x.w.toAsset);
	for (const t of made) expect(t.jointInputs).to.deep.equal(staged0!.spends);
};

describe('the late settle of a reverted conversion of the wallet host (#2151 T4b3)', function () {
	this.timeout(240000);

	const WORLDS = [
		{
			toAsset: true,
			change: true,
			takerRole: 'acceptor' as const,
			name: 'to an asset with a giver change, the taker the acceptor'
		},
		{
			toAsset: true,
			change: false,
			takerRole: 'opener' as const,
			name: 'to an asset without a giver change, the taker the opener'
		},
		{
			toAsset: false,
			change: false,
			takerRole: 'opener' as const,
			name: 'to bitcoin, the taker the opener'
		},
		{
			toAsset: false,
			change: false,
			takerRole: 'acceptor' as const,
			name: 'to bitcoin, the taker the acceptor'
		}
	];

	describe('ST1: the settle', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: each side imports exactly its outcome at the buried block, quarantines the giver's selected anchors to an asset or spends the joint records to bitcoin, stages then settles, writes no era/ head, calls no coin member but protectAnchor, and says it once`, async function () {
				if (!revocable()) return this.skip();
				const x = await staged({ ...o, attempt: 0xc9 + n });
				await reverted(x);
				const g = x.giver;
				if (x.w.toAsset) {
					// Beside the selected record at its anchor: one propose left out
					// (another asset), a watch-only one and a spent one. Only the
					// first leaves the balance with it: the quarantine is by anchor.
					const [selected] = localOf(x, g).selected;
					const stores = g.s.wallet.stores.assets;
					for (const extra of [
						{ assetId: 'a1'.repeat(32) },
						{ assetId: 'a2'.repeat(32), watchOnly: true },
						{ assetId: 'a3'.repeat(32), spent: true }
					])
						await stores.putAsset({ ...selected, ...extra });
				}
				await bury(x);
				const block = await blockOf(x);
				for (const p of [x.giver, x.taker]) {
					const before = await snapshot(p);
					const calls = p.calls.length;
					const transitions = p.transitions.length;
					const suspended = p.suspended.length;
					const said = p.s.errors.length;
					// Staged before the first store write, then settled.
					let seen: Settle | undefined;
					p.hook = (name, at): void => {
						if (at === 'before' && seen === undefined) seen = settleOf(x, p);
					};
					await settle(p);
					p.hook = undefined;
					await settledAt(x, p, before, block);
					const s = settleOf(x, p)!;
					expect(seen, 'staged before the asset store').to.deep.equal({
						...s,
						status: 'staged'
					});
					settleCalls(x, p, calls);
					// To bitcoin one transition under the attempt's reservation,
					// spending no selected input; to an asset none, since the
					// giver's released inputs are not a transition's.
					const made = p.transitions.slice(transitions);
					expect(made).to.have.length(x.w.toAsset ? 0 : 1);
					if (!x.w.toAsset) {
						expect(made[0].reservationId).to.equal(tagOf(x));
						expect(made[0].inputs).to.deep.equal([]);
						expect(made[0].jointInputs).to.deep.equal(s.spends);
						expect(made[0].outputs.map((out) => out.record)).to.deep.equal(
							s.imports
						);
					}
					expect(p.suspended.slice(suspended)).to.deep.equal(
						x.w.toAsset && p === x.giver ? [s.quarantined] : []
					);
					if (x.w.toAsset && p === x.giver)
						expect(s.quarantined.map((r) => r.assetId).sort()).to.deep.equal(
							[localOf(x, p).selected[0].assetId, 'a1'.repeat(32)].sort()
						);
					reportedOnce(x, p, said, block);
					// A repeat after `settled` does nothing: no chain read, no call,
					// no write, nothing said; in this process or the next.
					const reads = p.reads;
					const done = await snapshot(p);
					const after = p.calls.length;
					await settle(p);
					const next = await nextProcess(p);
					await settle(p, undefined, next.host);
					expect(p.reads).to.equal(reads);
					expect(p.calls.length).to.equal(after);
					expect(await snapshot(p)).to.deep.equal(done);
					expect(p.s.errors.length).to.equal(said + 1);
					expect(next.errors).to.deep.equal([]);
				}
			});

		it('to an asset: a selected record a wallet send spent after the release is said once with its outpoint and left as it is, and the rest settles', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xcd });
			await reverted(x);
			const g = x.giver;
			const [selected] = localOf(x, g).selected;
			const stores = g.s.wallet.stores.assets;
			const held = (await stores.listAssets()).find(
				(r) => key(r) === key(selected)
			)!;
			expect(held.reservedBy, 'released by the revert').to.equal(undefined);
			await stores.putAsset({ ...held, spent: true });
			await bury(x);
			const block = await blockOf(x);
			const before = await snapshot(g);
			const said = g.s.errors.length;
			await settle(g);
			await settle(g);
			const s = settleOf(x, g)!;
			expect(s.status).to.equal('settled');
			expect(s.quarantined).to.deep.equal([]);
			expect(sorted(s.imports.map(fields))).to.deep.equal(
				expectedImports(x, g)
			);
			const now = byKey((await snapshot(g)).assets);
			expect(now.get(key(selected))).to.deep.equal(
				byKey(before.assets).get(key(selected))
			);
			const reports = g.s.errors.slice(said) as TapError[];
			expect(reports.map(textOf)).to.deep.equal([T.differs, T.settled]);
			expect(reports[0].details).to.deep.equal({
				finalDigest: x.digest,
				attempt: hex(x.w.attempt),
				part: 'selected',
				outpoints: [selected.anchorOutPoint]
			});
			expect(reports[1].details).to.deep.include({
				blockHash: block.hash,
				blockHeight: block.height
			});
		});
	});

	describe('ST2: the cue, the reads and the wallet lock', () => {
		it('the cue in resume() (S1), with the opt-in only and not awaited: a channel neither held nor ERRORED is never read; one held is handed; one listed ERRORED, its conversion a live attempt or a withdrawn memory end with no held, is handed and settled', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xce });
			await reverted(x);
			await bury(x);
			const g = x.giver;
			const t = x.taker;
			const restore = withAssetEngine();
			const settlePass = DualConversionHost.prototype.settlePass;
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
				// The service's host hands its cue on to a side of the world, whose
				// store holds the revert row: the giver, then the taker.
				const handed: string[][] = [];
				let last: Promise<void> | undefined;
				let side: Party = g;
				DualConversionHost.prototype.settlePass = function (
					held: readonly string[]
				): Promise<void> {
					handed.push([...held]);
					return (last = settlePass.call(side.s.host, held));
				};
				const ch = g.s.ctx.channelId;
				const id = (n: number): string => (0xa0 + n).toString(16).repeat(32);
				const row = (
					channelId: string,
					state: string,
					conversion?: Record<string, unknown>
				): Record<string, unknown> => ({
					channelId: Buffer.from(channelId, 'hex'),
					peerPubkey: g.s.ctx.peer,
					state,
					...(conversion && { conversion })
				});
				const others = [
					row(id(0xa), 'ERRORED', { state: 'pending' }),
					row(id(0xb), 'NORMAL', { state: 'reverted', held: true }),
					row(id(0xc), 'NORMAL', { state: 'pending' }),
					row(id(0xd), 'NORMAL'),
					row(id(0xe), 'NORMAL', { state: 'reverted', revertedConfirmed: true })
				];
				const services: { close(): void }[] = [];
				const resume = async (
					rows: Record<string, unknown>[],
					optIn = true
				): Promise<void> => {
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
					const node = fakeNode();
					(node as unknown as { listChannels(): unknown[] }).listChannels =
						(): unknown[] => rows;
					host.attachment.bind(node);
					const service = host.start(fakeWallet(), {
						fetchProvenance: async (): Promise<never> => {
							throw Error('no proof server in this test');
						}
					});
					services.push(service);
					last = undefined;
					let late = false;
					await Promise.race([
						service.resume(),
						sleep(5_000).then(() => {
							late = true;
						})
					]);
					expect(late, 'resume() awaited a pass').to.equal(false);
					// The settle is chained after the revert pass: let it start.
					expect(
						await within(5_000, () => last !== undefined || !optIn)
					).to.equal(true);
					await last;
				};
				try {
					// Without the opt-in nothing is cued.
					await resume([row(ch, 'ERRORED', { state: 'withdrawn' })], false);
					expect(handed).to.deep.equal([]);
					// A settle that never ends: resume() does not wait for it.
					const forward = DualConversionHost.prototype.settlePass;
					DualConversionHost.prototype.settlePass = function (
						held: readonly string[]
					): Promise<void> {
						handed.push([...held]);
						last = Promise.resolve();
						return new Promise<void>(() => undefined);
					};
					await resume([row(id(0xa), 'ERRORED')]);
					expect(handed.splice(0)).to.deep.equal([[id(0xa)]]);
					DualConversionHost.prototype.settlePass = forward;
					// Chained after the revert pass's promise (N5): a revert pass
					// that ends late is still the first to end.
					const revertPass = DualConversionHost.prototype.revertPass;
					const order: string[] = [];
					DualConversionHost.prototype.revertPass = function (
						this: DualConversionHost
					): Promise<void> {
						return revertPass
							.call(this)
							.then(() => sleep(50))
							.then(() => {
								order.push('revert');
							});
					};
					DualConversionHost.prototype.settlePass = function (
						this: DualConversionHost,
						held: readonly string[]
					): Promise<void> {
						order.push('settle');
						return forward.call(this, held);
					};
					try {
						await resume([row(id(0xa), 'ERRORED')]);
					} finally {
						DualConversionHost.prototype.revertPass = revertPass;
						DualConversionHost.prototype.settlePass = forward;
					}
					expect(order).to.deep.equal(['revert', 'settle']);
					expect(handed.splice(0)).to.deep.equal([[id(0xa)]]);
					// A live attempt listed with neither: never read.
					const reads = g.reads;
					const before = await snapshot(g);
					await resume([row(ch, 'NORMAL', { state: 'pending' }), ...others]);
					expect(handed).to.deep.equal([[id(0xa), id(0xb)]]);
					expect(g.reads, 'never read').to.equal(reads);
					expect(await snapshot(g)).to.deep.equal(before);
					// The same channel listed ERRORED, its conversion a live
					// attempt with no held: handed, and settled.
					await resume([row(ch, 'ERRORED', { state: 'pending' }), ...others]);
					expect(handed[1]).to.deep.equal([ch, id(0xa), id(0xb)]);
					expect(settleOf(x, g)?.status).to.equal('settled');
					// At the taker, listed ERRORED with this side's memory end, a
					// start that withdrew before its record: handed, and settled.
					side = t;
					expect(settleOf(x, t)).to.equal(undefined);
					await resume([row(ch, 'ERRORED', { state: 'withdrawn' })]);
					expect(handed[2]).to.deep.equal([ch]);
					expect(settleOf(x, t)?.status).to.equal('settled');
				} finally {
					for (const service of services) service.close();
				}
			} finally {
				DualConversionHost.prototype.settlePass = settlePass;
				restore();
			}
		});

		it("the rows it takes (S2): a row not 'conflict' or without assets is skipped unread, and a row of a channel not cued is never read", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xcf });
			await reverted(x);
			await bury(x);
			for (const p of [x.giver, x.taker]) {
				for (const [name, change] of [
					['a parent close', { cause: 'parent-close' }],
					['a stuck revert', { cause: 'stuck' }],
					['no assets', { assets: undefined, done: undefined }]
				] as const) {
					const was = changeRow(x, p, change as Partial<Row>);
					const before = await snapshot(p);
					const reads = p.reads;
					const said = p.s.errors.length;
					await settle(p);
					expect(p.reads, name).to.equal(reads);
					expect(await snapshot(p), name).to.deep.equal(before);
					expect(p.s.errors.length, name).to.equal(said);
					putRow(p, revertKey(x.digest), was);
				}
				const reads = p.reads;
				await settle(p, ['ce'.repeat(32)]);
				await settle(p, []);
				expect(p.reads).to.equal(reads);
				expect(settleOf(x, p)).to.equal(undefined);
				await settle(p);
				expect(settleOf(x, p)?.status).to.equal('settled');
			}
		});

		it('the depth read never waits (N8): a candidate absent, unconfirmed, at height 0, one block short of the larger of the lock depth and six, or short of a lock depth of 9, is skipped with nothing written, on a chain whose waitForConfirmation never resolves, and read again at the next pass', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xd0 });
			await reverted(x);
			await bury(x);
			const height = await heightOf(x);
			const D = depthOf(x);
			expect(D).to.equal(6);
			for (const p of [x.giver, x.taker]) {
				const chain = p.s.wallet.chain;
				const wait = chain.waitForConfirmation;
				let waits = 0;
				chain.waitForConfirmation = (): Promise<never> => {
					waits++;
					return new Promise<never>(() => undefined);
				};
				const raw = rowOf(p, partKey(x.w, 'binding'))!;
				const binding = unpack<Record<string, unknown>>(unbytes(raw));
				expect(binding.minimumDepth).to.equal(x.depth);
				expect(x.depth).to.be.below(D - 1);
				const cases: {
					name: string;
					status?: Party['status'];
					height?: number;
					/** How deep the tip reads the candidate. */
					deep?: number;
					/** The binding's lock depth instead of the terms'. */
					lockDepth?: number;
				}[] = [
					{ name: 'absent', status: 'absent' },
					{ name: 'unconfirmed', status: 'unconfirmed' },
					{ name: 'at height 0', status: 'confirmed', height: 0 },
					{ name: 'one block short of six', deep: D - 1 },
					{ name: 'at the lock depth, short of six', deep: x.depth },
					{
						name: 'eight deep under a lock depth of 9',
						deep: 8,
						lockDepth: 9
					}
				];
				for (const { name, status, height: at, deep, lockDepth } of cases) {
					p.status = status;
					p.height = at;
					p.tip = deep === undefined ? undefined : height + deep - 1;
					if (lockDepth !== undefined)
						putRow(
							p,
							partKey(x.w, 'binding'),
							bytes(pack({ ...binding, minimumDepth: lockDepth }))
						);
					try {
						const before = await snapshot(p);
						const said = p.s.errors.length;
						for (let pass = 0; pass < 2; pass++) {
							const log = p.log.length;
							await settle(p);
							// Read at each pass, and never waited on.
							expect(p.log.slice(log)[0], name).to.equal('status');
						}
						expect(waits, name).to.equal(0);
						expect(await snapshot(p), name).to.deep.equal(before);
						expect(p.s.errors.length, name).to.equal(said);
					} finally {
						p.status = undefined;
						p.height = undefined;
						p.tip = undefined;
						putRow(p, partKey(x.w, 'binding'), raw);
					}
				}
				chain.waitForConfirmation = wait;
				// Exactly at the depth: settled.
				p.tip = height + D - 1;
				await settle(p);
				p.tip = undefined;
				expect(settleOf(x, p)?.status, 'at the depth').to.equal('settled');
			}
		});

		it("the waiting reads come outside the wallet lock (N8): with the lock held, the pass makes its status, waitForConfirmation and the files' header reads within a bounded wait and writes nothing; once the lock is free it settles, with no chain read while it holds the lock", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xd1 });
			await reverted(x);
			await bury(x);
			const g = x.giver;
			const before = await snapshot(g);
			const calls = g.calls.length;
			const log = g.log.length;
			const depths = g.depths.length;
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			let entered!: () => void;
			const inside = new Promise<void>((resolve) => (entered = resolve));
			const holding = g.s.wallet.lock('wallet', async () => {
				entered();
				await gate;
			});
			await inside;
			// Every chain read made while the settle holds the wallet lock
			// (section 4 reads no chain): none may be made there.
			const lock = g.s.wallet.lock;
			const underLock: string[] = [];
			(g.s.wallet as { lock: typeof lock }).lock = <V>(
				scope: string,
				fn: () => Promise<V>
			): Promise<V> =>
				lock(scope, async () => {
					const from = g.log.length;
					try {
						return await fn();
					} finally {
						if (scope === 'wallet') underLock.push(...g.log.slice(from));
					}
				});
			let run: Promise<void> | undefined;
			const count = (name: string): number =>
				g.log.slice(log).filter((r) => r === name).length;
			const imports = expectedImports(x, g).length;
			try {
				run = g.s.host.settlePass([g.s.ctx.channelId]);
				// The last chain read before the lock: each import's output read
				// unspent, after every file was moved and verified.
				expect(
					await within(5_000, () => count('unspent') >= imports),
					'the reads waited for the wallet lock'
				).to.equal(true);
				await sleep(50);
				expect(g.log[log]).to.equal('status');
				// buriedBlock's wait at the larger depth, then the files' move to
				// the block at the lock depth, each with its header reads: the
				// block's, and the files' stale one and new one.
				expect(g.depths.slice(depths)).to.deep.equal([depthOf(x), x.depth]);
				expect(count('wait')).to.equal(2);
				expect(count('header')).to.be.at.least(3);
				expect(
					await snapshot(g),
					'nothing written under the held lock'
				).to.deep.equal(before);
				expect(g.calls.slice(calls)).to.deep.equal([]);
				// A write of the row while the pass waits, as T4b2's end or a
				// later build's field: the settle's writes keep it (N9).
				changeRow(x, g, { later: { version: 1 } });
			} finally {
				open();
			}
			await holding;
			await run;
			(g.s.wallet as { lock: typeof lock }).lock = lock;
			expect(settleOf(x, g)?.status).to.equal('settled');
			expect(revertOf(x, g)!.later).to.deep.equal({ version: 1 });
			expect(underLock, 'a chain read under the wallet lock').to.deep.equal([]);
		});

		it('a height or merkle mismatch is refused with the depth text, said once, with nothing written', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: false, attempt: 0xd2 });
			await reverted(x);
			await bury(x);
			const height = await heightOf(x);
			for (const p of [x.giver, x.taker]) {
				// The depth read one block lower than the block buriedBlock answers.
				p.height = height - 1;
				try {
					await skipsOnce(x, p, 'another height', T.depth);
				} finally {
					p.height = undefined;
				}
				// The block named with the branch of another tree.
				const chain = p.s.wallet.chain;
				const wait = chain.waitForConfirmation;
				chain.waitForConfirmation = async (
					candidate,
					depth
				): ReturnType<typeof wait> => {
					const b = await wait(candidate, depth);
					return {
						header: b.header,
						height: b.height,
						transactions: [x.w.parent.tx, candidate],
						txIndex: 1
					};
				};
				try {
					await skipsOnce(x, p, 'another merkle tree', T.depth);
				} finally {
					chain.waitForConfirmation = wait;
				}
				await settle(p);
				expect(settleOf(x, p)?.status).to.equal('settled');
			}
		});

		it('one pass at a time (N5); a detach stops it between rows; a chain port without transactionStatus settles nothing and says each cued row once', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xd3 });
			await reverted(x);
			await bury(x);
			const g = x.giver;
			// Without transactionStatus: said once per process, nothing read or written.
			const chain = g.s.wallet.chain as unknown as Record<string, unknown>;
			const status = chain.transactionStatus;
			delete chain.transactionStatus;
			try {
				const reads = g.reads;
				await skipsOnce(
					x,
					g,
					'no transactionStatus',
					T.differs,
					'transactionStatus'
				);
				expect(g.reads).to.equal(reads);
			} finally {
				chain.transactionStatus = status;
			}
			// One pass at a time: a second call while one runs starts none.
			let locks = 0;
			const lock = g.s.wallet.lock;
			(g.s.wallet as { lock: typeof lock }).lock = <V>(
				scope: string,
				fn: () => Promise<V>
			): Promise<V> => {
				if (scope === 'wallet') locks++;
				return lock(scope, fn);
			};
			const log = g.log.length;
			const a = g.s.host.settlePass([g.s.ctx.channelId]);
			const b = g.s.host.settlePass([g.s.ctx.channelId]);
			await Promise.all([a, b]);
			(g.s.wallet as { lock: typeof lock }).lock = lock;
			expect(locks).to.equal(1);
			expect(g.log.slice(log).filter((r) => r === 'status')).to.have.length(1);
			expect(settleOf(x, g)?.status).to.equal('settled');
			// Two processes over one store at once, each past the row's read
			// before either takes the lock: the second finds it settled inside
			// the lock and does nothing, said by neither but the first.
			const y = await staged({ toAsset: true, change: true, attempt: 0xde });
			await reverted(y, [y.giver]);
			await bury(y);
			const h = y.giver;
			const other = await nextProcess(h);
			const said = h.s.errors.length;
			const calls = h.calls.length;
			await Promise.all([settle(h), settle(h, undefined, other.host)]);
			expect(settleOf(y, h)?.status).to.equal('settled');
			expect([
				...textsSince(h.s.errors, said),
				...textsSince(other.errors)
			]).to.deep.equal([T.settled]);
			settleCalls(y, h, calls);
			// A detach between rows: a row before this one (of an attempt this
			// store does not hold, said) whose report detaches the host.
			const t = x.taker;
			const first = '00'.repeat(32);
			expect(first < x.digest).to.equal(true);
			const own = rowOf(t, revertKey(x.digest))!;
			putRow(
				t,
				revertKey(first),
				JSON.stringify({
					...JSON.parse(own),
					finalDigest: first,
					attempt: '5a'.repeat(32)
				})
			);
			const errors = t.s.errors;
			const push = errors.push;
			errors.push = (...items: unknown[]): number => {
				t.s.host.detach();
				return push.apply(errors, items);
			};
			try {
				await settle(t);
			} finally {
				errors.push = push;
			}
			expect(settleOf(x, t)).to.equal(undefined);
			await t.s.host.attach(t.s.wallet);
			await settle(t);
			expect(settleOf(x, t)?.status).to.equal('settled');
		});
	});

	describe('ST3: once, the per-block rule and the re-stage', () => {
		it('a staged settle runs again with its stored lists; a process that ends between any two steps is repaired, in both directions at both sides; a repeat whose records differ is refused with the inventory text', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xd4 });
			await reverted(x);
			await bury(x);
			const block = await blockOf(x);
			for (const p of [x.giver, x.taker])
				await crashes(
					x,
					p,
					block,
					p === x.giver
						? [
								['inside the stage commit', 'staged'],
								[
									'after the stage, before the quarantine',
									['suspendAssetOutputs', 'before']
								],
								[
									'after the quarantine, before the imports',
									['suspendAssetOutputs', 'after']
								],
								['between a file and its record', ['putProofFile', 'after']],
								['after the asset store, inside the settled commit', 'settled']
							]
						: [
								[
									'after the stage, before its file',
									['putProofFile', 'before']
								],
								['between a file and its record', ['putProofFile', 'after']],
								['inside the settled commit', 'settled']
							]
				);
			// To bitcoin: the stage, the one transition, the settled commit.
			const z = await staged({ toAsset: false, attempt: 0xdd });
			await reverted(z);
			await bury(z);
			const zBlock = await blockOf(z);
			for (const p of [z.giver, z.taker])
				await crashes(z, p, zBlock, [
					...(p === z.giver
						? [['inside the stage commit', 'staged'] as End]
						: []),
					[
						'after the stage, before the transition',
						['commitAssetTransition', 'before']
					],
					['after the transition, inside the settled commit', 'settled']
				]);
			// A repeat at the staged block whose records differ: refused, nothing written.
			const y = await staged({ toAsset: true, change: false, attempt: 0xd5 });
			await reverted(y, [y.taker]);
			await bury(y);
			const t = y.taker;
			endOnce(t, 'putProofFile', 'before');
			await settle(t);
			const s = settleOf(y, t)!;
			expect(s.status).to.equal('staged');
			changeRow(y, t, {
				settle: {
					...s,
					imports: [
						{
							...s.imports[0],
							amount: String(BigInt(s.imports[0].amount) + 1n)
						}
					]
				}
			});
			await skipsOnce(y, t, 'records that differ', T.conflicts);
		});

		it('a settle staged at a block a reorganisation removed is re-staged at the new block when its records compare equal, at the same height or another, its files written again there; with records that differ it is said once and not followed', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xd6 });
			await reverted(x);
			await bury(x);
			const g = x.giver;
			const t = x.taker;
			const before = { giver: await snapshot(g), taker: await snapshot(t) };
			const first = await blockOf(x);
			// Staged at the first block: the giver's transition written, the
			// taker's not.
			endOnce(g, 'commitAssetTransition', 'after');
			await settle(g);
			endOnce(t, 'commitAssetTransition', 'before');
			await settle(t);
			for (const p of [g, t])
				expect(settleOf(x, p)).to.deep.include({
					status: 'staged',
					blockHash: first.hash,
					blockHeight: first.height
				});
			// The same height, another block.
			x.env.chain.replace(x.tx);
			const second = await blockOf(x);
			expect(second.height).to.equal(first.height);
			expect(second.hash).not.to.equal(first.hash);
			const staged0 = settleOf(x, g)!;
			await settle(g);
			await settledAt(x, g, before.giver, second);
			expect(settleOf(x, g)).to.deep.equal({
				...staged0,
				blockHash: second.hash,
				blockHeight: second.height,
				status: 'settled'
			});
			// Another height: out of its block and mined again later.
			x.env.chain.reorgOut(x.tx);
			await x.env.chain.waitForConfirmation(x.tx, depthOf(x));
			const third = await blockOf(x);
			expect(third.height).to.be.above(first.height);
			const taker0 = settleOf(x, t)!;
			await settle(t);
			await settledAt(x, t, before.taker, third);
			expect(settleOf(x, t)).to.deep.equal({
				...taker0,
				blockHash: third.hash,
				blockHeight: third.height,
				status: 'settled'
			});
			// Records that differ, staged at a block that left: said once, nothing more.
			const y = await staged({ toAsset: true, change: true, attempt: 0xd7 });
			await reverted(y, [y.giver]);
			await bury(y);
			const h = y.giver;
			const at = await blockOf(y);
			endOnce(h, 'suspendAssetOutputs', 'before');
			await settle(h);
			const s = settleOf(y, h)!;
			changeRow(y, h, {
				settle: {
					...s,
					imports: s.imports.map((r) =>
						r.watchOnly ? { ...r, amount: String(BigInt(r.amount) + 1n) } : r
					)
				}
			});
			y.env.chain.replace(y.tx);
			const moved = await blockOf(y);
			expect(moved.hash).not.to.equal(at.hash);
			const reads = h.reads;
			await skipsOnce(
				y,
				h,
				'records that differ at another block',
				T.differs,
				'block'
			);
			expect(h.reads).to.be.above(reads);
		});

		it("a row whose cancel part does not read, its tags kept, is settled; T4b2's later end of that row keeps its settle (S2)", async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xd8 });
			const g = x.giver;
			putRow(g, partKey(x.w, 'cancel'), 'not json');
			const said = g.s.errors.length;
			await g.s.host.revertConversionFunding(contextOf(x, g));
			await drained(g);
			const tag = tagOf(x);
			const frozen = [...g.s.funding.frozen]
				.filter(([, owner]) => owner === tag)
				.map(([op]) => op);
			expect(frozen, 'the tags kept').to.have.length.above(0);
			const row = revertOf(x, g)!;
			expect(row.assets).not.to.equal(undefined);
			expect(row.done).to.equal(undefined);
			expect(rowOf(g, revertedKey(x.digest))).to.equal('{"version":1}');
			await bury(x);
			const block = await blockOf(x);
			const before = await snapshot(g);
			await settle(g);
			await settledAt(x, g, before, block);
			const settled = settleOf(x, g)!;
			// The cancel part is gone (a later build's, say): T4b2's next pass
			// ends the row, and its write keeps the settle.
			putRow(g, partKey(x.w, 'cancel'), undefined);
			await g.s.host.revertPass();
			await drained(g);
			const end = revertOf(x, g)!;
			expect(end.done).not.to.equal(undefined);
			expect(end.settle).to.deep.equal(settled);
			expect(rowOf(g, revertedKey(x.digest))).to.equal(undefined);
			expect(
				[...g.s.funding.frozen].filter(([, owner]) => owner === tag)
			).to.deep.equal([]);
			expect(textsSince(g.s.errors, said)).to.deep.include(T.settled);
		});
	});

	describe('ST4: the skips, each said once per process with nothing written', () => {
		it('the scope (S3): a missing binding, a missing, unreadable or abandoned record, another candidate txid or output; off regtest; restored mode; a digest/ row; an unreadable settle; a wallet without what it writes with', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: true, change: true, attempt: 0xd9 });
			await reverted(x);
			await bury(x);
			const g = x.giver;
			const t = x.taker;
			const recordAt = conversionAttemptKey(hex(x.w.attempt));
			for (const p of [g, t]) {
				const record = rowOf(p, recordAt)!;
				const binding = rowOf(p, partKey(x.w, 'binding'));
				const rows: [string, string, string | undefined][] = [
					['no binding', partKey(x.w, 'binding'), undefined],
					[
						'a lock depth that is not a whole number',
						partKey(x.w, 'binding'),
						bytes(
							pack({
								...unpack<Record<string, unknown>>(unbytes(binding!)),
								minimumDepth: 2.5
							})
						)
					],
					['no record', recordAt, undefined],
					['an unreadable record', recordAt, '{"version":7}'],
					[
						'an abandoned record',
						recordAt,
						JSON.stringify({ ...JSON.parse(record), state: 'abandoned' })
					]
				];
				for (const [name, at, value] of rows) {
					const was = rowOf(p, at);
					putRow(p, at, value);
					try {
						await skipsOnce(x, p, name, T.differs, 'record');
					} finally {
						putRow(p, at, was);
					}
				}
				expect(rowOf(p, partKey(x.w, 'binding'))).to.equal(binding);
				for (const [name, change] of [
					['another candidate txid', { fundingTxid: 'ab'.repeat(32) }],
					['another output', { fundingOutputIndex: x.index + 1 }]
				] as const) {
					const was = changeRow(x, p, change);
					try {
						await skipsOnce(x, p, name, T.differs, 'record');
					} finally {
						putRow(p, revertKey(x.digest), was);
					}
				}
				const wallet = p.s.wallet as unknown as { network: string };
				wallet.network = 'mainnet';
				try {
					await skipsOnce(x, p, 'mainnet', T.differs, 'regtest');
				} finally {
					wallet.network = 'regtest';
				}
				for (const [k, v] of [
					['tap/channel/v1/restored', '{}'],
					[dualRecoveryPrefix + p.s.ctx.channelId, '{}']
				])
					p.s.store.transaction((tx) => tx.put(k, v));
				try {
					await skipsOnce(x, p, 'restored', T.differs, 'restored');
				} finally {
					p.s.store.transaction((tx) => tx.remove('tap/channel/v1/restored'));
				}
				putRow(p, digestKey(x.digest), '{"version":1}');
				try {
					await skipsOnce(x, p, 'a digest/ row', T.differs, 'digest');
				} finally {
					putRow(p, digestKey(x.digest), undefined);
				}
				const was = changeRow(x, p, {
					settle: { status: 'confirmed' } as unknown as Settle
				});
				try {
					await skipsOnce(x, p, 'an unreadable settle', T.unreadableSettle);
				} finally {
					putRow(p, revertKey(x.digest), was);
				}
			}
			// To an asset only the giver quarantines: without suspendAssetOutputs it is refused.
			const stores = g.s.wallet.stores as { suspendAssetOutputs?: unknown };
			const suspend = stores.suspendAssetOutputs;
			delete stores.suspendAssetOutputs;
			try {
				await skipsOnce(x, g, 'no suspendAssetOutputs', T.storage);
			} finally {
				stores.suspendAssetOutputs = suspend;
			}
			for (const p of [g, t]) {
				await settle(p);
				expect(settleOf(x, p)?.status).to.equal('settled');
			}
			// To bitcoin both sides write one transition.
			const y = await staged({ toAsset: false, attempt: 0xda });
			await reverted(y);
			await bury(y);
			for (const p of [y.giver, y.taker]) {
				const own = p.s.wallet.stores as { commitAssetTransition?: unknown };
				const commit = own.commitAssetTransition;
				delete own.commitAssetTransition;
				try {
					await skipsOnce(y, p, 'no commitAssetTransition', T.storage);
				} finally {
					own.commitAssetTransition = commit;
				}
				await settle(p);
				expect(settleOf(y, p)?.status).to.equal('settled');
			}
		});
	});

	describe("ST5: the lock-free core of T4a2's checks", () => {
		it('verify refuses a waitForConfirmation that throws, and a block with neither a merkle proof nor its transactions, with the depth text (N1)', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xdb });
			for (const p of [x.giver, x.taker]) {
				const chain = p.s.wallet.chain;
				const wait = chain.waitForConfirmation;
				chain.waitForConfirmation = async (): Promise<never> => {
					throw Error('the chain is offline');
				};
				expect(await outcome(() => verify(x, p))).to.equal(refused(T.depth));
				chain.waitForConfirmation = async (
					candidate,
					depth
				): ReturnType<typeof wait> => {
					const b = await wait(candidate, depth);
					return { header: b.header, height: b.height };
				};
				expect(await outcome(() => verify(x, p))).to.equal(refused(T.depth));
				chain.waitForConfirmation = wait;
				expect(await outcome(() => verify(x, p))).to.equal('answered');
				expect(p.calls).to.deep.equal([]);
			}
		});

		it('the core at its block gives what confirm imports and spends, reading no lock; a block of another height or hash, another merkle tree, or neither form is the depth text', async function () {
			if (!revocable()) return this.skip();
			const x = await staged({ toAsset: false, attempt: 0xdc });
			for (const p of [x.giver, x.taker]) {
				const s = readConversionByAttempt(p.s.store, {
					channelId: p.s.ctx.channelId,
					peer: p.s.ctx.peer,
					attempt: Buffer.from(x.w.attempt),
					direction: 'to-bitcoin',
					finalDigest: x.digest,
					fundingTxid: x.txid,
					fundingOutputIndex: x.index
				});
				const b = await x.env.chain.waitForConfirmation(x.tx, x.depth);
				const c = {
					blockHash: display(proof.blockHash(b.header)),
					blockHeight: b.height
				};
				const before = await snapshot(p);
				// A context with no lock at all: a lock check would throw.
				const got = await conversionFundingCore(p.s.wallet, s, c, b);
				expect(sorted(got.imports.map((i) => fields(i.record)))).to.deep.equal(
					expectedImports(x, p)
				);
				expect(got.spends).to.deep.equal(jointOf(p, before.assets));
				for (const [name, cc, bb] of [
					['another height', { ...c, blockHeight: c.blockHeight + 1 }, b],
					['another hash', { ...c, blockHash: 'ab'.repeat(32) }, b],
					['a block of another height', c, { ...b, height: b.height + 1 }],
					[
						'another merkle tree',
						c,
						{
							header: b.header,
							height: b.height,
							transactions: [x.w.parent.tx, x.tx],
							txIndex: 1
						}
					],
					['neither form', c, { header: b.header, height: b.height }]
				] as const)
					expect(
						await outcome(() =>
							conversionFundingCore(p.s.wallet, s, cc, bb as proof.AnchorBlock)
						),
						name
					).to.equal(refused(T.depth));
				expect(await snapshot(p)).to.deep.equal(before);
				expect(p.calls).to.deep.equal([]);
			}
		});
	});

	describe('ET: built and not handed', () => {
		it('the host class has settlePass, which is no member: the hook a host hands the engine lacks it, and with the revert handed (#2151 T4b4) carries all fifteen members, so the host is complete', function () {
			expect(typeof DualConversionHost.prototype.settlePass).to.equal(
				'function'
			);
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
				expect('settlePass' in hook).to.equal(false);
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
