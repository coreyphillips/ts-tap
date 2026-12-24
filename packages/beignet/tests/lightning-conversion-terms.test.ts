import { expect } from 'chai';
import { rfq, TapError } from 'ts-tap';
import {
	CONVERSION_QUOTE_TLV,
	conversionMarkerOf,
	conversionMarkerRecord,
	isConversionQuote,
	isConversionRequest
} from '../src/lightning-conversion-quote';
import {
	CONVERSION_FEE_WEIGHT,
	CONVERSION_PAYMENT_ROOM,
	conversionFeeSats,
	conversionKeepMsat,
	conversionTermsDigest,
	conversionTermsOf,
	type ConversionLedger
} from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionEraKey,
	conversionQuoteUseKey,
	conversionTermsKey
} from '../src/lightning-dual-conversion-store';
import { payoutFloorSats } from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionParentFacts,
	IAssetConversionTerms,
	IAssetConversionTermsContext
} from '../src/lightning-engine';
import {
	ASSET,
	ASSET_HEX,
	CHANNEL,
	conversionAccepted,
	conversionRequest,
	conversionSide,
	facts,
	GIVER,
	GIVER_HEX,
	ledgerView,
	NOMINAL,
	NOW,
	OTHER_ASSET,
	ownedRecords,
	storedQuote,
	TAKER,
	TAKER_HEX,
	termsContext,
	TXID,
	type ConversionQuoteOptions,
	type ConversionSide
} from './lightning-conversion-fixture';

/** An error's text, without the code a TapError puts before it. */
const textOf = (error: unknown): string =>
	(error as Error).message.replace(/^ERR_[A-Z_]+: /, '');
const worth = (units: bigint, rate: rfq.FixedPoint = NOMINAL): bigint =>
	rfq.unitsToMilliSatoshi({ coefficient: units, scale: 0 }, rate);
/** The refusal text of a builder call, or undefined. */
const refusalOf = (run: () => unknown): string | undefined => {
	try {
		run();
	} catch (error) {
		expect((error as TapError).code).to.equal(
			'ERR_BEIGNET_LN_CONVERSION_REFUSED'
		);
		return textOf(error);
	}
	return undefined;
};
const failure = async (call: Promise<unknown>): Promise<string | undefined> => {
	try {
		await call;
	} catch (error) {
		return textOf(error);
	}
	return undefined;
};
const other = (role: 'opener' | 'acceptor'): 'opener' | 'acceptor' =>
	role === 'opener' ? 'acceptor' : 'opener';
/** The context of the side that builds, the taker opening as `takerRole`. */
const sideContext = (
	takerRole: 'opener' | 'acceptor',
	side: 'taker' | 'giver',
	over: Partial<IAssetConversionTermsContext> = {}
): IAssetConversionTermsContext =>
	termsContext({
		peer: side === 'taker' ? GIVER_HEX : TAKER_HEX,
		isOpener: (side === 'taker') === (takerRole === 'opener'),
		isInitiator: side === 'taker',
		...over
	});
/** A ledger of this side, the taker holding `taken` and the giver `given`. */
const sideLedger = (
	side: 'taker' | 'giver',
	taken: bigint,
	given: bigint,
	over: Partial<ConversionLedger> = {}
): ConversionLedger => ({
	view: ledgerView([
		side === 'taker'
			? { local: taken, peer: given }
			: { local: given, peer: taken }
	]),
	seed: 0n,
	...over
});

