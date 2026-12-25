import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import { initEccLib } from 'bitcoinjs-lib';
import { proof, tapgarden } from 'ts-tap';
import { fundingFiles, unhex } from '../src/lightning-dual-funding-data';
import type { WalletSpliceObservation } from '../src/lightning-dual-splice-adoption';
import { loadWalletSpliceExits } from '../src/lightning-dual-splice-exits';
import { ownSpliceRows } from './lightning-dual-splice-fixture';
import {
	copyOf,
	display,
	type Era,
	nextTag,
	observed,
	partsOf,
	revocable,
	type Rows,
	rowsOf,
	type Seat,
	seedParents,
	type Spliced,
	spliceOf,
	spliceOut,
	walletOf,
	world
} from './lightning-conversion-era-world';

// The worlds build taproot outputs: this bitcoinjs-lib needs its curve when
// the file runs alone.
initEccLib(ecc);

/*
 * A splice funding's proof files verified once per process (#245), through
 * the host's verify and confirm on a converted era (the era world of
 * lightning-conversion-era-world.ts): a real splice through every member,
 * its candidate mined, then the engine's observations. Two worlds: one
 * takes a splice and a second over its child, the other a splice whose
 * block is replaced and then lost.
 *
 * Each call is counted on both chains a verify reads: the freighter's
 * verifier context (each proof it checks is one merkle check, and its
 * header reads) and the party's wallet chain (the waits, header reads and
 * tips the party logs).
 */

