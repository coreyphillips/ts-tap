import { IndexedRecords } from './indexed';
import { assetMatches } from './query';
import {
	prepareAssetTransition,
	suspendedAssetWrites,
	transitionAssetKey
} from './transition';
import type {
	AssetFilter,
	AssetGroupRecord,
	AssetStore,
	AssetTransition,
	MintBatch,
	MintBatchStore,
	MintStores,
	OwnedAssetRecord,
	ProofStore
} from './interface';

// Records are kept as JSON so that a caller never holds a live reference to
// stored state, as with any real store.
const parse = <T>(s: string | undefined): T | undefined =>
	s === undefined ? undefined : (JSON.parse(s) as T);

export class MemoryMintBatchStore implements MintBatchStore {
	private readonly batches = new Map<string, string>();

	async putBatch(b: MintBatch): Promise<void> {
		this.batches.set(b.id, JSON.stringify(b));
	}

	async getBatch(id: string): Promise<MintBatch | undefined> {
		return parse<MintBatch>(this.batches.get(id));
	}

	async listBatches(): Promise<MintBatch[]> {
		return [...this.batches.values()].map((s) => JSON.parse(s) as MintBatch);
	}
}

export class MemoryAssetStore implements AssetStore {
	private readonly groups = new Map<string, string>();
	private readonly assets = new IndexedRecords<OwnedAssetRecord>();

	async putGroup(g: AssetGroupRecord): Promise<void> {
		this.groups.set(g.groupKey, JSON.stringify(g));
	}

	async getGroup(groupKey: string): Promise<AssetGroupRecord | undefined> {
		return parse<AssetGroupRecord>(this.groups.get(groupKey));
	}

	async putAsset(a: OwnedAssetRecord): Promise<void> {
		const key = `${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
		const existing = this.assets.get(key);
		const value = { ...a, ...(existing?.spent ? { spent: true } : {}) };
		if (!value.spent) {
			value.reservedBy = existing?.reservedBy;
			value.reservedAt = existing?.reservedAt;
		}
		this.assets.set(key, value);
	}

	async getAsset(
		assetId: string,
		scriptKey: string,
		anchorOutPoint: string
	): Promise<OwnedAssetRecord | undefined> {
		return this.assets.get(`${assetId}:${scriptKey}:${anchorOutPoint}`);
	}

	async reserveAssets(
		parcelId: string,
		expected: readonly OwnedAssetRecord[],
		reservedAt?: number
	): Promise<boolean> {
		const updates: [string, OwnedAssetRecord][] = [];
		for (const e of expected) {
			const key = `${e.assetId}:${e.scriptKey}:${e.anchorOutPoint}`;
			const current = this.assets.get(key);
			if (
				!current ||
				current.spent ||
				current.watchOnly ||
				current.asset !== e.asset ||
				!!current.spent !== !!e.spent ||
				(current.reservedBy && current.reservedBy !== parcelId)
			)
				return false;
			updates.push([
				key,
				current.reservedBy === parcelId
					? current
					: { ...current, reservedBy: parcelId, reservedAt }
			]);
		}
		// No awaits between compare and write: all reservations are atomic.
		for (const [key, value] of updates) this.assets.set(key, value);
		return true;
	}

	async releaseAssets(parcelId: string): Promise<void> {
		for (const key of this.assets.keys((r) => r.reservedBy === parcelId)) {
			const record = this.assets.get(key)!;
			delete record.reservedBy;
			delete record.reservedAt;
			this.assets.set(key, record);
		}
	}

	async listAssets(filter?: AssetFilter): Promise<OwnedAssetRecord[]> {
		return this.assets.list((r) => assetMatches(r, filter));
	}

	/**
	 * See {@link MintStores.commitAssetTransition}. Nothing is awaited between
	 * the checks and the last write, so no reader sees part of a transition.
	 */
	async suspendAssetOutputs(
		records: readonly OwnedAssetRecord[]
	): Promise<boolean> {
		const writes = suspendedAssetWrites(records, this.assets.list());
		if (!writes) return false;
		for (const { after } of writes)
			this.assets.set(transitionAssetKey(after), after);
		return true;
	}
	async commitTransition(
		transition: AssetTransition,
		proofs: MemoryProofStore
	): Promise<boolean> {
		const writes = prepareAssetTransition(transition, this.assets.list());
		if (!writes) return false;
		for (const { after } of writes)
			this.assets.set(transitionAssetKey(after), after);
		for (const { record, file } of transition.outputs)
			proofs.setProofFile(transitionAssetKey(record), file);
		return true;
	}
}

export class MemoryProofStore implements ProofStore {
	private readonly files = new Map<string, Buffer>();

	/** Stores a copy of `file` under a record's identity, at once. */
	setProofFile(key: string, file: Buffer): void {
		this.files.set(key, Buffer.from(file));
	}

	async putProofFile(
		assetId: string,
		scriptKey: string,
		file: Buffer,
		anchorOutPoint: string
	): Promise<void> {
		this.setProofFile(`${assetId}:${scriptKey}:${anchorOutPoint}`, file);
	}

	async getProofFile(
		assetId: string,
		scriptKey: string,
		anchorOutPoint: string
	): Promise<Buffer | undefined> {
		const f = this.files.get(`${assetId}:${scriptKey}:${anchorOutPoint}`);
		return f && Buffer.from(f);
	}
}

export const memoryMintStores = (): MintStores => {
	const assets = new MemoryAssetStore();
	const proofs = new MemoryProofStore();
	return {
		batches: new MemoryMintBatchStore(),
		assets,
		proofs,
		suspendAssetOutputs: (records) => assets.suspendAssetOutputs(records),
		commitAssetTransition: (transition) =>
			assets.commitTransition(transition, proofs)
	};
};
