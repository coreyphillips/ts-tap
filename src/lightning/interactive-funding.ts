import { verifyFundingGroups } from './funding-verify';
import { sha256 as sha } from '../encoding/hash';
import * as asset from '../asset';
import * as proof from '../proof';
import * as tapsend from '../tapsend';
import * as tappsbt from '../tappsbt';
import {
	channelFundingScriptKey,
	channelFundingSpendWitness
} from '../tapchannel/scripts';
import {
	anchorInteractiveAssetFunding,
	completeInteractiveAssetFunding,
	prepareInteractiveAssetFunding,
	validateInteractiveAssetTerms,
	verifyInteractiveAssetContribution,
	type InteractiveAssetAnchoringOptions,
	type InteractiveAssetAnchoringResult
} from './interactive-funding-plan';
import type {
	InteractiveAssetContribution as Contribution,
	InteractiveAssetFundingRequest as Request,
	InteractiveAssetFundingOptions as Options,
	InteractiveAssetFundingSnapshot as Snapshot,
	InteractiveAssetFundingPlan as Plan
} from './interactive-funding-types';
import type { PeerMessage } from './rfq-client';

/** Native extension, negotiated separately from tapd's channel messages. */
export const INTERACTIVE_ASSET_FUNDING_MESSAGE = 42031;
const PREFIX = 'interactive-asset-funding/v1/';
const MAX_MESSAGE = 16 * 1024 * 1024,
	CHUNK = 60000,
	HEADER = 73;
type Witnesses = { packet: number; input: number; witness: Buffer[] }[];
interface Flow {
	version: 1;
	revision: number;
	request: Request;
	role: 'initiator' | 'responder';
	phase: Snapshot['phase'];
	remote?: Contribution;
	localWitnesses?: Witnesses;
	remoteWitnesses?: Witnesses;
	readyHash?: Buffer;
	peerReadyHash?: Buffer;
	prepared?: boolean;
	transaction?: proof.MsgTx;
	anchoring?: InteractiveAssetAnchoringOptions;
	confirmed?: proof.AnchorBlock;
	confirmedInputs?: Buffer[];
	groupProofs?: Buffer[];
	attempts?: {
		transaction: proof.MsgTx;
		anchoring: InteractiveAssetAnchoringOptions;
		signed: boolean;
	}[];
}
interface Wire {
	kind: 'offer' | 'contribution' | 'witnesses' | 'ready' | 'cancel';
	sessionId: Buffer;
	request?: Request;
	contribution?: Contribution;
	witnesses?: Witnesses;
	readyHash?: Buffer;
}
const id = (b: Buffer): string => {
	if (!Buffer.isBuffer(b) || b.length !== 32)
		throw new Error('Invalid interactive asset session ID');
	return b.toString('hex');
};

