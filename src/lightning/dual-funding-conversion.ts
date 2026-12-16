/**
 * A conversion trade's funding transfer, the wallet host's half of the
 * engine's conversion splice. Both peers build the same request from the
 * agreed terms and get the same plan digest, transaction and proofs. To an
 * asset the plain parent and the seller's units fund both holders' balances
 * under a new root; to bitcoin every unit of the joint asset parent goes to
 * the buyer's withdrawals and the candidate has no root.
 */
import { assetId, type OutPoint } from '../asset';
import { parseCompressedPubKey, parseXOnlyPubKey } from '../crypto/keys';
import {
	ByteReader,
	ByteWriter,
	expectLength,
	sha256,
	taggedHash,
	U64_MAX
} from '../encoding';
import { TapError } from '../errors';
import * as proof from '../proof';
import * as psbt from '../tappsbt';
import type {
	DualFundingConsent,
	DualFundingInput,
	DualFundingOutput,
	DualFundingPlan,
	DualFundingReceipt,
	DualFundingRequest,
	DualFundingSpend,
	DualFundingVerification
} from './dual-funding';
import { verifySpliceParent } from './dual-funding-splice';
import {
	addJointCoins,
	assemble,
	bip86Script,
	buildPackets,
	checkPlainScript,
	compareSerial,
	consent,
	MAX_MONEY,
	MAX_OBJECT_BYTES,
	registerPlan,
	roleByte,
	snapshotInputs,
	snapshotOutputs,
	verifyCoins,
	writeInputsOutputs,
	type Allocate,
	type Coin,
	type ConversionFacts,
	type Owner
} from './dual-funding-plan';
import { FundingErrorCode } from './funding-types';

export type ConversionDirection = 'to-asset' | 'to-bitcoin';
/** An issuance's units by splice role. */
export interface ConversionUnits {
	assetId: Buffer;
	initiator: bigint;
	acceptor: bigint;
}
interface ConversionShared {
	/** Even: the shared input is the initiator's, as the engine places it. */
	serialId: bigint;
	outpoint: OutPoint;
	sequence: number;
}
/** To an asset: the plain parent funding. Its script is BIP 86 of `internalKey`. */
export interface PlainConversionParent extends ConversionShared {
	/** 33 bytes: the engine's aggregate of the parent's funding keys. */
	internalKey: Buffer;
	valueSats: bigint;
}
/** To bitcoin: the asset parent at state N. */
export interface AssetConversionParent extends ConversionShared {
	/** The parent's funding root (32). */
	root: Buffer;
	/** Its joint asset keys, x-only, by this attempt's roles. */
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	/** One per issuance, each ending at `outpoint`: files the host imported itself. */
	histories: readonly proof.File[];
	/**
	 * Each holder's units at N, by this attempt's roles, from the host's own
	 * ledger: no proof shows the split, so the plan digest compares it.
	 */
	units: readonly ConversionUnits[];
}
interface ConversionBase {
	/** 32: the engine's attempt. */
	attemptId: Buffer;
	/** 32: the engine's layout digest (zeros at describe time). */
	termsDigest: Buffer;
	/** Fresh x-only keys: the consents, and to an asset the candidate's joint asset keys. */
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	groupKey?: Buffer;
	lockTime: number;
	/** External inputs only: wallet coins and the seller's asset coins. */
	inputs: readonly DualFundingInput[];
	/** One 'funding', with 'asset-change' to an asset or 'withdrawal' to bitcoin, and 'bitcoin'. */
	outputs: readonly DualFundingOutput[];
}
export type ConversionRequest = ConversionBase &
	(
		| {
				direction: 'to-asset';
				seller: 'initiator' | 'acceptor';
				parent: PlainConversionParent;
				units: readonly ConversionUnits[];
		  }
		| {
				direction: 'to-bitcoin';
				buyer: 'initiator' | 'acceptor';
				parent: AssetConversionParent;
		  }
	);
/** A move of one side's units of one issuance into one output, as the engine describes it. */
export interface ConversionMovement {
	assetId: Buffer;
	from: 'initiator' | 'acceptor';
	outputSerial: bigint;
	units: bigint;
}
export interface CompletedConversion {
	direction: ConversionDirection;
	transaction: proof.MsgTx;
	fundingIndex: number;
	/** To an asset only. */
	fundingRoot?: Buffer;
	/** To bitcoin only: encodeConversionProofs of prove() at the placeholder block. */
	proofs?: Buffer;
	/** To bitcoin only: sha256(proofs), which the engine binds into final_ack. */
	proofDigest?: Buffer;
	prove(block?: proof.AnchorBlock): DualFundingReceipt[];
}

