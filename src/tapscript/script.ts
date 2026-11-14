import { ripemd160 } from '@noble/hashes/ripemd160';
import { sha1 } from '@noble/hashes/sha1';
import { TapError, type TapErrorCode } from '../errors';
import { sha256, taggedHash } from '../encoding';
import { ecc } from '../crypto/keys';
import type { MsgTx, TxOut } from '../tx';
import { ConditionStack } from './condition-stack';
import { ScriptErrorCode } from './script-errors';
import {
	NO_CODE_SEPARATOR,
	SigHashType,
	TAPSCRIPT_LEAF_VERSION,
	compactSize,
	tapBranchHash,
	tapLeafHash,
	taprootSigHash
} from './sighash';

// Limits from BIP 342 and btcd's txscript.
const MAX_STACK_SIZE = 1000;
const MAX_ELEMENT_SIZE = 520;
const SIGOPS_BUDGET_BASE = 50;
const SIGOPS_PER_SIG = 50;
const CONTROL_BLOCK_BASE = 33;
const CONTROL_BLOCK_NODE = 32;
const CONTROL_BLOCK_MAX_NODES = 128;
const ANNEX_TAG = 0x50;
const LOCK_TIME_THRESHOLD = 500_000_000;
const SEQUENCE_DISABLED = 0x80000000;
const SEQUENCE_TYPE_SECONDS = 1 << 22;
const SEQUENCE_MASK = 0xffff;
const MAX_TX_IN_SEQUENCE = 0xffffffff;

export const Op = {
	OP_0: 0x00,
	OP_PUSHDATA1: 0x4c,
	OP_PUSHDATA2: 0x4d,
	OP_PUSHDATA4: 0x4e,
	OP_1NEGATE: 0x4f,
	OP_1: 0x51,
	OP_16: 0x60,
	OP_NOP: 0x61,
	OP_IF: 0x63,
	OP_NOTIF: 0x64,
	OP_VERIF: 0x65,
	OP_VERNOTIF: 0x66,
	OP_ELSE: 0x67,
	OP_ENDIF: 0x68,
	OP_VERIFY: 0x69,
	OP_RETURN: 0x6a,
	OP_TOALTSTACK: 0x6b,
	OP_FROMALTSTACK: 0x6c,
	OP_2DROP: 0x6d,
	OP_2DUP: 0x6e,
	OP_3DUP: 0x6f,
	OP_2OVER: 0x70,
	OP_2ROT: 0x71,
	OP_2SWAP: 0x72,
	OP_IFDUP: 0x73,
	OP_DEPTH: 0x74,
	OP_DROP: 0x75,
	OP_DUP: 0x76,
	OP_NIP: 0x77,
	OP_OVER: 0x78,
	OP_PICK: 0x79,
	OP_ROLL: 0x7a,
	OP_ROT: 0x7b,
	OP_SWAP: 0x7c,
	OP_TUCK: 0x7d,
	OP_CAT: 0x7e,
	OP_SIZE: 0x82,
	OP_EQUAL: 0x87,
	OP_EQUALVERIFY: 0x88,
	OP_1ADD: 0x8b,
	OP_1SUB: 0x8c,
	OP_NEGATE: 0x8f,
	OP_ABS: 0x90,
	OP_NOT: 0x91,
	OP_0NOTEQUAL: 0x92,
	OP_ADD: 0x93,
	OP_SUB: 0x94,
	OP_BOOLAND: 0x9a,
	OP_BOOLOR: 0x9b,
	OP_NUMEQUAL: 0x9c,
	OP_NUMEQUALVERIFY: 0x9d,
	OP_NUMNOTEQUAL: 0x9e,
	OP_LESSTHAN: 0x9f,
	OP_GREATERTHAN: 0xa0,
	OP_LESSTHANOREQUAL: 0xa1,
	OP_GREATERTHANOREQUAL: 0xa2,
	OP_MIN: 0xa3,
	OP_MAX: 0xa4,
	OP_WITHIN: 0xa5,
	OP_RIPEMD160: 0xa6,
	OP_SHA1: 0xa7,
	OP_SHA256: 0xa8,
	OP_HASH160: 0xa9,
	OP_HASH256: 0xaa,
	OP_CODESEPARATOR: 0xab,
	OP_CHECKSIG: 0xac,
	OP_CHECKSIGVERIFY: 0xad,
	OP_CHECKMULTISIG: 0xae,
	OP_CHECKMULTISIGVERIFY: 0xaf,
	OP_NOP1: 0xb0,
	OP_CHECKLOCKTIMEVERIFY: 0xb1,
	OP_CHECKSEQUENCEVERIFY: 0xb2,
	OP_NOP4: 0xb3,
	OP_NOP10: 0xb9,
	OP_CHECKSIGADD: 0xba
} as const;

