import { expect } from 'chai';
import { createCipheriv, createDecipheriv } from 'crypto';
import { bech32m } from 'bech32';
import { isTapError, type TapError } from '../../src/errors';
import {
	decodeBigSize,
	decodeTlvStream,
	encodeBigSize,
	encodeTlvStream,
	parseRequestUri,
	sha256,
	type TlvRecord
} from '../../src/encoding';
import {
	decodeAltLeaf,
	decodeAltLeaves,
	decodeAsset,
	decodeGenesis,
	decodeGroupKeyReveal,
	decodePrevId,
	decodePrevWitnesses,
	decodeSplitCommitment,
	decodeSplitCommitmentRoot,
	decodeTxWitness,
	decodeWitness,
	encodeAltLeaf,
	encodeAltLeaves,
	encodeAsset,
	encodeGenesis,
	encodeGroupKeyReveal,
	encodePrevId,
	encodePrevWitnesses,
	encodeSplitCommitment,
	encodeSplitCommitmentRoot,
	encodeTxWitness,
	encodeWitness,
	formatOutPoint,
	parseOutPoint,
	type Asset
} from '../../src/asset';
import {
	decodeAssetProof,
	decodeCommitmentProof,
	decodeTaprootAssetProof,
	decodeTapscriptPreimage,
	encodeAssetProof,
	encodeCommitmentProof,
	encodeTaprootAssetProof,
	encodeTapscriptPreimage
} from '../../src/commitment';
import {
	decodeProof as decodeMssmtProof,
	encodeProof as encodeMssmtProof
} from '../../src/mssmt';
import {
	decodeBlock,
	decodeBlockHeader,
	decodeCommitmentProofs,
	decodeFile,
	decodeMetaJson,
	decodeMetaReveal,
	decodeProof,
	decodeTaprootCommitmentProof,
	decodeTaprootProof,
	decodeTaprootProofs,
	decodeTapscriptProof,
	decodeTx,
	decodeTxMerkleProof,
	encodeBlockHeader,
	encodeCommitmentProofs,
	encodeFile,
	encodeMetaReveal,
	encodeProof,
	encodeTaprootCommitmentProof,
	encodeTaprootProof,
	encodeTaprootProofs,
	encodeTapscriptProof,
	encodeTx,
	encodeTxMerkleProof,
	fileProofs,
	type Proof
} from '../../src/proof';
import {
	decodeAddress,
	decodeAddressRecords,
	encodeAddressRecords,
	MAX_ADDRESS_LENGTH
} from '../../src/address';
import { decodePacket, encodePacket } from '../../src/tappsbt';
import {
	decodeSendFragment,
	decryptEcies,
	encodeSendFragment,
	openFragment,
	sealFragment,
	type ChaCha20Poly1305,
	type EcdhProvider,
	type SendFragment
} from '../../src/courier';
import {
	decodeScriptNum,
	encodeScriptNum,
	parseControlBlock
} from '../../src/tapscript';
import { ecc, parseCompressedPubKey, parseXOnlyPubKey } from '../../src/crypto';
import { loadVectors, readTestdata } from '../helpers';

// Every decoder here reads bytes from another party. The properties: decoding
// arbitrary or mutated input either returns or throws a TapError, an accepted
// input re-encodes to the same bytes, and a value survives encode then decode.
// A failure prints the seed; rerun with TAP_FUZZ_SEED set to it.
const SEED = Number(process.env.TAP_FUZZ_SEED || 0x7a9c0de5) >>> 0;
const RUNS = Number(process.env.TAP_FUZZ_RUNS || 300);

class Rng {
	private s: number;

	constructor(seed: number) {
		this.s = seed >>> 0;
	}

	// mulberry32
	next(): number {
		this.s = (this.s + 0x6d2b79f5) >>> 0;
		let t = this.s;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}

	int(n: number): number {
		return Math.floor(this.next() * n);
	}

