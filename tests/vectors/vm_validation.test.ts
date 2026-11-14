import { expect } from 'chai';
import { assetFromVector } from './asset_vector_helpers';
import {
	inputSetFromVector,
	mockChainLookup,
	splitAssetsFromVector
} from './vm_vector_helpers';
import { loadVectors } from '../helpers';
import { TapError } from '../../src/errors';
import { Engine, VmErrorCode, type VmError } from '../../src/vm';
import { ScriptErrorCode } from '../../src/tapscript';

/* eslint-disable @typescript-eslint/no-explicit-any */

const valid = loadVectors('vm_validation_generated.json');
const errors = loadVectors('vm_validation_generated_error_cases.json');

/** Each Go error string in the vectors, and the codes it maps to. */
const ERROR_CODES: Record<string, { code: string; innerCode?: string }> = {
	'invalid genesis state transition': {
		code: VmErrorCode.InvalidGenesisStateTransition
	},
	'missing asset input(s)': { code: VmErrorCode.NoInputs },
	'invalid transfer asset witness: OP_EQUALVERIFY failed': {
		code: VmErrorCode.InvalidTransferWitness,
		innerCode: ScriptErrorCode.EqualVerify
	},
	'invalid transfer asset witness: signature not empty on failed checksig': {
		code: VmErrorCode.InvalidTransferWitness,
		innerCode: ScriptErrorCode.NullFail
	},
	'invalid transfer asset witness: stack must contain exactly one item (contains 2)':
		{
			code: VmErrorCode.InvalidTransferWitness,
			innerCode: ScriptErrorCode.CleanStack
		},
	'invalid split asset type': { code: VmErrorCode.InvalidSplitAssetType },
	'asset id mismatch': { code: VmErrorCode.IdMismatch },
	'un-finalized asset': { code: VmErrorCode.UnfinalizedAsset },
	'invalid zero-value root asset': { code: VmErrorCode.InvalidRootAsset }
};

/** Sets a case up as vm_test.go's verifyTestCase does. */
const run = (tc: any): Promise<void> => {
	const splits = splitAssetsFromVector(tc.split_set).sort((a, b) =>
		a.asset.amount < b.asset.amount
			? -1
			: a.asset.amount > b.asset.amount
				? 1
				: 0
	);
	return new Engine(
		assetFromVector(tc.asset),
		splits,
		inputSetFromVector(tc.input_set),
		{ chainLookup: mockChainLookup, blockHeight: tc.block_height }
	).execute();
};

const hasScriptPathWitness = (tc: any): boolean =>
	(tc.asset.prev_witnesses ?? []).some(
		(w: any) => (w.tx_witness ?? []).length > 1
	);

describe('vm_validation_generated.json', () => {
	it('has 26 valid cases, 16 of them with a script path witness', () => {
		expect(valid.valid_test_cases).to.have.length(26);
		expect(valid.valid_test_cases.filter(hasScriptPathWitness)).to.have.length(
			16
		);
	});

	for (const tc of valid.valid_test_cases) {
		it(tc.comment, async () => {
			await run(tc);
		});
	}
});

describe('vm_validation_generated_error_cases.json', () => {
	it('has 29 error cases, each with a mapped error', () => {
		expect(errors.error_test_cases).to.have.length(29);
		for (const tc of errors.error_test_cases) {
			expect(ERROR_CODES, tc.error).to.have.property(tc.error);
		}
	});

	for (const tc of errors.error_test_cases) {
		it(`${tc.comment}: ${tc.error}`, async () => {
			const want = ERROR_CODES[tc.error];
			let err: unknown;
			try {
				await run(tc);
			} catch (e) {
				err = e;
			}
			expect(err, 'expected a failure').to.be.instanceOf(TapError);
			const e = err as VmError;
			expect(e.code).to.equal(want.code);
			expect(e.innerCode).to.equal(want.innerCode);
		});
	}
});
