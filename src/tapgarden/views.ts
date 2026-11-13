import type { ScriptKeyType } from '../asset/script-key';
import { TapError } from '../errors';
import { decodeAsset } from '../asset/codec';
import { assetId as idOf } from '../asset/commitment';
import { formatOutPoint } from '../asset/genesis';
import { isBurn, isUnSpendable } from '../asset/predicates';
import { decodeFile, fileProofAt } from '../proof/file';
import type { MetaReveal } from '../proof/meta';
import { decodeTx, txid } from '../proof/tx';
import { TapgardenErrorCode } from './errors';
import type {
	AssetStore,
	BatchState,
	MintBatch,
	MintStores,
	OwnedAssetRecord
} from './interface';
import { queryAssets } from './query';

// The read-only views a host shows its user. Keys, asset IDs and outpoints
// stay hex, as tapd's JSON shows them; amounts are bigint, and nothing
// encoded (assets, transactions, proofs) is exposed.

export interface AssetBalance {
	assetId: string;
	name: string;
	type: number;
	groupKey?: string;
	balance: bigint;
}

/** The balance of one group: the sum of its members' balances. */
export interface GroupBalance {
	groupKey: string;
	balance: bigint;
	/** Each asset ID of the group held, in the shape listBalances() returns. */
	assets: AssetBalance[];
}

export interface BalanceOptions {
	/**
	 * 'assetId' by default. 'groupKey' returns one {@link GroupBalance} per
	 * group and leaves ungrouped assets out, as tapd's group_by does.
	 */
	groupBy?: 'assetId' | 'groupKey';
	/** Whether amounts a pending send has reserved count. True by default. */
	includeReserved?: boolean;
	/**
	 * Only records of this script key type, as tapd's script_key_type
	 * filter. Records stored before the type was recorded never match.
	 */
	scriptKeyType?: ScriptKeyType;
}

export interface BatchSeedlingView {
	name: string;
	type: number;
	amount: bigint;
	assetVersion: number;
	decimalDisplay: number;
	/** Set when the seedling starts a new group. */
	newGroup: boolean;
	/** The group a reissuance mints into. */
	groupKey?: string;
}

export interface BatchAssetView {
	assetId: string;
	name: string;
	type: number;
	amount: bigint;
	groupKey?: string;
}

export interface BatchView {
	/** The batch key, as tapd names batches. */
	id: string;
	state: BatchState;
	/** sat/vB, set once the batch is frozen. */
	feeRate?: number;
	seedlings: BatchSeedlingView[];
	/** Set once committed. Asset IDs change if the batch is funded again. */
	assets: BatchAssetView[];
	/** `txid:index` the genesis transaction spends first, once committed. */
	genesisPoint?: string;
	/** Display-order txid of the genesis transaction, once signed. */
	anchorTxid?: string;
	/** `txid:index` holding the assets, once signed. */
	anchorOutPoint?: string;
	blockHeight?: number;
	/** Milliseconds since the Unix epoch. Absent on batches stored before it was recorded. */
	createdAt?: number;
	updatedAt?: number;
}

/** Narrows Minter.listBatches. A batch must match every field that is set. */
export interface BatchQuery {
	states?: BatchState[];
}

export interface UtxoAsset {
	assetId: string;
	name: string;
	type: number;
	amount: bigint;
	scriptKey: string;
	groupKey?: string;
	/** The parcel that has reserved the asset for a send. */
	reservedBy?: string;
}

/** An anchor output this wallet holds assets in. */
export interface UtxoView {
	/** `txid:index`. */
	outPoint: string;
	/** Every live asset committed there, passive ones included. */
	assets: UtxoAsset[];
}

export interface GroupView {
	groupKey: string;
	/** True when this wallet started the group and can mint more into it. */
	canIssue: boolean;
	decimalDisplay?: number;
	/** The sum of `assets`. */
	balance: bigint;
	/** Each member asset ID held, which may be none. */
	assets: AssetBalance[];
}

const prunable = (a: OwnedAssetRecord): boolean => {
	const decoded = decodeAsset(Buffer.from(a.asset, 'hex'));
	return isBurn(decoded) || isUnSpendable(decoded);
};

/** A record that counts towards balances and UTXOs. */
const live = (a: OwnedAssetRecord): boolean =>
	!a.spent && !a.spentExternally && !a.watchOnly && !prunable(a);

const add = (
	by: Map<string, AssetBalance>,
	a: OwnedAssetRecord
): AssetBalance => {
	const b = by.get(a.assetId) ?? {
		assetId: a.assetId,
		name: a.name,
		type: a.type,
		...(a.groupKey ? { groupKey: a.groupKey } : {}),
		balance: 0n
	};
	b.balance += BigInt(a.amount);
	by.set(a.assetId, b);
	return b;
};

const assetBalances = (
	records: OwnedAssetRecord[],
	includeReserved = true
): AssetBalance[] => {
	const by = new Map<string, AssetBalance>();
	for (const a of records)
		if (live(a) && (includeReserved || !a.reservedBy)) add(by, a);
	return [...by.values()];
};

const groupBalances = (balances: AssetBalance[]): GroupBalance[] => {
	const by = new Map<string, GroupBalance>();
	for (const b of balances) {
		if (!b.groupKey) continue;
		const g = by.get(b.groupKey) ?? {
			groupKey: b.groupKey,
			balance: 0n,
			assets: []
		};
		g.balance += b.balance;
		g.assets.push(b);
		by.set(b.groupKey, g);
	}
	return [...by.values()];
};