// Proof codecs preserve MSSMT nodes and hash chains; generic JSON never carries them.
function publicContribution(c: Contribution): Contribution {
	return {
		owner: c.owner,
		inputs: c.inputs.map((i) => ({
			input: {
				proof: i.input.proof,
				scriptKey: i.input.scriptKey,
				...(i.input.anchorKey ? { anchorKey: i.input.anchorKey } : {})
			},
			provenance: i.provenance
		})),
		assets: c.assets,
		...(c.pruned ? { pruned: c.pruned } : {}),
		changeScriptKey: c.changeScriptKey,
		changeAnchorKey: c.changeAnchorKey,
		...(c.changeBitcoinValue !== undefined
			? { changeBitcoinValue: c.changeBitcoinValue }
			: {}),
		...(c.withdrawals ? { withdrawals: c.withdrawals } : {})
	};
}
function pack(value: unknown): unknown {
	if (Buffer.isBuffer(value)) return { $buffer: value.toString('hex') };
	if (typeof value === 'bigint') return { $bigint: value.toString() };
	if (Array.isArray(value)) return value.map(pack);
	if (value && typeof value === 'object') {
		const v = value as Record<string, unknown>;
		if ('provenance' in v && 'proof' in v && !Buffer.isBuffer(v.provenance)) {
			const item = value as { proof: proof.Proof; provenance: proof.File };
			return {
				$pruned: pack({
					proof: proof.encodeProof(item.proof),
					provenance: proof.encodeFile(item.provenance)
				})
			};
		}
		if ('provenance' in v && 'input' in v && !Buffer.isBuffer(v.provenance)) {
			const item = value as Contribution['inputs'][number];
			return {
				$coin: pack({
					input: { ...item.input, proof: proof.encodeProof(item.input.proof) },
					provenance: proof.encodeFile(item.provenance)
				})
			};
		}
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(v).sort()) {
			if (['__proto__', 'constructor', 'prototype'].includes(key))
				throw new Error('Unsafe interactive asset key');
			if (v[key] !== undefined) result[key] = pack(v[key]);
		}
		return result;
	}
	if (
		typeof value === 'function' ||
		typeof value === 'symbol' ||
		(typeof value === 'number' && !Number.isSafeInteger(value))
	)
		throw new Error('Invalid interactive asset value');
	return value;
}
function unpack(value: unknown, depth = 0): unknown {
	if (depth > 64) throw new Error('Interactive asset message nesting exceeded');
	if (Array.isArray(value)) return value.map((v) => unpack(v, depth + 1));
	if (value && typeof value === 'object') {
		const v = value as Record<string, unknown>,
			keys = Object.keys(v);
		if (keys.length === 1 && '$buffer' in v) {
			if (
				typeof v.$buffer !== 'string' ||
				v.$buffer.length % 2 ||
				!/^[0-9a-f]*$/.test(v.$buffer)
			)
				throw new Error('Invalid interactive bytes');
			return Buffer.from(v.$buffer, 'hex');
		}
		if (keys.length === 1 && '$bigint' in v) {
			if (
				typeof v.$bigint !== 'string' ||
				!/^-?(0|[1-9][0-9]{0,29})$/.test(v.$bigint)
			)
				throw new Error('Invalid interactive integer');
			return BigInt(v.$bigint);
		}
		if (keys.length === 1 && '$coin' in v) {
			const c = unpack(v.$coin, depth + 1) as {
				input: Omit<Contribution['inputs'][number]['input'], 'proof'> & {
					proof: Buffer;
				};
				provenance: Buffer;
			};
			return {
				input: { ...c.input, proof: proof.decodeProof(c.input.proof) },
				provenance: proof.decodeFile(c.provenance)
			};
		}
		if (keys.length === 1 && '$pruned' in v) {
			const p = unpack(v.$pruned, depth + 1) as {
				proof: Buffer;
				provenance: Buffer;
			};
			return {
				proof: proof.decodeProof(p.proof),
				provenance: proof.decodeFile(p.provenance)
			};
		}
		const result: Record<string, unknown> = {};
		for (const k of keys) {
			if (['__proto__', 'constructor', 'prototype'].includes(k))
				throw new Error('Unsafe interactive asset key');
			result[k] = unpack(v[k], depth + 1);
		}
		return result;
	}
	return value;
}
const encode = (value: unknown): Buffer =>
	Buffer.from(JSON.stringify(pack(value)));
const decode = <T>(bytes: Buffer): T => {
	const value = unpack(JSON.parse(bytes.toString('utf8'))) as T;
	if (!encode(value).equals(bytes))
		throw new Error('Noncanonical interactive asset message');
	return value;
};
const same = (a: unknown, b: unknown): boolean => encode(a).equals(encode(b));
const clone = <T>(v: T): T => decode<T>(encode(v));

/** Canonical public persistence format; full chain validation happens in begin/receive. */
export function encodeInteractiveAssetFundingRequest(request: Request): Buffer {
	validateInteractiveAssetTerms(request.terms);
	if (
		request.contribution.owner !== 'initiator' ||
		(request.terms.kind === 'splice'
			? request.shared?.owner !== 'shared'
			: request.shared !== undefined)
	)
		throw new Error('Invalid interactive asset request participants');
	const bytes = encode({
		terms: request.terms,
		contribution: publicContribution(request.contribution),
		...(request.shared ? { shared: publicContribution(request.shared) } : {})
	});
	if (bytes.length > MAX_MESSAGE)
		throw new Error('Interactive asset request exceeds message bound');
	return bytes;
}
export function decodeInteractiveAssetFundingRequest(bytes: Buffer): Request {
	if (!Buffer.isBuffer(bytes) || bytes.length > MAX_MESSAGE)
		throw new Error('Invalid interactive asset request size');
	const request = decode<Request>(bytes);
	if (!encodeInteractiveAssetFundingRequest(request).equals(bytes))
		throw new Error('Noncanonical interactive asset request');
	return request;
}

