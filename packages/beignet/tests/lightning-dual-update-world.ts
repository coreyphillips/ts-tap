import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { encoding, proof, tapchannelmsg, type lightning } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	fundingFiles,
	hex,
	normalized,
	unbytes,
	stored,
	unpack,
	pack,
	type DualFundingPolicy
} from '../src/lightning-dual-funding-data';
import { delayedAssetPayout } from '../src/lightning-dual-revocation';
import { openingScripts, type AssetOpenPair } from '../src/lightning-engine';
import {
	loadWalletPeerUpdateReceipt,
	loadWalletUpdateReceipt
} from '../src/lightning-dual-update';
import { updateKey } from '../src/lightning-dual-update-state';
import type { AssetLightningWallet } from '../src/lightning-service';
import type {
	UpdateRound,
	UpdateHtlc,
	UpdateChange,
	MemberEvidence
} from '../src/lightning-dual-update-types';
import {
	bp,
	base,
	point,
	view,
	PeerTransaction
} from './lightning-dual-update-fixture';
import { openingFixture } from './lightning-dual-splice-fixture';
import {
	recoverCurrentHtlc,
	type HtlcWorldCallback
} from './lightning-dual-htlc-recovery-fixture';
import {
	readSpliceRecord,
	spliceKey,
	spliceEvidence
} from '../src/lightning-dual-splice-store';
import {
	loadWalletSpliceExits,
	type WalletSpliceExitViews
} from '../src/lightning-dual-splice-exits';
import type { SelectWalletSplice } from '../src/lightning-dual-splice-proposal';
import {
	fundingInternal,
	fundingPrivateKey
} from './lightning-dual-splice-test-keys';

const pair = <T>(v: T[]): AssetOpenPair<T> => [v[0], v[1]];
const ids = [41, 42],
	preA = secret(81),
	preB = secret(82);
const keysOf = (
	holder: number
): ReturnType<typeof native.channel.deriveCommitmentKeys> =>
	native.channel.deriveCommitmentKeys(
		bp(0),
		bp(1),
		point(holder, 0),
		holder === 0
	);
const trees = (holder: number) => {
	const k = keysOf(holder);
	const t = openingScripts();
	return [
		t.buildTaprootToLocalOutput(
			k.revocationPubkey,
			k.localDelayedPubkey,
			12,
			undefined,
			'final'
		).delay,
		t.buildTaprootToRemoteOutput(pub(43 + 1 - holder), undefined, 'final').spend
	];
};
const makeHtlc = (
	offerer: number,
	me: number,
	id: bigint,
	allocations: UpdateHtlc['allocations'],
	amountMsat = 2000000n
): UpdateHtlc => ({
	id,
	offeredBy: offerer === me ? 'local' : 'peer',
	amountMsat,
	paymentHash: encoding.sha256(offerer ? preB : preA),
	cltvExpiry: 180 + offerer,
	allocations
});

/**
 * The sha256 of each record the mixed world keeps, by state, side and
 * record, recorded at f01e5ae: a version 2 round keeps no onion, host
 * record or malformed fail, so both worlds keep these bytes.
 */
