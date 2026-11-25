import { assetId, AssetType, type OutPoint } from '../asset';
import { TapscriptPreimageType } from '../commitment/tapscript';
import { ecc, parseCompressedPubKey } from '../crypto/keys';
import {
	ByteWriter,
	expectLength,
	sha256,
	taggedHash,
	U64_MAX
} from '../encoding';
import { TapError } from '../errors';
import * as proof from '../proof';
import {
	jointFundingScript,
	jointFundingWitness
} from '../tapchannel/joint-funding';
import { setPacketWitnesses } from '../tapchannel/commitment';
import { virtualSigningRequest } from '../tapchannel/signing';
import * as psbt from '../tappsbt';
import * as send from '../tapsend';
import { inputSetKey } from '../tapscript/tx';
import { fundingInputKey, verifyFundingInput } from './funding-verify';
import { FundingErrorCode, type FundingVerification } from './funding-types';
import {
	checkSpliceBalances,
	sameAnchor,
	snapshotSplice,
	verifySpliceParent,
	writeSplice,
	type DualFundingSplice
} from './dual-funding-splice';
export type { DualFundingSplice, SpliceBalance } from './dual-funding-splice';

type Owner = 'initiator' | 'acceptor';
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
interface Coin {
	owner: Owner | 'joint';
	proof: proof.Proof;
	history: proof.File;
}
interface Prepared {
	layoutDigest: Buffer;
	request: DualFundingRequest;
	packets: Buffer[];
	coins: Map<string, Coin>;
}
const plans = new WeakMap<DualFundingPlan, Prepared>();
const MAX_OBJECT_BYTES = 4 * 1024 * 1024;
const MAX_MONEY = 21000000n * 100000000n;
const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
const compareSerial = (
	a: { serialId: bigint },
	b: { serialId: bigint }
): number => (a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0);
const hex = (b: Buffer): string => b.toString('hex');
const outpointOf = (input: DualFundingInput): OutPoint => ({
	hash: proof.txid(input.prevTx),
	index: input.outputIndex
});
const evenKey = (b: Buffer): Buffer =>
	Buffer.concat([Buffer.from([2]), parseCompressedPubKey(b).subarray(1)]);
const roleByte = (owner: Owner): number =>
	owner === 'initiator'
		? 0
		: owner === 'acceptor'
			? 1
			: fail('unknown funding participant');
function checkPlainScript(script: Buffer, bip86?: Buffer): void {
	if (script.length === 34 && script[0] === 0x51 && script[1] === 32) {
		if (
			!bip86 ||
			!proof
				.taprootOutputKey(parseCompressedPubKey(bip86), Buffer.alloc(0))
				.subarray(1)
				.equals(script.subarray(2))
		)
			fail('Taproot fee output lacks a complete Bitcoin-only opening');
	} else if (
		bip86 ||
		script[0] !== 0 ||
		!(
			(script.length === 22 && script[1] === 20) ||
			(script.length === 34 && script[1] === 32)
		)
	)
		fail('unsupported Bitcoin-only funding script');
}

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
	const inputs = source.inputs
		.map((i) => {
			if ((i.assets?.length ?? 0) > 3)
				fail('too many issuances on a funding input');
			return {
				...i,
				prevTx: proof.decodeTx(bounded(proof.encodeTx(i.prevTx, false))),
				bip86InternalKey:
					i.bip86InternalKey && parseCompressedPubKey(i.bip86InternalKey),
				assets: (i.assets ?? [])
					.map((entry) => ({
						ownership: proof.decodeProof(
							bounded(proof.encodeProof(entry.ownership))
						),
						provenance: proof.decodeFile(
							bounded(proof.encodeFile(entry.provenance))
						)
					}))
					.sort((a, b) =>
						fundingInputKey(a.ownership).localeCompare(
							fundingInputKey(b.ownership)
						)
					)
			};
		})
		.sort(compareSerial);
	const outputs = source.outputs
		.map((o) => {
			switch (o.role) {
				case 'bitcoin':
					return {
						...o,
						script: bounded(Buffer.from(o.script)),
						bip86InternalKey:
							o.bip86InternalKey && parseCompressedPubKey(o.bip86InternalKey)
					};
				case 'asset-change':
					return {
						...o,
						internalKey: parseCompressedPubKey(o.internalKey),
						scriptKey: evenKey(o.scriptKey)
					};
				case 'withdrawal': {
					if (!splice || !o.amounts.length || o.amounts.length > 3)
						return fail('invalid splice withdrawal');
					const amounts = o.amounts
						.map((a) => {
							if (
								typeof a.amount !== 'bigint' ||
								a.amount <= 0n ||
								a.amount > U64_MAX ||
								!splice.balances.some((b) => b.assetId.equals(a.assetId))
							)
								fail('invalid withdrawal allocation');
							return {
								assetId: Buffer.from(
									expectLength(a.assetId, 32, 'withdrawn issuance')
								),
								amount: a.amount
							};
						})
						.sort((a, b) => Buffer.compare(a.assetId, b.assetId));
					if (
						amounts.some(
							(a, i) => i > 0 && a.assetId.equals(amounts[i - 1].assetId)
						)
					)
						fail('duplicate withdrawal allocation');
					return {
						...o,
						internalKey: parseCompressedPubKey(o.internalKey),
						scriptKey: evenKey(o.scriptKey),
						amounts
					};
				}
				case 'funding':
					return { ...o, internalKey: parseCompressedPubKey(o.internalKey) };
				default:
					return fail('unknown funding output');
			}
		})
		.sort(compareSerial);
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

