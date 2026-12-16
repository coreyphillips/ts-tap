import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { asset, lightning, proof, tapchannel } from '../../src';
import {
	acknowledge,
	fixture,
	pub,
	secret,
	sign
} from './dual_funding_fixtures';
import { fund, groupedFundingFixture } from './dual_grouped_funding_fixture';
import {
	coinTx,
	convert,
	outpointKey,
	p2tr,
	p2wpkh,
	peers,
	plainParent,
	spendWithdrawal,
	threeCoins,
	toAsset,
	toBitcoin,
	type ConversionFixture
} from './dual_conversion_fixture';

type Req = lightning.ConversionRequest;
type ToAsset = Extract<Req, { direction: 'to-asset' }>;
type ToBitcoin = Extract<Req, { direction: 'to-bitcoin' }>;
type Owner = 'initiator' | 'acceptor';

const INVALID = 'ERR_FUNDING_INVALID_PROOF';
const hex = (b: Buffer): string => b.toString('hex');
const sha = (b: Buffer): Buffer => createHash('sha256').update(b).digest();
const files = (rs: readonly lightning.DualFundingReceipt[]): Buffer =>
	Buffer.concat(rs.map((r) => proof.encodeFile(r.provenance)));
const refused = (
	text: string
): { name: string; code: string; message: string } => ({
	name: 'TapError',
	code: INVALID,
	message: `${INVALID}: ${text}`
});
const jointKey = (a: number, b: number): Buffer =>
	tapchannel.jointFundingScript(pub(a).subarray(1), pub(b).subarray(1))
		.scriptKey;
const xonly = (key: Buffer): Buffer => key.subarray(key.length - 32);
const serialIndex = (r: Req, serial: bigint): number =>
	[...r.outputs]
		.sort((a, b) => (a.serialId < b.serialId ? -1 : 1))
		.findIndex((o) => o.serialId === serial);

/** Verifies every receipt after confirmation; returns `index:id:amount:scriptKey` rows. */
async function verified(
	receipts: readonly lightning.DualFundingReceipt[],
	context: proof.VerifierContext,
	tx: proof.MsgTx
): Promise<string[]> {
	const rows: string[] = [];
	for (const r of receipts) {
		const snapshot = await proof.verifyFile(r.provenance, context);
		assert(snapshot.outPoint.hash.equals(proof.txid(tx)));
		assert.equal(snapshot.outPoint.index, r.outputIndex);
		assert(asset.assetId(snapshot.asset).equals(r.assetId));
		rows.push(
			[
				r.outputIndex,
				hex(r.assetId),
				snapshot.asset.amount,
				hex(xonly(snapshot.asset.scriptKey))
			].join(':')
		);
	}
	return rows.sort();
}
const row = (index: number, id: Buffer, amount: bigint, key: Buffer): string =>
	[index, hex(id), amount, hex(xonly(key))].join(':');

async function confirm(
	fx: ConversionFixture,
	tx: proof.MsgTx
): Promise<proof.AnchorBlock> {
	await fx.env.wallet.broadcast(tx);
	return fx.env.chain.waitForConfirmation(tx);
}

const mv = (
	assetId: Buffer,
	from: Owner,
	outputSerial: bigint,
	units: bigint
): lightning.ConversionMovement => ({ assetId, from, outputSerial, units });
/** Expected movements of two issuances, lower asset id first. */
const ordered = (
	ids: readonly Buffer[],
	byId: (id: Buffer) => lightning.ConversionMovement[]
): lightning.ConversionMovement[] =>
	[...ids].sort(Buffer.compare).flatMap(byId);

describe('a conversion trade: the funding transfer to an asset', function () {
	this.timeout(20000);

	it('A1: the initiator sells 410 and 150 from a 600-unit coin: the plain parent is input 0, 560 go to the candidate key under the new root, 40 return as change', async () => {
		const fx = await toAsset({ seller: 'initiator', units: [[410n, 150n]] });
		const request = fx.request as ToAsset;
		const [id] = fx.ids;
		const { spends, completed } = await convert(fx);
		assert.deepEqual(
			spends.map((s) => s.owner),
			['initiator']
		);
		assert.equal(completed.direction, 'to-asset');
		const tx = completed.transaction;
		assert.equal(tx.version, 2);
		assert.deepEqual(tx.txIn[0].prevOut, request.parent.outpoint);
		assert.equal(tx.txIn[0].sequence, 0xfffffffd);
		assert.deepEqual(tx.txIn[1].prevOut, {
			hash: proof.txid(request.inputs[0].prevTx),
			index: request.inputs[0].outputIndex
		});
		assert.equal(tx.txIn.length, 2);
		assert.equal(completed.fundingIndex, 0);
		assert(completed.fundingRoot);
		assert(
			tx.txOut[0].pkScript.equals(p2tr(pub(6), completed.fundingRoot)),
			'the funding script is P2TR of the internal key under the root'
		);
		assert.equal(tx.txOut[0].value, 150000n);
		assert.equal(completed.proofs, undefined);
		assert.equal(completed.proofDigest, undefined);
		const block = await confirm(fx, tx);
		const receipts = completed.prove(block);
		assert.deepEqual(
			await verified(receipts, fx.context, tx),
			[row(0, id, 560n, jointKey(1, 2)), row(1, id, 40n, pub(8))].sort()
		);
		const funding = receipts.find((r) => r.outputIndex === 0)!;
		const tip = proof.fileLastProof(funding.provenance);
		assert(tip.inclusionProof.internalKey.equals(pub(6)));
	});

	it('A2: the acceptor sells from its 400-unit coin at odd serials, and the initiator pays from a wallet coin with bitcoin change', async () => {
		const fx = await toAsset({
			seller: 'acceptor',
			units: [[150n, 200n]],
			wallet: true
		});
		const [id] = fx.ids;
		const { spends, completed } = await convert(fx);
		assert.deepEqual(
			spends.map((s) => s.owner),
			['acceptor']
		);
		const tx = completed.transaction;
		assert.deepEqual(
			tx.txIn.map((i) => i.prevOut),
			[
				(fx.request as ToAsset).parent.outpoint,
				...fx.request.inputs.map((i) => ({
					hash: proof.txid(i.prevTx),
					index: i.outputIndex
				}))
			]
		);
		assert.deepEqual(
			fx.request.inputs.map((i) => [i.owner, i.serialId]),
			[
				['acceptor', 1n],
				['initiator', 10n]
			]
		);
		assert.deepEqual(tx.txOut[2], { value: 4000n, pkScript: p2wpkh(53) });
		const block = await confirm(fx, tx);
		assert.deepEqual(
			await verified(completed.prove(block), fx.context, tx),
			[row(0, id, 350n, jointKey(1, 2)), row(1, id, 50n, pub(8))].sort()
		);
	});

	for (const [units, change] of [
		[[1n, 0n], 599n],
		[[0n, 1n], 599n],
		[[600n, 0n], 0n]
	] as const)
		it(`A3: the smallest balances: (${units.join(', ')}) leaves ${change} in change`, async () => {
			const fx = await toAsset({ seller: 'initiator', units: [units] });
			const [id] = fx.ids;
			assert.equal(
				fx.request.outputs.some((o) => o.role === 'asset-change'),
				change > 0n
			);
			const { completed } = await convert(fx);
			const tx = completed.transaction;
			const block = await confirm(fx, tx);
			const expected = [row(0, id, units[0] + units[1], jointKey(1, 2))];
			if (change) expected.push(row(1, id, change, pub(8)));
			assert.deepEqual(
				await verified(completed.prove(block), fx.context, tx),
				expected.sort()
			);
			assert.equal(tx.txOut.length, change ? 2 : 1);
		});

	it('A4: two issuances of one group, both coins the seller own, fund both holders under one root', async () => {
		const fx = await toAsset({
			seller: 'initiator',
			units: [
				[300n, 100n],
				[0n, 250n]
			],
			grouped: true
		});
		const [idA, idB] = fx.ids;
		const { spends, completed } = await convert(fx);
		assert.deepEqual(
			spends.map((s) => s.owner),
			['initiator', 'initiator']
		);
		const tx = completed.transaction;
		assert.equal(tx.txIn.length, 3);
		assert(tx.txOut[0].pkScript.equals(p2tr(pub(6), completed.fundingRoot!)));
		const block = await confirm(fx, tx);
		const receipts = completed.prove(block);
		for (const r of receipts) {
			const snapshot = await proof.verifyFile(r.provenance, fx.context);
			assert(snapshot.asset.groupKey?.groupPubKey.equals(fx.request.groupKey!));
		}
		assert.deepEqual(
			await verified(receipts, fx.context, tx),
			[
				row(0, idA, 400n, jointKey(1, 2)),
				row(0, idB, 250n, jointKey(1, 2)),
				row(1, idA, 600n, pub(8)),
				row(1, idB, 350n, pub(8))
			].sort()
		);
	});
	it('A5: one seller coin holding both issuances of the group funds both holders and keeps both changes', async () => {
		const fx = await toAsset({
			seller: 'initiator',
			units: [
				[300n, 100n],
				[0n, 250n]
			],
			grouped: true,
			oneCoin: true
		});
		const [idA, idB] = fx.ids;
		assert.equal(fx.request.inputs.length, 1);
		assert.equal(fx.request.inputs[0].assets?.length, 2);
		const { spends, completed } = await convert(fx);
		assert.deepEqual(
			spends.map((s) => s.owner),
			['initiator', 'initiator']
		);
		const tx = completed.transaction;
		const block = await confirm(fx, tx);
		assert.deepEqual(
			await verified(completed.prove(block), fx.context, tx),
			[
				row(0, idA, 400n, jointKey(1, 2)),
				row(0, idB, 250n, jointKey(1, 2)),
				row(1, idA, 600n, pub(8)),
				row(1, idB, 350n, pub(8))
			].sort()
		);
	});

	it('A6: three seller coins of one issuance: each proof carries the other two coins as additional inputs, in serial order', async () => {
		const fx = await threeCoins();
		const [id] = fx.ids;
		const { spends, completed } = await convert(fx);
		assert.equal(spends.length, 3);
		const tx = completed.transaction;
		assert.equal(tx.txIn.length, 4);
		const coins = proof.txid(fx.request.inputs[0].prevTx);
		const block = await confirm(fx, tx);
		const receipts = completed.prove(block);
		for (const r of receipts)
			assert.deepEqual(
				proof
					.fileLastProof(r.provenance)
					.additionalInputs.map((f) =>
						proof.proofOutPoint(proof.fileLastProof(f))
					),
				[1, 2].map((index) => ({ hash: coins, index }))
			);
		assert.deepEqual(
			await verified(receipts, fx.context, tx),
			[row(0, id, 950n, jointKey(1, 2)), row(1, id, 50n, pub(8))].sort()
		);
	});
});

