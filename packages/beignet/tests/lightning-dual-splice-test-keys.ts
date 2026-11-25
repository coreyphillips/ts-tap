import assert from 'node:assert/strict';
import * as ecc from '@bitcoinerlab/secp256k1';
import { encoding } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { hex, normalized } from '../src/lightning-dual-funding-data';
import { scripts } from '../src/lightning-engine';
export function fundingInternal(ids: number[]): Buffer {
	return normalized(
		scripts().createTaprootFundingScript(
			pub(ids[0]),
			pub(ids[1]),
			undefined,
			Buffer.alloc(32)
		).internalKey
	);
}
// The fixture controls both private keys. Derive the BIP327 test aggregate and apply the BIP341 asset root tweak.
export function fundingPrivateKey(ids: number[], root: Buffer): Buffer {
	const order =
		0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
	const scalar = (b: Buffer) => BigInt('0x' + hex(b));
	const raw = (n: bigint) =>
		Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
	const sorted = [...ids].sort((a, b) => Buffer.compare(pub(a), pub(b)));
	const list = encoding.taggedHash(
		'KeyAgg list',
		Buffer.concat(sorted.map(pub))
	);
	const coefficient = scalar(
		encoding.taggedHash(
			'KeyAgg coefficient',
			Buffer.concat([list, pub(sorted[0])])
		)
	);
	let base =
		(coefficient * scalar(secret(sorted[0])) + scalar(secret(sorted[1]))) %
		order;
	if (ecc.pointFromScalar(raw(base), true)![0] === 3) base = order - base;
	const key = fundingInternal(ids).subarray(1);
	assert.equal(
		hex(Buffer.from(ecc.pointFromScalar(raw(base), true)!).subarray(1)),
		hex(key)
	);
	return raw(
		(base +
			scalar(encoding.taggedHash('TapTweak', Buffer.concat([key, root])))) %
			order
	);
}
