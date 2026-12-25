import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import {
	initEccLib,
	Transaction,
	Psbt,
	payments as bitcoinPayments,
	script
} from 'bitcoinjs-lib';
import { asset, proof, tapchannelmsg } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { isSpliceParentObservationPending } from '../src/lightning-dual-splice-proposal';
import {
	bytes,
	fundingFiles,
	hex,
	normalized,
	pack,
	unbytes,
	unhex
} from '../src/lightning-dual-funding-data';
import {
	openingScripts,
	type AssetOpenPair,
	type IAssetOpenExit
} from '../src/lightning-engine';
import {
	loadWalletSpliceExits,
	loadWalletSpliceDepth,
	type SpliceHolderView,
	type WalletSpliceAuxiliaryExits,
	type WalletSpliceExactCommitments,
	type WalletSpliceExitReceipt,
	type WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import type { WalletSpliceContext } from '../src/lightning-dual-splice';
import type { SelectWalletSplice } from '../src/lightning-dual-splice-proposal';
import {
	fundingInternal,
	fundingPrivateKey
} from './lightning-dual-splice-test-keys';
import { base, bp, point, view } from './lightning-dual-update-fixture';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import {
	openingFixture,
	ownSpliceRows,
	padRetainedReceipt,
	planAsVersion1
} from './lightning-dual-splice-fixture';
import type { AssetLightningWallet } from '../src/lightning-service';
import type { WalletSpliceObservation } from '../src/lightning-dual-splice-adoption';
import { assetLightningBackup } from '../src/lightning-backup';
import { recoverFromSpliceBackups } from './lightning-dual-backup-fixture';
import type { FinalOpeningFunding } from '../src/lightning-dual-funding';
import {
	readSpliceRecord,
	spliceEvidence,
	spliceKey,
	spliceNamespace,
	spliceReceiptBytes
} from '../src/lightning-dual-splice-store';
import {
	engineChannel,
	spliceRecoveryEngine,
	type SpliceRecoveryEngine
} from './lightning-splice-recovery-engine';

// The restored wallets' backups build taproot outputs: this bitcoinjs-lib
// needs its curve when the file runs alone.
initEccLib(ecc);

const tuple = <T>(v: T[]): AssetOpenPair<T> => [v[0], v[1]];
const payments: AssetOpenPair<Buffer> = [pub(35), pub(36)];
const oldKeys = [41, 42],
	newKeys = [45, 46];
function trees(holder: number) {
	const port = openingScripts(),
		delayed = pub(51 + holder),
		revocation = pub(53 + holder);
	const local = port.buildTaprootToLocalOutput(
		revocation,
		delayed,
		12,
		undefined,
		'final'
	);
	const remote = port.buildTaprootToRemoteOutput(
		payments[1 - holder],
		undefined,
		'final'
	);
	return { local, remote, delayed, revocation };
}
function holderView(
	holder: number,
	funding: Transaction,
	index: number,
	amount: number,
	balance: number
): SpliceHolderView {
	const t = trees(holder),
		tx = new Transaction();
	tx.version = 2;
	tx.locktime = 0x2000000a;
	tx.addInput(funding.getHash(), index, 0x80000000);
	tx.addOutput(t.local.output, amount);
	tx.addOutput(t.remote.output, amount);
	return {
		tx,
		point: pub(61 + holder),
		localBalanceMsat: BigInt(balance) * 1000n,
		remoteBalanceMsat: BigInt(balance) * 1000n,
		htlcs: [],
		outputMap: { toLocal: 0, toRemote: 1, htlcs: [], htlcOriginalIndices: [] },
		keys: { revocationPubkey: t.revocation, localDelayedPubkey: t.delayed },
		toSelfDelay: 12
	};
}
function exact(
	holder: SpliceHolderView,
	output: IAssetOpenExit,
	funding: Transaction,
	index: number,
	key: Buffer,
	local: boolean
): Transaction {
	const tx = Transaction.fromHex(holder.tx.toHex());
	const c = tapchannelmsg.decodeCommitment(unhex(output.proofs));
	const source = (c.localAssets[0] ?? c.remoteAssets[0]).proof.anchorTx;
	tx.outs = source.txOut.map((o) => ({
		value: Number(o.value),
		script: Buffer.from(o.pkScript)
	}));
	if (local) {
		const prev = funding.outs[index];
		const digest = tx.hashForWitnessV1(0, [prev.script], [prev.value], 0);
		tx.setWitness(0, [
			Buffer.from(ecc.signSchnorr(digest, key, Buffer.alloc(32)))
		]);
	}
	return tx;
}

/**
 * The asset records at `txid`'s outputs, each with its proof file, as a
 * confirm imported them, by outpoint, issuance and script key.
 */
const importedAt = async (
	stores: AssetLightningWallet['stores'],
	txid: string
): Promise<unknown[]> =>
	Promise.all(
		(await stores.assets.listAssets())
			.filter((r) => r.anchorOutPoint.startsWith(txid + ':'))
			.sort((a, b) =>
				(a.anchorOutPoint + a.assetId + a.scriptKey).localeCompare(
					b.anchorOutPoint + b.assetId + b.scriptKey
				)
			)
			.map(async (r) => ({
				...r,
				file: (
					await stores.proofs.getProofFile(
						r.assetId,
						r.scriptKey,
						r.anchorOutPoint
					)
				)?.toString('hex')
			}))
	);
/** What each version 2 scenario's confirm imported, by mode, for its version 1 twin (#245). */
const twins = new Map<string, string>();

describe('splice commitment proof retention', function () {
	this.timeout(30000);
	it('exposes the virtual signature exchange and exact Bitcoin commitment retention gate', () => {
		for (const method of [
			'signSpliceExits',
			'verifySpliceExits',
			'retainSpliceExits'
		] as const)
			assert.equal(typeof DualFundingWallet.prototype[method], 'function');
	});
	for (const scenario of [
		'bitcoin',
		'deposit',
		'withdrawal',
		'interrupted reorg',
		'deposit with restored wallets',
		'withdrawal with restored wallets',
		'deposit, version 1 bundle',
		'withdrawal, version 1 bundle'
	] as const)
		it(
			'retains, adopts and retracts all four verified commitments on both devices for ' +
				scenario,
			async function () {
				const mode =
					scenario === 'deposit with restored wallets' ||
					scenario === 'deposit, version 1 bundle'
						? 'deposit'
						: scenario === 'interrupted reorg' ||
							  scenario === 'withdrawal with restored wallets' ||
							  scenario === 'withdrawal, version 1 bundle'
							? 'withdrawal'
							: scenario;
				// The bundle form a splice of this build finalizes, or version 1
				// with each plan as a build before wrote it (#245).
				const form = scenario.endsWith('version 1 bundle') ? 1 : 2;
				if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
				const opened = await openingFixture({
					fundingInternalKey: fundingInternal(oldKeys),
					trees: (holder, index) => {
						const t = trees(holder);
						const leaves =
							index === 0 ? [t.local.delay, t.local.revoke] : [t.remote.spend];
						return {
							internalKey: normalized(leaves[0].controlBlock.subarray(1, 33)),
							nonAssetLeaves: leaves.map((l) => ({
								script: l.script,
								leafVersion: l.leafVersion
							}))
						};
					}
				});
				const devices = await Promise.all([
					opened.device(0, 4),
					opened.device(1, 4)
				]);
				await Promise.all(devices.map((d) => d.importConfirmed(true)));
				const beforeSplice = devices.map((d) => assetLightningBackup(d.store));
				const extra: proof.MsgTx = {
					version: 2,
					lockTime: 0,
					txIn: [
						{
							prevOut: { hash: Buffer.alloc(32, 188), index: 0 },
							sequence: 0xfffffffd,
							signatureScript: Buffer.alloc(0),
							witness: []
						}
					],
					txOut: [
						{
							value: 3000n,
							pkScript: bitcoinPayments.p2wpkh({ pubkey: pub(77) }).output!
						}
					]
				};
				await opened.env.wallet.broadcast(extra);
				await opened.env.chain.waitForConfirmation(extra, 2);
				for (const device of devices) {
					const before = device.wallet.chain.isAnchorUnspent.bind(
						device.wallet.chain
					);
					device.wallet.chain.isAnchorUnspent = (op, lockingScript) =>
						op.hash.equals(proof.txid(extra))
							? Promise.resolve(
									op.index === 0 &&
										lockingScript.equals(extra.txOut[0].pkScript)
								)
							: before(op, lockingScript);
					device.wallet.anchor = {
						protectAnchor: async () => undefined,
						reserveSpliceBitcoin: async (
							_id: string,
							inputs: {
								hash: Buffer;
								index: number;
								script: Buffer;
								value: bigint;
							}[]
						) => {
							const p = new Psbt();
							for (const input of inputs)
								p.addInput({
									hash: input.hash,
									index: input.index,
									witnessUtxo: {
										script: input.script,
										value: Number(input.value)
									}
								});
							return p.toBase64();
						},
						checkReservedSpliceBitcoin: () => undefined,
						signTransferInputs: async (
							psbt: string,
							indices: readonly number[]
						) => {
							const p = Psbt.fromBase64(psbt),
								tx = Transaction.fromBuffer(
									p.data.globalMap.unsignedTx.toBuffer()
								);
							return new Map(
								indices.map((n) => {
									const hash = tx.hashForWitnessV0(
										n,
										bitcoinPayments.p2pkh({ pubkey: pub(77) }).output!,
										3000,
										1
									);
									return [
										n,
										[
											script.signature.encode(
												Buffer.from(ecc.sign(hash, secret(77))),
												1
											),
											pub(77)
										]
									];
								})
							);
						}
					} as unknown as typeof device.wallet.anchor;
				}
				const ctx = devices.map((d) => ({
					...d.query,
					attempt: Buffer.alloc(32, 82),
					walletGeneration: 4 as const,
					currentParent: () => ({ ...d.query, walletGeneration: 4 as const })
				}));
				const wallet = devices.map(
					(d, i) =>
						new DualFundingWallet(
							d.wallet,
							d.store,
							{
								contribution: () => undefined,
								selectContribution: async () => {
									throw Error('unexpected opening');
								},
								selectSplice: async (request) => {
									if (request.attempt.equals(Buffer.alloc(32, 91)))
										return {
											assets: [],
											relativeSatoshis:
												request.role === 'initiator' ? -50n : 0n,
											maximumFeeSats: 50n
										};
									const contributes = i === 0 && mode !== 'bitcoin';
									return {
										assets: contributes
											? [
													{
														assetId: opened.idA,
														delta: mode === 'deposit' ? 70n : -50n
													}
												]
											: [],
										relativeSatoshis: i === 0 ? -50n : 0n,
										maximumFeeSats: 50n,
										bitcoinInputs: contributes
											? [{ prevTx: extra, outputIndex: 0 }]
											: [],
										bitcoinOutputs: contributes
											? [
													{
														value: mode === 'deposit' ? 2350n : 2000n,
														script: extra.txOut[0].pkScript
													}
												]
											: []
									};
								}
							},
							{
								fetchProvenance: async () => {
									throw Error('missing group history');
								},
								groupProofResolver: async () =>
									proof.encodeFile(opened.verification.groupProofs![0])
							}
						)
				);
				const raw = tuple(
					await Promise.all(wallet.map((w, i) => w.proposeSplice(ctx[i])))
				);
				if (form === 1)
					for (const [i, d] of devices.entries())
						planAsVersion1(d.store, ctx[i].attempt);
				const layout = Buffer.alloc(32, 84),
					finalDigest = Buffer.alloc(32, 85);
				const plans = await Promise.all(
					wallet.map((w, i) =>
						w.prepareSplice(
							ctx[i],
							raw,
							{
								fundingKeys: tuple(newKeys.map(pub)),
								lockTime: 0,
								minimumDepth: 2
							},
							layout
						)
					)
				);
				const consent = tuple(await Promise.all(plans.map((p) => p.consent())));
				const auth = tuple(
					await Promise.all(plans.map((p) => p.authorize(consent)))
				);
				const funded = await Promise.all(
					plans.map((p) => p.finalize(consent, auth))
				);
				// What each bundle holds (#245): version 2 the candidate's funding
				// files alone, at output 0, the initiator's change or withdrawal
				// kept beside the attempt; version 1 every output's file and no row.
				for (const [i, d] of devices.entries()) {
					const bundle = fundingFiles(funded[i].fundingProofs);
					assert.equal(bundle.version, form);
					assert.deepEqual(
						bundle.files
							.map((f) => proof.fileLastProof(f).inclusionProof.outputIndex)
							.sort(),
						form === 2 || mode === 'bitcoin' ? [0, 0] : [0, 0, 1]
					);
					assert.equal(
						ownSpliceRows(d.store, ctx[i].attempt).size,
						form === 2 && i === 0 && mode !== 'bitcoin' ? 1 : 0
					);
				}
				const old = Transaction.fromBuffer(
						proof.encodeTx(opened.result.transaction)
					),
					candidate = Transaction.fromBuffer(funded[0].transaction);
				const views = devices.map((_, i): WalletSpliceExitViews => {
					const branch = (
						tx: Transaction,
						nums: number[],
						amount: number,
						balance: number
					) => ({
						funding: {
							fundingTxHex: tx.toHex(),
							fundingOutputIndex: 0,
							localFundingPubkey: hex(pub(nums[i])),
							remoteFundingPubkey: hex(pub(nums[1 - i])),
							localFundingKeyIndex: 11 + i
						},
						local: holderView(i, tx, 0, amount, balance),
						remote: holderView(1 - i, tx, 0, amount, balance)
					});
					return {
						layoutDigest: layout,
						finalDigest,
						paymentBasepoints: payments,
						fundingFeeratePerkw: 250,
						parent: branch(old, oldKeys, 550, 600),
						candidate: branch(candidate, newKeys, 525, 575)
					};
				});
				const signatures = tuple(
					await Promise.all(
						wallet.map((w, i) => w.signSpliceExits(ctx[i], views[i]))
					)
				);
				if (scenario === 'bitcoin') {
					const source = ctx[0];
					let checks = 0;
					let refreshing = true;
					let deviceClosed = false;
					type Parent = ReturnType<typeof source.currentParent>;
					const pending = {
						...source,
						currentParent: (): Parent | undefined =>
							++checks === 1 ? source.currentParent() : undefined,
						parentObservationPending(): boolean {
							assert.equal(this, pending);
							if (deviceClosed) throw Error('Original device closed');
							return refreshing;
						}
					};
					await assert.rejects(
						wallet[0].verifySpliceExits(pending, views[0], signatures),
						(err: unknown) => {
							assert(isSpliceParentObservationPending(err, pending));
							assert(!isSpliceParentObservationPending(err, { ...pending }));
							deviceClosed = true;
							assert(!isSpliceParentObservationPending(err, pending));
							deviceClosed = false;
							refreshing = false;
							assert(!isSpliceParentObservationPending(err, pending));
							refreshing = true;
							assert(
								!isSpliceParentObservationPending(
									new Error(
										'Splice parent differs from the current original device state'
									),
									pending
								)
							);
							return true;
						}
					);
					assert(
						checks >= 2,
						'The live parent observation must expire during exit verification'
					);
					const different = {
						...pending,
						currentParent: (): Parent => ({
							...source.currentParent(),
							stateNumber: 1n
						})
					};
					const absent = {
						...source,
						currentParent: (): undefined => undefined
					};
					const closed = {
						...absent,
						parentObservationPending: (): boolean => false
					};
					for (const wrong of [different, absent, closed]) {
						await assert.rejects(
							wallet[0].verifySpliceExits(wrong, views[0], signatures),
							(error: unknown) => {
								assert(!isSpliceParentObservationPending(error, wrong));
								return (
									error instanceof Error &&
									/differs from the current original device state/.test(
										error.message
									)
								);
							}
						);
					}
				}
				const bad = Buffer.from(signatures[1]);
				bad[bad.length - 7] ^= 1;
				await assert.rejects(
					wallet[0].verifySpliceExits(ctx[0], views[0], [signatures[0], bad]),
					(error: unknown) => !isSpliceParentObservationPending(error, ctx[0])
				);
				const verified = await Promise.all(
					wallet.map((w, i) =>
						w.verifySpliceExits(ctx[i], views[i], signatures)
					)
				);
				for (let i = 0; i < 2; i++) {
					for (const b of ['parent', 'candidate'] as const)
						assert.deepEqual(verified[i][b].local, verified[1 - i][b].remote);
					const branch = (b: 'parent' | 'candidate') => {
						const funding = b === 'parent' ? old : candidate;
						const key =
							b === 'parent'
								? fundingPrivateKey(oldKeys, opened.result.fundingRoot)
								: fundingPrivateKey(newKeys, funded[i].fundingRoot);
						return {
							local: exact(
								views[i][b].local,
								verified[i][b].local,
								funding,
								0,
								key,
								true
							),
							remote: exact(
								views[i][b].remote,
								verified[i][b].remote,
								funding,
								0,
								key,
								false
							)
						};
					};
					const txs = {
						parent: branch('parent'),
						candidate: branch('candidate')
					};
					for (const b of ['parent', 'candidate'] as const)
						for (const side of ['local', 'remote'] as const) {
							const changed = Transaction.fromHex(txs[b][side].toHex());
							changed.ins[0].sequence++;
							await assert.rejects(
								wallet[i].retainSpliceExits(ctx[i], views[i], {
									...txs,
									[b]: { ...txs[b], [side]: changed }
								})
							);
						}
					const badWitness = Transaction.fromHex(txs.candidate.local.toHex());
					badWitness.ins[0].witness[0][0] ^= 1;
					await assert.rejects(
						wallet[i].retainSpliceExits(ctx[i], views[i], {
							...txs,
							candidate: { ...txs.candidate, local: badWitness }
						})
					);
					const prev = candidate.ins.map((input) =>
						input.hash.equals(old.getHash())
							? old.outs[input.index]
							: Transaction.fromBuffer(proof.encodeTx(extra)).outs[input.index]
					);
					const prevouts = {
						scripts: prev.map((p) => p.script),
						values: prev.map((p) => BigInt(p.value))
					};
					const indices = candidate.ins.flatMap((input, n) =>
						i === 0 && !(input.hash.equals(old.getHash()) && input.index === 0)
							? [n]
							: []
					);
					await assert.rejects(
						wallet[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							candidate,
							indices,
							prevouts
						)
					);
					const receipt = await wallet[i].retainSpliceExits(
						ctx[i],
						views[i],
						txs
					);
					await assert.rejects(
						wallet[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							candidate,
							[0, ...indices],
							prevouts
						)
					);
					await assert.rejects(
						wallet[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							candidate,
							indices,
							{
								...prevouts,
								values: prevouts.values.map((v, k) => (k === 0 ? v + 1n : v))
							}
						)
					);
					const fundingSigs = await wallet[i].signSpliceFunding(
						ctx[i],
						finalDigest,
						candidate,
						indices,
						prevouts
					);
					assert.deepEqual(
						await wallet[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							candidate,
							indices,
							prevouts
						),
						fundingSigs
					);
					assert.equal(fundingSigs.length, indices.length);
					for (const [k, stack] of fundingSigs.entries()) {
						const n = indices[k];
						if (stack.length === 1)
							assert(
								ecc.verifySchnorr(
									candidate.hashForWitnessV1(
										n,
										prevouts.scripts,
										prev.map((o) => o.value),
										0
									),
									prev[n].script.subarray(2),
									stack[0]
								)
							);
						else
							assert(
								ecc.verify(
									candidate.hashForWitnessV0(
										n,
										bitcoinPayments.p2pkh({ pubkey: pub(77) }).output!,
										3000,
										1
									),
									pub(77),
									script.signature.decode(stack[0]).signature
								)
							);
					}
					assert.deepEqual(
						loadWalletSpliceExits(
							devices[i].store,
							ctx[i].channelId,
							hex(finalDigest)
						),
						receipt
					);
					assert.equal(
						loadWalletSpliceDepth(
							devices[i].store,
							ctx[i].channelId,
							hex(finalDigest),
							'candidate'
						),
						2
					);
					assert.equal(
						loadWalletSpliceDepth(
							devices[i].store,
							ctx[i].channelId,
							hex(finalDigest),
							'parent'
						),
						3
					);
					for (const b of ['parent', 'candidate'] as const) {
						assert.equal(receipt[b].localCommitment, txs[b].local.toHex());
						assert.equal(receipt[b].remoteCommitment, txs[b].remote.toHex());
						assert.equal(receipt[b].localRecovery.ownedOutputIndex, 0);
						assert.equal(receipt[b].remoteRecovery.ownedOutputIndex, 1);
						assert.deepEqual(
							receipt[b].remoteRecovery.toRemote,
							verified[i][b].remote.toRemote
						);
					}
				}
				if (scenario === 'bitcoin') {
					const updateDigest = Buffer.alloc(32, 96);
					const rounds = devices.map((d, i): UpdateRound => {
						const receipt = loadWalletSpliceExits(
							d.store,
							ctx[i].channelId,
							hex(finalDigest)
						);
						return {
							channelId: ctx[i].channelId,
							stateNumber: 1n,
							digest: updateDigest,
							localIsInitiator: i === 0,
							changes: [{ kind: 'fee', feeratePerKw: 250 }],
							terms: {
								localBasepoints: base(i),
								remoteBasepoints: base(1 - i),
								commitmentFeeratePerKw: 250,
								localToSelfDelay: 12,
								remoteToSelfDelay: 12,
								localDustLimitSatoshis: 354,
								remoteDustLimitSatoshis: 354
							},
							members: [receipt.parent, receipt.candidate].map((b, n) => {
								const tx = Transaction.fromHex(b.funding.fundingTxHex),
									amount = n ? 525 : 550;
								return {
									outpoint: b.fundingTxid + ':' + b.outputIndex,
									funding: b.funding,
									fundingRoot: unhex(b.fundingRoot),
									fundingProofs: unhex(b.fundingProofs),
									local: view(i, i, 1, tx, [], amount),
									remote: view(i, 1 - i, 1, tx, [], amount)
								};
							})
						};
					});
					await assert.rejects(
						wallet[0].signAssetUpdateViews({
							...rounds[0],
							members: rounds[0].members.slice(0, 1)
						})
					);
					// Each receipt padded past the one-object bound in a field no
					// inventory reader decodes (#245): the round's inventory reads
					// it, and the round secures. The rows go back after it.
					const exitsKey = (i: number): string =>
						spliceNamespace + spliceKey(ctx[i].attempt) + 'exits';
					const kept = devices.map((d, i) =>
						d.store.transaction((tx) => tx.get(exitsKey(i)))
					);
					const padded = devices.map((d, i) =>
						padRetainedReceipt(
							d.store,
							ctx[i].attempt,
							loadWalletSpliceExits(d.store, ctx[i].channelId, hex(finalDigest))
						)
					);
					const joint = tuple(
						await Promise.all(
							wallet.map((w, i) => w.signAssetUpdateViews(rounds[i]))
						)
					);
					const partials = tuple(
						await Promise.all(
							wallet.map((w, i) =>
								w.signAssetUpdateHtlcs(rounds[i], joint, {
									signHtlc: () => {
										throw Error('Unexpected HTLC');
									}
								})
							)
						)
					);
					for (const i of [0, 1]) {
						const e = await wallet[i].verifyAssetUpdateViews(
							rounds[i],
							joint,
							partials
						);
						const signed = e.map((x, n) => {
							const m = rounds[i].members[n],
								f = Transaction.fromHex(m.funding.fundingTxHex),
								priv = fundingPrivateKey(n ? newKeys : oldKeys, m.fundingRoot);
							const full = (side: 'local' | 'remote') => {
								const tx = m[side].tx.clone(),
									c = tapchannelmsg.decodeCommitment(x[side].proofs);
								tx.outs = c.localAssets[0].proof.anchorTx.txOut.map((o) => ({
									value: Number(o.value),
									script: o.pkScript
								}));
								if (side === 'local')
									tx.setWitness(0, [
										Buffer.from(
											ecc.signSchnorr(
												tx.hashForWitnessV1(
													0,
													[f.outs[0].script],
													[f.outs[0].value],
													0
												),
												priv
											)
										)
									]);
								return tx;
							};
							return {
								outpoint: x.outpoint,
								local: full('local'),
								remote: full('remote'),
								localEvidence: x.local,
								remoteEvidence: x.remote
							};
						});
						await assert.rejects(
							wallet[i].retainAssetUpdateViews(rounds[i], signed.slice(1))
						);
						await wallet[i].retainAssetUpdateViews(rounds[i], signed);
						for (const a of signed)
							assert.equal(
								loadWalletUpdateReceipt(
									devices[i].store,
									ctx[i].channelId,
									hex(updateDigest),
									'1',
									a.outpoint
								).localCommitment,
								a.local.toHex()
							);
					}
					for (const [i, d] of devices.entries()) {
						assert.equal(
							d.store.transaction((tx) => tx.get(exitsKey(i))),
							padded[i]
						);
						d.store.transaction((tx) => tx.put(exitsKey(i), kept[i]!));
					}
				}
				await opened.env.wallet.broadcast(proof.decodeTx(candidate.toBuffer()));
				const block = await opened.env.chain.waitForConfirmation(
					proof.decodeTx(candidate.toBuffer()),
					2
				);
				const blockHash = Buffer.from(proof.blockHash(block.header))
					.reverse()
					.toString('hex');
				const RECEIPTS =
					/^Error: Funding, withdrawal or change receipt differs from the signed splice$/;
				// The confirm's files from a version 2 bundle (#245): the funding's
				// from the bundle, this side's own from its rows, each under its own
				// output and issuance; the peer's are not looked for. Each change is
				// undone after its refusal.
				const refusesOtherFiles = async (
					i: number,
					observation: WalletSpliceObservation
				): Promise<void> => {
					const store = devices[i].store,
						at = spliceNamespace + spliceKey(ctx[i].attempt);
					const put = (key: string, value: Buffer): void =>
						store.transaction((tx) =>
							tx.put(at + key, JSON.stringify(bytes(value)))
						);
					const drop = (key: string): void =>
						store.transaction((tx) => tx.remove(at + key));
					const receipt = loadWalletSpliceExits(
						store,
						ctx[i].channelId,
						hex(finalDigest)
					);
					const listed = JSON.parse(
						unhex(receipt.candidate.fundingProofs).toString('utf8')
					) as { attempt: string; files: string[] };
					const bundleOf = (files: string[]): void => {
						const r = copyJson(receipt);
						r.candidate.fundingProofs = hex(
							pack({
								version: 2,
								purpose: 'splice',
								attempt: listed.attempt,
								files
							})
						);
						put('exits', spliceReceiptBytes(r));
					};
					const keyOf = (file: string): string => {
						const tip = proof.fileLastProof(
							proof.decodeFile(Buffer.from(file, 'base64'))
						);
						return (
							tip.inclusionProof.outputIndex +
							'/' +
							hex(asset.assetId(tip.asset))
						);
					};
					const [[change, file]] = [
						...ownSpliceRows(devices[0].store, ctx[0].attempt)
					];
					const cases: [string, () => void, RegExp][] =
						i === 0
							? [
									[
										'a missing own row',
										(): void => drop('own/' + change),
										/^Error: Incomplete splice receipts$/
									],
									[
										'the own file under another output',
										(): void => {
											drop('own/' + change);
											put('own/9/' + change.split('/')[1], file);
										},
										RECEIPTS
									],
									[
										'the own file in the bundle',
										(): void => {
											drop('own/' + change);
											bundleOf([...listed.files, bytes(file)]);
										},
										RECEIPTS
									],
									[
										'a funding file as an own row',
										(): void => {
											bundleOf(listed.files.slice(1));
											put(
												'own/' + keyOf(listed.files[0]),
												Buffer.from(listed.files[0], 'base64')
											);
										},
										RECEIPTS
									]
								]
							: [
									[
										"the peer's change file",
										(): void => put('own/' + change, file),
										RECEIPTS
									]
								];
					for (const [name, edit, text] of cases) {
						const kept = store.transaction(
							(tx) => new Map(tx.keys(at).map((k) => [k, tx.get(k)!]))
						);
						edit();
						await assert.rejects(
							wallet[i].verifySpliceFunding(observation),
							(error: unknown) => {
								assert.match(String(error), text, name);
								return true;
							}
						);
						store.transaction((tx) => {
							for (const k of tx.keys(at)) if (!kept.has(k)) tx.remove(k);
							for (const [k, v] of kept) tx.put(k, v);
						});
					}
				};
				const confirmed: unknown[] = [];
				const nextContexts: import('../src/lightning-dual-splice').WalletSpliceContext[] =
					[];
				const observations: import('../src/lightning-dual-splice-adoption').WalletSpliceObservation[] =
					[];
				const states: { needsReconciliation: boolean }[] = [];
				for (let i = 0; i < 2; i++) {
					const device = devices[i],
						provider = wallet[i];
					const anchor = {
						channelId: ctx[i].channelId,
						finalDigest: hex(finalDigest),
						fundingTxid: candidate.getId(),
						fundingOutputIndex: 0,
						blockHash,
						blockHeight: block.height
					};
					const state = {
						...anchor,
						localBlockHash: undefined as string | undefined,
						peerFundingTxid: undefined as string | undefined,
						adopted: false,
						needsReconciliation: false
					};
					const observation = { ...anchor, currentLock: () => state };
					let fundingSpent = true;
					const before = device.wallet.chain.isAnchorUnspent.bind(
						device.wallet.chain
					);
					device.wallet.chain.isAnchorUnspent = async (op, pk) =>
						op.hash.equals(candidate.getHash())
							? !(fundingSpent && op.index === 0) &&
								!!candidate.outs[op.index]?.script.equals(pk)
							: before(op, pk);
					await assert.rejects(
						provider.verifySpliceFunding({
							...observation,
							blockHash: '00'.repeat(32)
						})
					);
					await assert.rejects(
						provider.verifySpliceFunding(observation),
						/already been spent/
					);
					fundingSpent = false;
					if (scenario === 'deposit') await refusesOtherFiles(i, observation);
					await provider.verifySpliceFunding(observation);
					await assert.rejects(provider.confirmSpliceFunding(observation));
					state.localBlockHash = blockHash;
					state.peerFundingTxid = candidate.getId();
					state.adopted = true;
					const commit = device.wallet.stores.commitAssetTransition!.bind(
						device.wallet.stores
					);
					device.wallet.stores.commitAssetTransition = async (transition) => {
						assert(await commit(transition));
						throw Error('Interrupted after atomic receipt write');
					};
					await assert.rejects(
						provider.confirmSpliceFunding(observation),
						/Interrupted after atomic receipt/
					);
					device.wallet.stores.commitAssetTransition = commit;
					if (scenario === 'interrupted reorg') {
						state.needsReconciliation = true;
						await provider.retractSpliceFunding(observation);
						await provider.retractSpliceFunding(observation);
						const imported = (await device.stores.assets.listAssets()).filter(
							(r) => r.anchorOutPoint.startsWith(candidate.getId() + ':')
						);
						assert(
							imported.length >= 2 && imported.every((r) => r.spentExternally)
						);
						continue;
					}

					await provider.confirmSpliceFunding(observation);
					await provider.confirmSpliceFunding(observation);
					fundingSpent = true;
					await provider.verifySpliceFunding(observation);
					await assert.rejects(
						provider.verifySpliceFunding({
							...observation,
							blockHash: '11'.repeat(32)
						})
					);
					fundingSpent = false;
					const candidatePoint = { hash: candidate.getHash(), index: 0 };
					const after = (await device.stores.assets.listAssets()).filter(
						(r) => r.anchorOutPoint === candidate.getId() + ':0'
					);
					assert.deepEqual(after.map((r) => r.amount).sort(), [
						'250',
						mode === 'deposit' ? '480' : mode === 'withdrawal' ? '360' : '410'
					]);
					const nonfunding = (await device.stores.assets.listAssets()).filter(
						(r) =>
							r.anchorOutPoint.startsWith(candidate.getId() + ':') &&
							!r.watchOnly
					);
					if (i === 0 && mode !== 'bitcoin') {
						assert.equal(nonfunding.length, 1);
						assert.equal(
							nonfunding[0].amount,
							mode === 'deposit' ? '520' : '50'
						);
						assert(
							nonfunding[0].scriptKeyDescriptor &&
								nonfunding[0].anchorKeyDescriptor &&
								!nonfunding[0].spentExternally
						);
					} else assert.equal(nonfunding.length, 0);
					assert(after.every((r) => r.watchOnly && !r.spentExternally));
					confirmed.push(
						await importedAt(device.wallet.stores, candidate.getId())
					);
					const next = {
						...ctx[i],
						attempt: Buffer.alloc(32, 91),
						oldOutpoint: candidatePoint,
						currentParent: () => ({
							walletGeneration: 4 as const,
							stateNumber: 0n,
							oldOutpoint: candidatePoint
						})
					};
					nextContexts.push(next);
					observations.push(observation);
					states.push(state);
				}
				if (scenario === 'interrupted reorg') return;
				// Either bundle form imports the same records and files (#245):
				// each version 1 scenario runs after its twin of this build.
				if (form === 2 && scenario === mode)
					twins.set(mode, JSON.stringify(confirmed));
				if (form === 1) {
					const twin = twins.get(mode);
					assert(twin, 'the ' + mode + ' scenario runs before this one');
					assert.equal(JSON.stringify(confirmed), twin);
				}
				if (
					scenario === 'deposit with restored wallets' ||
					scenario === 'withdrawal with restored wallets'
				) {
					const afterSplice = devices.map((d) => assetLightningBackup(d.store));
					const receipts = devices.map((d) =>
						loadWalletSpliceExits(d.store, d.local.channelId, hex(finalDigest))
					);
					// The restored payouts read version 2 bundles (#245).
					for (const r of receipts)
						assert.equal(
							fundingFiles(unhex(r.candidate.fundingProofs)).version,
							2
						);
					await recoverFromSpliceBackups(
						opened,
						devices,
						mode === 'deposit'
							? [beforeSplice[0], afterSplice[1]]
							: [afterSplice[0], beforeSplice[1]],
						receipts,
						[mode === 'deposit' ? 480n : 360n, 250n]
					);
					return;
				}
				const nextRaw = tuple(
					await Promise.all(
						wallet.map((p, i) => p.proposeSplice(nextContexts[i]))
					)
				);
				const second = await Promise.all(
					wallet.map((p, i) =>
						p.prepareSplice(
							nextContexts[i],
							nextRaw,
							{ fundingKeys: [pub(73), pub(74)], lockTime: 0, minimumDepth: 3 },
							Buffer.alloc(32, 95)
						)
					)
				);
				const nextConsent = tuple(
					await Promise.all(second.map((p) => p.consent()))
				);
				const nextAuth = tuple(
					await Promise.all(second.map((p) => p.authorize(nextConsent)))
				);
				const nextTx = await Promise.all(
					second.map((p) => p.finalize(nextConsent, nextAuth))
				);
				assert.deepEqual(nextTx[0], nextTx[1]);
				// The next splice, planned by this build, finalizes version 2 from
				// either parent form (#245).
				assert.equal(fundingFiles(nextTx[0].fundingProofs).version, 2);
				assert(
					proof
						.decodeTx(nextTx[0].transaction)
						.txIn.some(
							(i) =>
								i.prevOut.hash.equals(candidate.getHash()) &&
								i.prevOut.index === 0
						)
				);
				for (let i = 0; i < 2; i++) {
					const device = devices[i],
						provider = wallet[i],
						observation = observations[i];
					await assert.rejects(provider.retractSpliceFunding(observation));
					states[i].needsReconciliation = true;
					await provider.retractSpliceFunding(observation);
					await provider.retractSpliceFunding(observation);
					assert(
						(await device.stores.assets.listAssets())
							.filter((r) =>
								r.anchorOutPoint.startsWith(candidate.getId() + ':')
							)
							.every((r) => r.spentExternally)
					);
					await assert.rejects(provider.proposeSplice(nextContexts[i]));
				}
			}
		);
});

/** The opened channel's exit trees, as the scenarios above give the fixture. */
const openedTrees = (
	holder: number,
	index: number
): {
	internalKey: Buffer;
	nonAssetLeaves: { script: Buffer; leafVersion: number }[];
} => {
	const t = trees(holder);
	const leaves =
		index === 0 ? [t.local.delay, t.local.revoke] : [t.remote.spend];
	return {
		internalKey: normalized(leaves[0].controlBlock.subarray(1, 33)),
		nonAssetLeaves: leaves.map((l) => ({
			script: l.script,
			leafVersion: l.leafVersion
		}))
	};
};
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
/** The engine's text for a receipt whose balance output is not its rebuilt commitment's. */
const BALANCE_OUTPUT =
	'Asset recovery balance output differs from the reconstructed commitment';
interface EmptySideSplice {
	opened: Awaited<ReturnType<typeof openingFixture>>;
	devices: Awaited<
		ReturnType<Awaited<ReturnType<typeof openingFixture>>['device']>
	>[];
	wallet: DualFundingWallet[];
	ctx: WalletSpliceContext[];
	views: WalletSpliceExitViews[];
	verified: WalletSpliceAuxiliaryExits[];
	txs: WalletSpliceExactCommitments[];
	receipts: WalletSpliceExitReceipt[];
	channels: ReturnType<typeof engineChannel>[];
}
/**
 * A splice at state 0 of FX's one-issuance opening (410 units the
 * initiator's, 250 the acceptor's), whose funding transaction the engine's
 * opening checks take (GFX's change outputs are below its dust floor), in
 * which side `empty` (0 the initiator) withdraws all its units, its
 * candidate balance `sats` and the rest the other side's. The candidate's
 * views are the engine's own, from the builder its splice round gives the
 * host its views by; the parent's are the scenarios' above, both sides
 * holding units. Both devices sign, verify and retain their four
 * commitments.
 */
async function emptySideSplice(
	engine: SpliceRecoveryEngine,
	empty: 0 | 1,
	sats: number,
	tag: number
): Promise<EmptySideSplice> {
	const opened = await openingFixture(
		{
			fundingInternalKey: fundingInternal(oldKeys),
			fundingValue: 20_000n,
			trees: openedTrees
		},
		true
	);
	const devices = await Promise.all([opened.device(0, 4), opened.device(1, 4)]);
	await Promise.all(devices.map((d) => d.importConfirmed(true)));
	const units = [410n, 250n],
		ids = [opened.idA, opened.idB];
	const ctx = devices.map((d): WalletSpliceContext => {
		const parent = { ...d.query, walletGeneration: 4 as const };
		return {
			...parent,
			attempt: Buffer.alloc(32, tag),
			currentParent: (): typeof parent => ({ ...parent })
		};
	});
	const wallet = devices.map(
		(d, i) =>
			new DualFundingWallet(
				d.wallet,
				d.store,
				{
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('unexpected opening');
					},
					selectSplice: async (): ReturnType<SelectWalletSplice> =>
						i === empty
							? {
									assets: [{ assetId: ids[i], delta: -units[i] }],
									relativeSatoshis: -1250n,
									maximumFeeSats: 250n
								}
							: { assets: [], relativeSatoshis: 0n, maximumFeeSats: 250n }
				},
				{
					fetchProvenance: async (): Promise<never> => {
						throw Error('Unexpected external history');
					}
				}
			)
	);
	const raw = tuple(
		await Promise.all(wallet.map((w, i) => w.proposeSplice(ctx[i])))
	);
	const layout = Buffer.alloc(32, tag + 1),
		finalDigest = Buffer.alloc(32, tag + 2);
	const plans = await Promise.all(
		wallet.map((w, i) =>
			w.prepareSplice(
				ctx[i],
				raw,
				{
					fundingKeys: tuple(newKeys.map(pub)),
					lockTime: 0,
					minimumDepth: 2
				},
				layout
			)
		)
	);
	const consent = tuple(await Promise.all(plans.map((p) => p.consent())));
	const auth = tuple(await Promise.all(plans.map((p) => p.authorize(consent))));
	const funded = await Promise.all(plans.map((p) => p.finalize(consent, auth)));
	const old = Transaction.fromBuffer(proof.encodeTx(opened.result.transaction)),
		candidate = Transaction.fromBuffer(funded[0].transaction);
	// The host's own funding index of the candidate.
	const index = readSpliceRecord<FinalOpeningFunding>(
		devices[0].store,
		spliceKey(ctx[0].attempt) + 'final'
	).fundingIndex;
	const capacity = candidate.outs[index].value;
	const balance = [0, 1].map((i) =>
		BigInt(i === empty ? sats : capacity - sats)
	);
	const channels = [0, 1].map((i) =>
		engineChannel(engine, opened, i, [oldKeys[0], oldKeys[1]])
	);
	const views = devices.map((_, i): WalletSpliceExitViews => {
		const funding = (
			tx: Transaction,
			nums: number[],
			at: number
		): WalletSpliceExitViews['parent']['funding'] => ({
			fundingTxHex: tx.toHex(),
			fundingOutputIndex: at,
			localFundingPubkey: hex(pub(nums[i])),
			remoteFundingPubkey: hex(pub(nums[1 - i])),
			localFundingKeyIndex: 11 + i
		});
		const ref = funding(candidate, newKeys, index);
		const balances = {
			localBalanceMsat: balance[i] * 1000n,
			remoteBalanceMsat: balance[1 - i] * 1000n
		};
		const engineView = (holder: 'local' | 'remote'): SpliceHolderView => {
			const at = point(holder === 'local' ? i : 1 - i, 0);
			const v = engine.buildAssetSpliceCommitment(
				channels[i].opening,
				channels[i].terms,
				holder,
				at,
				0n,
				balances,
				[],
				ref,
				Buffer.from(opened.result.fundingRoot),
				{ fundingRoot: Buffer.from(funded[i].fundingRoot) }
			);
			return {
				tx: v.tx,
				outputMap: v.outputMap,
				keys: v.keys,
				toSelfDelay: v.toSelfDelay,
				point: at,
				...balances,
				htlcs: []
			};
		};
		return {
			layoutDigest: layout,
			finalDigest,
			// The engine's payment basepoints, in splice order.
			paymentBasepoints: [bp(0).paymentBasepoint, bp(1).paymentBasepoint],
			fundingFeeratePerkw: 250,
			parent: {
				funding: funding(old, oldKeys, 0),
				local: holderView(i, old, 0, 550, 600),
				remote: holderView(1 - i, old, 0, 550, 600)
			},
			candidate: {
				funding: ref,
				local: engineView('local'),
				remote: engineView('remote')
			}
		};
	});
	const signatures = tuple(
		await Promise.all(wallet.map((w, i) => w.signSpliceExits(ctx[i], views[i])))
	);
	const verified = await Promise.all(
		wallet.map((w, i) => w.verifySpliceExits(ctx[i], views[i], signatures))
	);
	const txs = devices.map((_, i): WalletSpliceExactCommitments => {
		const keys = {
			parent: fundingPrivateKey(oldKeys, opened.result.fundingRoot),
			candidate: fundingPrivateKey(newKeys, funded[i].fundingRoot)
		};
		const branch = (
			b: 'parent' | 'candidate'
		): WalletSpliceExactCommitments['parent'] => {
			const tx = b === 'parent' ? old : candidate,
				at = b === 'parent' ? 0 : index;
			return {
				local: exact(
					views[i][b].local,
					verified[i][b].local,
					tx,
					at,
					keys[b],
					true
				),
				remote: exact(
					views[i][b].remote,
					verified[i][b].remote,
					tx,
					at,
					keys[b],
					false
				)
			};
		};
		return { parent: branch('parent'), candidate: branch('candidate') };
	});
	const receipts = await Promise.all(
		wallet.map((w, i) => w.retainSpliceExits(ctx[i], views[i], txs[i]))
	);
	return {
		opened,
		devices,
		wallet,
		ctx,
		views,
		verified,
		txs,
		receipts,
		channels
	};
}

