import { Transaction } from 'bitcoinjs-lib';
import type { WalletFundingHop } from './lightning-engine';
import { asset, keys, proof, tapchannelmsg, tapgarden } from 'ts-tap';
import type { AssetLightningWallet } from './lightning-service';
import { point } from './lightning-dual-funding-data';

export function descendsFrom(file: proof.File, opening: string): boolean {
	const remaining = [file];
	while (remaining.length) {
		const history = remaining.pop()!;
		for (let i = 0; i < history.proofs.length; i++) {
			const p = proof.fileProofAt(history, i);
			if (point(proof.proofOutPoint(p)) === opening) return true;
			for (const input of p.additionalInputs) remaining.push(input);
		}
	}
	return false;
}

export function canonicalFundingPath(
	path: readonly WalletFundingHop[]
): WalletFundingHop[] {
	if (!Array.isArray(path)) throw Error('Invalid recovery funding path');
	let totalBytes = 0;
	return path.map(
		({
			parentTxid,
			parentOutputIndex,
			fundingTxid,
			fundingOutputIndex,
			fundingTxHex
		}) => {
			if (
				![parentTxid, fundingTxid].every(
					(id) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
				) ||
				![parentOutputIndex, fundingOutputIndex].every(
					(n) => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff
				) ||
				typeof fundingTxHex !== 'string' ||
				fundingTxHex.length > 800000 ||
				fundingTxHex.length % 2 !== 0 ||
				!/^([0-9a-f]+)$/.test(fundingTxHex)
			)
				throw Error('Invalid authenticated recovery funding descriptor');
			totalBytes +=
				fundingTxHex.length + parentTxid.length + fundingTxid.length;
			if (totalBytes > 32 * 1024 * 1024)
				throw Error('Recovery funding path exceeds the journal limit');
			return {
				parentTxid,
				parentOutputIndex,
				fundingTxid,
				fundingOutputIndex,
				fundingTxHex
			};
		}
	);
}

/**
 * The funding a payout was built for, by its funding lineage (#2151
 * T5b2): the last edge's funding outpoint, or undefined with no edge. Each
 * claim refuses a lineage that does not end at the funding it claims, so a
 * record's or a receipt's tail is its claim's funding, which names its era.
 */
export const lineageFunding = (
	lineage: readonly WalletFundingHop[] | undefined
): string | undefined => {
	if (lineage === undefined) return undefined;
	if (!Array.isArray(lineage)) throw Error('Invalid recovery funding path');
	const tail = lineage[lineage.length - 1];
	return tail && tail.fundingTxid + ':' + tail.fundingOutputIndex;
};

/**
 * Verify only the exact splice path authorized by the original engine's
 * receipt journal. With `conversion` (#2151 T5b4a, contract v1.2 section
 * 3), `opening` is a conversion era's own funding, from its `final` part,
 * and the engine's lineage of the era's claims starts with the era's
 * record edge, from the conversion's parent to that funding: when the
 * first edge's funding is `opening`, the walk verifies from the second edge
 * on, every other rule standing. A restored claim of a conversion era's
 * row passes it too (#2151 T7a), the row's outpoint the era's own funding.
 * Without it, as for every era 0 claim and every restore by an opening
 * row, the lineage starts at `opening`.
 */
