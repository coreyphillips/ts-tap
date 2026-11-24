import assert from 'node:assert/strict';
import { asset, proof, tapchannel, tapgarden } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	fundingFiles,
	hex,
	pack,
	point,
	unpack
} from '../src/lightning-dual-funding-data';
import { openingFixture } from './lightning-dual-splice-fixture';
import type { AssetOpenPair } from '../src/lightning-engine';

type Mode = 'units in' | 'units out' | 'Bitcoin only';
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

async function fixture(opened: Fixture, mode: Mode, marker: 4 | undefined = 4) {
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
			assert.equal(request.role, i === 0 ? 'initiator' : 'acceptor');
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
				const { files } = fundingFiles(a.fundingProofs);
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