	bytes(n: number): Buffer {
		const b = Buffer.alloc(n);
		for (let i = 0; i < n; i++) b[i] = this.int(256);
		return b;
	}

	pick<T>(xs: readonly T[]): T {
		return xs[this.int(xs.length)];
	}
}

// Each codec gets its own stream, so adding a codec leaves the others' inputs
// unchanged.
const rngFor = (name: string): Rng =>
	new Rng(sha256(Buffer.from(`${SEED}:${name}`)).readUInt32BE(0));

/** One random edit of the kind a corrupt or hostile peer produces. */
const mutate = (rng: Rng, input: Buffer): Buffer => {
	const b = Buffer.from(input);
	const at = (): number => rng.int(Math.max(b.length, 1));
	switch (rng.int(7)) {
		case 0: {
			if (b.length === 0) return rng.bytes(1);
			for (let i = 1 + rng.int(4); i > 0; i--) b[at()] ^= 1 << rng.int(8);
			return b;
		}
		case 1:
			return b.subarray(0, rng.int(b.length + 1));
		case 2: {
			const i = rng.int(b.length + 1);
			return Buffer.concat([
				b.subarray(0, i),
				rng.bytes(1 + rng.int(8)),
				b.subarray(i)
			]);
		}
		case 3: {
			const i = rng.int(b.length + 1);
			return Buffer.concat([b.subarray(0, i), b.subarray(i + 1 + rng.int(8))]);
		}
		case 4: {
			// Turns a length or count into a large BigSize or varint prefix.
			if (b.length > 0) b[at()] = rng.pick([0x00, 0xfc, 0xfd, 0xfe, 0xff]);
			return b;
		}
		case 5: {
			// Nudges a length by one either way.
			if (b.length > 0) {
				const i = at();
				b[i] = (b[i] + (rng.int(2) ? 1 : 255)) & 0xff;
			}
			return b;
		}
		default: {
			const i = rng.int(b.length + 1);
			const j = i + rng.int(Math.min(16, b.length - i) + 1);
			return Buffer.concat([b.subarray(0, j), b.subarray(i, j), b.subarray(j)]);
		}
	}
};

/** A well formed TLV stream of random records, to get past the outer layer. */
const randomTlv = (rng: Rng): Buffer => {
	const records: TlvRecord[] = [];
	let type = 0n;
	for (let n = rng.int(6); n > 0; n--) {
		type += BigInt(rng.int(4));
		records.push({
			type,
			value: rng.bytes(rng.pick([0, 1, 2, 8, 32, 33, 36]))
		});
		type += 1n;
	}
	return encodeTlvStream(records);
};

const show = (b: Buffer): string => {
	const h = b.toString('hex');
	return h.length > 400 ? `${h.slice(0, 400)}...(${b.length} bytes)` : h;
};

interface Codec<T> {
	name: string;
	seeds: Buffer[];
	decode(b: Buffer): T | Promise<T>;
	encode?(v: T): Buffer;
	/**
	 * Every accepted input re-encodes to itself. Most TLV decoders, like Go's,
	 * also accept explicit default values, unused padding bits and other
	 * forms the encoder never writes, so for them the property is that the
	 * encoding is a fixed point: it decodes, and re-encodes unchanged.
	 */
	canonical?: boolean;
	/** True for an encoder error that is a known gap, listed where it is set. */
	unencodable?(e: unknown): boolean;
	/** Codes with which it may reject its own re-encoding: known gaps. */
	selfRejects?: readonly string[];
	/** Fraction of RUNS, for decoders with large inputs. */
	weight?: number;
	/** Also feed random TLV streams. */
	tlv?: boolean;
}

