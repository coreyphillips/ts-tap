import { expect } from 'chai';
import { lightningStore } from '../src/lightning';
import { codeOf, fakeBackend } from './lightning-fakes';

describe('lightningStore over an extension backend', () => {
	it('keeps every row under the prefix and reads it back', () => {
		const backend = fakeBackend();
		const store = lightningStore(backend, 'tap/ln/');
		store.transaction((tx) => {
			tx.put('quote/b', '2');
			tx.put('quote/a', '1');
			tx.put('invoice/x', '3');
		});
		expect([...backend.rows.keys()].sort()).to.deep.equal([
			'tap/ln/invoice/x',
			'tap/ln/quote/a',
			'tap/ln/quote/b'
		]);
		backend.rows.set('other/quote/z', 'not ours');
		expect(
			store.transaction((tx) => ({
				a: tx.get('quote/a'),
				none: tx.get('quote/none'),
				keys: tx.keys('quote/')
			}))
		).to.deep.equal({ a: '1', none: undefined, keys: ['quote/a', 'quote/b'] });
		store.transaction((tx) => tx.remove('quote/a'));
		expect(backend.rows.has('tap/ln/quote/a')).to.equal(false);
		expect(backend.rows.get('other/quote/z')).to.equal('not ours');
	});

	it('uses ln/ when no prefix is given', () => {
		const backend = fakeBackend();
		lightningStore(backend).transaction((tx) => tx.put('k', 'v'));
		expect(backend.rows.get('ln/k')).to.equal('v');
	});

	it('undoes every write of a transaction that throws', () => {
		const backend = fakeBackend();
		const store = lightningStore(backend);
		store.transaction((tx) => tx.put('kept', '1'));
		expect(() =>
			store.transaction((tx) => {
				tx.put('kept', '2');
				tx.put('new', '3');
				throw new Error('stop');
			})
		).to.throw('stop');
		expect([...backend.rows]).to.deep.equal([['ln/kept', '1']]);
	});

	it('refuses a callback that returns a promise, and keeps none of its writes', () => {
		const backend = fakeBackend();
		const store = lightningStore(backend);
		expect(
			codeOf(() =>
				store.transaction((tx) => {
					tx.put('k', 'v');
					return Promise.resolve();
				})
			)
		).to.equal('ERR_LIGHTNING_STORAGE');
		expect(backend.rows.size).to.equal(0);
	});

	it("refuses a transaction inside another, its own or the backend's", () => {
		const backend = fakeBackend();
		const store = lightningStore(backend);
		expect(
			codeOf(() =>
				store.transaction(() => store.transaction((tx) => tx.put('k', 'v')))
			)
		).to.equal('ERR_LIGHTNING_STORAGE');
		expect(
			codeOf(() =>
				backend.transaction(() => store.transaction((tx) => tx.put('k', 'v')))
			)
		).to.equal('ERR_LIGHTNING_STORAGE');
		expect(backend.rows.size).to.equal(0);
		// The refusals leave the store usable.
		store.transaction((tx) => tx.put('k', 'v'));
		expect(backend.rows.get('ln/k')).to.equal('v');
	});

	it('refuses the use of a transaction after it has ended', () => {
		const store = lightningStore(fakeBackend());
		let kept: { get(key: string): string | undefined } | undefined;
		store.transaction((tx) => {
			kept = tx;
		});
		expect(codeOf(() => kept!.get('k'))).to.equal('ERR_LIGHTNING_STORAGE');
	});

	it('reports a failure of the backend as a storage error with its cause', () => {
		const backend = fakeBackend();
		const store = lightningStore(backend);
		backend.broken = 'set';
		let caught: { code?: string; cause?: unknown } | undefined;
		try {
			store.transaction((tx) => tx.put('k', 'v'));
		} catch (error) {
			caught = error as { code?: string; cause?: unknown };
		}
		expect(caught?.code).to.equal('ERR_LIGHTNING_STORAGE');
		expect((caught?.cause as Error).message).to.equal('disk');
		backend.broken = 'get';
		expect(codeOf(() => store.transaction((tx) => tx.get('k')))).to.equal(
			'ERR_LIGHTNING_STORAGE'
		);
		backend.broken = 'transaction';
		expect(codeOf(() => store.transaction(() => 1))).to.equal(
			'ERR_LIGHTNING_STORAGE'
		);
	});

	it('refuses a prefix or a key the engine would refuse', () => {
		const backend = fakeBackend();
		for (const prefix of [
			'',
			'ln',
			'LN/',
			'/ln/',
			'a b/',
			'x'.repeat(64) + '/'
		])
			expect(
				codeOf(() => lightningStore(backend, prefix)),
				prefix
			).to.equal('ERR_LIGHTNING_STORAGE');
		const store = lightningStore(backend, 'tap/ln/');
		for (const key of ['', 'a\u0000b', 'a￿b', 'k'.repeat(506)])
			expect(
				codeOf(() => store.transaction((tx) => tx.put(key, 'v'))),
				JSON.stringify(key.slice(0, 8))
			).to.equal('ERR_LIGHTNING_STORAGE');
		// The longest key the engine takes, with the prefix.
		store.transaction((tx) => tx.put('k'.repeat(505), 'v'));
		expect([...backend.rows.keys()][0]).to.have.length(512);
		expect(
			codeOf(() =>
				store.transaction((tx) => tx.put('k', 1 as unknown as string))
			)
		).to.equal('ERR_LIGHTNING_STORAGE');
		expect(
			codeOf(() => store.transaction((tx) => tx.keys('k'.repeat(506))))
		).to.equal('ERR_LIGHTNING_STORAGE');
	});
});