/** Peer-bound, persist-before-send coordination for native interactive funding. */
export class InteractiveAssetFundingCoordinator {
	private unsubscribe?: () => void;
	private timer?: ReturnType<typeof setInterval>;
	private readonly locks = new Map<string, Promise<unknown>>();
	private generation = 0;
	private readonly receiving = new Map<
		string,
		{ peer: string; total: number }
	>();
	private readonly streams = new Map<
		string,
		{
			peer: string;
			total: number;
			parts: Buffer[];
			length: number;
			expires: number;
			hash: Buffer;
			sessionId: Buffer;
		}
	>();
	private readonly now: () => bigint;
	constructor(private readonly options: Options) {
		this.now = options.now ?? (() => BigInt(Math.floor(Date.now() / 1000)));
	}
	private read(sessionId: Buffer): Flow | undefined {
		const raw = this.options.store.transaction((tx) =>
			tx.get(PREFIX + id(sessionId))
		);
		return raw ? decode<Flow>(Buffer.from(raw, 'base64')) : undefined;
	}
	private load(sessionId: Buffer): Flow {
		const flow = this.read(sessionId);
		if (!flow) throw new Error('Unknown interactive asset session');
		return flow;
	}
	private write(flow: Flow): void {
		const raw = encode(flow);
		if (raw.length > MAX_MESSAGE * 4)
			throw new Error('Interactive asset flow exceeds storage bound');
		this.options.store.transaction((tx) => {
			const key = PREFIX + id(flow.request.terms.sessionId);
			const previous = tx.get(key);
			const revision = previous
				? decode<Flow>(Buffer.from(previous, 'base64')).revision
				: 0;
			if (revision !== flow.revision)
				throw new Error('Interactive asset session changed concurrently');
			flow.revision++;
			tx.put(key, encode(flow).toString('base64'));
		});
	}
	private peer(flow: Flow): Buffer {
		return flow.role === 'initiator'
			? flow.request.terms.responder
			: flow.request.terms.initiator;
	}
	private async locked<T>(key: string, action: () => Promise<T>): Promise<T> {
		const previous = this.locks.get(key) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(action);
		this.locks.set(key, next);
		try {
			return await next;
		} finally {
			if (this.locks.get(key) === next) this.locks.delete(key);
		}
	}
	private active(flow: Flow): void {
		if (flow.phase === 'cancelled')
			throw new Error('Interactive asset session was cancelled');
		if (
			!['signed', 'confirmed'].includes(flow.phase) &&
			flow.request.terms.expiresAt <= this.now()
		)
			throw new Error('Interactive asset terms expired');
	}
	private validateSource(flow: Flow): void {
		if (flow.request.terms.kind === 'splice') {
			if (!this.options.validateSourceState)
				throw new Error('Splicing requires a native source-state validator');
			this.options.validateSourceState(flow.request.terms);
		}
	}
	private fresh(flow: Flow, generation = this.generation): void {
		if (generation !== this.generation)
			throw new Error('Interactive asset coordinator stopped during operation');
		this.active(flow);
		if (!['signed', 'confirmed'].includes(flow.phase))
			this.validateSource(flow);
	}
	private async verifyContribution(
		terms: Request['terms'],
		contribution: Contribution,
		retained: readonly Buffer[] = []
	): Promise<Buffer[]> {
		const groups = await verifyInteractiveAssetContribution(
			terms,
			contribution,
			{
				...this.options,
				groupProofs: [
					...(this.options.groupProofs ?? []),
					...retained.map(proof.decodeFile)
				]
			}
		);
		return groups.map(proof.encodeFile);
	}
	private plan(flow: Flow): Plan {
		if (!flow.remote) throw new Error('Peer contribution is missing');
		const plan = prepareInteractiveAssetFunding(flow.request.terms, [
			flow.request.contribution,
			flow.remote,
			...(flow.request.shared ? [flow.request.shared] : [])
		]);
		plan.groupProofs = (flow.groupProofs ?? []).map(proof.decodeFile);
		if (!flow.localWitnesses || !flow.remoteWitnesses) return plan;
		const witnesses = plan.packets.map((p) =>
			p.inputs.map(() => [] as Buffer[])
		);
		for (const entry of [...flow.localWitnesses, ...flow.remoteWitnesses]) {
			if (
				!Number.isInteger(entry.packet) ||
				!Number.isInteger(entry.input) ||
				!witnesses[entry.packet]?.[entry.input] ||
				witnesses[entry.packet][entry.input].length ||
				!Array.isArray(entry.witness) ||
				!entry.witness.length ||
				entry.witness.some((b) => !Buffer.isBuffer(b) || b.length > 10000)
			)
				throw new Error('Invalid or repeated interactive asset witness');
			witnesses[entry.packet][entry.input] = entry.witness;
		}
		for (let p = 0; p < plan.packets.length; p++)
			for (let i = 0; i < plan.packets[p].inputs.length; i++)
				if (plan.inputOwners[p][i] === 'shared') {
					if (witnesses[p][i].length)
						throw new Error('Peer supplied a shared asset witness');
					const a = plan.packets[p].inputs[i].asset!;
					witnesses[p][i] = channelFundingSpendWitness(
						a.scriptKey.equals(channelFundingScriptKey())
							? undefined
							: asset.assetId(a)
					);
				}
		return completeInteractiveAssetFunding(plan, witnesses);
	}
	private readyDigest(plan: Plan): Buffer {
		return sha(
			encode({
				terms: plan.terms,
				packets: plan.packets.map(tappsbt.encodePacket),
				inputs: plan.inputs,
				outputs: plan.outputs,
				initiatorAssetBalance: plan.initiatorAssetBalance,
				responderAssetBalance: plan.responderAssetBalance
			})
		);
	}
	get(sessionId: Buffer): Snapshot {
		const f = this.load(sessionId);
		return {
			terms: f.request.terms,
			role: f.role,
			phase: f.phase,
			...(f.readyHash ? { plan: this.plan(f) } : {}),
			...(f.transaction ? { transaction: f.transaction } : {}),
			...(f.attempts
				? {
						signedTransactions: f.attempts
							.filter((a) => a.signed)
							.map((a) => a.transaction)
				  }
				: {})
		};
	}
	async begin(request: Request): Promise<Snapshot> {
		const generation = this.generation;
		return this.locked(id(request.terms.sessionId), async () => {
			validateInteractiveAssetTerms(request.terms);
			if (
				!request.terms.initiator.equals(this.options.localPeer) ||
				request.contribution.owner !== 'initiator' ||
				request.terms.expiresAt <= this.now()
			)
				throw new Error('Invalid interactive asset initiator');
			const clean = decodeInteractiveAssetFundingRequest(
				encodeInteractiveAssetFundingRequest(request)
			);
			let flow = this.read(request.terms.sessionId);
			if (flow) {
				if (!same(flow.request, clean) || flow.role !== 'initiator')
					throw new Error('Interactive asset session terms changed');
				this.active(flow);
			} else {
				flow = {
					version: 1,
					revision: 0,
					request: clean,
					role: 'initiator',
					phase: 'offered'
				};
				this.validateSource(flow);
				flow.groupProofs = await this.verifyContribution(
					clean.terms,
					clean.contribution,
					flow.groupProofs
				);
				if (clean.shared)
					flow.groupProofs = await this.verifyContribution(
						clean.terms,
						clean.shared,
						flow.groupProofs
					);
				this.fresh(flow, generation);
				this.write(flow);
				await this.options.reserve(clean.terms.sessionId, request.contribution);
			}
			this.fresh(flow, generation);
			await this.send(flow, {
				kind: 'offer',
				sessionId: flow.request.terms.sessionId,
				request: flow.request
			});
			return this.get(flow.request.terms.sessionId);
		});
	}
	private async collectLocalSignatures(flow: Flow): Promise<void> {
		const generation = this.generation;
		this.fresh(flow, generation);
		if (flow.localWitnesses) return;
		this.active(flow);
		this.validateSource(flow);
		await this.options.reserve(
			flow.request.terms.sessionId,
			flow.request.contribution
		);
		this.fresh(flow, generation);
		for (const contribution of [
			flow.request.contribution,
			flow.remote!,
			...(flow.request.shared ? [flow.request.shared] : [])
		])
			flow.groupProofs = await this.verifyContribution(
				flow.request.terms,
				contribution,
				flow.groupProofs
			);
		this.fresh(flow, generation);
		const plan = this.plan(flow),
			local: Witnesses = [];
		for (let p = 0; p < plan.packets.length; p++) {
			const indexes = plan.inputOwners[p].flatMap((owner, input) =>
				owner === flow.role ? [input] : []
			);
			for (const signed of await tapsend.signVirtualTransactionInputs(
				plan.packets[p],
				this.options.signer,
				indexes
			))
				local.push({ packet: p, input: signed.index, witness: signed.witness });
			this.fresh(flow, generation);
		}
		flow.localWitnesses = local;
		flow.phase = 'signing';
		this.write(flow);
	}
	private async finish(flow: Flow): Promise<void> {
		const generation = this.generation;
		this.fresh(flow, generation);
		if (!flow.localWitnesses || !flow.remoteWitnesses) {
			this.write(flow);
			return;
		}
		const plan = this.plan(flow);
		const digest = this.readyDigest(plan);
		if (flow.readyHash && !flow.readyHash.equals(digest))
			throw new Error('Interactive asset ready plan changed');
		if (flow.peerReadyHash && !flow.peerReadyHash.equals(digest))
			throw new Error('Peers signed different interactive asset plans');
		if (!flow.prepared) {
			this.write(flow);
			await this.options.prepare?.(plan, flow.role);
			this.fresh(flow, generation);
			flow.prepared = true;
		}
		flow.readyHash = digest;
		if (flow.peerReadyHash && flow.phase === 'signing') flow.phase = 'ready';
		this.write(flow);
	}
	private async send(flow: Flow, message: Wire): Promise<void> {
		const generation = this.generation;
		const bytes = encode(message);
		if (bytes.length > MAX_MESSAGE)
			throw new Error('Interactive asset message too large');
		const hash = sha(bytes);
		for (let offset = 0; offset < bytes.length; offset += CHUNK) {
			if (generation !== this.generation)
				throw new Error('Interactive asset coordinator stopped during send');
			const header = Buffer.alloc(HEADER);
			header[0] = 1;
			message.sessionId.copy(header, 1);
			hash.copy(header, 33);
			header.writeUInt32BE(bytes.length, 65);
			header.writeUInt32BE(offset, 69);
			await this.options.transport.send({
				peer: this.peer(flow),
				type: INTERACTIVE_ASSET_FUNDING_MESSAGE,
				payload: Buffer.concat([header, bytes.subarray(offset, offset + CHUNK)])
			});
		}
	}
	private async announce(flow: Flow): Promise<void> {
		this.fresh(flow);
		if (flow.localWitnesses && flow.remoteWitnesses && !flow.prepared)
			await this.finish(flow);
		if (flow.localWitnesses)
			await this.send(flow, {
				kind: 'witnesses',
				sessionId: flow.request.terms.sessionId,
				witnesses: flow.localWitnesses
			});
		if (flow.readyHash)
			await this.send(flow, {
				kind: 'ready',
				sessionId: flow.request.terms.sessionId,
				readyHash: flow.readyHash
			});
	}
	private async receive(peer: Buffer, message: Wire): Promise<void> {
		const generation = this.generation;
		const session = id(message.sessionId);
		await this.locked(session, async () => {
			if (generation !== this.generation)
				throw new Error('Interactive asset coordinator stopped during receive');
			let flow = this.read(message.sessionId);
			if (message.kind === 'offer') {
				const request = message.request;
				if (!request || !request.terms.sessionId.equals(message.sessionId))
					throw new Error('Invalid asset funding offer');
				validateInteractiveAssetTerms(request.terms);
				encodeInteractiveAssetFundingRequest(request);
				if (
					!request.terms.initiator.equals(peer) ||
					!request.terms.responder.equals(this.options.localPeer) ||
					request.contribution.owner !== 'initiator'
				)
					throw new Error('Asset funding offer is not peer-bound');
				if (flow) {
					const original = { ...flow.request, contribution: flow.remote };
					if (!same(original, request) || flow.role !== 'responder')
						throw new Error('Peer changed interactive asset offer');
					if (flow.phase === 'cancelled') {
						await this.send(flow, {
							kind: 'cancel',
							sessionId: message.sessionId
						});
						return;
					}
				} else {
					if (!this.options.accept || request.terms.expiresAt <= this.now())
						throw new Error(
							'Incoming interactive funding is disabled or expired'
						);
					if (request.terms.kind === 'splice') {
						if (!this.options.validateSourceState)
							throw new Error('Splice source validator is missing');
						this.options.validateSourceState(request.terms);
					}
					let groupProofs = await this.verifyContribution(
						request.terms,
						request.contribution
					);
					if (request.shared)
						groupProofs = await this.verifyContribution(
							request.terms,
							request.shared,
							groupProofs
						);
					const accepted = await this.options.accept(clone(request));
					if (accepted.owner !== 'responder')
						throw new Error('Invalid responder contribution');
					const local = clone(publicContribution(accepted));
					groupProofs = await this.verifyContribution(
						request.terms,
						local,
						groupProofs
					);
					flow = {
						version: 1,
						revision: 0,
						request: { ...request, contribution: local },
						remote: request.contribution,
						role: 'responder',
						groupProofs,
						phase: 'offered'
					};
					this.fresh(flow, generation);
					this.plan(flow);
					this.write(flow);
					await this.options.reserve(message.sessionId, accepted);
				}
				this.fresh(flow, generation);
				await this.collectLocalSignatures(flow);
				await this.send(flow, {
					kind: 'contribution',
					sessionId: message.sessionId,
					contribution: flow.request.contribution
				});
				await this.announce(flow);
				return;
			}
			if (!flow || !this.peer(flow).equals(peer))
				throw new Error('Unknown interactive asset peer');
			if (message.kind === 'cancel') {
				if (flow.phase === 'cancelled')
					await this.options.release(message.sessionId);
				else await this.cancelLocal(flow);
				return;
			}
			this.active(flow);
			if (message.kind === 'contribution') {
				if (
					flow.role !== 'initiator' ||
					!message.contribution ||
					message.contribution.owner !== 'responder'
				)
					throw new Error('Unexpected asset contribution');
				if (flow.remote && !same(flow.remote, message.contribution))
					throw new Error('Peer contribution changed');
				if (!flow.remote) {
					flow.groupProofs = await this.verifyContribution(
						flow.request.terms,
						message.contribution,
						flow.groupProofs
					);
					flow.remote = message.contribution;
					this.fresh(flow, generation);
					this.plan(flow);
					this.write(flow);
				}
				await this.collectLocalSignatures(flow);
				await this.finish(flow);
				await this.announce(flow);
				return;
			}
			if (message.kind === 'witnesses') {
				if (
					!flow.remote ||
					!Array.isArray(message.witnesses) ||
					message.witnesses.length > 256
				)
					throw new Error('Unexpected asset witnesses');
				const plan = this.plan({ ...flow, remoteWitnesses: undefined });
				const remoteOwner = flow.remote.owner;
				if (
					message.witnesses.some(
						(w) => plan.inputOwners[w.packet]?.[w.input] !== remoteOwner
					)
				)
					throw new Error('Peer attempted to sign another owner input');
				if (
					flow.remoteWitnesses &&
					!same(flow.remoteWitnesses, message.witnesses)
				)
					throw new Error('Peer changed asset witnesses');
				flow.remoteWitnesses = message.witnesses;
				await this.finish(flow);
				if (flow.readyHash)
					await this.send(flow, {
						kind: 'ready',
						sessionId: message.sessionId,
						readyHash: flow.readyHash
					});
				return;
			}
			if (message.kind === 'ready') {
				if (
					!Buffer.isBuffer(message.readyHash) ||
					message.readyHash.length !== 32 ||
					(flow.peerReadyHash && !flow.peerReadyHash.equals(message.readyHash))
				)
					throw new Error('Peer ready digest changed');
				flow.peerReadyHash = message.readyHash;
				await this.finish(flow);
				return;
			}
			throw new Error('Unknown interactive asset operation');
		});
	}
	private frame(message: PeerMessage): void {
		if (message.type !== INTERACTIVE_ASSET_FUNDING_MESSAGE) return;
		const b = message.payload;
		try {
			if (b.length <= HEADER || b.length > HEADER + CHUNK || b[0] !== 1)
				throw new Error('Invalid interactive asset frame');
			const sessionId = Buffer.from(b.subarray(1, 33)),
				hash = Buffer.from(b.subarray(33, 65)),
				total = b.readUInt32BE(65),
				offset = b.readUInt32BE(69),
				peer = message.peer.toString('hex');
			if (!total || total > MAX_MESSAGE || offset + b.length - HEADER > total)
				throw new Error('Invalid interactive asset frame bounds');
			const known = this.read(sessionId);
			if (known ? !this.peer(known).equals(message.peer) : !this.options.accept)
				throw new Error('Unauthorized interactive asset peer');
			for (const [key, stream] of this.streams)
				if (stream.expires < Date.now()) this.streams.delete(key);
			const key = `${peer}:${id(sessionId)}:${hash.toString('hex')}`;
			// A duplicate remains charged until its asynchronous validation finishes.
			if (this.receiving.has(key)) return;
			let stream = this.streams.get(key);
			if (stream && stream.total !== total)
				throw new Error('Interactive asset frame total changed');
			if (!offset) {
				const pending = [...this.receiving.values()];
				if (
					!stream &&
					(this.streams.size + this.receiving.size >= 16 ||
						pending.filter((s) => s.peer === peer).length >= 8 ||
						[...this.streams.values()].filter((s) => s.peer === peer).length >=
							2 ||
						[...this.streams.values(), ...pending].reduce(
							(n, s) => n + s.total,
							total
						) >
							64 * 1024 * 1024)
				)
					throw new Error('Interactive asset receive quota exceeded');
				stream = {
					peer,
					total,
					parts: [],
					length: 0,
					expires: Date.now() + 30000,
					hash,
					sessionId
				};
				this.streams.set(key, stream);
			}
			if (!stream || stream.total !== total || stream.length !== offset)
				throw new Error('Out-of-order interactive asset frame');
			stream.parts.push(Buffer.from(b.subarray(HEADER)));
			stream.length += b.length - HEADER;
			if (stream.length === total) {
				this.streams.delete(key);
				const raw = Buffer.concat(stream.parts);
				if (!sha(raw).equals(hash))
					throw new Error('Interactive asset message hash mismatch');
				const decoded = decode<Wire>(raw);
				if (!decoded.sessionId.equals(sessionId))
					throw new Error('Interactive asset frame session mismatch');
				this.receiving.set(key, { peer, total });
				void this.receive(Buffer.from(message.peer), decoded)
					.catch((error) => this.options.onError?.(error))
					.finally(() => this.receiving.delete(key));
			}
		} catch (error) {
			this.options.onError?.(error);
		}
	}
	start(): void {
		if (this.unsubscribe) return;
		const generation = this.generation;
		this.unsubscribe = this.options.transport.subscribe((m) => {
			if (generation === this.generation) this.frame(m);
		});
		this.timer = setInterval(() => {
			void this.resume().catch((error) => this.options.onError?.(error));
		}, 10000);
		this.timer.unref?.();
	}
	stop(): void {
		this.generation++;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.streams.clear();
	}
	async resume(peer?: Buffer): Promise<void> {
		for (const key of this.options.store.transaction((tx) => tx.keys(PREFIX))) {
			const sessionId = Buffer.from(key.slice(PREFIX.length), 'hex');
			await this.locked(id(sessionId), async () => {
				const f = this.load(sessionId);
				if (peer && !this.peer(f).equals(peer)) return;
				if (f.phase === 'cancelled') {
					await this.options.release(sessionId);
					await this.send(f, { kind: 'cancel', sessionId });
					return;
				}
				if (['signed', 'confirmed'].includes(f.phase)) return;
				if (f.request.terms.expiresAt <= this.now()) {
					await this.cancelLocal(f);
					return;
				}
				if (f.role === 'initiator')
					await this.send(f, { kind: 'offer', sessionId, request: f.request });
				else {
					await this.collectLocalSignatures(f);
					await this.send(f, {
						kind: 'contribution',
						sessionId,
						contribution: f.request.contribution
					});
				}
				await this.announce(f);
			});
		}
	}
	async waitReady(sessionId: Buffer, timeoutMs = 90000): Promise<Snapshot> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const f = this.get(sessionId);
			if (['ready', 'signed', 'confirmed'].includes(f.phase)) return f;
			if (f.phase === 'cancelled' || f.terms.expiresAt <= this.now())
				throw new Error('Interactive asset funding was cancelled or expired');
			if (Date.now() >= deadline)
				throw new Error('Interactive asset funding wait timed out');
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
	finalize(
		sessionId: Buffer,
		transaction: proof.MsgTx,
		anchoring: InteractiveAssetAnchoringOptions
	): InteractiveAssetAnchoringResult {
		const f = this.load(sessionId);
		this.active(f);
		if (!['ready', 'signed', 'confirmed'].includes(f.phase))
			throw new Error('Both peers must durably approve the asset plan');
		if (f.phase === 'ready') this.validateSource(f);
		const result = anchorInteractiveAssetFunding(
			this.plan(f),
			transaction,
			anchoring
		);
		const attempts = (f.attempts ??= []);
		if (
			!attempts.some((a) =>
				proof
					.encodeTx(a.transaction, false)
					.equals(proof.encodeTx(transaction, false))
			)
		) {
			if (attempts.length >= 32)
				throw new Error('Too many retained asset funding attempts');
			attempts.push({ transaction, anchoring, signed: false });
		}
		f.transaction = transaction;
		f.anchoring = anchoring;
		this.write(f);
		return result;
	}
	/** Synchronous native signature boundary. Reservations become irreversible here. */
	markSigned(sessionId: Buffer, transaction: proof.MsgTx): void {
		const f = this.load(sessionId);
		this.active(f);
		if (f.phase === 'ready') this.validateSource(f);
		if (
			!f.transaction ||
			!f.anchoring ||
			!['ready', 'signed', 'confirmed'].includes(f.phase) ||
			!proof
				.encodeTx(f.transaction, false)
				.equals(proof.encodeTx(transaction, false))
		)
			throw new Error(
				'Native signature does not match finalized asset funding'
			);
		if (f.phase !== 'confirmed') f.phase = 'signed';
		f.transaction = transaction;
		const attempt = f.attempts?.find((a) =>
			proof
				.encodeTx(a.transaction, false)
				.equals(proof.encodeTx(transaction, false))
		);
		if (!attempt) throw new Error('Native asset funding attempt is missing');
		attempt.transaction = transaction;
		attempt.signed = true;
		this.write(f);
	}
	async confirm(
		sessionId: Buffer,
		block: proof.AnchorBlock,
		transaction?: proof.MsgTx
	): Promise<InteractiveAssetAnchoringResult> {
		return this.locked(id(sessionId), async () => {
			const f = this.load(sessionId);
			if (
				!f.transaction ||
				!f.anchoring ||
				!['signed', 'confirmed'].includes(f.phase)
			)
				throw new Error('Asset funding was not retained for native signing');
			const winner =
				transaction ??
				(block.transactions && block.txIndex !== undefined
					? block.transactions[block.txIndex]
					: f.transaction);
			const attempt = f.attempts?.find(
				(a) =>
					a.signed &&
					proof
						.encodeTx(a.transaction, false)
						.equals(proof.encodeTx(winner, false))
			);
			if (!attempt)
				throw new Error(
					'Confirmed transaction is not a retained signed funding attempt'
				);
			const plan = this.plan(f);
			const histories =
				f.confirmedInputs?.map(proof.decodeFile) ?? plan.provenance;
			const groups = await verifyFundingGroups({
				context: this.options.verification,
				resolveGroupProof: this.options.resolveGroupProof,
				groupProofs: [
					...(this.options.groupProofs ?? []),
					...(f.groupProofs ?? []).map(proof.decodeFile)
				]
			});
			plan.groupProofs = groups.groupProofs;
			const refreshed: proof.File[] = [];
			for (const history of histories) {
				let current = history;
				try {
					await proof.verifyFile(history, groups.context);
				} catch (error) {
					if (!this.options.refreshProvenance) throw error;
					const previous = proof.decodeProof(
						history.proofs[history.proofs.length - 1].proofBytes
					);
					current = await this.options.refreshProvenance(previous);
					const latest = proof.decodeProof(
						current.proofs[current.proofs.length - 1].proofBytes
					);
					const before = proof.proofOutPoint(previous),
						after = proof.proofOutPoint(latest);
					if (
						!before.hash.equals(after.hash) ||
						before.index !== after.index ||
						!asset
							.encodeAsset(previous.asset)
							.equals(asset.encodeAsset(latest.asset))
					)
						throw new Error('Refreshed history changed the signed asset input');
					await proof.verifyFile(current, groups.context);
				}
				refreshed.push(current);
			}
			plan.provenance = refreshed;
			const result = anchorInteractiveAssetFunding(plan, winner, {
				...attempt.anchoring,
				block
			});
			for (const output of result.outputs)
				await proof.verifyFile(output.provenance, groups.context);
			f.confirmed = block;
			f.confirmedInputs = refreshed.map(proof.encodeFile);
			f.groupProofs = groups.groupProofs.map(proof.encodeFile);
			f.transaction = winner;
			f.anchoring = attempt.anchoring;
			f.phase = 'confirmed';
			this.write(f);
			return result;
		});
	}
	private async cancelLocal(f: Flow): Promise<void> {
		if (['signed', 'confirmed'].includes(f.phase))
			throw new Error('Signed asset funding requires chain recovery');
		f.phase = 'cancelled';
		this.write(f);
		await this.options.release(f.request.terms.sessionId);
	}
	async cancel(sessionId: Buffer): Promise<void> {
		await this.locked(id(sessionId), async () => {
			const f = this.load(sessionId);
			await this.cancelLocal(f);
			await this.send(f, { kind: 'cancel', sessionId });
		});
	}
}