/** Decodes `b`; a thrown TapError is a rejection, anything else fails the test. */
const attempt = async <T>(
	c: Codec<T>,
	b: Buffer,
	what: string
): Promise<{ ok: true; value: T } | { ok: false; error: TapError }> => {
	let value: T;
	try {
		value = await c.decode(b);
	} catch (e) {
		if (isTapError(e)) return { ok: false, error: e };
		throw new Error(
			`${c.name} threw ${String(e)} on ${what} (seed ${SEED}): ${show(b)}`
		);
	}
	return { ok: true, value };
};

/** Checks that `value`, decoded from `input`, re-encodes as `c` promises. */
const reencode = async <T>(
	c: Codec<T>,
	value: T,
	input: Buffer,
	what: string
): Promise<void> => {
	if (!c.encode) return;
	const where = `${c.name} on ${what} (seed ${SEED}): ${show(input)}`;
	let bytes: Buffer;
	try {
		bytes = c.encode(value);
	} catch (e) {
		if (c.unencodable?.(e)) return;
		throw new Error(`cannot re-encode what ${where} accepted: ${String(e)}`);
	}
	if (c.canonical) {
		expect(bytes.toString('hex'), `re-encoding ${where}`).equal(
			input.toString('hex')
		);
		return;
	}
	const again = await attempt(c, bytes, `the re-encoding of ${what}`);
	if (!again.ok && c.selfRejects?.includes(again.error.code)) return;
	if (!again.ok) {
		throw new Error(
			`rejects its own re-encoding (${again.error.code}), ${where}`
		);
	}
	expect(
		c.encode(again.value).toString('hex'),
		`re-encoding twice, ${where}`
	).equal(bytes.toString('hex'));
};

const checkCodec = async <T>(c: Codec<T>): Promise<void> => {
	expect(c.seeds.length, `${c.name} has seeds`).greaterThan(0);
	for (const seed of c.seeds) {
		const r = await attempt(c, seed, 'a valid encoding');
		expect(r.ok, `${c.name} accepts ${show(seed)}`).equal(true);
		if (!r.ok || !c.encode) continue;
		await reencode(c, r.value, seed, 'a valid encoding');
		const again = await c.decode(c.encode(r.value));
		expect(again, `${c.name} decode(encode(v))`).deep.equal(r.value);
	}

	const rng = rngFor(c.name);
	const runs = Math.max(20, Math.round(RUNS * (c.weight ?? 1)));
	for (let i = 0; i < runs; i++) {
		const kind = rng.int(c.tlv ? 4 : 3);
		let input: Buffer;
		let what: string;
		if (kind === 0) {
			input = rng.bytes(rng.int(80));
			what = `random bytes, run ${i}`;
		} else if (kind === 3) {
			input = randomTlv(rng);
			what = `a random TLV stream, run ${i}`;
		} else {
			input = rng.pick(c.seeds);
			for (let n = 1 + rng.int(3); n > 0; n--) input = mutate(rng, input);
			what = `a mutated encoding, run ${i}`;
		}
		const r = await attempt(c, input, what);
		if (r.ok) await reencode(c, r.value, input, what);
	}
};

const hexFile = (name: string): Buffer =>
	Buffer.from(readTestdata(name).trim(), 'hex');
