import assert from 'node:assert/strict';
import { BeignetErrorCode } from '@ts-tap/beignet';
import { isTapError } from 'ts-tap';

type Outpoint = { txid: string; index: number };
interface Receipt {
	channelId: string;
	finalDigest: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	blockHash: string;
	blockHeight: number;
}
interface Lock {
	channelId: string;
	finalDigest: string;
	fundingTxid: string;
	fundingOutputIndex: number;
	localBlockHash?: string;
	peerFundingTxid?: string;
	adopted: boolean;
	needsReconciliation: boolean;
}
const key = (id: string, txid: string, index: number): string =>
	id + '/' + txid + ':' + index;

/** Distinguish an old observation's failed read from an error on an active funding or signer. */
export class NativeSpliceObservations {
	private readonly reads = new WeakSet<object>();
	private readonly receipts = new Map<
		string,
		{ digest: string; block: string; height: number; successor?: Outpoint }
	>();

	async anchorRead<T>(read: () => Promise<T>): Promise<T> {
		try {
			return await read();
		} catch (error) {
			if (isTapError(error, BeignetErrorCode.Wallet)) this.reads.add(error);
			throw error;
		}
	}

	adopt(receipt: Receipt): void {
		const id = key(
			receipt.channelId,
			receipt.fundingTxid,
			receipt.fundingOutputIndex
		);
		const prior = this.receipts.get(id);
		if (
			prior?.digest === receipt.finalDigest &&
			prior.block === receipt.blockHash &&
			prior.height === receipt.blockHeight
		)
			return;
		this.receipts.set(id, {
			digest: receipt.finalDigest,
			block: receipt.blockHash,
			height: receipt.blockHeight
		});
	}

	minedSuccessor(
		channelId: string,
		parent: Outpoint,
		child: Outpoint,
		inputs: readonly { txid: string; vout: number }[]
	): void {
		assert(
			child.txid !== parent.txid &&
				inputs.some((v) => v.txid === parent.txid && v.vout === parent.index),
			'Core candidate must spend the previous funding outpoint'
		);
		const saved = this.receipts.get(key(channelId, parent.txid, parent.index));
		if (saved) saved.successor = { ...child };
	}

	fundingReadFailure(method: string, error: unknown, input: unknown): boolean {
		if (
			method !== 'verifySpliceFunding' ||
			!isTapError(error, BeignetErrorCode.Wallet) ||
			!this.reads.has(error)
		)
			return false;
		if (!input || typeof input !== 'object') return false;
		const ctx = input as Partial<Receipt> & {
			currentLock?: () => Lock | undefined;
		};
		if (
			typeof ctx.currentLock !== 'function' ||
			!ctx.channelId ||
			!ctx.fundingTxid ||
			ctx.fundingOutputIndex === undefined
		)
			return false;
		let live: Lock | undefined;
		try {
			live = ctx.currentLock();
		} catch {
			return false;
		}
		const missingDetails =
			error.cause instanceof Error &&
			'code' in error.cause &&
			error.cause.code === 'ELECTRUM_TRANSACTION_RESPONSE_MISSING';
		if (missingDetails) {
			if (
				error.details?.txid !== ctx.fundingTxid ||
				error.details?.outputIndex !== ctx.fundingOutputIndex
			)
				return false;
			if (
				live &&
				!live.needsReconciliation &&
				live.channelId === ctx.channelId &&
				live.finalDigest === ctx.finalDigest &&
				live.fundingTxid === ctx.fundingTxid &&
				live.fundingOutputIndex === ctx.fundingOutputIndex &&
				(live.localBlockHash === undefined ||
					live.localBlockHash === ctx.blockHash)
			)
				return true;
		} else if (
			![
				BeignetErrorCode.Wallet + ': {}',
				BeignetErrorCode.Wallet + ': "Timed Out."'
			].includes(error.message)
		)
			return false;
		const entry = this.receipts.get(
			key(ctx.channelId, ctx.fundingTxid, ctx.fundingOutputIndex)
		);
		if (
			!entry?.successor ||
			entry.digest !== ctx.finalDigest ||
			entry.block !== ctx.blockHash ||
			entry.height !== ctx.blockHeight
		)
			return false;
		return (
			!live ||
			(live.adopted &&
				!live.needsReconciliation &&
				live.channelId === ctx.channelId &&
				live.finalDigest === ctx.finalDigest &&
				live.fundingTxid === ctx.fundingTxid &&
				live.fundingOutputIndex === ctx.fundingOutputIndex &&
				live.localBlockHash === ctx.blockHash &&
				live.peerFundingTxid === ctx.fundingTxid)
		);
	}
}
