import type {
	AssetFilter,
	AssetGroupRecord,
	AssetStore,
	AssetTransition,
	MintBatch,
	MintBatchStore,
	OwnedAssetRecord,
	ProofStore
} from '../tapgarden/interface';
import { assetMatches } from '../tapgarden/query';
import {
	prepareAssetTransition,
	suspendedAssetWrites
} from '../tapgarden/transition';
import type {
	FreighterStores,
	ParcelFilter,
	ReceiveFilter,
	ReceiveRecord,
	ReceiveStore,
	SendParcel,
	SendParcelStore
} from '../tapfreighter/interface';
import { parcelMatches, receiveMatches } from '../tapfreighter/query';
import type { KeyIndexStore } from './keys';

/** One put, or a delete when `value` is undefined. */
export interface KeyValueWrite {
	key: string;
	value?: string;
}

/**
 * The storage keyValueStores needs. Keys and values are strings. See
 * docs/stores.md for the key layout.
 */
export interface KeyValueBackend {
	get(key: string): Promise<string | undefined>;
	/** Every stored key that starts with `prefix`, in any order. */
	keys(prefix: string): Promise<string[]>;
	/**
	 * Applies every write together: once it resolves all of them are
	 * durable, and after a crash either all or none are visible. A backend
	 * without multi-key transactions gets this from openJournaledBackend.
	 */
	write(writes: readonly KeyValueWrite[]): Promise<void>;
}

/** A Map as a backend. Pass the same Map again to reopen its data. */
export const memoryKeyValueBackend = (
	data: Map<string, string> = new Map()
): KeyValueBackend => ({
	get: async (key) => data.get(key),
	keys: async (prefix) => [...data.keys()].filter((k) => k.startsWith(prefix)),
	write: async (writes) => {
		for (const { key, value } of writes)
			if (value === undefined) data.delete(key);
			else data.set(key, value);
	}
});

/** Storage whose single-key writes are atomic and durable, such as MMKV. */
export interface SimpleKeyValue {
	get(key: string): Promise<string | undefined>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every stored key that starts with `prefix`, in any order. */
	keys(prefix: string): Promise<string[]>;
}

/** Holds a write in progress. No key of keyValueStores starts with it. */
export const JOURNAL_KEY = 'journal';

type Serial = <T>(fn: () => Promise<T>) => Promise<T>;
const serial = (): Serial => {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(fn: () => Promise<T>): Promise<T> => {
		const run = tail.then(fn);
		tail = run.catch(() => undefined);
		return run;
	};
};

/**
 * Makes multi-key writes atomic over storage that only has single-key
 * ones: each write is saved under JOURNAL_KEY before it is applied, and a
 * write left there by a crash is applied when the storage is next opened.
 * Open it once per process: two journals over one storage share the key.
 */
export const openJournaledBackend = async (
	kv: SimpleKeyValue
): Promise<KeyValueBackend> => {
	const apply = async (writes: readonly KeyValueWrite[]): Promise<void> => {
		for (const { key, value } of writes)
			if (value === undefined) await kv.delete(key);
			else await kv.set(key, value);
		await kv.delete(JOURNAL_KEY);
	};
	const recover = async (): Promise<void> => {
		const pending = await kv.get(JOURNAL_KEY);
		if (pending !== undefined) await apply(JSON.parse(pending));
	};
	await recover();
	const one = serial();
	// A failed write can leave half of it applied, with the rest only in the
	// journal. Finish it before anything reads, or a later write replaces
	// the journal and the rest is lost.
	let failed = false;
	const finish = async (): Promise<void> => {
		if (!failed) return;
		await recover();
		failed = false;
	};
	return {
		get: async (key): Promise<string | undefined> => {
			if (failed) await one(finish);
			return kv.get(key);
		},
		keys: async (prefix): Promise<string[]> => {
			if (failed) await one(finish);
			return (await kv.keys(prefix)).filter((k) => k !== JOURNAL_KEY);
		},
		write: (writes) =>
			one(async () => {
				await finish();
				try {
					await kv.set(JOURNAL_KEY, JSON.stringify(writes));
					await apply(writes);
				} catch (error) {
					failed = true;
					throw error;
				}
			})
	};
};

