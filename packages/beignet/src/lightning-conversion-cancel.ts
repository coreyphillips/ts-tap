import { Psbt, Transaction, type PsbtTxInput } from 'bitcoinjs-lib';
import { isTapError, proof, WalletErrorCode, type lightning } from 'ts-tap';
import {
	readConversionParts,
	type ConversionParts
} from './lightning-conversion-exits';
import { bip86Script, conversionFeeAt } from './lightning-conversion-propose';
import {
	conversionCancelReservation,
	conversionClosed,
	CONVERSION_CLOSED_TEXTS,
	conversionJson,
	conversionPartKey,
	conversionReverted,
	CONVERSION_REVERT_TEXTS,
	readConversionDigest,
	readConversionJson,
	requireLiveConversion,
	type ConversionState
} from './lightning-dual-conversion-store';
import {
	hex,
	isP2wpkh,
	normalized,
	point,
	unbytes
} from './lightning-dual-funding-data';
import { verifyWitness } from './lightning-dual-splice-signing';
import type {
	IAssetConversionCancel,
	IAssetConversionCancelSigned,
	IAssetConversionExitReceipt
} from './lightning-engine';
import { BeignetLightningErrorCode, refuse } from './lightning-errors';
import type { AssetLightningWallet } from './lightning-service';

/*
 * The conversion's cancel (#2151 T4b1, contract v1.2): the quote giver
 * signs a bitcoin-only transaction that spends its reserved coins, and
 * confirmed wallet coins only when those fall short, back to its own
 * wallet, which conflicts an unconfirmed candidate out of the mempool. The
 * engine records an answer before it broadcasts it, so the answer is kept
 * as the attempt's `cancel` part before it is returned, and replayed until
 * a re-ask shows the engine did not take it.
 */

/** What the cancel refuses with, beside the context, abandoned and digest texts. */
export const CONVERSION_CANCEL_TEXTS = {
	differs: 'Asset conversion cancel differs from the attempt',
	taker: 'Asset conversion taker has no input to cancel',
	confirmed: 'Asset conversion cancel comes after its funding confirmed',
	wallet:
		"Asset conversion cancel needs the wallet's coins, reservations and sparse signing",
	noCoin: 'Asset conversion cancel has no reserved coin',
	reservation: 'Asset conversion cancel reservation was lost',
	evicts:
		"Asset conversion cancel would evict a spend of the candidate's change",
	fee: 'Asset conversion cancel cannot pay its fee',
	signature: 'Asset conversion cancel signature is invalid'
} as const;

const X = CONVERSION_CANCEL_TEXTS;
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

/** The engine's highest target, `min(ceil(rate), 250,000)` (ACT:315, :2359). */
const MAX_TARGET = 250_000;
/** Core's and Beignet's P2TR dust: the cancel's one output must hold this much. */
const DUST = 330n;
/** The fewest added coins that can pay: largest first, so a ninth is smaller than all eight. */
const MAX_ADDED = 8;
/** Core's standard weight, which the engine checks too. */
const MAX_WEIGHT = 400_000;
/** No BIP 68 lock and no signal: Beignet's own `rbf: false`. */
const FINAL = 0xffffffff;
/** The only state a cancel is asked in: the engine releases a candidate after both hosts signed. */
const CANCEL_STATES: readonly ConversionState[] = ['signed'];

const id64 = (value: unknown): value is string =>
	typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const index = (value: unknown): value is number =>
	Number.isSafeInteger(value) && (value as number) >= 0;
const decimal = (value: unknown): value is string =>
	typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
const hexes = (value: unknown): value is string =>
	typeof value === 'string' && /^([0-9a-f]{2})*$/.test(value);
const display = (hash: Buffer): string => hex(Buffer.from(hash).reverse());
const varint = (n: number): number => (n < 0xfd ? 1 : n <= 0xffff ? 3 : 5);
const sum = (values: readonly bigint[]): bigint =>
	values.reduce((n, v) => n + v, 0n);
/** The native witness kind a wallet coin's script spends as, the two `reserveSpliceBitcoin` takes. */
const kindOf = (script: Buffer): 'p2wpkh' | 'p2tr' | undefined =>
	isP2wpkh(script)
		? 'p2wpkh'
		: script.length === 34 && script[0] === 0x51 && script[1] === 0x20
			? 'p2tr'
			: undefined;
/**
 * A transaction the engine hands, read by its bytes and parsed with this
 * host's own bitcoinjs-lib (N3): an engine resolved elsewhere brings its
 * own copy, whose objects no `instanceof` here takes.
 */
const copied = (tx: unknown): Transaction =>
	Transaction.fromBuffer(
		Buffer.from((tx as { toBuffer(): Buffer }).toBuffer())
	);

