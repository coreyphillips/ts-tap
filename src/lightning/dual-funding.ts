import type { OutPoint } from '../asset';
import { parseCompressedPubKey } from '../crypto/keys';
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
import { FundingErrorCode, type FundingVerification } from './funding-types';
import {
	checkSpliceBalances,
	sameAnchor,
	snapshotSplice,
	writeSplice,
	type DualFundingSplice
} from './dual-funding-splice';
import {
	assemble,
	buildPackets,
	checkPlainScript,
	consent,
	MAX_MONEY,
	MAX_OBJECT_BYTES,
	outpointOf,
	registerPlan,
	roleByte,
	snapshotInputs,
	snapshotOutputs,
	spendsFor,
	verifyCoins,
	writeInputsOutputs,
	type Owner
} from './dual-funding-plan';
export type { DualFundingSplice, SpliceBalance } from './dual-funding-splice';

export interface DualFundingInput {
	owner: Owner;
	serialId: bigint;
	prevTx: proof.MsgTx;
	outputIndex: number;
	sequence: number;
	assets?: readonly { ownership: proof.Proof; provenance: proof.File }[];
	bip86InternalKey?: Buffer;
}
export type DualFundingOutput = { serialId: bigint; value: bigint } & (
	| { role: 'funding'; internalKey: Buffer }
	| {
			role: 'asset-change';
			owner: Owner;
			internalKey: Buffer;
			scriptKey: Buffer;
	  }
	| { role: 'bitcoin'; owner: Owner; script: Buffer; bip86InternalKey?: Buffer }
	| {
			role: 'withdrawal';
			owner: Owner;
			internalKey: Buffer;
			scriptKey: Buffer;
			amounts: readonly { assetId: Buffer; amount: bigint }[];
	  }
);
export interface DualFundingRequest {
	chainParamsHrp: 'taprt';
	attemptId: Buffer;
	/** Digest of the exact opening, acceptance and Bitcoin layout agreed by the peers. */
	termsDigest: Buffer;
	initiatorKey: Buffer;
	acceptorKey: Buffer;
	groupKey?: Buffer;
	version: 2;
	lockTime: number;
	stxo: boolean;
	spender: boolean;
	balances: readonly { assetId: Buffer; initiator: bigint; acceptor: bigint }[];
	inputs: readonly DualFundingInput[];
	outputs: readonly DualFundingOutput[];
	splice?: DualFundingSplice;
}
export interface DualFundingVerification extends FundingVerification {
	isAnchorUnspent(outpoint: OutPoint, script: Buffer): Promise<boolean>;
}
export interface DualFundingSpend {
	owner: Owner;
	assetId: Buffer;
	outpoint: OutPoint;
	scriptKey: Buffer;
	sigHash: Buffer;
}
export interface DualFundingConsent {
	initiator: Buffer;
	acceptor: Buffer;
}
export interface DualFundingPlan {
	readonly layoutDigest: Buffer;
}
export interface DualFundingReceipt {
	outputIndex: number;
	assetId: Buffer;
	proof: proof.Proof;
	provenance: proof.File;
}
export interface CompletedDualFunding {
	transaction: proof.MsgTx;
	fundingRoot: Buffer;
	finalDigest: Buffer;
	prove(block?: proof.AnchorBlock): DualFundingReceipt[];
}
const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
const hex = (b: Buffer): string => b.toString('hex');

/** Copy peer-controlled data before the first asynchronous verification. */
function snapshot(source: DualFundingRequest): DualFundingRequest {
	if (
		source.chainParamsHrp !== 'taprt' ||
		source.version !== 2 ||
		typeof source.stxo !== 'boolean' ||
		typeof source.spender !== 'boolean' ||
		(source.spender && !source.stxo)
	)
		fail('unsupported dual funding terms');
	if (
		!source.inputs.length ||
		source.inputs.length > 252 ||
		!source.outputs.length ||
		source.outputs.length > 252 ||
		!source.balances.length ||
		source.balances.length > 3
	)
		fail('invalid dual funding layout size');
	let bytes = 0;
	const bounded = (raw: Buffer): Buffer => {
		bytes += raw.length;
		if (bytes > MAX_OBJECT_BYTES)
			fail('funding proofs and transaction data exceed the object limit');
		return raw;
	};
	const balances = source.balances
		.map((b) => ({
			assetId: Buffer.from(expectLength(b.assetId, 32, 'issuance')),
			initiator: b.initiator,
			acceptor: b.acceptor
		}))
		.sort((a, b) => Buffer.compare(a.assetId, b.assetId));
	const splice =
		source.splice === undefined
			? undefined
			: snapshotSplice(source.splice, bounded);
	const inputs = snapshotInputs(source.inputs, bounded);
	const outputs = snapshotOutputs(
		source.outputs,
		bounded,
		splice &&
			((id): boolean => splice.balances.some((b) => b.assetId.equals(id)))
	);
	return {
		...source,
		balances,
		inputs,
		outputs,
		splice,
		attemptId: Buffer.from(expectLength(source.attemptId, 32, 'attempt')),
		termsDigest: Buffer.from(expectLength(source.termsDigest, 32, 'terms')),
		initiatorKey: Buffer.from(source.initiatorKey),
		acceptorKey: Buffer.from(source.acceptorKey),
		groupKey: source.groupKey && parseCompressedPubKey(source.groupKey)
	};
}

