import { Psbt, Transaction } from 'bitcoinjs-lib';
import type { lightning } from 'ts-tap';
import {
	conversionContextRecord,
	readConversionParts,
	type ConversionParts
} from './lightning-conversion-exits';
import {
	readConversionJson,
	type ConversionState
} from './lightning-dual-conversion-store';
import { hex, point, unbytes } from './lightning-dual-funding-data';
import { verifyWitness } from './lightning-dual-splice-signing';
import type {
	IAssetConversionContext,
	IAssetConversionExitReceipt
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';

/*
 * The conversion's funding signature (#2151 T4a1): the scope sign checks
 * first, the frozen funding the engine hands it checked against the
 * attempt's own parts, the PSBT the giver's wallet signs its own inputs
 * of, and the witnesses checked before they are kept and answered.
 */

/** What sign refuses with, beside T1b's and T2a's texts. */
export const CONVERSION_FUNDING_TEXTS = {
	retained: 'Asset conversion funding needs the retained exits',
	frozen: 'Asset conversion funding differs from the frozen funding',
	reservation: 'Asset conversion funding reservation was lost',
	signature: 'Asset conversion funding signature is invalid'
} as const;

const F = CONVERSION_FUNDING_TEXTS;
const no = (text: string): never =>
	refuse(BeignetLightningErrorCode.ConversionRefused, text);
/** `check`, or `text` for any throw inside it. */
const within = <T>(text: string, check: () => T): T => {
	try {
		return check();
	} catch {
		return no(text);
	}
};

/** The states sign answers in: retained, and signed for a replay. */
const FUNDING_STATES: readonly ConversionState[] = ['retained', 'signed'];

/**
 * The `funding` part sign writes with the record `signed`, in plain JSON:
 * what it answered and to what. The taker's has no index and no stack.
 */
export interface ConversionFundingPart {
	version: 1;
	finalDigest: string;
	/** The candidate's txid, display order. */
	txid: string;
	indices: number[];
	/** One stack per index, each item in hex. */
	stacks: string[][];
}

/** What sign's scope read: the parts, the retained exits and, once signed, the answer. */
export interface FundingScope extends ConversionParts {
	giver: boolean;
	receipt: IAssetConversionExitReceipt;
	answered?: ConversionFundingPart;
}

const id64 = (value: unknown): boolean =>
	typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const hexes = (value: unknown): boolean =>
	typeof value === 'string' && /^([0-9a-f]{2})*$/.test(value);

/**
 * The `funding` part as sign wrote it, or a throw when it does not read:
 * sign's replay reads it, and the lock members (#2151 T4a2) require it.
 */
export function readConversionFundingPart(raw: string): ConversionFundingPart {
	const answered = readConversionJson<ConversionFundingPart>(raw);
	if (
		answered?.version !== 1 ||
		!id64(answered.finalDigest) ||
		!id64(answered.txid) ||
		!Array.isArray(answered.indices) ||
		!answered.indices.every((i) => Number.isSafeInteger(i)) ||
		!Array.isArray(answered.stacks) ||
		answered.stacks.length !== answered.indices.length ||
		!answered.stacks.every((s) => Array.isArray(s) && s.every(hexes))
	)
		throw Error('funding');
	return answered;
}

/**
 * Sign's scope (section 3 step 1): the shared part reader with the context
 * check, the record `retained` or `signed`, the `exits` part readable, a
 * `signed` record's `funding` part readable, else the retained-exits text;
 * then the final digest the record's, else the frozen-funding text.
 */
export function fundingScope(
	store: lightning.LightningStore,
	ctx: IAssetConversionContext,
	finalDigest: Buffer
): FundingScope {
	const parts = readConversionParts(
		store,
		ctx.attempt.toString('hex'),
		conversionContextRecord(ctx),
		FUNDING_STATES,
		F.retained
	);
	const scope = within(F.retained, (): FundingScope => {
		const receipt = readConversionJson<IAssetConversionExitReceipt>(
			parts.exits!
		);
		if (!receipt?.parent?.funding) throw Error('exits');
		if (parts.record.state !== 'signed')
			return { ...parts, giver: parts.record.role === 'giver', receipt };
		return {
			...parts,
			giver: parts.record.role === 'giver',
			receipt,
			answered: readConversionFundingPart(parts.funding!)
		};
	});
	if (
		!Buffer.isBuffer(finalDigest) ||
		hex(finalDigest) !== scope.record.finalDigest
	)
		no(F.frozen);
	return scope;
}

/** The engine's frozen funding as checked: a copy of the candidate, this side's inputs and every prevout. */
export interface FrozenFunding {
	tx: Transaction;
	/** This side's inputs, in the candidate's order. */
	own: number[];
	scripts: Buffer[];
	values: bigint[];
}

/**
 * Section 3 step 2, any difference the frozen-funding text: `unsigned`
 * with no witness is `final`'s transaction byte for byte, which fixes its
 * inputs, sequences, outputs, version and lock time, and so the fee; the
 * shared input is the parent's outpoint, its prevout output
 * `ctx.parent.outputIndex` of the parent funding the exits retained (to
 * bitcoin also the `parent` part's); every other input is a proposal's,
 * its prevout that input's previous output; `prevouts` names one script
 * and value per input; and `indices` are exactly this side's proposal
 * inputs in the candidate's order, none at the taker and some at the
 * giver.
 */
export function frozenFunding(
	s: FundingScope,
	ctx: IAssetConversionContext,
	parent: { hash: Buffer; index: number },
	unsigned: Transaction,
	indices: readonly number[],
	prevouts: { scripts: Buffer[]; values: bigint[] }
): FrozenFunding {
	return within(F.frozen, () => {
		const bytes = unbytes(s.final.transaction);
		if (!unsigned.toBuffer().equals(bytes)) throw Error('transaction');
		const tx = Transaction.fromBuffer(bytes);
		const { scripts, values } = prevouts;
		if (scripts.length !== tx.ins.length || values.length !== tx.ins.length)
			throw Error('prevouts');
		const funding = Transaction.fromHex(s.receipt.parent.funding.fundingTxHex);
		if (
			funding.getId() !== ctx.parent.txid ||
			(s.parent &&
				s.parent.funding.fundingTxHex !== s.receipt.parent.funding.fundingTxHex)
		)
			throw Error('parent');
		const shared = funding.outs[ctx.parent.outputIndex];
		// Every proposal input's previous output, by outpoint, and whether it is ours.
		const me = s.owner === 'initiator' ? 0 : 1;
		const spent = new Map(
			s.pair.flatMap((p, side) =>
				p.inputs.map((input) => {
					const prev = Transaction.fromBuffer(unbytes(input.prevTx));
					return [
						point({ hash: prev.getHash(), index: input.vout }),
						{ own: side === me, out: prev.outs[input.vout] }
					] as const;
				})
			)
		);
		const own: number[] = [];
		let found = 0;
		for (const [n, input] of tx.ins.entries()) {
			const at = point(input);
			const isShared = at === point(parent);
			const prev = isShared ? { own: false, out: shared } : spent.get(at);
			if (isShared) found++;
			if (
				!prev?.out ||
				!prev.out.script.equals(scripts[n]) ||
				BigInt(prev.out.value) !== values[n]
			)
				throw Error('prevout');
			if (prev.own) own.push(n);
		}
		if (
			found !== 1 ||
			indices.length !== own.length ||
			own.some((n, i) => indices[i] !== n) ||
			s.giver !== own.length > 0
		)
			throw Error('indices');
		return {
			tx,
			own,
			scripts: scripts.map((b) => Buffer.from(b)),
			values: [...values]
		};
	});
}

/**
 * The giver's PSBT (section 3 step 6), as the opening's `signFunding`
 * builds one: the frozen candidate, the funded PSBT's global keys (its
 * reservation), each own input with that PSBT's input data, and every
 * input, own or not, with its checked prevout as `witnessUtxo`, which the
 * wallet checks against the chain and a taproot signature commits to.
 */
export function fundingPsbt(s: FundingScope, f: FrozenFunding): Psbt {
	return within(F.frozen, () => {
		const source = Psbt.fromBase64(s.local.psbt!);
		const at = new Map(source.txInputs.map((input, i) => [point(input), i]));
		const psbt = new Psbt();
		psbt.setVersion(f.tx.version);
		psbt.setLocktime(f.tx.locktime);
		for (const k of source.data.globalMap.unknownKeyVals ?? [])
			psbt.addUnknownKeyValToGlobal(k);
		for (const [n, input] of f.tx.ins.entries()) {
			const i = f.own.includes(n) ? at.get(point(input)) : undefined;
			if (f.own.includes(n) && i === undefined) throw Error('own input');
			psbt.addInput({
				hash: input.hash,
				index: input.index,
				sequence: input.sequence,
				...(i === undefined ? {} : source.data.inputs[i]),
				witnessUtxo: { script: f.scripts[n], value: Number(f.values[n]) }
			});
		}
		for (const out of f.tx.outs)
			psbt.addOutput({ script: out.script, value: out.value });
		return psbt;
	});
}

/**
 * Section 3 step 7: one stack per own input, in the candidate's order,
 * each verified against its prevout by the splice's check with low S for
 * P2WPKH, which also holds the engine's rule of one or two items of at most
 * 73 bytes; else the signature text, before anything is written.
 */
export function checkedStacks(
	f: FrozenFunding,
	signed: Map<number, Buffer[]>
): Buffer[][] {
	return within(F.signature, () => {
		if (signed.size !== f.own.length) throw Error('count');
		const amounts = f.values.map(Number);
		return f.own.map((n) => {
			const copy = signed.get(n)!.map((b) => Buffer.from(b));
			verifyWitness(f.tx, f.scripts, amounts, n, copy, { lowS: true });
			return copy;
		});
	});
}

/**
 * A replay (section 3 step 3): the stored answer, byte for byte, when it
 * names this call's digest, candidate and indices; else the frozen-funding
 * text.
 */
export function answeredFunding(
	part: ConversionFundingPart,
	f: FrozenFunding,
	finalDigest: Buffer
): Buffer[][] {
	if (
		part.finalDigest !== hex(finalDigest) ||
		part.txid !== f.tx.getId() ||
		part.indices.length !== f.own.length ||
		part.indices.some((n, i) => n !== f.own[i])
	)
		no(F.frozen);
	return part.stacks.map((stack) =>
		stack.map((item) => Buffer.from(item, 'hex'))
	);
}

/** The part sign writes for `stacks`, `[]` at the taker. */
export const fundingPart = (
	finalDigest: Buffer,
	f: FrozenFunding,
	stacks: readonly Buffer[][]
): ConversionFundingPart => ({
	version: 1,
	finalDigest: hex(finalDigest),
	txid: f.tx.getId(),
	indices: [...f.own],
	stacks: stacks.map((stack) => stack.map((item) => hex(item)))
});
