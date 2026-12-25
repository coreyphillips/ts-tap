import { expect } from 'chai';
import * as native from 'beignet/lightning';
import { proof, tapgarden, type TapError } from 'ts-tap';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { conversionNamespace } from '../src/lightning-dual-conversion-store';
import { hex } from '../src/lightning-dual-funding-data';
import type { IAssetNode } from '../src/lightning-engine';
import {
	confirm,
	display,
	freighterOf,
	retract,
	staged,
	type Party,
	type Staged
} from './lightning-conversion-staging';

/*
 * A retracted conversion's own outputs (#240), over T4a2's chain staging:
 * both hosts confirm the adoption at the candidate's lock block, the block
 * leaves the chain and the candidate is mined again in another, and both
 * hosts retract, which quarantines what confirm imported. RA1: a reconcile
 * of the freighter over that wallet leaves the quarantined records out,
 * and does not fail on them. RA2 to RA4: the re-anchor that `resume()`
 * runs after the restored import brings the giver's own outputs back at
 * the new block once the candidate is buried at the late settle's depth,
 * leaves the funding's records quarantined, repeats nothing after a
 * restart, finishes after a crash, and quarantines again after another
 * reorganisation.
 */

/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, ms));
const key = (
	r: Pick<
		tapgarden.OwnedAssetRecord,
		'assetId' | 'scriptKey' | 'anchorOutPoint'
	>
): string => r.assetId + ':' + r.scriptKey + ':' + r.anchorOutPoint;
const digestKey = (digest: string): string =>
	conversionNamespace + 'digest/' + digest;
const reanchorKey = (digest: string): string =>
	conversionNamespace + 'reanchor/' + digest;
