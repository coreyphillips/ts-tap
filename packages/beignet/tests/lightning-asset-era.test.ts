import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { lightning, proof } from 'ts-tap';
import type { AssetEra } from '../src/lightning-asset-era';
import { assetLightningBackup } from '../src/lightning-backup';
import {
	dualRecoveryLocators,
	dualRecoveryPrefix,
	originalDualRecoveryLocator
} from '../src/lightning-dual-backup';
import { DualFundingWallet } from '../src/lightning-dual-funding';
import {
	bytes,
	hex,
	keep,
	pack,
	point,
	save,
	unbytes,
	unpack,
	type DualFundingPolicy,
	type Proposal
} from '../src/lightning-dual-funding-data';
import {
	verifyWalletSpliceFunding,
	type WalletSpliceLock,
	type WalletSpliceObservation
} from '../src/lightning-dual-splice-adoption';
import type { WalletSpliceExitViews } from '../src/lightning-dual-splice-exits';
import { loadWalletSpliceParent } from '../src/lightning-dual-splice-generation';
import { signLiveSpliceExits } from '../src/lightning-dual-splice-live-exits';
import { loadOpeningSpliceParent } from '../src/lightning-dual-splice-parent';
import {
	checkCurrent,
	type WalletSpliceContext,
	type WalletSpliceParentView
} from '../src/lightning-dual-splice-proposal';
import { updateFunding } from '../src/lightning-dual-update-state';
import type { UpdateRound } from '../src/lightning-dual-update-types';
import type {
	IAssetOpeningPayout,
	IOpeningCandidate
} from '../src/lightning-engine';
import {
	profileDecimalDisplay,
	readProfileChannel
} from '../src/lightning-profile-view';
import type { AssetLightningStartOptions } from '../src/lightning-service';
import { lightningStore } from '../src/lightning-store';
import { openingFixture } from './lightning-dual-splice-fixture';
import { fakeBackend, FUNDED, FUNDED_ASSET } from './lightning-fakes';
import { profileStore } from './lightning-profile-fixture';

type Fixture = Awaited<ReturnType<typeof openingFixture>>;
type Device = Awaited<ReturnType<Fixture['device']>>;
type Missing = 'pointer' | 'local' | 'paired' | 'final' | 'exits';
type Outcome = { value: unknown } | { throws: string };

/**
 * The reader, loaded by the cases that read it directly: the cases of the
 * fifteen sites then also run on a tree without it, as this change's base.
 */
const reader = (): Promise<typeof import('../src/lightning-asset-era')> =>
	import('../src/lightning-asset-era');

const OPENING = 'dual-opening/v1/';
/** The conversion's era head, read before the pointer since #2151 T5b1. */
const ERA = 'dual-conversion/v1/era/';
const MISSING = 'Missing original asset channel record';
const NO_OPENING =
	'Splice requires an admitted generation 4 or 5 opening on this device';
const NO_PLAN = 'Missing local dual opening proposal';

/** What `run` gave, or the text it threw or rejected with. */
const outcome = async (run: () => unknown): Promise<Outcome> => {
	try {
		return { value: await run() };
	} catch (error) {
		return { throws: (error as Error).message };
	}
};

/** Removes the channel's pointer, or the opening row `missing` of `attempt`. */
const without = (
	store: lightning.LightningStore,
	missing: Missing | undefined,
	attempt: string,
	channelId = attempt
): void => {
	if (missing)
		store.transaction((tx) =>
			tx.remove(
				OPENING +
					(missing === 'pointer'
						? 'channel/' + channelId
						: missing + '/' + attempt)
			)
		);
};