describe('a conversion trade: the funding transfer to bitcoin', function () {
	this.timeout(20000);

	it('B1: the acceptor buys the parent: four joint shares, one withdrawal of 410 A and 250 B, a BIP 86 funding output and no root', async () => {
		const fx = await toBitcoin({ buyer: 'acceptor' });
		const request = fx.request as ToBitcoin;
		const [idA, idB] = fx.ids;
		const { spends, completed } = await convert(fx);
		assert.equal(spends.length, 4);
		for (const id of [idA, idB]) {
			const shares = spends.filter((s) => s.assetId.equals(id));
			assert.deepEqual(shares.map((s) => s.owner).sort(), [
				'acceptor',
				'initiator'
			]);
			assert(shares[0].sigHash.equals(shares[1].sigHash));
			for (const s of shares) {
				assert.deepEqual(s.outpoint, request.parent.outpoint);
				assert(s.scriptKey.equals(jointKey(1, 2)));
			}
		}
		assert.equal(completed.direction, 'to-bitcoin');
		assert.equal(completed.fundingRoot, undefined);
		const tx = completed.transaction;
		assert.deepEqual(
			tx.txIn.map((i) => i.prevOut),
			[request.parent.outpoint]
		);
		assert.equal(completed.fundingIndex, 0);
		assert(tx.txOut[0].pkScript.equals(p2tr(pub(15))), 'BIP 86 of its key');
		assert.equal(tx.txOut[0].value, 180n);
		assert(completed.proofs && completed.proofDigest);
		assert(completed.proofDigest.equals(sha(completed.proofs)));
		const decoded = lightning.decodeConversionProofs(completed.proofs);
		assert(decoded.attemptId.equals(request.attemptId));
		assert.deepEqual(
			decoded.receipts.map((r) => [r.outputIndex, hex(r.assetId)]),
			completed.prove().map((r) => [r.outputIndex, hex(r.assetId)])
		);
		assert(files(decoded.receipts).equals(files(completed.prove())));
		const block = await confirm(fx, tx);
		const receipts = completed.prove(block);
		assert.deepEqual(
			await verified(receipts, fx.context, tx),
			[row(1, idA, 410n, pub(17)), row(1, idB, 250n, pub(17))].sort()
		);
		// Every withdrawal proof excludes the funding output by its BIP 86 key.
		for (const r of receipts) {
			const tip = proof.fileLastProof(r.provenance);
			assert(
				tip.exclusionProofs.some(
					(e) => e.outputIndex === 0 && e.internalKey.equals(pub(15))
				)
			);
		}
	});

	it('B2: the initiator buys into two withdrawals, the second holding A alone and spent on, and the acceptor takes a BIP 86 output', async () => {
		const fx = await toBitcoin({
			buyer: 'initiator',
			withdrawals: [
				{ A: 300n, B: 250n, key: 18 },
				{ A: 110n, key: 17 }
			],
			wallet: true
		});
		const [idA, idB] = fx.ids;
		assert.deepEqual(
			lightning.conversionMovements(fx.request),
			ordered(fx.ids, (id) =>
				id.equals(idA)
					? [mv(idA, 'initiator', 4n, 300n), mv(idA, 'initiator', 6n, 110n)]
					: [mv(idB, 'acceptor', 4n, 250n)]
			)
		);
		const { completed } = await convert(fx);
		const tx = completed.transaction;
		assert.deepEqual(tx.txOut[3], { value: 4000n, pkScript: p2tr(pub(51)) });
		const block = await confirm(fx, tx);
		const receipts = completed.prove(block);
		for (const r of receipts)
			assert(
				proof
					.fileLastProof(r.provenance)
					.exclusionProofs.some(
						(e) => e.outputIndex === 3 && e.internalKey.equals(pub(51))
					)
			);
		assert.deepEqual(
			await verified(receipts, fx.context, tx),
			[
				row(1, idA, 300n, pub(18)),
				row(1, idB, 250n, pub(18)),
				row(2, idA, 110n, pub(17))
			].sort()
		);
		await spendWithdrawal(
			fx.env,
			receipts.find((r) => r.outputIndex === 2)!,
			fx.context,
			110n
		);
	});

	it('B3: both holders units of A in one withdrawal: two movements, one receipt of 410, two retained receipts with its file', async () => {
		const fx = await toBitcoin({
			buyer: 'acceptor',
			split: [
				[200n, 210n],
				[0n, 250n]
			]
		});
		const [idA, idB] = fx.ids;
		const movements = lightning.conversionMovements(fx.request);
		assert.deepEqual(
			movements,
			ordered(fx.ids, (id) =>
				id.equals(idA)
					? [mv(idA, 'initiator', 3n, 200n), mv(idA, 'acceptor', 3n, 210n)]
					: [mv(idB, 'acceptor', 3n, 250n)]
			)
		);
		const { completed } = await convert(fx);
		const receipts = completed.prove();
		const ofA = receipts.filter((r) => r.assetId.equals(idA));
		assert.equal(ofA.length, 1);
		assert.equal(proof.fileLastProof(ofA[0].provenance).asset.amount, 410n);
		// 3.7's mapping: one receipt per movement, the file of prove()'s receipt
		// at that output and issuance.
		const retained = movements.map((m) => {
			const outputIndex = serialIndex(fx.request, m.outputSerial);
			const r = receipts.find(
				(x) => x.outputIndex === outputIndex && x.assetId.equals(m.assetId)
			)!;
			return {
				outputIndex,
				assetId: m.assetId,
				units: m.units,
				proof: r.provenance
			};
		});
		const forA = retained.filter((r) => r.assetId.equals(idA));
		assert.deepEqual(
			forA.map((r) => r.units),
			[200n, 210n]
		);
		assert(
			proof.encodeFile(forA[0].proof).equals(proof.encodeFile(forA[1].proof))
		);
		for (const r of receipts) {
			const sum = retained
				.filter(
					(x) => x.outputIndex === r.outputIndex && x.assetId.equals(r.assetId)
				)
				.reduce((n, x) => n + x.units, 0n);
			assert.equal(sum, proof.fileLastProof(r.provenance).asset.amount);
		}
	});

	it('R1: there and back with one unit: a plain parent to an asset, confirmed, then that candidate to bitcoin and the unit spent', async () => {
		const fx = await toAsset({ seller: 'initiator', units: [[1n, 0n]] });
		const [id] = fx.ids;
		const there = await convert(fx);
		const thereTx = there.completed.transaction;
		const funding = there.completed
			.prove(await confirm(fx, thereTx))
			.filter((r) => r.outputIndex === there.completed.fundingIndex);
		assert.equal(funding.length, 1);
		const outpoint = {
			hash: proof.txid(thereTx),
			index: there.completed.fundingIndex
		};
		fx.coins.set(outpointKey(outpoint), thereTx.txOut[outpoint.index].pkScript);
		const back: Req = {
			direction: 'to-bitcoin',
			buyer: 'acceptor',
			attemptId: secret(81),
			termsDigest: secret(82),
			initiatorKey: pub(3).subarray(1),
			acceptorKey: pub(4).subarray(1),
			lockTime: 0,
			parent: {
				serialId: 0n,
				outpoint,
				sequence: 0xfffffffd,
				root: there.completed.fundingRoot!,
				initiatorKey: pub(1).subarray(1),
				acceptorKey: pub(2).subarray(1),
				histories: funding.map((r) => r.provenance),
				units: [{ assetId: id, initiator: 1n, acceptor: 0n }]
			},
			inputs: [],
			outputs: [
				{ role: 'funding', serialId: 2n, internalKey: pub(15), value: 140000n },
				{
					role: 'withdrawal',
					owner: 'acceptor',
					serialId: 3n,
					value: 330n,
					internalKey: pub(16),
					scriptKey: pub(17),
					amounts: [{ assetId: id, amount: 1n }]
				}
			]
		};
		assert.deepEqual(lightning.conversionMovements(back), [
			mv(id, 'initiator', 3n, 1n)
		]);
		const plan = await lightning.prepareConversionFunding(
			back,
			fx.verification
		);
		const consent = {
			initiator: sign(plan.layoutDigest, 3),
			acceptor: sign(plan.layoutDigest, 4)
		};
		const shares = lightning.authorizeDualFunding(plan, consent).map((s) => ({
			...s,
			signature: sign(s.sigHash, s.owner === 'initiator' ? 1 : 2)
		}));
		assert.equal(shares.length, 2);
		const completed = lightning.completeConversionFunding(
			plan,
			consent,
			shares
		);
		const tx = completed.transaction;
		assert(tx.txOut[0].pkScript.equals(p2tr(pub(15))));
		const receipts = completed.prove(await confirm(fx, tx));
		assert.deepEqual(await verified(receipts, fx.context, tx), [
			row(1, id, 1n, pub(17))
		]);
		await spendWithdrawal(fx.env, receipts[0], fx.context, 1n);
	});
});

