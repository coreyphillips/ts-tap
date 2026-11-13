import { expect } from 'chai';
import {
	AddressErrorCode,
	AddressVersion,
	newAddress,
	TapHrp,
	type TapAddress
} from '../../src/address';
import { NUMS_KEY } from '../../src/asset/burn';
import { encodeAsset } from '../../src/asset/codec';
import { assetId } from '../../src/asset/commitment';
import { copyAsset } from '../../src/asset/copy';
import { AssetType, type Asset } from '../../src/asset/types';
import { TapscriptPreimageType } from '../../src/commitment/tapscript';
import { ecc } from '../../src/crypto/keys';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { decodeFile, fileLastProof } from '../../src/proof/file';
import { ProofErrorCode } from '../../src/proof/errors';
import { proofOutPoint, type Proof } from '../../src/proof/proof';
import { taprootOutputKey } from '../../src/proof/taproot';
import type { VerifierContext } from '../../src/proof/verifier';
import { verifyProof } from '../../src/proof/verify';
import {
	bip86ScriptKey,
	BatchState,
	TAPROOT_ASSETS_KEY_FAMILY
} from '../../src/tapgarden';
import { SigHashType } from '../../src/tapscript/sighash';
import {
	inputKeySpendSigHash,
	newInputSet,
	virtualTx
} from '../../src/tapscript/tx';
import {
	addOutput,
	decodePacket,
	encodePacket,
	forInteractiveSend,
	fromAddresses,
	fromProofs,
	ownershipProofPacket,
	setInputAsset,
	TappsbtErrorCode,
	VOutputType,
	VPacketVersion,
	type KeyDescriptor,
	type VPacket
} from '../../src/tappsbt';
import { newEnv, type Env } from './tapgarden_fixtures';

const expectCode = (f: () => unknown, code: TapErrorCode): void => {
	try {
		f();
	} catch (e) {
		expect(isTapError(e, code), String(e)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};

const expectCodeAsync = async (
	pr: Promise<unknown>,
	code: TapErrorCode
): Promise<void> => {
	try {
		await pr;
	} catch (e) {
		expect(isTapError(e, code), String(e)).to.equal(true);
		return;
	}
	expect.fail(`expected ${code}`);
};

/** Encodes, decodes and re-encodes: the packet and its bytes must survive. */
const roundTrip = (p: VPacket): void => {
	const raw = encodePacket(p);
	const decoded = decodePacket(raw);
	expect(decoded).to.deep.equal(p);
	expect(encodePacket(decoded).equals(raw)).to.equal(true);
};

const pub = (b: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, b), true) as Uint8Array);
const even = (k: Buffer): Buffer =>
	Buffer.concat([Buffer.from([0x02]), k.subarray(1)]);

const anchorKey = (b: number, index: number): KeyDescriptor => ({
	pubKey: pub(b),
	family: TAPROOT_ASSETS_KEY_FAMILY,
	index
});

const COURIER = 'universerpc://localhost:10029';
const MAILBOX = 'authmailbox+universerpc://localhost:10029';

const ctxOf = (env: Env): VerifierContext => ({
	headerVerifier: (h, height) => env.chain.verifyHeader(h, height),
	groupVerifier: async () => undefined,
	chainLookup: env.chain
});

