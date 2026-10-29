import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { ecc } from '../../src/crypto';
import type { Asset } from '../../src/asset';
import {
	computeTaprootScript,
	inputAssetPrevOut,
	inputKeySpendSigHash,
	inputSetKey,
	SigHashType,
	TapscriptErrorCode,
	virtualTx,
	virtualTxWithInput
} from '../../src/tapscript';
import { assetFromVector } from '../vectors/asset_vector_helpers';
import { inputSetFromVector } from '../vectors/vm_vector_helpers';
import { loadVectors } from '../helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const valid: any[] = loadVectors(
	'vm_validation_generated.json'
).valid_test_cases;

const byComment = (comment: string): any => {
	const tc = valid.find((c) => c.comment === comment);
	if (!tc) throw new Error(`no case ${comment}`);
	return tc;
};

const expectCode = (f: () => unknown, code: string): void => {
	try {
		f();
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code, String(e)).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

describe('virtual transaction', () => {
	const tc = byComment('normal state transition');
	const newAsset = (): Asset => assetFromVector(tc.asset);

	it('the key path signature in a Go vector signs our sighash', () => {
		const kp = byComment('collectible state transition');
		const a = assetFromVector(kp.asset);
		const inputs = inputSetFromVector(kp.input_set);
		const { tx } = virtualTx(a, inputs);
		a.prevWitnesses.forEach((w, idx) => {
			expect(w.txWitness).to.have.length(1);
			// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
			const prev = inputs.get(inputSetKey(w.prevId!))!.asset;
			const sigHash = inputKeySpendSigHash(
				tx,
				prev,
				a,
				idx,
				SigHashType.Default
			);
			expect(
				ecc.verifySchnorr(sigHash, prev.scriptKey.subarray(1), w.txWitness[0])
			).to.equal(true);
		});
	});

	it('has one input and one output paying the input amount', () => {
		const a = newAsset();
		const inputs = inputSetFromVector(tc.input_set);
		const { tx, inputTree } = virtualTx(a, inputs);
		expect(tx.version).to.equal(2);
		expect(tx.txIn).to.have.length(1);
		expect(tx.txOut).to.have.length(1);
		expect(tx.txOut[0].value).to.equal(inputTree.root().nodeSum());
		expect(tx.txOut[0].pkScript.subarray(0, 2)).to.deep.equal(
			Buffer.from([0x51, 0x20])
		);
	});

	it('does not depend on the witness stacks of the new asset', () => {
		const a = newAsset();
		const inputs = inputSetFromVector(tc.input_set);
		const stripped: Asset = {
			...a,
			prevWitnesses: a.prevWitnesses.map((w) => ({ ...w, txWitness: [] }))
		};
		expect(virtualTx(stripped, inputs).tx).to.deep.equal(
			virtualTx(a, inputs).tx
		);
		expect(a.prevWitnesses[0].txWitness).to.not.deep.equal([]);
	});

	it('a root asset pays to its split commitment root', () => {
		const split = byComment('split state transition');
		const root = assetFromVector(split.asset);
		// eslint-disable-next-line @typescript-eslint/no-non-null-assertion
		const scr = root.splitCommitmentRoot!;
		const { tx } = virtualTx(root, inputSetFromVector(split.input_set));
		expect(tx.txOut[0]).to.deep.equal({
			value: scr.sum,
			pkScript: computeTaprootScript(scr.hash)
		});
	});

	it('virtualTxWithInput sets lock times, index and witness on a copy', () => {
		const { tx } = virtualTx(newAsset(), inputSetFromVector(tc.input_set));
		const copy = virtualTxWithInput(tx, 7n, (1n << 32n) + 9n, 3, [
			Buffer.from([1])
		]);
		expect(copy.lockTime).to.equal(7);
		expect(copy.txIn[0].sequence).to.equal(9);
		expect(copy.txIn[0].prevOut.index).to.equal(3);
		expect(copy.txIn[0].witness).to.deep.equal([Buffer.from([1])]);
		expect(tx.txIn[0].prevOut.index).to.equal(0);
		expect(tx.txIn[0].witness).to.deep.equal([]);
	});

	it('fails on a missing or extra input', () => {
		const a = newAsset();
		const inputs = inputSetFromVector(tc.input_set);
		const first = [...inputs.keys()][0];
		const fewer = new Map(inputs);
		fewer.delete(first);
		expectCode(() => virtualTx(a, fewer), TapscriptErrorCode.NoInputs);
		const more = new Map(inputs);
		more.set('extra', [...inputs.values()][0]);
		expectCode(() => virtualTx(a, more), TapscriptErrorCode.InputMismatch);
	});

	it('an input with an unknown script version has no prevout', () => {
		expectCode(
			() => inputAssetPrevOut({ ...newAsset(), scriptVersion: 1 }),
			TapscriptErrorCode.InvalidScriptVersion
		);
	});
});
