import {
	assetId,
	decodeAsset,
	encodeAsset,
	formatOutPoint,
	parseOutPoint,
	isBurn,
	isUnSpendable,
	NUMS_KEY
} from '../asset';
import { TapCommitment } from '../commitment';
import { TapError } from '../errors';
import { expectLength, U64_MAX } from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import { fromPsbtKeyDescriptor, toPsbtKeyDescriptor } from '../keychain';
import {
	appendProof,
	decodeFile,
	encodeFile,
	fileLastProof,
	decodeProof,
	encodeProof,
	proofOutPoint,
	verifyFile,
	decodeTx,
	encodeTx,
	txid,
	type File,
	type Proof,
	type MsgTx,
	type AnchorBlock
} from '../proof';
import { keyFromRecord, keyRecord, type OwnedAssetRecord } from '../tapgarden';
import {
	decodePacket,
	encodePacket,
	forInteractiveSend,
	setAnchorInternalKey,
	hdCoinType,
	keyDescFromBip32Derivation,
	type VPacket,
	type TweakedScriptKey
} from '../tappsbt';
import {
	anchorOutPointKey,
	createFundedPacketWithInputs,
	createOutputCommitments,
	createPassiveAssets,
	createProofSuffix,
	isPrunable,
	prepareAnchoringTemplate,
	prepareOutputAssets,
	signVirtualTransaction,
	updateTaprootOutputKeys,
	validateAnchorInputs,
	validateAnchorOutputs,
	validateSplitRootLocators,
	type AnchorTemplate,
	type FundingInput
} from '../tapsend';
import {
	Freighter,
	type FreighterConfig,
	type ProofLocator
} from '../tapfreighter';
import { channelFundingScriptKey } from '../tapchannel/scripts';
import {
	decodeAssetOutputList,
	encodeAssetOutputList,
	type AssetOutput
} from '../tapchannelmsg';
import type { FundingController } from './funding';
import { FundingErrorCode as E, type FundingTerms } from './funding-types';
import { signFundingOwnershipProof } from './funding-verify';
import type { LightningStore } from './store';

export type FundingWalletStage =
	| 'queued'
	| 'selected'
	| 'signed'
	| 'proposed'
	| 'funded'
	| 'signed-anchor'
	| 'offered'
	| 'confirmed'
	| 'cancelling'
	| 'cancelled';
export interface FundingWalletRequest {
	terms: FundingTerms;
	feeRate: number;
	fundingSatoshis: bigint;
}
export interface FundingWalletConfig extends FreighterConfig {
	funding: FundingController;
	stateStore: LightningStore;
}
export interface FundingWalletSnapshot extends FundingWalletRequest {
	stage: FundingWalletStage;
	inputs: OwnedAssetRecord[];
	packets: VPacket[];
	signedAnchor?: MsgTx;
	fundingOutputs: AssetOutput[];
}
interface Flow {
	version: 1;
	revision: number;
	id: string;
	request: string;
	stage: FundingWalletStage;
	inputs: OwnedAssetRecord[];
	packets: string[];
	activePackets: number;
	pruned: { anchor: string; assets: string[] }[];
	ownership: string[];
	template?: string;
	psbt?: string;
	signedTx?: string;
	fundingOutputs?: string;
}
const PREFIX = 'tap/funding-wallet/v1/';
const stages: readonly FundingWalletStage[] = [
	'queued',
	'selected',
	'signed',
	'proposed',
	'funded',
	'signed-anchor',
	'offered',
	'confirmed',
	'cancelling',
	'cancelled'
];
const locks = new WeakMap<object, Map<string, Promise<unknown>>>();
const fail = (code: string, message: string): never => {
	throw new TapError(code, message);
};
const hex = (bytes: Buffer): string => bytes.toString('hex');
const unhex = (bytes: string): Buffer => Buffer.from(bytes, 'hex');
const encode = (value: unknown): string =>
	JSON.stringify(value, (_key, item) => {
		if (typeof item === 'bigint') return { $bigint: item.toString() };
		if (item && item.type === 'Buffer' && Array.isArray(item.data))
			return { $buffer: hex(Buffer.from(item.data)) };
		return item;
	});
const decode = <T>(value: string): T =>
	JSON.parse(value, (_key, item) => {
		if (item && typeof item.$bigint === 'string') return BigInt(item.$bigint);
		if (item && typeof item.$buffer === 'string') return unhex(item.$buffer);
		return item;
	}) as T;
