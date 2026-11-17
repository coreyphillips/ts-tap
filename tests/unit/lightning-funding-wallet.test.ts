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
	keyFromRecord,
	storesLock,
	type FlowLock,
	type OwnedAssetRecord
} from '../../src/tapgarden';
import {
	Freighter,
	memoryFreighterStores,
	type FreighterConfig,
	type TransferWallet,
	type TransferChain
} from '../../src/tapfreighter';
import type { FundedTransfer } from '../../src/tapfreighter';
import type { AnchorTemplate } from '../../src/tapsend';
import type { AssetTransition } from '../../src/tapgarden';
import {
	FundingController,
	fundingInputKey,
	verifyConfirmedFundingInput,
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
	/** The fee this wallet reports, when it reports one. */
	fee?: bigint;
	limits: unknown[] = [];
	fundingReleases: string[] = [];
	async fundTransfer(
		template: AnchorTemplate,
		_feeRate?: number,
		_reservationId?: string,
		limits?: unknown
	): Promise<FundedTransfer> {
		this.transferFunds++;
		this.limits.push(limits);
		if (this.changeFixedOutput) template.tx.txOut[0].value++;
		return {
			psbt: encodeTx(template.tx).toString('hex'),
			template,
			...(this.fee !== undefined ? { fee: this.fee } : {})
		};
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
	async releaseFunding(reservationId = ''): Promise<void> {
		this.fundingReleases.push(reservationId);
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
	freighter: Freighter;
	/** Every scope the wallet's lock was asked for, in order. */
	scopes: string[];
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
	// The lock the wallet's coordinators share, watched: no message may go
	// to the peer while its `wallet` scope is held.
	const shared = storesLock(stores);
	const held = new Set<string>();
	const scopes: string[] = [];
	const lock: FlowLock = (scope, fn) =>
		shared(scope, async () => {
			scopes.push(scope);
			held.add(scope);
			try {
				return await fn();
			} finally {
				held.delete(scope);
			}
		});
	const base: FreighterConfig = {
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		lock,
		network: 'regtest',
		...(stxo ? { activationHeight: 1 } : {})
	};
	const freighter = new Freighter(base);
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
		context: freighter.verifierContext(),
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
				if (held.has('wallet'))
					throw new Error('a peer message was sent under the wallet scope');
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
	const cfg: FundingWalletConfig = {
		funding: controller,
		stateStore,
		keyRing: keys,
		signer: keys,
		wallet,
		chain,
		stores,
		verifierContext: freighter.verifierContext(),
		lock,
		network: 'regtest'
	};
	return {
		cfg,
		freighter,
		scopes,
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
	it('takes the terms a controller reads back from its store as the terms it was given, and still refuses terms that differ', async () => {
		const env = await setup();
		const first = await new FundingWallet(env.cfg).prepare(env.request);
		// What a host hands over when it asks again after a restart: not the
		// object of the first call, but the terms of the controller's row.
		const stored = env.controller.get(pid).terms;
		const restarted = new FundingWallet(env.cfg);
		const again = await restarted.prepare({ ...env.request, terms: stored });
		expect(again.stage).to.equal(first.stage);
		// The same terms with their fields in another order, and each asset
		// with the empty list a decoded asset carries.
		const reordered = Object.fromEntries(
			Object.entries(stored).reverse()
		) as typeof stored;
		reordered.assets = stored.assets.map((held) => ({
			...Object.fromEntries(Object.entries(held).reverse()),
			unknownRecords: []
		})) as typeof stored.assets;
		expect(Object.keys(reordered)).to.not.deep.equal(Object.keys(stored));
		expect(
			(await restarted.prepare({ ...env.request, terms: reordered })).stage
		).to.equal(first.stage);
		// Terms that are others are refused as before, whatever their order.
		await reject(
			restarted.prepare({
				...env.request,
				terms: { ...reordered, expiresAt: stored.expiresAt + 1n }
			}),
			'funding wallet terms changed'
		);
		await reject(
			restarted.prepare({
				...env.request,
				terms: {
					...stored,
					assets: stored.assets.map((held) => ({
						...held,
						amount: held.amount + 1n
					}))
				}
			}),
			'funding wallet terms changed'
		);
		await reject(
			restarted.prepare({
				...env.request,
				fundingSatoshis: env.request.fundingSatoshis + 1n
			}),
			'funding wallet terms changed'
		);
	});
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
		// Another process over the same stores: its lock does not exclude ours.
		const second = new FundingWallet({ ...env.cfg, lock: storesLock({}) });
		await second.cancel(pid);
		proceed();
		await pending;
		expect(funding.get(pid).stage).to.equal('cancelled');
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		// The cancel ended the controller's flow for good.
		expect(env.controller.get(pid).phase).to.equal('failed');
		expect(env.controller.get(pid).givenUp).to.equal(true);
	});
	it('asks the host about what the wallet funded before anything is signed or offered, and gives the funding back when it refuses', async () => {
		const env = await setup();
		const seen: FundedTransfer[] = [];
		let refuses = true;
		const funding = new FundingWallet({
			...env.cfg,
			checkFunded: async (funded): Promise<void> => {
				seen.push(funded);
				if (refuses) throw new Error('an input is no witness spend');
			}
		});
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const releases = env.wallet.fundingReleases.length;
		await reject(funding.fund(pid), 'an input is no witness spend');
		// Asked once, with what the wallet funded: from native witness coins
		// only, which is all a channel's funding may spend.
		expect(seen).to.have.length(1);
		expect(env.wallet.limits).to.deep.equal([{ nativeWitnessOnly: true }]);
		expect(seen[0].psbt).to.equal(
			encodeTx(seen[0].template.tx).toString('hex')
		);
		// Nothing was signed, kept or offered, and the wallet has its coins
		// back: once for a funding a step may have left, once for this one.
		expect(env.wallet.transferSigns).to.equal(0);
		expect(env.wallet.fundingReleases.slice(releases)).to.have.length(2);
		expect(funding.get(pid).stage).to.equal('proposed');
		expect(funding.get(pid).psbt).to.equal(undefined);
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		expect(env.receiver.get(pid).phase).to.not.equal('funding-created');
		// A funding the host takes goes on, and the snapshot gives its PSBT.
		refuses = false;
		const offered = await funding.fund(pid);
		expect(offered.stage).to.equal('offered');
		expect(seen).to.have.length(2);
		expect(offered.psbt).to.equal(seen[1].psbt);
		expect(env.wallet.transferSigns).to.equal(1);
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
				.outputs.every((output) =>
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
			await verifyFile(file, env.freighter.verifierContext());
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
			await new FundingWallet(env.cfg).fund(pid);
			expect(env.wallet.transferSigns).to.equal(1);
			const evidence = {
				anchorTxId: txid(signed.signedAnchor!),
				commitmentState: Buffer.from('native-peer-signature-state')
			};
			await env.controller.markPeerCommitted(pid, evidence);
			// The peer committed: from here the transaction may be published.
			await reject(funding.cancel(pid), 'must remain reserved');
			await env.receiver.markPeerCommitted(pid, evidence);
			await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
			// The anchor is spent on chain and the funding is not stored yet:
			// reconcile leaves the reserved inputs to the flow that holds them.
			expect(await env.freighter.reconcile()).to.deep.equal([]);
			expect(
				(await env.cfg.stores.assets.listAssets()).some(
					(record) => record.spentExternally || record.spent
				)
			).to.equal(false);
			funding = new FundingWallet(env.cfg);
			const confirmed = await funding.confirm(pid);
			expect(confirmed.stage).to.equal('confirmed');
			await env.receiver.confirm(pid, confirmed.fundingOutputs);
			const records = await env.cfg.stores.assets.listAssets();
			// Confirming again, also from a flow that never recorded it did,
			// stores the same thing.
			const stored = JSON.stringify(records);
			await new FundingWallet(env.cfg).confirm(pid);
			env.cfg.stateStore.transaction((tx) => {
				const [key] = tx.keys('tap/funding-wallet/v1/');
				tx.put(key, tx.get(key)!.replace('"confirmed"', '"offered"'));
			});
			expect(funding.get(pid).stage).to.equal('offered');
			expect((await funding.confirm(pid)).stage).to.equal('confirmed');
			expect(JSON.stringify(await env.cfg.stores.assets.listAssets())).to.equal(
				stored
			);
			expect(await env.freighter.reconcile()).to.deep.equal([]);
			// Select and reserve, then the confirmed write, ran under `wallet`,
			// each inside the flow's own scope.
			const flowScope = `funding:${pid.toString('hex')}`;
			expect(
				env.scopes.filter((scope) => scope === 'wallet').length
			).to.be.greaterThan(1);
			expect(env.scopes).to.include(flowScope);
			expect(env.wallet.fundingReleases).to.include(flowScope);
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
				await verifyFile(file, env.freighter.verifierContext());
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

describe('the asset outputs of a funding transaction, brought back with no flow on record', () => {
	const owner = `funding:${pid.toString('hex')}`;
	for (const stxo of [true, false])
		it(`stores from the change record alone what confirm stores, with STXO ${stxo}`, async () => {
			const env = await setup(stxo);
			const funding = new FundingWallet(env.cfg);
			await funding.prepare(env.request);
			// Nothing is signed yet, so there is nothing to carry.
			expect(funding.changeRecord(pid)).to.equal(undefined);
			await env.controller.markNegotiated(pid, env.negotiation());
			await env.receiver.markNegotiated(pid, env.negotiation());
			const signed = (await funding.fund(pid)).signedAnchor!;
			const record = funding.changeRecord(pid)!;
			expect(record).to.include({
				version: 1,
				pendingChannelId: pid.toString('hex'),
				fundingTxid: Buffer.from(txid(signed)).reverse().toString('hex'),
				stxo
			});
			// It survives the way through a backup, which is JSON.
			const carried = JSON.parse(JSON.stringify(record));
			const evidence = {
				anchorTxId: txid(signed),
				commitmentState: Buffer.from('native-peer-signature-state')
			};
			await env.controller.markPeerCommitted(pid, evidence);
			await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
			// A wallet as a restore leaves it: the on-chain records, with the
			// inputs still reserved, and no flow.
			const restored = new FundingWallet({
				...env.cfg,
				stateStore: new MemoryLightningStore()
			});
			expect(restored.list()).to.deep.equal([]);
			// Another transaction is not the funding transaction on record.
			await reject(
				restored.restoreTransition(carried, {
					...signed,
					lockTime: signed.lockTime + 1
				}),
				'not the funding transaction on record'
			);
			await reject(
				restored.restoreTransition({ ...carried, version: 2 }, signed),
				'unknown funding change record'
			);
			const before = await env.cfg.stores.assets.listAssets();
			expect(before.every((item) => item.reservedBy === owner)).to.equal(true);
			const stored = await restored.restoreTransition(carried, signed);
			const after = await env.cfg.stores.assets.listAssets();
			// Every input is spent and no longer reserved.
			for (const input of before) {
				const current = after.find(
					(item) =>
						item.anchorOutPoint === input.anchorOutPoint &&
						item.assetId === input.assetId &&
						item.scriptKey === input.scriptKey
				)!;
				expect(current.spent).to.equal(true);
				expect(current.reservedBy).to.equal(undefined);
			}
			// The wallet's own outputs are back, each with a proof file.
			const mine = stored.filter((item) => !item.watchOnly && !item.spent);
			expect(mine.length).to.be.greaterThan(0);
			for (const item of mine)
				expect(
					await env.cfg.stores.proofs.getProofFile(
						item.assetId,
						item.scriptKey,
						item.anchorOutPoint
					)
				).to.not.equal(undefined);
			const total = (records: OwnedAssetRecord[]): bigint =>
				records.reduce((sum, item) => sum + BigInt(item.amount), 0n);
			// What went in is the channel's 750 and the rest, which came back.
			expect(total(mine)).to.equal(total(before) - 750n);
			// A repeat changes nothing, and neither does the flow's own
			// confirm: it stores exactly what was stored from the record.
			const written = JSON.stringify(after);
			await restored.restoreTransition(carried, signed);
			expect(JSON.stringify(await env.cfg.stores.assets.listAssets())).to.equal(
				written
			);
			await funding.confirm(pid);
			expect(JSON.stringify(await env.cfg.stores.assets.listAssets())).to.equal(
				written
			);
			expect(env.wallet.fundingReleases).to.include(owner);
		});
});

describe('a funding whose input proof names a block that left the best chain', () => {
	// As on testnet4: the block of an input's anchor is replaced at its
	// height by one that holds the same transaction, after the input was
	// selected and before the funding confirmed.
	const owner = `funding:${pid.toString('hex')}`;
	const chainOf = (env: Setup): FakeChain =>
		env.cfg.chain as unknown as FakeChain;
	const primaryOf = (env: Setup): OwnedAssetRecord =>
		env.inputs.find((input) => input.name === 'funding-primary')!;
	const storedFile = async (
		env: Setup,
		record: OwnedAssetRecord
	): Promise<Buffer> =>
		(await env.cfg.stores.proofs.getProofFile(
			record.assetId,
			record.scriptKey,
			record.anchorOutPoint
		))!;
	const nonceOf = (p: Proof): number => p.blockHeader.nonce;
	/** A funding signed, committed to by the peer and published. */
	const published = async (
		env: Setup
	): Promise<{ funding: FundingWallet; signed: MsgTx; anchor: MsgTx }> => {
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = (await funding.fund(pid)).signedAnchor!;
		const evidence = {
			anchorTxId: txid(signed),
			commitmentState: Buffer.from('native-peer-signature-state')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.receiver.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		const anchor = fileLastProof(
			decodeFile(await storedFile(env, primaryOf(env)))
		).anchorTx;
		return { funding, signed, anchor };
	};

	it('confirms on the funder, which stores the input proof moved to the block that holds it now', async () => {
		const env = await setup();
		const { funding, anchor } = await published(env);
		const before = decodeFile(await storedFile(env, primaryOf(env)));
		chainOf(env).replace(anchor);
		await reject(
			verifyFile(before, env.freighter.verifierContext()),
			'not on the best chain'
		);
		const confirmed = await funding.confirm(pid);
		expect(confirmed.stage).to.equal('confirmed');
		expect(env.controller.get(pid).phase).to.equal('active');
		// The wallet's proof store holds the input moved, at the same height,
		// with every asset transition as it was.
		const after = decodeFile(await storedFile(env, primaryOf(env)));
		await verifyFile(after, env.freighter.verifierContext());
		const moved = fileLastProof(after),
			old = fileLastProof(before);
		expect(moved.blockHeight).to.equal(old.blockHeight);
		expect(nonceOf(moved)).not.to.equal(nonceOf(old));
		expect(encodeTx(moved.anchorTx)).to.deep.equal(encodeTx(old.anchorTx));
		expect(moved.asset).to.deep.equal(old.asset);
		// So is the co-anchored passive asset, and the flow's own copy.
		const passive = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		await verifyFile(
			decodeFile(await storedFile(env, passive)),
			env.freighter.verifierContext()
		);
		for (const history of env.controller.provenance(pid).values())
			expect(nonceOf(fileLastProof(history))).to.equal(nonceOf(moved));
		expect(nonceOf(env.controller.get(pid).inputProofs[0])).to.equal(
			nonceOf(moved)
		);
		// The inputs are spent and the change is the wallet's.
		const records = await env.cfg.stores.assets.listAssets();
		for (const input of env.inputs)
			expect(
				records.find(
					(r) =>
						r.anchorOutPoint === input.anchorOutPoint &&
						r.assetId === input.assetId
				)!.spent
			).to.equal(true);
		expect(
			records
				.filter((record) => !record.spent && !record.watchOnly)
				.map((record) => record.amount)
				.sort()
		).to.deep.equal(['123', '250']);
		// A second pass finds nothing to move, and stores the same.
		const stored = await storedFile(env, primaryOf(env));
		await new FundingWallet(env.cfg).confirm(pid);
		expect(await storedFile(env, primaryOf(env))).to.deep.equal(stored);
	});

	it('confirms on the acceptor, which keeps the input proof moved with the flow', async () => {
		const env = await setup();
		const { funding, anchor } = await published(env);
		const confirmed = await funding.confirm(pid);
		// The acceptor confirms after the block is replaced.
		chainOf(env).replace(anchor);
		const held = env.receiver.get(pid).inputProofs[0];
		await reject(
			env.receiver.confirm(pid, confirmed.fundingOutputs),
			'not on the best chain'
		);
		// As a host verifies the input from the flow's histories, before it
		// builds the funding outputs' files.
		const histories: FundingVerification = {
			...env.receiverVerification,
			fetchProvenance: async (input) =>
				env.receiver.provenance(pid).get(fundingInputKey(input))!
		};
		await reject(verifyFundingInput(held, histories), 'not on the best chain');
		const verified = await verifyConfirmedFundingInput(
			held,
			histories,
			chainOf(env)
		);
		expect(nonceOf(verified.proof)).not.to.equal(nonceOf(held));
		expect(nonceOf(fileLastProof(verified.provenance))).to.equal(
			nonceOf(verified.proof)
		);
		await env.receiver.confirm(pid, confirmed.fundingOutputs, chainOf(env));
		expect(env.receiver.get(pid).phase).to.equal('active');
		const proof = env.receiver.get(pid).inputProofs[0];
		expect(proof.blockHeight).to.equal(held.blockHeight);
		expect(nonceOf(proof)).not.to.equal(nonceOf(held));
		// The ownership signature still holds: only chain inclusion moved.
		expect(proof.challengeWitness).to.deep.equal(held.challengeWitness);
		for (const history of env.receiver.provenance(pid).values()) {
			expect(nonceOf(fileLastProof(history))).to.equal(nonceOf(proof));
			await verifyFile(history, env.freighter.verifierContext());
		}
		// Stored: confirming again needs no chain to move it.
		await env.receiver.recheckConfirmation(pid);
		expect(env.receiver.get(pid).phase).to.equal('active');
	});

	it('fails closed, saying so, when the anchor transaction is in no block now', async () => {
		const env = await setup();
		const { funding, signed, anchor } = await published(env);
		const chain = chainOf(env);
		await chain.waitForConfirmation(signed);
		chain.reorgOut(anchor);
		chain.evictMempool();
		const before = await storedFile(env, primaryOf(env));
		const id = Buffer.from(txid(anchor)).reverse().toString('hex');
		await reject(funding.confirm(pid), 'ERR_TAPGARDEN_ANCHOR_LEFT_CHAIN');
		await reject(
			funding.confirm(pid),
			`anchor transaction ${id} is in no block`
		);
		// Nothing moved, nothing was stored, and the funding holds its inputs.
		expect(funding.get(pid).stage).to.equal('offered');
		expect(env.controller.get(pid).phase).not.to.equal('active');
		expect(await storedFile(env, primaryOf(env))).to.deep.equal(before);
		const records = await env.cfg.stores.assets.listAssets();
		expect(records.some((record) => record.spent)).to.equal(false);
		expect(
			records.filter((record) => record.reservedBy === owner)
		).to.have.length(env.inputs.length);
		await reject(
			env.receiver.confirm(pid, funding.get(pid).fundingOutputs, chain),
			'ERR_TAPGARDEN_ANCHOR_LEFT_CHAIN'
		);
	});

	it('brings the outputs back from the change record alone, with the input proof moved', async () => {
		const env = await setup();
		const { funding, signed, anchor } = await published(env);
		const carried = JSON.parse(JSON.stringify(funding.changeRecord(pid)!));
		chainOf(env).replace(anchor);
		const restored = new FundingWallet({
			...env.cfg,
			stateStore: new MemoryLightningStore()
		});
		const stored = await restored.restoreTransition(carried, signed);
		expect(
			stored
				.filter((item) => !item.watchOnly && !item.spent)
				.map((item) => item.amount)
				.sort()
		).to.deep.equal(['123', '250']);
		await verifyFile(
			decodeFile(await storedFile(env, primaryOf(env))),
			env.freighter.verifierContext()
		);
	});

	it('is passed over at selection, and the open says so when nothing else covers it', async () => {
		const env = await setup();
		const primary = primaryOf(env);
		chainOf(env).replace(
			fileLastProof(decodeFile(await storedFile(env, primary))).anchorTx
		);
		await reject(
			new FundingWallet(env.cfg).prepare(env.request),
			`insufficient spendable assets for channel funding: ${primary.amount} more are held by proofs that name a block that left the best chain`
		);
		expect(
			(await env.cfg.stores.assets.listAssets()).every(
				(record) => !record.reservedBy
			)
		).to.equal(true);
		expect(env.wallet.transferSigns).to.equal(0);
	});

	it('still fails the open on a proof that fails for another reason, whose blocks are all on the best chain', async () => {
		const env = await setup();
		const primary = primaryOf(env);
		const passive = env.inputs.find(
			(input) => input.name === 'funding-passive'
		)!;
		await env.cfg.stores.proofs.putProofFile(
			primary.assetId,
			primary.scriptKey,
			await storedFile(env, passive),
			primary.anchorOutPoint
		);
		await reject(
			new FundingWallet(env.cfg).prepare(env.request),
			'differs from its provenance'
		);
		expect(
			(await env.cfg.stores.assets.listAssets()).every(
				(record) => !record.reservedBy
			)
		).to.equal(true);
	});

	it('is moved by the reorg repair while the funding holds it, since a reservation is not a spend', async () => {
		const env = await setup();
		const { anchor } = await published(env);
		chainOf(env).replace(anchor);
		const reserved = (await env.cfg.stores.assets.listAssets()).filter(
			(record) => record.reservedBy === owner && !record.spent
		);
		expect(reserved).to.have.length(env.inputs.length);
		const repaired = await env.freighter.repairProofs();
		expect(repaired.filter((item) => item.error)).to.deep.equal([]);
		expect(repaired).to.have.length(reserved.length);
		for (const record of reserved)
			await verifyFile(
				decodeFile(await storedFile(env, record)),
				env.freighter.verifierContext()
			);
	});
});

describe('a proof import over an input that a funding holds', () => {
	// As on testnet4: the funding reserved its inputs and spent their
	// anchors on chain, and a proof of one input was imported again, as a
	// close's recovery brings a re-mined output back, before the funding
	// was recorded as confirmed.
	const owner = `funding:${pid.toString('hex')}`;
	const primaryOf = (env: Setup): OwnedAssetRecord =>
		env.inputs.find((input) => input.name === 'funding-primary')!;
	const current = async (
		env: Setup,
		record: OwnedAssetRecord
	): Promise<OwnedAssetRecord> =>
		(await env.cfg.stores.assets.listAssets()).find(
			(item) =>
				item.anchorOutPoint === record.anchorOutPoint &&
				item.assetId === record.assetId &&
				item.scriptKey === record.scriptKey
		)!;
	/** A funding signed, committed to by the peer and published. */
	const published = async (env: Setup): Promise<FundingWallet> => {
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = (await funding.fund(pid)).signedAnchor!;
		const evidence = {
			anchorTxId: txid(signed),
			commitmentState: Buffer.from('native-peer-signature-state')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.receiver.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		return funding;
	};
	const imported = async (
		env: Setup,
		record: OwnedAssetRecord
	): Promise<OwnedAssetRecord> =>
		env.freighter.importProof(
			(await env.cfg.stores.proofs.getProofFile(
				record.assetId,
				record.scriptKey,
				record.anchorOutPoint
			))!,
			{
				scriptKey: keyFromRecord(record.scriptKeyDescriptor!),
				anchorKey: keyFromRecord(record.anchorKeyDescriptor!)
			}
		);
	/** The wallet's own unspent amounts, sorted. */
	const own = async (env: Setup): Promise<string[]> =>
		(await env.cfg.stores.assets.listAssets())
			.filter((record) => !record.spent && !record.watchOnly)
			.map((record) => record.amount)
			.sort();

	it('leaves the record unspent and reserved, and the funding then stores its outputs', async () => {
		const env = await setup();
		const funding = await published(env);
		const primary = primaryOf(env);
		const before = await current(env, primary);
		expect(before.reservedBy).to.equal(owner);
		const record = await imported(env, primary);
		expect(record.spent).to.equal(false);
		const after = await current(env, primary);
		expect(after.spent).to.equal(false);
		expect(after.reservedBy).to.equal(owner);
		expect(after.reservedAt).to.equal(before.reservedAt);
		expect((await funding.confirm(pid)).stage).to.equal('confirmed');
		for (const input of env.inputs)
			expect((await current(env, input)).spent).to.equal(true);
		expect(await own(env)).to.deep.equal(['123', '250']);
	});

	it('leaves a record a send reserved to that send, on an anchor spent on chain', async () => {
		const env = await setup();
		const primary = primaryOf(env);
		expect(
			await env.cfg.stores.assets.reserveAssets!('send:one', [primary])
		).to.equal(true);
		const [hash, index] = primary.anchorOutPoint.split(':');
		env.wallet.broadcasts.push({
			version: 2,
			txIn: [
				{
					prevOut: {
						hash: Buffer.from(hash, 'hex').reverse(),
						index: Number(index)
					},
					signatureScript: Buffer.alloc(0),
					witness: [],
					sequence: 0xffffffff
				}
			],
			txOut: [{ value: 1n, pkScript: Buffer.from('51', 'hex') }],
			lockTime: 0
		});
		await imported(env, primary);
		const after = await current(env, primary);
		expect(after.spent).to.equal(false);
		expect(after.reservedBy).to.equal('send:one');
		// Unreserved, the same import finds the anchor spent.
		await env.cfg.stores.assets.releaseAssets!('send:one');
		expect((await imported(env, primary)).spent).to.equal(true);
	});

	it('is taken in by the funding when an import already marked it spent over the reservation', async () => {
		const env = await setup();
		const funding = await published(env);
		const primary = primaryOf(env);
		// What an import wrote before: spent, and still reserved.
		await env.cfg.stores.assets.putAsset({
			...(await current(env, primary)),
			spent: true
		});
		const marked = await current(env, primary);
		expect(marked.spent).to.equal(true);
		expect(marked.reservedBy).to.equal(owner);
		const confirmed = await funding.confirm(pid);
		expect(confirmed.stage).to.equal('confirmed');
		for (const input of env.inputs) {
			const stored = await current(env, input);
			expect(stored.spent).to.equal(true);
			expect(stored.reservedBy).to.equal(undefined);
		}
		// The change is the wallet's, and the channel's 750 is watched.
		expect(await own(env)).to.deep.equal(['123', '250']);
		expect(
			(await env.cfg.stores.assets.listAssets()).some(
				(record) => record.watchOnly && record.amount === '750'
			)
		).to.equal(true);
	});
});

describe('a confirmation whose books could not be written', () => {
	const wrapped = (
		env: Setup,
		refuse: (transition: AssetTransition) => Promise<boolean>
	): void => {
		const stores = env.cfg.stores;
		env.cfg.stores = {
			...stores,
			commitAssetTransition: async (transition): Promise<boolean> =>
				(await refuse(transition))
					? false
					: stores.commitAssetTransition!(transition)
		};
	};
	const published = async (env: Setup): Promise<FundingWallet> => {
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = (await funding.fund(pid)).signedAnchor!;
		const evidence = {
			anchorTxId: txid(signed),
			commitmentState: Buffer.from('native-peer-signature-state')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.receiver.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		return funding;
	};
	const own = async (env: Setup): Promise<string[]> =>
		(await env.cfg.stores.assets.listAssets())
			.filter((record) => !record.spent && !record.watchOnly)
			.map((record) => record.amount)
			.sort();

	it('leaves the controller unconfirmed, so the next pass confirms, and a repeat changes nothing', async () => {
		const env = await setup();
		let refusals = 1;
		wrapped(env, async () => refusals-- > 0);
		const funding = await published(env);
		await reject(
			funding.confirm(pid),
			'funding inputs changed before the confirmed funding was stored'
		);
		// Nothing holds the funding confirmed, so a host drives it again.
		expect(env.controller.get(pid).phase).not.to.equal('active');
		expect(funding.get(pid).stage).to.equal('offered');
		expect(
			(await env.cfg.stores.assets.listAssets()).some((r) => r.spent)
		).to.equal(false);
		expect((await funding.confirm(pid)).stage).to.equal('confirmed');
		expect(env.controller.get(pid).phase).to.equal('active');
		expect(await own(env)).to.deep.equal(['123', '250']);
		const stored = JSON.stringify(await env.cfg.stores.assets.listAssets());
		expect((await funding.confirm(pid)).stage).to.equal('confirmed');
		expect(JSON.stringify(await env.cfg.stores.assets.listAssets())).to.equal(
			stored
		);
		expect(env.controller.get(pid).phase).to.equal('active');
	});

	it('confirms from the controller active and the wallet flow offered, as an earlier order left it', async () => {
		const env = await setup();
		let refusals = 1;
		// The earlier order: the controller took the funding as confirmed,
		// then the books' write failed.
		wrapped(env, async (transition) => {
			if (refusals-- <= 0) return false;
			const channel = transition.outputs.find(
				(output) => output.record.watchOnly && output.record.amount === '750'
			)!;
			await env.controller.confirm(
				pid,
				[
					{
						assetId: Buffer.from(channel.record.assetId, 'hex'),
						amount: 750n,
						proof: fileLastProof(decodeFile(channel.file))
					}
				],
				env.cfg.chain
			);
			return true;
		});
		const funding = await published(env);
		await reject(funding.confirm(pid), 'funding inputs changed');
		expect(env.controller.get(pid).phase).to.equal('active');
		expect(funding.get(pid).stage).to.equal('offered');
		expect((await funding.confirm(pid)).stage).to.equal('confirmed');
		expect(env.controller.get(pid).phase).to.equal('active');
		expect(await own(env)).to.deep.equal(['123', '250']);
	});
});

describe('giving up a signed funding that cannot confirm', () => {
	const owner = `funding:${pid.toString('hex')}`;
	/** A funding signed and offered, and another transaction that takes one of its inputs. */
	const signedFlow = async (): Promise<{
		env: Setup;
		funding: FundingWallet;
		signed: MsgTx;
		conflict: MsgTx;
	}> => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = (await funding.fund(pid)).signedAnchor!;
		const conflict: MsgTx = {
			version: 2,
			txIn: [{ ...signed.txIn[0], witness: [] }],
			txOut: [{ value: 1n, pkScript: Buffer.from('51', 'hex') }],
			lockTime: 0
		};
		return { env, funding, signed, conflict };
	};
	const reserved = async (env: Setup): Promise<number> =>
		(await env.cfg.stores.assets.listAssets()).filter(
			(record) => record.reservedBy === owner
		).length;

	it('releases what the funding reserved once a transaction that took one of its inputs is buried', async () => {
		const { env, funding, signed, conflict } = await signedFlow();
		expect(await reserved(env)).to.be.greaterThan(0);
		// In the mempool: the wait mines it and buries it as deep as asked.
		env.wallet.broadcasts.push(conflict);
		const done = await funding.abandon(pid, { conflict, minConfirmations: 3 });
		expect(done.stage).to.equal('cancelled');
		expect(done.abandoned).to.contain('was spent by');
		expect(done.abandoned).to.contain(
			Buffer.from(txid(conflict)).reverse().toString('hex')
		);
		// The signed transaction stays on record.
		expect(encodeTx(done.signedAnchor!)).to.deep.equal(encodeTx(signed));
		expect((env.cfg.chain as unknown as FakeChain).depths).to.include(3);
		expect(await reserved(env)).to.equal(0);
		expect(
			(await env.cfg.stores.assets.listAssets()).some((record) => record.spent)
		).to.equal(false);
		expect(env.wallet.fundingReleases).to.include(owner);
		// The flow is over for the controller too, with the reason.
		expect(env.controller.get(pid).phase).to.equal('failed');
		expect(env.controller.get(pid).error).to.equal(done.abandoned);
		await reject(env.controller.waitForPhase(pid, ['active']), done.abandoned!);
		// Asked again, it answers the same and changes nothing.
		const again = await new FundingWallet(env.cfg).abandon(pid, {
			conflict,
			minConfirmations: 3
		});
		expect(again.stage).to.equal('cancelled');
		expect(again.abandoned).to.equal(done.abandoned);
		// Nothing of the flow can be carried on.
		await reject(funding.confirm(pid), 'has not been offered');
		await reject(funding.prepare(env.request), '');
		expect(env.wallet.transferSigns).to.equal(1);
	});

	it('keeps the reason it is given', async () => {
		const { env, funding, conflict } = await signedFlow();
		env.wallet.broadcasts.push(conflict);
		const done = await funding.abandon(pid, {
			conflict,
			minConfirmations: 1,
			reason: 'an input was spent elsewhere'
		});
		expect(done.abandoned).to.equal('an input was spent elsewhere');
		expect(env.controller.get(pid).error).to.equal(
			'an input was spent elsewhere'
		);
	});

	it('takes nothing short of that proof, and leaves the funding reserved', async () => {
		const { env, funding, signed, conflict } = await signedFlow();
		const before = await reserved(env);
		const stays = async (): Promise<void> => {
			expect(funding.get(pid).stage).to.equal('offered');
			expect(funding.get(pid).abandoned).to.equal(undefined);
			expect(await reserved(env)).to.equal(before);
			expect(env.controller.get(pid).phase).to.not.equal('failed');
		};
		// The funding transaction is no proof against itself.
		env.wallet.broadcasts.push(signed);
		await reject(
			funding.abandon(pid, { conflict: signed, minConfirmations: 1 }),
			'does not conflict with itself'
		);
		await stays();
		// A transaction that takes none of its inputs proves nothing.
		const unrelated: MsgTx = {
			...conflict,
			txIn: [
				{
					...conflict.txIn[0],
					prevOut: { hash: Buffer.alloc(32, 0x77), index: 0 }
				}
			]
		};
		env.wallet.broadcasts.push(unrelated);
		await reject(
			funding.abandon(pid, { conflict: unrelated, minConfirmations: 1 }),
			'spends no input of the funding transaction'
		);
		// The same outpoint hash with another index is another outpoint.
		const sibling: MsgTx = {
			...conflict,
			txIn: [
				{
					...conflict.txIn[0],
					prevOut: {
						hash: signed.txIn[0].prevOut.hash,
						index: signed.txIn[0].prevOut.index + 7
					}
				}
			]
		};
		await reject(
			funding.abandon(pid, { conflict: sibling, minConfirmations: 1 }),
			'spends no input of the funding transaction'
		);
		for (const minConfirmations of [0, 1.5, -1])
			await reject(
				funding.abandon(pid, { conflict, minConfirmations }),
				'invalid confirmation depth'
			);
		// A conflict the chain does not hold is no proof.
		await reject(
			funding.abandon(pid, { conflict, minConfirmations: 1 }),
			'not in the mempool'
		);
		await stays();
		// Nor is one in a block that is not on the best chain.
		env.wallet.broadcasts.push(conflict);
		const chain = env.cfg.chain;
		const verify = chain.verifyHeader.bind(chain);
		chain.verifyHeader = async (): Promise<void> => {
			throw new Error('header not on the best chain');
		};
		await reject(
			funding.abandon(pid, { conflict, minConfirmations: 1 }),
			'header not on the best chain'
		);
		await stays();
		chain.verifyHeader = verify;
		expect(
			(await funding.abandon(pid, { conflict, minConfirmations: 1 })).stage
		).to.equal('cancelled');
	});

	it('refuses an unsigned funding, which is cancelled, and a confirmed one', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		const any: MsgTx = {
			version: 2,
			txIn: [],
			txOut: [],
			lockTime: 0
		};
		await reject(
			funding.abandon(pid, { conflict: any, minConfirmations: 1 }),
			'an unsigned funding is cancelled, not abandoned'
		);
		expect((await funding.cancel(pid)).abandoned).to.equal(undefined);

		const other = await signedFlow();
		const evidence = {
			anchorTxId: txid(other.signed),
			commitmentState: Buffer.from('native-peer-signature-state')
		};
		await other.env.controller.markPeerCommitted(pid, evidence);
		await other.env.controller.broadcast(pid, (tx) =>
			other.env.wallet.broadcast(tx)
		);
		expect((await other.funding.confirm(pid)).stage).to.equal('confirmed');
		other.env.wallet.broadcasts.push(other.conflict);
		await reject(
			other.funding.abandon(pid, {
				conflict: other.conflict,
				minConfirmations: 1
			}),
			'the funding transaction confirmed'
		);
		expect(other.funding.get(pid).stage).to.equal('confirmed');
	});

	it('carries a release that was interrupted on to its end, with no second proof', async () => {
		const { env, funding, signed, conflict } = await signedFlow();
		env.wallet.broadcasts.push(conflict);
		const assets = env.cfg.stores.assets;
		const release = assets.releaseAssets!.bind(assets);
		let failed = false;
		assets.releaseAssets = async (id): Promise<void> => {
			if (!failed) {
				failed = true;
				throw new Error('the disk is away');
			}
			return release(id);
		};
		await reject(
			funding.abandon(pid, { conflict, minConfirmations: 2 }),
			'the disk is away'
		);
		// The proof was checked before it was written down.
		expect(funding.get(pid).stage).to.equal('cancelling');
		expect(funding.get(pid).abandoned).to.contain('was spent by');
		expect(await reserved(env)).to.be.greaterThan(0);
		const done = await new FundingWallet(env.cfg).abandon(pid, {
			conflict: signed,
			minConfirmations: 0
		});
		expect(done.stage).to.equal('cancelled');
		expect(await reserved(env)).to.equal(0);
		expect(env.controller.get(pid).phase).to.equal('failed');
	});

	it('ends without the controller when the controller holds no record of the flow', async () => {
		const { env, funding, conflict } = await signedFlow();
		env.wallet.broadcasts.push(conflict);
		const phase = env.controller.get(pid).phase;
		env.controller.list = (): ReturnType<FundingController['list']> => [];
		const done = await funding.abandon(pid, { conflict, minConfirmations: 1 });
		expect(done.stage).to.equal('cancelled');
		expect(await reserved(env)).to.equal(0);
		expect(env.controller.get(pid).phase).to.equal(phase);
	});
});

describe('a funding the peer has not committed to', () => {
	const owner = `funding:${pid.toString('hex')}`;
	const funded = async (): Promise<{
		env: Setup;
		funding: FundingWallet;
		signed: MsgTx;
	}> => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = (await funding.fund(pid)).signedAnchor!;
		return { env, funding, signed };
	};
	const reserved = async (env: Setup): Promise<number> =>
		(await env.cfg.stores.assets.listAssets()).filter(
			(record) => record.reservedBy === owner
		).length;

	it('leaves the peer holding the transaction without a witness, and no commitment', async () => {
		const { env, signed } = await funded();
		expect(signed.txIn.every((input) => input.witness.length > 0)).to.equal(
			true
		);
		const peer = env.receiver.get(pid);
		expect(peer.phase).to.equal('funding-created');
		expect(peer.fundingOutputs.length).to.be.greaterThan(0);
		for (const output of peer.fundingOutputs) {
			const held = output.proof.anchorTx;
			expect(held.txIn.map((input) => input.witness.length)).to.deep.equal(
				held.txIn.map(() => 0)
			);
			// The same transaction, by ID, and not the bytes that could be published.
			expect(txid(held).equals(txid(signed))).to.equal(true);
			expect(encodeTx(held).equals(encodeTx(signed))).to.equal(false);
		}
		// Nothing binds either side yet.
		expect(env.controller.get(pid).commitmentState).to.equal(undefined);
		expect(env.controller.committed(pid)).to.equal(false);
		expect(peer.signedAnchor).to.equal(undefined);
		// What this wallet keeps of the offer carries no witness either.
		expect(
			new FundingWallet(env.cfg)
				.get(pid)
				.fundingOutputs.every((output) =>
					output.proof.anchorTx.txIn.every((input) => !input.witness.length)
				)
		).to.equal(true);
	});

	it('is cancelled, signed or not, and its inputs are released', async () => {
		const { env, funding, signed } = await funded();
		expect(await reserved(env)).to.be.greaterThan(0);
		const done = await funding.cancel(pid);
		expect(done.stage).to.equal('cancelled');
		expect(await reserved(env)).to.equal(0);
		expect(env.wallet.fundingReleases).to.include(owner);
		expect(env.controller.get(pid)).to.deep.include({
			phase: 'failed',
			error: 'cancelled',
			givenUp: true
		});
		// A signature of the peer that arrives now is refused: nothing can
		// publish the transaction whose inputs went back.
		await reject(
			env.controller.markPeerCommitted(pid, {
				anchorTxId: txid(signed),
				commitmentState: Buffer.from('late')
			}),
			'was given up'
		);
		let published = 0;
		await reject(
			env.controller.broadcast(pid, async () => {
				published++;
			}),
			'cannot broadcast'
		);
		expect(published).to.equal(0);
		await reject(funding.fund(pid), '');
		expect(env.wallet.transferSigns).to.equal(1);
		// Asked again, the same answer.
		expect((await funding.cancel(pid)).stage).to.equal('cancelled');
	});

	it('carries the reason it was cancelled for', async () => {
		const { env, funding } = await funded();
		await funding.cancel(pid, 'the peer never signed');
		expect(env.controller.get(pid).error).to.equal('the peer never signed');
	});

	it('stays reserved once the peer committed, and when no flow record says it has not', async () => {
		const { env, funding, signed } = await funded();
		await env.controller.markPeerCommitted(pid, {
			anchorTxId: txid(signed),
			commitmentState: Buffer.from('native-peer-signature-state')
		});
		const before = await reserved(env);
		await reject(funding.cancel(pid), 'must remain reserved');
		expect(funding.get(pid).stage).to.equal('offered');
		expect(await reserved(env)).to.equal(before);
		expect(env.controller.get(pid).phase).to.equal('committed');

		const other = await funded();
		other.env.controller.list = (): ReturnType<FundingController['list']> => [];
		await reject(other.funding.cancel(pid), 'no flow on record');
		expect(other.funding.get(pid).stage).to.equal('offered');
	});

	it('carries an interrupted cancel on to its end', async () => {
		const { env, funding } = await funded();
		const assets = env.cfg.stores.assets;
		const release = assets.releaseAssets!.bind(assets);
		let failed = false;
		assets.releaseAssets = async (id): Promise<void> => {
			if (!failed) {
				failed = true;
				throw new Error('the disk is away');
			}
			return release(id);
		};
		await reject(funding.cancel(pid), 'the disk is away');
		expect(funding.get(pid).stage).to.equal('cancelling');
		expect(env.controller.get(pid).givenUp).to.equal(true);
		expect((await new FundingWallet(env.cfg).cancel(pid)).stage).to.equal(
			'cancelled'
		);
		expect(await reserved(env)).to.equal(0);
	});

	it('is not signed with an input that is not a witness spend', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		// The wallet pays the fee from a coin of its own.
		const fund = env.wallet.fundTransfer.bind(env.wallet);
		env.wallet.fundTransfer = async (
			template,
			...rest
		): ReturnType<typeof fund> => {
			template.tx.txIn.push({
				prevOut: { hash: Buffer.alloc(32, 0x77), index: 0 },
				signatureScript: Buffer.alloc(0),
				witness: [],
				sequence: 0xffffffff
			});
			return fund(template, ...rest);
		};
		const sign = env.wallet.signTransfer.bind(env.wallet);
		const coin = (transaction: MsgTx): MsgTx['txIn'][number] =>
			transaction.txIn[transaction.txIn.length - 1];
		// Signed in the script signature, as a legacy coin is.
		env.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const transaction = await sign(psbt);
			coin(transaction).witness = [];
			coin(transaction).signatureScript = Buffer.alloc(72, 3);
			return transaction;
		};
		await reject(funding.fund(pid), 'changed or is unsigned');
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		expect(env.receiver.get(pid).phase).to.equal('negotiated');
		// With a witness beside it, the script signature still is one.
		env.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const transaction = await sign(psbt);
			coin(transaction).signatureScript = Buffer.alloc(72, 3);
			return transaction;
		};
		await reject(funding.fund(pid), 'changed or is unsigned');
		expect(env.receiver.get(pid).phase).to.equal('negotiated');
		expect(funding.get(pid).signedAnchor).to.equal(undefined);
		// A coin nested in P2SH carries the push of its witness program, which
		// is no signature: the transaction keeps its ID and is offered.
		const program = Buffer.concat([
			Buffer.from([0x16, 0x00, 0x14]),
			Buffer.alloc(20, 5)
		]);
		env.wallet.signTransfer = async (psbt): Promise<MsgTx> => {
			const transaction = await sign(psbt);
			coin(transaction).signatureScript = program;
			return transaction;
		};
		const offered = await funding.fund(pid);
		expect(offered.stage).to.equal('offered');
		const held = env.receiver.get(pid).fundingOutputs[0].proof.anchorTx;
		expect(txid(held).equals(txid(offered.signedAnchor!))).to.equal(true);
		expect(coin(held).signatureScript.equals(program)).to.equal(true);
		expect(held.txIn.every((input) => !input.witness.length)).to.equal(true);
	});
});

describe('funding wallet guards', () => {
	it('needs stores that reserve, release and commit a transition', async () => {
		const env = await setup();
		const { stores } = env.cfg;
		for (const broken of [
			{ ...stores, commitAssetTransition: undefined },
			{ ...stores, assets: { ...stores.assets, reserveAssets: undefined } },
			{ ...stores, assets: { ...stores.assets, releaseAssets: undefined } }
		])
			expect(() => new FundingWallet({ ...env.cfg, stores: broken })).to.throw(
				'ERR_FUNDING_INVALID_STATE'
			);
		const funding = new FundingWallet({ ...env.cfg, hrp: 'taprt' });
		expect(funding.list()).to.deep.equal([]);
		expect(() => funding.get(pid)).to.throw('ERR_FUNDING_INVALID_STATE');
	});

	it('refuses a request it could not fund', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		const { terms } = env.request;
		for (const change of [
			{ feeRate: 0 },
			{ feeRate: Number.NaN },
			{ fundingSatoshis: 0n },
			{ maxFee: 0n },
			{ maxFee: 5 as unknown as bigint },
			{ terms: { ...terms, assets: [] } },
			{ terms: { ...terms, assets: [terms.assets[0], terms.assets[0]] } },
			{ terms: { ...terms, stxo: false, spender: true } },
			{
				terms: {
					...terms,
					assets: [
						terms.assets[0],
						{ assetId: Buffer.alloc(32, 9), amount: 1n }
					]
				}
			}
		] as Partial<FundingWalletRequest>[])
			await reject(
				funding.prepare({ ...env.request, ...change }),
				'ERR_FUNDING_'
			);
		await reject(
			funding.prepare({
				...env.request,
				terms: {
					...terms,
					pendingChannelId: Buffer.alloc(32, 0x5b),
					assets: [{ assetId: terms.assets[0].assetId, amount: 1001n }]
				}
			}),
			'insufficient spendable assets'
		);
		// The flow that could not select stays queued, and can be cancelled.
		expect(funding.list().map((flow) => flow.stage)).to.deep.equal(['queued']);
		await funding.cancel(Buffer.alloc(32, 0x5b));
		expect(
			(await env.cfg.stores.assets.listAssets()).some(
				(record) => record.reservedBy
			)
		).to.equal(false);
		// The same channel ID again with other terms is not a replay.
		await funding.prepare(env.request);
		await reject(
			funding.prepare({ ...env.request, feeRate: 2 }),
			'ERR_FUNDING_CONFLICT'
		);
		await reject(funding.confirm(pid), 'ERR_FUNDING_INVALID_STATE');
		await funding.cancel(pid);
		expect((await funding.cancel(pid)).stage).to.equal('cancelled');
		await reject(funding.prepare(env.request), 'was cancelled');
	});

	it('holds the funding transaction to the fee ceiling of the request', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		const request = { ...env.request, maxFee: 500n };
		await funding.prepare(request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		// A wallet that reports no fee cannot be held to one.
		await reject(funding.fund(pid), 'ERR_WALLET_FEE_ABOVE_LIMIT');
		env.wallet.fee = 501n;
		await reject(funding.fund(pid), 'ERR_WALLET_FEE_ABOVE_LIMIT');
		expect(env.wallet.transferSigns).to.equal(0);
		expect(funding.get(pid).stage).to.equal('proposed');
		// Asked for native witness coins only, each time, with the ceiling.
		expect(env.wallet.limits).to.deep.equal([
			{ nativeWitnessOnly: true, maxFee: 500n },
			{ nativeWitnessOnly: true, maxFee: 500n }
		]);
		env.wallet.fee = 500n;
		expect((await funding.fund(pid)).stage).to.equal('offered');
		expect(env.wallet.transferSigns).to.equal(1);
	});

	it('refuses to confirm a funding whose inputs another flow took', async () => {
		const env = await setup();
		const funding = new FundingWallet(env.cfg);
		await funding.prepare(env.request);
		await env.controller.markNegotiated(pid, env.negotiation());
		await env.receiver.markNegotiated(pid, env.negotiation());
		const signed = await funding.fund(pid);
		const evidence = {
			anchorTxId: txid(signed.signedAnchor!),
			commitmentState: Buffer.from('native-peer-signature-state')
		};
		await env.controller.markPeerCommitted(pid, evidence);
		await env.controller.broadcast(pid, (tx) => env.wallet.broadcast(tx));
		// The reservation is gone, as if another client had released it.
		await env.cfg.stores.assets.releaseAssets!(
			`funding:${pid.toString('hex')}`
		);
		await reject(funding.confirm(pid), 'ERR_FUNDING_CONFLICT');
		expect(funding.get(pid).stage).to.equal('offered');
		expect(
			(await env.cfg.stores.assets.listAssets()).some((record) => record.spent)
		).to.equal(false);
	});
});
