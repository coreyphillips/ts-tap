import { keys, tapchannel } from 'ts-tap';
import {
	assetPayoutRevocationKey,
	type AssetPayoutScope
} from './lightning-engine';

/** Both spends require a leaf signature. Neither participant holds the internal key. */
export function revocableAssetPayoutTree(
	holderPayoutKey: Buffer,
	assetRevocationKey: Buffer
): tapchannel.ScriptTree {
	const x = [holderPayoutKey, assetRevocationKey].map((key) =>
		keys
			.parseCompressedPubKey(
				key.length === 32 ? Buffer.concat([Buffer.of(2), key]) : key
			)
			.subarray(1)
	);
	if (x[0].equals(x[1]))
		throw Error('Asset payout and remedy keys must differ');
	return tapchannel.createScriptTree(
		keys.TAPROOT_NUMS_KEY,
		x.map((key) => ({
			leafVersion: 0xc0,
			script: Buffer.concat([Buffer.of(32), key, Buffer.of(0xac)])
		}))
	);
}

export function delayedAssetPayout(
	scope: AssetPayoutScope,
	assetId: Buffer,
	holderKey: Buffer
): { tree: tapchannel.ScriptTree; remedy: Buffer; scriptKey: Buffer } {
	const remedy = assetPayoutRevocationKey(scope, assetId.toString('hex'));
	const tree = revocableAssetPayoutTree(holderKey, remedy);
	return {
		tree,
		remedy,
		scriptKey: Buffer.concat([Buffer.of(2), tree.taprootKey.subarray(1)])
	};
}