/** The cancel's context as checked and copied (section 2 step 1). */
export interface ConversionCancelContext {
	channelId: string;
	peer: string;
	/** The attempt's id, hex. */
	attempt: string;
	direction: 'to-asset' | 'to-bitcoin';
	finalDigest: string;
	candidateTxid: string;
	unsigned: Transaction;
	inputs: {
		inputIndex: number;
		txid: string;
		vout: number;
		script: Buffer;
		value: bigint;
	}[];
	candidateFeeSats: bigint;
	feeratePerKw: number;
	cause: 'operator' | 'timeout';
	child?: Transaction;
}

/**
 * Section 2 step 1: every field the engine hands, copied, else the context
 * text. The target is the engine's `min(ceil(rate), 250,000)` of a
 * positive rate, so any safe integer from 1 (M2): a 1 sat/vB estimate
 * comes as 250, below the 253 a funding's floor is.
 */
export function conversionCancelContext(
	src: IAssetConversionCancel
): ConversionCancelContext {
	try {
		const inputs = src.inputs.map((input) => {
			if (
				!index(input.inputIndex) ||
				!id64(input.txid) ||
				!index(input.vout) ||
				!Buffer.isBuffer(input.script) ||
				typeof input.value !== 'bigint' ||
				input.value < 0n
			)
				throw Error('input');
			return {
				inputIndex: input.inputIndex,
				txid: input.txid,
				vout: input.vout,
				script: Buffer.from(input.script),
				value: input.value
			};
		});
		if (
			typeof src.channelId !== 'string' ||
			!/^[0-9a-f]{64}$/.test(src.channelId) ||
			typeof src.peer !== 'string' ||
			!/^[0-9a-f]{66}$/.test(src.peer) ||
			!Buffer.isBuffer(src.attempt) ||
			src.attempt.length !== 32 ||
			(src.direction !== 'to-asset' && src.direction !== 'to-bitcoin') ||
			!id64(src.finalDigest) ||
			!id64(src.candidateTxid) ||
			!Array.isArray(src.inputs) ||
			!inputs.length ||
			typeof src.candidateFeeSats !== 'bigint' ||
			src.candidateFeeSats < 0n ||
			!Number.isSafeInteger(src.feeratePerKw) ||
			src.feeratePerKw < 1 ||
			src.feeratePerKw > MAX_TARGET ||
			(src.cause !== 'operator' && src.cause !== 'timeout')
		)
			throw Error('context');
		return {
			channelId: src.channelId,
			peer: src.peer,
			attempt: hex(src.attempt),
			direction: src.direction,
			finalDigest: src.finalDigest,
			candidateTxid: src.candidateTxid,
			unsigned: copied(src.unsigned),
			inputs,
			candidateFeeSats: src.candidateFeeSats,
			feeratePerKw: src.feeratePerKw,
			cause: src.cause,
			...(src.child !== undefined && { child: copied(src.child) })
		};
	} catch {
		throw Error('Invalid asset conversion context');
	}
}

/**
 * The `cancel` part (section 5), in plain JSON with the canonical check:
 * the answer exactly as returned, binary fields in hex and sats in decimal,
 * what it was priced against, the output script a re-sign pays again and
 * the outpoints of the coins it added, frozen under the cancel tag.
 */
export interface ConversionCancelPart {
	version: 1;
	finalDigest: string;
	/** The cancel's own txid, display order: what T4b2 matches a conflict against. */
	txid: string;
	transaction: string;
	scripts: string[];
	values: string[];
	fee: string;
	feeratePerKw: number;
	candidateFeeSats: string;
	cause: 'operator' | 'timeout';
	output: string;
	/** `txid:vout`, display order, in input order. */
	added: string[];
}

/** The `cancel` part as the cancel wrote it, or a throw when it does not read. */
export function readConversionCancelPart(raw: string): ConversionCancelPart {
	const part = readConversionJson<ConversionCancelPart>(raw);
	const tx = Transaction.fromHex(part.transaction);
	const values = Array.isArray(part.values) ? part.values : [];
	const inputs = new Set(tx.ins.map((i) => point(i)));
	if (
		part.version !== 1 ||
		!id64(part.finalDigest) ||
		!id64(part.txid) ||
		tx.getId() !== part.txid ||
		tx.outs.length !== 1 ||
		!hexes(part.output) ||
		hex(tx.outs[0].script) !== part.output ||
		!Array.isArray(part.scripts) ||
		part.scripts.length !== tx.ins.length ||
		!part.scripts.every((s) => hexes(s) && s.length > 0) ||
		values.length !== tx.ins.length ||
		!values.every(decimal) ||
		!decimal(part.fee) ||
		BigInt(part.fee) !== sum(values.map(BigInt)) - BigInt(tx.outs[0].value) ||
		!Number.isSafeInteger(part.feeratePerKw) ||
		part.feeratePerKw < 1 ||
		part.feeratePerKw > MAX_TARGET ||
		!decimal(part.candidateFeeSats) ||
		(part.cause !== 'operator' && part.cause !== 'timeout') ||
		!Array.isArray(part.added) ||
		new Set(part.added).size !== part.added.length ||
		!part.added.every((op) => typeof op === 'string' && inputs.has(op))
	)
		throw Error('cancel');
	return part;
}

