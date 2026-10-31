import { NativeAssetRecoveryService } from '../src/lightning-recovery-service';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { BeignetLightningStore } from '../src/lightning-store';
import { AssetTowerChildren } from '../src/lightning-tower-children';
import { AssetTowerSponsor } from '../src/lightning-tower-sponsor';
import {
	NativeAssetWatchtowerClient,
	NativeAssetWatchtowerServer,
	ASSET_TOWER_ACK
} from '../src/lightning-watchtower';
import { feeFixture } from './native-fee-fixture';
import { expect } from 'chai';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	keys,
	proof,
	tapchannel,
	tapchannelmsg,
	tapscript,
	vm,
	lightning,
	tapfreighter
} from 'ts-tap';
import {
	prepareNativeAssetChildRemedy,
	finalizeNativeAssetSweep,
	nativeAssetInputKey
} from '../src/lightning-recovery';
import { childCustodyFixture } from './native-child-custody-fixture';
import { hash, keySet, publicKey } from './native-channel-fixture';

describe('Scoped revoked asset child custody', () => {
	for (const timeout of [true, false])
		for (const feeInputCount of [1, 64])
			it(`verifies full ${
				timeout ? 'timeout' : 'success'
			} asset histories after third-party input reordering with ${feeInputCount} ${
				feeInputCount === 1 ? 'P2WPKH' : 'P2TR'
			} inputs`, async () => {
				const { f, parent, child, value, authority, revoked, peers } =
					await childCustodyFixture(timeout);
				expect(
					native.watchtower.matchAuxiliaryJusticeChild(
						parent,
						authority,
						child,
						[parent.outs[authority.sourceOutputIndex].script]
					)
				).equal(true);
				const feeScript =
					feeInputCount === 1
						? bitcoin.payments.p2wpkh({
								pubkey: publicKey(hash('child-external-fee'))
						  }).output!
						: bitcoin.payments.p2tr({
								internalPubkey: publicKey(hash('child-external-fee')).subarray(
									1
								)
						  }).output!;
				const childFee = new bitcoin.Transaction();
				childFee.addInput(hash('child-fee-input'), 0);
				const moved = child.clone();
				for (let index = 0; index < feeInputCount; index++) {
					childFee.addOutput(feeScript, 1000);
				}
				for (let index = 0; index < feeInputCount; index++) {
					moved.addInput(childFee.getHash(), index, 0xfffffffd);
					moved.ins.unshift(moved.ins.pop()!);
				}
				if (feeInputCount === 1) {
					const feeKey = hash('child-external-fee'),
						feePubkey = publicKey(feeKey);
					moved.setWitness(0, [
						bitcoin.script.signature.encode(
							Buffer.from(
								keys.ecc.sign(
									moved.hashForWitnessV0(
										0,
										bitcoin.payments.p2pkh({ pubkey: feePubkey }).output!,
										1000,
										bitcoin.Transaction.SIGHASH_ALL
									),
									feeKey
								)
							),
							bitcoin.Transaction.SIGHASH_ALL
						),
						feePubkey
					]);
				}
				const online = native.chain.resolveRevokedSecondLevelOutput(
					revoked,
					moved,
					201,
					BigInt(value.commitmentNumber),
					bitcoin.payments.p2tr({
						internalPubkey: f.destinations[1].btcInternalKey.subarray(1)
					}).output!,
					1,
					keySet(2)[1],
					bitcoin.networks.regtest
				);
				expect(online.length).equal(1);
				expect(online[0].trackedOutput.txid).equal(moved.getId());
				expect(online[0].trackedOutput.auxiliaryData).not.equal(undefined);
				const onlinePackets = tapchannelmsg.decodeContractResolution(
					online[0].trackedOutput.auxiliaryData!
				);
				for (const packet of [
					...onlinePackets.firstLevelSweepPackets,
					...(onlinePackets.secondLevelSweepPackets ?? [])
				])
					for (const output of packet.outputs)
						vm.validateWitnesses(
							output.asset!,
							[],
							tapscript.newInputSet(
								packet.inputs.map((input) => ({
									prevId: input.prevId,
									asset: input.asset!
								}))
							)
						);
				const sweep = native.watchtower.buildAuxiliaryChildRemedy(
					parent,
					authority,
					moved,
					[
						...Array.from({ length: feeInputCount }, () => feeScript),
						parent.outs[authority.sourceOutputIndex].script
					],
					prepareNativeAssetChildRemedy
				);
				expect(
					bitcoin.Transaction.fromHex(sweep.transaction).ins[0].witness[0][64]
				).equal(0x81);
				f.env.chain.mineEmptyBlocks(200);
				const parentCore = proof.decodeTx(parent.toBuffer());
				await f.env.wallet.broadcast(parentCore);
				const parentBlock = await f.env.chain.waitForConfirmation(parentCore);
				const commitment = tapchannel.reanchorCommitment(
					tapchannelmsg.decodeCommitment(
						Buffer.from(value.commitmentData, 'hex')
					),
					parentCore,
					parentBlock
				);
				const files = new Map<string, proof.File>();
				for (const output of [
					...commitment.localAssets,
					...commitment.remoteAssets,
					...[...commitment.outgoingHtlcAssets.values()].flat(),
					...[...commitment.incomingHtlcAssets.values()].flat()
				]) {
					const history = proof.decodeFile(proof.encodeFile(f.history));
					proof.appendProof(history, output.proof);
					await proof.verifyFile(history, f.context);
					files.set(
						nativeAssetInputKey({
							outPoint: proof.proofOutPoint(output.proof),
							id: asset.assetId(output.proof.asset),
							scriptKey: output.proof.asset.scriptKey
						}),
						history
					);
				}
				const childCore = proof.decodeTx(moved.toBuffer());
				await f.env.wallet.broadcast(childCore);
				const childBlock = await f.env.chain.waitForConfirmation(childCore);
				const remedy = bitcoin.Transaction.fromHex(sweep.transaction);
				const remedyFee = new bitcoin.Transaction();
				remedyFee.addInput(hash('child-remedy-fee'), 0);
				remedyFee.addOutput(feeScript, 1000);
				remedy.addInput(remedyFee.getHash(), 0);
				const remedyCore = proof.decodeTx(remedy.toBuffer());
				await f.env.wallet.broadcast(remedyCore);
				const block = await f.env.chain.waitForConfirmation(remedyCore);
				const recovered = await finalizeNativeAssetSweep({
					auxiliaryData: Buffer.from(sweep.auxiliaryData, 'hex'),
					transaction: remedy,
					block,
					inputFiles: files,
					verifier: f.context,
					secondLevelParent: { transaction: moved, block: childBlock }
				});
				expect(
					recovered.reduce((sum, output) => sum + output.proof.asset.amount, 0n)
				).equal(75n);
				for (const output of recovered)
					await proof.verifyFile(output.file, f.context);
				const durable = new lightning.MemoryLightningStore(),
					imported: proof.File[] = [];
				const transactions = new Map(
					[parent, moved, remedy, childFee, remedyFee].map((tx) => [
						tx.getId(),
						proof.decodeTx(tx.toBuffer())
					])
				);
				const confirmations = new Map([
					[parent.getId(), parentBlock],
					[moved.getId(), childBlock],
					[remedy.getId(), block]
				]);
				const local = bitcoin.Transaction.fromHex(sweep.transaction);
				local.locktime++;
				const monitor: native.chain.IChainMonitorState = {
					monitorState: native.chain.MonitorState.RESOLVING,
					commitmentBroadcast: null,
					currentBlockHeight: block.height,
					trackedOutputs: [
						{
							txid: moved.getId(),
							outputIndex: 0,
							amount: BigInt(moved.outs[0].value),
							outputType: native.chain.OutputType.TO_LOCAL,
							status: native.chain.OutputStatus.SPEND_CONFIRMED,
							confirmationHeight: childBlock.height,
							sweepTxHex: local.toHex(),
							auxiliaryData: Buffer.from('unrelated local proof'),
							auxiliarySweepAttempts: {
								[local.getId()]: {
									transaction: local.toHex(),
									auxiliaryData: Buffer.from('unrelated local proof')
								}
							},
							resolutionTxid: remedy.getId()
						}
					]
				};
				const options = {
					store: durable,
					stores: tapfreighter.memoryFreighterStores(),
					verifier: f.context,
					node: {
						getRawChannel: () => ({ getFullState: () => revoked }),
						getChannelMonitorState: () => monitor,
						listChannels: () => [{ channelId: peers.id }]
					},
					chain: {
						getTransaction: async (id: string) => transactions.get(id)!,
						findConfirmation: async (tx: proof.MsgTx) =>
							confirmations.get(
								bitcoin.Transaction.fromBuffer(proof.encodeTx(tx)).getId()
							),
						waitForConfirmation: (tx: proof.MsgTx) =>
							f.env.chain.waitForConfirmation(tx),
						verifyHeader: (header: proof.BlockHeader, height: number) =>
							f.env.chain.verifyHeader(header, height)
					},
					freighter: {
						importProof: async (bytes: Buffer) => {
							const file = proof.decodeFile(bytes);
							await proof.verifyFile(file, f.context);
							imported.push(file);
						}
					},
					resolveOwnership: async () => undefined
				} as unknown as ConstructorParameters<
					typeof NativeAssetRecoveryService
				>[0];
				let recovery = new NativeAssetRecoveryService(options);
				await recovery.registerFunding(peers.id, [proof.encodeFile(f.history)]);
				recovery.registerJusticePackage(value);
				// Restore the coordinator before learning the actual child and sponsored remedy.
				recovery = new NativeAssetRecoveryService(options);
				const reports = await recovery.resume(peers.id);
				expect(reports[0].errors, JSON.stringify(reports)).deep.equal([]);
				expect(reports[0].completed).include(remedy.getId());
				if (feeInputCount === 1) {
					const changedChild = bitcoin.Transaction.fromBuffer(moved.toBuffer());
					const ownerKey = native.keys.derivePrivateKey(
						keySet(1)[4],
						Buffer.from(authority.perCommitmentPoint, 'hex'),
						publicKey(keySet(1)[4])
					);
					changedChild.ins[1].witness[1] = Buffer.from(
						keys.ecc.signSchnorr(
							changedChild.hashForWitnessV1(
								1,
								[feeScript, parent.outs[authority.sourceOutputIndex].script],
								[1000, parent.outs[authority.sourceOutputIndex].value],
								bitcoin.Transaction.SIGHASH_DEFAULT,
								native.script.tapleafHash(
									Buffer.from(authority.htlcLeafScript, 'hex')
								)
							),
							ownerKey
						)
					);
					expect(changedChild.getId()).equal(moved.getId());
					transactions.set(
						moved.getId(),
						proof.decodeTx(changedChild.toBuffer())
					);
					const reloaded = await new NativeAssetRecoveryService(options).resume(
						peers.id
					);
					expect(reloaded[0].errors, JSON.stringify(reloaded)).deep.equal([]);
					expect(reloaded[0].completed).include(remedy.getId());
				}
				const matcher = recovery as unknown as {
					sponsoredPayload(
						id: string,
						transaction: proof.MsgTx
					): Promise<Buffer | undefined>;
				};
				for (const mutate of [
					(tx: bitcoin.Transaction): void => {
						tx.outs[0].value--;
					},
					(tx: bitcoin.Transaction): void => {
						tx.ins[0].witness[0][0] ^= 1;
					},
					(tx: bitcoin.Transaction): void => {
						tx.addOutput(feeScript, 1);
					}
				]) {
					const changed = bitcoin.Transaction.fromBuffer(remedy.toBuffer());
					mutate(changed);
					expect(
						await matcher.sponsoredPayload(
							peers.id.toString('hex'),
							proof.decodeTx(changed.toBuffer())
						)
					).equal(undefined);
				}
				if (timeout && feeInputCount === 64) {
					f.env.chain.reorg();
					for (const transaction of [parent, moved, remedy])
						confirmations.set(
							transaction.getId(),
							await f.env.chain.waitForConfirmation(
								proof.decodeTx(transaction.toBuffer())
							)
						);
					const repaired = await new NativeAssetRecoveryService(options).resume(
						peers.id
					);
					expect(repaired[0].errors, JSON.stringify(repaired)).deep.equal([]);
					expect(repaired[0].completed).include(remedy.getId());
				}

				expect(
					imported.some(
						(file) =>
							proof.fileLastProof(file).asset.amount === 75n &&
							bitcoin.Transaction.fromBuffer(
								proof.encodeTx(proof.fileLastProof(file).anchorTx)
							).getId() === remedy.getId()
					)
				).equal(true);
			});
});

