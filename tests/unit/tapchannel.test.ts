import { expect } from 'chai';
import { assetId, AssetType } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import {
	decodeFile,
	encodeFile,
	appendProof,
	fileLastProof,
	type File
} from '../../src/proof/file';
import { proofOutPoint, type Proof } from '../../src/proof/proof';
import type { MsgTx } from '../../src/proof/tx';
import { taprootOutputKey } from '../../src/proof/taproot';
import { verifyFile } from '../../src/proof/verify';
import { keyFromRecord } from '../../src/tapgarden/genesis';
import { toPsbtKeyDescriptor } from '../../src/keychain';
import {
	setInputAsset,
	VPacketVersion,
	type VOutputScriptKey
} from '../../src/tappsbt';
import {
	AllocationType,
	distributeCoins,
	signVirtualTransaction,
	createOutputCommitments,
	prepareAnchoringTemplate,
	prepareOutputAssets,
	updateTaprootOutputKeys,
	createProofSuffix,
	TapsendErrorCode,
	type Allocation
} from '../../src/tapsend';
import {
	addTweakWithIndex,
	assetSignature,
	buildCommitment,
	jointFundingScript,
	jointCommitmentDigests,
	completeJointCommitment,
	buildCooperativeClose,
	buildCooperativeCloseLayout,
	prepareAssetSweep,
	commitAssetSweep,
	finalizeAssetSweep,
	reanchorCommitment,
	channelFundingScriptKey,
	channelFundingScriptTree,
	channelFundingSpendWitness,
	createScriptTree,
	finalizeCommitmentProofs,
	finalizeSecondLevelHtlc,
	fakeCommitTx,
	prepareSecondLevelHtlc,
	scriptKeyTweakFromHtlcIndex,
	setPacketWitnesses,
	signatureWitness,
	virtualSigningRequest,
	verifyVirtualSignature,
	tweakHtlcTree,
	sortAllocations,
	customCommitSort,
	computeView,
	signCommitVirtualPackets,
	TapchannelErrorCode,
	toCommitment,
	tweakPubKeyWithIndex,
	validatePacketWitnesses,
	validateViewAssetIds,
	verifyAssetSignature,
	type HtlcDescriptor
} from '../../src/tapchannel';
import { TapError } from '../../src/errors';
import { tapBranchHash, tapLeafHash } from '../../src/tapscript/sighash';
import { newEnv, type Env } from './tapgarden_fixtures';
import { encodeAssetBalances } from '../../src/lightning/htlc';
import { HtlcRecordType } from '../../src/lightning/htlc';
import {
	decodeCommitment,
	encodeCommitment,
	type AuxShutdownMsg
} from '../../src/tapchannelmsg';
import closeLayoutVectors from '../fixtures/tapchannel-close-layout.json';

const pub = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const hrp = 'taprt';
const trueLeaf = { leafVersion: 0xc0, script: Buffer.from([0x51]) };

interface Funded {
	env: Env;
	file: File;
	proof: Proof;
	context: Parameters<typeof verifyFile>[1];
}

const fund = async (stxo = false): Promise<Funded> => {
	const env = newEnv(stxo ? { activationHeight: 1 } : {});
	await env.minter.queue({
		name: 'channel-assets',
		type: AssetType.Normal,
		amount: 1000n
	});
	const minted = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(minted.batchId);
	const [owned] = await env.minter.listAssets();
	const file = decodeFile(
		await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		)
	);
	const initial = fileLastProof(file);
	const fundingTree = createScriptTree(pub(2), [trueLeaf]);
	const allocation: Allocation = {
		type: AllocationType.ToLocal,
		amount: 1000n,
		outputIndex: 0,
		assetVersion: 1,
		internalKey: fundingTree.internalKey,
		nonAssetLeaves: fundingTree.leaves,
		genScriptKey: (): VOutputScriptKey => ({
			pubKey: channelFundingScriptKey()
		})
	};
	const [packet] = distributeCoins(
		[initial],
		[allocation],
		hrp,
		true,
		VPacketVersion.V1
	);
	setInputAsset(packet, 0, initial.asset, {
		rawKey: toPsbtKeyDescriptor(keyFromRecord(owned.scriptKeyDescriptor!)),
		tweak: Buffer.alloc(0)
	});
	prepareOutputAssets(packet);
	await signVirtualTransaction(packet, env.keys);
	const commitments = createOutputCommitments([packet], {
		noSTXOProofs: !stxo,
		spenderLeaves: stxo
	});
	const template = prepareAnchoringTemplate([packet]);
	template.tx.txOut[0].value = 50000n;
	updateTaprootOutputKeys(template, packet, commitments);
	await env.wallet.broadcast(template.tx);
	const block = await env.chain.waitForConfirmation(template.tx);
	const proof = createProofSuffix({
		finalTx: template.tx,
		template,
		block,
		vPkt: packet,
		outputCommitments: commitments,
		outIndex: 0,
		noSTXOProofs: !stxo
	});
	appendProof(file, proof);
	const context = {
		headerVerifier: (
			header: Parameters<typeof env.chain.verifyHeader>[0],
			height: number
		): Promise<void> => env.chain.verifyHeader(header, height),
		groupVerifier: async (): Promise<void> => undefined,
		chainLookup: env.chain,
		...(stxo ? { activationHeight: 1 } : {})
	};
	await verifyFile(file, context);
	return { env, file, proof, context };
};

const allocation = (
	type: number,
	amount: bigint,
	index: number,
	key: number,
	htlcIndex?: bigint
): Allocation => {
	const tree = createScriptTree(pub(key), [trueLeaf]);
	const assetTree =
		htlcIndex === undefined ? tree : tweakHtlcTree(tree, htlcIndex);
	return {
		type,
		amount,
		outputIndex: index,
		assetVersion: 1,
		internalKey: tree.internalKey,
		genScriptKey: (): VOutputScriptKey => ({
			pubKey: Buffer.concat([
				Buffer.from([2]),
				assetTree.taprootKey.subarray(1)
			])
		}),
		nonAssetLeaves: tree.leaves,
		btcAmount: 1000n + BigInt(index),
		sortTaprootKeyBytes: tree.taprootKey.subarray(1),
		sortCltv: 0,
		htlcIndex
	};
};