const fail: (code: TapErrorCode, msg: string) => never = (code, msg) => {
	throw new TapError(code, msg);
};

/** Whether `op` is an OP_SUCCESSx opcode of BIP 342. */
export const isOpSuccess = (op: number): boolean =>
	op === 80 ||
	op === 98 ||
	(op >= 126 && op <= 129) ||
	(op >= 131 && op <= 134) ||
	(op >= 137 && op <= 138) ||
	(op >= 141 && op <= 142) ||
	(op >= 149 && op <= 153) ||
	(op >= 187 && op <= 254);

interface ParsedOp {
	op: number;
	/** Push data, for push opcodes. */
	data?: Buffer;
}

/** Reads the next opcode at `pos`, returning it and the next position. */
const readOp = (script: Buffer, pos: number): [ParsedOp, number] => {
	const op = script[pos++];
	let n = -1;
	if (op > Op.OP_0 && op < Op.OP_PUSHDATA1) {
		n = op;
	} else if (op === Op.OP_PUSHDATA1) {
		if (pos + 1 > script.length)
			fail(ScriptErrorCode.MalformedPush, 'OP_PUSHDATA1 length missing');
		n = script[pos];
		pos += 1;
	} else if (op === Op.OP_PUSHDATA2) {
		if (pos + 2 > script.length)
			fail(ScriptErrorCode.MalformedPush, 'OP_PUSHDATA2 length missing');
		n = script.readUInt16LE(pos);
		pos += 2;
	} else if (op === Op.OP_PUSHDATA4) {
		if (pos + 4 > script.length)
			fail(ScriptErrorCode.MalformedPush, 'OP_PUSHDATA4 length missing');
		n = script.readUInt32LE(pos);
		pos += 4;
	} else if (op === Op.OP_0) {
		return [{ op, data: Buffer.alloc(0) }, pos];
	}
	if (n < 0) return [{ op }, pos];
	if (pos + n > script.length) {
		fail(
			ScriptErrorCode.MalformedPush,
			`opcode 0x${op.toString(16)} pushes ${n} bytes, but script only has ${
				script.length - pos
			} remaining`
		);
	}
	return [{ op, data: script.subarray(pos, pos + n) }, pos + n];
};

/**
 * Scans a tapscript for an OP_SUCCESSx. A parse failure before one is
 * reached fails the script, as in BIP 342.
 */
const containsOpSuccess = (script: Buffer): boolean => {
	let pos = 0;
	while (pos < script.length) {
		const [p, next] = readOp(script, pos);
		if (isOpSuccess(p.op)) return true;
		pos = next;
	}
	return false;
};

const checkMinimalPush = (p: ParsedOp): void => {
	const data = p.data as Buffer;
	const n = data.length;
	const op = p.op;
	let ok: boolean;
	if (n === 0) ok = op === Op.OP_0;
	else if (n === 1 && data[0] >= 1 && data[0] <= 16) ok = false;
	else if (n === 1 && data[0] === 0x81) ok = false;
	else if (n <= 75) ok = op === n;
	else if (n <= 255) ok = op === Op.OP_PUSHDATA1;
	else if (n <= 65535) ok = op === Op.OP_PUSHDATA2;
	else ok = true;
	if (!ok) {
		fail(
			ScriptErrorCode.MinimalData,
			`data push of ${n} bytes encoded with opcode 0x${op.toString(
				16
			)} is not minimal`
		);
	}
};

/** Decodes a minimally encoded script number of at most `maxLen` bytes. */
export const decodeScriptNum = (b: Buffer, maxLen = 4): number => {
	if (b.length > maxLen) {
		fail(
			ScriptErrorCode.NumberTooBig,
			`numeric value encoded as ${b.toString('hex')} is ${
				b.length
			} bytes which exceeds the max allowed of ${maxLen}`
		);
	}
	if (b.length > 0 && (b[b.length - 1] & 0x7f) === 0) {
		if (b.length === 1 || (b[b.length - 2] & 0x80) === 0) {
			fail(
				ScriptErrorCode.MinimalData,
				`numeric value encoded as ${b.toString('hex')} is not minimally encoded`
			);
		}
	}
	if (b.length === 0) return 0;
	let v = 0;
	for (let i = 0; i < b.length; i++) {
		const byte = i === b.length - 1 ? b[i] & 0x7f : b[i];
		v += byte * 2 ** (8 * i);
	}
	return b[b.length - 1] & 0x80 ? -v : v;
};

