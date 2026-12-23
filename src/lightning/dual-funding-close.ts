/**
 * The cooperative close of a jointly funded asset channel, the wallet host's
 * half of the engine's asset close. The joint asset funding is the only input;
 * each holder's own units and each side's plain bitcoin are the outputs, and
 * no funding output is left. Both peers build the same request from the agreed
 * layout and get the same plan digest, transaction and proofs.
 */
import { assetId, type OutPoint } from '../asset';
import { NUMS_KEY } from '../asset/burn';
import {
	parseCompressedPubKey,
	parseXOnlyPubKey,
	toXOnly
} from '../crypto/keys';
import {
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
	DualFundingOutput,
	DualFundingPlan,
	DualFundingReceipt,
	DualFundingRequest,
	DualFundingSpend,
	DualFundingVerification
} from './dual-funding';
import type { ConversionUnits } from './dual-funding-conversion';
import {
	sameAnchor,
	verifySpliceParent,
	type DualFundingSplice
} from './dual-funding-splice';
import {
	addJointCoins,
	assemble,
	bip86Script,
	buildPackets,
	consent,
	registerPlan,
	roleByte,
	snapshotOutputs,
	writeInputsOutputs,
	type Allocate,
	type Coin,
	type Owner
} from './dual-funding-plan';
import { FundingErrorCode } from './funding-types';

/** One output of a close, in transaction order. */
export type ChannelCloseOutput =
	| {
			role: 'withdrawal';
			owner: 'initiator' | 'acceptor';
			value: bigint;
			internalKey: Buffer;
			scriptKey: Buffer;
			amounts: readonly { assetId: Buffer; amount: bigint }[];
	  }
	| {
			role: 'bitcoin';
			owner: 'initiator' | 'acceptor';
			value: bigint;
			script: Buffer;
	  };
export interface ChannelCloseRequest {
	/** 32: the engine's attempt. */
	attemptId: Buffer;
	/** 32: the engine's layout digest. */
	termsDigest: Buffer;
	/** X-only consent keys, by this close's roles. */
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	groupKey?: Buffer;
	parent: {
		outpoint: OutPoint;
		/** The parent's funding root (32). */
		root: Buffer;
		/**
		 * Its joint asset keys, x-only, by this close's roles, not by the last
		 * splice's: a splice the other side started swaps them, and the VM then
		 * refuses the joint witnesses.
		 */
		initiatorKey: Buffer;
		acceptorKey: Buffer;
		/** One per issuance, each ending at `outpoint`: files the host imported itself. */
		histories: readonly proof.File[];
		/**
		 * Each holder's units, by this close's roles, not by the last splice's,
		 * from the host's own ledger. No proof shows the split, so the core can
		 * only bind it in the plan digest: hosts whose ledgers differ fail at the
		 * consent. A row of no units is refused, so leave it out. Units still in
		 * an HTLC belong in no row, and a parent that has any is refused.
		 */
		units: readonly ConversionUnits[];
	};
	/**
	 * In transaction order, which is never sorted: the engine compares the
	 * transaction with its description by position.
	 */
	outputs: readonly ChannelCloseOutput[];
}
export interface CompletedChannelClose {
	transaction: proof.MsgTx;
	/** 32: every proof of prove() at the placeholder block, equal on both sides. */
	proofDigest: Buffer;
	prove(block?: proof.AnchorBlock): DualFundingReceipt[];
}

/** A request as the snapshot copies and sorts it. */
interface Close {
	attemptId: Buffer;
	termsDigest: Buffer;
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	groupKey?: Buffer;
	/** The parent, as the shared verification reads a splice's old funding. */
	parent: Omit<DualFundingSplice, 'balances'>;
	rows: ConversionUnits[];
	outputs: DualFundingOutput[];
}
interface Layout {
	parent: proof.TxOut;
	/** The request as the shared plan machinery reads it. */
	view: DualFundingRequest & { splice: DualFundingSplice };
}

const SEQUENCE = 0xfffffffd;
const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
const hex = (b: Buffer): string => b.toString('hex');
const isOwner = (v: unknown): v is Owner =>
	v === 'initiator' || v === 'acceptor';
const units = (n: bigint): boolean =>
	typeof n === 'bigint' && n >= 0n && n <= U64_MAX;
