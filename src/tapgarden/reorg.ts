import { isTapNetwork, TapHrp, type TapNetwork } from '../address/params';
import { TapError } from '../errors';
import type { AnchorBlock } from '../proof/create';
import {
	fileLastProof,
	fileProofAt,
	replaceProofAt,
	type File
} from '../proof/file';
import { newTxMerkleProof, type TxMerkleProof } from '../proof/merkle';
import type { Proof } from '../proof/proof';
import { blockHash, txid, type BlockHeader, type MsgTx } from '../proof/tx';
import { TapgardenErrorCode } from './errors';
import type { ChainBridge } from './interface';

/** What moving a proof to the block that holds its anchor transaction now asks of the chain. */
export type ReorgChain = Pick<
	ChainBridge,
	'waitForConfirmation' | 'verifyHeader' | 'currentHeight'
>;

/**
 * The network a flow was configured with. The address prefix, the activation
 * height and the confirmation depth all follow it, so a flow given none, or
 * a name it does not know, throws rather than guess.
 */
export const checkNetwork = (network: unknown): TapNetwork => {
	if (!isTapNetwork(network))
		throw new TapError(
			TapgardenErrorCode.UnknownNetwork,
			`network must be one of ${Object.keys(TapHrp).join(', ')}, not ${JSON.stringify(network) ?? 'undefined'}`
		);
	return network;
};

/**
 * Confirmations a flow waits for before it builds and delivers proofs: 6 on
 * a public network, 1 on regtest and simnet.
 */
export const defaultMinConfirmations = (network: TapNetwork): number =>
	network === 'regtest' || network === 'simnet' ? 1 : 6;

/** Proofs whose block has fewer confirmations than this are re-checked by the reorg pass. */
export const DEFAULT_REORG_SAFE_DEPTH = 6;

export const checkDepth = (depth: number, what: string): number => {
	if (!Number.isInteger(depth) || depth < 1)
		throw new TapError(
			TapgardenErrorCode.InvalidConfirmations,
			`${what} must be a whole number of at least 1`
		);
	return depth;
};

export const anchorMerkleProof = (b: AnchorBlock): TxMerkleProof => {
	if (b.txMerkleProof) return b.txMerkleProof;
	if (!b.transactions || b.txIndex === undefined)
		throw new TapError(
			TapgardenErrorCode.InvalidGenesisTx,
			'confirmation has no merkle proof'
		);
	return newTxMerkleProof(b.transactions, b.txIndex);
};

/**
 * The best-chain block holding `tx` once it is `depth` deep. The bridge is
 * asked for that depth, and the answer is checked against the tip and the
 * header at its height, so a bridge that resolves early fails here with
 * NotBuried instead of letting proofs be built against a shallow block.
 */
export const buriedBlock = async (
	chain: ReorgChain,
	tx: MsgTx,
	depth: number
): Promise<AnchorBlock> => {
	const block = await chain.waitForConfirmation(tx, depth);
	await chain.verifyHeader(block.header, block.height);
	const confirmations = (await chain.currentHeight()) - block.height + 1;
	if (confirmations < depth)
		throw new TapError(
			TapgardenErrorCode.NotBuried,
			`${txid(tx).toString(
				'hex'
			)} has ${confirmations} of ${depth} confirmations`
		);
	return block;
};

/**
 * One pass of the reorg watcher. Finds proofs whose block left the best
 * chain and moves them to the block that holds the same anchor transaction
 * now. Headers and blocks are cached for the pass, so files sharing an
 * anchor cost one chain lookup.
 */
export class ReorgRepair {
	private readonly headers = new Map<string, Promise<boolean>>();
	private readonly blocks = new Map<string, Promise<AnchorBlock>>();
	constructor(
		private readonly chain: ReorgChain,
		private readonly depth: number,
		/** Which proof heights to check. Every height by default. */
		readonly watched: (height: number) => boolean = () => true
	) {}

	onBestChain(header: BlockHeader, height: number): Promise<boolean> {
		const key = `${blockHash(header).toString('hex')}:${height}`;
		let known = this.headers.get(key);
		if (!known) {
			known = this.chain.verifyHeader(header, height).then(
				() => true,
				() => false
			);
			this.headers.set(key, known);
		}
		return known;
	}

