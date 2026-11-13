import { expect } from 'chai';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { memoryFreighterStores } from '../../src/tapfreighter';
import type { OwnedAssetRecord } from '../../src/tapgarden';
import {
	JOURNAL_KEY,
	MemoryKeyIndexStore,
	keyValueStores,
	memoryKeyValueBackend,
	openJournaledBackend,
	runStoreConformance,
	storeConformanceChecks,
	type SimpleKeyValue,
	type StoreHarness,
	type StoreSet
} from '../../src/store';
import { openSqliteBackend } from '../../examples/sqlite';

const conformance = (name: string, harness: StoreHarness): Mocha.Suite =>
	describe(`${name} store conformance`, () => {
		for (const c of storeConformanceChecks(harness))
			(c.skip ? it.skip : it)(c.name, () => c.run());
	});

/** A harness that reopens a set by connecting again to the data it was opened over. */
const reopenable = <D>(
	fresh: () => D,
	connect: (data: D) => Promise<{ set: StoreSet; close(): void }>
): StoreHarness => {
	const opened = new WeakMap<StoreSet, { data: D; close(): void }>();
	const open = async (data: D): Promise<StoreSet> => {
		const { set, close } = await connect(data);
		opened.set(set, { data, close });
		return set;
	};
	return {
		open: () => open(fresh()),
		reopen: (set) => {
			const o = opened.get(set)!;
			o.close();
			return open(o.data);
		}
	};
};

const simpleMap = (
	data: Map<string, string>,
	crashAfterSets = Infinity
): SimpleKeyValue => {
	let sets = 0;
	return {
		get: async (k) => data.get(k),
		set: async (k, v) => {
			if (sets++ >= crashAfterSets) throw new Error('crashed');
			data.set(k, v);
		},
		delete: async (k) => {
			data.delete(k);
		},
		keys: async (p) => [...data.keys()].filter((k) => k.startsWith(p))
	};
};

conformance('in-memory', {
	open: () => ({
		stores: memoryFreighterStores(),
		keyIndexes: new MemoryKeyIndexStore()
	})
});

conformance(
	'key-value over a Map',
	reopenable(
		() => new Map<string, string>(),
		async (data) => ({
			set: keyValueStores(memoryKeyValueBackend(data)),
			close: (): void => undefined
		})
	)
);

conformance(
	'key-value journaled over single-key writes',
	reopenable(
		() => new Map<string, string>(),
		async (data) => ({
			set: keyValueStores(await openJournaledBackend(simpleMap(data))),
			close: (): void => undefined
		})
	)
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tap-store-'));
let files = 0;
conformance(
	'key-value over a SQLite file',
	reopenable(
		() => path.join(dir, `${files++}.sqlite`),
		async (file) => {
			const backend = openSqliteBackend(file);
			return { set: keyValueStores(backend), close: () => backend.close() };
		}
	)
);
after(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('store conformance runner', () => {
	it('resolves with every result for a conforming store', async () => {
		const results = await runStoreConformance(() => ({
			stores: memoryFreighterStores(),
			keyIndexes: new MemoryKeyIndexStore()
		}));
		expect(results.every((r) => r.passed)).equal(true);
		expect(results.filter((r) => r.skipped)).length(2);
	});

	it('names each rule a broken store breaks', async () => {
		const stores = (): StoreSet => {
			const set = keyValueStores(memoryKeyValueBackend());
			const records = new Map<string, OwnedAssetRecord>();
			const id = (a: OwnedAssetRecord): string =>
				`${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
			// A blind upsert and a per-record reservation loop: the two
			// mistakes the contract exists to rule out.
			Object.assign(set.stores.assets, {
				putAsset: async (a: OwnedAssetRecord) => {
					records.set(id(a), JSON.parse(JSON.stringify(a)));
				},
				getAsset: async (assetId: string, scriptKey: string, op: string) =>
					records.get(`${assetId}:${scriptKey}:${op}`),
				listAssets: async () => [...records.values()],
				reserveAssets: async (
					parcelId: string,
					expected: readonly OwnedAssetRecord[]
				) => {
					for (const e of expected) {
						const r = records.get(id(e));
						if (!r || r.spent || r.reservedBy) return false;
						await new Promise((resolve) => setImmediate(resolve));
						r.reservedBy = parcelId;
					}
					return true;
				}
			});
			return set;
		};
		const error = await runStoreConformance(stores).then(
			() => undefined,
			(e) => e
		);
		expect(error?.code).equal('ERR_STORE_CONFORMANCE');
		for (const rule of [
			'putAsset never clears spent',
			'putAsset keeps the stored reservation of an unspent record',
			'reserveAssets reserves every record or none',
			'concurrent reserveAssets calls never share a record',
			'records are copies, never live references'
		])
			expect(error.message).include(rule);
	});
});

describe('journaled key-value backend', () => {
	const rows = [1, 2, 3].map(
		(n): OwnedAssetRecord => ({
			assetId: n.toString(16).padStart(64, '0'),
			scriptKey: `02${'11'.repeat(32)}`,
			name: `a${n}`,
			type: 0,
			amount: '1',
			anchorOutPoint: `${'22'.repeat(32)}:0`,
			asset: '00'
		})
	);

	it('applies a write cut short by a crash when it is next opened', async () => {
		const data = new Map<string, string>();
		const { stores } = keyValueStores(
			await openJournaledBackend(simpleMap(data))
		);
		for (const a of rows) await stores.assets.putAsset(a);

		// The journal entry and one record land, then the process dies.
		const crashing = keyValueStores(
			await openJournaledBackend(simpleMap(data, 2))
		);
		await crashing.stores.assets.reserveAssets!('p', rows).then(
			() => expect.fail('the write should have crashed'),
			(e) => expect(e.message).equal('crashed')
		);
		expect(data.has(JOURNAL_KEY)).equal(true);
		const reserved = (): number =>
			[...data.entries()].filter(
				([k, v]) => k.startsWith('asset/') && JSON.parse(v).reservedBy === 'p'
			).length;
		expect(reserved()).equal(1);

		const reopened = keyValueStores(
			await openJournaledBackend(simpleMap(data))
		);
		expect(data.has(JOURNAL_KEY)).equal(false);
		expect(reserved()).equal(3);
		const listed = await reopened.stores.assets.listAssets();
		expect(listed.map((a) => a.reservedBy)).deep.equal(['p', 'p', 'p']);
		expect(await reopened.stores.assets.reserveAssets!('q', rows)).equal(false);
	});

	it('finishes a failed write before the next write replaces its journal', async () => {
		const data = new Map<string, string>();
		const kv = simpleMap(data);
		let failing = false;
		const { stores, keyIndexes } = keyValueStores(
			await openJournaledBackend({
				...kv,
				set: async (k, v) => {
					if (failing && k.startsWith('asset.reserved/')) {
						failing = false;
						throw new Error('transient');
					}
					await kv.set(k, v);
				}
			})
		);
		for (const a of rows) await stores.assets.putAsset(a);
		failing = true;
		await stores.assets.reserveAssets!('p', rows).then(
			() => expect.fail('the write should have failed'),
			(e) => expect(e.message).equal('transient')
		);
		await keyIndexes.reserveNext(212);

		const reopened = keyValueStores(
			await openJournaledBackend(simpleMap(data))
		);
		await reopened.stores.assets.releaseAssets!('p');
		const listed = await reopened.stores.assets.listAssets();
		expect(listed.map((a) => a.reservedBy)).deep.equal([
			undefined,
			undefined,
			undefined
		]);
		expect(await reopened.stores.assets.reserveAssets!('q', rows)).equal(true);
	});
});