/** A coin the cancel spends: its outpoint, wire order, and its prevout. */
interface Spend {
	hash: Buffer;
	index: number;
	script: Buffer;
	value: bigint;
}

/** What the cancel's scope read and checked (section 2 steps 2 to 5). */
export interface CancelScope extends ConversionParts {
	/** The candidate, as `final` keeps it. */
	tx: Transaction;
	/** This side's plain coins of the candidate, in its order: every coin of the reservation. */
	coins: Spend[];
	/** This side's bitcoin change of the candidate, when its proposal has one. */
	change?: { index: number; script: Buffer };
	/** The last answer, as the strict reader read it. */
	answered?: ConversionCancelPart;
}

/**
 * Section 2 steps 2 to 5, store reads only: the record by its id through
 * the shared part reader with the cancel's own check (S1), `signed` and
 * this context's, its final digest and candidate; the taker refused; no
 * `digest/` row; then the frozen funding. Any difference is the differs
 * text, an abandoned record the abandoned text and an unreadable row the
 * digest's own.
 */
export function cancelScope(
	store: lightning.LightningStore,
	c: ConversionCancelContext
): CancelScope {
	// Step 2. The cancel context has no roles and no parent, so the record
	// is compared in the fields the context has.
	const parts = readConversionParts(
		store,
		c.attempt,
		(record) => {
			if (
				!record ||
				record.channelId !== c.channelId ||
				record.peer !== c.peer ||
				record.direction !== c.direction
			)
				return no(X.differs);
			return record;
		},
		CANCEL_STATES,
		X.differs
	);
	within(X.differs, () => {
		if (
			parts.record.finalDigest !== c.finalDigest ||
			Transaction.fromBuffer(unbytes(parts.final.transaction)).getId() !==
				c.candidateTxid
		)
			throw Error('attempt');
	});
	// Step 3: a defence, before any wallet read. The engine asks only a
	// side with inputs (ACT:2307), and the taker has none.
	if (parts.record.role !== 'giver') no(X.taker);
	// Step 4: a lock precedes every `digest/` row, and the engine asks no
	// cancel once a lock is on disk; a row of any status means the
	// candidate confirmed here. T4a2's strict reader throws its own text.
	if (store.transaction((tx) => readConversionDigest(tx, c.finalDigest)))
		no(X.confirmed);
	// After step 4, so a row of each says the digest's text first (#2151
	// T4b2, section 5): the engine asks no cancel after a revert, and the
	// revert's pass owns the stored cancel from its row on. Before start()
	// this refusal makes the store's answer NotReady too.
	if (store.transaction((tx) => conversionReverted(tx, c.finalDigest)))
		no(CONVERSION_REVERT_TEXTS.reverted);
	// And after a close of the candidate settled its part (#240).
	if (store.transaction((tx) => conversionClosed(tx, c.finalDigest)))
		no(CONVERSION_CLOSED_TEXTS.closed);
	// Step 5: the frozen funding.
	return within(X.differs, (): CancelScope => {
		const bytes = unbytes(parts.final.transaction);
		if (!c.unsigned.toBuffer().equals(bytes)) throw Error('unsigned');
		const tx = Transaction.fromBuffer(bytes);
		const me = parts.owner === 'initiator' ? 0 : 1;
		// This side's inputs as its plan keeps them and as the pair holds them.
		if (
			JSON.stringify(parts.local.proposal.inputs) !==
			JSON.stringify(parts.pair[me].inputs)
		)
			throw Error('local');
		const spent = new Map(
			parts.pair.flatMap((p, side) =>
				p.inputs.map((input) => {
					const prev = Transaction.fromBuffer(unbytes(input.prevTx));
					const out = prev.outs[input.vout];
					if (!out) throw Error('prevout');
					return [
						point({ hash: prev.getHash(), index: input.vout }),
						{ own: side === me, coin: input.assets.length === 0, out }
					] as const;
				})
			)
		);
		const own: number[] = [];
		let shared = -1;
		for (const [n, input] of tx.ins.entries()) {
			const prev = spent.get(point(input));
			if (!prev) {
				if (shared >= 0) throw Error('shared');
				shared = n;
			} else if (prev.own) own.push(n);
		}
		// Every one of this side's inputs, anchors and coins alike, at its
		// candidate index and its proposal's prevout (F6).
		if (shared < 0 || c.inputs.length !== own.length) throw Error('inputs');
		for (const [k, n] of own.entries()) {
			const at = tx.ins[n];
			const out = spent.get(point(at))!.out;
			const i = c.inputs[k];
			if (
				i.inputIndex !== n ||
				i.txid !== display(at.hash) ||
				i.vout !== at.index ||
				!i.script.equals(out.script) ||
				i.value !== BigInt(out.value)
			)
				throw Error('input');
		}
		// The candidate's own fee (N4, R6): the context has no parent, so the
		// shared prevout is the exits' parent funding at the shared input's
		// own index, which T4a1 bound to the record's parent.
		const receipt = readConversionJson<IAssetConversionExitReceipt>(
			parts.exits!
		);
		const funding = Transaction.fromHex(receipt.parent.funding.fundingTxHex);
		const sharedIn = tx.ins[shared];
		const parent = funding.outs[sharedIn.index];
		if (
			funding.getId() !== parts.record.parent.txid ||
			!sharedIn.hash.equals(funding.getHash()) ||
			sharedIn.index !== parts.record.parent.outputIndex ||
			!parent
		)
			throw Error('parent');
		const fee =
			BigInt(parent.value) +
			sum(
				tx.ins.flatMap((input, n) =>
					n === shared ? [] : [BigInt(spent.get(point(input))!.out.value)]
				)
			) -
			sum(tx.outs.map((o) => BigInt(o.value)));
		// An engine that drifts from its own request (ACT:467-488) would have
		// the host price below rule 3: with a recorded child the context
		// counts its fee too, and without one exactly the candidate's.
		if (c.child ? c.candidateFeeSats < fee : c.candidateFeeSats !== fee)
			throw Error('fee');
		// This side's plain coins: every coin of its reservation, each a
		// native witness coin (T2's rule) with its input data in the local PSBT.
		const local = own.some((n) => spent.get(point(tx.ins[n]))!.coin)
			? new Set(
					Psbt.fromBase64(parts.local.psbt!).txInputs.map((i) => point(i))
				)
			: new Set<string>();
		const coins = own
			.filter((n) => spent.get(point(tx.ins[n]))!.coin)
			.map((n): Spend => {
				const out = spent.get(point(tx.ins[n]))!.out;
				if (!kindOf(out.script) || !local.has(point(tx.ins[n])))
					throw Error('coin');
				return {
					hash: Buffer.from(tx.ins[n].hash),
					index: tx.ins[n].index,
					script: Buffer.from(out.script),
					value: BigInt(out.value)
				};
			});
		const changes = parts.pair[me].outputs.filter((o) => o.role === 'bitcoin');
		if (changes.length > 1) throw Error('change');
		const change = changes.length
			? ((): { index: number; script: Buffer } => {
					const script = Buffer.from(changes[0].script, 'hex');
					const at = tx.outs.findIndex(
						(o) =>
							o.script.equals(script) &&
							BigInt(o.value) === BigInt(changes[0].sats)
					);
					if (at < 0) throw Error('change');
					return { index: at, script };
				})()
			: undefined;
		const answered =
			parts.cancel === undefined
				? undefined
				: readConversionCancelPart(parts.cancel);
		if (answered && answered.finalDigest !== c.finalDigest)
			throw Error('cancel');
		return {
			...parts,
			tx,
			coins,
			...(change && { change }),
			...(answered && { answered })
		};
	});
}

