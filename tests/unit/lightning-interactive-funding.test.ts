import { expect } from 'chai';
import * as asset from '../../src/asset';
import * as proof from '../../src/proof';
import * as tapsend from '../../src/tapsend';
import * as tappsbt from '../../src/tappsbt';
import * as keychain from '../../src/keychain';
import * as garden from '../../src/tapgarden';
import * as lightning from '../../src/lightning';
import {
	channelFundingSpendWitness,
	createScriptTree
} from '../../src/tapchannel/scripts';
import { newEnv, TestKeys } from './tapgarden_fixtures';

async function fixture(reissuance = false) {
	const e = newEnv(),
		bob = new TestKeys(Buffer.alloc(32, 9));
	let groupKey: Buffer | undefined;
	let groupProof: proof.File | undefined;
	if (reissuance) {
		await e.minter.queue({
			name: 'joint-group-anchor',
			type: asset.AssetType.Normal,
			amount: 1n,
			newGroup: true
		});
		const anchorBatch = await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(anchorBatch.batchId);
		const [anchor] = await e.stores.assets.listAssets();
		groupKey = Buffer.from(anchor.groupKey!, 'hex');
		groupProof = proof.decodeFile(
			(await e.stores.proofs.getProofFile(
				anchor.assetId,
				anchor.scriptKey,
				anchor.anchorOutPoint
			))!
		);
	}
	await e.minter.queue({
		name: 'joint-funding',
		type: asset.AssetType.Normal,
		amount: 1000n,
		...(groupKey ? { groupKey } : {})
	});
	const batch = await e.minter.finalize({ feeRate: 1 });
	await e.minter.waitForConfirmation(batch.batchId);
	const record = (await e.stores.assets.listAssets()).find(
		(item) => item.name === 'joint-funding'
	)!;
	const history = proof.decodeFile(
		(await e.stores.proofs.getProofFile(
			record.assetId,
			record.scriptKey,
			record.anchorOutPoint
		))!
	);
	const genesis = proof.decodeProof(
		history.proofs[history.proofs.length - 1].proofBytes
	);
	const keys = [e.keys, bob],
		scripts = await Promise.all(keys.map((k) => k.deriveNextKey(212))),
		anchors = await Promise.all(keys.map((k) => k.deriveNextKey(212)));
	const derivations = scripts.map((raw) => ({
		rawKey: keychain.toPsbtKeyDescriptor(raw),
		tweak: Buffer.alloc(0)
	}));
	const allocations = scripts.map((s, i) => ({
		type: tapsend.AllocationType.ToLocal,
		amount: i ? 400n : 600n,
		outputIndex: i,
		internalKey: anchors[i].pubKey,
		assetVersion: 1,
		genScriptKey: tapsend.staticScriptKeyGen({
			pubKey: proof.taprootOutputKey(s.pubKey, Buffer.alloc(0)),
			tweakedScriptKey: derivations[i]
		})
	}));
	const packet = tapsend.distributeCoins(
		[genesis],
		allocations,
		'taprt',
		true,
		tappsbt.VPacketVersion.V1
	)[0];
	tappsbt.setInputAsset(packet, 0, genesis.asset, {
		rawKey: keychain.toPsbtKeyDescriptor(
			garden.keyFromRecord(record.scriptKeyDescriptor!)
		),
		tweak: Buffer.alloc(0)
	});
	tapsend.prepareOutputAssets(packet);
	await tapsend.signVirtualTransaction(packet, e.keys);
	const commitments = tapsend.createOutputCommitments([packet], {
			spenderLeaves: true
		}),
		template = tapsend.prepareAnchoringTemplate([packet]);
	tapsend.updateTaprootOutputKeys(template, packet, commitments);
	await e.wallet.broadcast(template.tx);
	const block = await e.chain.waitForConfirmation(template.tx);
	const verification: proof.VerifierContext = {
		chainLookup: e.chain,
		headerVerifier: (h, n) => e.chain.verifyHeader(h, n),
		groupVerifier: async () => undefined
	};
	const contributions: lightning.InteractiveAssetContribution[] = [];
	for (let i = 0; i < 2; i++) {
		const p = tapsend.createProofSuffix({
			finalTx: template.tx,
			template,
			block,
			vPkt: packet,
			outputCommitments: commitments,
			outIndex: i
		});
		const file = proof.decodeFile(proof.encodeFile(history));
		proof.appendProof(file, p);
		await proof.verifyFile(file, verification);
		const change = await keys[i].deriveNextKey(212),
			anchor = await keys[i].deriveNextKey(212);
		contributions.push({
			owner: i ? 'responder' : 'initiator',
			inputs: [
				{
					input: { proof: p, scriptKey: derivations[i], anchorKey: anchors[i] },
					provenance: file
				}
			],
			assets: [{ assetId: asset.assetId(p.asset), amount: i ? 200n : 300n }],
			changeScriptKey: {
				rawKey: keychain.toPsbtKeyDescriptor(change),
				tweak: Buffer.alloc(0)
			},
			changeAnchorKey: anchor
		});
	}
	const terms: lightning.InteractiveAssetFundingTerms = {
		sessionId: Buffer.alloc(32, 17),
		kind: 'dual',
		initiator: scripts[0].pubKey,
		responder: scripts[1].pubKey,
		fundingSatoshis: 100000n,
		chainParamsHrp: 'taprt',
		stxo: true,
		spender: true,
		expiresAt: 9999999999n,
		...(groupKey ? { groupKey } : {})
	};
	const sign = async (plan: lightning.InteractiveAssetFundingPlan) => {
		const witnesses = plan.packets.map((p) =>
			p.inputs.map(() => [] as Buffer[])
		);
		for (let p = 0; p < plan.packets.length; p++)
			for (let side = 0; side < 2; side++) {
				const indexes = plan.inputOwners[p].flatMap((owner, index) =>
					owner === contributions[side].owner ? [index] : []
				);
				for (const result of await tapsend.signVirtualTransactionInputs(
					plan.packets[p],
					keys[side],
					indexes
				))
					witnesses[p][result.index] = result.witness;
			}
		return witnesses;
	};
	return { e, keys, contributions, terms, verification, sign, groupProof };
}
const rejects = async (p: Promise<unknown>, match: string) => {
	try {
		await p;
	} catch (e) {
		expect(String(e)).to.contain(match);
		return;
	}
	expect.fail('Expected rejection');
};
const eventually = async (check: () => boolean): Promise<void> => {
	const deadline = Date.now() + 5000;
	while (!check() && Date.now() < deadline)
		await new Promise((resolve) => setTimeout(resolve, 5));
	expect(check()).to.equal(true);
};

