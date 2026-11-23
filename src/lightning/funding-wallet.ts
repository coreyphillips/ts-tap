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
import { TapError, WalletErrorCode, type TapErrorCode } from '../errors';
import { expectLength, U64_MAX } from '../encoding';
import { parseCompressedPubKey } from '../crypto/keys';
import {
	fromPsbtKeyDescriptor,
	toPsbtKeyDescriptor,
	type AssetSigner,
	type KeyRing
} from '../keychain';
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
	type AnchorBlock,
	type VerifierContext
} from '../proof';
import { TapHrp, type TapNetwork } from '../address';
import {
	keyFromRecord,
	keyRecord,
	refreshChainInclusion,
	ReorgRepair,
	type FlowLock,
	type MintStores,
	type OwnedAssetRecord
} from '../tapgarden';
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
import type {
	FundedTransfer,
	ProofLocator,
	TransferChain,
	TransferWallet
} from '../tapfreighter';
import { channelFundingScriptKey } from '../tapchannel/scripts';
import {
	decodeAssetOutputList,
	encodeAssetOutputList,
	type AssetOutput
} from '../tapchannelmsg';
import {
	nestedWitnessProgram,
	withoutWitnesses,
	type FundingController
} from './funding';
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
	/** Fee rate of the funding transaction, in sat/vB. */
	feeRate: number;
	/** Value of the channel's funding output, in sats. */
	fundingSatoshis: bigint;
	/** The most the funding transaction may pay in miner fee, in sats. */
	maxFee?: bigint;
}
/**
 * The wallet a {@link FundingWallet} funds channels from. Give it the same
 * `stores`, `lock`, key ring, signer, wallet and chain as the Freighter of
 * that wallet, and that Freighter's `verifierContext()`.
 */
export interface FundingWalletConfig {
	funding: FundingController;
	/** Where each funding flow is kept between its steps. */
	stateStore: LightningStore;
	keyRing: KeyRing;
	signer: AssetSigner;
	wallet: TransferWallet;
	chain: TransferChain;
	/**
	 * The wallet's asset and proof stores. They must have reserveAssets,
	 * releaseAssets and commitAssetTransition.
	 */
	stores: MintStores;
	/** What proofs are verified against: the Freighter's `verifierContext()`. */
	verifierContext: VerifierContext;
	/**
	 * The lock the wallet's Minter and Freighter use. Selection, reservation
	 * and the write of a confirmed funding run under its `wallet` scope, so
	 * a send cannot select the same assets. Each flow runs under
	 * `funding:<pending channel ID>`. The `wallet` scope is never held while
	 * a message to the peer is awaited.
	 */
	lock: FlowLock;
	network: TapNetwork;
	/** Overrides the Taproot Asset address prefix of `network`. */
	hrp?: string;
	/**
	 * Asked about what the wallet funded, before anything is signed and
	 * before the peer is offered anything. A throw gives the funding back to
	 * the wallet and fails `fund` with what was thrown: a host uses it to
	 * refuse a funding transaction it could not hand to its node.
	 */
	checkFunded?: (funded: FundedTransfer) => void | Promise<void>;
}
export interface FundingWalletSnapshot extends FundingWalletRequest {
	stage: FundingWalletStage;
	inputs: OwnedAssetRecord[];
	packets: VPacket[];
	/**
	 * The funding transaction as this wallet signed it. Signing binds
	 * nothing: the peer is shown the transaction without its witnesses, and
	 * the flow can be cancelled until the peer's commitment is on record.
	 */
	signedAnchor?: MsgTx;
	/**
	 * The funded PSBT the transaction was signed from, base64. It names the
	 * output each input spends, which a host needs to show its node that
	 * every input is a witness spend without showing it a witness.
	 */
	psbt?: string;
	fundingOutputs: AssetOutput[];
	/** Why a signed funding was given up, once it was proven unable to confirm. */
	abandoned?: string;
}
/** The proof that a signed funding transaction can never confirm. */
export interface FundingConflict {
	/** Another transaction that spends an input of the funding transaction. */
	conflict: MsgTx;
	/** How deep `conflict` must be buried. The depth the wallet takes as final. */
	minConfirmations: number;
	/** Kept with the flow. A description of the conflict when left out. */
	reason?: string;
}
/**
 * What brings the asset outputs of a signed funding transaction into the
 * on-chain records with no flow on record, as after a restore from a
 * backup: the virtual packets and the anchor template the transaction was
 * built from. It signs nothing, opens nothing and can publish nothing: all
 * it yields is proofs of outputs a confirmed transaction made, each of
 * which is verified before it is stored. A backup may carry it.
 */