export async function fundingDescendsFrom(
	wallet: AssetLightningWallet,
	funding: asset.OutPoint,
	opening: string,
	authenticated: readonly WalletFundingHop[],
	conversion = false
): Promise<boolean> {
	let lineage = canonicalFundingPath(authenticated);
	// Only the first edge, and only when it ends at the era's own funding:
	// the record edge spends the conversion's parent, which this side holds
	// no proof of, and an in-era child's issuance spliced in from a wallet
	// coin has no history at the era's funding to answer for it.
	if (
		conversion &&
		lineage.length &&
		lineage[0].fundingTxid + ':' + lineage[0].fundingOutputIndex === opening
	)
		lineage = lineage.slice(1);
	if (!lineage.length) return point(funding) === opening;
	if (!wallet.chain.getTransaction) return false;
	const last = lineage[lineage.length - 1];
	if (point(funding) !== last.fundingTxid + ':' + last.fundingOutputIndex)
		return false;
	let previous = opening;
	const txs = new Map<string, Transaction>();
	const load = async (id: string): Promise<Transaction | undefined> => {
		if (txs.has(id)) return txs.get(id);
		const tx = Transaction.fromBuffer(
			proof.encodeTx(await wallet.chain.getTransaction!(id))
		);
		if (tx.getId() !== id) return undefined;
		txs.set(id, tx);
		return tx;
	};
	const seen = new Set([opening.slice(0, 64)]);
	for (const hop of lineage) {
		if (
			previous !== hop.parentTxid + ':' + hop.parentOutputIndex ||
			seen.has(hop.fundingTxid)
		)
			return false;
		seen.add(hop.fundingTxid);
		const recorded = Transaction.fromHex(hop.fundingTxHex);
		if (recorded.getId() !== hop.fundingTxid || recorded.version !== 2)
			return false;
		const actual = await load(hop.fundingTxid),
			output = actual?.outs[hop.fundingOutputIndex];
		if (
			!actual ||
			!output ||
			output.script.length !== 34 ||
			!output.script.subarray(0, 2).equals(Buffer.of(0x51, 32)) ||
			(recorded.hasWitnesses() &&
				!recorded.toBuffer().equals(actual.toBuffer()))
		)
			return false;
		const shared = actual.ins.flatMap((i, n) =>
			point(i) === previous ? [n] : []
		);
		if (shared.length !== 1) return false;
		const index = shared[0],
			witness = actual.ins[index].witness;
		if (witness.length !== 1 || witness[0].length !== 64) return false;
		const coins: Transaction['outs'] = [];
		for (const input of actual.ins) {
			const prev = await load(
				Buffer.from(input.hash).reverse().toString('hex')
			);
			const coin = prev?.outs[input.index];
			if (!coin) return false;
			coins.push(coin);
		}
		const key = coins[index].script;
		if (
			key.length !== 34 ||
			!key.subarray(0, 2).equals(Buffer.of(0x51, 32)) ||
			!keys.ecc.verifySchnorr(
				actual.hashForWitnessV1(
					index,
					coins.map((o) => o.script),
					coins.map((o) => o.value),
					0
				),
				key.subarray(2),
				witness[0]
			)
		)
			return false;
		const mined = proof.decodeTx(actual.toBuffer());
		const status = await wallet.chain.transactionStatus?.(
			proof.txid(mined),
			output.script
		);
		if (status && status !== 'confirmed') return false;
		const block = await tapgarden.buriedBlock(wallet.chain, mined, 1);
		if (
			!proof.verifyTxMerkleProof(
				tapgarden.anchorMerkleProof(block),
				mined,
				block.header.merkleRoot
			)
		)
			return false;
		previous = hop.fundingTxid + ':' + hop.fundingOutputIndex;
	}
	return true;
}

/**
 * Authenticate the winning carrier against its chain inclusion and all
 * selected issuance histories. `conversion` is `fundingDescendsFrom`'s,
 * passed by a conversion era's HTLC claims (#2151 T5b4a) and by a
 * restored balance claim of a conversion era's row (#2151 T7a).
 */
export async function confirmedPayoutHistories(
	wallet: AssetLightningWallet,
	files: proof.File[],
	funding: asset.OutPoint,
	outputs: tapchannelmsg.AssetOutput[],
	depth: number,
	requireComplete: boolean,
	opening?: string,
	lineage: readonly WalletFundingHop[] = [],
	conversion = false
): Promise<Map<string, proof.File>> {
	await tapgarden.refreshChainInclusion(wallet.chain, { files }, depth);
	const units = outputs.reduce((n, out) => n + out.proof.asset.amount, 0n);
	const histories = new Map<string, proof.File>();
	for (const out of outputs) {
		const id = out.assetId.toString('hex');
		const history = files.find((f) => {
			const p = proof.fileLastProof(f),
				op = proof.proofOutPoint(p);
			return (
				op.hash.equals(funding.hash) &&
				op.index === funding.index &&
				asset.assetId(p.asset).equals(out.assetId)
			);
		});
		if (
			!history ||
			histories.has(id) ||
			!asset.assetId(out.proof.asset).equals(out.assetId) ||
			out.amount !== out.proof.asset.amount
		)
			throw Error('Missing or ambiguous funding history for payout');
		proof.appendProof(history, out.proof);
		const verified = await proof.verifyFile(
			history,
			wallet.freighter.verifierContext()
		);
		if (requireComplete && verified.scriptRoot.rootNode().nodeSum() !== units)
			throw Error('Incomplete payout or funding history for this opening');
		histories.set(id, history);
	}
	if (
		opening &&
		![...histories.values()].some((history) =>
			descendsFrom(history, opening)
		) &&
		!(await fundingDescendsFrom(wallet, funding, opening, lineage, conversion))
	)
		throw Error('Incomplete payout or funding history for this opening');
	return histories;
}