describe('Native interactive asset funding', () => {
	for (const leafCount of [undefined, 0, 1, 2])
		it(`merges real signatures and verifies provenance with ${
			leafCount === undefined ? 'no' : leafCount
		} Bitcoin-only leaves`, async () => {
			const f = await fixture();
			for (const c of f.contributions)
				await lightning.verifyInteractiveAssetContribution(f.terms, c, {
					verification: f.verification,
					isAnchorUnspent: async () => true
				});
			const plan = lightning.prepareInteractiveAssetFunding(
					f.terms,
					f.contributions
				),
				signatures = await f.sign(plan);
			const invalid = signatures.map((p) =>
				p.map((w) => w.map((b) => Buffer.from(b)))
			);
			invalid[0][0][0][0] ^= 1;
			expect(() =>
				lightning.completeInteractiveAssetFunding(plan, invalid)
			).to.throw();
			lightning.completeInteractiveAssetFunding(plan, signatures);
			expect(plan.initiatorAssetBalance).to.equal(300n);
			expect(plan.responderAssetBalance).to.equal(200n);
			expect(plan.outputs.map((o) => o.role)).to.deep.equal([
				'funding',
				'asset-change',
				'asset-change'
			]);
			const tx: proof.MsgTx = {
				version: 2,
				txIn: plan.inputs.map((i) => ({
					prevOut: { hash: proof.txid(i.prevTx), index: i.outputIndex },
					signatureScript: Buffer.alloc(0),
					witness: [],
					sequence: 0xfffffffd
				})),
				txOut: plan.outputs.map((o) => ({
					value: o.value,
					pkScript: o.script
				})),
				lockTime: 0
			};
			const internal = Buffer.from(
				'0250929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0',
				'hex'
			);
			// The prepared placeholder key is intentionally replaced by the final aggregate key.
			tx.txOut[0].pkScript = Buffer.concat([
				Buffer.from([0x51, 0x20]),
				proof.taprootOutputKey(internal, plan.fundingRoot).subarray(1)
			]);
			const noAssets: tapsend.Allocation[] = [];
			if (leafCount !== undefined) {
				const leaves = [
					{ leafVersion: 0xc0, script: Buffer.from([0x60, 0xb2, 0x75, 0x51]) },
					{ leafVersion: 0xc0, script: Buffer.from([0x51]) }
				].slice(0, leafCount);
				const bitcoinTree = leaves.length
					? createScriptTree(f.terms.initiator, leaves)
					: {
							internalKey: f.terms.initiator,
							taprootKey: proof.taprootOutputKey(
								f.terms.initiator,
								Buffer.alloc(0)
							)
					  };
				noAssets.push({
					type: tapsend.AllocationType.NoAssets,
					amount: 0n,
					assetVersion: 1,
					outputIndex: tx.txOut.length,
					btcAmount: 500n,
					internalKey: bitcoinTree.internalKey,
					nonAssetLeaves: leaves,
					sortTaprootKeyBytes: bitcoinTree.taprootKey.subarray(1)
				});
				tx.txOut.push({
					value: 500n,
					pkScript: Buffer.concat([
						Buffer.from([0x51, 0x20]),
						bitcoinTree.taprootKey.subarray(1)
					])
				});
			}
			await f.e.wallet.broadcast(tx);
			const block = await f.e.chain.waitForConfirmation(tx);
			const anchored = lightning.anchorInteractiveAssetFunding(plan, tx, {
				fundingInternalKey: internal,
				block,
				noAssetAllocations: noAssets
			});
			for (const output of anchored.outputs)
				await proof.verifyFile(output.provenance, f.verification);
			expect(anchored.fundingOutputs[0].amount).to.equal(500n);
			if (leafCount) {
				expect(() =>
					lightning.anchorInteractiveAssetFunding(plan, tx, {
						fundingInternalKey: internal,
						block,
						noAssetAllocations: [{ ...noAssets[0], nonAssetLeaves: [] }]
					})
				).to.throw('pays to another key');
			}
			const changed = proof.decodeTx(proof.encodeTx(tx));
			changed.txOut[1].value--;
			expect(() =>
				lightning.anchorInteractiveAssetFunding(plan, changed, {
					fundingInternalKey: internal
				})
			).to.throw('differs from signed plan');
		});

	it('binds contribution ownership and unspent anchors before resolving an unknown group', async () => {
		const f = await fixture(true);
		let resolutions = 0;
		const options = {
			verification: {
				...f.verification,
				groupVerifier: async (): Promise<void> => {
					throw new Error('unknown group');
				}
			},
			resolveGroupProof: async (): Promise<proof.File> => {
				resolutions++;
				return f.groupProof!;
			},
			isAnchorUnspent: async (): Promise<boolean> => true
		};
		const request = lightning.decodeInteractiveAssetFundingRequest(
			lightning.encodeInteractiveAssetFundingRequest({
				terms: f.terms,
				contribution: f.contributions[0]
			})
		);
		request.contribution.inputs[0].input.scriptKey!.rawKey.pubKey =
			f.contributions[1].inputs[0].input.scriptKey!.rawKey.pubKey;
		await rejects(
			lightning.verifyInteractiveAssetContribution(
				f.terms,
				request.contribution,
				options
			),
			'derivation differs'
		);
		await rejects(
			lightning.verifyInteractiveAssetContribution(
				f.terms,
				f.contributions[0],
				{ ...options, isAnchorUnspent: async (): Promise<boolean> => false }
			),
			'anchor is spent'
		);
		expect(resolutions).to.equal(0);
	});
	for (const grouped of [false, true])
		it(`replays a lost ${
			grouped ? 'grouped reissuance' : 'ungrouped'
		} owner signature across restart and retains the exact native signing boundary`, async () => {
			const f = await fixture(grouped),
				stores = [
					new lightning.MemoryLightningStore(),
					new lightning.MemoryLightningStore()
				],
				listeners: ((m: lightning.PeerMessage) => void)[] = [];
			const errors: unknown[] = [],
				reserved = new Set<string>(),
				released = new Set<string>();
			let refreshCalls = 0,
				corruptRefresh = false;
			let resolverAllowed = true,
				groupResolutions = 0;
			const refreshFile = async (file: proof.File): Promise<proof.File> => {
				const updated: proof.Proof[] = [];
				for (const item of file.proofs) {
					const p = proof.decodeProof(item.proofBytes),
						block = await f.e.chain.waitForConfirmation(p.anchorTx);
					p.blockHeader = block.header;
					p.blockHeight = block.height;
					p.txMerkleProof = proof.newTxMerkleProof(
						block.transactions!,
						block.txIndex!
					);
					p.additionalInputs = await Promise.all(
						p.additionalInputs.map(refreshFile)
					);
					updated.push(p);
				}
				return proof.newFile(file.version, updated);
			};
			let drop = true;
			let releasePrepare!: () => void;
			const prepareBarrier = new Promise<void>((resolve) => {
				releasePrepare = resolve;
			});
			const options = (
				side: number
			): lightning.InteractiveAssetFundingOptions => ({
				store: stores[side],
				localPeer: side ? f.terms.responder : f.terms.initiator,
				signer: f.keys[side],
				verification: grouped
					? {
							...f.verification,
							groupVerifier: async () => {
								throw new Error('fresh peer has no group');
							}
					  }
					: f.verification,
				resolveGroupProof: grouped
					? async (key) => {
							if (!resolverAllowed) throw new Error('group resolver disabled');
							expect(key).to.deep.equal(f.terms.groupKey);
							groupResolutions++;
							return refreshFile(f.groupProof!);
					  }
					: undefined,
				refreshProvenance: async (input) => {
					refreshCalls++;
					const source = f.contributions
						.flatMap((c) => c.inputs)
						.find((i) =>
							i.input.proof.asset.scriptKey.equals(input.asset.scriptKey)
						)!;
					const refreshed = await refreshFile(source.provenance);
					if (!corruptRefresh) return refreshed;
					const entries = refreshed.proofs.map((p) =>
						proof.decodeProof(p.proofBytes)
					);
					entries[entries.length - 1].asset.amount++;
					return proof.newFile(refreshed.version, entries);
				},
				isAnchorUnspent: async () => true,
				transport: {
					subscribe: (fn) => {
						listeners[side] = fn;
						return () => {
							listeners[side] = () => undefined;
						};
					},
					send: (m) => {
						if (drop && side === 1) return;
						queueMicrotask(
							() =>
								listeners[1 - side]?.({
									...m,
									peer: side ? f.terms.responder : f.terms.initiator
								})
						);
					}
				},
				accept: async () => f.contributions[1],
				prepare: async () => {
					if (side === 1) await prepareBarrier;
				},
				reserve: async (id) => {
					reserved.add(id.toString('hex'));
				},
				release: async (id) => {
					released.add(id.toString('hex'));
				},
				onError: (e) => errors.push(e)
			});
			let a = new lightning.InteractiveAssetFundingCoordinator(options(0));
			let b = new lightning.InteractiveAssetFundingCoordinator(options(1));
			a.start();
			b.start();
			try {
				await a.begin({ terms: f.terms, contribution: f.contributions[0] });
				await new Promise((resolve) => setTimeout(resolve, 50));
				if (grouped) {
					await eventually(() => {
						try {
							return (
								b.get(f.terms.sessionId).phase === 'offered' ||
								b.get(f.terms.sessionId).phase === 'signing'
							);
						} catch {
							return false;
						}
					});
					expect(groupResolutions).to.equal(2);
					resolverAllowed = false;
				}
				a.stop();
				b.stop();
				drop = false;
				a = new lightning.InteractiveAssetFundingCoordinator(options(0));
				b = new lightning.InteractiveAssetFundingCoordinator(options(1));
				a.start();
				b.start();
				await a.resume();
				await new Promise((resolve) => setTimeout(resolve, 40));
				expect(a.get(f.terms.sessionId).phase).not.to.equal('ready');
				releasePrepare();
				const ready = await a.waitReady(f.terms.sessionId, 2000);
				await b.waitReady(f.terms.sessionId, 2000);
				expect(errors).to.deep.equal([]);
				expect(reserved.size).to.equal(1);
				await rejects(
					a.begin({
						terms: {
							...f.terms,
							fundingSatoshis: f.terms.fundingSatoshis + 1n
						},
						contribution: f.contributions[0]
					}),
					'terms changed'
				);
				const plan = ready.plan!,
					internal = f.terms.initiator;
				const tx: proof.MsgTx = {
					version: 2,
					txIn: plan.inputs.map((i) => ({
						prevOut: { hash: proof.txid(i.prevTx), index: i.outputIndex },
						signatureScript: Buffer.alloc(0),
						witness: [],
						sequence: 0xfffffffd
					})),
					txOut: plan.outputs.map((o) => ({
						value: o.value,
						pkScript: o.script
					})),
					lockTime: 0
				};
				tx.txOut[0].pkScript = Buffer.concat([
					Buffer.from([0x51, 0x20]),
					proof.taprootOutputKey(internal, plan.fundingRoot).subarray(1)
				]);
				a.finalize(f.terms.sessionId, tx, { fundingInternalKey: internal });
				a.markSigned(f.terms.sessionId, tx);
				const replacement = proof.decodeTx(proof.encodeTx(tx));
				replacement.lockTime++;
				a.finalize(f.terms.sessionId, replacement, {
					fundingInternalKey: internal
				});
				a.markSigned(f.terms.sessionId, replacement);
				await rejects(a.cancel(f.terms.sessionId), 'requires chain recovery');
				expect(released.size).to.equal(0);
				a.stop();
				a = new lightning.InteractiveAssetFundingCoordinator(options(0));
				expect(a.get(f.terms.sessionId).phase).to.equal('signed');
				await f.e.wallet.broadcast(tx);
				const result = await a.confirm(
					f.terms.sessionId,
					await f.e.chain.waitForConfirmation(tx)
				);
				expect(result.fundingOutputs[0].amount).to.equal(500n);
				if (grouped) {
					expect(groupResolutions).to.equal(2);
					expect(result.groupProofs).to.have.length(1);
				}
				expect(a.get(f.terms.sessionId).signedTransactions).to.have.length(2);
				f.e.chain.reorg();
				const newBlock = await f.e.chain.waitForConfirmation(tx);
				if (grouped) {
					await rejects(
						a.confirm(f.terms.sessionId, newBlock),
						'group resolver disabled'
					);
					resolverAllowed = true;
				}
				corruptRefresh = true;
				await rejects(
					a.confirm(f.terms.sessionId, newBlock),
					'changed the signed asset input'
				);
				corruptRefresh = false;
				const reconfirmed = await a.confirm(f.terms.sessionId, newBlock);
				expect(refreshCalls).to.equal(3);
				for (const output of reconfirmed.outputs)
					await proof.verifyFile(output.provenance, f.verification);
				expect(
					a.get(f.terms.sessionId).plan!.fundingRoot.equals(plan.fundingRoot)
				).to.equal(true);
			} finally {
				a.stop();
				b.stop();
			}
		});
	it('splices shared collateral with both deposits and withdrawals while preserving locked HTLC units', async () => {
		const f = await fixture();
		const initial = lightning.prepareInteractiveAssetFunding(
			f.terms,
			f.contributions
		);
		lightning.completeInteractiveAssetFunding(initial, await f.sign(initial));
		const internal = f.terms.initiator;
		const transactionFor = (
			plan: lightning.InteractiveAssetFundingPlan
		): proof.MsgTx => ({
			version: 2,
			txIn: plan.inputs.map((i) => ({
				prevOut: { hash: proof.txid(i.prevTx), index: i.outputIndex },
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xfffffffd
			})),
			txOut: plan.outputs.map((o) => ({
				value: o.value,
				pkScript: o.anchorOutputIndex
					? o.script
					: Buffer.concat([
							Buffer.from([0x51, 0x20]),
							proof.taprootOutputKey(internal, plan.fundingRoot).subarray(1)
					  ])
			})),
			lockTime: 0
		});
		const first = transactionFor(initial);
		await f.e.wallet.broadcast(first);
		const anchored = lightning.anchorInteractiveAssetFunding(initial, first, {
			fundingInternalKey: internal,
			block: await f.e.chain.waitForConfirmation(first)
		});
		const funded = anchored.outputs.find((o) => o.role === 'funding')!;
		const shared: lightning.InteractiveAssetContribution = {
			...f.contributions[0],
			owner: 'shared',
			assets: [],
			inputs: [
				{
					input: {
						proof: funded.proof,
						scriptKey: f.contributions[0].changeScriptKey
					},
					provenance: funded.provenance
				}
			]
		};
		const contributions: lightning.InteractiveAssetContribution[] = [];
		for (let i = 0; i < 2; i++) {
			const before = f.contributions[i],
				output = anchored.outputs.find(
					(o) => o.owner === before.owner && o.role === 'asset-change'
				)!;
			const withdraw = await f.keys[i].deriveNextKey(212),
				withdrawAnchor = await f.keys[i].deriveNextKey(212);
			contributions.push({
				...before,
				inputs: [
					{
						input: {
							proof: output.proof,
							scriptKey: before.changeScriptKey,
							anchorKey: before.changeAnchorKey
						},
						provenance: output.provenance
					}
				],
				assets: [{ assetId: before.assets[0].assetId, amount: i ? 50n : 100n }],
				withdrawals: [
					{
						assetId: before.assets[0].assetId,
						amount: i ? 10n : 25n,
						scriptKey: proof.taprootOutputKey(withdraw.pubKey, Buffer.alloc(0)),
						scriptKeyDerivation: {
							rawKey: keychain.toPsbtKeyDescriptor(withdraw),
							tweak: Buffer.alloc(0)
						},
						anchorInternalKey: withdrawAnchor.pubKey,
						anchorKey: withdrawAnchor,
						bitcoinValue: 1000n
					}
				]
			});
		}
		const terms: lightning.InteractiveAssetFundingTerms = {
			...f.terms,
			sessionId: Buffer.alloc(32, 18),
			kind: 'splice',
			priorFundingOutpoint: proof.proofOutPoint(funded.proof),
			sourceStateHash: Buffer.alloc(32, 23),
			priorInitiatorBalance: 300n,
			priorResponderBalance: 150n,
			priorHtlcBalance: 50n
		};
		for (const c of [...contributions, shared])
			await lightning.verifyInteractiveAssetContribution(terms, c, {
				verification: f.verification,
				isAnchorUnspent: async () => true
			});
		const plan = lightning.prepareInteractiveAssetFunding(terms, [
				...contributions,
				shared
			]),
			signatures = await f.sign(plan);
		for (let p = 0; p < plan.packets.length; p++)
			for (let i = 0; i < plan.packets[p].inputs.length; i++)
				if (plan.inputOwners[p][i] === 'shared')
					signatures[p][i] = channelFundingSpendWitness();
		lightning.completeInteractiveAssetFunding(plan, signatures);
		expect(plan.initiatorAssetBalance).to.equal(375n);
		expect(plan.responderAssetBalance).to.equal(190n);
		for (const contribution of contributions) {
			const withdrawal = contribution.withdrawals![0];
			const output = plan.packets
				.flatMap((p) => p.outputs)
				.find((o) => o.scriptKey.pubKey.equals(withdrawal.scriptKey))!;
			expect(output.scriptKey.tweakedScriptKey).to.deep.equal(
				withdrawal.scriptKeyDerivation
			);
			expect(output.anchorOutputBip32Derivation?.[0].pubKey).to.deep.equal(
				withdrawal.anchorKey!.pubKey
			);
		}
		const tx = transactionFor(plan);
		await f.e.wallet.broadcast(tx);
		const result = lightning.anchorInteractiveAssetFunding(plan, tx, {
			fundingInternalKey: internal,
			block: await f.e.chain.waitForConfirmation(tx)
		});
		expect(result.fundingOutputs[0].amount).to.equal(615n);
		for (const output of result.outputs)
			await proof.verifyFile(output.provenance, f.verification);
		await rejects(
			lightning.verifyInteractiveAssetContribution(terms, contributions[0], {
				verification: f.verification,
				isAnchorUnspent: async () => false
			}),
			'anchor is spent'
		);
		expect(() =>
			lightning.prepareInteractiveAssetFunding(
				{ ...terms, priorHtlcBalance: 0n },
				[...contributions, shared]
			)
		).to.throw('source balances');
	});

	it('bounds decoded offers during asynchronous admission and coalesces pending retries', async () => {
		const f = await fixture(),
			errors: unknown[] = [],
			sent: lightning.PeerMessage[][] = [];
		let accepts = 0,
			release!: () => void,
			listener!: (m: lightning.PeerMessage) => void;
		const barrier = new Promise<void>((resolve) => {
			release = resolve;
		});
		const common = {
			verification: f.verification,
			isAnchorUnspent: async () => true,
			reserve: async () => undefined,
			release: async () => undefined
		};
		const b = new lightning.InteractiveAssetFundingCoordinator({
			...common,
			store: new lightning.MemoryLightningStore(),
			localPeer: f.terms.responder,
			signer: f.keys[1],
			transport: {
				subscribe: (fn) => {
					listener = fn;
					return () => undefined;
				},
				send: () => undefined
			},
			accept: async () => {
				accepts++;
				await barrier;
				throw new Error('Admission refused');
			},
			onError: (e) => errors.push(e)
		});
		const a = new lightning.InteractiveAssetFundingCoordinator({
			...common,
			store: new lightning.MemoryLightningStore(),
			localPeer: f.terms.initiator,
			signer: f.keys[0],
			transport: {
				subscribe: () => () => undefined,
				send: (m) => {
					const incoming = { ...m, peer: f.terms.initiator };
					sent[sent.length - 1].push(incoming);
					listener(incoming);
				}
			}
		});
		b.start();
		try {
			for (let i = 0; i < 9; i++) {
				sent.push([]);
				await a.begin({
					terms: { ...f.terms, sessionId: Buffer.alloc(32, 80 + i) },
					contribution: f.contributions[0]
				});
			}
			await eventually(() => accepts === 8);
			for (let repeat = 0; repeat < 100; repeat++)
				for (const frame of sent[0]) listener(frame);
			expect(accepts).to.equal(8);
			expect(errors.some((e) => String(e).includes('receive quota'))).to.equal(
				true
			);
			release();
			await eventually(
				() =>
					errors.filter((e) => String(e).includes('Admission refused'))
						.length === 8
			);
			for (const frame of sent[8]) listener(frame);
			await eventually(() => accepts === 9);
			const partial = {
				...sent[0][0],
				payload: Buffer.from(sent[0][0].payload)
			};
			partial.payload.writeUInt32BE(partial.payload.readUInt32BE(65) + 1, 65);
			listener(partial);
			const expanded = { ...partial, payload: Buffer.from(partial.payload) };
			expanded.payload.writeUInt32BE(16 * 1024 * 1024, 65);
			listener(expanded);
			expect(
				errors.some((e) => String(e).includes('frame total changed'))
			).to.equal(true);
		} finally {
			release();
			a.stop();
			b.stop();
		}
	});
	it('retransmits a lost cancellation after restart and treats repeated peer cancellation as idempotent', async () => {
		const f = await fixture(),
			stores = [
				new lightning.MemoryLightningStore(),
				new lightning.MemoryLightningStore()
			];
		const listeners: ((message: lightning.PeerMessage) => void)[] = [],
			errors: unknown[] = [];
		const released = new Set<number>();
		let drop = false;
		const options = (
			side: number
		): lightning.InteractiveAssetFundingOptions => ({
			store: stores[side],
			localPeer: side ? f.terms.responder : f.terms.initiator,
			signer: f.keys[side],
			verification: f.verification,
			isAnchorUnspent: async () => true,
			reserve: async () => undefined,
			release: async () => {
				released.add(side);
			},
			accept: async () => f.contributions[1],
			onError: (error) => errors.push(error),
			transport: {
				subscribe: (listener) => {
					listeners[side] = listener;
					return () => undefined;
				},
				send: (message) => {
					if (drop && side === 0) return;
					queueMicrotask(() =>
						listeners[1 - side]({
							...message,
							peer: side ? f.terms.responder : f.terms.initiator
						})
					);
				}
			}
		});
		let a = new lightning.InteractiveAssetFundingCoordinator(options(0));
		const b = new lightning.InteractiveAssetFundingCoordinator(options(1));
		a.start();
		b.start();
		try {
			await a.begin({ terms: f.terms, contribution: f.contributions[0] });
			await a.waitReady(f.terms.sessionId);
			await b.waitReady(f.terms.sessionId);
			await new Promise<void>((resolve) => setImmediate(resolve));
			drop = true;
			await a.cancel(f.terms.sessionId);
			expect(b.get(f.terms.sessionId).phase).to.equal('ready');
			a.stop();
			a = new lightning.InteractiveAssetFundingCoordinator(options(0));
			a.start();
			drop = false;
			await a.resume();
			await eventually(() => b.get(f.terms.sessionId).phase === 'cancelled');
			await a.resume();
			await b.resume();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect([...released].sort()).to.deep.equal([0, 1]);
			expect(errors).to.deep.equal([]);
		} finally {
			a.stop();
			b.stop();
		}
	});

	for (const stage of ['reserve', 'sign', 'prepare', 'stop'] as const)
		it(`withholds asset ${
			stage === 'prepare' ? 'readiness' : 'signatures'
		} after ${
			stage === 'stop' ? 'stopping during signing' : `expiry during ${stage}`
		}`, async () => {
			const f = await fixture(),
				errors: unknown[] = [],
				listeners: ((m: lightning.PeerMessage) => void)[] = [],
				outbound: string[] = [];
			let now = 1n;
			const terms = { ...f.terms, expiresAt: 2n };
			const options = (
				side: number
			): lightning.InteractiveAssetFundingOptions => ({
				store: new lightning.MemoryLightningStore(),
				localPeer: side ? terms.responder : terms.initiator,
				now: () => now,
				verification: f.verification,
				isAnchorUnspent: async () => true,
				signer: {
					signVirtualTx: async (request) => {
						const signature = await f.keys[side].signVirtualTx(request);
						if (side && stage === 'sign') now = 2n;
						if (side && stage === 'stop') b.stop();
						return signature;
					}
				},
				reserve: async () => {
					if (side && stage === 'reserve') now = 2n;
				},
				release: async () => undefined,
				prepare: async () => {
					if (side && stage === 'prepare') now = 2n;
				},
				accept: async () => f.contributions[1],
				onError: (e) => errors.push(e),
				transport: {
					subscribe: (fn) => {
						listeners[side] = fn;
						return () => undefined;
					},
					send: (m) => {
						if (side) outbound.push(m.payload.subarray(73).toString());
						queueMicrotask(
							() =>
								listeners[1 - side]?.({
									...m,
									peer: side ? terms.responder : terms.initiator
								})
						);
					}
				}
			});
			const a = new lightning.InteractiveAssetFundingCoordinator(options(0));
			const b = new lightning.InteractiveAssetFundingCoordinator(options(1));
			a.start();
			b.start();
			try {
				await a.begin({ terms, contribution: f.contributions[0] });
				await eventually(() =>
					errors.some((e) =>
						String(e).includes(stage === 'stop' ? 'stopped' : 'expired')
					)
				);
				expect(b.get(terms.sessionId).phase).not.to.equal('ready');
				expect(outbound.some((m) => m.includes('"kind":"ready"'))).to.equal(
					false
				);
				if (stage !== 'prepare')
					expect(
						outbound.some((m) => m.includes('"kind":"witnesses"'))
					).to.equal(false);
			} finally {
				a.stop();
				b.stop();
			}
		});
});
