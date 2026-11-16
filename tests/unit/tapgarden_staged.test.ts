import { expect } from 'chai';
import {
	isTapError,
	TapError,
	WalletErrorCode,
	type TapErrorCode
} from '../../src/errors';
import { AssetType } from '../../src/asset/types';
import { decodeTx, txVsize } from '../../src/proof/tx';
import {
	BatchState,
	batchFee,
	Minter,
	TapgardenErrorCode,
	type FundedGenesis,
	type FundGenesisRequest,
	type MintBatch,
	type MinterConfig
} from '../../src/tapgarden';
import { FakeChain, FakeWallet, newEnv, type Env } from './tapgarden_fixtures';

/** A wallet that reports what it charges and records what it is asked. */
class FeeWallet extends FakeWallet {
	fee: bigint | undefined = 500n;
	vsize: number | undefined = 160;
	readonly requests: FundGenesisRequest[] = [];
	readonly released: string[] = [];
	async fundGenesis(req: FundGenesisRequest): Promise<FundedGenesis> {
		this.requests.push(req);
		return {
			...(await super.fundGenesis(req)),
			...(this.fee !== undefined ? { fee: this.fee } : {}),
			...(this.vsize !== undefined ? { vsize: this.vsize } : {})
		};
	}
	async releaseFunding(id: string): Promise<void> {
		this.released.push(id);
	}
}

const feeEnv = (): Env & { wallet: FeeWallet } => {
	const wallet = new FeeWallet();
	const env = newEnv({ wallet, chain: new FakeChain(wallet) });
	return { ...env, wallet };
};
const queue = async (env: Env, name: string): Promise<string> =>
	(await env.minter.queue({ name, type: AssetType.Normal, amount: 100n }))
		.batchId;
