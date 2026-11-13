import { AddressVersion, decodeAddress } from '../address';
import { genesisId } from '../asset/genesis';
import { groupKeyRevealRawKey } from '../asset/group-key';
import { isGenesisAsset } from '../asset/predicates';
import { TapError } from '../errors';
import type { KeyRing } from '../keychain';
import {
	decodeFile,
	encodeFile,
	fileLastProof,
	newFileRaw
} from '../proof/file';
import { decodeProof } from '../proof/proof';
import type { KeyIndexStore } from '../store/keys';
import { bip86ScriptKey, keyFromRecord } from '../tapgarden/genesis';
import type {
	AssetGroupRecord,
	KeyRecord,
	OwnedAssetRecord
} from '../tapgarden/interface';
import { queryAssets } from '../tapgarden/query';
import { seedlingDecDisplay } from '../tapgarden/seedling';
import { TapfreighterErrorCode as E } from './errors';
import type { Freighter } from './freighter';
import type { FreighterStores, Ownership, ReceiveRecord } from './interface';

export const WALLET_BACKUP_TYPE = 'ts-tap/wallet-backup';
export const WALLET_BACKUP_VERSION = 1;

/**
 * Everything beyond the seed that a wallet needs to spend its assets again.
 * No private keys: only public key descriptors, which the seed re-derives.
 * Serialized as UTF-8 JSON with binary fields in hex.
 */
export interface WalletBackup {
	type: typeof WALLET_BACKUP_TYPE;
	version: typeof WALLET_BACKUP_VERSION;
	/**
	 * How the host derives keys, such as its BIP 32 purpose and account.
	 * Import refuses a backup whose scheme differs from its own.
	 */
	keyScheme: Record<string, string | number>;
	/** The next unused index of each key family. */
	keyIndexes: { family: number; next: number }[];
	/** Every owned, unspent asset, with the proof file it is spent from. */
	assets: { record: OwnedAssetRecord; proof: string }[];
	/** Groups this wallet can issue into. */
	groups: AssetGroupRecord[];
	/** One-proof files of group anchor issuances, so grouped assets verify. */
	groupProofs: string[];
	/** Registered receive addresses, received to or not. */
	receives: ReceiveRecord[];
}

export interface BackupContext {
	freighter: Freighter;
	stores: FreighterStores;
	keyRing: KeyRing;
	keyIndexes: KeyIndexStore;
	/** Written on export and compared on import. */
	keyScheme?: Record<string, string | number>;
}

export interface BackupImportResult {
	/** The owned asset records written, spent ones included. */
	assets: OwnedAssetRecord[];
	groups: number;
	receives: number;
	/** Each family's counter as the import left it, at least. */
	keyIndexes: { family: number; next: number }[];
}

const hex = (b: Buffer): string => b.toString('hex');
const unhex = (s: string): Buffer => Buffer.from(s, 'hex');
const invalid = (detail: string): never => {
	throw new TapError(E.InvalidBackup, detail);
};

/** The group anchor issuance in `file`, alone in a file, if it reveals `groupKey`. */
const groupAnchor = (file: Buffer, groupKey: string): string | undefined => {
	const first = decodeFile(file).proofs[0]?.proofBytes;
	if (!first) return undefined;
	const p = decodeProof(first);
	return p.groupKeyReveal &&
		isGenesisAsset(p.asset) &&
		p.asset.groupKey?.groupPubKey.toString('hex') === groupKey
		? hex(encodeFile(newFileRaw(0, [first])))
		: undefined;
};

/**
 * One self-contained backup of the stores and key counters. Take it with no
 * send in flight: the outputs of a send that has not completed are not in
 * it, and its inputs are.
 */
