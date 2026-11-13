import { expect } from 'chai';
import fs from 'fs';
import path from 'path';
import {
	TapError,
	isTapError,
	WalletErrorCode,
	type TapErrorCode
} from '../../src/errors';
import { AssetErrorCode } from '../../src/asset/errors';
import { formatOutPoint } from '../../src/asset/genesis';
import { AssetType } from '../../src/asset/types';
import { ProofErrorCode } from '../../src/proof/errors';
import { decodeFile, fileLastProof } from '../../src/proof/file';
import { MetaType, type MetaReveal } from '../../src/proof/meta';
import { TransitionVersion } from '../../src/proof/proof';
import { decodeTx } from '../../src/proof/tx';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyFile } from '../../src/proof/verify';
import { VmErrorCode } from '../../src/vm/errors';
import {
	BatchState,
	bip86ScriptKey,
	keyFromRecord,
	Minter,
	TapgardenErrorCode,
	validateSeedling,
	type MintBatch,
	type MintBatchStore,
	type MintResult,
	type Seedling
} from '../../src/tapgarden';
import { hostLock, newEnv, TestKeys, type Env } from './tapgarden_fixtures';

// A host failure outside the code tables, which the flows must pass through.
const SIGNER_OFFLINE = 'ERR_TEST_SIGNER_OFFLINE' as TapErrorCode;

const expectCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const expectCodeAsync = async (
	pr: Promise<unknown>,
	code: TapErrorCode
): Promise<void> => {
	try {
		await pr;
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const jsonMeta = (o: unknown): MetaReveal => ({
	type: MetaType.Json,
	data: Buffer.from(JSON.stringify(o)),
	universeCommitments: false,
	unknownOddTypes: []
});

const normal: Seedling = {
	name: 'beignet-bucks',
	type: AssetType.Normal,
	amount: 1_000_000n,
	meta: jsonMeta({ description: 'test', decimal_display: 2 })
};
const collectible: Seedling = {
	name: 'beignet-art',
	type: AssetType.Collectible,
	amount: 1n,
	meta: {
		type: MetaType.Opaque,
		data: Buffer.from('a picture'),
		universeCommitments: false,
		unknownOddTypes: []
	}
};

const mint = async (env: Env, seedlings: Seedling[]): Promise<MintResult> => {
	for (const s of seedlings) await env.minter.queue(s);
	const res = await env.minter.finalize({ feeRate: 2 });
	expect(res.state).to.equal(BatchState.Broadcast);
	return env.minter.waitForConfirmation(res.batchId);
};

// A verifier that knows only the groups the minter stored.
const ctxOf = (env: Env, activationHeight?: number): VerifierContext => ({
	headerVerifier: (h, height) => env.chain.verifyHeader(h, height),
	groupVerifier: async (gk) => {
		if (!(await env.stores.assets.getGroup(gk.toString('hex')))) {
			throw new Error('unknown group');
		}
	},
	chainLookup: env.chain,
	...(activationHeight !== undefined ? { activationHeight } : {})
});

/** Exports every minted file and verifies it outside the minter. */
const verifyAll = async (
	env: Env,
	version: number,
	activationHeight?: number
): Promise<void> => {
	const owned = await env.minter.listAssets();
	expect(owned).to.not.be.empty;
	for (const a of owned) {
		const raw = await env.minter.exportProof(
			Buffer.from(a.assetId, 'hex'),
			Buffer.from(a.scriptKey, 'hex')
		);
		const f = decodeFile(raw);
		expect(fileLastProof(f).version).to.equal(version);
		const snap = await verifyFile(f, ctxOf(env, activationHeight));
		expect(snap.asset.amount.toString()).to.equal(a.amount);
	}
};

const modes = [
	{ name: 'V0 without activation', version: TransitionVersion.V0 },
	{
		name: 'V1 with activation',
		version: TransitionVersion.V1,
		activationHeight: 1
	}
];

describe('tapgarden seedling validation', () => {
	const cases: [string, Seedling, string][] = [
		['empty name', { ...normal, name: '' }, AssetErrorCode.InvalidAssetName],
		['blank name', { ...normal, name: '   ' }, AssetErrorCode.InvalidAssetName],
		[
			'name over 64 bytes',
			{ ...normal, name: 'x'.repeat(65) },
			AssetErrorCode.InvalidAssetName
		],
		[
			'unprintable name',
			{ ...normal, name: 'a\u0007b' },
			AssetErrorCode.InvalidAssetName
		],
		[
			'unknown type',
			{ ...normal, type: 2 },
			TapgardenErrorCode.InvalidAssetType
		],
		[
			'zero amount',
			{ ...normal, amount: 0n },
			TapgardenErrorCode.InvalidAmount
		],
		[
			'amount over 64 bits',
			{ ...normal, amount: 1n << 64n },
			TapgardenErrorCode.InvalidAmount
		],
		[
			'collectible amount 2',
			{ ...collectible, amount: 2n },
			TapgardenErrorCode.InvalidCollectibleAmount
		],
		[
			'unknown asset version',
			{ ...normal, assetVersion: 2 },
			TapgardenErrorCode.InvalidAssetVersion
		],
		[
			'unknown group key version',
			{ ...normal, newGroup: true, groupKeyVersion: 2 },
			TapgardenErrorCode.InvalidGroupKeyVersion
		],
		[
			'new group and reissuance',
			{ ...normal, newGroup: true, groupKey: Buffer.alloc(33, 2) },
			TapgardenErrorCode.GroupConflict
		],
		[
			'oversized meta',
			{
				...normal,
				meta: { ...collectible.meta!, data: Buffer.alloc(1024 * 1024 + 1) }
			},
			ProofErrorCode.InvalidMetaReveal
		],
		[
			'decimal display record over 12',
			{ ...normal, meta: { ...collectible.meta!, decimalDisplay: 13 } },
			ProofErrorCode.InvalidMetaReveal
		],
		...[1.5, -1, NaN].map((d): [string, Seedling, string] => [
			`decimal display record ${d}`,
			{ ...normal, meta: { ...collectible.meta!, decimalDisplay: d } },
			ProofErrorCode.InvalidMetaReveal
		]),
		[
			'JSON decimal display over 12',
			{ ...normal, meta: jsonMeta({ decimal_display: 13 }) },
			ProofErrorCode.InvalidDecDisplay
		],
		[
			'JSON decimal display not a number',
			{ ...normal, meta: jsonMeta({ decimal_display: '2' }) },
			ProofErrorCode.InvalidDecDisplay
		],
		[
			'invalid JSON meta',
			{ ...normal, meta: { ...jsonMeta({}), data: Buffer.from('{') } },
			ProofErrorCode.InvalidJson
		]
	];
	for (const [name, s, code] of cases) {
		it(`rejects ${name} with ${code}`, () => {
			expectCode(() => validateSeedling(s), code);
		});
	}

	it('accepts a normal asset and a collectible', () => {
		validateSeedling(normal);
		validateSeedling(collectible);
	});

	it('rejects a second seedling of the same name in a batch', async () => {
		const env = newEnv();
		await env.minter.queue(normal);
		await expectCodeAsync(
			env.minter.queue({ ...normal, amount: 5n }),
			TapgardenErrorCode.DuplicateSeedling
		);
	});

	it('rejects a reissuance into an unknown group', async () => {
		const env = newEnv();
		await expectCodeAsync(
			env.minter.queue({
				...normal,
				groupKey: Buffer.from(
					'0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
					'hex'
				)
			}),
			TapgardenErrorCode.UnknownGroup
		);
	});

	it('finalizing without seedlings fails', async () => {
		await expectCodeAsync(
			newEnv().minter.finalize({ feeRate: 1 }),
			TapgardenErrorCode.EmptyBatch
		);
	});

	it('refuses a fee rate that is not finite and above zero, and leaves the batch pending', async () => {
		const env = newEnv();
		const { batchId } = await env.minter.queue(normal);
		for (const feeRate of [NaN, Infinity, -Infinity, 0, -0, -1, undefined]) {
			await expectCodeAsync(
				env.minter.finalize({ feeRate: feeRate as number }),
				TapgardenErrorCode.InvalidFeeRate
			);
		}
		expect(env.wallet.funds).to.equal(0);
		const pending = await env.minter.pendingBatch();
		expect(pending?.id).to.equal(batchId);
		expect(pending?.feeRate).to.equal(undefined);
		const res = await env.minter.finalize({ feeRate: 0.5 });
		expect(res.batchId).to.equal(batchId);
		expect((await env.minter.getBatch(batchId)).feeRate).to.equal(0.5);
	});

	it('refuses to fund a frozen batch whose stored fee rate is invalid, rather than paying 1 sat/vB', async () => {
		const env = newEnv();
		const { batchId } = await env.minter.queue(normal);
		const stored = await env.minter.getBatch(batchId);
		// As a store that writes JSON keeps a NaN rate.
		await env.stores.batches.putBatch({
			...stored,
			state: BatchState.Frozen,
			feeRate: null as unknown as number
		});
		const [outcome] = await new Minter(env.config).resume();
		expect(outcome.batchId).to.equal(batchId);
		expect(outcome.state).to.equal(BatchState.Frozen);
		expect(
			isTapError(outcome.error, TapgardenErrorCode.InvalidFeeRate)
		).to.equal(true);
		expect(env.wallet.funds).to.equal(0);
		expect((await env.minter.getBatch(batchId)).state).to.equal(
			BatchState.Frozen
		);
		expect((await env.minter.cancel(batchId)).state).to.equal(
			BatchState.SeedlingCancelled
		);
	});
});

describe('tapgarden minting', () => {
	for (const mode of modes) {
		const opts = {
			proofVersion: mode.version,
			...(mode.activationHeight
				? { activationHeight: mode.activationHeight }
				: {})
		};

		it(`mints a normal asset (${mode.name})`, async () => {
			const env = newEnv(opts);
			const res = await mint(env, [normal]);
			expect(res.state).to.equal(BatchState.Finalized);
			expect(res.anchorOutPoint.index).to.equal(0);
			const [bal] = await env.minter.listBalances();
			expect(bal.balance).to.equal(1_000_000n);
			expect(bal.name).to.equal('beignet-bucks');
			await verifyAll(env, mode.version, mode.activationHeight);
			const file = decodeFile(
				await env.minter.exportProof(
					res.assetIds[0],
					Buffer.from((await env.minter.listAssets())[0].scriptKey, 'hex')
				)
			);
			expect(fileLastProof(file).metaReveal?.data).to.deep.equal(
				normal.meta!.data
			);
		});

		it(`mints a collectible (${mode.name})`, async () => {
			const env = newEnv(opts);
			await mint(env, [collectible]);
			const [a] = await env.minter.listAssets();
			expect(a.type).to.equal(AssetType.Collectible);
			expect(a.amount).to.equal('1');
			await verifyAll(env, mode.version, mode.activationHeight);
		});

		it(`mints a batch of several assets in one output (${mode.name})`, async () => {
			const env = newEnv(opts);
			const res = await mint(env, [
				normal,
				collectible,
				{ name: 'plain', type: AssetType.Normal, amount: 7n }
			]);
			expect(res.assetIds).to.have.length(3);
			expect(env.wallet.funds).to.equal(1);
			const owned = await env.minter.listAssets();
			expect(new Set(owned.map((a) => a.anchorOutPoint)).size).to.equal(1);
			await verifyAll(env, mode.version, mode.activationHeight);
		});

		for (const groupKeyVersion of [0, 1]) {
			it(`mints a new V${groupKeyVersion} group, then reissues into it (${mode.name})`, async () => {
				const env = newEnv(opts);
				const anchor = await mint(env, [
					{ ...normal, newGroup: true, groupKeyVersion }
				]);
				const [first] = await env.minter.listAssets();
				expect(first.groupKey).to.be.a('string');
				const anchorFile = decodeFile(
					await env.minter.exportProof(
						anchor.assetIds[0],
						Buffer.from(first.scriptKey, 'hex')
					)
				);
				expect(fileLastProof(anchorFile).groupKeyReveal?.version).to.equal(
					groupKeyVersion
				);
				await verifyAll(env, mode.version, mode.activationHeight);

				const re = await mint(env, [
					{
						...normal,
						name: 'beignet-bucks-2',
						amount: 5n,
						groupKey: Buffer.from(first.groupKey!, 'hex')
					}
				]);
				expect(env.wallet.funds).to.equal(2);
				const second = (await env.minter.listAssets()).find(
					(a) => a.assetId === re.assetIds[0].toString('hex')
				)!;
				expect(second.groupKey).to.equal(first.groupKey);
				const reFile = decodeFile(
					await env.minter.exportProof(
						re.assetIds[0],
						Buffer.from(second.scriptKey, 'hex')
					)
				);
				// A reissuance is proven against the known group, not a reveal.
				expect(fileLastProof(reFile).groupKeyReveal).to.equal(undefined);
				await verifyAll(env, mode.version, mode.activationHeight);
			});
		}
	}

	it('a reissuance must match the group anchor type and decimal display', async () => {
		const env = newEnv();
		await mint(env, [{ ...normal, newGroup: true }]);
		const groupKey = Buffer.from(
			(await env.minter.listAssets())[0].groupKey!,
			'hex'
		);
		await expectCodeAsync(
			env.minter.queue({ ...collectible, groupKey }),
			TapgardenErrorCode.GroupTypeMismatch
		);
		await expectCodeAsync(
			env.minter.queue({
				...normal,
				name: 'other',
				meta: jsonMeta({ decimal_display: 3 }),
				groupKey
			}),
			TapgardenErrorCode.DecDisplayMismatch
		);
	});

	it('a group witness the VM rejects stops the mint before the genesis tx is signed', async () => {
		const env = newEnv();
		// Flips a bit of every signature the wallet makes.
		const minter = new Minter({
			...env.config,
			signer: {
				signVirtualTx: async (req) => {
					const sig = await env.keys.signVirtualTx(req);
					sig[0] ^= 1;
					return sig;
				}
			}
		});
		await minter.queue({ ...normal, newGroup: true });
		await expectCodeAsync(
			minter.finalize({ feeRate: 1 }),
			VmErrorCode.InvalidTransferWitness
		);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.signs).to.equal(0);
		expect(env.wallet.broadcasts).to.have.length(0);
		const [b] = await env.stores.batches.listBatches();
		expect(b.state).to.equal(BatchState.Frozen);
		expect(b.genesis).to.equal(undefined);
	});

	it('no ts-tap source signs or handles a private key', () => {
		const SRC = path.join(__dirname, '..', '..', 'src');
		const files: string[] = [];
		const walk = (dir: string): void => {
			for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
				const p = path.join(dir, e.name);
				if (e.isDirectory()) walk(p);
				else if (p.endsWith('.ts')) files.push(p);
			}
		};
		walk(SRC);
		const forbidden =
			/\b(signSchnorr|signECDSA|privateAdd|privateNegate|privateSub)\b|\.sign\(/;
		for (const f of files) {
			expect(forbidden.test(fs.readFileSync(f, 'utf8')), f).to.equal(false);
		}
	});
});

describe('tapgarden reissuances into existing groups', () => {
	const plain: Seedling = { name: 'plain', type: AssetType.Normal, amount: 7n };
	const reissue = (name: string, groupKey: Buffer): Seedling => ({
		...normal,
		name,
		amount: 5n,
		groupKey
	});

	const newGroup = async (env: Env, name: string): Promise<Buffer> => {
		const res = await mint(env, [{ ...normal, name, newGroup: true }]);
		const anchor = (await env.minter.listAssets()).find(
			(a) => a.assetId === res.assetIds[0].toString('hex')
		)!;
		return Buffer.from(anchor.groupKey!, 'hex');
	};

	// Every record of the batch holds the key its own seedling queued, and
	// that key derives the record's script key.
	const expectOwnDescriptors = async (
		env: Env,
		res: MintResult
	): Promise<void> => {
		const b = await env.minter.getBatch(res.batchId);
		const records = (await env.minter.listAssets()).filter(
			(a) => a.batchId === res.batchId
		);
		expect(records).to.have.length(b.seedlings.length);
		for (const r of records) {
			const seedling = b.seedlings.find((s) => s.name === r.name)!;
			expect(r.scriptKeyDescriptor, r.name).to.deep.equal(seedling.scriptKey);
			const desc = keyFromRecord(r.scriptKeyDescriptor!);
			expect(await env.keys.isLocalKey(desc), r.name).to.equal(true);
			expect(bip86ScriptKey(desc.pubKey).toString('hex'), r.name).to.equal(
				r.scriptKey
			);
		}
	};

	it('stores each asset with its own script key when same-group seedlings are apart', async () => {
		const env = newEnv();
		const g = await newGroup(env, 'group');
		const res = await mint(env, [reissue('g-1', g), plain, reissue('g-2', g)]);
		expect(res.state).to.equal(BatchState.Finalized);
		await expectOwnDescriptors(env, res);
		await verifyAll(env, TransitionVersion.V1);
	});

	it('stores each asset with its own script key across two interleaved groups', async () => {
		const env = newEnv();
		const g1 = await newGroup(env, 'group-1');
		const g2 = await newGroup(env, 'group-2');
		const res = await mint(env, [
			reissue('g1-1', g1),
			reissue('g2-1', g2),
			plain,
			reissue('g1-2', g1),
			reissue('g2-2', g2)
		]);
		expect(res.state).to.equal(BatchState.Finalized);
		await expectOwnDescriptors(env, res);
		await verifyAll(env, TransitionVersion.V1);
	});

	it('refuses to store a minted asset that matches no seedling', async () => {
		const env = newEnv();
		const g = await newGroup(env, 'group');
		for (const s of [reissue('g-1', g), plain, reissue('g-2', g)]) {
			await env.minter.queue(s);
		}
		const { batchId } = await env.minter.finalize({ feeRate: 1 });
		const before = (await env.minter.listAssets()).length;
		// Leaves the ungrouped asset's script key with no seedling.
		const b = await env.minter.getBatch(batchId);
		b.seedlings[1].scriptKey = b.seedlings[0].scriptKey;
		await env.stores.batches.putBatch(b);
		await expectCodeAsync(
			env.minter.waitForConfirmation(batchId),
			TapgardenErrorCode.MissingSeedling
		);
		expect(await env.minter.listAssets()).to.have.length(before);
		expect((await env.minter.getBatch(batchId)).state).to.equal(
			BatchState.Confirmed
		);
	});
});

class StopError extends Error {}

/** Stops the process, as far as the minter can tell, right after the nth write. */
class StoppingStore implements MintBatchStore {
	private writes = 0;
	private readonly inner: MintBatchStore;
	private readonly stopAfter: number;

	constructor(inner: MintBatchStore, stopAfter: number) {
		this.inner = inner;
		this.stopAfter = stopAfter;
	}

	async putBatch(b: MintBatch): Promise<void> {
		await this.inner.putBatch(b);
		if (++this.writes === this.stopAfter) throw new StopError('stopped');
	}

	getBatch(id: string): Promise<MintBatch | undefined> {
		return this.inner.getBatch(id);
	}

	listBatches(): Promise<MintBatch[]> {
		return this.inner.listBatches();
	}
}

describe('tapgarden mint flow', () => {
	const seedlings: Seedling[] = [{ ...normal, newGroup: true }, collectible];

	// Writes of a clean run: two queues, then Frozen, Committed, the signed
	// tx, Broadcast, Confirmed and Finalized.
	const WRITES = 8;
	const states: number[] = [];

	it('writes the batch after every stage', async () => {
		const env = newEnv();
		const inner = env.stores.batches;
		const minter = new Minter({
			...env.config,
			stores: {
				...env.stores,
				batches: {
					putBatch: async (b) => {
						states.push(b.state);
						await inner.putBatch(b);
					},
					getBatch: (id) => inner.getBatch(id),
					listBatches: () => inner.listBatches()
				}
			}
		});
		for (const s of seedlings) await minter.queue(s);
		const res = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(res.batchId);
		expect(states).to.deep.equal([
			BatchState.Pending,
			BatchState.Pending,
			BatchState.Frozen,
			BatchState.Committed,
			BatchState.Committed,
			BatchState.Broadcast,
			BatchState.Confirmed,
			BatchState.Finalized
		]);
		expect(states).to.have.length(WRITES);
	});

	for (let stopAfter = 1; stopAfter <= WRITES; stopAfter++) {
		it(`stops after write ${stopAfter} and resumes from the stores`, async () => {
			const env = newEnv();
			const stopping = new Minter({
				...env.config,
				stores: {
					...env.stores,
					batches: new StoppingStore(env.stores.batches, stopAfter)
				}
			});
			try {
				for (const s of seedlings) await stopping.queue(s);
				const res = await stopping.finalize({ feeRate: 1 });
				await stopping.waitForConfirmation(res.batchId);
				expect.fail('the store should have stopped the run');
			} catch (e) {
				if (!(e instanceof StopError)) throw e;
			}
			const [stopped] = await env.stores.batches.listBatches();
			const committed = stopped.state >= BatchState.Committed;

			// A new minter over the same stores, wallet and chain.
			const minter = new Minter(env.config);
			await minter.resume();
			let [b] = await env.stores.batches.listBatches();
			if (b.state === BatchState.Pending) {
				if (b.seedlings.length < seedlings.length) {
					await minter.queue(seedlings[1]);
				}
				await minter.finalize({ feeRate: 1 });
				await minter.waitForConfirmation(b.id);
				[b] = await env.stores.batches.listBatches();
			}
			expect(b.state).to.equal(BatchState.Finalized);
			if (committed) expect(env.wallet.funds).to.equal(1);
			expect(env.wallet.broadcastTxids().size).to.equal(1);
			expect(await minter.listAssets()).to.have.length(2);
			await verifyAll(env, TransitionVersion.V1);
		});
	}

	it('serializes overlapping calls on one batch', async () => {
		const env = newEnv();
		const { minter } = env;
		await Promise.all(seedlings.map((s) => minter.queue(s)));
		const pending = await env.stores.batches.listBatches();
		expect(pending).to.have.length(1);
		expect(pending[0].seedlings).to.have.length(2);

		const first = minter.finalize({ feeRate: 1 });
		await expectCodeAsync(
			minter.finalize({ feeRate: 1 }),
			TapgardenErrorCode.EmptyBatch
		);
		await first;
		await Promise.all([
			minter.waitForConfirmation(pending[0].id),
			minter.resume()
		]);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.broadcastTxids().size).to.equal(1);
		expect(await minter.listAssets()).to.have.length(2);
		await verifyAll(env, TransitionVersion.V1);
	});

	// A frozen batch that no Minter has funded yet, as left by a crash.
	const frozen = async (env: Env): Promise<string> => {
		for (const s of seedlings) await env.minter.queue(s);
		const [b] = await env.stores.batches.listBatches();
		await env.stores.batches.putBatch({
			...b,
			state: BatchState.Frozen,
			feeRate: 1
		});
		return b.id;
	};

	it('funds a batch once when two minters over the same stores resume it', async () => {
		const env = newEnv();
		const id = await frozen(env);
		const outcomes = await Promise.all([
			new Minter(env.config).resume(),
			new Minter({ ...env.config }).resume()
		]);
		expect(outcomes.flat().map((o) => [o.batchId, o.state])).to.deep.equal([
			[id, BatchState.Finalized],
			[id, BatchState.Finalized]
		]);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.broadcastTxids().size).to.equal(1);
		expect(await env.minter.listAssets()).to.have.length(2);
		await verifyAll(env, TransitionVersion.V1);
	});

	it('funds a batch once across store objects that share a host lock', async () => {
		const env = newEnv();
		const id = await frozen(env);
		const { lock, scopes } = hostLock();
		const minter = (): Minter =>
			new Minter({ ...env.config, stores: { ...env.stores }, lock });
		await Promise.all([minter().resume(), minter().resume()]);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.broadcastTxids().size).to.equal(1);
		expect(scopes).to.deep.equal([`mint:${id}`, `mint:${id}`]);
	});

	it('resumes a confirmed batch whose block was reorged out', async () => {
		const env = newEnv();
		const stopping = new Minter({
			...env.config,
			stores: {
				...env.stores,
				// Write 7 stores the Confirmed batch.
				batches: new StoppingStore(env.stores.batches, 7)
			}
		});
		try {
			for (const s of seedlings) await stopping.queue(s);
			const res = await stopping.finalize({ feeRate: 1 });
			await stopping.waitForConfirmation(res.batchId);
			expect.fail('the store should have stopped the run');
		} catch (e) {
			if (!(e instanceof StopError)) throw e;
		}
		const [stopped] = await env.stores.batches.listBatches();
		expect(stopped.state).to.equal(BatchState.Confirmed);

		env.chain.reorg();
		await new Minter(env.config).resume();
		const [b] = await env.stores.batches.listBatches();
		expect(b.state).to.equal(BatchState.Finalized);
		expect(b.block!.header).to.not.equal(stopped.block!.header);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.broadcastTxids().size).to.equal(1);
		await verifyAll(env, TransitionVersion.V1);
	});

	it('waits for the configured depth before finalizing a resumed confirmed batch', async () => {
		const env = newEnv();
		const stopping = new Minter({
			...env.config,
			stores: {
				...env.stores,
				batches: new StoppingStore(env.stores.batches, 7)
			}
		});
		try {
			for (const s of seedlings) await stopping.queue(s);
			const res = await stopping.finalize({ feeRate: 1 });
			await stopping.waitForConfirmation(res.batchId);
			expect.fail('the store should have stopped the run');
		} catch (e) {
			if (!(e instanceof StopError)) throw e;
		}
		const asked = env.chain.depths.length;
		await new Minter({ ...env.config, minConfirmations: 3 }).resume();
		const [b] = await env.stores.batches.listBatches();
		expect(b.state).to.equal(BatchState.Finalized);
		expect(env.chain.depths.slice(asked)).to.deep.equal([3]);
		expect(
			(await env.chain.currentHeight()) - b.block!.height + 1
		).to.be.at.least(3);
	});
});

