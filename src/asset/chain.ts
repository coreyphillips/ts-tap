/**
 * Chain access for verification, as Go's asset.ChainLookup. The activation
 * check uses the tip height; the VM's lock time checks use the other two.
 */
export interface ChainLookup {
	currentHeight(): Promise<number>;
	/** Height of the block that confirmed a transaction (txid in wire order). */
	txBlockHeight(txid: Buffer): Promise<number>;
	/** Mean timestamp, in unix seconds, of the blocks around a height. */
	meanBlockTimestamp(height: number): Promise<number>;
}
