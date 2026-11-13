import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import {
	AddressVersion,
	TapHrp,
	addressPkScript,
	newAddress,
	type TapAddress
} from '../../src/address';
import {
	TapCommitment,
	TapCommitmentVersion,
	trimSplitWitnesses
} from '../../src/commitment/tap-commitment';
import { taprootOutputKey } from '../../src/proof/taproot';
import { tapLeafHash } from '../../src/tapscript/sighash';
import { NUMS_KEY } from '../../src/asset/burn';
import { ecc } from '../../src/crypto/keys';
import { isBurn } from '../../src/asset/predicates';
import { AssetType, type Asset } from '../../src/asset/types';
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
import { encodeProof, type Proof } from '../../src/proof/proof';
import { toPsbtKeyDescriptor, type AssetSigner } from '../../src/keychain';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyFile } from '../../src/proof/verify';
import { bip86ScriptKey } from '../../src/tapgarden';
import {
	addOutput,
	bip32DerivationFromKeyDesc,
	decodePacket,
	encodePacket,
	fromAddresses,
	fromProofs,
	hdCoinType,
	setAnchorInternalKey,
	VOutputType,
	VPacketVersion,
	type KeyDescriptor as PsbtKeyDescriptor,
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
	createPassiveAssets,
	createPassivePacket,
	createProofSuffix,
	createProofSuffixCustom,
	createTaprootSignature,
	commitmentVersion,
	defaultExclusionProofs,
	determinePassiveAssetAnchorOutput,
	hasSplitCommitment,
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
	splitRootOutput,
	type ExclusionProofCreator,
	type OutputCommitmentOptions
} from '../../src/tapsend';
import { VmErrorCode } from '../../src/vm/errors';
import { TestKeys, newEnv, type Env } from './tapgarden_fixtures';

const HRP = TapHrp.regtest;
const FAMILY = 212;

/** Every TapsendErrorCode a test has triggered. */
const seenCodes = new Set<string>();

const checkCode = (e: unknown, code: string): void => {
	expect(isTapError(e), String(e)).to.equal(true);
	expect((e as TapError).code).to.equal(code);
	seenCodes.add(code);
};

const expectCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (e) {
		checkCode(e, code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const expectCodeAsync = async (
	fn: () => Promise<unknown>,
	code: string
): Promise<void> => {
	try {
		await fn();
	} catch (e) {
		checkCode(e, code);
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

/** The locator of every BIP 86 script key `recipientKey` handed out. */
const ownedScriptKeys = new Map<string, number>();

/** Sets the derivation of input `i` to the key behind its BIP 86 script key. */
const deriveInput = (env: Env, pkt: VPacket, i: number): void => {
	const sk = pkt.inputs[i].prevId.scriptKey;
	const index =
		ownedScriptKeys.get(sk.subarray(1).toString('hex')) ??
		locatorOf(env.keys, sk);
	const [d, tr] = bip32DerivationFromKeyDesc(
		{ pubKey: keyAt(env.keys, index), family: FAMILY, index },
		hdCoinType(HRP)
	);
	pkt.inputs[i].bip32Derivation = [d];
	pkt.inputs[i].taprootBip32Derivation = [tr];
};

/** A packet spending `m`, signable by `keys`. */
const packetFrom = (env: Env, m: Minted, version: number): VPacket => {
	const pkt = fromProofs([m.proof], HRP, version);
	deriveInput(env, pkt, 0);
	return pkt;
};

const recipientKey = (env: Env): Buffer => {
	const k = freshKey(env.keys);
	const sk = bip86ScriptKey(k.pubKey);
	ownedScriptKeys.set(sk.subarray(1).toString('hex'), k.index);
	return sk;
};

const roundTrip = (pkt: VPacket): void => {
	const enc = encodePacket(pkt);
	expect(encodePacket(decodePacket(enc)).equals(enc)).to.equal(true);
};

interface Sent {
	proofs: Proof[];
	pkt: VPacket;
}

interface SendExtras {
	/** Packets anchored in the same transaction, signed with `pkt`. */
	others?: VPacket[];
	/** Proof files of the inputs after the first, for a merge. */
	additionalInputs?: File[];
	prunedAssets?: Map<string, Asset[]>;
	exclusionProofCreator?: ExclusionProofCreator;
}

interface SentAll extends Sent {
	/** The proofs of every output of each of `others`, in order. */
	otherProofs: Proof[][];
}

/**
 * Signs, commits, anchors, confirms and proves every output of `pkt`, and
 * of any other packets anchored with it.
 */
const send = async (
	env: Env,
	pkt: VPacket,
	opts: OutputCommitmentOptions,
	extras: SendExtras = {}
): Promise<SentAll> => {
	const packets = [pkt, ...(extras.others ?? [])];
	for (const p of packets) {
		await signVirtualTransaction(p, env.keys);
		roundTrip(p);
	}
	const commitments = createOutputCommitments(packets, opts);
	validateSplitRootLocators(packets);
	const tpl = prepareAnchoringTemplate(packets);
	for (const p of packets) updateTaprootOutputKeys(tpl, p, commitments);
	validateAnchorOutputs(tpl, packets);
	validateAnchorInputs(tpl, packets, extras.prunedAssets);
	const tx = {
		...tpl.tx,
		txIn: tpl.tx.txIn.map((i) => ({ ...i, witness: [Buffer.alloc(64, 1)] }))
	};
	await env.wallet.broadcast(tx);
	const block = await env.chain.waitForConfirmation(tx);
	const prove = (vPkt: VPacket, additionalInputs?: File[]): Proof[] =>
		vPkt.outputs.map((_, outIndex) =>
			createProofSuffixCustom(
				{
					finalTx: tx,
					template: tpl,
					block,
					vPkt,
					outputCommitments: commitments,
					outIndex,
					noSTXOProofs: opts.noSTXOProofs,
					allPackets: packets,
					...(additionalInputs ? { additionalInputs } : {})
				},
				extras.exclusionProofCreator ?? defaultExclusionProofs
			)
		);
	return {
		proofs: prove(pkt, extras.additionalInputs),
		pkt,
		otherProofs: (extras.others ?? []).map((p) => prove(p))
	};
};

const verifyAppended = async (
	env: Env,
	m: Minted,
	p: Proof,
	activationHeight?: number
): Promise<Minted> => {
	const f = decodeFile(encodeFile(m.file));
	appendProof(f, p);
	const snap = await verifyFile(f, ctxOf(env, activationHeight));
	expect(snap.asset.amount).to.equal(p.asset.amount);
	return { file: f, proof: p };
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

	it('output assets carry the derivation of their script key', async () => {
		const env = newEnv();
		const m = await mint(env);
		const keyed = (): VPacket['outputs'][number]['scriptKey'] => {
			const k = freshKey(env.keys);
			return {
				pubKey: bip86ScriptKey(k.pubKey),
				tweakedScriptKey: { rawKey: k, tweak: Buffer.alloc(0) }
			};
		};
		const full = packetFrom(env, m, VPacketVersion.V1);
		addOutput(full, 1_000n, keyed(), 0, freshKey(env.keys), 0);
		const split = packetFrom(env, m, VPacketVersion.V1);
		addOutput(split, 600n, keyed(), 0, freshKey(env.keys), 0);
		split.outputs[0].type = VOutputType.SplitRoot;
		addOutput(split, 400n, keyed(), 1, freshKey(env.keys), 0);
		for (const built of [full, split]) {
			prepareOutputAssets(built);
			const pkt = decodePacket(encodePacket(built));
			for (const o of pkt.outputs) {
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				expect(o.asset!.tweakedScriptKey).deep.equal(
					o.scriptKey.tweakedScriptKey
				);
			}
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

	/** Sends `m` to two owned keys, 600 at anchor 0 and 400 at anchor 1. */
	const splitToSelf = async (
		env: Env,
		m: Minted,
		mode: (typeof modes)[number]
	): Promise<Minted[]> => {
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
		return Promise.all(
			proofs.map((p) => verifyAppended(env, m, p, mode.activationHeight))
		);
	};

	/** Mints `active` and `passive` amounts of two assets in one anchor. */
	const mintTwo = async (
		env: Env
	): Promise<{ active: Minted; passive: Minted }> => {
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
		const minted = await Promise.all(
			(await env.minter.listAssets()).map(async (a) => {
				const file = decodeFile(
					await env.minter.exportProof(
						Buffer.from(a.assetId, 'hex'),
						Buffer.from(a.scriptKey, 'hex')
					)
				);
				return { file, proof: fileLastProof(file) };
			})
		);
		const active = minted.find((x) => x.proof.asset.amount === 1_000n);
		const passive = minted.find((x) => x.proof.asset.amount === 777n);
		if (!active || !passive) throw new Error('mint missing an asset');
		return { active, passive };
	};

	/** The commitment of the anchor `p` ends in, from the assets given. */
	const anchorCommitment = (p: Proof, assets: Asset[]): TapCommitment => {
		const c = TapCommitment.fromAssets(TapCommitmentVersion.V2, assets);
		c.mergeAltLeaves(p.altLeaves);
		return c;
	};

	for (const mode of modes) {
		describe(`${mode.name}, more than one input or recipient`, () => {
			it('a send that merges two inputs of the same asset', async () => {
				const env = newEnv();
				const [a, b] = await splitToSelf(env, await mint(env), mode);
				const pkt = fromProofs([a.proof, b.proof], HRP, mode.version);
				deriveInput(env, pkt, 0);
				deriveInput(env, pkt, 1);
				addOutput(
					pkt,
					1_000n,
					{ pubKey: recipientKey(env) },
					0,
					freshKey(env.keys),
					0
				);
				prepareOutputAssets(pkt);
				// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
				expect(pkt.outputs[0].asset!.prevWitnesses).to.have.length(2);
				const { proofs } = await send(env, pkt, mode.opts, {
					additionalInputs: [b.file]
				});
				expect(proofs[0].additionalInputs).to.have.length(1);
				await verifyAppended(env, a, proofs[0], mode.activationHeight);
			});

			it('a send to two addresses in one anchor transaction', async () => {
				const env = newEnv();
				const m = await mint(env);
				const addr = (amount: bigint): TapAddress =>
					newAddress({
						version:
							mode.version === VPacketVersion.V0
								? AddressVersion.V0
								: AddressVersion.V1,
						hrp: HRP,
						genesis: m.proof.asset.genesis,
						scriptKey: recipientKey(env),
						internalKey: freshKey(env.keys).pubKey,
						amount,
						proofCourierAddr: 'universerpc://localhost:10029'
					});
				const addrs = [addr(300n), addr(200n)];
				const pkt = fromAddresses(addrs, 1);
				pkt.inputs = packetFrom(env, m, mode.version).inputs;
				const root = splitRootOutput(pkt);
				root.amount = 500n;
				root.scriptKey = { pubKey: recipientKey(env) };
				setAnchorInternalKey(root, freshKey(env.keys), hdCoinType(HRP));
				prepareOutputAssets(pkt);
				const { proofs } = await send(env, pkt, mode.opts);
				expect(proofs.map((p) => p.asset.amount)).to.deep.equal([
					500n,
					300n,
					200n
				]);
				expect(
					new Set(proofs.map((p) => p.anchorTx.txOut.length))
				).to.deep.equal(new Set([3]));
				for (const p of proofs) {
					await verifyAppended(env, m, p, mode.activationHeight);
				}
				// Each receiver finds its output where its address says it is.
				addrs.forEach((a, i) => {
					expect(
						proofs[0].anchorTx.txOut[i + 1].pkScript.equals(
							addressPkScript(a, m.proof.asset.genesis)
						)
					).to.equal(true);
				});
			});

			for (const split of [false, true]) {
				it(`a passive asset carried over from a spent anchor, ${
					split ? 'to the change anchor' : 'to a new anchor'
				}`, async () => {
					const env = newEnv();
					const { active, passive } = await mintTwo(env);
					const pkt = packetFrom(env, active, mode.version);
					if (split) {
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
					} else {
						addOutput(
							pkt,
							1_000n,
							{ pubKey: recipientKey(env) },
							0,
							freshKey(env.keys),
							0
						);
					}
					prepareOutputAssets(pkt);
					const k = anchorOutPointKey(pkt.inputs[0].prevId.outPoint);
					const { packets, prunedAssets } = await createPassiveAssets(
						env.keys,
						[pkt],
						new Map([
							[
								k,
								anchorCommitment(active.proof, [
									active.proof.asset,
									passive.proof.asset
								])
							]
						]),
						async (a) => {
							expect(a.amount).to.equal(777n);
							return {
								proof: passive.proof,
								scriptKey: {
									rawKey: ((): PsbtKeyDescriptor => {
										const index = locatorOf(
											env.keys,
											passive.proof.asset.scriptKey
										);
										return {
											pubKey: keyAt(env.keys, index),
											family: FAMILY,
											index
										};
									})(),
									tweak: Buffer.alloc(0)
								}
							};
						}
					);
					expect(prunedAssets.size).to.equal(0);
					expect(packets).to.have.length(1);
					const [pass] = packets;
					expect(pass.outputs[0].anchorOutputIndex).to.equal(split ? 0 : 1);
					const { proofs, otherProofs } = await send(env, pkt, mode.opts, {
						others: packets
					});
					for (const p of proofs) {
						await verifyAppended(env, active, p, mode.activationHeight);
					}
					const carried = otherProofs[0][0];
					expect(carried.asset.amount).to.equal(777n);
					expect(
						carried.asset.scriptKey.equals(passive.proof.asset.scriptKey)
					).to.equal(true);
					await verifyAppended(env, passive, carried, mode.activationHeight);
				});
			}
		});
	}

	it('passive assets do not follow a split root anchored to a foreign key', async () => {
		const env = newEnv();
		const pkt = packetFrom(env, await mint(env), VPacketVersion.V1);
		const foreign = await new TestKeys(Buffer.alloc(32, 9)).deriveNextKey(
			FAMILY
		);
		addOutput(
			pkt,
			600n,
			{ pubKey: NUMS_KEY },
			0,
			toPsbtKeyDescriptor(foreign),
			0
		);
		pkt.outputs[0].type = VOutputType.SplitRoot;
		addOutput(pkt, 400n, { pubKey: NUMS_KEY }, 1, freshKey(env.keys), 0);
		const anchor = await determinePassiveAssetAnchorOutput(env.keys, [pkt]);
		expect(anchor.anchorOutputIndex).to.equal(2);
		expect(anchor.template).to.equal(undefined);
	});

	it('a burn committed next to its change is pruned, not carried', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		const anchorKey = freshKey(env.keys);
		addOutput(pkt, 600n, { pubKey: recipientKey(env) }, 0, anchorKey, 0);
		pkt.outputs[0].type = VOutputType.SplitRoot;
		addOutput(pkt, 400n, { pubKey: recipientKey(env) }, 0, anchorKey, 0);
		prepareBurnPacket(pkt);
		const { proofs } = await send(env, pkt, { spenderLeaves: true });
		const [change, burn] = await Promise.all(
			proofs.map((p) => verifyAppended(env, m, p, 1))
		);
		expect(isBurn(burn.proof.asset)).to.equal(true);

		// The anchor's commitment as createOutputCommitments built it.
		const committed = trimSplitWitnesses(
			TapCommitmentVersion.V2,
			anchorCommitment(change.proof, [change.proof.asset, burn.proof.asset])
		);
		const next = packetFrom(env, change, VPacketVersion.V1);
		addOutput(
			next,
			600n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		prepareOutputAssets(next);
		const k = anchorOutPointKey(next.inputs[0].prevId.outPoint);
		const { packets, prunedAssets } = await createPassiveAssets(
			env.keys,
			[next],
			new Map([[k, committed]]),
			async (a) => (a.amount === 400n ? { proof: burn.proof } : {})
		);
		expect(packets).to.have.length(0);
		expect(prunedAssets.get(k)).to.have.length(1);
		const sent = await send(
			env,
			next,
			{ spenderLeaves: true },
			{ prunedAssets }
		);
		await verifyAppended(env, change, sent.proofs[0], 1);
	});

	it('a passive packet built from a committed split leaf spends its full proof asset', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		const anchorKey = freshKey(env.keys);
		addOutput(pkt, 600n, { pubKey: recipientKey(env) }, 0, anchorKey, 0);
		pkt.outputs[0].type = VOutputType.SplitRoot;
		addOutput(pkt, 400n, { pubKey: recipientKey(env) }, 0, anchorKey, 0);
		prepareOutputAssets(pkt);
		const { proofs } = await send(env, pkt, { spenderLeaves: true });
		const [change, leaf] = await Promise.all(
			proofs.map((p) => verifyAppended(env, m, p, 1))
		);
		const trimmed = trimSplitWitnesses(
			TapCommitmentVersion.V2,
			anchorCommitment(change.proof, [change.proof.asset, leaf.proof.asset])
		)
			.committedAssets()
			.find((a) => a.amount === 400n);
		if (!trimmed) throw new Error('split leaf not committed');

		const next = packetFrom(env, change, VPacketVersion.V1);
		addOutput(
			next,
			600n,
			{ pubKey: recipientKey(env) },
			0,
			freshKey(env.keys),
			0
		);
		prepareOutputAssets(next);
		const pass = createPassivePacket(
			trimmed,
			[next],
			await determinePassiveAssetAnchorOutput(env.keys, [next]),
			next.inputs[0].prevId.outPoint,
			next.inputs[0].anchor,
			{ proof: leaf.proof }
		);
		deriveInput(env, pass, 0);
		const { otherProofs } = await send(
			env,
			next,
			{ spenderLeaves: true },
			{ others: [pass] }
		);
		await verifyAppended(env, leaf, otherProofs[0][0], 1);
	});

	it('a passive packet output keeps the derivation of its input', async () => {
		const env = newEnv();
		const m = await mint(env);
		const pkt = packetFrom(env, m, VPacketVersion.V1);
		const index = locatorOf(env.keys, m.proof.asset.scriptKey);
		const derivation = {
			rawKey: { pubKey: keyAt(env.keys, index), family: FAMILY, index },
			tweak: Buffer.alloc(0)
		};
		const pass = createPassivePacket(
			m.proof.asset,
			[pkt],
			await determinePassiveAssetAnchorOutput(env.keys, [pkt]),
			pkt.inputs[0].prevId.outPoint,
			pkt.inputs[0].anchor,
			{ scriptKey: derivation }
		);
		expect(pass.outputs[0].scriptKey.tweakedScriptKey).deep.equal(derivation);
		expect(pass.outputs[0].asset?.tweakedScriptKey).deep.equal(derivation);
	});

	describe('signing methods', () => {
		const leafKeyIndex = 900;

		/** Moves `m` to a script key that commits to one checksig leaf. */
		const toTapscriptKey = async (
			env: Env,
			m: Minted
		): Promise<{
			held: Minted;
			internal: Buffer;
			leaf: Buffer;
			root: Buffer;
		}> => {
			const internal = keyAt(env.keys, leafKeyIndex);
			const leaf = Buffer.concat([
				Buffer.from([0x20]),
				internal.subarray(1),
				Buffer.from([0xac])
			]);
			const root = tapLeafHash(leaf);
			const outputKey = taprootOutputKey(internal, root);
			const scriptKey = Buffer.concat([
				Buffer.from([0x02]),
				outputKey.subarray(1)
			]);
			const pkt = packetFrom(env, m, VPacketVersion.V1);
			addOutput(pkt, 1_000n, { pubKey: scriptKey }, 0, freshKey(env.keys), 0);
			prepareOutputAssets(pkt);
			const { proofs } = await send(env, pkt, { spenderLeaves: true });
			const held = await verifyAppended(env, m, proofs[0], 1);
			return { held, internal, leaf, root };
		};

		const spendFrom = (
			env: Env,
			held: Minted,
			internal: Buffer,
			root: Buffer
		): VPacket => {
			const pkt = fromProofs([held.proof], HRP, VPacketVersion.V1);
			const [d, tr] = bip32DerivationFromKeyDesc(
				{ pubKey: internal, family: FAMILY, index: leafKeyIndex },
				hdCoinType(HRP)
			);
			pkt.inputs[0].bip32Derivation = [d];
			pkt.inputs[0].taprootBip32Derivation = [tr];
			pkt.inputs[0].taprootMerkleRoot = root;
			addOutput(
				pkt,
				1_000n,
				{ pubKey: recipientKey(env) },
				0,
				freshKey(env.keys),
				0
			);
			prepareOutputAssets(pkt);
			return pkt;
		};

		it('BIP 86 key spend', async () => {
			const env = newEnv();
			const m = await mint(env);
			const pkt = packetFrom(env, m, VPacketVersion.V1);
			expect(pkt.inputs[0].taprootMerkleRoot).to.have.length(0);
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
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			expect(pkt.outputs[0].asset!.prevWitnesses[0].txWitness).to.have.length(
				1
			);
			await verifyAppended(env, m, proofs[0], 1);
		});

		it('key spend with a merkle root', async () => {
			const env = newEnv();
			const { held, internal, root } = await toTapscriptKey(
				env,
				await mint(env)
			);
			const pkt = spendFrom(env, held, internal, root);
			const { proofs } = await send(env, pkt, { spenderLeaves: true });
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			expect(pkt.outputs[0].asset!.prevWitnesses[0].txWitness).to.have.length(
				1
			);
			await verifyAppended(env, held, proofs[0], 1);
		});

		it('script spend', async () => {
			const env = newEnv();
			const { held, internal, leaf, root } = await toTapscriptKey(
				env,
				await mint(env)
			);
			const pkt = spendFrom(env, held, internal, root);
			pkt.inputs[0].taprootBip32Derivation[0].leafHashes = [tapLeafHash(leaf)];
			const parity = taprootOutputKey(internal, root)[0] === 0x03 ? 1 : 0;
			pkt.inputs[0].psbtFields = [
				{
					type: 0x15,
					keyData: Buffer.concat([
						Buffer.from([0xc0 | parity]),
						internal.subarray(1)
					]),
					value: Buffer.concat([leaf, Buffer.from([0xc0])])
				}
			];
			const { proofs } = await send(env, pkt, { spenderLeaves: true });
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			expect(pkt.outputs[0].asset!.prevWitnesses[0].txWitness).to.have.length(
				3
			);
			await verifyAppended(env, held, proofs[0], 1);
		});
	});

	describe('CreateProofSuffixCustom', () => {
		const splitPacket = async (): Promise<{
			env: Env;
			m: Minted;
			pkt: VPacket;
		}> => {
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
			prepareOutputAssets(pkt);
			return { env, m, pkt };
		};

		it('passes the creator every anchor and uses its proofs', async () => {
			const { env, m, pkt } = await splitPacket();
			const seen: number[] = [];
			const { proofs } = await send(
				env,
				pkt,
				{ spenderLeaves: true },
				{
					exclusionProofCreator: (p) => {
						expect(p.isAnchor(0)).to.equal(true);
						expect(p.isAnchor(1)).to.equal(true);
						expect(p.isAnchor(2)).to.equal(false);
						seen.push(p.outputIndex);
						return defaultExclusionProofs(p);
					}
				}
			);
			expect(seen).to.deep.equal([0, 1]);
			for (const p of proofs) await verifyAppended(env, m, p, 1);
		});

		it('matches CreateProofSuffix with the default creator', async () => {
			const { env, pkt } = await splitPacket();
			await signVirtualTransaction(pkt, env.keys);
			const commitments = createOutputCommitments([pkt], {
				spenderLeaves: true
			});
			const tpl = prepareAnchoringTemplate([pkt]);
			updateTaprootOutputKeys(tpl, pkt, commitments);
			await env.wallet.broadcast(tpl.tx);
			const block = await env.chain.waitForConfirmation(tpl.tx);
			const params = {
				finalTx: tpl.tx,
				template: tpl,
				block,
				vPkt: pkt,
				outputCommitments: commitments,
				outIndex: 1
			};
			expect(
				encodeProof(createProofSuffix(params)).equals(
					encodeProof(createProofSuffixCustom(params, defaultExclusionProofs))
				)
			).to.equal(true);
		});

		it('a proof without the exclusion proofs fails verifyFile', async () => {
			const { env, m, pkt } = await splitPacket();
			const { proofs } = await send(
				env,
				pkt,
				{ spenderLeaves: true },
				{
					exclusionProofCreator: () => []
				}
			);
			let failed = false;
			try {
				await verifyAppended(env, m, proofs[1], 1);
			} catch {
				failed = true;
			}
			expect(failed).to.equal(true);
		});
	});

	describe('every error code', () => {
		const prepared = async (
			amounts: bigint[] = [1_000n]
		): Promise<{ env: Env; m: Minted; pkt: VPacket }> => {
			const env = newEnv();
			const m = await mint(env);
			const pkt = packetFrom(env, m, VPacketVersion.V1);
			amounts.forEach((amt, i) =>
				addOutput(
					pkt,
					amt,
					{ pubKey: recipientKey(env) },
					i,
					freshKey(env.keys),
					0
				)
			);
			if (amounts.length > 1) pkt.outputs[0].type = VOutputType.SplitRoot;
			return { env, m, pkt };
		};
		const clone = (p: VPacket): VPacket => decodePacket(encodePacket(p));

		it('PrepareOutputAssets', async () => {
			const { pkt } = await prepared();
			expectCode(
				() => prepareOutputAssets({ ...pkt, inputs: [] }),
				TapsendErrorCode.NoInputs
			);
			expectCode(
				() => prepareOutputAssets({ ...pkt, outputs: [] }),
				TapsendErrorCode.NoOutputs
			);
			const noAsset = clone(pkt);
			noAsset.inputs[0].asset = undefined;
			expectCode(
				() => prepareOutputAssets(noAsset),
				TapsendErrorCode.MissingInputAsset
			);
			const mixed = clone(pkt);
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			const a = mixed.inputs[0].asset!;
			mixed.inputs.push({
				...mixed.inputs[0],
				asset: { ...a, genesis: { ...a.genesis, tag: 'other' } }
			});
			expectCode(
				() => prepareOutputAssets(mixed),
				TapsendErrorCode.MixedAssetIds
			);
			const single = clone(pkt);
			single.outputs[0].interactive = false;
			expectCode(
				() => prepareOutputAssets(single),
				TapsendErrorCode.InvalidSingleOutput
			);
		});

		it('splits', async () => {
			const { pkt } = await prepared([600n, 400n]);
			const noRoot = clone(pkt);
			noRoot.outputs[0].type = VOutputType.Simple;
			expectCode(
				() => prepareOutputAssets(noRoot),
				TapsendErrorCode.NoRootLocator
			);
			const collectible = clone(pkt);
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			const a = collectible.inputs[0].asset!;
			collectible.inputs[0].asset = {
				...a,
				genesis: { ...a.genesis, type: AssetType.Collectible }
			};
			expectCode(
				() => prepareOutputAssets(collectible),
				TapsendErrorCode.InvalidCollectibleSplit
			);
			expectCode(
				() => hasSplitCommitment(pkt),
				TapsendErrorCode.MissingOutputAsset
			);
			const twoRoots = clone(pkt);
			twoRoots.outputs[1].type = VOutputType.SplitRoot;
			expectCode(
				() => splitRootOutput(twoRoots),
				TapsendErrorCode.InvalidSplitRoot
			);
			prepareOutputAssets(pkt);
			const badRoot = clone(pkt);
			badRoot.outputs[0].type = VOutputType.Simple;
			expectCode(
				() => validateSplitRootLocators([badRoot]),
				TapsendErrorCode.InvalidRootLocator
			);
		});

		it('CreateTaprootSignature', async () => {
			const { env, pkt } = await prepared();
			prepareOutputAssets(pkt);
			const sign = (
				p: VPacket,
				signer: AssetSigner = env.keys
			): Promise<void> => signVirtualTransaction(p, signer);
			const noDeriv = clone(pkt);
			noDeriv.inputs[0].bip32Derivation = [];
			await expectCodeAsync(
				() => sign(noDeriv),
				TapsendErrorCode.MissingDerivation
			);
			const two = clone(pkt);
			two.inputs[0].taprootBip32Derivation.push(
				two.inputs[0].taprootBip32Derivation[0]
			);
			await expectCodeAsync(
				() => sign(two),
				TapsendErrorCode.MultipleDerivations
			);
			const noLeaf = clone(pkt);
			noLeaf.inputs[0].taprootMerkleRoot = Buffer.alloc(32, 1);
			noLeaf.inputs[0].taprootBip32Derivation[0].leafHashes = [
				Buffer.alloc(32, 2)
			];
			await expectCodeAsync(
				() => sign(noLeaf),
				TapsendErrorCode.MissingLeafScript
			);
			const badRoot = clone(pkt);
			badRoot.inputs[0].taprootMerkleRoot = Buffer.alloc(5);
			await expectCodeAsync(
				() => sign(badRoot),
				TapsendErrorCode.UnknownSignMethod
			);
			await expectCodeAsync(
				() => sign(clone(pkt), { signVirtualTx: async () => Buffer.alloc(63) }),
				TapsendErrorCode.InvalidSignature
			);
			// The exported signer entry point rejects the same way.
			await expectCodeAsync(
				() =>
					createTaprootSignature(
						noDeriv.inputs[0],
						{ version: 2, txIn: [], txOut: [], lockTime: 0 },
						// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
						pkt.outputs[0].asset!,
						0,
						env.keys
					),
				TapsendErrorCode.MissingDerivation
			);
		});

		it('anchoring', async () => {
			const { env, pkt } = await prepared();
			prepareOutputAssets(pkt);
			expectCode(
				() => commitmentVersion(7),
				TapsendErrorCode.UnknownVPacketVersion
			);
			await signVirtualTransaction(pkt, env.keys);
			const commitments = createOutputCommitments([pkt]);
			const tpl = prepareAnchoringTemplate([pkt]);
			tpl.outputs[0].internalKey = undefined;
			expectCode(
				() => updateTaprootOutputKeys(tpl, pkt, commitments),
				TapsendErrorCode.MissingInternalKey
			);
		});

		it('CreatePassiveAssets', async () => {
			const { env, m, pkt } = await prepared();
			prepareOutputAssets(pkt);
			await expectCodeAsync(
				() =>
					createPassiveAssets(
						env.keys,
						[pkt],
						new Map([
							[
								anchorOutPointKey({ hash: Buffer.alloc(32, 3), index: 0 }),
								anchorCommitment(m.proof, [m.proof.asset])
							]
						])
					),
				TapsendErrorCode.MissingPassiveAnchor
			);
		});
	});

	after(function () {
		// A filtered run (--grep, .only) skips tests that trigger some codes.
		const all = (s: Mocha.Suite): Mocha.Test[] => [
			...s.tests,
			...s.suites.flatMap(all)
		];
		if (all(this.test?.parent as Mocha.Suite).some((t) => !t.state)) return;
		const missing = Object.values(TapsendErrorCode).filter(
			(c) => !seenCodes.has(c)
		);
		expect(missing, 'TapsendErrorCode values no test triggers').to.deep.equal(
			[]
		);
	});
});