describe('tapgarden key reuse', () => {
	it('refuses to replace a stored batch when a restarted key ring repeats its key', async () => {
		const env = newEnv();
		const { batchId } = await env.minter.queue(normal);
		await env.minter.finalize({ feeRate: 1 });
		const before = await env.stores.batches.getBatch(batchId);
		const restarted = new Minter({ ...env.config, keyRing: new TestKeys() });
		await expectCodeAsync(
			restarted.queue(collectible),
			TapgardenErrorCode.KeyReused
		);
		expect(await env.stores.batches.getBatch(batchId)).to.deep.equal(before);
		expect(await env.stores.batches.listBatches()).to.have.length(1);
	});
});

describe('tapgarden funding reservations', () => {
	/**
	 * Holds each funding's genesis input under the batch's reservation id,
	 * and refuses to sign once that input is no longer held, as Beignet
	 * does. Returns the held inputs.
	 */
	const feeCoins = (e: Env): Map<string, string> => {
		const held = new Map<string, string>();
		const fund = e.wallet.fundGenesis.bind(e.wallet);
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			const funded = await fund(req);
			held.set(formatOutPoint(funded.genesisPoint), req.reservationId!);
			return funded;
		};
		e.config.wallet.releaseFunding = async (id): Promise<void> => {
			for (const [coin, owner] of held) if (owner === id) held.delete(coin);
		};
		const sign = e.wallet.signGenesis.bind(e.wallet);
		e.config.wallet.signGenesis = async (psbt): ReturnType<typeof sign> => {
			const tx = decodeTx(Buffer.from(psbt, 'hex'));
			if (!held.has(formatOutPoint(tx.txIn[0].prevOut)))
				throw new TapError(
					WalletErrorCode.FundingLost,
					'fee input reservation is no longer owned'
				);
			return sign(psbt);
		};
		return held;
	};

	it('keeps a funded PSBT through a signer failure, and funds again once its fee input is gone', async () => {
		const e = newEnv();
		const held = feeCoins(e);
		const sign = e.config.wallet.signGenesis;
		let offline = true;
		e.config.wallet.signGenesis = async (psbt): ReturnType<typeof sign> => {
			if (offline) throw new TapError(SIGNER_OFFLINE);
			return sign(psbt);
		};
		const { batchId } = await e.minter.queue(normal);
		await expectCodeAsync(e.minter.finalize({ feeRate: 1 }), SIGNER_OFFLINE);
		const funded = await e.minter.getBatch(batchId);
		expect(funded.state).to.equal(BatchState.Committed);
		expect(funded.genesis?.psbt).to.be.a('string');
		expect([...held.values()]).to.deep.equal([`mint:${batchId}`]);

		offline = false;
		// The fee coin was spent elsewhere, or the wallet was restored from a
		// snapshot taken before it was reserved.
		held.clear();
		const [b] = await new Minter(e.config).resume();
		expect(b.error).to.equal(undefined);
		expect(b.state).to.equal(BatchState.Finalized);
		expect(e.wallet.funds).to.equal(2);
		expect(e.wallet.signs).to.equal(1);
		expect(e.wallet.broadcastTxids().size).to.equal(1);
		expect(held.size).to.equal(0);
		// The new genesis outpoint gives the asset a new ID.
		const final = await e.minter.getBatch(batchId);
		expect(final.genesis!.genesisPoint).to.not.equal(
			funded.genesis!.genesisPoint
		);
		expect(final.genesis!.assets).to.not.deep.equal(funded.genesis!.assets);
		const [minted] = await e.minter.listAssets();
		expect(minted.assetId).to.equal(b.result!.assetIds[0].toString('hex'));
		expect((await e.minter.listBalances())[0].balance).to.equal(normal.amount);
	});

	it('funds a batch at most twice per attempt while the wallet keeps losing its funding', async () => {
		const e = newEnv();
		const held = feeCoins(e);
		const fund = e.config.wallet.fundGenesis;
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			const funded = await fund(req);
			held.clear();
			return funded;
		};
		const { batchId } = await e.minter.queue(normal);
		await expectCodeAsync(
			e.minter.finalize({ feeRate: 1 }),
			WalletErrorCode.FundingLost
		);
		expect(e.wallet.funds).to.equal(2);
		expect(e.wallet.signs).to.equal(0);
		const b = await e.minter.getBatch(batchId);
		expect(b.state).to.equal(BatchState.Frozen);
		expect(b.genesis).to.equal(undefined);
		expect((await e.minter.cancel(batchId)).state).to.equal(
			BatchState.SeedlingCancelled
		);
	});

	for (const stop of ['funding', 'saved', 'broadcast', 'release']) {
		it(`retains or reclaims fee reservations after ${stop} failure`, async () => {
			const e = newEnv();
			const held = new Set<string>();
			let stopped = false;
			const fund = e.wallet.fundGenesis.bind(e.wallet);
			e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
				expect(req.reservationId).match(/^mint:/);
				expect(held.has(req.reservationId!)).equal(false);
				held.add(req.reservationId!);
				const result = await fund(req);
				if (stop === 'funding' && !stopped) {
					stopped = true;
					throw new Error('funding interrupted');
				}
				return result;
			};
			e.config.wallet.releaseFunding = async (id): Promise<void> => {
				if (stop === 'release' && held.has(id) && !stopped) {
					stopped = true;
					throw new Error('release interrupted');
				}
				held.delete(id);
			};
			const sign = e.wallet.signGenesis.bind(e.wallet);
			e.config.wallet.signGenesis = async (psbt): ReturnType<typeof sign> => {
				expect(held.size).equal(1);
				return sign(psbt);
			};
			const broadcast = e.wallet.broadcast.bind(e.wallet);
			e.config.wallet.broadcast = async (tx): Promise<void> => {
				expect(held.size).equal(1);
				await broadcast(tx);
				if (stop === 'broadcast' && !stopped) {
					stopped = true;
					throw new Error('unknown broadcast result');
				}
			};
			const inner = e.stores.batches;
			const batches: MintBatchStore = {
				getBatch: (id) => inner.getBatch(id),
				listBatches: () => inner.listBatches(),
				putBatch: async (b): Promise<void> => {
					await inner.putBatch(b);
					if (
						stop === 'saved' &&
						b.state === BatchState.Committed &&
						!stopped
					) {
						stopped = true;
						throw new Error('funded batch saved');
					}
				}
			};
			const minter = new Minter({
				...e.config,
				stores: { ...e.stores, batches }
			});
			const { batchId } = await minter.queue(normal);
			try {
				await minter.finalize({ feeRate: 1 });
			} catch {}
			if (stop === 'release') {
				// Broadcast keeps the reservation. It is released on confirmation.
				expect(stopped).equal(false);
				expect([...held]).deep.equal([`mint:${batchId}`]);
				try {
					await minter.waitForConfirmation(batchId);
				} catch {}
			}
			expect(stopped).equal(true);
			expect([...held]).deep.equal([`mint:${batchId}`]);
			await new Minter(e.config).resume();
			expect(held.size).equal(0);
			expect(e.wallet.funds).equal(stop === 'funding' ? 2 : 1);
			expect(e.wallet.signs).equal(1);
			expect(e.wallet.broadcastTxids().size).equal(1);
		});
	}

	it('rebroadcasts a batch that left the mempool and holds its fee inputs until it confirms', async () => {
		const e = newEnv();
		const held = new Set<string>();
		const fund = e.wallet.fundGenesis.bind(e.wallet);
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			held.add(req.reservationId!);
			return fund(req);
		};
		e.config.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		const broadcast = e.wallet.broadcast.bind(e.wallet);
		e.config.wallet.broadcast = async (tx): Promise<void> => {
			expect(held.size).equal(1);
			await broadcast(tx);
		};
		const { batchId } = await e.minter.queue(normal);
		await e.minter.finalize({ feeRate: 1 });
		expect([...held]).deep.equal([`mint:${batchId}`]);
		e.chain.evictMempool();

		const [b] = await new Minter(e.config).resume();
		expect(b.state).equal(BatchState.Finalized);
		expect(held.size).equal(0);
		expect(e.wallet.funds).equal(1);
		expect(e.wallet.broadcasts).length(2);
		expect(e.wallet.broadcastTxids().size).equal(1);
	});
});

