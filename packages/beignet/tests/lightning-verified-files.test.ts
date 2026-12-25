import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import fs from 'node:fs';
import path from 'node:path';
import type { Wallet } from 'beignet';
import { proof, tapgarden } from 'ts-tap';
import * as lib from '../../../src';
import { createBeignetAdapter } from '../src';
import { newEnv, type Env } from '../../../tests/unit/tapgarden_fixtures';
import {
	fundingTip,
	VerifiedFundingFiles
} from '../src/lightning-verified-files';

/*
 * The verified-file cache of a splice funding's proofs (#245), over chains
 * built with the library's own merge send recipe (tests/unit/tapsend.test.ts):
 * a mint, then steps that each spend the funding and the change of the step
 * before into a funding, a change and a withdrawal, V1 with STXO and spender
 * proofs, the change's whole file carried, as the dual funding plan's
 * prove() builds them. Each step's proofs are built at the placeholder
 * block, as finalize builds a splice candidate's, and then mined; the files
 * the next step spends are those refreshed to the block, as the wallet
 * holds them.
 */

const FAMILY = 212;
const HRP = lib.address.TapHrp.regtest;
const hex = (b: Buffer): string => b.toString('hex');

interface Step {
	tx: proof.MsgTx;
	block: proof.AnchorBlock;
	/** Each output's file as the bundle holds it: its tip at the placeholder block. */
	bundle: Buffer[];
	/** The same files refreshed to the block. */
	held: Buffer[];
}
interface Chain {
	env: Env;
	steps: Step[];
}

/**
 * A minted coin over a fresh env, and `send`: one transition spending
 * `inputs` (files as the wallet holds them, the first extended, the others
 * carried) to `parts` outputs (three: a funding, a change and a withdrawal
 * split from it; one: the whole amount sent to itself), its proofs built at
 * the placeholder block, then mined and refreshed to the block.
 */
