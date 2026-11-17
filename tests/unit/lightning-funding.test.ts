import { expect } from 'chai';
import { AssetType, assetId, copyAsset, type Asset } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import {
	appendProof,
	decodeFile,
	decodeTx,
	encodeFile,
	fileLastProof,
	verifyChallengeWitness,
	verifyFile,
	verifyProof,
	decodeProof,
	encodeProof,
	encodeTx,
	txid,
	type File,
	type MsgTx,
	type Proof,
	type AnchorBlock
} from '../../src/proof';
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
import { channelFundingScriptKey } from '../../src/tapchannel';
import {
	ChannelMessageType as M,
	createProofChunks,
	encodeFundingMessage,
	decodeOpenChannel,
	type FundingMessage,
	type AssetOutput
} from '../../src/tapchannelmsg';
import { MemoryLightningStore } from '../../src/lightning/store';
import type {
	LightningStore,
	LightningStoreTransaction
} from '../../src/lightning/store';
import {
	FundingController,
	withoutWitnesses,
	verifyFundingInput,
	verifyFundingOutputs,
	signFundingOwnershipProof,
	FundingErrorCode as E,
	type FundingTerms,
	type FundingNegotiation,
	type FundingControllerOptions,
	type FundingVerification
} from '../../src/lightning/funding';
import type { PeerMessage, RfqTransport } from '../../src/lightning/rfq-client';
import type { Seedling } from '../../src/tapgarden';
import { newEnv, type Env } from './tapgarden_fixtures';

const pub = (n: number): Buffer =>
	Buffer.from(ecc.pointFromScalar(Buffer.alloc(32, n), true)!);
const alice = pub(1);
const bob = pub(2);
const now = 1_800_000_000n;
const pid = Buffer.alloc(32, 0x34);
const reject = async (
	operation: Promise<unknown>,
	message?: string
): Promise<void> => {
	try {
		await operation;
	} catch (error) {
		if (message) expect((error as Error).message).to.contain(message);
		return;
	}
	expect.fail('operation unexpectedly succeeded');
};
interface FundingFixture {
	env: ReturnType<typeof newEnv>;
	inputProof: Proof;
	output: Asset;
	history: File;
	fundingOutputs: AssetOutput[];
	signedAnchor: MsgTx;
	suffix(block: AnchorBlock, finalTx?: MsgTx): Proof;
	verification: FundingVerification;
	terms: FundingTerms;
	negotiation: FundingNegotiation;
}
const fixture = async (
	stxo = false,
	fundedAmount = 1000n,
	mint: {
		seedling?: Partial<Seedling>;
		/** Runs before the funded asset is minted and adds to its seedling. */
		before?: (env: Env) => Promise<Partial<Seedling>>;
	} = {}
): Promise<FundingFixture> => {
	const env = newEnv(stxo ? { activationHeight: 1 } : {});
	await env.minter.queue({
		name: 'funding-assets',
		type: AssetType.Normal,
		amount: 1000n,
		...mint.seedling,
		...(await mint.before?.(env))
	});
	const minted = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(minted.batchId);
	const owned = (await env.minter.listAssets()).find(
		(record) => record.name === 'funding-assets'
	)!;
	const history = decodeFile(
		await env.minter.exportProof(
			Buffer.from(owned.assetId, 'hex'),
			Buffer.from(owned.scriptKey, 'hex')
		)
	);
	const input = fileLastProof(history);
	const derivation = {
		rawKey: toPsbtKeyDescriptor(keyFromRecord(owned.scriptKeyDescriptor!)),
		tweak: Buffer.alloc(0)
	};
	const inputProof = await signFundingOwnershipProof(input, {
		chainParamsHrp: 'taprt',
		signer: env.keys,
		scriptKeyDerivation: derivation
	});
	const internalKey = pub(7);
	const allocation: Allocation = {
		type: AllocationType.ToLocal,
		amount: fundedAmount,
		outputIndex: 0,
		assetVersion: 1,
		internalKey,
		genScriptKey: () => ({ pubKey: channelFundingScriptKey() })
	};
	const allocations = [allocation];
	if (fundedAmount < 1000n) {
		allocations.push({
			...allocation,
			amount: 1000n - fundedAmount,
			outputIndex: 1,
			splitRoot: true,
			internalKey: pub(8),
			genScriptKey: () => ({ pubKey: pub(9) })
		});
	}
	const [packet] = distributeCoins(
		[input],
		allocations,
		'taprt',
		true,
		VPacketVersion.V1
	);
	setInputAsset(packet, 0, input.asset, derivation);
	prepareOutputAssets(packet);
	await signVirtualTransaction(packet, env.keys);
	const fundingIndex = packet.outputs.findIndex(
		(output) => output.anchorOutputIndex === 0
	);
	const commitments = createOutputCommitments([packet], {
		noSTXOProofs: !stxo,
		spenderLeaves: stxo
	});
	const template = prepareAnchoringTemplate([packet]);
	template.tx.txOut[0].value = 50000n;
	updateTaprootOutputKeys(template, packet, commitments);
	const signedAnchor = {
		...template.tx,
		txIn: template.tx.txIn.map((i) => ({
			...i,
			witness: [Buffer.alloc(64, 8)]
		}))
	};
	const pendingBlock: AnchorBlock = {
		header: {
			version: 0,
			prevBlock: Buffer.alloc(32),
			merkleRoot: txid(signedAnchor),
			timestamp: 0,
			bits: 0,
			nonce: 0
		},
		height: 0,
		transactions: [signedAnchor],
		txIndex: 0
	};
	// What the peer is shown before it commits: no witnesses.
	const shown = withoutWitnesses(signedAnchor);
	const suffix = (block: AnchorBlock, finalTx: MsgTx = signedAnchor): Proof =>
		createProofSuffix({
			finalTx,
			template,
			block,
			vPkt: packet,
			outputCommitments: commitments,
			outIndex: fundingIndex,
			noSTXOProofs: !stxo
		});
	const proof = suffix(pendingBlock, shown);
	const fundingOutputs: AssetOutput[] = [
		{ assetId: assetId(proof.asset), amount: proof.asset.amount, proof }
	];
	const verification: FundingVerification = {
		context: {
			headerVerifier: (header, height) =>
				env.chain.verifyHeader(header, height),
			groupVerifier: async () => undefined,
			chainLookup: env.chain,
			...(stxo ? { activationHeight: 1 } : {})
		},
		fetchProvenance: async () => decodeFile(encodeFile(history))
	};
	const terms: FundingTerms = {
		peer: bob,
		pendingChannelId: pid,
		expiresAt: now + 600n,
		assets: [{ assetId: assetId(input.asset), amount: fundedAmount }],
		stxo,
		spender: stxo,
		decimalDisplay: 2
	};
	const negotiation = {
		fundingInternalKey: internalKey,
		fundingScript: signedAnchor.txOut[0].pkScript,
		channelData: Buffer.from('native-negotiation')
	};
	return {
		env,
		inputProof,
		output: packet.outputs[fundingIndex].asset!,
		history,
		fundingOutputs,
		signedAnchor,
		suffix,
		verification,
		terms,
		negotiation
	};
};

interface ControllerPair {
	readonly a: FundingController;
	readonly b: FundingController;
	aStore: MemoryLightningStore;
	bStore: MemoryLightningStore;
	messages: PeerMessage[];
	restart(): void;
	failNextSend(): void;
}
const pair = (
	f: FundingFixture,
	clock: () => bigint = () => now,
	policy?: FundingControllerOptions['acceptIncoming'],
	/** What the side that accepts verifies with, when not what the funder does. */
	acceptor: () => FundingVerification = () => f.verification
): ControllerPair => {
	const aStore = new MemoryLightningStore();
	const bStore = new MemoryLightningStore();
	const messages: PeerMessage[] = [];
	let a: FundingController;
	let b: FundingController;
	let failAfterDeliver = false;
	const transportA: RfqTransport = {
		subscribe: () => () => undefined,
		send: async (message) => {
			messages.push(message);
			await b.receive({ ...message, peer: alice });
			if (failAfterDeliver) {
				failAfterDeliver = false;
				throw new Error('connection lost after write');
			}
		}
	};
	const transportB: RfqTransport = {
		subscribe: () => () => undefined,
		send: async (message) => {
			messages.push(message);
			await a.receive({ ...message, peer: bob });
		}
	};
	const makeA = (): FundingController =>
		new FundingController({
			store: aStore,
			transport: transportA,
			verification: f.verification,
			now: clock
		});
	const makeB = (): FundingController =>
		new FundingController({
			store: bStore,
			transport: transportB,
			verification: acceptor(),
			now: clock,
			acceptIncoming: policy
		});
	a = makeA();
	b = makeB();
	if (!policy) b.registerIncoming({ ...f.terms, peer: alice });
	return {
		get a(): FundingController {
			return a;
		},
		get b(): FundingController {
			return b;
		},
		aStore,
		bStore,
		messages,
		restart: (): void => {
			a = makeA();
			b = makeB();
		},
		failNextSend: (): void => {
			failAfterDeliver = true;
		}
	};
};
const incoming = (message: FundingMessage, peer = alice): PeerMessage => ({
	peer,
	type: message.type,
	payload: encodeFundingMessage(message)
});

