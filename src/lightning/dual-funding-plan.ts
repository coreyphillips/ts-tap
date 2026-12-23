/**
 * The plan machinery an opening, a splice, a conversion and a close share: the
 * plan handles, the verified coins, the virtual packets, the consents, and the
 * witnessed transaction with its proofs. Internal: `lightning` exports the
 * entries of dual-funding.ts, dual-funding-conversion.ts and
 * dual-funding-close.ts, not this module.
 */
import { assetId, AssetType, type OutPoint } from '../asset';
import { TapscriptPreimageType } from '../commitment/tapscript';
import { ecc, parseCompressedPubKey } from '../crypto/keys';
import { type ByteWriter, expectLength, sha256, U64_MAX } from '../encoding';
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
import { FundingErrorCode } from './funding-types';
import { sameAnchor, verifySpliceParent } from './dual-funding-splice';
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

export type Owner = 'initiator' | 'acceptor';
export interface Coin {
	owner: Owner | 'joint';
	proof: proof.Proof;
	history: proof.File;
}
/** What a conversion's completion needs beyond an opening's. */
export interface ConversionFacts {
	direction: 'to-asset' | 'to-bitcoin';
	/**
	 * The parent funding, spent by outpoint at its serial: a plain parent
	 * comes with no previous transaction.
	 */
	shared: { serialId: bigint; prevOut: OutPoint; sequence: number };
}
export interface Prepared {
	layoutDigest: Buffer;
	request: DualFundingRequest;
	packets: Buffer[];
	coins: Map<string, Coin>;
	/** Present on a conversion plan, which only completeConversionFunding completes. */
	conversion?: ConversionFacts;
	/**
	 * Present on a close plan, which only completeChannelClose completes: the
	 * parent funding, its only input. A close has no funding output.
	 */
	close?: { shared: ConversionFacts['shared'] };
}
/** The units of one issuance each output receives, by output index; 0 for none. */
export type Allocate = (
	r: DualFundingRequest,
	row: { assetId: Buffer; initiator: bigint; acceptor: bigint },
	inputs: readonly Coin[]
) => bigint[];

const plans = new WeakMap<DualFundingPlan, Prepared>();
export const MAX_OBJECT_BYTES = 4 * 1024 * 1024;
export const MAX_MONEY = 21000000n * 100000000n;
const fail = (message: string): never => {
	throw new TapError(FundingErrorCode.InvalidProof, message);
};
export const compareSerial = (
	a: { serialId: bigint },
	b: { serialId: bigint }
): number => (a.serialId < b.serialId ? -1 : a.serialId > b.serialId ? 1 : 0);
export const outpointOf = (input: DualFundingInput): OutPoint => ({
	hash: proof.txid(input.prevTx),
	index: input.outputIndex
});
const evenKey = (b: Buffer): Buffer =>
	Buffer.concat([Buffer.from([2]), parseCompressedPubKey(b).subarray(1)]);
export const roleByte = (owner: Owner): number =>
	owner === 'initiator'
		? 0
		: owner === 'acceptor'
			? 1
			: fail('unknown funding participant');
/** P2TR of `key` with no script tree: BIP 86. */
export const bip86Script = (key: Buffer): Buffer =>
	Buffer.concat([
		Buffer.from([0x51, 32]),
		proof.taprootOutputKey(key, Buffer.alloc(0)).subarray(1)
	]);