export const encodeScriptNum = (n: number): Buffer => {
	if (n === 0) return Buffer.alloc(0);
	const neg = n < 0;
	let abs = Math.abs(n);
	const out: number[] = [];
	while (abs > 0) {
		out.push(abs % 256);
		abs = Math.floor(abs / 256);
	}
	if (out[out.length - 1] & 0x80) out.push(neg ? 0x80 : 0x00);
	else if (neg) out[out.length - 1] |= 0x80;
	return Buffer.from(out);
};

const asBool = (b: Buffer): boolean => {
	for (let i = 0; i < b.length; i++) {
		if (b[i] !== 0) return !(i === b.length - 1 && b[i] === 0x80);
	}
	return false;
};

const TRUE = Buffer.from([1]);
const FALSE = Buffer.alloc(0);

const serializedWitnessSize = (witness: Buffer[]): number =>
	witness.reduce(
		(n, w) => n + compactSize(w.length).length + w.length,
		compactSize(witness.length).length
	);

interface TapscriptContext {
	tx: MsgTx;
	inputIndex: number;
	prevOuts: TxOut[];
	leafHash: Buffer;
	annex?: Buffer;
	sigOpsBudget: number;
	codeSepPos: number;
	onSig?: (hashType: number) => void;
}

/**
 * Parses a 64 or 65-byte BIP 340 signature with its optional hash type, as
 * btcd's parseTaprootSigAndPubKey.
 */
const parseTaprootSig = (sig: Buffer): [Buffer, number] => {
	if (sig.length === 64) return [sig, SigHashType.Default];
	if (sig.length === 65 && sig[64] !== SigHashType.Default) {
		return [sig.subarray(0, 64), sig[64]];
	}
	return fail(
		ScriptErrorCode.InvalidTaprootSigLen,
		`invalid sig len: ${sig.length}`
	);
};

const schnorrVerify = (msg: Buffer, key: Buffer, sig: Buffer): boolean => {
	try {
		return ecc.verifySchnorr(msg, key, sig);
	} catch {
		return false;
	}
};

/**
 * BIP 342 signature check shared by OP_CHECKSIG, OP_CHECKSIGVERIFY and
 * OP_CHECKSIGADD. Returns whether the signature is non-empty and valid; a
 * non-empty signature that fails ends the script.
 */
const checkTapscriptSig = (
	ctx: TapscriptContext,
	sig: Buffer,
	pubKey: Buffer
): boolean => {
	if (sig.length > 0) {
		ctx.sigOpsBudget -= SIGOPS_PER_SIG;
		if (ctx.sigOpsBudget < 0) {
			fail(ScriptErrorCode.TaprootMaxSigOps, 'max sig ops exceeded');
		}
	}
	if (pubKey.length === 0) {
		fail(ScriptErrorCode.TaprootPubkeyIsEmpty, 'public key is empty');
	}
	// btcd checks the signature for emptiness before the key type, unlike
	// Bitcoin Core, so an empty signature pushes false for any non-empty key.
	if (sig.length === 0) return false;
	if (pubKey.length !== 32) {
		// Unknown key types are reserved for upgrades and rejected under the
		// standard flags.
		fail(
			ScriptErrorCode.DiscourageUpgradeablePubKeyType,
			`pubkey of length ${pubKey.length} was used`
		);
	}
	const [rawSig, hashType] = parseTaprootSig(sig);
	const msg = taprootSigHash(ctx.tx, ctx.prevOuts, ctx.inputIndex, hashType, {
		annex: ctx.annex,
		leafHash: ctx.leafHash,
		codeSepPos: ctx.codeSepPos
	});
	if (!schnorrVerify(msg, pubKey, rawSig)) {
		fail(ScriptErrorCode.NullFail, 'signature not empty on failed checksig');
	}
	ctx.onSig?.(hashType);
	return true;
};

