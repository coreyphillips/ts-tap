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

	async putGroup(g: AssetGroupRecord): Promise<void> {
		this.groups.set(g.groupKey, JSON.stringify(g));
	}

	async getGroup(groupKey: string): Promise<AssetGroupRecord | undefined> {
		return parse<AssetGroupRecord>(this.groups.get(groupKey));
	}

	async putAsset(a: OwnedAssetRecord): Promise<void> {
		this.assets.set(`${a.assetId}:${a.scriptKey}`, JSON.stringify(a));
	}

	async listAssets(): Promise<OwnedAssetRecord[]> {
		return [...this.assets.values()].map(
			(s) => JSON.parse(s) as OwnedAssetRecord
		);
	}
}

export class MemoryProofStore implements ProofStore {
	private readonly files = new Map<string, Buffer>();

	async putProofFile(
		assetId: string,
		scriptKey: string,
		file: Buffer
	): Promise<void> {
		this.files.set(`${assetId}:${scriptKey}`, Buffer.from(file));
	}

	async getProofFile(
		assetId: string,
		scriptKey: string
	): Promise<Buffer | undefined> {
		const f = this.files.get(`${assetId}:${scriptKey}`);
		return f && Buffer.from(f);
	}
}

export const memoryMintStores = (): MintStores => ({
	batches: new MemoryMintBatchStore(),
	assets: new MemoryAssetStore(),
	proofs: new MemoryProofStore()
});