describe('native asset channel commitments', () => {
	for (const bitcoinLeaves of [
		undefined,
		[],
		[trueLeaf],
		[
			trueLeaf,
			{
				leafVersion: 0xc0,
				script: Buffer.from([0x60, 0xb2, 0x75, 0x51])
			}
		]
	])
		it(`sweeps a confirmed asset balance with ${
			bitcoinLeaves === undefined ? 'no' : bitcoinLeaves.length
		} Bitcoin-only leaves without losing provenance`, async () => {
			const { env, file, proof, context } = await fund(true);
			const local = {
				...allocation(AllocationType.ToLocal, 700n, 0, 3),
				splitRoot: true
			};
			const remote = allocation(AllocationType.ToRemote, 300n, 1, 4);
			const bundle = buildCommitment({
				fundingProofs: [proof],
				fundingOutpoint: proofOutPoint(proof),
				allocations: [local, remote],
				chainParamsHrp: hrp,
				stxo: true,
				spender: true
			});
			await env.wallet.broadcast(bundle.template.tx);
			const block = await env.chain.waitForConfirmation(bundle.template.tx);
			const confirmed = finalizeCommitmentProofs(
				bundle,
				bundle.template.tx,
				block
			);
			const input = confirmed.localAssets[0].proof;
			const sweep = prepareAssetSweep({
				proofs: [input],
				chainParamsHrp: hrp,
				internalKey: pub(10),
				genScriptKey: (): VOutputScriptKey => ({ pubKey: pub(11) }),
				outputIndex: 0,
				bitcoinValue: 800n,
				lockTime: 0n,
				relativeLockTime: 0n,
				stxo: true,
				spender: true
			});
			const tree = createScriptTree(pub(3), [trueLeaf]);
			setPacketWitnesses(sweep.packets[0], [
				[trueLeaf.script, tree.controlBlocks[0]]
			]);
			const committed = commitAssetSweep(sweep);
			const tx = fakeCommitTx(proofOutPoint(input), [committed.allocation]);
			const noAssets: Allocation[] = [];
			if (bitcoinLeaves !== undefined) {
				const bitcoinTree = bitcoinLeaves.length
					? createScriptTree(pub(12), bitcoinLeaves)
					: {
							internalKey: pub(12),
							taprootKey: taprootOutputKey(pub(12), Buffer.alloc(0))
						};
				noAssets.push({
					type: AllocationType.NoAssets,
					amount: 0n,
					outputIndex: 1,
					assetVersion: 1,
					internalKey: bitcoinTree.internalKey,
					nonAssetLeaves: bitcoinLeaves,
					sortTaprootKeyBytes: bitcoinTree.taprootKey.subarray(1),
					btcAmount: 500n
				});
				tx.txOut.push({
					value: 500n,
					pkScript: Buffer.concat([
						Buffer.from([0x51, 0x20]),
						bitcoinTree.taprootKey.subarray(1)
					])
				});
			}
			await env.wallet.broadcast(tx);
			const sweepBlock = await env.chain.waitForConfirmation(tx);
			const [suffix] = finalizeAssetSweep(
				committed,
				tx,
				sweepBlock,
				new Map(),
				noAssets
			);
			appendProof(file, input);
			appendProof(file, suffix);
			await verifyFile(file, context);
			expect(suffix.asset.amount).to.equal(700n);
			expect(suffix.exclusionProofs).to.have.length(noAssets.length);
			if (bitcoinLeaves?.length) {
				expect(() =>
					finalizeAssetSweep(committed, tx, sweepBlock, new Map(), [
						{ ...noAssets[0], nonAssetLeaves: [] }
					])
				).to.throw('pays to another key');
			}
		});
	async function fundGroup(fundingScriptKey: (id: Buffer) => Buffer) {
		const env = newEnv({ activationHeight: 1 });
		const mint = async (
			name: string,
			amount: bigint,
			groupKey?: Buffer
		): Promise<{
			record: Awaited<ReturnType<Env['minter']['listAssets']>>[number];
			file: File;
		}> => {
			await env.minter.queue({
				name,
				type: AssetType.Normal,
				amount,
				...(groupKey ? { groupKey } : { newGroup: true })
			});
			const batch = await env.minter.finalize({ feeRate: 1 });
			await env.minter.waitForConfirmation(batch.batchId);
			const record = (await env.minter.listAssets()).find(
				(item) => item.name === name
			)!;
			const file = decodeFile(
				await env.minter.exportProof(
					Buffer.from(record.assetId, 'hex'),
					Buffer.from(record.scriptKey, 'hex')
				)
			);
			return { record, file };
		};
		const first = await mint('recovery issue one', 400n);
		const group = Buffer.from(first.record.groupKey!, 'hex');
		const second = await mint('recovery issue two', 600n, group);
		const byId = new Map(
			[first, second].map((item) => [item.record.assetId, item])
		);
		const context = {
			activationHeight: 1,
			chainLookup: env.chain,
			headerVerifier: env.chain.verifyHeader.bind(env.chain),
			groupVerifier: async (key: Buffer): Promise<void> => {
				expect(key).to.deep.equal(group);
				expect(await env.stores.assets.getGroup(key.toString('hex'))).to.exist;
			}
		};
		const tree = createScriptTree(pub(2), [trueLeaf]);
		const funding = distributeCoins(
			[first, second].map((item) => fileLastProof(item.file)),
			[
				{
					type: AllocationType.ToLocal,
					amount: 1000n,
					outputIndex: 0,
					assetVersion: 1,
					internalKey: tree.internalKey,
					nonAssetLeaves: tree.leaves,
					genScriptKey: (id): VOutputScriptKey => ({
						pubKey: fundingScriptKey(id)
					})
				}
			],
			hrp,
			true,
			VPacketVersion.V1
		);
		for (const packet of funding) {
			const owned = byId.get(packet.inputs[0].prevId.id.toString('hex'))!;
			setInputAsset(packet, 0, fileLastProof(owned.file).asset, {
				rawKey: toPsbtKeyDescriptor(
					keyFromRecord(owned.record.scriptKeyDescriptor!)
				),
				tweak: Buffer.alloc(0)
			});
			prepareOutputAssets(packet);
			await signVirtualTransaction(packet, env.keys);
		}
		const roots = createOutputCommitments(funding, {
			noSTXOProofs: false,
			spenderLeaves: true
		});
		const template = prepareAnchoringTemplate(funding);
		template.tx.txOut[0].value = 50000n;
		for (const packet of funding)
			updateTaprootOutputKeys(template, packet, roots);
		await env.wallet.broadcast(template.tx);
		const block = await env.chain.waitForConfirmation(template.tx);
		const proofs = funding.map((packet) => {
			const suffix = createProofSuffix({
				finalTx: template.tx,
				template,
				block,
				vPkt: packet,
				outputCommitments: roots,
				outIndex: 0,
				noSTXOProofs: false
			});
			appendProof(
				byId.get(assetId(suffix.asset).toString('hex'))!.file,
				suffix
			);
			return suffix;
		});
		return { env, first, second, byId, context, proofs };
	}

	it('binds each issuance to its exact directional HTLC in the jointly signed commitment', async () => {
		const firstKey = pub(1).subarray(1),
			secondKey = pub(2).subarray(1);
		const { first, second, proofs } = await fundGroup(
			() => jointFundingScript(firstKey, secondKey).scriptKey
		);
		const req = {
			fundingProofs: proofs,
			fundingOutpoint: proofOutPoint(proofs[0]),
			firstKey,
			secondKey,
			chainParamsHrp: hrp,
			stxo: true,
			spender: true,
			allocations: [
				allocation(AllocationType.ToLocal, 200n, 0, 5),
				allocation(AllocationType.ToRemote, 300n, 1, 6),
				{
					...allocation(AllocationType.HtlcOutgoing, 200n, 2, 7),
					htlcIndex: 0n
				},
				{
					...allocation(AllocationType.HtlcIncoming, 300n, 3, 8),
					htlcIndex: 0n
				}
			].map((a) => ({ ...a, assetVersion: 1 })),
			balances: [
				{
					assetId: Buffer.from(first.record.assetId, 'hex'),
					local: 50n,
					remote: 50n,
					htlcs: [
						{ outputIndex: 2, amount: 100n },
						{ outputIndex: 3, amount: 200n }
					]
				},
				{
					assetId: Buffer.from(second.record.assetId, 'hex'),
					local: 150n,
					remote: 250n,
					htlcs: [
						{ outputIndex: 2, amount: 100n },
						{ outputIndex: 3, amount: 100n }
					]
				}
			]
		};
		const digest = jointCommitmentDigests(req);
		const shares = digest.map(({ assetId: issuanceId, sigHash }) => ({
			assetId: issuanceId,
			firstSignature: Buffer.from(
				ecc.signSchnorr(sigHash, Buffer.alloc(32, 1))
			),
			secondSignature: Buffer.from(
				ecc.signSchnorr(sigHash, Buffer.alloc(32, 2))
			)
		}));
		const signed = completeJointCommitment(req, shares);
		for (const [amounts, outputs] of [
			[[100n, 100n], signed.commitment.outgoingHtlcAssets],
			[[200n, 100n], signed.commitment.incomingHtlcAssets]
		] as const) {
			for (const [i, b] of req.balances.entries())
				expect(
					outputs.get(0n)!.find((o) => o.assetId.equals(b.assetId))?.amount
				).to.equal(amounts[i]);
		}
		const wrong = {
			...req,
			balances: req.balances.map((b, i) => ({
				...b,
				htlcs: b.htlcs.map((h, j) => ({
					...h,
					amount: h.amount + BigInt(i === j ? 1 : -1)
				}))
			}))
		};
		expect(() => completeJointCommitment(wrong, shares)).to.throw();
		for (const outputIndex of [0, 4])
			expect(() =>
				jointCommitmentDigests({
					...req,
					balances: req.balances.map((b) => ({
						...b,
						htlcs: [{ outputIndex, amount: 300n }]
					}))
				})
			).to.throw();
	});

	for (const holder of ['initiator', 'acceptor'] as const)
		it(`requires both virtual signatures for every issuance of the ${holder}'s state-zero exit`, async () => {
			const firstKey = pub(1).subarray(1);
			const secondKey = pub(2).subarray(1);
			const script = jointFundingScript(firstKey, secondKey);
			const { env, first, second, proofs, byId, context } = await fundGroup(
				() => script.scriptKey
			);
			const balances = [
				{
					assetId: Buffer.from(first.record.assetId, 'hex'),
					local: 76n,
					remote: 324n
				},
				{
					assetId: Buffer.from(second.record.assetId, 'hex'),
					local: 355n,
					remote: 245n
				}
			];
			const keyIndex = holder === 'initiator' ? 5 : 10;
			const allocations = [
				{
					...allocation(AllocationType.ToLocal, 431n, 0, keyIndex),
					splitRoot: true
				},
				allocation(AllocationType.ToRemote, 569n, 1, keyIndex + 1)
			];
			const request = {
				fundingProofs: proofs,
				fundingOutpoint: proofOutPoint(proofs[0]),
				allocations,
				chainParamsHrp: hrp,
				stxo: true,
				spender: true,
				firstKey,
				secondKey,
				balances
			};
			const digests = jointCommitmentDigests(request);
			expect(
				digests.map(({ assetId: id }) => id.toString('hex'))
			).to.have.members([first.record.assetId, second.record.assetId]);
			const signatures = digests.map(({ assetId: id, sigHash }) => ({
				assetId: id,
				firstSignature: Buffer.from(
					ecc.signSchnorr(sigHash, Buffer.alloc(32, 1), Buffer.alloc(32))
				),
				secondSignature: Buffer.from(
					ecc.signSchnorr(sigHash, Buffer.alloc(32, 2), Buffer.alloc(32))
				)
			}));
			const [a, b] = signatures;
			expect(() => completeJointCommitment(request, [a])).to.throw();
			expect(() => completeJointCommitment(request, [a, a])).to.throw();
			expect(() =>
				completeJointCommitment(request, [
					a,
					{ ...b, firstSignature: a.firstSignature }
				])
			).to.throw();
			expect(() =>
				completeJointCommitment(request, [
					{ ...a, secondSignature: Buffer.alloc(64) },
					b
				])
			).to.throw();
			expect(() =>
				jointCommitmentDigests({ ...request, secondKey: pub(3).subarray(1) })
			).to.throw();
			expect(() =>
				jointCommitmentDigests({
					...request,
					fundingOutpoint: { ...request.fundingOutpoint, index: 1 }
				})
			).to.throw();
			const [one, two] = balances;
			expect(() =>
				jointCommitmentDigests({
					...request,
					balances: [
						{ ...one, local: 75n },
						{ ...two, local: 356n }
					]
				})
			).to.throw();
			expect(() =>
				completeJointCommitment(
					{
						...request,
						balances: [
							{ ...one, local: 75n, remote: 325n },
							{ ...two, local: 356n, remote: 244n }
						]
					},
					signatures
				)
			).to.throw();
			expect(() =>
				completeJointCommitment(
					{
						...request,
						allocations: [
							allocations[0],
							allocation(AllocationType.ToRemote, 569n, 1, 19)
						]
					},
					signatures
				)
			).to.throw();
			const signed = completeJointCommitment(request, signatures);
			for (const packet of signed.packets) validatePacketWitnesses(packet);
			await env.wallet.broadcast(signed.template.tx);
			const confirmed = finalizeCommitmentProofs(
				signed,
				signed.template.tx,
				await env.chain.waitForConfirmation(signed.template.tx)
			);
			for (const [side, outputs] of [
				['local', confirmed.localAssets],
				['remote', confirmed.remoteAssets]
			] as const) {
				expect(outputs).to.have.length(2);
				for (const { assetId: id, proof } of outputs) {
					const file = decodeFile(
						encodeFile(byId.get(id.toString('hex'))!.file)
					);
					appendProof(file, proof);
					await verifyFile(file, context);
					expect(proof.asset.amount).equal(
						balances.find((row) => row.assetId.equals(id))![side]
					);
				}
			}
		});

	it('recovers each issuance from a historical to_local output through its revocation leaf', async () => {
		const { env, first, second, byId, context, proofs } = await fundGroup(
			channelFundingScriptKey
		);
		// A past commitment in this in-memory chain, with its already available
		// revocation key. The two original issuances share its to_local output.
		const delayed = pub(3),
			revocation = pub(8);
		const revokeScript = Buffer.concat([
			Buffer.from([32]),
			delayed.subarray(1),
			Buffer.from([0x75, 32]),
			revocation.subarray(1),
			Buffer.from([0xac])
		]);
		const revokeTree = createScriptTree(pub(4), [
			trueLeaf,
			{ leafVersion: 0xc0, script: revokeScript }
		]);
		const owned = {
			...allocation(AllocationType.ToLocal, 1000n, 0, 4),
			splitRoot: true,
			nonAssetLeaves: revokeTree.leaves,
			genScriptKey: (): VOutputScriptKey => ({
				pubKey: Buffer.concat([
					Buffer.from([2]),
					revokeTree.taprootKey.subarray(1)
				])
			})
		};
		const historical = buildCommitment({
			fundingProofs: proofs,
			fundingOutpoint: proofOutPoint(proofs[0]),
			allocations: [owned],
			chainParamsHrp: hrp,
			stxo: true,
			spender: true
		});
		await env.wallet.broadcast(historical.template.tx);
		const confirmed = finalizeCommitmentProofs(
			historical,
			historical.template.tx,
			await env.chain.waitForConfirmation(historical.template.tx)
		);
		const sweep = prepareAssetSweep({
			proofs: confirmed.localAssets.map((out) => out.proof),
			chainParamsHrp: hrp,
			internalKey: pub(10),
			genScriptKey: (id) => ({
				pubKey:
					byId.get(id.toString('hex'))!.record.assetId === first.record.assetId
						? pub(11)
						: pub(12)
			}),
			outputIndex: 0,
			bitcoinValue: 800n,
			lockTime: 0n,
			relativeLockTime: 0n,
			stxo: true,
			spender: true
		});
		for (const packet of sweep.packets) {
			const request = virtualSigningRequest(
				packet,
				0,
				revocation,
				0,
				revokeScript
			);
			const signature = Buffer.from(
				ecc.signSchnorr(request.sigHash, Buffer.alloc(32, 8), Buffer.alloc(32))
			);
			setPacketWitnesses(packet, [
				[
					signatureWitness(request, signature),
					revokeScript,
					revokeTree.controlBlocks[1]
				]
			]);
		}
		const claim = commitAssetSweep(sweep);
		const tx = fakeCommitTx(proofOutPoint(confirmed.localAssets[0].proof), [
			claim.allocation
		]);
		await env.wallet.broadcast(tx);
		const imported = finalizeAssetSweep(
			claim,
			tx,
			await env.chain.waitForConfirmation(tx)
		);
		expect(imported).to.have.length(2);
		const recovered = new Map<string, bigint>();
		for (const suffix of imported) {
			const id = assetId(suffix.asset).toString('hex'),
				source = byId.get(id)!;
			appendProof(
				source.file,
				confirmed.localAssets.find((out) => out.assetId.toString('hex') === id)!
					.proof
			);
			appendProof(source.file, suffix);
			const file = decodeFile(encodeFile(source.file));
			await verifyFile(file, context);
			recovered.set(id, fileLastProof(file).asset.amount);
		}
		expect(recovered).to.deep.equal(
			new Map([
				[first.record.assetId, 400n],
				[second.record.assetId, 600n]
			])
		);
	});

	it('builds asset-specific OP_TRUE trees and index tweaks without private keys', () => {
		const a = channelFundingScriptTree();
		const b = channelFundingScriptTree(Buffer.alloc(32, 1));
		expect(a.leaves).to.have.length(1);
		expect(b.leaves).to.have.length(2);
		expect(a.taprootKey.equals(b.taprootKey)).to.equal(false);
		expect(channelFundingSpendWitness()).to.deep.equal([
			a.leaves[0].script,
			a.controlBlocks[0]
		]);
		expect(scriptKeyTweakFromHtlcIndex(0n).readBigUInt64BE(24)).to.equal(1n);
		expect(
			scriptKeyTweakFromHtlcIndex(0xffffffffffffffffn).readBigUInt64BE(24)
		).to.equal(1n);
		expect(() => scriptKeyTweakFromHtlcIndex(-1n)).to.throw();
	});

	for (const stxo of [false, true])
		it(`mints, funds, persists and confirms both commitment balances with STXO ${stxo}`, async () => {
			const { env, file, proof, context } = await fund(stxo);
			const local = {
				...allocation(AllocationType.ToLocal, 700n, 0, 3),
				splitRoot: true
			};
			const remote = allocation(AllocationType.ToRemote, 300n, 1, 4);
			const bundle = buildCommitment({
				fundingProofs: [proof],
				fundingOutpoint: proofOutPoint(proof),
				allocations: [local, remote],
				chainParamsHrp: hrp,
				stxo,
				spender: stxo
			});
			expect(bundle.commitment.localAssets[0].amount).to.equal(700n);
			expect(bundle.commitment.remoteAssets[0].amount).to.equal(300n);
			expect(bundle.commitment.auxLeaves.localAuxLeaf).not.to.equal(undefined);
			const tx = {
				...bundle.template.tx,
				lockTime: 0x20000001,
				txIn: bundle.template.tx.txIn.map((input) => ({
					...input,
					sequence: 0x80000000,
					witness: [Buffer.alloc(64, 9)]
				}))
			};
			const reordered = { ...tx, txOut: [...tx.txOut].reverse() };
			customCommitSort(reordered, [0, 0], [0n, 0n], bundle.allocations);
			expect(reordered.txOut).to.deep.equal(tx.txOut);
			await env.wallet.broadcast(tx);
			const block = await env.chain.waitForConfirmation(tx);
			const confirmed = finalizeCommitmentProofs(bundle, tx, block);
			const restored = reanchorCommitment(
				decodeCommitment(encodeCommitment(bundle.commitment)),
				tx,
				block
			);
			expect(encodeCommitment(restored)).to.deep.equal(
				encodeCommitment(confirmed)
			);
			for (const output of [
				...confirmed.localAssets,
				...confirmed.remoteAssets
			]) {
				const branch = decodeFile(encodeFile(file));
				appendProof(branch, output.proof);
				await verifyFile(branch, context);
			}
			const altered = {
				...tx,
				txOut: tx.txOut.map((output, i) => ({
					...output,
					value: output.value + BigInt(i === 0)
				}))
			};
			expect(() => finalizeCommitmentProofs(bundle, altered, block)).to.throw(
				'confirmed commitment output differs'
			);
			expect(() =>
				buildCommitment({
					fundingProofs: [proof, proof],
					fundingOutpoint: proofOutPoint(proof),
					allocations: [local, remote],
					chainParamsHrp: hrp,
					stxo,
					spender: stxo
				})
			).to.throw('consolidate');
		});

	it('prepares indexed second-level spends and validates signed script witnesses', async () => {
		const { env, proof, file, context } = await fund();
		const signingKey = pub(8);
		const script = Buffer.concat([
			Buffer.from([32]),
			signingKey.subarray(1),
			Buffer.from([0xac])
		]);
		const tree = createScriptTree(pub(5), [{ leafVersion: 0xc0, script }]);
		const assetTree = tweakHtlcTree(tree, 7n);
		const htlc = {
			...allocation(AllocationType.HtlcOutgoing, 1000n, 0, 5, 7n),
			nonAssetLeaves: tree.leaves,
			genScriptKey: (): VOutputScriptKey => ({
				pubKey: Buffer.concat([
					Buffer.from([2]),
					assetTree.taprootKey.subarray(1)
				])
			})
		};
		const bundle = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [htlc],
			chainParamsHrp: hrp,
			stxo: false,
			spender: false
		});
		await env.wallet.broadcast(bundle.template.tx);
		const commitBlock = await env.chain.waitForConfirmation(bundle.template.tx);
		const confirmedCommitment = finalizeCommitmentProofs(
			bundle,
			bundle.template.tx,
			commitBlock
		);
		const second = prepareSecondLevelHtlc({
			assets: confirmedCommitment.outgoingHtlcAssets.get(7n)!,
			commitTx: bundle.template.tx,
			htlcIndex: 7n,
			tree: createScriptTree(pub(6), [trueLeaf]),
			bitcoinValue: 800n,
			sequence: 1,
			lockTime: 0,
			chainParamsHrp: hrp,
			stxo: false,
			spender: false
		});
		const packet = second.packets[0];
		const request = virtualSigningRequest(packet, 0, signingKey, 0, script);
		const sig = Buffer.from(
			ecc.signSchnorr(request.sigHash, Buffer.alloc(32, 8), Buffer.alloc(32))
		);
		verifyVirtualSignature(request, sig);
		setPacketWitnesses(packet, [
			[signatureWitness(request, sig), script, assetTree.controlBlocks[0]]
		]);
		expect(packet.outputs[0].asset!.prevWitnesses[0].txWitness).to.have.length(
			3
		);
		expect(() => verifyVirtualSignature(request, Buffer.alloc(64))).to.throw(
			'invalid virtual Schnorr'
		);
		expect(() =>
			setPacketWitnesses(packet, [[sig, script, tree.controlBlocks[0]]])
		).to.throw();
		const secondTx = fakeCommitTx(packet.inputs[0].prevId.outPoint, [
			second.allocation
		]);
		secondTx.txIn[0].sequence = 1;
		await env.wallet.broadcast(secondTx);
		const secondBlock = await env.chain.waitForConfirmation(secondTx);
		const [secondProof] = finalizeSecondLevelHtlc(
			second,
			secondTx,
			secondBlock
		);
		appendProof(file, confirmedCommitment.outgoingHtlcAssets.get(7n)![0].proof);
		appendProof(file, secondProof);
		await verifyFile(file, context);
	});

	for (const stxo of [false, true])
		for (const separate of [false, true])
			it(`settles and cooperatively closes exact balances with STXO ${stxo}, separate anchors ${separate}`, async () => {
				const { env, file, proof, context } = await fund(stxo);
				const bundle = buildCommitment({
					fundingProofs: [proof],
					fundingOutpoint: proofOutPoint(proof),
					allocations: [
						{
							...allocation(AllocationType.ToLocal, 250n, 0, 3),
							splitRoot: true
						},
						allocation(AllocationType.ToRemote, 750n, 1, 4)
					],
					chainParamsHrp: hrp,
					stxo,
					spender: stxo
				});
				const shutdown = (key: number): AuxShutdownMsg => ({
					btcInternalKey: pub(key),
					assetInternalKey: pub(key + 1),
					scriptKeys: new Map([
						[
							bundle.commitment.localAssets[0].assetId.toString('hex'),
							pub(key + 2)
						]
					])
				});
				const close = separate
					? buildCooperativeCloseLayout({
							fundingProofs: [proof],
							commitment: bundle.commitment,
							local: {
								shutdown: shutdown(11),
								bitcoinValue: 1400n,
								dustLimit: 354n
							},
							remote: {
								shutdown: shutdown(14),
								bitcoinValue: 1400n,
								dustLimit: 354n
							},
							chainParamsHrp: hrp,
							stxo,
							spender: stxo
						})
					: buildCooperativeClose({
							fundingProofs: [proof],
							commitment: bundle.commitment,
							local: {
								shutdown: shutdown(11),
								outputIndex: 0,
								bitcoinValue: 1400n
							},
							remote: {
								shutdown: shutdown(14),
								outputIndex: 1,
								bitcoinValue: 1400n
							},
							chainParamsHrp: hrp,
							stxo,
							spender: stxo
						});
				if (separate) {
					for (const vector of closeLayoutVectors.cases) {
						const layout = buildCooperativeCloseLayout({
							fundingProofs: [proof],
							commitment: bundle.commitment,
							local: {
								shutdown: shutdown(11),
								bitcoinValue: BigInt(vector.localValue),
								dustLimit: BigInt(vector.localDust)
							},
							remote: {
								shutdown: shutdown(14),
								bitcoinValue: 1400n,
								dustLimit: 354n
							},
							chainParamsHrp: hrp,
							stxo,
							spender: stxo
						});
						expect(
							layout.allocations.map((closeAllocation) => ({
								index: closeAllocation.outputIndex,
								type: closeAllocation.type,
								bitcoinValue: closeAllocation.btcAmount!.toString(),
								internalKey: closeAllocation.internalKey!.toString('hex'),
								sortKey: closeAllocation.sortTaprootKeyBytes!.toString('hex')
							}))
						).to.deep.equal(vector.outputs);
					}
					expect(
						close.template.tx.txOut.map((output) => output.value)
					).to.deep.equal([400n, 400n, 1000n, 1000n]);
					const reversed = buildCooperativeCloseLayout({
						fundingProofs: [proof],
						commitment: {
							...bundle.commitment,
							localAssets: bundle.commitment.remoteAssets,
							remoteAssets: bundle.commitment.localAssets
						},
						local: {
							shutdown: shutdown(14),
							bitcoinValue: 1400n,
							dustLimit: 354n
						},
						remote: {
							shutdown: shutdown(11),
							bitcoinValue: 1400n,
							dustLimit: 354n
						},
						chainParamsHrp: hrp,
						stxo,
						spender: stxo
					});
					expect(reversed.template.tx).to.deep.equal(close.template.tx);
					const boundary = buildCooperativeCloseLayout({
						fundingProofs: [proof],
						commitment: bundle.commitment,
						local: {
							shutdown: shutdown(11),
							bitcoinValue: 1400n,
							dustLimit: 400n
						},
						remote: {
							shutdown: shutdown(14),
							bitcoinValue: 1400n,
							dustLimit: 354n
						},
						chainParamsHrp: hrp,
						stxo,
						spender: stxo
					});
					expect(
						boundary.template.tx.txOut.map((output) => output.value)
					).to.deep.equal([400n, 1000n, 1400n]);
					expect(boundary.localBitcoinOutputIndex).to.equal(undefined);
					expect(boundary.localAssetOutputIndex).to.equal(2);
					// A limit under what a taproot output must hold to be
					// relayed brings no smaller output: up to 329 satoshis the
					// rest stays on the asset output.
					const floor = (bitcoinValue: bigint): bigint[] =>
						buildCooperativeCloseLayout({
							fundingProofs: [proof],
							commitment: bundle.commitment,
							local: {
								shutdown: shutdown(11),
								bitcoinValue,
								dustLimit: 100n
							},
							remote: {
								shutdown: shutdown(14),
								bitcoinValue: 1400n,
								dustLimit: 354n
							},
							chainParamsHrp: hrp,
							stxo,
							spender: stxo
						}).template.tx.txOut.map((output) => output.value);
					expect(floor(1329n)).to.deep.equal([400n, 1000n, 1329n]);
					expect(floor(1330n)).to.deep.equal([330n, 400n, 1000n, 1000n]);
				}
				const persisted = decodeCommitment(encodeCommitment(close.commitment));
				await env.wallet.broadcast(close.template.tx);
				const block = await env.chain.waitForConfirmation(close.template.tx);
				const confirmed = reanchorCommitment(
					persisted,
					close.template.tx,
					block
				);
				expect(confirmed.localAssets[0].amount).to.equal(250n);
				expect(confirmed.remoteAssets[0].amount).to.equal(750n);
				for (const output of [
					...confirmed.localAssets,
					...confirmed.remoteAssets
				]) {
					const branch = decodeFile(encodeFile(file));
					appendProof(branch, output.proof);
					await verifyFile(branch, context);
				}
				expect(() =>
					reanchorCommitment(persisted, close.template.tx, {
						...block,
						header: { ...block.header, merkleRoot: Buffer.alloc(32) }
					})
				).to.throw('not included');
				bundle.commitment.outgoingHtlcAssets.set(
					1n,
					bundle.commitment.localAssets
				);
				expect(() =>
					buildCooperativeClose({
						fundingProofs: [proof],
						commitment: bundle.commitment,
						local: {
							shutdown: shutdown(11),
							outputIndex: 0,
							bitcoinValue: 700n
						},
						remote: {
							shutdown: shutdown(14),
							outputIndex: 1,
							bitcoinValue: 700n
						},
						chainParamsHrp: hrp,
						stxo,
						spender: stxo
					})
				).to.throw('pending asset HTLCs');
			});

	it('accounts adds, settles and failures once at each commitment height', () => {
		const entry = (index: bigint, amount: bigint): HtlcDescriptor => ({
			type: 'add',
			htlcIndex: index,
			amountMsat: 1000000n,
			timeout: 150,
			paymentHash: Buffer.alloc(32),
			customRecords: new Map([
				[
					HtlcRecordType.Amounts,
					encodeAssetBalances([{ assetId: Buffer.alloc(32, 1), amount }])
				]
			]),
			addHeight: { local: 1n, remote: 2n },
			removeHeight: { local: 0n, remote: 0n }
		});
		const outgoing = entry(4n, 100n),
			incoming = entry(3n, 200n);
		const first = computeView(600n, 400n, 'local', {
			local: [outgoing],
			remote: [incoming],
			nextHeight: 1n,
			feePerKw: 253n
		});
		expect([first.localBalance, first.remoteBalance]).to.deep.equal([
			500n,
			200n
		]);
		const noDoubleDebit = computeView(500n, 200n, 'local', {
			local: [outgoing],
			remote: [incoming],
			nextHeight: 2n,
			feePerKw: 253n
		});
		expect([
			noDoubleDebit.localBalance,
			noDoubleDebit.remoteBalance
		]).to.deep.equal([500n, 200n]);
		const settled: HtlcDescriptor = {
			...outgoing,
			type: 'settle',
			parentIndex: incoming.htlcIndex,
			removeHeight: { local: 3n, remote: 4n }
		};
		const failed: HtlcDescriptor = {
			...incoming,
			type: 'fail',
			parentIndex: outgoing.htlcIndex,
			removeHeight: { local: 3n, remote: 4n }
		};
		const final = computeView(500n, 200n, 'local', {
			local: [outgoing, settled],
			remote: [incoming, failed],
			nextHeight: 3n,
			feePerKw: 253n
		});
		expect([final.localBalance, final.remoteBalance]).to.deep.equal([
			800n,
			200n
		]);
		expect(final.assets.local).to.have.length(0);
		expect(final.assets.remote).to.have.length(0);
		expect(() =>
			computeView(50n, 400n, 'local', {
				local: [outgoing],
				remote: [],
				nextHeight: 1n,
				feePerKw: 253n
			})
		).to.throw('outside uint64');
		expect(() =>
			computeView(500n, 200n, 'local', {
				local: [settled],
				remote: [],
				nextHeight: 3n,
				feePerKw: 253n
			})
		).to.throw('missing or multiply removed');
	});

	it('sorts by base keys, CLTV, and full-width HTLC IDs while preserving metadata', () => {
		const a = allocation(AllocationType.ToLocal, 500n, 1, 3);
		const b = allocation(AllocationType.ToRemote, 500n, 0, 4);
		a.btcAmount = b.btcAmount = 1000n;
		a.sortTaprootKeyBytes = b.sortTaprootKeyBytes = pub(9).subarray(1);
		a.htlcIndex = 0xffffffffffffffffn;
		b.htlcIndex = 0xfffffffffffffffen;
		const allocations = [a, b];
		sortAllocations(allocations);
		expect(allocations[0]).to.equal(b);
	});
});

