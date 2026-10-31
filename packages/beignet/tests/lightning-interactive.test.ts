import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import net from 'net';
import tls from 'tls';
import {
	Wallet,
	Network,
	EAddressType,
	createMemoryStorage,
	ok,
	err,
	type TTxDetails,
	type IGetTransactions
} from 'beignet';
import * as bitcoin from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	encoding,
	proof,
	tapgarden,
	tapfreighter,
	keys as assetKeys
} from 'ts-tap';
import {
	BeignetKeys,
	BeignetWallet,
	MemoryKeyIndexStore,
	unwrap
} from '../src';
import { NativeAssetLightning } from '../src/lightning-service';
import { BeignetLightningStore } from '../src/lightning-store';
import { FakeWallet, FakeChain } from './channel-fixtures';
import { makeNode } from './native-node-fixture';
import { keySet } from './native-channel-fixture';

class Ledger extends FakeChain implements tapfreighter.TransferChain {
	readonly transactions = new Map<string, proof.MsgTx>();
	readonly confirmedHeights = new Map<string, number>();
	readonly headerListeners: ((height: number) => void)[] = [];
	readonly scriptListeners: (() => void)[] = [];
	tipHeight = 100;
	async waitForConfirmation(tx: proof.MsgTx): Promise<proof.AnchorBlock> {
		const block = await super.waitForConfirmation(tx);
		this.confirmedHeights.set(
			Buffer.from(proof.txid(tx)).reverse().toString('hex'),
			block.height
		);
		this.tipHeight = Math.max(this.tipHeight, block.height);
		return block;
	}
	async currentHeight(): Promise<number> {
		return Math.max(this.tipHeight, await super.currentHeight());
	}
	async mine(tx: proof.MsgTx, depth = 6): Promise<void> {
		const block = await this.waitForConfirmation(tx);
		this.tipHeight = Math.max(this.tipHeight, block.height + depth);
		for (const listener of this.headerListeners) listener(this.tipHeight);
		for (const listener of this.scriptListeners) listener();
	}
	backend(): native.chain.IChainBackend {
		return {
			subscribeToHeaders: async (listener) => {
				this.headerListeners.push(listener);
				listener(this.tipHeight);
			},
			subscribeToScriptHash: async (_hash, listener) => {
				this.scriptListeners.push(listener);
			},
			getScriptHashHistory: async (hash) =>
				[...this.transactions.entries()]
					.filter(
						([_id, tx]) =>
							tx.txOut.some(
								(o) =>
									bitcoin.crypto
										.sha256(o.pkScript)
										.reverse()
										.toString('hex') === hash
							) ||
							tx.txIn.some((i) => {
								const previous = this.transactions.get(
									Buffer.from(i.prevOut.hash).reverse().toString('hex')
								);
								const script = previous?.txOut[i.prevOut.index]?.pkScript;
								return (
									script &&
									bitcoin.crypto.sha256(script).reverse().toString('hex') ===
										hash
								);
							})
					)
					.map(([txid]) => ({
						txid,
						height: this.confirmedHeights.get(txid) ?? 0
					})),
			getTransaction: async (id) =>
				proof.encodeTx(await this.getTransaction(id)),
			getTransactionMerkleProof: async (id, height) => ({
				blockHeight: this.confirmedHeights.get(id) ?? height,
				txIndex: 1
			}),
			broadcastTransaction: async (raw) => {
				const tx = proof.decodeTx(Buffer.from(raw, 'hex'));
				await this.add(tx);
				return Buffer.from(proof.txid(tx)).reverse().toString('hex');
			}
		};
	}