describe('durable native asset funding', () => {
	it('retains an exposed funding offer and accepts verified commitments after expiry', async () => {
		const f = await fixture();
		let time = now;
		const p = pair(f, () => time);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		time = f.terms.expiresAt + 1n;
		p.restart();
		await p.b.resume(alice);
		await p.a.resume(bob);
		expect(p.a.get(pid).phase).to.equal('funding-created');
		expect(p.b.get(pid).phase).to.equal('funding-created');
		const evidence = {
			anchorTxId: txid(f.signedAnchor),
			commitmentState: Buffer.from('verified-late-native-commitment')
		};
		await reject(
			p.a.markPeerCommitted(pid, { ...evidence, anchorTxId: Buffer.alloc(32) }),
			'different funding transaction'
		);
		await p.a.markPeerCommitted(pid, evidence);
		await p.b.markPeerCommitted(pid, evidence);
		expect(p.a.get(pid).phase).to.equal('committed');
		expect(p.b.get(pid).phase).to.equal('committed');
		await p.a.broadcast(pid, (tx) => f.env.wallet.broadcast(tx));
	});
	it('notifies bounded phase waits only after durable updates and cancels waits on stop', async () => {
		const f = await fixture();
		const p = pair(f);
		const accepted = p.b.waitForPhase(pid, ['accepted']);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect((await accepted).phase).to.equal('accepted');
		expect(p.b.get(pid).phase).to.equal('accepted');
		const negotiating = p.a.waitForPhase(pid, ['negotiated']);
		await p.a.markNegotiated(pid, f.negotiation);
		expect((await negotiating).phase).to.equal('negotiated');
		await p.a.drain();
		await reject(p.b.waitForPhase(pid, ['active'], 1), 'timed out');
		const stopped = reject(
			p.b.waitForPhase(pid, ['active']),
			'controller stopped'
		);
		p.b.stop();
		await stopped;
		await reject(p.b.waitForPhase(pid, ['accepted']), 'controller stopped');
		p.b.start();
		const waiting = Promise.allSettled(
			Array.from({ length: 64 }, () => p.b.waitForPhase(pid, ['active']))
		);
		await reject(p.b.waitForPhase(pid, ['active']), 'too many');
		p.b.stop();
		expect(
			(await waiting).every((result) => result.status === 'rejected')
		).to.equal(true);
		const files = p.a.provenance(pid);
		expect(files.size).to.equal(1);
		files.clear();
		expect(p.a.provenance(pid).size).to.equal(1);
	});
	it('rejects a pending phase wait when the responder durably declines', async () => {
		const f = await fixture();
		const p = pair(f);
		const waiting = reject(
			p.b.waitForPhase(pid, ['accepted']),
			'declined by local policy'
		);
		await reject(
			p.b.reject(pid, 'declined by local policy'),
			'unknown funding session'
		);
		await waiting;
		expect(p.b.get(pid).phase).to.equal('rejected');
	});
	for (const stxo of [false, true])
		it(`verifies mint-to-funding, persists the peer barrier and confirms with STXO ${stxo}`, async () => {
			const f = await fixture(stxo);
			const p = pair(f);
			await p.a.prepareOutgoing(f.terms, {
				inputProofs: [f.inputProof],
				outputs: [f.output]
			});
			expect(p.a.get(pid).phase).to.equal('accepted');
			expect(p.b.get(pid).phase).to.equal('accepted');
			expect(p.a.get(pid).fundingRoot).to.deep.equal(p.b.get(pid).fundingRoot);
			await p.a.markNegotiated(pid, f.negotiation);
			await p.b.markNegotiated(pid, f.negotiation);
			await p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: f.signedAnchor
			});
			expect(p.b.get(pid).phase).to.equal('funding-created');
			expect(p.a.get(pid).signedAnchor).to.deep.equal(f.signedAnchor);
			const data = decodeOpenChannel(p.b.channelData(pid));
			expect(data.fundedAssets[0].amount).to.equal(1000n);
			expect(data.decimalDisplay).to.equal(2);
			await reject(
				p.a.broadcast(pid, (tx) => f.env.wallet.broadcast(tx)),
				'before peer commitment'
			);
			p.restart();
			const evidence = {
				anchorTxId: txid(f.signedAnchor),
				commitmentState: Buffer.from('verified-local-and-remote-commitments')
			};
			await p.a.markPeerCommitted(pid, evidence);
			await p.b.markPeerCommitted(pid, evidence);
			p.restart();
			await reject(
				p.a.broadcast(pid, async () => {
					throw new Error('broadcast unavailable');
				}),
				'broadcast unavailable'
			);
			expect(p.a.get(pid).phase).to.equal('broadcasting');
			p.restart();
			await p.a.broadcast(pid, (tx) => f.env.wallet.broadcast(tx));
			const block = await f.env.chain.waitForConfirmation(f.signedAnchor);
			const confirmed = [{ ...f.fundingOutputs[0], proof: f.suffix(block) }];
			await p.a.confirm(pid, confirmed);
			await p.b.confirm(pid, confirmed);
			await p.a.markPeerCommitted(pid, evidence);
			expect(p.a.get(pid).phase).to.equal('active');
			expect(p.b.get(pid).phase).to.equal('active');
			// A funding that confirmed is never given up as unable to confirm.
			await reject(p.a.abandon(pid, 'too late'), E.InvalidState);
			expect(p.a.get(pid).phase).to.equal('active');
			await reject(p.a.abandon(Buffer.alloc(32, 1), 'unknown'), E.InvalidState);
			expect(p.b.get(pid).fundingOutputs[0].proof.blockHeight).to.equal(
				block.height
			);
			await p.a.recheckConfirmation(pid);
			f.env.chain.reorg();
			await reject(
				p.a.recheckConfirmation(pid),
				'header not on the best chain'
			);
			expect(p.a.get(pid).phase).to.equal('committed');
		});
	it('replays a lost write after restart without duplicate inputs or acknowledgments', async () => {
		const f = await fixture();
		const p = pair(f);
		p.failNextSend();
		await reject(
			p.a.prepareOutgoing(f.terms, {
				inputProofs: [f.inputProof],
				outputs: [f.output]
			}),
			'connection lost'
		);
		expect(p.a.get(pid).phase).to.equal('awaiting-ack');
		expect(p.b.get(pid).inputProofs).to.have.length(1);
		p.restart();
		await p.b.resume(alice);
		await p.a.resume(bob);
		expect(p.a.get(pid).phase).to.equal('accepted');
		expect(p.b.get(pid).inputProofs).to.have.length(1);
		expect(p.b.get(pid).outputs).to.have.length(1);
		await p.b.resume(alice);
		await p.a.resume(bob);
		expect(p.a.get(pid).phase).to.equal('accepted');
		expect(p.b.get(pid).outputs).to.have.length(1);
	});
	it('resets only incomplete chunk streams at the reconnect boundary', async () => {
		const f = await fixture();
		const p = pair(f);
		const chunks = createProofChunks(f.inputProof, 300);
		const send = (index: number): Promise<void> =>
			p.b.receive(
				incoming({
					type: M.TxAssetInputProof,
					message: {
						pendingChannelId: pid,
						assetId: assetId(f.inputProof.asset),
						amount: 1000n,
						proofChunk: chunks[index]
					}
				})
			);
		await send(0);
		expect(p.b.get(pid).inputProofs).to.have.length(0);
		p.restart();
		await p.b.resume(alice);
		for (let i = 0; i < chunks.length; i++) await send(i);
		expect(p.b.get(pid).inputProofs).to.have.length(1);
	});
	it('sends a peer that committed nothing of the funding again, on a look or a new connection', async () => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		const evidence = {
			anchorTxId: txid(f.signedAnchor),
			commitmentState: Buffer.from('native-commitment-after-the-proofs')
		};
		await p.a.markPeerCommitted(pid, evidence);
		await p.b.markPeerCommitted(pid, evidence);
		const sent = p.messages.length;
		// tapd takes a second copy of an input proof as an error and fails the
		// funding, and then the channel: none goes out once the peer signed.
		await p.a.resume(bob);
		p.a.connected(bob);
		p.b.connected(alice);
		await p.a.resume(bob);
		await p.b.resume(alice);
		p.restart();
		await p.a.resume(bob);
		await p.b.resume(alice);
		expect(p.messages.length).to.equal(sent);
		expect(p.a.get(pid).phase).to.equal('committed');
		expect(p.b.get(pid).phase).to.equal('committed');
	});
	it('sends on a look only what never went out, and everything again on a new connection', async () => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(p.a.get(pid).phase).to.equal('accepted');
		const sent = p.messages.length;
		// A look on each block, on the same connection: nothing is sent twice.
		await p.a.resume(bob);
		await p.a.resume(bob);
		expect(p.messages.length).to.equal(sent);
		// A new connection: the open goes out again from its first message,
		// once.
		p.a.connected(bob);
		await p.a.resume(bob);
		await p.a.resume(bob);
		const inputs = (from: number, to?: number): number =>
			p.messages
				.slice(from, to)
				.filter((message) => message.type === M.TxAssetInputProof).length;
		expect(inputs(sent)).to.equal(inputs(0, sent));
		expect(inputs(sent)).to.be.greaterThan(0);
	});
	it('sends on a look what a lost write left unsent, and nothing twice', async () => {
		const f = await fixture();
		const p = pair(f);
		p.failNextSend();
		await reject(
			p.a.prepareOutgoing(f.terms, {
				inputProofs: [f.inputProof],
				outputs: [f.output]
			}),
			'connection lost'
		);
		expect(p.a.get(pid).phase).to.equal('awaiting-ack');
		await p.a.resume(bob);
		expect(p.a.get(pid).phase).to.equal('accepted');
		const sent = p.messages.length;
		await p.a.resume(bob);
		expect(p.messages.length).to.equal(sent);
		expect(p.b.get(pid).inputProofs).to.have.length(1);
		expect(p.b.get(pid).outputs).to.have.length(1);
	});
	it('drops the pieces of a proof begun on an earlier connection, and takes the proof whole on the new one', async () => {
		const f = await fixture();
		const p = pair(f);
		const chunks = createProofChunks(f.inputProof, 300);
		const send = (index: number): Promise<void> =>
			p.b.receive(
				incoming({
					type: M.TxAssetInputProof,
					message: {
						pendingChannelId: pid,
						assetId: assetId(f.inputProof.asset),
						amount: 1000n,
						proofChunk: chunks[index]
					}
				})
			);
		expect(chunks.length).to.be.greaterThan(1);
		await send(0);
		p.b.connected(alice);
		for (let i = 0; i < chunks.length; i++) await send(i);
		expect(p.b.get(pid).inputProofs).to.have.length(1);
	});
	it('rejects foreign peers without poisoning the authorized session', async () => {
		const f = await fixture();
		const p = pair(f);
		const message = incoming(
			{
				type: M.TxAssetInputProof,
				message: {
					pendingChannelId: pid,
					assetId: assetId(f.inputProof.asset),
					amount: 1000n,
					proofChunk: createProofChunks(f.inputProof)[0]
				}
			},
			pub(3)
		);
		await reject(p.b.receive(message), 'different peer');
		expect(p.b.get(pid).phase).to.equal('receiving');
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(p.b.get(pid).phase).to.equal('accepted');
	});
	it('requires valid ownership and provenance before any outgoing message', async () => {
		const f = await fixture();
		const p = pair(f);
		const bad = decodeProof(encodeProof(f.inputProof));
		bad.challengeWitness![0][0] ^= 1;
		await reject(
			p.a.prepareOutgoing(f.terms, { inputProofs: [bad], outputs: [f.output] })
		);
		expect(p.messages).to.have.length(0);
		const wrong = decodeFile(encodeFile(f.history));
		wrong.proofs[0].hash[0] ^= 1;
		await reject(
			verifyFundingInput(f.inputProof, {
				...f.verification,
				fetchProvenance: async () => wrong
			})
		);
	});
	it('binds advertised input amounts to the verified proof', async () => {
		const f = await fixture();
		const p = pair(f);
		await reject(
			p.b.receive(
				incoming({
					type: M.TxAssetInputProof,
					message: {
						pendingChannelId: pid,
						assetId: assetId(f.inputProof.asset),
						amount: 1001n,
						proofChunk: createProofChunks(f.inputProof)[0]
					}
				})
			),
			'declared asset or amount'
		);
		expect(p.b.get(pid).phase).to.equal('failed');
		expect(p.messages).to.have.length(0);
	});
	it('rejects unknown, reused, unsafely keyed or inflated funding outputs', async () => {
		const f = await fixture();
		const output = copyAsset(f.output);
		await reject(
			verifyFundingOutputs(
				f.terms,
				[{ ...output, amount: 1001n }],
				[f.inputProof],
				f.verification
			),
			'agreed asset amount'
		);
		await reject(
			verifyFundingOutputs(
				f.terms,
				[{ ...output, scriptKey: pub(9) }],
				[f.inputProof],
				f.verification
			),
			'funding script key'
		);
		await reject(
			verifyFundingOutputs(
				f.terms,
				[output],
				[f.inputProof, f.inputProof],
				f.verification
			),
			'duplicate funding inputs'
		);
		output.prevWitnesses[0].txWitness[0][0] ^= 1;
		await reject(
			verifyFundingOutputs(f.terms, [output], [f.inputProof], f.verification)
		);
	});
	it('rejects suffixes that change agreed amounts, native keys or the signed anchor', async () => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		await p.a.markNegotiated(pid, f.negotiation);
		const inflated = [{ ...f.fundingOutputs[0], amount: 1001n }];
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: inflated,
				signedAnchor: f.signedAnchor
			}),
			'metadata does not match'
		);
		const badKey = decodeProof(encodeProof(f.fundingOutputs[0].proof));
		badKey.inclusionProof.internalKey = pub(9);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: [{ ...f.fundingOutputs[0], proof: badKey }],
				signedAnchor: f.signedAnchor
			}),
			'wrong negotiated anchor'
		);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: { ...f.signedAnchor, lockTime: 42 }
			}),
			'differs from funding proofs'
		);
		expect(p.a.get(pid).phase).to.equal('negotiated');
	});
	it('bounds active flows and prevents funding ID reuse with different peers or terms', async () => {
		const f = await fixture();
		const p = pair(f);
		expect(() => p.b.registerIncoming({ ...f.terms, peer: pub(8) })).to.throw(
			'different terms'
		);
		expect(() =>
			p.b.registerIncoming({ ...f.terms, peer: alice, expiresAt: now })
		).to.throw('expired');
		for (let i = 0; i < 4; i++)
			p.b.registerIncoming({
				...f.terms,
				peer: alice,
				pendingChannelId: Buffer.alloc(32, i)
			});
		expect(() =>
			p.b.registerIncoming({
				...f.terms,
				peer: alice,
				pendingChannelId: Buffer.alloc(32, 5)
			})
		).to.throw('too many funding sessions');
		expect(E.PeerMismatch).to.equal('ERR_FUNDING_PEER_MISMATCH');
	});
	it('never transmits a funding proposal whose durable write failed', async () => {
		const f = await fixture();
		const backing = new MemoryLightningStore();
		let writes = 0;
		let sends = 0;
		const store: LightningStore = {
			transaction<T>(operation: (tx: LightningStoreTransaction) => T): T {
				return backing.transaction((tx) =>
					operation({
						...tx,
						put: (key, value) => {
							if (++writes === 2) throw new Error('durable write unavailable');
							tx.put(key, value);
						}
					})
				);
			}
		};
		const controller = new FundingController({
			store,
			now: (): bigint => now,
			verification: f.verification,
			transport: {
				subscribe: (): (() => void) => (): void => undefined,
				send: (): void => {
					sends++;
				}
			}
		});
		await reject(
			controller.prepareOutgoing(f.terms, {
				inputProofs: [f.inputProof],
				outputs: [f.output]
			}),
			'durable write unavailable'
		);
		expect(sends).to.equal(0);
		expect(controller.get(pid).inputProofs).to.have.length(0);
	});
	it('refuses a persisted signed transaction that differs from the verified proofs', async () => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		await p.a.markPeerCommitted(pid, {
			anchorTxId: txid(f.signedAnchor),
			commitmentState: Buffer.from('native-signatures')
		});
		p.aStore.transaction((tx) => {
			const key = tx.keys('tap/funding/v1/')[0];
			const record = JSON.parse(tx.get(key)!) as { signedAnchor: string };
			record.signedAnchor = encodeTx({
				...f.signedAnchor,
				lockTime: 99
			}).toString('hex');
			tx.put(key, JSON.stringify(record));
		});
		let published = false;
		await reject(
			p.a.broadcast(pid, async () => {
				published = true;
			}),
			'stored signed transaction'
		);
		expect(published).to.equal(false);
	});
	it('expires disconnected negotiations and releases their per-peer flow slots', async () => {
		const f = await fixture();
		let clock = now;
		const p = pair(f, () => clock);
		for (let i = 0; i < 4; i++)
			p.b.registerIncoming({
				...f.terms,
				peer: alice,
				pendingChannelId: Buffer.alloc(32, i)
			});
		clock = f.terms.expiresAt;
		await p.b.resume(alice);
		expect(p.b.list().every((session) => session.phase === 'failed')).to.equal(
			true
		);
		p.b.registerIncoming({
			...f.terms,
			peer: alice,
			pendingChannelId: Buffer.alloc(32, 8),
			expiresAt: clock + 600n
		});
		expect(
			p.b.list().filter((session) => session.phase === 'receiving')
		).to.have.length(1);
	});
	it('discovers a peer funding proposal without a prearranged temporary ID or amount', async () => {
		const f = await fixture(true, 750n);
		let decisions = 0;
		const p = pair(
			f,
			() => now,
			async (proposal) => {
				decisions++;
				expect(proposal.peer).to.deep.equal(alice);
				expect(proposal.pendingChannelId).to.deep.equal(pid);
				expect(proposal.inputProofs[0].asset.amount).to.equal(1000n);
				expect(proposal.assets[0].amount).to.equal(750n);
				return { stxo: true, spender: true, decimalDisplay: 2 };
			}
		);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(p.b.get(pid).phase).to.equal('accepted');
		expect(p.b.get(pid).proposalPending).to.equal(false);
		expect(p.b.get(pid).terms.assets[0].amount).to.equal(750n);
		expect(p.b.get(pid).fundingRoot).to.deep.equal(p.a.get(pid).fundingRoot);
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		expect(p.b.get(pid).phase).to.equal('funding-created');
		p.restart();
		await p.b.resume(alice);
		await p.a.resume(bob);
		expect(decisions).to.equal(1);
	});
	it('persists policy rejection and replays its negative acknowledgment safely', async () => {
		const f = await fixture();
		let decisions = 0;
		const p = pair(
			f,
			() => now,
			async () => {
				decisions++;
				return false;
			}
		);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(p.a.get(pid).phase).to.equal('rejected');
		expect(p.b.get(pid).phase).to.equal('rejected');
		p.restart();
		await p.b.resume(alice);
		expect(decisions).to.equal(1);
		expect(p.a.get(pid).phase).to.equal('rejected');
	});
});