describe('a conversion trade: determinism', function () {
	this.timeout(20000);
	const cases: [string, () => Promise<ConversionFixture>][] = [
		[
			'A1',
			(): Promise<ConversionFixture> =>
				toAsset({ seller: 'initiator', units: [[410n, 150n]] })
		],
		[
			'A4',
			(): Promise<ConversionFixture> =>
				toAsset({
					seller: 'initiator',
					units: [
						[300n, 100n],
						[0n, 250n]
					],
					grouped: true,
					wallet: true
				})
		],
		[
			'A5',
			(): Promise<ConversionFixture> =>
				toAsset({
					seller: 'initiator',
					units: [
						[300n, 100n],
						[0n, 250n]
					],
					grouped: true,
					oneCoin: true
				})
		],
		['A6', (): Promise<ConversionFixture> => threeCoins()],
		['B1', (): Promise<ConversionFixture> => toBitcoin({ buyer: 'acceptor' })],
		[
			'B2',
			(): Promise<ConversionFixture> =>
				toBitcoin({
					buyer: 'initiator',
					withdrawals: [
						{ A: 300n, B: 250n, key: 18 },
						{ A: 110n, key: 17 }
					],
					wallet: true
				})
		]
	];
	for (const [name, make] of cases)
		it(`D1: both peers of ${name}, one from bytes with every sorted list reversed, agree on every byte`, async () => {
			const fx = await make();
			const { plans, spends, completed } = await peers(fx);
			const [a, b] = completed;
			assert(plans[0].layoutDigest.equals(plans[1].layoutDigest));
			assert.deepEqual(spends[0], spends[1]);
			assert(
				proof.encodeTx(a.transaction).equals(proof.encodeTx(b.transaction))
			);
			assert.equal(a.fundingIndex, b.fundingIndex);
			assert.deepEqual(a.fundingRoot, b.fundingRoot);
			assert.equal(a.fundingRoot === undefined, name.startsWith('B'));
			const encoded = (
				c: lightning.CompletedConversion,
				block?: proof.AnchorBlock
			): unknown[] =>
				c
					.prove(block)
					.map((r) => [
						r.outputIndex,
						hex(r.assetId),
						hex(proof.encodeFile(r.provenance))
					]);
			assert.deepEqual(encoded(a), encoded(b));
			assert.deepEqual(a.proofs, b.proofs);
			assert.deepEqual(a.proofDigest, b.proofDigest);
			assert.equal(a.proofs === undefined, name.startsWith('A'));
			const block = await confirm(fx, a.transaction);
			assert.deepEqual(encoded(a, block), encoded(b, block));
		});

	it('D2: every field of the plan digest, changed alone, changes it', async () => {
		const fa = await toAsset({ seller: 'initiator', units: [[410n, 150n]] });
		const fb = await toBitcoin({ buyer: 'acceptor' });
		const a = fa.request as ToAsset;
		const b = fb.request as ToBitcoin;
		const any = async (): Promise<boolean> => true;
		const digest = async (fx: ConversionFixture, r: Req): Promise<string> =>
			hex(
				(
					await lightning.prepareConversionFunding(r, {
						...fx.verification,
						isAnchorUnspent: any
					})
				).layoutDigest
			);
		const [seller] = a.inputs;
		const [funding, change] = a.outputs;
		assert(change.role === 'asset-change');
		const toAssetVariants: [string, ToAsset][] = [
			['terms', { ...a, termsDigest: secret(73) }],
			['attempt', { ...a, attemptId: secret(74) }],
			['lock time', { ...a, lockTime: 7 }],
			['initiator key', { ...a, initiatorKey: pub(11).subarray(1) }],
			['parent serial', { ...a, parent: { ...a.parent, serialId: 10n } }],
			[
				'parent txid',
				{
					...a,
					parent: { ...a.parent, outpoint: { hash: secret(75), index: 0 } }
				}
			],
			[
				'parent index',
				{
					...a,
					parent: { ...a.parent, outpoint: { ...a.parent.outpoint, index: 1 } }
				}
			],
			[
				'parent sequence',
				{ ...a, parent: { ...a.parent, sequence: 0xfffffffc } }
			],
			['parent value', { ...a, parent: { ...a.parent, valueSats: 100001n } }],
			['parent key', { ...a, parent: { ...a.parent, internalKey: pub(21) } }],
			[
				'a row',
				{ ...a, units: [{ ...a.units[0], initiator: 409n, acceptor: 151n }] }
			],
			[
				'an input sequence',
				{ ...a, inputs: [{ ...seller, sequence: 0xfffffffc }] }
			],
			[
				'an output key',
				{ ...a, outputs: [funding, { ...change, scriptKey: pub(9) }] }
			],
			[
				'an output value',
				{ ...a, outputs: [{ ...funding, value: 149999n }, change] }
			]
		];
		const [bFunding, withdrawal] = b.outputs;
		assert(bFunding.role === 'funding' && withdrawal.role === 'withdrawal');
		const toBitcoinVariants: [string, ToBitcoin][] = [
			['fresh initiator key', { ...b, initiatorKey: pub(5).subarray(1) }],
			['fresh acceptor key', { ...b, acceptorKey: pub(6).subarray(1) }],
			[
				'fresh keys swapped',
				{ ...b, initiatorKey: b.acceptorKey, acceptorKey: b.initiatorKey }
			],
			[
				'parent keys swapped',
				{
					...b,
					parent: {
						...b.parent,
						initiatorKey: b.parent.acceptorKey,
						acceptorKey: b.parent.initiatorKey
					}
				}
			],
			[
				'the split of a row',
				{
					...b,
					parent: {
						...b.parent,
						units: b.parent.units.map((u, i) =>
							i === 0 ? { ...u, initiator: 400n, acceptor: 10n } : u
						)
					}
				}
			],
			['parent serial', { ...b, parent: { ...b.parent, serialId: 4n } }],
			['parent sequence', { ...b, parent: { ...b.parent, sequence: 1 } }],
			['lock time', { ...b, lockTime: 9 }],
			[
				'the funding key',
				{ ...b, outputs: [{ ...bFunding, internalKey: pub(14) }, withdrawal] }
			],
			[
				'the funding value',
				{ ...b, outputs: [{ ...bFunding, value: 181n }, withdrawal] }
			],
			[
				'the holder (with its withdrawal)',
				{
					...b,
					buyer: 'initiator',
					outputs: [
						bFunding,
						{ ...withdrawal, owner: 'initiator', serialId: 4n }
					]
				}
			]
		];
		const seen = new Map<string, string>();
		for (const [fx, base, variants] of [
			[fa, a, toAssetVariants],
			[fb, b, toBitcoinVariants]
		] as const) {
			const original = await digest(fx, base);
			assert(!seen.has(original));
			seen.set(original, base.direction);
			for (const [name, changed] of variants) {
				const d = await digest(fx, changed);
				assert(!seen.has(d), `${base.direction} ${name} leaves the digest`);
				seen.set(d, name);
			}
		}
		// The group key, the parent's root and its histories cannot change alone:
		// each is bound to the verified coins, so a change is refused.
		await assert.rejects(
			lightning.prepareConversionFunding(
				{ ...a, groupKey: pub(26) },
				fa.verification
			),
			refused('funding input has an unexpected issuance, anchor or group')
		);
		await assert.rejects(
			lightning.prepareConversionFunding(
				{ ...b, groupKey: pub(26) },
				fb.verification
			)
		);
		await assert.rejects(
			lightning.prepareConversionFunding(
				{ ...b, parent: { ...b.parent, root: secret(59) } },
				fb.verification
			),
			refused(
				'old funding history differs from the agreed outpoint, keys, root or balances'
			)
		);
	});

	it('D2: A1 and B1 keep their plan digest, transaction and proofs, as recorded from a run of the code commit', async () => {
		const a1 = await convert(
			await toAsset({ seller: 'initiator', units: [[410n, 150n]] })
		);
		const b1 = await convert(await toBitcoin({ buyer: 'acceptor' }));
		assert.deepEqual(
			{
				A1: [
					hex(a1.plan.layoutDigest),
					hex(proof.txid(a1.completed.transaction)),
					hex(sha(files(a1.completed.prove())))
				],
				B1: [
					hex(b1.plan.layoutDigest),
					hex(proof.txid(b1.completed.transaction)),
					hex(b1.completed.proofDigest!)
				]
			},
			{
				A1: [
					'f8159bceb462ea73eceb209e2cfc8fc602b0f819757cca51230cf495a6b577c3',
					'9d1749622256a22a7d02b1ecce2745e1a789eff47d245a1ec15238170b11f3b7',
					'dc733e37385c1e08962311b0dfec8c7c095b403d2fd79c37faef6e3883e79c7c'
				],
				B1: [
					'1437508f0abfb495a5f9ad7dd59b9f63a651b90c5a6e6ca3ef07c5a6bbe0107c',
					'7819af0d94ed6bd39b7279e492697137d748202e1e67cddcec62261f5590ff6c',
					'0cdcedeba6ef0ff383661d6aeeb2a8d381a349fcbdac4a6faa0243f09282e49a'
				]
			}
		);
	});

	it('D2: encodeConversionProofs of a fixed receipt set equals the bytes assembled by hand', async () => {
		const { receipts } = await fund(await groupedFundingFixture());
		const attempt = secret(44);
		const sorted = [...receipts].sort(
			(x, y) =>
				x.outputIndex - y.outputIndex || Buffer.compare(x.assetId, y.assetId)
		);
		const hand = handEncode(
			attempt,
			sorted.map((r) => ({
				index: r.outputIndex,
				id: r.assetId,
				file: proof.encodeFile(r.provenance)
			}))
		);
		assert(lightning.encodeConversionProofs(attempt, receipts).equals(hand));
		assert(
			lightning
				.encodeConversionProofs(attempt, [...receipts].reverse())
				.equals(hand)
		);
	});
});

