import assert from 'node:assert/strict';
import { asset, keys, tapscript, vm } from '../../../src';
import { pub, secret } from '../../../tests/unit/dual_funding_fixtures';
import { revocableAssetPayoutTree } from '../src/lightning-dual-revocation';

const holder = pub(3);
const remedy = pub(4);
const checkSig = (key: Buffer) =>
	Buffer.concat([Buffer.of(32), key.subarray(1), Buffer.of(0xac)]);

describe('revocable virtual channel balance output', () => {
	it('commits the two x-only signing leaves beneath the NUMS internal key', () => {
		const tree = revocableAssetPayoutTree(holder, remedy);
		assert.deepEqual(tree.internalKey, keys.TAPROOT_NUMS_KEY);
		assert.deepEqual(
			tree.leaves,
			[holder, remedy].map((key) => ({
				leafVersion: 0xc0,
				script: checkSig(key)
			}))
		);
		assert.equal(tree.controlBlocks.length, 2);
		for (const [i, control] of tree.controlBlocks.entries()) {
			assert.equal(control.length, 65);
			assert.deepEqual(
				control.subarray(1, 33),
				keys.TAPROOT_NUMS_KEY.subarray(1)
			);
			assert.deepEqual(
				control.subarray(33),
				tapscript.tapLeafHash(tree.leaves[1 - i].script)
			);
		}
		assert.notDeepEqual(tree.taprootKey.subarray(1), holder.subarray(1));
		assert.notDeepEqual(tree.taprootKey.subarray(1), remedy.subarray(1));
	});

	it('requires valid, distinct x-only keys for the two roles', () => {
		const opposite = Buffer.from(holder);
		opposite[0] ^= 1;
		for (const bad of [holder, opposite, Buffer.alloc(31), Buffer.alloc(33)]) {
			assert.throws(() => revocableAssetPayoutTree(holder, bad));
			assert.throws(() => revocableAssetPayoutTree(bad, holder));
		}
	});

	it('validates both asset transfers in the virtual machine and binds each witness to its leaf and destination', () => {
		const tree = revocableAssetPayoutTree(holder, remedy);
		const scriptKey = Buffer.concat([
			Buffer.of(2),
			tree.taprootKey.subarray(1)
		]);
		const input: asset.Asset = {
			version: 1,
			genesis: {
				firstPrevOut: { hash: Buffer.alloc(32, 7), index: 0 },
				tag: 'revocable balance',
				metaHash: Buffer.alloc(32),
				outputIndex: 0,
				type: 0
			},
			amount: 17n,
			lockTime: 0n,
			relativeLockTime: 0n,
			prevWitnesses: [],
			scriptVersion: 0,
			scriptKey,
			unknownOddTypes: []
		};
		const prevId = {
			outPoint: { hash: Buffer.alloc(32, 8), index: 1 },
			id: asset.assetId(input),
			scriptKey
		};
		const inputs = tapscript.newInputSet([{ prevId, asset: input }]);
		const output = {
			...input,
			scriptKey: pub(5),
			prevWitnesses: [{ prevId, txWitness: [] }]
		};
		const verify = (witness: Buffer[], destination = output.scriptKey) =>
			new vm.Engine(
				{
					...output,
					scriptKey: destination,
					prevWitnesses: [{ prevId, txWitness: witness }]
				},
				[],
				inputs,
				{ requireSignedOutput: true }
			).validateWitnesses();
		const { tx } = tapscript.virtualTx(output, inputs);
		for (const [i, leaf] of tree.leaves.entries()) {
			const digest = tapscript.inputScriptSpendSigHash(
				tx,
				input,
				output,
				0,
				0,
				leaf.script
			);
			const sig = Buffer.from(
				keys.ecc.signSchnorr(digest, secret(3 + i), Buffer.alloc(32))
			);
			const witness = [sig, leaf.script, tree.controlBlocks[i]];
			verify(witness);
			assert.throws(() => verify(witness, pub(6)));
			assert.throws(() =>
				verify([sig, tree.leaves[1 - i].script, tree.controlBlocks[1 - i]])
			);
			assert.throws(() =>
				verify([sig, leaf.script, tree.controlBlocks[1 - i]])
			);
			assert.throws(() => verify([sig]));
		}
	});
});
