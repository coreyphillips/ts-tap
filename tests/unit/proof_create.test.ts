import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { KeyErrorCode, ecc } from '../../src/crypto/keys';
import { sha256 } from '../../src/encoding';
import { newAltLeaf } from '../../src/asset/alt-leaf';
import { assetId } from '../../src/asset/commitment';
import { ZERO_PREV_ID } from '../../src/asset/predicates';
import {
	collectSpenders,
	collectSTXO,
	makeSpentAsset
} from '../../src/asset/spender';
import {
	newSplitCommitment,
	rootLocatorProof
} from '../../src/commitment/split';
import { AssetType, type Asset, type Genesis } from '../../src/asset/types';
import {
	TapCommitment,
	TapCommitmentVersion
} from '../../src/commitment/tap-commitment';
import {
	preimageFromBranch,
	preimageFromLeaf,
	tapscriptPreimageTapHash,
	type TapscriptPreimage
} from '../../src/commitment/tapscript';
import type { TaprootProof } from '../../src/proof/taproot';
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
import {
	TransitionVersion,
	decodeProof,
	encodeProof,
	type Proof
} from '../../src/proof/proof';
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
const transfer = (
	m: Mint,
	sign: (sighash: Buffer) => Buffer,
	opts: {
		version?: number;
		stxoLeaves?: boolean;
		spenderLeaves?: boolean;
		/** Commits a leaf with a witness at the STXO leaf's key instead. */
		wrongStxoLeaf?: boolean;
		/** The tapscript sibling of the BIP 86 output, which it then commits to. */
		sibling?: TapscriptPreimage;
		exclusionProofs?: TaprootProof[];
	} = {}
): Proof => {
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

	const commitment = TapCommitment.fromAssets(TapCommitmentVersion.V2, [
		newAsset
	]);
	if (opts.wrongStxoLeaf) {
		const [stxo] = collectSTXO(newAsset);
		commitment.mergeAltLeaves([
			newAltLeaf(stxo.scriptKey, stxo.scriptVersion, [
				{ txWitness: [Buffer.from([0x01])] }
			])
		]);
	} else if (opts.stxoLeaves ?? true) {
		commitment.mergeAltLeaves(collectSTXO(newAsset));
	}
	if (opts.spenderLeaves) commitment.mergeAltLeaves(collectSpenders(newAsset));
	const outputs: AnchorOutput[] = [
		{
			outputIndex: 0,
			internalKey: pub(priv(4)),
			...(opts.sibling ? { tapscriptSibling: opts.sibling } : {})
		},
		{ outputIndex: 1, internalKey: pub(priv(6)), commitment }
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
		prevOut: prevId.outPoint,
		version: opts.version,
		...(opts.exclusionProofs ? { exclusionProofs: opts.exclusionProofs } : {})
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

// Applies tapd's activation rules to every proof.
const activeCtx: VerifierContext = { ...ctx, activationHeight: 1 };

interface Split {
	tx: MsgTx;
	outputs: AnchorOutput[];
	root: Asset;
	recipient: Asset;
	locator: ReturnType<typeof rootLocatorProof>;
}

// Sends 300 of the minted 1000 to output 1 and keeps 700 as change in output
// 0, next to a BIP 86 output 2. The change output commits to the STXO leaves
// and, optionally, the spender leaves of the root.
const split = (m: Mint, spenderLeaves: boolean): Split => {
	const prev = m.proofs.find(
		(p) => p.asset.genesis.type === AssetType.Normal
	) as Proof;
	const outPoint = { hash: txid(m.tx), index: 0 };
	const sc = newSplitCommitment(
		[{ asset: prev.asset, outPoint }],
		{
			outputIndex: 0,
			assetId: assetId(prev.asset),
			scriptKey: pub(priv(7)),
			amount: 700n
		},
		[
			{
				outputIndex: 1,
				assetId: assetId(prev.asset),
				scriptKey: pub(priv(8)),
				amount: 300n
			}
		]
	);
	const prevId = sc.rootAsset.prevWitnesses[0].prevId as NonNullable<
		Asset['prevWitnesses'][number]['prevId']
	>;
	const inputs = newInputSet([{ prevId, asset: prev.asset }]);
	const { tx: vtx } = virtualTx(sc.rootAsset, inputs);
	const sighash = inputKeySpendSigHash(vtx, prev.asset, sc.rootAsset, 0, 0);
	const root: Asset = {
		...sc.rootAsset,
		prevWitnesses: [{ prevId, txWitness: [schnorr(mintKey)(sighash)] }]
	};
	const splitAsset = [...sc.splitAssets.values()].find(
		(s) => s.outputIndex === 1
	)?.asset as Asset;
	const recipient: Asset = {
		...splitAsset,
		prevWitnesses: [
			{
				...splitAsset.prevWitnesses[0],
				splitCommitment: {
					proof: splitAsset.prevWitnesses[0].splitCommitment!.proof,
					rootAsset: root
				}
			}
		]
	};

	const change = TapCommitment.fromAssets(TapCommitmentVersion.V2, [root]);
	change.mergeAltLeaves(collectSTXO(root));
	if (spenderLeaves) change.mergeAltLeaves(collectSpenders(root));
	const outputs: AnchorOutput[] = [
		{ outputIndex: 0, internalKey: pub(priv(10)), commitment: change },
		{
			outputIndex: 1,
			internalKey: pub(priv(11)),
			commitment: TapCommitment.fromAssets(TapCommitmentVersion.V2, [
				{
					...recipient,
					prevWitnesses: [{ prevId: { ...ZERO_PREV_ID }, txWitness: [] }]
				}
			])
		},
		{ outputIndex: 2, internalKey: pub(priv(12)) }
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
	return { tx, outputs, root, recipient, locator: rootLocatorProof(sc, 0) };
};

const normalProof = (m: Mint): Proof =>
	m.proofs.find((p) => p.asset.genesis.type === AssetType.Normal) as Proof;

describe('V1 transition proofs', () => {
	it('a full-value transfer is V1 by default and passes the activation rules', async () => {
		const m = mint();
		const p = transfer(m, schnorr(mintKey), { spenderLeaves: true });
		expect(p.version).to.equal(TransitionVersion.V1);
		expect(p.inclusionProof.commitmentProof?.spenderProofs.size).to.equal(1);
		const stxos = p.inclusionProof.commitmentProof?.stxoProofs;
		expect([...(stxos?.keys() ?? [])]).to.deep.equal(
			collectSTXO(p.asset).map((a) => a.scriptKey.toString('hex'))
		);
		const f = newFile(0, [normalProof(m)]);
		appendProof(f, p);
		const snap = await verifyFile(decodeFile(encodeFile(f)), activeCtx);
		expect(snap.asset.scriptKey).to.deep.equal(pub(priv(5)));
	});

	it('a V0 transfer verifies without activation but not with it', async () => {
		const m = mint();
		const p = transfer(m, schnorr(mintKey), {
			version: TransitionVersion.V0,
			stxoLeaves: false
		});
		expect(p.version).to.equal(TransitionVersion.V0);
		expect(p.inclusionProof.commitmentProof?.stxoProofs.size).to.equal(0);
		const f = newFile(0, [normalProof(m)]);
		appendProof(f, p);
		await verifyFile(decodeFile(encodeFile(f)), ctx);
		await expectCodeAsync(
			verifyFile(decodeFile(encodeFile(f)), activeCtx),
			ProofErrorCode.TransitionV1Required
		);
	});

	it('custom exclusion proofs can describe an output the default ones cannot', async () => {
		const m = mint();
		const [a, b] = [Buffer.from([0x51]), Buffer.from([0x52])].map((s) =>
			preimageFromLeaf(s)
		);
		const sibling = preimageFromBranch(
			tapscriptPreimageTapHash(a),
			tapscriptPreimageTapHash(b)
		);
		expectCode(
			() => transfer(m, schnorr(mintKey), { sibling }),
			ProofErrorCode.UnsupportedTapscriptSibling
		);
		const p = transfer(m, schnorr(mintKey), {
			sibling,
			spenderLeaves: true,
			exclusionProofs: [
				{
					outputIndex: 0,
					internalKey: pub(priv(4)),
					tapscriptProof: {
						tapPreimage1: a,
						tapPreimage2: b,
						bip86: false,
						unknownOddTypes: []
					},
					unknownOddTypes: []
				}
			]
		});
		const f = newFile(0, [normalProof(m)]);
		appendProof(f, p);
		await verifyFile(decodeFile(encodeFile(f)), activeCtx);
	});

	it('a V1 transfer whose output lacks the STXO leaves fails with a stable code', () => {
		const m = mint();
		expectCode(
			() => transfer(m, schnorr(mintKey), { stxoLeaves: false }),
			ProofErrorCode.StxoLeafNotCommitted
		);
	});

	it('a V1 transfer whose output commits another leaf at the STXO key fails with a stable code', () => {
		const m = mint();
		expectCode(
			() => transfer(m, schnorr(mintKey), { wrongStxoLeaf: true }),
			ProofErrorCode.StxoLeafMismatch
		);
	});

	for (const spenderLeaves of [false, true]) {
		it(`a split with change verifies under activation (spender leaves: ${spenderLeaves})`, async () => {
			const m = mint();
			const s = split(m, spenderLeaves);
			const base = {
				block: blockWith(s.tx, 102),
				anchorTx: s.tx,
				outputs: s.outputs,
				prevOut: { hash: txid(m.tx), index: 0 },
				rootLocatorProof: s.locator
			};
			const changeProof = createTransitionProof({
				...base,
				newAsset: s.root,
				outputIndex: 0
			});
			const sendProof = createTransitionProof({
				...base,
				newAsset: s.recipient,
				outputIndex: 1,
				rootOutputIndex: 0
			});

			// Outputs holding assets come before the BIP 86 output.
			expect(
				changeProof.exclusionProofs.map((e) => e.outputIndex)
			).to.deep.equal([1, 2]);
			const leaves = spenderLeaves ? 1 : 0;
			expect(
				changeProof.inclusionProof.commitmentProof?.spenderProofs.size
			).to.equal(leaves);
			expect(
				sendProof.splitRootProof?.commitmentProof?.stxoProofs.size
			).to.equal(1);
			expect(
				sendProof.splitRootProof?.commitmentProof?.spenderProofs.size
			).to.equal(leaves);
			expect(
				sendProof.inclusionProof.commitmentProof?.stxoProofs.size
			).to.equal(1);

			const verifyCtx = spenderLeaves ? activeCtx : ctx;
			for (const [p, amount] of [
				[changeProof, 700n],
				[sendProof, 300n]
			] as const) {
				const f = newFile(0, [normalProof(m)]);
				appendProof(f, p);
				const snap = await verifyFile(decodeFile(encodeFile(f)), verifyCtx);
				expect(snap.asset.amount).to.equal(amount);
			}
		});
	}

	it('a split without spender leaves fails the activation rules', async () => {
		const m = mint();
		const s = split(m, false);
		const p = createTransitionProof({
			block: blockWith(s.tx, 102),
			anchorTx: s.tx,
			outputs: s.outputs,
			prevOut: { hash: txid(m.tx), index: 0 },
			rootLocatorProof: s.locator,
			newAsset: s.root,
			outputIndex: 0
		});
		const f = newFile(0, [normalProof(m)]);
		appendProof(f, p);
		await expectCodeAsync(
			verifyFile(decodeFile(encodeFile(f)), activeCtx),
			ProofErrorCode.MissingSpenderProofs
		);
	});

	it('a split needs the root locator proof', () => {
		const m = mint();
		const s = split(m, true);
		expectCode(
			() =>
				createTransitionProof({
					block: blockWith(s.tx, 102),
					anchorTx: s.tx,
					outputs: s.outputs,
					prevOut: { hash: txid(m.tx), index: 0 },
					newAsset: s.recipient,
					outputIndex: 1,
					rootOutputIndex: 0
				}),
			ProofErrorCode.MissingRootLocatorProof
		);
	});

	it('an STXO leaf committed outside the root output is rejected', () => {
		const m = mint();
		const s = split(m, true);
		const recipientOut = s.outputs[1].commitment as TapCommitment;
		recipientOut.mergeAltLeaves([makeSpentAsset(s.root.prevWitnesses[0])]);
		const outputs = s.outputs.map((o) =>
			o.outputIndex === 1 ? { ...o, commitment: recipientOut } : o
		);
		const tx: MsgTx = {
			...s.tx,
			txOut: outputs.map((o) => ({
				value: 1000n,
				pkScript: p2tr(anchorOutputKey(o))
			}))
		};
		expectCode(
			() =>
				createTransitionProof({
					block: blockWith(tx, 102),
					anchorTx: tx,
					outputs,
					prevOut: { hash: txid(m.tx), index: 0 },
					rootLocatorProof: s.locator,
					newAsset: s.root,
					outputIndex: 0
				}),
			ProofErrorCode.InvalidAnchorOutput
		);
	});
});