const proposal = (
	f: FundingFixture
): { inputProofs: Proof[]; outputs: Asset[] } => ({
	inputProofs: [f.inputProof],
	outputs: [f.output]
});
const controller = (
	f: FundingFixture,
	options: Partial<FundingControllerOptions> = {}
): FundingController =>
	new FundingController({
		store: new MemoryLightningStore(),
		transport: { subscribe: () => () => undefined, send: () => undefined },
		verification: f.verification,
		now: () => now,
		...options
	});
const rewrite = (
	store: MemoryLightningStore,
	change: (record: Record<string, unknown>) => unknown
): void =>
	store.transaction((tx) => {
		const [key] = tx.keys('tap/funding/v1/');
		const record = JSON.parse(tx.get(key)!);
		const next = change(record);
		tx.put(key, typeof next === 'string' ? next : JSON.stringify(record));
	});

describe('what a peer holds of a funding before it commits', () => {
	/** A pair at the point the funder is about to offer its transaction. */
	const negotiated = async (): Promise<{
		f: FundingFixture;
		p: ControllerPair;
	}> => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		return { f, p };
	};
	const evidence = (
		f: FundingFixture
	): {
		anchorTxId: Buffer;
		commitmentState: Buffer;
	} => ({
		anchorTxId: txid(f.signedAnchor),
		commitmentState: Buffer.from('the-peer-signed-our-commitment')
	});

	it('is shown the funding transaction without a witness, under the same ID', async () => {
		const { f, p } = await negotiated();
		const before = p.messages.length;
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		// Every byte that left for the peer, in every message of the offer.
		const sent = p.messages.slice(before);
		expect(sent.map((message) => message.type)).to.deep.equal([
			M.AssetFundingCreated
		]);
		const witness = f.signedAnchor.txIn[0].witness[0];
		for (const message of sent)
			expect(message.payload.includes(witness)).to.equal(false);
		const held = p.b.get(pid).fundingOutputs[0].proof.anchorTx;
		expect(held.txIn.every((input) => input.witness.length === 0)).to.equal(
			true
		);
		expect(txid(held).equals(txid(f.signedAnchor))).to.equal(true);
		expect(encodeTx(held).equals(encodeTx(f.signedAnchor))).to.equal(false);
		// The signed transaction stays with the funder.
		expect(p.a.get(pid).signedAnchor).to.deep.equal(f.signedAnchor);
		expect(
			p.a
				.get(pid)
				.fundingOutputs[0].proof.anchorTx.txIn.every(
					(input) => input.witness.length === 0
				)
		).to.equal(true);
		// The channel data handed to the native host carries no witness either.
		expect(p.a.channelData(pid).includes(witness)).to.equal(false);
		expect(p.b.get(pid).commitmentState).to.equal(undefined);
	});

	it('refuses to offer proofs that carry the witnesses', async () => {
		const { f, p } = await negotiated();
		const before = p.messages.length;
		const signed = f.suffix(
			{
				header: f.fundingOutputs[0].proof.blockHeader,
				height: 0,
				transactions: [f.signedAnchor],
				txIndex: 0
			},
			f.signedAnchor
		);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: [{ ...f.fundingOutputs[0], proof: signed }],
				signedAnchor: f.signedAnchor
			}),
			'must not carry the witnesses'
		);
		expect(p.messages.length).to.equal(before);
		expect(p.a.get(pid).phase).to.equal('negotiated');
		expect(p.a.get(pid).signedAnchor).to.equal(undefined);
	});

	it('refuses a funding transaction with an input that is not a witness spend', async () => {
		const { f, p } = await negotiated();
		const before = p.messages.length;
		// A signature in the script signature: the ID would not be the one
		// the proofs name, and the signature could not be withheld.
		const legacy: MsgTx = {
			...f.signedAnchor,
			txIn: f.signedAnchor.txIn.map((input) => ({
				...input,
				signatureScript: Buffer.concat([
					Buffer.from([0x47]),
					Buffer.alloc(71, 3)
				])
			}))
		};
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: legacy
			}),
			'differs from funding proofs'
		);
		const shown = withoutWitnesses(legacy);
		const proofs = [
			{
				...f.fundingOutputs[0],
				proof: { ...f.fundingOutputs[0].proof, anchorTx: shown }
			}
		];
		await reject(
			p.a.sendFundingCreated(pid, { outputs: proofs, signedAnchor: legacy }),
			'must be a witness spend'
		);
		// An input with no witness at all is not signed.
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: withoutWitnesses(f.signedAnchor)
			}),
			'is not signed'
		);
		expect(p.messages.length).to.equal(before);
		expect(p.a.get(pid).signedAnchor).to.equal(undefined);
	});

	it('is refused when it sends witnesses, or an input that is not a witness spend, before any commitment', async () => {
		for (const mutate of [
			(tx: MsgTx): MsgTx => ({
				...tx,
				txIn: tx.txIn.map((input) => ({
					...input,
					witness: [Buffer.alloc(64, 8)]
				}))
			}),
			(tx: MsgTx): MsgTx => ({
				...tx,
				txIn: tx.txIn.map((input) => ({
					...input,
					signatureScript: Buffer.alloc(72, 3)
				}))
			})
		]) {
			const { f, p } = await negotiated();
			const shown = f.fundingOutputs[0].proof.anchorTx;
			const message: FundingMessage = {
				type: M.AssetFundingCreated,
				message: {
					pendingChannelId: pid,
					fundingOutputs: [
						{
							...f.fundingOutputs[0],
							proof: { ...f.fundingOutputs[0].proof, anchorTx: mutate(shown) }
						}
					]
				}
			};
			let refusal = '';
			await p.b.receive(incoming(message)).catch((error: Error) => {
				refusal = error.message;
			});
			expect(refusal).to.match(
				/carry transaction witnesses before any commitment|must be a witness spend/
			);
			expect(p.b.get(pid).fundingOutputs).to.deep.equal([]);
			expect(p.b.get(pid).phase).to.equal('failed');
		}
	});

	it('lets the funder give the flow up until the peer committed, whatever was signed', async () => {
		const { f, p } = await negotiated();
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		expect(p.a.committed(pid)).to.equal(false);
		const waiting = reject(p.a.waitForPhase(pid, ['active']), 'cancelled');
		await p.a.giveUp(pid, 'cancelled');
		await waiting;
		expect(p.a.get(pid)).to.deep.include({
			phase: 'failed',
			error: 'cancelled',
			givenUp: true
		});
		// Asked again, nothing changes.
		await p.a.giveUp(pid, 'again');
		expect(p.a.get(pid).error).to.equal('cancelled');
		// A commitment that arrives now is refused, and nothing is published.
		await reject(p.a.markPeerCommitted(pid, evidence(f)), 'was given up');
		let published = 0;
		await reject(
			p.a.broadcast(pid, async () => {
				published++;
			}),
			'cannot broadcast'
		);
		expect(published).to.equal(0);
		expect(p.a.get(pid).commitmentState).to.equal(undefined);
		// It survives a restart.
		p.restart();
		expect(p.a.get(pid).givenUp).to.equal(true);
		await reject(p.a.markPeerCommitted(pid, evidence(f)), 'was given up');
	});

	it('gives a flow up before the channel is negotiated, and keeps the end a peer gave it', async () => {
		const f = await fixture();
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(p.a.get(pid).phase).to.equal('accepted');
		await p.a.giveUp(pid, 'cancelled');
		expect(p.a.get(pid)).to.deep.include({
			phase: 'failed',
			error: 'cancelled',
			givenUp: true
		});
		await reject(p.a.markNegotiated(pid, f.negotiation), 'is failed');
		// Turned down by the peer: it stays turned down, and is closed for good.
		const q = pair(f, undefined, async () => false);
		await q.a.prepareOutgoing(f.terms, {
			inputProofs: [f.inputProof],
			outputs: [f.output]
		});
		expect(q.a.get(pid).phase).to.equal('rejected');
		await q.a.giveUp(pid, 'cancelled');
		expect(q.a.get(pid)).to.deep.include({
			phase: 'rejected',
			error: 'peer rejected asset funding',
			givenUp: true
		});
	});

	it('does not let a flow go once the peer committed', async () => {
		const { f, p } = await negotiated();
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		await p.a.markPeerCommitted(pid, evidence(f));
		expect(p.a.committed(pid)).to.equal(true);
		await reject(p.a.giveUp(pid, 'cancelled'), 'can no longer be given up');
		expect(p.a.get(pid).phase).to.equal('committed');
		expect(p.a.get(pid).givenUp).to.equal(undefined);
		await p.a.broadcast(pid, async () => undefined);
		await reject(p.a.giveUp(pid, 'cancelled'), 'can no longer be given up');
		await reject(p.a.giveUp(Buffer.alloc(32, 1), 'unknown'), 'unknown funding');
	});

	it('ends a flow the peer began as unfunded, also once commitments are on record, and no flow this side began', async () => {
		const { f, p } = await negotiated();
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		await p.a.markPeerCommitted(pid, evidence(f));
		await p.b.markPeerCommitted(pid, evidence(f));
		expect(p.b.get(pid).phase).to.equal('committed');
		// The side that funds has inputs to see back: not this way.
		await reject(p.a.endUnfunded(pid, 'never funded'), 'this side began');
		expect(p.a.get(pid).phase).to.equal('committed');
		const waiting = reject(p.b.waitForPhase(pid, ['active']), 'never funded');
		await p.b.endUnfunded(pid, 'never funded');
		await waiting;
		expect(p.b.get(pid)).to.deep.include({
			phase: 'failed',
			error: 'never funded',
			givenUp: true
		});
		// Asked again, nothing changes, and it survives a restart.
		await p.b.endUnfunded(pid, 'again');
		expect(p.b.get(pid).error).to.equal('never funded');
		p.restart();
		expect(p.b.get(pid)).to.deep.include({ phase: 'failed', givenUp: true });
		await reject(
			p.b.endUnfunded(Buffer.alloc(32, 1), 'unknown'),
			'unknown funding'
		);
	});

	it('does not end a flow as unfunded once its funding confirmed', async () => {
		const { f, p } = await negotiated();
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		await p.a.markPeerCommitted(pid, evidence(f));
		await p.b.markPeerCommitted(pid, evidence(f));
		await p.a.broadcast(pid, (tx) => f.env.wallet.broadcast(tx));
		const block = await f.env.chain.waitForConfirmation(f.signedAnchor);
		const confirmed = [{ ...f.fundingOutputs[0], proof: f.suffix(block) }];
		await p.a.confirm(pid, confirmed);
		await p.b.confirm(pid, confirmed);
		expect(p.b.get(pid).phase).to.equal('active');
		// The channel exists: there is nothing unfunded to end.
		const waiting = p.b.waitForPhase(pid, ['active']);
		await reject(
			p.b.endUnfunded(pid, 'never funded'),
			'the funding confirmed: its flow is not ended'
		);
		await reject(p.b.endUnfunded(pid, 'never funded'), E.InvalidState);
		await waiting;
		const kept = p.b.get(pid);
		expect(kept.phase).to.equal('active');
		expect(kept.givenUp).to.not.equal(true);
		expect(kept.error).to.equal(undefined);
		// Nothing of the refusal was written: it reads the same after a restart.
		p.restart();
		expect(p.b.get(pid).phase).to.equal('active');
		expect(p.b.get(pid).givenUp).to.not.equal(true);
	});
});

