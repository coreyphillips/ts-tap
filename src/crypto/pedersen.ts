import { hmac } from '@noble/hashes/hmac';
import { ripemd160 } from '@noble/hashes/ripemd160';
import { sha256 } from '@noble/hashes/sha256';
import { sha512 } from '@noble/hashes/sha512';
import { TapError } from '../errors';
import { ecc, KeyErrorCode } from './keys';

/** secp256k1 group order. */
const CURVE_N = BigInt(
	'0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'
);

/**
 * lnd's TaprootNUMSKey, the default second generator for Pedersen
 * commitments.
 */
export const TAPROOT_NUMS_KEY = Buffer.from(
	'02dca094751109d0bd055d03565874e8276dd53e926b44e3bd1bb6bf4bc130a279',
	'hex'
);

/** Reduces 32 big-endian bytes modulo n, as btcec's SetByteSlice does. */
const scalarModN = (b: Uint8Array): Buffer => {
	const v = BigInt('0x' + (Buffer.from(b).toString('hex') || '0')) % CURVE_N;
	return Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
};

const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

/** The opening of a Pedersen commitment. */
export interface PedersenOpening {
	/** 32-byte message. */
	msg: Buffer;
	/** Optional 32-byte blinding value; Go uses 1 when it is absent. */
	mask?: Buffer;
	/** Optional 33-byte second generator; defaults to {@link TAPROOT_NUMS_KEY}. */
	nums?: Buffer;
}

/**
 * Pedersen commitment `msg·G + mask·H`, where H is the NUMS point. Returns
 * the commitment point as a 33-byte compressed key.
 */
export const pedersenCommit = (op: PedersenOpening): Buffer => {
	const nums = op.nums ?? TAPROOT_NUMS_KEY;
	const msg = scalarModN(op.msg);
	const mask = op.mask ? scalarModN(op.mask) : undefined;

	const msgPoint = isZero(msg) ? null : ecc.pointFromScalar(msg, true);
	let blinding: Uint8Array | null;
	if (mask === undefined) {
		blinding = nums;
	} else if (isZero(mask)) {
		blinding = null;
	} else {
		blinding = ecc.pointMultiply(nums, mask, true);
	}

	let res: Uint8Array | null;
	if (msgPoint && blinding) res = ecc.pointAdd(msgPoint, blinding, true);
	else res = msgPoint ?? blinding;
	if (!res) {
		throw new TapError(KeyErrorCode.InvalidKey, 'commitment is infinity');
	}
	return Buffer.from(res);
};

/** True if `commitment` opens to `op`. */
export const verifyPedersenCommitment = (
	commitment: Buffer,
	op: PedersenOpening
): boolean => {
	try {
		return pedersenCommit(op).equals(commitment);
	} catch {
		return false;
	}
};

/** The fields of a BIP 32 extended public key. */
export interface ExtendedPubKey {
	/** 4-byte version, the mainnet xpub version unless changed. */
	version: Buffer;
	depth: number;
	/** 4-byte fingerprint of the parent key. */
	parentFingerprint: Buffer;
	childNumber: number;
	/** 32 bytes. */
	chainCode: Buffer;
	/** 33-byte compressed public key. */
	key: Buffer;
}

/** BIP 32 version bytes of a mainnet xpub. */
export const MAINNET_XPUB_VERSION = Buffer.from('0488b21e', 'hex');

/** BIP 32 public (non-hardened) child derivation. */
export const deriveChildPubKey = (
	parent: ExtendedPubKey,
	index: number
): ExtendedPubKey => {
	if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
		throw new TapError(
			KeyErrorCode.InvalidKey,
			`cannot derive hardened or invalid index ${index} from a public key`
		);
	}
	const data = Buffer.alloc(37);
	parent.key.copy(data, 0);
	data.writeUInt32BE(index, 33);
	const I = Buffer.from(hmac(sha512, parent.chainCode, data));
	const il = I.subarray(0, 32);
	const child = ecc.isPrivate(il)
		? ecc.pointAddScalar(parent.key, il, true)
		: null;
	if (!child) {
		throw new TapError(KeyErrorCode.InvalidKey, `invalid child ${index}`);
	}
	return {
		version: parent.version,
		depth: parent.depth + 1,
		parentFingerprint: Buffer.from(
			ripemd160(sha256(parent.key)).subarray(0, 4)
		),
		childNumber: index,
		chainCode: Buffer.from(I.subarray(32)),
		key: Buffer.from(child)
	};
};
