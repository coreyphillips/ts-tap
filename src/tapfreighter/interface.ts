import type { TapAddress, NewAddressParams } from '../address';
import type { OutPoint } from '../asset/types';
import type { KeyDescriptor, KeyRing, AssetSigner } from '../keychain';
import type { AnchorBlock } from '../proof/create';
import type { MsgTx } from '../proof/tx';
import type { AnchorTemplate } from '../tapsend/send';
import type {
	ChainBridge,
	KeyRecord,
	MintStores,
	OwnedAssetRecord
} from '../tapgarden/interface';

/** The persisted stage is the next operation to perform, as in tapd. */
export const SendState = {
	StartHandleAddrParcel: 0,
	VirtualCommitmentSelect: 1,
	VirtualSign: 2,
	AnchorSign: 3,
	VerifyPreBroadcast: 4,
	StorePreBroadcast: 5,
	Broadcast: 6,
	WaitTxConf: 7,
	StorePostAnchorTxConf: 8,
	TransferProofs: 9,
	Complete: 10
} as const;
export type SendState = (typeof SendState)[keyof typeof SendState];

export interface InteractiveBitcoinContribution {
	inputs: AnchorTemplate['inputs'];
	contributionSats: bigint;
	assetOutputs: import('../proof').TxOut[];
	initiator: boolean;
	splice: boolean;
	feeRate: number;
	reservationId: string;
}
export interface TransferWallet {
	fundInteractiveContribution?(
		request: InteractiveBitcoinContribution
	): Promise<{ psbt: string; changeOutputs: import('../proof').TxOut[] }>;
	/** Preserve all existing inputs and fixed outputs, including their order. */
	fundTransfer(
		template: AnchorTemplate,
		feeRate: number,
		reservationId?: string
	): Promise<{ psbt: string; template: AnchorTemplate }>;
	/** Signs both wallet inputs and asset anchor inputs from the funded PSBT. */
	signTransfer(psbt: string): Promise<MsgTx>;
	/** Sign only these owned inputs of a multi-party Bitcoin transaction. */
	signTransferInputs?(
		psbt: string,
		inputIndices: readonly number[]
	): Promise<Map<number, Buffer[]>>;
	/** Record confirmed input consumption without submitting the transaction again. */
	recordConfirmedTransaction?(tx: MsgTx): Promise<void>;
	/** Rebroadcasting an identical transaction must succeed. */
	broadcast(tx: MsgTx): Promise<void>;
	/** Idempotently release fee inputs owned by this flow, without releasing asset anchors. */
	releaseFunding?(reservationId: string): Promise<void>;
	/** Optional wallet coin-selection protection for a confirmed asset anchor. */
	protectAnchor?(anchorOutPoint: string): Promise<void>;
	releaseAnchor?(anchorOutPoint: string): Promise<void>;
}

export interface TransferChain extends ChainBridge {
	/** A single nonblocking lookup, used to select confirmed competing sweep attempts. */
	findConfirmation?(tx: MsgTx): Promise<AnchorBlock | undefined>;
	/** Fetch exact transaction bytes by display-order ID for confirmed replacement recovery. */
	getTransaction?(txid: string): Promise<MsgTx>;
	/** Check current UTXO state, binding the requested outpoint to its script. Network errors reject. */
	isAnchorUnspent(outPoint: OutPoint, pkScript: Buffer): Promise<boolean>;
	waitForOutput(
		pkScript: Buffer
	): Promise<{ tx: MsgTx; outputIndex: number; block: AnchorBlock }>;
}

export interface ProofLocator {
	assetId: string;
	scriptKey: string;
	anchorOutPoint: string;
	groupKey?: string;
}

export interface FlowCourier {
	deliverProof(
		locator: ProofLocator,
		file: Buffer,
		address?: TapAddress
	): Promise<void>;
	receiveProof(locator: ProofLocator): Promise<Buffer>;
	receiveGroupProof?(groupKey: string): Promise<Buffer>;
	deliverProofs?(
		proofs: { locator: ProofLocator; file: Buffer }[],
		address: TapAddress
	): Promise<void>;
	receiveAddressProofs?(
		address: TapAddress,
		excludeLocators?: readonly ProofLocator[]
	): Promise<
		{ locator: ProofLocator; file: Buffer; mailboxMessageId?: string }[]
	>;
	acknowledgeAddress?(
		address: TapAddress,
		proofs: { locator: ProofLocator; file: Buffer; mailboxMessageId?: string }[]
	): Promise<void>;
	/** V2 learns the anchor locator through its authenticated mailbox. */
	receiveAddress?(
		address: TapAddress
	): Promise<{ locator: ProofLocator; file: Buffer }>;
}

