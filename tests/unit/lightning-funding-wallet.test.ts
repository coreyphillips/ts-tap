import { expect } from 'chai';
import { AssetType, type OutPoint } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import { computeTaprootScript } from '../../src/tapscript';
import {
	decodeFile,
	verifyFile,
	encodeFile,
	fileLastProof,
	fileProofAt,
	newFile,
	proofOutPoint,
	encodeTx,
	decodeTx,
	txid,
	taprootOutputKey,
	type MsgTx,
	type File,
	type Proof
} from '../../src/proof';
import {
	Minter,
	MemoryAssetStore,
	keyFromRecord,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import {
	Freighter,
	memoryFreighterStores,
	type FreighterConfig,
	type TransferWallet,
	type TransferChain
} from '../../src/tapfreighter';
import type { AnchorTemplate } from '../../src/tapsend';
import {
	FundingController,
	verifyFundingInput,
	signFundingOwnershipProof,
	type FundingVerification,
	type FundingControllerOptions,
	type IncomingFundingAcceptance
} from '../../src/lightning/funding';
import { toPsbtKeyDescriptor } from '../../src/keychain';
import { ChannelMessageType as M } from '../../src/tapchannelmsg';
import {
	FundingWallet,
	type FundingWalletConfig,
	type FundingWalletRequest
} from '../../src/lightning/funding-wallet';
import { MemoryLightningStore } from '../../src/lightning/store';
import { FakeWallet, FakeChain, TestKeys } from './tapgarden_fixtures';

const pub = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const alice = pub(1),
	bob = pub(2),
	pid = Buffer.alloc(32, 0x5a);
const now = 1_800_000_000n;
const reject = async (
	operation: Promise<unknown>,
	message: string
): Promise<void> => {
	try {
		await operation;
	} catch (error) {
		expect((error as Error).message).to.contain(message);
		return;
	}
	expect.fail('operation unexpectedly succeeded');
};
class Wallet extends FakeWallet implements TransferWallet {
	transferFunds = 0;
	transferSigns = 0;
	changeFixedOutput = false;
	protected = new Set<string>();
	released = new Set<string>();
	async fundTransfer(
		template: AnchorTemplate
	): Promise<{ psbt: string; template: AnchorTemplate }> {
		this.transferFunds++;
		if (this.changeFixedOutput) template.tx.txOut[0].value++;
		return { psbt: encodeTx(template.tx).toString('hex'), template };
	}
	async signTransfer(psbt: string): Promise<MsgTx> {
		this.transferSigns++;
		const transaction = decodeTx(Buffer.from(psbt, 'hex'));
		transaction.txIn.forEach((input) => {
			input.witness = [Buffer.alloc(64, 9)];
		});
		return transaction;
	}
	async protectAnchor(anchor: string): Promise<void> {
		this.protected.add(anchor);
	}
	async releaseAnchor(anchor: string): Promise<void> {
		this.protected.delete(anchor);
		this.released.add(anchor);
	}
	async releaseFunding(): Promise<void> {
		return;
	}
}
class Chain extends FakeChain implements TransferChain {
	constructor(private readonly walletRef: Wallet) {
		super(walletRef);
	}
	async isAnchorUnspent(
		outpoint: OutPoint,
		pkScript: Buffer
	): Promise<boolean> {
		const source = this.walletRef.broadcasts.find((tx) =>
			txid(tx).equals(outpoint.hash)
		);
		return (
			!!source?.txOut[outpoint.index]?.pkScript.equals(pkScript) &&
			!this.walletRef.broadcasts.some((tx) =>
				tx.txIn.some(
					(input) =>
						input.prevOut.index === outpoint.index &&
						input.prevOut.hash.equals(outpoint.hash)
				)
			)
		);
	}
	async waitForOutput(
		script: Buffer
	): ReturnType<TransferChain['waitForOutput']> {
		for (const tx of this.walletRef.broadcasts) {
			const outputIndex = tx.txOut.findIndex((output) =>
				output.pkScript.equals(script)
			);
			if (outputIndex >= 0)
				return { tx, outputIndex, block: await this.waitForConfirmation(tx) };
		}
		throw new Error('output not found');
	}
}
interface Setup {
	cfg: FundingWalletConfig;
	wallet: Wallet;
	controller: FundingController;
	receiver: FundingController;
	receiverVerification: FundingVerification;
	restartReceiver(): void;
	request: FundingWalletRequest;
	inputs: OwnedAssetRecord[];
	fault: { type?: number; afterDelivery?: boolean };
	negotiation(): {
		fundingInternalKey: Buffer;
		fundingScript: Buffer;
		channelData: Buffer;
	};
}
const setup = async (
	stxo = true,
	grouped = false,
	freshGroups = false
): Promise<Setup> => {
	const wallet = new Wallet();
	const chain = new Chain(wallet);
	const keys = new TestKeys();
	const stores = memoryFreighterStores();
	const base: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		...(stxo ? { activationHeight: 1 } : {})
	};
	const minter = new Minter({ ...base, wallet });
	await minter.queue({
		name: 'funding-primary',
		type: AssetType.Normal,
		amount: 1000n,
		...(grouped ? { newGroup: true } : {})
	});
	let groupKey: Buffer | undefined;
	if (grouped) {
		const first = await minter.finalize({ feeRate: 1 });
		await minter.waitForConfirmation(first.batchId);
		groupKey = Buffer.from(
			(await stores.assets.listAssets())[0].groupKey!,
			'hex'
		);
	}
	await minter.queue({
		name: 'funding-passive',
		type: AssetType.Normal,
		amount: 123n,
		groupKey
	});
	const minted = await minter.finalize({ feeRate: 1 });
	await minter.waitForConfirmation(minted.batchId);
	const inputs = await stores.assets.listAssets();
	const primary = inputs.find((input) => input.name === 'funding-primary')!;
	const stateStore = new MemoryLightningStore();
	const fetchProvenance = async (input: Proof): Promise<File> => {
		const record = inputs.find(
			(item) =>
				item.scriptKey === input.asset.scriptKey.toString('hex') &&
				item.anchorOutPoint.endsWith(`:${proofOutPoint(input).index}`)
		)!;
		return decodeFile(
			(await stores.proofs.getProofFile(
				record.assetId,
				record.scriptKey,
				record.anchorOutPoint
			))!
		);
	};
	const verification = {
		context: new Freighter(base).verifierContext(),
		fetchProvenance
	};
	const fault: Setup['fault'] = {};
	const receiverVerification: FundingVerification = {
		...verification,
		context: {
			...verification.context,
			...(freshGroups
				? {
						groupVerifier: async (): Promise<void> => {
							throw new Error('unknown group');
						}
				  }
				: {})
		},
		resolveGroupProof: grouped
			? async (key): Promise<File> => {
					if (!key.equals(groupKey!)) throw new Error('wrong requested group');
					return decodeFile(
						(await stores.proofs.getProofFile(
							primary.assetId,
							primary.scriptKey,
							primary.anchorOutPoint
						))!
					);
			  }
			: undefined
	};
	const receiverOptions: FundingControllerOptions = {
		store: new MemoryLightningStore(),
		now: (): bigint => now,
		verification: receiverVerification,
		acceptIncoming: async (): Promise<IncomingFundingAcceptance> => ({
			stxo,
			spender: stxo
		}),
		transport: {
			subscribe: (): (() => void) => (): void => undefined,
			send: async (message): Promise<void> =>
				controller.receive({ ...message, peer: bob })
		}
	};
	let receiver = new FundingController(receiverOptions);
	const controller = new FundingController({
		store: stateStore,
		now: (): bigint => now,
		verification,
		transport: {
			subscribe: (): (() => void) => (): void => undefined,
			send: async (message): Promise<void> => {
				const shouldFail = fault.type === message.type;
				if (shouldFail) fault.type = undefined;
				if (shouldFail && !fault.afterDelivery)
					throw new Error('funding connection lost');
				await receiver.receive({ ...message, peer: alice });
				if (shouldFail)
					throw new Error('funding connection lost after delivery');
			}
		}
	});
	const cfg = { ...base, funding: controller, stateStore };
	return {
		cfg,
		wallet,
		controller,
		get receiver(): FundingController {
			return receiver;
		},
		receiverVerification,
		restartReceiver: (): void => {
			receiver = new FundingController(receiverOptions);
		},
		inputs,
		fault,
		request: {
			terms: {
				peer: bob,
				pendingChannelId: pid,
				expiresAt: now + 600n,
				assets: [
					{ assetId: Buffer.from(primary.assetId, 'hex'), amount: 750n }
				],
				stxo,
				spender: stxo
			},
			feeRate: 1,
			fundingSatoshis: 50_000n
		},
		negotiation: () => ({
			fundingInternalKey: pub(7),
			fundingScript: computeTaprootScript(
				taprootOutputKey(pub(7), controller.get(pid).fundingRoot!).subarray(1)
			),
			channelData: Buffer.from('verified-native-negotiation')
		})
	};
};