async function verifyCoins(
	r: DualFundingRequest,
	verification: DualFundingVerification
): Promise<Map<string, Coin>> {
	const coins = new Map<string, Coin>();
	let groups = Array.from(verification.groupProofs ?? []);
	for (const i of r.inputs) {
		const prev = outpointOf(i);
		if (
			!(await verification.isAnchorUnspent(
				prev,
				i.prevTx.txOut[prev.index].pkScript
			))
		)
			fail('funding input is spent or missing');
		if (r.splice && sameAnchor(prev, r.splice.oldOutpoint)) {
			await verifySpliceParent(r, r.splice, verification);
			for (const history of r.splice.histories) {
				const tip = proof.fileLastProof(history);
				coins.set(fundingInputKey(tip), {
					owner: 'joint',
					proof: tip,
					history
				});
			}
			continue;
		}
		for (const entry of i.assets ?? []) {
			const op = proof.proofOutPoint(entry.ownership);
			// A branch hash does not reveal what its two subtrees commit to.
			const sibling =
				entry.ownership.inclusionProof.commitmentProof?.tapSiblingPreimage;
			if (sibling && sibling.type !== TapscriptPreimageType.Leaf)
				fail('funding input has an unopened tapscript subtree');
			const id = fundingInputKey(entry.ownership),
				a = entry.ownership.asset;
			if (
				op.index !== prev.index ||
				!op.hash.equals(prev.hash) ||
				coins.has(id) ||
				a.genesis.type !== AssetType.Normal ||
				!(r.splice?.balances ?? r.balances).some((b) =>
					b.assetId.equals(assetId(a))
				) ||
				(r.groupKey
					? !a.groupKey?.groupPubKey.equals(r.groupKey)
					: !!a.groupKey)
			)
				fail('funding input has an unexpected issuance, anchor or group');
			const verified = await verifyFundingInput(
				entry.ownership,
				verification,
				entry.provenance,
				groups
			);
			groups = verified.groupProofs;
			coins.set(id, {
				owner: i.owner,
				proof: proof.fileLastProof(verified.provenance),
				history: verified.provenance
			});
		}
	}
	return coins;
}