interface Reads {
	proofs: number;
	verifier: number;
	chain: Record<string, number>;
	error?: string;
}
type Counter = (run: () => Promise<unknown>) => Promise<Reads>;
const counters = new Map<Seat, Counter>();
/** Seat `s`'s counter, its freighter's verifier context watched once. */
const counterOf = (s: Seat): Counter => {
	const known = counters.get(s);
	if (known) return known;
	const f = s.p.s.wallet.freighter;
	const base = f.verifierContext.bind(f);
	const n = { proofs: 0, verifier: 0 };
	f.verifierContext = (): proof.VerifierContext => {
		const ctx = base();
		return {
			...ctx,
			merkleVerifier: async (tx, mp, root): Promise<void> => {
				n.proofs++;
				await (ctx.merkleVerifier ?? proof.defaultMerkleVerifier)(tx, mp, root);
			},
			headerVerifier: async (h, height): Promise<void> => {
				n.verifier++;
				await ctx.headerVerifier(h, height);
			}
		};
	};
	const counter: Counter = async (run) => {
		const mark = s.p.log.length;
		n.proofs = 0;
		n.verifier = 0;
		let error: string | undefined;
		try {
			await run();
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		const chain: Record<string, number> = {};
		for (const x of s.p.log.slice(mark)) chain[x] = (chain[x] ?? 0) + 1;
		return {
			proofs: n.proofs,
			verifier: n.verifier,
			chain,
			...(error !== undefined && { error })
		};
	};
	counters.set(s, counter);
	return counter;
};
/**
 * The candidate files seat `s` keeps for observation `o`, refreshed on the
 * party's chain as the adoption refreshed them: the bundle's, and on a
 * version 2 bundle this side's own rows; each file's bytes, the proofs a
 * full verify checks (carried files' counted) and their distinct blocks.
 */
const bundleOf = async (
	s: Seat,
	o: WalletSpliceObservation
): Promise<{
	files: Buffer[];
	count: number;
	proofs: number;
	blocks: number;
}> => {
	const r = loadWalletSpliceExits(s.store, s.channelId, o.finalDigest);
	const bundle = fundingFiles(unhex(r.candidate.fundingProofs));
	const files = [
		...bundle.files,
		...(bundle.version === 2
			? [...ownSpliceRows(s.store, Buffer.from(bundle.id, 'hex')).values()].map(
					(b) => proof.decodeFile(b)
				)
			: [])
	];
	await tapgarden.refreshChainInclusion(
		s.p.s.wallet.chain,
		{ files },
		r.minimumDepth
	);
	let proofs = 0;
	const blocks = new Set<string>();
	const walk = (f: proof.File): void => {
		for (const hp of f.proofs) {
			const p = proof.decodeProof(hp.proofBytes);
			proofs++;
			blocks.add(p.blockHeight + ':' + display(proof.blockHash(p.blockHeader)));
			p.additionalInputs.forEach(walk);
		}
	};
	files.forEach(walk);
	return {
		files: files.map((f) => proof.encodeFile(f)),
		count: files.length,
		proofs,
		blocks: blocks.size
	};
};
/** The outputs of the last wallet transition seat `s` committed, each file as bytes. */
const committed = (
	s: Seat
): { record: Record<string, unknown>; file: Buffer }[] =>
	(
		s.p.transitions.at(-1) as unknown as {
			outputs: { record: Record<string, unknown>; file: { data: number[] } }[];
		}
	).outputs.map((o) => ({ record: o.record, file: Buffer.from(o.file.data) }));
const verifyOf =
	(
		w: { verifySpliceFunding(o: WalletSpliceObservation): Promise<void> },
		o: WalletSpliceObservation
	) =>
	(): Promise<void> =>
		w.verifySpliceFunding(observed(o, 'verify'));
const confirmOf =
	(
		w: { confirmSpliceFunding(o: WalletSpliceObservation): Promise<void> },
		o: WalletSpliceObservation
	) =>
	(): Promise<void> =>
		w.confirmSpliceFunding(observed(o, 'adopt'));

describe('a splice funding verified once per process (#245)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	describe('a splice and a second over its child', function () {
		let era: Era, first: Spliced, second: Spliced;
		const before0: Rows[] = [],
			before1: Rows[] = [];
		before(async function () {
			if (!revocable()) return this.skip();
			era = await world(1, '0');
			first = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'mined'
			});
		});

		it('the first verify checks each bundle file once, reading each block once; a second verify and the confirm check none, the wallet chain reading the block checks and each distinct block once', async () => {
			// Every call first, at both seats, so a later case finds the splice
			// confirmed whatever this one finds.
			const seen = [];
			for (const [i, s] of era.seats.entries()) {
				const o = first.observations[i],
					b = await bundleOf(s, o),
					count = counterOf(s);
				before0[i] = rowsOf(s.store);
				const v1 = await count(verifyOf(s.wallet, o)),
					v2 = await count(verifyOf(s.wallet, o)),
					c = await count(confirmOf(s.wallet, o));
				seen.push({ s, b, v1, v2, c, files: committed(s).map((x) => x.file) });
			}
			for (const { s, b, v1, v2, c, files } of seen) {
				expect(v1.error, s.name).to.equal(undefined);
				expect(v1.proofs, s.name + ': each file once').to.equal(b.proofs);
				expect(v1.verifier, s.name + ': each block once').to.equal(b.blocks);
				expect(v2, s.name).to.deep.equal({
					proofs: 0,
					verifier: 0,
					chain: { wait: 2, header: 2 + b.blocks, tip: 2 }
				});
				expect(c, s.name).to.deep.equal({
					proofs: 0,
					verifier: 0,
					chain: { wait: 3, header: 3 + b.blocks, tip: 3 }
				});
				// The files a confirm imports are byte for byte the bundle refreshed.
				expect(files.length, s.name).to.be.above(0);
				for (const f of files)
					expect(
						b.files.some((r) => r.equals(f)),
						s.name + ': a refreshed bundle file'
					).to.equal(true);
			}
		});

		it("a fresh host's confirm verifies in full and imports byte for byte what the cached confirm imported", async () => {
			for (const [i, s] of era.seats.entries()) {
				const o = first.observations[i],
					b = await bundleOf(s, o),
					cached = committed(s);
				const fresh = copyOf(s, before0[i]);
				const c = await counterOf(s)(confirmOf(fresh.wallet, o));
				expect(c.error, s.name).to.equal(undefined);
				expect(c.proofs, s.name).to.equal(b.proofs);
				const again = committed(s);
				expect(again, s.name).to.deep.equal(cached);
				for (const x of again)
					expect(Object.keys(x.record), s.name).to.include.members([
						'asset',
						'scriptKey',
						'anchorOutPoint',
						'watchOnly',
						'spentExternally'
					]);
			}
		});

		it('a new host over the same store verifies in full once, then checks nothing', async () => {
			for (const [i, s] of era.seats.entries()) {
				const o = first.observations[i],
					b = await bundleOf(s, o),
					host = walletOf(s);
				const r1 = await counterOf(s)(verifyOf(host, o)),
					r2 = await counterOf(s)(verifyOf(host, o));
				expect([r1.error, r1.proofs], s.name).to.deep.equal([
					undefined,
					b.proofs
				]);
				expect([r2.error, r2.proofs], s.name).to.deep.equal([undefined, 0]);
			}
		});

		it("the next splice's files, each extending a file verified here, are checked by their last proof alone, reading its block once, and import what a fresh host's full verify imports", async () => {
			second = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era, 5n),
				stateNumber: 0n,
				parents: first.child,
				until: 'mined'
			});
			const seen = [];
			for (const [i, s] of era.seats.entries()) {
				const o = second.observations[i],
					b = await bundleOf(s, o),
					count = counterOf(s);
				before1[i] = rowsOf(s.store);
				const v = await count(verifyOf(s.wallet, o)),
					c = await count(confirmOf(s.wallet, o)),
					cached = committed(s);
				const full = await count(confirmOf(copyOf(s, before1[i]).wallet, o));
				seen.push({ s, b, v, c, cached, full, fresh: committed(s) });
			}
			for (const { s, b, v, c, cached, full, fresh } of seen) {
				expect(v.error, s.name).to.equal(undefined);
				expect(v.proofs, s.name + ': the last proof of each file').to.equal(
					b.count
				);
				expect(v.verifier, s.name + ': the tips share one block').to.equal(1);
				expect([c.error, c.proofs], s.name).to.deep.equal([undefined, 0]);
				expect([full.error, full.proofs], s.name).to.deep.equal([
					undefined,
					b.proofs
				]);
				expect(fresh, s.name).to.deep.equal(cached);
			}
		});

		it('an earlier block replaced at its height fails the cached anchor check: the next verify refreshes and verifies in full, and the one after verifies nothing', async () => {
			const parent = proof.decodeTx(
				partsOf(rowsOf(era.seats[0].store), era.seats[0].attempt).tx.toBuffer()
			);
			// The fake chain answers every transaction with a new header after
			// any reorganisation; the funding's block is kept as it was mined,
			// so only the earlier block moves. (A real chain moves the funding
			// block with it, and the call then misses by its bytes: the anchor
			// check stands for a chain source that disagrees with itself.)
			const funding = proof.decodeTx(second.candidate.toBuffer());
			const mined = await era.x.env.chain.waitForConfirmation(funding, 2);
			expect(display(proof.blockHash(mined.header))).to.equal(
				second.block!.hash
			);
			for (const s of era.seats) {
				const chain = s.p.s.wallet.chain;
				const wait = chain.waitForConfirmation.bind(chain);
				chain.waitForConfirmation = async (
					t: proof.MsgTx,
					depth?: number
				): Promise<proof.AnchorBlock> => {
					const block = await wait(t, depth);
					return proof.txid(t).equals(proof.txid(funding)) ? mined : block;
				};
			}
			const cached = [];
			for (const [i, s] of era.seats.entries())
				cached.push(
					await counterOf(s)(verifyOf(s.wallet, second.observations[i]))
				);
			era.x.env.chain.replace(parent);
			const seen = [];
			for (const [i, s] of era.seats.entries()) {
				const o = second.observations[i],
					b = await bundleOf(s, o),
					count = counterOf(s);
				const r = await count(verifyOf(s.wallet, o)),
					again = await count(verifyOf(s.wallet, o));
				seen.push({ s, b, r, again });
			}
			for (const [i, { s, b, r, again }] of seen.entries()) {
				expect(
					[cached[i].error, cached[i].proofs],
					s.name + ': cached'
				).to.deep.equal([undefined, 0]);
				expect(r.error, s.name).to.equal(undefined);
				expect(r.proofs, s.name + ': in full').to.equal(b.proofs);
				expect(r.chain.wait, s.name + ': refreshed').to.be.above(2);
				// The bundle still names the old block, so each call refreshes,
				// and the refreshed files are the ones just verified.
				expect([again.error, again.proofs], s.name).to.deep.equal([
					undefined,
					0
				]);
				expect(again.chain.wait, s.name + ': refreshed').to.be.above(2);
			}
		});

		it('with that earlier transaction in no block, a verify refuses AnchorLeftChain as before', async () => {
			const parent = proof.decodeTx(
				partsOf(rowsOf(era.seats[0].store), era.seats[0].attempt).tx.toBuffer()
			);
			era.x.env.chain.reorgOut(parent);
			era.x.env.chain.evictMempool();
			for (const [i, s] of era.seats.entries()) {
				const r = await counterOf(s)(
					verifyOf(s.wallet, second.observations[i])
				);
				expect(r.error, s.name).to.match(
					/a proof names a block that left the best chain/
				);
				expect(r.proofs, s.name).to.equal(0);
			}
		});
	});

	describe('a splice whose block is replaced, then lost', function () {
		let era: Era, done: Spliced, now: WalletSpliceObservation[];
		before(async function () {
			if (!revocable()) return this.skip();
			era = await world(1, '0');
			done = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'mined'
			});
		});

		it('two verifies at once check each bundle file once', async () => {
			for (const [i, s] of era.seats.entries()) {
				const o = done.observations[i],
					b = await bundleOf(s, o);
				const r = await counterOf(s)(() =>
					Promise.all([verifyOf(s.wallet, o)(), verifyOf(s.wallet, o)()])
				);
				expect([r.error, r.proofs], s.name).to.deep.equal([
					undefined,
					b.proofs
				]);
			}
		});

		it("a wrong funding block refuses with today's text and checks no proof", async () => {
			for (const [i, s] of era.seats.entries()) {
				const r = await counterOf(s)(
					verifyOf(s.wallet, {
						...done.observations[i],
						blockHash: '00'.repeat(32)
					})
				);
				expect([r.error, r.proofs], s.name).to.deep.equal([
					'Candidate proof is not included in the accepted funding block',
					0
				]);
			}
		});

		it("the funding's block replaced at its height: the old observation refuses with today's text and checks no proof, and the new block's verifies in full, then checks none", async () => {
			const msg = proof.decodeTx(done.candidate.toBuffer());
			era.x.env.chain.replace(msg);
			const moved = await era.x.env.chain.waitForConfirmation(msg, 2);
			expect(moved.height).to.equal(done.block!.height);
			expect(display(proof.blockHash(moved.header))).to.not.equal(
				done.block!.hash
			);
			now = done.observations.map((o) => ({
				...o,
				blockHash: display(proof.blockHash(moved.header))
			}));
			const seen = [];
			for (const [i, s] of era.seats.entries()) {
				const count = counterOf(s);
				const old = await count(verifyOf(s.wallet, done.observations[i])),
					b = await bundleOf(s, now[i]),
					r1 = await count(verifyOf(s.wallet, now[i])),
					r2 = await count(verifyOf(s.wallet, now[i]));
				seen.push({ s, old, b, r1, r2 });
			}
			for (const { s, old, b, r1, r2 } of seen) {
				expect(
					[old.error, old.proofs],
					s.name + ': the old block'
				).to.deep.equal([
					'Candidate proof is not included in the accepted funding block',
					0
				]);
				expect([r1.error, r1.proofs], s.name + ': the new block').to.deep.equal(
					[undefined, b.proofs]
				);
				expect([r2.error, r2.proofs], s.name).to.deep.equal([undefined, 0]);
			}
		});

		it('with the funding transaction in no block, a verify refuses as before and checks no proof', async () => {
			const msg = proof.decodeTx(done.candidate.toBuffer());
			era.x.env.chain.reorgOut(msg);
			era.x.env.chain.evictMempool();
			for (const [i, s] of era.seats.entries()) {
				const r = await counterOf(s)(verifyOf(s.wallet, now[i]));
				expect(r.error, s.name).to.match(/not in the mempool/);
				expect(r.proofs, s.name).to.equal(0);
			}
		});
	});
});