/** A request as the snapshot copies and sorts it. */
interface Conversion {
	direction: ConversionDirection;
	/** The terms' `units.holder`: the seller to an asset, the buyer to bitcoin. */
	holder: Owner;
	attemptId: Buffer;
	termsDigest: Buffer;
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	groupKey?: Buffer;
	lockTime: number;
	shared: ConversionFacts['shared'];
	plain?: { internalKey: Buffer; value: bigint };
	joint?: {
		root: Buffer;
		initiatorKey: Buffer;
		acceptorKey: Buffer;
		histories: proof.File[];
	};
	rows: ConversionUnits[];
	inputs: DualFundingInput[];
	outputs: DualFundingOutput[];
}
interface Layout {
	parentScript: Buffer;
	parentValue: bigint;
	movements: ConversionMovement[];
	/** The request as the shared plan machinery reads it. */
	view: DualFundingRequest;
}

const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
const hex = (b: Buffer): string => b.toString('hex');
const isOwner = (v: unknown): v is Owner =>
	v === 'initiator' || v === 'acceptor';
const units = (n: bigint): boolean =>
	typeof n === 'bigint' && n >= 0n && n <= U64_MAX;
/** The engine's order: issuance, the initiator first, then output serial. */
const engineOrder = (a: ConversionMovement, b: ConversionMovement): number =>
	Buffer.compare(a.assetId, b.assetId) ||
	roleByte(a.from) - roleByte(b.from) ||
	compareSerial({ serialId: a.outputSerial }, { serialId: b.outputSerial });
const byReceipt = (
	a: { outputIndex: number; assetId: Buffer },
	b: { outputIndex: number; assetId: Buffer }
): number =>
	a.outputIndex - b.outputIndex || Buffer.compare(a.assetId, b.assetId);

/** Copy peer-controlled data before the first asynchronous verification. */
function snapshot(source: ConversionRequest): Conversion {
	const toAsset = source.direction === 'to-asset';
	const holder = toAsset ? source.seller : source.buyer;
	const parent = source.parent;
	if (
		(!toAsset && (source.direction as string) !== 'to-bitcoin') ||
		!isOwner(holder) ||
		'histories' in parent === toAsset ||
		!Number.isInteger(source.lockTime) ||
		source.lockTime < 0 ||
		source.lockTime > 0xffffffff ||
		(toAsset &&
			!(
				typeof source.parent.valueSats === 'bigint' &&
				source.parent.valueSats >= 1n &&
				source.parent.valueSats <= MAX_MONEY
			))
	)
		fail('unsupported conversion terms');
	const rows = toAsset ? source.units : source.parent.units;
	if (
		source.inputs.length > 251 ||
		!source.outputs.length ||
		source.outputs.length > 252 ||
		!rows.length ||
		rows.length > 3 ||
		(!toAsset && source.parent.histories.length !== rows.length)
	)
		fail('invalid conversion layout size');
	let bytes = 0;
	const bounded = (raw: Buffer): Buffer => {
		bytes += raw.length;
		if (bytes > MAX_OBJECT_BYTES)
			fail('funding proofs and transaction data exceed the object limit');
		return raw;
	};
	const shared = {
		serialId: parent.serialId,
		prevOut: {
			hash: Buffer.from(expectLength(parent.outpoint.hash, 32, 'parent txid')),
			index: parent.outpoint.index
		},
		sequence: parent.sequence
	};
	const joint = toAsset
		? undefined
		: {
				root: Buffer.from(expectLength(source.parent.root, 32, 'parent root')),
				initiatorKey: parseXOnlyPubKey(source.parent.initiatorKey),
				acceptorKey: parseXOnlyPubKey(source.parent.acceptorKey),
				histories: source.parent.histories
					.map((f) => proof.decodeFile(bounded(proof.encodeFile(f))))
					.sort((a, b) =>
						Buffer.compare(
							assetId(proof.fileLastProof(a).asset),
							assetId(proof.fileLastProof(b).asset)
						)
					)
			};
	// A conversion withdraws any issuance of its parent, which stage 2 checks,
	// so the splice's withdrawal text would misname this refusal.
	for (const o of source.outputs)
		if (o.role === 'withdrawal' && (!o.amounts.length || o.amounts.length > 3))
			fail('invalid withdrawal allocation');
	return {
		direction: source.direction,
		holder,
		attemptId: Buffer.from(expectLength(source.attemptId, 32, 'attempt')),
		termsDigest: Buffer.from(expectLength(source.termsDigest, 32, 'terms')),
		initiatorKey: parseXOnlyPubKey(source.initiatorKey),
		acceptorKey: parseXOnlyPubKey(source.acceptorKey),
		groupKey: source.groupKey && parseCompressedPubKey(source.groupKey),
		lockTime: source.lockTime,
		shared,
		plain: toAsset
			? {
					internalKey: parseCompressedPubKey(source.parent.internalKey),
					value: source.parent.valueSats
				}
			: undefined,
		joint,
		rows: rows
			.map((u) => ({
				assetId: Buffer.from(expectLength(u.assetId, 32, 'issuance')),
				initiator: u.initiator,
				acceptor: u.acceptor
			}))
			.sort((a, b) => Buffer.compare(a.assetId, b.assetId)),
		inputs: snapshotInputs(source.inputs, bounded),
		outputs: snapshotOutputs(source.outputs, bounded, () => true)
	};
}

