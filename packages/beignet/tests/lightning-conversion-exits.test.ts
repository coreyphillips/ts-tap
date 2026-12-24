import { expect } from 'chai';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib, Transaction } from 'bitcoinjs-lib';
import { createHash } from 'crypto';
import { proof, rfq, tapchannel, tapchannelmsg, type TapError } from 'ts-tap';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import {
	enrolledParent,
	readConversionFinal,
	type ConversionParentPart
} from '../src/lightning-conversion-plan';
import type { ConversionLocalPlan } from '../src/lightning-conversion-propose';
import {
	conversionFeeSats,
	conversionKeepMsat,
	conversionTermsOf,
	CONVERSION_TERMS_TEXTS,
	mostUnitsWithin
} from '../src/lightning-conversion-terms';
import { DualConversionHost } from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionJson,
	conversionLocalKey,
	readConversionJson
} from '../src/lightning-dual-conversion-store';
import {
	bytes,
	encodeFundingEvidence,
	hex,
	normalized,
	pack,
	payoutFloorSats,
	stored,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import { updateRequest } from '../src/lightning-dual-update-holder';
import type {
	FundingInventory,
	UpdateLedger
} from '../src/lightning-dual-update-state';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import {
	scripts,
	type AssetOpenPair,
	type ConversionChannelInfo,
	type IAssetConversionContext,
	type IAssetConversionExitEvidence,
	type IAssetConversionHostExitViews,
	type IAssetConversionParentFacts,
	type IAssetNode,
	type IAssetOpenExit
} from '../src/lightning-engine';
import type { AssetPayments } from '../src/lightning-payments';
import {
	ASSET,
	CHANNEL,
	facts as parentFacts,
	NOMINAL,
	storedQuote,
	termsContext,
	TXID
} from './lightning-conversion-fixture';
import {
	conversionWorld,
	exitViews,
	finalDigestOf,
	finalized,
	holderView,
	mintedCoin,
	openedChannel,
	openerCostSats,
	SECURED_DIGEST,
	type Finalized,
	type World,
	type WorldOptions,
	type WorldSide
} from './lightning-conversion-world';
import {
	base,
	bp,
	point as updatePoint
} from './lightning-dual-update-fixture';
import { internals } from './lightning-engine-internals';
import {
	innards,
	KEY,
	quotingPeer,
	startedService,
	withAssetEngine,
	type Started
} from './lightning-fakes';

// An engine resolved outside the checkout brings its own bitcoinjs-lib.
initEccLib(ecc);

/*
 * signConversionExits and verifyConversionExits of #2151 T3a over two
 * hosts: the scope both run first, each host's share of the candidate's
 * exits at the channel's state and both hosts' evidence, in both roles and
 * both directions; finalize's two authorization digests and the parts'
 * JSON form; and CR1, the to-asset taker's carrier in T1b's keep.
 */

const R = 'ERR_BEIGNET_LN_CONVERSION_REFUSED';
const T = {
	context: 'Asset conversion context differs from its record',
	abandoned: 'Asset conversion attempt was abandoned',
	frozen: 'Asset conversion exits need the frozen funding',
	funding: 'Asset conversion exit views differ from the frozen funding',
	terms: 'Asset conversion exit views differ from the terms',
	share: 'Unexpected asset conversion exit share',
	local: 'Asset conversion exit shares differ from the local share'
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
/** Revocable payouts and a generation 5 parent need the engine's payout revocation keys. */
const revocable = (): boolean => 'assetPayoutRevocationKey' in native.channel;
/** The views' holders are built with the engine's taproot commitment scripts, which the 0.45.1 pin lacks. */
const scripted = (): boolean => 'buildTaprootToLocalOutput' in native.script;

const world = (o: Omit<WorldOptions, 'plan'>): Promise<World> =>
	conversionWorld({ plan: true, ...o });
/** A fresh copy of a side's engine context, as the engine hands one. */
const ctxOf = (s: WorldSide): IAssetConversionContext => ({
	...s.ctx,
	attempt: Buffer.from(s.ctx.attempt),
	parent: { ...s.ctx.parent }
});
const sidesOf = (w: World): [WorldSide, WorldSide] => [w.initiator, w.acceptor];
const flip = (b: Buffer): Buffer => {
	const c = Buffer.from(b);
	c[c.length - 1] ^= 1;
	return c;
};

/** A finalized world and each side's views. */
interface Exited {
	w: World;
	f: Finalized;
	views: (s: WorldSide) => IAssetConversionHostExitViews;
}
const exited = async (o: Omit<WorldOptions, 'plan'>): Promise<Exited> => {
	const w = await world(o);
	const f = await finalized(w);
	return { w, f, views: (s) => exitViews(w, s, f) };
};
const sign = (
	e: Exited,
	s: WorldSide,
	views: IAssetConversionHostExitViews = e.views(s),
	ctx: IAssetConversionContext = ctxOf(s)
): Promise<Buffer> => s.host.signConversionExits(ctx, views);
const verify = (
	e: Exited,
	s: WorldSide,
	shares: AssetOpenPair<Buffer>
): Promise<IAssetConversionExitEvidence> =>
	s.host.verifyConversionExits(ctxOf(s), e.views(s), [
		Buffer.from(shares[0]),
		Buffer.from(shares[1])
	]);
/** Both shares, initiator first. */
const signedBoth = async (e: Exited): Promise<[Buffer, Buffer]> => [
	await sign(e, e.w.initiator),
	await sign(e, e.w.acceptor)
];
const partKey = (e: Exited, name: string): string =>
	conversionAttemptKey(hex(e.w.attempt)) + '/' + name;
const partOf = (s: WorldSide, e: Exited, name: string): string | undefined =>
	s.conversionRows()[partKey(e, name)];
/** The local plan a side keeps: its fresh joint key signs the exits. */
const localPlan = (s: WorldSide, e: Exited): ConversionLocalPlan =>
	unpack(unbytes(s.conversionRows()[conversionLocalKey(hex(e.w.attempt))]));
/** Every virtual signature a side's wallet makes, by key. */
const recordSignatures = (s: WorldSide): string[] => {
	const keys = s.wallet.keys;
	const used: string[] = [];
	const signVirtualTx = keys.signVirtualTx.bind(keys);
	keys.signVirtualTx = async (request): Promise<Buffer> => {
		used.push(hex(request.key.pubKey));
		return signVirtualTx(request);
	};
	return used;
};
/** An exit in its public form: leaves and proofs only. */
const publicExit = (e: IAssetOpenExit): IAssetOpenExit =>
	JSON.parse(
		JSON.stringify({
			toLocal: e.toLocal,
			toRemote: e.toRemote,
			proofs: e.proofs
		})
	);

/**
 * The candidate's requests as section 3 names them, written out here: a
 * one-member round of generation 5 at N on the candidate's funding with
 * `final`'s root and bundle, the fresh joint and payout keys from the
 * pair, and the terms' units; initiator's holder first.
 */
const candidateRequests = (
	e: Exited,
	s: WorldSide
): ReturnType<typeof updateRequest>[] => {
	const v = e.views(s);
	const me = s.ctx.isInitiator ? 0 : 1;
	const pair = e.f.pair.map((raw) => JSON.parse(raw.toString('utf8')));
	const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
	const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
	const tx = Transaction.fromBuffer(e.f.funding.transaction);
	const outpoint = tx.getId() + ':' + v.candidate.funding.fundingOutputIndex;
	const ledger: UpdateLedger = {
		balances: (e.w.terms.firstCommitment.units ?? []).map((u) => ({
			id: u.assetId,
			local: u[mine],
			peer: u[theirs]
		})),
		htlcs: [],
		next: { local: '0', peer: '0' }
	};
	const inventory = {
		outpoint,
		keys: [pair[me].jointKey, pair[1 - me].jointKey],
		payouts: [pair[me].payoutKey, pair[1 - me].payoutKey],
		balances: ledger.balances
	} as unknown as FundingInventory;
	const round: UpdateRound = {
		walletGeneration: 5,
		channelId: s.ctx.channelId,
		stateNumber: BigInt(s.ctx.parent.stateNumber),
		digest: Buffer.from(v.finalDigest),
		localIsInitiator: s.ctx.isInitiator,
		changes: [],
		terms: v.terms,
		members: [
			{
				outpoint,
				funding: v.candidate.funding,
				fundingRoot: Buffer.from(e.f.funding.fundingRoot!),
				fundingProofs: Buffer.from(e.f.funding.fundingProofs!),
				local: v.candidate.local,
				remote: v.candidate.remote
			}
		]
	};
	return (
		s.ctx.isInitiator
			? (['local', 'remote'] as const)
			: (['remote', 'local'] as const)
	).map((side) =>
		updateRequest(round, round.members[0], side, inventory, ledger)
	);
};

describe('signConversionExits and verifyConversionExits of the wallet host (#2151 T3a)', function () {
	this.timeout(120000);

	describe('S1: sign to an asset, both roles', () => {
		for (const giverInitiates of [false, true])
			it(`the giver ${giverInitiates ? 'initiating' : 'accepting'}: each candidate holder's joint commitment digests at N on the candidate's outpoint, initiator's holder first, signed by the fresh joint key only; a replay byte-equal with no new signature`, async function () {
				if (!revocable()) return this.skip();
				const e = await exited({ toAsset: true, giverInitiates });
				const candidate = Transaction.fromBuffer(e.f.funding.transaction);
				for (const s of sidesOf(e.w)) {
					const used = recordSignatures(s);
					const share = await sign(e, s);
					const parsed = JSON.parse(share.toString('utf8'));
					const v = e.views(s);
					expect(Object.keys(parsed)).to.deep.equal([
						'version',
						'kind',
						'digest',
						'holders'
					]);
					expect(parsed).to.include({
						version: 1,
						kind: 'candidate',
						digest: hex(v.finalDigest)
					});
					const me = s.ctx.isInitiator ? 0 : 1;
					const joint = Buffer.from(
						JSON.parse(e.f.pair[me].toString('utf8')).jointKey,
						'hex'
					);
					const requests = candidateRequests(e, s);
					expect(parsed.holders).to.have.length(2);
					for (const [n, c] of requests.entries()) {
						// Every request names the candidate's outpoint, never the parent's.
						expect(c.req.fundingOutpoint.hash).to.deep.equal(
							candidate.getHash()
						);
						expect(c.req.fundingOutpoint.index).to.equal(
							v.candidate.funding.fundingOutputIndex
						);
						const digests = tapchannel.jointCommitmentDigests(c.req);
						const held = parsed.holders[n] as { id: string; sig: string }[];
						expect(held.map((x) => x.id)).to.deep.equal(
							digests.map((d) => hex(d.assetId))
						);
						for (const [i, d] of digests.entries())
							expect(
								ecc.verifySchnorr(
									d.sigHash,
									joint,
									Buffer.from(held[i].sig, 'hex')
								),
								`holder ${n} issuance ${i}`
							).to.equal(true);
					}
					// Only the attempt's fresh joint key signed, once per digest.
					expect(used).to.deep.equal([
						localPlan(s, e).joint.pubKey,
						localPlan(s, e).joint.pubKey
					]);
					expect(partOf(s, e, 'exit-share')).to.equal(bytes(share));
					// A replay: the same bytes, no new signature.
					expect(await sign(e, s)).to.deep.equal(share);
					expect(used).to.have.length(2);
				}
			});

		it('nothing is signed while the wallet lock is held, and an abandon while it signs leaves no part', async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: true });
			const s = e.w.taker;
			const used = recordSignatures(s);
			let release!: () => void;
			const held = new Promise<void>((resolve) => (release = resolve));
			void s.wallet.lock('wallet', () => held);
			let signed = false;
			const signing = sign(e, s).then((share) => {
				signed = true;
				return share;
			});
			await tick();
			await tick();
			expect(signed).to.equal(false);
			expect(used).to.deep.equal([]);
			release();
			await signing;
			expect(used).to.have.length(2);
			// The giver, its signature waiting while the abandon lands.
			const g = e.w.giver;
			const keys = g.wallet.keys;
			const signVirtualTx = keys.signVirtualTx.bind(keys);
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			keys.signVirtualTx = async (request): Promise<Buffer> => {
				await gate;
				return signVirtualTx(request);
			};
			// A signature the joint key does not verify is refused, and kept nowhere.
			const wrong = keys.signVirtualTx;
			keys.signVirtualTx = async (): Promise<Buffer> => Buffer.alloc(64, 1);
			expect(await outcome(() => sign(e, g))).to.equal(
				refused('Local joint authorization does not verify')
			);
			expect(partOf(g, e, 'exit-share')).to.equal(undefined);
			keys.signVirtualTx = wrong;
			// A record no longer in an exit state at the write is refused there too.
			const record = conversionAttemptKey(hex(e.w.attempt));
			const prepared = g.store.transaction((tx) => tx.get(record))!;
			let back!: () => void;
			const later = new Promise<void>((resolve) => (back = resolve));
			keys.signVirtualTx = async (request): Promise<Buffer> => {
				await later;
				return signVirtualTx(request);
			};
			const stale = outcome(() => sign(e, g));
			await tick();
			g.store.transaction((tx) =>
				tx.put(
					record,
					JSON.stringify({ ...JSON.parse(prepared), state: 'proposed' })
				)
			);
			back();
			expect(await stale).to.equal(refused(T.frozen));
			expect(partOf(g, e, 'exit-share')).to.equal(undefined);
			g.store.transaction((tx) => tx.put(record, prepared));
			keys.signVirtualTx = wrong;
			const giving = outcome(() => sign(e, g));
			await tick();
			const abandoning = g.host.abandonConversion(ctxOf(g), 'gone');
			open();
			expect(await giving).to.equal(refused(T.abandoned));
			await abandoning;
			expect(partOf(g, e, 'exit-share')).to.equal(undefined);
			expect(await outcome(() => sign(e, g))).to.equal(refused(T.abandoned));
		});
	});

	describe('S2: sign to bitcoin', () => {
		for (const giverInitiates of [false, true])
			it(`the giver ${giverInitiates ? 'initiating' : 'accepting'}: no signature, and equal bytes at both hosts that name the final and proof digests`, async function () {
				if (!revocable()) return this.skip();
				const e = await exited({ toAsset: false, giverInitiates });
				const used = sidesOf(e.w).map(recordSignatures);
				const shares = await signedBoth(e);
				expect(used).to.deep.equal([[], []]);
				expect(shares[0]).to.deep.equal(shares[1]);
				expect(JSON.parse(shares[0].toString('utf8'))).to.deep.equal({
					version: 1,
					kind: 'withdrawals',
					digest: hex(e.views(e.w.initiator).finalDigest),
					proofDigest: hex(e.f.funding.proofDigest)
				});
				expect(await sign(e, e.w.acceptor)).to.deep.equal(shares[1]);
			});
	});

	describe('V1: verify to an asset', () => {
		for (const giverInitiates of [false, true])
			it(`the giver ${giverInitiates ? 'initiating' : 'accepting'}: both hosts' evidence equal by holder, its leaves and proofs decoding, the parent written as null; a replay the same object`, async function () {
				if (!revocable()) return this.skip();
				const e = await exited({ toAsset: true, giverInitiates });
				const shares = await signedBoth(e);
				const [a, b] = [
					await verify(e, e.w.initiator, shares),
					await verify(e, e.w.acceptor, shares)
				];
				for (const ev of [a, b]) {
					expect(ev.parent).to.equal(null);
					expect(JSON.stringify(ev)).to.match(/^\{"parent":null,"candidate":/);
				}
				// The initiator's commitment as both hosts give it, and the acceptor's.
				expect(a.candidate!.local).to.deep.equal(b.candidate!.remote);
				expect(a.candidate!.remote).to.deep.equal(b.candidate!.local);
				for (const [side, s] of [
					['local', e.w.initiator],
					['remote', e.w.initiator]
				] as const) {
					const exit = a.candidate![side];
					expect(Object.keys(exit).sort()).to.deep.equal(
						['proofs', 'toLocal', 'toRemote'].filter(
							(k) =>
								(exit as unknown as Record<string, unknown>)[k] !== undefined
						)
					);
					const c = tapchannelmsg.decodeCommitment(
						Buffer.from(exit.proofs, 'hex')
					);
					// The proofs anchor the holder's own outputs, values unmoved.
					const holder = e.views(s).candidate[side];
					expect(
						c.localAssets[0]?.proof.anchorTx.txOut.map((o) => o.value) ??
							c.remoteAssets[0].proof.anchorTx.txOut.map((o) => o.value)
					).to.deep.equal(holder.tx.outs.map((o) => BigInt(o.value)));
					for (const leaf of [exit.toLocal, exit.toRemote])
						if (leaf) expect(leaf.script).to.match(/^([0-9a-f]{2})+$/);
				}
				// A replay is the same object, and writes nothing.
				const before = e.w.initiator.conversionRows();
				expect(await verify(e, e.w.initiator, shares)).to.deep.equal(a);
				expect(e.w.initiator.conversionRows()).to.deep.equal(before);
				// It answers the stored part, never the work again: with the
				// peer's payout key unreadable the work would now refuse.
				const paired = partKey(e, 'paired');
				const kept = before[paired];
				const raws = unpack<string[]>(unbytes(kept));
				const peer = e.w.initiator.ctx.isInitiator ? 1 : 0;
				const proposal = JSON.parse(unbytes(raws[peer]).toString('utf8'));
				raws[peer] = bytes(
					Buffer.from(JSON.stringify({ ...proposal, payoutKey: 'no key' }))
				);
				e.w.initiator.store.transaction((tx) =>
					tx.put(paired, bytes(pack(raws)))
				);
				expect(await verify(e, e.w.initiator, shares)).to.deep.equal(a);
			});

		it('refuses our share altered, a peer signature altered, one missing and another digest, then binds a replay to the peer share', async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: true });
			const shares = await signedBoth(e);
			const s = e.w.acceptor;
			const peer = 0;
			const edit = (
				change: (share: {
					digest: string;
					holders: { id: string; sig: string }[][];
				}) => void
			): [Buffer, Buffer] => {
				const parsed = JSON.parse(shares[peer].toString('utf8'));
				change(parsed);
				return [Buffer.from(JSON.stringify(parsed)), shares[1]];
			};
			expect(
				await outcome(() => verify(e, s, [shares[0], flip(shares[1])]))
			).to.equal(refused(T.local));
			for (const [name, altered] of [
				[
					'a peer signature',
					edit((p) => {
						const sig = p.holders[0][0].sig;
						p.holders[0][0].sig =
							sig.slice(0, 10) + (sig[10] === '0' ? '1' : '0') + sig.slice(11);
					})
				],
				['one missing', edit((p) => p.holders[1].pop())],
				['another digest', edit((p) => (p.digest = 'ee'.repeat(32)))],
				['not a share', [Buffer.from('{}'), shares[1]]]
			] as [string, [Buffer, Buffer]][])
				expect(await outcome(() => verify(e, s, altered)), name).to.equal(
					refused(T.share)
				);
			expect(partOf(s, e, 'exit-evidence')).to.equal(undefined);
			expect(
				await outcome(() =>
					s.host.verifyConversionExits(ctxOf(s), e.views(s), [
						shares[0]
					] as unknown as [Buffer, Buffer])
				)
			).to.equal(refused(T.share));
			const evidence = await verify(e, s, shares);
			const kept = partOf(s, e, 'exit-evidence')!;
			expect(unpack(unbytes(kept))).to.deep.equal({
				shares: [hex(sha(shares[0])), hex(sha(shares[1]))],
				evidence
			});
			// A replay with another peer share is refused, not answered.
			const other = edit((p) => p.holders[1].pop());
			expect(await outcome(() => verify(e, s, other))).to.equal(
				refused(T.share)
			);
			expect(partOf(s, e, 'exit-evidence')).to.equal(kept);
		});

		it('N10: a part written between its read and its write answers only the two shares it was made from', async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: true, attempt: 0xa6 });
			const shares = await signedBoth(e);
			const s = e.w.acceptor;
			const key = partKey(e, 'exit-evidence');
			const marker: IAssetConversionExitEvidence = {
				parent: null,
				candidate: null
			};
			const part = (bound: [Buffer, Buffer]): string =>
				bytes(
					pack({
						shares: [hex(sha(bound[0])), hex(sha(bound[1]))],
						evidence: marker
					})
				);
			interface Tx {
				get(key: string): string | undefined;
				put(key: string, value: string): void;
				remove(key: string): void;
				keys(prefix: string): string[];
			}
			const store = s.store as unknown as {
				transaction<R>(run: (tx: Tx) => R): R;
			};
			/** `planted` lands as another host's verify would: after this call's read, before its write. */
			const between = (planted: string): void => {
				const original = store.transaction;
				let reads = 0;
				store.transaction = <R>(run: (tx: Tx) => R): R =>
					original.call(store, (tx: Tx) =>
						run({
							get: (k: string): string | undefined => {
								if (k === key && ++reads === 2) {
									tx.put(key, planted);
									store.transaction = original;
								}
								return tx.get(k);
							},
							put: (k: string, v: string): void => tx.put(k, v),
							remove: (k: string): void => tx.remove(k),
							keys: (prefix: string): string[] => tx.keys(prefix)
						})
					) as R;
			};
			// Bound to another peer share: refused, and the part stays.
			const other = part([Buffer.from('another peer share'), shares[1]]);
			between(other);
			expect(await outcome(() => verify(e, s, shares))).to.equal(
				refused(T.share)
			);
			expect(partOf(s, e, 'exit-evidence')).to.equal(other);
			// Bound to this call's own shares: the first stays and is answered.
			store.transaction((tx) => tx.remove(key));
			const same = part(shares);
			between(same);
			expect(await verify(e, s, shares)).to.deep.equal(marker);
			expect(partOf(s, e, 'exit-evidence')).to.equal(same);
		});
	});

	describe('V2: verify to bitcoin', () => {
		it('at N = 0 from the opening: the enrolled exits, the candidate written as null, and unequal shares refused', async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: false });
			const opened = await openedChannel();
			const shares = await signedBoth(e);
			for (const s of sidesOf(e.w)) {
				const me = s.ctx.isOpener ? 0 : 1;
				const evidence = await verify(e, s, shares);
				expect(evidence).to.deep.equal({
					parent: {
						local: publicExit(opened.exits[me]),
						remote: publicExit(opened.exits[1 - me])
					},
					candidate: null
				});
				expect(JSON.stringify(evidence)).to.match(/"candidate":null\}$/);
			}
			const v = await exited({ toAsset: false, attempt: 0xa2 });
			const vshares = await signedBoth(v);
			expect(
				await outcome(() =>
					verify(v, v.w.acceptor, [flip(vshares[0]), vshares[1]])
				)
			).to.equal(refused(T.share));
			expect(partOf(v.w.acceptor, v, 'exit-evidence')).to.equal(undefined);
		});

		it('at N = 1 from a secured round: the receipt exits at N', async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: false, secured: true });
			expect(e.w.terms.parent.stateNumber).to.equal('1');
			const shares = await signedBoth(e);
			for (const s of sidesOf(e.w)) {
				const evidence = await verify(e, s, shares);
				const receipt = loadWalletUpdateReceipt(
					s.store,
					s.ctx.channelId,
					hex(SECURED_DIGEST),
					'1',
					s.ctx.parent.txid + ':' + s.ctx.parent.outputIndex
				);
				expect(evidence.candidate).to.equal(null);
				expect(evidence.parent!.local.proofs).to.equal(receipt.localProofs);
				expect(evidence.parent!.remote.proofs).to.equal(receipt.remoteProofs);
				const leaves = tapchannelmsg.decodeCommitment(
					Buffer.from(receipt.localProofs, 'hex')
				).auxLeaves;
				expect(evidence.parent!.local.toLocal?.script).to.equal(
					leaves.localAuxLeaf && hex(leaves.localAuxLeaf.script)
				);
				// The opening's exits at 0 are not the parent at 1.
				const opened = await openedChannel();
				expect(evidence.parent!.local.proofs).not.to.equal(
					opened.exits[s.ctx.isOpener ? 0 : 1].proofs
				);
			}
		});
	});

	describe('X1: the scope every exit member checks first', () => {
		/** `s`'s sign over its views with `change` made, or with `ctx`. */
		const scoped = (
			e: Exited,
			s: WorldSide,
			change: (v: IAssetConversionHostExitViews) => void,
			ctx?: IAssetConversionContext
		): Promise<string> => {
			const v = e.views(s);
			change(v);
			return outcome(() => sign(e, s, v, ctx));
		};
		/** The final digest of `e` with one of its inputs another. */
		const digestWith = (
			e: Exited,
			over: {
				targetType?: Buffer;
				root?: Buffer;
				authorizations?: [Buffer, Buffer];
			}
		): Buffer =>
			sha(
				Buffer.concat([
					Buffer.from('beignet/asset-conversion/final/v1\0', 'ascii'),
					e.f.layoutDigest,
					sha(over.targetType ?? Buffer.from(e.w.terms.targetType, 'hex')),
					Transaction.fromBuffer(e.f.funding.transaction).getHash(),
					over.root ?? e.f.funding.fundingRoot ?? Buffer.alloc(32),
					...(over.authorizations ?? e.f.authorizations).map(sha),
					e.f.funding.proofDigest
				])
			);
		type Row = [string, (v: IAssetConversionHostExitViews) => unknown];
		const holders = (
			v: IAssetConversionHostExitViews
		): IAssetConversionHostExitViews['candidate']['local'][] => [
			v.candidate.local,
			v.candidate.remote,
			v.parent.local,
			v.parent.remote
		];

		it('to an asset: one refusal per checked field, both depths when named, then the views as given', async function () {
			// The scope refuses before any key is used, on every engine whose
			// scripts build the views.
			if (!scripted()) return this.skip();
			const e = await exited({ toAsset: true });
			const s = e.w.taker;
			const plain = (v: IAssetConversionHostExitViews): void => {
				(v.candidate as { type: string }).type = 'plain';
				delete (v.candidate as { fundingRoot?: Buffer }).fundingRoot;
			};
			const funding: Row[] = [
				['final digest', (v): unknown => (v.finalDigest = flip(v.finalDigest))],
				[
					'final digest over the target type as text',
					(v): unknown =>
						(v.finalDigest = digestWith(e, {
							targetType: Buffer.from(e.w.terms.targetType, 'utf8')
						}))
				],
				[
					'final digest without the peer authorization',
					(v): unknown =>
						(v.finalDigest = digestWith(e, {
							authorizations: [e.f.authorizations[0], e.f.authorizations[0]]
						}))
				],
				[
					'layout digest',
					(v): unknown => (v.layoutDigest = flip(v.layoutDigest))
				],
				['candidate type', plain],
				[
					'parent type',
					(v): unknown =>
						Object.assign(v.parent, {
							type: 'asset',
							fundingRoot: Buffer.alloc(32, 1)
						})
				],
				[
					'candidate channel type',
					(v): unknown => (v.candidate.channelType = '00')
				],
				['parent channel type', (v): unknown => (v.parent.channelType = '01')],
				[
					'candidate funding transaction',
					(v): unknown =>
						(v.candidate.funding.fundingTxHex = v.parent.funding.fundingTxHex)
				],
				[
					'candidate funding index',
					(v): unknown => (v.candidate.funding.fundingOutputIndex += 1)
				],
				[
					'candidate funding keys swapped',
					(v): void => {
						const f = v.candidate.funding;
						[f.localFundingPubkey, f.remoteFundingPubkey] = [
							f.remoteFundingPubkey,
							f.localFundingPubkey
						];
					}
				],
				[
					'candidate funding key index',
					(v): unknown => (v.candidate.funding.localFundingKeyIndex = -1)
				],
				[
					'candidate root',
					(v): unknown =>
						v.candidate.type === 'asset' &&
						(v.candidate.fundingRoot = flip(v.candidate.fundingRoot))
				],
				[
					'parent funding transaction',
					(v): unknown =>
						(v.parent.funding.fundingTxHex = v.candidate.funding.fundingTxHex)
				],
				[
					'parent funding index',
					(v): unknown => (v.parent.funding.fundingOutputIndex = 1)
				],
				[
					'parent funding key',
					(v): unknown => (v.parent.funding.localFundingPubkey = hex(pub(99)))
				],
				[
					'parent funding key index',
					(v): unknown => (v.parent.funding.localFundingKeyIndex = 2 ** 31)
				],
				['withdrawals to an asset', (v): unknown => (v.withdrawals = [])],
				[
					'a candidate holder on another outpoint',
					(v): unknown => (v.candidate.local.tx.ins[0].index += 1)
				],
				[
					'a parent holder on another outpoint',
					(v): unknown =>
						(v.parent.remote.tx.ins[0].hash = flip(
							v.parent.remote.tx.ins[0].hash
						))
				]
			];
			const terms: Row[] = [
				[
					'commitment feerate',
					(v): unknown => (v.terms.commitmentFeeratePerKw += 1)
				],
				['local dust', (v): unknown => (v.terms.localDustLimitSatoshis += 1)],
				['remote dust', (v): unknown => (v.terms.remoteDustLimitSatoshis += 1)],
				[
					'original initiator',
					(v): unknown => (v.originalInitiator = !v.originalInitiator)
				],
				['funding feerate', (v): unknown => (v.fundingFeeratePerkw += 1)],
				[
					'payment basepoints in the other order',
					(v): unknown =>
						(v.paymentBasepoints = [
							v.paymentBasepoints[1],
							v.paymentBasepoints[0]
						])
				],
				[
					'a candidate local balance',
					(v): unknown => (v.candidate.local.localBalanceMsat += 1n)
				],
				[
					'a candidate remote balance',
					(v): unknown => (v.candidate.remote.remoteBalanceMsat += 1n)
				],
				[
					"a candidate point not the parent's",
					(v): unknown =>
						(v.candidate.local.point = Buffer.from(v.parent.remote.point))
				],
				...holders(e.views(s)).map((_h, i): Row => [
					`holder ${i} with an HTLC`,
					(v): unknown =>
						((holders(v)[i] as unknown as { htlcs: unknown[] }).htlcs = [
							{ id: 0n, offeredBy: 'local' }
						])
				]),
				[
					'a holder with a witness',
					(v): unknown =>
						v.candidate.remote.tx.setWitness(0, [Buffer.alloc(64)])
				],
				[
					'a holder with an output it does not name',
					(v): unknown =>
						delete (v.candidate.local.outputMap as { anchorLocal?: number })
							.anchorLocal
				],
				[
					'a holder without its delay',
					(v): unknown => (v.candidate.local.toSelfDelay = 0)
				],
				['parent depth 0', (v): unknown => (v.parent.minimumDepth = 0)],
				['parent depth 145', (v): unknown => (v.parent.minimumDepth = 145)],
				['parent depth 2.5', (v): unknown => (v.parent.minimumDepth = 2.5)],
				[
					'candidate depth not the lock depth',
					(v): unknown => (v.candidate.minimumDepth = e.w.terms.lockDepth + 1)
				]
			];
			for (const [name, change] of funding)
				expect(await scoped(e, s, change), name).to.equal(refused(T.funding));
			for (const [name, change] of terms)
				expect(await scoped(e, s, change), name).to.equal(refused(T.terms));
			// The parent at another outpoint whose output the same keys open,
			// its holders spending it: only the context's outpoint tells.
			expect(
				await scoped(e, s, (v): void => {
					const other = Transaction.fromHex(v.parent.funding.fundingTxHex);
					other.locktime += 1;
					v.parent.funding.fundingTxHex = other.toHex();
					for (const side of ['local', 'remote'] as const)
						v.parent[side].tx.ins[0].hash = other.getHash();
				}),
				'parent at another outpoint'
			).to.equal(refused(T.funding));
			// Candidate keys that do not open its output, the binding's and the
			// views' alike: only the opening check tells.
			const bindingKey = partKey(e, 'binding');
			const binding = s.store.transaction((tx) => tx.get(bindingKey))!;
			const keys = [hex(pub(97)), hex(pub(98))];
			s.store.transaction((tx) =>
				tx.put(
					bindingKey,
					bytes(
						pack({ ...unpack<object>(unbytes(binding)), fundingKeys: keys })
					)
				)
			);
			const me = s.ctx.isInitiator ? 0 : 1;
			expect(
				await scoped(e, s, (v): void => {
					v.candidate.funding.localFundingPubkey = keys[me];
					v.candidate.funding.remoteFundingPubkey = keys[1 - me];
				}),
				'candidate keys that do not open its output'
			).to.equal(refused(T.funding));
			s.store.transaction((tx) => tx.put(bindingKey, binding));
			expect(partOf(s, e, 'exit-share')).to.equal(undefined);
			// Verify runs the same scope first.
			expect(
				await outcome(() =>
					s.host.verifyConversionExits(
						ctxOf(s),
						{ ...e.views(s), finalDigest: Buffer.alloc(32) },
						[Buffer.alloc(1), Buffer.alloc(1)]
					)
				)
			).to.equal(refused(T.funding));
			// The views as given, and the depths an engine with E-T3 names:
			// signed, which needs the revocable payouts.
			if (!revocable()) return;
			for (const [name, change] of [
				['as given', (): void => undefined],
				['parent depth 1', (v): unknown => (v.parent.minimumDepth = 1)],
				['parent depth 144', (v): unknown => (v.parent.minimumDepth = 144)],
				[
					'candidate depth the lock depth',
					(v): unknown => (v.candidate.minimumDepth = e.w.terms.lockDepth)
				]
			] as Row[])
				expect(await scoped(e, s, change), name).to.equal('answered');
		});

		it("to bitcoin at N = 1: the enrolled parent's root, key index, keys, points and balances, the candidate's root, the withdrawals and the zeros in the digest", async function () {
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: false, secured: true });
			const s = e.w.giver;
			const point = (v: IAssetConversionHostExitViews, to: Buffer): void => {
				// The parent's and the candidate's alike, so only the part differs.
				v.parent.local.point = Buffer.from(to);
				v.candidate.local.point = Buffer.from(to);
			};
			const funding: Row[] = [
				[
					"final digest with the parent's root",
					(v): unknown =>
						(v.finalDigest = digestWith(e, { root: e.w.parent.root }))
				],
				[
					'parent root',
					(v): unknown =>
						v.parent.type === 'asset' &&
						(v.parent.fundingRoot = flip(v.parent.fundingRoot))
				],
				[
					'parent key index not the receipt',
					(v): unknown => (v.parent.funding.localFundingKeyIndex += 1)
				],
				[
					'parent keys swapped from the receipt',
					(v): void => {
						const f = v.parent.funding;
						[f.localFundingPubkey, f.remoteFundingPubkey] = [
							f.remoteFundingPubkey,
							f.localFundingPubkey
						];
					}
				],
				[
					'a root on the plain candidate',
					(v): unknown =>
						Object.assign(v.candidate, { fundingRoot: Buffer.alloc(32, 2) })
				],
				['no withdrawals', (v): unknown => delete v.withdrawals]
			];
			const terms: Row[] = [
				[
					"a parent point not the receipt's",
					(v): unknown => point(v, v.parent.remote.point)
				],
				[
					"a parent balance not the receipt's",
					(v): unknown => (v.parent.local.localBalanceMsat += 1n)
				]
			];
			for (const [name, change] of funding)
				expect(await scoped(e, s, change), name).to.equal(refused(T.funding));
			for (const [name, change] of terms)
				expect(await scoped(e, s, change), name).to.equal(refused(T.terms));
			expect(await scoped(e, s, (): undefined => undefined)).to.equal(
				'answered'
			);
		});

		it('the record and its parts: another context, no final, each state, and abandoned', async function () {
			// Through verify, whose first refusal past the scope is that no
			// share of this side is kept: on every engine whose scripts build
			// the views.
			if (!scripted()) return this.skip();
			const e = await exited({ toAsset: true });
			const s = e.w.taker;
			const verified = (
				ctx: IAssetConversionContext = ctxOf(s)
			): Promise<string> =>
				outcome(() =>
					s.host.verifyConversionExits(ctx, e.views(s), [
						Buffer.alloc(1),
						Buffer.alloc(1)
					])
				);
			const id = hex(e.w.attempt);
			const record = conversionAttemptKey(id);
			const put = (key: string, value: string | undefined): void =>
				s.store.transaction((tx) =>
					value === undefined ? tx.remove(key) : tx.put(key, value)
				);
			const read = (key: string): string | undefined =>
				s.store.transaction((tx) => tx.get(key));
			for (const ctx of [
				{ ...ctxOf(s), peer: hex(pub(99)) },
				{ ...ctxOf(s), attempt: Buffer.alloc(32, 0xee) },
				{ ...ctxOf(s), isOpener: !s.ctx.isOpener },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, stateNumber: '8' } }
			])
				expect(await verified(ctx)).to.equal(refused(T.context));
			const final = read(partKey(e, 'final'))!;
			put(partKey(e, 'final'), undefined);
			expect(await verified()).to.equal(refused(T.frozen));
			put(partKey(e, 'final'), final);
			const prepared = read(record)!;
			const state = (name: string): void =>
				put(record, JSON.stringify({ ...JSON.parse(prepared), state: name }));
			for (const [name, expected] of [
				['verified', refused(T.frozen)],
				['proposed', refused(T.frozen)],
				['retained', refused(T.local)],
				['signed', refused(T.local)],
				['prepared', refused(T.local)]
			]) {
				state(name);
				expect(await verified(), name).to.equal(expected);
			}
			await s.host.abandonConversion(ctxOf(s), 'gone');
			expect(await verified()).to.equal(refused(T.abandoned));
			expect(await scoped(e, s, (): undefined => undefined)).to.equal(
				refused(T.abandoned)
			);
		});

		it('the record and its parts before any view, on every engine: another context, no final, a T2b-form final, an earlier state, and abandoned', async () => {
			// The scope reads the record and its parts before it reads a view,
			// so these refusals need no view the engine's scripts build.
			const e = await exited({ toAsset: true, attempt: 0xa7 });
			const s = e.w.taker;
			const none = {} as IAssetConversionHostExitViews;
			const both = async (
				ctx: IAssetConversionContext = ctxOf(s)
			): Promise<string[]> => [
				await outcome(() => s.host.signConversionExits(ctx, none)),
				await outcome(() =>
					s.host.verifyConversionExits(ctx, none, [
						Buffer.alloc(1),
						Buffer.alloc(1)
					])
				)
			];
			const put = (key: string, value: string | undefined): void =>
				s.store.transaction((tx) =>
					value === undefined ? tx.remove(key) : tx.put(key, value)
				);
			const read = (key: string): string =>
				s.store.transaction((tx) => tx.get(key))!;
			// One row per field of the record the context must match.
			for (const ctx of [
				{ ...ctxOf(s), channelId: 'ee'.repeat(32) },
				{ ...ctxOf(s), peer: hex(pub(99)) },
				{ ...ctxOf(s), isInitiator: !s.ctx.isInitiator },
				{ ...ctxOf(s), isOpener: !s.ctx.isOpener },
				{ ...ctxOf(s), direction: 'to-plain' },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, txid: 'ee'.repeat(32) } },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, outputIndex: 9 } },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, stateNumber: '8' } },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, type: 'asset' } },
				{ ...ctxOf(s), parent: { ...s.ctx.parent, channelType: '01' } }
			] as IAssetConversionContext[])
				expect(await both(ctx)).to.deep.equal([
					refused(T.context),
					refused(T.context)
				]);
			const finalKey = partKey(e, 'final');
			const final = read(finalKey);
			put(finalKey, undefined);
			expect(await both()).to.deep.equal([
				refused(T.frozen),
				refused(T.frozen)
			]);
			const { authorizations: _gone, ...old } = readConversionFinal(final);
			put(finalKey, bytes(pack(old)));
			expect(await both()).to.deep.equal([
				refused(T.frozen),
				refused(T.frozen)
			]);
			put(finalKey, final);
			const record = conversionAttemptKey(hex(e.w.attempt));
			const prepared = read(record);
			put(
				record,
				JSON.stringify({ ...JSON.parse(prepared), state: 'proposed' })
			);
			expect(await both()).to.deep.equal([
				refused(T.frozen),
				refused(T.frozen)
			]);
			put(record, prepared);
			// Past the record, a view that is none is refused, never read as one.
			expect(await both()).to.deep.equal([
				refused(T.funding),
				refused(T.funding)
			]);
			await s.host.abandonConversion(ctxOf(s), 'gone');
			expect(await both()).to.deep.equal([
				refused(T.abandoned),
				refused(T.abandoned)
			]);
			expect(partOf(s, e, 'exit-share')).to.equal(undefined);
		});
	});

	describe('F1: the frozen funding the exits read', () => {
		for (const toAsset of [true, false])
			it(`${toAsset ? 'to an asset' : 'to bitcoin'}: finalize keeps both authorizations' digests in a JSON part, and prepare writes the enrolled parent ${toAsset ? 'never' : 'as JSON'}`, async function () {
				// To bitcoin the parent is a generation 5 opening.
				if (!toAsset && !revocable()) return this.skip();
				const e = await exited({ toAsset });
				for (const s of sidesOf(e.w)) {
					const raw = partOf(s, e, 'final')!;
					expect(raw.startsWith('{')).to.equal(true);
					const part = readConversionJson<Record<string, unknown>>(raw);
					expect(readConversionFinal(raw)).to.deep.equal(part);
					expect(part.authorizations).to.deep.equal(
						e.f.authorizations.map((a) => hex(sha(a)))
					);
					expect(Object.keys(part)).to.deep.equal([
						'version',
						'transaction',
						'fundingIndex',
						...(toAsset ? ['root'] : []),
						'proofs',
						'proofDigest',
						'layoutDigest',
						'authorizations'
					]);
					const parent = partOf(s, e, 'parent');
					if (toAsset) {
						expect(parent).to.equal(undefined);
						continue;
					}
					const opened = await openedChannel();
					const me = s.ctx.isOpener ? 0 : 1;
					const p = readConversionJson<ConversionParentPart>(parent!);
					const units =
						s.ctx.isInitiator === s.ctx.isOpener ? [410, 250] : [250, 410];
					expect(p).to.deep.equal({
						version: 1,
						minimumDepth: 3,
						funding: {
							fundingTxHex: hex(proof.encodeTx(e.w.parent.tx)),
							fundingOutputIndex: 0
						},
						fundingRoot: hex(e.w.parent.root!),
						fundingProofs: hex(
							unbytes(
								unpack<{ proofs: string }>(
									unbytes(stored<string>(s.store, 'final/' + opened.attempt)!)
								).proofs
							)
						),
						exits: {
							local: publicExit(opened.exits[me]),
							remote: publicExit(opened.exits[1 - me])
						},
						units: [
							{
								assetId: hex(opened.idA),
								initiator: String(units[0]),
								acceptor: String(units[1])
							}
						]
					});
				}
			});

		it('a T2b-form final still replays through finalize, and the scope refuses it: it keeps no authorization digests', async function () {
			if (!scripted()) return this.skip();
			const e = await exited({ toAsset: true });
			const s = e.w.initiator;
			const key = partKey(e, 'final');
			const { authorizations: _gone, ...old } = readConversionFinal(
				partOf(s, e, 'final')!
			);
			const t2b = bytes(pack(old));
			s.store.transaction((tx) => tx.put(key, t2b));
			expect(readConversionFinal(t2b)).to.deep.equal(old);
			expect(
				await e.f.plans[0].finalize(e.f.consents, e.f.authorizations)
			).to.deep.equal(e.f.funding);
			expect(partOf(s, e, 'final')).to.equal(t2b);
			expect(await outcome(() => sign(e, s))).to.equal(refused(T.frozen));
			// The other host, its part in the JSON form, passes the scope.
			expect(
				await outcome(() =>
					e.w.acceptor.host.verifyConversionExits(
						ctxOf(e.w.acceptor),
						e.views(e.w.acceptor),
						[Buffer.alloc(1), Buffer.alloc(1)]
					)
				)
			).to.equal(refused(T.local));
		});

		it('final and parent hold proofs above 3 MiB: written as JSON and read back, by the members too, where pack refuses them', async function () {
			// Synthetic bytes in a to-bitcoin world, a generation 5 opening's.
			if (!revocable()) return this.skip();
			const e = await exited({ toAsset: false });
			const s = e.w.giver;
			const big = Buffer.alloc(3.5 * 1024 * 1024, 7);
			const final = {
				...readConversionFinal(partOf(s, e, 'final')!),
				proofs: bytes(big)
			};
			const parent = {
				...readConversionJson<ConversionParentPart>(partOf(s, e, 'parent')!),
				fundingProofs: hex(big)
			};
			for (const value of [final, parent]) {
				expect(() => pack(value)).to.throw(
					'Asset opening object exceeds limit'
				);
				expect(readConversionJson(conversionJson(value))).to.deep.equal(value);
			}
			expect(readConversionFinal(conversionJson(final))).to.deep.equal(final);
			s.store.transaction((tx) => {
				tx.put(partKey(e, 'final'), conversionJson(final));
				tx.put(partKey(e, 'parent'), conversionJson(parent));
			});
			const share = await sign(e, s);
			expect(
				(await verify(e, s, [share, share])).parent!.local.proofs
			).to.equal(parent.exits.local.proofs);
		});

		it("the parent part's sources (S3 in part): an adopted splice's receipt, else the opening's exits at 0, each in the public form", () => {
			// The adopted splice is staged at TR (conv-to-plain after an asset
			// splice); here its mapping, from a receipt in the loader's form.
			const exit = (n: number): IAssetOpenExit => ({
				payoutRevocationKey: '02' + '11'.repeat(32),
				toLocal: { script: 'aa'.repeat(n), leafVersion: 192 },
				proofs: 'bb'.repeat(n)
			});
			const funding = Buffer.from('a funding transaction');
			const origin = {
				minimumDepth: 2,
				parentFunding: {
					fundingIndex: 1,
					minimumDepth: 2,
					transaction: bytes(funding),
					root: 'cc'.repeat(32),
					proofs: bytes(Buffer.from('the bundle')),
					proofDigest: 'dd'.repeat(32)
				},
				parentExits: { local: exit(1), remote: exit(2) }
			};
			const exits = {
				local: { toLocal: { script: 'aa', leafVersion: 192 }, proofs: 'bb' },
				remote: {
					toLocal: { script: 'aaaa', leafVersion: 192 },
					proofs: 'bbbb'
				}
			};
			expect(enrolledParent(origin)).to.deep.equal({
				minimumDepth: 2,
				fundingProofs: Buffer.from('the bundle'),
				funding: { fundingTxHex: hex(funding), fundingOutputIndex: 1 },
				exits
			});
			const recovery = (point: string): Record<string, unknown> => ({
				point,
				localBalanceMsat: '7000',
				remoteBalanceMsat: '3000',
				ownedOutputIndex: 0,
				toLocal: null,
				toRemote: null,
				htlcs: []
			});
			const ref = {
				fundingTxHex: hex(funding),
				fundingOutputIndex: 1,
				localFundingPubkey: hex(pub(45)),
				remoteFundingPubkey: hex(pub(46)),
				localFundingKeyIndex: 11
			};
			const adopted = {
				candidate: {
					funding: ref,
					localCommitment: 'c0',
					remoteCommitment: 'c1',
					localRecovery: recovery('02' + '01'.repeat(32)),
					remoteRecovery: recovery('03' + '02'.repeat(32))
				}
			} as unknown as Parameters<typeof enrolledParent>[0]['adopted'];
			expect(enrolledParent({ ...origin, adopted })).to.deep.equal({
				minimumDepth: 2,
				fundingProofs: Buffer.from('the bundle'),
				funding: ref,
				exits,
				commitments: { local: 'c0', remote: 'c1' },
				holders: {
					local: {
						point: '02' + '01'.repeat(32),
						localBalanceMsat: '7000',
						remoteBalanceMsat: '3000'
					},
					remote: {
						point: '03' + '02'.repeat(32),
						localBalanceMsat: '7000',
						remoteBalanceMsat: '3000'
					}
				}
			});
		});

		it("the final digest: the engine's formula over the part, and another with each input the review names", async () => {
			// A module T3a adds, read here so the file loads on its base.
			const { conversionFinalDigest } =
				await import('../src/lightning-conversion-exits');
			for (const toAsset of revocable() ? [true, false] : [true]) {
				const e = await exited({ toAsset, attempt: toAsset ? 0xa3 : 0xa4 });
				const part = readConversionFinal(partOf(e.w.initiator, e, 'final')!);
				const input = {
					layoutDigest: e.f.layoutDigest,
					targetType: e.w.terms.targetType,
					transaction: unbytes(part.transaction),
					...(toAsset && { root: Buffer.from(part.root!, 'hex') }),
					authorizations: part.authorizations!.map((a) =>
						Buffer.from(a, 'hex')
					) as [Buffer, Buffer],
					proofDigest: Buffer.from(part.proofDigest, 'hex')
				};
				const digest = conversionFinalDigest(input);
				expect(digest).to.deep.equal(finalDigestOf(e.w, e.f));
				for (const other of [
					{ ...input, targetType: hex(Buffer.from(input.targetType)) },
					{ ...input, root: toAsset ? Buffer.alloc(32) : e.w.parent.root },
					{
						...input,
						authorizations: [input.authorizations[0], input.authorizations[0]]
					}
				])
					expect(
						conversionFinalDigest(other as typeof input)
					).not.to.deep.equal(digest);
			}
		});
	});

	describe("CR1: the to-asset taker's carrier in T1b's keep", () => {
		/** The quote's rate: 100 sats a unit. */
		const HUNDRED: rfq.FixedPoint = { coefficient: 1_000_000n, scale: 0 };
		const ROOT = Buffer.alloc(32, 0x77);
		const NOTHING = CONVERSION_TERMS_TEXTS.nothing;
		const refusalOf = (run: () => unknown): string | undefined => {
			try {
				run();
			} catch (error) {
				return (error as Error).message.replace(/^ERR_[A-Z_]+: /, '');
			}
			return undefined;
		};
		/** The terms the taker of `takerRole` builds over `f`, as its start would. */
		const termsOver = (
			takerRole: 'opener' | 'acceptor',
			f: IAssetConversionParentFacts,
			rate: rfq.FixedPoint = HUNDRED,
			feeratePerKw = 253
		): ReturnType<typeof conversionTermsOf> =>
			conversionTermsOf(
				termsContext({
					isOpener: takerRole === 'opener',
					direction: 'to-asset'
				}),
				f,
				storedQuote('peer', { rate, feeratePerKw })
			);

		it("T1b's terms at 253, 1,000 and 2,500 sat/kw over capacities from 20,000 to 200,000 sats, each opening role taking: the taker keeps its carrier, and updateRequest accepts both commitments at both hosts", async function () {
			if (!revocable()) return this.skip();
			const coin = await mintedCoin();
			const bundle = encodeFundingEvidence('ab'.repeat(32), [
				proof.decodeFile(coin.file)
			]);
			const fundingScript = scripts().createTaprootFundingScript(
				pub(63),
				pub(64),
				undefined,
				ROOT
			).p2trOutput;
			let floored = 0;
			for (const F of [253, 1_000, 2_500])
				for (const capacity of [
					20_000n,
					40_000n,
					63_000n,
					64_000n,
					94_000n,
					95_000n,
					150_000n,
					186_000n,
					200_000n
				])
					for (const takerRole of ['opener', 'acceptor'] as const) {
						const row = `${F} sat/kw, ${capacity} sats, the taker the ${takerRole}`;
						const giverRole = takerRole === 'opener' ? 'acceptor' : 'opener';
						const f = parentFacts({
							commitmentFeeratePerKw: F,
							parentValueSats: String(capacity),
							balanceMsat: {
								[takerRole]: String(((capacity * 900n) / 1000n) * 1000n),
								[giverRole]: String(
									capacity * 1000n - ((capacity * 900n) / 1000n) * 1000n
								)
							} as { opener: string; acceptor: string }
						});
						const floor = payoutFloorSats(Math.ceil(F / 250), true);
						const keep = conversionKeepMsat(
							takerRole === 'opener',
							capacity,
							f,
							true
						);
						// The carrier's part of the keep: the room for ten asset
						// payments, on top of the payout floor where the floor
						// is above the plain reserve (TF2).
						let plain = capacity / 100n;
						if (plain < 546n) plain = 546n;
						if (plain < 354n) plain = 354n;
						const over = BigInt(floor) > plain ? BigInt(floor) - plain : 0n;
						expect(
							keep - conversionKeepMsat(takerRole === 'opener', capacity, f),
							row
						).to.equal(1000n * (10n * 355n + over));
						if (over > 0n) floored++;
						let terms: ReturnType<typeof conversionTermsOf>;
						try {
							terms = termsOver(takerRole, f);
						} catch (error) {
							// Refused before any host could be asked to sign it.
							expect(
								refusalOf(() => {
									throw error;
								}),
								row
							).to.equal(NOTHING);
							continue;
						}
						const balance = {
							opener: BigInt(terms.firstCommitment.balanceMsat.opener),
							acceptor: BigInt(terms.firstCommitment.balanceMsat.acceptor)
						};
						expect(balance[takerRole] >= keep, row).to.equal(true);
						const carrier = (role: 'opener' | 'acceptor'): number =>
							Number(balance[role] / 1000n) -
							(role === 'opener' ? openerCostSats(F) : 0);
						expect(carrier(takerRole) >= floor, row).to.equal(true);
						const units = terms.firstCommitment.units![0];
						const funding = new Transaction();
						funding.version = 2;
						funding.addInput(Buffer.alloc(32, 1), 0);
						funding.addOutput(fundingScript, Number(capacity));
						const roleOf = (i: number): 'opener' | 'acceptor' =>
							i === 0 ? 'opener' : 'acceptor';
						const requests = (me: number, taker = carrier(takerRole)): void => {
							const value = (role: 'opener' | 'acceptor'): number =>
								role === takerRole ? taker : carrier(role);
							const holder = (h: number): ReturnType<typeof holderView> =>
								holderView({
									me,
									holder: h,
									n: 7,
									funding,
									index: 0,
									values: [value(roleOf(h)), value(roleOf(1 - h))],
									balances: {
										local: balance[roleOf(me)],
										remote: balance[roleOf(1 - me)]
									}
								});
							const ledger: UpdateLedger = {
								balances: [
									{
										id: units.assetId,
										local: units[roleOf(me)],
										peer: units[roleOf(1 - me)]
									}
								],
								htlcs: [],
								next: { local: '0', peer: '0' }
							};
							const round: UpdateRound = {
								walletGeneration: 5,
								channelId: CHANNEL,
								stateNumber: 7n,
								digest: Buffer.alloc(32, 5),
								localIsInitiator: me === 0,
								changes: [],
								terms: {
									localBasepoints: base(me),
									remoteBasepoints: base(1 - me),
									commitmentFeeratePerKw: F,
									localToSelfDelay: 12,
									remoteToSelfDelay: 12,
									localDustLimitSatoshis: 354,
									remoteDustLimitSatoshis: 354
								},
								members: [
									{
										outpoint: funding.getId() + ':0',
										funding: {
											fundingTxHex: funding.toHex(),
											fundingOutputIndex: 0,
											localFundingPubkey: hex(pub(63 + me)),
											remoteFundingPubkey: hex(pub(64 - me)),
											localFundingKeyIndex: 9
										},
										fundingRoot: ROOT,
										fundingProofs: bundle,
										local: holder(me),
										remote: holder(1 - me)
									}
								]
							};
							const inventory = {
								keys: [
									hex(pub(81 + me).subarray(1)),
									hex(pub(82 - me).subarray(1))
								],
								payouts: [
									hex(normalized(pub(83 + me))),
									hex(normalized(pub(84 - me)))
								]
							} as unknown as FundingInventory;
							for (const side of ['local', 'remote'] as const)
								updateRequest(round, round.members[0], side, inventory, ledger);
						};
						for (const me of [0, 1]) {
							expect(() => requests(me), `${row}, host ${me}`).not.to.throw();
							// The rule is live: a carrier a sat below the floor is refused.
							expect(
								() => requests(me, floor - 1),
								`${row}, host ${me}`
							).to.throw(
								'Asset output cannot pay the agreed recovery fee and dust'
							);
						}
					}
			// The payout floor raised the reserve in rows of every feerate: 30
			// of the 54.
			expect(floored).to.be.greaterThan(6);
		});

		it("the giver, which holds no unit on the candidate, keeps its plain reserve, but is refused where the taker's first payment would leave its output short of the units' recovery (TF2)", () => {
			// 2,000,000 sats at 1,000,000 sat/kw: the acceptor giver keeps
			// 20,000 sats, a carrier would need 612,330; the opener taker buys
			// one unit of 10,000 sats above its own keep, the room for ten
			// payments and the fee with one HTLC included, and the fee.
			const f = parentFacts({
				commitmentFeeratePerKw: 1_000_000,
				parentValueSats: '2000000',
				balanceMsat: { opener: '1767299000', acceptor: '232701000' }
			});
			// The keep grew by 175,550 sats: the room (3,550) and one HTLC's
			// weight at 1,000,000 sat/kw (172,000).
			expect(conversionKeepMsat(true, 2_000_000n, f, true)).to.equal(
				1_756_540_000n
			);
			const rate = { coefficient: 10_000n, scale: 0 };
			expect(
				mostUnitsWithin(
					1_767_299_000n -
						conversionKeepMsat(true, 2_000_000n, f, true) -
						1000n * conversionFeeSats(253),
					rate
				)
			).to.equal(1n);
			// The giver would land at 243,460 sats, past its plain keep and
			// far under the floor once a carrier brings it units.
			const giver = 232_701_000n + 10_000_000n + 1000n * conversionFeeSats(253);
			expect(giver).to.equal(243_460_000n);
			expect(giver >= conversionKeepMsat(false, 2_000_000n, f)).to.equal(true);
			expect(giver + 355_000n < 612_330_000n).to.equal(true);
			expect(refusalOf(() => termsOver('opener', f, rate))).to.equal(
				CONVERSION_TERMS_TEXTS.reserve
			);
		});

		it("B3's old world at 1,000,000 sat/kw has nothing to trade: the taker's carrier there is 612,330 sats", () => {
			expect(payoutFloorSats(Math.ceil(1_000_000 / 250), true)).to.equal(
				612_330
			);
			expect(
				refusalOf(() =>
					termsOver(
						'acceptor',
						parentFacts({
							commitmentFeeratePerKw: 1_000_000,
							balanceMsat: { opener: '0', acceptor: '1000000000' }
						}),
						{ coefficient: 166n, scale: 0 }
					)
				)
			).to.equal(NOTHING);
		});

		it("at the keep-plus-fee boundary the builder and quoteConversion's pre-ask both pass, and one msat below both refuse before any rate decides", async () => {
			// 40,000 sats at 253 sat/kw: the plain reserve is 546 sats, the
			// carrier 636, the room for ten payments 3,550 and the opener's fee
			// with one HTLC 948, so it keeps 5,134,000 msat (TF2); the fee at
			// 4 sat/vB is 3,000 sats.
			const f = parentFacts({ parentValueSats: '40000' });
			const keep = conversionKeepMsat(true, 40_000n, f, true);
			expect(keep).to.equal(5_134_000n);
			expect(conversionKeepMsat(true, 40_000n, f)).to.equal(1_494_000n);
			const boundary = keep + 1000n * conversionFeeSats(1_000);
			expect(boundary).to.equal(8_134_000n);
			// A rate whose unit is worth under a msat, so only the keep and the fee decide.
			const cheap = { coefficient: 10n ** 14n, scale: 0 };
			const build = (taker: bigint): string | undefined =>
				refusalOf(() =>
					termsOver(
						'opener',
						parentFacts({
							parentValueSats: '40000',
							balanceMsat: {
								opener: String(taker),
								acceptor: String(40_000_000n - taker)
							}
						}),
						cheap,
						1_000
					)
				);
			expect(build(boundary)).to.equal(undefined);
			expect(build(boundary - 1n)).to.equal(NOTHING);
			const undo = withAssetEngine();
			const started: Started[] = [];
			try {
				const preAsk = async (
					local: bigint
				): Promise<{ result: string; asked: number }> => {
					const made = startedService();
					started.push(made);
					const payments = innards(made.service)
						.payments as unknown as AssetPayments;
					const host = new DualConversionHost(made.store, {
						feerateMarginPerKw: 250
					});
					host.link({
						quotes: payments.quotes,
						node: () => made.node as unknown as IAssetNode,
						now: () => made.clock.now
					});
					await host.attach(made.wallet);
					Object.assign(
						(made.service as unknown as { options: Record<string, unknown> })
							.options,
						{ conversions: host }
					);
					const rows: Partial<ConversionChannelInfo>[] = [
						{
							channelId: Buffer.from(CHANNEL, 'hex'),
							peerPubkey: KEY.toString('hex'),
							state: native.channel.ChannelState.NORMAL,
							fundingSatoshis: 40_000n,
							localBalanceMsat: local,
							remoteBalanceMsat: 40_000_000n - local,
							isOpener: true,
							feeratePerKw: 253,
							htlcCount: 0,
							fundingTxid: TXID,
							fundingOutputIndex: 1
						}
					];
					const fake = made.node as unknown as Record<string, unknown>;
					fake.listChannels = (): unknown[] => rows;
					fake.getAuxiliaryChannelInfo = (): undefined => undefined;
					const asked = quotingPeer(made, undefined, undefined, () => ({
						rate: NOMINAL,
						fill: 2_000_000n
					}));
					const result = await outcome(() =>
						made.service.quoteConversion({
							channelId: Buffer.from(CHANNEL, 'hex'),
							asset: ASSET,
							feeRate: 4
						})
					);
					return { result, asked: asked.length };
				};
				// At the boundary the ask is made; what a unit is worth decides after it.
				expect((await preAsk(boundary)).asked).to.equal(1);
				expect(await preAsk(boundary - 1n)).to.deep.equal({
					result: refused(NOTHING),
					asked: 0
				});
			} finally {
				for (const made of started) made.service.close();
				undo();
			}
		});
	});

	describe("E5, its T3a half: the engine's own hostViews (0.47.0 and 0.47.1)", () => {
		/** A final taproot channel type, which the engine's plain builder runs. */
		const FINAL_TYPE = '0100000000000000000000';
		const named = (surface: string): boolean =>
			(
				native.channel as {
					AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
				}
			).AUXILIARY_CHANNELS_API?.surfaces.includes(surface) === true;
		/** The engine's channel id of two revocation basepoints (`deriveV2ChannelId`). */
		const channelIdOf = (a: Buffer, b: Buffer): string =>
			hex(sha(Buffer.concat(Buffer.compare(a, b) <= 0 ? [a, b] : [b, a])));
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
		/**
		 * The fake round of section 10: `Object.create` of the engine's round,
		 * its field initializers not run, so `evidence` is set by hand, with
		 * the fields `hostViews` reads; its views as the engine builds them.
		 */
		const engineViews = (
			engine: NonNullable<ReturnType<typeof internals>>,
			e: Exited,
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
		): IAssetConversionHostExitViews => {
			const { w, f } = e;
			const t = w.terms;
			const mine = s.ctx.isOpener ? 'opener' : 'acceptor';
			const theirs = s.ctx.isOpener ? 'acceptor' : 'opener';
			const r = Object.create(engine.round!.ConversionSignatureRound.prototype);
			const candidate = Transaction.fromBuffer(f.funding.transaction);
			Object.assign(r, {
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
						fundingOutputIndex: f.description.outputs.findIndex(
							(x) => x.kind === 'funding'
						),
						localFundingPubkey: hex(w.candidateKeys[mine]),
						remoteFundingPubkey: hex(w.candidateKeys[theirs]),
						localFundingKeyIndex: 9
					}
				},
				candidateTerms: {
					...o.session.terms!,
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
					layout: {
						feeratePerKw: t.fees.feeratePerKw,
						movements: f.description.movements,
						outputs: f.description.outputs
					},
					verified: {
						finalDigest: finalDigestOf(w, f),
						layoutDigest: Buffer.from(f.layoutDigest),
						...(w.toAsset && { fundingRoot: f.funding.fundingRoot })
					}
				}
			});
			return (r as { hostViews(): IAssetConversionHostExitViews }).hostViews();
		};
		/** Both hosts sign and verify over `views`, each its own. */
		const exitsOver = async (
			e: Exited,
			views: Map<WorldSide, IAssetConversionHostExitViews>
		): Promise<IAssetConversionExitEvidence[]> => {
			const shares: [Buffer, Buffer] = [
				await sign(e, e.w.initiator, views.get(e.w.initiator)!),
				await sign(e, e.w.acceptor, views.get(e.w.acceptor)!)
			];
			return Promise.all(
				sidesOf(e.w).map((s) =>
					s.host.verifyConversionExits(ctxOf(s), views.get(s)!, shares)
				)
			);
		};

		it("to an asset: the plain parent built by the engine's own commitment builder, and both hosts sign and verify over the round's own views", async function () {
			const engine = internals();
			if (!engine?.round || !named('assetConversion:v1') || !revocable())
				return this.skip();
			const e = await exited({ toAsset: true });
			const { w } = e;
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
				const recovery = (
					holder: 'local' | 'remote'
				): Record<string, unknown> & {
					point: string;
				} => ({
					point: hex(point(holder)),
					localBalanceMsat: String(balances.localBalanceMsat),
					remoteBalanceMsat: String(balances.remoteBalanceMsat),
					feeratePerKw: 253,
					htlcs: []
				});
				const v = engineViews(engine, e, s, {
					opening,
					session: { terms },
					parentBranch: {
						type: 'plain',
						channelType: FINAL_TYPE,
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
				expect(v.parent.type).to.equal('plain');
				expect(v.candidate.type).to.equal('asset');
				expect(v).not.to.have.property('withdrawals');
				views.set(s, v);
			}
			const [a, b] = await exitsOver(e, views);
			expect(a.parent).to.equal(null);
			expect(a.candidate!.local).to.deep.equal(b.candidate!.remote);
			expect(a.candidate!.remote).to.deep.equal(b.candidate!.local);
		});

		it("to bitcoin at state 0: the asset parent the store's openingAssetBranch reads from the world's opening, and both hosts sign and verify over the round's own views", async function () {
			const engine = internals();
			if (!engine?.round || !named('assetConversion:v1') || !revocable())
				return this.skip();
			// The plain candidate's type is a final taproot type, which its builder checks.
			const e = await exited({
				toAsset: false,
				facts: { targetType: FINAL_TYPE }
			});
			const { w } = e;
			const opened = await openedChannel();
			const tx = Transaction.fromBuffer(
				proof.encodeTx(opened.result.transaction)
			);
			const inputs = opened.request.inputs;
			const outputs = [...opened.request.outputs].sort((x, y) =>
				x.serialId < y.serialId ? -1 : 1
			);
			const capacity = tx.outs[0].value;
			const net = (owner: 'initiator' | 'acceptor'): number =>
				inputs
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
			const views = new Map<WorldSide, IAssetConversionHostExitViews>();
			for (const s of sidesOf(w)) {
				const me = s.ctx.isOpener ? 0 : 1;
				const keys: [Buffer, Buffer] = [pub(41 + me), pub(42 - me)];
				const terms = sessionTerms(me, keys);
				const contributions = [initiator, capacity - initiator];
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
					minimumDepth: 3,
					localContributionSats: contributions[me],
					remoteContributionSats: contributions[1 - me],
					inputs: tx.ins.map((input) => {
						const source = inputs.find(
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
				const evidence = {
					fundingRoot: hex(opened.result.fundingRoot),
					layoutDigest: '00'.repeat(32),
					finalDigest: '00'.repeat(32),
					fundingProofs: '00',
					local: opened.exits[me],
					remote: opened.exits[1 - me]
				};
				const parentBranch = engine.round!.openingAssetBranch({
					candidate,
					nonces: {
						session: { terms, assetEvidence: evidence, channelKeyIndex: 1 },
						signing: { exit: '00' }
					},
					nonceKey: Buffer.alloc(32)
				}) as Parameters<typeof engineViews>[3]['parentBranch'];
				const v = engineViews(engine, e, s, {
					opening: candidate,
					session: { terms, assetEvidence: evidence },
					openingRoot: Buffer.from(opened.result.fundingRoot),
					parentBranch
				});
				expect(v.parent.type).to.equal('asset');
				expect(v.candidate.type).to.equal('plain');
				// Both sides' units move to the buyer's withdrawal.
				expect(v.withdrawals).to.have.length(2);
				expect(v.withdrawals!.map((x) => x.from).sort()).to.deep.equal([
					'acceptor',
					'initiator'
				]);
				views.set(s, v);
			}
			const evidence = await exitsOver(e, views);
			for (const [i, s] of sidesOf(w).entries()) {
				const me = s.ctx.isOpener ? 0 : 1;
				expect(evidence[i]).to.deep.equal({
					parent: {
						local: publicExit(opened.exits[me]),
						remote: publicExit(opened.exits[1 - me])
					},
					candidate: null
				});
			}
		});
	});
});
