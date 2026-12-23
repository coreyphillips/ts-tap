import { Transaction } from 'bitcoinjs-lib';
import { asset, proof, type tapgarden } from 'ts-tap';
import type { ConversionProposal } from '../src/lightning-conversion-propose';
import {
	hex,
	ownedScript,
	unbytes,
	unpack
} from '../src/lightning-dual-funding-data';
import type {
	IAssetConversionExitReceipt,
	IAssetConversionTerms
} from '../src/lightning-engine';

/*
 * The owned output row a giver's backup carries (#2151 T7b, contract v1.2
 * section 1), written out here from a store's rows as their writers wrote
 * them: an independent derivation of the projection, for the pins of
 * every file whose backups gain one. It decodes the parts itself and reads
 * the proof files' bytes as the parts keep them, so a projection that
 * drifts from the parts shows.
 */

/** A store's rows, by key. */
type Rows = Record<string, string>;

export const OUTPUT_PREFIX = 'tap/recovery/v1/conversion-output/';
const ATTEMPT = 'dual-conversion/v1/attempt/';

/**
 * The owned row `attempt` gives in `rows`, or undefined: a taker's record,
 * a record with no final digest, an abandoned one, or a giver's to an
 * asset with no change. To bitcoin the withdrawal at this side's keys, one
 * entry per output and issuance of the retained receipts, their units
 * summed, the group from the parent's funding proofs, the receipts' files
 * each once; to an asset the change at the change output, one entry per
 * issuance with a positive remainder over the first commitment, and the
 * bundle's files at that output only.
 */
