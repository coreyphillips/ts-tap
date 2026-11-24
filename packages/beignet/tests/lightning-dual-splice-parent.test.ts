import assert from 'node:assert/strict';
import {
	asset,
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	tapsend
} from '../../../src';
import { groupedFundingFixture } from '../../../tests/unit/dual_grouped_funding_fixture';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	keep,
	ownedScript,
	pack,
	point,
	save,
	type LocalPlan,
	type Proposal
} from '../src/lightning-dual-funding-data';
import { loadOpeningSpliceParent } from '../src/lightning-dual-splice-parent';
import type { AssetLightningWallet } from '../src/lightning-service';

async function openingFixture() {
	const {
		request: initial,
		owners,
		keys,
		verification,
		env,
		idA,
		idB,
		group
	} = await groupedFundingFixture();
	const descriptors = await Promise.all(
		owners.map(async (keyring) => ({
			joint: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			payout: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			changeScript: tapgarden.keyRecord(await keyring.deriveNextKey(212)),
			changeAnchor: tapgarden.keyRecord(await keyring.deriveNextKey(212))
		}))
	);
	const attempt = hex(initial.attemptId),
		channelId = attempt;
	const request = {
		...initial,
		initiatorKey: ownedScript(descriptors[0].joint).subarray(1),
		acceptorKey: ownedScript(descriptors[1].joint).subarray(1),
		inputs: initial.inputs.map((item, i) => ({
			...item,
			serialId: BigInt(1000 + i)
		})),
		outputs: initial.outputs.map((o) => {
			if (o.role === 'funding') return { ...o, serialId: 0n };
			assert(o.role === 'asset-change');
			const index = o.owner === 'initiator' ? 0 : 1;
			return {
				...o,
				serialId: BigInt(2 + index),
				scriptKey: ownedScript(descriptors[index].changeScript),
				internalKey: tapgarden.keyFromRecord(descriptors[index].changeAnchor)
					.pubKey
			};
		})
	};
	const plan = await lightning.prepareDualFunding(request, verification);
	const consents = await Promise.all(
		owners.map((owner, i) =>
			owner.signVirtualTx({
				key: tapgarden.keyFromRecord(descriptors[i].joint),
				sigHash: plan.layoutDigest
			})
		)
	);
	const ack = { initiator: consents[0], acceptor: consents[1] };
	const shares = await Promise.all(
		lightning.authorizeDualFunding(plan, ack).map(async (s) => {
			const i = s.owner === 'initiator' ? 0 : 1;
			return {
				...s,
				signature: await owners[i].signVirtualTx({
					key: keys[i],
					sigHash: s.sigHash
				})
			};
		})
	);
	const result = lightning.completeDualFunding(plan, ack, shares);
	const raw = encodeFundingEvidence(
		attempt,
		result.prove().map((r) => r.provenance)
	);
	await env.wallet.broadcast(result.transaction);
	const receipts = result.prove(
		await env.chain.waitForConfirmation(result.transaction, 3)
	);
	const oldOutpoint = { hash: proof.txid(result.transaction), index: 0 };
	const pair = owners.map((_, i): Proposal => {
		const owner = i === 0 ? 'initiator' : 'acceptor';
		return {
			version: 1,
			attempt,
			owner,
			jointKey: hex(ownedScript(descriptors[i].joint).subarray(1)),
			payoutKey: hex(ownedScript(descriptors[i].payout)),
			group: hex(group),
			assets: [
				{ id: hex(i === 0 ? idA : idB), units: i === 0 ? '410' : '250' }
			],
			inputs: request.inputs
				.filter((input) => input.owner === owner)
				.map((input) => ({
					prevTx: bytes(proof.encodeTx(input.prevTx)),
					vout: input.outputIndex,
					serial: String(input.serialId),
					assets: input.assets!.map((a) => ({
						proof: bytes(proof.encodeProof(a.ownership)),
						history: bytes(proof.encodeFile(a.provenance))
					}))
				})),
			outputs: request.outputs
				.filter((o) => o.role === 'asset-change' && o.owner === owner)
				.map((o) => {
					assert(o.role === 'asset-change');
					return {
						serial: String(o.serialId),
						sats: String(o.value),
						role: o.role,
						key: hex(o.internalKey),
						script: hex(o.scriptKey)
					};
				})
		};
	});
	const exits = await Promise.all(
		[0, 1].map(async (holder) => {
			const joint: tapchannel.JointCommitmentRequest = {
				firstKey: request.initiatorKey,
				secondKey: request.acceptorKey,
				chainParamsHrp: 'taprt',
				stxo: true,
				spender: true,
				fundingProofs: result
					.prove()
					.filter((r) => r.outputIndex === 0)
					.map((r) => r.proof),
				fundingOutpoint: oldOutpoint,
				balances: request.balances.map((b) => ({
					assetId: b.assetId,
					local: holder === 0 ? b.initiator : b.acceptor,
					remote: holder === 0 ? b.acceptor : b.initiator
				})),
				allocations: [holder, 1 - holder].map((owner, index) => ({
					type:
						index === 0
							? tapsend.AllocationType.ToLocal
							: tapsend.AllocationType.ToRemote,
					amount: owner === 0 ? 410n : 250n,
					assetVersion: 1,
					outputIndex: index,
					btcAmount: 400n,
					internalKey: pub(50 + index),
					sortTaprootKeyBytes: pub(50 + index).subarray(1),
					genScriptKey: () => ({
						pubKey: ownedScript(descriptors[owner].payout)
					})
				}))
			};
			const signatures = await Promise.all(
				tapchannel
					.jointCommitmentDigests(joint)
					.map(async ({ assetId, sigHash }) => {
						const [firstSignature, secondSignature] = await Promise.all(
							owners.map((keyring, owner) =>
								keyring.signVirtualTx({
									key: tapgarden.keyFromRecord(descriptors[owner].joint),
									sigHash
								})
							)
						);
						return { assetId, firstSignature, secondSignature };
					})
			);
			const { commitment } = tapchannel.completeJointCommitment(
				joint,
				signatures
			);
			const leaf = (l: typeof commitment.auxLeaves.localAuxLeaf) =>
				l && { script: hex(l.script), leafVersion: l.leafVersion };
			return {
				toLocal: leaf(commitment.auxLeaves.localAuxLeaf),
				toRemote: leaf(commitment.auxLeaves.remoteAuxLeaf),
				proofs: hex(tapchannelmsg.encodeCommitment(commitment))
			};
		})
	);
	const finalRecord = {
		transaction: bytes(proof.encodeTx(result.transaction)),
		root: hex(result.fundingRoot),
		proofDigest: hex(result.finalDigest),
		proofs: bytes(raw),
		fundingIndex: 0,
		minimumDepth: 3
	};
	async function device(i: number) {
		const store = new lightning.MemoryLightningStore();
		const stores = tapgarden.memoryMintStores();
		const peer = hex(pub(21 + 1 - i));
		const local: LocalPlan = {
			channelId,
			peer,
			owner: pair[i].owner,
			proposal: pair[i],
			...descriptors[i],
			psbt: '',
			maxFee: '1000',
			selected: []
		};
		save(store, 'local/' + attempt, local);
		keep(store, 'channel/' + channelId, request.attemptId);
		keep(store, 'paired/' + attempt, pack(pair));
		keep(store, 'layout/' + attempt, plan.layoutDigest);
		keep(store, 'consent/' + attempt, consents[i]);
		keep(store, 'final/' + attempt, pack(finalRecord));
		keep(
			store,
			'exits/' + attempt,
			pack({ local: exits[i], remote: exits[1 - i] })
		);
		const flags = { unspent: true };
		const wallet = {
			network: 'regtest',
			keys: owners[i],
			stores,
			chain: Object.assign(Object.create(env.chain), {
				isAnchorUnspent: async (outpoint: asset.OutPoint, script: Buffer) =>
					flags.unspent &&
					point(outpoint) === point(oldOutpoint) &&
					script.equals(result.transaction.txOut[0].pkScript)
			}),
			freighter: { verifierContext: () => verification.context }
		} as unknown as AssetLightningWallet;
		async function importConfirmed() {
			for (const r of receipts.filter((r) => r.outputIndex === 0)) {
				const tip = r.proof.asset,
					loc = point(oldOutpoint);
				await stores.proofs.putProofFile(
					hex(r.assetId),
					hex(tip.scriptKey),
					proof.encodeFile(r.provenance),
					loc
				);
				await stores.assets.putAsset({
					assetId: hex(r.assetId),
					scriptKey: hex(tip.scriptKey),
					anchorOutPoint: loc,
					name: tip.genesis.tag,
					type: tip.genesis.type,
					amount: String(tip.amount),
					asset: hex(asset.encodeAsset(tip)),
					groupKey: hex(group),
					watchOnly: true,
					spentExternally: false
				});
			}
		}
		return {
			wallet,
			store,
			stores,
			flags,
			local,
			importConfirmed,
			query: { channelId, peer, oldOutpoint, stateNumber: 0n }
		};
	}
	return {
		device,
		oldOutpoint,
		receipts,
		idA,
		idB,
		group,
		request,
		result,
		pair,
		attempt,
		env
	};
}

