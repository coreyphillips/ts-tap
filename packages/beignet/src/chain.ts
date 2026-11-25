import type { Wallet, Result } from 'beignet';
import { TapError, asset, encoding, proof, tapfreighter } from 'ts-tap';
import { BeignetErrorCode, unwrap } from './keys';

export interface ChainOptions {
	pollIntervalMs?: number;
	/** Default 10 minutes; a timeout leaves resumable flow state intact. */
	timeoutMs?: number;
	/**
	 * A header fetched for meanBlockTimestamp() with at least this many
	 * confirmations is reused instead of fetched again, while it still links
	 * to the newest header of the window, which is always fetched. Default 6.
	 * Through `createBeignetAdapter`, the larger of the flows' minConfirmations
	 * and reorgSafeDepth. Shallower headers are always fetched.
	 */
	headerCacheDepth?: number;
}

async function electrumRead<T>(read: () => Promise<Result<T>>): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		const result = await read();
		if (
			!result.isErr() ||
			!['Timed Out.', '"Timed Out."'].includes(result.error.message) ||
			attempt === 3
		)
			return unwrap(result);
	}
}

/** Electrum remains the host's chain trust boundary. Headers and merkle paths are checked. */
export class BeignetChain implements tapfreighter.TransferChain {
	private readonly pollIntervalMs: number;
	private readonly timeoutMs: number;
	private readonly headerCacheDepth: number;
	/** Header hex by height for median times, kept once `headerCacheDepth` deep when fetched. */
	private readonly headers = new Map<number, string>();
	private tip = 0;
	constructor(
		private readonly wallet: Wallet,
		options: ChainOptions = {}
	) {
		this.pollIntervalMs = options.pollIntervalMs ?? 1000;
		this.timeoutMs = options.timeoutMs ?? 600000;
		this.headerCacheDepth = options.headerCacheDepth ?? 6;
	}
	/** A transaction by ID, refused unless the bytes returned hash to that ID. */
	async getTransaction(txid: string): Promise<proof.MsgTx> {
		if (typeof txid !== 'string' || !/^[0-9a-f]{64}$/i.test(txid))
			throw new TapError(BeignetErrorCode.Chain, 'invalid transaction ID');
		const details = unwrap(await this.wallet.fetchTransactionDetails(txid));
		const transaction = proof.decodeTx(Buffer.from(details.hex, 'hex'));
		if (
			Buffer.from(proof.txid(transaction)).reverse().toString('hex') !==
			txid.toLowerCase()
		)
			throw new TapError(
				BeignetErrorCode.Chain,
				'requested transaction ID differs from returned bytes'
			);
		return transaction;
	}
	/**
	 * The transaction that spends `outPoint`, with the height of its block,
	 * 0 while it is unconfirmed. Undefined while nothing spends it.
	 */
	async spender(
		outPoint: asset.OutPoint
	): Promise<{ transaction: proof.MsgTx; height: number } | undefined> {
		const created = Buffer.from(outPoint.hash).reverse().toString('hex');
		const output = (await this.getTransaction(created)).txOut[outPoint.index];
		if (!output)
			throw new TapError(
				BeignetErrorCode.Chain,
				`transaction ${created} has no output ${outPoint.index}`
			);
		for (const entry of await this.history(output.pkScript)) {
			if (entry.tx_hash === created) continue;
			const transaction = await this.getTransaction(entry.tx_hash);
			if (
				transaction.txIn.some(
					(input) =>
						input.prevOut.index === outPoint.index &&
						input.prevOut.hash.equals(outPoint.hash)
				)
			)
				return { transaction, height: entry.height > 0 ? entry.height : 0 };
		}
		return undefined;
	}
	async currentHeight(): Promise<number> {
		// Beignet 0.36.1 has no tip read that does not subscribe: this registers
		// the header subscription and reconciles stored headers on first use.
		const height = unwrap(
			await this.wallet.electrum.subscribeToHeader()
		).height;
		// A lower tip means blocks were replaced, so nothing above it is kept.
		if (height < this.tip)
			for (const h of this.headers.keys())
				if (h > height) this.headers.delete(h);
		this.tip = height;
		return height;
	}
	private readHeader(height: number): Promise<string> {
		return electrumRead(() => this.wallet.electrum.getBlockHex({ height }));
	}
	private async header(height: number, fresh = false): Promise<string> {
		const cached = fresh ? undefined : this.headers.get(height);
		if (cached) return cached;
		// Read before fetching: a header fetched while shallow can be orphaned
		// and still age past the depth, so only one buried when fetched is kept.
		const tip = this.tip;
		const actual = await this.readHeader(height);
		if (tip - height + 1 >= this.headerCacheDepth)
			this.headers.set(height, actual);
		return actual;
	}
	async isAnchorUnspent(
		outPoint: asset.OutPoint,
		pkScript: Buffer
	): Promise<boolean> {
		const id = Buffer.from(outPoint.hash).reverse().toString('hex');
		const scriptHash = Buffer.from(encoding.sha256(pkScript))
			.reverse()
			.toString('hex');
		// Beignet 0.36.1 queries by wallet address rows only, so the script hash
		// travels in a row whose other fields are placeholders.
		const result = await electrumRead(() =>
			this.wallet.electrum.listUnspentAddressScriptHashes({
				addresses: {
					[scriptHash]: {
						scriptHash,
						address: '',
						publicKey: '',
						path: '',
						index: 0
					}
				},
				rejectFailedEntries: true
			})
		);
		if (
			!result.utxos.some((u) => u.tx_hash === id && u.tx_pos === outPoint.index)
		)
			return false;
		const details = await electrumRead(async () => {
			const transaction = await this.wallet.fetchTransactionDetails(id);
			if (
				transaction.isErr() &&
				transaction.error.code === 'ELECTRUM_TRANSACTION_RESPONSE_MISSING'
			)
				throw new TapError(BeignetErrorCode.Wallet, transaction.error.message, {
					cause: transaction.error,
					details: { txid: id, outputIndex: outPoint.index }
				});
			return transaction;
		});
		const tx = proof.decodeTx(Buffer.from(details.hex, 'hex'));
		if (!proof.txid(tx).equals(outPoint.hash))
			throw new TapError(
				BeignetErrorCode.Chain,
				'unspent anchor transaction mismatch'
			);
		return tx.txOut[outPoint.index]?.pkScript.equals(pkScript) ?? false;
	}
	async verifyHeader(header: proof.BlockHeader, height: number): Promise<void> {
		// Never cached: repairProof() and repairBatch() rely on this to see a
		// reorg at any depth.
		const actual = await this.readHeader(height);
		if (!proof.encodeBlockHeader(header).equals(Buffer.from(actual, 'hex'))) {
			throw new TapError(
				BeignetErrorCode.Chain,
				'header is not at the expected best-chain height'
			);
		}
	}
	async meanBlockTimestamp(height: number): Promise<number> {
		const heights: number[] = [];
		for (let i = 0; i < 11 && i <= height; i++) heights.push(height - i);
		const fetch = async (
			fresh: (i: number) => boolean
		): Promise<proof.BlockHeader[]> =>
			(await Promise.all(heights.map((h, i) => this.header(h, fresh(i))))).map(
				(hexHeader) => proof.decodeBlockHeader(Buffer.from(hexHeader, 'hex'))
			);
		// The newest header is always fetched, and cached ones count only if they
		// chain up to it, so explicit repair sees a reorg here at any depth too.
		let headers = await fetch((i) => i === 0);
		if (
			headers.some(
				(h, i) =>
					i + 1 < headers.length &&
					!h.prevBlock.equals(proof.blockHash(headers[i + 1]))
			)
		) {
			this.headers.clear();
			headers = await fetch(() => true);
		}
		const times = headers.map((h) => h.timestamp);
		times.sort((a, b) => a - b);
		return times[Math.floor(times.length / 2)];
	}
	private async history(
		pkScript: Buffer
	): Promise<{ tx_hash: string; height: number }[]> {
		const scriptHash = Buffer.from(encoding.sha256(pkScript))
			.reverse()
			.toString('hex');
		// Placeholder address fields, as in isAnchorUnspent (Beignet 0.36.1).
		return unwrap(
			await this.wallet.electrum.getAddressHistory({
				scriptHashes: [
					{ scriptHash, address: '', publicKey: '', path: '', index: 0 }
				]
			})
		);
	}
	async txBlockHeight(txid: Buffer): Promise<number> {
		const id = Buffer.from(txid).reverse().toString('hex');
		const details = unwrap(await this.wallet.fetchTransactionDetails(id));
		const tx = proof.decodeTx(Buffer.from(details.hex, 'hex'));
		for (const output of tx.txOut) {
			const match = (await this.history(output.pkScript)).find(
				(h) => h.tx_hash === id && h.height > 0
			);
			if (match) return match.height;
		}
		throw new TapError(
			BeignetErrorCode.Chain,
			`transaction ${id} is unconfirmed`
		);
	}
	private async block(
		tx: proof.MsgTx,
		height: number
	): Promise<proof.AnchorBlock> {
		const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
		const response = await this.wallet.electrum.getTransactionMerkle({
			tx_hash: id,
			height
		});
		// Beignet 0.36.1 declares the raw result, but rn-electrum-client returns
		// its { error, data } envelope. Accept both shapes.
		const wrapped = response as unknown as {
			error?: boolean;
			data?: typeof response;
		};
		if (wrapped.error)
			throw new TapError(
				BeignetErrorCode.Chain,
				'Electrum merkle request failed'
			);
		const branch = wrapped.data ?? response;
		if (
			!Array.isArray(branch.merkle) ||
			!Number.isInteger(branch.pos) ||
			branch.pos < 0
		)
			throw new TapError(
				BeignetErrorCode.Chain,
				'invalid Electrum merkle response'
			);
		if (branch.block_height !== height)
			throw new TapError(
				BeignetErrorCode.Chain,
				'merkle branch height mismatch'
			);
		const header = proof.decodeBlockHeader(
			Buffer.from(await this.readHeader(height), 'hex')
		);
		const merkleProof = {
			nodes: branch.merkle.map((h) => Buffer.from(h, 'hex').reverse()),
			bits: branch.merkle.map((_, i) => ((branch.pos >>> i) & 1) === 0)
		};
		if (!proof.verifyTxMerkleProof(merkleProof, tx, header.merkleRoot))
			throw new TapError(
				BeignetErrorCode.Chain,
				'invalid transaction merkle proof'
			);
		return { header, height, txMerkleProof: merkleProof };
	}
	/**
	 * Every Electrum failure and every answer that fails a check surfaces here
	 * as a TapError, and is retried until the deadline: a dropped connection,
	 * or a block replaced between the merkle and header requests, usually
	 * clears by the next tick. Any other error is a bug and is rethrown.
	 */
	private async poll<T>(read: () => Promise<T | undefined>): Promise<T> {
		const deadline = Date.now() + this.timeoutMs;
		let last: TapError | undefined;
		do {
			try {
				const result = await read();
				if (result !== undefined) return result;
			} catch (error) {
				if (!(error instanceof TapError)) throw error;
				last = error;
			}
			await new Promise<void>((resolve) =>
				setTimeout(resolve, this.pollIntervalMs)
			);
		} while (Date.now() < deadline);
		const timeout = new TapError(
			BeignetErrorCode.Timeout,
			last
				? `confirmation wait timed out, last error: ${last.message}`
				: 'confirmation wait timed out'
		);
		throw Object.assign(timeout, { cause: last });
	}
	/** Polls until `tx` is `minConfirmations` deep, the block it is in now. */
	async waitForConfirmation(
		tx: proof.MsgTx,
		minConfirmations = 1
	): Promise<proof.AnchorBlock> {
		const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
		// Any one output's history holds the transaction. An OP_RETURN output
		// is skipped, since an Electrum server need not index it.
		const output = tx.txOut.find((o) => o.pkScript[0] !== 0x6a) ?? tx.txOut[0];
		return this.poll(async () => {
			const match = (await this.history(output.pkScript)).find(
				(h) => h.tx_hash === id && h.height > 0
			);
			if (!match) return undefined;
			if ((await this.currentHeight()) - match.height + 1 < minConfirmations)
				return undefined;
			return this.block(tx, match.height);
		});
	}
	/**
	 * Where a transaction that pays `pkScript` stands, by the history of
	 * the script as the server answers it now: `confirmed` in a block,
	 * `unconfirmed` in the mempool, and `absent` when the server answered
	 * and its history of the script has no such transaction. A server that
	 * cannot be asked throws: no answer is never `absent`.
	 */
	async transactionStatus(
		txid: Buffer,
		pkScript: Buffer
	): Promise<'confirmed' | 'unconfirmed' | 'absent'> {
		const id = Buffer.from(txid).reverse().toString('hex');
		const match = (await this.history(pkScript)).find((h) => h.tx_hash === id);
		if (!match) return 'absent';
		return match.height > 0 ? 'confirmed' : 'unconfirmed';
	}
	async waitForOutput(pkScript: Buffer): Promise<{
		tx: proof.MsgTx;
		outputIndex: number;
		block: proof.AnchorBlock;
	}> {
		return this.poll(async () => {
			for (const entry of await this.history(pkScript)) {
				if (entry.height <= 0) continue;
				const details = unwrap(
					await this.wallet.fetchTransactionDetails(entry.tx_hash)
				);
				const tx = proof.decodeTx(Buffer.from(details.hex, 'hex'));
				const outputIndex = tx.txOut.findIndex((o) =>
					o.pkScript.equals(pkScript)
				);
				if (outputIndex < 0)
					throw new TapError(
						BeignetErrorCode.Chain,
						'history transaction does not pay script'
					);
				return { tx, outputIndex, block: await this.block(tx, entry.height) };
			}
			return undefined;
		});
	}
}
