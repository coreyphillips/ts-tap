import { TapError } from '../errors';
import { ByteReader, ByteWriter, sha256 } from '../encoding';
import { packBits, unpackBits } from '../mssmt/proof';
import { ProofErrorCode } from './errors';
import { txid, type MsgTx } from './tx';

/** The most nodes a transaction merkle proof may carry. */
export const MERKLE_PROOF_MAX_NODES = 15;

/**
 * A transaction's merkle branch. `bits[i]` is true when the node at level i is
 * the right sibling, so the running hash is on the left.
 */
export interface TxMerkleProof {
	nodes: Buffer[];
	bits: boolean[];
}

const hashMerkleBranches = (left: Buffer, right: Buffer): Buffer =>
	sha256(sha256(left, right));

const nextPowerOfTwo = (n: number): number => {
	let p = 1;
	while (p < n) p <<= 1;
	return p;
};

// btcd's BuildMerkleTreeStore: a flat array of 2^k leaves followed by every
// level above them, with null for the padding past the last transaction.
const buildMerkleTreeStore = (txs: readonly MsgTx[]): (Buffer | null)[] => {
	const leaves = nextPowerOfTwo(txs.length);
	const store: (Buffer | null)[] = new Array(leaves * 2 - 1).fill(null);
	txs.forEach((tx, i) => (store[i] = txid(tx)));
	let offset = leaves;
	for (let i = 0; i < store.length - 1; i += 2) {
		const left = store[i];
		const right = store[i + 1];
		if (left === null) {
			store[offset] = null;
		} else if (right === null) {
			store[offset] = hashMerkleBranches(left, left);
		} else {
			store[offset] = hashMerkleBranches(left, right);
		}
		offset++;
	}
	return store;
};

/** Builds the merkle proof of `txs[txIdx]`, as Go's NewTxMerkleProof. */
export const newTxMerkleProof = (
	txs: readonly MsgTx[],
	txIdx: number
): TxMerkleProof => {
	if (txIdx < 0 || txs.length <= txIdx) {
		throw new TapError(
			ProofErrorCode.InvalidMerkleProof,
			'invalid transaction index for block'
		);
	}
	let hashes = buildMerkleTreeStore(txs);
	if (hashes.length === 1) return { nodes: [], bits: [] };

	const nextPoT = nextPowerOfTwo(txs.length);
	let currentIdx = txIdx;
	const nodes: Buffer[] = [];
	const bits: boolean[] = [];
	for (let level = 0; ; level++) {
		const isRightSibling = currentIdx % 2 === 0;
		let sibling: Buffer | null;
		if (isRightSibling) {
			sibling = hashes[currentIdx + 1] ?? hashes[currentIdx];
		} else {
			sibling = hashes[currentIdx - 1];
		}
		if (!sibling) {
			throw new TapError(
				ProofErrorCode.InvalidMerkleProof,
				'invalid merkle tree'
			);
		}
		nodes.push(Buffer.from(sibling));
		bits.push(isRightSibling);

		hashes = hashes.slice(level === 0 ? nextPoT : nextPoT >> level);
		currentIdx = Math.floor(currentIdx / 2);
		if (hashes.length === 1) return { nodes, bits };
	}
};

/** The transaction's index in the block, read from the proof's bits. */
export const txMerkleProofTxIndex = (p: TxMerkleProof): number => {
	let idx = 0;
	p.bits.forEach((bit, i) => {
		if (!bit) idx |= 1 << i;
	});
	return idx >>> 0;
};

/** Whether `p` proves `tx` under `merkleRoot` (wire byte order). */
export const verifyTxMerkleProof = (
	p: TxMerkleProof,
	tx: MsgTx,
	merkleRoot: Buffer
): boolean => {
	if (p.bits.length < p.nodes.length) return false;
	let current = txid(tx);
	p.nodes.forEach((node, i) => {
		current = p.bits[i]
			? hashMerkleBranches(current, node)
			: hashMerkleBranches(node, current);
	});
	return current.equals(merkleRoot);
};

export const encodeTxMerkleProof = (p: TxMerkleProof): Buffer => {
	const w = new ByteWriter().writeBigSize(p.nodes.length);
	for (const n of p.nodes) {
		if (n.length !== 32) {
			throw new TapError(
				ProofErrorCode.InvalidMerkleProof,
				'node is not 32 bytes'
			);
		}
		w.writeBytes(n);
	}
	// The packed bits carry no length: the node count implies it.
	return w.writeBytes(packBits(p.bits)).toBuffer();
};

export const readTxMerkleProof = (r: ByteReader): TxMerkleProof => {
	const numNodes = r.readBigSize();
	if (numNodes > BigInt(MERKLE_PROOF_MAX_NODES)) {
		throw new TapError(
			ProofErrorCode.TooLarge,
			`${numNodes} merkle proof nodes`
		);
	}
	const n = Number(numNodes);
	const nodes: Buffer[] = [];
	for (let i = 0; i < n; i++) nodes.push(r.readBytes(32));
	const packed = r.readBytes(Math.ceil(n / 8));
	return { nodes, bits: unpackBits(packed).slice(0, n) };
};

export const decodeTxMerkleProof = (b: Buffer): TxMerkleProof => {
	const r = new ByteReader(b);
	const p = readTxMerkleProof(r);
	if (!r.done) {
		throw new TapError(
			ProofErrorCode.InvalidRecord,
			'trailing bytes in merkle proof'
		);
	}
	return p;
};