const isTaproot = (script: Buffer): boolean =>
	script.length === 34 && script[0] === 0x51 && script[1] === 32;
/** The units of one issuance an output pays out. */
const paid = (o: DualFundingOutput, id: Buffer): bigint =>
	o.role === 'withdrawal'
		? (o.amounts.find((a) => a.assetId.equals(id))?.amount ?? 0n)
		: 0n;

/** Copy peer-controlled data before the first asynchronous verification. */
function snapshot(source: ChannelCloseRequest): Close {
	const { parent } = source;
	if (
		!source.outputs.length ||
		source.outputs.length > 32 ||
		!parent.units.length ||
		parent.units.length > 3 ||
		parent.histories.length !== parent.units.length
	)
		fail('invalid close layout size');
	for (const o of source.outputs)
		if ((o.role !== 'withdrawal' && o.role !== 'bitcoin') || !isOwner(o.owner))
			fail('unknown close output');
	for (const o of source.outputs)
		if (o.role === 'withdrawal' && (!o.amounts.length || o.amounts.length > 3))
			fail('invalid withdrawal allocation');
	return {
		attemptId: Buffer.from(expectLength(source.attemptId, 32, 'attempt')),
		termsDigest: Buffer.from(expectLength(source.termsDigest, 32, 'terms')),
		initiatorKey: parseXOnlyPubKey(source.initiatorKey),
		acceptorKey: parseXOnlyPubKey(source.acceptorKey),
		groupKey: source.groupKey && parseCompressedPubKey(source.groupKey),
		parent: {
			oldOutpoint: {
				hash: Buffer.from(
					expectLength(parent.outpoint.hash, 32, 'parent txid')
				),
				index: parent.outpoint.index
			},
			oldFundingRoot: Buffer.from(expectLength(parent.root, 32, 'parent root')),
			initiatorKey: parseXOnlyPubKey(parent.initiatorKey),
			acceptorKey: parseXOnlyPubKey(parent.acceptorKey),
			// No size limit: the files are the host's own, not the peer's, and a
			// limit would leave a channel with long histories only a force close.
			histories: parent.histories
				.map((f) => proof.decodeFile(proof.encodeFile(f)))
				.sort((a, b) =>
					Buffer.compare(
						assetId(proof.fileLastProof(a).asset),
						assetId(proof.fileLastProof(b).asset)
					)
				)
		},
		rows: parent.units
			.map((u) => ({
				assetId: Buffer.from(expectLength(u.assetId, 32, 'issuance')),
				initiator: u.initiator,
				acceptor: u.acceptor
			}))
			.sort((a, b) => Buffer.compare(a.assetId, b.assetId)),
		// The serial is the output's index, so the caller's order stays.
		outputs: snapshotOutputs(
			source.outputs.map((o, n): DualFundingOutput =>
				o.role === 'bitcoin'
					? {
							role: o.role,
							owner: o.owner,
							serialId: BigInt(n),
							value: o.value,
							script: o.script
						}
					: {
							role: o.role,
							owner: o.owner,
							serialId: BigInt(n),
							value: o.value,
							internalKey: o.internalKey,
							scriptKey: o.scriptKey,
							amounts: o.amounts
						}
			),
			(raw) => raw,
			() => true
		)
	};
}