/**
 * T2's `W` over the cancel (section 4): its unsigned size times 4, 2 for
 * the marker and flag, 66 per P2TR input (its only key-path stack, a
 * 64-byte signature) and 108 per P2WPKH input (the longest low-S
 * signature, 72 bytes, with its key). Every signed form weighs at most
 * this, and every floor only grows with weight, so a fee priced here
 * still meets the floors once signed.
 */
export const cancelWeight = (
	spends: readonly { script: Buffer }[],
	output: Buffer
): number => {
	const n = spends.length;
	const size =
		4 +
		varint(n) +
		41 * n +
		varint(1) +
		8 +
		varint(output.length) +
		output.length +
		4;
	let weight = 4 * size + 2;
	for (const s of spends) weight += kindOf(s.script) === 'p2wpkh' ? 108 : 66;
	return weight;
};

/**
 * The smallest fee that meets the engine's three floors at `weight`
 * (fact 4, ACT:2583-2612), each the mempool's or the engine's own:
 * - BIP 125 rules 3 and 4: the candidate's whole fee (its recorded
 *   child's included) and 1 sat per vbyte of the cancel;
 * - the engine's target, `ceil(feeratePerKw * weight / 1000)`;
 * - rule 6, a feerate strictly above the candidate's, on its unsigned
 *   vsize as the engine reads it at the giver: that term is the smaller,
 *   so the stricter, and with a child it implies the engine's package
 *   check too.
 */