describe('native funding wallet', () => {
	it('refuses a stale signing result after another storage client cancels', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		let entered!: () => void;
		let proceed!: () => void;
		const signing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const completed = new Promise<void>((resolve) => {
			proceed = resolve;
		});
		const signTransfer = env.wallet.signTransfer.bind(env.wallet);
		env.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			entered();
			await completed;
			return signTransfer(psbt);
		};
		const pending = reject(funding.fund(pid), 'state changed concurrently');
		await signing;
		const second = new FundingWallet({
			...env.cfg,
			stateStore: {
				transaction: env.cfg.stateStore.transaction.bind(env.cfg.stateStore)
			}
		});
		await second.cancel(pid);
		proceed();
		await pending;
		expect(funding.get(pid).stage).to.equal('cancelled');
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		expect(env.controller.get(pid).phase).to.equal('negotiated');
	});
	it('replays exact virtual packets and signed anchors after failed sends', async () => {
		const env = await setup();
		let funding = new FundingWallet(env.cfg);
		env.fault.type = M.TxAssetOutputProof;
		await reject(funding.prepare(env.request), 'connection lost');
		expect(funding.get(pid).stage).to.equal('signed');
		funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		expect(env.controller.get(pid).phase).to.equal('accepted');
		expect(env.receiver.get(pid).inputProofs).to.have.length(1);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		env.fault.type = M.AssetFundingCreated;
		env.fault.afterDelivery = true;
		await reject(funding.fund(pid), 'connection lost after delivery');
		expect(funding.get(pid).stage).to.equal('signed-anchor');
		const signed = encodeTx(funding.get(pid).signedAnchor!);
		expect(env.receiver.get(pid).phase).to.equal('funding-created');
		funding = new FundingWallet(env.cfg);
		expect((await funding.fund(pid)).stage).to.equal('offered');
		expect(encodeTx(funding.get(pid).signedAnchor!)).to.deep.equal(signed);
		expect(env.wallet.transferSigns).to.equal(1);
		expect(env.wallet.transferFunds).to.equal(1);
	});
	it('funds grouped reissuances and unifies all change in a wallet-owned output', async () => {
		const env = await setup(true, true, true);
		const passive = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		env.request.terms.groupKey = Buffer.from(passive.groupKey!, 'hex');
		env.request.terms.assets = [
			...env.request.terms.assets,
			{ assetId: Buffer.from(passive.assetId, 'hex'), amount: 100n }
		];
		const funding = new FundingWallet(env.cfg);
		const proposed = await funding.prepare(env.request);
		expect(proposed.packets).to.have.length(2);
		expect(env.receiver.get(pid).outputs).to.have.length(2);
		expect(env.receiver.get(pid).terms.groupKey).to.deep.equal(
			env.request.terms.groupKey
		);
		expect(
			env.receiver
				.get(pid)
				.outputs.every(
					(output) =>
						output.groupKey?.groupPubKey.equals(env.request.terms.groupKey!)
				)
		).to.equal(true);
		expect(
			env.receiver
				.get(pid)
				.outputs[0].scriptKey.equals(env.receiver.get(pid).outputs[1].scriptKey)
		).to.equal(false);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = await funding.fund(pid);
		const evidence = {
			anchorTxId: txid(signed.signedAnchor!),
			commitmentState: Buffer.from('multi-asset-native-commitments')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.receiver.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		const confirmed = await funding.confirm(pid);
		await env.receiver.confirm(pid, confirmed.fundingOutputs);
		const available = (await env.cfg.stores.assets.listAssets()).filter(
			(record) => !record.spent && !record.watchOnly
		);
		expect(
			available
				.map((record) => BigInt(record.amount))
				.sort((a, b) => Number(a - b))
		).to.deep.equal([23n, 250n]);
		expect(
			new Set(available.map((record) => record.anchorOutPoint)).size
		).to.equal(1);
		for (const record of available) {
			const file = decodeFile(
				(await env.cfg.stores.proofs.getProofFile(
					record.assetId,
					record.scriptKey,
					record.anchorOutPoint
				))!
			);
			await verifyFile(file, new Freighter(env.cfg).verifierContext());
		}
	});

	it('retains verified group authority for reissuance funding and suffixes across restart', async () => {
		const env = await setup(true, true, true);
		const reissued = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		env.request.terms.groupKey = Buffer.from(reissued.groupKey!, 'hex');
		env.request.terms.assets = [
			{ assetId: Buffer.from(reissued.assetId, 'hex'), amount: 100n }
		];
		const resolve = env.receiverVerification.resolveGroupProof!;
		let resolutions = 0;
		env.receiverVerification.resolveGroupProof = async (key): Promise<File> => {
			resolutions++;
			return resolve(key);
		};
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		expect(resolutions).to.equal(1);
		expect(env.receiver.groupProvenance(pid)).to.have.length(1);
		env.receiverVerification.resolveGroupProof = async (): Promise<File> => {
			throw new Error('anchor refetch forbidden');
		};
		env.restartReceiver();
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = await funding.fund(pid);
		const evidence = {
			anchorTxId: txid(signed.signedAnchor!),
			commitmentState: Buffer.from('confirmed group commitment')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.receiver.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		const confirmed = await funding.confirm(pid);
		await env.receiver.confirm(pid, confirmed.fundingOutputs);
		expect(env.receiver.get(pid).phase).to.equal('active');
		expect(resolutions).to.equal(1);
		await reject(
			env.receiverVerification.context.groupVerifier(
				env.request.terms.groupKey!
			),
			'unknown group'
		);
	});

	it('verifies a fresh group transfer and rejects invalid ownership before fetching history', async () => {
		const env = await setup(true, true, true);
		const funding = new FundingWallet(env.cfg);
		env.request.terms.groupKey = Buffer.from(env.inputs[0].groupKey!, 'hex');
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = await funding.fund(pid);
		const evidence = {
			anchorTxId: txid(signed.signedAnchor!),
			commitmentState: Buffer.from('asset transfer commitment')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		await funding.confirm(pid);
		const record = (await env.cfg.stores.assets.listAssets()).find(
			(input) => !input.spent && input.amount === '250'
		)!;
		const history = decodeFile(
			(await env.cfg.stores.proofs.getProofFile(
				record.assetId,
				record.scriptKey,
				record.anchorOutPoint
			))!
		);
		expect(history.proofs.length).to.be.greaterThan(1);
		const owned = await signFundingOwnershipProof(fileLastProof(history), {
			chainParamsHrp: 'taprt',
			signer: env.cfg.signer,
			scriptKeyDerivation: {
				rawKey: toPsbtKeyDescriptor(keyFromRecord(record.scriptKeyDescriptor!)),
				tweak: record.scriptKeyTweak
					? Buffer.from(record.scriptKeyTweak, 'hex')
					: Buffer.alloc(0)
			}
		});
		let fetched = 0;
		const verification: FundingVerification = {
			...env.receiverVerification,
			resolveGroupProof: async () => {
				throw new Error('self-contained history should suffice');
			},
			fetchProvenance: async () => {
				fetched++;
				return history;
			}
		};
		const verified = await verifyFundingInput(owned, verification);
		expect(verified.snapshot.asset.amount).to.equal(250n);
		expect(verified.groupProofs).to.have.length(1);
		expect(fetched).to.equal(1);
		const bad = {
			...owned,
			challengeWitness: owned.challengeWitness!.map((item) => Buffer.from(item))
		};
		bad.challengeWitness[0][0] ^= 1;
		await reject(verifyFundingInput(bad, verification), 'CHALLENGE_WITNESS');
		expect(fetched).to.equal(1);
		const brokenFirst = fileProofAt(history, 0);
		brokenFirst.asset.prevWitnesses[0].txWitness[0][0] ^= 1;
		const invalid = newFile(history.version, [
			brokenFirst,
			...history.proofs
				.slice(1)
				.map((_, index) => fileProofAt(history, index + 1))
		]);
		await reject(verifyFundingInput(owned, verification, invalid), '');
		await reject(
			verification.context.groupVerifier(owned.asset.groupKey!.groupPubKey),
			'unknown group'
		);
	});

	it('rejects substituted group anchors and refreshes an orphaned retained prefix without trusting cached group knowledge', async () => {
		const env = await setup(true, true, true);
		const reissued = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		const history = decodeFile(
			(await env.cfg.stores.proofs.getProofFile(
				reissued.assetId,
				reissued.scriptKey,
				reissued.anchorOutPoint
			))!
		);
		const owned = await signFundingOwnershipProof(fileLastProof(history), {
			chainParamsHrp: 'taprt',
			signer: env.cfg.signer,
			scriptKeyDerivation: {
				rawKey: toPsbtKeyDescriptor(
					keyFromRecord(reissued.scriptKeyDescriptor!)
				),
				tweak: Buffer.alloc(0)
			}
		});
		const verification: FundingVerification = {
			...env.receiverVerification,
			fetchProvenance: async () => history
		};
		const verified = await verifyFundingInput(owned, verification);
		const other = await setup(true, true, true);
		const wrong = await other.receiverVerification.resolveGroupProof!(
			Buffer.from(other.inputs[0].groupKey!, 'hex')
		);
		// Identical deterministic wallets mint the same group. Change its declared
		// identity to ensure the resolver cannot substitute an unrelated key.
		const wrongFirst = fileProofAt(wrong, 0);
		wrongFirst.asset.groupKey!.groupPubKey = pub(15);
		await reject(
			verifyFundingInput(owned, {
				...verification,
				resolveGroupProof: async () => newFile(wrong.version, [wrongFirst])
			}),
			'requested group'
		);
		const anchor = fileProofAt(verified.groupProofs[0], 0);
		const refreshed = {
			...anchor,
			blockHeader: {
				...anchor.blockHeader,
				nonce: anchor.blockHeader.nonce + 1
			}
		};
		let resolutions = 0;
		const reorg: FundingVerification = {
			...verification,
			groupProofs: verified.groupProofs,
			context: {
				...verification.context,
				groupVerifier: async () => undefined,
				headerVerifier: async (header, height) => {
					if (height === anchor.blockHeight) {
						if (header.nonce !== refreshed.blockHeader.nonce)
							throw new Error('orphaned group anchor');
						return;
					}
					await verification.context.headerVerifier(header, height);
				}
			},
			resolveGroupProof: async () => {
				resolutions++;
				return newFile(verified.groupProofs[0].version, [refreshed]);
			}
		};
		await reject(
			verifyFundingInput(owned, { ...reorg, resolveGroupProof: undefined }),
			'orphaned group anchor'
		);
		const result = await verifyFundingInput(owned, reorg);
		expect(resolutions).to.equal(1);
		expect(fileProofAt(result.groupProofs[0], 0).blockHeader.nonce).to.equal(
			refreshed.blockHeader.nonce
		);
		expect(encodeFile(result.groupProofs[0])).not.to.deep.equal(
			encodeFile(verified.groupProofs[0])
		);
		const badAnchor = { ...refreshed, groupKeyReveal: undefined };
		await reject(
			verifyFundingInput(owned, {
				...reorg,
				resolveGroupProof: async () =>
					newFile(verified.groupProofs[0].version, [badAnchor])
			}),
			'requested group'
		);
	});
	it('rejects unrelated asset IDs and forged group terms before reserving or signing', async () => {
		const env = await setup();
		let signatures = 0;
		env.cfg.signer = {
			signVirtualTx: async (): Promise<Buffer> => {
				signatures++;
				throw new Error('unexpected funding signature');
			}
		};
		const other = env.inputs.find((input) => input.name === 'funding-passive')!;
		env.request.terms.assets = [
			...env.request.terms.assets,
			{ assetId: Buffer.from(other.assetId, 'hex'), amount: 100n }
		];
		const funding = new FundingWallet(env.cfg);
		await reject(funding.prepare(env.request), 'one authenticated group');
		env.request.terms.groupKey = pub(9);
		await reject(funding.prepare(env.request), 'agreed group');
		expect(
			(await env.cfg.stores.assets.listAssets()).every(
				(input) => !input.reservedBy
			)
		).to.equal(true);
		expect(env.wallet.transferSigns).to.equal(0);
		expect(signatures).to.equal(0);
	});
	for (const stxo of [false, true])
		it(`reserves, funds, recovers and preserves change/passive provenance with STXO ${stxo}`, async () => {
			const env = await setup(stxo);
			let funding = new FundingWallet(env.cfg);
			const proposed = await funding.prepare(env.request);
			expect(proposed.stage).to.equal('proposed');
			expect(proposed.inputs).to.have.length(2);
			expect(proposed.packets).to.have.length(2);
			expect(env.controller.get(pid).phase).to.equal('accepted');
			expect(env.receiver.get(pid).terms.assets[0].amount).to.equal(750n);
			expect(
				(await env.cfg.stores.assets.listAssets()).every(
					(asset) => asset.reservedBy === `funding:${pid.toString('hex')}`
				)
			).to.equal(true);
			await env.controller.markNegotiated(pid, env.negotiation());
			await env.receiver.markNegotiated(pid, env.negotiation());
			funding = new FundingWallet(env.cfg);
			const signed = await funding.fund(pid);
			expect(signed.stage).to.equal('offered');
			expect(signed.signedAnchor!.txOut[0].value).to.equal(50_000n);
			expect(signed.signedAnchor!.txOut[0].pkScript).to.deep.equal(
				env.negotiation().fundingScript
			);
			await reject(funding.cancel(pid), 'must remain reserved');
			await new FundingWallet(env.cfg).fund(pid);
			expect(env.wallet.transferSigns).to.equal(1);
			const evidence = {
				anchorTxId: txid(signed.signedAnchor!),
				commitmentState: Buffer.from('native-peer-signature-state')
			};
			await env.controller.markPeerCommitted(pid, evidence);
			await env.receiver.markPeerCommitted(pid, evidence);
			await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
			funding = new FundingWallet(env.cfg);
			const confirmed = await funding.confirm(pid);
			expect(confirmed.stage).to.equal('confirmed');
			await env.receiver.confirm(pid, confirmed.fundingOutputs);
			const records = await env.cfg.stores.assets.listAssets();
			for (const input of env.inputs)
				expect(
					records.find(
						(r) =>
							r.anchorOutPoint === input.anchorOutPoint &&
							r.assetId === input.assetId
					)!.spent
				).to.equal(true);
			const available = records.filter(
				(record) => !record.spent && !record.watchOnly
			);
			expect(
				available
					.map((record) => BigInt(record.amount))
					.sort((a, b) => Number(a - b))
			).to.deep.equal([123n, 250n]);
			const channel = records.find(
				(record) => record.watchOnly && record.amount === '750'
			)!;
			expect(channel.anchorOutPoint.endsWith(':0')).to.equal(true);
			for (const record of [...available, channel]) {
				const file = decodeFile(
					(await env.cfg.stores.proofs.getProofFile(
						record.assetId,
						record.scriptKey,
						record.anchorOutPoint
					))!
				);
				await verifyFile(file, new Freighter(env.cfg).verifierContext());
			}
			expect(env.wallet.released.has(env.inputs[0].anchorOutPoint)).to.equal(
				true
			);
			expect(env.wallet.protected.has(available[0].anchorOutPoint)).to.equal(
				true
			);
		});
	it('cancels before anchor signing and releases only its own unchanged reservations', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		expect((await funding.cancel(pid)).stage).to.equal('cancelled');
		expect(
			(await env.cfg.stores.assets.listAssets()).every(
				(asset) => !asset.reservedBy && !asset.spent
			)
		).to.equal(true);
		expect(env.wallet.transferSigns).to.equal(0);
		await reject(funding.fund(pid), 'not been negotiated');
	});
	it('cannot fund an anchor whose passive asset belongs to another reservation', async () => {
		const env = await setup();
		const passive = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		expect(
			await env.cfg.stores.assets.reserveAssets!('other-transfer', [passive])
		).to.equal(true);
		await reject(
			new FundingWallet(env.cfg).prepare(env.request),
			'anchor is reserved'
		);
		expect(env.wallet.transferSigns).to.equal(0);
	});
	it('rejects wallet mutation of the fixed funding output before Bitcoin signing', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		env.wallet.changeFixedOutput = true;
		await reject(funding.fund(pid), 'fixed funding output');
		expect(env.wallet.transferSigns).to.equal(0);
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		await funding.cancel(pid);
	});
});

describe('atomic funding reservation release', () => {
	it('checks the entire expected set and never releases a foreign owner', async () => {
		const env = await setup();
		const store = new MemoryAssetStore();
		for (const input of env.inputs) await store.putAsset(input);
		await store.reserveAssets('owner', env.inputs);
		expect(await store.releaseAssets('foreign', env.inputs)).to.equal(false);
		expect(
			(await store.listAssets()).every((input) => input.reservedBy === 'owner')
		).to.equal(true);
		const changed = env.inputs.map((input, index) =>
			index ? { ...input, asset: '00' } : input
		);
		expect(await store.releaseAssets('owner', changed)).to.equal(false);
		expect(
			(await store.listAssets()).every((input) => input.reservedBy === 'owner')
		).to.equal(true);
		expect(await store.releaseAssets('owner', env.inputs)).to.equal(true);
		expect(await store.releaseAssets('owner', env.inputs)).to.equal(true);
		await store.reserveAssets('owner', env.inputs);
		await store.putAsset({ ...env.inputs[1], spent: true });
		expect(await store.releaseAssets('owner', env.inputs)).to.equal(false);
		expect((await store.listAssets())[0].reservedBy).to.equal('owner');
	});
});
