import { sha256 } from '../encoding/hash';
import type { File } from '../proof/file';
import { decodeProof, type Proof } from '../proof/proof';
import { blockHash, type BlockHeader } from '../proof/tx';
import type { AssetSnapshot } from '../proof/verify';

export interface AnchorBlockRef {
	header: BlockHeader;
	height: number;
	/**
	 * Set once the header was seen on the best chain at the reorg-safe depth.
	 * A block that was replaced while shallow also ages, so depth alone
	 * does not show it is still on the best chain.
	 */
	buried?: boolean;
}

/** What a full verification of one proof file established. */
export interface VerifiedFile {
	snapshot: AssetSnapshot;
	/** Every block a proof of the file, or of an input file it carries, sits in. */
	anchors: AnchorBlockRef[];
}

const addProof = (p: Proof, out: Map<string, AnchorBlockRef>): void => {
	const key = `${p.blockHeight}:${blockHash(p.blockHeader).toString('hex')}`;
	// A known block keeps its ref, so whether it is buried carries over.
	if (!out.has(key))
		out.set(key, { header: p.blockHeader, height: p.blockHeight });
	for (const f of p.additionalInputs) addFile(f, out);
};

const addFile = (f: File, out: Map<string, AnchorBlockRef>): void => {
	for (const hp of f.proofs) addProof(decodeProof(hp.proofBytes), out);
};

/** The blocks of `f`, and of `appended` when it extends a file already known. */
export const fileAnchors = (
	f: File | undefined,
	known: readonly AnchorBlockRef[] = [],
	appended?: Proof
): AnchorBlockRef[] => {
	const out = new Map<string, AnchorBlockRef>();
	for (const a of known)
		out.set(`${a.height}:${blockHash(a.header).toString('hex')}`, a);
	if (f) addFile(f, out);
	if (appended) addProof(appended, out);
	return [...out.values()];
};

/**
 * Marks the anchors at least `depth` deep under `tip`. Only for headers
 * checked on the best chain after `tip` was read.
 */
export const markBuried = (
	anchors: AnchorBlockRef[],
	tip: number,
	depth: number
): AnchorBlockRef[] => {
	for (const a of anchors) if (tip - a.height + 1 >= depth) a.buried = true;
	return anchors;
};

/**
 * Proof files this process verified in full, by the SHA-256 of their bytes
 * and the verifier settings that change the outcome. Least recently used
 * entries are dropped past `limit`.
 */
export class VerifiedFiles {
	private readonly entries = new Map<string, VerifiedFile>();
	constructor(private readonly limit = 1024) {}
	static key(bytes: Buffer, activationHeight?: number): string {
		return `${activationHeight ?? '-'}:${sha256(bytes).toString('hex')}`;
	}
	get(key: string): VerifiedFile | undefined {
		const v = this.entries.get(key);
		if (v) {
			this.entries.delete(key);
			this.entries.set(key, v);
		}
		return v;
	}
	set(key: string, v: VerifiedFile): void {
		this.entries.delete(key);
		this.entries.set(key, v);
		while (this.entries.size > this.limit)
			this.entries.delete(this.entries.keys().next().value as string);
	}
	delete(key: string): void {
		this.entries.delete(key);
	}
}
