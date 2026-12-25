import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import { createRequire } from 'module';
import path from 'path';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { encoding, proof, tapchannelmsg } from 'ts-tap';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import * as eras from '../src/lightning-asset-era';
import { originalDualRecoveryLocator } from '../src/lightning-dual-backup';
import { bytes, hex, unbytes, unhex } from '../src/lightning-dual-funding-data';
import { PayoutWallet, type PendingPayout } from '../src/lightning-dual-payout';
import {
	payoutReceiptBytes,
	readPayoutReceipt
} from '../src/lightning-dual-payout-receipt';
import type { WalletSpliceExitViews } from '../src/lightning-dual-splice-exits';
import { loadWalletSpliceParent } from '../src/lightning-dual-splice-generation';
import { loadConversionSpliceParent } from '../src/lightning-dual-splice-parent';
import {
	checkCurrent,
	loadSecuredSpliceInventory,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	spliceKey
} from '../src/lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import { enrolledEra, liveFundings } from '../src/lightning-dual-update-state';
import type { UpdateHolder } from '../src/lightning-dual-update-types';
import {
	openingScripts,
	type IAssetOpeningPayout,
	type IOpeningCandidate,
	type WalletFundingHop
} from '../src/lightning-engine';
import { readProfileChannel } from '../src/lightning-profile-view';
import { openedChannel } from './lightning-conversion-world';
import { freighterOf } from './lightning-conversion-staging';
import { htlcSigner } from './lightning-dual-update-world';
import { internals } from './lightning-engine-internals';
import {
	activeOf,
	adoptedRows,
	adoptOf,
	apaWorld,
	attemptKey,
	boundOf,
	changeCoin,
	childFunding,
	contextOf,
	conversionOf,
	copyJson,
	copyOf,
	corruptSeed,
	display,
	edited,
	engineSeedDigest,
	type Era,
	eraKey,
	eraRound,
	eraZeroReceipt,
	feeRound,
	giver,
	headOf,
	holdsOf,
	IDS,
	issuanceOf,
	memberOf,
	mineOf,
	mismatchKey,
	nextTag,
	observed,
	outcome,
	type Outcome,
	paidRounds,
	pairedOf,
	partOf,
	partsOf,
	planned,
	queryOf,
	rebundled,
	receipted,
	recordAt,
	recordFunding,
	restore,
	revocable,
	roundOver,
	roundParent,
	type Rows,
	rowsOf,
	runEraRound,
	type Seat,
	seedDigest,
	seedParent,
	seedParents,
	seedViewOf,
	sha,
	sharesOf,
	type Spliced,
	spliceIn,
	spliceOf,
	spliceOut,
	storeOf,
	syncOutcome,
	T,
	taker,
	throws,
	withAssets,
	withChain,
	without,
	world
} from './lightning-conversion-era-world';

// The views and claims build taproot outputs: this bitcoinjs-lib needs its
// curve when the file runs alone.
initEccLib(ecc);

/*
 * Splices on a converted era (#2151 T5b4b, contract v1.2 section 6). The
 * worlds are T4a2's chain staging confirmed to an asset in both role
 * worlds (world 1, the taker the opener, and world 2, the taker the
 * acceptor, with a giver change), at a seed of 0 and of 4. Over each runs
 * a REAL splice, driven through the host's own splice members on both
 * devices: propose, describe, prepare with its consent, authorize and
 * finalize, the contribution, the exits (at a seed of 0 the state 0
 * members, above it the live ones with their HTLC shares), the funding
 * signature, the candidate mined on the world's chain, then verify,
 * confirm and retract. Each holder view the engine hands is built by the
 * conversion world's own builder: the parent's are the conversion's own
 * candidate views at the seed, the candidate's the same holders over the
 * splice's funding output. Nothing a member builds is written by a case.
 */

describe('splices on a converted era (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	describe('SP1: the splice era', () => {
		it("an opening's splice sites are unchanged: checkCurrent, the opening's loader and the gate answer the opening as before", async () => {
			const channel = await openedChannel();
			const device = await channel.device(0, 5);
			await device.importConfirmed();
			// The splice era, the gate's successor (#2151 T5b4c).
			const opening = eras.spliceEra(device.store, channel.attempt);
			expect(opening?.kind).to.equal('opening');
			const parent: WalletSpliceParentView = {
				oldOutpoint: device.query.oldOutpoint,
				stateNumber: 0n,
				walletGeneration: 5
			};
			const ctx: WalletSpliceContext = {
				...device.query,
				...parent,
				attempt: Buffer.alloc(32, 0x7e),
				isInitiator: true,
				currentParent: (): WalletSpliceParentView => parent
			};
			expect(checkCurrent(device.store, ctx)).to.equal('initiator');
			const loaded = await loadWalletSpliceParent(
				device.wallet,
				device.store,
				ctx
			);
			expect(loaded.localOwner).to.equal('initiator');
			expect(
				display(loaded.parent.oldOutpoint.hash) +
					':' +
					loaded.parent.oldOutpoint.index
			).to.equal(
				display(device.query.oldOutpoint.hash) +
					':' +
					device.query.oldOutpoint.index
			);
		});

		it('spliceEra: an opening is answered as the gate answered it; a conversion era is answered; a held, a headless-held and a seed-mismatched one refuse, the mismatch passed with mismatch: false', async () => {
			const channel = await openedChannel();
			const device = await channel.device(0, 5);
			const opening = eras.spliceEra(device.store, channel.attempt);
			expect(opening?.kind).to.equal('opening');
			expect(opening?.attempt).to.equal(
				eras.openingEra(eras.storeRows(device.store), channel.attempt)?.attempt
			);
			for (const era of [await world(1, '0'), await world(2, '4')])
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const x = partsOf(rows, s.attempt);
					const read = (r: Rows, opts?: { mismatch?: boolean }): Outcome =>
						syncOutcome(() => {
							const e = eras.spliceEra(storeOf(r), s.channelId, opts);
							return e && [e.kind, (e as eras.ConversionEra).finalDigest];
						});
					expect(read(rows), s.name).to.deep.equal({
						value: ['conversion', x.record.finalDigest]
					});
					expect(
						read(
							edited(rows, eraKey(s.channelId), (h) => ({
								...h,
								reconciling: true
							}))
						),
						s.name + ' reconciling'
					).to.deep.equal(throws(T.held));
					for (const h of holdsOf(era, s))
						expect(read(h.rows), s.name + ' ' + h.name).to.deep.equal(
							throws(T.held)
						);
					const mismatched = {
						...rows,
						[mismatchKey(x.record.finalDigest)]: '{}'
					};
					expect(read(mismatched), s.name + ' mismatch').to.deep.equal(
						throws(T.mismatch)
					);
					expect(
						read(mismatched, { mismatch: false }),
						s.name + ' mismatch passed'
					).to.deep.equal({ value: ['conversion', x.record.finalDigest] });
				}
		});

		it("the adoption's check and adopt refuse with the held text on a reconciling conversion era and under each headless hold, while the retract runs", async () => {
			const era = await world(1, '0');
			const done = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'mined'
			});
			for (const [i, s] of era.seats.entries()) {
				const o = done.observations[i];
				const kept = rowsOf(s.store);
				const holds = [
					{
						name: 'reconciling',
						rows: edited(kept, eraKey(s.channelId), (h) => ({
							...h,
							reconciling: true
						}))
					},
					...holdsOf(era, s)
				];
				for (const h of holds) {
					restore(s.store, h.rows);
					expect(
						await outcome(() =>
							s.wallet.verifySpliceFunding(observed(o, 'verify'))
						),
						s.name + ' ' + h.name + ' check'
					).to.deep.equal(throws(T.held));
					expect(
						await outcome(() =>
							s.wallet.confirmSpliceFunding(observed(o, 'adopt'))
						),
						s.name + ' ' + h.name + ' adopt'
					).to.deep.equal(throws(T.held));
				}
				// No hold: adopted, then held again and retracted under it.
				restore(s.store, kept);
				await s.wallet.verifySpliceFunding(observed(o, 'verify'));
				await s.wallet.confirmSpliceFunding(observed(o, 'adopt'));
				const adopted = rowsOf(s.store);
				for (const h of holds) {
					restore(s.store, { ...h.rows, ...adoptedRows(adopted, kept) });
					expect(
						await outcome(() =>
							s.wallet.retractSpliceFunding(observed(o, 'reconcile'))
						),
						s.name + ' ' + h.name + ' retract'
					).to.deep.equal({ value: undefined });
					expect(
						headOf(rowsOf(s.store), era),
						s.name + ' ' + h.name + ' marked'
					).to.deep.include({
						outpoint: done.child[0].outpoint,
						reconciling: true
					});
				}
				restore(s.store, adopted);
			}
		});
	});
});

