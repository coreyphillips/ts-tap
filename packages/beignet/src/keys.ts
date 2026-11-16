import type { Wallet, Result } from 'beignet';
import type { BIP32Interface } from 'bip32';
import * as ecc from '@bitcoinerlab/secp256k1';
import { TapError, encoding, keychain, store } from 'ts-tap';

export const BeignetErrorCode = {
	Wallet: 'ERR_BEIGNET_WALLET',
	Key: 'ERR_BEIGNET_KEY',
	Funding: 'ERR_BEIGNET_FUNDING',
	/**
	 * A fee rate is not a finite sat/vB value above zero, or a fee rate or
	 * absolute fee is above the adapter's limit.
	 */
	Fee: 'ERR_BEIGNET_FEE',
	Chain: 'ERR_BEIGNET_CHAIN',
	Timeout: 'ERR_BEIGNET_TIMEOUT',
	/**
	 * The wallet's network does not say which Taproot Assets network it is
	 * on, or `tapNetwork` names one the wallet cannot be on.
	 */
	Network: 'ERR_BEIGNET_NETWORK'
} as const;

export type BeignetErrorCode =
	(typeof BeignetErrorCode)[keyof typeof BeignetErrorCode];

declare module 'ts-tap' {
	interface TapErrorCodes {
		beignet: BeignetErrorCode;
	}
}

export const unwrap = <T>(result: Result<T>): T => {
	if (result.isErr()) {
		throw new TapError(BeignetErrorCode.Wallet, result.error.message);
	}
	return result.value;
};

/** The contract now lives in ts-tap's store module, beside the flow stores. */
export type KeyIndexStore = store.KeyIndexStore;
export const MemoryKeyIndexStore = store.MemoryKeyIndexStore;
export type MemoryKeyIndexStore = store.MemoryKeyIndexStore;

/** A separate hardened purpose avoids beignet's Lightning purpose 1017. */
export const TAP_KEY_PURPOSE = 2121017;
export const tapKeyPath = (
	coinType: number,
	family: number,
	index: number,
	account = 0
): string => {
	for (const n of [coinType, family, index, account]) {
		if (!Number.isInteger(n) || n < 0 || n >= 0x80000000) {
			throw new TapError(BeignetErrorCode.Key, 'invalid TAP key locator');
		}
	}
	return `m/${TAP_KEY_PURPOSE}'/${coinType}'/${account}'/${family}'/0/${index}`;
};

const add = (secret: Buffer, tweak: Buffer): Buffer => {
	const key = ecc.privateAdd(secret, tweak);
	if (!key) throw new TapError(BeignetErrorCode.Key, 'invalid key tweak');
	return Buffer.from(key);
};

export const tweakedKey = (
	key: BIP32Interface,
	merkleRoot?: Buffer
): {
	publicKey: Buffer;
	sign(hash: Buffer): Buffer;
	signSchnorr(hash: Buffer): Buffer;
} => {
	if (!key.privateKey)
		throw new TapError(BeignetErrorCode.Key, 'watch-only key');
	let secret: Buffer = Buffer.from(key.privateKey);
	if (key.publicKey[0] === 3) secret = Buffer.from(ecc.privateNegate(secret));
	secret = add(
		secret,
		encoding.taggedHash(
			'TapTweak',
			key.publicKey.subarray(1),
			merkleRoot ?? Buffer.alloc(0)
		)
	);
	const pub = ecc.pointFromScalar(secret, true);
	if (!pub) throw new TapError(BeignetErrorCode.Key, 'invalid output key');
	return {
		publicKey: Buffer.from(pub),
		sign: (): Buffer => {
			throw new TapError(
				BeignetErrorCode.Key,
				'taproot signer supports Schnorr only'
			);
		},
		signSchnorr: (hash) => Buffer.from(ecc.signSchnorr(hash, secret))
	};
};

export class BeignetKeys implements keychain.KeyRing, keychain.AssetSigner {
	readonly coinType: number;
	readonly account: number;
	constructor(
		private readonly wallet: Wallet,
		private readonly indexes: KeyIndexStore
	) {
		this.coinType = wallet.network === 'bitcoin' ? 0 : 1;
		this.account = wallet.account;
	}
	async derive(locator: keychain.KeyLocator): Promise<BIP32Interface> {
		const root = unwrap(await this.wallet.getBip32Interface());
		return root.derivePath(
			tapKeyPath(this.coinType, locator.family, locator.index, this.account)
		);
	}
	async deriveNextKey(family: number): Promise<keychain.KeyDescriptor> {
		const locator = { family, index: await this.indexes.reserveNext(family) };
		return {
			pubKey: Buffer.from((await this.derive(locator)).publicKey),
			locator
		};
	}
	async isLocalKey(key: keychain.KeyDescriptor): Promise<boolean> {
		return (await this.derive(key.locator)).publicKey.equals(key.pubKey);
	}
	async signVirtualTx(req: keychain.SignVirtualTxRequest): Promise<Buffer> {
		const derived = await this.derive(req.key.locator);
		if (!derived.publicKey.equals(req.key.pubKey) || !derived.privateKey) {
			throw new TapError(BeignetErrorCode.Key, 'key does not match locator');
		}
		let secret: Buffer = Buffer.from(derived.privateKey);
		if (req.singleTweak) {
			const order =
				0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
			const scalar = BigInt(`0x${req.singleTweak.toString('hex')}`) % order;
			secret = add(
				secret,
				Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex')
			);
		}
		if (!req.leafScript) {
			const point = Buffer.from(ecc.pointFromScalar(secret, true)!);
			if (point[0] === 3) secret = Buffer.from(ecc.privateNegate(secret));
			secret = add(
				secret,
				encoding.taggedHash(
					'TapTweak',
					point.subarray(1),
					req.tapscriptRoot ?? Buffer.alloc(0)
				)
			);
		}
		return Buffer.from(ecc.signSchnorr(req.sigHash, secret));
	}
	async signChallenge(
		key: keychain.KeyDescriptor,
		hash: Buffer
	): Promise<Buffer> {
		const derived = await this.derive(key.locator);
		if (!derived.publicKey.equals(key.pubKey) || !derived.privateKey) {
			throw new TapError(
				BeignetErrorCode.Key,
				'mailbox key does not match locator'
			);
		}
		return Buffer.from(ecc.signSchnorr(hash, derived.privateKey));
	}
	async ecdh(
		key: keychain.KeyDescriptor,
		remotePublicKey: Buffer
	): Promise<Buffer> {
		const derived = await this.derive(key.locator);
		if (!derived.publicKey.equals(key.pubKey) || !derived.privateKey) {
			throw new TapError(
				BeignetErrorCode.Key,
				'ECDH key does not match locator'
			);
		}
		const shared = ecc.pointMultiply(remotePublicKey, derived.privateKey, true);
		if (!shared)
			throw new TapError(BeignetErrorCode.Key, 'invalid ECDH peer key');
		return encoding.sha256(Buffer.from(shared));
	}
}