export function checkPlainScript(script: Buffer, bip86?: Buffer): void {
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

/** Copies the inputs, sorted by serial, each one's issuances by input key. */
export function snapshotInputs(
	source: readonly DualFundingInput[],
	bounded: (raw: Buffer) => Buffer
): DualFundingInput[] {
	return source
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
}

/**
 * Copies the outputs, sorted by serial. `withdrawable` names the issuances a
 * withdrawal may take; without it a withdrawal is refused.
 */
export function snapshotOutputs(
	source: readonly DualFundingOutput[],
	bounded: (raw: Buffer) => Buffer,
	withdrawable?: (id: Buffer) => boolean
): DualFundingOutput[] {
	return source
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
					if (!withdrawable || !o.amounts.length || o.amounts.length > 3)
						return fail('invalid splice withdrawal');
					const amounts = o.amounts
						.map((a) => {
							if (
								typeof a.amount !== 'bigint' ||
								a.amount <= 0n ||
								a.amount > U64_MAX ||
								!withdrawable(a.assetId)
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
}

/** Every joint history's tip becomes a coin both peers spend. */
export function addJointCoins(
	coins: Map<string, Coin>,
	histories: readonly proof.File[]
): void {
	for (const history of histories) {
		const tip = proof.fileLastProof(history);
		coins.set(fundingInputKey(tip), {
			owner: 'joint',
			proof: tip,
			history
		});
	}
}

export async function verifyCoins(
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
			addJointCoins(coins, r.splice.histories);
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

/** An opening's and a splice's rule: each owner funds, withdraws and keeps change from its own units. */
export const ownerAllocation: Allocate = (r, b, inputs) => {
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
					(o.role === 'withdrawal' && o.owner === owner ? withdrawals[i] : 0n),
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
	return r.outputs.map((o, n) =>
		o.role === 'bitcoin'
			? 0n
			: o.role === 'funding'
				? funded
				: o.role === 'withdrawal'
					? withdrawals[n]
					: change[o.owner]
	);
};

/**
 * One virtual packet per issuance, its units placed by `allocate`. A plain
 * funding output, a conversion's to bitcoin, carries no asset.
 */
export function buildPackets(
	r: DualFundingRequest,
	coins: Map<string, Coin>,
	allocate: Allocate = ownerAllocation,
	plainFunding = false
): psbt.VPacket[] {
	const joint = jointFundingScript(r.initiatorKey, r.acceptorKey);
	const used = new Set<number>();
	const packets = (r.splice?.balances ?? r.balances).map((b) => {
		const inputs = [...coins.values()].filter((c) =>
			assetId(c.proof.asset).equals(b.assetId)
		);
		const amounts = allocate(r, b, inputs);
		const allocations: send.Allocation[] = [];
		for (const [n, o] of r.outputs.entries()) {
			if (o.role === 'bitcoin') continue;
			const amount = amounts[n];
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
	if (
		r.outputs.some(
			(o, i) =>
				o.role !== 'bitcoin' &&
				!(plainFunding && o.role === 'funding') &&
				!used.has(i)
		)
	)
		fail('unused asset change output');
	send.validateAnchorInputs(send.prepareAnchoringTemplate(packets), packets);
	return packets;
}

/** The inputs and outputs of a plan digest, as an opening writes them. */
export function writeInputsOutputs(
	w: ByteWriter,
	inputs: readonly DualFundingInput[],
	outputs: readonly DualFundingOutput[]
): void {
	w.writeU16(inputs.length);
	for (const i of inputs) {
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
	w.writeU16(outputs.length);
	for (const o of outputs) {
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
}

/** The caller's handle on a prepared plan, which stays in this module. */
export function registerPlan(record: Prepared): DualFundingPlan {
	const handle = {
		get layoutDigest(): Buffer {
			return Buffer.from(record.layoutDigest);
		}
	};
	plans.set(handle, record);
	return handle;
}

export function consent(
	plan: DualFundingPlan,
	acks: DualFundingConsent
): Prepared {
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
export function spendsFor(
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

export interface Assembled {
	tx: proof.MsgTx;
	/** The witnessed virtual packets. */
	packets: psbt.VPacket[];
	/** -1 on a close, which has no funding output. */
	fundingIndex: number;
	/** The funding output's merkle root; absent on a plain funding output and on a close. */
	fundingRoot?: Buffer;
	prove(block?: proof.AnchorBlock): DualFundingReceipt[];
}

/**
 * Sets the peers' witnesses, which the VM checks, and builds the anchor
 * transaction and the proofs of every output. Every completion shares it.
 */
export function assemble(
	record: Prepared,
	witnesses: readonly (DualFundingSpend & { signature: Buffer })[]
): Assembled {
	const r = record.request;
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
	// A conversion spends its parent by outpoint, in serial order with the
	// other inputs; a close spends nothing else.
	const shared = record.conversion?.shared ?? record.close?.shared;
	const inputs = [
		...r.inputs.map((i) => ({
			serialId: i.serialId,
			prevOut: outpointOf(i),
			sequence: i.sequence
		})),
		...(shared ? [shared] : [])
	].sort(compareSerial);
	// To bitcoin the candidate has no root, so the engine's funding script is
	// BIP 86 of its internal key.
	const plain = record.conversion?.direction === 'to-bitcoin';
	const tx: proof.MsgTx = {
		version: r.version,
		lockTime: r.lockTime,
		txIn: inputs.map((i) => ({
			prevOut: { hash: Buffer.from(i.prevOut.hash), index: i.prevOut.index },
			sequence: i.sequence,
			signatureScript: Buffer.alloc(0),
			witness: []
		})),
		txOut: r.outputs.map((o, i) => ({
			value: o.value,
			pkScript:
				o.role === 'bitcoin'
					? Buffer.from(o.script)
					: plain && o.role === 'funding'
						? bip86Script(o.internalKey)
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
	const fundingIndex = r.outputs.findIndex((o) => o.role === 'funding');
	const funding = r.outputs[fundingIndex];
	// Every proof of the transfer excludes the plain funding output by its key.
	if (plain && funding.role === 'funding')
		template.outputs[fundingIndex] = {
			internalKey: funding.internalKey,
			bip32Derivation: [],
			trBip32Derivation: []
		};
	template.tx = tx;
	send.validateAnchorOutputs(template, packets);
	const fundingRoot =
		plain || record.close
			? undefined
			: template.outputs[fundingIndex].merkleRoot!;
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
	return { tx, packets, fundingIndex, fundingRoot, prove };
}
