import { TapError } from '../errors';
import { ByteReader, ByteWriter, sha256 } from '../encoding';
import { ProofErrorCode } from './errors';
import { META_DATA_MAX_SIZE_BYTES } from './meta';
import { decodeProof, encodeProof, type Proof } from './proof';

/** "TAPF": the prefix of an encoded proof file. */
export const FILE_MAGIC_BYTES = Buffer.from([0x54, 0x41, 0x50, 0x46]);

export const FileVersion = {
	V0: 0
} as const;

/** Go's FileMaxNumProofs. */
export const FILE_MAX_NUM_PROOFS = 420_000;
/** Go's FileMaxProofSizeBytes. */
export const FILE_MAX_PROOF_SIZE_BYTES = 128 * META_DATA_MAX_SIZE_BYTES;
/** Go's FileMaxSizeBytes. */
export const FILE_MAX_SIZE_BYTES = 500 * 1024 * 1024;

/** An encoded proof and its link in the file's hash chain. */
export interface HashedProof {
	proofBytes: Buffer;
	/** sha256(previous hash || proofBytes), all zeroes before the first. */
	hash: Buffer;
}

/** A proof file: an asset's full provenance, oldest proof first. */
export interface File {
	version: number;
	proofs: HashedProof[];
}

const ZERO_HASH = Buffer.alloc(32);

export const hashProof = (proofBytes: Buffer, prevHash: Buffer): Buffer =>
	sha256(prevHash, proofBytes);

const link = (proofs: readonly Buffer[]): HashedProof[] => {
	let prev: Buffer = ZERO_HASH;
	return proofs.map((proofBytes) => {
		const hash = hashProof(proofBytes, prev);
		prev = hash;
		return { proofBytes, hash };
	});
};

export const newFile = (
	version: number,
	proofs: readonly Proof[] = []
): File => ({
	version,
	proofs: link(proofs.map(encodeProof))
});

/** A file from already encoded proofs. */
export const newFileRaw = (
	version: number,
	proofs: readonly Buffer[]
): File => ({
	version,
	proofs: link(proofs)
});

export const encodeFile = (f: File): Buffer => {
	const w = new ByteWriter().writeBytes(FILE_MAGIC_BYTES).writeU32(f.version);
	w.writeBigSize(f.proofs.length);
	for (const p of f.proofs) {
		w.writeVarBytes(p.proofBytes).writeBytes(p.hash);
	}
	return w.toBuffer();
};

/** Decodes a file, checking every link of the hash chain on the way. */
export const decodeFile = (b: Buffer): File => {
	const r = new ByteReader(b);
	if (r.remaining < 4 || !r.readBytes(4).equals(FILE_MAGIC_BYTES)) {
		throw new TapError(
			ProofErrorCode.InvalidFileMagic,
			'invalid prefix magic bytes'
		);
	}
	const version = r.readU32();
	const n = r.readBigSize();
	if (n > BigInt(FILE_MAX_NUM_PROOFS)) {
		throw new TapError(ProofErrorCode.FileTooLarge, 'too many proofs in file');
	}
	const proofs: HashedProof[] = [];
	let prev: Buffer = ZERO_HASH;
	for (let i = 0n; i < n; i++) {
		const len = r.readBigSize();
		if (len > BigInt(FILE_MAX_PROOF_SIZE_BYTES)) {
			throw new TapError(
				ProofErrorCode.FileTooLarge,
				'proof in file too large'
			);
		}
		const proofBytes = r.readBytes(Number(len));
		const hash = r.readBytes(32);
		const expected = hashProof(proofBytes, prev);
		if (!hash.equals(expected)) {
			throw new TapError(
				ProofErrorCode.FileHashChainMismatch,
				`invalid checksum at proof ${i}`
			);
		}
		proofs.push({ proofBytes, hash });
		prev = hash;
	}
	// Go reads a file from a stream and ignores what follows it.
	return { version, proofs };
};

/** Recomputes the hash chain and checks every stored hash against it. */
export const checkFileHashChain = (f: File): void => {
	let prev: Buffer = ZERO_HASH;
	f.proofs.forEach((p, i) => {
		const expected = hashProof(p.proofBytes, prev);
		if (!p.hash.equals(expected)) {
			throw new TapError(
				ProofErrorCode.FileHashChainMismatch,
				`invalid checksum at proof ${i}`
			);
		}
		prev = expected;
	});
};

export const isUnknownFileVersion = (f: File): boolean =>
	f.version !== FileVersion.V0;

/** Go's File.IsValid: non-empty and of a known version. */
export const validateFile = (f: File): void => {
	if (f.proofs.length === 0)
		throw new TapError(ProofErrorCode.FileEmpty, 'empty proof file');
	if (isUnknownFileVersion(f)) {
		throw new TapError(
			ProofErrorCode.UnknownFileVersion,
			`file version ${f.version}`
		);
	}
};

const checkIndex = (f: File, index: number): void => {
	validateFile(f);
	if (!Number.isInteger(index) || index < 0 || index >= f.proofs.length) {
		throw new TapError(
			ProofErrorCode.FileIndexOutOfRange,
			`invalid index ${index}`
		);
	}
};

export const fileRawProofAt = (f: File, index: number): Buffer => {
	checkIndex(f, index);
	return Buffer.from(f.proofs[index].proofBytes);
};

export const fileProofAt = (f: File, index: number): Proof =>
	decodeProof(fileRawProofAt(f, index));

export const fileLastProof = (f: File): Proof => {
	validateFile(f);
	return fileProofAt(f, f.proofs.length - 1);
};

/** Every proof in the file, decoded, oldest first. */
export const fileProofs = (f: File): Proof[] =>
	f.proofs.map((p) => decodeProof(p.proofBytes));

export const appendProofRaw = (f: File, proofBytes: Buffer): void => {
	if (isUnknownFileVersion(f)) {
		throw new TapError(
			ProofErrorCode.UnknownFileVersion,
			`file version ${f.version}`
		);
	}
	const prev =
		f.proofs.length > 0 ? f.proofs[f.proofs.length - 1].hash : ZERO_HASH;
	f.proofs.push({ proofBytes, hash: hashProof(proofBytes, prev) });
};

export const appendProof = (f: File, p: Proof): void =>
	appendProofRaw(f, encodeProof(p));

/** Replaces the proof at `index` and re-links every later hash. */
export const replaceProofAt = (f: File, index: number, p: Proof): void => {
	checkIndex(f, index);
	const proofBytes = encodeProof(p);
	const prev = index > 0 ? f.proofs[index - 1].hash : ZERO_HASH;
	f.proofs[index] = { proofBytes, hash: hashProof(proofBytes, prev) };
	for (let i = index + 1; i < f.proofs.length; i++) {
		f.proofs[i] = {
			proofBytes: f.proofs[i].proofBytes,
			hash: hashProof(f.proofs[i].proofBytes, f.proofs[i - 1].hash)
		};
	}
};

export const replaceLastProof = (f: File, p: Proof): void =>
	replaceProofAt(f, f.proofs.length - 1, p);