describe('the conversion terms of the wallet host (#2151 T1b)', () => {
	describe('K1: the conversion quote kind', () => {
		it('rides one odd TLV of 37 bytes: version 1, the channel and the feerate, kept by the RFQ codec', () => {
			const record = conversionMarkerRecord({
				channelId: CHANNEL,
				feeratePerKw: 1_000
			});
			expect(CONVERSION_QUOTE_TLV).to.equal(65_537n);
			expect(record.type).to.equal(65_537n);
			expect(record.value.toString('hex')).to.equal(
				'01' + CHANNEL + '000003e8'
			);
			const request = conversionRequest();
			const back = rfq.decodeRequest(rfq.encodeRequest(request));
			expect(isConversionRequest(back)).to.equal(true);
			expect(conversionMarkerOf(back)).to.deep.equal({
				channelId: CHANNEL,
				feeratePerKw: 1_000
			});
			for (const feeratePerKw of [253, 100_000])
				expect(
					conversionMarkerOf(conversionRequest({ feeratePerKw }))
				).to.deep.equal({ channelId: CHANNEL, feeratePerKw });
			expect(isConversionQuote(storedQuote('local'))).to.equal(true);
			expect(isConversionQuote(storedQuote('peer', { plain: true }))).to.equal(
				false
			);
		});

		it('refuses a marker of another length, version or feerate, and counts any value under the type as the kind', () => {
			const refused = (marker: Buffer): string | undefined => {
				try {
					conversionMarkerOf(conversionRequest({ marker }));
				} catch (error) {
					expect((error as TapError).code).to.equal('ERR_BEIGNET_LN_INVALID');
					return textOf(error);
				}
				return undefined;
			};
			const good = conversionMarkerRecord({
				channelId: CHANNEL,
				feeratePerKw: 1_000
			}).value;
			expect(refused(good)).to.equal(undefined);
			for (const marker of [
				good.subarray(0, 36),
				Buffer.concat([good, Buffer.of(0)])
			])
				expect(refused(marker)).to.equal(
					'the conversion quote marker is not 37 bytes'
				);
			const version = Buffer.from(good);
			version[0] = 2;
			expect(refused(version)).to.equal(
				'the conversion quote marker has an unknown version'
			);
			for (const feerate of [0, 252, 100_001, 0xffff_ffff]) {
				const bad = Buffer.from(good);
				bad.writeUInt32BE(feerate, 33);
				expect(refused(bad)).to.equal(
					'the conversion quote feerate is not from 253 to 100000 sat/kw'
				);
			}
			for (const marker of [Buffer.alloc(0), Buffer.of(1, 2, 3), version])
				expect(isConversionRequest(conversionRequest({ marker }))).to.equal(
					true
				);
			expect(isConversionRequest(conversionRequest({ plain: true }))).to.equal(
				false
			);
			expect(
				isConversionRequest({
					...conversionRequest({ plain: true }),
					unknownOddTypes: [{ type: 65_539n, value: good }]
				})
			).to.equal(false);
		});
	});

	describe('the builder', () => {
		const B = conversionFeeSats(1_000);
		it('charges a flat fee of the feerate over 3,000 weight units, rounded up, and keeps what the engine keeps', () => {
			expect(CONVERSION_FEE_WEIGHT).to.equal(3_000);
			expect(conversionFeeSats(1_000)).to.equal(3_000n);
			expect(conversionFeeSats(253)).to.equal(759n);
			expect(conversionFeeSats(333)).to.equal(999n);
			expect(conversionFeeSats(334)).to.equal(1_002n);
			const f = facts();
			// A hundredth, and for the opener the commitment fee at 253 sat/kw
			// with one HTLC (288) and the two anchors (660), so it can take the
			// other side's payment (TF2). With no units to carry, no room.
			expect(conversionKeepMsat(true, 1_000_000n, f)).to.equal(10_948_000n);
			expect(conversionKeepMsat(false, 1_000_000n, f)).to.equal(10_000_000n);
			// At least 546 sats, and the larger dust limit where that is more.
			expect(conversionKeepMsat(false, 10_000n, f)).to.equal(546_000n);
			expect(
				conversionKeepMsat(
					false,
					10_000n,
					facts({ dustLimitSats: { opener: '354', acceptor: '600' } })
				)
			).to.equal(600_000n);
		});

		it('keeps, for the side that holds units, room for ten asset payments in a row on top of its reserve, and for the opener the fee with one HTLC (TF2)', () => {
			const f = facts();
			const keep = (opener: boolean, carrier = true): bigint =>
				conversionKeepMsat(opener, 1_000_000n, f, carrier);
			expect(CONVERSION_PAYMENT_ROOM).to.equal(10);
			// Its three parts at the fixtures: the reserve, a hundredth (the
			// payout floor at 253 sat/kw is 636); the room, ten carriers of
			// 355 sats; and the opener's commitment fee with one HTLC and the
			// anchors, 948.
			expect(keep(false, false)).to.equal(10_000_000n);
			expect(keep(false) - keep(false, false)).to.equal(3_550_000n);
			expect(keep(true) - keep(false)).to.equal(948_000n);
			expect(keep(true)).to.equal(14_498_000n);
			expect(keep(false)).to.equal(13_550_000n);
			// Without units the opener keeps the fee alone: no room.
			expect(keep(true, false) - keep(false, false)).to.equal(948_000n);
			// The carrier is just above the larger dust limit: 601 at 600.
			const unequal = facts({
				dustLimitSats: { opener: '354', acceptor: '600' }
			});
			expect(conversionKeepMsat(true, 1_000_000n, unequal, true)).to.equal(
				16_958_000n
			);
			expect(conversionKeepMsat(false, 1_000_000n, unequal, true)).to.equal(
				16_010_000n
			);
			expect(conversionKeepMsat(false, 1_000_000n, unequal)).to.equal(
				10_000_000n
			);
		});

		it('keeps the room on top of the payout floor where the floor sets the reserve, so ten carriers leave the output its recovery (TF2)', () => {
			// 150,000 sats at 5,000 sat/kw: a hundredth is 1,500, the revoked
			// floor at 20 sat/vB 3,390, the room 3,550, and the opener's fee
			// with one HTLC 6,360.
			const f = facts({
				commitmentFeeratePerKw: 5_000,
				parentValueSats: '150000'
			});
			const floor = payoutFloorSats(20, true);
			expect(floor).to.equal(3_390);
			expect(payoutFloorSats(20, false)).to.equal(3_270);
			const opener = conversionKeepMsat(true, 150_000n, f, true);
			const acceptor = conversionKeepMsat(false, 150_000n, f, true);
			expect(opener).to.equal(13_300_000n);
			expect(acceptor).to.equal(6_940_000n);
			// The taker's output after ten carriers, the opener's after its fee.
			const left = {
				opener: Number(opener / 1000n) - 3_550 - 6_360,
				acceptor: Number(acceptor / 1000n) - 3_550
			};
			expect(left).to.deep.equal({ opener: 3_390, acceptor: 3_390 });
			for (const sats of Object.values(left)) {
				expect(sats >= floor).to.equal(true);
				// One carrier more leaves it under the floor a round checks.
				expect(sats - 355 < payoutFloorSats(20, false)).to.equal(true);
			}
		});

		const TO_ASSET_GOLDEN = {
			opener:
				'{"version":1,"channelId":"' +
				CHANNEL +
				'","parent":{"txid":"' +
				TXID +
				'","outputIndex":1,"stateNumber":"7"},"direction":"to-asset","targetType":"0000000000000000000000000000000000000000000000000000000000000400","giver":"acceptor","candidate":{"dustLimitSats":{"opener":"354","acceptor":"354"},"maxAcceptedHtlcs":{"opener":483,"acceptor":483}},"contributions":{"opener":"0","acceptor":"0"},"units":{"holder":"acceptor","issuances":[{"assetId":"' +
				ASSET_HEX +
				'","amount":"582502"}]},"firstCommitment":{"commitmentFeeratePerKw":253,"balanceMsat":{"opener":"14498000","acceptor":"985502000"},"units":[{"assetId":"' +
				ASSET_HEX +
				'","opener":"582502","acceptor":"0"}]},"fees":{"fundingPayer":"acceptor","budgets":{"opener":"0","acceptor":"3000"},"feeratePerKw":1000},"agreement":{"reference":"' +
				'31'.repeat(32) +
				'","expiresAt":1120},"lockDepth":3}',
			acceptor:
				'{"version":1,"channelId":"' +
				CHANNEL +
				'","parent":{"txid":"' +
				TXID +
				'","outputIndex":1,"stateNumber":"7"},"direction":"to-asset","targetType":"0000000000000000000000000000000000000000000000000000000000000400","giver":"opener","candidate":{"dustLimitSats":{"opener":"354","acceptor":"354"},"maxAcceptedHtlcs":{"opener":483,"acceptor":483}},"contributions":{"opener":"0","acceptor":"0"},"units":{"holder":"opener","issuances":[{"assetId":"' +
				ASSET_HEX +
				'","amount":"383450"}]},"firstCommitment":{"commitmentFeeratePerKw":253,"balanceMsat":{"opener":"986450000","acceptor":"13550000"},"units":[{"assetId":"' +
				ASSET_HEX +
				'","opener":"0","acceptor":"383450"}]},"fees":{"fundingPayer":"opener","budgets":{"opener":"3000","acceptor":"0"},"feeratePerKw":1000},"agreement":{"reference":"' +
				'31'.repeat(32) +
				'","expiresAt":1120},"lockDepth":3}'
		};

		it('B1: to an asset, the taker buys the most units its balance pays for above its keep and the fee, built alike by either side in any role', () => {
			for (const takerRole of ['opener', 'acceptor'] as const) {
				const t = takerRole;
				const g = other(t);
				const built = new Set<string>();
				for (const side of ['taker', 'giver'] as const)
					for (const isInitiator of [true, false]) {
						const ctx = sideContext(t, side, { isInitiator });
						const quote = storedQuote(side === 'taker' ? 'peer' : 'local');
						const terms = conversionTermsOf(ctx, ctx.facts, quote);
						built.add(JSON.stringify(terms));
						const f = ctx.facts;
						const b = {
							opener: BigInt(f.balanceMsat.opener),
							acceptor: BigInt(f.balanceMsat.acceptor)
						};
						// The keep of the side that holds units: its room for ten
						// asset payments included (TF2).
						const keepT = conversionKeepMsat(
							t === 'opener',
							1_000_000n,
							f,
							true
						);
						const units = BigInt(terms.units.issuances[0].amount);
						const paid = worth(units) + 1000n * B;
						// The most: one unit more breaks the taker's keep.
						expect(b[t] - paid >= keepT).to.equal(true);
						expect(b[t] - (worth(units + 1n) + 1000n * B) < keepT).to.equal(
							true
						);
						expect(terms.giver).to.equal(g);
						expect(terms.units.holder).to.equal(g);
						expect(terms.fees.fundingPayer).to.equal(g);
						expect(terms.fees.budgets[g]).to.equal(String(B));
						expect(terms.fees.budgets[t]).to.equal('0');
						expect(terms.fees.feeratePerKw).to.equal(1_000);
						expect(terms.fees).not.to.have.property('withdrawalPayer');
						expect(terms.contributions).to.deep.equal({
							opener: '0',
							acceptor: '0'
						});
						const after = terms.firstCommitment.balanceMsat;
						expect(after[t]).to.equal(String(b[t] - paid));
						expect(after[g]).to.equal(String(b[g] + paid));
						expect(BigInt(after.opener) + BigInt(after.acceptor)).to.equal(
							1_000_000_000n
						);
						expect(terms.firstCommitment.units).to.deep.equal([
							t === 'opener'
								? { assetId: ASSET_HEX, opener: String(units), acceptor: '0' }
								: { assetId: ASSET_HEX, opener: '0', acceptor: String(units) }
						]);
						expect(terms.agreement).to.deep.equal({
							reference: '31'.repeat(32),
							expiresAt: 1_120
						});
						expect(terms.lockDepth).to.equal(3);
					}
				expect([...built]).to.deep.equal([TO_ASSET_GOLDEN[t]]);
			}
		});

		it('B1: at a rate where a unit is not a whole number of msat, still the most units within the keep', () => {
			const rate = { coefficient: 123_456_789n, scale: 3 };
			for (const takerRole of ['opener', 'acceptor'] as const) {
				const ctx = sideContext(takerRole, 'taker');
				const terms = conversionTermsOf(
					ctx,
					ctx.facts,
					storedQuote('peer', { rate })
				);
				const units = BigInt(terms.units.issuances[0].amount);
				const room =
					BigInt(ctx.facts.balanceMsat[takerRole]) -
					conversionKeepMsat(
						takerRole === 'opener',
						1_000_000n,
						ctx.facts,
						true
					) -
					1000n * B;
				expect(units > 0n).to.equal(true);
				expect(worth(units, rate) <= room).to.equal(true);
				expect(worth(units + 1n, rate) > room).to.equal(true);
			}
		});

		it('B2: to bitcoin, the taker sells every unit it holds less the fee, and the giver brings the least that keeps its reserve', () => {
			// The giver as acceptor holds 400,000 sat and pays 497,000: it
			// brings what keeps its hundredth at the larger capacity.
			const short = facts();
			for (const side of ['taker', 'giver'] as const) {
				const ctx = sideContext('opener', side, { direction: 'to-plain' });
				const terms = conversionTermsOf(
					ctx,
					short,
					storedQuote(side === 'taker' ? 'peer' : 'local', { toAsset: false }),
					sideLedger(side, 500_000n, 100_000n)
				);
				const y = worth(500_000n) - 1000n * B;
				expect(y).to.equal(497_000_000n);
				const c = BigInt(terms.contributions.acceptor);
				expect(c).to.equal(108_080n);
				expect(terms.contributions.opener).to.equal('0');
				const keep = (sats: bigint): bigint =>
					conversionKeepMsat(false, 1_000_000n + sats, short);
				expect(400_000_000n - y + 1000n * c >= keep(c)).to.equal(true);
				expect(400_000_000n - y + 1000n * (c - 1n) < keep(c - 1n)).to.equal(
					true
				);
				expect(terms.firstCommitment.balanceMsat).to.deep.equal({
					opener: String(600_000_000n + y),
					acceptor: String(400_000_000n - y + 1000n * c)
				});
				expect(terms.units).to.deep.equal({
					holder: 'acceptor',
					issuances: [{ assetId: ASSET_HEX, amount: '600000' }]
				});
				expect(terms.firstCommitment).not.to.have.property('units');
				expect(terms.fees).to.deep.equal({
					fundingPayer: 'acceptor',
					budgets: { opener: '0', acceptor: '3000' },
					feeratePerKw: 1_000,
					withdrawalPayer: 'acceptor'
				});
				expect(terms.direction).to.equal('to-plain');
			}
			// The giver as opener pays it from its balance and brings nothing.
			for (const side of ['taker', 'giver'] as const) {
				const ctx = sideContext('acceptor', side, { direction: 'to-plain' });
				const terms = conversionTermsOf(
					ctx,
					ctx.facts,
					storedQuote(side === 'taker' ? 'peer' : 'local', { toAsset: false }),
					sideLedger(side, 500_000n, 100_000n)
				);
				expect(terms.contributions).to.deep.equal({
					opener: '0',
					acceptor: '0'
				});
				expect(terms.firstCommitment.balanceMsat).to.deep.equal({
					opener: '103000000',
					acceptor: '897000000'
				});
				expect(terms.giver).to.equal('opener');
				expect(terms.fees.withdrawalPayer).to.equal('opener');
			}
			// The giver as opener, short of the units' worth: it brings what
			// keeps its hundredth at the larger capacity and the commitment fee
			// with one HTLC, so the taker can pay it at once (TF2).
			const poor = facts({
				balanceMsat: { opener: '10000000', acceptor: '990000000' }
			});
			for (const side of ['taker', 'giver'] as const) {
				const ctx = sideContext('acceptor', side, { direction: 'to-plain' });
				const terms = conversionTermsOf(
					ctx,
					poor,
					storedQuote(side === 'taker' ? 'peer' : 'local', { toAsset: false }),
					sideLedger(side, 500_000n, 100_000n)
				);
				const y = 497_000_000n;
				const c = BigInt(terms.contributions.opener);
				expect(c).to.equal(502_977n);
				expect(terms.contributions.acceptor).to.equal('0');
				const keep = (sats: bigint): bigint =>
					conversionKeepMsat(true, 1_000_000n + sats, poor);
				// A hundredth of 1,502,977 sats and the fee with one HTLC, 948.
				expect(keep(c)).to.equal(15_977_000n);
				expect(10_000_000n - y + 1000n * c).to.equal(keep(c));
				// 502,976 leaves it short.
				expect(10_000_000n - y + 1000n * (c - 1n) < keep(c - 1n)).to.equal(
					true
				);
				expect(terms.firstCommitment.balanceMsat).to.deep.equal({
					opener: '15977000',
					acceptor: String(990_000_000n + y)
				});
				expect(terms.fees.withdrawalPayer).to.equal('opener');
			}
		});

		it("B2: to bitcoin no unit stays on the channel, so a giver that lands at its keep on a small channel at a high feerate is not held to the payee's floor (TF2)", () => {
			// 20,000 sats at 5,000 sat/kw, the taker holding every sat and
			// selling 10,000 units at one a sat less the 3,000-sat fee to a giver
			// that holds no sat: the giver brings what keeps 546 sats and, when
			// it opened the channel, the fee with one HTLC, 6,360. Its output
			// after one carrier, 901 sats, is under the payout floor of 3,390,
			// which binds only to an asset.
			const floor = 1000n * BigInt(payoutFloorSats(20, true));
			for (const [takerRole, brings, lands] of [
				['opener', '7546', 546_000n],
				['acceptor', '13906', 6_906_000n]
			] as const) {
				const giverRole = other(takerRole);
				const small = facts({
					commitmentFeeratePerKw: 5_000,
					parentValueSats: '20000',
					balanceMsat: { [takerRole]: '20000000', [giverRole]: '0' } as {
						opener: string;
						acceptor: string;
					}
				});
				for (const side of ['taker', 'giver'] as const) {
					const row = `the taker the ${takerRole}, the ${side}`;
					const terms = conversionTermsOf(
						sideContext(takerRole, side, { direction: 'to-plain' }),
						small,
						storedQuote(side === 'taker' ? 'peer' : 'local', {
							toAsset: false
						}),
						sideLedger(side, 10_000n, 100n)
					);
					expect(terms.contributions[giverRole], row).to.equal(brings);
					expect(terms.contributions[takerRole], row).to.equal('0');
					expect(terms.firstCommitment.balanceMsat[giverRole], row).to.equal(
						String(lands)
					);
					expect(lands, row).to.equal(
						conversionKeepMsat(
							giverRole === 'opener',
							20_000n + BigInt(brings),
							small
						)
					);
					// The payee's floor, were it asked to bitcoin, would refuse it.
					expect(
						lands + 355_000n - (giverRole === 'opener' ? 6_360_000n : 0n) <
							floor,
						row
					).to.equal(true);
				}
			}
		});

		it('B3: refuses, in its order, balances that do not add up, a ledger not at the state, a held ledger, several issuances, another asset, nothing to trade, past the fill, and a giver below its reserve', () => {
			const x = {
				balances: 'Asset conversion parent balances do not add up',
				ledger: "Asset conversion host ledger is not at the parent's state",
				held: 'Funding reorganization is awaiting reconciliation',
				several: 'Asset conversion of several issuances needs a later version',
				another: 'Asset conversion quote names another asset',
				nothing: 'Asset conversion has nothing to trade',
				exceeds: 'Asset conversion exceeds its quote',
				reserve: "Asset conversion would breach the quote giver's reserve"
			};
			const toAsset = (
				f: IAssetConversionParentFacts,
				options: ConversionQuoteOptions = {}
			): string | undefined =>
				refusalOf(() =>
					conversionTermsOf(
						sideContext('opener', 'taker'),
						f,
						storedQuote('peer', options)
					)
				);
			const toBitcoin = (
				ledger: ConversionLedger | undefined,
				f = facts(),
				options: ConversionQuoteOptions = {}
			): string | undefined =>
				refusalOf(() =>
					conversionTermsOf(
						sideContext('opener', 'taker', { direction: 'to-plain' }),
						f,
						storedQuote('peer', { toAsset: false, ...options }),
						ledger
					)
				);
			const ok = sideLedger('taker', 500_000n, 100_000n);
			const off = facts({
				balanceMsat: { opener: '600000000', acceptor: '400000001' }
			});
			expect(toAsset(off)).to.equal(x.balances);
			// First, before the ledger is read.
			expect(toBitcoin(undefined, off)).to.equal(x.balances);
			for (const ledger of [
				undefined,
				{ view: undefined, seed: 0n },
				{ ...ok, view: { ...ok.view!, unreadable: true as const } },
				// An unreadable view lists no issuance: the ledger is refused first.
				{
					...ok,
					view: { ...ok.view!, unreadable: true as const, issuances: [] }
				},
				{ ...ok, view: { ...ok.view!, head: undefined } },
				{
					...ok,
					view: {
						...ok.view!,
						head: { stateNumber: 6n, digest: Buffer.alloc(32) }
					}
				},
				{
					...ok,
					view: {
						...ok.view!,
						fundings: [...ok.view!.fundings, ...ok.view!.fundings]
					}
				}
			])
				expect(toBitcoin(ledger)).to.equal(x.ledger);
			// A held view (#2151 T5b4c), where a converted channel refused.
			expect(toBitcoin({ ...ok, view: { ...ok.view!, held: true } })).to.equal(
				x.held
			);
			const two = ledgerView([
				{ local: 1n, peer: 1n },
				{ assetId: OTHER_ASSET, local: 1n, peer: 1n }
			]);
			// The held guard first, then several, then another.
			expect(toBitcoin({ view: { ...two, held: true }, seed: 0n })).to.equal(
				x.held
			);
			expect(toBitcoin({ view: two, seed: 0n })).to.equal(x.several);
			expect(
				toBitcoin({
					view: ledgerView([
						{ assetId: OTHER_ASSET, local: 500_000n, peer: 0n }
					]),
					seed: 0n
				})
			).to.equal(x.another);
			// Nothing to trade: no unit to an asset, and no unit, or under a
			// satoshi past the fee, to bitcoin.
			expect(
				toAsset(
					facts({
						balanceMsat: { opener: '17498000', acceptor: '982502000' }
					})
				)
			).to.equal(x.nothing);
			expect(
				toAsset(
					facts({
						balanceMsat: { opener: '17499000', acceptor: '982501000' }
					})
				)
			).to.equal(undefined);
			expect(toBitcoin(sideLedger('taker', 0n, 100_000n))).to.equal(x.nothing);
			expect(toBitcoin(sideLedger('taker', 3_000n, 100_000n))).to.equal(
				x.nothing
			);
			expect(toBitcoin(sideLedger('taker', 3_001n, 100_000n))).to.equal(
				undefined
			);
			// Past the fill, before the reserve.
			expect(toAsset(facts(), { fill: 582_501n })).to.equal(x.exceeds);
			expect(toAsset(facts(), { fill: 582_502n })).to.equal(undefined);
			expect(toBitcoin(ok, facts(), { fill: 499_999_999n })).to.equal(
				x.exceeds
			);
			expect(toBitcoin(ok, facts(), { fill: 500_000_000n })).to.equal(
				undefined
			);
			// A giver that opened and holds nothing, at a commitment feerate
			// whose fee its balance after the trade cannot keep. At 620,000
			// sat/kw the taker still buys one unit above its keep, its units'
			// carrier included (#2151 T3a); at 1,000,000 that keep leaves it
			// nothing to buy (CR1, lightning-conversion-exits.test.ts).
			const giverOpens = (fill?: bigint): string | undefined =>
				refusalOf(() =>
					conversionTermsOf(
						sideContext('acceptor', 'taker'),
						facts({
							commitmentFeeratePerKw: 620_000,
							balanceMsat: { opener: '0', acceptor: '1000000000' }
						}),
						storedQuote('peer', {
							rate: { coefficient: 166n, scale: 0 },
							feeratePerKw: 253,
							...(fill === undefined ? {} : { fill })
						})
					)
				);
			expect(giverOpens()).to.equal(x.reserve);
			expect(giverOpens(0n)).to.equal(x.exceeds);
		});

		it("B3: to an asset, a giver that opened the channel keeps the commitment fee with one HTLC, so it can take the taker's first payment, to the sat (TF2)", () => {
			const reserve = "Asset conversion would breach the quote giver's reserve";
			// The taker the acceptor holds every sat at 253 sat/kw, the quote at
			// 253 sat/kw (fee 759): it keeps 636, the payout floor, and 3,550.
			const build = (sats: bigint): IAssetConversionTerms =>
				conversionTermsOf(
					sideContext('acceptor', 'taker'),
					facts({
						parentValueSats: String(sats),
						balanceMsat: { opener: '0', acceptor: String(1000n * sats) }
					}),
					storedQuote('peer', { feeratePerKw: 253 })
				);
			// A sat less and the giver lands a sat short.
			expect(refusalOf(() => build(5_679n))).to.equal(reserve);
			const terms = build(5_680n);
			expect(terms.units.issuances[0].amount).to.equal('735');
			// The giver lands at its 546 and the fee with one HTLC, 948.
			expect(terms.firstCommitment.balanceMsat.opener).to.equal('1494000');
			expect(
				conversionKeepMsat(true, 5_680n, facts({ parentValueSats: '5680' }))
			).to.equal(1_494_000n);
		});

		/**
		 * At 5,000 sat/kw and dust 354, the taker of `takerRole` holding every
		 * one of `sats`, the quote at 253 sat/kw (fee 759), one unit a sat.
		 */
		const payeeBuild = (
			takerRole: 'opener' | 'acceptor',
			sats: bigint
		): IAssetConversionTerms =>
			conversionTermsOf(
				sideContext(takerRole, 'taker'),
				facts({
					commitmentFeeratePerKw: 5_000,
					parentValueSats: String(sats),
					balanceMsat:
						takerRole === 'opener'
							? { opener: String(1000n * sats), acceptor: '0' }
							: { opener: '0', acceptor: String(1000n * sats) }
				}),
				storedQuote('peer', { feeratePerKw: 253 })
			);
		const payee = {
			// The taker keeps 13,300 and buys 2,276 units; the giver acceptor's
			// output after one carrier, 3,035 + 355, is the floor.
			opener: {
				units: '2276',
				balanceMsat: { opener: '13300000', acceptor: '3035000' },
				output: 3_035 + 355
			},
			// The taker keeps 6,940 and buys 8,636 units; the giver opener's
			// output after one carrier and the fee with one HTLC, 9,395 + 355
			// - 6,360, is the floor.
			acceptor: {
				units: '8636',
				balanceMsat: { opener: '9395000', acceptor: '6940000' },
				output: 9_395 + 355 - 6_360
			}
		};
		for (const takerRole of ['opener', 'acceptor'] as const)
			it(`B3: to an asset, a giver is refused whose output, once the taker's first payment brings it units and while its next is pending, could not pay their recovery, the taker the ${takerRole} (TF2)`, () => {
				expect(refusalOf(() => payeeBuild(takerRole, 16_334n))).to.equal(
					"Asset conversion would breach the quote giver's reserve"
				);
				const terms = payeeBuild(takerRole, 16_335n);
				const want = payee[takerRole];
				expect(terms.units.issuances[0].amount).to.equal(want.units);
				expect(terms.firstCommitment.balanceMsat).to.deep.equal(
					want.balanceMsat
				);
				expect(want.output).to.equal(payoutFloorSats(20, true));
			});

		it("B3: the payee's floor takes the first payment's carrier at the larger dust limit, 601 sats at dust limits of 354 and 600 (TF2)", () => {
			// At 5,000 sat/kw the taker keeps the floor, 3,390, ten 601-sat
			// carriers and, when it opened the channel, the fee with one HTLC,
			// 6,360; the giver lands where one 601-sat carrier brings its output
			// to the floor, at 18,549 sats in either role.
			const build = (
				takerRole: 'opener' | 'acceptor',
				sats: bigint
			): IAssetConversionTerms =>
				conversionTermsOf(
					sideContext(takerRole, 'taker'),
					facts({
						commitmentFeeratePerKw: 5_000,
						dustLimitSats: { opener: '354', acceptor: '600' },
						parentValueSats: String(sats),
						balanceMsat:
							takerRole === 'opener'
								? { opener: String(1000n * sats), acceptor: '0' }
								: { opener: '0', acceptor: String(1000n * sats) }
					}),
					storedQuote('peer', { feeratePerKw: 253 })
				);
			const floor = payoutFloorSats(20, true);
			for (const [takerRole, balanceMsat, output] of [
				['opener', { opener: '15760000', acceptor: '2789000' }, 2_789 + 601],
				[
					'acceptor',
					{ opener: '9149000', acceptor: '9400000' },
					9_149 + 601 - 6_360
				]
			] as const) {
				expect(
					build(takerRole, 18_549n).firstCommitment.balanceMsat,
					takerRole
				).to.deep.equal(balanceMsat);
				expect(output, takerRole).to.equal(floor);
				// A 355-sat carrier would leave it short there.
				expect(output - 601 + 355 < floor, takerRole).to.equal(true);
				expect(
					refusalOf(() => build(takerRole, 18_548n)),
					takerRole
				).to.equal("Asset conversion would breach the quote giver's reserve");
			}
		});

		it('B3: a channel with a conversion era row is refused to bitcoin through the host', async () => {
			const taker = await conversionSide();
			taker.ledger(true, [{ assetId: ASSET, local: 500_000n, peer: 100_000n }]);
			taker.book.put(conversionAccepted(GIVER, { toAsset: false }), 'peer');
			const ctx = sideContext('opener', 'taker', { direction: 'to-plain' });
			const { attempt: _attempt, ...start } = ctx;
			const reference = Buffer.alloc(32, 0x31);
			const terms = await taker.host.conversionTerms(start, { reference });
			expect(terms.units.issuances).to.deep.equal([
				{ assetId: ASSET_HEX, amount: '600000' }
			]);
			taker.store.transaction((tx) =>
				tx.put(conversionEraKey(CHANNEL), '"era"')
			);
			// An era row that does not read: the current era's view is
			// unreadable (#2151 T5b4c), where any era row refused as converted.
			expect(
				await failure(taker.host.conversionTerms(start, { reference }))
			).to.equal("Asset conversion host ledger is not at the parent's state");
		});
	});

	describe('verifyConversionTerms', () => {
		const ID = Buffer.alloc(32, 0xa1).toString('hex');
		const REFERENCE = Buffer.alloc(32, 0x31);
		/** The taker's terms as it starts them, opening the channel, to an asset. */
		const takerTerms = (
			options: ConversionQuoteOptions = {},
			direction: 'to-asset' | 'to-plain' = 'to-asset'
		): IAssetConversionTerms => {
			const ctx = sideContext('opener', 'taker', { direction });
			return conversionTermsOf(
				ctx,
				ctx.facts,
				storedQuote('peer', options),
				direction === 'to-plain'
					? sideLedger('taker', 500_000n, 100_000n)
					: undefined
			);
		};
		const digestOf = (terms: IAssetConversionTerms): Buffer =>
			conversionTermsDigest(JSON.stringify(terms));
		/** The giver, acceptor and not the initiator, with the quote and the units it sells. */
		const giver = async (
			options: ConversionQuoteOptions = {},
			units = 1_000_000n
		): Promise<ConversionSide> => {
			const side = await conversionSide();
			side.book.put(conversionAccepted(TAKER, options), 'local');
			side.records = ownedRecords(units);
			return side;
		};
		const giverContext = (
			over: Partial<IAssetConversionTermsContext> = {}
		): IAssetConversionTermsContext => sideContext('opener', 'giver', over);
		/** The decline's texts: what onError was told and what was kept. */
		const declined = (
			side: ConversionSide
		): { said: string[]; kept?: string } => ({
			said: side.errors.map((error) => {
				expect((error as TapError).code).to.equal(
					'ERR_BEIGNET_LN_CONVERSION_REFUSED'
				);
				return textOf(error);
			}),
			kept: side.host.takeKept(CHANNEL)
		});

		it('V1: true records the attempt verified with its reference, digest and role, its terms and its quote used, in one write', async () => {
			const side = await giver();
			const terms = takerTerms();
			const digest = digestOf(terms);
			expect(
				await side.host.verifyConversionTerms(giverContext(), terms, digest)
			).to.equal(true);
			const ctx = giverContext();
			expect(side.conversionRows()).to.deep.equal({
				[conversionAttemptKey(ID)]: JSON.stringify({
					version: 1,
					attempt: ID,
					channelId: CHANNEL,
					peer: TAKER_HEX,
					isInitiator: false,
					isOpener: false,
					direction: 'to-asset',
					parent: ctx.parent,
					state: 'verified',
					reference: REFERENCE.toString('hex'),
					termsDigest: digest.toString('hex'),
					role: 'giver',
					// The quote's rate, kept for the trade (#2151 T2a): to an
					// asset there are no taker's units to keep.
					rate: { coefficient: '100000000', scale: 0 }
				}),
				[conversionTermsKey(ID)]: JSON.stringify(terms),
				[conversionQuoteUseKey(TAKER_HEX, REFERENCE.toString('hex'))]:
					JSON.stringify({ version: 1, attempt: ID })
			});
			expect(declined(side)).to.deep.equal({ said: [], kept: undefined });
		});

		it('V1: a store fault in that write rejects, and is no decline', async () => {
			const side = await giver();
			const terms = takerTerms();
			side.backend.broken = 'set';
			try {
				expect(
					await failure(
						side.host.verifyConversionTerms(
							giverContext(),
							terms,
							digestOf(terms)
						)
					)
				).to.equal("the node's storage refused a write");
			} finally {
				side.backend.broken = undefined;
			}
			expect(side.conversionRows()).to.deep.equal({});
			expect(declined(side)).to.deep.equal({ said: [], kept: undefined });
		});

		it('V1: each check declines with its text, said and kept, and writes nothing', async () => {
			const x = {
				notReady: 'asset channels have not started on this wallet',
				context: 'Invalid asset conversion context',
				digest: 'Asset conversion terms digest differs from the terms',
				abandoned: 'Asset conversion attempt was abandoned',
				recorded: 'Asset conversion attempt is already recorded',
				noQuote: 'Asset conversion names no conversion quote of this peer',
				otherQuote: 'Asset conversion quote names another channel or direction',
				used: 'Asset conversion quote was used',
				expired: 'Asset conversion agreement has expired',
				takerOnly: 'Asset conversion quote is started only by its taker',
				differ: 'Asset conversion terms differ from the quote',
				tooFew: 'Asset conversion giver holds too few units to sell',
				ledger: "Asset conversion host ledger is not at the parent's state"
			};
			const terms = takerTerms();
			const digest = digestOf(terms);
			const cases: {
				text: string;
				side: () => Promise<ConversionSide>;
				ctx?: IAssetConversionTermsContext;
				terms?: IAssetConversionTerms;
				/** The given terms' own digest when left out; null for none. */
				digest?: Buffer | null;
				/** The channel the text is kept for, when not the context's. */
				channel?: string;
				seeded?: (side: ConversionSide) => void;
			}[] = [
				{
					text: x.notReady,
					side: async (): Promise<ConversionSide> => {
						const side = await conversionSide({ linked: false });
						side.book.put(conversionAccepted(TAKER), 'local');
						side.records = ownedRecords(1_000_000n);
						return side;
					}
				},
				{
					text: x.notReady,
					side: async (): Promise<ConversionSide> => {
						const side = await conversionSide({ attached: false });
						side.book.put(conversionAccepted(TAKER), 'local');
						return side;
					}
				},
				{
					text: x.context,
					side: () => giver(),
					ctx: giverContext({ channelId: 'cd' }),
					channel: 'cd'
				},
				{
					text: x.context,
					side: () => giver(),
					ctx: { ...giverContext(), facts: undefined as never }
				},
				{ text: x.digest, side: () => giver(), digest: Buffer.alloc(32) },
				{ text: x.digest, side: () => giver(), digest: null },
				// Terms changed after their digest was taken.
				{
					text: x.digest,
					side: () => giver(),
					terms: { ...terms, lockDepth: 4 },
					digest
				},
				{
					text: x.noQuote,
					side: () => giver(),
					terms: {
						...terms,
						agreement: { ...terms.agreement, reference: '32'.repeat(32) }
					}
				},
				{
					text: x.noQuote,
					side: () => giver(),
					terms: {
						...terms,
						agreement: { ...terms.agreement, reference: '31' }
					}
				},
				// The quote of another peer, and a quote of no conversion.
				{
					text: x.noQuote,
					side: () => giver(),
					ctx: giverContext({ peer: GIVER_HEX })
				},
				{ text: x.noQuote, side: () => giver({ plain: true }) },
				{
					text: x.otherQuote,
					side: () => giver({ channelId: 'ef'.repeat(32) })
				},
				{ text: x.otherQuote, side: () => giver({ toAsset: false }) },
				{
					text: x.used,
					side: () => giver(),
					seeded: (side): void =>
						side.store.transaction((tx) =>
							tx.put(
								conversionQuoteUseKey(TAKER_HEX, REFERENCE.toString('hex')),
								JSON.stringify({ version: 1, attempt: 'ef'.repeat(32) })
							)
						)
				},
				{
					text: x.expired,
					side: () => giver(),
					seeded: (side): void => {
						side.clock.now = NOW + 120n;
					}
				},
				// A quote this side took confirms only this side's start.
				{
					text: x.takerOnly,
					side: async (): Promise<ConversionSide> => {
						const side = await conversionSide();
						side.book.put(conversionAccepted(GIVER), 'peer');
						return side;
					},
					ctx: sideContext('opener', 'taker', { isInitiator: false })
				},
				{
					text: x.differ,
					side: () => giver(),
					terms: {
						...terms,
						fees: { ...terms.fees, budgets: { opener: '0', acceptor: '3001' } }
					}
				},
				{
					text: x.differ,
					side: () => giver(),
					terms: { ...terms, lockDepth: 4 }
				},
				// A refusal of the build is a decline at its check.
				{
					text: x.ledger,
					side: async (): Promise<ConversionSide> => {
						const side = await giver({ toAsset: false });
						return side;
					},
					ctx: giverContext({ direction: 'to-plain' }),
					terms: takerTerms({ toAsset: false }, 'to-plain')
				},
				{ text: x.tooFew, side: () => giver({}, 582_501n) },
				// A use row that does not read refuses, failing closed.
				{
					text: 'Unreadable asset conversion quote use',
					side: () => giver(),
					seeded: (side): void =>
						side.store.transaction((tx) =>
							tx.put(
								conversionQuoteUseKey(TAKER_HEX, REFERENCE.toString('hex')),
								'{"version":1}'
							)
						)
				}
			];
			for (const [index, c] of cases.entries()) {
				const side = await c.side();
				c.seeded?.(side);
				const given = c.terms ?? terms;
				const before = side.conversionRows();
				const answer = await side.host.verifyConversionTerms(
					c.ctx ?? giverContext(),
					given,
					c.digest === null
						? (undefined as unknown as Buffer)
						: (c.digest ?? digestOf(given))
				);
				expect(answer, `case ${index}`).to.equal(false);
				expect(side.conversionRows(), `case ${index}`).to.deep.equal(before);
				expect(
					side.errors.map((error) => [(error as TapError).code, textOf(error)]),
					`case ${index}`
				).to.deep.equal([['ERR_BEIGNET_LN_CONVERSION_REFUSED', c.text]]);
				expect(
					side.host.takeKept(c.channel ?? CHANNEL),
					`case ${index}`
				).to.equal(c.text);
			}
			// A record of the attempt declines it, abandoned or not.
			for (const [state, text] of [
				['abandoned', x.abandoned],
				['verified', x.recorded]
			] as const) {
				const side = await giver();
				const ctx = giverContext();
				side.store.transaction((tx) =>
					tx.put(
						conversionAttemptKey(ID),
						JSON.stringify({
							version: 1,
							attempt: ID,
							channelId: CHANNEL,
							peer: TAKER_HEX,
							isInitiator: false,
							isOpener: false,
							direction: 'to-asset',
							parent: ctx.parent,
							state
						})
					)
				);
				const before = side.conversionRows();
				expect(
					await side.host.verifyConversionTerms(ctx, terms, digest)
				).to.equal(false);
				expect(side.conversionRows()).to.deep.equal(before);
				expect(declined(side)).to.deep.equal({ said: [text], kept: text });
			}
		});

		it('V1: a throw before the write is a decline, the wallet read included', async () => {
			const side = await giver();
			side.wallet.stores.assets.listAssets = async (): Promise<never> => {
				throw Error('assets unreadable');
			};
			const terms = takerTerms();
			expect(
				await side.host.verifyConversionTerms(
					giverContext(),
					terms,
					digestOf(terms)
				)
			).to.equal(false);
			expect(side.conversionRows()).to.deep.equal({});
			expect(declined(side)).to.deep.equal({
				said: ['assets unreadable'],
				kept: 'assets unreadable'
			});
		});

		it('V2: the tell after a decline writes nothing; an attempt never declined still gets its tombstone', async () => {
			const side = await giver();
			const terms = takerTerms();
			const ctx = giverContext();
			// Declined at the digest, then at the quote, then at the build.
			for (const [attempt, given, digest] of [
				[0xa1, terms, Buffer.alloc(32)],
				[
					0xa2,
					{
						...terms,
						agreement: { ...terms.agreement, reference: '32'.repeat(32) }
					},
					undefined
				],
				[0xa3, { ...terms, lockDepth: 4 }, undefined]
			] as const) {
				const at = { ...ctx, attempt: Buffer.alloc(32, attempt) };
				expect(
					await side.host.verifyConversionTerms(
						at,
						given,
						digest ?? digestOf(given)
					)
				).to.equal(false);
				await side.host.abandonConversion(at, 'declined');
				expect(side.conversionRows()).to.deep.equal({});
			}
			// One that was not declined is abandoned as before.
			const never = { ...ctx, attempt: Buffer.alloc(32, 0xa9) };
			await side.host.abandonConversion(never, 'unknown');
			const id = never.attempt.toString('hex');
			// Its releases were made at once, under the attached wallet.
			expect(Object.keys(side.conversionRows())).to.deep.equal([
				conversionAttemptKey(id)
			]);
			// The set is taken from once: a second tell of a declined id is
			// answered as T1a answers one.
			const again = { ...ctx, attempt: Buffer.alloc(32, 0xa1) };
			await side.host.abandonConversion(again, 'again');
			expect(side.conversionRows()).to.have.property(
				conversionAttemptKey(again.attempt.toString('hex'))
			);
		});

		it('V2: remembers the last 1,024 declined attempts', async () => {
			const side = await giver();
			const terms = takerTerms();
			const at = (n: number): IAssetConversionTermsContext => {
				const attempt = Buffer.alloc(32);
				attempt.writeUInt32BE(n, 28);
				return giverContext({ attempt });
			};
			for (let n = 0; n <= 1_024; n++)
				expect(
					await side.host.verifyConversionTerms(at(n), terms, Buffer.alloc(32))
				).to.equal(false);
			// The first has gone from the set: its tell writes a tombstone.
			await side.host.abandonConversion(at(0), 'oldest');
			await side.host.abandonConversion(at(1), 'kept');
			await side.host.abandonConversion(at(1_024), 'newest');
			expect(Object.keys(side.conversionRows())).to.deep.equal([
				conversionAttemptKey(at(0).attempt.toString('hex'))
			]);
		});

		it('V1: of two attempts on one quote while the giver reads its assets, the second declines at its write', async () => {
			const side = await giver();
			const terms = takerTerms();
			let open!: () => void;
			side.gate = new Promise<void>((resolve) => (open = resolve));
			const [first, second] = [0xa1, 0xa2].map((byte) =>
				side.host.verifyConversionTerms(
					giverContext({ attempt: Buffer.alloc(32, byte) }),
					terms,
					digestOf(terms)
				)
			);
			for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
			open();
			expect([await first, await second]).to.deep.equal([true, false]);
			const rows = side.conversionRows();
			expect(
				JSON.parse(
					rows[conversionQuoteUseKey(TAKER_HEX, REFERENCE.toString('hex'))]
				)
			).to.deep.equal({ version: 1, attempt: ID });
			expect(rows).not.to.have.property(
				conversionAttemptKey(Buffer.alloc(32, 0xa2).toString('hex'))
			);
			expect(declined(side)).to.deep.equal({
				said: ['Asset conversion quote was used'],
				kept: 'Asset conversion quote was used'
			});
			// Declined for a reason of its own: its tell writes nothing.
			await side.host.abandonConversion(
				giverContext({ attempt: Buffer.alloc(32, 0xa2) }),
				'declined'
			);
			expect(Object.keys(side.conversionRows()).sort()).to.deep.equal(
				Object.keys(rows).sort()
			);
		});

		it('the store refuses a record whose reference, digest or role does not read', async () => {
			const side = await giver();
			const ctx = giverContext();
			const base = {
				version: 1,
				attempt: ID,
				channelId: CHANNEL,
				peer: TAKER_HEX,
				isInitiator: false,
				isOpener: false,
				direction: 'to-asset',
				parent: ctx.parent,
				state: 'verified',
				reference: '31'.repeat(32),
				termsDigest: 'ab'.repeat(32),
				role: 'giver'
			};
			const read = async (row: unknown): Promise<string | undefined> => {
				side.store.transaction((tx) =>
					tx.put(conversionAttemptKey(ID), JSON.stringify(row))
				);
				return failure(side.host.abandonConversion(ctx, 'read'));
			};
			expect(await read(base)).to.equal(undefined);
			for (const bad of [
				{ reference: '31' },
				{ reference: 'AB'.repeat(32) },
				{ termsDigest: 'ab'.repeat(31) },
				{ termsDigest: 7 },
				{ role: 'opener' },
				{ role: null }
			])
				expect(await read({ ...base, ...bad }), JSON.stringify(bad)).to.equal(
					'Unreadable asset conversion record'
				);
		});

		it('V2: an abandon while the giver reads its assets leaves its tombstone, and the verify then declines', async () => {
			const side = await giver();
			const terms = takerTerms();
			let open!: () => void;
			side.gate = new Promise<void>((resolve) => (open = resolve));
			const verifying = side.host.verifyConversionTerms(
				giverContext(),
				terms,
				digestOf(terms)
			);
			for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
			await side.host.abandonConversion(giverContext(), 'tx_abort');
			open();
			expect(await verifying).to.equal(false);
			const rows = side.conversionRows();
			expect(Object.keys(rows)).to.deep.equal([conversionAttemptKey(ID)]);
			expect(JSON.parse(rows[conversionAttemptKey(ID)]).state).to.equal(
				'abandoned'
			);
			expect(declined(side)).to.deep.equal({
				said: ['Asset conversion attempt was abandoned'],
				kept: 'Asset conversion attempt was abandoned'
			});
		});
	});

	describe('T1: two hosts over two stores', () => {
		const REFERENCE = Buffer.alloc(32, 0x31);
		/** A taker and a giver holding the same quote, and to bitcoin the same ledger. */
		const pair = async (
			toAsset: boolean,
			takerRole: 'opener' | 'acceptor'
		): Promise<{ taker: ConversionSide; giver: ConversionSide }> => {
			const taker = await conversionSide();
			const giver = await conversionSide();
			const options = { toAsset };
			taker.book.put(conversionAccepted(GIVER, options), 'peer');
			giver.book.put(conversionAccepted(TAKER, options), 'local');
			giver.records = ownedRecords(1_000_000n);
			if (!toAsset) {
				taker.ledger(takerRole === 'opener', [
					{ assetId: ASSET, local: 500_000n, peer: 100_000n }
				]);
				giver.ledger(takerRole !== 'opener', [
					{ assetId: ASSET, local: 100_000n, peer: 500_000n }
				]);
			}
			return { taker, giver };
		};
		const contexts = (
			toAsset: boolean,
			takerRole: 'opener' | 'acceptor',
			starter: 'taker' | 'giver' = 'taker'
		): {
			taker: IAssetConversionTermsContext;
			giver: IAssetConversionTermsContext;
		} => {
			const direction = toAsset ? 'to-asset' : 'to-plain';
			return {
				taker: sideContext(takerRole, 'taker', {
					direction,
					isInitiator: starter === 'taker'
				}),
				giver: sideContext(takerRole, 'giver', {
					direction,
					isInitiator: starter === 'giver'
				})
			};
		};
		const startOf = (
			ctx: IAssetConversionTermsContext
		): Omit<IAssetConversionTermsContext, 'attempt'> => {
			const { attempt: _attempt, ...rest } = ctx;
			return rest;
		};

		for (const toAsset of [true, false])
			for (const takerRole of ['opener', 'acceptor'] as const)
				it(`the taker's start and the giver's rebuild give equal bytes, ${toAsset ? 'to an asset' : 'to bitcoin'}, the taker the ${takerRole}`, async () => {
					const { taker, giver } = await pair(toAsset, takerRole);
					const ctx = contexts(toAsset, takerRole);
					const terms = await taker.host.conversionTerms(startOf(ctx.taker), {
						reference: REFERENCE
					});
					const bytes = JSON.stringify(terms);
					const digest = conversionTermsDigest(bytes);
					expect(terms.giver).to.equal(other(takerRole));
					expect(
						await taker.host.verifyConversionTerms(ctx.taker, terms, digest)
					).to.equal(true);
					expect(
						await giver.host.verifyConversionTerms(ctx.giver, terms, digest)
					).to.equal(true);
					const id = ctx.taker.attempt.toString('hex');
					for (const [side, role] of [
						[taker, 'taker'],
						[giver, 'giver']
					] as const) {
						const rows = side.conversionRows();
						expect(rows[conversionTermsKey(id)]).to.equal(bytes);
						expect(JSON.parse(rows[conversionAttemptKey(id)])).to.include({
							state: 'verified',
							role,
							reference: REFERENCE.toString('hex'),
							termsDigest: digest.toString('hex')
						});
					}
					expect(taker.errors).to.deep.equal([]);
					expect(giver.errors).to.deep.equal([]);
				});

		for (const toAsset of [true, false])
			it(`the giver's own start builds the same bytes, and its taker declines it, writing nothing, ${toAsset ? 'to an asset' : 'to bitcoin'}`, async () => {
				for (const takerRole of ['opener', 'acceptor'] as const) {
					const { taker, giver } = await pair(toAsset, takerRole);
					const asTaker = contexts(toAsset, takerRole);
					const asGiver = contexts(toAsset, takerRole, 'giver');
					const takers = await taker.host.conversionTerms(
						startOf(asTaker.taker),
						{ reference: REFERENCE }
					);
					const givers = await giver.host.conversionTerms(
						startOf(asGiver.giver),
						{ reference: REFERENCE }
					);
					expect(JSON.stringify(givers)).to.equal(JSON.stringify(takers));
					expect(
						await taker.host.verifyConversionTerms(
							asGiver.taker,
							givers,
							conversionTermsDigest(JSON.stringify(givers))
						)
					).to.equal(false);
					expect(taker.conversionRows()).to.deep.equal({});
					expect(taker.errors.map(textOf)).to.deep.equal([
						'Asset conversion quote is started only by its taker'
					]);
					// Its tell writes nothing either.
					await taker.host.abandonConversion(asGiver.taker, 'declined');
					expect(taker.conversionRows()).to.deep.equal({});
				}
			});

		it('the start keeps the text of a decline of its own for the channel, and a clear forgets it', async () => {
			const { taker } = await pair(true, 'opener');
			const ctx = contexts(true, 'opener');
			taker.host.clearKept(CHANNEL);
			expect(
				await failure(
					taker.host.conversionTerms(startOf(ctx.taker), {
						reference: Buffer.alloc(32, 0x32)
					})
				)
			).to.equal('Asset conversion names no conversion quote of this peer');
			expect(taker.host.takeKept(CHANNEL)).to.equal(
				'Asset conversion names no conversion quote of this peer'
			);
			expect(taker.host.takeKept(CHANNEL)).to.equal(undefined);
			await failure(
				taker.host.conversionTerms(startOf(ctx.taker), {
					reference: Buffer.alloc(31, 0x31)
				})
			);
			taker.host.clearKept(CHANNEL);
			expect(taker.host.takeKept(CHANNEL)).to.equal(undefined);
			// A used quote, and one whose time is over, start nothing.
			taker.store.transaction((tx) =>
				tx.put(
					conversionQuoteUseKey(GIVER_HEX, REFERENCE.toString('hex')),
					JSON.stringify({ version: 1, attempt: 'ef'.repeat(32) })
				)
			);
			expect(
				await failure(
					taker.host.conversionTerms(startOf(ctx.taker), {
						reference: REFERENCE
					})
				)
			).to.equal('Asset conversion quote was used');
			const fresh = await pair(true, 'opener');
			fresh.taker.clock.now = NOW + 120n;
			expect(
				await failure(
					fresh.taker.host.conversionTerms(startOf(ctx.taker), {
						reference: REFERENCE
					})
				)
			).to.equal('Asset conversion agreement has expired');
			taker.host.clearKept(CHANNEL);
			// conversionTerms writes nothing, and says nothing to onError.
			expect(Object.keys(taker.conversionRows())).to.deep.equal([
				conversionQuoteUseKey(GIVER_HEX, REFERENCE.toString('hex'))
			]);
			expect(taker.errors).to.deep.equal([]);
			// Before a link or a wallet it declines NotReady.
			const unlinked = await conversionSide({ linked: false });
			let code: string | undefined;
			try {
				await unlinked.host.conversionTerms(startOf(ctx.taker), {
					reference: REFERENCE
				});
			} catch (error) {
				code = (error as TapError).code;
			}
			expect(code).to.equal('ERR_BEIGNET_LN_NOT_READY');
		});
	});
});