export interface FundingChangeRecord {
	version: 1;
	/** Hex of the pending channel ID, which names the reservation. */
	pendingChannelId: string;
	/** The funding transaction's ID, as a block explorer shows it. */
	fundingTxid: string;
	stxo: boolean;
	template: string;
	packets: string[];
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
	abandoned?: string;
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
const fail = (code: TapErrorCode, message: string): never => {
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
/**
 * A saved request in one form: its fields in one order, and no empty list
 * of unknown records. The terms a controller reads back from its store
 * name the same open as the terms it was first given, though their fields
 * come back in another order, each asset with an empty list it was
 * written without, and a display of no decimals where none was named.
 */
const canonical = (saved: string): string => {
	const ordered = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(ordered);
		if (!value || typeof value !== 'object') return value;
		const fields = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(fields).sort()) {
			const item = fields[key];
			if (key === 'unknownRecords' && Array.isArray(item) && !item.length)
				continue;
			out[key] = ordered(item);
		}
		return out;
	};
	const request = JSON.parse(saved) as { terms?: Record<string, unknown> };
	// Terms that name no display are terms of no decimals: that is how a
	// controller reads them back.
	if (request.terms && request.terms.decimalDisplay === undefined)
		request.terms.decimalDisplay = 0;
	return JSON.stringify(ordered(request));
};
const recordKey = (
	record: Pick<OwnedAssetRecord, 'assetId' | 'scriptKey' | 'anchorOutPoint'>
): string => `${record.assetId}:${record.scriptKey}:${record.anchorOutPoint}`;
const ownerOf = (id: string): string => `funding:${id}`;
const displayHash = (hash: Buffer): string =>
	Buffer.from(hash).reverse().toString('hex');
/** The records of a flow that can be spent, and so are reserved for it. */
const spendable = (records: readonly OwnedAssetRecord[]): OwnedAssetRecord[] =>
	records.filter((record) => !isPrunable(decodeAsset(unhex(record.asset))));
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
 * The wallet side of funding a channel with assets, around a
 * {@link FundingController}. It selects and reserves the assets, with every
 * other asset in the Bitcoin outputs they sit in, keeps passive assets and
 * change, signs, and never broadcasts: the host does, once it holds the
 * peer's commitment signatures. Every step is stored before the next, so
 * each method can be called again after a restart.
 */