const uniq = (bs: Buffer[]): Buffer[] => {
	const seen = new Set<string>();
	return bs.filter((b) => {
		const k = b.toString('hex');
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
};
const defined = <T>(xs: (T | undefined)[]): T[] =>
	xs.filter((x): x is T => x !== undefined);

// Corpus: tapd's vectors, and the parts of the proofs they hold.
const proofSeeds = [
	hexFile('proof.hex'),
	hexFile('ownership-proof.hex'),
	...['proof_tlv_encoding_generated.json', 'proof_tlv_encoding_regtest.json']
		.flatMap((f) => loadVectors(f).valid_test_cases)
		.map((tc: { expected: string }) => Buffer.from(tc.expected, 'hex'))
];
const fileSeed = hexFile('proof-file.hex');
const proofs: Proof[] = [
	...proofSeeds.map((b) => decodeProof(b)),
	...fileProofs(decodeFile(fileSeed))
];
const assetSeeds = [
	hexFile('asset.hex'),
	...loadVectors('asset_tlv_encoding_generated.json').valid_test_cases.map(
		(tc: { expected: string }) => Buffer.from(tc.expected, 'hex')
	)
];
const assets: Asset[] = [
	...assetSeeds.map((b) => decodeAsset(b)),
	...proofs.map((p) => p.asset)
];
const witnesses = assets.flatMap((a) => a.prevWitnesses);
const splitRootAssets = defined(
	witnesses.map((w) => w.splitCommitment?.rootAsset)
);
const allAssets = [...assets, ...splitRootAssets];
const inclusion = proofs.map((p) => p.inclusionProof);
const taprootProofs = [
	...inclusion,
	...proofs.flatMap((p) => p.exclusionProofs),
	...defined(proofs.map((p) => p.splitRootProof))
];
const commitmentProofs = defined(taprootProofs.map((t) => t.commitmentProof));
const addressStrings: string[] = loadVectors(
	'address_tlv_encoding_generated.json'
).valid_test_cases.map((tc: { expected: string }) => tc.expected);
const addresses = addressStrings.map((s) => decodeAddress(s));
const packetSeeds = [
	hexFile('packet.hex'),
	...loadVectors('psbt_encoding_generated.json').valid_test_cases.map(
		(tc: { expected: string }) => Buffer.from(tc.expected, 'base64')
	)
];

const fragment: SendFragment = {
	version: 1,
	blockHeader: proofs[0].blockHeader,
	blockHeight: 840_000,
	outPoint: { hash: Buffer.alloc(32, 1), index: 2 },
	outputs: [
		{
			assetId: Buffer.alloc(32, 4),
			assetVersion: 1,
			amount: 5n,
			derivationMethod: 0,
			scriptKey: proofs[0].asset.scriptKey
		},
		{
			assetId: Buffer.alloc(32, 5),
			assetVersion: 0,
			amount: 18446744073709551615n,
			derivationMethod: 0,
			scriptKey: proofs[0].asset.scriptKey
		}
	],
	taprootAssetRoot: Buffer.alloc(32, 6),
	unknownOddTypes: [{ type: 13n, value: Buffer.from('ff', 'hex') }]
};

// A commitment proof may omit its merkle proof, or carry it empty, and still
// decode, as in Go. Its encoding then holds an empty merkle proof, which the
// decoder rejects as truncated.
const EMPTY_MERKLE_PROOF = ['ERR_ENCODING_TRUNCATED'] as const;
// An address with no courier record decodes, as in Go, but encodes an empty
// courier that the decoder rejects.
const NO_COURIER = ['ERR_ADDRESS_INVALID_PROOF_COURIER_ADDR'] as const;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const codecs: Codec<any>[] = [
	{
		name: 'decodeTlvStream',
		seeds: [Buffer.alloc(0), randomTlv(new Rng(1)), randomTlv(new Rng(2))],
		decode: (b) => decodeTlvStream(b),
		encode: encodeTlvStream,
		tlv: true,
		canonical: true
	},
	{
		name: 'decodeAsset',
		seeds: uniq([...assetSeeds, ...allAssets.map(encodeAsset)]),
		decode: decodeAsset,
		encode: encodeAsset,
		tlv: true
	},
	{
		name: 'decodeGenesis',
		seeds: uniq(allAssets.map((a) => encodeGenesis(a.genesis))),
		decode: decodeGenesis,
		encode: encodeGenesis,
		canonical: true
	},
	{
		name: 'decodePrevId',
		seeds: uniq(defined(witnesses.map((w) => w.prevId)).map(encodePrevId)),
		decode: decodePrevId,
		encode: encodePrevId,
		canonical: true
	},
	{
		name: 'decodeTxWitness',
		seeds: uniq(witnesses.map((w) => encodeTxWitness(w.txWitness))),
		decode: decodeTxWitness,
		encode: encodeTxWitness,
		canonical: true
	},
	{
		name: 'decodeWitness',
		seeds: uniq(witnesses.map((w) => encodeWitness(w))),
		decode: decodeWitness,
		encode: (w) => encodeWitness(w),
		tlv: true
	},
	{
		name: 'decodePrevWitnesses',
		seeds: uniq(allAssets.map((a) => encodePrevWitnesses(a.prevWitnesses))),
		decode: decodePrevWitnesses,
		encode: (w) => encodePrevWitnesses(w)
	},
	{
		name: 'decodeSplitCommitment',
		seeds: uniq(
			defined(witnesses.map((w) => w.splitCommitment)).map(
				encodeSplitCommitment
			)
		),
		decode: decodeSplitCommitment,
		encode: encodeSplitCommitment
	},
	{
		name: 'decodeSplitCommitmentRoot',
		seeds: uniq(
			defined(allAssets.map((a) => a.splitCommitmentRoot)).map(
				encodeSplitCommitmentRoot
			)
		),
		decode: decodeSplitCommitmentRoot,
		encode: encodeSplitCommitmentRoot,
		canonical: true
	},
	{
		name: 'decodeGroupKeyReveal',
		seeds: uniq(
			defined(proofs.map((p) => p.groupKeyReveal)).map(encodeGroupKeyReveal)
		),
		decode: decodeGroupKeyReveal,
		encode: encodeGroupKeyReveal,
		tlv: true,
		// Like Go, a V0 reveal may carry a tapscript root of any length up to
		// 32 bytes, but encodeGroupKeyReveal only writes 0 or 32.
		unencodable: (e) =>
			isTapError(e) && /tapscript root must be empty or 32/.test(String(e))
	},
	{
		name: 'decodeAltLeaf',
		seeds: uniq(proofs.flatMap((p) => p.altLeaves).map(encodeAltLeaf)),
		decode: decodeAltLeaf,
		encode: encodeAltLeaf,
		tlv: true
	},
	{
		name: 'decodeAltLeaves',
		seeds: uniq(proofs.map((p) => encodeAltLeaves(p.altLeaves))),
		decode: decodeAltLeaves,
		encode: encodeAltLeaves
	},
	{
		name: 'mssmt decodeProof',
		seeds: uniq([
			...defined(witnesses.map((w) => w.splitCommitment?.proof)).map(
				encodeMssmtProof
			),
			...defined(proofs.map((p) => p.rootLocatorProof)).map(encodeMssmtProof)
		]),
		decode: decodeMssmtProof,
		encode: encodeMssmtProof,
		canonical: true
	},
	{
		name: 'decodeTapscriptPreimage',
		seeds: uniq(
			defined(commitmentProofs.map((c) => c.tapSiblingPreimage)).map(
				encodeTapscriptPreimage
			)
		),
		decode: decodeTapscriptPreimage,
		encode: encodeTapscriptPreimage,
		canonical: true
	},
	{
		name: 'decodeAssetProof',
		seeds: uniq(
			defined(commitmentProofs.map((c) => c.proof.assetProof)).map(
				encodeAssetProof
			)
		),
		decode: decodeAssetProof,
		encode: encodeAssetProof,
		tlv: true,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeTaprootAssetProof',
		seeds: uniq(
			commitmentProofs.map((c) =>
				encodeTaprootAssetProof(c.proof.taprootAssetProof)
			)
		),
		decode: decodeTaprootAssetProof,
		encode: encodeTaprootAssetProof,
		tlv: true,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeCommitmentProof',
		seeds: uniq(commitmentProofs.map((c) => encodeCommitmentProof(c.proof))),
		decode: decodeCommitmentProof,
		encode: encodeCommitmentProof,
		tlv: true,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeCommitmentProofs',
		seeds: uniq([
			...commitmentProofs.map((c) => encodeCommitmentProofs(c.stxoProofs)),
			...commitmentProofs.map((c) => encodeCommitmentProofs(c.spenderProofs))
		]),
		decode: decodeCommitmentProofs,
		encode: encodeCommitmentProofs,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeTaprootCommitmentProof',
		seeds: uniq(commitmentProofs.map(encodeTaprootCommitmentProof)),
		decode: decodeTaprootCommitmentProof,
		encode: encodeTaprootCommitmentProof,
		tlv: true,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeTapscriptProof',
		seeds: uniq(
			defined(taprootProofs.map((t) => t.tapscriptProof)).map(
				encodeTapscriptProof
			)
		),
		decode: decodeTapscriptProof,
		encode: encodeTapscriptProof,
		tlv: true
	},
	{
		name: 'decodeTaprootProof',
		seeds: uniq(taprootProofs.map(encodeTaprootProof)),
		decode: decodeTaprootProof,
		encode: encodeTaprootProof,
		tlv: true,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeTaprootProofs',
		seeds: uniq(proofs.map((p) => encodeTaprootProofs(p.exclusionProofs))),
		decode: decodeTaprootProofs,
		encode: encodeTaprootProofs,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeMetaReveal',
		seeds: uniq(defined(proofs.map((p) => p.metaReveal)).map(encodeMetaReveal)),
		decode: decodeMetaReveal,
		encode: encodeMetaReveal,
		tlv: true
	},
	{
		name: 'decodeTx',
		seeds: uniq(proofs.map((p) => encodeTx(p.anchorTx))),
		decode: decodeTx,
		encode: (t) => encodeTx(t),
		canonical: true
	},
	{
		name: 'decodeBlockHeader',
		seeds: uniq(proofs.map((p) => encodeBlockHeader(p.blockHeader))),
		decode: decodeBlockHeader,
		encode: encodeBlockHeader,
		canonical: true
	},
	{
		name: 'decodeBlock',
		seeds: [hexFile('12-tx-block.hex'), hexFile('odd-block.hex')],
		decode: decodeBlock,
		weight: 0.5
	},
	{
		name: 'decodeTxMerkleProof',
		seeds: uniq(proofs.map((p) => encodeTxMerkleProof(p.txMerkleProof))),
		decode: decodeTxMerkleProof,
		encode: encodeTxMerkleProof
	},
	{
		name: 'proof decodeProof',
		seeds: uniq([...proofSeeds, ...proofs.map(encodeProof)]),
		decode: decodeProof,
		encode: encodeProof,
		tlv: true,
		weight: 0.7,
		selfRejects: EMPTY_MERKLE_PROOF
	},
	{
		name: 'decodeFile',
		seeds: [fileSeed],
		decode: decodeFile,
		encode: encodeFile,
		weight: 0.5
	},
	{
		name: 'decodeAddressRecords',
		seeds: uniq(addresses.map(encodeAddressRecords)),
		decode: (b) => decodeAddressRecords(b, 'taprt'),
		encode: encodeAddressRecords,
		tlv: true,
		selfRejects: NO_COURIER
	},
	{
		name: 'decodePacket',
		seeds: uniq(packetSeeds),
		decode: decodePacket,
		encode: encodePacket,
		weight: 0.5
	},
	{
		name: 'decodeSendFragment',
		seeds: [encodeSendFragment(fragment)],
		decode: decodeSendFragment,
		encode: encodeSendFragment,
		tlv: true
	},
	{
		name: 'decodeMetaJson',
		seeds: [
			Buffer.from('{"decimal_display":2}'),
			Buffer.from('{"a":[1,{"b":null}],"c":"\\u00e9"}'),
			Buffer.from('null')
		],
		decode: decodeMetaJson
	},
	{
		name: 'decodeScriptNum',
		seeds: [-1, 0, 1, 127, 128, -255, 32767, 2 ** 31 - 1].map(encodeScriptNum),
		decode: (b) => decodeScriptNum(b),
		encode: encodeScriptNum,
		canonical: true
	},
	{
		name: 'parseControlBlock',
		seeds: [0, 1, 3].map((n) =>
			Buffer.concat([
				Buffer.from([0xc1]),
				proofs[0].asset.scriptKey.subarray(1),
				Buffer.alloc(32 * n, n + 1)
			])
		),
		decode: parseControlBlock,
		encode: (cb) =>
			Buffer.concat([
				Buffer.from([cb.leafVersion | (cb.outputKeyYIsOdd ? 1 : 0)]),
				cb.internalKey,
				...cb.inclusionProof
			]),
		canonical: true
	},
	{
		name: 'parseCompressedPubKey',
		seeds: uniq(allAssets.map((a) => a.scriptKey)),
		decode: (b) => parseCompressedPubKey(b),
		encode: (k) => k,
		canonical: true
	},
	{
		name: 'parseXOnlyPubKey',
		seeds: uniq(allAssets.map((a) => a.scriptKey.subarray(1))),
		decode: (b) => parseXOnlyPubKey(b),
		encode: (k) => k,
		canonical: true
	}
];

const aead: ChaCha20Poly1305 = {
	encrypt(key, nonce, plaintext, aad): Buffer {
		const c = createCipheriv('chacha20-poly1305', key, nonce, {
			authTagLength: 16
		});
		c.setAAD(aad, { plaintextLength: plaintext.length });
		return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
	},
	decrypt(key, nonce, ciphertext, aad): Buffer {
		const c = createDecipheriv('chacha20-poly1305', key, nonce, {
			authTagLength: 16
		});
		c.setAAD(aad, { plaintextLength: ciphertext.length - 16 });
		c.setAuthTag(ciphertext.subarray(-16));
		return Buffer.concat([c.update(ciphertext.subarray(0, -16)), c.final()]);
	}
};
const scalar = Buffer.alloc(32, 3);
const receiver = Buffer.from(ecc.pointFromScalar(scalar, true)!);
const ephemeral = Buffer.alloc(32, 7);
const ecdh: EcdhProvider = {
	async ephemeralEcdh(remote) {
		return {
			publicKey: Buffer.from(ecc.pointFromScalar(ephemeral, true)!),
			sharedSecret: sha256(
				Buffer.from(ecc.pointMultiply(remote, ephemeral, true)!)
			)
		};
	},
	async ecdh(_receiver, remote) {
		return sha256(Buffer.from(ecc.pointMultiply(remote, scalar, true)!));
	},
	async randomBytes(length) {
		return Buffer.alloc(length, 9);
	}
};

describe(`codec properties (TAP_FUZZ_SEED=${SEED})`, function () {
	this.timeout(60_000);

	for (const c of codecs) {
		it(c.name, () => checkCodec(c));
	}

	it('openFragment and decryptEcies', async () => {
		const plaintext = encodeSendFragment(fragment);
		const sealed = await sealFragment(receiver, plaintext, ecdh, aead);
		const { sharedSecret: secret } = await ecdh.ephemeralEcdh(receiver);
		await checkCodec({
			name: 'openFragment',
			seeds: [sealed],
			decode: (b) => openFragment(receiver, b, ecdh, aead),
			weight: 0.5
		});
		await checkCodec({
			name: 'decryptEcies',
			seeds: [sealed],
			decode: (b) => decryptEcies(secret, b, aead),
			weight: 0.5
		});
		expect(await openFragment(receiver, sealed, ecdh, aead)).deep.equal(
			plaintext
		);
	});

	it('decodeBigSize', () => {
		const rng = rngFor('decodeBigSize');
		for (let i = 0; i < RUNS * 3; i++) {
			const b = rng.bytes(rng.int(10));
			if (b.length > 0) b[0] = rng.pick([b[0], 0xfd, 0xfe, 0xff]);
			let r: { value: bigint; size: number };
			try {
				r = decodeBigSize(b);
			} catch (e) {
				expect(isTapError(e), `${String(e)} on ${show(b)}`).equal(true);
				continue;
			}
			expect(show(encodeBigSize(r.value))).equal(show(b.subarray(0, r.size)));
		}
		for (const v of [0n, 0xfcn, 0xfdn, 0xffffn, 0x10000n, 2n ** 64n - 1n]) {
			expect(decodeBigSize(encodeBigSize(v)).value).equal(v);
		}
	});

	it('decodeAddress', () => {
		const rng = rngFor('decodeAddress');
		const charset = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
		const tryDecode = (s: string, what: string): void => {
			let a;
			try {
				a = decodeAddress(s);
			} catch (e) {
				if (isTapError(e)) return;
				throw new Error(
					`decodeAddress threw ${String(e)} on ${what} (seed ${SEED}): ${s}`
				);
			}
			// Re-encoding with the same checksum constant gives the input back.
			const words = bech32m.toWords(encodeAddressRecords(a));
			const back = bech32m.encode(a.hrp, words, MAX_ADDRESS_LENGTH);
			if (back === s.toLowerCase()) return;
			// An address with no courier record decodes, but its re-encoding
			// carries an empty courier that the decoder rejects, as in Go.
			if (a.proofCourierAddr === '') return;
			let again;
			try {
				again = decodeAddress(back);
			} catch (e) {
				throw new Error(
					`decodeAddress accepted ${s} but not its re-encoding ${back}: ${String(
						e
					)} (seed ${SEED}, ${what})`
				);
			}
			expect(again).deep.equal(a);
		};
		for (const s of addressStrings) tryDecode(s, 'a valid address');
		for (let i = 0; i < RUNS; i++) {
			const s = rng.pick(addressStrings);
			if (rng.int(2)) {
				// Corrupt the string: most fail the checksum.
				const chars = s.split('');
				const j = rng.int(chars.length);
				chars[j] = rng.int(4) ? rng.pick(charset.split('')) : 'B';
				tryDecode(
					chars.join('').slice(0, rng.int(2) ? undefined : j),
					`run ${i}`
				);
			} else {
				// Corrupt the records under a valid checksum.
				const a = decodeAddress(s);
				const body = mutate(rng, encodeAddressRecords(a));
				tryDecode(
					bech32m.encode(a.hrp, bech32m.toWords(body), MAX_ADDRESS_LENGTH),
					`mutated records, run ${i}`
				);
			}
		}
	});

	it('parseOutPoint and parseRequestUri', () => {
		const rng = rngFor('strings');
		const outPoints = proofs.map((p) => formatOutPoint(p.prevOut));
		const uris = [
			'universerpc://localhost:10029',
			'authmailbox+universerpc://h:1',
			'hashmail://mailbox.terminal.lightning.today:443',
			'https://[::1]:8089/path?q=1'
		];
		const corrupt = (s: string): string => {
			const b = mutate(rng, Buffer.from(s, 'latin1'));
			return rng.int(2) ? b.toString('latin1') : b.toString('utf8');
		};
		for (const s of outPoints) {
			expect(formatOutPoint(parseOutPoint(s))).equal(s);
		}
		for (let i = 0; i < RUNS; i++) {
			const op = corrupt(rng.pick(outPoints));
			try {
				// Hex case and leading zeros of the index are not kept.
				const o = parseOutPoint(op);
				expect(parseOutPoint(formatOutPoint(o))).deep.equal(o);
			} catch (e) {
				expect(isTapError(e), `parseOutPoint ${String(e)} on ${op}`).equal(
					true
				);
			}
			// Returns undefined for anything Go rejects, and never throws.
			const uri = corrupt(rng.pick(uris));
			expect(() => parseRequestUri(uri), uri).not.throw();
		}
		for (const u of uris) expect(parseRequestUri(u)).not.equal(undefined);
	});
});
