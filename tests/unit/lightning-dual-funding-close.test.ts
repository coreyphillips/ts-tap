import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { asset, lightning, proof } from '../../src';
import { NUMS_KEY } from '../../src/asset/burn';
import { assemble, consent } from '../../src/lightning/dual-funding-plan';
import { acknowledge, pub, secret, sign } from './dual_funding_fixtures';
import { groupedFundingFixture } from './dual_grouped_funding_fixture';
import {
	convert,
	outpointKey,
	p2tr,
	p2wpkh,
	signAll,
	spendWithdrawal,
	toBitcoin
} from './dual_conversion_fixture';
import {
	close,
	closePeers,
	K1_OUTPUTS,
	runClose,
	swappedSpliceParent,
	threeIssuanceParent,
	ungroupedParent,
	type CloseFixture,
	type Closed,
	type OutputSpec,
	type PlainKeys,
	type WithdrawalOutput
} from './dual_close_fixture';

type Req = lightning.ChannelCloseRequest;
type Output = lightning.ChannelCloseOutput;

const INVALID = 'ERR_FUNDING_INVALID_PROOF';
const VM = 'ERR_VM_INVALID_TRANSFER_WITNESS';
const hex = (b: Buffer): string => b.toString('hex');
const refused = (
	text: string
): { name: string; code: string; message: string } => ({
	name: 'TapError',
	code: INVALID,
	message: `${INVALID}: ${text}`
});
const xonly = (key: Buffer): Buffer => key.subarray(key.length - 32);
/** The same x-only key with the other parity byte. */
const flip = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.from([key[0] ^ 1]), key.subarray(1)]);
const row = (index: number, id: Buffer, amount: bigint, key: number): string =>
	[index, hex(id), amount, hex(xonly(pub(key)))].join(':');

/** Broadcasts a close and verifies every receipt after its confirmation, as `index:id:amount:scriptKey`. */
async function settle(
	fx: CloseFixture,
	completed: lightning.CompletedChannelClose
): Promise<{ receipts: lightning.DualFundingReceipt[]; rows: string[] }> {
	const tx = completed.transaction;
	await fx.env.wallet.broadcast(tx);
	const receipts = completed.prove(await fx.env.chain.waitForConfirmation(tx));
	const rows: string[] = [];
	for (const r of receipts) {
		const tip = await proof.verifyFile(r.provenance, fx.context);
		assert.deepEqual(tip.outPoint, {
			hash: proof.txid(tx),
			index: r.outputIndex
		});
		assert(asset.assetId(tip.asset).equals(r.assetId));
		rows.push(
			[
				r.outputIndex,
				hex(r.assetId),
				tip.asset.amount,
				hex(xonly(tip.asset.scriptKey))
			].join(':')
		);
	}
	return { receipts, rows: rows.sort() };
}

/** The close's transaction is the request's: one input, and its outputs in its order. */
function assertLayout(fx: CloseFixture, tx: proof.MsgTx): void {
	assert.equal(tx.version, 2);
	assert.equal(tx.lockTime, 0);
	assert.equal(tx.txIn.length, 1);
	assert.deepEqual(tx.txIn[0].prevOut, fx.parent.outpoint);
	assert.equal(tx.txIn[0].sequence, 0xfffffffd);
	assert.deepEqual(
		tx.txOut.map((o) => o.value),
		fx.request.outputs.map((o) => o.value)
	);
	for (const [n, o] of fx.request.outputs.entries()) {
		const { pkScript } = tx.txOut[n];
		if (o.role === 'bitcoin') assert(pkScript.equals(o.script));
		else
			assert(
				pkScript.length === 34 &&
					pkScript[0] === 0x51 &&
					!pkScript.equals(p2tr(o.internalKey)),
				'a withdrawal commits to its assets'
			);
	}
}

const encoded = (
	c: lightning.CompletedChannelClose,
	block?: proof.AnchorBlock
): string[] =>
	c
		.prove(block)
		.map((r) =>
			[r.outputIndex, hex(r.assetId), hex(proof.encodeFile(r.provenance))].join(
				':'
			)
		);

/** K3: the initiator holds every unit of A, the acceptor every unit of B. */
const K3 = {
	split: [
		[410n, 0n],
		[0n, 250n]
	] as const,
	outputs: [
		{ owner: 'initiator', key: 17, units: [410n, 0n] },
		{ owner: 'acceptor', key: 18, units: [0n, 250n] },
		{ owner: 'initiator', bitcoin: true },
		{ owner: 'acceptor', bitcoin: true }
	] as const
};
/** P1: K1 with a P2TR script on each side. */
const P1 = {
	scripts: { initiator: p2tr(pub(40)), acceptor: p2tr(pub(41)) },
	plainKeys: { initiator: pub(40), acceptor: pub(41) }
};