const verifyLockTime = (
	txLockTime: number,
	threshold: number,
	lockTime: number
): void => {
	if (!(
		(txLockTime < threshold && lockTime < threshold) ||
		(txLockTime >= threshold && lockTime >= threshold)
	)) {
		fail(
			ScriptErrorCode.UnsatisfiedLockTime,
			`mismatched locktime types -- tx locktime ${txLockTime}, stack locktime ${lockTime}`
		);
	}
	if (lockTime > txLockTime) {
		fail(
			ScriptErrorCode.UnsatisfiedLockTime,
			`locktime requirement not satisfied -- locktime is greater than the transaction locktime: ${lockTime} > ${txLockTime}`
		);
	}
};

/** Runs a BIP 342 tapscript over `stack`. */
const executeTapscript = (
	ctx: TapscriptContext,
	script: Buffer,
	stack: Buffer[]
): void => {
	const alt: Buffer[] = [];
	const cond = new ConditionStack();

	const need = (n: number, op: number): void => {
		if (stack.length < n) {
			fail(
				ScriptErrorCode.InvalidStackOperation,
				`opcode 0x${op.toString(16)} needs ${n} stack items, have ${
					stack.length
				}`
			);
		}
	};
	const pop = (): Buffer => stack.pop() as Buffer;
	const peek = (i = 0): Buffer => stack[stack.length - 1 - i];
	const popNum = (maxLen = 4): number => decodeScriptNum(pop(), maxLen);
	const pushNum = (n: number): void => {
		stack.push(encodeScriptNum(n));
	};
	const pushBool = (b: boolean): void => {
		stack.push(b ? TRUE : FALSE);
	};
	const verifyTop = (code: TapErrorCode, name: string): void => {
		if (!asBool(pop())) fail(code, `${name} failed`);
	};

	let pos = 0;
	let opIndex = 0;
	while (pos < script.length) {
		const [p, next] = readOp(script, pos);
		pos = next;
		const op = p.op;
		const curIndex = opIndex++;

		if (p.data && p.data.length > MAX_ELEMENT_SIZE) {
			fail(
				ScriptErrorCode.ElementTooBig,
				`element size ${p.data.length} exceeds max allowed size ${MAX_ELEMENT_SIZE}`
			);
		}
		if (op === Op.OP_VERIF || op === Op.OP_VERNOTIF) {
			fail(
				ScriptErrorCode.ReservedOpcode,
				`attempt to execute reserved opcode 0x${op.toString(16)}`
			);
		}

		const exec = cond.allTrue();
		const isConditional =
			op === Op.OP_IF ||
			op === Op.OP_NOTIF ||
			op === Op.OP_ELSE ||
			op === Op.OP_ENDIF;
		if (!exec && !isConditional) continue;

		if (p.data) {
			checkMinimalPush(p);
			stack.push(Buffer.from(p.data));
		} else if (op === Op.OP_1NEGATE) {
			pushNum(-1);
		} else if (op >= Op.OP_1 && op <= Op.OP_16) {
			pushNum(op - Op.OP_1 + 1);
		} else {
			switch (op) {
				case Op.OP_NOP:
					break;
				case Op.OP_IF:
				case Op.OP_NOTIF: {
					let v = false;
					if (exec) {
						need(1, op);
						const top = pop();
						if (top.length > 1 || (top.length === 1 && top[0] !== 1)) {
							fail(
								ScriptErrorCode.MinimalIf,
								'conditional argument must be empty or 0x01'
							);
						}
						v = top.length === 1;
						if (op === Op.OP_NOTIF) v = !v;
					}
					cond.push(v);
					break;
				}
				case Op.OP_ELSE:
					if (cond.length === 0) {
						fail(
							ScriptErrorCode.UnbalancedConditional,
							'encountered opcode OP_ELSE with no matching opcode to begin conditional execution'
						);
					}
					cond.toggleTop();
					break;
				case Op.OP_ENDIF:
					if (cond.length === 0) {
						fail(
							ScriptErrorCode.UnbalancedConditional,
							'encountered opcode OP_ENDIF with no matching opcode to begin conditional execution'
						);
					}
					cond.pop();
					break;
				case Op.OP_VERIFY:
					need(1, op);
					verifyTop(ScriptErrorCode.Verify, 'OP_VERIFY');
					break;
				case Op.OP_RETURN:
					fail(ScriptErrorCode.EarlyReturn, 'script returned early');
					break;
				case Op.OP_TOALTSTACK:
					need(1, op);
					alt.push(pop());
					break;
				case Op.OP_FROMALTSTACK:
					if (alt.length < 1) {
						fail(ScriptErrorCode.InvalidStackOperation, 'alt stack is empty');
					}
					stack.push(alt.pop() as Buffer);
					break;
				case Op.OP_2DROP:
					need(2, op);
					stack.length -= 2;
					break;
				case Op.OP_2DUP:
					need(2, op);
					stack.push(peek(1), peek(0));
					break;
				case Op.OP_3DUP:
					need(3, op);
					stack.push(peek(2), peek(1), peek(0));
					break;
				case Op.OP_2OVER:
					need(4, op);
					stack.push(peek(3), peek(2));
					break;
				case Op.OP_2ROT: {
					need(6, op);
					const [a, b] = stack.splice(stack.length - 6, 2);
					stack.push(a, b);
					break;
				}
				case Op.OP_2SWAP: {
					need(4, op);
					const [a, b] = stack.splice(stack.length - 4, 2);
					stack.push(a, b);
					break;
				}
				case Op.OP_IFDUP:
					need(1, op);
					if (asBool(peek())) stack.push(peek());
					break;
				case Op.OP_DEPTH:
					pushNum(stack.length);
					break;
				case Op.OP_DROP:
					need(1, op);
					pop();
					break;
				case Op.OP_DUP:
					need(1, op);
					stack.push(peek());
					break;
				case Op.OP_NIP:
					need(2, op);
					stack.splice(stack.length - 2, 1);
					break;
				case Op.OP_OVER:
					need(2, op);
					stack.push(peek(1));
					break;
				case Op.OP_PICK:
				case Op.OP_ROLL: {
					need(1, op);
					const n = popNum();
					if (n < 0 || n >= stack.length) {
						fail(
							ScriptErrorCode.InvalidStackOperation,
							`index ${n} is invalid for stack size ${stack.length}`
						);
					}
					const idx = stack.length - 1 - n;
					const v = stack[idx];
					if (op === Op.OP_ROLL) stack.splice(idx, 1);
					stack.push(v);
					break;
				}
				case Op.OP_ROT: {
					need(3, op);
					const [a] = stack.splice(stack.length - 3, 1);
					stack.push(a);
					break;
				}
				case Op.OP_SWAP: {
					need(2, op);
					const a = pop();
					const b = pop();
					stack.push(a, b);
					break;
				}
				case Op.OP_TUCK: {
					need(2, op);
					const a = pop();
					const b = pop();
					stack.push(a, b, a);
					break;
				}
				case Op.OP_SIZE:
					need(1, op);
					pushNum(peek().length);
					break;
				case Op.OP_EQUAL:
				case Op.OP_EQUALVERIFY: {
					need(2, op);
					const a = pop();
					const b = pop();
					pushBool(a.equals(b));
					if (op === Op.OP_EQUALVERIFY) {
						verifyTop(ScriptErrorCode.EqualVerify, 'OP_EQUALVERIFY');
					}
					break;
				}
				case Op.OP_1ADD:
				case Op.OP_1SUB:
				case Op.OP_NEGATE:
				case Op.OP_ABS:
				case Op.OP_NOT:
				case Op.OP_0NOTEQUAL: {
					need(1, op);
					const a = popNum();
					const r =
						op === Op.OP_1ADD
							? a + 1
							: op === Op.OP_1SUB
								? a - 1
								: op === Op.OP_NEGATE
									? -a
									: op === Op.OP_ABS
										? Math.abs(a)
										: op === Op.OP_NOT
											? Number(a === 0)
											: Number(a !== 0);
					pushNum(r);
					break;
				}
				case Op.OP_ADD:
				case Op.OP_SUB:
				case Op.OP_BOOLAND:
				case Op.OP_BOOLOR:
				case Op.OP_NUMEQUAL:
				case Op.OP_NUMEQUALVERIFY:
				case Op.OP_NUMNOTEQUAL:
				case Op.OP_LESSTHAN:
				case Op.OP_GREATERTHAN:
				case Op.OP_LESSTHANOREQUAL:
				case Op.OP_GREATERTHANOREQUAL:
				case Op.OP_MIN:
				case Op.OP_MAX: {
					need(2, op);
					const b = popNum();
					const a = popNum();
					let r: number;
					switch (op) {
						case Op.OP_ADD:
							r = a + b;
							break;
						case Op.OP_SUB:
							r = a - b;
							break;
						case Op.OP_BOOLAND:
							r = Number(a !== 0 && b !== 0);
							break;
						case Op.OP_BOOLOR:
							r = Number(a !== 0 || b !== 0);
							break;
						case Op.OP_NUMEQUAL:
						case Op.OP_NUMEQUALVERIFY:
							r = Number(a === b);
							break;
						case Op.OP_NUMNOTEQUAL:
							r = Number(a !== b);
							break;
						case Op.OP_LESSTHAN:
							r = Number(a < b);
							break;
						case Op.OP_GREATERTHAN:
							r = Number(a > b);
							break;
						case Op.OP_LESSTHANOREQUAL:
							r = Number(a <= b);
							break;
						case Op.OP_GREATERTHANOREQUAL:
							r = Number(a >= b);
							break;
						case Op.OP_MIN:
							r = Math.min(a, b);
							break;
						default:
							r = Math.max(a, b);
					}
					pushNum(r);
					if (op === Op.OP_NUMEQUALVERIFY) {
						verifyTop(ScriptErrorCode.NumEqualVerify, 'OP_NUMEQUALVERIFY');
					}
					break;
				}
				case Op.OP_WITHIN: {
					need(3, op);
					const max = popNum();
					const min = popNum();
					const x = popNum();
					pushBool(min <= x && x < max);
					break;
				}
				case Op.OP_RIPEMD160:
					need(1, op);
					stack.push(Buffer.from(ripemd160(pop())));
					break;
				case Op.OP_SHA1:
					need(1, op);
					stack.push(Buffer.from(sha1(pop())));
					break;
				case Op.OP_SHA256:
					need(1, op);
					stack.push(sha256(pop()));
					break;
				case Op.OP_HASH160:
					need(1, op);
					stack.push(Buffer.from(ripemd160(sha256(pop()))));
					break;
				case Op.OP_HASH256:
					need(1, op);
					stack.push(sha256(sha256(pop())));
					break;
				case Op.OP_CODESEPARATOR:
					ctx.codeSepPos = curIndex;
					break;
				case Op.OP_CHECKSIG:
				case Op.OP_CHECKSIGVERIFY: {
					need(2, op);
					const pubKey = pop();
					const sig = pop();
					const ok = checkTapscriptSig(ctx, sig, pubKey);
					if (op === Op.OP_CHECKSIGVERIFY) {
						if (!ok)
							fail(ScriptErrorCode.CheckSigVerify, 'OP_CHECKSIGVERIFY failed');
					} else {
						pushBool(ok);
					}
					break;
				}
				case Op.OP_CHECKSIGADD: {
					need(3, op);
					const pubKey = pop();
					const n = popNum();
					const sig = pop();
					const ok = checkTapscriptSig(ctx, sig, pubKey);
					pushNum(ok ? n + 1 : n);
					break;
				}
				case Op.OP_CHECKMULTISIG:
				case Op.OP_CHECKMULTISIGVERIFY:
					fail(
						ScriptErrorCode.TapscriptCheckMultisig,
						'OP_CHECKMULTISIG and OP_CHECKMULTISIGVERIFY are disabled in tapscript'
					);
					break;
				case Op.OP_CHECKLOCKTIMEVERIFY: {
					need(1, op);
					const lockTime = decodeScriptNum(peek(), 5);
					if (lockTime < 0) {
						fail(
							ScriptErrorCode.NegativeLockTime,
							`negative lock time: ${lockTime}`
						);
					}
					verifyLockTime(ctx.tx.lockTime, LOCK_TIME_THRESHOLD, lockTime);
					if (ctx.tx.txIn[ctx.inputIndex].sequence === MAX_TX_IN_SEQUENCE) {
						fail(
							ScriptErrorCode.UnsatisfiedLockTime,
							'transaction input is finalized'
						);
					}
					break;
				}
				case Op.OP_CHECKSEQUENCEVERIFY: {
					need(1, op);
					const sequence = decodeScriptNum(peek(), 5);
					if (sequence < 0) {
						fail(
							ScriptErrorCode.NegativeLockTime,
							`negative sequence: ${sequence}`
						);
					}
					// Numbers past 32 bits keep their bit 31 test in JS by
					// dividing rather than masking.
					if (Math.floor(sequence / SEQUENCE_DISABLED) % 2 === 1) break;
					if (ctx.tx.version < 2) {
						fail(
							ScriptErrorCode.UnsatisfiedLockTime,
							`invalid transaction version: ${ctx.tx.version}`
						);
					}
					const txSequence = ctx.tx.txIn[ctx.inputIndex].sequence >>> 0;
					if ((txSequence & SEQUENCE_DISABLED) !== 0) {
						fail(
							ScriptErrorCode.UnsatisfiedLockTime,
							`transaction sequence has sequence locktime disabled bit set: 0x${txSequence.toString(
								16
							)}`
						);
					}
					const mask = SEQUENCE_TYPE_SECONDS | SEQUENCE_MASK;
					verifyLockTime(
						txSequence & mask,
						SEQUENCE_TYPE_SECONDS,
						(sequence % 2 ** 32) & mask
					);
					break;
				}
				default:
					if (op === Op.OP_NOP1 || (op >= Op.OP_NOP4 && op <= Op.OP_NOP10)) {
						fail(
							ScriptErrorCode.DiscourageUpgradableNops,
							`OP_NOP${
								op === Op.OP_NOP1 ? 1 : op - Op.OP_NOP4 + 4
							} reserved for soft-fork upgrades`
						);
					}
					fail(
						ScriptErrorCode.ReservedOpcode,
						`attempt to execute invalid opcode 0x${op.toString(16)}`
					);
			}
		}

		if (stack.length + alt.length > MAX_STACK_SIZE) {
			fail(
				ScriptErrorCode.StackOverflow,
				`combined stack size ${
					stack.length + alt.length
				} > max allowed ${MAX_STACK_SIZE}`
			);
		}
	}

	if (cond.length > 0) {
		fail(
			ScriptErrorCode.UnbalancedConditional,
			'end of script reached in conditional execution'
		);
	}
	if (stack.length !== 1) {
		if (stack.length === 0) {
			fail(
				ScriptErrorCode.EmptyStack,
				'stack empty at end of script execution'
			);
		}
		fail(
			ScriptErrorCode.CleanStack,
			`stack must contain exactly one item (contains ${stack.length})`
		);
	}
	if (!asBool(stack[0])) {
		fail(
			ScriptErrorCode.EvalFalse,
			'false stack entry at end of script execution'
		);
	}
};

