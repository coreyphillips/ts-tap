import { Psbt, Transaction } from 'bitcoinjs-lib';
import * as native from 'beignet/lightning';
import {
	asset,
	encoding,
	keychain,
	lightning,
	proof,
	tapchannelmsg,
	tapfreighter,
	tapgarden,
	tappsbt,
	tapsend
} from 'ts-tap';
import { BeignetPeerTransport } from './lightning';
import {
	decodeNativeAssetFunding,
	encodeNativeAssetFunding,
	NativeAssetChannelProvider
} from './lightning-channel';
import type { NativeAssetRecoveryService } from './lightning-recovery-service';

const PREFIX = 'native-interactive-funding/v1/';
const HINT_MESSAGE = 42033;
const hex = (b: Buffer): string => b.toString('hex');
const point = (hash: Buffer, index: number): string => `${hex(hash)}:${index}`;
const displayPoint = (hash: Buffer, index: number): string =>
	`${hex(Buffer.from(hash).reverse())}:${index}`;
const ownerKey = (id: Buffer): string => `interactive:${hex(id)}`;
const toTx = (tx: Transaction): proof.MsgTx => proof.decodeTx(tx.toBuffer());
type Role = 'initiator' | 'responder';
type Terms = lightning.InteractiveAssetFundingTerms;
type Plan = lightning.InteractiveAssetFundingPlan;
export interface NativeInteractiveContribution {
	assets: readonly lightning.AssetBalance[];
	/** This party's Bitcoin contribution, or signed capacity change for a splice. */
	bitcoinContribution: bigint;
	feeRate: number;
	withdrawals?: lightning.InteractiveAssetContribution['withdrawals'];
}
export interface NativeDualAssetOpen extends NativeInteractiveContribution {
	peer: Buffer;
	fundingSatoshis: bigint;
	groupKey?: Buffer;
	sessionId?: Buffer;
	expiresAt?: bigint;
	timeoutMs?: number;
}
export interface NativeAssetSplice extends NativeInteractiveContribution {
	channelId: Buffer;
	fundingSatoshis: bigint;
	sessionId?: Buffer;
	expiresAt?: bigint;
	timeoutMs?: number;
	lockAtDepth?: number;
}
export interface NativeInteractiveFundingOptions
	extends tapfreighter.FreighterConfig {
	node: native.node.LightningNode;
	store: lightning.LightningStore;
	walletSelector: lightning.FundingWallet;
	provider: NativeAssetChannelProvider;
	recovery: NativeAssetRecoveryService;
	freighter: tapfreighter.Freighter;
	accept?(
		request: lightning.InteractiveAssetFundingRequest
	): Promise<NativeInteractiveContribution | false>;
	destination(
		sessionId: Buffer,
		assets: readonly lightning.AssetBalance[]
	): Promise<tapchannelmsg.AuxShutdownMsg>;
	registerChannel(sessionId: Buffer, channelId: Buffer): void;
	noAssetAllocations?(
		transaction: proof.MsgTx
	): Promise<readonly tapsend.Allocation[]>;
	/** Confirmations required before releasing Bitcoin fee reservations. */
	finalityDepth?: number;
	now?: () => bigint;
	onError?: (error: unknown) => void;
}
interface Hint {
	script: string;
	internalKey: string;
}
interface Flow {
	version: 1;
	id: string;
	kind: 'dual' | 'splice';
	role: Role;
	peer: string;
	bitcoinContribution: string;
	feeRate: number;
	sourceChannelId?: string;
	channelId?: string;
	destination?: string;
	walletPsbt?: string;
	previousTransactions?: string[];
	changeOutputs?: { script: string; value: string }[];
	hints?: Hint[];
	remoteHints?: Hint[];
	records: tapgarden.OwnedAssetRecord[];
	lockAtDepth?: number;
	confirmed?: string;
	confirmation?: { height: number; blockHash: string };
	retired?: boolean;
	cancelled?: boolean;
	request?: string;
}

/** Canonical public source state, with node-relative fields normalized to the splice initiator. */
export function nativeAssetSpliceStateHash(
	state: native.channel.IChannelState,
	localIsInitiator: boolean
): Buffer {
	if (!state.auxiliaryState || !state.fundingTxid)
		throw new Error('Asset splice source is unavailable');
	const htlcs = [...state.htlcs.values()]
		.map((h) => {
			if (
				h.state !== native.channel.HtlcState.COMMITTED ||
				h.addRemoteCommitted === false
			)
				throw new Error('Asset splice requires a settled commitment exchange');
			const initiated =
				(h.direction === native.channel.HtlcDirection.OFFERED) ===
				localIsInitiator;
			return {
				owner: initiated ? 'initiator' : 'responder',
				id: h.id.toString(),
				amount: h.amountMsat.toString(),
				assetAmount: (h.auxiliaryAmount ?? 0n).toString(),
				hash: hex(h.paymentHash),
				expiry: h.cltvExpiry,
				records: [...(h.customRecords ?? [])]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([k, v]) => [k.toString(), hex(v)])
			};
		})
		.sort((a, b) => `${a.owner}:${a.id}`.localeCompare(`${b.owner}:${b.id}`));
	const balances = localIsInitiator
		? [
				state.localBalanceMsat,
				state.remoteBalanceMsat,
				state.auxiliaryState.localBalance,
				state.auxiliaryState.remoteBalance,
				state.localCommitmentNumber,
				state.remoteCommitmentNumber
		  ]
		: [
				state.remoteBalanceMsat,
				state.localBalanceMsat,
				state.auxiliaryState.remoteBalance,
				state.auxiliaryState.localBalance,
				state.remoteCommitmentNumber,
				state.localCommitmentNumber
		  ];
	return encoding.sha256(
		Buffer.from('native-asset-splice-source-v1'),
		Buffer.from(
			JSON.stringify({
				outpoint: point(state.fundingTxid, state.fundingOutputIndex),
				capacity: state.fundingSatoshis.toString(),
				balances: balances.map(String),
				htlcs
			})
		)
	);
}

