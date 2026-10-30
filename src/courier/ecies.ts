import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { parseCompressedPubKey } from '../crypto';
import { TapError } from '../errors';
import { CourierErrorCode } from './errors';
import type { ChaCha20Poly1305, EcdhProvider } from './interface';

const INFO = Buffer.from('ECIES-HKDF-SHA256-XCHA20POLY1305');
const rotl = (n: number, bits: number): number =>
	((n << bits) | (n >>> (32 - bits))) >>> 0;

/** HChaCha20 subkey derivation, draft-irtf-cfrg-xchacha section 2.2. */
export const hChaCha20 = (key: Buffer, nonce: Buffer): Buffer => {
	if (key.length !== 32 || nonce.length !== 16) {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'invalid HChaCha20 input'
		);
	}
	const s = new Uint32Array(16);
	const constants = Buffer.from('expand 32-byte k');
	for (let i = 0; i < 4; i++) s[i] = constants.readUInt32LE(i * 4);
	for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
	for (let i = 0; i < 4; i++) s[12 + i] = nonce.readUInt32LE(i * 4);
	const quarter = (a: number, b: number, c: number, d: number): void => {
		s[a] = (s[a] + s[b]) >>> 0;
		s[d] = rotl(s[d] ^ s[a], 16);
		s[c] = (s[c] + s[d]) >>> 0;
		s[b] = rotl(s[b] ^ s[c], 12);
		s[a] = (s[a] + s[b]) >>> 0;
		s[d] = rotl(s[d] ^ s[a], 8);
		s[c] = (s[c] + s[d]) >>> 0;
		s[b] = rotl(s[b] ^ s[c], 7);
	};
	for (let i = 0; i < 10; i++) {
		quarter(0, 4, 8, 12);
		quarter(1, 5, 9, 13);
		quarter(2, 6, 10, 14);
		quarter(3, 7, 11, 15);
		quarter(0, 5, 10, 15);
		quarter(1, 6, 11, 12);
		quarter(2, 7, 8, 13);
		quarter(3, 4, 9, 14);
	}
	const output = Buffer.alloc(32);
	[0, 1, 2, 3, 12, 13, 14, 15].forEach((v, i) =>
		output.writeUInt32LE(s[v], i * 4)
	);
	return output;
};

const session = (
	secret: Buffer,
	nonce: Buffer
): { key: Buffer; nonce: Buffer } => {
	if (secret.length !== 32 || nonce.length !== 24) {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'invalid shared secret or nonce'
		);
	}
	const stretched = Buffer.from(hkdf(sha256, secret, nonce, INFO, 32));
	return {
		key: hChaCha20(stretched, nonce.subarray(0, 16)),
		nonce: Buffer.concat([Buffer.alloc(4), nonce.subarray(16)])
	};
};

/** tapd internal/ecies V1: version, AD length, AD, XChaCha nonce, sealed bytes. */
export const encryptEcies = async (
	secret: Buffer,
	plaintext: Buffer,
	additionalData: Buffer,
	nonce: Buffer,
	aead: ChaCha20Poly1305
): Promise<Buffer> => {
	if (additionalData.length > 255) {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'additional data exceeds 255 bytes'
		);
	}
	const s = session(secret, nonce);
	const ciphertext = await aead.encrypt(
		s.key,
		s.nonce,
		plaintext,
		additionalData
	);
	if (ciphertext.length !== plaintext.length + 16) {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'AEAD must append a 16-byte tag'
		);
	}
	return Buffer.concat([
		Buffer.from([1, additionalData.length]),
		additionalData,
		nonce,
		ciphertext
	]);
};

export const extractEcies = (
	payload: Buffer
): { additionalData: Buffer; nonce: Buffer; ciphertext: Buffer } => {
	if (
		payload.length < 2 ||
		payload[0] !== 1 ||
		payload.length < 2 + payload[1] + 24 + 16
	) {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'unsupported version or truncated envelope'
		);
	}
	const offset = 2 + payload[1];
	return {
		additionalData: Buffer.from(payload.subarray(2, offset)),
		nonce: Buffer.from(payload.subarray(offset, offset + 24)),
		ciphertext: Buffer.from(payload.subarray(offset + 24))
	};
};

export const decryptEcies = async (
	secret: Buffer,
	payload: Buffer,
	aead: ChaCha20Poly1305
): Promise<Buffer> => {
	const { additionalData, nonce, ciphertext } = extractEcies(payload);
	const s = session(secret, nonce);
	try {
		return Buffer.from(
			await aead.decrypt(s.key, s.nonce, ciphertext, additionalData)
		);
	} catch {
		throw new TapError(
			CourierErrorCode.Decryption,
			'authenticated decryption failed'
		);
	}
};

export const sealFragment = async (
	receiver: Buffer,
	plaintext: Buffer,
	ecdh: EcdhProvider,
	aead: ChaCha20Poly1305
): Promise<Buffer> => {
	parseCompressedPubKey(receiver);
	const ephemeral = await ecdh.ephemeralEcdh(receiver);
	parseCompressedPubKey(ephemeral.publicKey);
	return encryptEcies(
		ephemeral.sharedSecret,
		plaintext,
		ephemeral.publicKey,
		await ecdh.randomBytes(24),
		aead
	);
};

export const openFragment = async (
	receiver: Buffer,
	payload: Buffer,
	ecdh: EcdhProvider,
	aead: ChaCha20Poly1305
): Promise<Buffer> => {
	const { additionalData } = extractEcies(payload);
	try {
		parseCompressedPubKey(additionalData);
	} catch {
		throw new TapError(
			CourierErrorCode.InvalidCiphertext,
			'invalid ephemeral public key'
		);
	}
	return decryptEcies(await ecdh.ecdh(receiver, additionalData), payload, aead);
};