/** Parsed BIP 341 control block. */
export interface ControlBlock {
	leafVersion: number;
	outputKeyYIsOdd: boolean;
	internalKey: Buffer;
	inclusionProof: Buffer[];
}

export const parseControlBlock = (cb: Buffer): ControlBlock => {
	if (cb.length < CONTROL_BLOCK_BASE) {
		fail(
			ScriptErrorCode.ControlBlockTooSmall,
			`min control block size is ${CONTROL_BLOCK_BASE} bytes, but control block is ${cb.length} bytes`
		);
	}
	if (
		cb.length >
		CONTROL_BLOCK_BASE + CONTROL_BLOCK_MAX_NODES * CONTROL_BLOCK_NODE
	) {
		fail(
			ScriptErrorCode.ControlBlockTooLarge,
			`control block is too large: ${cb.length} bytes`
		);
	}
	if ((cb.length - CONTROL_BLOCK_BASE) % CONTROL_BLOCK_NODE !== 0) {
		fail(
			ScriptErrorCode.ControlBlockInvalidLength,
			`control block proof is not a multiple of 32: ${
				cb.length - CONTROL_BLOCK_BASE
			}`
		);
	}
	const internalKey = cb.subarray(1, 33);
	if (!ecc.isXOnlyPoint(internalKey)) {
		fail(
			ScriptErrorCode.InvalidInternalKey,
			'control block internal key is not a valid point'
		);
	}
	const inclusionProof: Buffer[] = [];
	for (let i = CONTROL_BLOCK_BASE; i < cb.length; i += CONTROL_BLOCK_NODE) {
		inclusionProof.push(cb.subarray(i, i + CONTROL_BLOCK_NODE));
	}
	return {
		leafVersion: cb[0] & 0xfe,
		outputKeyYIsOdd: (cb[0] & 0x01) === 1,
		internalKey,
		inclusionProof
	};
};

