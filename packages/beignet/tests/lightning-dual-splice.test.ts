import assert from 'node:assert/strict';
import {
	asset,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden
} from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import type { WalletSplicePlan } from '../src/lightning-dual-splice';
import {
	bytes,
	fundingFiles,
	hex,
	pack,
	point,
	unpack
} from '../src/lightning-dual-funding-data';
import {
	openingFixture,
	ownSpliceRows,
	planAsVersion1
} from './lightning-dual-splice-fixture';
import {
	readSpliceRecord,
	spliceKey,
	spliceNamespace
} from '../src/lightning-dual-splice-store';
import type { AssetOpenPair } from '../src/lightning-engine';

type Mode = 'units in' | 'units out' | 'Bitcoin only';
type Funded = Awaited<ReturnType<WalletSplicePlan['finalize']>>;
type Fixture = Awaited<ReturnType<typeof openingFixture>>;
type Device = Awaited<ReturnType<Fixture['device']>>;
const bitcoin = {
	fundingKeys: [pub(45), pub(46)] as [Buffer, Buffer],
	lockTime: 0,
	minimumDepth: 3
};
const layout = Buffer.alloc(32, 56);
const plain = (n: number) =>
	Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, n)]);
function savedOpening(d: Device) {
	return d.store.transaction(
		(tx) => new Map(tx.keys('dual-opening/v1/').map((k) => [k, tx.get(k)]))
	);
}
function paired<T>(values: T[]): AssetOpenPair<T> {
	assert.equal(values.length, 2);
	return [values[0], values[1]];
}

async function fixture(
	opened: Fixture,
	mode: Mode,
	marker: 4 | undefined = 4,
	reverse = false
) {
	const devices = await Promise.all([
		opened.device(0, marker),
		opened.device(1, marker)
	]);
	await Promise.all(devices.map((d) => d.importConfirmed(true)));
	const original = devices.map(savedOpening);
	const attempt = Buffer.alloc(
		32,
		mode === 'units in' ? 71 : mode === 'units out' ? 72 : 73
	);
	const btc: proof.MsgTx = {
		version: 2,
		lockTime: 0,
		txIn: [
			{
				prevOut: { hash: Buffer.alloc(32, 75), index: 0 },
				sequence: 0xfffffffd,
				signatureScript: Buffer.alloc(0),
				witness: []
			}
		],
		txOut: [{ value: 3000n, pkScript: plain(65) }]
	};
	await opened.env.wallet.broadcast(btc);
	await opened.env.chain.waitForConfirmation(btc, 3);
	const condition = devices.map(() => ({ active: true }));
	const ctx = devices.map((d, i) => ({
		...d.query,
		isInitiator: reverse ? i === 1 : i === 0,
		attempt: Buffer.from(attempt),
		walletGeneration: 4 as const,
		currentParent: () =>
			condition[i].active
				? {
						oldOutpoint: {
							...d.query.oldOutpoint,
							hash: Buffer.from(d.query.oldOutpoint.hash)
						},
						stateNumber: 0n,
						walletGeneration: 4 as const
					}
				: undefined
	}));
	const fundingSide = mode === 'units out' ? 1 : 0;
	const withdrawalValue =
		mode === 'units out' ? 1950n : mode === 'units in' ? 2300n : 2950n;
	for (const d of devices) {
		const eligible = d.wallet.chain.isAnchorUnspent.bind(d.wallet.chain);
		d.wallet.chain.isAnchorUnspent = (op, script) =>
			op.hash.equals(proof.txid(btc))
				? Promise.resolve(
						op.index === 0 && script.equals(btc.txOut[0].pkScript)
					)
				: eligible(op, script);
	}
	const selections = [0, 0];
	const policies = devices.map((_, i) => ({
		contribution: () => undefined,
		selectContribution: async () => {
			throw Error('opening contribution requested during splice');
		},
		selectSplice: async (request: { role: 'initiator' | 'acceptor' }) => {
			selections[i]++;
			assert.equal(
				request.role,
				(reverse ? i === 1 : i === 0) ? 'initiator' : 'acceptor'
			);
			const active = i === fundingSide;
			const assets =
				!active || mode === 'Bitcoin only'
					? []
					: mode === 'units in'
						? [{ assetId: opened.idA, delta: 70n }]
						: [{ assetId: opened.idB, delta: -50n }];
			return {
				assets,
				relativeSatoshis: active ? -150n : 0n,
				maximumFeeSats: active ? 200n : 0n,
				bitcoinInputs: active ? [{ prevTx: btc, outputIndex: 0 }] : [],
				bitcoinOutputs: active
					? [{ value: withdrawalValue, script: plain(66) }]
					: []
			};
		}
	}));
	const options = {
		fetchProvenance: async () => {
			throw Error('Each proposal must carry its complete asset history');
		},
		groupProofResolver: async (id: string) => {
			assert.equal(id, hex(opened.group));
			return proof.encodeFile(opened.verification.groupProofs![0]);
		}
	};
	const providers = () =>
		devices.map(
			(d, i) => new DualFundingWallet(d.wallet, d.store, policies[i], options)
		);
	const pair = providers();
	const propose = async (p = pair) =>
		paired(await Promise.all(p.map((w, i) => w.proposeSplice(ctx[i]))));
	const prepare = async (raw: AssetOpenPair<Buffer>, p = pair) =>
		paired(
			await Promise.all(
				p.map((w, i) => w.prepareSplice(ctx[i], raw, bitcoin, layout))
			)
		);
	return {
		devices,
		original,
		attempt,
		condition,
		ctx,
		btc,
		pair,
		providers,
		propose,
		prepare,
		selections,
		withdrawalValue
	};
}
type Proposal = {
	jointKey: string;
	deltas: { id: string; delta: string }[];
	inputs: { vout: number }[];
	outputs: { role: string; script: string }[];
};

