import { asset, proof, tapgarden } from 'ts-tap';
import type { ConversionProposal } from './lightning-conversion-propose';
import {
	fundingFiles,
	hex,
	ownedScript,
	unbytes,
	unhex
} from './lightning-dual-funding-data';
import type {
	IAssetConversionTerms,
	IAssetConversionWithdrawalReceipt
} from './lightning-engine';

/*
 * The owned outputs of a conversion's giver (#2151 T7b, contract v1.2
 * section 2 and N4): the entries confirm's file checks expect at this
 * side's own keys, built once for confirm and once for the backup's row.
 * Confirm imports these outputs as the giver's own, to bitcoin its
 * withdrawal and to an asset its change, and their proof files live only
 * in the host store's conversion parts, so a backup must carry them. This
 * is a leaf: it imports the data module and ts-tap at run time, and only
 * types besides, because the era module, which projects the backup's rows,
 * and the lock module, whose confirm checks the files, both import it, and
 * the lock module already imports the backup module, which imports the era
 * module. The `ours` check stays in the lock module: it needs the wallet,
 * which no backup has, so the restored import runs it itself.
 */

/** One owned output's file as the checks expect it: an output and issuance, its units, keys and group. */
export interface OwnedEntry {
	outputIndex: number;
	assetId: string;
	amount: bigint;
	/** The asset script key, 33 bytes in hex. */
	script: string;
	/** The anchor's internal key, 33 bytes in hex. */
	internal: string;
	/** The issuance's group key, or none. */
	group?: string;
}

/**
 * A giver's owned conversion output as the backup carries it (#2151 T7b,
 * contract v1.2 section 1), fields in this order. The candidate is
 * witness-less, the key records are descriptors, and the files are public
 * proofs: nothing here can sign.
 */
export interface ConversionOutputRow {
	version: 1;
	/** To bitcoin the withdrawal, to an asset the change. */
	kind: 'withdrawal' | 'change';
	channelId: string;
	attempt: string;
	finalDigest: string;
	/** The candidate transaction, witness-less, hex. */
	candidate: string;
	/** The binding's lock depth. */
	minimumDepth: number;
	/** The conversion's parent outpoint, display-order txid. */
	parent: { txid: string; outputIndex: number };
	/** The giver's selected asset records the candidate spends: none to bitcoin. */
	inputs: { anchorOutPoint: string; assetId: string; scriptKey: string }[];
	/** The owned script key record, as the plan keeps it. */
	script: tapgarden.KeyRecord;
	/** The owned anchor key record, as the plan keeps it. */
	anchor: tapgarden.KeyRecord;
	/** One entry per output and issuance, its amount decimal. */
	expected: {
		outputIndex: number;
		assetId: string;
		amount: string;
		script: string;
		internal: string;
		group?: string;
	}[];
	/** The proof files at those outputs, hex, each once. */
	files: string[];
}

/** A bundle's or a parent's last proofs, as `fundingFiles` reads a bundle. */
export const lastProofs = (raw: Buffer): proof.Proof[] =>
	fundingFiles(raw).files.map(proof.fileLastProof);
/** An asset's group key in hex, or none. */
export const groupOf = (a: asset.Asset): string | undefined =>
	a.groupKey ? hex(a.groupKey.groupPubKey) : undefined;

/** Owned key records as the files must name them: the asset script key and the anchor's internal key, in hex. */
export const ownedKeys = (
	script: tapgarden.KeyRecord,
	anchor: tapgarden.KeyRecord
): { script: string; internal: string } => ({
	script: hex(ownedScript(script)),
	internal: hex(tapgarden.keyFromRecord(anchor).pubKey)
});

/**
 * To bitcoin, at the giver: one entry per output and issuance of the
 * withdrawal receipts retain kept, their units summed, at this side's
 * withdrawal keys, each with the issuance's group as the parent's funding
 * proofs name it; and the receipts' files, each once, in the order they
 * first come. Two movements into one output and issuance carry one file.
 */
export const withdrawalEntries = (
	keys: { script: string; internal: string },
	fundingProofs: string,
	withdrawals: readonly IAssetConversionWithdrawalReceipt[]
): { entries: OwnedEntry[]; files: string[] } => {
	const groups = new Map(
		lastProofs(unhex(fundingProofs)).map((p) => [
			hex(asset.assetId(p.asset)),
			groupOf(p.asset)
		])
	);
	const entries = new Map<string, OwnedEntry>();
	const files = new Set<string>();
	for (const r of withdrawals) {
		const at = r.outputIndex + '/' + r.assetId;
		const was = entries.get(at);
		if (was) was.amount += BigInt(r.units);
		else
			entries.set(at, {
				outputIndex: r.outputIndex,
				assetId: r.assetId,
				amount: BigInt(r.units),
				script: keys.script,
				internal: keys.internal,
				group: groups.get(r.assetId)
			});
		files.add(r.proof);
	}
	return { entries: [...entries.values()], files: [...files] };
};

/**
 * To an asset: the candidate's outputs in serial order, the funding at
 * serial 2, then the proposals' outputs (the giver's only: the taker adds
 * none).
 */
export const candidateSerials = (
	pair: readonly ConversionProposal[]
): bigint[] =>
	[2n, ...pair.flatMap((p) => p.outputs.map((o) => BigInt(o.serial)))].sort(
		(a, b) => (a < b ? -1 : a > b ? 1 : 0)
	);

/** To an asset: each issuance's first-commitment units, both sides summed. */
export const fundedUnits = (
	terms: IAssetConversionTerms
): Map<string, bigint> => {
	const funded = new Map<string, bigint>();
	for (const u of terms.firstCommitment.units ?? [])
		funded.set(
			u.assetId,
			(funded.get(u.assetId) ?? 0n) + BigInt(u.opener) + BigInt(u.acceptor)
		);
	return funded;
};

/**
 * To an asset, with the giver's proposal's `asset-change` output at output
 * `at`: one entry per issuance whose remainder over the trade is positive,
 * the giver's input units less `funded`, at that output with the
 * proposal's change keys and its group. None without a remainder.
 */
export const changeEntries = (
	given: ConversionProposal,
	funded: ReadonlyMap<string, bigint>,
	at: number
): OwnedEntry[] => {
	const change = given.outputs.find((o) => o.role === 'asset-change')!;
	const held = new Map<string, bigint>();
	for (const input of given.inputs)
		for (const a of input.assets) {
			const coin = proof.decodeProof(unbytes(a.proof)).asset;
			const id = hex(asset.assetId(coin));
			held.set(id, (held.get(id) ?? 0n) + coin.amount);
		}
	const out: OwnedEntry[] = [];
	for (const [id, units] of held) {
		const left = units - (funded.get(id) ?? 0n);
		if (left > 0n)
			out.push({
				outputIndex: at,
				assetId: id,
				amount: left,
				script: change.script,
				internal: change.key,
				group: given.group
			});
	}
	return out;
};