function buildPackets(
	r: DualFundingRequest,
	coins: Map<string, Coin>
): psbt.VPacket[] {
	const joint = jointFundingScript(r.initiatorKey, r.acceptorKey);
	const used = new Set<number>();
	const packets = (r.splice?.balances ?? r.balances).map((b) => {
		const inputs = [...coins.values()].filter((c) =>
			assetId(c.proof.asset).equals(b.assetId)
		);
		const external = { initiator: 0n, acceptor: 0n };
		for (const c of inputs) {
			if (c.owner !== 'joint') external[c.owner] += c.proof.asset.amount;
		}
		const change = {
			initiator: external.initiator - b.initiator,
			acceptor: external.acceptor - b.acceptor
		};
		let funded = b.initiator + b.acceptor;
		const withdrawals = r.outputs.map((o) =>
			o.role === 'withdrawal'
				? (o.amounts.find((a) => a.assetId.equals(b.assetId))?.amount ?? 0n)
				: 0n
		);
		const old = r.splice?.balances.find((row) => row.assetId.equals(b.assetId));
		if (old) {
			funded += old.encumbered + old.initiatorDelta + old.acceptorDelta;
			for (const owner of ['initiator', 'acceptor'] as const) {
				const withdrawn = r.outputs.reduce(
					(sum, o, i) =>
						sum +
						(o.role === 'withdrawal' && o.owner === owner
							? withdrawals[i]
							: 0n),
					0n
				);
				const approved =
					owner === 'initiator' ? old.initiatorDelta : old.acceptorDelta;
				change[owner] = external[owner] - withdrawn - approved;
				if (withdrawn > old[owner] || change[owner] > external[owner])
					fail('splice withdrawal or change exceeds the owner balance');
			}
		}
		if (change.initiator < 0n || change.acceptor < 0n)
			fail('contribution exceeds owner inputs for this issuance');
		const allocations: send.Allocation[] = [];
		for (const [n, o] of r.outputs.entries()) {
			if (o.role === 'bitcoin') continue;
			const amount =
				o.role === 'funding'
					? funded
					: o.role === 'withdrawal'
						? withdrawals[n]
						: change[o.owner];
			if (!amount) continue;
			allocations.push({
				type: send.AllocationType.ToLocal,
				amount,
				outputIndex: n,
				internalKey: o.internalKey,
				btcAmount: o.value,
				assetVersion: 1,
				genScriptKey: send.staticScriptKeyGen({
					pubKey: o.role === 'funding' ? joint.scriptKey : o.scriptKey
				})
			});
			used.add(n);
		}
		if (
			allocations.reduce((sum, a) => sum + a.amount, 0n) !==
			inputs.reduce((sum, c) => sum + c.proof.asset.amount, 0n)
		)
			fail('funding outputs omit an asset change or withdrawal');
		const [p] = send.distributeCoins(
			inputs.map((c) => c.proof),
			allocations,
			r.chainParamsHrp,
			true,
			psbt.VPacketVersion.V1
		);
		send.prepareOutputAssets(p);
		return p;
	});
	if (r.outputs.some((o, i) => o.role !== 'bitcoin' && !used.has(i)))
		fail('unused asset change output');
	send.validateAnchorInputs(send.prepareAnchoringTemplate(packets), packets);
	return packets;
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
	w.writeU16(r.inputs.length);
	for (const i of r.inputs) {
		w.writeU64(i.serialId)
			.writeBytes(proof.txid(i.prevTx))
			.writeU32(i.outputIndex)
			.writeU32(i.sequence)
			.writeVarBytes(i.bip86InternalKey ?? Buffer.alloc(0))
			.writeU8(i.assets?.length ?? 0);
		for (const a of i.assets ?? [])
			w.writeBytes(sha256(proof.encodeProof(a.ownership))).writeBytes(
				sha256(proof.encodeFile(a.provenance))
			);
	}
	w.writeU16(r.outputs.length);
	for (const o of r.outputs) {
		w.writeU64(o.serialId).writeU64(o.value);
		switch (o.role) {
			case 'funding':
				w.writeU8(0).writeBytes(o.internalKey);
				break;
			case 'asset-change':
				w.writeU8(1).writeBytes(o.internalKey).writeBytes(o.scriptKey);
				break;
			case 'bitcoin':
				w.writeU8(2)
					.writeVarBytes(o.script)
					.writeVarBytes(o.bip86InternalKey ?? Buffer.alloc(0));
				break;
			case 'withdrawal':
				w.writeU8(3)
					.writeU8(roleByte(o.owner))
					.writeBytes(o.internalKey)
					.writeBytes(o.scriptKey)
					.writeU8(o.amounts.length);
				for (const a of o.amounts) w.writeBytes(a.assetId).writeU64(a.amount);
				break;
		}
	}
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
	const handle = {
		get layoutDigest(): Buffer {
			return Buffer.from(layoutDigest);
		}
	};
	plans.set(handle, { request, coins, packets, layoutDigest });
	return handle;
}