const recordKey = (
	record: Pick<OwnedAssetRecord, 'assetId' | 'scriptKey' | 'anchorOutPoint'>
): string => `${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;
const locator = (p: Proof): ProofLocator => ({
	assetId: hex(assetId(p.asset)),
	scriptKey: hex(p.asset.scriptKey),
	anchorOutPoint: formatOutPoint(proofOutPoint(p)),
	...(p.asset.groupKey ? { groupKey: hex(p.asset.groupKey.groupPubKey) } : {})
});
const provisionalBlock = (tx: MsgTx): AnchorBlock => ({
	header: {
		version: 0,
		prevBlock: Buffer.alloc(32),
		merkleRoot: txid(tx),
		timestamp: 0,
		bits: 0,
		nonce: 0
	},
	height: 0,
	transactions: [tx],
	txIndex: 0
});

/**
 * Wallet preparation around the durable native funding protocol. It reserves
 * every asset sharing a spent Bitcoin anchor, preserves passive assets and
 * change, and never broadcasts before the host persists peer commitments.
 */
export class FundingWallet {
	private readonly hrp: string;
	private readonly freighter: Freighter;
	constructor(private readonly cfg: FundingWalletConfig) {
		this.hrp = cfg.hrp ?? 'taprt';
		this.freighter = new Freighter(cfg);
		if (!cfg.stores.assets.reserveAssets)
			fail(
				E.InvalidState,
				'funding requires an atomic asset reservation store'
			);
	}
	private locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
		let active = locks.get(this.cfg.stateStore);
		if (!active) {
			active = new Map();
			locks.set(this.cfg.stateStore, active);
		}
		const result = (active.get(id) ?? Promise.resolve()).then(operation);
		const tail = result.then(
			() => undefined,
			() => undefined
		);
		active.set(id, tail);
		void tail.then(() => {
			if (active!.get(id) === tail) active!.delete(id);
		});
		return result;
	}
	private load(id: Buffer): Flow {
		const raw = this.cfg.stateStore.transaction((tx) =>
			tx.get(PREFIX + hex(expectLength(id, 32, 'pending channel ID')))
		);
		if (!raw) return fail(E.InvalidState, 'unknown funding wallet session');
		const flow = JSON.parse(raw) as Flow;
		if (
			flow.version !== 1 ||
			!Number.isSafeInteger(flow.revision) ||
			flow.revision < 0 ||
			flow.id !== hex(id) ||
			!stages.includes(flow.stage) ||
			!Array.isArray(flow.inputs) ||
			!Array.isArray(flow.packets) ||
			!Array.isArray(flow.ownership)
		)
			fail(E.Storage, 'invalid stored funding wallet session');
		return flow;
	}
	private save(flow: Flow): void {
		const next = { ...flow, revision: flow.revision + 1 };
		const raw = JSON.stringify(next);
		if (raw.length > 64 * 1024 * 1024)
			fail(E.LimitExceeded, 'funding wallet session exceeds storage limit');
		this.cfg.stateStore.transaction((tx) => {
			const key = PREFIX + flow.id;
			const current = tx.get(key);
			if (
				current === undefined
					? flow.revision !== -1
					: (JSON.parse(current) as Flow).revision !== flow.revision
			)
				fail(E.Conflict, 'funding wallet state changed concurrently');
			tx.put(key, raw);
		});
		flow.revision = next.revision;
	}
	private packets(flow: Flow): VPacket[] {
		return flow.packets.map((packet) => decodePacket(unhex(packet)));
	}
	get(id: Buffer): FundingWalletSnapshot {
		const flow = this.load(id);
		return {
			...decode<FundingWalletRequest>(flow.request),
			stage: flow.stage,
			inputs: flow.inputs,
			packets: this.packets(flow),
			signedAnchor: flow.signedTx ? decodeTx(unhex(flow.signedTx)) : undefined,
			fundingOutputs: flow.fundingOutputs
				? decodeAssetOutputList(unhex(flow.fundingOutputs))
				: []
		};
	}
	list(): FundingWalletSnapshot[] {
		const ids = this.cfg.stateStore.transaction((tx) =>
			tx.keys(PREFIX).map((key) => unhex(key.slice(PREFIX.length)))
		);
		return ids.map((id) => this.get(id));
	}
	private async file(record: OwnedAssetRecord): Promise<File> {
		const raw = await this.cfg.stores.proofs.getProofFile(
			record.assetId,
			record.scriptKey,
			record.anchorOutPoint
		);
		if (!raw)
			return fail(E.InvalidProof, 'funding input provenance is missing');
		const file = decodeFile(raw);
		await verifyFile(file, this.freighter.verifierContext());
		const proof = fileLastProof(file);
		if (
			recordKey(locator(proof)) !== recordKey(record) ||
			!encodeAsset(proof.asset).equals(unhex(record.asset)) ||
			proof.asset.amount.toString() !== record.amount
		)
			fail(E.InvalidProof, 'funding asset record differs from its provenance');
		return file;
	}
	private derivation(record: OwnedAssetRecord): TweakedScriptKey {
		if (!record.scriptKeyDescriptor)
			return fail(E.InvalidState, 'funding input has no script key derivation');
		return {
			rawKey: toPsbtKeyDescriptor(keyFromRecord(record.scriptKeyDescriptor)),
			tweak: record.scriptKeyTweak
				? unhex(record.scriptKeyTweak)
				: Buffer.alloc(0)
		};
	}
	private validateRequest(request: FundingWalletRequest): void {
		parseCompressedPubKey(request.terms.peer);
		expectLength(request.terms.pendingChannelId, 32, 'pending channel ID');
		if (
			!Number.isFinite(request.feeRate) ||
			request.feeRate <= 0 ||
			request.fundingSatoshis <= 0n ||
			request.fundingSatoshis > 21_000_000n * 100_000_000n
		)
			fail(E.InvalidState, 'invalid native funding amount or fee rate');
		if (
			!request.terms.assets.length ||
			request.terms.assets.length > 3 ||
			new Set(request.terms.assets.map((a) => hex(a.assetId))).size !==
				request.terms.assets.length ||
			request.terms.assets.some(
				(a) => a.assetId.length !== 32 || a.amount <= 0n || a.amount > U64_MAX
			)
		)
			fail(E.AssetMismatch, 'invalid native funding assets');
		if (request.terms.spender && !request.terms.stxo)
			fail(E.InvalidState, 'spender leaves require STXO leaves');
		if (request.terms.groupKey) parseCompressedPubKey(request.terms.groupKey);
		if (request.terms.assets.length > 1 && !request.terms.groupKey)
			fail(
				E.AssetMismatch,
				'multiple funding asset IDs require one authenticated group'
			);
	}
	async prepare(request: FundingWalletRequest): Promise<FundingWalletSnapshot> {
		this.validateRequest(request);
		const savedRequest = encode(request);
		const id = Buffer.from(request.terms.pendingChannelId);
		return this.locked(hex(id), async () => {
			const existing = this.cfg.stateStore.transaction((tx) =>
				tx.get(PREFIX + hex(id))
			);
			let flow: Flow;
			if (existing) {
				flow = this.load(id);
				if (flow.request !== savedRequest)
					fail(E.Conflict, 'funding wallet terms changed');
			} else {
				flow = {
					version: 1,
					revision: -1,
					id: hex(id),
					request: savedRequest,
					stage: 'queued',
					inputs: [],
					packets: [],
					activePackets: 0,
					pruned: [],
					ownership: []
				};
				this.save(flow);
			}
			if (flow.stage === 'cancelled' || flow.stage === 'cancelling')
				fail(E.InvalidState, 'funding wallet session was cancelled');
			if (flow.stage === 'queued') await this.select(flow);
			if (flow.stage === 'selected') await this.signPackets(flow);
			if (flow.stage === 'signed') {
				const terms = decode<FundingWalletRequest>(flow.request).terms;
				const outputs = this.packets(flow)
					.slice(0, flow.activePackets)
					.map(
						(packet) =>
							packet.outputs.find((output) => output.anchorOutputIndex === 0)!
								.asset!
					);
				await this.cfg.funding.prepareOutgoing(terms, {
					inputProofs: flow.ownership.map((value) => decodeProof(unhex(value))),
					outputs
				});
				flow.stage = 'proposed';
				this.save(flow);
			}
			return this.get(id);
		});
	}

	/** Read and verify complete anchor provenance for an interactive contribution. Reservation is performed by its coordinator. */
	async selectInteractiveContribution(request: {
		sessionId: Buffer;
		owner: 'initiator' | 'responder';
		assets: readonly import('./htlc').AssetBalance[];
		groupKey?: Buffer;
		withdrawals?: import('./interactive-funding-types').InteractiveAssetContribution['withdrawals'];
	}): Promise<
		import('./interactive-funding-types').InteractiveAssetContribution
	> {
		expectLength(request.sessionId, 32, 'interactive session ID');
		if (
			request.assets.length > 3 ||
			new Set(request.assets.map((a) => hex(a.assetId))).size !==
				request.assets.length ||
			request.assets.some(
				(a) => a.assetId.length !== 32 || a.amount <= 0n || a.amount > U64_MAX
			)
		)
			fail(E.AssetMismatch, 'invalid interactive funding assets');
		const owner = `interactive:${hex(request.sessionId)}`;
		const all = await this.cfg.stores.assets.listAssets();
		const anchors = new Set<string>();
		for (const wanted of request.assets) {
			let total = 0n;
			for (const record of all) {
				if (
					record.assetId !== hex(wanted.assetId) ||
					record.spent ||
					record.watchOnly ||
					(record.reservedBy && record.reservedBy !== owner) ||
					isPrunable(decodeAsset(unhex(record.asset)))
				)
					continue;
				anchors.add(record.anchorOutPoint);
				total += BigInt(record.amount);
				if (total >= wanted.amount) break;
			}
			if (total < wanted.amount)
				fail(
					E.AssetMismatch,
					'insufficient spendable assets for interactive funding'
				);
		}
		const inputs: import('./interactive-funding-types').InteractiveAssetContribution['inputs'][number][] =
			[];
		const pruned: NonNullable<
			import('./interactive-funding-types').InteractiveAssetContribution['pruned']
		>[number][] = [];
		for (const record of all.filter((a) => anchors.has(a.anchorOutPoint))) {
			const provenance = await this.file(record);
			const last = fileLastProof(provenance);
			if (isPrunable(last.asset)) {
				pruned.push({ proof: last, provenance });
				continue;
			}
			if (
				record.spent ||
				record.watchOnly ||
				(record.reservedBy && record.reservedBy !== owner)
			)
				fail(
					E.Conflict,
					'interactive funding anchor is not exclusively spendable'
				);
			if (
				request.groupKey &&
				request.assets.some((a) => hex(a.assetId) === record.assetId) &&
				!last.asset.groupKey?.groupPubKey.equals(request.groupKey)
			)
				fail(
					E.AssetMismatch,
					'interactive funding asset belongs to another group'
				);
			if (
				!(await this.cfg.chain.isAnchorUnspent(
					proofOutPoint(last),
					last.anchorTx.txOut[last.inclusionProof.outputIndex].pkScript
				))
			)
				fail(E.InvalidState, 'interactive funding anchor is spent');
			if (!record.anchorKeyDescriptor)
				fail(
					E.InvalidState,
					'interactive funding anchor derivation is missing'
				);
			inputs.push({
				input: {
					proof: last,
					scriptKey: this.derivation(record),
					anchorKey: keyFromRecord(record.anchorKeyDescriptor!)
				},
				provenance,
				record
			});
		}
		const script = await this.cfg.keyRing.deriveNextKey(212);
		const anchor = await this.cfg.keyRing.deriveNextKey(212);
		return {
			owner: request.owner,
			inputs,
			pruned,
			assets: request.assets,
			changeScriptKey: {
				rawKey: toPsbtKeyDescriptor(script),
				tweak: Buffer.alloc(0)
			},
			changeAnchorKey: anchor,
			withdrawals: request.withdrawals
		};
	}
	private async select(flow: Flow): Promise<void> {
		const { terms } = decode<FundingWalletRequest>(flow.request);
		const owner = `funding:${flow.id}`;
		const all = await this.cfg.stores.assets.listAssets();
		const selected: OwnedAssetRecord[] = [];
		for (const wanted of terms.assets) {
			let total = 0n;
			for (const record of all) {
				if (
					record.assetId !== hex(wanted.assetId) ||
					record.spent ||
					record.watchOnly ||
					(record.reservedBy && record.reservedBy !== owner) ||
					isPrunable(decodeAsset(unhex(record.asset)))
				)
					continue;
				selected.push(record);
				total += BigInt(record.amount);
				if (total >= wanted.amount) break;
			}
			if (total < wanted.amount)
				fail(
					E.AssetMismatch,
					'insufficient spendable assets for channel funding'
				);
		}
		const chosen: FundingInput[] = [];
		for (const record of selected) {
			const input = fileLastProof(await this.file(record));
			if (
				terms.groupKey &&
				!input.asset.groupKey?.groupPubKey.equals(terms.groupKey)
			)
				fail(
					E.AssetMismatch,
					'funding asset does not belong to the agreed group'
				);
			if (
				!(await this.cfg.chain.isAnchorUnspent(
					proofOutPoint(input),
					input.anchorTx.txOut[input.inclusionProof.outputIndex].pkScript
				))
			)
				fail(E.InvalidState, 'selected funding anchor is spent');
			if (!record.anchorKeyDescriptor)
				fail(E.InvalidState, 'funding input has no anchor key derivation');
			chosen.push({
				proof: input,
				scriptKey: this.derivation(record),
				anchorKey: keyFromRecord(record.anchorKeyDescriptor!)
			});
		}
		const changeKey = await this.cfg.keyRing.deriveNextKey(212);
		const active: VPacket[] = [];
		for (const wanted of terms.assets) {
			const template = forInteractiveSend(
				wanted.assetId,
				wanted.amount,
				{
					pubKey: channelFundingScriptKey(
						terms.assets.length > 1 ? wanted.assetId : undefined
					)
				},
				0n,
				0n,
				0,
				{ pubKey: NUMS_KEY, family: 0, index: 0 },
				1,
				this.hrp
			);
			const funded = await createFundedPacketWithInputs(
				template,
				chosen.filter((input) =>
					assetId(input.proof.asset).equals(wanted.assetId)
				),
				this.cfg.keyRing
			);
			for (const packet of funded) {
				for (const output of packet.outputs) {
					output.anchorOutputBip32Derivation = [];
					output.anchorOutputTaprootBip32Derivation = [];
					if (output.anchorOutputIndex !== 0) {
						output.anchorOutputIndex = 1;
						setAnchorInternalKey(
							output,
							toPsbtKeyDescriptor(changeKey),
							hdCoinType(this.hrp)
						);
					}
				}
				prepareOutputAssets(packet);
				active.push(packet);
			}
		}
		const anchors = new Set(selected.map((record) => record.anchorOutPoint));
		const anchored = all.filter((record) => anchors.has(record.anchorOutPoint));
		for (const record of anchored)
			if (record.reservedBy && record.reservedBy !== owner)
				fail(E.Conflict, 'funding anchor is reserved by another operation');
		const commitments = new Map<string, TapCommitment>();
		for (const anchor of anchors) {
			const commitment = TapCommitment.fromAssets(
				2,
				anchored
					.filter((record) => record.anchorOutPoint === anchor)
					.map((record) => decodeAsset(unhex(record.asset)))
			);
			commitment.mergeAltLeaves(
				chosen.find(
					(input) => formatOutPoint(proofOutPoint(input.proof)) === anchor
				)!.proof.altLeaves
			);
			commitments.set(anchorOutPointKey(parseOutPoint(anchor)), commitment);
		}
		const passive = await createPassiveAssets(
			this.cfg.keyRing,
			active,
			commitments,
			async (a, outpoint) => {
				const record = anchored.find(
					(value) =>
						value.anchorOutPoint === formatOutPoint(outpoint) &&
						value.assetId === hex(assetId(a)) &&
						value.scriptKey === hex(a.scriptKey)
				);
				if (!record)
					return fail(
						E.InvalidProof,
						'co-anchored passive asset provenance is unavailable'
					);
				const proof = fileLastProof(await this.file(record));
				return {
					proof,
					...(isPrunable(proof.asset)
						? {}
						: { scriptKey: this.derivation(record) })
				};
			}
		);
		flow.inputs = anchored;
		flow.activePackets = active.length;
		flow.packets = [...active, ...passive.packets].map((packet) =>
			hex(encodePacket(packet))
		);
		flow.pruned = [...passive.prunedAssets].map(([anchor, assets]) => ({
			anchor,
			assets: assets.map((a) => hex(encodeAsset(a)))
		}));
		flow.stage = 'selected';
		this.save(flow);
	}
	private async signPackets(flow: Flow): Promise<void> {
		const records = flow.inputs.filter(
			(record) => !isPrunable(decodeAsset(unhex(record.asset)))
		);
		const owner = `funding:${flow.id}`;
		if (!(await this.cfg.stores.assets.reserveAssets!(owner, records)))
			fail(
				E.Conflict,
				'funding assets changed or were reserved by another operation'
			);
		const packets = this.packets(flow);
		const anchors = new Set<string>();
		for (const packet of packets)
			for (const input of packet.inputs) {
				const anchor = formatOutPoint(input.prevId.outPoint);
				if (anchors.has(anchor)) continue;
				if (
					!(await this.cfg.chain.isAnchorUnspent(
						input.prevId.outPoint,
						input.anchor.pkScript
					))
				)
					fail(E.InvalidState, 'reserved funding anchor is spent');
				anchors.add(anchor);
				await this.cfg.wallet.protectAnchor?.(anchor);
			}
		for (const packet of packets)
			await signVirtualTransaction(packet, this.cfg.signer);
		const { terms } = decode<FundingWalletRequest>(flow.request);
		createOutputCommitments(packets, {
			noSTXOProofs: !terms.stxo,
			spenderLeaves: terms.spender
		});
		validateSplitRootLocators(packets);
		const ownership: Proof[] = [];
		for (const packet of packets.slice(0, flow.activePackets))
			for (const input of packet.inputs) {
				const record = flow.inputs.find(
					(a) =>
						a.anchorOutPoint === formatOutPoint(input.prevId.outPoint) &&
						a.assetId === hex(input.prevId.id) &&
						a.scriptKey === hex(input.prevId.scriptKey)
				)!;
				if (!input.proof)
					fail(E.InvalidProof, 'funding input proof is missing');
				ownership.push(
					await signFundingOwnershipProof(input.proof!, {
						chainParamsHrp: this.hrp,
						signer: this.cfg.signer,
						scriptKeyDerivation: this.derivation(record)
					})
				);
			}
		flow.packets = packets.map((packet) => hex(encodePacket(packet)));
		flow.ownership = ownership.map((p) => hex(encodeProof(p)));
		flow.stage = 'signed';
		this.save(flow);
	}
	/** Native open/accept negotiation must already have been persisted by the controller. */
	async fund(id: Buffer): Promise<FundingWalletSnapshot> {
		return this.locked(hex(id), async () => {
			const flow = this.load(id);
			if (flow.stage === 'offered' || flow.stage === 'confirmed')
				return this.get(id);
			const state = this.cfg.funding.get(id);
			if (
				!state.negotiation ||
				![
					'negotiated',
					'funding-created',
					'committed',
					'broadcasting',
					'broadcast'
				].includes(state.phase)
			)
				fail(E.InvalidState, 'native channel keys have not been negotiated');
			await this.cfg.funding.waitForPhase(id, [state.phase], 1);
			if (flow.stage === 'proposed') await this.fundAnchor(flow);
			if (flow.stage === 'funded') {
				const transaction = await this.cfg.wallet.signTransfer(flow.psbt!);
				this.checkSigned(flow, transaction);
				flow.signedTx = hex(encodeTx(transaction));
				flow.stage = 'signed-anchor';
				this.save(flow);
			}
			if (flow.stage !== 'signed-anchor')
				fail(E.InvalidState, 'funding wallet is not ready to offer an anchor');
			const outputs = this.suffixes(
				flow,
				provisionalBlock(decodeTx(unhex(flow.signedTx!)))
			);
			flow.fundingOutputs = hex(encodeAssetOutputList(outputs));
			this.save(flow);
			await this.cfg.funding.sendFundingCreated(id, {
				outputs,
				signedAnchor: decodeTx(unhex(flow.signedTx!))
			});
			flow.stage = 'offered';
			this.save(flow);
			return this.get(id);
		});
	}
	private async fundAnchor(flow: Flow): Promise<void> {
		const request = decode<FundingWalletRequest>(flow.request);
		const negotiation = this.cfg.funding.get(unhex(flow.id)).negotiation!;
		const packets = this.packets(flow);
		for (const packet of packets)
			for (const output of packet.outputs)
				if (output.anchorOutputIndex === 0) {
					output.anchorOutputInternalKey = Buffer.from(
						negotiation.fundingInternalKey
					);
					output.anchorOutputBip32Derivation = [];
					output.anchorOutputTaprootBip32Derivation = [];
				}
		const commitments = createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const template = prepareAnchoringTemplate(packets);
		template.tx.txOut[0].value = request.fundingSatoshis;
		for (const packet of packets)
			updateTaprootOutputKeys(template, packet, commitments);
		if (!template.tx.txOut[0].pkScript.equals(negotiation.fundingScript))
			fail(
				E.Conflict,
				'negotiated native funding script differs from asset commitment'
			);
		validateAnchorInputs(
			template,
			packets,
			new Map(
				flow.pruned.map((item) => [
					item.anchor,
					item.assets.map((a) => decodeAsset(unhex(a)))
				])
			)
		);
		validateAnchorOutputs(template, packets);
		const fixed = decodeTx(encodeTx(template.tx));
		await this.cfg.wallet.releaseFunding?.(`funding:${flow.id}`);
		const funded = await this.cfg.wallet.fundTransfer(
			template,
			request.feeRate,
			`funding:${flow.id}`
		);
		if (
			fixed.version !== funded.template.tx.version ||
			fixed.lockTime !== funded.template.tx.lockTime
		)
			fail(
				E.Conflict,
				'wallet changed funding transaction version or lock time'
			);
		for (let i = 0; i < fixed.txOut.length; i++)
			if (
				funded.template.tx.txOut[i]?.value !== fixed.txOut[i].value ||
				!funded.template.tx.txOut[i].pkScript.equals(fixed.txOut[i].pkScript)
			)
				fail(E.Conflict, 'wallet moved or changed a fixed funding output');
		for (let i = 0; i < fixed.txIn.length; i++)
			if (
				!funded.template.tx.txIn[i] ||
				formatOutPoint(funded.template.tx.txIn[i].prevOut) !==
					formatOutPoint(fixed.txIn[i].prevOut) ||
				funded.template.tx.txIn[i].sequence !== fixed.txIn[i].sequence
			)
				fail(E.Conflict, 'wallet moved or changed an asset input');
		validateAnchorOutputs(funded.template, packets);
		flow.packets = packets.map((packet) => hex(encodePacket(packet)));
		flow.template = encode(funded.template);
		flow.psbt = funded.psbt;
		flow.stage = 'funded';
		this.save(flow);
	}
	private checkSigned(flow: Flow, signed: MsgTx): void {
		const template = decode<AnchorTemplate>(flow.template!);
		const before = template.tx;
		if (
			signed.version !== before.version ||
			signed.lockTime !== before.lockTime ||
			signed.txIn.length !== before.txIn.length ||
			signed.txOut.length !== before.txOut.length
		)
			fail(E.Conflict, 'signed funding transaction changed');
		for (let i = 0; i < before.txOut.length; i++)
			if (
				signed.txOut[i].value !== before.txOut[i].value ||
				!signed.txOut[i].pkScript.equals(before.txOut[i].pkScript)
			)
				fail(E.Conflict, 'signed funding output changed');
		const anchors = new Set(
			this.packets(flow).flatMap((packet) =>
				packet.inputs.map((input) => formatOutPoint(input.prevId.outPoint))
			)
		);
		for (let i = 0; i < before.txIn.length; i++) {
			const a = before.txIn[i],
				b = signed.txIn[i];
			if (
				formatOutPoint(a.prevOut) !== formatOutPoint(b.prevOut) ||
				a.sequence !== b.sequence ||
				(a.signatureScript.length &&
					!a.signatureScript.equals(b.signatureScript)) ||
				(anchors.has(formatOutPoint(a.prevOut)) && b.signatureScript.length) ||
				(!b.witness.length && !b.signatureScript.length)
			)
				fail(E.Conflict, 'signed funding input changed or is unsigned');
		}
		validateAnchorOutputs({ ...template, tx: signed }, this.packets(flow));
	}
	private suffixes(flow: Flow, block: AnchorBlock): AssetOutput[] {
		const packets = this.packets(flow);
		const commitments = createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const template = decode<AnchorTemplate>(flow.template!);
		const request = decode<FundingWalletRequest>(flow.request);
		return packets.slice(0, flow.activePackets).map((packet) => {
			const index = packet.outputs.findIndex(
				(output) => output.anchorOutputIndex === 0
			);
			const p = createProofSuffix({
				finalTx: decodeTx(unhex(flow.signedTx!)),
				template,
				block,
				vPkt: packet,
				outputCommitments: commitments,
				outIndex: index,
				allPackets: packets,
				noSTXOProofs: !request.terms.stxo
			});
			return { assetId: assetId(p.asset), amount: p.asset.amount, proof: p };
		});
	}
	/** Confirm through the chain backend and retain full provenance for every output. */
	async confirm(id: Buffer): Promise<FundingWalletSnapshot> {
		return this.locked(hex(id), async () => {
			const flow = this.load(id);
			if (!flow.signedTx || !['offered', 'confirmed'].includes(flow.stage))
				fail(
					E.InvalidState,
					'funding transaction has not been offered to the native host'
				);
			const transaction = decodeTx(unhex(flow.signedTx!));
			const block = await this.cfg.chain.waitForConfirmation(transaction);
			await this.cfg.chain.verifyHeader(block.header, block.height);
			const fundingOutputs = this.suffixes(flow, block);
			const packets = this.packets(flow);
			const commitments = createOutputCommitments(packets, {
				noSTXOProofs: true
			});
			const template = decode<AnchorTemplate>(flow.template!);
			const { terms } = decode<FundingWalletRequest>(flow.request);
			const results: { record: OwnedAssetRecord; file: Buffer }[] = [];
			for (const packet of packets) {
				const files: File[] = [];
				for (const input of packet.inputs) {
					const prior = flow.inputs.find(
						(record) =>
							record.anchorOutPoint === formatOutPoint(input.prevId.outPoint) &&
							record.assetId === hex(input.prevId.id) &&
							record.scriptKey === hex(input.prevId.scriptKey)
					);
					if (!prior) fail(E.InvalidProof, 'funding history input is missing');
					files.push(await this.file(prior!));
				}
				for (let index = 0; index < packet.outputs.length; index++) {
					const output = packet.outputs[index];
					const p = createProofSuffix({
						finalTx: transaction,
						template,
						block,
						vPkt: packet,
						outputCommitments: commitments,
						outIndex: index,
						additionalInputs: files.slice(1),
						allPackets: packets,
						noSTXOProofs: !terms.stxo
					});
					const file = decodeFile(encodeFile(files[0]));
					appendProof(file, p);
					await verifyFile(file, this.freighter.verifierContext());
					const loc = locator(p);
					const prior = flow.inputs.find(
						(record) =>
							record.assetId === loc.assetId &&
							record.scriptKey === loc.scriptKey
					);
					const script = output.scriptKey.tweakedScriptKey?.rawKey;
					const anchor = output.anchorOutputBip32Derivation[0];
					const scriptKeyDescriptor = script
						? keyRecord(fromPsbtKeyDescriptor(script))
						: prior?.scriptKeyDescriptor;
					const anchorKeyDescriptor = anchor
						? keyRecord(
								fromPsbtKeyDescriptor(keyDescFromBip32Derivation(anchor))
						  )
						: undefined;
					results.push({
						file: encodeFile(file),
						record: {
							...loc,
							name: p.asset.genesis.tag,
							type: p.asset.genesis.type,
							amount: p.asset.amount.toString(),
							asset: hex(encodeAsset(p.asset)),
							scriptKeyDescriptor,
							anchorKeyDescriptor,
							watchOnly: !scriptKeyDescriptor || !anchorKeyDescriptor,
							spent: isBurn(p.asset) || isUnSpendable(p.asset),
							...(output.scriptKey.tweakedScriptKey?.tweak.length
								? {
										scriptKeyTweak: hex(output.scriptKey.tweakedScriptKey.tweak)
								  }
								: prior?.scriptKeyTweak
								? { scriptKeyTweak: prior.scriptKeyTweak }
								: {})
						}
					});
				}
			}
			await this.cfg.funding.confirm(id, fundingOutputs);
			for (const result of results)
				await this.cfg.stores.proofs.putProofFile(
					result.record.assetId,
					result.record.scriptKey,
					result.file,
					result.record.anchorOutPoint
				);
			for (const input of flow.inputs)
				await this.cfg.stores.assets.putAsset({
					...input,
					spent: true,
					reservedBy: undefined
				});
			for (const result of results)
				await this.cfg.stores.assets.putAsset(result.record);
			const resulting = new Set(
				results.map((result) => recordKey(result.record))
			);
			for (const record of await this.cfg.stores.assets.listAssets())
				if (
					resulting.has(recordKey(record)) &&
					!record.watchOnly &&
					!record.spent
				)
					await this.cfg.wallet.protectAnchor?.(record.anchorOutPoint);
			for (const anchor of new Set(
				flow.inputs.map((record) => record.anchorOutPoint)
			))
				await this.cfg.wallet.releaseAnchor?.(anchor);
			await this.cfg.wallet.releaseFunding?.(`funding:${flow.id}`);
			await this.cfg.stores.anchors.putAnchor({
				id: `funding:${flow.id}`,
				signedTx: flow.signedTx!,
				confirmed: true
			});
			flow.fundingOutputs = hex(encodeAssetOutputList(fundingOutputs));
			flow.stage = 'confirmed';
			this.save(flow);
			return this.get(id);
		});
	}
	/** A persisted signed transaction is never unlocked by timeout or cancellation. */
	async cancel(id: Buffer): Promise<FundingWalletSnapshot> {
		return this.locked(hex(id), async () => {
			const flow = this.load(id);
			if (flow.stage === 'cancelled') return this.get(id);
			if (flow.signedTx)
				fail(
					E.InvalidState,
					'signed funding inputs must remain reserved until chain resolution'
				);
			flow.stage = 'cancelling';
			this.save(flow);
			const expected = flow.inputs.filter(
				(record) => !isPrunable(decodeAsset(unhex(record.asset)))
			);
			if (expected.length) {
				if (!this.cfg.stores.assets.releaseAssets)
					fail(
						E.InvalidState,
						'asset store cannot release reservations; funding inputs remain reserved'
					);
				if (
					!(await this.cfg.stores.assets.releaseAssets!(
						`funding:${flow.id}`,
						expected
					))
				)
					fail(
						E.Conflict,
						'funding reservation ownership changed; inputs remain reserved'
					);
			}
			await this.cfg.wallet.releaseFunding?.(`funding:${flow.id}`);
			flow.stage = 'cancelled';
			this.save(flow);
			return this.get(id);
		});
	}
}