describe('External child custody lifecycle', () => {
	it('regenerates evicted authenticated child variants without a permanent ancestry limit', async () => {
		const { parent, child, value, authority } = await childCustodyFixture(true);
		const store = new lightning.MemoryLightningStore();
		const anchor = native.script.buildTaprootAnchorOutput(
			Buffer.from(authority.delayedPubkey, 'hex')
		);
		const anchorIndex = parent.outs.findIndex((out) =>
			out.script.equals(anchor.output)
		);
		expect(anchorIndex).greaterThan(-1);
		const anchorKey = native.script.tweakTaprootKeyPathPrivkey(
			native.keys.derivePrivateKey(
				keySet(1)[3],
				Buffer.from(authority.perCommitmentPoint, 'hex'),
				publicKey(keySet(1)[3])
			),
			anchor.merkleRoot
		);
		const variants: bitcoin.Transaction[] = [];
		for (let index = 0; index < 66; index++) {
			const tx = child.clone();
			tx.addInput(parent.getHash(), anchorIndex, 0xffffff00 - index);
			tx.ins.unshift(tx.ins.pop()!);
			tx.setWitness(0, [
				Buffer.concat([
					Buffer.from(
						keys.ecc.signSchnorr(
							tx.hashForWitnessV1(
								0,
								[
									anchor.output,
									parent.outs[authority.sourceOutputIndex].script
								],
								[
									parent.outs[anchorIndex].value,
									parent.outs[authority.sourceOutputIndex].value
								],
								bitcoin.Transaction.SIGHASH_ALL
							),
							anchorKey
						)
					),
					Buffer.from([1])
				])
			]);
			variants.push(tx);
		}
		const prepared: string[] = [];
		const blob = native.watchtower
			.encryptAuxiliaryJusticePackage(value)
			.toString('hex');
		const peer = publicKey(hash('cache-client')).toString('hex');
		const options = {
			store,
			prefix: 'children/',
			maxClientBytes: 64 * 1024 * 1024,
			closed: () => false,
			backups: (parentHash: Buffer) =>
				parentHash.equals(parent.getHash())
					? [{ key: 'backup', peer, blob }]
					: [],
			chain: {
				getTransaction: async (id: string) =>
					id === parent.getId() ? parent.toBuffer() : undefined,
				isUnspent: async () => true,
				broadcast: async () => {
					throw new Error('no funding was selected');
				}
			},
			sponsor: {
				observeChildParent: async () => undefined,
				prepare: async (observed: bitcoin.Transaction) => {
					prepared.push(observed.getId());
					return undefined;
				}
			} as unknown as AssetTowerSponsor
		};
		let scanner = new AssetTowerChildren(options);
		for (const tx of variants.slice(0, 65)) await scanner.observe(tx);
		expect(prepared).length(65);
		const rows = store.transaction((tx) => tx.keys('children/'));
		expect(rows).length(64);
		const evicted = variants
			.slice(0, 65)
			.find((tx) => !rows.some((key) => key.endsWith('/' + tx.getId())))!;
		expect(evicted).not.equal(undefined);
		scanner = new AssetTowerChildren(options);
		await scanner.observe(evicted, {
			height: 200,
			blockHash: hash('canonical-child').toString('hex'),
			isCurrent: async () => true
		});
		expect(prepared[prepared.length - 1]).equal(evicted.getId());
		await scanner.observe(variants[65]);
		expect(store.transaction((tx) => tx.keys('children/'))).length(64);
		expect(
			store.transaction((tx) =>
				tx.keys('children/').some((key) => key.endsWith('/' + evicted.getId()))
			)
		).equal(true);
	});
	it('requires custody acknowledgements and replays child remedies through SQLite restart and reorg with a same-parent fee input first', async () => {
		const { peers, parent, child, value, build, authority } =
			await childCustodyFixture(true);
		const directory = fs.mkdtempSync(
			path.join(os.tmpdir(), 'asset-child-tower-')
		);
		let storage = new native.storage.SqliteStorage(
			path.join(directory, 'tower.sqlite')
		);
		storage.open();
		let backend = new BeignetLightningStore(storage);
		const clientStore = new lightning.MemoryLightningStore();
		const clientPeer = publicKey(hash('child-tower-client')),
			towerPeer = publicKey(hash('child-tower-server'));
		const listeners = [
			new Set<(message: lightning.PeerMessage) => void>(),
			new Set<(message: lightning.PeerMessage) => void>()
		];
		let ackVersion = 3;
		const transports = [0, 1].map((side) => ({
			send(message: lightning.PeerMessage): void {
				const payload = Buffer.from(message.payload);
				if (message.type === ASSET_TOWER_ACK) payload[0] = ackVersion;
				for (const listener of listeners[1 - side])
					listener({
						...message,
						payload,
						peer: side === 0 ? clientPeer : towerPeer
					});
			},
			subscribe(
				listener: (message: lightning.PeerMessage) => void
			): () => void {
				listeners[side].add(listener);
				return () => {
					listeners[side].delete(listener);
				};
			}
		}));
		const chainHash = native.watchtower.chainHashForNetwork(
			bitcoin.networks.regtest
		);
		const commonClient = {
			node: { buildAuxiliaryJusticePackage: build },
			transport: transports[0],
			store: clientStore,
			chainHash,
			towers: [towerPeer]
		};
		const refused = new NativeAssetWatchtowerClient(commonClient);
		expect(() => refused.backup(peers.id, parent.toBuffer())).throw(
			'explicit client authorization'
		);
		refused.close();
		const anchor = native.script.buildTaprootAnchorOutput(
			Buffer.from(authority.delayedPubkey, 'hex')
		);
		const anchorIndex = parent.outs.findIndex((out) =>
			out.script.equals(anchor.output)
		);
		expect(anchorIndex).greaterThan(-1);
		expect(anchorIndex).not.equal(authority.sourceOutputIndex);
		const moved = child.clone();
		moved.addInput(parent.getHash(), anchorIndex, 0xfffffffd);
		moved.ins.unshift(moved.ins.pop()!);
		const anchorKey = native.keys.derivePrivateKey(
			keySet(1)[3],
			Buffer.from(authority.perCommitmentPoint, 'hex'),
			publicKey(keySet(1)[3])
		);
		const anchorDigest = moved.hashForWitnessV1(
			0,
			[anchor.output, parent.outs[authority.sourceOutputIndex].script],
			[
				parent.outs[anchorIndex].value,
				parent.outs[authority.sourceOutputIndex].value
			],
			bitcoin.Transaction.SIGHASH_ALL
		);
		const anchorSignature = Buffer.from(
			keys.ecc.signSchnorr(
				anchorDigest,
				native.script.tweakTaprootKeyPathPrivkey(anchorKey, anchor.merkleRoot)
			)
		);
		expect(
			keys.ecc.verifySchnorr(anchorDigest, anchor.outputKey, anchorSignature)
		).equal(true);
		moved.setWitness(0, [Buffer.concat([anchorSignature, Buffer.from([1])])]);
		const known = new Map([
			[parent.getId(), parent.toBuffer()],
			[moved.getId(), moved.toBuffer()]
		]);
		const blocks = new Map<number, Buffer[]>([
			[1, [parent.toBuffer()]],
			[2, [moved.toBuffer()]]
		]);
		let tip = 2,
			revision = 0,
			failBroadcast = true,
			unspent = true;
		const published: Buffer[] = [],
			failures: unknown[] = [],
			retired: string[] = [];
		const chain = {
			height: async () => tip,
			blockHash: async (height: number) =>
				hash(`child-chain:${height}:${revision}`).toString('hex'),
			blockTransactions: async (height: number) => blocks.get(height) ?? [],
			getTransaction: async (id: string) => known.get(id),
			isUnspent: async (id: string, index: number) =>
				id === moved.getId() && index === 0 && unspent,
			broadcast: async (raw: Buffer) => {
				const retained = backend.transaction((tx) =>
					tx
						.keys('asset-tower-server/')
						.filter((key) => key.includes('/children/'))
				);
				expect(retained).length(1);
				if (failBroadcast)
					throw new Error('injected child publication failure');
				published.push(raw);
				known.set(bitcoin.Transaction.fromBuffer(raw).getId(), raw);
				unspent = false;
			}
		};
		const options = () => ({
			transport: transports[1],
			store: backend,
			chainHash,
			chain,
			startHeight: 1,
			acceptClient: (peer: Buffer) => peer.equals(clientPeer),
			allowRevokedChildCustody: true,
			feeSponsorship: {
				fundingProvider: {
					...feeFixture(91, storage).fundingProvider,
					retireFixedOutputFeeAction: async (id: string): Promise<void> => {
						retired.push(id);
					}
				},
				feeRatePerVbyte: 1,
				maxFeeSatoshis: 5000n,
				maxTotalFeeSatoshis: 5000n
			},
			onError: (error: unknown) => {
				failures.push(error);
			}
		});
		let server = new NativeAssetWatchtowerServer(options());
		const client = new NativeAssetWatchtowerClient({
			...commonClient,
			allowRevokedChildCustody: true
		});
		try {
			client.backup(peers.id, parent.toBuffer());
			await client.flush();
			expect(client.getHealth()[0].scopedCustodyPending).equal(1);
			ackVersion = 4;
			await client.flush();
			expect(client.getHealth()[0].scopedCustodyAcknowledged).equal(1);
			client.close();
			const corrupt = bitcoin.Transaction.fromBuffer(moved.toBuffer());
			corrupt.ins[1].witness[0][0] ^= 1;
			expect(await server.observe(corrupt.toBuffer())).deep.equal([]);
			expect(
				backend.transaction((tx) =>
					tx
						.keys('asset-tower-server/')
						.filter((key) => key.includes('/children/'))
				)
			).length(0);
			await server.observe(moved.toBuffer());
			expect(failures.map((error) => String(error))).deep.equal([
				'Error: injected child publication failure'
			]);
			expect(published).length(0);
			const intents = backend.transaction((tx) =>
				tx
					.keys('asset-tower-server/')
					.filter((key) => /\/sponsorship\/child\//.test(key))
					.map((key) => JSON.parse(tx.get(key)!))
			);
			expect(intents).length(1);
			const expected = intents[0].transaction;
			const alternative = bitcoin.Transaction.fromBuffer(moved.toBuffer());
			const ownerKey = native.keys.derivePrivateKey(
				keySet(1)[4],
				Buffer.from(authority.perCommitmentPoint, 'hex'),
				publicKey(keySet(1)[4])
			);
			alternative.ins[1].witness[1] = Buffer.from(
				keys.ecc.signSchnorr(
					alternative.hashForWitnessV1(
						1,
						[anchor.output, parent.outs[authority.sourceOutputIndex].script],
						[
							parent.outs[anchorIndex].value,
							parent.outs[authority.sourceOutputIndex].value
						],
						bitcoin.Transaction.SIGHASH_DEFAULT,
						native.script.tapleafHash(
							Buffer.from(authority.htlcLeafScript, 'hex')
						)
					),
					ownerKey
				)
			);
			expect(alternative.getId()).equal(moved.getId());
			expect(alternative.toHex()).not.equal(moved.toHex());
			await server.observe(alternative.toBuffer());
			expect(failures.map((error) => String(error))).deep.equal([
				'Error: injected child publication failure',
				'Error: injected child publication failure'
			]);
			const replayRows = backend.transaction((tx) =>
				tx
					.keys('asset-tower-server/')
					.filter((key) => key.includes('/children/'))
					.map((key) => JSON.parse(tx.get(key)!))
			);
			expect(replayRows).length(1);
			expect(replayRows[0].child).equal(alternative.toHex());
			known.set(alternative.getId(), alternative.toBuffer());
			blocks.set(2, [alternative.toBuffer()]);
			server.close();
			storage.close();
			storage = new native.storage.SqliteStorage(
				path.join(directory, 'tower.sqlite')
			);
			storage.open();
			backend = new BeignetLightningStore(storage);
			expect(
				() =>
					new NativeAssetWatchtowerServer({
						...options(),
						allowRevokedChildCustody: false
					})
			).throw('scoped child custody');
			failBroadcast = false;
			server = new NativeAssetWatchtowerServer(options());
			await server.poll();
			expect(published).length(1);
			expect(published[0].toString('hex')).equal(expected);
			blocks.set(3, [published[0]]);
			tip = 102;
			await server.poll();
			expect(retired).length(0);
			// Reorganize the terminal spend before finality, then confirm the same remedy again.
			blocks.delete(3);
			revision++;
			unspent = true;
			await server.poll();
			expect(published).length(2);
			expect(published[1].equals(published[0])).equal(true);
			blocks.set(4, [published[1]]);
			tip = 103;
			await server.poll();
			expect(retired).length(0);
			tip = 104;
			await server.poll();
			expect(retired).length(1);
			expect(value.childCustody).length(1);
		} finally {
			client.close();
			server.close();
			storage.close();
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});
});