function consent(plan: DualFundingPlan, acks: DualFundingConsent): Prepared {
	const record = plans.get(plan) ?? fail('unknown dual funding plan');
	for (const owner of ['initiator', 'acceptor'] as const) {
		const key =
			owner === 'initiator'
				? record.request.initiatorKey
				: record.request.acceptorKey;
		if (
			!Buffer.isBuffer(acks[owner]) ||
			acks[owner].length !== 64 ||
			!ecc.verifySchnorr(record.layoutDigest, key, acks[owner])
		)
			fail('missing or invalid layout consent');
	}
	return record;
}
function spendsFor(
	record: Prepared,
	packet: psbt.VPacket
): DualFundingSpend[][] {
	return packet.inputs.map((input, i) => {
		const coin =
			record.coins.get(inputSetKey(input.prevId)) ??
			fail('unverified asset input');
		const splice = record.request.splice;
		const leafScript =
			coin.owner === 'joint' && splice
				? jointFundingScript(splice.initiatorKey, splice.acceptorKey).leafScript
				: undefined;
		const signing = virtualSigningRequest(
			packet,
			i,
			input.prevId.scriptKey,
			0,
			leafScript
		);
		const owners: Owner[] =
			coin.owner === 'joint' ? ['initiator', 'acceptor'] : [coin.owner];
		return owners.map((owner) => ({
			owner,
			assetId: signing.assetId,
			outpoint: input.prevId.outPoint,
			scriptKey: input.prevId.scriptKey,
			sigHash: signing.sigHash
		}));
	});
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
	const record = consent(plan, acks),
		r = record.request;
	const packets = record.packets.map((p) => psbt.decodePacket(p));
	if (
		witnesses.length !==
		record.coins.size + (r.splice?.histories.length ?? 0)
	)
		fail('incorrect number of asset input witnesses');
	const keyOf = (s: DualFundingSpend): string =>
		s.owner +
		'/' +
		inputSetKey({
			id: s.assetId,
			outPoint: s.outpoint,
			scriptKey: s.scriptKey
		});
	const byInput = new Map(witnesses.map((s) => [keyOf(s), s]));
	for (const packet of packets) {
		const stacks = spendsFor(record, packet).map((shares) => {
			const signatures = shares.map((s) => {
				const w = byInput.get(keyOf(s));
				if (
					!w ||
					w.owner !== s.owner ||
					!w.sigHash.equals(s.sigHash) ||
					w.signature.length !== 64
				)
					return fail('invalid asset input witness');
				return Buffer.from(w.signature);
			});
			if (r.splice && shares.length === 2)
				return jointFundingWitness(
					r.splice.initiatorKey,
					signatures[0],
					r.splice.acceptorKey,
					signatures[1]
				);
			return signatures;
		});
		setPacketWitnesses(packet, stacks);
	}
	const commitments = send.createOutputCommitments(packets, {
		noSTXOProofs: !r.stxo,
		spenderLeaves: r.spender
	});
	send.validateSplitRootLocators(packets);
	const template = send.prepareAnchoringTemplate(packets);
	for (const p of packets)
		send.updateTaprootOutputKeys(template, p, commitments);
	const tx: proof.MsgTx = {
		version: r.version,
		lockTime: r.lockTime,
		txIn: r.inputs.map((i) => ({
			prevOut: outpointOf(i),
			sequence: i.sequence,
			signatureScript: Buffer.alloc(0),
			witness: []
		})),
		txOut: r.outputs.map((o, i) => ({
			value: o.value,
			pkScript:
				o.role === 'bitcoin'
					? Buffer.from(o.script)
					: template.tx.txOut[i].pkScript
		}))
	};
	for (const [i, o] of r.outputs.entries())
		if (o.role === 'bitcoin' && o.bip86InternalKey)
			template.outputs[i] = {
				internalKey: o.bip86InternalKey,
				bip32Derivation: [],
				trBip32Derivation: []
			};
	template.tx = tx;
	send.validateAnchorOutputs(template, packets);
	const fundingIndex = r.outputs.findIndex((o) => o.role === 'funding');
	const fundingRoot = template.outputs[fundingIndex].merkleRoot!;
	function prove(block = proof.placeholderBlock(tx)): DualFundingReceipt[] {
		return packets.flatMap((packet) => {
			const files = packet.inputs.map(
				(input) => record.coins.get(inputSetKey(input.prevId))!.history
			);
			return packet.outputs.map((o, outIndex) => {
				const suffix = send.createProofSuffix({
					finalTx: tx,
					template,
					block,
					vPkt: packet,
					outputCommitments: commitments,
					outIndex,
					allPackets: packets,
					additionalInputs: files.slice(1),
					noSTXOProofs: !r.stxo
				});
				const provenance = proof.decodeFile(proof.encodeFile(files[0]));
				proof.appendProof(provenance, suffix);
				return {
					outputIndex: o.anchorOutputIndex,
					assetId: assetId(suffix.asset),
					proof: proof.decodeProof(proof.encodeProof(suffix)),
					provenance
				};
			});
		});
	}
	const finalDigest = taggedHash(
		r.splice
			? 'TaprootAssets/Splice/Regtest/Final/v1'
			: 'TaprootAssets/DualFunding/Regtest/Final/v1',
		record.layoutDigest,
		proof.txid(tx),
		fundingRoot,
		...packets.map((p) => sha256(psbt.encodePacket(p))),
		...prove().map((receipt) => sha256(proof.encodeFile(receipt.provenance)))
	);
	return {
		transaction: proof.decodeTx(proof.encodeTx(tx, false)),
		fundingRoot: Buffer.from(fundingRoot),
		finalDigest,
		prove
	};
}