describe('SP2: splices at a seed of 0 (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("a splice out and a splice in through every member on both role worlds: an attempt abandoned first, each adopted at the era's own head, never era 0's, and a second splice over the child takes the head's path", async () => {
		const one = await world(1, '0');
		const record = recordAt(one.seats[0]);
		// An attempt abandoned before any authorization is retired.
		const gone = nextTag();
		for (const s of one.seats) {
			s.select = spliceOut(one)(s.me);
			const ctx = contextOf(s, record, 0n, undefined, gone);
			await s.wallet.proposeSplice(ctx);
			await s.wallet.abandonSplice(ctx);
			expect(
				syncOutcome(() => checkCurrent(s.store, ctx)),
				s.name
			).to.deep.equal(throws('This splice attempt was abandoned'));
		}
		const out = await spliceOf(one, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(one),
			stateNumber: 0n,
			parents: seedParents(one),
			until: 'adopted'
		});
		const child = out.child[0].outpoint;
		for (const [i, s] of one.seats.entries()) {
			const rows = rowsOf(s.store);
			const x = partsOf(rows, s.attempt);
			expect(out.contributions[i], s.name).to.equal(s.taker ? -1250n : 0n);
			expect(out.witnesses[i], s.name).to.deep.equal([]);
			const r = out.receipts[i];
			expect(r.stateNumber, s.name).to.equal('0');
			expect(r.priorDigest, s.name).to.equal(undefined);
			expect(r.parent.fundingTxid + ':' + r.parent.outputIndex).to.equal(
				record
			);
			// The issuances the splice plans over are the seed's, the taker's 10 out.
			const funded =
				BigInt(x.terms.firstCommitment.units![0].opener) +
				BigInt(x.terms.firstCommitment.units![0].acceptor);
			const described = out.descriptions[i] as {
				parentBalances: { issuances: { funding: bigint }[]; htlcs: unknown[] };
			};
			expect(
				described.parentBalances.issuances.map((b) => b.funding)
			).to.deep.equal([funded]);
			expect(described.parentBalances.htlcs).to.deep.equal([]);
			// Adopted at the era's own head, era 0's row never written.
			expect(headOf(rows, one), s.name).to.deep.include({
				outpoint: child,
				reconciling: false
			});
			expect(activeOf(rows, s.channelId), s.name).to.equal(undefined);
			expect(conversionOf(s).liveFunding(), s.name).to.equal(child);
			expect(
				liveFundings(s.store, s.channelId, enrolledEra(conversionOf(s))).live,
				s.name
			).to.deep.equal([child]);
		}
		// World 2: the giver brings its change coin in, the acceptor initiating.
		const two = await world(2, '0');
		const coin = await changeCoin(two);
		const into = await spliceOf(two, {
			tag: nextTag(),
			initiator: 1,
			select: spliceIn(two, BigInt(coin.amount)),
			stateNumber: 0n,
			parents: seedParents(two),
			until: 'adopted'
		});
		for (const [i, s] of two.seats.entries()) {
			expect(out.witnesses.length).to.equal(2);
			expect(into.witnesses[i].length, s.name).to.equal(s.taker ? 0 : 1);
			const inv = readSpliceRecord<{
				balances: { initiator: string; acceptor: string }[];
			}>(s.store, spliceKey(into.ctx[i].attempt) + 'inventory');
			const x = partsOf(rowsOf(s.store), s.attempt);
			const u = x.terms.firstCommitment.units![0];
			expect(
				BigInt(inv.balances[0].initiator) + BigInt(inv.balances[0].acceptor),
				s.name
			).to.equal(BigInt(u.opener) + BigInt(u.acceptor) + BigInt(coin.amount));
			expect(headOf(rowsOf(s.store), two)?.outpoint, s.name).to.equal(
				into.child[0].outpoint
			);
		}
		expect(
			(await giver(two).p.s.wallet.stores.assets.listAssets()).find(
				(r) =>
					r.anchorOutPoint === coin.anchorOutPoint && r.assetId === coin.assetId
			)?.spent,
			'the change coin spent'
		).to.equal(true);
		// The head's path: a second splice of world 2 at state 0 over the child.
		const again = await spliceOf(two, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(two, 5n),
			stateNumber: 0n,
			parents: into.child,
			until: 'adopted'
		});
		for (const [i, s] of two.seats.entries()) {
			const r = again.receipts[i];
			expect(
				r.parent.fundingTxid + ':' + r.parent.outputIndex,
				s.name
			).to.equal(into.child[0].outpoint);
			expect(headOf(rowsOf(s.store), two)?.outpoint, s.name).to.equal(
				again.child[0].outpoint
			);
			expect(activeOf(rowsOf(s.store), s.channelId), s.name).to.equal(
				undefined
			);
		}
	});

	it("the retract marks the era's head reconciling and keeps it, and the next round, checkCurrent and liveFunding()'s readers refuse", async () => {
		const era = await world(1, '0');
		const done = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 0n,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = done.child[0].outpoint;
		const f = childFunding(era, done);
		for (const [i, s] of era.seats.entries()) {
			await s.wallet.retractSpliceFunding(
				observed(done.observations[i], 'reconcile')
			);
			const rows = rowsOf(s.store);
			expect(headOf(rows, era), s.name).to.deep.include({
				outpoint: child,
				reconciling: true
			});
			expect(activeOf(rows, s.channelId), s.name).to.equal(undefined);
			expect(
				syncOutcome(() =>
					s.wallet.checkAssetUpdate(
						eraRound(s, f, {
							state: 1n,
							digest: sha('retracted 1'),
							priorDigest: sha('retracted 0'),
							changes: () => [],
							htlcs: () => []
						})
					)
				),
				s.name + ' round'
			).to.deep.equal(throws(T.held));
			expect(
				syncOutcome(() =>
					checkCurrent(s.store, contextOf(s, child, 0n, undefined, 0xee))
				),
				s.name + ' checkCurrent'
			).to.deep.equal(throws(T.adopted));
			expect(
				syncOutcome(() =>
					liveFundings(s.store, s.channelId, enrolledEra(conversionOf(s)))
				),
				s.name + ' liveFundings'
			).to.deep.equal(throws(T.held));
			// liveFunding() still names the child: the funding the head holds.
			expect(conversionOf(s).liveFunding(), s.name).to.equal(child);
		}
	});

	it('after the retract, with the splice mined again in another block, a reconcile at each seat answers and leaves what the retract quarantined out, its files at the block that left (#240)', async () => {
		const era = await world(1, '0');
		const done = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 0n,
			parents: seedParents(era),
			until: 'adopted'
		});
		const msg = proof.decodeTx(done.candidate.toBuffer());
		era.x.env.chain.reorgOut(msg);
		for (const [i, s] of era.seats.entries())
			await s.wallet.retractSpliceFunding(
				observed(done.observations[i], 'reconcile')
			);
		const again = await era.x.env.chain.waitForConfirmation(msg, 1);
		expect(again.height, 'mined again later').to.be.above(done.block!.height);
		let owned = 0;
		for (const s of era.seats) {
			const suspended = s.p.suspended.at(-1)!;
			expect(suspended, s.name).to.have.length.above(0);
			owned += suspended.filter((r) => !r.watchOnly).length;
			const before = await s.p.s.wallet.stores.assets.listAssets();
			expect(
				await outcome(() => freighterOf(s.p).reconcile()),
				s.name
			).to.deep.equal({ value: [] });
			expect(
				await s.p.s.wallet.stores.assets.listAssets(),
				s.name
			).to.deep.equal(before);
			for (const r of suspended) {
				const now = before.find(
					(x) =>
						x.assetId === r.assetId &&
						x.scriptKey === r.scriptKey &&
						x.anchorOutPoint === r.anchorOutPoint
				)!;
				expect(now.spentExternally, s.name).to.equal(true);
				const tip = proof.fileLastProof(
					proof.decodeFile(
						(await s.p.s.wallet.stores.proofs.getProofFile(
							r.assetId,
							r.scriptKey,
							r.anchorOutPoint
						))!
					)
				);
				expect(display(proof.blockHash(tip.blockHeader)), s.name).to.equal(
					done.block!.hash
				);
			}
		}
		expect(owned, "the taker's own output among them").to.be.above(0);
	});

	it("loadConversionSpliceParent's nine checks, each with a store or wallet that fails it, and its answer in the channel opener's frame", async () => {
		const zero = await world(1, '0');
		const four = await world(2, '4');
		for (const era of [zero, four])
			for (const s of era.seats) {
				const rows = rowsOf(s.store);
				const x = partsOf(rows, s.attempt);
				const record = x.outpoint;
				const wallet = s.p.s.wallet;
				const load = (
					r: Rows = rows,
					q = queryOf(s, record, era.N),
					w = wallet
				): Promise<Outcome> =>
					outcome(() => loadConversionSpliceParent(w, storeOf(r), q));
				const name = s.name;
				const era2 = conversionOf(s);
				const pair2 = era2.participants()!;
				// 9. The answer, in the channel opener's frame.
				const good = await loadConversionSpliceParent(
					wallet,
					s.store,
					queryOf(s, record, era.N)
				);
				expect(hex(good.parent.initiatorKey), name).to.equal(pair2[0].jointKey);
				expect(hex(good.parent.acceptorKey), name).to.equal(pair2[1].jointKey);
				expect(
					good.parent.balances.map((b) => [
						hex(b.assetId),
						b.initiator,
						b.acceptor
					]),
					name
				).to.deep.equal([
					[
						x.assetId,
						BigInt(pair2[0].assets[0].units),
						BigInt(pair2[1].assets[0].units)
					]
				]);
				expect(good.localOwner, name).to.equal(era2.local()!.owner);
				expect(good.groupKey && hex(good.groupKey), name).to.equal(
					pair2[0].group
				);
				expect(good.minimumDepth, name).to.equal(x.depth);
				expect(good.parentFunding, name).to.deep.equal({
					fundingIndex: x.final.fundingIndex,
					minimumDepth: x.depth,
					transaction: x.final.transaction,
					root: x.final.root,
					proofs: x.final.proofs,
					proofDigest: x.final.proofDigest
				});
				const proxy = <V extends object>(
					v: V,
					over: Record<string, unknown>
				): V =>
					new Proxy(v, {
						get: (t, k) => (k in over ? over[k as string] : Reflect.get(t, k))
					});
				const failing: [string, () => Promise<Outcome>, string][] = [
					// 1. Regtest, the era, the state.
					[
						'not regtest',
						(): Promise<Outcome> =>
							load(rows, undefined, proxy(wallet, { network: 'testnet' })),
						T.regtest
					],
					[
						'no conversion era',
						(): Promise<Outcome> => load(without(rows, eraKey(s.channelId))),
						T.noEvidence
					],
					...(era.N > 0n
						? [
								[
									'below the seed',
									(): Promise<Outcome> =>
										load(rows, queryOf(s, record, era.N - 1n)),
									T.regtest
								] as [string, () => Promise<Outcome>, string]
							]
						: []),
					// 2. The plan and its keys.
					[
						'no plan',
						(): Promise<Outcome> =>
							load(without(rows, attemptKey(s.attempt) + '/local')),
						T.plan
					],
					[
						'another peer',
						(): Promise<Outcome> =>
							load(rows, {
								...queryOf(s, record, era.N),
								peer: '02' + 'ab'.repeat(32)
							}),
						T.plan
					],
					[
						'another payout',
						(): Promise<Outcome> =>
							load(planned(rows, s, (p) => ({ ...p, payout: p.joint }))),
						T.consent
					],
					[
						'another joint key in the pair',
						(): Promise<Outcome> =>
							load(
								pairedOf(rows, s, (p) => ({
									...p,
									jointKey: hex(pub(9).subarray(1))
								}))
							),
						T.consent
					],
					[
						'a joint key not held',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								proxy(wallet, {
									keys: proxy(wallet.keys, { isLocalKey: async () => false })
								})
							),
						T.consent
					],
					// 3. The conversion's consent.
					[
						'no consent',
						(): Promise<Outcome> =>
							load(without(rows, partOf(s.attempt, 'consent'))),
						T.consent
					],
					[
						'another consent',
						(): Promise<Outcome> =>
							load({
								...rows,
								[partOf(s.attempt, 'consent')]: bytes(Buffer.alloc(64, 1))
							}),
						T.consent
					],
					// 4. `final`.
					[
						'another outpoint',
						(): Promise<Outcome> =>
							load(
								rows,
								queryOf(
									s,
									x.tx.getId() + ':' + (x.final.fundingIndex + 1),
									era.N
								)
							),
						T.outpoint
					],
					[
						'no depth',
						(): Promise<Outcome> =>
							load(boundOf(rows, s, (b) => ({ ...b, minimumDepth: 0 }))),
						T.outpoint
					],
					// 5. The bundle's attempt.
					[
						'another bundle',
						(): Promise<Outcome> => load(rebundled(rows, s)),
						T.proofs
					],
					// 6. The joint rows.
					[
						'no joint row',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, () => [])
							),
						T.inventory
					],
					[
						'a joint row spent',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, (r) =>
									r.map((a) =>
										a.anchorOutPoint === record
											? { ...a, spentExternally: true }
											: a
									)
								)
							),
						T.rows
					],
					[
						'a joint row of another amount',
						(): Promise<Outcome> =>
							load(
								rows,
								undefined,
								withAssets(wallet, (r) =>
									r.map((a) =>
										a.anchorOutPoint === record ? { ...a, amount: '1' } : a
									)
								)
							),
						T.confirmed
					],
					// 7. The seed's exits.
					[
						'exits of another receipt',
						(): Promise<Outcome> =>
							load(
								receipted(rows, s, (b) => ({
									...b,
									localProofs: b.remoteProofs
								}))
							),
						T.payout
					],
					[
						'a leaf of another receipt',
						(): Promise<Outcome> =>
							load(
								receipted(rows, s, (b) => ({
									...b,
									localRecovery: {
										...b.localRecovery,
										toLocal: b.localRecovery.toRemote
									}
								}))
							),
						T.payout
					],
					// 8. Confirmed and unspent.
					[
						'too shallow',
						(): Promise<Outcome> =>
							withChain(s, { tip: era.x.block.height }, () => load()),
						T.depth
					],
					[
						'spent',
						(): Promise<Outcome> =>
							withChain(s, { unspent: false }, () => load()),
						T.spent
					]
				];
				for (const [what, run, text] of failing)
					expect(await run(), name + ' ' + what).to.deep.equal(throws(text));
			}
	});

	it("the loader's exit check of the other side's output: a stored seed exit whose output for this side on the peer's commitment is not this side's plain payout key is refused, at a seed of 0 and of 4", async () => {
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			// The taker, which holds units at the seed in world 1.
			const bad = taker(era);
			await corruptSeed(era, bad, N, '02' + hex(pub(9).subarray(1)));
			expect(
				await outcome(() =>
					loadConversionSpliceParent(
						bad.p.s.wallet,
						bad.store,
						queryOf(bad, recordAt(bad), era.N)
					)
				),
				era.name
			).to.deep.equal(throws(T.exit));
		}
	});

	it("the delayed-key check at the state 0 exit members: a stored seed exit whose to_local script key is not the delayed payout at the seed's N is refused at sign, verify and retain, before any share", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '0');
			const bad = era.seats[0];
			await corruptSeed(era, bad, '1');
			const tag = nextTag();
			const prepared = await spliceOf(era, {
				tag,
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 0n,
				parents: seedParents(era),
				until: 'prepared'
			});
			const ctx = prepared.ctx[0],
				views = prepared.views[0];
			const exact = {
				parent: seedParent(era, bad).exact,
				candidate: seedParent(era, bad).exact
			};
			expect(
				await outcome(() => bad.wallet.signSpliceExits(ctx, views)),
				era.name + ' sign'
			).to.deep.equal(throws(T.exit));
			expect(
				await outcome(() =>
					bad.wallet.verifySpliceExits(ctx, views, [
						Buffer.alloc(1),
						Buffer.alloc(1)
					])
				),
				era.name + ' verify'
			).to.deep.equal(throws(T.exit));
			expect(
				await outcome(() => bad.wallet.retainSpliceExits(ctx, views, exact)),
				era.name + ' retain'
			).to.deep.equal(throws(T.exit));
			expect(sharesOf(bad, tag), era.name).to.deep.equal([]);
			// The other seat, its own seed member sound, signs.
			expect(
				(
					await era.seats[1].wallet.signSpliceExits(
						prepared.ctx[1],
						prepared.views[1]
					)
				).length
			).to.be.above(0);
		}
	});
});

