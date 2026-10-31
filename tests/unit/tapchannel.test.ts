import { expect } from 'chai';
import { AssetType } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import {
	decodeFile,
	encodeFile,
	appendProof,
	fileLastProof
} from '../../src/proof/file';
import { proofOutPoint } from '../../src/proof/proof';
import { taprootOutputKey } from '../../src/proof/taproot';
import { verifyFile } from '../../src/proof/verify';
import { keyFromRecord } from '../../src/tapgarden/genesis';
import { toPsbtKeyDescriptor } from '../../src/keychain';
import { setInputAsset, VPacketVersion } from '../../src/tappsbt';
import {
	AllocationType,
	distributeCoins,
	signVirtualTransaction,
	createOutputCommitments,
	prepareAnchoringTemplate,
	prepareOutputAssets,
	updateTaprootOutputKeys,
	createProofSuffix,
	type Allocation
} from '../../src/tapsend';
import {
	buildCommitment,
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
	type HtlcDescriptor
} from '../../src/tapchannel';
import { newEnv } from './tapgarden_fixtures';
import { encodeAssetBalances } from '../../src/lightning/htlc';
import { HtlcRecordType } from '../../src/lightning/htlc';
import { decodeCommitment, encodeCommitment } from '../../src/tapchannelmsg';
import closeLayoutVectors from '../fixtures/tapchannel-close-layout.json';

const pub = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const hrp = 'taprt';
const trueLeaf = { leafVersion: 0xc0, script: Buffer.from([0x51]) };

const fund = async (stxo = false) => {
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
		genScriptKey: () => ({ pubKey: channelFundingScriptKey() })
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
		) => env.chain.verifyHeader(header, height),
		groupVerifier: async () => undefined,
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
		genScriptKey: () => ({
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
				genScriptKey: () => ({ pubKey: pub(11) }),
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
			genScriptKey: () => ({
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
				const shutdown = (key: number) => ({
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