export class FundingWallet {
	private readonly hrp: string;
	constructor(private readonly cfg: FundingWalletConfig) {
		this.hrp = cfg.hrp ?? TapHrp[cfg.network];
		if (!this.hrp) fail(E.InvalidState, 'unknown network');
		if (
			!cfg.stores.assets.reserveAssets ||
			!cfg.stores.assets.releaseAssets ||
			!cfg.stores.commitAssetTransition
		)
			fail(
				E.InvalidState,
				'funding requires stores with reserveAssets, releaseAssets and commitAssetTransition'
			);
	}
	/** One step of one flow at a time, under the lock the wallet shares. */
	private locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
		return this.cfg.lock(ownerOf(id), operation);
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
			...(flow.psbt ? { psbt: flow.psbt } : {}),
			fundingOutputs: flow.fundingOutputs
				? decodeAssetOutputList(unhex(flow.fundingOutputs))
				: [],
			...(flow.abandoned === undefined ? {} : { abandoned: flow.abandoned })
		};
	}
	list(): FundingWalletSnapshot[] {
		const ids = this.cfg.stateStore.transaction((tx) =>
			tx.keys(PREFIX).map((key) => unhex(key.slice(PREFIX.length)))
		);
		return ids.map((id) => this.get(id));
	}
	/**
	 * The record's stored proof file, verified. With `refresh`, a file that
	 * does not verify because a proof of it names a block that left the best
	 * chain moves to the block that holds that proof's anchor transaction now
	 * (`refreshChainInclusion`), is verified, and is stored again as the
	 * reorg repair stores one: under the wallet's lock, and only over the
	 * bytes it was read from. The next read finds it moved.
	 */
	private async file(record: OwnedAssetRecord, refresh = false): Promise<File> {
		const get = (): Promise<Buffer | undefined> =>
			this.cfg.stores.proofs.getProofFile(
				record.assetId,
				record.scriptKey,
				record.anchorOutPoint
			);
		const raw = await get();
		if (!raw)
			return fail(E.InvalidProof, 'funding input provenance is missing');
		const file = decodeFile(raw);
		let moved = false;
		try {
			await verifyFile(file, this.cfg.verifierContext);
		} catch (error) {
			if (
				!refresh ||
				!(await refreshChainInclusion(this.cfg.chain, { files: [file] }))
			)
				throw error;
			await verifyFile(file, this.cfg.verifierContext);
			moved = true;
		}
		const proof = fileLastProof(file);
		if (
			recordKey(locator(proof)) !== recordKey(record) ||
			!encodeAsset(proof.asset).equals(unhex(record.asset)) ||
			proof.asset.amount.toString() !== record.amount
		)
			fail(E.InvalidProof, 'funding asset record differs from its provenance');
		if (moved)
			await this.cfg.lock('wallet', async () => {
				if ((await get())?.equals(raw))
					await this.cfg.stores.proofs.putProofFile(
						record.assetId,
						record.scriptKey,
						encodeFile(file),
						record.anchorOutPoint
					);
			});
		return file;
	}
	/**
	 * The verified file of a record that selection may take, or undefined
	 * when a proof of it names a block that left the best chain. The peer
	 * and a universe refuse such a proof, so the record is passed over until
	 * the reorg repair moves it. Any other failure fails the selection.
	 */
	private async selectable(
		record: OwnedAssetRecord
	): Promise<File | undefined> {
		try {
			return await this.file(record);
		} catch (error) {
			let stale = false;
			try {
				const raw = await this.cfg.stores.proofs.getProofFile(
					record.assetId,
					record.scriptKey,
					record.anchorOutPoint
				);
				stale =
					!!raw &&
					(await new ReorgRepair(this.cfg.chain, 1).offBestChain(
						decodeFile(raw)
					));
			} catch {
				// Not shown to be stale: the first failure stands.
			}
			if (stale) return undefined;
			throw error;
		}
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
			request.fundingSatoshis > 21_000_000n * 100_000_000n ||
			(request.maxFee !== undefined &&
				(typeof request.maxFee !== 'bigint' || request.maxFee <= 0n))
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
				// By value: a retry after a restart hands over the terms as
				// the controller's store gives them back.
				if (canonical(flow.request) !== canonical(savedRequest))
					throw new TapError(E.Conflict, 'funding wallet terms changed', {
						details: { reason: 'funding-terms-changed' }
					});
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
			// Selection and reservation exclude a send's, and end before any
			// message goes to the peer.
			if (flow.stage === 'queued')
				await this.cfg.lock('wallet', () => this.select(flow));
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

	private async select(flow: Flow): Promise<void> {
		const { terms } = decode<FundingWalletRequest>(flow.request);
		const owner = ownerOf(flow.id);
		const all = await this.cfg.stores.assets.listAssets();
		const selected: OwnedAssetRecord[] = [];
		const files = new Map<OwnedAssetRecord, File>();
		for (const wanted of terms.assets) {
			let total = 0n;
			let stale = 0n;
			for (const record of all) {
				if (
					record.assetId !== hex(wanted.assetId) ||
					record.spent ||
					record.watchOnly ||
					(record.reservedBy && record.reservedBy !== owner) ||
					isPrunable(decodeAsset(unhex(record.asset)))
				)
					continue;
				// Verified as it is taken: a wallet checks the proofs of what it
				// funds with, and of what it passes over, no others.
				const file = await this.selectable(record);
				if (!file) {
					stale += BigInt(record.amount);
					continue;
				}
				files.set(record, file);
				selected.push(record);
				total += BigInt(record.amount);
				if (total >= wanted.amount) break;
			}
			if (total < wanted.amount)
				fail(
					E.AssetMismatch,
					stale
						? `insufficient spendable assets for channel funding: ${stale} more are held by proofs that name a block that left the best chain, until the reorg repair moves them`
						: 'insufficient spendable assets for channel funding'
				);
		}
		const chosen: FundingInput[] = [];
		for (const record of selected) {
			const input = fileLastProof(files.get(record)!);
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
		// Reserved before the selection is stored: a flow found at 'selected'
		// holds its inputs, and a crash in between selects the same again.
		if (
			!(await this.cfg.stores.assets.reserveAssets!(
				owner,
				spendable(anchored),
				Date.now()
			))
		)
			fail(
				E.Conflict,
				'funding assets changed or were reserved by another operation'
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
		// Still held: reserving again is a check, and changes nothing.
		if (
			!(await this.cfg.stores.assets.reserveAssets!(
				ownerOf(flow.id),
				spendable(flow.inputs)
			))
		)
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
	/**
	 * Funds and signs the transaction, and offers the peer its proofs. Native
	 * open/accept negotiation must already have been persisted by the
	 * controller.
	 *
	 * The proofs offered carry the transaction without its witnesses, as
	 * tapd's do. The peer has signed no commitment at this point, so the
	 * signed transaction stays here: it leaves through the controller's
	 * `broadcast`, which waits for the peer's commitment.
	 */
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
			const shown = withoutWitnesses(decodeTx(unhex(flow.signedTx!)));
			const outputs = this.suffixes(flow, provisionalBlock(shown), shown);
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
		const owner = ownerOf(flow.id);
		// A funding left by a step that did not get to store it is given back.
		await this.cfg.wallet.releaseFunding?.(owner);
		const funded = await this.cfg.wallet.fundTransfer(
			template,
			request.feeRate,
			owner,
			// A channel's funding is spent from before it confirms: its ID
			// must not depend on its signatures, so only native witness
			// coins may fund it.
			{
				nativeWitnessOnly: true,
				...(request.maxFee !== undefined ? { maxFee: request.maxFee } : {})
			}
		);
		// The wallet may not enforce the ceiling, so its report is checked
		// here, before anything is signed.
		if (
			request.maxFee !== undefined &&
			(funded.fee === undefined || funded.fee > request.maxFee)
		) {
			await this.cfg.wallet.releaseFunding?.(owner);
			fail(
				WalletErrorCode.FeeAboveLimit,
				funded.fee === undefined
					? `the wallet reported no fee to hold to ${request.maxFee} sat`
					: `fee of ${funded.fee} sat is above the ${request.maxFee} sat limit`
			);
		}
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
		if (this.cfg.checkFunded) {
			try {
				await this.cfg.checkFunded(funded);
			} catch (error) {
				await this.cfg.wallet.releaseFunding?.(owner);
				throw error;
			}
		}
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
				// A witness spend only: a signature in the script signature
				// would change the transaction ID and could not be withheld.
				!b.witness.length ||
				(b.signatureScript.length > 0 &&
					!nestedWitnessProgram(b.signatureScript))
			)
				fail(E.Conflict, 'signed funding input changed or is unsigned');
		}
		validateAnchorOutputs({ ...template, tx: signed }, this.packets(flow));
	}
	private suffixes(
		flow: Flow,
		block: AnchorBlock,
		finalTx: MsgTx = decodeTx(unhex(flow.signedTx!))
	): AssetOutput[] {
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
				finalTx,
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
	/**
	 * The record and the whole proof file of every output the packets made,
	 * as the confirmed transaction anchors them. Each file is verified.
	 */
	private async transitionOutputs(
		parts: {
			packets: VPacket[];
			template: AnchorTemplate;
			stxo: boolean;
			inputs: readonly OwnedAssetRecord[];
		},
		transaction: MsgTx,
		block: AnchorBlock
	): Promise<{ record: OwnedAssetRecord; file: Buffer }[]> {
		const { packets, template } = parts;
		const commitments = createOutputCommitments(packets, {
			noSTXOProofs: true
		});
		const results: { record: OwnedAssetRecord; file: Buffer }[] = [];
		for (const packet of packets) {
			const files: File[] = [];
			for (const input of packet.inputs) {
				const prior = parts.inputs.find(
					(record) =>
						record.anchorOutPoint === formatOutPoint(input.prevId.outPoint) &&
						record.assetId === hex(input.prevId.id) &&
						record.scriptKey === hex(input.prevId.scriptKey)
				);
				if (!prior) fail(E.InvalidProof, 'funding history input is missing');
				files.push(await this.file(prior!, true));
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
					noSTXOProofs: !parts.stxo
				});
				const file = decodeFile(encodeFile(files[0]));
				appendProof(file, p);
				await verifyFile(file, this.cfg.verifierContext);
				const loc = locator(p);
				const prior = parts.inputs.find(
					(record) =>
						record.assetId === loc.assetId && record.scriptKey === loc.scriptKey
				);
				const script = output.scriptKey.tweakedScriptKey?.rawKey;
				const anchor = output.anchorOutputBip32Derivation[0];
				const scriptKeyDescriptor = script
					? keyRecord(fromPsbtKeyDescriptor(script))
					: prior?.scriptKeyDescriptor;
				const anchorKeyDescriptor = anchor
					? keyRecord(fromPsbtKeyDescriptor(keyDescFromBip32Derivation(anchor)))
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
		return results;
	}
	/**
	 * What a backup may carry of a signed funding so that its asset change
	 * is not lost with the flow: see `FundingChangeRecord`. Undefined while
	 * the funding is not signed.
	 */
	changeRecord(id: Buffer): FundingChangeRecord | undefined {
		const flow = this.load(id);
		if (!flow.signedTx || !flow.template) return undefined;
		const { terms } = decode<FundingWalletRequest>(flow.request);
		return {
			version: 1,
			pendingChannelId: flow.id,
			fundingTxid: displayHash(txid(decodeTx(unhex(flow.signedTx)))),
			stxo: !!terms.stxo,
			template: flow.template,
			packets: [...flow.packets]
		};
	}
	/**
	 * Stores what a confirmed funding transaction did to the on-chain
	 * records when this wallet holds no flow for it, as after a restore:
	 * the inputs it reserved are marked spent, and every asset output it
	 * made, the change among them, is stored with its whole proof file. One
	 * write. `transaction` is the funding transaction as the chain has it,
	 * and it must be buried `minConfirmations` deep on the best chain.
	 * Resolves to the records stored. A repeat changes nothing. An input
	 * whose proof names a block that left the best chain is moved first, as
	 * `confirm` moves one.
	 */
	async restoreTransition(
		record: FundingChangeRecord,
		transaction: MsgTx,
		minConfirmations = 1
	): Promise<OwnedAssetRecord[]> {
		if (
			record?.version !== 1 ||
			typeof record.pendingChannelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(record.pendingChannelId) ||
			!Array.isArray(record.packets) ||
			typeof record.template !== 'string'
		)
			return fail(E.InvalidState, 'unknown funding change record');
		if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 1)
			fail(E.InvalidState, 'invalid confirmation depth');
		return this.locked(record.pendingChannelId, async () => {
			if (displayHash(txid(transaction)) !== record.fundingTxid)
				fail(
					E.InvalidState,
					'the transaction is not the funding transaction on record'
				);
			const block = await this.cfg.chain.waitForConfirmation(
				transaction,
				minConfirmations
			);
			await this.cfg.chain.verifyHeader(block.header, block.height);
			const packets = record.packets.map((packet) =>
				decodePacket(unhex(packet))
			);
			const anchors = new Set(
				packets.flatMap((packet) =>
					packet.inputs.map((input) => formatOutPoint(input.prevId.outPoint))
				)
			);
			const inputs = (await this.cfg.stores.assets.listAssets()).filter(
				(item) => anchors.has(item.anchorOutPoint)
			);
			const results = await this.transitionOutputs(
				{
					packets,
					template: decode<AnchorTemplate>(record.template),
					stxo: !!record.stxo,
					inputs
				},
				transaction,
				block
			);
			const owner = ownerOf(record.pendingChannelId);
			const committed = await this.cfg.lock('wallet', () =>
				this.cfg.stores.commitAssetTransition!({
					reservationId: owner,
					inputs: spendable(inputs),
					outputs: results
				})
			);
			if (!committed)
				fail(
					E.Conflict,
					'the on-chain records changed before the funding outputs were stored'
				);
			for (const { record: made } of results)
				if (!made.watchOnly && !made.spent)
					await this.cfg.wallet.protectAnchor?.(made.anchorOutPoint);
			for (const anchor of anchors)
				await this.cfg.wallet.releaseAnchor?.(anchor);
			await this.cfg.wallet.releaseFunding?.(owner);
			return results.map((item) => item.record);
		});
	}
	/**
	 * Confirm through the chain backend and retain full provenance for every
	 * output. An input whose stored proof names a block that left the best
	 * chain, as after a reorg its history went through while the funding
	 * waited, is moved to the block that holds its anchor transaction now
	 * and stored so, in the wallet's proof store and with the controller's
	 * flow: the funding transaction confirmed, so that transaction is in a
	 * block. A proof whose block is on the best chain is not touched.
	 *
	 * The books are written before the controller takes the funding as
	 * confirmed, so a confirmation that fails on the way leaves the flow to
	 * be confirmed again, from wherever it stopped: every step repeats and
	 * changes nothing.
	 */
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
			const { terms } = decode<FundingWalletRequest>(flow.request);
			const results = await this.transitionOutputs(
				{
					packets: this.packets(flow),
					template: decode<AnchorTemplate>(flow.template!),
					stxo: !!terms.stxo,
					inputs: flow.inputs
				},
				transaction,
				block
			);
			// Inputs spent, outputs and their proof files stored: one write,
			// under the scope a send selects in. A repeat changes nothing.
			const owner = ownerOf(flow.id);
			const committed = await this.cfg.lock('wallet', () =>
				this.cfg.stores.commitAssetTransition!({
					reservationId: owner,
					inputs: spendable(flow.inputs),
					outputs: results
				})
			);
			if (!committed)
				fail(
					E.Conflict,
					'funding inputs changed before the confirmed funding was stored'
				);
			for (const { record } of results)
				if (!record.watchOnly && !record.spent)
					await this.cfg.wallet.protectAnchor?.(record.anchorOutPoint);
			for (const anchor of new Set(
				flow.inputs.map((record) => record.anchorOutPoint)
			))
				await this.cfg.wallet.releaseAnchor?.(anchor);
			await this.cfg.wallet.releaseFunding?.(owner);
			// The controller takes the funding as confirmed only once the books
			// hold it: a host drives a funding the controller holds active no
			// further, so a commit that failed must leave it unconfirmed there.
			await this.cfg.funding.confirm(id, fundingOutputs, this.cfg.chain);
			flow.fundingOutputs = hex(encodeAssetOutputList(fundingOutputs));
			flow.stage = 'confirmed';
			this.save(flow);
			return this.get(id);
		});
	}
	/**
	 * Gives the funding up and releases what it reserved. Allowed until the
	 * peer's commitment is on record with the controller, whatever was
	 * signed here: the peer was never shown a witness, so only this process
	 * could publish the transaction. The host must see that its own engine
	 * no longer can before it calls this. Once the peer committed, the
	 * transaction may be published and the reservation stays until the
	 * chain resolves it.
	 */
	async cancel(
		id: Buffer,
		reason = 'cancelled'
	): Promise<FundingWalletSnapshot> {
		return this.locked(hex(id), async () => {
			const flow = this.load(id);
			if (flow.stage === 'cancelled') return this.get(id);
			if (flow.stage === 'confirmed')
				fail(E.InvalidState, 'a confirmed funding cannot be cancelled');
			const known = this.cfg.funding
				.list()
				.some((item) => item.terms.pendingChannelId.equals(id));
			if (known ? this.cfg.funding.committed(id) : !!flow.signedTx)
				fail(
					E.InvalidState,
					known
						? 'the peer committed to this funding: its inputs must remain reserved until chain resolution'
						: 'a signed funding with no flow on record must remain reserved until chain resolution'
				);
			// Ended with the controller first: a commitment that arrives from
			// here on is refused, so nothing can publish what is released.
			if (known) await this.cfg.funding.giveUp(id, reason);
			flow.stage = 'cancelling';
			this.save(flow);
			// Only this flow's reservations, and only what is still reserved.
			await this.cfg.stores.assets.releaseAssets!(ownerOf(flow.id));
			await this.cfg.wallet.releaseFunding?.(ownerOf(flow.id));
			flow.stage = 'cancelled';
			this.save(flow);
			return this.get(id);
		});
	}
	/**
	 * Gives up a signed funding that can never confirm, and releases what it
	 * reserved. `cancel` refuses a signed funding, because its transaction
	 * may still confirm. This takes one proof that it cannot: another
	 * transaction that spends one of its inputs, in a block on the best
	 * chain, buried `minConfirmations` deep. Nothing else releases a signed
	 * funding.
	 *
	 * The input the other transaction spent is released with the rest: the
	 * Freighter's `reconcile()` then finds it spent. The controller's record
	 * of the flow ends as failed with the reason. Calling this again carries
	 * a release that was interrupted on to its end.
	 */
	async abandon(
		id: Buffer,
		proof: FundingConflict
	): Promise<FundingWalletSnapshot> {
		return this.locked(hex(id), async () => {
			const flow = this.load(id);
			if (flow.abandoned === undefined) {
				if (!flow.signedTx)
					return fail(
						E.InvalidState,
						'an unsigned funding is cancelled, not abandoned'
					);
				if (flow.stage === 'confirmed')
					fail(E.InvalidState, 'the funding transaction confirmed');
				if (
					!Number.isSafeInteger(proof.minConfirmations) ||
					proof.minConfirmations < 1
				)
					fail(E.InvalidState, 'invalid confirmation depth');
				const signed = decodeTx(unhex(flow.signedTx));
				const other = txid(proof.conflict);
				if (other.equals(txid(signed)))
					fail(
						E.InvalidState,
						'the funding transaction does not conflict with itself'
					);
				const shared = signed.txIn.find((mine) =>
					proof.conflict.txIn.some(
						(theirs) =>
							theirs.prevOut.index === mine.prevOut.index &&
							theirs.prevOut.hash.equals(mine.prevOut.hash)
					)
				);
				if (!shared)
					return fail(
						E.InvalidState,
						'the transaction spends no input of the funding transaction'
					);
				// Resolves only once the transaction is buried that deep, and the
				// header is then checked against the best chain.
				const block = await this.cfg.chain.waitForConfirmation(
					proof.conflict,
					proof.minConfirmations
				);
				await this.cfg.chain.verifyHeader(block.header, block.height);
				const display = (hash: Buffer): string =>
					Buffer.from(hash).reverse().toString('hex');
				flow.abandoned =
					proof.reason ??
					`funding input ${display(shared.prevOut.hash)}:${shared.prevOut.index} was spent by ${display(other)}`;
				flow.stage = 'cancelling';
				this.save(flow);
			}
			if (flow.stage !== 'cancelled') {
				await this.cfg.stores.assets.releaseAssets!(ownerOf(flow.id));
				await this.cfg.wallet.releaseFunding?.(ownerOf(flow.id));
				flow.stage = 'cancelled';
				this.save(flow);
			}
			// The controller may hold no record of the flow any more.
			if (
				this.cfg.funding
					.list()
					.some((item) => item.terms.pendingChannelId.equals(id))
			)
				await this.cfg.funding.abandon(id, flow.abandoned!);
			return this.get(id);
		});
	}
}
