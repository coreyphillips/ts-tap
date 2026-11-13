import { IndexedRecords } from '../tapgarden/indexed';
import { memoryMintStores } from '../tapgarden/memory';
import type { MintStores } from '../tapgarden/interface';
import type {
	FreighterStores,
	ParcelFilter,
	ReceiveFilter,
	ReceiveRecord,
	ReceiveStore,
	SendParcel,
	SendParcelStore
} from './interface';
import { parcelMatches, receiveMatches } from './query';

export class MemorySendParcelStore implements SendParcelStore {
	private readonly records = new IndexedRecords<SendParcel>();
	async putParcel(record: SendParcel): Promise<void> {
		this.records.set(record.id, record);
	}
	async getParcel(id: string): Promise<SendParcel | undefined> {
		return this.records.get(id);
	}
	async listParcels(filter?: ParcelFilter): Promise<SendParcel[]> {
		return this.records.list((p) => parcelMatches(p, filter));
	}
}
export class MemoryReceiveStore implements ReceiveStore {
	private readonly records = new IndexedRecords<ReceiveRecord>();
	async putReceive(record: ReceiveRecord): Promise<void> {
		this.records.set(record.id, record);
	}
	async getReceive(id: string): Promise<ReceiveRecord | undefined> {
		return this.records.get(id);
	}
	async listReceives(filter?: ReceiveFilter): Promise<ReceiveRecord[]> {
		return this.records.list((r) => receiveMatches(r, filter));
	}
}
export const memoryFreighterStores = (
	mint: MintStores = memoryMintStores()
): FreighterStores => ({
	...mint,
	parcels: new MemorySendParcelStore(),
	receives: new MemoryReceiveStore()
});
