import { expect } from 'chai';
import { createHash } from 'crypto';
import * as native from 'beignet/lightning';
import { proof, tapgarden, type TapError } from 'ts-tap';
import { TestKeys } from '../../../tests/unit/tapgarden_fixtures';
import { createAssetLightningHost, lightningStore } from '../src/lightning';
import {
	conversionProofsEstimate,
	conversionProofsFit,
	MAX_CONVERSION_PROOFS,
	PROOF_MARGIN,
	type ConversionLocalPlan,
	type ConversionProposal
} from '../src/lightning-conversion-propose';
import {
	CONVERSION_RESTART_REASON,
	DualConversionHost
} from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionLocalKey,
	conversionReleaseKey,
	conversionReservation,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import {
	hex,
	normalized,
	ownedScript,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type { AssetLightningWallet } from '../src/lightning-service';
import { CHANNEL, TXID } from './lightning-conversion-fixture';
import {
	bip86,
	coinOf,
	conversionWorld,
	type World,
	type WorldSide
} from './lightning-conversion-world';
import {
	engineStatesItsOwnContract,
	fakeBackend,
	fakeNode,
	fakeWallet,
	KEY,
	tick
} from './lightning-fakes';

/*
 * proposeConversion of #2151 T2a over fakes, on every engine: each side's
 * half of a verified conversion, the giver's units, coins and fee under
 * the attempt's tag inside the wallet lock, N1, and the first-attach step
 * that ends what a restart left.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	past: 'Asset conversion attempt is past its proposal',
	terms: 'Asset conversion terms differ from the verified terms',
	giver:
		'Asset conversion giver needs sparse signing, reservations and a taproot change address',
	tooFew: 'Asset conversion giver holds too few units to sell',
	reserved: 'Asset conversion giver units were reserved elsewhere',
	history: 'Asset conversion giver units differ from their history or key',
	native: 'Asset conversion giver coin is not a native witness coin',
	coin: 'Asset conversion giver coin differs from its transaction',
	carries: 'Asset conversion giver coin carries assets',
	large: "Asset conversion giver coin's transaction is too large",
	fund: 'Asset conversion giver cannot fund its coin, contribution and fee',
	budget: 'Asset conversion funding does not fit its fee budget',
	proofs: 'Asset conversion proofs would exceed the 4 MiB limit',
	ledger: "Asset conversion host ledger is not at the parent's state"
};

/** The code and text of a refusal, or 'answered'. */
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
	try {
		await call();
	} catch (error) {
		return `${(error as TapError).code ?? 'Error'} ${(error as Error).message.replace(/^ERR_[A-Z_]+: /, '')}`;
	}
	return 'answered';
};
const refused = (text: string): string => `${R} ${text}`;
const sha = (bytes: Buffer): string =>
	createHash('sha256').update(bytes).digest('hex');

/**
 * Section 3's weight, restated: the unsigned weight with every output a
 * 34-byte P2TR (the funding output among them), 2 for the marker and
 * flag, 66 for the shared input and each P2TR input, 108 for each P2WPKH.
 */
const weightOf = (inputs: ('p2tr' | 'p2wpkh')[], outputs: number): number => {
	const count = inputs.length + 1;
	const size = 4 + 1 + 41 * count + 1 + 43 * outputs + 4;
	return (
		4 * size +
		2 +
		66 +
		inputs.reduce((w, kind) => w + (kind === 'p2wpkh' ? 108 : 66), 0)
	);
};
const feeOf = (feerate: number, weight: number): bigint =>
	(BigInt(feerate) * BigInt(weight) + 999n) / 1000n;

/** The first `count` keys a fresh ring of `seed` derives, as the proposal derives them. */
const keysOf = async (
	seed: number,
	count: number
): Promise<tapgarden.KeyRecord[]> => {
	const ring = new TestKeys(Buffer.alloc(32, seed));
	const keys: tapgarden.KeyRecord[] = [];
	for (let i = 0; i < count; i++)
		keys.push(tapgarden.keyRecord(await ring.deriveNextKey(212)));
	return keys;
};
const anchorKey = (key: tapgarden.KeyRecord): string =>
	hex(tapgarden.keyFromRecord(key).pubKey);

const decoded = (raw: Buffer): ConversionProposal =>
	JSON.parse(raw.toString('utf8')) as ConversionProposal;
const localOf = (side: WorldSide, attempt: Buffer): ConversionLocalPlan => {
	const raw =
		side.conversionRows()[conversionLocalKey(attempt.toString('hex'))];
	return unpack<ConversionLocalPlan>(unbytes(raw));
};
const recordOf = (side: WorldSide, attempt: Buffer): Record<string, unknown> =>
	JSON.parse(
		side.conversionRows()[conversionAttemptKey(attempt.toString('hex'))]
	) as Record<string, unknown>;
const contributionOf = (w: World): bigint =>
	BigInt(w.terms.contributions[w.terms.giver]);
const nothingHeld = async (side: WorldSide): Promise<void> => {
	expect(await side.reserved()).to.deep.equal({ coins: [], units: [] });
};