	/** The block holding `tx` at the configured depth, once per pass. */
	block(tx: MsgTx): Promise<AnchorBlock> {
		const key = txid(tx).toString('hex');
		let block = this.blocks.get(key);
		if (!block) {
			block = buriedBlock(this.chain, tx, this.depth);
			this.blocks.set(key, block);
			block.catch(() => this.blocks.delete(key));
		}
		return block;
	}

	/**
	 * Repairs `f` in place, the proofs nested in additional inputs included.
	 * Returns whether anything changed. The caller verifies the result.
	 */
	async file(f: File): Promise<boolean> {
		// Every other proof sits in an ancestor of the last proof's block. If
		// that block has gone, the window says nothing, because an orphaned
		// height ages past it while the transaction is still shallow.
		const last = fileLastProof(f);
		const orphaned = !(await this.onBestChain(
			last.blockHeader,
			last.blockHeight
		));
		let changed = false;
		for (let i = 0; i < f.proofs.length; i++) {
			const p = fileProofAt(f, i);
			if (!(await this.proof(p, orphaned))) continue;
			replaceProofAt(f, i, p);
			changed = true;
		}
		return changed;
	}

	/**
	 * Repairs one proof in place as file() repairs each of its own, the files
	 * of its additional inputs included. `orphaned` checks it whatever its
	 * height. Returns whether anything changed.
	 */
	async proof(p: Proof, orphaned = false): Promise<boolean> {
		let moved = false;
		for (const input of p.additionalInputs)
			if (await this.file(input)) moved = true;
		if (
			(orphaned || this.watched(p.blockHeight)) &&
			!(await this.onBestChain(p.blockHeader, p.blockHeight))
		) {
			const block = await this.block(p.anchorTx);
			p.blockHeader = block.header;
			p.blockHeight = block.height;
			p.txMerkleProof = anchorMerkleProof(block);
			moved = true;
		}
		return moved;
	}

	/**
	 * Whether a proof of `f`, or of the files of its additional inputs, names
	 * a block that is not on the best chain at its height. Moves nothing.
	 */
	async offBestChain(f: File): Promise<boolean> {
		// The last proof first: a reorg takes the newest blocks.
		for (let i = f.proofs.length - 1; i >= 0; i--) {
			const p = fileProofAt(f, i);
			if (!(await this.onBestChain(p.blockHeader, p.blockHeight))) return true;
			for (const input of p.additionalInputs)
				if (await this.offBestChain(input)) return true;
		}
		return false;
	}
}

/** A ReorgRepair that says which anchor transaction it found in no block. */
class InclusionRefresh extends ReorgRepair {
	override block(tx: MsgTx): Promise<AnchorBlock> {
		return super.block(tx).catch((error: unknown) => {
			const id = Buffer.from(txid(tx)).reverse().toString('hex');
			const why = error instanceof Error ? error.message : String(error);
			throw new TapError(
				TapgardenErrorCode.AnchorLeftChain,
				`a proof names a block that left the best chain, and its anchor transaction ${id} is in no block of it: ${why}`,
				{ cause: error }
			);
		});
	}
}

/**
 * Brings proofs up to date after a reorg, for a flow about to verify them.
 * Each proof of `files` and each of `proofs` whose block left the best
 * chain, the proofs in the files of their additional inputs among them,
 * moves to the block that holds its anchor transaction now, `depth` deep,
 * as the reorg watcher moves a stored proof: its header, height and merkle
 * proof change, and every asset transition stays as it was. A proof whose
 * block is on the best chain is not touched. Changes them in place and
 * resolves whether anything moved; the caller verifies what moved and
 * stores it where it came from.
 *
 * Rejects with AnchorLeftChain when the anchor transaction of such a proof
 * is in no block of the best chain. The files and proofs may then be part
 * moved, and the caller drops them.
 */
export const refreshChainInclusion = async (
	chain: ReorgChain,
	{
		files = [],
		proofs = []
	}: { files?: readonly File[]; proofs?: readonly Proof[] },
	depth = 1
): Promise<boolean> => {
	const refresh = new InclusionRefresh(chain, depth);
	let moved = false;
	for (const f of files) if (await refresh.file(f)) moved = true;
	for (const p of proofs) if (await refresh.proof(p, true)) moved = true;
	return moved;
};