/**
 * Checks that the leaf `script` and the control block commit to the 32-byte
 * witness program, as btcd's VerifyTaprootLeafCommitment.
 */
export const verifyTaprootLeafCommitment = (
	cb: ControlBlock,
	program: Buffer,
	script: Buffer
): Buffer => {
	const leafHash = tapLeafHash(script, cb.leafVersion);
	let root = leafHash;
	for (const node of cb.inclusionProof) root = tapBranchHash(root, node);
	const tweak = taggedHash('TapTweak', cb.internalKey, root);
	const res = ecc.xOnlyPointAddTweak(cb.internalKey, tweak);
	if (!res || !Buffer.from(res.xOnlyPubkey).equals(program)) {
		return fail(
			ScriptErrorCode.TaprootMerkleProofInvalid,
			'derived output key does not match the witness program'
		);
	}
	if ((res.parity === 1) !== cb.outputKeyYIsOdd) {
		fail(
			ScriptErrorCode.TaprootOutputKeyParityMismatch,
			'output key parity does not match the control block'
		);
	}
	return leafHash;
};

const isTaprootScript = (pkScript: Buffer): boolean =>
	pkScript.length === 34 && pkScript[0] === 0x51 && pkScript[1] === 0x20;

/**
 * Verifies the witness of input `inputIndex`, which spends a P2TR output,
 * with btcd's txscript.StandardVerifyFlags. `prevOuts` holds the output each
 * input spends, in input order. `onSig` sees the hash type of each signature
 * that verifies, and may throw to reject it. Throws a TapError with a
 * ScriptErrorCode.
 */
