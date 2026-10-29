import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { KeyErrorCode, ecc } from '../../src/crypto/keys';
import { sha256 } from '../../src/encoding';
import { assetId } from '../../src/asset/commitment';
import { ZERO_PREV_ID } from '../../src/asset/predicates';
import { AssetType, type Asset, type Genesis } from '../../src/asset/types';
import {
	TapCommitment,
	TapCommitmentVersion
} from '../../src/commitment/tap-commitment';
import {
	anchorOutputKey,
	createMintingProofs,
	createTransitionProof,
	type AnchorBlock,
	type AnchorOutput
} from '../../src/proof/create';
import { ProofErrorCode } from '../../src/proof/errors';
import {
	appendProof,
	decodeFile,
	encodeFile,
	newFile
} from '../../src/proof/file';
import { metaHash, type MetaReveal } from '../../src/proof/meta';
import { decodeProof, encodeProof, type Proof } from '../../src/proof/proof';
import { txid, type BlockHeader, type MsgTx } from '../../src/proof/tx';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyFile, verifyProof } from '../../src/proof/verify';
import {
	inputKeySpendSigHash,
	newInputSet,
	virtualTx
} from '../../src/tapscript';

// Checks headers by their merkle root only; the default merkle verifier runs.
const ctx: VerifierContext = {
	headerVerifier: async () => undefined,
	groupVerifier: async () => undefined,
	chainLookup: {
		currentHeight: async () => 200,
		txBlockHeight: async () => 101,
		meanBlockTimestamp: async () => 1_700_000_000
	}
};

const priv = (b: number): Buffer => Buffer.alloc(32, b);
const pub = (d: Buffer): Buffer =>
	Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array);
const p2tr = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.from([0x51, 0x20]), key.subarray(1)]);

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
	code: string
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

const txIn = (hash: Buffer, index: number): MsgTx['txIn'][number] => ({
	prevOut: { hash, index },
	signatureScript: Buffer.alloc(0),
	witness: [],
	sequence: 0xffffffff
});

const filler: MsgTx = {
	version: 2,
	txIn: [txIn(Buffer.alloc(32, 0xee), 0)],
	txOut: [{ value: 1n, pkScript: Buffer.from([0x6a]) }],
	lockTime: 0
};

// A block of [filler, tx] whose header commits to both.
const blockWith = (tx: MsgTx, height: number): AnchorBlock => {
	const d = (b: Buffer): Buffer => sha256(sha256(b));
	const header: BlockHeader = {
		version: 0x20000000,
		prevBlock: Buffer.alloc(32, height),
		merkleRoot: d(Buffer.concat([txid(filler), txid(tx)])),
		timestamp: 1_700_000_000,
		bits: 0x207fffff,
		nonce: 0
	};
	return { header, height, transactions: [filler, tx], txIndex: 1 };
};

const genesisPoint = { hash: Buffer.alloc(32, 0x11), index: 1 };
const meta: MetaReveal = {
	type: 0,
	data: Buffer.from('ts-tap test asset'),
	universeCommitments: false,
	unknownOddTypes: []
};

const genesisAsset = (
	g: Genesis,
	amount: bigint,
	scriptKey: Buffer
): Asset => ({
	version: 0,
	genesis: g,
	amount,
	lockTime: 0n,
	relativeLockTime: 0n,
	prevWitnesses: [{ prevId: { ...ZERO_PREV_ID }, txWitness: [] }],
	scriptVersion: 0,
	scriptKey,
	unknownOddTypes: []
});

const normalGenesis: Genesis = {
	firstPrevOut: genesisPoint,
	tag: 'ts-tap-normal',
	metaHash: metaHash(meta),
	outputIndex: 0,
	type: AssetType.Normal
};
const collectibleGenesis: Genesis = {
	firstPrevOut: genesisPoint,
	tag: 'ts-tap-collectible',
	metaHash: Buffer.alloc(32),
	outputIndex: 0,
	type: AssetType.Collectible
};

const mintKey = priv(1);
const normal = genesisAsset(normalGenesis, 1000n, pub(mintKey));
const collectible = genesisAsset(collectibleGenesis, 1n, pub(priv(2)));

interface Mint {
	tx: MsgTx;
	outputs: AnchorOutput[];
	proofs: Proof[];
}

const mint = (): Mint => {
	const commitment = TapCommitment.fromAssets(TapCommitmentVersion.V2, [
		normal,
		collectible
	]);
	const outputs: AnchorOutput[] = [
		{ outputIndex: 0, internalKey: pub(priv(3)), commitment },
		{ outputIndex: 1, internalKey: pub(priv(4)) }
	];
	const tx: MsgTx = {
		version: 2,
		txIn: [txIn(genesisPoint.hash, genesisPoint.index)],
		txOut: [
			{ value: 1000n, pkScript: p2tr(anchorOutputKey(outputs[0])) },
			{ value: 50_000n, pkScript: p2tr(anchorOutputKey(outputs[1])) }
		],
		lockTime: 0
	};
	const proofs = createMintingProofs({
		block: blockWith(tx, 101),
		anchorTx: tx,
		outputs,
		outputIndex: 0,
		metaReveals: new Map([[assetId(normal).toString('hex'), meta]])
	});
	return { tx, outputs, proofs };
};

