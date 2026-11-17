import { assetId, decodeAsset, encodeAsset, type Asset } from '../asset';
import { parseCompressedPubKey } from '../crypto/keys';
import { expectLength, sha256, U64_MAX } from '../encoding';
import { TapError, type TapErrorCode } from '../errors';
import type { ReorgChain } from '../tapgarden/reorg';
import {
	decodeFile,
	encodeFile,
	decodeProof,
	encodeProof,
	decodeTx,
	encodeTx,
	txid,
	type Proof,
	type File,
	type MsgTx
} from '../proof';
import {
	ChannelMessageType as M,
	assembleProofChunks,
	createProofChunks,
	decodeProofChunk,
	encodeProofChunk,
	decodeFundingMessage,
	encodeFundingMessage,
	encodeAssetOutputList,
	decodeAssetOutputList,
	encodeOpenChannel,
	type AssetOutput,
	type FundingMessage
} from '../tapchannelmsg';
import { encodeAssetBalances, decodeAssetBalances } from './htlc';
import type { PeerMessage } from './rfq-client';
import {
	FundingErrorCode as E,
	type FundingTerms,
	type FundingPhase,
	type FundingControllerOptions,
	type FundingNegotiation,
	type FundingSnapshot
} from './funding-types';
import {
	fundingInputKey,
	verifyConfirmedFundingInput,
	verifyFundingInput,
	verifyFundingOutputs,
	verifyFundingSuffixes,
	type VerifiedFundingInput
} from './funding-verify';

export * from './funding-types';
export * from './funding-verify';

interface StoredTerms {
	peer: string;
	pendingChannelId: string;
	expiresAt: string;
	assets: string;
	stxo: boolean;
	spender: boolean;
	decimalDisplay: number;
	groupKey?: string;
}
interface StoredInput {
	digest: string;
	proof: string;
	provenance: string;
	groupProofs?: string[];
}
interface StoredStream {
	digest: string;
	assetId: string;
	amount: string;
	chunks: string[];
	bytes: number;
}
interface StoredWire {
	type: number;
	payload: string;
	sent: boolean;
	/** The connection it went out on, once sent (FundingController.connection). */
	on?: string;
}
interface StoredFunding {
	version: 1;
	revision: number;
	terms: StoredTerms;
	initiator: boolean;
	phase: FundingPhase;
	proposalPending?: boolean;
	inputs: StoredInput[];
	streams: StoredStream[];
	/** The connection the streams in progress began on. */
	streamsOn?: string;
	outputs: string[];
	outputMessages: string[];
	fundingOutputs?: string;
	fundingMessage?: string;
	fundingRoot?: string;
	negotiation?: {
		fundingInternalKey: string;
		fundingScript: string;
		channelData: string;
	};
	signedAnchor?: string;
	commitmentState?: string;
	/** Ended for good by `giveUp`: no commitment of the peer revives it. */
	givenUp?: boolean;
	ack?: boolean;
	outbox: StoredWire[];
	error?: string;
}
interface FundingWaiter {
	id: string;
	phases: readonly FundingPhase[];
	resolve(value: FundingSnapshot): void;
	reject(error: unknown): void;
}

const PREFIX = 'tap/funding/v1/';
const MAX_INPUTS = 64;
const MAX_CHUNKS = 64;
const MAX_PROOF_BYTES = MAX_CHUNKS * 60_000;
const MAX_ACTIVE_PER_PEER = 5;
const phases: readonly FundingPhase[] = [
	'receiving',
	'awaiting-ack',
	'accepted',
	'negotiated',
	'funding-created',
	'committed',
	'broadcasting',
	'broadcast',
	'active',
	'rejected',
	'failed'
];
const binding: readonly FundingPhase[] = [
	'committed',
	'broadcasting',
	'broadcast',
	'active'
];
const terminal: readonly FundingPhase[] = ['active', 'rejected', 'failed'];
const fail = (code: TapErrorCode, message: string): never => {
	throw new TapError(code, message);
};
const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (value: string): Buffer => {
	if (
		typeof value !== 'string' ||
		value.length % 2 ||
		!/^[0-9a-f]*$/.test(value)
	)
		fail(E.Storage, 'invalid stored funding bytes');
	return Buffer.from(value, 'hex');
};
const idHex = (id: Buffer): string =>
	hex(expectLength(id, 32, 'pending channel ID'));
const deserializeTerms = (terms: StoredTerms): FundingTerms => ({
	peer: unhex(terms.peer),
	pendingChannelId: unhex(terms.pendingChannelId),
	expiresAt: BigInt(terms.expiresAt),
	assets: decodeAssetBalances(unhex(terms.assets)),
	stxo: terms.stxo,
	spender: terms.spender,
	decimalDisplay: terms.decimalDisplay,
	groupKey: terms.groupKey === undefined ? undefined : unhex(terms.groupKey)
});
const serializeTerms = (terms: FundingTerms): StoredTerms => {
	parseCompressedPubKey(terms.peer);
	if (terms.expiresAt < 0n || terms.expiresAt > U64_MAX)
		fail(E.InvalidState, 'invalid funding expiry');
	if (
		!terms.assets.length ||
		terms.assets.length > 3 ||
		new Set(terms.assets.map((a) => hex(a.assetId))).size !==
			terms.assets.length
	)
		fail(E.LimitExceeded, 'funding requires one to three distinct assets');
	if (terms.assets.some((a) => a.amount <= 0n || a.amount > U64_MAX))
		fail(E.AssetMismatch, 'funding amount must be positive');
	if (
		typeof terms.stxo !== 'boolean' ||
		typeof terms.spender !== 'boolean' ||
		(terms.spender && !terms.stxo)
	)
		fail(E.InvalidState, 'invalid funding STXO features');
	const decimalDisplay = terms.decimalDisplay ?? 0;
	if (
		!Number.isInteger(decimalDisplay) ||
		decimalDisplay < 0 ||
		decimalDisplay > 255
	)
		fail(E.InvalidState, 'invalid asset decimal display');
	if (terms.groupKey) parseCompressedPubKey(terms.groupKey);
	if (terms.assets.length > 1 && !terms.groupKey)
		fail(
			E.AssetMismatch,
			'multiple funding asset IDs require one authenticated group'
		);
	return {
		peer: hex(terms.peer),
		pendingChannelId: idHex(terms.pendingChannelId),
		expiresAt: terms.expiresAt.toString(),
		assets: hex(encodeAssetBalances(terms.assets)),
		stxo: terms.stxo,
		spender: terms.spender,
		decimalDisplay,
		groupKey: terms.groupKey && hex(terms.groupKey)
	};
};
const decodeNegotiation = (
	value: NonNullable<StoredFunding['negotiation']>
): FundingNegotiation => ({
	fundingInternalKey: unhex(value.fundingInternalKey),
	fundingScript: unhex(value.fundingScript),
	channelData: unhex(value.channelData)
});
const snapshot = (record: StoredFunding): FundingSnapshot => ({
	terms: deserializeTerms(record.terms),
	initiator: record.initiator,
	phase: record.phase,
	proposalPending: record.proposalPending ?? false,
	inputProofs: record.inputs.map((input) => decodeProof(unhex(input.proof))),
	outputs: record.outputs.map((asset) => decodeAsset(unhex(asset))),
	fundingOutputs: record.fundingOutputs
		? decodeAssetOutputList(unhex(record.fundingOutputs))
		: [],
	fundingRoot: record.fundingRoot ? unhex(record.fundingRoot) : undefined,
	negotiation: record.negotiation
		? decodeNegotiation(record.negotiation)
		: undefined,
	signedAnchor: record.signedAnchor
		? decodeTx(unhex(record.signedAnchor))
		: undefined,
	commitmentState: record.commitmentState
		? unhex(record.commitmentState)
		: undefined,
	...(record.givenUp ? { givenUp: true } : {}),
	error: record.error
});