/** Every check that needs no chain lookup; the movements in the engine's order. */
function checkLayout(c: Conversion): Layout {
	const serials = new Set<bigint>();
	function checkSerial(id: bigint, owner: Owner): void {
		if (
			typeof id !== 'bigint' ||
			id < 0n ||
			id > U64_MAX ||
			Number(id & 1n) !== roleByte(owner) ||
			serials.has(id)
		)
			fail('invalid or repeated funding serial');
		serials.add(id);
	}
	const { prevOut, sequence } = c.shared;
	checkSerial(c.shared.serialId, 'initiator');
	// To bitcoin the parent's script and value are the histories' anchor's.
	const anchor = c.joint && proof.fileLastProof(c.joint.histories[0]).anchorTx;
	const parent = anchor
		? proof.txid(anchor).equals(prevOut.hash)
			? anchor.txOut[prevOut.index]
			: undefined
		: { value: c.plain!.value, pkScript: bip86Script(c.plain!.internalKey) };
	if (
		!parent ||
		!Number.isInteger(prevOut.index) ||
		prevOut.index < 0 ||
		prevOut.index > 0xffffffff ||
		!Number.isInteger(sequence) ||
		sequence < 0 ||
		sequence > 0xfffffffd
	)
		return fail('invalid shared conversion input');
	const spent = new Set([hex(prevOut.hash) + ':' + prevOut.index]);
	let inputSats = parent.value,
		outputSats = 0n;
	for (const i of c.inputs) {
		checkSerial(i.serialId, i.owner);
		const prev = i.prevTx.txOut[i.outputIndex];
		const key = hex(proof.txid(i.prevTx)) + ':' + i.outputIndex;
		if (
			!prev ||
			!Number.isInteger(i.outputIndex) ||
			spent.has(key) ||
			prev.value < 0n ||
			!Number.isInteger(i.sequence) ||
			i.sequence < 0 ||
			i.sequence > 0xfffffffd
		)
			fail('invalid or duplicate funding input');
		if (i.assets?.length) {
			// The engine moves no units but the holder's: to bitcoin only the
			// parent's, to an asset only the seller's.
			if (c.direction === 'to-bitcoin')
				fail('a conversion to bitcoin takes no asset inputs');
			if (i.owner !== c.holder)
				fail(
					'a conversion to an asset takes asset inputs from the seller only'
				);
			if (
				i.bip86InternalKey ||
				prev.pkScript.length !== 34 ||
				prev.pkScript[0] !== 0x51 ||
				prev.pkScript[1] !== 32
			)
				fail('asset input has an invalid anchor');
		} else checkPlainScript(prev.pkScript, i.bip86InternalKey);
		spent.add(key);
		inputSats += prev.value;
	}
	let funding: DualFundingOutput | undefined,
		change: DualFundingOutput | undefined;
	for (const o of c.outputs) {
		checkSerial(o.serialId, o.role === 'funding' ? 'initiator' : o.owner);
		if (typeof o.value !== 'bigint' || o.value <= 0n)
			fail('invalid funding output value');
		outputSats += o.value;
		if (o.role === 'bitcoin') {
			checkPlainScript(o.script, o.bip86InternalKey);
			continue;
		}
		if (o.role !== 'funding') {
			if ((o.role === 'withdrawal') !== (c.direction === 'to-bitcoin'))
				fail('conversion output does not suit its direction');
			// Credit goes by serial parity; units in an output nobody credits
			// would fall to the engine's fee bump as plain bitcoin.
			if (o.owner !== c.holder)
				fail('conversion output credits the wrong side');
			if (o.role === 'withdrawal') continue;
		}
		if (o.role === 'funding' ? funding : change)
			fail('duplicate funding or asset change output');
		if (o.role === 'funding') funding = o;
		else change = o;
	}
	if (!funding || inputSats > MAX_MONEY || outputSats > inputSats)
		return fail('invalid Bitcoin funding totals');
	const ids = new Set<string>();
	for (const u of c.rows) {
		// An asset output needs a unit: a holder of none still puts one on its side.
		if (
			!units(u.initiator) ||
			!units(u.acceptor) ||
			u.initiator + u.acceptor < 1n ||
			u.initiator + u.acceptor > U64_MAX ||
			ids.has(hex(u.assetId))
		)
			fail('invalid conversion units');
		ids.add(hex(u.assetId));
	}
	if (ids.size > 1 && !c.groupKey)
		fail('multiple funding issuances require an authenticated group');
	const fresh = [c.initiatorKey, c.acceptorKey];
	if (
		fresh[0].equals(fresh[1]) ||
		(c.joint &&
			[c.joint.initiatorKey, c.joint.acceptorKey].some((k) =>
				fresh.some((f) => f.equals(k))
			))
	)
		fail('conversion requires fresh distinct keys');
	const movements =
		c.direction === 'to-asset'
			? sellerMovements(c, funding, change)
			: withdrawalMovements(c);
	return {
		parentScript: parent.pkScript,
		parentValue: parent.value,
		movements: movements.sort(engineOrder),
		view: {
			chainParamsHrp: 'taprt',
			attemptId: c.attemptId,
			termsDigest: c.termsDigest,
			initiatorKey: c.initiatorKey,
			acceptorKey: c.acceptorKey,
			groupKey: c.groupKey,
			version: 2,
			lockTime: c.lockTime,
			stxo: true,
			spender: true,
			balances: c.rows,
			inputs: c.inputs,
			outputs: c.outputs,
			// To bitcoin the parent is a splice's: its joint shares, witness and
			// verification are the splice's, with no encumbered units or deltas.
			splice: c.joint && {
				oldOutpoint: prevOut,
				oldFundingRoot: c.joint.root,
				initiatorKey: c.joint.initiatorKey,
				acceptorKey: c.joint.acceptorKey,
				histories: c.joint.histories,
				balances: c.rows.map((u) => ({
					...u,
					encumbered: 0n,
					initiatorDelta: 0n,
					acceptorDelta: 0n
				}))
			}
		}
	};
}

