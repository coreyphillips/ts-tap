import { expect } from 'chai';
import {
	DualConversionHost,
	conversionDirection,
	parentOutPoint,
	spliceRole
} from '../src/lightning-dual-conversion';
import {
	conversionAttemptKey,
	conversionNamespace,
	conversionReleaseKey,
	conversionReservation,
	readConversionAttempt,
	requireLiveConversion,
	type ConversionAttemptRecord
} from '../src/lightning-dual-conversion-store';
import type { IAssetConversionContext } from '../src/lightning-engine';
import { lightningStore, type AssetLightningWallet } from '../src/lightning';
import { fakeBackend, fakeWallet, KEY, tick } from './lightning-fakes';

const PEER = KEY.toString('hex');
const OTHER_PEER = '03' + KEY.subarray(1).toString('hex');
const CHANNEL = 'cd'.repeat(32);
const ATTEMPT = Buffer.alloc(32, 0xa1);
const ID = ATTEMPT.toString('hex');
/** A txid whose bytes all differ, so a reversal shows. */
const TXID = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
	'hex'
);
const POLICY = { feerateMarginPerKw: 250 };

const context = (
	over: Partial<IAssetConversionContext> = {}
): IAssetConversionContext => ({
	channelId: CHANNEL,
	peer: PEER,
	attempt: ATTEMPT,
	isInitiator: true,
	isOpener: false,
	parent: {
		txid: TXID,
		outputIndex: 1,
		stateNumber: '7',
		type: 'asset',
		channelType: 'ab'.repeat(4)
	},
	direction: 'to-plain',
	...over
});
const record = (
	over: Partial<ConversionAttemptRecord> = {}
): ConversionAttemptRecord => ({
	version: 1,
	attempt: ID,
	channelId: CHANNEL,
	peer: PEER,
	isInitiator: true,
	isOpener: false,
	direction: 'to-bitcoin',
	parent: context().parent,
	state: 'verified',
	...over
});

interface World {
	backend: ReturnType<typeof fakeBackend>;
	store: ReturnType<typeof lightningStore>;
	/** A host over the same store, as one made after a restart. */
	host(onError?: (error: unknown) => void): DualConversionHost;
	/** Every row under the namespace, by its key in the store. */
	rows(): Record<string, string>;
	put(key: string, value: unknown): void;
}
const world = (): World => {
	const backend = fakeBackend();
	const store = lightningStore(backend, 'tap/ln/');
	return {
		backend,
		store,
		host: (onError): DualConversionHost =>
			new DualConversionHost(store, POLICY, onError),
		rows: (): Record<string, string> =>
			store.transaction((tx) =>
				Object.fromEntries(
					tx.keys('dual-conversion/').map((key) => [key, tx.get(key)!])
				)
			),
		put: (key, value): void =>
			store.transaction((tx) =>
				tx.put(key, typeof value === 'string' ? value : JSON.stringify(value))
			)
	};
};

interface Recording {
	wallet: AssetLightningWallet;
	/** Each release, its tag, and whether the wallet lock and the marker were held. */
	calls: string[];
	/** Makes the next call of the named release throw. */
	failNext: Set<'funding' | 'assets'>;
	/** While set, the named release waits for it. */
	gate?: Promise<void>;
}
/**
 * A wallet whose releases say what they were called with and in what
 * state, as the wallet lock and the store were when they ran.
 */
const recording = (store: World['store']): Recording => {
	const wallet = fakeWallet();
	const held = new Set<string>();
	const lock = wallet.lock;
	(wallet as { lock: AssetLightningWallet['lock'] }).lock = <T>(
		scope: string,
		fn: () => Promise<T>
	): Promise<T> =>
		lock(scope, async () => {
			held.add(scope);
			try {
				return await fn();
			} finally {
				held.delete(scope);
			}
		});
	const r: Recording = { wallet, calls: [], failNext: new Set() };
	const note = async (
		kind: 'funding' | 'assets',
		tag: string
	): Promise<void> => {
		// The attempt of either tag: the conversion's or its cancel's (#2151 T4b1).
		const attempt = tag.slice(tag.indexOf('/') + 1);
		const marker = store.transaction(
			(tx) => tx.get(conversionReleaseKey(attempt)) !== undefined
		);
		r.calls.push(
			`${kind} ${tag}${held.has('wallet') ? ' locked' : ''}${marker ? ' marked' : ''}`
		);
		if (r.gate) await r.gate;
		if (r.failNext.delete(kind)) throw Error(`${kind} release failed`);
	};
	(
		wallet.anchor as { releaseFunding?(tag: string): Promise<void> }
	).releaseFunding = (tag): Promise<void> => note('funding', tag);
	const assets = wallet.stores.assets;
	const release = assets.releaseAssets!.bind(assets);
	assets.releaseAssets = async (tag): Promise<void> => {
		await note('assets', tag);
		await release(tag);
	};
	return r;
};
/**
 * What a release of `attempt` records, made under the lock with its marker
 * on disk: the attempt's coins, its cancel's added coins (#2151 T4b1), then
 * its units.
 */
