import type { Transaction } from 'bitcoinjs-lib';
import type {
	ICommitmentKeys,
	ITaprootLeafSpend,
	IOpeningView
} from './lightning-engine';

export type Device = 'local' | 'peer';
export interface UpdateHtlc {
	id: bigint;
	offeredBy: Device;
	amountMsat: bigint;
	paymentHash: Buffer;
	cltvExpiry: number;
	allocations: readonly { assetId: string; units: bigint }[];
}
/**
 * One change of an update round. A version 2 round of the private splice
 * profile carries each add's onion, which the host never reads, and its
 * host record on the change, never on its HTLC, so the records kept hold
 * neither; and a malformed fail as its own change.
 */
export type UpdateChange =
	| { kind: 'add'; htlc: UpdateHtlc; onion?: Buffer; hostRecord?: Buffer }
	| { kind: 'fulfill'; offeredBy: Device; id: bigint; preimage: Buffer }
	| { kind: 'fail'; offeredBy: Device; id: bigint; reason: Buffer }
	| {
			kind: 'malformed';
			offeredBy: Device;
			id: bigint;
			sha256OfOnion: Buffer;
			failureCode: number;
	  }
	| { kind: 'fee'; feeratePerKw: number };
export interface UpdateHolder extends IOpeningView {
	point: Buffer;
	localBalanceMsat: bigint;
	remoteBalanceMsat: bigint;
	keys: ICommitmentKeys;
	outputMap: IOpeningView['outputMap'] & {
		htlcs: readonly number[];
		htlcOriginalIndices: readonly number[];
	};
	htlcs: readonly UpdateHtlc[];
	htlcOutputs: readonly {
		htlc: Omit<UpdateHtlc, 'allocations'>;
		offered: boolean;
		outputIndex: number;
		tree: {
			output: Buffer;
			success: ITaprootLeafSpend;
			timeout: ITaprootLeafSpend;
		};
		leaf: ITaprootLeafSpend;
		secondLevelTx: Transaction;
		digest: Buffer;
	}[];
}
export interface UpdateMember {
	outpoint: string;
	funding: {
		fundingTxHex: string;
		fundingOutputIndex: number;
		localFundingPubkey: string;
		remoteFundingPubkey: string;
		localFundingKeyIndex: number;
	};
	fundingRoot: Buffer;
	fundingProofs: Buffer;
	local: UpdateHolder;
	remote: UpdateHolder;
}
interface UpdateBasepoints {
	htlcBasepoint: string;
	paymentBasepoint: string;
	revocationBasepoint: string;
	delayedPaymentBasepoint: string;
}
export interface UpdateRound {
	walletGeneration?: 4 | 5;
	channelId: string;
	localIsInitiator: boolean;
	stateNumber: bigint;
	digest: Buffer;
	priorDigest?: Buffer;
	changes: readonly UpdateChange[];
	terms: {
		localBasepoints: UpdateBasepoints;
		remoteBasepoints: UpdateBasepoints;
		commitmentFeeratePerKw: number;
		localToSelfDelay: number;
		localDustLimitSatoshis: number;
		remoteDustLimitSatoshis: number;
		remoteToSelfDelay: number;
	};
	members: readonly UpdateMember[];
}
export interface UpdateHtlcSigner {
	signHtlc(
		hash: Buffer,
		point: Buffer,
		htlcBasepoint: Buffer,
		outpoint: string,
		offeredBy: Device,
		htlcId: bigint,
		assetId: string
	): Buffer;
}
export type Leaf = { script: Buffer; leafVersion?: number };
export interface HolderEvidence {
	toLocal?: Leaf;
	toRemote?: Leaf;
	htlcs: readonly {
		id: bigint;
		offeredBy: Device;
		output: Leaf;
		secondLevel: Leaf;
	}[];
	proofs: Buffer;
	htlcSignatures: Buffer;
}
export interface MemberEvidence {
	outpoint: string;
	local: HolderEvidence;
	remote: HolderEvidence;
}
export interface SignedMember {
	outpoint: string;
	local: Transaction;
	remote: Transaction;
	localEvidence: HolderEvidence;
	remoteEvidence: HolderEvidence;
}
/** The peer's unsigned commitment on one member, before this device signs it. */
export interface PeerMember {
	outpoint: string;
	remote: Transaction;
	remoteEvidence: HolderEvidence;
}
