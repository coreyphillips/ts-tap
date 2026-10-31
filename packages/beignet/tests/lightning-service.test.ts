import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as native from 'beignet/lightning';
import * as bitcoin from 'bitcoinjs-lib';
import { asset, proof, tapfreighter, tapgarden, tapsend } from 'ts-tap';
import {
	NativeAssetLightning,
	type NativeAssetLightningOptions
} from '../src/lightning-service';
import { BeignetLightningStore } from '../src/lightning-store';
import { FakeWallet, FakeChain, TestKeys } from './channel-fixtures';
import { hash, keySet, publicKey } from './native-channel-fixture';
import { feeFixture } from './native-fee-fixture';
import { registerLoopbackFeatures } from './native-node-fixture';

class FundingWallet extends FakeWallet implements tapfreighter.TransferWallet {
	signs = 0;
	async fundTransfer(
		template: tapsend.AnchorTemplate
	): Promise<{ psbt: string; template: tapsend.AnchorTemplate }> {
		return { psbt: proof.encodeTx(template.tx).toString('hex'), template };
	}
	async signTransfer(psbt: string): Promise<proof.MsgTx> {
		this.signs++;
		const tx = proof.decodeTx(Buffer.from(psbt, 'hex'));
		tx.txIn.forEach((input) => (input.witness = [Buffer.alloc(64, 7)]));
		return tx;
	}
	async releaseFunding(): Promise<void> {}
	async protectAnchor(): Promise<void> {}
	async releaseAnchor(): Promise<void> {}
}
class FundingChain extends FakeChain implements tapfreighter.TransferChain {
	constructor(readonly source: FundingWallet) {
		super(source);
	}
	async isAnchorUnspent(
		point: asset.OutPoint,
		script: Buffer
	): Promise<boolean> {
		return (
			!!this.source.broadcasts
				.find((tx) => proof.txid(tx).equals(point.hash))
				?.txOut[point.index]?.pkScript.equals(script) &&
			!this.source.broadcasts.some((tx) =>
				tx.txIn.some(
					(input) =>
						input.prevOut.hash.equals(point.hash) &&
						input.prevOut.index === point.index
				)
			)
		);
	}
	async waitForOutput(
		script: Buffer
	): ReturnType<tapfreighter.TransferChain['waitForOutput']> {
		for (const tx of this.source.broadcasts) {
			const outputIndex = tx.txOut.findIndex((output) =>
				output.pkScript.equals(script)
			);
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('Output unavailable');
	}
}
async function settled(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt++) {
		if (condition()) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('Native peer flow did not settle');
}
async function pair(
	acceptIncoming = true,
	backendOnly = false,
	validateAcceptedChannel?: NativeAssetLightningOptions['validateAcceptedChannel'],
	missingFeeProvider?: number
) {
	const backendBroadcasts: string[] = [];
	const recoveryLookups: proof.MsgTx[] = [];
	const wallet = new FundingWallet(),
		chain = new FundingChain(wallet),
		errors: unknown[] = [];
	const keyrings = [
		new TestKeys(Buffer.alloc(32, 31)),
		new TestKeys(Buffer.alloc(32, 32))
	];
	const assetStores = [
		tapfreighter.memoryFreighterStores(),
		tapfreighter.memoryFreighterStores()
	];
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), 'asset-lightning-facade-')
	);
	const nativeStores = [0, 1].map((index) => {
		const storage = new native.storage.SqliteStorage(
			path.join(directory, `${index}.sqlite`)
		);
		storage.open();
		return storage;
	});
	const books = nativeStores.map(
		(storage) => new BeignetLightningStore(storage)
	);
	const minter = new tapgarden.Minter({
		wallet,
		chain,
		stores: assetStores[0],
		keyRing: keyrings[0],
		signer: keyrings[0],
		activationHeight: 1
	});
	await minter.queue({
		name: 'native-facade',
		type: asset.AssetType.Normal,
		amount: 1000n
	});
	const minted = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(minted.batchId);
	const [original] = await assetStores[0].assets.listAssets(),
		assetId = Buffer.from(original.assetId, 'hex');
	const fetchProvenance = async (input: proof.Proof): Promise<proof.File> => {
		const point = proof.proofOutPoint(input),
			anchor = `${Buffer.from(point.hash).reverse().toString('hex')}:${
				point.index
			}`;
		for (const stores of assetStores) {
			const file = await stores.proofs.getProofFile(
				asset.assetId(input.asset).toString('hex'),
				input.asset.scriptKey.toString('hex'),
				anchor
			);
			if (file) return proof.decodeFile(file);
		}
		throw new Error('Exact source proof unavailable');
	};
	const options = books.map((store, index) => ({
		store,
		stores: assetStores[index],
		wallet,
		chain,
		keyRing: keyrings[index],
		signer: keyrings[index],
		activationHeight: 1,
		hrp: 'taprt',
		fetchProvenance,
		acceptIncoming: async () => acceptIncoming,
		...(backendOnly ? { allowLegacyHtlcSignatures: () => true } : {}),
		validateAcceptedChannel: index === 0 ? validateAcceptedChannel : undefined,
		noAssetAllocations: async (transaction: proof.MsgTx) => {
			recoveryLookups.push(transaction);
			return [];
		},
		onError: (error: unknown) => errors.push(error)
	}));
	const services = options.map((option) => new NativeAssetLightning(option));

	const feeProviders = nativeStores.map(
		(store, index) => feeFixture(30 + index, store).fundingProvider
	);
	const createNode = (index: number): native.node.LightningNode => {
		const keys = keySet(index + 1);
		return new native.node.LightningNode({
			nodePrivateKey: hash(`native-facade-node:${index}`),
			network: native.invoice.Network.REGTEST,
			channelConfig: {
				...native.channel.DEFAULT_CHANNEL_CONFIG,
				toSelfDelay: 1
			},
			channelBasepoints: {
				fundingPubkey: publicKey(keys[0]),
				revocationBasepoint: publicKey(keys[1]),
				paymentBasepoint: publicKey(keys[2]),
				delayedPaymentBasepoint: publicKey(keys[3]),
				htlcBasepoint: publicKey(keys[4]),
				firstPerCommitmentPoint: Buffer.alloc(33)
			},
			perCommitmentSeed: hash(`native-facade-commitment:${index}`),
			fundingPrivkey: keys[0],
			revocationBasepointSecret: keys[1],
			paymentBasepointSecret: keys[2],
			delayedPaymentBasepointSecret: keys[3],
			htlcBasepointSecret: keys[4],
			storage: nativeStores[index],
			preferTaproot: true,
			auxiliaryChannels: services[index].hooks,
			chainBackend: backendOnly
				? {
						subscribeToHeaders: async () => {},
						subscribeToScriptHash: async () => {},
						getScriptHashHistory: async () => [],
						getTransaction: async (txid) => {
							const tx = wallet.broadcasts.find(
								(candidate) =>
									Buffer.from(proof.txid(candidate))
										.reverse()
										.toString('hex') === txid
							);
							if (!tx) throw new Error('Unknown Bitcoin transaction');
							return proof.encodeTx(tx);
						},
						broadcastTransaction: async (raw) => {
							const tx = proof.decodeTx(Buffer.from(raw, 'hex')),
								txid = Buffer.from(proof.txid(tx)).reverse().toString('hex');
							backendBroadcasts.push(txid);
							await wallet.broadcast(tx);
							return txid;
						}
				  }
				: undefined,

			fundingProvider:
				backendOnly || index === missingFeeProvider
					? undefined
					: {
							...feeProviders[index],
							buildFundingTransaction: async () => {
								throw new Error(
									'Ordinary funding must not construct an asset anchor'
								);
							},
							broadcastTransaction: async (txHex) => {
								const tx = proof.decodeTx(Buffer.from(txHex, 'hex'));
								await wallet.broadcast(tx);
								return Buffer.from(proof.txid(tx)).reverse().toString('hex');
							}
					  }
		});
	};
	const nodes = [createNode(0), createNode(1)];
	const wire = (): void => {
		registerLoopbackFeatures(
			nodes[0].getChannelManager(),
			nodes[1].getNodeId(),
			nodes[1].getLocalFeatures()
		);
		registerLoopbackFeatures(
			nodes[1].getChannelManager(),
			nodes[0].getNodeId(),
			nodes[0].getLocalFeatures()
		);
		for (const [from, to] of [
			[nodes[0], nodes[1]],
			[nodes[1], nodes[0]]
		])
			from.on('message:outbound', (peer, type, payload) => {
				if (peer === to.getNodeId())
					queueMicrotask(() =>
						to.handlePeerMessage(from.getNodeId(), type, Buffer.from(payload))
					);
			});
		for (let index = 0; index < 2; index++) {
			const node = nodes[index],
				remote = nodes[1 - index];
			node.sendRawCustomMessage = (peer, type, payload): void => {
				if (peer !== remote.getNodeId())
					throw new Error('Unknown loopback peer');
				remote.handlePeerMessage(node.getNodeId(), type, Buffer.from(payload));
			};
			node.getPeerCustomRecords = (peer): Map<bigint, Buffer> => {
				if (peer !== remote.getNodeId())
					throw new Error('Unknown loopback peer');
				return new Map(services[1 - index].hooks.initCustomRecords);
			};
			node.on('broadcast:tx', (bytes) => {
				void wallet.broadcast(proof.decodeTx(bytes));
			});
			node.on('node:error', (error) => {
				if (error.code !== 'NO_ROUTING_HINTS') errors.push(error);
			});
			services[index].bind(node);
		}
	};
	wire();
	const restart = (): void => {
		for (let index = 0; index < 2; index++) {
			services[index].close();
			nodes[index].destroy();
			nativeStores[index] = new native.storage.SqliteStorage(
				path.join(directory, `${index}.sqlite`)
			);
			nativeStores[index].open();
			feeProviders[index] = feeFixture(
				30 + index,
				nativeStores[index]
			).fundingProvider;
			books[index] = new BeignetLightningStore(nativeStores[index]);
			options[index].store = books[index];
			services[index] = new NativeAssetLightning(options[index]);
			nodes[index] = createNode(index);
		}
		wire();
	};
	return {
		backendBroadcasts,
		feeProviders,
		recoveryLookups,
		restart,
		wallet,
		chain,
		assetStores,
		directory,
		nativeStores,
		books,
		services,
		nodes,
		assetId,
		errors,
		options,
		createNode,
		wire,
		close: (): void => {
			services.forEach((service) => service.close());
			nodes.forEach((node) => node.destroy());
			fs.rmSync(directory, { recursive: true, force: true });
		}
	};
}

