import type { KeyDescriptor as PsbtKeyDescriptor } from '../tappsbt/interface';

/** Where a key sits under its key family, so it can be derived again. */
export interface KeyLocator {
	family: number;
	index: number;
}

export interface KeyDescriptor {
	/** 33-byte compressed public key. */
	pubKey: Buffer;
	locator: KeyLocator;
}

/** Derives keys. The private keys stay with the implementation. */
export interface KeyRing {
	/** The next unused key of `family`. */
	deriveNextKey(family: number): Promise<KeyDescriptor>;
	/** True if this ring derives `key.pubKey` at `key.locator`. */
	isLocalKey(key: KeyDescriptor): Promise<boolean>;
}

export interface SignVirtualTxRequest {
	/** The untweaked key to sign with. */
	key: KeyDescriptor;
	/** 32-byte BIP 341 signature hash. */
	sigHash: Buffer;
	/**
	 * Added to the private key before any other tweak, Go's SingleTweak. A
	 * V0 group key uses the group anchor's asset ID.
	 */
	singleTweak?: Buffer;
	/**
	 * Script root of the BIP 341 tweak of a key spend. Without one the key
	 * gets the BIP 86 tweak. Ignored for a script spend.
	 */
	tapscriptRoot?: Buffer;
	/**
	 * Set for a script spend: the leaf script the signature is for. The
	 * signer then signs with the untweaked key, as BIP 342 requires.
	 */
	leafScript?: Buffer;
}

/** Makes Schnorr signatures for virtual transactions. */
export interface AssetSigner {
	/** A 64-byte BIP 340 signature with SIGHASH_DEFAULT. */
	signVirtualTx(req: SignVirtualTxRequest): Promise<Buffer>;
}

/** The key descriptor a vPSBT carries, as lnd's keychain.KeyDescriptor. */
export const toPsbtKeyDescriptor = (k: KeyDescriptor): PsbtKeyDescriptor => ({
	pubKey: k.pubKey,
	family: k.locator.family,
	index: k.locator.index
});

export const fromPsbtKeyDescriptor = (k: PsbtKeyDescriptor): KeyDescriptor => ({
	pubKey: k.pubKey,
	locator: { family: k.family, index: k.index }
});
