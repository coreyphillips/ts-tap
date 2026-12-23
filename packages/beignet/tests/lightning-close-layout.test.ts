import { expect } from 'chai';
import { createRequire } from 'module';
import path from 'path';
import { encoding, type tapgarden } from 'ts-tap';
import {
	ungroupedParent,
	type CloseParent as Funding
} from '../../../tests/unit/dual_close_fixture';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import {
	closeDustLimit,
	closeFee,
	closeLayout,
	closeOutputs,
	closePair,
	closeParent,
	closeProposal,
	type CloseOutputValue,
	type CloseProposal
} from '../src/lightning-close-layout';
import type { CloseKeys } from '../src/lightning-close-store';
import { hex, pack } from '../src/lightning-dual-funding-data';
import type {
	AssetOpenPair,
	IAssetCloseBitcoin,
	IAssetCloseDescription
} from '../src/lightning-engine';

/*
 * The cooperative close's pure half (#202 TC2): how a close pays out the
 * funding value, each branch and both sides of each threshold by table and
 * then against the engine's own check over a seeded sweep; the proposals;
 * and the parent turned to the close's roles.
 */

const form = (start: string, bytes: number, end = ''): Buffer =>
	Buffer.concat([
		Buffer.from(start, 'hex'),
		Buffer.alloc(bytes, 7),
		Buffer.from(end, 'hex')
	]);
const SCRIPTS = {
	p2wpkh: { script: form('0014', 20), dust: 294n },
	p2wsh: { script: form('0020', 32), dust: 330n },
	p2sh: { script: form('a914', 20, '87'), dust: 540n },
	p2pkh: { script: form('76a914', 20, '88ac'), dust: 546n },
	p2tr: { script: form('5120', 32), dust: 354n }
} as const;
type Form = keyof typeof SCRIPTS;
const FORMS = Object.keys(SCRIPTS) as Form[];
const POOR = "The channel's opener cannot pay for this close at this feerate";
const PLACE = "This close cannot place the opener's remaining satoshis";

/** One side by its script form, holding units or none, and its satoshis. */
interface Case {
	holds: [boolean, boolean];
	forms: [Form, Form];
	balances: [bigint, bigint];
	split?: bigint;
	rate?: number;
}
const factsOf = (c: Case): Parameters<typeof closeOutputs>[1] => ({
	balances: c.balances,
	fundingSats: c.balances[0] + c.balances[1] + (c.split ?? 0n),
	scripts: [SCRIPTS[c.forms[0]].script, SCRIPTS[c.forms[1]].script],
	feeratePerKw: c.rate ?? 1000
});
const run = (c: Case): string[] | string => {
	try {
		return closeOutputs(c.holds, factsOf(c)).map(
			(o) => `${o.owner} ${o.kind} ${o.value}`
		);
	} catch (error) {
		return (error as Error).message;
	}
};
/** The fee of `assets` asset outputs and these bitcoin outputs, by hand. */
const feeOf = (assets: number, plain: Form[], rate = 1000): bigint => {
	let weight = 272 + 172 * assets;
	for (const f of plain) weight += 36 + 4 * SCRIPTS[f].script.length;
	const wanted = (BigInt(weight) * BigInt(rate) + 999n) / 1000n;
	const relay = BigInt(Math.ceil(weight / 4));
	return wanted > relay ? wanted : relay;
};