interface Counting {
	store: lightning.LightningStore;
	/** Every key read, in order. */
	keys: string[];
	/** The opening rows read, by kind: `channel`, `local`, `paired`, ... */
	kinds: Record<string, number>;
	reset(): void;
}
/** A store over a fake backend, with `from`'s rows, that counts its reads. */
const counting = (from?: lightning.LightningStore): Counting => {
	const backend = fakeBackend();
	const store = lightningStore(backend);
	if (from) {
		const rows = from.transaction((tx) =>
			tx.keys('').map((key) => [key, tx.get(key) ?? ''] as const)
		);
		store.transaction((tx) => {
			for (const [key, value] of rows) tx.put(key, value);
		});
	}
	const counted: Counting = {
		store,
		keys: [],
		kinds: {},
		reset: () => {
			counted.keys.length = 0;
			for (const kind of Object.keys(counted.kinds)) delete counted.kinds[kind];
		}
	};
	const get = backend.get;
	backend.get = (key: string): string | null => {
		const name = key.slice('ln/'.length);
		counted.keys.push(name);
		const kind = /^dual-opening\/v1\/([a-z]+)\//.exec(name)?.[1];
		if (kind) counted.kinds[kind] = (counted.kinds[kind] ?? 0) + 1;
		return get(key);
	};
	return counted;
};

/** Every member of an era read once, beside its fields. */
const members = (era: AssetEra | undefined): unknown =>
	era && {
		kind: era.kind,
		index: era.index,
		channelId: era.channelId,
		attempt: era.attempt,
		seed: era.seed,
		local: era.local(),
		participants: era.participants(),
		funding: era.funding(),
		exits: era.exits(),
		issuanceFiles: era.issuanceFiles()
	};

/** The profile's channel, with an issuance whose first proof reveals 2 decimals. */
const PROFILE = Buffer.alloc(32, 0x37);
const PROFILE_ATTEMPT = hex(Buffer.alloc(32, PROFILE[0] ^ 0x5a));
const META = proof.encodeFile(
	proof.newFile(proof.FileVersion.V0, [
		{
			...FUNDED,
			metaReveal: {
				type: 0,
				data: Buffer.from('meta'),
				decimalDisplay: 2,
				universeCommitments: false,
				unknownOddTypes: []
			}
		}
	])
);
const profile = (
	store: lightning.LightningStore = new lightning.MemoryLightningStore(),
	missing?: Missing
): lightning.LightningStore => {
	profileStore(store, {
		channelId: PROFILE,
		initiator: true,
		assets: [{ assetId: FUNDED_ASSET, local: 40n, peer: 60n }],
		histories: [META]
	});
	without(store, missing, PROFILE_ATTEMPT, hex(PROFILE));
	return store;
};
/** A round of the profile channel's identity with no members. */
const round = (): UpdateRound =>
	({
		channelId: hex(PROFILE),
		digest: Buffer.alloc(32, 1),
		stateNumber: 1n,
		localIsInitiator: true,
		members: []
	}) as unknown as UpdateRound;

