import { sha256 } from '../encoding/hash';
import type { File } from '../proof/file';
import { decodeProof, type Proof } from '../proof/proof';
import { blockHash, type BlockHeader } from '../proof/tx';
import type { AssetSnapshot } from '../proof/verify';

export interface AnchorBlockRef {
	header: BlockHeader;
	height: number;
}

/** What a full verification of one proof file established. */
export interface VerifiedFile {
	snapshot: AssetSnapshot;
	/** Every block a proof of the file, or of an input file it carries, sits in. */
	anchors: AnchorBlockRef[];
}

const addProof = (p: Proof, out: Map<string, AnchorBlockRef>): void => {
	out.set(`${p.blockHeight}:${blockHash(p.blockHeader).toString('hex')}`, {
		header: p.blockHeader,
		height: p.blockHeight
	});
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