/** 4.4's form, written out byte by byte. */
function handEncode(
	attempt: Buffer,
	rows: readonly { index: number; id: Buffer; file: Buffer }[],
	version = 1,
	count = rows.length
): Buffer {
	const u16 = Buffer.alloc(2);
	u16.writeUInt16BE(count);
	const parts = [Buffer.from([version]), attempt, u16];
	for (const r of rows) {
		const index = Buffer.alloc(4);
		index.writeUInt32BE(r.index);
		const n = r.file.length;
		const size =
			n < 0xfd
				? Buffer.from([n])
				: n <= 0xffff
					? Buffer.from([0xfd, n >> 8, n & 0xff])
					: Buffer.concat([Buffer.from([0xfe]), u32(n)]);
		parts.push(index, r.id, size, r.file);
	}
	return Buffer.concat(parts);
}
function u32(n: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
}

describe('a conversion trade: movements', function () {
	this.timeout(20000);

	it('M1: conversionMovements lists the engine order for A1, A2, A3, A4, B1, B2 and a fill across holders and withdrawals', async () => {
		const a1 = await toAsset({ seller: 'initiator', units: [[410n, 150n]] });
		const [id] = a1.ids;
		assert.deepEqual(lightning.conversionMovements(a1.request), [
			mv(id, 'initiator', 4n, 560n),
			mv(id, 'initiator', 8n, 40n)
		]);
		const a2 = await toAsset({ seller: 'acceptor', units: [[150n, 200n]] });
		assert.deepEqual(lightning.conversionMovements(a2.request), [
			mv(id, 'acceptor', 4n, 350n),
			mv(id, 'acceptor', 5n, 50n)
		]);
		// By serial: a change below the funding output comes first.
		const low = {
			...a2.request,
			outputs: a2.request.outputs.map((o) =>
				o.role === 'asset-change' ? { ...o, serialId: 3n } : o
			)
		};
		assert.deepEqual(lightning.conversionMovements(low), [
			mv(id, 'acceptor', 3n, 50n),
			mv(id, 'acceptor', 4n, 350n)
		]);
		for (const [units, expected] of [
			[
				[1n, 0n],
				[mv(id, 'initiator', 4n, 1n), mv(id, 'initiator', 8n, 599n)]
			],
			[
				[0n, 1n],
				[mv(id, 'initiator', 4n, 1n), mv(id, 'initiator', 8n, 599n)]
			],
			[[600n, 0n], [mv(id, 'initiator', 4n, 600n)]]
		] as const) {
			const a3 = await toAsset({ seller: 'initiator', units: [units] });
			assert.deepEqual(lightning.conversionMovements(a3.request), expected);
		}
		const a4 = await toAsset({
			seller: 'initiator',
			units: [
				[300n, 100n],
				[0n, 250n]
			],
			grouped: true
		});
		const [idA, idB] = a4.ids;
		assert.deepEqual(
			lightning.conversionMovements(a4.request),
			ordered(a4.ids, (x) =>
				x.equals(idA)
					? [mv(idA, 'initiator', 4n, 400n), mv(idA, 'initiator', 8n, 600n)]
					: [mv(idB, 'initiator', 4n, 250n), mv(idB, 'initiator', 8n, 350n)]
			)
		);
		const b1 = await toBitcoin({ buyer: 'acceptor' });
		assert.deepEqual(
			lightning.conversionMovements(b1.request),
			ordered(b1.ids, (x) =>
				x.equals(b1.ids[0])
					? [mv(x, 'initiator', 3n, 410n)]
					: [mv(x, 'acceptor', 3n, 250n)]
			)
		);
		// B2's shape, and a split whose acceptor share spills into the second withdrawal.
		const b2 = await toBitcoin({
			buyer: 'initiator',
			split: [
				[200n, 210n],
				[0n, 250n]
			],
			withdrawals: [
				{ A: 300n, B: 250n, key: 18 },
				{ A: 110n, key: 17 }
			]
		});
		const [bA, bB] = b2.ids;
		assert.deepEqual(
			lightning.conversionMovements(b2.request),
			ordered(b2.ids, (x) =>
				x.equals(bA)
					? [
							mv(bA, 'initiator', 4n, 200n),
							mv(bA, 'acceptor', 4n, 100n),
							mv(bA, 'acceptor', 6n, 110n)
						]
					: [mv(bB, 'acceptor', 4n, 250n)]
			)
		);
		// The list is a copy: changing it changes nothing the next call returns.
		const first = lightning.conversionMovements(b2.request);
		first[0].assetId.fill(0);
		first[0].units = 1n;
		assert.deepEqual(
			lightning.conversionMovements(b2.request),
			ordered(b2.ids, (x) =>
				x.equals(bA)
					? [
							mv(bA, 'initiator', 4n, 200n),
							mv(bA, 'acceptor', 4n, 100n),
							mv(bA, 'acceptor', 6n, 110n)
						]
					: [mv(bB, 'acceptor', 4n, 250n)]
			)
		);
	});
});

