import { sha256 as nobleSha256 } from '@noble/hashes/sha256';

export const sha256 = (...parts: Uint8Array[]): Buffer => {
	const h = nobleSha256.create();
	for (const p of parts) h.update(p);
	return Buffer.from(h.digest());
};

// The hash state after the 64-byte tag prefix, so each call starts there.
const tagCache = new Map<string, ReturnType<typeof nobleSha256.create>>();

/** BIP 340 tagged hash: sha256(sha256(tag) || sha256(tag) || msg). */
export const taggedHash = (tag: string, ...parts: Uint8Array[]): Buffer => {
	let prefix = tagCache.get(tag);
	if (!prefix) {
		const t = sha256(Buffer.from(tag, 'utf8'));
		prefix = nobleSha256.create().update(t).update(t);
		tagCache.set(tag, prefix);
	}
	const h = prefix.clone();
	for (const p of parts) h.update(p);
	return Buffer.from(h.digest());
};