export const cancelFee = (
	c: Pick<
		ConversionCancelContext,
		'candidateFeeSats' | 'feeratePerKw' | 'unsigned'
	>,
	weight: number
): bigint => {
	const vsize = BigInt(Math.ceil(weight / 4));
	const candidateVsize = BigInt(Math.ceil(c.unsigned.weight() / 4));
	const relay = c.candidateFeeSats + vsize;
	const target = conversionFeeAt(c.feeratePerKw, weight);
	const rate = (c.candidateFeeSats * vsize) / candidateVsize + 1n;
	return [relay, target, rate].reduce((a, b) => (a > b ? a : b));
};

/** Whether `fee` meets the three floors at `weight`: the replay's test and the signed cancel's. */
export const cancelFloors = (
	c: Pick<
		ConversionCancelContext,
		'candidateFeeSats' | 'feeratePerKw' | 'unsigned'
	>,
	weight: number,
	fee: bigint
): boolean => {
	const vsize = BigInt(Math.ceil(weight / 4));
	const candidateVsize = BigInt(Math.ceil(c.unsigned.weight() / 4));
	return (
		fee >= c.candidateFeeSats + vsize &&
		fee >= conversionFeeAt(c.feeratePerKw, weight) &&
		fee * candidateVsize > c.candidateFeeSats * vsize
	);
};

/** The stored answer, as returned: byte for byte, with its stored prevouts. */
const storedAnswer = (
	part: ConversionCancelPart
): IAssetConversionCancelSigned => ({
	transaction: Transaction.fromHex(part.transaction),
	prevouts: {
		scripts: part.scripts.map((s) => Buffer.from(s, 'hex')),
		values: part.values.map(BigInt)
	}
});

/**
 * Section 5 rule 4: before `start()`, a stored answer that meets this
 * context, from the store alone, or a throw. It reads no wallet, so it
 * makes no change-spend check; the caller checks that no call of the
 * attempt is in flight, and awaits nothing between that and its return.
 */
export function cancelFromStore(
	store: lightning.LightningStore,
	c: ConversionCancelContext
): IAssetConversionCancelSigned {
	const s = cancelScope(store, c);
	if (!s.answered) throw Error('no cancel');
	const tx = Transaction.fromHex(s.answered.transaction);
	if (!cancelFloors(c, tx.weight(), BigInt(s.answered.fee)))
		throw Error('floors');
	return storedAnswer(s.answered);
}

/** The tombstone and the state again, in the transaction that writes or removes the part (T1a's rule). */
const writable = (
	tx: lightning.LightningStoreTransaction,
	attempt: string
): void => {
	const record = requireLiveConversion(tx, attempt) ?? no(X.differs);
	if (record.state !== 'signed') no(X.differs);
};

/** A wallet whose `signTransferInputs` or reservation check says FundingLost lost the conversion's reservation. */
const lost = (error: unknown): never => {
	if (isTapError(error, WalletErrorCode.FundingLost)) no(X.reservation);
	throw error;
};

/**
 * Section 3's change-spend check (S3, R1): the candidate's bitcoin change
 * pays the wallet's own taproot key, and Beignet's selection takes an
 * unconfirmed coin, so a wallet send may spend it. That send is a
 * descendant `candidateFeeSats` does not count: the cancel would either
 * not relay, or win and evict a payment the user made. `transactionStatus`
 * comes first: nothing spends an output of a transaction no mempool or
 * block holds, and `spender` fetches the candidate itself, which throws for
 * one its Electrum does not know, as every timeout cancel's is. The
 * recorded child is no wallet send: the fee counts it and the cancel
 * evicts it. A throw from either read refuses with its own text. A wallet
 * send that spends an output of the recorded child is not looked for,
 * and the fee does not count it either. No child is recorded while the
 * host has no `signConversionBump`; the change that adds that member
 * looks for such a send as this looks for a spend of the change.
 */