describe('a cooperative close of a joint asset funding', function () {
	this.timeout(20000);

	it('K1: both holders have units of both issuances: four joint shares, one input, the outputs in their order, and each holder its own units', async () => {
		const fx = await close();
		const [idA, idB] = fx.ids;
		const { spends, completed } = await runClose(fx);
		assert.deepEqual(
			spends.map((s) => s.owner + ':' + hex(s.assetId)).sort(),
			fx.ids
				.flatMap((id) => ['initiator:' + hex(id), 'acceptor:' + hex(id)])
				.sort()
		);
		for (const s of spends) assert.deepEqual(s.outpoint, fx.parent.outpoint);
		assertLayout(fx, completed.transaction);
		assert.equal(completed.transaction.txOut.length, 4);
		assert.equal(completed.proofDigest.length, 32);
		const { rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[
				row(1, idA, 200n, 18),
				row(1, idB, 100n, 18),
				row(3, idA, 210n, 17),
				row(3, idB, 150n, 17)
			].sort()
		);
	});

	for (const holder of ['initiator', 'acceptor'] as const)
		it(`K2: the ${holder} holds everything and the other side has a bitcoin output only`, async () => {
			const own = holder === 'initiator';
			const other = own ? 'acceptor' : 'initiator';
			const fx = await close({
				split: own
					? [
							[410n, 0n],
							[250n, 0n]
						]
					: [
							[0n, 410n],
							[0n, 250n]
						],
				outputs: [
					{ owner: holder, key: 17, units: [410n, 250n] },
					{ owner: other, bitcoin: true }
				]
			});
			const { completed } = await runClose(fx);
			assertLayout(fx, completed.transaction);
			const { rows } = await settle(fx, completed);
			assert.deepEqual(
				rows,
				[row(0, fx.ids[0], 410n, 17), row(0, fx.ids[1], 250n, 17)].sort()
			);
		});

	it('K3: each holds one whole issuance, and spends it on', async () => {
		const fx = await close(K3);
		const [idA, idB] = fx.ids;
		const { completed } = await runClose(fx);
		assertLayout(fx, completed.transaction);
		const { receipts, rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[row(0, idA, 410n, 17), row(1, idB, 250n, 18)].sort()
		);
		const at = (n: number): lightning.DualFundingReceipt =>
			receipts.find((r) => r.outputIndex === n)!;
		await spendWithdrawal(fx.env, at(0), fx.context, 410n, 17);
		await spendWithdrawal(fx.env, at(1), fx.context, 250n, 18);
	});

	it('K4: no bitcoin output at all', async () => {
		const fx = await close({
			outputs: K1_OUTPUTS.filter((o) => !('bitcoin' in o))
		});
		const [idA, idB] = fx.ids;
		const { completed } = await runClose(fx);
		assertLayout(fx, completed.transaction);
		assert.equal(completed.transaction.txOut.length, 2);
		const { rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[
				row(0, idA, 200n, 18),
				row(0, idB, 100n, 18),
				row(1, idA, 210n, 17),
				row(1, idB, 150n, 17)
			].sort()
		);
	});

	it("K5: a holder's units over two withdrawals, two issuances of one output under one script key", async () => {
		const fx = await close({
			outputs: [
				{ owner: 'initiator', key: 18, units: [150n, 100n] },
				{ owner: 'acceptor', key: 17, units: [210n, 150n] },
				{ owner: 'initiator', key: 19, units: [50n, 0n] },
				{ owner: 'initiator', bitcoin: true }
			]
		});
		const [idA, idB] = fx.ids;
		const { completed } = await runClose(fx);
		assertLayout(fx, completed.transaction);
		const { receipts, rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[
				row(0, idA, 150n, 18),
				row(0, idB, 100n, 18),
				row(1, idA, 210n, 17),
				row(1, idB, 150n, 17),
				row(2, idA, 50n, 19)
			].sort()
		);
		await spendWithdrawal(
			fx.env,
			receipts.find((r) => r.outputIndex === 2)!,
			fx.context,
			50n,
			19
		);
	});

	it('K6: one ungrouped issuance split between the holders, and each spends its half on with its own key', async () => {
		const fx = await close({
			parent: await ungroupedParent(),
			split: [[410n, 250n]],
			outputs: [
				{ owner: 'initiator', key: 17, units: [410n] },
				{ owner: 'acceptor', key: 18, units: [250n] },
				{ owner: 'acceptor', bitcoin: true }
			]
		});
		const [id] = fx.ids;
		const { spends, completed } = await runClose(fx);
		assert.equal(spends.length, 2);
		assertLayout(fx, completed.transaction);
		const { receipts, rows } = await settle(fx, completed);
		assert.deepEqual(rows, [row(0, id, 410n, 17), row(1, id, 250n, 18)].sort());
		for (const r of receipts)
			await spendWithdrawal(
				fx.env,
				r,
				fx.context,
				r.outputIndex ? 250n : 410n,
				r.outputIndex ? 18 : 17
			);
	});

	it("K7: over a splice whose roles were swapped, the joint keys and the units go by the close's roles", async () => {
		const fx = await close({
			parent: await swappedSpliceParent(),
			split: K3.split,
			outputs: K3.outputs.slice(0, 2)
		});
		const [idA, idB] = fx.ids;
		const { plan, completed } = await runClose(fx);
		// The splice's order prepares, since the joint script sorts its keys, but
		// under another digest, and each share then meets the other's key.
		const { parent } = fx.request;
		const swapped = {
			...fx.request,
			parent: {
				...parent,
				initiatorKey: parent.acceptorKey,
				acceptorKey: parent.initiatorKey
			}
		};
		const other = await lightning.prepareChannelClose(swapped, fx.verification);
		assert(!other.layoutDigest.equals(plan.layoutDigest));
		await assert.rejects(runClose(fx, swapped), { code: VM });
		assertLayout(fx, completed.transaction);
		const { rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[row(0, idA, 410n, 17), row(1, idB, 250n, 18)].sort()
		);
	});

	it('K8: three issuances, two of them split between the holders, and one P2TR bitcoin output', async () => {
		const fx = await close({
			parent: await threeIssuanceParent(),
			split: [
				[200n, 210n],
				[0n, 250n],
				[40n, 50n]
			],
			outputs: [
				{ owner: 'acceptor', key: 17, units: [210n, 250n, 50n] },
				{ owner: 'initiator', key: 18, units: [200n, 0n, 40n] },
				{ owner: 'acceptor', bitcoin: true }
			],
			scripts: { acceptor: p2tr(pub(41)) },
			plainKeys: { acceptor: pub(41) }
		});
		const [idA, idB, idC] = fx.ids;
		const { spends, completed } = await runClose(fx);
		assert.equal(spends.length, 6);
		assertLayout(fx, completed.transaction);
		const { rows } = await settle(fx, completed);
		assert.deepEqual(
			rows,
			[
				row(0, idA, 210n, 17),
				row(0, idB, 250n, 17),
				row(0, idC, 50n, 17),
				row(1, idA, 200n, 18),
				row(1, idC, 40n, 18)
			].sort()
		);
	});
});

