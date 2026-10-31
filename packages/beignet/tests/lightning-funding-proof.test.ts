import { expect } from 'chai';
import {
	asset,
	keys,
	lightning,
	proof,
	tapchannel,
	tapgarden,
	tapfreighter,
	tapsend,
	tappsbt
} from 'ts-tap';
import { newEnv } from './channel-fixtures';
import { reconstructNativeAssetFundingProofs } from '../src/lightning-funding-proof';

const pub = (n: number): Buffer =>
	Buffer.from(keys.ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const keyDerivation = (
	descriptor: tapgarden.KeyDescriptor
): tappsbt.TweakedScriptKey => ({
	rawKey: { pubKey: descriptor.pubKey, ...descriptor.locator },
	tweak: Buffer.alloc(0)
});

async function fundingFixture(
	merged: boolean,
	grouped: boolean | 'reissuance' = false
) {
	const env = newEnv({ activationHeight: 1 });
	let groupKey: Buffer | undefined;
	const groupProofs: proof.File[] = [];
	if (grouped === 'reissuance') {
		await env.minter.queue({
			name: 'group-anchor',
			type: asset.AssetType.Normal,
			amount: 1n,
			newGroup: true
		});
		const batch = await env.minter.finalize({ feeRate: 1 });
		await env.minter.waitForConfirmation(batch.batchId);
		const [anchor] = await env.minter.listAssets();
		groupKey = Buffer.from(anchor.groupKey!, 'hex');
		groupProofs.push(
			proof.decodeFile(
				await env.minter.exportProof(
					Buffer.from(anchor.assetId, 'hex'),
					Buffer.from(anchor.scriptKey, 'hex')
				)
			)
		);
	}
	await env.minter.queue({
		name: 'funding-history',
		type: asset.AssetType.Normal,
		amount: 1000n,
		...(grouped === 'reissuance'
			? { groupKey }
			: grouped
			? { newGroup: true }
			: {})
	});
	const minted = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(minted.batchId);
	const owned = (await env.minter.listAssets()).find(
		(record) => record.name === 'funding-history'
	)!;
	const history = proof.decodeFile(
		await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		)
	);
	let histories = [history],
		previous = [proof.fileLastProof(history)];
	let descriptors = [tapgarden.keyFromRecord(owned.scriptKeyDescriptor!)];
	const build = async (allocations: tapsend.Allocation[]) => {
		const packets = tapsend.distributeCoins(
			previous,
			allocations,
			'taprt',
			true,
			tappsbt.VPacketVersion.V1
		);
		for (const packet of packets) {
			packet.inputs.forEach((input, index) => {
				const n = previous.findIndex(
					(p) =>
						asset.assetId(p.asset).equals(input.prevId.id) &&
						p.asset.scriptKey.equals(input.prevId.scriptKey) &&
						proof.proofOutPoint(p).hash.equals(input.prevId.outPoint.hash) &&
						proof.proofOutPoint(p).index === input.prevId.outPoint.index
				);
				tappsbt.setInputAsset(
					packet,
					index,
					previous[n].asset,
					keyDerivation(descriptors[n])
				);
			});
			tapsend.prepareOutputAssets(packet);
			await tapsend.signVirtualTransaction(packet, env.keys);
		}
		const commitments = tapsend.createOutputCommitments(packets, {
			noSTXOProofs: false,
			spenderLeaves: true
		});
		const template = tapsend.prepareAnchoringTemplate(packets);
		template.tx.txOut.forEach((output) => (output.value = 50000n));
		for (const packet of packets)
			tapsend.updateTaprootOutputKeys(template, packet, commitments);
		await env.wallet.broadcast(template.tx);
		const block = await env.chain.waitForConfirmation(template.tx);
		const suffix = (packet: tappsbt.VPacket, index: number): proof.Proof =>
			tapsend.createProofSuffix({
				finalTx: template.tx,
				template,
				block,
				vPkt: packet,
				outputCommitments: commitments,
				outIndex: index,
				noSTXOProofs: false,
				allPackets: packets
			});
		return { packets, template, block, suffix };
	};
	if (merged) {
		const destinations = await Promise.all([
			env.keys.deriveNextKey(212),
			env.keys.deriveNextKey(212)
		]);
		const split = await build(
			destinations.map((key, index) => ({
				type: tapsend.AllocationType.ToLocal,
				amount: 500n,
				outputIndex: index,
				assetVersion: 1,
				internalKey: pub(10 + index),
				splitRoot: index === 0,
				genScriptKey: () => ({
					pubKey: tapgarden.bip86ScriptKey(key.pubKey),
					tweakedScriptKey: keyDerivation(key)
				})
			}))
		);
		histories = split.packets[0].outputs.map((_, index) => {
			const file = proof.decodeFile(proof.encodeFile(history));
			proof.appendProof(file, split.suffix(split.packets[0], index));
			return file;
		});
		previous = histories.map(proof.fileLastProof);
		descriptors = previous.map(
			(p) =>
				destinations.find((key) =>
					tapgarden.bip86ScriptKey(key.pubKey).equals(p.asset.scriptKey)
				)!
		);
	}
	const funding = await build([
		{
			type: tapsend.AllocationType.ToLocal,
			amount: 1000n,
			outputIndex: 0,
			assetVersion: 1,
			internalKey: pub(20),
			genScriptKey: () => ({ pubKey: tapchannel.channelFundingScriptKey() })
		}
	]);
	const suffix = funding.suffix(funding.packets[0], 0);
	const inputs = await Promise.all(
		previous.map((p, index) =>
			lightning.signFundingOwnershipProof(p, {
				chainParamsHrp: 'taprt',
				signer: env.keys,
				scriptKeyDerivation: keyDerivation(descriptors[index])
			})
		)
	);
	const snapshot: lightning.FundingSnapshot = {
		terms: {
			peer: pub(21),
			pendingChannelId: Buffer.alloc(32, 22),
			expiresAt: 2000000000n,
			assets: [{ assetId: asset.assetId(suffix.asset), amount: 1000n }],
			stxo: true,
			spender: true
		},
		initiator: false,
		phase: 'committed',
		proposalPending: false,
		inputProofs: inputs,
		outputs: [asset.copyAsset(suffix.asset)],
		fundingOutputs: [
			{ assetId: asset.assetId(suffix.asset), amount: 1000n, proof: suffix }
		],
		fundingRoot: lightning
			.fundingCommitment([suffix.asset], { stxo: true, spender: true })
			.tapscriptRoot(),
		negotiation: {
			fundingInternalKey: pub(20),
			fundingScript: funding.template.tx.txOut[0].pkScript,
			channelData: Buffer.alloc(0)
		},
		commitmentState: Buffer.from('durable-native-commitment')
	};
	const verification: lightning.FundingVerification = {
		groupProofs,
		context: {
			headerVerifier: (header, height) =>
				env.chain.verifyHeader(header, height),
			chainLookup: env.chain,
			groupVerifier: async () => undefined,
			activationHeight: 1
		},
		fetchProvenance: async (p) => {
			const match = histories.find(
				(file) =>
					lightning.fundingInputKey(proof.fileLastProof(file)) ===
					lightning.fundingInputKey(p)
			);
			if (!match) throw new Error('No exact funding history');
			return proof.decodeFile(proof.encodeFile(match));
		}
	};
	return { env, snapshot, verification, funding, histories };
}
async function rejects(
	operation: Promise<unknown>,
	message: string
): Promise<void> {
	try {
		await operation;
	} catch (error) {
		expect((error as Error).message).to.contain(message);
		return;
	}
	expect.fail('Expected rejection');
}

