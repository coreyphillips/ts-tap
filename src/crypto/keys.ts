import * as ecc from '@bitcoinerlab/secp256k1';
import { TapError } from '../errors';

export const KeyErrorCode = {
	/** A public key had the wrong length for its encoding. */
	InvalidKeyLength: 'ERR_CRYPTO_INVALID_KEY_LENGTH',
	/** A public key is not a valid secp256k1 point. */
	InvalidKey: 'ERR_CRYPTO_INVALID_KEY'
} as const;

/**
 * Parses a 33-byte compressed public key and checks that it is on the curve.
 * Returns a copy of the bytes.
 */
export const parseCompressedPubKey = (b: Uint8Array, what = 'key'): Buffer => {
	if (b.length !== 33) {
		throw new TapError(
			KeyErrorCode.InvalidKeyLength,
			`${what}: expected 33 bytes, got ${b.length}`
		);
	}
	if ((b[0] !== 0x02 && b[0] !== 0x03) || !ecc.isPoint(b)) {
		throw new TapError(KeyErrorCode.InvalidKey, `${what}: not a valid point`);
	}
	return Buffer.from(b);
};

/** Parses a 32-byte BIP 340 x-only key and checks that it is on the curve. */
export const parseXOnlyPubKey = (b: Uint8Array, what = 'key'): Buffer => {
	if (b.length !== 32) {
		throw new TapError(
			KeyErrorCode.InvalidKeyLength,
			`${what}: expected 32 bytes, got ${b.length}`
		);
	}
	if (!ecc.isXOnlyPoint(b)) {
		throw new TapError(KeyErrorCode.InvalidKey, `${what}: not a valid point`);
	}
	return Buffer.from(b);
};

/** The BIP 340 x-only serialization of a compressed key. */
export const toXOnly = (compressed: Uint8Array): Buffer =>
	Buffer.from(compressed.subarray(1, 33));

/**
 * BIP 341 output key: Q = P + H_TapTweak(P || data)·G, where P is the even-y
 * lift of `internalKey`. Returns Q as a 33-byte compressed key.
 */
export const tweakPubKey = (
	internalXOnly: Uint8Array,
	tweak: Uint8Array
): Buffer => {
	const res = ecc.xOnlyPointAddTweak(internalXOnly, tweak);
	if (!res) {
		throw new TapError(
			KeyErrorCode.InvalidKey,
			'tweak produced point at infinity'
		);
	}
	return Buffer.concat([
		Buffer.from([res.parity === 1 ? 0x03 : 0x02]),
		Buffer.from(res.xOnlyPubkey)
	]);
};

/** secp256k1 group order. */
export const SECP256K1_N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

/** Reduces big-endian bytes modulo n, as btcec's SetByteSlice does. */
export const scalarModN = (b: Uint8Array): Buffer => {
	const v =
		BigInt('0x' + (Buffer.from(b).toString('hex') || '0')) % SECP256K1_N;
	return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
};

export { ecc };