describe('two original wallets preparing asset splice proofs', function () {
	this.timeout(30000);
	let opened: Fixture;
	before(async () => {
		opened = await openingFixture();
	});

	for (const mode of ['units in', 'units out', 'Bitcoin only'] as const)
		it(
			'verifies both original-device authorizations and the confirmed issuance histories for ' +
				mode,
			async () => {
				const f = await fixture(opened, mode);
				const raw = await f.propose();
				const negotiated = {
					...bitcoin,
					maxAcceptedHtlcs: [2, 3] as [number, number]
				};
				const [left, right] = await Promise.all(
					f.pair.map((provider, i) =>
						provider.describeSplice(f.ctx[i], raw, negotiated)
					)
				);
				assert.deepEqual(left, right);
				const balances = new Map(
					left.parentBalances.issuances.map((row) => [row.assetId, row])
				);
				assert.deepEqual(balances.get(hex(opened.idA)), {
					assetId: hex(opened.idA),
					funding: 410n,
					initiator: 410n,
					acceptor: 0n
				});
				assert.deepEqual(balances.get(hex(opened.idB)), {
					assetId: hex(opened.idB),
					funding: 250n,
					initiator: 0n,
					acceptor: 250n
				});
				assert.deepEqual(left.parentBalances.htlcs, []);
				const moved = left.movements.filter(
					(row) => row.inputs || row.change || row.withdrawals || row.delta
				);
				assert.deepEqual(
					moved,
					mode === 'units in'
						? [
								{
									assetId: hex(opened.idA),
									owner: 'initiator',
									inputs: 590n,
									change: 520n,
									withdrawals: 0n,
									delta: 70n
								}
							]
						: mode === 'units out'
							? [
									{
										assetId: hex(opened.idB),
										owner: 'acceptor',
										inputs: 0n,
										change: 0n,
										withdrawals: 50n,
										delta: -50n
									}
								]
							: []
				);
				const signatures = Array.from({ length: 5 }, () =>
					[opened.idA, opened.idB].map((assetId) => ({
						assetId,
						signature: Buffer.alloc(64, 32),
						sigHashType: 0x83
					}))
				);
				const records = [
					{
						type: 65537n,
						maxBytes: tapchannelmsg.encodeHtlcPartialSigs(signatures).length
					}
				];
				assert.deepEqual(left.commitmentRecordLimits, [records, records]);
				const p = await f.prepare(raw);
				assert.deepEqual(p[0].digest, p[1].digest);
				const consents = paired(await Promise.all(p.map((x) => x.consent())));
				const authorizations = paired(
					await Promise.all(p.map((x) => x.authorize(consents)))
				);
				const [a, b] = await Promise.all(
					p.map((x) => x.finalize(consents, authorizations))
				);
				assert.deepEqual(a, b);
				const restarted = f.providers();
				assert.deepEqual(await f.propose(restarted), raw);
				const replay = await f.prepare(raw, restarted);
				assert.deepEqual(await replay[0].consent(), consents[0]);
				assert.deepEqual(
					await replay[1].authorize(consents),
					authorizations[1]
				);
				assert.deepEqual(await replay[0].finalize(consents, authorizations), a);
				assert.deepEqual(f.selections, [1, 1]);
				const tx = proof.decodeTx(a.transaction);
				const old = tx.txIn.filter(
					(t) => point(t.prevOut) === point(opened.oldOutpoint)
				);
				assert.equal(old.length, 1);
				assert(
					tx.txIn.some((input) => input.prevOut.hash.equals(proof.txid(f.btc)))
				);
				assert(
					tx.txOut.some(
						(out) =>
							out.value === f.withdrawalValue && out.pkScript.equals(plain(66))
					)
				);
				await opened.env.wallet.broadcast(tx);
				await opened.env.chain.waitForConfirmation(tx, 3);
				// The bundle holds the funding output's files alone (#245), and
				// each other output's file is its own side's row beside the attempt.
				const bundle = fundingFiles(a.fundingProofs);
				assert.equal(bundle.version, 2);
				const own = f.devices.map((d) =>
					[...ownSpliceRows(d.store, f.attempt).values()].map((file) =>
						proof.decodeFile(file)
					)
				);
				assert.deepEqual(
					own.map((files) => files.length),
					mode === 'Bitcoin only'
						? [0, 0]
						: mode === 'units in'
							? [1, 0]
							: [0, 1]
				);
				const files = [...bundle.files, ...own.flat()];
				await tapgarden.refreshChainInclusion(opened.env.chain, { files }, 3);
				const keys = raw.map((data) => unpack<Proposal>(data).jointKey);
				const joint = tapchannel.jointFundingScript(
					...paired(keys.map((k) => Buffer.from(k, 'hex')))
				).scriptKey;
				const expectedFunding = new Map([
					[hex(opened.idA), mode === 'units in' ? 480n : 410n],
					[hex(opened.idB), mode === 'units out' ? 200n : 250n]
				]);
				const funding = new Map<string, bigint>();
				const nonfunding: { id: string; units: bigint; key: string }[] = [];
				for (const file of files) {
					const snap = await proof.verifyFile(
						file,
						opened.verification.context
					);
					assert.deepEqual(snap.outPoint.hash, proof.txid(tx));
					assert.deepEqual(snap.asset.groupKey?.groupPubKey, opened.group);
					const id = hex(asset.assetId(snap.asset));
					if (snap.asset.scriptKey.equals(joint)) {
						assert.equal(tx.txOut[snap.outPoint.index].value, 700n);
						assert(!funding.has(id));
						funding.set(id, snap.asset.amount);
					} else
						nonfunding.push({
							id,
							units: snap.asset.amount,
							key: hex(snap.asset.scriptKey)
						});
				}
				assert.deepEqual(funding, expectedFunding);
				assert.equal(bundle.files.length, funding.size);
				if (mode === 'Bitcoin only') assert.deepEqual(nonfunding, []);
				else {
					const i = mode === 'units in' ? 0 : 1;
					const role = mode === 'units in' ? 'asset-change' : 'withdrawal';
					const output = unpack<Proposal>(raw[i]).outputs.find(
						(out) => out.role === role
					);
					assert(output);
					assert.deepEqual(nonfunding, [
						{
							id: hex(mode === 'units in' ? opened.idA : opened.idB),
							units: mode === 'units in' ? 520n : 50n,
							key: output.script
						}
					]);
				}
				assert.deepEqual(f.devices.map(savedOpening), f.original);
			}
		);

	it('keeps ownership with the original devices when the acceptor initiates the splice', async () => {
		const f = await fixture(opened, 'units out', 4, true);
		const proposals = await f.propose();
		const raw: AssetOpenPair<Buffer> = [proposals[1], proposals[0]];
		const plans = await f.prepare(raw);
		const consents: AssetOpenPair<Buffer> = [
			await plans[1].consent(),
			await plans[0].consent()
		];
		const shares: AssetOpenPair<Buffer> = [
			await plans[1].authorize(consents),
			await plans[0].authorize(consents)
		];
		const results = await Promise.all(
			plans.map((p) => p.finalize(consents, shares))
		);
		assert.deepEqual(results[0], results[1]);
		const output = unpack<Proposal>(raw[0]).outputs.find(
			(o) => o.role === 'withdrawal'
		);
		assert(output);
		// The withdrawal's file is not in the bundle (#245): the withdrawing
		// side, the initiator here, keeps it beside the attempt, and its peer
		// keeps none.
		assert(
			!fundingFiles(results[0].fundingProofs)
				.files.map(proof.fileLastProof)
				.some((p) => hex(p.asset.scriptKey) === output.script)
		);
		assert.equal(ownSpliceRows(f.devices[0].store, f.attempt).size, 0);
		const paid = [...ownSpliceRows(f.devices[1].store, f.attempt).values()]
			.map((file) => proof.fileLastProof(proof.decodeFile(file)))
			.find((p) => hex(p.asset.scriptKey) === output.script);
		assert(paid);
		assert.equal(paid.asset.amount, 50n);
		assert.deepEqual(asset.assetId(paid.asset), opened.idB);
	});

	for (const mode of ['units in', 'units out'] as const)
		it(
			"finalizes a version 2 bundle of the funding output's files alone, each side keeping its own change or withdrawal file beside the attempt, for " +
				mode +
				' (#245)',
			async () => {
				// Two openings of the same bytes, each spliced alike: once as this
				// build plans an attempt, and once with each plan rewritten as a
				// build before wrote it, which finalizes the version 1 bundle. A
				// third has one device's plan rewritten alone: a peer on an earlier
				// build.
				const run = async (
					earlier: readonly number[]
				): Promise<{
					f: Awaited<ReturnType<typeof fixture>>;
					results: Funded[];
					replay: () => Promise<Funded[]>;
				}> => {
					const f = await fixture(await openingFixture(), mode);
					const raw = await f.propose();
					for (const i of earlier)
						planAsVersion1(f.devices[i].store, f.attempt);
					const p = await f.prepare(raw);
					const consents = paired(await Promise.all(p.map((x) => x.consent())));
					const authorizations = paired(
						await Promise.all(p.map((x) => x.authorize(consents)))
					);
					const results = await Promise.all(
						p.map((x) => x.finalize(consents, authorizations))
					);
					const replay = async (): Promise<Funded[]> => {
						const plans = await f.prepare(raw, f.providers());
						return Promise.all(
							plans.map((x) => x.finalize(consents, authorizations))
						);
					};
					return { f, results, replay };
				};
				const two = await run([]),
					one = await run([0, 1]),
					mixed = await run([0]);
				const [a, b] = two.results,
					v1 = one.results[0];
				// Both devices answer one bundle and one final digest, and the
				// transaction and the final digest are the version 1 run's: the
				// digest binds every output's file whatever the bundle keeps.
				assert.deepEqual(a, b);
				assert.deepEqual(one.results[0], one.results[1]);
				assert.deepEqual(a.transaction, v1.transaction);
				assert.deepEqual(a.proofDigest, v1.proofDigest);
				assert.deepEqual(a.fundingRoot, v1.fundingRoot);
				assert.equal(fundingFiles(v1.fundingProofs).version, 1);
				assert.equal(fundingFiles(a.fundingProofs).version, 2);
				// Mixed builds: each device finalizes its own plan's form, and both
				// answer the one transaction, funding root and final digest, so the
				// engines' final_acks agree whatever each host keeps.
				assert.deepEqual(mixed.results[0], v1);
				assert.deepEqual(mixed.results[1], a);
				const attempt = two.f.attempt;
				const fundingIndex = readSpliceRecord<{ fundingIndex: number }>(
					two.f.devices[0].store,
					spliceKey(attempt) + 'final'
				).fundingIndex;
				// Version 1 keeps prove()'s every file; version 2 exactly those at
				// the funding index, in the same order, one per issuance.
				const listed = (
					JSON.parse(v1.fundingProofs.toString('utf8')) as { files: string[] }
				).files;
				const tipOf = (file: string): proof.Proof =>
					proof.fileLastProof(proof.decodeFile(Buffer.from(file, 'base64')));
				const funding = listed.filter(
					(file) => tipOf(file).inclusionProof.outputIndex === fundingIndex
				);
				const others = listed.filter((file) => !funding.includes(file));
				assert.equal(funding.length, 2);
				assert.equal(others.length, 1);
				assert.deepEqual(
					a.fundingProofs,
					Buffer.from(
						JSON.stringify({
							version: 2,
							purpose: 'splice',
							attempt: hex(attempt),
							files: funding
						})
					)
				);
				// Its size: version 1's less each other output's file and its
				// JSON quotes and comma.
				assert.equal(
					a.fundingProofs.length,
					v1.fundingProofs.length -
						others.reduce((n, file) => n + file.length + 3, 0)
				);
				for (const d of two.f.devices)
					assert.equal(
						readSpliceRecord<{ proofs: string }>(
							d.store,
							spliceKey(attempt) + 'final'
						).proofs,
						bytes(a.fundingProofs)
					);
				// The change or withdrawal is its owner's alone, under its output
				// and issuance; the peer keeps none, and version 1 keeps no row.
				const owner = mode === 'units in' ? 0 : 1,
					tip = tipOf(others[0]);
				for (const [i, d] of two.f.devices.entries())
					assert.deepEqual(
						[...ownSpliceRows(d.store, attempt)].map(([key, file]) => [
							key,
							bytes(file)
						]),
						i === owner
							? [
									[
										tip.inclusionProof.outputIndex +
											'/' +
											hex(asset.assetId(tip.asset)),
										others[0]
									]
								]
							: []
					);
				for (const d of one.f.devices)
					assert.equal(ownSpliceRows(d.store, one.f.attempt).size, 0);
				// A finalize answers the final row it kept, version 1 included,
				// and keeps its own rows as they were.
				assert.deepEqual(await one.replay(), one.results);
				assert.deepEqual(await two.replay(), two.results);
				const finalKey = spliceNamespace + spliceKey(attempt) + 'final';
				for (const [i, d] of two.f.devices.entries()) {
					const kept = one.f.devices[i].store.transaction((tx) =>
						tx.get(finalKey)
					);
					assert(kept);
					d.store.transaction((tx) => tx.put(finalKey, kept));
				}
				assert.deepEqual(await two.replay(), one.results);
				assert.equal(
					ownSpliceRows(two.f.devices[owner].store, attempt).size,
					1
				);
			}
		);

	it("reads a version 2 bundle only as a splice's, with one to three files, and version 1 as before (#245)", () => {
		const file = bytes(proof.encodeFile(opened.receipts[0].provenance)),
			attempt = hex(Buffer.alloc(32, 7));
		const read = (o: object): ReturnType<typeof fundingFiles> =>
			fundingFiles(Buffer.from(JSON.stringify(o)));
		const v2 = read({
			version: 2,
			purpose: 'splice',
			attempt,
			files: [file, file, file]
		});
		assert.equal(v2.version, 2);
		assert.equal(v2.files.length, 3);
		assert.equal(
			read({
				version: 1,
				purpose: 'splice',
				attempt,
				files: Array(15).fill(file)
			}).version,
			1
		);
		assert.equal(
			read({ version: 1, attempt, files: Array(9).fill(file) }).files.length,
			9
		);
		for (const wrong of [
			{ version: 2, attempt, files: [file] },
			{ version: 2, purpose: 'opening', attempt, files: [file] },
			{
				version: 2,
				purpose: 'splice',
				attempt,
				files: [file, file, file, file]
			},
			{ version: 2, purpose: 'splice', attempt, files: [] },
			{ version: 3, purpose: 'splice', attempt, files: [file] },
			{ version: 1, purpose: 'splice', attempt, files: Array(16).fill(file) },
			{ version: 1, attempt, files: Array(10).fill(file) }
		])
			assert.throws(() => read(wrong), /^Error: Invalid funding proof bundle$/);
	});

	it('replays its retained offer after a disconnect without querying the parent chain', async () => {
		const f = await fixture(opened, 'Bitcoin only');
		const offers = await f.propose();
		const again = f.providers();
		for (const i of [0, 1]) {
			const chain = f.devices[i].wallet.chain;
			const original = chain.isAnchorUnspent;
			chain.isAnchorUnspent = async () => {
				throw Error('Wallet chain offline during offer replay');
			};
			try {
				assert.deepEqual(await again[i].proposeSplice(f.ctx[i]), offers[i]);
				f.condition[i].active = false;
				await assert.rejects(again[i].proposeSplice(f.ctx[i]));
			} finally {
				chain.isAnchorUnspent = original;
			}
		}
	});

	it('abandons before old-input authorization and releases the same coins for a fresh attempt', async () => {
		const f = await fixture(opened, 'units in');
		const first = await f.propose();
		for (const i of [0, 1]) {
			await f.pair[i].abandonSplice(f.ctx[i]);
			await assert.rejects(f.pair[i].proposeSplice(f.ctx[i]));
			f.ctx[i].attempt = Buffer.alloc(32, 92);
		}
		const second = await f.propose();
		assert.notDeepEqual(first, second);
		const plans = await f.prepare(second);
		const consents = paired(await Promise.all(plans.map((p) => p.consent())));
		await plans[0].authorize(consents);
		await assert.rejects(f.pair[0].abandonSplice(f.ctx[0]));
		await f.pair[1].abandonSplice(f.ctx[1]);
	});

	it('withholds authorizations after the confirmed parent block is replaced with its outpoint still unspent', async () => {
		const separate = await openingFixture();
		const f = await fixture(separate, 'Bitcoin only');
		const plans = await f.prepare(await f.propose());
		const consents = paired(await Promise.all(plans.map((p) => p.consent())));
		separate.env.chain.replace(separate.result.transaction);
		for (const i of [0, 1]) {
			assert(
				await f.devices[i].wallet.chain.isAnchorUnspent(
					separate.oldOutpoint,
					separate.result.transaction.txOut[0].pkScript
				)
			);
			await assert.rejects(plans[i].authorize(consents));
		}
	});

	it('rejects a peer substitution of this wallet input, recipient, or unit authorization', async () => {
		const f = await fixture(opened, 'units out');
		const raw = await f.propose();
		for (const change of [
			(p: Proposal) => {
				p.inputs[0].vout++;
			},
			(p: Proposal) => {
				p.outputs.find((o) => o.role === 'withdrawal')!.script = hex(pub(15));
			},
			(p: Proposal) => {
				p.deltas[0].delta = '-51';
			}
		]) {
			const altered = unpack<Proposal>(raw[1]);
			change(altered);
			await assert.rejects(
				f.pair[1].prepareSplice(
					f.ctx[1],
					[raw[0], pack(altered)],
					bitcoin,
					layout
				)
			);
		}
		assert.deepEqual(await f.propose(), raw);
		assert.deepEqual(f.devices.map(savedOpening), f.original);
	});
	it('checks the active parent again before either device releases a virtual input signature', async () => {
		const f = await fixture(opened, 'Bitcoin only');
		const p = await f.prepare(await f.propose());
		const consents = paired(await Promise.all(p.map((x) => x.consent())));
		for (const i of [0, 1]) {
			f.condition[i].active = false;
			await assert.rejects(p[i].authorize(consents));
			f.condition[i].active = true;
			const sig = await p[i].authorize(consents);
			f.condition[i].active = false;
			await assert.rejects(p[i].authorize(consents));
			assert(sig.length > 0);
		}
	});
	it('requires the fresh-generation local opening record even when the current engine view and splice request both report generation four', async () => {
		const f = await fixture(opened, 'Bitcoin only', 4);
		for (const i of [0, 1]) {
			const d = f.devices[i];
			d.store.transaction((tx) => {
				const k = 'dual-opening/v1/local/' + opened.attempt;
				const old = JSON.parse(tx.get(k)!);
				delete old.walletGeneration;
				tx.put(k, JSON.stringify(old));
			});
			await assert.rejects(f.pair[i].proposeSplice(f.ctx[i]));
		}
	});
});