interface Bases {
	fa: ConversionFixture;
	fg: ConversionFixture;
	fb: ConversionFixture & { anchor: proof.MsgTx };
	a: ToAsset;
	g: ToAsset;
	b: ToBitcoin;
}
type On = 'fa' | 'fg' | 'fb';
type Build = (x: Bases) => unknown;
interface Refusal {
	stage: 1 | 2 | 3;
	on: On;
	why: string;
	/** The refusal's text, or for a key parse error, which keeps its own code, its message. */
	text: string | RegExp;
	build: Build;
	/** An outpoint the chain reports spent for this case. */
	spent?(x: Bases): string;
}
/** The cases of one text: each its base, what it changes, and the change. */
const refusals = (
	stage: 1 | 2 | 3,
	text: string | RegExp,
	cases: [On, string, Build][]
): Refusal[] =>
	cases.map(([on, why, build]) => ({ stage, on, why, text, build }));

const walletCoin = (
	script: Buffer,
	tag: number,
	owner: Owner = 'initiator',
	serialId = 10n
): lightning.DualFundingInput => ({
	owner,
	serialId,
	prevTx: coinTx(script, 5000n, tag),
	outputIndex: 0,
	sequence: 0xfffffffd
});
const withOutput = <R extends Req>(
	r: R,
	role: lightning.DualFundingOutput['role'],
	change: (o: lightning.DualFundingOutput) => unknown
): R => ({
	...r,
	outputs: r.outputs.map((o) => (o.role === role ? change(o) : o))
});
const withWithdrawal = (
	b: ToBitcoin,
	amounts: (a: { assetId: Buffer; amount: bigint }[]) => unknown[]
): ToBitcoin =>
	withOutput(b, 'withdrawal', (o) =>
		o.role === 'withdrawal' ? { ...o, amounts: amounts([...o.amounts]) } : o
	);
const withParent = <R extends Req>(r: R, change: object): R => ({
	...r,
	parent: { ...r.parent, ...change }
});
const withUnits = (
	r: ToAsset,
	initiator: bigint,
	acceptor: bigint
): ToAsset => ({ ...r, units: [{ ...r.units[0], initiator, acceptor }] });
const withParentUnits = (
	b: ToBitcoin,
	change: (u: lightning.ConversionUnits, i: number) => object
): ToBitcoin =>
	withParent(b, {
		units: b.parent.units.map((u, i) => ({ ...u, ...change(u, i) }))
	});
const DIFFERS =
	'old funding history differs from the agreed outpoint, keys, root or balances';
const p2pkh = Buffer.concat([
	Buffer.from([0x76, 0xa9, 20]),
	Buffer.alloc(20, 4),
	Buffer.from([0x88, 0xac])
]);

