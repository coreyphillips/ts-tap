import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { TapHrp } from '../../src/address';
import { NUMS_KEY } from '../../src/asset/burn';
import { ecc } from '../../src/crypto/keys';
import { isBurn } from '../../src/asset/predicates';
import { AssetType } from '../../src/asset/types';
import {
	encodeTapscriptPreimage,
	preimageFromLeaf
} from '../../src/commitment/tapscript';
import {
	appendProof,
	decodeFile,
	encodeFile,
	fileLastProof,
	type File
} from '../../src/proof/file';
import type { Proof } from '../../src/proof/proof';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyFile } from '../../src/proof/verify';
import { bip86ScriptKey } from '../../src/tapgarden';
import {
	addOutput,
	bip32DerivationFromKeyDesc,
	decodePacket,
	encodePacket,
	fromProofs,
	hdCoinType,
	VOutputType,
	VPacketVersion,
	type VPacket
} from '../../src/tappsbt';
import {
	TapsendErrorCode,
	anchorOutPointKey,
	assertInputAnchorsEqual,
	assertInputsUnique,
	assertOutputAltLeavesValid,
	assertOutputAnchorsEqual,
	createAnchorTx,
	createOutputCommitments,
	createProofSuffix,
	prepareAnchoringTemplate,
	prepareBurnPacket,
	prepareOutputAssets,
	signVirtualTransaction,
	updateTaprootOutputKeys,
	validateAnchorInputs,
	validateAnchorOutputs,
	validateCommitmentKeysUnique,
	validateSplitRootLocators,
	validateVPacketVersions,
	type OutputCommitmentOptions
} from '../../src/tapsend';
import { VmErrorCode } from '../../src/vm/errors';
import { TestKeys, newEnv, type Env } from './tapgarden_fixtures';

const HRP = TapHrp.regtest;
const FAMILY = 212;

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

const ctxOf = (env: Env, activationHeight?: number): VerifierContext => ({
	headerVerifier: (h, height) => env.chain.verifyHeader(h, height),
	groupVerifier: async () => undefined,
	chainLookup: env.chain,
	...(activationHeight !== undefined ? { activationHeight } : {})
});

interface Minted {
	file: File;
	proof: Proof;
}

const mint = async (env: Env, amount = 1_000n): Promise<Minted> => {
	await env.minter.queue({
		name: 'beignet-bucks',
		type: AssetType.Normal,
		amount
	});
	const res = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(res.batchId);
	const [owned] = await env.minter.listAssets();
	const file = decodeFile(
		await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		)
	);
	return { file, proof: fileLastProof(file) };
};

/** The TestKeys locator whose BIP 86 script key is `scriptKey`. */
const locatorOf = (keys: TestKeys, scriptKey: Buffer): number => {
	for (let i = 0; i < 50; i++) {
		const pub = keyAt(keys, i);
		if (bip86ScriptKey(pub).equals(scriptKey)) return i;
	}
	throw new Error('script key not found');
};

const keyAt = (keys: TestKeys, index: number): Buffer =>
	Buffer.from(
		ecc.pointFromScalar(
			keys.priv({ family: FAMILY, index }),
			true
		) as Uint8Array
	);

let nextIndex = 100;
const freshKey = (
	keys: TestKeys
): { pubKey: Buffer; family: number; index: number } => {
	const index = nextIndex++;
	return { pubKey: keyAt(keys, index), family: FAMILY, index };
};

/** A packet spending `m`, signable by `keys`. */
const packetFrom = (env: Env, m: Minted, version: number): VPacket => {
	const pkt = fromProofs([m.proof], HRP, version);
	const index = locatorOf(env.keys, m.proof.asset.scriptKey);
	const [d, tr] = bip32DerivationFromKeyDesc(
		{ pubKey: keyAt(env.keys, index), family: FAMILY, index },
		hdCoinType(HRP)
	);
	pkt.inputs[0].bip32Derivation = [d];
	pkt.inputs[0].taprootBip32Derivation = [tr];
	return pkt;
};