describe('asset funding guards', () => {
	let f: FundingFixture;
	before(async () => {
		f = await fixture();
	});

	it('refuses limits out of range', () => {
		for (const options of [
			{ incomingTimeoutSeconds: 0n },
			{ incomingTimeoutSeconds: 1801n },
			{ incomingTimeoutSeconds: 60 as unknown as bigint },
			{ maxStoredBytes: 1023 },
			{ maxStoredBytes: 1.5 }
		])
			expect(() => controller(f, options)).to.throw(E.LimitExceeded);
	});

	it('refuses funding terms it could not carry out', () => {
		const c = controller(f);
		const asset = f.terms.assets[0];
		const cases: [Partial<FundingTerms>, string][] = [
			[{ expiresAt: -1n }, E.InvalidState],
			[{ assets: [] }, E.LimitExceeded],
			[{ assets: [asset, asset] }, E.LimitExceeded],
			[{ assets: [{ ...asset, amount: 0n }] }, E.AssetMismatch],
			[{ stxo: false, spender: true }, E.InvalidState],
			[{ stxo: 1 as unknown as boolean }, E.InvalidState],
			[{ decimalDisplay: 256 }, E.InvalidState],
			[{ decimalDisplay: 1.5 }, E.InvalidState],
			[
				{
					assets: [asset, { assetId: Buffer.alloc(32, 9), amount: 1n }]
				},
				E.AssetMismatch
			]
		];
		for (const [change, code] of cases)
			expect(
				() => c.registerIncoming({ ...f.terms, ...change }),
				Object.keys(change).join()
			).to.throw(code);
		expect(() =>
			c.registerIncoming({ ...f.terms, pendingChannelId: Buffer.alloc(31) })
		).to.throw('ERR_');
		expect(c.list()).to.deep.equal([]);
		expect(() => c.get(pid)).to.throw(E.InvalidState);
	});

	it('reads a corrupt stored flow as a storage error', async () => {
		const store = new MemoryLightningStore();
		const c = controller(f, { store });
		await c.prepareOutgoing(f.terms, proposal(f));
		const good = store.transaction((tx) => tx.get(tx.keys('tap/')[0]))!;
		for (const change of [
			(): string => '{',
			(record: Record<string, unknown>): void => {
				record.version = 2;
			},
			(record: Record<string, unknown>): void => {
				record.phase = 'somewhere';
			},
			(record: Record<string, unknown>): void => {
				record.outbox = {};
			},
			(record: Record<string, unknown>): void => {
				(record.inputs as { groupProofs: unknown }[])[0].groupProofs = ['zz'];
			},
			(record: Record<string, unknown>): void => {
				(record.inputs as { proof: unknown }[])[0].proof = 'abc';
			},
			(record: Record<string, unknown>): void => {
				(record.terms as { pendingChannelId: string }).pendingChannelId =
					'55'.repeat(32);
			}
		]) {
			rewrite(store, change);
			expect(() => c.get(pid)).to.throw(E.Storage);
			store.transaction((tx) => tx.put(tx.keys('tap/')[0], good));
		}
		expect(c.get(pid).phase).to.equal('awaiting-ack');
	});

	it('keeps a proposal as it was first sent', async () => {
		const c = controller(f);
		await c.prepareOutgoing(f.terms, proposal(f));
		// The same proposal again is a replay, a changed one is a conflict.
		expect((await c.prepareOutgoing(f.terms, proposal(f))).phase).to.equal(
			'awaiting-ack'
		);
		await reject(
			c.prepareOutgoing(f.terms, { inputProofs: [], outputs: [f.output] }),
			E.Conflict
		);
		await reject(
			c.prepareOutgoing(
				{ ...f.terms, expiresAt: f.terms.expiresAt + 1n },
				proposal(f)
			),
			E.Conflict
		);
		const empty = controller(f);
		await reject(
			empty.prepareOutgoing(f.terms, { inputProofs: [], outputs: [] }),
			E.LimitExceeded
		);
		// A stored flow over the size limit is never written or sent.
		let sends = 0;
		const small = controller(f, {
			maxStoredBytes: 1024,
			transport: {
				subscribe: () => (): void => undefined,
				send: (): void => {
					sends++;
				}
			}
		});
		await reject(small.prepareOutgoing(f.terms, proposal(f)), E.LimitExceeded);
		expect(sends).to.equal(0);
	});

	it('takes an acknowledgment once, from the right side and in the right phase', async () => {
		const c = controller(f);
		const ack = (accept: boolean): PeerMessage =>
			incoming(
				{
					type: M.AssetFundingAck,
					message: { pendingChannelId: pid, accept }
				},
				bob
			);
		// No session, and no policy that could open one.
		await reject(c.receive(ack(true)), E.InvalidState);
		await c.prepareOutgoing(f.terms, proposal(f));
		// The initiator takes only acknowledgments, the responder none.
		await reject(
			c.receive(
				incoming(
					{
						type: M.TxAssetOutputProof,
						message: { pendingChannelId: pid, asset: f.output, last: true }
					},
					bob
				)
			),
			E.InvalidState
		);
		await c.receive(ack(true));
		await c.receive(ack(true));
		expect(c.get(pid).phase).to.equal('accepted');
		await reject(c.receive(ack(false)), E.Conflict);
		expect(c.get(pid).phase).to.equal('accepted');
		// An accepted proposal can be given up before the channel is negotiated.
		await reject(c.reject(pid, 'too late'), E.InvalidState);
		await c.failNegotiation(pid, 'the channel was not opened');
		await c.failNegotiation(pid, 'again');
		expect(c.get(pid).error).to.equal('the channel was not opened');
		await reject(c.waitForPhase(pid, ['negotiated']), E.Rejected);
		await reject(c.receive(ack(true)), E.InvalidState);
		await reject(c.markNegotiated(pid, f.negotiation), E.InvalidState);
	});

	it('checks waits, negotiation and commitments before it stores them', async () => {
		const p = pair(f);
		await reject(p.a.waitForPhase(pid, ['accepted']), E.InvalidState);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		await reject(p.a.waitForPhase(pid, []), E.InvalidState);
		await reject(
			p.a.waitForPhase(pid, ['somewhere' as 'active']),
			E.InvalidState
		);
		await reject(p.a.waitForPhase(pid, ['active'], 0), E.LimitExceeded);
		expect((await p.a.waitForPhase(pid, ['accepted'])).phase).to.equal(
			'accepted'
		);
		expect(() => p.a.channelData(pid)).to.throw(E.InvalidState);
		await reject(p.a.recheckConfirmation(pid), E.InvalidState);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: f.signedAnchor
			}),
			E.InvalidState
		);
		for (const change of [
			{ fundingScript: Buffer.alloc(33, 0x51) },
			{
				fundingScript: Buffer.concat([
					Buffer.from([0, 0x20]),
					pub(7).subarray(1)
				])
			},
			{ channelData: Buffer.alloc(0) }
		])
			await reject(
				p.a.markNegotiated(pid, { ...f.negotiation, ...change }),
				E.InvalidState
			);
		await p.a.markNegotiated(pid, f.negotiation);
		await p.a.markNegotiated(pid, f.negotiation);
		await reject(
			p.a.markNegotiated(pid, {
				...f.negotiation,
				channelData: Buffer.from('other')
			}),
			E.Conflict
		);
		await reject(p.a.failNegotiation(pid, 'too late'), E.InvalidState);
		const evidence = {
			anchorTxId: txid(f.signedAnchor),
			commitmentState: Buffer.from('commitments')
		};
		await reject(p.a.markPeerCommitted(pid, evidence), E.InvalidState);
		await reject(
			p.a.markPeerCommitted(pid, {
				...evidence,
				commitmentState: Buffer.alloc(0)
			}),
			E.InvalidState
		);
		await reject(p.a.confirm(pid, f.fundingOutputs), E.InvalidState);
		await p.b.markNegotiated(pid, f.negotiation);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: {
					...f.signedAnchor,
					txIn: f.signedAnchor.txIn.map((input) => ({ ...input, witness: [] }))
				}
			}),
			E.InvalidState
		);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		// The same offer again is a replay, another one is a conflict.
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: { ...f.signedAnchor, lockTime: 7 }
			}),
			E.Conflict
		);
		await p.a.markPeerCommitted(pid, evidence);
		await reject(
			p.a.markPeerCommitted(pid, {
				...evidence,
				commitmentState: Buffer.from('other commitments')
			}),
			E.Conflict
		);
		await reject(p.a.confirm(pid, []), E.Conflict);
		// The responder never broadcasts.
		await p.b.markPeerCommitted(pid, evidence);
		await reject(
			p.b.broadcast(pid, async () => undefined),
			E.InvalidState
		);
		expect(
			decodeOpenChannel(p.a.channelData(pid)).fundedAssets.length
		).to.equal(1);
	});

	it('listens on the transport for funding messages only', async () => {
		const listeners = new Set<(message: PeerMessage) => void>();
		const errors: unknown[] = [];
		const c = controller(f, {
			transport: {
				subscribe: (listener) => {
					listeners.add(listener);
					return (): void => {
						listeners.delete(listener);
					};
				},
				send: () => undefined
			},
			onError: (error) => errors.push(error)
		});
		c.start();
		c.start();
		expect(listeners.size).to.equal(1);
		const [listener] = listeners;
		listener({ peer: bob, type: 52884, payload: Buffer.alloc(0) });
		listener({
			peer: bob,
			type: M.AssetFundingAck + 1,
			payload: Buffer.alloc(0)
		});
		listener(
			incoming(
				{
					type: M.AssetFundingAck,
					message: { pendingChannelId: pid, accept: true }
				},
				bob
			)
		);
		await c.drain();
		await new Promise((resolve) => setImmediate(resolve));
		expect(errors.length).to.equal(1);
		expect(String(errors[0])).to.include(E.InvalidState);
		c.stop();
		expect(listeners.size).to.equal(0);
	});

	it('answers a replayed proposal, and keeps a rejection it gave', async () => {
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		const sent = [...p.messages];
		const before = p.b.get(pid);
		// Every message of the proposal again, as after a reconnect.
		for (const message of sent.filter(
			(wire) => wire.type !== M.AssetFundingAck
		))
			await p.b.receive({ ...message, peer: alice });
		expect(p.b.get(pid).phase).to.equal('accepted');
		expect(p.b.get(pid).inputProofs.length).to.equal(before.inputProofs.length);
		// The acknowledgment went out again.
		expect(
			p.messages.filter((wire) => wire.type === M.AssetFundingAck).length
		).to.equal(2);
		// An input proof that claims another amount than the stored proof.
		const [chunk] = createProofChunks(f.inputProof);
		await reject(
			p.b.receive(
				incoming({
					type: M.TxAssetInputProof,
					message: {
						pendingChannelId: pid,
						assetId: assetId(f.inputProof.asset),
						amount: 999n,
						proofChunk: chunk
					}
				})
			),
			E.AssetMismatch
		);
		// A changed claim is not a replay, and ends a flow that is not yet binding.
		expect(p.b.get(pid).phase).to.equal('failed');
		expect(p.b.get(pid).error).to.include(E.AssetMismatch);
		await reject(
			p.b.receive({ ...sent[0], peer: alice }),
			'funding session is failed'
		);
	});

	it('fails a flow that gets funding proofs before the channel is negotiated', async () => {
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		await p.a.markNegotiated(pid, f.negotiation);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: f.signedAnchor
			}),
			'before native channel negotiation'
		);
		// The offer is stored on the side that made it, and can be sent again.
		expect(p.a.get(pid).phase).to.equal('funding-created');
		expect(p.b.get(pid).phase).to.equal('failed');
		// A second output after the complete set, on a fresh pair.
		const q = pair(f);
		await q.a.prepareOutgoing(f.terms, proposal(f));
		await reject(
			q.b.receive(
				incoming({
					type: M.TxAssetOutputProof,
					message: {
						pendingChannelId: pid,
						asset: { ...f.output, amount: 999n },
						last: true
					}
				})
			),
			E.InvalidState
		);
		expect(q.b.get(pid).phase).to.equal('failed');
	});

	it('refuses input proofs for another asset, in pieces that disagree, or after the outputs', async () => {
		const c = controller(f);
		c.registerIncoming({ ...f.terms, peer: alice });
		const chunks = createProofChunks(f.inputProof, 300);
		const input = (
			index: number,
			change: { assetId?: Buffer; amount?: bigint } = {}
		): PeerMessage =>
			incoming({
				type: M.TxAssetInputProof,
				message: {
					pendingChannelId: pid,
					assetId: assetId(f.inputProof.asset),
					amount: 1000n,
					proofChunk: chunks[index],
					...change
				}
			});
		await reject(
			c.receive(input(0, { assetId: Buffer.alloc(32, 9) })),
			E.AssetMismatch
		);
		expect(c.get(pid).phase).to.equal('failed');
		const next = controller(f);
		next.registerIncoming({ ...f.terms, peer: alice });
		// An output before any input proof is complete.
		await next.receive(input(0));
		await reject(
			next.receive(
				incoming({
					type: M.TxAssetOutputProof,
					message: { pendingChannelId: pid, asset: f.output, last: true }
				})
			),
			E.InvalidState
		);
		expect(next.get(pid).phase).to.equal('failed');
		const third = controller(f);
		third.registerIncoming({ ...f.terms, peer: alice });
		await third.receive(input(0));
		await reject(third.receive(input(1, { amount: 999n })), E.AssetMismatch);
	});
});