// Every variable part of a key is URI-encoded, so it holds no '/'.
const enc = encodeURIComponent;
const K = {
	batch: 'batch/',
	group: 'group/',
	asset: 'asset/',
	assetByAnchor: 'asset.anchor/',
	assetByGroup: 'asset.group/',
	assetUnspent: 'asset.unspent/',
	assetReserved: 'asset.reserved/',
	proof: 'proof/',
	parcel: 'parcel/',
	parcelActive: 'parcel.active/',
	parcelUnburied: 'parcel.unburied/',
	receive: 'receive/',
	receiveByKey: 'receive.key/',
	keyIndex: 'keyindex/'
} as const;

const identity = (
	assetId: string,
	scriptKey: string,
	anchorOutPoint: string
): string => `${assetId}:${scriptKey}:${anchorOutPoint}`;
const assetIdentity = (a: OwnedAssetRecord): string =>
	identity(a.assetId, a.scriptKey, a.anchorOutPoint);

// Index entries have an empty value. The record's key ends each one.
const assetIndexes = (a: OwnedAssetRecord | undefined): string[] => {
	if (!a) return [];
	const id = enc(assetIdentity(a));
	const out = [`${K.assetByAnchor}${enc(a.anchorOutPoint)}/${id}`];
	if (a.groupKey !== undefined)
		out.push(`${K.assetByGroup}${enc(a.groupKey)}/${id}`);
	if (!a.spent) out.push(`${K.assetUnspent}${id}`);
	if (a.reservedBy !== undefined)
		out.push(`${K.assetReserved}${enc(a.reservedBy)}/${id}`);
	return out;
};
const parcelIndexes = (p: SendParcel | undefined): string[] => {
	if (!p) return [];
	const out: string[] = [];
	if (parcelMatches(p, { activeOnly: true }))
		out.push(`${K.parcelActive}${enc(p.id)}`);
	if (parcelMatches(p, { unburiedOnly: true }))
		out.push(`${K.parcelUnburied}${enc(p.id)}`);
	return out;
};
const receiveIndexes = (r: ReceiveRecord | undefined): string[] =>
	r
		? [`${K.receiveByKey}${enc(r.anchorKey.pubKey.slice(2))}/${enc(r.id)}`]
		: [];

/** Writes `record` at `key` and moves its index entries from `before` to `after`. */
const recordWrites = (
	key: string,
	record: unknown,
	before: string[],
	after: string[]
): KeyValueWrite[] => [
	{ key, value: JSON.stringify(record) },
	...before.filter((k) => !after.includes(k)).map((k) => ({ key: k })),
	...after
		.filter((k) => !before.includes(k))
		.map((k) => ({ key: k, value: '' }))
];

const lastPart = (key: string): string =>
	decodeURIComponent(key.slice(key.lastIndexOf('/') + 1));

const mutexes = new WeakMap<KeyValueBackend, Serial>();

export interface KeyValueStores {
	stores: FreighterStores;
	keyIndexes: KeyIndexStore;
}

/**
 * Every flow store and the key index counter over one backend: the
 * reference durable store. Records are JSON, proof files hex. Every
 * read-modify-write runs one at a time per backend object, and each writes
 * its record and index entries in one backend write. Keep one backend
 * object open over the data at a time: two can hand out the same key
 * index, and a FlowLock does not cover reserveNext.
 */
