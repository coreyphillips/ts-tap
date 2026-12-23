import { expect } from 'chai';
import type { TapError } from 'ts-tap';
import { p2trKey } from '../src/lightning-channel';
import {
	conversionRecoveryPrefix,
	dualRecoveryPrefix
} from '../src/lightning-dual-backup';
import { closeImportKey, closeNamespace } from '../src/lightning-close-store';
import { conversionEraKey } from '../src/lightning-dual-conversion-store';
import {
	holdsOf,
	mismatchKey,
	partsOf,
	revocable,
	rowsOf,
	spoken,
	T,
	world,
	type Rows,
	type Seat
} from './lightning-conversion-era-world';
import {
	closeService,
	importedClose,
	retainedCloses,
	statesClose,
	type CloseService
} from './lightning-close-service-fixture';
import {
	fakeBackend,
	fakeChannel,
	fakeProfileChannel,
	KEY,
	tick,
	withAssetEngine,
	type FakeChannel
} from './lightning-fakes';
import {
	profileChannelWith,
	withProfileChannel,
	PROFILE,
	type ProfileStoreOptions
} from './lightning-profile-fixture';

/*
 * The service's `closeChannel` and listing for a channel of the private
 * splice profile, with `dualFunding.assetClose` on (#202 TC3).
 */

const ASSET = Buffer.alloc(32, 0xa5);
const OWN = p2trKey(KEY).toString('hex');
const UNKNOWN = {
	code: 'ERR_BEIGNET_LN_UNKNOWN_CHANNEL',
	text: 'ERR_BEIGNET_LN_UNKNOWN_CHANNEL no asset channel has this channel ID',
	details: undefined
};
interface Refusal {
	code?: string;
	text: string;
	details?: unknown;
}
const refusalOf = async (
	run: () => Promise<unknown>
): Promise<Refusal | undefined> => {
	try {
		await run();
	} catch (error) {
		return {
			code: (error as TapError).code,
			text: spoken(error),
			details: (error as TapError).details
		};
	}
	return undefined;
};
const refused = (
	channelId: Buffer,
	reason: string,
	permanent: boolean,
	text: string
): Refusal => ({
	code: 'ERR_BEIGNET_LN_CLOSE',
	text: 'ERR_BEIGNET_LN_CLOSE ' + text,
	details: { reason, permanent, channelId: channelId.toString('hex') }
});