	afterAdd?: () => Promise<void>;
	constructor(readonly broadcastWallet: FakeWallet) {
		super(broadcastWallet);
	}
	async add(tx: proof.MsgTx): Promise<void> {
		const id = Buffer.from(proof.txid(tx)).reverse().toString('hex');
		this.transactions.set(id, tx);
		if (
			!this.broadcastWallet.broadcastTxids().has(proof.txid(tx).toString('hex'))
		)
			await this.broadcastWallet.broadcast(tx);
		await this.afterAdd?.();
	}
	async getTransaction(id: string): Promise<proof.MsgTx> {
		const tx = this.transactions.get(id);
		if (!tx) throw new Error(`Unknown fixture transaction ${id}`);
		return proof.decodeTx(proof.encodeTx(tx));
	}
	async isAnchorUnspent(
		point: asset.OutPoint,
		script: Buffer
	): Promise<boolean> {
		const tx = this.transactions.get(
			Buffer.from(point.hash).reverse().toString('hex')
		);
		return (
			!!tx?.txOut[point.index]?.pkScript.equals(script) &&
			![...this.transactions.values()].some((t) =>
				t.txIn.some(
					(i) =>
						i.prevOut.hash.equals(point.hash) && i.prevOut.index === point.index
				)
			)
		);
	}
	async waitForOutput(
		script: Buffer
	): ReturnType<tapfreighter.TransferChain['waitForOutput']> {
		for (const tx of this.transactions.values()) {
			const outputIndex = tx.txOut.findIndex((o) => o.pkScript.equals(script));
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('Unknown fixture output');
	}
}
async function until(
	condition: () => boolean,
	errors: unknown[] = []
): Promise<void> {
	for (let i = 0; i < 600; i++) {
		if (condition()) return;
		if (errors.length)
			throw new Error(
				JSON.stringify(errors.map((e) => (e instanceof Error ? e.stack : e)))
			);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error('Native interactive exchange did not settle');
}
async function environment(
	addressType = EAddressType.p2wpkh,
	childCustody = false
) {
	const directory = fs.mkdtempSync(
			path.join(os.tmpdir(), 'native-asset-interactive-')
		),
		ledger = new Ledger(new FakeWallet()),
		errors: unknown[] = [],
		wallets: Wallet[] = [],
		anchors: BeignetWallet[] = [],
		keys: BeignetKeys[] = [],
		stores = [
			tapfreighter.memoryFreighterStores(),
			tapfreighter.memoryFreighterStores()
		];
	ledger.afterAdd = async () => {
		for (const wallet of wallets) {
			const known = [
				...Object.values(wallet.data.addresses),
				...Object.values(wallet.data.changeAddresses)
			].flatMap((group) => Object.values(group));
			const utxos = [];
			for (const [id, tx] of ledger.transactions) {
				for (let index = 0; index < tx.txOut.length; index++) {
					const output = tx.txOut[index],
						record = known.find((r) =>
							bitcoin.address
								.toOutputScript(r.address, bitcoin.networks.regtest)
								.equals(output.pkScript)
						);
					if (
						record &&
						(await ledger.isAnchorUnspent(
							{ hash: proof.txid(tx), index },
							output.pkScript
						))
					)
						utxos.push({
							...record,
							tx_hash: id,
							tx_pos: index,
							value: Number(output.value),
							height: 1
						});
				}
			}
			unwrap(
				await wallet.updateData({
					utxos,
					balance: utxos.reduce((sum, u) => sum + u.value, 0)
				})
			);
		}
	};
	for (let index = 0; index < 2; index++) {
		const wallet = unwrap(
			await Wallet.create({
				mnemonic: index
					? 'legal winner thank year wave sausage worth useful legal winner thank yellow'
					: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
				network: Network.regtest,
				addressType,
				storage: createMemoryStorage(),
				electrumOptions: { net, tls },
				remainOffline: true
			})
		);
		await wallet.refreshWallet({});
		wallet.fetchTransactionDetails = async (
			id
		): ReturnType<Wallet['fetchTransactionDetails']> =>
			ledger.transactions.has(id)
				? ok({
						hex: proof.encodeTx(ledger.transactions.get(id)!).toString('hex')
				  } as TTxDetails)
				: err('unknown tx');
		wallet.electrum.getTransactions = async ({
			txHashes
		}): ReturnType<Wallet['electrum']['getTransactions']> =>
			ok({
				error: false,
				id: 0,
				method: 'getTransactions',
				network: Network.regtest,
				data: txHashes.map(({ tx_hash }) => ({
					data: { tx_hash },
					result: {
						hex: proof
							.encodeTx(ledger.transactions.get(tx_hash)!)
							.toString('hex')
					}
				}))
			} as IGetTransactions);
		wallet.broadcastTransaction = async (
			raw
		): ReturnType<Wallet['broadcastTransaction']> => {
			const tx = proof.decodeTx(Buffer.from(raw, 'hex'));
			await ledger.add(tx);
			return ok(Buffer.from(proof.txid(tx)).reverse().toString('hex'));
		};
		const source = wallet.data.addressIndex[addressType],
			coins = [];
		for (let coin = 0; coin < 8; coin++) {
			const tx = new bitcoin.Transaction();
			tx.addInput(Buffer.alloc(32, index * 20 + coin + 1), 0);
			tx.addOutput(
				bitcoin.address.toOutputScript(
					source.address,
					bitcoin.networks.regtest
				),
				500000
			);
			await ledger.add(proof.decodeTx(tx.toBuffer()));
			coins.push({
				...source,
				tx_hash: tx.getId(),
				tx_pos: 0,
				value: 500000,
				height: 1
			});
		}
		unwrap(
			await wallet.updateData({ utxos: coins, balance: coins.length * 500000 })
		);
		wallets.push(wallet);
		const key = new BeignetKeys(wallet, new MemoryKeyIndexStore());
		keys.push(key);
		anchors.push(new BeignetWallet(wallet, key));
	}
	const configs = keys.map((key, index) => ({
		keyRing: key,
		signer: key,
		wallet: anchors[index],
		chain: ledger,
		stores: stores[index],
		activationHeight: 1,
		hrp: 'taprt',
		courier: () => ({
			deliverProof: async () => undefined,
			receiveProof: async () => {
				throw new Error('No courier receive expected');
			}
		})
	}));
	const minter = new tapgarden.Minter(configs[0]);
	await minter.queue({
		name: 'interactive-native-assets',
		type: asset.AssetType.Normal,
		amount: 1000n
	});
	const minted = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(minted.batchId);
	const original = (await stores[0].assets.listAssets())[0],
		assetId = Buffer.from(original.assetId, 'hex');
	const freighters = configs.map((c) => new tapfreighter.Freighter(c));
	const recipient = await freighters[1].createAddress({
		genesis: asset.decodeAsset(Buffer.from(original.asset, 'hex')).genesis,
		amount: 400n,
		proofCourierAddr: 'universerpc://fixture:80'
	});
	const sent = await freighters[0].send({ addresses: [recipient], feeRate: 1 });
	const confirmed = await freighters[0].waitForConfirmation(sent.id);
	const recipientProof = confirmed.proofs!.find((p) =>
		proof
			.fileLastProof(proof.decodeFile(Buffer.from(p.file, 'hex')))
			.asset.scriptKey.equals(recipient.scriptKey)
	);
	expect(recipientProof).not.equal(undefined);
	const received = (await stores[1].receives.listReceives())[0];
	const descriptor = (record: tapgarden.KeyRecord) => ({
		pubKey: Buffer.from(record.pubKey, 'hex'),
		locator: { family: record.family, index: record.index }
	});
	await freighters[1].importProof(Buffer.from(recipientProof!.file, 'hex'), {
		scriptKey: descriptor(received.scriptKey),
		anchorKey: descriptor(received.anchorKey)
	});

	const nativeStores = [0, 1].map((index) => {
			const store = new native.storage.SqliteStorage(
				path.join(directory, `${index}.sqlite`)
			);
			store.open();
			return store;
		}),
		books = nativeStores.map((store) => new BeignetLightningStore(store));
	const makeService = (index: number) =>
		new NativeAssetLightning({
			...configs[index],
			allowRevokedChildCustody: childCustody,
			store: books[index],
			fetchProvenance: async (p) => {
				const op = proof.proofOutPoint(p),
					point = `${Buffer.from(op.hash).reverse().toString('hex')}:${
						op.index
					}`;
				for (const store of stores) {
					const file = await store.proofs.getProofFile(
						asset.assetId(p.asset).toString('hex'),
						p.asset.scriptKey.toString('hex'),
						point
					);
					if (file) return proof.decodeFile(file);
				}
				throw new Error('Unknown source proof');
			},
			noAssetAllocations: async (tx) => anchors[index].noAssetAllocations(tx),
			price: (_peer, request) => ({
				assetRate: { coefficient: 100_000_000n, scale: 0 },
				expiry: request.expiry
			}),
			interactiveFunding: {
				accept: async (request) => ({
					assets:
						request.terms.kind === 'dual' ? [{ assetId, amount: 200n }] : [],
					bitcoinContribution: request.terms.kind === 'dual' ? 50000n : 0n,
					feeRate: 1
				})
			},
			onError: (error) => errors.push(error)
		});
	const services = [0, 1].map(makeService);
	const nodes = services.map((service, index) =>
		makeNode(70 + index, nativeStores[index], service.hooks, {
			enableNetworking: true,
			autoReconnect: false,
			nativeTaprootFunding: true,
			chainBackend: ledger.backend()
		})
	);
	nodes.forEach((node, index) => {
		services[index].bind(node);
		node.on('node:error', (error) => {
			if (!['NO_ROUTING_HINTS', 'FUNDING_WATCH_ERROR'].includes(error.code))
				errors.push(error);
		});
	});
	const connectNodes = async () => {
		await nodes[1].listen(0, '127.0.0.1');
		const port = (
			nodes[1] as unknown as {
				peerManager: { server: { address(): net.AddressInfo } };
			}
		).peerManager.server.address().port;
		await nodes[0].connectPeer(nodes[1].getNodeId(), '127.0.0.1', port);
		await until(
			() =>
				nodes[0].supportsNativeInteractiveFunding(nodes[1].getNodeId()) &&
				nodes[1].supportsNativeInteractiveFunding(nodes[0].getNodeId()),
			errors
		);
	};
	await connectNodes();
	const restart = async () => {
		services.forEach((service) => service.close());
		nodes.forEach((node) => node.destroy());
		for (let index = 0; index < 2; index++) {
			nativeStores[index] = new native.storage.SqliteStorage(
				path.join(directory, `${index}.sqlite`)
			);
			nativeStores[index].open();
			books[index] = new BeignetLightningStore(nativeStores[index]);
			services[index] = makeService(index);
			nodes[index] = makeNode(
				70 + index,
				nativeStores[index],
				services[index].hooks,
				{
					enableNetworking: true,
					autoReconnect: false,
					nativeTaprootFunding: true,
					chainBackend: ledger.backend()
				}
			);
			services[index].bind(nodes[index]);
			nodes[index].on('node:error', (error) => {
				if (!['NO_ROUTING_HINTS', 'FUNDING_WATCH_ERROR'].includes(error.code))
					errors.push(error);
			});
		}
		await connectNodes();
		await Promise.all(services.map((service) => service.resume()));
	};
	return {
		assetId,
		ledger,
		errors,
		nodes,
		services,
		stores,
		anchors,
		wallets,
		nativeStores,
		directory,
		restart,
		close: async () => {
			services.forEach((s) => s.close());
			nodes.forEach((n) => n.destroy());
			await Promise.all(wallets.map((w) => w.stop()));
			fs.rmSync(directory, { recursive: true, force: true });
		}
	};
}

describe('Native interactive asset funding', function () {
	this.timeout(60000);
	const runInteractive = async (childCustody: boolean): Promise<void> => {
		const e = await environment(EAddressType.p2wpkh, childCustody);
		try {
			const opened = await e.services[0].interactive!.open({
				peer: Buffer.from(e.nodes[1].getNodeId(), 'hex'),
				assets: [{ assetId: e.assetId, amount: 400n }],
				bitcoinContribution: 50000n,
				fundingSatoshis: 100000n,
				feeRate: 1,
				timeoutMs: 15000
			});
			expect(
				native.channel.isFixedAssetHtlcChannel(
					e.nodes[0].getRawChannel(opened.channelId)!.getFullState().channelType
				)
			).to.equal(true);
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)?.getFullState().v2InFlight
								?.receivedTxSignatures === true
					),
				e.errors
			);
			await e.ledger.mine(
				e.services[0].interactive!.coordinator.get(opened.sessionId)
					.transaction!
			);
			const results = await Promise.all(
				e.services.map((s) => s.interactive!.confirm(opened.sessionId))
			);
			for (const [index, result] of results.entries())
				for (const output of result.outputs)
					await proof.verifyFile(
						output.provenance,
						e.services[index].freighter.verifierContext()
					);
			expect(
				results[0].fundingOutputs.reduce((sum, o) => sum + o.amount, 0n)
			).equal(600n);
			expect(
				e.nodes[0].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(400n);
			expect(
				e.nodes[1].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(200n);
			expect(e.errors).deep.equal([]);
			await e.ledger.mine(
				e.services[0].interactive!.coordinator.get(opened.sessionId)
					.transaction!
			);
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)?.getState() ===
							native.channel.ChannelState.NORMAL
					),
				e.errors
			);
			const preimage = Buffer.alloc(32, 29),
				paymentHash = encoding.sha256(preimage);
			const invoice = await e.services[1].payments.createInvoice({
				peer: Buffer.from(e.nodes[0].getNodeId(), 'hex'),
				asset: { assetId: e.assetId },
				amount: 75n,
				hold: true,
				paymentHash
			});
			await e.services[0].payments.payInvoice({
				channelId: opened.channelId,
				invoice: invoice.bolt11,
				asset: { assetId: e.assetId },
				maxFeeMsat: 0n
			});
			await until(
				() =>
					e.nodes.every((n) =>
						[
							...n
								.getRawChannel(opened.channelId)!
								.getFullState()
								.htlcs.values()
						].some(
							(h) =>
								h.state === native.channel.HtlcState.COMMITTED &&
								h.auxiliaryAmount === 75n
						)
					),
				e.errors
			);
			const before = Buffer.from(
				e.nodes[0].getRawChannel(opened.channelId)!.getFullState().fundingTxid!
			);
			const capture = () => {
				const current = e.nodes[0].getRawChannel(opened.channelId)!;
				const state = native.storage.deserializeChannelState(
					native.storage.serializeChannelState(current.getFullState())
				);
				const detached = new native.channel.Channel(
					state,
					current.getSigner() ?? undefined,
					e.services[0].hooks.provider
				);
				const action = detached
					.forceClose(detached.getSigner()!)
					.find(
						(item) =>
							item.type === native.channel.ChannelActionType.BROADCAST_TX
					);
				if (action?.type !== native.channel.ChannelActionType.BROADCAST_TX)
					throw new Error('Missing scoped epoch commitment');
				return {
					state,
					transaction: bitcoin.Transaction.fromBuffer(action.tx)
				};
			};
			if (childCustody)
				await until(
					() =>
						e.nodes.every(
							(node) =>
								node.getRawChannel(opened.channelId)!.getFullState()
									.remoteHtlcSignatures.length === 1
						),
					e.errors
				);
			const oldEpoch = childCustody ? capture() : undefined;
			expect(
				native.channel.isRevokedChildCustodyChannel(
					e.nodes[0].getRawChannel(opened.channelId)!.getFullState().channelType
				)
			).equal(childCustody);

			const spliced = await e.services[0].interactive!.splice({
				channelId: opened.channelId,
				assets: [{ assetId: e.assetId, amount: 100n }],
				bitcoinContribution: 20000n,
				fundingSatoshis: 120000n,
				feeRate: 1,
				timeoutMs: 15000
			});
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)?.getFullState().spliceInFlight
								?.receivedTxSignatures === true
					),
				e.errors
			);
			await e.restart();
			const spliceTx = e.services[0].interactive!.coordinator.get(
				spliced.sessionId
			).transaction!;
			await e.ledger.mine(spliceTx);
			await until(
				() =>
					e.nodes.every((n) => {
						const state = n.getRawChannel(opened.channelId)?.getFullState();
						return (
							state?.state === native.channel.ChannelState.NORMAL &&
							state.fundingSatoshis === 120000n &&
							!state.fundingTxid!.equals(before)
						);
					}),
				e.errors
			);
			const spliceResults = await Promise.all(
				e.services.map((s) => s.interactive!.confirm(spliced.sessionId))
			);
			for (const [index, result] of spliceResults.entries())
				for (const output of result.outputs)
					await proof.verifyFile(
						output.provenance,
						e.services[index].freighter.verifierContext()
					);
			expect(
				spliceResults[0].fundingOutputs.reduce((sum, o) => sum + o.amount, 0n)
			).equal(700n);
			expect(e.errors).deep.equal([]);
			const newEpoch = childCustody ? capture() : undefined;
			expect(e.nodes[1].settleHeldHtlc(paymentHash, preimage)).equal(true);
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)!.getFullState().htlcs.size === 0
					),
				e.errors
			);
			expect(
				e.nodes[0].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(425n);
			expect(
				e.nodes[1].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(275n);
			if (oldEpoch && newEpoch) {
				const oldPackage = e.nodes[1].buildAuxiliaryJusticePackage(
					opened.channelId,
					oldEpoch.transaction.toBuffer(),
					[1]
				);
				const newPackage = e.nodes[1].buildAuxiliaryJusticePackage(
					opened.channelId,
					newEpoch.transaction.toBuffer(),
					[1]
				);
				const oldAuthority = oldPackage.childCustody![0],
					newAuthority = newPackage.childCustody![0];
				expect(oldAuthority).not.equal(undefined);
				expect(newAuthority).not.equal(undefined);
				expect(
					oldEpoch.transaction.ins[0].hash.equals(
						newEpoch.transaction.ins[0].hash
					)
				).equal(false);
				expect(oldAuthority.revocationBasepoint).not.equal(
					newAuthority.revocationBasepoint
				);
				expect(oldAuthority.revocationPubkey).not.equal(
					newAuthority.revocationPubkey
				);
				const tracked = native.chain.classifyOutputs(
					newEpoch.transaction,
					newEpoch.state,
					native.chain.CommitmentType.OUR_COMMITMENT,
					newEpoch.state.localCommitmentNumber
				);
				const destination = bitcoin.payments.p2tr({
					internalPubkey:
						newEpoch.state.localBasepoints.paymentBasepoint.subarray(1)
				}).output!;
				const claim = native.chain
					.resolveOurCommitmentOutputs(
						newEpoch.state,
						tracked,
						newEpoch.state.localCommitmentNumber,
						destination,
						1,
						new Map(),
						keySet(70)[3],
						keySet(70)[4],
						newEpoch.state.remoteHtlcSignatures
					)
					.find(
						(item) =>
							item.trackedOutput.outputType ===
							native.chain.OutputType.OFFERED_HTLC
					)!;
				const child = claim.spendTx!;
				child.setWitness(0, claim.witness!);
				const scripts = [
					newEpoch.transaction.outs[newAuthority.sourceOutputIndex].script
				];
				expect(
					native.watchtower.matchAuxiliaryJusticeChild(
						newEpoch.transaction,
						newAuthority,
						child,
						scripts
					)
				).equal(true);
				expect(
					native.watchtower.matchAuxiliaryJusticeChild(
						oldEpoch.transaction,
						oldAuthority,
						child,
						scripts
					)
				).equal(false);
				const childTree = native.script.buildTaprootSecondLevelOutput(
					Buffer.from(newAuthority.revocationPubkey, 'hex'),
					Buffer.from(newAuthority.delayedPubkey, 'hex'),
					newAuthority.toSelfDelay,
					bitcoin.networks.regtest,
					{
						script: Buffer.from(newAuthority.auxiliaryLeaf.script, 'hex'),
						leafVersion: newAuthority.auxiliaryLeaf.leafVersion
					}
				);
				const recovery = new bitcoin.Transaction();
				recovery.version = 2;
				recovery.addInput(child.getHash(), 0);
				recovery.addOutput(destination, child.outs[0].value - 1);
				const digest = recovery.hashForWitnessV1(
					0,
					[child.outs[0].script],
					[child.outs[0].value],
					0
				);
				for (const [authority, valid] of [
					[oldAuthority, false],
					[newAuthority, true]
				] as const) {
					const secret = native.script.tweakTaprootKeyPathPrivkey(
						Buffer.from(authority.revocationPrivateKey, 'hex'),
						childTree.merkleRoot
					);
					expect(
						assetKeys.ecc.verifySchnorr(
							digest,
							child.outs[0].script.subarray(2),
							Buffer.from(assetKeys.ecc.signSchnorr(digest, secret))
						)
					).equal(valid);
				}
			}
			const withdrawal = await e.services[1].interactive!.createWithdrawal(
				e.assetId,
				125n
			);
			const withdrawn = await e.services[1].interactive!.splice({
				channelId: opened.channelId,
				assets: [],
				withdrawals: [withdrawal],
				bitcoinContribution: -5000n,
				fundingSatoshis: 115000n,
				feeRate: 1,
				timeoutMs: 15000
			});
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)?.getFullState().spliceInFlight
								?.receivedTxSignatures === true
					),
				e.errors
			);
			await e.ledger.mine(
				e.services[1].interactive!.coordinator.get(withdrawn.sessionId)
					.transaction!
			);
			await until(
				() =>
					e.nodes.every(
						(n) =>
							n.getRawChannel(opened.channelId)?.getFullState()
								.fundingSatoshis === 115000n
					),
				e.errors
			);
			const withdrawals = await Promise.all(
				e.services.map((s) => s.interactive!.confirm(withdrawn.sessionId))
			);
			for (const [index, result] of withdrawals.entries())
				for (const output of result.outputs)
					await proof.verifyFile(
						output.provenance,
						e.services[index].freighter.verifierContext()
					);
			const owned = (await e.stores[1].assets.listAssets()).find(
				(record) => record.scriptKey === withdrawal.scriptKey.toString('hex')
			);
			expect(owned?.watchOnly).equal(false);
			expect(owned?.scriptKeyDescriptor?.pubKey).equal(
				withdrawal.scriptKeyDerivation!.rawKey.pubKey.toString('hex')
			);
			expect(owned?.amount).equal('125');
			expect(
				e.nodes[0].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(425n);
			expect(
				e.nodes[1].getRawChannel(opened.channelId)!.getFullState()
					.auxiliaryState!.localBalance
			).equal(150n);
			expect(e.errors).deep.equal([]);
		} finally {
			await e.close();
		}
	};
	for (const childCustody of [false, true])
		it(`restores dual funding, carries a held HTLC through splice, and imports an owned withdrawal${
			childCustody ? ' with scoped child custody' : ''
		}`, () => runInteractive(childCustody));
	it('restores a stopped P2TR signer without publishing its stale result or releasing signed reservations', async () => {
		const e = await environment(EAddressType.p2tr);
		try {
			const original = e.anchors[0].signTransferInputs.bind(e.anchors[0]);
			let release: () => void = () => undefined,
				didEnter = false;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			e.anchors[0].signTransferInputs = async (...args) => {
				didEnter = true;
				await barrier;
				return original(...args);
			};
			const opening = e.services[0].interactive!.open({
				peer: Buffer.from(e.nodes[1].getNodeId(), 'hex'),
				assets: [{ assetId: e.assetId, amount: 400n }],
				bitcoinContribution: 50000n,
				fundingSatoshis: 100000n,
				feeRate: 1,
				timeoutMs: 15000
			});
			void opening.catch((error) => e.errors.push(error));
			await until(() => didEnter, e.errors);
			const opened = await opening;
			e.services[0].close();
			release();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(
				e.nodes[0].getRawChannel(opened.channelId)!.getFullState().v2InFlight!
					.sentTxSignatures
			).equal(false);
			e.anchors[0].signTransferInputs = original;
			await e.restart();
			await until(
				() =>
					e.nodes.every(
						(node) =>
							node.getRawChannel(opened.channelId)?.getFullState().v2InFlight
								?.receivedTxSignatures === true
					),
				e.errors
			);
			await until(() => {
				const tx = e.services[0].interactive!.coordinator.get(opened.sessionId)
					.transaction!;
				return e.ledger.transactions.has(
					Buffer.from(proof.txid(tx)).reverse().toString('hex')
				);
			}, e.errors);
			await e.ledger.mine(
				e.services[0].interactive!.coordinator.get(opened.sessionId)
					.transaction!
			);
			for (const service of e.services) {
				const result = await service.interactive!.confirm(opened.sessionId);
				for (const output of result.outputs)
					await proof.verifyFile(
						output.provenance,
						service.freighter.verifierContext()
					);
			}
			let refused = false;
			try {
				await e.services[0].interactive!.cancel(opened.sessionId);
			} catch (error) {
				refused = String(error).includes('cannot be cancelled');
			}
			expect(refused).equal(true);
			expect(e.errors).deep.equal([]);
		} finally {
			await e.close();
		}
	});
});