describe('a splice receipt names the balance output of a holder without units (#211)', function () {
	this.timeout(120000);
	const holders = ['local', 'remote'] as const;
	for (const [n, c] of (
		[
			{ name: 'the initiator, its balance above dust', empty: 0, sats: 5000 },
			{ name: 'the acceptor, its balance above dust', empty: 1, sats: 5000 },
			{ name: 'the acceptor, its balance trimmed', empty: 1, sats: 100 }
		] as const
	).entries())
		it(
			"each recovery names the device's own balance output from the map, the engine accepting it, when the side without units is " +
				c.name,
			async function () {
				if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
				// An engine with asset splices has the check: a module the deep
				// requires no longer find fails the pin here, never skips it.
				const engine = spliceRecoveryEngine();
				assert.ok(engine, "The engine's splice recovery check did not load");
				const trimmed = c.sats < 546;
				const w = await emptySideSplice(engine, c.empty, c.sats, 0xa1 + 4 * n);
				for (let i = 0; i < 2; i++) {
					const receipt = w.receipts[i],
						v = w.views[i].candidate;
					// The stored row is the codec's bytes of the receipt (#245).
					const row = spliceEvidence(
						w.devices[i].store,
						spliceKey(w.ctx[i].attempt) + 'exits'
					);
					assert.ok(row && unbytes(row).equals(spliceReceiptBytes(receipt)));
					const recovery = (
						h: 'local' | 'remote'
					): 'localRecovery' | 'remoteRecovery' =>
						h === 'local' ? 'localRecovery' : 'remoteRecovery';
					// This device's own balance output on each holder's commitment:
					// its to_local on its own, its to_remote on its peer's.
					const own = {
						local: v.local.outputMap.toLocal,
						remote: v.remote.outputMap.toRemote
					};
					for (const h of holders) {
						// The side without units holds none on either holder's
						// commitment: the holder's own units are its proofs' local.
						const owner = h === 'local' ? i : 1 - i;
						const proofs = tapchannelmsg.decodeCommitment(
							unhex(w.verified[i].candidate[h].proofs)
						);
						assert.equal(
							(owner === c.empty ? proofs.localAssets : proofs.remoteAssets)
								.length,
							0
						);
						assert.equal(
							receipt.candidate[recovery(h)].ownedOutputIndex,
							own[h] ?? null,
							'device ' + i + ' ' + h
						);
						// The side without units: its outputs named above dust and
						// none when trimmed; the other side's both named.
						assert.equal(
							own[h] === undefined,
							i === c.empty && trimmed,
							'device ' + i + ' ' + h + ' output'
						);
					}
					// The parent, both sides holding units, as the scenarios above.
					assert.equal(receipt.parent.localRecovery.ownedOutputIndex, 0);
					assert.equal(receipt.parent.remoteRecovery.ownedOutputIndex, 1);
					// The engine's own check of each holder, at state 0, accepts it.
					const { opening, terms } = w.channels[i];
					const root = hex(w.opened.result.fundingRoot);
					for (const h of holders)
						engine.spliceRecoveryView(
							opening,
							terms,
							root,
							copyJson(receipt.candidate),
							h,
							'0'
						);
					if (i !== c.empty) continue;
					// On the side without units it refuses the other rule's answer.
					for (const h of holders) {
						const other = copyJson(receipt.candidate);
						other[recovery(h)] = {
							...other[recovery(h)],
							ownedOutputIndex: trimmed ? 0 : null
						};
						assert.throws(
							() =>
								engine.spliceRecoveryView(opening, terms, root, other, h, '0'),
							{ message: BALANCE_OUTPUT },
							'device ' + i + ' ' + h + ' other rule'
						);
					}
				}
			}
		);
	it("a holder's units stay all at its balance output: views bound again with the parent's balance outputs swapped are refused with the units text, before any receipt", async function () {
		if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
		// An engine with asset splices has the check: a module the deep
		// requires no longer find fails the pin here, never skips it.
		const engine = spliceRecoveryEngine();
		assert.ok(engine, "The engine's splice recovery check did not load");
		const w = await emptySideSplice(engine, 1, 5000, 0xb1);
		const i = 0,
			store = w.devices[i].store;
		// The views' binding gone, as a corrupted store would lose it.
		store.transaction((tx) =>
			tx.remove(spliceNamespace + spliceKey(w.ctx[i].attempt) + 'exit-binding')
		);
		const parent = w.views[i].parent;
		const swapped: WalletSpliceExitViews = {
			...w.views[i],
			parent: {
				...parent,
				local: {
					...parent.local,
					outputMap: { ...parent.local.outputMap, toLocal: 1, toRemote: 0 }
				}
			}
		};
		await assert.rejects(
			w.wallet[i].retainSpliceExits(w.ctx[i], swapped, w.txs[i]),
			{
				message: 'Commitment payout ownership differs from the retained proofs'
			}
		);
		assert.deepEqual(
			loadWalletSpliceExits(
				store,
				w.ctx[i].channelId,
				hex(w.views[i].finalDigest)
			),
			w.receipts[i]
		);
	});
});