describe("the service's close of a profile channel (#202 TC3)", () => {
	let undo: (() => void)[];
	const running: CloseService[] = [];
	beforeEach(() => {
		undo = [withAssetEngine(), statesClose()];
	});
	afterEach(() => {
		for (const made of running.splice(0)) made.service.close();
		for (const step of undo.reverse()) step();
	});
	const start = (o: Parameters<typeof closeService>[0] = {}): CloseService => {
		const made = closeService(o);
		running.push(made);
		return made;
	};
	const channelIn = (
		made: CloseService,
		o: Partial<ProfileStoreOptions> & {
			localBalanceMsat?: bigint;
			remoteBalanceMsat?: bigint;
		} = {}
	): FakeChannel =>
		profileChannelWith(made, {
			assets: [{ assetId: ASSET, local: 40n, peer: 60n }],
			localBalanceMsat: 50_000_000n,
			remoteBalanceMsat: 50_000_000n,
			...o
		});
	/** The calls of the engine's two closes, each script in hex. */
	const asked = (made: CloseService): unknown[] =>
		made.node.closed.map(([kind, id, script]) => [
			kind,
			(id as Buffer).toString('hex'),
			(script as Buffer).toString('hex')
		]);
	const closeOf = (
		made: CloseService,
		channel: FakeChannel,
		force?: boolean
	): Promise<Refusal | undefined> =>
		refusalOf(() =>
			made.service.closeChannel({
				channelId: channel.info.channelId,
				...(force !== undefined && { force })
			})
		);
	/** A refusal before the engine is asked, with nothing written or said. */
	const refuses = async (
		made: CloseService,
		channel: FakeChannel,
		expected: Refusal,
		name = ''
	): Promise<void> => {
		const rows = new Map(made.backend.rows);
		expect(await closeOf(made, channel), name).to.deep.equal(expected);
		expect(made.node.closed, name).to.deep.equal([]);
		expect(new Map(made.backend.rows), name).to.deep.equal(rows);
		await tick();
		expect(made.events, name).to.deep.equal([]);
	};
	/** A force close asks the engine once with a taproot script, whatever the wallet or its store says. */
	const forces = async (
		made: CloseService,
		channel: FakeChannel,
		name = ''
	): Promise<void> => {
		made.node.closed.length = 0;
		expect(await closeOf(made, channel, true), name).to.equal(undefined);
		expect(made.node.closed.length, name).to.equal(1);
		const [[kind, id, script]] = made.node.closed as [[string, Buffer, Buffer]];
		expect([kind, id.equals(channel.info.channelId)], name).to.deep.equal([
			'force',
			true
		]);
		expect(script.toString('hex'), name).to.match(/^5120[0-9a-f]{64}$/);
	};

	describe('S1: closeChannel', () => {
		it("pays a taproot key of the wallet, says closing with the channel's ID, and turns recovery pending", async () => {
			const made = start();
			const channel = channelIn(made);
			const id = channel.info.channelId;
			channel.info.temporaryChannelId = Buffer.alloc(32, 0x12);
			expect(made.service.channels()[0].recovery).to.equal('none');
			expect(await closeOf(made, channel)).to.equal(undefined);
			expect(asked(made)).to.deep.equal([['close', id.toString('hex'), OWN]]);
			await tick();
			expect(made.events).to.deep.equal([
				{
					type: 'channel',
					pendingChannelId: Buffer.alloc(32, 0x12),
					channelId: id,
					phase: 'closing'
				},
				{ type: 'recovery', channelId: id, status: 'pending' }
			]);
			expect(made.errors).to.deep.equal([]);
		});

		it('a taproot address the wallet has no key for is refused, and so is a wallet that cannot say', async () => {
			for (const noAssetAllocations of [
				undefined,
				(): [] => [],
				(): { internalKey: Buffer }[] => [
					{ internalKey: Buffer.concat([Buffer.of(2), ASSET]) }
				]
			]) {
				const made = start();
				const channel = channelIn(made);
				Object.assign(made.wallet.anchor, { noAssetAllocations });
				await refuses(
					made,
					channel,
					refused(
						channel.info.channelId,
						'own-shutdown',
						true,
						'This close pays a taproot address this wallet has no key for'
					)
				);
				await forces(made, channel);
			}
		});

		it("the engine's refusal keeps its text, and says and changes nothing here", async () => {
			const made = start();
			const channel = channelIn(made);
			made.node.closeChannel = (): never =>
				({ ok: false, error: 'already closing to another script' }) as never;
			const rows = new Map(made.backend.rows);
			expect(await closeOf(made, channel)).to.deep.include({
				code: 'ERR_BEIGNET_LN_CHANNEL',
				text: 'ERR_BEIGNET_LN_CHANNEL already closing to another script'
			});
			await tick();
			expect(made.events).to.deep.equal([]);
			expect(new Map(made.backend.rows)).to.deep.equal(rows);
			expect(made.service.channels()[0].recovery).to.equal('none');
		});

		it('a second call asks the engine again, and recovery is said once', async () => {
			const made = start();
			const channel = channelIn(made);
			await closeOf(made, channel);
			await closeOf(made, channel);
			expect(made.node.closed.length).to.equal(2);
			await tick();
			expect(made.events.map((e) => e.type)).to.deep.equal([
				'channel',
				'recovery',
				'channel'
			]);
		});

		it('off, for an info the engine does not answer, and for a channel it does not hold: unknown, by force too', async () => {
			for (const policy of [{ assetClose: false }, { assetClose: undefined }]) {
				const made = start({ policy });
				expect(made.closes).to.equal(undefined);
				const channel = channelIn(made);
				for (const force of [false, true])
					expect(await closeOf(made, channel, force)).to.deep.equal(UNKNOWN);
				expect(made.node.closed).to.deep.equal([]);
			}
			const made = start();
			withProfileChannel(made, false);
			for (const channelId of [PROFILE, Buffer.alloc(32, 5)])
				for (const force of [false, true])
					expect(
						await refusalOf(() =>
							made.service.closeChannel({ channelId, force })
						)
					).to.deep.equal(UNKNOWN);
			expect(made.node.closed).to.deep.equal([]);
		});

		it('an overlay channel closes to the key it carries, with the option on as off', async () => {
			const calls = [];
			for (const assetClose of [true, false]) {
				const made = start({ policy: { assetClose } });
				const channel = fakeChannel(1, KEY.toString('hex'), 'NORMAL', 5n);
				made.node.channels.push(channel);
				await closeOf(made, channel);
				await closeOf(made, channel, true);
				await tick();
				calls.push([asked(made), made.events]);
			}
			expect((calls[0][0] as unknown[]).length).to.equal(2);
			expect(calls[0]).to.deep.equal(calls[1]);
		});

		it('a close already imported, too many unfinished closes, and a ledger that does not read', async () => {
			const imported = start();
			const first = channelIn(imported);
			const id = first.info.channelId.toString('hex');
			importedClose(imported, id, false);
			await refuses(
				imported,
				first,
				refused(
					first.info.channelId,
					'state',
					true,
					'A close of this channel was already imported'
				)
			);
			await forces(imported, first);

			const full = start();
			const second = channelIn(full);
			retainedCloses(full, id, 16);
			await refuses(
				full,
				second,
				refused(
					second.info.channelId,
					'state',
					true,
					'This channel has too many unfinished closes'
				)
			);
			await forces(full, second);
			const almost = start();
			const third = channelIn(almost);
			retainedCloses(almost, id, 15);
			expect(await closeOf(almost, third)).to.equal(undefined);

			const unread = start();
			const channel = fakeProfileChannel(0x77, KEY.toString('hex'));
			unread.node.channels.push(channel);
			await refuses(
				unread,
				channel,
				refused(
					channel.info.channelId,
					'state',
					false,
					'The asset ledger of this channel cannot be read'
				)
			);
			await forces(unread, channel);
		});

		it('an era that does not read, and a store that fails, are refused for now and not for good', async () => {
			const unread = start();
			const first = channelIn(unread);
			unread.store.transaction((tx) =>
				tx.put(conversionEraKey(first.info.channelId.toString('hex')), '{}')
			);
			const said = await closeOf(unread, first);
			expect(said?.code).to.equal('ERR_BEIGNET_LN_CLOSE');
			expect(said?.details).to.deep.include({
				reason: 'state',
				permanent: false
			});
			expect(unread.node.closed).to.deep.equal([]);
			await forces(unread, first);

			const busy = start();
			const second = channelIn(busy);
			const { list } = busy.backend;
			busy.backend.list = (prefix): ReturnType<typeof list> => {
				if (prefix.includes(closeNamespace + 'attempt/'))
					throw Error('database is locked');
				return list(prefix);
			};
			const locked = await closeOf(busy, second);
			expect(locked?.code).to.equal('ERR_BEIGNET_LN_CLOSE');
			expect(locked?.details).to.deep.include({
				reason: 'state',
				permanent: false
			});
			expect(busy.node.closed).to.deep.equal([]);
			await forces(busy, second);
		});

		it('a store restored from a backup, in the text its other refusals have', async () => {
			for (const locator of [dualRecoveryPrefix, conversionRecoveryPrefix]) {
				const made = start();
				const channel = channelIn(made);
				const id = channel.info.channelId.toString('hex');
				made.store.transaction((tx) => {
					tx.put('tap/channel/v1/restored', '1');
					tx.put(locator + id, '{}');
				});
				await refuses(
					made,
					channel,
					{
						code: 'ERR_BEIGNET_LN_RECOVERY',
						text: 'ERR_BEIGNET_LN_RECOVERY A restored payout wallet cannot close a channel cooperatively',
						details: undefined
					},
					locator
				);
				await forces(made, channel, locator);
			}
		});

		describe('over a conversion era', function () {
			this.timeout(600000);
			before(function () {
				if (!revocable()) this.skip();
			});
			/** A service over a seat's rows, the engine holding its channel. */
			const over = (
				s: Seat,
				rows: Rows
			): { made: CloseService; channel: FakeChannel } => {
				const backend = fakeBackend();
				const made = start({ backend, peer: s.peer });
				made.store.transaction((tx) => {
					for (const [key, value] of Object.entries(rows)) tx.put(key, value);
				});
				const channel = fakeProfileChannel(
					1,
					s.peer,
					500_000_000n,
					500_000_000n
				);
				channel.info.channelId = Buffer.from(s.channelId, 'hex');
				channel.info.temporaryChannelId = Buffer.from(s.channelId, 'hex');
				made.node.channels.push(channel);
				return { made, channel };
			};

			it('a funding held by a reorganisation is refused for now, and a seed marked as different for good; a sound era is not', async () => {
				const era = await world(1, '0');
				for (const s of era.seats) {
					const rows = rowsOf(s.store);
					const sound = over(s, rows);
					expect(await closeOf(sound.made, sound.channel)).to.equal(undefined);
					expect(sound.made.node.closed.length).to.equal(1);
					for (const held of holdsOf(era, s)) {
						const { made, channel } = over(s, held.rows);
						await refuses(
							made,
							channel,
							refused(channel.info.channelId, 'state', false, T.held),
							held.name
						);
						await forces(made, channel, held.name);
					}
					const { finalDigest } = partsOf(rows, s.attempt).record;
					const marked = over(s, {
						...rows,
						[mismatchKey(finalDigest!)]: '{}'
					});
					await refuses(
						marked.made,
						marked.channel,
						refused(marked.channel.info.channelId, 'state', true, T.mismatch)
					);
					await forces(marked.made, marked.channel);
				}
			});
		});

		it('a force close reads no wallet and no close row, and a wallet that throws does not stop it', async () => {
			const made = start();
			const channel = channelIn(made);
			const fails = (): never => {
				throw Error('the wallet failed');
			};
			Object.assign(made.wallet.anchor, {
				taprootInternalKey: fails,
				noAssetAllocations: fails
			});
			made.closes!.canClose = fails;
			await forces(made, channel);
			await tick();
			expect(made.events.map((e) => e.type)).to.deep.equal([
				'channel',
				'recovery'
			]);
			made.node.forceCloseChannel = (): never =>
				({ ok: false, error: 'nothing to publish' }) as never;
			expect(await closeOf(made, channel, true)).to.deep.include({
				code: 'ERR_BEIGNET_LN_CHANNEL',
				text: 'ERR_BEIGNET_LN_CHANNEL nothing to publish'
			});
		});

		it('a service that stopped while the wallet gave its key asks the engine for nothing', async () => {
			const made = start();
			const channel = channelIn(made);
			Object.assign(made.wallet.anchor, {
				taprootInternalKey: async (): Promise<Buffer> => {
					made.service.close();
					return KEY;
				}
			});
			expect(await closeOf(made, channel)).to.deep.include({
				code: 'ERR_BEIGNET_LN_NOT_READY'
			});
			expect(made.node.closed).to.deep.equal([]);
		});
	});

	describe('S2: an opener that can never pay', () => {
		const POOR =
			"The channel's opener cannot pay for a cooperative close: force close it instead";
		/** The channel with these satoshis, the opener's first, and these units. */
		const poor = (
			initiator: boolean,
			holds: [boolean, boolean],
			opener: bigint,
			acceptor: bigint
		): { made: CloseService; channel: FakeChannel } => {
			const made = start();
			const [local, remote] = initiator
				? [opener, acceptor]
				: [acceptor, opener];
			const [mine, theirs] = initiator ? holds : [holds[1], holds[0]];
			const channel = channelIn(made, {
				initiator,
				assets: [
					{ assetId: ASSET, local: mine ? 40n : 0n, peer: theirs ? 60n : 0n }
				],
				fundingSatoshis: Number(opener + acceptor),
				// A remainder below a satoshi is nobody's in a close.
				localBalanceMsat: local * 1000n + 999n,
				remoteBalanceMsat: remote * 1000n + 999n
			});
			return { made, channel };
		};

		/*
		 * The least an opener can pay from at 253 sat/kw: where it is this
		 * side, only the shortest form the peer's address may take passes at
		 * the least of the three whose acceptor has a bitcoin output.
		 */
		for (const [name, holds, acceptor, asOpener, asAcceptor] of [
			['both sides with units', [true, true], 876n, 500n, 530n],
			['units at the opener', [true, false], 600n, 456n, 486n],
			['units at the acceptor', [false, true], 876n, 126n, 156n],
			['the acceptor lifted by the opener', [true, true], 200n, 616n, 616n],
			['an acceptor with nothing', [true, false], 0n, 443n, 443n]
		] as [string, [boolean, boolean], bigint, bigint, bigint][])
			it(`${name}: refused one satoshi below the least, in both roles`, async () => {
				for (const [initiator, least] of [
					[true, asOpener],
					[false, asAcceptor]
				] as const) {
					const able = poor(initiator, holds, least, acceptor);
					expect(await closeOf(able.made, able.channel)).to.equal(undefined);
					expect(able.made.node.closed.length).to.equal(1);
					const { made, channel } = poor(
						initiator,
						holds,
						least - 1n,
						acceptor
					);
					await refuses(
						made,
						channel,
						refused(channel.info.channelId, 'anchor-unfunded', true, POOR)
					);
					await forces(made, channel);
				}
			});

		it('is not judged while the balances can still move', async () => {
			for (const moving of [
				{
					htlcs: [
						{
							htlcId: 0n,
							direction: 'received',
							amountMsat: 1n,
							paymentHash: ASSET
						}
					]
				},
				{ outbox: true },
				{ undelivered: true },
				{ roundInProgress: true }
			]) {
				const { made, channel } = poor(true, [true, true], 10n, 876n);
				const node = made.node as unknown as Record<
					string,
					(id: Buffer) => object | undefined
				>;
				const read = node.getAuxiliaryChannelInfo.bind(node);
				node.getAuxiliaryChannelInfo = (id): object | undefined => ({
					...read(id),
					...moving
				});
				const name = Object.keys(moving)[0];
				expect(await closeOf(made, channel), name).to.equal(undefined);
				expect(made.node.closed.length, name).to.equal(1);
			}
		});
	});

	describe('S3: the listing', () => {
		const recovery = (made: CloseService): unknown =>
			made.service.channels()[0].recovery;
		const said = (made: CloseService): unknown[] =>
			made.events
				.filter((e) => e.type === 'recovery')
				.map((e) => (e as { status: string }).status);

		it('none, pending from the close asked for, complete with the import, and each said once; the assets stay as the ledger has them', async () => {
			const made = start();
			const channel = channelIn(made);
			const id = channel.info.channelId.toString('hex');
			expect(recovery(made)).to.equal('none');
			await closeOf(made, channel);
			expect(recovery(made)).to.equal('pending');
			channel.info.state = 'CLOSED';
			expect(recovery(made)).to.equal('pending');
			const { assets } = made.service.channels()[0];
			importedClose(made, id);
			expect(recovery(made)).to.equal('complete');
			expect(made.service.channels()[0].assets).to.deep.equal(assets);
			expect(assets[0].local).to.equal(40n);
			await made.service.resume();
			await tick();
			expect(said(made)).to.deep.equal(['pending', 'complete']);
		});

		it('after a restart, with neither a resume nor a close asked for: the import is said, once', async () => {
			const first = start();
			const channel = channelIn(first);
			channel.info.state = 'CLOSED';
			first.service.close();
			const made = start({ backend: first.backend, channels: [channel] });
			importedClose(made, channel.info.channelId.toString('hex'));
			await tick();
			expect(said(made)).to.deep.equal(['complete']);
			expect(recovery(made)).to.equal('complete');
		});

		it('an import that ends with the service stopped says nothing, and the next start lists it complete', async () => {
			const first = start();
			const channel = channelIn(first);
			channel.info.state = 'CLOSED';
			const { closes, events } = first;
			first.service.close();
			importedClose(
				{ ...first, closes },
				channel.info.channelId.toString('hex')
			);
			await tick();
			expect(events).to.deep.equal([]);
			const made = start({ backend: first.backend, channels: [channel] });
			expect(recovery(made)).to.equal('complete');
			// With the option off, and with the engine's close still open.
			for (const state of ['CLOSED', 'CLOSING', 'NORMAL']) {
				channel.info.state = state;
				const off = start({
					backend: first.backend,
					policy: { assetClose: false },
					channels: [channel]
				});
				expect(recovery(off), state).to.equal('complete');
			}
		});

		it('a side with no units is complete once the engine reads the channel closed, and the import adds nothing', async () => {
			const made = start();
			const channel = channelIn(made, {
				assets: [{ assetId: ASSET, local: 0n, peer: 60n }]
			});
			await closeOf(made, channel);
			expect(recovery(made)).to.equal('pending');
			channel.info.state = 'CLOSED';
			await made.service.resume();
			importedClose(made, channel.info.channelId.toString('hex'));
			await tick();
			expect(said(made)).to.deep.equal(['pending', 'complete']);
		});

		it("another channel's import changes no row but its own", async () => {
			const made = start();
			const channel = channelIn(made);
			channel.info.state = 'CLOSED';
			importedClose(made, '99'.repeat(32));
			expect(recovery(made)).to.equal('pending');
			expect(
				made.backend.rows.has('tap/ln/' + closeImportKey('99'.repeat(32)))
			).to.equal(true);
		});

		it('after a force close: pending, as without the option', async () => {
			const rows = [];
			for (const assetClose of [true, false]) {
				const first = start({ policy: { assetClose } });
				const channel = channelIn(first);
				channel.info.state = 'FORCE_CLOSED';
				first.service.close();
				const made = start({
					backend: first.backend,
					policy: { assetClose },
					channels: [channel]
				});
				await made.service.resume();
				await tick();
				rows.push([made.service.channels(), made.events]);
				expect(recovery(made)).to.equal('pending');
			}
			expect(rows[0]).to.deep.equal(rows[1]);
		});

		it('recovery.resume neither imports nor fails for a closed profile channel', async () => {
			const made = start();
			const channel = channelIn(made);
			channel.info.state = 'CLOSED';
			const reports = await made.service.recovery.resume();
			expect(reports.flatMap((r) => r.errors ?? [])).to.deep.equal([]);
			expect(
				[...made.backend.rows.keys()].filter((key) =>
					key.includes(closeNamespace)
				)
			).to.deep.equal([]);
			expect(recovery(made)).to.equal('pending');
		});
	});
});