async function minted(grouped: boolean): Promise<{
	env: Env;
	coin: proof.File;
	send: (inputs: proof.File[], parts: 1 | 3) => Promise<Step>;
}> {
	const env = newEnv({ activationHeight: 1 });
	const keyAt = (index: number): Buffer =>
		Buffer.from(
			ecc.pointFromScalar(
				env.keys.priv({ family: FAMILY, index }),
				true
			) as Uint8Array
		);
	let next = 100;
	const fresh = (): { pubKey: Buffer; family: number; index: number } => {
		const index = next++;
		return { pubKey: keyAt(index), family: FAMILY, index };
	};
	const owned = new Map<string, number>();
	const locator = (scriptKey: Buffer): number => {
		const known = owned.get(hex(scriptKey.subarray(1)));
		if (known !== undefined) return known;
		for (let i = 0; i < 50; i++)
			if (lib.tapgarden.bip86ScriptKey(keyAt(i)).equals(scriptKey)) return i;
		throw Error('script key not found');
	};
	await env.minter.queue({
		name: 'tf8',
		type: lib.asset.AssetType.Normal,
		amount: 1_000_000n,
		...(grouped && { newGroup: true })
	});
	const batch = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(batch.batchId);
	const [record] = await env.minter.listAssets();
	const coin = lib.proof.decodeFile(
		await env.minter.exportProof(
			Buffer.from(record.assetId, 'hex'),
			Buffer.from(record.scriptKey, 'hex')
		)
	);
	const send = async (inputs: proof.File[], parts: 1 | 3): Promise<Step> => {
		const tips = inputs.map((f) => lib.proof.fileLastProof(f));
		const total = tips.reduce((s, p) => s + p.asset.amount, 0n);
		const pkt = lib.tappsbt.fromProofs(
			tips,
			HRP,
			lib.tappsbt.VPacketVersion.V1
		);
		for (const input of pkt.inputs) {
			const index = locator(input.prevId.scriptKey);
			const [d, tr] = lib.tappsbt.bip32DerivationFromKeyDesc(
				{ pubKey: keyAt(index), family: FAMILY, index },
				lib.tappsbt.hdCoinType(HRP)
			);
			input.bip32Derivation = [d];
			input.taprootBip32Derivation = [tr];
		}
		const amounts =
			parts === 1 ? [total] : [(total * 6n) / 10n, (total * 3n) / 10n];
		if (parts === 3) amounts.push(total - amounts[0] - amounts[1]);
		amounts.forEach((amount, anchor) => {
			const r = fresh();
			const scriptKey = lib.tapgarden.bip86ScriptKey(r.pubKey);
			owned.set(hex(scriptKey.subarray(1)), r.index);
			lib.tappsbt.addOutput(
				pkt,
				amount,
				{ pubKey: scriptKey },
				anchor,
				fresh(),
				0
			);
		});
		if (parts === 3) pkt.outputs[0].type = lib.tappsbt.VOutputType.SplitRoot;
		lib.tapsend.prepareOutputAssets(pkt);
		await lib.tapsend.signVirtualTransaction(pkt, env.keys);
		const commitments = lib.tapsend.createOutputCommitments([pkt], {
			noSTXOProofs: false,
			spenderLeaves: true
		});
		lib.tapsend.validateSplitRootLocators([pkt]);
		const template = lib.tapsend.prepareAnchoringTemplate([pkt]);
		lib.tapsend.updateTaprootOutputKeys(template, pkt, commitments);
		lib.tapsend.validateAnchorOutputs(template, [pkt]);
		lib.tapsend.validateAnchorInputs(template, [pkt]);
		const tx = {
			...template.tx,
			txIn: template.tx.txIn.map((i) => ({
				...i,
				witness: [Buffer.alloc(64, 1)]
			}))
		};
		const bundle = pkt.outputs.map((_, outIndex) => {
			const suffix = lib.tapsend.createProofSuffix({
				finalTx: tx,
				template,
				block: lib.proof.placeholderBlock(tx),
				vPkt: pkt,
				outputCommitments: commitments,
				outIndex,
				noSTXOProofs: false,
				allPackets: [pkt],
				...(inputs.length > 1 && { additionalInputs: inputs.slice(1) })
			});
			const f = lib.proof.decodeFile(lib.proof.encodeFile(inputs[0]));
			lib.proof.appendProof(f, suffix);
			return lib.proof.encodeFile(f);
		});
		await env.wallet.broadcast(tx);
		const block = await env.chain.waitForConfirmation(tx);
		const held = bundle.map((b) => lib.proof.decodeFile(b));
		await lib.tapgarden.refreshChainInclusion(env.chain, { files: held }, 1);
		return {
			tx,
			block,
			bundle,
			held: held.map((f) => lib.proof.encodeFile(f))
		};
	};
	return { env, coin, send };
}

/** A mint and `count` steps, each spending the funding and the change of the step before. */
async function build(grouped: boolean, count: number): Promise<Chain> {
	const { env, coin, send } = await minted(grouped);
	let inputs = [coin];
	const steps: Step[] = [];
	for (let k = 0; k < count; k++) {
		const s = await send(inputs, 3);
		steps.push(s);
		inputs = [s.held[0], s.held[1]].map((b) => lib.proof.decodeFile(b));
	}
	return { env, steps };
}

/**
 * A mint, step 0, then step 0's change sent to itself in its own block Y
 * (step 1, one file), then step 2 spending step 0's funding with that coin
 * carried: Y is named only by the file step 2's last proof carries.
 */
async function carriedChain(): Promise<Chain> {
	const { env, coin, send } = await minted(false);
	const decoded = (b: Buffer): proof.File => lib.proof.decodeFile(b);
	const a = await send([coin], 3);
	const y = await send([decoded(a.held[1])], 1);
	const b = await send([decoded(a.held[0]), decoded(y.held[0])], 3);
	return { env, steps: [a, y, b] };
}