function checkLayout(r: DualFundingRequest): void {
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
	const spent = new Set<string>();
	let inputSats = 0n,
		outputSats = 0n;
	const owners = new Set<Owner>();
	let jointInput = false;
	for (const i of r.inputs) {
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
		if (r.splice && sameAnchor(outpointOf(i), r.splice.oldOutpoint)) {
			if (i.owner !== 'initiator' || i.assets?.length || i.bip86InternalKey)
				fail('invalid shared splice input');
			jointInput = true;
		} else if (i.assets?.length) {
			if (
				i.bip86InternalKey ||
				prev.pkScript.length !== 34 ||
				prev.pkScript[0] !== 0x51 ||
				prev.pkScript[1] !== 32
			)
				fail('asset input has an invalid anchor');
		} else checkPlainScript(prev.pkScript, i.bip86InternalKey);
		spent.add(key);
		owners.add(i.owner);
		inputSats += prev.value;
	}
	if (r.splice) {
		if (!jointInput) fail('missing shared splice input');
		checkSpliceBalances(r, r.splice);
	} else if (owners.size !== 2)
		fail('the opening needs inputs from both peers');
	const roles = new Set<string>();
	for (const o of r.outputs) {
		checkSerial(o.serialId, o.role === 'funding' ? 'initiator' : o.owner);
		if (typeof o.value !== 'bigint' || o.value <= 0n)
			fail('invalid funding output value');
		outputSats += o.value;
		if (o.role === 'bitcoin') {
			checkPlainScript(o.script, o.bip86InternalKey);
			continue;
		}
		if (o.role === 'withdrawal') continue;
		const key = o.role === 'funding' ? 'funding' : o.owner;
		if (roles.has(key)) fail('duplicate funding or asset change output');
		roles.add(key);
	}
	if (!roles.has('funding') || inputSats > MAX_MONEY || outputSats > inputSats)
		fail('invalid Bitcoin funding totals');
	const ids = new Set<string>();
	for (const b of r.balances) {
		if (
			typeof b.initiator !== 'bigint' ||
			typeof b.acceptor !== 'bigint' ||
			b.initiator < 0n ||
			b.acceptor < 0n ||
			(!r.splice && b.initiator + b.acceptor <= 0n) ||
			b.initiator + b.acceptor > U64_MAX ||
			ids.has(hex(b.assetId))
		)
			fail('invalid funding allocation');
		ids.add(hex(b.assetId));
	}
	if (ids.size > 1 && !r.groupKey)
		fail('multiple funding issuances require an authenticated group');
}

function digestLayout(r: DualFundingRequest, packets: Buffer[]): Buffer {
	const w = new ByteWriter()
		.writeBytes(r.termsDigest)
		.writeBytes(r.attemptId)
		.writeBytes(r.initiatorKey)
		.writeBytes(r.acceptorKey)
		.writeVarBytes(r.groupKey ?? Buffer.alloc(0))
		.writeU8(Number(r.stxo))
		.writeU8(Number(r.spender))
		.writeU32(r.lockTime)
		.writeU8(r.balances.length);
	for (const b of r.balances)
		w.writeBytes(b.assetId).writeU64(b.initiator).writeU64(b.acceptor);
	writeInputsOutputs(w, r.inputs, r.outputs);
	if (r.splice) writeSplice(w, r.splice);
	for (const p of packets) w.writeBytes(sha256(p));
	return taggedHash(
		r.splice
			? 'TaprootAssets/Splice/Regtest/Layout/v1'
			: 'TaprootAssets/DualFunding/Regtest/Layout/v1',
		w.toBuffer()
	);
}

export async function prepareDualFunding(
	source: DualFundingRequest,
	verification: DualFundingVerification
): Promise<DualFundingPlan> {
	const request = snapshot(source);
	checkLayout(request);
	const coins = await verifyCoins(request, verification);
	const packets = buildPackets(request, coins).map((p) => psbt.encodePacket(p));
	const layoutDigest = digestLayout(request, packets);
	return registerPlan({ request, coins, packets, layoutDigest });
}

export function authorizeDualFunding(
	plan: DualFundingPlan,
	acks: DualFundingConsent
): DualFundingSpend[] {
	const record = consent(plan, acks);
	return record.packets.flatMap((p) =>
		spendsFor(record, psbt.decodePacket(p)).flat()
	);
}

export function completeDualFunding(
	plan: DualFundingPlan,
	acks: DualFundingConsent,
	witnesses: readonly (DualFundingSpend & { signature: Buffer })[]
): CompletedDualFunding {
	const record = consent(plan, acks);
	if (record.conversion)
		fail('a conversion plan completes through completeConversionFunding');
	if (record.close)
		fail('a channel close plan completes through completeChannelClose');
	const { tx, packets, fundingRoot, prove } = assemble(record, witnesses);
	const finalDigest = taggedHash(
		record.request.splice
			? 'TaprootAssets/Splice/Regtest/Final/v1'
			: 'TaprootAssets/DualFunding/Regtest/Final/v1',
		record.layoutDigest,
		proof.txid(tx),
		fundingRoot!,
		...packets.map((p) => sha256(psbt.encodePacket(p))),
		...prove().map((receipt) => sha256(proof.encodeFile(receipt.provenance)))
	);
	return {
		transaction: proof.decodeTx(proof.encodeTx(tx, false)),
		fundingRoot: Buffer.from(fundingRoot!),
		finalDigest,
		prove
	};
}