const recipientKey = (env: Env): Buffer =>
	bip86ScriptKey(freshKey(env.keys).pubKey);

const roundTrip = (pkt: VPacket): void => {
	const enc = encodePacket(pkt);
	expect(encodePacket(decodePacket(enc)).equals(enc)).to.equal(true);
};

interface Sent {
	proofs: Proof[];
	pkt: VPacket;
}

/** Signs, commits, anchors, confirms and proves every output of `pkt`. */
const send = async (
	env: Env,
	pkt: VPacket,
	opts: OutputCommitmentOptions
): Promise<Sent> => {
	await signVirtualTransaction(pkt, env.keys);
	roundTrip(pkt);
	const commitments = createOutputCommitments([pkt], opts);
	validateSplitRootLocators([pkt]);
	const tpl = prepareAnchoringTemplate([pkt]);
	updateTaprootOutputKeys(tpl, pkt, commitments);
	validateAnchorOutputs(tpl, [pkt]);
	validateAnchorInputs(tpl, [pkt]);
	const tx = {
		...tpl.tx,
		txIn: tpl.tx.txIn.map((i) => ({ ...i, witness: [Buffer.alloc(64, 1)] }))
	};
	await env.wallet.broadcast(tx);
	const block = await env.chain.waitForConfirmation(tx);
	const proofs = pkt.outputs.map((_, outIndex) =>
		createProofSuffix({
			finalTx: tx,
			template: tpl,
			block,
			vPkt: pkt,
			outputCommitments: commitments,
			outIndex,
			noSTXOProofs: opts.noSTXOProofs
		})
	);
	return { proofs, pkt };
};

const verifyAppended = async (
	env: Env,
	m: Minted,
	p: Proof,
	activationHeight?: number
): Promise<void> => {
	const f = decodeFile(encodeFile(m.file));
	appendProof(f, p);
	const snap = await verifyFile(f, ctxOf(env, activationHeight));
	expect(snap.asset.amount).to.equal(p.asset.amount);
};

const modes = [
	{
		name: 'V0 without activation',
		version: VPacketVersion.V0,
		opts: { noSTXOProofs: true }
	},
	{
		name: 'V1 with activation',
		version: VPacketVersion.V1,
		opts: { spenderLeaves: true },
		activationHeight: 1
	}
];

