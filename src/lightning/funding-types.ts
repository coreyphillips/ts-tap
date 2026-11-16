import type { Asset } from '../asset';
import type { File, Proof, VerifierContext, MsgTx } from '../proof';
import type { AssetOutput } from '../tapchannelmsg';
import type { AssetBalance } from './htlc';
import type { LightningStore } from './store';
import type { PeerMessage, RfqTransport } from './rfq-client';

export const FundingErrorCode = {
	/** The funding flow is not in a phase the step can start from. */
	InvalidState: 'ERR_FUNDING_INVALID_STATE',
	/** A funding message came from a peer other than the one the flow is with. */
	PeerMismatch: 'ERR_FUNDING_PEER_MISMATCH',
	/** An input, output or suffix proof of the funding does not verify. */
	InvalidProof: 'ERR_FUNDING_INVALID_PROOF',
	/** The assets or amounts differ from the agreed funding terms. */
	AssetMismatch: 'ERR_FUNDING_ASSET_MISMATCH',
	/** The terms, a message or the stored flow is over a size or count limit. */
	LimitExceeded: 'ERR_FUNDING_LIMIT_EXCEEDED',
	/** The funding terms expired before both sides were bound to them. */
	Expired: 'ERR_FUNDING_EXPIRED',
	/** A pending channel ID or a message repeats with different content. */
	Conflict: 'ERR_FUNDING_CONFLICT',
	/** The stored funding flow is corrupt, or the store broke its contract. */
	Storage: 'ERR_FUNDING_STORAGE',
	/** The peer, or the local policy, declined the funding. */
	Rejected: 'ERR_FUNDING_REJECTED'
} as const;

export type FundingErrorCode =
	(typeof FundingErrorCode)[keyof typeof FundingErrorCode];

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
	/**
	 * The flow was ended for good and what it reserved was released. No
	 * commitment of the peer is taken for it afterwards.
	 */
	givenUp?: boolean;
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
