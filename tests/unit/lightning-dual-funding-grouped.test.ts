import assert from 'node:assert/strict';
import {
	asset,
	keychain,
	lightning,
	proof,
	tapchannel,
	tapgarden,
	tappsbt,
	tapsend
} from '../../src';
import { acknowledge, pub, secret, sign } from './dual_funding_fixtures';
import { newEnv, TestKeys, type Env } from './tapgarden_fixtures';

interface GroupedFundingFixture {
	env: Env;
	request: lightning.DualFundingRequest;
	verification: lightning.DualFundingVerification;
	idA: Buffer;
	idB: Buffer;
	owners: TestKeys[];
	keys: tapgarden.KeyDescriptor[];
	context: proof.VerifierContext;
	group: Buffer;
}

async function groupedFundingFixture(): Promise<GroupedFundingFixture> {
	const env = newEnv({ activationHeight: 1 });
	const bob = new TestKeys(Buffer.alloc(32, 63));
	async function mint(
		name: string,
		units: bigint,
		groupKey?: Buffer
	): Promise<{
		coin: tapgarden.OwnedAssetRecord;
		file: proof.File;
		tip: proof.Proof;
	}> {
		await env.minter.queue({
			name,
			type: asset.AssetType.Normal,
			amount: units,
			...(groupKey ? { groupKey } : { newGroup: true })
		});
		const batch = await env.minter.finalize({ feeRate: 1 });
		await env.minter.waitForConfirmation(batch.batchId);
		const coin = (await env.minter.listAssets()).find((c) => c.name === name)!;
		const file = proof.decodeFile(
			await env.minter.exportProof(
				Buffer.from(coin.assetId, 'hex'),
				Buffer.from(coin.scriptKey, 'hex')
			)
		);
		return { coin, file, tip: proof.fileLastProof(file) };
	}
	const first = await mint('opener issuance', 1000n);
	const group = Buffer.from(first.coin.groupKey!, 'hex');
	const second = await mint('acceptor issuance', 600n, group);
	const idA = asset.assetId(first.tip.asset),
		idB = asset.assetId(second.tip.asset);
	assert(!idA.equals(idB));

	// The reissuer first pays the entire second issuance on chain to Bob's key ring.
	const bobKey = await bob.deriveNextKey(212);
	const anchor = await bob.deriveNextKey(212);
	const [transfer] = tapsend.distributeCoins(
		[second.tip],
		[
			{
				type: tapsend.AllocationType.ToLocal,
				amount: 600n,
				outputIndex: 0,
				assetVersion: 1,
				internalKey: anchor.pubKey,
				genScriptKey: tapsend.staticScriptKeyGen({
					pubKey: proof.taprootOutputKey(bobKey.pubKey, Buffer.alloc(0))
				})
			}
		],
		'taprt',
		true,
		tappsbt.VPacketVersion.V1
	);
	const derive = (key: tapgarden.KeyDescriptor): tappsbt.TweakedScriptKey => ({
		rawKey: keychain.toPsbtKeyDescriptor(key),
		tweak: Buffer.alloc(0)
	});
	tappsbt.setInputAsset(
		transfer,
		0,
		second.tip.asset,
		derive(tapgarden.keyFromRecord(second.coin.scriptKeyDescriptor!))
	);
	tapsend.prepareOutputAssets(transfer);
	await tapsend.signVirtualTransaction(transfer, env.keys);
	const roots = tapsend.createOutputCommitments([transfer], {
		noSTXOProofs: false,
		spenderLeaves: true
	});
	const template = tapsend.prepareAnchoringTemplate([transfer]);
	template.tx.txOut[0].value = 1000n;
	tapsend.updateTaprootOutputKeys(template, transfer, roots);
	await env.wallet.broadcast(template.tx);
	proof.appendProof(
		second.file,
		tapsend.createProofSuffix({
			finalTx: template.tx,
			template,
			block: await env.chain.waitForConfirmation(template.tx),
			vPkt: transfer,
			outputCommitments: roots,
			outIndex: 0,
			noSTXOProofs: false
		})
	);
	const owners = [env.keys, bob];
	const keys = [
		tapgarden.keyFromRecord(first.coin.scriptKeyDescriptor!),
		bobKey
	];
	const inputs = await Promise.all(
		[first.file, second.file].map(async (file, i) => {
			const p = proof.fileLastProof(file);
			const ownership = await lightning.signFundingOwnershipProof(p, {
				chainParamsHrp: 'taprt',
				signer: owners[i],
				scriptKeyDerivation: derive(keys[i])
			});
			return {
				owner: i === 0 ? ('initiator' as const) : ('acceptor' as const),
				serialId: BigInt(i),
				prevTx: p.anchorTx,
				outputIndex: p.inclusionProof.outputIndex,
				sequence: 0xfffffffd,
				assets: [{ ownership, provenance: file }]
			};
		})
	);
	const balances = [
		{ assetId: idA, initiator: 410n, acceptor: 0n },
		{ assetId: idB, initiator: 0n, acceptor: 250n }
	];
	const request: lightning.DualFundingRequest = {
		chainParamsHrp: 'taprt',
		attemptId: secret(30),
		termsDigest: secret(31),
		initiatorKey: pub(1).subarray(1),
		acceptorKey: pub(2).subarray(1),
		groupKey: group,
		version: 2,
		lockTime: 0,
		stxo: true,
		spender: true,
		balances,
		inputs,
		outputs: [
			{ role: 'funding', serialId: 2n, internalKey: pub(5), value: 850n },
			{
				role: 'asset-change',
				serialId: 3n,
				owner: 'acceptor',
				internalKey: pub(6),
				scriptKey: pub(7),
				value: 350n
			},
			{
				role: 'asset-change',
				serialId: 4n,
				owner: 'initiator',
				internalKey: pub(8),
				scriptKey: pub(9),
				value: 350n
			}
		]
	};
	const context: proof.VerifierContext = {
		activationHeight: 1,
		chainLookup: env.chain,
		headerVerifier: env.chain.verifyHeader.bind(env.chain),
		groupVerifier: async (key) => {
			assert(key.equals(group));
			assert(await env.stores.assets.getGroup(group.toString('hex')));
		}
	};
	const verification: lightning.DualFundingVerification = {
		context,
		groupProofs: [first.file],
		fetchProvenance: async () => {
			throw Error('Missing history');
		},
		isAnchorUnspent: async (op, script) =>
			inputs.some(
				(i) =>
					proof.txid(i.prevTx).equals(op.hash) &&
					i.outputIndex === op.index &&
					i.prevTx.txOut[op.index].pkScript.equals(script)
			)
	};
	return { env, request, verification, idA, idB, owners, keys, context, group };
}

