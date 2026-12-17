import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { lightning } from 'ts-tap';
import { createAssetLightningHost } from '../src/lightning';
import { internals, type Features } from './lightning-engine-internals';

// As in lightning-profile-engine.test.ts: run alone on an engine resolved
// outside the checkout, nothing else gives this bitcoinjs-lib its curve.
initEccLib(ecc);

type Host = Parameters<typeof createAssetLightningHost>[0];
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;
const policy = (extra: Record<string, unknown>): Host['dualFunding'] =>
	({
		contribution: (): undefined => undefined,
		selectContribution: async (): Promise<never> => {
			throw Error('No fixture opening');
		},
		selectSplice: async (): Promise<never> => {
			throw Error('No fixture splice');
		},
		assetSpliceRecovery: true,
		...extra
	}) as Host['dualFunding'];
/** Every feature bit a node sets, below 1024. */
const bits = (features: Features): number[] =>
	Array.from({ length: 1024 }, (_, bit) => bit).filter((bit) =>
		features.hasBit(bit)
	);
const naming = (log: unknown[], pattern: RegExp): unknown[] =>
	log.filter((entry) => pattern.test(JSON.stringify(entry)));

/**
 * The cases of the builder's B1 and B2 (#2151 T1b): to an asset with the
 * taker as each opening role, and to bitcoin with the giver bringing coin
 * and with it bringing none. Loaded when a test runs, so that this file
 * loads on a tree without the builder and only those tests fail there.
 */
const builderCases = async (): Promise<
	{
		name: string;
		ctx: import('../src/lightning-engine').IAssetConversionTermsContext;
		quote: lightning.StoredQuote;
		ledger?: import('../src/lightning-conversion-terms').ConversionLedger;
	}[]
> => {
	const f = await import('./lightning-conversion-fixture');
	const context = (
		takerRole: 'opener' | 'acceptor',
		direction: 'to-asset' | 'to-plain'
	): import('../src/lightning-engine').IAssetConversionTermsContext =>
		f.termsContext({ isOpener: takerRole === 'opener', direction });
	return [
		...(['opener', 'acceptor'] as const).map((role) => ({
			name: `to an asset, the taker the ${role}`,
			ctx: context(role, 'to-asset'),
			quote: f.storedQuote('peer')
		})),
		...(['opener', 'acceptor'] as const).map((role) => ({
			name: `to bitcoin, the taker the ${role}`,
			ctx: context(role, 'to-plain'),
			quote: f.storedQuote('peer', { toAsset: false }),
			ledger: {
				view: f.ledgerView([{ local: 500_000n, peer: 100_000n }]),
				converted: false
			}
		}))
	];
};

