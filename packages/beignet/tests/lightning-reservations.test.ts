import { expect } from 'chai';
import { readFileSync } from 'fs';
import { join } from 'path';
import { asset, proof, type tapgarden } from 'ts-tap';
import { assetLightningBackup } from '../src/lightning';
import {
	codeOf,
	innards,
	KEY,
	startedService,
	tick,
	withAssetEngine,
	type Started,
	rejection
} from './lightning-fakes';

const ID = Buffer.alloc(32, 0x42);
const OWNER = 'funding:' + ID.toString('hex');
const CHANNEL = Buffer.alloc(32, 0x21);
const funded = proof.decodeProof(
	Buffer.from(
		readFileSync(
			join(__dirname, '../../../tests/testdata/proof.hex'),
			'utf8'
		).trim(),
		'hex'
	)
);
const ASSET = asset.assetId(funded.asset).toString('hex');
const display = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
const point = (outPoint: asset.OutPoint): string =>
	`${display(outPoint.hash)}:${outPoint.index}`;
const tx = (inputs: asset.OutPoint[], tag: number): proof.MsgTx => ({
	version: 2,
	txIn: inputs.map((prevOut) => ({
		prevOut,
		signatureScript: Buffer.alloc(0),
		witness: [],
		sequence: 0
	})),
	txOut: [{ value: BigInt(tag), pkScript: Buffer.from('51', 'hex') }],
	lockTime: 0
});
const A: asset.OutPoint = { hash: Buffer.alloc(32, 9), index: 1 };
const B: asset.OutPoint = { hash: Buffer.alloc(32, 8), index: 0 };
/** The funding transaction: it spends both anchors. */
const FUNDING = tx([A, B], 1);
/** Another transaction that takes one of them. */
const OTHER = tx([A], 2);

/** What a backup carries of the funding transaction to rebuild its change from. */
const CHANGE_ROW = 'tap/ln/tap/channel/v1/funding-change/' + ID.toString('hex');
const CHANGE = {
	version: 1,
	pendingChannelId: ID.toString('hex'),
	fundingTxid: display(proof.txid(FUNDING)),
	stxo: true,
	template: '{}',
	packets: []
};

type Spent = { transaction: proof.MsgTx; height: number };
/** A chain the test moves: what spent each outpoint, and the tip. */
interface Chain {
	tip: number;
	spent: Map<string, Spent>;
}
const withChain = (started: Started, spender = true): Chain => {
	const chain: Chain = { tip: 100, spent: new Map() };
	Object.assign(started.wallet.chain, {
		currentHeight: async (): Promise<number> => chain.tip,
		...(spender
			? {
					spender: async (
						outPoint: asset.OutPoint
					): Promise<Spent | undefined> => chain.spent.get(point(outPoint))
				}
			: {})
	});
	return chain;
};