export const exportBackup = async (ctx: BackupContext): Promise<Buffer> => {
	const { stores, keyIndexes } = ctx;
	if (!keyIndexes.listNext)
		invalid('the key index store cannot list its counters');
	// Read before the assets. A receive writes its assets before it is marked
	// Complete, so one that completes between the reads is in the asset list,
	// and one read short of Complete is finished by resumeReceives().
	const receives = await stores.receives.listReceives();
	const assets: WalletBackup['assets'] = [];
	for (const a of await queryAssets(stores.assets, { unspentOnly: true })) {
		if (
			a.spent ||
			a.watchOnly ||
			!a.scriptKeyDescriptor ||
			!a.anchorKeyDescriptor
		)
			continue;
		const file =
			(await stores.proofs.getProofFile(
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			)) ??
			invalid(
				`no proof file for ${a.assetId}:${a.scriptKey}:${a.anchorOutPoint}`
			);
		const record = { ...a };
		delete record.reservedBy;
		assets.push({ record, proof: hex(file) });
	}
	// Spent and watch-only records too: a restored wallet has no mint
	// batches, so they are how it finds a group whose assets are all spent.
	const groupKeys = new Set<string>();
	for (const a of await stores.assets.listAssets())
		if (a.groupKey) groupKeys.add(a.groupKey);
	for (const b of await stores.batches.listBatches())
		for (const g of b.genesis?.newGroups ?? []) groupKeys.add(g.groupKey);
	const groups: AssetGroupRecord[] = [];
	const groupProofs: string[] = [];
	for (const key of groupKeys) {
		const g = await stores.assets.getGroup(key);
		if (!g && !assets.some((a) => a.record.groupKey === key)) continue;
		if (g) groups.push(g);
		let anchor: string | undefined;
		for (const a of await queryAssets(stores.assets, { groupKey: key })) {
			const file = await stores.proofs.getProofFile(
				a.assetId,
				a.scriptKey,
				a.anchorOutPoint
			);
			anchor = file && groupAnchor(file, key);
			if (anchor) break;
		}
		// A received reissuance's file starts at its own issuance. The group
		// anchor's issuance came with the receipt.
		anchor ??= receives
			.flatMap((r) => r.groupProofs ?? [])
			.map((f) => groupAnchor(unhex(f), key))
			.find(Boolean);
		if (anchor) groupProofs.push(anchor);
	}
	const backup: WalletBackup = {
		type: WALLET_BACKUP_TYPE,
		version: WALLET_BACKUP_VERSION,
		keyScheme: ctx.keyScheme ?? {},
		keyIndexes: (await keyIndexes.listNext!()).sort(
			(x, y) => x.family - y.family
		),
		assets,
		groups,
		groupProofs,
		receives
	};
	return Buffer.from(JSON.stringify(backup));
};

const counter = (n: unknown): n is number =>
	typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

const parse = (blob: Buffer | string): WalletBackup => {
	let b: WalletBackup;
	try {
		b = JSON.parse(blob.toString()) as WalletBackup;
	} catch {
		return invalid('not JSON');
	}
	if (!b || b.type !== WALLET_BACKUP_TYPE) invalid('not a wallet backup');
	if (b.version !== WALLET_BACKUP_VERSION)
		invalid(`unsupported backup version ${String(b.version)}`);
	for (const field of [
		'keyIndexes',
		'assets',
		'groups',
		'groupProofs',
		'receives'
	] as const)
		if (!Array.isArray(b[field])) invalid(`${field} is not a list`);
	if (!b.keyScheme || typeof b.keyScheme !== 'object')
		invalid('keyScheme is missing');
	for (const k of b.keyIndexes)
		if (!counter(k?.family) || !counter(k?.next))
			invalid('invalid key index counter');
	return b;
};

const ownership = (r: OwnedAssetRecord): Ownership => {
	if (!r.scriptKeyDescriptor || !r.anchorKeyDescriptor)
		return invalid('asset record has no key descriptors');
	return {
		scriptKey: keyFromRecord(r.scriptKeyDescriptor),
		anchorKey: keyFromRecord(r.anchorKeyDescriptor),
		...(r.scriptKeyTweak ? { scriptKeyTweak: unhex(r.scriptKeyTweak) } : {})
	};
};

/**
 * Restores a backup into this wallet's stores. Every proof is verified, every
 * key is checked against the key ring and every anchor against the chain
 * before anything is written, so a backup that fails a check writes nothing.
 * Counters are raised first and never lowered. Records already in the
 * stores are kept: a spent record stays spent.
 */