describe('SP3: splices at a seed of 4 (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("the seed view by section 2's table, a context at 3 refused, and a splice out through every member on both role worlds: no HTLC signatures for the seed member while the candidate's HTLC shares are present, the receipt keeping the seed digest it bound and the member as its parent, in base64 and hex as each keeps it", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const record = recordAt(era.seats[0]);
			for (const s of era.seats) {
				const ctx = contextOf(s, record, 4n, prior, 0xef);
				const seed = loadSecuredSpliceInventory(s.store, ctx);
				expect(copyJson(seed), s.name + ' seed view').to.deep.equal(
					seedViewOf(s)
				);
				for (const absent of [
					'localTemplateTxid',
					'remoteTemplateTxid',
					'localHtlcSignatures',
					'remoteHtlcSignatures'
				])
					expect(absent in seed, s.name + ' ' + absent).to.equal(false);
				expect(seed.fundingProofs, s.name).to.equal(
					partsOf(rowsOf(s.store), s.attempt).final.proofs
				);
				expect(
					syncOutcome(() =>
						checkCurrent(s.store, contextOf(s, record, 3n, prior, 0xef))
					),
					s.name + ' at 3'
				).to.deep.equal(throws(T.state));
				expect(
					syncOutcome(() => checkCurrent(s.store, ctx)),
					s.name + ' at 4'
				).to.deep.equal({ value: s.me === 0 ? 'initiator' : 'acceptor' });
			}
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			expect(out.htlcShares?.length, era.name).to.equal(2);
			for (const [i, s] of era.seats.entries()) {
				const answered = JSON.parse(
					JSON.stringify(out.exits[i])
				) as (typeof out.exits)[number];
				for (const side of ['local', 'remote'] as const) {
					expect(
						'htlcSignatures' in answered.parent[side],
						s.name + ' parent ' + side
					).to.equal(false);
					expect(out.exits[i].parent[side].htlcSignatures).to.equal(undefined);
					expect(
						answered.candidate[side].htlcSignatures,
						s.name + ' candidate ' + side
					).to.match(/^([0-9a-f]{2})+$/);
				}
				const r = out.receipts[i];
				expect(r.priorDigest, s.name).to.equal(hex(prior));
				expect(r.stateNumber, s.name).to.equal('4');
				expect(copyJson(r.parent), s.name + ' parent').to.deep.equal(
					memberOf(s)
				);
				expect(r.parent.fundingProofs, s.name).to.equal(
					memberOf(s).fundingProofs
				);
				expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(
					out.child[0].outpoint
				);
				expect(activeOf(rowsOf(s.store), s.channelId), s.name).to.equal(
					undefined
				);
			}
		}
	});

	it("the seed's templates are rebuilt from the splice's own parent views: a parent view of another to_local tree, its delay changed, is refused by the rebuild before any share", async () => {
		const era = await world(2, '4');
		const tag = nextTag();
		const prepared = await spliceOf(era, {
			tag,
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: seedDigest(era),
			parents: seedParents(era),
			until: 'prepared'
		});
		for (const [i, s] of era.seats.entries()) {
			const v = prepared.views[i];
			for (const side of ['local', 'remote'] as const) {
				const h = v.parent[side] as UpdateHolder;
				const tx = Transaction.fromHex(h.tx.toHex());
				tx.outs[h.outputMap.toLocal!].script =
					openingScripts().buildTaprootToLocalOutput(
						h.keys.revocationPubkey,
						h.keys.localDelayedPubkey,
						13,
						undefined,
						'final'
					).output;
				const changed: WalletSpliceExitViews = {
					...v,
					parent: { ...v.parent, [side]: { ...h, tx, toSelfDelay: 13 } }
				};
				expect(
					await outcome(() =>
						s.wallet.signSpliceExits(prepared.ctx[i], changed)
					),
					s.name + ' ' + side
				).to.deep.equal(throws(T.keys));
			}
			expect(sharesOf(s, tag), s.name).to.deep.equal([]);
		}
	});

	it("the delayed-key check at the live exit members: a stored seed exit whose to_local script key is not the delayed payout at N = 4, under the parent view's revocation key, is refused at the exits, the HTLC signatures, the verify and the retain, before any share", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const bad = era.seats[1];
			await corruptSeed(era, bad, '5');
			const tag = nextTag();
			const prepared = await spliceOf(era, {
				tag,
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: seedDigest(era),
				parents: seedParents(era),
				until: 'prepared'
			});
			const ctx = prepared.ctx[1],
				views = prepared.views[1];
			const shares: [Buffer, Buffer] = [Buffer.alloc(1), Buffer.alloc(1)];
			const exact = {
				parent: seedParent(era, bad).exact,
				candidate: seedParent(era, bad).exact
			};
			for (const [what, run] of [
				[
					'exits',
					(): Promise<unknown> => bad.wallet.signSpliceExits(ctx, views)
				],
				[
					'HTLC signatures',
					(): Promise<unknown> =>
						bad.wallet.signSpliceExitHtlcs(
							ctx,
							views,
							shares,
							htlcSigner(1, prepared.candidate.getId() + ':' + prepared.index)
						)
				],
				[
					'verify',
					(): Promise<unknown> =>
						bad.wallet.verifySpliceExits(ctx, views, shares, shares)
				],
				[
					'retain',
					(): Promise<unknown> =>
						bad.wallet.retainSpliceExits(ctx, views, exact)
				]
			] as const)
				expect(await outcome(run), era.name + ' ' + what).to.deep.equal(
					throws(T.exit)
				);
			expect(sharesOf(bad, tag), era.name).to.deep.equal([]);
			expect(
				(
					await era.seats[0].wallet.signSpliceExits(
						prepared.ctx[0],
						prepared.views[0]
					)
				).length
			).to.be.above(0);
		}
	});
});