describe('native asset Lightning facade', () => {
	for (const missing of [0, 1])
		it(`refuses ${
			missing === 0
				? 'a missing bounded fee provider'
				: 'an unapproved legacy peer'
		} before funding selection or signing`, async () => {
			const p = await pair(true, false, undefined, missing);
			try {
				const initialWalletSignatures = p.wallet.signs;
				let assetReads = 0,
					feeSelections = 0,
					virtualSignatures = 0;
				const list = p.assetStores[0].assets.listAssets.bind(
					p.assetStores[0].assets
				);
				p.assetStores[0].assets.listAssets = async (...args) => {
					assetReads++;
					return list(...args);
				};
				p.feeProviders[0].selectFeeBumpInputs = async () => {
					feeSelections++;
					throw new Error('must not select fees before capability approval');
				};
				p.options[0].signer.signVirtualTx = async () => {
					virtualSignatures++;
					throw new Error('must not sign before capability approval');
				};
				let failure: unknown;
				try {
					await p.services[0].openChannel({
						peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
						assets: [{ assetId: p.assetId, amount: 500n }],
						fundingSatoshis: 2_000_000n,
						feeRate: 1
					});
				} catch (error) {
					failure = error;
				}
				expect(failure).to.be.instanceOf(Error);
				expect(String(failure)).to.match(/fixed|provider|legacy|capabilit/i);
				expect(assetReads).to.equal(0);
				expect(feeSelections).to.equal(0);
				expect(virtualSignatures).to.equal(0);
				expect(p.wallet.signs).to.equal(initialWalletSignatures);
				expect(p.services[0].funding.list()).to.have.length(0);
			} finally {
				p.close();
			}
		});
	it('opens through native wire negotiation, confirms both proof histories and cooperatively recovers owned assets', async () => {
		const p = await pair();
		try {
			const pendingChannelId = hash('native-facade-open');
			const initialSigns = p.wallet.signs;
			const opened = await p.services[0].openChannel({
				peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
				assets: [{ assetId: p.assetId, amount: 750n }],
				fundingSatoshis: 100000n,
				feeRate: 1,
				pushMsat: 30000000n,
				pendingChannelId,
				timeoutMs: 5000
			});
			await settled(() =>
				p.nodes.every(
					(node) =>
						!!node.getRawChannel(opened.channelId)?.getFullState()
							.remoteCommitmentSignature
				)
			);
			await settled(() =>
				p.wallet.broadcasts.some((tx) =>
					proof
						.txid(tx)
						.equals(
							p.nodes[0].getRawChannel(opened.channelId)!.getFullState()
								.fundingTxid!
						)
				)
			);
			expect(p.wallet.signs).to.equal(initialSigns + 1);
			await Promise.all(
				p.services.map((service) => service.confirmChannel(pendingChannelId))
			);
			for (const service of p.services)
				expect(service.funding.get(pendingChannelId).phase).to.equal('active');
			p.nodes.forEach((node) => node.handleFundingConfirmed(opened.channelId));
			await settled(() =>
				p.nodes.every(
					(node) =>
						node.getRawChannel(opened.channelId)!.getState() ===
						native.channel.ChannelState.NORMAL
				)
			);
			expect(
				p.nodes[0].getAuxiliaryChannelInfo(opened.channelId)!.localAssetBalance
			).to.equal(750n);
			expect(
				p.nodes[1].getAuxiliaryChannelInfo(opened.channelId)!.remoteAssetBalance
			).to.equal(750n);
			p.restart();
			p.nodes[0]
				.getChannelManager()
				.handlePeerReconnected(p.nodes[1].getNodeId());
			p.nodes[1]
				.getChannelManager()
				.handlePeerReconnected(p.nodes[0].getNodeId());
			await settled(() =>
				p.nodes.every(
					(node) =>
						node.getRawChannel(opened.channelId)!.getState() ===
						native.channel.ChannelState.NORMAL
				)
			).catch((error) => {
				throw new Error(
					error.message +
						JSON.stringify(p.errors) +
						JSON.stringify(
							p.nodes.map((node) =>
								node.getRawChannel(opened.channelId)!.getState()
							)
						)
				);
			});
			await Promise.all(p.services.map((service) => service.resume()));
			await Promise.all(
				p.services.map((service) => service.confirmChannel(pendingChannelId))
			);
			expect(p.wallet.signs).to.equal(initialSigns + 1);
			const result = p.nodes[0].closeChannel(
				opened.channelId,
				Buffer.concat([
					Buffer.from([0x51, 32]),
					publicKey(keySet(7)[0]).subarray(1)
				])
			);
			expect(result, JSON.stringify(p.errors)).to.deep.equal({ ok: true });
			await settled(
				() =>
					!!p.nodes[0].getRawChannel(opened.channelId)!.getFullState()
						.lastCooperativeCloseTxHex
			).catch((error) => {
				throw new Error(
					error.message +
						JSON.stringify(p.errors) +
						JSON.stringify(
							p.nodes.map((node) => ({
								state: node.getRawChannel(opened.channelId)!.getState()
							}))
						)
				);
			});
			const closed = proof.decodeTx(
				Buffer.from(
					p.nodes[0].getRawChannel(opened.channelId)!.getFullState()
						.lastCooperativeCloseTxHex!,
					'hex'
				)
			);
			const closeData = [
				Buffer.from(proof.txid(closed)).reverse().toString('hex')
			];
			await settled(() =>
				p.wallet.broadcasts.some(
					(tx) =>
						Buffer.from(proof.txid(tx)).reverse().toString('hex') ===
						closeData[0]
				)
			);
			// No recovery tick has observed the close. A fresh process must obtain
			// the signed close and its asset view from native durable state alone.
			p.restart();
			const recovered = await p.services[0].recovery.recover(opened.channelId);
			expect(recovered.errors).to.deep.equal([]);
			expect(recovered.completed).to.contain(closeData[0]);
			const rows = await p.assetStores[0].assets.listAssets();
			const owned = rows.filter(
				(row) =>
					!row.watchOnly &&
					!row.spent &&
					row.assetId === p.assetId.toString('hex')
			);
			expect(
				owned
					.map((row) => BigInt(row.amount))
					.reduce((sum, amount) => sum + amount, 0n)
			).to.equal(1000n);
			for (const row of owned) {
				const file = await p.services[0].freighter.exportProof(
					p.assetId,
					Buffer.from(row.scriptKey, 'hex'),
					row.anchorOutPoint
				);
				await proof.verifyFile(
					proof.decodeFile(file),
					p.services[0].freighter.verifierContext()
				);
			}
			expect(p.errors).to.deep.equal([]);
		} finally {
			p.close();
		}
	});
	it('broadcasts explicitly approved legacy funding through a chain backend and restores a confirmed force-close asset sweep', async () => {
		const p = await pair(true, true);
		try {
			const pendingChannelId = hash('native-facade-backend-force-close');
			const opened = await p.services[0].openChannel({
				peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
				assets: [{ assetId: p.assetId, amount: 750n }],
				fundingSatoshis: 100000n,
				feeRate: 1,
				pushMsat: 30000000n,
				pendingChannelId,
				timeoutMs: 5000
			});
			await settled(() =>
				p.nodes.every(
					(node) =>
						!!node.getRawChannel(opened.channelId)?.getFullState()
							.remoteCommitmentSignature
				)
			);
			const fundingId = Buffer.from(
				p.nodes[0].getRawChannel(opened.channelId)!.getFullState().fundingTxid!
			)
				.reverse()
				.toString('hex');
			await settled(() => p.backendBroadcasts.includes(fundingId));
			await Promise.all(
				p.services.map((service) => service.confirmChannel(pendingChannelId))
			);
			p.nodes.forEach((node) => node.handleFundingConfirmed(opened.channelId));
			await settled(() =>
				p.nodes.every(
					(node) =>
						node.getRawChannel(opened.channelId)?.getState() ===
						native.channel.ChannelState.NORMAL
				)
			);
			const destination = Buffer.concat([
				Buffer.from([0x51, 32]),
				publicKey(keySet(7)[0]).subarray(1)
			]);
			const result = p.nodes[0].forceCloseChannel(
				opened.channelId,
				destination
			);
			expect(result.ok, JSON.stringify(p.errors)).to.equal(true);
			await settled(() =>
				p.wallet.broadcasts.some(
					(tx) =>
						Buffer.from(proof.txid(tx)).reverse().toString('hex') ===
						result.commitmentTxid
				)
			);
			const closing = p.wallet.broadcasts.find(
				(tx) =>
					Buffer.from(proof.txid(tx)).reverse().toString('hex') ===
					result.commitmentTxid
			)!;
			const confirmation = await p.chain.waitForConfirmation(closing);
			p.nodes[0].handleFundingSpent(
				opened.channelId,
				bitcoin.Transaction.fromBuffer(proof.encodeTx(closing)),
				confirmation.height,
				destination
			);
			p.nodes[0].handleNewBlock(confirmation.height + 1);
			await settled(() =>
				p.wallet.broadcasts.some((tx) =>
					tx.txIn.some((input) =>
						input.prevOut.hash.equals(proof.txid(closing))
					)
				)
			);
			const sweep = p.wallet.broadcasts.find((tx) =>
				tx.txIn.some((input) => input.prevOut.hash.equals(proof.txid(closing)))
			)!;
			const swept = await p.chain.waitForConfirmation(sweep);
			const sweepId = Buffer.from(proof.txid(sweep)).reverse().toString('hex');
			p.nodes[0]
				.getChannelManager()
				.handleOutputSpent(
					result.commitmentTxid!,
					sweep.txIn[0].prevOut.index,
					bitcoin.Transaction.fromBuffer(proof.encodeTx(sweep)),
					swept.height
				);
			expect(
				p.nodes[0]
					.getChannelMonitorState(opened.channelId)!
					.trackedOutputs.some(
						(output) => output.auxiliarySweepAttempts?.[sweepId]
					)
			).to.equal(true);
			p.restart();
			const recovered = await p.services[0].recovery.recover(opened.channelId);
			expect(recovered.errors).to.deep.equal([]);
			expect(recovered.completed).to.include(sweepId);
			expect(p.recoveryLookups.length).to.be.greaterThan(0);
			const owned = (await p.assetStores[0].assets.listAssets()).filter(
				(row) =>
					!row.watchOnly &&
					!row.spent &&
					row.assetId === p.assetId.toString('hex')
			);
			expect(owned.reduce((sum, row) => sum + BigInt(row.amount), 0n)).to.equal(
				1000n
			);
			expect(
				owned.some(
					(row) => row.anchorOutPoint === `${sweepId}:0` && row.amount === '750'
				)
			).to.equal(true);
			expect(p.errors).to.deep.equal([]);
		} finally {
			p.close();
		}
	});

	it('releases reserved funding assets after a final peer rejection without signing Bitcoin funding', async () => {
		const p = await pair(false);
		try {
			const pendingChannelId = hash('native-facade-rejected'),
				initialSigns = p.wallet.signs;
			let failure: unknown;
			try {
				await p.services[0].openChannel({
					peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
					assets: [{ assetId: p.assetId, amount: 750n }],
					fundingSatoshis: 100000n,
					feeRate: 1,
					pendingChannelId,
					timeoutMs: 5000
				});
			} catch (error) {
				failure = error;
			}
			expect(failure).to.be.instanceOf(Error);
			expect(p.services[0].funding.get(pendingChannelId).phase).to.equal(
				'rejected'
			);
			expect(p.services[0].fundingWallet.get(pendingChannelId).stage).to.equal(
				'cancelled'
			);
			expect(p.wallet.signs).to.equal(initialSigns);
			const owned = (await p.assetStores[0].assets.listAssets()).filter(
				(record) => !record.watchOnly && !record.spent
			);
			expect(owned).to.have.length(1);
			expect(owned[0].amount).to.equal('1000');
			expect(owned[0].reservedBy).to.equal(undefined);
		} finally {
			p.close();
		}
	});
	it('rejects negotiated peer policy immediately before signing and releases unsigned assets', async () => {
		const p = await pair(true, false, () => {
			throw new Error('Peer CSV policy mismatch');
		});
		try {
			const pendingChannelId = hash('native-facade-policy-rejected');
			const initialSigns = p.wallet.signs;
			let failure: unknown;
			try {
				await p.services[0].openChannel({
					peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
					assets: [{ assetId: p.assetId, amount: 750n }],
					fundingSatoshis: 100000n,
					feeRate: 1,
					pendingChannelId,
					timeoutMs: 5000
				});
			} catch (error) {
				failure = error;
			}
			expect(failure).to.be.instanceOf(Error);
			expect((failure as Error).message).to.include('Peer CSV policy mismatch');
			expect(p.services[0].funding.get(pendingChannelId).phase).to.equal(
				'failed'
			);
			expect(p.services[0].fundingWallet.get(pendingChannelId).stage).to.equal(
				'cancelled'
			);
			expect(p.wallet.signs).to.equal(initialSigns);
			await p.services[0].resume();
			expect(p.wallet.signs).to.equal(initialSigns);
			expect(
				(await p.assetStores[0].assets.listAssets()).find(
					(record) => !record.spent && !record.watchOnly
				)?.reservedBy
			).to.equal(undefined);
		} finally {
			p.close();
		}
	});
	it('resumes accepted funding after a crash before native channel creation', async () => {
		const p = await pair();
		try {
			const pendingChannelId = hash('native-facade-pre-open-crash'),
				initialSigns = p.wallet.signs;
			p.nodes[0].openAuxiliaryChannel = () => {
				throw new Error('Interrupted before native open');
			};
			let failure: unknown;
			try {
				await p.services[0].openChannel({
					peer: Buffer.from(p.nodes[1].getNodeId(), 'hex'),
					assets: [{ assetId: p.assetId, amount: 750n }],
					fundingSatoshis: 100000n,
					feeRate: 1,
					pushMsat: 30000000n,
					pendingChannelId,
					timeoutMs: 5000
				});
			} catch (error) {
				failure = error;
			}
			expect((failure as Error).message).to.equal(
				'Interrupted before native open'
			);
			expect(p.services[0].funding.get(pendingChannelId).phase).to.equal(
				'accepted'
			);
			expect(p.nodes[0].listChannels()).to.have.length(0);
			expect(p.wallet.signs).to.equal(initialSigns);
			expect(
				(await p.assetStores[0].assets.listAssets())[0].reservedBy
			).to.equal(`funding:${pendingChannelId.toString('hex')}`);
			p.restart();
			await Promise.all([p.services[0].resume(), p.services[0].resume()]);
			await settled(() =>
				p.nodes.every((node) =>
					node
						.listChannels()
						.some(
							(info) =>
								!!node.getRawChannel(info.channelId)?.getFullState()
									.remoteCommitmentSignature
						)
				)
			);
			const channelId = p.nodes[0].listChannels()[0].channelId;
			await settled(() =>
				p.wallet.broadcasts.some((tx) =>
					proof
						.txid(tx)
						.equals(
							p.nodes[0].getRawChannel(channelId)!.getFullState().fundingTxid!
						)
				)
			);
			await Promise.all(
				p.services.map((service) => service.confirmChannel(pendingChannelId))
			);
			expect(p.services[0].funding.get(pendingChannelId).phase).to.equal(
				'active'
			);
			expect(p.services[1].funding.get(pendingChannelId).phase).to.equal(
				'active'
			);
			expect(p.wallet.signs).to.equal(initialSigns + 1);
			expect(
				p.nodes[0].getRawChannel(channelId)!.getFullState().remoteBalanceMsat
			).to.equal(30000000n);
			expect(p.errors).to.deep.equal([]);
		} finally {
			p.close();
		}
	});
});