const throwsCode = (fn: () => unknown, code: string): void => {
	try {
		fn();
	} catch (error) {
		expect(error).to.be.instanceOf(TapError);
		expect((error as TapError).code).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};
const scalar = (n: bigint): Buffer =>
	Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const bip86 = (key: number, index: number, value: bigint): Allocation => ({
	type: AllocationType.NoAssets,
	amount: 0n,
	outputIndex: index,
	internalKey: pub(key),
	sortTaprootKeyBytes: taprootOutputKey(pub(key), Buffer.alloc(0)).subarray(1),
	btcAmount: value
});
const p2tr = (a: Allocation): Buffer =>
	Buffer.concat([Buffer.from([0x51, 0x20]), a.sortTaprootKeyBytes!]);

describe('native asset channel guards', () => {
	it('builds script trees whose control blocks commit to the root, and refuses unusable leaves', () => {
		for (const count of [1, 2, 3, 5, 6]) {
			const leaves = Array.from({ length: count }, (_, i) => ({
				leafVersion: 0xc0,
				script: Buffer.from([0x51, i + 1])
			}));
			const tree = createScriptTree(pub(2), leaves);
			expect(
				taprootOutputKey(pub(2), tree.tapscriptRoot)
					.subarray(1)
					.equals(tree.taprootKey.subarray(1))
			).to.equal(true);
			leaves.forEach((leaf, i) => {
				const block = tree.controlBlocks[i];
				expect(block[0]).to.equal(0xc0 | (tree.taprootKey[0] & 1));
				expect(block.subarray(1, 33).equals(pub(2).subarray(1))).to.equal(true);
				let node = tapLeafHash(leaf.script, 0xc0);
				for (let at = 33; at < block.length; at += 32)
					node = tapBranchHash(node, block.subarray(at, at + 32));
				expect(node.equals(tree.tapscriptRoot), `${count}:${i}`).to.equal(true);
			});
		}
		throwsCode(
			() => createScriptTree(pub(2), []),
			TapchannelErrorCode.InvalidScript
		);
		throwsCode(
			() =>
				createScriptTree(pub(2), [
					{ leafVersion: 0xc2, script: trueLeaf.script }
				]),
			TapchannelErrorCode.InvalidScript
		);
	});

	it('tweaks an HTLC key by its index plus one, and a signer tweak by the same scalar', () => {
		for (const index of [0n, 9n, 0xfffffffffffffffen]) {
			const secret = ecc.privateAdd(
				Buffer.alloc(32, 5),
				scriptKeyTweakFromHtlcIndex(index)
			)!;
			expect(
				Buffer.from(ecc.pointFromScalar(secret, true)!).equals(
					tweakPubKeyWithIndex(pub(5), index)
				)
			).to.equal(true);
		}
		const minusG = Buffer.from(ecc.pointFromScalar(scalar(1n), true)!);
		minusG[0] ^= 1;
		throwsCode(
			() => tweakPubKeyWithIndex(minusG, 0n),
			TapchannelErrorCode.InvalidScript
		);
		expect(addTweakWithIndex(undefined, 6n).equals(scalar(7n))).to.equal(true);
		expect(addTweakWithIndex(Buffer.alloc(0), 6n).equals(scalar(7n))).to.equal(
			true
		);
		expect(addTweakWithIndex(scalar(5n), 6n).equals(scalar(12n))).to.equal(
			true
		);
		const orderMinusOne =
			scalar(
				0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140n
			);
		expect(addTweakWithIndex(orderMinusOne, 0n).equals(scalar(0n))).to.equal(
			true
		);
		expect(() => addTweakWithIndex(Buffer.alloc(31), 0n)).to.throw();
		throwsCode(
			() => addTweakWithIndex(undefined, 1n << 64n),
			TapchannelErrorCode.InvalidHtlc
		);
	});

	it('credits a removed HTLC to the side that gets it, keeps Bitcoin HTLCs apart and refuses a foreign asset', () => {
		const asset = Buffer.alloc(32, 1);
		const add = (index: bigint, amount?: bigint): HtlcDescriptor => ({
			type: 'add',
			htlcIndex: index,
			amountMsat: 1000000n,
			timeout: 150,
			paymentHash: Buffer.alloc(32),
			customRecords: new Map(
				amount === undefined
					? []
					: [
							[
								HtlcRecordType.Amounts,
								encodeAssetBalances([{ assetId: asset, amount }])
							]
						]
			),
			addHeight: { local: 1n, remote: 1n },
			removeHeight: { local: 0n, remote: 0n }
		});
		const remove = (
			type: HtlcDescriptor['type'],
			parent: bigint,
			height = 5n
		): HtlcDescriptor => ({
			...add(99n),
			type,
			parentIndex: parent,
			removeHeight: { local: height, remote: height }
		});
		const view = (
			local: HtlcDescriptor[],
			remote: HtlcDescriptor[]
		): Parameters<typeof computeView>[3] => ({
			local,
			remote,
			nextHeight: 5n,
			feePerKw: 253n
		});
		// The incoming HTLC failed and the outgoing one settled: both go to
		// the remote side.
		const toRemote = computeView(
			500n,
			200n,
			'local',
			view(
				[add(4n, 100n), remove('fail', 3n)],
				[add(3n, 200n), remove('settle', 4n)]
			)
		);
		expect([toRemote.localBalance, toRemote.remoteBalance]).to.deep.equal([
			500n,
			500n
		]);
		// A removal locked in at another height was credited there.
		const earlier = computeView(
			500n,
			200n,
			'local',
			view([add(4n, 100n)], [add(3n, 200n), remove('malformed-fail', 4n, 4n)])
		);
		expect([earlier.localBalance, earlier.remoteBalance]).to.deep.equal([
			500n,
			200n
		]);
		expect(earlier.assets.remote.map((e) => e.htlcIndex)).to.deep.equal([3n]);
		expect(earlier.assets.local).to.have.length(0);
		// A Bitcoin HTLC and a fee update change no asset balance.
		const mixed = computeView(
			500n,
			200n,
			'local',
			view([add(6n), { ...add(7n), type: 'fee-update' }], [add(8n)])
		);
		expect([mixed.localBalance, mixed.remoteBalance]).to.deep.equal([
			500n,
			200n
		]);
		expect(mixed.bitcoin.local.map((e) => e.htlcIndex)).to.deep.equal([6n]);
		expect(mixed.bitcoin.remote.map((e) => e.htlcIndex)).to.deep.equal([8n]);
		expect(mixed.assets.local).to.have.length(0);
		for (const bad of [
			view([add(4n, 100n), add(4n, 100n)], []),
			view([{ ...remove('settle', 3n), parentIndex: undefined }], []),
			view(
				[
					{
						...remove('settle', 3n),
						type: 'bogus' as HtlcDescriptor['type']
					}
				],
				[add(3n, 200n)]
			),
			view([remove('settle', 3n), remove('fail', 3n)], [add(3n, 200n)])
		])
			throwsCode(
				() => computeView(500n, 200n, 'local', bad),
				TapchannelErrorCode.InvalidHtlc
			);
		throwsCode(
			() => computeView(-1n, 200n, 'local', view([], [])),
			TapchannelErrorCode.InvalidAmount
		);
		const held = computeView(
			500n,
			200n,
			'local',
			view([add(4n, 100n)], [add(3n, 200n)])
		);
		validateViewAssetIds(held.assets, [asset]);
		validateViewAssetIds(
			held.assets,
			[],
			Buffer.concat([Buffer.from([2]), asset])
		);
		throwsCode(
			() => validateViewAssetIds(held.assets, [Buffer.alloc(32, 2)], pub(3)),
			TapchannelErrorCode.AssetMismatch
		);
	});

	it('refuses a commitment whose funding, allocations or confirmed transaction do not fit the channel', async () => {
		const { proof } = await fund();
		const local = {
			...allocation(AllocationType.ToLocal, 700n, 0, 3),
			splitRoot: true
		};
		const remote = allocation(AllocationType.ToRemote, 300n, 1, 4);
		const request = {
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [local, remote],
			chainParamsHrp: hrp,
			stxo: false,
			spender: false
		};
		const bundle = buildCommitment(request);
		for (const bad of [
			{ ...request, fundingProofs: [] },
			{ ...request, spender: true },
			{
				...request,
				fundingOutpoint: { ...request.fundingOutpoint, index: 9 }
			},
			// An asset output of the commitment is not at the funding script key.
			{
				...request,
				fundingProofs: [bundle.commitment.localAssets[0].proof],
				fundingOutpoint: proofOutPoint(bundle.commitment.localAssets[0].proof),
				allocations: [allocation(AllocationType.ToLocal, 700n, 0, 3)]
			}
		])
			throwsCode(
				() => buildCommitment(bad),
				TapchannelErrorCode.InvalidFunding
			);
		for (const allocations of [
			[local, { ...remote, type: AllocationType.ToLocal }],
			[
				{ ...local, type: AllocationType.ToRemote },
				{ ...remote, type: AllocationType.ToRemote }
			],
			[local, { ...remote, type: AllocationType.SecondLevelHtlc }]
		])
			throwsCode(
				() => buildCommitment({ ...request, allocations }),
				TapchannelErrorCode.InvalidOutput
			);
		for (const allocations of [
			[local, { ...remote, type: AllocationType.HtlcIncoming }],
			[
				{ ...local, type: AllocationType.HtlcOutgoing, htlcIndex: 7n },
				{ ...remote, type: AllocationType.HtlcOutgoing, htlcIndex: 7n }
			]
		])
			throwsCode(
				() => buildCommitment({ ...request, allocations }),
				TapchannelErrorCode.InvalidHtlc
			);
		// An incoming and an outgoing HTLC may share an index.
		const both = buildCommitment({
			...request,
			allocations: [
				{ ...local, type: AllocationType.HtlcOutgoing, htlcIndex: 7n },
				{ ...remote, type: AllocationType.HtlcIncoming, htlcIndex: 7n }
			]
		});
		expect(both.commitment.outgoingHtlcAssets.get(7n)![0].amount).to.equal(
			700n
		);
		expect(both.commitment.incomingHtlcAssets.get(7n)![0].amount).to.equal(
			300n
		);
		expect(both.commitment.auxLeaves.incomingHtlcLeaves.has(7n)).to.equal(true);

		const tx = bundle.template.tx;
		type Change = (t: MsgTx, a: Allocation[]) => [MsgTx, Allocation[]];
		const sorted = (change: Change, cltvs = [0, 0]): void => {
			const [t, a] = change(
				{ ...tx, txOut: tx.txOut.map((o) => ({ ...o })) },
				bundle.allocations.map((o) => ({ ...o }))
			);
			customCommitSort(t, cltvs, [0n, 0n], a);
		};
		const changes: Change[] = [
			(t, a): [MsgTx, Allocation[]] => [t, a.slice(1)],
			(t, a): [MsgTx, Allocation[]] => {
				t.txOut[0].value += 1n;
				return [t, a];
			},
			(t, a): [MsgTx, Allocation[]] => {
				a[1].outputIndex = 0;
				return [t, a];
			},
			(t, a): [MsgTx, Allocation[]] => {
				a[1].outputIndex = 2;
				return [t, a];
			}
		];
		for (const change of changes)
			throwsCode(() => sorted(change), TapchannelErrorCode.InvalidOutput);
		throwsCode(
			() => sorted((t, a) => [t, a], [0]),
			TapchannelErrorCode.InvalidOutput
		);
		// Inputs are put in BIP 69 order, by displayed txid and then index.
		const spend = (byte: number, index: number): (typeof tx.txIn)[0] => ({
			...tx.txIn[0],
			prevOut: { hash: Buffer.alloc(32, byte), index }
		});
		const manyInputs = { ...tx, txIn: [spend(9, 1), spend(9, 0), spend(1, 5)] };
		customCommitSort(manyInputs, [0, 0], [0n, 0n], bundle.allocations);
		expect(
			manyInputs.txIn.map((input) => [
				input.prevOut.hash[0],
				input.prevOut.index
			])
		).to.deep.equal([
			[1, 5],
			[9, 0],
			[9, 1]
		]);
		for (const allocations of [
			[bundle.allocations[0], { ...bundle.allocations[1], outputIndex: 2 }],
			[
				bundle.allocations[0],
				{ ...bundle.allocations[1], btcAmount: undefined }
			]
		])
			throwsCode(
				() => fakeCommitTx(request.fundingOutpoint, allocations),
				TapchannelErrorCode.InvalidOutput
			);
		const block = {
			height: 1,
			header: {
				version: 0,
				prevBlock: Buffer.alloc(32),
				merkleRoot: Buffer.alloc(32),
				timestamp: 0,
				bits: 0,
				nonce: 0
			},
			txMerkleProof: { nodes: [], bits: [] }
		};
		for (const confirmed of [
			{ ...tx, txIn: [...tx.txIn, ...tx.txIn] },
			{
				...tx,
				txIn: [{ ...tx.txIn[0], prevOut: { ...tx.txIn[0].prevOut, index: 9 } }]
			},
			{ ...tx, txOut: tx.txOut.slice(1) },
			{
				...tx,
				txOut: [{ ...tx.txOut[0], pkScript: tx.txOut[1].pkScript }, tx.txOut[1]]
			}
		])
			throwsCode(
				() => finalizeCommitmentProofs(bundle, confirmed, block),
				TapchannelErrorCode.InvalidOutput
			);
		throwsCode(
			() =>
				toCommitment(
					bundle.allocations,
					bundle.packets.map((packet) => ({
						...packet,
						outputs: packet.outputs.map((output) => ({
							...output,
							proofSuffix: undefined
						}))
					})),
					bundle
				),
			TapchannelErrorCode.InvalidState
		);
	});

	it('refuses a signing request, signature or witness that does not belong to the virtual input', async () => {
		const { proof } = await fund();
		const signingKey = pub(8);
		const script = Buffer.concat([
			Buffer.from([32]),
			signingKey.subarray(1),
			Buffer.from([0xac])
		]);
		const tree = createScriptTree(pub(5), [{ leafVersion: 0xc0, script }]);
		const assetTree = tweakHtlcTree(tree, 7n);
		const scriptKey = Buffer.concat([
			Buffer.from([2]),
			assetTree.taprootKey.subarray(1)
		]);
		const bundle = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [
				{
					...allocation(AllocationType.HtlcOutgoing, 1000n, 0, 5, 7n),
					nonAssetLeaves: tree.leaves,
					genScriptKey: (): VOutputScriptKey => ({ pubKey: scriptKey })
				}
			],
			chainParamsHrp: hrp,
			stxo: false,
			spender: false
		});
		const assets = bundle.commitment.outgoingHtlcAssets.get(7n)!;
		const secondLevel = {
			assets,
			commitTx: bundle.template.tx,
			htlcIndex: 7n,
			tree: createScriptTree(pub(6), [trueLeaf]),
			bitcoinValue: 800n,
			sequence: 1,
			lockTime: 0,
			chainParamsHrp: hrp,
			stxo: false,
			spender: false
		};
		for (const bad of [
			{ ...secondLevel, assets: [] },
			{ ...secondLevel, spender: true },
			{ ...secondLevel, lockTime: -1 },
			{ ...secondLevel, lockTime: 0x100000000 },
			{ ...secondLevel, assets: [{ ...assets[0], amount: 999n }] },
			{ ...secondLevel, assets: [{ ...assets[0], assetId: Buffer.alloc(32) }] },
			{
				...secondLevel,
				commitTx: {
					...bundle.template.tx,
					txOut: bundle.template.tx.txOut.map((output) => ({
						...output,
						value: output.value + 1n
					}))
				}
			},
			{ ...secondLevel, commitTx: { ...bundle.template.tx, txOut: [] } }
		])
			throwsCode(
				() => prepareSecondLevelHtlc(bad),
				TapchannelErrorCode.InvalidHtlc
			);
		const second = prepareSecondLevelHtlc(secondLevel);
		const packet = second.packets[0];

		for (const [index, type] of [
			[1, 0],
			[-1, 0],
			[0.5, 0],
			[0, 4]
		])
			throwsCode(
				() => virtualSigningRequest(packet, index, signingKey, type, script),
				TapchannelErrorCode.InvalidSignature
			);
		// A key spend signs for the input's own script key and nothing else.
		throwsCode(
			() => virtualSigningRequest(packet, 0, signingKey),
			TapchannelErrorCode.InvalidSignature
		);
		throwsCode(
			() => virtualSigningRequest(packet, 0, signingKey, 0, script, 0xc2),
			TapchannelErrorCode.InvalidScript
		);
		const keySpend = virtualSigningRequest(packet, 0, scriptKey);
		const request = virtualSigningRequest(packet, 0, signingKey, 0, script);
		expect(keySpend.leafScript).to.equal(undefined);
		expect(keySpend.sigHash).to.have.length(32);
		expect(keySpend.sigHash.equals(request.sigHash)).to.equal(false);
		expect(request.assetId.equals(assets[0].assetId)).to.equal(true);

		const raw = distributeCoins(
			[assets[0].proof],
			[second.allocation],
			hrp,
			true,
			VPacketVersion.V1
		)[0];
		// Outputs without their assets are caught before any digest is made.
		const empty = { ...packet, outputs: [] };
		const unprepared: [() => unknown, string][] = [
			[
				(): unknown => virtualSigningRequest(raw, 0, signingKey, 0, script),
				TapsendErrorCode.MissingOutputAsset
			],
			[
				(): unknown => validatePacketWitnesses(raw),
				TapsendErrorCode.MissingOutputAsset
			],
			[
				(): unknown => virtualSigningRequest(empty, 0, signingKey, 0, script),
				TapchannelErrorCode.InvalidState
			],
			[
				(): unknown => validatePacketWitnesses(empty),
				TapchannelErrorCode.InvalidState
			]
		];
		for (const [call, code] of unprepared) throwsCode(call, code);

		const sign = (hash: Buffer): Buffer =>
			Buffer.from(ecc.signSchnorr(hash, Buffer.alloc(32, 8), Buffer.alloc(32)));
		const sig = sign(request.sigHash);
		const assetSig = assetSignature(request, sig);
		expect(assetSig).to.deep.equal({
			assetId: assets[0].assetId,
			signature: sig,
			sigHashType: 0
		});
		verifyAssetSignature(request, assetSig);
		for (const bad of [
			{ ...assetSig, assetId: Buffer.alloc(32) },
			{ ...assetSig, sigHashType: 1 },
			{ ...assetSig, signature: sign(keySpend.sigHash) },
			{ ...assetSig, signature: sig.subarray(1) }
		])
			throwsCode(
				() => verifyAssetSignature(request, bad),
				TapchannelErrorCode.InvalidSignature
			);
		throwsCode(
			() => assetSignature(request, Buffer.alloc(64)),
			TapchannelErrorCode.InvalidSignature
		);
		// SIGHASH_ALL commits to another digest and is named in the witness.
		const all = virtualSigningRequest(packet, 0, signingKey, 1, script);
		expect(all.sigHash.equals(request.sigHash)).to.equal(false);
		const allWitness = signatureWitness(all, sign(all.sigHash));
		expect(allWitness).to.have.length(65);
		expect(allWitness[64]).to.equal(1);
		throwsCode(
			() => signatureWitness(all, sig),
			TapchannelErrorCode.InvalidSignature
		);

		throwsCode(
			() => setPacketWitnesses(packet, []),
			TapchannelErrorCode.InvalidSignature
		);
		setPacketWitnesses(packet, [
			[signatureWitness(request, sig), script, assetTree.controlBlocks[0]]
		]);
		// A commitment spends each asset ID through one funding input.
		throwsCode(
			() =>
				signCommitVirtualPackets([
					{ ...packet, inputs: [...packet.inputs, ...packet.inputs] }
				]),
			TapchannelErrorCode.InvalidFunding
		);
	});

	for (const pairedIndex of [0, 1])
		it(
			'finalizes a second-level spend beside a Bitcoin-only output at paired index ' +
				pairedIndex,
			async () => {
				const { env, proof, file, context } = await fund();
				const htlc = allocation(AllocationType.HtlcIncoming, 1000n, 0, 5, 7n);
				const htlcTree = tweakHtlcTree(
					createScriptTree(pub(5), [trueLeaf]),
					7n
				);
				const bundle = buildCommitment({
					fundingProofs: [proof],
					fundingOutpoint: proofOutPoint(proof),
					allocations: [htlc],
					chainParamsHrp: hrp,
					stxo: false,
					spender: false
				});
				await env.wallet.broadcast(bundle.template.tx);
				const commitBlock = await env.chain.waitForConfirmation(
					bundle.template.tx
				);
				const confirmed = finalizeCommitmentProofs(
					bundle,
					bundle.template.tx,
					commitBlock
				);
				const assets = confirmed.incomingHtlcAssets.get(7n)!;
				const second = prepareSecondLevelHtlc({
					assets,
					commitTx: bundle.template.tx,
					htlcIndex: 7n,
					tree: createScriptTree(pub(6), [trueLeaf]),
					bitcoinValue: 800n,
					sequence: 1,
					lockTime: 100,
					chainParamsHrp: hrp,
					stxo: false,
					spender: false
				});
				const packet = second.packets[0];
				expect(packet.outputs[0].lockTime).to.equal(100n);
				expect(packet.outputs[0].relativeLockTime).to.equal(1n);
				setPacketWitnesses(packet, [
					[trueLeaf.script, htlcTree.controlBlocks[0]]
				]);
				const extra = bip86(12, 1 - pairedIndex, 500n);
				const tx = fakeCommitTx(packet.inputs[0].prevId.outPoint, [
					second.allocation
				]);
				tx.txIn[0].sequence = 1;
				tx.lockTime = 100;
				tx.txOut.splice(extra.outputIndex, 0, {
					value: 500n,
					pkScript: p2tr(extra)
				});
				tx.txIn.splice(extra.outputIndex, 0, {
					...tx.txIn[0],
					prevOut: { hash: Buffer.alloc(32, 31), index: 2 }
				});
				await env.wallet.broadcast(tx);
				const block = await env.chain.waitForConfirmation(tx);
				const [secondProof] = finalizeSecondLevelHtlc(second, tx, block, [
					extra
				]);
				expect(
					secondProof.exclusionProofs.map((e) => e.outputIndex)
				).to.deep.equal([extra.outputIndex]);
				expect(secondProof.inclusionProof.outputIndex).to.equal(pairedIndex);
				appendProof(file, assets[0].proof);
				appendProof(file, secondProof);
				await verifyFile(file, context);

				for (const bad of [
					{
						...tx,
						txIn: tx.txIn.map((v, n) =>
							n === pairedIndex
								? { ...v, prevOut: { ...v.prevOut, index: 9 } }
								: v
						)
					},
					{
						...tx,
						txOut: tx.txOut.map((v, n) =>
							n === pairedIndex ? { ...v, value: 801n } : v
						)
					},
					{ ...tx, txOut: [tx.txOut[1], tx.txOut[0]] },
					{ ...tx, txOut: [] }
				])
					throwsCode(
						() => finalizeSecondLevelHtlc(second, bad, block, [extra]),
						TapchannelErrorCode.InvalidOutput
					);
				for (const badExtra of [
					{ ...extra, type: AllocationType.ToLocal },
					{ ...extra, outputIndex: pairedIndex },
					{ ...extra, outputIndex: 2 },
					{ ...extra, btcAmount: 501n },
					bip86(13, extra.outputIndex, 500n)
				])
					throwsCode(
						() => finalizeSecondLevelHtlc(second, tx, block, [badExtra]),
						TapchannelErrorCode.InvalidOutput
					);
			}
		);

	it('sweeps both commitment outputs into one asset output, and refuses a sweep that drops an input, its proof file or the asset output', async () => {
		const { env, file, proof, context } = await fund(true);
		const bundle = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [
				{ ...allocation(AllocationType.ToLocal, 700n, 0, 3), splitRoot: true },
				allocation(AllocationType.ToRemote, 300n, 1, 4)
			],
			chainParamsHrp: hrp,
			stxo: true,
			spender: true
		});
		await env.wallet.broadcast(bundle.template.tx);
		const commitBlock = await env.chain.waitForConfirmation(bundle.template.tx);
		const confirmed = finalizeCommitmentProofs(
			bundle,
			bundle.template.tx,
			commitBlock
		);
		const inputs = [
			confirmed.localAssets[0].proof,
			confirmed.remoteAssets[0].proof
		];
		const request = {
			proofs: inputs,
			chainParamsHrp: hrp,
			internalKey: pub(10),
			genScriptKey: (): VOutputScriptKey => ({ pubKey: pub(11) }),
			outputIndex: 0,
			bitcoinValue: 800n,
			lockTime: 0n,
			relativeLockTime: 0n,
			stxo: true,
			spender: true
		};
		for (const bad of [
			{ ...request, proofs: [] },
			{ ...request, stxo: false }
		])
			throwsCode(
				() => prepareAssetSweep(bad),
				TapchannelErrorCode.InvalidState
			);
		const sweep = prepareAssetSweep(request);
		expect(sweep.packets).to.have.length(1);
		const [packet] = sweep.packets;
		expect(packet.inputs.map((input) => input.asset!.amount)).to.deep.equal([
			700n,
			300n
		]);
		// The sweep has no output script until its witnesses pass the VM.
		expect(() => commitAssetSweep(sweep)).to.throw();
		setPacketWitnesses(
			packet,
			[3, 4].map((key) => [
				trueLeaf.script,
				createScriptTree(pub(key), [trueLeaf]).controlBlocks[0]
			])
		);
		const committed = commitAssetSweep(sweep);
		const tx = fakeCommitTx(proofOutPoint(inputs[0]), [committed.allocation]);
		tx.txIn.push({
			...tx.txIn[0],
			prevOut: {
				hash: Buffer.from(proofOutPoint(inputs[1]).hash),
				index: proofOutPoint(inputs[1]).index
			}
		});
		await env.wallet.broadcast(tx);
		const block = await env.chain.waitForConfirmation(tx);
		// The second input brings its own history, as a proof file.
		const merged = packet.inputs[1];
		const mergedFile = decodeFile(encodeFile(file));
		appendProof(mergedFile, inputs[1]);
		const files = new Map([
			[
				[
					merged.prevId.outPoint.hash.toString('hex'),
					merged.prevId.outPoint.index,
					assetId(merged.asset!).toString('hex'),
					merged.asset!.scriptKey.toString('hex')
				].join(':'),
				mergedFile
			]
		]);
		throwsCode(
			() => finalizeAssetSweep(committed, tx, block),
			TapchannelErrorCode.InvalidState
		);
		const [suffix] = finalizeAssetSweep(committed, tx, block, files);
		expect(suffix.asset.amount).to.equal(1000n);
		expect(suffix.additionalInputs).to.have.length(1);
		appendProof(file, inputs[0]);
		appendProof(file, suffix);
		await verifyFile(file, context);

		for (const bad of [
			{ ...tx, txOut: [{ ...tx.txOut[0], value: 801n }] },
			{ ...tx, txOut: [] },
			{ ...tx, txIn: [tx.txIn[0]] }
		])
			throwsCode(
				() => finalizeAssetSweep(committed, bad, block, files),
				TapchannelErrorCode.InvalidOutput
			);
		throwsCode(
			() =>
				finalizeAssetSweep(committed, tx, block, files, [
					allocation(AllocationType.ToRemote, 0n, 1, 4)
				]),
			TapchannelErrorCode.InvalidOutput
		);
	});

	it('refuses a cooperative close whose funding, shutdown keys, balances or confirmed transaction do not fit the channel', async () => {
		const { env, proof } = await fund();
		const features = { chainParamsHrp: hrp, stxo: false, spender: false };
		const bundle = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [
				{ ...allocation(AllocationType.ToLocal, 250n, 0, 3), splitRoot: true },
				allocation(AllocationType.ToRemote, 750n, 1, 4)
			],
			...features
		});
		const [local] = bundle.commitment.localAssets;
		const id = local.assetId.toString('hex');
		const shutdown = (key: number): AuxShutdownMsg => ({
			btcInternalKey: pub(key),
			assetInternalKey: pub(key + 1),
			scriptKeys: new Map([[id, pub(key + 2)]])
		});
		const request = {
			fundingProofs: [proof],
			commitment: bundle.commitment,
			local: { shutdown: shutdown(11), outputIndex: 0, bitcoinValue: 1400n },
			remote: { shutdown: shutdown(14), outputIndex: 1, bitcoinValue: 1400n },
			...features
		};
		for (const bad of [
			{ ...request, fundingProofs: [] },
			{ ...request, spender: true },
			{ ...request, fundingProofs: [proof, proof] }
		])
			throwsCode(
				() => buildCooperativeClose(bad),
				TapchannelErrorCode.InvalidFunding
			);
		for (const bad of [
			{
				...request,
				noAssetAllocations: [allocation(AllocationType.ToLocal, 0n, 2, 5)]
			},
			{
				...request,
				local: {
					...request.local,
					shutdown: { ...shutdown(11), scriptKeys: new Map() }
				}
			},
			{
				...request,
				commitment: {
					...bundle.commitment,
					localAssets: [{ ...local, amount: local.amount - 1n }]
				}
			},
			{
				...request,
				commitment: { ...bundle.commitment, localAssets: [local, local] }
			}
		])
			throwsCode(
				() => buildCooperativeClose(bad),
				TapchannelErrorCode.InvalidOutput
			);

		// A proof delivery address travels with that side's output, and a
		// Bitcoin-only output takes its own place in the transaction.
		const courier = 'universerpc://example.com:10029';
		const extra = bip86(17, 2, 5000n);
		const close = buildCooperativeClose({
			...request,
			local: {
				...request.local,
				shutdown: {
					...shutdown(11),
					proofDeliveryAddress: Buffer.from(courier)
				}
			},
			noAssetAllocations: [extra]
		});
		expect(
			close.packets[0].outputs.map((output) => [
				output.anchorOutputIndex,
				output.proofDeliveryAddress
			])
		).to.deep.equal([
			[0, courier],
			[1, undefined]
		]);
		expect(close.template.tx.txOut.map((output) => output.value)).to.deep.equal(
			[1400n, 1400n, 5000n]
		);
		expect(close.template.tx.txOut[2].pkScript.equals(p2tr(extra))).to.equal(
			true
		);
		for (const output of close.commitment.localAssets)
			expect(
				output.proof.exclusionProofs.map((e) => e.outputIndex).sort()
			).to.deep.equal([1, 2]);

		const party = (
			key: number,
			bitcoinValue: bigint,
			dustLimit = 354n
		): Parameters<typeof buildCooperativeCloseLayout>[0]['local'] => ({
			shutdown: shutdown(key),
			bitcoinValue,
			dustLimit
		});
		const layout = {
			fundingProofs: [proof],
			commitment: bundle.commitment,
			local: party(11, 1400n),
			remote: party(14, 1400n),
			...features
		};
		for (const bad of [
			{ ...layout, local: party(11, -1n) },
			{ ...layout, local: party(11, 1n << 63n) },
			{ ...layout, local: party(11, 1400n, -1n) },
			{ ...layout, remote: party(14, 329n) }
		])
			throwsCode(
				() => buildCooperativeCloseLayout(bad),
				TapchannelErrorCode.InvalidOutput
			);
		// A side with no assets gets a Bitcoin output and no asset anchor.
		const allLocal = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [allocation(AllocationType.ToLocal, 1000n, 0, 3)],
			...features
		});
		const oneSided = buildCooperativeCloseLayout({
			...layout,
			commitment: allLocal.commitment
		});
		expect(oneSided.remoteAssetOutputIndex).to.equal(undefined);
		expect(oneSided.remoteBitcoinOutputIndex).to.not.equal(undefined);
		expect(oneSided.localAssetOutputIndex).to.not.equal(undefined);
		expect(oneSided.template.tx.txOut).to.have.length(3);
		expect(oneSided.commitment.remoteAssets).to.have.length(0);
		expect(oneSided.commitment.localAssets[0].amount).to.equal(1000n);

		// Re-anchoring takes the confirmed transaction only as it was recorded.
		const tx = close.template.tx;
		await env.wallet.broadcast(tx);
		const block = await env.chain.waitForConfirmation(tx);
		const confirmed = reanchorCommitment(close.commitment, tx, block);
		expect(confirmed.localAssets[0].proof.blockHeight).to.equal(block.height);
		expect(confirmed.remoteAssets[0].proof.txMerkleProof.nodes).to.have.length(
			1
		);
		throwsCode(
			() =>
				reanchorCommitment(close.commitment, tx, {
					header: block.header,
					height: block.height
				}),
			TapchannelErrorCode.InvalidOutput
		);
		for (const other of [
			{ ...tx, txIn: [...tx.txIn, ...tx.txIn] },
			{
				...tx,
				txIn: [{ ...tx.txIn[0], prevOut: { ...tx.txIn[0].prevOut, index: 9 } }]
			},
			{ ...tx, txOut: tx.txOut.slice(0, 2) },
			{
				...tx,
				txOut: [{ ...tx.txOut[0], value: 1401n }, ...tx.txOut.slice(1)]
			}
		]) {
			await env.wallet.broadcast(other);
			const otherBlock = await env.chain.waitForConfirmation(other);
			throwsCode(
				() => reanchorCommitment(close.commitment, other, otherBlock),
				TapchannelErrorCode.InvalidOutput
			);
		}
		// HTLC outputs are re-anchored with the balances.
		const htlcs = buildCommitment({
			fundingProofs: [proof],
			fundingOutpoint: proofOutPoint(proof),
			allocations: [
				allocation(AllocationType.HtlcOutgoing, 250n, 0, 3, 7n),
				allocation(AllocationType.HtlcIncoming, 750n, 1, 4, 7n)
			],
			...features
		});
		await env.wallet.broadcast(htlcs.template.tx);
		const htlcBlock = await env.chain.waitForConfirmation(htlcs.template.tx);
		const anchored = reanchorCommitment(
			htlcs.commitment,
			htlcs.template.tx,
			htlcBlock
		);
		for (const output of [
			...anchored.outgoingHtlcAssets.get(7n)!,
			...anchored.incomingHtlcAssets.get(7n)!
		])
			expect(output.proof.blockHeight).to.equal(htlcBlock.height);
	});
});