/** Every record is JSON-serializable. Binary fields are hex. */
export interface SendParcel {
	id: string;
	state: SendState;
	addresses: string[];
	amounts?: string[];
	feeRate: number;
	burn?: { assetId: string; amount: string };
	/** Serialized packets retain input proofs and public key derivations. */
	packets?: string[];
	inputs?: OwnedAssetRecord[];
	prunedAssets?: { anchor: string; assets: string[] }[];
	/** Encoded funded AnchorTemplate, using the module's lossless JSON codec. */
	template?: string;
	psbt?: string;
	signedTx?: string;
	block?: { header: string; height: number; merkleProof: string };
	proofs?: {
		locator: ProofLocator;
		file: string;
		address?: string;
		delivered?: boolean;
	}[];
}

export interface PendingAnchor {
	id: string;
	signedTx: string;
	confirmed: boolean;
}
export interface MailboxRecord {
	id: string;
	/** Opaque host/courier state, JSON-serializable. */
	data: string;
}
export const ReceiveState = {
	Registered: 0,
	Located: 1,
	Verified: 2,
	Complete: 3
} as const;
export type ReceiveState = (typeof ReceiveState)[keyof typeof ReceiveState];
export interface ReceiveRecord {
	id: string;
	address: string;
	genesis: string;
	scriptKey: KeyRecord;
	anchorKey: KeyRecord;
	state: ReceiveState;
	locator?: ProofLocator;
	file?: string;
	proofs?: { locator: ProofLocator; file: string; mailboxMessageId?: string }[];
	previousLocators?: ProofLocator[];
	groupProofs?: string[];
}
export interface SendParcelStore {
	putParcel(parcel: SendParcel): Promise<void>;
	getParcel(id: string): Promise<SendParcel | undefined>;
	listParcels(): Promise<SendParcel[]>;
}
export interface PendingAnchorStore {
	putAnchor(anchor: PendingAnchor): Promise<void>;
	getAnchor(id: string): Promise<PendingAnchor | undefined>;
	listAnchors(): Promise<PendingAnchor[]>;
}
export interface MailboxStore {
	putMailbox(record: MailboxRecord): Promise<void>;
	getMailbox(id: string): Promise<MailboxRecord | undefined>;
	removeMailbox(id: string): Promise<void>;
}
export interface ReceiveStore {
	putReceive(record: ReceiveRecord): Promise<void>;
	getReceive(id: string): Promise<ReceiveRecord | undefined>;
	listReceives(): Promise<ReceiveRecord[]>;
}
export interface FreighterStores extends MintStores {
	parcels: SendParcelStore;
	anchors: PendingAnchorStore;
	mailboxes: MailboxStore;
	receives: ReceiveStore;
}
export interface FreighterConfig {
	keyRing: KeyRing;
	signer: AssetSigner;
	wallet: TransferWallet;
	chain: TransferChain;
	stores: FreighterStores;
	network?: string;
	/** Taproot Asset address prefix, defaults to taprt for regtest. */
	hrp?: string;
	activationHeight?: number;
	courier?: (uri: string) => FlowCourier;
	/** Resolves group anchors when importing a reissuance into a fresh store. */
	groupProofResolver?: (groupKey: string) => Promise<Buffer>;
}
export type CreateAddressRequest = Omit<
	NewAddressParams,
	'scriptKey' | 'internalKey' | 'hrp'
> & { hrp?: string };
export interface SendRequest {
	addresses: TapAddress[];
	/** Required for amount-zero V2 addresses, one amount per address. */
	amounts?: bigint[];
	feeRate: number;
}
export interface BurnRequest {
	assetId: Buffer;
	amount: bigint;
	feeRate: number;
}
export interface Ownership {
	scriptKey: KeyDescriptor;
	anchorKey: KeyDescriptor;
	scriptKeyTweak?: Buffer;
}
