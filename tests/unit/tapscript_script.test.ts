import { expect } from 'chai';
import { isTapError, type TapErrorCode } from '../../src/errors';
import { ecc } from '../../src/crypto/keys';
import { taggedHash } from '../../src/encoding';
import type { MsgTx, TxOut } from '../../src/proof/tx';
import {
	SigHashType,
	TAPSCRIPT_LEAF_VERSION,
	tapBranchHash,
	tapLeafHash,
	taprootSigHash,
	type TaprootSigHashOptions
} from '../../src/tapscript/sighash';
import { ConditionStack } from '../../src/tapscript/condition-stack';
import {
	Op,
	encodeScriptNum,
	verifyTaprootInput
} from '../../src/tapscript/script';
import { ScriptErrorCode } from '../../src/tapscript/script-errors';

const priv = (n: number): Buffer => Buffer.alloc(32, n);
const xonly = (d: Buffer): Buffer =>
	Buffer.from(ecc.pointFromScalar(d, true) as Uint8Array).subarray(1);

const KEY1 = priv(1);
const KEY2 = priv(2);
const INTERNAL = xonly(priv(3));
const PK1 = xonly(KEY1);
const PK2 = xonly(KEY2);

// Serializes a script from opcodes and pushes, using minimal push opcodes.
const script = (...parts: (number | Buffer)[]): Buffer =>
	Buffer.concat(
		parts.map((p) => {
			if (typeof p === 'number') return Buffer.from([p]);
			if (p.length === 0) return Buffer.from([Op.OP_0]);
			if (p.length === 1 && p[0] >= 1 && p[0] <= 16) {
				return Buffer.from([Op.OP_1 + p[0] - 1]);
			}
			if (p.length === 1 && p[0] === 0x81) return Buffer.from([Op.OP_1NEGATE]);
			if (p.length < Op.OP_PUSHDATA1) {
				return Buffer.concat([Buffer.from([p.length]), p]);
			}
			return Buffer.concat([Buffer.from([Op.OP_PUSHDATA1, p.length]), p]);
		})
	);

const num = (n: number): Buffer => encodeScriptNum(n);

interface SpendOptions {
	lockTime?: number;
	sequence?: number;
	version?: number;
	annex?: Buffer;
	leafVersion?: number;
	/** A sibling leaf script, making a two-leaf tree. */
	sibling?: Buffer;
	/** Rewrites the control block after it is built. */
	mangleControlBlock?: (cb: Buffer) => Buffer;
}

interface Spend {
	tx: MsgTx;
	prevOuts: TxOut[];
	leafHash: Buffer;
	/** A signature for the leaf, made with `hashOpts` merged over the defaults. */
	sign: (
		key: Buffer,
		hashType?: number,
		hashOpts?: TaprootSigHashOptions
	) => Buffer;
	run: (stack: Buffer[]) => void;
}

const outputKey = (
	internal: Buffer,
	root?: Buffer
): { key: Buffer; parity: number } => {
	const tweak = root
		? taggedHash('TapTweak', internal, root)
		: taggedHash('TapTweak', internal);
	const res = ecc.xOnlyPointAddTweak(internal, tweak);
	if (!res) throw new Error('bad tweak');
	return { key: Buffer.from(res.xOnlyPubkey), parity: res.parity };
};

const p2tr = (key: Buffer): Buffer =>
	Buffer.concat([Buffer.from([0x51, 0x20]), key]);

const baseTx = (opts: SpendOptions): MsgTx => ({
	version: opts.version ?? 2,
	txIn: [
		{
			prevOut: { hash: Buffer.alloc(32, 0xaa), index: 0 },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: opts.sequence ?? 0xfffffffe
		}
	],
	txOut: [{ value: 1000n, pkScript: p2tr(Buffer.alloc(32, 0x02)) }],
	lockTime: opts.lockTime ?? 0
});

