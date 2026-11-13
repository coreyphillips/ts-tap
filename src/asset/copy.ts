import type { TlvRecord } from '../encoding';
import { ComputedNode, Proof } from '../mssmt';
import type {
	Asset,
	Genesis,
	GroupKey,
	OutPoint,
	PrevId,
	SplitCommitment,
	Witness
} from './types';

const copyOutPoint = (o: OutPoint): OutPoint => ({
	hash: Buffer.from(o.hash),
	index: o.index
});

export const copyGenesis = (g: Genesis): Genesis => ({
	...g,
	firstPrevOut: copyOutPoint(g.firstPrevOut),
	metaHash: Buffer.from(g.metaHash)
});

export const copyPrevId = (p: PrevId): PrevId => ({
	outPoint: copyOutPoint(p.outPoint),
	id: Buffer.from(p.id),
	scriptKey: Buffer.from(p.scriptKey)
});

// nodeHash() hands out the node's own buffer, so the proof is copied too.
const copySplitCommitment = (sc: SplitCommitment): SplitCommitment => ({
	proof: new Proof(
		sc.proof.nodes.map(
			(n) => new ComputedNode(Buffer.from(n.nodeHash()), n.nodeSum())
		)
	),
	rootAsset: copyAsset(sc.rootAsset)
});

export const copyWitness = (w: Witness): Witness => {
	const out: Witness = { txWitness: w.txWitness.map((b) => Buffer.from(b)) };
	if (w.prevId) out.prevId = copyPrevId(w.prevId);
	if (w.splitCommitment) {
		out.splitCommitment = copySplitCommitment(w.splitCommitment);
	}
	return out;
};

const copyGroupKey = (g: GroupKey): GroupKey => {
	const out: GroupKey = { groupPubKey: Buffer.from(g.groupPubKey) };
	if (g.version !== undefined) out.version = g.version;
	if (g.rawKey) out.rawKey = Buffer.from(g.rawKey);
	if (g.tapscriptRoot) out.tapscriptRoot = Buffer.from(g.tapscriptRoot);
	if (g.customSubtreeRoot) {
		out.customSubtreeRoot = Buffer.from(g.customSubtreeRoot);
	}
	return out;
};

const copyRecords = (rs: readonly TlvRecord[]): TlvRecord[] =>
	rs.map((r) => ({ type: r.type, value: Buffer.from(r.value) }));

/** A deep copy that shares no buffers or objects with `a`, as Go's Asset.Copy. */
export const copyAsset = (a: Asset): Asset => {
	const out: Asset = {
		version: a.version,
		genesis: copyGenesis(a.genesis),
		amount: a.amount,
		lockTime: a.lockTime,
		relativeLockTime: a.relativeLockTime,
		prevWitnesses: a.prevWitnesses.map(copyWitness),
		scriptVersion: a.scriptVersion,
		scriptKey: Buffer.from(a.scriptKey),
		unknownOddTypes: copyRecords(a.unknownOddTypes)
	};
	if (a.splitCommitmentRoot) {
		out.splitCommitmentRoot = {
			hash: Buffer.from(a.splitCommitmentRoot.hash),
			sum: a.splitCommitmentRoot.sum
		};
	}
	if (a.tweakedScriptKey) {
		const t = a.tweakedScriptKey;
		out.tweakedScriptKey = {
			rawKey: { ...t.rawKey, pubKey: Buffer.from(t.rawKey.pubKey) },
			tweak: Buffer.from(t.tweak),
			...(t.type !== undefined ? { type: t.type } : {})
		};
	}
	if (a.groupKey) out.groupKey = copyGroupKey(a.groupKey);
	return out;
};
