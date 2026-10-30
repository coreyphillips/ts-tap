import { lightning, TapError } from 'ts-tap';

/** The synchronous metadata transaction API provided by Beignet storage. */
export interface BeignetLightningMetadataStore {
	loadMetadata(key: string): string | null;
	saveMetadata(key: string, value: string): void;
	transaction<T>(operation: () => T): T;
}

/** Uses the same durable backend as channel state and its wire outbox. */
export class BeignetLightningStore implements lightning.LightningStore {
	private active = false;
	private readonly namespace: string;
	constructor(
		private readonly backend: BeignetLightningMetadataStore,
		namespace = 'tap/native/v1'
	) {
		if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(namespace))
			throw new TapError(
				lightning.LightningErrorCode.Storage,
				'invalid store namespace'
			);
		this.namespace = namespace;
	}
	transaction<T>(operation: (tx: lightning.LightningStoreTransaction) => T): T {
		const fail = (message: string): never => {
			throw new TapError(lightning.LightningErrorCode.Storage, message);
		};
		if (this.active) return fail('nested asset store transaction');
		this.active = true;
		let usable = true;
		const check = (): void => {
			if (!usable) fail('transaction has ended');
		};
		try {
			return this.backend.transaction(() => {
				const manifestKey = `${this.namespace}/index`;
				const raw = this.backend.loadMetadata(manifestKey);
				let parsed: unknown;
				try {
					parsed = raw === null ? [] : JSON.parse(raw);
				} catch {
					return fail('invalid store manifest');
				}
				if (
					!Array.isArray(parsed) ||
					parsed.length > 65536 ||
					parsed.some((k) => typeof k !== 'string' || k.length > 1024) ||
					new Set(parsed).size !== parsed.length
				)
					return fail('invalid store manifest');
				const keys = new Set<string>(parsed);
				const staged = new Map<string, string | undefined>();
				const storageKey = (key: string): string =>
					`${this.namespace}/value/${Buffer.from(key, 'utf8').toString('hex')}`;
				const result = operation({
					get: (key) => {
						check();
						if (!keys.has(key)) return undefined;
						if (staged.has(key)) return staged.get(key);
						const value = this.backend.loadMetadata(storageKey(key));
						if (value === null) return fail('missing asset store value');
						return value;
					},
					put: (key, value) => {
						check();
						if (!key || key.length > 1024 || typeof value !== 'string')
							fail('invalid asset store value');
						if (!keys.has(key) && keys.size >= 65536)
							fail('asset store capacity exceeded');
						keys.add(key);
						staged.set(key, value);
					},
					remove: (key) => {
						check();
						keys.delete(key);
						staged.set(key, undefined);
					},
					keys: (prefix) => {
						check();
						return [...keys].filter((k) => k.startsWith(prefix)).sort();
					}
				});
				if (result && typeof (result as { then?: unknown }).then === 'function')
					return fail('transaction callback must be synchronous');
				for (const [key, value] of staged)
					this.backend.saveMetadata(storageKey(key), value ?? '');
				if (staged.size)
					this.backend.saveMetadata(
						manifestKey,
						JSON.stringify([...keys].sort())
					);
				return result;
			});
		} finally {
			usable = false;
			this.active = false;
		}
	}
}