const changeUnspent = async (
	wallet: AssetLightningWallet,
	s: CancelScope,
	c: ConversionCancelContext
): Promise<void> => {
	const { chain } = wallet;
	if (
		!s.change ||
		typeof chain.transactionStatus !== 'function' ||
		typeof chain.spender !== 'function'
	)
		return;
	const hash = s.tx.getHash();
	if ((await chain.transactionStatus(hash, s.change.script)) === 'absent')
		return;
	const spend = await chain.spender({ hash, index: s.change.index });
	if (!spend) return;
	if (c.child && proof.txid(spend.transaction).equals(c.child.getHash()))
		return;
	no(X.evicts);
};

/**
 * Section 5 rule 1, the replay: the stored answer when it meets this
 * context's three floors at its own weight, and every coin it added is
 * still listed frozen under the cancel tag and reads unspent. Else
 * undefined, and the caller signs again: a coin that lost its freeze or
 * its outpoint would make the stored cancel one the network refuses for
 * good once the engine records it.
 */
const replayed = async (
	wallet: AssetLightningWallet,
	c: ConversionCancelContext,
	part: ConversionCancelPart
): Promise<IAssetConversionCancelSigned | undefined> => {
	const tx = Transaction.fromHex(part.transaction);
	if (!cancelFloors(c, tx.weight(), BigInt(part.fee))) return undefined;
	if (part.added.length) {
		const id = conversionCancelReservation(c.attempt);
		const listed = await wallet.anchor.walletCoins!();
		for (const op of part.added) {
			const n = tx.ins.findIndex((input) => point(input) === op);
			const script = Buffer.from(part.scripts[n], 'hex');
			const coin = listed.find((l) => l.txid + ':' + l.vout === op);
			if (!coin || coin.frozen !== id || !coin.script.equals(script))
				return undefined;
			if (!(await wallet.chain.isAnchorUnspent(tx.ins[n], script)))
				return undefined;
		}
	}
	return storedAnswer(part);
};

/**
 * The wallet coins the cancel may add (section 3), in the order it tries
 * them: the removed part's own first, then the largest first. Each is
 * confirmed (Core refuses a replacement that adds an unconfirmed input,
 * BIP 125 rule 2, and the engine checks no confirmation), a native
 * witness coin `reserveSpliceBitcoin` takes, frozen by nothing (rule 3
 * released the cancel tag, so a coin still under it is a fault, never a
 * pick), no unspent asset record's anchor (spent without a transfer, its
 * units burn) and none of the candidate's inputs or outputs.
 */
const addable = async (
	wallet: AssetLightningWallet,
	c: ConversionCancelContext,
	s: CancelScope,
	preferred: readonly string[]
): Promise<Spend[]> => {
	const listed = await wallet.anchor.walletCoins!();
	const carrying = new Set(
		(await wallet.stores.assets.listAssets())
			.filter((r) => !r.spent && !r.spentExternally)
			.map((r) => r.anchorOutPoint)
	);
	const candidate = new Set(s.tx.ins.map((i) => point(i)));
	const eligible = listed.filter(
		(coin) =>
			!!coin &&
			id64(coin.txid) &&
			index(coin.vout) &&
			Buffer.isBuffer(coin.script) &&
			typeof coin.value === 'bigint' &&
			Number.isSafeInteger(coin.height) &&
			coin.height >= 1 &&
			coin.frozen === undefined &&
			kindOf(coin.script) !== undefined &&
			!carrying.has(coin.txid + ':' + coin.vout) &&
			!candidate.has(coin.txid + ':' + coin.vout) &&
			coin.txid !== c.candidateTxid
	);
	const at = (coin: (typeof listed)[number]): string =>
		coin.txid + ':' + coin.vout;
	const first = preferred.flatMap((op) =>
		eligible.filter((coin) => at(coin) === op)
	);
	const rest = eligible
		.filter((coin) => !preferred.includes(at(coin)))
		.sort((a, b) => (a.value > b.value ? -1 : a.value < b.value ? 1 : 0));
	return [...first, ...rest].map((coin) => ({
		hash: Buffer.from(coin.txid, 'hex').reverse(),
		index: coin.vout,
		script: Buffer.from(coin.script),
		value: coin.value
	}));
};

/** The fee and the output at `spends`' worst-case weight. */
const price = (
	c: ConversionCancelContext,
	spends: readonly Spend[],
	output: Buffer
): { weight: number; fee: bigint; value: bigint } => {
	const weight = cancelWeight(spends, output);
	const fee = cancelFee(c, weight);
	return { weight, fee, value: sum(spends.map((s) => s.value)) - fee };
};

/**
 * Section 3's PSBT, built fresh as T4a1's `fundingPsbt` builds one: the
 * local PSBT's global keys, so the conversion's reservation record is the
 * one the wallet's `checkFunding` reads and every reserved coin must be an
 * input frozen under its tag; each reserved coin with the local PSBT's
 * input data and each added coin with the cancel reservation's; every
 * input's `witnessUtxo` at its checked prevout; then the one output.
 */
