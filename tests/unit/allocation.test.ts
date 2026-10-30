import { expect } from 'chai';
import allocationProofVectors from '../fixtures/allocation-tapscript-go.json';
import { AssetType, assetId, copyAsset } from '../../src/asset';
import { newAddress, TapHrp } from '../../src/address';
import {
	preimageFromLeaf,
	tapBranchHash,
	tapscriptPreimageTapHash
} from '../../src/commitment';
import { keyFromRecord, bip86ScriptKey } from '../../src/tapgarden';
import { toPsbtKeyDescriptor, type KeyRing } from '../../src/keychain';
import {
	appendProof,
	decodeFile,
	encodeFile,
	encodeTapscriptProof,
	fileLastProof,
	taprootOutputKey,
	taprootProofDeriveByTapscriptProof,
	verifyFile
} from '../../src/proof';
import { fromAddresses, VOutputType, type VPacket } from '../../src/tappsbt';
import {
	type FundingInput,
	AllocationErrorCode,
	AllocationType,
	allocationsFromTemplate,
	assignOutputCommitments,
	createFundedPacketWithInputs,
	createOutputCommitments,
	createProofSuffix,
	createTapscriptProof,
	distributeCoins,
	nonAssetExclusionProofs,
	prepareAnchoringTemplate,
	prepareOutputAssets,
	signVirtualTransaction,
	staticScriptKeyGen,
	updateTaprootOutputKeys
} from '../../src/tapsend';
import { newEnv } from './tapgarden_fixtures';
import { deriveUniqueScriptKey } from '../../src/courier/fragment';

