import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import {
	lightning,
	proof,
	tapchannel,
	tapchannelmsg,
	tapgarden,
	type TapError
} from 'ts-tap';
import { readConversionFinal } from '../src/lightning-conversion-plan';
import type { ConversionParentPart } from '../src/lightning-conversion-plan';
import type { ConversionLocalPlan } from '../src/lightning-conversion-propose';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import { loadWalletSpliceExits } from '../src/lightning-dual-splice-exits';
import {
	conversionAttemptKey,
	conversionJson,
	conversionLocalKey,
	conversionReleaseKey,
	readConversionJson
} from '../src/lightning-dual-conversion-store';
import {
	bytes,
	hex,
	pack,
	stored,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import {
	updateOutputs,
	updateRequest
} from '../src/lightning-dual-update-holder';
import type {
	FundingInventory,
	UpdateLedger
} from '../src/lightning-dual-update-state';
import type {
	UpdateHolder,
	UpdateRound
} from '../src/lightning-dual-update-types';
import { scripts } from '../src/lightning-engine';
import type {
	IAssetConversionContext,
	IAssetConversionExitEvidence,
	IAssetConversionExitReceipt,
	IAssetConversionHostExitViews,
	IAssetNode,
	IAssetOpenExit,
	IFinalExitBranch,
	IFinalFundingReference
} from '../src/lightning-engine';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import {
	conversionWorld,
	exactOf,
	exitViews,
	finalDigestOf,
	finalized,
	openedChannel,
	type ExactCommitments,
	type Finalized,
	type World,
	type WorldOptions,
	type WorldSide
} from './lightning-conversion-world';
import { fundingPrivateKey } from './lightning-dual-splice-test-keys';
import {
	base,
	bp,
	point as updatePoint
} from './lightning-dual-update-fixture';
import { internals } from './lightning-engine-internals';

// An engine resolved outside the checkout brings its own bitcoinjs-lib.
initEccLib(ecc);

/*
 * retainConversionExits of #2151 T3b over two hosts: the receipt's two
 * branches in the engine's forms, to an asset and to bitcoin, in both
 * roles; the buyer's withdrawal receipts to bitcoin; `exact` checked; the
 * record `retained` with its final digest and the part written once; the
 * abandon race and the first attach's step; and the engine's own receipt
 * check, branch forms and views over the host's answers (E3 to E5).
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	frozen: 'Asset conversion exits need the frozen funding',
	funding: 'Asset conversion exit views differ from the frozen funding',
	exact: 'Asset conversion exit commitments differ from the signed views',
	withdrawals: 'Asset conversion withdrawals differ from the frozen funding',
	restart: 'Asset conversion ended by a restart'
};
/** The engine's receipt texts (SIG's CONVERSION_ROUND_TEXTS). */
const E = {
	receipt: 'Host receipt differs from the signed asset conversion commitments',
	withdrawal: 'Conversion withdrawal receipt differs from the layout'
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
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
/** The engine's surfaces name the conversion from 0.47.0. */
const named = (surface: string): boolean =>
	(
		native.channel as {
			AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
		}
	).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;

const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
const sidesOf = (w: World): [WorldSide, WorldSide] => [w.initiator, w.acceptor];
const partKey = (w: World, name: string): string =>
	conversionAttemptKey(hex(w.attempt)) + '/' + name;
const partOf = (s: WorldSide, w: World, name: string): string | undefined =>
	s.conversionRows()[partKey(w, name)];
const recordOf = (s: WorldSide, w: World): Record<string, unknown> =>
	JSON.parse(s.conversionRows()[conversionAttemptKey(hex(w.attempt))]);
/** Fresh transactions of `x`, as the engine hands each call its own. */
const copyExact = (x: ExactCommitments): ExactCommitments => ({
	parent: {
		local: Transaction.fromBuffer(x.parent.local.toBuffer()),
		remote: Transaction.fromBuffer(x.parent.remote.toBuffer())
	},
	candidate: {
		local: Transaction.fromBuffer(x.candidate.local.toBuffer()),
		remote: Transaction.fromBuffer(x.candidate.remote.toBuffer())
	}
});

/** One side of a world through verify: its views, its evidence and its exact commitments. */
interface Side {
	s: WorldSide;
	views: IAssetConversionHostExitViews;
	evidence: IAssetConversionExitEvidence;
	exact: ExactCommitments;
}
interface Verified {
	w: World;
	f: Finalized;
	sides: [Side, Side];
	/** The giver's and the taker's. */
	giver: Side;
	taker: Side;
}
/** A plan world finalized, both shares signed and both sides verified. */
const verified = async (
	o: Omit<WorldOptions, 'plan'>,
	views?: (
		s: WorldSide,
		w: World,
		f: Finalized
	) => IAssetConversionHostExitViews
): Promise<Verified> => {
	const w = await conversionWorld({ plan: true, ...o });
	const f = await finalized(w);
	const viewsOf = (s: WorldSide): IAssetConversionHostExitViews =>
		views ? views(s, w, f) : exitViews(w, s, f);
	const shares: [Buffer, Buffer] = [
		await w.initiator.host.signConversionExits(
			ctxOf(w.initiator),
			viewsOf(w.initiator)
		),
		await w.acceptor.host.signConversionExits(
			ctxOf(w.acceptor),
			viewsOf(w.acceptor)
		)
	];
	const sides = [] as unknown as [Side, Side];
	for (const s of sidesOf(w)) {
		const v = viewsOf(s);
		const evidence = await s.host.verifyConversionExits(ctxOf(s), viewsOf(s), [
			Buffer.from(shares[0]),
			Buffer.from(shares[1])
		]);
		sides.push({ s, views: v, evidence, exact: exactOf(w, s, f, evidence, v) });
	}
	const giver = sides.find((x) => x.s === w.giver)!;
	const taker = sides.find((x) => x.s === w.taker)!;
	return { w, f, sides, giver, taker };
};
/** Retain at `x`'s side, over fresh copies of its views and exact commitments unless given. */
const retain = (
	x: Side,
	o: {
		views?: IAssetConversionHostExitViews;
		exact?: ExactCommitments;
		ctx?: IAssetConversionContext;
	} = {}
): Promise<IAssetConversionExitReceipt> =>
	x.s.host.retainConversionExits(
		o.ctx ?? ctxOf(x.s),
		o.views ?? copyViews(x.views),
		copyExact(o.exact ?? x.exact)
	);
/** A fresh copy of views: their transactions and buffers too. */
const copyViews = (
	v: IAssetConversionHostExitViews
): IAssetConversionHostExitViews => {
	const holder = (h: UpdateHolder): UpdateHolder => ({
		...h,
		point: Buffer.from(h.point),
		tx: Transaction.fromBuffer(h.tx.toBuffer()),
		outputMap: { ...h.outputMap }
	});
	const branch = <B extends IAssetConversionHostExitViews['parent']>(
		b: B
	): B => ({
		...b,
		funding: { ...b.funding },
		local: holder(b.local),
		remote: holder(b.remote),
		...('fundingRoot' in b && { fundingRoot: Buffer.from(b.fundingRoot) })
	});
	return {
		...v,
		finalDigest: Buffer.from(v.finalDigest),
		layoutDigest: Buffer.from(v.layoutDigest),
		paymentBasepoints: [
			Buffer.from(v.paymentBasepoints[0]),
			Buffer.from(v.paymentBasepoints[1])
		],
		parent: branch(v.parent),
		candidate: branch(v.candidate),
		...(v.withdrawals && { withdrawals: v.withdrawals.map((x) => ({ ...x })) })
	};
};

/** A funding reference by its five fields. */
const reference = (f: IFinalFundingReference): IFinalFundingReference => ({
	fundingTxHex: f.fundingTxHex,
	fundingOutputIndex: f.fundingOutputIndex,
	localFundingPubkey: f.localFundingPubkey,
	remoteFundingPubkey: f.remoteFundingPubkey,
	localFundingKeyIndex: f.localFundingKeyIndex
});
/**
 * The branches section 5 names, written out here from the views, the
 * exact commitments, the evidence and the parts: a plain branch's holders
 * at the terms' feerate; an asset branch's with their leaves and their own
 * balance output by the view's map, units or none.
 */
const expectedBranches = (
	v: Verified,
	x: Side,
	depths: { parent: number; candidate: number }
): { parent: IFinalExitBranch; candidate: IFinalExitBranch } => {
	const { w, f } = v;
	const F = w.terms.firstCommitment.commitmentFeeratePerKw;
	const views = x.views;
	const branchBase = (b: 'parent' | 'candidate'): Record<string, unknown> => ({
		funding: reference(views[b].funding),
		fundingTxid: Transaction.fromHex(views[b].funding.fundingTxHex).getId(),
		outputIndex: views[b].funding.fundingOutputIndex,
		localCommitment: x.exact[b].local.toHex(),
		remoteCommitment: x.exact[b].remote.toHex()
	});
	const holder = (h: UpdateHolder): Record<string, string> => ({
		point: hex(h.point),
		localBalanceMsat: String(h.localBalanceMsat),
		remoteBalanceMsat: String(h.remoteBalanceMsat)
	});
	const plain = (b: 'parent' | 'candidate'): IFinalExitBranch =>
		({
			type: 'plain',
			channelType: views[b].channelType,
			minimumDepth: depths[b],
			...branchBase(b),
			localRecovery: { ...holder(views[b].local), feeratePerKw: F, htlcs: [] },
			remoteRecovery: { ...holder(views[b].remote), feeratePerKw: F, htlcs: [] }
		}) as unknown as IFinalExitBranch;
	const asset = (
		b: 'parent' | 'candidate',
		root: string,
		proofs: string,
		exits: Record<'local' | 'remote', IAssetOpenExit>
	): IFinalExitBranch =>
		({
			type: 'asset',
			feeratePerKw: F,
			minimumDepth: depths[b],
			...branchBase(b),
			fundingRoot: root,
			fundingProofs: proofs,
			localProofs: exits.local.proofs,
			remoteProofs: exits.remote.proofs,
			localRecovery: {
				...holder(views[b].local),
				ownedOutputIndex: views[b].local.outputMap.toLocal ?? null,
				toLocal: exits.local.toLocal ?? null,
				toRemote: exits.local.toRemote ?? null,
				htlcs: []
			},
			remoteRecovery: {
				...holder(views[b].remote),
				ownedOutputIndex: views[b].remote.outputMap.toRemote ?? null,
				toLocal: exits.remote.toLocal ?? null,
				toRemote: exits.remote.toRemote ?? null,
				htlcs: []
			}
		}) as unknown as IFinalExitBranch;
	if (w.toAsset)
		return {
			parent: plain('parent'),
			candidate: asset(
				'candidate',
				hex(f.funding.fundingRoot!),
				hex(f.funding.fundingProofs!),
				x.evidence.candidate!
			)
		};
	const part = readConversionJson<ConversionParentPart>(
		partOf(x.s, w, 'parent')!
	);
	return {
		parent: asset(
			'parent',
			part.fundingRoot,
			part.fundingProofs,
			x.evidence.parent!
		),
		candidate: plain('candidate')
	};
};
/** The giver's withdrawal receipts to bitcoin, from the codec bytes of `final`: one per owned movement. */
const expectedWithdrawals = (
	v: Verified,
	x: Side
): IAssetConversionExitReceipt['withdrawals'] => {
	const final = readConversionFinal(partOf(x.s, v.w, 'final')!);
	const codec = lightning.decodeConversionProofs(unbytes(final.proofs));
	return (x.views.withdrawals ?? [])
		.filter((m) => m.owner === 'local')
		.map((m) => {
			const r = codec.receipts.find(
				(c) => c.outputIndex === m.outputIndex && hex(c.assetId) === m.assetId
			)!;
			return {
				outputIndex: m.outputIndex,
				assetId: m.assetId,
				units: String(m.units),
				proof: hex(proof.encodeFile(r.provenance))
			};
		});
};

/** A transaction with one change made. */
const changed = (
	tx: Transaction,
	change: (t: Transaction) => void
): Transaction => {
	const t = Transaction.fromBuffer(tx.toBuffer());
	change(t);
	return t;
};
/** The fixture key bytes of a world key pair, opener first, as `exactOf` finds them. */
const ids = (k: { opener: Buffer; acceptor: Buffer }): number[] =>
	[k.opener, k.acceptor].map((key) => {
		for (let n = 1; n < 256; n++) if (pub(n).equals(key)) return n;
		throw Error('a world key of no fixture byte');
	});
/**
 * `t` signed again over `f`'s output by `key`, as the engine's aggregate
 * would sign it: the signature is valid, so only another check can refuse.
 */
const resign = (
	t: Transaction,
	f: IFinalFundingReference,
	key: Buffer
): void => {
	const prev = Transaction.fromHex(f.fundingTxHex).outs[f.fundingOutputIndex];
	const digest = t.hashForWitnessV1(0, [prev.script], [prev.value], 0);
	const sig = Buffer.from(ecc.signSchnorr(digest, key));
	expect(ecc.verifySchnorr(digest, prev.script.subarray(2), sig)).to.equal(
		true
	);
	t.setWitness(0, [sig]);
};
/** `x` with one commitment replaced. */
const withOne = (
	x: ExactCommitments,
	b: 'parent' | 'candidate',
	side: 'local' | 'remote',
	tx: Transaction
): ExactCommitments => {
	const c = copyExact(x);
	c[b][side] = tx;
	return c;
};

describe('retainConversionExits of the wallet host (#2151 T3b)', function () {
	this.timeout(180000);

	describe('R1: retain to an asset, both roles', () => {
		for (const giverInitiates of [false, true])
			it(`the giver ${giverInitiates ? 'initiating' : 'accepting'}: the receipt's branches field for field, the plain parent at 3 with no depth named, the giver's own candidate output with no unit, no withdrawal; the record retained with its digest, and a replay byte-equal`, async function () {
				if (!revocable()) return this.skip();
				const v = await verified({ toAsset: true, giverInitiates });
				const { w } = v;
				for (const x of v.sides) {
					const receipt = await retain(x);
					const branches = expectedBranches(v, x, {
						parent: 3,
						candidate: w.terms.lockDepth
					});
					expect(receipt).to.deep.equal({
						channelId: x.s.ctx.channelId,
						finalDigest: hex(x.views.finalDigest),
						stateNumber: x.s.ctx.parent.stateNumber,
						...branches,
						withdrawals: []
					});
					// The part is the receipt in plain JSON, and the answer its parse.
					const part = partOf(x.s, w, 'exits')!;
					expect(readConversionJson(part)).to.deep.equal(receipt);
					expect(JSON.stringify(receipt)).to.equal(part);
					expect(recordOf(x.s, w)).to.include({
						state: 'retained',
						finalDigest: hex(x.views.finalDigest)
					});
					// A replay: the same bytes, nothing written.
					const rows = x.s.conversionRows();
					expect(JSON.stringify(await retain(x))).to.equal(part);
					expect(x.s.conversionRows()).to.deep.equal(rows);
				}
				// The giver holds no unit on the candidate, yet names its own outputs.
				const g = v.giver;
				const receipt = readConversionJson<IAssetConversionExitReceipt>(
					partOf(g.s, w, 'exits')!
				);
				const c = receipt.candidate as Extract<
					IFinalExitBranch,
					{ type: 'asset' }
				>;
				const own = tapchannelmsg.decodeCommitment(
					Buffer.from(c.localProofs, 'hex')
				);
				expect(own.localAssets).to.have.length(0);
				expect(own.remoteAssets.length).to.be.greaterThan(0);
				expect(c.localRecovery.ownedOutputIndex).to.be.a('number');
				expect(c.localRecovery.ownedOutputIndex).to.equal(
					g.views.candidate.local.outputMap.toLocal
				);
				const peer = tapchannelmsg.decodeCommitment(
					Buffer.from(c.remoteProofs, 'hex')
				);
				expect(peer.remoteAssets).to.have.length(0);
				expect(c.remoteRecovery.ownedOutputIndex).to.be.a('number');
				expect(c.remoteRecovery.ownedOutputIndex).to.equal(
					g.views.candidate.remote.outputMap.toRemote
				);
			});

		it("the plain parent's depth from the views where they name it, else 3, never the lock depth; a named candidate depth is the lock depth", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: true, attempt: 0xb1 });
			const x = v.taker;
			const views = copyViews(x.views);
			views.parent.minimumDepth = 6;
			views.candidate.minimumDepth = v.w.terms.lockDepth;
			const receipt = await retain(x, { views });
			expect(receipt.parent.minimumDepth).to.equal(6);
			expect(receipt.candidate.minimumDepth).to.equal(v.w.terms.lockDepth);
			const y = v.giver;
			const other = copyViews(y.views);
			other.parent.minimumDepth = 144;
			expect((await retain(y, { views: other })).parent.minimumDepth).to.equal(
				144
			);
		});

		it('refuses without exit-evidence, and each exact refusal on either branch, writing nothing', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: true, attempt: 0xb2 });
			const x = v.taker;
			// Another world, retained before its verify: nothing was verified.
			const early = await conversionWorld({
				plan: true,
				toAsset: true,
				attempt: 0xb3
			});
			const ef = await finalized(early);
			const s = early.taker;
			await s.host.signConversionExits(ctxOf(s), exitViews(early, s, ef));
			expect(
				await outcome(() =>
					s.host.retainConversionExits(
						ctxOf(s),
						exitViews(early, s, ef),
						copyExact(x.exact)
					)
				)
			).to.equal(refused(T.frozen));
			expect(partOf(s, early, 'exits')).to.equal(undefined);
			const rows = x.s.conversionRows();
			const cases: [string, ExactCommitments][] = [];
			for (const b of ['parent', 'candidate'] as const) {
				for (const side of ['local', 'remote'] as const) {
					cases.push([
						`${b} ${side} another outpoint`,
						withOne(
							x.exact,
							b,
							side,
							changed(x.exact[b][side], (t) => (t.ins[0].index += 1))
						)
					]);
					cases.push([
						`${b} ${side} another funding`,
						withOne(
							x.exact,
							b,
							side,
							changed(
								x.exact[b][side],
								(t) => (t.ins[0].hash = Buffer.alloc(32, 9))
							)
						)
					]);
				}
				cases.push([
					`${b} local without its witness`,
					withOne(
						x.exact,
						b,
						'local',
						changed(x.exact[b].local, (t) => t.setWitness(0, []))
					)
				]);
				cases.push([
					`${b} local with a bad signature`,
					withOne(
						x.exact,
						b,
						'local',
						changed(x.exact[b].local, (t) => {
							const sig = Buffer.from(t.ins[0].witness[0]);
							sig[10] ^= 1;
							t.setWitness(0, [sig]);
						})
					)
				]);
				cases.push([
					`${b} local signed by another key`,
					withOne(
						x.exact,
						b,
						'local',
						changed(x.exact[b].local, (t) => {
							const sig = Buffer.from(
								ecc.signSchnorr(Buffer.alloc(32, 1), Buffer.alloc(32, 2))
							);
							t.setWitness(0, [sig]);
						})
					)
				]);
				cases.push([
					`${b} remote with a witness`,
					withOne(
						x.exact,
						b,
						'remote',
						changed(x.exact[b].remote, (t) =>
							t.setWitness(0, [Buffer.alloc(64, 1)])
						)
					)
				]);
			}
			// The asset candidate's outputs are the view's, with the scripts its proofs anchor.
			for (const side of ['local', 'remote'] as const) {
				cases.push([
					`candidate ${side} an output changed`,
					withOne(
						x.exact,
						'candidate',
						side,
						changed(x.exact.candidate[side], (t) => {
							t.outs[0].value -= 1;
						})
					)
				]);
				cases.push([
					`candidate ${side} a script changed`,
					withOne(
						x.exact,
						'candidate',
						side,
						changed(x.exact.candidate[side], (t) => {
							t.outs[0].script = x.exact.candidate[side].outs[1].script;
						})
					)
				]);
				cases.push([
					`candidate ${side} its locktime changed`,
					withOne(
						x.exact,
						'candidate',
						side,
						changed(x.exact.candidate[side], (t) => (t.locktime += 1))
					)
				]);
			}
			// Re-signed after the change, the local outputs still differ from the view's.
			const candidateKey = fundingPrivateKey(
				ids(v.w.candidateKeys),
				v.f.funding.fundingRoot!
			);
			for (const [name, change] of [
				[
					'an output changed',
					(t: Transaction): unknown => (t.outs[0].value -= 1)
				],
				[
					'a script changed',
					(t: Transaction): unknown =>
						(t.outs[0].script = x.exact.candidate.local.outs[1].script)
				]
			] as const)
				cases.push([
					`candidate local ${name} and re-signed`,
					withOne(
						x.exact,
						'candidate',
						'local',
						changed(x.exact.candidate.local, (t) => {
							change(t);
							resign(t, x.views.candidate.funding, candidateKey);
						})
					)
				]);
			cases.push([
				'not a transaction',
				{
					...copyExact(x.exact),
					candidate: {
						local: {} as Transaction,
						remote: x.exact.candidate.remote
					}
				}
			]);
			for (const [name, exact] of cases)
				expect(
					await outcome(() =>
						x.s.host.retainConversionExits(
							ctxOf(x.s),
							copyViews(x.views),
							exact
						)
					),
					name
				).to.equal(refused(T.exact));
			expect(x.s.conversionRows()).to.deep.equal(rows);
			// Once retained, a replay with other commitments is refused too.
			await retain(x);
			const kept = partOf(x.s, v.w, 'exits');
			expect(await outcome(() => retain(x, { exact: cases[0][1] }))).to.equal(
				refused(T.exact)
			);
			expect(partOf(x.s, v.w, 'exits')).to.equal(kept);
		});

		it('only a prepared attempt is written retained: a later state without its part refuses and stays as it is', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: true, attempt: 0xba });
			const x = v.taker;
			const key = conversionAttemptKey(hex(v.w.attempt));
			const prepared = recordOf(x.s, v.w);
			for (const state of ['retained', 'signed']) {
				const later = JSON.stringify({
					...prepared,
					state,
					finalDigest: hex(x.views.finalDigest)
				});
				x.s.store.transaction((tx) => tx.put(key, later));
				expect(await outcome(() => retain(x)), state).to.equal(
					refused(T.frozen)
				);
				expect(partOf(x.s, v.w, 'exits')).to.equal(undefined);
				expect(x.s.store.transaction((tx) => tx.get(key))).to.equal(later);
			}
		});

		it('a replay answers the stored part and never the work again', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: true, attempt: 0xb4 });
			const x = v.giver;
			const first = await retain(x);
			// The evidence part made unreadable: the work would now refuse.
			const key = partKey(v.w, 'exit-evidence');
			x.s.store.transaction((tx) => tx.put(key, bytes(Buffer.from('{}'))));
			expect(await retain(x)).to.deep.equal(first);
			// And the scope still runs first: another context is refused.
			expect(
				await outcome(() =>
					retain(x, { ctx: { ...ctxOf(x.s), peer: '02'.repeat(33) } })
				)
			).to.equal(refused(T.context));
		});
	});

	describe('R2: retain to bitcoin', () => {
		for (const giverInitiates of [false, true])
			it(`at N = 0 from the opening, the giver ${giverInitiates ? 'initiating' : 'accepting'}: the asset parent from the parent part, the plain candidate, the giver's receipt per movement sharing one file, the taker's none`, async function () {
				if (!revocable()) return this.skip();
				const v = await verified({ toAsset: false, giverInitiates });
				const { w } = v;
				for (const x of v.sides) {
					const receipt = await retain(x);
					const part = readConversionJson<ConversionParentPart>(
						partOf(x.s, w, 'parent')!
					);
					expect(receipt).to.deep.equal({
						channelId: x.s.ctx.channelId,
						finalDigest: hex(x.views.finalDigest),
						stateNumber: '0',
						...expectedBranches(v, x, {
							parent: part.minimumDepth,
							candidate: w.terms.lockDepth
						}),
						withdrawals: expectedWithdrawals(v, x)
					});
					expect(recordOf(x.s, w)).to.include({
						state: 'retained',
						finalDigest: hex(x.views.finalDigest)
					});
					expect(JSON.stringify(await retain(x))).to.equal(
						partOf(x.s, w, 'exits')
					);
				}
				// The taker owns no withdrawal.
				expect(
					readConversionJson<IAssetConversionExitReceipt>(
						partOf(v.taker.s, w, 'exits')!
					).withdrawals
				).to.deep.equal([]);
				// The giver: one receipt per movement, both into its one output, one file.
				const given = readConversionJson<IAssetConversionExitReceipt>(
					partOf(v.giver.s, w, 'exits')!
				).withdrawals;
				expect(given).to.have.length(2);
				expect(given[0].outputIndex).to.equal(given[1].outputIndex);
				expect(given[0].proof).to.equal(given[1].proof);
				const file = proof.decodeFile(Buffer.from(given[0].proof, 'hex'));
				const tip = proof.fileLastProof(file);
				expect(tip.asset.amount).to.equal(
					BigInt(given[0].units) + BigInt(given[1].units)
				);
				const local = unpack<ConversionLocalPlan>(
					unbytes(
						v.giver.s.conversionRows()[conversionLocalKey(hex(w.attempt))]
					)
				);
				expect(
					hex(tapgarden.keyFromRecord(local.withdrawalAnchor!).pubKey)
				).to.equal(hex(tip.inclusionProof.internalKey));
				expect(
					v.giver.views.withdrawals!.map((m) => String(m.units)).sort()
				).to.deep.equal(given.map((r) => r.units).sort());
			});

		it("at N = 1 from a secured round: the asset parent from the part's receipt, exact equal to its commitments", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, secured: true });
			const { w } = v;
			expect(w.terms.parent.stateNumber).to.equal('1');
			for (const x of v.sides) {
				const part = readConversionJson<ConversionParentPart>(
					partOf(x.s, w, 'parent')!
				);
				expect(part.commitments).to.deep.equal({
					local: x.exact.parent.local.toHex(),
					remote: x.exact.parent.remote.toHex()
				});
				// A valid signature of other bytes is not the enrolled commitment.
				const funding = Transaction.fromHex(
					x.views.parent.funding.fundingTxHex
				);
				const other = changed(x.exact.parent.local, (t) => {
					const prev = funding.outs[0];
					const digest = t.hashForWitnessV1(0, [prev.script], [prev.value], 0);
					const sig = Buffer.from(t.ins[0].witness[0]);
					// Another nonce of the same key: a different, valid signature.
					t.setWitness(0, [
						Buffer.from(
							ecc.signSchnorr(
								digest,
								fundingPrivateKey([41, 42], w.parent.root!),
								Buffer.alloc(32, 7)
							)
						)
					]);
					expect(t.ins[0].witness[0]).not.to.deep.equal(sig);
				});
				expect(
					await outcome(() =>
						retain(x, { exact: withOne(x.exact, 'parent', 'local', other) })
					)
				).to.equal(refused(T.exact));
				const receipt = await retain(x);
				expect(receipt).to.deep.equal({
					channelId: x.s.ctx.channelId,
					finalDigest: hex(x.views.finalDigest),
					stateNumber: '1',
					...expectedBranches(v, x, {
						parent: part.minimumDepth,
						candidate: w.terms.lockDepth
					}),
					withdrawals: expectedWithdrawals(v, x)
				});
				expect(receipt.parent.localCommitment).to.equal(
					part.commitments!.local
				);
			}
		});

		it("at N = 0 from an adopted asset splice (S3): the parent part from the splice's own receipt, the evidence its exits, exact equal to its commitments", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({
				toAsset: false,
				spliced: true,
				attempt: 0xb9
			});
			const { w } = v;
			expect(w.terms.parent.stateNumber).to.equal('0');
			for (const x of v.sides) {
				const part = readConversionJson<ConversionParentPart>(
					partOf(x.s, w, 'parent')!
				);
				// The world's splice, adopted: its receipt is the source prepare took.
				const splice = loadWalletSpliceExits(
					x.s.store,
					x.s.ctx.channelId,
					hex(Buffer.alloc(32, 0x55))
				).candidate;
				expect(x.s.ctx.parent.txid).to.equal(splice.fundingTxid);
				expect(part.funding).to.deep.equal(splice.funding);
				expect(part.commitments).to.deep.equal({
					local: splice.localCommitment,
					remote: splice.remoteCommitment
				});
				expect(part.fundingRoot).to.equal(splice.fundingRoot);
				expect(x.evidence).to.deep.equal({
					parent: part.exits,
					candidate: null
				});
				expect(x.evidence.parent!.local.proofs).to.equal(splice.localProofs);
				expect(x.evidence.parent!.remote.proofs).to.equal(splice.remoteProofs);
				const receipt = await retain(x);
				expect(receipt).to.deep.equal({
					channelId: x.s.ctx.channelId,
					finalDigest: hex(x.views.finalDigest),
					stateNumber: '0',
					...expectedBranches(v, x, {
						parent: part.minimumDepth,
						candidate: w.terms.lockDepth
					}),
					withdrawals: expectedWithdrawals(v, x)
				});
				// The engine's parent here is its adopted member: the splice
				// receipt's candidate as this host answered it, at the terms'
				// commitment feerate (SQL:3658-3690), field for field.
				expect(receipt.parent).to.deep.equal(
					copyJson({
						type: 'asset',
						feeratePerKw: w.terms.firstCommitment.commitmentFeeratePerKw,
						...splice
					})
				);
				expect(receipt.parent.localCommitment).to.equal(splice.localCommitment);
				expect(receipt.parent.remoteCommitment).to.equal(
					splice.remoteCommitment
				);
				expect(receipt.parent.funding).to.deep.equal(splice.funding);
			}
			expect(
				readConversionJson<IAssetConversionExitReceipt>(
					partOf(v.giver.s, w, 'exits')!
				).withdrawals
			).to.have.length(2);
		});

		it("the asset parent's depth is the parent part's, never the binding's", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xb5 });
			const x = v.taker;
			const key = partKey(v.w, 'parent');
			const part = readConversionJson<ConversionParentPart>(
				partOf(x.s, v.w, 'parent')!
			);
			x.s.store.transaction((tx) =>
				tx.put(key, conversionJson({ ...part, minimumDepth: 5 }))
			);
			const receipt = await retain(x);
			expect(receipt.parent.minimumDepth).to.equal(5);
			expect(receipt.candidate.minimumDepth).to.equal(v.w.terms.lockDepth);
		});

		it("at N = 0 the asset parent's outputs are those its enrolled proofs anchor: an output or a script changed is refused, its local signed again too", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xbb });
			const key = fundingPrivateKey(ids(v.w.parent.keys), v.w.parent.root!);
			for (const x of v.sides) {
				// The opening's exits: no enrolled commitments to compare with.
				expect(
					readConversionJson<ConversionParentPart>(partOf(x.s, v.w, 'parent')!)
						.commitments
				).to.equal(undefined);
				const rows = x.s.conversionRows();
				for (const [name, change] of [
					[
						'an output changed',
						(t: Transaction): unknown => (t.outs[0].value -= 1)
					],
					[
						'a script changed',
						(t: Transaction): unknown =>
							(t.outs[0].script = x.exact.parent.remote.outs[1].script)
					]
				] as const) {
					const remote = withOne(
						x.exact,
						'parent',
						'remote',
						changed(x.exact.parent.remote, (t) => change(t))
					);
					const local = withOne(
						x.exact,
						'parent',
						'local',
						changed(x.exact.parent.local, (t) => {
							change(t);
							resign(t, x.views.parent.funding, key);
						})
					);
					for (const [side, exact] of [
						['remote', remote],
						['local re-signed', local]
					] as const)
						expect(
							await outcome(() => retain(x, { exact })),
							`parent ${side} ${name}`
						).to.equal(refused(T.exact));
				}
				expect(x.s.conversionRows()).to.deep.equal(rows);
				// And the commitments as handed are retained.
				expect((await retain(x)).parent.remoteCommitment).to.equal(
					x.exact.parent.remote.toHex()
				);
			}
		});

		it('refuses each withdrawal that differs from the frozen funding, writing nothing', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xb6 });
			const x = v.giver;
			const rows = x.s.conversionRows();
			type Withdrawal = NonNullable<
				IAssetConversionHostExitViews['withdrawals']
			>[number];
			const views = (
				y: Side,
				change: (w: Withdrawal[]) => unknown
			): IAssetConversionHostExitViews => {
				const c = copyViews(y.views);
				change(c.withdrawals as Withdrawal[]);
				return c;
			};
			const each: [string, (w: Withdrawal[]) => unknown][] = [
				['units off by one', (w): unknown => (w[0].units += 1n)],
				['another asset', (w): unknown => (w[1].assetId = 'ee'.repeat(32))],
				['another index', (w): unknown => (w[0].outputIndex += 1)],
				['another serial', (w): unknown => (w[0].outputSerial += 2n)],
				['one missing', (w): unknown => w.pop()],
				['one extra', (w): unknown => w.push({ ...w[0] })],
				[
					'another owner',
					(w): unknown =>
						w.forEach(
							(m): string =>
								(m.owner = m.owner === 'local' ? 'remote' : 'local')
						)
				],
				[
					'from the other side',
					(w): void => {
						w[0].from = w[0].from === 'initiator' ? 'acceptor' : 'initiator';
					}
				]
			];
			// At the giver, and at the taker, which owns none but checks each too.
			for (const y of [x, v.taker]) {
				const kept = y.s.conversionRows();
				for (const [name, change] of each)
					expect(
						await outcome(() => retain(y, { views: views(y, change) })),
						`${y === x ? 'giver' : 'taker'}: ${name}`
					).to.equal(refused(T.withdrawals));
				expect(y.s.conversionRows()).to.deep.equal(kept);
			}
			// Entries that agree with the parent part's units, both one unit
			// more, but not with what the file holds at the output.
			const parentKey = partKey(v.w, 'parent');
			const part = readConversionJson<ConversionParentPart>(rows[parentKey]);
			x.s.store.transaction((tx) =>
				tx.put(
					parentKey,
					conversionJson({
						...part,
						units: part.units.map((u) => ({
							...u,
							initiator: String(BigInt(u.initiator) + 1n)
						}))
					})
				)
			);
			expect(
				await outcome(() =>
					retain(x, {
						views: views(x, (w) =>
							w.forEach((m) => {
								if (m.from === 'initiator') m.units += 1n;
							})
						)
					})
				),
				'more units than the file holds'
			).to.equal(refused(T.withdrawals));
			x.s.store.transaction((tx) => tx.put(parentKey, rows[parentKey]));
			// A file at another script key, or at another anchor key, than this side's withdrawal's.
			const localKey = conversionLocalKey(hex(v.w.attempt));
			const local = unpack<ConversionLocalPlan>(unbytes(rows[localKey]));
			for (const [name, plan] of [
				['another script key', { ...local, withdrawalScript: local.joint }],
				['another anchor key', { ...local, withdrawalAnchor: local.joint }]
			] as const) {
				x.s.store.transaction((tx) => tx.put(localKey, bytes(pack(plan))));
				expect(await outcome(() => retain(x)), name).to.equal(
					refused(T.withdrawals)
				);
			}
			x.s.store.transaction((tx) => tx.put(localKey, rows[localKey]));
			// The codec bytes of another attempt, and bytes the proof digest does not bind.
			const finalKey = partKey(v.w, 'final');
			const final = readConversionFinal(rows[finalKey]);
			const codec = lightning.decodeConversionProofs(unbytes(final.proofs));
			for (const [name, raw] of [
				[
					'another attempt',
					lightning.encodeConversionProofs(
						Buffer.alloc(32, 0x77),
						codec.receipts
					)
				],
				[
					'another file order',
					Buffer.concat([unbytes(final.proofs), Buffer.alloc(1)])
				]
			] as const) {
				x.s.store.transaction((tx) =>
					tx.put(finalKey, conversionJson({ ...final, proofs: bytes(raw) }))
				);
				expect(await outcome(() => retain(x)), name).to.equal(
					refused(T.withdrawals)
				);
			}
			x.s.store.transaction((tx) => tx.put(finalKey, rows[finalKey]));
			expect(x.s.conversionRows()).to.deep.equal(rows);
			// And then each retains.
			expect((await retain(x)).withdrawals).to.have.length(2);
			expect((await retain(v.taker)).withdrawals).to.deep.equal([]);
		});

		it('an exits part with proofs above 3 MiB is written as JSON, read back and answered', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xb7 });
			const x = v.giver;
			const receipt = await retain(x);
			const big = hex(Buffer.alloc(3.5 * 1024 * 1024, 7));
			const large = {
				...receipt,
				parent: { ...receipt.parent, fundingProofs: big },
				withdrawals: receipt.withdrawals.map((r) => ({ ...r, proof: big }))
			};
			expect(() => pack(large)).to.throw('Asset opening object exceeds limit');
			const raw = conversionJson(large);
			expect(readConversionJson(raw)).to.deep.equal(large);
			x.s.store.transaction((tx) => tx.put(partKey(v.w, 'exits'), raw));
			expect(await retain(x)).to.deep.equal(large);
		});

		it("a replay answers the stored part: with the giver's withdrawal keys unreadable, the work would refuse", async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xb8 });
			const x = v.giver;
			const first = await retain(x);
			const localKey = conversionLocalKey(hex(v.w.attempt));
			const rows = x.s.conversionRows();
			const local = unpack<ConversionLocalPlan>(unbytes(rows[localKey]));
			x.s.store.transaction((tx) =>
				tx.put(
					localKey,
					bytes(pack({ ...local, withdrawalScript: local.joint }))
				)
			);
			expect(await retain(x)).to.deep.equal(first);
		});
	});

	describe('AR: the abandon race and the first attach after a bind', () => {
		interface Tx {
			get(key: string): string | undefined;
			put(key: string, value: string): void;
			remove(key: string): void;
			keys(prefix: string): string[];
		}
		/**
		 * `land` runs as its own transaction right before the first
		 * transaction after one that read `key`: for verify and retain, which
		 * read and then write with no await between, it lands while they
		 * compute.
		 */
		const between = (s: WorldSide, key: string, land: () => void): void => {
			const store = s.store as unknown as {
				transaction<R>(run: (tx: Tx) => R): R;
			};
			const original = store.transaction;
			let armed = false;
			store.transaction = <R>(run: (tx: Tx) => R): R => {
				if (armed) {
					store.transaction = original;
					land();
					return original.call(store, run) as R;
				}
				return original.call(store, (tx: Tx) =>
					run({
						get: (k: string): string | undefined => {
							if (k === key) armed = true;
							return tx.get(k);
						},
						put: (k: string, value: string): void => tx.put(k, value),
						remove: (k: string): void => tx.remove(k),
						keys: (prefix: string): string[] => tx.keys(prefix)
					})
				) as R;
			};
		};
		const parts = (s: WorldSide, w: World): string[] =>
			Object.keys(s.conversionRows()).filter((k) =>
				k.startsWith(conversionAttemptKey(hex(w.attempt)) + '/')
			);

		it('the record before any view, on every engine: another context, an earlier state, a final digest that does not read, then abandoned', async () => {
			// The scope reads the record and its parts before any view, so
			// these refusals need no view the engine's scripts build.
			const w = await conversionWorld({
				plan: true,
				toAsset: true,
				attempt: 0xc0
			});
			await finalized(w);
			const s = w.taker;
			const none = {} as IAssetConversionHostExitViews;
			const call = (ctx: IAssetConversionContext = ctxOf(s)): Promise<string> =>
				outcome(() =>
					s.host.retainConversionExits(ctx, none, {} as ExactCommitments)
				);
			const key = conversionAttemptKey(hex(w.attempt));
			const prepared = s.store.transaction((tx) => tx.get(key))!;
			const put = (record: Record<string, unknown>): void =>
				s.store.transaction((tx) =>
					tx.put(key, JSON.stringify({ ...JSON.parse(prepared), ...record }))
				);
			expect(await call({ ...ctxOf(s), peer: hex(pub(99)) })).to.equal(
				refused(T.context)
			);
			put({ state: 'proposed' });
			expect(await call()).to.equal(refused(T.frozen));
			// A record's final digest is 64 hex, or the record does not read.
			put({ state: 'retained', finalDigest: 'not a digest' });
			expect(await call()).to.equal(
				refused('Unreadable asset conversion record')
			);
			// Retained and signed are exit states: past the record, no view is one.
			for (const state of ['retained', 'signed'])
				expect(
					await (async (): Promise<string> => {
						put({ state, finalDigest: 'ab'.repeat(32) });
						return call();
					})(),
					state
				).to.equal(refused(T.funding));
			put({});
			expect(await call()).to.equal(refused(T.funding));
			await s.host.abandonConversion(ctxOf(s), 'gone');
			expect(await call()).to.equal(refused(T.abandoned));
			expect(partOf(s, w, 'exits')).to.equal(undefined);
		});

		it('before the call: each member refuses abandoned, leaving the tombstone and the release made', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xc1 });
			const x = v.giver;
			await x.s.host.abandonConversion(ctxOf(x.s), 'gone');
			expect(await outcome(() => retain(x))).to.equal(refused(T.abandoned));
			expect(recordOf(x.s, v.w)).to.include({
				state: 'abandoned',
				reason: 'gone'
			});
			expect(parts(x.s, v.w)).to.deep.equal([]);
			expect(await x.s.reserved()).to.deep.equal({ coins: [], units: [] });
		});

		it('while verify computes, and while retain computes: its write reads the tombstone and refuses, keeping no part', async function () {
			if (!revocable()) return this.skip();
			const w = await conversionWorld({
				plan: true,
				toAsset: false,
				attempt: 0xc2
			});
			const f = await finalized(w);
			const shares: [Buffer, Buffer] = [
				await w.initiator.host.signConversionExits(
					ctxOf(w.initiator),
					exitViews(w, w.initiator, f)
				),
				await w.acceptor.host.signConversionExits(
					ctxOf(w.acceptor),
					exitViews(w, w.acceptor, f)
				)
			];
			// Verify, abandoned between its read and its write.
			const g = w.giver;
			let told: Promise<void> | undefined;
			between(g, partKey(w, 'exit-share'), () => {
				told = g.host.abandonConversion(ctxOf(g), 'while verifying');
			});
			expect(
				await outcome(() =>
					g.host.verifyConversionExits(ctxOf(g), exitViews(w, g, f), shares)
				)
			).to.equal(refused(T.abandoned));
			await told;
			expect(parts(g, w)).to.deep.equal([]);
			expect(recordOf(g, w)).to.include({ state: 'abandoned' });
			expect(g.conversionRows()).not.to.have.property(
				conversionReleaseKey(hex(w.attempt))
			);
			expect(await g.reserved()).to.deep.equal({ coins: [], units: [] });
			// Retain, abandoned between its read and its write.
			const t = w.taker;
			const views = exitViews(w, t, f);
			const evidence = await t.host.verifyConversionExits(
				ctxOf(t),
				views,
				shares
			);
			const exact = exactOf(w, t, f, evidence, views);
			let gone: Promise<void> | undefined;
			between(t, partKey(w, 'exit-evidence'), () => {
				gone = t.host.abandonConversion(ctxOf(t), 'while retaining');
			});
			expect(
				await outcome(() =>
					t.host.retainConversionExits(
						ctxOf(t),
						exitViews(w, t, f),
						copyExact(exact)
					)
				)
			).to.equal(refused(T.abandoned));
			await gone;
			expect(parts(t, w)).to.deep.equal([]);
			expect(recordOf(t, w)).to.include({
				state: 'abandoned',
				reason: 'while retaining'
			});
		});

		it('a part another retain wrote between its read and its write stands: answered with its own commitments, refused with others', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xc5 });
			const x = v.giver;
			const key = conversionAttemptKey(hex(v.w.attempt));
			const exits = partKey(v.w, 'exits');
			const before = x.s.conversionRows();
			const first = await retain(x);
			const after = x.s.conversionRows();
			// The other's receipt, told apart from this call's by a depth.
			const same = { ...first, parent: { ...first.parent, minimumDepth: 5 } };
			const other = {
				...first,
				candidate: {
					...first.candidate,
					localCommitment: first.candidate.remoteCommitment
				}
			};
			for (const [name, landed, answer] of [
				['its own commitments', same, 'answered'],
				['other commitments', other, refused(T.exact)]
			] as const) {
				// Back to before the write, then the other's write lands.
				x.s.store.transaction((tx) => {
					tx.put(key, before[key]);
					tx.remove(exits);
				});
				const raw = conversionJson(landed);
				between(x.s, partKey(v.w, 'exit-evidence'), () =>
					x.s.store.transaction((tx) => {
						tx.put(exits, raw);
						tx.put(key, after[key]);
					})
				);
				let got: IAssetConversionExitReceipt | undefined;
				expect(
					await outcome(async () => (got = await retain(x))),
					name
				).to.equal(answer);
				if (got) expect(got, name).to.deep.equal(same);
				expect(partOf(x.s, v.w, 'exits'), name).to.equal(raw);
				expect(x.s.conversionRows()[key], name).to.equal(after[key]);
			}
		});

		it('after sign, verify or retain wrote: abandon deletes every part, the receipts with them, and releases', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xc3 });
			const x = v.giver;
			await retain(x);
			expect(parts(x.s, v.w)).to.include.members([
				partKey(v.w, 'exit-share'),
				partKey(v.w, 'exit-evidence'),
				partKey(v.w, 'exits')
			]);
			expect((await x.s.reserved()).coins).to.have.length(1);
			await x.s.host.abandonConversion(ctxOf(x.s), 'after retain');
			expect(parts(x.s, v.w)).to.deep.equal([]);
			expect(recordOf(x.s, v.w)).to.include({
				state: 'abandoned',
				reason: 'after retain'
			});
			expect(x.s.conversionRows()).not.to.have.property(
				conversionReleaseKey(hex(v.w.attempt))
			);
			expect(await x.s.reserved()).to.deep.equal({ coins: [], units: [] });
			expect(await outcome(() => retain(x))).to.equal(refused(T.abandoned));
			// The taker, after verify only.
			const t = v.taker;
			expect(parts(t.s, v.w)).to.include(partKey(v.w, 'exit-evidence'));
			await t.s.host.abandonConversion(ctxOf(t.s), 'after verify');
			expect(parts(t.s, v.w)).to.deep.equal([]);
		});

		it('the first attach after a bind ends a retained attempt and releases it, and leaves a signed one', async function () {
			if (!revocable()) return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xc4 });
			const g = v.giver;
			const t = v.taker;
			await retain(g);
			await retain(t);
			// T4a's signed, written by hand: the taker's funding answer left.
			const key = conversionAttemptKey(hex(v.w.attempt));
			const signed = JSON.stringify({ ...recordOf(t.s, v.w), state: 'signed' });
			t.s.store.transaction((tx) => tx.put(key, signed));
			const kept = t.s.conversionRows();
			for (const x of [g, t]) {
				x.s.host.detach();
				x.s.host.bound();
				await x.s.host.attach(x.s.wallet);
			}
			expect(recordOf(g.s, v.w)).to.include({
				state: 'abandoned',
				reason: T.restart
			});
			expect(parts(g.s, v.w)).to.deep.equal([]);
			expect(g.s.conversionRows()).not.to.have.property(
				conversionReleaseKey(hex(v.w.attempt))
			);
			expect(await g.s.reserved()).to.deep.equal({ coins: [], units: [] });
			expect(t.s.conversionRows()).to.deep.equal(kept);
		});
	});

	describe('I4: the buyer to bitcoin, crashed between its retain and its funding signature', () => {
		/** A second host over `s`'s store, as the next process makes it. */
		const nextHost = (s: WorldSide): DualConversionHost => {
			const host = new DualConversionHost(s.store, { feerateMarginPerKw: 250 });
			const node = {
				listChannels: (): unknown[] => [],
				getAuxiliaryChannelInfo: (): undefined => undefined
			} as unknown as IAssetNode;
			host.link({ quotes: s.book, node: () => node, now: () => s.clock.now });
			return host;
		};
		for (const told of [true, false])
			it(
				told
					? 'the tell reaches the next process: abandoned, exits gone, released'
					: 'no tell, and a new bind: the step abandons it, exits gone, released',
				async function () {
					if (!revocable()) return this.skip();
					const v = await verified({
						toAsset: false,
						attempt: told ? 0xd1 : 0xd2
					});
					const g = v.giver;
					const receipt = await retain(g);
					expect(receipt.withdrawals).to.have.length(2);
					expect(recordOf(g.s, v.w)).to.include({ state: 'retained' });
					expect((await g.s.reserved()).coins).to.have.length(1);
					// The process ends; the next one opens the same store.
					g.s.host.detach();
					const next = nextHost(g.s);
					if (told) {
						await next.attach(g.s.wallet);
						await next.abandonConversion(ctxOf(g.s), 'the engine told');
					} else {
						next.bound();
						await next.attach(g.s.wallet);
					}
					expect(recordOf(g.s, v.w)).to.include({
						state: 'abandoned',
						reason: told ? 'the engine told' : T.restart
					});
					expect(partOf(g.s, v.w, 'exits')).to.equal(undefined);
					expect(
						Object.keys(g.s.conversionRows()).filter((k) =>
							k.startsWith(conversionAttemptKey(hex(v.w.attempt)) + '/')
						)
					).to.deep.equal([]);
					expect(g.s.conversionRows()).not.to.have.property(
						conversionReleaseKey(hex(v.w.attempt))
					);
					expect(await g.s.reserved()).to.deep.equal({ coins: [], units: [] });
				}
			);
	});

	describe("E3 and E4: the engine's own receipt check and branch forms (0.47.0 and 0.47.1)", () => {
		/** The fake round of N1: `checkReceipt` over the world's layout, its branches the receipt's own. */
		const fakeRound = (
			engine: NonNullable<ReturnType<typeof internals>>,
			v: Verified,
			x: Side,
			receipt: IAssetConversionExitReceipt
		): { checkReceipt(receipt: unknown, handle: unknown): unknown } => {
			const r = Object.create(engine.round!.ConversionSignatureRound.prototype);
			Object.assign(r, {
				id: x.s.ctx.channelId,
				toAsset: false,
				f: {
					isInitiator: x.s.ctx.isInitiator,
					layout: {
						movements: v.f.description.movements,
						outputs: v.f.description.outputs
					}
				},
				expected: () =>
					copyJson({
						stateNumber: receipt.stateNumber,
						digest: receipt.finalDigest,
						parent: receipt.parent,
						candidate: receipt.candidate
					})
			});
			return r;
		};
		const check = (
			r: { checkReceipt(receipt: unknown, handle: unknown): unknown },
			receipt: unknown
		): string => {
			try {
				r.checkReceipt(receipt, {});
				return 'accepted';
			} catch (error) {
				return (error as Error).message;
			}
		};

		it("E3: the giver's receipts in either order and the taker's none pass; each mutation, none at the giver and the giver's at the taker are refused", async function () {
			const engine = internals();
			if (!engine?.round || !named('assetConversion:v1') || !revocable())
				return this.skip();
			const v = await verified({ toAsset: false, attempt: 0xe3 });
			const g = await retain(v.giver);
			const t = await retain(v.taker);
			const giver = fakeRound(engine, v, v.giver, g);
			const taker = fakeRound(engine, v, v.taker, t);
			expect(g.withdrawals).to.have.length(2);
			expect(check(giver, g)).to.equal('accepted');
			expect(
				check(giver, {
					...g,
					withdrawals: [g.withdrawals[1], g.withdrawals[0]]
				})
			).to.equal('accepted');
			expect(check(taker, t)).to.equal('accepted');
			const mutate = (
				change: (
					w: IAssetConversionExitReceipt['withdrawals'][number][]
				) => void
			): IAssetConversionExitReceipt => {
				const c = copyJson(g);
				change(
					c.withdrawals as IAssetConversionExitReceipt['withdrawals'][number][]
				);
				return c;
			};
			for (const [name, receipt] of [
				[
					'units off by one',
					mutate((w) => (w[0].units = String(BigInt(w[0].units) + 1n)))
				],
				['another asset', mutate((w) => (w[1].assetId = 'ee'.repeat(32)))],
				['another index', mutate((w) => (w[0].outputIndex += 1))],
				['one missing', mutate((w) => w.pop())],
				['one extra', mutate((w) => w.push({ ...w[0] }))],
				['no proof', mutate((w) => (w[0].proof = ''))],
				['none at the giver', { ...g, withdrawals: [] }]
			] as const)
				expect(check(giver, receipt), name).to.equal(E.withdrawal);
			expect(check(taker, { ...t, withdrawals: g.withdrawals })).to.equal(
				E.withdrawal
			);
		});

		it('E4: canonicalFinalExitBranch gives each branch the host retains back as it is, both directions, both roles, at N = 0 and N = 1', async function () {
			const engine = internals();
			if (!engine?.exits || !named('assetConversion:v1') || !revocable())
				return this.skip();
			// A plain branch's type is a final taproot type, which the engine's form checks.
			const FINAL_TYPE = '0100000000000000000000';
			const worlds: Omit<WorldOptions, 'plan'>[] = [
				{ toAsset: true, parentChannelType: FINAL_TYPE, attempt: 0xe4 },
				{
					toAsset: true,
					giverInitiates: true,
					parentChannelType: FINAL_TYPE,
					attempt: 0xe5
				},
				{ toAsset: false, facts: { targetType: FINAL_TYPE }, attempt: 0xe6 },
				{
					toAsset: false,
					secured: true,
					facts: { targetType: FINAL_TYPE },
					attempt: 0xe7
				}
			];
			let checked = 0;
			for (const o of worlds) {
				const v = await verified(o);
				for (const x of v.sides) {
					const receipt = await retain(x);
					for (const b of ['parent', 'candidate'] as const) {
						expect(
							engine.exits.canonicalFinalExitBranch(copyJson(receipt[b])),
							`${b} of ${JSON.stringify(o)}`
						).to.deep.equal(receipt[b]);
						checked++;
					}
				}
			}
			expect(checked).to.equal(16);
		});
	});

	describe("E5, its T3b half: the engine's own receipt check over its own views (0.47.0 and 0.47.1)", () => {
		/** A final taproot channel type, which the engine's plain builder runs. */
		const FINAL_TYPE = '0100000000000000000000';
		/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
		const channelIdOf = (a: Buffer, b: Buffer): string =>
			hex(
				createHash('sha256')
					.update(Buffer.concat(Buffer.compare(a, b) <= 0 ? [a, b] : [b, a]))
					.digest()
			);
		/** The channel's terms as the engine keeps them, in UW's basepoints, for basepoint index `me`. */
		const sessionTerms = (
			me: number,
			keys: [Buffer, Buffer]
		): Record<string, unknown> => ({
			localBasepoints: {
				fundingPubkey: hex(keys[0]),
				...base(me),
				firstPerCommitmentPoint: hex(updatePoint(me, 0))
			},
			remoteBasepoints: {
				fundingPubkey: hex(keys[1]),
				...base(1 - me),
				firstPerCommitmentPoint: hex(updatePoint(1 - me, 0))
			},
			localToSelfDelay: 12,
			remoteToSelfDelay: 12,
			localDustLimitSatoshis: 354,
			remoteDustLimitSatoshis: 354,
			commitmentFeeratePerKw: 253
		});
		interface Round {
			hostViews(): IAssetConversionHostExitViews;
			checkReceipt(receipt: unknown, handle: object): unknown;
			parentBranch: Record<string, unknown>;
			signedLocal?: Buffer;
			evidence: WeakMap<object, unknown>;
		}
		/**
		 * The fake round of section 10: `Object.create` of the engine's round,
		 * its field initializers not run, so `evidence` is set by hand, with
		 * the fields `hostViews`, `expected` and `checkReceipt` read.
		 */
		const fakeRound = (
			engine: NonNullable<ReturnType<typeof internals>>,
			w: World,
			f: Finalized,
			s: WorldSide,
			o: {
				opening: Record<string, unknown>;
				session: Record<string, unknown>;
				openingRoot?: Buffer;
				parentBranch: Record<string, unknown> & {
					funding: unknown;
					localRecovery: { point: string };
					remoteRecovery: { point: string };
				};
			}
		): Round => {
			const t = w.terms;
			const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
			const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
			const r = Object.create(
				engine.round!.ConversionSignatureRound.prototype
			) as Round;
			const candidate = Transaction.fromBuffer(f.funding.transaction);
			const fundingIndex = f.description.outputs.findIndex(
				(x) => x.kind === 'funding'
			);
			Object.assign(r, {
				id: s.ctx.channelId,
				evidence: new WeakMap(),
				opening: o.opening,
				session: o.session,
				N: BigInt(s.ctx.parent.stateNumber),
				toAsset: w.toAsset,
				openingRoot: o.openingRoot,
				parentBranch: o.parentBranch,
				funding: {
					parent: o.parentBranch.funding,
					candidate: {
						fundingTxHex: candidate.toHex(),
						fundingOutputIndex: fundingIndex,
						localFundingPubkey: hex(w.candidateKeys[mine]),
						remoteFundingPubkey: hex(w.candidateKeys[theirs]),
						localFundingKeyIndex: 9
					}
				},
				candidateTerms: {
					...(o.session.terms as Record<string, unknown>),
					commitmentFeeratePerKw: t.firstCommitment.commitmentFeeratePerKw
				},
				balances: {
					localBalanceMsat: BigInt(t.firstCommitment.balanceMsat[mine]),
					remoteBalanceMsat: BigInt(t.firstCommitment.balanceMsat[theirs])
				},
				points: {
					local: Buffer.from(o.parentBranch.localRecovery.point, 'hex'),
					remote: Buffer.from(o.parentBranch.remoteRecovery.point, 'hex')
				},
				f: {
					isInitiator: s.ctx.isInitiator,
					parent: { channelType: s.ctx.parent.channelType },
					targetType: t.targetType,
					lockDepth: t.lockDepth,
					layout: {
						feeratePerKw: t.fees.feeratePerKw,
						movements: f.description.movements,
						outputs: f.description.outputs
					},
					verified: {
						finalDigest: finalDigestOf(w, f),
						layoutDigest: Buffer.from(f.layoutDigest),
						candidate: { tx: candidate, fundingIndex },
						...(w.toAsset && {
							fundingRoot: f.funding.fundingRoot,
							fundingProofs: f.funding.fundingProofs
						})
					}
				}
			});
			return r;
		};
		/** Every field of a receipt but its withdrawals, each changed once: none may pass. */
		const mutants = (
			receipt: IAssetConversionExitReceipt
		): [string, IAssetConversionExitReceipt][] => {
			const out: [string, IAssetConversionExitReceipt][] = [];
			const walk = (path: (string | number)[], value: unknown): void => {
				const at = (
					change: (parent: Record<string, unknown>, key: string) => void
				): void => {
					const c = copyJson(receipt) as unknown as Record<string, unknown>;
					let node = c;
					for (const k of path.slice(0, -1))
						node = node[k as string] as Record<string, unknown>;
					change(node, path[path.length - 1] as string);
					out.push([
						path.join('.'),
						c as unknown as IAssetConversionExitReceipt
					]);
				};
				if (Array.isArray(value)) {
					at((p, k) => (p[k] = [...(value as unknown[]), {}]));
					value.forEach((item, i) => walk([...path, i], item));
				} else if (value && typeof value === 'object') {
					at((p, k) => delete p[k]);
					for (const [k, item] of Object.entries(value))
						walk([...path, k], item);
				} else {
					at((p, k) =>
						typeof value === 'number'
							? (p[k] = value + 1)
							: typeof value === 'string'
								? (p[k] =
										/^[0-9a-f]+$/.test(value) && value.length > 1
											? value.slice(0, -1) + (value.endsWith('0') ? '1' : '0')
											: value + '0')
								: (p[k] = 0)
					);
				}
			};
			for (const key of [
				'channelId',
				'finalDigest',
				'stateNumber',
				'parent',
				'candidate'
			] as const)
				walk([key], receipt[key]);
			return out;
		};
		const verdict = (r: Round, receipt: unknown, handle: object): string => {
			try {
				r.checkReceipt(copyJson(receipt), handle);
				return 'accepted';
			} catch (error) {
				return (error as Error).message;
			}
		};
		/** Both hosts sign over their round's views, and each verifies, retains and is checked by its round. */
		const checked = async (
			w: World,
			f: Finalized,
			rounds: Map<WorldSide, Round>,
			views: Map<WorldSide, IAssetConversionHostExitViews>,
			parentOf?: (
				s: WorldSide,
				exact: ExactCommitments
			) => Record<string, unknown>
		): Promise<number> => {
			const shares: [Buffer, Buffer] = [
				await w.initiator.host.signConversionExits(
					ctxOf(w.initiator),
					views.get(w.initiator)!
				),
				await w.acceptor.host.signConversionExits(
					ctxOf(w.acceptor),
					views.get(w.acceptor)!
				)
			];
			let refusals = 0;
			for (const s of sidesOf(w)) {
				const r = rounds.get(s)!;
				const v = views.get(s)!;
				const evidence = await s.host.verifyConversionExits(ctxOf(s), v, [
					Buffer.from(shares[0]),
					Buffer.from(shares[1])
				]);
				const exact = exactOf(w, s, f, evidence, v);
				// The round's own parent and its candidate local exit, as signed.
				if (parentOf) r.parentBranch = parentOf(s, exact);
				else
					Object.assign(r.parentBranch, {
						localCommitment: exact.parent.local.toHex(),
						remoteCommitment: exact.parent.remote.toHex()
					});
				r.signedLocal = exact.candidate.local.toBuffer();
				const handle = Object.freeze({ digest: 'the verified evidence' });
				r.evidence.set(handle, copyJson(evidence));
				const receipt = await s.host.retainConversionExits(
					ctxOf(s),
					v,
					copyExact(exact)
				);
				expect(verdict(r, receipt, handle), 'the receipt').to.equal('accepted');
				for (const [name, mutant] of mutants(receipt)) {
					expect(verdict(r, mutant, handle), name).to.equal(E.receipt);
					refusals++;
				}
			}
			return refusals;
		};

		it("to an asset: the receipt of each role over the round's own views passes the round's own checkReceipt, and each field changed is refused", async function () {
			const engine = internals();
			if (!engine?.round || !named('assetConversion:v1') || !revocable())
				return this.skip();
			const w = await conversionWorld({
				plan: true,
				toAsset: true,
				parentChannelType: FINAL_TYPE,
				attempt: 0xe8
			});
			const f = await finalized(w);
			const rounds = new Map<WorldSide, Round>();
			const views = new Map<WorldSide, IAssetConversionHostExitViews>();
			for (const s of sidesOf(w)) {
				const me = s.ctx.isOpener ? 0 : 1;
				const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
				const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
				const keys: [Buffer, Buffer] = [
					w.parent.keys[mine],
					w.parent.keys[theirs]
				];
				const terms = sessionTerms(me, keys);
				// A plain opening the engine's checks take: one P2WPKH coin of the opener's.
				const prev = new Transaction();
				prev.version = 2;
				prev.addInput(Buffer.alloc(32, 3), 0);
				prev.addOutput(
					Buffer.concat([Buffer.of(0, 20), Buffer.alloc(20, 9)]),
					1_010_000
				);
				const funding = new Transaction();
				funding.version = 2;
				funding.addInput(prev.getHash(), 0, 0xfffffffd);
				funding.addOutput(
					scripts().createTaprootFundingScript(keys[0], keys[1], undefined)
						.p2trOutput,
					1_000_000
				);
				const opening = {
					channelId: channelIdOf(
						bp(me).revocationBasepoint,
						bp(1 - me).revocationBasepoint
					),
					channelType: FINAL_TYPE,
					localFundingPubkey: hex(keys[0]),
					remoteFundingPubkey: hex(keys[1]),
					fundingTxHex: funding.toHex(),
					fundingOutputIndex: 0,
					isInitiator: s.ctx.isOpener,
					fundingFeeratePerKw: 253,
					minimumDepth: 3,
					localContributionSats: s.ctx.isOpener ? 1_000_000 : 0,
					remoteContributionSats: s.ctx.isOpener ? 0 : 1_000_000,
					inputs: [
						{
							prevTxHex: prev.toHex(),
							isLocal: s.ctx.isOpener,
							serialId: '1000'
						}
					],
					outputSerialIds: ['0']
				};
				// The parent at N on the world's own plain funding.
				const N = BigInt(s.ctx.parent.stateNumber);
				const parentTx = Transaction.fromBuffer(proof.encodeTx(w.parent.tx));
				const parentRef = {
					fundingTxHex: parentTx.toHex(),
					fundingOutputIndex: w.parent.index,
					localFundingPubkey: hex(keys[0]),
					remoteFundingPubkey: hex(keys[1]),
					localFundingKeyIndex: 7
				};
				const balances = {
					localBalanceMsat: BigInt(s.terms.facts.balanceMsat[mine]),
					remoteBalanceMsat: BigInt(s.terms.facts.balanceMsat[theirs])
				};
				const point = (holder: 'local' | 'remote'): Buffer =>
					updatePoint(holder === 'local' ? me : 1 - me, Number(N));
				const commitment = (holder: 'local' | 'remote'): string =>
					engine
						.round!.buildFinalCommitmentView(
							opening,
							terms,
							holder,
							point(holder),
							N,
							balances,
							[],
							parentRef,
							{ channelType: FINAL_TYPE }
						)
						.tx.toHex();
				// At quiescence the resolution states' feerate is the facts' (TR reads the store's).
				const recovery = (
					holder: 'local' | 'remote'
				): Record<string, unknown> & {
					point: string;
				} => ({
					point: hex(point(holder)),
					localBalanceMsat: String(balances.localBalanceMsat),
					remoteBalanceMsat: String(balances.remoteBalanceMsat),
					feeratePerKw: w.terms.firstCommitment.commitmentFeeratePerKw,
					htlcs: []
				});
				const r = fakeRound(engine, w, f, s, {
					opening,
					session: { terms },
					parentBranch: {
						type: 'plain',
						channelType: FINAL_TYPE,
						// The engine's opening record's depth; its views name none.
						minimumDepth: 3,
						funding: parentRef,
						fundingTxid: parentTx.getId(),
						outputIndex: w.parent.index,
						localCommitment: commitment('local'),
						remoteCommitment: commitment('remote'),
						localRecovery: recovery('local'),
						remoteRecovery: recovery('remote')
					}
				});
				const v = r.hostViews();
				expect(v.parent.type).to.equal('plain');
				expect(v.candidate.type).to.equal('asset');
				rounds.set(s, r);
				views.set(s, v);
			}
			expect(await checked(w, f, rounds, views)).to.be.greaterThan(60);
		});

		it("to bitcoin at state 0: the asset parent the store's openingAssetBranch reads from the world's opening, its exits signed over the round's own parent views, and each field changed refused", async function () {
			const engine = internals();
			if (!engine?.round || !named('assetConversion:v1') || !revocable())
				return this.skip();
			const w = await conversionWorld({
				plan: true,
				toAsset: false,
				facts: { targetType: FINAL_TYPE },
				attempt: 0xe9
			});
			const f = await finalized(w);
			const opened = await openedChannel();
			const tx = Transaction.fromBuffer(
				proof.encodeTx(opened.result.transaction)
			);
			const outputs = [...opened.request.outputs].sort((x, y) =>
				x.serialId < y.serialId ? -1 : 1
			);
			const capacity = tx.outs[0].value;
			// The opening's own contributions, by its inputs less its change.
			const net = (owner: 'initiator' | 'acceptor'): number =>
				opened.request.inputs
					.filter((i) => i.owner === owner)
					.reduce(
						(n, i) => n + Number(i.prevTx.txOut[i.outputIndex].value),
						0
					) -
				outputs
					.filter(
						(o) =>
							o.role !== 'funding' &&
							(o.serialId % 2n === 0n) === (owner === 'initiator')
					)
					.reduce((n, o) => n + Number(o.value), 0);
			const initiator = Math.min(net('initiator'), capacity);
			const contributions = [initiator, capacity - initiator];
			const units = [410n, 250n];
			const rounds = new Map<WorldSide, Round>();
			const views = new Map<WorldSide, IAssetConversionHostExitViews>();
			const records = new Map<
				WorldSide,
				(exits: unknown, exit: string) => Record<string, unknown>
			>();
			for (const s of sidesOf(w)) {
				const me = s.ctx.isOpener ? 0 : 1;
				const keys: [Buffer, Buffer] = [pub(41 + me), pub(42 - me)];
				const terms = sessionTerms(me, keys);
				const part = readConversionJson<ConversionParentPart>(
					partOf(s, w, 'parent')!
				);
				const candidate = {
					channelId: channelIdOf(
						bp(me).revocationBasepoint,
						bp(1 - me).revocationBasepoint
					),
					channelType: FINAL_TYPE,
					localFundingPubkey: hex(keys[0]),
					remoteFundingPubkey: hex(keys[1]),
					fundingTxHex: tx.toHex(),
					fundingOutputIndex: 0,
					isInitiator: s.ctx.isOpener,
					fundingFeeratePerKw: 253,
					minimumDepth: part.minimumDepth,
					localContributionSats: contributions[me],
					remoteContributionSats: contributions[1 - me],
					inputs: tx.ins.map((input) => {
						const source = opened.request.inputs.find(
							(i) =>
								proof.txid(i.prevTx).equals(input.hash) &&
								i.outputIndex === input.index
						)!;
						return {
							prevTxHex: hex(proof.encodeTx(source.prevTx)),
							isLocal: (source.owner === 'initiator') === s.ctx.isOpener,
							serialId: String(source.serialId)
						};
					}),
					outputSerialIds: outputs.map((o) => String(o.serialId))
				};
				/** The store's opening record with `exits` as its evidence and `exit` its signed local. */
				const record = (
					exits: unknown,
					exit: string
				): Record<string, unknown> =>
					engine.round!.openingAssetBranch({
						candidate,
						nonces: {
							session: {
								terms,
								assetEvidence: {
									fundingRoot: hex(opened.result.fundingRoot),
									layoutDigest: '00'.repeat(32),
									finalDigest: '00'.repeat(32),
									fundingProofs: part.fundingProofs,
									...(exits as Record<string, unknown>)
								},
								channelKeyIndex: 1
							},
							signing: { exit }
						},
						nonceKey: Buffer.alloc(32)
					});
				records.set(s, record);
				const first = record(
					{ local: opened.exits[me], remote: opened.exits[1 - me] },
					'00'
				) as Parameters<typeof fakeRound>[4]['parentBranch'];
				const r = fakeRound(engine, w, f, s, {
					opening: candidate,
					session: {
						terms,
						assetEvidence: { fundingRoot: hex(opened.result.fundingRoot) }
					},
					openingRoot: Buffer.from(opened.result.fundingRoot),
					parentBranch: first
				});
				const v = r.hostViews();
				expect(v.parent.type).to.equal('asset');
				expect(v.candidate.type).to.equal('plain');
				rounds.set(s, r);
				views.set(s, v);
			}
			// The opening's exits as a real opening's are: joint commitments over
			// the engine's own views of state 0, generation 5, both joint keys signing.
			const joint = sidesOf(w).map((s) => {
				const local = stored<{ joint: tapgarden.KeyRecord }>(
					s.store,
					'local/' + opened.attempt
				)!;
				return { s, joint: local.joint };
			});
			for (const s of sidesOf(w)) {
				const me = s.ctx.isOpener ? 0 : 1;
				const v = views.get(s)!;
				const part = readConversionJson<ConversionParentPart>(
					partOf(s, w, 'parent')!
				);
				const outpoint = tx.getId() + ':0';
				const round: UpdateRound = {
					walletGeneration: 5,
					channelId: s.ctx.channelId,
					stateNumber: 0n,
					digest: Buffer.alloc(32, 0x0e),
					localIsInitiator: s.ctx.isOpener,
					changes: [],
					terms: v.terms,
					members: [
						{
							outpoint,
							funding: v.parent.funding,
							fundingRoot: Buffer.from(opened.result.fundingRoot),
							fundingProofs: Buffer.from(part.fundingProofs, 'hex'),
							local: v.parent.local,
							remote: v.parent.remote
						}
					]
				};
				const ledger: UpdateLedger = {
					balances: [
						{
							id: hex(opened.idA),
							local: String(units[me]),
							peer: String(units[1 - me])
						}
					],
					htlcs: [],
					next: { local: '0', peer: '0' }
				};
				const inventory = {
					outpoint,
					keys: [opened.pair[me].jointKey, opened.pair[1 - me].jointKey],
					localKey: joint.find((j) => j.s === s)!.joint,
					payouts: [opened.pair[me].payoutKey, opened.pair[1 - me].payoutKey],
					balances: ledger.balances
				} as unknown as FundingInventory;
				const exitOf = async (
					holder: 'local' | 'remote'
				): Promise<IAssetOpenExit> => {
					const c = updateRequest(
						round,
						round.members[0],
						holder,
						inventory,
						ledger
					);
					const signers = [
						joint.find((j) => j.s === s)!,
						joint.find((j) => j.s !== s)!
					];
					const sigs = [];
					for (const { assetId, sigHash } of tapchannel.jointCommitmentDigests(
						c.req
					)) {
						const [firstSignature, secondSignature] = await Promise.all(
							signers.map((j) =>
								j.s.wallet.keys.signVirtualTx({
									key: tapgarden.keyFromRecord(j.joint),
									sigHash
								})
							)
						);
						sigs.push({ assetId, firstSignature, secondSignature });
					}
					const { evidence } = updateOutputs(
						c,
						tapchannel.completeJointCommitment(c.req, sigs)
					);
					const leaf = (
						l: typeof evidence.toLocal
					): IAssetOpenExit['toLocal'] =>
						l && { script: hex(l.script), leafVersion: l.leafVersion };
					return JSON.parse(
						JSON.stringify({
							toLocal: leaf(evidence.toLocal),
							toRemote: leaf(evidence.toRemote),
							proofs: hex(evidence.proofs)
						})
					);
				};
				const exits = {
					local: await exitOf('local'),
					remote: await exitOf('remote')
				};
				s.store.transaction((t) =>
					t.put(partKey(w, 'parent'), conversionJson({ ...part, exits }))
				);
			}
			const refusals = await checked(w, f, rounds, views, (s, exact) => {
				const part = readConversionJson<ConversionParentPart>(
					partOf(s, w, 'parent')!
				);
				return records.get(s)!(part.exits, exact.parent.local.toHex());
			});
			expect(refusals).to.be.greaterThan(60);
		});
	});
});
