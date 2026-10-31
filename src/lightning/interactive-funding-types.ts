import type { OutPoint } from '../asset';
import type { KeyDescriptor, AssetSigner } from '../keychain';
import type { File, MsgTx, Proof, VerifierContext } from '../proof';
import type { FundingInput, Allocation } from '../tapsend';
import type { TweakedScriptKey, VPacket } from '../tappsbt';
import type { OwnedAssetRecord } from '../tapgarden';
import type { AssetBalance } from './htlc';
import type { LightningStore } from './store';
import type { RfqTransport } from './rfq-client';

export type InteractiveAssetOwner = 'initiator' | 'responder' | 'shared';
export interface InteractiveAssetContribution {
	owner: InteractiveAssetOwner;
	/** Include every known passive asset sharing any selected Bitcoin anchor. */
	inputs: readonly {
		input: Omit<FundingInput, 'scriptKey'> & { scriptKey?: TweakedScriptKey };
		provenance: File;
		record?: OwnedAssetRecord;
	}[];
	/** Verified burned or unspendable co-anchor leaves, used only for input reconstruction. */
	pruned?: readonly { proof: Proof; provenance: File }[];
	/** New units deposited by this owner, per asset ID. Shared inputs use an empty list. */
	assets: readonly AssetBalance[];
	changeScriptKey: TweakedScriptKey;
	changeAnchorKey: KeyDescriptor;
	changeBitcoinValue?: bigint;
	withdrawals?: readonly {
		assetId: Buffer;
		amount: bigint;
		scriptKey: Buffer;
		anchorInternalKey: Buffer;
		bitcoinValue: bigint;
		/** Optional public wallet derivations for a locally owned withdrawal. */
		scriptKeyDerivation?: TweakedScriptKey;
		anchorKey?: KeyDescriptor;
	}[];
}
export interface InteractiveAssetFundingTerms {
	sessionId: Buffer;
	kind: 'dual' | 'splice';
	initiator: Buffer;
	responder: Buffer;
	fundingSatoshis: bigint;
	chainParamsHrp: string;
	groupKey?: Buffer;
	stxo: boolean;
	spender: boolean;
	expiresAt: bigint;
	/** Splice terms bind the quiescent signed source state before any new signature. */
	priorFundingOutpoint?: OutPoint;
	sourceStateHash?: Buffer;
	priorInitiatorBalance?: bigint;
	priorResponderBalance?: bigint;
	priorHtlcBalance?: bigint;
}
export interface InteractiveAssetFundingRequest {
	terms: InteractiveAssetFundingTerms;
	contribution: InteractiveAssetContribution;
	shared?: InteractiveAssetContribution;
}
export interface InteractiveAssetFundingPlan {
	terms: InteractiveAssetFundingTerms;
	packets: VPacket[];
	inputOwners: InteractiveAssetOwner[][];
	pruned: Proof[];
	allocations: Allocation[];
	fundingRoot: Buffer;
	initiatorAssetBalance: bigint;
	responderAssetBalance: bigint;
	inputs: {
		owner: InteractiveAssetOwner;
		prevTx: MsgTx;
		outputIndex: number;
		assetOwned: boolean;
	}[];
	outputs: {
		owner: InteractiveAssetOwner;
		anchorOutputIndex: number;
		value: bigint;
		script: Buffer;
		role: 'funding' | 'asset-change' | 'asset-withdrawal';
	}[];
	provenance: File[];
	/** Locally verified supporting group anchors, excluded from the signed plan digest. */
	groupProofs?: File[];
}
export type InteractiveAssetFundingPhase =
	| 'offered'
	| 'signing'
	| 'ready'
	| 'signed'
	| 'confirmed'
	| 'cancelled';
export interface InteractiveAssetFundingSnapshot {
	terms: InteractiveAssetFundingTerms;
	role: 'initiator' | 'responder';
	phase: InteractiveAssetFundingPhase;
	plan?: InteractiveAssetFundingPlan;
	transaction?: MsgTx;
	/** Every still-broadcastable signed attempt, including earlier fee replacements. */
	signedTransactions?: MsgTx[];
}
export interface InteractiveAssetFundingOptions {
	store: LightningStore;
	transport: RfqTransport;
	localPeer: Buffer;
	signer: AssetSigner;
	verification: VerifierContext;
	resolveGroupProof?(groupKey: Buffer): Promise<File>;
	/** Supporting anchors are reverified before accepting or signing a contribution. */
	groupProofs?: readonly File[];
	/** Refresh only proof ancestry after a reorg, preserving the exact signed input asset. */
	refreshProvenance?(input: Proof): Promise<File>;
	isAnchorUnspent(outpoint: OutPoint, script: Buffer): Promise<boolean>;
	/** Select and approve this receiver's contribution to a peer's exact terms. */
	accept?(
		request: InteractiveAssetFundingRequest
	): Promise<InteractiveAssetContribution>;
	/** Atomically reserve all local anchors before any virtual signature is released. */
	reserve(
		sessionId: Buffer,
		contribution: InteractiveAssetContribution
	): Promise<void>;
	/** Only called before a signed Bitcoin anchor is retained. */
	release(sessionId: Buffer): Promise<void>;
	/** Must compare a splice plan to the current quiescent native source state. */
	validateSourceState?(terms: InteractiveAssetFundingTerms): void;
	/** Durably prepare the local Bitcoin fee inputs before either peer can open. */
	prepare?(
		plan: InteractiveAssetFundingPlan,
		role: 'initiator' | 'responder'
	): Promise<void>;
	now?: () => bigint;
	onError?(error: unknown): void;
}