const PINS: Record<string, string> = {
	'1/0/local':
		'e8baadfccc06bfdcac24b57778660ed1d25e3d00674ce1178ae60782cc0021d6',
	'1/0/local-htlcs':
		'52dff9fff24b0ee96b205cb3964d1c4265f1f7fa9ab039ef546c43683f5a9ec6',
	'1/0/partials':
		'5f2cc2543051c24447a146d50a931b67eba825b6cb376b09f45cc1ef0916d503',
	'1/0/retained':
		'ee35c009bc546b9a1502045950a99b954d9f9d6748907be19a36bdd58eb4c419',
	'1/0/peer-retained':
		'e043a162aaf8b49c443402880042979f14058c1a2a2c5fb05e998b449658ecb0',
	'1/1/local':
		'97b2f9cac4afe7ba0f97aa46def670c91dac0b920e95a3ee12099e1ce2f1bd1b',
	'1/1/local-htlcs':
		'763cee1862c578cad6ed38cd487fbc06444904c6de826193a834667768c3e9c1',
	'1/1/partials':
		'5f2cc2543051c24447a146d50a931b67eba825b6cb376b09f45cc1ef0916d503',
	'1/1/retained':
		'4e468515167ec1bdeac86296f04a6c16d743207ee1486153127471b7d8025cda',
	'1/1/peer-retained':
		'4da2721589cc0d129573b44e009881cecdaa92399a8cc5a2b6704920a16b66de',
	'2/0/local':
		'1863bc7f3abf302273863ba7b7c3ebaf0fa0441a0cd61a41c011471b3b1959d4',
	'2/0/local-htlcs':
		'e2fe54800d5a8d727466fb64e8d72adedd42aae7aff280f7115f60f748c83c78',
	'2/0/partials':
		'30dc8ade9d8373cdf6f9184c3f8cac65fb403242c9b810a5dcc4e0675aa1f967',
	'2/0/retained':
		'd6940aaaa39363403fcba68452b66ce59364f7c19ebac9d086877fa7ff44873e',
	'2/0/peer-retained':
		'c3324e07d6d4dec8c7dba22d3f8207cb635a7bbcc4bfc032550d6d570ab7e4b3',
	'2/1/local':
		'5b2123a80e0da1389fea8004ca36bf28b5f60036447b0fd13cb83eec49b15cb0',
	'2/1/local-htlcs':
		'e2fe54800d5a8d727466fb64e8d72adedd42aae7aff280f7115f60f748c83c78',
	'2/1/partials':
		'30dc8ade9d8373cdf6f9184c3f8cac65fb403242c9b810a5dcc4e0675aa1f967',
	'2/1/retained':
		'df40c1f3d0639e0e25c606c58ad54d4f9861c07b27c5a27eeb974fbafaa62fd6',
	'2/1/peer-retained':
		'6071d54a4c3164436599ac9bdc8028eccf5b39da64f88fd7884d1e615bf5c2c7',
	'3/0/local':
		'01e3dc98d1b4844c37c52da2065f06e8ab1e1845b772fd7ee8db92dc18be83c6',
	'3/0/local-htlcs':
		'38fb06971eabfaf6d105b9f166fbaccdce7eec9d32de01d26c51b346137e6296',
	'3/0/partials':
		'ef949bc68cc1b46ee79a438e0c918afe8f5bc71a93905165076ebc2da73ffcde',
	'3/0/retained':
		'62158cf05738ea2525d3fc2a94e359da5d8a16d92fcfa2d57ff0419425423d57',
	'3/0/peer-retained':
		'99b19e63c78b32030bdea93510c1b0a3a997c73135cf1c7abdd0d30bcf6419b3',
	'3/1/local':
		'31aa8d9c8e07d0263d7278f59ec88001636e3398f3f8938060e95073921bd1c5',
	'3/1/local-htlcs':
		'2f7fad43fb9f07fbb9f98941d7d0825c8c66b776b53a8e2fa4353dcb2f7468ba',
	'3/1/partials':
		'ef949bc68cc1b46ee79a438e0c918afe8f5bc71a93905165076ebc2da73ffcde',
	'3/1/retained':
		'6be2a869a417c7d913637de7effc021d8988f0b733f6488c822bc7b141c35fb9',
	'3/1/peer-retained':
		'bfe61ac2d288bbdccf5a5eabedd4982fdb76a5e27b4c9071306d4b718a7d4c66',
	'4/0/local':
		'e96f46f27031fc7eb8074aba41f9c14ef617a237cf245a9e6ad15ae538be300d',
	'4/1/local':
		'55ea06a2f9425105db5c756eb08b3458d725fae38fa89412af5b31c67d420a3d'
};
const pinned = (
	store: lightning.LightningStore,
	round: UpdateRound,
	side: number,
	records: readonly string[]
): void => {
	for (const record of records) {
		const kept = spliceEvidence(store, updateKey(round) + record);
		assert.equal(
			kept === undefined
				? undefined
				: encoding.sha256(Buffer.from(kept)).toString('hex'),
			PINS[`${round.stateNumber}/${side}/${record}`],
			`state ${round.stateNumber} side ${side} ${record}`
		);
	}
};

/** One state of the world, before its members run. */
export interface UpdateWorldState {
	state: number;
	rounds: UpdateRound[];
	wallets: DualFundingWallet[];
	devices: { store: lightning.LightningStore; wallet: AssetLightningWallet }[];
	/** The opening's funding transaction, which each member spends. */
	funding: Transaction;
}
export interface UpdateWorldOptions {
	/**
	 * A version 2 world (#2187): state 1's adds carry onions and host
	 * records, state 2 fails B as malformed, and both sides'
	 * `checkAssetUpdate` judges each round before its members, state 4's
	 * over each set of fundings too.
	 */
	version2?: boolean;
	/** Runs before each state's members, after both sides' check. */
	beforeMembers?: (world: UpdateWorldState) => void | Promise<void>;
	/**
	 * The private splice profile's shape (#2187 H1b v1.2): every HTLC at
	 * `carrierMsat`, every round at `terms`, every add with its onion, and
	 * both wallets opted in to payments. Its bytes are not the PINS'.
	 */
	profile?: { carrierMsat: bigint; terms: Partial<UpdateRound['terms']> };
}

/** The payments opt-in, with the splice recovery it needs. */
export const PAYMENTS_OPT_IN: Pick<
	DualFundingPolicy,
	'assetSpliceRecovery' | 'assetSplicePayments'
> = { assetSpliceRecovery: true, assetSplicePayments: true };

/** The two devices of the joint wallet update world, its channel opened and confirmed. */
export interface UpdateWorld {
	opened: Awaited<ReturnType<typeof openingFixture>>;
	devices: Awaited<
		ReturnType<Awaited<ReturnType<typeof openingFixture>>['device']>
	>[];
	wallets: DualFundingWallet[];
	/** The opening's funding transaction, which each member spends. */
	tx: Transaction;
	outpoint: string;
}

/**
 * The world's channel, when not GFX's two issuances: FX's one issuance
 * with `single` (410 units the initiator's, 250 the acceptor's), whose
 * funding transaction the engine's opening checks take; and the splice
 * `selectSplice` makes of it in place of the world's.
 */