/** Native interactive Bitcoin construction backed by a durable, jointly signed asset plan. */
export class NativeAssetInteractiveFunding {
	readonly coordinator: lightning.InteractiveAssetFundingCoordinator;
	private readonly transport: BeignetPeerTransport;
	private readonly running = new Map<string, Promise<void>>();
	private readonly unsubscribe: () => void;
	private closed = false;
	private readonly confirmations = new Map<
		string,
		Promise<ReturnType<typeof lightning.anchorInteractiveAssetFunding>>
	>();
	private readonly watchers = new Set<string>();
	private assertOpen(): void {
		if (this.closed) throw new Error('Interactive asset funding is closed');
	}
	constructor(private readonly options: NativeInteractiveFundingOptions) {
		if (
			options.finalityDepth !== undefined &&
			(!Number.isInteger(options.finalityDepth) || options.finalityDepth < 1)
		)
			throw new Error('Invalid interactive funding finality depth');
		if (
			!options.stores.commitAssetTransition ||
			!options.wallet.fundInteractiveContribution ||
			!options.wallet.signTransferInputs ||
			!options.chain.getTransaction
		)
			throw new Error(
				'Interactive asset funding requires a wallet with reserved subset signing and transaction lookup'
			);
		this.transport = new BeignetPeerTransport(options.node, [
			lightning.INTERACTIVE_ASSET_FUNDING_MESSAGE,
			HINT_MESSAGE
		]);
		this.unsubscribe = this.transport.subscribe((m) => {
			if (m.type === HINT_MESSAGE)
				try {
					this.receiveHints(m);
				} catch (error) {
					options.onError?.(error);
				}
		});
		this.coordinator = new lightning.InteractiveAssetFundingCoordinator({
			store: options.store,
			transport: this.transport,
			localPeer: Buffer.from(options.node.getNodeId(), 'hex'),
			signer: options.signer,
			verification: options.freighter.verifierContext(),
			resolveGroupProof: options.groupProofResolver
				? async (key): Promise<proof.File> =>
						proof.decodeFile(await options.groupProofResolver!(hex(key)))
				: undefined,
			isAnchorUnspent: (p, s) => options.chain.isAnchorUnspent(p, s),
			now: options.now,
			onError: options.onError,
			accept: async (request) => {
				const choice = await options.accept?.(request);
				if (!choice)
					throw new Error(
						'Incoming interactive asset funding was not accepted'
					);
				const flow = this.initialize(request.terms, 'responder', choice);
				const local =
					await options.walletSelector.selectInteractiveContribution({
						sessionId: request.terms.sessionId,
						owner: 'responder',
						assets: choice.assets,
						groupKey: request.terms.groupKey,
						withdrawals: choice.withdrawals
					});
				flow.records = local.inputs.flatMap((i) =>
					i.record ? [i.record] : []
				);
				this.save(flow);
				return local;
			},
			reserve: async (id, contribution) => {
				const flow = this.load(id);
				const records = await options.stores.assets.listAssets();
				flow.records = contribution.inputs.map((item) => {
					const p = item.input.proof,
						op = proof.proofOutPoint(p);
					const record = records.find(
						(r) =>
							r.assetId === hex(asset.assetId(p.asset)) &&
							r.scriptKey === hex(p.asset.scriptKey) &&
							r.anchorOutPoint === displayPoint(op.hash, op.index) &&
							r.asset === hex(asset.encodeAsset(p.asset))
					);
					if (!record)
						throw new Error('Owned interactive input record is missing');
					return record;
				});
				this.save(flow);
				if (
					flow.records.length &&
					!(await options.stores.assets.reserveAssets?.(
						ownerKey(id),
						flow.records
					))
				)
					throw new Error(
						'Interactive asset inputs cannot be atomically reserved'
					);
				for (const anchor of new Set(flow.records.map((r) => r.anchorOutPoint)))
					await options.wallet.protectAnchor?.(anchor);
			},
			release: async (id) => {
				const flow = this.load(id);
				if (
					flow.records.length &&
					!(await options.stores.assets.releaseAssets?.(
						ownerKey(id),
						flow.records
					))
				)
					throw new Error('Interactive asset input reservations changed');
				await options.wallet.releaseFunding?.(ownerKey(id));
			},
			validateSourceState: (terms) => this.validateSource(terms),
			prepare: (plan, role) => this.prepareWallet(plan, role),
			refreshProvenance: async (input) => {
				const op = proof.proofOutPoint(input),
					key = asset.assetId(input.asset);
				let raw = await options.stores.proofs.getProofFile(
					hex(key),
					hex(input.asset.scriptKey),
					displayPoint(op.hash, op.index)
				);
				if (!raw) {
					for (const info of options.node.listChannels()) {
						try {
							const file = options.recovery
								.fundingHistories(info.channelId)
								.find((history) => {
									const p = proof.fileLastProof(history),
										candidatePoint = proof.proofOutPoint(p);
									return (
										asset.assetId(p.asset).equals(key) &&
										p.asset.scriptKey.equals(input.asset.scriptKey) &&
										candidatePoint.hash.equals(op.hash) &&
										candidatePoint.index === op.index
									);
								});
							if (file) {
								raw = proof.encodeFile(file);
								break;
							}
						} catch {}
					}
				}
				if (!raw)
					throw new Error('Exact interactive input history is unavailable');
				return options.recovery.refreshProofHistory(proof.decodeFile(raw));
			}
		});
		options.provider.buildFunding = (context) => this.buildFunding(context);
		options.node.on('channel:txsigs-needed', this.onSignatures);
		options.node.on('channel:splice-txsigs-needed', this.onSignatures);
		this.coordinator.start();
	}
	private read(id: Buffer): Flow | undefined {
		const raw = this.options.store.transaction((tx) =>
			tx.get(PREFIX + hex(id))
		);
		if (raw === undefined) return undefined;
		const flow = JSON.parse(raw) as Flow;
		if (
			flow.version !== 1 ||
			flow.id !== hex(id) ||
			!['dual', 'splice'].includes(flow.kind) ||
			!['initiator', 'responder'].includes(flow.role)
		)
			throw new Error('Invalid interactive wallet state');
		return flow;
	}
	private load(id: Buffer): Flow {
		const flow = this.read(id);
		if (!flow) throw new Error('Interactive wallet state is missing');
		return flow;
	}
	private save(flow: Flow): void {
		this.assertOpen();
		this.options.store.transaction((tx) => {
			const previous = tx.get(PREFIX + flow.id);
			const old = previous ? (JSON.parse(previous) as Flow) : undefined;
			const remoteHints = [
				...new Map(
					[...(old?.remoteHints ?? []), ...(flow.remoteHints ?? [])].map(
						(h) => [h.script, h]
					)
				).values()
			];
			tx.put(
				PREFIX + flow.id,
				JSON.stringify({
					...old,
					...flow,
					...(remoteHints.length ? { remoteHints } : {})
				})
			);
		});
	}
	private initialize(
		terms: Terms,
		role: Role,
		choice: NativeInteractiveContribution,
		sourceChannelId?: Buffer,
		lockAtDepth?: number
	): Flow {
		if (
			!Number.isFinite(choice.feeRate) ||
			choice.feeRate <= 0 ||
			typeof choice.bitcoinContribution !== 'bigint'
		)
			throw new Error('Invalid interactive Bitcoin contribution');
		const previous = this.read(terms.sessionId),
			peer = hex(role === 'initiator' ? terms.responder : terms.initiator);
		this.assertOpen();
		if (
			terms.chainParamsHrp !== (this.options.hrp ?? 'taprt') ||
			!this.options.node.supportsNativeInteractiveFunding(peer)
		)
			throw new Error(
				'Interactive funding network or extension was not negotiated'
			);
		if (terms.kind === 'dual') {
			if (!previous) this.options.node.getAuxiliaryHtlcMode(peer);
			const features = lightning.negotiateAssetFeatures(
				this.options.node.getPeerCustomRecords(peer)
			);
			if (features.stxo !== terms.stxo || features.spender !== terms.spender)
				throw new Error(
					'Interactive asset features differ from peer negotiation'
				);
		}
		if (previous?.cancelled)
			throw new Error('Interactive asset session was cancelled');
		if (previous) {
			if (
				previous.peer !== peer ||
				previous.kind !== terms.kind ||
				previous.role !== role ||
				previous.bitcoinContribution !==
					choice.bitcoinContribution.toString() ||
				previous.feeRate !== choice.feeRate
			)
				throw new Error('Interactive wallet terms changed');
			return previous;
		}
		if (terms.kind === 'splice' && !sourceChannelId)
			sourceChannelId = this.findSource(terms).getChannelId()!;
		if (terms.kind === 'splice' && sourceChannelId) {
			for (const key of this.options.store.transaction((tx) =>
				tx.keys(PREFIX)
			)) {
				const prior = this.read(Buffer.from(key.slice(PREFIX.length), 'hex'));
				if (
					!prior ||
					prior.id === hex(terms.sessionId) ||
					prior.cancelled ||
					prior.sourceChannelId !== hex(sourceChannelId)
				)
					continue;
				let phase: string | undefined;
				try {
					phase = this.coordinator.get(Buffer.from(prior.id, 'hex')).phase;
				} catch {}
				if (!phase || !['cancelled', 'confirmed'].includes(phase))
					throw new Error(
						'Another interactive asset session owns this splice source'
					);
			}
		}
		const flow: Flow = {
			version: 1,
			id: hex(terms.sessionId),
			kind: terms.kind,
			role,
			peer,
			bitcoinContribution: choice.bitcoinContribution.toString(),
			feeRate: choice.feeRate,
			records: [],
			...(sourceChannelId ? { sourceChannelId: hex(sourceChannelId) } : {}),
			...(lockAtDepth !== undefined ? { lockAtDepth } : {})
		};
		this.save(flow);
		return flow;
	}
	private findSource(terms: Terms): native.channel.Channel {
		const p = terms.priorFundingOutpoint;
		if (!p) throw new Error('Splice source outpoint is missing');
		const channel = this.options.node
			.listChannels()
			.map((info) => this.options.node.getRawChannel(info.channelId))
			.find((c) => {
				const s = c?.getFullState();
				return (
					s?.fundingTxid?.equals(p.hash) && s.fundingOutputIndex === p.index
				);
			});
		if (!channel) throw new Error('Splice source channel is unavailable');
		return channel;
	}
	private validateSource(terms: Terms): void {
		if (terms.kind !== 'splice') return;
		const channel = this.findSource(terms);
		if (!channel.isQuiescent())
			throw new Error('Asset splice source is not quiescent');
		const state = channel.getFullState(),
			localIsInitiator = terms.initiator.equals(
				Buffer.from(this.options.node.getNodeId(), 'hex')
			);
		if (
			!nativeAssetSpliceStateHash(state, localIsInitiator).equals(
				terms.sourceStateHash!
			)
		)
			throw new Error('Asset splice source state changed');
	}
	private sendHints(flow: Flow): void {
		this.assertOpen();
		if (flow.hints)
			this.transport.send({
				peer: Buffer.from(flow.peer, 'hex'),
				type: HINT_MESSAGE,
				payload: Buffer.from(
					JSON.stringify({ version: 1, id: flow.id, hints: flow.hints })
				)
			});
	}
	private receiveHints(message: lightning.PeerMessage): void {
		if (message.payload.length > 32768)
			throw new Error('Interactive fee change hints exceed limit');
		const value = JSON.parse(message.payload.toString('utf8')) as {
			version: number;
			id: string;
			hints: Hint[];
		};
		if (
			value.version !== 1 ||
			!/^[0-9a-f]{64}$/.test(value.id) ||
			!Array.isArray(value.hints) ||
			value.hints.length > 256
		)
			throw new Error('Invalid interactive fee change hints');
		const flow = this.load(Buffer.from(value.id, 'hex'));
		if (flow.peer !== hex(message.peer))
			throw new Error('Interactive fee change hints came from another peer');
		for (const hint of value.hints) {
			if (
				!/^[0-9a-f]{68}$/.test(hint.script) ||
				!/^(02|03)[0-9a-f]{64}$/.test(hint.internalKey) ||
				!Buffer.concat([
					Buffer.from([0x51, 0x20]),
					proof
						.taprootOutputKey(
							Buffer.from(hint.internalKey, 'hex'),
							Buffer.alloc(0)
						)
						.subarray(1)
				]).equals(Buffer.from(hint.script, 'hex'))
			)
				throw new Error('Fee change hint is not a Bitcoin-only output');
		}
		const combined = new Map(
			[...(flow.remoteHints ?? []), ...value.hints].map((h) => [h.script, h])
		);
		if (combined.size > 512)
			throw new Error('Too many retained interactive fee change keys');
		flow.remoteHints = [...combined.values()];
		this.save(flow);
	}
	private async prepareWallet(plan: Plan, role: Role): Promise<void> {
		this.assertOpen();
		const flow = this.load(plan.terms.sessionId);
		if (flow.role !== role) throw new Error('Interactive wallet role changed');
		if (flow.walletPsbt) {
			this.sendHints(flow);
			return;
		}
		const assets = plan.packets.flatMap((p) =>
			p.outputs
				.filter((o) => o.anchorOutputIndex === 0 && o.asset)
				.map((o) => ({
					assetId: asset.assetId(o.asset!),
					amount: o.asset!.amount
				}))
		);
		const destination = await this.options.destination(
			plan.terms.sessionId,
			assets
		);
		this.assertOpen();
		flow.destination = hex(tapchannelmsg.encodeAuxShutdownMsg(destination));
		this.save(flow);
		const template = tapsend.prepareAnchoringTemplate(plan.packets);
		const owned = new Set(
			plan.inputs
				.filter((i) => i.owner === role)
				.map((i) => point(proof.txid(i.prevTx), i.outputIndex))
		);
		const inputs = template.inputs.filter((i) =>
			owned.has(point(i.prevOut.hash, i.prevOut.index))
		);
		const funded = await this.options.wallet.fundInteractiveContribution!({
			inputs,
			contributionSats: BigInt(flow.bitcoinContribution),
			assetOutputs: plan.outputs
				.filter((o) => o.owner === role && o.role !== 'funding')
				.map((o) => ({ value: o.value, pkScript: o.script })),
			initiator: role === 'initiator',
			splice: plan.terms.kind === 'splice',
			feeRate: flow.feeRate,
			reservationId: ownerKey(plan.terms.sessionId)
		});
		this.assertOpen();
		const psbt = Psbt.fromBase64(funded.psbt),
			previous: proof.MsgTx[] = [];
		for (const input of psbt.txInputs) {
			const known = plan.inputs.find(
				(i) =>
					proof.txid(i.prevTx).equals(input.hash) &&
					i.outputIndex === input.index
			);
			const tx =
				known?.prevTx ??
				(await this.options.chain.getTransaction!(
					hex(Buffer.from(input.hash).reverse())
				));
			this.assertOpen();
			if (!proof.txid(tx).equals(input.hash) || !tx.txOut[input.index])
				throw new Error('Wallet returned an unknown funding prevout');
			previous.push(tx);
		}
		const hintTx: proof.MsgTx = {
			version: 2,
			lockTime: 0,
			txIn: [],
			txOut: funded.changeOutputs
		};
		const hints = (await this.options.noAssetAllocations?.(hintTx)) ?? [];
		this.assertOpen();
		flow.hints = hints.flatMap((a) =>
			a.type === tapsend.AllocationType.NoAssets && a.internalKey
				? [
						{
							script: hex(hintTx.txOut[a.outputIndex].pkScript),
							internalKey: hex(a.internalKey)
						}
				  ]
				: []
		);
		for (const output of funded.changeOutputs)
			if (
				output.pkScript.length === 34 &&
				output.pkScript[0] === 0x51 &&
				!flow.hints.some((h) => h.script === hex(output.pkScript))
			)
				throw new Error('Bitcoin-only Taproot fee change key is unavailable');
		flow.walletPsbt = funded.psbt;
		flow.previousTransactions = previous.map((tx) => hex(proof.encodeTx(tx)));
		flow.changeOutputs = funded.changeOutputs.map((o) => ({
			script: hex(o.pkScript),
			value: o.value.toString()
		}));
		this.save(flow);
		this.sendHints(flow);
	}
	resolve(
		peer: string,
		id: Buffer,
		kind: 'dual' | 'splice'
	): native.channel.INativeInteractiveFundingSetup | undefined {
		const flow = this.read(id);
		if (!flow || flow.peer !== peer || flow.kind !== kind || !flow.walletPsbt)
			return undefined;
		const snapshot = this.coordinator.get(id);
		if (
			!snapshot.plan ||
			!['ready', 'signed', 'confirmed'].includes(snapshot.phase)
		)
			return undefined;
		return this.setup(flow, snapshot.plan);
	}
	private setup(
		flow: Flow,
		plan: Plan
	): native.channel.INativeInteractiveFundingSetup {
		const parity = flow.role === 'initiator' ? 0n : 1n,
			psbt = Psbt.fromBase64(flow.walletPsbt!),
			contributions: native.channel.NativeFundingContribution[] = [],
			inputs: native.channel.ISpliceWalletInput[] = [];
		psbt.txInputs.forEach((input, index) => {
			const prevTx = Buffer.from(flow.previousTransactions![index], 'hex'),
				previous = proof.decodeTx(prevTx),
				value = previous.txOut[input.index].value;
			contributions.push({
				kind: 'input',
				input: {
					serialId: 1_000_000n + BigInt(index) * 2n + parity,
					prevTxid: Buffer.from(input.hash),
					prevOutputIndex: input.index,
					sequence: Math.min(input.sequence ?? 0xfffffffd, 0xfffffffd),
					prevTx,
					prevTxVout: input.index
				}
			});
			inputs.push({
				prevTx,
				prevOutputIndex: input.index,
				value,
				sequence: Math.min(input.sequence ?? 0xfffffffd, 0xfffffffd),
				external: true,
				signWitness: () => {
					throw new Error(
						'Interactive wallet input requires the durable subset signer'
					);
				}
			});
		});
		if (flow.kind === 'splice' && flow.role === 'initiator') {
			const p = plan.terms.priorFundingOutpoint!;
			contributions.push({
				kind: 'input',
				input: {
					serialId: 999_998n,
					prevTxid: p.hash,
					prevOutputIndex: p.index,
					sequence: 0xfffffffd,
					isShared: true
				},
				sharedInputTxid: p.hash
			});
		}
		for (const output of plan.outputs) {
			if (
				output.owner !== flow.role &&
				!(output.role === 'funding' && flow.role === 'initiator')
			)
				continue;
			contributions.push({
				kind: 'output',
				output: {
					serialId: BigInt(output.anchorOutputIndex) * 2n + parity,
					amountSats: output.value,
					scriptPubkey: Buffer.from(output.script)
				},
				...(output.role === 'funding' ? { funding: true } : {})
			});
		}
		const first = Math.max(...plan.outputs.map((o) => o.anchorOutputIndex)) + 1;
		flow.changeOutputs!.forEach((output, index) =>
			contributions.push({
				kind: 'output',
				output: {
					serialId: BigInt(first + index) * 2n + parity,
					amountSats: BigInt(output.value),
					scriptPubkey: Buffer.from(output.script, 'hex')
				}
			})
		);
		return {
			plan: {
				sessionId: plan.terms.sessionId,
				kind: plan.terms.kind,
				fundingTaprootMerkleRoot: plan.fundingRoot,
				localBalance:
					flow.role === 'initiator'
						? plan.initiatorAssetBalance
						: plan.responderAssetBalance,
				remoteBalance:
					flow.role === 'initiator'
						? plan.responderAssetBalance
						: plan.initiatorAssetBalance,
				data: Buffer.from(JSON.stringify({ version: 1, sessionId: flow.id }))
			},
			contributionSats: BigInt(flow.bitcoinContribution),
			inputs,
			changeScript: Buffer.from(
				flow.changeOutputs![0]?.script ?? '0014' + '00'.repeat(20),
				'hex'
			),
			contributions,
			...(flow.lockAtDepth !== undefined
				? { lockAtDepth: flow.lockAtDepth }
				: {})
		};
	}
	private buildFunding(
		context: native.channel.IAuxiliaryFundingBuildContext
	): native.channel.IAuxiliaryFundingDescriptor {
		const flow = this.load(context.plan.sessionId),
			snapshot = this.coordinator.get(context.plan.sessionId),
			plan = snapshot.plan;
		if (!plan || !flow.destination)
			throw new Error('Interactive asset plan is not ready');
		const tx = toTx(context.transaction),
			hints = [...(flow.hints ?? []), ...(flow.remoteHints ?? [])];
		const noAssetAllocations: tapsend.Allocation[] = tx.txOut.flatMap(
			(o, index) => {
				const hint = hints.find((h) => h.script === hex(o.pkScript));
				return hint
					? [
							{
								type: tapsend.AllocationType.NoAssets,
								amount: 0n,
								outputIndex: index,
								internalKey: Buffer.from(hint.internalKey, 'hex'),
								sortTaprootKeyBytes: o.pkScript.subarray(2),
								btcAmount: o.value
							}
					  ]
					: [];
			}
		);
		const anchored = this.coordinator.finalize(context.plan.sessionId, tx, {
			fundingInternalKey: context.fundingInternalKey,
			noAssetAllocations
		});
		if (context.fundingOutputIndex !== 0)
			throw new Error(
				'Native funding output moved from its agreed asset index'
			);
		this.coordinator.markSigned(context.plan.sessionId, tx);
		flow.channelId = hex(
			context.state.channelId ?? context.state.temporaryChannelId
		);
		this.save(flow);
		this.options.registerChannel(
			context.plan.sessionId,
			Buffer.from(flow.channelId, 'hex')
		);
		void this.watch(plan.terms.sessionId);
		return {
			temporaryChannelId: context.state.temporaryChannelId,
			fundingTaprootMerkleRoot: plan.fundingRoot,
			localBalance: context.plan.localBalance,
			remoteBalance: context.plan.remoteBalance,
			channelData: encodeNativeAssetFunding({
				channel: {
					fundedAssets: anchored.fundingOutputs,
					decimalDisplay: 0,
					groupKey: plan.terms.groupKey
				},
				destination: tapchannelmsg.decodeAuxShutdownMsg(
					Buffer.from(flow.destination, 'hex')
				),
				stxo: plan.terms.stxo,
				spender: plan.terms.spender
			})
		};
	}
	private onSignatures = (event: { channelId: Buffer }): void => {
		void this.signPending(event.channelId).catch((error) => {
			if (!this.closed) this.options.onError?.(error);
		});
	};
	private async signPending(channelId: Buffer): Promise<void> {
		this.assertOpen();
		const channel = this.options.node.getRawChannel(channelId),
			state = channel?.getFullState(),
			plan = state?.interactiveFunding;
		if (!plan) return;
		const flow = this.load(plan.sessionId),
			pending =
				plan.kind === 'dual'
					? this.options.node.getPendingV2FundingTx(channelId)
					: this.options.node.getPendingSpliceTx(channelId);
		if (!pending || !pending.owedExternalInputs.length) return;
		if (!pending.prevouts || !flow.walletPsbt)
			throw new Error(
				'Complete interactive funding signing data is unavailable'
			);
		const key = pending.tx.getId(),
			existing = this.running.get(key);
		if (existing) return existing;
		const currentAttempt = (): void => {
			this.assertOpen();
			const current =
				plan.kind === 'dual'
					? this.options.node.getPendingV2FundingTx(channelId)
					: this.options.node.getPendingSpliceTx(channelId);
			if (!current || current.tx.getId() !== key)
				throw new Error(
					'Interactive funding attempt changed during wallet signing'
				);
		};
		const action = (async () => {
			currentAttempt();
			const original = Psbt.fromBase64(flow.walletPsbt!),
				psbt = new Psbt();
			psbt.setVersion(pending.tx.version);
			psbt.setLocktime(pending.tx.locktime);
			pending.tx.ins.forEach((input, index) => {
				const local = original.txInputs.findIndex(
					(i) => i.hash.equals(input.hash) && i.index === input.index
				);
				psbt.addInput({
					hash: input.hash,
					index: input.index,
					sequence: input.sequence,
					witnessUtxo: {
						script: pending.prevouts!.scripts[index],
						value: Number(pending.prevouts!.values[index])
					},
					...(local >= 0 ? original.data.inputs[local] : {})
				});
			});
			for (const output of pending.tx.outs)
				psbt.addOutput({ script: output.script, value: output.value });
			for (const unknown of original.data.globalMap.unknownKeyVals ?? [])
				psbt.addUnknownKeyValToGlobal(unknown);
			const indexes = pending.owedExternalInputs.map((i) => i.inputIndex),
				witnesses = await this.options.wallet.signTransferInputs!(
					psbt.toBase64(),
					indexes
				);
			currentAttempt();
			for (const input of pending.owedExternalInputs) {
				currentAttempt();
				const witness = witnesses.get(input.inputIndex);
				if (!witness)
					throw new Error('Wallet omitted a requested interactive witness');
				const result =
					plan.kind === 'dual'
						? this.options.node.provideV2ExternalWitness(
								channelId,
								input.prevTxid,
								input.prevOutputIndex,
								witness
						  )
						: this.options.node.provideSpliceExternalWitness(
								channelId,
								input.prevTxid,
								input.prevOutputIndex,
								witness
						  );
				if (!result.ok)
					throw new Error(
						result.error ?? 'Native interactive funding witness was rejected'
					);
			}
		})();
		this.running.set(key, action);
		try {
			await action;
		} finally {
			this.running.delete(key);
		}
	}

