import { TapError } from '../errors';
import {
	BatchState,
	type KeyRecord,
	type MintBatch,
	type OwnedAssetRecord
} from '../tapgarden/interface';
import {
	ReceiveState,
	SendState,
	type FreighterStores,
	type ReceiveRecord,
	type SendParcel
} from '../tapfreighter/interface';
import type { KeyIndexStore } from './keys';

/** Everything a host persists for one wallet and network. */
export interface StoreSet {
	stores: FreighterStores;
	keyIndexes: KeyIndexStore;
}

export interface StoreHarness {
	/** Empty stores over fresh backing data. */
	open(): Promise<StoreSet> | StoreSet;
	/**
	 * Closes `set` and opens new store objects over the same backing data,
	 * as a restarted process would. Leave it out for stores that do not
	 * persist, and the checks that need it are skipped.
	 */
	reopen?(set: StoreSet): Promise<StoreSet> | StoreSet;
}

export interface ConformanceCheck {
	name: string;
	/** Set when the harness cannot run the check, such as a reopen without `reopen`. */
	skip?: string;
	run(): Promise<void>;
}

export interface ConformanceResult {
	name: string;
	passed: boolean;
	skipped?: string;
	error?: unknown;
}

export const StoreConformanceErrorCode = 'ERR_STORE_CONFORMANCE';

const fail = (message: string): never => {
	throw new TapError(StoreConformanceErrorCode, message);
};
const check = (ok: boolean, message: string): void => {
	if (!ok) fail(message);
};

// JSON drops undefined fields, so a store may too.
const canonical = (v: unknown): unknown => {
	if (Buffer.isBuffer(v)) return `buffer:${v.toString('hex')}`;
	if (Array.isArray(v)) return v.map(canonical);
	if (v && typeof v === 'object')
		return Object.fromEntries(
			Object.entries(v)
				.filter(([, x]) => x !== undefined)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, x]) => [k, canonical(x)])
		);
	return v;
};
const show = (v: unknown): string => JSON.stringify(canonical(v));
const same = (got: unknown, want: unknown, what: string): void => {
	if (show(got) !== show(want))
		fail(`${what}: got ${show(got)}, want ${show(want)}`);
};

const hex = (n: number, bytes = 32): string =>
	n.toString(16).padStart(bytes * 2, '0');
