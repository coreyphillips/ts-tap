import { parseXOnlyPubKey } from '../crypto/keys';
import { TAPROOT_NUMS_KEY } from '../crypto/pedersen';
import { expectLength } from '../encoding';
import { TapError } from '../errors';
import { TapchannelErrorCode } from './errors';
import { createScriptTree } from './scripts';

/** The virtual funding input of a jointly funded channel requires both keys. */
export function jointFundingScript(
	firstKey: Buffer,
	secondKey: Buffer
): { scriptKey: Buffer; leafScript: Buffer; controlBlock: Buffer } {
	const keys = [parseXOnlyPubKey(firstKey), parseXOnlyPubKey(secondKey)].sort(
		Buffer.compare
	);
	if (keys[0].equals(keys[1]))
		throw new TapError(
			TapchannelErrorCode.InvalidScript,
			'joint funding requires distinct keys'
		);
	const leafScript = Buffer.concat([
		Buffer.from([0x20]),
		keys[0],
		Buffer.from([0xac, 0x20]),
		keys[1],
		Buffer.from([0xba, 0x52, 0x9c])
	]);
	const tree = createScriptTree(TAPROOT_NUMS_KEY, [
		{ leafVersion: 0xc0, script: leafScript }
	]);
	return {
		scriptKey: Buffer.concat([Buffer.from([2]), tree.taprootKey.subarray(1)]),
		leafScript,
		controlBlock: tree.controlBlocks[0]
	};
}

/** Tapscript pops the signature for the first key from the top of the stack. */
export function jointFundingWitness(
	firstKey: Buffer,
	firstSignature: Buffer,
	secondKey: Buffer,
	secondSignature: Buffer
): Buffer[] {
	const { leafScript, controlBlock } = jointFundingScript(firstKey, secondKey);
	const first = Buffer.from(
		expectLength(firstSignature, 64, 'first signature')
	);
	const second = Buffer.from(
		expectLength(secondSignature, 64, 'second signature')
	);
	const stack =
		Buffer.compare(firstKey, secondKey) < 0 ? [second, first] : [first, second];
	return [...stack, leafScript, controlBlock];
}