export const importBackup = async (
	ctx: BackupContext,
	blob: Buffer | string
): Promise<BackupImportResult> => {
	const { freighter, stores, keyRing, keyIndexes } = ctx;
	const backup = parse(blob);
	for (const [name, value] of Object.entries(ctx.keyScheme ?? {}))
		if (backup.keyScheme[name] !== value)
			invalid(
				`backup ${name} ${String(backup.keyScheme[name])} is not ${value}`
			);
	const groupProofs = backup.groupProofs.map(unhex);
	const local = async (k: KeyRecord, what: string): Promise<void> => {
		if (!(await keyRing.isLocalKey(keyFromRecord(k))))
			invalid(`${what} key is not this wallet's`);
	};

	// Check everything before the first write.
	const owned = backup.assets.map((a) => ({
		file: unhex(a.proof),
		own: ownership(a.record),
		record: a.record
	}));
	for (const a of owned) {
		await freighter.verifyProof(a.file, a.own, groupProofs);
		const p = fileLastProof(decodeFile(a.file));
		if (
			hex(p.asset.scriptKey) !== a.record.scriptKey ||
			p.asset.genesis.tag !== a.record.name
		)
			invalid(`proof does not match record ${a.record.assetId}`);
	}
	const anchors: Buffer[] = [];
	for (const g of backup.groups) {
		await local(g.rawKey, 'group');
		const anchor = unhex(
			backup.groupProofs.find((f) => groupAnchor(unhex(f), g.groupKey)) ??
				invalid(`no issuance proof reveals group ${g.groupKey}`)
		);
		await freighter.verifyProof(anchor);
		// The record signs reissuances, so it must be the reveal's key and tweaks.
		const p = decodeProof(decodeFile(anchor).proofs[0].proofBytes);
		const reveal = p.groupKeyReveal!;
		if (
			!groupKeyRevealRawKey(reveal).equals(unhex(g.rawKey.pubKey)) ||
			reveal.version !== g.version ||
			hex(genesisId(p.asset.genesis)) !== g.anchorAssetId ||
			hex(reveal.tapscriptRoot) !== g.tapscriptRoot ||
			p.asset.genesis.type !== g.anchorType ||
			seedlingDecDisplay(p.metaReveal) !== g.decimalDisplay
		)
			invalid(`group ${g.groupKey} does not match its issuance proof`);
		anchors.push(anchor);
	}
	for (const r of backup.receives) {
		await local(r.scriptKey, 'receive script');
		await local(r.anchorKey, 'receive anchor');
		// Resume checks proofs against the address and imports them with these
		// descriptors, so the descriptors must be the address's keys.
		const address = decodeAddress(r.address);
		const script = keyFromRecord(r.scriptKey).pubKey;
		if (
			!(address.version === AddressVersion.V2 ? script : bip86ScriptKey(script))
				.subarray(1)
				.equals(address.scriptKey.subarray(1)) ||
			!unhex(r.anchorKey.pubKey)
				.subarray(1)
				.equals(address.internalKey.subarray(1))
		)
			invalid(`receive ${r.id} keys are not its address's`);
		// Existing receipts are kept on import, so a bad file here would
		// outlast a later import of a good backup.
		for (const g of r.groupProofs ?? []) await freighter.verifyProof(unhex(g));
		const files = new Set([
			...(r.proofs ?? []).map((f) => f.file),
			...(r.file ? [r.file] : [])
		]);
		for (const f of files)
			await freighter.verifyProof(unhex(f), undefined, [
				...groupProofs,
				...(r.groupProofs ?? []).map(unhex)
			]);
	}
	const next = new Map<number, number>();
	const raise = (family: number, n: number): void => {
		if ((next.get(family) ?? 0) < n) next.set(family, n);
	};
	for (const k of backup.keyIndexes) raise(k.family, k.next);
	const seen = [
		...backup.assets.flatMap((a) => [
			a.record.scriptKeyDescriptor!,
			a.record.anchorKeyDescriptor!
		]),
		...backup.groups.map((g) => g.rawKey),
		...backup.receives.flatMap((r) => [r.scriptKey, r.anchorKey])
	];
	for (const k of seen) {
		if (!counter(k.family) || !counter(k.index)) invalid('invalid key locator');
		raise(k.family, k.index + 1);
	}

	// Counters first, so nothing restored can be handed out again.
	for (const [family, n] of next) {
		if (keyIndexes.advanceTo) await keyIndexes.advanceTo(family, n);
		else while ((await keyIndexes.reserveNext(family)) < n - 1);
	}
	let groups = 0;
	for (const g of backup.groups) {
		if (await stores.assets.getGroup(g.groupKey)) continue;
		await stores.assets.putGroup(g);
		groups++;
	}
	// Kept as watch-only records so a later backup can still prove the group
	// once every asset holding the anchor's issuance is spent or not restored.
	// Before the owned assets, which take over a record at the same outpoint.
	for (const f of anchors) await freighter.importProof(f);
	const assets: OwnedAssetRecord[] = [];
	for (const a of owned)
		assets.push(await freighter.importProof(a.file, a.own, groupProofs));
	let receives = 0;
	for (const r of backup.receives) {
		if (await stores.receives.getReceive(r.id)) continue;
		await stores.receives.putReceive(r);
		receives++;
	}
	return {
		assets,
		groups,
		receives,
		keyIndexes: [...next].map(([family, n]) => ({ family, next: n }))
	};
};
