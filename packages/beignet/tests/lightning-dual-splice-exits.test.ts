import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import {
	Transaction,
	Psbt,
	payments as bitcoinPayments,
	script
} from 'bitcoinjs-lib';
import { proof, tapchannelmsg } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import { isSpliceParentObservationPending } from '../src/lightning-dual-splice-proposal';
import { hex, normalized, unhex } from '../src/lightning-dual-funding-data';
import {
	openingScripts,
	type AssetOpenPair,
	type IAssetOpenExit
} from '../src/lightning-engine';
import {
	loadWalletSpliceExits,
	loadWalletSpliceDepth,
	type SpliceHolderView,
	type WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import {
	fundingInternal,
	fundingPrivateKey
} from './lightning-dual-splice-test-keys';
import { base, view } from './lightning-dual-update-fixture';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import { openingFixture } from './lightning-dual-splice-fixture';
import { assetLightningBackup } from '../src/lightning-backup';
import { recoverFromSpliceBackups } from './lightning-dual-backup-fixture';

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
		'withdrawal with restored wallets'
	] as const)
		it(
			'retains, adopts and retracts all four verified commitments on both devices for ' +
				scenario,
			async function () {
				const mode =
					scenario === 'deposit with restored wallets'
						? 'deposit'
						: scenario === 'interrupted reorg' ||
							  scenario === 'withdrawal with restored wallets'
							? 'withdrawal'
							: scenario;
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
				}
				await opened.env.wallet.broadcast(proof.decodeTx(candidate.toBuffer()));
				const block = await opened.env.chain.waitForConfirmation(
					proof.decodeTx(candidate.toBuffer()),
					2
				);
				const blockHash = Buffer.from(proof.blockHash(block.header))
					.reverse()
					.toString('hex');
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
				if (
					scenario === 'deposit with restored wallets' ||
					scenario === 'withdrawal with restored wallets'
				) {
					const afterSplice = devices.map((d) => assetLightningBackup(d.store));
					const receipts = devices.map((d) =>
						loadWalletSpliceExits(d.store, d.local.channelId, hex(finalDigest))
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