	private channelFor(flow: Flow): native.channel.Channel | undefined {
		if (flow.channelId) {
			const existing = this.options.node.getRawChannel(
				Buffer.from(flow.channelId, 'hex')
			);
			if (existing) return existing;
		}
		return (
			this.options.node
				.listChannels()
				.map((info) => this.options.node.getRawChannel(info.channelId))
				.find(
					(channel) =>
						channel
							?.getFullState()
							.interactiveFunding?.sessionId.equals(Buffer.from(flow.id, 'hex'))
				) ?? undefined
		);
	}
	private launch(flow: Flow, plan: Plan): Buffer {
		let channel = this.channelFor(flow);
		if (!channel) {
			if (flow.role !== 'initiator')
				throw new Error('Peer has not started native funding');
			if (this.coordinator.get(plan.terms.sessionId).phase === 'signed')
				throw new Error(
					'Signed interactive funding lost its native channel state'
				);
			const setup = this.setup(flow, plan);
			if (flow.kind === 'dual')
				channel = this.options.node.openChannelV2(flow.peer, {
					fundingSatoshis: setup.contributionSats,
					fundingFeeratePerkw: Math.ceil(flow.feeRate * 250),
					commitmentFeeratePerkw: Math.ceil(flow.feeRate * 250),
					interactiveFunding: setup
				});
			else {
				channel = this.findSource(plan.terms);
				const result = this.options.node.spliceAuxiliaryChannel(
					channel.getChannelId()!,
					setup,
					Math.ceil(flow.feeRate * 250)
				);
				if (!result.ok)
					throw new Error(result.error ?? 'Native asset splice did not start');
			}
		} else if (
			flow.kind === 'splice' &&
			!channel.getFullState().spliceInFlight &&
			!channel.getFullState().interactiveFunding
		) {
			const result = this.options.node.spliceAuxiliaryChannel(
				channel.getChannelId()!,
				this.setup(flow, plan),
				Math.ceil(flow.feeRate * 250)
			);
			if (!result.ok)
				throw new Error(result.error ?? 'Native asset splice did not start');
		}
		const channelId = channel.getChannelId() ?? channel.getTemporaryChannelId();
		flow.channelId = hex(channelId);
		this.save(flow);
		this.options.registerChannel(plan.terms.sessionId, channelId);
		void this.signPending(channelId).catch(
			(error) => this.options.onError?.(error)
		);
		return channelId;
	}