describe('tappsbt packet constructors', () => {
	let env: Env;
	let proof: Proof;
	let asset: Asset;

	before(async () => {
		env = newEnv();
		await env.minter.queue({
			name: 'packet-coin',
			type: AssetType.Normal,
			amount: 5_000n
		});
		const res = await env.minter.finalize({ feeRate: 2 });
		expect(res.state).to.equal(BatchState.Broadcast);
		await env.minter.waitForConfirmation(res.batchId);
		const [owned] = await env.minter.listAssets();
		const raw = await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		);
		proof = fileLastProof(decodeFile(raw));
		asset = proof.asset;
	});

	const address = (
		version: number,
		amount: bigint,
		b: number,
		extra: { courier?: string; sibling?: boolean } = {}
	): TapAddress =>
		newAddress({
			version,
			hrp: TapHrp.regtest,
			genesis: asset.genesis,
			scriptKey: pub(b),
			internalKey: pub(b + 1),
			amount,
			proofCourierAddr: extra.courier ?? COURIER,
			...(extra.sibling
				? {
						tapscriptSibling: {
							type: TapscriptPreimageType.Leaf,
							preimage: Buffer.from([0xc0, 0x01, 0x51])
						}
				  }
				: {})
		});

	describe('fromAddresses', () => {
		for (const version of [AddressVersion.V0, AddressVersion.V1]) {
			it(`V${version} addresses get a NUMS split root and non-interactive outputs`, () => {
				const addrs = [
					address(version, 100n, 3),
					address(version, 200n, 5, { sibling: true })
				];
				const pkt = fromAddresses(addrs, 1);
				expect(pkt.version).to.equal(
					version === AddressVersion.V0 ? VPacketVersion.V0 : VPacketVersion.V1
				);
				expect(pkt.chainParamsHrp).to.equal(TapHrp.regtest);
				expect(pkt.inputs).to.have.length(1);
				expect(pkt.inputs[0].prevId.id.equals(assetId(asset))).to.equal(true);

				const [root, ...outs] = pkt.outputs;
				expect(root.type).to.equal(VOutputType.SplitRoot);
				expect(root.amount).to.equal(0n);
				expect(root.interactive).to.equal(false);
				expect(root.scriptKey.pubKey.equals(NUMS_KEY)).to.equal(true);
				expect(outs.map((o) => o.anchorOutputIndex)).to.deep.equal([1, 2]);
				outs.forEach((o, i) => {
					expect(o.interactive).to.equal(false);
					expect(o.amount).to.equal(addrs[i].amount);
					expect(o.scriptKey.pubKey.equals(even(addrs[i].scriptKey))).to.equal(
						true
					);
					expect(o.address).to.equal(addrs[i]);
				});
				expect(outs[1].anchorOutputTapscriptSibling).to.deep.equal(
					addrs[1].tapscriptSibling
				);
				roundTrip(pkt);
			});
		}

		it('V2 addresses get interactive outputs at their own index and no split root', () => {
			const addrs = [
				address(AddressVersion.V2, 100n, 3, { courier: MAILBOX }),
				address(AddressVersion.V2, 0n, 5, { courier: MAILBOX })
			];
			const pkt = fromAddresses(addrs, 7);
			expect(pkt.version).to.equal(VPacketVersion.V1);
			expect(pkt.outputs.map((o) => o.anchorOutputIndex)).to.deep.equal([0, 1]);
			expect(pkt.outputs.every((o) => o.interactive)).to.equal(true);
			expect(pkt.outputs.every((o) => o.type === VOutputType.Simple)).to.equal(
				true
			);
			roundTrip(pkt);
		});

		it('rejects an empty address list', () => {
			expectCode(() => fromAddresses([], 1), TappsbtErrorCode.NoAddresses);
		});

		it('rejects mixed address versions', () => {
			const v1 = address(AddressVersion.V1, 100n, 3);
			const v0 = address(AddressVersion.V0, 100n, 5);
			expectCode(
				() => fromAddresses([v1, v0], 1),
				TappsbtErrorCode.MixedAddressVersions
			);
			const v2 = address(AddressVersion.V2, 100n, 7, { courier: MAILBOX });
			expectCode(
				() => fromAddresses([v2, v1], 1),
				TappsbtErrorCode.MixedAddressVersions
			);
		});

		it('rejects an unknown address version', () => {
			const addr = { ...address(AddressVersion.V1, 100n, 3), version: 3 };
			expectCode(
				() => fromAddresses([addr], 1),
				AddressErrorCode.UnknownVersion
			);
		});
	});

	describe('forInteractiveSend and addOutput', () => {
		it('builds one interactive output with its anchor key derivation', () => {
			const scriptKey = {
				pubKey: even(pub(9)),
				tweakedScriptKey: {
					rawKey: anchorKey(10, 4),
					tweak: Buffer.alloc(32, 0xab)
				}
			};
			const pkt = forInteractiveSend(
				assetId(asset),
				1_234n,
				scriptKey,
				700n,
				6n,
				2,
				anchorKey(11, 5),
				1,
				TapHrp.regtest
			);
			expect(pkt.version).to.equal(VPacketVersion.V1);
			const [out] = pkt.outputs;
			expect(out.interactive).to.equal(true);
			expect(out.type).to.equal(VOutputType.Simple);
			expect(out.anchorOutputIndex).to.equal(2);
			expect(out.anchorOutputInternalKey?.equals(pub(11))).to.equal(true);
			expect(out.anchorOutputBip32Derivation).to.have.length(1);
			expect(out.anchorOutputTaprootBip32Derivation).to.have.length(1);
			expect(out.lockTime).to.equal(700n);
			expect(out.relativeLockTime).to.equal(6n);
			roundTrip(pkt);

			addOutput(pkt, 66n, { pubKey: even(pub(12)) }, 3, anchorKey(13, 6), 0);
			expect(pkt.outputs).to.have.length(2);
			expect(pkt.outputs[1].interactive).to.equal(true);
			expect(pkt.outputs[1].anchorOutputIndex).to.equal(3);
			expect(pkt.outputs[1].anchorOutputInternalKey?.equals(pub(13))).to.equal(
				true
			);
			roundTrip(pkt);
		});
	});

	describe('setInputAsset', () => {
		const derived = (): VPacket => {
			const pkt = forInteractiveSend(
				assetId(asset),
				1_234n,
				{ pubKey: even(pub(9)) },
				0n,
				0n,
				0,
				anchorKey(11, 5),
				1,
				TapHrp.regtest
			);
			setInputAsset(pkt, 0, copyAsset(asset), {
				rawKey: anchorKey(12, 7),
				tweak: Buffer.alloc(32, 4)
			});
			return pkt;
		};
		it('carries the input derivation on the decoded asset', () => {
			const pkt = derived();
			const decoded = decodePacket(encodePacket(pkt));
			expect(decoded.inputs[0].asset!.tweakedScriptKey).deep.equal({
				rawKey: anchorKey(12, 7),
				tweak: Buffer.alloc(32, 4)
			});
			// The asset alone is enough to set the input up again.
			const again = derived();
			setInputAsset(again, 0, decoded.inputs[0].asset!);
			expect(again.inputs[0]).deep.equal(pkt.inputs[0]);
		});
		it('rejects an input derivation off the Taproot Assets path on decode', () => {
			const pkt = derived();
			pkt.inputs[0].bip32Derivation[0].bip32Path[0] = 0x80000000 + 86;
			expectCode(
				() => decodePacket(encodePacket(pkt)),
				TappsbtErrorCode.InvalidDerivation
			);
			const short = derived();
			short.inputs[0].bip32Derivation[0].bip32Path.pop();
			expectCode(
				() => decodePacket(encodePacket(short)),
				TappsbtErrorCode.InvalidDerivation
			);
		});
		it('stores a copy, so changing the asset leaves the input alone', () => {
			const pkt = forInteractiveSend(
				assetId(asset),
				1_234n,
				{ pubKey: even(pub(9)) },
				0n,
				0n,
				0,
				anchorKey(11, 5),
				1,
				TapHrp.regtest
			);
			const a = copyAsset(asset);
			setInputAsset(pkt, 0, a);
			const stored = encodeAsset(pkt.inputs[0].asset!);
			a.amount = 1n;
			a.genesis.tag = 'changed';
			a.genesis.metaHash[0] ^= 1;
			a.scriptKey[1] ^= 1;
			a.prevWitnesses.push({ txWitness: [Buffer.from([1])] });
			expect(encodeAsset(pkt.inputs[0].asset!)).to.deep.equal(stored);
		});
	});

	describe('fromProofs', () => {
		it('fills each input and its anchor from the proof', () => {
			const pkt = fromProofs([proof], TapHrp.regtest, VPacketVersion.V1);
			const [vIn] = pkt.inputs;
			const outPoint = proofOutPoint(proof);
			expect(vIn.prevId.outPoint.hash.equals(outPoint.hash)).to.equal(true);
			expect(vIn.prevId.outPoint.index).to.equal(outPoint.index);
			expect(vIn.prevId.id.equals(assetId(asset))).to.equal(true);
			expect(vIn.prevId.scriptKey.equals(asset.scriptKey)).to.equal(true);
			const txOut = proof.anchorTx.txOut[outPoint.index];
			expect(vIn.anchor.value).to.equal(txOut.value);
			expect(vIn.anchor.pkScript.equals(txOut.pkScript)).to.equal(true);
			expect(
				vIn.anchor.internalKey?.equals(proof.inclusionProof.internalKey)
			).to.equal(true);
			expect(
				taprootOutputKey(
					proof.inclusionProof.internalKey,
					vIn.anchor.merkleRoot
				)
					.subarray(1)
					.equals(txOut.pkScript.subarray(2))
			).to.equal(true);
			expect(vIn.asset).to.deep.equal(asset);
			expect(vIn.proof).to.equal(proof);
			roundTrip(pkt);
		});

		it('rejects a proof whose anchor transaction lacks the output', () => {
			const bad: Proof = {
				...proof,
				inclusionProof: { ...proof.inclusionProof, outputIndex: 9 }
			};
			expectCode(
				() => fromProofs([bad], TapHrp.regtest, VPacketVersion.V1),
				TappsbtErrorCode.MissingAnchorOutput
			);
		});
	});

	describe('ownershipProofPacket', () => {
		// The script key's raw key, found by trying the mint's key family.
		const scriptKeyDesc = (): KeyDescriptor => {
			for (let index = 0; index < 32; index++) {
				const d = env.keys.priv({ family: TAPROOT_ASSETS_KEY_FAMILY, index });
				const raw = Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array);
				if (bip86ScriptKey(raw).equals(asset.scriptKey)) {
					return { pubKey: raw, family: TAPROOT_ASSETS_KEY_FAMILY, index };
				}
			}
			throw new Error('script key not derived by the test keys');
		};

		const signedWitness = async (pkt: VPacket): Promise<Buffer[]> => {
			const [vIn] = pkt.inputs;
			const out = pkt.outputs[0].asset;
			if (!vIn.asset || !out) expect.fail('packet lacks its assets');
			const { tx } = virtualTx(
				out,
				newInputSet([{ prevId: vIn.prevId, asset: vIn.asset }])
			);
			const key = scriptKeyDesc();
			const sig = await env.keys.signVirtualTx({
				key: {
					pubKey: key.pubKey,
					locator: { family: key.family, index: key.index }
				},
				sigHash: inputKeySpendSigHash(
					tx,
					vIn.asset,
					out,
					0,
					SigHashType.Default
				)
			});
			return [sig];
		};

		it('a signed packet yields an ownership proof that passes the challenge witness check', async () => {
			const challenge = Buffer.alloc(32, 0x5a);
			const key = scriptKeyDesc();
			const pkt = ownershipProofPacket(asset, challenge, TapHrp.regtest, {
				rawKey: key,
				tweak: Buffer.alloc(0)
			});
			const [vIn] = pkt.inputs;
			expect(vIn.prevId.outPoint.hash.equals(Buffer.alloc(32))).to.equal(true);
			expect(vIn.taprootInternalKey.equals(key.pubKey.subarray(1))).to.equal(
				true
			);
			expect(pkt.outputs[0].interactive).to.equal(true);
			roundTrip(pkt);

			const owned: Proof = {
				...proof,
				challengeWitness: await signedWitness(pkt)
			};
			await verifyProof(owned, undefined, ctxOf(env), {
				challengeBytes: challenge
			});
			await expectCodeAsync(
				verifyProof(owned, undefined, ctxOf(env), {
					challengeBytes: Buffer.alloc(32, 0x5b)
				}),
				ProofErrorCode.InvalidChallengeWitness
			);
		});

		it('without a challenge it pays to the NUMS key', async () => {
			const pkt = ownershipProofPacket(asset, undefined, TapHrp.regtest);
			expect(pkt.outputs[0].scriptKey.pubKey.equals(NUMS_KEY)).to.equal(true);
			expect(pkt.inputs[0].bip32Derivation).to.have.length(0);
			roundTrip(pkt);
			const owned: Proof = {
				...proof,
				challengeWitness: await signedWitness(pkt)
			};
			await verifyProof(owned, undefined, ctxOf(env));
		});
	});
});
