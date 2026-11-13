/** Bitcoin CompactSize, little-endian. */
export const compactSize = (n: number): Buffer => {
	if (n < 0xfd) return Buffer.from([n]);
	if (n <= 0xffff) {
		const b = Buffer.alloc(3);
		b[0] = 0xfd;
		b.writeUInt16LE(n, 1);
		return b;
	}
	if (n <= 0xffffffff) {
		const b = Buffer.alloc(5);
		b[0] = 0xfe;
		b.writeUInt32LE(n, 1);
		return b;
	}
	const b = Buffer.alloc(9);
	b[0] = 0xff;
	b.writeBigUInt64LE(BigInt(n), 1);
	return b;
};
