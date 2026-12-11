import assert from 'node:assert/strict';
import { encoding } from 'ts-tap';
import {
	advanceLedger,
	type FundingInventory,
	type UpdateLedger
} from '../src/lightning-dual-update-state';
import type {
	Device,
	UpdateChange,
	UpdateRound
} from '../src/lightning-dual-update-types';

const A = 'aa'.repeat(32),
	B = 'bb'.repeat(32);
const preimage = Buffer.alloc(32, 81);
/** What each side holds before the round, by issuance. */
const inventory = {
	balances: [
		{ id: A, local: '100', peer: '50' },
		{ id: B, local: '0', peer: '30' }
	]
} as FundingInventory;
const round = (changes: unknown[]): UpdateRound =>
	({ changes: changes as UpdateChange[] }) as unknown as UpdateRound;
const add = (
	offeredBy: Device,
	id: bigint,
	units: bigint,
	extra: Record<string, unknown> = {}
): unknown => ({
	kind: 'add',
	htlc: {
		id,
		offeredBy,
		amountMsat: 2_000_000n,
		paymentHash: encoding.sha256(preimage),
		cltvExpiry: 180,
		allocations: [
			{ assetId: A, units },
			{ assetId: B, units: offeredBy === 'peer' ? 5n : 0n }
		].filter((a) => a.units > 0n)
	},
	...extra
});
/** Each side's 25 and 30 units of A in flight, the peer's with 5 of B. */
const held = (): UpdateLedger =>
	advanceLedger(
		round([add('local', 0n, 25n), add('peer', 0n, 30n)]),
		inventory
	);
const malformed = (
	offeredBy: Device,
	id: bigint,
	over: Record<string, unknown> = {}
): unknown => ({
	kind: 'malformed',
	offeredBy,
	id,
	sha256OfOnion: Buffer.alloc(32, 2),
	failureCode: 0x8000 | 5,
	...over
});
const T1 = 'Invalid asset update host record';
const T2 = 'Invalid malformed asset HTLC fail';
const refused = (
	changes: unknown[],
	text: string,
	prior?: UpdateLedger
): void =>
	assert.throws(
		() => advanceLedger(round(changes), inventory, prior),
		(error: Error) => error.message === text
	);

describe('the ledger of a joint wallet update round', () => {
	it('M1: returns the units of a malformed fail to its offerer, as a fail does, on either side', () => {
		for (const offeredBy of ['local', 'peer'] as const) {
			const failed = advanceLedger(
				round([{ kind: 'fail', offeredBy, id: 0n, reason: Buffer.alloc(34) }]),
				inventory,
				held()
			);
			const bad = advanceLedger(
				round([malformed(offeredBy, 0n)]),
				inventory,
				held()
			);
			assert.deepEqual(bad, failed);
			assert.deepEqual(
				bad.htlcs.map((h) => h.offeredBy),
				[offeredBy === 'local' ? 'peer' : 'local']
			);
		}
		const back = advanceLedger(
			round([malformed('peer', 0n)]),
			inventory,
			held()
		);
		assert.deepEqual(back.balances, [
			{ id: A, local: '75', peer: '50' },
			{ id: B, local: '0', peer: '30' }
		]);
		const settled = advanceLedger(
			round([{ kind: 'fulfill', offeredBy: 'peer', id: 0n, preimage }]),
			inventory,
			held()
		);
		assert.deepEqual(settled.balances, [
			{ id: A, local: '105', peer: '20' },
			{ id: B, local: '5', peer: '25' }
		]);
	});

	it('M2: refuses a malformed fail whose code lacks BADONION or exceeds two bytes, or whose onion hash is not 32 bytes, and one of an HTLC it does not hold; an unknown change is still refused', () => {
		for (const failureCode of [
			0,
			5,
			0x7fff,
			0x10000,
			0x18000,
			-0x8000,
			0x8000 + 0.5,
			Number.NaN,
			'32768',
			32768n
		])
			refused([malformed('peer', 0n, { failureCode })], T2, held());
		for (const sha256OfOnion of [
			Buffer.alloc(31),
			Buffer.alloc(33),
			Buffer.alloc(0),
			'ab'.repeat(32),
			undefined
		])
			refused([malformed('peer', 0n, { sha256OfOnion })], T2, held());
		for (const failureCode of [0x8000, 0xffff, 0x8000 | 5, 0xc000 | 15])
			assert.equal(
				advanceLedger(
					round([malformed('peer', 0n, { failureCode })]),
					inventory,
					held()
				).htlcs.length,
				1
			);
		refused([malformed('peer', 9n)], 'Missing prior directional HTLC', held());
		refused([malformed('local', 1n)], 'Missing prior directional HTLC', held());
		refused(
			[{ kind: 'settle', offeredBy: 'peer', id: 0n }],
			'Unknown asset update',
			held()
		);
	});

	it('R1: takes an add whose host record is absent, empty or 32 bytes, refuses any other, and never reads its onion', () => {
		for (const hostRecord of [undefined, Buffer.alloc(0), Buffer.alloc(32, 7)])
			for (const onion of [
				undefined,
				Buffer.alloc(1366, 1),
				Buffer.alloc(5),
				'not read'
			])
				assert.equal(
					advanceLedger(
						round([add('peer', 0n, 30n, { hostRecord, onion })]),
						inventory
					).htlcs.length,
					1
				);
		for (const hostRecord of [
			Buffer.alloc(1),
			Buffer.alloc(31),
			Buffer.alloc(33),
			Buffer.alloc(1024),
			'ab'.repeat(32),
			null
		])
			refused([add('peer', 0n, 30n, { hostRecord })], T1);
		// The record is judged on every add of the round, not the first alone.
		refused(
			[
				add('peer', 0n, 30n),
				add('local', 0n, 10n, { hostRecord: Buffer.alloc(31) })
			],
			T1
		);
	});
});
