# Stores

A host keeps five flow stores (`tapfreighter.FreighterStores`: batches,
assets, proofs, parcels, receives) and a key index counter
(`store.KeyIndexStore`) for each wallet and network. They travel together:
restore or rebuild them as one set.

## The definition of a correct store

`store.runStoreConformance` is the contract. A store that passes it meets
every rule the minter and freighter rely on; the prose in the interfaces only
explains why. Run it in your own test suite against your store:

```ts
import { store } from 'ts-tap';

await store.runStoreConformance({
	open: async () => openMyStores(freshDatabase()),
	// Close `set` and open new store objects over the same data, as a
	// restarted process would. Without it the restart checks are skipped.
	reopen: async (set) => {
		await closeMyStores(set);
		return openMyStores(sameDatabaseAs(set));
	}
});
```

It rejects with `ERR_STORE_CONFORMANCE` and names every failed rule.
`store.storeConformanceChecks(harness)` returns the same checks one by one,
for a test framework to run as separate tests. CI runs them against the
in-memory stores and the reference store below
(`tests/unit/store_conformance.test.ts`).

The suite is stricter than the interface comments on one point: each list
call must return exactly what its filter matches. Callers filter again, so
a store that ignores a filter still works, but every send then reads every
record.

## The reference durable store

`store.keyValueStores(backend)` implements every store and the key index
counter over any `store.KeyValueBackend`:

```ts
interface KeyValueBackend {
	get(key: string): Promise<string | undefined>;
	keys(prefix: string): Promise<string[]>;
	write(writes: { key: string; value?: string }[]): Promise<void>;
}
```

`write` must apply all its puts and deletes atomically and durably. For
storage that only has atomic single-key writes, such as MMKV or AsyncStorage,
wrap it with `store.openJournaledBackend`, which journals each write and
finishes a write cut short by a crash when it is next opened. Open the
journal once per process.

[`examples/sqlite.ts`](../examples/sqlite.ts) is a backend over one SQLite
file using Node's built-in `node:sqlite`. Example 7 in `examples/run.ts`
broadcasts from a separate process over that file and completes the mint
and send after reopening it.

`keyValueStores` runs every read-modify-write, `reserveNext` included, one
at a time per backend object, and no further. Keep one backend object open
over the data at a time, as example 7 does by closing the file before
another process opens it. Two open at once can hand out the same key
index, and a shared `FlowLock` does not prevent it because the lock does
not cover `reserveNext`.

## Key layout

Every variable part of a key is `encodeURIComponent`-encoded, so it holds
no `/`. An asset's identity is `assetId:scriptKey:anchorOutPoint`.

| Key                                        | Value                                       |
| ------------------------------------------ | ------------------------------------------- |
| `batch/<id>`                               | `MintBatch` JSON                            |
| `group/<groupKey>`                         | `AssetGroupRecord` JSON                     |
| `asset/<identity>`                         | `OwnedAssetRecord` JSON                     |
| `asset.anchor/<anchorOutPoint>/<identity>` | empty: index                                |
| `asset.group/<groupKey>/<identity>`        | empty: index                                |
| `asset.unspent/<identity>`                 | empty: index                                |
| `asset.reserved/<parcelId>/<identity>`     | empty: index                                |
| `proof/<identity>`                         | proof file, hex                             |
| `parcel/<id>`                              | `SendParcel` JSON                           |
| `parcel.active/<id>`                       | empty: index                                |
| `parcel.unburied/<id>`                     | empty: index                                |
| `receive/<id>`                             | `ReceiveRecord` JSON                        |
| `receive.key/<x-only internal key>/<id>`   | empty: index                                |
| `keyindex/<family>`                        | next index, decimal                         |
| `journal`                                  | write in progress (journaled backends only) |

Records are JSON: byte fields hex, amounts decimal strings. `listAssets`
reads the `asset/<assetId>:` prefix for an asset ID, and an index for an
anchor, group or unspent-only filter. `listParcels` and `listReceives` use
their indexes the same way.

## What is written together

Each of these is one `write` call, so after a crash either all of it is
there or none of it:

- `putAsset`: the record and every index entry it gains or loses. An
  upsert keeps `spent` once set, and keeps the stored `reservedBy` and
  `reservedAt` while the record is unspent.
- `reserveAssets`: every expected record with `reservedBy` and `reservedAt`
  set, and their index entries. A record the parcel already holds keeps its
  first `reservedAt`. Nothing is written if any record is missing, spent,
  watch-only, changed, or held by another parcel.
- `releaseAssets`: every record the parcel holds, with `reservedBy` and
  `reservedAt` cleared, and their index entries.
- `putParcel` and `putReceive`: the record and the index entries it gains
  or loses.
- `commitAssetTransition`, on the stores object beside `assets` and
  `proofs`: every input record with `spent` set and its reservation
  cleared, every output record, the index entries of both and every output
  proof file. It resolves false and writes nothing when the transition does
  not fit what is stored. A channel funding stores its confirmed
  transaction through it, so `lightning.FundingWallet` needs it.
  `tapgarden.prepareAssetTransition` does the checks and returns the
  records to write, for a store that is not built on `keyValueStores`.
- `reserveNext`: the counter, before the index is returned.

`putBatch`, `putGroup` and `putProofFile` write one key each.
