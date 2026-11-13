import { expect } from 'chai';
import { isTapError } from '../../src/errors';
import { decodeTx, encodeTx, type TxOut } from '../../src/proof/tx';
import { taprootOutputKey } from '../../src/proof/taproot';
import {
	SigHashType,
	tapBranchHash,
	tapLeafHash,
	taprootSigHash
} from '../../src/tapscript/sighash';
import {
	parseControlBlock,
	verifyTaprootInput,
	verifyTaprootLeafCommitment
} from '../../src/tapscript/script';
import { ScriptErrorCode } from '../../src/tapscript/script-errors';
import { computeTaprootScript } from '../../src/tapscript/tx';
import { hex, loadVectors } from '../helpers';

// BIP 341's wallet vectors, which drive the sighash with several inputs and
// every hash type. tapd's own vectors only ever sign a one-input virtual tx.
const vectors = loadVectors('bip341/wallet-test-vectors.json');

interface Leaf {
	id: number;
	script: string;
	leafVersion: number;
}
type Tree = Leaf | Tree[];

const errorCode = (fn: () => unknown): string | undefined => {
	try {
		fn();
	} catch (e) {
		return isTapError(e) ? e.code : `not a TapError: ${e}`;
	}
	return undefined;
};

// Leaf hashes by id, and the root of `tree`.
const merkleRoot = (tree: Tree, leaves: Map<number, Buffer>): Buffer => {
	if (!Array.isArray(tree)) {
		const h = tapLeafHash(hex(tree.script), tree.leafVersion);
		leaves.set(tree.id, h);
		return h;
	}
	if (tree.length === 1) return merkleRoot(tree[0], leaves);
	return tapBranchHash(
		merkleRoot(tree[0], leaves),
		merkleRoot(tree[1], leaves)
	);
};

const flatten = (tree: Tree): Leaf[] =>
	Array.isArray(tree) ? tree.flatMap(flatten) : [tree];

// taprootOutputKey takes a compressed key; the parity byte is ignored.
const outputKey = (internalXOnly: string, root: string | null): Buffer =>
	taprootOutputKey(
		Buffer.concat([Buffer.from([0x02]), hex(internalXOnly)]),
		root === null ? Buffer.alloc(0) : hex(root)
	).subarray(1);

describe('BIP 341 wallet vectors: scriptPubKey', () => {
	vectors.scriptPubKey.forEach(
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		(v: any, n: number) => {
			const tree: Tree | null = v.given.scriptTree;
			it(`vector ${n}: leaf hashes, merkle root and output key`, () => {
				const leaves = new Map<number, Buffer>();
				const root = tree === null ? null : merkleRoot(tree, leaves);
				expect(root?.toString('hex') ?? null).equal(v.intermediary.merkleRoot);
				const leafHashes = [...leaves.keys()]
					.sort((a, b) => a - b)
					.map((id) => leaves.get(id)!.toString('hex'));
				expect(leafHashes).deep.equal(v.intermediary.leafHashes ?? []);

				const key = outputKey(
					v.given.internalPubkey,
					v.intermediary.merkleRoot
				);
				expect(key.toString('hex')).equal(v.intermediary.tweakedPubkey);
				expect(computeTaprootScript(key).toString('hex')).equal(
					v.expected.scriptPubKey
				);
			});
			if (tree === null) return;
			it(`vector ${n}: every control block commits its leaf to the output key`, () => {
				const program = hex(v.intermediary.tweakedPubkey);
				const blocks: string[] = v.expected.scriptPathControlBlocks;
				const leaves = flatten(tree).sort((a, b) => a.id - b.id);
				expect(blocks).length(leaves.length);
				leaves.forEach((leaf, i) => {
					const cb = parseControlBlock(hex(blocks[i]));
					expect(cb.leafVersion).equal(leaf.leafVersion);
					expect(cb.internalKey.toString('hex')).equal(v.given.internalPubkey);
					expect(
						verifyTaprootLeafCommitment(cb, program, hex(leaf.script)).toString(
							'hex'
						)
					).equal(v.intermediary.leafHashes[leaf.id]);
					// Another leaf's script must not verify against this path.
					const other = leaves[(i + 1) % leaves.length];
					if (other.script !== leaf.script) {
						expect(
							errorCode(() =>
								verifyTaprootLeafCommitment(cb, program, hex(other.script))
							)
						).equal(ScriptErrorCode.TaprootMerkleProofInvalid);
					}
				});
			});
		}
	);
});

