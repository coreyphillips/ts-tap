import { DatabaseSync } from 'node:sqlite';

/**
 * A store.KeyValueBackend over one SQLite file, for Node hosts:
 * `store.keyValueStores(openSqliteBackend(path))`. Each write is one
 * transaction, and synchronous=FULL makes it durable before it resolves.
 */
export const openSqliteBackend = (
	path: string
): {
	get(key: string): Promise<string | undefined>;
	keys(prefix: string): Promise<string[]>;
	write(writes: readonly { key: string; value?: string }[]): Promise<void>;
	close(): void;
} => {
	const db = new DatabaseSync(path);
	db.exec(`PRAGMA journal_mode = WAL;
		PRAGMA synchronous = FULL;
		CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;`);
	const get = db.prepare('SELECT value FROM kv WHERE key = ?');
	// Keys are URI-encoded ASCII, so every key with the prefix sorts below
	// the prefix followed by U+FFFF.
	const LAST = String.fromCharCode(0xffff);
	const range = db.prepare('SELECT key FROM kv WHERE key >= ? AND key < ?');
	const put = db.prepare(
		'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
	);
	const del = db.prepare('DELETE FROM kv WHERE key = ?');
	return {
		get: async (key) => (get.get(key) as { value: string } | undefined)?.value,
		keys: async (prefix) =>
			(range.all(prefix, `${prefix}${LAST}`) as { key: string }[]).map(
				(r) => r.key
			),
		write: async (writes) => {
			db.exec('BEGIN IMMEDIATE');
			try {
				for (const { key, value } of writes)
					if (value === undefined) del.run(key);
					else put.run(key, value);
				db.exec('COMMIT');
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		},
		close: () => db.close()
	};
};
