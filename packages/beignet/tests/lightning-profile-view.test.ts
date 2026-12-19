import * as ecc from '@bitcoinerlab/secp256k1';
import * as native from 'beignet/lightning';
import { initEccLib } from 'bitcoinjs-lib';
import { expect } from 'chai';
import { lightning } from 'ts-tap';
import { lightningStore } from '../src/lightning';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	pack,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import { retainSplice } from '../src/lightning-dual-splice-store';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import type { IProfileChannelHtlc } from '../src/lightning-engine';
import {
	profileChannelView,
	profileLeast,
	profileUpdateHead,
	type AssetProfileChannelView
} from '../src/lightning-profile-view';
import { exerciseUpdate } from './lightning-dual-update-world';
import {
	fakeBackend,
	fakeProfileChannel,
	FUNDED_ASSET,
	KEY,
	payable,
	startedService,
	withAssetEngine
} from './lightning-fakes';
import { profileStore } from './lightning-profile-fixture';

// Run alone on an engine resolved outside the checkout, nothing else would
// give this bitcoinjs-lib its curve for the world's splice.
initEccLib(ecc);

/** A copy of a memory store, row for row. */
const copyOf = (
	store: lightning.LightningStore
): lightning.MemoryLightningStore => {
	const rows = store.transaction((tx) =>
		tx.keys('').map((key): [string, string] => [key, tx.get(key)!])
	);
	const copy = new lightning.MemoryLightningStore();
	copy.transaction((tx) => {
		for (const [key, value] of rows) tx.put(key, value);
	});
	return copy;
};

interface Read {
	state: number;
	/** 'I' for the initiator, 'A' for the acceptor. */
	side: 'I' | 'A';
	members: number;
	store: lightning.MemoryLightningStore;
}

/** An HTLC of the info, offered by this side or received, with its allocations. */
const infoHtlc = (
	htlcId: bigint,
	direction: 'offered' | 'received',
	allocations: { assetId: string; units: bigint }[]
): IProfileChannelHtlc => ({
	htlcId,
	direction,
	paymentHash: Buffer.alloc(32, Number(htlcId) + 1),
	wireAmountMsat: 355_000n,
	cltvExpiry: 200,
	auxiliaryAmount: allocations.reduce((sum, a) => sum + a.units, 0n),
	customRecords: new Map(),
	allocations
});

