import { expect } from 'chai';
import { isTapError } from '../../src/errors';
import { decodeTx, type TxOut } from '../../src/proof/tx';
import { verifyTaprootInput } from '../../src/tapscript/script';
import { ScriptErrorCode } from '../../src/tapscript/script-errors';
import { hex, loadVectors } from '../helpers';

// A subset of Bitcoin Core's taproot script corpus, written by
// scripts/script-corpus.cjs. It drives the tapscript interpreter with inputs
// tapd's vectors never produce: OP_SUCCESS, unknown leaf versions, the sigops
// budget, stack limits, every hash type and malformed control blocks.
const corpus = loadVectors('script_assets_taproot.json');

interface Spend {
	scriptSig: string;
	witness: string[];
}

interface Case {
	tx: string;
	prevouts: string[];
	index: number;
	flags: string;
	comment: string;
	final?: boolean;
	success?: Spend;
	failure?: Spend;
}

// Core runs a success case under subsets of its consensus flags only, unless
// it is marked final (standard). This interpreter also enforces the
// standardness rules below (MINIMALDATA included, as btcd's standard flags
// do), so a non-final success may fail with one of them.
const POLICY: string[] = [
	ScriptErrorCode.DiscourageUpgradeableTaprootVersion,
	ScriptErrorCode.DiscourageOpSuccess,
	ScriptErrorCode.DiscourageUpgradableNops,
	ScriptErrorCode.DiscourageUpgradeablePubKeyType,
	ScriptErrorCode.MinimalData
];

const txOut = (s: string): TxOut => {
	const b = hex(s);
	let at = 9;
	let len = b[8];
	if (len === 0xfd) {
		len = b.readUInt16LE(9);
		at = 11;
	} else if (len === 0xfe) {
		len = b.readUInt32LE(9);
		at = 13;
	}
	return { value: b.readBigUInt64LE(0), pkScript: b.subarray(at, at + len) };
};

// Undefined when the spend verifies, else the error code (or a note that the
// thrown value was not a TapError).
const run = (c: Case, spend: Spend): string | undefined => {
	const tx = decodeTx(hex(c.tx));
	tx.txIn[c.index].signatureScript = hex(spend.scriptSig);
	tx.txIn[c.index].witness = spend.witness.map(hex);
	try {
		verifyTaprootInput(tx, c.index, c.prevouts.map(txOut));
	} catch (e) {
		return isTapError(e) ? e.code : `not a TapError: ${e}`;
	}
	return undefined;
};

const families = new Map<string, Case[]>();
for (const c of corpus.cases as Case[]) {
	const family = c.comment.split('/')[0];
	families.set(family, [...(families.get(family) ?? []), c]);
}

describe(`Bitcoin Core taproot script corpus (qa-assets ${corpus.commit.slice(
	0,
	12
)})`, () => {
	it('holds cases from every family', () => {
		expect([...families.keys()].sort()).deep.equal([
			'alwaysvalid',
			'applic',
			'opsuccess',
			'output',
			'sig',
			'sighash',
			'siglen',
			'spendpath',
			'tapscript',
			'unkver'
		]);
	});

	for (const [family, cases] of families) {
		it(`${family}: ${cases.length} cases agree with Core`, () => {
			const wrong: string[] = [];
			for (const c of cases) {
				if (c.success) {
					const got = run(c, c.success);
					if (got !== undefined && (c.final || !POLICY.includes(got)))
						wrong.push(`${c.comment} success: ${got}`);
				}
				if (c.failure) {
					const got = run(c, c.failure);
					if (got === undefined || got.startsWith('not a TapError'))
						wrong.push(`${c.comment} failure: ${got ?? 'accepted'}`);
				}
			}
			expect(wrong).deep.equal([]);
		});
	}
});