export const verifyTaprootInput = (
	tx: MsgTx,
	inputIndex: number,
	prevOuts: TxOut[],
	onSig?: (hashType: number) => void
): void => {
	if (inputIndex < 0 || inputIndex >= tx.txIn.length) {
		fail(
			ScriptErrorCode.InvalidIndex,
			`input index ${inputIndex} out of range`
		);
	}
	if (prevOuts.length !== tx.txIn.length) {
		fail(
			ScriptErrorCode.PrevOutMismatch,
			`${prevOuts.length} prevouts for ${tx.txIn.length} inputs`
		);
	}
	const pkScript = prevOuts[inputIndex].pkScript;
	if (!isTaprootScript(pkScript)) {
		fail(ScriptErrorCode.NotTaproot, 'previous output is not a taproot output');
	}
	const txIn = tx.txIn[inputIndex];
	if (txIn.signatureScript.length > 0) {
		fail(
			ScriptErrorCode.WitnessMalleated,
			'native witness program cannot also have a signature script'
		);
	}
	const program = pkScript.subarray(2);
	let witness = txIn.witness;
	if (witness.length === 0) {
		fail(
			ScriptErrorCode.WitnessProgramEmpty,
			'witness program empty passed empty witness'
		);
	}

	let annex: Buffer | undefined;
	const last = witness[witness.length - 1];
	if (witness.length >= 2 && last.length > 0 && last[0] === ANNEX_TAG) {
		annex = last;
		witness = witness.slice(0, -1);
	}

	if (witness.length === 1) {
		const [rawSig, hashType] = parseTaprootSig(witness[0]);
		const msg = taprootSigHash(tx, prevOuts, inputIndex, hashType, { annex });
		if (!schnorrVerify(msg, program, rawSig)) {
			fail(
				ScriptErrorCode.TaprootSigInvalid,
				'invalid taproot key spend signature'
			);
		}
		onSig?.(hashType);
		return;
	}

	const cb = parseControlBlock(witness[witness.length - 1]);
	const script = witness[witness.length - 2];
	const leafHash = verifyTaprootLeafCommitment(cb, program, script);

	if (cb.leafVersion !== TAPSCRIPT_LEAF_VERSION) {
		fail(
			ScriptErrorCode.DiscourageUpgradeableTaprootVersion,
			`tapscript leaf version 0x${cb.leafVersion.toString(
				16
			)} is reserved for upgrades`
		);
	}
	if (containsOpSuccess(script)) {
		fail(
			ScriptErrorCode.DiscourageOpSuccess,
			'script contains OP_SUCCESS op code'
		);
	}

	const stack = witness.slice(0, -2).map((w) => Buffer.from(w));
	if (stack.length > MAX_STACK_SIZE) {
		fail(
			ScriptErrorCode.StackOverflow,
			`witness stack of ${stack.length} items exceeds ${MAX_STACK_SIZE}`
		);
	}
	for (const item of stack) {
		if (item.length > MAX_ELEMENT_SIZE) {
			fail(
				ScriptErrorCode.ElementTooBig,
				`element size ${item.length} exceeds max allowed size ${MAX_ELEMENT_SIZE}`
			);
		}
	}

	executeTapscript(
		{
			tx,
			inputIndex,
			prevOuts,
			leafHash,
			annex,
			sigOpsBudget: SIGOPS_BUDGET_BASE + serializedWitnessSize(txIn.witness),
			codeSepPos: NO_CODE_SEPARATOR,
			onSig
		},
		script,
		stack
	);
};