const leafSpend = (leaf: Buffer, opts: SpendOptions = {}): Spend => {
	const leafVersion = opts.leafVersion ?? TAPSCRIPT_LEAF_VERSION;
	const leafHash = tapLeafHash(leaf, leafVersion);
	const path = opts.sibling ? [tapLeafHash(opts.sibling)] : [];
	const root = path.length ? tapBranchHash(leafHash, path[0]) : leafHash;
	const out = outputKey(INTERNAL, root);
	let cb: Buffer = Buffer.concat([
		Buffer.from([leafVersion | out.parity]),
		INTERNAL,
		...path
	]);
	if (opts.mangleControlBlock) cb = opts.mangleControlBlock(cb);
	const tx = baseTx(opts);
	const prevOuts = [{ value: 5000n, pkScript: p2tr(out.key) }];
	const sign = (
		key: Buffer,
		hashType: number = SigHashType.Default,
		hashOpts: TaprootSigHashOptions = {}
	): Buffer => {
		const msg = taprootSigHash(tx, prevOuts, 0, hashType, {
			leafHash,
			annex: opts.annex,
			...hashOpts
		});
		const sig = Buffer.from(ecc.signSchnorr(msg, key, Buffer.alloc(32)));
		return hashType === SigHashType.Default
			? sig
			: Buffer.concat([sig, Buffer.from([hashType])]);
	};
	const run = (stack: Buffer[]): void => {
		tx.txIn[0].witness = [
			...stack,
			leaf,
			cb,
			...(opts.annex ? [opts.annex] : [])
		];
		verifyTaprootInput(tx, 0, prevOuts);
	};
	return { tx, prevOuts, leafHash, sign, run };
};

const expectCode = (fn: () => void, code: TapErrorCode): void => {
	try {
		fn();
	} catch (e) {
		if (isTapError(e, code)) return;
		throw e;
	}
	expect.fail(`expected ${code}`);
};