/**
 * To an asset: per issuance, the seller's units fund both holders' balances
 * and the rest returns as the seller's change, which a movement must credit.
 */
function sellerMovements(
	c: Conversion,
	funding: DualFundingOutput,
	change: DualFundingOutput | undefined
): ConversionMovement[] {
	const movements: ConversionMovement[] = [];
	for (const u of c.rows) {
		const held = c.inputs
			.flatMap((i) => i.assets ?? [])
			.filter((a) => assetId(a.ownership.asset).equals(u.assetId))
			.reduce((n, a) => n + a.ownership.asset.amount, 0n);
		const funded = u.initiator + u.acceptor;
		if (held < funded) fail('seller inputs do not cover the conversion units');
		const move = (outputSerial: bigint, n: bigint): void => {
			movements.push({
				assetId: u.assetId,
				from: c.holder,
				outputSerial,
				units: n
			});
		};
		move(funding.serialId, funded);
		if (held === funded) continue;
		if (!change)
			return fail('funding outputs omit an asset change or withdrawal');
		move(change.serialId, held - funded);
	}
	if (change && !movements.some((m) => m.outputSerial === change.serialId))
		fail('unused asset change output');
	return movements;
}

/**
 * To bitcoin: every unit of the parent leaves to the buyer's withdrawals.
 * Per issuance the initiator's units, then the acceptor's, fill the
 * withdrawals in serial order.
 */
