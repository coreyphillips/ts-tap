import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as native from 'beignet/lightning';
import { asset, type lightning, proof, TapError } from 'ts-tap';
import * as entry from '../src/lightning';
import { encodeAssetFunding } from '../src/lightning-channel';
import {
	codeOf,
	conversionRevert,
	conversionRevertRow,
	conversionWallet,
	engineStatesItsOwnContract,
	fakeBackend,
	fakeChannel,
	fakeNode,
	fakeWallet,
	KEY,
	rejection,
	startedService,
	tick,
	withAssetEngine,
	type FakeBackend,
	type Started
} from './lightning-fakes';

const PEER = KEY.toString('hex');
const fetchProvenance = async (): Promise<never> => {
	throw new Error('not reached in this test');
};
const funded = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
const ASSET = asset.assetId(funded.asset);
/** Channel data funded with a real asset, so the channel counts for it. */
const fundedData = encodeAssetFunding({
	channel: {
		fundedAssets: [
			{ assetId: ASSET, amount: funded.asset.amount, proof: funded }
		],
		decimalDisplay: 0
	},
	destination: {
		btcInternalKey: KEY,
		assetInternalKey: KEY,
		scriptKeys: new Map()
	},
	stxo: true,
	spender: true
});

describe('what the host of the Lightning entry can rely on', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	const start = startedService;
	describe('an open that is given up', () => {
		it('spends its ID: opening under it again is refused as cancelled', async () => {
			const { service } = start();
			const id = Buffer.alloc(32, 8);
			expect(await service.cancelChannel(id)).to.equal(true);
			expect(
				await rejection(
					service.openChannel({
						pendingChannelId: id,
						peer: KEY,
						assets: [{ assetId: ASSET, amount: 5n }],
						fundingSatoshis: 100_000n,
						feeRate: 2
					})
				)
			).to.equal('ERR_BEIGNET_LN_CANCELLED');
			expect(service.channels()).to.deep.equal([]);
		});
	});

	describe('recovery status', () => {
		it('is pending from the moment a close is asked for, and says so', async () => {
			const { node, service, events } = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			node.channels.push(channel);
			expect(service.channels()[0].recovery).to.equal('none');
			await service.closeChannel({ channelId: channel.info.channelId });
			// The engine has not said anything yet.
			expect(service.channels()[0].recovery).to.equal('pending');
			await tick();
			expect(events.filter((event) => event.type === 'recovery')).to.deep.equal(
				[
					{
						type: 'recovery',
						channelId: channel.info.channelId,
						status: 'pending'
					}
				]
			);
		});

		it('is never none for a channel that is closing or closed', async () => {
			const { node, service, events } = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			node.channels.push(channel);
			await service.resume();
			for (const state of [
				'SHUTTING_DOWN',
				'NEGOTIATING_CLOSING',
				'CLOSED',
				'FORCE_CLOSED'
			]) {
				channel.info.state = state;
				channel.state.state = state;
				expect(service.channels()[0].recovery, state).to.equal('pending');
			}
			// Seen on a later look, with no call of this wallet's: said once.
			await service.resume();
			await service.resume();
			await tick();
			expect(
				events.filter((event) => event.type === 'recovery')
			).to.have.length(1);
			// A closed channel that held nothing of this wallet's has nothing
			// to wait for.
			const empty = fakeChannel(2, PEER, 'SHUTTING_DOWN', 0n);
			node.channels.push(empty);
			expect(service.channels()[1].recovery).to.equal('pending');
			empty.info.state = 'CLOSED';
			empty.state.state = 'CLOSED';
			expect(service.channels()[1].recovery).to.equal('complete');
		});

		it('hands back what went wrong as data, and does not throw', async () => {
			const { node, service } = start();
			node.listChannels = (): never => {
				throw new Error('the node is busy');
			};
			const reports = await service.recovery.resume();
			expect(reports).to.have.length(1);
			expect(reports[0].errors).to.deep.equal([
				{ message: 'the node is busy' }
			]);
		});
	});

	describe('what one payment can move', () => {
		it("is the best peer's channels together to send, the best single channel to receive, and nothing without a connected peer", () => {
			const { node, service } = start();
			expect(service.paymentLimits()).to.deep.equal([]);
			const a = fakeChannel(1, PEER, 'NORMAL', 5n);
			const b = fakeChannel(2, PEER, 'NORMAL', 9n);
			const closing = fakeChannel(3, PEER, 'SHUTTING_DOWN', 500n);
			a.info.remoteAssetBalance = 7n;
			b.info.remoteAssetBalance = 3n;
			closing.info.remoteAssetBalance = 500n;
			for (const channel of [a, b, closing]) {
				channel.info.channelData = fundedData;
				node.channels.push(channel);
			}
			const [limit, ...rest] = service.paymentLimits();
			expect(rest).to.deep.equal([]);
			expect(limit.assetId!.equals(ASSET)).to.equal(true);
			// A payment is sent over the channels of one peer, in parts when
			// one channel does not hold it, and received over one channel:
			// 14 and 7, not 9 and 10.
			expect(limit).to.deep.include({ maxSend: 14n, maxReceive: 7n });
			expect(limit.sendChannelId!.equals(b.info.channelId)).to.equal(true);
			expect(limit.sendPeer!.toString('hex')).to.equal(PEER);
			expect(limit.receiveChannelId!.equals(a.info.channelId)).to.equal(true);
			node.peers.length = 0;
			expect(service.paymentLimits()).to.deep.equal([]);
		});
	});

	describe('a backup', () => {
		const filled = (): Started & { carried: string[]; id: string } => {
			const made = start();
			const put = (key: string, value = '{}'): void =>
				made.backend.set('tap/ln/' + key, value);
			const id = Buffer.alloc(32, 1).toString('hex');
			const carried = [
				'tap/channel/v1/channel/' + id,
				'tap/channel/v1/destination/' + id,
				'tap/channel/v1/destinations/' + id,
				'tap/channel/v1/last/' + id,
				'tap/recovery/v1/channel/' + id,
				'tap/recovery/v1/job/' + id + '/aa',
				'tap/recovery/v1/proof/' + id + '/bb'
			];
			const left = [
				'tap/channel/v1/push/' + id,
				'tap/channel/v1/invoice-quote/' + id,
				'tap/channel/v1/pay-quote/' + id,
				'tap/channel/v1/sent/' + id,
				'tap/channel/v1/forgotten/' + id,
				'funding/' + id,
				'quote/' + id,
				'invoice/' + id,
				'anything/else'
			];
			for (const key of [...carried, ...left]) put(key);
			return { ...made, carried, id };
		};

		it('carries the rows that bring assets home and none that could run a channel', () => {
			const { store, carried } = filled();
			const backup = entry.assetLightningBackup(store);
			expect(backup.version).to.equal(1);
			expect(backup.rows.map((row) => row.key).sort()).to.deep.equal(
				[...carried].sort()
			);
		});

		it('goes into an empty store only, whole or not at all', () => {
			const { store } = filled();
			const backup = entry.assetLightningBackup(store);
			expect(
				codeOf(() => entry.restoreAssetLightningBackup(store, backup))
			).to.equal('ERR_BEIGNET_LN_INVALID');
			const fresh = fakeBackend();
			const target = entry.lightningStore(fresh, 'tap/ln/');
			for (const bad of [
				{ version: 2, rows: [] },
				{ version: 1, rows: [{ key: 'funding/aa', value: '{}' }] },
				{ version: 1, rows: [{ key: 'tap/channel/v1/last/', value: '{}' }] },
				{
					version: 1,
					rows: [{ key: 'tap/channel/v1/sent/aa', value: '{}' }]
				},
				{ version: 1, rows: [...backup.rows, backup.rows[0]] }
			])
				expect(
					codeOf(() => entry.restoreAssetLightningBackup(target, bad as never))
				).to.equal('ERR_BEIGNET_LN_INVALID');
			expect(fresh.list('')).to.deep.equal([]);
			expect(entry.restoreAssetLightningBackup(target, backup)).to.equal(
				backup.rows.length
			);
			expect(
				entry
					.assetLightningBackup(target)
					.rows.map((row) => row.key)
					.sort()
			).to.deep.equal(backup.rows.map((row) => row.key).sort());
			// Restored once: a second restore finds rows and refuses.
			expect(
				codeOf(() => entry.restoreAssetLightningBackup(target, backup))
			).to.equal('ERR_BEIGNET_LN_INVALID');
		});

		/*
		 * #2151 T4b4 (contract v1.2 section 2): with bit 463 on, the engine
		 * tells an abandon and a revert before start(), so a store can hold
		 * what those answers write before a restore runs into it. X is the
		 * channel whose payout locator the backup carries, Y a plain parent.
		 */
		const X = Buffer.alloc(32, 1).toString('hex');
		const Y = 'cd'.repeat(32);
		const ABANDONED = Buffer.alloc(32, 0xa1);
		const A = ABANDONED.toString('hex');
		const PARENT = {
			txid: 'ef'.repeat(32),
			outputIndex: 0,
			stateNumber: '3',
			type: 'plain' as const,
			channelType: '00'
		};
		const REVERTS = [
			conversionRevert({
				channelId: X,
				attempt: Buffer.alloc(32, 0xb1),
				finalDigest: 'd1'.repeat(32),
				direction: 'to-bitcoin'
			}),
			conversionRevert({
				channelId: Y,
				attempt: Buffer.alloc(32, 0xb2),
				finalDigest: 'd2'.repeat(32)
			})
		];
		const NS = 'tap/ln/dual-conversion/v1/';
		const EMPTY_ONLY =
			'ERR_BEIGNET_LN_INVALID ERR_BEIGNET_LN_INVALID: the store already holds Lightning rows: a backup goes into an empty one';
		const DIFFERS =
			'ERR_BEIGNET_LN_CONVERSION_REFUSED: Asset conversion revert differs from the attempt';
		const converts = (): boolean =>
			engineStatesItsOwnContract() &&
			(
				native.channel as {
					AUXILIARY_CHANNELS_API?: { surfaces: readonly string[] };
				}
			).AUXILIARY_CHANNELS_API?.surfaces.includes('assetConversion:v1') ===
				true;
		const conversionRows = (backend: FakeBackend): Record<string, string> =>
			Object.fromEntries(
				[...backend.rows].filter(([key]) => key.startsWith(NS))
			);
		/**
		 * A host with the conversion opt-in over a new store, and that store
		 * holding only what the handed members wrote before any bind or start:
		 * abandon's tombstone of an attempt and its `release/` marker, and two
		 * reverts of attempts it never recorded, each with its marker.
		 */
		const answered = async (
			onError?: (error: unknown) => void
		): Promise<{
			backend: FakeBackend;
			store: lightning.LightningStore;
			host: entry.AssetLightningHost<unknown>;
		}> => {
			const backend = fakeBackend();
			const store = entry.lightningStore(backend, 'tap/ln/');
			const host = entry.createAssetLightningHost({
				store,
				hrp: 'taprt',
				onError,
				dualFunding: {
					contribution: (): bigint => 50_000n,
					selectContribution: async (): Promise<{
						assets: [];
						maximumFeeSats: bigint;
					}> => ({ assets: [], maximumFeeSats: 700n }),
					selectSplice: async (): Promise<never> => {
						throw Error('No fixture spend');
					},
					assetSpliceRecovery: true,
					assetConversion: {}
				}
			});
			const hook = host.attachment.auxiliaryChannels.dualFunding!;
			await hook.abandonConversion!(
				{
					channelId: Y,
					peer: PEER,
					attempt: ABANDONED,
					isInitiator: false,
					isOpener: true,
					parent: PARENT,
					direction: 'to-asset'
				},
				'before the start'
			);
			for (const told of REVERTS) await hook.revertConversionFunding!(told);
			return { backend, store, host };
		};
		/** A backup of a channel and of X's payout locator, as an enrolled opening carries it. */
		const locatorBackup = async (): Promise<entry.AssetLightningBackup> => {
			const first = start();
			first.node.channels.push(fakeChannel(1, PEER, 'NORMAL', 5n));
			await first.service.resume();
			first.store.transaction((tx) =>
				tx.put(
					'tap/recovery/v1/dual-opening/' + X,
					JSON.stringify({
						version: 1,
						channelId: X,
						openingOutpoint: 'ee'.repeat(32) + ':0',
						payout: { pubKey: PEER, family: 212, index: 0 }
					})
				)
			);
			const backup = entry.assetLightningBackup(first.store);
			first.service.close();
			return backup;
		};

		it('R1: takes a store holding only the rows an abandon and a revert the engine told before the start wrote, and keeps them byte for byte for their passes, while the settle skips', async function (this: Mocha.Context): Promise<void> {
			if (!converts()) this.skip();
			const said: unknown[] = [];
			const { backend, store, host } = await answered((error) =>
				said.push(error)
			);
			const tombstone = NS + 'attempt/' + A;
			const revertAt = (told: (typeof REVERTS)[number]): string =>
				NS + 'revert/' + told.finalDigest;
			// The members' rows, and nothing else in the store.
			expect([...backend.rows.keys()].sort()).to.deep.equal(
				[
					tombstone,
					NS + 'release/' + A,
					...REVERTS.flatMap((told) => [
						revertAt(told),
						NS + 'reverted/' + told.finalDigest
					])
				].sort()
			);
			expect(JSON.parse(backend.rows.get(tombstone)!)).to.deep.include({
				attempt: A,
				state: 'abandoned',
				reason: 'before the start'
			});
			for (const told of REVERTS)
				expect(JSON.parse(backend.rows.get(revertAt(told))!)).to.deep.equal(
					conversionRevertRow(told, 'missing')
				);
			const answers = conversionRows(backend);

			const backup = await locatorBackup();
			expect(backup.rows.map((row) => row.key)).to.include(
				'tap/recovery/v1/dual-opening/' + X
			);
			expect(entry.restoreAssetLightningBackup(store, backup)).to.equal(
				backup.rows.length
			);
			// Kept as they are, beside the backup's rows and the restored mark.
			expect(conversionRows(backend)).to.deep.equal(answers);
			for (const row of backup.rows)
				expect(backend.rows.get('tap/ln/' + row.key), row.key).to.equal(
					row.value
				);
			expect(backend.rows.has('tap/ln/tap/channel/v1/restored')).to.equal(true);
			expect(said).to.deep.equal([]);

			// A node that lists both channels ERRORED, the settle's cue (RC2).
			const node = fakeNode([]);
			(node as unknown as { listChannels(): unknown[] }).listChannels =
				(): unknown[] =>
					[X, Y].map((channelId) => ({
						channelId: Buffer.from(channelId, 'hex'),
						peerPubkey: PEER,
						state: 'ERRORED'
					}));
			host.attachment.bind(node);
			const r = conversionWallet(130);
			const service = host.start(r.wallet, {
				fetchProvenance,
				onError: (error) => said.push(error)
			});
			try {
				// start() does not wait for the passes: the markers say when they ended.
				const owed = (): boolean =>
					Object.keys(conversionRows(backend)).some((key) =>
						/\/v1\/(release|reverted)\//.test(key)
					);
				for (let i = 0; i < 400 && owed(); i++) await tick();
				// The abandon's pass, then each revert's, by its digest.
				expect(r.calls).to.deep.equal([
					'funding dual-conversion/' + A,
					'funding dual-conversion-cancel/' + A,
					'assets dual-conversion/' + A,
					...REVERTS.flatMap((told) => {
						const id = told.attempt.toString('hex');
						return [
							'assets dual-conversion/' + id,
							'funding dual-conversion/' + id,
							'funding dual-conversion-cancel/' + id
						];
					})
				]);
				expect(Object.keys(conversionRows(backend)).sort()).to.deep.equal(
					[tombstone, ...REVERTS.map(revertAt)].sort()
				);
				expect(conversionRows(backend)[tombstone]).to.equal(answers[tombstone]);
				for (const told of REVERTS) {
					const id = told.attempt.toString('hex');
					expect(
						JSON.parse(conversionRows(backend)[revertAt(told)])
					).to.deep.equal({
						...conversionRevertRow(told, 'missing'),
						assets: {
							at: 130,
							digest: 'none',
							unsuspended: [],
							quarantined: [],
							stranded: []
						},
						done: {
							at: 130,
							released: [
								'dual-conversion/' + id,
								'dual-conversion-cancel/' + id
							],
							kept: []
						}
					});
				}
				const reported = (from: number): unknown[] =>
					said
						.slice(from)
						.map((error) => [
							(error as Error).message,
							(error as TapError).details
						]);
				// No record and no cancel part: each release is said, once.
				expect(reported(0)).to.deep.equal(
					REVERTS.map((told) => [
						DIFFERS,
						{
							finalDigest: told.finalDigest,
							attempt: told.attempt.toString('hex'),
							part: 'cancel',
							record: 'missing'
						}
					])
				);

				// The settle over the cued conflict rows skips: X is restored,
				// and Y's attempt has no record. Neither imports or writes.
				const before = Object.fromEntries(backend.rows);
				// The resume's prune (#2151 T7c) takes the abandon's tombstone,
				// whose releases are done and which no row or call names; the
				// revert rows and every other row stay.
				const pruned = { ...before };
				delete pruned[tombstone];
				const calls = r.calls.length;
				await service.resume();
				for (let i = 0; i < 400 && said.length < 4; i++) await tick();
				expect(reported(2)).to.deep.equal(
					REVERTS.map((told, n) => [
						DIFFERS,
						{
							finalDigest: told.finalDigest,
							attempt: told.attempt.toString('hex'),
							part: n === 0 ? 'restored' : 'record'
						}
					])
				);
				expect(Object.fromEntries(backend.rows)).to.deep.equal(pruned);
				expect(r.calls.slice(calls)).to.deep.equal([]);
				expect(await r.wallet.stores.assets.listAssets()).to.deep.equal([]);
				// Said once in the process.
				await service.resume();
				for (let i = 0; i < 20; i++) await tick();
				expect(said).to.have.length(4);
				expect(Object.fromEntries(backend.rows)).to.deep.equal(pruned);
			} finally {
				service.close();
			}
		});

		it('R1: refuses, with the text it always gave and writing nothing, a store that holds beside those rows any one row more, under the conversion namespace or outside it', async function (this: Mocha.Context): Promise<void> {
			if (!converts()) this.skip();
			const ns = 'dual-conversion/v1/';
			const signed = {
				version: 1,
				attempt: 'c1'.repeat(32),
				channelId: Y,
				peer: PEER,
				isInitiator: false,
				isOpener: true,
				direction: 'to-asset',
				parent: PARENT,
				state: 'signed'
			};
			const others: [string, string, string][] = [
				[
					'a dual-opening/v1/ row',
					'dual-opening/v1/local/' + 'e1'.repeat(32),
					'{}'
				],
				[
					'a dual-splice/v1/ row',
					'dual-splice/v1/local/' + 'e2'.repeat(32),
					'{}'
				],
				[
					'a dual-conversion/v2/ row',
					'dual-conversion/v2/release/' + 'e3'.repeat(32),
					'{"version":1}'
				],
				[
					'a tap/channel/v1/ row',
					'tap/channel/v1/last/' + 'e4'.repeat(32),
					'{}'
				],
				[
					'a signed record',
					ns + 'attempt/' + signed.attempt,
					JSON.stringify(signed)
				],
				// And each of the other states alone, so that a rule taking any
				// one of them fails here, not only one taking every state.
				...(['verified', 'proposed', 'prepared', 'retained'] as const).map(
					(state, n): [string, string, string] => {
						const attempt = (0xc3 + n).toString(16).repeat(32);
						return [
							`a ${state} record`,
							ns + 'attempt/' + attempt,
							JSON.stringify({ ...signed, attempt, state })
						];
					}
				),
				[
					'a record that does not read',
					ns + 'attempt/' + 'c2'.repeat(32),
					'{}'
				],
				[
					'a part under the abandoned tombstone',
					ns + 'attempt/' + A + '/final',
					'{}'
				],
				[
					'a quote/ row',
					ns + 'quote/' + PEER + '/' + 'e5'.repeat(32),
					JSON.stringify(signed.attempt)
				],
				['a digest/ row', ns + 'digest/' + 'd1'.repeat(32), '{"version":1}'],
				['an era/ row', ns + 'era/' + Y, '{"version":1}'],
				['a cancel-release/ row', ns + 'cancel-release/' + A, '{"version":1}'],
				['a quota/ row', ns + 'quota/' + Y, '{"version":1}']
			];
			const backup = await locatorBackup();
			for (const [name, key, value] of others) {
				const { backend, store } = await answered();
				store.transaction((tx) => tx.put(key, value));
				const before = Object.fromEntries(backend.rows);
				let refusal: string | undefined;
				try {
					entry.restoreAssetLightningBackup(store, backup);
				} catch (error) {
					refusal = `${(error as TapError).code} ${(error as Error).message}`;
				}
				expect(refusal, name).to.equal(EMPTY_ONLY);
				expect(Object.fromEntries(backend.rows), name).to.deep.equal(before);
			}
		});

		it('lists a restored channel as one the engine does not hold', async () => {
			const first = start();
			const channel = fakeChannel(1, PEER, 'NORMAL', 5n);
			first.node.channels.push(channel);
			await first.service.resume();
			const backup = entry.assetLightningBackup(first.store);
			const backend = fakeBackend();
			const store = entry.lightningStore(backend, 'tap/ln/');
			entry.restoreAssetLightningBackup(store, backup);
			const host = entry.createAssetLightningHost({ store, hrp: 'taprt' });
			host.attachment.bind(fakeNode([]));
			const service = host.start(fakeWallet(), { fetchProvenance });
			const [view, ...rest] = service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				engine: 'missing',
				localAssetBalance: 5n,
				recovery: 'none',
				signed: true
			});
			expect(view.state).to.equal(undefined);
			expect(service.paymentLimits()).to.deep.equal([]);
		});
	});
});