/** The proofs a file's verification checks (carried files' counted) and the distinct blocks they sit in. */
const shapeOf = (files: Buffer[]): { proofs: number; blocks: number } => {
	let proofs = 0;
	const blocks = new Set<string>();
	const walk = (f: proof.File): void => {
		for (const hp of f.proofs) {
			const p = proof.decodeProof(hp.proofBytes);
			proofs++;
			blocks.add(p.blockHeight + ':' + hex(proof.blockHash(p.blockHeader)));
			p.additionalInputs.forEach(walk);
		}
	};
	for (const b of files) walk(proof.decodeFile(b));
	return { proofs, blocks: blocks.size };
};

/** A verifier context over `c`'s chain that counts the proofs it checks (merkle checks), its header reads and its group lookups. */
const counted = (
	c: Chain,
	activationHeight: number | null = 1
): {
	n: { proofs: number; headers: number; groups: number };
	ctx: proof.VerifierContext;
} => {
	const n = { proofs: 0, headers: 0, groups: 0 };
	return {
		n,
		ctx: {
			headerVerifier: async (h, height): Promise<void> => {
				n.headers++;
				await c.env.chain.verifyHeader(h, height);
			},
			merkleVerifier: async (tx, mp, root): Promise<void> => {
				n.proofs++;
				await proof.defaultMerkleVerifier(tx, mp, root);
			},
			groupVerifier: async (): Promise<void> => {
				n.groups++;
				throw Error('unknown asset group');
			},
			chainLookup: c.env.chain,
			...(activationHeight !== null && { activationHeight })
		}
	};
};
/** `c`'s chain, counting its header reads and waits. */
const watched = (
	c: Chain
): {
	n: { headers: number; waits: number };
	chain: tapgarden.ReorgChain;
} => {
	const n = { headers: 0, waits: 0 };
	return {
		n,
		chain: {
			currentHeight: () => c.env.chain.currentHeight(),
			verifyHeader: async (h, height): Promise<void> => {
				n.headers++;
				await c.env.chain.verifyHeader(h, height);
			},
			waitForConfirmation: async (tx, depth): Promise<proof.AnchorBlock> => {
				n.waits++;
				return c.env.chain.waitForConfirmation(tx, depth);
			}
		}
	};
};
/**
 * One call's check of step `k`'s bundle (or of the files `pick` names), its
 * tips moved to `funding` (the step's own block unless given, none when
 * null), then each file's snapshot in order. Resolves the files as checked
 * and the snapshots.
 */
async function run(
	cache: VerifiedFundingFiles,
	c: Chain,
	k: number,
	ctx: proof.VerifierContext,
	o: {
		chain?: tapgarden.ReorgChain;
		funding?: proof.AnchorBlock | null;
		pick?: number[];
		bundle?: Buffer[];
	} = {}
): Promise<{ files: Buffer[]; snaps: proof.AssetSnapshot[] }> {
	const s = c.steps[k];
	const all = o.bundle ?? s.bundle;
	const bytes = (o.pick ?? all.map((_, i) => i)).map((i) => all[i]);
	const checked = await cache.check(
		o.chain ?? c.env.chain,
		ctx,
		bytes.map((b) => ({ file: proof.decodeFile(b), bytes: b })),
		1,
		o.funding === null ? undefined : { tx: s.tx, block: o.funding ?? s.block }
	);
	const snaps: proof.AssetSnapshot[] = [];
	for (let i = 0; i < bytes.length; i++) snaps.push(await checked.snapshot(i));
	return { files: checked.files.map((f) => proof.encodeFile(f)), snaps };
}
/** `bytes` refreshed on `c`'s chain as it now is, as the adoption refreshed a bundle before. */
const refreshed = async (c: Chain, bytes: Buffer[]): Promise<Buffer[]> => {
	const files = bytes.map((b) => proof.decodeFile(b));
	await tapgarden.refreshChainInclusion(c.env.chain, { files }, 1);
	return files.map((f) => proof.encodeFile(f));
};
const rejection = async (pending: Promise<unknown>): Promise<string> =>
	pending.then(
		() => 'resolved',
		(e: unknown) => (e instanceof Error ? e.message : String(e))
	);