const cancelPsbt = (
	s: CancelScope,
	cancel: Transaction,
	spends: readonly Spend[],
	reserved: number,
	added: Psbt | undefined
): Psbt => {
	const source = Psbt.fromBase64(s.local.psbt!);
	const data = (psbt: Psbt): Map<string, Psbt['data']['inputs'][number]> =>
		new Map(
			psbt.txInputs.map((input: PsbtTxInput, i) => [
				point(input),
				psbt.data.inputs[i]
			])
		);
	const local = data(source);
	const reservation = added ? data(added) : new Map();
	const psbt = new Psbt();
	psbt.setVersion(cancel.version);
	psbt.setLocktime(cancel.locktime);
	for (const k of source.data.globalMap.unknownKeyVals ?? [])
		psbt.addUnknownKeyValToGlobal(k);
	for (const [n, spend] of spends.entries()) {
		const input =
			(n < reserved ? local : reservation).get(point(spend)) ??
			no(X.reservation);
		psbt.addInput({
			hash: spend.hash,
			index: spend.index,
			sequence: cancel.ins[n].sequence,
			...input,
			witnessUtxo: { script: spend.script, value: Number(spend.value) }
		});
	}
	for (const out of cancel.outs)
		psbt.addOutput({ script: out.script, value: out.value });
	return psbt;
};

/**
 * One stack per input, each verified against its prevout by the splice's
 * check with low S for P2WPKH, before anything is written: the engine
 * checks only a reserved input's witness (ACT:2568-2572), so a bad added
 * one would be a recorded cancel the network refuses for good.
 */
const checkedStacks = (
	cancel: Transaction,
	spends: readonly Spend[],
	signed: Map<number, Buffer[]>
): Buffer[][] =>
	within(X.signature, () => {
		if (signed.size !== cancel.ins.length) throw Error('count');
		const scripts = spends.map((s) => s.script);
		const values = spends.map((s) => Number(s.value));
		return cancel.ins.map((_, n) => {
			const stack = signed.get(n)!.map((b) => Buffer.from(b));
			verifyWitness(cancel, scripts, values, n, stack, { lowS: true });
			return stack;
		});
	});

/**
 * Section 5 rule 3, a sign with no part. It first releases the cancel tag:
 * no stored answer names those coins, so they are this attempt's own
 * leftovers (a crash between the freeze and the part, or a re-sign's
 * removed part). It pays `carried.output` again when a re-sign removed a
 * part, else a fresh script of the wallet's own taproot key, as the
 * candidate's change is made. It tries the removed part's coins first,
 * and on any refusal from here it releases the cancel tag again.
 */
