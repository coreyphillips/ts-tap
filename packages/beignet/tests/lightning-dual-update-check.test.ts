import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import { initEccLib } from 'bitcoinjs-lib';
import type { lightning } from 'ts-tap';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	pack,
	unbytes,
	unpack,
	bytes
} from '../src/lightning-dual-funding-data';
import { updateKey } from '../src/lightning-dual-update-state';
import type {
	UpdateChange,
	UpdateHtlc,
	UpdateRound
} from '../src/lightning-dual-update-types';
import { view } from './lightning-dual-update-fixture';
import {
	exerciseUpdate,
	type UpdateWorldState
} from './lightning-dual-update-world';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the generation 5 world's claims.
initEccLib(ecc);

const tick = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));
type Add = Extract<UpdateChange, { kind: 'add' }>;
type Malformed = Extract<UpdateChange, { kind: 'malformed' }>;
type Fulfill = Extract<UpdateChange, { kind: 'fulfill' }>;

/** Every row of a store, to show a check left it as it was. */
const dump = (store: lightning.LightningStore): string =>
	JSON.stringify(
		store.transaction((tx) => tx.keys('').map((k) => [k, tx.get(k)]))
	);
/**
 * Each round is refused with its text by side 0's check, and neither
 * side's store changes.
 */
const refuses = (
	world: UpdateWorldState,
	cases: readonly [label: string, round: UpdateRound, text: string][]
): void => {
	const before = world.devices.map((d) => dump(d.store));
	for (const [label, round, text] of cases)
		assert.throws(
			() => world.wallets[0].checkAssetUpdate(round),
			(error: Error) => error.message === text,
			label
		);
	assert.deepEqual(
		world.devices.map((d) => dump(d.store)),
		before
	);
};
const policy = {
	contribution: (): undefined => undefined,
	selectContribution: async (): Promise<never> => {
		throw Error('Unexpected opening');
	}
};

/** The refusals of state 1, the fee round's, the store fault and the lock. */
async function first(world: UpdateWorldState): Promise<void> {
	const r0 = world.rounds[0];
	const add = r0.changes[0] as Add;
	const m0 = r0.members[0];
	// Asset outputs of 1,200 sats: enough at the committed 250 per kw, not
	// at the 2,500 the engine's ledger takes in a fee change.
	const logical = m0.local.htlcs as UpdateHtlc[];
	const small = {
		...m0,
		local: view(0, 0, 1, world.funding, logical, 1200),
		remote: view(0, 1, 1, world.funding, logical, 1200)
	};
	refuses(world, [
		[
			'units above the offerer holds',
			{
				...r0,
				changes: [
					{
						...add,
						htlc: {
							...add.htlc,
							allocations: [
								{ assetId: add.htlc.allocations[0].assetId, units: 10n ** 9n }
							]
						}
					},
					...r0.changes.slice(1)
				]
			},
			'Insufficient free units for this offerer and issuance'
		],
		[
			'an id out of order',
			{ ...r0, changes: [{ ...add, htlc: { ...add.htlc, id: 1n } }] },
			'Unexpected HTLC id for offerer'
		],
		[
			'a host record of 33 bytes',
			{
				...r0,
				changes: [
					{ ...add, hostRecord: Buffer.alloc(33) },
					...r0.changes.slice(1)
				]
			},
			'Invalid asset update host record'
		],
		[
			'a host record of 1 byte',
			{
				...r0,
				changes: [
					{ ...add, hostRecord: Buffer.alloc(1) },
					...r0.changes.slice(1)
				]
			},
			'Invalid asset update host record'
		],
		[
			'an unknown channel',
			{ ...r0, channelId: 'ab'.repeat(32) },
			'Missing original opening'
		],
		[
			'a predecessor named at state 1',
			{ ...r0, priorDigest: Buffer.alloc(32, 89) },
			'Missing or unexpected predecessor state digest'
		],
		[
			'a member of another funding generation',
			{ ...r0, members: [{ ...m0, fundingRoot: Buffer.alloc(32, 1) }] },
			'Update funding differs from the approved wallet generation'
		],
		[
			'a fee change of 2,500 per kw over the committed 250',
			{
				...r0,
				digest: Buffer.alloc(32, 0xfe),
				changes: [...r0.changes, { kind: 'fee', feeratePerKw: 2500 }],
				terms: { ...r0.terms, commitmentFeeratePerKw: 2500 },
				members: [small]
			},
			'Asset output cannot pay the agreed recovery fee and dust'
		]
	]);
	// The same views at the committed feerate pass: the fee change is what
	// the members would refuse.
	assert.equal(
		world.wallets[0].checkAssetUpdate({ ...r0, members: [small] }),
		undefined
	);
	// A version 1 add, with no onion and no record.
	assert.equal(
		world.wallets[0].checkAssetUpdate({
			...r0,
			changes: r0.changes.map((c): UpdateChange => ({
				kind: 'add',
				htlc: (c as Add).htlc
			}))
		}),
		undefined
	);
	// A store that cannot be read: refused with a text of the host's own,
	// the store's error to onError only, even when onError throws it on.
	const errors: unknown[] = [];
	let broken = false;
	const real = world.devices[0].store;
	const faulty = Object.create(real) as lightning.LightningStore;
	faulty.transaction = (<T>(fn: (tx: never) => T): T => {
		if (broken) throw new Error('disk I/O error at /secret/path');
		return real.transaction(fn as never);
	}) as typeof faulty.transaction;
	const reading = new DualFundingWallet(
		world.devices[0].wallet,
		faulty,
		policy,
		{
			fetchProvenance: async (): Promise<never> => {
				throw Error('Unexpected external history');
			},
			onError: (error): never => {
				errors.push(error);
				throw error;
			}
		}
	);
	try {
		broken = true;
		assert.throws(
			() => reading.checkAssetUpdate(r0),
			(error: Error) =>
				error.message === 'Asset update check could not read this channel'
		);
	} finally {
		broken = false;
		reading.close();
	}
	assert.deepEqual(
		errors.map((e) => (e as Error).message),
		['disk I/O error at /secret/path']
	);
	// C3: synchronous, with no wallet lock: it answers while another call
	// holds the lock, and never with a promise.
	let release!: () => void;
	const held = world.devices[0].wallet.lock(
		'wallet',
		() => new Promise<void>((resolve) => (release = resolve))
	);
	await tick();
	try {
		for (const [i, w] of world.wallets.entries())
			assert.equal(w.checkAssetUpdate(world.rounds[i]), undefined);
	} finally {
		release();
		await held;
	}
}