describe('proposeConversion of the wallet host (#2151 T2a)', function () {
	this.timeout(60_000);

	describe('PR1: each role and direction', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: the taker names its keys and adds nothing; the giver its ${toAsset ? 'anchor, ' : ''}one native witness coin, its ${toAsset ? 'asset change' : 'withdrawal'} and the change at X, and records its plan`, async () => {
				const w = await conversionWorld({ toAsset });
				const id = w.attempt.toString('hex');
				const digest = recordOf(w.taker, w.attempt).termsDigest as string;
				// Verify kept the quote's rate and, to bitcoin, the units the
				// taker sells, at both sides.
				for (const side of [w.taker, w.giver]) {
					const record = recordOf(side, w.attempt);
					expect(record.rate).to.deep.equal({
						coefficient: toAsset ? '100000' : '100000000',
						scale: 0
					});
					expect(record.takerUnits).to.equal(toAsset ? undefined : '500000');
				}
				const takerRaw = await w.taker.propose();
				const [tJoint, tPayout] = await keysOf(21, 2);
				expect(decoded(takerRaw)).to.deep.equal({
					version: 1,
					attempt: id,
					channelId: CHANNEL,
					termsDigest: digest,
					owner: 'initiator',
					role: 'taker',
					jointKey: hex(ownedScript(tJoint).subarray(1)),
					...(toAsset && { payoutKey: hex(ownedScript(tPayout)) }),
					inputs: [],
					outputs: []
				});
				// Packed as an opening's proposal: canonical JSON.
				expect(takerRaw.toString('utf8')).to.equal(
					JSON.stringify(decoded(takerRaw))
				);
				const giverRaw = await w.giver.propose();
				const proposal = decoded(giverRaw);
				const keys = await keysOf(7, toAsset ? 4 : 3);
				const [joint] = keys;
				const payout = toAsset ? keys[1] : undefined;
				const [script, anchor] = keys.slice(toAsset ? 2 : 1);
				const coin = w.giver.funding.coins[0];
				const F = w.terms.fees.feeratePerKw;
				const c = contributionOf(w);
				const anchorSats = toAsset ? 65_000n : 0n;
				const kinds: ('p2tr' | 'p2wpkh')[] = toAsset
					? ['p2tr', 'p2wpkh']
					: ['p2wpkh'];
				const fee = feeOf(F, weightOf(kinds, 3));
				const change = anchorSats + coin.value - c - 1000n - fee;
				expect(change > 546n).to.equal(true);
				const K = normalized(w.giver.funding.key);
				expect(proposal).to.deep.equal({
					version: 1,
					attempt: id,
					channelId: CHANNEL,
					termsDigest: digest,
					owner: 'acceptor',
					role: 'giver',
					jointKey: hex(ownedScript(joint).subarray(1)),
					...(payout && { payoutKey: hex(ownedScript(payout)) }),
					inputs: [
						...(toAsset
							? [
									{
										prevTx: proof
											.encodeTx(w.minted.anchorTx, false)
											.toString('base64'),
										vout: 0,
										serial: '1001',
										assets: [
											{
												proof: proposal.inputs[0].assets[0].proof,
												history: w.minted.file.toString('base64')
											}
										]
									}
								]
							: []),
						{
							prevTx: proof.encodeTx(coin.tx, false).toString('base64'),
							vout: 0,
							serial: '3001',
							assets: []
						}
					],
					outputs: [
						{
							role: toAsset ? 'asset-change' : 'withdrawal',
							serial: toAsset ? '5' : '7',
							sats: '1000',
							key: anchorKey(anchor),
							script: hex(ownedScript(script)),
							...(!toAsset && {
								amounts: [
									{
										assetId: w.terms.units.issuances[0].assetId,
										amount: '600000'
									}
								]
							})
						},
						{
							role: 'bitcoin',
							serial: '9',
							sats: String(change),
							script: hex(bip86(K)),
							key: hex(K)
						}
					]
				});
				if (toAsset) {
					// The anchor's units carry an ownership proof by its script key.
					const ownership = proof.decodeProof(
						unbytes(proposal.inputs[0].assets[0].proof)
					);
					expect(ownership.challengeWitness?.length).to.equal(1);
					expect(w.terms.units.issuances[0].amount).to.equal('582');
				}
				// The record and the plan, written together.
				expect(recordOf(w.giver, w.attempt).state).to.equal('proposed');
				const local = localOf(w.giver, w.attempt);
				expect(local).to.deep.include({
					version: 1,
					attempt: id,
					channelId: CHANNEL,
					peer: w.giver.ctx.peer,
					owner: 'acceptor',
					role: 'giver',
					direction: toAsset ? 'to-asset' : 'to-bitcoin',
					proposal,
					joint,
					changeKey: hex(K),
					fee: String(fee)
				});
				expect(local.psbt).to.be.a('string');
				expect(local).to.deep.include(
					toAsset
						? { payout, changeScript: script, changeAnchor: anchor }
						: { withdrawalScript: script, withdrawalAnchor: anchor }
				);
				expect(local.selected.map((r) => r.anchorOutPoint)).to.deep.equal(
					toAsset ? [w.minted.record.anchorOutPoint] : []
				);
				const tLocal = localOf(w.taker, w.attempt);
				expect(tLocal).to.deep.equal({
					version: 1,
					attempt: id,
					channelId: CHANNEL,
					peer: w.taker.ctx.peer,
					owner: 'initiator',
					role: 'taker',
					direction: toAsset ? 'to-asset' : 'to-bitcoin',
					proposal: decoded(takerRaw),
					joint: tJoint,
					...(toAsset && { payout: tPayout }),
					selected: []
				});
				// The giver holds its coin and units under the tag; the taker nothing.
				expect(await w.giver.reserved()).to.deep.equal({
					coins: [coin.outpoint],
					units: toAsset ? [w.minted.record.anchorOutPoint] : []
				});
				await nothingHeld(w.taker);
				// The wallet was asked at the terms' rate, under the tag, for
				// native witness coins and at most the budget.
				expect(w.giver.funding.calls).to.deep.equal([
					{
						feeRate: F / 250,
						tag: w.tag,
						limits: {
							nativeWitnessOnly: true,
							maxFee: BigInt(w.terms.fees.budgets[w.terms.giver])
						}
					}
				]);
				expect(w.giver.errors).to.deep.equal([]);
				expect(w.taker.errors).to.deep.equal([]);
			});

		it('the giver as the initiator takes the even serials, and its group goes into the proposal', async () => {
			for (const toAsset of [true, false]) {
				const w = await conversionWorld({ toAsset, giverInitiates: true });
				if (toAsset) {
					// A group its records carry is the proposal's.
					const record = (await w.giver.wallet.stores.assets.listAssets())[0];
					await w.giver.wallet.stores.assets.putAsset({
						...record,
						groupKey: '02' + 'ab'.repeat(32)
					});
				}
				const p = decoded(await w.giver.propose());
				expect(p.owner).to.equal('initiator');
				expect(p.inputs.map((i) => i.serial)).to.deep.equal(
					toAsset ? ['1000', '3000'] : ['3000']
				);
				expect(p.outputs.map((o) => [o.role, o.serial])).to.deep.equal([
					toAsset ? ['asset-change', '4'] : ['withdrawal', '6'],
					['bitcoin', '8']
				]);
				expect(p.group).to.equal(toAsset ? '02' + 'ab'.repeat(32) : undefined);
			}
		});

		it('a byte golden of both halves in each direction', async () => {
			const goldens: string[] = [];
			for (const toAsset of [true, false]) {
				const w = await conversionWorld({ toAsset });
				goldens.push(
					sha(await w.taker.propose()),
					sha(await w.giver.propose())
				);
			}
			expect(goldens).to.deep.equal(GOLDENS);
		});

		it('the asset change is left out when the units sold are all the selected units', async () => {
			// 617,594,000 msat buy exactly the 600 units the giver holds, above
			// the keep with its room for ten asset payments (TF2).
			const w = await conversionWorld({
				toAsset: true,
				facts: { balanceMsat: { opener: '617594000', acceptor: '382406000' } }
			});
			expect(w.terms.units.issuances[0].amount).to.equal('600');
			const p = decoded(await w.giver.propose());
			expect(p.outputs.map((o) => o.role)).to.deep.equal(['bitcoin']);
			expect(p.outputs[0].serial).to.equal('9');
		});
	});

	describe('PR2: the coin, the fee and the change', () => {
		it('a change below the dust floor is folded into the fee, which must pay the candidate without it', async () => {
			for (const F of [253, 1_000, 25_000]) {
				const probe = await conversionWorld({
					toAsset: false,
					feeratePerKw: F
				});
				const c = contributionOf(probe);
				const withChange = feeOf(F, weightOf(['p2wpkh'], 3));
				const without = feeOf(F, weightOf(['p2wpkh'], 2));
				// X below the floor: folded, the fee all that is left. At 253
				// sat/kw a fee of the change's weight and 545 is past the budget.
				for (const [n, below] of (F === 253
					? [300n]
					: [300n, 545n]
				).entries()) {
					const folded = await conversionWorld({
						toAsset: false,
						feeratePerKw: F,
						attempt: 0xb1 + n,
						coins: [{ kind: 'p2wpkh', value: c + 1000n + withChange + below }]
					});
					const p = decoded(await folded.giver.propose());
					expect(
						p.outputs.map((o) => o.role),
						`${F}`
					).to.deep.equal(['withdrawal']);
					expect(localOf(folded.giver, folded.attempt).fee).to.equal(
						String(withChange + below)
					);
				}
				// At the floor: a change of exactly 546.
				const atFloor = await conversionWorld({
					toAsset: false,
					feeratePerKw: F,
					attempt: 0xb3,
					coins: [{ kind: 'p2wpkh', value: c + 1000n + withChange + 546n }]
				});
				expect(decoded(await atFloor.giver.propose()).outputs[1]).to.include({
					role: 'bitcoin',
					sats: '546'
				});
				// Folded but short of the candidate's own fee: refused.
				const short = await conversionWorld({
					toAsset: false,
					feeratePerKw: F,
					attempt: 0xb4,
					coins: [{ kind: 'p2wpkh', value: c + 1000n + without - 1n }]
				});
				expect(await outcome(() => short.giver.propose()), `${F}`).to.equal(
					refused(T.fund)
				);
				await nothingHeld(short.giver);
				// Folded at exactly R(false): accepted.
				const exact = await conversionWorld({
					toAsset: false,
					feeratePerKw: F,
					attempt: 0xb5,
					coins: [{ kind: 'p2wpkh', value: c + 1000n + without }]
				});
				expect(await outcome(() => exact.giver.propose())).to.equal('answered');
				expect(localOf(exact.giver, exact.attempt).fee).to.equal(
					String(without)
				);
			}
		});

		it('a fee of the budget is taken and one sat more refused, leaving nothing held', async () => {
			// At 253 sat/kw the budget is 759 sats and the change's weight
			// costs 269: a fee of 760 has a change below the floor.
			const probe = await conversionWorld({
				toAsset: false,
				feeratePerKw: 253
			});
			const c = contributionOf(probe);
			expect(probe.terms.fees.budgets[probe.terms.giver]).to.equal('759');
			const at = await conversionWorld({
				toAsset: false,
				feeratePerKw: 253,
				attempt: 0xb5,
				coins: [{ kind: 'p2wpkh', value: c + 1000n + 759n }]
			});
			expect(await outcome(() => at.giver.propose())).to.equal('answered');
			expect(localOf(at.giver, at.attempt).fee).to.equal('759');
			const over = await conversionWorld({
				toAsset: false,
				feeratePerKw: 253,
				attempt: 0xb6,
				coins: [{ kind: 'p2wpkh', value: c + 1000n + 760n }]
			});
			expect(await outcome(() => over.giver.propose())).to.equal(
				refused(T.budget)
			);
			await nothingHeld(over.giver);
			// With change, a weight priced past the budget: nine coins the
			// wallet needs all of, 3,466 weight units.
			const many = await conversionWorld({
				toAsset: true,
				attempt: 0xb7,
				coins: Array.from({ length: 9 }, () => ({
					kind: 'p2wpkh' as const,
					value: 500n
				}))
			});
			expect(await outcome(() => many.giver.propose())).to.equal(
				refused(T.budget)
			);
			await nothingHeld(many.giver);
			expect(recordOf(many.giver, many.attempt).state).to.equal('verified');
		});

		it('a candidate dust limit above 1,000 sats sets the fixed outputs and the fold floor', async () => {
			const dust = { dustLimitSats: { opener: '1200', acceptor: '354' } };
			const probe = await conversionWorld({ toAsset: false, facts: dust });
			const c = contributionOf(probe);
			const fee = feeOf(1_000, weightOf(['p2wpkh'], 3));
			const folded = await conversionWorld({
				toAsset: false,
				facts: dust,
				attempt: 0xb9,
				coins: [{ kind: 'p2wpkh', value: c + 1200n + fee + 1199n }]
			});
			const p = decoded(await folded.giver.propose());
			expect(p.outputs.map((o) => [o.role, o.sats])).to.deep.equal([
				['withdrawal', '1200']
			]);
			const kept = await conversionWorld({
				toAsset: false,
				facts: dust,
				attempt: 0xba,
				coins: [{ kind: 'p2wpkh', value: c + 1200n + fee + 1200n }]
			});
			expect(
				decoded(await kept.giver.propose()).outputs.map((o) => [o.role, o.sats])
			).to.deep.equal([
				['withdrawal', '1200'],
				['bitcoin', '1200']
			]);
			const toAsset = await conversionWorld({ toAsset: true, facts: dust });
			expect(decoded(await toAsset.giver.propose()).outputs[0]).to.include({
				role: 'asset-change',
				sats: '1200'
			});
		});

		it('the stand-in has the wallet select for the contribution and the shared input: a first coin that covers all but the shared input draws a second', async () => {
			const probe = await conversionWorld({ toAsset: false });
			const c = contributionOf(probe);
			// The wallet's own fee for one coin and two outputs at 4 sat/vB
			// is 560 sats; the stand-in adds 230 for the shared input.
			const w = await conversionWorld({
				toAsset: false,
				attempt: 0xb8,
				coins: [
					{ kind: 'p2wpkh', value: c + 1000n + 230n + 560n - 1n },
					{ kind: 'p2wpkh', value: 50_000n }
				]
			});
			const p = decoded(await w.giver.propose());
			expect(p.inputs.map((i) => i.serial)).to.deep.equal(['3001', '3003']);
			const I = c + 1789n + 50_000n;
			expect(p.outputs[1].sats).to.equal(
				String(I - c - 1000n - feeOf(1_000, weightOf(['p2wpkh', 'p2wpkh'], 3)))
			);
		});

		it("refuses too few coins in the wallet's words, a coin not of a native witness kind, and a coin that carries assets, each leaving nothing held", async () => {
			for (const toAsset of [true, false]) {
				const poor = await conversionWorld({
					toAsset,
					coins: [{ kind: 'p2wpkh', value: 1_000n }]
				});
				const text = await outcome(() => poor.giver.propose());
				expect(text).to.match(
					new RegExp(
						`^${R} the wallet holds 1000 sats on coins that can fund a channel`
					)
				);
				await nothingHeld(poor.giver);
				expect((poor.giver.errors[0] as TapError).cause).to.have.property(
					'code',
					'ERR_BEIGNET_LN_FUNDING_INPUTS'
				);
				// A wallet that ignores nativeWitnessOnly: a P2SH coin, a P2WSH
				// coin (a witness program the engine does not take), and a
				// P2TR coin whose PSBT input names no internal key.
				for (const [n, kind, noKey] of [
					[0xc1, 'p2sh', false],
					[0xc9, 'p2wsh', false],
					[0xc2, 'p2tr', true]
				] as const) {
					const odd = await conversionWorld({
						toAsset,
						attempt: n,
						coins: [{ kind, value: 200_000n, noKey }]
					});
					odd.giver.funding.anyKind = true;
					expect(await outcome(() => odd.giver.propose()), kind).to.equal(
						refused(T.native)
					);
					await nothingHeld(odd.giver);
				}
				// A P2TR coin whose PSBT names another key than its script's.
				const other = await conversionWorld({
					toAsset,
					attempt: 0xc7,
					coins: [{ kind: 'p2tr', value: 200_000n }]
				});
				other.giver.funding.coins[0].internalKey = other.giver.funding.key;
				expect(await outcome(() => other.giver.propose())).to.equal(
					refused(T.native)
				);
				await nothingHeld(other.giver);
				// A P2TR coin with its key is a native witness coin.
				const taproot = await conversionWorld({
					toAsset,
					attempt: 0xc3,
					coins: [{ kind: 'p2tr', value: 200_000n }]
				});
				const p = decoded(await taproot.giver.propose());
				const coin = taproot.giver.funding.coins[0];
				expect(p.inputs[p.inputs.length - 1].bip86).to.equal(
					hex(coin.internalKey!)
				);
				// A wallet coin that is an unspent asset record's anchor.
				const carrying = await conversionWorld({ toAsset, attempt: 0xc4 });
				const listed = carrying.giver.funding.coins[0];
				await carrying.giver.wallet.stores.assets.putAsset({
					...carrying.minted.record,
					assetId: 'cc'.repeat(32),
					anchorOutPoint: listed.outpoint
				});
				expect(await outcome(() => carrying.giver.propose())).to.equal(
					refused(T.carries)
				);
				await nothingHeld(carrying.giver);
				// Spent, it carries nothing.
				await carrying.giver.wallet.stores.assets.putAsset({
					...carrying.minted.record,
					assetId: 'cc'.repeat(32),
					anchorOutPoint: listed.outpoint,
					spent: true
				});
				expect(await outcome(() => carrying.giver.propose())).to.equal(
					'answered'
				);
			}
		});

		it("a release that fails in the catch still releases the units, says the failure and throws the call's own refusal", async () => {
			const w = await conversionWorld({ toAsset: true, attempt: 0xc8 });
			const listed = w.giver.funding.coins[0];
			// Refused after the units and the coin were reserved.
			await w.giver.wallet.stores.assets.putAsset({
				...w.minted.record,
				assetId: 'cc'.repeat(32),
				anchorOutPoint: listed.outpoint
			});
			const anchor = w.giver.wallet.anchor as {
				releaseFunding?(tag: string): Promise<void>;
			};
			const release = anchor.releaseFunding!;
			anchor.releaseFunding = async (): Promise<void> => {
				throw Error('the wallet is offline');
			};
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.carries)
			);
			expect(await w.giver.reserved()).to.deep.equal({
				coins: [listed.outpoint],
				units: []
			});
			expect(w.giver.errors.map((e) => (e as Error).message)).to.deep.equal([
				'the wallet is offline',
				`${R}: ${T.carries}`
			]);
			// The attempt's abandon releases the coin by the tag.
			anchor.releaseFunding = release;
			await w.giver.host.abandonConversion(w.giver.ctx, 'peer left');
			await nothingHeld(w.giver);
		});

		it("refuses an anchor of the giver's own records listed as a wallet coin", async () => {
			const w = await conversionWorld({ toAsset: false, attempt: 0xc5 });
			const coin = await w.minted;
			await w.giver.wallet.stores.assets.putAsset({ ...coin.record });
			w.giver.funding.coins.unshift(coinOf(coin.anchorTx, 0));
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.carries)
			);
			await nothingHeld(w.giver);
		});

		it("refuses a previous transaction over 65,535 bytes, and a giver's over 1 MiB together", async () => {
			for (const toAsset of [true, false]) {
				const big = await conversionWorld({
					toAsset,
					coins: [{ kind: 'p2wpkh', value: 200_000n, pad: 65_500 }]
				});
				expect(
					proof.encodeTx(big.giver.funding.coins[0].tx, false).length
				).to.be.above(65_535);
				expect(await outcome(() => big.giver.propose())).to.equal(
					refused(T.large)
				);
				await nothingHeld(big.giver);
			}
			// Sixteen coins of 65,535 bytes are 16 bytes short of 1 MiB; the
			// anchor's transaction takes them past it. A wallet that prices
			// them past the budget would refuse first (Beignet's does), so
			// this one prices its own part flat.
			const many = await conversionWorld({
				toAsset: true,
				attempt: 0xc6,
				coins: Array.from({ length: 16 }, () => ({
					kind: 'p2wpkh' as const,
					value: 160n,
					pad: 65_535 - 94
				}))
			});
			many.giver.funding.flatFee = 1_000n;
			expect(
				many.giver.funding.coins.map(
					(coin) => proof.encodeTx(coin.tx, false).length
				)
			).to.deep.equal(Array(16).fill(65_535));
			expect(await outcome(() => many.giver.propose())).to.equal(
				refused(T.large)
			);
			expect(many.giver.funding.calls).to.have.length(1);
			await nothingHeld(many.giver);
		});

		it('refuses a coin whose transaction is not the one it spends, a wallet without the capabilities, and one that watches no taproot address', async () => {
			const w = await conversionWorld({ toAsset: true });
			const coin = w.giver.funding.coins[0];
			w.giver.funding.transactions.set(
				coin.outpoint.slice(0, 64),
				w.minted.anchorTx
			);
			expect(await outcome(() => w.giver.propose())).to.equal(refused(T.coin));
			await nothingHeld(w.giver);
			w.giver.funding.transactions.clear();
			for (const missing of [
				'fundTransfer',
				'releaseFunding',
				'signTransferInputs',
				'taprootInternalKey'
			]) {
				const anchor = w.giver.wallet.anchor as unknown as Record<
					string,
					unknown
				>;
				const kept = anchor[missing];
				delete anchor[missing];
				expect(await outcome(() => w.giver.propose()), missing).to.equal(
					refused(T.giver)
				);
				anchor[missing] = kept;
			}
			const assets = w.giver.wallet.stores.assets as unknown as Record<
				string,
				unknown
			>;
			for (const missing of ['reserveAssets', 'releaseAssets']) {
				const kept = assets[missing];
				assets[missing] = undefined;
				expect(await outcome(() => w.giver.propose()), missing).to.equal(
					refused(T.giver)
				);
				assets[missing] = kept;
			}
			const chain = w.giver.wallet.chain as unknown as Record<string, unknown>;
			const kept = chain.getTransaction;
			delete chain.getTransaction;
			expect(await outcome(() => w.giver.propose())).to.equal(refused(T.giver));
			chain.getTransaction = kept;
			// The taproot key is asked before any unit is reserved.
			const units = w.giver.wallet.stores.assets;
			const reserve = units.reserveAssets!.bind(units);
			let reserving = 0;
			units.reserveAssets = (...args): Promise<boolean> => {
				reserving++;
				return reserve(...args);
			};
			w.giver.funding.noTaproot = true;
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused('the Bitcoin wallet does not watch taproot addresses')
			);
			expect(reserving).to.equal(0);
			expect(w.giver.funding.calls).to.have.length(1);
			await nothingHeld(w.giver);
			w.giver.funding.noTaproot = false;
			expect(await outcome(() => w.giver.propose())).to.equal('answered');
		});

		it('to an asset refuses too few units, units another call reserved, and a record that is not its history, before any coin', async () => {
			const w = await conversionWorld({ toAsset: true });
			const assets = w.giver.wallet.stores.assets;
			const [record] = await assets.listAssets();
			// Reserved by another owner since verify: too few to select.
			await assets.reserveAssets!('another', [record], 1);
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.tooFew)
			);
			await assets.releaseAssets!('another');
			// Selected, then reserved elsewhere before this call reserves.
			const reserve = assets.reserveAssets!.bind(assets);
			assets.reserveAssets = async (): Promise<boolean> => false;
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.reserved)
			);
			assets.reserveAssets = reserve;
			// A record whose asset is not its history's.
			await assets.putAsset({
				...record,
				asset: record.asset.slice(0, -2) + '00'
			});
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.history)
			);
			await assets.putAsset({ ...record });
			// A record whose outpoint, script key or key derivation is not
			// its history's, the history found under it.
			const file = w.minted.file;
			const files = w.giver.wallet.stores.proofs;
			const read = files.getProofFile.bind(files);
			files.getProofFile = async (): Promise<Buffer> => file;
			for (const altered of [
				{ anchorOutPoint: 'ee'.repeat(32) + ':0' },
				{ scriptKey: '02' + '11'.repeat(32) },
				{
					scriptKeyDescriptor: {
						...record.scriptKeyDescriptor!,
						index: record.scriptKeyDescriptor!.index + 5
					}
				}
			]) {
				(assets as { listAssets: typeof assets.listAssets }).listAssets =
					async (): Promise<(typeof record)[]> => [{ ...record, ...altered }];
				expect(
					await outcome(() => w.giver.propose()),
					Object.keys(altered)[0]
				).to.equal(refused(T.history));
			}
			delete (assets as { listAssets?: unknown }).listAssets;
			files.getProofFile = read;
			// A record without a history.
			w.giver.wallet.stores.proofs.getProofFile =
				async (): Promise<undefined> => undefined;
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.history)
			);
			expect(w.giver.funding.calls).to.deep.equal([]);
			await nothingHeld(w.giver);
		});
	});

	describe('PR3: the record', () => {
		it('a replay gives the same bytes and reserves nothing new, at either side', async () => {
			for (const toAsset of [true, false]) {
				const w = await conversionWorld({ toAsset });
				for (const side of [w.taker, w.giver]) {
					const first = await side.propose();
					const rows = side.conversionRows();
					const held = await side.reserved();
					const again = await side.propose();
					expect(again.equals(first)).to.equal(true);
					expect(side.conversionRows()).to.deep.equal(rows);
					expect(await side.reserved()).to.deep.equal(held);
				}
				expect(w.giver.funding.calls).to.have.length(1);
			}
		});

		it('refuses a context or terms that differ from the record, an abandoned attempt and one past its proposal', async () => {
			const w = await conversionWorld({ toAsset: false });
			const side = w.giver;
			const ask = (
				ctx: Partial<WorldSide['ctx']>,
				terms: unknown = w.terms
			): Promise<string> =>
				outcome(() =>
					side.host.proposeConversion(
						{ ...side.ctx, ...ctx },
						JSON.parse(JSON.stringify(terms))
					)
				);
			for (const changed of [
				{ attempt: Buffer.alloc(32, 0xee) },
				{ channelId: 'ef'.repeat(32) },
				{ peer: '02' + 'ef'.repeat(32) },
				{ isInitiator: !side.ctx.isInitiator },
				{ isOpener: !side.ctx.isOpener },
				{ direction: 'to-asset' as const },
				{ parent: { ...side.ctx.parent, stateNumber: '8' } },
				{ parent: { ...side.ctx.parent, outputIndex: 2 } },
				{ parent: { ...side.ctx.parent, type: 'plain' as const } },
				{ parent: { ...side.ctx.parent, channelType: '01' } },
				{ parent: { ...side.ctx.parent, txid: 'ef'.repeat(32) } }
			])
				expect(await ask(changed), JSON.stringify(changed)).to.equal(
					refused(T.context)
				);
			expect(await ask({}, { ...w.terms, lockDepth: 4 })).to.equal(
				refused(T.terms)
			);
			// The terms as stored, the record's digest another's.
			const id = w.attempt.toString('hex');
			const record = recordOf(side, w.attempt);
			side.store.transaction((tx) =>
				tx.put(
					conversionAttemptKey(id),
					JSON.stringify({ ...record, termsDigest: 'ee'.repeat(32) })
				)
			);
			expect(await ask({})).to.equal(refused(T.terms));
			// The record's role another's than the terms say.
			side.store.transaction((tx) =>
				tx.put(
					conversionAttemptKey(id),
					JSON.stringify({ ...record, role: 'taker' })
				)
			);
			expect(await ask({})).to.equal(refused(T.terms));
			for (const state of ['prepared', 'retained', 'signed']) {
				side.store.transaction((tx) =>
					tx.put(conversionAttemptKey(id), JSON.stringify({ ...record, state }))
				);
				expect(await ask({}), state).to.equal(refused(T.past));
			}
			side.store.transaction((tx) =>
				tx.put(conversionAttemptKey(id), JSON.stringify(record))
			);
			await side.host.abandonConversion(side.ctx, 'the peer left');
			expect(await ask({})).to.equal(refused(T.abandoned));
			expect(side.funding.calls).to.deep.equal([]);
			await nothingHeld(side);
			// Each refusal said to onError as ConversionRefused.
			expect(
				side.errors.map((e) => (e as TapError).code).every((code) => code === R)
			).to.equal(true);
			expect(side.errors).to.have.length(18);
		});

		it('writes the plan and the proposed record in one transaction: a store fault in it leaves the record verified and nothing held', async () => {
			const w = await conversionWorld({ toAsset: true });
			let open!: () => void;
			w.giver.funding.gate = new Promise<void>((resolve) => (open = resolve));
			const pending = outcome(() => w.giver.propose());
			for (let i = 0; i < 50 && !w.giver.funding.calls.length; i++)
				await tick();
			w.giver.backend.broken = 'set';
			open();
			const text = await pending;
			w.giver.backend.broken = undefined;
			expect(text.startsWith(R + ' ')).to.equal(true);
			expect(recordOf(w.giver, w.attempt).state).to.equal('verified');
			expect(w.giver.conversionRows()).not.to.have.property(
				conversionLocalKey(w.attempt.toString('hex'))
			);
			await nothingHeld(w.giver);
		});

		it('two overlapping calls of one attempt: one reserves and both give the same bytes, at either side', async () => {
			for (const toAsset of [true, false]) {
				const w = await conversionWorld({ toAsset });
				for (const side of [w.taker, w.giver]) {
					const [a, b] = await Promise.all([side.propose(), side.propose()]);
					expect(a.equals(b)).to.equal(true);
				}
				expect(w.giver.funding.calls).to.have.length(1);
				expect((await w.giver.reserved()).coins).to.have.length(1);
			}
		});

		it('a call that finds the attempt past its proposal inside the lock releases nothing another call reserved', async () => {
			const w = await conversionWorld({ toAsset: true });
			const wallet = w.giver.wallet as { lock: AssetLightningWallet['lock'] };
			const lock = wallet.lock;
			let queued = 0;
			wallet.lock = <U>(scope: string, fn: () => Promise<U>): Promise<U> => {
				queued++;
				return lock(scope, fn);
			};
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const held = lock('wallet', () => gate);
			const first = w.giver.propose();
			for (let i = 0; i < 50 && queued < 1; i++) await tick();
			// Between the two, the attempt moves past its proposal.
			const id = w.attempt.toString('hex');
			const moved = lock('wallet', async () => {
				const record = recordOf(w.giver, w.attempt);
				w.giver.store.transaction((tx) =>
					tx.put(
						conversionAttemptKey(id),
						JSON.stringify({ ...record, state: 'prepared' })
					)
				);
			});
			const second = outcome(() => w.giver.propose());
			for (let i = 0; i < 50 && queued < 2; i++) await tick();
			open();
			await held;
			const bytes = await first;
			await moved;
			expect(await second).to.equal(refused(T.past));
			expect(decoded(bytes).role).to.equal('giver');
			expect(await w.giver.reserved()).to.deep.equal({
				coins: [w.giver.funding.coins[0].outpoint],
				units: [w.minted.record.anchorOutPoint]
			});
		});
	});

	describe('PR4: the wallet lock', () => {
		it('reserves nothing while the wallet lock is held, and everything once it is free', async () => {
			const w = await conversionWorld({ toAsset: true });
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const held = w.giver.wallet.lock('wallet', () => gate);
			const pending = w.giver.propose();
			for (let i = 0; i < 20; i++) await tick();
			expect(w.giver.funding.calls).to.deep.equal([]);
			await nothingHeld(w.giver);
			expect(recordOf(w.giver, w.attempt).state).to.equal('verified');
			open();
			await held;
			await pending;
			expect((await w.giver.reserved()).units).to.have.length(1);
		});

		it('an abandon after the record was read and before the lock is taken refuses before anything is reserved', async () => {
			const w = await conversionWorld({ toAsset: true });
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const held = w.giver.wallet.lock('wallet', () => gate);
			const pending = outcome(() => w.giver.propose());
			for (let i = 0; i < 20; i++) await tick();
			const abandon = w.giver.host.abandonConversion(w.giver.ctx, 'peer left');
			open();
			await held;
			expect(await pending).to.equal(refused(T.abandoned));
			await abandon;
			expect(w.giver.funding.calls).to.deep.equal([]);
			await nothingHeld(w.giver);
		});

		it('an abandon while the wallet funds leaves no coin, no unit and no marker, and the tombstone', async () => {
			for (const toAsset of [true, false]) {
				const w = await conversionWorld({ toAsset });
				let open!: () => void;
				w.giver.funding.gate = new Promise<void>((resolve) => (open = resolve));
				const pending = outcome(() => w.giver.propose());
				for (let i = 0; i < 50 && !w.giver.funding.calls.length; i++)
					await tick();
				const abandon = w.giver.host.abandonConversion(
					w.giver.ctx,
					'peer left'
				);
				const id = w.attempt.toString('hex');
				// Written at once: the tombstone and the marker.
				expect(recordOf(w.giver, w.attempt).state).to.equal('abandoned');
				expect(w.giver.conversionRows()).to.have.property(
					conversionReleaseKey(id)
				);
				open();
				expect(await pending).to.equal(refused(T.abandoned));
				await abandon;
				await nothingHeld(w.giver);
				expect(w.giver.conversionRows()).not.to.have.property(
					conversionReleaseKey(id)
				);
				expect(recordOf(w.giver, w.attempt)).to.include({
					state: 'abandoned',
					reason: 'peer left'
				});
				expect(w.giver.conversionRows()).not.to.have.property(
					conversionLocalKey(id)
				);
			}
		});
	});

	describe('PR5: N1, the proofs estimate', () => {
		it('fits at 4 MiB and not a byte past it, in both directions', () => {
			const MAX = 4 * 1024 * 1024;
			expect(MAX_CONVERSION_PROOFS).to.equal(MAX);
			expect(PROOF_MARGIN).to.equal(65_536);
			// To bitcoin: 35, then 41, the history and the margin per file.
			const h = MAX - 35 - 41 - 65_536;
			expect(conversionProofsEstimate('to-bitcoin', [h])).to.equal(MAX);
			expect(conversionProofsFit('to-bitcoin', [h])).to.equal(true);
			expect(conversionProofsFit('to-bitcoin', [h + 1])).to.equal(false);
			expect(conversionProofsEstimate('to-bitcoin', [1, 2])).to.equal(
				35 + 41 + 1 + 65_536 + 41 + 2 + 65_536
			);
			// To an asset: 1,024 and four thirds of every file's histories
			// and margin, two files with change.
			const one = 3_079_424;
			expect(conversionProofsEstimate('to-asset', [one])).to.equal(MAX);
			expect(conversionProofsFit('to-asset', [one])).to.equal(true);
			expect(conversionProofsFit('to-asset', [one + 1])).to.equal(false);
			const two = 1_506_944;
			expect(conversionProofsEstimate('to-asset', [two - 7, 7], true)).to.equal(
				MAX
			);
			expect(conversionProofsFit('to-asset', [two], true)).to.equal(true);
			expect(conversionProofsFit('to-asset', [two + 1], true)).to.equal(false);
			expect(conversionProofsFit('to-asset', [two + 1])).to.equal(true);
		});

		it("refuses before any reservation: to an asset the giver's selected histories, to bitcoin at both sides every record's at the parent", async () => {
			const w = await conversionWorld({ toAsset: true });
			// With change: two files, so past 1,506,944 bytes of history.
			const raw = Buffer.alloc(1_506_945);
			w.giver.wallet.stores.proofs.getProofFile = async (): Promise<Buffer> =>
				raw;
			expect(await outcome(() => w.giver.propose())).to.equal(
				refused(T.proofs)
			);
			expect(w.giver.funding.calls).to.deep.equal([]);
			await nothingHeld(w.giver);
			const b = await conversionWorld({ toAsset: false });
			for (const side of [b.taker, b.giver]) {
				const parent = TXID + ':1';
				await side.wallet.stores.assets.putAsset({
					...b.minted.record,
					anchorOutPoint: parent,
					watchOnly: true
				});
				await side.wallet.stores.proofs.putProofFile(
					b.minted.record.assetId,
					b.minted.record.scriptKey,
					Buffer.alloc(4 * 1024 * 1024 - 35 - 41 - 65_536 + 1),
					parent
				);
				expect(await outcome(() => side.propose())).to.equal(refused(T.proofs));
				await nothingHeld(side);
			}
			expect(b.giver.funding.calls).to.deep.equal([]);
			// One byte less fits.
			const c = await conversionWorld({ toAsset: false });
			await c.taker.wallet.stores.assets.putAsset({
				...c.minted.record,
				anchorOutPoint: TXID + ':1',
				watchOnly: true
			});
			await c.taker.wallet.stores.proofs.putProofFile(
				c.minted.record.assetId,
				c.minted.record.scriptKey,
				Buffer.alloc(4 * 1024 * 1024 - 35 - 41 - 65_536),
				TXID + ':1'
			);
			expect(await outcome(() => c.taker.propose())).to.equal('answered');
		});

		it("to bitcoin reads the ledger again at both sides, in T1b's words", async () => {
			const w = await conversionWorld({ toAsset: false });
			for (const side of [w.taker, w.giver]) {
				side.host.conversionLedger = (): ReturnType<
					DualConversionHost['conversionLedger']
				> => ({ view: undefined, seed: 0n });
				expect(await outcome(() => side.propose())).to.equal(refused(T.ledger));
			}
			expect(w.giver.funding.calls).to.deep.equal([]);
		});
	});

	describe('the refusals', () => {
		it('every refusal but NotReady is ConversionRefused, said to onError with its cause; an unattached host refuses NotReady and says nothing', async () => {
			const w = await conversionWorld({ toAsset: true });
			w.giver.funding.noTaproot = true;
			await outcome(() => w.giver.propose());
			const said = w.giver.errors[0] as TapError;
			expect(said.code).to.equal(R);
			expect((said.cause as TapError).code).to.equal('ERR_BEIGNET_KEY');
			const malformed = await outcome(() =>
				w.giver.host.proposeConversion(
					{ ...w.giver.ctx, channelId: 'zz' },
					w.terms
				)
			);
			expect(malformed).to.equal(refused('Invalid asset conversion context'));
			expect(w.giver.errors).to.have.length(2);
			w.giver.host.detach();
			expect(await outcome(() => w.giver.propose())).to.equal(
				'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet'
			);
			expect(w.giver.errors).to.have.length(2);
		});
	});

	describe('ST1: the first attach after a bind', () => {
		const ID = (n: number): string =>
			n.toString(16).padStart(2, '0').repeat(32);
		/** A host over a store seeded with one record in each state, and its parts. */
		const seeded = (): {
			backend: ReturnType<typeof fakeBackend>;
			store: ReturnType<typeof lightningStore>;
			rows(): Record<string, string>;
		} => {
			const backend = fakeBackend();
			const store = lightningStore(backend, 'tap/ln/');
			const states = [
				'verified',
				'proposed',
				'prepared',
				'retained',
				'signed',
				'abandoned'
			];
			store.transaction((tx) => {
				states.forEach((state, n) => {
					const id = ID(0xd0 + n);
					tx.put(
						conversionAttemptKey(id),
						JSON.stringify({
							version: 1,
							attempt: id,
							channelId: CHANNEL,
							peer: KEY.toString('hex'),
							isInitiator: true,
							isOpener: true,
							direction: 'to-asset',
							parent: {
								txid: TXID,
								outputIndex: 1,
								stateNumber: '7',
								type: 'plain',
								channelType: '00'
							},
							state,
							...(state === 'abandoned' && { reason: 'earlier' })
						})
					);
					if (state !== 'abandoned') {
						tx.put(conversionTermsKey(id), '{}');
						tx.put(conversionLocalKey(id), 'e30=');
					}
				});
				tx.put(conversionAttemptKey(ID(0xdf)), '{"version":1}');
			});
			return {
				backend,
				store,
				rows: (): Record<string, string> =>
					store.transaction((tx) =>
						Object.fromEntries(
							tx.keys('dual-conversion/').map((key) => [key, tx.get(key)!])
						)
					)
			};
		};
		/** A wallet that lists each release it is asked for. */
		const releasing = (): { wallet: AssetLightningWallet; calls: string[] } => {
			const wallet = fakeWallet();
			const calls: string[] = [];
			(
				wallet.anchor as { releaseFunding?(tag: string): Promise<void> }
			).releaseFunding = async (tag): Promise<void> => {
				calls.push('funding ' + tag);
			};
			const assets = wallet.stores.assets;
			assets.releaseAssets = async (tag): Promise<void> => {
				calls.push('assets ' + tag);
			};
			return { wallet, calls };
		};
		const tagOf = (n: number): string => conversionReservation(ID(n));

		it('abandons verified, proposed, prepared and retained attempts with the restart text before attach returns, and the pass releases each; abandoned and signed are untouched, and an unreadable record is said and left', async () => {
			const s = seeded();
			const said: unknown[] = [];
			const host = new DualConversionHost(
				s.store,
				{ feerateMarginPerKw: 250 },
				() => undefined
			);
			const before = s.rows();
			host.bound();
			const r = releasing();
			const pass = host.attach(r.wallet, (error) => said.push(error));
			// Synchronous: written before attach returned.
			const after = s.rows();
			// Retained joins the step at #2151 T3b (t3/contract.md v1.2 section 7).
			for (const n of [0xd0, 0xd1, 0xd2, 0xd3]) {
				expect(JSON.parse(after[conversionAttemptKey(ID(n))])).to.include({
					state: 'abandoned',
					reason: CONVERSION_RESTART_REASON
				});
				expect(after).not.to.have.property(conversionTermsKey(ID(n)));
				expect(after).not.to.have.property(conversionLocalKey(ID(n)));
				expect(after[conversionReleaseKey(ID(n))]).to.equal('{"version":1}');
			}
			for (const n of [0xd4, 0xd5, 0xdf]) {
				expect(after[conversionAttemptKey(ID(n))]).to.equal(
					before[conversionAttemptKey(ID(n))]
				);
				expect(after).not.to.have.property(conversionReleaseKey(ID(n)));
			}
			expect(after[conversionTermsKey(ID(0xd4))]).to.equal('{}');
			expect(said.map((e) => (e as Error).message)).to.deep.equal([
				'Unreadable asset conversion record'
			]);
			await pass;
			expect(r.calls).to.deep.equal(
				[0xd0, 0xd1, 0xd2, 0xd3].flatMap((n) => [
					'funding ' + tagOf(n),
					// The cancel's tag beside it (#2151 T4b1).
					'funding dual-conversion-cancel/' + ID(n),
					'assets ' + tagOf(n)
				])
			);
			expect(
				Object.keys(s.rows()).filter((k) => k.includes('/release/'))
			).to.deep.equal([]);
			// A second attach of the same bind runs no step.
			const later = ID(0xd8);
			s.store.transaction((tx) =>
				tx.put(
					conversionAttemptKey(later),
					after[conversionAttemptKey(ID(0xd0))]
						.replace(/d0/g, 'd8')
						.replace(
							/"state":"abandoned","reason":"[^"]*"/,
							'"state":"verified"'
						)
				)
			);
			host.detach();
			await host.attach(r.wallet);
			expect(JSON.parse(s.rows()[conversionAttemptKey(later)]).state).to.equal(
				'verified'
			);
			// A new bind: the next attach runs it again.
			host.bound();
			await host.attach(r.wallet);
			expect(JSON.parse(s.rows()[conversionAttemptKey(later)])).to.include({
				state: 'abandoned',
				reason: CONVERSION_RESTART_REASON
			});
		});

		it('a store fault in the step is said and clears the flag: no later attach of the bind runs it, and the records wait for the next bind', async () => {
			const s = seeded();
			const said: unknown[] = [];
			const host = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
			host.bound();
			s.backend.broken = 'transaction';
			const r = releasing();
			await host.attach(r.wallet, (error) => said.push(error));
			s.backend.broken = undefined;
			expect(said.length).to.be.above(0);
			const verified = conversionAttemptKey(ID(0xd0));
			expect(JSON.parse(s.rows()[verified]).state).to.equal('verified');
			host.detach();
			await host.attach(r.wallet);
			expect(JSON.parse(s.rows()[verified]).state).to.equal('verified');
			expect(r.calls).to.deep.equal([]);
			host.bound();
			await host.attach(r.wallet);
			expect(JSON.parse(s.rows()[verified]).state).to.equal('abandoned');
		});

		it('without a bind, an attach runs no step', async () => {
			const s = seeded();
			const host = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
			const before = s.rows();
			await host.attach(releasing().wallet);
			expect(s.rows()).to.deep.equal(before);
		});

		const surfaces = (): readonly string[] | undefined =>
			engineStatesItsOwnContract()
				? (
						native.channel as {
							AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
						}
					).AUXILIARY_CHANNELS_API?.surfaces
				: undefined;

		it('over the host: a service closed and started on the same node runs no step, and a start after a second node is bound does', async function () {
			if (!surfaces()?.includes('assetConversion:v1')) return this.skip();
			const s = seeded();
			const host = createAssetLightningHost({
				store: s.store,
				hrp: 'taprt',
				dualFunding: {
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('no opening in this test');
					},
					selectSplice: async (): Promise<never> => {
						throw Error('no splice in this test');
					},
					assetSpliceRecovery: true,
					assetConversion: {}
				}
			});
			const fetchProvenance = async (): Promise<never> => {
				throw Error('no proof server in this test');
			};
			const verified = conversionAttemptKey(ID(0xd0));
			// Bound, not yet started: nothing ends.
			const node = fakeNode();
			host.attachment.bind(node);
			expect(JSON.parse(s.rows()[verified]).state).to.equal('verified');
			const r = releasing();
			let service = host.start(r.wallet, { fetchProvenance });
			expect(JSON.parse(s.rows()[verified]).state).to.equal('abandoned');
			// Verified, proposed, prepared and retained (#2151 T3b), three releases
			// each with the cancel's tag (T4b1).
			for (let i = 0; i < 50 && r.calls.length < 12; i++) await tick();
			expect(r.calls).to.have.length(12);
			service.close();
			// A proposed attempt of this bind keeps its coins across a close
			// and a start on the same node.
			const live = ID(0xd9);
			const proposed = s
				.rows()
				[conversionAttemptKey(ID(0xd1))].replace(/d1/g, 'd9')
				.replace(/"state":"abandoned","reason":"[^"]*"/, '"state":"proposed"');
			s.store.transaction((tx) => tx.put(conversionAttemptKey(live), proposed));
			// Handed the node it has: no new bind.
			host.attachment.bind(node);
			service = host.start(r.wallet, { fetchProvenance });
			for (let i = 0; i < 10; i++) await tick();
			expect(JSON.parse(s.rows()[conversionAttemptKey(live)]).state).to.equal(
				'proposed'
			);
			expect(r.calls).to.have.length(12);
			service.close();
			// Closed and bound to a second node: the next start ends it.
			host.close();
			host.attachment.bind(fakeNode());
			service = host.start(r.wallet, { fetchProvenance });
			expect(JSON.parse(s.rows()[conversionAttemptKey(live)])).to.include({
				state: 'abandoned',
				reason: CONVERSION_RESTART_REASON
			});
			for (let i = 0; i < 50 && r.calls.length < 15; i++) await tick();
			expect(r.calls.slice(12)).to.deep.equal([
				'funding ' + conversionReservation(live),
				'funding dual-conversion-cancel/' + live,
				'assets ' + conversionReservation(live)
			]);
			service.close();
		});

		it("over the host: a host closed and bound to the same node again runs no step, since that node's attempts may still live", async function () {
			if (!surfaces()?.includes('assetConversion:v1')) return this.skip();
			const s = seeded();
			const host = createAssetLightningHost({
				store: s.store,
				hrp: 'taprt',
				dualFunding: {
					contribution: (): undefined => undefined,
					selectContribution: async (): Promise<never> => {
						throw Error('no opening in this test');
					},
					selectSplice: async (): Promise<never> => {
						throw Error('no splice in this test');
					},
					assetSpliceRecovery: true,
					assetConversion: {}
				}
			});
			const fetchProvenance = async (): Promise<never> => {
				throw Error('no proof server in this test');
			};
			const node = fakeNode();
			host.attachment.bind(node);
			const r = releasing();
			let service = host.start(r.wallet, { fetchProvenance });
			// Verified, proposed, prepared and retained (#2151 T3b), three releases
			// each with the cancel's tag (T4b1).
			for (let i = 0; i < 50 && r.calls.length < 12; i++) await tick();
			expect(r.calls).to.have.length(12);
			service.close();
			host.close();
			// A proposed attempt of that node's engine, which still runs.
			const live = ID(0xd9);
			const proposed = s
				.rows()
				[conversionAttemptKey(ID(0xd1))].replace(/d1/g, 'd9')
				.replace(/"state":"abandoned","reason":"[^"]*"/, '"state":"proposed"');
			s.store.transaction((tx) => tx.put(conversionAttemptKey(live), proposed));
			host.attachment.bind(node);
			service = host.start(r.wallet, { fetchProvenance });
			for (let i = 0; i < 10; i++) await tick();
			expect(JSON.parse(s.rows()[conversionAttemptKey(live)]).state).to.equal(
				'proposed'
			);
			expect(r.calls).to.have.length(12);
			service.close();
		});
	});
});

/**
 * sha256 of the taker's and the giver's proposals, to an asset then to
 * bitcoin. The to-asset pair moved with the keep's room for ten asset
 * payments (TF2); the to-bitcoin pair, whose giver accepted, did not.
 */
const GOLDENS: string[] = [
	'fc29758829531b70efad6d5a6fa90e5d0818703f30c393850d48dd56f2170110',
	'050e336d4e4878b0691fbe8e78426c3165d2dbb5f2ebb52a42ed7ecde123e35f',
	'04ec229550c11fe15743d17a42bd2bf05b76f29bfabbf681da5f2d259131cd7f',
	'64a8f8b89842e64a44af0c09cffbdd80f5de5ffce0b939d007d6797a4bae3874'
];