/**
 * Whether a script signature is the one push of a witness program, as an
 * input nested in P2SH carries. It holds no signature.
 */
export const nestedWitnessProgram = (script: Buffer): boolean =>
	(script.length === 23 &&
		script[0] === 0x16 &&
		script[1] === 0x00 &&
		script[2] === 0x14) ||
	(script.length === 35 &&
		script[0] === 0x22 &&
		script[1] === 0x00 &&
		script[2] === 0x20);

/**
 * `tx` with the witness of every input removed. Its ID is the ID of `tx`.
 * This is what a peer is shown of a funding transaction before it has
 * signed a commitment: with the witnesses it could publish the transaction
 * and never sign.
 */
export const withoutWitnesses = (tx: MsgTx): MsgTx => ({
	...tx,
	txIn: tx.txIn.map((input) => ({ ...input, witness: [] })),
	txOut: tx.txOut.map((output) => ({ ...output }))
});

/**
 * Refuses a funding transaction with an input that is not a witness spend.
 * Such an input is signed in its script signature, which is part of the
 * transaction ID: the ID the channel is built on could change, and the
 * signature could not be kept from the peer.
 */
const requireWitnessInputs = (tx: MsgTx, code: TapErrorCode): void => {
	if (
		!tx.txIn.length ||
		tx.txIn.some(
			(input) =>
				input.signatureScript.length > 0 &&
				!nestedWitnessProgram(input.signatureScript)
		)
	)
		fail(code, 'every input of a funding transaction must be a witness spend');
};

let controllers = 0;

/**
 * Durable custom-message funding negotiation for a native Lightning host.
 * Call connected(peer) when a peer gets a new connection, and resume(peer)
 * then and on each look. Chunks have no sequence numbers, so a new connection
 * discards incomplete streams and replays each sender's complete batch. A
 * message goes out once on each connection: tapd takes a second copy on one
 * connection as an error. Verified proofs and complete outputs are idempotent.
 */