const released = (attempt = ID): string[] => [
	`funding dual-conversion/${attempt} locked marked`,
	`funding dual-conversion-cancel/${attempt} locked marked`,
	`assets dual-conversion/${attempt} locked marked`
];
const failure = async (call: Promise<unknown>): Promise<string | undefined> => {
	try {
		await call;
	} catch (error) {
		return (error as Error).message;
	}
	return undefined;
};

describe('the conversion host of the wallet (#2151 T1a)', () => {
	describe('S1: the store', () => {
		it('names its rows and the reservation tag', () => {
			expect(conversionNamespace).to.equal('dual-conversion/v1/');
			expect(conversionAttemptKey(ID)).to.equal(
				'dual-conversion/v1/attempt/' + ID
			);
			expect(conversionReleaseKey(ID)).to.equal(
				'dual-conversion/v1/release/' + ID
			);
			expect(conversionReservation(ID)).to.equal('dual-conversion/' + ID);
		});

		it('reads a record back as written, and nothing for an attempt it has none of', () => {
			const w = world();
			w.put(conversionAttemptKey(ID), record({ reason: 'gone' }));
			w.store.transaction((tx) => {
				expect(readConversionAttempt(tx, ID)).to.deep.equal(
					record({ reason: 'gone' })
				);
				// With the rate and the taker's units verify keeps (#2151 T2a).
				const kept = record({
					rate: { coefficient: '100000', scale: 2 },
					takerUnits: '0'
				});
				tx.put(conversionAttemptKey(ID), JSON.stringify(kept));
				expect(readConversionAttempt(tx, ID)).to.deep.equal(kept);
				expect(readConversionAttempt(tx, 'ef'.repeat(32))).to.equal(undefined);
			});
		});

		it('refuses a row this build cannot read', () => {
			const short = 'abcd';
			for (const [attempt, raw] of [
				[ID, '{'],
				[ID, 'null'],
				[ID, '7'],
				[ID, JSON.stringify(record({ version: 2 as 1 }))],
				[ID, JSON.stringify(record({ attempt: 'ef'.repeat(32) }))],
				[ID, JSON.stringify(record({ state: 'done' as 'verified' }))],
				[ID, JSON.stringify(record({ channelId: 'cd' }))],
				[ID, JSON.stringify(record({ channelId: 'CD'.repeat(32) }))],
				// The rate and the taker's units verify keeps (#2151 T2a).
				...[
					{ rate: null },
					{ rate: 'x' },
					{ rate: { coefficient: '0', scale: 0 } },
					{ rate: { coefficient: '01', scale: 0 } },
					{ rate: { coefficient: 5, scale: 0 } },
					{ rate: { coefficient: '5', scale: -1 } },
					{ rate: { coefficient: '5', scale: 256 } },
					{ rate: { coefficient: '5', scale: 1.5 } },
					{ takerUnits: '-1' },
					{ takerUnits: '01' },
					{ takerUnits: 7 }
				].map((over) => [ID, JSON.stringify(record(over as never))]),
				[short, JSON.stringify(record({ attempt: short }))]
			]) {
				const w = world();
				w.put(conversionAttemptKey(attempt), raw);
				expect(() =>
					w.store.transaction((tx) => readConversionAttempt(tx, attempt))
				).to.throw('Unreadable asset conversion record');
			}
		});
	});

	describe('L1: the tombstone rule', () => {
		it('refuses an abandoned attempt inside a transaction, and passes an unknown or a verified one', async () => {
			const w = world();
			expect(
				w.store.transaction((tx) => requireLiveConversion(tx, ID))
			).to.equal(undefined);
			w.put(conversionAttemptKey(ID), record());
			expect(
				w.store.transaction((tx) => requireLiveConversion(tx, ID))
			).to.deep.equal(record());
			await w.host().abandonConversion(context(), 'gone');
			expect(() =>
				w.store.transaction((tx) => requireLiveConversion(tx, ID))
			).to.throw('Asset conversion attempt was abandoned');
		});

		it('leaves a tombstone for an attempt it never heard of, so no later part lands', async () => {
			const w = world();
			await w.host().abandonConversion(context(), 'planner still running');
			expect(() =>
				w.store.transaction((tx) => requireLiveConversion(tx, ID))
			).to.throw('Asset conversion attempt was abandoned');
		});
	});

	describe('M1: meeting the engine and the core', () => {
		it("maps the engine's direction to the core's spelling", () => {
			expect(conversionDirection('to-plain')).to.equal('to-bitcoin');
			expect(conversionDirection('to-bitcoin')).to.equal('to-bitcoin');
			expect(conversionDirection('to-asset')).to.equal('to-asset');
			expect(() => conversionDirection('to-gold')).to.throw(
				'Unknown asset conversion direction'
			);
		});

		it("names a side of the terms by this attempt's splice role", () => {
			const rows = [false, true].flatMap((isOpener) =>
				[false, true].map((isInitiator) => [
					isOpener,
					isInitiator,
					spliceRole({ isOpener, isInitiator }, 'opener'),
					spliceRole({ isOpener, isInitiator }, 'acceptor')
				])
			);
			expect(rows).to.deep.equal([
				[false, false, 'initiator', 'acceptor'],
				[false, true, 'acceptor', 'initiator'],
				[true, false, 'acceptor', 'initiator'],
				[true, true, 'initiator', 'acceptor']
			]);
		});

		it('gives the parent as the core takes an outpoint, in wire order', () => {
			const outpoint = parentOutPoint(context());
			expect(outpoint.index).to.equal(1);
			expect(outpoint.hash.toString('hex')).to.equal(
				Buffer.from(TXID, 'hex').reverse().toString('hex')
			);
			expect(outpoint.hash[0]).to.equal(31);
		});
	});

	describe('abandonConversion', () => {
		it('A1: before a start, writes the tombstone and the marker and releases nothing; a repeat changes nothing; a long reason is cut', async () => {
			const w = world();
			const r = recording(w.store);
			const host = w.host();
			const call = host.abandonConversion(context(), 'peer went away');
			// On disk before the call has resolved.
			const rows = w.rows();
			await call;
			expect(rows).to.deep.equal(w.rows());
			expect(rows).to.deep.equal({
				[conversionAttemptKey(ID)]: JSON.stringify(
					record({ state: 'abandoned', reason: 'peer went away' })
				),
				[conversionReleaseKey(ID)]: '{"version":1}'
			});
			await host.abandonConversion(context(), 'another reason');
			expect(w.rows()).to.deep.equal(rows);
			expect(r.calls).to.deep.equal([]);
			const long = 'x'.repeat(300);
			const attempt = Buffer.alloc(32, 0xb2);
			await host.abandonConversion(
				context({ attempt, direction: 'to-asset', isOpener: true }),
				long
			);
			expect(
				w.store.transaction((tx) =>
					readConversionAttempt(tx, attempt.toString('hex'))
				)
			).to.deep.equal(
				record({
					attempt: attempt.toString('hex'),
					direction: 'to-asset',
					isOpener: true,
					state: 'abandoned',
					reason: long.slice(0, 256)
				})
			);
		});

		it('A1: keeps a verified record, its first reason only, as it abandons it', async () => {
			const w = world();
			w.put(conversionAttemptKey(ID), record({ direction: 'to-asset' }));
			await w.host().abandonConversion(context(), 'first');
			await w.host().abandonConversion(context(), 'second');
			expect(
				w.store.transaction((tx) => readConversionAttempt(tx, ID))
			).to.deep.equal(
				record({ direction: 'to-asset', state: 'abandoned', reason: 'first' })
			);
		});

		it('A2: after a start, writes before it waits for the wallet lock, releases under it with the tag, then drops the marker; a repeat calls nothing', async () => {
			const w = world();
			const r = recording(w.store);
			const host = w.host();
			await host.attach(r.wallet);
			let free!: () => void;
			const holding = r.wallet.lock(
				'wallet',
				() => new Promise<void>((resolve) => (free = resolve))
			);
			await tick();
			const call = host.abandonConversion(context(), 'tx_abort');
			// A repeat while the release is owed waits for it too.
			const repeat = host.abandonConversion(context(), 'tx_abort again');
			expect(w.rows()).to.deep.equal({
				[conversionAttemptKey(ID)]: JSON.stringify(
					record({ state: 'abandoned', reason: 'tx_abort' })
				),
				[conversionReleaseKey(ID)]: '{"version":1}'
			});
			await tick();
			expect(r.calls).to.deep.equal([]);
			free();
			await holding;
			await call;
			await repeat;
			expect(r.calls).to.deep.equal(released());
			expect(w.rows()).to.have.keys(conversionAttemptKey(ID));
			await host.abandonConversion(context(), 'once more');
			expect(r.calls).to.deep.equal(released());
		});

		it('A3: a host after a restart releases what an abandon before its start owed, once; a detach lets the marker in hand finish and leaves the rest', async () => {
			const w = world();
			await w.host().abandonConversion(context(), 'ended by a restart');
			const second = recording(w.store);
			await w.host().attach(second.wallet);
			expect(second.calls).to.deep.equal(released());
			expect(w.rows()).to.have.keys(conversionAttemptKey(ID));
			const third = recording(w.store);
			await w.host().attach(third.wallet);
			expect(third.calls).to.deep.equal([]);

			const a = Buffer.alloc(32, 0xc1);
			const b = Buffer.alloc(32, 0xc2);
			const host = w.host();
			await host.abandonConversion(context({ attempt: a }), 'a');
			await host.abandonConversion(context({ attempt: b }), 'b');
			const r = recording(w.store);
			let open!: () => void;
			r.gate = new Promise<void>((resolve) => (open = resolve));
			const pass = host.attach(r.wallet);
			for (let i = 0; i < 100 && !r.calls.length; i++) await tick();
			// The pass holds the first marker: its funding release waits.
			expect(r.calls).to.have.length(1);
			host.detach();
			open();
			await pass;
			expect(r.calls).to.deep.equal(released(a.toString('hex')));
			expect(Object.keys(w.rows()).sort()).to.deep.equal(
				[
					conversionAttemptKey(ID),
					conversionAttemptKey(a.toString('hex')),
					conversionAttemptKey(b.toString('hex')),
					conversionReleaseKey(b.toString('hex'))
				].sort()
			);
			// Detached, an abandon is answered from the store alone.
			await host.abandonConversion(context({ attempt: b }), 'b again');
			expect(r.calls).to.deep.equal(released(a.toString('hex')));
			r.gate = undefined;
			await host.attach(r.wallet);
			expect(r.calls).to.deep.equal([
				...released(a.toString('hex')),
				...released(b.toString('hex'))
			]);
			expect(w.rows()).not.to.have.property(
				conversionReleaseKey(b.toString('hex'))
			);
		});

		it('A4: refuses another channel or peer for a recorded attempt, and a malformed context, writing nothing', async () => {
			for (const state of ['verified', 'abandoned'] as const) {
				const w = world();
				w.put(conversionAttemptKey(ID), record({ state }));
				const before = w.rows();
				for (const other of [
					{ channelId: 'ef'.repeat(32) },
					{ peer: OTHER_PEER }
				])
					expect(
						await failure(w.host().abandonConversion(context(other), 'x'))
					).to.equal('Cannot abandon another conversion attempt');
				expect(w.rows()).to.deep.equal(before);
			}
			const w = world();
			for (const bad of [
				{ channelId: 'cd'.repeat(31) },
				{ channelId: 'CD'.repeat(32) },
				// Each reads as the right hex once made a string.
				{ channelId: [CHANNEL] as unknown as string },
				{ attempt: Buffer.alloc(31) },
				{ attempt: new Uint8Array(32) as Buffer },
				{ peer: PEER.slice(2) },
				{ peer: PEER.toUpperCase() },
				{ peer: [PEER] as unknown as string },
				{ direction: 'to-gold' as 'to-asset' }
			])
				expect(
					await failure(w.host().abandonConversion(context(bad), 'x'))
				).to.equal('Invalid asset conversion context');
			expect(w.rows()).to.deep.equal({});
		});

		it('A5: a failed release rejects the call and keeps the marker; the next attach releases it, and a failure there reaches onError', async () => {
			const w = world();
			const r = recording(w.store);
			const host = w.host();
			await host.attach(r.wallet);
			r.failNext.add('assets');
			expect(await failure(host.abandonConversion(context(), 'x'))).to.equal(
				'assets release failed'
			);
			expect(r.calls).to.deep.equal(released());
			expect(w.rows()).to.have.property(conversionReleaseKey(ID));
			host.detach();
			await host.attach(r.wallet);
			expect(r.calls).to.deep.equal([...released(), ...released()]);
			expect(w.rows()).not.to.have.property(conversionReleaseKey(ID));

			w.put(conversionReleaseKey(ID), { version: 1 });
			const errors: unknown[] = [];
			const given: unknown[] = [];
			const again = w.host((error) => errors.push(error));
			const failing = recording(w.store);
			failing.failNext.add('funding');
			await again.attach(failing.wallet, (error) => given.push(error));
			expect(given.map((e) => (e as Error).message)).to.deep.equal([
				'funding release failed'
			]);
			expect(errors).to.deep.equal([]);
			expect(w.rows()).to.have.property(conversionReleaseKey(ID));
			// Without onError at the start, the host's own is told.
			again.detach();
			failing.failNext.add('funding');
			await again.attach(failing.wallet);
			expect(errors.map((e) => (e as Error).message)).to.deep.equal([
				'funding release failed'
			]);
			expect(w.rows()).to.have.property(conversionReleaseKey(ID));
		});

		it('A5: a repeat while the service runs retries a release still owed, and keeps the first reason', async () => {
			const w = world();
			const r = recording(w.store);
			const host = w.host();
			await host.attach(r.wallet);
			r.failNext.add('funding');
			expect(
				await failure(host.abandonConversion(context(), 'first'))
			).to.equal('funding release failed');
			const failed = released().slice(0, 1);
			expect(r.calls).to.deep.equal(failed);
			expect(w.rows()).to.have.property(conversionReleaseKey(ID));
			await host.abandonConversion(context(), 'second');
			expect(r.calls).to.deep.equal([...failed, ...released()]);
			expect(w.rows()).to.deep.equal({
				[conversionAttemptKey(ID)]: JSON.stringify(
					record({ state: 'abandoned', reason: 'first' })
				)
			});
		});

		it('A5: a pass that cannot read the store says so to onError and resolves, since start() does not wait for it', async () => {
			const w = world();
			await w.host().abandonConversion(context(), 'x');
			const r = recording(w.store);
			const errors: unknown[] = [];
			w.backend.broken = 'transaction';
			try {
				await w.host().attach(r.wallet, (error) => errors.push(error));
			} finally {
				w.backend.broken = undefined;
			}
			expect(errors).to.have.length(1);
			expect(r.calls).to.deep.equal([]);
			expect(w.rows()).to.have.property(conversionReleaseKey(ID));
		});

		it('A5: a pass goes on past a marker whose release fails, and keeps only that marker', async () => {
			const w = world();
			const host = w.host();
			const [a, b] = [0xc1, 0xc2].map((byte) =>
				Buffer.alloc(32, byte).toString('hex')
			);
			for (const id of [a, b])
				await host.abandonConversion(
					context({ attempt: Buffer.from(id, 'hex') }),
					id
				);
			const r = recording(w.store);
			r.failNext.add('funding');
			const errors: unknown[] = [];
			await host.attach(r.wallet, (error) => errors.push(error));
			expect(errors.map((e) => (e as Error).message)).to.deep.equal([
				'funding release failed'
			]);
			expect(r.calls).to.deep.equal([released(a)[0], ...released(b)]);
			expect(Object.keys(w.rows()).sort()).to.deep.equal(
				[
					conversionAttemptKey(a),
					conversionAttemptKey(b),
					conversionReleaseKey(a)
				].sort()
			);
		});

		it('A6: deletes the parts of the attempt it abandons, and no other row', async () => {
			const w = world();
			const other = 'ef'.repeat(32);
			const kept = {
				[conversionAttemptKey(other)]: JSON.stringify(
					record({ attempt: other })
				),
				[conversionAttemptKey(other) + '/terms']: '"other terms"',
				[conversionNamespace + 'digest/' + '12'.repeat(32)]: '"released"',
				[conversionNamespace + 'era/' + CHANNEL]: '"head"'
			};
			for (const [key, value] of Object.entries(kept)) w.put(key, value);
			w.put(conversionAttemptKey(ID), record({ state: 'prepared' }));
			for (const part of ['terms', 'plan', 'exits/local'])
				w.put(conversionAttemptKey(ID) + '/' + part, '"part"');
			await w.host().abandonConversion(context(), 'dropped');
			expect(w.rows()).to.deep.equal({
				...kept,
				[conversionAttemptKey(ID)]: JSON.stringify(
					record({ state: 'abandoned', reason: 'dropped' })
				),
				[conversionReleaseKey(ID)]: '{"version":1}'
			});
		});

		it('refuses to abandon over a record it cannot read, and releases nothing', async () => {
			const w = world();
			w.put(conversionAttemptKey(ID), { version: 2 });
			const before = w.rows();
			expect(
				await failure(w.host().abandonConversion(context(), 'x'))
			).to.equal('Unreadable asset conversion record');
			expect(w.rows()).to.deep.equal(before);
		});
	});
});