const textOf = (e: unknown): string =>
	(e as Error).message.replace(/^ERR_[A-Z_]+: /, '');

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${textOf(error)}`;
	}
	return 'answered';
};

interface DigestRow {
	status: string;
	from?: string;
	blockHash: string;
	blockHeight: number;
	imports: tapgarden.OwnedAssetRecord[];
	spends: tapgarden.OwnedAssetRecord[];
}
const digestOf = (x: Staged, p: Party): DigestRow =>
	JSON.parse(p.s.conversionRows()[digestKey(x.digest)]);
interface ReanchorRow {
	version: number;
	blockHeight: number;
	blockHeader: string;
	imports: tapgarden.OwnedAssetRecord[];
}
const reanchorOf = (x: Staged, p: Party): ReanchorRow | undefined => {
	const raw = p.s.conversionRows()[reanchorKey(x.digest)];
	return raw === undefined ? undefined : JSON.parse(raw);
};
const assetsOf = async (p: Party): Promise<tapgarden.OwnedAssetRecord[]> =>
	JSON.parse(JSON.stringify(await p.s.wallet.stores.assets.listAssets()));
const byKey = (
	records: readonly tapgarden.OwnedAssetRecord[]
): Map<string, tapgarden.OwnedAssetRecord> =>
	new Map(records.map((r) => [key(r), r]));
/** The block the stored file of `r` names last, display order. */
const fileBlock = async (
	p: Party,
	r: tapgarden.OwnedAssetRecord
): Promise<{ hash: string; height: number }> => {
	const file = await p.s.wallet.stores.proofs.getProofFile(
		r.assetId,
		r.scriptKey,
		r.anchorOutPoint
	);
	const tip = proof.fileLastProof(proof.decodeFile(file!));
	return {
		hash: display(proof.blockHash(tip.blockHeader)),
		height: tip.blockHeight
	};
};

/** The candidate's block on the shared chain now, display order. */
const blockOf = async (
	x: Staged
): Promise<{ hash: string; height: number }> => {
	const b = await x.env.chain.waitForConfirmation(x.tx, 1);
	return { hash: display(proof.blockHash(b.header)), height: b.height };
};
/** The late settle's depth: the larger of the lock depth and six blocks. */
const depthOf = (x: Staged): number => Math.max(x.depth, 6);
/** Mines until the candidate is `depth` deep. */
const bury = async (x: Staged, depth = depthOf(x)): Promise<void> => {
	const height = await x.env.chain.txBlockHeight(proof.txid(x.tx));
	const tip = await x.env.chain.currentHeight();
	if (tip - height + 1 < depth) x.env.chain.mine(height + depth - 1 - tip);
};

/**
 * Both sides confirmed at the lock block, the candidate reorganised out of
 * it and both sides retracted, then the candidate mined again in a later
 * block, one deep.
 */
const retracted = async (o: {
	toAsset: boolean;
	change?: boolean;
	attempt: number;
}): Promise<Staged> => {
	const x = await staged(o);
	for (const p of [x.giver, x.taker]) await confirm(x, p);
	x.env.chain.reorgOut(x.tx);
	for (const p of [x.giver, x.taker]) await retract(x, p);
	for (const p of [x.giver, x.taker])
		expect(digestOf(x, p)).to.deep.include({
			status: 'retracted',
			from: 'confirmed'
		});
	const again = await blockOf(x);
	expect(again.height).to.be.above(x.block.height);
	return x;
};

/** The re-anchor pass of `host`, raced against ten seconds. */
const reanchor = async (p: Party, host = p.s.host): Promise<void> => {
	let late = false;
	await Promise.race([
		host.reanchorPass(),
		sleep(10_000).then(() => {
			late = true;
		})
	]);
	expect(late, 'the re-anchor pass did not resolve').to.equal(false);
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

/**
 * The giver's own outputs back at `at`: each live with its file at that
 * block, written by one repeat of confirm's transition over them alone
 * (the attempt's reservation, its selected inputs and the row's spends),
 * the row naming the block; the funding's records still quarantined with
 * their files at the lock block; every other record as `before`.
 */
const reanchoredAt = async (
	x: Staged,
	p: Party,
	before: tapgarden.OwnedAssetRecord[],
	at: { hash: string; height: number },
	transitions: number
): Promise<void> => {
	const row = digestOf(x, p);
	expect(row.status).to.equal('retracted');
	const owned = row.imports.filter((r) => !r.watchOnly);
	const joint = row.imports.filter((r) => r.watchOnly);
	expect(owned).to.have.length.above(0);
	const now = byKey(await assetsOf(p));
	for (const r of owned) {
		expect(now.get(key(r))!.spentExternally, 'live').not.to.equal(true);
		expect(now.get(key(r))!.spent).not.to.equal(true);
		expect(await fileBlock(p, r)).to.deep.equal(at);
	}
	for (const r of joint) {
		expect(now.get(key(r))!.spentExternally, 'the funding').to.equal(true);
		expect(await fileBlock(p, r)).to.deep.equal(x.block);
	}
	const moved = new Set(owned.map(key));
	for (const r of before)
		if (!moved.has(key(r))) expect(now.get(key(r)), key(r)).to.deep.equal(r);
	const done = reanchorOf(x, p)!;
	expect(done).to.deep.include({ version: 1, blockHeight: at.height });
	expect(
		display(
			proof.blockHash(
				proof.decodeBlockHeader(Buffer.from(done.blockHeader, 'hex'))
			)
		)
	).to.equal(at.hash);
	expect(done.imports.map(key).sort()).to.deep.equal(owned.map(key).sort());
	expect(p.transitions).to.have.length(transitions);
	const t = p.transitions[transitions - 1];
	expect(t.reservationId).to.equal('dual-conversion/' + hex(x.w.attempt));
	expect(t.jointInputs).to.deep.equal(row.spends);
	expect(t.outputs.map((o) => key(o.record)).sort()).to.deep.equal(
		owned.map(key).sort()
	);
};

const WORLDS = [
	{ toAsset: true, change: true, name: 'to an asset with a giver change' },
	{ toAsset: false, name: 'to bitcoin' }
];

describe('a retracted conversion whose candidate is mined in another block (#240)', function () {
	this.timeout(240000);

	describe('RA1: reconcile', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: a reconcile at either side answers and leaves every record the retraction quarantined out, its file at the block that left`, async function () {
				if (!revocable()) return this.skip();
				const x = await retracted({ ...o, attempt: 0xa1 + n });
				await bury(x);
				for (const p of [x.giver, x.taker]) {
					const side = p === x.giver ? 'giver' : 'taker';
					const before = await assetsOf(p);
					const quarantined = digestOf(x, p).imports;
					let changed: unknown;
					expect(
						await outcome(async () => {
							changed = await freighterOf(p).reconcile();
						}),
						side
					).to.equal('answered');
					expect(changed).to.deep.equal([]);
					expect(await assetsOf(p), side).to.deep.equal(before);
					const now = byKey(before);
					for (const r of quarantined) {
						expect(now.get(key(r))!.spentExternally).to.equal(true);
						expect(await fileBlock(p, r)).to.deep.equal(x.block);
					}
				}
			});
	});

	describe('RA2: the re-anchor', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: nothing short of the depth; then the giver's own outputs come back at the new block in one transition and the funding's records stay quarantined; the taker writes nothing`, async function () {
				if (!revocable()) return this.skip();
				const x = await retracted({ ...o, attempt: 0xb1 + n });
				const g = x.giver;
				const t = x.taker;
				const before = { giver: await assetsOf(g), taker: await assetsOf(t) };
				const rows = {
					giver: g.s.conversionRows(),
					taker: t.s.conversionRows()
				};
				const at = await blockOf(x);
				// One block short of the depth: nothing.
				await bury(x, depthOf(x) - 1);
				for (const p of [g, t]) {
					const transitions = p.transitions.length;
					await reanchor(p);
					expect(p.transitions).to.have.length(transitions);
					expect(await assetsOf(p)).to.deep.equal(
						p === g ? before.giver : before.taker
					);
					expect(p.s.conversionRows()).to.deep.equal(
						p === g ? rows.giver : rows.taker
					);
				}
				await bury(x);
				const said = g.s.errors.length;
				const transitions = g.transitions.length;
				await reanchor(g);
				await reanchoredAt(x, g, before.giver, at, transitions + 1);
				expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([]);
				// The taker imported no output of its own: nothing to bring back.
				const taken = t.transitions.length;
				await reanchor(t);
				expect(t.transitions).to.have.length(taken);
				expect(await assetsOf(t)).to.deep.equal(before.taker);
				expect(reanchorOf(x, t)).to.equal(undefined);
				// A reconcile now changes nothing at the giver either.
				expect(await freighterOf(g).reconcile()).to.deep.equal([]);
			});
	});

	describe('RA2b: what it leaves alone', () => {
		it('an adoption never retracted, buried, and a giver whose confirm ended before its transition, then retracted: nothing is written and the chain is not read', async function () {
			if (!revocable()) return this.skip();
			const kept = await staged({ toAsset: true, change: true, attempt: 0xb5 });
			for (const p of [kept.giver, kept.taker]) await confirm(kept, p);
			await bury(kept);
			const x = await staged({ toAsset: true, change: true, attempt: 0xb6 });
			x.giver.hook = (name, phase): void => {
				if (name !== 'commitAssetTransition' || phase !== 'before') return;
				x.giver.hook = undefined;
				throw Error('the process ended');
			};
			expect(await outcome(() => confirm(x, x.giver))).not.to.equal('answered');
			expect(digestOf(x, x.giver).status).to.equal('staged');
			await confirm(x, x.taker);
			x.env.chain.reorgOut(x.tx);
			for (const p of [x.giver, x.taker]) await retract(x, p);
			expect(digestOf(x, x.giver)).to.deep.include({
				status: 'retracted',
				from: 'staged'
			});
			await blockOf(x);
			await bury(x);
			for (const [y, p] of [
				[kept, kept.giver],
				[x, x.giver]
			] as const) {
				const rows = p.s.conversionRows();
				const assets = await assetsOf(p);
				const transitions = p.transitions.length;
				const said = p.s.errors.length;
				const reads = p.reads;
				await reanchor(p);
				expect(p.reads, 'no chain read').to.equal(reads);
				expect(p.transitions).to.have.length(transitions);
				expect(p.s.conversionRows()).to.deep.equal(rows);
				expect(await assetsOf(p)).to.deep.equal(assets);
				expect(reanchorOf(y, p)).to.equal(undefined);
				expect(p.s.errors.slice(said).map(textOf)).to.deep.equal([]);
			}
		});
	});

	describe('RA2c: a row that differs', () => {
		it("a retracted row whose owned records differ from what confirm's checks make at the new block is said once and nothing is written", async function () {
			if (!revocable()) return this.skip();
			const x = await retracted({ toAsset: true, change: true, attempt: 0xb7 });
			const g = x.giver;
			await bury(x);
			const at = digestKey(x.digest);
			const row = digestOf(x, g);
			const changed = {
				...row,
				imports: row.imports.map((r) =>
					r.watchOnly ? r : { ...r, amount: String(BigInt(r.amount) + 1n) }
				)
			};
			// The row as the store holds it, with the owned record's amount changed.
			g.s.store.transaction((tx) => tx.put(at, JSON.stringify(changed)));
			const rows = g.s.conversionRows();
			const assets = await assetsOf(g);
			const transitions = g.transitions.length;
			const said = g.s.errors.length;
			for (let i = 0; i < 2; i++) await reanchor(g);
			expect(g.transitions).to.have.length(transitions);
			expect(g.s.conversionRows()).to.deep.equal(rows);
			expect(await assetsOf(g)).to.deep.equal(assets);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([
				'Asset conversion funding receipt conflicts with wallet inventory'
			]);
		});
	});

	describe('RA3: restarts', () => {
		it("a later pass and the next process's repeat nothing; a process that ended between the transition and the row finishes at the next pass with the same rows", async function () {
			if (!revocable()) return this.skip();
			const x = await retracted({ toAsset: true, change: true, attempt: 0xc1 });
			const g = x.giver;
			const base = g.transitions.length;
			const before = await assetsOf(g);
			const at = await blockOf(x);
			await bury(x);
			// Ended right after the store's write, before the row.
			g.hook = (name, phase): void => {
				if (name !== 'commitAssetTransition' || phase !== 'after') return;
				g.hook = undefined;
				throw Error('the process ended');
			};
			const said = g.s.errors.length;
			await reanchor(g);
			expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([
				'the process ended'
			]);
			expect(reanchorOf(x, g)).to.equal(undefined);
			const next = await nextProcess(g);
			await reanchor(g, next.host);
			expect(next.errors.map(textOf)).to.deep.equal([]);
			await reanchoredAt(x, g, before, at, base + 2);
			const transitions = g.transitions;
			expect(transitions[base + 1]).to.deep.equal(transitions[base]);
			const rows = g.s.conversionRows();
			const assets = await assetsOf(g);
			for (const host of [g.s.host, (await nextProcess(g)).host]) {
				await reanchor(g, host);
				expect(g.transitions).to.have.length(base + 2);
				expect(g.s.conversionRows()).to.deep.equal(rows);
				expect(await assetsOf(g)).to.deep.equal(assets);
			}
		});
	});

	describe('RA4: another reorganisation', () => {
		for (const [n, o] of WORLDS.entries())
			it(`${o.name}: the new block leaves, so the outputs are quarantined again and the row removed; mined and buried again, they come back at the third block`, async function () {
				if (!revocable()) return this.skip();
				const x = await retracted({ ...o, attempt: 0xd1 + n });
				const g = x.giver;
				const said = g.s.errors.length;
				const base = g.transitions.length;
				const before = await assetsOf(g);
				const second = await blockOf(x);
				await bury(x);
				await reanchor(g);
				await reanchoredAt(x, g, before, second, base + 1);
				const owned = digestOf(x, g).imports.filter((r) => !r.watchOnly);
				x.env.chain.reorgOut(x.tx);
				await reanchor(g);
				expect(reanchorOf(x, g)).to.equal(undefined);
				const now = byKey(await assetsOf(g));
				for (const r of owned)
					expect(now.get(key(r))!.spentExternally).to.equal(true);
				expect(g.suspended.at(-1)!.map(key).sort()).to.deep.equal(
					owned.map(key).sort()
				);
				// A reconcile does not bring them back over the block that left.
				expect(await freighterOf(g).reconcile()).to.deep.equal([]);
				const third = await blockOf(x);
				expect(third.height).to.be.above(second.height);
				await bury(x, depthOf(x) - 1);
				await reanchor(g);
				expect(reanchorOf(x, g)).to.equal(undefined);
				await bury(x);
				await reanchor(g);
				await reanchoredAt(x, g, before, third, base + 2);
				expect(g.s.errors.slice(said).map(textOf)).to.deep.equal([]);
			});
	});
});