/** Every check that needs no chain lookup. */
function checkLayout(c: Close): Layout {
	const { oldOutpoint: outpoint, histories } = c.parent;
	const tips = histories.map((f) => proof.fileLastProof(f));
	// An index that is not a u32 names no output either.
	const parent = tips[0].anchorTx.txOut[outpoint.index];
	if (
		!parent ||
		tips.some((tip) => !sameAnchor(proof.proofOutPoint(tip), outpoint))
	)
		fail('invalid close parent');
	if (c.outputs.some((o) => typeof o.value !== 'bigint' || o.value <= 0n))
		fail('invalid close output value');
	const plain = c.outputs.flatMap((o) => (o.role === 'bitcoin' ? [o] : []));
	if (plain.some((o) => !o.script.length)) fail('invalid close script');
	if (new Set(plain.map((o) => o.owner)).size !== plain.length)
		fail('repeated close bitcoin output');
	const sats = c.outputs.reduce((n, o) => n + o.value, 0n);
	if (sats > parent.value) fail('close outputs exceed the parent funding');
	const ids = new Set<string>();
	for (const u of c.rows) {
		if (
			!units(u.initiator) ||
			!units(u.acceptor) ||
			u.initiator + u.acceptor < 1n ||
			u.initiator + u.acceptor > U64_MAX ||
			ids.has(hex(u.assetId))
		)
			fail('invalid close units');
		ids.add(hex(u.assetId));
	}
	if (ids.size > 1 && !c.groupKey)
		fail('multiple funding issuances require an authenticated group');
	const keys = [c.initiatorKey, c.acceptorKey];
	if (
		keys[0].equals(keys[1]) ||
		[c.parent.initiatorKey, c.parent.acceptorKey].some((k) =>
			keys.some((key) => key.equals(k))
		)
	)
		fail('close requires distinct consent keys');
	checkWithdrawals(c, ids);
	return {
		parent,
		view: {
			chainParamsHrp: 'taprt',
			attemptId: c.attemptId,
			termsDigest: c.termsDigest,
			initiatorKey: c.initiatorKey,
			acceptorKey: c.acceptorKey,
			groupKey: c.groupKey,
			version: 2,
			lockTime: 0,
			stxo: true,
			spender: true,
			balances: c.rows,
			inputs: [],
			outputs: c.outputs,
			// The parent is a splice's: its joint shares, witness and verification
			// are the splice's. Units still in an HTLC make a history's amount
			// differ from its row, so such a parent is refused.
			splice: {
				...c.parent,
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
 * Each owner's withdrawals pay exactly its own row, issuance by issuance. The
 * script keys come from the peer's proposal, so a repeated one, which the
 * commitment would refuse only at completion, is refused here, before anyone
 * signs. The NUMS key is refused with it, before the chain lookup.
 */
function checkWithdrawals(c: Close, ids: ReadonlySet<string>): void {
	const withdrawals = c.outputs.flatMap((o) =>
		o.role === 'withdrawal' ? [o] : []
	);
	if (withdrawals.some((o) => toXOnly(o.scriptKey).equals(toXOnly(NUMS_KEY))))
		fail('invalid close script key');
	const placed = new Set<string>();
	for (const o of withdrawals)
		for (const a of o.amounts) {
			const key = hex(a.assetId) + ':' + hex(toXOnly(o.scriptKey));
			if (placed.has(key)) fail('repeated close script key');
			placed.add(key);
		}
	if (
		withdrawals.some((o) => o.amounts.some((a) => !ids.has(hex(a.assetId)))) ||
		c.rows.some((u) =>
			(['initiator', 'acceptor'] as const).some(
				(owner) =>
					withdrawals
						.filter((o) => o.owner === owner)
						.reduce((n, o) => n + paid(o, u.assetId), 0n) !== u[owner]
			)
		)
	)
		fail("close withdrawals differ from the holders' units");
}

function digestClose(c: Close, value: bigint, packets: Buffer[]): Buffer {
	const p = c.parent;
	const w = new ByteWriter()
		.writeBytes(c.termsDigest)
		.writeBytes(c.attemptId)
		.writeBytes(c.initiatorKey)
		.writeBytes(c.acceptorKey)
		.writeVarBytes(c.groupKey ?? Buffer.alloc(0))
		.writeBytes(p.oldOutpoint.hash)
		.writeU32(p.oldOutpoint.index)
		.writeU64(value)
		.writeBytes(p.oldFundingRoot)
		.writeBytes(p.initiatorKey)
		.writeBytes(p.acceptorKey)
		.writeU8(p.histories.length);
	for (const file of p.histories) w.writeBytes(sha256(proof.encodeFile(file)));
	w.writeU8(c.rows.length);
	for (const u of c.rows)
		w.writeBytes(u.assetId).writeU64(u.initiator).writeU64(u.acceptor);
	writeInputsOutputs(w, [], c.outputs);
	// An opening binds a bitcoin output's owner by its serial's parity. A
	// close's serial is an index, so every owner is written here.
	for (const o of c.outputs)
		if (o.role !== 'funding') w.writeU8(roleByte(o.owner));
	for (const packet of packets) w.writeBytes(sha256(packet));
	return taggedHash(
		'TaprootAssets/ChannelClose/Regtest/Layout/v1',
		w.toBuffer()
	);
}

/**
 * Prepare a channel's cooperative close. The plan's digest binds the request,
 * the split by holder and the output order included, and every virtual packet.
 * Both peers' plans complete only with both consents of that digest, which
 * authorizeDualFunding takes as it does an opening's.
 */
export async function prepareChannelClose(
	request: ChannelCloseRequest,
	verification: DualFundingVerification
): Promise<DualFundingPlan> {
	const c = snapshot(request);
	const { parent, view } = checkLayout(c);
	const { oldOutpoint: outpoint, histories } = c.parent;
	if (
		!(await verification.isAnchorUnspent(
			{ hash: Buffer.from(outpoint.hash), index: outpoint.index },
			Buffer.from(parent.pkScript)
		))
	)
		fail('funding input is spent or missing');
	await verifySpliceParent(view, view.splice, verification);
	const coins = new Map<string, Coin>();
	addJointCoins(coins, histories);
	// The layout check proved each owner's withdrawals equal its row.
	const allocate: Allocate = (r, row) =>
		r.outputs.map((o) => paid(o, row.assetId));
	const packets = buildPackets(view, coins, allocate).map((p) =>
		psbt.encodePacket(p)
	);
	return registerPlan({
		layoutDigest: digestClose(c, parent.value, packets),
		request: view,
		coins,
		packets,
		close: { shared: { serialId: 0n, prevOut: outpoint, sequence: SEQUENCE } }
	});
}

/**
 * The outputs with each P2TR script's internal key, which the proofs need to
 * show that output holds no asset. No other script needs one.
 */
function openPlainOutputs(
	outputs: readonly DualFundingOutput[],
	plainKeys: { initiator?: Buffer; acceptor?: Buffer }
): DualFundingOutput[] {
	const opened = new Set<Owner>();
	const result = outputs.map((o): DualFundingOutput => {
		if (o.role !== 'bitcoin' || !isTaproot(o.script)) return o;
		const key =
			plainKeys[o.owner] && parseCompressedPubKey(plainKeys[o.owner]!);
		if (!key || !bip86Script(key).equals(o.script))
			return fail('close script lacks its BIP 86 internal key');
		opened.add(o.owner);
		// Even parity, so both hosts write the same proof bytes.
		return {
			...o,
			bip86InternalKey: Buffer.concat([Buffer.from([2]), toXOnly(key)])
		};
	});
	for (const owner of ['initiator', 'acceptor'] as const)
		if (plainKeys[owner] && !opened.has(owner))
			fail('close key without a Taproot output');
	return result;
}

/**
 * Complete a close plan with both consents and every joint share. `plainKeys`
 * holds the internal key (33 bytes) of each side's P2TR bitcoin output. A key
 * comes only here because a `shutdown` fixes the script without it, and the
 * other host learns it with the authorization, after both consents. A
 * completion refused for a key leaves the plan as it was, to try again.
 */
export function completeChannelClose(
	plan: DualFundingPlan,
	acks: DualFundingConsent,
	witnesses: readonly (DualFundingSpend & { signature: Buffer })[],
	plainKeys: { initiator?: Buffer; acceptor?: Buffer }
): CompletedChannelClose {
	const record = consent(plan, acks);
	if (!record.close) fail('not a channel close plan');
	const request = {
		...record.request,
		outputs: openPlainOutputs(record.request.outputs, plainKeys)
	};
	const { tx, prove } = assemble({ ...record, request }, witnesses);
	return {
		transaction: proof.decodeTx(proof.encodeTx(tx, false)),
		proofDigest: digestProofs(request.attemptId, prove()),
		prove
	};
}

/**
 * Hashes each file instead of carrying it, so it has no size limit: a close
 * can hold each history twice, once per holder.
 */
function digestProofs(
	attemptId: Buffer,
	receipts: readonly DualFundingReceipt[]
): Buffer {
	const w = new ByteWriter().writeBytes(attemptId).writeU16(receipts.length);
	for (const r of [...receipts].sort(
		(a, b) =>
			a.outputIndex - b.outputIndex || Buffer.compare(a.assetId, b.assetId)
	))
		w.writeU32(r.outputIndex)
			.writeBytes(r.assetId)
			.writeBytes(sha256(proof.encodeFile(r.provenance)));
	return taggedHash(
		'TaprootAssets/ChannelClose/Regtest/Proofs/v1',
		w.toBuffer()
	);
}