describe('a cooperative close: the plain bitcoin scripts', function () {
	this.timeout(20000);

	it('P1: P2TR on both sides: every proof excludes each output by its key, and a key of odd parity gives the same proof bytes', async () => {
		const fx = await close(P1);
		const { plan, witnesses, completed } = await runClose(fx);
		assertLayout(fx, completed.transaction);
		const odd = lightning.completeChannelClose(
			plan,
			fx.consent(plan.layoutDigest),
			witnesses,
			{ initiator: flip(pub(40)), acceptor: flip(pub(41)) }
		);
		assert(odd.proofDigest.equals(completed.proofDigest));
		assert.deepEqual(encoded(odd), encoded(completed));
		const { receipts, rows } = await settle(fx, completed);
		assert.equal(rows.length, 4);
		for (const r of receipts) {
			const { exclusionProofs } = proof.fileLastProof(r.provenance);
			for (const [n, key] of [
				[0, pub(41)],
				[2, pub(40)]
			] as const)
				assert(
					exclusionProofs.some(
						(e) =>
							e.outputIndex === n &&
							e.internalKey.equals(
								Buffer.concat([Buffer.from([2]), xonly(key)])
							)
					)
				);
		}
	});

	it('P2: a key missing, wrong, or of a side with no P2TR output is refused, and the same plan then completes with the right key', async () => {
		const fx = await close({ scripts: { acceptor: p2tr(pub(41)) } });
		const plan = await lightning.prepareChannelClose(
			fx.request,
			fx.verification
		);
		const acks = fx.consent(plan.layoutDigest);
		const witnesses = await signAll(
			fx,
			lightning.authorizeDualFunding(plan, acks)
		);
		const complete = (keys: PlainKeys): lightning.CompletedChannelClose =>
			lightning.completeChannelClose(plan, acks, witnesses, keys);
		const lacks = refused('close script lacks its BIP 86 internal key');
		const outputKey = proof.taprootOutputKey(pub(41), Buffer.alloc(0));
		for (const [name, keys] of [
			['missing', {}],
			['wrong', { acceptor: pub(40) }],
			['the output key itself', { acceptor: outputKey }],
			["under the other side's name", { initiator: pub(41) }]
		] as const)
			assert.throws(() => complete(keys), lacks, name);
		assert.throws(() => complete({ acceptor: xonly(pub(41)) }), {
			code: 'ERR_CRYPTO_INVALID_KEY_LENGTH'
		});
		assert.throws(
			() => complete({ initiator: pub(41), acceptor: pub(41) }),
			refused('close key without a Taproot output')
		);
		const completed = complete({ acceptor: pub(41) });
		assert.equal((await settle(fx, completed)).rows.length, 4);
	});

	it("P2: with P2TR on both sides, each other's keys are refused", async () => {
		const fx = await close({
			...P1,
			plainKeys: { initiator: pub(41), acceptor: pub(40) }
		});
		await assert.rejects(
			runClose(fx),
			refused('close script lacks its BIP 86 internal key')
		);
	});

	const plainScripts: [string, Buffer][] = [
		[
			'P2PKH',
			Buffer.concat([
				Buffer.from('76a914', 'hex'),
				Buffer.alloc(20, 1),
				Buffer.from('88ac', 'hex')
			])
		],
		[
			'P2SH',
			Buffer.concat([
				Buffer.from('a914', 'hex'),
				Buffer.alloc(20, 2),
				Buffer.from('87', 'hex')
			])
		],
		['P2WSH', Buffer.concat([Buffer.from([0, 32]), Buffer.alloc(32, 3)])],
		[
			'witness version 2',
			Buffer.concat([Buffer.from([0x52, 32]), Buffer.alloc(32, 4)])
		]
	];
	for (const [a, b] of [
		[0, 1],
		[2, 3]
	])
		it(`P3: ${plainScripts[a][0]} and ${plainScripts[b][0]} need no key`, async () => {
			const fx = await close({
				scripts: { initiator: plainScripts[a][1], acceptor: plainScripts[b][1] }
			});
			const { completed } = await runClose(fx);
			assertLayout(fx, completed.transaction);
			assert.equal((await settle(fx, completed)).rows.length, 4);
			await assert.rejects(
				runClose({ ...fx, plainKeys: { acceptor: pub(41) } }),
				refused('close key without a Taproot output')
			);
		});
});

const sha = (b: Buffer): Buffer => createHash('sha256').update(b).digest();
const tagged = (tag: string, body: Buffer): Buffer => {
	const t = sha(Buffer.from(tag));
	return sha(Buffer.concat([t, t, body]));
};
const u8 = (n: number): Buffer => Buffer.from([n]);
const u16 = (n: number): Buffer => {
	const b = Buffer.alloc(2);
	b.writeUInt16BE(n);
	return b;
};
const u32 = (n: number): Buffer => {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(n);
	return b;
};
const u64 = (n: bigint): Buffer => {
	const b = Buffer.alloc(8);
	b.writeBigUInt64BE(n);
	return b;
};
const role = (o: { owner: string }): Buffer =>
	u8(o.owner === 'initiator' ? 0 : 1);
const byId = (a: { assetId: Buffer }, b: { assetId: Buffer }): number =>
	Buffer.compare(a.assetId, b.assetId);

