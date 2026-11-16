/**
 * True for the output script of a native witness program (BIP 141): a
 * version byte, then one push of 2 to 40 bytes, and for version 0 a push of
 * 20 or 32. What spends one carries an empty signature script, so the ID of
 * its transaction is the same before and after it is signed.
 */
export const isWitnessProgram = (script: Uint8Array): boolean => {
	const size = script.length;
	if (size < 4 || size > 42) return false;
	const version = script[0];
	if (version !== 0x00 && (version < 0x51 || version > 0x60)) return false;
	if (script[1] !== size - 2) return false;
	return version !== 0x00 || size === 22 || size === 34;
};
