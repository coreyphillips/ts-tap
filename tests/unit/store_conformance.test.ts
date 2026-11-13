import { expect } from 'chai';
import {
	memoryFreighterStores,
	SendState,
	type FreighterStores,
	type ReceiveRecord,
	type SendParcel
} from '../../src/tapfreighter';
import type { OwnedAssetRecord } from '../../src/tapgarden';

/**
 * The query contract every store must meet. A store may return extra
 * records for a filter, since callers filter again, but must never leave
 * out one that matches, so these check the exact sets.
 */
const conformance = (
	name: string,
	make: () => FreighterStores | Promise<FreighterStores>
): Mocha.Suite =>
	describe(`${name} store queries`, () => {
		const id = (n: number): string => n.toString(16).padStart(64, '0');
		const asset = (
			n: number,
			op: number,
			extra: Partial<OwnedAssetRecord> = {}
		): OwnedAssetRecord => ({
			assetId: id(n),
			scriptKey: `02${id(100 + n)}`,
			name: `a${n}`,
			type: 0,
			amount: '10',
			anchorOutPoint: `${id(200 + op)}:${op}`,
			asset: '00',
			...extra
		});
		const key = (a: OwnedAssetRecord): string =>
			`${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`;
		const keys = (rows: OwnedAssetRecord[]): string[] => rows.map(key).sort();

		const seeded = async (): Promise<{
			stores: FreighterStores;
			rows: OwnedAssetRecord[];
		}> => {
			const stores = await make();
			const rows = [
				asset(1, 1, { groupKey: `02${id(9)}` }),
				asset(1, 2, { groupKey: `02${id(9)}`, spent: true }),
				asset(2, 2, { groupKey: `02${id(9)}`, watchOnly: true }),
				asset(3, 2, { spentExternally: true }),
				// Same asset and script key as the first, at another anchor.
				{
					...asset(1, 3, { groupKey: `02${id(9)}` }),
					scriptKey: asset(1, 1).scriptKey
				}
			];
			for (const a of rows) await stores.assets.putAsset(a);
			return { stores, rows };
		};

		it('lists assets by asset ID, group key, anchor and spent state', async () => {
			const { stores, rows } = await seeded();
			const expectQuery = async (
				filter: Parameters<FreighterStores['assets']['listAssets']>[0],
				want: OwnedAssetRecord[]
			): Promise<void> => {
				expect(
					keys(await stores.assets.listAssets(filter)),
					JSON.stringify(filter)
				).deep.equal(keys(want));
			};
			await expectQuery(undefined, rows);
			await expectQuery({}, rows);
			await expectQuery({ assetId: id(1) }, [rows[0], rows[1], rows[4]]);
			await expectQuery({ groupKey: `02${id(9)}` }, [
				rows[0],
				rows[1],
				rows[2],
				rows[4]
			]);
			await expectQuery({ anchorOutPoint: rows[1].anchorOutPoint }, [
				rows[1],
				rows[2],
				rows[3]
			]);
			await expectQuery({ unspentOnly: true }, [
				rows[0],
				rows[2],
				rows[3],
				rows[4]
			]);
			await expectQuery({ assetId: id(1), unspentOnly: true }, [
				rows[0],
				rows[4]
			]);
			await expectQuery(
				{ groupKey: `02${id(9)}`, anchorOutPoint: rows[1].anchorOutPoint },
				[rows[1], rows[2]]
			);
			await expectQuery({ assetId: id(7) }, []);
		});

		it('gets one asset by its full identity, as a copy', async () => {
			const { stores, rows } = await seeded();
			const get = stores.assets.getAsset!.bind(stores.assets);
			for (const a of rows)
				expect(await get(a.assetId, a.scriptKey, a.anchorOutPoint)).deep.equal(
					a
				);
			expect(
				await get(rows[0].assetId, rows[0].scriptKey, `${id(250)}:0`)
			).equal(undefined);
			const copy = (await get(
				rows[0].assetId,
				rows[0].scriptKey,
				rows[0].anchorOutPoint
			))!;
			copy.amount = '99';
			expect(
				(await get(rows[0].assetId, rows[0].scriptKey, rows[0].anchorOutPoint))!
					.amount
			).equal('10');
		});

		it('keeps spent and reservations through a replayed put, as every lookup sees them', async () => {
			const { stores, rows } = await seeded();
			await stores.assets.putAsset({ ...rows[1], spent: false });
			expect(
				keys(await stores.assets.listAssets({ unspentOnly: true }))
			).not.include(key(rows[1]));
			expect(await stores.assets.reserveAssets!('p', [rows[0]])).equal(true);
			await stores.assets.putAsset({ ...rows[0], reservedBy: undefined });
			expect(
				(
					await stores.assets.getAsset!(
						rows[0].assetId,
						rows[0].scriptKey,
						rows[0].anchorOutPoint
					)
				)?.reservedBy
			).equal('p');
			const [listed] = await stores.assets.listAssets({
				anchorOutPoint: rows[0].anchorOutPoint
			});
			expect(listed.reservedBy).equal('p');
		});

		it('lists active and unburied parcels', async () => {
			const stores = await make();
			const parcel = (
				state: SendState,
				extra: Partial<SendParcel> = {}
			): SendParcel => ({
				id: `${state}${extra.buried ? 'b' : ''}`,
				state,
				addresses: [],
				feeRate: 1,
				...extra
			});
			const all = [
				...Object.values(SendState).map((s) => parcel(s)),
				parcel(SendState.TransferProofs, { buried: true }),
				parcel(SendState.Complete, { buried: true })
			];
			for (const p of all) await stores.parcels.putParcel(p);
			const ids = async (
				filter?: Parameters<FreighterStores['parcels']['listParcels']>[0]
			): Promise<string[]> =>
				(await stores.parcels.listParcels(filter)).map((p) => p.id).sort();
			expect(await ids()).deep.equal(all.map((p) => p.id).sort());
			expect(await ids({ activeOnly: true })).deep.equal(
				all
					.filter((p) => p.state < SendState.Complete)
					.map((p) => p.id)
					.sort()
			);
			expect(await ids({ unburiedOnly: true })).deep.equal(
				[`${SendState.TransferProofs}`, `${SendState.Complete}`].sort()
			);
			expect(await ids({ activeOnly: true, unburiedOnly: true })).deep.equal([
				`${SendState.TransferProofs}`
			]);
		});

		it('lists receives by the x-only internal key of their address', async () => {
			const stores = await make();
			const receive = (n: number, prefix: string): ReceiveRecord => ({
				id: `addr${n}`,
				address: `addr${n}`,
				genesis: '00',
				scriptKey: { pubKey: `02${id(300 + n)}`, family: 212, index: n },
				anchorKey: { pubKey: `${prefix}${id(400 + n)}`, family: 212, index: n },
				state: 0
			});
			const rows = [receive(1, '02'), receive(2, '03'), receive(3, '02')];
			for (const r of rows) await stores.receives.putReceive(r);
			const ids = async (internalKey?: string): Promise<string[]> =>
				(
					await stores.receives.listReceives(
						internalKey === undefined ? undefined : { internalKey }
					)
				)
					.map((r) => r.id)
					.sort();
			expect(await ids()).deep.equal(['addr1', 'addr2', 'addr3']);
			expect(await ids(id(401))).deep.equal(['addr1']);
			expect(await ids(id(402))).deep.equal(['addr2']);
			expect(await ids(id(499))).deep.equal([]);
		});
	});

conformance('in-memory', () => memoryFreighterStores());
