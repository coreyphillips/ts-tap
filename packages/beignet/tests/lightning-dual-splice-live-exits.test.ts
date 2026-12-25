import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { tapchannelmsg } from '../../../src';
import { pub } from '../../../tests/unit/dual_funding_fixtures';
import { hex, unbytes, unhex } from '../src/lightning-dual-funding-data';
import type { AssetOpenPair } from '../src/lightning-engine';
import type { FinalOpeningFunding } from '../src/lightning-dual-funding';
import {
	loadWalletSpliceExits,
	type WalletSpliceAuxiliaryExits,
	type WalletSpliceExactCommitments,
	type WalletSpliceExitReceipt,
	type WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import type { WalletSpliceContext } from '../src/lightning-dual-splice';
import type { SelectWalletSplice } from '../src/lightning-dual-splice-proposal';
import {
	readSpliceRecord,
	spliceEvidence,
	spliceKey,
	spliceNamespace,
	spliceReceiptBytes
} from '../src/lightning-dual-splice-store';
import { loadWalletUpdateReceipt } from '../src/lightning-dual-update';
import type { UpdateHolder } from '../src/lightning-dual-update-types';
import { fundingPrivateKey } from './lightning-dual-splice-test-keys';
import { padRetainedReceipt } from './lightning-dual-splice-fixture';
import { bp, point } from './lightning-dual-update-fixture';
import {
	htlcSigner,
	openUpdateWorld,
	runRound,
	type UpdateWorld
} from './lightning-dual-update-world';
import {
	engineChannel,
	spliceRecoveryEngine,
	type SpliceRecoveryEngine
} from './lightning-splice-recovery-engine';

const pair = <T>(v: T[]): AssetOpenPair<T> => [v[0], v[1]];
const copyJson = <V>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
/** The engine's text for a receipt whose balance output is not its rebuilt commitment's. */
const BALANCE_OUTPUT =
	'Asset recovery balance output differs from the reconstructed commitment';
const ids: [number, number] = [41, 42],
	newIds = [45, 46];
const holders = ['local', 'remote'] as const;
interface LiveEmptySide {
	world: UpdateWorld;
	ctx: WalletSpliceContext[];
	views: WalletSpliceExitViews[];
	exits: readonly WalletSpliceAuxiliaryExits[];
	exact: WalletSpliceExactCommitments[];
	receipts: readonly WalletSpliceExitReceipt[];
	channels: ReturnType<typeof engineChannel>[];
}

/**
 * A live splice at state 1 of FX's one-issuance opening through the update
 * world: state 1 secured with no HTLC (a fee change), each balance 25000
 * sats so the two make the funding output, then the original acceptor
 * starts the splice, in which device `empty` withdraws all its units and
 * 1250 sats. The candidate's views are the engine's own at state 1, from
 * the builder its splice round gives the host its views by; the parent's
 * are the secured round's, both sides holding units. Both devices sign,
 * verify and retain their four commitments.
 */
async function liveEmptySide(
	engine: SpliceRecoveryEngine,
	empty: 0 | 1,
	tag: number
): Promise<LiveEmptySide> {
	const units = [410n, 250n],
		debit = 1250n;
	// The original acceptor, device 1, starts the splice.
	const emptyRole = empty === 1 ? 'initiator' : 'acceptor';
	const world = await openUpdateWorld(
		false,
		4,
		{},
		{
			single: true,
			selectSplice:
				(opened): SelectWalletSplice =>
				async (c): ReturnType<SelectWalletSplice> =>
					c.role === emptyRole
						? {
								assets: [{ assetId: opened.idA, delta: -units[empty] }],
								relativeSatoshis: -debit,
								maximumFeeSats: 250n
							}
						: { assets: [], relativeSatoshis: 0n, maximumFeeSats: 250n }
		}
	);
	const { opened, devices: ds, wallets, outpoint } = world;
	const digest = Buffer.alloc(32, tag);
	const rounds = await runRound(world, {
		state: 1,
		digest,
		changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
		htlcs: () => [],
		payoutValue: 25000
	});
	const parent = {
		walletGeneration: 4 as const,
		oldOutpoint: ds[0].query.oldOutpoint,
		stateNumber: 1n,
		priorDigest: Buffer.from(digest)
	};
	const ctx = ds.map((d, i): WalletSpliceContext => ({
		...d.query,
		...parent,
		isInitiator: i === 1,
		attempt: Buffer.alloc(32, tag + 1),
		currentParent: (): typeof parent => parent
	}));
	const both = async <T>(
		fn: (i: number) => Promise<T>
	): Promise<AssetOpenPair<T>> => pair(await Promise.all([0, 1].map(fn)));
	const inSpliceOrder = <T>(s: AssetOpenPair<T>): AssetOpenPair<T> => [
		s[1],
		s[0]
	];
	const raw = inSpliceOrder(
		await both((i) => wallets[i].proposeSplice(ctx[i]))
	);
	const layout = Buffer.alloc(32, tag + 2),
		finalDigest = Buffer.alloc(32, tag + 3);
	const bitcoin = {
		fundingKeys: inSpliceOrder(pair(newIds.map(pub))),
		lockTime: 0,
		minimumDepth: 2,
		maxAcceptedHtlcs: pair([8, 8])
	};
	const plans = await both((i) =>
		wallets[i].prepareSplice(ctx[i], raw, bitcoin, layout)
	);
	const consent = inSpliceOrder(await both((i) => plans[i].consent()));
	const auth = inSpliceOrder(await both((i) => plans[i].authorize(consent)));
	const funded = await both((i) => plans[i].finalize(consent, auth));
	const next = Transaction.fromBuffer(funded[0].transaction);
	// The host's own funding index of the candidate.
	const index = readSpliceRecord<FinalOpeningFunding>(
		ds[0].store,
		spliceKey(ctx[0].attempt) + 'final'
	).fundingIndex;
	const channels = [0, 1].map((i) => engineChannel(engine, opened, i, ids));
	const sats = (i: number): bigint => 25000n - (i === empty ? debit : 0n);
	const views = rounds.map((r, i): WalletSpliceExitViews => {
		const ref = {
			fundingTxHex: next.toHex(),
			fundingOutputIndex: index,
			localFundingKeyIndex: 2,
			localFundingPubkey: hex(pub(newIds[i])),
			remoteFundingPubkey: hex(pub(newIds[1 - i]))
		};
		const balances = {
			localBalanceMsat: sats(i) * 1000n,
			remoteBalanceMsat: sats(1 - i) * 1000n
		};
		const engineView = (holder: 'local' | 'remote'): UpdateHolder => {
			const at = point(holder === 'local' ? i : 1 - i, 1);
			const v = engine.buildAssetSpliceCommitment(
				channels[i].opening,
				channels[i].terms,
				holder,
				at,
				1n,
				balances,
				[],
				ref,
				Buffer.from(opened.result.fundingRoot),
				{ fundingRoot: Buffer.from(funded[i].fundingRoot) }
			);
			return {
				tx: v.tx,
				outputMap: v.outputMap,
				keys: v.keys as UpdateHolder['keys'],
				toSelfDelay: v.toSelfDelay,
				point: at,
				...balances,
				htlcs: [],
				htlcOutputs: []
			};
		};
		return {
			parent: r.members[0],
			candidate: {
				funding: ref,
				fundingRoot: funded[i].fundingRoot,
				local: engineView('local'),
				remote: engineView('remote')
			},
			finalDigest,
			layoutDigest: layout,
			terms: r.terms,
			originalInitiator: !i,
			// The engine's payment basepoints, in splice order.
			paymentBasepoints: [bp(1).paymentBasepoint, bp(0).paymentBasepoint],
			fundingFeeratePerkw: 250
		};
	});
	const joints = inSpliceOrder(
		await both((i) => wallets[i].signSpliceExits(ctx[i], views[i]))
	);
	const children = inSpliceOrder(
		await both((i) =>
			wallets[i].signSpliceExitHtlcs(
				ctx[i],
				views[i],
				joints,
				htlcSigner(i, next.getId() + ':' + index)
			)
		)
	);
	const exits = await both((i) =>
		wallets[i].verifySpliceExits(ctx[i], views[i], joints, children)
	);
	const exact = ds.map((d, i): WalletSpliceExactCommitments => {
		const prior = loadWalletUpdateReceipt(
			d.store,
			ctx[i].channelId,
			hex(digest),
			'1',
			outpoint
		);
		const signed = (side: 'local' | 'remote'): Transaction => {
			const t = Transaction.fromHex(views[i].candidate[side].tx.toHex()),
				c = tapchannelmsg.decodeCommitment(
					unhex(exits[i].candidate[side].proofs)
				);
			t.outs = (c.localAssets[0] ?? c.remoteAssets[0]).proof.anchorTx.txOut.map(
				(o) => ({ value: Number(o.value), script: Buffer.from(o.pkScript) })
			);
			if (side === 'local')
				t.setWitness(0, [
					Buffer.from(
						ecc.signSchnorr(
							t.hashForWitnessV1(
								0,
								[next.outs[index].script],
								[next.outs[index].value],
								0
							),
							fundingPrivateKey(newIds, funded[0].fundingRoot)
						)
					)
				]);
			return t;
		};
		return {
			parent: {
				local: Transaction.fromHex(prior.localCommitment),
				remote: Transaction.fromHex(prior.remoteCommitment)
			},
			candidate: { local: signed('local'), remote: signed('remote') }
		};
	});
	const receipts = await both((i) =>
		wallets[i].retainSpliceExits(ctx[i], views[i], exact[i])
	);
	return { world, ctx, views, exits, exact, receipts, channels };
}

describe('a live splice receipt names the balance output of a holder without units (#211)', function () {
	this.timeout(120000);
	for (const [n, c] of (
		[
			{ name: 'the splice initiator, the original acceptor', empty: 1 },
			{ name: 'the splice acceptor, the original opener', empty: 0 }
		] as const
	).entries())
		it(
			"each recovery names the device's own balance output from the map, the engine accepting it, when the side without units is " +
				c.name,
			async function () {
				if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
				// An engine with asset splices has the check: a module the deep
				// requires no longer find fails the pin here, never skips it.
				const engine = spliceRecoveryEngine();
				assert.ok(engine, "The engine's splice recovery check did not load");
				const w = await liveEmptySide(engine, c.empty, 0xa1 + 8 * n);
				try {
					for (let i = 0; i < 2; i++) {
						const receipt = w.receipts[i],
							v = w.views[i].candidate;
						// The stored row is the codec's bytes of the receipt (#245).
						const row = spliceEvidence(
							w.world.devices[i].store,
							spliceKey(w.ctx[i].attempt) + 'exits'
						);
						assert.ok(row && unbytes(row).equals(spliceReceiptBytes(receipt)));
						const recovery = (
							h: 'local' | 'remote'
						): 'localRecovery' | 'remoteRecovery' =>
							h === 'local' ? 'localRecovery' : 'remoteRecovery';
						// This device's own balance output on each holder's commitment:
						// its to_local on its own, its to_remote on its peer's.
						const own = {
							local: v.local.outputMap.toLocal,
							remote: v.remote.outputMap.toRemote
						};
						for (const h of holders) {
							// The side without units holds none on either holder's
							// commitment: the holder's own units are its proofs' local.
							const owner = h === 'local' ? i : 1 - i;
							const proofs = tapchannelmsg.decodeCommitment(
								unhex(w.exits[i].candidate[h].proofs)
							);
							assert.equal(
								(owner === c.empty ? proofs.localAssets : proofs.remoteAssets)
									.length,
								0
							);
							assert.notEqual(own[h], undefined, 'device ' + i + ' ' + h);
							assert.equal(
								receipt.candidate[recovery(h)].ownedOutputIndex,
								own[h],
								'device ' + i + ' ' + h
							);
						}
						// The parent, both sides holding units, at the secured round's map.
						assert.equal(receipt.parent.localRecovery.ownedOutputIndex, 0);
						assert.equal(receipt.parent.remoteRecovery.ownedOutputIndex, 1);
						// The engine's own check of each holder, at state 1, accepts it.
						const { opening, terms } = w.channels[i];
						const root = hex(w.world.opened.result.fundingRoot);
						for (const h of holders)
							engine.spliceRecoveryView(
								opening,
								terms,
								root,
								copyJson(receipt.candidate),
								h,
								'1'
							);
						if (i !== c.empty) continue;
						// On the side without units it refuses the old rule's null.
						for (const h of holders) {
							const other = copyJson(receipt.candidate);
							other[recovery(h)] = {
								...other[recovery(h)],
								ownedOutputIndex: null
							};
							assert.throws(
								() =>
									engine.spliceRecoveryView(
										opening,
										terms,
										root,
										other,
										h,
										'1'
									),
								{ message: BALANCE_OUTPUT },
								'device ' + i + ' ' + h + ' old rule'
							);
						}
					}
				} finally {
					for (const wallet of w.world.wallets) wallet.close();
				}
			}
		);
	it("a holder's units stay all at its balance output: views bound again with the parent's balance outputs swapped are refused with the units text, before any release", async function () {
		if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
		// An engine with asset splices has the check: a module the deep
		// requires no longer find fails the pin here, never skips it.
		const engine = spliceRecoveryEngine();
		assert.ok(engine, "The engine's splice recovery check did not load");
		const w = await liveEmptySide(engine, 1, 0xc1);
		try {
			const i = 0,
				store = w.world.devices[i].store;
			// The views' binding gone, as a corrupted store would lose it.
			store.transaction((tx) =>
				tx.remove(
					spliceNamespace + spliceKey(w.ctx[i].attempt) + 'live-exit-binding'
				)
			);
			const parent = w.views[i].parent;
			const swapped: WalletSpliceExitViews = {
				...w.views[i],
				parent: {
					...parent,
					local: {
						...parent.local,
						outputMap: { ...parent.local.outputMap, toLocal: 1, toRemote: 0 }
					}
				}
			};
			await assert.rejects(
				w.world.wallets[i].retainSpliceExits(w.ctx[i], swapped, w.exact[i]),
				{ message: 'Unmatched updated payout coordinates' }
			);
			assert.deepEqual(
				loadWalletSpliceExits(
					store,
					w.ctx[i].channelId,
					hex(w.views[i].finalDigest)
				),
				w.receipts[i]
			);
		} finally {
			for (const wallet of w.world.wallets) wallet.close();
		}
	});
});

describe('a live splice receipt past the one-object bound (#245)', function () {
	this.timeout(120000);
	it("the next round's inventory reads a retained receipt padded past 4 MiB in a field no inventory reader decodes, and the round secures", async function () {
		if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
		const engine = spliceRecoveryEngine();
		assert.ok(engine, "The engine's splice recovery check did not load");
		const w = await liveEmptySide(engine, 1, 0xd1);
		try {
			const { devices: ds, outpoint } = w.world;
			const rows = ds.map((d, i) =>
				padRetainedReceipt(d.store, w.ctx[i].attempt, w.receipts[i])
			);
			// State 2 over the opening: the splice keeps no Bitcoin witnesses
			// yet, so the round covers the root alone, its inventory reading
			// every receipt of the channel.
			const digest = Buffer.alloc(32, 0xd5);
			await runRound(w.world, {
				state: 2,
				digest,
				priorDigest: Buffer.alloc(32, 0xd1),
				changes: () => [{ kind: 'fee', feeratePerKw: 250 }],
				htlcs: () => [],
				payoutValue: 25000
			});
			for (const [i, d] of ds.entries()) {
				const secured = loadWalletUpdateReceipt(
					d.store,
					w.ctx[i].channelId,
					hex(digest),
					'2',
					outpoint
				);
				assert.equal(typeof secured.localCommitment, 'string');
				assert.equal(
					d.store.transaction((tx) =>
						tx.get(spliceNamespace + spliceKey(w.ctx[i].attempt) + 'exits')
					),
					rows[i]
				);
			}
		} finally {
			for (const wallet of w.world.wallets) wallet.close();
		}
	});
});
