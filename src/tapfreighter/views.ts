import { decodeAddress } from '../address';
import { decodeFile, fileLastProof } from '../proof/file';
import type { AssetStore } from '../tapgarden/interface';
import { findAsset } from '../tapgarden/query';
import { displayTxid } from '../tapgarden/views';
import type {
	ProofLocator,
	ReceiveRecord,
	ReceiveState,
	SendParcel,
	SendState
} from './interface';

// Views of the parcel and receive records, as tapd's ListTransfers,
// ListBurns, QueryAddrs and AddrReceives show them. Times are milliseconds
// since the Unix epoch, absent on records stored before they were recorded.

/** An asset a transfer spent or created, at one anchor output. */
export interface TransferAsset {
	assetId: string;
	scriptKey: string;
	/** `txid:index`. */
	anchorOutPoint: string;
	groupKey?: string;
	/** Undefined when the asset's record is no longer stored. */
	amount?: bigint;
}

export interface TransferOutput extends TransferAsset {
	/**
	 * The address paid. Outputs without one are this wallet's change, the
	 * passive assets carried along, and a burn.
	 */
	address?: string;
	/** Set once the proof reached the address's courier. */
	delivered?: boolean;
}

export interface TransferRecipient {
	address: string;
	/** All zero for a V2 address that only names a group. */
	assetId: string;
	groupKey?: string;
	amount: bigint;
}

export interface TransferView {
	/** The parcel ID, which getParcel() and cancel() take. */
	id: string;
	state: SendState;
	kind: 'send' | 'burn';
	/** Empty for a burn. */
	recipients: TransferRecipient[];
	burn?: { assetId?: string; groupKey?: string; amount: bigint; note?: string };
	label?: string;
	/** sat/vB. The wallet funds the fee, so the amount paid is not known here. */
	feeRate: number;
	/** Set once inputs are selected. */
	inputs: TransferAsset[];
	/** Set once the anchor transaction confirms and its proofs are stored. */
	outputs: TransferOutput[];
	/** Display-order txid, set once the anchor transaction is signed. */
	anchorTxid?: string;
	blockHeight?: number;
	/** Why send() or burn() failed, for a parcel it cancelled. */
	error?: string;
	createdAt?: number;
	updatedAt?: number;
}

/** Narrows listTransfers. A transfer must match every field that is set. */
export interface TransferQuery {
	state?: SendState;
	kind?: 'send' | 'burn';
	anchorTxid?: string;
	/** Only transfers short of Complete and not cancelled. */
	activeOnly?: boolean;
}

export interface BurnView {
	/** The parcel that burnt. */
	id: string;
	state: SendState;
	/** Set for a burn of one asset ID. */
	assetId?: string;
	/** Set for a burn across the tranches of a group. */
	groupKey?: string;
	amount: bigint;
	note?: string;
	anchorTxid?: string;
	blockHeight?: number;
	createdAt?: number;
	updatedAt?: number;
}

export interface AddressView {
	/** The encoded address. */
	address: string;
	version: number;
	/** All zero for a V2 address that only names a group. */
	assetId: string;
	groupKey?: string;
	/** Zero for a V2 address that takes any amount. */
	amount: bigint;
	proofCourierAddr: string;
	/** Of the address's current receipt. */
	state: ReceiveState;
	createdAt?: number;
	updatedAt?: number;
}

/** An asset an address received, at one anchor output. */
export type ReceivedOutput = TransferAsset;

export interface ReceiveView {
	/** The encoded address. */
	address: string;
	/** Of the current receipt. */
	state: ReceiveState;
	/**
	 * Everything the address located, earlier receipts of a reused V2
	 * address first. The amount is known once the proof is fetched.
	 */
	outputs: ReceivedOutput[];
	createdAt?: number;
	updatedAt?: number;
}

/** Narrows listReceives. A receive must match every field that is set. */
export interface ReceiveQuery {
	/** The encoded address. */
	address?: string;
	state?: ReceiveState;
}

const times = (r: {
	createdAt?: number;
	updatedAt?: number;
}): { createdAt?: number; updatedAt?: number } => ({
	...(r.createdAt !== undefined ? { createdAt: r.createdAt } : {}),
	...(r.updatedAt !== undefined ? { updatedAt: r.updatedAt } : {})
});

