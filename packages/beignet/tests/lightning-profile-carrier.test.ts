import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { encoding, type lightning } from 'ts-tap';
// As the HC recovery tests: the world's proofs are the source tree's.
import { asset, proof, tapgarden } from '../../../src';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	hex,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import type {
	UpdateChange,
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import {
	profileChannelView,
	type AssetProfileChannelView
} from '../src/lightning-profile-view';
import {
	engineClaims,
	mine,
	payoutRows,
	sponsoredClaim,
	type HtlcWorld
} from './lightning-dual-htlc-recovery-fixture';
import { view } from './lightning-dual-update-fixture';
import {
	buildRound,
	exerciseUpdate,
	openUpdateWorld,
	PAYMENTS_OPT_IN,
	runRound,
	type UpdateWorld,
	type UpdateWorldState
} from './lightning-dual-update-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the generation 5 world.
initEccLib(ecc);

const TEXT = 'Asset output cannot pay the agreed recovery fee and dust';
/**
 * A round's terms on the private splice profile as the engine gives them:
 * both dust limits the dual opening's 354, at 1,000 sat/kw. The engine's
 * carrier is then 355 sat, below the 918 a claim of its own would take.
 */
const PROFILE: Partial<UpdateRound['terms']> = {
	commitmentFeeratePerKw: 1000,
	localDustLimitSatoshis: 354,
	remoteDustLimitSatoshis: 354
};
const CARRIER = 355;

/** Whether this engine runs the generation 5 world. */
const generation5 = (): boolean =>
	'buildTaprootToLocalOutput' in native.script &&
	'assetPayoutRevocationKey' in native.channel;
const preimage = (n: number): Buffer => Buffer.alloc(32, n);
/** An HTLC offered by side `by`, in side `me`'s terms, carrying `sats`. */
const htlc = (
	by: number,
	me: number,
	id: bigint,
	allocations: UpdateHtlc['allocations'],
	sats: number,
	n: number
): UpdateHtlc => ({
	id,
	offeredBy: by === me ? 'local' : 'peer',
	amountMsat: BigInt(sats) * 1000n,
	paymentHash: encoding.sha256(preimage(n)),
	cltvExpiry: 300 + n,
	allocations
});
/** A payment's add on the profile: its onion and its quote record. */
const paid = (h: UpdateHtlc, n: number): UpdateChange => ({
	kind: 'add',
	htlc: h,
	onion: Buffer.alloc(1366, n),
	hostRecord: Buffer.alloc(32, n)
});
/** A version 1 add, which only a peer without the payments pair sends. */
const plain = (h: UpdateHtlc): UpdateChange => ({ kind: 'add', htlc: h });
/** Side `i`'s wallet over the world's store, its policy holding `optIn`. */
const walletOf = (
	world: UpdateWorld,
	i: number,
	optIn: Partial<DualFundingPolicy>
): DualFundingWallet =>
	new DualFundingWallet(
		world.devices[i].wallet,
		world.devices[i].store,
		{
			...optIn,
			contribution: (): undefined => undefined,
			selectContribution: async (): Promise<never> => {
				throw Error('Unexpected opening');
			}
		},
		{
			fetchProvenance: async (): Promise<never> => {
				throw Error('Unexpected external history');
			}
		}
	);
/** Every row of a store, to show a check left it as it was. */
const dump = (store: lightning.LightningStore): string =>
	JSON.stringify(
		store.transaction((tx): [string, unknown][] =>
			tx.keys('').map((k): [string, unknown] => [k, tx.get(k)])
		)
	);
/** Units by issuance name, zeros left out, from `to` less `from`. */
const moved = (
	names: Map<string, string>,
	from: AssetProfileChannelView['free'],
	to: AssetProfileChannelView['free']
): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const row of to) {
		const was =
			from.find((f): boolean => f.assetId.equals(row.assetId))?.units ?? 0n;
		if (row.units !== was)
			out[names.get(hex(row.assetId))!] = String(row.units - was);
	}
	return out;
};