const REFUSALS: Refusal[] = [
	// Stage 1: the snapshot.
	...refusals(1, 'unsupported conversion terms', [
		[
			'fa',
			'an unknown direction',
			({ a }): unknown => ({ ...a, direction: 'sideways' })
		],
		[
			'fb',
			'an unknown direction with a buyer and an asset parent',
			({ b }): unknown => ({ ...b, direction: 'sideways' })
		],
		[
			'fa',
			'a seller outside its values',
			({ a }): unknown => ({ ...a, seller: 'buyer' })
		],
		[
			'fb',
			'a buyer outside its values',
			({ b }): unknown => ({ ...b, buyer: 'seller' })
		],
		[
			'fa',
			'to an asset with an asset parent',
			({ a, b }): unknown => ({ ...a, parent: b.parent })
		],
		[
			'fb',
			'to bitcoin with a plain parent',
			({ a, b }): unknown => ({ ...b, parent: a.parent })
		],
		[
			'fa',
			'a lock time above u32',
			({ a }): unknown => ({ ...a, lockTime: 2 ** 32 })
		],
		[
			'fb',
			'a negative lock time',
			({ b }): unknown => ({ ...b, lockTime: -1 })
		],
		[
			'fa',
			'a fractional lock time',
			({ a }): unknown => ({ ...a, lockTime: 1.5 })
		],
		[
			'fa',
			'a parent of 0 sats',
			({ a }): unknown => withParent(a, { valueSats: 0n })
		],
		[
			'fa',
			'a parent above 21M BTC',
			({ a }): unknown => withParent(a, { valueSats: 2100000000000001n })
		]
	]),
	...refusals(1, 'invalid conversion layout size', [
		[
			'fa',
			'252 external inputs',
			({ a }): unknown => ({ ...a, inputs: Array(252).fill(a.inputs[0]) })
		],
		['fa', 'no output', ({ a }): unknown => ({ ...a, outputs: [] })],
		[
			'fb',
			'253 outputs',
			({ b }): unknown => ({ ...b, outputs: Array(253).fill(b.outputs[0]) })
		],
		['fa', 'no row', ({ a }): unknown => ({ ...a, units: [] })],
		[
			'fa',
			'four rows',
			({ a }): unknown => ({
				...a,
				units: [1, 2, 3, 4].map((n) => ({
					assetId: secret(n),
					initiator: 1n,
					acceptor: 0n
				}))
			})
		],
		[
			'fb',
			'no parent row',
			({ b }): unknown => withParent(b, { units: [], histories: [] })
		],
		[
			'fb',
			'one history for two rows',
			({ b }): unknown =>
				withParent(b, { histories: b.parent.histories.slice(0, 1) })
		]
	]),
	...refusals(
		1,
		'funding proofs and transaction data exceed the object limit',
		[
			[
				'fa',
				'a coin transaction over 4 MiB',
				({ a }): unknown => ({
					...a,
					inputs: [
						...a.inputs,
						walletCoin(Buffer.alloc(4 * 1024 * 1024 + 1), 9)
					]
				})
			]
		]
	),
	...refusals(1, 'too many issuances on a funding input', [
		[
			'fg',
			'four issuances on one coin',
			({ g }): unknown => ({
				...g,
				inputs: [
					{ ...g.inputs[0], assets: Array(4).fill(g.inputs[0].assets![0]) },
					g.inputs[1]
				]
			})
		]
	]),
	...refusals(1, 'invalid withdrawal allocation', [
		[
			'fb',
			'a withdrawal of 0 units',
			({ b }): unknown =>
				withWithdrawal(b, ([a, x]) => [{ ...a, amount: 0n }, x])
		],
		[
			'fb',
			'a withdrawal of no issuance',
			({ b }): unknown => withWithdrawal(b, () => [])
		],
		[
			'fb',
			'a withdrawal of four issuances',
			({ b }): unknown =>
				withWithdrawal(b, () =>
					[1, 2, 3, 4].map((n) => ({ assetId: secret(n), amount: 1n }))
				)
		]
	]),
	...refusals(1, 'duplicate withdrawal allocation', [
		[
			'fb',
			'one issuance twice in a withdrawal',
			({ b }): unknown => withWithdrawal(b, ([a]) => [a, { ...a, amount: 1n }])
		]
	]),
	...refusals(1, /^ERR_CRYPTO_INVALID_KEY_LENGTH: /, [
		[
			'fb',
			'a fresh key of 33 bytes, to bitcoin',
			({ b }): unknown => ({ ...b, initiatorKey: pub(3) })
		],
		[
			'fb',
			'a parent key of 33 bytes',
			({ b }): unknown => withParent(b, { acceptorKey: pub(2) })
		],
		[
			'fa',
			'a plain parent key of 32 bytes',
			({ a }): unknown => withParent(a, { internalKey: pub(20).subarray(1) })
		]
	]),
	...refusals(1, /^ERR_CRYPTO_INVALID_KEY: /, [
		[
			'fa',
			'a fresh key off the curve, to an asset',
			({ a }): unknown => ({ ...a, acceptorKey: Buffer.alloc(32, 0xff) })
		]
	]),
	// Stage 2: the layout.
	...refusals(2, 'invalid or repeated funding serial', [
		[
			'fa',
			'an odd parent serial',
			({ a }): unknown => withParent(a, { serialId: 1n })
		],
		[
			'fb',
			'an output on the parent serial',
			({ b }): unknown =>
				withOutput(b, 'funding', (o) => ({ ...o, serialId: 0n }))
		]
	]),
	...refusals(2, 'invalid or duplicate funding input', [
		[
			'fa',
			'an external input on the parent outpoint, to an asset',
			({ a }): unknown => ({
				...a,
				inputs: [
					...a.inputs,
					{
						...walletCoin(p2wpkh(1), 1),
						prevTx: plainParent(100000n, 20).tx,
						bip86InternalKey: pub(20)
					}
				]
			})
		],
		[
			'fb',
			'an external input on the parent outpoint, to bitcoin',
			({ b, fb }): unknown => ({
				...b,
				inputs: [
					{
						...walletCoin(p2wpkh(1), 1),
						prevTx: fb.anchor,
						outputIndex: b.parent.outpoint.index
					}
				]
			})
		],
		[
			'fa',
			'one wallet coin twice',
			({ a }): unknown => ({
				...a,
				inputs: [
					...a.inputs,
					walletCoin(p2wpkh(1), 1),
					walletCoin(p2wpkh(1), 1, 'acceptor', 11n)
				]
			})
		]
	]),
	...refusals(2, 'invalid shared conversion input', [
		[
			'fa',
			'a parent sequence above 0xfffffffd',
			({ a }): unknown => withParent(a, { sequence: 0xfffffffe })
		],
		[
			'fa',
			'a parent index above u32',
			({ a }): unknown =>
				withParent(a, { outpoint: { ...a.parent.outpoint, index: 2 ** 32 } })
		],
		[
			'fb',
			'a parent outpoint the histories anchor lacks',
			({ b }): unknown =>
				withParent(b, { outpoint: { ...b.parent.outpoint, index: 9 } })
		],
		[
			'fb',
			'a parent txid other than the histories anchor',
			({ b }): unknown =>
				withParent(b, { outpoint: { ...b.parent.outpoint, hash: secret(5) } })
		]
	]),
	...refusals(2, 'asset input has an invalid anchor', [
		[
			'fa',
			'a seller coin with a BIP 86 key',
			({ a }): unknown => ({
				...a,
				inputs: [{ ...a.inputs[0], bip86InternalKey: pub(9) }]
			})
		],
		[
			'fa',
			'a seller coin on a P2WPKH anchor',
			({ a }): unknown => ({
				...a,
				inputs: [
					{
						...a.inputs[0],
						prevTx: coinTx(p2wpkh(2), 1000n, 2),
						outputIndex: 0
					}
				]
			})
		]
	]),
	...refusals(2, 'Taproot fee output lacks a complete Bitcoin-only opening', [
		[
			'fa',
			'a P2TR wallet coin without its key',
			({ a }): unknown => ({
				...a,
				inputs: [...a.inputs, walletCoin(p2tr(pub(50)), 3)]
			})
		]
	]),
	...refusals(2, 'unsupported Bitcoin-only funding script', [
		[
			'fa',
			'a P2PKH bitcoin output',
			({ a }): unknown => ({
				...a,
				outputs: [
					...a.outputs,
					{
						role: 'bitcoin',
						owner: 'acceptor',
						serialId: 11n,
						value: 100n,
						script: p2pkh
					}
				]
			})
		],
		[
			'fb',
			'a P2PKH wallet coin',
			({ b }): unknown => ({
				...b,
				inputs: [walletCoin(p2pkh, 4, 'acceptor', 11n)]
			})
		]
	]),
	...refusals(
		2,
		'a conversion to an asset takes asset inputs from the seller only',
		[
			[
				'fa',
				'a buyer asset coin',
				({ a }): unknown => ({
					...a,
					inputs: [
						...a.inputs,
						{
							...a.inputs[0],
							owner: 'acceptor',
							serialId: 11n,
							prevTx: coinTx(p2tr(pub(50)), 1000n, 5),
							outputIndex: 0
						}
					]
				})
			]
		]
	),
	...refusals(2, 'a conversion to bitcoin takes no asset inputs', [
		[
			'fb',
			'an asset coin to bitcoin',
			({ a, b }): unknown => ({
				...b,
				inputs: [{ ...a.inputs[0], owner: 'initiator', serialId: 10n }]
			})
		]
	]),
	...refusals(2, 'invalid funding output value', [
		[
			'fa',
			'an output of 0 sats',
			({ a }): unknown =>
				withOutput(a, 'asset-change', (o) => ({ ...o, value: 0n }))
		]
	]),
	...refusals(2, 'duplicate funding or asset change output', [
		[
			'fa',
			'two funding outputs',
			({ a }): unknown => ({
				...a,
				outputs: [...a.outputs, { ...a.outputs[0], serialId: 10n }]
			})
		],
		[
			'fa',
			'two seller change outputs',
			({ a }): unknown => ({
				...a,
				outputs: [...a.outputs, { ...a.outputs[1], serialId: 10n }]
			})
		]
	]),
	...refusals(2, 'invalid Bitcoin funding totals', [
		[
			'fa',
			'inputs above 21M BTC',
			({ a }): unknown => ({
				...a,
				inputs: [
					...a.inputs,
					{
						...walletCoin(p2wpkh(7), 7),
						prevTx: coinTx(p2wpkh(7), 2100000000000000n, 7)
					}
				]
			})
		],
		[
			'fa',
			'no funding output',
			({ a }): unknown => ({
				...a,
				outputs: a.outputs.filter((o) => o.role !== 'funding')
			})
		],
		[
			'fb',
			'outputs above the inputs',
			({ b }): unknown =>
				withOutput(b, 'funding', (o) => ({ ...o, value: 521n }))
		]
	]),
	...refusals(2, 'conversion output does not suit its direction', [
		[
			'fa',
			'a withdrawal to an asset',
			({ a }): unknown => ({
				...a,
				outputs: [
					...a.outputs,
					{
						role: 'withdrawal',
						owner: 'acceptor',
						serialId: 11n,
						value: 330n,
						internalKey: pub(16),
						scriptKey: pub(17),
						amounts: [{ assetId: a.units[0].assetId, amount: 1n }]
					}
				]
			})
		],
		[
			'fb',
			'an asset change to bitcoin',
			({ b }): unknown => ({
				...b,
				outputs: [
					...b.outputs,
					{
						role: 'asset-change',
						owner: 'initiator',
						serialId: 10n,
						value: 100n,
						internalKey: pub(7),
						scriptKey: pub(8)
					}
				]
			})
		]
	]),
	...refusals(2, 'conversion output credits the wrong side', [
		[
			'fa',
			'a change of the buyer',
			({ a }): unknown =>
				withOutput(a, 'asset-change', (o) => ({
					...o,
					owner: 'acceptor',
					serialId: 9n
				}))
		],
		[
			'fb',
			'a withdrawal of the seller',
			({ b }): unknown =>
				withOutput(b, 'withdrawal', (o) => ({
					...o,
					owner: 'initiator',
					serialId: 10n
				}))
		]
	]),
	...refusals(2, 'invalid conversion units', [
		['fa', 'a row of 0 units', ({ a }): unknown => withUnits(a, 0n, 0n)],
		['fa', 'a negative share', ({ a }): unknown => withUnits(a, -1n, 561n)],
		[
			'fa',
			'a row above u64',
			({ a }): unknown => withUnits(a, 2n ** 64n - 1n, 1n)
		],
		[
			'fg',
			'one issuance in two rows',
			({ g }): unknown => ({
				...g,
				units: [g.units[0], { ...g.units[0], initiator: 1n, acceptor: 0n }]
			})
		],
		[
			'fb',
			'a parent row of 0 units',
			({ b }): unknown =>
				withParentUnits(b, (u, i) => (i ? { acceptor: 0n } : {}))
		]
	]),
	...refusals(2, 'multiple funding issuances require an authenticated group', [
		[
			'fg',
			'two issuances to an asset without a group',
			({ g }): unknown => ({ ...g, groupKey: undefined })
		],
		[
			'fb',
			'two issuances to bitcoin without a group',
			({ b }): unknown => ({ ...b, groupKey: undefined })
		]
	]),
	...refusals(2, 'conversion withdrawals differ from the parent units', [
		[
			'fb',
			'no withdrawal',
			({ b }): unknown => ({
				...b,
				outputs: b.outputs.filter((o) => o.role === 'funding')
			})
		],
		[
			'fb',
			'a withdrawal of an issuance the parent lacks',
			({ b }): unknown =>
				withWithdrawal(b, (xs) => [...xs, { assetId: secret(99), amount: 1n }])
		],
		[
			'fb',
			'withdrawals one unit short of A',
			({ b }): unknown =>
				withWithdrawal(b, ([a, x]) => [{ ...a, amount: a.amount - 1n }, x])
		]
	]),
	...refusals(2, 'seller inputs do not cover the conversion units', [
		[
			'fa',
			'units above the seller coins',
			({ a }): unknown => withUnits(a, 451n, 150n)
		]
	]),
	...refusals(2, 'funding outputs omit an asset change or withdrawal', [
		[
			'fa',
			'change without a change output',
			({ a }): unknown => ({
				...a,
				outputs: a.outputs.filter((o) => o.role === 'funding')
			})
		]
	]),
	...refusals(2, 'unused asset change output', [
		[
			'fa',
			'a change output with no change',
			({ a }): unknown => withUnits(a, 450n, 150n)
		]
	]),
	...refusals(2, 'conversion requires fresh distinct keys', [
		[
			'fa',
			'equal fresh keys',
			({ a }): unknown => ({ ...a, acceptorKey: a.initiatorKey })
		],
		[
			'fb',
			'a fresh key equal to a parent key',
			({ b }): unknown => ({ ...b, acceptorKey: b.parent.initiatorKey })
		]
	]),
	// Stage 3: the coins.
	...refusals(3, 'funding input is spent or missing', [
		[
			'fa',
			'a spent wallet coin',
			({ a }): unknown => ({
				...a,
				inputs: [...a.inputs, walletCoin(p2wpkh(6), 6)]
			})
		]
	]),
	{
		stage: 3,
		on: 'fa',
		why: 'a spent plain parent',
		text: 'funding input is spent or missing',
		build: ({ a }): unknown => a,
		spent: ({ a }): string => outpointKey(a.parent.outpoint)
	},
	{
		stage: 3,
		on: 'fb',
		why: 'a spent asset parent',
		text: 'funding input is spent or missing',
		build: ({ b }): unknown => b,
		spent: ({ b }): string => outpointKey(b.parent.outpoint)
	},
	...refusals(3, 'funding input has no ownership witness', [
		[
			'fa',
			'a seller coin without its ownership witness',
			({ a }): unknown => {
				const [entry] = a.inputs[0].assets!;
				return {
					...a,
					inputs: [
						{
							...a.inputs[0],
							assets: [
								{
									...entry,
									ownership: { ...entry.ownership, challengeWitness: [] }
								}
							]
						}
					]
				};
			}
		]
	]),
	...refusals(3, 'funding provenance does not end at the owned input', [
		[
			'fg',
			'a seller coin with another coin history',
			({ g }): unknown => {
				const [coin, other] = g.inputs;
				return {
					...g,
					inputs: [
						{
							...coin,
							assets: [
								{ ...coin.assets![0], provenance: other.assets![0].provenance }
							]
						},
						other
					]
				};
			}
		]
	]),
	...refusals(3, 'funding input has an unexpected issuance, anchor or group', [
		[
			'fg',
			'a seller coin of an issuance not in the rows',
			({ g }): unknown => ({ ...g, units: g.units.slice(0, 1) })
		]
	]),
	...refusals(3, DIFFERS, [
		[
			'fb',
			'another parent root',
			({ b }): unknown => withParent(b, { root: secret(59) })
		],
		[
			'fb',
			'other parent keys',
			({ b }): unknown => withParent(b, { acceptorKey: pub(5).subarray(1) })
		],
		[
			'fb',
			'a parent row one unit short of its history',
			({ b }): unknown =>
				withWithdrawal(
					withParentUnits(b, (u, i) =>
						i ? {} : { initiator: u.initiator - 1n }
					),
					([a, x]) => [{ ...a, amount: a.amount - 1n }, x]
				)
		]
	])
	// "missing old funding history" cannot be reached: stage 1 holds one
	// history per row, and stage 3 refuses any history that matches no row.
];