describe('BIP 341 wallet vectors: keyPathSpending', () => {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	vectors.keyPathSpending.forEach((v: any, n: number) => {
		const tx = decodeTx(hex(v.given.rawUnsignedTx));
		const signed = decodeTx(hex(v.auxiliary.fullySignedTx));
		const prevOuts: TxOut[] = v.given.utxosSpent.map(
			(u: { scriptPubKey: string; amountSats: number }) => ({
				value: BigInt(u.amountSats),
				pkScript: hex(u.scriptPubKey)
			})
		);

		it(`vector ${n}: the transactions round-trip`, () => {
			expect(encodeTx(tx).toString('hex')).equal(v.given.rawUnsignedTx);
			expect(encodeTx(signed).toString('hex')).equal(v.auxiliary.fullySignedTx);
		});

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		v.inputSpending.forEach((s: any) => {
			const { txinIndex: idx, hashType } = s.given;
			const label = `vector ${n} input ${idx} hash type 0x${hashType.toString(
				16
			)}`;

			it(`${label}: sighash`, () => {
				expect(
					taprootSigHash(tx, prevOuts, idx, hashType).toString('hex')
				).equal(s.intermediary.sigHash);
			});

			it(`${label}: the spent output is the tweaked internal key`, () => {
				const key = outputKey(
					s.intermediary.internalPubkey,
					s.given.merkleRoot
				);
				expect(key.toString('hex')).equal(
					prevOuts[idx].pkScript.subarray(2).toString('hex')
				);
			});

			it(`${label}: the signed witness verifies, and fails once altered`, () => {
				expect(
					signed.txIn[idx].witness.map((w) => w.toString('hex'))
				).deep.equal(s.expected.witness);
				verifyTaprootInput(signed, idx, prevOuts);

				const bad = decodeTx(hex(v.auxiliary.fullySignedTx));
				bad.txIn[idx].witness[0][0] ^= 1;
				expect(errorCode(() => verifyTaprootInput(bad, idx, prevOuts))).equal(
					ScriptErrorCode.TaprootSigInvalid
				);

				// An annex is signed, so appending one invalidates the signature.
				const annexed = decodeTx(hex(v.auxiliary.fullySignedTx));
				annexed.txIn[idx].witness.push(Buffer.from([0x50, 0x01]));
				expect(
					errorCode(() => verifyTaprootInput(annexed, idx, prevOuts))
				).equal(ScriptErrorCode.TaprootSigInvalid);
			});
		});

		it(`vector ${n}: SIGHASH_SINGLE with no matching output is refused`, () => {
			const idx = tx.txOut.length;
			expect(idx).lessThan(tx.txIn.length);
			for (const t of [
				SigHashType.Single,
				SigHashType.Single | SigHashType.AnyOneCanPay
			]) {
				expect(errorCode(() => taprootSigHash(tx, prevOuts, idx, t))).equal(
					ScriptErrorCode.InvalidSigHashSingleIndex
				);
			}
		});

		it(`vector ${n}: the annex changes the sighash`, () => {
			const plain = taprootSigHash(tx, prevOuts, 0, SigHashType.Default);
			const annexed = taprootSigHash(tx, prevOuts, 0, SigHashType.Default, {
				annex: Buffer.from([0x50])
			});
			expect(annexed.equals(plain)).equal(false);
		});
	});
});
