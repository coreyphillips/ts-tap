import assert from 'node:assert/strict';
import {
	asset,
	keychain,
	lightning,
	proof,
	tapgarden,
	tappsbt,
	tapsend
} from '../../src';
import { acknowledge, pub, secret } from './dual_funding_fixtures';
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

export async function groupedFundingFixture(
	transferAnchorValue = 1000n
): Promise<GroupedFundingFixture> {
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
	template.tx.txOut[0].value = transferAnchorValue;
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

export async function fund(
	fixture: GroupedFundingFixture
): Promise<{ receipts: lightning.DualFundingReceipt[]; fundingRoot: Buffer }> {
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
	return { receipts, fundingRoot: completed.fundingRoot };
}