describe('the outputs of a cooperative close (#202 TC2)', function () {
	this.timeout(120000);

	describe('S1: the satoshis, by table', () => {
		it('the fee is the rate over the weight, rounded up, and never under 1 sat per vbyte', () => {
			// 272 and 172 for each 34-byte script: 616 of weight, 154 vbytes.
			expect(closeFee([34, 34], 1000)).to.equal(616n);
			expect(closeFee([34, 34], 1001)).to.equal(617n);
			expect(closeFee([34, 34], 253)).to.equal(156n);
			expect(closeFee([34, 34], 250)).to.equal(154n);
			expect(closeFee([34, 34], 1)).to.equal(154n);
			// 272, 172 and 128 for a 23-byte script: 572 of weight.
			expect(closeFee([34, 23], 100000)).to.equal(57200n);
			// A 25-byte script's 136 leaves 580, and a 22-byte one's 124, 568.
			expect(closeFee([34, 25], 1)).to.equal(145n);
			expect(closeFee([34, 22], 1)).to.equal(142n);
		});

		it('the smallest bitcoin output of each script form', () => {
			for (const f of FORMS)
				expect(closeDustLimit(SCRIPTS[f].script), f).to.equal(SCRIPTS[f].dust);
		});

		for (const f of FORMS) {
			const { dust } = SCRIPTS[f];
			it(`the acceptor's exact balance, its script ${f}`, () => {
				const O = 100000n;
				const at = (units: boolean, balance: bigint): string[] | string =>
					run({
						holds: [true, units],
						forms: ['p2wpkh', f],
						balances: [O, balance]
					});
				// No units: its balance in bitcoin, or nothing at all under dust.
				expect(at(false, dust)).to.deep.equal([
					'initiator asset 330',
					`initiator bitcoin ${O - 330n - feeOf(1, ['p2wpkh', f])}`,
					`acceptor bitcoin ${dust}`
				]);
				for (const low of [dust - 1n, 0n]) {
					// The dropped dust pays toward the opener's fee.
					const spare = feeOf(1, ['p2wpkh']) - low;
					expect(at(false, low)).to.deep.equal([
						'initiator asset 330',
						`initiator bitcoin ${O - 330n - (spare > 0n ? spare : 0n)}`
					]);
				}
				// Units: the opener lifts it to 330 and pays the lift.
				for (const low of [0n, 1n, 329n])
					expect(at(true, low)).to.deep.equal([
						'initiator asset 330',
						'acceptor asset 330',
						`initiator bitcoin ${O - 330n - (330n - low) - feeOf(2, ['p2wpkh'])}`
					]);
				for (const whole of [330n, 331n, 330n + dust - 1n])
					expect(at(true, whole)).to.deep.equal([
						'initiator asset 330',
						`acceptor asset ${whole}`,
						`initiator bitcoin ${O - 330n - feeOf(2, ['p2wpkh'])}`
					]);
				expect(at(true, 330n + dust)).to.deep.equal([
					'initiator asset 330',
					'acceptor asset 330',
					`initiator bitcoin ${O - 330n - feeOf(2, ['p2wpkh', f])}`,
					`acceptor bitcoin ${dust}`
				]);
			});

			it(`the opener's share, its script ${f}`, () => {
				const B = 5000n;
				const at = (units: boolean, balance: bigint): string[] | string =>
					run({
						holds: [units, true],
						forms: [f, 'p2wsh'],
						balances: [balance, B]
					});
				const theirs = ['acceptor asset 330', 'acceptor bitcoin 4670'];
				const [a, b] = theirs;
				// Units: 330 beside them and the rest in bitcoin, until it is dust.
				const both = feeOf(2, [f, 'p2wsh']);
				expect(at(true, both + 330n + dust)).to.deep.equal([
					'initiator asset 330',
					a,
					`initiator bitcoin ${dust}`,
					b
				]);
				const one = feeOf(2, ['p2wsh']);
				expect(at(true, both + 330n + dust - 1n)).to.deep.equal([
					`initiator asset ${both + 330n + dust - 1n - one}`,
					a,
					b
				]);
				expect(at(true, one + 330n)).to.deep.equal([
					'initiator asset 330',
					a,
					b
				]);
				expect(at(true, one + 329n)).to.equal(POOR);
				expect(at(true, 0n)).to.equal(POOR);
				// No units: bitcoin, or no output and the rest to the fee.
				const plain = feeOf(1, [f, 'p2wsh']);
				expect(at(false, plain + dust)).to.deep.equal([
					a,
					`initiator bitcoin ${dust}`,
					b
				]);
				expect(at(false, plain + dust - 1n)).to.deep.equal([a, b]);
				const none = feeOf(1, ['p2wsh']);
				expect(at(false, none)).to.deep.equal([a, b]);
				expect(at(false, none - 1n)).to.equal(POOR);
			});
		}

		it('a satoshi split between the balances pays toward the fee, and is never the opener balance over again', () => {
			const least = feeOf(2, ['p2wsh']);
			const c: Case = {
				holds: [true, true],
				forms: ['p2wpkh', 'p2wsh'],
				balances: [least + 329n, 5000n]
			};
			expect(run(c)).to.equal(POOR);
			expect(run({ ...c, split: 1n })).to.deep.equal([
				'initiator asset 330',
				'acceptor asset 330',
				'acceptor bitcoin 4670'
			]);
			// Dropped dust above the whole fee: the opener keeps its balance,
			// and what is over goes to the fee.
			expect(
				run({
					holds: [true, false],
					forms: ['p2wpkh', 'p2pkh'],
					balances: [20000n, 545n],
					split: 1n,
					rate: 253
				})
			).to.deep.equal(['initiator asset 330', 'initiator bitcoin 19670']);
		});

		it('an opener with no units whose rest fits neither an output nor the fee is refused, one satoshi over the allowance', () => {
			const least = feeOf(1, ['p2wsh'], 100000);
			const at = (over: bigint): string[] | string =>
				run({
					holds: [false, true],
					forms: ['p2tr', 'p2wsh'],
					balances: [least + over, 5000n],
					rate: 100000
				});
			const paid = ['acceptor asset 330', 'acceptor bitcoin 4670'];
			expect(at(1092n)).to.deep.equal(paid);
			expect(at(1093n)).to.equal(PLACE);
			// From here it affords an output of its own.
			const dear = feeOf(1, ['p2tr', 'p2wsh'], 100000) - least;
			expect(at(dear + 353n)).to.equal(PLACE);
			expect(at(dear + 354n)).to.deep.equal([
				paid[0],
				'initiator bitcoin 354',
				paid[1]
			]);
		});
	});

	describe("S2: against the engine's own check", () => {
		interface EngineClose {
			checkAssetCloseDescription(
				d: IAssetCloseDescription,
				bitcoin: IAssetCloseBitcoin
			): void;
			isDustOutput(script: Buffer, value: bigint): boolean;
			minRelayFeeForWeight(weight: number): bigint;
		}
		let engine: EngineClose;
		before(function () {
			try {
				const load = createRequire(__filename);
				const lib = path.dirname(load.resolve('beignet/lightning'));
				engine = {
					...(load(
						path.join(lib, 'channel/asset-close-agreement.js')
					) as EngineClose),
					...(load(path.join(lib, 'chain/closing.js')) as EngineClose)
				};
			} catch {
				// An engine before the asset close.
				this.skip();
			}
		});

		it('the dust limits and the relay minimum are the engine exactly', () => {
			for (const f of FORMS) {
				const { script, dust } = SCRIPTS[f];
				expect(closeDustLimit(script), f).to.equal(dust);
				expect(engine.isDustOutput(script, dust), f).to.equal(false);
				expect(engine.isDustOutput(script, dust - 1n), f).to.equal(true);
			}
			for (let length = 22; length <= 34; length++)
				expect(closeFee([34, length], 1), String(length)).to.equal(
					engine.minRelayFeeForWeight(272 + 172 + 4 * (9 + length))
				);
		});

		const ID = 'aa'.repeat(32);
		/** The engine's verdict on `outputs`: its refusal, or undefined. */
		const verdict = (
			c: Case,
			outputs: readonly CloseOutputValue[]
		): string | undefined => {
			const facts = factsOf(c);
			const units = { initiator: 5n, acceptor: 7n };
			try {
				engine.checkAssetCloseDescription(
					{
						outputs: outputs.map((o) => ({
							owner: o.owner,
							kind: o.kind,
							valueSats: o.value,
							descriptorHash:
								o.kind === 'bitcoin'
									? encoding.sha256(
											facts.scripts[o.owner === 'initiator' ? 0 : 1]
										)
									: Buffer.alloc(32),
							units:
								o.kind === 'asset'
									? [{ assetId: ID, units: units[o.owner] }]
									: []
						})),
						parentUnits: [
							{
								assetId: ID,
								initiator: c.holds[0] ? units.initiator : 0n,
								acceptor: c.holds[1] ? units.acceptor : 0n
							}
						]
					},
					{
						...facts,
						fundingKeys: [ID, ID].map(() => Buffer.alloc(33))
					} as unknown as IAssetCloseBitcoin
				);
				return undefined;
			} catch (error) {
				return (error as Error).message;
			}
		};
		/**
		 * Every layout with at most one asset output a side that the engine
		 * admits: each form the acceptor's balance can take, with and without a
		 * bitcoin output of the opener's, the opener's value solved for. `joined`
		 * marks an acceptor whose bitcoin would lie beside its units though it
		 * could have an output of its own.
		 */
		const admitted = (c: Case): { joined: boolean }[] => {
			const { balances, fundingSats } = factsOf(c);
			const [O, B] = balances;
			const dust = c.forms.map((f) => SCRIPTS[f].dust);
			const out = (
				owner: CloseOutputValue['owner'],
				kind: CloseOutputValue['kind'],
				value: bigint
			): CloseOutputValue => ({ owner, kind, value });
			const shapes: { joined: boolean; theirs: CloseOutputValue[] }[] = [];
			if (c.holds[1]) {
				const splits = B - 330n >= dust[1];
				shapes.push({
					joined: splits,
					theirs: [out('acceptor', 'asset', B < 330n ? 330n : B)]
				});
				if (splits)
					shapes.push({
						joined: false,
						theirs: [
							out('acceptor', 'asset', 330n),
							out('acceptor', 'bitcoin', B - 330n)
						]
					});
			} else
				shapes.push({
					joined: false,
					theirs: B >= dust[1] ? [out('acceptor', 'bitcoin', B)] : []
				});
			const found: { joined: boolean }[] = [];
			for (const { joined, theirs } of shapes)
				for (const plain of [false, true]) {
					const ours = [
						...(c.holds[0] ? [out('initiator', 'asset', 330n)] : []),
						...(plain ? [out('initiator', 'bitcoin', dust[0])] : [])
					];
					const all = [...ours, ...theirs];
					if (!all.length) continue;
					const assets = all.filter((o) => o.kind === 'asset').length;
					const forms = all
						.filter((o) => o.kind === 'bitcoin')
						.map((o) => c.forms[o.owner === 'initiator' ? 0 : 1]);
					const paid = theirs.reduce((n, o) => n + o.value, 0n);
					let most = fundingSats - paid - feeOf(assets, forms, c.rate);
					if (most > O) most = O;
					const spare = most - ours.reduce((n, o) => n + o.value, 0n);
					if (spare < 0n) continue;
					if (ours.length) ours[ours.length - 1].value += spare;
					if (!verdict(c, all)) found.push({ joined });
				}
			return found;
		};

		it('over a seeded sweep every answer passes, and every refusal has no other layout but the one named exception', () => {
			let seed = 1;
			const next = (n: number): number => {
				seed = (seed * 1103515245 + 12345) % 2147483648;
				return Math.floor(seed / 65536) % n;
			};
			const pick = <V>(values: readonly V[]): V => values[next(values.length)];
			const near = [
				0n,
				1n,
				293n,
				294n,
				329n,
				330n,
				331n,
				353n,
				354n,
				539n
			].concat(
				[540n, 545n, 546n, 623n, 624n, 659n, 660n, 683n, 684n, 869n, 870n],
				[875n, 876n, 877n, 5000n]
			);
			const count = {
				passed: 0,
				poor: 0,
				place: 0,
				poorJoined: 0,
				placeJoined: 0
			};
			for (let n = 0; n < 150000; n++) {
				const holds = pick([
					[true, true],
					[true, false],
					[false, true]
				] as [boolean, boolean][]);
				const forms: [Form, Form] = [pick(FORMS), pick(FORMS)];
				const rate = pick([
					253, 254, 1000, 1001, 2500, 5000, 12345, 50000, 1e5
				]);
				const B = next(8) ? pick(near) : BigInt(next(30000));
				// The opener around what one of the layouts costs.
				const base = feeOf(
					1 + next(2),
					forms.filter(() => next(2)),
					rate
				);
				let O = next(12)
					? base + BigInt(next(2600) - 900)
					: BigInt(next(200000));
				if (O < 0n) O = 0n;
				const c: Case = {
					holds,
					forms,
					balances: [O, B],
					split: BigInt(next(2)),
					rate
				};
				const name = JSON.stringify(c, (_k, v: unknown) =>
					typeof v === 'bigint' ? String(v) : v
				);
				let outputs: CloseOutputValue[] | undefined;
				let refusal = '';
				try {
					outputs = closeOutputs(holds, factsOf(c));
				} catch (error) {
					refusal = (error as Error).message;
				}
				if (outputs) {
					const refused = verdict(c, outputs);
					if (refused) expect.fail(`${name}: ${refused}`);
					count.passed++;
					continue;
				}
				if (refusal !== POOR && refusal !== PLACE)
					expect.fail(`${name}: ${refusal}`);
				const end = refusal === POOR ? 'poor' : 'place';
				const others = admitted(c);
				if (!others.length) count[end]++;
				// The exception, met with either refusal: only an acceptor whose
				// bitcoin lay beside its units would leave the opener enough.
				else if (others.every((o) => o.joined)) count[`${end}Joined`]++;
				else expect.fail(`${name}: ${refusal}, though the engine admits one`);
			}
			// The sweep reaches each end, the exception among them.
			for (const [end, n] of Object.entries(count))
				expect(n, end).to.be.greaterThan(20);
		});
	});

	describe('the parent, turned to the close roles', () => {
		type Origin = Parameters<typeof closeParent>[0];
		let funding: Funding;
		before(async () => {
			funding = await ungroupedParent();
		});
		const ids = [Buffer.alloc(32, 9), Buffer.alloc(32, 3), Buffer.alloc(32, 5)];
		const originOf = (
			localOwner: 'initiator' | 'acceptor',
			rows: [Buffer, bigint, bigint, bigint?][]
		): Origin =>
			({
				localOwner,
				localJointKey: { pubKey: hex(pub(1)), family: 212, index: 0 },
				parent: {
					oldOutpoint: funding.outpoint,
					oldFundingRoot: Buffer.alloc(32, 2),
					initiatorKey: pub(1).subarray(1),
					acceptorKey: pub(2).subarray(1),
					histories: funding.histories,
					balances: rows.map(([assetId, initiator, acceptor, encumbered]) => ({
						assetId,
						initiator,
						acceptor,
						encumbered: encumbered ?? 0n,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					}))
				}
			}) as unknown as Origin;
		const shown = (
			origin: Origin,
			owner: 'initiator' | 'acceptor'
		): unknown[] => {
			let p: ReturnType<typeof closeParent>;
			try {
				p = closeParent(origin, owner);
			} catch (error) {
				return [(error as Error).message];
			}
			return [
				hex(p.initiatorKey),
				hex(p.acceptorKey),
				...p.units.map((u) => [u.assetId[0], u.initiator, u.acceptor])
			];
		};
		const [one, two] = [1, 2].map((n) => hex(pub(n).subarray(1)));

		it("keeps the parent's roles where they are the close's, and swaps the keys and every balance together where they are not", () => {
			const rows: [Buffer, bigint, bigint][] = [
				[ids[0], 7n, 0n],
				[ids[1], 2n, 5n]
			];
			for (const side of ['initiator', 'acceptor'] as const)
				expect(shown(originOf(side, rows), side), side).to.deep.equal([
					one,
					two,
					[3, 2n, 5n],
					[9, 7n, 0n]
				]);
			expect(shown(originOf('initiator', rows), 'acceptor')).to.deep.equal([
				two,
				one,
				[3, 5n, 2n],
				[9, 0n, 7n]
			]);
			expect(shown(originOf('acceptor', rows), 'initiator')).to.deep.equal([
				two,
				one,
				[3, 5n, 2n],
				[9, 0n, 7n]
			]);
		});

		it('C7, C8: leaves an issuance of no units out, and gives one order whatever the ledger had', () => {
			const rows: [Buffer, bigint, bigint][] = [
				[ids[0], 7n, 0n],
				[ids[1], 0n, 0n],
				[ids[2], 0n, 1n]
			];
			const want = [one, two, [5, 0n, 1n], [9, 7n, 0n]];
			expect(shown(originOf('initiator', rows), 'initiator')).to.deep.equal(
				want
			);
			expect(
				shown(originOf('initiator', rows.reverse()), 'initiator')
			).to.deep.equal(want);
		});

		it('F2: units in a payment refuse', () => {
			expect(
				shown(
					originOf('initiator', [
						[ids[0], 7n, 0n],
						[ids[1], 1n, 1n, 1n]
					]),
					'initiator'
				)
			).to.deep.equal([
				'This channel has units in a payment and cannot close yet'
			]);
		});
	});

	it('each output is described by a hash of its own form, which both hosts must share', () => {
		const [one, two] = [Buffer.alloc(32, 1), Buffer.alloc(32, 2)];
		const proposal = (
			n: number,
			owner: CloseProposal['owner']
		): CloseProposal => ({
			version: 1,
			channelId: 'c1'.repeat(32),
			attempt: 'a1'.repeat(32),
			owner,
			consentKey: hex(pub(n).subarray(1)),
			anchorKey: hex(pub(n + 1)),
			scriptKey: '02' + hex(pub(n + 2).subarray(1))
		});
		const pair = [proposal(31, 'initiator'), proposal(41, 'acceptor')] as const;
		const c: Case = {
			holds: [true, true],
			forms: ['p2wpkh', 'p2wsh'],
			balances: [20000n, 5000n]
		};
		const { description } = closeLayout(
			{
				units: [
					{ assetId: one, initiator: 7n, acceptor: 0n },
					{ assetId: two, initiator: 2n, acceptor: 5n }
				]
			} as unknown as Parameters<typeof closeLayout>[0],
			[pair[0], pair[1]],
			factsOf(c) as IAssetCloseBitcoin
		);
		const asset = (n: 0 | 1, amounts: string): string =>
			hex(
				encoding.taggedHash(
					'TaprootAssets/Close/Output/v1',
					Buffer.from(
						`["withdrawal","${pair[n].anchorKey}","${pair[n].scriptKey}",${amounts}]`
					)
				)
			);
		const [a, b] = [hex(one), hex(two)];
		expect(
			description.outputs.map((o) => [o.owner, o.kind, hex(o.descriptorHash)])
		).to.deep.equal([
			['initiator', 'asset', asset(0, `[["${a}","7"],["${b}","2"]]`)],
			['acceptor', 'asset', asset(1, `[["${b}","5"]]`)],
			['initiator', 'bitcoin', hex(encoding.sha256(SCRIPTS.p2wpkh.script))],
			['acceptor', 'bitcoin', hex(encoding.sha256(SCRIPTS.p2wsh.script))]
		]);
	});

	describe('P1: the proposals', () => {
		const record = (n: number): tapgarden.KeyRecord => ({
			pubKey: hex(pub(n)),
			family: 212,
			index: n
		});
		const keysOf = (n: number): CloseKeys => ({
			version: 1,
			peer: hex(pub(22)),
			consent: record(n),
			anchor: record(n + 1),
			script: record(n + 2)
		});
		const at = { channelId: 'c1'.repeat(32), attempt: 'a1'.repeat(32) };
		const opener = keysOf(31),
			acceptor = keysOf(41);
		const raws = (): [Buffer, Buffer] => [
			closeProposal(at, 'initiator', opener),
			closeProposal(at, 'acceptor', acceptor)
		];
		const FORM = 'Unexpected asset close proposal';

		it('the seven fields in lowercase hex: the consent key x-only and tweaked, the anchor key raw, the script key even', () => {
			const p = JSON.parse(raws()[0].toString('utf8')) as Record<
				string,
				unknown
			>;
			const raw = (n: number): string => record(n).pubKey;
			expect(Object.keys(p)).to.deep.equal([
				'version',
				'channelId',
				'attempt',
				'owner',
				'consentKey',
				'anchorKey',
				'scriptKey'
			]);
			expect(p).to.include({ version: 1, ...at, owner: 'initiator' });
			expect(p.consentKey).to.match(/^[0-9a-f]{64}$/);
			expect(p.consentKey).to.not.equal(raw(31).slice(2));
			expect(p.anchorKey).to.equal(raw(32));
			expect(p.scriptKey).to.match(/^02[0-9a-f]{64}$/);
			expect(p.scriptKey).to.not.equal('02' + raw(33).slice(2));
			const pair = closePair(raws(), at, 'initiator', opener);
			expect(pair[0]).to.deep.equal(p);
			expect(closePair(raws(), at, 'acceptor', acceptor)).to.deep.equal(pair);
		});

		it('a peer proposal of another channel, attempt, owner or version, with a key off the curve or out of form, with a field more or less, or not canonical is refused', () => {
			const good = JSON.parse(raws()[1].toString('utf8')) as Record<
				string,
				unknown
			>;
			const off = 'ff'.repeat(32);
			const hostile: Record<string, Record<string, unknown>> = {
				channel: { channelId: 'c2'.repeat(32) },
				attempt: { attempt: 'a2'.repeat(32) },
				owner: { owner: 'initiator' },
				version: { version: 2 },
				'consent off the curve': { consentKey: off },
				'anchor off the curve': { anchorKey: '02' + off },
				'script off the curve': { scriptKey: '02' + off },
				'an odd script key': {
					scriptKey: '03' + String(good.scriptKey).slice(2)
				},
				'a compressed consent key': { consentKey: '02' + good.consentKey },
				'uppercase hex': { anchorKey: String(good.anchorKey).toUpperCase() },
				'a missing key': { anchorKey: undefined },
				'an extra field': { note: 'x' }
			};
			for (const [name, change] of Object.entries(hostile))
				expect(
					() =>
						closePair(
							[raws()[0], pack({ ...good, ...change })],
							at,
							'initiator',
							opener
						),
					name
				).to.throw(FORM);
			const text = raws()[1].toString('utf8');
			for (const raw of ['', 'null', '[]', text + ' '])
				expect(
					() =>
						closePair([raws()[0], Buffer.from(raw)], at, 'initiator', opener),
					JSON.stringify(raw)
				).to.throw(FORM);
		});

		it("this side's own proposal is taken to the byte, and a peer's that repeats one of its keys is refused", () => {
			const other = keysOf(51);
			expect(() => closePair(raws(), at, 'initiator', other)).to.throw(
				"Asset close proposals differ from this side's own"
			);
			expect(() =>
				closePair(
					raws().slice(0, 1) as unknown as AssetOpenPair<Buffer>,
					at,
					'initiator',
					opener
				)
			).to.throw("Asset close proposals differ from this side's own");
			for (const key of ['consent', 'anchor', 'script'] as const)
				expect(
					() =>
						closePair(
							[
								raws()[0],
								closeProposal(at, 'acceptor', {
									...acceptor,
									[key]: opener[key]
								})
							],
							at,
							'initiator',
							opener
						),
					key
				).to.throw("The peer's asset close proposal repeats this side's key");
		});
	});
});