export function listBalances(
	store: AssetStore,
	opts?: BalanceOptions & { groupBy?: 'assetId' }
): Promise<AssetBalance[]>;
export function listBalances(
	store: AssetStore,
	opts: BalanceOptions & { groupBy: 'groupKey' }
): Promise<GroupBalance[]>;
export function listBalances(
	store: AssetStore,
	opts?: BalanceOptions
): Promise<AssetBalance[] | GroupBalance[]>;
export async function listBalances(
	store: AssetStore,
	opts: BalanceOptions = {}
): Promise<AssetBalance[] | GroupBalance[]> {
	const balances = assetBalances(
		await queryAssets(store, {
			unspentOnly: true,
			...(opts.scriptKeyType !== undefined
				? { scriptKeyType: opts.scriptKeyType }
				: {})
		}),
		opts.includeReserved
	);
	return opts.groupBy === 'groupKey' ? groupBalances(balances) : balances;
}

export const listUtxos = async (store: AssetStore): Promise<UtxoView[]> => {
	const by = new Map<string, UtxoView>();
	for (const a of await queryAssets(store, { unspentOnly: true })) {
		if (!live(a)) continue;
		const u = by.get(a.anchorOutPoint) ?? {
			outPoint: a.anchorOutPoint,
			assets: []
		};
		u.assets.push({
			assetId: a.assetId,
			name: a.name,
			type: a.type,
			amount: BigInt(a.amount),
			scriptKey: a.scriptKey,
			...(a.groupKey ? { groupKey: a.groupKey } : {}),
			...(a.reservedBy ? { reservedBy: a.reservedBy } : {})
		});
		by.set(a.anchorOutPoint, u);
	}
	return [...by.values()];
};

/**
 * Every group this wallet holds an asset of or can issue into. The store
 * cannot list groups, so a group is found through an asset record of it.
 */
export const listGroups = async (store: AssetStore): Promise<GroupView[]> => {
	const records = await store.listAssets();
	const balances = groupBalances(assetBalances(records));
	const keys = new Set(
		records.flatMap((a) => (a.groupKey ? [a.groupKey] : []))
	);
	const out: GroupView[] = [];
	for (const groupKey of keys) {
		const g = await store.getGroup(groupKey);
		const held = balances.find((b) => b.groupKey === groupKey);
		if (!g && !held) continue;
		out.push({
			groupKey,
			canIssue: !!g,
			...(g ? { decimalDisplay: g.decimalDisplay } : {}),
			balance: held?.balance ?? 0n,
			assets: held?.assets ?? []
		});
	}
	return out;
};

/**
 * The meta reveal of an asset's issuance proof, or undefined for an asset
 * minted without one. Throws ProofNotFound when no proof of the asset is
 * stored.
 */
export const fetchMeta = async (
	stores: Pick<MintStores, 'assets' | 'proofs'>,
	assetId: Buffer
): Promise<MetaReveal | undefined> => {
	const id = assetId.toString('hex');
	for (const a of await queryAssets(stores.assets, { assetId: id })) {
		const file = await stores.proofs.getProofFile(
			a.assetId,
			a.scriptKey,
			a.anchorOutPoint
		);
		if (file) return fileProofAt(decodeFile(file), 0).metaReveal;
	}
	throw new TapError(TapgardenErrorCode.ProofNotFound, id);
};

/** The display-order txid of an encoded transaction. */
export const displayTxid = (signedTx: string): string =>
	formatOutPoint({
		hash: txid(decodeTx(Buffer.from(signedTx, 'hex'))),
		index: 0
	}).split(':')[0];

export const batchView = (b: MintBatch): BatchView => {
	const g = b.genesis;
	const anchorTxid = g?.signedTx ? displayTxid(g.signedTx) : undefined;
	return {
		id: b.id,
		state: b.state,
		...(b.feeRate !== undefined ? { feeRate: b.feeRate } : {}),
		seedlings: b.seedlings.map((s) => ({
			name: s.name,
			type: s.type,
			amount: BigInt(s.amount),
			assetVersion: s.assetVersion,
			decimalDisplay: s.decimalDisplay,
			newGroup: !!s.groupInternalKey,
			...(s.groupKey ? { groupKey: s.groupKey } : {})
		})),
		assets: (g?.assets ?? []).map((encoded) => {
			const a = decodeAsset(Buffer.from(encoded, 'hex'));
			return {
				assetId: idOf(a).toString('hex'),
				name: a.genesis.tag,
				type: a.genesis.type,
				amount: a.amount,
				...(a.groupKey
					? { groupKey: a.groupKey.groupPubKey.toString('hex') }
					: {})
			};
		}),
		...(g ? { genesisPoint: g.genesisPoint } : {}),
		...(anchorTxid
			? { anchorTxid, anchorOutPoint: `${anchorTxid}:${g!.anchorOutputIndex}` }
			: {}),
		...(b.block ? { blockHeight: b.block.height } : {}),
		...(b.createdAt !== undefined ? { createdAt: b.createdAt } : {}),
		...(b.updatedAt !== undefined ? { updatedAt: b.updatedAt } : {})
	};
};

/** Sets createdAt on the first write and updatedAt on every one. */
export const stamp = (r: { createdAt?: number; updatedAt?: number }): void => {
	const now = Date.now();
	r.createdAt ??= now;
	r.updatedAt = now;
};