const rejects = async (
	pending: Promise<unknown>,
	code: TapErrorCode
): Promise<void> => {
	try {
		await pending;
	} catch (error) {
		expect(isTapError(error, code), String(error)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};
const stored = async (env: Env, id: string): Promise<MintBatch> =>
	(await env.stores.batches.getBatch(id))!;

describe('staged mint', () => {
	it('freezes the pending batch without funding it', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		const frozen = await env.minter.freeze({ feeRate: 2, maxFee: 600n });
		expect(frozen.id).to.equal(id);
		expect(frozen.state).to.equal(BatchState.Frozen);
		expect(frozen.feeRate).to.equal(2);
		expect(frozen.maxFee).to.equal('600');
		expect(await stored(env, id)).to.deep.equal(frozen);
		expect(env.wallet.funds).to.equal(0);
		expect(batchFee(frozen)).to.equal(undefined);
		// A frozen batch takes no more seedlings: the next one starts a batch.
		expect(await queue(env, 'b')).to.not.equal(id);
		await rejects(
			newEnv().minter.freeze({ feeRate: 1 }),
			TapgardenErrorCode.EmptyBatch
		);
	});

	it('stops at Committed with the fee known and nothing signed, then goes on when asked', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1 });
		const committed = await env.minter.advance(id, BatchState.Committed);
		expect(committed.state).to.equal(BatchState.Committed);
		expect(await stored(env, id)).to.deep.equal(committed);
		expect(env.wallet.funds).to.equal(1);
		expect(env.wallet.signs).to.equal(0);
		expect(env.wallet.broadcasts).to.have.length(0);
		expect(batchFee(committed)).to.deep.equal({
			fee: 500n,
			vsize: 160,
			signed: false
		});
		// Asking for a stage already reached changes nothing.
		expect(await env.minter.advance(id, BatchState.Frozen)).to.deep.equal(
			committed
		);
		expect(await env.minter.advance(id, BatchState.Committed)).to.deep.equal(
			committed
		);
		expect(env.wallet.funds).to.equal(1);

		const sent = await env.minter.advance(id, BatchState.Broadcast);
		expect(sent.state).to.equal(BatchState.Broadcast);
		expect(env.wallet.signs).to.equal(1);
		expect(env.wallet.broadcasts).to.have.length(1);
		// Signed, so the size is the transaction's own and not the estimate.
		expect(batchFee(sent)).to.deep.equal({
			fee: 500n,
			vsize: txVsize(decodeTx(Buffer.from(sent.genesis!.signedTx!, 'hex'))),
			signed: true
		});
		expect(batchFee(sent)!.vsize).to.not.equal(160);
		const done = await env.minter.advance(id);
		expect(done.state).to.equal(BatchState.Finalized);
		expect(await env.minter.listBalances()).to.have.length(1);
	});

	it('releases the funding reservation when a committed batch is cancelled', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1 });
		await env.minter.advance(id, BatchState.Committed);
		// Funding starts by clearing what an interrupted attempt left.
		expect(env.wallet.released).to.deep.equal([`mint:${id}`]);
		const cancelled = await env.minter.cancel(id);
		expect(cancelled.state).to.equal(BatchState.SproutCancelled);
		expect(env.wallet.released).to.deep.equal([`mint:${id}`, `mint:${id}`]);
		expect(env.wallet.signs).to.equal(0);
		expect(env.wallet.broadcasts).to.have.length(0);
		// Nothing brings it back.
		expect(await env.minter.resume()).to.deep.equal([]);
		await rejects(env.minter.advance(id), TapgardenErrorCode.BatchCancelled);
		expect(env.wallet.funds).to.equal(1);
		expect(await env.minter.listBalances()).to.deep.equal([]);
	});

	it('refuses to advance a pending batch, an unknown one, or to a stage that is not on the way', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		await rejects(env.minter.advance(id), TapgardenErrorCode.InvalidBatchState);
		await rejects(
			env.minter.advance(id, BatchState.Committed),
			TapgardenErrorCode.InvalidBatchState
		);
		expect((await stored(env, id)).state).to.equal(BatchState.Pending);
		await rejects(
			env.minter.advance('00'.repeat(33)),
			TapgardenErrorCode.BatchNotFound
		);
		await env.minter.freeze({ feeRate: 1 });
		for (const target of [
			BatchState.Pending,
			BatchState.SeedlingCancelled,
			BatchState.SproutCancelled,
			2.5,
			NaN
		])
			await rejects(
				env.minter.advance(id, target as BatchState),
				TapgardenErrorCode.InvalidBatchState
			);
		expect((await stored(env, id)).state).to.equal(BatchState.Frozen);
		expect(env.wallet.funds).to.equal(0);
	});

	it('resumes only the batches it is told to, and never a pending one', async () => {
		const env = feeEnv();
		const a = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1 });
		const b = await queue(env, 'b');
		await env.minter.freeze({ feeRate: 1 });
		await env.minter.advance(b, BatchState.Committed);
		const pending = await queue(env, 'c');
		expect(new Set([a, b, pending]).size).to.equal(3);
		const states = async (): Promise<BatchState[]> =>
			Promise.all(
				[a, b, pending].map(async (id) => (await stored(env, id)).state)
			);

		expect(await env.minter.resume({ ids: [] })).to.deep.equal([]);
		expect(await env.minter.resume({ filter: () => false })).to.deep.equal([]);
		// A name that matches nothing, and a pending batch, resume nothing.
		expect(
			await env.minter.resume({ ids: [pending, 'ff'.repeat(33)] })
		).to.deep.equal([]);
		expect(await states()).to.deep.equal([
			BatchState.Frozen,
			BatchState.Committed,
			BatchState.Pending
		]);
		expect(env.wallet.signs).to.equal(0);

		const seen: string[] = [];
		const outcomes = await env.minter.resume({
			ids: [a, b],
			filter: (batch) => {
				seen.push(batch.id);
				return batch.id !== b;
			}
		});
		expect(seen.sort()).to.deep.equal([a, b].sort());
		expect(outcomes.map((o) => [o.batchId, o.state])).to.deep.equal([
			[a, BatchState.Finalized]
		]);
		// The committed preview was left exactly as it was.
		expect(await states()).to.deep.equal([
			BatchState.Finalized,
			BatchState.Committed,
			BatchState.Pending
		]);
		expect(env.wallet.signs).to.equal(1);

		// With no options every frozen batch goes, and the pending one stays.
		const rest = await env.minter.resume();
		expect(rest.map((o) => [o.batchId, o.state])).to.deep.equal([
			[b, BatchState.Finalized]
		]);
		expect(await states()).to.deep.equal([
			BatchState.Finalized,
			BatchState.Finalized,
			BatchState.Pending
		]);
	});

	it('holds a mint to its fee ceiling before anything is signed', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1, maxFee: 499n });
		await rejects(
			env.minter.advance(id, BatchState.Committed),
			WalletErrorCode.FeeAboveLimit
		);
		// The wallet was told the ceiling, and its coins were given back.
		expect(env.wallet.requests.map((r) => r.maxFee)).to.deep.equal([499n]);
		expect(env.wallet.released).to.deep.equal([`mint:${id}`, `mint:${id}`]);
		const frozen = await stored(env, id);
		expect(frozen.state).to.equal(BatchState.Frozen);
		expect(frozen.genesis).to.equal(undefined);
		expect(env.wallet.signs).to.equal(0);
		expect(env.wallet.broadcasts).to.have.length(0);
		// The ceiling is the batch's: a new Minter and resume() keep to it.
		const [outcome] = await new Minter(env.config).resume();
		expect(outcome.state).to.equal(BatchState.Frozen);
		expect(isTapError(outcome.error, WalletErrorCode.FeeAboveLimit)).to.equal(
			true
		);
		expect(env.wallet.signs).to.equal(0);
		await env.minter.cancel(id);

		// A fee at the ceiling is accepted.
		const second = await queue(env, 'b');
		await env.minter.freeze({ feeRate: 1, maxFee: 500n });
		const committed = await env.minter.advance(second, BatchState.Committed);
		expect(batchFee(committed)!.fee).to.equal(500n);
	});

	it('finalize() with a ceiling the fee exceeds broadcasts nothing and leaves the batch frozen', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		await rejects(
			env.minter.finalize({ feeRate: 1, maxFee: 1n }),
			WalletErrorCode.FeeAboveLimit
		);
		expect((await stored(env, id)).state).to.equal(BatchState.Frozen);
		expect(env.wallet.broadcasts).to.have.length(0);
		expect((await env.minter.cancel(id)).state).to.equal(
			BatchState.SeedlingCancelled
		);
	});

	it('refuses a ceiling it cannot check, because the wallet reports no fee', async () => {
		const env = feeEnv();
		env.wallet.fee = undefined;
		const id = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1, maxFee: 1_000_000n });
		await rejects(
			env.minter.advance(id, BatchState.Committed),
			WalletErrorCode.FeeAboveLimit
		);
		expect(env.wallet.signs).to.equal(0);
		await env.minter.cancel(id);
		// Without a ceiling such a wallet mints as before, and has no fee to show.
		const plain = await queue(env, 'b');
		await env.minter.freeze({ feeRate: 1 });
		const committed = await env.minter.advance(plain, BatchState.Committed);
		expect(env.wallet.requests.at(-1)).to.not.have.property('maxFee');
		expect(batchFee(committed)).to.equal(undefined);
		expect(batchFee(await env.minter.advance(plain))).to.equal(undefined);
	});

	it('reports a fee without a size estimate until the transaction is signed', async () => {
		const env = feeEnv();
		env.wallet.vsize = undefined;
		const id = await queue(env, 'a');
		await env.minter.freeze({ feeRate: 1 });
		expect(
			batchFee(await env.minter.advance(id, BatchState.Committed))
		).to.deep.equal({ fee: 500n, signed: false });
		const sent = batchFee(await env.minter.advance(id, BatchState.Broadcast))!;
		expect(sent.signed).to.equal(true);
		expect(sent.vsize).to.be.above(0);
	});

	it('refuses a fee ceiling that is not a bigint of sats above zero, and leaves the batch pending', async () => {
		const env = feeEnv();
		const id = await queue(env, 'a');
		for (const maxFee of [0n, -1n, 500, '500', null])
			for (const call of [
				(o: never): Promise<unknown> => env.minter.freeze(o),
				(o: never): Promise<unknown> => env.minter.finalize(o)
			])
				await rejects(
					call({ feeRate: 1, maxFee } as never),
					TapgardenErrorCode.InvalidFeeRate
				);
		expect((await stored(env, id)).state).to.equal(BatchState.Pending);
		expect(env.wallet.funds).to.equal(0);
	});

	it('funds again within the ceiling when the wallet loses the funding', async () => {
		const wallet = new (class extends FeeWallet {
			lost = false;
			async signGenesis(psbt: string): ReturnType<FakeWallet['signGenesis']> {
				if (!this.lost) {
					this.lost = true;
					throw new TapError(WalletErrorCode.FundingLost);
				}
				return super.signGenesis(psbt);
			}
		})();
		const config: Partial<MinterConfig> = {
			wallet,
			chain: new FakeChain(wallet)
		};
		const env = newEnv(config);
		const id = await queue(env, 'a');
		const result = await env.minter.finalize({ feeRate: 1, maxFee: 500n });
		expect(result.state).to.equal(BatchState.Broadcast);
		expect(wallet.requests.map((r) => r.maxFee)).to.deep.equal([500n, 500n]);
		expect(batchFee(await stored(env, id))!.fee).to.equal(500n);
	});
});