function withdrawalMovements(c: Conversion): ConversionMovement[] {
	const withdrawals = c.outputs.flatMap((o) =>
		o.role === 'withdrawal' ? [o] : []
	);
	if (
		!withdrawals.length ||
		withdrawals.some((w) =>
			w.amounts.some((a) => !c.rows.some((u) => u.assetId.equals(a.assetId)))
		)
	)
		fail('conversion withdrawals differ from the parent units');
	const movements: ConversionMovement[] = [];
	for (const u of c.rows) {
		const room = withdrawals.map((w) => ({
			serial: w.serialId,
			left: w.amounts.find((a) => a.assetId.equals(u.assetId))?.amount ?? 0n
		}));
		if (room.reduce((n, r) => n + r.left, 0n) !== u.initiator + u.acceptor)
			fail('conversion withdrawals differ from the parent units');
		for (const from of ['initiator', 'acceptor'] as const) {
			let share = u[from];
			for (const r of room) {
				const n = share < r.left ? share : r.left;
				if (!n) continue;
				movements.push({
					assetId: u.assetId,
					from,
					outputSerial: r.serial,
					units: n
				});
				r.left -= n;
				share -= n;
			}
		}
	}
	return movements;
}

async function verifyConversionCoins(
	c: Conversion,
	layout: Layout,
	verification: DualFundingVerification
): Promise<Map<string, Coin>> {
	const { prevOut } = c.shared;
	if (
		!(await verification.isAnchorUnspent(
			{ hash: Buffer.from(prevOut.hash), index: prevOut.index },
			Buffer.from(layout.parentScript)
		))
	)
		fail('funding input is spent or missing');
	const coins = new Map<string, Coin>();
	const splice = layout.view.splice;
	if (splice) {
		await verifySpliceParent(layout.view, splice, verification);
		addJointCoins(coins, splice.histories);
	}
	for (const [key, coin] of await verifyCoins(layout.view, verification))
		coins.set(key, coin);
	return coins;
}

function digestConversion(
	c: Conversion,
	layout: Layout,
	packets: Buffer[]
): Buffer {
	const w = new ByteWriter()
		.writeBytes(c.termsDigest)
		.writeBytes(c.attemptId)
		.writeU8(c.direction === 'to-asset' ? 0 : 1)
		.writeU8(roleByte(c.holder))
		.writeBytes(c.initiatorKey)
		.writeBytes(c.acceptorKey)
		.writeVarBytes(c.groupKey ?? Buffer.alloc(0))
		.writeU32(c.lockTime)
		.writeU64(c.shared.serialId)
		.writeBytes(c.shared.prevOut.hash)
		.writeU32(c.shared.prevOut.index)
		.writeU32(c.shared.sequence)
		.writeU64(layout.parentValue);
	if (c.plain) w.writeBytes(c.plain.internalKey);
	else {
		const j = c.joint!;
		w.writeBytes(j.root)
			.writeBytes(j.initiatorKey)
			.writeBytes(j.acceptorKey)
			.writeU8(j.histories.length);
		for (const file of j.histories)
			w.writeBytes(sha256(proof.encodeFile(file)));
	}
	w.writeU8(c.rows.length);
	for (const u of c.rows)
		w.writeBytes(u.assetId).writeU64(u.initiator).writeU64(u.acceptor);
	writeInputsOutputs(w, c.inputs, c.outputs);
	for (const p of packets) w.writeBytes(sha256(p));
	return taggedHash('TaprootAssets/Conversion/Regtest/Layout/v1', w.toBuffer());
}

/**
 * The movements the trade makes, in the engine's order, after the request's
 * snapshot and every check that needs no chain lookup. A description built
 * from them equals the transfer prepareConversionFunding builds.
 */
export function conversionMovements(
	request: ConversionRequest
): ConversionMovement[] {
	return checkLayout(snapshot(request)).movements;
}

/**
 * Prepare a conversion's funding transfer. The plan's digest binds the
 * request, the split by holder included, and every virtual packet. Both
 * peers' plans complete only with both consents of that digest.
 */
export async function prepareConversionFunding(
	source: ConversionRequest,
	verification: DualFundingVerification
): Promise<DualFundingPlan> {
	const c = snapshot(source);
	const layout = checkLayout(c);
	const coins = await verifyConversionCoins(c, layout, verification);
	// The packets place exactly the described movements.
	const allocate: Allocate = (r, row) =>
		r.outputs.map((o) =>
			layout.movements
				.filter(
					(m) => m.assetId.equals(row.assetId) && m.outputSerial === o.serialId
				)
				.reduce((n, m) => n + m.units, 0n)
		);
	const packets = buildPackets(
		layout.view,
		coins,
		allocate,
		c.direction === 'to-bitcoin'
	).map((p) => psbt.encodePacket(p));
	return registerPlan({
		layoutDigest: digestConversion(c, layout, packets),
		request: layout.view,
		coins,
		packets,
		conversion: { direction: c.direction, shared: c.shared }
	});
}