export interface UpdateWorldChannel {
	single?: boolean;
	/**
	 * Each exit at state 0 pays its holder by the engine's delayed payout and
	 * keeps that payout's revocation key, as a generation 5 opening's does: a
	 * close loads this parent, and reads them (#202 TC2). Off, the exits are
	 * as they were.
	 */
	payouts?: boolean;
	selectSplice?(opened: UpdateWorld['opened']): SelectWalletSplice;
}

/**
 * Opens the world's channel on two devices of `generation`: the initiator
 * at index 0. A splice withdraws 10 of the first asset from the splice's
 * initiator, none with `bitcoinOnly`. Both wallets take `optIn` into
 * their policy, and `channel` changes the channel and its splice. Close
 * its wallets when done.
 */
export async function openUpdateWorld(
	bitcoinOnly: boolean,
	generation: 4 | 5,
	optIn: Partial<typeof PAYMENTS_OPT_IN> = {},
	channel: UpdateWorldChannel = {}
): Promise<UpdateWorld> {
	const debitSats = bitcoinOnly ? 250n : 1250n;
	const opened = await openingFixture(
		{
			fundingInternalKey: fundingInternal(ids),
			fundingValue: 50000n,
			...(channel.payouts && {
				payoutRevocationKey: (holder): Buffer =>
					keysOf(holder).revocationPubkey,
				delayedPayoutKey: (
					holder,
					payoutKey,
					assetId,
					channelId,
					fundingTxid
				): Buffer =>
					delayedAssetPayout(
						{
							channelId,
							stateNumber: '0',
							fundingTxid,
							fundingOutputIndex: 0,
							revocationPubkey: keysOf(holder).revocationPubkey
						},
						assetId,
						payoutKey
					).scriptKey
			}),
			trees: (holder, i) => {
				const leaf = trees(holder)[i];
				return {
					internalKey: normalized(leaf.controlBlock.subarray(1, 33)),
					nonAssetLeaves: [leaf]
				};
			}
		},
		channel.single
	);
	const ds = await Promise.all([
		opened.device(0, generation),
		opened.device(1, generation)
	]);
	await Promise.all(ds.map((d) => d.importConfirmed(true)));
	const wallets = ds.map(
		(d) =>
			new DualFundingWallet(
				d.wallet,
				d.store,
				{
					...optIn,
					contribution: () => undefined,
					selectContribution: async () => {
						throw Error('Unexpected opening');
					},
					selectSplice: async (c) =>
						c.role === 'initiator'
							? {
									assets: bitcoinOnly
										? []
										: [{ assetId: opened.idA, delta: -10n }],
									relativeSatoshis: -debitSats,
									maximumFeeSats: 250n
								}
							: { assets: [], relativeSatoshis: 0n, maximumFeeSats: 0n },
					...(channel.selectSplice && {
						selectSplice: channel.selectSplice(opened)
					})
				},
				{
					fetchProvenance: async () => {
						throw Error('Unexpected external history');
					},
					groupProofResolver: async () =>
						proof.encodeFile(opened.verification.groupProofs![0])
				}
			)
	);
	const tx = Transaction.fromBuffer(proof.encodeTx(opened.result.transaction));
	return { opened, devices: ds, wallets, tx, outpoint: tx.getId() + ':0' };
}

/**
 * Side `i`'s round at `state` over the opening's funding: `changes` and,
 * after them, `htlcs`, in that side's terms. `terms` replaces those of the
 * world's channel it names; `payoutValue`, each balance output's value and
 * each side's balance, the fixture's view's.
 */
export function buildRound(
	world: UpdateWorld,
	i: number,
	round: {
		state: number;
		digest: Buffer;
		priorDigest?: Buffer;
		changes: UpdateChange[];
		htlcs: UpdateHtlc[];
		walletGeneration?: 5;
		terms?: Partial<UpdateRound['terms']>;
		payoutValue?: number;
	}
): UpdateRound {
	const { opened, devices: ds, tx, outpoint } = world;
	const { state, htlcs } = round;
	const raw = unpack<{ proofs: string }>(
		unbytes(stored<string>(ds[i].store, 'final/' + opened.attempt)!)
	);
	return {
		channelId: opened.attempt,
		...(round.walletGeneration && { walletGeneration: round.walletGeneration }),
		localIsInitiator: !i,
		stateNumber: BigInt(state),
		digest: round.digest,
		priorDigest: round.priorDigest,
		changes: round.changes,
		terms: {
			localBasepoints: base(i),
			remoteBasepoints: base(1 - i),
			commitmentFeeratePerKw: 250,
			localToSelfDelay: 12,
			localDustLimitSatoshis: 546,
			remoteDustLimitSatoshis: 546,
			remoteToSelfDelay: 12,
			...round.terms
		},
		members: [
			{
				outpoint,
				funding: {
					fundingTxHex: tx.toHex(),
					fundingOutputIndex: 0,
					localFundingPubkey: hex(pub(ids[i])),
					remoteFundingPubkey: hex(pub(ids[1 - i])),
					localFundingKeyIndex: 1
				},
				fundingRoot: opened.result.fundingRoot,
				fundingProofs: unbytes(raw.proofs),
				local: view(i, i, state, tx, htlcs, round.payoutValue),
				remote: view(i, 1 - i, state, tx, htlcs, round.payoutValue)
			}
		]
	};
}