describe('the view of a channel of the private splice profile', function () {
	this.timeout(120000);
	const reads: Read[] = [];
	let channelId: Buffer;
	/** The names of the world's two issuances, by hex ID. */
	const names = new Map<string, string>();
	const name = (id: Buffer | string): string =>
		names.get(typeof id === 'string' ? id : id.toString('hex')) ?? 'other';
	/** The view in a short form: balances, HTLCs and next ids by funding, then free and peer. */
	const short = (view: AssetProfileChannelView | undefined): unknown =>
		view && {
			head: view.head?.stateNumber,
			fundings: view.fundings.map((f) => ({
				balances: f.balances.map(
					(b) => `${name(b.assetId)} ${b.local}/${b.peer}`
				),
				htlcs: f.htlcs.map(
					(h) =>
						`${h.offeredBy}#${h.id}` +
						h.allocations.map((a) => ` ${name(a.assetId)}${a.units}`).join('')
				),
				next: `${f.next.local}/${f.next.peer}`
			})),
			issuances: view.issuances.map(name),
			free: view.free.map((f) => `${name(f.assetId)} ${f.units}`),
			peer: view.peer.map((f) => `${name(f.assetId)} ${f.units}`),
			...(view.overcommitted ? { overcommitted: true } : {}),
			...(view.unreadable ? { unreadable: true } : {})
		};
	const at = (
		state: number,
		side: 'I' | 'A',
		members = 1,
		first = false
	): Read => {
		const found = reads.filter(
			(read) =>
				read.state === state && read.side === side && read.members === members
		);
		return first ? found[0] : found[found.length - 1];
	};

	before(async function () {
		if (!('buildTaprootToLocalOutput' in native.script)) return this.skip();
		// Before each check of the version 2 world, both sides, each set of
		// fundings: a copy of the device's store as the round finds it.
		const original = DualFundingWallet.prototype.checkAssetUpdate;
		const finals: lightning.LightningStore[] = [];
		DualFundingWallet.prototype.checkAssetUpdate = function (
			this: DualFundingWallet,
			round: UpdateRound
		): void {
			const store = (this as unknown as { store: lightning.LightningStore })
				.store;
			channelId = Buffer.from(round.channelId, 'hex');
			reads.push({
				state: Number(round.stateNumber),
				side: round.localIsInitiator ? 'I' : 'A',
				members: round.members.length,
				store: copyOf(store)
			});
			if (!finals.includes(store))
				finals[round.localIsInitiator ? 0 : 1] = store;
			return original.call(this, round);
		};
		try {
			await exerciseUpdate.call(
				this as unknown as Mocha.Context,
				false,
				undefined,
				undefined,
				{
					version2: true
				}
			);
		} finally {
			DualFundingWallet.prototype.checkAssetUpdate = original;
		}
		// After the last round, both sides.
		finals.forEach((store, i) =>
			reads.push({
				state: 5,
				side: i ? 'A' : 'I',
				members: 2,
				store: copyOf(store)
			})
		);
		// The issuance the initiator opened with is a, the acceptor's b.
		const opening = profileChannelView(at(1, 'I').store, channelId, [])!;
		for (const balance of opening.fundings[0].balances)
			names.set(balance.assetId.toString('hex'), balance.local ? 'a' : 'b');
	});

	it("V1: reads before each round and after the last, on both sides, every live funding's ledger at the host's secured head, and the least of their free and peer units by issuance: the splice's initiator has 30 of a free at state 4", () => {
		const funding = (
			balances: string[],
			htlcs: string[] = [],
			next = '0/0'
		): unknown => ({ balances, htlcs, next });
		const view = (
			head: bigint | undefined,
			fundings: unknown[],
			free: string[],
			peer: string[]
		): unknown => ({ head, fundings, issuances: ['a', 'b'], free, peer });
		// Rows are in issuance order: a first only when its ID sorts first.
		const aFirst =
			[...names].sort(([x], [y]) => (x < y ? -1 : 1))[0][1] === 'a';
		const sorted = (rows: string[]): string[] =>
			aFirst ? rows : [...rows].reverse();
		const I = (state: number, members = 1, first = false): unknown =>
			short(
				profileChannelView(at(state, 'I', members, first).store, channelId, [])
			);
		const A = (state: number, members = 1, first = false): unknown =>
			short(
				profileChannelView(at(state, 'A', members, first).store, channelId, [])
			);
		expect(I(1)).to.deep.equal(
			view(
				undefined,
				[funding(sorted(['a 410/0', 'b 0/250']))],
				sorted(['a 410', 'b 0']),
				sorted(['a 0', 'b 250'])
			)
		);
		expect(A(1)).to.deep.equal(
			view(
				undefined,
				[funding(sorted(['a 0/410', 'b 250/0']))],
				sorted(['a 0', 'b 250']),
				sorted(['a 410', 'b 0'])
			)
		);
		expect(I(2)).to.deep.equal(
			view(
				1n,
				[
					funding(
						sorted(['a 340/0', 'b 0/220']),
						['local#0 a70', 'peer#0 b30', 'local#1'],
						'2/1'
					)
				],
				sorted(['a 340', 'b 0']),
				sorted(['a 0', 'b 220'])
			)
		);
		expect(A(2)).to.deep.equal(
			view(
				1n,
				[
					funding(
						sorted(['a 0/340', 'b 220/0']),
						['peer#0 a70', 'local#0 b30', 'peer#1'],
						'1/2'
					)
				],
				sorted(['a 0', 'b 220']),
				sorted(['a 340', 'b 0'])
			)
		);
		expect(I(3)).to.deep.equal(
			view(
				2n,
				[funding(sorted(['a 340/70', 'b 0/250']), ['local#1'], '2/1')],
				sorted(['a 340', 'b 0']),
				sorted(['a 70', 'b 250'])
			)
		);
		// Before the splice's Bitcoin witnesses are kept: its candidate is
		// not live yet, and the view reads the root alone.
		expect(I(4, 2, true)).to.deep.equal(
			view(
				3n,
				[
					funding(
						sorted(['a 340/40', 'b 0/230']),
						['local#1', 'peer#1 a30 b20'],
						'2/2'
					)
				],
				sorted(['a 340', 'b 0']),
				sorted(['a 40', 'b 230'])
			)
		);
		const root = funding(
			sorted(['a 340/40', 'b 0/230']),
			['local#1', 'peer#1 a30 b20'],
			'2/2'
		);
		const candidate = funding(
			sorted(['a 340/30', 'b 0/230']),
			['local#1', 'peer#1 a30 b20'],
			'2/2'
		);
		expect(I(4, 2)).to.deep.equal(
			view(
				3n,
				[root, candidate],
				sorted(['a 340', 'b 0']),
				sorted(['a 30', 'b 230'])
			)
		);
		expect(A(4, 2)).to.deep.equal(
			view(
				3n,
				[
					funding(
						sorted(['a 40/340', 'b 230/0']),
						['peer#1', 'local#1 a30 b20'],
						'2/2'
					),
					funding(
						sorted(['a 30/340', 'b 230/0']),
						['peer#1', 'local#1 a30 b20'],
						'2/2'
					)
				],
				sorted(['a 30', 'b 230']),
				sorted(['a 340', 'b 0'])
			)
		);
		// After the last round, which the world signs and never secures: its
		// agreement is kept at height 4 and no receipt, so the head stays 3.
		expect(
			short(profileChannelView(at(5, 'I', 2).store, channelId, []))
		).to.deep.equal(I(4, 2));
		expect(
			short(profileChannelView(at(5, 'A', 2).store, channelId, []))
		).to.deep.equal(A(4, 2));
		expect(
			profileUpdateHead(at(5, 'I', 2).store, channelId.toString('hex'), 1n)
		).to.include({
			stateNumber: 3n
		});
	});

	it('V1b: takes the least over only the issuances every live funding holds: an issuance one funding lacks counts as none and leaves free and peer', () => {
		const id = (byte: number): Buffer => Buffer.alloc(32, byte);
		const least = profileLeast(
			[
				{
					outpoint: 'root',
					balances: [
						{ assetId: id(0xa), local: 40n, peer: 1n },
						{ assetId: id(0xb), local: 10n, peer: 2n }
					],
					htlcs: [],
					next: { local: 0n, peer: 0n }
				},
				{
					outpoint: 'candidate',
					balances: [
						{ assetId: id(0xb), local: 10n, peer: 3n },
						{ assetId: id(0xc), local: 5n, peer: 4n }
					],
					htlcs: [],
					next: { local: 0n, peer: 0n }
				}
			],
			[]
		);
		expect(least).to.deep.equal({
			issuances: [id(0xb)],
			free: [{ assetId: id(0xb), units: 10n }],
			peer: [{ assetId: id(0xb), units: 2n }]
		});
	});

	it("V2: subtracts the units of this side's offered HTLCs at or past the head's next id, never those below it or received ones, and reads a result below zero as 0 with overcommitted", () => {
		const store = at(3, 'I').store;
		const a = [...names].find(([, n]) => n === 'a')![0];
		const b = [...names].find(([, n]) => n === 'b')![0];
		const pending = [
			infoHtlc(1n, 'offered', [{ assetId: a, units: 5n }]),
			infoHtlc(2n, 'offered', [{ assetId: a, units: 7n }]),
			infoHtlc(0n, 'received', [{ assetId: a, units: 9n }])
		];
		const free = (htlcs: IProfileChannelHtlc[]): string[] =>
			(short(profileChannelView(store, channelId, htlcs)) as { free: string[] })
				.free;
		expect(free(pending)).to.deep.equal(
			free([]).map((row) => (row === 'a 340' ? 'a 333' : row))
		);
		const over = short(
			profileChannelView(store, channelId, [
				infoHtlc(2n, 'offered', [
					{ assetId: a, units: 500n },
					{ assetId: b, units: 1n }
				])
			])
		) as { free: string[]; overcommitted?: boolean };
		expect(over.free.sort()).to.deep.equal(['a 0', 'b 0']);
		expect(over.overcommitted).to.equal(true);
	});

	it('V3: reads a store that throws, a reconciling head and a missing receipt as unreadable, never throwing, and reports each fault', () => {
		const faults: string[] = [];
		const report = (error: unknown): number =>
			faults.push((error as Error).message);
		const throwing = {
			transaction: (): never => {
				throw new Error('disk');
			}
		} as unknown as lightning.LightningStore;
		const empty = {
			issuances: [],
			free: [],
			peer: [],
			unreadable: true
		};
		expect(profileChannelView(throwing, channelId, [], report)).to.deep.include(
			empty
		);
		const ch = channelId.toString('hex');
		const reconciling = copyOf(at(3, 'I').store);
		retainSplice(
			reconciling,
			'active/' + ch,
			pack({
				finalDigest: '00'.repeat(32),
				attempt: '00'.repeat(32),
				outpoint: 'x:0',
				stateNumber: '2',
				blockHash: '00'.repeat(32),
				blockHeight: 1,
				reconciling: true
			})
		);
		expect(
			profileChannelView(reconciling, channelId, [], report)
		).to.deep.include(empty);
		// The head's receipt holds no member for the funding.
		const missing = copyOf(at(3, 'I').store);
		const head = profileUpdateHead(missing, ch, 1n)!;
		const key = `dual-splice/v1/update/${ch}/${head.stateNumber}/${head.digest}/retained`;
		missing.transaction((tx) => {
			const kept = unpack<{ members: { outpoint: string }[] }>(
				unbytes(JSON.parse(tx.get(key)!) as string)
			);
			kept.members[0].outpoint = 'elsewhere:0';
			tx.put(key, JSON.stringify(bytes(pack(kept))));
		});
		expect(profileChannelView(missing, channelId, [], report)).to.deep.include(
			empty
		);
		expect(faults).to.deep.equal([
			'disk',
			'Funding reorganization is awaiting reconciliation',
			'Missing updated holder recovery evidence'
		]);
	});

	it("V4: answers profileChannel with the view in its public form, and nothing for an overlay channel or a channel of the profile with no opening in the store; the world's PIN goldens held through V1's run", () => {
		const restore = withAssetEngine();
		try {
			const made = startedService();
			const overlay = payable(made, 25n).channel.info.channelId;
			const channel = fakeProfileChannel(0x70, KEY.toString('hex'));
			channel.info.channelId = Buffer.from(channelId);
			channel.info.temporaryChannelId = Buffer.from(channelId);
			made.node.channels.push(channel);
			const stranger = fakeProfileChannel(0x71, KEY.toString('hex'));
			made.node.channels.push(stranger);
			const source = at(3, 'I').store;
			const rows = source.transaction((tx) =>
				tx.keys('').map((key): [string, string] => [key, tx.get(key)!])
			);
			made.store.transaction((tx) => {
				for (const [key, value] of rows) tx.put(key, value);
			});
			const seen = made.service.profileChannel(channelId)!;
			expect(seen).to.deep.equal(profileChannelView(made.store, channelId, []));
			expect(seen.channelId).to.deep.equal(channelId);
			expect(seen.initiator).to.equal(true);
			expect(seen.head!.stateNumber).to.equal(2n);
			expect(Buffer.isBuffer(seen.head!.digest)).to.equal(true);
			expect(seen.fundings[0].outpoint).to.match(/^[0-9a-f]{64}:0$/);
			expect(
				seen.issuances.every((id) => Buffer.isBuffer(id) && id.length === 32)
			).to.equal(true);
			expect(Buffer.isBuffer(seen.groupKey) && seen.groupKey.length).to.equal(
				33
			);
			expect(seen.fundings[0].htlcs[0]).to.deep.equal({
				id: 1n,
				offeredBy: 'local',
				paymentHash: seen.fundings[0].htlcs[0].paymentHash,
				allocations: []
			});
			expect(made.service.profileChannel(overlay)).to.equal(undefined);
			expect(made.service.profileChannel(stranger.info.channelId)).to.equal(
				undefined
			);
		} finally {
			restore();
		}
	});

	it('V5: finds the head by point reads of the agreements, never by a scan of the update rows, in at most 2 log2(n) + 3 reads, with heights compared as numbers', () => {
		const backend = fakeBackend();
		let gets = 0;
		const listed: string[] = [];
		const get = backend.get;
		backend.get = (key): string | null => {
			gets++;
			return get(key);
		};
		const list = backend.list;
		backend.list = (prefix): { key: string; value: string }[] => {
			listed.push(prefix);
			return list(prefix);
		};
		const store = lightningStore(backend);
		const ch = '5a'.repeat(32);
		const digest = (n: number): Buffer => Buffer.alloc(32, n);
		const agree = (n: number): void =>
			retainSplice(store, `update/${ch}/${n}/agreement`, digest(n));
		const secure = (n: number): void =>
			retainSplice(
				store,
				`update/${ch}/${n}/${digest(n).toString('hex')}/retained`,
				Buffer.from('{}')
			);
		expect(profileUpdateHead(store, ch, 1n)).to.equal(undefined);
		for (let n = 1; n <= 37; n++) agree(n);
		for (let n = 1; n <= 36; n++) secure(n);
		gets = 0;
		expect(profileUpdateHead(store, ch, 1n)).to.deep.equal({
			stateNumber: 36n,
			digest: digest(36).toString('hex')
		});
		expect(gets).to.be.at.most(Math.floor(2 * Math.log2(37) + 3));
		secure(37);
		gets = 0;
		expect(profileUpdateHead(store, ch, 1n)).to.deep.equal({
			stateNumber: 37n,
			digest: digest(37).toString('hex')
		});
		expect(gets).to.be.at.most(Math.floor(2 * Math.log2(37) + 3));
		expect(listed.filter((prefix) => prefix.includes('update/'))).to.deep.equal(
			[]
		);
		// Heights 9, 10 and 11 secured, as text sorts them 10, 11, 9.
		const other = lightningStore(fakeBackend());
		for (let n = 1; n <= 11; n++)
			retainSplice(other, `update/${ch}/${n}/agreement`, digest(n));
		for (const n of [9, 10, 11])
			retainSplice(
				other,
				`update/${ch}/${n}/${digest(n).toString('hex')}/retained`,
				Buffer.from('{}')
			);
		expect(profileUpdateHead(other, ch, 1n)!.stateNumber).to.equal(11n);
	});

	it('V5b: reads the whole view, its head and its receipt, with no scan of the update rows', () => {
		const backend = fakeBackend();
		const listed: string[] = [];
		const list = backend.list;
		backend.list = (prefix): { key: string; value: string }[] => {
			listed.push(prefix);
			return list(prefix);
		};
		const store = lightningStore(backend);
		const id = Buffer.alloc(32, 0x37);
		profileStore(store, {
			channelId: id,
			initiator: true,
			assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
			head: {
				stateNumber: 37n,
				balances: [{ assetId: FUNDED_ASSET, local: 30n, peer: 70n }],
				next: { local: 3n, peer: 2n }
			}
		});
		listed.length = 0;
		const seen = profileChannelView(store, id, [])!;
		expect(seen.unreadable).to.equal(undefined);
		expect(seen.head!.stateNumber).to.equal(37n);
		expect(seen.free).to.deep.equal([{ assetId: FUNDED_ASSET, units: 30n }]);
		expect(listed.filter((prefix) => prefix.includes('update/'))).to.deep.equal(
			[]
		);
	});
});
