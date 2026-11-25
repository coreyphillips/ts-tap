import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { encoding, proof, tapchannelmsg } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	normalized,
	unbytes,
	stored,
	unpack,
	pack
} from '../src/lightning-dual-funding-data';
import { openingScripts, type AssetOpenPair } from '../src/lightning-engine';
import {
	copyUpdateData,
	loadWalletPeerUpdateReceipt,
	loadWalletUpdateReceipt
} from '../src/lightning-dual-update';
import type {
	UpdateRound,
	UpdateHtlc,
	UpdateChange,
	MemberEvidence
} from '../src/lightning-dual-update-types';
import {
	bp,
	base,
	point,
	view,
	PeerTransaction
} from './lightning-dual-update-fixture';
import { openingFixture } from './lightning-dual-splice-fixture';
import { recoverCurrentHtlc } from './lightning-dual-htlc-recovery-fixture';
import {
	readSpliceRecord,
	spliceKey,
	spliceEvidence
} from '../src/lightning-dual-splice-store';
import {
	loadWalletSpliceExits,
	type WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import {
	fundingInternal,
	fundingPrivateKey
} from './lightning-dual-splice-test-keys';

const pair = <T>(v: T[]): AssetOpenPair<T> => [v[0], v[1]];
const ids = [41, 42],
	preA = secret(81),
	preB = secret(82);
const trees = (holder: number) => {
	const k = native.channel.deriveCommitmentKeys(
		bp(0),
		bp(1),
		point(holder, 0),
		holder === 0
	);
	const t = openingScripts();
	return [
		t.buildTaprootToLocalOutput(
			k.revocationPubkey,
			k.localDelayedPubkey,
			12,
			undefined,
			'final'
		).delay,
		t.buildTaprootToRemoteOutput(pub(43 + 1 - holder), undefined, 'final').spend
	];
};
const makeHtlc = (
	offerer: number,
	me: number,
	id: bigint,
	allocations: UpdateHtlc['allocations']
): UpdateHtlc => ({
	id,
	offeredBy: offerer === me ? 'local' : 'peer',
	amountMsat: 2000000n,
	paymentHash: encoding.sha256(offerer ? preB : preA),
	cltvExpiry: 180 + offerer,
	allocations
});
describe('joint wallet asset commitment updates', function () {
	this.timeout(60000);
	it('copies canonical transactions from an independent engine without sharing bytes', () => {
		const peer = new PeerTransaction();
		peer.addInput(Buffer.alloc(32, 8), 1);
		peer.addOutput(Buffer.of(0x51), 900);
		peer.setWitness(0, [Buffer.alloc(64, 9)]);
		assert.notEqual(Object.getPrototypeOf(peer), Transaction.prototype);
		const raw = peer.toBuffer();
		const saved = copyUpdateData({ child: peer });
		assert(saved.child instanceof Transaction);
		assert.equal(saved.child.toHex(), raw.toString('hex'));
		peer.outs[0].script.fill(0);
		peer.ins[0].witness[0].fill(0);
		assert.equal(saved.child.toHex(), raw.toString('hex'));
		assert.throws(() => copyUpdateData({ ins: peer.ins, outs: peer.outs }));
		assert.throws(() =>
			copyUpdateData({
				ins: peer.ins,
				outs: peer.outs,
				toBuffer: () => Buffer.concat([raw, Buffer.of(0)])
			})
		);
	});
	async function exerciseUpdate(
		this: Mocha.Context,
		bitcoinOnly: boolean,
		recoveryIndex?: 0 | 1
	): Promise<void> {
		const recovery = recoveryIndex !== undefined;
		if (recovery && !('assetPayoutRevocationKey' in native.channel))
			return this.skip();
		const debitSats = bitcoinOnly ? 250n : 1250n;
		if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
		const opened = await openingFixture({
			fundingInternalKey: fundingInternal(ids),
			fundingValue: 50000n,
			trees: (holder, i) => {
				const leaf = trees(holder)[i];
				return {
					internalKey: normalized(leaf.controlBlock.subarray(1, 33)),
					nonAssetLeaves: [leaf]
				};
			}
		});
		const generation = recovery ? 5 : 4;
		const ds = await Promise.all([
			opened.device(0, generation),
			opened.device(1, generation)
		]);
		await Promise.all(ds.map((d) => d.importConfirmed(true)));
		const providers = () =>
			ds.map(
				(d) =>
					new DualFundingWallet(
						d.wallet,
						d.store,
						{
							contribution: () => undefined,
							selectContribution: async () => {
								throw Error('Unexpected opening');
							},
							selectSplice: async (c) =>
								c.role === 'initiator'
									? {
											assets: bitcoinOnly
												? []
												: [{ assetId: opened.idA, delta: -10n }],
											relativeSatoshis: -debitSats,
											maximumFeeSats: 250n
										}
									: { assets: [], relativeSatoshis: 0n, maximumFeeSats: 0n }
						},
						{
							fetchProvenance: async () => {
								throw Error('Unexpected external history');
							},
							groupProofResolver: async () =>
								proof.encodeFile(opened.verification.groupProofs![0])
						}
					)
			);
		const wallets = providers(),
			tx = Transaction.fromBuffer(proof.encodeTx(opened.result.transaction)),
			outpoint = tx.getId() + ':0';
		try {
			for (const state of recovery ? [1] : [1, 2, 3]) {
				const digest = Buffer.alloc(32, 90 + state);
				const rounds = ds.map((d, i): UpdateRound => {
					const A = makeHtlc(0, i, 0n, [
							{ assetId: hex(opened.idA), units: 70n }
						]),
						B = makeHtlc(1, i, 0n, [{ assetId: hex(opened.idB), units: 30n }]),
						C = makeHtlc(0, i, 1n, []),
						D = makeHtlc(1, i, 1n, [
							{ assetId: hex(opened.idA), units: 30n },
							{ assetId: hex(opened.idB), units: 20n }
						]);
					const htlcs = state === 1 ? [A, B, C] : state === 2 ? [C] : [C, D];
					const changes: UpdateChange[] =
						state === 1
							? [A, B, C].map((htlc) => ({ kind: 'add', htlc }))
							: state === 2
								? [
										{
											kind: 'fulfill',
											offeredBy: A.offeredBy,
											id: A.id,
											preimage: preA
										},
										{
											kind: 'fail',
											offeredBy: B.offeredBy,
											id: B.id,
											reason: Buffer.of(1)
										}
									]
								: [{ kind: 'add', htlc: D }];
					const raw = unpack<{ proofs: string }>(
						unbytes(stored<string>(d.store, 'final/' + opened.attempt)!)
					);
					return {
						channelId: opened.attempt,
						...(recovery && { walletGeneration: 5 as const }),
						localIsInitiator: !i,
						stateNumber: BigInt(state),
						digest,
						priorDigest: state === 1 ? undefined : Buffer.alloc(32, 89 + state),
						changes,
						terms: {
							localBasepoints: base(i),
							remoteBasepoints: base(1 - i),
							commitmentFeeratePerKw: 250,
							localToSelfDelay: 12,
							localDustLimitSatoshis: 546,
							remoteDustLimitSatoshis: 546,
							remoteToSelfDelay: 12
						},
						members: [
							{
								outpoint,
								funding: {
									fundingTxHex: tx.toHex(),
									fundingOutputIndex: 0,
									localFundingPubkey: hex(pub(ids[i])),
									remoteFundingPubkey: hex(pub(ids[1 - i])),
									localFundingKeyIndex: 1
								},
								fundingRoot: opened.result.fundingRoot,
								fundingProofs: unbytes(raw.proofs),
								local: view(i, i, state, tx, htlcs),
								remote: view(i, 1 - i, state, tx, htlcs)
							}
						]
					};
				});
				const signer = (i: number) => ({
					signHtlc: (hash: Buffer, p: Buffer, b: Buffer, op: string) => {
						assert.equal(op, outpoint);
						assert.deepEqual(b, bp(i).htlcBasepoint);
						const key = ecc.privateAdd(
							secret(65 + i),
							encoding.sha256(Buffer.concat([p, b]))
						)!;
						return Buffer.from(ecc.signSchnorr(hash, key));
					}
				});
				const shares = pair(
					await Promise.all(
						wallets.map((w, i) => w.signAssetUpdateViews(rounds[i]))
					)
				);
				const children = pair(
					await Promise.all(
						wallets.map((w, i) =>
							w.signAssetUpdateHtlcs(rounds[i], shares, signer(i))
						)
					)
				);
				if (state === 1) {
					const bad = unpack<{ members: { holders: string[] }[] }>(children[1]);
					bad.members[0].holders[0] = 'AA==';
					await assert.rejects(
						wallets[0].verifyAssetUpdateViews(rounds[0], shares, [
							children[0],
							pack(bad)
						])
					);
				}
				const evidence = await Promise.all(
					wallets.map((w, i) =>
						w.verifyAssetUpdateViews(rounds[i], shares, children)
					)
				);
				for (const i of [0, 1]) {
					const m = rounds[i].members[0],
						e = evidence[i][0];
					for (const side of ['local', 'remote'] as const) {
						const signed = tapchannelmsg.decodeHtlcPartialSigs(
							e[side].htlcSignatures
						);
						assert.deepEqual(
							signed.map((x) => x.length),
							state === 1 ? [1, 1, 0] : state === 2 ? [0] : [0, 2]
						);
					}
					function exact(
						side: 'local' | 'remote',
						proofs: MemberEvidence['local']
					) {
						const v = PeerTransaction.fromHex(m[side].tx.toHex()),
							c = tapchannelmsg.decodeCommitment(proofs.proofs);
						const parent = c.localAssets[0].proof.anchorTx;
						assert.deepEqual(parent.txIn[0].sequence, v.ins[0].sequence);
						v.outs = parent.txOut.map((o) => ({
							script: o.pkScript,
							value: Number(o.value)
						}));
						if (side === 'local') {
							const hash = v.hashForWitnessV1(
								0,
								[tx.outs[0].script],
								[tx.outs[0].value],
								0
							);
							v.setWitness(0, [
								Buffer.from(
									ecc.signSchnorr(
										hash,
										fundingPrivateKey(ids, opened.result.fundingRoot)
									)
								)
							]);
						}
						return v;
					}
					const saved = {
						outpoint,
						local: exact('local', e.local),
						remote: exact('remote', e.remote),
						localEvidence: e.local,
						remoteEvidence: e.remote
					};
					// Before signing the peer's commitment, its side alone is kept.
					const peerSide = {
						outpoint,
						remote: saved.remote,
						remoteEvidence: e.remote
					};
					if (state === 1) {
						const forged = saved.remote.clone();
						forged.outs[0].value--;
						await assert.rejects(
							wallets[i].retainAssetUpdatePeerViews(rounds[i], [
								{ ...peerSide, remote: forged }
							])
						);
						await assert.rejects(
							wallets[i].retainAssetUpdatePeerViews(rounds[i], [
								{ ...peerSide, remoteEvidence: e.local }
							])
						);
						await assert.rejects(
							wallets[i].retainAssetUpdatePeerViews(rounds[i], [])
						);
					}
					await wallets[i].retainAssetUpdatePeerViews(rounds[i], [peerSide]);
					const pending = loadWalletPeerUpdateReceipt(
						ds[i].store,
						opened.attempt,
						hex(digest),
						String(state),
						outpoint
					);
					assert.equal(pending.remoteCommitment, saved.remote.toHex());
					assert.equal(pending.remoteProofs, hex(e.remote.proofs));
					assert.equal(pending.ledger.htlcs.length, m.remote.htlcs.length);
					// A pending peer side is no secured receipt for this device's own exit.
					assert.throws(() =>
						loadWalletUpdateReceipt(
							ds[i].store,
							opened.attempt,
							hex(digest),
							String(state),
							outpoint
						)
					);
					if (state === 1) {
						const wrong = saved.local.clone();
						wrong.outs[0].value--;
						await assert.rejects(
							wallets[i].retainAssetUpdateViews(rounds[i], [
								{ ...saved, local: wrong }
							])
						);
					}
					await wallets[i].retainAssetUpdateViews(rounds[i], [saved]);
					// Once secured, the peer side comes from the secured receipt.
					const securedFirst = loadWalletPeerUpdateReceipt(
						ds[i].store,
						opened.attempt,
						hex(digest),
						String(state),
						outpoint
					);
					assert.equal(securedFirst.remoteCommitment, saved.remote.toHex());
					assert.equal(
						(securedFirst as { localCommitment?: string }).localCommitment,
						saved.local.toHex()
					);
					const row = loadWalletUpdateReceipt(
						ds[i].store,
						opened.attempt,
						hex(digest),
						String(state),
						outpoint
					);
					assert.equal(row.localCommitment, saved.local.toHex());
					assert.equal(row.ledger.htlcs.length, m.local.htlcs.length);
					if (recoveryIndex !== undefined && i === 0)
						await recoverCurrentHtlc(
							opened,
							ds[i],
							rounds[i],
							saved,
							recoveryIndex
						);
					if (state === 3)
						assert.equal(
							row.ledger.balances.find((x) => x.id === hex(opened.idA))![
								i ? 'local' : 'peer'
							],
							'40'
						);
				}
				if (state === 3) {
					// The original acceptor starts the splice while both HTLCs remain live.
					const ctx = ds.map((d, i) => {
						const parent = {
							walletGeneration: 4 as const,
							oldOutpoint: d.query.oldOutpoint,
							stateNumber: 3n,
							priorDigest: Buffer.from(digest)
						};
						return {
							...d.query,
							...parent,
							isInitiator: i === 1,
							attempt: Buffer.alloc(32, 107),
							currentParent: () => parent
						};
					});
					const layout = Buffer.alloc(32, 108),
						finalDigest = Buffer.alloc(32, 109),
						newIds = [45, 46];
					const both = async <T>(fn: (i: number) => Promise<T>) =>
						pair(await Promise.all([0, 1].map(fn)));
					const inSpliceOrder = <T>(s: AssetOpenPair<T>): AssetOpenPair<T> => [
						s[1],
						s[0]
					];
					const raw = inSpliceOrder(
						await both((i) => wallets[i].proposeSplice(ctx[i]))
					);
					await assert.rejects(
						wallets[0].proposeSplice({
							...ctx[0],
							priorDigest: Buffer.alloc(32, 92)
						})
					);
					const bitcoin = {
						fundingKeys: inSpliceOrder(pair(newIds.map(pub))),
						lockTime: 0,
						minimumDepth: 2,
						maxAcceptedHtlcs: pair([8, 8])
					};
					const descriptors = await both((i) =>
						wallets[i].describeSplice(ctx[i], raw, bitcoin)
					);
					assert.deepEqual(
						descriptors[0].parentBalances,
						descriptors[1].parentBalances
					);
					assert.deepEqual(
						descriptors[0].parentBalances.htlcs.map((h) => [
							h.offeredBy,
							h.id,
							h.allocations.length
						]),
						[
							['acceptor', 1n, 0],
							['initiator', 1n, 2]
						]
					);
					const movements = descriptors[0].movements.filter(
						(m) => m.delta !== 0n
					);
					assert.deepEqual(
						movements.map((m) => [m.owner, m.assetId, m.withdrawals]),
						bitcoinOnly ? [] : [['initiator', hex(opened.idA), 10n]]
					);
					const plans = await both((i) =>
						wallets[i].prepareSplice(ctx[i], raw, bitcoin, layout)
					);
					const consent = inSpliceOrder(await both((i) => plans[i].consent()));
					const auth = inSpliceOrder(
						await both((i) => plans[i].authorize(consent))
					);
					const funded = await both((i) => plans[i].finalize(consent, auth));
					assert.deepEqual(funded[0], funded[1]);
					const next = Transaction.fromBuffer(funded[0].transaction);
					assert.equal(next.ins.length, 1);
					assert.deepEqual(next.ins[0].hash, tx.getHash());
					assert.equal(next.ins[0].index, 0);
					if (bitcoinOnly) assert.equal(next.outs.length, 1);
					const prevouts = {
						scripts: [tx.outs[0].script],
						values: [BigInt(tx.outs[0].value)]
					};
					const views = rounds.map((r, i): WalletSpliceExitViews => {
						const m = r.members[0],
							cand = (side: number) => {
								const result = view(
									i,
									side,
									state,
									next,
									[...m.local.htlcs],
									15000 - Number(debitSats) / 2
								);
								result.localBalanceMsat =
									m.local.localBalanceMsat - (i === 1 ? debitSats * 1000n : 0n);
								result.remoteBalanceMsat =
									m.local.remoteBalanceMsat -
									(i === 0 ? debitSats * 1000n : 0n);
								return result;
							};
						return {
							parent: m,
							candidate: {
								funding: {
									fundingTxHex: next.toHex(),
									fundingOutputIndex: 0,
									localFundingKeyIndex: 2,
									localFundingPubkey: hex(pub(newIds[i])),
									remoteFundingPubkey: hex(pub(newIds[1 - i]))
								},
								fundingRoot: funded[0].fundingRoot,
								local: cand(i),
								remote: cand(1 - i)
							},
							finalDigest,
							layoutDigest: layout,
							terms: r.terms,
							originalInitiator: !i,
							paymentBasepoints: [pub(44), pub(43)],
							fundingFeeratePerkw: 250
						};
					});
					const stale = views[0].parent.local.tx.clone();
					stale.outs[0].script = Buffer.of(0x51);
					await assert.rejects(async () =>
						wallets[0].signSpliceExits(ctx[0], {
							...views[0],
							parent: {
								...views[0].parent,
								local: { ...views[0].parent.local, tx: stale }
							}
						})
					);
					const pred = await both(async (i) =>
						loadWalletUpdateReceipt(
							ds[i].store,
							ctx[i].channelId,
							hex(digest),
							String(state),
							outpoint
						)
					);
					const joints = inSpliceOrder(
						await both((i) => wallets[i].signSpliceExits(ctx[i], views[i]))
					);
					await assert.rejects(
						wallets[0].verifySpliceExits(ctx[0], views[0], joints)
					);
					const spliceChildren = inSpliceOrder(
						await both((i) =>
							wallets[i].signSpliceExitHtlcs(ctx[i], views[i], joints, {
								signHtlc: (hash, p, b, op) => {
									assert.equal(op, next.getId() + ':0');
									assert.deepEqual(b, bp(i).htlcBasepoint);
									const key = ecc.privateAdd(
										secret(65 + i),
										encoding.sha256(Buffer.concat([p, b]))
									)!;
									return Buffer.from(ecc.signSchnorr(hash, key));
								}
							})
						)
					);
					await assert.rejects(
						wallets[0].verifySpliceExits(
							ctx[0],
							views[0],
							joints,
							inSpliceOrder(spliceChildren)
						)
					);
					const exits = await both((i) =>
						wallets[i].verifySpliceExits(
							ctx[i],
							views[i],
							joints,
							spliceChildren
						)
					);
					for (const i of [0, 1]) {
						const retainedExits = exits[i];
						const signed = (side: 'local' | 'remote') => {
							const e = retainedExits.candidate[side],
								commitmentTx = views[i].candidate[side].tx.clone(),
								c = tapchannelmsg.decodeCommitment(
									Buffer.from(e.proofs, 'hex')
								);
							const anchor = c.localAssets[0].proof.anchorTx;
							commitmentTx.outs = anchor.txOut.map((o) => ({
								value: Number(o.value),
								script: o.pkScript
							}));
							if (side === 'local')
								commitmentTx.setWitness(0, [
									Buffer.from(
										ecc.signSchnorr(
											commitmentTx.hashForWitnessV1(
												0,
												[next.outs[0].script],
												[next.outs[0].value],
												0
											),
											fundingPrivateKey(newIds, funded[0].fundingRoot)
										)
									)
								]);
							return commitmentTx;
						};
						const parent = {
							local: PeerTransaction.fromHex(pred[i].localCommitment),
							remote: PeerTransaction.fromHex(pred[i].remoteCommitment)
						};
						const candidate = {
							local: signed('local'),
							remote: signed('remote')
						};
						await assert.rejects(
							wallets[i].signSpliceFunding(
								ctx[i],
								finalDigest,
								next,
								[],
								prevouts
							)
						);
						await wallets[i].retainSpliceExits(ctx[i], views[i], {
							parent,
							candidate
						});
						const saved = loadWalletSpliceExits(
							ds[i].store,
							ctx[i].channelId,
							hex(finalDigest)
						);
						assert.equal(saved.priorDigest, hex(digest));
						assert.equal(saved.parent.localProofs, pred[i].localProofs);
						assert.equal(saved.parent.remoteProofs, pred[i].remoteProofs);
						for (const side of ['local', 'remote'] as const) {
							assert.equal(
								retainedExits.parent[side].htlcSignatures,
								side === 'local'
									? pred[i].localHtlcSignatures
									: pred[i].remoteHtlcSignatures
							);
							assert.deepEqual(
								tapchannelmsg
									.decodeHtlcPartialSigs(
										Buffer.from(
											retainedExits.candidate[side].htlcSignatures!,
											'hex'
										)
									)
									.map((p) => p.length),
								[0, 2]
							);
							assert.equal(
								saved.candidate[
									side === 'local' ? 'localRecovery' : 'remoteRecovery'
								].htlcs.filter((h) => h.outputLeaf && h.secondLevelLeaf).length,
								1
							);
						}
					}
					const finishing = rounds.map((r, i): UpdateRound => {
						const m = r.members[0],
							v = views[i];
						const parent = {
							...m,
							local: view(i, i, 4, tx, []),
							remote: view(i, 1 - i, 4, tx, [])
						};
						const candidate = {
							...parent,
							outpoint: next.getId() + ':0',
							funding: v.candidate.funding,
							fundingRoot: funded[i].fundingRoot,
							fundingProofs: funded[i].fundingProofs,
							local: view(i, i, 4, next, []),
							remote: view(i, 1 - i, 4, next, [])
						};
						return {
							...r,
							stateNumber: 4n,
							priorDigest: digest,
							digest: Buffer.alloc(32, 110),
							changes: [
								{
									kind: 'fail',
									offeredBy: i ? 'peer' : 'local',
									id: 1n,
									reason: Buffer.of(1)
								},
								{
									kind: 'fulfill',
									offeredBy: i ? 'local' : 'peer',
									id: 1n,
									preimage: preB
								}
							],
							members: [parent, candidate]
						};
					});
					for (const [i, round] of finishing.entries()) {
						const prefix = spliceKey(ctx[i].attempt);
						const store = ds[i].store;
						assert.equal(
							spliceEvidence(store, prefix + 'bitcoin-witnesses'),
							undefined
						);
						await assert.rejects(
							wallets[i].signAssetUpdateViews(round),
							/Update must cover every enforceable funding output/
						);
						const different = next.clone();
						different.locktime++;
						await assert.rejects(
							wallets[i].signSpliceFunding(
								ctx[i],
								finalDigest,
								different,
								[],
								prevouts
							)
						);
						assert.equal(
							spliceEvidence(store, prefix + 'bitcoin-witnesses'),
							undefined
						);
						assert.deepEqual(
							await wallets[i].signSpliceFunding(
								ctx[i],
								finalDigest,
								next,
								[],
								prevouts
							),
							[]
						);
						assert.deepEqual(
							readSpliceRecord(store, prefix + 'bitcoin-witnesses'),
							[]
						);
						assert.deepEqual(
							readSpliceRecord(store, prefix + 'bitcoin-signing'),
							[
								hex(finalDigest),
								next.toHex(),
								[],
								prevouts.scripts.map(hex),
								prevouts.values.map(String)
							]
						);
						for (const member of round.members) {
							await assert.rejects(
								wallets[i].signAssetUpdateViews({
									...round,
									members: [member]
								}),
								/Update must cover every enforceable funding output/
							);
						}
					}
					const all = await both((i) =>
						wallets[i].signAssetUpdateViews(finishing[i])
					);
					const resolved = await both((i) =>
						wallets[i].signAssetUpdateHtlcs(finishing[i], all, {
							signHtlc: () => {
								throw Error('Unexpected resolved HTLC signing');
							}
						})
					);
					const verified = await both((i) =>
						wallets[i].verifyAssetUpdateViews(finishing[i], all, resolved)
					);
					for (const funding of verified.flat()) {
						assert.deepEqual(funding.local.htlcs, []);
						assert.deepEqual(funding.remote.htlcs, []);
					}
				}
			}
		} finally {
			for (const w of wallets) w.close();
		}
	}
	it('signs mixed HTLCs for both holders, retains their Bitcoin commitments, then fails and fulfills against the durable prior round', async function () {
		await exerciseUpdate.call(this, false);
	});
	for (const index of [0, 1] as const)
		it(
			'recovers a confirmed HTLC through a presigned child at paired index ' +
				index +
				' on original and restored wallets',
			async function () {
				await exerciseUpdate.call(this, false, index);
			}
		);
	it('requires both original devices to authorize the shared-only Bitcoin splice before settling its pending HTLCs on both funding outputs', async function () {
		await exerciseUpdate.call(this, true);
	});
});
