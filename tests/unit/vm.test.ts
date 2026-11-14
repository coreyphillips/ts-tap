import { expect } from 'chai';
import { TapError, isTapError } from '../../src/errors';
import { ecc } from '../../src/crypto';
import { encodeAsset, type Asset } from '../../src/asset';
import type { ChainLookup } from '../../src/proof';
import {
	inputKeySpendSigHash,
	inputScriptSpendSigHash,
	inputSetKey,
	newInputSet,
	SigHashType,
	tapLeafHash,
	virtualTx,
	type InputSet
} from '../../src/tapscript';
import { taggedHash } from '../../src/encoding';
import {
	Engine,
	VmErrorCode,
	type EngineOptions,
	type VmError
} from '../../src/vm';
import { assetFromVector } from '../vectors/asset_vector_helpers';
import {
	inputSetFromVector,
	mockChainLookup,
	splitAssetsFromVector
} from '../vectors/vm_vector_helpers';
import { loadVectors } from '../helpers';

/* eslint-disable @typescript-eslint/no-explicit-any */

const valid: any[] = loadVectors(
	'vm_validation_generated.json'
).valid_test_cases;

const byComment = (prefix: string): any => {
	const tc = valid.find((c) => c.comment.startsWith(prefix));
	if (!tc) throw new Error(`no case ${prefix}`);
	return tc;
};

const run = (
	tc: any,
	opts: EngineOptions,
	edit: (a: Asset) => Asset = (a) => a
): Promise<void> =>
	new Engine(
		edit(assetFromVector(tc.asset)),
		splitAssetsFromVector(tc.split_set),
		inputSetFromVector(tc.input_set),
		opts
	).execute();

const expectCode = async (
	pr: Promise<unknown>,
	code: string
): Promise<void> => {
	try {
		await pr;
	} catch (e) {
		expect(isTapError(e), String(e)).to.equal(true);
		expect((e as TapError).code, String(e)).to.equal(code);
		return;
	}
	expect.fail(`expected ${code}`);
};

const chain = (over: Partial<ChainLookup>): ChainLookup => ({
	...mockChainLookup,
	...over
});

const CSV_HEIGHT = 'normal state transition with csv locked asset, sufficient';
const CSV_TIME = 'normal state transition with timestamp based csv';
const CLTV_HEIGHT =
	'normal state transition with cltv locked asset, sufficient';
const CLTV_TIME = 'normal state transition with timestamp based cltv';
const PLAIN = 'normal state transition';