/** The plan's layout digest, written out byte by byte. */
function handLayout(
	r: Req,
	value: bigint,
	histories: readonly proof.File[],
	packets: readonly Buffer[]
): Buffer {
	const parts = [
		r.termsDigest,
		r.attemptId,
		r.initiatorKey,
		r.acceptorKey,
		u8(33),
		r.groupKey!,
		r.parent.outpoint.hash,
		u32(r.parent.outpoint.index),
		u64(value),
		r.parent.root,
		r.parent.initiatorKey,
		r.parent.acceptorKey,
		u8(histories.length),
		...histories.map((f) => sha(proof.encodeFile(f))),
		u8(r.parent.units.length)
	];
	for (const u of [...r.parent.units].sort(byId))
		parts.push(u.assetId, u64(u.initiator), u64(u.acceptor));
	parts.push(u16(0), u16(r.outputs.length));
	for (const [n, o] of r.outputs.entries()) {
		parts.push(u64(BigInt(n)), u64(o.value));
		if (o.role === 'bitcoin') {
			parts.push(u8(2), u8(o.script.length), o.script, u8(0));
			continue;
		}
		parts.push(
			u8(3),
			role(o),
			o.internalKey,
			Buffer.concat([u8(2), xonly(o.scriptKey)]),
			u8(o.amounts.length)
		);
		for (const a of [...o.amounts].sort(byId))
			parts.push(a.assetId, u64(a.amount));
	}
	parts.push(...r.outputs.map(role), ...packets.map(sha));
	return tagged(
		'TaprootAssets/ChannelClose/Regtest/Layout/v1',
		Buffer.concat(parts)
	);
}

describe('a cooperative close: determinism', function () {
	this.timeout(20000);

	for (const [name, make] of [
		['K1', (): Promise<CloseFixture> => close()],
		['K3', (): Promise<CloseFixture> => close(K3)],
		['P1', (): Promise<CloseFixture> => close(P1)]
	] as const)
		it(`D1: both peers of ${name}, one from bytes with its rows, histories and amounts reversed, agree on every byte`, async () => {
			const fx = await make();
			const [a, b] = await closePeers(fx);
			assert(a.plan.layoutDigest.equals(b.plan.layoutDigest));
			assert.deepEqual(a.spends, b.spends);
			assert(
				proof
					.encodeTx(a.completed.transaction)
					.equals(proof.encodeTx(b.completed.transaction))
			);
			assert(a.completed.proofDigest.equals(b.completed.proofDigest));
			assert.deepEqual(encoded(a.completed), encoded(b.completed));
			const tx = a.completed.transaction;
			await fx.env.wallet.broadcast(tx);
			const block = await fx.env.chain.waitForConfirmation(tx);
			assert.deepEqual(
				encoded(a.completed, block),
				encoded(b.completed, block)
			);
		});

	it('D2: every field of the plan digest that can change alone changes it', async () => {
		const fx = await close();
		const r = fx.request;
		const { parent } = r;
		const digest = async (request: Req): Promise<string> =>
			hex(
				(await lightning.prepareChannelClose(request, fx.verification))
					.layoutDigest
			);
		const [bitcoin, mine, , theirs] = r.outputs;
		assert(
			bitcoin.role === 'bitcoin' &&
				mine.role === 'withdrawal' &&
				theirs.role === 'withdrawal'
		);
		const at = (n: number, o: Output): Req => ({
			...r,
			outputs: r.outputs.map((x, i) => (i === n ? o : x))
		});
		const variants: [string, Req][] = [
			['the terms', { ...r, termsDigest: secret(83) }],
			['the attempt', { ...r, attemptId: secret(84) }],
			['the initiator key', { ...r, initiatorKey: xonly(pub(52)) }],
			['the acceptor key', { ...r, acceptorKey: xonly(pub(52)) }],
			[
				'the consent keys swapped',
				{ ...r, initiatorKey: r.acceptorKey, acceptorKey: r.initiatorKey }
			],
			[
				'the joint keys swapped',
				{
					...r,
					parent: {
						...parent,
						initiatorKey: parent.acceptorKey,
						acceptorKey: parent.initiatorKey
					}
				}
			],
			[
				'the split, with the withdrawals it moves',
				{
					...r,
					parent: {
						...parent,
						units: parent.units.map((u) => ({
							...u,
							initiator: u.acceptor,
							acceptor: u.initiator
						}))
					},
					outputs: r.outputs.map((o) =>
						o.role === 'withdrawal'
							? {
									...o,
									owner: o.owner === 'initiator' ? 'acceptor' : 'initiator'
								}
							: o
					)
				}
			],
			[
				'two outputs swapped',
				{ ...r, outputs: [r.outputs[2], mine, bitcoin, theirs] }
			],
			['an output value', at(1, { ...mine, value: 331n })],
			['an internal key', at(1, { ...mine, internalKey: pub(39) })],
			['a script key', at(1, { ...mine, scriptKey: pub(19) })],
			['a bitcoin script', at(0, { ...bitcoin, script: p2wpkh(55) })],
			['a bitcoin value', at(0, { ...bitcoin, value: 2999n })]
		];
		const seen = new Map([[await digest(r), 'the original']]);
		for (const [name, changed] of variants) {
			const d = await digest(changed);
			assert(!seen.has(d), `${name} leaves the digest`);
			seen.set(d, name);
		}
		// The owner of a bitcoin output alone: with one such output, either side
		// may have it, and the transaction is the same.
		const one = { ...r, outputs: r.outputs.filter((_, n) => n !== 2) };
		const other = {
			...one,
			outputs: one.outputs.map((o): Output =>
				o.role === 'bitcoin' ? { ...o, owner: 'initiator' } : o
			)
		};
		assert.notEqual(await digest(one), await digest(other));
		// The group key, the root, the histories and the parent's value cannot
		// change alone: each is bound to the verified coins.
		const differs = refused(
			'old funding history differs from the agreed outpoint, keys, root or balances'
		);
		await assert.rejects(digest({ ...r, groupKey: pub(26) }));
		await assert.rejects(
			digest({ ...r, parent: { ...parent, root: secret(59) } }),
			differs
		);
		await assert.rejects(
			digest({
				...r,
				parent: {
					...parent,
					histories: [parent.histories[0], parent.histories[0]]
				}
			}),
			differs
		);
		const raised = parent.histories.map((f) => {
			const file = proof.decodeFile(proof.encodeFile(f));
			const tip = proof.fileLastProof(file);
			tip.anchorTx.txOut[parent.outpoint.index].value += 1n;
			return replaceTip(file, tip);
		});
		await assert.rejects(
			digest({ ...r, parent: { ...parent, histories: raised } }),
			refused('invalid close parent')
		);
	});

	it("D3: K1's layout digest equals the bytes assembled by hand", async () => {
		const fx = await close();
		const { plan } = await runClose(fx);
		const { packets } = consent(plan, fx.consent(plan.layoutDigest));
		assert.equal(packets.length, 2);
		const histories = [...fx.request.parent.histories].sort((a, b) =>
			Buffer.compare(
				asset.assetId(proof.fileLastProof(a).asset),
				asset.assetId(proof.fileLastProof(b).asset)
			)
		);
		const { value } = fx.parent.anchor.txOut[fx.parent.outpoint.index];
		assert.equal(
			hex(plan.layoutDigest),
			hex(handLayout(fx.request, value, histories, packets))
		);
	});

	it('D3: K1 and P1 keep their plan digest, transaction and proof digest, as recorded from a run of the code commit', async () => {
		const golden = async (fx: CloseFixture): Promise<string[]> => {
			const { plan, completed } = await runClose(fx);
			return [
				hex(plan.layoutDigest),
				hex(proof.txid(completed.transaction)),
				hex(completed.proofDigest)
			];
		};
		assert.deepEqual(
			{ K1: await golden(await close()), P1: await golden(await close(P1)) },
			{
				K1: [
					'a1dc30e825cdada909ab582723fd531f78d542862d074b89c1dac325ae956c00',
					'2d71824208b6dcec4bcb3537f2f9c379dd6ea7b4213b6d85938482acab147db1',
					'c43bbe2ed1fdc810405033040965c869768b54697bce7b869dc59507d07a6131'
				],
				P1: [
					'90932db03e8722277850fbf51ba59b64af56fda4552de9d67cfa77cb6d191eed',
					'79fd10aff171bbeef9b23573b69b0a4c368a4b539e2cc5993a7674daa319937e',
					'96a10f1e0725b7855029f76966882fe9c03cb5973305314ffc14b34c57f862c5'
				]
			}
		);
	});

	it('D4: the proof digest equals the bytes assembled by hand, by output index then asset id', async () => {
		const fx = await close();
		const { completed } = await runClose(fx);
		const receipts = completed.prove();
		const sorted = [...receipts].sort(
			(a, b) => a.outputIndex - b.outputIndex || byId(a, b)
		);
		assert.notDeepEqual(
			sorted.map((r) => r.outputIndex),
			receipts.map((r) => r.outputIndex),
			'prove() goes issuance by issuance, so the order is tested'
		);
		assert.equal(
			hex(completed.proofDigest),
			hex(
				tagged(
					'TaprootAssets/ChannelClose/Regtest/Proofs/v1',
					Buffer.concat([
						fx.request.attemptId,
						u16(4),
						...sorted.flatMap((r) => [
							u32(r.outputIndex),
							r.assetId,
							sha(proof.encodeFile(r.provenance))
						])
					])
				)
			)
		);
	});
});

