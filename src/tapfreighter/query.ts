import {
	SendState,
	type ParcelFilter,
	type ReceiveFilter,
	type ReceiveRecord,
	type SendParcel
} from './interface';

export const parcelMatches = (p: SendParcel, f: ParcelFilter = {}): boolean =>
	(!f.activeOnly || p.state < SendState.Complete) &&
	(!f.unburiedOnly ||
		((p.state === SendState.TransferProofs || p.state === SendState.Complete) &&
			!p.buried));

export const receiveMatches = (
	r: ReceiveRecord,
	f: ReceiveFilter = {}
): boolean =>
	f.internalKey === undefined || r.anchorKey.pubKey.slice(2) === f.internalKey;