describe('a conversion trade: refusals', function () {
	this.timeout(20000);
	const x = {} as Bases;
	before(async () => {
		x.fa = await toAsset({ seller: 'initiator', units: [[410n, 150n]] });
		x.fg = await toAsset({
			seller: 'initiator',
			units: [
				[300n, 100n],
				[0n, 250n]
			],
			grouped: true
		});
		x.fb = await toBitcoin({ buyer: 'acceptor' });
		x.a = x.fa.request as ToAsset;
		x.g = x.fg.request as ToAsset;
		x.b = x.fb.request as ToBitcoin;
	});

	it('V1: the three bases are accepted', async () => {
		for (const fx of [x.fa, x.fg, x.fb]) {
			fx.verification.calls = 0;
			await lightning.prepareConversionFunding(fx.request, fx.verification);
			assert(fx.verification.calls > 0);
		}
	});

	for (const r of REFUSALS)
		it(`V1 stage ${r.stage}: ${typeof r.text === 'string' ? `"${r.text}"` : 'a key error'} for ${r.why}`, async () => {
			const fx = x[r.on];
			const request = r.build(x) as Req;
			const expected =
				typeof r.text === 'string'
					? refused(r.text)
					: { name: 'TapError', message: r.text };
			const spent = r.spent?.(x);
			const script = spent && fx.coins.get(spent);
			if (spent) fx.coins.delete(spent);
			fx.verification.calls = 0;
			try {
				await assert.rejects(
					lightning.prepareConversionFunding(request, fx.verification),
					expected
				);
			} finally {
				if (spent && script) fx.coins.set(spent, script);
			}
			if (r.stage < 3) {
				assert.equal(fx.verification.calls, 0, 'no chain lookup');
				assert.throws(() => lightning.conversionMovements(request), expected);
			} else assert(fx.verification.calls > 0);
		});
});

describe('a conversion trade: completion', function () {
	this.timeout(20000);

	it('V2: to an asset, a bad seller witness, a missing or misplaced one and a foreign consent are refused, and each completion refuses the other plan', async () => {
		const fx = await toAsset({ seller: 'initiator', units: [[410n, 150n]] });
		const plan = await lightning.prepareConversionFunding(
			fx.request,
			fx.verification
		);
		const consent = fx.consent(plan.layoutDigest);
		const foreign = {
			initiator: sign(plan.layoutDigest, 3),
			acceptor: sign(plan.layoutDigest, 2)
		};
		assert.throws(
			() => lightning.authorizeDualFunding(plan, foreign),
			refused('missing or invalid layout consent')
		);
		const spends = lightning.authorizeDualFunding(plan, consent);
		const [good] = await Promise.all(
			spends.map(async (s) => ({ ...s, signature: await fx.witness(s) }))
		);
		assert.throws(
			() => lightning.completeConversionFunding(plan, foreign, [good]),
			refused('missing or invalid layout consent')
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(plan, consent, [
					{ ...good, signature: sign(good.sigHash, 9) }
				]),
			{ name: 'VmError', code: 'ERR_VM_INVALID_TRANSFER_WITNESS' }
		);
		assert.throws(
			() => lightning.completeConversionFunding(plan, consent, []),
			refused('incorrect number of asset input witnesses')
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(plan, consent, [
					{ ...good, owner: 'acceptor' }
				]),
			refused('invalid asset input witness')
		);
		assert.throws(
			() => lightning.completeDualFunding(plan, consent, [good]),
			refused('a conversion plan completes through completeConversionFunding')
		);
		const opening = await fixture();
		const dual = await lightning.prepareDualFunding(
			opening.request,
			opening.verification
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(
					dual,
					acknowledge(dual.layoutDigest),
					[]
				),
			refused('not a conversion plan')
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(
					{ layoutDigest: plan.layoutDigest },
					consent,
					[good]
				),
			refused('unknown dual funding plan')
		);
		const done = lightning.completeConversionFunding(plan, consent, [good]);
		assert.equal(done.direction, 'to-asset');
	});

	it('V2: to bitcoin, a bad joint share and a missing share are refused', async () => {
		const fx = await toBitcoin({ buyer: 'acceptor' });
		const { plan, witnesses } = await convert(fx);
		const consent = fx.consent(plan.layoutDigest);
		assert.throws(
			() =>
				lightning.completeConversionFunding(
					plan,
					consent,
					witnesses.map((w) =>
						w.owner === 'initiator'
							? { ...w, signature: sign(w.sigHash, 2) }
							: w
					)
				),
			{ name: 'VmError', code: 'ERR_VM_INVALID_TRANSFER_WITNESS' }
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(plan, consent, witnesses.slice(1)),
			refused('incorrect number of asset input witnesses')
		);
		assert.throws(
			() => lightning.completeDualFunding(plan, consent, witnesses),
			refused('a conversion plan completes through completeConversionFunding')
		);
	});
});