describe('allocation and input funding', () => {
	it('matches pinned Go exclusion proof bytes for zero through twelve leaves', () => {
		for (const vector of allocationProofVectors.cases) {
			const leaves = Array.from({ length: vector.count }, (_, i) => ({
				script: Buffer.from([0x51, i + 1])
			}));
			expect(
				encodeTapscriptProof(createTapscriptProof(leaves)).toString('hex'),
				`leaf count ${vector.count}`
			).to.equal(vector.encoded);
		}
	});
	const minted = async (
		activationHeight?: number
	): Promise<{
		env: ReturnType<typeof newEnv>;
		file: ReturnType<typeof decodeFile>;
		p: ReturnType<typeof fileLastProof>;
		input: FundingInput;
	}> => {
		const env = newEnv({ activationHeight });
		await env.minter.queue({
			name: 'funding-test',
			type: AssetType.Normal,
			amount: 100n
		});
		const batch = await env.minter.finalize({ feeRate: 1 });
		await env.minter.waitForConfirmation(batch.batchId);
		const [owned] = await env.minter.listAssets();
		const file = decodeFile(
			await env.minter.exportProof(
				Buffer.from(owned.assetId, 'hex'),
				Buffer.from(owned.scriptKey, 'hex')
			)
		);
		const p = fileLastProof(file);
		const input = {
			proof: p,
			scriptKey: {
				rawKey: toPsbtKeyDescriptor(keyFromRecord(owned.scriptKeyDescriptor!)),
				tweak: Buffer.alloc(0)
			},
			anchorKey: keyFromRecord(owned.anchorKeyDescriptor!)
		};
		return { env, file, p, input };
	};

	for (const version of [0, 1, 2]) {
		it(`funds, signs and verifies a partial V${version} address send and its change`, async () => {
			const activationHeight = version === 0 ? undefined : 1;
			const { env, file, p, input } = await minted(activationHeight);
			const receiver = await env.keys.deriveNextKey(212);
			const internal = await env.keys.deriveNextKey(212);
			const addr = newAddress({
				version,
				assetVersion: p.asset.version,
				genesis: p.asset.genesis,
				amount: 40n,
				scriptKey:
					version === 2 ? receiver.pubKey : bip86ScriptKey(receiver.pubKey),
				internalKey: internal.pubKey,
				proofCourierAddr:
					version === 2
						? 'authmailbox+universerpc://localhost:10029'
						: 'universerpc://localhost:10029',
				hrp: TapHrp.regtest
			});
			const template = fromAddresses([addr], 1);
			const [packet] = await createFundedPacketWithInputs(
				template,
				[input],
				env.keys
			);
			expect(packet.outputs.map((o) => o.amount)).to.deep.equal([60n, 40n]);
			expect(template.inputs[0].asset).to.equal(undefined);
			const change = packet.outputs.find(
				(o) => o.type === VOutputType.SplitRoot
			)!;
			expect(change.scriptKey.tweakedScriptKey).not.to.equal(undefined);
			if (version === 2) {
				const out = packet.outputs.find((o) => o.address)!;
				expect(
					out.scriptKey.pubKey.equals(
						deriveUniqueScriptKey(receiver.pubKey, assetId(p.asset))
					)
				).to.equal(true);
				expect(out.anchorOutputInternalKey!.equals(internal.pubKey)).to.equal(
					true
				);
				expect(out.altLeaves.length).to.equal(1);
			}
			prepareOutputAssets(packet);
			await signVirtualTransaction(packet, env.keys);
			const commitments = createOutputCommitments([packet], {
				noSTXOProofs: version === 0,
				spenderLeaves: version > 0
			});
			const anchor = prepareAnchoringTemplate([packet]);
			updateTaprootOutputKeys(anchor, packet, commitments);
			await env.wallet.broadcast(anchor.tx);
			const block = await env.chain.waitForConfirmation(anchor.tx);
			for (let i = 0; i < packet.outputs.length; i++) {
				const proof = createProofSuffix({
					finalTx: anchor.tx,
					template: anchor,
					block,
					vPkt: packet,
					outputCommitments: commitments,
					outIndex: i,
					noSTXOProofs: version === 0
				});
				const extended = decodeFile(encodeFile(file));
				appendProof(extended, proof);
				const verified = await verifyFile(extended, {
					headerVerifier: (h, n) => env.chain.verifyHeader(h, n),
					groupVerifier: async () => {},
					chainLookup: env.chain,
					activationHeight
				});
				expect(verified.asset.amount).to.equal(packet.outputs[i].amount);
			}
		});
	}

	it('binds chosen coins to every recipient asset, group, network and output field', async () => {
		const { env, p, input } = await minted();
		const receiver = await env.keys.deriveNextKey(212),
			internal = await env.keys.deriveNextKey(212);
		const addr = newAddress({
			genesis: p.asset.genesis,
			amount: 40n,
			scriptKey: bip86ScriptKey(receiver.pubKey),
			internalKey: internal.pubKey,
			proofCourierAddr: 'universerpc://localhost:10029',
			hrp: TapHrp.regtest
		});
		let derivations = 0;
		const ring: KeyRing = {
			isLocalKey: env.keys.isLocalKey.bind(env.keys),
			deriveNextKey: async (family: number) => {
				derivations++;
				return env.keys.deriveNextKey(family);
			}
		};
		const rejects = async (template: VPacket, code: string): Promise<void> => {
			try {
				await createFundedPacketWithInputs(template, [input], ring);
				expect.fail('funding should reject');
			} catch (error) {
				expect((error as { code: string }).code).equal(code);
			}
		};
		const wrong = newAddress({
			...addr,
			genesis: { ...p.asset.genesis, tag: 'different recipient asset' }
		});
		await rejects(
			fromAddresses([wrong], 1),
			AllocationErrorCode.AssetSpecifierMismatch
		);
		await rejects(
			fromAddresses([addr, wrong], 1),
			AllocationErrorCode.AssetSpecifierMismatch
		);
		const network = fromAddresses([addr], 1);
		network.chainParamsHrp = TapHrp.testnet3;
		await rejects(network, AllocationErrorCode.InvalidTemplate);
		const mutated = fromAddresses([addr], 1);
		mutated.outputs[1].anchorOutputInternalKey = receiver.pubKey;
		await rejects(mutated, AllocationErrorCode.InvalidTemplate);
		const wrongGroup = newAddress({
			...addr,
			version: 2,
			genesis: p.asset.genesis,
			groupKey: internal.pubKey,
			proofCourierAddr: 'authmailbox+universerpc://localhost:10029'
		});
		await rejects(
			fromAddresses([wrongGroup], 1),
			AllocationErrorCode.AssetSpecifierMismatch
		);
		expect(derivations).equal(0);
	});
	it('rejects missing, mixed, overdrawn and duplicate inputs without deriving keys', async () => {
		const { p } = await minted();
		const allocation = {
			type: AllocationType.ToRemote,
			amount: 100n,
			outputIndex: 0,
			genScriptKey: staticScriptKeyGen({ pubKey: p.asset.scriptKey })
		};
		expect(() =>
			distributeCoins([], [allocation], TapHrp.regtest, true, 1)
		).to.throw(AllocationErrorCode.MissingInputs);
		expect(() => distributeCoins([p], [], TapHrp.regtest, true, 1)).to.throw(
			AllocationErrorCode.MissingAllocations
		);
		expect(() =>
			distributeCoins(
				[p],
				[{ ...allocation, amount: 101n }],
				TapHrp.regtest,
				true,
				1
			)
		).to.throw(AllocationErrorCode.SumMismatch);
		expect(() =>
			distributeCoins(
				[p, p],
				[{ ...allocation, amount: 200n }],
				TapHrp.regtest,
				true,
				1
			)
		).to.throw('ERR_TAPSEND_DUPLICATE_INPUT');
		const other = { ...p, asset: copyAsset(p.asset) };
		other.asset.genesis.tag = 'different';
		expect(() =>
			distributeCoins(
				[p, other],
				[{ ...allocation, amount: 200n }],
				TapHrp.regtest,
				true,
				1
			)
		).to.throw(AllocationErrorCode.InputGroupMismatch);
	});

	it('rejects uint64 overflow and missing commitments', async () => {
		const { p } = await minted();
		const template = {
			inputs: [],
			outputs: [],
			chainParamsHrp: TapHrp.regtest,
			version: 1
		};
		expect(() => allocationsFromTemplate(template, 1n)).to.throw(
			AllocationErrorCode.InvalidTemplate
		);
		const a = {
			type: AllocationType.ToRemote,
			amount: 1n << 64n,
			outputIndex: 0,
			genScriptKey: staticScriptKeyGen({ pubKey: p.asset.scriptKey })
		};
		expect(() => distributeCoins([p], [a], TapHrp.regtest, true, 1)).to.throw(
			AllocationErrorCode.InvalidAmount
		);
		expect(() => assignOutputCommitments([a], new Map())).to.throw(
			AllocationErrorCode.MissingCommitment
		);
	});

	it('constructs complete non-asset tapscript exclusions including a branch', async () => {
		const { p } = await minted();
		const internalKey = p.inclusionProof.internalKey;
		const leaves = [
			{ script: Buffer.from([0x51]) },
			{ script: Buffer.from([0x52]) }
		];
		const root = tapBranchHash(
			...(leaves.map((l) =>
				tapscriptPreimageTapHash(preimageFromLeaf(l.script))
			) as [Buffer, Buffer])
		);
		const expected = taprootOutputKey(internalKey, root)
			.subarray(1)
			.toString('hex');
		const proof = createTapscriptProof(leaves);
		const keys = taprootProofDeriveByTapscriptProof({
			outputIndex: 1,
			internalKey,
			tapscriptProof: proof,
			unknownOddTypes: []
		});
		expect(keys.subarray(1).toString('hex')).to.equal(expected);
		const generator = nonAssetExclusionProofs([
			{
				type: AllocationType.NoAssets,
				amount: 0n,
				outputIndex: 1,
				internalKey,
				nonAssetLeaves: leaves
			}
		]);
		const exclusions = generator({
			asset: p.asset,
			anchorTx: p.anchorTx,
			outputs: [],
			outputIndex: 0,
			isAnchor: () => false
		});
		expect(exclusions).to.have.length(1);
		expect(exclusions[0].tapscriptProof).to.deep.equal(proof);
	});
});