/** A copy of `file` whose last proof is `tip`. */
function replaceTip(file: proof.File, tip: proof.Proof): proof.File {
	const copy = proof.decodeFile(proof.encodeFile(file));
	proof.replaceLastProof(copy, tip);
	return copy;
}

describe('a cooperative close: refusals', function () {
	this.timeout(20000);

	it('R1: every refusal of the request, before any chain lookup', async () => {
		const fx = await close();
		const r = fx.request;
		const { parent } = r;
		const [idA, idB] = fx.ids;
		const [bitcoin, mine, plain, theirs] = r.outputs as [
			Output,
			WithdrawalOutput,
			Output,
			WithdrawalOutput
		];
		assert(bitcoin.role === 'bitcoin' && plain.role === 'bitcoin');
		const outputs = (...list: unknown[]): Req => ({
			...r,
			outputs: list as Output[]
		});
		const withParent = (change: Partial<Req['parent']>): Req => ({
			...r,
			parent: { ...parent, ...change }
		});
		const mineOf = (amounts: unknown): Req =>
			outputs(bitcoin, { ...mine, amounts }, plain, theirs);
		const rowA = (initiator: bigint, acceptor: bigint): Req =>
			withParent({
				units: [{ assetId: idA, initiator, acceptor }, parent.units[1]]
			});
		// A history whose tip claims an output its transaction does not have.
		const pastEnd = parent.histories.map((f) => {
			const tip = proof.decodeProof(proof.encodeProof(proof.fileLastProof(f)));
			tip.inclusionProof.outputIndex = 9;
			return replaceTip(f, tip);
		});
		// One history that ends elsewhere: the joint output's own history, cut.
		const elsewhere = proof.decodeFile(proof.encodeFile(parent.histories[1]));
		elsewhere.proofs.pop();
		const size = 'invalid close layout size';
		const allocation = 'invalid withdrawal allocation';
		const units = 'invalid close units';
		const script = 'invalid close script key';
		const differ = "close withdrawals differ from the holders' units";
		const cases: [string, Req, string][] = [
			['no output', outputs(), size],
			['33 outputs', outputs(...Array(33).fill(bitcoin)), size],
			['no row', withParent({ units: [], histories: [] }), size],
			[
				'four rows',
				withParent({
					units: [...parent.units, ...parent.units],
					histories: [...parent.histories, ...parent.histories]
				}),
				size
			],
			[
				'a history short',
				withParent({ histories: parent.histories.slice(1) }),
				size
			],
			[
				'an unknown role',
				outputs(bitcoin, mine, { ...plain, role: 'funding' }, theirs),
				'unknown close output'
			],
			[
				'an unknown owner',
				outputs({ ...bitcoin, owner: 'watcher' }, mine, plain, theirs),
				'unknown close output'
			],
			[
				'an unknown withdrawal owner',
				outputs(bitcoin, { ...mine, owner: undefined }, plain, theirs),
				'unknown close output'
			],
			['a withdrawal of nothing', mineOf([]), allocation],
			[
				'four amounts',
				mineOf(Array(4).fill({ assetId: idA, amount: 1n })),
				allocation
			],
			[
				'a zero amount',
				mineOf([{ assetId: idA, amount: 0n }, mine.amounts[1]]),
				allocation
			],
			[
				'an issuance twice in one withdrawal',
				mineOf([
					{ assetId: idA, amount: 100n },
					{ assetId: idA, amount: 100n }
				]),
				'duplicate withdrawal allocation'
			],
			[
				'a parent index that is not a u32',
				withParent({ outpoint: { ...parent.outpoint, index: -1 } }),
				'invalid close parent'
			],
			[
				'a parent index past the outputs',
				withParent({
					outpoint: { ...parent.outpoint, index: 9 },
					histories: pastEnd
				}),
				'invalid close parent'
			],
			[
				'a history that ends elsewhere',
				withParent({ histories: [parent.histories[0], elsewhere] }),
				'invalid close parent'
			],
			[
				'another output of the same transaction',
				withParent({ outpoint: { ...parent.outpoint, index: 1 } }),
				'invalid close parent'
			],
			[
				'an output of no value',
				outputs(bitcoin, { ...mine, value: 0n }, plain, theirs),
				'invalid close output value'
			],
			[
				'a value that is not a bigint',
				outputs({ ...bitcoin, value: 3000 }, mine, plain, theirs),
				'invalid close output value'
			],
			[
				'an empty script',
				outputs({ ...bitcoin, script: Buffer.alloc(0) }, mine, plain, theirs),
				'invalid close script'
			],
			[
				'two bitcoin outputs of one owner',
				outputs(bitcoin, mine, { ...plain, owner: 'acceptor' }, theirs),
				'repeated close bitcoin output'
			],
			[
				'one sat over the parent',
				outputs({ ...bitcoin, value: 4341n }, mine, plain, theirs),
				'close outputs exceed the parent funding'
			],
			['a negative row', rowA(-1n, 411n), units],
			['an empty row', rowA(0n, 0n), units],
			['a row over u64', rowA((1n << 64n) - 1n, 1n), units],
			[
				'a repeated row',
				withParent({ units: [parent.units[0], parent.units[0]] }),
				units
			],
			[
				'two issuances and no group',
				{ ...r, groupKey: undefined },
				'multiple funding issuances require an authenticated group'
			],
			...(
				[
					['one consent key twice', r.acceptorKey],
					["the parent's initiator key", parent.initiatorKey],
					["the parent's acceptor key", parent.acceptorKey]
				] as const
			).map(([name, initiatorKey]): [string, Req, string] => [
				name,
				{ ...r, initiatorKey },
				'close requires distinct consent keys'
			]),
			[
				'the NUMS key',
				outputs(bitcoin, { ...mine, scriptKey: NUMS_KEY }, plain, theirs),
				script
			],
			[
				'the NUMS key of the other parity',
				outputs(bitcoin, { ...mine, scriptKey: flip(NUMS_KEY) }, plain, theirs),
				script
			],
			[
				'one script key for both holders',
				outputs(bitcoin, { ...mine, scriptKey: pub(17) }, plain, theirs),
				'repeated close script key'
			],
			[
				'one script key for both holders, the other parity',
				outputs(bitcoin, { ...mine, scriptKey: flip(pub(17)) }, plain, theirs),
				'repeated close script key'
			],
			[
				'one unit moved from one holder to the other, the totals right',
				outputs(
					bitcoin,
					{ ...mine, amounts: moved(mine.amounts, idA, 1n) },
					plain,
					{ ...theirs, amounts: moved(theirs.amounts, idA, -1n) }
				),
				differ
			],
			['one unit left out', mineOf(moved(mine.amounts, idA, -1n)), differ],
			['one unit too many', mineOf(moved(mine.amounts, idA, 1n)), differ],
			[
				"the acceptor's unit left out",
				outputs(bitcoin, mine, plain, {
					...theirs,
					amounts: moved(theirs.amounts, idB, -1n)
				}),
				differ
			],
			[
				'an issuance the parent lacks',
				mineOf([...mine.amounts, { assetId: secret(9), amount: 1n }]),
				differ
			]
		];
		for (const [name, request, text] of cases)
			await assert.rejects(
				lightning.prepareChannelClose(request, fx.verification),
				refused(text),
				name
			);
		assert.equal(fx.verification.calls, 0, 'no chain lookup');
		// To the last sat, the outputs may use the whole parent.
		await lightning.prepareChannelClose(
			outputs({ ...bitcoin, value: 4340n }, mine, plain, theirs),
			fx.verification
		);
		assert.equal(fx.verification.calls, 1);
	});

	it('R1: a digest or key of a wrong length, or a key off the curve, keeps its own code, before any chain lookup', async () => {
		const fx = await close();
		const r = fx.request;
		const length = 'ERR_ENCODING_INVALID_LENGTH';
		const offCurve = Buffer.concat([u8(2), Buffer.alloc(32, 0xff)]);
		const cases: [string, Req, string][] = [
			// One byte moved between the two would leave the digest as it was.
			[
				'a byte moved from the terms to the attempt',
				{
					...r,
					termsDigest: r.termsDigest.subarray(0, 31),
					attemptId: Buffer.concat([r.termsDigest.subarray(31), r.attemptId])
				},
				length
			],
			['long terms', { ...r, termsDigest: Buffer.alloc(33, 1) }, length],
			['a short attempt', { ...r, attemptId: r.attemptId.subarray(1) }, length],
			[
				'a short consent key',
				{ ...r, initiatorKey: r.initiatorKey.subarray(1) },
				'ERR_CRYPTO_INVALID_KEY_LENGTH'
			],
			...(['internalKey', 'scriptKey'] as const).map(
				(field): [string, Req, string] => [
					`${field} off the curve`,
					{
						...r,
						outputs: r.outputs.map((o) =>
							o.role === 'withdrawal' ? { ...o, [field]: offCurve } : o
						)
					},
					'ERR_CRYPTO_INVALID_KEY'
				]
			)
		];
		for (const [name, request, code] of cases)
			await assert.rejects(
				lightning.prepareChannelClose(request, fx.verification),
				{ code },
				name
			);
		assert.equal(fx.verification.calls, 0, 'no chain lookup');
	});

	it('R1: 32 outputs are admitted, and two issuances may share a script key', async () => {
		const fx = await close({
			split: K3.split,
			outputs: [
				...Array.from({ length: 31 }, (_, n): OutputSpec => ({
					owner: 'initiator',
					key: 60 + n,
					units: [n ? 1n : 380n, 0n]
				})),
				{ owner: 'acceptor', key: 60, units: [0n, 250n] }
			]
		});
		const request = {
			...fx.request,
			outputs: fx.request.outputs.map((o) => ({ ...o, value: 200n }))
		};
		const { completed } = await runClose(fx, request);
		assert.equal(completed.transaction.txOut.length, 32);
	});

	it("R1: a parent spent, missing or under another root, and the lookup asks for the parent's own script", async () => {
		const fx = await close();
		const { parent } = fx.request;
		const asked: [string, string][] = [];
		await assert.rejects(
			lightning.prepareChannelClose(fx.request, {
				...fx.verification,
				isAnchorUnspent: async (op, script) => {
					asked.push([outpointKey(op), hex(script)]);
					return false;
				}
			}),
			refused('funding input is spent or missing')
		);
		assert.deepEqual(asked, [
			[
				outpointKey(parent.outpoint),
				hex(fx.parent.anchor.txOut[parent.outpoint.index].pkScript)
			]
		]);
		await assert.rejects(
			lightning.prepareChannelClose(
				{ ...fx.request, parent: { ...parent, root: secret(59) } },
				fx.verification
			),
			refused(
				'old funding history differs from the agreed outpoint, keys, root or balances'
			)
		);
	});

	it('R1: an issuance left out of the rows, histories and withdrawals together is refused by the packet builder', async () => {
		const fx = await close(K3);
		const { parent, outputs } = fx.request;
		await assert.rejects(
			lightning.prepareChannelClose(
				{
					...fx.request,
					parent: {
						...parent,
						histories: parent.histories.filter((f) =>
							asset.assetId(proof.fileLastProof(f).asset).equals(fx.ids[0])
						),
						units: parent.units.slice(0, 1)
					},
					outputs: [outputs[0], outputs[2], outputs[3]]
				},
				fx.verification
			),
			{ code: 'ERR_TAPSEND_INVALID_ANCHOR_INPUT_SCRIPT' }
		);
	});

	it('R2: each completion refuses the other two kinds of plan', async () => {
		const fx = await close();
		const closing = await runClose(fx);
		const acks = fx.consent(closing.plan.layoutDigest);
		assert.throws(
			() =>
				lightning.completeDualFunding(closing.plan, acks, closing.witnesses),
			refused('a channel close plan completes through completeChannelClose')
		);
		assert.throws(
			() =>
				lightning.completeConversionFunding(
					closing.plan,
					acks,
					closing.witnesses
				),
			refused('not a conversion plan')
		);
		const kind = refused('not a channel close plan');
		const gfx = await groupedFundingFixture();
		const opening = await lightning.prepareDualFunding(
			gfx.request,
			gfx.verification
		);
		assert.throws(
			() =>
				lightning.completeChannelClose(
					opening,
					acknowledge(opening.layoutDigest),
					[],
					{}
				),
			kind
		);
		const cfx = await toBitcoin({ buyer: 'acceptor' });
		const conversion = await convert(cfx);
		assert.throws(
			() =>
				lightning.completeChannelClose(
					conversion.plan,
					cfx.consent(conversion.plan.layoutDigest),
					conversion.witnesses,
					{}
				),
			kind
		);
	});

	it('R2: an unknown plan, a foreign consent, and a joint share missing, bad or misplaced', async () => {
		const fx = await close();
		const { plan, witnesses } = await runClose(fx);
		const acks = fx.consent(plan.layoutDigest);
		const complete = (
			shares: Closed['witnesses'],
			consents = acks,
			handle: lightning.DualFundingPlan = plan
		): unknown => lightning.completeChannelClose(handle, consents, shares, {});
		assert.throws(
			() =>
				complete(witnesses, acks, {
					layoutDigest: Buffer.from(plan.layoutDigest)
				}),
			refused('unknown dual funding plan')
		);
		const consentText = refused('missing or invalid layout consent');
		assert.throws(
			() =>
				complete(witnesses, {
					...acks,
					acceptor: sign(plan.layoutDigest, 52)
				}),
			consentText
		);
		assert.throws(
			() =>
				lightning.authorizeDualFunding(plan, {
					...acks,
					initiator: acks.acceptor
				}),
			consentText
		);
		assert.throws(
			() => complete(witnesses.slice(1)),
			refused('incorrect number of asset input witnesses')
		);
		const [first, ...rest] = witnesses;
		assert.throws(
			() => complete([rest[0], ...rest]),
			refused('invalid asset input witness')
		);
		assert.throws(
			() => complete([{ ...first, sigHash: secret(1) }, ...rest]),
			refused('invalid asset input witness')
		);
		assert.throws(
			() =>
				complete([{ ...first, signature: sign(first.sigHash, 9) }, ...rest]),
			{ code: VM }
		);
		// Each side's signature under the other's name.
		assert.throws(
			() =>
				complete(
					witnesses.map((w) => ({
						...w,
						owner: w.owner === 'initiator' ? 'acceptor' : 'initiator'
					}))
				),
			{ code: VM }
		);
		complete(witnesses);
	});

	it('R2: the caller changing its request, or what it was handed, after the call has no effect', async () => {
		const fx = await close(P1);
		const expected = await runClose(fx);
		const own = await close({ parent: fx.parent, ...P1 });
		const r = own.request;
		const mutable = {
			...r,
			attemptId: Buffer.from(r.attemptId),
			termsDigest: Buffer.from(r.termsDigest),
			initiatorKey: Buffer.from(r.initiatorKey),
			acceptorKey: Buffer.from(r.acceptorKey),
			groupKey: Buffer.from(r.groupKey!),
			parent: {
				outpoint: {
					hash: Buffer.from(r.parent.outpoint.hash),
					index: r.parent.outpoint.index
				},
				root: Buffer.from(r.parent.root),
				initiatorKey: Buffer.from(r.parent.initiatorKey),
				acceptorKey: Buffer.from(r.parent.acceptorKey),
				histories: r.parent.histories.map((f) =>
					proof.decodeFile(proof.encodeFile(f))
				),
				units: r.parent.units.map((u) => ({
					...u,
					assetId: Buffer.from(u.assetId)
				}))
			},
			outputs: r.outputs.map((o) =>
				o.role === 'bitcoin'
					? { ...o, script: Buffer.from(o.script) }
					: {
							...o,
							internalKey: Buffer.from(o.internalKey),
							scriptKey: Buffer.from(o.scriptKey),
							amounts: o.amounts.map((a) => ({
								...a,
								assetId: Buffer.from(a.assetId)
							}))
						}
			)
		};
		const pending = lightning.prepareChannelClose(mutable, {
			...own.verification,
			isAnchorUnspent: async (op, script) => {
				const unspent = await own.verification.isAnchorUnspent(op, script);
				op.hash.fill(0);
				op.index = 7;
				script.fill(0);
				return unspent;
			}
		});
		for (const b of [
			mutable.attemptId,
			mutable.termsDigest,
			mutable.initiatorKey,
			mutable.acceptorKey,
			mutable.groupKey,
			mutable.parent.outpoint.hash,
			mutable.parent.root,
			mutable.parent.initiatorKey,
			mutable.parent.acceptorKey
		])
			b.fill(0);
		mutable.parent.outpoint.index = 7;
		for (const u of mutable.parent.units) {
			u.assetId.fill(0);
			u.initiator = 0n;
		}
		for (const f of mutable.parent.histories) f.proofs.length = 0;
		for (const o of mutable.outputs) {
			o.value = 1n;
			if (o.role === 'bitcoin') {
				o.script.fill(0);
				continue;
			}
			o.internalKey.fill(0);
			o.scriptKey.fill(0);
			for (const a of o.amounts) {
				a.assetId.fill(0);
				a.amount = 1n;
			}
		}
		mutable.outputs.length = 1;
		const plan = await pending;
		assert(plan.layoutDigest.equals(expected.plan.layoutDigest));
		const keys = { initiator: pub(40), acceptor: pub(41) };
		const completed = lightning.completeChannelClose(
			plan,
			fx.consent(plan.layoutDigest),
			expected.witnesses,
			keys
		);
		keys.initiator.fill(0);
		completed.transaction.txOut.length = 0;
		assert(completed.proofDigest.equals(expected.completed.proofDigest));
		assert.deepEqual(encoded(completed), encoded(expected.completed));
	});

	it('R2: a plan with no funding output that is no close still fails', async () => {
		const fx = await close();
		const { plan, witnesses } = await runClose(fx);
		const { close: facts, ...record } = consent(
			plan,
			fx.consent(plan.layoutDigest)
		);
		assert(facts);
		assert.throws(() => assemble(record, witnesses), TypeError);
		assert.equal(
			assemble({ ...record, close: facts }, witnesses).fundingIndex,
			-1
		);
	});

	it('R3: a parent with units still encumbered, whose rows sum below its history, is refused', async () => {
		const fx = await close({
			split: [
				[200n, 200n],
				[100n, 150n]
			],
			outputs: [
				{ owner: 'initiator', key: 18, units: [200n, 100n] },
				{ owner: 'acceptor', key: 17, units: [200n, 150n] }
			]
		});
		await assert.rejects(
			lightning.prepareChannelClose(fx.request, fx.verification),
			refused(
				'old funding history differs from the agreed outpoint, keys, root or balances'
			)
		);
	});
});

/** `amounts` with one issuance's units changed by `delta`. */
function moved(
	amounts: WithdrawalOutput['amounts'],
	id: Buffer,
	delta: bigint
): { assetId: Buffer; amount: bigint }[] {
	return amounts.map((a) =>
		a.assetId.equals(id) ? { ...a, amount: a.amount + delta } : a
	);
}
