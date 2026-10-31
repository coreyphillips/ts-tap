import { lightning, tapgarden, tapfreighter, TapError } from 'ts-tap';
import type { KeyIndexStore } from './keys';

/** Persist key counters in the same database as native asset channel state. */
export class PersistentKeyIndexStore implements KeyIndexStore {
	constructor(private readonly store: lightning.LightningStore) {}
	async reserveNext(family: number): Promise<number> {
		if (!Number.isInteger(family) || family < 0 || family >= 0x80000000)
			throw new TapError(
				lightning.LightningErrorCode.Storage,
				'invalid key family'
			);
		return this.store.transaction((tx) => {
			const key = `wallet/key-index/${family}`;
			const value = tx.get(key);
			const index = value === undefined ? 0 : Number(value);
			if (
				!Number.isInteger(index) ||
				index < 0 ||
				index >= 0x80000000 ||
				(value !== undefined && String(index) !== value)
			)
				throw new TapError(
					lightning.LightningErrorCode.Storage,
					'invalid or exhausted key index'
				);
			tx.put(key, String(index + 1));
			return index;
		});
	}
}
const parse = <T>(raw: string | undefined): T | undefined =>
	raw === undefined ? undefined : (JSON.parse(raw) as T);
const assetKey = (record: tapgarden.OwnedAssetRecord): string =>
	`wallet/asset/${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;

/** Durable onchain and channel funding stores, including atomic asset reservations. */
export const persistentFreighterStores = (
	store: lightning.LightningStore
): tapfreighter.FreighterStores => {
	const put = async (
		prefix: string,
		id: string,
		value: unknown
	): Promise<void> => {
		store.transaction((tx) => tx.put(prefix + id, JSON.stringify(value)));
	};
	const get = async <T>(prefix: string, id: string): Promise<T | undefined> =>
		store.transaction((tx) => parse<T>(tx.get(prefix + id)));
	const list = async <T>(prefix: string): Promise<T[]> =>
		store.transaction((tx) =>
			tx.keys(prefix).map((key) => parse<T>(tx.get(key))!)
		);
	const reserve = async (
		owner: string,
		records: readonly tapgarden.OwnedAssetRecord[],
		release: boolean
	): Promise<boolean> =>
		store.transaction((tx) => {
			if (!owner || new Set(records.map(assetKey)).size !== records.length)
				return false;
			const updates: tapgarden.OwnedAssetRecord[] = [];
			for (const expected of records) {
				const current = parse<tapgarden.OwnedAssetRecord>(
					tx.get(assetKey(expected))
				);
				if (
					!current ||
					current.spent ||
					current.watchOnly ||
					current.asset !== expected.asset ||
					!!current.spent !== !!expected.spent ||
					(current.reservedBy && current.reservedBy !== owner)
				)
					return false;
				updates.push({ ...current, reservedBy: release ? undefined : owner });
			}
			for (const record of updates)
				tx.put(assetKey(record), JSON.stringify(record));
			return true;
		});
	return {
		commitAssetTransition: async (transition) =>
			store.transaction((tx) => {
				const current = tx
					.keys('wallet/asset/')
					.map((key) => parse<tapgarden.OwnedAssetRecord>(tx.get(key))!);
				const updates = tapgarden.prepareAssetTransition(transition, current);
				if (!updates) return false;
				for (const record of updates)
					tx.put(assetKey(record), JSON.stringify(record));
				for (const { record, file } of transition.outputs) {
					const key = `wallet/proof/${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;
					tx.put(key, file.toString('hex'));
					tx.put(
						`wallet/proof-latest/${record.assetId}:${record.scriptKey}`,
						key
					);
				}
				return true;
			}),
		batches: {
			putBatch: (value) => put('wallet/batch/', value.id, value),
			getBatch: (id) => get('wallet/batch/', id),
			listBatches: () => list('wallet/batch/')
		},
		assets: {
			putGroup: (value) => put('wallet/group/', value.groupKey, value),
			getGroup: (id) => get('wallet/group/', id),
			putAsset: async (record) => {
				store.transaction((tx) => {
					const key = assetKey(record);
					const previous = parse<tapgarden.OwnedAssetRecord>(tx.get(key));
					const value = {
						...record,
						...(previous?.spent ? { spent: true } : {})
					};
					if (previous?.reservedBy && !value.spent && !value.reservedBy)
						value.reservedBy = previous.reservedBy;
					tx.put(key, JSON.stringify(value));
				});
			},
			listAssets: () => list('wallet/asset/'),
			reserveAssets: (owner, records) => reserve(owner, records, false),
			releaseAssets: (owner, records) => reserve(owner, records, true)
		},
		proofs: {
			putProofFile: async (id, scriptKey, file, outpoint) => {
				store.transaction((tx) => {
					const prefix = `wallet/proof/${id}:${scriptKey}:`;
					const key = prefix + (outpoint ?? '');
					tx.put(key, file.toString('hex'));
					tx.put(`wallet/proof-latest/${id}:${scriptKey}`, key);
				});
			},
			getProofFile: async (id, scriptKey, outpoint) =>
				store.transaction((tx) => {
					const key =
						outpoint === undefined
							? tx.get(`wallet/proof-latest/${id}:${scriptKey}`)
							: `wallet/proof/${id}:${scriptKey}:${outpoint}`;
					const raw = key === undefined ? undefined : tx.get(key);
					return raw === undefined ? undefined : Buffer.from(raw, 'hex');
				})
		},
		parcels: {
			putParcel: (value) => put('wallet/parcel/', value.id, value),
			getParcel: (id) => get('wallet/parcel/', id),
			listParcels: () => list('wallet/parcel/')
		},
		anchors: {
			putAnchor: (value) => put('wallet/anchor/', value.id, value),
			getAnchor: (id) => get('wallet/anchor/', id),
			listAnchors: () => list('wallet/anchor/')
		},
		mailboxes: {
			putMailbox: (value) => put('wallet/mailbox/', value.id, value),
			getMailbox: (id) => get('wallet/mailbox/', id),
			removeMailbox: async (id) => {
				store.transaction((tx) => tx.remove('wallet/mailbox/' + id));
			}
		},
		receives: {
			putReceive: (value) => put('wallet/receive/', value.id, value),
			getReceive: (id) => get('wallet/receive/', id),
			listReceives: () => list('wallet/receive/')
		}
	};
};
