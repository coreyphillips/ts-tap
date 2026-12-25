import { asset, encoding, proof, tapgarden } from 'ts-tap';
import { hex } from './lightning-dual-funding-data';

/** A block a proof of a verified file, or of a file it carries, sits in. */
export interface FundingAnchor {
	header: proof.BlockHeader;
	height: number;
}
/**
 * What one verification of a splice funding's proof file established: its
 * last snapshot, the groups its own geneses revealed, and every block a
 * proof of it, or of a file it carries, sits in. It keeps no file bytes.
 */
export interface VerifiedFundingFile {
	readonly snapshot: proof.AssetSnapshot;
	readonly groups: ReadonlySet<string>;
	readonly anchors: readonly FundingAnchor[];
}
/**
 * One call's funding files, each as the adoption reads it (at the funding
 * block, refreshed when anything moved), and each file's snapshot. The
 * snapshot of a file not verified in this process is verified when asked,
 * so a file's own checks run before the next file is verified.
 */
export interface CheckedFundingFiles {
	files: proof.File[];
	snapshot(index: number): Promise<proof.AssetSnapshot>;
}

const anchorKey = (a: FundingAnchor): string =>
	a.height + ':' + hex(proof.blockHash(a.header));
const addAnchor = (a: FundingAnchor, out: Map<string, FundingAnchor>): void => {
	const key = anchorKey(a);
	if (!out.has(key)) out.set(key, a);
};
/** The block of `p`, and every block of the files it carries. */
const addProof = (p: proof.Proof, out: Map<string, FundingAnchor>): void => {
	addAnchor({ header: p.blockHeader, height: p.blockHeight }, out);
	for (const f of p.additionalInputs)
		for (const hp of f.proofs) addProof(proof.decodeProof(hp.proofBytes), out);
};
/** The group a proof's genesis reveals, which `verifyFileFrom` vouches for in the file's later proofs. */
const revealed = (p: proof.Proof): string | undefined =>
	p.groupKeyReveal && p.asset.groupKey && asset.isGenesisAsset(p.asset)
		? hex(p.asset.groupKey.groupPubKey)
		: undefined;
/** `context` with each header read once in the call, its outcome shared. */
const readOnce = (context: proof.VerifierContext): proof.VerifierContext => {
	const read = new Map<string, Promise<void>>();
	return {
		...context,
		headerVerifier: (header, height): Promise<void> => {
			const key = anchorKey({ header, height });
			let known = read.get(key);
			if (!known) {
				known = context.headerVerifier(header, height);
				read.set(key, known);
				known.catch(() => read.delete(key));
			}
			return known;
		}
	};
};

/**
 * `file` with its last proof moved to `block` when that proof names `tx`'s
 * placeholder block, as finalize builds a splice candidate's proofs before
 * the candidate is mined. This is the move refresh makes, since a
 * placeholder is never on the best chain. Any other file is answered as it
 * is.
 */
export function fundingTip(
	file: proof.File,
	tx: proof.MsgTx,
	block: proof.AnchorBlock
): proof.File {
	const tip = proof.fileLastProof(file),
		placeholder = proof.placeholderBlock(tx);
	if (
		tip.blockHeight !== placeholder.height ||
		!proof
			.blockHash(tip.blockHeader)
			.equals(proof.blockHash(placeholder.header)) ||
		!proof.txid(tip.anchorTx).equals(proof.txid(tx))
	)
		return file;
	tip.blockHeader = block.header;
	tip.blockHeight = block.height;
	tip.txMerkleProof = tapgarden.anchorMerkleProof(block);
	const moved = { version: file.version, proofs: [...file.proofs] };
	proof.replaceLastProof(moved, tip);
	return moved;
}

/**
 * A splice funding's proof files this process verified, in full or from a
 * verified file they extend, by the SHA-256 of the bytes verified and the
 * verifier's activation height, as the library's `VerifiedFiles` keys them.
 * The least recently used entry is dropped past `limit`. Nothing is
 * persisted: a restart verifies each file in full once.
 *
 * Its callers share one verifier context, and only the context's
 * activation height is keyed: a call that finds its key being verified
 * waits for that verify and shares its context and its outcome, a
 * transient failure of a chain read included.
 */