/** Side `i`'s signer of the HTLC transactions of a round over `outpoint`. */
export const htlcSigner = (
	i: number,
	outpoint: string
): { signHtlc(hash: Buffer, p: Buffer, b: Buffer, op: string): Buffer } => ({
	signHtlc: (hash: Buffer, p: Buffer, b: Buffer, op: string): Buffer => {
		assert.equal(op, outpoint);
		assert.deepEqual(b, bp(i).htlcBasepoint);
		const key = ecc.privateAdd(
			secret(65 + i),
			encoding.sha256(Buffer.concat([p, b]))
		)!;
		return Buffer.from(ecc.signSchnorr(hash, key));
	}
});

/**
 * The commitment of `side` a member's evidence proves, with the asset
 * outputs its proofs anchor: the local one signed over the funding.
 */
export function exactCommitment(
	world: UpdateWorld,
	m: UpdateRound['members'][number],
	side: 'local' | 'remote',
	proofs: MemberEvidence['local']
): Transaction {
	const { opened, tx } = world;
	const v = PeerTransaction.fromHex(m[side].tx.toHex()),
		c = tapchannelmsg.decodeCommitment(proofs.proofs);
	const parent = c.localAssets[0].proof.anchorTx;
	assert.deepEqual(parent.txIn[0].sequence, v.ins[0].sequence);
	v.outs = parent.txOut.map((o) => ({
		script: o.pkScript,
		value: Number(o.value)
	}));
	if (side === 'local') {
		const hash = v.hashForWitnessV1(
			0,
			[tx.outs[0].script],
			[tx.outs[0].value],
			0
		);
		v.setWitness(0, [
			Buffer.from(
				ecc.signSchnorr(hash, fundingPrivateKey(ids, opened.result.fundingRoot))
			)
		]);
	}
	return v;
}

/**
 * One version 2 round of the world's channel, through both devices'
 * members in the world's order: each side's check, both sides' view
 * signatures, HTLC signatures and verification, then for side 0 and then
 * side 1 its peer's view retained and its own secured. `afterRetain` runs
 * once a side has secured the round, before the other side retains.
 * `walletGeneration`, `terms` and `payoutValue` are `buildRound`'s.
 */
export async function runRound(
	world: UpdateWorld,
	round: {
		state: number;
		digest: Buffer;
		priorDigest?: Buffer;
		changes: (i: number) => UpdateChange[];
		htlcs: (i: number) => UpdateHtlc[];
		walletGeneration?: 5;
		terms?: Partial<UpdateRound['terms']>;
		payoutValue?: number;
	},
	afterRetain?: (i: number) => void
): Promise<UpdateRound[]> {
	const { wallets, outpoint } = world;
	const rounds = [0, 1].map((i) =>
		buildRound(world, i, {
			...round,
			changes: round.changes(i),
			htlcs: round.htlcs(i)
		})
	);
	for (const [i, w] of wallets.entries()) w.checkAssetUpdate(rounds[i]);
	const shares = pair(
		await Promise.all(wallets.map((w, i) => w.signAssetUpdateViews(rounds[i])))
	);
	const children = pair(
		await Promise.all(
			wallets.map((w, i) =>
				w.signAssetUpdateHtlcs(rounds[i], shares, htlcSigner(i, outpoint))
			)
		)
	);
	const evidence = await Promise.all(
		wallets.map((w, i) => w.verifyAssetUpdateViews(rounds[i], shares, children))
	);
	for (const i of [0, 1]) {
		const m = rounds[i].members[0],
			e = evidence[i][0];
		const remote = exactCommitment(world, m, 'remote', e.remote);
		await wallets[i].retainAssetUpdatePeerViews(rounds[i], [
			{ outpoint, remote, remoteEvidence: e.remote }
		]);
		await wallets[i].retainAssetUpdateViews(rounds[i], [
			{
				outpoint,
				local: exactCommitment(world, m, 'local', e.local),
				remote,
				localEvidence: e.local,
				remoteEvidence: e.remote
			}
		]);
		afterRetain?.(i);
	}
	return rounds;
}

/**
 * The joint wallet update world of lightning-dual-update.test.ts. With
 * `recoveryIndex` it recovers a confirmed HTLC through its presigned child
 * at that paired index, and `onRecovered` (when given) runs in that world
 * once the child confirms, before its plain delayed claim.
 */