describe('vm lock times', () => {
	it('an absolute height lock holds until its height', async () => {
		const tc = byComment(CLTV_HEIGHT);
		await run(tc, { chainLookup: mockChainLookup, blockHeight: 6 });
		await expectCode(
			run(tc, { chainLookup: mockChainLookup, blockHeight: 5 }),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('an absolute time lock holds until the mean block time reaches it', async () => {
		const tc = byComment(CLTV_TIME);
		await run(tc, { chainLookup: mockChainLookup, blockHeight: 6 });
		await expectCode(
			run(tc, {
				chainLookup: chain({ meanBlockTimestamp: async () => 1_717_955_202 }),
				blockHeight: 6
			}),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('a relative height lock counts from the input confirmation', async () => {
		const tc = byComment(CSV_HEIGHT);
		// The input confirms at 234 and the lock is 6 blocks.
		await run(tc, { chainLookup: mockChainLookup, blockHeight: 240 });
		await expectCode(
			run(tc, { chainLookup: mockChainLookup, blockHeight: 239 }),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('a relative time lock counts from the mean time before the input', async () => {
		const tc = byComment(CSV_TIME);
		const heights: number[] = [];
		await run(tc, {
			chainLookup: chain({
				meanBlockTimestamp: async (h) => {
					heights.push(h);
					return 1_717_955_203;
				}
			}),
			blockHeight: 240
		});
		expect(heights).to.include(233);
		await expectCode(
			run(tc, {
				chainLookup: chain({
					meanBlockTimestamp: async (h) =>
						h === 233 ? 1_717_955_203 : 1_717_955_201
				}),
				blockHeight: 240
			}),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('a relative lock with an unknown input height fails', async () => {
		await expectCode(
			run(byComment(CSV_HEIGHT), {
				chainLookup: chain({ txBlockHeight: async () => 0 }),
				blockHeight: 240
			}),
			VmErrorCode.UnknownInputHeight
		);
	});

	it('a relative lock with the disable flag is not enforced', async () => {
		// Height 6 meets the case's absolute lock. The sequence is part of the
		// signed virtual tx, so the witness fails after the lock check lets
		// the input through.
		await expectCode(
			run(
				byComment(CSV_HEIGHT),
				{
					chainLookup: chain({ txBlockHeight: async () => 0 }),
					blockHeight: 6
				},
				(a) => ({ ...a, relativeLockTime: (1n << 31n) | 6n })
			),
			VmErrorCode.InvalidTransferWitness
		);
	});

	it('skipping time lock validation ignores the locks and the chain', async () => {
		await run(byComment(CSV_HEIGHT), { skipTimeLockValidation: true });
		await run(byComment(CLTV_HEIGHT), { skipTimeLockValidation: true });
	});

	it('time lock validation needs a chain lookup', async () => {
		await expectCode(
			run(byComment(PLAIN), { blockHeight: 6 }),
			VmErrorCode.NoChainLookup
		);
	});
});

const KEY = Buffer.alloc(32, 7);
const KEY_PUB = Buffer.from(ecc.pointFromScalar(KEY, true) as Uint8Array);

interface Transition {
	newAsset: Asset;
	inputs: InputSet;
}

/**
 * The plain case cut down to its first input and moved to `scriptKey`, with
 * the sighash of that input for a given hash type and optional leaf script.
 */
const unsignedTransition = (
	scriptKey: Buffer,
	lockTime = 0n
): {
	sigHash: (hashType: number, leafScript?: Buffer) => Buffer;
	withWitness: (txWitness: Buffer[]) => Transition;
} => {
	const tc = byComment(PLAIN);
	const base = assetFromVector(tc.asset);
	const vectorPrevId = base.prevWitnesses[0].prevId!;
	const input: Asset = {
		...inputSetFromVector(tc.input_set).get(inputSetKey(vectorPrevId))!.asset,
		scriptKey
	};
	const prevId = { ...vectorPrevId, scriptKey };
	const inputs = newInputSet([{ prevId, asset: input }]);
	const unsigned: Asset = {
		...base,
		amount: input.amount,
		lockTime,
		prevWitnesses: [{ prevId, txWitness: [] }]
	};
	const { tx } = virtualTx(unsigned, inputs);
	return {
		sigHash: (hashType, leafScript) =>
			leafScript
				? inputScriptSpendSigHash(tx, input, unsigned, 0, hashType, leafScript)
				: inputKeySpendSigHash(tx, input, unsigned, 0, hashType),
		withWitness: (txWitness) => ({
			newAsset: { ...unsigned, prevWitnesses: [{ prevId, txWitness }] },
			inputs
		})
	};
};

/** A BIP 340 signature by KEY, with the hash type appended unless default. */
const signWith = (sigHash: Buffer, hashType: number): Buffer => {
	const sig = Buffer.from(ecc.signSchnorr(sigHash, KEY, Buffer.alloc(32)));
	return hashType === SigHashType.Default
		? sig
		: Buffer.concat([sig, Buffer.from([hashType])]);
};

/**
 * The plain case signed by KEY with the given lock time, so only the lock
 * check can reject it.
 */
const lockedTransition = (lockTime: bigint): Transition => {
	const t = unsignedTransition(KEY_PUB, lockTime);
	return t.withWitness([
		signWith(t.sigHash(SigHashType.Default), SigHashType.Default)
	]);
};

const runLocked = (
	lockTime: bigint,
	blockHeight: number,
	meanTime: number
): Promise<void> => {
	const { newAsset, inputs } = lockedTransition(lockTime);
	return new Engine(newAsset, [], inputs, {
		chainLookup: chain({ meanBlockTimestamp: async () => meanTime }),
		blockHeight
	}).execute();
};

// 2^63 less Go's unixToInternal. From here up, tapd's
// time.Unix(int64(lockTime), 0) overflows to a time before any block.
const WRAP = (1n << 63n) - 62_135_596_800n;

describe('vm absolute lock time bounds', () => {
	const NOW = 1_717_955_203;

	it('the signed transition is valid without a lock', async () => {
		await runLocked(0n, 6, NOW);
	});

	it('the threshold itself is a block height', async () => {
		await runLocked(500_000_000n, 500_000_000, NOW);
		await expectCode(
			runLocked(500_000_000n, 499_999_999, 2_000_000_000),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('threshold + 1 is a time the mean block time must reach', async () => {
		await runLocked(500_000_001n, 6, 500_000_001);
		await expectCode(
			runLocked(500_000_001n, 6, 500_000_000),
			VmErrorCode.UnfinalizedAsset
		);
	});

	it('the last lock time below the wrap still holds the asset', async () => {
		await expectCode(
			runLocked(WRAP - 1n, 6, NOW),
			VmErrorCode.UnfinalizedAsset
		);
		await expectCode(
			runLocked(WRAP - 1n, 6, Number.MAX_SAFE_INTEGER),
			VmErrorCode.UnfinalizedAsset
		);
	});

	for (const [name, lockTime] of [
		['the wrap', WRAP],
		['2^63 - 1', (1n << 63n) - 1n],
		['2^63', 1n << 63n],
		['2^64 - 1', (1n << 64n) - 1n]
	] as const) {
		it(`a lock time of ${name} is already final, as in tapd`, async () => {
			await runLocked(lockTime, 6, NOW);
			await runLocked(lockTime, 6, 0);
		});
	}
});

describe('vm inputs', () => {
	it('execute leaves the new asset, splits and inputs unchanged', async () => {
		for (const tc of valid) {
			const newAsset = assetFromVector(tc.asset);
			const splits = splitAssetsFromVector(tc.split_set);
			const inputs = inputSetFromVector(tc.input_set);
			const snapshot = (): string[] => [
				encodeAsset(newAsset).toString('hex'),
				...splits.map(
					(s) => `${s.outputIndex}:${encodeAsset(s.asset).toString('hex')}`
				),
				...[...inputs.entries()].map(
					([k, v]) => `${k}:${encodeAsset(v.asset).toString('hex')}`
				)
			];
			const before = snapshot();
			await new Engine(newAsset, splits, inputs, {
				chainLookup: mockChainLookup,
				blockHeight: tc.block_height
			}).execute();
			expect(snapshot(), tc.comment).to.deep.equal(before);
			expect(inputs.size, tc.comment).to.equal(tc.input_set?.length ?? 0);
		}
	});
});

describe('vm witnesses that must sign the output', () => {
	const INTERNAL = KEY_PUB.subarray(1);
	// <KEY> OP_CHECKSIG, and OP_TRUE, which any witness satisfies.
	const CHECKSIG = Buffer.concat([
		Buffer.from([0x20]),
		INTERNAL,
		Buffer.from([0xac])
	]);
	const OP_TRUE = Buffer.from([0x51]);
	const ANY_NONE = SigHashType.None | SigHashType.AnyOneCanPay;
	const SIGNING = [
		SigHashType.Default,
		SigHashType.All,
		SigHashType.Single,
		SigHashType.All | SigHashType.AnyOneCanPay,
		SigHashType.Single | SigHashType.AnyOneCanPay
	];

	const keySpend = (hashType: number): Transition => {
		const t = unsignedTransition(KEY_PUB);
		return t.withWitness([signWith(t.sigHash(hashType), hashType)]);
	};

	/** Spends KEY's one-leaf tree by `script`, signed with `hashType` if given. */
	const scriptSpend = (script: Buffer, hashType?: number): Transition => {
		const tweak = taggedHash('TapTweak', INTERNAL, tapLeafHash(script));
		const out = ecc.xOnlyPointAddTweak(INTERNAL, tweak)!;
		const scriptKey = Buffer.concat([Buffer.from([0x02]), out.xOnlyPubkey]);
		const control = Buffer.concat([Buffer.from([0xc0 | out.parity]), INTERNAL]);
		const t = unsignedTransition(scriptKey);
		const sigs =
			hashType === undefined
				? []
				: [signWith(t.sigHash(hashType, script), hashType)];
		return t.withWitness([...sigs, script, control]);
	};

	const exec = (
		{ newAsset, inputs }: Transition,
		requireSignedOutput: boolean
	): Promise<void> =>
		new Engine(newAsset, [], inputs, {
			skipTimeLockValidation: true,
			requireSignedOutput
		}).execute();

	const expectUnsigned = async (t: Transition): Promise<void> => {
		await exec(t, false);
		const e = await exec(t, true).then(
			() => expect.fail('accepted'),
			(err: unknown) => err
		);
		expect(
			isTapError(e, VmErrorCode.InvalidTransferWitness),
			String(e)
		).to.equal(true);
		expect((e as VmError).innerCode).to.equal(VmErrorCode.InvalidSigHashFlag);
	};

	it('accepts key and script path signatures that commit to the output', async () => {
		for (const hashType of SIGNING) {
			await exec(keySpend(hashType), true);
			await exec(scriptSpend(CHECKSIG, hashType), true);
		}
	});

	it('refuses SIGHASH_NONE on either path, which a transfer may use', async () => {
		for (const hashType of [SigHashType.None, ANY_NONE]) {
			await expectUnsigned(keySpend(hashType));
			await expectUnsigned(scriptSpend(CHECKSIG, hashType));
		}
	});

	it('refuses a script path spend that verifies no signature', async () => {
		await expectUnsigned(scriptSpend(OP_TRUE));
	});
});