const signCancel = async (
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	c: ConversionCancelContext,
	s: CancelScope,
	carried: { added: readonly string[]; output?: Buffer },
	report: (error: unknown) => void
): Promise<IAssetConversionCancelSigned> => {
	const anchor = wallet.anchor;
	const tag = conversionCancelReservation(c.attempt);
	await anchor.releaseFunding!(tag);
	try {
		const output =
			carried.output ??
			bip86Script(normalized(await anchor.taprootInternalKey()));
		// The inputs rule: every reserved coin, since the wallet's
		// checkFunding needs each coin of the conversion's reservation as an
		// input; never an anchor, whose units a bitcoin-only spend burns, and
		// never the shared input, which only both sides together can spend.
		const added: Spend[] = [];
		let priced = price(c, s.coins, output);
		// With the reserved coins short, in either direction (fact 7), the
		// fewest confirmed coins of the wallet, each read unspent before it
		// is reserved: the listing is the last scan's, the engine checks no
		// spend, and a cancel that spends a spent coin is refused for good.
		if (priced.value < DUST)
			for (const coin of await addable(wallet, c, s, carried.added)) {
				if (added.length >= MAX_ADDED) break;
				if (!(await wallet.chain.isAnchorUnspent(coin, coin.script))) continue;
				added.push(coin);
				priced = price(c, [...s.coins, ...added], output);
				if (priced.value >= DUST) break;
			}
		if (priced.value < DUST || priced.weight > MAX_WEIGHT) no(X.fee);
		// Frozen under the cancel tag before anything is signed, so no other
		// send of this wallet takes them from the cancel.
		const reservation = added.length
			? Psbt.fromBase64(await anchor.reserveSpliceBitcoin!(tag, added))
			: undefined;
		const spends = [...s.coins, ...added];
		// Finality the engine takes and the host relies on (P3): version 2,
		// locktime 0, and every sequence final, so no BIP 68 lock.
		const cancel = new Transaction();
		cancel.version = 2;
		cancel.locktime = 0;
		for (const spend of spends) cancel.addInput(spend.hash, spend.index, FINAL);
		cancel.addOutput(output, Number(priced.value));
		const psbt = cancelPsbt(s, cancel, spends, s.coins.length, reservation);
		let signed: Map<number, Buffer[]>;
		try {
			signed = await anchor.signTransferInputs!(
				psbt.toBase64(),
				spends.map((_, n) => n)
			);
		} catch (error) {
			return lost(error);
		}
		const stacks = checkedStacks(cancel, spends, signed);
		for (const [n, stack] of stacks.entries()) cancel.setWitness(n, stack);
		// The signed cancel against all three floors at its own weight: it
		// weighs at most the worst case, so only a fault fails here.
		if (
			cancel.weight() > MAX_WEIGHT ||
			!cancelFloors(c, cancel.weight(), priced.fee)
		)
			no(X.fee);
		const part: ConversionCancelPart = {
			version: 1,
			finalDigest: c.finalDigest,
			txid: cancel.getId(),
			transaction: cancel.toHex(),
			scripts: spends.map((spend) => hex(spend.script)),
			values: spends.map((spend) => String(spend.value)),
			fee: String(priced.fee),
			feeratePerKw: c.feeratePerKw,
			candidateFeeSats: String(c.candidateFeeSats),
			cause: c.cause,
			output: hex(output),
			added: added.map((coin) => point(coin))
		};
		// T1a's rule for every part: written in the transaction that reads
		// the tombstone, the record still `signed`, before the answer leaves.
		store.transaction((tx) => {
			writable(tx, c.attempt);
			tx.put(conversionPartKey(c.attempt, 'cancel'), conversionJson(part));
		});
		return {
			transaction: cancel,
			prevouts: {
				scripts: spends.map((spend) => Buffer.from(spend.script)),
				values: spends.map((spend) => spend.value)
			}
		};
	} catch (error) {
		// What this call froze is no answer's: give it back, and throw this
		// call's own refusal. A release that fails waits for the next ask,
		// whose rule 3 releases first, or the attempt's end.
		try {
			await anchor.releaseFunding!(tag);
		} catch (failure) {
			report(failure);
		}
		throw error;
	}
};

/**
 * `signConversionCancel` inside the wallet lock (contract v1.2): the scope,
 * the wallet's capabilities before any wallet write, the reserved coins'
 * freeze, the change-spend check, then section 5's rules: the replay, the
 * re-sign and the sign with no part.
 */
export async function conversionCancel(
	wallet: AssetLightningWallet,
	store: lightning.LightningStore,
	c: ConversionCancelContext,
	report: (error: unknown) => void
): Promise<IAssetConversionCancelSigned> {
	const s = cancelScope(store, c);
	// Step 6 (M1): every member the cancel calls, before any wallet write.
	const anchor = wallet.anchor;
	if (
		typeof anchor.walletCoins !== 'function' ||
		typeof anchor.reserveSpliceBitcoin !== 'function' ||
		typeof anchor.signTransferInputs !== 'function' ||
		typeof anchor.checkReservedSpliceBitcoin !== 'function' ||
		typeof anchor.releaseFunding !== 'function'
	)
		no(X.wallet);
	// Step 7. T2 gives the giver a coin always, so none is a fault. The
	// freeze is the conversion's reservation record's, which the signer
	// reads again. They are not checked unspent (N5): a candidate in a
	// mempool spends them, and that is when a cancel matters.
	if (!s.coins.length) no(X.noCoin);
	try {
		await anchor.checkReservedSpliceBitcoin!(s.local.psbt!);
	} catch (error) {
		lost(error);
	}
	await changeUnspent(wallet, s, c);
	const carried: { added: string[]; output?: Buffer } = { added: [] };
	if (s.answered) {
		const replay = await replayed(wallet, c, s.answered);
		if (replay) return replay;
		// Rule 2, the re-sign: the stored part goes first, in its own
		// transaction, before any wallet call. A re-ask proves the engine did
		// not record it (it records before it broadcasts, one per digest), so
		// it was never broadcast, and its inputs are the host's again
		// (AOP:562-567). Its coins and its script are kept in memory only.
		carried.added = [...s.answered.added];
		carried.output = Buffer.from(s.answered.output, 'hex');
		store.transaction((tx) => {
			writable(tx, c.attempt);
			tx.remove(conversionPartKey(c.attempt, 'cancel'));
		});
	}
	return signCancel(wallet, store, c, s, carried, report);
}