/**
 * Complete a conversion plan with both consents and every witness. To an
 * asset the caller builds the opening's proof bundle from prove(); to bitcoin
 * it hands the engine `proofDigest`, and `proofs` holds the buyer's
 * withdrawal proofs.
 */
export function completeConversionFunding(
	plan: DualFundingPlan,
	acks: DualFundingConsent,
	witnesses: readonly (DualFundingSpend & { signature: Buffer })[]
): CompletedConversion {
	const record = consent(plan, acks);
	const facts = record.conversion ?? fail('not a conversion plan');
	const { tx, fundingIndex, fundingRoot, prove } = assemble(record, witnesses);
	const transaction = proof.decodeTx(proof.encodeTx(tx, false));
	if (facts.direction === 'to-asset')
		return {
			direction: 'to-asset',
			transaction,
			fundingIndex,
			fundingRoot: Buffer.from(fundingRoot!),
			prove
		};
	const proofs = encodeConversionProofs(record.request.attemptId, prove());
	return {
		direction: 'to-bitcoin',
		transaction,
		fundingIndex,
		proofs,
		proofDigest: sha256(proofs),
		prove
	};
}

/**
 * The buyer's withdrawal proofs to bitcoin: u8 1, the attempt, u16 count,
 * then per receipt, by output index and asset id, u32 output index, asset id
 * and the file as var bytes. At most the engine's 4 MiB object limit.
 */
export function encodeConversionProofs(
	attemptId: Buffer,
	receipts: readonly DualFundingReceipt[]
): Buffer {
	const sorted = [...receipts].sort(byReceipt);
	if (!sorted.length || sorted.length > 0xffff)
		fail('invalid conversion proofs');
	const w = new ByteWriter()
		.writeU8(1)
		.writeBytes(expectLength(attemptId, 32, 'attempt'))
		.writeU16(sorted.length);
	for (const [n, r] of sorted.entries()) {
		const tip = proof.fileLastProof(r.provenance);
		if (
			(n > 0 && byReceipt(sorted[n - 1], r) === 0) ||
			tip.inclusionProof.outputIndex !== r.outputIndex ||
			!assetId(tip.asset).equals(r.assetId)
		)
			fail('invalid conversion proofs');
		w.writeU32(r.outputIndex)
			.writeBytes(r.assetId)
			.writeVarBytes(proof.encodeFile(r.provenance));
	}
	const raw = w.toBuffer();
	if (raw.length > MAX_OBJECT_BYTES)
		fail('conversion proofs exceed the object limit');
	return raw;
}

/** The exact inverse of encodeConversionProofs; any other byte is refused. */
export function decodeConversionProofs(raw: Buffer): {
	attemptId: Buffer;
	receipts: DualFundingReceipt[];
} {
	try {
		if (raw.length > MAX_OBJECT_BYTES) throw Error('over the object limit');
		const r = new ByteReader(raw);
		if (r.readU8() !== 1) throw Error('unknown version');
		const attemptId = r.readBytes(32);
		const count = r.readU16();
		if (!count) throw Error('no receipt');
		const receipts: DualFundingReceipt[] = [];
		for (let n = 0; n < count; n++) {
			const outputIndex = r.readU32();
			const id = r.readBytes(32);
			const bytes = r.readVarBytes();
			const provenance = proof.decodeFile(bytes);
			const tip = proof.fileLastProof(provenance);
			if (
				// decodeFile ignores bytes after a file, as Go does from a stream.
				!proof.encodeFile(provenance).equals(bytes) ||
				tip.inclusionProof.outputIndex !== outputIndex ||
				!assetId(tip.asset).equals(id) ||
				(n > 0 && byReceipt(receipts[n - 1], { outputIndex, assetId: id }) >= 0)
			)
				throw Error('receipt out of form');
			receipts.push({ outputIndex, assetId: id, proof: tip, provenance });
		}
		r.end();
		return { attemptId, receipts };
	} catch (cause) {
		throw new TapError(
			FundingErrorCode.InvalidProof,
			'invalid conversion proofs',
			{ cause }
		);
	}
}