/** The refusals of state 2, with a malformed fail in the round. */
function second(world: UpdateWorldState): void {
	const r0 = world.rounds[0];
	const fulfil = r0.changes[0] as Fulfill;
	const bad = r0.changes[1] as Malformed;
	assert.equal(bad.kind, 'malformed');
	refuses(world, [
		[
			'a malformed code without BADONION',
			{ ...r0, changes: [fulfil, { ...bad, failureCode: 5 }] },
			'Invalid malformed asset HTLC fail'
		],
		[
			'a malformed onion hash of 31 bytes',
			{ ...r0, changes: [fulfil, { ...bad, sha256OfOnion: Buffer.alloc(31) }] },
			'Invalid malformed asset HTLC fail'
		],
		[
			'a malformed fail of a missing HTLC',
			{ ...r0, changes: [fulfil, { ...bad, id: 9n }] },
			'Missing prior directional HTLC'
		],
		[
			'a fulfil with a wrong preimage',
			{ ...r0, changes: [{ ...fulfil, preimage: Buffer.alloc(32, 1) }, bad] },
			'Fulfillment does not open the payment hash'
		],
		[
			'a wrong predecessor digest',
			{ ...r0, priorDigest: Buffer.alloc(32, 0xee) },
			'Missing durable splice record'
		],
		[
			'no predecessor after state 1',
			{ ...r0, priorDigest: undefined },
			'Missing or unexpected predecessor state digest'
		],
		[
			'state 1 again with another digest',
			{
				...r0,
				stateNumber: 1n,
				priorDigest: undefined,
				digest: Buffer.alloc(32, 0xdd)
			},
			'Asset update height was agreed with another round'
		]
	]);
	// A secured predecessor whose funding root is not the funding's: the
	// round reads another generation's receipt. The record is put back.
	const key =
		'dual-splice/v1/' +
		updateKey({
			channelId: r0.channelId,
			stateNumber: 1n,
			digest: r0.priorDigest!
		}) +
		'retained';
	const store = world.devices[0].store;
	const kept = store.transaction((tx) => tx.get(key))!;
	const record = unpack<{ members: { fundingRoot: string }[] }>(
		unbytes(JSON.parse(kept) as string)
	);
	record.members[0].fundingRoot = '00'.repeat(32);
	store.transaction((tx) => tx.put(key, JSON.stringify(bytes(pack(record)))));
	try {
		assert.throws(
			() => world.wallets[0].checkAssetUpdate(r0),
			(error: Error) =>
				error.message ===
				'Secured predecessor belongs to another funding generation'
		);
	} finally {
		store.transaction((tx) => tx.put(key, kept));
	}
}

describe('the host judges each joint wallet update round before either side records it', function () {
	this.timeout(120000);

	it('C1 to C3: passes each round of the version 2 world on both sides, the splice over both live fundings included, and refuses a bad one with its text and nothing written, synchronously and without the wallet lock', async function () {
		await exerciseUpdate.call(this, false, undefined, undefined, {
			version2: true,
			beforeMembers: async (world): Promise<void> => {
				if (world.state === 1) await first(world);
				if (world.state === 2) second(world);
			}
		});
	});

	it('C1: passes a generation 5 round on both sides, and refuses the same round marked generation 4', async function () {
		let judged = false;
		await exerciseUpdate.call(this, false, 0, undefined, {
			version2: true,
			beforeMembers: (world): void => {
				for (const [i, w] of world.wallets.entries()) {
					assert.equal(world.rounds[i].walletGeneration, 5);
					assert.throws(
						() =>
							w.checkAssetUpdate({ ...world.rounds[i], walletGeneration: 4 }),
						(error: Error) =>
							error.message ===
							'Update requires the original enrolled device and channel role'
					);
				}
				judged = true;
			}
		});
		assert(judged);
	});
});