describe('a conversion trade: the to-bitcoin proofs codec', function () {
	this.timeout(20000);
	let receipts: lightning.DualFundingReceipt[];
	const attempt = secret(44);
	before(async () => {
		({ receipts } = await fund(await groupedFundingFixture()));
	});
	const sorted = (): lightning.DualFundingReceipt[] =>
		[...receipts].sort(
			(x, y) =>
				x.outputIndex - y.outputIndex || Buffer.compare(x.assetId, y.assetId)
		);
	const rowOf = (
		r: lightning.DualFundingReceipt
	): { index: number; id: Buffer; file: Buffer } => ({
		index: r.outputIndex,
		id: r.assetId,
		file: proof.encodeFile(r.provenance)
	});
	const bad = refused('invalid conversion proofs');

	it('C1: decodes its own bytes back to the receipts, sorted by output index and asset id', () => {
		const raw = lightning.encodeConversionProofs(attempt, receipts);
		const decoded = lightning.decodeConversionProofs(raw);
		assert(decoded.attemptId.equals(attempt));
		assert.deepEqual(
			decoded.receipts.map((r) => [
				r.outputIndex,
				hex(r.assetId),
				hex(proof.encodeFile(r.provenance)),
				hex(proof.encodeProof(r.proof))
			]),
			sorted().map((r) => [
				r.outputIndex,
				hex(r.assetId),
				hex(proof.encodeFile(r.provenance)),
				hex(proof.encodeProof(proof.fileLastProof(r.provenance)))
			])
		);
		assert(
			lightning
				.encodeConversionProofs(decoded.attemptId, decoded.receipts)
				.equals(raw)
		);
	});

	it('C1: refuses a trailing byte, a cut, unsorted or repeated entries, count 0, version 2, a file at another index or issuance, and a padded file', () => {
		const rows = sorted().map(rowOf);
		const good = handEncode(attempt, rows);
		lightning.decodeConversionProofs(good);
		const [first, second] = rows;
		const cases: [string, Buffer][] = [
			['a trailing byte', Buffer.concat([good, Buffer.alloc(1)])],
			['a cut', good.subarray(0, good.length - 1)],
			[
				'unsorted entries',
				handEncode(attempt, [second, first, ...rows.slice(2)])
			],
			['a repeated entry', handEncode(attempt, [first, first])],
			['count 0', handEncode(attempt, [], 1, 0)],
			['a count above the entries', handEncode(attempt, [first], 1, 2)],
			['version 2', handEncode(attempt, rows, 2)],
			['version 0', handEncode(attempt, rows, 0)],
			[
				'a file at another index',
				handEncode(attempt, [{ ...first, index: first.index + 7 }])
			],
			[
				'a file of another issuance',
				handEncode(attempt, [{ ...first, id: secret(3) }])
			],
			[
				'a file with bytes after it',
				handEncode(attempt, [
					{ ...first, file: Buffer.concat([first.file, Buffer.alloc(1)]) }
				])
			],
			['no file', handEncode(attempt, [{ ...first, file: Buffer.alloc(0) }])],
			['a short attempt', good.subarray(0, 20)]
		];
		for (const [name, raw] of cases)
			assert.throws(() => lightning.decodeConversionProofs(raw), bad, name);
	});

	it('C1: holds both directions to 4 MiB, and refuses no receipt, a repeated one or a file away from its receipt', () => {
		const [r] = sorted();
		const tip = r.provenance.proofs[r.provenance.proofs.length - 1].proofBytes;
		const copies = Math.ceil((4 * 1024 * 1024) / tip.length) + 1;
		const big = proof.newFileRaw(r.provenance.version, Array(copies).fill(tip));
		const oversized = { ...r, provenance: big };
		const raw = handEncode(attempt, [rowOf(oversized)]);
		assert(raw.length > 4 * 1024 * 1024);
		assert.throws(() => lightning.decodeConversionProofs(raw), bad);
		assert.throws(
			() => lightning.encodeConversionProofs(attempt, [oversized]),
			refused('conversion proofs exceed the object limit')
		);
		for (const [name, set] of [
			['no receipt', []],
			['a repeated receipt', [r, r]],
			[
				'a receipt at another index',
				[{ ...r, outputIndex: r.outputIndex + 7 }]
			],
			['a receipt of another issuance', [{ ...r, assetId: secret(3) }]]
		] as const)
			assert.throws(
				() => lightning.encodeConversionProofs(attempt, set),
				bad,
				name
			);
	});
});

describe('the goldens: openings keep their bytes', function () {
	this.timeout(20000);

	it('H1: FX opening and GFX grouped opening keep their layout and final digests, txids and root, as at 20f020e', async () => {
		const fx = await fixture();
		const plan = await lightning.prepareDualFunding(
			fx.request,
			fx.verification
		);
		const acks = acknowledge(plan.layoutDigest);
		const done = lightning.completeDualFunding(
			plan,
			acks,
			await Promise.all(
				lightning.authorizeDualFunding(plan, acks).map(async (s) => {
					const i = s.owner === 'initiator' ? 0 : 1;
					return {
						...s,
						signature: await fx.owners[i].signVirtualTx({
							key: fx.keys[i],
							sigHash: s.sigHash
						})
					};
				})
			)
		);
		assert.deepEqual(
			[
				hex(plan.layoutDigest),
				hex(done.finalDigest),
				hex(proof.txid(done.transaction))
			],
			[
				'd766a01a2d73802d042f1dd5841d08c946b36c56c7df4f4a1bcbf7cb8da9328d',
				'53251ebec8192e63918f27189f14337a2b3feec12d80986ff399d4aaa790482f',
				'b85ca717898b7cac35c416cf8a3e6ed618cfd0013384a48e6d845ebe3b6f1386'
			]
		);
		const gfx = await groupedFundingFixture();
		const grouped = await lightning.prepareDualFunding(
			gfx.request,
			gfx.verification
		);
		const consent = acknowledge(grouped.layoutDigest);
		const completed = lightning.completeDualFunding(
			grouped,
			consent,
			await Promise.all(
				lightning.authorizeDualFunding(grouped, consent).map(async (s) => {
					const i = s.owner === 'initiator' ? 0 : 1;
					return {
						...s,
						signature: await gfx.owners[i].signVirtualTx({
							key: gfx.keys[i],
							sigHash: s.sigHash
						})
					};
				})
			)
		);
		assert.deepEqual(
			[
				hex(grouped.layoutDigest),
				hex(completed.fundingRoot),
				hex(completed.finalDigest),
				hex(proof.txid(completed.transaction))
			],
			[
				'bc7059bd036e786e4e8ad9d4f577b808b5c8e1c677ee92dfd5a41c591d675940',
				'71cbf1f8889ff3542fc878fab0380a7136fd96a56a6850c73a7f8ece522401d9',
				'148f8e0e87340ea651667ebdb63f52efc01e3e33dfea47903e9b2f8edcb57efd',
				'd2e06b02038c66b6a03d294c62220eefd8f8ae467ed0b5bdf8e4d8ae4fe8b02f'
			]
		);
	});
});