describe('the wallet host and an engine that converts asset channels (#2151 T1a)', function () {
	this.timeout(60000);

	for (const payments of [false, true])
		it(`I1: over the real attachment, with payments ${payments ? 'on' : 'off'}, the conversion opt-in declares the version and changes nothing the engine does`, function () {
			const engine = internals();
			if (!engine?.completeAssetConversionHost || !named('assetConversion:v1'))
				return this.skip();
			const channels = (
				optIn: boolean
			): ReturnType<
				typeof createAssetLightningHost
			>['attachment']['auxiliaryChannels'] =>
				createAssetLightningHost({
					store: new lightning.MemoryLightningStore(),
					hrp: 'taprt',
					fixedOutputFees: {},
					dualFunding: policy({
						...(payments && { assetSplicePayments: true }),
						...(optIn && { assetConversion: {} })
					})
				}).attachment.auxiliaryChannels;
			const off = channels(false);
			const on = channels(true);
			expect(on.dualFunding?.assetConversionVersion).to.equal(1);
			expect(off.dualFunding).not.to.have.property('assetConversionVersion');
			for (const hook of [off.dualFunding, on.dualFunding]) {
				expect(engine.completeAssetConversionHost(hook)).to.equal(false);
				expect(engine.completeAssetSpliceRecoveryHost(hook)).to.equal(true);
			}

			// The capture's positive control: a host that declares payments
			// without their check is logged, so an empty capture means
			// nothing was said.
			const control = engine.node(
				{
					...off,
					dualFunding: {
						...off.dualFunding,
						assetSplicePaymentsVersion: 1,
						checkAssetUpdate: undefined
					}
				},
				6
			);
			expect(
				naming(control.log, /asset_payments_not_advertised/)
			).to.have.length(1);

			const [gen6Off, gen6On] = [off, on].map((c) => engine.node(c, 6));
			const [gen5Off, gen5On] = [off, on].map((c) => engine.node(c, 5));
			expect(bits(gen6On.features)).to.deep.equal(bits(gen6Off.features));
			for (const node of [gen6Off, gen6On]) {
				expect(node.features.hasBit(461), 'bit 461').to.equal(true);
				expect(node.features.hasBit(462), 'bit 462').to.equal(false);
				expect(node.features.hasBit(463), 'bit 463').to.equal(false);
			}
			expect(bits(gen5On.features)).to.deep.equal(bits(gen5Off.features));
			for (const node of [gen6Off, gen6On, gen5Off, gen5On])
				expect(naming(node.log, /conversion/i)).to.deep.equal([]);
		});

	it("E1: the host's terms are the engine's canonical terms byte for byte, pass its checks, and digest as its digest does", async function () {
		const engine = internals();
		if (!engine?.terms || !named('assetConversion:v1')) return this.skip();
		const { conversionTermsDigest, conversionTermsOf } =
			await import('../src/lightning-conversion-terms');
		const cases = await builderCases();
		expect(cases).to.have.length(4);
		for (const { name, ctx, quote, ledger } of cases) {
			const terms = conversionTermsOf(ctx, ctx.facts, quote, ledger);
			const bytes = JSON.stringify(terms);
			expect(
				JSON.stringify(engine.terms.canonicalAssetConversionTerms(terms)),
				name
			).to.equal(bytes);
			const expected = {
				channelId: ctx.channelId,
				parent: {
					txid: ctx.parent.txid,
					outputIndex: ctx.parent.outputIndex,
					stateNumber: ctx.parent.stateNumber
				},
				direction: ctx.direction,
				targetType: ctx.facts.targetType,
				dustLimitSats: ctx.facts.dustLimitSats,
				maxAcceptedHtlcs: ctx.facts.maxAcceptedHtlcs,
				commitmentFeeratePerKw: ctx.facts.commitmentFeeratePerKw,
				reference: quote.id
			};
			expect(
				engine.terms.assetConversionTermsFailure(terms, expected, 1_000_000),
				name
			).to.equal(undefined);
			expect(
				conversionTermsDigest(bytes).equals(
					engine.terms.assetConversionTermsDigest(terms)
				),
				name
			).to.equal(true);
			// The engine's own check sees a changed byte.
			expect(
				engine.terms.assetConversionTermsFailure(
					{ ...terms, lockDepth: 7 },
					expected,
					1_000_000
				),
				name
			).to.equal('Asset conversion lock depth must be 3 to 6');
		}
	});

	it("E2: at the builder's units and coin the engine's final reserve and carrier checks pass, and one unit more or one sat less of coin breaks the reserve", async function () {
		const engine = internals();
		if (!engine?.reserves || !engine.carrier || !named('assetConversion:v1'))
			return this.skip();
		const { conversionFeeSats, conversionTermsOf } =
			await import('../src/lightning-conversion-terms');
		const { rfq } = await import('ts-tap');
		const cases = await builderCases();
		const breach =
			'Splice breaches the channel reserve or commitment fee budget';
		const limits = {
			localDustLimitSatoshis: 354,
			remoteDustLimitSatoshis: 354,
			commitmentFeeratePerKw: 253
		};
		/** The engine's reserve check from one side, its output and the peer's. */
		const reserve = (
			capacity: bigint,
			local: bigint,
			remote: bigint,
			localIsOpener: boolean,
			owners: readonly [boolean, boolean]
		): string | undefined => {
			try {
				engine.reserves!.validateFinalSpliceReserves(
					capacity,
					limits,
					{ localBalanceMsat: local, remoteBalanceMsat: remote },
					[],
					localIsOpener,
					owners
				);
			} catch (error) {
				return (error as Error).message;
			}
			return undefined;
		};
		const fee = 1000n * conversionFeeSats(1_000);
		for (const { name, ctx, quote, ledger } of cases) {
			const terms = conversionTermsOf(ctx, ctx.facts, quote, ledger);
			const t = ctx.isOpener ? 'opener' : 'acceptor';
			const g = t === 'opener' ? 'acceptor' : 'opener';
			const after = terms.firstCommitment.balanceMsat;
			const contribution = BigInt(terms.contributions[g]);
			const capacity = 1_000_000n + contribution;
			if (ctx.direction === 'to-asset') {
				const units = BigInt(terms.units.issuances[0].amount);
				// Both keep: the taker's balance falls, the giver has an output.
				for (const side of [t, g] as const)
					expect(
						reserve(
							capacity,
							BigInt(after[side]),
							BigInt(after[side === t ? g : t]),
							side === 'opener',
							[true, true]
						),
						`${name}, ${side}`
					).to.equal(undefined);
				const carrier = (held: bigint): string | undefined => {
					const taker =
						BigInt(ctx.facts.balanceMsat[t]) -
						rfq.unitsToMilliSatoshi(
							{ coefficient: held, scale: 0 },
							{ coefficient: 100_000_000n, scale: 0 }
						) -
						fee;
					const acceptor = t === 'acceptor' ? taker : 1_000_000_000n - taker;
					return engine.carrier!.auxiliaryCarrierError({
						feeratePerKw: 253,
						fundingSatoshis: capacity,
						pushMsat: acceptor,
						dustLimitSatoshis: 354n,
						openerAssetBalance: t === 'opener' ? held : 0n,
						acceptorAssetBalance: t === 'acceptor' ? held : 0n
					});
				};
				expect(carrier(units), name).to.equal(undefined);
				// One unit more: the taker's own engine refuses its reserve.
				const more =
					BigInt(ctx.facts.balanceMsat[t]) -
					rfq.unitsToMilliSatoshi(
						{ coefficient: units + 1n, scale: 0 },
						{ coefficient: 100_000_000n, scale: 0 }
					) -
					fee;
				expect(
					reserve(capacity, more, 1_000_000_000n - more, t === 'opener', [
						true,
						true
					]),
					`${name}, a unit more`
				).to.equal(breach);
				// The carrier is weaker than the keep: it still passes there.
				expect(carrier(units + 1n), name).to.equal(undefined);
			} else {
				// Only the giver keeps: the taker gains and owns no output.
				const giver = BigInt(after[g]);
				expect(
					reserve(capacity, giver, BigInt(after[t]), g === 'opener', [
						true,
						false
					]),
					name
				).to.equal(undefined);
				expect(
					engine.carrier.auxiliaryCarrierError({
						feeratePerKw: 253,
						fundingSatoshis: capacity,
						pushMsat: BigInt(after.acceptor),
						dustLimitSatoshis: 354n,
						openerAssetBalance: 0n,
						acceptorAssetBalance: 0n
					}),
					name
				).to.equal(undefined);
				if (contribution > 0n)
					expect(
						reserve(
							capacity - 1n,
							giver - 1000n,
							BigInt(after[t]),
							g === 'opener',
							[true, false]
						),
						`${name}, a sat less`
					).to.equal(breach);
			}
		}
		// The case where the giver brings coin is among them.
		const brought = cases.map(
			({ ctx, quote, ledger }) =>
				conversionTermsOf(ctx, ctx.facts, quote, ledger).contributions
		);
		expect(
			brought.some((c) => c.acceptor !== '0' || c.opener !== '0')
		).to.equal(true);
	});

	it("E3: each early refusal of a conversion start in the engine's words is a start text of the engine's or a precondition it refuses in those words (#2151 T1b-app)", async function () {
		const engine = internals();
		if (!engine?.startTexts || !named('assetConversion:v1')) return this.skip();
		const { CONVERSION_ENGINE_TEXTS } =
			await import('../src/lightning-conversion-start');
		expect(CONVERSION_ENGINE_TEXTS).to.deep.equal({
			peer: 'Asset conversion requires a connected peer',
			held: 'A conversion of this channel is in progress',
			htlc: 'Asset conversion requires a channel with no HTLC',
			outbox: 'Asset conversion requires no pending asset payment change',
			undelivered: 'Asset conversion requires every asset update delivered',
			round: 'Asset conversion requires no asset update round in progress',
			declined: 'Asset conversion host declined the terms'
		});
		const starts = Object.values(engine.startTexts);
		// The engine's own sources, where it refuses in each text.
		const lib = path.dirname(
			createRequire(__filename).resolve('beignet/lightning')
		);
		const source = ['channel', 'storage']
			.flatMap((dir) =>
				readdirSync(path.join(lib, dir))
					.filter((file) => file.endsWith('.js'))
					.map((file) => readFileSync(path.join(lib, dir, file), 'utf8'))
			)
			.join('\n');
		// The decline a start's own reason replaces is the engine's, word
		// for word.
		expect(starts).to.include(CONVERSION_ENGINE_TEXTS.declined);
		for (const [key, text] of Object.entries(CONVERSION_ENGINE_TEXTS)) {
			if (starts.includes(text)) continue;
			expect(text.startsWith('Asset conversion requires '), key).to.equal(true);
			expect(source.includes(`'${text}'`), key).to.equal(true);
		}
	});
});
