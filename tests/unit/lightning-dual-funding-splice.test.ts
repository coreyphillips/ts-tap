import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
	asset,
	keychain,
	lightning,
	proof,
	tapchannel,
	tapgarden,
	tappsbt
} from '../../src';
import { pub, secret, sign } from './dual_funding_fixtures';
import { fund, groupedFundingFixture } from './dual_grouped_funding_fixture';
import { spendWithdrawal } from './dual_conversion_fixture';

type SpliceMode = 'asset in' | 'asset out' | 'bitcoin only';

async function groupedSplice(mode: SpliceMode) {
	const fixture = await groupedFundingFixture();
	const { env, idA, idB, group, context } = fixture;
	const { receipts, fundingRoot } = await fund(fixture);
	const joint = receipts.filter((r) => r.outputIndex === 0);
	const previous = joint[0].proof.anchorTx;
	const oldOutpoint = proof.proofOutPoint(joint[0].proof);
	const oldRows = [
		{
			assetId: idA,
			initiator: 400n,
			acceptor: 0n,
			encumbered: 10n,
			initiatorDelta: mode === 'asset in' ? 70n : 0n,
			acceptorDelta: 0n
		},
		{
			assetId: idB,
			initiator: 0n,
			acceptor: 235n,
			encumbered: 15n,
			initiatorDelta: 0n,
			acceptorDelta: mode === 'asset out' ? -50n : 0n
		}
	];
	const splice = {
		oldOutpoint,
		oldFundingRoot: fundingRoot,
		initiatorKey: fixture.request.initiatorKey,
		acceptorKey: fixture.request.acceptorKey,
		histories: joint.map((r) => r.provenance),
		balances: oldRows
	};
	const inputs: lightning.DualFundingInput[] = [
		{
			owner: 'initiator',
			serialId: 0n,
			prevTx: previous,
			outputIndex: oldOutpoint.index,
			sequence: 0xfffffffd
		}
	];
	const outputs: lightning.DualFundingOutput[] = [
		{
			role: 'funding',
			serialId: 2n,
			internalKey: pub(15),
			value: mode === 'asset in' ? 800n : 330n
		}
	];
	if (mode === 'asset in') {
		const change = receipts.find(
			(r) => r.outputIndex === 2 && r.assetId.equals(idA)
		)!;
		const ownership = proof.decodeProof(proof.encodeProof(change.proof));
		const challenge = tappsbt.ownershipProofPacket(
			ownership.asset,
			undefined,
			'taprt'
		);
		const request = tapchannel.virtualSigningRequest(
			challenge,
			0,
			ownership.asset.scriptKey
		);
		ownership.challengeWitness = [sign(request.sigHash, 9)];
		inputs.push({
			owner: 'initiator',
			serialId: 4n,
			prevTx: previous,
			outputIndex: change.outputIndex,
			sequence: 0xfffffffd,
			assets: [{ ownership, provenance: change.provenance }]
		});
		outputs.push({
			role: 'asset-change',
			owner: 'initiator',
			serialId: 6n,
			value: 330n,
			internalKey: pub(16),
			scriptKey: pub(17)
		});
	} else if (mode === 'asset out') {
		outputs.push({
			role: 'withdrawal',
			owner: 'acceptor',
			serialId: 3n,
			value: 500n,
			internalKey: pub(16),
			scriptKey: pub(17),
			amounts: [{ assetId: idB, amount: 50n }]
		});
	} else {
		outputs.push({
			role: 'bitcoin',
			owner: 'acceptor',
			serialId: 3n,
			value: 500n,
			script: Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 17)])
		});
	}
	const request: lightning.DualFundingRequest = {
		...fixture.request,
		attemptId: secret(51),
		termsDigest: secret(52),
		initiatorKey: pub(3).subarray(1),
		acceptorKey: pub(4).subarray(1),
		splice,
		inputs,
		outputs,
		balances: oldRows.map((r) => ({
			assetId: r.assetId,
			initiator: r.initiator + r.initiatorDelta,
			acceptor: r.acceptor + r.acceptorDelta
		}))
	};
	const verification: lightning.DualFundingVerification = {
		...fixture.verification,
		isAnchorUnspent: async (outpoint, script) =>
			outpoint.hash.equals(proof.txid(previous)) &&
			previous.txOut[outpoint.index]?.pkScript.equals(script) === true
	};
	return {
		env,
		idA,
		idB,
		context,
		group,
		oldOutpoint,
		oldRows,
		splice,
		request,
		verification
	};
}

