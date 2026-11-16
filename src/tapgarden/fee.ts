import { decodeTx, txVsize } from '../proof/tx';
import type { MintBatch } from './interface';

/** What an anchor transaction pays the miner. */
export interface AnchorFee {
	/** Miner fee in sats: what the inputs hold beyond the outputs. */
	fee: bigint;
	/**
	 * Virtual size in vB. Exact once `signed`. Before that it is the wallet's
	 * estimate, absent when the wallet gave none.
	 */
	vsize?: number;
	/** Whether the transaction is signed, so its size is final. */
	signed: boolean;
}

/** A fee ceiling as a flow stores it, or undefined when `maxFee` is not one. */
export const maxFeeRecord = (maxFee: unknown): string | undefined =>
	typeof maxFee === 'bigint' && maxFee > 0n ? maxFee.toString() : undefined;

/** The fee of a funded anchor transaction from what a flow stored of it. */
export const anchorFee = (funded: {
	fee?: string;
	vsize?: number;
	signedTx?: string;
}): AnchorFee | undefined => {
	if (funded.fee === undefined) return undefined;
	const vsize = funded.signedTx
		? txVsize(decodeTx(Buffer.from(funded.signedTx, 'hex')))
		: funded.vsize;
	return {
		fee: BigInt(funded.fee),
		...(vsize !== undefined ? { vsize } : {}),
		signed: funded.signedTx !== undefined
	};
};

/**
 * What a batch's genesis transaction pays, from the batch as stored. A batch
 * is funded from Committed on, so one advanced to Committed shows its fee
 * before anything is signed or broadcast. Undefined before that, and for a
 * wallet that reports no fee.
 */
export const batchFee = (b: MintBatch): AnchorFee | undefined =>
	b.genesis ? anchorFee(b.genesis) : undefined;
