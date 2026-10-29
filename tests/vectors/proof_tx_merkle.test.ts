import { expect } from 'chai';
import {
	blockHash,
	decodeBlock,
	decodeTx,
	encodeBlockHeader,
	encodeTx,
	type MsgBlock
} from '../../src/proof/tx';
import {
	decodeTxMerkleProof,
	encodeTxMerkleProof,
	newTxMerkleProof,
	txMerkleProofTxIndex,
	verifyTxMerkleProof
} from '../../src/proof/merkle';
import { readTestdata } from '../helpers';

// chaincfg.MainNetParams.GenesisBlock, serialized.
const MAINNET_GENESIS_BLOCK =
	'0100000000000000000000000000000000000000000000000000000000000000000000' +
	'003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a29ab' +
	'5f49ffff001d1dac2b7c01010000000100000000000000000000000000000000000000' +
	'00000000000000000000000000ffffffff4d04ffff001d0104455468652054696d6573' +
	'2030332f4a616e2f32303039204368616e63656c6c6f72206f6e206272696e6b206f66' +
	'207365636f6e64206261696c6f757420666f722062616e6b73ffffffff0100f2052a01' +
	'000000434104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f' +
	'61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5f' +
	'ac00000000';

const BLOCK_FILES = ['odd-block.hex', '12-tx-block.hex', '70-tx-block.hex'];

const loadBlock = (name: string): MsgBlock =>
	decodeBlock(Buffer.from(readTestdata(name).trim(), 'hex'));

describe('transaction merkle proofs', () => {
	it('decodes the mainnet genesis block', () => {
		const block = decodeBlock(Buffer.from(MAINNET_GENESIS_BLOCK, 'hex'));
		expect(
			Buffer.from(blockHash(block.header)).reverse().toString('hex')
		).to.equal(
			'000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f'
		);
	});

	const blocks: [string, () => MsgBlock][] = [
		[
			'mainnet genesis',
			(): MsgBlock => decodeBlock(Buffer.from(MAINNET_GENESIS_BLOCK, 'hex'))
		],
		...BLOCK_FILES.map((f): [string, () => MsgBlock] => [
			f,
			(): MsgBlock => loadBlock(f)
		])
	];

	for (const [name, load] of blocks) {
		it(`proves every transaction in ${name}`, () => {
			const block = load();
			expect(block.transactions.length).to.be.greaterThan(0);
			block.transactions.forEach((tx, i) => {
				const proof = newTxMerkleProof(block.transactions, i);
				expect(
					verifyTxMerkleProof(proof, tx, block.header.merkleRoot),
					`tx ${i}`
				).to.be.true;
				expect(txMerkleProofTxIndex(proof)).to.equal(i);

				const decoded = decodeTxMerkleProof(encodeTxMerkleProof(proof));
				expect(decoded).to.deep.equal(proof);
				expect(verifyTxMerkleProof(decoded, tx, block.header.merkleRoot)).to.be
					.true;
			});
		});

		it(`re-encodes every transaction and the header of ${name}`, () => {
			const block = load();
			for (const tx of block.transactions) {
				const raw = encodeTx(tx);
				expect(encodeTx(decodeTx(raw)).equals(raw)).to.be.true;
			}
			expect(encodeBlockHeader(block.header)).to.have.length(80);
		});
	}

	it('rejects a proof whose node was changed', () => {
		const block = loadBlock('12-tx-block.hex');
		const proof = newTxMerkleProof(block.transactions, 3);
		proof.nodes[1] = Buffer.from(proof.nodes[1]);
		proof.nodes[1][0] ^= 1;
		expect(
			verifyTxMerkleProof(proof, block.transactions[3], block.header.merkleRoot)
		).to.be.false;
	});
});
