import { memoryMintStores } from '../tapgarden/memory';
import type { MintStores } from '../tapgarden/interface';
import type {
	FreighterStores,
	SendParcel,
	PendingAnchor,
	MailboxRecord,
	ReceiveRecord
} from './interface';

class JsonStore<T extends { id: string }> {
	private readonly records = new Map<string, string>();
	async put(record: T): Promise<void> {
		this.records.set(record.id, JSON.stringify(record));
	}
	async get(id: string): Promise<T | undefined> {
		const v = this.records.get(id);
		return v === undefined ? undefined : (JSON.parse(v) as T);
	}
	async list(): Promise<T[]> {
		return [...this.records.values()].map((v) => JSON.parse(v) as T);
	}
	async remove(id: string): Promise<void> {
		this.records.delete(id);
	}
}
export class MemorySendParcelStore extends JsonStore<SendParcel> {
	putParcel(record: SendParcel): Promise<void> {
		return this.put(record);
	}
	getParcel(id: string): Promise<SendParcel | undefined> {
		return this.get(id);
	}
	listParcels(): Promise<SendParcel[]> {
		return this.list();
	}
}
export class MemoryPendingAnchorStore extends JsonStore<PendingAnchor> {
	putAnchor(record: PendingAnchor): Promise<void> {
		return this.put(record);
	}
	getAnchor(id: string): Promise<PendingAnchor | undefined> {
		return this.get(id);
	}
	listAnchors(): Promise<PendingAnchor[]> {
		return this.list();
	}
}
export class MemoryMailboxStore extends JsonStore<MailboxRecord> {
	putMailbox(record: MailboxRecord): Promise<void> {
		return this.put(record);
	}
	getMailbox(id: string): Promise<MailboxRecord | undefined> {
		return this.get(id);
	}
	removeMailbox(id: string): Promise<void> {
		return this.remove(id);
	}
}
export class MemoryReceiveStore extends JsonStore<ReceiveRecord> {
	putReceive(record: ReceiveRecord): Promise<void> {
		return this.put(record);
	}
	getReceive(id: string): Promise<ReceiveRecord | undefined> {
		return this.get(id);
	}
	listReceives(): Promise<ReceiveRecord[]> {
		return this.list();
	}
}
export const memoryFreighterStores = (
	mint: MintStores = memoryMintStores()
): FreighterStores => ({
	...mint,
	parcels: new MemorySendParcelStore(),
	anchors: new MemoryPendingAnchorStore(),
	mailboxes: new MemoryMailboxStore(),
	receives: new MemoryReceiveStore()
});