describe("a splice funding's verified proof files (#245)", function () {
	this.timeout(300000);
	let plain: Chain, grouped: Chain;
	before(async () => {
		plain = await build(false, 3);
		grouped = await build(true, 3);
	});

	it('a placeholder tip moved to the funding block is byte for byte the file a refresh gives, and a file at any other block is answered as it is', async () => {
		for (const c of [plain, grouped])
			for (const [k, s] of c.steps.entries())
				for (const [i, b] of s.bundle.entries()) {
					const file = proof.decodeFile(b);
					expect(
						b.equals(s.held[i]),
						'the bundle names the placeholder'
					).to.equal(false);
					expect(
						proof.encodeFile(fundingTip(file, s.tx, s.block)).equals(s.held[i]),
						`step ${k} file ${i}`
					).to.equal(true);
					const atBlock = proof.decodeFile(s.held[i]);
					expect(fundingTip(atBlock, s.tx, s.block)).to.equal(atBlock);
					if (k > 0) {
						// Another transaction's placeholder is not this funding's.
						expect(fundingTip(file, c.steps[k - 1].tx, s.block)).to.equal(file);
					}
				}
	});

	it('the first check verifies each file once, reading each block once; the next re-checks only each block, once, and verifies nothing', async () => {
		const cache = new VerifiedFundingFiles();
		const shape = shapeOf(plain.steps[1].held);
		const first = counted(plain),
			w1 = watched(plain);
		const a = await run(cache, plain, 1, first.ctx, { chain: w1.chain });
		expect(first.n.proofs, 'each file verified once').to.equal(shape.proofs);
		expect(first.n.headers, 'each block read once in the call').to.equal(
			shape.blocks
		);
		expect(a.files).to.deep.equal(plain.steps[1].held);
		const second = counted(plain),
			w2 = watched(plain);
		const b = await run(cache, plain, 1, second.ctx, { chain: w2.chain });
		expect(second.n).to.deep.equal({ proofs: 0, headers: 0, groups: 0 });
		expect(w2.n, 'one read per distinct block, no refresh').to.deep.equal({
			headers: shape.blocks,
			waits: 0
		});
		expect(b.files).to.deep.equal(plain.steps[1].held);
		expect(b.snaps).to.deep.equal(a.snaps);
	});

	it("a file one byte different misses and refuses with the verifier's error, leaving no entry; an entry is never used under another activation height", async () => {
		const cache = new VerifiedFundingFiles();
		const shape = shapeOf(plain.steps[1].held);
		await run(cache, plain, 1, counted(plain).ctx);
		// One byte of the funding file's last proof: its root asset's witness.
		const bad = proof.decodeFile(plain.steps[1].bundle[0]);
		const tip = proof.fileLastProof(bad);
		tip.asset.prevWitnesses[0].txWitness[0][5] ^= 1;
		proof.replaceLastProof(bad, tip);
		const bundle = [proof.encodeFile(bad), ...plain.steps[1].bundle.slice(1)];
		const direct = await rejection(
			proof.verifyFile(
				proof.decodeFile((await refreshed(plain, [bundle[0]]))[0]),
				counted(plain).ctx
			)
		);
		expect(direct).to.not.equal('resolved');
		for (let attempt = 0; attempt < 2; attempt++) {
			const v = counted(plain);
			expect(
				await rejection(run(cache, plain, 1, v.ctx, { bundle })),
				'the verifier refuses again, no entry kept'
			).to.equal(direct);
			expect(v.n.proofs).to.be.above(0);
		}
		const good = counted(plain);
		await run(cache, plain, 1, good.ctx);
		expect(good.n.proofs, 'the good files still hit').to.equal(0);
		for (const height of [null, 2]) {
			const other = counted(plain, height);
			await run(cache, plain, 1, other.ctx);
			expect(other.n.proofs, `activation height ${height}`).to.equal(
				shape.proofs
			);
		}
		const back = counted(plain);
		await run(cache, plain, 1, back.ctx);
		expect(back.n.proofs).to.equal(0);
	});

	for (const name of ['ungrouped', 'grouped'] as const)
		it(`a step from verified files checks only each file's last proof, reads its block once, and gives the full verify's snapshots (${name})`, async () => {
			const c = name === 'grouped' ? grouped : plain;
			const cache = new VerifiedFundingFiles();
			await run(cache, c, 1, counted(c).ctx);
			const v = counted(c);
			const got = await run(cache, c, 2, v.ctx);
			expect(v.n.proofs, 'the last proof of each file only').to.equal(3);
			expect(v.n.headers, 'the tips share one block').to.equal(1);
			expect(v.n.groups, 'the group the prefix revealed is accepted').to.equal(
				0
			);
			const full = await Promise.all(
				c.steps[2].held.map((b) =>
					proof.verifyFile(proof.decodeFile(b), counted(c).ctx)
				)
			);
			expect(got.snaps).to.deep.equal(full);
			expect(got.files).to.deep.equal(c.steps[2].held);
			if (name === 'grouped')
				expect(got.snaps[0].asset.groupKey, 'a grouped asset').to.not.equal(
					undefined
				);
		});

	it('a step whose carried file was not verified is verified in full', async () => {
		const cache = new VerifiedFundingFiles();
		// Only the funding file of step 1, not the change step 2 carries.
		await run(cache, plain, 1, counted(plain).ctx, { pick: [0] });
		const v = counted(plain);
		await run(cache, plain, 2, v.ctx);
		expect(v.n.proofs).to.equal(shapeOf(plain.steps[2].held).proofs);
	});

	it('two checks at once verify each file once; a verify that fails rejects both and leaves no entry', async () => {
		const s = plain.steps[1];
		const shape = shapeOf(s.held);
		const files = (): { file: proof.File; bytes: Buffer }[] =>
			s.bundle.map((b) => ({ file: proof.decodeFile(b), bytes: b }));
		const funding = { tx: s.tx, block: s.block };
		for (const ok of [true, false]) {
			const cache = new VerifiedFundingFiles();
			let open!: (pass: boolean) => void;
			const gate = new Promise<boolean>((r) => (open = r));
			let reached!: () => void;
			const waiting = new Promise<void>((r) => (reached = r));
			const a = counted(plain),
				b = counted(plain);
			const held: proof.VerifierContext = {
				...a.ctx,
				headerVerifier: async (h, height): Promise<void> => {
					reached();
					if (!(await gate)) throw Error('header read failed');
					await a.ctx.headerVerifier(h, height);
				}
			};
			// The first call's verify of file 0 is under way and held; the
			// second call then asks for the same file.
			const first = await cache.check(
				plain.env.chain,
				held,
				files(),
				1,
				funding
			);
			const firstZero = first.snapshot(0);
			await waiting;
			const second = await cache.check(
				plain.env.chain,
				b.ctx,
				files(),
				1,
				funding
			);
			const secondZero = second.snapshot(0);
			open(ok);
			const [x, y] = await Promise.allSettled([firstZero, secondZero]);
			if (ok) {
				expect([x.status, y.status]).to.deep.equal(['fulfilled', 'fulfilled']);
				const rest = await Promise.all(
					[1, 2].flatMap((i) => [first.snapshot(i), second.snapshot(i)])
				);
				expect(a.n.proofs + b.n.proofs, 'each file once').to.equal(
					shape.proofs
				);
				expect(b.n.proofs, 'the second awaited the first').to.be.below(
					shape.proofs
				);
				expect(rest[1]).to.deep.equal(rest[0]);
				expect(rest[3]).to.deep.equal(rest[2]);
			} else {
				for (const r of [x, y])
					expect((r as PromiseRejectedResult).reason?.message).to.equal(
						'header read failed'
					);
				expect(b.n.proofs, 'the second verified nothing itself').to.equal(0);
				const again = counted(plain);
				await run(cache, plain, 1, again.ctx);
				expect(again.n.proofs, 'no entry was left').to.equal(shape.proofs);
			}
		}
	});

	it('past 256 entries the least recently used is dropped and verifies in full again', async () => {
		const one = shapeOf([plain.steps[0].held[0]]).proofs;
		for (const others of [255, 256]) {
			const cache = new VerifiedFundingFiles();
			await run(cache, plain, 0, counted(plain).ctx, { pick: [0] });
			const entry = cache.get(
				VerifiedFundingFiles.key(plain.steps[0].held[0], 1)
			)!;
			expect(entry).to.not.equal(undefined);
			for (let i = 0; i < others; i++)
				cache.set(
					VerifiedFundingFiles.key(Buffer.from('other ' + i), 1),
					entry
				);
			const v = counted(plain);
			await run(cache, plain, 0, v.ctx, { pick: [0] });
			expect(v.n.proofs, `${others} entries after it`).to.equal(
				others === 256 ? one : 0
			);
		}
		// A hit makes its entry the most recent: the next entry drops another.
		const cache = new VerifiedFundingFiles();
		await run(cache, plain, 0, counted(plain).ctx, { pick: [0] });
		const entry = cache.get(
			VerifiedFundingFiles.key(plain.steps[0].held[0], 1)
		)!;
		for (let i = 0; i < 255; i++)
			cache.set(VerifiedFundingFiles.key(Buffer.from('other ' + i), 1), entry);
		const hit = counted(plain);
		await run(cache, plain, 0, hit.ctx, { pick: [0] });
		expect(hit.n.proofs).to.equal(0);
		cache.set(VerifiedFundingFiles.key(Buffer.from('other 255'), 1), entry);
		expect(
			cache.get(VerifiedFundingFiles.key(Buffer.from('other 0'), 1)),
			'the least recently used dropped'
		).to.equal(undefined);
		const kept = counted(plain);
		await run(cache, plain, 0, kept.ctx, { pick: [0] });
		expect(kept.n.proofs, 'the entry hit last is kept').to.equal(0);
	});

	it('a wrong or missing funding block never hits: the files are refreshed and looked up as they then are', async () => {
		const cache = new VerifiedFundingFiles();
		await run(cache, plain, 1, counted(plain).ctx);
		const right = watched(plain);
		await run(cache, plain, 1, counted(plain).ctx, { chain: right.chain });
		expect(right.n.waits, 'the hit refreshes nothing').to.equal(0);
		const fabricated: proof.AnchorBlock = {
			...plain.steps[1].block,
			header: { ...plain.steps[1].block.header, nonce: 99 }
		};
		for (const funding of [null, plain.steps[0].block, fabricated]) {
			const w = watched(plain),
				v = counted(plain);
			const got = await run(cache, plain, 1, v.ctx, {
				chain: w.chain,
				funding
			});
			expect(w.n.waits, 'refreshed').to.be.above(0);
			expect(v.n.proofs, 'the refreshed files were verified before').to.equal(
				0
			);
			expect(got.files).to.deep.equal(plain.steps[1].held);
		}
	});

	it('an earlier block replaced at its height fails the cached anchor check: the files are refreshed and verified in full; with its transaction in no block the check refuses AnchorLeftChain', async () => {
		const c = await build(false, 2);
		const cache = new VerifiedFundingFiles();
		const shape = shapeOf(c.steps[1].held);
		await run(cache, c, 1, counted(c).ctx);
		const hit = counted(c);
		await run(cache, c, 1, hit.ctx);
		expect(hit.n.proofs).to.equal(0);
		c.env.chain.replace(c.steps[0].tx);
		const moved = await refreshed(c, c.steps[1].bundle);
		expect(moved).to.not.deep.equal(c.steps[1].held);
		const w = watched(c),
			v = counted(c);
		const got = await run(cache, c, 1, v.ctx, { chain: w.chain });
		expect(v.n.proofs, 'verified in full').to.equal(shape.proofs);
		expect(w.n.waits, 'refreshed').to.be.above(0);
		expect(got.files).to.deep.equal(moved);
		const after = counted(c);
		await run(cache, c, 1, after.ctx);
		expect(after.n.proofs, 'the moved files hit').to.equal(0);
		c.env.chain.reorgOut(c.steps[0].tx);
		c.env.chain.evictMempool();
		expect(await rejection(run(cache, c, 1, counted(c).ctx))).to.match(
			/a proof names a block that left the best chain/
		);
	});

	it('a block named only by a file the last proof carries, replaced at its height, fails the cached anchor check: the files are refreshed and verified in full, also after the last-proof path', async () => {
		for (const route of ['full', 'last proof'] as const) {
			const c = await carriedChain();
			const cache = new VerifiedFundingFiles();
			if (route === 'last proof') {
				// Step 0's files and the coin step 2 carries, verified first.
				await run(cache, c, 0, counted(c).ctx);
				await run(cache, c, 1, counted(c).ctx);
			}
			const first = counted(c);
			await run(cache, c, 2, first.ctx);
			expect(first.n.proofs, route).to.equal(
				route === 'full' ? shapeOf(c.steps[2].held).proofs : 3
			);
			const hit = counted(c),
				before = watched(c);
			await run(cache, c, 2, hit.ctx, { chain: before.chain });
			expect([hit.n.proofs, before.n.waits], route + ': a hit').to.deep.equal([
				0, 0
			]);
			// Y, the coin's own block, which no proof of the funding's history names.
			c.env.chain.replace(c.steps[1].tx);
			const moved = await refreshed(c, c.steps[2].bundle);
			expect(moved).to.not.deep.equal(c.steps[2].held);
			const w = watched(c),
				v = counted(c);
			const got = await run(cache, c, 2, v.ctx, { chain: w.chain });
			expect(w.n.waits, route + ': refreshed').to.be.above(0);
			expect(v.n.proofs, route + ': in full').to.equal(shapeOf(moved).proofs);
			expect(got.files).to.deep.equal(moved);
		}
	});

	it("an adapter createBeignetAdapter builds has one chain: its freighter's verifier reads headers through the adapter's own chain, which the cache reads", async () => {
		const tap = createBeignetAdapter({
			network: 'regtest'
		} as unknown as Wallet);
		const ctx = tap.freighter.verifierContext();
		expect(ctx.chainLookup).to.equal(tap.chain);
		const read: [proof.BlockHeader, number][] = [];
		tap.chain.verifyHeader = async (header, height): Promise<void> => {
			read.push([header, height]);
		};
		const header = plain.steps[0].block.header;
		await ctx.headerVerifier(header, 7);
		expect(read).to.deep.equal([[header, 7]]);
	});

	it('the adoption verifies proof files only through the cache', () => {
		const src = (name: string): string =>
			fs.readFileSync(path.join(__dirname, '../src', name), 'utf8');
		const adoption = src('lightning-dual-splice-adoption.ts'),
			cache = src('lightning-verified-files.ts');
		for (const call of [
			'verifyFile(',
			'verifyFileFrom(',
			'refreshChainInclusion('
		])
			expect(adoption.includes(call), call).to.equal(false);
		for (const call of [
			'proof.verifyFile(',
			'proof.verifyFileFrom(',
			'tapgarden.refreshChainInclusion('
		])
			expect(cache.split(call).length - 1, call).to.equal(1);
	});
});