	private async fundingChannelId(
		sessionId: Buffer,
		timeoutMs = 30_000
	): Promise<Buffer> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const flow = this.load(sessionId),
				channel = this.channelFor(flow);
			if (channel?.getState() === native.channel.ChannelState.ERRORED)
				throw new Error('Native interactive funding failed');
			const id = channel?.getChannelId();
			if (id) {
				flow.channelId = hex(id);
				this.save(flow);
				this.options.registerChannel(sessionId, id);
				return id;
			}
			if (Date.now() >= deadline)
				throw new Error(
					'Native interactive funding has not assigned its channel ID'
				);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
	async open(
		request: NativeDualAssetOpen
	): Promise<{ sessionId: Buffer; channelId: Buffer }> {
		if (this.closed) throw new Error('Interactive asset funding is closed');
		if (!this.options.node.supportsNativeInteractiveFunding(hex(request.peer)))
			throw new Error(
				'Peer has not negotiated native Taproot interactive funding'
			);
		const id = request.sessionId ?? Buffer.from(native.crypto.randomBytes(32));
		let flow = this.read(id);
		if (flow && !flow.request) {
			try {
				this.coordinator.get(id);
			} catch {
				flow = undefined;
			}
		}
		if (!flow) {
			this.options.node.getAuxiliaryHtlcMode(hex(request.peer));
			const features = lightning.negotiateAssetFeatures(
				this.options.node.getPeerCustomRecords(hex(request.peer))
			);
			const terms: Terms = {
				sessionId: id,
				kind: 'dual',
				initiator: Buffer.from(this.options.node.getNodeId(), 'hex'),
				responder: request.peer,
				fundingSatoshis: request.fundingSatoshis,
				chainParamsHrp: this.options.hrp ?? 'taprt',
				groupKey: request.groupKey,
				stxo: features.stxo,
				spender: features.spender,
				expiresAt:
					request.expiresAt ??
					(this.options.now?.() ?? BigInt(Math.floor(Date.now() / 1000))) +
						3600n
			};
			flow = this.initialize(terms, 'initiator', request);
			const contribution =
				await this.options.walletSelector.selectInteractiveContribution({
					sessionId: id,
					owner: 'initiator',
					assets: request.assets,
					groupKey: request.groupKey,
					withdrawals: request.withdrawals
				});
			flow.records = contribution.inputs.flatMap((i) =>
				i.record ? [i.record] : []
			);
			this.save(flow);
			flow.request = hex(
				lightning.encodeInteractiveAssetFundingRequest({ terms, contribution })
			);
			this.save(flow);
			await this.coordinator.begin({ terms, contribution });
		} else {
			if (
				flow.role !== 'initiator' ||
				flow.kind !== 'dual' ||
				flow.peer !== hex(request.peer)
			)
				throw new Error('Interactive open session does not match request');
			this.sendHints(flow);
			if (flow.request)
				await this.coordinator.begin(
					lightning.decodeInteractiveAssetFundingRequest(
						Buffer.from(flow.request, 'hex')
					)
				);
			await this.coordinator.resume(request.peer);
		}
		const ready = await this.coordinator
			.waitReady(id, request.timeoutMs)
			.catch(async (error) => {
				if (this.coordinator.get(id).phase === 'cancelled')
					await this.cancel(id);
				throw error;
			});
		this.launch(this.load(id), ready.plan!);
		return {
			sessionId: id,
			channelId: await this.fundingChannelId(id, request.timeoutMs)
		};
	}
	private async quiesce(
		channelId: Buffer,
		timeoutMs = 30_000
	): Promise<native.channel.Channel> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const result = this.options.node.quiesceAuxiliaryChannel(channelId);
			if (!result.ok && !result.transient)
				throw new Error(
					result.error ?? 'Asset channel cannot become quiescent'
				);
			const channel = this.options.node.getRawChannel(channelId);
			if (!channel) throw new Error('Splice channel disappeared');
			if (channel.isQuiescent()) return channel;
			if (Date.now() >= deadline)
				throw new Error('Asset splice quiescence timed out');
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/** Derive an owned splice-out address with the public metadata needed for later spending. */
	async createWithdrawal(
		assetId: Buffer,
		amount: bigint,
		bitcoinValue = 1000n
	): Promise<
		NonNullable<lightning.InteractiveAssetContribution['withdrawals']>[number]
	> {
		if (
			assetId.length !== 32 ||
			amount <= 0n ||
			amount > 0xffffffffffffffffn ||
			bitcoinValue < 1000n ||
			bitcoinValue > 2100000000000000n
		)
			throw new Error('Invalid asset withdrawal');
		const script = await this.options.keyRing.deriveNextKey(
				tapgarden.TAPROOT_ASSETS_KEY_FAMILY
			),
			anchor = await this.options.keyRing.deriveNextKey(
				tapgarden.TAPROOT_ASSETS_KEY_FAMILY
			);
		return {
			assetId: Buffer.from(assetId),
			amount,
			bitcoinValue,
			scriptKey: tapgarden.bip86ScriptKey(script.pubKey),
			anchorInternalKey: anchor.pubKey,
			scriptKeyDerivation: {
				rawKey: keychain.toPsbtKeyDescriptor(script),
				tweak: Buffer.alloc(0)
			},
			anchorKey: anchor
		};
	}
	async splice(
		request: NativeAssetSplice
	): Promise<{ sessionId: Buffer; channelId: Buffer }> {
		if (this.closed) throw new Error('Interactive asset funding is closed');
		const id = request.sessionId ?? Buffer.from(native.crypto.randomBytes(32));
		let flow = this.read(id);
		if (flow && !flow.request) {
			try {
				this.coordinator.get(id);
			} catch {
				flow = undefined;
			}
		}
		if (!flow) {
			const channel = await this.quiesce(request.channelId, request.timeoutMs),
				state = channel.getFullState(),
				info = this.options.node.getAuxiliaryChannelInfo(request.channelId);
			if (!info || !state.auxiliaryState || !state.fundingTxid)
				throw new Error('Native asset splice source is unavailable');
			const data = decodeNativeAssetFunding(state.auxiliaryState.channelData),
				terms: Terms = {
					sessionId: id,
					kind: 'splice',
					initiator: Buffer.from(this.options.node.getNodeId(), 'hex'),
					responder: Buffer.from(info.peerPubkey, 'hex'),
					fundingSatoshis: request.fundingSatoshis,
					chainParamsHrp: this.options.hrp ?? 'taprt',
					groupKey: data.channel.groupKey,
					stxo: data.stxo,
					spender: data.spender,
					expiresAt:
						request.expiresAt ??
						(this.options.now?.() ?? BigInt(Math.floor(Date.now() / 1000))) +
							3600n,
					priorFundingOutpoint: {
						hash: state.fundingTxid,
						index: state.fundingOutputIndex
					},
					sourceStateHash: nativeAssetSpliceStateHash(state, true),
					priorInitiatorBalance: state.auxiliaryState.localBalance,
					priorResponderBalance: state.auxiliaryState.remoteBalance,
					priorHtlcBalance: [...state.htlcs.values()].reduce(
						(sum, h) => sum + (h.auxiliaryAmount ?? 0n),
						0n
					)
				};
			flow = this.initialize(
				terms,
				'initiator',
				request,
				request.channelId,
				request.lockAtDepth
			);
			const contribution =
				await this.options.walletSelector.selectInteractiveContribution({
					sessionId: id,
					owner: 'initiator',
					assets: request.assets,
					groupKey: terms.groupKey,
					withdrawals: request.withdrawals
				});
			flow.records = contribution.inputs.flatMap((i) =>
				i.record ? [i.record] : []
			);
			this.save(flow);
			const histories = this.options.recovery.fundingHistories(
					request.channelId
				),
				shared: lightning.InteractiveAssetContribution = {
					owner: 'shared',
					assets: [],
					inputs: data.channel.fundedAssets.map((output) => {
						const provenance = histories.find((file) => {
							const p = proof.fileLastProof(file);
							return (
								asset.assetId(p.asset).equals(output.assetId) &&
								p.asset.scriptKey.equals(output.proof.asset.scriptKey) &&
								proof.proofOutPoint(p).hash.equals(state.fundingTxid!) &&
								proof.proofOutPoint(p).index === state.fundingOutputIndex
							);
						});
						if (!provenance)
							throw new Error(
								'Exact confirmed splice funding history is missing'
							);
						return {
							input: { proof: proof.fileLastProof(provenance) },
							provenance
						};
					}),
					changeScriptKey: {
						rawKey: { pubKey: asset.NUMS_KEY, family: 0, index: 0 },
						tweak: Buffer.alloc(0)
					},
					changeAnchorKey: {
						pubKey: asset.NUMS_KEY,
						locator: { family: 0, index: 0 }
					}
				};
			flow.request = hex(
				lightning.encodeInteractiveAssetFundingRequest({
					terms,
					contribution,
					shared
				})
			);
			this.save(flow);
			await this.coordinator.begin({ terms, contribution, shared });
		} else {
			if (
				flow.kind !== 'splice' ||
				flow.role !== 'initiator' ||
				flow.sourceChannelId !== hex(request.channelId)
			)
				throw new Error('Interactive splice session does not match request');
			await this.quiesce(request.channelId, request.timeoutMs);
			this.sendHints(flow);
			if (flow.request)
				await this.coordinator.begin(
					lightning.decodeInteractiveAssetFundingRequest(
						Buffer.from(flow.request, 'hex')
					)
				);
			await this.coordinator.resume(Buffer.from(flow.peer, 'hex'));
		}
		const ready = await this.coordinator
			.waitReady(id, request.timeoutMs)
			.catch(async (error) => {
				if (this.coordinator.get(id).phase === 'cancelled')
					await this.cancel(id);
				throw error;
			});
		return {
			sessionId: id,
			channelId: this.launch(this.load(id), ready.plan!)
		};
	}
	/** Cancel before native signatures exist, preserving every signed attempt. */
	async cancel(sessionId: Buffer): Promise<void> {
		this.assertOpen();
		const flow = this.load(sessionId);
		let snapshot:
			| ReturnType<lightning.InteractiveAssetFundingCoordinator['get']>
			| undefined;
		try {
			snapshot = this.coordinator.get(sessionId);
		} catch {}
		if (snapshot && ['signed', 'confirmed'].includes(snapshot.phase))
			throw new Error('Signed interactive funding cannot be cancelled');
		const channel = this.channelFor(flow);
		if (channel) {
			const result = this.options.node.abortAuxiliaryFunding(
				channel.getChannelId() ?? channel.getTemporaryChannelId(),
				sessionId
			);
			if (!result.ok)
				throw new Error(
					result.error ?? 'Native asset funding cannot be cancelled'
				);
		}
		if (snapshot) await this.coordinator.cancel(sessionId);
		else await this.options.wallet.releaseFunding?.(ownerKey(sessionId));
		this.assertOpen();
		flow.cancelled = true;
		this.save(flow);
		if (
			flow.kind === 'splice' &&
			channel &&
			(channel.isQuiescent() || channel.isQuiescing()) &&
			!channel.getSpliceSession()
		)
			this.options.node.disconnectPeer(flow.peer);
	}
	private async confirmedAttempt(
		attempts: readonly proof.MsgTx[]
	): Promise<
		{ block: proof.AnchorBlock; transaction: proof.MsgTx } | undefined
	> {
		for (const candidate of attempts) {
			this.assertOpen();
			let block: proof.AnchorBlock | undefined;
			if (this.options.chain.findConfirmation)
				block = await this.options.chain.findConfirmation(candidate);
			else {
				let height = 0;
				try {
					height = await this.options.chain.txBlockHeight(
						proof.txid(candidate)
					);
				} catch {}
				if (height > 0)
					block = await this.options.chain.waitForConfirmation(candidate);
			}
			this.assertOpen();
			if (!block) continue;
			await this.options.chain.verifyHeader(block.header, block.height);
			this.assertOpen();
			const transaction = await this.options.chain.getTransaction!(
				hex(Buffer.from(proof.txid(candidate)).reverse())
			);
			this.assertOpen();
			if (!proof.txid(transaction).equals(proof.txid(candidate)))
				throw new Error('Confirmed funding transaction identity differs');
			return { block, transaction };
		}
		return undefined;
	}
	private async retireFunding(
		flow: Flow,
		block: proof.AnchorBlock
	): Promise<void> {
		if (flow.retired) return;
		if (
			(await this.options.chain.currentHeight()) - block.height + 1 <
			(this.options.finalityDepth ?? native.chain.IRREVOCABLE_DEPTH)
		)
			return;
		await this.options.chain.verifyHeader(block.header, block.height);
		this.assertOpen();
		await this.options.wallet.releaseFunding?.(
			ownerKey(Buffer.from(flow.id, 'hex'))
		);
		this.assertOpen();
		flow.retired = true;
		this.save(flow);
	}
	async confirm(
		sessionId: Buffer
	): Promise<ReturnType<typeof lightning.anchorInteractiveAssetFunding>> {
		this.assertOpen();
		const key = hex(sessionId),
			existing = this.confirmations.get(key);
		if (existing) return existing;
		const operation = this.confirmOnce(Buffer.from(sessionId));
		this.confirmations.set(key, operation);
		try {
			return await operation;
		} finally {
			if (this.confirmations.get(key) === operation)
				this.confirmations.delete(key);
		}
	}
	private async confirmOnce(
		sessionId: Buffer
	): Promise<ReturnType<typeof lightning.anchorInteractiveAssetFunding>> {
		const flow = this.load(sessionId),
			snapshot = this.coordinator.get(sessionId);
		if (
			!snapshot.transaction ||
			!snapshot.plan ||
			!['signed', 'confirmed'].includes(snapshot.phase)
		)
			throw new Error(
				'Interactive asset funding has not crossed its signing boundary'
			);
		const attempts = snapshot.signedTransactions ?? [snapshot.transaction];
		let winner = await this.confirmedAttempt(attempts);
		const deadline = Date.now() + 90_000;
		while (!winner) {
			this.assertOpen();
			if (Date.now() >= deadline)
				throw new Error('Interactive funding confirmation timed out');
			await new Promise((resolve) => setTimeout(resolve, 1000));
			winner = await this.confirmedAttempt(attempts);
		}
		const { block, transaction } = winner;
		if (this.closed)
			throw new Error('Interactive funding service closed during confirmation');
		const result = await this.coordinator.confirm(
				sessionId,
				block,
				transaction
			),
			outputs: tapgarden.AssetTransition['outputs'][number][] = [];
		this.assertOpen();
		for (const output of result.outputs) {
			const p = output.proof,
				op = proof.proofOutPoint(p),
				scriptKey = hex(p.asset.scriptKey),
				assetId = hex(asset.assetId(p.asset));
			const virtual = result.packets
				.flatMap((packet) => packet.outputs)
				.find(
					(v) =>
						v.anchorOutputIndex === op.index &&
						v.asset?.scriptKey.equals(p.asset.scriptKey) &&
						asset.assetId(v.asset).equals(asset.assetId(p.asset))
				);
			let script: keychain.KeyDescriptor | undefined,
				anchor: keychain.KeyDescriptor | undefined,
				tweak: Buffer | undefined;
			if (output.owner === flow.role && output.role !== 'funding' && virtual) {
				const raw = virtual.scriptKey.tweakedScriptKey?.rawKey,
					derivation = virtual.anchorOutputBip32Derivation[0];
				if (raw && derivation) {
					const candidate = keychain.fromPsbtKeyDescriptor(raw),
						anchorCandidate = keychain.fromPsbtKeyDescriptor(
							tappsbt.keyDescFromBip32Derivation(derivation)
						);
					if (
						(await this.options.keyRing.isLocalKey(candidate)) &&
						(await this.options.keyRing.isLocalKey(anchorCandidate))
					) {
						script = candidate;
						anchor = anchorCandidate;
						tweak = virtual.scriptKey.tweakedScriptKey?.tweak;
					}
				}
			}
			const keyRecord = (key: keychain.KeyDescriptor): tapgarden.KeyRecord => ({
				pubKey: hex(key.pubKey),
				...key.locator
			});
			const record: tapgarden.OwnedAssetRecord = {
				assetId,
				scriptKey,
				anchorOutPoint: displayPoint(op.hash, op.index),
				name: p.asset.genesis.tag,
				type: p.asset.genesis.type,
				amount: p.asset.amount.toString(),
				asset: hex(asset.encodeAsset(p.asset)),
				watchOnly: !script || !anchor,
				spent: asset.isBurn(p.asset) || asset.isUnSpendable(p.asset),
				...(p.asset.groupKey
					? { groupKey: hex(p.asset.groupKey.groupPubKey) }
					: {}),
				...(script && anchor
					? {
							scriptKeyDescriptor: keyRecord(script),
							anchorKeyDescriptor: keyRecord(anchor),
							...(tweak?.length ? { scriptKeyTweak: hex(tweak) } : {})
					  }
					: {})
			};
			outputs.push({ record, file: proof.encodeFile(output.provenance) });
		}
		for (const { record } of outputs) {
			this.assertOpen();
			if (!record.watchOnly && !record.spent)
				await this.options.wallet.protectAnchor?.(record.anchorOutPoint);
		}
		this.assertOpen();
		if (
			!(await this.options.stores.commitAssetTransition?.({
				reservationId: ownerKey(sessionId),
				inputs: flow.records,
				outputs
			}))
		)
			throw new Error(
				'Confirmed interactive asset imports require an unchanged atomic store transition'
			);

		// Retain source protection even after confirmation. A reorg can resurrect
		// these asset-bearing outpoints after their public records were spent.
		for (const anchor of new Set(
			flow.records.map((record) => record.anchorOutPoint)
		)) {
			this.assertOpen();
			await this.options.wallet.protectAnchor?.(anchor);
		}
		const channel = this.channelFor(flow);
		if (!channel)
			throw new Error('Confirmed native funding channel is unavailable');
		const channelId = channel.getChannelId() ?? channel.getTemporaryChannelId();
		flow.channelId = hex(channelId);
		this.save(flow);
		this.options.registerChannel(sessionId, channelId);
		await this.options.recovery.registerFunding(
			channelId,
			result.outputs
				.filter((o) => o.role === 'funding')
				.map((o) => proof.encodeFile(o.provenance))
		);
		if (this.options.wallet.recordConfirmedTransaction)
			await this.options.wallet.recordConfirmedTransaction(transaction);
		else await this.options.wallet.broadcast(transaction);
		this.assertOpen();
		await this.retireFunding(flow, block);
		flow.confirmed = hex(proof.txid(transaction));
		flow.confirmation = {
			height: block.height,
			blockHash: hex(proof.blockHash(block.header))
		};
		this.save(flow);
		return result;
	}
	private async watch(sessionId: Buffer): Promise<void> {
		const key = hex(sessionId);
		if (this.closed || this.watchers.has(key)) return;
		this.watchers.add(key);
		try {
			while (!this.closed) {
				try {
					const snapshot = this.coordinator.get(sessionId);
					if (!['signed', 'confirmed'].includes(snapshot.phase)) return;
					const winner = await this.confirmedAttempt(
							snapshot.signedTransactions ?? []
						),
						flow = this.load(sessionId);
					if (winner) {
						const unchanged =
							flow.confirmed === hex(proof.txid(winner.transaction)) &&
							flow.confirmation?.height === winner.block.height &&
							flow.confirmation.blockHash ===
								hex(proof.blockHash(winner.block.header));
						if (unchanged) await this.retireFunding(flow, winner.block);
						else await this.confirm(sessionId);
						if (this.load(sessionId).retired) return;
					} else if (flow.confirmation) {
						flow.confirmation = undefined;
						flow.retired = false;
						this.save(flow);
					}
				} catch (error) {
					if (!this.closed) this.options.onError?.(error);
				}
				if (!this.closed)
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 1000);
						timer.unref?.();
					});
			}
		} finally {
			this.watchers.delete(key);
		}
	}
	async resume(): Promise<void> {
		this.assertOpen();
		const ids = this.options.store.transaction((tx) =>
			tx.keys(PREFIX).map((key) => Buffer.from(key.slice(PREFIX.length), 'hex'))
		);
		for (const id of ids) {
			const flow = this.load(id);
			if (flow.cancelled) continue;
			try {
				if (flow.role === 'initiator' && flow.request) {
					let known = false;
					try {
						this.coordinator.get(id);
						known = true;
					} catch {}
					if (!known)
						await this.coordinator.begin(
							lightning.decodeInteractiveAssetFundingRequest(
								Buffer.from(flow.request, 'hex')
							)
						);
				}
				const snapshot = this.coordinator.get(id);
				if (snapshot.phase === 'cancelled') continue;
				this.sendHints(flow);
				if (
					snapshot.terms.kind === 'splice' &&
					snapshot.phase !== 'signed' &&
					snapshot.phase !== 'confirmed'
				)
					await this.quiesce(Buffer.from(flow.sourceChannelId!, 'hex'));
				await this.coordinator.resume(Buffer.from(flow.peer, 'hex'));
				const current = this.coordinator.get(id);
				if (['signed', 'confirmed'].includes(current.phase))
					void this.watch(id);
				if (current.plan && ['ready', 'signed'].includes(current.phase)) {
					const channel = this.channelFor(flow);
					if (channel)
						await this.signPending(
							channel.getChannelId() ?? channel.getTemporaryChannelId()
						);
					else if (flow.role === 'initiator' && current.phase === 'ready')
						this.launch(flow, current.plan);
					else if (current.phase === 'signed')
						throw new Error(
							'Signed interactive funding lost its native channel state'
						);
				}
			} catch (error) {
				this.options.onError?.(error);
			}
		}
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.coordinator.stop();
		this.unsubscribe();
		this.transport.close();
		this.options.node.off('channel:txsigs-needed', this.onSignatures);
		this.options.node.off('channel:splice-txsigs-needed', this.onSignatures);
	}
}