// A full-value transfer of the normal asset to a new script key, signed with
// the minting key, next to a BIP 86 change output.
const transfer = (m: Mint, sign: (sighash: Buffer) => Buffer): Proof => {
	const prev = m.proofs.find(
		(p) => p.asset.genesis.type === AssetType.Normal
	) as Proof;
	const prevId = {
		outPoint: { hash: txid(m.tx), index: 0 },
		id: assetId(prev.asset),
		scriptKey: prev.asset.scriptKey
	};
	const unsigned: Asset = {
		...prev.asset,
		scriptKey: pub(priv(5)),
		prevWitnesses: [{ prevId, txWitness: [] }]
	};
	const inputs = newInputSet([{ prevId, asset: prev.asset }]);
	const { tx: vtx } = virtualTx(unsigned, inputs);
	const sighash = inputKeySpendSigHash(vtx, prev.asset, unsigned, 0, 0);
	const newAsset: Asset = {
		...unsigned,
		prevWitnesses: [{ prevId, txWitness: [sign(sighash)] }]
	};

	const outputs: AnchorOutput[] = [
		{ outputIndex: 0, internalKey: pub(priv(4)) },
		{
			outputIndex: 1,
			internalKey: pub(priv(6)),
			commitment: TapCommitment.fromAssets(TapCommitmentVersion.V2, [newAsset])
		}
	];
	const tx: MsgTx = {
		version: 2,
		txIn: [txIn(txid(m.tx), 0), txIn(txid(m.tx), 1)],
		txOut: outputs.map((o) => ({
			value: 1000n,
			pkScript: p2tr(anchorOutputKey(o))
		})),
		lockTime: 0
	};
	return createTransitionProof({
		block: blockWith(tx, 102),
		anchorTx: tx,
		outputs,
		newAsset,
		outputIndex: 1,
		prevOut: prevId.outPoint
	});
};

const schnorr =
	(d: Buffer) =>
	(h: Buffer): Buffer =>
		Buffer.from(ecc.signSchnorr(h, d, Buffer.alloc(32)));

describe('proof creation', () => {
	it('minting proofs for a normal and a collectible asset pass verifyFile', async () => {
		const { proofs } = mint();
		expect(proofs).to.have.length(2);
		for (const p of proofs) {
			// Created proofs go through the existing codec unchanged.
			expect(encodeProof(decodeProof(encodeProof(p)))).to.deep.equal(
				encodeProof(p)
			);
			const f = decodeFile(encodeFile(newFile(0, [p])));
			const snap = await verifyFile(f, ctx);
			expect(snap.asset.amount).to.equal(p.asset.amount);
			expect(snap.outPoint.index).to.equal(0);
			expect(p.exclusionProofs.map((e) => e.outputIndex)).to.deep.equal([1]);
		}
		const n = proofs.find(
			(p) => p.asset.genesis.type === AssetType.Normal
		) as Proof;
		expect(n.metaReveal).to.deep.equal(meta);
	});

	it('a signed transition proof extends the minting file and verifies', async () => {
		const m = mint();
		const p = transfer(m, schnorr(mintKey));
		const prev = m.proofs.find(
			(x) => x.asset.genesis.type === AssetType.Normal
		) as Proof;
		const f = newFile(0, [prev]);
		appendProof(f, p);
		const snap = await verifyFile(decodeFile(encodeFile(f)), ctx);
		expect(snap.asset.scriptKey).to.deep.equal(pub(priv(5)));
		expect(snap.outPoint.hash).to.deep.equal(txid(p.anchorTx));
	});

	it('a transition signed by the wrong key is rejected by the VM', async () => {
		const m = mint();
		const p = transfer(m, schnorr(priv(9)));
		const prev = m.proofs.find(
			(x) => x.asset.genesis.type === AssetType.Normal
		) as Proof;
		const snap = await verifyProof(prev, undefined, ctx);
		await expectCodeAsync(
			verifyProof(p, snap, ctx),
			'ERR_VM_INVALID_TRANSFER_WITNESS'
		);
	});

	it('rejects outputs that do not match the anchor transaction', () => {
		const m = mint();
		const wrong: AnchorOutput[] = [
			{ ...m.outputs[0], internalKey: pub(priv(7)) },
			m.outputs[1]
		];
		expectCode(
			() =>
				createMintingProofs({
					block: blockWith(m.tx, 101),
					anchorTx: m.tx,
					outputs: wrong,
					outputIndex: 0
				}),
			ProofErrorCode.InvalidAnchorOutput
		);
		expectCode(
			() =>
				createMintingProofs({
					block: blockWith(m.tx, 101),
					anchorTx: m.tx,
					outputs: [m.outputs[0]],
					outputIndex: 0
				}),
			ProofErrorCode.InvalidAnchorOutput
		);
	});

	it('rejects a malformed anchor internal key with a stable code', () => {
		const m = mint();
		const cases: [Buffer, string][] = [
			[Buffer.alloc(33), KeyErrorCode.InvalidKey],
			[Buffer.alloc(32, 1), KeyErrorCode.InvalidKeyLength],
			[Buffer.alloc(0), KeyErrorCode.InvalidKeyLength]
		];
		for (const [internalKey, code] of cases) {
			expectCode(
				() =>
					createMintingProofs({
						block: blockWith(m.tx, 101),
						anchorTx: m.tx,
						outputs: [m.outputs[0], { ...m.outputs[1], internalKey }],
						outputIndex: 0
					}),
				code
			);
		}
	});

	it('a block header for another merkle root fails verification', async () => {
		const m = mint();
		const p = {
			...m.proofs[0],
			blockHeader: { ...m.proofs[0].blockHeader, merkleRoot: Buffer.alloc(32) }
		};
		await expectCodeAsync(
			verifyProof(p, undefined, ctx),
			ProofErrorCode.InvalidTxMerkleProof
		);
	});
});