async function fund(
	fixture: GroupedFundingFixture
): Promise<lightning.DualFundingReceipt[]> {
	const { env, request, verification, idA, idB, owners, keys, context, group } =
		fixture;
	const plan = await lightning.prepareDualFunding(request, verification);
	const consents = acknowledge(plan.layoutDigest);
	const spends = lightning.authorizeDualFunding(plan, consents);
	assert.equal(spends.length, 2);
	const signatures = await Promise.all(
		spends.map(async (s) => {
			const i = s.owner === 'initiator' ? 0 : 1;
			assert(s.assetId.equals(i === 0 ? idA : idB));
			return {
				...s,
				signature: await owners[i].signVirtualTx({
					key: keys[i],
					sigHash: s.sigHash
				})
			};
		})
	);
	const completed = lightning.completeDualFunding(plan, consents, signatures);
	await env.wallet.broadcast(completed.transaction);
	const receipts = completed.prove(
		await env.chain.waitForConfirmation(completed.transaction)
	);
	const observed: string[] = [];
	for (const r of receipts) {
		const valid = await proof.verifyFile(r.provenance, context);
		assert(valid.outPoint.hash.equals(proof.txid(completed.transaction)));
		assert.equal(valid.outPoint.index, r.outputIndex);
		assert(valid.asset.groupKey?.groupPubKey.equals(group));
		observed.push(
			[r.outputIndex, r.assetId.toString('hex'), valid.asset.amount].join(':')
		);
		if (r.outputIndex > 0)
			assert(
				valid.asset.scriptKey
					.subarray(1)
					.equals(pub(r.outputIndex === 1 ? 7 : 9).subarray(1))
			);
	}
	assert.deepEqual(
		observed.sort(),
		[
			`0:${idA.toString('hex')}:410`,
			`0:${idB.toString('hex')}:250`,
			`1:${idB.toString('hex')}:350`,
			`2:${idA.toString('hex')}:590`
		].sort()
	);
	return receipts.filter((r) => r.outputIndex === 0);
}