describe('a channel asset era, read through one reader (#2151 T5a)', function () {
	this.timeout(60000);
	let opened: Fixture;
	before(async () => {
		opened = await openingFixture();
	});

	/** The initiator's device, its funding proofs imported when `confirmed`. */
	const device = async (
		generation: 4 | 5 = 4,
		missing?: Missing,
		confirmed = false
	): Promise<Device> => {
		const d = await opened.device(0, generation);
		if (confirmed) await d.importConfirmed();
		without(d.store, missing, opened.attempt);
		return d;
	};
	/** A splice of the opening at state 0, its live parent the opening. */
	const splice = (d: Device): WalletSpliceContext => {
		const parent: WalletSpliceParentView = {
			oldOutpoint: d.query.oldOutpoint,
			stateNumber: 0n,
			walletGeneration: 4
		};
		return {
			...d.query,
			...parent,
			attempt: Buffer.alloc(32, 71),
			isInitiator: true,
			currentParent: (): WalletSpliceParentView => parent
		};
	};
	const candidate = (): IOpeningCandidate => ({
		channelId: opened.attempt,
		fundingTxHex: hex(proof.encodeTx(opened.result.transaction)),
		fundingOutputIndex: 0,
		isInitiator: true,
		minimumDepth: 3,
		inputs: []
	});
	/**
	 * A claim on an updated or a spliced commitment of the channel, on the
	 * opening's own funding: a claim's era is its funding's (#2151 T5b2).
	 */
	const payout = (branch: 'update' | 'splice'): IAssetOpeningPayout =>
		({
			walletGeneration: 4,
			candidate: candidate(),
			holder: 'local',
			...(branch === 'update'
				? {
						update: {
							roundDigest: 'aa'.repeat(32),
							stateNumber: '1',
							fundingTxid: proof
								.txid(opened.result.transaction)
								.reverse()
								.toString('hex'),
							fundingOutputIndex: 0
						}
					}
				: {
						splice: {
							finalDigest: 'cc'.repeat(32),
							stateNumber: '0',
							generation: 'candidate',
							fundingTxid: proof
								.txid(opened.result.transaction)
								.reverse()
								.toString('hex'),
							fundingOutputIndex: 0
						}
					})
		}) as unknown as IAssetOpeningPayout;
	/** `run` over a funding wallet of `d`, closed after. */
	const funding = async (
		d: Device,
		run: (wallet: DualFundingWallet) => unknown
	): Promise<unknown> => {
		const wallet = new DualFundingWallet(
			d.wallet,
			d.store,
			{} as DualFundingPolicy,
			{} as AssetLightningStartOptions
		);
		try {
			return await run(wallet);
		} finally {
			wallet.close();
		}
	};
	const observation = (): WalletSpliceObservation => {
		const identity = {
			channelId: opened.attempt,
			finalDigest: 'cc'.repeat(32),
			fundingTxid: 'bb'.repeat(32),
			fundingOutputIndex: 0
		};
		return {
			...identity,
			blockHash: 'dd'.repeat(32),
			blockHeight: 1,
			currentLock: (): WalletSpliceLock => ({
				...identity,
				adopted: false,
				needsReconciliation: false
			})
		};
	};
	/** The locator the initiator's device projects at `generation`. */
	const locator = (d: Device, generation: 4 | 5): unknown => ({
		version: 1,
		channelId: opened.attempt,
		...(generation === 5 && {
			walletGeneration: 5,
			peerPayoutKey: opened.pair[1].payoutKey
		}),
		openingOutpoint: point(opened.oldOutpoint),
		payout: {
			pubKey: d.local.payout.pubKey,
			family: d.local.payout.family,
			index: d.local.payout.index
		}
	});
	/** Each store's outcome through `run`: the full store and each row missing. */
	const table = async (
		run: (missing?: Missing) => Promise<unknown>,
		expected: Partial<Record<'full' | Missing, Outcome>>
	): Promise<void> => {
		for (const [store, want] of Object.entries(expected))
			assert.deepEqual(
				await outcome(() =>
					run(store === 'full' ? undefined : (store as Missing))
				),
				want,
				store
			);
	};

	describe('the reader', () => {
		it('E1: a channel with no pointer has no era, and reading that reads two rows, the era head (#2151 T5b1) and the pointer', async () => {
			const { spliceEra } = await reader();
			const c = counting();
			assert.equal(spliceEra(c.store, 'ab'.repeat(32)), undefined);
			assert.deepEqual(c.keys, [
				ERA + 'ab'.repeat(32),
				OPENING + 'channel/' + 'ab'.repeat(32)
			]);
		});

		it("E2: a device's era is the opening, era 0 at state 0 with no digest, and making it reads the era head (#2151 T5b1) and the pointer only", async () => {
			const { spliceEra } = await reader();
			const c = counting((await device()).store);
			c.reset();
			const era = spliceEra(c.store, opened.attempt);
			assert.ok(era);
			assert.equal(era.kind, 'opening');
			assert.equal(era.index, 0);
			assert.equal(era.channelId, opened.attempt);
			assert.equal(era.attempt, opened.attempt);
			assert.deepEqual(era.seed, { stateNumber: 0n });
			assert.equal('digest' in era.seed, false);
			assert.deepEqual(c.keys, [
				ERA + opened.attempt,
				OPENING + 'channel/' + opened.attempt
			]);
		});

		it('E3: each member is its row as the sites decode it, read once on first use, undefined without it, and never kept across eras', async () => {
			const { spliceEra } = await reader();
			const d = await device();
			const raw = (name: string): string =>
				d.store.transaction((tx) =>
					tx.get(OPENING + name + '/' + opened.attempt)
				) ?? '';
			const decoded = (name: string): unknown =>
				unpack(unbytes(JSON.parse(raw(name)) as string));
			const c = counting(d.store);
			c.reset();
			const era = spliceEra(c.store, opened.attempt);
			assert.ok(era);
			for (const [kind, read, today] of [
				['local', era.local, JSON.parse(raw('local'))],
				['paired', era.participants, decoded('paired')],
				['final', era.funding, decoded('final')],
				['exits', era.exits, decoded('exits')]
			] as const) {
				c.reset();
				assert.deepEqual(read(), today, kind);
				assert.deepEqual(read(), today, kind);
				assert.deepEqual(c.kinds, { [kind]: 1 }, kind);
			}
			assert.deepEqual(era.local(), d.local);
			assert.deepEqual(era.participants(), opened.pair);
			for (const kind of ['local', 'paired', 'final', 'exits'] as const) {
				const gone = counting(d.store);
				without(gone.store, kind, opened.attempt);
				const lacking = spliceEra(gone.store, opened.attempt);
				assert.ok(lacking);
				const member = {
					local: lacking.local,
					paired: lacking.participants,
					final: lacking.funding,
					exits: lacking.exits
				}[kind];
				assert.equal(member(), undefined, kind);
			}
			const first = spliceEra(c.store, opened.attempt);
			assert.ok(first);
			assert.equal(first.local()?.peer, d.local.peer);
			save(c.store, 'local/' + opened.attempt, { ...d.local, peer: 'changed' });
			assert.equal(first.local()?.peer, d.local.peer);
			assert.equal(
				spliceEra(c.store, opened.attempt)?.local()?.peer,
				'changed'
			);
		});

		it("E4: issuanceFiles gives both proposals' input histories, initiator first, none when they hold none, and undefined without paired/", async () => {
			const { spliceEra } = await reader();
			const d = await device();
			const files = opened.pair.flatMap((p) =>
				p.inputs.flatMap((input) => input.assets.map((a) => a.history))
			);
			assert.ok(opened.pair.every((p) => p.inputs.length > 0));
			assert.deepEqual(
				spliceEra(d.store, opened.attempt)?.issuanceFiles(),
				files
			);
			const bare = opened.pair.map((p): Proposal => ({ ...p, inputs: [] }));
			d.store.transaction((tx) =>
				tx.put(
					OPENING + 'paired/' + opened.attempt,
					JSON.stringify(bytes(pack(bare)))
				)
			);
			assert.deepEqual(spliceEra(d.store, opened.attempt)?.issuanceFiles(), []);
			without(d.store, 'paired', opened.attempt);
			const era = spliceEra(d.store, opened.attempt);
			assert.ok(era);
			assert.equal(era.issuanceFiles(), undefined);
		});

		it("E5: the era over a transaction is the store's, the claim era of the opening's funding is the era (#2151 T5b2), and the opening and its channels are read by name", async () => {
			const {
				spliceEra,
				claimEra,
				openingAttempt,
				openingChannels,
				readAssetEra,
				storeKeys,
				storeRows
			} = await reader();
			const d = await device();
			const full = members(spliceEra(d.store, opened.attempt));
			assert.ok(full);
			assert.deepEqual(
				d.store.transaction((tx) =>
					members(readAssetEra((key) => tx.get(key), opened.attempt))
				),
				full
			);
			const own = point(opened.oldOutpoint);
			const claim = (channelId: string, at: string): AssetEra | undefined =>
				claimEra(storeRows(d.store), storeKeys(d.store), channelId, at);
			assert.deepEqual(
				members(claim(opened.attempt, own)),
				members(readAssetEra(storeRows(d.store), opened.attempt))
			);
			// A funding of no era, and a channel of none, give none.
			assert.equal(claim(opened.attempt, 'bb'.repeat(32) + ':0'), undefined);
			assert.equal(claim('cd'.repeat(32), own), undefined);
			assert.equal(
				openingAttempt(storeRows(d.store), opened.attempt),
				opened.attempt
			);
			assert.equal(
				openingAttempt(storeRows(d.store), 'cd'.repeat(32)),
				undefined
			);
			const store = new lightning.MemoryLightningStore();
			for (const id of ['cc', 'aa', 'bb'])
				keep(store, 'channel/' + id.repeat(32), Buffer.alloc(32, 1));
			assert.deepEqual(
				store.transaction((tx) => openingChannels(tx)),
				['aa', 'bb', 'cc'].map((id) => id.repeat(32))
			);
		});

		it('E6: a malformed pointer throws as the sites refuse it', async () => {
			const { spliceEra } = await reader();
			const store = new lightning.MemoryLightningStore();
			const id = 'ab'.repeat(32);
			for (const [value, text] of [
				['7', 'Invalid opening bytes'],
				[JSON.stringify('AB=='), 'Noncanonical opening bytes']
			]) {
				store.transaction((tx) => tx.put(OPENING + 'channel/' + id, value));
				assert.throws(() => spliceEra(store, id), { message: text });
			}
		});
	});

	describe('S1: each site, with no pointer and with a row missing, as before', () => {
		it('site 1, checkCurrent', async () => {
			await table(
				async (missing) => {
					const d = await device(4, missing);
					return checkCurrent(d.store, splice(d));
				},
				{
					full: { value: 'initiator' },
					pointer: { throws: NO_OPENING },
					local: { throws: NO_OPENING }
				}
			);
		});

		it('site 2, loadWalletSpliceParent after checkCurrent', async () => {
			await table(
				async (missing) => {
					const d = await device(4, missing, true);
					const ctx = splice(d);
					checkCurrent(d.store, ctx);
					const origin = await loadWalletSpliceParent(d.wallet, d.store, ctx);
					return {
						owner: origin.localOwner,
						payouts: origin.participants.map((p) => p.payoutKey)
					};
				},
				{
					full: {
						value: {
							owner: 'initiator',
							payouts: opened.pair.map((p) => p.payoutKey)
						}
					},
					pointer: { throws: NO_OPENING },
					local: { throws: NO_OPENING }
				}
			);
		});

		it('site 3, loadOpeningSpliceParent', async () => {
			await table(
				async (missing) => {
					const d = await device(4, missing, true);
					return (await loadOpeningSpliceParent(d.wallet, d.store, d.query))
						.localOwner;
				},
				{
					full: { value: 'initiator' },
					pointer: { throws: 'Missing admitted opening evidence' },
					local: { throws: 'No admitted opening plan' },
					paired: { throws: 'Missing admitted opening evidence' },
					final: { throws: 'Missing admitted opening evidence' },
					exits: { throws: 'Missing admitted opening evidence' }
				}
			);
		});

		it('site 4, signLiveSpliceExits', async () => {
			// Every store here is refused before site 4's own read: without the
			// pointer or local/ by checkCurrent (site 1), and the full store at
			// the secured inventory, which a splice at state 0 lacks. Site 4
			// itself is held by the update world on 0.47.0: its PINS, and the
			// CH1 case before signSpliceExits there.
			await table(
				async (missing) => {
					const d = await device(4, missing);
					return signLiveSpliceExits(
						d.wallet,
						d.store,
						splice(d),
						{} as WalletSpliceExitViews
					);
				},
				{
					full: { throws: 'Missing irrevocable asset update' },
					pointer: { throws: NO_OPENING },
					local: { throws: NO_OPENING }
				}
			);
		});

		it('site 5, verifyWalletSpliceFunding', async () => {
			const refused = 'Missing original generation four wallet admission';
			await table(
				async (missing) => {
					const d = await device(4, missing);
					return verifyWalletSpliceFunding(d.wallet, d.store, observation());
				},
				{
					full: { throws: 'No retained splice commitments' },
					pointer: { throws: refused },
					local: { throws: refused }
				}
			);
		});

		it('sites 6 to 8, updateFunding', async () => {
			await table(
				async (missing) => updateFunding(profile(undefined, missing), round()),
				{
					full: {
						throws: 'Update must cover every enforceable funding output'
					},
					pointer: { throws: 'Missing original opening' },
					local: {
						throws:
							'Update requires the original enrolled device and channel role'
					},
					paired: { throws: MISSING },
					final: { throws: MISSING }
				}
			);
		});

		it('site 9, readProfileChannel', async () => {
			await table(
				async (missing) => {
					const faults: string[] = [];
					const read = readProfileChannel(
						profile(undefined, missing),
						PROFILE,
						[],
						(error) => faults.push((error as Error).message)
					);
					return (
						read && {
							unreadable: read.view.unreadable === true,
							initiator: read.view.initiator,
							fundings: read.view.fundings.length,
							faults
						}
					);
				},
				{
					full: {
						value: {
							unreadable: false,
							initiator: true,
							fundings: 1,
							faults: []
						}
					},
					pointer: { value: undefined },
					local: {
						value: {
							unreadable: true,
							initiator: false,
							fundings: 0,
							faults: [
								'Update requires the original enrolled device and channel role'
							]
						}
					},
					paired: {
						value: {
							unreadable: true,
							initiator: true,
							fundings: 0,
							faults: [MISSING]
						}
					},
					final: {
						value: {
							unreadable: true,
							initiator: true,
							fundings: 0,
							faults: [MISSING]
						}
					}
				}
			);
		});

		it('site 10, profileDecimalDisplay', async () => {
			await table(
				async (missing) =>
					profileDecimalDisplay(
						profile(undefined, missing),
						PROFILE,
						FUNDED_ASSET
					),
				{
					full: { value: 2 },
					pointer: { value: undefined },
					local: { value: 2 },
					paired: { value: undefined },
					final: { value: 2 }
				}
			);
		});

		it('sites 11 and 12, recoverOutput on an updated and on a spliced commitment', async () => {
			for (const [branch, full, none] of [
				[
					'update',
					'Missing durable splice record',
					'Missing original update payout device'
				],
				[
					'splice',
					'No retained splice commitments',
					'Missing original splice payout owner'
				]
			] as const)
				await table(
					async (missing) =>
						funding(await device(4, missing), (wallet) =>
							wallet.recoverOutput(payout(branch))
						),
					{
						full: { throws: full },
						pointer: { throws: none },
						local: { throws: NO_PLAN }
					}
				);
		});

		it('sites 13 and 14, the recovery locator and the backup that lists it', async () => {
			for (const generation of [4, 5] as const) {
				const d = await device(generation);
				const expected = locator(d, generation);
				// A claim's locator, by the opening's own funding (#2151 T5b2).
				assert.deepEqual(
					d.store.transaction((tx) =>
						originalDualRecoveryLocator(
							tx,
							opened.attempt,
							point(opened.oldOutpoint)
						)
					),
					expected
				);
				const rows = [
					{
						key: dualRecoveryPrefix + opened.attempt,
						value: JSON.stringify(expected)
					}
				];
				assert.deepEqual(
					d.store.transaction((tx) => dualRecoveryLocators(tx)),
					rows
				);
				assert.deepEqual(assetLightningBackup(d.store).rows, rows);
			}
			const none = await device(5, 'pointer');
			assert.equal(
				none.store.transaction((tx) =>
					originalDualRecoveryLocator(
						tx,
						opened.attempt,
						point(opened.oldOutpoint)
					)
				),
				undefined
			);
			assert.deepEqual(
				none.store.transaction((tx) => dualRecoveryLocators(tx)),
				[]
			);
			assert.deepEqual(assetLightningBackup(none.store).rows, []);
		});

		it('site 15, retractFunding', async () => {
			await table(
				async (missing) =>
					funding(await device(4, missing), (wallet) =>
						wallet.retractFunding(candidate())
					),
				{
					full: { value: undefined },
					pointer: { throws: 'No admitted dual funding for this channel' },
					local: { throws: NO_PLAN }
				}
			);
		});
	});

	describe('CH1: a pointer with a missing row is refused as a missing record', () => {
		it('site 2: paired/ gone once checkCurrent passed', async () => {
			const d = await device(4, undefined, true);
			const ctx = splice(d);
			assert.equal(checkCurrent(d.store, ctx), 'initiator');
			without(d.store, 'paired', opened.attempt);
			await assert.rejects(loadWalletSpliceParent(d.wallet, d.store, ctx), {
				message: MISSING
			});
		});

		it('site 13: a generation 5 device without local/, final/ or paired/ gives no locator, and its backup throws', async () => {
			for (const missing of ['local', 'final', 'paired'] as const) {
				const d = await device(5, missing);
				assert.throws(
					() =>
						d.store.transaction((tx) =>
							originalDualRecoveryLocator(tx, opened.attempt)
						),
					{ message: MISSING },
					missing
				);
				assert.throws(
					() => d.store.transaction((tx) => dualRecoveryLocators(tx)),
					{ message: MISSING },
					missing
				);
				assert.throws(() => assetLightningBackup(d.store), {
					message: MISSING
				});
			}
		});
	});

	describe('C1: the rows each hot path reads', () => {
		it('readProfileChannel reads the pointer and paired/ once each', () => {
			const c = counting();
			profile(c.store);
			c.reset();
			assert.equal(
				readProfileChannel(c.store, PROFILE, [])?.view.unreadable,
				undefined
			);
			assert.deepEqual(c.kinds, { channel: 1, local: 1, paired: 1, final: 1 });
		});

		it('updateFunding reads the pointer, local/, paired/ and final/ once each, as before', async () => {
			const c = counting();
			profile(c.store);
			c.reset();
			assert.deepEqual(await outcome(() => updateFunding(c.store, round())), {
				throws: 'Update must cover every enforceable funding output'
			});
			assert.deepEqual(c.kinds, { channel: 1, local: 1, paired: 1, final: 1 });
		});

		it('checkCurrent reads the pointer and local/ once each, as before', async () => {
			const d = await device();
			const c = counting(d.store);
			c.reset();
			assert.equal(checkCurrent(c.store, splice(d)), 'initiator');
			assert.deepEqual(c.kinds, { channel: 1, local: 1 });
		});
	});

	it("SCAN: only the era module reads an opening's pointer, and the claim files read the claim era", () => {
		const dir = path.join(__dirname, '..', 'src');
		const source = (file: string): string =>
			fs.readFileSync(path.join(dir, file), 'utf8');
		const literal = "'channel/'";
		const counts: Record<string, number> = {};
		for (const file of fs.readdirSync(dir).sort()) {
			const n = source(file).split(literal).length - 1;
			if (n) counts[file] = n;
		}
		assert.deepEqual(counts, {
			// Its one pointer prefix.
			'lightning-asset-era.ts': 1,
			// The opening's writer of the pointer, matched below.
			'lightning-dual-funding.ts': 1,
			// The overlay's own channel rows, under tap/channel/v1/.
			'lightning-service.ts': 4
		});
		assert.deepEqual(
			source('lightning-dual-funding.ts')
				.split('\n')
				.filter((line) => line.includes(literal))
				.map((line) => line.trim()),
			["keep(this.store, 'channel/' + ctx.candidate.channelId, unhex(id, 32));"]
		);
		// The claim era by each claim's funding (#2151 T5b2): the update and
		// splice branches with the claimed commitment's, the locator with the
		// one its member names.
		for (const [file, claims] of [
			[
				'lightning-dual-backup.ts',
				[': claimEra(rows, (prefix) => tx.keys(prefix), channelId, claimed);']
			],
			[
				'lightning-dual-funding.ts',
				// And the HTLC claim's (#2151 T5b3), in its own form below.
				['? claimEra(', 'era = claimEra(', 'const era = claimEra(']
			]
		] as const) {
			assert.equal(
				source(file).match(/\b(?:assetEra|readAssetEra)\(/g),
				null,
				file
			);
			assert.deepEqual(
				source(file)
					.split('\n')
					.filter((line) => /\bclaimEra\(/.test(line))
					.map((line) => line.trim()),
				claims,
				file
			);
		}
		assert.equal(
			source('lightning-dual-funding.ts').match(
				/claimEra\(\s*storeRows\(this\.store\),\s*storeKeys\(this\.store\),\s*channelId,\s*fundingPoint\s*\)/g
			)?.length,
			2
		);
		assert.equal(
			source('lightning-dual-funding.ts').match(
				/claimEra\(\s*storeRows\(this\.store\),\s*storeKeys\(this\.store\),\s*ctx\.candidate\.channelId,\s*scope\.fundingTxid \+ ':' \+ scope\.fundingOutputIndex\s*\)/g
			)?.length,
			1
		);
	});
});
