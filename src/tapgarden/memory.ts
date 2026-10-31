import { prepareAssetTransition } from './transition';
import type { AssetTransition } from './interface';
import type {
	AssetGroupRecord,
	AssetStore,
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
	private readonly assets = new Map<string, string>();

	/** Apply with no await point so readers cannot see a subset of a shared anchor. */
	async commitTransition(
		transition: AssetTransition,
		proofs: MemoryProofStore
	): Promise<boolean> {
		const records = prepareAssetTransition(
			transition,
			[...this.assets.values()].map(
				(raw) => JSON.parse(raw) as OwnedAssetRecord
			)
		);
		if (!records) return false;
		const encoded = records.map(
			(record) =>
				[
					`${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`,
					JSON.stringify(record)
				] as const
		);
		const files = transition.outputs.map((output) => ({
			...output,
			file: Buffer.from(output.file)
		}));
		for (const [key, value] of encoded) this.assets.set(key, value);
		for (const { record, file } of files)
			void proofs.putProofFile(
				record.assetId,
				record.scriptKey,
				file,
				record.anchorOutPoint
			);
		return true;
	}

	async putGroup(g: AssetGroupRecord): Promise<void> {
		this.groups.set(g.groupKey, JSON.stringify(g));
	}

	async getGroup(groupKey: string): Promise<AssetGroupRecord | undefined> {
		return parse<AssetGroupRecord>(this.groups.get(groupKey));
	}

	async putAsset(a: OwnedAssetRecord): Promise<void> {
		const key = `${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
		const existing = parse<OwnedAssetRecord>(this.assets.get(key));
		const value = { ...a, ...(existing?.spent ? { spent: true } : {}) };
		if (existing?.reservedBy && !value.spent && !value.reservedBy)
			value.reservedBy = existing.reservedBy;
		this.assets.set(key, JSON.stringify(value));
	}

	async reserveAssets(
		parcelId: string,
		expected: readonly OwnedAssetRecord[]
	): Promise<boolean> {
		const updates: [string, OwnedAssetRecord][] = [];
		for (const e of expected) {
			const key = `${e.assetId}:${e.scriptKey}:${e.anchorOutPoint}`;
			const current = parse<OwnedAssetRecord>(this.assets.get(key));
			if (
				!current ||
				current.spent ||
				current.watchOnly ||
				current.asset !== e.asset ||
				!!current.spent !== !!e.spent ||
				(current.reservedBy && current.reservedBy !== parcelId)
			)
				return false;
			updates.push([key, { ...current, reservedBy: parcelId }]);
		}
		// No awaits between compare and write: all reservations are atomic.
		for (const [key, value] of updates)
			this.assets.set(key, JSON.stringify(value));
		return true;
	}

	async listAssets(): Promise<OwnedAssetRecord[]> {
		return [...this.assets.values()].map(
			(s) => JSON.parse(s) as OwnedAssetRecord
		);
	}

	async releaseAssets(
		parcelId: string,
		expected: readonly OwnedAssetRecord[]
	): Promise<boolean> {
		const updates: [string, OwnedAssetRecord][] = [];
		for (const record of expected) {
			const key = `${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;
			const current = parse<OwnedAssetRecord>(this.assets.get(key));
			if (
				!current ||
				current.spent ||
				current.watchOnly ||
				current.asset !== record.asset ||
				!!current.spent !== !!record.spent ||
				(current.reservedBy && current.reservedBy !== parcelId)
			)
				return false;
			updates.push([key, { ...current, reservedBy: undefined }]);
		}
		for (const [key, value] of updates)
			this.assets.set(key, JSON.stringify(value));
		return true;
	}
}

export class MemoryProofStore implements ProofStore {
	private readonly files = new Map<string, Buffer>();

	async putProofFile(
		assetId: string,
		scriptKey: string,
		file: Buffer,
		anchorOutPoint?: string
	): Promise<void> {
		this.files.set(
			`${assetId}:${scriptKey}:${anchorOutPoint ?? ''}`,
			Buffer.from(file)
		);
	}

	async getProofFile(
		assetId: string,
		scriptKey: string,
		anchorOutPoint?: string
	): Promise<Buffer | undefined> {
		const prefix = `${assetId}:${scriptKey}:`;
		const f =
			anchorOutPoint === undefined
				? [...this.files.entries()]
						.filter(([k]) => k.startsWith(prefix))
						.pop()?.[1]
				: this.files.get(`${prefix}${anchorOutPoint}`);
		return f && Buffer.from(f);
	}
}

export const memoryMintStores = (): MintStores => {
	const assets = new MemoryAssetStore(),
		proofs = new MemoryProofStore();
	return {
		batches: new MemoryMintBatchStore(),
		assets,
		proofs,
		commitAssetTransition: (transition) =>
			assets.commitTransition(transition, proofs)
	};
};