describe('tapgarden batch cancellation', () => {
	const rejectsWith = async (
		pr: Promise<unknown>,
		message: string
	): Promise<void> => {
		try {
			await pr;
		} catch (e) {
			expect((e as Error).message).to.equal(message);
			return;
		}
		expect.fail(`expected "${message}"`);
	};

	// Fails the first `failures` fundings, as a wallet without coins would,
	// and tracks the fee reservations held.
	const setup = (failures: number): { e: Env; held: Set<string> } => {
		const e = newEnv();
		const held = new Set<string>();
		let left = failures;
		const fund = e.wallet.fundGenesis.bind(e.wallet);
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			if (left > 0) {
				left--;
				throw new Error('insufficient funds');
			}
			held.add(req.reservationId!);
			return fund(req);
		};
		e.config.wallet.releaseFunding = async (id): Promise<void> => {
			held.delete(id);
		};
		return { e, held };
	};

	it('a batch whose funding failed mints nothing once cancelled, after its seedling is minted again', async () => {
		const { e } = setup(1);
		const { batchId: first } = await e.minter.queue(normal);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'insufficient funds');

		const { batchId: second } = await e.minter.queue(normal);
		expect(second).to.not.equal(first);
		const res = await e.minter.finalize({ feeRate: 1 });
		expect(res.batchId).to.equal(second);
		await e.minter.waitForConfirmation(second);

		const cancelled = await e.minter.cancel(first);
		expect(cancelled.state).to.equal(BatchState.SeedlingCancelled);
		expect((await e.minter.getBatch(first)).state).to.equal(
			BatchState.SeedlingCancelled
		);
		expect(await new Minter(e.config).resume()).to.deep.equal([]);
		expect(e.wallet.funds).to.equal(1);
		expect(e.wallet.signs).to.equal(1);
		expect(e.wallet.broadcastTxids().size).to.equal(1);
		const owned = await e.minter.listAssets();
		expect(owned.map((a) => [a.name, a.batchId])).to.deep.equal([
			[normal.name, second]
		]);
	});

	it('lists a batch a failed finalize left frozen, which resume() mints unless cancelled', async () => {
		const { e } = setup(1);
		const { batchId } = await e.minter.queue(normal);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'insufficient funds');

		expect(await e.minter.pendingBatch()).to.equal(undefined);
		const listed = await e.minter.listBatches();
		expect(listed.map((b) => [b.id, b.state])).to.deep.equal([
			[batchId, BatchState.Frozen]
		]);
		expect(listed[0].seedlings.map((s) => s.name)).to.deep.equal([normal.name]);

		const [b] = await new Minter(e.config).resume();
		expect(b.batchId).to.equal(batchId);
		expect(b.state).to.equal(BatchState.Finalized);
	});

	it('refuses to cancel once the signed genesis transaction is stored', async () => {
		const { e, held } = setup(0);
		let down = true;
		const broadcast = e.wallet.broadcast.bind(e.wallet);
		e.config.wallet.broadcast = async (tx): Promise<void> => {
			if (down) throw new Error('node unreachable');
			await broadcast(tx);
		};
		const { batchId } = await e.minter.queue(normal);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'node unreachable');
		const before = await e.minter.getBatch(batchId);
		expect(before.state).to.equal(BatchState.Committed);
		expect(before.genesis?.signedTx).to.be.a('string');

		await expectCodeAsync(
			e.minter.cancel(batchId),
			TapgardenErrorCode.NotCancellable
		);
		expect(await e.minter.getBatch(batchId)).to.deep.equal(before);
		expect([...held]).to.deep.equal([`mint:${batchId}`]);

		down = false;
		const [b] = await new Minter(e.config).resume();
		expect(b.state).to.equal(BatchState.Finalized);
		await expectCodeAsync(
			e.minter.cancel(batchId),
			TapgardenErrorCode.NotCancellable
		);
	});

	it('cancels a funded batch before it is signed and releases its fee inputs', async () => {
		const { e, held } = setup(0);
		let locked = true;
		const sign = e.wallet.signGenesis.bind(e.wallet);
		e.config.wallet.signGenesis = async (psbt): ReturnType<typeof sign> => {
			if (locked) throw new Error('signer locked');
			return sign(psbt);
		};
		const { batchId } = await e.minter.queue(normal);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'signer locked');
		expect((await e.minter.getBatch(batchId)).state).to.equal(
			BatchState.Committed
		);
		expect([...held]).to.deep.equal([`mint:${batchId}`]);

		const b = await e.minter.cancel(batchId);
		expect(b.state).to.equal(BatchState.SproutCancelled);
		expect(held.size).to.equal(0);

		locked = false;
		expect(await new Minter(e.config).resume()).to.deep.equal([]);
		await expectCodeAsync(
			e.minter.waitForConfirmation(batchId),
			TapgardenErrorCode.BatchCancelled
		);
		expect((await e.minter.cancel(batchId)).state).to.equal(
			BatchState.SproutCancelled
		);
		expect(e.wallet.funds).to.equal(1);
		expect(e.wallet.signs).to.equal(0);
		expect(e.wallet.broadcasts).to.have.length(0);
	});

	it('fails a batch before broadcast when a funded P2TR output pays to another key, and cancels it', async () => {
		const { e, held } = setup(0);
		const fund = e.config.wallet.fundGenesis;
		let faulty = true;
		// Only the minting proofs look at the change output's internal key.
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			const funded = await fund(req);
			if (!faulty) return funded;
			const other = await new TestKeys(Buffer.alloc(32, 9)).deriveNextKey(0);
			return {
				...funded,
				p2trOutputs: [{ outputIndex: 1, internalKey: other.pubKey }]
			};
		};
		const { batchId } = await e.minter.queue(normal);
		await expectCodeAsync(
			e.minter.finalize({ feeRate: 1 }),
			ProofErrorCode.InvalidAnchorOutput
		);
		const b = await e.minter.getBatch(batchId);
		expect(b.state).to.equal(BatchState.Committed);
		expect(b.genesis?.signedTx).to.equal(undefined);
		expect(e.wallet.signs).to.equal(1);
		expect(e.wallet.broadcasts).to.have.length(0);
		expect([...held]).to.deep.equal([`mint:${batchId}`]);

		expect((await e.minter.cancel(batchId)).state).to.equal(
			BatchState.SproutCancelled
		);
		expect(held.size).to.equal(0);
		faulty = false;
		expect(await new Minter(e.config).resume()).to.deep.equal([]);
		expect(e.wallet.broadcasts).to.have.length(0);

		const { batchId: next } = await e.minter.queue(normal);
		await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(next);
		expect((await e.minter.listAssets()).map((a) => a.batchId)).to.deep.equal([
			next
		]);
	});

	it('cancels a pending batch, and a queue() overlapping the cancel cannot revive it', async () => {
		const { e } = setup(0);
		const { batchId } = await e.minter.queue(normal);
		const [cancelled] = await Promise.all([
			e.minter.cancel(batchId),
			e.minter.queue(collectible)
		]);
		expect(cancelled.state).to.equal(BatchState.SeedlingCancelled);
		expect((await e.minter.getBatch(batchId)).state).to.equal(
			BatchState.SeedlingCancelled
		);
		const pending = await e.minter.pendingBatch();
		expect(pending?.id).to.not.equal(batchId);

		const { batchId: next } = await e.minter.queue(normal);
		expect(next).to.not.equal(batchId);
		await e.minter.finalize({ feeRate: 1 });
		await e.minter.waitForConfirmation(next);
		expect(await e.minter.resume()).to.deep.equal([]);
		expect(e.wallet.funds).to.equal(1);
	});

	it('resume() skips a batch cancelled after it listed the batches', async () => {
		const { e } = setup(2);
		const { batchId: a } = await e.minter.queue(normal);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'insufficient funds');
		const { batchId: b } = await e.minter.queue(collectible);
		await rejectsWith(e.minter.finalize({ feeRate: 1 }), 'insufficient funds');

		const inner = e.stores.batches;
		let listings = 0;
		const minter: Minter = new Minter({
			...e.config,
			stores: {
				...e.stores,
				batches: {
					getBatch: (id) => inner.getBatch(id),
					putBatch: (x) => inner.putBatch(x),
					listBatches: async (): Promise<MintBatch[]> => {
						const listed = await inner.listBatches();
						if (listings++ === 0) await minter.cancel(a);
						return listed;
					}
				}
			}
		});
		const results = await minter.resume();
		expect(results.map((r) => [r.batchId, r.state])).to.deep.equal([
			[b, BatchState.Finalized]
		]);
		expect((await e.minter.getBatch(a)).state).to.equal(
			BatchState.SeedlingCancelled
		);
		expect(e.wallet.funds).to.equal(1);
	});
});