export const ownedRowOf = (
	rows: Rows,
	attempt: string
): { key: string; value: string } | undefined => {
	const at = ATTEMPT + attempt;
	const record = JSON.parse(rows[at]) as {
		channelId: string;
		direction: string;
		role?: string;
		state: string;
		finalDigest?: string;
		parent: { txid: string; outputIndex: number };
	};
	if (
		record.role !== 'giver' ||
		record.state === 'abandoned' ||
		record.finalDigest === undefined
	)
		return undefined;
	const local = unpack<{
		selected: tapgarden.OwnedAssetRecord[];
		withdrawalScript?: tapgarden.KeyRecord;
		withdrawalAnchor?: tapgarden.KeyRecord;
		changeScript?: tapgarden.KeyRecord;
		changeAnchor?: tapgarden.KeyRecord;
	}>(unbytes(rows[at + '/local']));
	const final = JSON.parse(rows[at + '/final']) as {
		transaction: string;
		fundingIndex: number;
		proofs: string;
	};
	const tx = Transaction.fromBuffer(unbytes(final.transaction));
	for (const input of tx.ins) input.witness = [];
	const depth = unpack<{ minimumDepth: number }>(
		unbytes(rows[at + '/binding'])
	).minimumDepth;
	const toAsset = record.direction === 'to-asset';
	const script = toAsset ? local.changeScript! : local.withdrawalScript!;
	const anchor = toAsset ? local.changeAnchor! : local.withdrawalAnchor!;
	const keys = {
		script: hex(ownedScript(script)),
		internal: anchor.pubKey
	};
	const entries: {
		outputIndex: number;
		assetId: string;
		amount: bigint;
		group?: string;
	}[] = [];
	const files: string[] = [];
	const lastOf = (file: Buffer): proof.Proof =>
		proof.fileLastProof(proof.decodeFile(file));
	const groupOf = (p: proof.Proof): string | undefined =>
		p.asset.groupKey ? hex(p.asset.groupKey.groupPubKey) : undefined;
	if (!toAsset) {
		const exits = JSON.parse(
			rows[at + '/exits']
		) as IAssetConversionExitReceipt;
		const parent = JSON.parse(rows[at + '/parent']) as {
			fundingProofs: string;
		};
		const bundle = unpack<{ files: string[] }>(
			Buffer.from(parent.fundingProofs, 'hex')
		);
		const groups = new Map(
			bundle.files.map((f) => {
				const p = lastOf(unbytes(f));
				return [hex(asset.assetId(p.asset)), groupOf(p)];
			})
		);
		for (const r of exits.withdrawals) {
			const was = entries.find(
				(e) => e.outputIndex === r.outputIndex && e.assetId === r.assetId
			);
			if (was) was.amount += BigInt(r.units);
			else
				entries.push({
					outputIndex: r.outputIndex,
					assetId: r.assetId,
					amount: BigInt(r.units),
					group: groups.get(r.assetId)
				});
			if (!files.includes(r.proof)) files.push(r.proof);
		}
	} else {
		const pair = unpack<string[]>(unbytes(rows[at + '/paired'])).map((p) =>
			unpack<ConversionProposal>(unbytes(p))
		);
		const terms = JSON.parse(rows[at + '/terms']) as IAssetConversionTerms;
		const given = pair.find((p) => p.role === 'giver')!;
		const change = given.outputs.find((o) => o.role === 'asset-change');
		if (!change) return undefined;
		const serials = [
			2n,
			...pair.flatMap((p) => p.outputs.map((o) => BigInt(o.serial)))
		].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		const index = serials.indexOf(BigInt(change.serial));
		const funded = new Map<string, bigint>();
		for (const u of terms.firstCommitment.units ?? [])
			funded.set(
				u.assetId,
				(funded.get(u.assetId) ?? 0n) + BigInt(u.opener) + BigInt(u.acceptor)
			);
		const held = new Map<string, bigint>();
		for (const input of given.inputs)
			for (const a of input.assets) {
				const coin = proof.decodeProof(unbytes(a.proof)).asset;
				const id = hex(asset.assetId(coin));
				held.set(id, (held.get(id) ?? 0n) + coin.amount);
			}
		for (const [id, units] of held) {
			const left = units - (funded.get(id) ?? 0n);
			if (left > 0n)
				entries.push({
					outputIndex: index,
					assetId: id,
					amount: left,
					group: given.group
				});
		}
		if (!entries.length) return undefined;
		const bundle = unpack<{ files: string[] }>(unbytes(final.proofs));
		for (const f of bundle.files) {
			const raw = unbytes(f);
			const p = lastOf(raw);
			if (
				entries.some(
					(e) =>
						e.outputIndex === p.inclusionProof.outputIndex &&
						e.assetId === hex(asset.assetId(p.asset))
				) &&
				!files.includes(hex(raw))
			)
				files.push(hex(raw));
		}
	}
	const { pubKey: sp, family: sf, index: si } = script;
	const { pubKey: ap, family: af, index: ai } = anchor;
	return {
		key: OUTPUT_PREFIX + record.channelId + '/' + record.finalDigest,
		value: JSON.stringify({
			version: 1,
			kind: toAsset ? 'change' : 'withdrawal',
			channelId: record.channelId,
			attempt,
			finalDigest: record.finalDigest,
			candidate: tx.toHex(),
			minimumDepth: depth,
			parent: {
				txid: record.parent.txid,
				outputIndex: record.parent.outputIndex
			},
			inputs: local.selected.map((r) => ({
				anchorOutPoint: r.anchorOutPoint,
				assetId: r.assetId,
				scriptKey: r.scriptKey
			})),
			script: { pubKey: sp, family: sf, index: si },
			anchor: { pubKey: ap, family: af, index: ai },
			expected: entries.map((e) => ({
				outputIndex: e.outputIndex,
				assetId: e.assetId,
				amount: String(e.amount),
				script: keys.script,
				internal: keys.internal,
				...(e.group !== undefined && { group: e.group })
			})),
			files
		})
	};
};

/** Every owned row the giver records of `rows` give, sorted by key: what a backup of those rows carries. */
export const ownedRowsOf = (rows: Rows): { key: string; value: string }[] =>
	Object.keys(rows)
		.filter((k) => /^dual-conversion\/v1\/attempt\/[0-9a-f]{64}$/.test(k))
		.flatMap((k) => ownedRowOf(rows, k.slice(ATTEMPT.length)) ?? [])
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
