import { sha256 as nobleSha256 } from '@noble/hashes/sha256';

export const sha256 = (...parts: Uint8Array[]): Buffer => {
	const h = nobleSha256.create();
	for (const p of parts) h.update(p);
	return Buffer.from(h.digest());
};

const tagCache = new Map<string, Buffer>();

/** BIP 340 tagged hash: sha256(sha256(tag) || sha256(tag) || msg). */
export const taggedHash = (tag: string, ...parts: Uint8Array[]): Buffer => {
	let t = tagCache.get(tag);
	if (!t) {
		t = sha256(Buffer.from(tag, 'utf8'));
		tagCache.set(tag, t);
	}
	return sha256(t, t, ...parts);
};
