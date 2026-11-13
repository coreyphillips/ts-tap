import {
	TapError,
	courier,
	keychain,
	proof,
	tapgarden,
	tapfreighter
} from 'ts-tap';
import { BeignetErrorCode, type BeignetKeys, type KeyIndexStore } from './keys';

export interface RecoveryOptions {
	/** Unused indexes scanned past the highest one found. 20 by default. */
	gapLimit?: number;
	/** Roots and leaf keys per universe request. 100 by default. */
	pageSize?: number;
}

export interface RecoveryResult {
	/** Records imported, spent ones included. */
	assets: tapgarden.OwnedAssetRecord[];
	/** Leaves whose script key is this wallet's but which could not be imported. */
	failed: { locator: tapfreighter.ProofLocator; error: unknown }[];
	/** Indexes 0 to scanned - 1 were checked. The key counter is at least this. */
	scanned: number;
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const field = (o: unknown, ...names: string[]): unknown => {
	if (!o || typeof o !== 'object') return undefined;
	for (const n of names) {
		const v = (o as Record<string, unknown>)[n];
		if (v !== undefined) return v;
	}
	return undefined;
};

/** Every asset ID with a root on the universe, issuance and transfer trees alike. */
const universeAssetIds = async (
	universe: courier.UniverseRpcCourier,
	limit: number
): Promise<string[]> => {
	const ids = new Set<string>();
	for (let offset = 0; ; offset += limit) {
		const response = await universe.http.retry(() =>
			universe.http.request(
				`/v1/taproot-assets/universe/roots?offset=${offset}&limit=${limit}`
			)
		);
		const roots = Object.values(
			(field(response, 'universe_roots', 'universeRoots') ?? {}) as object
		);
		for (const root of roots) {
			const id = field(field(root, 'id'), 'asset_id_str', 'asset_id');
			if (typeof id === 'string' && /^[0-9a-f]{64}$/i.test(id))
				ids.add(id.toLowerCase());
		}
		if (roots.length < limit) return [...ids];
	}
};

/** The (outpoint, x-only script key) leaf keys of one asset ID tree. */
const leafKeys = async (
	universe: courier.UniverseRpcCourier,
	assetId: string,
	proofType: string,
	limit: number
): Promise<{ anchorOutPoint: string; xOnly: string }[]> => {
	const out: { anchorOutPoint: string; xOnly: string }[] = [];
	for (let offset = 0; ; offset += limit) {
		let response: unknown;
		try {
			response = await universe.http.retry(() =>
				universe.http.request(
					`/v1/taproot-assets/universe/keys/asset-id/${assetId}?id.proof_type=${proofType}&offset=${offset}&limit=${limit}`
				)
			);
		} catch (error) {
			if (error instanceof courier.CourierHttpError && error.status === 404)
				return out;
			throw error;
		}
		const keys = list(field(response, 'asset_keys', 'assetKeys'));
		for (const k of keys) {
			const op = field(k, 'op_str', 'opStr');
			const script = field(
				k,
				'script_key_bytes',
				'scriptKeyBytes',
				'script_key_str',
				'scriptKeyStr'
			);
			if (typeof op !== 'string' || typeof script !== 'string') continue;
			const key = script.toLowerCase();
			if (!/^([0-9a-f]{64}|0[23][0-9a-f]{64})$/.test(key)) continue;
			out.push({ anchorOutPoint: op, xOnly: key.slice(-64) });
		}
		if (keys.length < limit) return out;
	}
};

/**
 * Finds this seed's assets on a universe when nothing but the seed survives.
 * A taproot output key commits to the asset tree, so it cannot be computed
 * from a key alone and the chain cannot be searched for it. Instead the
 * universe's leaf keys are matched against BIP 86 script keys of TAP-path
 * keys, up to `gapLimit` past the last match, and each match is fetched,
 * verified and imported, which checks its anchor against the chain. Only
 * assets whose proofs were published to this universe are found.
 */
export const recoverFromUniverse = async (
	keys: BeignetKeys,
	keyIndexes: KeyIndexStore,
	freighter: tapfreighter.Freighter,
	universe: courier.UniverseRpcCourier,
	options: RecoveryOptions = {}
): Promise<RecoveryResult> => {
	const gap = options.gapLimit ?? 20;
	const limit = options.pageSize ?? 100;
	if (!Number.isSafeInteger(gap) || gap < 1)
		throw new TapError(BeignetErrorCode.Key, 'gapLimit must be at least 1');
	if (!Number.isSafeInteger(limit) || limit < 1)
		throw new TapError(BeignetErrorCode.Key, 'pageSize must be at least 1');
	const family = tapgarden.TAPROOT_ASSETS_KEY_FAMILY;
	const derived: keychain.KeyDescriptor[] = [];
	const byScript = new Map<string, number>();
	const byInternal = new Map<string, number>();
	const derive = async (to: number): Promise<void> => {
		for (let index = derived.length; index < to; index++) {
			const pubKey = Buffer.from(
				(await keys.derive({ family, index })).publicKey
			);
			derived.push({ pubKey, locator: { family, index } });
			byInternal.set(pubKey.subarray(1).toString('hex'), index);
			byScript.set(
				tapgarden.bip86ScriptKey(pubKey).subarray(1).toString('hex'),
				index
			);
		}
	};
	const leaves: { assetId: string; anchorOutPoint: string; xOnly: string }[] =
		[];
	for (const assetId of await universeAssetIds(universe, limit))
		for (const type of ['PROOF_TYPE_ISSUANCE', 'PROOF_TYPE_TRANSFER'])
			for (const k of await leafKeys(universe, assetId, type, limit))
				leaves.push({ assetId, ...k });
	let highest = -1;
	await derive(gap);
	for (;;) {
		for (const l of leaves) {
			const index = byScript.get(l.xOnly);
			if (index !== undefined && index > highest) highest = index;
		}
		if (derived.length >= highest + 1 + gap) break;
		await derive(highest + 1 + gap);
	}
	const result: RecoveryResult = {
		assets: [],
		failed: [],
		scanned: derived.length
	};
	const done = new Set<string>();
	for (const l of leaves) {
		const index = byScript.get(l.xOnly);
		const key = `${l.assetId}:${l.anchorOutPoint}:${l.xOnly}`;
		if (index === undefined || done.has(key)) continue;
		done.add(key);
		const scriptKey = derived[index];
		const locator: tapfreighter.ProofLocator = {
			assetId: l.assetId,
			scriptKey: tapgarden.bip86ScriptKey(scriptKey.pubKey).toString('hex'),
			anchorOutPoint: l.anchorOutPoint
		};
		try {
			const file = await universe.receiveProof(locator);
			const decoded = proof.decodeFile(file);
			const last = proof.fileLastProof(decoded);
			const anchorIndex = byInternal.get(
				last.inclusionProof.internalKey.subarray(1).toString('hex')
			);
			if (anchorIndex === undefined)
				throw new TapError(
					BeignetErrorCode.Key,
					'anchor internal key is not on the scanned TAP path'
				);
			const groupKey = last.asset.groupKey?.groupPubKey.toString('hex');
			// A file whose issuance reveals its group proves the group itself.
			const groupProofs =
				groupKey && !proof.fileProofAt(decoded, 0).groupKeyReveal
					? [await universe.receiveGroupProof(groupKey)]
					: [];
			result.assets.push(
				await freighter.importProof(
					file,
					{ scriptKey, anchorKey: derived[anchorIndex] },
					groupProofs
				)
			);
		} catch (error) {
			result.failed.push({ locator, error });
		}
	}
	// Indexes in the gap may have gone to keys never published, such as
	// parcel IDs, so the counter moves past everything scanned.
	if (keyIndexes.advanceTo) await keyIndexes.advanceTo(family, derived.length);
	else while ((await keyIndexes.reserveNext(family)) < derived.length - 1);
	return result;
};