describe('SP4: splices above the seed with no era head, and after an in-era child (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("above the seed the loader reads the seed's own funding and the round's secured receipt is the overlay and the parent, at a seed of 0 and of 4", async () => {
		for (const [w, N] of [
			[1, '0'],
			[2, '4']
		] as const) {
			const era = await world(w, N);
			const f = recordFunding(era);
			const paid = await paidRounds(era, f, era.name);
			const out = await spliceOf(era, {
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
			for (const [i, s] of era.seats.entries()) {
				const secured = loadWalletUpdateReceipt(
					s.store,
					s.channelId,
					hex(paid.digest),
					String(paid.state),
					f.outpoint
				);
				const b = secured.ledger.balances[0];
				const mine = BigInt(b.local),
					theirs = BigInt(b.peer);
				const initiator = s.me === 0;
				const described = out.descriptions[i] as {
					parentBalances: {
						issuances: { initiator: bigint; acceptor: bigint }[];
					};
				};
				expect(described.parentBalances.issuances, s.name).to.deep.equal([
					{
						assetId: hex(issuanceOf(era)),
						funding: mine + theirs,
						initiator: initiator ? mine : theirs,
						acceptor: initiator ? theirs : mine
					}
				]);
				// The round moved A's 70 units to the giver: never the seed's split.
				const seed = seedViewOf(s).ledger as { balances: { local: string }[] };
				expect(String(mine), s.name).to.not.equal(seed.balances[0].local);
				const r = out.receipts[i];
				expect(r.stateNumber, s.name).to.equal(String(paid.state));
				expect(r.priorDigest, s.name).to.equal(hex(paid.digest));
				expect(r.parent.localCommitment, s.name).to.equal(
					secured.localCommitment
				);
				expect(r.parent.localProofs, s.name).to.equal(secured.localProofs);
			}
		}
	});

	it("after an adopted in-era child at a seed of 4, the next splice at the seed takes the head's path, its parent the child's replacement receipt under the seed digest", async () => {
		const era = await world(2, '4');
		const prior = seedDigest(era)!;
		const first = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: prior,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = first.child[0].outpoint;
		for (const s of era.seats) {
			const ctx = contextOf(s, child, 4n, prior, 0xed);
			const replacement = loadSecuredSpliceInventory(s.store, ctx);
			expect(replacement.outpoint, s.name).to.equal(child);
			expect(replacement.localTemplateTxid, s.name).to.be.a('string');
			// The record funding is no longer the parent.
			expect(
				syncOutcome(() =>
					checkCurrent(s.store, contextOf(s, recordAt(s), 4n, prior, 0xed))
				),
				s.name
			).to.deep.equal(throws(T.adopted));
		}
		const second = await spliceOf(era, {
			tag: nextTag(),
			initiator: 1,
			select: spliceOut(era, 3n),
			stateNumber: 4n,
			priorDigest: prior,
			parents: first.child,
			until: 'adopted'
		});
		for (const [i, s] of era.seats.entries()) {
			const r = second.receipts[i];
			expect(
				r.parent.fundingTxid + ':' + r.parent.outputIndex,
				s.name
			).to.equal(child);
			expect(r.priorDigest, s.name).to.equal(hex(prior));
			expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(
				second.child[0].outpoint
			);
		}
	});
});