describe("a profile HTLC at the engine's carrier (H1b v1.2)", function () {
	this.timeout(240000);
	let world: UpdateWorld | undefined;
	/** Each side's wallet with the payments opt-in, and with recovery alone. */
	let opted: DualFundingWallet[] = [];
	let recoveryOnly: DualFundingWallet[] = [];
	before(async (): Promise<void> => {
		// T1 and T4 read this world's stores; each case skips without it.
		if (!generation5()) return;
		world = await openUpdateWorld(false, 5);
		opted = [0, 1].map((i): DualFundingWallet =>
			walletOf(world!, i, PAYMENTS_OPT_IN)
		);
		recoveryOnly = [0, 1].map((i): DualFundingWallet =>
			walletOf(world!, i, { assetSpliceRecovery: true })
		);
	});
	after((): void => {
		for (const w of [...(world?.wallets ?? []), ...opted, ...recoveryOnly])
			w.close();
	});
	/**
	 * Side `i`'s first round of a payment over the profile: side 1 adds 20
	 * units of the second issuance at `sats`, in the profile's terms.
	 */
	const first = (
		i: number,
		options: {
			sats?: number;
			add?: typeof paid | typeof plain;
			terms?: Partial<UpdateRound['terms']>;
		} = {}
	): UpdateRound => {
		const { sats = CARRIER, add = paid, terms } = options;
		const h = htlc(
			1,
			i,
			0n,
			[{ assetId: hex(world!.opened.idB), units: 20n }],
			sats,
			1
		);
		return buildRound(world!, i, {
			state: 1,
			digest: Buffer.alloc(32, 91),
			changes: [add(h, 1)],
			htlcs: [h],
			walletGeneration: 5,
			terms: { ...PROFILE, ...terms }
		});
	};

	it("T1: the profile's round, its HTLC output holding only the engine's carrier, passes checkAssetUpdate on both opted-in sides, which write nothing", function () {
		if (!world) return this.skip();
		for (const i of [0, 1]) {
			const round = first(i);
			for (const side of ['local', 'remote'] as const)
				assert.deepEqual(
					round.members[0][side].htlcOutputs.map(
						(o): number => round.members[0][side].tx.outs[o.outputIndex].value
					),
					[CARRIER]
				);
			const kept = dump(world!.devices[i].store);
			assert.equal(opted[i].checkAssetUpdate(round), undefined, `side ${i}`);
			assert.equal(dump(world!.devices[i].store), kept, `side ${i} wrote`);
		}
	});

	it("T2: three rounds of the profile through every member of both opted-in hosts: the wallet's add, the primary's add with the first carried, both fulfilled; each side's profileChannel free and peer move by the units", async function () {
		if (!generation5()) return this.skip();
		const w = await openUpdateWorld(false, 5, PAYMENTS_OPT_IN);
		try {
			const channelId = Buffer.from(w.opened.attempt, 'hex');
			const a = hex(w.opened.idA),
				b = hex(w.opened.idB);
			const names = new Map([
				[a, 'a'],
				[b, 'b']
			]);
			const views = (): AssetProfileChannelView[] =>
				[0, 1].map((i): AssetProfileChannelView =>
					profileChannelView(w.devices[i].store, channelId, [])!
				);
			// Side 1 pays side 0 20 of b, side 0 pays side 1 30 of a.
			const pay = (i: number): UpdateHtlc =>
				htlc(1, i, 0n, [{ assetId: b, units: 20n }], CARRIER, 1);
			const back = (i: number): UpdateHtlc =>
				htlc(0, i, 0n, [{ assetId: a, units: 30n }], CARRIER, 2);
			const fulfil = (h: UpdateHtlc, n: number): UpdateChange => ({
				kind: 'fulfill',
				offeredBy: h.offeredBy,
				id: h.id,
				preimage: preimage(n)
			});
			const rounds = [
				{
					changes: (i: number): UpdateChange[] => [paid(pay(i), 1)],
					htlcs: (i: number): UpdateHtlc[] => [pay(i)],
					// By side: free, then peer.
					moves: [
						[{}, { b: '-20' }],
						[{ b: '-20' }, {}]
					]
				},
				{
					// The wallet's HTLC is carried, added by no change of this round.
					changes: (i: number): UpdateChange[] => [paid(back(i), 2)],
					htlcs: (i: number): UpdateHtlc[] => [pay(i), back(i)],
					moves: [
						[{ a: '-30' }, {}],
						[{}, { a: '-30' }]
					]
				},
				{
					changes: (i: number): UpdateChange[] => [
						fulfil(pay(i), 1),
						fulfil(back(i), 2)
					],
					htlcs: (): UpdateHtlc[] => [],
					moves: [
						[{ b: '20' }, { a: '30' }],
						[{ a: '30' }, { b: '20' }]
					]
				}
			];
			let before = views();
			for (const [n, round] of rounds.entries()) {
				await runRound(w, {
					state: n + 1,
					digest: Buffer.alloc(32, 91 + n),
					priorDigest: n ? Buffer.alloc(32, 90 + n) : undefined,
					changes: round.changes,
					htlcs: round.htlcs,
					walletGeneration: 5,
					terms: PROFILE
				});
				const after = views();
				for (const i of [0, 1]) {
					assert.equal(after[i].head?.stateNumber, BigInt(n + 1));
					assert.deepEqual(
						[
							moved(names, before[i].free, after[i].free),
							moved(names, before[i].peer, after[i].peer)
						],
						round.moves[i],
						`round ${n + 1} side ${i}`
					);
				}
				before = after;
			}
		} finally {
			for (const wallet of w.wallets) wallet.close();
		}
	});

	it("T3: a live splice with a profile HTLC of 355 sat pending, through the world's state 4 with opted-in wallets", async function () {
		let checked = 0;
		await exerciseUpdate.call(
			this as unknown as Mocha.Context,
			false,
			undefined,
			undefined,
			{
				version2: true,
				profile: { carrierMsat: BigInt(CARRIER) * 1000n, terms: PROFILE },
				beforeMembers: (state: UpdateWorldState): void => {
					// Every round is in the profile's shape: its HTLC outputs
					// hold the carrier alone, at the profile's rate.
					for (const r of state.rounds) {
						assert.equal(r.terms.commitmentFeeratePerKw, 1000);
						for (const side of ['local', 'remote'] as const) {
							const v = r.members[0][side];
							for (const o of v.htlcOutputs)
								assert.equal(v.tx.outs[o.outputIndex].value, CARRIER);
							checked += v.htlcOutputs.length;
						}
					}
				}
			}
		);
		// States 1 to 3 hold three, one and two HTLC outputs, on two
		// holders of two sides; state 3's two stay pending across the splice.
		assert.equal(checked, 24);
	});

	it("T4: still refused with the same text: hosts with neither option or recovery alone, a version 1 add at the carrier, balance outputs short of their own claim, an HTLC below P2TR dust; r-open's shape passes either way", function () {
		if (!world) return this.skip();
		const results: Record<string, string> = {};
		const run = (label: string, check: () => void): void => {
			try {
				check();
				results[label] = 'pass';
			} catch (error) {
				results[label] = (error as Error).message;
			}
		};
		const want: Record<string, string> = {};
		for (const i of [0, 1]) {
			const round = first(i);
			run(`side ${i}: no opt-in`, (): void =>
				world!.wallets[i].checkAssetUpdate(round)
			);
			want[`side ${i}: no opt-in`] = TEXT;
			run(`side ${i}: recovery alone`, (): void =>
				recoveryOnly[i].checkAssetUpdate(round)
			);
			want[`side ${i}: recovery alone`] = TEXT;
			run(`side ${i}: a version 1 add at the carrier`, (): void =>
				opted[i].checkAssetUpdate(first(i, { add: plain }))
			);
			want[`side ${i}: a version 1 add at the carrier`] = TEXT;
			const logical = round.members[0].local.htlcs as UpdateHtlc[];
			const short = {
				...round,
				members: [
					{
						...round.members[0],
						local: view(i, i, 1, world!.tx, logical, 900),
						remote: view(i, 1 - i, 1, world!.tx, logical, 900)
					}
				]
			};
			run(`side ${i}: balance outputs of 900 sat`, (): void =>
				opted[i].checkAssetUpdate(short)
			);
			want[`side ${i}: balance outputs of 900 sat`] = TEXT;
			run(`side ${i}: an HTLC of 320 sat under a dust limit of 300`, (): void =>
				opted[i].checkAssetUpdate(
					first(i, {
						sats: 320,
						terms: { localDustLimitSatoshis: 300, remoteDustLimitSatoshis: 300 }
					})
				)
			);
			want[`side ${i}: an HTLC of 320 sat under a dust limit of 300`] = TEXT;
			// The bound is P2TR dust exactly: 329 sat is refused, 330 passes.
			for (const [sats, outcome] of [
				[329, TEXT],
				[330, 'pass']
			] as const) {
				const label = `side ${i}: an HTLC of ${sats} sat under a dust limit of 300`;
				run(label, (): void =>
					opted[i].checkAssetUpdate(
						first(i, {
							sats,
							terms: {
								localDustLimitSatoshis: 300,
								remoteDustLimitSatoshis: 300
							}
						})
					)
				);
				want[label] = outcome;
			}
			// r-open's shape: a version 1 add that pays its own claim.
			for (const [host, wallet] of [
				['no opt-in', world!.wallets[i]],
				['recovery alone', recoveryOnly[i]],
				['opted in', opted[i]]
			] as const) {
				const label = `side ${i}: r-open's version 1 add at 4,000 sat, ${host}`;
				run(label, (): void =>
					wallet.checkAssetUpdate(first(i, { sats: 4000, add: plain }))
				);
				want[label] = 'pass';
			}
		}
		assert.deepEqual(results, want);
	});

	it('T6: the opt-in is read once: a wallet built without it stays strict when its policy is changed later, and one built with it stays relaxed', function () {
		if (!world) return this.skip();
		for (const i of [0, 1]) {
			const round = first(i);
			// The wallet keeps the very policy object, so a later change to it
			// reaches the wallet unless the flag was read at construction.
			const kept = (optIn: boolean): [DualFundingWallet, DualFundingPolicy] => {
				const policy = {
					assetSplicePayments: optIn,
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('Unexpected opening');
					}
				} as DualFundingPolicy;
				return [
					new DualFundingWallet(
						world!.devices[i].wallet,
						world!.devices[i].store,
						policy,
						{
							fetchProvenance: async (): Promise<never> => {
								throw Error('Unexpected external history');
							}
						}
					),
					policy
				];
			};
			const [strict, later] = kept(false);
			later.assetSplicePayments = true;
			assert.throws((): void => strict.checkAssetUpdate(round), {
				message: TEXT
			});
			const [relaxed, earlier] = kept(true);
			earlier.assetSplicePayments = false;
			assert.equal(relaxed.checkAssetUpdate(round), undefined, `side ${i}`);
		}
	});

	it("T5: the host builds the coin-paid delayed claim of a 355 sat carrier: the carrier whole in output 0 with the units, the coin and change as given, and the engine's signer takes it", async function () {
		if (!generation5()) return this.skip();
		const done =
			'T5: the claim is checked; the world stops before its plain claim';
		let checked = false;
		const run = exerciseUpdate.call(
			this as unknown as Mocha.Context,
			false,
			0,
			async (w: HtlcWorld): Promise<void> => {
				const carrier = w.child.outs[w.pairedIndex];
				assert.equal(carrier.value, CARRIER);
				const claim = sponsoredClaim(w, 40, 5000);
				const payout = (await w.service.recoverHtlc(claim.ctx))!;
				assert.equal(payout.ins.length, 2);
				assert.equal(payout.outs.length, 2);
				assert.equal(payout.outs[0].value, CARRIER);
				assert.deepEqual(
					payout.outs[0].script.subarray(0, 2),
					Buffer.of(0x51, 32)
				);
				assert.deepEqual(payout.ins[1].hash, claim.coin.hash);
				assert.deepEqual(payout.outs[1].script, claim.change.script);
				assert.equal(payout.outs[1].value, claim.change.value);
				const { base } = payoutRows(w);
				const held = JSON.parse(
					w.store.transaction((t): string | undefined => t.get(base))!
				) as { transaction: string; files: string[] };
				assert.equal(held.transaction, payout.toHex());
				const files = held.files.map((f): proof.File =>
					proof.decodeFile(Buffer.from(f, 'base64'))
				);
				await mine(w, claim.sign(payout));
				await tapgarden.refreshChainInclusion(w.wallet.chain, { files }, 1);
				const v = await proof.verifyFile(
					files[0],
					w.opening.verification.context
				);
				assert.deepEqual(v.outPoint, { hash: payout.getHash(), index: 0 });
				assert.equal(v.asset.amount, 70n);
				assert.deepEqual(asset.assetId(v.asset), w.opening.idA);
				const engine = engineClaims();
				if (engine) {
					const template = new Transaction();
					template.version = 2;
					template.addInput(
						w.child.getHash(),
						w.pairedIndex,
						claim.ctx.transaction.ins[0].sequence
					);
					template.setWitness(0, [
						Buffer.alloc(64),
						w.keys.leaf.script,
						w.keys.controlBlock
					]);
					template.addOutput(Buffer.of(0x51), carrier.value);
					const signer = engine.bitcoin.assetHtlcSweepSigner(
						template,
						carrier,
						w.keys.delayed,
						w.keys.leaf,
						{
							inputs: [{ ...claim.coin, value: Number(claim.coin.value) }],
							change: claim.change
						}
					);
					assert.equal(signer.accepts(payout), true);
				}
				checked = true;
				throw Error(done);
			},
			{
				version2: true,
				profile: { carrierMsat: BigInt(CARRIER) * 1000n, terms: PROFILE }
			}
		);
		await assert.rejects(
			run,
			(error: Error): boolean => error.message === done
		);
		assert.equal(checked, true);
	});
});
