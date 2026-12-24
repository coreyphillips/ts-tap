import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import {
	encoding,
	lightning,
	proof,
	tapchannelmsg,
	type TapError
} from 'ts-tap';
import { readConversionFinal } from '../src/lightning-conversion-plan';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import { conversionTermsDigest } from '../src/lightning-conversion-terms';
import {
	conversionAttemptKey,
	conversionEraKey,
	conversionLocalKey
} from '../src/lightning-dual-conversion-store';
import {
	bytes,
	fundingFiles,
	hex,
	normalized,
	pack,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import { retainSplice } from '../src/lightning-dual-splice-store';
import {
	scripts,
	type AssetOpenPair,
	type IAssetConversionBitcoin,
	type IAssetConversionDescription,
	type IAssetConversionPlan
} from '../src/lightning-engine';
import { internals } from './lightning-engine-internals';
import {
	conversionWorld,
	exitViews,
	openedChannel,
	type World,
	type WorldOptions,
	type WorldSide
} from './lightning-conversion-world';

// As in lightning-conversion-engine.test.ts: an engine resolved outside the
// checkout brings its own bitcoinjs-lib, which needs its curve.
initEccLib(ecc);

/*
 * describeConversion, prepareConversion and the plan of #2151 T2b over two
 * hosts: the layout both describe from the two proposals, the terms and
 * the engine's facts, the plan T0 builds over it, its three calls written
 * once under the wallet lock, and, on 0.47.0 and 0.47.1, the engine's own
 * layout checks and frozen-candidate check over what the hosts give.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	past: 'Asset conversion attempt is past its proposal',
	unexpected: 'Unexpected asset conversion proposal',
	local: 'Asset conversion proposals disagree with the local proposal',
	taker: 'Asset conversion taker proposal adds coins or outputs',
	noCoin: 'Asset conversion giver adds no wallet coin',
	direction: 'Asset conversion giver outputs do not suit the direction',
	dust: 'Asset conversion output is below the dust floor',
	large: "Asset conversion giver coin's transaction is too large",
	native: 'Asset conversion giver coin is not a native witness coin',
	bitcoin: 'Asset conversion Bitcoin facts differ from the terms',
	value: 'Asset conversion parent value differs from its terms',
	fee: 'Asset conversion funding fee differs from its budget',
	proofs: 'Asset conversion proofs would exceed the 4 MiB limit',
	generation: 'Asset conversion needs a generation 5 asset channel',
	htlcs: 'Asset conversion parent holds HTLC units',
	ledgerDiffers: 'Asset conversion ledger differs from the terms',
	ledger: "Asset conversion host ledger is not at the parent's state",
	reservation: 'Asset conversion giver reservation is no longer held',
	notProposed: 'Asset conversion plan input was not proposed by this side',
	authorizations: 'Unexpected asset conversion authorizations'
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
const sha = (raw: Buffer): Buffer => createHash('sha256').update(raw).digest();
const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
/** A to-bitcoin parent is a generation 5 opening, whose exits need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;

/** An alteration of a proposal, as the cases list them. */
type Alteration = (p: ConversionProposal) => void;
const edit =
	(f: (p: ConversionProposal) => unknown): Alteration =>
	(p): void => {
		f(p);
	};
/** An alteration of the engine's facts. */
type Facts = IAssetConversionBitcoin & Record<string, unknown>;
type Fact = (b: Facts) => void;
const fact =
	(f: (b: Facts) => unknown): Fact =>
	(b): void => {
		f(b);
	};
const world = (o: Omit<WorldOptions, 'plan'>): Promise<World> =>
	conversionWorld({ plan: true, ...o });
const proposalOf = (raw: Buffer): ConversionProposal =>
	JSON.parse(raw.toString('utf8')) as ConversionProposal;
/** `raw` with `change` made to its proposal, packed again. */
const altered = (
	raw: Buffer,
	change: (p: ConversionProposal) => void
): Buffer => {
	const p = proposalOf(raw);
	change(p);
	return pack(p);
};
/** The pair with the side at `index` altered. */
const alter = (
	pair: AssetOpenPair<Buffer>,
	index: number,
	change: (p: ConversionProposal) => void
): [Buffer, Buffer] =>
	index === 0
		? [altered(pair[0], change), pair[1]]
		: [pair[0], altered(pair[1], change)];
const giverIndex = (w: World): number => (w.giver.ctx.isInitiator ? 0 : 1);
const bySerial = (a: { serialId: bigint }, b: { serialId: bigint }): number =>
	a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0;
/** A role pair of the terms in `side`'s initiator order. */
const ordered = <V>(side: WorldSide, p: { opener: V; acceptor: V }): [V, V] =>
	side.ctx.isInitiator === side.ctx.isOpener
		? [p.opener, p.acceptor]
		: [p.acceptor, p.opener];
const descriptorHash = (fields: unknown[]): Buffer =>
	encoding.taggedHash(
		'TaprootAssets/Conversion/Output/v1',
		Buffer.from(JSON.stringify(fields))
	);
/** The candidate's funding internal key of `keys`, as the splice derives one. */
const fundingKeyOf = (keys: AssetOpenPair<Buffer>): Buffer =>
	normalized(
		scripts().createTaprootFundingScript(
			keys[0],
			keys[1],
			undefined,
			Buffer.alloc(32)
		).internalKey
	);
/** Both hosts' descriptions of the world's pair. */
const describedBoth = async (
	w: World
): Promise<{
	pair: [Buffer, Buffer];
	descriptions: [IAssetConversionDescription, IAssetConversionDescription];
}> => {
	const pair = await w.pair();
	return {
		pair,
		descriptions: [
			await w.initiator.describe(pair),
			await w.acceptor.describe(pair)
		]
	};
};
/** Both hosts' plans over `layoutDigest`. */
const preparedBoth = async (
	w: World,
	layoutDigest: Buffer
): Promise<[IAssetConversionPlan, IAssetConversionPlan]> => {
	const pair = await w.pair();
	return [
		await w.initiator.prepare(pair, layoutDigest),
		await w.acceptor.prepare(pair, layoutDigest)
	];
};
const LAYOUT = sha(Buffer.from('the engine layout digest'));
/** To bitcoin, balances that leave the giver (the acceptor) short of its reserve: it brings coin. */
const BRINGS = { balanceMsat: { opener: '90000000', acceptor: '10000000' } };
/** The same with the roles swapped: the giver is the opener and brings coin. */
const BRINGS_OPENER = {
	balanceMsat: { opener: '10000000', acceptor: '90000000' }
};
const sidesOf = (w: World): [WorldSide, WorldSide] => [w.initiator, w.acceptor];
/** The units each splice role holds of the opened channel: the opener 410, the acceptor 250. */
const openedUnits = (w: World): [bigint, bigint] =>
	w.initiator.ctx.isOpener ? [410n, 250n] : [250n, 410n];

describe('describeConversion, prepareConversion and the plan of the wallet host (#2151 T2b)', function () {
	this.timeout(120000);

	describe('D1: both hosts describe the same layout', () => {
		for (const toAsset of [true, false])
			for (const giverInitiates of [false, true])
				for (const takerRole of ['opener', 'acceptor'] as const)
					it(`${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}, the taker the ${takerRole}: the inputs, outputs, movements, parent units, budgets and record limits`, async function () {
						if (!toAsset && !revocable()) return this.skip();
						const w = await world({ toAsset, giverInitiates, takerRole });
						const { pair, descriptions } = await describedBoth(w);
						const [d, other] = descriptions;
						expect(d).to.deep.equal(other);
						const giver = proposalOf(pair[giverIndex(w)]);
						const o = giverIndex(w);
						const from = o === 0 ? 'initiator' : 'acceptor';
						const P = w.parent.value;
						const c = BigInt(w.terms.contributions[w.terms.giver]);
						const facts = w.initiator.bitcoin();
						expect(w.initiator.ctx.isOpener).to.equal(
							giverInitiates !== (takerRole === 'opener')
						);
						// The shared input, then the giver's anchors and coin, by serial.
						expect(d.inputs).to.deep.equal([
							{
								serialId: 0n,
								txid: proof.txid(w.parent.tx),
								vout: w.parent.index,
								sequence: 0xfffffffd,
								isShared: true
							},
							...giver.inputs
								.map((i) => {
									const raw = Buffer.from(i.prevTx, 'base64');
									return {
										serialId: BigInt(i.serial),
										txid: proof.txid(proof.decodeTx(raw)),
										vout: i.vout,
										sequence: 0xfffffffd,
										isShared: false,
										prevTx: raw
									};
								})
								.sort(bySerial)
						]);
						expect(giver.inputs.filter((i) => i.assets.length).length).to.equal(
							toAsset ? 1 : 0
						);
						// The funding output of P + c, then the giver's, each with
						// every field of its descriptor.
						expect(d.outputs).to.deep.equal([
							{
								serialId: 2n,
								kind: 'funding',
								valueSats: P + c,
								descriptorHash: descriptorHash([
									'funding',
									hex(fundingKeyOf(facts.fundingKeys))
								])
							},
							...giver.outputs
								.map((out) => ({
									serialId: BigInt(out.serial),
									kind: out.role === 'withdrawal' ? 'withdrawal' : 'change',
									valueSats: BigInt(out.sats),
									descriptorHash: descriptorHash(
										out.role === 'bitcoin'
											? ['bitcoin', out.script, out.key]
											: [
													out.role,
													out.key,
													out.script,
													...(out.role === 'withdrawal'
														? out.amounts!.map((a) => [a.assetId, a.amount])
														: [])
												]
									)
								}))
								.sort(bySerial)
						]);
						const issuance = w.terms.units.issuances[0];
						const units = BigInt(issuance.amount);
						if (toAsset) {
							// T0's movements: the giver's units into the funding output
							// and the rest of its 600 back as its change.
							expect(d.movements).to.deep.equal([
								{
									assetId: issuance.assetId,
									from,
									outputSerial: 2n,
									units
								},
								...(units < 600n
									? [
											{
												assetId: issuance.assetId,
												from,
												outputSerial: BigInt(4 + o),
												units: 600n - units
											}
										]
									: [])
							]);
							expect(d.parentUnits).to.deep.equal([]);
							const [m0, m1] = facts.candidate.maxAcceptedHtlcs;
							const maxBytes = tapchannelmsg.encodeHtlcPartialSigs(
								Array.from({ length: m0 + m1 }, () => [
									{
										assetId: Buffer.alloc(32),
										signature: Buffer.alloc(64),
										sigHashType: 0x83
									}
								])
							).length;
							const records = [
								{ type: tapchannelmsg.ChannelRecordType.HtlcSigs, maxBytes }
							];
							expect(d.commitmentRecordLimits).to.deep.equal([
								records,
								records
							]);
						} else {
							// Every unit of the parent at N, by this side's own ledger,
							// leaves to the giver's one withdrawal.
							const [initiator, acceptor] = openedUnits(w);
							expect(initiator + acceptor).to.equal(units);
							expect(d.parentUnits).to.deep.equal([
								{ assetId: issuance.assetId, initiator, acceptor }
							]);
							expect(d.movements).to.deep.equal(
								[
									['initiator', initiator],
									['acceptor', acceptor]
								].map(([side, n]) => ({
									assetId: issuance.assetId,
									from: side,
									outputSerial: BigInt(6 + o),
									units: n
								}))
							);
							expect(d).not.to.have.property('commitmentRecordLimits');
						}
						const side = w.initiator;
						expect(d.feeBudgets).to.deep.equal(
							ordered(side, w.terms.fees.budgets).map(BigInt)
						);
						expect(d.relativeSatoshis).to.deep.equal(
							ordered(side, w.terms.contributions).map(BigInt)
						);
						// Describing writes nothing.
						for (const s of sidesOf(w))
							expect(
								JSON.parse(
									s.conversionRows()[conversionAttemptKey(hex(w.attempt))]
								).state
							).to.equal('proposed');
					});
	});

	it('D1, to bitcoin, a giver that brings coin: the funding output of P + c, N2 over the contributions, and both hosts alike', async function () {
		if (!revocable()) return this.skip();
		const w = await world({ toAsset: false, facts: BRINGS });
		const c = BigInt(w.terms.contributions[w.terms.giver]);
		expect(c > 0n).to.equal(true);
		const { pair, descriptions } = await describedBoth(w);
		expect(descriptions[0]).to.deep.equal(descriptions[1]);
		expect(descriptions[0].outputs[0]).to.deep.include({
			serialId: 2n,
			kind: 'funding',
			valueSats: w.parent.value + c
		});
		const giver = proposalOf(pair[giverIndex(w)]);
		expect(descriptions[0].relativeSatoshis).to.deep.equal(
			ordered(w.initiator, w.terms.contributions).map(BigInt)
		);
		expect(
			descriptions[0].inputs.filter((i) => !i.isShared).map((i) => i.serialId)
		).to.deep.equal(giver.inputs.map((i) => BigInt(i.serial)));
	});

	describe('D2: what the description refuses', () => {
		it('a context that differs from the record, and an abandoned attempt', async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const s = w.taker;
			expect(
				await outcome(() =>
					s.host.describeConversion(
						{ ...s.ctx, channelId: 'ab'.repeat(32) },
						pair,
						s.bitcoin()
					)
				)
			).to.equal(refused(T.context));
			await s.host.abandonConversion(s.ctx, 'gone');
			expect(await outcome(() => s.describe(pair))).to.equal(
				refused(T.abandoned)
			);
		});

		it('a peer proposal out of form, at either side, and our own changed', async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const g = giverIndex(w);
			for (const [at, index] of [
				[w.giver, 1 - g],
				[w.taker, g]
			] as const) {
				const peer = proposalOf(pair[index]);
				const mine = proposalOf(pair[1 - index]);
				const changes: [string, (p: ConversionProposal) => void][] = [
					['version', edit((p) => ((p as { version: number }).version = 2))],
					['attempt', edit((p) => (p.attempt = 'ee'.repeat(32)))],
					['channel', edit((p) => (p.channelId = 'ee'.repeat(32)))],
					['terms digest', edit((p) => (p.termsDigest = 'ee'.repeat(32)))],
					[
						'owner',
						edit(
							(p) =>
								(p.owner = p.owner === 'initiator' ? 'acceptor' : 'initiator')
						)
					],
					[
						'role',
						edit((p) => (p.role = p.role === 'giver' ? 'taker' : 'giver'))
					],
					[
						'joint key off the curve',
						edit((p) => (p.jointKey = 'ff'.repeat(32)))
					],
					['joint key ours', edit((p) => (p.jointKey = mine.jointKey))],
					[
						'payout key odd',
						edit((p) => (p.payoutKey = '03' + p.payoutKey!.slice(2)))
					],
					['payout key missing', edit((p) => delete p.payoutKey)],
					['payout key ours', edit((p) => (p.payoutKey = mine.payoutKey))],
					['group not a key', edit((p) => (p.group = 'ee'))]
				];
				if (peer.role === 'giver')
					changes.push([
						'a serial off the scheme',
						edit(
							(p) =>
								(p.outputs[0].serial = String(Number(p.outputs[0].serial) + 2))
						)
					]);
				for (const [name, change] of changes)
					expect(
						await outcome(() => at.describe(alter(pair, index, change))),
						name
					).to.equal(refused(T.unexpected));
				// Not canonical JSON, and two proposals where the engine gives
				// two.
				const spaced = Buffer.from(
					JSON.stringify(JSON.parse(pair[index].toString('utf8')), null, 1)
				);
				expect(
					await outcome(() =>
						at.describe(index === 0 ? [spaced, pair[1]] : [pair[0], spaced])
					)
				).to.equal(refused(T.unexpected));
				expect(await outcome(() => at.describe([pair[1], pair[0]]))).to.equal(
					refused(T.unexpected)
				);
				// Ours, in form but not the one this side proposed.
				expect(
					await outcome(() =>
						at.describe(
							alter(pair, 1 - index, (p) => (p.jointKey = peer.jointKey))
						)
					)
				).to.equal(refused(T.local));
			}
		});

		it("the roles' rules: the taker adds nothing, the giver a wallet coin and the outputs of its direction, each from the dust floor, and no transaction past the engine's bounds", async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const g = giverIndex(w);
			const t = 1 - g;
			const giver = proposalOf(pair[g]);
			const coin = giver.inputs.find((i) => !i.assets.length)!;
			const bitcoinChange = giver.outputs.find((o) => o.role === 'bitcoin')!;
			// The taker's adds, at the giver.
			for (const add of [
				edit((p) => p.inputs.push({ ...coin, serial: '3001' })),
				edit((p) => p.outputs.push({ ...bitcoinChange, serial: String(8 + t) }))
			])
				expect(
					await outcome(() => w.giver.describe(alter(pair, t, add)))
				).to.equal(refused(T.taker));
			// The giver's, at the taker.
			const at = (
				alteration: (p: ConversionProposal) => void
			): Promise<string> =>
				outcome(() => w.taker.describe(alter(pair, g, alteration)));
			expect(
				await at((p) => (p.inputs = p.inputs.filter((i) => i.assets.length)))
			).to.equal(refused(T.noCoin));
			for (const [name, alteration] of [
				[
					'a withdrawal to an asset',
					edit((p) =>
						p.outputs.push({
							...bitcoinChange,
							role: 'withdrawal',
							serial: String(6 + g),
							script: p.outputs[0].key,
							amounts: [
								{ assetId: w.terms.units.issuances[0].assetId, amount: '1' }
							]
						} as never)
					)
				],
				[
					'a second bitcoin change',
					edit((p) => p.outputs.push({ ...bitcoinChange }))
				],
				[
					'a second asset change',
					edit((p) =>
						p.outputs.push({
							...p.outputs.find((o) => o.role === 'asset-change')!
						})
					)
				]
			] as const)
				expect(await at(alteration), name).to.equal(refused(T.direction));
			// An anchor of another issuance, its proof otherwise as given.
			expect(
				await at(
					edit((p) => {
						const anchor = p.inputs.find((i) => i.assets.length)!;
						const ownership = proof.decodeProof(
							Buffer.from(anchor.assets[0].proof, 'base64')
						);
						ownership.asset.genesis.tag += ' another';
						anchor.assets[0].proof = bytes(proof.encodeProof(ownership));
					})
				)
			).to.equal(refused(T.direction));
			const floor = 546n;
			expect(
				await at(
					(p) =>
						(p.outputs.find((o) => o.role === 'bitcoin')!.sats = String(
							floor - 1n
						))
				)
			).to.equal(refused(T.dust));
			// A coin's transaction over 65,535 bytes, and one side's over 1 MiB.
			const padded = (pad: number, outputs: number): Buffer => {
				const tx = proof.decodeTx(Buffer.from(coin.prevTx, 'base64'));
				tx.txOut = [
					...Array.from({ length: outputs }, () => tx.txOut[coin.vout]),
					{
						value: 0n,
						pkScript: Buffer.concat([Buffer.of(0x6a), Buffer.alloc(pad)])
					}
				];
				return proof.encodeTx(tx, false);
			};
			expect(
				await at(
					(p) =>
						(p.inputs.find((i) => !i.assets.length)!.prevTx = bytes(
							padded(65_600, 1)
						))
				)
			).to.equal(refused(T.large));
			const shared = bytes(padded(63_000, 17));
			expect(Buffer.from(shared, 'base64').length).to.be.below(65_536);
			expect(
				await at((p) => {
					p.inputs = [
						...p.inputs.filter((i) => i.assets.length),
						...Array.from({ length: 17 }, (_, n) => ({
							prevTx: shared,
							vout: n,
							serial: String(3000 + 2 * n + g),
							assets: []
						}))
					];
				})
			).to.equal(refused(T.large));
			// A P2TR coin without its BIP 86 key is not a coin the engine takes.
			const v = await world({
				toAsset: true,
				coins: [{ kind: 'p2tr', value: 200_000n }]
			});
			const vpair = await v.pair();
			expect(
				await outcome(() =>
					v.taker.describe(
						alter(vpair, giverIndex(v), (p) => {
							const plain = p.inputs.find((i) => !i.assets.length)!;
							expect(plain.bip86).to.be.a('string');
							delete plain.bip86;
						})
					)
				)
			).to.equal(refused(T.native));
			expect(await outcome(() => v.taker.describe(vpair))).to.equal('answered');
		});

		it("the engine's Bitcoin facts against the terms, and N2: the parent's value is the terms'", async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const s = w.taker;
			const facts = (change: Fact): Promise<string> =>
				outcome(() => {
					const b = s.bitcoin() as Facts;
					change(b);
					return s.host.describeConversion(
						{ ...s.ctx, attempt: Buffer.from(s.ctx.attempt) },
						pair,
						b
					);
				});
			for (const [name, change] of [
				['feerate', fact((b) => (b.feeratePerKw += 1))],
				['lock depth', fact((b) => (b.minimumDepth += 1))],
				['lock time', fact((b) => (b.lockTime = -1))],
				[
					'candidate type',
					fact((b) => (b.candidate = { ...b.candidate, type: 'plain' }))
				],
				[
					'candidate channel type',
					fact((b) => (b.candidate = { ...b.candidate, channelType: '00' }))
				],
				[
					'candidate dusts',
					fact(
						(b) =>
							(b.candidate = {
								...b.candidate,
								dustLimitSats: [
									b.candidate.dustLimitSats[0] + 1n,
									b.candidate.dustLimitSats[1]
								]
							})
					)
				],
				[
					'candidate maxima out of order',
					fact(
						(b) =>
							(b.candidate = {
								...b.candidate,
								maxAcceptedHtlcs: [
									b.candidate.maxAcceptedHtlcs[1],
									b.candidate.maxAcceptedHtlcs[0]
								]
							})
					)
				],
				[
					'parent type',
					fact((b) => (b.parent = { ...b.parent, type: 'asset' }))
				],
				[
					'parent channel type',
					fact((b) => (b.parent = { ...b.parent, channelType: '01' }))
				],
				[
					'a parent root to an asset',
					fact((b) => (b.parent = { ...b.parent, root: Buffer.alloc(32, 1) }))
				],
				[
					'a funding key of 32 bytes',
					fact(
						(b) =>
							(b.fundingKeys = [b.fundingKeys[0].subarray(1), b.fundingKeys[1]])
					)
				],
				[
					'one funding key',
					fact((b) => (b.fundingKeys = [b.fundingKeys[0]] as never))
				],
				[
					'a parent funding key of 32 bytes',
					fact(
						(b) =>
							(b.parent = {
								...b.parent,
								fundingKeys: [
									b.parent.fundingKeys[0],
									b.parent.fundingKeys[1].subarray(1)
								]
							})
					)
				]
			] as [string, Fact][])
				expect(await facts(change), name).to.equal(refused(T.bitcoin));
			// N2: the value the engine's check 2 binds is the terms' P.
			for (const delta of [1n, -1n])
				expect(
					await facts(
						(b) =>
							(b.parent = {
								...b.parent,
								valueSats: b.parent.valueSats + delta
							})
					)
				).to.equal(refused(T.value));
			expect(await facts(() => undefined)).to.equal('answered');
		});

		it("the giver's fee: from R of the described transaction to its budget B", async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const g = giverIndex(w);
			const giver = proposalOf(pair[g]);
			const B = BigInt(w.terms.fees.budgets[w.terms.giver]);
			const fee =
				giver.inputs.reduce((n, i) => {
					const tx = proof.decodeTx(Buffer.from(i.prevTx, 'base64'));
					return n + tx.txOut[i.vout].value;
				}, 0n) -
				BigInt(w.terms.contributions[w.terms.giver]) -
				giver.outputs.reduce((n, o) => n + BigInt(o.sats), 0n);
			const by = (delta: bigint): [Buffer, Buffer] =>
				alter(pair, g, (p) => {
					const out = p.outputs.find((o) => o.role === 'bitcoin')!;
					out.sats = String(BigInt(out.sats) - delta);
				});
			// The proposal pays exactly R with its change: one sat less is short.
			expect(await outcome(() => w.taker.describe(by(-1n)))).to.equal(
				refused(T.fee)
			);
			expect(await outcome(() => w.taker.describe(by(B - fee)))).to.equal(
				'answered'
			);
			expect(await outcome(() => w.taker.describe(by(B - fee + 1n)))).to.equal(
				refused(T.fee)
			);
		});

		it("N1 again at describe, over the pair's histories: at 4 MiB and not a byte past it, so the taker checks too", async () => {
			// The giver's 600 units sell fewer: two files in the bundle.
			const w = await world({ toAsset: true });
			expect(BigInt(w.terms.units.issuances[0].amount) < 600n).to.equal(true);
			const pair = await w.pair();
			const g = giverIndex(w);
			// 1024 + ceil(8 / 3 * (h + 65,536)) is 4 MiB exactly at this h.
			const h = 1_506_944;
			const at = (length: number): Promise<string> =>
				outcome(() =>
					w.taker.describe(
						alter(pair, g, (p) => {
							p.inputs.find((i) => i.assets.length)!.assets[0].history = bytes(
								Buffer.alloc(length, 1)
							);
						})
					)
				);
			expect(await at(h)).not.to.equal(refused(T.proofs));
			expect(await at(h + 1)).to.equal(refused(T.proofs));
		});

		it("to bitcoin: the parent at N through the splice's loader, of generation 5, never converted, and the peer's keys fresh", async function () {
			if (!revocable()) return this.skip();
			const w = await world({ toAsset: false });
			const pair = await w.pair();
			const s = w.taker;
			const channelId = s.ctx.channelId;
			expect(await outcome(() => s.describe(pair))).to.equal('answered');
			// The peer's joint key one of the parent's.
			const opening = await openedChannel();
			const parentJoint = opening.pair.map((p) => p.jointKey);
			const g = giverIndex(w);
			for (const key of parentJoint)
				expect(
					await outcome(() =>
						s.describe(alter(pair, g, (p) => (p.jointKey = key)))
					)
				).to.equal(refused(T.unexpected));
			// A payout key, which only a candidate asset channel's exits pay to.
			const payoutKey = hex(
				Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, 9), true)!)
			);
			expect(
				await outcome(() =>
					s.describe(
						alter(pair, g, (p) => (p.payoutKey = '02' + payoutKey.slice(2)))
					)
				)
			).to.equal(refused(T.unexpected));
			// The withdrawal of another amount than the terms' issuance, and an
			// anchor, which a giver to bitcoin does not add.
			const issuance = w.terms.units.issuances[0];
			expect(
				await outcome(() =>
					s.describe(
						alter(pair, g, (p) => {
							const out = p.outputs.find((o) => o.role === 'withdrawal')!;
							if (out.role === 'withdrawal')
								out.amounts = [
									{
										assetId: issuance.assetId,
										amount: String(BigInt(issuance.amount) - 1n)
									}
								];
						})
					)
				)
			).to.equal(refused(T.direction));
			expect(
				await outcome(() =>
					s.describe(
						alter(pair, g, (p) =>
							p.inputs.unshift({
								...p.inputs[0],
								assets: [{ proof: '', history: '' }]
							})
						)
					)
				)
			).to.equal(refused(T.direction));
			// N2: the parent's value is the terms' and the histories' anchor's.
			expect(
				await outcome(() =>
					s.host.describeConversion(
						{ ...s.ctx, attempt: Buffer.from(s.ctx.attempt) },
						pair,
						{
							...s.bitcoin(),
							parent: { ...s.bitcoin().parent, valueSats: 100_001n }
						}
					)
				)
			).to.equal(refused(T.value));
			// The engine's value and the terms' P agree, the histories' anchor
			// pays another.
			const off = await world({
				toAsset: false,
				facts: {
					parentValueSats: '100001',
					balanceMsat: { opener: '60001000', acceptor: '40000000' }
				}
			});
			const offPair = await off.pair();
			expect(
				await outcome(() =>
					off.taker.host.describeConversion(
						{ ...off.taker.ctx, attempt: Buffer.from(off.taker.ctx.attempt) },
						offPair,
						{
							...off.taker.bitcoin(),
							parent: { ...off.taker.bitcoin().parent, valueSats: 100_001n }
						}
					)
				)
			).to.equal(refused(T.value));
			// A root that is not the parent's.
			expect(
				await outcome(() =>
					s.host.describeConversion(
						{ ...s.ctx, attempt: Buffer.from(s.ctx.attempt) },
						pair,
						{
							...s.bitcoin(),
							parent: { ...s.bitcoin().parent, root: Buffer.alloc(32, 3) }
						}
					)
				)
			).to.equal(refused(T.bitcoin));
			// A ledger past N: a round at state 1.
			const digest = Buffer.alloc(32, 0x41);
			retainSplice(s.store, `update/${channelId}/1/agreement`, digest);
			retainSplice(
				s.store,
				`update/${channelId}/1/${hex(digest)}/retained`,
				Buffer.of(1)
			);
			expect(await outcome(() => s.describe(pair))).to.equal(refused(T.ledger));
			// The giver's side: an era row that does not read (#2151 T5b4c: the
			// parent reads the current era through the splice era, where any era
			// row refused as a converted channel's), then a generation 4 opening.
			const v = w.giver;
			expect(await outcome(() => v.describe(pair))).to.equal('answered');
			v.store.transaction((tx) =>
				tx.put(conversionEraKey(channelId), JSON.stringify({ version: 1 }))
			);
			expect(await outcome(() => v.describe(pair))).to.equal(
				refused('Unreadable asset conversion era')
			);
			v.store.transaction((tx) => tx.remove(conversionEraKey(channelId)));
			const key = 'dual-opening/v1/local/' + opening.attempt;
			v.store.transaction((tx) => {
				const local = JSON.parse(tx.get(key)!) as Record<string, unknown>;
				tx.put(key, JSON.stringify({ ...local, walletGeneration: 4 }));
			});
			expect(await outcome(() => v.describe(pair))).to.equal(
				refused(T.generation)
			);
		});

		it('to bitcoin, the parent at N against the terms: no HTLC units, the one issuance at its amount, and its root', async () => {
			const { conversionParentOf } =
				await import('../src/lightning-conversion-plan');
			const id = Buffer.alloc(32, 0xa5);
			const origin = (
				balances: {
					assetId: Buffer;
					initiator: bigint;
					acceptor: bigint;
					encumbered: bigint;
				}[]
			): Parameters<typeof conversionParentOf>[0] => ({
				localOwner: 'initiator',
				localJointKey: {
					family: 212,
					index: 0,
					pubKey: '02' + '11'.repeat(32)
				},
				parent: {
					oldOutpoint: { hash: Buffer.alloc(32, 1), index: 0 },
					oldFundingRoot: Buffer.alloc(32, 2),
					initiatorKey: Buffer.alloc(32, 3),
					acceptorKey: Buffer.alloc(32, 4),
					histories: [],
					balances: balances.map((b) => ({
						...b,
						initiatorDelta: 0n,
						acceptorDelta: 0n
					}))
				}
			});
			const issuance = { assetId: hex(id), amount: '660' };
			const of = (
				o: ReturnType<typeof origin>,
				owner: 'initiator' | 'acceptor' = 'initiator',
				root = Buffer.alloc(32, 2)
			): string => {
				try {
					const parent = conversionParentOf(o, owner, issuance, root);
					return JSON.stringify({
						keys: [hex(parent.initiatorKey), hex(parent.acceptorKey)],
						units: parent.units.map((u) => [
							String(u.initiator),
							String(u.acceptor)
						])
					});
				} catch (error) {
					return (error as Error).message.replace(/^ERR_[A-Z_]+: /, '');
				}
			};
			const held = [
				{ assetId: id, initiator: 410n, acceptor: 250n, encumbered: 0n }
			];
			expect(of(origin(held))).to.equal(
				JSON.stringify({
					keys: ['03'.repeat(32), '04'.repeat(32)],
					units: [['410', '250']]
				})
			);
			// This attempt's roles, swapped from the era's.
			expect(of(origin(held), 'acceptor')).to.equal(
				JSON.stringify({
					keys: ['04'.repeat(32), '03'.repeat(32)],
					units: [['250', '410']]
				})
			);
			expect(
				of(origin([{ ...held[0], acceptor: 249n, encumbered: 1n }]))
			).to.equal(T.htlcs);
			expect(of(origin([{ ...held[0], acceptor: 251n }]))).to.equal(
				T.ledgerDiffers
			);
			expect(
				of(origin([{ ...held[0], assetId: Buffer.alloc(32, 0xb6) }]))
			).to.equal(T.ledgerDiffers);
			expect(
				of(
					origin([
						held[0],
						{
							assetId: Buffer.alloc(32, 0xb6),
							initiator: 1n,
							acceptor: 0n,
							encumbered: 0n
						}
					])
				)
			).to.equal(T.ledgerDiffers);
			expect(of(origin(held), 'initiator', Buffer.alloc(32, 9))).to.equal(
				T.bitcoin
			);
		});
	});

	describe('P1: both hosts prepare the same plan', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: equal plan digests, the attempt prepared with its pair and binding, and the plan over the layout digest, never the record's`, async function () {
				if (!toAsset && !revocable()) return this.skip();
				const w = await world({ toAsset });
				const pair = await w.pair();
				const plans = await preparedBoth(w, LAYOUT);
				expect(plans[0].digest).to.have.length(32);
				expect(plans[0].digest).to.deep.equal(plans[1].digest);
				for (const plan of plans)
					for (const member of ['consent', 'authorize', 'finalize'] as const)
						expect(plan[member]).to.be.a('function');
				const id = hex(w.attempt);
				for (const s of sidesOf(w)) {
					const rows = s.conversionRows();
					const record = JSON.parse(rows[conversionAttemptKey(id)]);
					expect(record.state).to.equal('prepared');
					expect(
						unpack(unbytes(rows[conversionAttemptKey(id) + '/paired']))
					).to.deep.equal(pair.map((p) => bytes(p)));
					const b = s.bitcoin();
					expect(
						unpack(unbytes(rows[conversionAttemptKey(id) + '/binding']))
					).to.deep.equal({
						version: 1,
						layoutDigest: hex(LAYOUT),
						planDigest: hex(plans[0].digest),
						minimumDepth: b.minimumDepth,
						lockTime: b.lockTime,
						fundingKeys: b.fundingKeys.map(hex),
						fundingIndex: 0
					});
				}
				// A second prepare is past the proposal.
				expect(await outcome(() => w.initiator.prepare(pair, LAYOUT))).to.equal(
					refused(T.past)
				);
				// The plan is over the digest the engine hands it: the record's
				// terms digest gives another plan.
				const v = await world({ toAsset });
				const terms = Buffer.from(
					conversionTermsDigest(JSON.stringify(v.terms))
				);
				const vpair = await v.pair();
				const over = [
					await v.initiator.prepare(vpair, LAYOUT),
					await v.acceptor.prepare(vpair, terms)
				];
				expect(over[0].digest).not.to.deep.equal(over[1].digest);
			});

		it('prepare needs the verification options of a start, and refuses an abandoned attempt', async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const s = w.taker;
			s.host.detach();
			await s.host.attach(s.wallet);
			expect(await outcome(() => s.prepare(pair, LAYOUT))).to.equal(
				'ERR_BEIGNET_LN_NOT_READY asset channels have not started on this wallet'
			);
			await s.host.attach(s.wallet, undefined, {
				fetchProvenance: async (): Promise<never> => {
					throw Error('History must be supplied by the contributing wallet');
				}
			});
			await s.host.abandonConversion(s.ctx, 'gone');
			expect(await outcome(() => s.prepare(pair, LAYOUT))).to.equal(
				refused(T.abandoned)
			);
		});

		it('two overlapping prepares of one attempt: both read it proposed, one writes the plan and the other finds it past its proposal in its write', async () => {
			const w = await world({ toAsset: true });
			const pair = await w.pair();
			const s = w.taker;
			const both = await Promise.all([
				outcome(() => s.prepare(pair, LAYOUT)),
				outcome(() => s.prepare(pair, LAYOUT))
			]);
			expect([...both].sort()).to.deep.equal(
				[refused(T.past), 'answered'].sort()
			);
		});
	});

	describe('P2: the plan consents, authorizes and finalizes, each once', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: equal funding at both hosts, each part replayed byte for byte`, async function () {
				if (!toAsset && !revocable()) return this.skip();
				const w = await world({ toAsset });
				const pair = await w.pair();
				const plans = await preparedBoth(w, LAYOUT);
				const consents = [
					await plans[0].consent(),
					await plans[1].consent()
				] as const;
				pair.forEach((raw, i) =>
					expect(
						ecc.verifySchnorr(
							plans[0].digest,
							Buffer.from(proposalOf(raw).jointKey, 'hex'),
							consents[i]
						),
						'consent ' + i
					).to.equal(true)
				);
				const authorizations = [
					await plans[0].authorize(consents),
					await plans[1].authorize(consents)
				] as const;
				const g = giverIndex(w);
				const lists = authorizations.map((raw) => unpack<string[]>(raw));
				if (toAsset) {
					// The taker moves nothing; the giver signs its anchor's units.
					expect(authorizations[1 - g].toString()).to.equal('[]');
					expect(lists[g]).to.have.length(1);
				} else
					// Each side signs its share of the parent's joint input.
					expect(lists.map((l) => l.length)).to.deep.equal([1, 1]);
				const funding = [
					await plans[0].finalize(consents, authorizations),
					await plans[1].finalize(consents, authorizations)
				];
				expect(funding[0]).to.deep.equal(funding[1]);
				const f = funding[0];
				expect(f.layoutDigest).to.deep.equal(LAYOUT);
				const tx = proof.decodeTx(f.transaction);
				const P = w.parent.value;
				const c = BigInt(w.terms.contributions[w.terms.giver]);
				expect(tx.txOut[0].value).to.equal(P + c);
				expect(tx.txIn[0].prevOut.hash).to.deep.equal(proof.txid(w.parent.tx));
				const id = hex(w.attempt);
				// Through the one two-form reader (#2151 T3a): the part is plain
				// JSON from T3a's finalize on.
				const part = (s: WorldSide): Record<string, unknown> => ({
					...readConversionFinal(
						s.conversionRows()[conversionAttemptKey(id) + '/final']
					)
				});
				if (toAsset) {
					expect(f.fundingRoot).to.have.length(32);
					const bundle = fundingFiles(f.fundingProofs!);
					expect(bundle.id).to.equal(id);
					// The opening's bundle, without the splice's purpose.
					expect(
						JSON.parse(f.fundingProofs!.toString('utf8'))
					).not.to.have.property('purpose');
					expect(f.proofDigest).to.deep.equal(sha(f.fundingProofs!));
				} else {
					expect(f).not.to.have.property('fundingRoot');
					expect(f).not.to.have.property('fundingProofs');
					// The core's codec bytes stay in the part for the receipts.
					const kept = unbytes(part(w.initiator).proofs as string);
					expect(
						lightning.decodeConversionProofs(kept).attemptId
					).to.deep.equal(w.attempt);
					expect(f.proofDigest).to.deep.equal(sha(kept));
				}
				expect(part(w.initiator)).to.deep.equal(part(w.acceptor));
				expect(part(w.initiator)).to.deep.include({
					version: 1,
					fundingIndex: 0,
					proofDigest: hex(f.proofDigest),
					layoutDigest: hex(LAYOUT)
				});
				// Each part again, byte for byte, writing nothing.
				const before = sidesOf(w).map((s) => s.conversionRows());
				for (const [i, plan] of plans.entries()) {
					expect(await plan.consent()).to.deep.equal(consents[i]);
					expect(await plan.authorize(consents)).to.deep.equal(
						authorizations[i]
					);
					expect(await plan.finalize(consents, authorizations)).to.deep.equal(
						f
					);
				}
				expect(sidesOf(w).map((s) => s.conversionRows())).to.deep.equal(before);
				if (toAsset) {
					// A stored part answers even where its work would now refuse:
					// the giver's units released, its authorization stands as given.
					await w.giver.wallet.stores.assets.releaseAssets!(w.tag);
					expect(await plans[g].authorize(consents)).to.deep.equal(
						authorizations[g]
					);
				}
			});

		it('each call waits for the wallet lock and reads the tombstone in it: an abandon before finalize refuses it, and one while authorize signs leaves no part', async () => {
			const w = await world({ toAsset: true });
			const plans = await preparedBoth(w, LAYOUT);
			const g = giverIndex(w);
			const giverPlan = plans[g];
			// Nothing while the lock is held.
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			void w.giver.wallet.lock('wallet', () => held);
			let consented = false;
			const consent = giverPlan.consent().then((c) => {
				consented = true;
				return c;
			});
			await tick();
			await tick();
			expect(consented).to.equal(false);
			release();
			const consents = [
				g === 0 ? await consent : await plans[0].consent(),
				g === 1 ? await consent : await plans[1].consent()
			] as const;
			// An abandon while the giver's authorize reads its records.
			let open!: () => void;
			w.giver.gate = new Promise<void>((resolve) => (open = resolve));
			const assets = w.giver.wallet.stores.assets;
			const list = assets.listAssets.bind(assets);
			assets.listAssets = async (): ReturnType<typeof list> => {
				await w.giver.gate;
				return list();
			};
			const authorizing = outcome(() => giverPlan.authorize(consents));
			await tick();
			// The tombstone lands at once; the releases wait for the lock.
			const abandoning = w.giver.host.abandonConversion(w.giver.ctx, 'gone');
			open();
			expect(await authorizing).to.equal(refused(T.abandoned));
			await abandoning;
			const id = hex(w.attempt);
			expect(w.giver.conversionRows()).not.to.have.property(
				conversionAttemptKey(id) + '/auth'
			);
			// The taker's plan still runs; an abandon before its finalize refuses it.
			const takerPlan = plans[1 - g];
			const takerAuth = await takerPlan.authorize(consents);
			await w.taker.host.abandonConversion(w.taker.ctx, 'gone');
			expect(
				await outcome(() =>
					takerPlan.finalize(
						consents,
						g === 0
							? [Buffer.from('[]'), takerAuth]
							: [takerAuth, Buffer.from('[]')]
					)
				)
			).to.equal(refused(T.abandoned));
			expect(await outcome(() => takerPlan.consent())).to.equal(
				refused(T.abandoned)
			);
		});

		it("authorize rechecks the giver's reservation, and signs only inputs this side proposed", async () => {
			const w = await world({ toAsset: true });
			const plans = await preparedBoth(w, LAYOUT);
			const g = giverIndex(w);
			const consents = [
				await plans[0].consent(),
				await plans[1].consent()
			] as const;
			// Each way a selected record stops being the giver's own, though
			// still reserved by the tag: spent, spent elsewhere, watched only,
			// or another asset.
			const assets = w.giver.wallet.stores.assets;
			const list = assets.listAssets.bind(assets);
			type Row = Awaited<ReturnType<typeof list>>[number];
			for (const [name, change] of [
				['spent', (r: Row): Row => ({ ...r, spent: true })],
				[
					'spent externally',
					(r: Row): Row => ({ ...r, spentExternally: true })
				],
				['watch only', (r: Row): Row => ({ ...r, watchOnly: true })],
				['another asset', (r: Row): Row => ({ ...r, asset: r.asset + '00' })]
			] as const) {
				assets.listAssets = async (): ReturnType<typeof list> =>
					(await list()).map((r) => (r.reservedBy === w.tag ? change(r) : r));
				expect(
					await outcome(() => plans[g].authorize(consents)),
					name
				).to.equal(refused(T.reservation));
			}
			assets.listAssets = list;
			await w.giver.wallet.stores.assets.releaseAssets!(w.tag);
			expect(await outcome(() => plans[g].authorize(consents))).to.equal(
				refused(T.reservation)
			);
			expect(w.giver.conversionRows()).not.to.have.property(
				conversionAttemptKey(hex(w.attempt)) + '/auth'
			);
			// A plan over a local plan that kept no records of its anchors.
			const v = await world({ toAsset: true });
			const vg = giverIndex(v);
			const vpair = await v.pair();
			const key = conversionLocalKey(hex(v.attempt));
			const rows = v.giver.conversionRows();
			const local = unpack<Record<string, unknown>>(unbytes(rows[key]));
			v.giver.store.transaction((tx) =>
				tx.put(key, pack({ ...local, selected: [] }).toString('base64'))
			);
			const vplans = [
				await v.initiator.prepare(vpair, LAYOUT),
				await v.acceptor.prepare(vpair, LAYOUT)
			];
			const vconsents = [
				await vplans[0].consent(),
				await vplans[1].consent()
			] as const;
			expect(await outcome(() => vplans[vg].authorize(vconsents))).to.equal(
				refused(T.notProposed)
			);
		});

		it('finalize uses every authorization exactly once', async () => {
			const w = await world({ toAsset: true });
			const plans = await preparedBoth(w, LAYOUT);
			const g = giverIndex(w);
			const consents = [
				await plans[0].consent(),
				await plans[1].consent()
			] as const;
			const auth = [
				await plans[0].authorize(consents),
				await plans[1].authorize(consents)
			];
			const list = unpack<string[]>(auth[g]);
			const with_ = (giverList: unknown): [Buffer, Buffer] =>
				(g === 0 ? [pack(giverList), auth[1]] : [auth[0], pack(giverList)]) as [
					Buffer,
					Buffer
				];
			for (const [name, authorizations] of [
				['one more', with_([...list, list[0]])],
				['one fewer', with_([])],
				['not a list', with_({ a: 1 })],
				['not a signature', with_(['00'])],
				[
					'the taker signing',
					g === 0 ? [auth[0], pack(list)] : [pack(list), auth[1]]
				]
			] as [string, [Buffer, Buffer]][])
				expect(
					await outcome(() => plans[g].finalize(consents, authorizations)),
					name
				).to.equal(refused(T.authorizations));
			expect(
				await outcome(() =>
					plans[g].finalize(consents, auth as unknown as [Buffer, Buffer])
				)
			).to.equal('answered');
		});
	});

	describe("E1: the engine's own layout checks over the hosts' descriptions (0.47.0 and 0.47.1)", () => {
		/** The layout fields the engine fills from the attempt and the terms, as its transport does. */
		const layoutBase = (
			engine: NonNullable<ReturnType<typeof internals>>,
			w: World,
			pair: AssetOpenPair<Buffer>
		): Record<string, unknown> => {
			const s = w.initiator;
			const t = w.terms;
			const b = s.bitcoin();
			const order = <V>(p: { opener: V; acceptor: V }): [V, V] => ordered(s, p);
			const big = (p: { opener: string; acceptor: string }): [bigint, bigint] =>
				order(p).map(BigInt) as [bigint, bigint];
			const digest = conversionTermsDigest(JSON.stringify(t));
			const conversion = {
				termsDigest: digest,
				targetType: Buffer.from(t.targetType, 'hex')
			};
			const channelId = Buffer.from(t.channelId, 'hex');
			const [r0, r1] = big(t.contributions);
			return {
				attempt: Buffer.from(w.attempt),
				chainHash: Buffer.from(engine.chainHashes!.REGTEST_CHAIN_HASH),
				channelId,
				init: engine.spliceMessages!.encodeSpliceMessage({
					channelId,
					fundingPubkey: b.fundingKeys[0],
					relativeSatoshis: r0,
					fundingFeeratePerkw: t.fees.feeratePerKw,
					locktime: b.lockTime,
					lockDepth: t.lockDepth,
					conversion
				}),
				ack: engine.spliceMessages!.encodeSpliceAckMessage({
					channelId,
					fundingPubkey: b.fundingKeys[1],
					relativeSatoshis: r1,
					lockDepth: t.lockDepth,
					conversion
				}),
				termsDigest: digest,
				targetType: conversion.targetType,
				direction: t.direction,
				parent: Transaction.fromBuffer(proof.encodeTx(w.parent.tx)),
				parentIndex: w.parent.index,
				parentKeys: b.parent.fundingKeys,
				parentType: b.parent.type,
				...(w.parent.root && { parentRoot: Buffer.from(w.parent.root) }),
				stateNumber: BigInt(t.parent.stateNumber),
				parentBalancesMsat: big(s.terms.facts.balanceMsat),
				feeratePerKw: t.fees.feeratePerKw,
				feeBudgets: big(t.fees.budgets),
				candidateMaxAcceptedHtlcs: order(t.candidate.maxAcceptedHtlcs),
				candidateDustSats: big(t.candidate.dustLimitSats),
				firstCommitment: {
					balanceMsat: big(t.firstCommitment.balanceMsat),
					units: (t.firstCommitment.units ?? []).map((u) => {
						const [initiator, acceptor] = big(u);
						return { assetId: u.assetId, initiator, acceptor };
					})
				},
				proposalDigests: [sha(pair[0]), sha(pair[1])]
			};
		};
		/** The engine's map and checks of `description` at `side`. */
		const checked = (
			engine: NonNullable<ReturnType<typeof internals>>,
			w: World,
			side: WorldSide,
			base: Record<string, unknown>,
			description: unknown
		): Record<string, unknown> => {
			const relativeSatoshis = ordered(side, w.terms.contributions).map(
				BigInt
			) as [bigint, bigint];
			const layout = engine.layout!.describedConversionLayout(
				base,
				relativeSatoshis,
				description
			);
			engine.layout!.checkConversionLayout(layout, {
				terms: JSON.parse(JSON.stringify(w.terms)),
				isInitiator: side.ctx.isInitiator,
				isOpener: side.ctx.isOpener,
				parentValueSats: w.parent.value,
				relativeSatoshis
			});
			return layout;
		};
		const failure = (run: () => unknown): string => {
			try {
				run();
			} catch (error) {
				return (error as Error).message;
			}
			return 'passed';
		};

		for (const [toAsset, giverInitiates, takerRole] of [
			[true, false, 'opener'],
			[true, false, 'acceptor'],
			[true, true, 'opener'],
			[true, true, 'acceptor'],
			[false, false, 'opener'],
			[false, false, 'acceptor'],
			[false, true, 'opener'],
			[false, true, 'acceptor']
		] as const)
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}${!toAsset && giverInitiates ? ' and bringing coin' : ''}, the taker the ${takerRole}: both descriptions pass the layout checks with equal digests, the finalized funding passes the frozen-candidate check, and a fee past B fails check 7`, async function () {
				const engine = internals();
				if (
					!engine?.layout ||
					!engine.spliceMessages ||
					!engine.chainHashes ||
					!named('assetConversion:v1') ||
					(!toAsset && !revocable())
				)
					return this.skip();
				const w = await world({
					toAsset,
					giverInitiates,
					takerRole,
					...(!toAsset &&
						giverInitiates && {
							facts: takerRole === 'opener' ? BRINGS : BRINGS_OPENER
						})
				});
				if (!toAsset && giverInitiates)
					expect(BigInt(w.terms.contributions[w.terms.giver]) > 0n).to.equal(
						true
					);
				const { pair, descriptions } = await describedBoth(w);
				const base = layoutBase(engine, w, pair);
				const layouts = sidesOf(w).map((s, i) =>
					checked(engine, w, s, base, descriptions[i])
				);
				const digests = layouts.map((l) =>
					engine.layout!.assetConversionLayoutDigest(l)
				);
				expect(digests[0]).to.deep.equal(digests[1]);
				const plans = await preparedBoth(w, digests[0]);
				expect(plans[0].digest).to.deep.equal(plans[1].digest);
				const consents = [
					await plans[0].consent(),
					await plans[1].consent()
				] as const;
				const authorizations = [
					await plans[0].authorize(consents),
					await plans[1].authorize(consents)
				] as const;
				for (const [i, s] of sidesOf(w).entries()) {
					const funding = await plans[i].finalize(consents, authorizations);
					const verified = engine.layout!.verifyConversionCandidate(
						layouts[i],
						{
							layoutDigest: digests[i],
							agreement: engine.layout!.assetConversionAgreementDigest(
								digests[i],
								plans[i].digest
							),
							planDigest: plans[i].digest
						},
						s.ctx.isInitiator,
						Transaction.fromBuffer(funding.transaction),
						funding as unknown as Record<string, unknown>,
						authorizations
					);
					expect(verified.proofDigest).to.deep.equal(funding.proofDigest);
				}
				// The giver's fee raised one sat past B: check 7.
				const g = giverIndex(w);
				const giver = proposalOf(pair[g]);
				const B = BigInt(w.terms.fees.budgets[w.terms.giver]);
				const fee =
					giver.inputs.reduce((n, input) => {
						const tx = proof.decodeTx(Buffer.from(input.prevTx, 'base64'));
						return n + tx.txOut[input.vout].value;
					}, 0n) -
					BigInt(w.terms.contributions[w.terms.giver]) -
					giver.outputs.reduce((n, out) => n + BigInt(out.sats), 0n);
				const change = BigInt(
					giver.outputs.find((o) => o.role === 'bitcoin')!.serial
				);
				const raised = {
					...descriptions[0],
					outputs: descriptions[0].outputs.map((o) =>
						o.serialId === change
							? { ...o, valueSats: o.valueSats - (B - fee + 1n) }
							: o
					)
				};
				expect(
					failure(() => checked(engine, w, w.initiator, base, raised))
				).to.equal('Asset conversion exceeds its fee budgets');
				if (!toAsset) {
					// A giver without its coin: check 7, before check 14.
					const coinless = {
						...descriptions[0],
						inputs: descriptions[0].inputs.filter((i) => i.isShared)
					};
					expect(
						failure(() => checked(engine, w, w.initiator, base, coinless))
					).to.equal('Asset conversion exceeds its fee budgets');
				}
			});

		for (const [toAsset, giverInitiates, takerRole] of [
			[true, false, 'opener'],
			[true, false, 'acceptor'],
			[true, true, 'opener'],
			[true, true, 'acceptor'],
			[false, false, 'opener'],
			[false, false, 'acceptor'],
			[false, true, 'opener'],
			[false, true, 'acceptor']
		] as const)
			it(`E2 (#2151 T3a), ${toAsset ? 'to an asset' : 'to bitcoin'}, the giver ${giverInitiates ? 'initiating' : 'accepting'}, the taker the ${takerRole}: each host's final digest over its final part is the engine's assetConversionFinalDigest and verifyConversionCandidate's, and its exits sign over that digest`, async function () {
				const engine = internals();
				if (
					!engine?.layout ||
					!engine.spliceMessages ||
					!engine.chainHashes ||
					!named('assetConversion:v1') ||
					!revocable()
				)
					return this.skip();
				const w = await world({
					toAsset,
					giverInitiates,
					takerRole,
					...(!toAsset &&
						giverInitiates && {
							facts: takerRole === 'opener' ? BRINGS : BRINGS_OPENER
						})
				});
				const { pair, descriptions } = await describedBoth(w);
				const base = layoutBase(engine, w, pair);
				const layouts = sidesOf(w).map((s, i) =>
					checked(engine, w, s, base, descriptions[i])
				);
				const digests = layouts.map((l) =>
					engine.layout!.assetConversionLayoutDigest(l)
				);
				const plans = await preparedBoth(w, digests[0]);
				const consents: [Buffer, Buffer] = [
					await plans[0].consent(),
					await plans[1].consent()
				];
				const authorizations: [Buffer, Buffer] = [
					await plans[0].authorize(consents),
					await plans[1].authorize(consents)
				];
				const funding = [
					await plans[0].finalize(consents, authorizations),
					await plans[1].finalize(consents, authorizations)
				];
				// A module T3a adds, read here so the file loads on its base.
				const { conversionFinalDigest } =
					await import('../src/lightning-conversion-exits');
				for (const [i, s] of sidesOf(w).entries()) {
					const verified = engine.layout!.verifyConversionCandidate(
						layouts[i],
						{
							layoutDigest: digests[i],
							agreement: engine.layout!.assetConversionAgreementDigest(
								digests[i],
								plans[i].digest
							),
							planDigest: plans[i].digest
						},
						s.ctx.isInitiator,
						Transaction.fromBuffer(funding[i].transaction),
						funding[i] as unknown as Record<string, unknown>,
						authorizations
					);
					const part = readConversionFinal(
						s.conversionRows()[conversionAttemptKey(hex(w.attempt)) + '/final']
					);
					const digest = conversionFinalDigest({
						layoutDigest: digests[i],
						targetType: w.terms.targetType,
						transaction: unbytes(part.transaction),
						...(part.root !== undefined && {
							root: Buffer.from(part.root, 'hex')
						}),
						authorizations: [
							Buffer.from(part.authorizations![0], 'hex'),
							Buffer.from(part.authorizations![1], 'hex')
						],
						proofDigest: Buffer.from(part.proofDigest, 'hex')
					});
					expect(digest).to.deep.equal(verified.finalDigest);
					expect(digest).to.deep.equal(
						engine.layout!.assetConversionFinalDigest(
							digests[i],
							Buffer.from(w.terms.targetType, 'hex'),
							Transaction.fromBuffer(funding[i].transaction).getHash(),
							funding[i].fundingRoot,
							authorizations,
							funding[i].proofDigest
						)
					);
					// The host's own scope takes the engine's digest.
					const views = exitViews(w, s, {
						layoutDigest: digests[i],
						pair,
						plans: [plans[0], plans[1]],
						consents,
						authorizations,
						funding: funding[i],
						description: descriptions[i]
					});
					expect(views.finalDigest).to.deep.equal(verified.finalDigest);
					views.finalDigest = Buffer.from(verified.finalDigest);
					expect(
						await outcome(() =>
							s.host.signConversionExits(
								{
									...s.ctx,
									attempt: Buffer.from(s.ctx.attempt),
									parent: { ...s.ctx.parent }
								},
								views
							)
						)
					).to.equal('answered');
				}
			});

		it("to an asset, a description without the giver's anchors, coin and outputs, its movements kept, fails check 14", async function () {
			const engine = internals();
			if (
				!engine?.layout ||
				!engine.spliceMessages ||
				!engine.chainHashes ||
				!named('assetConversion:v1')
			)
				return this.skip();
			// 617,594,000 msat buy exactly the 600 units the giver holds above
			// the keep, its room for ten asset payments included (TF2): no
			// asset change, so its one movement is into the funding output.
			const w = await world({
				toAsset: true,
				facts: { balanceMsat: { opener: '617594000', acceptor: '382406000' } }
			});
			expect(w.terms.units.issuances[0].amount).to.equal('600');
			const { pair, descriptions } = await describedBoth(w);
			const base = layoutBase(engine, w, pair);
			const d = descriptions[0];
			expect(failure(() => checked(engine, w, w.initiator, base, d))).to.equal(
				'passed'
			);
			const bare = {
				...d,
				inputs: d.inputs.filter((i) => i.isShared),
				outputs: d.outputs.filter((o) => o.kind === 'funding')
			};
			expect(d.movements).to.have.length(1);
			expect(
				failure(() => checked(engine, w, w.initiator, base, bare))
			).to.equal('Asset conversion layout has no input from the quote giver');
		});
	});
});