describe('confirmed native funding proof reconstruction', () => {
	for (const merged of [false, true])
		it(`assembles responder funding histories with ${
			merged ? 'merged' : 'one'
		} input`, async () => {
			const f = await fundingFixture(merged);
			const original = proof.encodeProof(f.snapshot.fundingOutputs[0].proof);
			const result = await reconstructNativeAssetFundingProofs(f.snapshot, {
				chain: f.env.chain,
				verification: f.verification
			});
			expect(result.files).to.have.length(1);
			const file = proof.decodeFile(result.files[0]),
				last = proof.fileLastProof(file);
			const verified = await proof.verifyFile(file, f.verification.context);
			expect(verified.asset.amount).to.equal(1000n);
			expect(last.additionalInputs).to.have.length(merged ? 1 : 0);
			expect(last.asset.scriptKey).to.deep.equal(
				tapchannel.channelFundingScriptKey()
			);
			expect(result.fundingOutputs[0].proof.additionalInputs).to.have.length(0);
			expect(
				proof.encodeProof(f.snapshot.fundingOutputs[0].proof)
			).to.deep.equal(original);
		});

	for (const reissuance of [false, true])
		for (const merged of [false, true])
			it(`reconstructs a fresh group ${
				reissuance ? 'reissuance' : 'genesis'
			} with ${
				merged ? 'merged' : 'one'
			} input and retains verified group provenance`, async () => {
				const f = await fundingFixture(
					merged,
					reissuance ? 'reissuance' : true
				);
				f.verification.context.groupVerifier = async (): Promise<void> => {
					throw new Error('unknown group');
				};
				const result = await reconstructNativeAssetFundingProofs(f.snapshot, {
					chain: f.env.chain,
					verification: f.verification
				});
				expect(result.groupProofs).to.have.length(1);
				const unavailable = async (): Promise<never> => {
					throw new Error('import must not spend');
				};
				const receiver = new tapfreighter.Freighter({
					keyRing: f.env.keys,
					signer: f.env.keys,
					stores: tapfreighter.memoryFreighterStores(),
					activationHeight: 1,
					wallet: {
						fundTransfer: unavailable,
						signTransfer: unavailable,
						broadcast: unavailable
					},
					chain: {
						waitForConfirmation: (tx): Promise<proof.AnchorBlock> =>
							f.env.chain.waitForConfirmation(tx),
						verifyHeader: (header, height): Promise<void> =>
							f.env.chain.verifyHeader(header, height),
						currentHeight: (): Promise<number> => f.env.chain.currentHeight(),
						txBlockHeight: (id): Promise<number> =>
							f.env.chain.txBlockHeight(id),
						meanBlockTimestamp: (): Promise<number> =>
							f.env.chain.meanBlockTimestamp(),
						isAnchorUnspent: async (): Promise<boolean> => true,
						waitForOutput: unavailable
					}
				});
				for (const file of result.files)
					await receiver.importProof(file, undefined, result.groupProofs);
				await receiver
					.verifierContext()
					.groupVerifier(f.snapshot.inputProofs[0].asset.groupKey!.groupPubKey);
				const context = await lightning.verifyFundingGroups(
					f.verification,
					result.groupProofs.map(proof.decodeFile)
				);
				for (const file of result.files) {
					const verified = await proof.verifyFile(
						proof.decodeFile(file),
						context.context
					);
					expect(verified.asset.amount).to.equal(1000n);
				}
				await rejects(
					f.verification.context.groupVerifier(
						f.snapshot.inputProofs[0].asset.groupKey!.groupPubKey
					),
					'unknown group'
				);
			});
	it('rejects wrong source histories, foreign confirmations and injected additional inputs', async () => {
		const f = await fundingFixture(true),
			options = { chain: f.env.chain, verification: f.verification };
		await rejects(
			reconstructNativeAssetFundingProofs(f.snapshot, {
				...options,
				verification: {
					...f.verification,
					fetchProvenance: async () => f.histories[0]
				}
			}),
			'provenance does not end'
		);
		await rejects(
			reconstructNativeAssetFundingProofs(f.snapshot, {
				...options,
				block: {
					...f.funding.block,
					txMerkleProof: { nodes: [Buffer.alloc(32, 99)], bits: [false] }
				}
			}),
			'invalid transaction merkle proof'
		);
		f.snapshot.fundingOutputs[0].proof.additionalInputs = [f.histories[1]];
		await rejects(
			reconstructNativeAssetFundingProofs(f.snapshot, options),
			'untrusted inputs'
		);
	});
});
