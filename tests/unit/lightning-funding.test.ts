import { expect } from 'chai';
import { AssetType, assetId, copyAsset, type Asset } from '../../src/asset';
import { ecc } from '../../src/crypto/keys';
import {
	decodeFile,
	encodeFile,
	fileLastProof,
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
import { newEnv } from './tapgarden_fixtures';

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
	suffix(block: AnchorBlock): Proof;
	verification: FundingVerification;
	terms: FundingTerms;
	negotiation: FundingNegotiation;
}
const fixture = async (
	stxo = false,
	fundedAmount = 1000n
): Promise<FundingFixture> => {
	const env = newEnv(stxo ? { activationHeight: 1 } : {});
	await env.minter.queue({
		name: 'funding-assets',
		type: AssetType.Normal,
		amount: 1000n
	});
	const minted = await env.minter.finalize({ feeRate: 1 });
	await env.minter.waitForConfirmation(minted.batchId);
	const [owned] = await env.minter.listAssets();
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
	const suffix = (block: AnchorBlock): Proof =>
		createProofSuffix({
			finalTx: signedAnchor,
			template,
			block,
			vPkt: packet,
			outputCommitments: commitments,
			outIndex: fundingIndex,
			noSTXOProofs: !stxo
		});
	const proof = suffix(pendingBlock);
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
	policy?: FundingControllerOptions['acceptIncoming']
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
			verification: f.verification,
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
