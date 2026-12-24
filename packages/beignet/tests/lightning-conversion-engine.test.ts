import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { lightning } from 'ts-tap';
import { createAssetLightningHost } from '../src/lightning';
import {
	internals,
	type ConversionNode,
	type Features,
	type Internals
} from './lightning-engine-internals';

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
				seed: 0n
			}
		}))
	];
};

describe('the wallet host and an engine that converts asset channels (#2151 T1a)', function () {
	this.timeout(60000);

	it('I1/E11: over the real attachment, with payments on or off, the conversion opt-in completes the host and adds exactly bit 463 at generation 6', async function () {
		const engine = internals();
		if (!engine?.completeAssetConversionHost || !named('assetConversion:v1'))
			return this.skip();
		// A start under an empty reference, asked of the node before it is
		// destroyed (N8): the engine says first whether it offers conversion
		// at all, then refuses the reference (CM:2478-2486, ACT:4162-4169).
		const starting = (node: ConversionNode): Promise<string> =>
			node
				.startConversion(Buffer.alloc(32, 0xe1), { reference: Buffer.alloc(0) })
				.then(
					() => 'started',
					(error: Error) => error.message
				);
		for (const payments of [false, true]) {
			const label = `payments ${payments ? 'on' : 'off'}`;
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
			expect(on.dualFunding?.assetConversionVersion, label).to.equal(1);
			expect(off.dualFunding, label).not.to.have.property(
				'assetConversionVersion'
			);
			// The opt-in hands all fifteen members (#2151 T4b4); each of the
			// last two alone keeps the host incomplete (the survey's P1).
			expect(
				engine.completeAssetConversionHost(on.dualFunding),
				label
			).to.equal(true);
			expect(
				engine.completeAssetConversionHost(off.dualFunding),
				label
			).to.equal(false);
			for (const member of [
				'revertConversionFunding',
				'signConversionCancel'
			] as const) {
				const { [member]: _gone, ...without } = on.dualFunding!;
				expect(
					engine.completeAssetConversionHost(without),
					`${label}, without ${member}`
				).to.equal(false);
			}
			for (const hook of [off.dualFunding, on.dualFunding])
				expect(engine.completeAssetSpliceRecoveryHost(hook), label).to.equal(
					true
				);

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
				naming(control.log, /asset_payments_not_advertised/),
				label
			).to.have.length(1);

			const [gen6Off, gen6On] = [off, on].map((c) =>
				engine.node(c, 6, starting)
			);
			const [gen5Off, gen5On] = [off, on].map((c) =>
				engine.node(c, 5, starting)
			);
			// Exactly one bit more at generation 6: 463, the pair's optional
			// bit, which the engine sets for a complete host (F23).
			expect(bits(gen6On.features), label).to.deep.equal(
				[...bits(gen6Off.features), 463].sort((a, b) => a - b)
			);
			for (const node of [gen6Off, gen6On]) {
				expect(node.features.hasBit(461), `${label}, bit 461`).to.equal(true);
				expect(node.features.hasBit(462), `${label}, bit 462`).to.equal(false);
			}
			expect(gen6On.features.hasBit(463), `${label}, bit 463`).to.equal(true);
			expect(gen6Off.features.hasBit(463), `${label}, bit 463`).to.equal(false);
			// Generation 5 cannot convert, with the opt-in or without it.
			expect(bits(gen5On.features), label).to.deep.equal(
				bits(gen5Off.features)
			);
			for (const node of [gen5Off, gen5On])
				expect(node.features.hasBit(463), `${label}, bit 463`).to.equal(false);
			// The engine offers conversion at the opted-in generation 6 node
			// only (CM:1858-1861, :1904-1905).
			expect(await gen6On.used, label).to.equal(
				'Invalid asset conversion agreement reference'
			);
			for (const node of [gen6Off, gen5Off, gen5On])
				expect(await node.used, label).to.equal(
					'Asset conversion is not offered by this node'
				);
			// None of the four logs a word of conversion at its construction
			// (M1), the opted-in generation 6 node included.
			for (const [name, node] of [
				['generation 6 without', gen6Off],
				['generation 6 with', gen6On],
				['generation 5 without', gen5Off],
				['generation 5 with', gen5On]
			] as const)
				expect(
					naming(node.log, /conversion/i),
					`${label}, ${name} the opt-in`
				).to.deep.equal([]);
		}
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

	const BREACH = 'Splice breaches the channel reserve or commitment fee budget';
	/**
	 * The engine's final reserve check of E2 from one side, its output and
	 * the peer's, at the fixtures' limits with `htlcs` live.
	 */
	const reserveOf = (
		engine: Internals,
		capacity: bigint,
		local: bigint,
		remote: bigint,
		localIsOpener: boolean,
		owners: readonly [boolean, boolean],
		htlcs: readonly { amountMsat: bigint }[] = []
	): string | undefined => {
		try {
			engine.reserves!.validateFinalSpliceReserves(
				capacity,
				{
					localDustLimitSatoshis: 354,
					remoteDustLimitSatoshis: 354,
					commitmentFeeratePerKw: 253
				},
				{ localBalanceMsat: local, remoteBalanceMsat: remote },
				htlcs,
				localIsOpener,
				owners
			);
		} catch (error) {
			return (error as Error).message;
		}
		return undefined;
	};
	/** E2's engine: undefined where it lacks the checks or conversion. */
	const e2Engine = (): Internals | undefined => {
		const engine = internals();
		return engine?.reserves && engine.carrier && named('assetConversion:v1')
			? engine
			: undefined;
	};

	for (const role of ['opener', 'acceptor'] as const)
		it(`E2, to an asset, the taker the ${role}: at the builder's units the engine's final reserve and carrier checks pass, ten asset HTLCs in a row pass from both sides' engines and an eleventh is refused, and a sat less of keep or a unit more lets nine through (TF2)`, async function () {
			const engine = e2Engine();
			if (!engine) return this.skip();
			const { conversionFeeSats, conversionKeepMsat, conversionTermsOf } =
				await import('../src/lightning-conversion-terms');
			const { carrierMsat } = await import('../src/lightning-payments');
			const { rfq } = await import('ts-tap');
			const name = `to an asset, the taker the ${role}`;
			const { ctx, quote } = (await builderCases()).find(
				(c) => c.name === name
			)!;
			const terms = conversionTermsOf(ctx, ctx.facts, quote);
			const t = role;
			const g = t === 'opener' ? 'acceptor' : 'opener';
			const after = terms.firstCommitment.balanceMsat;
			const capacity = 1_000_000n;
			expect(terms.contributions).to.deep.equal({ opener: '0', acceptor: '0' });
			const fee = 1000n * conversionFeeSats(1_000);
			const units = BigInt(terms.units.issuances[0].amount);
			const reserve = (
				local: bigint,
				remote: bigint,
				localIsOpener: boolean,
				htlcs: readonly { amountMsat: bigint }[] = []
			): string | undefined =>
				reserveOf(
					engine,
					capacity,
					local,
					remote,
					localIsOpener,
					[true, true],
					htlcs
				);
			// Both keep: the taker's balance falls, the giver has an output.
			for (const side of [t, g] as const)
				expect(
					reserve(
						BigInt(after[side]),
						BigInt(after[side === t ? g : t]),
						side === 'opener'
					),
					`${name}, ${side}`
				).to.equal(undefined);
			const carrierCheck = (held: bigint): string | undefined => {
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
			expect(carrierCheck(units), name).to.equal(undefined);
			// Asset HTLCs in a row, each after the last has settled: before
			// the k-th the taker has paid k - 1 carriers to the giver for good,
			// and the k-th is live, alone, and off the taker's balance.
			const carrier = carrierMsat(354n);
			expect(carrier).to.equal(355_000n);
			const sent = [{ amountMsat: carrier }];
			const kth = (
				start: bigint,
				k: number
			): { taker?: string; giver?: string } => {
				const taker = start - BigInt(k) * carrier;
				const giver = 1000n * capacity - start + BigInt(k - 1) * carrier;
				return {
					taker: reserve(taker, giver, t === 'opener', sent),
					giver: reserve(giver, taker, g === 'opener', sent)
				};
			};
			const start = BigInt(after[t]);
			for (let k = 1; k <= 10; k++)
				expect(kth(start, k), `${name}, add ${k}`).to.deep.equal({
					taker: undefined,
					giver: undefined
				});
			expect(kth(start, 11).taker, `${name}, add 11`).to.equal(BREACH);
			// At one unit a sat the taker sits exactly at its keep: a sat
			// below it, nine pass and the taker's engine refuses the tenth.
			expect(start).to.equal(
				conversionKeepMsat(t === 'opener', capacity, ctx.facts, true)
			);
			for (let k = 1; k <= 9; k++)
				expect(
					kth(start - 1000n, k).taker,
					`${name}, a sat less, add ${k}`
				).to.equal(undefined);
			expect(kth(start - 1000n, 10).taker, `${name}, a sat less`).to.equal(
				BREACH
			);
			// One unit more: the taker's own engine refuses its tenth add.
			const more =
				BigInt(ctx.facts.balanceMsat[t]) -
				rfq.unitsToMilliSatoshi(
					{ coefficient: units + 1n, scale: 0 },
					{ coefficient: 100_000_000n, scale: 0 }
				) -
				fee;
			expect(more).to.equal(start - 1000n);
			expect(kth(more, 10).taker, `${name}, a unit more`).to.equal(BREACH);
			// The carrier is weaker than the keep: it still passes there.
			expect(carrierCheck(units + 1n), name).to.equal(undefined);
		});

	for (const role of ['opener', 'acceptor'] as const)
		it(`E2, to bitcoin, the taker the ${role}: at the builder's coin the giver keeps its reserve and the carrier check passes, and a sat less of what it brings breaks the reserve`, async function () {
			const engine = e2Engine();
			if (!engine) return this.skip();
			const { conversionTermsOf } =
				await import('../src/lightning-conversion-terms');
			const name = `to bitcoin, the taker the ${role}`;
			const { ctx, quote, ledger } = (await builderCases()).find(
				(c) => c.name === name
			)!;
			const terms = conversionTermsOf(ctx, ctx.facts, quote, ledger);
			const t = role;
			const g = t === 'opener' ? 'acceptor' : 'opener';
			const after = terms.firstCommitment.balanceMsat;
			const contribution = BigInt(terms.contributions[g]);
			const capacity = 1_000_000n + contribution;
			// Only the giver keeps: the taker gains and owns no output.
			const giver = BigInt(after[g]);
			expect(
				reserveOf(engine, capacity, giver, BigInt(after[t]), g === 'opener', [
					true,
					false
				]),
				name
			).to.equal(undefined);
			expect(
				engine.carrier!.auxiliaryCarrierError({
					feeratePerKw: 253,
					fundingSatoshis: capacity,
					pushMsat: BigInt(after.acceptor),
					dustLimitSatoshis: 354n,
					openerAssetBalance: 0n,
					acceptorAssetBalance: 0n
				}),
				name
			).to.equal(undefined);
			// The giver acceptor brings coin, the giver opener none.
			expect(contribution > 0n, name).to.equal(g === 'acceptor');
			if (contribution > 0n)
				expect(
					reserveOf(
						engine,
						capacity - 1n,
						giver - 1000n,
						BigInt(after[t]),
						g === 'opener',
						[true, false]
					),
					`${name}, a sat less`
				).to.equal(BREACH);
		});

	it("E2, the mirror: to bitcoin, a giver that opened the channel brings coin for its reserve and one HTLC's share of the commitment fee, so the taker's engine admits the taker's first payment to it, and not a sat less (TF2)", async function () {
		const engine = e2Engine();
		if (!engine) return this.skip();
		const { conversionTermsOf } =
			await import('../src/lightning-conversion-terms');
		const { carrierMsat } = await import('../src/lightning-payments');
		const f = await import('./lightning-conversion-fixture');
		// The taker the acceptor sells 500,000 units; the giver opener holds
		// 10,000 sats, short of their worth less the fee.
		const ctx = f.termsContext({
			isOpener: false,
			direction: 'to-plain',
			facts: f.facts({
				balanceMsat: { opener: '10000000', acceptor: '990000000' }
			})
		});
		const terms = conversionTermsOf(
			ctx,
			ctx.facts,
			f.storedQuote('peer', { toAsset: false }),
			{ view: f.ledgerView([{ local: 500_000n, peer: 100_000n }]), seed: 0n }
		);
		const capacity = 1_000_000n + BigInt(terms.contributions.opener);
		const giver = BigInt(terms.firstCommitment.balanceMsat.opener);
		const taker = BigInt(terms.firstCommitment.balanceMsat.acceptor);
		// The taker's add toward the giver, untrimmed, with it live, from the
		// taker's engine: the giver opener pays its weight.
		const carrier = carrierMsat(354n);
		const sent = [{ amountMsat: carrier }];
		expect(
			reserveOf(
				engine,
				capacity,
				taker - carrier,
				giver,
				false,
				[true, true],
				sent
			)
		).to.equal(undefined);
		expect(
			reserveOf(
				engine,
				capacity,
				taker - carrier + 1000n,
				giver - 1000n,
				false,
				[true, true],
				sent
			),
			'a sat less'
		).to.equal(BREACH);
		expect(terms.contributions).to.deep.equal({
			opener: '502977',
			acceptor: '0'
		});
		expect(capacity).to.equal(1_502_977n);
		expect(giver).to.equal(15_977_000n);
		// A hundredth above 546 sets the reserve, where the mirror bites, and
		// the fee with that HTLC is 948 sats.
		expect(capacity / 100n).to.equal(15_029n);
		expect(giver - 948_000n).to.equal(15_029_000n);
	});

	it("W1: the giver's proposal, with the shared input and the funding output, is a candidate the engine's frozen rebuild accepts at the fee it pays, with change and folded, and W is its weight once signed (#2151 T2a)", async function () {
		const engine = internals();
		if (
			!engine?.splice ||
			!engine.fundingScript ||
			!engine.fees ||
			!named('assetConversion:v1')
		)
			return this.skip();
		const { splice, fundingScript, fees } = engine;
		const { conversionWorld, makeCoin, bip86 } =
			await import('./lightning-conversion-world');
		const { conversionWeight } =
			await import('../src/lightning-conversion-propose');
		const { Transaction } = await import('bitcoinjs-lib');
		const { proof } = await import('ts-tap');
		const point = (n: number): Buffer =>
			Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true) as Uint8Array);
		const [o1, o2, n1, n2] = [61, 62, 63, 64].map(point);
		const root = Buffer.alloc(32, 0x5a);
		let checked = 0;
		for (const toAsset of [true, false])
			for (const giverInitiates of [false, true])
				for (const F of [253, 1_000, 1_001, 25_000])
					for (const fold of toAsset ? [false] : [false, true]) {
						const name = `${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}, ${F} sat/kw${fold ? ', folded' : ''}`;
						// A P2WPKH coin, and as the initiator a P2TR one.
						const kind = giverInitiates ? 'p2tr' : 'p2wpkh';
						const w = await conversionWorld({
							toAsset,
							giverInitiates,
							feeratePerKw: F,
							coins: [{ kind, value: 200_000n }]
						});
						const c = BigInt(w.terms.contributions[w.terms.giver]);
						const B = BigInt(w.terms.fees.budgets[w.terms.giver]);
						if (fold) {
							// A coin that leaves a change of 300 sats: folded.
							const R =
								(BigInt(F) * BigInt(conversionWeight([kind], [34, 34])) +
									999n) /
								1000n;
							w.giver.funding.coins = [
								makeCoin({ kind, value: c + 1000n + R + 300n }, 0)
							];
						}
						const proposal = JSON.parse(
							(await w.giver.propose()).toString('utf8')
						) as import('../src/lightning-conversion-propose').ConversionProposal;
						expect(
							proposal.outputs.some((o) => o.role === 'bitcoin'),
							name
						).to.equal(!fold);
						// The parent: plain to an asset, rooted to bitcoin.
						const P = 1_000_000n;
						const parent = new Transaction();
						parent.version = 2;
						parent.addInput(Buffer.alloc(32, 9), 0);
						parent.addOutput(
							fundingScript.createTaprootFundingScript(
								o1,
								o2,
								undefined,
								toAsset ? undefined : root
							).p2trOutput,
							Number(P)
						);
						const fundingOutput = fundingScript.createTaprootFundingScript(
							n1,
							n2,
							undefined,
							toAsset ? root : undefined
						).p2trOutput;
						const kinds: ('p2tr' | 'p2wpkh')[] = [];
						const txids: Buffer[] = [];
						let inputSats = 0n;
						const inputs = [
							{
								serialId: 0n,
								prevTxid: parent.getHash(),
								prevOutputIndex: 0,
								sequence: 0xfffffffd,
								isShared: true
							},
							...proposal.inputs.map((i) => {
								const raw = Buffer.from(i.prevTx, 'base64');
								const tx = proof.decodeTx(raw);
								const spent = tx.txOut[i.vout];
								inputSats += spent.value;
								kinds.push(spent.pkScript[0] === 0x51 ? 'p2tr' : 'p2wpkh');
								txids.push(proof.txid(tx));
								return {
									serialId: BigInt(i.serial),
									prevTxid: proof.txid(tx),
									prevOutputIndex: i.vout,
									sequence: 0xfffffffd,
									prevTx: raw
								};
							})
						];
						const outputs = [
							{ serialId: 2n, amountSats: P + c, scriptPubkey: fundingOutput },
							...proposal.outputs.map((o) => ({
								serialId: BigInt(o.serial),
								amountSats: BigInt(o.sats),
								// An asset output's script is its commitment's: any P2TR.
								scriptPubkey:
									o.role === 'bitcoin'
										? Buffer.from(o.script, 'hex')
										: bip86(Buffer.from(o.key, 'hex'))
							}))
						];
						const fee =
							inputSats -
							c -
							proposal.outputs.reduce((n, o) => n + BigInt(o.sats), 0n);
						expect(fee <= B, name).to.equal(true);
						const candidate = splice.buildFinalSpliceCandidate(
							{
								parent,
								parentIndex: 0,
								oldLocalKey: giverInitiates ? o1 : o2,
								oldPeerKey: giverInitiates ? o2 : o1,
								newLocalKey: giverInitiates ? n1 : n2,
								newPeerKey: giverInitiates ? n2 : n1,
								localIsSpliceInitiator: giverInitiates,
								localDelta: c,
								peerDelta: 0n,
								localFeeBudget: B,
								feerate: F,
								dust: 546n,
								locktime: 0,
								conversionRoots: toAsset
									? { candidate: root }
									: { parent: root }
							},
							inputs,
							outputs
						);
						// Signed: 64-byte Schnorr signatures, and a 72-byte P2WPKH
						// signature with its key.
						const signed = candidate.tx.clone();
						candidate.tx.ins.forEach((input, index) => {
							const at = txids.findIndex((txid) => txid.equals(input.hash));
							signed.setWitness(
								index,
								at >= 0 && kinds[at] === 'p2wpkh'
									? [Buffer.alloc(72), Buffer.alloc(33)]
									: [Buffer.alloc(64)]
							);
						});
						const W = conversionWeight(
							kinds,
							proposal.outputs.map(() => 34)
						);
						expect(W, name).to.equal(signed.weight());
						expect(
							fees.checkFeeSufficiency(fee, signed.weight(), F),
							name
						).to.equal(null);
						if (!fold)
							expect(fee, name).to.equal(
								(BigInt(F) * BigInt(W) + 999n) / 1000n
							);
						checked++;
					}
		expect(checked).to.equal(24);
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
