const parse = <T>(s: string | undefined): T | undefined =>
	s === undefined ? undefined : (JSON.parse(s) as T);

/**
 * Records kept as JSON beside one parsed copy, which filters read, so a
 * filtered listing copies out only the records it returns.
 */
export class IndexedRecords<R> {
	private readonly rows = new Map<string, { json: string; record: R }>();
	get(key: string): R | undefined {
		return parse<R>(this.rows.get(key)?.json);
	}
	set(key: string, value: R): void {
		const json = JSON.stringify(value);
		this.rows.set(key, { json, record: JSON.parse(json) as R });
	}
	/** `match` sees the stored value, which it must not change. */
	list(match: (r: R) => boolean = () => true): R[] {
		const out: R[] = [];
		for (const { json, record } of this.rows.values())
			if (match(record)) out.push(JSON.parse(json) as R);
		return out;
	}
	keys(match: (r: R) => boolean): string[] {
		return [...this.rows].filter(([, v]) => match(v.record)).map(([k]) => k);
	}
}