export class VerifiedFundingFiles {
	private readonly entries = new Map<string, VerifiedFundingFile>();
	private readonly pending = new Map<string, Promise<VerifiedFundingFile>>();
	constructor(private readonly limit = 256) {}
	static key(bytes: Buffer, activationHeight?: number): string {
		return `${activationHeight ?? '-'}:${hex(encoding.sha256(bytes))}`;
	}
	get(key: string): VerifiedFundingFile | undefined {
		const v = this.entries.get(key);
		if (v) {
			this.entries.delete(key);
			this.entries.set(key, v);
		}
		return v;
	}
	set(key: string, v: VerifiedFundingFile): void {
		this.entries.delete(key);
		this.entries.set(key, v);
		while (this.entries.size > this.limit)
			this.entries.delete(this.entries.keys().next().value as string);
	}
	/**
	 * One call's check of a splice funding's files. Each file whose tip is
	 * the funding transaction's placeholder is moved to `funding.block`, the
	 * block the caller proved; when every file so moved was verified before
	 * and every block their proofs sit in is still the best chain's, nothing
	 * is refreshed or verified again. Otherwise the files are refreshed as
	 * the adoption always did, and each is looked up as it then is: one not
	 * verified before is verified from the verified file it extends, when
	 * that file and every file its last proof carries were, or else in full.
	 *
	 * `chain` and `context.headerVerifier` must answer from one chain: a
	 * file found here is checked against the best chain through `chain`
	 * alone (on a hit, or by the refresh before a file is looked up), where
	 * a full verify reads its headers through `context`. The adoption passes
	 * the wallet's chain and its freighter's context, which
	 * `createBeignetAdapter` builds on one `BeignetChain`.
	 */
	async check(
		chain: tapgarden.ReorgChain,
		context: proof.VerifierContext,
		bundle: readonly { file: proof.File; bytes: Buffer }[],
		depth: number,
		funding?: { tx: proof.MsgTx; block: proof.AnchorBlock }
	): Promise<CheckedFundingFiles> {
		const at = context.activationHeight;
		const anchored = bundle.map(({ file, bytes }) => {
			// A tip that cannot be read is left as it is, so it misses and the
			// refresh below refuses it where the adoption always did: after
			// the files before it.
			let moved = file;
			try {
				if (funding) moved = fundingTip(file, funding.tx, funding.block);
			} catch {
				moved = file;
			}
			return moved === file
				? { file, bytes }
				: { file: moved, bytes: proof.encodeFile(moved) };
		});
		const hits = anchored.flatMap(({ bytes }) => {
			const hit = this.get(VerifiedFundingFiles.key(bytes, at));
			return hit ? [hit] : [];
		});
		if (hits.length === bundle.length && (await current(chain, hits)))
			return {
				files: anchored.map(({ file }) => file),
				snapshot: async (i): Promise<proof.AssetSnapshot> => hits[i].snapshot
			};
		const files = bundle.map(({ file }) => file);
		const moved = await tapgarden.refreshChainInclusion(
			chain,
			{ files },
			depth
		);
		const keys = files.map((f, i) =>
			VerifiedFundingFiles.key(
				moved ? proof.encodeFile(f) : bundle[i].bytes,
				at
			)
		);
		const ctx = readOnce(context);
		return {
			files,
			snapshot: (i): Promise<proof.AssetSnapshot> =>
				this.verified(files[i], keys[i], ctx)
		};
	}
	/** The snapshot of `file`, from its entry, the verify in flight for its key, or a verify of its own. */
	private async verified(
		file: proof.File,
		key: string,
		ctx: proof.VerifierContext
	): Promise<proof.AssetSnapshot> {
		const known = this.get(key);
		if (known) return known.snapshot;
		let run = this.pending.get(key);
		if (!run) {
			const started = this.verify(file, ctx).then((v) => {
				this.set(key, v);
				return v;
			});
			const done = (): void => {
				if (this.pending.get(key) === started) this.pending.delete(key);
			};
			started.then(done, done);
			this.pending.set(key, started);
			run = started;
		}
		return (await run).snapshot;
	}
	private async verify(
		file: proof.File,
		ctx: proof.VerifierContext
	): Promise<VerifiedFundingFile> {
		const at = ctx.activationHeight,
			n = file.proofs.length,
			last = proof.fileLastProof(file);
		const prefix =
			n > 1
				? this.get(
						VerifiedFundingFiles.key(
							proof.encodeFile({
								version: file.version,
								proofs: file.proofs.slice(0, -1)
							}),
							at
						)
					)
				: undefined;
		const carried = new Map<string, VerifiedFundingFile | undefined>();
		for (const f of last.additionalInputs) {
			const key = VerifiedFundingFiles.key(proof.encodeFile(f), at);
			carried.set(key, this.get(key));
		}
		const out = new Map<string, FundingAnchor>();
		if (prefix && [...carried.values()].every((v) => v !== undefined)) {
			// The last proof alone, against the verified file it extends, each
			// file it carries answered by that file's own verification.
			const snapshot = await proof.verifyFileFrom(
				file,
				n - 1,
				prefix.snapshot,
				{
					...ctx,
					fileVerifier: async (f): Promise<proof.AssetSnapshot> => {
						const v = carried.get(
							VerifiedFundingFiles.key(proof.encodeFile(f), at)
						);
						if (!v) throw Error('Unverified carried proof file');
						return v.snapshot;
					},
					groupVerifier: async (key): Promise<void> => {
						if (!prefix.groups.has(hex(key))) await ctx.groupVerifier(key);
					}
				}
			);
			for (const v of [prefix, ...carried.values()])
				for (const a of v!.anchors) addAnchor(a, out);
			addAnchor({ header: last.blockHeader, height: last.blockHeight }, out);
			const groups = new Set(prefix.groups),
				group = revealed(last);
			if (group) groups.add(group);
			return { snapshot, groups, anchors: [...out.values()] };
		}
		const snapshot = await proof.verifyFile(file, ctx);
		const groups = new Set<string>();
		for (const hp of file.proofs) {
			const p = proof.decodeProof(hp.proofBytes),
				group = revealed(p);
			if (group) groups.add(group);
			addProof(p, out);
		}
		return { snapshot, groups, anchors: [...out.values()] };
	}
}
/** Whether every distinct block of `entries` is still the best chain's at its height, each read once. */
async function current(
	chain: tapgarden.ReorgChain,
	entries: readonly VerifiedFundingFile[]
): Promise<boolean> {
	const anchors = new Map<string, FundingAnchor>();
	for (const e of entries) for (const a of e.anchors) addAnchor(a, anchors);
	try {
		for (const a of anchors.values())
			await chain.verifyHeader(a.header, a.height);
		return true;
	} catch {
		return false;
	}
}