describe('tapsend transfers', function () {
	this.timeout(20_000);

	for (const mode of modes) {
		describe(mode.name, () => {
			it('an interactive full-value send', async () => {
				const env = newEnv();
				const m = await mint(env);
				const pkt = packetFrom(env, m, mode.version);
				addOutput(
					pkt,
					1_000n,
					{ pubKey: recipientKey(env) },
					0,
					freshKey(env.keys),
					0
				);
				prepareOutputAssets(pkt);
				roundTrip(pkt);
				const { proofs } = await send(env, pkt, mode.opts);
				await verifyAppended(env, m, proofs[0], mode.activationHeight);
			});

			it('a full-value send to an address, with a tombstone', async () => {
				const env = newEnv();
				const m = await mint(env);
				const pkt = packetFrom(env, m, mode.version);
				addOutput(pkt, 0n, { pubKey: NUMS_KEY }, 0, freshKey(env.keys), 0);
				pkt.outputs[0].type = VOutputType.SplitRoot;
				pkt.outputs[0].interactive = false;
				addOutput(
					pkt,
					1_000n,
					{ pubKey: recipientKey(env) },
					1,
					freshKey(env.keys),
					0
				);
				pkt.outputs[1].interactive = false;
				prepareOutputAssets(pkt);
				const { proofs } = await send(env, pkt, mode.opts);
				for (const p of proofs) {
					await verifyAppended(env, m, p, mode.activationHeight);
				}
				expect(proofs[0].asset.amount).to.equal(0n);
			});

			it('a partial send with change', async () => {
				const env = newEnv();
				const m = await mint(env);
				const pkt = packetFrom(env, m, mode.version);
				addOutput(
					pkt,
					600n,
					{ pubKey: recipientKey(env) },
					0,
					freshKey(env.keys),
					0
				);
				pkt.outputs[0].type = VOutputType.SplitRoot;
				addOutput(
					pkt,
					400n,
					{ pubKey: recipientKey(env) },
					1,
					freshKey(env.keys),
					0
				);
				prepareOutputAssets(pkt);
				const { proofs } = await send(env, pkt, mode.opts);
				expect(proofs.map((p) => p.asset.amount)).to.deep.equal([600n, 400n]);
				for (const p of proofs) {
					await verifyAppended(env, m, p, mode.activationHeight);
				}
			});

			it('a burn, whose output isBurn recognizes', async () => {
				const env = newEnv();
				const m = await mint(env);
				const pkt = packetFrom(env, m, mode.version);
				addOutput(
					pkt,
					1_000n,
					{ pubKey: recipientKey(env) },
					0,
					freshKey(env.keys),
					0
				);
				prepareBurnPacket(pkt);
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				expect(isBurn(pkt.outputs[0].asset!)).to.equal(true);
				const { proofs } = await send(env, pkt, mode.opts);
				expect(isBurn(proofs[0].asset)).to.equal(true);
				await verifyAppended(env, m, proofs[0], mode.activationHeight);
			});
		});
	}

	it('a V0 proof without STXO proofs fails the activation rules', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V0);
		addOutput(
			pkt,
			1_000n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		prepareOutputAssets(pkt);
		const { proofs } = await send(env, pkt, { noSTXOProofs: true });
		let failed = false;
		try {
			await verifyAppended(env, m, proofs[0], 1);
		} catch {
			failed = true;
		}
		expect(failed).to.equal(true);
	});

	it('spender leaves are committed with WithSpenderLeaves', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		addOutput(
			pkt,
			1_000n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		prepareOutputAssets(pkt);
		const { proofs } = await send(env, pkt, { spenderLeaves: true });
		expect(pkt.outputs[0].altLeaves).to.have.length(2);
		expect(
			proofs[0].inclusionProof.commitmentProof?.spenderProofs.size
		).to.equal(1);
		await verifyAppended(env, m, proofs[0], 1);
	});

	it('a partial send with change whose root is time-locked', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		addOutput(
			pkt,
			600n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		pkt.outputs[0].type = VOutputType.SplitRoot;
		addOutput(
			pkt,
			400n,
			{ pubKey: recipientKey(env) },
			1,
			freshKey(env.keys),
			0
		);
		for (const vOut of pkt.outputs) vOut.lockTime = 100n;
		prepareOutputAssets(pkt);
		const { proofs } = await send(env, pkt, { spenderLeaves: true });
		for (const p of proofs) {
			expect(p.asset.lockTime).to.equal(100n);
			await verifyAppended(env, m, p, 1);
		}
	});

	it('a bad witness is rejected by the VM before anything is committed', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		addOutput(
			pkt,
			1_000n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		prepareOutputAssets(pkt);
		const wrong = new TestKeys(Buffer.alloc(32, 9));
		const signer = {
			signVirtualTx: (req: Parameters<TestKeys['signVirtualTx']>[0]) =>
				wrong.signVirtualTx({
					...req,
					key: { ...req.key, pubKey: keyAt(wrong, req.key.locator.index) }
				})
		};
		try {
			await signVirtualTransaction(pkt, signer);
			expect.fail('expected a VM error');
		} catch (e) {
			expect((e as TapError).code).to.equal(VmErrorCode.InvalidTransferWitness);
		}
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		expect(pkt.outputs[0].asset!.prevWitnesses[0].txWitness).to.have.length(0);
	});

	describe('checks reject with stable codes', () => {
		const prepared = async (): Promise<{
			env: Env;
			m: Minted;
			pkt: VPacket;
		}> => {
			const env = newEnv();
			const m = await mint(env);
			const pkt = packetFrom(env, m, VPacketVersion.V1);
			addOutput(
				pkt,
				1_000n,
				{ pubKey: recipientKey(env) },
				0,
				freshKey(env.keys),
				0
			);
			prepareOutputAssets(pkt);
			return { env, m, pkt };
		};
		const clone = (p: VPacket): VPacket => decodePacket(encodePacket(p));

		it('AssertInputsUnique', async () => {
			const { pkt } = await prepared();
			expectCode(
				() => assertInputsUnique([pkt, clone(pkt)]),
				TapsendErrorCode.DuplicateInput
			);
		});

		it('AssertInputAnchorsEqual', async () => {
			const { pkt } = await prepared();
			const other = clone(pkt);
			other.inputs[0].anchor.value += 1n;
			expectCode(
				() => assertInputAnchorsEqual([pkt, other]),
				TapsendErrorCode.InvalidAnchorInputInfo
			);
		});

		it('AssertOutputAnchorsEqual', async () => {
			const { env, pkt } = await prepared();
			const other = clone(pkt);
			other.outputs[0].anchorOutputInternalKey = freshKey(env.keys).pubKey;
			expectCode(
				() => assertOutputAnchorsEqual([pkt, other]),
				TapsendErrorCode.InvalidAnchorOutputInfo
			);
		});

		it('AssertOutputAltLeavesValid', async () => {
			const { pkt } = await prepared();
			createOutputCommitments([pkt]);
			const other = clone(pkt);
			expectCode(
				() => assertOutputAltLeavesValid([pkt, other]),
				TapsendErrorCode.InvalidAltLeaves
			);
		});

		it('ValidateCommitmentKeysUnique', async () => {
			const { pkt } = await prepared();
			const other = clone(pkt);
			expectCode(
				() => validateCommitmentKeysUnique([pkt, other]),
				TapsendErrorCode.DuplicateScriptKeys
			);
		});

		it('ValidateVPacketVersions', async () => {
			const { pkt } = await prepared();
			const other = clone(pkt);
			other.version = VPacketVersion.V0;
			expectCode(
				() => validateVPacketVersions([]),
				TapsendErrorCode.InvalidVPacketVersions
			);
			expectCode(
				() => validateVPacketVersions([pkt, other]),
				TapsendErrorCode.InvalidVPacketVersions
			);
		});

		it('CreateAnchorTx and UpdateTaprootOutputKeys', async () => {
			const { pkt } = await prepared();
			const empty = clone(pkt);
			empty.outputs = [];
			expectCode(
				() => createAnchorTx([empty]),
				TapsendErrorCode.InvalidOutputIndexes
			);
			const tpl = prepareAnchoringTemplate([pkt]);
			expectCode(
				() => updateTaprootOutputKeys(tpl, pkt, new Map()),
				TapsendErrorCode.MissingTapCommitment
			);
		});

		it('ValidateAnchorOutputs', async () => {
			const { env, pkt } = await prepared();
			const tpl = prepareAnchoringTemplate([pkt]);
			expectCode(
				() => validateAnchorOutputs(tpl, [pkt]),
				TapsendErrorCode.AssetNotSigned
			);
			await signVirtualTransaction(pkt, env.keys);
			const commitments = createOutputCommitments([pkt]);
			expectCode(
				() => validateAnchorOutputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorOutputScript
			);
			updateTaprootOutputKeys(tpl, pkt, commitments);
			validateAnchorOutputs(tpl, [pkt]);
			const sibling = tpl.outputs[0].tapscriptSibling;
			tpl.outputs[0].tapscriptSibling = preimageFromLeaf(Buffer.from([0x51]));
			expectCode(
				() => validateAnchorOutputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorOutputScript
			);
			tpl.outputs[0].tapscriptSibling = sibling;
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			pkt.outputs[0].asset!.amount = 1_001n;
			expectCode(
				() => validateAnchorOutputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorOutputScript
			);
		});

		it('ValidateAnchorInputs', async () => {
			const { pkt } = await prepared();
			const tpl = prepareAnchoringTemplate([pkt]);
			validateAnchorInputs(tpl, [pkt]);

			// A BTC fee input carries no asset commitment and is not checked.
			const feeIn = { hash: Buffer.alloc(32, 7), index: 0 };
			tpl.tx.txIn.push({
				prevOut: feeIn,
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0
			});
			tpl.inputs.push({
				prevOut: feeIn,
				anchor: { ...pkt.inputs[0].anchor, internalKey: undefined }
			});
			validateAnchorInputs(tpl, [pkt]);

			expectCode(
				() => validateAnchorInputs({ ...tpl, inputs: [] }, [pkt]),
				TapsendErrorCode.InvalidAnchorInputInfo
			);
			// Input metadata without a transaction input that spends it.
			expectCode(
				() =>
					validateAnchorInputs(
						{ ...tpl, tx: { ...tpl.tx, txIn: tpl.tx.txIn.slice(1) } },
						[pkt]
					),
				TapsendErrorCode.InvalidAnchorInputInfo
			);

			const anchor = tpl.inputs[0].anchor;
			tpl.inputs[0].anchor = {
				...anchor,
				tapscriptSibling: Buffer.from([0x05, 0x01])
			};
			expectCode(
				() => validateAnchorInputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorInputInfo
			);

			// A valid sibling the anchor script does not commit to.
			tpl.inputs[0].anchor = {
				...anchor,
				tapscriptSibling: encodeTapscriptPreimage(
					preimageFromLeaf(Buffer.from([0x51]))
				)
			};
			expectCode(
				() => validateAnchorInputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorInputScript
			);
		});

		it('ValidateAnchorInputs rejects a spend that leaves out an asset in the anchor', async () => {
			const env = newEnv();
			await env.minter.queue({
				name: 'active',
				type: AssetType.Normal,
				amount: 1_000n
			});
			await env.minter.queue({
				name: 'passive',
				type: AssetType.Normal,
				amount: 777n
			});
			const res = await env.minter.finalize({ feeRate: 1 });
			await env.minter.waitForConfirmation(res.batchId);
			const proofs = await Promise.all(
				(await env.minter.listAssets()).map(async (a) =>
					fileLastProof(
						decodeFile(
							await env.minter.exportProof(
								Buffer.from(a.assetId, 'hex'),
								Buffer.from(a.scriptKey, 'hex')
							)
						)
					)
				)
			);
			const active = proofs.find((p) => p.asset.amount === 1_000n);
			const passive = proofs.find((p) => p.asset.amount === 777n);
			if (!active || !passive) throw new Error('mint missing an asset');

			const pkt = packetFrom(
				env,
				{ file: { version: 0, proofs: [] }, proof: active },
				VPacketVersion.V1
			);
			addOutput(
				pkt,
				1_000n,
				{ pubKey: recipientKey(env) },
				0,
				freshKey(env.keys),
				0
			);
			prepareOutputAssets(pkt);
			const tpl = prepareAnchoringTemplate([pkt]);
			expectCode(
				() => validateAnchorInputs(tpl, [pkt]),
				TapsendErrorCode.InvalidAnchorInputScript
			);
			const k = anchorOutPointKey(pkt.inputs[0].prevId.outPoint);
			validateAnchorInputs(tpl, [pkt], new Map([[k, [passive.asset]]]));
		});

		it('PrepareOutputAssets', async () => {
			const env = newEnv();
			const m = await mint(env);
			const pkt = packetFrom(env, m, VPacketVersion.V1);
			addOutput(
				pkt,
				999n,
				{ pubKey: recipientKey(env) },
				0,
				freshKey(env.keys),
				0
			);
			expectCode(
				() => prepareOutputAssets(pkt),
				TapsendErrorCode.InvalidSplitAmounts
			);
			pkt.outputs[0].amount = 0n;
			expectCode(() => prepareOutputAssets(pkt), TapsendErrorCode.ZeroAmount);
			pkt.outputs[0] = {
				...pkt.outputs[0],
				amount: 1_000n,
				scriptKey: { pubKey: NUMS_KEY }
			};
			expectCode(
				() => prepareOutputAssets(pkt),
				TapsendErrorCode.InvalidScriptKey
			);
		});
	});
});