export const keyValueStores = (backend: KeyValueBackend): KeyValueStores => {
	let mutex = mutexes.get(backend);
	if (!mutex) {
		mutex = serial();
		mutexes.set(backend, mutex);
	}
	const locked = mutex;
	const read = async <T>(key: string): Promise<T | undefined> => {
		const s = await backend.get(key);
		return s === undefined ? undefined : (JSON.parse(s) as T);
	};
	const readAll = async <T>(keys: string[]): Promise<T[]> =>
		(await Promise.all(keys.map((k) => read<T>(k)))).filter(
			(r): r is Awaited<T> => r !== undefined
		) as T[];
	const scan = async <T>(prefix: string): Promise<T[]> =>
		readAll<T>(await backend.keys(prefix));
	// Records named by the last part of each index key under `prefix`.
	const viaIndex = async <T>(
		prefix: string,
		recordPrefix: string
	): Promise<T[]> =>
		readAll<T>(
			(await backend.keys(prefix)).map((k) => recordPrefix + enc(lastPart(k)))
		);
	const assetKey = (id: string): string => K.asset + enc(id);

	const batches: MintBatchStore = {
		putBatch: (b: MintBatch) =>
			backend.write([{ key: K.batch + enc(b.id), value: JSON.stringify(b) }]),
		getBatch: (id) => read<MintBatch>(K.batch + enc(id)),
		listBatches: () => scan<MintBatch>(K.batch)
	};

	const putAssetRecords = (
		updates: [OwnedAssetRecord | undefined, OwnedAssetRecord][]
	): Promise<void> =>
		backend.write(
			updates.flatMap(([before, after]) =>
				recordWrites(
					assetKey(assetIdentity(after)),
					after,
					assetIndexes(before),
					assetIndexes(after)
				)
			)
		);

	const assets: AssetStore = {
		putGroup: (g: AssetGroupRecord) =>
			backend.write([
				{ key: K.group + enc(g.groupKey), value: JSON.stringify(g) }
			]),
		getGroup: (groupKey) => read<AssetGroupRecord>(K.group + enc(groupKey)),
		putAsset: (a) =>
			locked(async () => {
				const before = await read<OwnedAssetRecord>(assetKey(assetIdentity(a)));
				const after: OwnedAssetRecord = {
					...a,
					...(before?.spent ? { spent: true } : {})
				};
				if (!after.spent) {
					after.reservedBy = before?.reservedBy;
					after.reservedAt = before?.reservedAt;
				}
				// JSON drops undefined fields, so the index must too.
				const stored = JSON.parse(JSON.stringify(after)) as OwnedAssetRecord;
				await putAssetRecords([[before, stored]]);
			}),
		getAsset: (assetId, scriptKey, anchorOutPoint) =>
			read<OwnedAssetRecord>(
				assetKey(identity(assetId, scriptKey, anchorOutPoint))
			),
		listAssets: async (f: AssetFilter = {}) => {
			let rows: OwnedAssetRecord[];
			if (f.assetId !== undefined) rows = await scan(assetKey(`${f.assetId}:`));
			else if (f.anchorOutPoint !== undefined)
				rows = await viaIndex(
					`${K.assetByAnchor}${enc(f.anchorOutPoint)}/`,
					K.asset
				);
			else if (f.groupKey !== undefined)
				rows = await viaIndex(`${K.assetByGroup}${enc(f.groupKey)}/`, K.asset);
			else if (f.unspentOnly) rows = await viaIndex(K.assetUnspent, K.asset);
			else rows = await scan(K.asset);
			return rows.filter((r) => assetMatches(r, f));
		},
		reserveAssets: (parcelId, expected, reservedAt) =>
			locked(async () => {
				const updates: [OwnedAssetRecord, OwnedAssetRecord][] = [];
				for (const e of expected) {
					const current = await read<OwnedAssetRecord>(
						assetKey(assetIdentity(e))
					);
					if (
						!current ||
						current.spent ||
						current.watchOnly ||
						current.asset !== e.asset ||
						!!current.spent !== !!e.spent ||
						(current.reservedBy !== undefined &&
							current.reservedBy !== parcelId)
					)
						return false;
					if (current.reservedBy !== parcelId)
						updates.push([
							current,
							JSON.parse(
								JSON.stringify({ ...current, reservedBy: parcelId, reservedAt })
							) as OwnedAssetRecord
						]);
				}
				await putAssetRecords(updates);
				return true;
			}),
		releaseAssets: (parcelId) =>
			locked(async () => {
				const held = await viaIndex<OwnedAssetRecord>(
					`${K.assetReserved}${enc(parcelId)}/`,
					K.asset
				);
				await putAssetRecords(
					held
						.filter((r) => r.reservedBy === parcelId)
						.map((r) => {
							const after = { ...r };
							delete after.reservedBy;
							delete after.reservedAt;
							return [r, after];
						})
				);
			})
	};

	const proofs: ProofStore = {
		putProofFile: (assetId, scriptKey, file, anchorOutPoint) =>
			backend.write([
				{
					key: K.proof + enc(identity(assetId, scriptKey, anchorOutPoint)),
					value: file.toString('hex')
				}
			]),
		getProofFile: async (assetId, scriptKey, anchorOutPoint) => {
			const hex = await backend.get(
				K.proof + enc(identity(assetId, scriptKey, anchorOutPoint))
			);
			return hex === undefined ? undefined : Buffer.from(hex, 'hex');
		}
	};

	const commitAssetTransition = (
		transition: AssetTransition
	): Promise<boolean> =>
		locked(async () => {
			// The stored record of every input and output, and every record at
			// an input's anchor: all prepareAssetTransition reads.
			const keys = new Set(
				[
					...transition.inputs,
					...(transition.jointInputs ?? []),
					...transition.outputs.map((output) => output.record)
				].map((record) => assetKey(assetIdentity(record)))
			);
			for (const anchor of new Set(
				[...transition.inputs, ...(transition.jointInputs ?? [])].map(
					(record) => record.anchorOutPoint
				)
			))
				for (const key of await backend.keys(
					`${K.assetByAnchor}${enc(anchor)}/`
				))
					keys.add(K.asset + enc(lastPart(key)));
			const writes = prepareAssetTransition(
				transition,
				await readAll<OwnedAssetRecord>([...keys])
			);
			if (!writes) return false;
			// One write: the records, their index entries and the proof files.
			await backend.write([
				...writes.flatMap(({ before, after }) =>
					recordWrites(
						assetKey(assetIdentity(after)),
						after,
						assetIndexes(before),
						assetIndexes(after)
					)
				),
				...transition.outputs.map(({ record, file }) => ({
					key: K.proof + enc(assetIdentity(record)),
					value: file.toString('hex')
				}))
			]);
			return true;
		});

	const suspendAssetOutputs = (
		expected: readonly OwnedAssetRecord[]
	): Promise<boolean> =>
		locked(async () => {
			const keys = expected.map((r) => assetKey(assetIdentity(r)));
			const writes = suspendedAssetWrites(
				expected,
				await readAll<OwnedAssetRecord>(keys)
			);
			if (!writes) return false;
			await backend.write(
				writes.flatMap(({ before, after }) =>
					recordWrites(
						assetKey(assetIdentity(after)),
						after,
						assetIndexes(before),
						assetIndexes(after)
					)
				)
			);
			return true;
		});
	const parcels: SendParcelStore = {
		putParcel: (p) =>
			locked(async () => {
				const key = K.parcel + enc(p.id);
				const stored = JSON.parse(JSON.stringify(p)) as SendParcel;
				await backend.write(
					recordWrites(
						key,
						stored,
						parcelIndexes(await read<SendParcel>(key)),
						parcelIndexes(stored)
					)
				);
			}),
		getParcel: (id) => read<SendParcel>(K.parcel + enc(id)),
		listParcels: async (f: ParcelFilter = {}) => {
			const rows = f.activeOnly
				? await viaIndex<SendParcel>(K.parcelActive, K.parcel)
				: f.unburiedOnly
					? await viaIndex<SendParcel>(K.parcelUnburied, K.parcel)
					: await scan<SendParcel>(K.parcel);
			return rows.filter((p) => parcelMatches(p, f));
		}
	};

	const receives: ReceiveStore = {
		putReceive: (r) =>
			locked(async () => {
				const key = K.receive + enc(r.id);
				await backend.write(
					recordWrites(
						key,
						r,
						receiveIndexes(await read<ReceiveRecord>(key)),
						receiveIndexes(r)
					)
				);
			}),
		getReceive: (id) => read<ReceiveRecord>(K.receive + enc(id)),
		listReceives: async (f: ReceiveFilter = {}) => {
			const rows =
				f.internalKey !== undefined
					? await viaIndex<ReceiveRecord>(
							`${K.receiveByKey}${enc(f.internalKey)}/`,
							K.receive
						)
					: await scan<ReceiveRecord>(K.receive);
			return rows.filter((r) => receiveMatches(r, f));
		}
	};

	const keyIndexes: KeyIndexStore = {
		reserveNext: (family) =>
			locked(async () => {
				const key = K.keyIndex + enc(String(family));
				const index = Number((await backend.get(key)) ?? '0');
				await backend.write([{ key, value: String(index + 1) }]);
				return index;
			})
	};

	return {
		stores: {
			batches,
			assets,
			proofs,
			parcels,
			receives,
			suspendAssetOutputs,
			commitAssetTransition
		},
		keyIndexes
	};
};
