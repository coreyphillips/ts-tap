import type { Asset } from '../asset';
import type { File, Proof, VerifierContext, MsgTx } from '../proof';
import type { AssetOutput } from '../tapchannelmsg';
import type { AssetBalance } from './htlc';
import type { LightningStore } from './store';
import type { PeerMessage, RfqTransport } from './rfq-client';

export const FundingErrorCode = {
	InvalidState: 'ERR_FUNDING_INVALID_STATE',
	PeerMismatch: 'ERR_FUNDING_PEER_MISMATCH',
	InvalidProof: 'ERR_FUNDING_INVALID_PROOF',
	AssetMismatch: 'ERR_FUNDING_ASSET_MISMATCH',
	LimitExceeded: 'ERR_FUNDING_LIMIT_EXCEEDED',
	Expired: 'ERR_FUNDING_EXPIRED',
	Conflict: 'ERR_FUNDING_CONFLICT',
	Storage: 'ERR_FUNDING_STORAGE',
	Rejected: 'ERR_FUNDING_REJECTED'
} as const;

export interface FundingTerms {
	peer: Buffer;
	pendingChannelId: Buffer;
	/** Unix seconds. Expiry applies before peer commitments become binding. */
	expiresAt: bigint;
	/** Exact amounts to be funded. At most three distinct asset IDs. */
	assets: readonly AssetBalance[];
	stxo: boolean;
	spender: boolean;
	decimalDisplay?: number;
	/** Required for multiple asset IDs; every funded tranche must authenticate this group. */
	groupKey?: Buffer;
}

export interface FundingVerification {
	context: VerifierContext;
	/** The complete confirmed history of this input, without a challenge witness. */
	fetchProvenance(proof: Proof): Promise<File>;
	/** Resolve a confirmed group anchor history for a reissuance that omits it. */
	resolveGroupProof?(groupKey: Buffer): Promise<File>;
	/** Retained supporting histories, reverified before they authorize any group. */
	groupProofs?: readonly File[];
}

export interface FundingNegotiation {
	/** Aggregate Bitcoin funding key negotiated by the native Lightning host. */
	fundingInternalKey: Buffer;
	/** Exact P2TR funding output script, including the negotiated asset root. */
	fundingScript: Buffer;
	/** Host state needed to recover the same negotiation after restart. */
	channelData: Buffer;
}

export type FundingPhase =
	| 'receiving'
	| 'awaiting-ack'
	| 'accepted'
	| 'negotiated'
	| 'funding-created'
	| 'committed'
	| 'broadcasting'
	| 'broadcast'
	| 'active'
	| 'rejected'
	| 'failed';

export interface FundingSnapshot {
	terms: FundingTerms;
	initiator: boolean;
	phase: FundingPhase;
	/** The responder has verified inputs but has not accepted output terms yet. */
	proposalPending: boolean;
	inputProofs: Proof[];
	outputs: Asset[];
	fundingOutputs: AssetOutput[];
	fundingRoot?: Buffer;
	negotiation?: FundingNegotiation;
	signedAnchor?: MsgTx;
	commitmentState?: Buffer;
	error?: string;
}

export interface IncomingFundingProposal {
	peer: Buffer;
	pendingChannelId: Buffer;
	expiresAt: bigint;
	assets: readonly AssetBalance[];
	inputProofs: readonly Proof[];
	outputs: readonly Asset[];
	/** Inferred and verified common group when more than one asset ID is funded. */
	groupKey?: Buffer;
}

export interface IncomingFundingAcceptance {
	/** Features negotiated with this peer through the native host. */
	stxo: boolean;
	spender: boolean;
	decimalDisplay?: number;
	groupKey?: Buffer;
}

export interface FundingControllerOptions {
	store: LightningStore;
	transport: RfqTransport;
	verification: FundingVerification;
	now?: () => bigint;
	/** Maximum serialized state per flow, including trusted input histories. */
	maxStoredBytes?: number;
	/** Enables unknown incoming sessions. Called only after ownership and output VM checks. */
	acceptIncoming?: (
		proposal: IncomingFundingProposal
	) => Promise<false | IncomingFundingAcceptance>;
	/** Maximum pre-acceptance lifetime, in seconds. Default and maximum 1800. */
	incomingTimeoutSeconds?: bigint;
	onError?: (error: unknown, message?: PeerMessage) => void;
}