const located = async (
	store: AssetStore,
	l: ProofLocator,
	file?: string
): Promise<TransferAsset> => {
	const record = await findAsset(
		store,
		l.assetId,
		l.scriptKey,
		l.anchorOutPoint
	);
	const amount = record
		? BigInt(record.amount)
		: file
		? fileLastProof(decodeFile(Buffer.from(file, 'hex'))).asset.amount
		: undefined;
	return {
		assetId: l.assetId,
		scriptKey: l.scriptKey,
		anchorOutPoint: l.anchorOutPoint,
		...(l.groupKey ? { groupKey: l.groupKey } : {}),
		...(amount !== undefined ? { amount } : {})
	};
};

const anchor = (
	p: SendParcel
): { anchorTxid?: string; blockHeight?: number } => ({
	...(p.signedTx ? { anchorTxid: displayTxid(p.signedTx) } : {}),
	...(p.block ? { blockHeight: p.block.height } : {})
});

export const transferView = async (
	p: SendParcel,
	store: AssetStore
): Promise<TransferView> => {
	const inputs: TransferAsset[] = [];
	if (p.inputs)
		for (const a of p.inputs)
			inputs.push({
				assetId: a.assetId,
				scriptKey: a.scriptKey,
				anchorOutPoint: a.anchorOutPoint,
				...(a.groupKey ? { groupKey: a.groupKey } : {}),
				amount: BigInt(a.amount)
			});
	else
		for (const l of p.inputLocators ?? []) inputs.push(await located(store, l));
	const outputs: TransferOutput[] = [];
	for (const f of p.proofs ?? [])
		outputs.push({
			...(await located(store, f.locator, f.file)),
			...(f.address ? { address: f.address } : {}),
			...(f.address ? { delivered: !!f.delivered } : {})
		});
	return {
		id: p.id,
		state: p.state,
		kind: p.burn ? 'burn' : 'send',
		recipients: p.addresses.map((address, i) => {
			const a = decodeAddress(address);
			return {
				address,
				assetId: a.assetId.toString('hex'),
				...(a.groupKey ? { groupKey: a.groupKey.toString('hex') } : {}),
				amount: p.amounts?.[i] !== undefined ? BigInt(p.amounts[i]) : a.amount
			};
		}),
		...(p.burn
			? {
					burn: { ...p.burn, amount: BigInt(p.burn.amount) }
			  }
			: {}),
		...(p.label !== undefined ? { label: p.label } : {}),
		feeRate: p.feeRate,
		inputs,
		outputs,
		...anchor(p),
		...(p.error !== undefined ? { error: p.error } : {}),
		...times(p)
	};
};

/** Only for a parcel with `burn` set. */
export const burnView = (p: SendParcel): BurnView => ({
	id: p.id,
	state: p.state,
	...p.burn!,
	amount: BigInt(p.burn!.amount),
	...anchor(p),
	...times(p)
});

export const addressView = (r: ReceiveRecord): AddressView => {
	const a = decodeAddress(r.address);
	return {
		address: r.address,
		version: a.version,
		assetId: a.assetId.toString('hex'),
		...(a.groupKey ? { groupKey: a.groupKey.toString('hex') } : {}),
		amount: a.amount,
		proofCourierAddr: a.proofCourierAddr,
		state: r.state,
		...times(r)
	};
};

export const receiveView = async (
	r: ReceiveRecord,
	store: AssetStore
): Promise<ReceiveView> => {
	const files = new Map(
		(r.proofs ?? []).map((f) => [
			`${f.locator.assetId}:${f.locator.scriptKey}:${f.locator.anchorOutPoint}`,
			f.file
		])
	);
	const current =
		r.proofs?.map((f) => f.locator) ?? (r.locator ? [r.locator] : []);
	const outputs: ReceivedOutput[] = [];
	for (const l of [...(r.previousLocators ?? []), ...current]) {
		outputs.push(
			await located(
				store,
				l,
				files.get(`${l.assetId}:${l.scriptKey}:${l.anchorOutPoint}`)
			)
		);
	}
	return { address: r.address, state: r.state, outputs, ...times(r) };
};