export class FundingController {
	/**
	 * This controller's own name for its run: what was sent before it started
	 * went out on another connection than any it sees.
	 */
	private readonly instance = `${Date.now().toString(36)}.${(controllers += 1).toString(36)}`;
	/** Each peer's new connections since this controller started, counted. */
	private readonly connections = new Map<string, number>();
	private readonly options: FundingControllerOptions;
	private readonly now: () => bigint;
	private readonly maxStoredBytes: number;
	private readonly incomingTimeout: bigint;
	private unsubscribe?: () => void;
	private chain: Promise<void> = Promise.resolve();
	private readonly flushing = new Map<string, Promise<void>>();
	private readonly waiters = new Set<FundingWaiter>();
	private stopped = false;
	constructor(options: FundingControllerOptions) {
		this.options = options;
		this.now =
			options.now ?? ((): bigint => BigInt(Math.floor(Date.now() / 1000)));
		this.maxStoredBytes = options.maxStoredBytes ?? 64 * 1024 * 1024;
		this.incomingTimeout = options.incomingTimeoutSeconds ?? 1800n;
		if (
			typeof this.incomingTimeout !== 'bigint' ||
			this.incomingTimeout < 1n ||
			this.incomingTimeout > 1800n
		)
			fail(E.LimitExceeded, 'invalid incoming funding timeout');
		if (
			!Number.isSafeInteger(this.maxStoredBytes) ||
			this.maxStoredBytes < 1024
		)
			fail(E.LimitExceeded, 'invalid funding storage bound');
	}
	start(): void {
		this.stopped = false;
		if (this.unsubscribe) return;
		this.unsubscribe = this.options.transport.subscribe((message) => {
			if (
				message.type < M.TxAssetInputProof ||
				message.type > M.AssetFundingAck
			)
				return;
			void this.receive(message).catch((error) =>
				this.options.onError?.(error, message)
			);
		});
	}
	stop(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.stopped = true;
		for (const waiter of [...this.waiters])
			waiter.reject(new TapError(E.InvalidState, 'funding controller stopped'));
	}
	/** Wait for already queued state changes and outbound sends to finish. */
	async drain(): Promise<void> {
		for (;;) {
			const queued = this.chain;
			await queued;
			await Promise.all([...this.flushing.values()]);
			if (queued === this.chain && !this.flushing.size) return;
		}
	}
	/** Resolve after a requested phase is durable. The session must already exist. */
	async waitForPhase(
		id: Buffer,
		targets: readonly FundingPhase[],
		timeoutMs = 30_000
	): Promise<FundingSnapshot> {
		if (this.stopped) fail(E.InvalidState, 'funding controller stopped');
		if (!targets.length || targets.some((phase) => !phases.includes(phase)))
			fail(E.InvalidState, 'invalid requested funding phase');
		if (
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs < 1 ||
			timeoutMs > 1_800_000
		)
			fail(E.LimitExceeded, 'invalid funding wait timeout');
		const record = this.load(id);
		if (record.phase === 'failed' || record.phase === 'rejected')
			fail(E.Rejected, record.error ?? `funding ${record.phase}`);
		if (
			!binding.includes(record.phase) &&
			!record.fundingOutputs &&
			this.now() >= BigInt(record.terms.expiresAt)
		)
			fail(E.Expired, 'funding session expired');
		if (targets.includes(record.phase)) return snapshot(record);
		if (this.waiters.size >= 64)
			fail(E.LimitExceeded, 'too many funding phase waiters');
		return new Promise((resolve, reject) => {
			const finish = (): void => {
				clearTimeout(timer);
				this.waiters.delete(waiter);
			};
			const waiter: FundingWaiter = {
				id: idHex(id),
				phases: [...targets],
				resolve: (value): void => {
					finish();
					resolve(value);
				},
				reject: (error): void => {
					finish();
					reject(error);
				}
			};
			const expiryMs =
				Number(BigInt(record.terms.expiresAt) - this.now()) * 1000;
			const waitMs =
				binding.includes(record.phase) || record.fundingOutputs
					? timeoutMs
					: Math.min(timeoutMs, expiryMs);
			const timer = setTimeout(
				() =>
					waiter.reject(
						new TapError(E.Expired, 'timed out waiting for funding phase')
					),
				waitMs
			);
			this.waiters.add(waiter);
		});
	}
	private notifyPhase(record: StoredFunding): void {
		for (const waiter of [...this.waiters]) {
			if (waiter.id !== record.terms.pendingChannelId) continue;
			if (record.phase === 'failed' || record.phase === 'rejected')
				waiter.reject(
					new TapError(E.Rejected, record.error ?? `funding ${record.phase}`)
				);
			else if (waiter.phases.includes(record.phase))
				waiter.resolve(snapshot(record));
		}
	}
	private exclusive<T>(operation: () => Promise<T> | T): Promise<T> {
		const result = this.chain.then(operation);
		this.chain = result.then(
			() => undefined,
			() => undefined
		);
		return result;
	}
	private parse(raw: string): StoredFunding {
		let record: StoredFunding;
		try {
			record = JSON.parse(raw) as StoredFunding;
		} catch {
			return fail(E.Storage, 'invalid stored funding JSON');
		}
		if (
			record.version !== 1 ||
			!Number.isSafeInteger(record.revision) ||
			!phases.includes(record.phase) ||
			typeof record.initiator !== 'boolean' ||
			!Array.isArray(record.inputs) ||
			!Array.isArray(record.streams) ||
			!Array.isArray(record.outputs) ||
			!Array.isArray(record.outputMessages) ||
			!Array.isArray(record.outbox)
		)
			return fail(E.Storage, 'invalid stored funding schema');
		if (
			record.inputs.some(
				(input) =>
					input.groupProofs !== undefined &&
					(!Array.isArray(input.groupProofs) ||
						input.groupProofs.length > MAX_INPUTS ||
						input.groupProofs.some(
							(value) =>
								typeof value !== 'string' ||
								value.length > MAX_PROOF_BYTES * 2 ||
								!/^(?:[0-9a-f]{2})+$/.test(value)
						))
			)
		)
			fail(E.Storage, 'invalid stored group provenance');
		serializeTerms(deserializeTerms(record.terms));
		return record;
	}
	private load(id: Buffer): StoredFunding {
		const raw = this.options.store.transaction((tx) =>
			tx.get(PREFIX + idHex(id))
		);
		if (raw === undefined)
			return fail(E.InvalidState, 'unknown funding session');
		const record = this.parse(raw);
		if (record.terms.pendingChannelId !== idHex(id))
			fail(E.Storage, 'stored funding ID mismatch');
		return record;
	}
	private save(record: StoredFunding): void {
		const next = { ...record, revision: record.revision + 1 };
		const raw = JSON.stringify(next);
		if (raw.length > this.maxStoredBytes)
			fail(E.LimitExceeded, 'funding state exceeds storage bound');
		this.options.store.transaction((tx) => {
			const key = PREFIX + record.terms.pendingChannelId;
			const current = tx.get(key);
			if (
				current === undefined ||
				this.parse(current).revision !== record.revision
			)
				fail(E.Conflict, 'funding state changed concurrently');
			tx.put(key, raw);
		});
		record.revision = next.revision;
		this.notifyPhase(record);
	}
	private checkLive(record: StoredFunding): void {
		if (terminal.includes(record.phase))
			fail(E.InvalidState, `funding session is ${record.phase}`);
		if (
			!binding.includes(record.phase) &&
			!record.fundingOutputs &&
			this.now() >= BigInt(record.terms.expiresAt)
		)
			fail(E.Expired, 'funding session expired');
	}
	private register(
		terms: FundingTerms,
		initiator: boolean,
		proposalPending = false
	): StoredFunding {
		const serialized = serializeTerms(terms);
		if (this.now() >= terms.expiresAt)
			fail(E.Expired, 'funding session already expired');
		const record: StoredFunding = {
			version: 1,
			revision: 0,
			terms: serialized,
			initiator,
			phase: initiator ? 'awaiting-ack' : 'receiving',
			proposalPending,
			inputs: [],
			streams: [],
			outputs: [],
			outputMessages: [],
			outbox: []
		};
		return this.options.store.transaction((tx) => {
			const key = PREFIX + serialized.pendingChannelId;
			const existing = tx.get(key);
			if (existing !== undefined) {
				const prior = this.parse(existing);
				if (
					prior.initiator !== initiator ||
					JSON.stringify(prior.terms) !== JSON.stringify(serialized)
				)
					fail(E.Conflict, 'funding ID already bound to different terms');
				return prior;
			}
			const active = tx
				.keys(PREFIX)
				.map((k) => this.parse(tx.get(k)!))
				.filter(
					(r) =>
						r.terms.peer === serialized.peer &&
						!terminal.includes(r.phase) &&
						(binding.includes(r.phase) ||
							BigInt(r.terms.expiresAt) > this.now())
				);
			if (active.length >= MAX_ACTIVE_PER_PEER)
				fail(E.LimitExceeded, 'too many funding sessions for peer');
			tx.put(key, JSON.stringify(record));
			return record;
		});
	}
	registerIncoming(terms: FundingTerms): FundingSnapshot {
		return snapshot(this.register(terms, false));
	}
	get(id: Buffer): FundingSnapshot {
		return snapshot(this.load(id));
	}
	/** Freshly decoded input histories, keyed by fundingInputKey. */
	provenance(id: Buffer): Map<string, File> {
		return new Map(
			this.load(id).inputs.map((input) => [
				fundingInputKey(decodeProof(unhex(input.proof))),
				decodeFile(unhex(input.provenance))
			])
		);
	}
	/** Supporting group anchors retained with inputs, reverified before use. */
	groupProvenance(id: Buffer): File[] {
		return this.storedGroupProvenance(this.load(id));
	}
	private storedGroupProvenance(record: StoredFunding): File[] {
		return [
			...new Set(record.inputs.flatMap((input) => input.groupProofs ?? []))
		].map((value) => decodeFile(unhex(value)));
	}
	list(): FundingSnapshot[] {
		return this.options.store.transaction((tx) =>
			tx.keys(PREFIX).map((key) => snapshot(this.parse(tx.get(key)!)))
		);
	}
	private enqueue(
		record: StoredFunding,
		message: FundingMessage,
		replay = false
	): void {
		const payload = hex(encodeFundingMessage(message));
		const prior = record.outbox.find(
			(wire) => wire.type === message.type && wire.payload === payload
		);
		if (prior) {
			if (replay) prior.sent = false;
			return;
		}
		record.outbox.push({ type: message.type, payload, sent: false });
	}
	/**
	 * `digest` names the proof as the peer sent it, kept when the proof's
	 * chain inclusion moved after a reorg: a replay of that message is known.
	 */
	private storedInput(
		input: VerifiedFundingInput,
		digest?: string
	): StoredInput {
		const bytes = encodeProof(input.proof);
		return {
			digest: digest ?? hex(sha256(bytes)),
			proof: hex(bytes),
			provenance: hex(encodeFile(input.provenance)),
			...(input.groupProofs.length
				? {
						groupProofs: input.groupProofs.map((file) => hex(encodeFile(file)))
					}
				: {})
		};
	}
	/**
	 * The stored inputs, verified. With `chain`, given once the funding
	 * confirmed, an input whose block left the best chain moves to the block
	 * that holds its anchor transaction now: the record then holds it so, and
	 * is stored by the caller.
	 */
	private async verifiedInputs(
		record: StoredFunding,
		chain?: ReorgChain
	): Promise<VerifiedFundingInput[]> {
		const supporting = this.storedGroupProvenance(record);
		const verified = await Promise.all(
			record.inputs.map((input) =>
				chain
					? verifyConfirmedFundingInput(
							decodeProof(unhex(input.proof)),
							this.options.verification,
							chain,
							decodeFile(unhex(input.provenance)),
							supporting
						)
					: verifyFundingInput(
							decodeProof(unhex(input.proof)),
							this.options.verification,
							decodeFile(unhex(input.provenance)),
							supporting
						)
			)
		);
		record.inputs = verified.map((input, i) =>
			this.storedInput(input, record.inputs[i].digest)
		);
		return verified;
	}
	async prepareOutgoing(
		terms: FundingTerms,
		proposal: { inputProofs: readonly Proof[]; outputs: readonly Asset[] }
	): Promise<FundingSnapshot> {
		await this.exclusive(async () => {
			const record = this.register(terms, true);
			terms = deserializeTerms(record.terms);
			this.checkLive(record);
			if (record.inputs.length || record.outbox.length) {
				const inputs = proposal.inputProofs.map((p) => hex(encodeProof(p)));
				const outputs = proposal.outputs.map((a) => hex(encodeAsset(a)));
				if (
					JSON.stringify(record.inputs.map((input) => input.proof)) !==
						JSON.stringify(inputs) ||
					JSON.stringify(record.outputs) !== JSON.stringify(outputs)
				)
					fail(E.Conflict, 'outgoing funding proposal changed');
				return;
			}
			if (
				!proposal.inputProofs.length ||
				proposal.inputProofs.length > MAX_INPUTS
			)
				fail(E.LimitExceeded, 'invalid funding input count');
			const copies = proposal.inputProofs.map((p) =>
				decodeProof(encodeProof(p))
			);
			const outputs = proposal.outputs.map((a) => decodeAsset(encodeAsset(a)));
			const verified: VerifiedFundingInput[] = [];
			for (const input of copies)
				verified.push(
					await verifyFundingInput(
						input,
						this.options.verification,
						undefined,
						verified.flatMap((prior) => prior.groupProofs)
					)
				);
			const commitment = await verifyFundingOutputs(
				terms,
				outputs,
				copies,
				this.options.verification
			);
			record.inputs = verified.map((input) => this.storedInput(input));
			record.outputs = outputs.map((asset) => hex(encodeAsset(asset)));
			record.fundingRoot = hex(commitment.tapscriptRoot());
			for (const proof of copies) {
				for (const proofChunk of createProofChunks(proof, 60_000, {
					maxChunks: MAX_CHUNKS,
					maxBytes: MAX_PROOF_BYTES
				}))
					this.enqueue(record, {
						type: M.TxAssetInputProof,
						message: {
							pendingChannelId: terms.pendingChannelId,
							assetId: assetId(proof.asset),
							amount: proof.asset.amount,
							proofChunk
						}
					});
			}
			for (let i = 0; i < outputs.length; i++)
				this.enqueue(record, {
					type: M.TxAssetOutputProof,
					message: {
						pendingChannelId: terms.pendingChannelId,
						asset: outputs[i],
						last: i === outputs.length - 1
					}
				});
			this.save(record);
		});
		await this.flush(terms.pendingChannelId);
		return this.get(terms.pendingChannelId);
	}
	async receive(raw: PeerMessage): Promise<void> {
		const peer = Buffer.from(parseCompressedPubKey(raw.peer));
		const message = decodeFundingMessage(raw.type, Buffer.from(raw.payload));
		const id = message.message.pendingChannelId;
		await this.exclusive(async () => {
			const exists = this.options.store.transaction(
				(tx) => tx.get(PREFIX + idHex(id)) !== undefined
			);
			let record: StoredFunding;
			if (exists) record = this.load(id);
			else {
				if (
					!this.options.acceptIncoming ||
					message.type !== M.TxAssetInputProof
				)
					fail(E.InvalidState, 'unknown funding session');
				const first = message as Extract<
					FundingMessage,
					{ type: typeof M.TxAssetInputProof }
				>;
				record = this.register(
					{
						peer,
						pendingChannelId: id,
						expiresAt: this.now() + this.incomingTimeout,
						assets: [
							{ assetId: first.message.assetId, amount: first.message.amount }
						],
						stxo: false,
						spender: false
					},
					false,
					true
				);
			}
			if (record.terms.peer !== hex(peer))
				fail(E.PeerMismatch, 'funding message came from a different peer');
			if (record.initiator !== (message.type === M.AssetFundingAck))
				fail(E.InvalidState, 'funding message has the wrong direction');
			if (
				['active', 'rejected'].includes(record.phase) &&
				this.isReplay(record, message)
			)
				return;
			this.checkLive(record);
			try {
				await this.apply(record, message);
				this.save(record);
			} catch (error) {
				if (
					!(error instanceof TapError && error.code === E.Conflict) &&
					!binding.includes(record.phase) &&
					!record.fundingOutputs
				) {
					record.phase = 'failed';
					record.error = error instanceof Error ? error.message : String(error);
					record.streams = [];
					this.save(record);
				}
				throw error;
			}
		});
		if (message.type !== M.AssetFundingAck) await this.flush(id);
	}
	private isReplay(record: StoredFunding, message: FundingMessage): boolean {
		switch (message.type) {
			case M.AssetFundingAck:
				return record.ack === message.message.accept;
			case M.TxAssetOutputProof:
				return record.outputMessages.includes(
					hex(encodeFundingMessage(message))
				);
			case M.AssetFundingCreated:
				return record.fundingMessage === hex(encodeFundingMessage(message));
			case M.TxAssetInputProof: {
				const input = record.inputs.find(
					(value) => value.digest === hex(message.message.proofChunk.digest)
				);
				if (!input) return false;
				const proof = decodeProof(unhex(input.proof));
				return (
					assetId(proof.asset).equals(message.message.assetId) &&
					proof.asset.amount === message.message.amount
				);
			}
		}
	}
	private async apply(
		record: StoredFunding,
		message: FundingMessage
	): Promise<void> {
		let terms = deserializeTerms(record.terms);
		switch (message.type) {
			case M.AssetFundingAck: {
				const accept = message.message.accept;
				if (record.ack !== undefined) {
					if (record.ack !== accept)
						fail(E.Conflict, 'conflicting funding acknowledgment');
					return;
				}
				if (record.phase !== 'awaiting-ack' || !record.outbox.length)
					fail(E.InvalidState, 'unexpected funding acknowledgment');
				record.ack = accept;
				record.phase = accept ? 'accepted' : 'rejected';
				if (!accept) record.error = 'peer rejected asset funding';
				return;
			}
			case M.TxAssetInputProof: {
				const input = message.message;
				const digest = hex(input.proofChunk.digest);
				const known = record.inputs.find((value) => value.digest === digest);
				if (known) {
					const proof = decodeProof(unhex(known.proof));
					if (
						!assetId(proof.asset).equals(input.assetId) ||
						proof.asset.amount !== input.amount
					)
						fail(E.AssetMismatch, 'replayed funding input changed its claims');
					return;
				}
				if (record.phase !== 'receiving' || record.outputs.length)
					fail(E.InvalidState, 'input proof arrived after funding outputs');
				if (!terms.assets.some((a) => a.assetId.equals(input.assetId))) {
					if (!record.proposalPending)
						fail(E.AssetMismatch, 'input proof is not for an agreed asset');
					// Input claims do not establish the final funded amounts or group.
					// Keep terms provisional until the complete output set is verified.
					if (!record.streams.some((value) => value.digest === digest)) {
						const ids = new Set([
							hex(input.assetId),
							...record.streams.map((value) => value.assetId),
							...record.inputs.map((value) =>
								hex(assetId(decodeProof(unhex(value.proof)).asset))
							)
						]);
						if (ids.size > 3)
							fail(
								E.LimitExceeded,
								'funding requires one to three distinct assets'
							);
					}
				}
				// Pieces begun on another connection are dropped: the peer sends
				// the whole proof again on this one, from its first piece.
				const here = this.connection(record.terms.peer);
				if (record.streams.length && record.streamsOn !== here)
					record.streams = [];
				record.streamsOn = here;
				let stream = record.streams.find((value) => value.digest === digest);
				if (!stream) {
					if (record.streams.length + record.inputs.length >= MAX_INPUTS)
						fail(E.LimitExceeded, 'too many input proof streams');
					stream = {
						digest,
						assetId: hex(input.assetId),
						amount: input.amount.toString(),
						chunks: [],
						bytes: 0
					};
					record.streams.push(stream);
				}
				if (
					stream.assetId !== hex(input.assetId) ||
					stream.amount !== input.amount.toString()
				)
					fail(E.AssetMismatch, 'input proof claims changed between chunks');
				if (
					!input.proofChunk.chunk.length ||
					stream.chunks.length >= MAX_CHUNKS ||
					stream.bytes + input.proofChunk.chunk.length > MAX_PROOF_BYTES
				)
					fail(E.LimitExceeded, 'input proof stream exceeds bounds');
				stream.chunks.push(hex(encodeProofChunk(input.proofChunk)));
				stream.bytes += input.proofChunk.chunk.length;
				if (!input.proofChunk.last) return;
				const proof = assembleProofChunks(
					stream.chunks.map((value) => decodeProofChunk(unhex(value))),
					{ maxChunks: MAX_CHUNKS, maxBytes: MAX_PROOF_BYTES }
				);
				if (
					!assetId(proof.asset).equals(input.assetId) ||
					proof.asset.amount !== input.amount
				)
					fail(
						E.AssetMismatch,
						'input proof differs from its declared asset or amount'
					);
				if (
					record.inputs.some(
						(value) =>
							fundingInputKey(decodeProof(unhex(value.proof))) ===
							fundingInputKey(proof)
					)
				)
					fail(E.Conflict, 'same funding input supplied with different proof');
				const verified = await verifyFundingInput(
					proof,
					this.options.verification,
					undefined,
					this.storedGroupProvenance(record)
				);
				record.inputs.push(this.storedInput(verified));
				record.streams = record.streams.filter((value) => value !== stream);
				return;
			}
			case M.TxAssetOutputProof: {
				const wire = hex(encodeFundingMessage(message));
				if (record.outputMessages.includes(wire)) {
					if (message.message.last && record.phase !== 'receiving')
						this.enqueue(
							record,
							{
								type: M.AssetFundingAck,
								message: {
									pendingChannelId: terms.pendingChannelId,
									accept: true
								}
							},
							true
						);
					return;
				}
				if (
					record.phase !== 'receiving' ||
					record.streams.length ||
					!record.inputs.length
				)
					fail(
						E.InvalidState,
						'output proof arrived before complete input proofs'
					);
				if (
					record.outputs.length >=
					(record.proposalPending ? 3 : terms.assets.length)
				)
					fail(E.LimitExceeded, 'too many funding outputs');
				record.outputs.push(hex(encodeAsset(message.message.asset)));
				record.outputMessages.push(wire);
				if (!message.message.last) {
					if (
						record.outputs.length ===
						(record.proposalPending ? 3 : terms.assets.length)
					)
						fail(E.InvalidState, 'last funding output was not marked final');
					return;
				}
				if (record.proposalPending) {
					const outputs = record.outputs.map((a) => decodeAsset(unhex(a)));
					const inputProofs = record.inputs.map((input) =>
						decodeProof(unhex(input.proof))
					);
					terms = {
						...terms,
						assets: outputs.map((a) => ({
							assetId: assetId(a),
							amount: a.amount
						})),
						groupKey:
							outputs.length > 1 ? outputs[0].groupKey?.groupPubKey : undefined
					};
					serializeTerms(terms);
					await verifyFundingOutputs(
						terms,
						outputs,
						inputProofs,
						this.options.verification
					);
					if (!this.options.acceptIncoming)
						fail(
							E.InvalidState,
							'incoming funding policy is unavailable after restart'
						);
					const decision = await this.options.acceptIncoming!({
						peer: Buffer.from(terms.peer),
						pendingChannelId: Buffer.from(terms.pendingChannelId),
						expiresAt: terms.expiresAt,
						assets: terms.assets.map((a) => ({
							...a,
							assetId: Buffer.from(a.assetId)
						})),
						inputProofs,
						outputs,
						groupKey: terms.groupKey && Buffer.from(terms.groupKey)
					});
					this.checkLive(record);
					if (decision === false) {
						record.phase = 'rejected';
						record.error = 'incoming funding policy rejected the proposal';
						record.proposalPending = false;
						this.enqueue(record, {
							type: M.AssetFundingAck,
							message: {
								pendingChannelId: terms.pendingChannelId,
								accept: false
							}
						});
						return;
					}
					if (!decision || typeof decision !== 'object')
						fail(E.InvalidState, 'invalid incoming funding policy decision');
					terms = {
						...terms,
						stxo: decision.stxo,
						spender: decision.spender,
						decimalDisplay: decision.decimalDisplay,
						groupKey: decision.groupKey ?? terms.groupKey
					};
					record.terms = serializeTerms(terms);
					record.proposalPending = false;
				}
				const commitment = await verifyFundingOutputs(
					terms,
					record.outputs.map((a) => decodeAsset(unhex(a))),
					record.inputs.map((input) => decodeProof(unhex(input.proof))),
					this.options.verification
				);
				record.fundingRoot = hex(commitment.tapscriptRoot());
				record.phase = 'accepted';
				this.enqueue(record, {
					type: M.AssetFundingAck,
					message: { pendingChannelId: terms.pendingChannelId, accept: true }
				});
				return;
			}
			case M.AssetFundingCreated: {
				const wire = hex(encodeFundingMessage(message));
				if (record.fundingMessage === wire) return;
				if (record.phase !== 'negotiated' || !record.negotiation)
					fail(
						E.InvalidState,
						'funding proofs arrived before native channel negotiation'
					);
				// Nothing is committed yet. A funder shows its transaction without
				// witnesses here, as tapd does, which builds these proofs over
				// the unsigned transaction.
				for (const output of message.message.fundingOutputs) {
					if (output.proof.anchorTx.txIn.some((input) => input.witness.length))
						fail(
							E.InvalidProof,
							'funding proofs carry transaction witnesses before any commitment'
						);
					requireWitnessInputs(output.proof.anchorTx, E.InvalidProof);
				}
				await this.validateSuffixes(record, message.message.fundingOutputs);
				record.fundingOutputs = hex(
					encodeAssetOutputList(message.message.fundingOutputs)
				);
				record.fundingMessage = wire;
				record.phase = 'funding-created';
				return;
			}
		}
	}
	async markNegotiated(
		id: Buffer,
		negotiation: FundingNegotiation
	): Promise<void> {
		const stored = {
			fundingInternalKey: hex(
				parseCompressedPubKey(negotiation.fundingInternalKey)
			),
			fundingScript: hex(negotiation.fundingScript),
			channelData: hex(negotiation.channelData)
		};
		if (
			negotiation.fundingScript.length !== 34 ||
			negotiation.fundingScript[0] !== 0x51 ||
			negotiation.fundingScript[1] !== 0x20 ||
			!negotiation.channelData.length
		)
			fail(E.InvalidState, 'invalid native funding negotiation');
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.phase !== 'active') this.checkLive(record);
			if (record.negotiation) {
				if (JSON.stringify(record.negotiation) !== JSON.stringify(stored))
					fail(E.Conflict, 'native negotiation changed');
				return;
			}
			if (record.phase !== 'accepted')
				fail(E.InvalidState, 'funding assets have not been accepted');
			record.negotiation = stored;
			record.phase = 'negotiated';
			this.save(record);
		});
	}
	private async validateSuffixes(
		record: StoredFunding,
		outputs: readonly AssetOutput[],
		confirmed = false,
		chain?: ReorgChain
	): Promise<void> {
		if (!record.negotiation)
			fail(E.InvalidState, 'native funding negotiation is missing');
		await verifyFundingSuffixes(
			deserializeTerms(record.terms),
			record.outputs.map((a) => decodeAsset(unhex(a))),
			await this.verifiedInputs(record, confirmed ? chain : undefined),
			outputs,
			decodeNegotiation(record.negotiation!),
			this.options.verification,
			confirmed
		);
	}
	/**
	 * Sends the funding proofs to the peer and keeps the signed transaction.
	 * The proofs must carry the transaction without its witnesses: the peer
	 * has signed no commitment yet, and a transaction it could publish would
	 * put the assets and the funding amount in an output nothing can spend
	 * back. The signed transaction leaves through `broadcast` only.
	 */
	async sendFundingCreated(
		id: Buffer,
		funding: { outputs: readonly AssetOutput[]; signedAnchor: MsgTx }
	): Promise<void> {
		await this.exclusive(async () => {
			const record = this.load(id);
			if (record.initiator && record.signedAnchor && record.fundingOutputs) {
				if (
					record.signedAnchor !== hex(encodeTx(funding.signedAnchor)) ||
					record.fundingOutputs !== hex(encodeAssetOutputList(funding.outputs))
				)
					fail(E.Conflict, 'persisted funding offer changed');
				return;
			}
			this.checkLive(record);
			if (!record.initiator || record.phase !== 'negotiated')
				fail(E.InvalidState, 'cannot send funding proofs in this phase');
			const outputs = decodeAssetOutputList(
				encodeAssetOutputList(funding.outputs)
			);
			const signedAnchor = decodeTx(encodeTx(funding.signedAnchor));
			await this.validateSuffixes(record, outputs);
			if (
				!encodeTx(signedAnchor, false).equals(
					encodeTx(outputs[0].proof.anchorTx, false)
				)
			)
				fail(
					E.Conflict,
					'signed Bitcoin transaction differs from funding proofs'
				);
			if (
				!signedAnchor.txIn.length ||
				signedAnchor.txIn.some((input) => !input.witness.length)
			)
				fail(E.InvalidState, 'funding transaction is not signed');
			requireWitnessInputs(signedAnchor, E.InvalidState);
			if (
				outputs.some((output) =>
					output.proof.anchorTx.txIn.some((input) => input.witness.length)
				)
			)
				fail(
					E.InvalidState,
					'funding proofs must not carry the witnesses of the funding transaction'
				);
			record.signedAnchor = hex(encodeTx(signedAnchor));
			record.fundingOutputs = hex(encodeAssetOutputList(outputs));
			record.phase = 'funding-created';
			this.enqueue(record, {
				type: M.AssetFundingCreated,
				message: { pendingChannelId: id, fundingOutputs: outputs }
			});
			this.save(record);
		});
		await this.flush(id);
	}
	/** Called only after the native host cryptographically verifies peer commitments. */
	async markPeerCommitted(
		id: Buffer,
		evidence: { anchorTxId: Buffer; commitmentState: Buffer }
	): Promise<void> {
		const anchorTxId = Buffer.from(
			expectLength(evidence.anchorTxId, 32, 'funding transaction ID')
		);
		const commitmentState = hex(evidence.commitmentState);
		if (!evidence.commitmentState.length)
			fail(E.InvalidState, 'recoverable native commitment state is required');
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.givenUp)
				fail(
					E.InvalidState,
					'the funding was given up and its inputs released'
				);
			if (!record.fundingOutputs)
				fail(E.InvalidState, 'funding suffixes have not been validated');
			const anchor = decodeAssetOutputList(unhex(record.fundingOutputs!))[0]
				.proof.anchorTx;
			if (!txid(anchor).equals(anchorTxId))
				fail(
					E.Conflict,
					'peer commitment references a different funding transaction'
				);
			if (record.commitmentState) {
				if (record.commitmentState !== commitmentState)
					fail(E.Conflict, 'initial native commitment state changed');
				return;
			}
			if (record.phase !== 'funding-created' && record.phase !== 'failed')
				fail(E.InvalidState, 'unexpected peer commitment');
			record.commitmentState = commitmentState;
			record.phase = 'committed';
			record.error = undefined;
			this.save(record);
		});
	}
	/** Persist the publish intent first. A retry always uses the same signed bytes. */
	async broadcast(
		id: Buffer,
		publish: (transaction: MsgTx) => Promise<void>
	): Promise<void> {
		const transaction = await this.exclusive(() => {
			const record = this.load(id);
			if (
				!record.initiator ||
				record.givenUp ||
				!record.signedAnchor ||
				!record.commitmentState ||
				!['committed', 'broadcasting', 'broadcast'].includes(record.phase)
			)
				fail(
					E.InvalidState,
					'funding cannot broadcast before peer commitment persistence'
				);
			if (
				!record.fundingOutputs ||
				!encodeTx(decodeTx(unhex(record.signedAnchor!)), false).equals(
					encodeTx(
						decodeAssetOutputList(unhex(record.fundingOutputs))[0].proof
							.anchorTx,
						false
					)
				)
			)
				fail(
					E.Storage,
					'stored signed transaction does not match funding proofs'
				);
			record.phase = 'broadcasting';
			this.save(record);
			return decodeTx(unhex(record.signedAnchor!));
		});
		await publish(transaction);
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.phase === 'broadcasting') {
				record.phase = 'broadcast';
				this.save(record);
			}
		});
	}
	/**
	 * Takes the funding outputs' proofs as the confirmed transaction anchors
	 * them, checked against the verified inputs, and makes the flow active.
	 * With `chain`, an input whose proof names a block that left the best
	 * chain, as after a reorg the input's history went through, is moved to
	 * the block that holds its anchor transaction now and stored so with the
	 * flow (`verifyConfirmedFundingInput`). Without it, such an input fails
	 * the confirmation.
	 */
	async confirm(
		id: Buffer,
		confirmedOutputs: readonly AssetOutput[],
		chain?: ReorgChain
	): Promise<void> {
		confirmedOutputs = decodeAssetOutputList(
			encodeAssetOutputList(confirmedOutputs)
		);
		await this.exclusive(async () => {
			const record = this.load(id);
			if (
				!binding.includes(record.phase) ||
				!record.fundingOutputs ||
				!record.commitmentState
			)
				fail(E.InvalidState, 'channel commitments are not durable');
			const previous = decodeAssetOutputList(unhex(record.fundingOutputs!));
			if (
				!confirmedOutputs.length ||
				!txid(previous[0].proof.anchorTx).equals(
					txid(confirmedOutputs[0].proof.anchorTx)
				)
			)
				fail(E.Conflict, 'confirmation is for another funding transaction');
			if (record.phase === 'active') {
				record.phase = 'committed';
				this.save(record);
			}
			await this.validateSuffixes(record, confirmedOutputs, true, chain);
			record.fundingOutputs = hex(encodeAssetOutputList(confirmedOutputs));
			record.phase = 'active';
			this.save(record);
		});
	}
	/** Disable an active session before checking its persisted confirmation again. */
	async recheckConfirmation(id: Buffer, chain?: ReorgChain): Promise<void> {
		const record = this.load(id);
		if (record.phase !== 'active' || !record.fundingOutputs)
			fail(E.InvalidState, 'funding is not confirmed');
		await this.confirm(
			id,
			decodeAssetOutputList(unhex(record.fundingOutputs!)),
			chain
		);
	}
	channelData(id: Buffer): Buffer {
		const record = this.load(id);
		if (!record.fundingOutputs)
			return fail(E.InvalidState, 'funding proofs are not available');
		return encodeOpenChannel({
			fundedAssets: decodeAssetOutputList(unhex(record.fundingOutputs)),
			decimalDisplay: record.terms.decimalDisplay,
			groupKey: record.terms.groupKey ? unhex(record.terms.groupKey) : undefined
		});
	}
	/**
	 * Whether the peer's commitment is on record for the flow. From then on
	 * the funding transaction may be published, and the flow is not given up.
	 */
	committed(id: Buffer): boolean {
		const record = this.load(id);
		return !!record.commitmentState || binding.includes(record.phase);
	}
	/**
	 * Ends a flow for good, in any phase before the peer's commitment is on
	 * record, whatever was signed locally. Refused afterwards. The caller
	 * releases what the flow reserved: nothing of the funding transaction
	 * has left with a witness, so nobody else can publish it, and the host
	 * must see that its own engine no longer can. A commitment arriving
	 * later is refused. Nothing is sent to the peer.
	 */
	async giveUp(id: Buffer, reason: string): Promise<void> {
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.givenUp) return;
			if (record.commitmentState || binding.includes(record.phase))
				fail(
					E.InvalidState,
					'the peer committed to this funding: it can no longer be given up'
				);
			record.givenUp = true;
			if (record.phase !== 'rejected' && record.phase !== 'failed') {
				record.phase = 'failed';
				record.error = reason;
			}
			record.streams = [];
			record.outbox = [];
			this.save(record);
		});
	}
	/**
	 * Ends a flow the peer began whose funding never confirmed, in any
	 * phase short of `active`, also once commitments are on record. For the
	 * host to call when its node no longer holds the channel, or holds it
	 * as failed, and the funding transaction is in neither the mempool nor
	 * the chain: this side put nothing into the funding, so nothing of its
	 * own is left behind, and the flow no longer counts against the peer.
	 * Refused for a flow this side began, which has inputs to see back, and
	 * for one that confirmed. Nothing is sent to the peer.
	 */
	async endUnfunded(id: Buffer, reason: string): Promise<void> {
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.initiator)
				fail(
					E.InvalidState,
					'a funding this side began is not ended as unfunded'
				);
			if (record.phase === 'active')
				fail(E.InvalidState, 'the funding confirmed: its flow is not ended');
			if (record.givenUp) return;
			record.givenUp = true;
			if (record.phase !== 'rejected' && record.phase !== 'failed') {
				record.phase = 'failed';
				record.error = reason;
			}
			record.streams = [];
			record.outbox = [];
			this.save(record);
		});
	}
	/** Permanently stop an accepted proposal before funding negotiation or signing. */
	async failNegotiation(id: Buffer, reason: string): Promise<void> {
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.phase === 'failed') return;
			if (
				record.phase !== 'accepted' ||
				record.signedAnchor ||
				record.commitmentState
			)
				fail(
					E.InvalidState,
					'cannot reject funding after negotiation or signing'
				);
			record.phase = 'failed';
			record.error = reason;
			record.streams = [];
			record.outbox = [];
			this.save(record);
		});
	}
	/**
	 * Ends a flow whose funding transaction can never confirm, in whatever
	 * phase it is short of active. This controller cannot see the chain, so
	 * the caller holds the proof: `FundingWallet.abandon` checks one and then
	 * calls this. Nothing is sent to the peer.
	 */
	async abandon(id: Buffer, reason: string): Promise<void> {
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.phase === 'failed') return;
			if (record.phase === 'active')
				fail(E.InvalidState, 'cannot abandon a funding that confirmed');
			record.phase = 'failed';
			record.error = reason;
			record.streams = [];
			record.outbox = [];
			this.save(record);
		});
	}
	async reject(id: Buffer, reason: string): Promise<void> {
		await this.exclusive(() => {
			const record = this.load(id);
			if (record.phase === 'rejected') return;
			if (!['receiving', 'awaiting-ack'].includes(record.phase))
				fail(
					E.InvalidState,
					'cannot send another decision after funding acceptance'
				);
			if (!record.initiator)
				this.enqueue(record, {
					type: M.AssetFundingAck,
					message: { pendingChannelId: id, accept: false }
				});
			record.phase = 'rejected';
			record.error = reason;
			record.streams = [];
			this.save(record);
		});
		await this.flush(id);
	}
	/** The connection with a peer as this controller names it. */
	private connection(peerHex: string): string {
		return `${this.instance}:${this.connections.get(peerHex) ?? 0}`;
	}
	/**
	 * The peer has a new connection: what was sent to it went out on another
	 * one, and the next resume(peer) sends it again.
	 */
	connected(peer: Buffer): void {
		const peerHex = hex(parseCompressedPubKey(peer));
		this.connections.set(peerHex, (this.connections.get(peerHex) ?? 0) + 1);
	}
	async flush(id: Buffer): Promise<void> {
		const key = idHex(id);
		const prior = this.flushing.get(key);
		if (prior) return prior;
		const operation = (async (): Promise<void> => {
			for (;;) {
				const record = this.load(id);
				if (
					record.phase === 'failed' ||
					record.phase === 'active' ||
					(record.phase === 'rejected' && record.initiator)
				)
					return;
				const next = record.outbox.find((wire) => !wire.sent);
				if (!next) return;
				const on = this.connection(record.terms.peer);
				await this.options.transport.send({
					peer: unhex(record.terms.peer),
					type: next.type,
					payload: unhex(next.payload)
				});
				await this.exclusive(() => {
					const current = this.load(id);
					const sent = current.outbox.find(
						(wire) => wire.type === next.type && wire.payload === next.payload
					);
					if (sent && !sent.sent) {
						sent.sent = true;
						sent.on = on;
						this.save(current);
					}
				});
			}
		})();
		this.flushing.set(key, operation);
		try {
			await operation;
		} finally {
			this.flushing.delete(key);
		}
	}
	/**
	 * Invoke on each look, and on a new connection of the peer after
	 * connected(peer). A flow with this peer that ran out before anything
	 * bound it is ended. What this side owes the peer goes out again only when
	 * it went out on another connection (an earlier one, or before this
	 * controller started): tapd takes a second copy of a funding message on
	 * one connection as an error, and fails the funding with it. Streams of
	 * proof pieces the peer began on another connection are dropped, since it
	 * sends them again from the first piece. A flow the peer committed to is
	 * owed nothing more: its messages are dropped, not sent again.
	 */
	async resume(peer: Buffer): Promise<void> {
		const peerHex = hex(parseCompressedPubKey(peer));
		const here = this.connection(peerHex);
		const ids = await this.exclusive(() => {
			const rows = this.options.store.transaction((tx) =>
				tx.keys(PREFIX).map((key) => this.parse(tx.get(key)!))
			);
			const pendingIds: Buffer[] = [];
			for (const record of rows) {
				const replayRejection =
					record.phase === 'rejected' && !record.initiator;
				if (
					record.terms.peer !== peerHex ||
					(terminal.includes(record.phase) && !replayRejection)
				)
					continue;
				if (
					!binding.includes(record.phase) &&
					!record.fundingOutputs &&
					!replayRejection &&
					this.now() >= BigInt(record.terms.expiresAt)
				) {
					record.phase = 'failed';
					record.error = 'funding session expired';
					record.streams = [];
					this.save(record);
					continue;
				}
				if (binding.includes(record.phase)) {
					if (record.outbox.length || record.streams.length) {
						record.outbox = [];
						record.streams = [];
						this.save(record);
					}
					continue;
				}
				let changed = false;
				if (record.streams.length && record.streamsOn !== here) {
					record.streams = [];
					changed = true;
				}
				for (const wire of record.outbox)
					if (wire.sent && wire.on !== here) {
						wire.sent = false;
						changed = true;
					}
				if (changed) this.save(record);
				pendingIds.push(unhex(record.terms.pendingChannelId));
			}
			return pendingIds;
		});
		for (const id of ids) await this.flush(id);
	}
}