describe('SP5: the seed digest a splice binds (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it('a splice at the seed, then the first round: a matching digest passes and writes no row', async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			await runEraRound(
				era,
				childFunding(era, out),
				feeRound(5n, sha(era.name + ' 5'), prior)
			);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				expect(
					rowsOf(s.store)[mismatchKey(x.record.finalDigest)],
					s.name
				).to.equal(undefined);
				expect(s.errors, s.name).to.deep.equal([]);
			}
		}
	});

	it('a seed splice that bound another digest: the first round writes the row, reports it once and refuses, the splice still pending; the splice is still locked and adopted; then a splice at and above the seed refuses with the mismatch', async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const other = sha(era.name + ' another seed');
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: other,
				parents: seedParents(era),
				until: 'signed'
			});
			const fundings = [recordFunding(era), childFunding(era, out)];
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const round = roundOver(
					s,
					fundings,
					feeRound(5n, sha(era.name + ' 5'), prior)
				);
				expect(
					syncOutcome(() => s.wallet.checkAssetUpdate(round)),
					s.name
				).to.deep.equal(throws(T.mismatch));
				expect(
					JSON.parse(rowsOf(s.store)[mismatchKey(x.record.finalDigest)]),
					s.name
				).to.deep.equal({
					version: 1,
					channelId: s.channelId,
					finalDigest: x.record.finalDigest,
					engine: hex(prior),
					host: hex(other)
				});
				expect(
					syncOutcome(() => s.wallet.checkAssetUpdate(round)),
					s.name + ' again'
				).to.deep.equal(throws(T.mismatch));
				expect(
					s.errors.map((e) => (e as Error).message),
					s.name + ' once'
				).to.deep.equal([T.mismatch]);
			}
			// The splice is on chain: it is still locked and adopted.
			await mineOf(era, out);
			await adoptOf(era, out);
			const child = out.child[0].outpoint;
			for (const s of era.seats) {
				expect(headOf(rowsOf(s.store), era)?.outpoint, s.name).to.equal(child);
				for (const [what, ctx] of [
					['at the seed', contextOf(s, child, 4n, other, 0xec)],
					['above the seed', contextOf(s, child, 5n, sha('5'), 0xec)]
				] as const)
					expect(
						syncOutcome(() => checkCurrent(s.store, ctx)),
						s.name + ' ' + what
					).to.deep.equal(throws(T.mismatch));
				s.select = spliceOut(era)(s.me);
				expect(
					await outcome(() =>
						s.wallet.proposeSplice(contextOf(s, child, 4n, other, 0xeb))
					),
					s.name + ' propose'
				).to.deep.equal(throws(T.mismatch));
			}
		}
	});

	it("on asset, plain, asset with era 2's seed at era 0's top height, an era 0 splice receipt at that N bound era 0's own digest: the first round's compare passes over it and writes no row, and the same receipt walked to era 2's record funding refuses", async () => {
		const apa = await apaWorld();
		const era = apa.era;
		const prior = seedDigest(era)!;
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			const opening = apa.opening[s.me];
			const receipt = (parent: string): Rows =>
				eraZeroReceipt(s, era, rows, parent);
			const of = (r: Rows): Outcome => {
				const c = copyOf(s, r);
				return syncOutcome(() =>
					c.wallet.checkAssetUpdate(
						eraRound(
							c,
							recordFunding(era),
							feeRound(era.N + 1n, sha('apa 5'), prior)
						)
					)
				);
			};
			const zero = { ...rows, ...receipt(opening) };
			expect(of(zero), s.name + ' era 0').to.deep.equal({ value: undefined });
			const two = { ...rows, ...receipt(recordAt(s)) };
			expect(of(two), s.name + ' era 2').to.deep.equal(throws(T.mismatch));
		}
	});
});

describe('SP7: asset, plain, asset (#2151 T5b4b)', function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});

	it("era 2 splices through every member and adopts at its own head, and era 0's head and every row of eras 0 and 1 stay as they were, byte for byte", async () => {
		const { era, planted } = await apaWorld();
		const before = era.seats.map((s) => rowsOf(s.store));
		for (const s of era.seats) {
			const e = eras.spliceEra(s.store, s.channelId) as eras.ConversionEra;
			expect([e.kind, e.index], s.name).to.deep.equal(['conversion', 2]);
		}
		const out = await spliceOf(era, {
			tag: nextTag(),
			initiator: 0,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: seedDigest(era),
			parents: seedParents(era),
			until: 'adopted'
		});
		for (const [i, s] of era.seats.entries()) {
			const rows = rowsOf(s.store);
			expect(headOf(rows, era)?.outpoint, s.name).to.equal(
				out.child[0].outpoint
			);
			for (const [key, value] of Object.entries(planted[i]))
				if (key !== eraKey(s.channelId))
					expect(rows[key], s.name + ' ' + key).to.equal(value);
			for (const [key, value] of Object.entries(before[i]))
				if (key.startsWith('dual-opening/'))
					expect(rows[key], s.name + ' ' + key).to.equal(value);
		}
	});

	it("an era 0 splice of the same channel never adopts into era 2: the candidate's receipts walk to the opening, not the current era", async () => {
		const { era, opening } = await apaWorld();
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			const zero = copyOf(s, {
				...rows,
				...eraZeroReceipt(s, era, rows, opening[s.me])
			});
			const o = {
				channelId: s.channelId,
				finalDigest: 'e5'.repeat(32),
				fundingTxid: 'e8'.repeat(32),
				fundingOutputIndex: 0,
				blockHash: era.x.block.hash,
				blockHeight: era.x.block.height
			};
			for (const [mode, run] of [
				[
					'verify',
					(): Promise<void> =>
						zero.wallet.verifySpliceFunding(observed(o, 'verify'))
				],
				[
					'adopt',
					(): Promise<void> =>
						zero.wallet.confirmSpliceFunding(observed(o, 'adopt'))
				]
			] as const)
				expect(await outcome(run), s.name + ' ' + mode).to.deep.equal(
					throws(T.noAdmission)
				);
		}
	});

	it("a splice of another conversion era of the channel never adopts into the current one: the candidate's receipts walk to a conversion era whose final digest is not the current era's", async () => {
		const era = await world(1, '4');
		const other = await world(2, '0');
		for (const s of era.seats) {
			const rows = rowsOf(s.store);
			// Another conversion to an asset of this channel, live and with
			// its own funding: world 2's record and parts, relabelled.
			const o = other.seats[s.me];
			const from = rowsOf(o.store);
			const planted: Rows = {};
			for (const [key, value] of Object.entries(from))
				if (key === attemptKey(o.attempt))
					planted[key] = JSON.stringify({
						...(JSON.parse(value) as Record<string, unknown>),
						channelId: s.channelId
					});
				else if (key.startsWith(attemptKey(o.attempt) + '/'))
					planted[key] = value;
			const y = partsOf(from, o.attempt);
			const copy = copyOf(s, {
				...rows,
				...planted,
				...eraZeroReceipt(s, era, rows, y.outpoint)
			});
			const walked = eras.claimEra(
				eras.storeRows(copy.store),
				eras.storeKeys(copy.store),
				s.channelId,
				'e8'.repeat(32) + ':0'
			);
			expect(
				walked?.kind === 'conversion' ? walked.finalDigest : walked?.kind,
				s.name + ' walked'
			).to.equal(y.record.finalDigest);
			const obs = {
				channelId: s.channelId,
				finalDigest: 'e5'.repeat(32),
				fundingTxid: 'e8'.repeat(32),
				fundingOutputIndex: 0,
				blockHash: era.x.block.hash,
				blockHeight: era.x.block.height
			};
			for (const [mode, run] of [
				[
					'verify',
					(): Promise<void> =>
						copy.wallet.verifySpliceFunding(observed(obs, 'verify'))
				],
				[
					'adopt',
					(): Promise<void> =>
						copy.wallet.confirmSpliceFunding(observed(obs, 'adopt'))
				]
			] as const)
				expect(await outcome(run), s.name + ' ' + mode).to.deep.equal(
					throws(T.noAdmission)
				);
		}
	});
});