describe('tapscript interpreter', () => {
	describe('key path', () => {
		const out = outputKey(INTERNAL);
		const tweaked = (): Buffer => {
			const tweak = taggedHash('TapTweak', INTERNAL);
			const p = ecc.pointFromScalar(priv(3), true) as Uint8Array;
			const d = p[0] === 0x03 ? ecc.privateNegate(priv(3)) : priv(3);
			return Buffer.from(ecc.privateAdd(d, tweak) as Uint8Array);
		};
		const keySpend = (
			hashType: number,
			annex?: Buffer,
			signAnnex = true
		): (() => void) => {
			const tx = baseTx({});
			const prevOuts = [{ value: 5000n, pkScript: p2tr(out.key) }];
			const msg = taprootSigHash(tx, prevOuts, 0, hashType, {
				annex: signAnnex ? annex : undefined
			});
			let sig = Buffer.from(ecc.signSchnorr(msg, tweaked(), Buffer.alloc(32)));
			if (hashType !== SigHashType.Default) {
				sig = Buffer.concat([sig, Buffer.from([hashType])]);
			}
			tx.txIn[0].witness = annex ? [sig, annex] : [sig];
			return () => verifyTaprootInput(tx, 0, prevOuts);
		};

		it('accepts every valid hash type', () => {
			for (const t of [0x00, 0x01, 0x02, 0x03, 0x81, 0x82, 0x83]) {
				keySpend(t)();
			}
		});

		it('rejects a bad signature', () => {
			const tx = baseTx({});
			tx.txIn[0].witness = [Buffer.alloc(64, 1)];
			expectCode(
				() =>
					verifyTaprootInput(tx, 0, [
						{ value: 5000n, pkScript: p2tr(out.key) }
					]),
				ScriptErrorCode.TaprootSigInvalid
			);
		});

		it('rejects an explicit default hash type byte and bad lengths', () => {
			const tx = baseTx({});
			const prevOuts = [{ value: 5000n, pkScript: p2tr(out.key) }];
			for (const len of [63, 66]) {
				tx.txIn[0].witness = [Buffer.alloc(len, 1)];
				expectCode(
					() => verifyTaprootInput(tx, 0, prevOuts),
					ScriptErrorCode.InvalidTaprootSigLen
				);
			}
			tx.txIn[0].witness = [
				Buffer.concat([Buffer.alloc(64, 1), Buffer.from([0])])
			];
			expectCode(
				() => verifyTaprootInput(tx, 0, prevOuts),
				ScriptErrorCode.InvalidTaprootSigLen
			);
		});

		it('rejects an unknown hash type', () => {
			const tx = baseTx({});
			tx.txIn[0].witness = [
				Buffer.concat([Buffer.alloc(64, 1), Buffer.from([0x04])])
			];
			expectCode(
				() =>
					verifyTaprootInput(tx, 0, [
						{ value: 5000n, pkScript: p2tr(out.key) }
					]),
				ScriptErrorCode.InvalidSigHashType
			);
		});

		it('signs the annex', () => {
			const annex = Buffer.from([0x50, 1, 2, 3]);
			keySpend(SigHashType.Default, annex)();
			expectCode(
				keySpend(SigHashType.Default, annex, false),
				ScriptErrorCode.TaprootSigInvalid
			);
		});
	});

	describe('clean stack', () => {
		it('accepts exactly one true item', () => {
			leafSpend(script(Op.OP_1)).run([]);
		});
		it('rejects two items', () => {
			expectCode(
				() => leafSpend(script(Op.OP_1, Op.OP_1)).run([]),
				ScriptErrorCode.CleanStack
			);
		});
		it('rejects a false result and an empty stack', () => {
			expectCode(
				() => leafSpend(script(Op.OP_0)).run([]),
				ScriptErrorCode.EvalFalse
			);
			expectCode(
				() => leafSpend(script(Op.OP_DROP)).run([num(1)]),
				ScriptErrorCode.EmptyStack
			);
		});
	});

	describe('stack duplication', () => {
		for (const [op, input, expected] of [
			['OP_2DUP', [1, 2], [1, 2, 1, 2]],
			['OP_3DUP', [1, 2, 3], [1, 2, 3, 1, 2, 3]],
			['OP_2OVER', [1, 2, 3, 4], [1, 2, 3, 4, 1, 2]]
		] as const) {
			it(`${op} duplicates distinct items in order`, () => {
				const checks = [...expected]
					.reverse()
					.flatMap((n) => [num(n), Op.OP_EQUALVERIFY]);
				leafSpend(script(Op[op], ...checks, Op.OP_1)).run(input.map(num));
			});
		}

		it('rejects equality of distinct items copied by OP_2DUP', () => {
			expectCode(
				() =>
					leafSpend(
						script(Op.OP_2DUP, Op.OP_EQUALVERIFY, Op.OP_2DROP, Op.OP_1)
					).run([num(1), num(2)]),
				ScriptErrorCode.EqualVerify
			);
		});
	});

	describe('MINIMALIF', () => {
		const leaf = script(Op.OP_IF, Op.OP_1, Op.OP_ELSE, Op.OP_1, Op.OP_ENDIF);
		it('accepts empty and 0x01 arguments', () => {
			leafSpend(leaf).run([Buffer.from([1])]);
			leafSpend(leaf).run([Buffer.alloc(0)]);
		});
		it('rejects any other argument', () => {
			for (const arg of [
				Buffer.from([2]),
				Buffer.from([1, 0]),
				Buffer.from([0])
			]) {
				expectCode(() => leafSpend(leaf).run([arg]), ScriptErrorCode.MinimalIf);
			}
		});
		it('rejects an unbalanced conditional', () => {
			expectCode(
				() => leafSpend(script(Op.OP_1, Op.OP_IF, Op.OP_1)).run([]),
				ScriptErrorCode.UnbalancedConditional
			);
		});
	});

	describe('nested conditionals', () => {
		const { OP_IF: IF, OP_NOTIF: NOTIF, OP_ELSE: ELSE, OP_ENDIF: ENDIF } = Op;
		const T = Op.OP_1;
		const F = Op.OP_0;
		// Each branch pushes a marker. The leaf then checks that exactly the
		// expected markers were pushed, in order, and nothing else.
		const ran = (body: (number | Buffer)[], markers: number[]): void => {
			const checks = [...markers]
				.reverse()
				.flatMap((n) => [num(n), Op.OP_EQUALVERIFY]);
			leafSpend(script(...body, ...checks, Op.OP_1)).run([]);
		};
		const m = num;

		it('skips true inner branches inside a false outer branch', () => {
			ran([F, IF, T, IF, m(10), ELSE, m(11), ENDIF, ELSE, m(12), ENDIF], [12]);
			ran(
				[
					...[F, IF, T, IF, m(10), ENDIF],
					...[T, NOTIF, m(11), ELSE, m(12), ENDIF, ENDIF]
				],
				[]
			);
			ran(
				[F, NOTIF, F, IF, m(10), ELSE, m(11), ENDIF, m(12), ENDIF, m(13)],
				[11, 12, 13]
			);
		});

		it('ignores OP_ELSE in an inner branch while the outer is false', () => {
			ran(
				[
					...[F, IF, m(10), T, IF, m(11), ELSE, m(12), ELSE, m(13), ENDIF],
					...[m(14), ELSE, m(15), ENDIF]
				],
				[15]
			);
		});

		it('runs an inner OP_ELSE when the outer branch is true', () => {
			ran(
				[
					...[T, IF, F, IF, m(10), ELSE, m(11), T, IF, m(12), ELSE, m(13)],
					...[ENDIF, ENDIF, m(14), ENDIF]
				],
				[11, 12, 14]
			);
			ran(
				[T, NOTIF, m(10), ELSE, F, NOTIF, m(11), ELSE, m(12), ENDIF, ENDIF],
				[11]
			);
		});

		it('toggles on every OP_ELSE', () => {
			ran(
				[F, IF, m(10), ELSE, m(11), ELSE, m(12), ELSE, m(13), ENDIF],
				[11, 13]
			);
		});

		it('resumes execution once a false branch closes', () => {
			ran(
				[
					...[T, IF, T, IF, F, IF, T, IF, m(10), ENDIF, m(11), ENDIF],
					...[m(12), ENDIF, m(13), ENDIF]
				],
				[12, 13]
			);
			ran(
				[F, IF, m(10), ENDIF, T, IF, m(11), ENDIF, F, NOTIF, m(12), ENDIF],
				[11, 12]
			);
		});

		it('pops the condition only in an executed branch', () => {
			// The skipped OP_IF must leave the witness item for the second one.
			leafSpend(
				script(F, IF, IF, ENDIF, ENDIF, IF, m(10), ENDIF, m(10), Op.OP_EQUAL)
			).run([Buffer.from([1])]);
		});

		it('rejects unbalanced conditionals, including in a skipped branch', () => {
			for (const body of [
				[ELSE],
				[ENDIF],
				[T, IF, ENDIF, ELSE],
				[F, IF, T, IF, ENDIF],
				[F, IF, ENDIF, ENDIF]
			]) {
				expectCode(
					() => leafSpend(script(...body, Op.OP_1)).run([]),
					ScriptErrorCode.UnbalancedConditional
				);
			}
		});

		it('tracks the same execution state as a stack of booleans', () => {
			let seed = 1;
			const rand = (n: number): number => {
				seed = (seed * 1103515245 + 12345) % 2 ** 31;
				return seed % n;
			};
			const cond = new ConditionStack();
			const model: boolean[] = [];
			for (let i = 0; i < 20_000; i++) {
				const action = model.length === 0 ? 0 : rand(3);
				if (action === 0) {
					const v = rand(4) !== 0;
					cond.push(v);
					model.push(v);
				} else if (action === 1) {
					cond.pop();
					model.pop();
				} else {
					cond.toggleTop();
					model[model.length - 1] = !model[model.length - 1];
				}
				expect(cond.length).to.equal(model.length);
				expect(cond.allTrue()).to.equal(model.every((v) => v));
			}
		});

		it('runs 64 KB of deeply nested OP_IF in linear time', function () {
			this.timeout(20_000);
			const depth = 10_000;
			const size = 65_535;
			const nested = Buffer.concat([
				Buffer.from(Array(depth).fill([Op.OP_1, Op.OP_IF]).flat()),
				Buffer.alloc(size - 3 * depth - 1, Op.OP_NOP),
				Buffer.alloc(depth, Op.OP_ENDIF),
				Buffer.from([Op.OP_1])
			]);
			const flat = Buffer.concat([
				Buffer.alloc(size - 1, Op.OP_NOP),
				Buffer.from([Op.OP_1])
			]);
			const fastest = (leaf: Buffer): number => {
				const spend = leafSpend(leaf);
				let best = Infinity;
				for (let i = 0; i < 3; i++) {
					const start = process.hrtime.bigint();
					spend.run([]);
					const ms = Number(process.hrtime.bigint() - start) / 1e6;
					best = Math.min(best, ms);
				}
				return best;
			};
			// Timed against a flat script of the same size, so the bound scales
			// with the machine. Scanning the condition stack on every opcode made
			// the nested run over 100 times slower than the flat one.
			const flatMs = fastest(flat);
			const nestedMs = fastest(nested);
			expect(nestedMs).to.be.below(Math.max(10 * flatMs, 50));
		});
	});

	describe('OP_CHECKLOCKTIMEVERIFY', () => {
		const cltv = (n: number): Buffer =>
			script(num(n), Op.OP_CHECKLOCKTIMEVERIFY, Op.OP_DROP, Op.OP_1);
		it('accepts a satisfied height lock and a satisfied time lock', () => {
			leafSpend(cltv(100), { lockTime: 100 }).run([]);
			leafSpend(cltv(500_000_100), { lockTime: 500_000_200 }).run([]);
		});
		it('rejects a lock above the transaction lock time', () => {
			expectCode(
				() => leafSpend(cltv(101), { lockTime: 100 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects mismatched lock time types', () => {
			expectCode(
				() => leafSpend(cltv(100), { lockTime: 500_000_000 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects a finalized input', () => {
			expectCode(
				() =>
					leafSpend(cltv(100), { lockTime: 100, sequence: 0xffffffff }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects a negative lock', () => {
			expectCode(
				() => leafSpend(cltv(-1), { lockTime: 100 }).run([]),
				ScriptErrorCode.NegativeLockTime
			);
		});
		it('leaves its argument on the stack', () => {
			expectCode(
				() =>
					leafSpend(script(num(0), Op.OP_CHECKLOCKTIMEVERIFY, Op.OP_1)).run([]),
				ScriptErrorCode.CleanStack
			);
		});
	});

	describe('OP_CHECKSEQUENCEVERIFY', () => {
		const csv = (n: number): Buffer =>
			script(num(n), Op.OP_CHECKSEQUENCEVERIFY, Op.OP_DROP, Op.OP_1);
		const SECONDS = 1 << 22;
		it('accepts a satisfied height lock and a satisfied time lock', () => {
			leafSpend(csv(10), { sequence: 20 }).run([]);
			leafSpend(csv(SECONDS | 10), { sequence: SECONDS | 10 }).run([]);
		});
		it('treats an argument with the disable flag as a NOP', () => {
			leafSpend(csv(2 ** 31 + 10), { version: 1, sequence: 0xffffffff }).run(
				[]
			);
		});
		it('rejects a transaction version below 2', () => {
			expectCode(
				() => leafSpend(csv(10), { sequence: 20, version: 1 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects an input sequence with the disable flag', () => {
			expectCode(
				() => leafSpend(csv(10), { sequence: 0x80000014 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects mismatched lock types', () => {
			expectCode(
				() => leafSpend(csv(SECONDS | 10), { sequence: 20 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
		});
		it('rejects an unsatisfied lock and a negative one', () => {
			expectCode(
				() => leafSpend(csv(21), { sequence: 20 }).run([]),
				ScriptErrorCode.UnsatisfiedLockTime
			);
			expectCode(
				() => leafSpend(csv(-1), { sequence: 20 }).run([]),
				ScriptErrorCode.NegativeLockTime
			);
		});
	});

	describe('OP_SUCCESSx', () => {
		it('rejects a leaf holding an OP_SUCCESS opcode', () => {
			for (const op of [0x50, 0x62, 0x7e, 0x89, 0xbb, 0xfe]) {
				expectCode(
					() => leafSpend(script(Op.OP_1, op)).run([]),
					ScriptErrorCode.DiscourageOpSuccess
				);
			}
		});
		it('accepts the same byte inside a push', () => {
			leafSpend(script(Buffer.from([0x50]), Op.OP_DROP, Op.OP_1)).run([]);
		});
		it('fails a parse error before the OP_SUCCESS', () => {
			expectCode(
				() => leafSpend(Buffer.from([0x05, 0x01])).run([]),
				ScriptErrorCode.MalformedPush
			);
		});
	});

	describe('disabled and reserved opcodes', () => {
		it('rejects OP_CHECKMULTISIG when executed', () => {
			expectCode(
				() =>
					leafSpend(script(Op.OP_0, Op.OP_0, Op.OP_0, Op.OP_CHECKMULTISIG)).run(
						[]
					),
				ScriptErrorCode.TapscriptCheckMultisig
			);
		});
		it('accepts OP_CHECKMULTISIG in an unexecuted branch', () => {
			leafSpend(
				script(Op.OP_0, Op.OP_IF, Op.OP_CHECKMULTISIG, Op.OP_ENDIF, Op.OP_1)
			).run([]);
		});
		it('rejects OP_VERIF even in an unexecuted branch', () => {
			expectCode(
				() =>
					leafSpend(
						script(Op.OP_0, Op.OP_IF, Op.OP_VERIF, Op.OP_ENDIF, Op.OP_1)
					).run([]),
				ScriptErrorCode.ReservedOpcode
			);
		});
		it('rejects an upgradable NOP but accepts OP_NOP', () => {
			expectCode(
				() => leafSpend(script(Op.OP_NOP4, Op.OP_1)).run([]),
				ScriptErrorCode.DiscourageUpgradableNops
			);
			leafSpend(script(Op.OP_NOP, Op.OP_1)).run([]);
		});
	});

	describe('OP_CHECKSIG', () => {
		const leaf = script(PK1, Op.OP_CHECKSIG);
		it('accepts a valid signature for every hash type', () => {
			for (const t of [0x00, 0x01, 0x02, 0x03, 0x81, 0x82, 0x83]) {
				const s = leafSpend(leaf);
				s.run([s.sign(KEY1, t)]);
			}
		});
		it('rejects a non-empty signature that fails', () => {
			const s = leafSpend(leaf);
			expectCode(() => s.run([s.sign(KEY2)]), ScriptErrorCode.NullFail);
		});
		it('pushes false for an empty signature', () => {
			leafSpend(script(PK1, Op.OP_CHECKSIG, Op.OP_NOT)).run([Buffer.alloc(0)]);
			expectCode(
				() => leafSpend(leaf).run([Buffer.alloc(0)]),
				ScriptErrorCode.EvalFalse
			);
		});
		it('signs the last executed OP_CODESEPARATOR', () => {
			const l = script(Op.OP_CODESEPARATOR, PK1, Op.OP_CHECKSIG);
			const s = leafSpend(l);
			s.run([s.sign(KEY1, SigHashType.Default, { codeSepPos: 0 })]);
			const s2 = leafSpend(l);
			expectCode(() => s2.run([s2.sign(KEY1)]), ScriptErrorCode.NullFail);
		});
		it('fails OP_CHECKSIGVERIFY on an empty signature', () => {
			expectCode(
				() =>
					leafSpend(script(PK1, Op.OP_CHECKSIGVERIFY, Op.OP_1)).run([
						Buffer.alloc(0)
					]),
				ScriptErrorCode.CheckSigVerify
			);
		});
	});

	describe('OP_CHECKSIGADD', () => {
		const leaf = script(
			PK1,
			Op.OP_CHECKSIG,
			PK2,
			Op.OP_CHECKSIGADD,
			num(2),
			Op.OP_NUMEQUAL
		);
		it('counts two valid signatures', () => {
			const s = leafSpend(leaf);
			s.run([s.sign(KEY2), s.sign(KEY1)]);
		});
		it('does not count an empty signature', () => {
			const s = leafSpend(leaf);
			expectCode(
				() => s.run([Buffer.alloc(0), s.sign(KEY1)]),
				ScriptErrorCode.EvalFalse
			);
		});
		it('rejects a failed non-empty signature', () => {
			const s = leafSpend(leaf);
			expectCode(
				() => s.run([s.sign(KEY1), s.sign(KEY1)]),
				ScriptErrorCode.NullFail
			);
		});
	});

	describe('public key types', () => {
		it('rejects an unknown key type', () => {
			const k = Buffer.concat([Buffer.from([0x02]), PK1]);
			const s = leafSpend(script(k, Op.OP_CHECKSIG));
			expectCode(
				() => s.run([s.sign(KEY1)]),
				ScriptErrorCode.DiscourageUpgradeablePubKeyType
			);
		});
		it('lets an unknown key type with an empty signature push false', () => {
			const k = Buffer.concat([Buffer.from([0x02]), PK1]);
			const s = leafSpend(script(k, Op.OP_CHECKSIG, Op.OP_NOT));
			s.run([Buffer.alloc(0)]);
		});
		it('rejects an empty key', () => {
			const s = leafSpend(script(Buffer.alloc(0), Op.OP_CHECKSIG));
			expectCode(
				() => s.run([s.sign(KEY1)]),
				ScriptErrorCode.TaprootPubkeyIsEmpty
			);
		});
		it('accepts a 32-byte key', () => {
			const s = leafSpend(script(PK1, Op.OP_CHECKSIG));
			s.run([s.sign(KEY1)]);
		});
	});

	describe('control block', () => {
		const leaf = script(Op.OP_1);
		const sibling = script(Op.OP_1 + 1);
		it('accepts both leaves of a two-leaf tree', () => {
			leafSpend(leaf, { sibling }).run([]);
			leafSpend(sibling, { sibling: leaf }).run([]);
		});
		it('rejects a flipped parity bit', () => {
			expectCode(
				() =>
					leafSpend(leaf, {
						sibling,
						mangleControlBlock: (cb) =>
							Buffer.concat([Buffer.from([cb[0] ^ 1]), cb.subarray(1)])
					}).run([]),
				ScriptErrorCode.TaprootOutputKeyParityMismatch
			);
		});
		it('rejects a wrong merkle path', () => {
			expectCode(
				() =>
					leafSpend(leaf, {
						sibling,
						mangleControlBlock: (cb) =>
							Buffer.concat([cb.subarray(0, 33), Buffer.alloc(32, 7)])
					}).run([]),
				ScriptErrorCode.TaprootMerkleProofInvalid
			);
		});
		it('rejects bad control block lengths', () => {
			expectCode(
				() =>
					leafSpend(leaf, {
						mangleControlBlock: (cb) => cb.subarray(0, 32)
					}).run([]),
				ScriptErrorCode.ControlBlockTooSmall
			);
			expectCode(
				() =>
					leafSpend(leaf, {
						mangleControlBlock: (cb) => Buffer.concat([cb, Buffer.alloc(1)])
					}).run([]),
				ScriptErrorCode.ControlBlockInvalidLength
			);
			expectCode(
				() =>
					leafSpend(leaf, {
						mangleControlBlock: (cb) =>
							Buffer.concat([cb, Buffer.alloc(129 * 32)])
					}).run([]),
				ScriptErrorCode.ControlBlockTooLarge
			);
		});
		it('rejects an upgradable leaf version', () => {
			expectCode(
				() => leafSpend(leaf, { leafVersion: 0xc2 }).run([]),
				ScriptErrorCode.DiscourageUpgradeableTaprootVersion
			);
		});
	});

	describe('annex', () => {
		const annex = Buffer.from([0x50, 0xde, 0xad]);
		const leaf = script(PK1, Op.OP_CHECKSIG);
		it('accepts a signature that commits to the annex', () => {
			const s = leafSpend(leaf, { annex });
			s.run([s.sign(KEY1)]);
		});
		it('rejects a signature that does not', () => {
			const s = leafSpend(leaf, { annex });
			expectCode(
				() => s.run([s.sign(KEY1, SigHashType.Default, { annex: undefined })]),
				ScriptErrorCode.NullFail
			);
		});
		it('strips the annex before the script runs', () => {
			leafSpend(script(Op.OP_1), { annex }).run([]);
		});
	});

	describe('sigops budget', () => {
		// Each repetition costs 50 from a budget of 50 plus the witness size.
		const leaf = (n: number): Buffer =>
			script(
				...Array.from({ length: n }, () => [
					Op.OP_DUP,
					PK1,
					Op.OP_CHECKSIGVERIFY
				]).flat()
			);
		it('accepts ten signature checks', () => {
			const s = leafSpend(leaf(10));
			s.run([s.sign(KEY1)]);
		});
		it('rejects eleven', () => {
			const s = leafSpend(leaf(11));
			expectCode(() => s.run([s.sign(KEY1)]), ScriptErrorCode.TaprootMaxSigOps);
		});
	});

	describe('stack and element limits', () => {
		it('rejects a non-minimal push and accepts the minimal one', () => {
			expectCode(
				() => leafSpend(Buffer.from([0x01, 0x01])).run([]),
				ScriptErrorCode.MinimalData
			);
			leafSpend(Buffer.from([Op.OP_1])).run([]);
		});
		it('rejects an initial stack element over 520 bytes', () => {
			expectCode(
				() =>
					leafSpend(script(Op.OP_DROP, Op.OP_1)).run([Buffer.alloc(521, 1)]),
				ScriptErrorCode.ElementTooBig
			);
			leafSpend(script(Op.OP_DROP, Op.OP_1)).run([Buffer.alloc(520, 1)]);
		});
		it('rejects more than 1000 stack items', () => {
			const dups = (n: number): Buffer =>
				script(
					...Array<number>(n).fill(Op.OP_DUP),
					...Array<number>(n).fill(Op.OP_DROP)
				);
			leafSpend(dups(999)).run([num(1)]);
			expectCode(
				() => leafSpend(dups(1000)).run([num(1)]),
				ScriptErrorCode.StackOverflow
			);
		});
		it('reports OP_EQUALVERIFY failure', () => {
			expectCode(
				() =>
					leafSpend(script(num(1), num(2), Op.OP_EQUALVERIFY, Op.OP_1)).run([]),
				ScriptErrorCode.EqualVerify
			);
			leafSpend(script(num(2), num(2), Op.OP_EQUALVERIFY, Op.OP_1)).run([]);
		});
	});
});

describe('BIP 341 sighash', () => {
	const tx = (): MsgTx => ({
		version: 2,
		txIn: [0, 1].map((i) => ({
			prevOut: { hash: Buffer.alloc(32, i + 1), index: i },
			signatureScript: Buffer.alloc(0),
			witness: [],
			sequence: 0xfffffffd
		})),
		txOut: [0, 1].map((i) => ({
			value: BigInt(1000 + i),
			pkScript: p2tr(Buffer.alloc(32, i + 5))
		})),
		lockTime: 0
	});
	const prevOuts: TxOut[] = [0, 1].map((i) => ({
		value: BigInt(5000 + i),
		pkScript: p2tr(Buffer.alloc(32, i + 9))
	}));
	const ALL_TYPES = [0x00, 0x01, 0x02, 0x03, 0x81, 0x82, 0x83];
	const hash = (t: MsgTx, type: number, opts?: TaprootSigHashOptions): string =>
		taprootSigHash(t, prevOuts, 0, type, opts).toString('hex');

	it('is deterministic and distinct per hash type', () => {
		const seen = new Set<string>();
		for (const t of ALL_TYPES) {
			expect(hash(tx(), t)).to.equal(hash(tx(), t));
			seen.add(hash(tx(), t));
		}
		expect(seen.size).to.equal(ALL_TYPES.length);
	});

	it('commits to every output only for DEFAULT and ALL', () => {
		const changed = tx();
		changed.txOut[1].value = 9n;
		for (const t of ALL_TYPES) {
			const commits = (t & 0x03) !== 0x02 && (t & 0x03) !== 0x03;
			expect(hash(changed, t) !== hash(tx(), t)).to.equal(commits);
		}
	});

	it('commits to the output at the input index for SINGLE', () => {
		const changed = tx();
		changed.txOut[0].value = 9n;
		expect(hash(changed, 0x03)).to.not.equal(hash(tx(), 0x03));
		expect(hash(changed, 0x83)).to.not.equal(hash(tx(), 0x83));
		expect(hash(changed, 0x02)).to.equal(hash(tx(), 0x02));
	});

	it('commits to other inputs unless ANYONECANPAY', () => {
		const changed = tx();
		changed.txIn[1].sequence = 1;
		for (const t of ALL_TYPES) {
			const commits = (t & 0x80) === 0;
			expect(hash(changed, t) !== hash(tx(), t)).to.equal(commits);
		}
	});

	it('commits to the spent input under every type', () => {
		const changed = tx();
		changed.txIn[0].sequence = 1;
		for (const t of ALL_TYPES) {
			expect(hash(changed, t)).to.not.equal(hash(tx(), t));
		}
	});

	it('commits to the leaf, code separator and annex', () => {
		const leafHash = Buffer.alloc(32, 3);
		const key = hash(tx(), 0x00);
		const leaf = hash(tx(), 0x00, { leafHash });
		expect(leaf).to.not.equal(key);
		expect(hash(tx(), 0x00, { leafHash, codeSepPos: 0 })).to.not.equal(leaf);
		expect(hash(tx(), 0x00, { annex: Buffer.from([0x50]) })).to.not.equal(key);
	});

	it('rejects an invalid hash type', () => {
		for (const t of [0x04, 0x80, 0x84, 0xff]) {
			expectCode(() => hash(tx(), t), ScriptErrorCode.InvalidSigHashType);
		}
	});

	it('rejects SINGLE without a matching output', () => {
		const t = tx();
		t.txOut.pop();
		expectCode(
			() => taprootSigHash(t, prevOuts, 1, 0x03),
			ScriptErrorCode.InvalidSigHashSingleIndex
		);
	});
});