describe('confirmed opening as the parent of an asset splice', function () {
	this.timeout(30000);
	let opened: Awaited<ReturnType<typeof openingFixture>>;
	before(async () => {
		opened = await openingFixture();
	});
	for (const i of [0, 1])
		it(`reads the funding history and original shares on the ${i === 0 ? 'initiator' : 'acceptor'} device`, async () => {
			const d = await opened.device(i);
			await d.importConfirmed();
			const loaded = await loadOpeningSpliceParent(d.wallet, d.store, d.query);
			assert.equal(loaded.localOwner, d.local.owner);
			assert.deepEqual(loaded.localJointKey, d.local.joint);
			assert.deepEqual(loaded.groupKey, opened.group);
			assert.deepEqual(loaded.parent.oldOutpoint, opened.oldOutpoint);
			assert.deepEqual(loaded.parent.oldFundingRoot, opened.result.fundingRoot);
			assert.deepEqual(loaded.parent.initiatorKey, opened.request.initiatorKey);
			assert.deepEqual(loaded.parent.acceptorKey, opened.request.acceptorKey);
			assert.deepEqual(
				[...loaded.parent.balances].sort((a, b) =>
					Buffer.compare(a.assetId, b.assetId)
				),
				[
					{
						assetId: opened.idA,
						initiator: 410n,
						acceptor: 0n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					},
					{
						assetId: opened.idB,
						initiator: 0n,
						acceptor: 250n,
						encumbered: 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					}
				].sort((a, b) => Buffer.compare(a.assetId, b.assetId))
			);
			assert.deepEqual(
				loaded.parent.histories.map((f) => hex(proof.encodeFile(f))).sort(),
				opened.receipts
					.filter((r) => r.outputIndex === 0)
					.map((r) => hex(proof.encodeFile(r.provenance)))
					.sort()
			);
		});
	it('requires the confirmed proofs and matching watch-only funding records', async () => {
		const d = await opened.device(0);
		const read = () => loadOpeningSpliceParent(d.wallet, d.store, d.query);
		await assert.rejects(read());
		await d.importConfirmed();
		await read();
		const rec = (await d.stores.assets.listAssets())[0];
		await d.stores.assets.putAsset({ ...rec, spentExternally: true });
		await assert.rejects(read());
		await d.stores.assets.putAsset(rec);
		const wrong = opened.receipts.find((r) => r.outputIndex !== 0)!;
		await d.stores.proofs.putProofFile(
			rec.assetId,
			rec.scriptKey,
			proof.encodeFile(wrong.provenance),
			rec.anchorOutPoint
		);
		await assert.rejects(read());
	});
	it('refuses a different peer, later state, replacement outpoint, spent parent or missing depth', async () => {
		const d = await opened.device(1);
		await d.importConfirmed();
		for (const change of [
			{ peer: hex(pub(55)) },
			{ channelId: '35'.repeat(32) },
			{ stateNumber: 1n },
			{ oldOutpoint: { ...opened.oldOutpoint, index: 1 } },
			{ oldOutpoint: { hash: Buffer.alloc(32, 42), index: 0 } }
		])
			await assert.rejects(
				loadOpeningSpliceParent(d.wallet, d.store, { ...d.query, ...change })
			);
		d.flags.unspent = false;
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
		d.flags.unspent = true;
		d.wallet.chain.currentHeight = async () => 0;
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
	});
	it('requires the original device to control the retained joint key locator', async () => {
		const initiator = await opened.device(0);
		const acceptor = await opened.device(1);
		await initiator.importConfirmed();
		await assert.rejects(
			loadOpeningSpliceParent(
				{ ...initiator.wallet, keys: acceptor.wallet.keys },
				initiator.store,
				initiator.query
			)
		);
	});
	it('compares the agreed owner allocation to both retained signed exits even when local and paired proposals match', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		const split = opened.pair.map((p) => ({ ...p, assets: [...p.assets] }));
		split[0].assets = [{ id: hex(opened.idA), units: '409' }];
		split[1].assets.push({ id: hex(opened.idA), units: '1' });
		save(d.store, 'local/' + opened.attempt, {
			...d.local,
			proposal: split[0]
		});
		save(d.store, 'paired/' + opened.attempt, bytes(pack(split)));
		await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
	});
	it('checks the local owner, group and original joint descriptor against the retained proposal', async () => {
		const d = await opened.device(0);
		await d.importConfirmed();
		for (const change of [
			{ owner: 'acceptor' },
			{ joint: { ...d.local.joint, pubKey: hex(pub(56)) } },
			{ proposal: { ...d.local.proposal, group: hex(pub(57)) } },
			{
				proposal: {
					...d.local.proposal,
					assets: [{ id: hex(opened.idA), units: '409' }]
				}
			}
		]) {
			save(d.store, 'local/' + opened.attempt, { ...d.local, ...change });
			await assert.rejects(loadOpeningSpliceParent(d.wallet, d.store, d.query));
		}
	});
});