describe('dual funding with independent issuances in the same group', function () {
	for (const publisher of ['initiator', 'acceptor'] as const) {
		it(`preserves each owner's issuance, change and wallet payout after the ${publisher} closes`, async function () {
			const fixture = await groupedFundingFixture();
			const funded = await fund(fixture);
			const { env, request, context, group, owners, idA, idB } = fixture;
			const aliceHolds = publisher === 'initiator';
			const claims = await Promise.all(
				owners.map(async (owner, i) => {
					const payoutKey = await owner.deriveNextKey(212);
					return {
						owner,
						payoutKey,
						scriptKey: proof.taprootOutputKey(
							payoutKey.pubKey,
							Buffer.alloc(0)
						),
						id: i === 0 ? idA : idB,
						amount: i === 0 ? 410n : 250n
					};
				})
			);
			if (!aliceHolds) claims.reverse();
			const joint: tapchannel.JointCommitmentRequest = {
				chainParamsHrp: 'taprt',
				firstKey: request.initiatorKey,
				secondKey: request.acceptorKey,
				stxo: true,
				spender: true,
				fundingProofs: funded.map((r) => r.proof),
				fundingOutpoint: proof.proofOutPoint(funded[0].proof),
				balances: request.balances.map((b) => ({
					assetId: b.assetId,
					local: aliceHolds ? b.initiator : b.acceptor,
					remote: aliceHolds ? b.acceptor : b.initiator
				})),
				allocations: claims.map(({ amount, scriptKey }, i) => ({
					type:
						i === 0
							? tapsend.AllocationType.ToLocal
							: tapsend.AllocationType.ToRemote,
					amount,
					outputIndex: i,
					assetVersion: 1,
					internalKey: pub(10 + i),
					btcAmount: 400n,
					sortTaprootKeyBytes: pub(10 + i).subarray(1),
					genScriptKey: () => ({
						pubKey: scriptKey
					})
				}))
			};
			const digests = tapchannel.jointCommitmentDigests(joint);
			assert.equal(digests.length, 2);
			const view = tapchannel.completeJointCommitment(
				joint,
				digests.map(({ assetId, sigHash }) => ({
					assetId,
					firstSignature: sign(sigHash, 1),
					secondSignature: sign(sigHash, 2)
				}))
			);
			await env.wallet.broadcast(view.template.tx);
			const paid = tapchannel.finalizeCommitmentProofs(
				view,
				view.template.tx,
				await env.chain.waitForConfirmation(view.template.tx)
			);
			for (const [side, outputs] of [
				paid.localAssets,
				paid.remoteAssets
			].entries()) {
				assert.equal(outputs.length, 1);
				const [out] = outputs;
				const { id, amount, owner, payoutKey, scriptKey } = claims[side];
				assert(out.assetId.equals(id));
				assert.equal(out.proof.asset.amount, amount);
				const file = proof.decodeFile(
					proof.encodeFile(funded.find((r) => r.assetId.equals(id))!.provenance)
				);
				proof.appendProof(file, out.proof);
				const valid = await proof.verifyFile(file, context);
				assert(valid.asset.scriptKey.equals(scriptKey));
				const destination = await owner.deriveNextKey(212);
				const walletScript = proof.taprootOutputKey(
					destination.pubKey,
					Buffer.alloc(0)
				);
				const sweep = tapchannel.prepareAssetSweep({
					proofs: [out.proof],
					chainParamsHrp: 'taprt',
					internalKey: (await owner.deriveNextKey(212)).pubKey,
					genScriptKey: () => ({ pubKey: walletScript }),
					outputIndex: 0,
					bitcoinValue: 330n,
					lockTime: 0n,
					relativeLockTime: 0n,
					stxo: true,
					spender: true
				});
				assert.equal(sweep.packets.length, 1);
				const [packet] = sweep.packets;
				const signing = tapchannel.virtualSigningRequest(packet, 0, scriptKey);
				const signature = await owner.signVirtualTx({
					key: payoutKey,
					sigHash: signing.sigHash
				});
				tapchannel.setPacketWitnesses(packet, [
					[tapchannel.signatureWitness(signing, signature)]
				]);
				const claim = tapchannel.commitAssetSweep(sweep);
				const { tx } = tapsend.prepareAnchoringTemplate(sweep.packets);
				tx.txOut[0] = { value: 330n, pkScript: claim.pkScript };
				await env.wallet.broadcast(tx);
				const suffixes = tapchannel.finalizeAssetSweep(
					claim,
					tx,
					await env.chain.waitForConfirmation(tx)
				);
				assert.equal(suffixes.length, 1);
				proof.appendProof(file, suffixes[0]);
				const recovered = await proof.verifyFile(file, context);
				assert(recovered.outPoint.hash.equals(proof.txid(tx)));
				assert.equal(recovered.outPoint.index, 0);
				assert(asset.assetId(recovered.asset).equals(id));
				assert(recovered.asset.groupKey?.groupPubKey.equals(group));
				assert.equal(recovered.asset.amount, amount);
				assert(recovered.asset.scriptKey.equals(walletScript));
			}
		});
	}
	it('rejects moving contributions between owners while preserving group totals', async function () {
		const { request, verification, idA, idB } = await groupedFundingFixture();
		await assert.rejects(
			lightning.prepareDualFunding(
				{
					...request,
					balances: [
						{ assetId: idA, initiator: 0n, acceptor: 410n },
						{ assetId: idB, initiator: 250n, acceptor: 0n }
					]
				},
				verification
			),
			/contribution exceeds owner inputs for this issuance/
		);
	});
});