describe("the engine's seed member and seed context (#2151 T5b4b, E17 and E18, 0.47.0 and 0.47.4)", function () {
	this.timeout(600000);
	before(function () {
		if (!revocable() || !internals()?.children || !internals()?.head)
			return this.skip();
	});

	it("E17's member: in the four role rows at N = 0 and N = 4, the record writer's member (SQL:5799-5803) is an asset exit branch the engine validates, with every field of IAssetSpliceExitBranch", async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const)
			for (const w of [1, 2] as const) {
				const era = await world(w, N);
				for (const s of era.seats) {
					const member = memberOf(s);
					engine.children!.validateAssetExitBranch(copyJson(member));
					expect(Object.keys(member).sort(), s.name).to.deep.equal([
						'funding',
						'fundingProofs',
						'fundingRoot',
						'fundingTxid',
						'localCommitment',
						'localProofs',
						'localRecovery',
						'minimumDepth',
						'outputIndex',
						'remoteCommitment',
						'remoteProofs',
						'remoteRecovery'
					]);
				}
			}
	});

	it("E17: in the four role rows at N = 0 and N = 4, the parent branch each path retains is the record writer's member field for field, the seed view is the member by section 2's table, and the loader's outpoint, root, depth, exits' proofs and leaves are the member's", async () => {
		const engine = internals()!;
		let rows = 0;
		for (const N of ['0', '4'] as const)
			for (const w of [1, 2] as const) {
				const era = await world(w, N);
				const prior = seedDigest(era);
				const record = recordAt(era.seats[0]);
				for (const s of era.seats) {
					const member = memberOf(s);
					// The member as the engine validates a branch of its own.
					engine.children!.validateAssetExitBranch(copyJson(member));
					// (c) The loader, through SG.
					const ctx = contextOf(s, record, era.N, prior, 0xea);
					const origin = await loadWalletSpliceParent(
						s.p.s.wallet,
						s.store,
						ctx
					);
					const p = origin.parent;
					expect(
						display(p.oldOutpoint.hash) + ':' + p.oldOutpoint.index,
						s.name
					).to.equal(member.fundingTxid + ':' + member.outputIndex);
					expect(hex(p.oldFundingRoot), s.name).to.equal(member.fundingRoot);
					expect(origin.minimumDepth, s.name).to.equal(member.minimumDepth);
					for (const side of ['local', 'remote'] as const) {
						const exit = origin.parentExits[side];
						const recovery =
							side === 'local' ? member.localRecovery : member.remoteRecovery;
						expect(exit.proofs, s.name + ' ' + side).to.equal(
							side === 'local' ? member.localProofs : member.remoteProofs
						);
						expect(copyJson(exit.toLocal ?? null)).to.deep.equal(
							recovery.toLocal
						);
						expect(copyJson(exit.toRemote ?? null)).to.deep.equal(
							recovery.toRemote
						);
					}
					// (b) The seed view at N >= 1.
					if (era.N > 0n)
						expect(
							copyJson(loadSecuredSpliceInventory(s.store, ctx)),
							s.name
						).to.deep.equal({
							...seedViewOf(s),
							fundingProofs: Buffer.from(member.fundingProofs, 'hex').toString(
								'base64'
							)
						});
				}
				// (a) Each path's retained parent branch.
				const out = await spliceOf(era, {
					tag: nextTag(),
					initiator: w - 1,
					select: spliceOut(era),
					stateNumber: era.N,
					priorDigest: prior,
					parents: seedParents(era),
					until: 'retained'
				});
				for (const [i, s] of era.seats.entries()) {
					expect(
						copyJson(out.receipts[i].parent),
						`${s.name} retained parent`
					).to.deep.equal(memberOf(s));
					engine.children!.validateAssetExitBranch(
						copyJson(out.receipts[i].parent)
					);
					rows++;
				}
			}
		expect(rows).to.equal(8);
	});

	it("E18's engine half: assetSpliceUpdateHead over a stub with one asset record names committed at N, and spliceBoundDigest binds none at 0 and the seed digest at 4", async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const digest = hex(
					seedDigest(era) ??
						engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
				);
				const record = {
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
						members: [memberOf(s)],
						feerate: x.b.feeratePerKw,
						nextLocalId: String(IDS[0]),
						nextPeerId: String(IDS[1]),
						htlcs: [],
						digest
					}
				};
				const store = {
					loadFinalOpening: (): object => ({ isInitiator: s.me === 0 }),
					canSpliceDualFundedAssets: true,
					loadFinalChannelTypeRecords: (id: string): unknown[] =>
						id === s.channelId ? [record] : [],
					readAssetSpliceJournal: (): { records: unknown[] } => ({
						records: []
					})
				};
				const head = engine.head!.assetSpliceUpdateHead(store, s.channelId);
				expect(head.committed?.height, s.name).to.equal(N);
				expect(head.committed?.digest, s.name).to.equal(digest);
				const history = engine.seed!.assetUpdateHistory(store, s.channelId);
				const binds = engine.seed!.spliceBoundDigest(
					history.seedHeight,
					head.committed
				);
				expect(binds, s.name).to.equal(N === '0' ? undefined : digest);
			}
		}
	});

	it('E18: checkCurrent and the seed loaders accept exactly what the engine binds, none at 0 and the seed digest at 4, and refuse 0 with a prior, 4 without one, and a context at 3 on an era seeded at 4', async () => {
		const engine = internals()!;
		for (const N of ['0', '4'] as const) {
			const era = await world(1, N);
			for (const s of era.seats) {
				const x = partsOf(rowsOf(s.store), s.attempt);
				const digest = hex(
					seedDigest(era) ??
						engineSeedDigest(rowsOf(s.store), s.attempt, s.channelId, IDS)
				);
				const record = {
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
						members: [memberOf(s)],
						feerate: x.b.feeratePerKw,
						nextLocalId: String(IDS[0]),
						nextPeerId: String(IDS[1]),
						htlcs: [],
						digest
					}
				};
				const store = {
					loadFinalOpening: (): object => ({ isInitiator: s.me === 0 }),
					canSpliceDualFundedAssets: true,
					loadFinalChannelTypeRecords: (id: string): unknown[] =>
						id === s.channelId ? [record] : [],
					readAssetSpliceJournal: (): { records: unknown[] } => ({
						records: []
					})
				};
				const head = engine.head!.assetSpliceUpdateHead(store, s.channelId);
				expect(head.committed?.height, s.name).to.equal(N);
				expect(head.committed?.digest, s.name).to.equal(digest);
				const history = engine.seed!.assetUpdateHistory(store, s.channelId);
				const binds = engine.seed!.spliceBoundDigest(
					history.seedHeight,
					head.committed
				);
				expect(binds, s.name).to.equal(N === '0' ? undefined : digest);
				const record0 = recordAt(s);
				const at = (state: bigint, prior?: string): Outcome =>
					syncOutcome(() =>
						checkCurrent(
							s.store,
							contextOf(
								s,
								record0,
								state,
								prior ? unhex(prior) : undefined,
								0xe9
							)
						)
					);
				expect(at(BigInt(N), binds), s.name + ' bound').to.deep.equal({
					value: s.me === 0 ? 'initiator' : 'acceptor'
				});
				if (N === '0')
					expect(at(0n, digest), s.name + ' 0 with a prior').to.deep.equal(
						throws(T.state)
					);
				else {
					expect(
						copyJson(
							loadSecuredSpliceInventory(
								s.store,
								contextOf(s, record0, 4n, unhex(binds!), 0xe9)
							)
						).outpoint,
						s.name
					).to.equal(record0);
					expect(at(4n), s.name + ' 4 without a prior').to.deep.equal(
						throws(T.state)
					);
					expect(at(3n, digest), s.name + ' 3').to.deep.equal(throws(T.state));
				}
			}
		}
	});
});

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
const candidateOf = (s: Seat): IOpeningCandidate => ({
	channelId: s.channelId,
	fundingTxHex: PLAIN_OPENING,
	fundingOutputIndex: 0,
	isInitiator: s.me === 0,
	minimumDepth: 3,
	inputs: []
});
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
/** The engine's lineage of a claim on a child of the era (AOV:487-495, :704): the record edge, then the splice edge. */
const childLineage = (s: Seat, out: Spliced): WalletFundingHop[] => {
	const x = partsOf(rowsOf(s.store), s.attempt);
	return [
		edge(
			x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
			x.outpoint,
			x.b.funding.fundingTxHex
		),
		edge(x.outpoint, out.child[0].outpoint, out.candidate.toHex())
	];
};
/** The penalty's remedy key of seat `s` against its peer's commitment at `state` over `funding` (BOLT 3, then per funding, state and issuance). */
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
type Holder = 'local' | 'remote';
/** The claim kinds of a device: the taker its own balance outputs, the giver a penalty on the taker's commitment. */
const kindsOf = (
	s: Seat
): { holder: Holder; penalty: boolean; name: string }[] =>
	s.taker
		? [
				{ holder: 'local', penalty: false, name: 'holder local' },
				{ holder: 'remote', penalty: false, name: 'holder remote' }
			]
		: [{ holder: 'remote', penalty: true, name: 'a penalty' }];