describe('a funding that cannot confirm, and a reservation with no flow', () => {
	let restore: () => void;
	beforeEach(() => {
		restore = withAssetEngine();
	});
	afterEach(() => restore());

	describe('a signed funding proven unable to confirm', () => {
		const terms = {
			peer: KEY,
			pendingChannelId: ID,
			assets: [{ assetId: Buffer.from(ASSET, 'hex'), amount: 5n }]
		};
		interface Dead extends Started {
			chain: Chain;
			held: Record<string, unknown>;
			flow: Record<string, unknown>;
			abandons: { conflict: proof.MsgTx; minConfirmations: number }[];
			reconciles: number;
			said(): { phase?: string; error?: string }[];
		}
		const dead = (options: object = {}, spender = true): Dead => {
			const started = startedService(undefined, options);
			const made: Dead = {
				...started,
				chain: withChain(started, spender),
				held: {
					terms,
					stage: 'offered',
					fundingSatoshis: 100_000n,
					inputs: [{ assetId: ASSET, amount: '5' }],
					packets: [],
					signedAnchor: FUNDING
				},
				flow: {
					terms,
					initiator: true,
					phase: 'broadcast',
					// The peer signed: a broadcast funding is past the point of no return.
					commitmentState: Buffer.alloc(1),
					fundingOutputs: [],
					signedAnchor: FUNDING
				},
				abandons: [],
				reconciles: 0,
				said: () =>
					started.events
						.filter((event) => event.type === 'channel')
						.filter((event) => event.error?.includes('cannot confirm'))
			};
			const { funding, fundingWallet } = innards(started.service);
			funding.list = (): unknown[] => [made.flow];
			funding.resume = async (): Promise<void> => undefined;
			fundingWallet.list = (): unknown[] => [made.held];
			fundingWallet.abandon = async (
				_id: Buffer,
				given: {
					conflict: proof.MsgTx;
					minConfirmations: number;
					reason: string;
				}
			): Promise<unknown> => {
				made.abandons.push(given);
				// As the wallet does: a reason on record stands.
				const reason = (made.held.abandoned as string) ?? given.reason;
				made.held = { ...made.held, stage: 'cancelled', abandoned: reason };
				made.flow = { ...made.flow, phase: 'failed', error: reason };
				return made.held;
			};
			Object.assign(started.wallet.freighter, {
				reconcile: async (): Promise<unknown[]> => {
					made.reconciles++;
					return [];
				}
			});
			return made;
		};
		const look = async (made: Dead): Promise<void> => {
			await made.service.resume();
			await tick();
		};

		it('is left alone while nothing, its own transaction, or a shallow conflict spends its inputs', async () => {
			const made = dead();
			await look(made);
			// Its own transaction: it is on its way.
			made.chain.spent.set(point(A), { transaction: FUNDING, height: 90 });
			await look(made);
			// A conflict in the mempool can still be evicted.
			made.chain.spent.set(point(A), { transaction: OTHER, height: 0 });
			await look(made);
			// One block short of the depth the wallet takes as final.
			made.chain.spent.set(point(A), { transaction: OTHER, height: 96 });
			await look(made);
			expect(made.abandons).to.deep.equal([]);
			expect(made.said()).to.deep.equal([]);
			expect(made.reconciles).to.equal(0);
			const [view] = made.service.channels();
			expect(view).to.deep.include({ signed: true, phase: 'broadcast' });
			expect(view.fundingReservation).to.equal(OWNER);
		});

		it('is given up once a conflict is buried at the depth the wallet takes as final, and said once', async () => {
			const made = dead();
			// The second input is the one that was taken.
			made.chain.spent.set(point(B), { transaction: tx([B], 3), height: 95 });
			await look(made);
			expect(made.abandons).to.have.length(1);
			expect(made.abandons[0].minConfirmations).to.equal(6);
			expect(
				proof.txid(made.abandons[0].conflict).equals(proof.txid(tx([B], 3)))
			).to.equal(true);
			expect(made.reconciles).to.equal(1);
			const reason =
				'the funding transaction cannot confirm: its input ' +
				`${point(B)} was spent by ${display(proof.txid(tx([B], 3)))}`;
			expect(made.said()).to.deep.equal([
				{
					type: 'channel',
					pendingChannelId: ID,
					phase: 'failed',
					error: reason
				}
			]);
			// Listed as ended, with nothing held, until the host drops it.
			const [view, ...rest] = made.service.channels();
			expect(rest).to.deep.equal([]);
			expect(view).to.deep.include({
				phase: 'failed',
				signed: true,
				engine: 'absent',
				error: reason
			});
			expect(view.fundingReservation).to.equal(undefined);
			await look(made);
			await look(made);
			expect(made.abandons).to.have.length(1);
			expect(made.said()).to.have.length(1);
			expect(made.errors).to.deep.equal([]);
			expect(made.service.forgetChannel(ID)).to.equal(true);
			expect(made.service.channels()).to.deep.equal([]);
		});

		it('carries a release that was cut short on to its end, with no second proof', async () => {
			// The proof held, and the release did not finish.
			const made = dead({}, false);
			made.held = { ...made.held, stage: 'cancelling', abandoned: 'spent' };
			await look(made);
			expect(made.abandons).to.have.length(1);
			expect(made.said()).to.deep.equal([]);
			expect(
				made.events.filter((event) => event.type === 'channel')
			).to.deep.equal([
				{
					type: 'channel',
					pendingChannelId: ID,
					phase: 'failed',
					error: 'spent'
				}
			]);
			await look(made);
			expect(made.abandons).to.have.length(1);
			// Released, and the flow's own record did not get its end.
			const late = dead({}, false);
			late.held = { ...late.held, stage: 'cancelled', abandoned: 'spent' };
			await look(late);
			expect(late.abandons).to.have.length(1);
			expect(late.flow.phase).to.equal('failed');
			// Released, with no flow record left to end.
			const gone = dead({}, false);
			gone.held = { ...gone.held, stage: 'cancelled', abandoned: 'spent' };
			innards(gone.service).funding.list = (): unknown[] => [];
			await look(gone);
			expect(gone.abandons).to.deep.equal([]);
		});

		it('uses the depth it was started with, and refuses one that is not a depth', async () => {
			const made = dead({ confirmationDepth: 2 });
			made.chain.spent.set(point(A), { transaction: OTHER, height: 100 });
			await look(made);
			expect(made.abandons).to.deep.equal([]);
			made.chain.tip = 101;
			await look(made);
			expect(made.abandons.map((item) => item.minConfirmations)).to.deep.equal([
				2
			]);
			for (const confirmationDepth of [0, 1.5, -3])
				expect(
					codeOf(() => startedService(undefined, { confirmationDepth }))
				).to.equal('ERR_BEIGNET_LN_INVALID');
		});

		it('is never given up by a chain that cannot say what spent an input, or once it confirmed', async () => {
			const blind = dead({}, false);
			await look(blind);
			expect(blind.abandons).to.deep.equal([]);
			for (const change of [{ stage: 'confirmed' }, { stage: 'cancelled' }]) {
				const made = dead();
				made.held = { ...made.held, ...change };
				made.chain.spent.set(point(A), { transaction: OTHER, height: 10 });
				await look(made);
				expect(made.abandons, change.stage).to.deep.equal([]);
			}
			const active = dead();
			active.flow = { ...active.flow, phase: 'active' };
			active.chain.spent.set(point(A), { transaction: OTHER, height: 10 });
			await look(active);
			expect(active.abandons).to.deep.equal([]);
		});
	});

	describe('reclaimFundingInputs, the way out for a funding that will not confirm', () => {
		const terms = {
			peer: KEY,
			pendingChannelId: ID,
			assets: [{ assetId: Buffer.from(ASSET, 'hex'), amount: 5n }]
		};
		/** The Bitcoin input the wallet froze for the funding: the second of its two. */
		const CONFLICT = tx([B], 7);
		interface Stuck extends Started {
			chain: Chain;
			held: Record<string, unknown>;
			flow: Record<string, unknown>;
			published: proof.MsgTx[];
			reclaims: unknown[][];
			abandons: unknown[];
		}
		const stuck = (reclaim: proof.MsgTx | false = CONFLICT): Stuck => {
			const started = startedService();
			const made: Stuck = {
				...started,
				chain: withChain(started),
				held: {
					terms,
					stage: 'offered',
					fundingSatoshis: 100_000n,
					inputs: [{ assetId: ASSET, amount: '5' }],
					packets: [],
					signedAnchor: FUNDING
				},
				flow: {
					terms,
					initiator: true,
					phase: 'broadcast',
					commitmentState: Buffer.alloc(1),
					fundingOutputs: [],
					signedAnchor: FUNDING
				},
				published: [],
				reclaims: [],
				abandons: []
			};
			const { funding, fundingWallet } = innards(started.service);
			funding.list = (): unknown[] => [made.flow];
			funding.resume = async (): Promise<void> => undefined;
			fundingWallet.list = (): unknown[] => [made.held];
			fundingWallet.abandon = async (
				_id: Buffer,
				given: { reason: string }
			): Promise<unknown> => {
				made.abandons.push(given);
				made.held = {
					...made.held,
					stage: 'cancelled',
					abandoned: given.reason
				};
				made.flow = { ...made.flow, phase: 'failed', error: given.reason };
				return made.held;
			};
			Object.assign(started.wallet.freighter, {
				reconcile: async (): Promise<unknown[]> => []
			});
			Object.assign(started.wallet.anchor, {
				broadcast: async (transaction: proof.MsgTx): Promise<void> => {
					made.published.push(transaction);
				},
				...(reclaim
					? {
							reclaimFunding: async (
								...args: unknown[]
							): Promise<{ transaction: proof.MsgTx; fee: bigint }> => {
								made.reclaims.push(args);
								return { transaction: reclaim, fee: 420n };
							}
						}
					: {})
			});
			return made;
		};
		const look = async (made: Stuck): Promise<void> => {
			await made.service.resume();
			await tick();
		};
		const call = (made: Stuck, feeRate = 9): Promise<unknown> =>
			made.service.reclaimFundingInputs({ pendingChannelId: ID, feeRate });

		it('publishes a spend of a funding input back to the wallet, and releases nothing by itself', async () => {
			const made = stuck();
			const result = (await call(made)) as {
				txid: Buffer;
				transaction: proof.MsgTx;
				feeSat: bigint;
			};
			expect(made.reclaims).to.deep.equal([[OWNER, 9]]);
			expect(made.published).to.deep.equal([CONFLICT]);
			expect(result.txid.equals(proof.txid(CONFLICT))).to.equal(true);
			expect(result.feeSat).to.equal(420n);
			expect(made.abandons).to.deep.equal([]);
			const [view] = made.service.channels();
			expect(view).to.deep.include({ signed: true, phase: 'broadcast' });
			expect(view.fundingReservation).to.equal(OWNER);
		});

		it('ends the open once the conflicting spend is buried: the first order of confirmation', async () => {
			const made = stuck();
			await call(made);
			// In the mempool, then short of the depth: the funding could still win.
			for (const height of [0, 96]) {
				made.chain.spent.set(point(B), { transaction: CONFLICT, height });
				await look(made);
				expect(made.abandons).to.deep.equal([]);
			}
			made.chain.tip = 101;
			await look(made);
			expect(made.abandons).to.have.length(1);
			const [view] = made.service.channels();
			expect(view).to.deep.include({ phase: 'failed', engine: 'absent' });
			expect(view.error).to.contain('cannot confirm');
			expect(view.error).to.contain(display(proof.txid(CONFLICT)));
			// Ended: there is nothing left to spend back.
			expect(await rejection(call(made))).to.equal('ERR_BEIGNET_LN_FUNDING');
			expect(made.published).to.have.length(1);
		});

		it('changes nothing when the funding transaction confirms instead: the other order', async () => {
			const made = stuck();
			await call(made);
			// The funding transaction took both inputs, and is buried.
			made.chain.spent.set(point(A), { transaction: FUNDING, height: 90 });
			made.chain.spent.set(point(B), { transaction: FUNDING, height: 90 });
			await look(made);
			made.chain.tip = 200;
			await look(made);
			expect(made.abandons).to.deep.equal([]);
			const [view] = made.service.channels();
			expect(view).to.deep.include({ signed: true, phase: 'broadcast' });
			expect(view.fundingReservation).to.equal(OWNER);
			// And it is refused from here on: the funding is confirmed.
			expect(await rejection(call(made))).to.equal('ERR_BEIGNET_LN_FUNDING');
			expect(made.published).to.have.length(1);
		});

		it('is refused while the funding is confirmed, unsigned, ended or unknown, and publishes nothing', async () => {
			const confirmed = stuck();
			confirmed.held = { ...confirmed.held, stage: 'confirmed' };
			const active = stuck();
			active.flow = { ...active.flow, phase: 'active' };
			const mined = stuck();
			mined.chain.spent.set(point(A), { transaction: FUNDING, height: 100 });
			const unsigned = stuck();
			unsigned.held = { ...unsigned.held, signedAnchor: undefined };
			const ended = stuck();
			ended.held = { ...ended.held, stage: 'cancelled' };
			const unable = stuck(false);
			// A wallet that answers with a transaction that conflicts with nothing.
			const stray = stuck(tx([{ hash: Buffer.alloc(32, 3), index: 0 }], 8));
			for (const made of [
				confirmed,
				active,
				mined,
				unsigned,
				ended,
				unable,
				stray
			]) {
				expect(await rejection(call(made))).to.equal('ERR_BEIGNET_LN_FUNDING');
				expect(made.published).to.deep.equal([]);
			}
			// In the mempool is not confirmed: the spend is still made.
			const pending = stuck();
			pending.chain.spent.set(point(A), { transaction: FUNDING, height: 0 });
			await call(pending);
			expect(pending.published).to.have.length(1);
			const unknown = stuck();
			unknown.held = {
				...unknown.held,
				terms: { ...terms, pendingChannelId: CHANNEL }
			};
			expect(await rejection(call(unknown))).to.equal(
				'ERR_BEIGNET_LN_UNKNOWN_CHANNEL'
			);
		});
	});

	describe('settleFundingReservations', () => {
		const record = (
			anchor: asset.OutPoint,
			amount: string,
			assetId = ASSET
		): tapgarden.OwnedAssetRecord => ({
			assetId,
			scriptKey: funded.asset.scriptKey.toString('hex'),
			name: 'units',
			type: 0,
			amount,
			anchorOutPoint: point(anchor),
			asset: asset.encodeAsset(funded.asset).toString('hex')
		});
		interface Restored extends Started {
			chain: Chain;
			reserved(): Promise<tapgarden.OwnedAssetRecord[]>;
			all(): Promise<tapgarden.OwnedAssetRecord[]>;
		}
		/**
		 * A wallet as a restore leaves it: on-chain records reserved for a
		 * funding, no flow, and the channel's last look when `seen` is given.
		 */
		const restored = async (
			seen: { fundingTxid?: string } | false = {
				fundingTxid: display(proof.txid(FUNDING))
			},
			spender = true
		): Promise<Restored> => {
			const started = startedService();
			const assets = started.wallet.stores.assets;
			const records = [record(A, '4'), record(B, '3')];
			for (const item of records) await assets.putAsset(item);
			expect(await assets.reserveAssets!(OWNER, records)).to.equal(true);
			if (seen)
				started.backend.set(
					'tap/ln/tap/channel/v1/last/' + CHANNEL.toString('hex'),
					JSON.stringify({
						version: 1,
						pendingChannelId: ID.toString('hex'),
						peer: KEY.toString('hex'),
						initiator: true,
						fundingSatoshis: '100000',
						...seen,
						assets: [{ assetId: ASSET, amount: '5' }],
						decimalDisplay: 0,
						local: '5',
						remote: '0',
						state: 'NORMAL'
					})
				);
			const all = (): Promise<tapgarden.OwnedAssetRecord[]> =>
				assets.listAssets();
			return {
				...started,
				chain: withChain(started, spender),
				all,
				reserved: async () =>
					(await all()).filter((item) => item.reservedBy === OWNER)
			};
		};
		const both = (made: Restored, spent: Spent): void => {
			made.chain.spent.set(point(A), spent);
			made.chain.spent.set(point(B), spent);
		};

		it('reports nothing where no funding left a reservation', async () => {
			const started = startedService();
			withChain(started);
			const assets = started.wallet.stores.assets;
			await assets.putAsset(record(A, '4'));
			// A send's reservation is not a funding's.
			await assets.reserveAssets!('parcel-1', [record(A, '4')]);
			expect(await started.service.settleFundingReservations()).to.deep.equal(
				[]
			);
			expect((await assets.listAssets())[0].reservedBy).to.equal('parcel-1');
		});

		it('releases a reservation whose anchors nothing has spent, when no funding transaction is on record', async () => {
			const made = await restored(false);
			const [report, ...rest] = await made.service.settleFundingReservations();
			expect(rest).to.deep.equal([]);
			expect(report).to.deep.include({
				reservation: OWNER,
				outcome: 'released'
			});
			expect(report.pendingChannelId.equals(ID)).to.equal(true);
			expect(report.fundingTxid).to.equal(undefined);
			expect(report.assets).to.deep.equal([
				{ assetId: Buffer.from(ASSET, 'hex'), amount: 7n }
			]);
			expect(await made.reserved()).to.deep.equal([]);
			expect((await made.all()).every((item) => !item.spent)).to.equal(true);
			// Settled: a second run finds nothing.
			expect(await made.service.settleFundingReservations()).to.deep.equal([]);
		});

		it('keeps a reservation whose funding transaction is on record while nothing has spent its inputs: it can still confirm', async () => {
			// On record through the channel as it was last seen, or through
			// what a backup carries to rebuild the funding's change.
			const seen = await restored();
			const signedOnly = await restored(false);
			signedOnly.backend.set(CHANGE_ROW, JSON.stringify(CHANGE));
			for (const made of [seen, signedOnly]) {
				for (let run = 0; run < 2; run++) {
					const [report, ...rest] =
						await made.service.settleFundingReservations();
					expect(rest).to.deep.equal([]);
					expect(report).to.deep.include({
						outcome: 'kept',
						fundingTxid: display(proof.txid(FUNDING))
					});
					expect(report.reason).to.contain('may still confirm');
				}
				expect(await made.reserved()).to.have.length(2);
			}
		});

		it('releases it on the one proof that the funding cannot confirm: an anchor spent by another transaction, buried', async () => {
			const made = await restored();
			let reconciles = 0;
			Object.assign(made.wallet.freighter, {
				reconcile: async (): Promise<unknown[]> => {
					reconciles++;
					return [];
				}
			});
			// In the mempool, then one block short: it proves nothing yet.
			for (const height of [0, 96]) {
				made.chain.spent.set(point(A), { transaction: OTHER, height });
				const [waiting] = await made.service.settleFundingReservations();
				expect(waiting.outcome).to.equal('kept');
				expect(waiting.reason).to.contain('not buried deep enough');
				expect(await made.reserved()).to.have.length(2);
			}
			expect(reconciles).to.equal(0);
			made.chain.tip = 101;
			const [report, ...rest] = await made.service.settleFundingReservations();
			expect(rest).to.deep.equal([]);
			expect(report.outcome).to.equal('released');
			expect(report.reason).to.contain('cannot confirm');
			expect(report.reason).to.contain(display(proof.txid(OTHER)));
			expect(await made.reserved()).to.deep.equal([]);
			// The anchor the other transaction took is for reconcile to find.
			expect(reconciles).to.equal(1);
			expect(await made.service.settleFundingReservations()).to.deep.equal([]);
		});

		it('moves a reservation the recorded funding transaction spent out of the on-chain records, once it is buried', async () => {
			const made = await restored();
			// In the mempool, then one block short: kept, and looked at again.
			for (const height of [0, 96]) {
				both(made, { transaction: FUNDING, height });
				const [waiting] = await made.service.settleFundingReservations();
				expect(waiting.outcome).to.equal('kept');
				expect(waiting.reason).to.contain('not buried deep enough');
				expect(await made.reserved()).to.have.length(2);
			}
			made.chain.tip = 101;
			const [report, ...rest] = await made.service.settleFundingReservations();
			expect(rest).to.deep.equal([]);
			expect(report.outcome).to.equal('moved');
			expect(report.channelId!.equals(CHANNEL)).to.equal(true);
			expect(report.fundingTxid).to.equal(display(proof.txid(FUNDING)));
			// Seven units went in and the channel was funded with five.
			expect(report.change).to.deep.equal([
				{ assetId: Buffer.from(ASSET, 'hex'), amount: 2n }
			]);
			expect(report.reason).to.equal(undefined);
			// No record of the funding transaction came with the backup, so
			// its outputs could not be rebuilt, and the report says so.
			expect(report.changeRestored).to.equal(false);
			expect(await made.reserved()).to.deep.equal([]);
			expect((await made.all()).every((item) => item.spent)).to.equal(true);
			// The units are the channel's, which the engine does not hold.
			const [view] = made.service.channels();
			expect(view).to.deep.include({
				engine: 'missing',
				localAssetBalance: 5n
			});
			expect(await made.service.settleFundingReservations()).to.deep.equal([]);
		});

		it('keeps what it cannot judge, with the reason', async () => {
			const cases: [string, Restored, string][] = [];
			const unknown = await restored(false);
			both(unknown, { transaction: FUNDING, height: 10 });
			cases.push(['no look', unknown, 'no funding transaction is on record']);
			const unsigned = await restored({});
			both(unsigned, { transaction: FUNDING, height: 10 });
			cases.push(['no txid', unsigned, 'no funding transaction is on record']);
			const mixed = await restored();
			mixed.chain.spent.set(point(A), { transaction: FUNDING, height: 10 });
			cases.push(['mixed', mixed, 'not all spent by one transaction']);
			const split = await restored();
			split.chain.spent.set(point(A), { transaction: FUNDING, height: 10 });
			split.chain.spent.set(point(B), { transaction: tx([B], 5), height: 10 });
			cases.push(['split', split, 'not all spent by one transaction']);
			const blind = await restored(undefined, false);
			cases.push(['blind', blind, 'cannot say what spent an anchor']);
			for (const [name, made, reason] of cases) {
				const [report, ...rest] =
					await made.service.settleFundingReservations();
				expect(rest, name).to.deep.equal([]);
				expect(report.outcome, name).to.equal('kept');
				expect(report.reason, name).to.contain(reason);
				expect(report.assets, name).to.deep.equal([
					{ assetId: Buffer.from(ASSET, 'hex'), amount: 7n }
				]);
				expect(await made.reserved(), name).to.have.length(2);
				expect(
					(await made.all()).some((item) => item.spent),
					name
				).to.equal(false);
			}
		});

		it('brings the outputs of the funding transaction back with what the backup carried of it, in the write that marks the inputs spent', async () => {
			const made = await restored();
			made.backend.set(CHANGE_ROW, JSON.stringify(CHANGE));
			const calls: unknown[][] = [];
			let fault: Error | undefined = new Error('the proof store is away');
			innards(made.service).fundingWallet.restoreTransition = async (
				...args: unknown[]
			): Promise<unknown[]> => {
				calls.push(args);
				if (fault) throw fault;
				// As the wallet does: inputs spent and outputs stored, one write.
				const stores = made.wallet.stores;
				expect(
					await stores.commitAssetTransition!({
						reservationId: OWNER,
						inputs: await made.reserved(),
						outputs: [
							{
								record: {
									...record({ hash: proof.txid(FUNDING), index: 1 }, '2'),
									anchorOutPoint: `${display(proof.txid(FUNDING))}:1`
								},
								file: Buffer.from('a proof file')
							}
						]
					})
				).to.equal(true);
				return [];
			};
			both(made, { transaction: FUNDING, height: 95 });
			// Not while it cannot be done: nothing is marked spent without it.
			const [failed] = await made.service.settleFundingReservations();
			expect(failed.outcome).to.equal('kept');
			expect(failed.reason).to.contain('the proof store is away');
			expect(await made.reserved()).to.have.length(2);
			expect(made.backend.rows.has(CHANGE_ROW)).to.equal(true);
			fault = undefined;
			const [report, ...rest] = await made.service.settleFundingReservations();
			expect(rest).to.deep.equal([]);
			expect(report).to.deep.include({
				outcome: 'moved',
				changeRestored: true,
				fundingTxid: display(proof.txid(FUNDING))
			});
			expect(report.change).to.deep.equal([
				{ assetId: Buffer.from(ASSET, 'hex'), amount: 2n }
			]);
			// Called with the record, the transaction as the chain has it, and
			// the depth the wallet takes as final.
			expect(calls[1][0]).to.deep.equal(CHANGE);
			expect(
				proof.txid(calls[1][1] as proof.MsgTx).equals(proof.txid(FUNDING))
			).to.equal(true);
			expect(calls[1][2]).to.equal(6);
			const all = await made.all();
			expect(all.filter((item) => !item.spent)).to.have.length(1);
			expect(all.find((item) => !item.spent)).to.include({
				amount: '2',
				anchorOutPoint: `${display(proof.txid(FUNDING))}:1`
			});
			expect(made.backend.rows.has(CHANGE_ROW)).to.equal(false);
			expect(await made.service.settleFundingReservations()).to.deep.equal([]);
		});

		it('carries what rebuilds a funding change in the backup, and nothing else new', () => {
			const started = startedService();
			started.backend.set(CHANGE_ROW, JSON.stringify(CHANGE));
			started.backend.set(
				'tap/ln/tap/channel/v1/sent/' + 'ab'.repeat(32),
				'{}'
			);
			const backup = assetLightningBackup(started.store);
			expect(backup.rows.map((row) => row.key)).to.deep.equal([
				'tap/channel/v1/funding-change/' + ID.toString('hex')
			]);
		});

		it('leaves a reservation to its flow while the wallet has one', async () => {
			const made = await restored();
			innards(made.service).fundingWallet.list = (): unknown[] => [
				{ terms: { pendingChannelId: ID }, stage: 'offered', inputs: [] }
			];
			expect(await made.service.settleFundingReservations()).to.deep.equal([]);
			expect(await made.reserved()).to.have.length(2);
		});
	});
});