const spliceConsent = (digest: Buffer) => ({
	initiator: sign(digest, 3),
	acceptor: sign(digest, 4)
});

describe('splicing a joint anchor with two independently issued group assets', function () {
	for (const mode of ['asset in', 'asset out', 'bitcoin only'] as const) {
		it(`confirms full histories and exact per-issuance balances for ${mode}`, async function () {
			const {
				env,
				idA,
				idB,
				context,
				group,
				oldOutpoint,
				request,
				verification
			} = await groupedSplice(mode);
			const plan = await lightning.prepareDualFunding(request, verification);
			const consent = spliceConsent(plan.layoutDigest);
			const spends = lightning.authorizeDualFunding(plan, consent);
			const isOld = (s: lightning.DualFundingSpend) =>
				oldOutpoint.hash.equals(s.outpoint.hash) &&
				oldOutpoint.index === s.outpoint.index;
			for (const id of [idA, idB]) {
				const shares = spends.filter((s) => isOld(s) && s.assetId.equals(id));
				assert.deepEqual(shares.map((s) => s.owner).sort(), [
					'acceptor',
					'initiator'
				]);
				assert(shares[0].sigHash.equals(shares[1].sigHash));
				assert(
					shares.every((s) =>
						s.scriptKey.equals(
							tapchannel.jointFundingScript(
								pub(1).subarray(1),
								pub(2).subarray(1)
							).scriptKey
						)
					)
				);
			}
			assert.equal(
				spends.filter((s) => !isOld(s)).length,
				mode === 'asset in' ? 1 : 0
			);
			const witnesses = spends.map((s) => ({
				...s,
				signature: sign(
					s.sigHash,
					isOld(s) ? (s.owner === 'initiator' ? 1 : 2) : 9
				)
			}));
			assert.throws(() =>
				lightning.completeDualFunding(
					plan,
					consent,
					witnesses.filter(
						(s) =>
							!(isOld(s) && s.assetId.equals(idA) && s.owner === 'acceptor')
					)
				)
			);
			assert.throws(() =>
				lightning.completeDualFunding(
					plan,
					consent,
					witnesses.map((s) =>
						isOld(s) && s.owner === 'acceptor'
							? { ...s, signature: sign(s.sigHash, 4) }
							: s
					)
				)
			);
			const result = lightning.completeDualFunding(plan, consent, witnesses);
			assert.deepEqual(result.transaction.txIn[0].prevOut, oldOutpoint);
			await env.wallet.broadcast(result.transaction);
			const outputs = result.prove(
				await env.chain.waitForConfirmation(result.transaction)
			);
			const observed: string[] = [];
			for (const receipt of outputs) {
				const valid = await proof.verifyFile(receipt.provenance, context);
				assert(valid.outPoint.hash.equals(proof.txid(result.transaction)));
				assert.equal(valid.outPoint.index, receipt.outputIndex);
				assert(valid.asset.groupKey?.groupPubKey.equals(group));
				const expectedKey =
					receipt.outputIndex === 0
						? tapchannel.jointFundingScript(
								request.initiatorKey,
								request.acceptorKey
							).scriptKey
						: pub(17);
				assert(
					valid.asset.scriptKey.subarray(1).equals(expectedKey.subarray(1))
				);
				observed.push(
					[
						valid.outPoint.index,
						asset.assetId(valid.asset).toString('hex'),
						valid.asset.amount
					].join(':')
				);
			}
			const expected = [
				`0:${idA.toString('hex')}:${mode === 'asset in' ? 480 : 410}`,
				`0:${idB.toString('hex')}:${mode === 'asset out' ? 200 : 250}`
			];
			if (mode === 'asset in') expected.push(`1:${idA.toString('hex')}:520`);
			if (mode === 'asset out') expected.push(`1:${idB.toString('hex')}:50`);
			assert.deepEqual(observed.sort(), expected.sort());
			if (mode === 'asset out') {
				const withdrawal = outputs.find((r) => r.outputIndex === 1)!;
				await spendWithdrawal(env, withdrawal, context, 50n);
			}
		});
	}

	it('retires an entire unencumbered issuance while the other issuance keeps its joint funding history', async function () {
		const { env, context, request, idA, idB, splice, verification } =
			await groupedSplice('asset out');
		const source = {
			...request,
			splice: {
				...splice,
				balances: splice.balances.map((b) =>
					b.assetId.equals(idB)
						? { ...b, encumbered: 0n, acceptor: 250n, acceptorDelta: -250n }
						: b
				)
			},
			balances: request.balances.filter((b) => b.assetId.equals(idA)),
			outputs: request.outputs.map((o) =>
				o.role === 'withdrawal'
					? { ...o, amounts: [{ assetId: idB, amount: 250n }] }
					: o
			)
		};
		const plan = await lightning.prepareDualFunding(source, verification);
		const consent = spliceConsent(plan.layoutDigest);
		const shares = lightning.authorizeDualFunding(plan, consent).map((s) => ({
			...s,
			signature: sign(s.sigHash, s.owner === 'initiator' ? 1 : 2)
		}));
		const result = lightning.completeDualFunding(plan, consent, shares);
		await env.wallet.broadcast(result.transaction);
		const receipts = result.prove(
			await env.chain.waitForConfirmation(result.transaction)
		);
		assert.equal(receipts.length, 2);
		for (const r of receipts) {
			const snapshot = await proof.verifyFile(r.provenance, context);
			const remains = r.assetId.equals(idA);
			assert.deepEqual(snapshot.outPoint, {
				hash: proof.txid(result.transaction),
				index: remains ? 0 : 1
			});
			assert.equal(snapshot.asset.amount, remains ? 410n : 250n);
			assert.deepEqual(
				snapshot.asset.scriptKey,
				remains
					? tapchannel.jointFundingScript(
							source.initiatorKey,
							source.acceptorKey
						).scriptKey
					: Buffer.concat([Buffer.of(2), pub(17).subarray(1)])
			);
		}
	});
	it('withdraws the last free units of one issuance while all locked units continue', async function () {
		const { env, context, request, splice, idB, verification } =
			await groupedSplice('asset out');
		const allFree = 235n;
		const source = {
			...request,
			splice: {
				...splice,
				balances: splice.balances.map((row) =>
					row.assetId.equals(idB) ? { ...row, acceptorDelta: -allFree } : row
				)
			},
			balances: request.balances.map((row) =>
				row.assetId.equals(idB) ? { ...row, acceptor: 0n } : row
			),
			outputs: request.outputs.map((output) =>
				output.role === 'withdrawal'
					? { ...output, amounts: [{ assetId: idB, amount: allFree }] }
					: output
			)
		};
		const plan = await lightning.prepareDualFunding(source, verification);
		const consents = spliceConsent(plan.layoutDigest);
		const signatures = lightning
			.authorizeDualFunding(plan, consents)
			.map((spend) => ({
				...spend,
				signature: sign(spend.sigHash, spend.owner === 'initiator' ? 1 : 2)
			}));
		const result = lightning.completeDualFunding(plan, consents, signatures);
		await env.wallet.broadcast(result.transaction);
		const receipts = result.prove(
			await env.chain.waitForConfirmation(result.transaction)
		);
		const amounts = [];
		for (const row of receipts.filter((r) => r.assetId.equals(idB))) {
			const snapshot = await proof.verifyFile(row.provenance, context);
			amounts.push([row.outputIndex, snapshot.asset.amount]);
		}
		assert.deepEqual(
			amounts.sort(([a], [b]) => Number(a) - Number(b)),
			[
				[0, 15n],
				[1, allFree]
			]
		);
	});

	it('fully withdraws one issuance and adds another from the same authenticated group', async function () {
		const { env, group, context, idA, idB, request, splice, verification } =
			await groupedSplice('asset out');
		await env.minter.queue({
			name: 'third splice issuance',
			type: asset.AssetType.Normal,
			amount: 90n,
			groupKey: group
		});
		const batch = await env.minter.finalize({ feeRate: 1 });
		await env.minter.waitForConfirmation(batch.batchId);
		const record = (await env.minter.listAssets()).find(
			(coin) => coin.name === 'third splice issuance'
		)!;
		const idC = Buffer.from(record.assetId, 'hex');
		const history = proof.decodeFile(
			await env.minter.exportProof(idC, Buffer.from(record.scriptKey, 'hex'))
		);
		const mint = proof.fileLastProof(history);
		const key = tapgarden.keyFromRecord(record.scriptKeyDescriptor!);
		const ownership = await lightning.signFundingOwnershipProof(mint, {
			chainParamsHrp: 'taprt',
			signer: env.keys,
			scriptKeyDerivation: {
				rawKey: keychain.toPsbtKeyDescriptor(key),
				tweak: Buffer.alloc(0)
			}
		});
		const external = {
			owner: 'initiator' as const,
			serialId: 4n,
			prevTx: mint.anchorTx,
			outputIndex: mint.inclusionProof.outputIndex,
			sequence: 0xfffffffd,
			assets: [{ ownership, provenance: history }]
		};
		const source = {
			...request,
			inputs: [...request.inputs, external],
			outputs: request.outputs.map((o) =>
				o.role === 'withdrawal'
					? { ...o, amounts: [{ assetId: idB, amount: 250n }] }
					: o
			),
			splice: {
				...splice,
				balances: [
					...splice.balances.map((row) =>
						row.assetId.equals(idB)
							? { ...row, acceptor: 250n, encumbered: 0n, acceptorDelta: -250n }
							: row
					),
					{
						assetId: idC,
						initiator: 0n,
						acceptor: 0n,
						encumbered: 0n,
						initiatorDelta: 90n,
						acceptorDelta: 0n
					}
				]
			},
			balances: [
				...request.balances.filter((row) => row.assetId.equals(idA)),
				{ assetId: idC, initiator: 90n, acceptor: 0n }
			]
		};
		const plan = await lightning.prepareDualFunding(source, {
			...verification,
			isAnchorUnspent: async (prev, script) =>
				(prev.hash.equals(proof.txid(mint.anchorTx)) &&
					prev.index === external.outputIndex &&
					script.equals(mint.anchorTx.txOut[prev.index].pkScript)) ||
				verification.isAnchorUnspent(prev, script)
		});
		const consents = spliceConsent(plan.layoutDigest);
		const signatures = await Promise.all(
			lightning.authorizeDualFunding(plan, consents).map(async (spend) => ({
				...spend,
				signature: spend.assetId.equals(idC)
					? await env.keys.signVirtualTx({ key, sigHash: spend.sigHash })
					: sign(spend.sigHash, spend.owner === 'initiator' ? 1 : 2)
			}))
		);
		const result = lightning.completeDualFunding(plan, consents, signatures);
		await env.wallet.broadcast(result.transaction);
		const receipts = result.prove(
			await env.chain.waitForConfirmation(result.transaction)
		);
		const verified = await Promise.all(
			receipts.map(async (r) => {
				const snapshot = await proof.verifyFile(r.provenance, context);
				assert(snapshot.asset.groupKey?.groupPubKey.equals(group));
				return [
					snapshot.outPoint.index,
					asset.assetId(snapshot.asset).toString('hex'),
					snapshot.asset.amount
				].join(':');
			})
		);
		assert.deepEqual(
			verified.sort(),
			[
				[0, idA.toString('hex'), 410n],
				[0, idC.toString('hex'), 90n],
				[1, idB.toString('hex'), 250n]
			]
				.map((row) => row.join(':'))
				.sort()
		);
	});

	it('freezes the supplied old root, participant keys and withdrawal descriptor before the first chain lookup', async function () {
		const { request, splice, verification } = await groupedSplice('asset out');
		const original = await lightning.prepareDualFunding(request, verification);
		let resume!: () => void;
		const wait = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const pending = lightning.prepareDualFunding(request, {
			...verification,
			isAnchorUnspent: async (prev, script) => {
				await wait;
				return verification.isAnchorUnspent(prev, script);
			}
		});
		const withdrawal = request.outputs.find((o) => o.role === 'withdrawal');
		assert(withdrawal?.role === 'withdrawal');
		splice.oldFundingRoot.fill(0);
		splice.initiatorKey.fill(0);
		withdrawal.scriptKey.fill(0);
		withdrawal.amounts[0].assetId.fill(0);
		resume();
		const frozen = await pending;
		assert(frozen.layoutDigest.equals(original.layoutDigest));
	});

	it('refuses missing or misattributed externally funded change', async function () {
		const { request, verification } = await groupedSplice('asset in');
		await lightning.prepareDualFunding(request, verification);
		const [funding, change] = request.outputs;
		assert(change.role === 'asset-change');
		for (const outputs of [
			[funding],
			[funding, { ...change, owner: 'acceptor' as const, serialId: 3n }]
		]) {
			await assert.rejects(
				lightning.prepareDualFunding({ ...request, outputs }, verification)
			);
		}
	});

	it('requires the full confirmed old funding set, correct root, live prevout and both original keys', async function () {
		const { request, splice, verification } =
			await groupedSplice('bitcoin only');
		await lightning.prepareDualFunding(request, verification);
		const remaining = splice.balances.slice(0, 1);
		const histories = splice.histories.filter((f) =>
			asset.assetId(proof.fileLastProof(f).asset).equals(remaining[0].assetId)
		);
		for (const changed of [
			{
				...request,
				splice: { ...splice, histories, balances: remaining },
				balances: request.balances.slice(0, 1)
			},
			{ ...request, splice: { ...splice, oldFundingRoot: secret(59) } },
			{
				...request,
				splice: { ...splice, oldOutpoint: { ...splice.oldOutpoint, index: 2 } }
			},
			{ ...request, splice: { ...splice, acceptorKey: pub(4).subarray(1) } },
			{ ...request, groupKey: pub(26) },
			{
				...request,
				inputs: [...request.inputs, { ...request.inputs[0], serialId: 4n }]
			},
			{
				...request,
				splice: { ...splice, histories: [histories[0], histories[0]] }
			}
		])
			await assert.rejects(lightning.prepareDualFunding(changed, verification));
		await assert.rejects(
			lightning.prepareDualFunding(request, {
				...verification,
				isAnchorUnspent: async () => false
			})
		);
		const alteredHistory = proof.decodeFile(proof.encodeFile(histories[0]));
		const orphan = proof.fileLastProof(alteredHistory);
		orphan.blockHeader = {
			...orphan.blockHeader,
			nonce: orphan.blockHeader.nonce + 1
		};
		const invalidHistory = proof.newFile(alteredHistory.version, [orphan]);
		await assert.rejects(
			lightning.prepareDualFunding(
				{
					...request,
					splice: {
						...splice,
						histories: [
							invalidHistory,
							...splice.histories.filter((file) => file !== histories[0])
						]
					}
				},
				verification
			)
		);
	});

	it('refuses unauthorized changes in owner, issuance, free units or withdrawal kind', async function () {
		const { request, idA, idB, splice, verification } =
			await groupedSplice('asset out');
		await lightning.prepareDualFunding(request, verification);
		const [funding, output] = request.outputs;
		assert(output.role === 'withdrawal');
		const overdrawn = splice.balances.map((r) =>
			r.assetId.equals(idB) ? { ...r, acceptorDelta: -245n } : r
		);
		for (const changed of [
			{
				...request,
				outputs: [
					funding,
					{ ...output, owner: 'initiator' as const, serialId: 4n }
				]
			},
			{
				...request,
				outputs: [
					funding,
					{ ...output, amounts: [{ assetId: idA, amount: 50n }] }
				]
			},
			{
				...request,
				outputs: [
					funding,
					{ ...output, amounts: [{ assetId: idB, amount: 49n }] }
				]
			},
			{
				...request,
				outputs: [funding, { ...output, role: 'asset-change' as const }]
			},
			{
				...request,
				outputs: [
					funding,
					{ ...output, amounts: [{ assetId: idB, amount: 245n }] }
				],
				splice: { ...splice, balances: overdrawn },
				balances: request.balances.map((r) =>
					r.assetId.equals(idB) ? { ...r, acceptor: -10n } : r
				)
			},
			{
				...request,
				balances: request.balances.map((r) =>
					r.assetId.equals(idB)
						? { ...r, initiator: 1n, acceptor: r.acceptor - 1n }
						: r
				)
			}
		])
			await assert.rejects(lightning.prepareDualFunding(changed, verification));
	});

	it('binds both consents to the withdrawal recipient, old allocations and Bitcoin fee', async function () {
		const { request, splice, oldRows, verification } =
			await groupedSplice('asset out');
		const base = await lightning.prepareDualFunding(request, verification);
		const consent = spliceConsent(base.layoutDigest);
		const differentRecipient = request.outputs.map((o) =>
			o.role === 'withdrawal' ? { ...o, scriptKey: pub(19) } : o
		);
		const otherAllocations = oldRows.map((r, i) =>
			i === 0
				? { ...r, initiator: r.initiator - 1n, acceptor: r.acceptor + 1n }
				: r
		);
		const otherFee = request.outputs.map((o) =>
			o.role === 'funding' ? { ...o, value: o.value - 1n } : o
		);
		for (const changed of [
			{ ...request, outputs: differentRecipient },
			{
				...request,
				splice: { ...splice, balances: otherAllocations },
				balances: request.balances.map((r, i) =>
					i === 0
						? { ...r, initiator: r.initiator - 1n, acceptor: r.acceptor + 1n }
						: r
				)
			},
			{ ...request, outputs: otherFee }
		]) {
			const alternative = await lightning.prepareDualFunding(
				changed,
				verification
			);
			assert(!alternative.layoutDigest.equals(base.layoutDigest));
			assert.throws(() => lightning.authorizeDualFunding(alternative, consent));
		}
	});

	it('H1: keeps each mode layout and final digests, transaction, root and proofs, as at 20f020e', async function () {
		this.timeout(20000);
		const hex = (b: Buffer): string => b.toString('hex');
		const observed: Record<string, string[]> = {};
		for (const mode of ['asset in', 'asset out', 'bitcoin only'] as const) {
			const { oldOutpoint, request, verification } = await groupedSplice(mode);
			const plan = await lightning.prepareDualFunding(request, verification);
			const consent = spliceConsent(plan.layoutDigest);
			const isOld = (s: lightning.DualFundingSpend): boolean =>
				oldOutpoint.hash.equals(s.outpoint.hash) &&
				oldOutpoint.index === s.outpoint.index;
			const witnesses = lightning
				.authorizeDualFunding(plan, consent)
				.map((s) => ({
					...s,
					signature: sign(
						s.sigHash,
						isOld(s) ? (s.owner === 'initiator' ? 1 : 2) : 9
					)
				}));
			const result = lightning.completeDualFunding(plan, consent, witnesses);
			const files = Buffer.concat(
				result.prove().map((r) => proof.encodeFile(r.provenance))
			);
			observed[mode] = [
				hex(plan.layoutDigest),
				hex(result.finalDigest),
				hex(proof.txid(result.transaction)),
				hex(result.fundingRoot),
				createHash('sha256').update(files).digest('hex')
			];
		}
		assert.deepEqual(observed, {
			'asset in': [
				'165effd9a747205c01534636f349e565566a7cd4e3ed69d06ea16af55043678a',
				'f1be50f32967512a122b7291831cc80eca3471e3ae0fe99c24750df9e13924ac',
				'57e0039de9a566527f4923f75839dc0dde2af91a465b8be9a8e0dcb91dc8cae1',
				'c17ec3fa3098dfafbc737958551926d744db7558837f948390f78fb146452dc8',
				'c20b530d28fc7f11d8de9a11f656a73ff5723bd763fb8f29fdccb67aa3adcf04'
			],
			'asset out': [
				'd2dc463cd701238cb5387db8237d8439c507803d1e7cf1f5ad1c8d24b9808f59',
				'9236eadd5e8d3a3949a0a9883c332663205c255616e45e3972a900a81b058c3a',
				'f2c0a32c15e192dc629d821790bcadcbcdce0f253af12356dd83b400627e5e5e',
				'86f295d446bce1ed4049445fb0aa361d85e1d7538743f18306e54748512ed3f3',
				'5811e4a9561afb5dd552005749b8da945478b99d092fc7357b52897ed24c6d78'
			],
			'bitcoin only': [
				'cf3c79fbe4b14fc9c31bdda77cdc09b5dfe98ddcbebd7cc56131f69a8fc9f5a9',
				'84e0c5e1ca188a74ed5a4317ed653577e97448831bd736867cb46451c778c6df',
				'6a7a7b46e2886cd1162289ece17535b9968170fd9ae22e266a237e108e6a8297',
				'497011b19d8478e48e8456bd7f3953450fcb88a1b8b8b1e60cf60e95d857edd4',
				'582154378fbcd9cb0ad7afd2723f94ab0ddb8e6a0b8aab3e8064fdb4990653d0'
			]
		});
	});
});