const outPoint = (n: number): string => `${hex(200 + n)}:${n}`;
const asset = (
	n: number,
	op: number,
	extra: Partial<OwnedAssetRecord> = {}
): OwnedAssetRecord => ({
	assetId: hex(n),
	scriptKey: `02${hex(100 + n)}`,
	name: `asset ${n}`,
	type: 0,
	amount: '18446744073709551615',
	anchorOutPoint: outPoint(op),
	asset: `00${hex(n, 4)}`,
	...extra
});
const assetKey = (a: OwnedAssetRecord): string =>
	`${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
const assetKeys = (rows: OwnedAssetRecord[]): string[] =>
	rows.map(assetKey).sort();
const getAsset = async (
	s: FreighterStores,
	a: OwnedAssetRecord
): Promise<OwnedAssetRecord | undefined> =>
	s.assets.getAsset
		? s.assets.getAsset(a.assetId, a.scriptKey, a.anchorOutPoint)
		: (await s.assets.listAssets()).find((r) => assetKey(r) === assetKey(a));
const reserve = (
	s: FreighterStores,
	parcelId: string,
	rows: readonly OwnedAssetRecord[],
	reservedAt?: number
): Promise<boolean> => {
	if (!s.assets.reserveAssets) return fail('reserveAssets is missing');
	return s.assets.reserveAssets(parcelId, rows, reservedAt);
};
const release = async (s: FreighterStores, parcelId: string): Promise<void> => {
	if (!s.assets.releaseAssets) fail('releaseAssets is missing');
	await s.assets.releaseAssets!(parcelId);
};

const key = (n: number): KeyRecord => ({
	pubKey: `02${hex(300 + n)}`,
	family: 212,
	index: n
});
const fullBatch = (): MintBatch => ({
	id: `02${hex(1)}`,
	state: BatchState.Confirmed,
	batchKey: key(1),
	seedlings: [
		{
			name: 'credits',
			type: 0,
			amount: '340282366920938463463374607431768211455',
			assetVersion: 1,
			meta: '00ff',
			decimalDisplay: 2,
			groupInternalKey: key(2),
			groupKeyVersion: 1,
			scriptKey: key(3)
		}
	],
	feeRate: 1.5,
	genesis: {
		psbt: 'cHNidP8BAA==',
		genesisPoint: outPoint(1),
		anchorOutputIndex: 1,
		p2trOutputs: [{ outputIndex: 0, internalKey: `03${hex(9)}` }],
		tapCommitmentVersion: 2,
		assets: ['0001', '0002'],
		groupKeyReveals: [{ assetId: hex(1), reveal: 'ab' }],
		newGroups: [
			{
				groupKey: `02${hex(9)}`,
				version: 1,
				rawKey: key(4),
				anchorAssetId: hex(1),
				tapscriptRoot: '',
				anchorType: 0,
				decimalDisplay: 2
			}
		],
		signedTx: '0200'
	},
	block: { header: hex(7, 80), height: 840000, merkleProof: 'beef' },
	buried: false
});
const fullParcel = (
	id: string,
	state: SendState,
	extra: Partial<SendParcel> = {}
): SendParcel => ({
	id,
	state,
	addresses: ['taprt1example'],
	amounts: ['18446744073709551615'],
	feeRate: 2.25,
	burn: { assetId: hex(1), amount: '1' },
	packets: ['70736274ff'],
	unsignedPackets: ['70736274ff00'],
	inputs: [asset(1, 1, { reservedBy: id })],
	inputLocators: [
		{ assetId: hex(1), scriptKey: `02${hex(101)}`, anchorOutPoint: outPoint(1) }
	],
	prunedAssets: [{ anchor: outPoint(1), assets: ['00'] }],
	template: '{"version":2}',
	psbt: 'cHNidP8BAA==',
	signedTx: '0200000001',
	block: { header: hex(8, 80), height: 840001, merkleProof: 'beef' },
	proofs: [
		{
			locator: {
				assetId: hex(1),
				scriptKey: `02${hex(101)}`,
				anchorOutPoint: outPoint(2),
				groupKey: `02${hex(9)}`
			},
			file: 'ff',
			address: 'taprt1example',
			delivered: false
		}
	],
	...extra
});
const receive = (n: number, prefix = '02'): ReceiveRecord => ({
	id: `taprt1receive${n}`,
	address: `taprt1receive${n}`,
	genesis: `00${hex(n)}`,
	scriptKey: key(10 + n),
	anchorKey: { pubKey: `${prefix}${hex(400 + n)}`, family: 212, index: n },
	state: 0
});
// Resuming a Verified receive reads proofs back, so every field must survive.
const verifiedReceive = (n: number): ReceiveRecord => {
	const locator = {
		assetId: hex(n),
		scriptKey: `02${hex(5)}`,
		anchorOutPoint: outPoint(n),
		groupKey: `02${hex(9)}`
	};
	return {
		...receive(n),
		state: ReceiveState.Verified,
		locator,
		file: 'ff',
		proofs: [{ locator, file: 'ff', mailboxMessageId: '7' }],
		previousLocators: [{ ...locator, anchorOutPoint: outPoint(n + 10) }],
		groupProofs: ['00']
	};
};

/**
 * The store contract as checks, one per rule. Each check opens its own
 * stores from `harness`. A test framework can run them one by one; most
 * hosts call runStoreConformance instead.
 */
export const storeConformanceChecks = (
	harness: StoreHarness
): ConformanceCheck[] => {
	const open = async (): Promise<StoreSet> => harness.open();
	const reopen = async (set: StoreSet): Promise<StoreSet> =>
		harness.reopen ? harness.reopen(set) : fail('harness cannot reopen');
	const noReopen = harness.reopen ? undefined : 'the harness has no reopen';
	const c = (
		name: string,
		run: (s: StoreSet) => Promise<void>,
		skip?: string
	): ConformanceCheck => ({ name, skip, run: async () => run(await open()) });

	return [
		c(
			'mint batches round-trip exactly, and put replaces by id',
			async ({ stores }) => {
				const b = fullBatch();
				await stores.batches.putBatch(b);
				same(await stores.batches.getBatch(b.id), b, 'getBatch');
				const next = { ...b, state: BatchState.Finalized, buried: true };
				await stores.batches.putBatch(next);
				same(await stores.batches.getBatch(b.id), next, 'getBatch after put');
				same(await stores.batches.listBatches(), [next], 'listBatches');
				same(
					await stores.batches.getBatch('missing'),
					undefined,
					'missing batch'
				);
			}
		),
		c('asset groups round-trip exactly', async ({ stores }) => {
			const g = fullBatch().genesis!.newGroups[0];
			await stores.assets.putGroup(g);
			same(await stores.assets.getGroup(g.groupKey), g, 'getGroup');
			same(
				await stores.assets.getGroup(`03${hex(9)}`),
				undefined,
				'missing group'
			);
		}),
		c('records are copies, never live references', async ({ stores }) => {
			const a = asset(1, 1, { scriptKeyDescriptor: key(1) });
			await stores.assets.putAsset(a);
			a.amount = '1';
			a.scriptKeyDescriptor!.index = 99;
			const got = (await getAsset(stores, asset(1, 1)))!;
			same(
				got.amount,
				asset(1, 1).amount,
				'stored amount after the caller changed its object'
			);
			same(
				got.scriptKeyDescriptor?.index,
				1,
				'stored nested field after the caller changed its object'
			);
			got.amount = '2';
			same(
				(await getAsset(stores, asset(1, 1)))!.amount,
				asset(1, 1).amount,
				'stored amount after the reader changed its copy'
			);
			const listed = await stores.assets.listAssets();
			listed[0].amount = '3';
			same(
				(await getAsset(stores, asset(1, 1)))!.amount,
				asset(1, 1).amount,
				'stored amount after a listed copy changed'
			);
			const b = fullBatch();
			await stores.batches.putBatch(b);
			b.seedlings[0].name = 'changed';
			(await stores.batches.getBatch(b.id))!.seedlings[0].name = 'changed';
			same(
				(await stores.batches.getBatch(b.id))!.seedlings[0].name,
				'credits',
				'stored batch'
			);
		}),
		c('assets round-trip exactly, every field included', async ({ stores }) => {
			const a = asset(1, 1, {
				groupKey: `03${hex(9)}`,
				batchId: `02${hex(1)}`,
				scriptKeyDescriptor: key(1),
				scriptKeyTweak: hex(5),
				anchorKeyDescriptor: key(2),
				spentExternally: true,
				watchOnly: false
			});
			await stores.assets.putAsset(a);
			same(await getAsset(stores, a), a, 'getAsset');
			same(await stores.assets.listAssets(), [a], 'listAssets');
		}),
		c(
			'identity is asset ID, script key and anchor outpoint',
			async ({ stores }) => {
				const first = asset(1, 1);
				const second = { ...asset(1, 2), amount: '5' };
				const otherAsset = { ...asset(2, 1), scriptKey: first.scriptKey };
				const otherKey = { ...first, scriptKey: `02${hex(199)}`, amount: '6' };
				for (const a of [first, second, otherAsset, otherKey])
					await stores.assets.putAsset(a);
				same(await getAsset(stores, first), first, 'first receipt');
				same(
					await getAsset(stores, otherKey),
					otherKey,
					'another script key at the same asset ID and anchor'
				);
				same(
					await getAsset(stores, second),
					second,
					'second receipt at the same script key'
				);
				same(
					await getAsset(stores, otherAsset),
					otherAsset,
					'another asset at the same script key and anchor'
				);
				same(
					assetKeys(await stores.assets.listAssets()),
					assetKeys([first, second, otherAsset, otherKey]),
					'listAssets'
				);
				const p = stores.proofs;
				// Proofs that share an outpoint, an asset ID or a script key.
				const files: [string, OwnedAssetRecord, Buffer][] = [
					['first proof', first, Buffer.from('aa', 'hex')],
					['second proof', second, Buffer.from('bb', 'hex')],
					[
						'another asset at the same anchor',
						otherAsset,
						Buffer.from('cc', 'hex')
					],
					[
						'another script key at the same anchor',
						otherKey,
						Buffer.from('dd', 'hex')
					]
				];
				for (const [, a, file] of files)
					await p.putProofFile(a.assetId, a.scriptKey, file, a.anchorOutPoint);
				for (const [what, a, file] of files)
					same(
						await p.getProofFile(a.assetId, a.scriptKey, a.anchorOutPoint),
						file,
						what
					);
				same(
					await p.getProofFile(first.assetId, first.scriptKey, outPoint(3)),
					undefined,
					'missing proof'
				);
			}
		),
		c('proof files round-trip byte for byte, as copies', async ({ stores }) => {
			const a = asset(1, 1);
			const file = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
			await stores.proofs.putProofFile(
				a.assetId,
				a.scriptKey,
				file,
				a.anchorOutPoint
			);
			file[0] = 0xff;
			const got = (await stores.proofs.getProofFile(
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			))!;
			check(Buffer.isBuffer(got), 'getProofFile must return a Buffer');
			same(got[0], 0, 'first byte after the caller changed its buffer');
			same(got.length, 256, 'file length');
			got[1] = 0xff;
			same(
				(await stores.proofs.getProofFile(
					a.assetId,
					a.scriptKey,
					a.anchorOutPoint
				))![1],
				1,
				'second byte after the reader changed its copy'
			);
			await stores.proofs.putProofFile(
				a.assetId,
				a.scriptKey,
				Buffer.from('cafe', 'hex'),
				a.anchorOutPoint
			);
			same(
				await stores.proofs.getProofFile(
					a.assetId,
					a.scriptKey,
					a.anchorOutPoint
				),
				Buffer.from('cafe', 'hex'),
				'replaced file'
			);
		}),
		c('putAsset never clears spent', async ({ stores }) => {
			const a = asset(1, 1);
			await stores.assets.putAsset({ ...a, spent: true });
			await stores.assets.putAsset({ ...a, spent: false });
			same(
				(await getAsset(stores, a))?.spent,
				true,
				'spent after a replay with spent=false'
			);
			await stores.assets.putAsset(a);
			same(
				(await getAsset(stores, a))?.spent,
				true,
				'spent after a replay without spent'
			);
			same(
				assetKeys(await stores.assets.listAssets({ unspentOnly: true })),
				[],
				'unspentOnly listing'
			);
		}),
		c(
			'putAsset keeps the stored reservation of an unspent record',
			async ({ stores }) => {
				const a = asset(1, 1);
				await stores.assets.putAsset(a);
				check(
					await reserve(stores, 'p1', [a]),
					'reserveAssets refused an unspent record'
				);
				await stores.assets.putAsset({ ...a, amount: '7' });
				same(
					(await getAsset(stores, a))?.reservedBy,
					'p1',
					'reservedBy after a put without it'
				);
				same(
					(await getAsset(stores, a))?.amount,
					'7',
					'other fields still update'
				);
				await stores.assets.putAsset({ ...a, reservedBy: 'p2' });
				same(
					(await getAsset(stores, a))?.reservedBy,
					'p1',
					'reservedBy after a put naming another parcel'
				);
				const b = asset(2, 1);
				await stores.assets.putAsset({ ...b, reservedBy: 'p3' });
				same(
					(await getAsset(stores, b))?.reservedBy,
					undefined,
					'a new unspent record takes no reservation from put'
				);
				same(
					(
						await stores.assets.listAssets({ anchorOutPoint: a.anchorOutPoint })
					).find((r) => r.assetId === a.assetId)?.reservedBy,
					'p1',
					'reservedBy as listed'
				);
				await stores.assets.putAsset({ ...a, spent: true, reservedBy: 'p1' });
				same(
					await getAsset(stores, a),
					{ ...a, spent: true, reservedBy: 'p1' },
					'record once spent'
				);
			}
		),
		c('reserveAssets reserves every record or none', async ({ stores }) => {
			const rows = [asset(1, 1), asset(2, 1), asset(3, 2)];
			for (const a of rows) await stores.assets.putAsset(a);
			await stores.assets.putAsset({ ...asset(4, 2), spent: true });
			check(
				!(await reserve(stores, 'p', [
					...rows,
					{ ...asset(4, 2), spent: true }
				])),
				'reserved a set holding a spent record'
			);
			check(
				!(await reserve(stores, 'p', [...rows, asset(5, 2)])),
				'reserved a set holding a missing record'
			);
			for (const a of rows)
				same(
					(await getAsset(stores, a))?.reservedBy,
					undefined,
					`${a.name} after a refused reservation`
				);
			check(await reserve(stores, 'p', rows), 'refused a valid set');
			for (const a of rows)
				same(
					(await getAsset(stores, a))?.reservedBy,
					'p',
					`${a.name} after reserving`
				);
			check(
				await reserve(stores, 'p', rows),
				'refused the same set again for the same parcel'
			);
		}),
		c(
			'reserveAssets refuses spent, watch-only, changed and otherwise reserved records',
			async ({ stores }) => {
				const spent = { ...asset(1, 1), spent: true };
				const watch = asset(2, 1, { watchOnly: true });
				const changed = asset(3, 1);
				const taken = asset(4, 1);
				for (const a of [spent, watch, changed, taken])
					await stores.assets.putAsset(a);
				check(
					await reserve(stores, 'other', [taken]),
					'refused an unspent record'
				);
				check(
					!(await reserve(stores, 'p', [spent])),
					'reserved a spent record'
				);
				check(
					!(await reserve(stores, 'p', [{ ...spent, spent: false }])),
					'reserved a spent record given as unspent'
				);
				check(
					!(await reserve(stores, 'p', [watch])),
					'reserved a watch-only record'
				);
				check(
					!(await reserve(stores, 'p', [{ ...changed, asset: 'ff' }])),
					'reserved a record whose encoded asset changed'
				);
				check(
					!(await reserve(stores, 'p', [taken])),
					'reserved a record held by another parcel'
				);
				same(
					(await getAsset(stores, taken))?.reservedBy,
					'other',
					'owner of the held record'
				);
				same(
					(await getAsset(stores, changed))?.reservedBy,
					undefined,
					'changed record'
				);
			}
		),
		c(
			'concurrent reserveAssets calls never share a record',
			async ({ stores }) => {
				const rows = Array.from({ length: 8 }, (_, i) => asset(i + 1, 1));
				for (const a of rows) await stores.assets.putAsset(a);
				// Every parcel wants two neighbours, so each overlaps the next.
				const wants = rows.map((_, i) => [
					rows[i],
					rows[(i + 1) % rows.length]
				]);
				const won = await Promise.all(
					wants.map((w, i) => reserve(stores, `p${i}`, w))
				);
				const owners = new Map<string, string>();
				wants.forEach((w, i) => {
					if (!won[i]) return;
					for (const a of w) {
						check(
							!owners.has(assetKey(a)),
							`${a.name} granted to ${owners.get(assetKey(a))} and p${i}`
						);
						owners.set(assetKey(a), `p${i}`);
					}
				});
				check(won.some(Boolean), 'no concurrent reservation succeeded');
				for (const a of rows)
					same(
						(await getAsset(stores, a))?.reservedBy,
						owners.get(assetKey(a)),
						`owner of ${a.name}`
					);
			}
		),
		c(
			'reserveAssets records when it reserved, until releaseAssets clears it',
			async ({ stores }) => {
				const a = asset(1, 1);
				await stores.assets.putAsset(a);
				check(await reserve(stores, 'p', [a], 1000), 'refused a valid set');
				same((await getAsset(stores, a))?.reservedAt, 1000, 'reservedAt');
				check(
					await reserve(stores, 'p', [a], 2000),
					'refused the same set again for the same parcel'
				);
				same(
					(await getAsset(stores, a))?.reservedAt,
					1000,
					'reservedAt after reserving again for the same parcel'
				);
				await stores.assets.putAsset({ ...a, reservedAt: 5 });
				same(
					(await getAsset(stores, a))?.reservedAt,
					1000,
					'reservedAt after a put naming another time'
				);
				await release(stores, 'p');
				same(
					await getAsset(stores, a),
					a,
					'record released, reservedAt cleared'
				);
			}
		),
		c(
			"releaseAssets clears only that parcel's reservations, spent or not",
			async ({ stores }) => {
				const mine = [asset(1, 1), asset(2, 1)];
				const theirs = asset(3, 1);
				for (const a of [...mine, theirs]) await stores.assets.putAsset(a);
				check(await reserve(stores, 'p', mine), 'refused a valid set');
				check(await reserve(stores, 'q', [theirs]), 'refused a valid set');
				await stores.assets.putAsset({
					...mine[1],
					spent: true,
					reservedBy: 'p'
				});
				await release(stores, 'p');
				same(
					await getAsset(stores, mine[0]),
					mine[0],
					'released unspent record'
				);
				same(
					await getAsset(stores, mine[1]),
					{ ...mine[1], spent: true },
					'released spent record'
				);
				same(
					(await getAsset(stores, theirs))?.reservedBy,
					'q',
					"another parcel's record"
				);
				await release(stores, 'p');
				await release(stores, 'nobody');
				same(
					(await getAsset(stores, theirs))?.reservedBy,
					'q',
					'after releasing again'
				);
				check(
					await reserve(stores, 'r', [mine[0]]),
					'a released record can be reserved again'
				);
			}
		),
		c(
			'listAssets returns every record its filter matches',
			async ({ stores }) => {
				const g = `02${hex(9)}`;
				const rows = [
					asset(1, 1, { groupKey: g }),
					asset(1, 2, { groupKey: g, spent: true }),
					asset(2, 2, { groupKey: g, watchOnly: true }),
					asset(3, 2, { spentExternally: true }),
					{ ...asset(1, 3, { groupKey: g }), scriptKey: asset(1, 1).scriptKey }
				];
				for (const a of rows) await stores.assets.putAsset(a);
				check(await reserve(stores, 'p', [rows[0]]), 'refused a valid set');
				const q = async (
					f: Parameters<FreighterStores['assets']['listAssets']>[0],
					want: OwnedAssetRecord[]
				): Promise<void> =>
					same(
						assetKeys(await stores.assets.listAssets(f)),
						assetKeys(want),
						`listAssets(${JSON.stringify(f)})`
					);
				await q(undefined, rows);
				await q({}, rows);
				await q({ assetId: hex(1) }, [rows[0], rows[1], rows[4]]);
				await q({ groupKey: g }, [rows[0], rows[1], rows[2], rows[4]]);
				await q({ anchorOutPoint: outPoint(2) }, [rows[1], rows[2], rows[3]]);
				await q({ unspentOnly: true }, [rows[0], rows[2], rows[3], rows[4]]);
				await q({ assetId: hex(1), unspentOnly: true }, [rows[0], rows[4]]);
				await q({ groupKey: g, anchorOutPoint: outPoint(2) }, [
					rows[1],
					rows[2]
				]);
				await q({ assetId: hex(7) }, []);
				// Spending a record moves it out of the unspent listing.
				await stores.assets.putAsset({ ...rows[0], spent: true });
				await q({ unspentOnly: true }, [rows[2], rows[3], rows[4]]);
			}
		),
		c(
			'parcels round-trip exactly and list by activeOnly and unburiedOnly',
			async ({ stores }) => {
				const all = [
					...Object.values(SendState).map((s) => fullParcel(`p${s}`, s)),
					fullParcel('pb10', SendState.TransferProofs, { buried: true }),
					fullParcel('pb11', SendState.Complete, { buried: true })
				];
				for (const p of all) await stores.parcels.putParcel(p);
				same(await stores.parcels.getParcel(all[0].id), all[0], 'getParcel');
				same(
					await stores.parcels.getParcel('missing'),
					undefined,
					'missing parcel'
				);
				const ids = async (
					f?: Parameters<FreighterStores['parcels']['listParcels']>[0]
				): Promise<string[]> =>
					(await stores.parcels.listParcels(f)).map((p) => p.id).sort();
				const want = (pred: (p: SendParcel) => boolean): string[] =>
					all
						.filter(pred)
						.map((p) => p.id)
						.sort();
				const active = (p: SendParcel): boolean => p.state < SendState.Complete;
				const unburied = (p: SendParcel): boolean =>
					(p.state === SendState.TransferProofs ||
						p.state === SendState.Complete) &&
					!p.buried;
				same(
					await ids(),
					want(() => true),
					'listParcels()'
				);
				same(await ids({ activeOnly: true }), want(active), 'activeOnly');
				same(await ids({ unburiedOnly: true }), want(unburied), 'unburiedOnly');
				same(
					await ids({ activeOnly: true, unburiedOnly: true }),
					want((p) => active(p) && unburied(p)),
					'both'
				);
				// A parcel moving on leaves the listings it no longer matches.
				await stores.parcels.putParcel({
					...all[SendState.TransferProofs],
					state: SendState.Complete,
					buried: true
				});
				same(
					await ids({ unburiedOnly: true }),
					[`p${SendState.Complete}`],
					'unburiedOnly after burial'
				);
				same(
					(await ids({ activeOnly: true })).includes(
						`p${SendState.TransferProofs}`
					),
					false,
					'activeOnly after completion'
				);
			}
		),
		c(
			'receives round-trip exactly and list by internal key',
			async ({ stores }) => {
				const rows = [verifiedReceive(1), receive(2, '03'), receive(3)];
				for (const r of rows) await stores.receives.putReceive(r);
				same(
					await stores.receives.getReceive(rows[0].id),
					rows[0],
					'getReceive'
				);
				const ids = async (internalKey?: string): Promise<string[]> =>
					(
						await stores.receives.listReceives(
							internalKey === undefined ? undefined : { internalKey }
						)
					)
						.map((r) => r.id)
						.sort();
				same(await ids(), rows.map((r) => r.id).sort(), 'listReceives()');
				same(await ids(hex(401)), [rows[0].id], 'by key 1');
				same(await ids(hex(402)), [rows[1].id], 'by key 2');
				same(await ids(hex(499)), [], 'by an unknown key');
			}
		),
		c(
			'reserveNext counts up per family and never repeats under concurrency',
			async ({ keyIndexes }) => {
				same(
					[
						await keyIndexes.reserveNext(212),
						await keyIndexes.reserveNext(212)
					],
					[0, 1],
					'first indexes'
				);
				same(
					await keyIndexes.reserveNext(213),
					0,
					'another family starts at zero'
				);
				const got = await Promise.all(
					Array.from({ length: 20 }, () => keyIndexes.reserveNext(212))
				);
				same(new Set(got).size, got.length, 'distinct concurrent indexes');
				check(
					got.every((i) => i >= 2),
					'a concurrent index repeated an earlier one'
				);
			}
		),
		{
			name: 'reserveNext never repeats an index across a restart',
			skip: noReopen,
			run: async (): Promise<void> => {
				let set = await open();
				const before = await Promise.all(
					[0, 1, 2].map(() => set.keyIndexes.reserveNext(212))
				);
				set = await reopen(set);
				const after = await set.keyIndexes.reserveNext(212);
				check(
					!before.includes(after),
					`index ${after} handed out again after reopening`
				);
				same(
					await set.keyIndexes.reserveNext(213),
					0,
					'an unused family after reopening'
				);
			}
		},
		{
			name: 'every write is visible to stores reopened over the same data',
			skip: noReopen,
			run: async (): Promise<void> => {
				let set = await open();
				const a = asset(1, 1, { groupKey: `02${hex(9)}` });
				const spent = { ...asset(2, 1), spent: true };
				const b = fullBatch();
				const p = fullParcel('p1', SendState.Broadcast);
				const r = verifiedReceive(1);
				const file = Buffer.from('0102', 'hex');
				await set.stores.batches.putBatch(b);
				await set.stores.assets.putGroup(b.genesis!.newGroups[0]);
				await set.stores.assets.putAsset(a);
				await set.stores.assets.putAsset(spent);
				await set.stores.proofs.putProofFile(
					a.assetId,
					a.scriptKey,
					file,
					a.anchorOutPoint
				);
				await set.stores.parcels.putParcel(p);
				await set.stores.receives.putReceive(r);
				// Mid-flow: the parcel holds a reservation when the process stops.
				check(await reserve(set.stores, p.id, [a]), 'refused a valid set');
				set = await reopen(set);
				const s = set.stores;
				same(await s.batches.getBatch(b.id), b, 'batch');
				same(await s.batches.listBatches(), [b], 'listBatches');
				same(
					await s.assets.getGroup(b.genesis!.newGroups[0].groupKey),
					b.genesis!.newGroups[0],
					'group'
				);
				same(
					await getAsset(s, a),
					{ ...a, reservedBy: p.id },
					'reserved asset'
				);
				same(await getAsset(s, spent), spent, 'spent asset');
				same(
					assetKeys(await s.assets.listAssets({ unspentOnly: true })),
					[assetKey(a)],
					'unspent listing'
				);
				same(
					assetKeys(await s.assets.listAssets({ groupKey: a.groupKey })),
					[assetKey(a)],
					'group listing'
				);
				same(
					await s.proofs.getProofFile(a.assetId, a.scriptKey, a.anchorOutPoint),
					file,
					'proof file'
				);
				same(await s.parcels.getParcel(p.id), p, 'parcel');
				same(
					(await s.parcels.listParcels({ activeOnly: true })).map((x) => x.id),
					[p.id],
					'active parcels'
				);
				same(await s.receives.getReceive(r.id), r, 'receive');
				same(
					(await s.receives.listReceives({ internalKey: hex(401) })).map(
						(x) => x.id
					),
					[r.id],
					'receives by key'
				);
				// The reservation still excludes other parcels, and its owner can release it.
				check(
					!(await reserve(s, 'other', [a])),
					'another parcel took a reservation made before the restart'
				);
				await release(s, p.id);
				set = await reopen(set);
				same(
					(await getAsset(set.stores, a))?.reservedBy,
					undefined,
					'reservation released before the second restart'
				);
				check(
					await reserve(set.stores, 'other', [a]),
					'a released record could not be reserved after a restart'
				);
			}
		}
	];
};

/**
 * Runs every check against `harness`, or against stores from `open` when
 * given a function, and resolves with each result. Rejects with
 * ERR_STORE_CONFORMANCE naming every failed check. A store that passes
 * meets the contract the minter and freighter rely on.
 */
export const runStoreConformance = async (
	harness: StoreHarness | (() => Promise<StoreSet> | StoreSet)
): Promise<ConformanceResult[]> => {
	const h = typeof harness === 'function' ? { open: harness } : harness;
	const results: ConformanceResult[] = [];
	for (const c of storeConformanceChecks(h)) {
		if (c.skip) {
			results.push({ name: c.name, passed: true, skipped: c.skip });
			continue;
		}
		try {
			await c.run();
			results.push({ name: c.name, passed: true });
		} catch (error) {
			results.push({ name: c.name, passed: false, error });
		}
	}
	const failed = results.filter((r) => !r.passed);
	if (failed.length)
		throw new TapError(
			StoreConformanceErrorCode,
			`store conformance failed:\n${failed
				.map((r) => `- ${r.name}: ${(r.error as Error)?.message ?? r.error}`)
				.join('\n')}`
		);
	return results;
};