/** A claim of shape (iii) on a real child's commitment of `holder` at its splice's state, as the engine hands it (AOV:588-618). */
const childClaim = (
	s: Seat,
	out: Spliced,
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
	const remedy = penalty
		? remedyOf(s, v, state, b.fundingTxid + ':' + b.outputIndex)
		: undefined;
	return {
		walletGeneration: 5,
		fundingLineage: childLineage(s, out),
		virtualPayout: {
			channelId: s.channelId,
			...member,
			stateNumber: String(state),
			revocationPubkey: Buffer.from(v.keys.revocationPubkey)
		},
		...(remedy && {
			revocation: {
				signVirtual: (assetId: string, digest: Buffer): Buffer =>
					Buffer.from(ecc.signSchnorr(digest, remedy(assetId)))
			}
		}),
		splice: {
			finalDigest: hex(out.finalDigest),
			stateNumber: String(state),
			generation: 'candidate' as const,
			...member
		},
		candidate: candidateOf(s),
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
/** What `PayoutWallet.restoreOutputReceipt` was handed: the locator's funding and the conversion flag, by call. */
const restores: { openingOutpoint: string; conversion: unknown }[] = [];
const restoreOf = PayoutWallet.prototype.restoreOutputReceipt;
/**
 * The spy on `restoreOutputReceipt`, installed by SP6's own hooks, never at
 * the root: a root hook spans every file in the process, and another file
 * that puts the prototype back after its own spy would remove this one for
 * the rest of the run (#2151 T7a, the restore file run before this one).
 */
const spyRestores = (): void => {
	PayoutWallet.prototype.restoreOutputReceipt = function (
		this: PayoutWallet,
		...args: Parameters<PayoutWallet['restoreOutputReceipt']>
	): Promise<void> {
		restores.push({
			openingOutpoint: args[0].openingOutpoint,
			conversion: args[5]
		});
		return restoreOf.apply(this, args);
	};
};
const unspyRestores = (): void => {
	PayoutWallet.prototype.restoreOutputReceipt = restoreOf;
};
/**
 * A real claim `ctx` of seat `s`: its commitment published on the era's
 * chain, the claim built and signed by the host, answered by the host's
 * receipt gate as the engine's `retainAssetPayout` asks before it
 * publishes, mined, and imported by the engine's `confirmAssetPayout`
 * through the host's real `restoreOutputReceipt`: the payout wallet's own
 * timer has not run, so the engine's call imports first.
 */
const claimThrough = async (
	era: Era,
	s: Seat,
	ctx: IAssetOpeningPayout,
	funding: string
): Promise<{ imported: boolean; restore: (typeof restores)[number] }> => {
	const engine = enginePayouts()!;
	const env = era.x.env;
	await env.wallet.broadcast(proof.decodeTx(ctx.parent.toBuffer()));
	const chain = s.p.s.wallet.chain as unknown as {
		isAnchorUnspent(
			op: { hash: Buffer; index: number },
			script: Buffer
		): Promise<boolean>;
	};
	const unspent = chain.isAnchorUnspent;
	const before = unspent.bind(chain);
	chain.isAnchorUnspent = async (op, pk): Promise<boolean> =>
		op.hash.equals(ctx.parent.getHash())
			? !!ctx.parent.outs[op.index]?.script.equals(pk)
			: before(op, pk);
	const freighter = s.p.s.wallet.freighter as unknown as Record<
		string,
		unknown
	>;
	const importProof = freighter.importProof;
	freighter.importProof = async (): Promise<object> => ({});
	try {
		const payout = await s.wallet.recoverOutput(ctx);
		expect(payout, s.name).to.be.instanceOf(Transaction);
		const key =
			'dual-opening/payout/' +
			s.channelId +
			'/' +
			ctx.parent.getId() +
			'/' +
			ctx.outputIndex;
		const record = JSON.parse(
			s.store.transaction((tx) => tx.get(key))!
		) as PendingPayout;
		expect(record.fundingLineage, s.name).to.deep.equal(ctx.fundingLineage);
		expect(
			s.wallet.outputRecoveryReceipt(
				s.channelId,
				ctx.parent.getId(),
				ctx.outputIndex,
				payout!
			),
			s.name + ' gate'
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
			s.name + ' published'
		).to.equal(payout!.getId());
		const sweep = proof.decodeTx(payout!.toBuffer());
		await env.wallet.broadcast(sweep);
		await env.chain.waitForConfirmation(sweep, 1);
		const locator = s.store.transaction((tx) =>
			originalDualRecoveryLocator(tx, s.channelId, funding)
		)!;
		expect(
			readPayoutReceipt(
				locator,
				ctx.parent.getId(),
				ctx.outputIndex,
				payout!,
				kept!.receipt
			).fundingLineage,
			s.name
		).to.deep.equal(ctx.fundingLineage);
		restores.length = 0;
		const imported = await engine.confirmAssetPayout(
			storage,
			s.wallet,
			s.channelId,
			ctx.parent.getId(),
			ctx.outputIndex
		)(payout!);
		return { imported, restore: restores[0] };
	} finally {
		chain.isAnchorUnspent = unspent;
		freighter.importProof = importProof;
	}
};

describe("SP6: T5b4a's readers over the children of real splices (#2151 T5b4b)", function () {
	this.timeout(600000);
	before(function () {
		if (!revocable()) return this.skip();
	});
	before(spyRestores);
	after(unspyRestores);

	it("the ledger, the view and the walk over a real child: pending, its fields from its own splice's rows, then adopted as the era's root, in both role worlds", async () => {
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: w - 1,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: seedDigest(era),
				parents: seedParents(era),
				until: 'signed'
			});
			const record = recordAt(era.seats[0]);
			const child = out.child[0].outpoint;
			const check = (s: Seat, live: string[]): void => {
				const read = liveFundings(
					s.store,
					s.channelId,
					enrolledEra(conversionOf(s))
				);
				expect(read.live, s.name).to.deep.equal(live);
				const f = read.candidates.get(child)!;
				const i = s.me;
				const prefix = spliceKey(out.ctx[i].attempt);
				const inv = readSpliceRecord<{
					keys: [string, string];
					balances: { assetId: string; initiator: string; acceptor: string }[];
				}>(s.store, prefix + 'inventory');
				const mi = out.ctx[i].isInitiator ? 0 : 1;
				const ps = conversionOf(s).participants()!;
				expect(f.keys, s.name).to.deep.equal([inv.keys[mi], inv.keys[1 - mi]]);
				expect(f.payouts, s.name).to.deep.equal([
					ps[s.me].payoutKey,
					ps[1 - s.me].payoutKey
				]);
				const side = mi ? 'acceptor' : 'initiator',
					other = mi ? 'initiator' : 'acceptor';
				expect(f.balances, s.name).to.deep.equal(
					inv.balances.map((b) => ({
						id: b.assetId,
						local: b[side],
						peer: b[other]
					}))
				);
				const read2 = readProfileChannel(s.store, unhex(s.channelId), [])!;
				expect(
					read2.view.fundings.map((x) => x.outpoint),
					s.name + ' view'
				).to.deep.equal(live);
				const walked = eras.claimEra(
					eras.storeRows(s.store),
					eras.storeKeys(s.store),
					s.channelId,
					child
				);
				expect(
					walked && [walked.kind, (walked as eras.ConversionEra).finalDigest],
					s.name + ' walk'
				).to.deep.equal(['conversion', conversionOf(s).finalDigest]);
			};
			for (const s of era.seats) check(s, [record, child]);
			await mineOf(era, out);
			await adoptOf(era, out);
			for (const s of era.seats) check(s, [child]);
		}
	});

	it("(iii) on a real adopted child's commitment, each holder's claim and a penalty, and (ii) on the child after a round: each answered with the era's locator, through the engine's receipt gate and the real import, the original device's import taking the conversion flag", async function () {
		if (!enginePayouts()) return this.skip();
		let claimed = 0;
		for (const w of [1, 2] as const) {
			const era = await world(w, '4');
			const prior = seedDigest(era)!;
			const out = await spliceOf(era, {
				tag: nextTag(),
				initiator: 0,
				select: spliceOut(era),
				stateNumber: 4n,
				priorDigest: prior,
				parents: seedParents(era),
				until: 'adopted'
			});
			const record = recordAt(era.seats[0]);
			for (const s of era.seats)
				for (const kind of kindsOf(s)) {
					const ctx = childClaim(s, out, kind.holder, kind.penalty);
					const done = await claimThrough(era, s, ctx, out.child[0].outpoint);
					expect(done.imported, `${s.name} ${kind.name}`).to.equal(true);
					expect(done.restore, `${s.name} ${kind.name}`).to.deep.equal({
						openingOutpoint: record,
						conversion: true
					});
					claimed++;
				}
		}
		// (ii): the child's own round above the seed, claimed by the taker.
		const era = await world(2, '4');
		const prior = seedDigest(era)!;
		const out = await spliceOf(era, {
			tag: nextTag(),
			initiator: 1,
			select: spliceOut(era),
			stateNumber: 4n,
			priorDigest: prior,
			parents: seedParents(era),
			until: 'adopted'
		});
		const child = out.child[0].outpoint;
		const ran = await runEraRound(
			era,
			childFunding(era, out),
			feeRound(5n, sha(era.name + ' child 5'), prior)
		);
		const s = taker(era);
		const round = ran.rounds[s.me];
		const receipt = loadWalletUpdateReceipt(
			s.store,
			s.channelId,
			hex(round.digest),
			'5',
			child
		);
		for (const holder of ['local', 'remote'] as const) {
			const local = holder === 'local';
			const proofs = local ? receipt.localProofs : receipt.remoteProofs;
			const decoded = tapchannelmsg.decodeCommitment(unhex(proofs));
			const own = local ? decoded.localAssets : decoded.remoteAssets;
			const [fundingTxid, index] = child.split(':');
			const member = { fundingTxid, fundingOutputIndex: Number(index) };
			const ctx = {
				walletGeneration: 5,
				fundingLineage: childLineage(s, out),
				virtualPayout: {
					channelId: s.channelId,
					...member,
					stateNumber: '5',
					revocationPubkey: Buffer.from(
						round.members[0][holder].keys.revocationPubkey
					)
				},
				update: { roundDigest: hex(round.digest), stateNumber: '5', ...member },
				candidate: candidateOf(s),
				fundingProofs: unbytes(receipt.fundingProofs),
				exitProofs: unhex(proofs),
				holder,
				parent: Transaction.fromHex(
					local ? receipt.localCommitment : receipt.remoteCommitment
				),
				outputIndex: own[0].proof.inclusionProof.outputIndex,
				delay: local ? 12 : 1,
				feeRate: 1,
				signSweep: (): Buffer[] => [Buffer.alloc(64)]
			} as IAssetOpeningPayout;
			const done = await claimThrough(era, s, ctx, child);
			expect(done.imported, s.name + ' (ii) ' + holder).to.equal(true);
			expect(done.restore, s.name + ' (ii) ' + holder).to.deep.equal({
				openingOutpoint: recordAt(s),
				conversion: true
			});
			claimed++;
		}
		expect(claimed).to.equal(8);
	});

	it("the import's conversion flag: never for an opening era's claim, nor on a restored device holding the era's locator as the opening row; on a restored device holding the era's row, from its kind (#2151 T7a)", async () => {
		const { era, opening } = await apaWorld();
		for (const s of era.seats) {
			const record = recordAt(s);
			const locator = s.store.transaction((tx) =>
				originalDualRecoveryLocator(tx, s.channelId, record)
			)!;
			const payout = new Transaction();
			payout.addInput(Buffer.alloc(32, 3), 0);
			payout.addOutput(Buffer.alloc(34, 1), 1000);
			// An opening era's claim on the original device: the opening's locator, no flag.
			restores.length = 0;
			await outcome(() =>
				s.wallet.restoreOutputReceipt(
					s.channelId,
					'aa'.repeat(32),
					0,
					payout,
					Buffer.alloc(8)
				)
			);
			expect(restores, s.name + ' opening').to.deep.equal([
				{ openingOutpoint: opening[s.me], conversion: false }
			]);
			// A restored device of the era's own locator: no flag.
			const restored = copyOf(s, {
				...rowsOf(s.store),
				'tap/channel/v1/restored': '{}',
				['tap/recovery/v1/dual-opening/' + s.channelId]: JSON.stringify(locator)
			});
			restores.length = 0;
			await outcome(() =>
				restored.wallet.restoreOutputReceipt(
					s.channelId,
					'aa'.repeat(32),
					0,
					payout,
					Buffer.alloc(8)
				)
			);
			expect(restores, s.name + ' restored').to.deep.equal([
				{ openingOutpoint: record, conversion: false }
			]);
			// The era's row under the era locators' prefix (#2151 T7a): a
			// receipt whose lineage names the era's funding takes the flag.
			const x = partsOf(rowsOf(s.store), s.attempt);
			const finalDigest = conversionOf(s).finalDigest;
			// The restored rows alone, none of the device's own records: only
			// the restored path answers (red on a build that reads no era row).
			const withRow = copyOf(s, {
				'tap/channel/v1/restored': '{}',
				['tap/recovery/v1/conversion-locator/' +
				s.channelId +
				'/' +
				finalDigest]: JSON.stringify({
					...locator,
					kind: 'conversion',
					finalDigest,
					isOpener: s.me === 0
				})
			});
			const held: PendingPayout = {
				fundingLineage: [
					edge(
						x.exits.parent.fundingTxid + ':' + x.exits.parent.outputIndex,
						record,
						x.b.funding.fundingTxHex
					)
				],
				transaction: payout.toHex(),
				script: { pubKey: '02' + '11'.repeat(32), family: 212, index: 1 },
				anchor: { pubKey: '03' + '22'.repeat(32), family: 212, index: 2 },
				files: [proof.encodeFile(proof.newFile(0)).toString('base64')]
			};
			restores.length = 0;
			await outcome(() =>
				withRow.wallet.restoreOutputReceipt(
					s.channelId,
					'aa'.repeat(32),
					0,
					payout,
					payoutReceiptBytes(s.channelId, 'aa'.repeat(32), 0, held)
				)
			);
			expect(restores, s.name + ' restored with the row').to.deep.equal([
				{ openingOutpoint: record, conversion: true }
			]);
		}
	});
});