describe('tapgarden resume', () => {
	it('finishes a broadcast batch when an earlier batch fails', async () => {
		const e = newEnv();
		const fund = e.wallet.fundGenesis.bind(e.wallet);
		let broken = '';
		e.config.wallet.fundGenesis = async (req): ReturnType<typeof fund> => {
			if (req.reservationId === `mint:${broken}`)
				throw new Error('insufficient funds');
			return fund(req);
		};
		const { batchId: failing } = await e.minter.queue(normal);
		broken = failing;
		try {
			await e.minter.finalize({ feeRate: 1 });
			expect.fail('funding should have failed');
		} catch (err) {
			expect((err as Error).message).to.equal('insufficient funds');
		}
		const { batchId: healthy } = await e.minter.queue(collectible);
		await e.minter.finalize({ feeRate: 1 });

		const outcomes = await new Minter(e.config).resume();
		expect(outcomes.map((o) => [o.batchId, o.state])).to.deep.equal([
			[failing, BatchState.Frozen],
			[healthy, BatchState.Finalized]
		]);
		expect((outcomes[0].error as Error).message).to.equal('insufficient funds');
		expect(outcomes[0].result).to.equal(undefined);
		expect(outcomes[1].error).to.equal(undefined);
		expect(outcomes[1].result!.state).to.equal(BatchState.Finalized);
		expect((await e.minter.listAssets()).map((a) => a.name)).to.deep.equal([
			collectible.name
		]);
	});

	it('waits for the confirmation of every broadcast batch at once', async () => {
		const e = newEnv();
		const ids: string[] = [];
		for (const s of [normal, collectible]) {
			await e.minter.queue(s);
			ids.push((await e.minter.finalize({ feeRate: 1 })).batchId);
		}
		// Each wait is held until a second one starts. Waits made one after
		// another never open the gate, so the test times out.
		const wait = e.chain.waitForConfirmation.bind(e.chain);
		let waiting = 0;
		let peak = 0;
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		e.chain.waitForConfirmation = async (tx): ReturnType<typeof wait> => {
			peak = Math.max(peak, ++waiting);
			if (waiting === 2) open();
			await gate;
			waiting--;
			return wait(tx);
		};

		const outcomes = await new Minter(e.config).resume();
		expect(outcomes.map((o) => [o.batchId, o.state, o.error])).to.deep.equal(
			ids.map((id) => [id, BatchState.Finalized, undefined])
		);
		expect(peak).to.equal(2);
	});
});