export async function exerciseUpdate(
	this: Mocha.Context,
	bitcoinOnly: boolean,
	recoveryIndex?: 0 | 1,
	onRecovered?: HtlcWorldCallback,
	options: UpdateWorldOptions = {}
): Promise<void> {
	const recovery = recoveryIndex !== undefined;
	const { version2, profile } = options;
	// The bytes of the mixed world, the one world of four states.
	const pins = !bitcoinOnly && !recovery && !profile;
	if (recovery && !('assetPayoutRevocationKey' in native.channel))
		return this.skip();
	const debitSats = bitcoinOnly ? 250n : 1250n;
	if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
	const generation = recovery ? 5 : 4;
	const world = await openUpdateWorld(
		bitcoinOnly,
		generation,
		profile ? PAYMENTS_OPT_IN : {}
	);
	const { opened, devices: ds, wallets, tx, outpoint } = world;
	try {
		for (const state of recovery ? [1] : [1, 2, 3]) {
			const digest = Buffer.alloc(32, 90 + state);
			const rounds = ds.map((_d, i): UpdateRound => {
				const carrier = profile?.carrierMsat;
				const A = makeHtlc(
						0,
						i,
						0n,
						[{ assetId: hex(opened.idA), units: 70n }],
						carrier
					),
					B = makeHtlc(
						1,
						i,
						0n,
						[{ assetId: hex(opened.idB), units: 30n }],
						carrier
					),
					C = makeHtlc(0, i, 1n, [], carrier),
					D = makeHtlc(
						1,
						i,
						1n,
						[
							{ assetId: hex(opened.idA), units: 30n },
							{ assetId: hex(opened.idB), units: 20n }
						],
						carrier
					);
				const htlcs = state === 1 ? [A, B, C] : state === 2 ? [C] : [C, D];
				const changes: UpdateChange[] =
					state === 1
						? version2
							? [
									{
										kind: 'add',
										htlc: A,
										onion: Buffer.alloc(1366, 1),
										hostRecord: Buffer.alloc(32, 7)
									},
									{
										kind: 'add',
										htlc: B,
										onion: Buffer.alloc(1366, 2),
										hostRecord: Buffer.alloc(0)
									},
									{ kind: 'add', htlc: C, onion: Buffer.alloc(1366, 3) }
								]
							: [A, B, C].map((htlc) => ({ kind: 'add', htlc }))
						: state === 2
							? [
									{
										kind: 'fulfill',
										offeredBy: A.offeredBy,
										id: A.id,
										preimage: preA
									},
									version2
										? {
												kind: 'malformed',
												offeredBy: B.offeredBy,
												id: B.id,
												sha256OfOnion: Buffer.alloc(32, 2),
												failureCode: 0x8000 | 5
											}
										: {
												kind: 'fail',
												offeredBy: B.offeredBy,
												id: B.id,
												reason: Buffer.of(1)
											}
								]
							: // On the profile every add is a payment's, with its
								// onion; an add without one pays its own claim.
								profile
								? [
										{
											kind: 'add',
											htlc: D,
											onion: Buffer.alloc(1366, 4),
											hostRecord: Buffer.alloc(32, 8)
										}
									]
								: [{ kind: 'add', htlc: D }];
				return buildRound(world, i, {
					state,
					digest,
					priorDigest: state === 1 ? undefined : Buffer.alloc(32, 89 + state),
					changes,
					htlcs,
					...(recovery && { walletGeneration: 5 as const }),
					...(profile && { terms: profile.terms })
				});
			});
			const signer = (i: number) => htlcSigner(i, outpoint);
			if (version2)
				for (const [i, w] of wallets.entries()) {
					// The check writes nothing, on a round it passes too.
					const rows = (): string =>
						ds[i].store.transaction((read): string =>
							JSON.stringify(
								read.keys('').map((k): [string, unknown] => [k, read.get(k)])
							)
						);
					const kept = rows();
					assert.equal(w.checkAssetUpdate(rounds[i]), undefined);
					assert.equal(rows(), kept, `state ${state} side ${i} check wrote`);
				}
			await options.beforeMembers?.({
				state,
				rounds,
				wallets,
				devices: ds,
				funding: tx
			});
			const shares = pair(
				await Promise.all(
					wallets.map((w, i) => w.signAssetUpdateViews(rounds[i]))
				)
			);
			const children = pair(
				await Promise.all(
					wallets.map((w, i) =>
						w.signAssetUpdateHtlcs(rounds[i], shares, signer(i))
					)
				)
			);
			if (state === 1) {
				const bad = unpack<{ members: { holders: string[] }[] }>(children[1]);
				bad.members[0].holders[0] = 'AA==';
				await assert.rejects(
					wallets[0].verifyAssetUpdateViews(rounds[0], shares, [
						children[0],
						pack(bad)
					])
				);
			}
			const evidence = await Promise.all(
				wallets.map((w, i) =>
					w.verifyAssetUpdateViews(rounds[i], shares, children)
				)
			);
			for (const i of [0, 1]) {
				const m = rounds[i].members[0],
					e = evidence[i][0];
				for (const side of ['local', 'remote'] as const) {
					const signed = tapchannelmsg.decodeHtlcPartialSigs(
						e[side].htlcSignatures
					);
					assert.deepEqual(
						signed.map((x) => x.length),
						state === 1 ? [1, 1, 0] : state === 2 ? [0] : [0, 2]
					);
				}
				const exact = (
					side: 'local' | 'remote',
					proofs: MemberEvidence['local']
				): Transaction => exactCommitment(world, m, side, proofs);
				const saved = {
					outpoint,
					local: exact('local', e.local),
					remote: exact('remote', e.remote),
					localEvidence: e.local,
					remoteEvidence: e.remote
				};
				// Before signing the peer's commitment, its side alone is kept.
				const peerSide = {
					outpoint,
					remote: saved.remote,
					remoteEvidence: e.remote
				};
				if (state === 1) {
					const forged = saved.remote.clone();
					forged.outs[0].value--;
					await assert.rejects(
						wallets[i].retainAssetUpdatePeerViews(rounds[i], [
							{ ...peerSide, remote: forged }
						])
					);
					await assert.rejects(
						wallets[i].retainAssetUpdatePeerViews(rounds[i], [
							{ ...peerSide, remoteEvidence: e.local }
						])
					);
					await assert.rejects(
						wallets[i].retainAssetUpdatePeerViews(rounds[i], [])
					);
				}
				await wallets[i].retainAssetUpdatePeerViews(rounds[i], [peerSide]);
				const pending = loadWalletPeerUpdateReceipt(
					ds[i].store,
					opened.attempt,
					hex(digest),
					String(state),
					outpoint
				);
				assert.equal(pending.remoteCommitment, saved.remote.toHex());
				assert.equal(pending.remoteProofs, hex(e.remote.proofs));
				assert.equal(pending.ledger.htlcs.length, m.remote.htlcs.length);
				// A pending peer side is no secured receipt for this device's own exit.
				assert.throws(() =>
					loadWalletUpdateReceipt(
						ds[i].store,
						opened.attempt,
						hex(digest),
						String(state),
						outpoint
					)
				);
				if (state === 1) {
					const wrong = saved.local.clone();
					wrong.outs[0].value--;
					await assert.rejects(
						wallets[i].retainAssetUpdateViews(rounds[i], [
							{ ...saved, local: wrong }
						])
					);
				}
				await wallets[i].retainAssetUpdateViews(rounds[i], [saved]);
				if (pins)
					pinned(ds[i].store, rounds[i], i, [
						'local',
						'local-htlcs',
						'partials',
						'retained',
						'peer-retained'
					]);
				// Once secured, the peer side comes from the secured receipt.
				const securedFirst = loadWalletPeerUpdateReceipt(
					ds[i].store,
					opened.attempt,
					hex(digest),
					String(state),
					outpoint
				);
				assert.equal(securedFirst.remoteCommitment, saved.remote.toHex());
				assert.equal(
					(securedFirst as { localCommitment?: string }).localCommitment,
					saved.local.toHex()
				);
				const row = loadWalletUpdateReceipt(
					ds[i].store,
					opened.attempt,
					hex(digest),
					String(state),
					outpoint
				);
				assert.equal(row.localCommitment, saved.local.toHex());
				assert.equal(row.ledger.htlcs.length, m.local.htlcs.length);
				if (recoveryIndex !== undefined && i === 0)
					await recoverCurrentHtlc(
						opened,
						ds[i],
						rounds[i],
						saved,
						recoveryIndex,
						onRecovered
					);
				if (state === 3)
					assert.equal(
						row.ledger.balances.find((x) => x.id === hex(opened.idA))![
							i ? 'local' : 'peer'
						],
						'40'
					);
			}
			if (state === 3) {
				// The original acceptor starts the splice while both HTLCs remain live.
				const ctx = ds.map((d, i) => {
					const parent = {
						walletGeneration: 4 as const,
						oldOutpoint: d.query.oldOutpoint,
						stateNumber: 3n,
						priorDigest: Buffer.from(digest)
					};
					return {
						...d.query,
						...parent,
						isInitiator: i === 1,
						attempt: Buffer.alloc(32, 107),
						currentParent: () => parent
					};
				});
				const layout = Buffer.alloc(32, 108),
					finalDigest = Buffer.alloc(32, 109),
					newIds = [45, 46];
				const both = async <T>(fn: (i: number) => Promise<T>) =>
					pair(await Promise.all([0, 1].map(fn)));
				const inSpliceOrder = <T>(s: AssetOpenPair<T>): AssetOpenPair<T> => [
					s[1],
					s[0]
				];
				const raw = inSpliceOrder(
					await both((i) => wallets[i].proposeSplice(ctx[i]))
				);
				await assert.rejects(
					wallets[0].proposeSplice({
						...ctx[0],
						priorDigest: Buffer.alloc(32, 92)
					})
				);
				const bitcoin = {
					fundingKeys: inSpliceOrder(pair(newIds.map(pub))),
					lockTime: 0,
					minimumDepth: 2,
					maxAcceptedHtlcs: pair([8, 8])
				};
				const descriptors = await both((i) =>
					wallets[i].describeSplice(ctx[i], raw, bitcoin)
				);
				assert.deepEqual(
					descriptors[0].parentBalances,
					descriptors[1].parentBalances
				);
				assert.deepEqual(
					descriptors[0].parentBalances.htlcs.map((h) => [
						h.offeredBy,
						h.id,
						h.allocations.length
					]),
					[
						['acceptor', 1n, 0],
						['initiator', 1n, 2]
					]
				);
				const movements = descriptors[0].movements.filter(
					(m) => m.delta !== 0n
				);
				assert.deepEqual(
					movements.map((m) => [m.owner, m.assetId, m.withdrawals]),
					bitcoinOnly ? [] : [['initiator', hex(opened.idA), 10n]]
				);
				const plans = await both((i) =>
					wallets[i].prepareSplice(ctx[i], raw, bitcoin, layout)
				);
				const consent = inSpliceOrder(await both((i) => plans[i].consent()));
				const auth = inSpliceOrder(
					await both((i) => plans[i].authorize(consent))
				);
				const funded = await both((i) => plans[i].finalize(consent, auth));
				assert.deepEqual(funded[0], funded[1]);
				// A live splice's bundle is version 2 too (#245).
				assert.equal(fundingFiles(funded[0].fundingProofs).version, 2);
				const next = Transaction.fromBuffer(funded[0].transaction);
				assert.equal(next.ins.length, 1);
				assert.deepEqual(next.ins[0].hash, tx.getHash());
				assert.equal(next.ins[0].index, 0);
				if (bitcoinOnly) assert.equal(next.outs.length, 1);
				const prevouts = {
					scripts: [tx.outs[0].script],
					values: [BigInt(tx.outs[0].value)]
				};
				const views = rounds.map((r, i): WalletSpliceExitViews => {
					const m = r.members[0],
						cand = (side: number) => {
							const result = view(
								i,
								side,
								state,
								next,
								[...m.local.htlcs],
								15000 - Number(debitSats) / 2
							);
							result.localBalanceMsat =
								m.local.localBalanceMsat - (i === 1 ? debitSats * 1000n : 0n);
							result.remoteBalanceMsat =
								m.local.remoteBalanceMsat - (i === 0 ? debitSats * 1000n : 0n);
							return result;
						};
					return {
						parent: m,
						candidate: {
							funding: {
								fundingTxHex: next.toHex(),
								fundingOutputIndex: 0,
								localFundingKeyIndex: 2,
								localFundingPubkey: hex(pub(newIds[i])),
								remoteFundingPubkey: hex(pub(newIds[1 - i]))
							},
							fundingRoot: funded[0].fundingRoot,
							local: cand(i),
							remote: cand(1 - i)
						},
						finalDigest,
						layoutDigest: layout,
						terms: r.terms,
						originalInitiator: !i,
						paymentBasepoints: [pub(44), pub(43)],
						fundingFeeratePerkw: 250
					};
				});
				const stale = views[0].parent.local.tx.clone();
				stale.outs[0].script = Buffer.of(0x51);
				await assert.rejects(async () =>
					wallets[0].signSpliceExits(ctx[0], {
						...views[0],
						parent: {
							...views[0].parent,
							local: { ...views[0].parent.local, tx: stale }
						}
					})
				);
				if (pins) {
					// The opening's paired proposals gone once the splice began
					// (#2151 T5a, CH1): the live exits refuse the store as a
					// missing record, and with the row put back the world goes on.
					const paired = 'dual-opening/v1/paired/' + opened.attempt;
					const row = ds[0].store.transaction((rows) => rows.get(paired));
					assert.ok(row);
					ds[0].store.transaction((rows) => rows.remove(paired));
					await assert.rejects(
						async () => wallets[0].signSpliceExits(ctx[0], views[0]),
						{ message: 'Missing original asset channel record' }
					);
					ds[0].store.transaction((rows) => rows.put(paired, row));
				}
				const pred = await both(async (i) =>
					loadWalletUpdateReceipt(
						ds[i].store,
						ctx[i].channelId,
						hex(digest),
						String(state),
						outpoint
					)
				);
				const joints = inSpliceOrder(
					await both((i) => wallets[i].signSpliceExits(ctx[i], views[i]))
				);
				await assert.rejects(
					wallets[0].verifySpliceExits(ctx[0], views[0], joints)
				);
				const spliceChildren = inSpliceOrder(
					await both((i) =>
						wallets[i].signSpliceExitHtlcs(ctx[i], views[i], joints, {
							signHtlc: (hash, p, b, op) => {
								assert.equal(op, next.getId() + ':0');
								assert.deepEqual(b, bp(i).htlcBasepoint);
								const key = ecc.privateAdd(
									secret(65 + i),
									encoding.sha256(Buffer.concat([p, b]))
								)!;
								return Buffer.from(ecc.signSchnorr(hash, key));
							}
						})
					)
				);
				await assert.rejects(
					wallets[0].verifySpliceExits(
						ctx[0],
						views[0],
						joints,
						inSpliceOrder(spliceChildren)
					)
				);
				const exits = await both((i) =>
					wallets[i].verifySpliceExits(ctx[i], views[i], joints, spliceChildren)
				);
				for (const i of [0, 1]) {
					const retainedExits = exits[i];
					const signed = (side: 'local' | 'remote') => {
						const e = retainedExits.candidate[side],
							commitmentTx = views[i].candidate[side].tx.clone(),
							c = tapchannelmsg.decodeCommitment(Buffer.from(e.proofs, 'hex'));
						const anchor = c.localAssets[0].proof.anchorTx;
						commitmentTx.outs = anchor.txOut.map((o) => ({
							value: Number(o.value),
							script: o.pkScript
						}));
						if (side === 'local')
							commitmentTx.setWitness(0, [
								Buffer.from(
									ecc.signSchnorr(
										commitmentTx.hashForWitnessV1(
											0,
											[next.outs[0].script],
											[next.outs[0].value],
											0
										),
										fundingPrivateKey(newIds, funded[0].fundingRoot)
									)
								)
							]);
						return commitmentTx;
					};
					const parent = {
						local: PeerTransaction.fromHex(pred[i].localCommitment),
						remote: PeerTransaction.fromHex(pred[i].remoteCommitment)
					};
					const candidate = {
						local: signed('local'),
						remote: signed('remote')
					};
					await assert.rejects(
						wallets[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							next,
							[],
							prevouts
						)
					);
					await wallets[i].retainSpliceExits(ctx[i], views[i], {
						parent,
						candidate
					});
					const saved = loadWalletSpliceExits(
						ds[i].store,
						ctx[i].channelId,
						hex(finalDigest)
					);
					assert.equal(saved.priorDigest, hex(digest));
					assert.equal(saved.parent.localProofs, pred[i].localProofs);
					assert.equal(saved.parent.remoteProofs, pred[i].remoteProofs);
					for (const side of ['local', 'remote'] as const) {
						assert.equal(
							retainedExits.parent[side].htlcSignatures,
							side === 'local'
								? pred[i].localHtlcSignatures
								: pred[i].remoteHtlcSignatures
						);
						assert.deepEqual(
							tapchannelmsg
								.decodeHtlcPartialSigs(
									Buffer.from(
										retainedExits.candidate[side].htlcSignatures!,
										'hex'
									)
								)
								.map((p) => p.length),
							[0, 2]
						);
						assert.equal(
							saved.candidate[
								side === 'local' ? 'localRecovery' : 'remoteRecovery'
							].htlcs.filter((h) => h.outputLeaf && h.secondLevelLeaf).length,
							1
						);
					}
				}
				const finishing = rounds.map((r, i): UpdateRound => {
					const m = r.members[0],
						v = views[i];
					const parent = {
						...m,
						local: view(i, i, 4, tx, []),
						remote: view(i, 1 - i, 4, tx, [])
					};
					const candidate = {
						...parent,
						outpoint: next.getId() + ':0',
						funding: v.candidate.funding,
						fundingRoot: funded[i].fundingRoot,
						fundingProofs: funded[i].fundingProofs,
						local: view(i, i, 4, next, []),
						remote: view(i, 1 - i, 4, next, [])
					};
					return {
						...r,
						stateNumber: 4n,
						priorDigest: digest,
						digest: Buffer.alloc(32, 110),
						changes: [
							{
								kind: 'fail',
								offeredBy: i ? 'peer' : 'local',
								id: 1n,
								reason: Buffer.of(1)
							},
							{
								kind: 'fulfill',
								offeredBy: i ? 'local' : 'peer',
								id: 1n,
								preimage: preB
							}
						],
						members: [parent, candidate]
					};
				});
				for (const [i, round] of finishing.entries()) {
					const prefix = spliceKey(ctx[i].attempt);
					const store = ds[i].store;
					assert.equal(
						spliceEvidence(store, prefix + 'bitcoin-witnesses'),
						undefined
					);
					await assert.rejects(
						wallets[i].signAssetUpdateViews(round),
						/Update must cover every enforceable funding output/
					);
					// The check refuses what the members refuse: a round over
					// a candidate whose Bitcoin witnesses are not kept yet.
					if (version2)
						assert.throws(
							() => wallets[i].checkAssetUpdate(round),
							/Update must cover every enforceable funding output/
						);
					const different = next.clone();
					different.locktime++;
					await assert.rejects(
						wallets[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							different,
							[],
							prevouts
						)
					);
					assert.equal(
						spliceEvidence(store, prefix + 'bitcoin-witnesses'),
						undefined
					);
					assert.deepEqual(
						await wallets[i].signSpliceFunding(
							ctx[i],
							finalDigest,
							next,
							[],
							prevouts
						),
						[]
					);
					assert.deepEqual(
						readSpliceRecord(store, prefix + 'bitcoin-witnesses'),
						[]
					);
					assert.deepEqual(
						readSpliceRecord(store, prefix + 'bitcoin-signing'),
						[
							hex(finalDigest),
							next.toHex(),
							[],
							prevouts.scripts.map(hex),
							prevouts.values.map(String)
						]
					);
					for (const member of round.members) {
						await assert.rejects(
							wallets[i].signAssetUpdateViews({
								...round,
								members: [member]
							}),
							/Update must cover every enforceable funding output/
						);
						if (version2)
							assert.throws(
								() =>
									wallets[i].checkAssetUpdate({
										...round,
										members: [member]
									}),
								/Update must cover every enforceable funding output/
							);
					}
					if (version2)
						assert.equal(wallets[i].checkAssetUpdate(round), undefined);
				}
				const all = await both((i) =>
					wallets[i].signAssetUpdateViews(finishing[i])
				);
				if (pins)
					for (const i of [0, 1])
						pinned(ds[i].store, finishing[i], i, ['local']);
				const resolved = await both((i) =>
					wallets[i].signAssetUpdateHtlcs(finishing[i], all, {
						signHtlc: () => {
							throw Error('Unexpected resolved HTLC signing');
						}
					})
				);
				const verified = await both((i) =>
					wallets[i].verifyAssetUpdateViews(finishing[i], all, resolved)
				);
				for (const funding of verified.flat()) {
					assert.deepEqual(funding.local.htlcs, []);
					assert.deepEqual(funding.remote.htlcs, []);
				}
			}
		}
	} finally {
		for (const w of wallets) w.close();
	}
}