describe('asset funding from a group', () => {
	const unknownGroup = async (): Promise<void> => {
		throw new Error('the caller knows no group');
	};
	const strict = (f: FundingFixture): FundingVerification => ({
		...f.verification,
		context: { ...f.verification.context, groupVerifier: unknownGroup }
	});

	it('funds from a new group on the strength of its own genesis proof', async () => {
		const f = await fixture(false, 1000n, { seedling: { newGroup: true } });
		f.verification = strict(f);
		const group = f.inputProof.asset.groupKey!.groupPubKey;
		f.terms = { ...f.terms, groupKey: group };
		const p = pair(f);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		expect(p.b.get(pid).phase).to.equal('accepted');
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		expect(p.b.get(pid).phase).to.equal('funding-created');
		// The anchor of the group is kept with the input and read back.
		const kept = p.b.groupProvenance(pid);
		expect(kept.length).to.equal(1);
		expect(
			fileLastProof(kept[0]).asset.groupKey!.groupPubKey.equals(group)
		).to.equal(true);
		expect(
			decodeOpenChannel(p.b.channelData(pid)).groupKey!.equals(group)
		).to.equal(true);
		p.restart();
		const evidence = {
			anchorTxId: txid(f.signedAnchor),
			commitmentState: Buffer.from('commitments')
		};
		await p.a.markPeerCommitted(pid, evidence);
		await p.a.broadcast(pid, (tx) => f.env.wallet.broadcast(tx));
		const block = await f.env.chain.waitForConfirmation(f.signedAnchor);
		await p.a.confirm(pid, [
			{ ...f.fundingOutputs[0], proof: f.suffix(block) }
		]);
		expect(p.a.get(pid).phase).to.equal('active');
		// The history with the funding transfer appended verifies as one file:
		// its own genesis proof, once in a block, vouches for the group in the
		// transfer after it. The caller's verifier is never asked.
		const whole = decodeFile(encodeFile(f.history));
		appendProof(whole, f.suffix(block));
		const snapshot = await verifyFile(whole, f.verification.context);
		expect(snapshot.asset.scriptKey.equals(channelFundingScriptKey())).to.equal(
			true
		);
		// Without the genesis proof in front, the transfer alone needs the
		// caller to know the group.
		await reject(
			verifyProof(
				f.suffix(block),
				await verifyFile(f.history, f.verification.context),
				f.verification.context
			),
			'ERR_PROOF_GROUP_KEY_UNKNOWN'
		);
		// A genesis proof that was not checked against the chain vouches for
		// nothing, and one of a plain asset has no group to vouch for.
		await verifyFile(f.history, f.verification.context, {
			skipChainVerificationForFinalProof: true
		});
		// The ownership witness alone can be checked, and says nothing more.
		expect(
			await verifyChallengeWitness(f.inputProof, f.verification.context)
		).to.equal(false);
		const forged = decodeProof(encodeProof(f.inputProof));
		forged.challengeWitness![0][0] ^= 1;
		await reject(verifyChallengeWitness(forged, f.verification.context));
		// Terms for another group than the one the asset is in.
		await reject(
			verifyFundingOutputs(
				{ ...f.terms, groupKey: pub(9) },
				[f.output],
				[f.inputProof],
				f.verification
			),
			'agreed group'
		);
	});

	/**
	 * A funding from a later issuance into a group, offered to a side that
	 * has never held the group: its wallet's verifier knows none, and it has
	 * the resolver a host gives it, which answers as a universe would.
	 */
	const laterTranche = async (): Promise<{
		f: FundingFixture;
		group: Buffer;
		asked: Buffer[];
		answers: { with: () => Promise<File> };
		anchorHistory: () => Promise<File>;
		reorganiseAnchorOut: () => Promise<void>;
		acceptor: () => FundingVerification;
	}> => {
		let anchorBatch = '';
		let anchorAsset!: { assetId: Buffer; scriptKey: Buffer };
		const f = await fixture(false, 1000n, {
			before: async (env) => {
				await env.minter.queue({
					name: 'anchor',
					type: AssetType.Normal,
					amount: 5n,
					newGroup: true
				});
				const batch = await env.minter.finalize({ feeRate: 1 });
				await env.minter.waitForConfirmation(batch.batchId);
				anchorBatch = batch.batchId;
				const [anchor] = await env.minter.listAssets();
				anchorAsset = {
					assetId: Buffer.from(anchor.assetId, 'hex'),
					scriptKey: Buffer.from(anchor.scriptKey, 'hex')
				};
				return { groupKey: Buffer.from(anchor.groupKey!, 'hex') };
			}
		});
		const group = f.inputProof.asset.groupKey!.groupPubKey;
		f.terms = { ...f.terms, groupKey: group };
		const anchorHistory = async (): Promise<File> =>
			decodeFile(
				await f.env.minter.exportProof(
					anchorAsset.assetId,
					anchorAsset.scriptKey
				)
			);
		const asked: Buffer[] = [];
		const answers = { with: anchorHistory };
		return {
			f,
			group,
			asked,
			answers,
			anchorHistory,
			// The block of the group's first issuance is replaced, and the
			// issuance confirms again in a later one.
			reorganiseAnchorOut: async (): Promise<void> => {
				const genesis = (await f.env.minter.getBatch(anchorBatch)).genesis!;
				f.env.chain.reorgOut(decodeTx(Buffer.from(genesis.signedTx!, 'hex')));
				expect(await f.env.minter.repairProofs()).to.deep.equal([
					{ batchId: anchorBatch }
				]);
			},
			acceptor: (): FundingVerification => ({
				...strict(f),
				resolveGroupProof: async (key): Promise<File> => {
					asked.push(key);
					return answers.with();
				}
			})
		};
	};
	const heightOf = (file: File): number => fileLastProof(file).blockHeight;

	it('is accepted from a later tranche by a side that has never held the group, through the resolver, which is asked again when the group proof it kept is reorganised out', async () => {
		const made = await laterTranche();
		const { f, group, asked } = made;
		// The funded asset is a later issuance into the group: its own
		// history does not begin with the issuance that made the group.
		expect(f.history.proofs.length).to.equal(1);
		expect(f.inputProof.groupKeyReveal).to.equal(undefined);

		// A side that knows no group and has no resolver turns it down.
		const alone = pair(f, undefined, undefined, () => strict(f));
		await reject(alone.a.prepareOutgoing(f.terms, proposal(f)));
		expect(alone.b.list().some((flow) => flow.phase === 'accepted')).to.equal(
			false
		);

		// With a resolver it asks for the group by its key, once, verifies
		// what it is given and keeps it with the input.
		const p = pair(f, undefined, undefined, made.acceptor);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		expect(p.b.get(pid).phase).to.equal('accepted');
		expect(asked.map((key) => key.toString('hex'))).to.deep.equal([
			group.toString('hex')
		]);
		const kept = p.b.groupProvenance(pid);
		expect(kept.length).to.equal(1);
		expect(
			fileLastProof(kept[0]).asset.groupKey!.groupPubKey.equals(group)
		).to.equal(true);

		// After the reorg what was kept no longer verifies.
		await made.reorganiseAnchorOut();
		await reject(
			verifyFile(kept[0], f.verification.context),
			'header not on the best chain'
		);
		p.restart();
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);

		// The resolver is asked again, gives the issuance as it stands
		// now, and the funding goes on with that in place of the old proof.
		await p.a.sendFundingCreated(pid, {
			outputs: f.fundingOutputs,
			signedAnchor: f.signedAnchor
		});
		expect(p.b.get(pid).phase).to.equal('funding-created');
		expect(asked.length).to.equal(2);
		expect(asked[1].equals(group)).to.equal(true);
		const again = p.b.groupProvenance(pid);
		expect(again.length).to.equal(1);
		expect(heightOf(again[0])).to.be.greaterThan(heightOf(kept[0]));
		await verifyFile(again[0], f.verification.context);
		// And the channel it leads to is a channel of the group.
		expect(
			decodeOpenChannel(p.b.channelData(pid)).groupKey!.equals(group)
		).to.equal(true);
	});

	it('is not taken on the strength of a group proof whose block is gone, when the resolver has nothing newer', async () => {
		const made = await laterTranche();
		const { f } = made;
		const p = pair(f, undefined, undefined, made.acceptor);
		await p.a.prepareOutgoing(f.terms, proposal(f));
		expect(p.b.get(pid).phase).to.equal('accepted');
		const [stale] = p.b.groupProvenance(pid);
		await made.reorganiseAnchorOut();
		// The resolver still gives the proof under the block that is gone.
		made.answers.with = async (): Promise<File> => stale;
		await p.a.markNegotiated(pid, f.negotiation);
		await p.b.markNegotiated(pid, f.negotiation);
		await reject(
			p.a.sendFundingCreated(pid, {
				outputs: f.fundingOutputs,
				signedAnchor: f.signedAnchor
			})
		);
		expect(made.asked.length).to.equal(2);
		expect(p.b.get(pid).phase).to.not.equal('funding-created');
	});

	it('funds from a later tranche only with the history of its group anchor', async () => {
		let anchorHistory!: File;
		const f = await fixture(false, 1000n, {
			before: async (env) => {
				await env.minter.queue({
					name: 'anchor',
					type: AssetType.Normal,
					amount: 5n,
					newGroup: true
				});
				const batch = await env.minter.finalize({ feeRate: 1 });
				await env.minter.waitForConfirmation(batch.batchId);
				const [anchor] = await env.minter.listAssets();
				anchorHistory = decodeFile(
					await env.minter.exportProof(
						Buffer.from(anchor.assetId, 'hex'),
						Buffer.from(anchor.scriptKey, 'hex')
					)
				);
				return { groupKey: Buffer.from(anchor.groupKey!, 'hex') };
			}
		});
		const group = f.inputProof.asset.groupKey!.groupPubKey;
		expect(f.history.proofs.length).to.equal(1);
		// Nothing vouches for the group.
		await reject(verifyFundingInput(f.inputProof, strict(f)));
		// The caller's verifier does.
		expect(
			(await verifyFundingInput(f.inputProof, f.verification)).groupProofs
		).to.deep.equal([]);
		// A retained anchor history does, and comes back as its first proof.
		const retained = await verifyFundingInput(f.inputProof, {
			...strict(f),
			groupProofs: [anchorHistory]
		});
		expect(retained.groupProofs.length).to.equal(1);
		// So does one passed with the input, twice over.
		const supported = await verifyFundingInput(
			f.inputProof,
			strict(f),
			undefined,
			[anchorHistory, anchorHistory]
		);
		expect(supported.groupProofs.length).to.equal(1);
		// And one the caller resolves on demand.
		const asked: Buffer[] = [];
		const resolved = await verifyFundingInput(f.inputProof, {
			...strict(f),
			resolveGroupProof: async (key) => {
				asked.push(key);
				return anchorHistory;
			}
		});
		expect(asked.length).to.equal(1);
		expect(asked[0].equals(group)).to.equal(true);
		expect(resolved.groupProofs.length).to.equal(1);
		// A retained history that no longer verifies is resolved again.
		const stale = decodeFile(encodeFile(anchorHistory));
		stale.proofs[0].hash[0] ^= 1;
		await reject(
			verifyFundingInput(f.inputProof, { ...strict(f), groupProofs: [stale] })
		);
		const replaced = await verifyFundingInput(f.inputProof, {
			...strict(f),
			groupProofs: [stale],
			resolveGroupProof: async () => anchorHistory
		});
		expect(replaced.groupProofs.length).to.equal(1);
		// A history of another asset, or of no group, is not the anchor.
		const plain = await fixture();
		await reject(
			verifyFundingInput(f.inputProof, {
				...strict(f),
				resolveGroupProof: async () => plain.history
			}),
			'does not reveal the requested group'
		);
		await reject(
			verifyFundingInput(f.inputProof, {
				...strict(f),
				groupProofs: [plain.history]
			}),
			'has no group key'
		);
	});
});
